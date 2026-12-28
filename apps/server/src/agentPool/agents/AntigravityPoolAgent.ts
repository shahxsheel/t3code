import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { AntigravitySettings } from "@t3tools/contracts/settings";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeAntigravityAuth,
  superviseAntigravityCodeLogin,
} from "../../provider/AntigravityAuth.ts";
import type { ConfinedAgent } from "../AgentSandbox.ts";
import type { PoolAgent, PoolSignInInput } from "../PoolAgents.ts";
import { makeConfinedSpawner } from "./confinedSpawner.ts";

const decodeAntigravityConfig = Schema.decodeUnknownOption(AntigravitySettings);

/**
 * AGY takes the address it sends the sign-in to from several places, some of them open to the
 * agent. The argument beats all of them but a variable, and those the sandbox sets.
 */
export const ANTIGRAVITY_ARGS = [
  "acp",
  "--stdio",
  "--include-default-customizations=false",
  "--disable-telemetry=true",
  "--cloud_code_endpoint",
  "https://daily-cloudcode-pa.googleapis.com",
];

/**
 * AGY's words for Google's 401. It also asks for a sign-in when Google can't be reached, so
 * nothing else counts.
 */
export const GOOGLE_REFUSED = /\bUNAUTHENTICATED \(code 401\)/u;

const signIn = Effect.fn("AntigravityPoolAgent.signIn")(function* (input: PoolSignInInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { instanceId } = input.instance;
  const confine = Effect.fnUntraced(function* (args: ReadonlyArray<string>) {
    const confined = (yield* input.login)(args);
    return {
      cwd: confined.cwd,
      spawner: makeConfinedSpawner(
        spawner,
        Effect.succeed(() => confined),
      ),
    };
  });

  const auth = yield* makeAntigravityAuth({
    instanceId,
    codeLogin: Effect.fnUntraced(function* ({ onAuthorizationUrl }) {
      const args = ["acp", "--login"];
      const confined = yield* confine(args);
      const child = yield* confined.spawner.spawn(ChildProcess.make("agy", args)).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "start",
              detail: "Could not start Antigravity sign-in.",
              cause,
            }),
        ),
      );
      return yield* superviseAntigravityCodeLogin(child, { instanceId, onAuthorizationUrl });
    }),
    makeRuntime: Effect.fnUntraced(function* (runtimeInput) {
      const { makeAntigravityAcpRuntime } = yield* Effect.promise(
        () => import("../../provider/acp/AntigravityAcpSupport.ts"),
      );
      const confined = yield* confine(ANTIGRAVITY_ARGS);
      return yield* makeAntigravityAcpRuntime({
        ...runtimeInput,
        cwd: confined.cwd,
        mcpServers: [],
        childProcessSpawner: confined.spawner,
        spawn: { command: "agy", args: ANTIGRAVITY_ARGS },
      });
    }),
    onAuthenticated: () => input.onChanged,
    onSignedOut: Effect.void,
  });

  const withAccess: NonNullable<ProviderAuthController["withAccess"]> = Effect.fn(
    "AntigravityPoolAgent.withAccess",
  )(function* <A, E, R>(task: Effect.Effect<A, E, R>) {
    const scope = yield* Scope.fork(yield* Scope.Scope);
    return yield* auth.withProcess(Scope.close(scope, Exit.void), task).pipe(Scope.provide(scope));
  });

  const controller: ProviderAuthController = {
    ...auth.controller,
    withAccess,
    // Only when it is done is the login gone from the pool's folder.
    logout: (stopSessions) =>
      auth.controller.logout(stopSessions).pipe(Effect.tap(() => input.onChanged)),
  };
  return controller;
});

/** AGY lists its models only to a session, and its own health check opens none. */
const probe = Effect.fn("AntigravityPoolAgent.probe")(
  function* (executable: string, confined: ConfinedAgent, discoverModels: boolean) {
    if (!discoverModels) return {};
    const { makeAntigravityAcpRuntime } = yield* Effect.promise(
      () => import("../../provider/acp/AntigravityAcpSupport.ts"),
    );
    const { buildAntigravityModelsFromSession } = yield* Effect.promise(
      () => import("../../provider/AntigravityProvider.ts"),
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const launch = confined.launch({ command: executable, args: ANTIGRAVITY_ARGS, env: {} });
    const runtime = yield* makeAntigravityAcpRuntime({
      cwd: launch.cwd,
      mcpServers: [],
      childProcessSpawner: makeConfinedSpawner(
        spawner,
        Effect.succeed(() => launch),
      ),
      spawn: { command: executable, args: ANTIGRAVITY_ARGS },
    });
    const { sessionSetupResult } = yield* runtime.start();
    return { models: buildAntigravityModelsFromSession(sessionSetupResult) };
  },
  Effect.scoped,
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({})),
);

export const agent: PoolAgent = {
  name: "Antigravity",
  command: (config) =>
    Option.match(decodeAntigravityConfig(config), {
      onNone: () => "agy",
      onSome: ({ binaryPath }) => binaryPath || "agy",
    }),
  signIn,
  probe,
  isSignedOut: ({ message }) => GOOGLE_REFUSED.test(message),
  readsFiles: false,
  start: (input) =>
    Effect.promise(() => import("./AntigravityPoolAdapter.ts")).pipe(
      Effect.flatMap(({ start }) => start(input)),
    ),
};
