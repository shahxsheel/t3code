import {
  MAX_POOL_SETUP_BYTES,
  PoolInvite,
  PoolRelativePath,
  type PoolIgnoredEntry,
  type PoolIgnoredFilesChoice,
  type PoolFormerAgent,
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
import {
  isPooledInstanceId,
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { EnvironmentThreadShell } from "./state/models.ts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";
import { mSource, msg, type M } from "gt-i18n";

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
/** What a picked folder holds that isn't part of the skill, and doesn't count towards its size. */
export const isPoolSkillJunk = (path: string) => /(?:^|\/)(?:\.git\/|\.DS_Store$)/.test(path);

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
    return isPoolSkillJunk(inside) ? [] : [{ path: inside, content }];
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

/** Names the machine after whatever is another machine's: "GPT-6 Sol · mox WSL". */
export const withMachineLabel = (
  label: string,
  provider: Pick<ServerProvider, "hostedOn"> | null | undefined,
) => (provider?.hostedOn === undefined ? label : `${label} · ${provider.hostedOn.label}`);

export interface PoolPickProblem {
  /** `ending`: still there, but its machine takes no new work on it. */
  readonly kind: "agent" | "model" | "ending";
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** Null when the pool hasn't said why. */
  readonly reason: PoolFormerAgent["reason"] | null;
  readonly agentName: string | null;
  readonly machineLabel: string | null;
  readonly modelName: string;
  readonly driver: ProviderDriverKind | null;
}

/**
 * Why the picked model of another machine can't take the next message, or null. The app never
 * picks another agent for the user, so the composer keeps this one and says why.
 */
export function poolPickProblem(input: {
  readonly instanceId: ProviderInstanceId | null | undefined;
  readonly model: string | null | undefined;
  readonly providers: ReadonlyArray<
    Pick<
      ServerProvider,
      "instanceId" | "displayName" | "enabled" | "availability" | "hostedOn" | "models"
    >
  >;
  readonly formerAgents: ReadonlyArray<PoolFormerAgent>;
}): PoolPickProblem | null {
  const { instanceId } = input;
  // This machine's own agents keep their old behavior.
  if (instanceId == null || !isPooledInstanceId(instanceId)) return null;
  const model = input.model?.trim() ?? "";
  const former = input.formerAgents.findLast((agent) => agent.instanceId === instanceId);
  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  const hostedOn = provider?.hostedOn;
  const formerModel = former?.models.find((candidate) => candidate.slug === model);
  const slug =
    hostedOn === undefined
      ? null
      : resolveSelectableModel(hostedOn.driver, model, provider!.models);
  const listed = provider?.models.find((candidate) => candidate.slug === slug);
  const problem = (kind: PoolPickProblem["kind"]): PoolPickProblem => ({
    kind,
    instanceId,
    model,
    reason: kind === "ending" ? null : (former?.reason ?? null),
    agentName: former?.name ?? provider?.displayName ?? null,
    machineLabel: former?.machineLabel ?? hostedOn?.label ?? null,
    modelName: listed?.name ?? formerModel?.name ?? (model ? formatModelSlugName(model) : ""),
    driver: former?.driver ?? hostedOn?.driver ?? null,
  });
  const gone =
    provider === undefined ||
    !provider.enabled ||
    provider.availability === "unavailable" ||
    // Without its machine there is only a placeholder. Unexplained, that is a sign-in to renew.
    (hostedOn === undefined && former !== undefined);
  if (gone) return problem("agent");
  if (hostedOn === undefined || model === "") return null;
  if (slug === null) {
    return provider.models.length > 0 || formerModel !== undefined ? problem("model") : null;
  }
  return hostedOn.endingModels?.includes(slug) ? problem("ending") : null;
}

export function poolPickProblemCopy(
  problem: PoolPickProblem,
  resolve: M = mSource,
): { readonly title: string; readonly badge: string; readonly hint: string } {
  const machine = problem.machineLabel ?? resolve(msg("the other machine"));
  const what =
    problem.kind === "agent"
      ? (problem.agentName ?? resolve(msg("This agent")))
      : problem.modelName;
  const pickOther =
    problem.kind === "agent"
      ? resolve(msg("Pick another agent to send your message."))
      : resolve(msg("Pick another model to send your message."));
  if (problem.kind === "ending") {
    return {
      title: resolve(msg`${{ machine }} is about to stop sharing ${{ name: what }}`),
      badge: resolve(msg({ context: "badge on a model about to be taken away" })`Ending`),
      hint: pickOther,
    };
  }
  switch (problem.reason) {
    case "off":
      return {
        title: resolve(msg`The pool is off on ${{ machine }}`),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Off`),
        hint: pickOther,
      };
    case "self_off":
      return {
        title: resolve(msg("The pool is off on this machine")),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Off`),
        hint: resolve(msg("Turn the pool on in Settings, or pick another agent.")),
      };
    case "self_left":
      return {
        title: resolve(msg("This machine left the pool")),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Not shared`),
        hint: pickOther,
      };
    case "removed":
      return {
        title: resolve(msg`${{ machine }} is no longer in the pool`),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Not shared`),
        hint: pickOther,
      };
    case "not_shared":
      return {
        title: resolve(msg`${{ name: what }} is no longer shared by ${{ machine }}`),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Not shared`),
        hint: pickOther,
      };
    case null:
      return {
        title:
          problem.machineLabel === null
            ? resolve(msg`${{ name: what }} isn't available`)
            : resolve(msg`${{ name: what }} isn't available from ${{ machine }}`),
        badge: resolve(msg({ context: "badge on a model that can't be used" })`Unavailable`),
        hint: pickOther,
      };
  }
}

