// oxlint-disable effecttsgo/node-builtin-import -- the SDK asks for its process from a plain callback.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";
import type { PoolSetupEntry } from "@t3tools/contracts/agentPool";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import {
  CLAUDE_PROVIDER,
  CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
  type ClaudeAgentSdkQueryOptions,
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryRunnerShape,
  makeClaudeAdapter,
  makeClaudeQueryRunner,
} from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { resolveClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import type { ConfinedAgent, ConfinedProcess } from "../AgentSandbox.ts";
import type { PoolAgentStart } from "../PoolAgents.ts";
import { PROJECT_SERVER, RUN_TOOLS } from "../projectTools.ts";
import { decodeClaudeConfig } from "./ClaudePoolAgent.ts";
import { makeSavedSessions } from "./savedSessions.ts";

/** Every tool the agent gets. One that a new version adds stays off until it is listed here. */
const TOOLS = [
  "Read",
  "Edit",
  "Write",
  "NotebookEdit",
  "Glob",
  "Grep",
  "Agent",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskUpdate",
  "TaskStop",
  "TodoWrite",
  "SendMessage",
  "Skill",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
];
const SHELL_TOOLS = ["Bash", "PowerShell", "Monitor"];

/**
 * A repository's `.claude/settings.json` sets variables that beat the process's own, and Claude
 * sends its sign-in wherever they point. Flag settings beat those, so what decides where requests
 * go, and what they trust, is fixed here.
 */
const pinnedSettings = (baseUrl: string | undefined) => ({
  env: {
    ANTHROPIC_BASE_URL: baseUrl ?? "https://api.anthropic.com",
    CLAUDE_CODE_API_BASE_URL: "",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    http_proxy: "",
    https_proxy: "",
    all_proxy: "",
    NODE_EXTRA_CA_CERTS: "",
    NODE_TLS_REJECT_UNAUTHORIZED: "1",
    // Any of these would replace the pool's sign-in with the project's own.
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_CUSTOM_HEADERS: "",
    CLAUDE_CODE_USE_ANTHROPIC_AWS: "",
    CLAUDE_CODE_USE_BEDROCK: "",
    CLAUDE_CODE_USE_FOUNDRY: "",
    CLAUDE_CODE_USE_GATEWAY: "",
    CLAUDE_CODE_USE_VERTEX: "",
  },
  apiKeyHelper: "",
  disableAllHooks: true,
  // Notes it takes for itself would stay on this machine, where the user never sees them.
  autoMemoryEnabled: false,
});

type Pinned = ReturnType<typeof pinnedSettings>;

/** The sandbox passes no variables on, but Claude also takes these from its settings. */
const SESSION_VARIABLES =
  /^CLAUDE_CODE_(?:RESUME_INTERRUPTED_TURN|RESUME_REASON|STARTUP_FAILURE_RESULTS|TASK_LIST_ID)$/u;
const sessionVariables = (env: ClaudeAgentSdkQueryOptions["env"]) =>
  Object.fromEntries(
    Object.entries(env ?? {}).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && SESSION_VARIABLES.test(entry[0]),
    ),
  );

const withPinned = <Settings extends object>(settings: Settings, pinned: Pinned) => ({
  ...settings,
  ...pinned,
  env: { ...("env" in settings ? (settings.env as Record<string, string>) : {}), ...pinned.env },
});

/** What the adapter asks for, without anything of the user's and without a shell. */
const poolOptions = (
  options: ClaudeAgentSdkQueryOptions,
  pool: {
    readonly pinned: Pinned;
    readonly instructions: string;
  },
): ClaudeAgentSdkQueryOptions => {
  const { plugins: _plugins, extraArgs, additionalDirectories: _directories, ...rest } = options;
  const thinking = extraArgs?.["thinking-display"];
  const { systemPrompt, settings } = options;
  const append =
    typeof systemPrompt === "object" && "append" in systemPrompt ? systemPrompt.append : undefined;
  return {
    ...rest,
    // The project's own files, such as CLAUDE.md. "User" is the sandbox's new home, which holds
    // nothing but T3's settings and the pool's shared skills.
    settingSources: ["user", "project"],
    strictMcpConfig: true,
    tools: TOOLS,
    disallowedTools: [
      ...(options.disallowedTools ?? []),
      ...SHELL_TOOLS,
      // On Linux its own variables, the pool's token among them, can be read there.
      "Read(//proc/**)",
    ],
    allowedTools: [
      ...(options.allowedTools ?? []),
      // The project's machine asks before it runs a command, so asking here would ask twice.
      ...RUN_TOOLS.map((tool) => `mcp__${PROJECT_SERVER}__${tool}`),
    ],
    settings: withPinned(
      {
        ...(typeof settings === "object" ? settings : {}),
        env: {
          ...(typeof settings === "object" ? settings.env : {}),
          ...sessionVariables(options.env),
        },
      },
      pool.pinned,
    ),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: [append, pool.instructions].filter((text) => text !== undefined).join("\n\n"),
    },
    ...(options.mcpServers === undefined
      ? {}
      : {
          mcpServers: Object.fromEntries(
            Object.entries(options.mcpServers).map(([name, server]) => [
              name,
              "url" in server
                ? {
                    ...server,
                    timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
                    // Without a shell of its own, Claude must see the run tool from the start.
                    ...(name === PROJECT_SERVER ? { alwaysLoad: true } : {}),
                  }
                : server,
            ]),
          ),
        }),
    ...(thinking === undefined ? {} : { extraArgs: { "thinking-display": thinking } }),
  };
};

