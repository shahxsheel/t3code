import {
  MAX_POOL_FRAME_BYTES,
  MAX_POOL_UNACKED_BYTES,
  POOL_RECONNECT_WINDOW_MS,
  type PoolSessionEndReason,
  type PoolSessionId,
} from "@t3tools/contracts/agentPoolWire";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  type PoolSession,
  PoolSessionEndedError,
  type PoolSessionEnder,
} from "./PoolConnection.ts";

/** Acknowledging this often keeps a sender of many small messages from holding all of them. */
const ACK_EVERY_MESSAGES = 16;
const ACK_EVERY_BYTES = 256 * 1024;

/** A sender that waits for acknowledgements stays far below this; one that doesn't is cut off. */
const MAX_UNHANDLED_BYTES = 2 * MAX_POOL_UNACKED_BYTES;

/** One socket's way out. Never waits: each session limits what it has unacknowledged. */
export interface PoolLink {
  readonly send: (frame: string) => void;
  /** Closes the socket. The sessions carry on over the next one. */
  readonly drop: () => void;
}

interface Unacknowledged {
  readonly seq: number;
  readonly bytes: number;
  readonly frame: string;
}

type RpcFrame = { readonly type: "rpc_request" | "rpc_response"; readonly message: unknown };

const isStream = (value: unknown): value is Stream.Stream<unknown> => Stream.isStream(value);

/**
 * Fails every call, and every stream already running, once the session has ended. Closing the
 * RPC client interrupts them too, which must not reach the caller as its own interruption.
 */
const endingWith = (client: object, over: Deferred.Deferred<PoolSessionEndedError>) => {
  const failed = Effect.flatMap(Deferred.await(over), (error) => Effect.fail(error));
  const orEnded = (cause: Cause.Cause<never>) =>
    Effect.suspend(() => (Deferred.isDoneUnsafe(over) ? failed : Effect.failCause(cause)));
  return Object.fromEntries(
    Object.entries(client).map(([tag, call]) => [
      tag,
      (payload: unknown, options?: object) => {
        const result: unknown = call(payload, options);
        return isStream(result)
          ? result.pipe(
              Stream.catchCause((cause) => Stream.fromEffect(orEnded(cause))),
              Stream.interruptWhen(failed),
            )
          : (result as Effect.Effect<unknown>).pipe(
              Effect.catchCause(orEnded),
              Effect.raceFirst(failed),
            );
      },
    ]),
  );
};

/**
 * One side of a session, the same on both machines: numbered messages that stay here until the
 * other side has handled them, and Effect RPC in both directions among them.
 */
