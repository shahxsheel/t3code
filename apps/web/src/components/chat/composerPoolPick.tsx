import { useAtomValue } from "@effect/atom-react";
import {
  poolPickProblem,
  poolPickProblemCopy,
  withMachineLabel,
  type PoolPickProblem,
} from "@t3tools/client-runtime/agent-pool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { isPooledInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSelectableModel } from "@t3tools/shared/model";
import { useGT } from "gt-react";
import { ArrowRightLeftIcon, TriangleAlertIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { agentPoolEnvironment } from "../../state/agentPool";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { getDisplayModelName } from "./providerIconUtils";

type PickedModel = { readonly instanceId: ModelSelection["instanceId"]; readonly model: string };

/** The first picked model of another machine that went away or is about to, if any. */
export function usePoolPickProblem(input: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  /** What the next message would use, and what runs now. */
  readonly picks: ReadonlyArray<PickedModel | null>;
}): ReadonlyArray<PoolPickProblem | null> {
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(input.environmentId),
    (config) => config?.environment.capabilities.agentPool === true,
  );
  const pooled = input.picks.some((pick) => pick !== null && isPooledInstanceId(pick.instanceId));
  const status = useEnvironmentQuery(
    pooled && supported
      ? agentPoolEnvironment.status({ environmentId: input.environmentId, input: {} })
      : null,
  );
  if (!pooled || input.entries.length === 0) return input.picks.map(() => null);
  const providers = input.entries.map((entry) => ({ ...entry.snapshot, enabled: entry.enabled }));
  return input.picks.map((pick) =>
    pick === null
      ? null
      : poolPickProblem({
          instanceId: pick.instanceId,
          model: pick.model,
          providers,
          formerAgents: status.data?.formerAgents ?? [],
        }),
  );
}

/** Says why the picked model can't be used, or that it is about to go. */
export function usePoolPickBannerItem(input: {
  readonly problem: PoolPickProblem | null;
  readonly blocks: boolean;
  readonly resolve: MessageResolver;
  readonly onChoose: () => void;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const { problem, resolve } = input;
  if (problem === null) return null;
  const copy = poolPickProblemCopy(problem, resolve);
  const stillRunning = problem.kind === "ending" && !input.blocks;
  return {
    id: "pool-pick",
    variant: "warning",
    icon: <TriangleAlertIcon />,
    title: stillRunning
      ? gt`${{ machine: problem.machineLabel ?? "" }} will stop sharing ${{ agent: problem.agentName ?? "" }} when this task finishes`
      : copy.title,
    ...(stillRunning
      ? {}
      : {
          description: copy.hint,
          actions: (
            <Button size="xs" variant="ghost" onClick={input.onChoose}>
              {problem.kind === "agent" ? gt`Choose agent` : gt`Choose model`}
            </Button>
          ),
        }),
  };
}

/** While a task runs on something else than what is picked, names both. */
export function useRunningPickBannerItem(input: {
  readonly run: PickedModel | null;
  readonly next: PickedModel | null;
  /** Why `next` can't be used, which also holds the names of what is gone. */
  readonly nextProblem: PoolPickProblem | null;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly resolve: MessageResolver;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const { run, next, nextProblem, entries } = input;
  if (run === null || next === null) return null;
  const describe = (pick: PickedModel) => {
    const entry = entries.find((candidate) => candidate.instanceId === pick.instanceId);
    const slug = entry
      ? resolveSelectableModel(
          entry.snapshot.hostedOn?.driver ?? entry.driverKind,
          pick.model,
          entry.models,
        )
      : null;
    const model = entry?.models.find((candidate) => candidate.slug === slug);
    const name = model ? getDisplayModelName(model) : pick.model;
    return {
      entry,
      slug: slug ?? pick.model,
      name,
      label: withMachineLabel(name, entry?.snapshot),
    };
  };
  const running = describe(run);
  let picked = describe(next);
  if (run.instanceId === next.instanceId && running.slug === picked.slug) return null;
  if (nextProblem !== null) {
    const { modelName, machineLabel } = nextProblem;
    picked = {
      ...picked,
      name: modelName,
      label: machineLabel === null ? modelName : `${modelName} · ${machineLabel}`,
    };
  }
  // Two accounts on one machine can name a model alike. A pooled account's name says where it is.
  const label = (side: typeof running) =>
    running.label === picked.label && side.entry
      ? `${side.entry.displayName} · ${side.entry.machineLabel ? side.name : side.label}`
      : side.label;
  return {
    id: "running-pick",
    variant: "default",
    icon: <ArrowRightLeftIcon />,
    title: gt`Running now: ${{ model: label(running) }}`,
    description: gt`Next message: ${{ model: label(picked) }}`,
  };
}

/** The run the next message would follow. */
export const activeRunSelection = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  activeRunId: string | null | undefined,
): PickedModel | null => runs.find((run) => run.id === activeRunId)?.modelSelection ?? null;
