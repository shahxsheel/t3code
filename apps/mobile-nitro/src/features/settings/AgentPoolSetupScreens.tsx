import { useAtomValue } from "@effect/atom-react";
import { poolSkillFromFiles, poolSkillProblemCopy } from "@t3tools/client-runtime/agent-pool";
import {
  poolMcpDraft,
  poolMcpServer,
  poolMcpSharesArguments,
  poolMcpTextLabel,
} from "@t3tools/client-runtime/agent-pool-mcp-form";
import {
  draftProblem,
  draftProblemCopy,
  newVariableDraft,
  type McpServerDraft,
} from "@t3tools/client-runtime/mcp-server-form";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  MAX_POOL_SETUP_BYTES,
  type PoolMcpServer,
  type PoolSetupEntry,
  type PoolStatus,
  type PoolUnapprovedServer,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { agentPoolEnvironment } from "../../state/agentPool.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { confirm } from "../../ui/uikit.ts";
import {
  ActionRow,
  ChoiceRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { ArgumentsSection } from "./ArgumentsSection.tsx";
import { usePoolCommand, usePoolEnvironment, usePoolQuery } from "./agentPool.ts";

export function AgentPoolSetupScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolSetup"];
  const { presentation, data: pool } = usePoolEnvironment(environmentId);
  const canManage = useAtomValue(agentPoolEnvironment.editSetup.permissionAtom(environmentId));
  if (presentation === null || pool === null || pool.poolId == null) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{m(msg("Loading…"))}</Note>
        </SettingsPage>
      </View>
    );
  }
  if (!canManage) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{m(msg("This connection can't see or change the shared setup."))}</Note>
        </SettingsPage>
      </View>
    );
  }
  return (
    <SharedSetup
      environmentId={environmentId}
      label={presentation.entry.target.label}
      pool={pool}
    />
  );
}

function SharedSetup(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly pool: PoolStatus;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const setup = usePoolQuery(
    revisionedQuery(
      agentPoolEnvironment.setup({ environmentId: props.environmentId, input: {} }),
      props.pool.setupRevision,
    ),
  );
  const entries = setup.data?.setup;
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        {props.pool.unapprovedServers.length + props.pool.missingSecrets.length > 0 ? (
          <GroupedSection title={m(msg`Needed on ${{ machine: props.label }}`)}>
            {props.pool.unapprovedServers.map((server) => (
              <GroupedRow
                key={server.server}
                title={m(msg`Allow ${{ server: server.server }}?`)}
                subtitle={m(
                  msg(
                    "This shared server starts the program below on this machine, once you allow it here.",
                  ),
                )}
                chevron
                onPress={() =>
                  navigation.push("AgentPoolApprove", {
                    environmentId: props.environmentId,
                    server: server.server,
                  })
                }
              />
            ))}
            {props.pool.missingSecrets.map((secret) => (
              <GroupedRow
                key={`${secret.server}/${secret.variable ?? ""}`}
                title={m(
                  msg`${{ server: secret.server }} needs ${{ name: secret.variable ?? m(msg("OAuth client secret")) }}`,
                )}
                subtitle={m(
                  msg(
                    "Agents on this machine get the server once you enter it. Each machine keeps its own.",
                  ),
                )}
                chevron
                onPress={() =>
                  navigation.push("AgentPoolSecret", {
                    environmentId: props.environmentId,
                    server: secret.server,
                    variable: secret.variable,
                  })
                }
              />
            ))}
          </GroupedSection>
        ) : null}
        {entries === undefined ? (
          <GroupedSection title={m(msg("Shared setup"))}>
            {setup.error === null ? (
              <Note>{m(msg("Loading…"))}</Note>
            ) : (
              <>
                <TextBlock
                  title={m(msg("Could not load the shared setup"))}
                  lines={[setup.error]}
                />
                <ActionRow icon="arrow.clockwise" title={m(msg("Retry"))} onPress={setup.refresh} />
              </>
            )}
          </GroupedSection>
        ) : (
          <>
            <InstructionsBlock environmentId={props.environmentId} entries={entries} />
            <SkillsBlock environmentId={props.environmentId} entries={entries} />
            <McpBlock environmentId={props.environmentId} entries={entries} />
          </>
        )}
      </SettingsPage>
    </View>
  );
}

function InstructionsBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const saved = props.entries.find((entry) => entry.kind === "instructions")?.text ?? "";
  return (
    <GroupedSection
      title={m(msg("Shared instructions"))}
      footer={m(
        msg(
          "Agents on every machine in the pool get these. If two machines change them while apart, the newer change wins.",
        ),
      )}
    >
      <GroupedRow
        title={m(msg("Instructions"))}
        subtitle={saved.trim() === "" ? m(msg("None yet.")) : saved}
        subtitleLines={2}
        chevron
        onPress={() =>
          navigation.push("AgentPoolInstructions", { environmentId: props.environmentId })
        }
      />
    </GroupedSection>
  );
}

export function AgentPoolInstructionsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolInstructions"];
  const { data: pool } = usePoolEnvironment(environmentId);
  const setup = usePoolQuery(
    pool === null
      ? agentPoolEnvironment.setup({ environmentId, input: {} })
      : revisionedQuery(
          agentPoolEnvironment.setup({ environmentId, input: {} }),
          pool.setupRevision,
        ),
  );
  const saved = setup.data?.setup.find((entry) => entry.kind === "instructions")?.text ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const text = draft ?? saved;
  const dirty = draft !== null && draft !== saved;
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={m(msg("Instructions"))}
          footer={m(
            msg(
              "Agents on every machine in the pool get these. If two machines change them while apart, the newer change wins.",
            ),
          )}
        >
          <FieldRow
            key={saved}
            defaultValue={saved}
            multiline
            onChange={setDraft}
            placeholder={m(msg("Shared instructions"))}
          />
        </GroupedSection>
        {dirty ? (
          <GroupedSection>
            <ActionRow
              icon="arrow.uturn.backward"
              title={m(msg("Discard"))}
              disabled={saving}
              onPress={() => setDraft(null)}
            />
            <ActionRow
              icon="checkmark"
              title={m(msg("Save"))}
              busy={saving}
              disabled={saving}
              onPress={() => {
                setSaving(true);
                void edit(
                  { environmentId, input: { edit: { kind: "instructions", text } } },
                  m(msg("Could not save the instructions")),
                ).then((result) => {
                  setSaving(false);
                  if (result) setDraft((current) => (current === draft ? null : current));
                });
              }}
            />
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}

function SkillsBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const skills = props.entries.flatMap((entry) =>
    entry.kind === "skill" && entry.files !== null
      ? [{ name: entry.name, files: entry.files.length }]
      : [],
  );
  return (
    <GroupedSection
      title={m(msg("Shared skills"))}
      footer={m(
        msg(
          "Paste a SKILL.md to copy it to every machine. Skills with more files are added on a computer. A folder with the same name replaces that skill.",
        ),
      )}
    >
      <ActionRow
        icon="plus"
        title={m(msg("Add skill"))}
        onPress={() => navigation.push("AgentPoolSkill", { environmentId: props.environmentId })}
      />
      {skills.map((skill) => (
        <GroupedRow
          key={skill.name}
          title={skill.name}
          subtitle={m(
            msg`${plural(
              { count: skill.files },
              {
                one: part`${{ count: skill.files }} file`,
                other: part`${{ count: skill.files }} files`,
              },
            )}`,
          )}
          accessory={undefined}
          onPress={() => {
            void confirm({
              title: m(msg`Remove ${{ skill: skill.name }}?`),
              message: m(msg("It is removed from every machine in the pool.")),
              confirmText: m(msg("Remove skill")),
              destructive: true,
            }).then((ok) => {
              if (!ok) return;
              void edit(
                {
                  environmentId: props.environmentId,
                  input: { edit: { kind: "skill", name: skill.name, files: null } },
                },
                m(msg("Could not remove the skill")),
              );
            });
          }}
        />
      ))}
    </GroupedSection>
  );
}

