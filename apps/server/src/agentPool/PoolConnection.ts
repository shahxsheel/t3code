import type { PoolMember } from "@t3tools/contracts/agentPool";
import {
  PoolSessionEndReason,
  type PoolHostRpcs,
  type PoolMessageToHost,
  type PoolMessageToProject,
  type PoolProjectRpcs,
  type PoolSessionId,
  type PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";
import type * as Socket from "effect/socket/Socket";

import type { ManagedPolicyRefusedError } from "../policy/managedLimits.ts";
import type { PoolNotJoinedError } from "./PoolMembership.ts";

export class PoolHostUnreachableError extends Schema.TaggedError<PoolHostUnreachableError>()(
  "PoolHostUnreachableError",
  { environmentId: EnvironmentId, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The machine this agent runs on is offline.";
  }
}

export class PoolVersionMismatchError extends Schema.TaggedError<PoolVersionMismatchError>()(
  "PoolVersionMismatchError",
  { ownVersion: Schema.Number, peerVersion: Schema.Number },
) {
  override get message(): string {
    return this.ownVersion < this.peerVersion
      ? "Update T3 Code on this machine to use this agent."
      : "Update T3 Code on the machine this agent runs on.";
  }
}

export class PoolSessionEndedError extends Schema.TaggedError<PoolSessionEndedError>()(
  "PoolSessionEndedError",
  {
    reason: PoolSessionEndReason,
    /** The other machine's words for the user, such as the sandbox setup step. */
    detail: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? "The session with the machine this agent runs on ended.";
  }
}

type Rpc = "rpc_request" | "rpc_response";
export type PoolToHost = Exclude<PoolMessageToHost, { readonly type: Rpc }>;
export type PoolToProject = Exclude<PoolMessageToProject, { readonly type: Rpc }>;

/**
 * One thread's agent. It outlives a dropped socket for `POOL_RECONNECT_WINDOW_MS` with nothing
 * lost, repeated or reordered, and doesn't outlive either server process.
 */
interface PoolSession<Outgoing, Calls> {
  readonly sessionId: PoolSessionId;
  readonly threadId: ThreadId;
  readonly peer: EnvironmentId;
  /** Shares its order with `send`: files sent before a call are applied before it starts. */
  readonly call: Calls;
  /** Waits while too much is unacknowledged. */
  readonly send: (message: Outgoing) => Effect.Effect<void, PoolSessionEndedError>;
  /** Completes once the other side has handled everything sent so far. */
  readonly settled: Effect.Effect<void, PoolSessionEndedError>;
  readonly connected: Stream.Stream<boolean>;
  readonly ended: Effect.Effect<PoolSessionEndedError>;
}

export type PoolProjectSession = PoolSession<
  PoolToHost,
  RpcClient.FromGroup<typeof PoolHostRpcs, PoolSessionEndedError>
>;
export type PoolHostSession = PoolSession<
  PoolToProject,
  RpcClient.FromGroup<typeof PoolProjectRpcs, PoolSessionEndedError>
>;

/**
 * `receive` gets one message at a time and holds back the ones after it, calls included, so it
 * must not wait for the other machine. Calls run beside each other once started.
 */
interface PoolSessionHandlers<Incoming, Group extends RpcGroup.Any> {
  readonly calls: RpcGroup.HandlersFrom<RpcGroup.Rpcs<Group>>;
  readonly receive: (message: Incoming) => Effect.Effect<void, PoolSessionEndedError>;
}
export type PoolProjectHandlers = PoolSessionHandlers<PoolToProject, typeof PoolProjectRpcs>;
export type PoolHostHandlers = PoolSessionHandlers<PoolToHost, typeof PoolHostRpcs>;

export interface PoolSessionRequest {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  /** The project's folder on its own machine. */
  readonly projectRoot: string;
}

/** Keeps one socket to every member it can reach, which is also what makes a member online. */
export class PoolConnection extends Context.Service<
  PoolConnection,
  {
    /** A. Closing the scope ends the session on both machines. */
    readonly openSession: (
      input: PoolSessionRequest & {
        readonly host: EnvironmentId;
        readonly handlers: (session: PoolProjectSession) => PoolProjectHandlers;
      },
    ) => Effect.Effect<
      PoolProjectSession,
      | PoolHostUnreachableError
      | PoolVersionMismatchError
      | PoolSessionEndedError
      | PoolNotJoinedError
      | ManagedPolicyRefusedError,
      Scope.Scope
    >;
    /** A. Best effort: a host that is offline drops the copy when it expires. */
    readonly discardCopy: (input: {
      readonly host: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void>;

    /** B. Runs one caller's socket until it closes or the caller leaves the pool. */
    readonly serve: (input: {
      readonly member: PoolMember;
      /** The verified connect proof's `jti`, which the welcome signs back. */
      readonly jti: string;
      readonly socket: Socket.Socket;
    }) => Effect.Effect<void>;
    /** B. Sessions are refused until this runs. Each one gets a scope that ends with it. */
    readonly host: (input: {
      readonly open: (
        request: PoolSessionRequest,
        session: PoolHostSession,
      ) => Effect.Effect<PoolHostHandlers, PoolSessionEndedError, Scope.Scope>;
      readonly discardCopy: (input: {
        readonly project: EnvironmentId;
        readonly threadId: ThreadId;
      }) => Effect.Effect<void>;
    }) => Effect.Effect<never, never, Scope.Scope>;
    /** B. Replaces what connected members, and those that connect later, see. */
    readonly announceAgents: (agents: ReadonlyArray<PoolSharedAgent>) => Effect.Effect<void>;
  }
>()("t3/agentPool/PoolConnection") {}
