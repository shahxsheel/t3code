import { useAtomValue } from "@effect/atom-react";
import {
  formatPoolInvite,
  machineJoinedSince,
  parsePoolInvite,
} from "@t3tools/client-runtime/agent-pool";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolInvite, PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { agentPoolEnvironment } from "../../state/agentPool.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { copyText } from "../../platform/native.ts";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { usePoolCommand, usePoolEnvironment } from "./agentPool.ts";

type Member = PoolStatus["members"][number];

export function AgentPoolScreen() {
  const m = useMessages();
  const params = (useRoute().params ?? {}) as NonNullable<SettingsRoutes["AgentPool"]>;
  const { selectedTargets, availableTargets } = useSettingsScopeFilter();
  const environmentId = params.environmentId;
  const targets =
    environmentId === undefined
      ? selectedTargets
      : availableTargets.filter((target) => target.environmentId === environmentId);
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(msg("Agent pool"))} projects={false} />
      <SettingsPage>
        {targets.length === 0 ? (
          <Note>
            {availableTargets.length === 0
              ? m(msg("No connected environments."))
              : m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : (
          targets.map((target) => (
            <PoolEnvironment
              key={target.environmentId}
              environmentId={target.environmentId}
              label={target.label}
              showLabel={targets.length > 1}
            />
          ))
        )}
      </SettingsPage>
    </View>
  );
}

function PoolEnvironment(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showLabel: boolean;
}) {
  const m = useMessages();
  const { environmentId, label, showLabel } = props;
  const { presentation, supported, data: pool, error, refresh } = usePoolEnvironment(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  if (presentation === null || presentation.serverConfig === null) {
    return <Note>{m(msg("Connecting…"))}</Note>;
  }
  if (!supported) {
    return (
      <GroupedSection title={showLabel ? label : m(msg("Agent pool"))}>
        <TextBlock
          title={m(msg("Agent pools need an update"))}
          lines={[m(msg`Update T3 Code on ${{ environment: label }} to use one.`)]}
        />
      </GroupedSection>
    );
  }
  if (error !== null) {
    return (
      <GroupedSection title={showLabel ? label : m(msg("Agent pool"))}>
        <TextBlock title={m(msg("Could not load the agent pool"))} lines={[error]} />
        <ActionRow icon="arrow.clockwise" title={m(msg("Retry"))} onPress={refresh} />
      </GroupedSection>
    );
  }
  if (pool === null) return <Note>{m(msg("Loading…"))}</Note>;
  if (pool.poolId == null) {
    return <PoolJoinSection environmentId={environmentId} label={label} showLabel={showLabel} />;
  }
  return (
    <>
      <PoolMachineSection
        environmentId={environmentId}
        label={label}
        pool={pool}
        showLabel={showLabel}
      />
      <PoolMembersSection environmentId={environmentId} pool={pool} providers={providers} />
      <PoolLinks environmentId={environmentId} />
    </>
  );
}

function PoolJoinSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly showLabel: boolean;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const canJoin = useAtomValue(agentPoolEnvironment.join.permissionAtom(props.environmentId));
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [busy, setBusy] = useState(false);
  return (
    <GroupedSection
      title={props.showLabel ? props.label : m(msg("Agent pool"))}
      footer={
        canJoin
          ? m(
              msg(
                "In a pool, your machines can use agents signed in on each other, each on its own project. Nothing is shared until you tick it.",
              ),
            )
          : m(msg("This connection can't change the agent pool."))
      }
    >
      <TextBlock title={m(msg`${{ machine: props.label }} isn't in an agent pool`)} lines={[]} />
      {canJoin ? (
        <>
          <ActionRow
            icon="plus.circle"
            title={m(msg("Start a pool"))}
            busy={busy}
            busyTitle={m(msg("Starting…"))}
            disabled={busy}
            onPress={() => {
              setBusy(true);
              void join(
                { environmentId: props.environmentId, input: { invite: null } },
                m(msg("Could not start the pool")),
              ).then(() => setBusy(false));
            }}
          />
          <ActionRow
            icon="square.and.pencil"
            title={m(msg("Join with invite"))}
            disabled={busy}
            onPress={() => navigation.push("AgentPoolJoin", { environmentId: props.environmentId })}
          />
        </>
      ) : null}
    </GroupedSection>
  );
}

