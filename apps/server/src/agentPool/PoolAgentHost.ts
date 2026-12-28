import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type {
  PoolHostHandlers,
  PoolHostSession,
  PoolSessionEndedError,
  PoolSessionRequest,
} from "./PoolConnection.ts";

/**
 * Starts each agent from this machine's own instance settings, sandboxed, without a shell or the
 * user's personal instructions, hooks, plugins or MCP servers. Never through the instance local
 * threads use.
 */
export class PoolAgentHost extends Context.Service<
  PoolAgentHost,
  {
    /**
     * Refuses an agent or model that isn't shared, and any mode above this machine's own limit.
     * Everything sent has the copy's folder replaced by `projectRoot`, and everything received the
     * reverse, so a path from this machine never leaves it. No other service maps paths.
     */
    readonly open: (
      request: PoolSessionRequest,
      session: PoolHostSession,
    ) => Effect.Effect<PoolHostHandlers, PoolSessionEndedError, Scope.Scope>;
    /** Announces the shared agents and hosts sessions while the machine is in a pool. */
    readonly run: Effect.Effect<never, never, Scope.Scope>;
  }
>()("t3/agentPool/PoolAgentHost") {}
