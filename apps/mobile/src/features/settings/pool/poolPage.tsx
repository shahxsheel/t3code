import { useAtomValue } from "@effect/atom-react";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarProps } from "../../../components/ui/AppBar.types";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentPresentation } from "../../../state/presentation";
import { useEnvironmentQuery } from "../../../state/query";
import { useAtomCommand } from "../../../state/use-atom-command";
import { serverEnvironment } from "../../../state/server";
import { SettingsScreen } from "../components/SettingsScreen";

export function PoolPage(
  props: Pick<AppBarProps, "title" | "subtitle" | "menus" | "confirm" | "guardBack"> & {
    readonly children: ReactNode;
  },
) {
  const insets = useSafeAreaInsets();
  const { children, ...bar } = props;
  return (
    <SettingsScreen {...bar}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {children}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function PoolNote(props: { readonly children: ReactNode }) {
  return <Text className="px-2 text-base text-foreground-muted">{props.children}</Text>;
}

/** Runs a pool command, and says why when it is refused. Null then. */
export function usePoolCommand<A, E, W>(command: AtomCommand<W, A, E>) {
  const m = useMessages();
  const run = useAtomCommand(command, { reportFailure: false });
  return async (value: W, failureTitle: string): Promise<AtomCommandResult<A, E> | null> => {
    const result = await run(value);
    if (result._tag === "Success") return result;
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(failureTitle, atomCommandFailureMessage(result, m));
    }
    return null;
  };
}

/** One environment's pool, for a page about that environment. */
export function usePoolEnvironment(environmentId: EnvironmentId) {
  const { presentation } = useEnvironmentPresentation(environmentId);
  const supported = presentation?.serverConfig?.environment.capabilities.agentPool === true;
  const status = useEnvironmentQuery(
    supported ? agentPoolEnvironment.status({ environmentId, input: {} }) : null,
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  return {
    label: presentation?.entry.target.label ?? "",
    pool: status.data?.poolId == null ? null : status.data,
    error: status.error,
    providers,
  };
}
