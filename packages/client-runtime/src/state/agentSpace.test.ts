import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { pooledInstanceId, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "@effect/vitest";

import {
  filterThreadsByAgentSpace,
  lastUsedInstanceIdInSpace,
  resolveAgentSpace,
  resolvePoolPresence,
} from "./agentSpace.ts";

const environmentId = EnvironmentId.make("env-a");
const local = ProviderInstanceId.make("codex");
const pooled = pooledInstanceId("0123456789abcdef0123");

type Thread = Parameters<typeof filterThreadsByAgentSpace>[0][number] & {
  readonly latestUserMessageAt: string | null;
};

const thread = (
  id: string,
  instanceId: ProviderInstanceId,
  input: {
    readonly parent?: string;
    readonly archived?: boolean;
    readonly delegatedFrom?: string;
    readonly at?: string;
  } = {},
) =>
  ({
    environmentId,
    id: ThreadId.make(id),
    lineage: {
      parentThreadId: input.parent === undefined ? null : ThreadId.make(input.parent),
      relationshipToParent: input.parent === undefined ? null : "subagent",
    },
    delegatedFrom:
      input.delegatedFrom === undefined
        ? null
        : { environmentId, threadId: ThreadId.make(input.delegatedFrom) },
    archivedAt: input.archived ? "2026-01-01T00:00:00Z" : null,
    modelSelection: { instanceId, model: "m" },
    runtime: null,
    latestUserMessageAt: input.at ?? null,
  }) as unknown as Thread;

describe("agent spaces", () => {
  it("files a thread under its agent, and a child under its parent", () => {
    const threads = [
      thread("mine", local),
      thread("theirs", pooled),
      thread("child-of-theirs", local, { parent: "theirs" }),
      thread("grandchild", local, { parent: "child-of-theirs" }),
      thread("task-of-mine", pooled, { delegatedFrom: "mine" }),
      // A task whose parent is archived has its own row, so its own space.
      thread("closed", local, { archived: true }),
      thread("orphan-task", pooled, { delegatedFrom: "closed" }),
    ];
    const ids = (space: "local" | "pool") =>
      filterThreadsByAgentSpace(threads, space).map((entry) => String(entry.id));
    expect(ids("pool")).toEqual(["theirs", "child-of-theirs", "grandchild", "orphan-task"]);
    expect(ids("local")).toEqual(["mine", "task-of-mine", "closed"]);
    expect(filterThreadsByAgentSpace(threads, "both")).toBe(threads);
  });

  it("shows everything without a pool and keeps the choice while a machine has not answered", () => {
    const on = { poolId: "p", enabled: true };
    const off = { poolId: "p", enabled: false };
    expect(resolvePoolPresence([null, on])).toBe("yes");
    expect(resolvePoolPresence([off, { poolId: null, enabled: true }])).toBe("no");
    expect(resolvePoolPresence([off, null])).toBe("pending");
    expect(resolveAgentSpace("pool", "no")).toBe("both");
    expect(resolveAgentSpace("pool", "pending")).toBe("pool");
  });

  it("finds the pooled agent last written to", () => {
    const other = pooledInstanceId("ffffffffffffffffffff");
    const threads = [
      thread("old", pooled, { at: "2026-01-01T00:00:00Z" }),
      thread("new", other, { at: "2026-02-01T00:00:00Z" }),
      thread("newest-local", local, { at: "2026-03-01T00:00:00Z" }),
    ];
    expect(lastUsedInstanceIdInSpace(threads, environmentId, "pool")).toBe(other);
    expect(lastUsedInstanceIdInSpace(threads, EnvironmentId.make("env-b"), "pool")).toBeNull();
  });
});
