import { useNavigation } from "@react-navigation/native";
import type { PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListRow } from "../../../components/ui/ListRow";
import { useProjects } from "../../../state/entities";
import { SettingsSection } from "../components/SettingsSection";
import { SettingsSelectRow } from "../components/SettingsSelectRow";
import { pushSettingsPage } from "../settings-navigation";

/** Changes an earlier answer, for any project here and any other machine of the pool. */
export function PoolIgnoredFilesSection(props: {
  readonly environmentId: EnvironmentId;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = props;
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const machines = props.pool.members.filter((member) => !member.self);
  const [projectChoice, setProject] = useState<ProjectId | null>(null);
  const [machineChoice, setMachine] = useState<EnvironmentId | null>(null);
  const project = projects.find((candidate) => candidate.id === projectChoice) ?? projects[0];
  const machine =
    machines.find((candidate) => candidate.environmentId === machineChoice) ?? machines[0];
  if (project === undefined || machine === undefined) return null;
  return (
    <SettingsSection
      title={gt`Files Git ignores`}
      separated
      footer={gt`You're asked the first time a project uses another machine's agent. Change the answer here.`}
    >
      <SettingsSelectRow
        label={gt`Project`}
        value={project.title}
        actions={projects.map((candidate) => ({
          id: candidate.id,
          title: candidate.title,
          state: candidate.id === project.id ? ("on" as const) : ("off" as const),
        }))}
        onSelect={(id) => setProject(projects.find((candidate) => candidate.id === id)?.id ?? null)}
      />
      <SettingsSelectRow
        label={gt`Machine`}
        value={machine.label}
        actions={machines.map((candidate) => ({
          id: candidate.environmentId,
          title: candidate.label,
          state:
            candidate.environmentId === machine.environmentId ? ("on" as const) : ("off" as const),
        }))}
        onSelect={(id) =>
          setMachine(
            machines.find((candidate) => candidate.environmentId === id)?.environmentId ?? null,
          )
        }
      />
      <ListRow
        label={gt`Review files`}
        onPress={() =>
          pushSettingsPage(navigation, "SettingsAgentPoolFiles", {
            environmentId,
            projectId: project.id,
            machineId: machine.environmentId,
            machineLabel: machine.label,
          })
        }
      />
    </SettingsSection>
  );
}
