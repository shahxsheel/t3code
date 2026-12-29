import * as NodeWS from "@effect/platform-node/NodeWS";
import type { PoolMachineAgent, PoolState } from "@t3tools/contracts/agentPool";
import {
  MAX_POOL_COPIES_PER_FRAME,
  MAX_POOL_FRAME_BYTES,
  POOL_CONNECT_JWT_TYP,
  POOL_CONNECT_ROUTE,
  POOL_PROTOCOL_VERSION,
  POOL_WELCOME_JWT_TYP,
  PoolFrameToHost,
  PoolFrameToProject,
  PoolHello,
  PoolHostRpcs,
  type PoolMessageToHost,
  type PoolMessageToProject,
  PoolProjectRpcs,
  PoolSessionEndReason,
  PoolSessionId,
  type PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Arr from "effect/Array";
import type * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as PeerNameLookup from "../peer/PeerNameLookup.ts";
import { probeTimeout } from "../peer/PeerLinks.ts";
import {
  allowsAgentPool,
  type ManagedPolicyRefusedError,
  refuseAgentPool,
} from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { forkParked } from "../serverActivation.ts";
import { type PoolOrigin, poolOrigins } from "./poolAddresses.ts";
import * as PoolMembership from "./PoolMembership.ts";
import { makePoolSession, type PoolLink } from "./poolSession.ts";

const PING_INTERVAL = Duration.seconds(15);
/** A machine that went to sleep or lost its network doesn't close its sockets. */
const SILENCE_LIMIT_MS = 45_000;
const HANDSHAKE_TIMEOUT = Duration.seconds(10);
/** How long starting an agent waits for a machine that has no socket yet. */
const OPEN_TIMEOUT = Duration.seconds(10);
const FIRST_RETRY_MS = 500;
const LAST_RETRY_MS = 60_000;

export class PoolHostUnreachableError extends Schema.TaggedError<PoolHostUnreachableError>()(
  "PoolHostUnreachableError",
  {
    environmentId: EnvironmentId,
    label: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.label ?? "The machine this agent runs on"} is offline.`;
  }
}

export class PoolVersionMismatchError extends Schema.TaggedError<PoolVersionMismatchError>()(
  "PoolVersionMismatchError",
  {
    ownVersion: Schema.Number,
    peerVersion: Schema.Number,
    label: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.ownVersion < this.peerVersion
      ? "Update T3 Code on this machine to use this agent."
      : `Update T3 Code on ${this.label ?? "the machine this agent runs on"}.`;
  }
}

export class PoolSessionEndedError extends Schema.TaggedError<PoolSessionEndedError>()(
  "PoolSessionEndedError",
  {
    reason: PoolSessionEndReason,
    /** The other machine's words for the user, such as the sandbox setup step. */
    detail: Schema.optionalKey(Schema.String),
    /** The failure code the stopped turn is stored with. */
    code: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    return this.detail ?? "The session with the machine this agent runs on ended.";
  }
}

type RpcType = "rpc_request" | "rpc_response";
export type PoolToHost = Exclude<PoolMessageToHost, { readonly type: RpcType }>;
export type PoolToProject = Exclude<PoolMessageToProject, { readonly type: RpcType }>;

/**
 * One thread's agent. It outlives a dropped socket for `POOL_RECONNECT_WINDOW_MS` with nothing
 * lost, repeated or reordered, and doesn't outlive either server process. Ending it stops both
 * sides at once and drops what isn't handled yet: wait for `settled` first when that matters.
 */
export interface PoolSession<Outgoing, Calls> {
  readonly sessionId: PoolSessionId;
  readonly threadId: ThreadId;
  readonly peer: EnvironmentId;
  /** Shares its order with `send`: files sent before a call are applied before it starts. */
  readonly call: Calls;
  /** Waits while too much is unacknowledged. */
  readonly send: (message: Outgoing) => Effect.Effect<void, PoolSessionEndedError>;
  /** Completes once the other side has handled everything sent so far. */
  readonly settled: Effect.Effect<void, PoolSessionEndedError>;
  readonly connected: Stream.Stream<boolean>;
  readonly ended: Effect.Effect<PoolSessionEndedError>;
}

/** Ends a session on both machines with a reason, dropping what isn't handled yet. */
export interface PoolSessionEnder {
  readonly end: (error: PoolSessionEndedError) => Effect.Effect<void>;
}

export type PoolProjectSession = PoolSession<
  PoolToHost,
  RpcClient.FromGroup<typeof PoolHostRpcs, PoolSessionEndedError>
>;
export type PoolHostSession = PoolSession<
  PoolToProject,
  RpcClient.FromGroup<typeof PoolProjectRpcs, PoolSessionEndedError>
>;

/**
 * `receive` gets one message at a time and holds back the ones after it, calls included, so it
 * must not wait for the other machine. `send` counts as waiting: with both sides full, neither
 * would handle anything again. Calls run beside each other once started.
 */
export interface PoolSessionHandlers<Incoming, Group extends RpcGroup.Any> {
  readonly calls: {
    readonly [Call in RpcGroup.Rpcs<Group> as Call["_tag"]]: Rpc.ToHandlerFn<Call, never>;
  };
  readonly receive: (message: Incoming) => Effect.Effect<void, PoolSessionEndedError>;
}
export type PoolProjectHandlers = PoolSessionHandlers<PoolToProject, typeof PoolProjectRpcs>;
export type PoolHostHandlers = PoolSessionHandlers<PoolToHost, typeof PoolHostRpcs>;

export interface PoolSessionRequest {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  /** The project's folder on its own machine. */
  readonly projectRoot: string;
}

interface HeldCopies {
  readonly host: EnvironmentId;
  readonly threadIds: ReadonlyArray<ThreadId>;
}

type PoolCaller = Effect.Success<
  ReturnType<PoolMembership.PoolMembership["Service"]["verifyProof"]>
>;

/** Keeps one socket to every member it can reach, which is also what makes a member online. */
export class PoolConnection extends Context.Service<
  PoolConnection,
  {
    /**
     * A. Closing the scope ends the session on both machines, dropping messages that aren't
     * handled yet.
     */
    readonly openSession: (
      input: PoolSessionRequest & {
        readonly host: EnvironmentId;
        readonly handlers: (session: PoolProjectSession) => PoolProjectHandlers;
      },
    ) => Effect.Effect<
      PoolProjectSession,
      | PoolHostUnreachableError
      | PoolVersionMismatchError
      | PoolSessionEndedError
      | PoolMembership.PoolNotJoinedError
      | ManagedPolicyRefusedError,
      Scope.Scope
    >;
    /** A. Reaches only linked hosts. The others name their copy in `heldCopies` later. */
    readonly discardCopies: (threadId: ThreadId) => Effect.Effect<void>;
    /** A. The threads a host holds copies for, each time the two link up. For one consumer. */
    readonly heldCopies: Stream.Stream<HeldCopies>;
    /** A. Leaves the copy alone while a session of this machine uses it. */
    readonly discardUnusedCopy: (input: {
      readonly host: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void>;

    /** B. Runs one caller's socket until it closes or the caller leaves the pool. */
    readonly serve: (input: {
      /** What `verifyProof` made of the caller's connect proof. */
      readonly caller: PoolCaller;
      readonly socket: Socket.Socket;
    }) => Effect.Effect<void>;
    /** B. Sessions are refused until this runs. Each one gets a scope that ends with it. */
    readonly host: (input: {
      readonly open: (
        request: PoolSessionRequest,
        session: PoolHostSession & PoolSessionEnder,
      ) => Effect.Effect<PoolHostHandlers, PoolSessionEndedError, Scope.Scope>;
      readonly discardCopy: (input: {
        readonly project: EnvironmentId;
        readonly threadId: ThreadId;
      }) => Effect.Effect<void>;
      readonly heldCopies: (project: EnvironmentId) => Effect.Effect<ReadonlyArray<ThreadId>>;
    }) => Effect.Effect<never, never, Scope.Scope>;
    /** B. Replaces what connected members, and those that connect later, see. */
    readonly announceAgents: (
      agents: ReadonlyArray<PoolSharedAgent>,
      machineAgents?: ReadonlyArray<PoolMachineAgent>,
    ) => Effect.Effect<void>;
  }
>()("t3/agentPool/PoolConnection") {}

type ProjectCore = Effect.Success<ReturnType<typeof makeProjectSession>>;
type HostCore = Effect.Success<ReturnType<typeof makeHostSession>>;

const ToHostJson = Schema.fromJsonString(Schema.toCodecJson(PoolFrameToHost));
const ToProjectJson = Schema.fromJsonString(Schema.toCodecJson(PoolFrameToProject));
const encodeToHost = Schema.encodeSync(ToHostJson);
const encodeToProject = Schema.encodeSync(ToProjectJson);
const encodeToHostExit = Schema.encodeUnknownExit(ToHostJson);
const encodeToProjectExit = Schema.encodeUnknownExit(ToProjectJson);
const decodeToHost = Schema.decodeEffect(ToHostJson);
const decodeToProject = Schema.decodeEffect(ToProjectJson);
const decodeHello = Schema.decodeEffect(Schema.fromJsonString(PoolHello));

/** One call's defect must not end the others. */
const ANSWERING = { disableTracing: true, disableFatalDefects: true };

const makeProjectSession = Effect.fn("PoolConnection.makeProjectSession")(function* (input: {
  readonly sessionId: PoolSessionId;
  readonly threadId: ThreadId;
  readonly host: EnvironmentId;
  readonly handlers: (session: PoolProjectSession) => PoolProjectHandlers;
  readonly onEnded: () => void;
}) {
  const { sessionId, onEnded } = input;
  return yield* makePoolSession<
    PoolToProject,
    PoolToHost,
    PoolProjectSession["call"],
    PoolProjectHandlers["calls"]
  >({
    sessionId,
    threadId: input.threadId,
    peer: input.host,
    encodeMessage: (seq, message) =>
      encodeToHostExit({ type: "session_message", sessionId, seq, message }),
    encodeAck: (receivedSeq) => encodeToHost({ type: "ack", sessionId, receivedSeq }),
    encodeClosed: (reason, message) => encodeToHost(closed(sessionId, reason, message)),
    client: RpcClient.make(PoolHostRpcs, { disableTracing: true }),
    answer: (calls) =>
      PoolProjectRpcs.toHandlers(calls).pipe(
        Effect.flatMap((context) =>
          RpcServer.make(PoolProjectRpcs, ANSWERING).pipe(Effect.provideContext(context)),
        ),
      ),
    start: (session) => Effect.sync(() => input.handlers(session)),
    onEnded,
  });
});

const makeHostSession = Effect.fn("PoolConnection.makeHostSession")(function* (input: {
  readonly sessionId: PoolSessionId;
  readonly request: PoolSessionRequest;
  readonly project: EnvironmentId;
  readonly open: Hosting["open"];
  readonly onEnded: () => void;
}) {
  const { sessionId, onEnded } = input;
  return yield* makePoolSession<
    PoolToHost,
    PoolToProject,
    PoolHostSession["call"],
    PoolHostHandlers["calls"]
  >({
    sessionId,
    threadId: input.request.threadId,
    peer: input.project,
    encodeMessage: (seq, message) =>
      encodeToProjectExit({ type: "session_message", sessionId, seq, message }),
    encodeAck: (receivedSeq) => encodeToProject({ type: "ack", sessionId, receivedSeq }),
    encodeClosed: (reason, message) => encodeToProject(closed(sessionId, reason, message)),
    client: RpcClient.make(PoolProjectRpcs, { disableTracing: true }),
    answer: (calls) =>
      PoolHostRpcs.toHandlers(calls).pipe(
        Effect.flatMap((context) =>
          RpcServer.make(PoolHostRpcs, ANSWERING).pipe(Effect.provideContext(context)),
        ),
      ),
    start: (session) => input.open(input.request, session),
    onEnded,
  });
});

const closed = (sessionId: PoolSessionId, reason: PoolSessionEndReason, message?: string) => ({
  type: "session_closed" as const,
  sessionId,
  reason,
  ...(message?.trim() ? { message: message.trim().slice(0, 2_000) } : {}),
});

const endedBy = (frame: { readonly reason: PoolSessionEndReason; readonly message?: string }) =>
  new PoolSessionEndedError({
    reason: frame.reason,
    ...(frame.message === undefined ? {} : { detail: frame.message }),
  });

type Hosting = Parameters<PoolConnection["Service"]["host"]>[0];

/** The other machine broke the protocol, or stopped answering. The next socket starts clean. */
class PoolLinkError extends Schema.TaggedError<PoolLinkError>()("PoolLinkError", {
  reason: Schema.Literals(["unexpected_frame", "silent", "too_large", "wrong_machine", "removed"]),
}) {
  override get message(): string {
    return `The connection to a pool member broke: ${this.reason}.`;
  }
}

/** The frames of one socket, both ways. The socket closes with the scope. */
const openLink = Effect.fn("PoolConnection.openLink")(function* (
  socket: Socket.Socket,
  ping: string,
) {
  const outgoing = yield* Queue.unbounded<string, Cause.Done>();
  const dropped = yield* Deferred.make<void>();
  const writer = yield* socket.writer;
  const { pull } = yield* socket.reader;
  let heardAt = yield* Clock.currentTimeMillis;
  let arrived: ReadonlyArray<string | Uint8Array> = [];
  let position = 0;

  const next = Effect.gen(function* () {
    if (position >= arrived.length) {
      arrived = yield* pull;
      position = 0;
      heardAt = yield* Clock.currentTimeMillis;
    }
    const frame = arrived[position++];
    if (typeof frame !== "string") return yield* new PoolLinkError({ reason: "unexpected_frame" });
    // The sending side enforces this too; the server's own socket limit is larger.
    if (Buffer.byteLength(frame) > MAX_POOL_FRAME_BYTES) {
      return yield* new PoolLinkError({ reason: "too_large" });
    }
    return frame;
  });

  const heartbeat = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(PING_INTERVAL);
      if ((yield* Clock.currentTimeMillis) - heardAt > SILENCE_LIMIT_MS) {
        return yield* new PoolLinkError({ reason: "silent" });
      }
      Queue.offerUnsafe(outgoing, ping);
    }
  });
  /** Completes once everything sent before `finish` is written. */
  const flush = Effect.gen(function* () {
    while (true) yield* writer.writeAll(yield* Queue.takeAll(outgoing));
  }).pipe(Effect.catchTags({ Done: () => Effect.void }));

  const link: PoolLink & { readonly finish: () => void } = {
    send: (frame) => void Queue.offerUnsafe(outgoing, frame),
    drop: () => void Deferred.doneUnsafe(dropped, Effect.void),
    finish: () => void Queue.endUnsafe(outgoing),
  };
  return {
    link,
    next,
    flush,
    /** Runs until the socket closes, `drop`, or `finish` with everything written. */
    run: (
      ...tasks: ReadonlyArray<
        Effect.Effect<void, Schema.SchemaError | Socket.SocketError | PoolLinkError>
      >
    ) => Effect.raceAllFirst([flush, heartbeat, Deferred.await(dropped), ...tasks]),
  };
});

/** Another member in one of its two roles. */
interface Peer<Core> {
  link: PoolLink | null;
  /** Whether `link` is. */
  encrypted: boolean;
  readonly sessions: Map<PoolSessionId, Core>;
}

const openSessions = (peer: Peer<ProjectCore> | Peer<HostCore>) =>
  [...peer.sessions].map(([sessionId, session]) => ({
    sessionId,
    receivedSeq: session.handledSeq(),
  }));

interface Host extends Peer<ProjectCore> {
  /** Session ids the host has never mentioned: it may not know them yet. */
  readonly unknown: Map<PoolSessionId, string>;
  readonly wake: Queue.Queue<void>;
  readonly progress: SubscriptionRef.SubscriptionRef<{
    readonly linked: boolean;
    /** Tries begun and ended, and the host's version when the last one met another version. */
    readonly started: number;
    readonly attempts: number;
    readonly peerVersion: number | null;
  }>;
}

/** Tests set it to meet another version. */
export const ProtocolVersion = Context.Reference<number>("t3/agentPool/ProtocolVersion", {
  defaultValue: () => POOL_PROTOCOL_VERSION,
});

const make = Effect.gen(function* () {
  const protocolVersion = yield* ProtocolVersion;
  const membership = yield* PoolMembership.PoolMembership;
  const { self } = membership;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const random = yield* SecureRandom.SecureRandom;
  const webSockets = yield* Socket.WebSocketConstructor;
  const scope = yield* Effect.scope;

  const hosts = new Map<EnvironmentId, Host>();
  const projects = new Map<EnvironmentId, Peer<HostCore>>();
  let hosting: Hosting | null = null;
  let shared: {
    readonly agents: ReadonlyArray<PoolSharedAgent>;
    readonly machineAgents: ReadonlyArray<PoolMachineAgent>;
  } | null = null;
  const heldCopies = yield* Queue.unbounded<HeldCopies>();

  const uuid = random.uuidV4().pipe(Effect.orDie);
  const memberNow = (environmentId: EnvironmentId) =>
    membership.state.pipe(
      Effect.map(Option.getOrNull),
      Effect.map((state) => PoolMembership.activeMember(state, environmentId)),
    );

  const labelOf = (environmentId: EnvironmentId) =>
    memberNow(environmentId).pipe(
      Effect.map((member) => (member === undefined ? {} : { label: member.label })),
    );

  const endAll = (
    peer: Peer<ProjectCore> | Peer<HostCore>,
    reason: PoolSessionEndReason,
    detail?: string,
  ) => {
    for (const session of peer.sessions.values()) {
      session.end(
        new PoolSessionEndedError({ reason, ...(detail === undefined ? {} : { detail }) }),
        true,
      );
    }
  };
  /** Replaying a frame that can't be read would only break the next socket too. */
  const failAll = (peer: Peer<ProjectCore> | Peer<HostCore>) =>
    Effect.sync(() => endAll(peer, "failed"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const peer of [...hosts.values(), ...projects.values()]) endAll(peer, "ended");
    }),
  );

  const hostOf = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const made: Host = {
      link: null,
      encrypted: false,
      sessions: new Map(),
      unknown: new Map(),
      wake: yield* Queue.sliding<void>(1),
      progress: yield* SubscriptionRef.make({
        linked: false,
        started: 0,
        attempts: 0,
        peerVersion: null as number | null,
      }),
    };
    const host = hosts.get(environmentId) ?? made;
    hosts.set(environmentId, host);
    return host;
  });
  const projectOf = (environmentId: EnvironmentId) => {
    const project: Peer<HostCore> = projects.get(environmentId) ?? {
      link: null,
      encrypted: false,
      sessions: new Map(),
    };
    projects.set(environmentId, project);
    return project;
  };

  // ── Shared by both ends of a socket ──────────────────────────────

  /** In parts, so no frame grows with the whole setup, and only what this socket didn't carry. */
  const stateFrames = () => {
    let sent: PoolState | null = null;
    return (state: PoolState) => {
      const before = new Set<unknown>(sent === null ? [] : [...sent.members, ...sent.setup]);
      sent = state;
      const members = state.members.filter((member) => !before.has(member));
      return [
        ...(members.length > 0 ? [{ poolId: state.poolId, members, setup: [] }] : []),
        ...state.setup
          .filter((entry) => !before.has(entry))
          .map((entry) => ({ poolId: state.poolId, members: [], setup: [entry] })),
      ].map((part) => ({ type: "pool_state" as const, state: part }));
    };
  };

  /** Tells the member what changes in the pool, until the last thing it is told is the end. */
  const shareState = (
    environmentId: EnvironmentId,
    link: Effect.Success<ReturnType<typeof openLink>>["link"],
    encode: (frame: { readonly type: "pool_state"; readonly state: PoolState }) => string,
  ) => {
    const framesOf = stateFrames();
    const changes = membership.stateChanges.pipe(
      Stream.map(Option.getOrNull),
      Stream.takeWhile((state) => PoolMembership.activeMember(state, environmentId) !== undefined),
      Stream.runForEach((state) =>
        Effect.sync(() => {
          for (const frame of state === null ? [] : framesOf(state)) link.send(encode(frame));
        }),
      ),
      Effect.andThen(Effect.never),
    );
    const removal = membership.awaitRemoved(environmentId).pipe(
      Effect.flatMap((lastWord) =>
        Effect.sync(() => {
          for (const peer of [hosts.get(environmentId), projects.get(environmentId)]) {
            if (peer !== undefined) endAll(peer, "member_removed");
          }
          if (lastWord !== null) link.send(encode({ type: "pool_state", state: lastWord }));
          link.finish();
        }),
      ),
      Effect.andThen(Effect.never),
    );
    return [changes, removal] as const;
  };

  /** A member is online while this machine reaches it. Its own socket to here may be another kind. */
  const reportLinks = (
    environmentId: EnvironmentId,
    lists?: {
      readonly agents: ReadonlyArray<PoolSharedAgent>;
      readonly machineAgents: ReadonlyArray<PoolMachineAgent>;
    },
  ) =>
    Effect.suspend(() => {
      const open = [hosts.get(environmentId), projects.get(environmentId)].filter(
        (peer) => peer !== undefined && peer.link !== null,
      );
      return membership.reportPeer({
        environmentId,
        online: open.includes(hosts.get(environmentId)),
        encrypted: open.every((peer) => peer?.encrypted),
        ...(lists === undefined
          ? {}
          : { agents: lists.agents, machineAgents: lists.machineAgents }),
      });
    });

  const merge = (sender: EnvironmentId, state: PoolState) =>
    membership
      .mergeState({ sender, state })
      .pipe(Effect.catch((error) => Effect.logWarning(error.message, error)));

  const detachAll = Effect.fnUntraced(function* (
    peer: Peer<ProjectCore> | Peer<HostCore>,
    link: PoolLink,
  ) {
    if (peer.link === link) peer.link = null;
    yield* Effect.forEach([...peer.sessions.values()], (session) => session.detach(link), {
      discard: true,
    });
  });

  const unexpected = Effect.fail(new PoolLinkError({ reason: "unexpected_frame" }));

  // ── The project's side: dialing hosts ────────────────────────────

  const onFrameFromHost = (
    host: Host,
    environmentId: EnvironmentId,
    frame: PoolFrameToProject,
    bytes: number,
  ) => {
    switch (frame.type) {
      case "welcome":
      case "refused":
        return unexpected;
      case "ping":
        return Effect.void;
      case "pool_state":
        return merge(environmentId, frame.state);
      case "shared_agents":
        return reportLinks(environmentId, frame);
      case "held_copies":
        return Queue.offer(heldCopies, { host: environmentId, threadIds: frame.threadIds });
      case "session_closed":
      case "session_message":
      case "ack": {
        host.unknown.delete(frame.sessionId);
        const session = host.sessions.get(frame.sessionId);
        if (frame.type === "ack") session?.acknowledge(frame.receivedSeq);
        else if (frame.type === "session_closed") session?.endAfterInbox(endedBy(frame));
        else session?.receive(frame.seq, bytes, frame.message);
        return Effect.void;
      }
    }
  };

  const attachToHost = Effect.fnUntraced(function* (
    host: Host,
    link: PoolLink,
    listed: ReadonlyArray<{ readonly sessionId: PoolSessionId; readonly receivedSeq: number }>,
  ) {
    host.link = link;
    const received = new Map(listed.map((held) => [held.sessionId, held.receivedSeq]));
    for (const { sessionId } of listed) {
      if (!host.sessions.has(sessionId)) link.send(encodeToHost(closed(sessionId, "ended")));
    }
    // A copy: a session that opens meanwhile attaches itself.
    for (const [sessionId, session] of Array.from(host.sessions)) {
      const receivedSeq = received.get(sessionId);
      const opening = host.unknown.get(sessionId);
      if (receivedSeq !== undefined) host.unknown.delete(sessionId);
      else if (opening !== undefined) link.send(opening);
      else {
        session.end(new PoolSessionEndedError({ reason: "disconnected" }), false);
        continue;
      }
      yield* session.attach(link, receivedSeq ?? 0);
    }
  });

  /** Whether the two were linked. Not when the host runs another version or holds one as removed. */
  const dial = Effect.fn("PoolConnection.dial")(function* (
    host: Host,
    environmentId: EnvironmentId,
    { origin, encrypted }: PoolOrigin,
  ) {
    const jti = yield* uuid;
    const proof = yield* membership.signProof({
      typ: POOL_CONNECT_JWT_TYP,
      audience: environmentId,
      jti,
    });
    const socket = yield* Socket.makeWebSocket(
      `${origin.replace(/^http/, "ws")}${POOL_CONNECT_ROUTE}`,
      { headers: { authorization: `T3-Pool ${proof}` }, openTimeout: probeTimeout(origin) },
    ).pipe(Effect.provideService(Socket.WebSocketConstructor, webSockets));
    const { link, next, run } = yield* Effect.raceFirst(
      openLink(socket, encodeToHost({ type: "ping" })),
      membership
        .awaitRemoved(environmentId)
        .pipe(Effect.andThen(Effect.fail(new PoolLinkError({ reason: "removed" })))),
    );
    const hello = encodeToHost({
      type: "hello",
      protocolVersion,
      encrypted,
      sessions: openSessions(host),
    });
    link.send(hello);
    const answered = yield* run(membership.awaitRemoved(environmentId).pipe(Effect.asVoid)).pipe(
      Effect.andThen(Effect.fail(new PoolLinkError({ reason: "removed" }))),
      Effect.raceFirst(next.pipe(Effect.flatMap(decodeToProject))),
      Effect.timeout(HANDSHAKE_TIMEOUT),
    );
    if (answered.type === "refused") {
      // It restarted on another version, so what ran there is gone and nothing can resume.
      const mismatch = new PoolVersionMismatchError({
        ownVersion: protocolVersion,
        peerVersion: answered.protocolVersion,
        ...(yield* labelOf(environmentId)),
      });
      endAll(host, "failed", mismatch.message);
      yield* SubscriptionRef.update(host.progress, (held) => ({
        ...held,
        peerVersion: answered.protocolVersion,
      }));
      return false;
    }
    if (answered.type !== "welcome") return yield* unexpected;
    const answerer = yield* membership.verifyProof({
      typ: POOL_WELCOME_JWT_TYP,
      token: answered.proof,
      answers: jti,
    });
    if (answerer.member.environmentId !== environmentId) {
      return yield* new PoolLinkError({ reason: "wrong_machine" });
    }
    if (!answered.linked) {
      const removal = yield* next.pipe(
        Effect.flatMap(decodeToProject),
        Effect.timeout(HANDSHAKE_TIMEOUT),
      );
      // Out of date when this machine joined again meanwhile; then another member has to tell it.
      if (removal.type === "pool_state") yield* merge(environmentId, removal.state);
      return false;
    }

    const readFrame = next.pipe(
      Effect.flatMap((text) =>
        decodeToProject(text).pipe(
          Effect.tapError(() => failAll(host)),
          Effect.flatMap((frame) => onFrameFromHost(host, environmentId, frame, text.length)),
        ),
      ),
    );
    const setLinked = (linked: boolean) =>
      SubscriptionRef.update(host.progress, (held) => ({ ...held, linked, peerVersion: null }));
    yield* Effect.gen(function* () {
      host.encrypted = encrypted;
      yield* attachToHost(host, link, answered.sessions);
      yield* reportLinks(environmentId);
      yield* setLinked(true);
      yield* run(
        ...shareState(environmentId, link, encodeToHost),
        Effect.forever(readFrame),
        membership.refreshSelf.pipe(Effect.andThen(Effect.never)),
      );
    }).pipe(
      Effect.catch((cause) => Effect.logDebug("A pool connection ended", { origin, cause })),
      Effect.ensuring(
        detachAll(host, link).pipe(
          Effect.andThen(setLinked(false)),
          Effect.andThen(reportLinks(environmentId)),
        ),
      ),
    );
    return true;
  }, Effect.scoped);

  const keepLinked = Effect.fn("PoolConnection.keepLinked")(function* (
    environmentId: EnvironmentId,
  ) {
    const host = yield* hostOf(environmentId);
    let retryMs = FIRST_RETRY_MS;
    while (true) {
      const member = yield* memberNow(environmentId);
      if (member === undefined) return;
      yield* Queue.clear(host.wake);
      yield* SubscriptionRef.update(host.progress, (held) => ({
        ...held,
        started: held.started + 1,
        peerVersion: null,
      }));
      for (const address of (yield* poolOrigins(member.urls)).origins) {
        const linked = yield* dial(host, environmentId, address).pipe(
          Effect.catch((cause) =>
            Effect.logDebug("Could not reach a pool member", {
              origin: address.origin,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (linked === undefined) continue;
        if (linked) retryMs = FIRST_RETRY_MS;
        break;
      }
      yield* SubscriptionRef.update(host.progress, (held) => ({
        ...held,
        attempts: held.attempts + 1,
      }));
      const wait = yield* Random.nextBetween(retryMs / 2, retryMs);
      retryMs = Math.min(retryMs * 2, LAST_RETRY_MS);
      yield* Effect.raceAllFirst([
        Effect.sleep(wait),
        Queue.take(host.wake),
        membership.awaitRemoved(environmentId),
      ]);
    }
  });

  const wake = (environmentId: EnvironmentId) => {
    const host = hosts.get(environmentId);
    if (host !== undefined && host.link === null) Queue.offerUnsafe(host.wake, undefined);
  };

  // ── The host's side: answering projects ──────────────────────────

  /** Once a machine is linked and this one hosts, whichever comes last. */
  const listCopies = Effect.fnUntraced(function* (environmentId: EnvironmentId, link: PoolLink) {
    const threadIds = yield* hosting?.heldCopies(environmentId) ?? Effect.succeed([]);
    for (const part of Arr.chunksOf(threadIds, MAX_POOL_COPIES_PER_FRAME)) {
      link.send(encodeToProject({ type: "held_copies", threadIds: part }));
    }
  });

  const onFrameFromProject = (
    project: Peer<HostCore>,
    link: PoolLink,
    environmentId: EnvironmentId,
    frame: PoolFrameToHost,
    bytes: number,
  ): Effect.Effect<void, PoolLinkError> => {
    switch (frame.type) {
      case "hello":
        return unexpected;
      case "ping":
        return Effect.void;
      case "pool_state":
        return merge(environmentId, frame.state);
      case "discard_copy":
        return (
          hosting?.discardCopy({ project: environmentId, threadId: frame.threadId }) ?? Effect.void
        ).pipe(Effect.forkIn(scope), Effect.asVoid);
      case "session_open": {
        const { sessionId, threadId, instanceId, projectRoot } = frame;
        if (project.sessions.has(sessionId)) return Effect.void;
        return Effect.flatMap(membership.state, (state) => {
          const off = PoolMembership.offReason(Option.getOrNull(state), self, environmentId);
          if (hosting === null || off !== undefined) {
            return Effect.sync(() =>
              link.send(encodeToProject(closed(sessionId, "not_shared", off))),
            );
          }
          return makeHostSession({
            sessionId,
            project: environmentId,
            request: { threadId, instanceId, projectRoot },
            open: hosting.open,
            onEnded: () => project.sessions.delete(sessionId),
          }).pipe(
            Scope.provide(scope),
            Effect.flatMap((session) => {
              if (session.isOver()) return Effect.void;
              project.sessions.set(sessionId, session);
              return session.attach(link, 0);
            }),
          );
        });
      }
      case "session_closed":
      case "session_message":
      case "ack":
        return Effect.sync(() => {
          const session = project.sessions.get(frame.sessionId);
          if (frame.type === "ack") session?.acknowledge(frame.receivedSeq);
          else if (frame.type === "session_closed") session?.end(endedBy(frame), false);
          else session?.receive(frame.seq, bytes, frame.message);
        });
    }
  };

  const serve: PoolConnection["Service"]["serve"] = Effect.fn("PoolConnection.serve")(
    function* ({ caller, socket }) {
      const { environmentId } = caller.member;
      const { link, next, flush, run } = yield* openLink(socket, encodeToProject({ type: "ping" }));
      const hello = yield* next.pipe(
        Effect.flatMap(decodeHello),
        Effect.timeout(HANDSHAKE_TIMEOUT),
      );
      if (hello.protocolVersion !== protocolVersion) {
        // Frees the places its sessions held.
        const stale = projects.get(environmentId);
        if (stale !== undefined) endAll(stale, "ended");
        link.send(encodeToProject({ type: "refused", protocolVersion }));
        link.finish();
        return yield* flush;
      }
      const proof = yield* membership.signProof({
        typ: POOL_WELCOME_JWT_TYP,
        poolId: caller.poolId,
        audience: environmentId,
        jti: caller.jti,
      });
      const welcome = { type: "welcome" as const, protocolVersion, proof };
      if (caller.farewell !== undefined) {
        link.send(encodeToProject({ ...welcome, linked: false, sessions: [] }));
        link.send(encodeToProject({ type: "pool_state", state: caller.farewell }));
        link.finish();
        return yield* flush;
      }

      const project = projectOf(environmentId);
      project.link?.drop();
      project.link = link;
      project.encrypted = hello.encrypted;
      const listed = new Map(hello.sessions.map((held) => [held.sessionId, held.receivedSeq]));
      for (const [sessionId, session] of project.sessions) {
        if (listed.has(sessionId)) continue;
        session.end(new PoolSessionEndedError({ reason: "ended" }), false);
      }
      link.send(encodeToProject({ ...welcome, linked: true, sessions: openSessions(project) }));
      if (shared !== null) link.send(encodeToProject({ type: "shared_agents", ...shared }));
      // It is awake and on a network, so it may answer now too.
      wake(environmentId);
      const readFrame = next.pipe(
        Effect.flatMap((text) =>
          decodeToHost(text).pipe(
            Effect.tapError(() => failAll(project)),
            Effect.flatMap((frame) =>
              onFrameFromProject(project, link, environmentId, frame, text.length),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* reportLinks(environmentId);
        for (const [sessionId, session] of Array.from(project.sessions)) {
          yield* session.attach(link, listed.get(sessionId) ?? 0);
        }
        yield* listCopies(environmentId, link).pipe(Effect.forkScoped);
        yield* run(...shareState(environmentId, link, encodeToProject), Effect.forever(readFrame));
      }).pipe(
        Effect.ensuring(detachAll(project, link).pipe(Effect.andThen(reportLinks(environmentId)))),
      );
    },
    Effect.scoped,
    Effect.catch((cause) => Effect.logDebug("A pool connection ended", { cause })),
  );

  // ── Sessions ─────────────────────────────────────────────────────

  const linkTo = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const host = yield* hostOf(environmentId);
    // A try already under way says nothing about now: the network may only just be back.
    const { started } = yield* SubscriptionRef.get(host.progress);
    wake(environmentId);
    const outcome = yield* SubscriptionRef.changes(host.progress).pipe(
      Stream.filter((progress) => progress.linked || progress.attempts > started),
      Stream.runHead,
      Effect.timeoutOption(OPEN_TIMEOUT),
      Effect.map(Option.flatten),
      Effect.map(Option.getOrNull),
    );
    if (outcome?.linked) return host;
    const named = yield* labelOf(environmentId);
    if (outcome?.peerVersion != null) {
      return yield* new PoolVersionMismatchError({
        ownVersion: protocolVersion,
        peerVersion: outcome.peerVersion,
        ...named,
      });
    }
    return yield* new PoolHostUnreachableError({ environmentId, ...named });
  });

  const openSession: PoolConnection["Service"]["openSession"] = Effect.fn(
    "PoolConnection.openSession",
  )(function* ({ host: environmentId, threadId, instanceId, projectRoot, handlers }) {
    if (!allowsAgentPool(policy)) return yield* refuseAgentPool(policy);
    if (Option.isNone(yield* membership.state)) {
      return yield* new PoolMembership.PoolNotJoinedError();
    }
    if ((yield* memberNow(environmentId)) === undefined) {
      return yield* new PoolHostUnreachableError({ environmentId });
    }
    const off = PoolMembership.offReason(
      Option.getOrNull(yield* membership.state),
      environmentId,
      self,
    );
    if (off !== undefined) {
      return yield* new PoolSessionEndedError({ reason: "not_shared", detail: off });
    }
    const host = yield* linkTo(environmentId);
    const sessionId = PoolSessionId.make(yield* uuid);
    const core = yield* Effect.acquireRelease(
      makeProjectSession({
        sessionId,
        threadId,
        host: environmentId,
        handlers,
        onEnded: () => {
          host.sessions.delete(sessionId);
          host.unknown.delete(sessionId);
        },
      }).pipe(Scope.provide(scope)),
      (made) => Effect.sync(() => made.end(new PoolSessionEndedError({ reason: "ended" }), true)),
    );
    const opening = encodeToHost({
      type: "session_open",
      sessionId,
      threadId,
      instanceId,
      projectRoot,
    });
    host.sessions.set(sessionId, core);
    host.unknown.set(sessionId, opening);
    if (host.link !== null) {
      host.link.send(opening);
      yield* core.attach(host.link, 0);
    }
    yield* Effect.raceFirst(
      core.accepted,
      Effect.flatMap(core.session.ended, (error) => Effect.fail(error)),
    );
    return core.session;
  });

  // ── Following the pool ───────────────────────────────────────────

  const links = yield* FiberMap.make<EnvironmentId>();
  const urls = new Map<EnvironmentId, string>();
  const follow = Effect.fnUntraced(function* (state: PoolState | null) {
    for (const [environmentId, peer] of hosts) {
      const off = PoolMembership.offReason(state, environmentId, self);
      if (off !== undefined) endAll(peer, "not_shared", off);
    }
    for (const [environmentId, peer] of projects) {
      const off = PoolMembership.offReason(state, self, environmentId);
      if (off !== undefined) endAll(peer, "not_shared", off);
    }
    for (const [environmentId, peer] of [...hosts, ...projects]) {
      if (PoolMembership.activeMember(state, environmentId) !== undefined) continue;
      endAll(peer, "member_removed");
      urls.delete(environmentId);
    }
    for (const member of state?.members ?? []) {
      if (member.removed || member.environmentId === self) continue;
      const { environmentId } = member;
      const now = member.urls.join("\n");
      if (urls.has(environmentId) && urls.get(environmentId) !== now) wake(environmentId);
      urls.set(environmentId, now);
      yield* FiberMap.run(links, environmentId, keepLinked(environmentId), { onlyIfMissing: true });
    }
  });
  yield* forkParked(
    membership.stateChanges.pipe(Stream.runForEach((state) => follow(Option.getOrNull(state)))),
  );

  return PoolConnection.of({
    openSession,
    discardCopies: Effect.fn("PoolConnection.discardCopies")(function* (threadId) {
      yield* Effect.sync(() => {
        const frame = encodeToHost({ type: "discard_copy", threadId });
        for (const host of hosts.values()) host.link?.send(frame);
      });
    }),
    heldCopies: Stream.fromQueue(heldCopies),
    discardUnusedCopy: Effect.fn("PoolConnection.discardUnusedCopy")(function* (input) {
      yield* Effect.sync(() => {
        const host = hosts.get(input.host);
        // The host handles this before any session that opens from here on.
        if (
          [...(host?.sessions.values() ?? [])].some(
            ({ session }) => session.threadId === input.threadId,
          )
        )
          return;
        host?.link?.send(encodeToHost({ type: "discard_copy", threadId: input.threadId }));
      });
    }),
    serve,
    host: Effect.fn("PoolConnection.host")(function* (input) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          hosting = input;
        }),
        () =>
          Effect.map(membership.state, (state) => {
            hosting = null;
            const reason = Option.isNone(state) ? "member_removed" : "ended";
            for (const project of projects.values()) endAll(project, reason);
          }),
      );
      for (const [environmentId, { link }] of projects) {
        if (link !== null) yield* listCopies(environmentId, link).pipe(Effect.forkScoped);
      }
      return yield* Effect.never;
    }),
    announceAgents: Effect.fn("PoolConnection.announceAgents")(function* (
      agents,
      machineAgents = [],
    ) {
      yield* Effect.sync(() => {
        shared = { agents, machineAgents };
        const frame = encodeToProject({ type: "shared_agents", agents, machineAgents });
        for (const project of projects.values()) project.link?.send(frame);
      });
    }),
  });
});

const layerWebSocket = Layer.effect(
  Socket.WebSocketConstructor,
  Effect.map(PeerNameLookup.scopedLookup, (lookup) => (url, options) => {
    const headers = typeof options === "object" && "headers" in options ? options.headers : {};
    return new NodeWS.WebSocket(url, { headers, lookup, maxPayload: MAX_POOL_FRAME_BYTES });
  }),
);

export const layer = Layer.effect(PoolConnection, make).pipe(Layer.provide(layerWebSocket));

const refusal = (status: number, error: string) =>
  HttpServerResponse.jsonUnsafe({ error }, { status, headers: { "cache-control": "no-store" } });

/** Where members connect. The proof is the only credential, so browsers are refused. */
export const connectRoute = Layer.unwrap(
  Effect.gen(function* () {
    const membership = yield* PoolMembership.PoolMembership;
    const connection = yield* PoolConnection;
    return HttpRouter.add(
      "GET",
      POOL_CONNECT_ROUTE,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.headers.origin !== undefined) return refusal(403, "origin_not_allowed");
        if (request.headers.upgrade?.toLowerCase() !== "websocket") {
          return refusal(400, "invalid_request");
        }
        const [scheme, token = ""] = (request.headers.authorization ?? "").split(" ");
        const caller = yield* membership
          .verifyProof({ typ: POOL_CONNECT_JWT_TYP, token: scheme === "T3-Pool" ? token : "" })
          .pipe(Effect.option);
        if (Option.isNone(caller)) return refusal(401, "invalid_proof");
        const socket = yield* request.upgrade;
        yield* connection.serve({ caller: caller.value, socket });
        return HttpServerResponse.empty();
      }),
    );
  }),
);
