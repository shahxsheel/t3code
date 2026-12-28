import { useAtomValue } from "@effect/atom-react";
import {
  formatPoolInvite,
  machineJoinedSince,
  parsePoolInvite,
} from "@t3tools/client-runtime/agent-pool";
import { poolPendingCopy } from "@t3tools/client-runtime/agent-pool-sharing";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolInvite, PoolStatus } from "@t3tools/contracts/agentPool";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../../hooks/useCopyToClipboard";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { getFormattingLocale } from "../../../i18n/runtime";
import { agentPoolEnvironment } from "../../../state/agentPool";
import type { EnvironmentPresentation } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { providersIgnoringCheckedAtAtom } from "../../../state/server";
import { textDirection } from "../../../textDirection";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "../settingsLayout";
import { useSettingsScope } from "../SettingsScopeContext";
import { PoolConfirmButton } from "./PoolConfirmButton";
import { PoolIgnoredFilesSection } from "./PoolIgnoredFiles";
import { PoolSetupSection } from "./PoolSetupSection";
import { PoolSaveBar, PoolShareSection, usePoolSharingDraft } from "./PoolShareSection";
import { usePoolChange } from "./usePoolChange";
import { usePoolCommand } from "./usePoolCommand";

type Member = PoolStatus["members"][number];

export function PoolSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      {environment === null ? (
        <SettingsSection id="agent-pool" title={gt`Agent pool`}>
          {null}
        </SettingsSection>
      ) : (
        <PoolSections key={environment.environmentId} environment={environment} />
      )}
    </SettingsPageContainer>
  );
}

function PoolSections({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const { environmentId, serverConfig } = environment;
  const supported = serverConfig?.environment.capabilities.agentPool === true;
  const status = useEnvironmentQuery(
    supported ? agentPoolEnvironment.status({ environmentId, input: {} }) : null,
  );
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const pool = status.data;
  if (pool?.poolId != null) {
    return (
      <JoinedPool key={pool.poolId} environment={environment} pool={pool} providers={providers} />
    );
  }
  return (
    <SettingsSection id="agent-pool" title={gt`Agent pool`}>
      {serverConfig === null ? (
        <SettingsRow title={gt`Connecting…`} role="status" />
      ) : !supported ? (
        <SettingsRow
          title={gt`Agent pools need an update`}
          description={gt`Update T3 Code on ${{ environment: environment.label }} to use one.`}
        />
      ) : status.error !== null ? (
        <SettingsRow
          title={gt`Could not load the agent pool`}
          description={status.error}
          control={
            <Button size="sm" variant="outline" onClick={status.refresh}>
              <T>Retry</T>
            </Button>
          }
        />
      ) : pool === null ? (
        <SettingsRow title={gt`Loading…`} role="status" />
      ) : (
        <PoolJoinRow environment={environment} />
      )}
    </SettingsSection>
  );
}

function JoinedPool({
  environment,
  pool,
  providers,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const changes = usePoolChange(environment.environmentId);
  const draft = usePoolSharingDraft(pool, changes);
  return (
    <>
      <PoolMachineSection
        environment={environment}
        pool={pool}
        providers={providers}
        changes={changes}
      />
      <PoolMembersSection environment={environment} pool={pool} providers={providers} />
      {pool.enabled ? (
        <>
          <PoolShareSection
            environment={environment}
            pool={pool}
            providers={providers}
            changes={changes}
            draft={draft}
          />
          <PoolSetupSection environment={environment} pool={pool} />
          <PoolIgnoredFilesSection environment={environment} pool={pool} />
        </>
      ) : null}
      <PoolLeaveSection environment={environment} changes={changes} />
      {pool.enabled ? <PoolSaveBar draft={draft} /> : null}
      {changes.dialog}
    </>
  );
}

function PoolJoinRow({ environment }: { readonly environment: EnvironmentPresentation }) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const canJoin = useAtomValue(agentPoolEnvironment.join.permissionAtom(environmentId));
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [joining, setJoining] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <SettingsRow
        title={gt`Use the agent pool on ${{ machine: label }}`}
        description={
          canJoin
            ? gt`In a pool, your machines can use agents signed in on each other, each on its own project. Turn it on to start a pool, or join one with an invite. Nothing is shared until you tick it.`
            : gt`This connection can't change the agent pool.`
        }
        control={
          canJoin ? (
            <div className="flex flex-wrap items-center justify-end gap-3">
              <Button size="sm" variant="outline" disabled={busy} onClick={() => setJoining(true)}>
                <T>Join with invite</T>
              </Button>
              <Switch
                aria-label={gt`Use the agent pool`}
                checked={busy}
                disabled={busy}
                onCheckedChange={() => {
                  setBusy(true);
                  void join(
                    { environmentId, input: { invite: null } },
                    gt`Could not start the pool`,
                  ).then(() => setBusy(false));
                }}
              />
            </div>
          ) : null
        }
      />
      {joining ? <JoinDialog environment={environment} onClose={() => setJoining(false)} /> : null}
    </>
  );
}

