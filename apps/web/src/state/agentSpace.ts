import { useAtomValue } from "@effect/atom-react";
import {
  lastUsedInstanceIdInSpace,
  resolveAgentSpace,
  resolvePoolPresence,
  resolveThreadAgentSpaces,
  type AgentSpace,
  type PoolPresence,
  type ThreadAgentSpace,
} from "@t3tools/client-runtime/state/agent-space";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useComposerDraftStore } from "../composerDraftStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import { agentPoolEnvironment } from "./agentPool";
import { environmentSummaries } from "./presentation";
import { environmentServerConfigsAtom } from "./server";
import { environmentThreadShells } from "./threads";

// The pool status carries live tasks and changes often; only this answer reaches the views.
const poolPresenceAtom = Atom.make((get): PoolPresence => {
  const connected = get(environmentSummaries.connectedEnvironmentIdsAtom);
  if (connected.length === 0) return "pending";
  const configs = get(environmentServerConfigsAtom);
  return resolvePoolPresence(
    connected.flatMap((environmentId) => {
      const config = configs.get(environmentId);
      if (config === undefined) return [null];
      if (config.environment.capabilities.agentPool !== true) return [];
      const status = get(agentPoolEnvironment.status({ environmentId, input: {} }));
      return [Option.getOrNull(AsyncResult.value(status))];
    }),
  );
}).pipe(Atom.withLabel("web-agent-pool-presence"));

/** The space in effect, and whether there is a choice to offer. */
export function useAgentSpace(): { readonly space: AgentSpace; readonly available: boolean } {
  const saved = useUiStateStore((store) => store.sidebarSpace);
  const presence = useAtomValue(poolPresenceAtom);
  const space = resolveAgentSpace(saved, presence);
  return { space, available: presence === "yes" || space !== "both" };
}

export function setAgentSpace(space: AgentSpace): void {
  // A selection made in one space can hold threads the next one hides.
  useThreadSelectionStore.getState().clearSelection();
  useUiStateStore.setState({ sidebarSpace: space });
}

const openThreadSpaceAtom = Atom.family((threadKey: string) =>
  Atom.make(
    (get): ThreadAgentSpace | null =>
      resolveThreadAgentSpaces(get(environmentThreadShells.quietThreadShellsAtom)).get(threadKey) ??
      null,
  ),
);
const NO_THREAD_SPACE_ATOM = Atom.make<ThreadAgentSpace | null>(null);

/** The other space, when the open thread is in it. */
export function useSpaceOfThreadOutsideView(
  threadRef: ScopedThreadRef | null,
): ThreadAgentSpace | null {
  const { space } = useAgentSpace();
  const threadSpace = useAtomValue(
    space === "both" || threadRef === null
      ? NO_THREAD_SPACE_ATOM
      : openThreadSpaceAtom(scopedThreadKey(threadRef)),
  );
  return threadSpace === space ? null : threadSpace;
}

const lastUsedAtom = Atom.family((key: string) => {
  const [environmentId, space] = JSON.parse(key) as [EnvironmentId, ThreadAgentSpace];
  return Atom.make((get): ProviderInstanceId | null =>
    lastUsedInstanceIdInSpace(
      get(environmentThreadShells.quietThreadShellsAtom),
      environmentId,
      space,
    ),
  );
});
const NO_INSTANCE_ATOM = Atom.make<ProviderInstanceId | null>(null);

/**
 * What a thread not yet started may run on: the space's agents, and which to try after its own
 * choices. `both` for a started thread and for one whose agent the user picked.
 */
export function useNewThreadAgentSpace(
  environmentId: EnvironmentId | null,
  isUnpicked: boolean,
): {
  readonly space: AgentSpace;
  readonly candidateInstanceIds: ReadonlyArray<ProviderInstanceId | null>;
} {
  const view = useAgentSpace().space;
  const space = isUnpicked ? view : "both";
  const lastUsed = useAtomValue(
    space === "both" || environmentId === null
      ? NO_INSTANCE_ATOM
      : lastUsedAtom(JSON.stringify([environmentId, space])),
  );
  const sticky = useComposerDraftStore((store) => store.stickyActiveProvider);
  return { space, candidateInstanceIds: space === "both" ? [] : [sticky, lastUsed] };
}
