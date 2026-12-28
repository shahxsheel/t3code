import type { AgentSpace, ThreadAgentSpace } from "@t3tools/client-runtime/state/agent-space";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

export function useAgentSpaceLabels(): Readonly<
  Record<AgentSpace, { readonly name: string; readonly hint: string }>
> {
  const gt = useGT();
  return {
    both: { name: gt`Both`, hint: gt`Show every thread` },
    local: {
      name: gt({ context: "agents of this machine, not of the agent pool" })`Local`,
      hint: gt`Show threads that use a machine's own agents`,
    },
    pool: {
      name: gt({ context: "agent pool" })`Pool`,
      hint: gt`Show threads that use agents from the pool`,
    },
  };
}

/** Both | Local | Pool, with a way to the open thread when the chosen space hides it. */
export function SidebarSpaceSwitch(props: {
  readonly space: AgentSpace;
  /** The other space, when the open thread is in it. */
  readonly openThreadSpace: ThreadAgentSpace | null;
  readonly onChange: (space: AgentSpace) => void;
}) {
  const gt = useGT();
  const labels = useAgentSpaceLabels();
  return (
    <div className="mb-1 flex flex-col gap-1 px-2">
      <ToggleGroup
        className="w-full"
        aria-label={gt`Space`}
        value={[props.space]}
        onValueChange={(value) => {
          // Pressing the chosen one again would clear it.
          const next = value[0] as AgentSpace | undefined;
          if (next !== undefined) props.onChange(next);
        }}
      >
        {(["both", "local", "pool"] as const).map((space) => (
          <SharedTooltipTrigger
            key={space}
            label={labels[space].hint}
            render={<Toggle className="min-w-0 flex-1" value={space} />}
          >
            {labels[space].name}
          </SharedTooltipTrigger>
        ))}
      </ToggleGroup>
      {props.openThreadSpace === null ? null : (
        <div role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            {gt`Open thread is in ${{ space: labels[props.openThreadSpace].name }}`}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => props.onChange(props.openThreadSpace!)}
          >
            {gt`Show`}
          </Button>
        </div>
      )}
    </div>
  );
}
