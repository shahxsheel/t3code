// oxlint-disable effecttsgo/node-builtin-import -- streams immutable snapshots between private storage and descriptor-relative filesystem operations
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as Schema from "effect/Schema";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import {
  MAX_POOL_BLOB_BYTES,
  MAX_POOL_BLOB_CHUNK_BYTES,
  type PoolContentHash,
  type PoolFile,
} from "@t3tools/contracts/agentPoolWire";

import {
  BlockedPoolPath,
  isBlockedPoolPath,
  isChangedPoolPath,
  ChangedPoolPath,
  closeEntry,
  entryUnchanged,
  fdChunks,
  hasCode,
  nameKey,
  poolPath,
  type Leaf,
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

export class OversizePoolFile extends Schema.TaggedError<OversizePoolFile>()("OversizePoolFile", {
  path: PoolRelativePath,
}) {}

export const isOversizePoolFile = Schema.is(OversizePoolFile);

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

  async capture(path: PoolRelativePath, node: Extract<Leaf, { kind: "file" }>): Promise<FileBlob> {
    const size = Number(node.stat.size);
    if (size > MAX_POOL_BLOB_BYTES) throw new OversizePoolFile({ path });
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
          digest.update(chunk);
          await output.writeFile(chunk);
        }
      }
      const hash = digest.digest("hex") as PoolContentHash;
      await NodeFSP.rename(staging, this.path(hash));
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
      await NodeFSP.rename(stage, this.path(hash));
    } finally {
      await NodeFSP.rm(stage, { force: true });
    }
  }

  async receive(chunk: BlobChunk) {
    const staging = NodePath.join(this.root, this.#incoming);
    const destination = this.path(chunk.hash);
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
    await NodeFSP.rename(staging, destination);
    return true;
  }

  async clearPartial() {
    await NodeFSP.rm(NodePath.join(this.root, this.#incoming), { force: true });
  }
}

export function setFile(manifest: Manifest, path: PoolRelativePath, file: PoolFile | null) {
  if (file) manifest.set(path, file);
  else manifest.delete(path);
}

function generation(entry: Extract<Leaf, { kind: "file" }>) {
  const { dev, ino, mode, size, mtimeNs, ctimeNs } = entry.stat;
  return `${dev}/${ino}/${mode}/${size}/${mtimeNs}/${ctimeNs}`;
}

export class PoolSnapshot {
  readonly #cache = new Map<PoolRelativePath, { readonly key: string; readonly file: FileBlob }>();

  readonly tree: PoolTree;
  readonly blobs: PoolBlobs;

  constructor(tree: PoolTree, blobs: PoolBlobs) {
    this.tree = tree;
    this.blobs = blobs;
  }

  async inspect(path: PoolRelativePath, hold = false) {
    for (let attempt = 0; attempt < 4; attempt++) {
      let entry: Leaf = null;
      let held = false;
      try {
        const current = this.tree.entry(path);
        if (current?.kind === "special") throw new BlockedPoolPath();
        if (current?.kind === "directory") return { file: null, entry };
        entry = current;
        if (entry === null) return { file: null, entry };
        if (entry.kind === "link") {
          if (entry.target.length > 4_096) throw new UnsafePoolPath({ path });
          return { file: { type: "link", target: entry.target } as const, entry };
        }
        const key = generation(entry);
        const cached = this.#cache.get(path);
        const file = cached?.key === key ? cached.file : await this.blobs.capture(path, entry);
        if (!entryUnchanged(this.tree, path, entry)) continue;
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

  async scan(paths: Iterable<PoolRelativePath>, signal: AbortSignal): Promise<Manifest> {
    const next: Manifest = new Map();
    const iterator = paths[Symbol.iterator]();
    const names = new Map<string, Map<string, string>>();
    let inspected = 0;
    const workers = await Promise.allSettled(
      Array.from({ length: 24 }, async () => {
        for (let item = iterator.next(); !item.done; item = iterator.next()) {
          signal.throwIfAborted();
          if (++inspected % 256 === 0) await NodeTimersPromises.setImmediate();
          const { file } = await this.inspect(item.value);
          if (file) {
            const spelling = this.tree.spelling(item.value, names);
            if (spelling) next.set(spelling, file);
          }
        }
      }),
    );
    for (const result of workers) if (result.status === "rejected") throw result.reason;
    const validated = new PathSpellings();
    for (const path of next.keys()) validated.add(path);
    for (const path of this.#cache.keys()) if (!next.has(path)) this.#cache.delete(path);
    return next;
  }

  async apply(
    path: PoolRelativePath,
    expected: Leaf,
    file: PoolFile | null,
    names: Map<string, Map<string, string>>,
  ) {
    let blob: string | undefined;
    if (file?.type === "file") {
      if (!(await this.blobs.has(file.hash, file.size))) throw new Error("Pool file has no blob");
      blob = this.blobs.path(file.hash);
    }
    await this.tree.replace(path, expected, file, blob, names);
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
) {
  const deletes: PoolRelativePath[] = [];
  const writes: PoolRelativePath[] = [];
  for (const path of previous.keys()) if (!current.has(path) && !preserve(path)) deletes.push(path);
  for (const [path, file] of current) if (!sameFile(previous.get(path), file)) writes.push(path);
  return [...deletes, ...writes];
}
