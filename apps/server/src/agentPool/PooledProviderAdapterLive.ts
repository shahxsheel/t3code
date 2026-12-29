import {
  PoolCallError,
  type PoolHostRpcs,
  type PoolMessageToProject,
  type PoolRunPolicy,
  type PoolSessionEndReason,
} from "@t3tools/contracts/agentPoolWire";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import {
  type MessageId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_POOL_DISCONNECTED_CODE,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  AGENT_POOL_DRIVER,
  type ProviderInstanceHostedOn,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  ProviderAdapter,
  ProviderAdapterEnsureThreadError,
  type ProviderAdapterError,
  type ProviderAdapterEvent,
  ProviderAdapterEventStreamError,
  ProviderAdapterForkThreadError,
  ProviderAdapterInterruptError,
  type ProviderAdapterOpenSessionInput,
  ProviderAdapterOpenSessionError,
  ProviderAdapterReadThreadSnapshotError,
  ProviderAdapterResumeThreadError,
  ProviderAdapterRollbackThreadError,
  type ProviderAdapterRuntimePolicy,
  ProviderAdapterRuntimeRequestResponseError,
  type ProviderAdapterSessionRuntime,
  ProviderAdapterSteerRunError,
  type ProviderAdapterTurnInput,
  ProviderAdapterTurnStartError,
  resumeTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { withCommandsOnFirstUse } from "@t3tools/provider-core/server/mcpSession";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { readUserLoginShell } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { makeAttachmentSender } from "./poolAttachments.ts";
import * as PoolConnection from "./PoolConnection.ts";
import { type PoolProjectSession, PoolSessionEndedError } from "./PoolConnection.ts";
import { makePoolMcpUpstreams } from "./PoolMcpUpstreams.ts";
import * as PoolMembership from "./PoolMembership.ts";
import { makePooledCommands } from "./pooledCommands.ts";
import { makePooledConflicts } from "./pooledConflicts.ts";
import * as ProjectCommandRunner from "./ProjectCommandRunner.ts";
import * as ProjectSync from "./ProjectSync.ts";
import { PooledProviderAdapter } from "./PooledProviderAdapter.ts";
import { decodeProviderError, decodeProviderEvent } from "./providerWire.ts";

const driver = AGENT_POOL_DRIVER;
/** How long the host may take to stop a turn before the whole session is ended instead. */
const STOP_TIMEOUT = "10 seconds";
const PROBE_TIMEOUT = "5 seconds";
/** Key of the line above the composer for what the pool is waiting for. */
const POOL_STATUS = "agent-pool";

type CallPayload<Tag extends RpcGroup.Rpcs<typeof PoolHostRpcs>["_tag"]> = Parameters<
  PoolProjectSession["call"][Tag]
>[0];
type StartKind = CallPayload<"startTurn">["kind"];
type TaskState = Extract<PoolMessageToProject, { readonly type: "task_state" }>;

interface Turn {
  readonly input: ProviderAdapterTurnInput;
  active: boolean;
  stopping: boolean;
  completed: boolean;
  providerTurnId: ProviderTurnId | undefined;
  /** Of the newest row, so what the pool adds lands after it. */
  ordinal: number;
  /** Why the prompt's own check on this machine refused it. */
  refusal: ProviderAdapterError | undefined;
  /** Set while the host has no free place for it. */
  waiting: TaskState["waiting"];
  /** The host stops sharing the model once it ends. */
  ending: boolean;
}

interface Names {
  readonly driver: string;
  readonly instanceId: string;
}
/** Swaps one instance's driver and id for another's wherever a record names them. */
const renamer = (from: Names, to: Names) => {
  const swap = (key: string | undefined, value: string) => {
    // The default instance has the same name as its driver, so only the key tells them apart.
    if (key === "driver") return value === from.driver ? to.driver : value;
    if (key !== "instanceId" && key !== "providerInstanceId") return value;
    return value === from.instanceId ? to.instanceId : value;
  };
  const rename = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return swap(key, value);
    if (Array.isArray(value)) return value.map((item) => rename(item));
    if (typeof value !== "object" || value === null) return value;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, rename(item, name)]),
    );
  };
  return <Value>(value: Value) => rename(value) as Value;
};

