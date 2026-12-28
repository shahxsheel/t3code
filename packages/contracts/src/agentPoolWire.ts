/**
 * What two machines of an agent pool say to each other over one WebSocket. The project's machine
 * dials the machine that hosts the agent. Clients never see these messages.
 *
 * Both ends must run the same `POOL_PROTOCOL_VERSION`, so nothing here has to stay compatible
 * except `PoolHello` and `PoolRefused`, which are how two versions find out.
 */
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import { AgentPoolId, PoolMachineAgent, PoolRelativePath, PoolState } from "./agentPool.ts";
import {
  CheckpointId,
  MessageId,
  NodeId,
  NonNegativeInt,
  PositiveInt,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { AgentChatFileAttachment, ChatImageAttachment } from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Notification,
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
} from "./orchestrationV2.ts";
import {
  ProviderApprovalDecision,
  ProviderApprovalPushHooks,
  ProviderInteractionMode,
  ProviderUserInputAnswers,
} from "./providerPolicy.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ServerProvider } from "./server.ts";
import { AgentFeedbackMode } from "./settings.ts";

export const POOL_PROTOCOL_VERSION = 2;

/** Frames are JSON text; bytes travel as base64 inside them. */
export const MAX_POOL_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_POOL_BLOB_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_POOL_BLOB_CHUNK_BYTES = 256 * 1024;
/** A sender waits once this much is unacknowledged, per session and direction. */
export const MAX_POOL_UNACKED_BYTES = 64 * 1024 * 1024;
export const MAX_POOL_FILES_PER_MESSAGE = 1_000;
export const MAX_POOL_COPIES_PER_FRAME = 1_000;
export const MAX_POOL_COMMAND_CHARS = 64 * 1024;
export const MAX_POOL_COMMAND_OUTPUT_CHARS = 64 * 1024;
/** How long a session waits for the other machine before it ends. */
export const POOL_RECONNECT_WINDOW_MS = 10 * 60 * 1000;

// ── Who is calling ───────────────────────────────────────────────────

export const POOL_CONNECT_ROUTE = "/api/pool/connect";
export const POOL_CONNECT_JWT_TYP = "t3-agent-pool+jwt";
export const POOL_WELCOME_JWT_TYP = "t3-agent-pool-welcome+jwt";

/**
 * Claims beside `iss` (the signer's environment id), `aud` (the other one's), `iat` and `exp`.
 * The caller sends its token as `Authorization: T3-Pool <jwt>`; the welcome signs the caller's
 * `jti` back, so the project's machine knows who answered before it sends anything.
 */
export const PoolProofClaims = Schema.Struct({
  poolId: AgentPoolId,
  jti: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type PoolProofClaims = typeof PoolProofClaims.Type;

// ── Files ────────────────────────────────────────────────────────────

export const PoolContentHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(
  Schema.brand("PoolContentHash"),
);
export type PoolContentHash = typeof PoolContentHash.Type;

/** Folders exist through their files. A link is copied as a link and never followed. */
export const PoolFile = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("file"),
    hash: PoolContentHash,
    size: NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_POOL_BLOB_BYTES)),
    executable: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal("link"),
    target: Schema.String.check(Schema.isMaxLength(4_096)),
  }),
]);
export type PoolFile = typeof PoolFile.Type;

export const PoolFileChange = Schema.Struct({
  path: PoolRelativePath,
  /** What the sender last knew the other side to have. Null when it knew of no file. */
  base: Schema.NullOr(PoolFile),
  /** Null is a deletion. */
  file: Schema.NullOr(PoolFile),
});
export type PoolFileChange = typeof PoolFileChange.Type;

export const PoolMergedFile = Schema.Struct({
  path: PoolRelativePath,
  /** What the project holds now, which the copy takes over. */
  file: Schema.NullOr(PoolFile),
  /** The edits overlapped: the project's version stayed and the agent has to redo its own. */
  conflict: Schema.Boolean,
});
export type PoolMergedFile = typeof PoolMergedFile.Type;

