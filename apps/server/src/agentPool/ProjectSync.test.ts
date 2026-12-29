// oxlint-disable effecttsgo/node-builtin-import -- fixtures use the native filesystem to model independent editors
import * as NodeCrypto from "node:crypto";
import * as PlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PoolContentHash, PoolSessionId } from "@t3tools/contracts/agentPoolWire";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { attachmentRelativePath } from "../attachmentStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AgentSandbox from "./AgentSandbox.ts";
import type {
  PoolHostSession,
  PoolProjectSession,
  PoolToHost,
  PoolToProject,
} from "./PoolConnection.ts";
import * as ProjectSync from "./ProjectSync.ts";
import * as CopyFileTools from "./CopyFileTools.ts";
import { poolPath } from "./PoolFilesystem.ts";

const projectId = ProjectId.make("project");
const projectPeer = EnvironmentId.make("machine-a");
const hostPeer = EnvironmentId.make("machine-b");
const threadId = ThreadId.make("thread");
const sessionId = PoolSessionId.make("session");

const channel = <Message>() =>
  Effect.gen(function* () {
    const messages = yield* Queue.unbounded<{
      message: Message;
      handled: Deferred.Deferred<void>;
    }>();
    const failed = yield* Deferred.make<never>();
    let tail: Deferred.Deferred<void> | undefined;
    let gate: Deferred.Deferred<void> | undefined;
    let sent = 0;
    let blobs = 0;
    const send = (message: Message) =>
      Effect.gen(function* () {
        const handled = yield* Deferred.make<void>();
        tail = handled;
        sent++;
        if (
          message &&
          typeof message === "object" &&
          "type" in message &&
          message.type === "blob_chunk"
        )
          blobs++;
        yield* Queue.offer(messages, { message, handled });
      });
    const deliver = <E>(receive: (message: Message) => Effect.Effect<void, E>) =>
      Effect.gen(function* () {
        const { message, handled } = yield* Queue.take(messages);
        if (gate) yield* Deferred.await(gate);
        yield* receive(message).pipe(Effect.orDie);
        yield* Deferred.succeed(handled, undefined);
      }).pipe(
        Effect.forever,
        Effect.catchCause((cause) => Deferred.failCause(failed, cause)),
        Effect.forkScoped,
      );
    const pause = Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      gate = held;
      return Deferred.succeed(held, undefined).pipe(Effect.asVoid);
    });
    return {
      send,
      deliver,
      pause,
      settled: Effect.raceFirst(
        Effect.suspend(() => (tail ? Deferred.await(tail) : Effect.void)),
        Deferred.await(failed),
      ),
      failed: Deferred.await(failed),
      sent: () => sent,
      blobs: () => blobs,
    };
  });

const pair = Effect.fn("ProjectSyncTest.pair")(function* (
  root: string,
  { thread = threadId, host = hostPeer } = {},
) {
  const service = yield* ProjectSync.ProjectSync;
  const toHost = yield* channel<PoolToHost>();
  const toProject = yield* channel<PoolToProject>();
  const common = {
    sessionId,
    threadId: thread,
    connected: Stream.succeed(true),
    ended: Effect.never,
  };
  const projectSession: PoolProjectSession = {
    ...common,
    peer: host,
    call: {} as PoolProjectSession["call"],
    send: toHost.send,
    settled: toHost.settled,
  };
  const hostSession: PoolHostSession = {
    ...common,
    peer: projectPeer,
    call: {} as PoolHostSession["call"],
    send: toProject.send,
    settled: toProject.settled,
  };
  const copy = yield* service.attachCopy(hostSession);
  const project = yield* service.attachProject({
    session: projectSession,
    projectId,
    projectRoot: root,
  });
  yield* toHost.deliver((message) => copy.receive(message as ProjectSync.ProjectFilesToHost));
  yield* toProject.deliver((message) =>
    project.receive(message as ProjectSync.ProjectFilesToProject),
  );
  yield* copy.ready;
  const settle = copy.flush.pipe(
    Effect.andThen(toProject.settled),
    Effect.andThen(project.flush),
    Effect.andThen(toHost.settled),
  );
  return { copy, project, toHost, toProject, settle };
});

