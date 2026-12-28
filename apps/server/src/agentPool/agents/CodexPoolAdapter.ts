// oxlint-disable effecttsgo/node-builtin-import -- the file has to exist before the process that `launch` made starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { CodexSettings, type ServerSettings as Settings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import {
  makeCodexAdapter,
  openCodexAppServerClient,
} from "../../orchestration-v2/Adapters/CodexAdapter.ts";
import type { CodexAppServerClientFactoryShape } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { AgentProcess } from "../AgentSandbox.ts";
import type { PoolAgentEnv, PoolAgentStart } from "../PoolAgents.ts";
import { landsInside } from "../poolPaths.ts";
import { PROJECT_SERVER } from "../projectTools.ts";
import { decodeCodexConfig } from "./CodexPoolAgent.ts";
import { PATCH_HOOK_SETTING } from "./codexPatchHook.ts";
import { makeConfinedSpawner } from "./confinedSpawner.ts";

/** A call can wait for a person or a long command, and the tools end it themselves. */
const TOOL_TIMEOUT_SECONDS = 65 * 60;

/**
 * These beat every config file. Codex trusts a project by itself once a thread in it has full
 * access, and then takes MCP servers, hooks and the shell from its `.codex` folder, so the copy is
 * marked as untrusted. The agent can also write to its own config, which new threads read again,
 * and Codex sends its sign-in wherever that points.
 */
const pinnedArgs = (copyRoot: string) =>
  [
    `projects={${JSON.stringify(copyRoot)}={trust_level="untrusted"}}`,
    'model_provider="openai"',
    'openai_base_url="https://chatgpt.com/backend-api/codex"',
    'chatgpt_base_url="https://chatgpt.com/backend-api"',
    "features.shell_tool=false",
    "features.unified_exec=false",
    // Only for the patch check. No project is trusted, and the plugins are off.
    "features.hooks=true",
    PATCH_HOOK_SETTING,
    "features.plugins=false",
    // The user's own ChatGPT apps, such as their mail.
    "features.apps=false",
    // Pictures it makes would stay on this machine.
    "features.image_generation=false",
    "features.memories=false",
    // A granted folder would let patches into it without asking.
    "features.request_permissions_tool=false",
    "features.skill_mcp_dependency_install=false",
    "skills.bundled.enabled=false",
  ].flatMap((setting) => ["-c", setting]);

const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

const threadConfig = (config: unknown) =>
  Object.fromEntries(
    Object.entries(isRecord(config) ? config : {}).map(([key, value]) => {
      if (!key.startsWith("mcp_servers.") || !isRecord(value) || !("url" in value)) {
        return [key, value];
      }
      return [
        key,
        {
          tool_timeout_sec: TOOL_TIMEOUT_SECONDS,
          ...value,
          // The project's machine asks before it runs a command, so asking here would ask twice.
          ...(key === `mcp_servers.${PROJECT_SERVER}`
            ? {
                default_tools_approval_mode: "approve",
                // Without a shell of its own, Codex must see these from the start.
                omit_tools_from: ["deferred"],
              }
            : {}),
        },
      ];
    }),
  );

/**
 * Codex's own sandbox can't run inside T3's, which already holds every limit it would add. T3's has
 * to let Codex reach its own sign-in though, and `apply_patch` would reach it too, so every patch
 * asks first, in Full access as well. `guardPatches` answers. `codexPatchHook` checks each one too.
 */
const PATCHES_ASK = { approvalPolicy: "untrusted", approvalsReviewer: "user" } as const;

const poolParams = (method: string, params: unknown, instructions: string) => {
  if (!isRecord(params)) return params;
  switch (method) {
    case "thread/start":
    case "thread/resume":
    case "thread/fork":
      return {
        ...params,
        ...PATCHES_ASK,
        sandbox: "danger-full-access",
        developerInstructions: instructions,
        // Codex skips a hook nobody has trusted. Only the patch check and the machine's own exist.
        config: { ...threadConfig(params.config), bypass_hook_trust: true },
      };
    case "turn/start":
      return { ...params, ...PATCHES_ASK, sandboxPolicy: { type: "dangerFullAccess" } };
    default:
      return params;
  }
};

