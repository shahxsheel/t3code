import { useAtomValue } from "@effect/atom-react";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentQuery } from "../../../state/query";
import { usePoolEnvironment } from "./poolPage";

/** The shared setup as one environment holds it, read again as other machines change it. */
export function usePoolSetup(environmentId: EnvironmentId) {
  const { pool, label, error } = usePoolEnvironment(environmentId);
  const canManage = useAtomValue(agentPoolEnvironment.editSetup.permissionAtom(environmentId));
  const setup = useEnvironmentQuery(
    pool !== null && canManage
      ? revisionedQuery(
          agentPoolEnvironment.setup({ environmentId, input: {} }),
          pool.setupRevision,
        )
      : null,
  );
  return {
    label,
    pool,
    canManage,
    entries: setup.data?.setup,
    error: error ?? setup.error,
    refresh: setup.refresh,
  };
}
