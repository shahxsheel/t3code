import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { type IgnoredFilesTarget, needsIgnoredFilesAnswer } from "../agentPool.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentGuardedRpcQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** Whether a send has to wait for the user to pick ignored files. */
export interface IgnoredFilesGate {
  readonly checking: boolean;
  /** The first machine still waiting for an answer. */
  readonly ask: IgnoredFilesTarget | null;
}

/** One environment's agent pool: whether it has joined, its members and what they share. */
export function createAgentPoolEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  // A saved choice changes what every cached listing answers, whichever thread it was read for.
  const ignoredFilesSaved = Atom.make(0).pipe(Atom.keepAlive);
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { environmentId: string }) => environmentId,
  };
  /** Unless only checking, walks what Git ignores to size it, so it is read rarely. */
  const ignoredFiles = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:agent-pool:ignored-files",
    tag: WS_METHODS.agentPoolGetIgnoredFiles,
    staleTimeMs: 5 * 60_000,
    idleTtlMs: 30 * 60_000,
    refreshTrigger: () => ignoredFilesSaved,
  });
  const ignoredFilesFor = (target: IgnoredFilesTarget, checkOnly?: true) =>
    ignoredFiles({
      environmentId: target.environmentId,
      input: {
        projectId: target.projectId,
        environmentId: target.machineId,
        ...(target.threadId === undefined ? {} : { threadId: target.threadId }),
        ...(checkOnly ? { checkOnly } : {}),
      },
    });
  const gate = Atom.family((key: string) => {
    const targets = JSON.parse(key) as ReadonlyArray<IgnoredFilesTarget>;
    return Atom.make((get): IgnoredFilesGate => {
      for (const target of targets) {
        const result = get(ignoredFilesFor(target, true));
        const listing = Option.getOrNull(AsyncResult.value(result));
        // A listing that fails lets the send through, which then copies no ignored files.
        if (listing === null) {
          if (result._tag === "Failure") continue;
          return { checking: true, ask: null };
        }
        if (needsIgnoredFilesAnswer(listing)) return { checking: false, ask: target };
      }
      return { checking: false, ask: null };
    });
  });

  return {
    ignoredFilesFor,
    /** Holds a send while `ignoredFilesTargets` still has a machine to ask about. */
    ignoredFilesGate: (targets: ReadonlyArray<IgnoredFilesTarget>) => gate(JSON.stringify(targets)),
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:agent-pool:status",
      tag: WS_METHODS.subscribeAgentPool,
      idleTtlMs: 30_000,
    }),
    /**
     * The shared setup. Other members change it too, so read it with `revisionedQuery` under
     * `status.setupRevision`. Dropped when unread: it can hold megabytes of skills.
     */
    setup: createEnvironmentGuardedRpcQueryAtomFamily(runtime, {
      label: "environment-data:agent-pool:setup",
      tag: WS_METHODS.agentPoolGetSetup,
      idleTtlMs: 0,
    }),
    saveIgnoredFiles: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:save-ignored-files",
      tag: WS_METHODS.agentPoolSaveIgnoredFiles,
      scheduler,
      concurrency,
      onSuccess: (_target, registry) =>
        Effect.sync(() => registry.update(ignoredFilesSaved, (saved) => saved + 1)),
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
    cancelInvite: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:cancel-invite",
      tag: WS_METHODS.agentPoolCancelInvite,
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
    setEnabled: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:set-enabled",
      tag: WS_METHODS.agentPoolSetEnabled,
      scheduler,
      concurrency,
    }),
    /** Not in line behind the others: a change may be waiting for this very task. */
    stopTask: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:stop-task",
      tag: WS_METHODS.agentPoolStopTask,
    }),
    cancelPendingChange: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:cancel-pending-change",
      tag: WS_METHODS.agentPoolCancelPendingChange,
      scheduler,
      concurrency,
    }),
    /** `signOut`, but it can wait for running tasks. */
    signOutWhenIdle: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:agent-pool:sign-out",
      tag: WS_METHODS.agentPoolSignOut,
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