declare const confinedRunner: unique symbol;
/** A query runner whose only way to start Claude is a `ConfinedProcess`. */
type ConfinedQueryRunner = ClaudeAgentSdkQueryRunnerShape & { readonly [confinedRunner]: true };

/** Claude's own folder in the new home that every launch gets. */
const stateFolder = ({ env }: ConfinedProcess) => env.CLAUDE_CONFIG_DIR ?? "";

const writeSkills = (state: string, setup: ReadonlyArray<PoolSetupEntry>) => {
  for (const entry of setup) {
    if (entry.kind !== "skill" || entry.files === null) continue;
    // The name is one folder here, whatever another machine called it.
    const name = encodeURIComponent(entry.name).replace(/^\.+/u, "_");
    for (const file of entry.files) {
      const target = NodePath.join(state, "skills", name, file.path);
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, file.content);
    }
  }
};

const confinedQuery =
  (confined: ConfinedAgent, setup: ReadonlyArray<PoolSetupEntry>): typeof query =>
  ({ prompt, options }) => {
    const spawn = options?.spawnClaudeCodeProcess;
    if (spawn === undefined) throw new Error("Claude has nothing to start its process with.");
    const start = (process: ConfinedProcess, signal: AbortSignal) =>
      spawn({ ...process, args: [...process.args], signal });
    return query({
      prompt,
      options: {
        ...options,
        spawnClaudeCodeProcess: ({ command, args, env, signal }) => {
          const variables = Object.entries(env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          );
          const process = confined.launch({ command, args, env: Object.fromEntries(variables) });
          writeSkills(stateFolder(process), setup);
          return start(process, signal);
        },
      },
    });
  };

const makeConfinedQueryRunner = Effect.fn("ClaudePoolAdapter.makeConfinedQueryRunner")(function* (
  confined: ConfinedAgent,
  setup: ReadonlyArray<PoolSetupEntry>,
  saved: ReturnType<typeof makeSavedSessions>,
  pool: Parameters<typeof poolOptions>[1],
) {
  const scopes = yield* AgentScope;
  const runner = yield* makeClaudeQueryRunner({ query: confinedQuery(confined, setup) }).pipe(
    // The sandbox takes Claude's own program, not one that wraps it in a resource scope.
    Effect.provideService(AgentScope, {
      ...scopes,
      wrap: ({ command, args }) => Effect.succeed({ command, args }),
    }),
    Effect.provideService(FileSystem.FileSystem, saved.fileSystem),
  );
  const verified = <A, E>(method: string, read: Effect.Effect<A, E>) =>
    saved.verify.pipe(
      Effect.mapError((cause) => new ClaudeAgentSdkQueryRunnerError({ method, cause })),
      Effect.andThen(read),
    );
  return {
    ...runner,
    // The SDK reads transcripts by itself in these.
    forkSession: (input) => verified("forkSession", runner.forkSession(input)),
    subagentLaunchToolUseId: (input) =>
      verified("subagentLaunchToolUseId", runner.subagentLaunchToolUseId(input)),
    subagentModel: (input) => verified("subagentModel", runner.subagentModel(input)),
    open: (input) =>
      verified("open", runner.open({ ...input, options: poolOptions(input.options, pool) })).pipe(
        Effect.map((session) => ({
          ...session,
          applyFlagSettings: (settings) =>
            session.applyFlagSettings(
              settings.env === undefined ? settings : withPinned(settings, pool.pinned),
            ),
        })),
      ),
  } as ConfinedQueryRunner;
});

const defaults = Schema.decodeSync(ClaudeSettings)({});

export const start = Effect.fn("ClaudePoolAdapter.start")(function* (input: PoolAgentStart) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const catalogs = yield* ModelCatalog.ModelCatalog;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const folder = input.confined.sessions;
  const saved = makeSavedSessions({ root: folder, fileSystem, path });
  const queryRunner = yield* makeConfinedQueryRunner(input.confined, input.setup, saved, {
    pinned: pinnedSettings(input.instance.environment.ANTHROPIC_BASE_URL),
    instructions: input.instructions,
  });
  const own = Option.getOrElse(decodeClaudeConfig(input.instance.config), () => defaults);
  return yield* makeClaudeAdapter({
    instanceId: input.instance.instanceId,
    settings: {
      ...defaults,
      customModels: own.customModels,
      autoCompactWindow: own.autoCompactWindow,
      binaryPath: input.executable,
      homePath: folder,
    },
    environment: { LANG: environment.LANG ?? "en_US.UTF-8", CLAUDE_CONFIG_DIR: folder },
    modelCatalog: catalogs.current(CLAUDE_PROVIDER).pipe(Effect.map(resolveClaudeModelCatalog)),
    attachmentsDir,
    fileSystem: saved.fileSystem,
    path,
    random,
    idAllocator,
    queryRunner,
    onUsageLimits: input.onUsageLimits,
    continuationRequests: { offer: input.onContinuation },
  });
});