export interface PoolDepartureWatch {
  /** What was last seen over this connection. Null until it first answers. */
  readonly seen: ReadonlyArray<PoolFormerAgent> | null;
  /** The status from before a disconnect, which says nothing new. */
  readonly stale: PoolStatus | null;
}

export const emptyPoolDepartureWatch: PoolDepartureWatch = { seen: null, stale: null };

export interface PoolDeparture {
  readonly agent: PoolFormerAgent;
  /** Set when the agent stayed and only these models went. */
  readonly models: PoolFormerAgent["models"] | null;
}

/**
 * Agents and models of other machines that went away while connected. Nothing on load or
 * reconnect, and nothing for this machine's own switch or leave.
 */
export function watchPoolDepartures(
  watch: PoolDepartureWatch,
  input: {
    readonly connected: boolean;
    readonly status: PoolStatus | null;
    readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "hostedOn" | "models">>;
  },
): { readonly watch: PoolDepartureWatch; readonly departures: ReadonlyArray<PoolDeparture> } {
  const { status } = input;
  if (!input.connected) return { watch: { seen: null, stale: status }, departures: [] };
  if (status === null || status === watch.stale) return { watch, departures: [] };
  const departures = (watch.seen === null ? [] : status.formerAgents).flatMap((agent) => {
    if (agent.reason === "self_off" || agent.reason === "self_left") return [];
    const before = watch.seen!.find((held) => held.instanceId === agent.instanceId);
    const added = agent.models.filter(
      (model) => !before?.models.some((held) => held.slug === model.slug),
    );
    if (before !== undefined && before.reason === agent.reason && added.length === 0) return [];
    const provider = input.providers.find((held) => held.instanceId === agent.instanceId);
    // A list that may not have caught up still holds what went, so look for anything besides it.
    const stays =
      provider?.hostedOn !== undefined &&
      provider.models.some(({ slug }) => !agent.models.some((model) => model.slug === slug));
    return [{ agent, models: stays ? added : null }];
  });
  return { watch: { seen: status.formerAgents, stale: null }, departures };
}

export function poolDepartureTitle(departure: PoolDeparture, resolve: M = mSource): string {
  const { agent, models } = departure;
  const machine = agent.machineLabel;
  if (models !== null) {
    return models.length === 1
      ? resolve(msg`${{ machine }} stopped sharing ${{ name: models[0]!.name }}`)
      : resolve(msg`${{ machine }} stopped sharing some ${{ name: agent.name }} models`);
  }
  switch (agent.reason) {
    case "off":
      return resolve(msg`${{ machine }} turned the pool off`);
    case "removed":
      return resolve(msg`${{ machine }} is no longer in the pool`);
    default:
      return resolve(msg`${{ machine }} stopped sharing ${{ name: agent.name }}`);
  }
}
