// oxlint-disable effecttsgo/node-builtin-import -- private blob storage and descriptor-relative project operations need the Node filesystem
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  POOL_LARGE_IGNORED_FOLDER_BYTES,
  PoolRelativePath,
  type PoolIgnoredEntry,
  PoolIgnoredFilesChoice,
} from "@t3tools/contracts/agentPool";
import { type EnvironmentId, type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  MAX_POOL_BLOB_BYTES,
  PoolFile,
  type PoolContentHash,
  type PoolCopyRules,
  type PoolFileChange,
  type PoolMergedFile,
} from "@t3tools/contracts/agentPoolWire";
import {
  attachmentFileExtension,
  attachmentRelativePath,
  createAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AgentSandbox from "./AgentSandbox.ts";
import { isPoolGitError, poolGit, type PoolGit, type PoolRepository } from "./PoolGit.ts";
import { isIgnoreFile, LeftOut, learnQuiet, PathScope, projectFiles } from "./PoolProjectFiles.ts";
import {
  isBlockedPoolPath,
  isChangedPoolPath,
  isCorruptPoolBlob,
  closeEntry,
  hasCode,
  type NameCache,
  pacer,
  PoolTree,
  poolPath,
  isUnsafePoolPath,
} from "./PoolFilesystem.ts";
import {
  locateChanges,
  isLeftOutPath,
  isLoss,
  isMissing,
  type LeftOutReason,
  type Manifest,
  PathSpellings,
  PoolBlobs,
  PoolSnapshot,
  sameFile,
  setFile,
  withParents,
} from "./PoolSnapshot.ts";
import {
  batches,
  makeChangedPaths,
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
    "disk_full",
    "mass_deletion",
    "file_system",
  ]),
  path: Schema.optional(PoolRelativePath),
  /** For `mass_deletion`: the files the copy lost, of how many. */
  lost: Schema.optional(Schema.Number),
  total: Schema.optional(Schema.Number),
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
      case "mass_deletion":
        return `The agent's copy of the project lost ${this.lost ?? "many"} of ${this.total ?? "its"} files, so syncing stopped before removing them here. The copy starts over next time.`;
      // Either machine can be the one that says these.
      case "disk_full":
        return "Couldn't sync the project: a disk is full. Free up space on the project's machine or the agent's.";
      case "file_system":
        return this.path === undefined
          ? "Couldn't sync the project between its machine and the agent's."
          : `Couldn't sync ${this.path} between the project's machine and the agent's.`;
    }
  }
}

export interface ProjectSyncConflict {
  readonly path: PoolRelativePath;
  /** What the agent wrote, kept for the thread. Null when it deleted the file. */
  readonly agentVersion: ChatAttachment | null;
  /** The project can't take any edit there, so the agent mustn't just try again. */
  readonly refused: boolean;
}

/** A path that isn't synced, and why. */
export interface ProjectSyncLeftOut {
  readonly path: string;
  readonly reason: LeftOutReason;
}

type FileMessage =
  | "manifest"
  | "blob_chunk"
  | "blobs_needed"
  | "files"
  | "files_merged"
  | "prune"
  | "pruned";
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
  /** What the agent doesn't see, as of the last scan. */
  readonly leftOut: Effect.Effect<ReadonlyArray<ProjectSyncLeftOut>>;
}

/** The agent's temporary copy. */
export interface CopySide {
  /** Its folder is unique to the copy, so replacing it in text can't hit anything else. */
  readonly root: string;
  readonly ready: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  readonly receive: (
    message: ProjectFilesToHost,
  ) => Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Run on the host at both ends of a turn to compare ignored files as well. */
  readonly beforeTurn: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends the agent's edits so far, ignored files excluded. Run before a command. */
  readonly flush: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** What the agent wrote that the project can't receive. */
  readonly leftOut: Effect.Effect<ReadonlyArray<ProjectSyncLeftOut>>;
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
      readonly checkOnly?: boolean | undefined;
    }) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<PoolIgnoredEntry>;
        readonly choice: Option.Option<PoolIgnoredFilesChoice>;
        /** Their size and content can't be read, so they are never sent. */
        readonly leftOut: ReadonlyArray<ProjectSyncLeftOut>;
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
    /** B. The threads of a machine's projects that have a copy here. */
    readonly heldCopies: (
      project: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectSyncError>;
    /** B. For a machine that left the pool. */
    readonly discardCopiesOf: (project: EnvironmentId) => Effect.Effect<void, ProjectSyncError>;
  }
>()("t3/agentPool/ProjectSync") {}

/**
 * How many bytes of new file versions pile up before both machines drop the ones nothing needs.
 * It bounds what a long session leaves on disk, and source edits alone rarely reach it, which
 * matters because the first change to a file afterwards sends its old version again.
 */
export const PoolBlobLimit = Context.Reference<number>("t3/agentPool/PoolBlobLimit", {
  defaultValue: () => 512 * 1024 * 1024,
});

const leaseDuration = 7 * 24 * 60 * 60 * 1_000;
// A change can include two 4096-character link targets plus a path, with JSON escaping.
const fileBatchSize = 180;
// Two blobs per change, and one large file with its base on top of a full batch.
const maxUnusedBlobs = 2 * fileBatchSize;
const maxUnusedBlobBytes = 4 * MAX_POOL_BLOB_BYTES;
// Agents have no shell on the host, so they delete files one at a time.
const freeLosses = 50;
const lossShare = 0.1;
const journalEntry = Schema.Struct({
  path: PoolRelativePath,
  file: Schema.NullOr(PoolFile),
  editBase: Schema.optionalKey(Schema.NullOr(PoolFile)),
  blocked: Schema.optionalKey(Schema.Boolean),
  /** What was about to be written when the entry was saved. The disk may hold either. */
  next: Schema.optionalKey(Schema.NullOr(PoolFile)),
});
type JournalEntry = typeof journalEntry.Type;
const parseJournal = Schema.decodeUnknownSync(Schema.fromJsonString(journalEntry));
const parsePaths = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(PoolRelativePath)));
const parseChoice = Schema.decodeUnknownSync(Schema.fromJsonString(PoolIgnoredFilesChoice));
const validPath = Schema.is(PoolRelativePath);

const isSyncError = Schema.is(ProjectSyncError);

