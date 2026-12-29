import * as Schema from "effect/Schema";

import {
  McpServerName,
  McpServerOAuth,
  McpStdioTransport,
  McpHttpTransport,
} from "./agentTools.ts";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  IsoDateTime,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderModel } from "./server.ts";

export const AgentPoolId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("AgentPoolId"),
);
export type AgentPoolId = typeof AgentPoolId.Type;

/**
 * Orders edits made on different machines. An edit takes the highest counter its machine has seen
 * plus one, so two edits made apart can share a counter; the environment id then decides, the same
 * way on every machine.
 */
export const PoolVersion = Schema.Struct({
  counter: NonNegativeInt,
  environmentId: EnvironmentId,
});
export type PoolVersion = typeof PoolVersion.Type;

export const isNewerPoolVersion = (candidate: PoolVersion, held: PoolVersion): boolean =>
  candidate.counter === held.counter
    ? candidate.environmentId > held.environmentId
    : candidate.counter > held.counter;

const MAX_POOL_PATH_CHARS = 4_096;

const isPoolRelativePath = Schema.makeFilter(
  (path: string) =>
    path.length > 0 &&
    path.length <= MAX_POOL_PATH_CHARS &&
    !path.includes("\0") &&
    path.split("/").every(
      (segment) =>
        segment !== "" &&
        segment !== "." &&
        segment !== ".." &&
        // macOS file systems ignore case, so `.GIT/hooks` would still be the repository's hooks.
        segment.toLowerCase() !== ".git",
    ),
  { expected: "a path inside the project and outside .git" },
);

/** `/`-separated and relative to the project's folder. Never names anything in a `.git` folder. */
export const PoolRelativePath = Schema.String.check(isPoolRelativePath).pipe(
  Schema.brand("PoolRelativePath"),
);
export type PoolRelativePath = typeof PoolRelativePath.Type;

export const PoolSharedModel = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
});
export type PoolSharedModel = typeof PoolSharedModel.Type;

/** How many tasks of other machines one of a machine's agents runs at a time. */
export const PoolTaskLimit = Schema.Struct({ instanceId: ProviderInstanceId, max: PositiveInt });
export type PoolTaskLimit = typeof PoolTaskLimit.Type;

export const PoolMember = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** SPKI PEM of the machine's own Ed25519 key. Being listed with it is the whole permission. */
  publicKey: TrimmedNonEmptyString,
  /** Where the machine answers, best first: local network, Tailscale or T3 Connect. */
  urls: Schema.Array(TrimmedNonEmptyString),
  sharedModels: Schema.Array(PoolSharedModel),
  /** Agents without an entry have no limit. Only the machine itself enforces them. */
  taskLimits: Schema.optionalKey(Schema.Array(PoolTaskLimit)),
  /**
   * The user turned the pool off on this machine. It stays a member and keeps what it shared, but
   * until it is on again it shares nothing and uses nothing.
   */
  off: Schema.optionalKey(Schema.Boolean),
  /**
   * Counts how often the machine was let in. Only accepting an invite raises it, which is what
   * separates joining again from a member that hasn't heard of the removal.
   */
  generation: NonNegativeInt,
  /** Kept after a machine leaves. No edit undoes it within the same generation. */
  removed: Schema.Boolean,
  version: PoolVersion,
});
export type PoolMember = typeof PoolMember.Type;

// The secret form comes first: a value sent beside `secret` is dropped, never stored.
const PoolMcpVariable = Schema.Union([
  Schema.Struct({ name: TrimmedNonEmptyString, secret: Schema.Literal(true) }),
  Schema.Struct({ name: TrimmedNonEmptyString, value: Schema.String }),
]);

/** Text in order, with each key-like part replaced by the name machines keep their own value under. */
export const PoolMcpText = Schema.Array(
  Schema.Union([Schema.String, Schema.Struct({ secret: TrimmedNonEmptyString })]),
);
export type PoolMcpText = typeof PoolMcpText.Type;

const PoolMcpStdioTransport = Schema.Struct({
  ...McpStdioTransport.fields,
  args: Schema.Array(PoolMcpText),
  env: Schema.Array(PoolMcpVariable),
});

/**
 * An `McpServerConfig` that names its secrets without holding them; each machine asks for its own.
 * An edit may carry values: `editSetup` keeps on its own machine all it doesn't find in `safe`.
 */
