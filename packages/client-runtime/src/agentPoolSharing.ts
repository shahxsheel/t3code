import type {
  PoolPendingChange,
  PoolSharedModel,
  PoolStatus,
  PoolTask,
  PoolTaskLimit,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { withSharedModels } from "./agentPool.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";

/** What a machine shares, as one save sends it. */
export interface PoolSharing {
  readonly models: ReadonlyArray<PoolSharedModel>;
  readonly taskLimits: ReadonlyArray<PoolTaskLimit>;
}

/**
 * Unsaved ticks and limits, kept as edits rather than as a copy of the list, so they carry over
 * when the saved list changes underneath.
 */
export interface PoolSharingDraft {
  readonly models: ReadonlyMap<string, PoolSharedModel & { readonly shared: boolean }>;
  /** Null is "no limit". */
  readonly limits: ReadonlyMap<ProviderInstanceId, number | null>;
}

export const EMPTY_POOL_SHARING_DRAFT: PoolSharingDraft = { models: new Map(), limits: new Map() };

const modelKey = ({ instanceId, model }: PoolSharedModel) => `${instanceId}\n${model}`;
const limitOf = (sharing: PoolSharing, instanceId: ProviderInstanceId) =>
  sharing.taskLimits.find((limit) => limit.instanceId === instanceId)?.max ?? null;

/** What the edits are made against: a change that waits for tasks already counts as made. */
export function poolSharingBase(pool: PoolStatus): PoolSharing {
  if (pool.pendingChange?.kind === "sharing") return pool.pendingChange;
  return {
    models: pool.members.find((member) => member.self)?.sharedModels ?? [],
    taskLimits: pool.taskLimits,
  };
}

export function draftPoolModels(
  draft: PoolSharingDraft,
  base: PoolSharing,
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<string>,
  shared: boolean,
): PoolSharingDraft {
  const saved = new Set(base.models.map(modelKey));
  const next = new Map(draft.models);
  for (const model of models) {
    const key = modelKey({ instanceId, model });
    if (saved.has(key) === shared) next.delete(key);
    else next.set(key, { instanceId, model, shared });
  }
  return { ...draft, models: next };
}

export function draftPoolTaskLimit(
  draft: PoolSharingDraft,
  base: PoolSharing,
  instanceId: ProviderInstanceId,
  max: number | null,
): PoolSharingDraft {
  const limits = new Map(draft.limits);
  if (limitOf(base, instanceId) === max) limits.delete(instanceId);
  else limits.set(instanceId, max);
  return { ...draft, limits };
}

export function applyPoolSharingDraft(base: PoolSharing, draft: PoolSharingDraft): PoolSharing {
  let models = base.models;
  for (const { instanceId, model, shared } of draft.models.values()) {
    models = withSharedModels(models, instanceId, [model], shared);
  }
  const limits = new Map(base.taskLimits.map(({ instanceId, max }) => [instanceId, max]));
  for (const [instanceId, max] of draft.limits) {
    if (max === null) limits.delete(instanceId);
    else limits.set(instanceId, max);
  }
  return { models, taskLimits: [...limits].map(([instanceId, max]) => ({ instanceId, max })) };
}

/** Edits the saved list doesn't already agree with. */
export function poolSharingChangeCount(base: PoolSharing, draft: PoolSharingDraft): number {
  const saved = new Set(base.models.map(modelKey));
  let count = 0;
  for (const [key, edit] of draft.models) if (saved.has(key) !== edit.shared) count += 1;
  for (const [instanceId, max] of draft.limits) if (limitOf(base, instanceId) !== max) count += 1;
  return count;
}

/** This machine's own threads at work on one of its agents. A task's subagents are part of it. */
export function poolOwnTaskCount(
  threads: ReadonlyArray<Pick<EnvironmentThreadShell, "environmentId" | "runtime" | "lineage">>,
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
): number {
  return threads.filter(
    ({ environmentId: threadEnvironment, runtime, lineage }) =>
      threadEnvironment === environmentId &&
      lineage.relationshipToParent !== "subagent" &&
      runtime?.providerInstanceId === instanceId &&
      (runtime.status === "starting" ||
        runtime.status === "running" ||
        runtime.status === "waiting"),
  ).length;
}

/**
 * How busy one agent is, such as "2 from the pool, 1 yours" or "2 of 2 running, 1 waiting". Null
 * when nothing runs on it.
 */
export function poolAgentLoad(
  input: {
    /** Other machines' tasks on this agent. */
    readonly tasks: ReadonlyArray<Pick<PoolTask, "state">>;
    readonly limit: number | null;
    /** This machine's own threads working on it. */
    readonly yours: number;
  },
  resolve: M,
): string | null {
  const { tasks, limit, yours } = input;
  const running = tasks.filter((task) => task.state === "running").length;
  const waiting = tasks.length - running;
  const parts: string[] = [];
  if (limit !== null && tasks.length > 0) {
    parts.push(resolve(msg`${{ running }} of ${{ limit }} running`));
  } else if (running > 0) {
    parts.push(resolve(msg`${{ running }} from the pool`));
  }
  if (waiting > 0) parts.push(resolve(msg`${{ waiting }} waiting`));
  if (yours > 0) parts.push(resolve(msg`${{ yours }} yours`));
  return parts.length === 0 ? null : parts.join(", ");
}

/** How long a task has run or waited. */
export function poolTaskAge(since: string, now: number, resolve: M): string {
  const total = Math.floor(Math.max(0, now - Date.parse(since)) / 60_000);
  if (total < 1) return resolve(msg`under 1 min`);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (hours === 0) return resolve(msg`${{ minutes }} min`);
  return resolve(msg`${{ hours }} h ${{ minutes }} min`);
}

/** The question asked when a change would stop running tasks of other machines. */
export function poolBusyCopy(kind: PoolPendingChange["kind"], taskCount: number, resolve: M) {
  const one = taskCount === 1;
  const title = resolve(
    one ? msg`A task is using what this takes away` : msg`Tasks are using what this takes away`,
  );
  switch (kind) {
    case "sharing":
      return {
        title,
        wait: resolve(one ? msg`Save when it finishes` : msg`Save when they finish`),
        stop: resolve(one ? msg`Stop it and save` : msg`Stop them and save`),
      };
    case "off":
      return {
        title,
        wait: resolve(one ? msg`Turn off when it finishes` : msg`Turn off when they finish`),
        stop: resolve(one ? msg`Stop it and turn off` : msg`Stop them and turn off`),
      };
    case "leave":
      return {
        title,
        wait: resolve(one ? msg`Leave when it finishes` : msg`Leave when they finish`),
        stop: resolve(one ? msg`Stop it and leave` : msg`Stop them and leave`),
      };
    case "remove_member":
      return {
        title,
        wait: resolve(one ? msg`Remove when it finishes` : msg`Remove when they finish`),
        stop: resolve(one ? msg`Stop it and remove` : msg`Stop them and remove`),
      };
    case "sign_out":
      return {
        title,
        wait: resolve(one ? msg`Sign out when it finishes` : msg`Sign out when they finish`),
        stop: resolve(one ? msg`Stop it and sign out` : msg`Stop them and sign out`),
      };
  }
}

/** What a change that waits for running tasks will do. `name` is the machine or agent it is about. */
export function poolPendingCopy(kind: PoolPendingChange["kind"], name: string, resolve: M): string {
  switch (kind) {
    case "sharing":
      return resolve(msg`Your changes are saved once the running tasks finish.`);
    case "off":
      return resolve(msg`The pool turns off once the running tasks finish.`);
    case "leave":
      return resolve(msg`This machine leaves the pool once the running tasks finish.`);
    case "remove_member":
      return resolve(msg`${{ name }} is removed once the running tasks finish.`);
    case "sign_out":
      return resolve(msg`${{ name }} signs out of the pool once the running tasks finish.`);
  }
}
