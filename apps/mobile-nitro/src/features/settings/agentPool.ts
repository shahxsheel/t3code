import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../i18n/messages.ts";
import { agentPoolEnvironment } from "../../state/agentPool.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { showAlert } from "../../ui/uikit.ts";

const NO_STATUS = Atom.make(AsyncResult.initial()).pipe(Atom.withLabel("nitro:agent-pool:none"));

/** Runs a pool command, and says why when it is refused. Null then. */
export function usePoolCommand<A, E, W>(command: AtomCommand<W, A, E>) {
  const m = useMessages();
  return async (value: W, failureTitle: string): Promise<AtomCommandResult<A, E> | null> => {
    const result = await runAtomCommand(appAtomRegistry, command, value);
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      await showAlert(failureTitle, atomCommandFailureMessage(result, m));
    }
    return null;
  };
}

export function usePoolQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    refresh,
  };
}

export function usePoolStatus(environmentId: EnvironmentId | null, supported: boolean) {
  return usePoolQuery(
    environmentId !== null && supported
      ? agentPoolEnvironment.status({ environmentId, input: {} })
      : NO_STATUS,
  );
}

export function usePoolEnvironment(environmentId: EnvironmentId) {
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const supported = presentation?.serverConfig?.environment.capabilities.agentPool === true;
  const status = usePoolStatus(environmentId, supported);
  return { presentation, supported, ...status };
}
