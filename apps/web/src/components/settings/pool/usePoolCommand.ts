import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "gt-react";

import { useAtomCommand } from "../../../state/use-atom-command";
import { toastManager } from "../../ui/toast";

/** Runs a pool command, and says why in a toast when it is refused. Null then. */
export function usePoolCommand<A, E, W>(command: AtomCommand<W, A, E>) {
  const m = useMessages();
  const run = useAtomCommand(command, { reportFailure: false });
  return async (value: W, failureTitle: string): Promise<AtomCommandResult<A, E> | null> => {
    const result = await run(value);
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: atomCommandFailureMessage(result, m),
      });
    }
    return null;
  };
}
