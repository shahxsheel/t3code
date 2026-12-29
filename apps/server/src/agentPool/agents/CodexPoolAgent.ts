import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { codexRateLimitsToLimits } from "../../provider/codexUsageLimits.ts";
import { makeCodexCliAuth } from "../../provider/CodexCliAuth.ts";
import { AgentSandboxUnavailableError, type ConfinedAgent } from "../AgentSandbox.ts";
import type { PoolAgent, PoolSignInInput } from "../PoolAgents.ts";
import { patchCheckTool } from "./codexPatchHook.ts";
import { makeConfinedSpawner } from "./confinedSpawner.ts";

export const decodeCodexConfig = Schema.decodeUnknownOption(CodexSettings);

/** Codex's words when OpenAI refuses the saved login, and the status when it says no more. */
const SIGNED_OUT = /access token could not be refreshed|log out and sign in again|\b401\b/iu;

const signIn = Effect.fn("CodexPoolAgent.signIn")(function* (input: PoolSignInInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* makeCodexCliAuth({
    instanceId: input.instance.instanceId,
    credentialKey: `agent-pool:${input.instance.instanceId}`,
    deviceCodeOnly: true,
    launch: { binaryPath: "codex" },
    onChanged: input.onChanged,
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      makeConfinedSpawner(
        spawner,
        Effect.map(
          input.login,
          (launch) =>
            ({ args }) =>
              launch(args),
        ),
      ),
    ),
  );
});

const probe = Effect.fn("CodexPoolAgent.probe")(
  function* (executable: string, confined: ConfinedAgent, discoverModels: boolean) {
    const {
      applyPreferredCodexDefaultModel,
      readCodexRateLimits,
      requestCodexChatGptModels,
      withCodexAppServerClient,
    } = yield* Effect.promise(() => import("../../provider/CodexProvider.ts"));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const launch = yield* Effect.try({
      try: () => confined.launch({ command: executable, args: ["app-server"], env: {} }),
      catch: (cause) =>
        new AgentSandboxUnavailableError({
          driver: ProviderDriverKind.make("codex"),
          reason: "failed",
          cause,
        }),
    });
    const confinedSpawner = makeConfinedSpawner(
      spawner,
      Effect.succeed(() => ({
        ...launch,
        env: { ...launch.env, CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "T3 Code" },
      })),
    );
    const codexHome = launch.env.CODEX_HOME;
    if (codexHome === undefined) return {};
    const spawnedAtMs = yield* Clock.currentTimeMillis;
    const { client } = yield* withCodexAppServerClient({
      binaryPath: executable,
      cwd: launch.cwd,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, confinedSpawner));
    const deadlineMs = spawnedAtMs + 9_500;
    const [models, rates] = yield* Effect.all(
      [
        discoverModels
          ? requestCodexChatGptModels({ client, codexHome, spawnedAtMs, deadlineMs }).pipe(
              Effect.option,
            )
          : Effect.succeedNone,
        readCodexRateLimits(client, deadlineMs),
      ],
      { concurrency: "unbounded" },
    );
    const catalog = Option.getOrUndefined(models);
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return {
      ...(catalog === undefined ? {} : { models: applyPreferredCodexDefaultModel(catalog) }),
      ...("snapshot" in rates
        ? {
            usageLimits: codexRateLimitsToLimits({
              snapshot: rates.snapshot,
              rateLimitsByLimitId: rates.rateLimitsByLimitId,
              checkedAt,
            }),
          }
        : {}),
    };
  },
  Effect.scoped,
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({})),
);

export const agent: PoolAgent = {
  name: "Codex",
  command: (config) =>
    Option.match(decodeCodexConfig(config), {
      onNone: () => "codex",
      onSome: ({ binaryPath }) => binaryPath || "codex",
    }),
  signIn,
  probe,
  isSignedOut: ({ code, message }) => code === "unauthorized" || SIGNED_OUT.test(message),
  readsFiles: false,
  tools: (writable) => [patchCheckTool(writable)],
  start: (input) =>
    Effect.promise(() => import("./CodexPoolAdapter.ts")).pipe(
      Effect.flatMap(({ start }) => start(input)),
    ),
};
