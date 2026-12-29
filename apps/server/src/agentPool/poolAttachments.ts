// oxlint-disable effecttsgo/node-builtin-import -- descriptor flags and incremental SHA-256
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  MAX_POOL_BLOB_CHUNK_BYTES,
  PoolAttachmentInfo,
  PoolCallError,
  PoolContentHash,
} from "@t3tools/contracts/agentPoolWire";
import {
  type ChatAttachment,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { parseAttachmentUuid, resolveAttachmentPath } from "../attachmentStore.ts";
import type { PoolProjectSession, PoolToHost } from "./PoolConnection.ts";

type Chunk = Extract<PoolToHost, { type: "attachment" }>;
type Attachment = NonNullable<Chunk["attachment"]>;

const supported = Schema.is(PoolAttachmentInfo);
const fail = (detail: string) => new PoolCallError({ detail });
const unreadable = () =>
  fail("Couldn't read the attachment on the project machine. Attach it again.");
const storageError = () => fail("Couldn't save the attachment on the agent's machine.");
const invalid = () => fail("The attachment was incomplete or damaged in transit. Attach it again.");

export const makeAttachmentSender = Effect.fn("PoolAttachments.sender")(function* (
  session: PoolProjectSession,
  attachmentsDir: string,
) {
  const sent = new Set<string>();
  const lock = yield* Semaphore.make(1);
  const upload = Effect.fn("PoolAttachments.upload")(function* (attachment: Attachment) {
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (!path || !parseAttachmentUuid(attachment.id) || NodePath.dirname(path) !== attachmentsDir)
      return yield* unreadable();
    const file = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          if (!(await NodeFSP.lstat(attachmentsDir)).isDirectory()) throw unreadable();
          return NodeFSP.open(
            path,
            NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
          );
        },
        catch: unreadable,
      }),
      (handle) => Effect.promise(() => handle.close()),
    );
    const stat = yield* Effect.tryPromise({ try: () => file.stat(), catch: unreadable });
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== attachment.sizeBytes)
      return yield* unreadable();
    const digest = NodeCrypto.createHash("sha256");
    let offset = 0;
    let pending = 0;
    do {
      const bytes = Buffer.allocUnsafe(Math.min(stat.size - offset, MAX_POOL_BLOB_CHUNK_BYTES));
      const { bytesRead } = yield* Effect.tryPromise({
        try: () => file.read(bytes),
        catch: unreadable,
      });
      if (!bytesRead && offset < stat.size) return yield* unreadable();
      const data = bytes.subarray(0, bytesRead);
      digest.update(data);
      const last = offset + bytesRead === stat.size;
      yield* session.send({
        type: "attachment",
        offset,
        bytes: data,
        ...(offset === 0 ? { attachment } : {}),
        ...(last ? { hash: PoolContentHash.make(digest.digest("hex")) } : {}),
      });
      if (last) sent.add(attachment.id);
      offset += bytesRead;
      pending += bytesRead;
      if (last || pending >= 1024 * 1024) {
        yield* session.settled;
        pending = 0;
      }
    } while (offset < stat.size);
  }, Effect.scoped);
  return Effect.fn("PoolAttachments.send")(function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error) return yield* fail(error);
    for (const attachment of attachments) {
      if (sent.has(attachment.id)) continue;
      if (attachment.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES)
        return yield* fail("Agents on other machines accept files up to 50 MB.");
      if (!supported(attachment)) return yield* fail("Unsupported attachment type.");
      yield* upload(attachment);
    }
  }, lock.withPermits(1));
});