type CodexClient = Effect.Success<ReturnType<typeof openCodexAppServerClient>>;

/**
 * Refuses, without asking anyone, a patch that reads or writes outside the writable folders. Such a
 * change is also shown without its text: Codex has read the file by then, and the other machine
 * shows it. Calls `unchecked` if a patch is applied without having got past this and the hook,
 * as a later Codex might let one.
 */
const guardPatches = Effect.fnUntraced(function* (
  client: CodexClient,
  writable: ReadonlySet<string>,
  unchecked: Effect.Effect<void>,
) {
  const patches = new Map<string, Array<string>>();
  /** The calls whose patch the hook passed. */
  const passed = new Set<string>();
  /** The calls this answered yes to, which takes the hook's pass. */
  const approved = new Set<string>();
  yield* client.handleServerNotification("item/completed", ({ item }) =>
    item.type === "fileChange" && item.status === "completed" && !approved.has(item.id)
      ? unchecked
      : Effect.void,
  );
  yield* client.handleServerNotification("hook/completed", ({ run }) =>
    Effect.sync(() => {
      if (
        run.eventName === "preToolUse" &&
        run.handlerType === "mcpTool" &&
        run.source === "sessionFlags" &&
        run.status === "completed"
      ) {
        passed.add(run.id.slice(run.id.lastIndexOf(":") + 1));
      }
    }),
  );
  const touched = (change: CodexSchema.V2FileUpdateChange) =>
    change.kind.type === "update" && typeof change.kind.move_path === "string"
      ? [change.path, change.kind.move_path]
      : [change.path];
  const stays = (paths: ReadonlyArray<string> | undefined) =>
    paths !== undefined && paths.every((path) => landsInside(path, [...writable]));

  const screened = <Payload extends CodexSchema.V2ItemStartedNotification>(payload: Payload) => {
    const { item } = payload;
    if (item.type !== "fileChange") return payload;
    const paths = item.changes.flatMap(touched);
    patches.set(`${payload.threadId}/${item.id}`, paths);
    if (stays(paths)) return payload;
    return {
      ...payload,
      item: { ...item, changes: item.changes.map((change) => ({ ...change, diff: "" })) },
    };
  };
  const handleServerNotification: CodexClient["handleServerNotification"] = (method, handler) =>
    method === "item/started" || method === "item/completed"
      ? client.handleServerNotification(method, (payload) =>
          handler(screened(payload as CodexSchema.V2ItemStartedNotification) as typeof payload),
        )
      : client.handleServerNotification(method, handler);

  const handleServerRequest: CodexClient["handleServerRequest"] = (method, handler) => {
    // The older form of the question, which this session's threads don't use.
    if (method === "applyPatchApproval") {
      return client.handleServerRequest("applyPatchApproval", () =>
        Effect.succeed({ decision: "abort" }),
      );
    }
    if (method !== "item/fileChange/requestApproval") {
      return client.handleServerRequest(method, handler);
    }
    return client.handleServerRequest("item/fileChange/requestApproval", (payload) => {
      // A patch that was never shown is refused too.
      const allowed = () =>
        passed.has(payload.itemId) && stays(patches.get(`${payload.threadId}/${payload.itemId}`));
      const refused = Effect.succeed({ decision: "decline" as const });
      if (!allowed()) return refused;
      return (
        handler(payload as never) as Effect.Effect<
          CodexSchema.FileChangeRequestApprovalResponse,
          CodexErrors.CodexAppServerError
        >
      ).pipe(
        // Asked again, since a person may have taken a while. Never "for the session": Codex
        // would stop asking about those paths.
        Effect.map(({ decision }) => {
          if (decision === "cancel") return { decision };
          if ((decision !== "accept" && decision !== "acceptForSession") || !allowed()) {
            return { decision: "decline" as const };
          }
          approved.add(payload.itemId);
          return { decision: "accept" as const };
        }),
      );
    });
  };

  return { handleServerNotification, handleServerRequest };
});

