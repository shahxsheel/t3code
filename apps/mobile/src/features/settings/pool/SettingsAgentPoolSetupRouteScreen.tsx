import { type StaticScreenProps, useNavigation, usePreventRemove } from "@react-navigation/native";
import { poolSkillFromFiles, poolSkillProblemCopy } from "@t3tools/client-runtime/agent-pool";
import { poolMcpTextLabel } from "@t3tools/client-runtime/agent-pool-mcp-form";
import type {
  PoolMcpServer,
  PoolSetupEntry,
  PoolStatus,
  PoolUnapprovedServer,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { SettingsSection } from "../components/SettingsSection";
import { pushSettingsPage } from "../settings-navigation";
import { PoolNote, PoolPage, usePoolCommand } from "./poolPage";
import { usePoolSetup } from "./usePoolSetup";

type EnvironmentParams = StaticScreenProps<{ readonly environmentId: EnvironmentId }>;

/** The setup every machine of the pool shares, and what this one still needs for it. */
export function SettingsAgentPoolSetupRouteScreen({ route }: EnvironmentParams) {
  const { environmentId } = route.params;
  const gt = useGT();
  const { label, pool, canManage, entries, error, refresh } = usePoolSetup(environmentId);
  return (
    <PoolPage title={gt`Shared setup`}>
      {pool === null ? (
        <PoolNote>{error ?? gt`Loading…`}</PoolNote>
      ) : !canManage ? (
        <PoolNote>{gt`This connection can't see or change the shared setup.`}</PoolNote>
      ) : (
        <>
          <NeededHere environmentId={environmentId} label={label} pool={pool} />
          {entries === undefined ? (
            error === null ? (
              <PoolNote>{gt`Loading…`}</PoolNote>
            ) : (
              <SettingsSection separated>
                <ListRowLayout label={gt`Could not load the shared setup`} description={error} />
                <ListActionRow icon="arrow.clockwise" label={gt`Retry`} onPress={refresh} />
              </SettingsSection>
            )
          ) : (
            <>
              <InstructionsSection environmentId={environmentId} entries={entries} />
              <SkillsSection environmentId={environmentId} entries={entries} />
              <McpSection environmentId={environmentId} entries={entries} />
            </>
          )}
        </>
      )}
    </PoolPage>
  );
}

function NeededHere(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const { unapprovedServers, missingSecrets } = props.pool;
  if (unapprovedServers.length + missingSecrets.length === 0) return null;
  return (
    <>
      <PoolNote>{gt`Needed on ${{ machine: props.label }}`}</PoolNote>
      {unapprovedServers.map((server) => (
        <ApprovalSection key={server.server} environmentId={props.environmentId} server={server} />
      ))}
      {missingSecrets.map((secret) => (
        <SecretSection
          key={`${secret.server}/${secret.variable ?? ""}`}
          environmentId={props.environmentId}
          secret={secret}
        />
      ))}
    </>
  );
}

function ApprovalSection(props: {
  readonly environmentId: EnvironmentId;
  readonly server: PoolUnapprovedServer;
}) {
  const gt = useGT();
  const approve = usePoolCommand(agentPoolEnvironment.approveServer);
  const [busy, setBusy] = useState(false);
  const { server, fingerprint, transport } = props.server;
  const { command, args, env } = transport;
  return (
    <SettingsSection
      title={gt`Allow ${{ server }}?`}
      separated
      footer={gt`This shared server starts the program below on this machine, once you allow it here.`}
    >
      <Detail term={gt`Program`} values={[command]} />
      {args.length === 0 ? null : (
        <Detail term={gt`Arguments, one per line`} values={args.map(poolMcpTextLabel)} />
      )}
      {env.length === 0 ? null : (
        <Detail
          term={gt`Environment variables`}
          values={env.map((variable) =>
            "secret" in variable
              ? `${variable.name}=<secret: ${variable.name}>`
              : `${variable.name}=${variable.value}`,
          )}
        />
      )}
      <ListActionRow
        icon="checkmark"
        label={gt`Allow`}
        loading={busy}
        onPress={() => {
          setBusy(true);
          void approve(
            { environmentId: props.environmentId, input: { server, fingerprint } },
            gt`Could not allow the server`,
          ).then(() => setBusy(false));
        }}
      />
    </SettingsSection>
  );
}

function Detail(props: { readonly term: string; readonly values: ReadonlyArray<string> }) {
  return (
    <View className="gap-1 px-4 py-3">
      <Text textRole="footnote" className="text-foreground-muted">
        {props.term}
      </Text>
      {props.values.map((value, index) => (
        // Arguments repeat, and the list never reorders under one fingerprint.
        // oxlint-disable-next-line react/no-array-index-key
        <Text key={index} selectable className="font-mono text-sm text-foreground">
          {value}
        </Text>
      ))}
    </View>
  );
}

function SecretSection(props: {
  readonly environmentId: EnvironmentId;
  readonly secret: PoolStatus["missingSecrets"][number];
}) {
  const gt = useGT();
  const save = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const { server, variable } = props.secret;
  const name = variable ?? gt`OAuth client secret`;
  return (
    <SettingsSection
      title={gt`${{ server }} needs ${{ name }}`}
      separated
      footer={gt`Agents on this machine get the server once you enter it. Each machine keeps its own.`}
    >
      <ListInputRow
        accessibilityLabel={name}
        placeholder={name}
        keyboard="verbatim"
        secret
        saving={busy}
        disabled={busy}
        value={value}
        onChangeText={setValue}
      />
      <ListActionRow
        icon="checkmark"
        label={gt`Save`}
        disabled={value === ""}
        loading={busy}
        onPress={() => {
          setBusy(true);
          void save(
            { environmentId: props.environmentId, input: { ref: props.secret, value } },
            gt`Could not save the value`,
          ).then((saved) => {
            setBusy(false);
            if (saved) setValue("");
          });
        }}
      />
    </SettingsSection>
  );
}

const sharedInstructions = (entries: ReadonlyArray<PoolSetupEntry>) =>
  entries.find((entry) => entry.kind === "instructions")?.text ?? "";

function InstructionsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const saved = sharedInstructions(props.entries).trim();
  return (
    <SettingsSection
      title={gt`Shared instructions`}
      footer={gt`Agents on every machine in the pool get these. If two machines change them while apart, the newer change wins.`}
    >
      <ListRow
        label={gt`Instructions`}
        description={saved === "" ? gt`None yet.` : saved}
        oneLine
        onPress={() =>
          pushSettingsPage(navigation, "SettingsAgentPoolInstructions", {
            environmentId: props.environmentId,
          })
        }
      />
    </SettingsSection>
  );
}