const remove = (path: string) => NodeFSP.rm(path, { recursive: true, force: true });
export const makeAttachmentStore = (stateDir: string) => {
  const pool = NodePath.join(stateDir, "agent-pool");
  const root = NodePath.join(pool, "attachments");
  const prepare = async () => {
    for (const path of [pool, root]) {
      await NodeFSP.mkdir(path, { recursive: true, mode: 0o700 });
      if (!(await NodeFSP.lstat(path)).isDirectory()) throw new Error("Invalid attachment folder");
    }
  };
  const sweep = Effect.tryPromise({
    try: async () => {
      await prepare();
      for (const entry of await NodeFSP.readdir(root)) {
        if (entry.startsWith("session-")) await remove(NodePath.join(root, entry));
      }
    },
    catch: storageError,
  });
  const open = Effect.fn("PoolAttachments.open")(function* () {
    const folder = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          await prepare();
          return NodeFSP.mkdtemp(NodePath.join(root, "session-"));
        },
        catch: storageError,
      }),
      (path) =>
        Effect.tryPromise({ try: () => remove(path), catch: storageError }).pipe(
          Effect.catch(Effect.logWarning),
        ),
    );
    const dir = NodePath.join(folder, "files");
    const staging = NodePath.join(folder, "upload");
    yield* Effect.tryPromise({
      try: () => NodeFSP.mkdir(dir, { mode: 0o700 }),
      catch: storageError,
    });
    const ready = new Map<string, Attachment>();
    const pending = new Map<string, Attachment>();
    let active: { attachment: Attachment; offset: number; digest: NodeCrypto.Hash } | undefined;
    const receive = Effect.fnUntraced(function* (chunk: Chunk) {
      if (chunk.attachment) {
        const attachment = chunk.attachment;
        if (ready.has(attachment.id)) return yield* invalid();
        const error = getProviderAttachmentLimitError([...pending.values(), attachment]);
        if (error) return yield* fail(error);
        active = { attachment, offset: 0, digest: NodeCrypto.createHash("sha256") };
        yield* Effect.tryPromise({
          try: () => NodeFSP.rm(staging, { force: true }),
          catch: storageError,
        });
      }
      if (!active || active.offset !== chunk.offset) return yield* invalid();
      const { attachment, digest } = active;
      active.offset += chunk.bytes.length;
      if (
        active.offset > attachment.sizeBytes ||
        (active.offset === attachment.sizeBytes) !== (chunk.hash !== undefined) ||
        (!chunk.bytes.length && !chunk.hash)
      )
        return yield* invalid();
      digest.update(chunk.bytes);
      yield* Effect.tryPromise({
        try: async () => {
          const { O_WRONLY, O_NOFOLLOW, O_CREAT, O_EXCL, O_APPEND, O_NONBLOCK } = NodeFS.constants;
          const flags =
            O_WRONLY | O_NOFOLLOW | O_NONBLOCK | (chunk.offset === 0 ? O_CREAT | O_EXCL : O_APPEND);
          await using file = await NodeFSP.open(staging, flags, 0o600);
          const stat = await file.stat();
          if (!stat.isFile() || stat.nlink !== 1 || stat.size !== chunk.offset) throw invalid();
          await file.writeFile(chunk.bytes);
        },
        catch: storageError,
      });
      if (!chunk.hash) return;
      if (digest.digest("hex") !== chunk.hash) return yield* invalid();
      const local = { ...attachment, id: NodeCrypto.randomUUID() };
      const path = resolveAttachmentPath({ attachmentsDir: dir, attachment: local });
      if (!path) return yield* invalid();
      yield* Effect.tryPromise({ try: () => NodeFSP.rename(staging, path), catch: storageError });
      ready.set(attachment.id, local);
      pending.set(attachment.id, local);
      active = undefined;
    });
    const resolve = Effect.fn("PoolAttachments.resolve")(function* (
      attachments: ReadonlyArray<ChatAttachment>,
    ) {
      const error = getProviderAttachmentLimitError(attachments);
      if (error) return yield* fail(error);
      const result: ChatAttachment[] = [];
      for (const item of attachments) {
        const local = ready.get(item.id);
        if (
          !local ||
          local.sizeBytes !== item.sizeBytes ||
          local.type !== item.type ||
          local.name !== item.name ||
          local.mimeType !== item.mimeType
        )
          return yield* invalid();
        result.push({ ...item, id: local.id });
      }
      for (const item of attachments) pending.delete(item.id);
      return result;
    });
    return { dir, receive, resolve };
  });
  return { sweep, open };
};
