import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  poolMcpDraft,
  poolMcpServer,
  poolMcpSharesArguments,
} from "@t3tools/client-runtime/agent-pool-mcp-form";
import {
  draftProblem,
  draftProblemCopy,
  draftProblemSection,
  keepsSavedValue,
  newVariableDraft,
  type McpServerDraft,
  type McpVariableDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import type { PoolMcpServer, PoolSetupEntry } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { ArgumentsSection } from "../ArgumentsSection";
import { SettingsSection } from "../components/SettingsSection";
import { PoolNote, PoolPage, usePoolCommand } from "./poolPage";
import { usePoolSetup } from "./usePoolSetup";

/** Adds or edits a server of the shared setup. A null `name` adds one. */
export function SettingsAgentPoolMcpRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly name: string | null }>) {
  const { environmentId, name } = route.params;
  const gt = useGT();
  const { canManage, entries, error } = usePoolSetup(environmentId);
  const servers = (entries ?? []).filter(
    (entry): entry is Extract<PoolSetupEntry, { kind: "mcp_server" }> =>
      entry.kind === "mcp_server" && entry.server !== null,
  );
  const saved = servers.find((entry) => String(entry.name) === name)?.server ?? null;
  // Kept from the first read, so another machine's change doesn't replace what is being typed.
  const [opened, setOpened] = useState<{ readonly saved: PoolMcpServer | null } | null>(null);
  if (opened === null && entries !== undefined) setOpened({ saved });
  if (!canManage || opened === null || (name !== null && opened.saved === null)) {
    return (
      <PoolPage title={gt`MCP server`}>
        <PoolNote>
          {!canManage
            ? gt`This connection can't see or change the shared setup.`
            : opened === null
              ? (error ?? gt`Loading…`)
              : gt`This MCP server no longer exists.`}
        </PoolNote>
      </PoolPage>
    );
  }
  return (
    <McpForm
      environmentId={environmentId}
      name={name ?? ""}
      saved={opened.saved}
      takenNames={
        new Set(
          servers.flatMap((entry) => (String(entry.name) === name ? [] : [String(entry.name)])),
        )
      }
    />
  );
}

