import { useAtomValue } from "@effect/atom-react";
import { poolSignInProvider } from "@t3tools/client-runtime/agent-pool";
import {
  applyPoolSharingDraft,
  draftPoolModels,
  draftPoolTaskLimit,
  EMPTY_POOL_SHARING_DRAFT,
  poolAgentLoad,
  poolOwnTaskCount,
  poolSharingBase,
  poolSharingChangeCount,
  poolTaskAge,
  type PoolSharing,
  type PoolSharingDraft,
} from "@t3tools/client-runtime/agent-pool-sharing";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolStatus, PoolTask } from "@t3tools/contracts/agentPool";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useBlocker } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../../confirmDialog";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useQuietThreadShells } from "../../../state/entities";
import type { EnvironmentPresentation } from "../../../state/environments";
import { textDirection } from "../../../textDirection";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../../ui/number-field";
import {
  ProviderAuthenticationSection,
  type ProviderSignInCommands,
} from "../ProviderAuthenticationSection";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { poolAgentRowId } from "./PoolDiagram";
import { poolTaskNames, type usePoolChange } from "./usePoolChange";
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
type PoolChanges = ReturnType<typeof usePoolChange>;

/** The unsaved ticks and limits. Leaving the page or switching machine asks before losing them. */
export function usePoolSharingDraft(pool: PoolStatus, changes: PoolChanges) {
  const gt = useGT();
  const [draft, setDraft] = useState<PoolSharingDraft>(EMPTY_POOL_SHARING_DRAFT);
  const [saving, setSaving] = useState(false);
  const base = poolSharingBase(pool);
  const count = poolSharingChangeCount(base, draft);
  const sharing = applyPoolSharingDraft(base, draft);
  const unsaved = pool.enabled && count > 0;
  useBlocker({
    shouldBlockFn: async ({ current, next }) => {
      const machine = (location: typeof current) =>
        (location.search as { readonly machine?: string }).machine;
      if (!unsaved) return false;
      if (current.pathname === next.pathname && machine(current) === machine(next)) return false;
      return !(await (requestConfirmDialog(
        gt`Leave without saving? Your changes to what this machine shares are lost.`,
        { variant: "destructive" },
      ) ?? Promise.resolve(false)));
    },
    enableBeforeUnload: () => unsaved,
  });
  const discard = () => setDraft(EMPTY_POOL_SHARING_DRAFT);
  return {
    sharing,
    count,
    saving,
    discard,
    tick: (
      instanceId: ShareableAgent["instanceId"],
      models: ReadonlyArray<string>,
      shared: boolean,
    ) => setDraft((held) => draftPoolModels(held, base, instanceId, models, shared)),
    limit: (instanceId: ShareableAgent["instanceId"], max: number | null) =>
      setDraft((held) => draftPoolTaskLimit(held, base, instanceId, max)),
    save: async () => {
      setSaving(true);
      const outcome = await changes.run(
        { kind: "sharing", ...sharing },
        gt`Could not change what this machine shares`,
      );
      setSaving(false);
      if (outcome === "done" || outcome === "waiting") discard();
    },
  };
}

type PoolDraft = ReturnType<typeof usePoolSharingDraft>;

/** Stays at the bottom of the page while there is something to save. */
export function PoolSaveBar({ draft }: { readonly draft: PoolDraft }) {
  const gt = useGT();
  const { count, saving } = draft;
  if (count === 0) return null;
  return (
    <div className="sticky bottom-0 z-40 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-border bg-popover px-4 py-3 text-popover-foreground shadow-lg/10">
      <p role="status" className="text-sm font-medium">
        {gt`${plural({ count }, { one: "1 unsaved change", other: part`${{ count }} unsaved changes` })}`}
      </p>
      <div className="ms-auto flex gap-2">
        <Button size="sm" variant="ghost" disabled={saving} onClick={draft.discard}>
          <T>Discard</T>
        </Button>
        <Button size="sm" disabled={saving} onClick={() => void draft.save()}>
          {saving ? <T>Saving…</T> : <T>Save changes</T>}
        </Button>
      </div>
    </div>
  );
}

