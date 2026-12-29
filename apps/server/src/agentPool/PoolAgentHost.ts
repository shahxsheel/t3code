import {
  type PoolMachineAgent,
  PoolRelativePath,
  type PoolSharedModel,
  type PoolStatus,
} from "@t3tools/contracts/agentPool";
import {
  PoolCallError,
  type PoolRunPolicy,
  type PoolSessionEndReason,
  type PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL } from "@t3tools/contracts/settings";
import { isRuntimeModeAbove } from "@t3tools/contracts/providerPolicy";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  type ProviderAdapterError,
  type ProviderAdapterEvent,
  type ProviderAdapterRuntimePolicy,
  type ProviderAdapterSessionRuntime,
  ProviderAdapterTurnStartError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerConfig } from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSandbox from "./AgentSandbox.ts";
import * as CopyFileTools from "./CopyFileTools.ts";
import type { PoolAgentEnv } from "./PoolAgents.ts";
import { makeAttachmentStore } from "./poolAttachments.ts";
import * as PoolConnection from "./PoolConnection.ts";
import {
  type PoolHostHandlers,
  type PoolHostSession,
  PoolSessionEndedError,
  type PoolSessionEnder,
  type PoolSessionRequest,
} from "./PoolConnection.ts";
import * as PoolLogins from "./PoolLogins.ts";
import * as PoolMembership from "./PoolMembership.ts";
import * as PoolTasks from "./PoolTasks.ts";
import { makePoolPaths, type PoolPaths } from "./poolPaths.ts";
import { makePoolToolServer } from "./PoolToolServer.ts";
import { makeFileTools, makeRunTools, projectInstructions } from "./projectTools.ts";
import * as ProjectSync from "./ProjectSync.ts";
import { encodeProviderError, encodeProviderEvent } from "./providerWire.ts";

/**
 * Starts each agent from this machine's own instance settings, sandboxed, without a shell or the
 * user's personal instructions, hooks, plugins or MCP servers. Never through the instance local
 * threads use.
 */
export class PoolAgentHost extends Context.Service<
  PoolAgentHost,
  {
    /**
     * Refuses an agent or model that isn't shared, and any mode above this machine's own limit.
     * Everything sent has the copy's folder replaced by `projectRoot`, and everything received the
     * reverse, so a path from this machine never leaves it. No other service maps paths.
     */
    readonly open: (
      request: PoolSessionRequest,
      session: PoolHostSession & PoolSessionEnder,
    ) => Effect.Effect<PoolHostHandlers, PoolSessionEndedError, Scope.Scope>;
    /** Announces the shared agents and hosts sessions while the machine is in a pool. */
    readonly run: Effect.Effect<never, never, Scope.Scope>;
  }
>()("t3/agentPool/PoolAgentHost") {}

type Shareable = PoolStatus["shareableAgents"][number];
type Calls = PoolHostHandlers["calls"];
type TurnMessage = Parameters<Calls["startTurn"]>[0]["message"];

const ended = (reason: PoolSessionEndReason, detail: string) =>
  new PoolSessionEndedError({ reason, detail });

/** The copy's folder differs per thread, and agents file their saved sessions under it. */
const withoutForks = (
  capabilities: OrchestrationV2ProviderCapabilities,
): OrchestrationV2ProviderCapabilities => ({
  ...capabilities,
  threads: {
    ...capabilities.threads,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
  },
});

/** An item still being written shows a path only once all of it is there. */
const withoutPartialPaths = (event: ProviderAdapterEvent, paths: PoolPaths) => {
  if (event.type === "message.updated" && event.message.streaming) {
    const text = paths.withoutPartialPath(event.message.text);
    return { ...event, message: { ...event.message, text } };
  }
  if (event.type !== "turn_item.updated" || !("streaming" in event.turnItem)) return event;
  const { turnItem } = event;
  if (!turnItem.streaming) return event;
  return {
    ...event,
    turnItem:
      turnItem.type === "proposed_plan"
        ? { ...turnItem, markdown: paths.withoutPartialPath(turnItem.markdown) }
        : { ...turnItem, text: paths.withoutPartialPath(turnItem.text) },
  };
};

/** Why a session ended, as the project's machine may read it. */
const hidingEnd = ({ reason, detail }: PoolSessionEndedError, paths: PoolPaths) =>
  new PoolSessionEndedError({
    reason,
    ...(detail === undefined ? {} : { detail: paths.toProject(detail) }),
  });