const filesPerMessage = Schema.isMaxLength(MAX_POOL_FILES_PER_MESSAGE);

const PoolFiles = Schema.Struct({
  type: Schema.Literal("files"),
  changes: Schema.Array(PoolFileChange).check(filesPerMessage),
  /**
   * From the host: how many files this message and the rest of its batch delete or empty, so the
   * project's side can refuse a copy that lost its files before applying any of it.
   */
  losses: Schema.optionalKey(NonNegativeInt),
});

/** What the copy can't work out from the project's files. */
export const PoolCopyRules = Schema.Struct({
  /** Git ignore rules from outside the project's files. Only ever used as patterns. */
  excludes: Schema.String.check(Schema.isMaxLength(1024 * 1024)),
  /** The ignored files and folders the user chose to send. They sync between turns. */
  ignored: Schema.Array(PoolRelativePath),
  /** A copy that hasn't seen this value yet lost files, and starts over. */
  rebuild: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
});
export type PoolCopyRules = typeof PoolCopyRules.Type;

/** Sent before the message that needs it, except for a manifest, whose receiver asks. */
const PoolBlobChunk = Schema.Struct({
  type: Schema.Literal("blob_chunk"),
  hash: PoolContentHash,
  size: NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_POOL_BLOB_BYTES)),
  offset: NonNegativeInt,
  bytes: Schema.Uint8ArrayFromBase64.check(Schema.isMaxLength(MAX_POOL_BLOB_CHUNK_BYTES)),
});

export const PoolAttachmentInfo = Schema.Union([
  ChatImageAttachment.mapFields(Struct.omit(["source"])),
  AgentChatFileAttachment.mapFields(Struct.omit(["source"])),
]);

/** One upload at a time. Metadata starts it, and the last chunk carries the digest. */
const PoolAttachment = Schema.Struct({
  type: Schema.Literal("attachment"),
  attachment: Schema.optionalKey(PoolAttachmentInfo),
  offset: NonNegativeInt,
  bytes: Schema.Uint8ArrayFromBase64.check(Schema.isMaxLength(MAX_POOL_BLOB_CHUNK_BYTES)),
  hash: Schema.optionalKey(PoolContentHash),
});

// ── Relays ───────────────────────────────────────────────────────────

/** One JSON-RPC message of an MCP server that runs on the project's machine. */
const PoolMcpMessage = Schema.Struct({
  type: Schema.Literal("mcp"),
  server: TrimmedNonEmptyString,
  client: TrimmedNonEmptyString,
  message: Schema.Json,
  closed: Schema.optionalKey(Schema.Boolean),
});

// `message` is Effect RPC's own encoding, which also carries interruption and stream chunks.
const PoolRpcRequest = Schema.Struct({ type: Schema.Literal("rpc_request"), message: Schema.Json });
const PoolRpcResponse = Schema.Struct({
  type: Schema.Literal("rpc_response"),
  message: Schema.Json,
});

// ── Session messages ─────────────────────────────────────────────────

