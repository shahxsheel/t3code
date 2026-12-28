import type { PoolFormerAgent, PoolStatus } from "@t3tools/contracts/agentPool";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  pooledInstanceId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  emptyPoolDepartureWatch,
  poolPickProblem,
  watchPoolDepartures,
  type PoolDepartureWatch,
} from "./agentPool.ts";

const codex = pooledInstanceId("a".repeat(20));
const model = (slug: string, name: string) => ({
  slug,
  name,
  isCustom: false,
  capabilities: null,
});
const sol = model("gpt-6-sol", "GPT-6 Sol");
const astra = model("gpt-6-astra", "GPT-6 Astra");

const provider = (models = [sol, astra], endingModels: ReadonlyArray<string> = []) => ({
  instanceId: codex,
  displayName: "Codex",
  enabled: true,
  hostedOn: {
    environmentId: EnvironmentId.make("mox"),
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    label: "mox WSL",
    online: true,
    endingModels,
  } satisfies ServerProvider["hostedOn"],
  models,
});

const former = (
  reason: PoolFormerAgent["reason"],
  models: ReadonlyArray<{ slug: string; name: string }> = [sol, astra],
): PoolFormerAgent => ({
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  name: "Codex",
  machineLabel: "mox WSL",
  models: models.map(({ slug, name }) => ({ slug, name })),
  reason,
  endedAt: "2026-12-28T12:00:00.000Z",
});

describe("poolPickProblem", () => {
  const pick = { instanceId: codex, model: sol.slug };

  it("says nothing while the model is shared, or for this machine's own agents", () => {
    expect(poolPickProblem({ ...pick, providers: [provider()], formerAgents: [] })).toBeNull();
    expect(
      poolPickProblem({
        instanceId: ProviderInstanceId.make("codex"),
        model: sol.slug,
        providers: [],
        formerAgents: [],
      }),
    ).toBeNull();
  });

  it("keeps a pick whose agent or model went away, with what it was called", () => {
    expect(
      poolPickProblem({ ...pick, providers: [], formerAgents: [former("not_shared")] }),
    ).toMatchObject({
      kind: "agent",
      reason: "not_shared",
      modelName: "GPT-6 Sol",
      machineLabel: "mox WSL",
    });
    expect(poolPickProblem({ ...pick, providers: [], formerAgents: [] })).toMatchObject({
      kind: "agent",
      reason: null,
      machineLabel: null,
    });
    expect(
      poolPickProblem({
        ...pick,
        providers: [provider([astra])],
        formerAgents: [former("not_shared", [sol])],
      }),
    ).toMatchObject({ kind: "model", modelName: "GPT-6 Sol", agentName: "Codex" });
  });

  it("takes no new work on a model that is ending", () => {
    expect(
      poolPickProblem({ ...pick, providers: [provider(undefined, [sol.slug])], formerAgents: [] }),
    ).toMatchObject({ kind: "ending", machineLabel: "mox WSL" });
  });
});

describe("watchPoolDepartures", () => {
  const status = (...formerAgents: ReadonlyArray<PoolFormerAgent>) =>
    ({ formerAgents }) as unknown as PoolStatus;
  const watch = (
    from: PoolDepartureWatch,
    next: PoolStatus,
    connected = true,
    providers = [] as ReadonlyArray<ReturnType<typeof provider>>,
  ) => watchPoolDepartures(from, { connected, status: next, providers });

  it("reports what goes while connected, not on load or reconnect", () => {
    const loaded = watch(emptyPoolDepartureWatch, status(former("off")));
    expect(loaded.departures).toEqual([]);
    const empty = watch(emptyPoolDepartureWatch, status());
    const gone = watch(empty.watch, status(former("not_shared")));
    expect(gone.departures).toMatchObject([{ models: null }]);
    expect(watch(gone.watch, status(former("not_shared"))).departures).toEqual([]);

    const offline = watch(empty.watch, status(), false);
    const stale = watch(offline.watch, offline.watch.stale!);
    expect(watch(stale.watch, status(former("not_shared"))).departures).toEqual([]);
  });

  it("names only the models when the agent stays, and skips this machine's own choices", () => {
    const empty = watch(emptyPoolDepartureWatch, status());
    expect(
      watch(empty.watch, status(former("not_shared", [sol])), true, [provider()]).departures,
    ).toMatchObject([{ models: [{ slug: sol.slug }] }]);
    expect(watch(empty.watch, status(former("self_off"))).departures).toEqual([]);
  });
});
