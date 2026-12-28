import {
  poolMcpDraft,
  poolMcpProblem,
  poolMcpServer,
  poolMcpSharesArguments,
} from "@t3tools/client-runtime/agent-pool-mcp-form";
import type { McpServerDraft } from "@t3tools/client-runtime/mcp-server-form";
import type { PoolMcpServer } from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { useId, useState } from "react";

import { agentPoolEnvironment } from "../../../state/agentPool";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Switch } from "../../ui/switch";
import { McpServerFields } from "../McpServerDialog";
import { usePoolCommand } from "./usePoolCommand";

/** Adds or edits a server of the shared setup. Null `saved` adds one. */
export function PoolMcpDialog({
  environmentId,
  name,
  saved,
  takenNames,
  exists,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly saved: PoolMcpServer | null;
  readonly takenNames: ReadonlySet<string>;
  /** Whether the shared setup still has the server being edited. */
  readonly exists: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const formId = useId();
  const edit = usePoolCommand(agentPoolEnvironment.editSetup);
  const saveSecret = usePoolCommand(agentPoolEnvironment.saveSecret);
  const [draft, setDraft] = useState(() => poolMcpDraft(name, saved));
  const [shareArguments, setShareArguments] = useState(
    () => saved !== null && poolMcpSharesArguments(saved),
  );
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const problem = attempted ? poolMcpProblem(draft, takenNames) : undefined;
  // Saving would add back a server another machine removed. Once gone it stays gone.
  const [removed, setRemoved] = useState(false);
  if (!removed && saved !== null && !exists) setRemoved(true);

  const submit = async () => {
    setAttempted(true);
    if (removed || poolMcpProblem(draft, takenNames) !== undefined) return;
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
    setSaving(false);
    if (added !== null) onClose();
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
            {saved === null ? gt`Add a shared MCP server` : gt`Edit ${{ server: name }}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Every machine in the pool gets it. Values marked Secret, and anything that looks like
              a key, stay on this machine. The other machines ask for their own.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-4"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <McpServerFields
              draft={draft}
              onChange={(patch: Partial<McpServerDraft>) =>
                setDraft((current) => ({ ...current, ...patch }))
              }
              problem={problem}
              nameLocked={saved !== null}
              canChooseKind={saved === null}
            >
              <label className="flex items-start justify-between gap-6 text-sm">
                <span className="grid gap-0.5">
                  <span className="font-medium">
                    {draft.kind === "http" ? (
                      <T>Share the URL as written</T>
                    ) : (
                      <T>Share the arguments as written</T>
                    )}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <T>
                      Turn this on only when none of it is a key. It is then sent to every machine.
                    </T>
                  </span>
                </span>
                <Switch checked={shareArguments} onCheckedChange={setShareArguments} />
              </label>
            </McpServerFields>
            {removed ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                <T>This MCP server no longer exists.</T>
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={saving || removed} aria-busy={saving}>
            {saved === null ? <T>Add server</T> : <T>Save</T>}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