function JoinDialog({
  environment,
  onClose,
}: {
  readonly environment: EnvironmentPresentation;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const join = usePoolCommand(agentPoolEnvironment.join);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const invite = parsePoolInvite(text);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Join an agent pool</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              On a machine already in the pool, create an invite and paste it here. Join only a pool
              of your own machines.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="join-agent-pool"
            className="grid gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (invite === null) return;
              setBusy(true);
              void join(
                { environmentId: environment.environmentId, input: { invite } },
                gt`Could not join the pool`,
              ).then((joined) => {
                setBusy(false);
                if (joined) onClose();
              });
            }}
          >
            <Textarea
              aria-label={gt`Invite`}
              dir="ltr"
              rows={4}
              autoComplete="off"
              spellCheck={false}
              value={text}
              onChange={(event) => setText(event.target.value)}
            />
            {text.trim() !== "" && invite === null ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                <T>That isn't a pool invite.</T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="join-agent-pool" disabled={busy || invite === null}>
            {busy ? <T>Joining…</T> : <T>Join</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function PoolMachineSection({
  environment,
  pool,
  providers,
  changes,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly changes: ReturnType<typeof usePoolChange>;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const canToggle = useAtomValue(agentPoolEnvironment.setEnabled.permissionAtom(environmentId));
  const canInvite = useAtomValue(agentPoolEnvironment.createInvite.permissionAtom(environmentId));
  const setEnabled = usePoolCommand(agentPoolEnvironment.setEnabled);
  const createInvite = usePoolCommand(agentPoolEnvironment.createInvite);
  const cancelInvite = usePoolCommand(agentPoolEnvironment.cancelInvite);
  const [created, setCreated] = useState<{
    readonly invite: PoolInvite;
    /** Who was in the pool when it was made. */
    readonly members: PoolStatus["members"];
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toggling, setToggling] = useState(false);
  const toggle = async (enabled: boolean) => {
    setToggling(true);
    if (enabled) {
      await setEnabled({ environmentId, input: { enabled } }, gt`Could not turn the agent pool on`);
    } else if (
      (await changes.run({ kind: "off" }, gt`Could not turn the agent pool off`)) === "done"
    ) {
      // Turning it off withdraws open invites.
      setCreated(null);
    }
    setToggling(false);
  };
  const joined = created === null ? null : machineJoinedSince(created.members, pool.members);
  const invite = joined === null ? (created?.invite ?? null) : null;
  return (
    <SettingsSection id="agent-pool" title={gt`Agent pool`}>
      <SettingsRow
        title={gt`Use the agent pool on ${{ machine: label }}`}
        description={
          !canToggle
            ? gt`This connection can't change the agent pool.`
            : pool.enabled
              ? gt`On. Turning it off pauses sharing and use, and keeps this machine in the pool.`
              : gt`Off. Nothing is shared, and other machines' agents aren't offered here. This machine stays in the pool and keeps its pool sign-ins, ticked models, limits and the shared setup.`
        }
        control={
          <Switch
            aria-label={gt`Use the agent pool`}
            checked={pool.enabled}
            disabled={!canToggle || toggling}
            onCheckedChange={(checked) => void toggle(checked)}
          />
        }
      />
      {pool.enabled ? null : <PoolKeptRow pool={pool} providers={providers} />}
      {pool.pendingChange === null ? null : (
        <PoolPendingRow
          environmentId={environmentId}
          pool={pool}
          providers={providers}
          change={pool.pendingChange}
          changes={changes}
        />
      )}
      {canInvite && pool.enabled ? (
        <SettingsRow
          title={gt`Invite another machine`}
          description={gt`An invite lets one machine in and works for 10 minutes. Any machine in the pool can invite another.`}
          status={
            joined !== null ? (
              <span role="status">{gt`${{ machine: joined.label }} joined.`}</span>
            ) : pool.hasAddress ? undefined : (
              <span className="text-warning-foreground">
                <T>
                  Other machines can't reach this one. On it, turn on network access or T3 Connect
                  in Sharing & access, or set up Tailscale.
                </T>
              </span>
            )
          }
          control={
            invite === null ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !pool.hasAddress}
                onClick={() => {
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
              >
                <T>Create invite</T>
              </Button>
            ) : null
          }
        >
          {invite === null ? null : (
            <InviteDetails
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
        </SettingsRow>
      ) : null}
    </SettingsSection>
  );
}

/** What comes back when the pool is turned on again. */
function PoolKeptRow({
  pool,
  providers,
}: {
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const shared = pool.members.find((member) => member.self)?.sharedModels ?? [];
  const agents = [...Map.groupBy(shared, (model) => model.instanceId)];
  return (
    <SettingsRow
      title={gt`Shared again when it's on`}
      description={
        agents.length === 0 ? (
          <T>Nothing is ticked.</T>
        ) : (
          agents.map(([instanceId, models]) => {
            const provider = providers.find(
              (candidate) =>
                candidate.hostedOn === undefined && candidate.instanceId === instanceId,
            );
            const agent = provider ? resolveProviderInstanceDisplayName(provider) : instanceId;
            const count = models.length;
            return (
              <span key={instanceId} className="block wrap-anywhere">
                {gt`${plural(
                  { count },
                  {
                    one: part`${{ agent }}: 1 model`,
                    other: part`${{ agent }}: ${{ count }} models`,
                  },
                )}`}
              </span>
            );
          })
        )
      }
    />
  );
}

/** A change that waits for running tasks, which can be made now or given up. */
function PoolPendingRow({
  environmentId,
  pool,
  providers,
  change,
  changes,
}: {
  readonly environmentId: EnvironmentPresentation["environmentId"];
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly change: NonNullable<PoolStatus["pendingChange"]>;
  readonly changes: ReturnType<typeof usePoolChange>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canCancel = useAtomValue(
    agentPoolEnvironment.cancelPendingChange.permissionAtom(environmentId),
  );
  const cancel = usePoolCommand(agentPoolEnvironment.cancelPendingChange);
  const name =
    change.kind === "remove_member"
      ? (pool.members.find((member) => member.environmentId === change.environmentId)?.label ??
        change.environmentId)
      : change.kind === "sign_out"
        ? (providers.find(
            (provider) =>
              provider.hostedOn === undefined && provider.instanceId === change.instanceId,
          )?.displayName ?? change.instanceId)
        : "";
  return (
    <SettingsRow
      role="status"
      title={poolPendingCopy(change.kind, name, m)}
      description={gt`No new task can start on what this takes away.`}
      control={
        canCancel ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void cancel({ environmentId, input: {} }, gt`Could not cancel the change`)
              }
            >
              <T>Cancel</T>
            </Button>
            <Button
              size="sm"
              variant="destructive-outline"
              onClick={() => void changes.stopNow(change, gt`Could not stop the tasks`)}
            >
              <T>Stop now</T>
            </Button>
          </div>
        ) : null
      }
    />
  );
}

function PoolLeaveSection({
  environment,
  changes,
}: {
  readonly environment: EnvironmentPresentation;
  readonly changes: ReturnType<typeof usePoolChange>;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const canLeave = useAtomValue(agentPoolEnvironment.leave.permissionAtom(environmentId));
  if (!canLeave) return null;
  return (
    <SettingsSection id="agent-pool-leave" title={gt`Leave pool`} hideTitle>
      <SettingsRow
        title={gt`Leave pool`}
        description={gt`For good: coming back takes a new invite. To pause, turn the pool off instead.`}
        control={
          <PoolConfirmButton
            label={<T>Leave pool</T>}
            title={<T>Leave the agent pool?</T>}
            description={
              <T>
                This removes the pool's sign-ins and the project copies kept on <Var>{label}</Var>.
                Unused invites stop working. Joining again takes a new invite.
              </T>
            }
            confirmLabel={<T>Leave pool</T>}
            onConfirm={() => void changes.run({ kind: "leave" }, gt`Could not leave the pool`)}
          />
        }
      />
    </SettingsSection>
  );
}

function InviteDetails({
  invite,
  onClose,
}: {
  readonly invite: PoolInvite;
  /** `unused` while the invite could still let a machine in. */
  readonly onClose: (unused: boolean) => void;
}) {
  const gt = useGT();
  const text = formatPoolInvite(invite);
  const expired = Date.parse(`${useNowMinute()}:00Z`) >= Date.parse(invite.expiresAt);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "agent pool invite",
      unavailableMessage: msg("Clipboard API is unavailable while copying the invite."),
      failureMessage: msg("Failed to copy the invite to the clipboard."),
    },
  });
  const until = new Intl.DateTimeFormat(getFormattingLocale(), { timeStyle: "short" }).format(
    new Date(invite.expiresAt),
  );
  return (
    <div className="grid min-w-0 gap-2 py-2">
      {expired ? (
        <p role="status" className="text-sm text-muted-foreground">
          <T>This invite has expired.</T>
        </p>
      ) : (
        <>
          <code
            dir="ltr"
            className="max-h-24 min-w-0 select-all overflow-y-auto break-all rounded-md border bg-muted/40 p-2 font-mono text-xs"
          >
            {text}
          </code>
          <p className="text-xs text-muted-foreground">
            {gt`Treat it like a password. It works once, until ${{ time: until }}.`}
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {expired ? null : (
          <Button size="sm" onClick={() => copyToClipboard(text, undefined)}>
            {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            {isCopied ? <T>Copied</T> : <T>Copy invite</T>}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => onClose(!expired)}>
          {expired ? <T>Close</T> : <T>Cancel invite</T>}
        </Button>
      </div>
    </div>
  );
}

function PoolMembersSection({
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
  const canRemove = useAtomValue(agentPoolEnvironment.removeMember.permissionAtom(environmentId));
  const remove = usePoolCommand(agentPoolEnvironment.removeMember);
  return (
    <SettingsSection id="agent-pool-machines" title={gt`Machines`}>
      {pool.members.map((member) => (
        <SettingsRow
          key={member.environmentId}
          title={
            <span className="flex min-w-0 flex-wrap items-center gap-2">
              <span dir={textDirection(member.label)} className="min-w-0 wrap-anywhere">
                {member.label}
              </span>
              {member.self ? (
                <Badge variant="secondary">
                  <T>This machine</T>
                </Badge>
              ) : member.online ? (
                <Badge variant="success">
                  <T context="a machine that can be reached now">Online</T>
                </Badge>
              ) : (
                <Badge variant="secondary">
                  <T context="a machine that can't be reached now">Offline</T>
                </Badge>
              )}
              {member.encrypted === false ? (
                <Badge variant="warning">
                  <T>Not encrypted</T>
                </Badge>
              ) : null}
            </span>
          }
          description={<MemberShares member={member} providers={providers} />}
          control={
            canRemove && !member.self ? (
              <PoolConfirmButton
                label={<T>Remove</T>}
                title={
                  <T>
                    Remove <Var>{member.label}</Var> from the pool?
                  </T>
                }
                description={
                  <T>
                    It loses the pool, and no machine uses its agents. This is final until it joins
                    again with a new invite.
                  </T>
                }
                confirmLabel={<T>Remove machine</T>}
                onConfirm={() =>
                  void remove(
                    { environmentId, input: { environmentId: member.environmentId } },
                    gt`Could not remove the machine`,
                  )
                }
              />
            ) : null
          }
        />
      ))}
    </SettingsSection>
  );
}

/** "Claude: Opus 4.6, Sonnet 4.6", as far as this environment knows their names. */
function MemberShares({
  member,
  providers,
}: {
  readonly member: Member;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  if (member.sharedModels.length === 0) return <T>Shares nothing yet.</T>;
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
    return (
      <span key={instanceId} className="block wrap-anywhere">
        {agent}: {names}
      </span>
    );
  });
}
