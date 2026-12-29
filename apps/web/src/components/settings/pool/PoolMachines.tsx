import { useAtomValue } from "@effect/atom-react";
import type { PoolMachineAgent, PoolStatus } from "@t3tools/contracts/agentPool";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { n, part, plural, T, useGT, Var } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentMachines, type EnvironmentPresentation } from "../../../state/environments";
import { textDirection } from "../../../textDirection";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Badge } from "../../ui/badge";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { PoolConfirmButton } from "./PoolConfirmButton";
import { PoolDiagram } from "./PoolDiagram";
import { usePoolChange } from "./usePoolChange";

type Member = PoolStatus["members"][number];

export function PoolMachines({
  environment,
  pool,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const { environmentId, serverConfig } = environment;
  const saved = useEnvironmentMachines();
  const canRemove = useAtomValue(agentPoolEnvironment.removeMember.permissionAtom(environmentId));
  const change = usePoolChange(environmentId);
  // A machine this app isn't connected to has no known kind.
  const machineKinds = new Map(saved).set(
    environmentId,
    resolveEnvironmentMachineKind(serverConfig),
  );
  return (
    <SettingsSection id="agent-pool-machines" title={gt`Machines`}>
      <PoolDiagram pool={pool} machineKinds={machineKinds} />
      {pool.members.map((member) => (
        <MachineRow
          key={member.environmentId}
          member={member}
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
                  void change.run(
                    { kind: "remove_member", environmentId: member.environmentId },
                    gt`Could not remove the machine`,
                  )
                }
              />
            ) : null
          }
        />
      ))}
      {change.dialog}
    </SettingsSection>
  );
}

function MachineRow({ member, control }: { readonly member: Member; readonly control: ReactNode }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const agents = member.agents.filter((agent) => agent.models.length > 0);
  const count = member.sharedModels.length;
  const title = (
    <>
      <span dir={textDirection(member.label)} className="min-w-0 wrap-anywhere">
        {member.label}
      </span>
      {member.self ? (
        <Badge variant="secondary">
          <T>This machine</T>
        </Badge>
      ) : null}
      {member.off ? (
        <Badge variant="secondary">
          <T context="a machine with the agent pool turned off">Off</T>
        </Badge>
      ) : member.self ? null : member.online ? (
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
    </>
  );
  const expandable = count > 0 && agents.length > 0;
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <SettingsRow
        title={
          expandable ? (
            <CollapsibleTrigger className="flex min-w-0 items-start gap-2 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "mt-0.5 size-4 shrink-0 text-muted-foreground",
                  open ? "rotate-90" : "rtl:rotate-180",
                )}
              />
              <span className="flex min-w-0 flex-wrap items-center gap-2">{title}</span>
            </CollapsibleTrigger>
          ) : (
            <span className="flex min-w-0 flex-wrap items-center gap-2 ps-6">{title}</span>
          )
        }
        status={
          // A machine that is off announces nothing; its badge says why.
          member.off || (expandable && open) ? undefined : (
            <div className="ps-6">
              {count === 0 ? (
                <T>Shares nothing yet.</T>
              ) : agents.length === 0 ? (
                gt`${plural(
                  { count },
                  {
                    one: part`Shares ${n} model. Its name shows once this machine hears from it.`,
                    other: part`Shares ${n} models. Their names show once this machine hears from it.`,
                  },
                )}`
              ) : (
                <PoolModelSummary agents={agents} />
              )}
            </div>
          )
        }
        control={control}
      >
        {expandable ? (
          <CollapsiblePanel>
            <div className="grid gap-3 pt-2 pb-2 ps-6">
              {agents.map((agent) => (
                <div key={agent.instanceId} className="min-w-0">
                  <h4 className="flex min-w-0 items-center gap-2 text-xs font-medium text-foreground">
                    <AgentLogo driver={agent.driver} name={agent.name} />
                    <span className="min-w-0 wrap-anywhere">{agent.name}</span>
                    {agent.state === "unavailable" ? (
                      <Badge variant="warning">
                        <T>Can't be used now</T>
                      </Badge>
                    ) : null}
                  </h4>
                  <PoolModelList models={agent.models} />
                </div>
              ))}
            </div>
          </CollapsiblePanel>
        ) : null}
      </SettingsRow>
    </Collapsible>
  );
}

function AgentLogo({
  driver,
  name,
}: {
  readonly driver: ProviderDriverKind;
  readonly name: string;
}) {
  return <ProviderInstanceIcon driverKind={driver} displayName={name} size="compact" />;
}

export function PoolModelList({ models }: { readonly models: PoolMachineAgent["models"] }) {
  return (
    <ul className="mt-1 ps-5.5 text-xs leading-5 text-muted-foreground">
      {models.map((model) => (
        <li key={model.slug} className="wrap-anywhere">
          {model.name}
        </li>
      ))}
    </ul>
  );
}

const SUMMARY_MODELS = 3;

/** "Opus 5, Sonnet 5, Haiku 5 +13 more" */
export function PoolModelNames({ models }: { readonly models: PoolMachineAgent["models"] }) {
  const gt = useGT();
  const more = models.length - SUMMARY_MODELS;
  return (
    <span className="wrap-anywhere">
      {models
        .slice(0, SUMMARY_MODELS)
        .map((model) => model.name)
        .join(", ")}
      {more > 0 ? (
        <span className="whitespace-nowrap text-foreground"> {gt`+${{ count: more }} more`}</span>
      ) : null}
    </span>
  );
}

/** One line per agent: its logo and first few models. */
function PoolModelSummary({ agents }: { readonly agents: ReadonlyArray<PoolMachineAgent> }) {
  return (
    <ul className="grid gap-1">
      {agents.map((agent) => {
        // Two accounts of one agent share a logo, so they are named.
        const twin = agents.some((other) => other !== agent && other.driver === agent.driver);
        return (
          <li key={agent.instanceId} className="flex min-w-0 items-start gap-2">
            <span className="flex h-4 shrink-0 items-center">
              <AgentLogo driver={agent.driver} name={agent.name} />
            </span>
            <span className="min-w-0 wrap-anywhere">
              <span className={twin ? "me-2 font-medium" : "sr-only"}>{agent.name}</span>
              <PoolModelNames models={agent.models} />
              {agent.state === "unavailable" ? (
                <span className="ms-2 text-warning-foreground">
                  <T>Can't be used now</T>
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