/** "Always allow" holds for the session: this machine's settings aren't the other user's. */
const sessionSettings = Effect.fnUntraced(function* () {
  const own = yield* ServerSettings.ServerSettingsService;
  let approvals: Settings["codexMcpToolApprovals"] = [];
  const getSettings = own.getSettings.pipe(
    Effect.map((settings) => ({ ...settings, codexMcpToolApprovals: approvals })),
  );
  return ServerSettings.ServerSettingsService.of({
    ...own,
    getSettings,
    updateSettings: Effect.fnUntraced(function* ({ rememberCodexMcpToolApproval: approval }) {
      if (approval !== undefined) approvals = [...approvals, approval];
      return yield* getSettings;
    }),
  });
});

/** What Codex itself reads at most. */
const MAX_INSTRUCTIONS_CHARS = 32 * 1024;

/**
 * Codex leaves out the instructions of an untrusted project, so they go where it reads the user's
 * own, which the pool doesn't use. The new home is still out of the agent's reach here.
 */
const launcher = Effect.fn("CodexPoolAdapter.launcher")(function* (input: PoolAgentStart) {
  const pinned = pinnedArgs(input.copyRoot);
  const own = yield* input.readCopyFile("AGENTS.override.md");
  const instructions = Option.isSome(own) ? own : yield* input.readCopyFile("AGENTS.md");
  return (process: AgentProcess) => {
    const confined = input.confined.launch({ ...process, args: [...process.args, ...pinned] });
    if (confined.env.TMPDIR !== undefined) input.writable.add(confined.env.TMPDIR);
    if (Option.isSome(instructions) && confined.env.CODEX_HOME !== undefined) {
      NodeFS.writeFileSync(
        NodePath.join(confined.env.CODEX_HOME, "AGENTS.md"),
        instructions.value.slice(0, MAX_INSTRUCTIONS_CHARS),
      );
    }
    return confined;
  };
});

const defaults = Schema.decodeSync(CodexSettings)({});

export const start = Effect.fn("CodexPoolAdapter.start")(function* (input: PoolAgentStart) {
  const context = yield* Effect.context<PoolAgentEnv>();
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const confined = makeConfinedSpawner(spawner, launcher(input));
  const unchecked = Effect.logError("A pooled Codex applied a patch that wasn't checked").pipe(
    Effect.andThen(
      input.endSession(
        "Codex changed files without T3 Code checking them, so its session was stopped. An update of Codex on the machine with the login can cause this.",
      ),
    ),
  );
  const clientFactory: CodexAppServerClientFactoryShape = {
    open: (request) =>
      openCodexAppServerClient(request).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (client) {
            const request: typeof client.request = (method, params) =>
              client.request(
                method,
                poolParams(method, params, input.instructions) as typeof params,
              );
            const rawRequest: typeof client.raw.request = (method, params) =>
              client.raw.request(method, poolParams(method, params, input.instructions));
            return {
              ...client,
              ...(yield* guardPatches(client, input.writable, unchecked)),
              request,
              raw: { ...client.raw, request: rawRequest },
            };
          }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, confined),
        Effect.provideContext(context),
      ),
  };
  const own = Option.getOrElse(decodeCodexConfig(input.instance.config), () => defaults);
  return yield* makeCodexAdapter({
    instanceId: input.instance.instanceId,
    settings: {
      ...defaults,
      customModels: own.customModels,
      binaryPath: input.executable,
    },
    environment: { LANG: environment.LANG ?? "en_US.UTF-8" },
    clientFactory,
    answersFullAccessPatches: true,
    models: input.models,
    digest: yield* Digest.Digest,
    fileSystem: yield* FileSystem.FileSystem,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    serverConfig: yield* ServerConfig.ServerConfig,
    // This machine's usage page counts its own threads.
    sampleUsage: { record: () => Effect.void },
    onUsageLimits: input.onUsageLimits,
    continuationRequests: { offer: input.onContinuation },
  }).pipe(Effect.provideServiceEffect(ServerSettings.ServerSettingsService, sessionSettings()));
});
