// oxlint-disable effecttsgo/node-builtin-import -- owns the scoped watcher and streams immutable pool blobs
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import {
  MAX_POOL_BLOB_CHUNK_BYTES,
  MAX_POOL_FILES_PER_MESSAGE,
  type PoolContentHash,
  type PoolFile,
} from "@t3tools/contracts/agentPoolWire";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";

import {
  closeEntry,
  fileChunks,
  hasCode,
  isGitName,
  isStagingName,
  pacer,
  poolPath,
  type PoolTree,
} from "./PoolFilesystem.ts";
import type { BlobChunk, LeftOutReason, PoolSnapshot } from "./PoolSnapshot.ts";
import type { ProjectSyncError } from "./ProjectSync.ts";
import { PoolSessionEndedError } from "./PoolConnection.ts";
import { FolderWatcher } from "./FolderWatcher.ts";

type SyncError = ProjectSyncError | PoolSessionEndedError;
type SyncOperation = Effect.Effect<void, SyncError>;

export function* batches<A>(items: Iterable<A>, count = MAX_POOL_FILES_PER_MESSAGE) {
  let batch: A[] = [];
  for (const item of items) {
    batch.push(item);
    if (batch.length !== count) continue;
    yield batch;
    batch = [];
  }
  if (batch.length > 0) yield batch;
}

// Incoming handlers enqueue replies. They must return before a full outgoing window can drain.
export const makeOutbox = Effect.fn("ProjectSync.outbox")(function* (
  ended: Effect.Effect<PoolSessionEndedError>,
) {
  const queue = yield* Queue.unbounded<SyncOperation>();
  const failed = yield* Deferred.make<never, SyncError>();
  const fail = (error: SyncError) => Deferred.fail(failed, error).pipe(Effect.asVoid);
  const failure = Deferred.await(failed);
  yield* Effect.addFinalizer(() => fail(new PoolSessionEndedError({ reason: "ended" })));
  yield* ended.pipe(Effect.flatMap(fail), Effect.forkScoped);
  const offer = (work: SyncOperation) => Queue.offer(queue, work).pipe(Effect.asVoid);
  yield* Queue.take(queue).pipe(
    Effect.flatten,
    Effect.forever,
    Effect.catch(fail),
    Effect.forkScoped,
  );
  const drain = Effect.fnUntraced(function* () {
    const ticket = yield* Deferred.make<void>();
    yield* offer(Deferred.succeed(ticket, undefined).pipe(Effect.asVoid));
    yield* Effect.raceFirst(Deferred.await(ticket), failure);
  });
  /** Nothing may be applied once something was refused, though more is on its way. */
  const open = Effect.suspend(() => (Deferred.isDoneUnsafe(failed) ? failure : Effect.void));
  return { offer, drain, fail, failure, open };
});