/** From the project's machine to the one that hosts the agent. */
export const PoolMessageToHost = Schema.Union([
  PoolRpcRequest,
  PoolRpcResponse,
  /** The files the copy starts from. Parts arrive in order; `complete` marks the last. */
  Schema.Struct({
    type: Schema.Literal("manifest"),
    files: Schema.Array(
      Schema.Struct({
        path: PoolRelativePath,
        file: PoolFile,
        /** Git ignores it on the project's machine. */
        ignored: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(filesPerMessage),
    complete: Schema.Boolean,
    /** With the last part. */
    rules: Schema.optionalKey(PoolCopyRules),
  }),
  PoolBlobChunk,
  PoolFiles,
  /** Answers each `files` message from the host, in order. */
  Schema.Struct({
    type: Schema.Literal("files_merged"),
    files: Schema.Array(PoolMergedFile).check(filesPerMessage),
  }),
  /**
   * Old file versions are about to be dropped. Everything after this message carries its blobs
   * again, so the host only has to keep what it needs itself.
   */
  Schema.Struct({ type: Schema.Literal("prune") }),
  PoolAttachment,
  PoolMcpMessage,
]);
export type PoolMessageToHost = typeof PoolMessageToHost.Type;

/** From the machine that hosts the agent to the project's. */
export const PoolMessageToProject = Schema.Union([
  PoolRpcRequest,
  PoolRpcResponse,
  /** A `ProviderAdapterEvent` as `providerWire` encodes it: contracts can't name that type. */
  Schema.Struct({ type: Schema.Literal("provider_event"), event: Schema.Json }),
  Schema.Struct({
    type: Schema.Literal("blobs_needed"),
    hashes: Schema.Array(PoolContentHash).check(filesPerMessage),
  }),
  /**
   * Answers `prune`. Everything from the host after this carries its blobs again. `done` is false
   * while the copy isn't ready, and then nothing may be dropped.
   */
  Schema.Struct({ type: Schema.Literal("pruned"), done: Schema.Boolean }),
  /** Where the session's task stands on this host. Each one replaces the one before. */
  Schema.Struct({
    type: Schema.Literal("task_state"),
    /** Set while the turn waits for a place under the agent's limit. */
    waiting: Schema.NullOr(Schema.Struct({ running: NonNegativeInt, limit: PositiveInt })),
    /** Whether the host stops sharing the model once this turn ends. */
    ending: Schema.Boolean,
  }),
  PoolBlobChunk,
  PoolFiles,
  PoolAttachment,
  PoolMcpMessage,
]);
export type PoolMessageToProject = typeof PoolMessageToProject.Type;

// ── Connection frames ────────────────────────────────────────────────

export const PoolSessionId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("PoolSessionId"),
);
export type PoolSessionId = typeof PoolSessionId.Type;

/**
 * The last message handled per session still open. The other side resends what follows it; a
 * session missing from either list has ended.
 */
const openSessions = Schema.Array(
  Schema.Struct({ sessionId: PoolSessionId, receivedSeq: NonNegativeInt }),
);

export const PoolHello = Schema.Struct({
  type: Schema.Literal("hello"),
  protocolVersion: PositiveInt,
  /** Only the caller knows which address it dialed. */
  encrypted: Schema.Boolean,
  sessions: openSessions,
});
export type PoolHello = typeof PoolHello.Type;

/** The two versions differ; the older machine needs the update. */
export const PoolRefused = Schema.Struct({
  type: Schema.Literal("refused"),
  protocolVersion: PositiveInt,
});
export type PoolRefused = typeof PoolRefused.Type;

const PoolWelcome = Schema.Struct({
  type: Schema.Literal("welcome"),
  protocolVersion: PositiveInt,
  proof: TrimmedNonEmptyString,
  /** False when the host holds one of the two as removed. One `pool_state` follows, then the end. */
  linked: Schema.Boolean,
  sessions: openSessions,
});

const PoolStateFrame = Schema.Struct({ type: Schema.Literal("pool_state"), state: PoolState });

/** Cumulative, and sent once the message is handled rather than when it arrives. */
const PoolAck = Schema.Struct({
  type: Schema.Literal("ack"),
  sessionId: PoolSessionId,
  receivedSeq: NonNegativeInt,
});

/** Sent on a timer both ways. Any frame proves the other side is still there. */
const PoolPing = Schema.Struct({ type: Schema.Literal("ping") });

export const PoolSessionEndReason = Schema.Literals([
  "ended",
  "not_shared",
  /** The host's user stopped this task. The agent is still shared. */
  "stopped_by_host",
  "agent_not_supported",
  /** The agent's own sign-in for the pool is missing or has expired. */
  "signed_out",
  "sandbox_unavailable",
  /** A command got past the sandbox and ran on the host. */
  "sandbox_breached",
  "member_removed",
  "policy",
  "disconnected",
  "failed",
]);
export type PoolSessionEndReason = typeof PoolSessionEndReason.Type;

const PoolSessionClosed = Schema.Struct({
  type: Schema.Literal("session_closed"),
  sessionId: PoolSessionId,
  reason: PoolSessionEndReason,
  /** What to tell the user, such as the sandbox setup step. */
  message: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2_000))),
});