export const PoolMcpServer = Schema.Struct({
  enabled: Schema.Boolean,
  /** The exact values the user marked safe to share. A changed value has to be marked again. */
  safe: Schema.Array(Schema.String),
  transport: Schema.Union([
    PoolMcpStdioTransport,
    Schema.Struct({
      ...McpHttpTransport.fields,
      url: PoolMcpText,
      headers: Schema.Array(PoolMcpVariable),
      oauth: Schema.optionalKey(
        Schema.Struct({
          ...McpServerOAuth.fields,
          clientSecret: Schema.optionalKey(Schema.Struct({ secret: Schema.Literal(true) })),
        }),
      ),
    }),
  ]),
});
export type PoolMcpServer = typeof PoolMcpServer.Type;

export const PoolSkillFile = Schema.Struct({
  path: PoolRelativePath,
  content: Schema.Uint8ArrayFromBase64,
  executable: Schema.Boolean,
});
export type PoolSkillFile = typeof PoolSkillFile.Type;

const setupFields = {
  instructions: {
    kind: Schema.Literal("instructions"),
    text: Schema.String.check(Schema.isMaxLength(256 * 1024)),
  },
  skill: {
    kind: Schema.Literal("skill"),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
    files: Schema.NullOr(Schema.Array(PoolSkillFile)),
  },
  mcpServer: {
    kind: Schema.Literal("mcp_server"),
    name: McpServerName,
    server: Schema.NullOr(PoolMcpServer),
  },
};

/** Adds or replaces one part of the shared setup. A null body removes it. */
export const PoolSetupEdit = Schema.Union([
  Schema.Struct(setupFields.instructions),
  Schema.Struct(setupFields.skill),
  Schema.Struct(setupFields.mcpServer),
]);
export type PoolSetupEdit = typeof PoolSetupEdit.Type;

/**
 * One separately versioned part of the shared setup. Two machines editing different entries keep
 * both edits; for the same entry the newer version wins. A removal is kept, with its null body.
 */
export const PoolSetupEntry = Schema.Union([
  Schema.Struct({ ...setupFields.instructions, version: PoolVersion }),
  Schema.Struct({ ...setupFields.skill, version: PoolVersion }),
  Schema.Struct({ ...setupFields.mcpServer, version: PoolVersion }),
]);
export type PoolSetupEntry = typeof PoolSetupEntry.Type;

/** Encoded size of the whole setup; an edit past it is refused, so the state fits in one frame. */
export const MAX_POOL_SETUP_BYTES = 8 * 1024 * 1024;

/** What every member holds a copy of. It is merged entry by entry, so any subset may be sent. */
export const PoolState = Schema.Struct({
  poolId: AgentPoolId,
  members: Schema.Array(PoolMember),
  setup: Schema.Array(PoolSetupEntry),
});
export type PoolState = typeof PoolState.Type;

/** Lets one machine in, once. Whoever holds it can join, so treat it like a pairing link. */
export const POOL_INVITE_LIFETIME_MS = 10 * 60_000;

export const PoolInvite = Schema.Struct({
  urls: Schema.Array(TrimmedNonEmptyString),
  code: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type PoolInvite = typeof PoolInvite.Type;

export const POOL_JOIN_ROUTE = "/api/pool/join";

export const PoolJoinRequest = Schema.Struct({
  code: TrimmedNonEmptyString,
  member: PoolMember,
});
export type PoolJoinRequest = typeof PoolJoinRequest.Type;

export const PoolSecretRef = Schema.Struct({
  server: McpServerName,
  /** A variable, a header or a `PoolMcpText` secret. Null is the server's OAuth client secret. */
  variable: Schema.NullOr(TrimmedNonEmptyString),
});
export type PoolSecretRef = typeof PoolSecretRef.Type;

/** A shared server that starts a program here once this machine's user allows it. */
export const PoolUnapprovedServer = Schema.Struct({
  server: McpServerName,
  /** What would run, with its secrets named. */
  transport: PoolMcpStdioTransport,
  /** Names exactly this definition, so an approval can't reach one that changed meanwhile. */
  fingerprint: TrimmedNonEmptyString,
});
export type PoolUnapprovedServer = typeof PoolUnapprovedServer.Type;

/** One of a machine's agents, as the whole pool may know it: whether it is shared, and as what. */
export const PoolMachineAgent = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  name: TrimmedNonEmptyString,
  /** `unavailable`: ticked, but it can't run now, such as while signed out. */
  state: Schema.Literals(["shared", "not_shared", "unavailable"]),
  /** Only the shared ones, in the machine's own order. */
  models: Schema.Array(Schema.Struct({ slug: TrimmedNonEmptyString, name: TrimmedNonEmptyString })),
});
export type PoolMachineAgent = typeof PoolMachineAgent.Type;