const fixture = Effect.fn("ProjectSyncTest.fixture")(function* <A, E>(
  test: (
    root: string,
  ) => Effect.Effect<
    A,
    E,
    ProjectSync.ProjectSync | CopyFileTools.CopyFileTools | ServerConfig.ServerConfig | Scope.Scope
  >,
  blobLimit?: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pool-sync-" });
  const root = NodePath.join(directory, "project");
  yield* fs.makeDirectory(root);
  const config = ServerConfig.layerTest(root, NodePath.join(directory, "state"));
  const vcs = VcsProcess.layer.pipe(Layer.provideMerge(config));
  return yield* Effect.gen(function* () {
    const processes = yield* VcsProcess.VcsProcess;
    yield* processes.run({
      operation: "ProjectSyncTest.init",
      command: "git",
      args: ["init", "--quiet", "--template=", "--initial-branch=main"],
      cwd: root,
    });
    return yield* test(root);
  }).pipe(
    Effect.provide(
      Layer.merge(
        ProjectSync.layer.pipe(
          Layer.provide(
            blobLimit === undefined
              ? Layer.empty
              : Layer.succeed(ProjectSync.PoolBlobLimit, blobLimit),
          ),
          Layer.provide(AgentSandbox.layer),
          Layer.provide(ServerSecretStore.layer.pipe(Layer.provide(PlatformCrypto.layer))),
          Layer.provideMerge(vcs),
        ),
        CopyFileTools.layer,
      ),
    ),
  );
});

const live = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | FileSystem.FileSystem | NodeServices.NodeServices>,
) => effect.pipe(Effect.provide(NodeServices.layer));

const disk = <A>(work: () => Promise<A>) => Effect.promise(work);
const read = (root: string, path: string) =>
  disk(() => NodeFSP.readFile(NodePath.join(root, path), "utf8"));
const write = (root: string, path: string, content: string) =>
  disk(() => NodeFSP.writeFile(NodePath.join(root, path), content));

