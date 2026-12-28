// oxlint-disable effecttsgo/node-builtin-import -- the Node filesystem service has no descriptor-relative or no-follow operations
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import type { PoolFile } from "@t3tools/contracts/agentPoolWire";
import koffi from "koffi";

const read = NodeUtil.promisify(NodeFS.read);
const write = NodeUtil.promisify(NodeFS.write);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const noFollow = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const directoryFlags = NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | noFollow;
const stagingPrefix = ".t3-pool-stage-";

function bindFilesystem() {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the libc ABI must use the actual host regardless of injected runtime metadata
  const platform = NodeOS.platform();
  const mac = platform === "darwin";
  if (!mac && platform !== "linux") throw new Error("Unsupported pool filesystem");
  const libc = koffi.load(null);
  const rename = mac
    ? libc.func("int renameatx_np(int, const char *, int, const char *, unsigned int)")
    : libc.func("int renameat2(int, const char *, int, const char *, unsigned int)");
  const open = libc.func("int openat(int, const char *, int, ...)");
  return {
    open: (dir: number, name: string, flags: number, mode: number) =>
      open(dir, name, flags | (mac ? 0x1000000 : 0x80000), "int", mode),
    mkdir: libc.func("int mkdirat(int, const char *, int)"),
    unlink: libc.func("int unlinkat(int, const char *, int)"),
    readlink: libc.func("long readlinkat(int, const char *, _Out_ void *, size_t)"),
    symlink: libc.func("int symlinkat(const char *, int, const char *)"),
    move: (dir: number, from: string, to: string, exchange: boolean) =>
      rename(dir, from, dir, to, exchange ? 2 : mac ? 4 : 1),
    opendir: libc.func("void *fdopendir(int)"),
    readdir: libc.func("void *readdir(void *)"),
    closedir: libc.func("int closedir(void *)"),
    nameOffset: mac ? 21 : 19,
    isDirectory: mac ? 0x80 : 0x200,
  };
}

let binding: ReturnType<typeof bindFilesystem> | undefined;
function native() {
  return (binding ??= bindFilesystem());
}

function check(result: number): number {
  if (result >= 0) return result;
  const code = NodeUtil.getSystemErrorName(-koffi.errno());
  throw Object.assign(new Error(code), { code });
}

export function hasCode(error: unknown, ...codes: string[]) {
  return error instanceof Error && "code" in error && codes.some((code) => error.code === code);
}

export function nameKey(name: string) {
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
}

export function isGitName(name: string) {
  return nameKey(name).replace(/\p{Default_Ignorable_Code_Point}/gu, "") === ".git";
}

export function isStagingName(name: string) {
  return name.startsWith(stagingPrefix);
}

export function poolPath(path: string): PoolRelativePath {
  if (
    path.length > 4_096 ||
    path.includes("\0") ||
    !path.isWellFormed() ||
    path
      .split("/")
      .some(
        (name) => !name || name === "." || name === ".." || isGitName(name) || isStagingName(name),
      )
  ) {
    throw new UnsafePoolPath({ path });
  }
  return path as PoolRelativePath;
}

export class UnsafePoolPath extends Schema.TaggedError<UnsafePoolPath>()("UnsafePoolPath", {
  path: Schema.String,
  other: Schema.optionalKey(Schema.String),
}) {}

export class ChangedPoolPath extends Schema.TaggedError<ChangedPoolPath>()("ChangedPoolPath", {}) {}
export class BlockedPoolPath extends Schema.TaggedError<BlockedPoolPath>()("BlockedPoolPath", {}) {}

export const isUnsafePoolPath = Schema.is(UnsafePoolPath);
export const isChangedPoolPath = Schema.is(ChangedPoolPath);
export const isBlockedPoolPath = Schema.is(BlockedPoolPath);

type Signature = ReturnType<typeof stat>;
function stat(fd: number) {
  return NodeFS.fstatSync(fd, { bigint: true });
}

function sameInode(left: Signature, right: Signature) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameData(left: Signature, right: Signature) {
  return (
    sameInode(left, right) &&
    left.size === right.size &&
    left.mode === right.mode &&
    left.mtimeNs === right.mtimeNs
  );
}

function sameGeneration(left: Signature, right: Signature) {
  return sameData(left, right) && left.ctimeNs === right.ctimeNs;
}