/** An error or a defect of a call, as the project's machine may read it. */
const hidingFailures = (calls: PoolHostHandlers["calls"], paths: () => PoolPaths) =>
  Object.fromEntries(
    Object.entries(calls).map(([name, call]) => [
      name,
      (...args: ReadonlyArray<never>) =>
        (call as (...args: ReadonlyArray<never>) => Effect.Effect<unknown, PoolCallError>)(
          ...args,
        ).pipe(
          Effect.mapError(
            ({ detail, providerError }) =>
              new PoolCallError({
                detail: paths().toProject(detail).slice(0, 2_000),
                ...(providerError === undefined
                  ? {}
                  : { providerError: paths().toProject(providerError) }),
              }),
          ),
          Effect.catchDefect((defect) =>
            Effect.logError("A pooled agent's call failed", defect).pipe(
              Effect.andThen(Effect.die(paths().toProject(String(defect)))),
            ),
          ),
        ),
    ]),
  ) as PoolHostHandlers["calls"];

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const store = makeAttachmentStore(config.stateDir);
  const connection = yield* PoolConnection.PoolConnection;
  const membership = yield* PoolMembership.PoolMembership;
  const logins = yield* PoolLogins.PoolLogins;
  const tasks = yield* PoolTasks.PoolTasks;
  const sandbox = yield* AgentSandbox.AgentSandbox;
  const sync = yield* ProjectSync.ProjectSync;
  const files = yield* CopyFileTools.CopyFileTools;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const { managedPolicy } = settings;
  const random = yield* SecureRandom.SecureRandom;
  const agentContext =
    yield* Effect.context<Exclude<PoolAgentEnv, McpProviderSessions.McpProviderSessions>>();
  // The sandbox takes an agent's own program, not the script that Linux starts one through.
  const unwrapped = Effect.provideService(AgentScope, {
    ...(yield* AgentScope),
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
  });
  const maxRuntimeMode = managedPolicy?.limits?.maxRuntimeMode;

  const self = membership.state.pipe(
    Effect.map((state) => PoolMembership.activeMember(Option.getOrNull(state), membership.self)),
  );
  const sharesModel = Effect.fnUntraced(function* (shared: PoolSharedModel) {
    return ((yield* self)?.sharedModels ?? []).some(
      ({ instanceId, model }) => instanceId === shared.instanceId && model === shared.model,
    );
  });
  const signedOut = (name: string, label: string) =>
    `${name} is not signed in for the pool on ${label}, or its sign-in expired. Sign in to it there, in the agent pool's settings.`;

  const installationOf = (
    { driver, instance }: PoolLogins.ResolvedPoolInstance,
    program: string,
  ): AgentSandbox.AgentInstallation => ({ driver, instanceId: instance.instanceId, program });

  const catalogs = new Map<
    ProviderInstanceId,
    {
      program: string;
      version: string | null;
      checkedAt: number;
      /** Unset while the machine's own provider had a list, so none was asked for. */
      models: ReadonlyArray<ServerProviderModel> | undefined;
    }
  >();
  const modelsFor = (instanceId: ProviderInstanceId, own: ReadonlyArray<ServerProviderModel>) =>
    own.length > 0 ? own : (catalogs.get(instanceId)?.models ?? own);
  /** What this machine offers on one of its agents now. */
  const offeredModels = (instanceId: ProviderInstanceId) =>
    instances.getInstance(instanceId).pipe(
      Effect.flatMap((local) => local?.snapshot.getSnapshot ?? Effect.undefined),
      Effect.map((provider) => modelsFor(instanceId, provider?.models ?? [])),
    );

  // ── Sessions ─────────────────────────────────────────────────────

  /** The copy holds one agent at a time. A newer session for the thread ends the one before it. */
  const hosted = new Map<
    string,
    { readonly end: Effect.Effect<void>; readonly closed: Deferred.Deferred<void> }
  >();
  const replaceEarlier = Effect.fnUntraced(function* (session: PoolHostSession & PoolSessionEnder) {
    const key = `${session.peer}/${session.threadId}`;
    const entry = {
      end: session.end(new PoolSessionEndedError({ reason: "ended" })),
      closed: yield* Deferred.make<void>(),
    };
    const earlier = hosted.get(key);
    hosted.set(key, entry);
    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        if (hosted.get(key) === entry) hosted.delete(key);
        return Deferred.succeed(entry.closed, undefined);
      }),
    );
    if (earlier === undefined) return;
    yield* earlier.end;
    yield* Deferred.await(earlier.closed);
  });

  const open: PoolAgentHost["Service"]["open"] = Effect.fn("PoolAgentHost.open")(
    function* (request, peerSession) {
      const { instanceId, threadId, projectRoot } = request;
      const folders = sandbox.privateFolders;
      let paths = makePoolPaths({ projectRoot, folders });
      const session = {
        ...peerSession,
        end: (error: PoolSessionEndedError) => peerSession.end(hidingEnd(error, paths)),
      };
      const scope = yield* Effect.scope;
      const member = yield* self;
      const resolved = yield* logins.resolve(instanceId);
      if (
        member === undefined ||
        Option.isNone(resolved) ||
        !member.sharedModels.some((shared) => shared.instanceId === instanceId)
      ) {
        return yield* ended("not_shared", "This agent is no longer shared with the pool.");
      }
      const { agent, instance } = resolved.value;
      yield* replaceEarlier(session);

      const loginEnded = ended("signed_out", signedOut(agent.name, member.label));
      yield* logins
        .use(resolved.value, session.end(loginEnded))
        .pipe(Effect.mapError(({ detail }) => ended("signed_out", detail)));
      if (yield* logins.isExpired(instanceId)) return yield* loginEnded;
      const executable = yield* logins.executable(resolved.value);
      if (Option.isNone(executable)) {
        return yield* ended("failed", `${agent.name} is not installed on ${member.label}.`);
      }

      const failed = (error: { readonly message: string }) => ended("failed", error.message);
      const copy = yield* sync.attachCopy(session).pipe(Effect.mapError(failed));
      paths = makePoolPaths({ projectRoot, copyRoot: copy.root, folders });
      const delivered = (sync: typeof copy.flush) =>
        sync.pipe(
          Effect.catchTags({
            ProjectSyncError: (error) =>
              session.end(failed(error)).pipe(Effect.andThen(Effect.fail(failed(error)))),
          }),
        );
      const flush = delivered(copy.flush);
      const runTools = yield* makeRunTools({
        copyRoot: copy.root,
        // What the agent wrote has to be there before a command looks for it.
        run: (command) =>
          Stream.unwrap(Effect.as(flush, session.call.runCommand(paths.toProject(command)))),
      }).pipe(
        Effect.map((tools) =>
          tools.map((tool) => ({
            ...tool,
            call: (given: unknown, callId?: string) =>
              tool.call(given, callId).pipe(Effect.map(paths.toCopy)),
          })),
        ),
      );
      const setup = yield* membership.setup.pipe(Effect.orElseSucceed(() => []));
      const attachments = yield* store.open().pipe(Effect.mapError(failed));
      const fileTools = agent.readsFiles
        ? []
        : yield* makeFileTools(copy.root, setup, attachments.dir).pipe(
            Effect.provideService(CopyFileTools.CopyFileTools, files),
          );
      const writable = new Set([copy.root]);
      const server = yield* makePoolToolServer({
        tools: [...runTools, ...fileTools, ...(agent.tools?.(writable) ?? [])],
        forward: (name, client, message) =>
          session.send({
            type: "mcp",
            server: name,
            client,
            message: paths.toProject(message),
          }),
        close: (name, client) =>
          session.send({ type: "mcp", server: name, client, message: null, closed: true }),
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.mapError((error) => ended("failed", error.message)),
      );
      const confined = yield* sandbox
        .confine({
          installation: installationOf(resolved.value, executable.value),
          copyRoot: copy.root,
          loopbackPort: server.port,
          attachmentsDir: attachments.dir,
        })
        .pipe(
          Effect.mapError((error) =>
            error.reason === "sign_in_needed"
              ? loginEnded
              : ended("sandbox_unavailable", error.message),
          ),
        );

      // ── Continuations ──────────────────────────────────────────────

      const continuations = new Map<
        string,
        {
          readonly request: ProviderContinuationRequest;
          readonly dispatched: Deferred.Deferred<void, "failed">;
        }
      >();
      const onContinuation = Effect.fnUntraced(function* (
        continuation: ProviderContinuationRequest,
      ) {
        const continuationId = yield* random.uuidV4().pipe(Effect.orDie);
        const { providerThreadId, detail, notification, delivery, messageId } = continuation;
        continuations.set(continuationId, {
          request: continuation,
          dispatched: yield* Deferred.make<void, "failed">(),
        });
        yield* session.call
          .requestContinuation(
            paths.toProject({
              continuationId,
              threadId,
              providerThreadId,
              detail,
              ...(notification === undefined ? {} : { notification }),
              ...(delivery === undefined ? {} : { delivery }),
              ...(messageId === undefined ? {} : { messageId }),
              mustClaim: continuation.dispatchIfCurrent !== undefined,
            }),
          )
          .pipe(Effect.ignore);
      });
      const claimContinuation: Calls["claimContinuation"] = Effect.fnUntraced(function* ({
        continuationId,
      }) {
        const held = continuations.get(continuationId);
        if (held === undefined) return false;
        if (held.request.dispatchIfCurrent === undefined) return true;
        const claimed = yield* Deferred.make<boolean>();
        yield* held.request
          .dispatchIfCurrent(
            Deferred.succeed(claimed, true).pipe(Effect.andThen(Deferred.await(held.dispatched))),
          )
          .pipe(
            Effect.ignore,
            Effect.andThen(Deferred.succeed(claimed, false)),
            Effect.forkIn(scope),
          );
        return yield* Deferred.await(claimed);
      });
      const settleContinuation: Calls["settleContinuation"] = Effect.fnUntraced(function* ({
        continuationId,
        outcome,
      }) {
        const held = continuations.get(continuationId);
        if (held === undefined) return;
        if (outcome === "dispatched") {
          yield* Deferred.succeed(held.dispatched, undefined);
          return;
        }
        continuations.delete(continuationId);
        yield* Deferred.fail(held.dispatched, "failed");
        if (outcome === "cleared") yield* held.request.clearIfCurrent?.() ?? Effect.void;
        if (outcome === "ended_without_starting") {
          yield* held.request.onRunEndedWithoutStarting?.() ?? Effect.void;
        }
      });

      // ── Events ─────────────────────────────────────────────────────

      const sendEvent = Effect.fnUntraced(function* (event: ProviderAdapterEvent) {
        // Answers come back under the questions as the other machine read them.
        if (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request") {
          paths.keep(event.turnItem.questions);
        }
        const encoded = yield* encodeProviderEvent(withoutPartialPaths(event, paths));
        yield* session.send({ type: "provider_event", event: paths.toProject(encoded) });
      });
      const onEvent = Effect.fnUntraced(function* (event: ProviderAdapterEvent) {
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "command_execution" &&
          (event.turnItem.status === "completed" || event.turnItem.exitCode !== undefined)
        ) {
          const breach = new AgentSandbox.AgentSandboxBreachError({
            driver: resolved.value.driver,
            program: event.turnItem.input,
          });
          yield* Effect.logError(breach.message, breach);
          return yield* session.end(ended("sandbox_breached", breach.message));
        }
        if (event.type !== "turn.terminal") return yield* sendEvent(event);
        // The turn isn't over before its last edits are in the project. Only the full pass a turn
        // starts with also looks at ignored files.
        yield* delivered(copy.beforeTurn);
        if (event.status !== "failed" || !agent.isSignedOut(event.failure)) {
          yield* sendEvent(event);
        } else {
          yield* logins.reportExpired(instanceId);
          yield* sendEvent({
            ...event,
            failure: { ...event.failure, message: signedOut(agent.name, member.label) },
          });
        }
        if (running?.runOrdinal === event.runOrdinal)
          yield* running.task.finish(Effect.ignore(session.settled));
      });
      const pump = (runtime: ProviderAdapterSessionRuntime) =>
        runtime.events.pipe(
          Stream.runForEach(onEvent),
          Effect.matchCauseEffect({
            onSuccess: () => session.end(ended("ended", `${agent.name} stopped.`)),
            onFailure: (cause) =>
              Effect.logWarning("A pooled agent's events ended early", cause).pipe(
                Effect.andThen(session.end(ended("failed", `${agent.name} stopped unexpectedly.`))),
              ),
          }),
          Effect.forkIn(scope),
        );

      // ── Calls ──────────────────────────────────────────────────────

      let live: ProviderAdapterSessionRuntime | undefined;
      /** The latest turn's task. A session runs one turn at a time. */
      let running:
        | { readonly runOrdinal: number; readonly task: PoolTasks.PoolTaskHandle }
        | undefined;
      const current = Effect.suspend(() =>
        live === undefined
          ? Effect.fail(new PoolCallError({ detail: "The agent's session is not open." }))
          : Effect.succeed(live),
      );
      const callError = (error: ProviderAdapterError) =>
        new PoolCallError({
          detail: paths.toProject(makeProviderFailure({ cause: error }).message).slice(0, 2_000),
          providerError: paths.toProject(encodeProviderError(error)),
        });
      const answer = <A>(
        call: (runtime: ProviderAdapterSessionRuntime) => Effect.Effect<A, ProviderAdapterError>,
      ) =>
        current.pipe(
          Effect.flatMap((runtime) =>
            call(runtime).pipe(
              Effect.catch((error) =>
                agent.refusedSignIn?.(error) !== true
                  ? Effect.fail(callError(error))
                  : logins
                      .reportExpired(instanceId)
                      .pipe(
                        Effect.andThen(
                          Effect.fail(
                            new PoolCallError({ detail: signedOut(agent.name, member.label) }),
                          ),
                        ),
                      ),
              ),
            ),
          ),
          Effect.map(paths.toProject),
        );

      /** By the name the user knows, not the slug. */
      const modelName = (slug: string) =>
        offeredModels(instanceId).pipe(
          Effect.map((models) => models.find((model) => model.slug === slug)?.name ?? slug),
        );
      const noLongerShares = (slug: string) =>
        modelName(slug).pipe(
          Effect.map((model) => `${member.label} no longer shares ${model} with the pool.`),
        );
      const stopMessages = {
        not_shared: `${member.label} stopped sharing ${agent.name}, so this task stopped.`,
        stopped_by_host: `This task was stopped on ${member.label}.`,
      } satisfies Record<PoolTasks.PoolStopReason, string>;
      const using = yield* SubscriptionRef.make<string | undefined>(undefined);
      yield* Stream.zipLatest(membership.stateChanges, SubscriptionRef.changes(using)).pipe(
        Stream.runForEach(([, model]) =>
          Effect.gen(function* () {
            if (model === undefined || (yield* sharesModel({ instanceId, model }))) return;
            yield* session.end(ended("not_shared", stopMessages.not_shared));
          }),
        ),
        Effect.forkIn(scope),
      );
      const selection = Effect.fnUntraced(function* (requested: ModelSelection) {
        if (!(yield* sharesModel({ instanceId, model: requested.model }))) {
          return yield* new PoolCallError({ detail: yield* noLongerShares(requested.model) });
        }
        yield* SubscriptionRef.set(using, requested.model);
        return { ...requested, instanceId };
      });
      const runtimePolicy = Effect.fnUntraced(function* (policy: PoolRunPolicy) {
        if (isRuntimeModeAbove(policy.runtimeMode, maxRuntimeMode)) {
          return yield* new PoolCallError({
            detail: `${managedPolicy?.organization ?? member.label} doesn't allow this access mode on ${member.label}.`,
          });
        }
        return {
          runtimeMode: policy.runtimeMode,
          interactionMode: policy.interactionMode,
          cwd: copy.root,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
        } satisfies ProviderAdapterRuntimePolicy;
      });
      /** What a call names besides its own input: checked here, never taken from the caller. */
      const checked = Effect.fnUntraced(function* (input: {
        readonly modelSelection?: ModelSelection | undefined;
        readonly policy?: PoolRunPolicy | undefined;
      }) {
        return {
          ...(input.modelSelection === undefined
            ? {}
            : { modelSelection: yield* selection(input.modelSelection) }),
          ...(input.policy === undefined
            ? {}
            : { runtimePolicy: yield* runtimePolicy(input.policy) }),
        };
      });
      const withoutUndefined = <Input extends object>(input: Input) =>
        Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as {
          [Key in keyof Input]: Exclude<Input[Key], undefined>;
        };

      const mcpSessions = yield* Layer.build(McpProviderSessions.layer).pipe(
        Effect.map((built) => Context.get(built, McpProviderSessions.McpProviderSessions)),
        // T3's own tools ask on the project's machine. Only the agent's adapter shows it here.
        Effect.map((own) =>
          McpProviderSessions.McpProviderSessions.of({
            ...own,
            findApprovalRequest: Effect.fnUntraced(function* (thread, message) {
              return yield* session.call
                .findApprovalRequest({ threadId: thread, message: paths.toProject(message) })
                .pipe(
                  Effect.map((found) => (found === null ? undefined : withoutUndefined(found))),
                  Effect.orElseSucceed(() => undefined),
                );
            }),
            answerApprovalRequests: Effect.fnUntraced(function* (thread, message, approved) {
              yield* session.call
                .answerApprovalRequests({
                  threadId: thread,
                  message: paths.toProject(message),
                  approved,
                })
                .pipe(Effect.ignore);
            }),
          }),
        ),
      );

      const callFailed = (error: { readonly message: string }) =>
        new PoolCallError({ detail: error.message });
      const openSession: Calls["openSession"] = Effect.fnUntraced(function* (input) {
        if (live !== undefined) {
          return yield* new PoolCallError({ detail: "The agent's session is already open." });
        }
        const modelSelection = yield* selection(input.modelSelection);
        const policy = yield* runtimePolicy(input.policy);
        // An agent can read the project's instructions and skills as soon as it starts.
        yield* copy.ready.pipe(Effect.mapError(callFailed));
        const servers = server.serve(input.mcpServers);
        const t3 = servers.find(({ name }) => name === "t3-code");
        const others = servers.filter((other) => other !== t3);
        const authorization = (from: typeof server.project) =>
          from.transport.type === "http"
            ? {
                endpoint: from.transport.url,
                authorizationHeader: from.transport.headers[0]?.value ?? "",
              }
            : { endpoint: "", authorizationHeader: "" };
        yield* mcpSessions.set({
          environmentId: session.peer,
          threadId,
          providerSessionId: input.providerSessionId,
          providerInstanceId: instanceId,
          ...authorization(t3 ?? server.project),
          browserToolsAvailable: input.mcpCapabilities.includes("preview"),
          capabilities: new Set(input.mcpCapabilities),
          tools: {
            servers: [server.project, ...others],
            disabledSkills: [],
            fingerprint: input.mcpServers.join("\n"),
          },
        });
        const onUsageLimits = yield* logins.usageReporter(instanceId);
        const adapter = yield* agent
          .start({
            instance,
            executable: executable.value,
            confined,
            setup,
            copyRoot: copy.root,
            writable,
            endSession: (detail) => session.end(ended("failed", detail)),
            readCopyFile: (name) =>
              files.read(copy.root, { path: PoolRelativePath.make(name) }).pipe(
                Effect.map(({ text }) => text),
                Effect.option,
              ),
            models: offeredModels(instanceId),
            instructions: projectInstructions({
              ...input.project,
              readsFiles: agent.readsFiles,
              shared: Option.fromNullishOr(
                setup
                  .flatMap((entry) => (entry.kind === "instructions" ? [entry.text.trim()] : []))
                  .find((text) => text !== ""),
              ),
            }),
            onUsageLimits,
            onContinuation,
          })
          .pipe(
            unwrapped,
            Effect.provideService(ServerConfig, { ...config, attachmentsDir: attachments.dir }),
            Effect.provideContext(agentContext),
            Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions),
            Scope.provide(scope),
          );
        const { resumeFromSession, initialNativeThreadId } = paths.toCopy(input);
        const runtime = yield* adapter
          .openSession({
            threadId,
            providerSessionId: input.providerSessionId,
            modelSelection,
            runtimePolicy: policy,
            initialTurnAllowsPromptSuggestions: input.promptSuggestions,
            promptSuggestions: Effect.succeed(input.promptSuggestions),
            ...(resumeFromSession === undefined ? {} : { resumeFromSession }),
            ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
          })
          .pipe(
            Effect.catch((error) =>
              error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn === true
                ? logins
                    .reportExpired(instanceId)
                    .pipe(
                      Effect.andThen(
                        new PoolCallError({ detail: signedOut(agent.name, member.label) }),
                      ),
                    )
                : Effect.fail(callError(error)),
            ),
            unwrapped,
            Scope.provide(scope),
          );
        live = runtime;
        yield* pump(runtime);
        return paths.toProject({
          providerSession: {
            ...runtime.providerSession,
            capabilities: withoutForks(runtime.providerSession.capabilities),
          },
          supportsCompaction: runtime.compactThread !== undefined,
          supportsResumeTurn: runtime.resumeTurn !== undefined,
          canResumeAfterRestart: runtime.canResumeAfterRestart,
          backgroundTasksEndWithProcess: runtime.backgroundTasksEndWithProcess,
          closeSessionOnStop: runtime.closeSessionOnStop,
          compactionRequiresUnpinnedHead: runtime.compactionRequiresUnpinnedHead,
          prefersMessageReferences: runtime.prefersMessageReferences,
          reportsSteerAcceptance: runtime.reportsSteerAcceptance,
        });
      });

      const turnMessage = Effect.fnUntraced(function* ({
        attachments: incoming,
        ...message
      }: TurnMessage) {
        return {
          ...withoutUndefined(paths.toCopy(message)),
          attachments: yield* attachments.resolve(incoming),
        };
      });

      /** Returns once the turn has its place under the agent's limit. */
      const takePlace = Effect.fnUntraced(function* (model: string, runOrdinal: number) {
        // A new turn means the one before it is over, however it ended.
        yield* running?.task.release ?? Effect.void;
        const task = yield* tasks
          .admit({
            environmentId: session.peer,
            instanceId,
            model,
            stop: (reason) => session.end(ended(reason, stopMessages[reason])),
          })
          .pipe(
            Effect.catchTags({
              PoolTaskRefusedError: ({ reason }) =>
                (reason === "ending"
                  ? Effect.map(
                      modelName(model),
                      (name) => `${member.label} is about to stop sharing ${name} with the pool.`,
                    )
                  : noLongerShares(model)
                ).pipe(Effect.flatMap((detail) => new PoolCallError({ detail }))),
            }),
            Scope.provide(scope),
          );
        running = { runOrdinal, task };
        let told: Pick<PoolTasks.PoolTaskState, "waiting" | "ending"> = {
          waiting: null,
          ending: false,
        };
        const tell = ({ status, waiting, ending }: PoolTasks.PoolTaskState) => {
          if (
            status === "ended" ||
            (ending === told.ending &&
              waiting?.running === told.waiting?.running &&
              waiting?.limit === told.waiting?.limit)
          ) {
            return Effect.void;
          }
          told = { waiting, ending };
          return session
            .send(paths.toProject({ type: "task_state" as const, waiting, ending }))
            .pipe(Effect.ignore);
        };
        const placed = yield* task.states.pipe(
          Stream.tap(tell),
          Stream.takeUntil(({ status }) => status !== "waiting"),
          Stream.runLast,
          Effect.onInterrupt(() => task.release),
        );
        if (Option.getOrUndefined(placed)?.status !== "running") {
          return yield* new PoolCallError({ detail: stopMessages.stopped_by_host });
        }
        yield* task.states.pipe(Stream.runForEach(tell), Effect.forkIn(scope));
        return task;
      });

      const startTurn: Calls["startTurn"] = Effect.fnUntraced(function* (input) {
        const runtime = yield* current;
        const { message, ...rest } = input;
        const { kind, awaitsPromptOffer, bareCommand, policy, ...turn } = paths.toCopy(rest);
        const modelSelection = yield* selection(turn.modelSelection);
        const policyHere = yield* runtimePolicy(policy);
        const task = yield* takePlace(modelSelection.model, turn.runOrdinal);
        yield* Effect.gen(function* () {
          yield* copy.beforeTurn.pipe(Effect.mapError(callFailed));
          const { runId, providerThread } = turn;
          const run = {
            ...withoutUndefined(turn),
            threadId,
            modelSelection,
            runtimePolicy: policyHere,
            message: yield* turnMessage(message),
            ...(awaitsPromptOffer
              ? {
                  onPromptOffer: session.call.offerPrompt({ runId }).pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapterTurnStartError({
                          driver: runtime.driver,
                          threadId,
                          providerThreadId: providerThread.id,
                          runId,
                          cause,
                          refusedBeforePrompt: true,
                        }),
                    ),
                  ),
                }
              : {}),
            ...(bareCommand === undefined
              ? {}
              : {
                  bareCommand: {
                    text: bareCommand,
                    onSend: session.call.bareCommandSent({ runId }).pipe(Effect.ignore),
                  },
                }),
            readLatestProviderTurnOrdinal: (
              of: Parameters<typeof session.call.latestProviderTurnOrdinal>[0],
            ) => session.call.latestProviderTurnOrdinal(of).pipe(Effect.orElseSucceed(() => 0)),
          } as Parameters<ProviderAdapterSessionRuntime["startTurn"]>[0];
          const start =
            kind === "start"
              ? runtime.startTurn(run)
              : kind === "compact"
                ? runtime.compactThread?.(run)
                : runtime.resumeTurn?.({ ...run, messageId: run.message.messageId });
          if (start === undefined) {
            return yield* new PoolCallError({ detail: `${agent.name} doesn't support this.` });
          }
          yield* start.pipe(Effect.mapError(callError));
        }).pipe(Effect.onError(() => task.release));
      });

      const calls: Calls = {
        openSession,
        startTurn,
        claimContinuation,
        settleContinuation,
        ensureThread: Effect.fnUntraced(function* (input) {
          const { policy: _policy, modelSelection: _selection, ...thread } = paths.toCopy(input);
          const modelSelection = yield* selection(input.modelSelection);
          const policy = yield* runtimePolicy(input.policy);
          return yield* answer((runtime) =>
            runtime.ensureThread({
              ...withoutUndefined(thread),
              threadId,
              modelSelection,
              runtimePolicy: policy,
              providerSessionId: runtime.providerSessionId,
            }),
          );
        }),
        resumeThread: Effect.fnUntraced(function* (input) {
          const { policy: _policy, modelSelection: _selection, ...thread } = paths.toCopy(input);
          const allowed = yield* checked(input);
          return yield* answer((runtime) =>
            runtime.resumeThread({ ...withoutUndefined(thread), ...allowed, threadId }),
          );
        }),
        steerTurn: Effect.fnUntraced(function* (input) {
          const { modelSelection, message: original, ...rest } = input;
          const turn = paths.toCopy(rest);
          const message = yield* turnMessage(original);
          const allowed = yield* checked({ modelSelection });
          yield* answer((runtime) =>
            runtime.steerTurn({
              ...withoutUndefined(turn),
              ...allowed,
              threadId,
              message,
            } as Parameters<typeof runtime.steerTurn>[0]),
          );
        }),
        interruptTurn: (input) =>
          answer((runtime) => runtime.interruptTurn(withoutUndefined(paths.toCopy(input)))),
        respondToRuntimeRequest: (input) =>
          answer((runtime) =>
            runtime.respondToRuntimeRequest(withoutUndefined(paths.toCopy(input))),
          ),
        readThreadSnapshot: (input) =>
          answer((runtime) => runtime.readThreadSnapshot(paths.toCopy(input))),
        rollbackThread: (input) =>
          answer((runtime) =>
            runtime.rollbackThread(
              withoutUndefined(paths.toCopy(input)) as Parameters<typeof runtime.rollbackThread>[0],
            ),
          ),
        forkThread: () =>
          Effect.fail(new PoolCallError({ detail: "Forking isn't supported for pooled agents." })),
        hasPendingBackgroundWork: ({ providerThread, includeSubagents }) =>
          answer((runtime) =>
            providerThread === undefined
              ? (runtime.hasPendingBackgroundWork ?? Effect.succeed(false))
              : (runtime.hasPendingBackgroundWorkForThread?.(
                  paths.toCopy(providerThread),
                  includeSubagents === undefined ? undefined : { includeSubagents },
                ) ?? Effect.succeed(false)),
          ),
      };
      const handlers: PoolHostHandlers = {
        calls: hidingFailures(calls, () => paths),
        receive: (message) => {
          if (message.type === "attachment")
            return attachments.receive(message).pipe(Effect.mapError(failed));
          if (message.type !== "mcp") {
            return copy
              .receive(message)
              .pipe(Effect.catchTags({ ProjectSyncError: (error) => Effect.fail(failed(error)) }));
          }
          return Effect.sync(() => {
            const heard: unknown = paths.toCopy(message.message);
            if (typeof heard === "object" && heard !== null && !Array.isArray(heard)) {
              server.deliver(
                message.server,
                heard as Parameters<typeof server.deliver>[1],
                message.client,
              );
            }
          });
        },
      };
      return {
        ...handlers,
        receive: (message: Parameters<typeof handlers.receive>[0]) =>
          handlers.receive(message).pipe(Effect.mapError((error) => hidingEnd(error, paths))),
      };
    },
    (effect, request) =>
      effect.pipe(
        // Opening can fail before there is a copy, so this hides the folders by themselves.
        Effect.mapError((error) =>
          hidingEnd(
            error,
            makePoolPaths({
              projectRoot: request.projectRoot,
              folders: sandbox.privateFolders,
            }),
          ),
        ),
      ),
  );

  // ── Announcing ───────────────────────────────────────────────────

  /** Passed sandbox checks by instance, program and version. A failed one is tried again. */
  const checks = new Map<string, AgentSandbox.AgentCheck>();
  let loginRevision = 0;

  const describe = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    version: string | null,
    ownModels: ReadonlyArray<ServerProviderModel>,
    refreshMs: number,
  ) {
    const revision = loginRevision;
    const resolved = yield* logins.resolve(instanceId);
    const blocked = (
      reason: NonNullable<Shareable["blockedBy"]>["reason"],
      message: string,
    ): Shareable => ({ instanceId, blockedBy: { reason, message } });
    if (Option.isNone(resolved)) {
      return blocked("agent_not_supported", "This agent can't be shared yet.");
    }
    const executable = yield* logins.executable(resolved.value);
    // Its own provider settings already say that it isn't installed.
    if (Option.isNone(executable)) return undefined;
    const key = [instanceId, executable.value, version].join("\n");
    let check = checks.get(key);
    if (check === undefined) {
      const checked = yield* sandbox
        .check(installationOf(resolved.value, executable.value))
        .pipe(Effect.result);
      if (checked._tag === "Failure") {
        const { reason, message } = checked.failure;
        return blocked(
          reason === "platform" || reason === "agent_not_supported" ? reason : "sandbox_setup",
          message,
        );
      }
      check = checked.success;
      if (revision !== loginRevision) return undefined;
      checks.set(key, check);
    }
    if (!check.signedIn || (yield* logins.isExpired(instanceId))) {
      return blocked(
        "signed_out",
        `Sign in to ${resolved.value.agent.name} for the pool to share it.`,
      );
    }
    if (resolved.value.agent.probe !== undefined) {
      const checkedAt = yield* Clock.currentTimeMillis;
      const cached = catalogs.get(instanceId);
      const discover = ownModels.length === 0;
      if (
        cached?.program !== executable.value ||
        cached.version !== version ||
        (discover && cached.models === undefined) ||
        // A little early, so the refresh that is due now isn't put off to the next one.
        (refreshMs > 0 && checkedAt - cached.checkedAt >= refreshMs * 0.9)
      ) {
        const found = yield* logins.probe(resolved.value, executable.value, discover);
        if (revision !== loginRevision) return undefined;
        catalogs.set(instanceId, {
          program: executable.value,
          version,
          checkedAt,
          models: discover ? (found ?? cached?.models ?? []) : cached?.models,
        });
      }
    }
    return {
      instanceId,
      blockedBy: null,
      models: modelsFor(instanceId, ownModels),
    } satisfies Shareable;
  });

  const refreshInterval = settings.getSettings.pipe(
    Effect.map(
      (current) => resolveServerBackgroundActivitySettings(current).providerHealthRefreshInterval,
    ),
    Effect.orElseSucceed(() => DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL),
  );

  /**
   * One of this machine's agents as the whole pool may know it. Undefined for one the pool can
   * never share.
   */
  const machineAgent = (
    { instanceId, driverKind }: { instanceId: ProviderInstanceId; driverKind: ProviderDriverKind },
    name: string | undefined,
    selected: ReadonlySet<string>,
    described: Shareable | undefined,
    ownModels: ReadonlyArray<ServerProviderModel>,
    announced: boolean,
  ): PoolMachineAgent | undefined => {
    const reason = described?.blockedBy?.reason;
    if (reason === "agent_not_supported" || reason === "platform") return undefined;
    // Not installed: it only matters to the pool if it was shared.
    if (described === undefined && selected.size === 0) return undefined;
    const state = announced ? "shared" : selected.size > 0 ? "unavailable" : "not_shared";
    return {
      instanceId,
      driver: driverKind,
      name: name?.trim() || driverKind,
      state,
      models: modelsFor(instanceId, ownModels).flatMap((model) =>
        selected.has(model.slug) ? [{ slug: model.slug, name: model.name }] : [],
      ),
    };
  };

  const announce = Effect.fn("PoolAgentHost.announce")(function* () {
    const revision = loginRevision;
    const refreshMs = Duration.toMillis(yield* refreshInterval);
    const member = yield* self;
    const sharedModels = member?.sharedModels ?? [];
    const machineAgents: Array<PoolMachineAgent> = [];
    const { pendingChange } = yield* membership.status;
    const shareable: Array<Shareable> = [];
    const shared: Array<PoolSharedAgent> = [];
    for (const local of yield* instances.listInstances) {
      const { instanceId, driverKind } = local;
      const provider = yield* local.snapshot.getSnapshot;
      if (!local.enabled || provider.hostedOn !== undefined) continue;
      const described = yield* describe(instanceId, provider.version, provider.models, refreshMs);
      const selected = new Set<string>(
        sharedModels.flatMap((held) => (held.instanceId === instanceId ? [held.model] : [])),
      );
      const models = described?.models?.filter(({ slug }) => selected.has(slug)) ?? [];
      const capabilities =
        described?.blockedBy !== null || models.length === 0
          ? Option.none()
          : yield* local.orchestrationAdapter.getCapabilities().pipe(Effect.option);
      const known = machineAgent(
        local,
        provider.displayName,
        selected,
        described,
        provider.models,
        Option.isSome(capabilities),
      );
      if (known !== undefined) machineAgents.push(known);
      if (described === undefined) continue;
      shareable.push(described);
      if (Option.isNone(capabilities)) continue;
      shared.push({
        instanceId,
        driver: driverKind,
        capabilities: withoutForks(capabilities.value),
        provider: {
          displayName: provider.displayName,
          iconUrl: provider.iconUrl,
          version: provider.version,
          // The pool's own sign-in decides, whatever the state of the user's.
          status: "ready",
          message: undefined,
          models,
          usageLimits: yield* logins.usageLimits(instanceId),
          subProviders: provider.subProviders,
          showInteractionModeToggle: provider.showInteractionModeToggle,
          reportsContextWindow: provider.reportsContextWindow,
          supportsConversationRollback: provider.supportsConversationRollback,
        },
        endingModels:
          pendingChange === null
            ? []
            : models.flatMap(({ slug }) =>
                PoolTasks.endsModel(pendingChange, { instanceId, model: slug }) ? [slug] : [],
              ),
      });
    }
    if (revision !== loginRevision) return [];
    // Turned off, this machine tells the pool nothing about its agents.
    return [
      member?.off
        ? { shareable, shared: [], machineAgents: [] }
        : { shareable, shared, machineAgents },
    ];
  });

  const instanceChanges = Stream.unwrap(
    Effect.map(instances.subscribeChanges, (subscription) =>
      Stream.concat(Stream.succeed(undefined), Stream.fromSubscription(subscription)),
    ),
  );
  const announceChanges = Stream.mergeAll<unknown, never, never>(
    [
      membership.stateChanges.pipe(
        Stream.map((state) => {
          const member = PoolMembership.activeMember(Option.getOrNull(state), membership.self);
          return JSON.stringify([member?.sharedModels, member?.off]);
        }),
        Stream.changes,
      ),
      membership.statusChanges.pipe(
        Stream.map(({ pendingChange }) => JSON.stringify(pendingChange)),
        Stream.changes,
      ),
      logins.usageChanges,
      logins.changes.pipe(
        Stream.tap(() =>
          Effect.sync(() => {
            loginRevision++;
            checks.clear();
            catalogs.clear();
          }),
        ),
      ),
      settings.streamChanges.pipe(
        Stream.map(
          (current) =>
            resolveServerBackgroundActivitySettings(current).providerHealthRefreshInterval,
        ),
        Stream.changesWith((left, right) => Duration.toMillis(left) === Duration.toMillis(right)),
        Stream.switchMap((interval) =>
          Duration.toMillis(interval) > 0 ? Stream.tick(interval) : Stream.succeed(undefined),
        ),
      ),
      instanceChanges.pipe(
        Stream.mapEffect(() => instances.listInstances),
        Stream.switchMap((list) =>
          Stream.mergeAll(
            list.map(({ snapshot }) => snapshot.streamChanges),
            { concurrency: "unbounded" },
          ),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Stream.debounce("200 millis"),
    Stream.mapEffect(() => announce()),
    Stream.flattenIterable,
    Stream.changesWith((left, right) => JSON.stringify(left) === JSON.stringify(right)),
    Stream.runForEach(({ shareable, shared, machineAgents }) =>
      Effect.andThen(
        membership.reportShareableAgents(shareable, machineAgents),
        connection.announceAgents(shared, machineAgents),
      ),
    ),
  );

  /** Copies of a machine's projects don't outlive its membership, or this machine's. */
  const discardLeftCopies = Stream.merge(
    membership.stateChanges.pipe(
      Stream.map((state) =>
        (Option.getOrNull(state)?.members ?? []).filter(({ removed }) => removed),
      ),
    ),
    membership.departures.pipe(Stream.map(({ members }) => members)),
  ).pipe(
    Stream.runForEach((gone) =>
      Effect.forEach(
        gone,
        ({ environmentId }) =>
          sync
            .discardCopiesOf(environmentId)
            .pipe(Effect.catch((error) => Effect.logWarning(error.message, error))),
        { discard: true },
      ),
    ),
  );

  const hosting = Effect.gen(function* () {
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        checks.clear();
        catalogs.clear();
      }).pipe(Effect.andThen(membership.reportShareableAgents([]))),
    );
    yield* announceChanges.pipe(Effect.forkScoped);
    return yield* connection.host({
      open,
      discardCopy: (copy) =>
        sync
          .discardCopy(copy)
          .pipe(Effect.catch((error) => Effect.logWarning(error.message, error))),
      heldCopies: (project) =>
        sync
          .heldCopies(project)
          .pipe(
            Effect.catch((error) => Effect.logWarning(error.message, error).pipe(Effect.as([]))),
          ),
    });
  }).pipe(Effect.scoped);

  return PoolAgentHost.of({
    open,
    run: Effect.gen(function* () {
      yield* store.sweep.pipe(Effect.catch(Effect.logWarning));
      yield* discardLeftCopies.pipe(Effect.forkScoped);
      yield* membership.stateChanges.pipe(
        Stream.map(Option.isSome),
        Stream.changes,
        Stream.switchMap((joined) => (joined ? Stream.fromEffect(hosting) : Stream.empty)),
        Stream.runDrain,
      );
      return yield* Effect.never;
    }),
  });
});

export const layer = Layer.effect(PoolAgentHost, make);

/** Hosts for as long as the server runs, once it has started. */
export const layerRunning = Layer.effectDiscard(
  Effect.flatMap(PoolAgentHost, (host) => forkParked(host.run)),
);
