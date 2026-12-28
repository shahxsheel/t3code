// oxlint-disable effecttsgo/node-builtin-import -- filesystem fixtures exercise native watcher boundaries
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import { FolderWatcher } from "./FolderWatcher.ts";
import * as ProjectSync from "./PoolSyncSession.ts";
import { poolPath } from "./PoolFilesystem.ts";

const nodeFs: typeof NodeFS = NodeModule.createRequire(import.meta.url)("node:fs");
const relative = (path: string) => poolPath(path) as PoolRelativePath;
const error = (code: string) => Object.assign(new Error(code), { code });
const fakeWatcher = () =>
  Object.assign(new NodeEvents.EventEmitter(), { close() {} }) as unknown as NodeFS.FSWatcher;

type Callback = (event: string, name: string | Buffer | null) => void;

it.effect("marks a folder-watch resource failure for a full scan", () =>
  Effect.gen(function* () {
    const changes = yield* ProjectSync.makeChangedPaths;
    const watcher = new FolderWatcher("/project", changes);
    const watch = vi.spyOn(nodeFs, "watch").mockImplementation(() => {
      throw error("ENOSPC");
    });
    NodeModule.syncBuiltinESMExports();
    try {
      yield* Effect.promise(() => watcher.follow([relative("file")]));
      assert.strictEqual(watcher.incomplete, true);
    } finally {
      watcher.close();
      watch.mockRestore();
      NodeModule.syncBuiltinESMExports();
    }
  }),
);

it.effect("ignores a vanished or unreadable folder", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "folder-watcher-")),
    );
    const changes = yield* ProjectSync.makeChangedPaths;
    const watcher = new FolderWatcher(root, changes);
    const watch = vi.spyOn(nodeFs, "watch").mockImplementation((path) => {
      if (String(path).endsWith("missing")) throw error("ENOENT");
      return fakeWatcher();
    });
    NodeModule.syncBuiltinESMExports();
    try {
      yield* Effect.promise(() => watcher.follow([relative("missing/file")]));
      assert.strictEqual(watcher.incomplete, false);
    } finally {
      watcher.close();
      watch.mockRestore();
      NodeModule.syncBuiltinESMExports();
      yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
    }
  }),
);

it.effect("follows a folder created after the root was watched", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "folder-watcher-")),
    );
    const changes = yield* ProjectSync.makeChangedPaths;
    const callbacks = new Map<string, Callback>();
    const watcher = new FolderWatcher(root, changes);
    const watch = vi.spyOn(nodeFs, "watch").mockImplementation((...args) => {
      const path = args[0] as NodeFS.PathLike;
      const listener = args[args.length - 1] as Callback;
      callbacks.set(NodePath.relative(root, String(path)), listener);
      return fakeWatcher();
    });
    NodeModule.syncBuiltinESMExports();
    try {
      yield* Effect.promise(() => watcher.follow([]));
      yield* Queue.take(changes.wake);
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(root, "later")));
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(root, "later", "file"), "content"),
      );
      const changed = Queue.take(changes.wake);
      callbacks.get("")?.("rename", "later");
      yield* changed;
      assert.deepStrictEqual(changes.take().paths.map(String), ["later"]);
      assert.strictEqual(callbacks.has("later"), true);
      yield* Effect.promise(() =>
        NodeFSP.writeFile(NodePath.join(root, "later", "inside"), "content"),
      );
      const insideChanged = Queue.take(changes.wake);
      callbacks.get("later")?.("rename", "inside");
      yield* insideChanged;
      assert.deepStrictEqual(changes.take().paths.map(String), ["later/inside"]);
    } finally {
      watcher.close();
      watch.mockRestore();
      NodeModule.syncBuiltinESMExports();
      yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
    }
  }),
);

it.effect("drops a renamed folder watcher so a replacement can take its name", () =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "folder-watcher-")),
    );
    yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(root, "folder")));
    const changes = yield* ProjectSync.makeChangedPaths;
    const callbacks = new Map<string, Callback>();
    const closes = new Map<string, number>();
    const watcher = new FolderWatcher(root, changes);
    const watch = vi.spyOn(nodeFs, "watch").mockImplementation((...args) => {
      const path = args[0] as NodeFS.PathLike;
      const listener = args[args.length - 1] as Callback;
      const folder = NodePath.relative(root, String(path));
      callbacks.set(folder, listener);
      return Object.assign(new NodeEvents.EventEmitter(), {
        close: () => {
          closes.set(folder, (closes.get(folder) ?? 0) + 1);
        },
      }) as unknown as NodeFS.FSWatcher;
    });
    NodeModule.syncBuiltinESMExports();
    try {
      yield* Effect.promise(() => watcher.follow([relative("folder/file")]));
      yield* Queue.take(changes.wake);
      yield* Effect.promise(() =>
        NodeFSP.rename(NodePath.join(root, "folder"), NodePath.join(root, "moved")),
      );
      callbacks.get("")?.("rename", "folder");
      assert.strictEqual(closes.get("folder"), 1);
      yield* Queue.take(changes.wake);
      yield* Effect.promise(() => NodeFSP.mkdir(NodePath.join(root, "folder")));
      const changed = Queue.take(changes.wake);
      callbacks.get("")?.("rename", "folder");
      yield* changed;
      assert.strictEqual(
        watch.mock.calls.filter(([path]) => String(path).endsWith("folder")).length,
        2,
      );
    } finally {
      watcher.close();
      watch.mockRestore();
      NodeModule.syncBuiltinESMExports();
      yield* Effect.promise(() => NodeFSP.rm(root, { recursive: true, force: true }));
    }
  }),
);