/** A turn another machine runs on this one's agent. Says nothing about its project. */
export const PoolTask = Schema.Struct({
  taskId: TrimmedNonEmptyString,
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  /** The machine it works for. */
  environmentId: EnvironmentId,
  machineLabel: TrimmedNonEmptyString,
  /** `waiting` for a place under the agent's limit. */
  state: Schema.Literals(["running", "waiting"]),
  /** When it started, or started waiting. */
  since: IsoDateTime,
});
export type PoolTask = typeof PoolTask.Type;

/**
 * What to do when a change would stop tasks of other machines: say which and change nothing, apply
 * it once they finish while refusing new ones, or stop them. Absent means `stop`.
 */
export const PoolWhenBusy = Schema.Literals(["ask", "wait", "stop"]);
export type PoolWhenBusy = typeof PoolWhenBusy.Type;

/** `busy` answers `ask`: nothing changed. `waiting`: it is now the status's `pendingChange`. */
export const PoolChangeResult = Schema.Struct({
  outcome: Schema.Literals(["done", "waiting", "busy"]),
  /** The running tasks it would stop or waits for. */
  tasks: Schema.Array(PoolTask),
});
export type PoolChangeResult = typeof PoolChangeResult.Type;

/** A change that waits for running tasks. A newer change replaces it. */
export const PoolPendingChange = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("sharing"),
    models: Schema.Array(PoolSharedModel),
    taskLimits: Schema.Array(PoolTaskLimit),
  }),
  Schema.Struct({ kind: Schema.Literal("off") }),
  Schema.Struct({ kind: Schema.Literal("leave") }),
  Schema.Struct({ kind: Schema.Literal("remove_member"), environmentId: EnvironmentId }),
  Schema.Struct({ kind: Schema.Literal("sign_out"), instanceId: ProviderInstanceId }),
]);
export type PoolPendingChange = typeof PoolPendingChange.Type;

/**
 * An agent or model of another machine that this one could use and no longer can, so a thread that
 * has it picked can say what happened instead of quietly moving to another agent.
 */
export const PoolFormerAgent = Schema.Struct({
  /** The provider instance it had on this machine. */
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  name: TrimmedNonEmptyString,
  machineLabel: TrimmedNonEmptyString,
  /** The models that went away. */
  models: Schema.Array(Schema.Struct({ slug: TrimmedNonEmptyString, name: TrimmedNonEmptyString })),
  /** `off`: its machine turned the pool off. `self_off` and `self_left` are about this machine. */
  reason: Schema.Literals(["not_shared", "off", "removed", "self_off", "self_left"]),
  endedAt: IsoDateTime,
});
export type PoolFormerAgent = typeof PoolFormerAgent.Type;

/** What this machine's clients see of the pool. Live, never saved. */
export const PoolStatus = Schema.Struct({
  /** Null when this machine hasn't joined. */
  poolId: Schema.NullOr(AgentPoolId),
  /** False while this machine is in a pool and the user has it turned off here. */
  enabled: Schema.Boolean,
  members: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: TrimmedNonEmptyString,
      self: Schema.Boolean,
      online: Schema.Boolean,
      /** The user turned the pool off there. */
      off: Schema.Boolean,
      /** As last heard from the machine. Empty until then, unlike `sharedModels`. */
      agents: Schema.Array(PoolMachineAgent),
      /**
       * Whether everything between the two machines travels encrypted, over https or Tailscale.
       * Null for this machine and while offline.
       */
      encrypted: Schema.NullOr(Schema.Boolean),
      sharedModels: Schema.Array(PoolSharedModel),
    }),
  ),
  /**
   * This machine's agents, with why one can't be shared or what to set up first. The pool has its
   * own sign-in per agent: `signed_out` is about that one, never about the user's own login.
   */
  shareableAgents: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      models: Schema.optionalKey(Schema.Array(ServerProviderModel)),
      blockedBy: Schema.NullOr(
        Schema.Struct({
          reason: Schema.Literals([
            "agent_not_supported",
            "sandbox_setup",
            "platform",
            "signed_out",
          ]),
          message: TrimmedNonEmptyString,
        }),
      ),
    }),
  ),
  /** This machine's own limits. */
  taskLimits: Schema.Array(PoolTaskLimit),
  /** What other machines run on this one's agents now, oldest first. */
  tasks: Schema.Array(PoolTask),
  pendingChange: Schema.NullOr(PoolPendingChange),
  /** Kept after leaving the pool too. An agent that is shared again is taken off. */
  formerAgents: Schema.Array(PoolFormerAgent),
  /** Whether this machine has an address other machines can use. False while not joined. */
  hasAddress: Schema.Boolean,
  /** Changes when the shared setup does, so clients know to read it again. */
  setupRevision: Schema.String,
  missingSecrets: Schema.Array(PoolSecretRef),
  /** Enabled servers that agents don't get until `approveServer`. */
  unapprovedServers: Schema.Array(PoolUnapprovedServer),
});
export type PoolStatus = typeof PoolStatus.Type;