export const makeSender = <Message>(
  snapshot: PoolSnapshot,
  send: (message: Message | BlobChunk) => Effect.Effect<void, PoolSessionEndedError>,
  io: <A>(work: (signal: AbortSignal) => Promise<A>) => Effect.Effect<A, ProjectSyncError>,
) => {
  /** Blobs the other side was sent and won't ask for again, until `forget`. */
  const sent = new Set<PoolContentHash>();
  /** Blobs that messages still waiting to be sent are going to read. */
  const waiting = new Set<ReadonlyArray<PoolContentHash>>();
  // Registered when the work is queued, not when it runs: a prune may come in between.
  const reading = <E>(hashes: ReadonlyArray<PoolContentHash>, work: Effect.Effect<void, E>) => {
    waiting.add(hashes);
    return work.pipe(Effect.tap(() => Effect.sync(() => waiting.delete(hashes))));
  };
  const sendBlob = Effect.fnUntraced(function* (hash: PoolContentHash, force = false) {
    if (!force && sent.has(hash)) return;
    const blob = snapshot.blobs.path(hash);
    const { size } = yield* io(() => NodeFSP.stat(blob));
    if (size === 0)
      yield* send({ type: "blob_chunk", hash, size, offset: 0, bytes: new Uint8Array() });
    else {
      const chunks = fileChunks(blob, MAX_POOL_BLOB_CHUNK_BYTES);
      yield* Effect.acquireUseRelease(
        Effect.succeed(chunks),
        Effect.fnUntraced(function* (chunks) {
          let offset = 0;
          while (true) {
            const chunk = yield* io(() => chunks.next());
            if (chunk.done) return;
            yield* send({ type: "blob_chunk", hash, size, offset, bytes: chunk.value });
            offset += chunk.value.length;
          }
        }),
        (chunks) => Effect.promise(() => chunks.return(undefined)),
      );
    }
    sent.add(hash);
  });
  const withFiles = (message: Message, files: Iterable<PoolFile | null>) => {
    const hashes: PoolContentHash[] = [];
    for (const file of files) if (file?.type === "file") hashes.push(file.hash);
    return reading(
      hashes,
      Effect.forEach(hashes, (hash) => sendBlob(hash), { discard: true }).pipe(
        Effect.andThen(send(message)),
      ),
    );
  };
  /** Sends blobs the other side asked for. */
  const resend = (hashes: ReadonlyArray<PoolContentHash>) =>
    reading(
      hashes,
      Effect.forEach(hashes, (hash) => sendBlob(hash, true), { discard: true }),
    );
  function* queued() {
    for (const hashes of waiting) yield* hashes;
  }
  return { withFiles, resend, queued, sent, forget: () => sent.clear() };
};

export const syncLock = Semaphore.make(1);

export async function* walk(
  tree: PoolTree,
  root?: PoolRelativePath,
  options: {
    readonly signal?: AbortSignal;
    readonly pace?: () => Promise<void>;
    readonly leaveOut?: (path: PoolRelativePath, reason: LeftOutReason) => void;
    /** True for a folder the caller takes over, so it isn't walked here. */
    readonly defer?: (path: PoolRelativePath, name: string) => boolean;
  } = {},
): AsyncGenerator<PoolRelativePath> {
  const pace = options.pace ?? pacer(options.signal);
  const path = root ?? "";
  const names = tree.list(path);
  while (true) {
    await pace();
    let name: string;
    try {
      const next = names.next();
      if (next.done) return;
      name = next.value;
    } catch (error) {
      if (!root || !hasCode(error, "EACCES", "EPERM")) throw error;
      options.leaveOut?.(root, "unreadable");
      return;
    }
    const child = poolPath(path ? `${path}/${name}` : name);
    const node = tree.entry(child);
    closeEntry(node);
    if (node?.kind === "directory") {
      if (!options.defer?.(child, name)) yield* walk(tree, child, { ...options, pace });
    } else if (node?.kind === "special")
      options.leaveOut?.(child, node.unreadable ? "unreadable" : "not_a_file");
    else if (node) yield child;
  }
}

const MAX_CHANGED_PATHS = 200;

/** What the watcher saw since the last scan, or that it can't say and everything is to be read. */
class ChangedPaths {
  #paths = new Set<string>();
  #all = false;
  readonly wake: Queue.Queue<void>;
  /** Paths whose changes don't matter until the next turn: ignored folders, such as logs. */
  readonly quiet = new Set<string>();

  constructor(wake: Queue.Queue<void>) {
    this.wake = wake;
  }

  isQuiet(path: string) {
    if (this.quiet.size > 0) {
      for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1))
        if (this.quiet.has(path.slice(0, end))) return true;
    }
    return false;
  }

  add(name: string | null) {
    if (name !== null) {
      for (const part of name.split("/")) if (isGitName(part) || isStagingName(part)) return;
      if (this.isQuiet(name)) return;
    }
    // The paths kept after an overflow still show which ignored folder caused it.
    if (name === null || this.#paths.size >= MAX_CHANGED_PATHS) this.#all = true;
    else this.#paths.add(name);
    Queue.offerUnsafe(this.wake, undefined);
  }

  take() {
    const names = this.#paths;
    const incomplete = this.#all;
    this.#paths = new Set();
    this.#all = false;
    const paths = [...names].flatMap((path) => {
      try {
        return [poolPath(path)];
      } catch {
        return [];
      }
    });
    return { paths, incomplete };
  }
}