it.live(
  "copies selected ignores, chunks, empty files, executable bits and links, and resumes without blobs",
  () =>
    live(
      fixture((root) =>
        Effect.gen(function* () {
          yield* write(root, ".gitignore", "cache/\nsecret\n");
          yield* write(root, "secret", "stay here");
          yield* write(root, "old", "rename me");
          yield* write(root, "empty", "");
          yield* disk(() => NodeFSP.mkdir(NodePath.join(root, "cache")));
          yield* write(root, "cache/local", "selected");
          const bytes = Buffer.alloc(600_000, 0xf2);
          yield* disk(() =>
            NodeFSP.writeFile(NodePath.join(root, "script"), bytes, { mode: 0o755 }),
          );
          yield* disk(() => NodeFSP.symlink("old", NodePath.join(root, "link")));
          yield* disk(() => NodeFSP.mkdir(NodePath.join(root, "dir")));
          yield* disk(() => NodeFSP.symlink("../old", NodePath.join(root, "dir/up")));
          // The agent's tools follow links, so one that could leave the copy isn't made there.
          const leaving = {
            above: "../x",
            "dir/above": "../../x",
            absolute: root,
            after: "dir/..",
          };
          for (const [name, target] of Object.entries(leaving)) {
            yield* disk(() => NodeFSP.symlink(target, NodePath.join(root, name)));
          }
          const service = yield* ProjectSync.ProjectSync;
          const ignored = yield* service.ignoredFiles({
            projectId,
            projectRoot: root,
            host: hostPeer,
          });
          assert.deepEqual(ignored.entries.map(({ path, bytes }) => [path, bytes]).sort(), [
            ["cache", 8],
            ["secret", 9],
          ]);
          yield* service.saveIgnoredFilesChoice({
            projectId,
            environmentId: hostPeer,
            entries: [
              { path: poolPath("cache"), send: true },
              { path: poolPath("secret"), send: false },
            ],
          });
          // The send gate's question is answered by the saved choice, without reading the project.
          const saved = yield* service.ignoredFiles({
            projectId,
            projectRoot: NodePath.join(root, "not-there"),
            host: hostPeer,
            checkOnly: true,
          });
          assert.isTrue(Option.isSome(saved.choice));
          assert.deepEqual(saved.entries, []);

          const copyRoot = yield* Effect.scoped(
            Effect.gen(function* () {
              const current = yield* pair(root);
              assert.deepEqual(
                yield* disk(() => NodeFSP.readFile(NodePath.join(current.copy.root, "script"))),
                bytes,
              );
              assert.equal(
                (yield* disk(() => NodeFSP.stat(NodePath.join(current.copy.root, "script")))).mode &
                  0o111,
                0o111,
              );
              assert.equal(
                yield* disk(() => NodeFSP.readlink(NodePath.join(current.copy.root, "link"))),
                "old",
              );
              assert.equal(
                yield* disk(() => NodeFSP.readlink(NodePath.join(current.copy.root, "dir/up"))),
                "../old",
              );
              for (const name of Object.keys(leaving)) {
                assert.isFalse(
                  yield* disk(() =>
                    NodeFSP.lstat(NodePath.join(current.copy.root, name)).then(
                      () => true,
                      () => false,
                    ),
                  ),
                  name,
                );
              }
              assert.equal(yield* read(current.copy.root, "empty"), "");
              assert.equal(yield* read(current.copy.root, "cache/local"), "selected");
              assert.isFalse(
                yield* disk(() =>
                  NodeFSP.access(NodePath.join(current.copy.root, "secret")).then(
                    () => true,
                    () => false,
                  ),
                ),
              );
              assert.isAtLeast(current.toHost.blobs(), 3);
              yield* write(root, "cache/local", "after turn");
              yield* current.project.flush;
              yield* current.toHost.settled;
              assert.equal(yield* read(current.copy.root, "cache/local"), "selected");
              yield* current.project.beforeTurn;
              yield* current.toHost.settled;
              assert.equal(yield* read(current.copy.root, "cache/local"), "after turn");
              yield* write(current.copy.root, "cache/local", "copy turn");
              yield* write(current.copy.root, "secret", "copy private");
              yield* current.copy.flush;
              yield* current.toProject.settled;
              assert.equal(yield* read(root, "cache/local"), "after turn");
              yield* current.copy.beforeTurn;
              yield* current.toProject.settled;
              assert.equal(yield* read(root, "cache/local"), "copy turn");
              assert.equal(yield* read(root, "secret"), "stay here");
              yield* disk(() =>
                NodeFSP.rename(
                  NodePath.join(current.copy.root, "old"),
                  NodePath.join(current.copy.root, "new"),
                ),
              );
              yield* current.settle;
              assert.equal(yield* read(root, "new"), "rename me");
              // Not having them isn't the agent deleting them.
              for (const [name, target] of Object.entries(leaving)) {
                assert.equal(
                  yield* disk(() => NodeFSP.readlink(NodePath.join(root, name))),
                  target,
                );
              }
              return current.copy.root;
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const resumed = yield* pair(root);
              assert.equal(resumed.copy.root, copyRoot);
              assert.equal(resumed.toHost.blobs(), 0);
              const frames = resumed.toProject.sent();
              yield* resumed.settle;
              assert.equal(resumed.toProject.sent(), frames);
            }),
          );
          assert.deepEqual(yield* service.heldCopies(projectPeer), [threadId]);
          yield* service.discardCopy({ project: projectPeer, threadId });
          assert.isFalse(
            yield* disk(() =>
              NodeFSP.access(copyRoot).then(
                () => true,
                () => false,
              ),
            ),
          );
        }),
      ),
    ),
);

