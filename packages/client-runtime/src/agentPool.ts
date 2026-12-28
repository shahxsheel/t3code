import {
  MAX_POOL_SETUP_BYTES,
  PoolInvite,
  PoolRelativePath,
  type PoolIgnoredEntry,
  type PoolIgnoredFilesChoice,
  type PoolIgnoredFilesResult,
  type PoolSharedModel,
  type PoolSkillFile,
  type PoolStatus,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_POOL_DISCONNECTED_CODE,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { EnvironmentThreadShell } from "./state/models.ts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

/** The whole list of what a machine shares, with some of one agent's models ticked or unticked. */
export function withSharedModels(
  shared: ReadonlyArray<PoolSharedModel>,
  instanceId: ProviderInstanceId,
  models: ReadonlyArray<string>,
  share: boolean,
): ReadonlyArray<PoolSharedModel> {
  const changed = new Set(models);
  const others = shared.filter(
    (held) => held.instanceId !== instanceId || !changed.has(held.model),
  );
  return share ? [...others, ...models.map((model) => ({ instanceId, model }))] : others;
}

export const preselectedIgnoredPaths = (entries: ReadonlyArray<PoolIgnoredEntry>) =>
  new Set<string>(entries.flatMap((entry) => (entry.preselected ? [entry.path] : [])));

export const ignoredPathsBytes = (
  entries: ReadonlyArray<PoolIgnoredEntry>,
  selected: ReadonlySet<string>,
) => entries.reduce((total, entry) => total + (selected.has(entry.path) ? entry.bytes : 0), 0);

/** Whether the user still has to say which ignored files this machine may get. */
export const needsIgnoredFilesAnswer = (result: PoolIgnoredFilesResult) =>
  result.choice === null && result.entries.length > 0;

export const ignoredFilesChoice = (input: {
  readonly projectId: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<PoolIgnoredEntry>;
  readonly selected: ReadonlySet<string>;
}): PoolIgnoredFilesChoice => ({
  projectId: input.projectId,
  environmentId: input.environmentId,
  entries: input.entries.map(({ path }) => ({ path, send: input.selected.has(path) })),
});

export function leftOutReasonCopy(
  reason: PoolIgnoredFilesResult["leftOut"][number]["reason"],
): string {
  switch (reason) {
    case "too_large":
      return msg("Too large to copy.");
    case "unreadable":
      return msg("This machine's user can't read it.");
    case "not_a_file":
      return msg("It isn't a regular file.");
    case "unsupported_name":
      return msg("The other machine can't store this name.");
    case "changing":
      return msg("It was being written to.");
    case "withheld":
      return msg("Git ignores it and it wasn't picked.");
    case "nested_repository":
      return msg("Git couldn't list this repository inside the project.");
  }
}

const isPoolPath = Schema.is(PoolRelativePath);
const isJunk = (path: string) => /(?:^|\/)(?:\.git\/|\.DS_Store$)/.test(path);

export type PoolSkillProblem = "no_skill_file" | "too_large" | "unsupported_name";

export function poolSkillProblemCopy(problem: PoolSkillProblem): string {
  switch (problem) {
    case "no_skill_file":
      return msg("Pick a skill's folder, with a SKILL.md file in it.");
    case "too_large":
      return msg("This skill is too large to share.");
    case "unsupported_name":
      return msg("A file in this skill has a name that can't be shared.");
  }
}

/** A skill as the shared setup holds it, from a folder's files. Their paths start with its name. */
export function poolSkillFromFiles(
  files: ReadonlyArray<{ readonly path: string; readonly content: Uint8Array }>,
):
  | { readonly name: string; readonly files: ReadonlyArray<PoolSkillFile> }
  | { readonly problem: PoolSkillProblem } {
  const name = files[0]?.path.split("/")[0]?.trim() ?? "";
  const own = files.flatMap(({ path, content }) => {
    const inside = path.slice(path.indexOf("/") + 1);
    return isJunk(inside) ? [] : [{ path: inside, content }];
  });
  if (name === "" || !own.some((file) => file.path === "SKILL.md")) {
    return { problem: "no_skill_file" };
  }
  if (name.length > 128) return { problem: "unsupported_name" };
  // Base64 on the wire.
  const bytes = own.reduce((total, file) => total + Math.ceil(file.content.length / 3) * 4, 0);
  if (bytes > MAX_POOL_SETUP_BYTES) return { problem: "too_large" };
  const skill: PoolSkillFile[] = [];
  for (const { path, content } of own) {
    if (!isPoolPath(path)) return { problem: "unsupported_name" };
    skill.push({
      path,
      content,
      // A browser can't read the mode, and a script names its interpreter.
      executable: content[0] === 0x23 && content[1] === 0x21,
    });
  }
  return { name, files: skill };
}

const INVITE_PREFIX = "t3pool:";
const InviteJson = Schema.fromJsonString(PoolInvite);
const encodeInvite = Schema.encodeSync(InviteJson);
const decodeInvite = Schema.decodeUnknownOption(InviteJson);

/** An invite as one line to copy from one machine to another. */
export const formatPoolInvite = (invite: PoolInvite) =>
  `${INVITE_PREFIX}${Base64Url.encode(encodeInvite(invite))}`;

/** Far more than any invite, so a huge paste isn't decoded over and over. */
const MAX_INVITE_CHARS = 8_000;

/**
 * Null when the text holds no invite. Chat apps break the line, and people copy the quotes or
 * words around it too.
 */
export function parsePoolInvite(text: string): PoolInvite | null {
  const start = text.indexOf(INVITE_PREFIX);
  if (start === -1) return null;
  let encoded = "";
  for (const part of text.slice(start + INVITE_PREFIX.length).split(/\s+/)) {
    const chars = /^[\w-]*/.exec(part)?.[0] ?? "";
    encoded += chars;
    if (encoded.length > MAX_INVITE_CHARS) break;
    const json = Base64Url.decodeString(encoded);
    const invite = Result.isFailure(json) ? null : Option.getOrNull(decodeInvite(json.success));
    if (invite !== null) return invite;
    if (chars !== part) break;
  }
  return null;
}

/**
 * The line above the composer for a session's statuses. The pool's lines name their machine
 * themselves; the others come from Pi extensions.
 */
export function extensionStatusLine(
  statuses: ReadonlyArray<{ readonly key: string; readonly text: string }>,
): string {
  const text = statuses.map((status) => status.text).join(" · ");
  return statuses.every((status) => status.key === "agent-pool") ? text : `Pi · ${text}`;
}

/** Only these are ever picked for the user: another machine's agent has to be chosen. */
export const isOnThisMachine = (provider: Pick<ServerProvider, "hostedOn">) =>
  provider.hostedOn === undefined;

/**
 * Whether another machine's agent is listed, online or not. A machine with none of its own then
 * has something to pick, so it isn't one without an agent.
 */
export const hasSharedAgent = (
  providers: ReadonlyArray<{
    readonly enabled: boolean;
    readonly hostedOn?: ServerProvider["hostedOn"] | undefined;
  }>,
) => providers.some((provider) => provider.hostedOn !== undefined && provider.enabled);

/** The machine that has appeared since an invite was made, which means the invite was used. */
export const machineJoinedSince = (before: PoolStatus["members"], members: PoolStatus["members"]) =>
  members.find((member) => !before.some((known) => known.environmentId === member.environmentId)) ??
  null;

/** Picker order: this machine's agents, then other machines', each in the order given. */
export const thisMachineFirst = <T>(
  items: ReadonlyArray<T>,
  providerOf: (item: T) => Pick<ServerProvider, "hostedOn">,
): ReadonlyArray<T> => [
  ...items.filter((item) => isOnThisMachine(providerOf(item))),
  ...items.filter((item) => !isOnThisMachine(providerOf(item))),
];

/**
 * A shareable agent as a sign-in screen reads it, with the pool's sign-in in place of the user's
 * own. Null where the pool can't sign it in. While a setup step is missing the machine can't check,
 * so the status is unknown and both signing in and out should be offered.
 */
export function poolSignInProvider(
  provider: ServerProvider,
  blockedBy: PoolStatus["shareableAgents"][number]["blockedBy"],
): ServerProvider | null {
  const reason = blockedBy?.reason ?? null;
  if (reason === "agent_not_supported" || reason === "platform") return null;
  return {
    ...provider,
    enabled: true,
    installed: true,
    auth: {
      status:
        reason === null ? "authenticated" : reason === "signed_out" ? "unauthenticated" : "unknown",
      canLogout: true,
    },
    ...(provider.setup === undefined
      ? {}
      : { setup: { ...provider.setup, canAuthenticate: true } }),
  };
}

/** A machine that gets a copy of a project, and so whose ignored files the user picks. */
export interface IgnoredFilesTarget {
  /** The environment with the project. */
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** The machine whose agent gets a copy. */
  readonly machineId: EnvironmentId;
  readonly machineLabel: string;
  /** Set for a thread in a worktree, whose own files are listed. */
  readonly threadId?: ThreadId | undefined;
}

/** What to list before the next send. Empty where nothing has to be asked. */
export function ignoredFilesTargets(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | undefined;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "hostedOn">>;
  /** What the next send runs on. */
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  /** The thread the send goes to, once the server has it. */
  readonly thread:
    | {
        readonly id: ThreadId;
        readonly worktreePath: string | null;
        readonly ranOn: ProviderInstanceId | undefined;
      }
    | undefined;
}): ReadonlyArray<IgnoredFilesTarget> {
  const { environmentId, projectId, thread } = input;
  if (projectId === undefined) return [];
  return machinesNeedingFiles(input.providers, input.instanceIds, thread?.ranOn).map((machine) => ({
    environmentId,
    projectId,
    machineId: machine.environmentId,
    machineLabel: machine.label,
    ...(thread?.worktreePath ? { threadId: thread.id } : {}),
  }));
}