export const makeChangedPaths = Queue.sliding<void>(1).pipe(
  Effect.map((wake) => new ChangedPaths(wake)),
);

const watchProject = Effect.fnUntraced(function* (
  root: string,
  changes: ChangedPaths,
  files: SyncedFiles,
) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the kernel decides what one watcher can cover
  if (NodeOS.platform() === "linux") {
    const watcher = yield* Effect.acquireRelease(
      Effect.sync(() => new FolderWatcher(root, changes)),
      (watcher) => Effect.sync(() => watcher.close()),
    );
    return {
      healthy: () => !watcher.incomplete,
      follow: Effect.gen(function* () {
        const synced = yield* files.synced;
        const others = yield* files.io(() => watcher.follow(synced));
        if (others.length === 0) return;
        const ignored = yield* files.ignored(others);
        yield* files.io(() => watcher.enter(others.filter((path) => !ignored.has(path))));
      }),
      settle: Effect.sync(() => watcher.dropQuiet()),
    };
  }
  let healthy = false;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      try {
        const observer = NodeFS.watch(
          root,
          { recursive: true, persistent: false },
          (_event, name) => changes.add(name),
        );
        healthy = true;
        observer.on("error", () => {
          healthy = false;
          observer.close();
          changes.add(null);
        });
        return observer;
      } catch {
        return undefined;
      }
    }),
    (observer) => Effect.sync(() => observer?.close()),
  );
  return { healthy: () => healthy, follow: Effect.void, settle: Effect.void };
});

interface SyncedFiles {
  readonly synced: Effect.Effect<Iterable<PoolRelativePath>, SyncError>;
  readonly ignored: (
    paths: ReadonlyArray<PoolRelativePath>,
  ) => Effect.Effect<ReadonlySet<PoolRelativePath>, SyncError>;
  readonly io: <A>(work: () => Promise<A>) => Effect.Effect<A, SyncError>;
}

/**
 * Scans what the watcher names soon after it changes. The watcher can miss things, so everything
 * is read again now and then, and always before a command and between turns.
 */
export const watchAttached = Effect.fn("ProjectSync.watchAttached")(function* (
  root: string,
  changes: ChangedPaths,
  files: SyncedFiles,
  /** With `everything`, the paths are only some of what changed. */
  scan: (
    paths: ReadonlyArray<PoolRelativePath>,
    everything: boolean,
  ) => Effect.Effect<ReadonlyArray<PoolRelativePath>, SyncError>,
  fail: (error: SyncError) => Effect.Effect<void>,
) {
  const watcher = yield* watchProject(root, changes, files);
  let again: ReadonlyArray<PoolRelativePath> = [];
  const next = Effect.gen(function* () {
    const woken = yield* Queue.take(changes.wake).pipe(
      Effect.timeoutOption(
        again.length > 0 ? "2 seconds" : watcher.healthy() ? "1 minute" : "20 seconds",
      ),
    );
    if (woken._tag === "Some") yield* Effect.sleep("80 millis");
    yield* Queue.clear(changes.wake);
    const { paths, incomplete } = changes.take();
    const everything = incomplete || (woken._tag === "None" && again.length === 0);
    again = yield* scan([...paths, ...again], everything);
    yield* watcher.settle;
    if (everything) yield* watcher.follow;
  });
  yield* watcher.follow.pipe(
    Effect.andThen(Effect.forever(next)),
    Effect.catch(fail),
    Effect.forkScoped,
  );
});
export type { ChangedPaths };
