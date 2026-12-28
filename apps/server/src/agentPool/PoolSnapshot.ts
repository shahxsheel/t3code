// oxlint-disable effecttsgo/node-builtin-import -- streams immutable snapshots between private storage and descriptor-relative filesystem operations
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as Schema from "effect/Schema";
import * as NodePath from "node:path";
import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import {
  MAX_POOL_BLOB_BYTES,
  MAX_POOL_BLOB_CHUNK_BYTES,
  type PoolContentHash,
  type PoolFile,
} from "@t3tools/contracts/agentPoolWire";

import {
  isBlockedPoolPath,
  isChangedPoolPath,
  ChangedPoolPath,
  closeEntry,
  CorruptPoolBlob,
  entryUnchanged,
  fdChunks,
  fitsEverywhere,
  hasCode,
  nameKey,
  pacer,
  poolPath,
  stillSame,
  type Leaf,
  type NameCache,
  type PoolFolder,
  type PoolTree,
  UnsafePoolPath,
} from "./PoolFilesystem.ts";

type FileBlob = Extract<PoolFile, { readonly type: "file" }>;
export type Manifest = Map<PoolRelativePath, PoolFile>;
export type BlobChunk = {
  readonly type: "blob_chunk";
  readonly hash: PoolContentHash;
  readonly size: number;
  readonly offset: number;
  readonly bytes: Uint8Array;
};

export function sameFile(a: PoolFile | null | undefined, b: PoolFile | null | undefined) {
  if (a?.type === "file" && b?.type === "file") {
    return a.hash === b.hash && a.size === b.size && a.executable === b.executable;
  }
  if (a?.type === "link" && b?.type === "link") return a.target === b.target;
  return !a && !b;
}

export const LeftOutReason = Schema.Literals([
  /** Larger than one synced file may be. */
  "too_large",
  /** This machine's user may not read it. */
  "unreadable",
  /** A socket, pipe or device. */
  "not_a_file",
  "unsupported_name",
  /** Being written to. It is tried again. */
  "changing",
  /** Git ignores it, or did when the session started, and the user didn't choose to send it. */
  "withheld",
  /** A repository inside the project whose files Git couldn't list. */
  "nested_repository",
]);
export type LeftOutReason = typeof LeftOutReason.Type;

class LeftOutPath extends Schema.TaggedError<LeftOutPath>()("LeftOutPath", {
  reason: LeftOutReason,
}) {}

export const isLeftOutPath = Schema.is(LeftOutPath);

const RETRY_CHANGING_MS = 2_000;

export class PoolBlobs {
  #partial:
    | {
        hash: PoolContentHash;
        size: number;
        offset: number;
        digest: ReturnType<typeof NodeCrypto.createHash>;
      }
    | undefined;
  readonly #incoming = NodeCrypto.randomUUID();
  readonly #writes = new Map<PoolContentHash, Promise<void>>();

  readonly root: string;
  /** Bytes of new blobs since the last prune, so at least what a prune could free. */
  added = 0;

  constructor(root: string) {
    this.root = root;
  }

