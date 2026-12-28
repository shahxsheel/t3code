// oxlint-disable effecttsgo/node-builtin-import -- links have to be followed the way the system does it.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const mapStrings = (value: unknown, map: (text: string) => string): unknown => {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (typeof value !== "object" || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  // Dates and other class instances hold no paths.
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]),
  );
};

/** What the other machine reads in place of a folder of the sharing machine. */
const PRIVATE_FOLDER = "/agent-private";

/** The sharing machine's folders that hold its user's name or the pool's sign-ins and files. */
export interface PoolPrivateFolders {
  /** T3's state folder, as configured and as its real path. */
  readonly state: ReadonlyArray<string>;
  readonly home: string;
  /** The start of each sandbox's temporary folder, which ends in random characters. */
  readonly temporary: string;
}

const withoutTrailingSlash = (folder: string) => folder.replace(/(?<=.)\/+$/u, "");

/** A Mac's temporary folder has two names: `/var/…` is a link to `/private/var/…`. */
const spellings = (folder: string) => {
  const plain = withoutTrailingSlash(folder);
  const link = /^(\/private)?(\/(?:var|tmp)\/.*)$/u.exec(plain);
  return link === null ? [plain] : [link[2]!, `/private${link[2]}`];
};

/** Claude names a project's folder after its path, with everything else turned into dashes. */
const dashed = (folder: string) => folder.replace(/[^a-zA-Z0-9]/gu, "-");

const isInside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/**
 * Whether writing to `path` stays inside `folders` once the links on the way are followed. What
 * can't be followed, such as a link to nothing, counts as outside.
 */
export const landsInside = (path: string, folders: ReadonlyArray<string>) => {
  // `..` and a slash at the end can make two spellings of one path, or name another file.
  if (!NodePath.isAbsolute(path) || NodePath.normalize(path) !== path || path.endsWith("/")) {
    return false;
  }
  try {
    // A temporary folder goes with its process.
    const present = folders.filter((folder) => NodeFS.existsSync(folder));
    const roots = present.map((folder) => NodeFS.realpathSync.native(folder));
    // A path has to name the folder too. Something like `/proc/self/fd` is one file here and
    // another in the process that writes.
    if (![...present, ...roots].some((folder) => isInside(path, folder))) return false;
    const lands = (target: string) => {
      const missing: Array<string> = [];
      let existing = target;
      while (NodeFS.lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
        missing.unshift(NodePath.basename(existing));
        existing = NodePath.dirname(existing);
      }
      const real = NodePath.join(NodeFS.realpathSync.native(existing), ...missing);
      return roots.some((root) => isInside(real, root));
    };
    // The file itself can be a link: deleting one changes its folder, writing follows it.
    return lands(path) && lands(NodePath.dirname(path));
  } catch {
    return false;
  }
};

/** A path inside a JSON string can have its slashes escaped, once or twice. */
const pattern = (folder: string) =>
  folder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/(?!^)\//gu, "\\\\{0,4}/");

/** Longest first, so the most specific folder wins. */
const either = (folders: ReadonlyArray<string>) =>
  [...new Set(folders)]
    .sort((left, right) => right.length - left.length)
    .map(pattern)
    .join("|");

/**
 * Shows the agent its copy where the project's machine names the project, and the reverse, and
 * keeps the sharing machine's other folders from the project's machine. The copy's folder is
 * unique, so it is replaced wherever it appears. The project's folder is any path, so `/work/app`
 * must leave `/work/app-2` and `/work/app.old` alone.
 */
export const makePoolPaths = (input: {
  readonly projectRoot: string;
  /** Absent until the session has a copy. */
  readonly copyRoot?: string | undefined;
  readonly folders: PoolPrivateFolders;
}) => {
  const projectRoot = withoutTrailingSlash(input.projectRoot);
  const state = input.folders.state.flatMap(spellings);
  const home = spellings(input.folders.home);
  // With one home folder on both machines the user's name is no secret, and a path under it may
  // well be the project machine's own, which its commands and tools need unchanged.
  const sameHome = home.some((folder) => isInside(projectRoot, folder));
  const hidden = [
    ...state.map((folder) => `${folder}/agent-pool`),
    ...(sameHome ? [] : [...state, ...home.filter((folder) => folder.split("/").length > 2)]),
  ].flatMap((folder) => [folder, encodeURI(folder)]);
  const temporary = spellings(input.folders.temporary);
  const temporaryNames = temporary.map(dashed);
  const hiddenNames = hidden.map(dashed);
  const hiddenPaths = new RegExp(
    `(?:(?:${either(temporary)})[A-Za-z0-9]+|(?:${either(hidden)}))(?![\\w-]|\\.\\w)`,
    "gu",
  );
  const hiddenDashed = new RegExp(
    `(?:(?:${either(temporaryNames)})[A-Za-z0-9]+|(?:${either(hiddenNames)}))(?![A-Za-z0-9])`,
    "gu",
  );

  const { copyRoot } = input;
  // The agent sees the real path of its copy, which differs when the state folder is a link.
  const copy =
    copyRoot === undefined
      ? []
      : [
          ...new Set(
            [
              copyRoot,
              ...input.folders.state.flatMap((from) =>
                isInside(copyRoot, from)
                  ? input.folders.state.map((to) => to + copyRoot.slice(from.length))
                  : [],
              ),
            ].flatMap(spellings),
          ),
        ];
  const copyPaths = copy.length === 0 ? null : new RegExp(either(copy), "gu");

  const escaped = projectRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const project = new RegExp(`(?<![\\w.~-])${escaped}(?![\\w-]|\\.\\w)`, "gu");

  /** What the other machine saw in place of a text it may send back. */
  const shownAs = new Map<string, string>();
  const outgoing = (text: string) =>
    (copyPaths === null ? text : text.replace(copyPaths, () => projectRoot))
      .replace(hiddenPaths, PRIVATE_FOLDER)
      .replace(hiddenDashed, dashed(PRIVATE_FOLDER));
  const incoming = (text: string) =>
    shownAs.get(text) ?? (copyRoot === undefined ? text : text.replace(project, () => copyRoot));

  const prefixes = [...copy, ...hidden, ...temporary, ...hiddenNames, ...temporaryNames];
  const longest = Math.max(...prefixes.map((prefix) => prefix.length));

  return {
    toProject: <Value>(value: Value) => mapStrings(value, outgoing) as Value,
    toCopy: <Value>(value: Value) => mapStrings(value, incoming) as Value,
    /** Has `toCopy` give back the real text for what the other machine answers with. */
    keep: (value: unknown) => {
      mapStrings(value, (text) => {
        const shown = outgoing(text);
        if (shown !== text) shownAs.set(shown, text);
        return text;
      });
    },
    /** Text still being written can end in the middle of a folder's path; that part waits. */
    withoutPartialPath: (text: string) => {
      const shown = outgoing(text);
      // Only the end is looked at, however long the text. Escaped slashes make it longer.
      for (let at = Math.max(0, shown.length - longest * 2); at < shown.length - 1; at += 1) {
        if (shown[at] !== "/" && shown[at] !== "-") continue;
        const end = shown.slice(at).replace(/\\+(?=\/|$)/gu, "");
        if (end.length > 1 && prefixes.some((prefix) => prefix.startsWith(end) && prefix !== end)) {
          return shown.slice(0, at);
        }
      }
      return shown;
    },
  };
};

export type PoolPaths = ReturnType<typeof makePoolPaths>;
