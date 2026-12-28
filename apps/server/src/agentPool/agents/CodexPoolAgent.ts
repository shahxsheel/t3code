import { CodexSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeCodexCliAuth } from "../../provider/CodexCliAuth.ts";
import type { PoolAgent, PoolSignInInput } from "../PoolAgents.ts";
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

export const agent: PoolAgent = {
  name: "Codex",
  command: (config) =>
    Option.match(decodeCodexConfig(config), {
      onNone: () => "codex",
      onSome: ({ binaryPath }) => binaryPath || "codex",
    }),
  signIn,
  isSignedOut: ({ code, message }) => code === "unauthorized" || SIGNED_OUT.test(message),
  readsFiles: false,
  start: (input) =>
    Effect.promise(() => import("./CodexPoolAdapter.ts")).pipe(
      Effect.flatMap(({ start }) => start(input)),
    ),
};