  path(hash: PoolContentHash) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid pool blob hash");
    return NodePath.join(this.root, hash);
  }

  async has(hash: PoolContentHash, bytes: number) {
    const found = await NodeFSP.lstat(this.path(hash)).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
    });
    return found?.isFile() === true && found.size === bytes;
  }

  async capture(node: Extract<Leaf, { kind: "file" }>, signal?: AbortSignal): Promise<FileBlob> {
    const size = Number(node.stat.size);
    if (size > MAX_POOL_BLOB_BYTES) throw new LeftOutPath({ reason: "too_large" });
    const digest = NodeCrypto.createHash("sha256");
    const mode = { type: "file", size, executable: (node.stat.mode & 0o111n) !== 0n } as const;
    if (size <= MAX_POOL_BLOB_CHUNK_BYTES) {
      let data: Uint8Array = Buffer.alloc(0);
      for await (const chunk of fdChunks(node.fd, size)) data = chunk;
      return this.store(data, mode.executable);
    }

    const staging = NodePath.join(this.root, NodeCrypto.randomUUID());
    try {
      {
        await using output = await NodeFSP.open(staging, "wx", 0o600);
        for await (const chunk of fdChunks(node.fd, size)) {
          signal?.throwIfAborted();
          if (!stillSame(node)) throw new ChangedPoolPath();
          digest.update(chunk);
          await output.writeFile(chunk);
        }
      }
      const hash = digest.digest("hex") as PoolContentHash;
      await this.#publish(staging, hash, size);
      return { ...mode, hash };
    } finally {
      await NodeFSP.rm(staging, { force: true });
    }
  }

  async store(data: Uint8Array, executable: boolean): Promise<FileBlob> {
    const hash = NodeCrypto.createHash("sha256").update(data).digest("hex") as PoolContentHash;
    let stored = this.#writes.get(hash);
    if (!stored) {
      stored = this.#store(hash, data);
      this.#writes.set(hash, stored);
    }
    try {
      await stored;
    } finally {
      this.#writes.delete(hash);
    }
    return { type: "file", hash, size: data.length, executable };
  }

  async #store(hash: PoolContentHash, data: Uint8Array) {
    if (await this.has(hash, data.length)) return;
    const stage = NodePath.join(this.root, NodeCrypto.randomUUID());
    try {
      await NodeFSP.writeFile(stage, data, { flag: "wx", mode: 0o600 });
      await this.#publish(stage, hash, data.length);
    } catch (error) {
      await NodeFSP.rm(stage, { force: true });
      throw error;
    }
  }

  async #publish(staging: string, hash: PoolContentHash, size: number) {
    if (!(await this.has(hash, size))) this.added += size;
    await NodeFSP.rename(staging, this.path(hash));
  }

  async receive(chunk: BlobChunk) {
    const staging = NodePath.join(this.root, this.#incoming);
    this.path(chunk.hash);
    if (
      chunk.size > MAX_POOL_BLOB_BYTES ||
      chunk.size < 0 ||
      chunk.bytes.length > MAX_POOL_BLOB_CHUNK_BYTES ||
      chunk.offset + chunk.bytes.length > chunk.size ||
      (chunk.bytes.length === 0 && chunk.size !== 0)
    )
      throw new Error("Invalid pool blob size");
    if (!this.#partial && chunk.offset === 0) {
      this.#partial = {
        hash: chunk.hash,
        size: chunk.size,
        offset: 0,
        digest: NodeCrypto.createHash("sha256"),
      };
      await NodeFSP.writeFile(staging, chunk.bytes, { flag: "wx", mode: 0o600 });
    } else {
      if (
        this.#partial?.hash !== chunk.hash ||
        this.#partial.size !== chunk.size ||
        this.#partial.offset !== chunk.offset
      )
        throw new Error("Out-of-order pool blob");
      await NodeFSP.appendFile(staging, chunk.bytes);
    }
    this.#partial.digest.update(chunk.bytes);
    this.#partial.offset += chunk.bytes.length;
    if (this.#partial.offset !== chunk.size) return false;
    const digest = this.#partial.digest.digest("hex");
    this.#partial = undefined;
    if (digest !== chunk.hash) throw new Error("Pool blob digest did not match");
    await this.#publish(staging, chunk.hash, chunk.size);
    return true;
  }

  /** Deletes everything else. Nothing may be storing or receiving meanwhile. */
  async prune(keep: ReadonlySet<string>) {
    for (const name of await NodeFSP.readdir(this.root)) {
      if (!keep.has(name)) await NodeFSP.rm(NodePath.join(this.root, name), { force: true });
    }
    this.added = 0;
  }

  async clearPartial() {
    await NodeFSP.rm(NodePath.join(this.root, this.#incoming), { force: true });
  }
}

/** Whether a file is gone or was left empty, as after a crash. A link in its place is an edit. */
export function isMissing(base: PoolFile | null | undefined, file: PoolFile | null) {
  if (!base || (base.type === "file" && base.size === 0)) return false;
  return file === null || (file.type === "file" && file.size === 0);
}

/** Whether a change takes content away. */
export function isLoss(base: PoolFile | null | undefined, file: PoolFile | null) {
  if (isMissing(base, file)) return true;
  return base?.type === "file" && base.size > 0 && file?.type === "link";
}

export function setFile(manifest: Manifest, path: PoolRelativePath, file: PoolFile | null) {
  if (file) manifest.set(path, file);
  else manifest.delete(path);
}

function generation(entry: Extract<Leaf, { kind: "file" }>) {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = entry.stat;
  return `${dev}/${ino}/${mode}/${size}/${mtimeNs}/${ctimeNs}`;
}

function nameOf(path: PoolRelativePath) {
  return path.slice(path.lastIndexOf("/") + 1);
}

// Every open from the project's root costs one per folder on the way.
function byFolder(paths: Iterable<PoolRelativePath>) {
  const folders = new Map<string, PoolRelativePath[]>();
  for (const path of paths) {
    const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
    const children = folders.get(parent);
    if (children) children.push(path);
    else folders.set(parent, [path]);
  }
  return folders;
}

export class PoolSnapshot {
  readonly #cache = new Map<PoolRelativePath, { readonly key: string; readonly file: FileBlob }>();
  /** Files that kept changing while they were read, and when to read them again. */
  readonly #changing = new Map<PoolRelativePath, number>();

  readonly tree: PoolTree;
  readonly blobs: PoolBlobs;

  constructor(tree: PoolTree, blobs: PoolBlobs) {
    this.tree = tree;
    this.blobs = blobs;
  }

  async inspect(
    path: PoolRelativePath,
    { hold = false, signal }: { readonly hold?: boolean; readonly signal?: AbortSignal } = {},
  ) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let entry: Leaf = null;
      let held = false;
      try {
        const current = this.tree.entry(path);
        if (current?.kind === "special")
          throw new LeftOutPath({ reason: current.unreadable ? "unreadable" : "not_a_file" });
        if (current?.kind === "directory") return { file: null, entry };
        entry = current;
        if (entry === null) return { file: null, entry };
        if (entry.kind === "link") {
          if (entry.target.length > 4_096) throw new LeftOutPath({ reason: "unsupported_name" });
          return { file: { type: "link", target: entry.target } as const, entry };
        }
        const key = generation(entry);
        const cached = this.#cache.get(path);
        const known = cached?.key === key;
        const file = known ? cached.file : await this.blobs.capture(entry, signal);
        if (!known && !entryUnchanged(this.tree, path, entry)) continue;
        this.#cache.set(path, { key, file });
        held = hold;
        return { file, entry: hold ? entry : null };
      } catch (error) {
        if (isBlockedPoolPath(error)) return { file: null, entry: null };
        if (!isChangedPoolPath(error)) throw error;
      } finally {
        if (!held) closeEntry(entry);
      }
    }
    throw new ChangedPoolPath();
  }

  /**
   * `kept` are the paths whose state could not be told. They must count as unchanged: taking
   * one for deleted would delete it on the other machine. `asked` holds the requested spelling of
   * the paths the disk spells differently.
   */
  async scan(
    paths: Iterable<PoolRelativePath>,
    signal: AbortSignal,
    leaveOut: (path: PoolRelativePath, reason: LeftOutReason) => void,
  ): Promise<{
    readonly current: Manifest;
    readonly kept: Set<PoolRelativePath>;
    readonly asked: ReadonlyMap<PoolRelativePath, PoolRelativePath>;
  }> {
    const current: Manifest = new Map();
    const asked = new Map<PoolRelativePath, PoolRelativePath>();
    const kept = new Set<PoolRelativePath>();
    const names: NameCache = new Map();
    const pace = pacer(signal);
    const keep = (path: PoolRelativePath, reason: LeftOutReason) => {
      kept.add(path);
      leaveOut(path, reason);
    };

    for (const [parent, children] of byFolder(paths)) {
      await pace();
      const folder = this.tree.folder(parent);
      if (folder === "unreadable") for (const path of children) keep(path, "unreadable");
      if (!folder || folder === "unreadable") continue;
      const unread: PoolRelativePath[] = [];
      try {
        for (const path of children) {
          await pace();
          const name = nameOf(path);
          const entry = folder.entry(name);
          closeEntry(entry);
          if (entry === null || entry.kind === "directory") continue;
          if (!fitsEverywhere(name)) {
            keep(path, "unsupported_name");
            continue;
          }
          if (entry.kind === "special") {
            keep(path, entry.unreadable ? "unreadable" : "not_a_file");
            continue;
          }
          // Git may spell an accented name differently from the disk.
          const actual = this.tree.spelling(path, names);
          if (actual !== undefined && actual !== path) asked.set(actual, path);
          if (actual === undefined) {
            keep(path, "changing");
          } else if (entry.kind === "link") {
            if (entry.target.length > 4_096) keep(actual, "unsupported_name");
            else current.set(actual, { type: "link", target: entry.target });
          } else {
            const cached = this.#cache.get(actual);
            if (cached?.key === generation(entry)) current.set(actual, cached.file);
            else unread.push(actual);
          }
        }

        const iterator = unread[Symbol.iterator]();
        const workers = await Promise.allSettled(
          Array.from({ length: Math.min(24, unread.length) }, async () => {
            for (let item = iterator.next(); !item.done; item = iterator.next()) {
              const path = item.value;
              await pace();
              if ((this.#changing.get(path) ?? 0) > performance.now()) {
                keep(path, "changing");
                continue;
              }
              try {
                const file =
                  (await this.#readIn(folder, path, signal)) ??
                  (await this.inspect(path, { signal })).file;
                this.#changing.delete(path);
                if (file) current.set(path, file);
              } catch (error) {
                if (isLeftOutPath(error)) keep(path, error.reason);
                else if (isChangedPoolPath(error)) {
                  this.#changing.set(path, performance.now() + RETRY_CHANGING_MS);
                  keep(path, "changing");
                } else throw error;
              }
            }
          }),
        );
        for (const result of workers) if (result.status === "rejected") throw result.reason;
      } finally {
        folder.close();
      }
    }
    return { current, kept, asked };
  }

  /** Reads a file that is where it was listed and stays as it is. Leaves the rest to `inspect`. */
  async #readIn(folder: PoolFolder, path: PoolRelativePath, signal: AbortSignal) {
    const entry = folder.entry(nameOf(path));
    try {
      if (entry?.kind !== "file") return undefined;
      const file = await this.blobs.capture(entry, signal);
      if (!folder.unchanged(nameOf(path), entry)) return undefined;
      this.#cache.set(path, { key: generation(entry), file });
      return file;
    } catch (error) {
      if (isChangedPoolPath(error)) return undefined;
      throw error;
    } finally {
      closeEntry(entry);
    }
  }

  /** Known files that are gone or empty, told without reading any. */
  async lost(known: Manifest, signal: AbortSignal) {
    const lost: PoolRelativePath[] = [];
    const pace = pacer(signal);
    for (const [parent, children] of byFolder(known.keys())) {
      await pace();
      const folder = this.tree.folder(parent);
      if (folder === "unreadable") continue;
      try {
        for (const path of children) {
          await pace();
          const file = known.get(path);
          const entry = folder?.entry(nameOf(path)) ?? null;
          closeEntry(entry);
          const gone = entry === null || entry.kind === "directory";
          const empty = entry?.kind === "file" && entry.stat.size === 0n;
          if (gone || (empty && !(file?.type === "file" && file.size === 0))) lost.push(path);
        }
      } finally {
        folder?.close();
      }
    }
    return lost;
  }

  /** The content this holds for files it has read. A scan counts on finding it again. */
  *stored() {
    for (const { file } of this.#cache.values()) yield file.hash;
  }

  /** Files to read again soon although nothing may report another change to them. */
  changing() {
    return [...this.#changing.keys()];
  }

  /** Forgets files that are gone. Only a scan of everything, ignored files included, can tell. */
  retain(current: Manifest, kept: ReadonlySet<PoolRelativePath>) {
    for (const known of [this.#cache, this.#changing])
      for (const path of known.keys())
        if (!current.has(path) && !kept.has(path)) known.delete(path);
  }

  async apply(
    path: PoolRelativePath,
    expected: Leaf,
    file: PoolFile | null,
    names: NameCache,
    durable = false,
  ) {
    let blob: string | undefined;
    if (file?.type === "file") {
      if (!(await this.blobs.has(file.hash, file.size)))
        throw new CorruptPoolBlob({ hash: file.hash });
      blob = this.blobs.path(file.hash);
    }
    await this.tree.replace(path, expected, file, blob, names, durable);
  }
}

export class PathSpellings {
  readonly #paths = new Map<string, string>();

  add(path: PoolRelativePath) {
    let exact = "";
    let key = "";
    for (const part of poolPath(path).split("/")) {
      exact += `/${part}`;
      key += `/${nameKey(part)}`;
      const existing = this.#paths.get(key);
      if (existing !== undefined && exact !== existing)
        throw new UnsafePoolPath({ path, other: existing.slice(1) });
      this.#paths.set(key, exact);
    }
  }
}

export function withParents(path: PoolRelativePath, accept: (path: PoolRelativePath) => boolean) {
  let current = path;
  while (true) {
    if (accept(current)) return true;
    const slash = current.lastIndexOf("/");
    if (slash < 0) return false;
    current = current.slice(0, slash) as PoolRelativePath;
  }
}

export function locateChanges(
  previous: Manifest,
  current: Manifest,
  preserve: (path: PoolRelativePath) => boolean,
  among: Iterable<PoolRelativePath> = previous.keys(),
) {
  const deletes: PoolRelativePath[] = [];
  const writes: PoolRelativePath[] = [];
  for (const path of among)
    if (previous.has(path) && !current.has(path) && !preserve(path)) deletes.push(path);
  for (const [path, file] of current)
    if (!preserve(path) && !sameFile(previous.get(path), file)) writes.push(path);
  return [...deletes, ...writes];
}