it.live("converges across seeded delayed concurrent edits without losing project edits", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        let random = 0x92de58ab;
        const next = () => {
          random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0;
          return random;
        };
        const initial = ["A", "context-1", "context-2", "context-3", "B", ""];
        const expected = new Map(["one", "two", "three"].map((path) => [path, [...initial]]));
        for (const [path, rows] of expected) yield* write(root, path, rows.join("\n"));
        const session = yield* pair(root);
        for (let step = 0; step < 32; step++) {
          const path = ["one", "two", "three"][next() % 3]!;
          const rows = expected.get(path)!;
          const projectRows = [...rows];
          const copyRows = [...rows];
          const overlaps = (next() & 3) === 0;
          projectRows[0] = `project-${step}`;
          copyRows[overlaps ? 0 : 4] = `agent-${step}`;
          const releaseHost = yield* session.toHost.pause;
          const releaseProject = yield* session.toProject.pause;
          yield* Effect.all(
            [
              write(root, path, projectRows.join("\n")),
              write(session.copy.root, path, copyRows.join("\n")),
            ],
            { concurrency: 2 },
          );
          yield* Effect.all([session.project.flush, session.copy.flush], { concurrency: 2 });
          if ((next() & 4) === 0) {
            yield* releaseHost;
            yield* session.toHost.settled;
            yield* releaseProject;
          } else {
            yield* releaseProject;
            yield* session.toProject.settled;
            yield* releaseHost;
          }
          yield* session.toProject.settled;
          yield* session.settle;
          if (overlaps) {
            const conflict = yield* Stream.runHead(session.project.conflicts);
            assert.equal(Option.getOrThrow(conflict).refused, false);
          } else projectRows[4] = copyRows[4]!;
          expected.set(path, projectRows);
          for (const [path, text] of expected) {
            assert.equal(yield* read(root, path), text.join("\n"));
            assert.equal(yield* read(session.copy.root, path), text.join("\n"));
          }
        }
      }),
    ),
  ),
);

it.live(
  "never writes through a linked ancestor and keeps copy tools away from external files and Git metadata",
  () =>
    live(
      fixture((root) =>
        Effect.gen(function* () {
          const outside = NodePath.join(NodePath.dirname(root), "outside");
          yield* disk(() => NodeFSP.mkdir(outside));
          yield* write(outside, "target", "outside contents");
          yield* disk(() => NodeFSP.mkdir(NodePath.join(root, "folder")));
          yield* write(root, "folder/target", "inside contents");
          yield* write(root, "notes", "hello\nneedle\n");
          const session = yield* pair(root);
          yield* disk(() =>
            NodeFSP.rename(NodePath.join(root, "folder"), NodePath.join(root, "moved")),
          );
          yield* disk(() => NodeFSP.symlink(outside, NodePath.join(root, "folder")));
          yield* write(session.copy.root, "folder/target", "agent edit");
          yield* session.copy.flush;
          yield* session.toProject.settled;
          const conflict = yield* Stream.runHead(session.project.conflicts);
          // Nothing the agent writes there can get through, so it mustn't be asked to redo it.
          assert.equal(Option.getOrThrow(conflict).refused, true);
          assert.equal(yield* read(outside, "target"), "outside contents");
          const tools = yield* CopyFileTools.CopyFileTools;
          yield* disk(() => NodeFSP.symlink(outside, NodePath.join(session.copy.root, "outside")));
          yield* disk(() => NodeFSP.symlink("notes", NodePath.join(session.copy.root, "alias")));
          assert.equal(
            (yield* tools.read(session.copy.root, { path: poolPath("alias"), line: 2 })).text,
            "needle",
          );
          assert.deepEqual(
            (yield* tools.search(session.copy.root, { pattern: "^needle$" })).matches,
            [{ path: poolPath("notes"), line: 2, text: "needle" }],
          );
          // Installed packages come after the project's own files, or they use up the limit.
          yield* disk(() => NodeFSP.mkdir(NodePath.join(session.copy.root, "node_modules")));
          yield* write(session.copy.root, "node_modules/many", "noisy\n".repeat(300));
          yield* disk(() => NodeFSP.mkdir(NodePath.join(session.copy.root, "src")));
          yield* write(session.copy.root, "src/own", "noisy\n");
          assert.equal(
            (yield* tools.search(session.copy.root, { pattern: "noisy" })).matches[0]?.path,
            "src/own",
          );
          const inaccessible = yield* tools
            .read(session.copy.root, { path: poolPath("outside/target") })
            .pipe(Effect.flip);
          assert.equal(inaccessible.reason, "outside_copy");
          assert.isFalse(
            (yield* tools.list(session.copy.root, {})).entries.some(({ path }) => path === ".git"),
          );
        }),
      ),
    ),
);

