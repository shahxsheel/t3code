import {
  resolveThreadAgentSpaces,
  type ThreadAgentSpace,
} from "@t3tools/client-runtime/state/agent-space";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { useRouter } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { setAgentSpace, useAgentSpace } from "../state/agentSpace";
import { useQuietThreadShells } from "../state/entities";
import { buildThreadRouteParams } from "../threadRoutes";
import type { SidebarThreadSummary } from "../types";
import { useAgentSpaceLabels } from "./sidebar/SidebarSpaceSwitch";
import { stackedThreadToast, toastManager } from "./ui/toast";

/** Says so when a thread changes to an agent of the other space and drops out of the list. */
export function AgentSpaceMoveToasts() {
  const { space } = useAgentSpace();
  return space === "both" ? null : <SpaceWatcher key={space} space={space} />;
}

function SpaceWatcher({ space }: { readonly space: ThreadAgentSpace }) {
  const gt = useGT();
  const router = useRouter();
  const labels = useAgentSpaceLabels();
  const threads = useQuietThreadShells();
  const previousRef = useRef<ReadonlyMap<string, ThreadAgentSpace>>(new Map());

  const announce = useStableCallback((thread: SidebarThreadSummary, to: ThreadAgentSpace) => {
    const ref = scopeThreadRef(thread.environmentId, thread.id);
    const toastId = toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`Thread moved to ${{ space: labels[to].name }}`,
        description: thread.title,
        actionProps: {
          children: gt`Show it`,
          onClick: () => {
            toastManager.close(toastId);
            setAgentSpace(to);
            void router.navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(ref),
            });
          },
        },
      }),
    );
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises a toast when the server's threads change space
  useEffect(() => {
    const next = resolveThreadAgentSpaces(threads);
    for (const thread of threads) {
      if (!isListedThreadLineage(thread.lineage) || thread.archivedAt !== null) continue;
      const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      const to = next.get(key);
      if (to !== undefined && to !== space && previousRef.current.get(key) === space) {
        announce(thread, to);
      }
    }
    previousRef.current = next;
  }, [threads, space, announce]);

  return null;
}
