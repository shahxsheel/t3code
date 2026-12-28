import { useAtomValue } from "@effect/atom-react";
import {
  isPoolSkillJunk,
  poolSkillFromFiles,
  poolSkillProblemCopy,
} from "@t3tools/client-runtime/agent-pool";
import { poolMcpTextLabel } from "@t3tools/client-runtime/agent-pool-mcp-form";
import { revisionedQuery } from "@t3tools/client-runtime/state/revisionedQuery";
import {
  MAX_POOL_SETUP_BYTES,
  type PoolMcpServer,
  type PoolSetupEntry,
  type PoolStatus,
  type PoolUnapprovedServer,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useBlocker } from "@tanstack/react-router";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useRef, useState } from "react";

import { requestConfirmDialog } from "../../../confirmDialog";
import { agentPoolEnvironment } from "../../../state/agentPool";
import type { EnvironmentPresentation } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import type { SettingsScopeSearch } from "../settingsScope";
import { PoolConfirmButton } from "./PoolConfirmButton";
import { PoolMcpDialog } from "./PoolMcpDialog";
import { usePoolCommand } from "./usePoolCommand";

export function PoolSetupSection({
  environment,
  pool,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const canManage = useAtomValue(agentPoolEnvironment.editSetup.permissionAtom(environmentId));
  if (!canManage) {
    return (
      <SettingsSection id="agent-pool-setup" title={gt`Shared setup`}>
        <SettingsRow title={gt`This connection can't see or change the shared setup.`} />
      </SettingsSection>
    );
  }
  return <SharedSetup environment={environment} pool={pool} />;
}

function SharedSetup({
  environment,
  pool,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const { environmentId, label } = environment;
  const setup = useEnvironmentQuery(
    revisionedQuery(agentPoolEnvironment.setup({ environmentId, input: {} }), pool.setupRevision),
  );
  const entries = setup.data?.setup;
  return (
    <>
      {pool.unapprovedServers.length + pool.missingSecrets.length > 0 ? (
        <SettingsSection id="agent-pool-needed" title={gt`Needed on ${{ machine: label }}`}>
          {pool.unapprovedServers.map((server) => (
            <ApprovalRow key={server.server} environmentId={environmentId} server={server} />
          ))}
          {pool.missingSecrets.map((ref) => (
            <SecretRow
              key={`${ref.server}/${ref.variable ?? ""}`}
              environmentId={environmentId}
              secret={ref}
              entries={entries ?? []}
            />
          ))}
        </SettingsSection>
      ) : null}
      {entries === undefined ? (
        <SettingsSection id="agent-pool-setup" title={gt`Shared setup`}>
          {setup.error === null ? (
            <SettingsRow title={gt`Loading…`} role="status" />
          ) : (
            <SettingsRow
              title={gt`Could not load the shared setup`}
              description={setup.error}
              control={
                <Button size="sm" variant="outline" onClick={setup.refresh}>
                  <T>Retry</T>
                </Button>
              }
            />
          )}
        </SettingsSection>
      ) : (
        <>
          <InstructionsSection environmentId={environmentId} entries={entries} />
          <SkillsSection environmentId={environmentId} entries={entries} />
          <McpSection environmentId={environmentId} entries={entries} />
        </>
      )}
    </>
  );
}

function ApprovalRow({
  environmentId,
  server,
}: {
  readonly environmentId: EnvironmentId;
  readonly server: PoolUnapprovedServer;
}) {
  const gt = useGT();
  const approve = usePoolCommand(agentPoolEnvironment.approveServer);
  const [busy, setBusy] = useState(false);
  const { command, args, env } = server.transport;
  return (
    <SettingsRow
      title={<span className="wrap-anywhere">{gt`Allow ${{ server: server.server }}?`}</span>}
      description={gt`This shared server starts the program below on this machine, once you allow it here.`}
      control={
        <Button
          size="sm"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void approve(
              {
                environmentId,
                input: { server: server.server, fingerprint: server.fingerprint },
              },
              gt`Could not allow the server`,
            ).then(() => setBusy(false));
          }}
        >
          <T>Allow</T>
        </Button>
      }
    >
      <dl className="grid min-w-0 gap-2 pt-2 pb-2 text-xs">
        <Detail term={<T>Program</T>} values={[command]} />
        {args.length === 0 ? null : (
          <Detail term={<T>Arguments, one per line</T>} values={args.map(poolMcpTextLabel)} />
        )}
        {env.length === 0 ? null : (
          <Detail
            term={<T>Environment variables</T>}
            values={env.map((variable) =>
              "secret" in variable
                ? `${variable.name}=<secret: ${variable.name}>`
                : `${variable.name}=${variable.value}`,
            )}
          />
        )}
      </dl>
    </SettingsRow>
  );
}

