import { useAtomValue } from "@effect/atom-react";
import {
  emptyPoolDepartureWatch,
  poolDepartureTitle,
  watchPoolDepartures,
} from "@t3tools/client-runtime/agent-pool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { agentPoolEnvironment } from "../state/agentPool";
import { useEnvironmentConnected, useEnvironmentIdentities } from "../state/environments";
import { useEnvironmentQuery } from "../state/query";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "../state/server";
import { toastManager } from "./ui/toast";
import { stackedThreadToast } from "./ui/toastHelpers";

/** Says when another machine takes back an agent or model this one was using. */
export function PoolDepartureToasts() {
  const environments = useEnvironmentIdentities();
  return environments.map(({ environmentId }) => (
    <EnvironmentPoolDepartures key={environmentId} environmentId={environmentId} />
  ));
}

function EnvironmentPoolDepartures({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentPool === true,
  );
  const connected = useEnvironmentConnected(environmentId);
  const status = useEnvironmentQuery(
    supported ? agentPoolEnvironment.status({ environmentId, input: {} }) : null,
  ).data;
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const watch = useRef(emptyPoolDepartureWatch);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- raises toasts for changes in the pool status the server streams
  useEffect(() => {
    const next = watchPoolDepartures(watch.current, {
      connected,
      status,
      providers: providers ?? [],
    });
    watch.current = next.watch;
    for (const departure of next.departures) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: poolDepartureTitle(departure, m),
          description: m(msg("Your picks stay as they are until you choose another.")),
          data: { hideCopyButton: true },
        }),
      );
    }
  }, [connected, status, providers, m]);

  return null;
}