export const makePoolSession = Effect.fnUntraced(function* <
  Incoming extends { readonly type: string },
  Outgoing,
  Client,
  Calls,
>(input: {
  readonly sessionId: PoolSessionId;
  readonly threadId: ThreadId;
  readonly peer: EnvironmentId;
  readonly encodeMessage: (seq: number, message: Outgoing | RpcFrame) => Exit.Exit<string, unknown>;
  readonly encodeAck: (receivedSeq: number) => string;
  readonly encodeClosed: (reason: PoolSessionEndReason, message?: string) => string;
  /** Calls what the other machine answers. `Client` is the same with the session's own error. */
  readonly client: Effect.Effect<object, never, RpcClient.Protocol | Scope.Scope>;
  readonly answer: (calls: Calls) => Effect.Effect<never, never, RpcServer.Protocol>;
  readonly start: (session: PoolSession<Outgoing, Client> & PoolSessionEnder) => Effect.Effect<
    {
      readonly calls: Calls;
      readonly receive: (message: Incoming) => Effect.Effect<void, PoolSessionEndedError>;
    },
    PoolSessionEndedError,
    Scope.Scope
  >;
  readonly onEnded: () => void;
}) {
  const parent = yield* Effect.scope;
  const scope = yield* Scope.fork(parent);
  const over = yield* Deferred.make<PoolSessionEndedError>();
  const accepted = yield* Deferred.make<void>();
  const connected = yield* SubscriptionRef.make(false);
  const inbox = yield* Queue.unbounded<
    | { readonly seq: number; readonly bytes: number; readonly message: Incoming | RpcFrame }
    | { readonly error: PoolSessionEndedError }
  >();
  const turn = yield* Semaphore.make(1);
  const room = yield* Latch.make(true);

  let link: PoolLink | null = null;
  let endedWith: PoolSessionEndedError | null = null;
  /** Handlers are in place, so the other side may be told that messages are being handled. */
  let running = false;

  let sentSeq = 0;
  let ackedSeq = 0;
  let unackedBytes = 0;
  const unacked: Array<Unacknowledged> = [];
  let settling: Array<{ readonly seq: number; readonly done: Deferred.Deferred<void> }> = [];

  let arrivedSeq = 0;
  let unhandledBytes = 0;
  let handledSeq = 0;
  let handledSinceAck = 0;
  let bytesSinceAck = 0;

  const end = (error: PoolSessionEndedError, tellPeer: boolean) => {
    if (endedWith !== null) return;
    endedWith = error;
    if (tellPeer) link?.send(input.encodeClosed(error.reason, error.detail));
    link = null;
    unacked.length = 0;
    room.openUnsafe();
    for (const { done } of settling) Deferred.doneUnsafe(done, Effect.void);
    settling = [];
    input.onEnded();
    Deferred.doneUnsafe(over, Effect.succeed(error));
  };

  // ── Sending ──────────────────────────────────────────────────────

  const transmit = (message: Outgoing | RpcFrame) =>
    Effect.suspend(() => {
      if (endedWith !== null) return Effect.fail(endedWith);
      const encoded = input.encodeMessage(sentSeq + 1, message);
      const bytes = Exit.isSuccess(encoded) ? Buffer.byteLength(encoded.value) : 0;
      if (Exit.isFailure(encoded) || bytes > MAX_POOL_FRAME_BYTES) {
        const error = new PoolSessionEndedError({ reason: "failed" });
        end(error, true);
        return Effect.logError("Could not send a message to a pool member", {
          bytes,
          ...(Exit.isFailure(encoded) ? { cause: encoded.cause } : {}),
        }).pipe(Effect.andThen(Effect.fail(error)));
      }
      sentSeq += 1;
      unacked.push({ seq: sentSeq, bytes, frame: encoded.value });
      unackedBytes += bytes;
      if (unackedBytes >= MAX_POOL_UNACKED_BYTES) room.closeUnsafe();
      link?.send(encoded.value);
      return Effect.void;
    });

  const send = (message: Outgoing | RpcFrame) =>
    room.await.pipe(Effect.andThen(transmit(message)), turn.withPermits(1));

  const acknowledge = (receivedSeq: number) => {
    ackedSeq = Math.max(ackedSeq, receivedSeq);
    while (unacked[0] !== undefined && unacked[0].seq <= ackedSeq) {
      unackedBytes -= unacked[0].bytes;
      unacked.shift();
    }
    if (unackedBytes < MAX_POOL_UNACKED_BYTES) room.openUnsafe();
    settling = settling.filter(({ seq, done }) => {
      if (seq > ackedSeq) return true;
      Deferred.doneUnsafe(done, Effect.void);
      return false;
    });
    Deferred.doneUnsafe(accepted, Effect.void);
  };

  const settled = Effect.gen(function* () {
    if (endedWith === null && ackedSeq < sentSeq) {
      const done = yield* Deferred.make<void>();
      settling.push({ seq: sentSeq, done });
      yield* Deferred.await(done);
    }
    if (endedWith !== null) return yield* endedWith;
  });

  // ── Calls ────────────────────────────────────────────────────────

  // Only what starts or carries work waits for room. The rest is small, and the inbox sends some
  // of it: two inboxes that wait for each other's acknowledgements would never move again.
  const sendRpc = (
    type: RpcFrame["type"],
    message: RpcMessage.FromClientEncoded | RpcMessage.FromServerEncoded,
  ) => {
    const waits = message._tag === "Request" || message._tag === "Chunk" || message._tag === "Exit";
    return (waits ? send : transmit)({ type, message }).pipe(Effect.ignore);
  };
  const { codecFor } = RpcSerialization.json;

  let onResponse: (response: RpcMessage.FromServerEncoded) => Effect.Effect<void> = () =>
    Effect.void;
  const clientProtocol = yield* RpcClient.Protocol.make((write, clientIds) => {
    onResponse = (response) =>
      Effect.forEach(clientIds, (clientId) => write(clientId, response), { discard: true });
    return Effect.succeed({
      send: (_clientId, request) => sendRpc("rpc_request", request),
      supportsAck: true,
      supportsTransferables: false,
      codecFor,
    });
  });
  const client = yield* input.client.pipe(
    Effect.provideService(RpcClient.Protocol, clientProtocol),
    Scope.provide(scope),
  );

  let onRequest: (request: RpcMessage.FromClientEncoded) => Effect.Effect<void> = () => Effect.void;
  const serverProtocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      onRequest = (request) => write(0, request);
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => sendRpc("rpc_response", response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor,
      };
    }),
  );

  const session: PoolSession<Outgoing, Client> & PoolSessionEnder = {
    sessionId: input.sessionId,
    threadId: input.threadId,
    peer: input.peer,
    call: endingWith(client, over) as Client,
    send,
    settled,
    connected: SubscriptionRef.changes(connected),
    ended: Deferred.await(over),
    end: (error) => Effect.sync(() => end(error, true)),
  };

  // ── Receiving ────────────────────────────────────────────────────

  const sendAck = () => {
    handledSinceAck = 0;
    bytesSinceAck = 0;
    link?.send(input.encodeAck(handledSeq));
  };

  const isRpc = (message: Incoming | RpcFrame): message is RpcFrame =>
    message.type === "rpc_request" || message.type === "rpc_response";

  const work = Effect.gen(function* () {
    const handlers = yield* input.start(session);
    yield* input
      .answer(handlers.calls)
      .pipe(Effect.provideService(RpcServer.Protocol, serverProtocol), Effect.forkScoped);
    running = true;
    sendAck();
    while (true) {
      const next = yield* Queue.take(inbox);
      if ("error" in next) return end(next.error, false);
      const { seq, bytes, message } = next;
      if (!isRpc(message)) yield* handlers.receive(message);
      else if (message.type === "rpc_request") {
        yield* onRequest(message.message as RpcMessage.FromClientEncoded);
      } else yield* onResponse(message.message as RpcMessage.FromServerEncoded);
      handledSeq = seq;
      unhandledBytes -= bytes;
      handledSinceAck += 1;
      bytesSinceAck += bytes;
      if (
        Queue.sizeUnsafe(inbox) === 0 ||
        handledSinceAck >= ACK_EVERY_MESSAGES ||
        bytesSinceAck >= ACK_EVERY_BYTES
      ) {
        sendAck();
      }
    }
  });

  yield* work.pipe(
    Effect.catchTags({
      PoolSessionEndedError: (error) => Effect.sync(() => end(error, true)),
    }),
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError("A pool session failed", cause).pipe(
            Effect.andThen(
              Effect.sync(() => end(new PoolSessionEndedError({ reason: "failed" }), true)),
            ),
          ),
    ),
    Effect.forkIn(scope),
    Scope.provide(scope),
  );

  yield* SubscriptionRef.changes(connected).pipe(
    Stream.switchMap((isConnected) =>
      isConnected ? Stream.empty : Stream.fromEffect(Effect.sleep(POOL_RECONNECT_WINDOW_MS)),
    ),
    Stream.runHead,
    Effect.andThen(
      Effect.sync(() => end(new PoolSessionEndedError({ reason: "disconnected" }), false)),
    ),
    Effect.forkIn(scope),
  );
  // Not part of the session's own scope, which it closes.
  yield* Deferred.await(over).pipe(
    Effect.andThen(Scope.close(scope, Exit.void)),
    Effect.andThen(Queue.shutdown(inbox)),
    Effect.forkIn(parent),
  );

  const publishConnected = Effect.suspend(() => SubscriptionRef.set(connected, link !== null));

  return {
    session,
    /** The other machine has the session's handlers in place. */
    accepted: Deferred.await(accepted),
    isOver: () => endedWith !== null,
    handledSeq: () => handledSeq,
    acknowledge,
    end,
    /** Takes a socket over from the point the other side reached, resending what it lacks. */
    attach: Effect.fnUntraced(function* (next: PoolLink, receivedSeq: number) {
      if (endedWith !== null) return;
      if (receivedSeq > 0) acknowledge(receivedSeq);
      for (const { frame } of unacked) next.send(frame);
      link = next;
      if (running) sendAck();
      yield* publishConnected;
    }),
    detach: Effect.fnUntraced(function* (from: PoolLink) {
      if (link !== from) return;
      link = null;
      yield* publishConnected;
    }),
    receive: (seq: number, bytes: number, message: Incoming | RpcFrame) => {
      if (endedWith !== null || seq <= arrivedSeq) return;
      if (seq > arrivedSeq + 1) return link?.drop();
      arrivedSeq = seq;
      unhandledBytes += bytes;
      if (unhandledBytes > MAX_UNHANDLED_BYTES) {
        return end(new PoolSessionEndedError({ reason: "failed" }), true);
      }
      Queue.offerUnsafe(inbox, { seq, bytes, message });
    },
    /** What arrived before the end is handled first, such as an agent's last words. */
    endAfterInbox: (error: PoolSessionEndedError) => {
      Queue.offerUnsafe(inbox, { error });
    },
  };
});
