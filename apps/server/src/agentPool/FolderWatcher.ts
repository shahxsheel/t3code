// oxlint-disable effecttsgo/node-builtin-import -- owns one native watcher per folder
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";

import { hasCode, isGitName, isStagingName, pacer, poolPath } from "./PoolFilesystem.ts";
import type { ChangedPaths } from "./PoolSyncSession.ts";

/**
 * Watches the folders that hold synced files, for Linux, where Node builds its recursive watcher
 * from one watch per folder. When a folder can't be read or the system has no watch left, Node's
 * throws from an event of its own, which ends the server. It also spends watches on ignored
 * folders, which can hold most of a project.
 */
export class FolderWatcher {
  readonly #watchers = new Map<string, NodeFS.FSWatcher>();
  #closed = false;
  /** Some folder isn't watched, so its changes show only in a scan of everything. */
  incomplete = false;

  readonly root: string;
  readonly changes: ChangedPaths;

  constructor(root: string, changes: ChangedPaths) {
    this.root = root;
    this.changes = changes;
  }

  close() {
    this.#closed = true;
    this.#drop(() => true);
  }

  dropQuiet() {
    if (this.changes.quiet.size > 0) this.#drop((folder) => this.changes.isQuiet(folder));
  }

  /** Watches the folders of these files, and returns the unwatched ones beside them. */
  async follow(files: Iterable<PoolRelativePath>) {
    this.incomplete = false;
    const used = new Set([""]);
    for (const path of files) {
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
        const folder = path.slice(0, end);
        if (used.has(folder)) break;
        used.add(folder);
      }
    }
    const pace = pacer();
    const others: PoolRelativePath[] = [];
    let added = false;
    for (const folder of used) {
      await pace();
      if (this.#watch(folder)) added = true;
      for (const child of await this.#foldersIn(folder))
        if (!used.has(child) && !this.#watchers.has(child)) others.push(child);
    }
    // They may have changed before they were watched.
    if (added) this.changes.add(null);
    return others;
  }

  /** Watches folders and all below them, then reports them. */
  async enter(folders: ReadonlyArray<PoolRelativePath>) {
    const pace = pacer();
    for (const folder of folders) {
      const waiting = [folder];
      for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
        await pace();
        if (this.changes.isQuiet(next) || !this.#watch(next)) continue;
        waiting.push(...(await this.#foldersIn(next)));
      }
      this.changes.add(folder);
    }
  }

  #watch(folder: string) {
    if (this.#closed || this.#watchers.has(folder)) return false;
    try {
      const watcher = NodeFS.watch(
        NodePath.join(this.root, folder),
        { persistent: false },
        (event, name) => this.#changed(folder, event, name),
      );
      watcher.on("error", () => {
        this.#drop((path) => path === folder);
        this.incomplete = true;
        this.changes.add(null);
      });
      this.#watchers.set(folder, watcher);
      return true;
    } catch (error) {
      // What can't be read isn't synced either.
      if (!hasCode(error, "ENOENT", "ENOTDIR", "EACCES", "EPERM")) this.incomplete = true;
      return false;
    }
  }

  #changed(folder: string, event: string, name: string | null) {
    if (name === null) return this.changes.add(null);
    if (isGitName(name) || isStagingName(name)) return;
    const path = folder ? `${folder}/${name}` : name;
    // Another folder may have taken the name.
    if (event === "rename" && this.#watchers.has(path))
      this.#drop((watched) => watched === path || watched.startsWith(`${path}/`));
    if (this.changes.isQuiet(path)) return;
    if (this.#watchers.has(path) || !this.#isFolder(path)) this.changes.add(path);
    else void this.enter([path as PoolRelativePath]).catch(() => this.changes.add(null));
  }

  #isFolder(path: string) {
    try {
      return NodeFS.lstatSync(NodePath.join(this.root, path)).isDirectory();
    } catch {
      return false;
    }
  }

  async #foldersIn(folder: string) {
    const entries = await NodeFSP.readdir(NodePath.join(this.root, folder), {
      withFileTypes: true,
    }).catch(() => []);
    return entries.flatMap((entry) => {
      if (!entry.isDirectory()) return [];
      try {
        return [poolPath(folder ? `${folder}/${entry.name}` : entry.name)];
      } catch {
        return [];
      }
    });
  }

  #drop(matches: (folder: string) => boolean) {
    for (const [folder, watcher] of this.#watchers) {
      if (!matches(folder)) continue;
      watcher.close();
      this.#watchers.delete(folder);
    }
  }
}
