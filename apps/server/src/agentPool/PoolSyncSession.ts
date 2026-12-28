// oxlint-disable effecttsgo/node-builtin-import -- owns the scoped watcher and streams immutable pool blobs
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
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
  isGitName,
  isStagingName,
  poolPath,
  type PoolTree,
} from "./PoolFilesystem.ts";
import type { BlobChunk, PoolSnapshot } from "./PoolSnapshot.ts";
import type { ProjectSyncError } from "./ProjectSync.ts";
import { PoolSessionEndedError } from "./PoolConnection.ts";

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
  return { offer, drain, fail, failure };
});

export const makeSender = <Message>(
  snapshot: PoolSnapshot,
  send: (message: Message | BlobChunk) => Effect.Effect<void, PoolSessionEndedError>,
  io: <A>(work: (signal: AbortSignal) => Promise<A>) => Effect.Effect<A, ProjectSyncError>,
) => {
  const sent = new Set<PoolContentHash>();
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
  const withFiles = Effect.fnUntraced(function* (
    message: Message,
    files: Iterable<PoolFile | null>,
  ) {
    for (const file of files) if (file?.type === "file") yield* sendBlob(file.hash);
    yield* send(message);
  });
  return { sendBlob, withFiles };
};

export const syncLock = Semaphore.make(1);

export async function* walk(
  tree: PoolTree,
  root?: PoolRelativePath,
): AsyncGenerator<PoolRelativePath> {
  const path = root ?? "";
  for (const name of tree.list(path)) {
    const child = poolPath(path ? `${path}/${name}` : name);
    const node = tree.entry(child);
    if (node?.kind === "directory") yield* walk(tree, child);
    else if (node) {
      closeEntry(node);
      yield child;
    }
  }
}

export const watchAttached = Effect.fn("ProjectSync.watchAttached")(function* (
  root: string,
  scan: SyncOperation,
  fail: (error: SyncError) => Effect.Effect<void>,
) {
  const hints = yield* Queue.sliding<void>(1);
  const observer = yield* Effect.acquireRelease(
    Effect.sync(() => {
      try {
        const observer = NodeFS.watch(
          root,
          { recursive: true, persistent: false },
          (_event, name) => {
            if (
              !name ||
              !name.split("/").some((segment) => isGitName(segment) || isStagingName(segment))
            ) {
              Queue.offerUnsafe(hints, undefined);
            }
          },
        );
        observer.on("error", () => observer.close());
        return observer;
      } catch {
        return undefined;
      }
    }),
    (observer) => Effect.sync(() => observer?.close()),
  );
  yield* Effect.gen(function* () {
    yield* Queue.take(hints).pipe(Effect.timeoutOption("20 seconds"));
    if (observer) yield* Effect.sleep("400 millis");
    yield* Queue.clear(hints);
    yield* scan;
  }).pipe(Effect.forever, Effect.catch(fail), Effect.forkScoped);
});