/** Whether any of these provider instances is an agent signed in on another machine. */
export function runsOnAnotherMachine(
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "hostedOn">>,
  instanceIds: ReadonlyArray<ProviderInstanceId>,
): boolean {
  return providers.some(
    (provider) => provider.hostedOn !== undefined && instanceIds.includes(provider.instanceId),
  );
}

/**
 * The other machines a send would use for the first time in this thread, each of which needs to
 * know which of the project's ignored files to copy. `ranOn` is the instance the thread already
 * runs on, whose machine was asked when it started.
 */
function machinesNeedingFiles(
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "hostedOn">>,
  instanceIds: ReadonlyArray<ProviderInstanceId>,
  ranOn: ProviderInstanceId | undefined,
): ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }> {
  const machines = new Map<EnvironmentId, string>();
  for (const { instanceId, hostedOn } of providers) {
    if (hostedOn === undefined || instanceId === ranOn || !instanceIds.includes(instanceId)) {
      continue;
    }
    machines.set(hostedOn.environmentId, hostedOn.label);
  }
  return [...machines].map(([environmentId, label]) => ({ environmentId, label }));
}

/** Sent to the agent as written, like any message the user types. */
export const POOL_CONTINUE_MESSAGE = "Continue where you left off.";

export interface PoolContinueOffer {
  readonly runId: RunId;
  /** The machine whose agent ran the turn. */
  readonly machineLabel: string;
  /** Set while that machine is away, when nothing can be sent to it. */
  readonly offline: boolean;
}

/**
 * Whether the thread may continue a turn with one tap: its last turn stopped because the agent's
 * machine was gone, and nothing was sent since. Stop, a usage limit, unsharing and sign-in errors
 * end a turn without that failure code.
 */
export function poolContinueOffer(
  thread: Pick<EnvironmentThreadShell, "latestRun" | "runtime"> | null | undefined,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "providerInstanceId">> | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "hostedOn">>,
): PoolContinueOffer | null {
  const latest = thread?.latestRun;
  if (
    latest?.status !== "failed" ||
    thread?.runtime?.lastErrorCode !== ORCHESTRATION_V2_POOL_DISCONNECTED_CODE ||
    // A queued message is newer than the turn, and the held queue has its own Resume.
    runs === undefined ||
    runs.some((run) => run.status === "queued")
  ) {
    return null;
  }
  const instanceId = runs.find((run) => run.id === latest.runId)?.providerInstanceId;
  // Gone from the list once the machine left the pool or stopped sharing.
  const hostedOn = providers.find((provider) => provider.instanceId === instanceId)?.hostedOn;
  if (hostedOn === undefined) return null;
  return { runId: latest.runId, machineLabel: hostedOn.label, offline: !hostedOn.online };
}
