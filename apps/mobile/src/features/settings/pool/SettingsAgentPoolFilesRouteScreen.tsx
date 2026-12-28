import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import {
  ignoredFilesChoice,
  type IgnoredFilesTarget,
  ignoredPathsBytes,
  leftOutReasonCopy,
  preselectedIgnoredPaths,
} from "@t3tools/client-runtime/agent-pool";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";

import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useEnvironmentQuery } from "../../../state/query";
import { SettingsSection } from "../components/SettingsSection";
import { PoolNote, PoolPage, usePoolCommand } from "./poolPage";

/** Which of a project's ignored files one machine of the pool gets. */
export function SettingsAgentPoolFilesRouteScreen({
  route,
}: StaticScreenProps<Readonly<Pick<IgnoredFilesTarget, keyof IgnoredFilesTarget>>>) {
  const target = route.params;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const listing = useEnvironmentQuery(agentPoolEnvironment.ignoredFilesFor(target));
  const canSave = useAtomValue(
    agentPoolEnvironment.saveIgnoredFiles.permissionAtom(target.environmentId),
  );
  const save = usePoolCommand(agentPoolEnvironment.saveIgnoredFiles);
  // Null while the user hasn't ticked anything, so the machine's suggestion shows.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const data = listing.data;
  const entries = data?.entries ?? [];
  const selected = picked ?? preselectedIgnoredPaths(entries);
  const toggle = (path: string) => {
    const next = new Set(selected);
    if (!next.delete(path)) next.add(path);
    setPicked(next);
  };
  const submit = async () => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    const saved = await save(
      {
        environmentId: target.environmentId,
        input: ignoredFilesChoice({
          projectId: target.projectId,
          environmentId: target.machineId,
          entries,
          selected,
        }),
      },
      gt`Could not save which files to copy`,
    );
    busy.current = false;
    setSaving(false);
    if (saved && navigation.isFocused()) navigation.goBack();
  };
  return (
    <PoolPage
      title={gt`Files Git ignores`}
      confirm={
        canSave && data !== null
          ? { label: gt`Save`, loading: saving, onPress: () => void submit() }
          : undefined
      }
    >
      <PoolNote>{gt`Files Git ignores, for ${{ machine: target.machineLabel }}`}</PoolNote>
      {data === null ? (
        listing.error === null ? (
          <PoolNote>{gt`Checking what Git ignores…`}</PoolNote>
        ) : (
          <SettingsSection problem={listing.error}>
            <ListActionRow icon="arrow.clockwise" label={gt`Retry`} onPress={listing.refresh} />
          </SettingsSection>
        )
      ) : (
        <>
          <SettingsSection
            separated
            footer={[
              gt`The agent works on a copy of this project. Git's ignored files, such as .env, go along only if you tick them. Saved for this project and machine.`,
              ...(entries.length === 0
                ? []
                : [gt`${{ size: formatBytes(ignoredPathsBytes(entries, selected)) }} ticked`]),
            ].join("\n")}
          >
            {entries.length === 0 ? (
              <ListRowLayout label={gt`Git ignores nothing in this project.`} />
            ) : (
              entries.map((entry) => (
                <ListChoiceRow
                  key={entry.path}
                  multiple
                  label={entry.kind === "directory" ? `${entry.path}/` : entry.path}
                  description={formatBytes(entry.bytes)}
                  selected={selected.has(entry.path)}
                  disabled={!canSave || saving}
                  onPress={() => toggle(entry.path)}
                />
              ))
            )}
          </SettingsSection>
          {data.leftOut.length === 0 ? null : (
            <SettingsSection title={gt`Never copied`} separated>
              {data.leftOut.map((left) => (
                <ListRowLayout
                  key={left.path}
                  label={left.path}
                  description={m(leftOutReasonCopy(left.reason))}
                />
              ))}
            </SettingsSection>
          )}
        </>
      )}
    </PoolPage>
  );
}
