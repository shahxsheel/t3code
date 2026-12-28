import { useAtomValue } from "@effect/atom-react";
import { poolBusyCopy, poolTaskAge } from "@t3tools/client-runtime/agent-pool-sharing";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  PoolPendingChange,
  PoolStatus,
  PoolTask,
  PoolWhenBusy,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useNowMinute } from "../../../hooks/useNowMinute";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentQuery } from "../../../state/query";
import { providersIgnoringCheckedAtAtom } from "../../../state/server";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { usePoolCommand } from "./usePoolCommand";

/** A change on this machine that can take an agent away from another one. */
export type PoolChange = PoolPendingChange;

export type PoolChangeOutcome = "done" | "waiting" | "cancelled" | "failed";

/**
 * Makes pool changes without stopping anyone's task unasked: where one is running, the user picks
 * between waiting, stopping it and not changing anything. Render `dialog` somewhere that stays.
 */
export function usePoolChange(environmentId: EnvironmentId) {
  const setSharedModels = usePoolCommand(agentPoolEnvironment.setSharedModels);
  const setEnabled = usePoolCommand(agentPoolEnvironment.setEnabled);
  const leave = usePoolCommand(agentPoolEnvironment.leave);
  const removeMember = usePoolCommand(agentPoolEnvironment.removeMember);
  const signOut = usePoolCommand(agentPoolEnvironment.signOutWhenIdle);
  const [question, setQuestion] = useState<{
    readonly change: PoolChange;
    readonly tasks: ReadonlyArray<PoolTask>;
    readonly answer: (whenBusy: "wait" | "stop" | null) => void;
  } | null>(null);

  const send = (change: PoolChange, whenBusy: PoolWhenBusy, failureTitle: string) => {
    switch (change.kind) {
      case "sharing": {
        const { models, taskLimits } = change;
        return setSharedModels(
          { environmentId, input: { models, taskLimits, whenBusy } },
          failureTitle,
        );
      }
      case "off":
        return setEnabled({ environmentId, input: { enabled: false, whenBusy } }, failureTitle);
      case "leave":
        return leave({ environmentId, input: { whenBusy } }, failureTitle);
      case "remove_member":
        return removeMember(
          { environmentId, input: { environmentId: change.environmentId, whenBusy } },
          failureTitle,
        );
      case "sign_out":
        return signOut(
          { environmentId, input: { instanceId: change.instanceId, whenBusy } },
          failureTitle,
        );
    }
  };

  const outcomeOf = (result: Awaited<ReturnType<typeof send>>): PoolChangeOutcome =>
    result?._tag !== "Success" ? "failed" : result.value.outcome === "waiting" ? "waiting" : "done";

  const run = async (change: PoolChange, failureTitle: string): Promise<PoolChangeOutcome> => {
    const first = await send(change, "ask", failureTitle);
    if (first?._tag !== "Success" || first.value.outcome !== "busy") return outcomeOf(first);
    const whenBusy = await new Promise<"wait" | "stop" | null>((answer) =>
      setQuestion({ change, tasks: first.value.tasks, answer }),
    );
    setQuestion(null);
    return whenBusy === null ? "cancelled" : outcomeOf(await send(change, whenBusy, failureTitle));
  };

  return {
    run,
    /** For a change that already waits: makes it now, stopping the tasks. */
    stopNow: async (change: PoolChange, failureTitle: string) =>
      outcomeOf(await send(change, "stop", failureTitle)),
    dialog:
      question === null ? null : (
        <PoolBusyDialog
          environmentId={environmentId}
          kind={question.change.kind}
          tasks={question.tasks}
          onAnswer={question.answer}
        />
      ),
  };
}

/** The agent and model of a task by the names this machine knows them by. */
export function poolTaskNames(
  providers: ReadonlyArray<ServerProvider>,
  shareableAgents: PoolStatus["shareableAgents"],
  task: Pick<PoolTask, "instanceId" | "model">,
) {
  const provider = providers.find(
    (candidate) => candidate.hostedOn === undefined && candidate.instanceId === task.instanceId,
  );
  // The pool's sign-in can offer models this machine's own doesn't list.
  const models = shareableAgents.find((agent) => agent.instanceId === task.instanceId)?.models;
  return {
    agent: provider ? resolveProviderInstanceDisplayName(provider) : task.instanceId,
    model:
      (models ?? provider?.models)?.find(({ slug }) => slug === task.model)?.name ?? task.model,
  };
}

function PoolBusyDialog({
  environmentId,
  kind,
  tasks,
  onAnswer,
}: {
  readonly environmentId: EnvironmentId;
  readonly kind: PoolChange["kind"];
  readonly tasks: ReadonlyArray<PoolTask>;
  readonly onAnswer: (whenBusy: "wait" | "stop" | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const status = useEnvironmentQuery(agentPoolEnvironment.status({ environmentId, input: {} }));
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const copy = poolBusyCopy(kind, tasks.length, m);
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onAnswer(null);
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>
            <T>If you wait, no new task can start on it in the meantime.</T>
          </AlertDialogDescription>
          <ul className="grid max-h-48 gap-1 overflow-y-auto text-start text-sm">
            {tasks.map((task) => {
              const { agent, model } = poolTaskNames(
                providers,
                status.data?.shareableAgents ?? [],
                task,
              );
              const age = poolTaskAge(task.since, now, m);
              const values = { agent, model, machine: task.machineLabel, age };
              return (
                <li key={task.taskId} className="wrap-anywhere">
                  {task.state === "waiting"
                    ? gt`${values.agent}, ${values.model}, for ${values.machine}, waiting ${values.age}`
                    : gt`${values.agent}, ${values.model}, for ${values.machine}, ${values.age}`}
                </li>
              );
            })}
          </ul>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button variant="outline" onClick={() => onAnswer("wait")}>
            {copy.wait}
          </Button>
          <Button variant="destructive" onClick={() => onAnswer("stop")}>
            {copy.stop}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
