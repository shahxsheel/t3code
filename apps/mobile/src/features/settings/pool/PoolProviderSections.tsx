import { useNavigation } from "@react-navigation/native";
import {
  providerBrandDriver,
  resolveProviderInstanceDisplayName,
} from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT } from "gt-react-native";

import { useAtomValue } from "@effect/atom-react";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { serverEnvironment } from "../../../state/server";
import { SettingsSection } from "../components/SettingsSection";
import { pushSettingsPage } from "../settings-navigation";
import { usePoolEnvironment } from "./poolPage";
import { PoolSignIn } from "./PoolSignIn";

/** Agents signed in on other machines of the pool: listed here, changed on the pool page. */
export function PoolProvidersSection(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string | null;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const pooled = (useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? []).filter(
    (provider) => provider.hostedOn !== undefined,
  );
  if (pooled.length === 0) return null;
  return (
    <SettingsSection
      title={
        props.label === null
          ? gt`From other machines`
          : `${gt`From other machines`} · ${props.label}`
      }
      separated
    >
      {pooled.map((provider) => (
        <PooledProviderRow key={provider.instanceId} provider={provider} />
      ))}
      <ListRow
        icon="server.rack"
        label={gt`Agent pool`}
        onPress={() => pushSettingsPage(navigation, "SettingsAgentPool", { scope: environmentId })}
      />
    </SettingsSection>
  );
}

function PooledProviderRow({ provider }: { readonly provider: ServerProvider }) {
  const gt = useGT();
  return (
    <ListRowLayout
      leading={
        <ProviderIcon
          provider={providerBrandDriver(provider)}
          iconUrl={provider.iconUrl}
          size={22}
        />
      }
      label={resolveProviderInstanceDisplayName(provider)}
      description={
        provider.hostedOn?.online === false
          ? gt`${{ machine: provider.hostedOn.label }} is offline.`
          : provider.models.map((model) => model.name).join(", ")
      }
    />
  );
}

/** The pool's sign-in on a local provider's page, beside the provider's own. */
export function ProviderPoolSignIn(props: {
  readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly instanceId: ProviderInstanceId;
}) {
  const { pool, providers } = usePoolEnvironment(props.environment.environmentId);
  const agent = pool?.shareableAgents.find((entry) => entry.instanceId === props.instanceId);
  const provider = providers.find(
    (candidate) => candidate.instanceId === props.instanceId && candidate.hostedOn === undefined,
  );
  if (agent === undefined || provider === undefined) return null;
  return <PoolSignIn environment={props.environment} agent={agent} provider={provider} />;
}
