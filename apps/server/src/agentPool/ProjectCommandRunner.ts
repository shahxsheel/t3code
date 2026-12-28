import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import {
  MAX_POOL_COMMAND_OUTPUT_CHARS,
  PoolCommandError,
  type PoolCommandEvent,
} from "@t3tools/contracts/agentPoolWire";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { readUserLoginShell } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeCommandProcesses } from "./CommandProcesses.ts";

/** Runs on the project's machine, with the thread's own environment, as a local agent's would. */
export class ProjectCommandRunner extends Context.Service<
  ProjectCommandRunner,
  {
    /**
     * Interrupting the stream ends everything the command started before it completes, so nothing
     * keeps changing files after a stop. So does the command's own exit: a server stays up only as
     * long as its command does. There is no time or output limit, and output waits for the reader.
     */
    readonly run: (input: {
      readonly threadId: ThreadId;
      readonly projectRoot: string;
      readonly command: string;
      readonly cwd: PoolRelativePath | null;
      /** Asked before anything starts. */
      readonly approve: Effect.Effect<boolean>;
    }) => Stream.Stream<PoolCommandEvent, PoolCommandError>;
  }
>()("t3/agentPool/ProjectCommandRunner") {}

const isRelativePath = Schema.is(PoolRelativePath);
const OUTPUT_GRACE = "1 second";
const killOptions = { killSignal: "SIGTERM", forceKillAfter: "1 second" } as const;

function* outputEvents(stream: "stdout" | "stderr", text: string) {
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(offset + MAX_POOL_COMMAND_OUTPUT_CHARS, text.length);
    if (splitsSurrogatePair(text, end)) end--;
    yield { type: "output", stream, text: text.slice(offset, end) } as const;
    offset = end;
  }
}

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const resolveCwd = Effect.fn("ProjectCommandRunner.resolveCwd")(
    function* (projectRoot: string, cwd: PoolRelativePath | null) {
      if (!path.isAbsolute(projectRoot) || (cwd !== null && !isRelativePath(cwd))) {
        return yield* new PoolCommandError({ reason: "cwd_missing" });
      }
      const root = yield* fileSystem.realPath(projectRoot);
      const resolved = cwd === null ? root : yield* fileSystem.realPath(path.join(root, cwd));
      const relative = path.relative(root, resolved);
      const info = yield* fileSystem.stat(resolved);
      if (
        info.type !== "Directory" ||
        (relative !== "" && (path.isAbsolute(relative) || !isRelativePath(relative)))
      ) {
        return yield* new PoolCommandError({ reason: "cwd_missing" });
      }
      return resolved;
    },
    // oxlint-disable-next-line t3code/require-error-cause -- The pool error wire schema carries only a reason.
    Effect.mapError(() => new PoolCommandError({ reason: "cwd_missing" })),
  );

  const runCommand = Effect.fn("ProjectCommandRunner.run")(function* (
    input: Parameters<ProjectCommandRunner["Service"]["run"]>[0],
  ) {
    if (!(yield* input.approve)) return yield* new PoolCommandError({ reason: "declined" });
    const cwd = yield* resolveCwd(input.projectRoot, input.cwd);
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") {
      return yield* new PoolCommandError({ reason: "start_failed" });
    }

    const host = yield* HostProcess.Environment;
    const [thread, serverSettings] = yield* Effect.all([
      projection.getThread(input.threadId),
      settings.getSettings,
    ]).pipe(
      // oxlint-disable-next-line t3code/require-error-cause -- Local failures can contain paths and environment details.
      Effect.mapError(() => new PoolCommandError({ reason: "start_failed" })),
    );
    const instance = deriveProviderInstanceConfigMap(serverSettings)[thread.providerInstanceId];
    const environment = yield* mergeProviderInstanceEnvironment(instance?.environment, host);
    const shell = environment.SHELL?.trim() || readUserLoginShell() || "/bin/sh";
    const processes = yield* makeCommandProcesses(spawner);
    const child = yield* spawner
      .spawn(
        ChildProcess.make(shell, ["-c", input.command], {
          ...killOptions,
          cwd,
          detached: true,
          env: { ...environment, [AGENT_THREAD_ENV]: input.threadId, ...processes.env },
          extendEnv: false,
          stdin: "ignore",
        }),
      )
      .pipe(
        // oxlint-disable-next-line t3code/require-error-cause -- A spawn failure can contain the command and its arguments.
        Effect.mapError(() => new PoolCommandError({ reason: "start_failed" })),
      );

    const stop = yield* Effect.cached(
      processes.stop(Effect.ignore(child.kill(killOptions))).pipe(Effect.uninterruptible),
    );
    yield* Effect.addFinalizer(() => stop);
    yield* Effect.forkScoped(processes.follow(child.pid));
    const exited = yield* child.exitStatus.pipe(
      Effect.tap(() => stop),
      Effect.forkScoped,
    );
    const outputEnded = Fiber.await(exited).pipe(
      Effect.andThen(Effect.sleep(OUTPUT_GRACE)),
      Effect.andThen(Cause.done()),
    );
    const output = Stream.merge(
      child.stdout.pipe(
        Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
        Stream.flatMap((text) => Stream.fromIterable(outputEvents("stdout", text))),
      ),
      child.stderr.pipe(
        Stream.pipeThroughChannel(Channel.decodeText("utf-8", { ignoreBOM: true })),
        Stream.flatMap((text) => Stream.fromIterable(outputEvents("stderr", text))),
      ),
    );
    // Something that couldn't be stopped can still hold a pipe open. Only waiting for more output is
    // cut short, so a slow reader gets all there is.
    return Stream.transformPull(output, (pull) =>
      Effect.succeed(Effect.raceFirst(pull, outputEnded)),
    ).pipe(
      Stream.concat(
        Stream.fromEffect(
          Fiber.join(exited).pipe(
            Effect.map((status): PoolCommandEvent => ({
              type: "exited",
              exitCode: status._tag === "Exited" ? status.code : null,
            })),
          ),
        ),
      ),
      Stream.mapError(() => new PoolCommandError({ reason: "start_failed" })),
    );
  });

  return ProjectCommandRunner.of({ run: (input) => Stream.unwrap(runCommand(input)) });
});

export const layer = Layer.effect(ProjectCommandRunner, make);