/** An agent the host shares, as its pickers would show it, limited to the shared models. */
export const PoolSharedAgent = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  capabilities: OrchestrationV2ProviderCapabilities,
  provider: Schema.Struct({
    displayName: ServerProvider.fields.displayName,
    iconUrl: ServerProvider.fields.iconUrl,
    version: ServerProvider.fields.version,
    status: ServerProvider.fields.status,
    message: ServerProvider.fields.message,
    models: ServerProvider.fields.models,
    usageLimits: ServerProvider.fields.usageLimits,
    subProviders: ServerProvider.fields.subProviders,
    showInteractionModeToggle: ServerProvider.fields.showInteractionModeToggle,
    reportsContextWindow: ServerProvider.fields.reportsContextWindow,
    supportsConversationRollback: ServerProvider.fields.supportsConversationRollback,
  }),
  /** Models that only finish what runs on them: the host stops sharing them after that. */
  endingModels: Schema.Array(TrimmedNonEmptyString),
});
export type PoolSharedAgent = typeof PoolSharedAgent.Type;

export const PoolFrameToHost = Schema.Union([
  PoolHello,
  PoolStateFrame,
  Schema.Struct({
    type: Schema.Literal("session_open"),
    sessionId: PoolSessionId,
    threadId: ThreadId,
    instanceId: ProviderInstanceId,
    /** Only for showing paths: the host replaces its copy's folder with it. */
    projectRoot: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
  }),
  PoolSessionClosed,
  Schema.Struct({
    type: Schema.Literal("session_message"),
    sessionId: PoolSessionId,
    /** Counts up from 1, separately in each direction. */
    seq: PositiveInt,
    message: PoolMessageToHost,
  }),
  PoolAck,
  PoolPing,
  /** The thread was archived or deleted, now or before a `held_copies` that named it. */
  Schema.Struct({ type: Schema.Literal("discard_copy"), threadId: ThreadId }),
]);
export type PoolFrameToHost = typeof PoolFrameToHost.Type;

export const PoolFrameToProject = Schema.Union([
  PoolWelcome,
  PoolRefused,
  PoolStateFrame,
  /** Everything this host shares now, and all the agents it has; replaces the previous lists. */
  Schema.Struct({
    type: Schema.Literal("shared_agents"),
    agents: Schema.Array(PoolSharedAgent),
    machineAgents: Schema.Array(PoolMachineAgent),
  }),
  /**
   * Threads this host still holds a copy for, sent once the two are linked. The answer is a
   * `discard_copy` for each that was archived or deleted while the host couldn't hear it.
   */
  Schema.Struct({
    type: Schema.Literal("held_copies"),
    threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(MAX_POOL_COPIES_PER_FRAME)),
  }),
  PoolSessionClosed,
  Schema.Struct({
    type: Schema.Literal("session_message"),
    sessionId: PoolSessionId,
    seq: PositiveInt,
    message: PoolMessageToProject,
  }),
  PoolAck,
  PoolPing,
]);
export type PoolFrameToProject = typeof PoolFrameToProject.Type;

// ── Calls ────────────────────────────────────────────────────────────

export class PoolCallError extends Schema.TaggedError<PoolCallError>()("PoolCallError", {
  detail: Schema.String.check(Schema.isMaxLength(2_000)),
  /** A `ProviderAdapterError` without its cause, as `providerWire` encodes it. */
  providerError: Schema.optionalKey(Schema.Json),
}) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * All the project's machine may say about how the agent runs. There is no field for a program,
 * folder, launch argument or environment variable, so the host has none to refuse.
 */
export const PoolRunPolicy = Schema.Struct({
  runtimeMode: Schema.Literals(["approval-required", "full-access"]),
  interactionMode: ProviderInteractionMode,
});
export type PoolRunPolicy = typeof PoolRunPolicy.Type;

