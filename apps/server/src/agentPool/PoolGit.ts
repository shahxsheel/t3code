// oxlint-disable effecttsgo/node-builtin-import -- filesystem paths and immutable merge inputs stay on the host
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import type { PoolFile } from "@t3tools/contracts/agentPoolWire";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isStagingName, pacer, poolPath } from "./PoolFilesystem.ts";
import type { PoolBlobs } from "./PoolSnapshot.ts";

const MAX_GIT_LIST_BYTES = 64 * 1024 * 1024;
const MAX_MERGE_BYTES = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class PoolGitError extends Schema.TaggedError<PoolGitError>()("PoolGitError", {
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

export const isPoolGitError = Schema.is(PoolGitError);

export function gitIo<A>(work: () => Promise<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new PoolGitError({ cause }) }).pipe(
    Effect.uninterruptible,
  );
}

function userConfigFolder() {
  return process.env.XDG_CONFIG_HOME || NodePath.join(NodeOS.homedir(), ".config");
}

/** One repository's files and the Git rules that apply to them. */
export interface PoolRepository {
  /** Where it sits in the project. Empty for the project's own. */
  readonly prefix: string;
  readonly root: string;
  /** Found from `root` when absent. */
  readonly gitDir?: string;
  /** Leaves out this machine's own Git settings. */
  readonly isolated?: boolean;
  readonly excludes?: string;
}

export interface PoolListing {
  readonly paths: ReadonlyArray<{ readonly path: PoolRelativePath; readonly directory: boolean }>;
  /** Files an interrupted write left behind. */
  readonly strays: ReadonlyArray<string>;
  readonly unsupported: ReadonlyArray<string>;
}

/** A path of the project as one of its repositories names it. */
export function within(prefix: string, path: string) {
  if (!prefix) return path;
  return path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : undefined;
}

/**
 * Rewrites the rules of an ignore file above the project so they mean the same inside it. Rules
 * without a slash apply at any depth and stay as they are.
 */
