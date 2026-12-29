import { useAtomValue } from "@effect/atom-react";
import { poolSignInProvider, withSharedModels } from "@t3tools/client-runtime/agent-pool";
import {
  providerBrandDriver,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolSharedModel, PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { agentPoolEnvironment } from "../../state/agentPool.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { GroupedRow } from "../../ui/Grouped.tsx";
import { Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import { usePoolCommand, usePoolEnvironment } from "./agentPool.ts";
import { ProviderAccount, type ProviderSignInCommands } from "./ProvidersScreen.tsx";

const POOL_SIGN_IN: ProviderSignInCommands = {
  state: agentPoolEnvironment.authState,
  start: agentPoolEnvironment.startAuth,
  respond: agentPoolEnvironment.respondAuth,
  complete: agentPoolEnvironment.completeAuth,
  cancel: agentPoolEnvironment.cancelAuth,
  signOut: agentPoolEnvironment.signOut,
};

export function AgentPoolShareScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolShare"];
  const { presentation, data: pool } = usePoolEnvironment(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  if (presentation === null || pool === null || pool.poolId == null) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{m(msg("Loading…"))}</Note>
        </SettingsPage>
      </View>
    );
  }
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <ShareBody
          environmentId={environmentId}
          label={presentation.entry.target.label}
          pool={pool}
          providers={providers}
        />
      </SettingsPage>
    </View>
  );
}

function ShareBody(props: {
  readonly environmentId: SettingsRoutes["AgentPoolShare"]["environmentId"];
  readonly label: string;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const m = useMessages();
  const canShare = useAtomValue(
    agentPoolEnvironment.setSharedModels.permissionAtom(props.environmentId),
  );
  const save = usePoolCommand(agentPoolEnvironment.setSharedModels);
  const saved = props.pool.members.find((member) => member.self)?.sharedModels ?? [];
  const [draft, setDraft] = useState<ReadonlyArray<PoolSharedModel> | null>(null);
  const inFlight = useRef(0);
  const shared = draft ?? saved;
  const share = (next: ReadonlyArray<PoolSharedModel>) => {
    setDraft(next);
    inFlight.current += 1;
    void save(
      { environmentId: props.environmentId, input: { models: [...next] } },
      m(msg("Could not change what this machine shares")),
    ).then(() => {
      inFlight.current -= 1;
      if (inFlight.current === 0) setDraft(null);
    });
  };
  return (
    <>
      <GroupedSection
        title={m(msg("Shared from this machine"))}
        footer={m(
          msg(
            "Other machines can use what you tick. Each agent needs a second sign-in: the pool's is kept apart, so agents working for other machines can never touch your own.",
          ),
        )}
      >
        {props.pool.shareableAgents.length === 0 ? (
          <TextBlock
            title={m(msg("Nothing to share yet"))}
            lines={[
              m(
                msg(
                  "No agent on this machine can be shared. Turn one on in Providers, such as Claude Code or Codex.",
                ),
              ),
            ]}
          />
        ) : (
          props.pool.shareableAgents.map((agent) => {
            const provider = props.providers.find(
              (candidate) =>
                candidate.instanceId === agent.instanceId && candidate.hostedOn === undefined,
            );
            return provider === undefined ? null : (
              <SharedAgent
                key={agent.instanceId}
                environmentId={props.environmentId}
                label={props.label}
                agent={agent}
                provider={provider}
                shared={shared}
                canShare={canShare}
                onShare={share}
              />
            );
          })
        )}
      </GroupedSection>
    </>
  );
}

function SharedAgent(props: {
  readonly environmentId: SettingsRoutes["AgentPoolShare"]["environmentId"];
  readonly label: string;
  readonly agent: PoolStatus["shareableAgents"][number];
  readonly provider: ServerProvider;
  readonly shared: ReadonlyArray<PoolSharedModel>;
  readonly canShare: boolean;
  readonly onShare: (next: ReadonlyArray<PoolSharedModel>) => void;
}) {
  const m = useMessages();
  const canSignIn = useAtomValue(
    agentPoolEnvironment.startAuth.permissionAtom(props.environmentId),
  );
  const { instanceId } = props.agent;
  const name = resolveProviderInstanceDisplayName(props.provider);
  const ticked = new Set(
    props.shared.filter((held) => held.instanceId === instanceId).map((held) => held.model),
  );
  const slugs = props.provider.models.map((model) => model.slug);
  const all = slugs.length > 0 && slugs.every((slug) => ticked.has(slug));
  const reason = props.agent.blockedBy?.reason ?? null;
  const account = poolSignInProvider(props.provider, props.agent.blockedBy);
  const canTick = (isTicked: boolean) => props.canShare && (reason === null || isTicked);
  const blocked =
    props.agent.blockedBy === null
      ? undefined
      : reason === "signed_out"
        ? m(msg("Sign in for the pool to share it."))
        : props.agent.blockedBy.message;
  return (
    <>
      <ToggleRow
        title={name}
        {...(blocked === undefined ? {} : { description: blocked })}
        value={all || ticked.size > 0 ? (all ? true : null) : false}
        disabled={!canTick(ticked.size > 0) || slugs.length === 0}
        onChange={(checked) =>
          props.onShare(
            withSharedModels(props.shared, instanceId, slugs, checked && reason === null),
          )
        }
      />
      {slugs.map((slug) => {
        const model = props.provider.models.find((candidate) => candidate.slug === slug);
        return (
          <ToggleRow
            key={slug}
            title={model?.name ?? slug}
            value={ticked.has(slug)}
            disabled={!canTick(ticked.has(slug))}
            onChange={(checked) =>
              props.onShare(withSharedModels(props.shared, instanceId, [slug], checked))
            }
          />
        );
      })}
      {canSignIn && account !== null ? (
        <ProviderAccount
          environmentId={props.environmentId}
          environmentLabel={props.label}
          provider={account}
          commands={POOL_SIGN_IN}
          title={m(msg`Pool sign-in for ${{ agent: name }}`)}
          signOutQuestion={m(
            msg`Sign ${{ agent: name }} out of the pool on ${{ machine: props.label }}? Threads on other machines stop using it. Your own sign-in stays.`,
          )}
          signOutWhenUnknown
          signedOutText={m(msg("Not signed in for the pool yet."))}
          always
        />
      ) : null}
    </>
  );
}

export function PoolProvidersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onOpenPool: () => void;
}) {
  const m = useMessages();
  const pooled = props.providers.filter((provider) => provider.hostedOn !== undefined);
  if (pooled.length === 0) return null;
  return (
    <GroupedSection title={m(msg("From other machines"))}>
      <GroupedRow title={m(msg("Agent pool"))} chevron onPress={props.onOpenPool} />
      {pooled.map((provider) => {
        const name = resolveProviderInstanceDisplayName(provider);
        return (
          <GroupedRow
            key={provider.instanceId}
            title={name}
            subtitle={
              provider.hostedOn?.online === false
                ? m(msg`${{ machine: provider.hostedOn.label }} is offline.`)
                : provider.models.map((model) => model.name).join(", ")
            }
            accessory={
              <ProviderIcon
                driver={providerBrandDriver(provider)}
                iconUrl={provider.iconUrl}
                size={22}
              />
            }
          />
        );
      })}
    </GroupedSection>
  );
}