export function PoolShareSection({
  environment,
  pool,
  providers,
  changes,
  draft,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly changes: PoolChanges;
  readonly draft: PoolDraft;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const canShare = useAtomValue(agentPoolEnvironment.setSharedModels.permissionAtom(environmentId));
  const threads = useQuietThreadShells();
  return (
    <SettingsSection
      id="agent-pool-shared"
      title={gt`Shared from this machine`}
      description={gt`Other machines can use what you tick, once saved. Each agent needs a second sign-in: the pool's is kept apart, so agents working for other machines can never touch your own.`}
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
              providers={providers}
              sharing={draft.sharing}
              savedLimit={
                pool.taskLimits.find((limit) => limit.instanceId === agent.instanceId)?.max ?? null
              }
              tasks={pool.tasks.filter((task) => task.instanceId === agent.instanceId)}
              yours={poolOwnTaskCount(threads, environmentId, agent.instanceId)}
              canShare={canShare && !draft.saving}
              changes={changes}
              draft={draft}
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
  providers,
  sharing,
  savedLimit,
  tasks,
  yours,
  canShare,
  changes,
  draft,
}: {
  readonly environment: EnvironmentPresentation;
  readonly agent: ShareableAgent;
  readonly provider: ServerProvider;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly sharing: PoolSharing;
  /** The limit in force, which the running count is against. */
  readonly savedLimit: number | null;
  readonly tasks: ReadonlyArray<PoolTask>;
  readonly yours: number;
  readonly canShare: boolean;
  readonly changes: PoolChanges;
  readonly draft: PoolDraft;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, label } = environment;
  const canSignIn = useAtomValue(agentPoolEnvironment.startAuth.permissionAtom(environmentId));
  const { instanceId } = agent;
  const name = resolveProviderInstanceDisplayName(provider);
  const ticked = new Set<string>(
    sharing.models.filter((held) => held.instanceId === instanceId).map((held) => held.model),
  );
  // The pool's sign-in can offer other models than this machine's own does.
  const models = agent.models ?? provider.models;
  const slugs = models.map((model) => model.slug);
  const sharedCount = slugs.filter((slug) => ticked.has(slug)).length;
  const total = slugs.length;
  const all = total > 0 && sharedCount === total;
  const reason = agent.blockedBy?.reason ?? null;
  const account = poolSignInProvider(provider, agent.blockedBy);
  // A blocked agent can still be taken back.
  const canTick = (isTicked: boolean) => canShare && (reason === null || isTicked);
  const load = poolAgentLoad({ tasks, limit: savedLimit, yours }, m);
  const max = sharing.taskLimits.find((limit) => limit.instanceId === instanceId)?.max ?? null;
  return (
    <Collapsible>
      <div
        id={poolAgentRowId(instanceId)}
        tabIndex={-1}
        className="flex items-start gap-3 px-3 py-3 outline-none sm:px-4"
      >
        <span className="flex h-5 shrink-0 items-center">
          <Checkbox
            aria-label={gt`Share every model of ${{ agent: name }}`}
            checked={all}
            indeterminate={!all && ticked.size > 0}
            disabled={!canTick(ticked.size > 0) || total === 0}
            onCheckedChange={(checked) => draft.tick(instanceId, slugs, checked && reason === null)}
          />
        </span>
        <CollapsibleTrigger className="group flex min-w-0 flex-1 items-start gap-2.5 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
          <span className="flex h-5 shrink-0 items-center">
            <ProviderInstanceIcon
              driverKind={provider.driver}
              displayName={name}
              accentColor={provider.accentColor}
              size="compact"
            />
          </span>
          <span className="grid min-w-0 flex-1 gap-1">
            <span className="flex flex-wrap items-baseline gap-x-3 text-sm">
              <span className="min-w-0 font-medium wrap-anywhere">{name}</span>
              <span className="text-xs text-muted-foreground">
                {gt`${{ sharedCount }} of ${{ total }} shared`}
              </span>
              {load === null ? null : (
                <span className="text-xs font-medium text-foreground">{load}</span>
              )}
            </span>
            {agent.blockedBy === null ? null : (
              <span className="flex items-start gap-1.5 text-xs text-warning-foreground">
                <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 wrap-anywhere">
                  {reason === "signed_out" ? (
                    <T>Sign in for the pool to share it.</T>
                  ) : (
                    agent.blockedBy.message
                  )}
                </span>
              </span>
            )}
          </span>
          <ChevronDownIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-180 motion-reduce:transition-none"
          />
        </CollapsibleTrigger>
      </div>
      <CollapsiblePanel>
        <div className="border-t border-border/50">
          {total === 0 ? null : (
            <div className="grid gap-x-4 gap-y-2 px-3 py-3 ps-10 sm:grid-cols-2 sm:ps-11">
              {models.map((model) => (
                <label key={model.slug} className="flex min-w-0 items-center gap-2 text-sm">
                  <Checkbox
                    checked={ticked.has(model.slug)}
                    disabled={!canTick(ticked.has(model.slug))}
                    onCheckedChange={(checked) => draft.tick(instanceId, [model.slug], checked)}
                  />
                  <span className="min-w-0 wrap-anywhere">{model.name}</span>
                </label>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-3 ps-10 sm:ps-11">
            <div className="min-w-48 flex-1">
              <p className="text-sm font-medium">
                <T>Pool tasks at a time</T>
              </p>
              <p className="text-xs text-muted-foreground">
                <T>More wait their turn. Your own tasks don't count. Leave empty for no limit.</T>
              </p>
            </div>
            <div className="w-32">
              <NumberField
                size="sm"
                min={1}
                format={{ maximumFractionDigits: 0 }}
                value={max}
                disabled={!canShare}
                onValueChange={(value) =>
                  draft.limit(instanceId, value === null ? null : Math.max(1, Math.round(value)))
                }
              >
                <NumberFieldGroup>
                  <NumberFieldDecrement aria-label={gt`Lower the limit`} />
                  <NumberFieldInput
                    aria-label={gt`Pool tasks at a time for ${{ agent: name }}`}
                    placeholder={gt`No limit`}
                  />
                  <NumberFieldIncrement aria-label={gt`Raise the limit`} />
                </NumberFieldGroup>
              </NumberField>
            </div>
          </div>
          {tasks.length === 0 ? null : (
            <RunningTasks
              environmentId={environmentId}
              providers={providers}
              agent={agent}
              tasks={tasks}
            />
          )}
          {canSignIn && account !== null ? (
            <div className="border-t border-border/50">
              <ProviderAuthenticationSection
                environmentId={environmentId}
                environmentLabel={label}
                instanceId={instanceId}
                provider={account}
                readOnly={false}
                commands={POOL_SIGN_IN}
                title={gt`Pool sign-in for ${{ agent: name }}`}
                signOutQuestion={gt`Sign ${{ agent: name }} out of the pool on ${{ machine: label }}? Other machines can't use it until you sign in again. Your own sign-in stays.`}
                onSignOut={async () =>
                  (await changes.run({ kind: "sign_out", instanceId }, gt`Could not sign out`)) ===
                  "done"
                }
                // While setup is missing the machine can't check the pool's sign-in.
                signOutWhenUnknown
                signedOutText={gt`Not signed in for the pool yet.`}
              />
            </div>
          ) : null}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

/** Other machines' tasks on one agent, by machine, each with a way to stop it. */
function RunningTasks({
  environmentId,
  providers,
  agent,
  tasks,
}: {
  readonly environmentId: EnvironmentPresentation["environmentId"];
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly agent: ShareableAgent;
  readonly tasks: ReadonlyArray<PoolTask>;
}) {
  const gt = useGT();
  const m = useMessages();
  const canStop = useAtomValue(agentPoolEnvironment.stopTask.permissionAtom(environmentId));
  const stop = usePoolCommand(agentPoolEnvironment.stopTask);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const machines = [...Map.groupBy(tasks, (task) => task.environmentId)];
  return (
    <div className="grid gap-3 border-t border-border/50 px-3 py-3 ps-10 sm:ps-11">
      {machines.map(([machineId, held]) => {
        const machine = held[0]?.machineLabel ?? "";
        return (
          <div key={machineId} className="grid gap-1">
            <p dir={textDirection(machine)} className="text-xs font-medium wrap-anywhere">
              {machine}
            </p>
            <ul className="grid gap-1">
              {held.map((task) => {
                const { model } = poolTaskNames(providers, [agent], task);
                const age = poolTaskAge(task.since, now, m);
                return (
                  <li key={task.taskId} className="flex items-center justify-between gap-3">
                    <span className="min-w-0 text-sm text-muted-foreground wrap-anywhere">
                      {task.state === "waiting"
                        ? gt`${{ model }}, waiting ${{ age }}`
                        : gt`${{ model }}, running ${{ age }}`}
                    </span>
                    {canStop ? (
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={gt`Stop ${{ model }} for ${{ machine }}`}
                        onClick={() =>
                          void stop(
                            { environmentId, input: { taskId: task.taskId } },
                            gt`Could not stop the task`,
                          )
                        }
                      >
                        <T context="verb, stop a running task">Stop</T>
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </div>
  );
}
