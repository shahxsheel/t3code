import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { withSharedModels } from "@t3tools/client-runtime/agent-pool";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolSharedModel, PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { SettingsSection } from "../components/SettingsSection";
import { PoolNote, PoolPage, usePoolCommand, usePoolEnvironment } from "./poolPage";
import { PoolSignIn } from "./PoolSignIn";

type ShareableAgent = PoolStatus["shareableAgents"][number];

/** What this machine shares with the pool, with the pool's sign-in for each agent. */
export function SettingsAgentPoolShareRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const { label, pool, error, providers } = usePoolEnvironment(environmentId);
  return (
    <PoolPage title={gt`Shared from this machine`}>
      {pool === null ? (
        <PoolNote>{error ?? gt`Loading…`}</PoolNote>
      ) : (
        <SharedAgents
          environmentId={environmentId}
          label={label}
          pool={pool}
          providers={providers}
        />
      )}
    </PoolPage>
  );
}

function SharedAgents(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { environmentId, label, pool, providers } = props;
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
    <>
      <PoolNote>
        {gt`Other machines can use what you tick. Each agent needs a second sign-in: the pool's is kept apart, so agents working for other machines can never touch your own.`}
      </PoolNote>
      {pool.shareableAgents.length === 0 ? (
        <SettingsSection>
          <ListRowLayout
            label={gt`Nothing to share yet`}
            description={gt`Install and turn on Claude Code in Providers to share it.`}
          />
        </SettingsSection>
      ) : (
        pool.shareableAgents.map((agent) => {
          const provider = providers.find(
            (candidate) =>
              candidate.instanceId === agent.instanceId && candidate.hostedOn === undefined,
          );
          return provider === undefined ? null : (
            <SharedAgent
              key={agent.instanceId}
              environment={{ environmentId, label }}
              agent={agent}
              provider={provider}
              shared={shared}
              canShare={canShare}
              onShare={share}
            />
          );
        })
      )}
    </>
  );
}

function SharedAgent(props: {
  readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly agent: ShareableAgent;
  readonly provider: ServerProvider;
  readonly shared: ReadonlyArray<PoolSharedModel>;
  readonly canShare: boolean;
  readonly onShare: (next: ReadonlyArray<PoolSharedModel>) => void;
}) {
  const gt = useGT();
  const { agent, provider, shared } = props;
  const { instanceId } = agent;
  const name = resolveProviderInstanceDisplayName(provider);
  const ticked = new Set<string>(
    shared.filter((held) => held.instanceId === instanceId).map((held) => held.model),
  );
  const slugs = provider.models.map((model) => model.slug);
  const all = slugs.length > 0 && slugs.every((slug) => ticked.has(slug));
  const reason = agent.blockedBy?.reason ?? null;
  // A blocked agent can still be taken back.
  const canTick = (isTicked: boolean) => props.canShare && (reason === null || isTicked);
  return (
    <>
      <SettingsSection
        title={name}
        separated
        problem={
          agent.blockedBy === null
            ? undefined
            : reason === "signed_out"
              ? gt`Sign in for the pool to share it.`
              : agent.blockedBy.message
        }
      >
        <ListToggleRow
          label={gt`Share every model of ${{ agent: name }}`}
          value={all}
          disabled={!canTick(ticked.size > 0) || slugs.length === 0}
          onValueChange={(checked) =>
            props.onShare(withSharedModels(shared, instanceId, slugs, checked && reason === null))
          }
        />
        {provider.models.map((model) => (
          <ListToggleRow
            key={model.slug}
            label={model.name}
            value={ticked.has(model.slug)}
            disabled={!canTick(ticked.has(model.slug))}
            onValueChange={(checked) =>
              props.onShare(withSharedModels(shared, instanceId, [model.slug], checked))
            }
          />
        ))}
      </SettingsSection>
      <PoolSignIn environment={props.environment} agent={agent} provider={provider} />
    </>
  );
}