function McpForm(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly saved: PoolMcpServer | null;
  readonly takenNames: ReadonlySet<string>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, saved } = props;
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const saveSecret = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [draft, setDraft] = useState(() => poolMcpDraft(props.name, saved));
  const [shareArguments, setShareArguments] = useState(
    () => saved !== null && poolMcpSharesArguments(saved),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const problem = attempted ? draftProblem(draft, props.takenNames) : undefined;
  const problemIn = (section: ReturnType<typeof draftProblemSection>) =>
    problem !== undefined && draftProblemSection(problem) === section
      ? m(draftProblemCopy(problem))
      : undefined;
  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const updateOauth = (patch: Partial<McpServerDraft["oauth"]>) =>
    setDraft((current) => ({ ...current, oauth: { ...current.oauth, ...patch } }));
  const updateVariable = (id: number, patch: Partial<McpVariableDraft>) =>
    setDraft((current) => ({
      ...current,
      variables: current.variables.map((variable) =>
        variable.id === id ? { ...variable, ...patch } : variable,
      ),
    }));
  const http = draft.kind === "http";

  const submit = async () => {
    setAttempted(true);
    if (busy.current || draftProblem(draft, props.takenNames) !== undefined) return;
    busy.current = true;
    Keyboard.dismiss();
    setSaving(true);
    const serverName = draft.name.trim();
    const { server, clientSecret } = poolMcpServer(draft, { saved, shareArguments });
    const added = await edit(
      { environmentId, input: { edit: { kind: "mcp_server", name: serverName, server } } },
      gt`Could not save the server`,
    );
    if (added !== null && clientSecret !== null) {
      await saveSecret(
        {
          environmentId,
          input: { ref: { server: serverName, variable: null }, value: clientSecret },
        },
        gt`Could not save the client secret`,
      );
    }
    busy.current = false;
    setSaving(false);
    if (added !== null && navigation.isFocused()) navigation.goBack();
  };

  const remove = () =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: props.name }}?`,
      message: gt`It is removed from every machine in the pool.`,
      confirmText: gt`Remove server`,
      destructive: true,
      onConfirm: () =>
        void edit(
          {
            environmentId,
            input: { edit: { kind: "mcp_server", name: props.name, server: null } },
          },
          gt`Could not remove the server`,
        ).then((removed) => {
          if (removed && navigation.isFocused()) navigation.goBack();
        }),
    });

  return (
    <PoolPage
      title={saved === null ? gt`Add a shared MCP server` : gt`Edit ${{ server: props.name }}`}
      confirm={{
        label: saved === null ? gt`Add server` : gt`Save`,
        loading: saving,
        onPress: () => void submit(),
      }}
    >
      {saved === null ? (
        <SettingsSection separated>
          <ListChoiceRow
            label={gt`Command`}
            selected={!http}
            disabled={saving}
            onPress={() => update({ kind: "stdio" })}
          />
          <ListChoiceRow
            label={gt`URL`}
            selected={http}
            disabled={saving}
            onPress={() => update({ kind: "http" })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection
        separated
        problem={problemIn("server")}
        footer={gt`Every machine in the pool gets it. Values marked Secret, and anything that looks like a key, stay on this machine. The other machines ask for their own.`}
      >
        <ListInputRow
          label={gt`Name`}
          value={draft.name}
          keyboard="verbatim"
          disabled={saved !== null || saving}
          onChangeText={(name) => update({ name })}
        />
        {http ? (
          <ListInputRow
            key="url"
            label={gt`URL`}
            value={draft.url}
            keyboard="url"
            placeholder="https://"
            disabled={saving}
            onChangeText={(url) => update({ url })}
          />
        ) : (
          <ListInputRow
            key="command"
            label={gt`Command`}
            value={draft.command}
            keyboard="verbatim"
            placeholder="npx"
            disabled={saving}
            onChangeText={(command) => update({ command })}
          />
        )}
      </SettingsSection>
      {http ? null : (
        <ArgumentsSection rows={draft.args} locked={saving} onChange={(args) => update({ args })} />
      )}
      {draft.variables.map((variable, index) => (
        <SettingsSection
          key={variable.id}
          {...(index === 0 ? { title: http ? gt`Headers` : gt`Environment variables` } : {})}
          separated
        >
          <ListInputRow
            label={gt`Name`}
            accessibilityLabel={http ? gt`Header name` : gt`Variable name`}
            value={variable.name}
            keyboard="verbatim"
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example names, which stay English
            placeholder={http ? "Authorization" : "API_KEY"}
            disabled={saving}
            onChangeText={(name) => updateVariable(variable.id, { name })}
          />
          <ListInputRow
            label={gt`Value`}
            accessibilityLabel={
              http
                ? gt`Value of header ${{ name: variable.name }}`
                : gt`Value of ${{ name: variable.name }}`
            }
            value={variable.value}
            keyboard="verbatim"
            secret={variable.sensitive}
            stored={keepsSavedValue(variable)}
            saving={saving}
            disabled={saving}
            onChangeText={(value) => updateVariable(variable.id, { value })}
          />
          <ListToggleRow
            label={gt`Secret`}
            value={variable.sensitive}
            // A saved secret becomes plain text only once its value is typed again.
            disabled={keepsSavedValue(variable) || saving}
            onValueChange={(sensitive) => updateVariable(variable.id, { sensitive })}
          />
          <ListActionRow
            icon="trash"
            tone="danger"
            label={http ? gt`Remove header` : gt`Remove variable`}
            disabled={saving}
            onPress={() =>
              update({ variables: draft.variables.filter(({ id }) => id !== variable.id) })
            }
          />
        </SettingsSection>
      ))}
      <SettingsSection
        {...(draft.variables.length === 0
          ? { title: http ? gt`Headers` : gt`Environment variables` }
          : {})}
        problem={problemIn("variables")}
      >
        <ListActionRow
          icon="plus"
          label={http ? gt`Add header` : gt`Add variable`}
          disabled={saving}
          onPress={() => update({ variables: [...draft.variables, newVariableDraft()] })}
        />
      </SettingsSection>
      <SettingsSection
        footer={gt`Turn this on only when none of it is a key. It is then sent to every machine.`}
      >
        <ListToggleRow
          label={http ? gt`Share the URL as written` : gt`Share the arguments as written`}
          value={shareArguments}
          disabled={saving}
          onValueChange={setShareArguments}
        />
      </SettingsSection>
      {http ? (
        <SettingsSection
          title={gt`Client registration`}
          separated
          problem={problemIn("client")}
          footer={
            draft.oauth.manual
              ? gt`Use a client you registered with the server, for servers such as Google's that don't let T3 Code register one.`
              : gt`T3 Code registers a client itself when the server signs in with OAuth and allows it.`
          }
        >
          <ListChoiceRow
            label={gt`Automatic`}
            selected={!draft.oauth.manual}
            disabled={saving}
            onPress={() => updateOauth({ manual: false })}
          />
          <ListChoiceRow
            label={gt`Manual`}
            selected={draft.oauth.manual}
            disabled={saving}
            onPress={() => updateOauth({ manual: true })}
          />
          {draft.oauth.manual
            ? [
                <ListInputRow
                  key="client-id"
                  label={gt`Client ID`}
                  value={draft.oauth.clientId}
                  keyboard="verbatim"
                  disabled={saving}
                  onChangeText={(clientId) => updateOauth({ clientId })}
                />,
                <ListInputRow
                  key="client-secret"
                  label={gt`Client secret`}
                  secret
                  stored={draft.oauth.secretSaved}
                  placeholder={gt`Only if the client has one`}
                  value={draft.oauth.clientSecret}
                  saving={saving}
                  disabled={saving}
                  onChangeText={(clientSecret) => updateOauth({ clientSecret })}
                />,
                <ListInputRow
                  key="issuer"
                  label={gt`Issuer`}
                  value={draft.oauth.issuer}
                  keyboard="url"
                  placeholder="https://"
                  disabled={saving}
                  onChangeText={(issuer) => updateOauth({ issuer })}
                />,
                <ListInputRow
                  key="token-endpoint"
                  label={gt`Token endpoint`}
                  value={draft.oauth.tokenEndpoint}
                  keyboard="url"
                  placeholder="https://"
                  disabled={saving}
                  onChangeText={(tokenEndpoint) => updateOauth({ tokenEndpoint })}
                />,
              ]
            : null}
        </SettingsSection>
      ) : null}
      {saved === null ? null : (
        <SettingsSection>
          <ListActionRow
            icon="trash"
            tone="danger"
            label={gt`Remove`}
            disabled={saving}
            onPress={remove}
          />
        </SettingsSection>
      )}
    </PoolPage>
  );
}