it.live("reuses a dirty copy, merges adjacent edits and saves competing binary data", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        yield* write(root, "text", "a\nb\nc\n");
        yield* write(root, "binary", "\0base");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* pair(root);
            yield* write(session.copy.root, "text", "a\nB\nc\n");
            yield* write(session.copy.root, "binary", "\0agent");
          }),
        );
        yield* write(root, "text", "A\nb\nc\n");
        yield* write(root, "binary", "\0project");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const session = yield* pair(root);
            yield* session.settle;
            assert.equal(yield* read(root, "text"), "A\nB\nc\n");
            assert.equal(yield* read(session.copy.root, "text"), "A\nB\nc\n");
            assert.equal(yield* read(root, "binary"), "\0project");
            assert.equal(yield* read(session.copy.root, "binary"), "\0project");
            const conflict = yield* Stream.runHead(session.project.conflicts);
            assert.equal(conflict._tag, "Some");
            if (conflict._tag === "Some") {
              assert.equal(conflict.value.path, "binary");
              const attachment = conflict.value.agentVersion;
              assert.exists(attachment);
              const file = NodePath.join(
                NodePath.dirname(root),
                "state",
                "userdata",
                "attachments",
                attachmentRelativePath(attachment!)!,
              );
              assert.equal(yield* disk(() => NodeFSP.readFile(file, "utf8")), "\0agent");
            }
          }),
        );
      }),
    ),
  ),
);

it.live(
  "applies a project folder-to-file change after saving the agent's competing child edit",
  () =>
    live(
      fixture((root) =>
        Effect.gen(function* () {
          yield* disk(() =>
            NodeFSP.mkdir(NodePath.join(root, "folder", "nested"), { recursive: true }),
          );
          yield* write(root, "folder/nested/file", "base");
          const session = yield* pair(root);
          const release = yield* session.toProject.pause;
          yield* write(session.copy.root, "folder/nested/file", "copy");
          yield* session.copy.flush;
          yield* disk(() => NodeFSP.rm(NodePath.join(root, "folder"), { recursive: true }));
          yield* write(root, "folder", "project");
          yield* session.project.flush;
          yield* session.toHost.settled;
          yield* release;
          yield* session.settle;
          assert.equal(yield* read(root, "folder"), "project");
          assert.equal(yield* read(session.copy.root, "folder"), "project");
          const conflict = yield* Stream.runHead(session.project.conflicts);
          assert.equal(conflict._tag, "Some");
          if (conflict._tag === "Some") assert.equal(conflict.value.path, "folder/nested/file");
        }),
      ),
    ),
);

it.live("refuses colliding manifest names before applying either path", () =>
  live(
    fixture(() =>
      Effect.gen(function* () {
        const service = yield* ProjectSync.ProjectSync;
        const session: PoolHostSession = {
          sessionId,
          threadId,
          peer: projectPeer,
          connected: Stream.succeed(true),
          ended: Effect.never,
          call: {} as PoolHostSession["call"],
          send: () => Effect.void,
          settled: Effect.void,
        };
        const copy = yield* service.attachCopy(session);
        const first = poolPath("Café/one");
        const second = poolPath("CAFE\u0301/two");
        const file = { type: "link" as const, target: "contents" };
        const result = yield* copy
          .receive({
            type: "manifest",
            files: [
              { path: first, file },
              { path: second, file },
            ],
            complete: true,
          })
          .pipe(Effect.flip);
        assert.equal(result._tag, "ProjectSyncError");
        if (result._tag === "ProjectSyncError") assert.equal(result.reason, "name_collision");
        const tools = yield* CopyFileTools.CopyFileTools;
        assert.deepEqual((yield* tools.list(copy.root, {})).entries, []);
      }),
    ),
  ),
);

