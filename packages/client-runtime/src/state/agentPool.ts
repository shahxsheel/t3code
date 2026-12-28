import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** One environment's agent pool: whether it has joined, its members and what they share. */
export function createAgentPoolEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { environmentId: string }) => environmentId,
  };
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:agent-pool:status",
      tag: WS_METHODS.subscribeAgentPool,
      idleTtlMs: 30_000,
    }),
    /** Never cached: other members change the setup too, and it can hold megabytes of skills. */
    getSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:get-setup",
      tag: WS_METHODS.agentPoolGetSetup,
    }),
    join: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:join",
      tag: WS_METHODS.agentPoolJoin,
      scheduler,
      concurrency,
    }),
    /** Its answer lets a machine in, so it is never cached. */
    createInvite: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:create-invite",
      tag: WS_METHODS.agentPoolCreateInvite,
    }),
    leave: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:leave",
      tag: WS_METHODS.agentPoolLeave,
      scheduler,
      concurrency,
    }),
    removeMember: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:remove-member",
      tag: WS_METHODS.agentPoolRemoveMember,
      scheduler,
      concurrency,
    }),
    setSharedModels: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:set-shared-models",
      tag: WS_METHODS.agentPoolSetSharedModels,
      scheduler,
      concurrency,
    }),
    editSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:edit-setup",
      tag: WS_METHODS.agentPoolEditSetup,
      scheduler,
      concurrency,
    }),
    saveSecret: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:save-secret",
      tag: WS_METHODS.agentPoolSaveSecret,
      scheduler,
      concurrency,
    }),
    approveServer: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:approve-server",
      tag: WS_METHODS.agentPoolApproveServer,
      scheduler,
      concurrency,
    }),
    /** Signing an agent in for the pool. Works like `providerAuthState` and its commands. */
    authState: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:agent-pool:auth-state",
      tag: WS_METHODS.agentPoolAuthSubscribe,
      idleTtlMs: 0,
    }),
    startAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:auth-start",
      tag: WS_METHODS.agentPoolAuthStart,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => JSON.stringify([environmentId, input]),
      },
    }),
    respondAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:auth-respond",
      tag: WS_METHODS.agentPoolAuthRespond,
    }),
    completeAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:auth-complete",
      tag: WS_METHODS.agentPoolAuthComplete,
    }),
    cancelAuth: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:auth-cancel",
      tag: WS_METHODS.agentPoolAuthCancel,
    }),
    signOut: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:auth-logout",
      tag: WS_METHODS.agentPoolAuthLogout,
    }),
  };
}