type NodeEntry =
  | { readonly kind: "file"; readonly fd: number; readonly stat: Signature }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "directory" }
  | { readonly kind: "special" };
type Leaf = Exclude<NodeEntry, { readonly kind: "directory" | "special" }> | null;

function closeEntry(entry: NodeEntry | null) {
  if (entry?.kind === "file") NodeFS.closeSync(entry.fd);
}

function childDirectory(fd: number, name: string, create: boolean) {
  try {
    return check(native().open(fd, name, directoryFlags, 0));
  } catch (error) {
    if (!hasCode(error, "ENOENT") || !create) throw error;
  }
  try {
    check(native().mkdir(fd, name, 0o755));
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  return check(native().open(fd, name, directoryFlags, 0));
}

function openEntry(dir: number, name: string): NodeEntry | null {
  let fd: number;
  try {
    fd = check(native().open(dir, name, NodeFS.constants.O_RDONLY | noFollow, 0));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    if (!hasCode(error, "ELOOP", "EMLINK")) throw error;
    const bytes = Buffer.allocUnsafe(16_385);
    try {
      const length = check(native().readlink(dir, name, bytes, bytes.length));
      return { kind: "link", target: decoder.decode(bytes.subarray(0, length)) };
    } catch (error) {
      if (hasCode(error, "ENOENT", "EINVAL")) throw new ChangedPoolPath();
      throw error;
    }
  }
  try {
    const info = stat(fd);
    if (info.isFile()) return { kind: "file", fd, stat: info };
    NodeFS.closeSync(fd);
    return { kind: info.isDirectory() ? "directory" : "special" };
  } catch (error) {
    NodeFS.closeSync(fd);
    throw error;
  }
}

function* namesAt(fd: number): Generator<string> {
  const duplicate = childDirectory(fd, ".", false);
  const directory = native().opendir(duplicate);
  if (!directory) {
    const error = koffi.errno();
    NodeFS.closeSync(duplicate);
    throw Object.assign(new Error("fdopendir"), { code: NodeUtil.getSystemErrorName(-error) });
  }
  try {
    while (true) {
      koffi.errno(0);
      const entry = native().readdir(directory);
      if (!entry) {
        if (koffi.errno() !== 0) check(-1);
        return;
      }
      const length = koffi.decode(entry, 16, "uint16_t") as number;
      // d_reclen bounds the Linux name, while Darwin gives its exact byte count in d_namlen.
      const bytes: Uint8Array =
        native().nameOffset === 21
          ? koffi.decode(entry, 21, "uint8_t", koffi.decode(entry, 18, "uint16_t"))
          : koffi.decode(entry, 19, "uint8_t", length - 19);
      const nul = bytes.indexOf(0);
      const name = decoder.decode(nul === -1 ? bytes : bytes.subarray(0, nul));
      if (name !== "." && name !== "..") yield name;
    }
  } finally {
    native().closedir(directory);
  }
}

function removeEmptyTree(dir: number, name: string): void {
  try {
    check(native().unlink(dir, name, native().isDirectory));
    return;
  } catch (error) {
    if (!hasCode(error, "ENOTEMPTY", "EEXIST")) throw error;
  }
  const folder = childDirectory(dir, name, false);
  try {
    for (const child of namesAt(folder)) {
      if (isGitName(child) || isStagingName(child)) throw new BlockedPoolPath();
      try {
        removeEmptyTree(folder, child);
      } catch (error) {
        if (hasCode(error, "ENOTDIR", "ELOOP")) throw new BlockedPoolPath();
        throw error;
      }
    }
  } finally {
    NodeFS.closeSync(folder);
  }
  check(native().unlink(dir, name, native().isDirectory));
}

function equalLeaf(left: Leaf, right: Leaf, afterMove = false) {
  if (left?.kind === "file" && right?.kind === "file") {
    return (afterMove ? sameData : sameGeneration)(left.stat, right.stat);
  }
  if (left?.kind === "link" && right?.kind === "link") return left.target === right.target;
  return left === null && right === null;
}

function assertSpelling(names: Map<string, string>, name: string, path: string) {
  const key = nameKey(name);
  const existing = names.get(key);
  if (existing !== undefined && existing !== name)
    throw new UnsafePoolPath({ path, other: existing });
  return key;
}

export class PoolTree {
  readonly #fd: number;

  readonly root: string;

  constructor(root: string) {
    this.root = root;
    this.#fd = NodeFS.openSync(root, directoryFlags);
  }

  close() {
    NodeFS.closeSync(this.#fd);
  }

  #directory(path: string, create: boolean, names?: Map<string, Map<string, string>>) {
    let fd = this.#fd;
    let prefix = "";
    try {
      for (const name of path ? poolPath(path).split("/") : []) {
        const siblings = names && this.#names(names, prefix, fd);
        const key = siblings && assertSpelling(siblings, name, path);
        const next = childDirectory(fd, name, create);
        if (fd !== this.#fd) NodeFS.closeSync(fd);
        fd = next;
        if (key !== undefined) siblings?.set(key, name);
        prefix = prefix ? `${prefix}/${name}` : name;
      }
      return fd;
    } catch (error) {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
      throw error;
    }
  }

  #names(cache: Map<string, Map<string, string>>, path: string, fd: number) {
    const cached = cache.get(path);
    if (cached) return cached;
    const names = new Map<string, string>();
    for (const name of namesAt(fd)) {
      const key = assertSpelling(names, name, path ? `${path}/${name}` : name);
      names.set(key, name);
    }
    cache.set(path, names);
    return names;
  }

  *list(path = "") {
    const fd = this.#directory(path, false);
    try {
      for (const name of namesAt(fd)) {
        if (!isGitName(name) && !isStagingName(name)) yield name;
      }
    } finally {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
    }
  }

  parentBlocked(path: PoolRelativePath) {
    const parent = path.split("/").slice(0, -1).join("/");
    try {
      const fd = this.#directory(parent, false);
      if (fd !== this.#fd) NodeFS.closeSync(fd);
      return false;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      if (hasCode(error, "ENOTDIR", "ELOOP")) return true;
      throw error;
    }
  }

  spelling(path: PoolRelativePath, names: Map<string, Map<string, string>>) {
    let parent = "";
    for (const name of path.split("/")) {
      const fd = this.#directory(parent, false);
      try {
        const actual = this.#names(names, parent, fd).get(nameKey(name));
        if (!actual) return undefined;
        parent = parent ? `${parent}/${actual}` : actual;
      } finally {
        if (fd !== this.#fd) NodeFS.closeSync(fd);
      }
    }
    return poolPath(parent);
  }

  entry(path: PoolRelativePath) {
    const parts = poolPath(path).split("/");
    const name = parts.pop()!;
    let fd: number;
    try {
      fd = this.#directory(parts.join("/"), false);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      if (hasCode(error, "ENOTDIR", "ELOOP")) throw new BlockedPoolPath();
      throw error;
    }
    try {
      return openEntry(fd, name);
    } finally {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
    }
  }

  async replace(
    path: PoolRelativePath,
    expected: Leaf,
    file: PoolFile | null,
    blob: string | undefined,
    names: Map<string, Map<string, string>>,
  ) {
    const parts = poolPath(path).split("/");
    const name = parts.pop()!;
    const parent = parts.join("/");
    let fd: number;
    try {
      fd = this.#directory(parent, file !== null, names);
    } catch (error) {
      if (hasCode(error, "ENOENT") && file === null && expected === null) return;
      if (hasCode(error, "ENOTDIR", "ELOOP")) throw new BlockedPoolPath();
      throw error;
    }
    const stage = stagingPrefix + NodeCrypto.randomUUID();
    let cleanup = false;
    try {
      const siblings = this.#names(names, parent, fd);
      const key = assertSpelling(siblings, name, path);
      if (file?.type === "link") {
        if (file.target.includes("\0") || !file.target.isWellFormed())
          throw new UnsafePoolPath({ path });
        check(native().symlink(file.target, fd, stage));
        cleanup = true;
      } else if (file?.type === "file") {
        const output = check(
          native().open(
            fd,
            stage,
            NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL | NodeFS.constants.O_WRONLY,
            expected?.kind === "file" ? 0o600 : file.executable ? 0o755 : 0o644,
          ),
        );
        cleanup = true;
        try {
          for await (const chunk of fileChunks(blob!)) await writeAll(output, chunk);
          if (expected?.kind === "file") {
            const mode = Number(expected.stat.mode & 0o777n);
            const executable = file.executable ? mode & 0o111 || (mode & 0o444) >> 2 || 0o100 : 0;
            NodeFS.fchmodSync(output, (mode & ~0o111) | executable);
          }
        } finally {
          NodeFS.closeSync(output);
        }
      }

      const attachedParent = this.#directory(parent, false);
      try {
        if (!sameInode(stat(fd), stat(attachedParent))) throw new ChangedPoolPath();
      } finally {
        if (attachedParent !== this.#fd) NodeFS.closeSync(attachedParent);
      }
      const intended = file !== null && expected !== null ? openEntry(fd, stage) : null;
      closeEntry(intended);
      const actual = openEntry(fd, name);
      try {
        if (actual?.kind === "special") throw new BlockedPoolPath();
        if (actual?.kind === "directory") {
          if (expected !== null) throw new ChangedPoolPath();
          if (file === null) return;
          try {
            removeEmptyTree(fd, name);
            for (const prefix of names.keys()) {
              if (prefix === path || prefix.startsWith(`${path}/`)) names.delete(prefix);
            }
          } catch (error) {
            if (hasCode(error, "ENOTEMPTY", "EEXIST")) throw new BlockedPoolPath();
            throw error;
          }
        } else if (!equalLeaf(actual, expected)) {
          throw new ChangedPoolPath();
        }
      } finally {
        closeEntry(actual);
      }

      // The exclusive move also catches aliases created since the directory was listed.
      if (expected === null) {
        if (file === null) return;
        try {
          check(native().move(fd, stage, name, false));
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw error;
          names.delete(parent);
          assertSpelling(this.#names(names, parent, fd), name, path);
          throw new ChangedPoolPath();
        }
        cleanup = false;
      } else {
        if (siblings.get(key) !== name) throw new ChangedPoolPath();
        check(
          file === null
            ? native().move(fd, name, stage, false)
            : native().move(fd, stage, name, true),
        );
        cleanup = false;
        const displaced = openEntry(fd, stage);
        try {
          if (
            displaced?.kind === "directory" ||
            displaced?.kind === "special" ||
            !equalLeaf(displaced, expected, true)
          ) {
            check(
              file === null
                ? native().move(fd, stage, name, false)
                : native().move(fd, stage, name, true),
            );
            if (file !== null) {
              const restoredStage = openEntry(fd, stage);
              try {
                cleanup =
                  restoredStage?.kind !== "directory" &&
                  restoredStage?.kind !== "special" &&
                  intended?.kind !== "directory" &&
                  intended?.kind !== "special" &&
                  equalLeaf(restoredStage, intended, true);
              } finally {
                closeEntry(restoredStage);
              }
            }
            throw new ChangedPoolPath();
          }
          cleanup = true;
        } finally {
          closeEntry(displaced);
        }
      }
      if (file === null) siblings.delete(key);
      else siblings.set(key, name);
    } finally {
      try {
        if (cleanup) check(native().unlink(fd, stage, 0));
      } finally {
        if (fd !== this.#fd) NodeFS.closeSync(fd);
      }
    }
  }
}

export async function* fdChunks(fd: number, length: number, chunkSize = 256 * 1024) {
  let offset = 0;
  while (offset < length) {
    const chunk = Buffer.allocUnsafe(Math.min(chunkSize, length - offset));
    const { bytesRead } = await read(fd, chunk, 0, chunk.length, offset);
    if (bytesRead === 0) throw new ChangedPoolPath();
    offset += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

export async function* fileChunks(file: string, chunkSize = 256 * 1024) {
  await using handle = await NodeFSP.open(file, NodeFS.constants.O_RDONLY | noFollow);
  yield* fdChunks(handle.fd, (await handle.stat()).size, chunkSize);
}

export async function writeAll(fd: number, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await write(fd, bytes, offset, bytes.length - offset, null);
    if (bytesWritten === 0) throw new Error("Could not write project data");
    offset += bytesWritten;
  }
}

export function entryUnchanged(tree: PoolTree, path: PoolRelativePath, entry: Leaf) {
  const current = tree.entry(path);
  try {
    return (
      current?.kind !== "directory" && current?.kind !== "special" && equalLeaf(entry, current)
    );
  } finally {
    closeEntry(current);
  }
}

export { closeEntry };
export type { Leaf, NodeEntry };
