import { type ProviderAuthMethod, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { claudeSignInUrl } from "../../provider/ClaudeAuth.ts";
import type { PoolAgent, PoolSignInInput } from "../PoolAgents.ts";

export const decodeClaudeConfig = Schema.decodeUnknownOption(ClaudeSettings);

const METHODS: ReadonlyArray<ProviderAuthMethod> = [
  {
    id: "setup-token",
    name: "Claude subscription",
    description: "Sign in once more on claude.ai, for the pool only.",
    type: "agent",
  },
  {
    id: "token",
    name: "Paste a token",
    description: "Run `claude setup-token` on any computer and paste what it prints.",
    type: "credentials",
  },
];

const TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]{80,}/u;
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu;
/** Enough for the network's own settings. The user's Claude variables stay out of the pool's login. */
const PASSED_VARIABLES =
  /^(?:PATH|LANG|(?:HTTPS?|ALL|NO)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/i;

/**
 * macOS keychain logins can't be read in the sandbox, so the pool has Claude's long-lived token.
 * `claude setup-token` runs outside the sandbox: in an empty folder, never the pool's, where an
 * agent could have left settings that start a program.
 */
const signIn = Effect.fn("ClaudePoolAgent.signIn")(function* (input: PoolSignInInput) {
  const pty = yield* PtyAdapter.PtyAdapter;
  const fileSystem = yield* FileSystem.FileSystem;
  const hostEnvironment = yield* HostProcess.Environment;
  const { instanceId } = input.instance;
  const failure = (detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "start",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const save = Effect.fnUntraced(function* (text: string) {
    const token = TOKEN.exec(text)?.[0];
    if (token === undefined) {
      return yield* failure("That is not a token from `claude setup-token`.");
    }
    yield* input.saveToken(Redacted.make(token));
  });

  const pasteToken = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const pasted = yield* Queue.unbounded<string>();
    yield* context.setInteraction(
      {
        type: "credentials",
        id: context.flowId,
        fields: [{ name: "token", label: "Token", secret: true }],
      },
      (response) =>
        response.type === "credentials"
          ? Queue.offer(pasted, response.values.token ?? "").pipe(Effect.asVoid)
          : Effect.void,
    );
    yield* save(yield* Queue.take(pasted));
  });

  const setupToken = Effect.fnUntraced(function* (
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const executable = yield* input.executable;
    const folder = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-pool-claude-login-" })
      .pipe(Effect.mapError((cause) => failure("Could not prepare Claude's sign-in.", cause)));
    const events = yield* Queue.unbounded<{ readonly text: string } | { readonly exited: true }>();
    const terminal = yield* Effect.acquireRelease(
      pty.spawn({
        shell: executable,
        args: ["setup-token"],
        cwd: folder,
        // Wide enough that neither the link nor the token is ever wrapped.
        cols: 2_000,
        rows: 50,
        env: {
          ...Object.fromEntries(
            Object.entries(hostEnvironment).filter(([name]) => PASSED_VARIABLES.test(name)),
          ),
          HOME: folder,
          CLAUDE_CONFIG_DIR: folder,
          TERM: "xterm-256color",
          // Claude reads this as "no browser" and prints its link instead.
          BROWSER: "true",
        },
      }),
      (process) => Effect.sync(() => process.kill("SIGKILL")),
    ).pipe(Effect.mapError((cause) => failure("Could not start `claude setup-token`.", cause)));
    terminal.onData((text) => Queue.offerUnsafe(events, { text }));
    terminal.onExit(() => Queue.offerUnsafe(events, { exited: true }));

    let output = "";
    let asked = false;
    const token = yield* Stream.fromQueue(events).pipe(
      Stream.takeUntil((event) => "exited" in event),
      Stream.mapEffect(
        Effect.fnUntraced(function* (event) {
          if ("exited" in event) return TOKEN.exec(output)?.[0];
          output = (output + event.text.replace(ANSI_ESCAPE, "")).slice(-64 * 1024);
          const url = asked
            ? undefined
            : output
                .split(/\s+/u)
                .slice(0, -1)
                .map((word) => (word.includes("/oauth/") ? claudeSignInUrl(word) : undefined))
                .find((found) => found !== undefined);
          if (url !== undefined) {
            asked = true;
            yield* context.setInteraction(
              {
                type: "browser",
                id: context.flowId,
                url,
                requiresConsent: false,
                acceptsCallback: true,
                callbackKind: "code",
              },
              undefined,
              Effect.fnUntraced(function* (pasted: string) {
                const code = pasted.trim();
                if (code.length === 0 || code.length > 4_096 || /[\s\u0000-\u001f]/u.test(code)) {
                  return yield* failure("Paste the code that claude.ai shows, then try again.");
                }
                output = "";
                terminal.write(code);
                terminal.write("\r");
                yield* context.verifying;
              }),
            );
          }
          // Only once something follows it: a chunk can end in the middle of the token.
          return /sk-ant-oat01-[A-Za-z0-9_-]{80,}[^A-Za-z0-9_-]/u.test(output)
            ? TOKEN.exec(output)?.[0]
            : undefined;
        }),
      ),
      Stream.filter((found) => found !== undefined),
      Stream.runHead,
    );
    output = "";
    if (Option.isNone(token)) {
      return yield* failure("Claude Code did not finish signing in. Start again.");
    }
    yield* save(token.value);
  });

  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "t3", key: `agent-pool:${instanceId}` },
    methods: Effect.succeed(METHODS),
    defaultMethodId: "setup-token",
    authenticate: (methodId, context) =>
      methodId === "token" ? pasteToken(context) : setupToken(context),
    logout: input.saveToken(null).pipe(Effect.as("Signed out of Claude for the pool.")),
  });
});

export const agent: PoolAgent = {
  name: "Claude Code",
  command: (config) =>
    Option.match(decodeClaudeConfig(config), {
      onNone: () => "claude",
      onSome: ({ binaryPath }) => binaryPath || "claude",
    }),
  signIn,
  isSignedOut: ({ message }) => message.startsWith("Claude could not authenticate."),
  readsFiles: true,
  start: (input) =>
    Effect.promise(() => import("./ClaudePoolAdapter.ts")).pipe(
      Effect.flatMap(({ start }) => start(input)),
    ),
};
