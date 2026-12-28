import { useAtomValue } from "@effect/atom-react";
import { poolSignInProvider, withSharedModels } from "@t3tools/client-runtime/agent-pool";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolSharedModel, PoolStatus } from "@t3tools/contracts/agentPool";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT } from "gt-react";
import { Fragment, useRef, useState } from "react";

import { agentPoolEnvironment } from "../../../state/agentPool";
import type { EnvironmentPresentation } from "../../../state/environments";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Checkbox } from "../../ui/checkbox";
import {
  ProviderAuthenticationSection,
  type ProviderSignInCommands,
} from "../ProviderAuthenticationSection";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { poolAgentRowId } from "./PoolDiagram";
import { usePoolCommand } from "./usePoolCommand";

/** The pool keeps its own sign-in per agent, apart from the one in Providers. */
const POOL_SIGN_IN: ProviderSignInCommands = {
  state: agentPoolEnvironment.authState,
  start: agentPoolEnvironment.startAuth,
  respond: agentPoolEnvironment.respondAuth,
  complete: agentPoolEnvironment.completeAuth,
  cancel: agentPoolEnvironment.cancelAuth,
  signOut: agentPoolEnvironment.signOut,
};

type ShareableAgent = PoolStatus["shareableAgents"][number];

export function PoolShareSection({
  environment,
  pool,
  providers,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const canShare = useAtomValue(agentPoolEnvironment.setSharedModels.permissionAtom(environmentId));
  const save = usePoolCommand(agentPoolEnvironment.setSharedModels);
  const saved = pool.members.find((member) => member.self)?.sharedModels ?? [];
  // Each save replaces the whole list, so ticks made while one is out build on each other.
  const [draft, setDraft] = useState<ReadonlyArray<PoolSharedModel> | null>(null);
  const inFlight = useRef(0);
  const shared = draft ?? saved;
  const share = (next: ReadonlyArray<PoolSharedModel>) => {
    setDraft(next);
    inFlight.current += 1;
    void save(
      { environmentId, input: { models: [...next] } },
      gt`Could not change what this machine shares`,
    ).then(() => {
      inFlight.current -= 1;
      if (inFlight.current === 0) setDraft(null);
    });
  };
  return (
    <SettingsSection
      id="agent-pool-shared"
      title={gt`Shared from this machine`}
      description={gt`Other machines can use what you tick. Each agent needs a second sign-in: the pool's is kept apart, so agents working for other machines can never touch your own.`}
    >
      {pool.shareableAgents.length === 0 ? (
        <SettingsRow
          title={gt`Nothing to share yet`}
          description={gt`No agent on this machine can be shared. Turn one on in Providers, such as Claude Code or Codex.`}
        />
      ) : (
        pool.shareableAgents.map((agent) => {
          const provider = providers.find(
            (candidate) =>
              candidate.instanceId === agent.instanceId && candidate.hostedOn === undefined,
          );
          return provider === undefined ? null : (
            <SharedAgent
              key={agent.instanceId}
              environment={environment}
              agent={agent}
              provider={provider}
              shared={shared}
              canShare={canShare}
              onShare={share}
            />
          );
        })
      )}
    </SettingsSection>
  );
}

function SharedAgent({
  environment,
  agent,
  provider,
  shared,
  canShare,
  onShare,
}: {
  readonly environment: EnvironmentPresentation;
  readonly agent: ShareableAgent;
  readonly provider: ServerProvider;
  readonly shared: ReadonlyArray<PoolSharedModel>;
  readonly canShare: boolean;
  readonly onShare: (next: ReadonlyArray<PoolSharedModel>) => void;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const canSignIn = useAtomValue(agentPoolEnvironment.startAuth.permissionAtom(environmentId));
  const { instanceId } = agent;
  const name = resolveProviderInstanceDisplayName(provider);
  const ticked = new Set<string>(
    shared.filter((held) => held.instanceId === instanceId).map((held) => held.model),
  );
  const slugs = provider.models.map((model) => model.slug);
  const all = slugs.length > 0 && slugs.every((slug) => ticked.has(slug));
  const reason = agent.blockedBy?.reason ?? null;
  const account = poolSignInProvider(provider, agent.blockedBy);
  // A blocked agent can still be taken back.
  const canTick = (isTicked: boolean) => canShare && (reason === null || isTicked);
  return (
    <Fragment>
      <SettingsRow
        id={poolAgentRowId(instanceId)}
        title={
          <label className="flex min-w-0 items-center gap-2.5">
            <Checkbox
              aria-label={gt`Share every model of ${{ agent: name }}`}
              checked={all}
              indeterminate={!all && ticked.size > 0}
              disabled={!canTick(ticked.size > 0) || slugs.length === 0}
              onCheckedChange={(checked) =>
                onShare(withSharedModels(shared, instanceId, slugs, checked && reason === null))
              }
            />
            <ProviderInstanceIcon
              driverKind={provider.driver}
              displayName={name}
              accentColor={provider.accentColor}
              size="compact"
            />
            <span className="min-w-0 wrap-anywhere">{name}</span>
          </label>
        }
        status={
          agent.blockedBy === null ? undefined : (
            <span className="text-warning-foreground wrap-anywhere">
              {reason === "signed_out" ? (
                <T>Sign in for the pool to share it.</T>
              ) : (
                agent.blockedBy.message
              )}
            </span>
          )
        }
      >
        {slugs.length === 0 ? null : (
          <div className="grid gap-x-4 gap-y-2 pb-2 ps-7 sm:grid-cols-2">
            {provider.models.map((model) => (
              <label key={model.slug} className="flex min-w-0 items-center gap-2 text-sm">
                <Checkbox
                  checked={ticked.has(model.slug)}
                  disabled={!canTick(ticked.has(model.slug))}
                  onCheckedChange={(checked) =>
                    onShare(withSharedModels(shared, instanceId, [model.slug], checked))
                  }
                />
                <span className="min-w-0 wrap-anywhere">{model.name}</span>
              </label>
            ))}
          </div>
        )}
      </SettingsRow>
      {canSignIn && account !== null ? (
        <ProviderAuthenticationSection
          environmentId={environmentId}
          environmentLabel={label}
          instanceId={instanceId}
          provider={account}
          readOnly={false}
          commands={POOL_SIGN_IN}
          title={gt`Pool sign-in for ${{ agent: name }}`}
          signOutQuestion={gt`Sign ${{ agent: name }} out of the pool on ${{ machine: label }}? Threads on other machines stop using it. Your own sign-in stays.`}
          // While setup is missing the machine can't check the pool's sign-in.
          signOutWhenUnknown
          signedOutText={gt`Not signed in for the pool yet.`}
        />
      ) : null}
    </Fragment>
  );
}