function Detail({
  term,
  values,
}: {
  readonly term: React.ReactNode;
  readonly values: ReadonlyArray<string>;
}) {
  return (
    <div className="grid gap-1">
      <dt className="text-muted-foreground">{term}</dt>
      <dd
        dir="ltr"
        className="max-h-48 min-w-0 overflow-y-auto rounded-md border bg-muted/40 px-2 py-1.5 font-mono"
      >
        {values.map((value, index) => (
          // Arguments repeat, and the list never reorders under one fingerprint.
          // oxlint-disable-next-line react/no-array-index-key
          <span key={index} className="block whitespace-pre-wrap break-all">
            {value}
          </span>
        ))}
      </dd>
    </div>
  );
}

/** What a shared server runs or calls, with its secrets named. */
const serverLine = ({ transport }: PoolMcpServer) =>
  transport.type === "stdio"
    ? [transport.command, ...transport.args.map(poolMcpTextLabel)].join(" ")
    : poolMcpTextLabel(transport.url);

function SecretRow({
  environmentId,
  secret,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly secret: PoolStatus["missingSecrets"][number];
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const save = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const name = secret.variable ?? gt`OAuth client secret`;
  const entry = entries.find((held) => held.kind === "mcp_server" && held.name === secret.server);
  const line = entry?.kind === "mcp_server" && entry.server ? serverLine(entry.server) : "";
  // A key cut out of the URL or an argument has no name of its own, so show where it goes.
  const inLine = line.includes(poolMcpTextLabel([{ secret: name }]));
  return (
    <SettingsRow
      title={
        <span className="wrap-anywhere">{gt`${{ server: secret.server }} needs ${{ name }}`}</span>
      }
      description={gt`Agents on this machine get the server once you enter it. Each machine keeps its own.`}
    >
      {inLine ? (
        <code dir="ltr" className="mt-2 block text-xs break-all text-muted-foreground">
          {line}
        </code>
      ) : null}
      <form
        className="flex min-w-0 gap-2 pt-2 pb-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (value === "") return;
          setBusy(true);
          void save(
            { environmentId, input: { ref: secret, value } },
            gt`Could not save the value`,
          ).then((saved) => {
            setBusy(false);
            if (saved) setValue("");
          });
        }}
      >
        <Input
          size="sm"
          type="password"
          className="min-w-0 flex-1"
          autoComplete="off"
          spellCheck={false}
          aria-label={name}
          value={value}
          onChange={(event) => setValue(event.target.value)}
        />
        <Button type="submit" size="sm" variant="outline" disabled={busy || value === ""}>
          <T>Save</T>
        </Button>
      </form>
    </SettingsRow>
  );
}