const messageFields = OrchestrationV2ConversationMessage.fields;

const PoolTurnMessage = Schema.Struct({
  messageId: MessageId,
  text: Schema.String,
  attachments: messageFields.attachments,
  createdBy: messageFields.createdBy,
  creationSource: messageFields.creationSource,
  delegatedCompletion: messageFields.delegatedCompletion,
  scheduledTaskId: messageFields.scheduledTaskId,
  senderThreadId: messageFields.senderThreadId,
  carriedSteerMessageIds: Schema.optional(Schema.Array(MessageId)),
});

const PoolBoundaryMessage = Schema.Struct({
  role: messageFields.role,
  text: messageFields.text,
  attachments: messageFields.attachments,
});

const PoolAppContext = Schema.Array(
  Schema.Struct({
    key: Schema.String,
    text: Schema.String,
    updatedAt: Schema.optional(Schema.String),
  }),
);

const PoolThreadSnapshot = Schema.Struct({
  providerThread: OrchestrationV2ProviderThread,
  messages: Schema.Array(OrchestrationV2ConversationMessage),
  reasoningMessageIds: Schema.optional(Schema.Array(MessageId)),
  runtimeRequests: Schema.Array(OrchestrationV2RuntimeRequest),
});

/** What the host answers for a `ProviderAdapterSessionRuntime`. */
export const PoolHostRpcs = RpcGroup.make(
  Rpc.make("openSession", {
    payload: {
      providerSessionId: ProviderSessionId,
      modelSelection: ModelSelection,
      policy: PoolRunPolicy,
      /** Where the agent's commands will run, for its instructions. */
      project: Schema.Struct({
        os: Schema.Literals(["darwin", "linux"]),
        shell: TrimmedNonEmptyString,
      }),
      /** Servers the agent reaches through `mcp` messages. T3's own is `t3-code`. */
      mcpServers: Schema.Array(TrimmedNonEmptyString),
      /** What `t3-code` offers this thread, which decides what the agent is told about it. */
      mcpCapabilities: Schema.Array(TrimmedNonEmptyString),
      promptSuggestions: Schema.Boolean,
      resumeFromSession: Schema.optional(OrchestrationV2ProviderSession),
      initialNativeThreadId: Schema.optional(Schema.String),
    },
    success: Schema.Struct({
      providerSession: OrchestrationV2ProviderSession,
      supportsCompaction: Schema.Boolean,
      supportsResumeTurn: Schema.Boolean,
      canResumeAfterRestart: Schema.optional(Schema.Boolean),
      backgroundTasksEndWithProcess: Schema.optional(Schema.Literal(true)),
      closeSessionOnStop: Schema.optional(Schema.Literal(true)),
      compactionRequiresUnpinnedHead: Schema.optional(Schema.Boolean),
      prefersMessageReferences: Schema.optional(Schema.Boolean),
      reportsSteerAcceptance: Schema.optional(Schema.Boolean),
    }),
    error: PoolCallError,
  }),
  Rpc.make("ensureThread", {
    payload: {
      title: Schema.optional(Schema.String),
      modelSelection: ModelSelection,
      policy: PoolRunPolicy,
      existingProviderThread: Schema.optional(OrchestrationV2ProviderThread),
      forceNewNativeThread: Schema.optional(Schema.Boolean),
    },
    success: OrchestrationV2ProviderThread,
    error: PoolCallError,
  }),
  Rpc.make("resumeThread", {
    payload: {
      providerThread: OrchestrationV2ProviderThread,
      modelSelection: Schema.optional(ModelSelection),
      policy: Schema.optional(PoolRunPolicy),
      restartContinuationRunId: Schema.optional(RunId),
    },
    success: OrchestrationV2ProviderThread,
    error: PoolCallError,
  }),
  Rpc.make("startTurn", {
    payload: {
      /** `resumeTurn` and `compactThread` take the same input as `startTurn`. */
      kind: Schema.Literals(["start", "resume", "compact"]),
      agentFeedback: Schema.optional(AgentFeedbackMode),
      appThread: OrchestrationV2AppThread,
      runId: RunId,
      runOrdinal: PositiveInt,
      nativeThreadHasTurns: Schema.optional(Schema.Boolean),
      providerTurnOrdinal: PositiveInt,
      restartContinuationOfRunId: Schema.optional(RunId),
      attemptId: RunAttemptId,
      rootNodeId: NodeId,
      providerThread: OrchestrationV2ProviderThread,
      message: PoolTurnMessage,
      inlineContextLength: Schema.optional(NonNegativeInt),
      /** Set when the host must call `offerPrompt` before the agent can see the prompt. */
      awaitsPromptOffer: Schema.Boolean,
      /** Sent instead of `message` when the agent has this command, then `bareCommandSent`. */
      bareCommand: Schema.optional(Schema.String),
      modelSelection: ModelSelection,
      policy: PoolRunPolicy,
      appContext: Schema.optional(PoolAppContext),
    },
    error: PoolCallError,
  }),
  Rpc.make("steerTurn", {
    payload: {
      runId: RunId,
      providerThread: OrchestrationV2ProviderThread,
      providerTurnId: ProviderTurnId,
      message: PoolTurnMessage,
      modelSelection: Schema.optional(ModelSelection),
      appContext: Schema.optional(PoolAppContext),
      requeuedIfUnread: Schema.optional(Schema.Boolean),
    },
    error: PoolCallError,
  }),
  Rpc.make("interruptTurn", {
    payload: {
      providerThread: OrchestrationV2ProviderThread,
      providerTurnId: ProviderTurnId,
      requestRuntimeRestart: Schema.optional(Schema.Boolean),
    },
    error: PoolCallError,
  }),
  Rpc.make("respondToRuntimeRequest", {
    payload: {
      requestId: RuntimeRequestId,
      decision: Schema.optional(ProviderApprovalDecision),
      feedback: Schema.optional(Schema.String),
      answers: Schema.optional(ProviderUserInputAnswers),
    },
    error: PoolCallError,
  }),
  Rpc.make("readThreadSnapshot", {
    payload: { providerThread: OrchestrationV2ProviderThread },
    success: PoolThreadSnapshot,
    error: PoolCallError,
  }),
  Rpc.make("rollbackThread", {
    payload: {
      providerThread: OrchestrationV2ProviderThread,
      target: Schema.Union([
        Schema.Struct({
          type: Schema.Literal("thread_start"),
          checkpointId: CheckpointId,
          appRunOrdinal: Schema.Literal(0),
        }),
        Schema.Struct({
          type: Schema.Literal("provider_turn"),
          checkpointId: CheckpointId,
          appRunOrdinal: NonNegativeInt,
          providerTurn: OrchestrationV2ProviderTurn,
          message: Schema.optional(PoolBoundaryMessage),
        }),
      ]),
      providerThreadTurns: Schema.Array(OrchestrationV2ProviderTurn),
      restoreFiles: Schema.optional(Schema.Boolean),
    },
    success: PoolThreadSnapshot,
    error: PoolCallError,
  }),
  Rpc.make("forkThread", {
    payload: {
      sourceProviderThread: OrchestrationV2ProviderThread,
      sourceProviderTurns: Schema.optional(Schema.Array(OrchestrationV2ProviderTurn)),
      providerTurnId: Schema.optional(ProviderTurnId),
      sourceRunHasAssistantMessage: Schema.optional(Schema.Boolean),
      message: Schema.optional(PoolBoundaryMessage),
      targetThreadId: ThreadId,
      ownerNodeId: Schema.optional(NodeId),
      modelSelection: Schema.optional(ModelSelection),
      policy: Schema.optional(PoolRunPolicy),
    },
    success: OrchestrationV2ProviderThread,
    error: PoolCallError,
  }),
  Rpc.make("hasPendingBackgroundWork", {
    payload: {
      /** Absent asks about the whole session. */
      providerThread: Schema.optional(OrchestrationV2ProviderThread),
      includeSubagents: Schema.optional(Schema.Boolean),
    },
    success: Schema.Boolean,
    error: PoolCallError,
  }),
  /** False when the continuation is no longer current. True holds it until it is settled. */
  Rpc.make("claimContinuation", {
    payload: { continuationId: TrimmedNonEmptyString },
    success: Schema.Boolean,
    error: PoolCallError,
  }),
  Rpc.make("settleContinuation", {
    payload: {
      continuationId: TrimmedNonEmptyString,
      outcome: Schema.Literals(["dispatched", "failed", "cleared", "ended_without_starting"]),
    },
    error: PoolCallError,
  }),
);