export function AgentPoolSkillScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolSkill"];
  const navigation = useNavigation();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={m(msg("Add skill"))}
          footer={m(msg("Skills with more files are added on a computer."))}
          problem={problem}
        >
          <FieldRow
            label={m(msg("Name"))}
            defaultValue=""
            verbatim
            disabled={busy}
            onChange={setName}
          />
          <FieldRow
            placeholder={m(msg("SKILL.md"))}
            defaultValue=""
            multiline
            disabled={busy}
            onChange={setText}
          />
        </GroupedSection>
        <GroupedSection>
          <ActionRow
            icon="plus"
            title={m(msg("Add skill"))}
            busy={busy}
            disabled={busy || name.trim() === "" || text.trim() === ""}
            onPress={() => {
              const skill = poolSkillFromFiles([
                {
                  path: `${name.trim()}/SKILL.md`,
                  content: new TextEncoder().encode(text),
                },
              ]);
              if ("problem" in skill) {
                setProblem(m(poolSkillProblemCopy(skill.problem)));
                return;
              }
              if (text.length > MAX_POOL_SETUP_BYTES) {
                setProblem(m(poolSkillProblemCopy("too_large")));
                return;
              }
              setBusy(true);
              void edit(
                { environmentId, input: { edit: { kind: "skill", ...skill } } },
                m(msg("Could not add the skill")),
              ).then((saved) => {
                setBusy(false);
                if (saved && navigation.isFocused()) navigation.goBack();
              });
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

function McpBlock(props: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const servers = props.entries.flatMap((entry) =>
    entry.kind === "mcp_server" && entry.server !== null
      ? [{ name: String(entry.name), server: entry.server }]
      : [],
  );
  const save = (name: string, server: PoolMcpServer | null, failureTitle: string) =>
    void edit(
      { environmentId: props.environmentId, input: { edit: { kind: "mcp_server", name, server } } },
      failureTitle,
    );
  return (
    <GroupedSection
      title={m(msg("Shared MCP servers"))}
      footer={m(msg("Agents on every machine in the pool get these."))}
    >
      <ActionRow
        icon="plus"
        title={m(msg("Add server"))}
        onPress={() =>
          navigation.push("AgentPoolMcp", { environmentId: props.environmentId, name: null })
        }
      />
      {servers.map(({ name, server }) => (
        <GroupedRow
          key={name}
          title={name}
          subtitle={
            server.transport.type === "stdio"
              ? [server.transport.command, ...server.transport.args.map(poolMcpTextLabel)].join(" ")
              : poolMcpTextLabel(server.transport.url)
          }
          chevron
          onPress={() =>
            navigation.push("AgentPoolMcp", { environmentId: props.environmentId, name })
          }
        />
      ))}
      {servers.map(({ name, server }) => (
        <ToggleRow
          key={`${name}:enabled`}
          title={m(msg`Turn on ${{ server: name }}`)}
          value={server.enabled}
          onChange={(enabled) =>
            save(name, { ...server, enabled }, m(msg("Could not change the server")))
          }
        />
      ))}
    </GroupedSection>
  );
}

export function AgentPoolMcpScreen() {
  const m = useMessages();
  const { environmentId, name } = useRoute().params as SettingsRoutes["AgentPoolMcp"];
  const { data: pool } = usePoolEnvironment(environmentId);
  const setup = usePoolQuery(
    pool === null
      ? agentPoolEnvironment.setup({ environmentId, input: {} })
      : revisionedQuery(
          agentPoolEnvironment.setup({ environmentId, input: {} }),
          pool.setupRevision,
        ),
  );
  const saved =
    name === null
      ? null
      : (setup.data?.setup.find(
          (entry): entry is Extract<PoolSetupEntry, { kind: "mcp_server" }> =>
            entry.kind === "mcp_server" && String(entry.name) === name,
        )?.server ?? null);
  if (setup.data === null) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{setup.error ?? m(msg("Loading…"))}</Note>
        </SettingsPage>
      </View>
    );
  }
  const taken = new Set(
    setup.data.setup.flatMap((entry) =>
      entry.kind === "mcp_server" && entry.server !== null && String(entry.name) !== name
        ? [String(entry.name)]
        : [],
    ),
  );
  return (
    <McpForm environmentId={environmentId} name={name ?? ""} saved={saved} takenNames={taken} />
  );
}

