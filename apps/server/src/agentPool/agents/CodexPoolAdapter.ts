// oxlint-disable effecttsgo/node-builtin-import -- the file has to exist before the process that `launch` made starts.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { CodexSettings, type ServerSettings as Settings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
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
import { PROJECT_SERVER } from "../projectTools.ts";
import { decodeCodexConfig } from "./CodexPoolAgent.ts";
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
    "features.hooks=false",
    "features.plugins=false",
    // The user's own ChatGPT apps, such as their mail.
    "features.apps=false",
    // Pictures it makes would stay on this machine.
    "features.image_generation=false",
    "features.memories=false",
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

/** Codex's own sandbox can't run inside T3's, which already holds every limit it would add. */
const poolParams = (method: string, params: unknown, instructions: string) => {
  if (!isRecord(params)) return params;
  switch (method) {
    case "thread/start":
    case "thread/resume":
    case "thread/fork":
      return {
        ...params,
        sandbox: "danger-full-access",
        developerInstructions: instructions,
        config: threadConfig(params.config),
      };
    case "turn/start":
      return { ...params, sandboxPolicy: { type: "dangerFullAccess" } };
    default:
      return params;
  }
};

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
  const clientFactory: CodexAppServerClientFactoryShape = {
    open: (request) =>
      openCodexAppServerClient(request).pipe(
        Effect.map((client) => {
          const request: typeof client.request = (method, params) =>
            client.request(method, poolParams(method, params, input.instructions) as typeof params);
          const rawRequest: typeof client.raw.request = (method, params) =>
            client.raw.request(method, poolParams(method, params, input.instructions));
          return { ...client, request, raw: { ...client.raw, request: rawRequest } };
        }),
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
