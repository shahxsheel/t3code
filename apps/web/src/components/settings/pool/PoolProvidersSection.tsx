import {
  providerBrandDriver,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";

import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Button } from "../../ui/button";
import { SettingsRow, SettingsSection } from "../settingsLayout";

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
      {pooled.map((provider) => {
        const name = resolveProviderInstanceDisplayName(provider);
        return (
          <SettingsRow
            key={provider.instanceId}
            title={
              <span className="flex min-w-0 items-center gap-2.5">
                <ProviderInstanceIcon
                  driverKind={providerBrandDriver(provider)}
                  displayName={name}
                  accentColor={provider.accentColor}
                  size="compact"
                />
                <span className="min-w-0 wrap-anywhere">{name}</span>
              </span>
            }
            description={
              provider.hostedOn?.online === false
                ? gt`${{ machine: provider.hostedOn.label }} is offline.`
                : provider.models.map((model) => model.name).join(", ")
            }
          />
        );
      })}
    </SettingsSection>
  );
}