const contentOf = (content: string) => ({
  type: "file" as const,
  hash: PoolContentHash.make(NodeCrypto.createHash("sha256").update(content).digest("hex")),
  size: Buffer.byteLength(content),
  executable: false,
});
const names = (folder: string) => disk(async () => (await NodeFSP.readdir(folder)).sort());

it.live("refuses a copy that lost its files before deleting any, and starts it over", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        const source = NodePath.join(root, "src");
        yield* disk(() => NodeFSP.mkdir(source));
        for (let index = 0; index < 400; index++) yield* write(source, `${index}`, `${index}`);
        const all = yield* names(source);
        // At once, so the copy's watcher can't send a part of it first.
        const aside = (name: string) => NodePath.join(NodePath.dirname(root), name);
        const deleted = (copy: string) => NodeFSP.rename(copy, aside("deleted"));
        const linked = async (copy: string) => {
          await NodeFSP.mkdir(aside("links"));
          for (const name of all) await NodeFSP.symlink("elsewhere", aside(`links/${name}`));
          await NodeFSP.rename(copy, aside("replaced"));
          await NodeFSP.rename(aside("links"), copy);
        };
        for (const lose of [deleted, linked]) {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* pair(root);
              yield* disk(() => lose(NodePath.join(session.copy.root, "src")));
              const refusal = yield* session.copy.flush.pipe(
                Effect.andThen(session.toProject.settled),
                Effect.raceFirst(session.toProject.failed),
                Effect.exit,
              );
              assert.isTrue(Exit.isFailure(refusal));
              const later = yield* session.project
                .receive({
                  type: "files",
                  changes: [{ path: poolPath("src/0"), base: contentOf("0"), file: null }],
                  losses: 1,
                })
                .pipe(Effect.flip);
              assert.equal(later._tag === "ProjectSyncError" && later.reason, "mass_deletion");
              assert.deepEqual(yield* names(source), all);
            }),
          );
          yield* Effect.scoped(
            Effect.gen(function* () {
              const session = yield* pair(root);
              yield* session.settle;
              assert.deepEqual(yield* names(NodePath.join(session.copy.root, "src")), all);
            }),
          );
        }
        assert.equal(yield* read(source, "7"), "7");
        assert.deepEqual(yield* names(source), all);
      }),
    ),
  ),
);

it.live("restores what a resumed copy is missing instead of deleting it from the project", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        for (const name of ["one", "two", "three"]) yield* write(root, name, name);
        const visit = Effect.scoped(
          Effect.gen(function* () {
            const session = yield* pair(root);
            yield* session.settle;
            for (const folder of [root, session.copy.root])
              for (const name of ["one", "two", "three"])
                assert.equal(yield* read(folder, name), name);
            return session.copy.root;
          }),
        );
        const copy = yield* visit;
        yield* disk(() => NodeFSP.rm(NodePath.join(copy, "one")));
        yield* write(copy, "two", "");
        yield* visit;
        yield* disk(() => NodeFSP.rm(copy, { recursive: true }));
        yield* visit;
      }),
    ),
  ),
);