function InstructionsSection({
  environmentId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const entry = entries.find((held) => held.kind === "instructions");
  const stored = entry?.kind === "instructions" ? entry.text : "";
  const version = entry ? `${entry.version.counter}.${entry.version.environmentId}` : "";
  // The setup is read again after a save answers, and until then holds the text it replaced.
  const [sent, setSent] = useState<{ readonly text: string; readonly over: string } | null>(null);
  const saved = sent?.over === version ? sent.text : stored;
  // Null while unedited, so another machine's edit shows as it arrives.
  const [draft, setDraft] = useState<{ readonly text: string; readonly from: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = draft !== null && draft.text !== saved;
  const value = dirty ? draft.text : saved;
  useBlocker({
    shouldBlockFn: async ({ current, next }) =>
      dirty &&
      // Another page, or another machine's setup on this one.
      (current.pathname !== next.pathname ||
        (current.search as SettingsScopeSearch).machine !==
          (next.search as SettingsScopeSearch).machine) &&
      !(await (requestConfirmDialog(
        gt`Leave without saving? Your changes to the shared instructions are lost.`,
        { variant: "destructive" },
      ) ?? Promise.resolve(false))),
    enableBeforeUnload: () => dirty,
  });
  const save = async () => {
    setSaving(true);
    const result = await edit(
      { environmentId, input: { edit: { kind: "instructions", text: value } } },
      gt`Could not save the instructions`,
    );
    setSaving(false);
    if (!result) return;
    setSent({ text: value, over: version });
    // Typing while it saved keeps the newer text.
    setDraft((held) =>
      held === null || held.text === value ? null : { text: held.text, from: value },
    );
  };
  return (
    <SettingsSection id="agent-pool-setup" title={gt`Shared instructions`}>
      <SettingsRow
        title={gt`Instructions`}
        description={gt`Agents on every machine in the pool get these. If two machines change them while apart, the newer change wins.`}
        control={
          dirty ? (
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
                <T>Discard</T>
              </Button>
              <Button size="sm" disabled={saving} onClick={() => void save()}>
                <T>Save</T>
              </Button>
            </div>
          ) : null
        }
      >
        <div className="grid gap-2 pb-2">
          <Textarea
            aria-label={gt`Shared instructions`}
            rows={6}
            dir="auto"
            value={value}
            maxLength={256 * 1024}
            onChange={(event) => {
              const text = event.target.value;
              setDraft(text === saved ? null : { text, from: draft?.from ?? saved });
            }}
          />
          {dirty && !saving && draft.from !== saved ? (
            <p role="status" className="text-xs text-warning-foreground">
              <T>
                Another machine changed these while you were editing. Saving replaces its change;
                Discard shows it.
              </T>
            </p>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}

function SkillsSection({
  environmentId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const m = useMessages();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const input = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(false);
  const skills = entries.flatMap((entry) =>
    entry.kind === "skill" && entry.files !== null
      ? [{ name: entry.name, files: entry.files.length }]
      : [],
  );
  const add = async (folder: ReadonlyArray<File>) => {
    const picked = folder.filter((file) => !isPoolSkillJunk(file.webkitRelativePath));
    const failed = (description: string) =>
      toastManager.add({ type: "error", title: gt`Could not add the skill`, description });
    // Checked first, so a large folder picked by mistake is never read into memory.
    if (picked.reduce((total, file) => total + file.size, 0) > MAX_POOL_SETUP_BYTES) {
      failed(m(poolSkillProblemCopy("too_large")));
      return;
    }
    setAdding(true);
    try {
      const skill = poolSkillFromFiles(
        await Promise.all(
          picked.map(async (file) => ({
            path: file.webkitRelativePath,
            content: new Uint8Array(await file.arrayBuffer()),
          })),
        ),
      );
      if ("problem" in skill) failed(m(poolSkillProblemCopy(skill.problem)));
      else {
        const added = await edit(
          { environmentId, input: { edit: { kind: "skill", ...skill } } },
          gt`Could not add the skill`,
        );
        // Replacing a skill can leave the list looking the same.
        if (added !== null) {
          toastManager.add({ type: "success", title: gt`Added ${{ skill: skill.name }}` });
        }
      }
    } catch {
      failed(gt`Its files could not be read.`);
    }
    setAdding(false);
  };
  return (
    <SettingsSection id="agent-pool-skills" title={gt`Shared skills`}>
      <SettingsRow
        title={gt`Skills`}
        description={gt`Pick a skill's folder to copy it to every machine. A folder with the same name replaces that skill.`}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={adding}
            onClick={() => input.current?.click()}
          >
            <PlusIcon aria-hidden />
            <T>Add skill</T>
          </Button>
        }
      >
        <input
          ref={input}
          type="file"
          className="hidden"
          aria-label={gt`Skill folder`}
          {...{ webkitdirectory: "" }}
          onChange={(event) => {
            const picked = [...(event.target.files ?? [])];
            event.target.value = "";
            if (picked.length > 0) void add(picked);
          }}
        />
      </SettingsRow>
      {skills.map((skill) => (
        <SettingsRow
          key={skill.name}
          title={<span className="wrap-anywhere">{skill.name}</span>}
          description={gt`${plural(
            { count: skill.files },
            {
              one: part`${{ count: skill.files }} file`,
              other: part`${{ count: skill.files }} files`,
            },
          )}`}
          control={
            <PoolConfirmButton
              label={<T>Remove</T>}
              title={
                <T>
                  Remove <Var>{skill.name}</Var>?
                </T>
              }
              description={<T>It is removed from every machine in the pool.</T>}
              confirmLabel={<T>Remove skill</T>}
              onConfirm={() =>
                void edit(
                  {
                    environmentId,
                    input: { edit: { kind: "skill", name: skill.name, files: null } },
                  },
                  gt`Could not remove the skill`,
                )
              }
            />
          }
        />
      ))}
    </SettingsSection>
  );
}

function McpSection({
  environmentId,
  entries,
}: {
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolSetupEntry>;
}) {
  const gt = useGT();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const [dialog, setDialog] = useState<{
    readonly name: string;
    readonly saved: PoolMcpServer | null;
  } | null>(null);
  const servers = entries.flatMap((entry) =>
    entry.kind === "mcp_server" && entry.server !== null
      ? [{ name: String(entry.name), server: entry.server }]
      : [],
  );
  const save = (name: string, server: PoolMcpServer | null, failureTitle: string) =>
    void edit(
      { environmentId, input: { edit: { kind: "mcp_server", name, server } } },
      failureTitle,
    );
  return (
    <SettingsSection id="agent-pool-mcp" title={gt`Shared MCP servers`}>
      <SettingsRow
        title={gt`MCP servers`}
        description={gt`Agents on every machine in the pool get these.`}
        control={
          <Button size="sm" variant="outline" onClick={() => setDialog({ name: "", saved: null })}>
            <PlusIcon aria-hidden />
            <T>Add server</T>
          </Button>
        }
      />
      {servers.map(({ name, server }) => (
        <SettingsRow
          key={name}
          title={<span className="wrap-anywhere">{name}</span>}
          description={
            <code dir="ltr" className="block break-all font-mono">
              {serverLine(server)}
            </code>
          }
          control={
            <div className="flex items-center gap-2">
              <Button size="xs" variant="ghost" onClick={() => setDialog({ name, saved: server })}>
                <T>Edit</T>
              </Button>
              <PoolConfirmButton
                label={<T>Remove</T>}
                title={
                  <T>
                    Remove <Var>{name}</Var>?
                  </T>
                }
                description={<T>It is removed from every machine in the pool.</T>}
                confirmLabel={<T>Remove server</T>}
                onConfirm={() => save(name, null, gt`Could not remove the server`)}
              />
              <Switch
                checked={server.enabled}
                aria-label={gt`Turn on ${{ server: name }}`}
                onCheckedChange={(enabled) =>
                  save(name, { ...server, enabled }, gt`Could not change the server`)
                }
              />
            </div>
          }
        />
      ))}
      {dialog === null ? null : (
        <PoolMcpDialog
          environmentId={environmentId}
          name={dialog.name}
          saved={dialog.saved}
          exists={servers.some(({ name }) => name === dialog.name)}
          takenNames={new Set(servers.flatMap(({ name }) => (name === dialog.name ? [] : [name])))}
          onClose={() => setDialog(null)}
        />
      )}
    </SettingsSection>
  );
}