function syncError(cause: unknown, path?: PoolRelativePath): ProjectSyncError {
  if (isSyncError(cause)) return cause;
  if (isPoolGitError(cause) && cause.cause !== undefined) return syncError(cause.cause, path);
  if (isUnsafePoolPath(cause)) {
    return new ProjectSyncError({
      reason: cause.other ? "name_collision" : "unsupported_name",
      ...(validPath(cause.path) ? { path: cause.path } : {}),
      ...(validPath(cause.other) ? { collidesWith: cause.other } : {}),
      cause,
    });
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

/** For long reads. A stop ends them early, but still waits until they let go of their files. */
function longIo<A>(work: (signal: AbortSignal) => Promise<A>) {
  return Effect.suspend(() => {
    const stop = new AbortController();
    const running = work(stop.signal);
    return Effect.tryPromise({ try: () => running, catch: (cause) => syncError(cause) }).pipe(
      Effect.onInterrupt(() =>
        Effect.promise(async () => {
          stop.abort();
          await running.catch(() => undefined);
        }),
      ),
    );
  });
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

function answers(choice: PoolIgnoredFilesChoice | undefined) {
  const entries = new Map(choice?.entries.map(({ path, send }) => [path, send]));
  return (path: PoolRelativePath) => {
    let answer: boolean | undefined;
    withParents(path, (path) => (answer = entries.get(path)) !== undefined);
    return answer;
  };
}

/**
 * A link that could lead out of the copy isn't made there: the agent's own tools follow links, and
 * its machine checks where they point before writing, not while. Only leading `..` can be judged,
 * since one after a name starts wherever that name leads.
 */
function leavesCopy(path: PoolRelativePath, target: string) {
  if (NodePath.isAbsolute(target)) return true;
  const up = /^(\.\.?(\/+|$))*/.exec(target)![0];
  return (
    up.split("/").filter((part) => part === "..").length >= path.split("/").length ||
    target.slice(up.length).split("/").includes("..")
  );
}

const openTree = Effect.fnUntraced(function* (root: string) {
  return yield* Effect.acquireRelease(
    io(async () => new PoolTree(await NodeFSP.realpath(root))),
    (tree) => Effect.sync(() => tree.close()),
  );
});

const saveConflict = Effect.fn("ProjectSync.saveConflict")(function* (
  attachmentsDir: string,
  threadId: ThreadId,
  snapshot: PoolSnapshot,
  path: PoolRelativePath,
  file: PoolFile | null,
  refused: boolean,
) {
  if (file === null) return { path, agentVersion: null, refused };
  return yield* io(async () => {
    const descriptor =
      file.type === "link"
        ? `Symbolic link target: ${JSON.stringify(file.target)}\n`
        : file.size === 0
          ? "The agent's version is an empty file.\n"
          : undefined;
    const name = (NodePath.basename(path).trim() || "conflict").slice(0, 230);
    const fileName = descriptor ? `${name}.txt` : name;
    const id = createAttachmentId(threadId, attachmentFileExtension(fileName));
    if (id === null) throw new Error("The thread can't own an attachment");
    const attachment = {
      type: "file" as const,
      id,
      name: fileName,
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
    return { path, agentVersion: attachment, refused };
  }, path);
});

/** Reads only what changed, or everything when Git can't tell what a changed path means. */
function scanChanged<A, E>(
  scan: (scope?: PathScope) => Effect.Effect<A, E>,
  scope: PathScope | undefined,
) {
  return scope ? scan(scope).pipe(Effect.catch(() => scan())) : scan();
}

const projectSession = Effect.fn("ProjectSync.projectSession")(function* (input: {
  session: PoolProjectSession;
  snapshot: PoolSnapshot;
  git: PoolGit;
  rulesDir: string;
  loadChoice: Effect.Effect<PoolIgnoredFilesChoice | undefined, ProjectSyncError>;
  withheld: Set<PoolRelativePath>;
  saveWithheld: Effect.Effect<void, ProjectSyncError>;
  rebuild: string | null;
  /** Makes the next session start the copy over. */
  requestRebuild: Effect.Effect<void, ProjectSyncError>;
  attachmentsDir: string;
  blobLimit: number;
}) {
  const { session, snapshot, git } = input;
  const { tree } = snapshot;
  const outbox = yield* makeOutbox(session.ended);
  const lock = yield* syncLock;
  const conflicts = yield* Queue.unbounded<ProjectSyncConflict>();
  const sender = makeSender<ProjectFilesToHost>(snapshot, session.send, io);
  const offered = new Set<PoolContentHash>();
  const advertised: Manifest = new Map();
  /** Ignored files that were sent. They sync between turns. */
  const late = new Set<PoolRelativePath>();
  const leftOut = new LeftOut();
  const changes = yield* makeChangedPaths;
  let answer = answers(undefined);
  let chosen: ReadonlyArray<PoolRelativePath> = [];
  const files = projectFiles({
    git,
    tree,
    leftOut,
    rulesDir: input.rulesDir,
    answer: (path) => answer(path),
    withheld: input.withheld,
  });
  let losses = 0;
  let filesAtTurnStart = 0;
  let pruning = false;

  // The copy has to stop counting on old blobs before this side drops any.
  const pruneWhenDue = Effect.suspend(() => {
    if (pruning || snapshot.blobs.added <= input.blobLimit) return Effect.void;
    pruning = true;
    return outbox.offer(
      Effect.suspend(() => {
        sender.forget();
        return session.send({ type: "prune" });
      }),
    );
  });
  /** The merge bases, what a scan expects to find, and what is sent or about to be. */
  const prune = Effect.suspend(() => {
    const keep = new Set([...snapshot.stored(), ...sender.sent, ...sender.queued()]);
    for (const file of advertised.values()) if (file.type === "file") keep.add(file.hash);
    return io(() => snapshot.blobs.prune(keep));
  });

  const read = Effect.fnUntraced(function* (includeIgnored: boolean, scope?: PathScope) {
    if (includeIgnored) {
      const choice = yield* input.loadChoice;
      answer = answers(choice);
      chosen = choice?.entries.filter(({ send }) => send).map(({ path }) => path) ?? [];
    }
    leftOut.forget(
      (path) =>
        includeIgnored ||
        ((!scope || scope.has(path)) && answer(path as PoolRelativePath) !== true),
    );
    const visible = yield* files.visible(scope).pipe(Effect.mapError((cause) => syncError(cause)));
    const ignored = includeIgnored
      ? yield* files.ignored(chosen).pipe(Effect.mapError((cause) => syncError(cause)))
      : undefined;
    const known = scope
      ? [...advertised.keys()].filter((path) => scope.has(path))
      : [...advertised.keys()];
    const paths = new Set([...visible, ...(ignored ?? [])]);
    for (const path of known) if (includeIgnored || !late.has(path)) paths.add(path);
    const { current, kept, asked } = yield* longIo((signal) =>
      snapshot.scan(paths, signal, leftOut.add),
    );
    const listed = (listing: ReadonlySet<PoolRelativePath>, path: PoolRelativePath) =>
      listing.has(path) || listing.has(asked.get(path) ?? path);
    if (ignored) late.clear();
    for (const path of current.keys()) {
      if (listed(visible, path)) continue;
      if (!ignored) kept.add(path);
      else if (listed(ignored, path)) late.add(path);
      // Ignored since it was sent, and not chosen: the copy gives it up.
      else current.delete(path);
    }
    if (!scope) {
      yield* io(async () => {
        const spellings = new PathSpellings();
        for (const path of current.keys()) spellings.add(path);
      });
      if (includeIgnored) snapshot.retain(current, kept);
      changes.quiet.clear();
    }
    return { visible, current, kept, known };
  });

  const start = Effect.gen(function* () {
    const { visible, current } = yield* read(true);
    const excludes = yield* files
      .freeze(visible)
      .pipe(Effect.mapError((cause) => syncError(cause)));
    for (const batch of batches(current, fileBatchSize)) {
      const files = batch.map(([path, file]) => {
        advertised.set(path, file);
        if (file.type === "file") offered.add(file.hash);
        return { path, file, ...(late.has(path) ? { ignored: true } : {}) };
      });
      yield* outbox.offer(session.send({ type: "manifest", files, complete: false }));
    }
    filesAtTurnStart = advertised.size;
    const rules: PoolCopyRules = {
      excludes: excludes.length > 1024 * 1024 ? "" : excludes,
      ignored: chosen,
      rebuild: input.rebuild,
    };
    yield* outbox.offer(session.send({ type: "manifest", files: [], complete: true, rules }));
    // The first copy of the project isn't an old version of anything.
    snapshot.blobs.added = 0;
  });

  const scan = Effect.fnUntraced(function* (includeIgnored: boolean, scope?: PathScope) {
    const { visible, current, kept, known } = yield* read(includeIgnored, scope);
    const changed = locateChanges(
      advertised,
      current,
      (path) => kept.has(path) || (!includeIgnored && late.has(path)),
      known,
    );
    for (const batch of batches(changed, fileBatchSize)) {
      const edits = batch.map((path) => {
        const base = advertised.get(path) ?? null;
        const file = current.get(path) ?? null;
        setFile(advertised, path, file);
        if (file === null) late.delete(path);
        return { path, base, file };
      });
      yield* outbox.offer(
        sender.withFiles(
          { type: "files", changes: edits },
          edits.map(({ file }) => file),
        ),
      );
    }
    yield* pruneWhenDue;
    return visible;
  });
  yield* lock.withPermit(start);

  /** Folders a synced file left, where an agent's other spelling is a rename and not its own. */
  const vacated = new Set<string>();
  const inUse = (folder: string) => {
    for (const path of advertised.keys())
      if (!late.has(path) && path.startsWith(`${folder}/`)) return true;
    return false;
  };
  const respell = Effect.fnUntraced(function* (path: PoolRelativePath, names: NameCache) {
    while (true) {
      const folder = yield* io(async () => tree.misspelled(path, names), path);
      if (!folder || !vacated.has(folder.from) || inUse(folder.from)) return;
      const exposes = yield* files
        .exposes(folder.from, folder.to)
        .pipe(Effect.mapError((cause) => syncError(cause)));
      if (exposes) return;
      if (!(yield* io(async () => tree.respell(folder, names), path))) return;
    }
  });
  const mergeFile = Effect.fnUntraced(function* (change: PoolFileChange, names: NameCache) {
    const { path, base, file: agent } = change;
    const refused = { path, file: null, conflict: true, refused: true };
    if (agent) yield* respell(path, names);
    for (let attempt = 0; attempt < 4; attempt++) {
      // Another spelling of a name can open a file the agent may not have.
      if (!(yield* io(async () => tree.exact(path, names), path)))
        return agent ? refused : { path, file: null, conflict: false };
      const inspected = yield* io(() => snapshot.inspect(path, { hold: true }), path).pipe(
        Effect.result,
      );
      if (inspected._tag === "Failure") {
        if (isLeftOutPath(inspected.failure.cause)) return refused;
        if (inspected.failure.reason === "file_changed") break;
        return yield* inspected.failure;
      }
      const { file: project, entry } = inspected.success;
      const result = yield* Effect.gen(function* () {
        if (sameFile(project, agent)) return { path, file: project, conflict: false };
        const basedOnProject = sameFile(project, base);
        const merged = basedOnProject
          ? agent
          : yield* git
              .merge(snapshot.blobs, base, project, agent)
              .pipe(Effect.mapError((cause) => syncError(cause)));
        if (!basedOnProject && merged === null) return { path, file: project, conflict: true };
        const applied = yield* io(
          () => snapshot.apply(path, entry, merged, names, true),
          path,
        ).pipe(Effect.result);
        if (applied._tag === "Success") return { path, file: merged, conflict: false };
        const { cause, reason } = applied.failure;
        if (isUnsafePoolPath(cause)) return refused;
        if (isBlockedPoolPath(cause) || hasCode(cause, "EACCES", "EPERM", "ENAMETOOLONG"))
          return { path, file: project, conflict: true, refused: true };
        if (reason === "file_changed") return undefined;
        return yield* applied.failure;
      }).pipe(Effect.ensuring(Effect.sync(() => closeEntry(entry))));
      if (result) return result;
    }
    // The user keeps changing it. The copy goes back to what it was last sent.
    return { path, file: advertised.get(path) ?? null, conflict: true };
  });

  const refuseLosses = Effect.fnUntraced(function* (
    message: Extract<ProjectFilesToProject, { readonly type: "files" }>,
  ) {
    const found = message.changes.filter(({ path, file }) =>
      isLoss(advertised.get(path), file),
    ).length;
    const lost = losses + Math.max(found, message.losses ?? 0);
    if (lost > freeLosses && lost > filesAtTurnStart * lossShare) {
      yield* input.requestRebuild;
      return yield* new ProjectSyncError({
        reason: "mass_deletion",
        lost,
        total: filesAtTurnStart,
      });
    }
    losses += found;
  });

  const unused = new Set<PoolContentHash>();
  let unusedBytes = 0;
  const receive = Effect.fn("ProjectSync.projectReceive")(
    function* (message: ProjectFilesToProject) {
      yield* outbox.open;
      switch (message.type) {
        case "blob_chunk":
          if (message.offset === 0) {
            unused.add(message.hash);
            unusedBytes += message.size;
          }
          if (unused.size > maxUnusedBlobs || unusedBytes > maxUnusedBlobBytes) {
            return yield* new ProjectSyncError({ reason: "file_system" });
          }
          yield* io(() => snapshot.blobs.receive(message));
          return;
        case "blobs_needed":
          if (message.hashes.some((hash) => !offered.has(hash))) {
            return yield* new ProjectSyncError({ reason: "file_system" });
          }
          yield* outbox.offer(sender.resend(message.hashes));
          return;
        case "pruned":
          if (!pruning) return yield* new ProjectSyncError({ reason: "file_system" });
          pruning = false;
          if (message.done) yield* prune;
          // Still making its first copy. Asked again once as much again has piled up.
          else snapshot.blobs.added = 0;
          return;
        case "files": {
          unused.clear();
          unusedBytes = 0;
          for (const change of message.changes) yield* io(async () => poolPath(change.path));
          yield* refuseLosses(message);
          const merged: PoolMergedFile[] = [];
          const names: NameCache = new Map();
          const reachable = yield* io(async () =>
            message.changes.map(({ path }) => path).filter((path) => !tree.parentBlocked(path)),
          );
          const accepted = yield* files
            .accepted(reachable)
            .pipe(Effect.mapError((cause) => syncError(cause)));
          if (message.changes.some(({ path }) => accepted.has(path) && isIgnoreFile(path))) {
            const entries = yield* files
              .ignoredEntries()
              .pipe(Effect.mapError((cause) => syncError(cause)));
            for (const { path } of entries) input.withheld.add(path);
            yield* input.saveWithheld;
          }
          for (const change of message.changes) {
            const outcome = accepted.has(change.path)
              ? yield* mergeFile(change, names)
              : { path: change.path, file: null, conflict: true, refused: true };
            const result: PoolMergedFile = {
              path: outcome.path,
              file: outcome.file,
              conflict: outcome.conflict,
            };
            if (outcome.conflict) {
              const conflict = yield* saveConflict(
                input.attachmentsDir,
                session.threadId,
                snapshot,
                change.path,
                change.file,
                "refused" in outcome,
              );
              yield* Queue.offer(conflicts, conflict);
            }
            if (!result.file && advertised.has(change.path) && !late.has(change.path))
              withParents(change.path, (path) => (vacated.add(path), false));
            setFile(advertised, change.path, result.file);
            merged.push(result);
          }
          for (const batch of batches(merged, fileBatchSize)) {
            yield* outbox.offer(
              sender.withFiles(
                { type: "files_merged", files: batch },
                batch.map(({ file }) => file),
              ),
            );
          }
          yield* pruneWhenDue;
        }
      }
    },
    lock.withPermit,
    Effect.tapError(outbox.fail),
  );

  const flush = Effect.fnUntraced(function* (includeIgnored: boolean) {
    yield* lock.withPermit(
      Effect.suspend(() => {
        changes.take();
        return scan(includeIgnored);
      }),
    );
    yield* outbox.drain();
  });
  yield* watchAttached(
    tree.root,
    changes,
    {
      synced: Effect.sync(() => [...advertised.keys()].filter((path) => !late.has(path))),
      ignored: (paths) =>
        git.ignored(files.repositories(), paths).pipe(Effect.mapError((cause) => syncError(cause))),
      io,
    },
    Effect.fnUntraced(function* (paths, everything) {
      const look = Effect.gen(function* () {
        const visible = yield* scanChanged(
          (scope) => scan(false, scope),
          everything ? undefined : files.scope(paths),
        );
        const live = new Set(visible);
        for (const path of advertised.keys()) if (!late.has(path)) live.add(path);
        yield* learnQuiet(
          git,
          files.repositories(),
          tree,
          changes,
          new PathScope(paths),
          live,
        ).pipe(Effect.mapError((cause) => syncError(cause)));
      });
      if (everything || paths.length > 0) yield* lock.withPermit(look);
      yield* outbox.drain();
      return snapshot.changing();
    }),
    outbox.fail,
  );
  return {
    receive,
    beforeTurn: Effect.gen(function* () {
      losses = 0;
      yield* flush(true);
      filesAtTurnStart = advertised.size;
    }),
    flush: flush(false),
    conflicts: Stream.fromQueue(conflicts),
    leftOut: Effect.sync(() => leftOut.list()),
  } satisfies ProjectSide;
});

/** What a copy knew before, or undefined when that can't be trusted. */
async function loadJournal(path: string) {
  const raw = await optionalText(path);
  if (raw === undefined) return undefined;
  const entries = new Map<PoolRelativePath, JournalEntry>();
  const complete = raw.lastIndexOf("\n") + 1;
  try {
    for (const line of raw.slice(0, complete).split("\n")) {
      if (!line) continue;
      const entry = parseJournal(line);
      entries.set(entry.path, entry);
    }
  } catch {
    return undefined;
  }
  if (complete < raw.length)
    await NodeFSP.truncate(path, Buffer.byteLength(raw.slice(0, complete)));
  return [...entries.values()];
}

const copySession = Effect.fn("ProjectSync.copySession")(function* (input: {
  session: PoolHostSession;
  snapshot: PoolSnapshot;
  git: PoolGit;
  repository: PoolRepository & { readonly gitDir: string };
  directory: string;
  journal: string;
  known: ReadonlyArray<JournalEntry>;
  discard: (path: string) => Promise<void>;
}) {
  const { session, snapshot, git, repository, journal } = input;
  const { tree } = snapshot;
  const outbox = yield* makeOutbox(session.ended);
  const lock = yield* syncLock;
  const changes = yield* makeChangedPaths;
  const leftOut = new LeftOut();
  const ready = yield* Deferred.make<void>();
  const baseline: Manifest = new Map();
  const editBases = new Map<PoolRelativePath, PoolFile | null>();
  const blocked = new Set<PoolRelativePath>();
  const pending = new Map<PoolRelativePath, PoolFile | null>();
  let received = yield* Deferred.make<void>();
  const manifest: Manifest = new Map();
  const spellings = new PathSpellings();
  const needed = new Map<PoolContentHash, number>();
  const refetched = new Set<PoolContentHash>();
  const projectBlobs = new Set<PoolContentHash>();
  /** Files the project's Git tracks or doesn't ignore, whatever the rules here say. */
  const live = new Set<PoolRelativePath>();
  const chosen = new Set<PoolRelativePath>();
  /** Ignored files the agent made where the user chose to send nothing. */
  const unsent = new Set<PoolRelativePath>();
  let rebuild: string | null = null;
  let manifestComplete = false;
  let initialized = false;
  const sender = makeSender<ProjectFilesToProject>(snapshot, session.send, io);

  /** Ignored files the user chose to send. They sync between turns. */
  const isLate = (path: PoolRelativePath) =>
    !live.has(path) && withParents(path, (path) => chosen.has(path));

  const update = (entry: JournalEntry) => {
    setFile(baseline, entry.path, entry.file);
    if (entry.editBase === undefined) editBases.delete(entry.path);
    else editBases.set(entry.path, entry.editBase);
    if (entry.blocked) blocked.add(entry.path);
    else blocked.delete(entry.path);
  };
  for (const entry of input.known) {
    update(entry);
    const { path, next } = entry;
    if (next === undefined) continue;
    const local = yield* io(() => snapshot.inspect(path), path).pipe(Effect.option);
    if (local._tag === "Some" && sameFile(local.value.file, next)) update({ path, file: next });
  }

  const journaled = (path: PoolRelativePath): JournalEntry => {
    const editBase = editBases.get(path);
    return {
      path,
      file: baseline.get(path) ?? null,
      ...(editBase === undefined ? {} : { editBase }),
      ...(blocked.has(path) ? { blocked: true } : {}),
    };
  };
  const append = (entries: ReadonlyArray<JournalEntry>) =>
    io(() =>
      NodeFSP.appendFile(journal, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), {
        mode: 0o600,
      }),
    );
  // The journal must not claim files that a power loss would take back.
  const save = Effect.fnUntraced(function* (entries: ReadonlyArray<JournalEntry>) {
    if (entries.length === 0) return;
    yield* io(() => tree.flush());
    yield* append(entries);
  });
  const saveAll = (next: ReadonlyMap<PoolRelativePath, PoolFile | null>) =>
    io(async () => {
      const paths = new Set([...baseline.keys(), ...editBases.keys(), ...next.keys()]);
      const lines: string[] = [];
      for (const path of paths) {
        const intended = next.get(path);
        lines.push(
          JSON.stringify({
            ...journaled(path),
            ...(intended === undefined ? {} : { next: intended }),
          }),
        );
      }
      await atomicText(journal, lines.map((line) => `${line}\n`).join(""));
    });

  const inUse = (folder: string) => {
    for (const path of baseline.keys())
      if (!isLate(path) && path.startsWith(`${folder}/`)) return true;
    return false;
  };
  const reconcile = Effect.fnUntraced(function* (
    path: PoolRelativePath,
    file: PoolFile | null,
    names: NameCache,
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
    // Such a link is held back like a path that can't be written, and nothing replaces it.
    const held = file?.type === "link" && leavesCopy(path, file.target);
    const wanted = held ? null : file;
    const settled: JournalEntry = held ? { path, file, blocked: true } : { path, file };
    // Whatever can't be replaced now is taken for the agent's edit, which the project judges.
    let entry: JournalEntry = { path, file, editBase: expected ?? null };
    if (wanted)
      yield* io(async () => {
        // The copy holds nothing of the user's, so only synced files keep a folder's name.
        let folder = tree.misspelled(path, names);
        while (folder && !inUse(folder.from) && tree.respell(folder, names))
          folder = tree.misspelled(path, names);
      }, path);
    // A file to delete whose folder was since renamed in case only is gone already.
    const gone = !wanted && !(yield* io(async () => tree.exact(path, names), path));
    if (gone) entry = settled;
    for (let attempt = 0; !gone && attempt < 4; attempt++) {
      const inspected = yield* io(() => snapshot.inspect(path, { hold: true }), path).pipe(
        Effect.result,
      );
      if (inspected._tag === "Failure") {
        if (inspected.failure.reason === "file_changed") break;
        if (!isLeftOutPath(inspected.failure.cause)) return yield* inspected.failure;
        entry = { path, file, blocked: true };
        break;
      }
      const local = inspected.success;
      const reconciled = yield* Effect.gen(function* () {
        if (sameFile(local.file, wanted)) {
          entry = settled;
          return true;
        }
        if ((!ack && pending.has(path)) || !sameFile(local.file, expected)) return true;
        const result = yield* io(() => snapshot.apply(path, local.entry, wanted, names), path).pipe(
          Effect.result,
        );
        if (result._tag === "Success") {
          entry = settled;
          return true;
        }
        if (result.failure.reason === "file_changed") return false;
        if (isBlockedPoolPath(result.failure.cause)) {
          // Send the blocking local files first, then retry applying the project's path.
          entry = file === null ? { path, file } : { path, file, blocked: true };
          return true;
        }
        return yield* result.failure;
      }).pipe(Effect.ensuring(Effect.sync(() => closeEntry(local.entry))));
      if (reconciled) break;
    }
    update(entry);
    if (ack) pending.delete(path);
    // An edit made while the project was answering has no event of its own left.
    if (entry.editBase !== undefined) changes.add(path);
    return entry;
  });

  const retryBlocked = Effect.fnUntraced(function* (names: NameCache) {
    const entries: JournalEntry[] = [];
    for (const path of blocked) {
      const entry = yield* reconcile(path, baseline.get(path) ?? null, names, false);
      if (!entry.blocked) entries.push(entry);
    }
    return entries;
  });

  const scan = Effect.fnUntraced(function* (includeIgnored: boolean, scope?: PathScope) {
    yield* save(yield* retryBlocked(new Map()));
    leftOut.forget(
      (path) =>
        includeIgnored ||
        ((!scope || scope.has(path)) &&
          !isLate(path as PoolRelativePath) &&
          !unsent.has(path as PoolRelativePath)),
    );
    const list = Effect.fnUntraced(function* (
      mode: "untracked" | "ignored",
      specs?: ReadonlyArray<string>,
    ) {
      const listing = yield* git
        .paths(repository, mode, specs)
        .pipe(Effect.mapError((cause) => syncError(cause)));
      for (const path of listing.unsupported) leftOut.add(path, "unsupported_name");
      return yield* longIo(async (signal) => {
        for (const path of listing.strays) tree.removeStray(path);
        const paths: PoolRelativePath[] = [];
        for (const { path, directory } of listing.paths) {
          if (!directory) paths.push(path);
          else
            for await (const child of walk(tree, path, { signal, leaveOut: leftOut.add }))
              paths.push(child);
        }
        return paths;
      });
    });
    const known = [...new Set([...baseline.keys(), ...editBases.keys()])].filter(
      (path) => !scope || scope.has(path),
    );
    const paths = new Set(yield* list("untracked", scope?.paths));
    if (includeIgnored) {
      unsent.clear();
      for (const path of yield* list("ignored")) {
        if (isLate(path)) paths.add(path);
        else if (!baseline.has(path)) {
          unsent.add(path);
          leftOut.add(path, "withheld");
        }
      }
    }
    for (const path of known) paths.add(path);
    if (!includeIgnored) for (const path of paths) if (isLate(path)) paths.delete(path);
    const { current, kept } = yield* longIo((signal) => snapshot.scan(paths, signal, leftOut.add));
    if (includeIgnored && !scope) snapshot.retain(current, kept);
    const skip = (path: PoolRelativePath) =>
      kept.has(path) || blocked.has(path) || (!includeIgnored && isLate(path));

    const needsAcknowledgement = Array.from(pending).some(
      ([path, file]) => !skip(path) && !sameFile(current.get(path), file),
    );
    const edits: PoolFileChange[] = [];
    for (const path of locateChanges(baseline, current, skip, known)) {
      if (pending.has(path)) continue;
      const edited = editBases.get(path);
      const base = edited === undefined ? (baseline.get(path) ?? null) : edited;
      const file = current.get(path) ?? null;
      if (sameFile(base, file) && sameFile(baseline.get(path), file)) continue;
      edits.push({ path, base, file });
    }
    let losses = edits.filter(({ base, file }) => isLoss(base, file)).length;
    const send = Effect.fnUntraced(function* (changes: ReadonlyArray<PoolFileChange>) {
      const bases: PoolFile[] = [];
      for (const { path, base, file } of changes) {
        pending.set(path, file);
        if (
          base?.type === "file" &&
          !projectBlobs.has(base.hash) &&
          (yield* io(() => snapshot.blobs.has(base.hash, base.size)))
        )
          bases.push(base);
      }
      yield* outbox.offer(
        sender.withFiles({ type: "files", changes, losses }, [
          ...changes.map(({ file }) => file),
          ...bases,
        ]),
      );
      losses -= changes.filter(({ base, file }) => isLoss(base, file)).length;
    });
    let batch: PoolFileChange[] = [];
    let bytes = 0;
    for (const edit of edits) {
      batch.push(edit);
      for (const file of [edit.base, edit.file]) if (file?.type === "file") bytes += file.size;
      if (batch.length < fileBatchSize && bytes < MAX_POOL_BLOB_BYTES) continue;
      yield* send(batch);
      batch = [];
      bytes = 0;
    }
    if (batch.length > 0) yield* send(batch);

    if (!scope) changes.quiet.clear();
    return { live: paths, wait: needsAcknowledgement ? received : undefined };
  });

  /** Every base this side may still name, edits in flight, and what a scan expects to find. */
  const prune = Effect.suspend(() => {
    const keep = new Set([...snapshot.stored(), ...sender.queued()]);
    for (const files of [manifest, baseline, editBases, pending])
      for (const file of files.values()) if (file?.type === "file") keep.add(file.hash);
    return io(() => snapshot.blobs.prune(keep));
  });

  const request = Effect.fnUntraced(function* (blobs: ReadonlyMap<PoolContentHash, number>) {
    for (const [hash, size] of blobs) needed.set(hash, size);
    for (const hashes of batches(blobs.keys())) {
      yield* outbox.offer(session.send({ type: "blobs_needed", hashes }));
    }
  });

  const startOver = Effect.fnUntraced(function* () {
    yield* io(async () => {
      for (const name of await NodeFSP.readdir(tree.root)) {
        if (name !== ".git") await input.discard(NodePath.join(tree.root, name));
      }
    });
    baseline.clear();
    editBases.clear();
    blocked.clear();
    yield* saveAll(new Map());
  });

  const prepare = Effect.fnUntraced(function* (rules: PoolCopyRules | undefined) {
    const seen = NodePath.join(input.directory, "rebuilt");
    yield* io(async () => {
      const info = NodePath.join(repository.gitDir, "info");
      await NodeFSP.mkdir(info, { recursive: true });
      await atomicText(NodePath.join(info, "exclude"), rules?.excludes ?? "");
    });
    for (const path of rules?.ignored ?? []) chosen.add(path);
    if (rules?.rebuild && rules.rebuild !== (yield* io(() => optionalText(seen)))) {
      yield* startOver();
      rebuild = rules.rebuild;
      yield* io(() => atomicText(seen, rebuild!));
    }
    // The agent hasn't run since the copy was opened. Whatever is missing or empty was more
    // likely lost by the disk than deleted by a last edit, so the project's version comes back.
    for (const path of yield* longIo((signal) => snapshot.lost(baseline, signal))) {
      if (!manifest.has(path) || blocked.has(path)) continue;
      const { file } = yield* io(() => snapshot.inspect(path), path);
      if (isMissing(baseline.get(path), file)) update({ path, file });
    }
    const wanted = new Map<PoolContentHash, number>();
    for (const path of locateChanges(baseline, manifest, () => false)) {
      const file = manifest.get(path);
      if (file?.type === "file") wanted.set(file.hash, file.size);
    }
    yield* prune;
    yield* io(async () => {
      for (const [hash, size] of wanted)
        if (await snapshot.blobs.has(hash, size)) wanted.delete(hash);
    });
    yield* request(wanted);
  });

  const finishManifest = Effect.fnUntraced(function* () {
    if (!manifestComplete || needed.size > 0 || initialized) return;
    const names: NameCache = new Map();
    const next = new Map<PoolRelativePath, PoolFile | null>();
    for (const path of locateChanges(baseline, manifest, () => false))
      next.set(path, manifest.get(path) ?? null);
    if (next.size > 0) yield* saveAll(next);
    const damaged = new Map<PoolContentHash, number>();
    for (const [path, file] of next) {
      yield* reconcile(path, file, names, false).pipe(
        Effect.catchIf(
          (error) =>
            isCorruptPoolBlob(error.cause) && file?.type === "file" && !refetched.has(file.hash),
          () =>
            Effect.sync(() => {
              if (file?.type === "file") damaged.set(file.hash, file.size);
            }),
        ),
      );
    }
    if (damaged.size > 0) {
      for (const hash of damaged.keys()) refetched.add(hash);
      yield* request(damaged);
      return;
    }
    yield* retryBlocked(names);
    if (next.size > 0) yield* io(() => tree.flush());
    yield* saveAll(new Map());
    manifest.clear();
    initialized = true;
    yield* Deferred.succeed(ready, undefined);
  });

  const receive = Effect.fn("ProjectSync.copyReceive")(
    function* (message: ProjectFilesToHost) {
      yield* outbox.open;
      switch (message.type) {
        case "manifest":
          if (manifestComplete) return yield* new ProjectSyncError({ reason: "file_system" });
          yield* io(async () => {
            for (const { path, file, ignored } of message.files) {
              spellings.add(path);
              if (manifest.has(path)) throw new Error("Duplicate pool manifest path");
              manifest.set(path, file);
              if (!ignored) live.add(path);
              if (file.type === "file") projectBlobs.add(file.hash);
            }
          });
          if (message.complete) {
            manifestComplete = true;
            yield* prepare(message.rules);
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
        case "prune": {
          const done = initialized;
          if (done) {
            // Bases are sent again from here on: the project is about to drop the old ones.
            projectBlobs.clear();
            yield* prune;
          }
          yield* outbox.offer(
            Effect.suspend(() => {
              if (done) sender.forget();
              return session.send({ type: "pruned", done });
            }),
          );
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
          const ack = message.type === "files_merged";
          const incoming = ack ? message.files : message.changes;
          const writes: JournalEntry[] = [];
          for (const { path, file } of incoming) {
            yield* io(async () => poolPath(path));
            if (ack && !pending.has(path))
              return yield* new ProjectSyncError({ reason: "file_system" });
            if (!ack || !sameFile(pending.get(path), file))
              writes.push({ ...journaled(path), next: file });
          }
          if (writes.length > 0) yield* append(writes);
          const names: NameCache = new Map();
          const entries = yield* Effect.forEach(incoming, ({ path, file }) =>
            reconcile(path, file, names, ack),
          );
          yield* save([...entries, ...(yield* retryBlocked(names))]);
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
      const { wait } = yield* lock.withPermit(
        Effect.suspend(() => {
          changes.take();
          return scan(includeIgnored);
        }),
      );
      if (wait === undefined) break;
      yield* Effect.raceFirst(Deferred.await(wait), outbox.failure);
    }
    yield* outbox.drain();
  });
  yield* watchAttached(
    tree.root,
    changes,
    {
      synced: readyEffect.pipe(
        Effect.map(() => [...baseline.keys()].filter((path) => !isLate(path))),
      ),
      ignored: (paths) =>
        git.ignored([repository], paths).pipe(Effect.mapError((cause) => syncError(cause))),
      io,
    },
    Effect.fnUntraced(function* (paths, everything) {
      yield* readyEffect;
      const look = Effect.gen(function* () {
        const scope = new PathScope(paths);
        const { live } = yield* scanChanged(
          (scope) => scan(false, scope),
          everything || paths.some(isIgnoreFile) ? undefined : scope,
        );
        for (const path of baseline.keys()) if (!isLate(path)) live.add(path);
        yield* learnQuiet(git, [repository], tree, changes, scope, live).pipe(
          Effect.mapError((cause) => syncError(cause)),
        );
      });
      if (everything || paths.length > 0) yield* lock.withPermit(look);
      return snapshot.changing();
    }),
    outbox.fail,
  );
  return {
    root: tree.root,
    ready: readyEffect,
    receive,
    beforeTurn: flush(true),
    flush: flush(false),
    leftOut: Effect.sync(() => leftOut.list()),
  } satisfies CopySide;
});

const make = Effect.gen(function* () {
  const { stateDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const git = poolGit(yield* VcsProcess.VcsProcess);
  const blobLimit = yield* PoolBlobLimit;
  const sandbox = yield* AgentSandbox.AgentSandbox;
  const state = NodePath.join(stateDir, "agent-pool");
  const copies = NodePath.join(state, "copies");
  const choices = NodePath.join(state, "ignored");
  const rebuilds = NodePath.join(state, "rebuild");
  const trash = NodePath.join(state, "trash");
  const active = new Map<string, Scope.Closeable>();
  const lifecycle = yield* Semaphore.make(1);
  const expiryChanged = yield* Queue.sliding<void>(1);

  const choiceFile = (project: ProjectId, host: EnvironmentId) =>
    NodePath.join(choices, key(JSON.stringify([project, host])));
  // One per project: an agent on any machine can expose a file to all the others.
  const withheldFile = (project: ProjectId) => NodePath.join(choices, `${key(project)}.withheld`);
  const withholding = yield* Semaphore.make(1);
  const rebuildFile = (project: ProjectId, host: EnvironmentId, thread: ThreadId) =>
    NodePath.join(rebuilds, key(JSON.stringify([project, host, thread])));
  const copyDir = (project: EnvironmentId, thread: ThreadId) =>
    NodePath.join(copies, key(project), key(thread));
  /** In the copy's folder, which is named by hash. */
  const threadFile = (directory: string) => NodePath.join(directory, "thread");

  // Deleting a folder takes time, and a copy that is half gone looks like the agent deleted the
  // rest. The rename takes all of it away at once.
  const discardPath = async (path: string) => {
    await privateDirectory(trash);
    const target = NodePath.join(trash, NodeCrypto.randomUUID());
    try {
      await NodeFSP.rename(path, target);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    await NodeFSP.rm(target, { recursive: true, force: true });
  };

  const copyFolders = async (path: string) => {
    const entries = await NodeFSP.readdir(path, { withFileTypes: true }).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    });
    return entries.flatMap((entry) =>
      entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name) ? [entry.name] : [],
    );
  };

  const loadChoice = (project: ProjectId, host: EnvironmentId) =>
    io(async () => {
      const text = await optionalText(choiceFile(project, host));
      return text === undefined ? undefined : parseChoice(text);
    });

  const loadWithheld = (project: ProjectId) =>
    io(async () => new Set(parsePaths((await optionalText(withheldFile(project))) ?? "[]")));

  /** Adds to what is stored, which other sessions of the project write too. */
  const saveWithheld = (project: ProjectId, paths: ReadonlySet<PoolRelativePath>) =>
    loadWithheld(project).pipe(
      Effect.flatMap((stored) =>
        io(async () => {
          await privateDirectory(choices);
          await atomicText(withheldFile(project), JSON.stringify([...stored.union(paths)]));
        }),
      ),
      withholding.withPermit,
    );

  const requireGit = Effect.fnUntraced(function* (root: string) {
    const result = yield* git
      .run({ root }, ["rev-parse", "--is-inside-work-tree"])
      .pipe(Effect.mapError((cause) => syncError(cause)));
    if (result.exitCode !== 0 || result.stdout.trim() !== "true") {
      return yield* new ProjectSyncError({ reason: "not_a_git_repository" });
    }
  });

  const ignoredFiles = Effect.fn("ProjectSync.ignoredFiles")(function* ({
    projectId,
    projectRoot,
    host,
    checkOnly,
  }: Parameters<ProjectSync["Service"]["ignoredFiles"]>[0]) {
    const choice = yield* loadChoice(projectId, host);
    if (checkOnly && choice) return { entries: [], choice: Option.some(choice), leftOut: [] };
    const withheld = yield* loadWithheld(projectId);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tree = yield* openTree(projectRoot);
        yield* requireGit(tree.root);
        const leftOut = new LeftOut();
        const answer = answers(choice);
        const files = projectFiles({
          git,
          tree,
          leftOut: new LeftOut(),
          rulesDir: "",
          answer: () => undefined,
          withheld: new Set(),
        });
        const listed = yield* files.visible().pipe(
          Effect.andThen(files.ignoredEntries()),
          Effect.mapError((cause) => syncError(cause)),
        );
        const entries = yield* longIo(async (signal) => {
          const offered = new PathSpellings();
          const entries: PoolIgnoredEntry[] = [];
          const pace = pacer(signal);
          const size = (path: PoolRelativePath) => {
            const entry = tree.entry(path);
            closeEntry(entry);
            return entry;
          };
          const known = new Set(listed.map(({ path }) => path));
          // Exposed by an agent's edit to an ignore file. The answer given here settles them.
          for (const path of withheld) {
            // What led to it may be a file or a link by now.
            if (withParents(path, (path) => known.has(path)) || tree.parentBlocked(path)) continue;
            const entry = size(path);
            if (entry) listed.push({ path, directory: entry.kind === "directory" });
          }
          for (const { path, directory } of listed) {
            await pace();
            const own = size(path);
            if (own?.kind === "special") {
              leftOut.add(path, own.unreadable ? "unreadable" : "not_a_file");
              continue;
            }
            offered.add(path);
            let bytes = own?.kind === "file" ? Number(own.stat.size) : 0;
            if (directory && !checkOnly) {
              for await (const child of walk(tree, path, { pace, leaveOut: leftOut.add })) {
                const entry = size(child);
                if (entry?.kind === "file") bytes += Number(entry.stat.size);
              }
            }
            entries.push({
              path,
              kind: directory ? "directory" : "file",
              bytes,
              preselected: answer(path) ?? (!directory || bytes <= POOL_LARGE_IGNORED_FOLDER_BYTES),
            });
          }
          return entries;
        });
        return { entries, choice: Option.fromNullishOr(choice), leftOut: leftOut.list() };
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
    const directory = yield* Effect.acquireRelease(
      io(async () => {
        await privateDirectory(state);
        return NodeFSP.mkdtemp(NodePath.join(state, "project-"));
      }),
      (path) => io(() => NodeFSP.rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
    );
    const blobRoot = NodePath.join(directory, "blobs");
    yield* io(() => privateDirectory(blobRoot));
    const withheld = yield* loadWithheld(projectId);
    const rebuild = rebuildFile(projectId, session.peer, session.threadId);
    return yield* projectSession({
      session,
      snapshot: new PoolSnapshot(tree, new PoolBlobs(blobRoot)),
      git,
      rulesDir: NodePath.join(directory, "rules"),
      loadChoice: loadChoice(projectId, session.peer),
      withheld,
      saveWithheld: saveWithheld(projectId, withheld),
      rebuild: (yield* io(() => optionalText(rebuild))) ?? null,
      requestRebuild: io(async () => {
        await privateDirectory(rebuilds);
        await atomicText(rebuild, NodeCrypto.randomUUID());
      }),
      attachmentsDir,
      blobLimit,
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
      const journal = NodePath.join(directory, "baseline.jsonl");
      const known = yield* io(async () => {
        const known = await loadJournal(journal);
        const work = await NodeFSP.lstat(root).catch((error: unknown) => {
          if (!hasCode(error, "ENOENT")) throw error;
        });
        // Files without their journal, or the reverse, would pass for the agent's edits.
        const usable = known !== undefined && work?.isDirectory() === true;
        if (!usable) {
          await NodeFSP.rm(journal, { force: true });
          await discardPath(root);
        }
        await privateDirectory(root);
        await privateDirectory(blobRoot);
        await atomicText(threadFile(directory), session.threadId);
        return usable ? known : [];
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
          .run({ root, isolated: true }, [
            "init",
            "--quiet",
            "--template=",
            "--initial-branch=main",
          ])
          .pipe(Effect.mapError((cause) => syncError(cause)));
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
          .run({ root, isolated: true }, ["init", "--quiet", "--bare", "--template=", gitDir])
          .pipe(Effect.mapError((cause) => syncError(cause)));
        if (result.exitCode !== 0) return yield* new ProjectSyncError({ reason: "file_system" });
      }
      const tree = yield* openTree(root);
      const blobs = new PoolBlobs(blobRoot);
      yield* Effect.addFinalizer(() => io(() => blobs.clearPartial()).pipe(Effect.ignore));
      return yield* copySession({
        session,
        snapshot: new PoolSnapshot(tree, blobs),
        git,
        repository: { prefix: "", root: tree.root, gitDir, isolated: true },
        directory,
        journal,
        known,
        discard: discardPath,
      });
    });
    return yield* Scope.provide(scope)(open).pipe(
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
  }, lifecycle.withPermit);

  /** The sessions go first: once the copy is gone, nothing leads back to them. */
  const discardStored = Effect.fnUntraced(function* (directory: string) {
    const real = yield* io(() =>
      NodeFSP.realpath(directory).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) throw error;
      }),
    );
    if (real === undefined) return;
    yield* sandbox.forgetCopy(NodePath.join(real, "work"));
    yield* io(() => discardPath(directory));
  });

  const discard = Effect.fnUntraced(function* (directory: string) {
    const scope = active.get(directory);
    if (scope) yield* Scope.close(scope, Exit.void);
    yield* discardStored(directory);
    yield* Queue.offer(expiryChanged, undefined);
  });

  const discardCopy = Effect.fn("ProjectSync.discardCopy")(function* ({
    project,
    threadId,
  }: Parameters<ProjectSync["Service"]["discardCopy"]>[0]) {
    yield* discard(copyDir(project, threadId));
  }, lifecycle.withPermit);

  const heldCopies = Effect.fn("ProjectSync.heldCopies")(function* (project: EnvironmentId) {
    const directory = NodePath.join(copies, key(project));
    return yield* io(async () => {
      const threads: Array<ThreadId> = [];
      for (const copy of await copyFolders(directory)) {
        const thread = await optionalText(threadFile(NodePath.join(directory, copy)));
        if (thread !== undefined) threads.push(ThreadId.make(thread));
      }
      return threads;
    });
  });

  const discardCopiesOf = Effect.fn("ProjectSync.discardCopiesOf")(function* (
    project: EnvironmentId,
  ) {
    const directory = NodePath.join(copies, key(project));
    for (const [copy, scope] of active) {
      if (NodePath.dirname(copy) === directory) yield* Scope.close(scope, Exit.void);
    }
    for (const thread of yield* io(() => copyFolders(directory))) {
      yield* discardStored(NodePath.join(directory, thread));
    }
    yield* io(() => discardPath(directory));
    yield* Queue.offer(expiryChanged, undefined);
  }, lifecycle.withPermit);

  const expire = Effect.fn("ProjectSync.expireCopies")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const { due, next } = yield* io(async () => {
      const due: Array<string> = [];
      let next: number | undefined;
      for (const project of await copyFolders(copies)) {
        const base = NodePath.join(copies, project);
        for (const thread of await copyFolders(base)) {
          const directory = NodePath.join(base, thread);
          if (active.has(directory)) continue;
          const expires = (await NodeFSP.lstat(directory)).mtimeMs + leaseDuration;
          if (expires <= now) due.push(directory);
          else next = Math.min(next ?? expires, expires);
        }
      }
      return { due, next };
    });
    yield* Effect.forEach(due, discardStored, { discard: true });
    return next === undefined ? undefined : Math.max(0, next - now);
  }, lifecycle.withPermit);

  // Left by a server that stopped without closing its sessions.
  const leftovers = yield* io(async () => {
    const list = (path: string) => NodeFSP.readdir(path).catch(() => []);
    const names = (await list(state)).filter((name) => name.startsWith("project-"));
    return [
      ...names.map((name) => NodePath.join(state, name)),
      ...(await list(trash)).map((name) => NodePath.join(trash, name)),
    ];
  });
  yield* Effect.forEach(
    leftovers,
    (path) => io(() => NodeFSP.rm(path, { recursive: true, force: true })).pipe(Effect.ignore),
    { discard: true },
  ).pipe(Effect.forkScoped);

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
    heldCopies,
    discardCopiesOf,
  });
});

export const layer = Layer.effect(ProjectSync, make);
