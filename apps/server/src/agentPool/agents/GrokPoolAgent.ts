import { type ProviderAuthMethod, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { CursorSettings } from "@t3tools/provider-cursor/settings";
import { loadCursorSdk } from "@t3tools/provider-cursor/server/sdk";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import type { PoolAccount, PoolAgent, PoolSignInInput } from "../PoolAgents.ts";

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "browser",
    name: "Grok Build account",
    description: "Sign in once more in the browser, for the pool only.",
    type: "agent",
  },
  {
    id: "api-key",
    name: "Paste an API key",
    description: "A key made in your Grok Build account.",
    type: "credentials",
  },
];

/**
 * Grok Build signs in through its SDK, which opens no project, and hands over one API key. That
 * key is the pool's sign-in.
 */
const signIn = Effect.fn("GrokPoolAgent.signIn")(function* (input: PoolSignInInput) {
  const { instanceId } = input.instance;
  const failure = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "start",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const save = Effect.fnUntraced(function* (text: string) {
    const key = text.trim();
    if (!/^[\x21-\x7e]{16,4096}$/u.test(key)) {
      return yield* failure("That is not a Grok Build API key.");
    }
    yield* input.saveToken(Redacted.make(key));
  });

  const pasteKey = Effect.fnUntraced(function* (context: ProviderAuthFlow.ProviderAuthFlowContext) {
    const pasted = yield* Queue.unbounded<string>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: context.flowId,
        fields: [{ name: "key", label: "API key", secret: true }],
      },
      (response) =>
        response.type === "credentials"
          ? Queue.offer(pasted, response.values.key ?? "").pipe(Effect.asVoid)
          : Effect.void,
    );
    yield* save(yield* Queue.take(pasted));
  });

  const browser = Effect.fnUntraced(function* (context: ProviderAuthFlow.ProviderAuthFlowContext) {
    const { Cursor, InMemoryCredentialStore } = yield* Effect.try({
      try: loadCursorSdk,
      catch: (cause) => failure("Could not load Grok Build's sign-in.", cause),
    });
    const store = new InMemoryCredentialStore();
    const urls = yield* Queue.unbounded<string>();
    yield* Queue.take(urls).pipe(
      Effect.flatMap((url) =>
        context.setInteraction({
          type: "browser",
          id: context.flowId,
          url,
          requiresConsent: false,
          acceptsCallback: false,
        }),
      ),
      Effect.forkScoped,
    );
    yield* Effect.tryPromise({
      try: (signal) =>
        Cursor.auth.login({
          openBrowser: false,
          store,
          signal,
          apiKeyName: "T3 Code agent pool",
          onLoginUrl: (url) => Queue.offerUnsafe(urls, url),
        }),
      catch: (cause) => failure("Grok Build did not finish signing in. Start again.", cause),
    });
    const saved = yield* Effect.tryPromise({
      try: () => store.load(),
      catch: (cause) => failure("Grok Build did not finish signing in. Start again.", cause),
    });
    yield* save(saved?.apiKey ?? "");
  }, Effect.scoped);

  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "t3", key: `agent-pool:${instanceId}` },
    methods: Effect.succeed(METHODS),
    defaultMethodId: "browser",
    authenticate: (methodId, context) =>
      methodId === "api-key" ? pasteKey(context) : browser(context),
    logout: input.saveToken(null).pipe(Effect.as("Signed out of Grok Build for the pool.")),
  });
});

const decodeCursorConfig = Schema.decodeUnknownOption(CursorSettings);
const defaults = Schema.decodeSync(CursorSettings)({});

/**
 * The catalog of the pool's account: this machine's own instance lists no models while its user
 * isn't signed in to it. T3 asks for it over HTTPS, so no agent starts.
 */
const probe = Effect.fn("GrokPoolAgent.probe")(
  function* (
    _executable: string,
    _confined: unknown,
    discoverModels: boolean,
    account: PoolAccount,
  ) {
    if (!discoverModels || Option.isNone(account.token)) return {};
    const { checkCursorProviderStatus } = yield* Effect.promise(
      () => import("@t3tools/provider-cursor/server/status"),
    );
    const { layer } = yield* Effect.promise(
      () => import("@t3tools/provider-cursor/server/CursorSdkCatalog"),
    );
    const config = Option.getOrElse(decodeCursorConfig(account.instance.config), () => defaults);
    const found = yield* checkCursorProviderStatus(
      { ...config, enabled: true },
      { CURSOR_API_KEY: Redacted.value(account.token.value) },
    ).pipe(Effect.provide(layer));
    // A check that failed lists only custom models, which mustn't replace the last catalog.
    return found.status === "ready" ? { models: found.models } : {};
  },
  // Nothing else is announced to the pool while this runs.
  Effect.timeout("10 seconds"),
  Effect.orElseSucceed(() => ({})),
);

export const agent: PoolAgent = {
  name: "Grok Build",
  // This server's Node: the agent is T3's own worker.
  command: () => process.execPath,
  signIn,
  probe,
  isSignedOut: ({ message }) => /api key|unauthenticated|authenticat/iu.test(message),
  // Opening its thread exchanges the key, so an expired one fails there, before any turn.
  refusedSignIn: (error) => {
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      if (cause.name === "AuthenticationError") return true;
    }
    return false;
  },
  // Its own list and search tools start ripgrep, which the sandbox refuses.
  readsFiles: false,
  start: (input) =>
    Effect.promise(() => import("./GrokPoolAdapter.ts")).pipe(
      Effect.flatMap(({ start }) => start(input)),
    ),
};
