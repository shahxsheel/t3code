import {
  AgentPoolId,
  isNewerPoolVersion,
  MAX_POOL_SETUP_BYTES,
  POOL_JOIN_ROUTE,
  PoolFormerAgent,
  type PoolInvite,
  PoolJoinRequest,
  PoolMachineAgent,
  type PoolMember,
  PoolRequestError,
  type PoolSecretRef,
  type PoolSetupEdit,
  PoolSetupEntry,
  type PoolSharedModel,
  type PoolTask,
  type PoolTaskLimit,
  PoolState,
  PoolStatus,
  PoolUnapprovedServer,
  type PoolVersion,
  POOL_INVITE_LIFETIME_MS,
} from "@t3tools/contracts/agentPool";
import {
  POOL_CONNECT_JWT_TYP,
  type POOL_WELCOME_JWT_TYP,
  PoolProofClaims,
  PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  AGENT_POOL_DRIVER,
  AgentPoolInstanceConfig,
  pooledInstanceId,
  ProviderDriverKind,
  type ProviderInstanceHostedOn,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { decodeRelayJwt, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { probeTimeout } from "../peer/PeerLinks.ts";
import {
  allowsAgentPool,
  type ManagedPolicyRefusedError,
  refuseAgentPool,
} from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { inviteOrigins } from "./poolAddresses.ts";
import { mcpSecretNames, resolveMcpTransport, splitMcpSecrets } from "./mcpSecrets.ts";

export const POOL_REPLAY_MARKER_PREFIX = "agent-pool-proof-";
const POOL_FILE = "agent-pool.json";
const INVITE_LIFETIME = Duration.millis(POOL_INVITE_LIFETIME_MS);
const PROOF_LIFETIME = Duration.minutes(1);
/** Two home machines, such as WSL after the PC slept, are often minutes apart. */
const PROOF_CLOCK_TOLERANCE = Duration.minutes(5);
const ADDRESS_CHECK = Duration.minutes(1);
const MAX_FORMER_AGENTS = 50;

export class PoolStorageError extends Schema.TaggedError<PoolStorageError>()("PoolStorageError", {
  operation: Schema.Literals(["read", "write"]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} this machine's agent pool.`;
  }
}

export class PoolNotJoinedError extends Schema.TaggedError<PoolNotJoinedError>()(
  "PoolNotJoinedError",
  {},
) {
  override get message(): string {
    return "This machine has not joined an agent pool.";
  }
}

export class PoolTurnedOffError extends Schema.TaggedError<PoolTurnedOffError>()(
  "PoolTurnedOffError",
  {},
) {
  override get message(): string {
    return "The agent pool is off on this machine. Turn it on first.";
  }
}

export class PoolNoAddressError extends Schema.TaggedError<PoolNoAddressError>()(
  "PoolNoAddressError",
  {},
) {
  override get message(): string {
    return "Other machines can't reach this one. Allow local network access, or turn on Tailscale or T3 Connect.";
  }
}

export class PoolServerChangedError extends Schema.TaggedError<PoolServerChangedError>()(
  "PoolServerChangedError",
  {},
) {
  override get message(): string {
    return "This MCP server changed. Check what it runs now, then allow it.";
  }
}

export class PoolJoinError extends Schema.TaggedError<PoolJoinError>()("PoolJoinError", {
  reason: Schema.Literals([
    "already_joined",
    "platform",
    "code_rejected",
    "key_changed",
    "unreachable",
    "no_address",
    "insecure_address",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "already_joined":
        return "This machine is already in a pool. Leave it first.";
      case "platform":
        return "Agent pools need macOS or Linux. On Windows, run T3 Code in WSL.";
      case "code_rejected":
        return "This invite was used or has expired. Create a new one.";
      case "key_changed":
        return "The pool still lists this machine with another key. Remove it there first, then join with a new invite.";
      case "unreachable":
        return "The machine that made this invite did not answer. Check that this one can reach it over your network, Tailscale or T3 Connect.";
      case "no_address":
        return "This invite has no address to join at. Let other devices reach the machine that made it, then create a new one.";
      case "insecure_address":
        return "This invite's address is not private or encrypted.";
    }
  }
}

export class PoolSetupTooLargeError extends Schema.TaggedError<PoolSetupTooLargeError>()(
  "PoolSetupTooLargeError",
  { bytes: Schema.Number, maxBytes: Schema.Number },
) {
  override get message(): string {
    return "The pool's shared setup is too large. Remove a skill or shorten the instructions.";
  }
}

export class PoolProofError extends Schema.TaggedError<PoolProofError>()("PoolProofError", {
  reason: Schema.Literals(["invalid", "replayed", "not_a_member"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "This machine could not prove it belongs to the agent pool.";
  }
}

export class PoolNoMachineOnlineError extends Schema.TaggedError<PoolNoMachineOnlineError>()(
  "PoolNoMachineOnlineError",
  { environmentIds: Schema.Array(EnvironmentId) },
) {
  override get message(): string {
    return "No machine that shares this model is online.";
  }
}

type PoolProofType = typeof POOL_CONNECT_JWT_TYP | typeof POOL_WELCOME_JWT_TYP;

/** An agent another member shares, as last heard from it. */
export interface PeerAgent {
  readonly label: string;
  readonly online: boolean;
  readonly agent: PoolSharedAgent;
}

/**
 * The only writer of `AGENT_POOL_DRIVER` provider instances: one per shared agent of another
 * member, added and removed with the roster. The user's own fields on them are left alone.
 */
export class PoolMembership extends Context.Service<
  PoolMembership,
  {
    readonly self: EnvironmentId;
    readonly status: Effect.Effect<PoolStatus>;
    /** Starts with the current one. */
    readonly statusChanges: Stream.Stream<PoolStatus>;
    /** Without an invite, starts a new pool. */
    readonly join: (
      invite: PoolInvite | null,
    ) => Effect.Effect<void, PoolJoinError | PoolStorageError | ManagedPolicyRefusedError>;
    /** Kept in memory only, so a restart withdraws it, as leaving the pool does. */
    readonly createInvite: Effect.Effect<
      PoolInvite,
      PoolNotJoinedError | PoolTurnedOffError | PoolNoAddressError
    >;
    /** Withdraws one unused invite. */
    readonly cancelInvite: (code: string) => Effect.Effect<void>;
    /** Uses the code up even when a later step fails. */
    readonly acceptJoin: (
      request: PoolJoinRequest,
    ) => Effect.Effect<
      PoolState,
      PoolJoinError | PoolNotJoinedError | PoolStorageError | ManagedPolicyRefusedError
    >;
    /** Works while every other machine is offline: they learn of it when they next connect. */
    readonly leave: Effect.Effect<void, PoolStorageError>;
    readonly removeMember: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    /**
     * Turns the pool off or back on for this machine, which stays a member either way. While off
     * it shares nothing and uses nothing.
     */
    readonly setEnabled: (
      enabled: boolean,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    readonly setSharedModels: (
      models: ReadonlyArray<PoolSharedModel>,
      taskLimits?: ReadonlyArray<PoolTaskLimit>,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    readonly setup: Effect.Effect<ReadonlyArray<PoolSetupEntry>, PoolNotJoinedError>;
    /** Keeps on this machine every MCP value the user didn't mark safe, and shares only its name. */
    readonly editSetup: (
      edit: PoolSetupEdit,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolSetupTooLargeError | PoolStorageError>;
    readonly saveSecret: (
      ref: PoolSecretRef,
      value: Redacted.Redacted<string>,
    ) => Effect.Effect<void, PoolNotJoinedError | PoolStorageError>;
    /**
     * Lets one shared server start its program here. Fails when it is no longer the definition
     * the user was shown.
     */
    readonly approveServer: (input: {
      readonly server: string;
      readonly fingerprint: string;
    }) => Effect.Effect<void, PoolNotJoinedError | PoolServerChangedError | PoolStorageError>;
    /**
     * The setup's servers with this machine's secrets, leaving out any that still lacks one or
     * that the user hasn't approved here.
     */
    readonly mcpServers: Effect.Effect<ReadonlyArray<ResolvedMcpServer>, PoolStorageError>;

    /** None while this machine is in no pool, or while managed policy rules the pool out. */
    readonly state: Effect.Effect<Option.Option<PoolState>>;
    /** Starts with the current one. */
    readonly stateChanges: Stream.Stream<Option.Option<PoolState>>;
    /**
     * Each pool this machine is out of for good, starting with the stored one, whose cleanup may
     * not have finished. Only this may delete what belongs to a pool: `state` is also none while
     * managed policy rules the pool out or its file can't be read.
     */
    readonly departures: Stream.Stream<PoolState>;
    /**
     * Merges only for the same pool. A machine that finds itself removed leaves. `sender` is the
     * member it came from, which can't vouch for having joined again itself.
     */
    readonly mergeState: (input: {
      readonly sender: EnvironmentId;
      readonly state: PoolState;
    }) => Effect.Effect<void, PoolStorageError>;
    /** Checks this machine's label and addresses again, and tells the pool if they changed. */
    readonly refreshSelf: Effect.Effect<void>;
    readonly signProof: (input: {
      readonly typ: PoolProofType;
      /** The verified proof's own when answering one, else the current pool. */
      readonly poolId?: AgentPoolId;
      readonly audience: EnvironmentId;
      readonly jti: string;
    }) => Effect.Effect<string, PoolNotJoinedError | PoolProofError>;
    /**
     * Accepts each connect proof once. `answers` is the `jti` a welcome proof has to repeat.
     * With a `farewell`, one of the two machines is out of the pool: the other side gets that
     * state and nothing else, which is how a machine that was offline learns of it.
     */
    readonly verifyProof: (input: {
      readonly typ: PoolProofType;
      readonly token: string;
      readonly answers?: string;
    }) => Effect.Effect<
      {
        readonly member: PoolMember;
        readonly poolId: AgentPoolId;
        readonly jti: string;
        readonly farewell?: PoolState;
      },
      PoolNotJoinedError | PoolProofError
    >;
    /**
     * Completes once the machine is out of the pool, or this one is, with what the machine
     * still has to be told. Null when there is nothing left to tell.
     */
    readonly awaitRemoved: (environmentId: EnvironmentId) => Effect.Effect<PoolState | null>;

    readonly reportPeer: (input: {
      readonly environmentId: EnvironmentId;
      readonly online: boolean;
      /** Whether every open socket with the machine is. */
      readonly encrypted: boolean;
      /** Absent keeps the last list, so an offline machine's models stay listed. */
      readonly agents?: ReadonlyArray<PoolSharedAgent>;
      /** Everything it has, sent with `agents`. */
      readonly machineAgents?: ReadonlyArray<PoolMachineAgent>;
    }) => Effect.Effect<void>;
    /** `own` is what this machine announces about its agents. */
    readonly reportShareableAgents: (
      agents: PoolStatus["shareableAgents"],
      own?: ReadonlyArray<PoolMachineAgent>,
    ) => Effect.Effect<void>;
    /** What `PoolTasks` holds, for this machine's clients. */
    readonly reportTasks: (input: {
      readonly tasks: ReadonlyArray<PoolTask>;
      readonly pendingChange: PoolStatus["pendingChange"];
    }) => Effect.Effect<void>;
    readonly peerAgent: (
      hostedOn: ProviderInstanceHostedOn,
    ) => Effect.Effect<Option.Option<PeerAgent>>;
    readonly peerAgentChanges: (
      hostedOn: ProviderInstanceHostedOn,
    ) => Stream.Stream<Option.Option<PeerAgent>>;
    /**
     * `instanceId` itself while its machine is online, else one with the same driver and model on
     * another machine. Only for a new thread's first turn, and never because of usage limits.
     */
    readonly pickOnlineInstance: (
      input: PoolSharedModel,
    ) => Effect.Effect<ProviderInstanceId, PoolNoMachineOnlineError>;
  }
>()("t3/agentPool/PoolMembership") {}

export const toRequestError = (error: { readonly message: string }) =>
  new PoolRequestError({ message: error.message });

type SharedAgents = Readonly<Record<string, ReadonlyArray<PoolSharedAgent>>>;
type MachineAgents = Readonly<Record<string, ReadonlyArray<PoolMachineAgent>>>;

/** Lists saved before `endingModels` existed still open. */
const StoredSharedAgent = PoolSharedAgent.mapFields(
  Struct.assign({
    endingModels: Schema.Array(TrimmedNonEmptyString).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed([])),
    ),
  }),
);
/** Empty in a file from before the field, or when a new version can't read what is there. */
const storedMachineAgents = Schema.Record(Schema.String, Schema.Array(PoolMachineAgent)).pipe(
  Schema.catchDecoding(() => Effect.succeedSome({})),
  Schema.withDecodingDefaultKey(Effect.succeed({})),
);
/** What the user set on a pooled provider instance, kept while the instance is gone. */
const ShelvedInstance = Schema.Struct({
  environmentId: EnvironmentId,
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  accentColor: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
});
type Shelved = Readonly<Record<string, typeof ShelvedInstance.Type>>;

const StoredPool = Schema.Struct({
  state: Schema.NullOr(PoolState),
  /** The pool this machine last left, for members that were offline and still have to be told. */
  left: Schema.NullOr(PoolState),
  /** The definition the user allowed here, as `fingerprintOf` names it, per server that runs one. */
  approved: Schema.Record(Schema.String, Schema.String),
  /** Last lists heard. Dropped when a new version can't read them: the next connection sends one. */
  agents: Schema.Record(Schema.String, Schema.Array(StoredSharedAgent)).pipe(
    Schema.catchDecoding(() => Effect.succeedSome({})),
  ),
  /** As last heard from each member. */
  machineAgents: storedMachineAgents,
  /** Every name heard from each member, so what goes away can still be named. */
  heard: storedMachineAgents,
  formerAgents: Schema.Array(PoolFormerAgent).pipe(
    Schema.catchDecoding(() => Effect.succeedSome([])),
    Schema.withDecodingDefaultKey(Effect.succeed([])),
  ),
  shelved: Schema.Record(Schema.String, ShelvedInstance).pipe(
    Schema.catchDecoding(() => Effect.succeedSome({})),
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});
const StoredPoolJson = Schema.fromJsonString(Schema.toCodecJson(StoredPool));
const decodeStored = Schema.decodeEffect(StoredPoolJson);
const encodeStored = Schema.encodeEffect(StoredPoolJson);
const decodeInstanceConfig = Schema.decodeUnknownOption(AgentPoolInstanceConfig);
const encodeSetup = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(Schema.Array(PoolSetupEntry))),
);
const JoinRequestJson = Schema.toCodecJson(PoolJoinRequest);
const StateJson = Schema.toCodecJson(PoolState);
const encodeTransport = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(PoolUnapprovedServer.fields.transport)),
);
const sameStatus = Schema.toEquivalence(PoolStatus);
const sameAgents = Schema.toEquivalence(Schema.Array(PoolSharedAgent));
const sameMachineAgents = Schema.toEquivalence(Schema.Array(PoolMachineAgent));

interface View {
  readonly state: PoolState | null;
  readonly left: PoolState | null;
  /** `left` while this machine is in no pool. */
  readonly departed: PoolState | null;
  readonly agents: SharedAgents;
  readonly machineAgents: MachineAgents;
  readonly heard: MachineAgents;
  /** This machine's own. Not saved. */
  readonly own: ReadonlyArray<PoolMachineAgent>;
  readonly formerAgents: ReadonlyArray<PoolFormerAgent>;
  readonly shelved: Shelved;
  readonly approved: Readonly<Record<string, string>>;
  readonly unapproved: PoolStatus["unapprovedServers"];
  /** The members with a socket, and whether it is encrypted. */
  readonly online: ReadonlyMap<EnvironmentId, boolean>;
  readonly shareable: PoolStatus["shareableAgents"];
  readonly tasks: PoolStatus["tasks"];
  readonly pendingChange: PoolStatus["pendingChange"];
  readonly missingSecrets: ReadonlyArray<PoolSecretRef>;
  /** The provider instance of each agent other members share. */
  readonly instances: ReadonlyMap<ProviderInstanceId, ProviderInstanceHostedOn>;
}

const peerAgentIn = (
  { state, agents, online }: View,
  self: EnvironmentId,
  { environmentId, instanceId }: ProviderInstanceHostedOn,
): PeerAgent | null => {
  if (offReason(state, environmentId, self) !== undefined) return null;
  const member = activeMember(state, environmentId);
  const agent = agents[environmentId]?.find((held) => held.instanceId === instanceId);
  return member === undefined || agent === undefined
    ? null
    : { label: member.label, online: online.has(environmentId), agent };
};

const EMPTY: View = {
  state: null,
  left: null,
  departed: null,
  agents: {},
  machineAgents: {},
  heard: {},
  own: [],
  formerAgents: [],
  shelved: {},
  approved: {},
  unapproved: [],
  online: new Map(),
  shareable: [],
  tasks: [],
  pendingChange: null,
  missingSecrets: [],
  instances: new Map(),
};

export const activeMember = (state: PoolState | null, environmentId: EnvironmentId) =>
  state?.members.find((member) => member.environmentId === environmentId && !member.removed);

/**
 * Why an agent of `host` can't work for `project` while one of the two has the pool off, as the
 * user reads it. Undefined when it can.
 */
export const offReason = (state: PoolState | null, host: EnvironmentId, project: EnvironmentId) => {
  const hosting = activeMember(state, host);
  if (hosting?.off) return `${hosting.label} turned the agent pool off.`;
  const using = activeMember(state, project);
  return using?.off ? `The agent pool is off on ${using.label}.` : undefined;
};

export const isOffReason = (detail: string) =>
  detail.endsWith(" turned the agent pool off.") || detail.startsWith("The agent pool is off on ");

const heardFrom = (agents: ReadonlyArray<PoolSharedAgent>): ReadonlyArray<PoolMachineAgent> =>
  agents.map(({ instanceId, driver, provider }) => ({
    instanceId,
    driver,
    name: provider.displayName?.trim() || driver,
    state: "shared",
    models: provider.models.map(({ slug, name }) => ({ slug, name })),
  }));

/** `held` with what `next` says, forgetting no agent or model. */
const remember = (held: ReadonlyArray<PoolMachineAgent>, next: ReadonlyArray<PoolMachineAgent>) => {
  const byId = new Map(held.map((agent) => [agent.instanceId, agent]));
  for (const agent of next) {
    const models = new Map(
      [...(byId.get(agent.instanceId)?.models ?? []), ...agent.models].map((model) => [
        model.slug,
        model,
      ]),
    );
    byId.set(agent.instanceId, { ...agent, models: [...models.values()] });
  }
  return [...byId.values()];
};

/** An agent of another member that this machine can use, with the names of its models. */
interface Usable {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly driver: ProviderDriverKind;
  readonly name: string;
  readonly models: ReadonlyMap<string, string>;
}

/** Why `usable`, which this machine could use before `next`, can't be used any more. */
const goneReason = (
  next: PoolState | null,
  self: EnvironmentId,
  { environmentId }: Usable,
): PoolFormerAgent["reason"] => {
  if (next === null) return "self_left";
  if (activeMember(next, self)?.off) return "self_off";
  const member = activeMember(next, environmentId);
  if (member === undefined) return "removed";
  return member.off ? "off" : "not_shared";
};

/** All that a machine learns once it, or the one telling it, is out of the pool. */
const removalOf = (state: PoolState | null, environmentId: EnvironmentId): PoolState | null => {
  const gone = state?.members.find(
    (member) => member.environmentId === environmentId && member.removed,
  );
  return state === null || gone === undefined
    ? null
    : { poolId: state.poolId, members: [gone], setup: [] };
};

const entryKey = (entry: PoolSetupEdit) =>
  entry.kind === "instructions" ? entry.kind : `${entry.kind}:${entry.name}`;

/**
 * Whether `incoming` replaces `held`. A machine that hasn't heard of a removal can give its entry
 * any version, so only joining again undoes one, and that is for another member to tell.
 */
const isNewerMember = (incoming: PoolMember, held: PoolMember, sender: EnvironmentId) => {
  if (incoming.generation !== held.generation) {
    return incoming.generation > held.generation && incoming.environmentId !== sender;
  }
  if (incoming.publicKey !== held.publicKey) return false;
  return incoming.removed === held.removed
    ? isNewerPoolVersion(incoming.version, held.version)
    : incoming.removed;
};

/** `held` with every newer entry of `incoming`, or `held` itself when there is none. */
const mergePoolStates = (
  held: PoolState,
  incoming: PoolState,
  sender: EnvironmentId,
): PoolState => {
  const merge = <Entry>(
    current: ReadonlyArray<Entry>,
    others: ReadonlyArray<Entry>,
    key: (entry: Entry) => string,
    isNewer: (other: Entry, own: Entry) => boolean,
  ) => {
    const byKey = new Map(current.map((entry) => [key(entry), entry]));
    let changed = false;
    for (const other of others) {
      const own = byKey.get(key(other));
      if (own !== undefined && !isNewer(other, own)) continue;
      byKey.set(key(other), other);
      changed = true;
    }
    return changed ? [...byKey.values()] : current;
  };
  const members = merge(
    held.members,
    incoming.members,
    (member) => member.environmentId,
    (other, own) => isNewerMember(other, own, sender),
  );
  const setup = merge(held.setup, incoming.setup, entryKey, (other, own) =>
    isNewerPoolVersion(other.version, own.version),
  );
  return members === held.members && setup === held.setup ? held : { ...held, members, setup };
};

const secretRefs = (state: PoolState | null): ReadonlyArray<PoolSecretRef> =>
  (state?.setup ?? []).flatMap((entry) =>
    entry.kind === "mcp_server" && entry.server !== null
      ? mcpSecretNames(entry.server).map((variable) => ({ server: entry.name, variable }))
      : [],
  );

const refKey = (ref: PoolSecretRef) => JSON.stringify([ref.server, ref.variable]);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const signature = yield* Signature.Signature;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const signingKey = yield* EnvironmentKeys.EnvironmentSigningKey;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const endpoints = yield* DirectEndpoints.DirectEndpoints;
  const connect = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  const settings = yield* ServerSettings.ServerSettingsService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const self = yield* environment.getEnvironmentId;
  // As it comes back from another machine: `PoolMember` trims it.
  const publicKey = signingKey.publicKey.trim();

  const file = path.join(config.stateDir, POOL_FILE);
  const allowed = allowsAgentPool(policy);
  const view = yield* SubscriptionRef.make(EMPTY);
  const lock = yield* Semaphore.make(1);
  const invites = new Map<string, number>();

  const hash = (text: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(text))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  // ── Secrets ──────────────────────────────────────────────────────

  const secretName = (ref: PoolSecretRef) =>
    hash(refKey(ref)).pipe(Effect.map((id) => `agent-pool-mcp-${id}`));
  const readSecret = (ref: PoolSecretRef) =>
    secretName(ref).pipe(
      Effect.flatMap(secrets.get),
      Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
      Effect.mapError((cause) => new PoolStorageError({ operation: "read", cause })),
    );
  const writeSecret = (ref: PoolSecretRef, value: string) =>
    secretName(ref).pipe(
      Effect.flatMap((name) => secrets.set(name, new TextEncoder().encode(value))),
      Effect.mapError((cause) => new PoolStorageError({ operation: "write", cause })),
    );
  const missingSecrets = (state: PoolState | null) =>
    Effect.filter(secretRefs(state), (ref) =>
      readSecret(ref).pipe(
        Effect.map(Option.isNone),
        Effect.orElseSucceed(() => true),
      ),
    );

  // ── Shared servers that start a program ──────────────────────────

  const fingerprintOf = (transport: PoolUnapprovedServer["transport"]) =>
    encodeTransport(transport).pipe(Effect.orDie, Effect.flatMap(hash));

  const unapprovedServers = Effect.fnUntraced(function* (
    state: PoolState | null,
    approved: Readonly<Record<string, string>>,
  ) {
    const found: Array<PoolUnapprovedServer> = [];
    for (const entry of state?.setup ?? []) {
      if (entry.kind !== "mcp_server" || entry.server?.enabled !== true) continue;
      const { transport } = entry.server;
      if (transport.type !== "stdio") continue;
      const fingerprint = yield* fingerprintOf(transport);
      if (approved[entry.name] === fingerprint) continue;
      found.push({ server: entry.name, transport, fingerprint });
    }
    return found;
  });

  // ── Provider instances ───────────────────────────────────────────

  const instanceIdOf = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
    hash(JSON.stringify([environmentId, instanceId])).pipe(Effect.map(pooledInstanceId));

  /** Agents whose driver isn't known yet are listed only by id, so a restart removes none. */
  const sharedInstances = Effect.fnUntraced(function* (
    state: PoolState | null,
    heard: MachineAgents,
  ) {
    const shared = new Set<ProviderInstanceId>();
    const instances = new Map<ProviderInstanceId, ProviderInstanceHostedOn>();
    const off = activeMember(state, self)?.off === true;
    for (const member of off ? [] : (state?.members ?? [])) {
      if (member.removed || member.off || member.environmentId === self) continue;
      for (const instanceId of new Set(member.sharedModels.map((model) => model.instanceId))) {
        const id = yield* instanceIdOf(member.environmentId, instanceId);
        shared.add(id);
        const agent = heard[member.environmentId]?.find((held) => held.instanceId === instanceId);
        if (agent === undefined) continue;
        const { driver } = agent;
        instances.set(id, { environmentId: member.environmentId, instanceId, driver });
      }
    }
    return { shared, instances };
  });

  /** `shelved` with the user's fields of every instance that is about to go. */
  const shelve = Effect.fnUntraced(
    function* (shelved: Shelved, kept: ReadonlySet<ProviderInstanceId>, state: PoolState | null) {
      const { providerInstances } = yield* settings.getSettings;
      const next: Record<string, typeof ShelvedInstance.Type> = { ...shelved };
      for (const [id, instance] of Object.entries(providerInstances)) {
        if (instance.driver !== AGENT_POOL_DRIVER || kept.has(ProviderInstanceId.make(id))) {
          continue;
        }
        const held = decodeInstanceConfig(instance.config);
        if (Option.isNone(held)) continue;
        const { displayName, accentColor, enabled } = instance;
        const own = {
          ...(displayName === undefined ? {} : { displayName }),
          ...(accentColor === undefined ? {} : { accentColor }),
          ...(enabled === undefined ? {} : { enabled }),
        };
        if (Object.keys(own).length === 0) delete next[id];
        else next[id] = { environmentId: held.value.hostedOn.environmentId, ...own };
      }
      return Object.fromEntries(
        Object.entries(next).filter(([, held]) => activeMember(state, held.environmentId)),
      );
    },
    (effect, shelved) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not keep the pooled agents' settings", cause).pipe(
            Effect.as(shelved),
          ),
        ),
      ),
  );

  const syncInstances = Effect.fn("PoolMembership.syncInstances")(
    function* (wanted: Effect.Success<ReturnType<typeof sharedInstances>>, shelved: Shelved) {
      const { providerInstances } = yield* settings.getSettings;
      for (const [id, instance] of Object.entries(providerInstances)) {
        const instanceId = ProviderInstanceId.make(id);
        if (instance.driver !== AGENT_POOL_DRIVER || wanted.shared.has(instanceId)) continue;
        yield* settings.updateProviderInstance({ operation: "remove", instanceId });
      }
      for (const [instanceId, hostedOn] of wanted.instances) {
        const existing = providerInstances[instanceId];
        const held = Option.map(
          decodeInstanceConfig(existing?.config),
          (instanceConfig) => instanceConfig.hostedOn,
        );
        // The id already names the machine and its instance.
        if (Option.isSome(held) && held.value.driver === hostedOn.driver) continue;
        const { environmentId: _, ...own } = shelved[instanceId] ?? {};
        yield* settings.updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...own, ...existing, driver: AGENT_POOL_DRIVER, config: { hostedOn } },
        });
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not update the agent pool's provider instances", cause),
    ),
  );

  // ── What goes away ───────────────────────────────────────────────

  const usableAgents = Effect.fnUntraced(function* (state: PoolState | null, heard: MachineAgents) {
    const usable = new Map<ProviderInstanceId, Usable>();
    if (activeMember(state, self)?.off) return usable;
    for (const member of state?.members ?? []) {
      if (member.removed || member.off || member.environmentId === self) continue;
      for (const agent of heard[member.environmentId] ?? []) {
        const names = new Map(agent.models.map(({ slug, name }) => [String(slug), String(name)]));
        const models = new Map(
          member.sharedModels.flatMap(({ instanceId, model }) =>
            instanceId === agent.instanceId
              ? [[String(model), names.get(model) ?? String(model)] as const]
              : [],
          ),
        );
        if (models.size === 0) continue;
        usable.set(yield* instanceIdOf(member.environmentId, agent.instanceId), {
          environmentId: member.environmentId,
          machineLabel: member.label,
          driver: agent.driver,
          name: agent.name,
          models,
        });
      }
    }
    return usable;
  });

  const formerAgentsAfter = Effect.fnUntraced(function* (
    before: View,
    state: PoolState | null,
    heard: MachineAgents,
  ) {
    const had = yield* usableAgents(before.state, before.heard);
    const has = yield* usableAgents(state, heard);
    const now = DateTime.formatIso(yield* DateTime.now);
    let former = before.formerAgents.flatMap((entry) => {
      const back = has.get(entry.instanceId);
      if (back === undefined) return [entry];
      const models = entry.models.filter(({ slug }) => !back.models.has(slug));
      return models.length === 0 ? [] : [{ ...entry, models }];
    });
    for (const [instanceId, agent] of had) {
      const lost = [...agent.models].filter(([slug]) => !has.get(instanceId)?.models.has(slug));
      if (lost.length === 0) continue;
      const earlier = former.find((entry) => entry.instanceId === instanceId)?.models ?? [];
      const models = new Map([
        ...earlier.map(({ slug, name }) => [String(slug), String(name)] as const),
        ...lost,
      ]);
      former = [
        {
          instanceId,
          driver: agent.driver,
          name: agent.name,
          machineLabel: agent.machineLabel,
          models: [...models].map(([slug, name]) => ({ slug, name })),
          reason: goneReason(state, self, agent),
          endedAt: now,
        },
        ...former.filter((entry) => entry.instanceId !== instanceId),
      ];
    }
    return former.slice(0, MAX_FORMER_AGENTS);
  });

  // ── State ────────────────────────────────────────────────────────

  /** The only writer of the pool. Callers hold `lock`. */
  const save = Effect.fn("PoolMembership.save")(function* (
    change: Pick<View, "state" | "left" | "agents"> &
      Partial<Pick<View, "approved" | "machineAgents" | "heard">>,
  ) {
    const before = yield* SubscriptionRef.get(view);
    const servers = new Set(
      (change.state?.setup ?? []).flatMap((entry) =>
        entry.kind === "mcp_server" && entry.server !== null ? [String(entry.name)] : [],
      ),
    );
    const approved = Object.fromEntries(
      Object.entries(change.approved ?? before.approved).filter(([name]) => servers.has(name)),
    );
    const machineAgents = change.machineAgents ?? (change.state ? before.machineAgents : {});
    const heard = change.heard ?? (change.state ? before.heard : {});
    const wanted = yield* sharedInstances(change.state, heard);
    const next = {
      ...change,
      approved,
      machineAgents,
      heard,
      formerAgents: yield* formerAgentsAfter(before, change.state, heard),
      shelved: yield* shelve(before.shelved, wanted.shared, change.state),
    };
    const contents = yield* encodeStored(next).pipe(
      Effect.mapError((cause) => new PoolStorageError({ operation: "write", cause })),
    );
    yield* writeFileStringAtomically({ filePath: file, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new PoolStorageError({ operation: "write", cause })),
    );
    if (next.state?.poolId !== before.state?.poolId || activeMember(next.state, self)?.off) {
      invites.clear();
    }
    const kept = new Set(secretRefs(next.state).map(refKey));
    for (const ref of secretRefs(before.state)) {
      if (kept.has(refKey(ref))) continue;
      yield* secretName(ref).pipe(Effect.flatMap(secrets.remove), Effect.ignore({ log: true }));
    }
    const missing = yield* missingSecrets(next.state);
    const unapproved = yield* unapprovedServers(next.state, approved);
    yield* SubscriptionRef.update(view, (current) => ({
      ...current,
      ...next,
      departed: next.state === null ? next.left : null,
      online: new Map([...current.online].filter(([id]) => activeMember(next.state, id))),
      missingSecrets: missing,
      unapproved,
      instances: wanted.instances,
    }));
    yield* syncInstances(wanted, next.shelved);
  }, Effect.uninterruptible);

  const joined = SubscriptionRef.get(view).pipe(
    Effect.flatMap(({ state, ...rest }) =>
      state === null ? Effect.fail(new PoolNotJoinedError()) : Effect.succeed({ ...rest, state }),
    ),
  );

  const nextVersion = (state: PoolState): PoolVersion => ({
    counter:
      1 +
      [...state.members, ...state.setup].reduce(
        (highest, entry) => Math.max(highest, entry.version.counter),
        0,
      ),
    environmentId: self,
  });

  /** Saves `state`, or leaves the pool when it says this machine was removed. */
  const adopt = Effect.fnUntraced(function* (state: PoolState, approved?: View["approved"]) {
    const { agents, left, machineAgents, heard } = yield* SubscriptionRef.get(view);
    if (activeMember(state, self) === undefined) {
      return yield* save({ state: null, left: { ...state, setup: [] }, agents: {} });
    }
    const members = new Set(
      state.members.flatMap((member) => (member.removed ? [] : [String(member.environmentId)])),
    );
    const ofMembers = <Held>(lists: Readonly<Record<string, Held>>) =>
      Object.fromEntries(Object.entries(lists).filter(([id]) => members.has(id)));
    yield* save({
      state,
      left,
      agents: ofMembers(agents),
      machineAgents: ofMembers(machineAgents),
      heard: ofMembers(heard),
      ...(approved === undefined ? {} : { approved }),
    });
  });

  const editMember = (
    environmentId: EnvironmentId,
    change: Partial<Omit<PoolMember, "environmentId" | "generation" | "publicKey" | "version">>,
  ) =>
    joined.pipe(
      Effect.flatMap(({ state }) =>
        activeMember(state, environmentId) === undefined
          ? Effect.void
          : adopt({
              ...state,
              members: state.members.map((member) =>
                member.environmentId === environmentId
                  ? { ...member, ...change, version: nextVersion(state) }
                  : member,
              ),
            }),
      ),
      lock.withPermits(1),
    );

  const ownUrls = Effect.gen(function* () {
    const direct = yield* endpoints.resolve();
    const connector = yield* connect.inspectConnector;
    return [
      ...direct.map((endpoint) => endpoint.httpBaseUrl),
      ...(connector?.hostname ? [`https://${connector.hostname}`] : []),
    ];
  });
  const ownLabel = environment.getDescriptor.pipe(Effect.map((descriptor) => descriptor.label));

  const refreshSelf: PoolMembership["Service"]["refreshSelf"] = Effect.gen(function* () {
    const inPool = SubscriptionRef.get(view).pipe(
      Effect.map(({ state }) => activeMember(state, self)),
    );
    if ((yield* inPool) === undefined) return;
    const [label, urls] = yield* Effect.all([ownLabel, ownUrls]);
    const member = yield* inPool;
    if (member === undefined) return;
    if (member.label === label && member.urls.join("\n") === urls.join("\n")) return;
    yield* editMember(self, { label, urls });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not update this machine's agent pool addresses", cause),
    ),
    Effect.withSpan("PoolMembership.refreshSelf"),
  );

  // ── Joining ──────────────────────────────────────────────────────

  const requestJoin = Effect.fn("PoolMembership.requestJoin")(function* (
    invite: PoolInvite,
    member: PoolMember,
  ) {
    if (invite.urls.length === 0) return yield* new PoolJoinError({ reason: "no_address" });
    const origins = yield* inviteOrigins(invite.urls);
    if (origins.length === 0) return yield* new PoolJoinError({ reason: "insecure_address" });
    let cause: unknown;
    let rejected: PoolJoinError | undefined;
    for (const { origin } of origins) {
      const answer = yield* HttpClientRequest.post(`${origin}${POOL_JOIN_ROUTE}`).pipe(
        HttpClientRequest.schemaBodyJson(JoinRequestJson)({ code: invite.code, member }),
        Effect.flatMap(httpClient.execute),
        // A redirect could take the code to an address nobody checked.
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.flatMap(
          Effect.fnUntraced(function* (response) {
            if (response.status === 403)
              return yield* new PoolJoinError({ reason: "code_rejected" });
            if (response.status === 409) return yield* new PoolJoinError({ reason: "key_changed" });
            const ok = yield* HttpClientResponse.filterStatusOk(response);
            return yield* HttpClientResponse.schemaBodyJson(StateJson)(ok);
          }),
        ),
        Effect.scoped,
        Effect.timeout(probeTimeout(origin)),
        Effect.result,
      );
      if (answer._tag === "Success") return answer.success;
      if (answer.failure._tag !== "PoolJoinError") cause = answer.failure;
      // On another network the same private address can be a different machine's server.
      else if (answer.failure.reason === "code_rejected") rejected = answer.failure;
      else return yield* answer.failure;
    }
    return yield* rejected ?? new PoolJoinError({ reason: "unreachable", cause });
  });

  const join: PoolMembership["Service"]["join"] = Effect.fn("PoolMembership.join")(function* (
    invite,
  ) {
    if (!allowed) return yield* refuseAgentPool(policy);
    if (platform !== "darwin" && platform !== "linux") {
      return yield* new PoolJoinError({ reason: "platform" });
    }
    const { state: current, left } = yield* SubscriptionRef.get(view);
    if (current !== null) return yield* new PoolJoinError({ reason: "already_joined" });
    const member: PoolMember = {
      environmentId: self,
      label: yield* ownLabel,
      publicKey,
      urls: yield* ownUrls,
      sharedModels: [],
      generation: 0,
      removed: false,
      version: { counter: 1, environmentId: self },
    };
    const state: PoolState =
      invite === null
        ? {
            poolId: AgentPoolId.make(yield* random.uuidV4().pipe(Effect.orDie)),
            members: [member],
            setup: [],
          }
        : yield* requestJoin(invite, member);
    if (activeMember(state, self)?.publicKey !== publicKey) {
      return yield* new PoolJoinError({ reason: "code_rejected" });
    }
    yield* save({ state, left: left?.poolId === state.poolId ? null : left, agents: {} });
  }, lock.withPermits(1));

  const createInvite: PoolMembership["Service"]["createInvite"] = Effect.gen(function* () {
    yield* joined;
    // Whoever joins dials the addresses the pool holds, not the invite's.
    yield* refreshSelf;
    const urls = yield* ownUrls;
    if (urls.length === 0) return yield* new PoolNoAddressError();
    return yield* addInvite(urls);
  }).pipe(Effect.withSpan("PoolMembership.createInvite"));

  const addInvite = Effect.fnUntraced(function* (urls: PoolInvite["urls"]) {
    // Again under the lock: the pool may be gone or off since, and its invites with it.
    const { state } = yield* joined;
    if (activeMember(state, self)?.off) return yield* new PoolTurnedOffError();
    const now = yield* DateTime.now;
    for (const [code, expiresAt] of invites) {
      if (expiresAt <= now.epochMilliseconds) invites.delete(code);
    }
    const code = Base64Url.encode(yield* random.randomBytes(32).pipe(Effect.orDie));
    const expiresAt = DateTime.addDuration(now, INVITE_LIFETIME);
    invites.set(code, expiresAt.epochMilliseconds);
    return { urls, code, expiresAt: DateTime.formatIso(expiresAt) };
  }, lock.withPermits(1));

  const acceptJoin: PoolMembership["Service"]["acceptJoin"] = Effect.fn(
    "PoolMembership.acceptJoin",
  )(function* ({ code, member }) {
    if (!allowed) return yield* refuseAgentPool(policy);
    const now = (yield* DateTime.now).epochMilliseconds;
    const expiresAt = invites.get(code);
    invites.delete(code);
    const { state } = yield* joined;
    if (expiresAt === undefined || expiresAt <= now || member.environmentId === self) {
      return yield* new PoolJoinError({ reason: "code_rejected" });
    }
    const held = state.members.find((known) => known.environmentId === member.environmentId);
    if (held !== undefined && !held.removed && held.publicKey !== member.publicKey) {
      return yield* new PoolJoinError({ reason: "key_changed" });
    }
    const admitted: PoolMember = {
      ...member,
      sharedModels: [],
      generation: held === undefined ? 0 : held.generation + 1,
      removed: false,
      version: nextVersion(state),
    };
    const next: PoolState = {
      ...state,
      members: [...state.members.filter((known) => known !== held), admitted],
    };
    yield* adopt(next);
    return next;
  }, lock.withPermits(1));

  const leave: PoolMembership["Service"]["leave"] = editMember(self, {
    removed: true,
    sharedModels: [],
  }).pipe(
    Effect.catchTags({ PoolNotJoinedError: () => Effect.void }),
    Effect.withSpan("PoolMembership.leave"),
  );

  const mergeState: PoolMembership["Service"]["mergeState"] = Effect.fn(
    "PoolMembership.mergeState",
  )(function* ({ sender, state: incoming }) {
    const { state } = yield* SubscriptionRef.get(view);
    if (state === null || state.poolId !== incoming.poolId) return;
    const merged = mergePoolStates(state, incoming, sender);
    if (merged !== state) yield* adopt(merged);
  }, lock.withPermits(1));

  // ── Setup ────────────────────────────────────────────────────────

  /** Whoever changes what a server runs approves it here. Switching it on or off isn't that. */
  const approvedBy = Effect.fnUntraced(function* (
    entry: PoolSetupEntry,
    state: PoolState,
    approved: View["approved"],
  ) {
    if (entry.kind !== "mcp_server" || entry.server?.transport.type !== "stdio") return approved;
    const fingerprint = yield* fingerprintOf(entry.server.transport);
    const held = state.setup.find((known) => entryKey(known) === entryKey(entry));
    const before =
      held?.kind === "mcp_server" && held.server?.transport.type === "stdio"
        ? yield* fingerprintOf(held.server.transport)
        : undefined;
    return before === fingerprint ? approved : { ...approved, [entry.name]: fingerprint };
  });

  const approveServer: PoolMembership["Service"]["approveServer"] = Effect.fn(
    "PoolMembership.approveServer",
  )(function* ({ server, fingerprint }) {
    const { state, left, agents, approved, unapproved } = yield* joined;
    const asked = unapproved.find((held) => held.server === server);
    if (asked === undefined && approved[server] === fingerprint) return;
    if (asked?.fingerprint !== fingerprint) return yield* new PoolServerChangedError();
    yield* save({ state, left, agents, approved: { ...approved, [server]: fingerprint } });
  }, lock.withPermits(1));

  const editSetup: PoolMembership["Service"]["editSetup"] = Effect.fn("PoolMembership.editSetup")(
    function* (edit) {
      const { state, approved } = yield* joined;
      const split =
        edit.kind === "mcp_server" && edit.server !== null ? splitMcpSecrets(edit.server) : null;
      const entry = {
        ...edit,
        ...(split === null ? {} : { server: split.server }),
        version: nextVersion(state),
      } as PoolSetupEntry;
      const setup = [...state.setup.filter((held) => entryKey(held) !== entryKey(entry)), entry];
      const encoded = yield* encodeSetup(setup).pipe(
        Effect.mapError((cause) => new PoolStorageError({ operation: "write", cause })),
      );
      const bytes = new TextEncoder().encode(encoded).byteLength;
      if (bytes > MAX_POOL_SETUP_BYTES) {
        return yield* new PoolSetupTooLargeError({ bytes, maxBytes: MAX_POOL_SETUP_BYTES });
      }
      if (edit.kind === "mcp_server") {
        for (const [variable, value] of split?.secrets ?? []) {
          yield* writeSecret({ server: edit.name, variable }, value);
        }
      }
      yield* adopt({ ...state, setup }, yield* approvedBy(entry, state, approved));
    },
    lock.withPermits(1),
  );

  const saveSecret: PoolMembership["Service"]["saveSecret"] = Effect.fn(
    "PoolMembership.saveSecret",
  )(function* (ref, value) {
    const { state } = yield* joined;
    // A server changed on another machine meanwhile may not need it any more.
    if (!secretRefs(state).some((known) => refKey(known) === refKey(ref))) return;
    yield* writeSecret(ref, Redacted.value(value));
    const missing = yield* missingSecrets(state);
    yield* SubscriptionRef.update(view, (current) => ({ ...current, missingSecrets: missing }));
  }, lock.withPermits(1));

  const mcpServers: PoolMembership["Service"]["mcpServers"] = Effect.gen(function* () {
    const { state, unapproved } = yield* SubscriptionRef.get(view);
    const servers: Array<ResolvedMcpServer> = [];
    for (const entry of state?.setup ?? []) {
      if (entry.kind !== "mcp_server" || entry.server?.enabled !== true) continue;
      if (unapproved.some((held) => held.server === entry.name)) continue;
      const values = new Map<string | null, string>();
      for (const variable of mcpSecretNames(entry.server)) {
        const value = yield* readSecret({ server: entry.name, variable });
        if (Option.isSome(value)) values.set(variable, value.value);
      }
      const transport = resolveMcpTransport(entry.server, values);
      if (transport !== undefined) servers.push({ name: entry.name, transport });
    }
    return servers;
  }).pipe(Effect.withSpan("PoolMembership.mcpServers"));

  // ── Proofs ───────────────────────────────────────────────────────

  const signProof: PoolMembership["Service"]["signProof"] = Effect.fn("PoolMembership.signProof")(
    function* ({ typ, audience, jti, poolId }) {
      const pool = poolId ?? (yield* joined).state.poolId;
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      return yield* signingKey
        .sign({
          typ,
          payload: {
            iss: self,
            aud: audience,
            iat,
            exp: iat + Duration.toSeconds(PROOF_LIFETIME),
            poolId: pool,
            jti,
          },
        })
        .pipe(Effect.mapError((cause) => new PoolProofError({ reason: "invalid", cause })));
    },
  );

  const verifyProof: PoolMembership["Service"]["verifyProof"] = Effect.fn(
    "PoolMembership.verifyProof",
  )(function* ({ typ, token, answers }) {
    const invalid = (cause: unknown) => new PoolProofError({ reason: "invalid", cause });
    const { state, left } = yield* SubscriptionRef.get(view);
    if (state === null && left === null) return yield* new PoolNotJoinedError();
    const claimed = yield* decodeRelayJwt(token).pipe(Effect.mapError(invalid));
    const pool = [state, left].find((held) => held !== null && held.poolId === claimed.poolId);
    const member = pool?.members.find((held) => held.environmentId === claimed.iss);
    if (pool == null || member === undefined) {
      return yield* new PoolProofError({ reason: "not_a_member" });
    }
    const { jti } = yield* verifyRelayJwt(PoolProofClaims, {
      publicKey: member.publicKey,
      token,
      typ,
      issuer: member.environmentId,
      audience: self,
      maxTokenAge: PROOF_LIFETIME,
      clockTolerance: PROOF_CLOCK_TOLERANCE,
    }).pipe(Effect.provideService(Signature.Signature, signature), Effect.mapError(invalid));
    if (answers !== undefined && answers !== jti) return yield* invalid("answers another proof");
    if (typ === POOL_CONNECT_JWT_TYP) {
      const marker = `${POOL_REPLAY_MARKER_PREFIX}${yield* hash(`${member.environmentId}:${jti}`)}`;
      yield* secrets
        .create(marker, new Uint8Array([1]))
        .pipe(
          Effect.mapError((cause) =>
            ServerSecretStore.isSecretAlreadyExistsError(cause)
              ? new PoolProofError({ reason: "replayed", cause })
              : invalid(cause),
          ),
        );
    }
    const verified = { member, poolId: pool.poolId, jti };
    const farewell = removalOf(pool, pool === state ? member.environmentId : self);
    return farewell === null ? verified : { ...verified, farewell };
  });

  // ── What the pool looks like now ─────────────────────────────────

  const toStatus = (current: View): PoolStatus => ({
    poolId: current.state?.poolId ?? null,
    enabled: activeMember(current.state, self)?.off !== true,
    members: (current.state?.members ?? []).flatMap((member) => {
      if (member.removed) return [];
      const agents =
        member.environmentId === self ? current.own : current.machineAgents[member.environmentId];
      return [
        {
          environmentId: member.environmentId,
          label: member.label,
          self: member.environmentId === self,
          online: member.environmentId === self || current.online.has(member.environmentId),
          off: member.off === true,
          agents: member.off ? [] : (agents ?? []),
          encrypted: current.online.get(member.environmentId) ?? null,
          // Its own page still shows what is ticked.
          sharedModels: member.off && member.environmentId !== self ? [] : member.sharedModels,
        },
      ];
    }),
    shareableAgents: current.shareable,
    taskLimits: activeMember(current.state, self)?.taskLimits ?? [],
    tasks: current.tasks,
    pendingChange: current.pendingChange,
    formerAgents: current.formerAgents,
    hasAddress: (activeMember(current.state, self)?.urls.length ?? 0) > 0,
    setupRevision: (current.state?.setup ?? [])
      .map(({ version }) => `${version.counter}.${version.environmentId}`)
      .join(),
    missingSecrets: current.missingSecrets,
    unapprovedServers: current.unapproved,
  });

  const reportPeer: PoolMembership["Service"]["reportPeer"] = Effect.fn(
    "PoolMembership.reportPeer",
  )(
    function* ({ environmentId, online, encrypted, agents, machineAgents }) {
      const current = yield* SubscriptionRef.get(view);
      if (activeMember(current.state, environmentId) === undefined) return;
      if (current.online.get(environmentId) !== (online ? encrypted : undefined)) {
        const next = new Map(current.online);
        if (online) next.set(environmentId, encrypted);
        else next.delete(environmentId);
        yield* SubscriptionRef.update(view, (held) => ({ ...held, online: next }));
      }
      if (agents === undefined) return;
      const known = current.agents[environmentId];
      const knownMachine = current.machineAgents[environmentId];
      const has = machineAgents ?? knownMachine ?? [];
      if (
        known !== undefined &&
        sameAgents(known, agents) &&
        sameMachineAgents(knownMachine ?? [], has)
      )
        return;
      const { state, left } = current;
      yield* save({
        state,
        left,
        agents: { ...current.agents, [environmentId]: agents },
        machineAgents: { ...current.machineAgents, [environmentId]: has },
        heard: {
          ...current.heard,
          [environmentId]: remember(
            remember(current.heard[environmentId] ?? [], heardFrom(agents)),
            has,
          ),
        },
      });
    },
    Effect.catch((error) => Effect.logWarning(error.message, error)),
    lock.withPermits(1),
  );

  const pickOnlineInstance: PoolMembership["Service"]["pickOnlineInstance"] = Effect.fn(
    "PoolMembership.pickOnlineInstance",
  )(function* ({ instanceId, model }) {
    const { instances, online, agents } = yield* SubscriptionRef.get(view);
    const chosen = instances.get(instanceId);
    if (chosen === undefined || online.has(chosen.environmentId)) return instanceId;
    const sharing = [...instances].filter(
      ([, hostedOn]) =>
        hostedOn.driver === chosen.driver &&
        agents[hostedOn.environmentId]
          ?.find((agent) => agent.instanceId === hostedOn.instanceId)
          ?.provider.models.some((offered) => offered.slug === model),
    );
    const found = sharing.find(([, hostedOn]) => online.has(hostedOn.environmentId));
    if (found !== undefined) return found[0];
    return yield* new PoolNoMachineOnlineError({
      environmentIds: [
        ...new Set(
          [chosen, ...sharing.map(([, hostedOn]) => hostedOn)].map((on) => on.environmentId),
        ),
      ],
    });
  });

  // ── Startup ──────────────────────────────────────────────────────

  const stored = yield* fileSystem.readFileString(file).pipe(
    Effect.flatMap(decodeStored),
    Effect.asSome,
    Effect.catch((error) =>
      Predicate.isTagged(error, "PlatformError") && error.reason._tag === "NotFound"
        ? Effect.succeedNone
        : Effect.logError("Could not read this machine's agent pool; it is left out", error).pipe(
            Effect.as(Option.none<typeof StoredPool.Type>()),
          ),
    ),
  );
  const departed = Option.isSome(stored) && stored.value.state === null ? stored.value.left : null;
  yield* SubscriptionRef.set(view, { ...EMPTY, departed });
  // A policy that rules the pool out leaves the file and the user's instances for when it changes.
  if (allowed && Option.isSome(stored)) {
    const { state, agents, approved, shelved } = stored.value;
    // A file from before names were kept still has them in the lists.
    const heard = { ...stored.value.heard };
    for (const [environmentId, list] of Object.entries(agents)) {
      heard[environmentId] ??= heardFrom(list);
    }
    const wanted = yield* sharedInstances(state, heard);
    yield* SubscriptionRef.set(view, {
      ...EMPTY,
      ...stored.value,
      heard,
      departed,
      instances: wanted.instances,
      missingSecrets: yield* missingSecrets(state),
      unapproved: yield* unapprovedServers(state, approved),
    });
    yield* forkParked(lock.withPermits(1)(syncInstances(wanted, shelved)).pipe(Effect.asVoid));
  }
  // A machine nobody can reach at its old addresses hears of no change, so it looks for itself.
  if (allowed) yield* forkParked(Effect.repeat(refreshSelf, Schedule.spaced(ADDRESS_CHECK)));

  return PoolMembership.of({
    self,
    status: SubscriptionRef.get(view).pipe(Effect.map(toStatus)),
    statusChanges: SubscriptionRef.changes(view).pipe(
      Stream.map(toStatus),
      Stream.changesWith(sameStatus),
    ),
    join,
    createInvite,
    cancelInvite: Effect.fn("PoolMembership.cancelInvite")((code: string) =>
      Effect.sync(() => void invites.delete(code)),
    ),
    acceptJoin,
    leave,
    removeMember: Effect.fn("PoolMembership.removeMember")(function* (environmentId) {
      yield* editMember(environmentId, { removed: true, sharedModels: [] });
    }),
    setEnabled: Effect.fn("PoolMembership.setEnabled")(function* (enabled) {
      yield* editMember(self, { off: !enabled });
    }),
    setSharedModels: Effect.fn("PoolMembership.setSharedModels")(
      function* (sharedModels, taskLimits) {
        yield* editMember(self, {
          sharedModels,
          ...(taskLimits === undefined ? {} : { taskLimits }),
        });
      },
    ),
    setup: joined.pipe(Effect.map(({ state }) => state.setup)),
    editSetup,
    saveSecret,
    approveServer,
    mcpServers,
    state: SubscriptionRef.get(view).pipe(Effect.map(({ state }) => Option.fromNullOr(state))),
    stateChanges: SubscriptionRef.changes(view).pipe(
      Stream.map(({ state }) => state),
      Stream.changesWith((before, after) => before === after),
      Stream.map(Option.fromNullOr),
    ),
    departures: SubscriptionRef.changes(view).pipe(
      Stream.map(({ departed }) => departed),
      Stream.changesWith((before, after) => before === after),
      Stream.filter((left) => left !== null),
    ),
    mergeState,
    refreshSelf,
    signProof,
    verifyProof,
    awaitRemoved: Effect.fn("PoolMembership.awaitRemoved")(function* (environmentId) {
      const removed = yield* SubscriptionRef.changes(view).pipe(
        Stream.filter(({ state }) => activeMember(state, environmentId) === undefined),
        Stream.runHead,
      );
      if (Option.isNone(removed)) return null;
      const { state, left } = removed.value;
      return state === null ? removalOf(left, self) : removalOf(state, environmentId);
    }),
    reportPeer,
    reportShareableAgents: Effect.fn("PoolMembership.reportShareableAgents")(function* (
      shareable,
      own = [],
    ) {
      yield* SubscriptionRef.update(view, (current) => ({ ...current, shareable, own }));
    }),
    reportTasks: Effect.fn("PoolMembership.reportTasks")(function* (held) {
      yield* SubscriptionRef.update(view, (current) => ({ ...current, ...held }));
    }),
    peerAgent: Effect.fn("PoolMembership.peerAgent")(function* (hostedOn) {
      return Option.fromNullOr(peerAgentIn(yield* SubscriptionRef.get(view), self, hostedOn));
    }),
    peerAgentChanges: (hostedOn) =>
      SubscriptionRef.changes(view).pipe(
        Stream.map((held) => peerAgentIn(held, self, hostedOn)),
        Stream.changesWith(
          (before, after) =>
            before?.agent === after?.agent &&
            before?.label === after?.label &&
            before?.online === after?.online,
        ),
        Stream.map(Option.fromNullOr),
      ),
    pickOnlineInstance,
  });
});

