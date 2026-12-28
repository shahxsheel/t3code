import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import { MAX_POOL_COMMAND_OUTPUT_CHARS } from "@t3tools/contracts/agentPoolWire";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectCommandRunner from "./ProjectCommandRunner.ts";

const threadId = ThreadId.make("project-command");
const instanceId = ProviderInstanceId.make("project-command-fixture");
const layer = ProjectCommandRunner.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(SqlitePersistence.layerMemory),
      ),
      ServerSettings.layerTest({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            environment: [
              { name: "POOL_FIXTURE", value: "local thread environment", sensitive: false },
            ],
          },
        },
      }),
    ),
  ),
);

const seedThread = Effect.fnUntraced(function* () {
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const thread = makeThread(threadId, yield* DateTime.now, {
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "fixture" },
  });
  yield* projection.apply(threadCreatedEvent("event:project-command:created", thread));
});

describe("ProjectCommandRunner", () => {
  it.live("requires approval and rejects a working directory symlink outside the project", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const runner = yield* ProjectCommandRunner.ProjectCommandRunner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const outside = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink(outside, path.join(root, "outside"));
      const base = { threadId, projectRoot: root, command: ": > marker" };
      const declined = yield* runner
        .run({ ...base, cwd: null, approve: Effect.succeed(false) })
        .pipe(Stream.runDrain, Effect.flip);
      expect(declined.reason).toBe("declined");
      const missing = yield* runner
        .run({
          ...base,
          cwd: PoolRelativePath.make("outside"),
          approve: Effect.succeed(true),
        })
        .pipe(Stream.runDrain, Effect.flip);
      expect(missing.reason).toBe("cwd_missing");
      expect(yield* fs.exists(path.join(root, "marker"))).toBe(false);
      expect(yield* fs.exists(path.join(outside, "marker"))).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.live("streams UTF-8 in bounded events and emits the exit result last", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const runner = yield* ProjectCommandRunner.ProjectCommandRunner;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const projectFolder = path.join(root, "inner");
      yield* fs.makeDirectory(projectFolder);
      yield* fs.symlink(projectFolder, path.join(root, "inside"));
      yield* seedThread();
      const acknowledged = yield* Ref.make(false);
      const command = [
        "mkfifo gate",
        'printf "%s\\n%s\\n%s\\n\\360\\237" "$PWD" "$POOL_FIXTURE" "$T3CODE_THREAD_ID"',
        "IFS= read -r ack < gate",
        "printf 'stderr' >&2",
        "printf '\\233\\260'",
        "awk 'BEGIN { for (i = 0; i < 75000; i++) printf \"x\" }'",
        "exit 19",
      ].join("\n");
      const events = yield* runner
        .run({
          threadId,
          projectRoot: root,
          cwd: PoolRelativePath.make("inside"),
          command,
          approve: Effect.succeed(true),
        })
        .pipe(
          Stream.tap((event) =>
            event.type === "output" && event.stream === "stdout"
              ? Ref.getAndSet(acknowledged, true).pipe(
                  Effect.flatMap((alreadySent) =>
                    alreadySent
                      ? Effect.void
                      : fs.writeFileString(path.join(projectFolder, "gate"), "continue\n"),
                  ),
                )
              : Effect.void,
          ),
          Stream.runCollect,
          Effect.provideService(HostProcess.Environment, { SHELL: "/bin/sh" }),
        );
      expect(events.at(-1)).toEqual({ type: "exited", exitCode: 19 });
      const output = events.filter((event) => event.type === "output");
      expect(output.every((event) => event.text.length <= MAX_POOL_COMMAND_OUTPUT_CHARS)).toBe(
        true,
      );
      expect(
        output
          .filter((event) => event.stream === "stdout")
          .map((event) => event.text)
          .join(""),
      ).toBe(projectFolder + "\nlocal thread environment\n" + threadId + "\n🛰" + "x".repeat(75000));
      expect(
        output
          .filter((event) => event.stream === "stderr")
          .map((event) => event.text)
          .join(""),
      ).toBe("stderr");

      const signaled = yield* runner
        .run({
          threadId,
          projectRoot: root,
          cwd: null,
          command: 'kill -TERM "$$"',
          approve: Effect.succeed(true),
        })
        .pipe(
          Stream.runCollect,
          Effect.provideService(HostProcess.Environment, { SHELL: "/bin/sh" }),
        );
      expect(signaled.at(-1)).toEqual({ type: "exited", exitCode: null });
    }).pipe(Effect.provide(layer)),
  );

  it.live("stops a descendant in its own process group that ignores SIGTERM on interruption", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) === "win32") return;
      const runner = yield* ProjectCommandRunner.ProjectCommandRunner;
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped();
      yield* seedThread();
      const started = yield* Deferred.make<number>();
      const command = [
        "set -m",
        "trap 'exit 0' TERM",
        `/bin/sh -c 'trap "" TERM; printf "%s\\n" "$$"; exec /bin/sleep 60' &`,
        "wait",
      ].join("\n");
      const fiber = yield* runner
        .run({
          threadId,
          projectRoot: root,
          command,
          cwd: null,
          approve: Effect.succeed(true),
        })
        .pipe(
          Stream.filter((event) => event.type === "output"),
          Stream.filter((event) => event.stream === "stdout"),
          Stream.map((event) => event.text),
          Stream.splitLines,
          Stream.runForEach((line) => Effect.asVoid(Deferred.succeed(started, Number(line)))),
          Effect.provideService(HostProcess.Environment, { SHELL: "/bin/sh" }),
          Effect.forkScoped,
        );
      const pid = yield* Deferred.await(started);
      expect(pid).toBeGreaterThan(1);
      yield* Fiber.interrupt(fiber);
      const ps = yield* spawner.spawn(
        ChildProcess.make("/bin/ps", ["-o", "stat=", "-p", String(pid)]),
      );
      const state = yield* Stream.mkString(Stream.decodeText(ps.stdout));
      expect(state.trim()).toMatch(/^(?:Z.*)?$/);
    }).pipe(Effect.provide(layer)),
  );
});
