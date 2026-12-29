import { useAtomValue } from "@effect/atom-react";
import {
  ignoredFilesChoice,
  ignoredFilesTargets,
  type IgnoredFilesTarget,
  ignoredPathsBytes,
  leftOutReasonCopy,
  preselectedIgnoredPaths,
} from "@t3tools/client-runtime/agent-pool";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes, SettingsRoutes } from "../../routes.ts";
import { agentPoolEnvironment } from "../../state/agentPool.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, Note, SettingsPage, TextBlock, ToggleRow, ValueRow } from "./controls.tsx";
import { chooseOption } from "../../ui/uikit.ts";
import { usePoolCommand, usePoolEnvironment, usePoolQuery } from "./agentPool.ts";

export function usePoolIgnoredFilesGate(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly thread: Parameters<typeof ignoredFilesTargets>[0]["thread"];
}) {
  const m = useMessages();
  const gate = useAtomValue(
    agentPoolEnvironment.ignoredFilesGate(
      ignoredFilesTargets({
        environmentId: input.environmentId,
        projectId: input.projectId,
        providers: input.providers,
        instanceIds: input.instanceIds,
        thread: input.thread,
      }),
    ),
  );
  const { ask } = gate;
  return {
    ask,
    banner:
      ask === null
        ? null
        : {
            title: m(msg`Choose which ignored files ${{ machine: ask.machineLabel }} gets`),
            detail: m(msg("Asked once for this project and machine.")),
          },
    sendBlockReason:
      ask !== null
        ? m(msg`Choose which ignored files ${{ machine: ask.machineLabel }} gets first.`)
        : gate.checking
          ? m(msg("Checking what Git ignores…"))
          : null,
  };
}

export function AgentPoolIgnoredFilesScreen() {
  const params = useRoute().params as DetailRoutes["AgentPoolIgnoredFiles"];
  return <IgnoredFilesForm target={params} />;
}

export function AgentPoolIgnoredFilesSettingsScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["AgentPoolIgnoredFilesSettings"];
  const { data: pool } = usePoolEnvironment(environmentId);
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId && project.isScratch !== true,
  );
  const machines = pool?.members.filter((member) => !member.self) ?? [];
  const [projectId, setProjectId] = useState<ProjectId | null>(null);
  const [machineId, setMachineId] = useState<EnvironmentId | null>(null);
  const project = projects.find((candidate) => candidate.id === projectId) ?? projects[0];
  const machine =
    machines.find((candidate) => candidate.environmentId === machineId) ?? machines[0];
  if (pool === null || pool.poolId == null) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>{m(msg("Loading…"))}</Note>
        </SettingsPage>
      </View>
    );
  }
  if (project === undefined || machine === undefined) {
    return (
      <View layout={{ flex: 1 }}>
        <SettingsPage>
          <Note>
            {m(
              msg(
                "You're asked the first time a project uses another machine's agent. Change the answer here.",
              ),
            )}
          </Note>
        </SettingsPage>
      </View>
    );
  }
  return (
    <IgnoredFilesForm
      target={{
        environmentId,
        projectId: project.id,
        machineId: machine.environmentId,
        machineLabel: machine.label,
      }}
      header={
        <GroupedSection
          title={m(msg("Files Git ignores"))}
          footer={m(
            msg(
              "You're asked the first time a project uses another machine's agent. Change the answer here.",
            ),
          )}
        >
          <ValueRow
            label={m(msg("Project"))}
            value={project.title}
            chevron="menu"
            onPress={() => {
              void chooseOption(
                m(msg("Project")),
                projects.map((candidate) => ({
                  title: candidate.title,
                  selected: candidate.id === project.id,
                })),
              ).then((index) => {
                const next = projects[index];
                if (next) setProjectId(next.id);
              });
            }}
          />
          <ValueRow
            label={m(msg("Machine"))}
            value={machine.label}
            chevron="menu"
            onPress={() => {
              void chooseOption(
                m(msg("Machine")),
                machines.map((candidate) => ({
                  title: candidate.label,
                  selected: candidate.environmentId === machine.environmentId,
                })),
              ).then((index) => {
                const next = machines[index];
                if (next) setMachineId(next.environmentId);
              });
            }}
          />
        </GroupedSection>
      }
    />
  );
}

function IgnoredFilesForm(props: {
  readonly target: IgnoredFilesTarget;
  readonly header?: ReactNode;
}) {
  const m = useMessages();
  const navigation = useNavigation();
  const listing = usePoolQuery(agentPoolEnvironment.ignoredFilesFor(props.target));
  const canSave = useAtomValue(
    agentPoolEnvironment.saveIgnoredFiles.permissionAtom(props.target.environmentId),
  );
  const save = usePoolCommand(agentPoolEnvironment.saveIgnoredFiles);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [saving, setSaving] = useState(false);
  const data = listing.data;
  const entries = data?.entries ?? [];
  const selected = picked ?? preselectedIgnoredPaths(entries);
  const toggle = (path: string, ticked: boolean) => {
    const next = new Set(selected);
    if (ticked) next.add(path);
    else next.delete(path);
    setPicked(next);
  };
  const body = (
    <SettingsPage>
      {props.header}
      <GroupedSection
        title={m(msg`Files Git ignores, for ${{ machine: props.target.machineLabel }}`)}
        footer={m(
          msg(
            "The agent works on a copy of this project. Git's ignored files, such as .env, go along only if you tick them. Saved for this project and machine.",
          ),
        )}
      >
        {data === null ? (
          listing.error === null ? (
            <Note>{m(msg("Checking what Git ignores…"))}</Note>
          ) : (
            <>
              <TextBlock title={listing.error} lines={[]} tone="danger" />
              <ActionRow icon="arrow.clockwise" title={m(msg("Retry"))} onPress={listing.refresh} />
            </>
          )
        ) : entries.length === 0 ? (
          <Note>{m(msg("Git ignores nothing in this project."))}</Note>
        ) : (
          entries.map((entry) => (
            <ToggleRow
              key={entry.path}
              title={entry.kind === "directory" ? `${entry.path}/` : entry.path}
              description={formatBytes(entry.bytes)}
              value={selected.has(entry.path)}
              disabled={!canSave || saving}
              onChange={(ticked) => toggle(entry.path, ticked)}
            />
          ))
        )}
      </GroupedSection>
      {data !== null && data.leftOut.length > 0 ? (
        <GroupedSection title={m(msg("Never copied"))}>
          {data.leftOut.map((left) => (
            <GroupedRow
              key={left.path}
              title={left.path}
              subtitle={m(leftOutReasonCopy(left.reason))}
            />
          ))}
        </GroupedSection>
      ) : null}
      {entries.length === 0 ? null : (
        <Note>{m(msg`${{ size: formatBytes(ignoredPathsBytes(entries, selected)) }} ticked`)}</Note>
      )}
      {canSave ? (
        <GroupedSection>
          <ActionRow
            icon="checkmark"
            title={m(msg("Save"))}
            busy={saving}
            disabled={saving || data === null}
            onPress={() => {
              setSaving(true);
              void save(
                {
                  environmentId: props.target.environmentId,
                  input: ignoredFilesChoice({
                    projectId: props.target.projectId,
                    environmentId: props.target.machineId,
                    entries,
                    selected,
                  }),
                },
                m(msg("Could not save which files to copy")),
              ).then((saved) => {
                setSaving(false);
                if (saved && props.header === undefined && navigation.isFocused())
                  navigation.goBack();
              });
            }}
          />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
  return <View layout={{ flex: 1 }}>{body}</View>;
}
