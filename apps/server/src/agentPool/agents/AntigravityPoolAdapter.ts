import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { unknownRecord } from "@t3tools/provider-acp/server/clientPolicy";
import { PoolCallError } from "@t3tools/contracts/agentPoolWire";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpErrors from "effect-acp/errors";

import { canReadThreadAttachment, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import {
  type AntigravityAdapterRuntimeInput,
  makeAntigravityAdapter,
} from "../../orchestration-v2/Adapters/AntigravityAdapter.ts";
import {
  antigravityModelOptions,
  antigravitySessionMode,
  makeAntigravityAcpRuntime,
} from "../../provider/acp/AntigravityAcpSupport.ts";
import { isAntigravitySignInRequiredError } from "../../provider/antigravityAuthSupport.ts";
import type { PoolAgentStart } from "../PoolAgents.ts";
import { PROJECT_SERVER } from "../projectTools.ts";
import { ANTIGRAVITY_ARGS, GOOGLE_REFUSED } from "./AntigravityPoolAgent.ts";
import { makeConfinedSpawner } from "./confinedSpawner.ts";

const PROJECT_TOOL = new RegExp(`^Run mcp_${PROJECT_SERVER}_[a-z_]+\\??$`, "u");
const PROXIED_TOOL = /^MCP Tool /u;
const FILE_KINDS: ReadonlySet<string> = new Set(["read", "edit", "delete", "move"]);

/** A refusal ends AGY's turn, so it should not get that far. */
const FILES_NOTE = `\`read_file\`, \`write_file\` and \`edit_file\` only reach the project's folder and your artifacts, and your turn ends if you try another path. To look elsewhere on the project's computer, run a command.`;

const isTransportError = Schema.is(AcpErrors.AcpTransportError);
const isRequestError = Schema.is(AcpErrors.AcpRequestError);

type PermissionRequest = EffectAcpSchema.RequestPermissionRequest;

const answer = (
  request: PermissionRequest,
  kind: "allow_once" | "reject_once",
): EffectAcpSchema.RequestPermissionResponse => {
  const option = request.options.find((candidate) => candidate.kind === kind);
  return {
    outcome:
      option === undefined
        ? { outcome: "cancelled" }
        : { outcome: "selected", optionId: option.optionId },
  };
};

const namedPaths = (input: Record<string, unknown> | undefined) =>
  Object.entries(input ?? {}).flatMap(([key, value]) =>
    /paths?$/iu.test(key)
      ? (Array.isArray(value) ? value : [value]).filter((entry) => typeof entry === "string")
      : [],
  );

/**
 * AGY's file tools ask before each use of a file, and it asks before each MCP tool. Its own login is
 * in its home, where the sandbox has to let it read, so this is what keeps those from it. Not
 * covered: `generate_image` reads the files named in `ImagePaths` without asking.
 */
const makePermissionGuard = Effect.fn("AntigravityPoolAdapter.permissionGuard")(function* (
  input: PoolAgentStart,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const real = (root: string) => fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
  // AGY keeps its plans and long tool results with the session.
  const writable = yield* Effect.forEach(
    [input.copyRoot, path.join(input.confined.sessions, "brain")],
    real,
  );
  const readable = [...writable, yield* real(attachmentsDir)];
  const realPath = (target: string): Effect.Effect<string | null> =>
    fileSystem.realPath(target).pipe(
      Effect.catchReason("PlatformError", "NotFound", () =>
        path.dirname(target) === target
          ? Effect.succeed(null)
          : realPath(path.dirname(target)).pipe(
              Effect.map((parent) =>
                parent === null ? null : path.join(parent, path.basename(target)),
              ),
            ),
      ),
      Effect.orElseSucceed(() => null),
    );
  const isWithin = Effect.fnUntraced(function* (given: string, roots: ReadonlyArray<string>) {
    const target = yield* realPath(path.resolve(input.copyRoot, given));
    return (
      target !== null && roots.some((root) => target === root || target.startsWith(root + path.sep))
    );
  });

  return Effect.fnUntraced(function* ({ toolCall }: PermissionRequest, mode: string) {
    const title = toolCall.title?.trim() ?? "";
    const args = unknownRecord(toolCall.rawInput);
    if (typeof args?.CommandLine === "string") return "refuse";
    // T3's own servers are all loaded up front. Whatever is called this way comes from the project,
    // which can also have taken the name of one of them.
    if (PROXIED_TOOL.test(title) || typeof args?.ServerName === "string") return "refuse";
    // The project's machine asks before it runs a command, so asking here would ask twice.
    if (PROJECT_TOOL.test(title)) return "allow";
    const locations = (toolCall.locations ?? []).map((location) => location.path);
    const isFile = FILE_KINDS.has(toolCall.kind ?? "");
    if (!isFile && locations.length === 0) return "ask";
    if (locations.length === 0) return "refuse";
    const reads = toolCall.kind === "read";
    for (const given of [...locations, ...namedPaths(args)]) {
      if (!(yield* isWithin(given, reads ? readable : writable))) return "refuse";
    }
    return reads || mode === "auto" ? "allow" : "ask";
  });
});

const signedOut = () =>
  new AcpErrors.AcpRequestError({ code: -32000, errorMessage: "Authentication required" });
const NO_ANSWER =
  "Antigravity could not sign in to Google. Check the internet connection of the machine it runs on. If that works, sign in to Antigravity again in the agent pool's settings there.";
const noAnswer = (cause?: unknown) => new AcpErrors.AcpTransportError({ detail: NO_ANSWER, cause });

export const start = Effect.fn("AntigravityPoolAdapter.start")(function* (input: PoolAgentStart) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const guard = yield* makePermissionGuard(input);
  const confined = makeConfinedSpawner(spawner, Effect.succeed(input.confined.launch));

  const process = {
    childProcessSpawner: confined,
    spawn: { command: input.executable, args: ANTIGRAVITY_ARGS },
  };

  /**
   * With a login that Google refuses, and without a connection, AGY opens a session that has no
   * models. Only its answer to `/usage`, which asks no model, tells the two apart.
   */
  const whyNoModels = Effect.gen(function* () {
    const runtime = yield* makeAntigravityAcpRuntime({
      ...process,
      cwd: input.copyRoot,
      mcpServers: [],
    });
    let text = "";
    yield* runtime.handleSessionUpdate(({ update }) =>
      Effect.sync(() => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          text += update.content.text;
        }
      }),
    );
    yield* runtime.start();
    yield* runtime.prompt({ prompt: [{ type: "text", text: "/usage" }] });
    return GOOGLE_REFUSED.test(text) ? signedOut() : noAnswer();
  }).pipe(
    Effect.scoped,
    Effect.timeout("30 seconds"),
    Effect.catch((cause) => Effect.succeed(noAnswer(cause))),
  );

  const makeRuntime = Effect.fn("AntigravityPoolAdapter.makeRuntime")(function* ({
    processEnvironment: _environment,
    profileMcpLogFile: _logFile,
    ...runtimeInput
  }: AntigravityAdapterRuntimeInput) {
    const runtime = yield* makeAntigravityAcpRuntime({
      ...runtimeInput,
      clientFileReads: false,
      sessionSystemPromptAppend: [
        runtimeInput.sessionSystemPromptAppend,
        input.instructions,
        FILES_NOTE,
      ]
        .filter((text) => text !== undefined)
        .join("\n\n"),
      eagerMcpServers: [
        ...new Set(
          [...(runtimeInput.httpMcpServers ?? []), ...(runtimeInput.mcpServers ?? [])].flatMap(
            (server) => ("name" in server ? [String(server.name)] : []),
          ),
        ),
      ],
      ...process,
    });
    let mode = "default";
    let reply = "";
    return {
      ...runtime,
      handleSessionUpdate: (handler) =>
        runtime.handleSessionUpdate((notification) => {
          const { update } = notification;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            reply = update.content.text;
          }
          return handler(notification);
        }),
      // AGY reports a refused request as its reply and ends the turn as a success, without usage.
      prompt: (payload, options) =>
        Effect.suspend(() => {
          reply = "";
          return runtime.prompt(payload, options);
        }).pipe(
          Effect.map((response) =>
            response.usage == null &&
            reply.trimStart().startsWith("⚠") &&
            GOOGLE_REFUSED.test(reply)
              ? {
                  ...response,
                  stopReason: "error" as const,
                  error: { code: 401, message: reply.trim() },
                }
              : response,
          ),
        ),
      start: () =>
        runtime.start().pipe(
          // AGY also asks for a sign-in when it can't reach Google to renew a good one. Here it
          // can't open a browser for that, and words the failure in more than one way.
          Effect.mapError((cause) =>
            isAntigravitySignInRequiredError(cause) ||
            (isRequestError(cause) && cause.method === "authenticate")
              ? noAnswer(cause)
              : cause,
          ),
          Effect.tap(({ sessionSetupResult }) =>
            antigravityModelOptions(sessionSetupResult.configOptions ?? []).length === 0
              ? Effect.flatMap(whyNoModels, Effect.fail)
              : Effect.void,
          ),
        ),
      setMode: (modeId: string) =>
        Effect.suspend(() => {
          mode = modeId;
          // AGY's own Auto reads any file without asking.
          return runtime.setMode(antigravitySessionMode(modeId, undefined));
        }),
      // T3 would read outside the sandbox.
      handleReadTextFile: () => Effect.void,
      handleRequestPermission: (handler) =>
        runtime.handleRequestPermission((request, context) =>
          guard(request, mode).pipe(
            Effect.flatMap((verdict) =>
              verdict === "ask"
                ? handler(request, context)
                : Effect.succeed(
                    answer(request, verdict === "allow" ? "allow_once" : "reject_once"),
                  ),
            ),
          ),
        ),
    } satisfies typeof runtime;
  });

  const host = yield* ProviderHost.ProviderHost;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const adapter = yield* makeAntigravityAdapter({
    instanceId: input.instance.instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime,
    // The pool holds the sign-in for the whole session.
    withProcess: (_stop, task) => task,
    models: input.models,
    defaultModel: input.models.pipe(
      Effect.map(
        (models) =>
          models.find(({ aliases }) => aliases?.includes(ANTIGRAVITY_DEFAULT_MODEL))?.slug,
      ),
    ),
    continuationRequests: { offer: input.onContinuation },
  }).pipe(
    // This session's own attachments, not the ones of this machine's threads.
    Effect.provideService(ProviderHost.ProviderHost, {
      ...host,
      paths: { ...host.paths, attachmentsDir },
      resolveAttachmentPath: (attachment) => resolveAttachmentPath({ attachmentsDir, attachment }),
      canReadThreadAttachment: canReadThreadAttachment(
        yield* FileSystem.FileSystem,
        attachmentsDir,
      ),
    }),
  );
  return {
    ...adapter,
    // A thread shows none of an ACP error's words, but it does show a pool error's.
    openSession: (session) =>
      adapter.openSession(session).pipe(
        Effect.mapError((error) =>
          error._tag === "ProviderAdapterOpenSessionError" &&
          isTransportError(error.cause) &&
          error.cause.detail === NO_ANSWER
            ? new ProviderAdapterOpenSessionError({
                driver: error.driver,
                providerSessionId: error.providerSessionId,
                cause: new PoolCallError({ detail: NO_ANSWER }),
              })
            : error,
        ),
      ),
  } satisfies typeof adapter;
});