/** What the project's machine can't pass on, whatever the agent itself supports. */
const pooledCapabilities = (
  capabilities: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities => ({
  ...capabilities,
  sessions: { ...capabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
  threads: {
    ...capabilities.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
  tools: { ...capabilities.tools, supportsBackgroundWait: false },
});

/** Why a file the user expects the agent to see isn't synced. Other reasons pass by themselves. */
const LEFT_OUT_LABELS: Partial<Record<ProjectSync.ProjectSyncLeftOut["reason"], string>> = {
  too_large: "too large",
  unreadable: "can't be read",
  not_a_file: "not a regular file",
  unsupported_name: "unsupported name",
  nested_repository: "repository Git can't list",
};
const LEFT_OUT_LINES = 5;

/** What went wrong on its own, whoever shares what by now. */
const OWN_REASONS: ReadonlySet<PoolSessionEndReason> = new Set([
  "agent_not_supported",
  "signed_out",
  "sandbox_unavailable",
  "sandbox_breached",
  "policy",
  "failed",
]);

const refuse = (detail: string) => new PoolCallError({ detail });

const runPolicy = (policy: ProviderAdapterRuntimePolicy) =>
  policy.runtimeMode === "full-access" || policy.runtimeMode === "approval-required"
    ? Effect.succeed<PoolRunPolicy>({
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
      })
    : Effect.fail(
        refuse("Agents on other machines run with Full access or Supervised. Pick one of the two."),
      );

const make = Effect.gen(function* () {
  const { attachmentsDir } = yield* ServerConfig;
  const connection = yield* PoolConnection.PoolConnection;
  const membership = yield* PoolMembership.PoolMembership;
  const sync = yield* ProjectSync.ProjectSync;
  const runner = yield* ProjectCommandRunner.ProjectCommandRunner;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  /** Kept past a session's end, so a reopened thread doesn't list the same files again. */
  const reportedLeftOut = new Map<ThreadId, Set<string>>();

  const makeAdapter = Effect.fn("PooledProviderAdapter.make")(function* (options: {
    readonly instanceId: ProviderInstanceId;
    readonly hostedOn: ProviderInstanceHostedOn;
  }) {
    const { instanceId, hostedOn } = options;
    const continuations = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    yield* mcpSessions.showsApprovalRequests(instanceId);
    const fromHost = renamer(hostedOn, { driver, instanceId });
    const toHost = renamer({ driver, instanceId }, hostedOn);

    const label = membership
      .peerAgent(hostedOn)
      .pipe(
        Effect.map(
          Option.match({ onNone: () => "The other machine", onSome: (peer) => peer.label }),
        ),
      );

    const openSession = Effect.fnUntraced(function* (input: ProviderAdapterOpenSessionInput) {
      const { threadId, providerSessionId } = input;
      const { cwd, workspace } = input.runtimePolicy;
      const policy = yield* runPolicy(input.runtimePolicy);
      if (cwd === null) return yield* refuse("Agents on other machines need a project folder.");
      if ((workspace?.extraRoots.length ?? 0) > 0) {
        return yield* refuse("Agents on other machines can't use folders outside the project.");
      }
      if (platform !== "darwin" && platform !== "linux") {
        return yield* refuse("Agents on other machines can't work on a Windows project yet.");
      }
      const peer = yield* label;
      const shown = Option.getOrUndefined(yield* membership.peerAgent(hostedOn))?.agent;
      const agentName =
        shown?.provider.displayName ?? PROVIDER_DISPLAY_NAMES[hostedOn.driver] ?? hostedOn.driver;
      const { projectId } = yield* projections.getThread(threadId);
      const events = yield* Queue.unbounded<
        ProviderAdapterEvent,
        ProviderAdapterError | Cause.Done
      >();
      const emit = (event: ProviderAdapterEvent) => void Queue.offerUnsafe(events, event);

      let turn: Turn | undefined;
      let policyNow = policy;
      let connected = true;
      let closing = false;
      let providerSession: OrchestrationV2ProviderSession | undefined;

      const notShared = () => {
        const { model } = turn?.input.modelSelection ?? input.modelSelection;
        const name = shown?.provider.models.find(({ slug }) => slug === model)?.name ?? model;
        return `${peer} no longer shares ${name} with the pool.`;
      };
      const stoppedSharing = `${peer} stopped sharing ${agentName}, so this task stopped.`;
      /** Why the pool as this machine knows it takes the agent away, if it does. */
      const takenAway = Effect.gen(function* () {
        const state = Option.getOrNull(yield* membership.state);
        const own = PoolMembership.activeMember(state, membership.self);
        if (own === undefined)
          return "This machine is no longer in the pool, so this task stopped.";
        const off = PoolMembership.offReason(state, hostedOn.environmentId, membership.self);
        if (off !== undefined) return off;
        const host = PoolMembership.activeMember(state, hostedOn.environmentId);
        const shares =
          host !== undefined &&
          host.sharedModels.some(({ instanceId }) => instanceId === hostedOn.instanceId);
        return shares ? undefined : stoppedSharing;
      });
      // Dropping the instance closes this session before the host's own reason gets through.
      const retirementError = Effect.gen(function* () {
        if (turn?.active !== true) return Option.none();
        const detail = yield* takenAway;
        if (detail === undefined) return Option.none();
        return Option.some(
          new ProviderAdapterEventStreamError({
            driver,
            providerSessionId,
            cause: new PoolSessionEndedError({ reason: "not_shared", detail }),
          }),
        );
      });

      const explain = Effect.fnUntraced(function* (error: PoolSessionEndedError) {
        const { reason } = error;
        if (reason === "stopped_by_host") {
          return new PoolSessionEndedError({
            reason,
            detail: `This task was stopped on ${peer}.`,
          });
        }
        // The host may know that the pool is off before this machine does.
        const saysOff = error.detail !== undefined && PoolMembership.isOffReason(error.detail);
        if (turn?.active === true && !OWN_REASONS.has(reason) && !saysOff) {
          const detail =
            (yield* takenAway) ??
            (reason === "not_shared" || reason === "member_removed" ? stoppedSharing : undefined);
          if (detail !== undefined) return new PoolSessionEndedError({ reason, detail });
        }
        // The host has the turn, so the agent can be asked to continue it.
        const midTurn = turn?.active === true && turn.providerTurnId !== undefined;
        // A host that quits says only that the session ended.
        if (
          reason === "disconnected" ||
          (reason === "ended" && midTurn && error.detail === undefined)
        ) {
          return new PoolSessionEndedError({
            reason,
            ...(midTurn ? { code: ORCHESTRATION_V2_POOL_DISCONNECTED_CODE } : {}),
            detail: `The connection to ${peer} was lost, so this turn stopped. Its edits so far are in the project. Continue when ${peer} is back online.`,
          });
        }
        // Not when this machine is the one that left.
        if (reason !== "member_removed" || Option.isNone(yield* membership.state)) return error;
        return new PoolSessionEndedError({ reason, detail: notShared() });
      });

      // ── Status and notices ─────────────────────────────────────────

      let over = false;
      let shownStatus = "";
      const poolStatus = () => {
        if (over) return "";
        const waiting = turn?.active === true ? turn.waiting : null;
        return [
          ...(connected ? [] : [`${peer} is offline. Waiting for it.`]),
          ...(waiting === null
            ? []
            : [
                `Waiting for ${agentName} on ${peer}, ${waiting.running} of ${waiting.limit} in use`,
              ]),
        ].join(" · ");
      };
      const withPoolStatus = (
        session: OrchestrationV2ProviderSession,
      ): OrchestrationV2ProviderSession => {
        shownStatus = poolStatus();
        const others = (session.extensionStatuses ?? []).filter(({ key }) => key !== POOL_STATUS);
        return {
          ...session,
          extensionStatuses:
            shownStatus === "" ? others : [...others, { key: POOL_STATUS, text: shownStatus }],
        };
      };
      const publishStatus = Effect.gen(function* () {
        if (providerSession === undefined || poolStatus() === shownStatus) return;
        providerSession = { ...withPoolStatus(providerSession), updatedAt: yield* DateTime.now };
        emit({ type: "provider_session.updated", driver, providerSession });
      });

      /** A row of the pool's own in the thread, under the running turn or the last one. */
      const notice = Effect.fnUntraced(function* (level: "warning" | "error", message: string) {
        if (turn === undefined) return;
        const { threadId, runId, rootNodeId: nodeId, providerThread } = turn.input;
        const now = yield* DateTime.now;
        const id = yield* random.uuidV4().pipe(Effect.orDie);
        emit({
          type: "turn_item.updated",
          driver,
          ...(turn.active ? {} : { sessionScoped: true }),
          turnItem: {
            type: "system_notice",
            id: TurnItemId.make(`turn-item:pool-notice:${id}`),
            threadId,
            runId,
            nodeId,
            providerThreadId: providerThread.id,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: turn.ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            level,
            message,
          },
        });
      });

      const onTaskState = Effect.fnUntraced(function* ({ waiting, ending }: TaskState) {
        // One that crossed a Stop on the way speaks of a turn that is over.
        if (turn?.active !== true) return;
        turn.waiting = waiting;
        if (turn.ending !== ending) {
          turn.ending = ending;
          yield* notice(
            "warning",
            ending
              ? `${peer} will stop sharing ${agentName} when this task finishes.`
              : `${peer} is still sharing ${agentName}.`,
          );
        }
        yield* publishStatus;
      });

      // ── Commands, conflicts and MCP servers ────────────────────────

      const project = yield* Deferred.make<ProjectSync.ProjectSide, PoolSessionEndedError>();
      const flush = Deferred.await(project).pipe(
        Effect.flatMap((side) => side.flush),
        Effect.ignore,
      );
      const stopTurn = Effect.suspend(() => {
        const running = turn;
        return running?.active === true && running.providerTurnId !== undefined
          ? interruptTurn({
              providerThread: running.input.providerThread,
              providerTurnId: running.providerTurnId,
            }).pipe(Effect.ignore)
          : Effect.void;
      });
      const isActive = (item: OrchestrationV2TurnItem) =>
        turn?.active === true && turn.input.runId === item.runId;
      const commands = yield* makePooledCommands({
        driver,
        providerSessionId,
        emit,
        isActive,
        turnActive: () => turn?.active === true && turn.stopping !== true,
        currentRun: () => turn?.input.runId,
        projectRoot: cwd,
        asksFirst: () =>
          policyNow.runtimeMode !== "full-access" || policyNow.interactionMode === "plan",
        stopTurn,
        execute: (request) =>
          runner
            .run({
              ...request,
              cwd: request.cwd as PoolRelativePath | null,
              threadId,
              projectRoot: cwd,
            })
            .pipe(
              // The agent looks at what a command did as soon as it hears that it ended.
              Stream.mapEffect((event) =>
                Effect.as(event.type === "exited" ? flush : Effect.void, event),
              ),
            ),
      }).pipe(
        Effect.provideService(IdAllocator.IdAllocatorV2, idAllocator),
        Effect.provideService(SecureRandom.SecureRandom, random),
      );

      // ── What the host says ─────────────────────────────────────────

      const onEvent = Effect.fnUntraced(function* (wire: Schema.Json) {
        const event = yield* decodeProviderEvent(fromHost(wire));
        switch (event.type) {
          case "provider_session.updated":
            providerSession = withPoolStatus({
              ...event.providerSession,
              capabilities: pooledCapabilities(event.providerSession.capabilities),
            });
            return emit({ ...event, providerSession });
          case "provider_turn.updated":
            if (turn !== undefined && event.providerTurn.runAttemptId === turn.input.attemptId) {
              turn.providerTurnId = event.providerTurn.id;
            }
            return emit(event);
          case "turn_item.updated":
            if (turn !== undefined && isActive(event.turnItem)) {
              turn.ordinal = Math.max(turn.ordinal, event.turnItem.ordinal);
            }
            return emit(commands.show(event));
          case "steer.updated":
            return (yield* conflicts.onSteer(event)) ? undefined : emit(event);
          case "turn.terminal": {
            emit(event);
            if (turn === undefined || event.runOrdinal !== turn.input.runOrdinal) return;
            turn.active = false;
            turn.completed = event.status === "completed";
            commands.turnEnded();
            yield* publishStatus;
            return yield* conflicts.turnEnded(turn.completed);
          }
          default:
            return emit(event);
        }
      });

      const offers = new Map<RunId, ProviderAdapterTurnInput>();
      const handlers = (session: PoolProjectSession): PoolConnection.PoolProjectHandlers => ({
        receive: (message) => {
          switch (message.type) {
            case "provider_event":
              return onEvent(message.event).pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("A pooled agent's event could not be read", error),
                ),
                Effect.mapError(
                  () =>
                    new PoolSessionEndedError({
                      reason: "failed",
                      detail: `${peer} sent something this version of T3 Code can't read.`,
                    }),
                ),
              );
            case "mcp":
              return Effect.sync(() =>
                message.closed === true
                  ? upstreams.close(message.server, message.client)
                  : upstreams.send(message.server, message.client, message.message),
              );
            case "attachment":
              return Effect.void;
            case "task_state":
              return onTaskState(message);
            default:
              return Deferred.await(project).pipe(
                Effect.flatMap((side) => side.receive(message)),
                Effect.catchTags({
                  ProjectSyncError: (error) =>
                    Effect.fail(
                      new PoolSessionEndedError({ reason: "failed", detail: error.message }),
                    ),
                }),
              );
          }
        },
        calls: {
          offerPrompt: Effect.fnUntraced(function* ({ runId }) {
            const offered = offers.get(runId);
            yield* (offered?.onPromptOffer ?? Effect.void).pipe(
              Effect.mapError((error) => {
                if (turn?.input === offered && turn !== undefined) turn.refusal = error;
                return refuse(error.message);
              }),
            );
          }),
          bareCommandSent: Effect.fnUntraced(function* ({ runId }) {
            yield* offers.get(runId)?.bareCommand?.onSend ?? Effect.void;
          }),
          latestProviderTurnOrdinal: Effect.fnUntraced(function* (of) {
            const read = turn?.input.readLatestProviderTurnOrdinal;
            return read === undefined ? 0 : yield* read(of);
          }),
          requestContinuation: Effect.fnUntraced(function* ({
            continuationId,
            providerThreadId,
            detail,
            notification,
            delivery,
            messageId,
            mustClaim,
          }) {
            const settle = (outcome: CallPayload<"settleContinuation">["outcome"]) =>
              session.call.settleContinuation({ continuationId, outcome }).pipe(Effect.ignore);
            yield* continuations.offer({
              threadId,
              providerThreadId,
              driver,
              detail,
              ...(notification === undefined ? {} : { notification }),
              ...(delivery === undefined ? {} : { delivery }),
              ...(messageId === undefined ? {} : { messageId }),
              dispatchIfCurrent: (dispatch) =>
                session.call.claimContinuation({ continuationId }).pipe(
                  Effect.orElseSucceed(() => !mustClaim),
                  Effect.flatMap((claimed) =>
                    claimed
                      ? dispatch.pipe(
                          Effect.onExit((exit) =>
                            settle(exit._tag === "Success" ? "dispatched" : "failed"),
                          ),
                          Effect.asSome,
                        )
                      : Effect.succeedNone,
                  ),
                ),
              clearIfCurrent: () => settle("cleared"),
              onRunEndedWithoutStarting: () => settle("ended_without_starting"),
            });
          }),
          findApprovalRequest: Effect.fnUntraced(function* ({ message }) {
            return (yield* mcpSessions.findApprovalRequest(threadId, message)) ?? null;
          }),
          answerApprovalRequests: ({ message, approved }) =>
            mcpSessions.answerApprovalRequests(threadId, message, approved),
          runCommand: ({ command, cwd: folder, id }) =>
            commands.run({ command, cwd: folder, ...(id === undefined ? {} : { id }) }),
        },
      });

      const session = yield* connection.openSession({
        host: hostedOn.environmentId,
        threadId,
        instanceId: hostedOn.instanceId,
        projectRoot: cwd,
        handlers,
      });
      const sendAttachments = yield* makeAttachmentSender(session, attachmentsDir);
      yield* Effect.addFinalizer(() => Effect.sync(() => (closing = true)));

      const call = <A>(
        answer: Effect.Effect<A, PoolCallError | PoolSessionEndedError>,
        wrap: (cause: PoolCallError | PoolSessionEndedError) => ProviderAdapterError,
      ): Effect.Effect<A, ProviderAdapterError> =>
        answer.pipe(
          Effect.map(fromHost),
          Effect.catchTags({
            PoolSessionEndedError: (error) =>
              Effect.flatMap(explain(error), (explained) => Effect.fail(wrap(explained))),
            PoolCallError: (error) =>
              error.providerError === undefined
                ? Effect.fail(wrap(error))
                : decodeProviderError(fromHost(error.providerError), error).pipe(
                    Effect.orElseSucceed(() => wrap(error)),
                    Effect.flatMap(Effect.fail),
                  ),
          }),
        );

      const conflicts = yield* makePooledConflicts({
        driver,
        emit,
        turn: () => turn,
        steer: Effect.fnUntraced(function* (messageId: MessageId, text: string) {
          if (turn?.providerTurnId === undefined) return false;
          return yield* session.call
            .steerTurn(
              toHost({
                runId: turn.input.runId,
                providerThread: turn.input.providerThread,
                providerTurnId: turn.providerTurnId,
                message: {
                  messageId,
                  text,
                  attachments: [],
                  createdBy: "agent" as const,
                  creationSource: "server" as const,
                },
              }),
            )
            .pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            );
        }),
        // A turn the user stopped, or that failed, isn't started again behind their back.
        continueWith: (text) =>
          Effect.suspend(() =>
            turn?.completed === true
              ? continuations.offer({
                  threadId,
                  providerThreadId: turn.input.providerThread.id,
                  driver,
                  detail: text,
                  delivery: "message_text",
                })
              : Effect.void,
          ),
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

      const credential = yield* mcpSessions.read(threadId);
      const shared = yield* membership.mcpServers.pipe(Effect.orElseSucceed(() => []));
      const relayed = yield* withCommandsOnFirstUse(
        credential === undefined
          ? undefined
          : {
              ...credential,
              tools: {
                servers: shared.map(({ name, transport }) => ({ name, transport })),
                disabledSkills: [],
                fingerprint: "",
              },
            },
        { agent: driver, cwd, environment },
      );
      const upstreams = yield* makePoolMcpUpstreams({
        servers:
          credential === undefined
            ? []
            : [
                {
                  name: "t3-code",
                  transport: {
                    type: "http",
                    url: credential.endpoint,
                    headers: [
                      {
                        name: "Authorization",
                        value: credential.authorizationHeader,
                        sensitive: true,
                      },
                    ],
                  },
                },
                ...(relayed?.tools?.servers ?? []).filter(({ name }) => name !== "t3-code"),
              ],
        reply: (server, client, message) =>
          session.send({ type: "mcp", server, client, message }).pipe(Effect.ignore),
      });

      const side = yield* sync
        .attachProject({ session, projectId, projectRoot: cwd })
        .pipe(
          Effect.tapError(() =>
            Deferred.fail(project, new PoolSessionEndedError({ reason: "failed" })),
          ),
        );
      yield* conflicts.follow(side.conflicts).pipe(Effect.forkScoped);
      yield* Deferred.succeed(project, side);

      // ── The session ────────────────────────────────────────────────

      const opened = yield* session.call
        .openSession(
          toHost({
            providerSessionId,
            modelSelection: input.modelSelection,
            policy,
            project: {
              os: platform,
              shell: environment.SHELL?.trim() || readUserLoginShell() || "/bin/sh",
            },
            mcpServers: upstreams.names,
            mcpCapabilities: [...(credential?.capabilities ?? [])],
            promptSuggestions:
              input.initialTurnAllowsPromptSuggestions === true &&
              (yield* input.promptSuggestions ?? Effect.succeed(false)),
            resumeFromSession: input.resumeFromSession,
            initialNativeThreadId: input.initialNativeThreadId,
          }),
        )
        .pipe(Effect.map(fromHost));
      providerSession = {
        ...opened.providerSession,
        cwd,
        capabilities: pooledCapabilities(opened.providerSession.capabilities),
      };

      /** Names the files the agent doesn't get, each once per thread. */
      const reportLeftOut = Effect.fnUntraced(function* (side: ProjectSync.ProjectSide) {
        const reported = reportedLeftOut.get(threadId) ?? new Set<string>();
        const lines = (yield* side.leftOut).flatMap(({ path, reason }) => {
          const label = LEFT_OUT_LABELS[reason];
          if (label === undefined || reported.has(path)) return [];
          reported.add(path);
          return [`${path}: ${label}`];
        });
        if (lines.length === 0) return;
        reportedLeftOut.set(threadId, reported);
        const more = lines.length - LEFT_OUT_LINES;
        yield* notice(
          "warning",
          [
            "Not sent to the agent:",
            ...lines.slice(0, LEFT_OUT_LINES),
            ...(more > 0 ? [`and ${more} more`] : []),
          ].join("\n"),
        );
      });

      /** Ends the events, which makes the orchestrator end the run and close the session. */
      const lose = Effect.fnUntraced(function* (error: PoolSessionEndedError) {
        if (closing) return;
        over = true;
        if (turn?.active === true || providerSession === undefined) {
          yield* publishStatus;
          return void Queue.failCauseUnsafe(
            events,
            Cause.fail(
              new ProviderAdapterEventStreamError({ driver, providerSessionId, cause: error }),
            ),
          );
        }
        // With no run to fail, only a row of its own tells the user why the agent stopped.
        if (error.reason === "failed") yield* notice("error", error.message);
        emit({
          type: "provider_session.updated",
          driver,
          providerSession: {
            ...providerSession,
            status: "stopped",
            extensionStatuses: [],
            updatedAt: yield* DateTime.now,
          },
        });
        Queue.endUnsafe(events);
      });
      yield* session.ended.pipe(Effect.flatMap(explain), Effect.flatMap(lose), Effect.forkScoped);
      yield* session.connected.pipe(
        Stream.changes,
        Stream.runForEach((now) =>
          Effect.suspend(() => {
            connected = now;
            return publishStatus;
          }),
        ),
        Effect.forkScoped,
      );

      const startTurn = (kind: StartKind) =>
        Effect.fnUntraced(function* (start: ProviderAdapterTurnInput) {
          const { providerThread, runId } = start;
          const failed = (cause: { readonly message: string }) =>
            new ProviderAdapterTurnStartError({
              driver,
              threadId,
              providerThreadId: providerThread.id,
              runId,
              cause,
            });
          policyNow = yield* runPolicy(start.runtimePolicy).pipe(Effect.mapError(failed));
          yield* call(sendAttachments(start.message.attachments), failed);
          const started: Turn = {
            input: start,
            active: true,
            stopping: false,
            completed: false,
            providerTurnId: undefined,
            ordinal: 0,
            refusal: undefined,
            waiting: null,
            ending: false,
          };
          turn = started;
          offers.set(runId, start);
          yield* side.beforeTurn.pipe(
            Effect.catchTags({
              PoolSessionEndedError: (error) => Effect.flatMap(explain(error), Effect.fail),
            }),
            Effect.mapError(failed),
            Effect.andThen(reportLeftOut(side)),
            Effect.andThen(
              call(
                session.call.startTurn(
                  toHost({
                    kind,
                    agentFeedback: start.agentFeedback,
                    appThread: start.appThread,
                    runId,
                    runOrdinal: start.runOrdinal,
                    nativeThreadHasTurns: start.nativeThreadHasTurns,
                    providerTurnOrdinal: start.providerTurnOrdinal,
                    restartContinuationOfRunId: start.restartContinuationOfRunId,
                    attemptId: start.attemptId,
                    rootNodeId: start.rootNodeId,
                    providerThread,
                    message: start.message,
                    inlineContextLength: start.inlineContextLength,
                    awaitsPromptOffer: start.onPromptOffer !== undefined,
                    bareCommand: start.bareCommand?.text,
                    modelSelection: start.modelSelection,
                    policy: policyNow,
                    appContext: start.appContext,
                  }),
                ),
                failed,
              ),
            ),
            Effect.mapError((error) => started.refusal ?? error),
            // Stop, while it waits for a place, interrupts the call, which tells the host.
            Effect.onError(() =>
              Effect.suspend(() => {
                started.active = false;
                return publishStatus;
              }),
            ),
            Effect.ensuring(Effect.sync(() => offers.delete(runId))),
          );
        });

      const interruptTurn: ProviderAdapterSessionRuntime["interruptTurn"] = Effect.fnUntraced(
        function* (interrupt) {
          const stopping = turn;
          const wasActive = stopping?.active === true;
          if (wasActive && stopping !== undefined) {
            stopping.stopping = true;
            commands.stopTurn(stopping.input.runId);
          }
          const stopped = connected
            ? yield* call(
                session.call.interruptTurn(toHost(interrupt)),
                (cause) =>
                  new ProviderAdapterInterruptError({
                    driver,
                    providerThreadId: interrupt.providerThread.id,
                    providerTurnId: interrupt.providerTurnId,
                    cause,
                  }),
              ).pipe(Effect.timeoutOption(STOP_TIMEOUT))
            : Option.none();
          if (Option.isSome(stopped) || stopping === undefined || !wasActive) return;
          // The host can't be asked. Ending the session stops the agent as soon as it can hear it.
          stopping.active = false;
          emit({
            type: "turn.terminal",
            driver,
            providerThreadId: interrupt.providerThread.id,
            providerTurnId: interrupt.providerTurnId,
            runOrdinal: stopping.input.runOrdinal,
            status: "interrupted",
            failure: null,
            threadDisposition: "reusable",
          });
          yield* lose(new PoolSessionEndedError({ reason: "ended" }));
        },
      );

      type Snapshot = Effect.Success<ReturnType<PoolProjectSession["call"]["readThreadSnapshot"]>>;
      const snapshot = ({ reasoningMessageIds, ...read }: Snapshot) => ({
        ...read,
        ...(reasoningMessageIds === undefined ? {} : { reasoningMessageIds }),
      });
      const probe = (asked: CallPayload<"hasPendingBackgroundWork">) =>
        Effect.suspend(() =>
          connected
            ? session.call.hasPendingBackgroundWork(toHost(asked)).pipe(
                Effect.timeout(PROBE_TIMEOUT),
                Effect.orElseSucceed(() => false),
              )
            : // It may well: the session waits for the host to come back.
              Effect.succeed(true),
        );

      const runtime: ProviderAdapterSessionRuntime = {
        instanceId,
        driver,
        providerSessionId,
        providerSession,
        events: Stream.fromQueue(events),
        retirementError,
        ...(opened.canResumeAfterRestart === undefined
          ? {}
          : { canResumeAfterRestart: opened.canResumeAfterRestart }),
        // Commands run here and end with the session, as the agent's own background work does.
        backgroundTasksEndWithProcess: true,
        ...(opened.closeSessionOnStop === undefined ? {} : { closeSessionOnStop: true }),
        ...(opened.compactionRequiresUnpinnedHead === undefined
          ? {}
          : { compactionRequiresUnpinnedHead: opened.compactionRequiresUnpinnedHead }),
        ...(opened.prefersMessageReferences === undefined
          ? {}
          : { prefersMessageReferences: opened.prefersMessageReferences }),
        ...(opened.reportsSteerAcceptance === undefined
          ? {}
          : { reportsSteerAcceptance: opened.reportsSteerAcceptance }),
        hasPendingBackgroundWork: probe({}),
        hasPendingBackgroundWorkForThread: (providerThread, probeOptions) =>
          probe({ providerThread, includeSubagents: probeOptions?.includeSubagents }),
        hasRunningDetachedCommand: Effect.sync(commands.isRunning),
        ensureThread: Effect.fnUntraced(function* (ensure) {
          const wrap = (cause: PoolCallError | PoolSessionEndedError) =>
            new ProviderAdapterEnsureThreadError({ driver, threadId, cause });
          const allowed = yield* runPolicy(ensure.runtimePolicy).pipe(Effect.mapError(wrap));
          return yield* call(
            session.call.ensureThread(
              toHost({
                title: ensure.title,
                modelSelection: ensure.modelSelection,
                policy: allowed,
                existingProviderThread: ensure.existingProviderThread,
                forceNewNativeThread: ensure.forceNewNativeThread,
              }),
            ),
            wrap,
          );
        }),
        resumeThread: Effect.fnUntraced(function* (resume) {
          const wrap = (cause: PoolCallError | PoolSessionEndedError) =>
            new ProviderAdapterResumeThreadError({
              driver,
              providerSessionId,
              providerThreadId: resume.providerThread.id,
              cause,
            });
          const allowed =
            resume.runtimePolicy === undefined
              ? undefined
              : yield* runPolicy(resume.runtimePolicy).pipe(Effect.mapError(wrap));
          return yield* call(
            session.call.resumeThread(
              toHost({
                providerThread: resume.providerThread,
                modelSelection: resume.modelSelection,
                policy: allowed,
                restartContinuationRunId: resume.restartContinuationRunId,
              }),
            ),
            wrap,
          );
        }),
        startTurn: startTurn("start"),
        ...(opened.supportsResumeTurn
          ? { resumeTurn: (resume) => startTurn("resume")(resumeTurnInput(resume)) }
          : {}),
        ...(opened.supportsCompaction ? { compactThread: startTurn("compact") } : {}),
        steerTurn: Effect.fnUntraced(function* (steer) {
          const { runId, providerThread, providerTurnId, message } = steer;
          const wrap = (cause: PoolCallError | PoolSessionEndedError) =>
            new ProviderAdapterSteerRunError({
              driver,
              providerThreadId: providerThread.id,
              providerTurnId,
              cause,
            });
          yield* call(sendAttachments(message.attachments), wrap);
          yield* call(
            session.call.steerTurn(
              toHost({
                runId,
                providerThread,
                providerTurnId,
                message,
                modelSelection: steer.modelSelection,
                appContext: steer.appContext,
                requeuedIfUnread: steer.requeuedIfUnread,
              }),
            ),
            wrap,
          );
        }),
        interruptTurn,
        respondToRuntimeRequest: (response) =>
          response.decision !== undefined && commands.answer(response.requestId, response.decision)
            ? Effect.void
            : call(
                session.call.respondToRuntimeRequest(response),
                (cause) =>
                  new ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: response.requestId,
                    cause,
                  }),
              ),
        readThreadSnapshot: ({ providerThread }) =>
          call(
            session.call.readThreadSnapshot(toHost({ providerThread })),
            (cause) =>
              new ProviderAdapterReadThreadSnapshotError({
                driver,
                providerThreadId: providerThread.id,
                cause,
              }),
          ).pipe(Effect.map(snapshot)),
        rollbackThread: (rollback) =>
          call(
            session.call.rollbackThread(toHost(rollback)),
            (cause) =>
              new ProviderAdapterRollbackThreadError({
                driver,
                providerThreadId: rollback.providerThread.id,
                checkpointId: rollback.target.checkpointId,
                cause,
              }),
          ).pipe(Effect.map(snapshot)),
        forkThread: ({ sourceProviderThread }) =>
          Effect.fail(
            new ProviderAdapterForkThreadError({
              driver,
              providerThreadId: sourceProviderThread.id,
              cause: refuse("Forking isn't supported for agents on other machines."),
            }),
          ),
      };
      return runtime;
    });

    return ProviderAdapter.of({
      instanceId,
      driver,
      getCapabilities: Effect.fn("PooledProviderAdapter.getCapabilities")(function* () {
        const peer = yield* membership.peerAgent(hostedOn);
        // An agent that is signed out isn't announced. No session opens with these: trying to is
        // what tells the user why.
        return pooledCapabilities(
          Option.isSome(peer) ? peer.value.agent.capabilities : AcpProviderCapabilities,
        );
      }),
      planSelectionTransition: Effect.fn("PooledProviderAdapter.planSelectionTransition")(() =>
        Effect.succeed(turnScopedSelectionTransition()),
      ),
      openSession: Effect.fn("PooledProviderAdapter.openSession")((input) =>
        openSession(input).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
      ),
    });
  });

  return PooledProviderAdapter.of({ make: makeAdapter });
});

