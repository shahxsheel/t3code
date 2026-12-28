import { useAtomValue } from "@effect/atom-react";
import {
  ignoredFilesChoice,
  ignoredFilesTargets,
  type IgnoredFilesTarget,
  ignoredPathsBytes,
  leftOutReasonCopy,
  preselectedIgnoredPaths,
} from "@t3tools/client-runtime/agent-pool";
import type { PoolStatus } from "@t3tools/contracts/agentPool";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { T, useGT, useMessages } from "gt-react";
import { FilesIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { formatBytes } from "../../../lib/formatBytes";
import { agentPoolEnvironment } from "../../../state/agentPool";
import { useProjects } from "../../../state/entities";
import type { EnvironmentPresentation } from "../../../state/environments";
import { useEnvironmentQuery } from "../../../state/query";
import type { ComposerBannerStackItem } from "../../chat/ComposerBannerStack";
import { Button } from "../../ui/button";
import { Checkbox } from "../../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";
import { SettingsRow, SettingsSection } from "../settingsLayout";
import { usePoolCommand } from "./usePoolCommand";

function PoolIgnoredFilesDialog({
  target,
  onClose,
}: {
  readonly target: IgnoredFilesTarget;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const listing = useEnvironmentQuery(agentPoolEnvironment.ignoredFilesFor(target));
  const canSave = useAtomValue(
    agentPoolEnvironment.saveIgnoredFiles.permissionAtom(target.environmentId),
  );
  const save = usePoolCommand(agentPoolEnvironment.saveIgnoredFiles);
  // Null while the user hasn't ticked anything, so the machine's suggestion shows.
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
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogPopup className="max-w-xl">
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">
            {gt`Files Git ignores, for ${{ machine: target.machineLabel }}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              The agent works on a copy of this project. Git's ignored files, such as .env, go along
              only if you tick them. Saved for this project and machine.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {data === null ? (
            listing.error === null ? (
              <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
                <Spinner size="xs" aria-hidden />
                <T>Checking what Git ignores…</T>
              </p>
            ) : (
              <div className="grid justify-items-start gap-2">
                <p role="alert" className="text-sm text-destructive-foreground wrap-anywhere">
                  {listing.error}
                </p>
                <Button size="sm" variant="outline" onClick={listing.refresh}>
                  <T>Retry</T>
                </Button>
              </div>
            )
          ) : (
            <div className="grid gap-4">
              {entries.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  <T>Git ignores nothing in this project.</T>
                </p>
              ) : (
                <ul className="grid gap-2">
                  {entries.map((entry) => (
                    <li key={entry.path}>
                      <label className="flex min-w-0 items-start gap-2.5 text-sm">
                        <Checkbox
                          className="mt-0.5"
                          checked={selected.has(entry.path)}
                          disabled={!canSave || saving}
                          onCheckedChange={(ticked) => toggle(entry.path, ticked)}
                        />
                        <span dir="ltr" className="min-w-0 flex-1 break-all font-mono text-xs/5">
                          {entry.kind === "directory" ? `${entry.path}/` : entry.path}
                        </span>
                        <span className="shrink-0 text-xs/5 text-muted-foreground tabular-nums">
                          {formatBytes(entry.bytes)}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              {data.leftOut.length === 0 ? null : (
                <div className="grid gap-1.5 border-t pt-3">
                  <h3 className="text-sm font-medium">
                    <T>Never copied</T>
                  </h3>
                  <ul className="grid gap-1.5">
                    {data.leftOut.map((left) => (
                      <li key={left.path} className="grid text-xs">
                        <span dir="ltr" className="break-all font-mono">
                          {left.path}
                        </span>
                        <span className="text-muted-foreground">
                          {m(leftOutReasonCopy(left.reason))}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {entries.length === 0 ? null : (
            <p className="me-auto self-center text-xs text-muted-foreground tabular-nums">
              {gt`${{ size: formatBytes(ignoredPathsBytes(entries, selected)) }} ticked`}
            </p>
          )}
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {canSave ? (
            <Button
              disabled={saving || data === null}
              onClick={() => {
                setSaving(true);
                void save(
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
                ).then((saved) => {
                  setSaving(false);
                  if (saved) onClose();
                });
              }}
            >
              <T>Save</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** Holds a first send to another machine until the user says which ignored files it gets. */
export function usePoolIgnoredFilesGate(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly thread: Parameters<typeof ignoredFilesTargets>[0]["thread"];
}): {
  readonly bannerItem: ComposerBannerStackItem | null;
  readonly sendBlockReason: string | null;
  readonly dialog: ReactNode;
} {
  const gt = useGT();
  const { environmentId, projectId } = input;
  const gate = useAtomValue(
    agentPoolEnvironment.ignoredFilesGate(
      ignoredFilesTargets({
        environmentId,
        projectId,
        providers: input.providers,
        instanceIds: input.instanceIds,
        thread: input.thread,
      }),
    ),
  );
  const [choosing, setChoosing] = useState<IgnoredFilesTarget | null>(null);
  const { ask } = gate;
  return {
    bannerItem:
      ask === null
        ? null
        : {
            id: "pool-ignored-files",
            variant: "default",
            icon: <FilesIcon />,
            title: gt`Choose which ignored files ${{ machine: ask.machineLabel }} gets`,
            description: gt`Asked once for this project and machine.`,
            actions: (
              <Button size="xs" onClick={() => setChoosing(ask)}>
                <T>Choose files</T>
              </Button>
            ),
          },
    sendBlockReason:
      ask !== null
        ? gt`Choose which ignored files ${{ machine: ask.machineLabel }} gets first.`
        : gate.checking
          ? gt`Checking what Git ignores…`
          : null,
    dialog:
      choosing === null ? null : (
        <PoolIgnoredFilesDialog target={choosing} onClose={() => setChoosing(null)} />
      ),
  };
}

/** Changes an earlier answer, for any project here and any other machine of the pool. */
export function PoolIgnoredFilesSection({
  environment,
  pool,
}: {
  readonly environment: EnvironmentPresentation;
  readonly pool: PoolStatus;
}) {
  const gt = useGT();
  const { environmentId } = environment;
  const projects = useProjects().filter(
    (project) => project.environmentId === environmentId && !project.isScratch,
  );
  const machines = pool.members.filter((member) => !member.self);
  const [projectChoice, setProject] = useState<ProjectId | null>(null);
  const [machineChoice, setMachine] = useState<EnvironmentId | null>(null);
  const [open, setOpen] = useState(false);
  const project = projects.find((candidate) => candidate.id === projectChoice) ?? projects[0];
  const machine =
    machines.find((candidate) => candidate.environmentId === machineChoice) ?? machines[0];
  if (project === undefined || machine === undefined) return null;
  return (
    <SettingsSection id="agent-pool-ignored-files" title={gt`Files Git ignores`}>
      <SettingsRow
        title={gt`Files copied to other machines`}
        description={gt`You're asked the first time a project uses another machine's agent. Change the answer here.`}
      >
        <div className="flex min-w-0 flex-wrap gap-2 pb-2">
          <Select value={project.id} onValueChange={(value) => setProject(value)}>
            <SelectTrigger className="min-w-0 sm:w-48" aria-label={gt`Project`}>
              <SelectValue>{project.title}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {projects.map((candidate) => (
                <SelectItem key={candidate.id} value={candidate.id}>
                  {candidate.title}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Select value={machine.environmentId} onValueChange={(value) => setMachine(value)}>
            <SelectTrigger className="min-w-0 sm:w-48" aria-label={gt`Machine`}>
              <SelectValue>{machine.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {machines.map((candidate) => (
                <SelectItem key={candidate.environmentId} value={candidate.environmentId}>
                  {candidate.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            <T>Review files</T>
          </Button>
        </div>
      </SettingsRow>
      {open ? (
        <PoolIgnoredFilesDialog
          target={{
            environmentId,
            projectId: project.id,
            machineId: machine.environmentId,
            machineLabel: machine.label,
          }}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </SettingsSection>
  );
}
