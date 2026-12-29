import type { PoolSetupEntry } from "@t3tools/contracts/agentPool";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type { ModelCatalog } from "@t3tools/provider-core/server/ModelCatalog";
import type {
  ProviderAdapter,
  ProviderAdapterError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { PtyAdapter } from "@t3tools/shared/PtyAdapter";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as HttpClient from "effect/http/HttpClient";
import type * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

import type * as ServerConfig from "../config.ts";
import type * as PortScanner from "../preview/PortScanner.ts";
import type * as ServerSettings from "../serverSettings.ts";
import type { ConfinedAgent, ConfinedProcess, ConfinedProjectAgent } from "./AgentSandbox.ts";
import * as AntigravityPoolAgent from "./agents/AntigravityPoolAgent.ts";
import * as ClaudePoolAgent from "./agents/ClaudePoolAgent.ts";
import * as CodexPoolAgent from "./agents/CodexPoolAgent.ts";
import * as GrokPoolAgent from "./agents/GrokPoolAgent.ts";
import type { ProjectTool } from "./projectTools.ts";

export type PoolAgentEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions
  | ModelCatalog
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService;

export type PoolSignInEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | PtyAdapter
  | SecureRandom.SecureRandom;

/** This machine's own settings for one of its instances. Nothing in it comes from another machine. */
export interface PoolAgentInstance {
  readonly instanceId: ProviderInstanceId;
  readonly config: unknown;
  /** The settings' plain variables. Secret ones belong to the user's own login. */
  readonly environment: Readonly<Record<string, string>>;
}

/** The pool's sign-in, for an agent whose models T3 has to ask for itself. */
export interface PoolAccount {
  readonly instance: PoolAgentInstance;
  /** None for an agent that keeps its login in its folder. */
  readonly token: Option.Option<Redacted.Redacted<string>>;
}

export interface PoolSignInInput {
  readonly instance: PoolAgentInstance;
  readonly executable: Effect.Effect<string, ProviderSetupError>;
  /**
   * The agent's own program in the sandbox's login mode: what it is started with, in turn. The
   * login it leaves is saved when the scope closes.
   */
  readonly login: Effect.Effect<
    (args: ReadonlyArray<string>) => ConfinedProcess,
    ProviderSetupError,
    Scope.Scope
  >;
  /** For an agent that keeps its login itself: call it once that is saved. */
  readonly onChanged: Effect.Effect<void>;
  /** Kept in the secret store. Null forgets it. Reports the change by itself. */
  readonly saveToken: (
    token: Redacted.Redacted<string> | null,
  ) => Effect.Effect<void, ProviderSetupError>;
}

export interface PoolAgentStart {
  readonly instance: PoolAgentInstance;
  readonly executable: string;
  /** Everything the agent starts has to come from its `launch`. */
  readonly confined: ConfinedProjectAgent;
  readonly setup: ReadonlyArray<PoolSetupEntry>;
  readonly copyRoot: string;
  /** None if it isn't a text file inside the copy. */
  readonly readCopyFile: (path: string) => Effect.Effect<Option.Option<string>>;
  /** The models of this machine's own instance. */
  readonly models: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  /** What the agent's own file tools may write: the copy, and what its adapter adds. */
  readonly writable: Set<string>;
  /** Ends the session and tells the user why. */
  readonly endSession: (detail: string) => Effect.Effect<void>;
  /** What the agent is told about working on another machine's project. */
  readonly instructions: string;
  readonly onUsageLimits: (
    update: ProviderUsageLimitsUpdate & { checkedAt: string },
  ) => Effect.Effect<void>;
  readonly onContinuation: (request: ProviderContinuationRequest) => Effect.Effect<void>;
}

export interface PoolAgentSnapshot {
  readonly models?: ReadonlyArray<ServerProviderModel>;
  readonly usageLimits?: ServerProviderUsageLimits;
}

/** Everything the pool has to know about one kind of agent. */
export interface PoolAgent {
  readonly name: string;
  /** The program its settings name, still to be found on PATH. */
  readonly command: (config: unknown) => string;
  readonly signIn: (
    input: PoolSignInInput,
  ) => Effect.Effect<ProviderAuthController, never, PoolSignInEnv | Scope.Scope>;
  /** Whether a failed turn says that the sign-in no longer works. */
  readonly isSignedOut: (failure: OrchestrationV2ProviderFailure) => boolean;
  /** For an agent that checks its sign-in before a turn, where only a call can fail. */
  readonly refusedSignIn?: (error: ProviderAdapterError) => boolean;
  /** False gives it the pool's own tools for reading and searching the copy. */
  readonly readsFiles: boolean;
  /** Tools of this machine that it needs besides the project's. */
  readonly tools?: (writable: ReadonlySet<string>) => ReadonlyArray<ProjectTool>;
  readonly probe?: (
    executable: string,
    confined: ConfinedAgent,
    discoverModels: boolean,
    account: PoolAccount,
  ) => Effect.Effect<PoolAgentSnapshot, never, PoolSignInEnv | Scope.Scope>;
  /** Its adapter, in a separate module so that a server outside a pool never loads it. */
  readonly start: (
    input: PoolAgentStart,
  ) => Effect.Effect<ProviderAdapter["Service"], never, PoolAgentEnv | Scope.Scope>;
}

const agents: Readonly<Record<string, PoolAgent>> = {
  antigravity: AntigravityPoolAgent.agent,
  claudeAgent: ClaudePoolAgent.agent,
  codex: CodexPoolAgent.agent,
  cursor: GrokPoolAgent.agent,
};

export const poolAgentFor = (driver: ProviderDriverKind): PoolAgent | undefined =>
  Object.hasOwn(agents, driver) ? agents[driver] : undefined;
