import { useAtomValue } from "@effect/atom-react";
import { poolSignInProvider } from "@t3tools/client-runtime/agent-pool";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";

import { agentPoolEnvironment } from "../../../state/agentPool";
import { ProviderAccount, type ProviderSignInCommands } from "../ProviderAccount";

/** The pool keeps its own sign-in per agent, apart from the one in Providers. */
const POOL_SIGN_IN: ProviderSignInCommands = {
  state: agentPoolEnvironment.authState,
  start: agentPoolEnvironment.startAuth,
  respond: agentPoolEnvironment.respondAuth,
  complete: agentPoolEnvironment.completeAuth,
  cancel: agentPoolEnvironment.cancelAuth,
  signOut: agentPoolEnvironment.signOut,
};

export function PoolSignIn(props: {
  readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly agent: PoolStatus["shareableAgents"][number];
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const { environmentId, label } = props.environment;
  const canSignIn = useAtomValue(agentPoolEnvironment.startAuth.permissionAtom(environmentId));
  const account = poolSignInProvider(props.provider, props.agent.blockedBy);
  if (!canSignIn || account === null) return null;
  const name = resolveProviderInstanceDisplayName(props.provider);
  return (
    <ProviderAccount
      environment={props.environment}
      provider={account}
      commands={POOL_SIGN_IN}
      title={gt`Pool sign-in for ${{ agent: name }}`}
      signOutQuestion={gt`Sign ${{ agent: name }} out of the pool on ${{ machine: label }}? Threads on other machines stop using it. Your own sign-in stays.`}
      // While setup is missing the machine can't check the pool's sign-in.
      signOutWhenUnknown
      signedOutText={gt`Not signed in for the pool yet.`}
      always
    />
  );
}