it.live("doesn't bring back a file the user deleted after the first copy was cut short", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        const service = yield* ProjectSync.ProjectSync;
        const stale = contentOf("stale");
        const copyRoot = yield* Effect.scoped(
          Effect.gen(function* () {
            const copy = yield* service.attachCopy({
              sessionId,
              threadId,
              peer: projectPeer,
              connected: Stream.succeed(true),
              ended: Effect.never,
              call: {} as PoolHostSession["call"],
              send: () => Effect.void,
              settled: Effect.void,
            });
            // The second name is too long for the disk, so only the first file is written.
            yield* copy.receive({
              type: "manifest",
              files: ["deleted", "x".repeat(300)].map((name) => ({
                path: poolPath(name),
                file: stale,
              })),
              complete: true,
            });
            yield* copy
              .receive({
                type: "blob_chunk",
                hash: stale.hash,
                size: stale.size,
                offset: 0,
                bytes: Buffer.from("stale"),
              })
              .pipe(Effect.flip);
            return copy.root;
          }),
        );
        assert.equal(yield* read(copyRoot, "deleted"), "stale");
        yield* write(root, "kept", "kept");
        const session = yield* pair(root);
        yield* session.settle;
        assert.deepEqual(yield* names(root), [".git", "kept"]);
        assert.deepEqual(yield* names(copyRoot), [".git", "kept"]);
      }),
    ),
  ),
);

it.live("keeps an ignored secret from an agent that edits the ignore file, until asked", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        yield* write(root, ".gitignore", ".env\nlater\n");
        yield* write(root, ".env", "secret");
        const visit = (exposeSecrets = false, host = hostPeer) =>
          Effect.scoped(
            Effect.gen(function* () {
              // A second thread that is open meanwhile and writes the list too.
              const other = exposeSecrets
                ? yield* pair(root, { thread: ThreadId.make("other") })
                : undefined;
              const session = yield* pair(root, { host });
              if (exposeSecrets) {
                yield* write(session.copy.root, ".gitignore", "# nothing\n");
                yield* session.settle;
                yield* write(root, "later", "secret");
                yield* write(other!.copy.root, ".gitignore", "# mine\n");
                yield* other!.settle;
              }
              yield* session.settle;
              yield* session.project.beforeTurn;
              yield* session.toHost.settled;
              return {
                copy: yield* names(session.copy.root),
                leftOut: (yield* session.project.leftOut).map(({ path }) => path).sort(),
              };
            }),
          );
        const hidden = [".git", ".gitignore"];
        const exposed = yield* visit(true);
        assert.deepEqual(exposed, { copy: hidden, leftOut: [".env", "later"] });
        yield* disk(() => NodeFSP.rm(NodePath.join(root, "later")));
        assert.deepEqual((yield* visit()).copy, hidden);
        assert.deepEqual((yield* visit(false, EnvironmentId.make("machine-c"))).copy, hidden);
        const service = yield* ProjectSync.ProjectSync;
        const { entries } = yield* service.ignoredFiles({
          projectId,
          projectRoot: root,
          host: hostPeer,
        });
        assert.deepEqual(
          entries.map(({ path }) => path),
          [poolPath(".env")],
        );
        yield* service.saveIgnoredFilesChoice({
          projectId,
          environmentId: hostPeer,
          entries: [{ path: poolPath(".env"), send: true }],
        });
        assert.include((yield* visit()).copy, ".env");
      }),
    ),
  ),
);

it.live("drops old versions on both machines, and sends one again when a file returns to it", () =>
  live(
    fixture(
      (root) =>
        Effect.gen(function* () {
          yield* write(root, "file", "version 0\n");
          const sync = yield* pair(root);
          // Twice, for the answer to a prune asked for during the first pass.
          const settle = sync.settle.pipe(Effect.andThen(sync.settle));
          for (let version = 1; version <= 6; version++) {
            yield* write(version % 2 ? sync.copy.root : root, "file", `version ${version}\n`);
            yield* settle;
          }
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const pool = NodePath.join(stateDir, "agent-pool");
          const stored = yield* disk(() => NodeFSP.readdir(pool, { recursive: true }));
          for (const side of ["project-", "copies"]) {
            const blobs = stored.filter(
              (path) => path.startsWith(side) && /[/\\]blobs[/\\]/.test(path),
            );
            assert.isAtMost(blobs.length, 3, `${side}: ${blobs.length} versions kept`);
          }
          // Each machine once had each of these sent to it, and has dropped it since.
          yield* write(root, "file", "version 0\n");
          yield* settle;
          assert.equal(yield* read(sync.copy.root, "file"), "version 0\n");
          yield* write(sync.copy.root, "file", "version 1\n");
          yield* settle;
          assert.equal(yield* read(root, "file"), "version 1\n");
        }),
      0,
    ),
  ),
);

