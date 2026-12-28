import { useAtomValue } from "@effect/atom-react";
import { CommonActions, type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  formatPoolInvite,
  machineJoinedSince,
  parsePoolInvite,
} from "@t3tools/client-runtime/agent-pool";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolInvite, PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";
import { useEffectEvent, useLayoutEffect, useState } from "react";
import { Share, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { useFormattingLocale } from "../../../i18n/formattingLocale";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { useSettingsEnvironmentMenu } from "../components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "../components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "../settings-environment-filter";
import { pushSettingsPage } from "../settings-navigation";
import { PoolIgnoredFilesSection } from "./PoolIgnoredFilesSection";
import { PoolNote, PoolPage, usePoolCommand } from "./poolPage";

type Member = PoolStatus["members"][number];

/** Settings → Agent pool, for every environment the Settings filter shows. */
export function SettingsAgentPoolRouteScreen({
  route,
}: StaticScreenProps<{ readonly scope?: EnvironmentId | "all" } | undefined>) {
  const gt = useGT();
  const navigation = useNavigation();
  const menu = useSettingsEnvironmentMenu({ projects: false });
  const { availableTargets, selectedTargets, selectAll, selectOnly } =
    useSettingsEnvironmentFilter();
  const scope = route.params?.scope;
  const applyScope = useEffectEvent((opened: EnvironmentId | "all") => {
    if (opened === "all") selectAll();
    else selectOnly(opened);
    // Unfolding mounts the page anew, which must not undo a later pick in the filter.
    navigation.dispatch(CommonActions.setParams({ scope: undefined }));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the link that opened the page sets the filter every Settings page shares
  useLayoutEffect(() => {
    if (scope !== undefined) applyScope(scope);
  }, [scope]);
  return (
    <PoolPage title={gt`Agent pool`} menus={[menu]}>
      {selectedTargets.length === 0 ? (
        <PoolNote>
          {availableTargets.length === 0
            ? gt`No connected environments.`
            : gt`Use the filter above to select a connected environment.`}
        </PoolNote>
      ) : (
        selectedTargets.map((environment) => (
          <PoolEnvironment
            key={environment.environmentId}
            environment={environment}
            showLabel={selectedTargets.length > 1}
          />
        ))
      )}
    </PoolPage>
  );
}

function PoolEnvironment(props: {
  readonly environment: SettingsTarget;
  readonly showLabel: boolean;
}) {
  const gt = useGT();
  const { environmentId, label, serverConfig } = props.environment;
  const supported = serverConfig.environment.capabilities.agentPool === true;
  const status = useEnvironmentQuery(
    supported ? agentPoolEnvironment.status({ environmentId, input: {} }) : null,
  );
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const title = props.showLabel ? label : gt`Agent pool`;
  const pool = status.data;
  if (pool?.poolId != null) {
    return (
      <>
        <PoolMachineSection environmentId={environmentId} label={label} title={title} pool={pool} />
        <PoolMembersSection environmentId={environmentId} pool={pool} providers={providers} />
        <PoolLinks environmentId={environmentId} />
        <PoolIgnoredFilesSection environmentId={environmentId} pool={pool} />
      </>
    );
  }
  if (!supported) {
    return (
      <SettingsSection title={title}>
        <ListRowLayout
          label={gt`Agent pools need an update`}
          description={gt`Update T3 Code on ${{ environment: label }} to use one.`}
        />
      </SettingsSection>
    );
  }
  if (status.error !== null) {
    return (
      <SettingsSection title={title} separated>
        <ListRowLayout label={gt`Could not load the agent pool`} description={status.error} />
        <ListActionRow icon="arrow.clockwise" label={gt`Retry`} onPress={status.refresh} />
      </SettingsSection>
    );
  }
  if (pool === null) {
    return (
      <SettingsSection title={title}>
        <ListRowLayout label={gt`Loading…`} />
      </SettingsSection>
    );
  }
  return <PoolJoinSection environmentId={environmentId} label={label} title={title} />;
}

function PoolLinks({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <SettingsSection separated>
      <ListRow
        icon="square.grid.2x2"
        label={gt`Shared from this machine`}
        onPress={() => pushSettingsPage(navigation, "SettingsAgentPoolShare", { environmentId })}
      />
      <ListRow
        icon="text.alignleft"
        label={gt`Shared setup`}
        onPress={() => pushSettingsPage(navigation, "SettingsAgentPoolSetup", { environmentId })}
      />
    </SettingsSection>
  );
}

function PoolJoinSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly title: string;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const canJoin = useAtomValue(agentPoolEnvironment.join.permissionAtom(environmentId));
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [busy, setBusy] = useState(false);
  return (
    <SettingsSection
      title={props.title}
      separated
      footer={
        canJoin
          ? gt`In a pool, your machines can use agents signed in on each other, each on its own project. Nothing is shared until you tick it.`
          : gt`This connection can't change the agent pool.`
      }
    >
      <ListRowLayout label={gt`${{ machine: props.label }} isn't in an agent pool`} />
      {canJoin ? (
        <ListActionRow
          icon="plus"
          label={gt`Start a pool`}
          loading={busy}
          onPress={() => {
            setBusy(true);
            void join(
              { environmentId, input: { invite: null } },
              gt`Could not start the pool`,
            ).then(() => setBusy(false));
          }}
        />
      ) : null}
      {canJoin ? (
        <ListActionRow
          icon="square.and.pencil"
          label={gt`Join with invite`}
          disabled={busy}
          onPress={() => navigation.navigate("SettingsAgentPoolJoin", { environmentId })}
        />
      ) : null}
    </SettingsSection>
  );
}

export function SettingsAgentPoolJoinRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const canJoin = useAtomValue(agentPoolEnvironment.join.permissionAtom(environmentId));
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const invite = parsePoolInvite(text);
  return (
    <PoolPage
      title={gt`Join an agent pool`}
      confirm={
        canJoin
          ? {
              label: gt`Join`,
              disabled: invite === null,
              loading: busy,
              onPress: () => {
                if (invite === null || busy) return;
                setBusy(true);
                void join({ environmentId, input: { invite } }, gt`Could not join the pool`).then(
                  (joined) => {
                    setBusy(false);
                    if (joined && navigation.isFocused()) navigation.goBack();
                  },
                );
              },
            }
          : undefined
      }
    >
      <SettingsSection
        problem={text.trim() !== "" && invite === null ? gt`That isn't a pool invite.` : undefined}
        footer={
          canJoin
            ? gt`On a machine already in the pool, create an invite and paste it here. Join only a pool of your own machines.`
            : gt`This connection can't change the agent pool.`
        }
      >
        <ListInputRow
          accessibilityLabel={gt`Invite`}
          placeholder={gt`Invite`}
          keyboard="verbatim"
          multiline
          disabled={busy || !canJoin}
          value={text}
          onChangeText={setText}
        />
      </SettingsSection>
    </PoolPage>
  );
}

function PoolMachineSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly title: string;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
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
  return (
    <>
      <SettingsSection
        title={props.title}
        separated
        footer={
          canLeave
            ? gt`Leaving stops it sharing its agents and using other machines'.`
            : gt`This connection can't change the agent pool.`
        }
      >
        <ListRowLayout label={gt`${{ machine: label }} is in a pool`} />
        {canLeave ? (
          <ListActionRow
            icon="xmark.circle"
            tone="danger"
            label={gt`Leave pool`}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Leave the agent pool?`,
                message: gt`This removes the pool's sign-ins and the project copies kept on ${{ machine: label }}. Unused invites stop working. Joining again takes a new invite.`,
                confirmText: gt`Leave pool`,
                destructive: true,
                onConfirm: () => {
                  setCreated(null);
                  void leave({ environmentId, input: {} }, gt`Could not leave the pool`);
                },
              })
            }
          />
        ) : null}
      </SettingsSection>
      {canInvite ? (
        <SettingsSection
          title={gt`Invite another machine`}
          separated
          problem={
            pool.hasAddress
              ? undefined
              : gt`Other machines can't reach this one. In Connections on it, turn on network access, Tailscale or T3 Connect.`
          }
          footer={gt`An invite lets one machine in and works for 10 minutes. Any machine in the pool can invite another.`}
        >
          {joined === null ? null : (
            <ListRowLayout label={gt`${{ machine: joined.label }} joined.`} />
          )}
          {invite === null ? (
            <ListActionRow
              icon="person.badge.plus"
              label={gt`Create invite`}
              disabled={!pool.hasAddress}
              loading={busy}
              onPress={() => {
                setBusy(true);
                // Another machine's invite may be the one that was used, leaving ours open.
                if (created !== null) {
                  void cancelInvite(
                    { environmentId, input: { code: created.invite.code } },
                    gt`Could not cancel the invite`,
                  );
                }
                void createInvite(
                  { environmentId, input: {} },
                  gt`Could not create an invite`,
                ).then((result) => {
                  setBusy(false);
                  if (result?._tag === "Success") {
                    setCreated({ invite: result.value, members: pool.members });
                  }
                });
              }}
            />
          ) : (
            <InviteRows
              environmentId={environmentId}
              invite={invite}
              onClose={(unused) => {
                setCreated(null);
                if (unused) {
                  void cancelInvite(
                    { environmentId, input: { code: invite.code } },
                    gt`Could not cancel the invite`,
                  );
                }
              }}
            />
          )}
        </SettingsSection>
      ) : null}
    </>
  );
}

