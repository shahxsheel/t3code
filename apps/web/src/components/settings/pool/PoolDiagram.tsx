import { providerInstanceInitials } from "@t3tools/client-runtime/state/provider-instance-display";
import type { PoolMachineAgent, PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { n, part, plural, T, useGT } from "gt-react";
import { CheckIcon, MinusIcon, PowerOffIcon, WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

import { textDirection } from "../../../textDirection";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { EnvironmentMachineIcon } from "../../EnvironmentMachineIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { scrollToSettingsTarget } from "../settingsLayout";

type Member = PoolStatus["members"][number];
type AgentState = PoolMachineAgent["state"];

/** The row of one of this machine's agents under "Shared from this machine". */
export const poolAgentRowId = (instanceId: ProviderInstanceId) => `agent-pool-shared-${instanceId}`;

// Pixels at the default text size.
const CHIP = 32;
const TILE = 48;
const MIN_RADIUS = 58;
/** Space along the arc each logo needs. */
const CHIP_PITCH = 40;
const rem = (px: number) => `${px / 16}rem`;

export function PoolDiagram({
  pool,
  machineKinds,
}: {
  readonly pool: PoolStatus;
  readonly machineKinds: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}) {
  const gt = useGT();
  const most = Math.max(0, ...pool.members.map((member) => member.agents.length));
  // One radius for all, so the machines line up. It only grows for many agents.
  const radius = Math.max(MIN_RADIUS, Math.ceil(((most - 1) * CHIP_PITCH) / Math.PI));
  return (
    <div className="px-3 pt-4 pb-3 sm:px-4">
      <ul
        aria-label={gt`Machines in the pool and their agents`}
        className="flex flex-wrap items-start justify-center gap-x-2 gap-y-5"
      >
        {pool.members.map((member) => (
          <Machine
            key={member.environmentId}
            member={member}
            kind={machineKinds.get(member.environmentId) ?? "server"}
            radius={radius}
            pool={pool}
          />
        ))}
      </ul>
      <Legend tasks={pool.tasks.some((task) => task.state === "running")} />
    </div>
  );
}

function Machine({
  member,
  kind,
  radius,
  pool,
}: {
  readonly member: Member;
  readonly kind: EnvironmentMachineKind;
  readonly radius: number;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const offline = !member.self && !member.online;
  const away = member.off || offline;
  const width = radius * 2 + CHIP;
  const center = { x: width / 2, y: radius + CHIP / 2 };
  const count = member.agents.length;
  const step = count > 1 ? Math.min(48, 180 / (count - 1)) : 0;
  const drivers = member.agents.map((agent) => agent.driver);
  return (
    <li className="flex flex-col items-center" style={{ width: rem(width) }}>
      <div className="relative order-2 mt-1 w-full text-center">
        <p
          className="line-clamp-2 text-xs leading-4 font-semibold text-foreground wrap-anywhere"
          dir={textDirection(member.label)}
        >
          {member.label}
        </p>
        <p className="text-2xs leading-4 text-muted-foreground">
          {[
            member.self ? gt`This machine` : null,
            member.off
              ? gt({ context: "a machine with the agent pool turned off" })`Off`
              : member.self
                ? null
                : member.online
                  ? gt({ context: "a machine that can be reached now" })`Online`
                  : gt({ context: "a machine that can't be reached now" })`Offline`,
          ]
            .filter((word) => word !== null)
            .join(" · ")}
        </p>
        {count === 0 && !member.off ? (
          <p className="text-2xs leading-4 text-muted-foreground">
            {member.self ? <T>No agents</T> : <T>Agents not known yet</T>}
          </p>
        ) : null}
      </div>
      <div className="relative order-1 w-full" style={{ height: rem(center.y + TILE / 2) }}>
        <svg
          aria-hidden
          fill="none"
          className="absolute inset-0 size-full stroke-border"
          viewBox={`0 0 ${width} ${center.y + TILE / 2}`}
        >
          <path
            d={`M ${center.x - radius} ${center.y} A ${radius} ${radius} 0 0 1 ${center.x + radius} ${center.y}`}
            strokeDasharray={count === 0 || away ? "3 4" : undefined}
            strokeWidth={1.5}
          />
        </svg>
        <span
          aria-hidden
          className={cn(
            "absolute flex items-center justify-center rounded-xl border bg-muted forced-colors:border",
            away
              ? "border-dashed border-foreground/40 text-muted-foreground"
              : "border-foreground/20 text-foreground/80",
          )}
          style={{
            left: rem(center.x - TILE / 2),
            top: rem(center.y - TILE / 2),
            width: rem(TILE),
            height: rem(TILE),
          }}
        >
          <EnvironmentMachineIcon kind={kind} className="size-6" />
          {away ? (
            <span className="absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center rounded-full border border-foreground/30 bg-card text-foreground">
              {member.off ? (
                <PowerOffIcon className="size-3" />
              ) : (
                <WifiOffIcon className="size-3" />
              )}
            </span>
          ) : null}
        </span>
        {count === 0 ? null : (
          <ul aria-label={gt`Agents on ${{ machine: member.label }}`}>
            {member.agents.map((agent, index) => {
              const angle = ((270 + (index - (count - 1) / 2) * step) * Math.PI) / 180;
              const tasks = member.self
                ? pool.tasks.filter((task) => task.instanceId === agent.instanceId)
                : [];
              return (
                <li
                  key={agent.instanceId}
                  className="absolute"
                  style={{
                    left: rem(center.x + radius * Math.cos(angle) - CHIP / 2),
                    top: rem(center.y + radius * Math.sin(angle) - CHIP / 2),
                    width: rem(CHIP),
                    height: rem(CHIP),
                  }}
                >
                  <Agent
                    agent={agent}
                    // A shared agent can't be used while its machine is away.
                    state={away && agent.state === "shared" ? "unavailable" : agent.state}
                    away={away}
                    running={tasks.filter((task) => task.state === "running").length}
                    waiting={tasks.filter((task) => task.state === "waiting").length}
                    // Two accounts of one agent share a logo.
                    initials={drivers.indexOf(agent.driver) !== drivers.lastIndexOf(agent.driver)}
                    jump={
                      member.self &&
                      pool.shareableAgents.some((own) => own.instanceId === agent.instanceId)
                    }
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </li>
  );
}

function Agent({
  agent,
  state,
  away,
  running,
  waiting,
  initials,
  jump,
}: {
  readonly agent: PoolMachineAgent;
  readonly state: AgentState;
  readonly away: boolean;
  readonly running: number;
  readonly waiting: number;
  readonly initials: boolean;
  readonly jump: boolean;
}) {
  const gt = useGT();
  const stateText = {
    shared: gt`Shared with the pool`,
    not_shared: gt`Not shared`,
    unavailable: gt`Shared, but can't be used now`,
  }[state];
  const details = [
    stateText,
    running > 0
      ? gt`${plural({ count: running }, { one: part`${n} task running`, other: part`${n} tasks running` })}`
      : null,
    waiting > 0
      ? gt`${plural({ count: waiting }, { one: part`${n} task waiting`, other: part`${n} tasks waiting` })}`
      : null,
  ].filter((text) => text !== null);
  const label = [agent.name, ...details].join(", ");
  const className = cn(
    "relative flex size-full items-center justify-center rounded-full border bg-card outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    state === "not_shared" ? "border-dashed border-foreground/35" : "border-foreground/25",
    jump && "cursor-pointer hover:border-foreground/70 hover:bg-accent",
  );
  const content: ReactNode = (
    <>
      <span className={cn("flex", (state === "not_shared" || away) && "opacity-50")}>
        <ProviderInstanceIcon
          driverKind={agent.driver}
          displayName={agent.name}
          iconClassName="size-4"
        />
      </span>
      <StateMark state={state} className="absolute -right-1 -bottom-1" />
      {running > 0 ? (
        <span
          aria-hidden
          className="absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-3xs font-semibold text-primary-foreground tabular-nums ring-2 ring-card"
        >
          {running}
        </span>
      ) : null}
      {initials ? (
        <span
          aria-hidden
          className="absolute -bottom-1 -left-1.5 rounded-sm border bg-card px-0.5 text-3xs leading-3 font-bold text-foreground"
        >
          {providerInstanceInitials(agent.name)}
        </span>
      ) : null}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          jump ? (
            <button
              type="button"
              aria-label={label}
              aria-description={gt`Go to its sharing settings`}
              className={className}
              onClick={() => scrollToSettingsTarget(poolAgentRowId(agent.instanceId))}
            />
          ) : (
            <span role="img" tabIndex={0} aria-label={label} className={className} />
          )
        }
      >
        {content}
      </TooltipTrigger>
      <TooltipPopup side="top">
        <span className="block font-medium">{agent.name}</span>
        {details.map((text) => (
          <span key={text} className="block">
            {text}
          </span>
        ))}
      </TooltipPopup>
    </Tooltip>
  );
}

/** Each state has its own symbol, so none is told by color alone. */
function StateMark({
  state,
  className,
}: {
  readonly state: AgentState;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden
      data-state={state}
      className={cn(
        "flex size-3.5 shrink-0 items-center justify-center rounded-full ring-2 ring-card forced-colors:border",
        state === "shared" && "bg-success text-white",
        state === "unavailable" && "bg-warning text-3xs leading-none font-black text-black",
        state === "not_shared" && "border border-muted-foreground bg-card text-muted-foreground",
        className,
      )}
    >
      {state === "shared" ? (
        <CheckIcon className="size-2.5" strokeWidth={4} />
      ) : state === "not_shared" ? (
        <MinusIcon className="size-2.5" strokeWidth={3} />
      ) : (
        "!"
      )}
    </span>
  );
}

function Legend({ tasks }: { readonly tasks: boolean }) {
  return (
    <ul className="mt-4 flex flex-wrap justify-center gap-x-4 gap-y-1.5 text-2xs text-muted-foreground">
      <li className="flex items-center gap-1.5">
        <StateMark state="shared" />
        <T context="an agent other machines of the pool can use">Shared</T>
      </li>
      <li className="flex items-center gap-1.5">
        <StateMark state="not_shared" />
        <T>Not shared</T>
      </li>
      <li className="flex items-center gap-1.5">
        <StateMark state="unavailable" />
        <T>Can't be used now</T>
      </li>
      {tasks ? (
        <li className="flex items-center gap-1.5">
          <span
            aria-hidden
            className="flex size-3.5 items-center justify-center rounded-full bg-primary text-3xs font-semibold text-primary-foreground forced-colors:border"
          >
            2
          </span>
          <T>Tasks running</T>
        </li>
      ) : null}
    </ul>
  );
}