export function SettingsAgentPoolInstructionsRouteScreen({ route }: EnvironmentParams) {
  const { environmentId } = route.params;
  const gt = useGT();
  const navigation = useNavigation();
  const { canManage, entries, error } = usePoolSetup(environmentId);
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const saved = entries === undefined ? "" : sharedInstructions(entries);
  // Null while unedited, so another machine's edit shows as it arrives.
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = draft !== null && draft !== saved;
  usePreventRemove(dirty, ({ data }) => {
    Dialog.alert(
      gt`Discard changes?`,
      gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: gt`Discard changes`,
          style: "destructive",
          onPress: () => navigation.dispatch(data.action),
        },
      ],
      { cancelable: true },
    );
  });
  return (
    <PoolPage
      title={gt`Instructions`}
      guardBack={dirty}
      confirm={
        entries === undefined || !canManage
          ? undefined
          : {
              label: gt`Save`,
              disabled: !dirty,
              loading: saving,
              onPress: () => {
                if (draft === null || saving) return;
                setSaving(true);
                void edit(
                  { environmentId, input: { edit: { kind: "instructions", text: draft } } },
                  gt`Could not save the instructions`,
                ).then((result) => {
                  setSaving(false);
                  // Typing while it saved keeps the newer text.
                  if (result) setDraft((current) => (current === draft ? null : current));
                });
              },
            }
      }
    >
      {!canManage ? (
        <PoolNote>{gt`This connection can't see or change the shared setup.`}</PoolNote>
      ) : entries === undefined ? (
        <PoolNote>{error ?? gt`Loading…`}</PoolNote>
      ) : (
        <SettingsSection
          footer={gt`Agents on every machine in the pool get these. If two machines change them while apart, the newer change wins.`}
        >
          <ListInputRow
            accessibilityLabel={gt`Shared instructions`}
            placeholder={gt`Shared instructions`}
            multiline
            value={draft ?? saved}
            onChangeText={setDraft}
          />
        </SettingsSection>
      )}
    </PoolPage>
  );
}

