import {
  providerBrandDriver,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Button } from "../../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../../ui/collapsible";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { PoolModelList, PoolModelNames } from "./PoolMachines";

/** Agents signed in on other machines of the pool: listed here, changed on the pool page. */
export function PoolProvidersSection({
  environmentId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const pooled = providers.filter((provider) => provider.hostedOn !== undefined);
  if (pooled.length === 0) return null;
  return (
    <SettingsSection
      title={gt`From other machines`}
      headerAction={
        <Button
          size="xs"
          variant="outline"
          render={<Link to="/settings/pool" search={{ machine: environmentId }} />}
        >
          <T>Agent pool</T>
        </Button>
      }
    >
      {pooled.map((provider) => (
        <PooledProviderRow key={provider.instanceId} provider={provider} />
      ))}
    </SettingsSection>
  );
}

function PooledProviderRow({ provider }: { readonly provider: ServerProvider }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  // "Codex · mox WSL": the machine is part of the name.
  const name = resolveProviderInstanceDisplayName(provider);
  const offline = provider.hostedOn?.online === false;
  const expandable = !offline && provider.models.length > 0;
  const title = (
    <>
      <ProviderInstanceIcon
        driverKind={providerBrandDriver(provider)}
        displayName={name}
        accentColor={provider.accentColor}
        size="compact"
      />
      <span className="min-w-0 wrap-anywhere">{name}</span>
    </>
  );
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <SettingsRow
        title={
          expandable ? (
            <CollapsibleTrigger className="flex min-w-0 items-center gap-2 rounded-sm text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
              <ChevronRightIcon
                aria-hidden
                className={cn(
                  "size-4 shrink-0 text-muted-foreground",
                  open ? "rotate-90" : "rtl:rotate-180",
                )}
              />
              {title}
            </CollapsibleTrigger>
          ) : (
            <span className="flex min-w-0 items-center gap-2 ps-6">{title}</span>
          )
        }
        status={
          offline ? (
            <div className="ps-6">{gt`${{ machine: provider.hostedOn?.label }} is offline.`}</div>
          ) : expandable && !open ? (
            <div className="ps-6">
              <PoolModelNames models={provider.models} />
            </div>
          ) : undefined
        }
      >
        {expandable ? (
          <CollapsiblePanel>
            <div className="pb-2 ps-6">
              <PoolModelList models={provider.models} />
            </div>
          </CollapsiblePanel>
        ) : null}
      </SettingsRow>
    </Collapsible>
  );
}