function rulesBelow(text: string, folders: ReadonlyArray<string>) {
  if (folders.length === 0) return text;
  const strip = (
    pattern: ReadonlyArray<string>,
    below: ReadonlyArray<string>,
  ): ReadonlyArray<string> => {
    if (below.length === 0) return [`/${pattern.join("/")}`];
    const [first, ...rest] = pattern;
    if (first === undefined || rest.length === 0) return first === "**" ? ["/**"] : [];
    if (first === "**") return [...strip(rest, below), ...strip(pattern, below.slice(1))];
    return NodePath.matchesGlob(below[0]!, first) ? strip(rest, below.slice(1)) : [];
  };
  return text
    .split("\n")
    .flatMap((line) => {
      if (/^(?:#|\s*$)/.test(line)) return [];
      const negated = line.startsWith("!") ? "!" : "";
      const pattern = line.slice(negated.length).replace(/\r$/, "");
      const folderOnly = pattern.endsWith("/") ? "/" : "";
      const body = folderOnly ? pattern.slice(0, -1) : pattern;
      if (!body.includes("/")) return [line];
      const parts = body.replace(/^\//, "").split("/");
      return [...new Set(strip(parts, folders))].map((rule) => negated + rule + folderOnly);
    })
    .join("\n");
}

interface LineEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function editsFromGit(diff: string, text: string) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits: LineEdit[] = [];
  for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const previous = Number(hunk[2] ?? 1);
    const next = Number(hunk[4] ?? 1);
    const start = Number(hunk[1]) - (previous === 0 ? 0 : 1);
    const nextStart = Number(hunk[3]) - (next === 0 ? 0 : 1);
    edits.push({
      start,
      end: start + previous,
      replacement: lines.slice(nextStart, nextStart + next).join(""),
    });
  }
  return edits;
}

function mergeLineEdits(base: string, project: LineEdit[], agent: LineEdit[]) {
  const lines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits = [...project, ...agent].sort((a, b) => a.start - b.start || a.end - b.end);
  const output: string[] = [];
  let previous: LineEdit | undefined;
  let cursor = 0;
  for (const edit of edits) {
    if (previous?.start === edit.start && previous.end === edit.end) {
      if (previous.replacement !== edit.replacement) return null;
      continue;
    }
    if (edit.start < cursor) return null;
    output.push(lines.slice(cursor, edit.start).join(""), edit.replacement);
    cursor = edit.end;
    previous = edit;
  }
  output.push(lines.slice(cursor).join(""));
  return output.join("");
}

export function poolGit(vcs: VcsProcess.VcsProcess["Service"]) {
  const run = Effect.fn("ProjectSync.git")(function* (
    { root, gitDir, isolated, excludes }: Omit<PoolRepository, "prefix">,
    args: ReadonlyArray<string>,
    options: { readonly stdin?: string; readonly maxOutputBytes?: number } = {},
  ) {
    return yield* vcs.run({
      operation: "ProjectSync.git",
      command: "git",
      args: [
        ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.quotePath=false",
        "-c",
        "submodule.recurse=false",
        ...(excludes ? ["-c", `core.excludesFile=${excludes}`] : []),
        ...(gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${root}`] : []),
        ...args,
      ],
      cwd: root,
      env: isolated
        ? { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0" }
        : {},
      allowNonZeroExit: true,
      maxOutputBytes: options.maxOutputBytes ?? MAX_GIT_LIST_BYTES,
      timeoutMs: 30_000,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
  });

  // Git's NUL framing keeps whitespace and newlines in paths.
  const paths = Effect.fnUntraced(function* (
    repository: PoolRepository,
    mode: "tracked" | "untracked" | "ignored" | "ignoredEntries",
    pathspecs: ReadonlyArray<string> = [],
  ) {
    const result = yield* run(repository, [
      "ls-files",
      "-z",
      ...(mode === "tracked"
        ? ["--stage"]
        : [
            "--others",
            "--exclude-standard",
            ...(mode === "untracked" ? [] : ["--ignored"]),
            ...(mode === "ignoredEntries" ? ["--directory"] : []),
          ]),
      "--",
      ...pathspecs.map((path) => `:(literal)${path}`),
    ]);
    if (result.exitCode !== 0 || result.stdoutTruncated) return yield* new PoolGitError({});
    const invalid = result.stdoutInvalidUtf8 === true;
    return yield* Effect.tryPromise({
      try: async (): Promise<PoolListing> => {
        const pace = pacer();
        const paths: Array<{ path: PoolRelativePath; directory: boolean }> = [];
        const strays: string[] = [];
        const unsupported: string[] = [];
        for (const line of result.stdout.split("\0")) {
          await pace();
          if (!line) continue;
          const raw = mode === "tracked" ? line.slice(line.indexOf("\t") + 1) : line;
          const relative = raw.endsWith("/") ? raw.slice(0, -1) : raw;
          const path = repository.prefix ? `${repository.prefix}/${relative}` : relative;
          if (isStagingName(path.slice(path.lastIndexOf("/") + 1))) {
            strays.push(path);
            continue;
          }
          try {
            if (invalid && path.includes("\uFFFD")) throw new Error("Name is not UTF-8");
            paths.push({
              path: poolPath(path),
              directory: mode === "tracked" ? line.startsWith("160000 ") : raw.endsWith("/"),
            });
          } catch {
            if (!path.split("/").includes(".git")) unsupported.push(path);
          }
        }
        return { paths, strays, unsupported };
      },
      catch: (cause) => new PoolGitError({ cause }),
    });
  });

  /** A path Git refuses to judge, such as one behind a link, counts as ignored. */
  const ignored = Effect.fnUntraced(function* (
    repositories: ReadonlyArray<PoolRepository>,
    paths: ReadonlyArray<PoolRelativePath>,
  ) {
    const ignored = new Set<PoolRelativePath>();
    const inner = [...repositories].sort((a, b) => b.prefix.length - a.prefix.length);
    const groups = new Map<PoolRepository, PoolRelativePath[]>();
    for (const path of paths) {
      const repository = inner.find(({ prefix }) => within(prefix, path) !== undefined);
      if (!repository) continue;
      const group = groups.get(repository);
      if (group) group.push(path);
      else groups.set(repository, [path]);
    }
    for (const [repository, group] of groups) {
      const ask = Effect.fnUntraced(function* (paths: ReadonlyArray<PoolRelativePath>) {
        const result = yield* run(repository, ["check-ignore", "-z", "--stdin"], {
          stdin: paths.map((path) => `./${within(repository.prefix, path)}\0`).join(""),
        });
        if (result.exitCode !== 0 && result.exitCode !== 1) return false;
        for (const raw of result.stdout.split("\0")) {
          if (!raw) continue;
          const path = raw.slice(2);
          ignored.add(poolPath(repository.prefix ? `${repository.prefix}/${path}` : path));
        }
        return true;
      });
      const waiting = [group];
      for (let next = waiting.pop(); next; next = waiting.pop()) {
        if (yield* ask(next)) continue;
        const half = next.length >> 1;
        if (half === 0) ignored.add(next[0]!);
        else waiting.push(next.slice(0, half), next.slice(half));
      }
    }
    return ignored;
  });

  /** The rules that apply to a repository's files but aren't in an ignore file among them. */
  const outsideRules = Effect.fnUntraced(function* (repository: PoolRepository) {
    const located = yield* run(repository, [
      "rev-parse",
      "--show-toplevel",
      "--show-prefix",
      "--git-path",
      "info/exclude",
    ]);
    const setting = yield* run(repository, ["config", "--type=path", "--get", "core.excludesFile"]);
    if (located.exitCode !== 0) return yield* new PoolGitError({});
    const [top = "", prefix = "", exclude = ""] = located.stdout.split("\n");
    const folders = prefix.split("/").filter(Boolean);
    return yield* Effect.promise(async () => {
      const read = (path: string) => NodeFSP.readFile(path, "utf8").catch(() => "");
      const shared =
        setting.exitCode === 0
          ? NodePath.resolve(top, setting.stdout.trim())
          : NodePath.join(userConfigFolder(), "git", "ignore");
      // Later rules win, so the nearest file comes last.
      const rules = [
        rulesBelow(await read(shared), folders),
        rulesBelow(await read(NodePath.resolve(repository.root, exclude)), folders),
      ];
      for (let depth = 0; depth < folders.length; depth++) {
        const file = NodePath.join(top, ...folders.slice(0, depth), ".gitignore");
        rules.push(rulesBelow(await read(file), folders.slice(depth)));
      }
      return rules.filter((text) => text.trim()).join("\n");
    });
  });

  const merge = Effect.fn("ProjectSync.mergeText")(function* (
    blobs: PoolBlobs,
    base: PoolFile | null,
    project: PoolFile | null,
    agent: PoolFile | null,
  ) {
    if (base?.type !== "file" || project?.type !== "file" || agent?.type !== "file") return null;
    if (Math.max(base.size, project.size, agent.size) > MAX_MERGE_BYTES) return null;
    const inputs = [project, base, agent].map(({ hash }) => blobs.path(hash));
    const contents = yield* Effect.promise(async () => {
      try {
        const text: string[] = [];
        for (const file of inputs) {
          const bytes = await NodeFSP.readFile(file);
          if (bytes.includes(0)) return null;
          text.push(utf8.decode(bytes));
        }
        return text;
      } catch {
        return null;
      }
    });
    if (!contents) return null;
    const executable =
      project.executable === base.executable ? agent.executable : project.executable;
    if (project.hash === agent.hash || agent.hash === base.hash) return { ...project, executable };
    if (project.hash === base.hash) return { ...agent, executable };

    const diff = (variant: number) =>
      run(
        // Outside the project, whose line-ending settings would hide some of the changes.
        { root: blobs.root, isolated: true },
        [
          "diff",
          "--no-index",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=0",
          "--text",
          "--no-color",
          "--",
          inputs[1]!,
          inputs[variant]!,
        ],
        { maxOutputBytes: MAX_MERGE_BYTES * 3 },
      ).pipe(Effect.option);
    const [projectDiff, agentDiff] = yield* Effect.all([diff(0), diff(2)], { concurrency: 2 });
    if (projectDiff._tag === "None" || agentDiff._tag === "None") return null;
    for (const result of [projectDiff.value, agentDiff.value]) {
      if (result.exitCode !== 1 || result.stdoutTruncated || result.stdoutInvalidUtf8) return null;
    }
    const projectEdits = editsFromGit(projectDiff.value.stdout, contents[0]!);
    const agentEdits = editsFromGit(agentDiff.value.stdout, contents[2]!);
    if (projectEdits.length === 0 || agentEdits.length === 0) return null;
    const merged = mergeLineEdits(contents[1]!, projectEdits, agentEdits);
    if (merged === null) return null;
    return yield* Effect.tryPromise({
      try: () => blobs.store(Buffer.from(merged), executable),
      catch: (cause) => new PoolGitError({ cause }),
    });
  });

  return { run, paths, ignored, outsideRules, merge };
}

export type PoolGit = ReturnType<typeof poolGit>;
