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
  ProjectId,
  TrimmedNonEmptyString,
  IsoDateTime,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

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

export const PoolMember = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** SPKI PEM of the machine's own Ed25519 key. Being listed with it is the whole permission. */
  publicKey: TrimmedNonEmptyString,
  /** Where the machine answers, best first: local network, Tailscale or T3 Connect. */
  urls: Schema.Array(TrimmedNonEmptyString),
  sharedModels: Schema.Array(PoolSharedModel),
  /** Kept after a machine leaves, so a member that was offline can't bring it back. */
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

/**
 * An `McpServerConfig` that names its secrets without holding them; each machine asks for its own.
 * An edit may carry values: `editSetup` keeps on its own machine all it doesn't find in `safe`.
 */
export const PoolMcpServer = Schema.Struct({
  enabled: Schema.Boolean,
  /** The exact values the user marked safe to share. A changed value has to be marked again. */
  safe: Schema.Array(Schema.String),
  transport: Schema.Union([
    Schema.Struct({
      ...McpStdioTransport.fields,
      args: Schema.Array(PoolMcpText),
      env: Schema.Array(PoolMcpVariable),
    }),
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

/** What this machine's clients see of the pool. Live, never saved. */
export const PoolStatus = Schema.Struct({
  /** Null when this machine hasn't joined. */
  poolId: Schema.NullOr(AgentPoolId),
  members: Schema.Array(
    Schema.Struct({
      environmentId: EnvironmentId,
      label: TrimmedNonEmptyString,
      self: Schema.Boolean,
      online: Schema.Boolean,
      sharedModels: Schema.Array(PoolSharedModel),
    }),
  ),
  /** This machine's signed-in agents, with why one can't be shared or what to set up first. */
  shareableAgents: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      blockedBy: Schema.NullOr(
        Schema.Struct({
          reason: Schema.Literals(["agent_not_supported", "sandbox_setup", "platform"]),
          message: TrimmedNonEmptyString,
        }),
      ),
    }),
  ),
  missingSecrets: Schema.Array(PoolSecretRef),
});
export type PoolStatus = typeof PoolStatus.Type;

export const PoolJoinInput = Schema.Struct({
  /** Null starts a new pool. */
  invite: Schema.NullOr(PoolInvite),
});
export const PoolRemoveMemberInput = Schema.Struct({ environmentId: EnvironmentId });
export const PoolSetSharedModelsInput = Schema.Struct({ models: Schema.Array(PoolSharedModel) });
export const PoolEditSetupInput = Schema.Struct({ edit: PoolSetupEdit });
export const PoolSaveSecretInput = Schema.Struct({
  ref: PoolSecretRef,
  value: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(64 * 1024)),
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
