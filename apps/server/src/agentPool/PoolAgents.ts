import type { PoolSetupEntry } from "@t3tools/contracts/agentPool";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { McpProviderSessions } from "@t3tools/provider-core/server/McpProviderSessions";
import type { ModelCatalog } from "@t3tools/provider-core/server/ModelCatalog";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import type { ProviderEventLoggers } from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { PtyAdapter } from "@t3tools/shared/PtyAdapter";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as Redacted from "effect/Redacted";
import type * as Scope from "effect/Scope";

import type * as ServerConfig from "../config.ts";
import type * as PortScanner from "../preview/PortScanner.ts";
import type { ConfinedProjectAgent } from "./AgentSandbox.ts";
import * as ClaudePoolAgent from "./agents/ClaudePoolAgent.ts";

export type PoolAgentEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions
  | ModelCatalog
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers
  | SecureRandom.SecureRandom
  | ServerConfig.ServerConfig;

export type PoolSignInEnv =
  | FileSystem.FileSystem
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

export interface PoolSignInInput {
  readonly instance: PoolAgentInstance;
  readonly executable: Effect.Effect<string, ProviderSetupError>;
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
  /** What the agent is told about working on another machine's project. */
  readonly instructions: string;
  readonly onContinuation: (request: ProviderContinuationRequest) => Effect.Effect<void>;
}

/** Everything the pool has to know about one kind of agent. */
export interface PoolAgent {
  readonly name: string;
  /** The program its settings name, still to be found on PATH. */
  readonly command: (config: unknown) => string;
  readonly signIn: (
    input: PoolSignInInput,
  ) => Effect.Effect<ProviderAuthController, never, PoolSignInEnv | Scope.Scope>;
  /** Whether a failed turn's message says that the sign-in no longer works. */
  readonly isSignedOut: (message: string) => boolean;
  /** False gives it the pool's own tools for reading and searching the copy. */
  readonly readsFiles: boolean;
  /** Its adapter, in a separate module so that a server outside a pool never loads it. */
  readonly start: (
    input: PoolAgentStart,
  ) => Effect.Effect<ProviderAdapter["Service"], never, PoolAgentEnv | Scope.Scope>;
}

const agents: Readonly<Record<string, PoolAgent>> = {
  claudeAgent: ClaudePoolAgent.agent,
};

export const poolAgentFor = (driver: ProviderDriverKind): PoolAgent | undefined =>
  Object.hasOwn(agents, driver) ? agents[driver] : undefined;