export const layer = Layer.effect(PoolMembership, make);

const NO_STORE = { "cache-control": "no-store" };
const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: NO_STORE });

/** Where a machine with an invite joins. The code is its only credential, so browsers are refused. */
export const joinRoute = Layer.unwrap(
  Effect.map(PoolMembership, (membership) =>
    HttpRouter.add(
      "POST",
      POOL_JOIN_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
        const joining = yield* HttpServerRequest.schemaBodyJson(JoinRequestJson).pipe(
          Effect.option,
        );
        if (Option.isNone(joining)) return refusal(400, "invalid_request");
        return yield* membership.acceptJoin(joining.value).pipe(
          Effect.flatMap((state) =>
            HttpServerResponse.schemaJson(StateJson)(state, { headers: NO_STORE }),
          ),
          Effect.catchTags({
            PoolStorageError: (error) =>
              Effect.logError(error.message, error).pipe(Effect.as(refusal(500, "storage"))),
            PoolJoinError: ({ reason }) =>
              Effect.succeed(
                reason === "key_changed" ? refusal(409, reason) : refusal(403, "code_rejected"),
              ),
            PoolNotJoinedError: () => Effect.succeed(refusal(403, "code_rejected")),
            ManagedPolicyRefusedError: () => Effect.succeed(refusal(403, "code_rejected")),
          }),
          Effect.catchTags({ HttpBodyError: Effect.die }),
        );
      }),
    ),
  ),
);