export function AgentPoolJoinScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolJoin"];
  const navigation = useNavigation();
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const invite = parsePoolInvite(text);
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={m(msg("Join an agent pool"))}
          footer={m(
            msg(
              "On a machine already in the pool, create an invite and paste it here. Join only a pool of your own machines.",
            ),
          )}
          problem={
            text.trim() !== "" && invite === null ? m(msg("That isn't a pool invite.")) : undefined
          }
        >
          <FieldRow
            placeholder={m(msg("Invite"))}
            defaultValue=""
            multiline
            verbatim
            disabled={busy}
            onChange={setText}
          />
        </GroupedSection>
        <GroupedSection>
          <ActionRow
            icon="person.badge.plus"
            title={busy ? m(msg("Joining…")) : m(msg("Join"))}
            busy={busy}
            disabled={busy || invite === null}
            onPress={() => {
              if (invite === null) return;
              setBusy(true);
              void join(
                { environmentId, input: { invite } },
                m(msg("Could not join the pool")),
              ).then((joined) => {
                setBusy(false);
                if (joined && navigation.isFocused()) navigation.goBack();
              });
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

function PoolMachineSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pool: PoolStatus;
  readonly showLabel: boolean;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const { environmentId, label, pool } = props;
  const canLeave = useAtomValue(agentPoolEnvironment.leave.permissionAtom(environmentId));
  const canInvite = useAtomValue(agentPoolEnvironment.createInvite.permissionAtom(environmentId));
  const leave = usePoolCommand(agentPoolEnvironment.leave);
  const createInvite = usePoolCommand(agentPoolEnvironment.createInvite);
  const cancelInvite = usePoolCommand(agentPoolEnvironment.cancelInvite);
  const [created, setCreated] = useState<{
    readonly invite: PoolInvite;
    /** Who was in the pool when it was made. */
    readonly members: PoolStatus["members"];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const joined = created === null ? null : machineJoinedSince(created.members, pool.members);
  const invite = joined === null ? (created?.invite ?? null) : null;
  const until =
    invite === null
      ? ""
      : new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(new Date(invite.expiresAt));
  return (
    <GroupedSection
      title={props.showLabel ? label : m(msg("Agent pool"))}
      footer={
        canLeave
          ? m(msg("Leaving stops it sharing its agents and using other machines'."))
          : m(msg("This connection can't change the agent pool."))
      }
    >
      <TextBlock title={m(msg`${{ machine: label }} is in a pool`)} lines={[]} />
      {canInvite && joined !== null ? (
        <Note>{m(msg`${{ machine: joined.label }} joined.`)}</Note>
      ) : null}
      {canInvite ? (
        invite === null ? (
          <ActionRow
            icon="envelope"
            title={m(msg("Create invite"))}
            busy={busy}
            disabled={busy || !pool.hasAddress}
            {...(pool.hasAddress
              ? {
                  line: m(
                    msg(
                      "An invite lets one machine in and works for 10 minutes. Any machine in the pool can invite another.",
                    ),
                  ),
                }
              : {
                  problem: m(
                    msg(
                      "Other machines can't reach this one. On it, turn on network access or T3 Connect in Sharing & access, or set up Tailscale.",
                    ),
                  ),
                })}
            onPress={() => {
              setBusy(true);
              // Another machine's invite may be the one that was used, leaving ours open.
              if (created !== null) {
                void cancelInvite(
                  { environmentId, input: { code: created.invite.code } },
                  m(msg("Could not cancel the invite")),
                );
              }
              void createInvite(
                { environmentId, input: {} },
                m(msg("Could not create an invite")),
              ).then((result) => {
                setBusy(false);
                if (result?._tag === "Success") {
                  setCreated({ invite: result.value, members: pool.members });
                }
              });
            }}
          />
        ) : (
          <>
            <TextBlock lines={[formatPoolInvite(invite)]} />
            <Note>
              {m(msg`Treat it like a password. It works once, until ${{ time: until }}.`)}
            </Note>
            <ActionRow
              icon="doc.on.doc"
              title={m(msg("Copy invite"))}
              onPress={() => copyText(formatPoolInvite(invite))}
            />
            <ActionRow
              icon="xmark"
              title={m(msg("Cancel invite"))}
              onPress={() => {
                const current = invite;
                setCreated(null);
                void cancelInvite(
                  { environmentId, input: { code: current.code } },
                  m(msg("Could not cancel the invite")),
                );
              }}
            />
          </>
        )
      ) : null}
      {canLeave ? (
        <ActionRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Leave pool"))}
          destructive
          onPress={() => {
            void confirm({
              title: m(msg("Leave the agent pool?")),
              message: m(
                msg`This removes the pool's sign-ins and the project copies kept on ${{ machine: label }}. Unused invites stop working. Joining again takes a new invite.`,
              ),
              confirmText: m(msg("Leave pool")),
              destructive: true,
            }).then((ok) => {
              if (!ok) return;
              setCreated(null);
              void leave({ environmentId, input: {} }, m(msg("Could not leave the pool")));
            });
          }}
        />
      ) : null}
    </GroupedSection>
  );
}

function PoolMembersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const m = useMessages();
  const canRemove = useAtomValue(
    agentPoolEnvironment.removeMember.permissionAtom(props.environmentId),
  );
  const remove = usePoolCommand(agentPoolEnvironment.removeMember);
  return (
    <GroupedSection title={m(msg("Machines"))}>
      {props.pool.members.map((member) => (
        <MemberRow
          key={member.environmentId}
          member={member}
          providers={props.providers}
          canRemove={canRemove && !member.self}
          onRemove={() => {
            void confirm({
              title: m(msg`Remove ${{ machine: member.label }} from the pool?`),
              message: m(
                msg(
                  "It loses the pool, and no machine uses its agents. This is final until it joins again with a new invite.",
                ),
              ),
              confirmText: m(msg("Remove machine")),
              destructive: true,
            }).then((ok) => {
              if (!ok) return;
              void remove(
                {
                  environmentId: props.environmentId,
                  input: { environmentId: member.environmentId },
                },
                m(msg("Could not remove the machine")),
              );
            });
          }}
        />
      ))}
    </GroupedSection>
  );
}

function MemberRow(props: {
  readonly member: Member;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
}) {
  const m = useMessages();
  const { member } = props;
  const badges = [
    member.self
      ? m(msg("This machine"))
      : member.online
        ? m(msg({ context: "a machine that can be reached now" })`Online`)
        : m(msg({ context: "a machine that can't be reached now" })`Offline`),
    ...(member.encrypted === false ? [m(msg("Not encrypted"))] : []),
  ];
  return (
    <>
      <GroupedRow
        title={member.label}
        subtitle={[badges.join(" · "), memberShares(member, props.providers, m)].join("\n")}
        subtitleLines={0}
      />
      {props.canRemove ? (
        <ActionRow
          icon="minus.circle"
          title={m(msg("Remove"))}
          destructive
          onPress={props.onRemove}
        />
      ) : null}
    </>
  );
}

function memberShares(
  member: Member,
  providers: ReadonlyArray<ServerProvider>,
  m: ReturnType<typeof useMessages>,
) {
  if (member.sharedModels.length === 0) return m(msg("Shares nothing yet."));
  const byAgent = Map.groupBy(member.sharedModels, (shared) => shared.instanceId);
  return [...byAgent]
    .map(([instanceId, models]) => {
      const provider = providers.find((candidate) =>
        member.self
          ? candidate.hostedOn === undefined && candidate.instanceId === instanceId
          : candidate.hostedOn?.environmentId === member.environmentId &&
            candidate.hostedOn.instanceId === instanceId,
      );
      const agent = provider
        ? resolveProviderInstanceDisplayName({
            instanceId,
            driver: provider.hostedOn?.driver ?? provider.driver,
            displayName: provider.displayName,
          })
        : instanceId;
      const names = models
        .map(({ model }) => provider?.models.find(({ slug }) => slug === model)?.name ?? model)
        .join(", ");
      return `${agent}: ${names}`;
    })
    .join("\n");
}

function PoolLinks(props: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  return (
    <GroupedSection>
      <GroupedRow
        icon="square.grid.2x2"
        title={m(msg("Shared from this machine"))}
        chevron
        onPress={() => navigation.push("AgentPoolShare", { environmentId: props.environmentId })}
      />
      <GroupedRow
        icon="text.alignleft"
        title={m(msg("Shared setup"))}
        chevron
        onPress={() => navigation.push("AgentPoolSetup", { environmentId: props.environmentId })}
      />
      <GroupedRow
        icon="doc"
        title={m(msg("Files Git ignores"))}
        chevron
        onPress={() =>
          navigation.push("AgentPoolIgnoredFilesSettings", { environmentId: props.environmentId })
        }
      />
    </GroupedSection>
  );
}
