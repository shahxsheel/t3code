import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

import type { AgentProcess, ConfinedProcess } from "../AgentSandbox.ts";

const refused = (cause: unknown) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "ChildProcess",
    method: "spawn",
    description: "A pooled agent can only start its own program, in its sandbox.",
    cause,
  });

/**
 * For an agent whose code starts processes through Effect. In place of the server's own spawner,
 * nothing it starts can get around the sandbox, whether the adapter knows about the pool or not.
 */
export const makeConfinedSpawner = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  launcher: Effect.Effect<
    (process: AgentProcess) => ConfinedProcess,
    ProviderSetupError,
    Scope.Scope
  >,
) =>
  ChildProcessSpawner.make(
    Effect.fnUntraced(function* (command) {
      if (command._tag !== "StandardCommand") return yield* refused(command._tag);
      const launch = yield* launcher.pipe(Effect.mapError(refused));
      const confined = yield* Effect.try({
        try: () =>
          launch({
            command: command.command,
            args: command.args.map((arg) => (Redacted.isRedacted(arg) ? Redacted.value(arg) : arg)),
            env: {},
          }),
        catch: refused,
      });
      const { stdin, stdout, stderr, forceKillAfter, killSignal } = command.options;
      return yield* spawner.spawn(
        ChildProcess.make(confined.command, confined.args, {
          cwd: confined.cwd,
          env: confined.env,
          extendEnv: false,
          ...(stdin === undefined ? {} : { stdin }),
          ...(stdout === undefined ? {} : { stdout }),
          ...(stderr === undefined ? {} : { stderr }),
          ...(killSignal === undefined ? {} : { killSignal }),
          ...(forceKillAfter === undefined ? {} : { forceKillAfter }),
        }),
      );
    }),
  );
