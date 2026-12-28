// oxlint-disable effecttsgo/node-builtin-import -- private blob storage and descriptor-relative project operations need the Node filesystem
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  PoolRelativePath,
  type PoolIgnoredEntry,
  PoolIgnoredFilesChoice,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import {
  PoolFile,
  type PoolContentHash,
  type PoolFileChange,
  type PoolMergedFile,
} from "@t3tools/contracts/agentPoolWire";
import { attachmentRelativePath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { poolGit, type PoolGit } from "./PoolGit.ts";
import {
  isBlockedPoolPath,
  isChangedPoolPath,
  closeEntry,
  hasCode,
  PoolTree,
  poolPath,
  isUnsafePoolPath,
} from "./PoolFilesystem.ts";
import {
  locateChanges,
  type Manifest,
  isOversizePoolFile,
  PathSpellings,
  PoolBlobs,
  PoolSnapshot,
  sameFile,
  setFile,
  withParents,
} from "./PoolSnapshot.ts";
import {
  batches,
  makeOutbox,
  makeSender,
  syncLock,
  walk,
  watchAttached,
} from "./PoolSyncSession.ts";

import type {
  PoolHostSession,
  PoolProjectSession,
  PoolSessionEndedError,
  PoolToHost,
  PoolToProject,
} from "./PoolConnection.ts";

export class ProjectSyncError extends Schema.TaggedError<ProjectSyncError>()("ProjectSyncError", {
  reason: Schema.Literals([
    "not_a_git_repository",
    "unsupported_name",
    "name_collision",
    "file_changed",
    "file_too_large",
    "disk_full",
    "file_system",
  ]),
  path: Schema.optional(PoolRelativePath),
  collidesWith: Schema.optional(PoolRelativePath),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const file = this.path ?? "A file";
    switch (this.reason) {
      case "not_a_git_repository":
        return "Agents on other machines need a project that uses Git.";
      case "unsupported_name":
        return `${file} has a name the other machine can't store.`;
      case "name_collision":
        return `${file} conflicts with ${this.collidesWith ?? "another file"} on a case- or Unicode-insensitive filesystem.`;
      case "file_changed":
        return `${file} changed while it was being synced. Retry when it stops changing.`;
      case "file_too_large":
        return `${file} is too large to send to the other machine.`;
      case "disk_full":
        return "The machine this agent runs on has no room for a copy of the project.";
      case "file_system":
        return "Could not sync the project with the machine this agent runs on.";
    }
  }
}

export interface ProjectSyncConflict {
  readonly path: PoolRelativePath;
  /** What the agent wrote, kept for the thread. Null when it deleted the file. */
  readonly agentVersion: ChatAttachment | null;
}

type FileMessage = "manifest" | "blob_chunk" | "blobs_needed" | "files" | "files_merged";
export type ProjectFilesToProject = Extract<PoolToProject, { readonly type: FileMessage }>;
export type ProjectFilesToHost = Extract<PoolToHost, { readonly type: FileMessage }>;

/** The project's own files. This side alone merges, so both machines end on the same content. */
export interface ProjectSide {
  readonly receive: (
    message: ProjectFilesToProject,
  ) => Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends what changed since the last sync, ignored files included. Run before each turn. */
  readonly beforeTurn: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends pending changes to files Git doesn't ignore, so the agent sees what a command did. */
  readonly flush: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  readonly conflicts: Stream.Stream<ProjectSyncConflict>;
}

/** The agent's temporary copy. */
export interface CopySide {
  /** Its folder is unique to the copy, so replacing it in text can't hit anything else. */
  readonly root: string;
  readonly ready: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  readonly receive: (
    message: ProjectFilesToHost,
  ) => Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Run on the host at a turn boundary to compare ignored files as well. */
  readonly beforeTurn: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends the agent's edits so far. Run before a command and before a turn is reported over. */
  readonly flush: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
}

/**
 * Neither side follows a link on the way to a file it reads or writes, and both check every path
 * against their own folder again: the other machine's agent chose it.
 */
export class ProjectSync extends Context.Service<
  ProjectSync,
  {
    /** A. The choice is absent until saved; entries that appeared since are still to be asked. */
    readonly ignoredFiles: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly host: EnvironmentId;
    }) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<PoolIgnoredEntry>;
        readonly choice: Option.Option<PoolIgnoredFilesChoice>;
      },
      ProjectSyncError
    >;
    readonly saveIgnoredFilesChoice: (
      choice: PoolIgnoredFilesChoice,
    ) => Effect.Effect<void, ProjectSyncError>;
    /** A. Without a saved choice, sends only what Git doesn't ignore. */
    readonly attachProject: (input: {
      readonly session: PoolProjectSession;
      readonly projectId: ProjectId;
      readonly projectRoot: string;
    }) => Effect.Effect<ProjectSide, ProjectSyncError | PoolSessionEndedError, Scope.Scope>;

    /** B. Reuses the thread's copy when it has one. The copy stays after the scope closes. */
    readonly attachCopy: (
      session: PoolHostSession,
    ) => Effect.Effect<CopySide, ProjectSyncError, Scope.Scope>;
    readonly discardCopy: (input: {
      readonly project: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, ProjectSyncError>;
    /** B. For a machine that left the pool. */
    readonly discardCopiesOf: (project: EnvironmentId) => Effect.Effect<void, ProjectSyncError>;
  }
>()("t3/agentPool/ProjectSync") {}

const leaseDuration = 7 * 24 * 60 * 60 * 1_000;
const GiB = 1024 ** 3;
// A change can include two 4096-character link targets plus a path, with JSON escaping.
const fileBatchSize = 180;
const journalEntry = Schema.Struct({
  path: PoolRelativePath,
  file: Schema.NullOr(PoolFile),
  editBase: Schema.optionalKey(Schema.NullOr(PoolFile)),
  blocked: Schema.optionalKey(Schema.Boolean),
});
type JournalEntry = typeof journalEntry.Type;
const parseJournal = Schema.decodeUnknownSync(Schema.fromJsonString(journalEntry));
const parseChoice = Schema.decodeUnknownSync(Schema.fromJsonString(PoolIgnoredFilesChoice));
const validPath = Schema.is(PoolRelativePath);

const isSyncError = Schema.is(ProjectSyncError);

function syncError(cause: unknown, path?: PoolRelativePath) {
  if (isSyncError(cause)) return cause;
  if (isUnsafePoolPath(cause)) {
    return new ProjectSyncError({
      reason: cause.other ? "name_collision" : "unsupported_name",
      ...(validPath(cause.path) ? { path: cause.path } : {}),
      ...(validPath(cause.other) ? { collidesWith: cause.other } : {}),
      cause,
    });
  }
  if (isOversizePoolFile(cause)) {
    return new ProjectSyncError({ reason: "file_too_large", path: cause.path, cause });
  }
  return new ProjectSyncError({
    reason: hasCode(cause, "ENOSPC", "EDQUOT")
      ? "disk_full"
      : isChangedPoolPath(cause)
        ? "file_changed"
        : "file_system",
    ...(path ? { path } : {}),
    cause,
  });
}

function io<A>(work: (signal: AbortSignal) => Promise<A>, path?: PoolRelativePath) {
  // Descriptor users finish before the session's scoped tree and blob store are closed.
  return Effect.tryPromise({ try: work, catch: (cause) => syncError(cause, path) }).pipe(
    Effect.uninterruptible,
  );
}

function key(value: string) {
  return NodeCrypto.createHash("sha256").update(value).digest("hex");
}

async function privateDirectory(path: string) {
  await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await NodeFSP.lstat(path);
  if (!info.isDirectory()) throw new Error("Pool state path is not a directory");
}

async function atomicText(path: string, text: string) {
  const stage = `${path}.${NodeCrypto.randomUUID()}`;
  try {
    await NodeFSP.writeFile(stage, text, { flag: "wx", mode: 0o600 });
    await NodeFSP.rename(stage, path);
  } finally {
    await NodeFSP.rm(stage, { force: true });
  }
}

async function optionalText(path: string) {
  try {
    return await NodeFSP.readFile(path, "utf8");
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

function selectedPaths(choice: PoolIgnoredFilesChoice | undefined) {
  const entries = new Map(choice?.entries.map(({ path, send }) => [path, send]));
  return (path: PoolRelativePath) => {
    let selected = false;
    withParents(path, (path) => {
      const answer = entries.get(path);
      if (answer === undefined) return false;
      selected = answer;
      return true;
    });
    return selected;
  };
}

const openTree = Effect.fnUntraced(function* (root: string) {
  return yield* Effect.acquireRelease(
    io(async () => new PoolTree(await NodeFSP.realpath(root))),
    (tree) => Effect.sync(() => tree.close()),
  );
});

const listedPaths = Effect.fnUntraced(function* (
  git: PoolGit,
  tree: PoolTree,
  mode: "visible" | "ignored",
  include: (path: PoolRelativePath) => boolean,
  gitDir?: string,
  pathspecs?: ReadonlyArray<PoolRelativePath>,
) {
  const listed = yield* git
    .paths(tree.root, mode, gitDir, pathspecs)
    .pipe(Effect.mapError(syncError));
  return yield* io(async () => {
    const paths = new Set<PoolRelativePath>();
    for (const entry of listed) {
      if (!include(entry.path)) continue;
      if (entry.directory) {
        for await (const path of walk(tree, entry.path)) if (include(path)) paths.add(path);
      } else paths.add(entry.path);
    }
    return paths;
  });
});

const scanFiles = Effect.fnUntraced(function* (input: {
  git: PoolGit;
  snapshot: PoolSnapshot;
  previous: Manifest;
  includeIgnored: boolean;
  selected: (path: PoolRelativePath) => boolean;
  gitDir?: string;
  ignoredPaths?: ReadonlyArray<PoolRelativePath>;
}) {
  const { git, snapshot, previous, includeIgnored, selected, gitDir, ignoredPaths } = input;
  const root = snapshot.tree.root;
  const paths = yield* listedPaths(git, snapshot.tree, "visible", () => true, gitDir);
  if (includeIgnored) {
    for (const pathspecs of ignoredPaths ? batches(ignoredPaths, 100) : [undefined]) {
      const ignored = yield* listedPaths(
        git,
        snapshot.tree,
        "ignored",
        selected,
        gitDir,
        pathspecs,
      );
      for (const path of ignored) paths.add(path);
    }
  }
  const current = yield* io((signal) => snapshot.scan(paths, signal));
  // Git's index lists tracked paths even after their file's removal.
  const addedToIgnore = includeIgnored
    ? []
    : [...previous.keys()].filter((path) => !paths.has(path));
  const eligible = yield* io(async () =>
    addedToIgnore.filter((path) => !snapshot.tree.parentBlocked(path)),
  );
  const preserve = yield* git.ignored(root, eligible, gitDir).pipe(Effect.mapError(syncError));
  return { current, preserve };
});

const saveConflict = Effect.fn("ProjectSync.saveConflict")(function* (
  attachmentsDir: string,
  snapshot: PoolSnapshot,
  path: PoolRelativePath,
  file: PoolFile | null,
) {
  if (file === null) return { path, agentVersion: null };
  return yield* io(async () => {
    const descriptor =
      file.type === "link"
        ? `Symbolic link target: ${JSON.stringify(file.target)}\n`
        : file.size === 0
          ? "The agent's version is an empty file.\n"
          : undefined;
    const name = (NodePath.basename(path).trim() || "conflict").slice(0, 230);
    const attachment = {
      type: "file" as const,
      id: NodeCrypto.randomUUID(),
      name: descriptor ? `${name}.txt` : name,
      mimeType: descriptor ? "text/plain" : "application/octet-stream",
      sizeBytes: descriptor ? Buffer.byteLength(descriptor) : file.type === "file" ? file.size : 0,
    };
    const destination = NodePath.join(attachmentsDir, attachmentRelativePath(attachment)!);
    await privateDirectory(attachmentsDir);
    if (descriptor !== undefined)
      await NodeFSP.writeFile(destination, descriptor, { flag: "wx", mode: 0o600 });
    else if (file.type === "file") {
      const source = snapshot.blobs.path(file.hash);
      await NodeFSP.copyFile(source, destination, NodeFSP.constants.COPYFILE_EXCL);
    }
    return { path, agentVersion: attachment };
  }, path);
});

function recoverChangingFile<A>(
  effect: Effect.Effect<A, ProjectSyncError | PoolSessionEndedError>,
) {
  return effect.pipe(
    Effect.catchIf(
      (error) => isSyncError(error) && error.reason === "file_changed",
      () => Effect.void,
    ),
  );
}

const projectSession = Effect.fn("ProjectSync.projectSession")(function* (input: {
  session: PoolProjectSession;
  snapshot: PoolSnapshot;
  git: PoolGit;
  loadChoice: Effect.Effect<PoolIgnoredFilesChoice | undefined, ProjectSyncError>;
  attachmentsDir: string;
}) {
  const { session, snapshot, git } = input;
  const root = snapshot.tree.root;
  const outbox = yield* makeOutbox(session.ended);
  const lock = yield* syncLock;
  const conflicts = yield* Queue.unbounded<ProjectSyncConflict>();
  const sender = makeSender<ProjectFilesToHost>(snapshot, session.send, io);
  const offered = new Set<PoolContentHash>();
  const advertised: Manifest = new Map();
  let selected = selectedPaths(undefined);
  let ignoredPaths: ReadonlyArray<PoolRelativePath> = [];

  const scan = Effect.fnUntraced(function* (includeIgnored: boolean, first: boolean) {
    if (includeIgnored) {
      const choice = yield* input.loadChoice;
      selected = selectedPaths(choice);
      ignoredPaths = choice?.entries.filter(({ send }) => send).map(({ path }) => path) ?? [];
    }
    const { current, preserve } = yield* scanFiles({
      git,
      snapshot,
      previous: advertised,
      includeIgnored,
      selected,
      ignoredPaths,
    });
    if (first) {
      for (const batch of batches(current, fileBatchSize)) {
        const files = batch.map(([path, file]) => {
          advertised.set(path, file);
          if (file.type === "file") offered.add(file.hash);
          return { path, file };
        });
        yield* outbox.offer(session.send({ type: "manifest", files, complete: false }));
      }
      yield* outbox.offer(session.send({ type: "manifest", files: [], complete: true }));
      return;
    }
    const changes = locateChanges(advertised, current, (path) => preserve.has(path));
    for (const batch of batches(changes, fileBatchSize)) {
      const edits = batch.map((path) => {
        const base = advertised.get(path) ?? null;
        const file = current.get(path) ?? null;
        setFile(advertised, path, file);
        return { path, base, file };
      });
      yield* outbox.offer(
        sender.withFiles(
          { type: "files", changes: edits },
          edits.map(({ file }) => file),
        ),
      );
    }
  });
  yield* lock.withPermit(scan(true, true));

  const mergeFile = Effect.fnUntraced(function* (
    change: PoolFileChange,
    allowed: boolean,
    names: Map<string, Map<string, string>>,
  ) {
    const { path, base, file: agent } = change;
    for (let attempt = 0; attempt < 4; attempt++) {
      const local = yield* io(() => snapshot.inspect(path, true), path);
      const { file: project, entry } = local;
      const result = yield* Effect.gen(function* () {
        if (!allowed) return { path, file: null, conflict: true };
        if (sameFile(project, agent)) return { path, file: project, conflict: false };
        const basedOnProject = sameFile(project, base);
        const merged = basedOnProject
          ? agent
          : yield* git
              .merge(root, snapshot.blobs, base, project, agent)
              .pipe(Effect.mapError(syncError));
        if (!basedOnProject && merged === null) return { path, file: project, conflict: true };
        const applied = yield* io(() => snapshot.apply(path, entry, merged, names), path).pipe(
          Effect.result,
        );
        if (applied._tag === "Success") return { path, file: merged, conflict: false };
        if (isBlockedPoolPath(applied.failure.cause))
          return { path, file: project, conflict: true };
        if (applied.failure.reason === "file_changed") return undefined;
        return yield* applied.failure;
      }).pipe(Effect.ensuring(Effect.sync(() => closeEntry(entry))));
      if (result) return result;
    }
    const local = yield* io(() => snapshot.inspect(path), path);
    return { path, file: local.file, conflict: true };
  });

  const receive = Effect.fn("ProjectSync.projectReceive")(
    function* (message: ProjectFilesToProject) {
      switch (message.type) {
        case "blob_chunk":
          yield* io(() => snapshot.blobs.receive(message));
          return;
        case "blobs_needed":
          if (message.hashes.some((hash) => !offered.has(hash))) {
            return yield* new ProjectSyncError({ reason: "file_system" });
          }
          yield* outbox.offer(
            Effect.forEach(message.hashes, (hash) => sender.sendBlob(hash, true), {
              discard: true,
            }),
          );
          return;
        case "files": {
          const files: PoolMergedFile[] = [];
          const names = new Map<string, Map<string, string>>();
          for (const change of message.changes) yield* io(async () => poolPath(change.path));
          const paths = yield* io(async () =>
            message.changes
              .map(({ path }) => path)
              .filter((path) => !snapshot.tree.parentBlocked(path)),
          );
          const checked = new Set(paths);
          const ignored = yield* git.ignored(root, paths).pipe(Effect.mapError(syncError));
          for (const change of message.changes) {
            const blocked = yield* io(
              async () => snapshot.tree.parentBlocked(change.path),
              change.path,
            );
            const excluded =
              blocked ||
              (checked.has(change.path)
                ? ignored.has(change.path)
                : (yield* git.ignored(root, [change.path]).pipe(Effect.mapError(syncError))).has(
                    change.path,
                  ));
            const allowed = !blocked && (!excluded || selected(change.path));
            const result = yield* mergeFile(change, allowed, names);
            if (result.conflict) {
              const conflict = yield* saveConflict(
                input.attachmentsDir,
                snapshot,
                change.path,
                change.file,
              );
              yield* Queue.offer(conflicts, conflict);
            }
            setFile(advertised, change.path, result.file);
            files.push(result);
          }
          for (const batch of batches(files, fileBatchSize)) {
            yield* outbox.offer(
              sender.withFiles(
                { type: "files_merged", files: batch },
                batch.map(({ file }) => file),
              ),
            );
          }
        }
      }
    },
    lock.withPermit,
    Effect.tapError(outbox.fail),
  );

  const flush = (includeIgnored: boolean) =>
    lock.withPermit(scan(includeIgnored, false)).pipe(Effect.andThen(outbox.drain()));
  yield* watchAttached(root, recoverChangingFile(flush(false)), outbox.fail);
  return {
    receive,
    beforeTurn: flush(true),
    flush: flush(false),
    conflicts: Stream.fromQueue(conflicts),
  } satisfies ProjectSide;
});

const copySession = Effect.fn("ProjectSync.copySession")(function* (input: {
  session: PoolHostSession;
  snapshot: PoolSnapshot;
  git: PoolGit;
  gitDir: string;
  journal: string;
}) {
  const { session, snapshot, git, gitDir, journal } = input;
  const root = snapshot.tree.root;
  const outbox = yield* makeOutbox(session.ended);
  const lock = yield* syncLock;
  const ready = yield* Deferred.make<void>();
  const baseline: Manifest = new Map();
  const editBases = new Map<PoolRelativePath, PoolFile | null>();
  const blocked = new Set<PoolRelativePath>();
  const pending = new Map<PoolRelativePath, PoolFile | null>();
  let received = yield* Deferred.make<void>();
  const manifest: Manifest = new Map();
  const spellings = new PathSpellings();
  const needed = new Map<PoolContentHash, number>();
  const projectBlobs = new Set<PoolContentHash>();
  let manifestComplete = false;
  let initialized = false;
  const sender = makeSender<ProjectFilesToProject>(snapshot, session.send, io);

  const update = (entry: JournalEntry) => {
    setFile(baseline, entry.path, entry.file);
    if (entry.editBase === undefined) editBases.delete(entry.path);
    else editBases.set(entry.path, entry.editBase);
    if (entry.blocked) blocked.add(entry.path);
    else blocked.delete(entry.path);
  };
  yield* io(async () => {
    const raw = await optionalText(journal);
    if (raw === undefined) return;
    const complete = raw.lastIndexOf("\n") + 1;
    for (const line of raw.slice(0, complete).split("\n")) if (line) update(parseJournal(line));
    if (complete < raw.length)
      await NodeFSP.truncate(journal, Buffer.byteLength(raw.slice(0, complete)));
  });

  const save = (entries: ReadonlyArray<JournalEntry>, compact = false) =>
    io(async () => {
      if (compact) {
        const paths = new Set([...baseline.keys(), ...editBases.keys()]);
        const lines = Array.from(paths, (path) =>
          JSON.stringify({
            path,
            file: baseline.get(path) ?? null,
            editBase: editBases.get(path),
            ...(blocked.has(path) ? { blocked: true } : {}),
          }),
        );
        await atomicText(journal, lines.map((line) => `${line}\n`).join(""));
      } else if (entries.length) {
        await NodeFSP.appendFile(
          journal,
          entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""),
          { mode: 0o600 },
        );
      }
    });

  const reconcile = Effect.fnUntraced(function* (
    path: PoolRelativePath,
    file: PoolFile | null,
    names: Map<string, Map<string, string>>,
    ack: boolean,
  ) {
    const previous = baseline.get(path) ?? null;
    const edited = editBases.get(path);
    const expected = ack
      ? pending.get(path)
      : edited === undefined
        ? blocked.has(path)
          ? null
          : previous
        : edited;
    let entry: JournalEntry = { path, file };
    for (let attempt = 0; attempt < 4; attempt++) {
      const local = yield* io(() => snapshot.inspect(path, true), path);
      const reconciled = yield* Effect.gen(function* () {
        if (sameFile(local.file, file)) return true;
        if ((!ack && pending.has(path)) || !sameFile(local.file, expected)) {
          entry = { path, file, editBase: expected ?? null };
          return true;
        }
        const result = yield* io(() => snapshot.apply(path, local.entry, file, names), path).pipe(
          Effect.result,
        );
        if (result._tag === "Success") return true;
        if (result.failure.reason === "file_changed") return false;
        if (isBlockedPoolPath(result.failure.cause)) {
          // Send the blocking local files first, then retry applying the project's path.
          entry = file === null ? { path, file } : { path, file, blocked: true };
          return true;
        }
        return yield* result.failure;
      }).pipe(Effect.ensuring(Effect.sync(() => closeEntry(local.entry))));
      if (reconciled) {
        update(entry);
        if (ack) pending.delete(path);
        return entry;
      }
    }
    return yield* new ProjectSyncError({ reason: "file_changed", path });
  });

  const retryBlocked = Effect.fnUntraced(function* (names: Map<string, Map<string, string>>) {
    const entries: JournalEntry[] = [];
    for (const path of blocked) {
      const entry = yield* reconcile(path, baseline.get(path) ?? null, names, false);
      if (!entry.blocked) entries.push(entry);
    }
    return entries;
  });

  const scan = Effect.fnUntraced(function* (includeIgnored: boolean) {
    yield* save(yield* retryBlocked(new Map()));
    const { current, preserve } = yield* scanFiles({
      git,
      snapshot,
      previous: baseline,
      gitDir,
      includeIgnored,
      selected: (path) => baseline.has(path) || editBases.has(path),
    });
    const needsAcknowledgement = Array.from(pending).some(
      ([path, file]) => !preserve.has(path) && !sameFile(current.get(path), file),
    );
    const changes = locateChanges(
      baseline,
      current,
      (path) => preserve.has(path) || blocked.has(path),
    );
    for (const batch of batches(
      changes.filter((path) => !pending.has(path)),
      fileBatchSize,
    )) {
      const edits: PoolFileChange[] = [];
      const bases: PoolFile[] = [];
      for (const path of batch) {
        const edited = editBases.get(path);
        const base = edited === undefined ? (baseline.get(path) ?? null) : edited;
        const file = current.get(path) ?? null;
        if (sameFile(base, file) && sameFile(baseline.get(path), file)) continue;
        if (
          base?.type === "file" &&
          !projectBlobs.has(base.hash) &&
          (yield* io(() => snapshot.blobs.has(base.hash, base.size)))
        )
          bases.push(base);
        edits.push({ path, base, file });
        pending.set(path, file);
      }
      if (edits.length > 0) {
        yield* outbox.offer(
          sender.withFiles({ type: "files", changes: edits }, [
            ...edits.map(({ file }) => file),
            ...bases,
          ]),
        );
      }
    }
    return needsAcknowledgement ? received : undefined;
  });

  const finishManifest = Effect.fnUntraced(function* () {
    if (!manifestComplete || needed.size > 0 || initialized) return;
    const names = new Map<string, Map<string, string>>();
    for (const path of locateChanges(baseline, manifest, () => false)) {
      yield* reconcile(path, manifest.get(path) ?? null, names, false);
    }
    yield* retryBlocked(names);
    yield* save([], true);
    manifest.clear();
    initialized = true;
    yield* Deferred.succeed(ready, undefined);
  });

  const receive = Effect.fn("ProjectSync.copyReceive")(
    function* (message: ProjectFilesToHost) {
      switch (message.type) {
        case "manifest":
          if (manifestComplete) return yield* new ProjectSyncError({ reason: "file_system" });
          yield* io(async () => {
            for (const { path, file } of message.files) {
              spellings.add(path);
              if (manifest.has(path)) throw new Error("Duplicate pool manifest path");
              manifest.set(path, file);
              if (file.type === "file") projectBlobs.add(file.hash);
            }
          });
          if (message.complete) {
            manifestComplete = true;
            const unique = new Map<PoolContentHash, number>();
            for (const file of manifest.values())
              if (file.type === "file") unique.set(file.hash, file.size);
            const cached = yield* io(async () => {
              const cached = new Set(await NodeFSP.readdir(snapshot.blobs.root));
              const retained = new Set<string>(unique.keys());
              for (const file of [...baseline.values(), ...editBases.values()]) {
                if (file?.type === "file") retained.add(file.hash);
              }
              for (const name of cached) {
                if (retained.has(name)) continue;
                await NodeFSP.rm(NodePath.join(snapshot.blobs.root, name), { force: true });
                cached.delete(name);
              }
              return cached;
            });
            for (const [hash, size] of unique) if (!cached.has(hash)) needed.set(hash, size);
            for (const hashes of batches(needed.keys())) {
              yield* outbox.offer(session.send({ type: "blobs_needed", hashes }));
            }
            yield* finishManifest();
          }
          return;
        case "blob_chunk": {
          const complete = yield* io(() => snapshot.blobs.receive(message));
          if (complete && needed.get(message.hash) === message.size) {
            needed.delete(message.hash);
            yield* finishManifest();
          }
          return;
        }
        case "files":
        case "files_merged": {
          for (const { file } of message.type === "files" ? message.changes : message.files) {
            if (file?.type === "file") projectBlobs.add(file.hash);
          }
          // Project edits can arrive while earlier manifest requests are still in flight.
          if (!initialized) {
            if (message.type === "files_merged")
              return yield* new ProjectSyncError({ reason: "file_system" });
            for (const { path, file } of message.changes) {
              yield* io(async () => poolPath(path));
              if (
                file?.type === "file" &&
                (yield* io(() => snapshot.blobs.has(file.hash, file.size)))
              ) {
                needed.delete(file.hash);
              }
              setFile(manifest, path, file);
            }
            yield* finishManifest();
            return;
          }
          const entries: JournalEntry[] = [];
          const names = new Map<string, Map<string, string>>();
          const ack = message.type === "files_merged";
          for (const { path, file } of ack ? message.files : message.changes) {
            if (ack && !pending.has(path))
              return yield* new ProjectSyncError({ reason: "file_system" });
            entries.push(yield* reconcile(path, file, names, ack));
          }
          for (const entry of yield* retryBlocked(names)) entries.push(entry);
          yield* save(entries);
          if (ack) {
            yield* Deferred.succeed(received, undefined);
            received = yield* Deferred.make<void>();
          }
        }
      }
    },
    lock.withPermit,
    Effect.tapError(outbox.fail),
  );

  const readyEffect = Effect.raceFirst(Deferred.await(ready), outbox.failure);
  const flush = Effect.fnUntraced(function* (includeIgnored: boolean) {
    yield* readyEffect;
    while (true) {
      const wait = yield* lock.withPermit(scan(includeIgnored));
      if (wait === undefined) break;
      yield* Effect.raceFirst(Deferred.await(wait), outbox.failure);
    }
    yield* outbox.drain();
  });
  yield* watchAttached(
    root,
    readyEffect.pipe(
      Effect.andThen(recoverChangingFile(lock.withPermit(scan(false)).pipe(Effect.asVoid))),
    ),
    outbox.fail,
  );
  return {
    root,
    ready: readyEffect,
    receive,
    beforeTurn: flush(true),
    flush: flush(false),
  } satisfies CopySide;
});

const make = Effect.gen(function* () {
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const git = poolGit(yield* VcsProcess.VcsProcess);
  const state = NodePath.join(stateDir, "agent-pool");
  const copies = NodePath.join(state, "copies");
  const choices = NodePath.join(state, "ignored");
  const active = new Map<string, Scope.Closeable>();
  const lifecycle = yield* Semaphore.make(1);
  const expiryChanged = yield* Queue.sliding<void>(1);

  const choiceFile = (project: ProjectId, host: EnvironmentId) =>
    NodePath.join(choices, key(JSON.stringify([project, host])));
  const copyDir = (project: EnvironmentId, thread: ThreadId) =>
    NodePath.join(copies, key(project), key(thread));

  const loadChoice = (project: ProjectId, host: EnvironmentId) =>
    io(async () => {
      const text = await optionalText(choiceFile(project, host));
      return text === undefined ? undefined : parseChoice(text);
    });

  const requireGit = Effect.fnUntraced(function* (root: string) {
    const result = yield* git
      .run(root, ["rev-parse", "--is-inside-work-tree"])
      .pipe(Effect.mapError(syncError));
    if (result.exitCode !== 0 || result.stdout.trim() !== "true") {
      return yield* new ProjectSyncError({ reason: "not_a_git_repository" });
    }
  });

  const ignoredFiles = Effect.fn("ProjectSync.ignoredFiles")(function* ({
    projectId,
    projectRoot,
    host,
  }: Parameters<ProjectSync["Service"]["ignoredFiles"]>[0]) {
    const choice = yield* loadChoice(projectId, host);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tree = yield* openTree(projectRoot);
        yield* requireGit(tree.root);
        const listed = yield* git
          .paths(tree.root, "ignoredEntries")
          .pipe(Effect.mapError(syncError));
        const entries = yield* io(async () => {
          const offered = new PathSpellings();
          const entries: PoolIgnoredEntry[] = [];
          const choicesByPath = new Map(choice?.entries.map((entry) => [entry.path, entry.send]));
          for (const { path, directory } of listed) {
            offered.add(path);
            let bytes = 0;
            if (directory) {
              for await (const child of walk(tree, path)) {
                const entry = tree.entry(child);
                if (entry?.kind === "file") bytes += Number(entry.stat.size);
                closeEntry(entry);
              }
            } else {
              const entry = tree.entry(path);
              if (entry?.kind === "file") bytes = Number(entry.stat.size);
              closeEntry(entry);
            }
            entries.push({
              path,
              kind: directory ? "directory" : "file",
              bytes,
              preselected: choicesByPath.get(path) ?? (!directory || bytes <= GiB),
            });
          }
          return entries;
        });
        return { entries, choice: Option.fromNullishOr(choice) };
      }),
    );
  });

  const saveIgnoredFilesChoice = Effect.fn("ProjectSync.saveIgnoredFilesChoice")(function* (
    choice: PoolIgnoredFilesChoice,
  ) {
    yield* io(async () => {
      for (const { path } of choice.entries) poolPath(path);
      await privateDirectory(choices);
      await atomicText(choiceFile(choice.projectId, choice.environmentId), JSON.stringify(choice));
    });
  });

  const attachProject = Effect.fn("ProjectSync.attachProject")(function* ({
    session,
    projectId,
    projectRoot,
  }: Parameters<ProjectSync["Service"]["attachProject"]>[0]) {
    const tree = yield* openTree(projectRoot);
    yield* requireGit(tree.root);
    const blobRoot = yield* Effect.acquireRelease(
      io(async () => {
        await privateDirectory(state);
        return NodeFSP.mkdtemp(NodePath.join(state, "project-"));
      }),
      (path) => io(() => NodeFSP.rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
    );
    const snapshot = new PoolSnapshot(tree, new PoolBlobs(blobRoot));
    return yield* projectSession({
      session,
      snapshot,
      git,
      loadChoice: loadChoice(projectId, session.peer),
      attachmentsDir,
    });
  });

  const attachCopy = Effect.fn("ProjectSync.attachCopy")(function* (session: PoolHostSession) {
    const directory = copyDir(session.peer, session.threadId);
    if (active.has(directory)) return yield* new ProjectSyncError({ reason: "file_system" });
    const parent = yield* Scope.Scope;
    const scope = yield* Scope.fork(parent);
    active.set(directory, scope);
    const touch = Effect.fnUntraced(function* () {
      const now = (yield* Clock.currentTimeMillis) / 1_000;
      yield* io(() => NodeFSP.utimes(directory, now, now));
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.gen(function* () {
        yield* touch().pipe(Effect.ignore);
        active.delete(directory);
        yield* Queue.offer(expiryChanged, undefined);
      }),
    );
    const open = Effect.gen(function* () {
      const root = NodePath.join(directory, "work");
      const gitDir = NodePath.join(directory, "excludes.git");
      const blobRoot = NodePath.join(directory, "blobs");
      yield* io(async () => {
        await privateDirectory(root);
        await privateDirectory(blobRoot);
      });
      yield* touch();
      yield* Effect.sleep("1 hour").pipe(
        Effect.andThen(touch()),
        Effect.ignore,
        Effect.forever,
        Effect.forkScoped,
      );
      const localGit = yield* io(() =>
        NodeFSP.lstat(NodePath.join(root, ".git")).catch((error: unknown) => {
          if (!hasCode(error, "ENOENT")) throw error;
        }),
      );
      if (localGit && !localGit.isDirectory()) {
        return yield* new ProjectSyncError({ reason: "file_system" });
      }
      if (!localGit) {
        const result = yield* git
          .run(root, ["init", "--quiet", "--template=", "--initial-branch=main"], {
            isolated: true,
          })
          .pipe(Effect.mapError(syncError));
        if (result.exitCode !== 0) return yield* new ProjectSyncError({ reason: "file_system" });
      }
      const needsExcludesGit = yield* io(
        async () =>
          !(
            await NodeFSP.lstat(gitDir).catch((error: unknown) => {
              if (!hasCode(error, "ENOENT")) throw error;
            })
          )?.isDirectory(),
      );
      if (needsExcludesGit) {
        const result = yield* git
          .run(root, ["init", "--quiet", "--bare", "--template=", gitDir], { isolated: true })
          .pipe(Effect.mapError(syncError));
        if (result.exitCode !== 0) return yield* new ProjectSyncError({ reason: "file_system" });
      }
      const tree = yield* openTree(root);
      const blobs = new PoolBlobs(blobRoot);
      yield* Effect.addFinalizer(() => io(() => blobs.clearPartial()).pipe(Effect.ignore));
      return yield* copySession({
        session,
        snapshot: new PoolSnapshot(tree, blobs),
        git,
        gitDir,
        journal: NodePath.join(directory, "baseline.jsonl"),
      });
    });
    return yield* Scope.provide(scope)(open).pipe(
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  }, lifecycle.withPermit);

  const discard = Effect.fnUntraced(function* (directory: string) {
    const scope = active.get(directory);
    if (scope) yield* Scope.close(scope, Exit.void);
    yield* io(() => NodeFSP.rm(directory, { recursive: true, force: true }));
    yield* Queue.offer(expiryChanged, undefined);
  });

  const discardCopy = Effect.fn("ProjectSync.discardCopy")(function* ({
    project,
    threadId,
  }: Parameters<ProjectSync["Service"]["discardCopy"]>[0]) {
    yield* discard(copyDir(project, threadId));
  }, lifecycle.withPermit);

  const discardCopiesOf = Effect.fn("ProjectSync.discardCopiesOf")(function* (
    project: EnvironmentId,
  ) {
    const directory = NodePath.join(copies, key(project));
    for (const [copy, scope] of active) {
      if (NodePath.dirname(copy) === directory) yield* Scope.close(scope, Exit.void);
    }
    yield* io(() => NodeFSP.rm(directory, { recursive: true, force: true }));
    yield* Queue.offer(expiryChanged, undefined);
  }, lifecycle.withPermit);

  const expire = Effect.fn("ProjectSync.expireCopies")(function* () {
    const now = yield* Clock.currentTimeMillis;
    return yield* io(async () => {
      let next: number | undefined;
      const folders = (path: string) =>
        NodeFSP.readdir(path, { withFileTypes: true }).catch((error: unknown) => {
          if (hasCode(error, "ENOENT")) return [];
          throw error;
        });
      for (const project of await folders(copies)) {
        if (!project.isDirectory() || !/^[a-f0-9]{64}$/.test(project.name)) continue;
        const base = NodePath.join(copies, project.name);
        for (const thread of await folders(base)) {
          if (!thread.isDirectory() || !/^[a-f0-9]{64}$/.test(thread.name)) continue;
          const directory = NodePath.join(base, thread.name);
          if (active.has(directory)) continue;
          const due = (await NodeFSP.lstat(directory)).mtimeMs + leaseDuration;
          if (due <= now) await NodeFSP.rm(directory, { recursive: true, force: true });
          else next = Math.min(next ?? due, due);
        }
      }
      return next === undefined ? undefined : Math.max(0, next - now);
    });
  }, lifecycle.withPermit);

  yield* Effect.gen(function* () {
    const next = yield* expire().pipe(
      Effect.catch((error) => Effect.logWarning(error.message).pipe(Effect.as(60_000))),
    );
    const wake = Queue.take(expiryChanged);
    if (next === undefined) yield* wake;
    else yield* wake.pipe(Effect.timeoutOption(next));
  }).pipe(Effect.forever, Effect.forkScoped);

  return ProjectSync.of({
    ignoredFiles,
    saveIgnoredFilesChoice,
    attachProject,
    attachCopy,
    discardCopy,
    discardCopiesOf,
  });
});

export const layer = Layer.effect(ProjectSync, make);
