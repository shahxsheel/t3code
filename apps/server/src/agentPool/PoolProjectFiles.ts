// oxlint-disable effecttsgo/node-builtin-import -- reads repository markers beside descriptor-relative project operations
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import * as Effect from "effect/Effect";

import {
  closeEntry,
  fdChunks,
  isBlockedPoolPath,
  nameKey,
  poolPath,
  type PoolTree,
} from "./PoolFilesystem.ts";
import {
  gitIo,
  type PoolGit,
  PoolGitError,
  type PoolListing,
  type PoolRepository,
  within,
} from "./PoolGit.ts";
import { type LeftOutReason, withParents } from "./PoolSnapshot.ts";
import { type ChangedPaths, walk } from "./PoolSyncSession.ts";

const MAX_LEFT_OUT = 1_000;

/** What wasn't synced and why, for the user. */
export class LeftOut {
  readonly #reasons = new Map<string, LeftOutReason>();

  readonly add = (path: string, reason: LeftOutReason) => {
    if (this.#reasons.size < MAX_LEFT_OUT || this.#reasons.has(path)) {
      this.#reasons.set(path, reason);
    }
  };

  /** Forgets what the scan that follows will find again. */
  forget(rescanned: (path: string) => boolean) {
    for (const path of this.#reasons.keys()) if (rescanned(path)) this.#reasons.delete(path);
  }

  list() {
    return Array.from(this.#reasons, ([path, reason]) => ({ path, reason }));
  }
}

export function isIgnoreFile(path: string) {
  return nameKey(path.slice(path.lastIndexOf("/") + 1)) === ".gitignore";
}

/** The part of the project a scan reads: changed paths, all below them, and the folders above. */
export class PathScope {
  readonly #paths: ReadonlySet<string>;
  readonly #above = new Set<string>();

  readonly paths: ReadonlyArray<PoolRelativePath>;

  constructor(paths: ReadonlyArray<PoolRelativePath>) {
    this.#paths = new Set(paths);
    this.paths = [...this.#paths] as PoolRelativePath[];
    for (const path of paths)
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1))
        this.#above.add(path.slice(0, end));
  }

  has(path: string) {
    if (this.#above.has(path)) return true;
    for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
      if (this.#paths.has(path.slice(0, end))) return true;
    return false;
  }
}

/** Finds the ignored folders that keep waking the watcher, so it can disregard them. */
export const learnQuiet = Effect.fnUntraced(function* (
  git: PoolGit,
  repositories: ReadonlyArray<PoolRepository>,
  tree: PoolTree,
  changes: ChangedPaths,
  scope: PathScope,
  live: ReadonlySet<PoolRelativePath>,
) {
  if (scope.paths.every((path) => live.has(path))) return;
  const used = new Set<string>();
  for (const path of live) withParents(path, (path) => (used.add(path), false));
  const asked = new Set<PoolRelativePath>();
  for (const path of scope.paths) {
    if (used.has(path)) continue;
    const exists = yield* gitIo(async () => {
      try {
        const entry = tree.entry(path);
        closeEntry(entry);
        return entry !== null;
      } catch (error) {
        if (isBlockedPoolPath(error)) return false;
        throw error;
      }
    });
    if (exists) withParents(path, (path) => (asked.add(path), false));
  }
  if (asked.size === 0) return;
  const ignored = yield* git.ignored(repositories, [...asked]);
  for (const path of ignored) if (!used.has(path)) changes.quiet.add(path);
});

/**
 * Decides which of the project's files the other machine may have.
 *
 * The agent can edit ignore files, so what Git ignored when the session started stays ignored
 * for its whole length, and what an agent's edit exposed stays withheld until the user is asked.
 */
export function projectFiles(input: {
  readonly git: PoolGit;
  readonly tree: PoolTree;
  readonly leftOut: LeftOut;
  /** Where the rules of the session's start are kept. */
  readonly rulesDir: string;
  /** The user's answer for a path, or undefined when they weren't asked. */
  readonly answer: (path: PoolRelativePath) => boolean | undefined;
  readonly withheld: ReadonlySet<PoolRelativePath>;
}) {
  const { git, tree, leftOut, rulesDir, answer, withheld } = input;
  const project: PoolRepository = { prefix: "", root: tree.root };
  let repositories: PoolRepository[] = [project];
  let atStart: PoolRepository[] = [];
  const exposed = new Set<PoolRelativePath>();
  /** Paths found to be fine. A tracked file stays so while an editor replaces it. */
  const cleared = new Set<PoolRelativePath>();

  const report = (listing: PoolListing) => {
    for (const path of listing.unsupported) leftOut.add(path, "unsupported_name");
  };

  const inside = (folder: PoolRelativePath) =>
    gitIo(async () => {
      const paths: PoolRelativePath[] = [];
      for await (const path of walk(tree, folder, { leaveOut: leftOut.add })) paths.push(path);
      return paths;
    });

  /** Lists a repository, then the ones found inside it by their own rules. */
  const listVisible = Effect.fnUntraced(function* (
    first: PoolRepository,
    specs: ReadonlyArray<string> | undefined,
    found: Set<PoolRelativePath>,
  ) {
    const waiting = [{ repository: first, specs }];
    for (let next = waiting.pop(); next; next = waiting.pop()) {
      const { repository, specs } = next;
      const listings = yield* Effect.all(
        [git.paths(repository, "tracked", specs), git.paths(repository, "untracked", specs)],
        { concurrency: 2 },
      );
      for (const listing of listings) {
        report(listing);
        yield* gitIo(async () => {
          for (const path of listing.strays) tree.removeStray(path);
        });
        for (const { path, directory } of listing.paths) {
          if (!directory) {
            found.add(path);
            continue;
          }
          const root = NodePath.join(tree.root, path);
          const gitDir = NodePath.join(root, ".git");
          // A submodule that isn't checked out has no files here either.
          if (!(yield* gitIo(() => exists(gitDir)))) continue;
          const nested = { prefix: path, root, gitDir };
          const usable = yield* git.paths(nested, "tracked", [".git"]).pipe(Effect.option);
          if (usable._tag === "None") {
            leftOut.add(path, "nested_repository");
            continue;
          }
          if (!repositories.some(({ prefix }) => prefix === path)) repositories.push(nested);
          waiting.push({ repository: nested, specs: undefined });
        }
      }
    }
  });

  const judge = Effect.fnUntraced(function* (paths: ReadonlyArray<PoolRelativePath>) {
    const ignored = yield* git.ignored(atStart, paths);
    for (const path of paths) {
      const hidden = ignored.has(path) || withParents(path, (path) => withheld.has(path));
      (hidden ? exposed : cleared).add(path);
    }
  });

  /** Whether a scan of these paths can tell everything their change means. */
  const scope = (paths: ReadonlyArray<PoolRelativePath>) => {
    if (paths.some(isIgnoreFile)) return undefined;
    const scope = new PathScope(paths);
    const holdsRepository = repositories.some(
      ({ prefix }) =>
        prefix !== "" &&
        scope.paths.some((path) => path === prefix || within(path, prefix) !== undefined),
    );
    return holdsRepository ? undefined : scope;
  };

  const visible = Effect.fnUntraced(function* (scope?: PathScope) {
    const found = new Set<PoolRelativePath>();
    if (!scope) {
      repositories = [project];
      yield* listVisible(project, undefined, found);
    } else {
      const inner = [...repositories].sort((a, b) => b.prefix.length - a.prefix.length);
      const groups = new Map<PoolRepository, string[]>();
      for (const path of scope.paths) {
        const repository = inner.find(({ prefix }) => within(prefix, path) !== undefined)!;
        const group = groups.get(repository) ?? [];
        group.push(within(repository.prefix, path)!);
        groups.set(repository, group);
      }
      for (const [repository, specs] of groups) yield* listVisible(repository, specs, found);
    }
    const unknown = [...found].filter(
      (path) => !cleared.has(path) && !exposed.has(path) && answer(path) === undefined,
    );
    if (unknown.length > 0) yield* judge(unknown);
    for (const path of found) {
      const answered = answer(path);
      if (answered === true || (answered === undefined && !exposed.has(path))) continue;
      found.delete(path);
      leftOut.add(path, "withheld");
    }
    return found;
  });

  /** Keeps the rules as they are now. Runs before the agent can change them. */
  const freeze = Effect.fnUntraced(function* (visible: ReadonlySet<PoolRelativePath>) {
    const gitDir = NodePath.join(rulesDir, "git");
    yield* gitIo(() => NodeFSP.mkdir(rulesDir, { recursive: true, mode: 0o700 }));
    const made = yield* git.run({ root: rulesDir, isolated: true }, [
      "init",
      "--quiet",
      "--bare",
      "--template=",
      gitDir,
    ]);
    if (made.exitCode !== 0) return yield* new PoolGitError({});
    const frozen: PoolRepository[] = [];
    let projectRules = "";
    for (const [index, repository] of repositories.entries()) {
      const root = NodePath.join(rulesDir, String(index));
      const excludes = `${root}.rules`;
      const rules = yield* git.outsideRules(repository);
      if (repository === project) projectRules = rules;
      yield* gitIo(async () => {
        await NodeFSP.mkdir(root, { mode: 0o700 });
        await NodeFSP.writeFile(excludes, rules, { mode: 0o600 });
      });
      frozen.push({ prefix: repository.prefix, root, gitDir, isolated: true, excludes });
    }
    const inner = [...frozen].sort((a, b) => b.prefix.length - a.prefix.length);
    yield* gitIo(async () => {
      for (const path of visible) {
        if (!isIgnoreFile(path)) continue;
        const entry = tree.entry(path);
        if (entry?.kind !== "file") {
          closeEntry(entry);
          continue;
        }
        try {
          const chunks: Uint8Array[] = [];
          for await (const chunk of fdChunks(entry.fd, Number(entry.stat.size))) chunks.push(chunk);
          const owner = inner.find(({ prefix }) => within(prefix, path) !== undefined)!;
          const copy = NodePath.join(owner.root, within(owner.prefix, path)!);
          await NodeFSP.mkdir(NodePath.dirname(copy), { recursive: true });
          await NodeFSP.writeFile(copy, Buffer.concat(chunks));
        } finally {
          closeEntry(entry);
        }
      }
    });
    atStart = frozen;
    return projectRules;
  });

  /** The files behind the ignored paths the user chose. */
  const ignored = Effect.fnUntraced(function* (chosen: ReadonlyArray<PoolRelativePath>) {
    const found = new Set<PoolRelativePath>();
    for (const repository of repositories) {
      const specs = chosen.flatMap((path) => within(repository.prefix, path) ?? []);
      for (let start = 0; start < specs.length; start += 100) {
        const listing = yield* git.paths(repository, "ignored", specs.slice(start, start + 100));
        report(listing);
        yield* gitIo(async () => {
          for (const path of listing.strays) tree.removeStray(path);
        });
        for (const entry of listing.paths) {
          const paths = entry.directory ? yield* inside(entry.path) : [entry.path];
          for (const path of paths) if (answer(path) === true) found.add(path);
        }
      }
    }
    return found;
  });

  const ignoredEntries = Effect.fnUntraced(function* () {
    const entries: Array<PoolListing["paths"][number]> = [];
    for (const repository of repositories) {
      const listing = yield* git.paths(repository, "ignoredEntries");
      report(listing);
      entries.push(...listing.paths);
    }
    return entries;
  });

  /** Which of the paths the agent wrote may be applied, or even looked at. */
  const accepted = Effect.fnUntraced(function* (paths: ReadonlyArray<PoolRelativePath>) {
    const accepted = new Set<PoolRelativePath>();
    const unknown: PoolRelativePath[] = [];
    for (const path of paths) {
      const answered = answer(path);
      if (answered === false) continue;
      if (answered === true || cleared.has(path)) accepted.add(path);
      else unknown.push(path);
    }
    if (unknown.length > 0) {
      const now = yield* git.ignored(repositories, unknown);
      const open = unknown.filter((path) => !now.has(path) && !exposed.has(path));
      if (open.length > 0) yield* judge(open);
      for (const path of open) if (cleared.has(path)) accepted.add(path);
    }
    return accepted;
  });

  /**
   * Whether renaming the folder `from` to `to` would take a file out from under what keeps it
   * here, as it can where names are case-sensitive.
   */
  const exposes = Effect.fnUntraced(function* (from: PoolRelativePath, to: PoolRelativePath) {
    for (const path of withheld) if (path === from || within(from, path) !== undefined) return true;
    const hidden = yield* git.ignored(atStart, yield* inside(from));
    const moved = [...hidden].map((path) => poolPath(`${to}${path.slice(from.length)}`));
    return (yield* git.ignored(atStart, moved)).size < moved.length;
  });

  return {
    accepted,
    exposes,
    freeze,
    ignored,
    ignoredEntries,
    repositories: (): ReadonlyArray<PoolRepository> => repositories,
    scope,
    visible,
  };
}

function exists(path: string) {
  return NodeFSP.lstat(path).then(
    () => true,
    () => false,
  );
}