export const PoolJoinInput = Schema.Struct({
  /** Null starts a new pool. */
  invite: Schema.NullOr(PoolInvite),
});
export const PoolCancelInviteInput = Schema.Struct({ code: TrimmedNonEmptyString });
const whenBusy = Schema.optionalKey(PoolWhenBusy);
export const PoolLeaveInput = Schema.Struct({ whenBusy });
export const PoolSetEnabledInput = Schema.Struct({ enabled: Schema.Boolean, whenBusy });
export const PoolRemoveMemberInput = Schema.Struct({ environmentId: EnvironmentId, whenBusy });
export const PoolSignOutInput = Schema.Struct({ instanceId: ProviderInstanceId, whenBusy });
export const PoolStopTaskInput = Schema.Struct({ taskId: TrimmedNonEmptyString });
export const PoolSetSharedModelsInput = Schema.Struct({
  models: Schema.Array(PoolSharedModel),
  /** Absent keeps the limits there are. */
  taskLimits: Schema.optionalKey(Schema.Array(PoolTaskLimit)),
  whenBusy,
});
export const PoolEditSetupInput = Schema.Struct({ edit: PoolSetupEdit });
export const PoolSaveSecretInput = Schema.Struct({
  ref: PoolSecretRef,
  value: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64 * 1024)),
});
export const PoolApproveServerInput = Schema.Struct({
  server: McpServerName,
  /** From the `PoolUnapprovedServer` the user was shown. */
  fingerprint: TrimmedNonEmptyString,
});
export const PoolSetupResult = Schema.Struct({ setup: Schema.Array(PoolSetupEntry) });

/** Why a client's change to the pool was refused, in words for the user. */
export class PoolRequestError extends Schema.TaggedError<PoolRequestError>()("PoolRequestError", {
  message: Schema.String,
}) {}

export const POOL_LARGE_IGNORED_FOLDER_BYTES = 1_000_000_000;

/** A file or folder Git ignores, as the first-use prompt offers it. */
export const PoolIgnoredEntry = Schema.Struct({
  path: PoolRelativePath,
  kind: Schema.Literals(["file", "directory"]),
  bytes: NonNegativeInt,
  preselected: Schema.Boolean,
});
export type PoolIgnoredEntry = typeof PoolIgnoredEntry.Type;

/**
 * Saved on the project's machine, per project and machine that runs the agent. An ignored path
 * that is neither listed nor inside a listed folder was never offered, so it isn't sent.
 */
export const PoolIgnoredFilesChoice = Schema.Struct({
  projectId: ProjectId,
  environmentId: EnvironmentId,
  entries: Schema.Array(Schema.Struct({ path: PoolRelativePath, send: Schema.Boolean })),
});
export type PoolIgnoredFilesChoice = typeof PoolIgnoredFilesChoice.Type;

export const PoolIgnoredFilesInput = Schema.Struct({
  projectId: ProjectId,
  /** The machine that runs the agent. */
  environmentId: EnvironmentId,
  /** Lists the thread's worktree instead of the project folder. */
  threadId: Schema.optionalKey(ThreadId),
  /**
   * Only asks whether the user still has to choose: a saved choice is answered without reading
   * the project, with no entries, and otherwise folders aren't sized.
   */
  checkOnly: Schema.optionalKey(Schema.Boolean),
});
export type PoolIgnoredFilesInput = typeof PoolIgnoredFilesInput.Type;

export const PoolIgnoredFilesResult = Schema.Struct({
  entries: Schema.Array(PoolIgnoredEntry),
  /** Null until the user has answered for this project and machine. */
  choice: Schema.NullOr(PoolIgnoredFilesChoice),
  /** Paths that can't be sent, whatever the user picks. */
  leftOut: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      reason: Schema.Literals([
        "too_large",
        "unreadable",
        "not_a_file",
        "unsupported_name",
        "changing",
        "withheld",
        "nested_repository",
      ]),
    }),
  ),
});
export type PoolIgnoredFilesResult = typeof PoolIgnoredFilesResult.Type;
