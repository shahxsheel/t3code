// oxlint-disable effecttsgo/node-builtin-import -- the Node filesystem service has no descriptor-relative or no-follow operations
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeUtil from "node:util";
import * as NodeTimersPromises from "node:timers/promises";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import type { PoolFile } from "@t3tools/contracts/agentPoolWire";
import koffi from "koffi";

const read = NodeUtil.promisify(NodeFS.read);
const write = NodeUtil.promisify(NodeFS.write);
const fsync = NodeUtil.promisify(NodeFS.fsync);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const noFollow = NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK;
const directoryFlags = NodeFS.constants.O_RDONLY | NodeFS.constants.O_DIRECTORY | noFollow;
const stagingPrefix = ".t3-pool-stage-";
// Tells this process's writes in progress from what a crash left behind.
const ownStagingPrefix = `${stagingPrefix}${NodeCrypto.randomBytes(6).toString("hex")}-`;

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
  // On Intel Macs the plain names are the old calls, whose records have another layout.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- the loaded libc has the process's own architecture
  const inode64 = mac && NodeOS.arch() === "x64" ? "$INODE64" : "";
  return {
    open: (dir: number, name: string, flags: number, mode: number) =>
      open(dir, name, flags | (mac ? 0x1000000 : 0x80000), "int", mode),
    mkdir: libc.func("int mkdirat(int, const char *, int)"),
    unlink: libc.func("int unlinkat(int, const char *, int)"),
    readlink: libc.func("long readlinkat(int, const char *, _Out_ void *, size_t)"),
    symlink: libc.func("int symlinkat(const char *, int, const char *)"),
    link: libc.func("int linkat(int, const char *, int, const char *, int)"),
    rename: libc.func("int renameat(int, const char *, int, const char *)"),
    move: (dir: number, from: string, to: string, exchange: boolean) =>
      rename(dir, from, dir, to, exchange ? 2 : mac ? 4 : 1),
    opendir: libc.func(`fdopendir${inode64}`, "void *", ["int"]),
    readdir: libc.func(`readdir${inode64}`, "void *", ["void *"]),
    closedir: libc.func("int closedir(void *)"),
    flush: mac
      ? { call: libc.func("int fsync_volume_np(int, int)"), args: [3] }
      : { call: libc.func("int syncfs(int)"), args: [] },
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

/**
 * Moves without replacing, or swaps two names. Returns like the system calls do.
 *
 * Windows drives in WSL have neither, but they have links. A swap made of those has a tiny gap: a
 * file that replaces `to` just before the rename is lost.
 */
function move(dir: number, from: string, to: string, exchange: boolean): number {
  const { link, move, rename, unlink } = native();
  if (move(dir, from, to, exchange) === 0) return 0;
  if (NodeUtil.getSystemErrorName(-koffi.errno()) !== "EINVAL") return -1;
  if (!exchange) return link(dir, from, dir, to, 0) < 0 ? -1 : unlink(dir, from, 0);
  const parked = ownStagingPrefix + NodeCrypto.randomUUID();
  if (link(dir, to, dir, parked, 0) < 0) return -1;
  if (rename(dir, from, dir, to) < 0) {
    const reason = koffi.errno();
    unlink(dir, parked, 0);
    koffi.errno(reason);
    return -1;
  }
  return rename(dir, parked, dir, from);
}

const isAscii = /^[\x20-\x7e]*$/;

export function nameKey(name: string) {
  if (isAscii.test(name)) return name.toLowerCase();
  return name.normalize("NFD").toUpperCase().toLowerCase().normalize("NFD");
}

/** Also NTFS's other spellings of `.git`, which reach it in a project under `/mnt/c` in WSL. */
export function isGitName(name: string) {
  const key = nameKey(name);
  return /^(?:\.git[. ]*(?::.*)?|git~\d+)$/s.test(
    isAscii.test(key) ? key : key.replace(/\p{Default_Ignorable_Code_Point}/gu, ""),
  );
}

/** Linux allows 255 bytes, macOS 255 UTF-16 units, so a name can be too long for the other side. */
export function fitsEverywhere(name: string) {
  return name.length <= 85 || Buffer.byteLength(name) <= 255;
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
export class CorruptPoolBlob extends Schema.TaggedError<CorruptPoolBlob>()("CorruptPoolBlob", {
  hash: Schema.String,
}) {}

export const isUnsafePoolPath = Schema.is(UnsafePoolPath);
export const isChangedPoolPath = Schema.is(ChangedPoolPath);
export const isBlockedPoolPath = Schema.is(BlockedPoolPath);
export const isCorruptPoolBlob = Schema.is(CorruptPoolBlob);

/** Keeps a long loop from holding up the server. */
export function pacer(signal?: AbortSignal) {
  let started = performance.now();
  return async () => {
    signal?.throwIfAborted();
    if (performance.now() - started < 8) return;
    await NodeTimersPromises.setImmediate();
    started = performance.now();
  };
}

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
  | { readonly kind: "special"; readonly unreadable: boolean };
type Leaf = Exclude<NodeEntry, { readonly kind: "directory" | "special" }> | null;

const isUnreadable = (error: unknown) => hasCode(error, "EACCES", "EPERM");
// Opening a socket fails: ENXIO on Linux, EOPNOTSUPP on macOS, which Node has no name for.
const isSocket = (error: unknown) =>
  hasCode(error, "ENXIO", "ENOTSUP", "EOPNOTSUPP", "Unknown system error -102");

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
    if (isUnreadable(error) || isSocket(error)) {
      return { kind: "special", unreadable: isUnreadable(error) };
    }
    if (!hasCode(error, "ELOOP", "EMLINK")) throw error;
    const bytes = Buffer.allocUnsafe(16_385);
    try {
      const length = check(native().readlink(dir, name, bytes, bytes.length));
      return { kind: "link", target: decoder.decode(bytes.subarray(0, length)) };
    } catch (error) {
      if (hasCode(error, "ENOENT", "EINVAL")) throw new ChangedPoolPath();
      if (hasCode(error, "ERR_ENCODING_INVALID_ENCODED_DATA")) {
        return { kind: "special", unreadable: false };
      }
      throw error;
    }
  }
  try {
    const info = stat(fd);
    if (info.isFile()) return { kind: "file", fd, stat: info };
    NodeFS.closeSync(fd);
    return info.isDirectory() ? { kind: "directory" } : { kind: "special", unreadable: false };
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
      let name: string;
      try {
        name = decoder.decode(nul === -1 ? bytes : bytes.subarray(0, nul));
      } catch {
        // Git's listing reports names that aren't UTF-8.
        continue;
      }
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

class FolderNames {
  readonly #exact = new Set<string>();
  readonly #byKey = new Map<string, string>();

  constructor(names: Iterable<string>) {
    for (const name of names) this.add(name);
  }

  has(name: string) {
    return this.#exact.has(name);
  }

  /** The name on disk that this one is, or would collide with where names ignore case. */
  spelling(name: string) {
    return this.#exact.has(name) ? name : this.#byKey.get(nameKey(name));
  }

  add(name: string) {
    this.#exact.add(name);
    const key = nameKey(name);
    if (!this.#byKey.has(key)) this.#byKey.set(key, name);
  }

  delete(name: string) {
    this.#exact.delete(name);
    const key = nameKey(name);
    if (this.#byKey.get(key) === name) this.#byKey.delete(key);
  }

  assert(name: string, path: string) {
    const existing = this.spelling(name);
    if (existing !== undefined && existing !== name) {
      throw new UnsafePoolPath({ path, other: existing });
    }
  }
}
interface RespelledFolder {
  readonly from: PoolRelativePath;
  readonly to: PoolRelativePath;
}
/** Folder listings by path, for the length of one operation. */
export type NameCache = Map<string, FolderNames>;

function isRegular(entry: NodeEntry | null): entry is Leaf {
  return entry?.kind !== "directory" && entry?.kind !== "special";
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

  /** Everything written to this disk so far survives a power loss once this completes. */
  flush() {
    const { call, args } = native().flush;
    return new Promise<void>((resolve, reject) => {
      call.async(this.#fd, ...args, (error: unknown, result: number) => {
        if (error || result !== 0) reject(error ?? new Error("Could not flush the copy to disk"));
        else resolve();
      });
    });
  }

  #directory(path: string, create: boolean, names?: NameCache) {
    let fd = this.#fd;
    let prefix = "";
    try {
      for (const name of path ? poolPath(path).split("/") : []) {
        if (names) this.#checkFolder(names, prefix, fd, name, create, path);
        const next = childDirectory(fd, name, create && !names);
        if (fd !== this.#fd) NodeFS.closeSync(fd);
        fd = next;
        prefix = prefix ? `${prefix}/${name}` : name;
      }
      return fd;
    } catch (error) {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
      throw error;
    }
  }

  // A name that opens but isn't listed is another spelling of a folder we must not enter.
  #checkFolder(
    names: NameCache,
    parent: string,
    fd: number,
    name: string,
    create: boolean,
    path: string,
  ) {
    let siblings = this.#names(names, parent, fd);
    siblings.assert(name, path);
    if (siblings.has(name)) return;
    if (create) {
      try {
        check(native().mkdir(fd, name, 0o755));
        siblings.add(name);
        return;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
    }
    names.delete(parent);
    siblings = this.#names(names, parent, fd);
    siblings.assert(name, path);
    if (siblings.has(name)) return;
    if (create) throw new UnsafePoolPath({ path });
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }

  #names(cache: NameCache, path: string, fd: number) {
    const cached = cache.get(path);
    if (cached) return cached;
    const names = new FolderNames(namesAt(fd));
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

  /** The path as the disk spells it, or undefined when nothing is there. */
  spelling(path: PoolRelativePath, names: NameCache) {
    let parent = "";
    for (const name of path.split("/")) {
      let listed = names.get(parent);
      if (!listed) {
        let fd: number;
        try {
          fd = this.#directory(parent, false);
        } catch (error) {
          if (hasCode(error, "ENOENT", "ENOTDIR", "ELOOP") || isUnreadable(error)) return undefined;
          throw error;
        }
        try {
          listed = this.#names(names, parent, fd);
        } finally {
          if (fd !== this.#fd) NodeFS.closeSync(fd);
        }
      }
      const actual = listed.spelling(name);
      if (actual === undefined) return undefined;
      parent = parent ? `${parent}/${actual}` : actual;
    }
    return poolPath(parent);
  }

  /**
   * The first folder above `path` whose spelling differs from the path's only in case or Unicode
   * form, which is how such a rename arrives: as files leaving one spelling and appearing in the
   * other.
   */
  misspelled(path: PoolRelativePath, names: NameCache): RespelledFolder | undefined {
    let parent = "";
    for (const name of path.split("/").slice(0, -1)) {
      const to = poolPath(parent ? `${parent}/${name}` : name);
      const from = this.spelling(to, names);
      if (from === undefined) return;
      if (from !== to) return { from, to };
      parent = to;
    }
  }

  /** Gives a misspelled folder its new name. Whatever isn't synced moves along. */
  respell({ from, to }: RespelledFolder, names: NameCache) {
    const parent = from.slice(0, Math.max(0, from.lastIndexOf("/")));
    const actual = from.slice(from.lastIndexOf("/") + 1);
    const name = to.slice(to.lastIndexOf("/") + 1);
    let fd: number | undefined;
    try {
      fd = this.#directory(parent, false);
      // Only a folder: a file or link of that name is in the way for real.
      NodeFS.closeSync(childDirectory(fd, actual, false));
      check(native().rename(fd, actual, fd, name));
    } catch (error) {
      if (hasCode(error, "ENOENT", "ENOTDIR", "ELOOP") || isUnreadable(error)) return false;
      throw error;
    } finally {
      if (fd !== undefined && fd !== this.#fd) NodeFS.closeSync(fd);
    }
    for (const cached of names.keys())
      if (cached === parent || cached === from || cached.startsWith(`${from}/`))
        names.delete(cached);
    return true;
  }

  /** Whether the path is spelled as the disk spells it. Names that are free also pass. */
  exact(path: PoolRelativePath, names: NameCache) {
    const spelling = this.spelling(path, names);
    if (spelling === path) return true;
    const current: NameCache = new Map();
    const latest = this.spelling(path, current);
    if (latest !== undefined) return latest === path;
    const entry = this.#openAt(path);
    closeEntry(entry);
    return entry === null;
  }

  #openAt(path: PoolRelativePath) {
    try {
      return this.entry(path);
    } catch (error) {
      if (isBlockedPoolPath(error)) return null;
      throw error;
    }
  }

  /** Opens one folder for many reads. Null when it is gone or no longer a folder. */
  folder(path: string) {
    let fd: number;
    try {
      fd = path ? this.#directory(path, false) : childDirectory(this.#fd, ".", false);
    } catch (error) {
      if (isUnreadable(error)) return "unreadable" as const;
      if (hasCode(error, "ENOENT", "ENOTDIR", "ELOOP")) return null;
      throw error;
    }
    return {
      entry: (name: string) => openEntry(fd, name),
      unchanged: (name: string, entry: Leaf) => {
        const current = openEntry(fd, name);
        closeEntry(current);
        return isRegular(current) && equalLeaf(entry, current);
      },
      close: () => NodeFS.closeSync(fd),
    };
  }

  /** Deletes what a write left behind when an earlier server stopped in the middle of it. */
  removeStray(path: string) {
    const parts = path.split("/");
    const name = parts.pop()!;
    if (!isStagingName(name) || name.startsWith(ownStagingPrefix)) return;
    let fd: number;
    try {
      fd = this.#directory(parts.join("/"), false);
    } catch (error) {
      if (hasCode(error, "ENOENT", "ENOTDIR", "ELOOP") || isUnreadable(error)) return;
      throw error;
    }
    try {
      native().unlink(fd, name, 0);
    } finally {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
    }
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
      if (isUnreadable(error)) return { kind: "special", unreadable: true } as const;
      throw error;
    }
    try {
      return openEntry(fd, name);
    } finally {
      if (fd !== this.#fd) NodeFS.closeSync(fd);
    }
  }

  /**
   * Swaps a file only if it still is `expected`, and puts back whatever else it displaced.
   *
   * One gap remains: a program that opened the file earlier and writes to that handle after the
   * swap writes to the replaced file, and its change is lost. Editors that save by rename or
   * truncate the file first are caught.
   */
  async replace(
    path: PoolRelativePath,
    expected: Leaf,
    file: PoolFile | null,
    blob: string | undefined,
    names: NameCache,
    durable = false,
  ) {
    const parts = poolPath(path).split("/");
    const name = parts.pop()!;
    const parent = parts.join("/");
    let fd: number;
    try {
      fd = this.#directory(parent, file !== null, names);
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        if (file === null && expected === null) return;
        throw new ChangedPoolPath();
      }
      if (hasCode(error, "ENOTDIR", "ELOOP")) throw new BlockedPoolPath();
      throw error;
    }
    const stage = ownStagingPrefix + NodeCrypto.randomUUID();
    let cleanup = false;
    try {
      const siblings = this.#names(names, parent, fd);
      siblings.assert(name, path);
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
          const digest = NodeCrypto.createHash("sha256");
          for await (const chunk of fileChunks(blob!)) {
            digest.update(chunk);
            await writeAll(output, chunk);
          }
          // The store survives restarts, so a crash may have damaged what it holds.
          if (digest.digest("hex") !== file.hash) throw new CorruptPoolBlob({ hash: file.hash });
          if (expected?.kind === "file") {
            const mode = Number(expected.stat.mode & 0o777n);
            const executable = file.executable ? mode & 0o111 || (mode & 0o444) >> 2 || 0o100 : 0;
            NodeFS.fchmodSync(output, (mode & ~0o111) | executable);
          }
          if (durable) await fsync(output);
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
          check(move(fd, stage, name, false));
        } catch (error) {
          if (!hasCode(error, "EEXIST")) throw error;
          names.delete(parent);
          this.#names(names, parent, fd).assert(name, path);
          throw new ChangedPoolPath();
        }
        cleanup = false;
      } else {
        if (!siblings.has(name)) {
          names.delete(parent);
          throw new ChangedPoolPath();
        }
        check(file === null ? native().rename(fd, name, fd, stage) : move(fd, stage, name, true));
        cleanup = false;
        const displaced = openEntry(fd, stage);
        closeEntry(displaced);
        if (!isRegular(displaced) || !equalLeaf(displaced, expected, true)) {
          this.#putBack(fd, stage, name, displaced, intended);
          throw new ChangedPoolPath();
        }
        cleanup = true;
      }
      if (file === null) siblings.delete(name);
      else siblings.add(name);
    } catch (error) {
      // Someone removed the folder or the file meanwhile.
      if (hasCode(error, "ENOENT")) throw new ChangedPoolPath();
      throw error;
    } finally {
      try {
        if (cleanup) native().unlink(fd, stage, 0);
      } finally {
        if (fd !== this.#fd) NodeFS.closeSync(fd);
      }
    }
    if (file === null) this.#removeEmptied(parts, names);
  }

  /** As Git does, takes the folders a deletion left empty with it. */
  #removeEmptied(folders: ReadonlyArray<string>, names: NameCache) {
    for (let depth = folders.length; depth > 0; depth--) {
      const parent = folders.slice(0, depth - 1).join("/");
      const name = folders[depth - 1]!;
      let fd: number;
      try {
        fd = this.#directory(parent, false);
      } catch {
        return;
      }
      try {
        // Fails on a folder that holds anything.
        if (native().unlink(fd, name, native().isDirectory) < 0) return;
      } finally {
        if (fd !== this.#fd) NodeFS.closeSync(fd);
      }
      names.delete(folders.slice(0, depth).join("/"));
      names.get(parent)?.delete(name);
    }
  }

  /**
   * Returns a save that landed between the comparison and the swap. If another save lands while
   * it does, the newest one keeps the name.
   */
  #putBack(
    fd: number,
    stage: string,
    name: string,
    displaced: NodeEntry | null,
    ours: NodeEntry | null,
  ) {
    if (ours === null) {
      if (move(fd, stage, name, false) === 0) return;
    } else {
      let staged = displaced;
      let expected: NodeEntry | null = ours;
      for (let attempt = 0; attempt < 4; attempt++) {
        if (move(fd, stage, name, true) < 0) break;
        const out = openEntry(fd, stage);
        closeEntry(out);
        if (isRegular(out) && isRegular(expected) && equalLeaf(out, expected, true)) {
          native().unlink(fd, stage, 0);
          return;
        }
        expected = staged;
        staged = out;
      }
    }
    // Neither version may be dropped, so the one that lost its name gets a visible one.
    const kept = `${name.slice(0, 60)}.kept-${NodeCrypto.randomUUID().slice(0, 8)}`;
    check(native().rename(fd, stage, fd, kept));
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

async function writeAll(fd: number, bytes: Uint8Array) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await write(fd, bytes, offset, bytes.length - offset, null);
    if (bytesWritten === 0) throw new Error("Could not write project data");
    offset += bytesWritten;
  }
}

export function entryUnchanged(tree: PoolTree, path: PoolRelativePath, entry: Leaf) {
  const current = tree.entry(path);
  closeEntry(current);
  return isRegular(current) && equalLeaf(entry, current);
}

/** Whether an open file was written to since it was opened. */
export function stillSame(entry: Extract<Leaf, { kind: "file" }>) {
  return sameGeneration(entry.stat, stat(entry.fd));
}

export { closeEntry };
export type { Leaf, NodeEntry };
export type PoolFolder = Exclude<ReturnType<PoolTree["folder"]>, "unreadable" | null>;
