import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage } from "@t3tools/contracts/orchestrationV2";
import { isPooledInstanceId, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";

/**
 * A view over threads and agents by where the agent runs: this machine's own (`local`) or
 * another machine's through the agent pool (`pool`). It hides; it does not stop anything.
 */
export const AGENT_SPACES = ["both", "local", "pool"] as const;
export type AgentSpace = (typeof AGENT_SPACES)[number];
export type ThreadAgentSpace = Exclude<AgentSpace, "both">;

/** Whether some connected machine is in a pool that is on; `pending` while none has answered. */
export type PoolPresence = "yes" | "no" | "pending";

export function resolvePoolPresence(
  statuses: ReadonlyArray<{ readonly poolId: string | null; readonly enabled: boolean } | null>,
): PoolPresence {
  if (statuses.some((status) => status !== null && status.poolId !== null && status.enabled)) {
    return "yes";
  }
  return statuses.length === 0 || statuses.includes(null) ? "pending" : "no";
}

/** The saved choice, or `both` once there is no pool to choose between. */
export const resolveAgentSpace = (saved: AgentSpace, presence: PoolPresence): AgentSpace =>
  presence === "no" ? "both" : saved;

export const instanceAgentSpace = (instanceId: ProviderInstanceId): ThreadAgentSpace =>
  isPooledInstanceId(instanceId) ? "pool" : "local";

export const isInstanceInAgentSpace = (instanceId: ProviderInstanceId, space: AgentSpace) =>
  space === "both" || instanceAgentSpace(instanceId) === space;

/** The agent a thread uses now. */
export const threadAgentInstanceId = (
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "runtime">,
): ProviderInstanceId => thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId;

type SpacedThread = Pick<
  EnvironmentThreadShell,
  "environmentId" | "id" | "lineage" | "delegatedFrom" | "archivedAt" | "modelSelection" | "runtime"
>;

const keyOf = (environmentId: EnvironmentId, threadId: EnvironmentThreadShell["id"]) =>
  scopedThreadKey(scopeThreadRef(environmentId, threadId));

/**
 * The space of each thread, by thread key. A thread shown under another (subagent, side chat,
 * delegated task) is in that thread's space.
 */
export function resolveThreadAgentSpaces(
  threads: ReadonlyArray<SpacedThread>,
): ReadonlyMap<string, ThreadAgentSpace> {
  const byKey = new Map(
    threads.map((thread) => [keyOf(thread.environmentId, thread.id), thread] as const),
  );
  const parentOf = (thread: SpacedThread) => {
    if (!isListedThreadLineage(thread.lineage)) {
      const parentId = thread.lineage.parentThreadId;
      return parentId === null ? undefined : byKey.get(keyOf(thread.environmentId, parentId));
    }
    const from = thread.delegatedFrom;
    if (from == null) return undefined;
    const parent = byKey.get(keyOf(from.environmentId, from.threadId));
    return parent?.archivedAt === null ? parent : undefined;
  };
  return new Map(
    [...byKey].map(([key, thread]) => {
      const seen = new Set<SpacedThread>();
      let current = thread;
      let parent = parentOf(current);
      while (parent !== undefined && !seen.has(parent)) {
        seen.add(current);
        current = parent;
        parent = parentOf(current);
      }
      return [key, instanceAgentSpace(threadAgentInstanceId(current))] as const;
    }),
  );
}

export function filterThreadsByAgentSpace<T extends SpacedThread>(
  threads: ReadonlyArray<T>,
  space: AgentSpace,
): ReadonlyArray<T> {
  if (space === "both") return threads;
  const spaces = resolveThreadAgentSpaces(threads);
  return threads.filter((thread) => spaces.get(keyOf(thread.environmentId, thread.id)) === space);
}

/** The agent of `space` the user last wrote to on a machine, if any. */
export function lastUsedInstanceIdInSpace(
  threads: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      "environmentId" | "lineage" | "latestUserMessageAt" | "modelSelection" | "runtime"
    >
  >,
  environmentId: EnvironmentId,
  space: ThreadAgentSpace,
): ProviderInstanceId | null {
  let latest: { readonly at: string; readonly instanceId: ProviderInstanceId } | null = null;
  for (const thread of threads) {
    const at = thread.latestUserMessageAt;
    if (at === null || thread.environmentId !== environmentId) continue;
    if (!isListedThreadLineage(thread.lineage) || (latest !== null && at <= latest.at)) continue;
    const instanceId = threadAgentInstanceId(thread);
    if (instanceAgentSpace(instanceId) === space) latest = { at, instanceId };
  }
  return latest?.instanceId ?? null;
}