it.live("syncs a folder renamed in case only, from either machine", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        yield* disk(() => NodeFSP.mkdir(NodePath.join(root, "Parts")));
        yield* write(root, "Parts/a", "a");
        yield* write(root, ".gitignore", ".DS_Store\n");
        const session = yield* pair(root);
        const rename = (folder: string, from: string, to: string) =>
          disk(() => NodeFSP.rename(NodePath.join(folder, from), NodePath.join(folder, to))).pipe(
            Effect.andThen(session.settle),
            Effect.andThen(session.settle),
          );
        yield* rename(root, "Parts", "parts");
        assert.deepEqual(yield* names(session.copy.root), [".git", ".gitignore", "parts"]);
        // Nothing syncs this file, yet the folder has to take the new spelling around it.
        yield* write(root, "parts/.DS_Store", "junk");
        yield* rename(session.copy.root, "parts", "PARTS");
        assert.deepEqual(yield* names(root), [".git", ".gitignore", "PARTS"]);
        assert.equal(yield* read(root, "PARTS/a"), "a");
        // A folder emptied by a move doesn't stay behind on the other machine.
        yield* disk(() => NodeFSP.mkdir(NodePath.join(session.copy.root, "moved")));
        yield* rename(session.copy.root, "PARTS/a", "moved/a");
        yield* disk(() =>
          NodeFSP.rm(NodePath.join(session.copy.root, "PARTS"), { recursive: true }),
        );
        yield* session.settle;
        assert.deepEqual(yield* names(root), [".git", ".gitignore", "PARTS", "moved"]);
        yield* disk(() => NodeFSP.rm(NodePath.join(root, "PARTS/.DS_Store")));
        yield* write(root, "PARTS/b", "b");
        yield* session.settle;
        yield* disk(() => NodeFSP.rm(NodePath.join(root, "PARTS/b")));
        yield* session.settle;
        assert.deepEqual(yield* names(session.copy.root), [".git", ".gitignore", "moved"]);
      }),
    ),
  ),
);

it.live("never exposes or moves ignored files to follow an agent's spelling of a folder", () =>
  live(
    fixture((root) =>
      Effect.gen(function* () {
        for (const folder of ["config", "Logs"])
          yield* disk(() => NodeFSP.mkdir(NodePath.join(root, folder)));
        yield* write(root, ".gitignore", "config/*.env\n*.log\n");
        yield* write(root, "config/example", "example");
        yield* write(root, "config/secrets.env", "secret");
        yield* write(root, "Logs/today.log", "log");
        const session = yield* pair(root);
        const settle = session.settle.pipe(Effect.andThen(session.settle));
        // A new folder of the agent's own isn't a rename of the user's.
        yield* disk(() => NodeFSP.mkdir(NodePath.join(session.copy.root, "logs")));
        yield* write(session.copy.root, "logs/new", "new");
        yield* settle;
        assert.include(yield* names(root), "Logs");
        // A rename whose new spelling the ignore rules may not cover.
        yield* disk(() =>
          NodeFSP.rename(
            NodePath.join(session.copy.root, "config"),
            NodePath.join(session.copy.root, "Config"),
          ),
        );
        yield* settle;
        yield* session.project.beforeTurn;
        yield* session.toHost.settled;
        assert.isFalse(
          yield* disk(() =>
            NodeFSP.access(NodePath.join(session.copy.root, "Config/secrets.env")).then(
              () => true,
              () => false,
            ),
          ),
        );
        assert.equal(yield* read(root, "config/secrets.env"), "secret");
      }),
    ),
  ),
);