function InviteRows(props: {
  readonly environmentId: EnvironmentId;
  readonly invite: PoolInvite;
  /** `unused` while the invite could still let a machine in. */
  readonly onClose: (unused: boolean) => void;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const nowMs = useVisibleSecondClock(true);
  const text = formatPoolInvite(props.invite);
  const expiresAt = Date.parse(props.invite.expiresAt);
  const expired = toServerClock(props.environmentId, nowMs) >= expiresAt;
  if (expired) {
    return (
      <>
        <ListRowLayout label={gt`This invite has expired.`} />
        <ListActionRow icon="xmark" label={gt`Close`} onPress={() => props.onClose(false)} />
      </>
    );
  }
  const until = new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(new Date(expiresAt));
  return (
    <>
      <View className="gap-2 px-4 py-3">
        <Text selectable numberOfLines={4} className="font-mono text-sm text-foreground">
          {text}
        </Text>
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Treat it like a password. It works once, until ${{ time: until }}.`}
        </Text>
      </View>
      <ListActionRow
        icon="doc.on.doc"
        label={gt`Copy invite`}
        onPress={() => copyTextWithHaptic(text, { target: "agent pool invite" })}
      />
      <ListActionRow
        icon="square.and.arrow.up"
        label={gt`Share invite`}
        // The rejection is dropped: it could repeat the invite.
        onPress={() => void Share.share({ message: text }).catch(() => undefined)}
      />
      <ListActionRow icon="xmark" label={gt`Cancel invite`} onPress={() => props.onClose(true)} />
    </>
  );
}

function PoolMembersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const { environmentId } = props;
  const canRemove = useAtomValue(agentPoolEnvironment.removeMember.permissionAtom(environmentId));
  const remove = usePoolCommand(agentPoolEnvironment.removeMember);
  const shares = useMemberShares(props.providers);
  return (
    <SettingsSection title={gt`Machines`} separated>
      {props.pool.members.map((member) => {
        const badges = [
          member.self
            ? gt`This machine`
            : member.online
              ? gt({ context: "a machine that can be reached now" })`Online`
              : gt({ context: "a machine that can't be reached now" })`Offline`,
          ...(member.encrypted === false ? [gt`Not encrypted`] : []),
        ];
        return (
          <ListRowLayout
            key={member.environmentId}
            label={member.label}
            description={[badges.join(" · "), ...shares(member)].join("\n")}
            accessory={
              canRemove && !member.self ? (
                <ControlPill
                  variant="pill"
                  label={gt`Remove`}
                  onPress={() =>
                    void Dialog.confirm({
                      title: gt`Remove ${{ machine: member.label }} from the pool?`,
                      message: gt`It loses the pool, and no machine uses its agents. This is final until it joins again with a new invite.`,
                      confirmText: gt`Remove machine`,
                      destructive: true,
                      onConfirm: () =>
                        void remove(
                          { environmentId, input: { environmentId: member.environmentId } },
                          gt`Could not remove the machine`,
                        ),
                    })
                  }
                />
              ) : null
            }
          />
        );
      })}
    </SettingsSection>
  );
}

/** "Claude: Opus 4.6, Sonnet 4.6", as far as this environment knows their names. */
function useMemberShares(providers: ReadonlyArray<ServerProvider>) {
  const gt = useGT();
  return (member: Member): ReadonlyArray<string> => {
    if (member.sharedModels.length === 0) return [gt`Shares nothing yet.`];
    const byAgent = Map.groupBy(member.sharedModels, (shared) => shared.instanceId);
    return [...byAgent].map(([instanceId, models]) => {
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
    });
  };
}