export class PoolCommandError extends Schema.TaggedError<PoolCommandError>()("PoolCommandError", {
  reason: Schema.Literals(["declined", "start_failed", "cwd_missing", "no_turn"]),
}) {
  override get message(): string {
    switch (this.reason) {
      case "declined":
        return "The user declined this command.";
      case "start_failed":
        return "The command could not be started on the project's machine.";
      case "cwd_missing":
        return "The command's folder does not exist in the project.";
      case "no_turn":
        return "No turn is running. Start a turn before running a command.";
    }
  }
}

export const PoolCommandEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("output"),
    stream: Schema.Literals(["stdout", "stderr"]),
    text: Schema.String.check(Schema.isMaxLength(MAX_POOL_COMMAND_OUTPUT_CHARS)),
  }),
  /** Always the last event. A null code means a signal ended it. */
  Schema.Struct({ type: Schema.Literal("exited"), exitCode: Schema.NullOr(Schema.Int) }),
]);
export type PoolCommandEvent = typeof PoolCommandEvent.Type;

/** What the project's machine answers: the functions an adapter is given, and commands. */
export const PoolProjectRpcs = RpcGroup.make(
  Rpc.make("offerPrompt", { payload: { runId: RunId }, error: PoolCallError }),
  Rpc.make("bareCommandSent", { payload: { runId: RunId }, error: PoolCallError }),
  Rpc.make("latestProviderTurnOrdinal", {
    payload: { threadId: ThreadId, providerThreadId: ProviderThreadId },
    success: NonNegativeInt,
    error: PoolCallError,
  }),
  /** Work left in the background finished and the agent wants another run. */
  Rpc.make("requestContinuation", {
    payload: {
      continuationId: TrimmedNonEmptyString,
      threadId: ThreadId,
      providerThreadId: ProviderThreadId,
      detail: Schema.NullOr(Schema.String),
      notification: Schema.optional(OrchestrationV2Notification),
      delivery: Schema.optional(Schema.Literals(["adapter_buffered", "message_text"])),
      messageId: Schema.optional(MessageId),
      /** Whether `claimContinuation` has to succeed before the run is dispatched. */
      mustClaim: Schema.Boolean,
    },
    error: PoolCallError,
  }),
  /** T3's own MCP tools ask on the project's machine, but the agent's adapter shows the request. */
  Rpc.make("findApprovalRequest", {
    payload: { threadId: ThreadId, message: Schema.String },
    success: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        message: Schema.String,
        pushHooks: Schema.optional(ProviderApprovalPushHooks),
        state: Schema.optional(Schema.String),
        approved: Schema.optional(Schema.Boolean),
      }),
    ),
    error: PoolCallError,
  }),
  Rpc.make("answerApprovalRequests", {
    payload: { threadId: ThreadId, message: Schema.String, approved: Schema.Boolean },
    error: PoolCallError,
  }),
  /** Interrupting the stream stops the command and everything it started. */
  Rpc.make("runCommand", {
    payload: {
      command: Schema.String.check(Schema.isMaxLength(MAX_POOL_COMMAND_CHARS)),
      /** Null is the project's folder. */
      cwd: Schema.NullOr(PoolRelativePath),
      id: Schema.optionalKey(Schema.String),
    },
    success: PoolCommandEvent,
    error: PoolCommandError,
    stream: true,
  }),
);