function McpForm(props: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly saved: PoolMcpServer | null;
  readonly takenNames: ReadonlySet<string>;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const saveSecret = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [draft, setDraft] = useState(() => poolMcpDraft(props.name, props.saved));
  const [shareArguments, setShareArguments] = useState(
    () => props.saved !== null && poolMcpSharesArguments(props.saved),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const problem = attempted ? draftProblem(draft, props.takenNames) : undefined;
  const update = (patch: Partial<McpServerDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const http = draft.kind === "http";
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={
            props.saved === null
              ? m(msg("Add a shared MCP server"))
              : m(msg`Edit ${{ server: props.name }}`)
          }
          footer={m(
            msg(
              "Every machine in the pool gets it. Values marked Secret, and anything that looks like a key, stay on this machine. The other machines ask for their own.",
            ),
          )}
          problem={problem === undefined ? undefined : m(draftProblemCopy(problem))}
          separated
        >
          {props.saved === null ? (
            <>
              <ChoiceRow
                title={m(msg("Command"))}
                selected={!http}
                onPress={() => update({ kind: "stdio" })}
              />
              <ChoiceRow
                title={m(msg("URL"))}
                selected={http}
                onPress={() => update({ kind: "http" })}
              />
            </>
          ) : null}
          <FieldRow
            label={m(msg("Name"))}
            defaultValue={draft.name}
            verbatim
            disabled={props.saved !== null || saving}
            onChange={(next) => update({ name: next })}
          />
          {http ? (
            <FieldRow
              label={m(msg("URL"))}
              defaultValue={draft.url}
              verbatim
              disabled={saving}
              onChange={(url) => update({ url })}
            />
          ) : (
            <FieldRow
              label={m(msg("Command"))}
              defaultValue={draft.command}
              verbatim
              disabled={saving}
              onChange={(command) => update({ command })}
            />
          )}
        </GroupedSection>
        {http ? null : (
          <ArgumentsSection
            rows={draft.args}
            locked={saving}
            onChange={(args) => update({ args })}
          />
        )}
        <GroupedSection
          title={http ? m(msg("Headers")) : m(msg("Environment variables"))}
          separated
        >
          {draft.variables.map((variable) => (
            <View key={variable.id}>
              <FieldRow
                label={m(msg("Name"))}
                defaultValue={variable.name}
                verbatim
                disabled={saving}
                onChange={(next) =>
                  update({
                    variables: draft.variables.map((entry) =>
                      entry.id === variable.id ? { ...entry, name: next } : entry,
                    ),
                  })
                }
              />
              <FieldRow
                label={m(msg("Value"))}
                defaultValue={variable.value}
                secret={variable.sensitive}
                stored={variable.savedAs !== undefined}
                disabled={saving}
                onChange={(next) =>
                  update({
                    variables: draft.variables.map((entry) =>
                      entry.id === variable.id ? { ...entry, value: next } : entry,
                    ),
                  })
                }
              />
              <ToggleRow
                title={m(msg("Secret"))}
                value={variable.sensitive}
                disabled={saving}
                onChange={(sensitive) =>
                  update({
                    variables: draft.variables.map((entry) =>
                      entry.id === variable.id ? { ...entry, sensitive } : entry,
                    ),
                  })
                }
              />
            </View>
          ))}
          <ActionRow
            icon="plus"
            title={http ? m(msg("Add header")) : m(msg("Add variable"))}
            disabled={saving}
            onPress={() => update({ variables: [...draft.variables, newVariableDraft()] })}
          />
        </GroupedSection>
        <GroupedSection
          footer={m(
            msg("Turn this on only when none of it is a key. It is then sent to every machine."),
          )}
        >
          <ToggleRow
            title={
              http ? m(msg("Share the URL as written")) : m(msg("Share the arguments as written"))
            }
            value={shareArguments}
            disabled={saving}
            onChange={setShareArguments}
          />
        </GroupedSection>
        {http ? (
          <GroupedSection title={m(msg("Client registration"))} separated>
            <ToggleRow
              title={m(msg("Use a client you registered"))}
              value={draft.oauth.manual}
              disabled={saving}
              onChange={(manual) => update({ oauth: { ...draft.oauth, manual } })}
            />
            {draft.oauth.manual ? (
              <>
                <FieldRow
                  label={m(msg("Client ID"))}
                  defaultValue={draft.oauth.clientId}
                  verbatim
                  disabled={saving}
                  onChange={(clientId) => update({ oauth: { ...draft.oauth, clientId } })}
                />
                <FieldRow
                  label={m(msg("Client secret"))}
                  defaultValue=""
                  secret
                  stored={draft.oauth.secretSaved}
                  disabled={saving}
                  onChange={(clientSecret) => update({ oauth: { ...draft.oauth, clientSecret } })}
                />
              </>
            ) : null}
          </GroupedSection>
        ) : null}
        <GroupedSection>
          <ActionRow
            icon="checkmark"
            title={props.saved === null ? m(msg("Add server")) : m(msg("Save"))}
            busy={saving}
            disabled={saving}
            onPress={() => {
              setAttempted(true);
              if (draftProblem(draft, props.takenNames) !== undefined) return;
              setSaving(true);
              const serverName = draft.name.trim();
              const { server, clientSecret } = poolMcpServer(draft, {
                saved: props.saved,
                shareArguments,
              });
              void edit(
                {
                  environmentId: props.environmentId,
                  input: { edit: { kind: "mcp_server", name: serverName, server } },
                },
                m(msg("Could not save the server")),
              ).then(async (added) => {
                if (added !== null && clientSecret !== null) {
                  await saveSecret(
                    {
                      environmentId: props.environmentId,
                      input: { ref: { server: serverName, variable: null }, value: clientSecret },
                    },
                    m(msg("Could not save the client secret")),
                  );
                }
                setSaving(false);
                if (added !== null && navigation.isFocused()) navigation.goBack();
              });
            }}
          />
          {props.saved === null ? null : (
            <ActionRow
              icon="trash"
              title={m(msg("Remove"))}
              destructive
              disabled={saving}
              onPress={() => {
                void confirm({
                  title: m(msg`Remove ${{ server: props.name }}?`),
                  message: m(msg("It is removed from every machine in the pool.")),
                  confirmText: m(msg("Remove server")),
                  destructive: true,
                }).then((ok) => {
                  if (!ok) return;
                  void edit(
                    {
                      environmentId: props.environmentId,
                      input: { edit: { kind: "mcp_server", name: props.name, server: null } },
                    },
                    m(msg("Could not remove the server")),
                  ).then((removed) => {
                    if (removed && navigation.isFocused()) navigation.goBack();
                  });
                });
              }}
            />
          )}
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

export function AgentPoolSecretScreen() {
  const m = useMessages();
  const { environmentId, server, variable } = useRoute()
    .params as SettingsRoutes["AgentPoolSecret"];
  const navigation = useNavigation();
  const save = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const name = variable ?? m(msg("OAuth client secret"));
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={m(msg`${{ server }} needs ${{ name }}`)}
          footer={m(
            msg(
              "Agents on this machine get the server once you enter it. Each machine keeps its own.",
            ),
          )}
        >
          <FieldRow defaultValue="" secret disabled={busy} placeholder={name} onChange={setValue} />
        </GroupedSection>
        <GroupedSection>
          <ActionRow
            icon="checkmark"
            title={m(msg("Save"))}
            busy={busy}
            disabled={busy || value === ""}
            onPress={() => {
              setBusy(true);
              void save(
                { environmentId, input: { ref: { server, variable }, value } },
                m(msg("Could not save the value")),
              ).then((saved) => {
                setBusy(false);
                if (saved && navigation.isFocused()) navigation.goBack();
              });
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}

export function AgentPoolApproveScreen() {
  const m = useMessages();
  const { environmentId, server } = useRoute().params as SettingsRoutes["AgentPoolApprove"];
  const navigation = useNavigation();
  const { data: pool } = usePoolEnvironment(environmentId);
  const [busy, setBusy] = useState(false);
  const pending = pool?.unapprovedServers.find((entry) => entry.server === server) ?? null;
  if (pending === null) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{m(msg("Loading…"))}</Note>
        </SettingsPage>
      </View>
    );
  }
  return (
    <ApproveBody
      environmentId={environmentId}
      server={pending}
      busy={busy}
      setBusy={setBusy}
      onDone={() => navigation.isFocused() && navigation.goBack()}
    />
  );
}

function ApproveBody(props: {
  readonly environmentId: EnvironmentId;
  readonly server: PoolUnapprovedServer;
  readonly busy: boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly onDone: () => void;
}) {
  const m = useMessages();
  const approve = usePoolCommand(agentPoolEnvironment.approveServer);
  const { command, args, env } = props.server.transport;
  return (
    <View layout={{ flex: 1 }}>
      <SettingsPage>
        <GroupedSection
          title={m(msg`Allow ${{ server: props.server.server }}?`)}
          footer={m(
            msg(
              "This shared server starts the program below on this machine, once you allow it here.",
            ),
          )}
        >
          <TextBlock title={m(msg("Program"))} lines={[command]} />
          {args.length === 0 ? null : (
            <TextBlock
              title={m(msg("Arguments, one per line"))}
              lines={args.map(poolMcpTextLabel)}
            />
          )}
          {env.length === 0 ? null : (
            <TextBlock
              title={m(msg("Environment variables"))}
              lines={env.map((variable) =>
                "secret" in variable
                  ? `${variable.name}=<secret: ${variable.name}>`
                  : `${variable.name}=${variable.value}`,
              )}
            />
          )}
        </GroupedSection>
        <GroupedSection>
          <ActionRow
            icon="checkmark"
            title={m(msg("Allow"))}
            busy={props.busy}
            disabled={props.busy}
            onPress={() => {
              props.setBusy(true);
              void approve(
                {
                  environmentId: props.environmentId,
                  input: { server: props.server.server, fingerprint: props.server.fingerprint },
                },
                m(msg("Could not allow the server")),
              ).then((ok) => {
                props.setBusy(false);
                if (ok) props.onDone();
              });
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