function SkillsSection(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const skills = props.entries.flatMap((entry) =>
    entry.kind === "skill" && entry.files !== null
      ? [{ name: entry.name, files: entry.files.length }]
      : [],
  );
  return (
    <SettingsSection
      title={gt`Shared skills`}
      separated
      footer={gt`Paste a SKILL.md to copy it to every machine. Skills with more files are added on a computer. A folder with the same name replaces that skill.`}
    >
      {skills.map((skill) => (
        <ListRowLayout
          key={skill.name}
          label={skill.name}
          description={gt`${plural(
            { count: skill.files },
            {
              one: part`${{ count: skill.files }} file`,
              other: part`${{ count: skill.files }} files`,
            },
          )}`}
          accessory={
            <ControlPill
              variant="pill"
              label={gt`Remove`}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Remove ${{ skill: skill.name }}?`,
                  message: gt`It is removed from every machine in the pool.`,
                  confirmText: gt`Remove skill`,
                  destructive: true,
                  onConfirm: () =>
                    void edit(
                      {
                        environmentId: props.environmentId,
                        input: { edit: { kind: "skill", name: skill.name, files: null } },
                      },
                      gt`Could not remove the skill`,
                    ),
                })
              }
            />
          }
        />
      ))}
      <ListActionRow
        icon="plus"
        label={gt`Add skill`}
        onPress={() =>
          pushSettingsPage(navigation, "SettingsAgentPoolSkill", {
            environmentId: props.environmentId,
          })
        }
      />
    </SettingsSection>
  );
}

export function SettingsAgentPoolSkillRouteScreen({ route }: EnvironmentParams) {
  const { environmentId } = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { canManage } = usePoolSetup(environmentId);
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const adding = useRef(false);
  const add = async () => {
    // A slash would read as a folder inside the skill.
    const skill = name.includes("/")
      ? { problem: "unsupported_name" as const }
      : poolSkillFromFiles([
          { path: `${name.trim()}/SKILL.md`, content: new TextEncoder().encode(text) },
        ]);
    if ("problem" in skill) {
      setProblem(m(poolSkillProblemCopy(skill.problem)));
      return;
    }
    if (adding.current) return;
    adding.current = true;
    setProblem(undefined);
    setBusy(true);
    const saved = await edit(
      { environmentId, input: { edit: { kind: "skill", ...skill } } },
      gt`Could not add the skill`,
    );
    adding.current = false;
    setBusy(false);
    if (saved && navigation.isFocused()) navigation.goBack();
  };
  return (
    <PoolPage
      title={gt`Add skill`}
      confirm={
        canManage
          ? {
              label: gt`Add skill`,
              disabled: name.trim() === "" || text.trim() === "",
              loading: busy,
              onPress: () => void add(),
            }
          : undefined
      }
    >
      {!canManage ? (
        <PoolNote>{gt`This connection can't see or change the shared setup.`}</PoolNote>
      ) : (
        <SettingsSection
          separated
          problem={problem}
          footer={gt`Skills with more files are added on a computer.`}
        >
          <ListInputRow
            label={gt`Name`}
            keyboard="verbatim"
            disabled={busy}
            value={name}
            onChangeText={setName}
          />
          <ListInputRow
            // oxlint-disable-next-line t3code/no-untranslated-copy -- a file name
            accessibilityLabel="SKILL.md"
            // oxlint-disable-next-line t3code/no-untranslated-copy -- a file name
            placeholder="SKILL.md"
            keyboard="verbatim"
            multiline
            disabled={busy}
            value={text}
            onChangeText={setText}
          />
        </SettingsSection>
      )}
    </PoolPage>
  );
}

function McpSection(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const servers = props.entries.flatMap((entry) =>
    entry.kind === "mcp_server" && entry.server !== null
      ? [{ name: String(entry.name), server: entry.server }]
      : [],
  );
  const open = (name: string | null) =>
    pushSettingsPage(navigation, "SettingsAgentPoolMcpServer", {
      environmentId: props.environmentId,
      name,
    });
  const setEnabled = (name: string, server: PoolMcpServer, enabled: boolean) =>
    void edit(
      {
        environmentId: props.environmentId,
        input: { edit: { kind: "mcp_server", name, server: { ...server, enabled } } },
      },
      gt`Could not change the server`,
    );
  return (
    <>
      {servers.map(({ name, server }, index) => (
        <SettingsSection
          key={name}
          {...(index === 0 ? { title: gt`Shared MCP servers` } : {})}
          separated
        >
          <ListRow
            label={name}
            description={
              server.transport.type === "stdio"
                ? [server.transport.command, ...server.transport.args.map(poolMcpTextLabel)].join(
                    " ",
                  )
                : poolMcpTextLabel(server.transport.url)
            }
            onPress={() => open(name)}
          />
          <ListToggleRow
            label={gt`Turn on ${{ server: name }}`}
            value={server.enabled}
            onValueChange={(enabled) => setEnabled(name, server, enabled)}
          />
        </SettingsSection>
      ))}
      <SettingsSection
        {...(servers.length === 0 ? { title: gt`Shared MCP servers` } : {})}
        footer={gt`Agents on every machine in the pool get these.`}
      >
        <ListActionRow icon="plus" label={gt`Add server`} onPress={() => open(null)} />
      </SettingsSection>
    </>
  );
}
