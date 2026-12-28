import type {
  PoolInvite,
  PoolJoinRequest,
  PoolMember,
  PoolSecretRef,
  PoolSetupEntry,
  PoolSharedModel,
  PoolState,
  PoolStatus,
} from "@t3tools/contracts/agentPool";
import type {
  POOL_CONNECT_JWT_TYP,
  POOL_WELCOME_JWT_TYP,
  PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceHostedOn,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";

import type { ManagedPolicyRefusedError } from "../policy/managedLimits.ts";

export class PoolStorageError extends Schema.TaggedError<PoolStorageError>()("PoolStorageError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} this machine's agent pool.`;
  }
}

export class PoolNotJoinedError extends Schema.TaggedError<PoolNotJoinedError>()(
  "PoolNotJoinedError",
  {},
) {
  override get message(): string {
    return "This machine has not joined an agent pool.";
  }
}

export class PoolJoinError extends Schema.TaggedError<PoolJoinError>()("PoolJoinError", {
  reason: Schema.Literals(["already_joined", "code_rejected", "unreachable", "insecure_address"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "already_joined":
        return "This machine is already in a pool. Leave it first.";
      case "code_rejected":
        return "This invite was used or has expired. Create a new one.";
      case "unreachable":
        return "The machine that made this invite did not answer.";
      case "insecure_address":
        return "This invite's address is not private or encrypted.";
    }
  }
}

export class PoolSetupTooLargeError extends Schema.TaggedError<PoolSetupTooLargeError>()(
  "PoolSetupTooLargeError",
  { bytes: Schema.Number, maxBytes: Schema.Number },
) {
  override get message(): string {
    return "The pool's shared setup is too large. Remove a skill or shorten the instructions.";
  }
}

export class PoolProofError extends Schema.TaggedError<PoolProofError>()("PoolProofError", {
  reason: Schema.Literals(["invalid", "replayed", "not_a_member"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "This machine could not prove it belongs to the agent pool.";
  }
}

export class PoolNoMachineOnlineError extends Schema.TaggedError<PoolNoMachineOnlineError>()(
  "PoolNoMachineOnlineError",
  { environmentIds: Schema.Array(EnvironmentId) },
) {
  override get message(): string {
    return "No machine that shares this model is online.";
  }
}

type WithoutVersion<Entry> = Entry extends unknown ? Omit<Entry, "version"> : never;
export type PoolSetupEdit = WithoutVersion<PoolSetupEntry>;

type PoolProofType = typeof POOL_CONNECT_JWT_TYP | typeof POOL_WELCOME_JWT_TYP;

/**
 * The only writer of `AGENT_POOL_DRIVER` provider instances: one per shared agent of another
 * member, added and removed with the roster. The user's own fields on them are left alone.
 */
export class PoolMembership extends Context.Service<
  PoolMembership,
  {
    readonly status: Effect.Effect<PoolStatus>;
    readonly statusChanges: Stream.Stream<PoolStatus>;
    /** Without an invite, starts a new pool. */
    readonly join: (
      invite: PoolInvite | null,
    ) => Effect.Effect<void, PoolJoinError | PoolStorageError | ManagedPolicyRefusedError>;
    readonly createInvite: Effect.Effect<PoolInvite, PoolNotJoinedError | PoolStorageError>;
    /** Uses the code up even when a later step fails. */
    readonly acceptJoin: (
      request: PoolJoinRequest,
    ) => Effect.Effect<
      PoolState,
      PoolJoinError | PoolNotJoinedError | PoolStorageError | ManagedPolicyRefusedError
    >;
    /** Works while every other machine is offline: they learn of it when they next connect. */
    readonly leave: Effect.Effect<void, PoolStorageError>;
    readonly removeMember: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    readonly setSharedModels: (
      models: ReadonlyArray<PoolSharedModel>,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    readonly editSetup: (
      edit: PoolSetupEdit,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolSetupTooLargeError | PoolStorageError>;
    readonly saveSecret: (
      ref: PoolSecretRef,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    /** The setup's servers with this machine's secrets, leaving out any that still lacks one. */
    readonly mcpServers: Effect.Effect<ReadonlyArray<ResolvedMcpServer>, PoolStorageError>;

    readonly state: Effect.Effect<Option.Option<PoolState>>;
    readonly stateChanges: Stream.Stream<PoolState>;
    /** Merges only for the same pool. A machine that finds itself removed leaves. */
    readonly mergeState: (state: PoolState) => Effect.Effect<void, PoolStorageError>;
    readonly signProof: (input: {
      readonly typ: PoolProofType;
      readonly audience: EnvironmentId;
      readonly jti: string;
    }) => Effect.Effect<string, PoolNotJoinedError | PoolProofError>;
    /** Accepts each connect proof once. `answers` is the `jti` a welcome proof has to repeat. */
    readonly verifyProof: (input: {
      readonly typ: PoolProofType;
      readonly token: string;
      readonly answers?: string;
    }) => Effect.Effect<
      { readonly member: PoolMember; readonly jti: string },
      PoolNotJoinedError | PoolProofError
    >;
    /** Completes once the machine is out of the pool, or this one is. */
    readonly awaitRemoved: (environmentId: EnvironmentId) => Effect.Effect<void>;

    readonly reportPeer: (input: {
      readonly environmentId: EnvironmentId;
      readonly online: boolean;
      /** Absent keeps the last list, so an offline machine's models stay listed. */
      readonly agents?: ReadonlyArray<PoolSharedAgent>;
    }) => Effect.Effect<void>;
    readonly reportShareableAgents: (agents: PoolStatus["shareableAgents"]) => Effect.Effect<void>;
    readonly peerAgent: (hostedOn: ProviderInstanceHostedOn) => Effect.Effect<
      Option.Option<{
        readonly label: string;
        readonly online: boolean;
        readonly agent: PoolSharedAgent;
      }>
    >;
    /**
     * `instanceId` itself while its machine is online, else one with the same driver and model on
     * another machine. Only for a new thread's first turn, and never because of usage limits.
     */
    readonly pickOnlineInstance: (
      input: PoolSharedModel,
    ) => Effect.Effect<ProviderInstanceId, PoolNoMachineOnlineError>;
  }
>()("t3/agentPool/PoolMembership") {}