export const layer = Layer.effect(PooledProviderAdapter, make);

/** While in a pool, has the other machines drop their copies of archived and deleted threads. */
export const layerCopyCleanup = Layer.effectDiscard(
  Effect.gen(function* () {
    const connection = yield* PoolConnection.PoolConnection;
    const membership = yield* PoolMembership.PoolMembership;
    const events = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const discardFrom = Effect.fnUntraced(function* (
      eventType: "thread.archived" | "thread.deleted",
    ) {
      const afterSequence = yield* events.latestSequence();
      yield* events
        .stream({ eventType, afterSequence })
        .pipe(Stream.runForEach(({ event }) => connection.discardCopies(event.threadId)));
    });
    const logged = Effect.catch((error: { readonly message: string }) =>
      Effect.logWarning("Some agent pool copies stay until their machine links up again", {
        cause: error,
      }),
    );
    /** For what happened while the host was offline. A thread that was reopened keeps its copy. */
    const answerHosts = connection.heldCopies.pipe(
      Stream.runForEach(({ host, threadIds }) =>
        Effect.forEach(
          threadIds,
          (threadId) =>
            projections.findThread(threadId).pipe(
              Effect.flatMap((thread) =>
                thread !== null && thread.archivedAt === null && thread.deletedAt === null
                  ? Effect.void
                  : connection.discardUnusedCopy({ host, threadId }),
              ),
              logged,
            ),
          { discard: true },
        ),
      ),
    );
    const discarding = Effect.all(
      [
        discardFrom("thread.archived").pipe(logged),
        discardFrom("thread.deleted").pipe(logged),
        answerHosts,
      ],
      { concurrency: "unbounded", discard: true },
    );
    yield* forkParked(
      membership.stateChanges.pipe(
        Stream.map(Option.isSome),
        Stream.changes,
        Stream.switchMap((joined) => (joined ? Stream.fromEffect(discarding) : Stream.empty)),
        Stream.runDrain,
      ),
    );
  }),
);
