import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

/** No turn may run after this error: some agents have no protection but the sandbox. */
export class AgentSandboxUnavailableError extends Schema.TaggedError<AgentSandboxUnavailableError>()(
  "AgentSandboxUnavailableError",
  {
    driver: ProviderDriverKind,
    reason: Schema.Literals([
      "platform",
      "setup_needed",
      "agent_not_supported",
      "agent_version_failed",
      "failed",
    ]),
    /** What the user does on this machine to make it work, when that is known. */
    setupStep: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.setupStep !== undefined) return this.setupStep;
    switch (this.reason) {
      case "platform":
        return "Agents can only be shared from macOS and Linux.";
      case "agent_not_supported":
        return "This agent can't be shared yet.";
      case "agent_version_failed":
        return "The installed version of this agent can't be isolated safely.";
      case "setup_needed":
      case "failed":
        return "This machine couldn't isolate the agent, so it didn't start.";
    }
  }
}

/** A program outside the profile did run on this machine. The turn stops. */
export class AgentSandboxBreachError extends Schema.TaggedError<AgentSandboxBreachError>()(
  "AgentSandboxBreachError",
  { driver: ProviderDriverKind, program: Schema.String },
) {
  override get message(): string {
    return "The agent ran a command on its own machine, so the turn was stopped.";
  }
}

/** Written down per agent and platform, from what the lockdown test showed it needs. */
export interface AgentSandboxProfile {
  readonly driver: ProviderDriverKind;
  readonly platform: "darwin" | "linux";
  /** The CLI versions this was tested with. Any other has to pass `check` before its first turn. */
  readonly testedVersions: readonly [string, ...ReadonlyArray<string>];
  /** All that may start, never a shell. A relative path is inside the agent's installation. */
  readonly programs: readonly [string, ...ReadonlyArray<string>];
  /** What it writes besides the project's copy, inside its state folder. */
  readonly writableState: ReadonlyArray<string>;
}

/** Read from this machine's own settings for the instance, never from the other machine. */
export interface AgentInstallation {
  readonly driver: ProviderDriverKind;
  readonly version: string;
  readonly folder: string;
  /** Holds its login and saved sessions. */
  readonly stateFolder: string;
}

export interface AgentProcess {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

declare const confined: unique symbol;
/** Adapters running for the pool start only this type, which nothing but `launch` can make. */
export type ConfinedProcess = AgentProcess & { readonly [confined]: true };

/** A tried and refused command: normal, and the agent is pointed to the project's run tool. */
export interface RefusedCommand {
  readonly program: string;
}

export interface ConfinedAgent {
  /** Synchronous because the Claude SDK asks for its process from a plain callback. */
  readonly launch: (process: AgentProcess) => ConfinedProcess;
  readonly refusals: Stream.Stream<RefusedCommand>;
  /** Fails as soon as a command has run, and never otherwise; run it beside every turn. */
  readonly breach: Effect.Effect<never, AgentSandboxBreachError>;
}

/**
 * The limits hold for every process the agent starts, on resume and in subagents too. On WSL they
 * also cover Windows programs and `/mnt`.
 */
export class AgentSandbox extends Context.Service<
  AgentSandbox,
  {
    /** Shows that a blocked program really is blocked, not just that the sandbox is installed. */
    readonly check: (
      installation: AgentInstallation,
    ) => Effect.Effect<void, AgentSandboxUnavailableError>;
    readonly confine: (input: {
      readonly installation: AgentInstallation;
      readonly copyRoot: string;
    }) => Effect.Effect<ConfinedAgent, AgentSandboxUnavailableError, Scope.Scope>;
  }
>()("t3/agentPool/AgentSandbox") {}
