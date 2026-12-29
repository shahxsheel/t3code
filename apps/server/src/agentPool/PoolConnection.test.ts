import { expect, it } from "@effect/vitest";
import {
  MAX_POOL_COPIES_PER_FRAME,
  type PoolCommandEvent,
  POOL_CONNECT_JWT_TYP,
  POOL_PROTOCOL_VERSION,
  POOL_RECONNECT_WINDOW_MS,
  type PoolSharedAgent,
} from "@t3tools/contracts/agentPoolWire";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  AGENT_POOL_DRIVER,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { joinPool, type Machine, startMachine } from "./pool.testkit.ts";
import type {
  PoolConnection,
  PoolHostHandlers,
  PoolHostSession,
  PoolProjectHandlers,
  PoolProjectSession,
} from "./PoolConnection.ts";

const codex = ProviderInstanceId.make("codex");
const agent: PoolSharedAgent = {
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  capabilities: CodexProviderCapabilities,
  provider: { status: "ready", version: "1.0.0", models: [] } as never,
  endingModels: [],
};

/** Waits for the first value that passes. */
const until = <A, E>(changes: Stream.Stream<A, E>, passes: (value: A) => boolean) =>
  changes.pipe(Stream.filter(passes), Stream.runHead, Effect.asVoid);

const seesOnline = (machine: Machine, label: string, online = true) =>
  until(machine.membership.statusChanges, ({ members }) =>
    members.some((member) => member.label === label && member.online === online),
  );

/** The agents this machine's model pickers get from the pool, once there are `count`. */
const pooledInstances = Effect.fn("pooledInstances")(function* (machine: Machine, count: number) {
  const later = yield* machine.settings.subscribeChanges;
  const found = yield* Stream.fromEffect(machine.settings.getSettings).pipe(
    Stream.concat(later),
    Stream.map(({ providerInstances }) =>
      Object.values(providerInstances).filter(({ driver }) => driver === AGENT_POOL_DRIVER),
    ),
    Stream.filter((instances) => instances.length === count),
    Stream.runHead,
  );
  return Option.getOrThrow(found);
}, Effect.scoped);

const note = (n: number) => ({
  type: "mcp" as const,
  server: "count",
  client: "agent",
  message: n,
});
const numberOf = (message: { readonly type: string; readonly message?: unknown }) =>
  message.type === "mcp" ? Number(message.message) : Number.NaN;

const openSession = (
  project: Machine,
  host: Machine,
  handlers: (session: PoolProjectSession) => Partial<PoolProjectHandlers> = () => ({}),
) =>
  project.connection.openSession({
    host: host.id,
    threadId: ThreadId.make("thread"),
    instanceId: codex,
    projectRoot: "/project",
    handlers: (session) => ({
      calls: {} as never,
      receive: () => Effect.void,
      ...handlers(session),
    }),
  });

const hostAgents = (
  host: Machine,
  handlers: (session: PoolHostSession) => Partial<PoolHostHandlers> = () => ({}),
  copies: Partial<Parameters<PoolConnection["Service"]["host"]>[0]> = {},
) =>
  host.connection
    .host({
      open: (_request, session) =>
        Effect.sync(() => ({
          calls: {} as never,
          receive: () => Effect.void,
          ...handlers(session),
        })),
      discardCopy: () => Effect.void,
      heldCopies: () => Effect.succeed([]),
      ...copies,
    })
    .pipe(Effect.forkScoped({ startImmediately: true }));

it.live("a shared agent appears on the other machine and goes when its machine leaves", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    yield* b.connection.announceAgents([agent]);
    yield* seesOnline(a, "b");
    yield* seesOnline(b, "a");

    yield* b.membership.setSharedModels([{ instanceId: codex, model: "gpt" }]);
    expect(yield* pooledInstances(a, 1)).toMatchObject([
      { config: { hostedOn: { environmentId: b.id, instanceId: "codex", driver: "codex" } } },
    ]);

    yield* b.membership.leave;
    yield* until(a.membership.statusChanges, ({ members }) => members.length === 1);
    expect(yield* pooledInstances(a, 0)).toEqual([]);
    expect((yield* b.membership.status).poolId).toBeNull();
  }),
);

it.live("turning the pool off keeps what was set, ends work and can be undone or removed", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    const models = [{ slug: "gpt", name: "GPT" }];
    const announce = b.connection.announceAgents(
      [
        {
          ...agent,
          provider: {
            ...agent.provider,
            displayName: "Codex",
            models: models.map((model) => ({ ...model, isCustom: false, capabilities: null })),
          },
        },
      ],
      [{ instanceId: codex, driver: agent.driver, name: "Codex", state: "shared", models }],
    );
    yield* announce;
    yield* b.membership.setSharedModels([{ instanceId: codex, model: "gpt" }]);
    yield* hostAgents(b);
    const [pooled] = yield* pooledInstances(a, 1);
    const [instanceId] = Object.entries((yield* a.settings.getSettings).providerInstances).find(
      ([, instance]) => instance.driver === AGENT_POOL_DRIVER,
    )!;
    yield* a.settings.updateProviderInstance({
      operation: "upsert",
      instanceId: ProviderInstanceId.make(instanceId),
      instance: { ...pooled!, displayName: "Mine", enabled: false },
    });
    const former = (machine: Machine, count: number) =>
      machine.membership.statusChanges.pipe(
        Stream.filter(({ formerAgents }) => formerAgents.length === count),
        Stream.runHead,
        Effect.map((status) => Option.getOrThrow(status).formerAgents),
      );
    const gone = { name: "Codex", machineLabel: "b", models };

    const session = yield* openSession(a, b);
    yield* b.membership.setEnabled(false);
    expect(yield* session.ended).toMatchObject({ reason: "not_shared" });
    yield* pooledInstances(a, 0);
    expect(yield* former(a, 1)).toMatchObject([{ ...gone, reason: "off" }]);
    expect(yield* Effect.flip(openSession(a, b))).toMatchObject({ reason: "not_shared" });
    expect(yield* Effect.flip(b.membership.createInvite)).toMatchObject({
      _tag: "PoolTurnedOffError",
    });

    yield* b.membership.setEnabled(true);
    yield* announce;
    expect(yield* former(a, 0)).toEqual([]);
    expect(yield* pooledInstances(a, 1)).toMatchObject([{ displayName: "Mine", enabled: false }]);

    // This machine's own switch, then its removal while off.
    yield* a.membership.setEnabled(false);
    yield* pooledInstances(a, 0);
    expect(yield* former(a, 1)).toMatchObject([{ ...gone, reason: "self_off" }]);
    yield* b.membership.removeMember(a.id);
    yield* until(a.membership.statusChanges, ({ poolId }) => poolId === null);
    expect((yield* a.membership.status).formerAgents).toMatchObject([gone]);
  }),
);

it.live("a session loses, repeats and reorders nothing when its socket drops", () =>
  Effect.gen(function* () {
    const count = 600;
    const numbers = Array.from({ length: count }, (_, index) => index + 1);
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);

    const atHost: Array<number> = [];
    const atProject: Array<number> = [];
    const commands: Array<string> = [];
    const output: Array<PoolCommandEvent> = [];
    const hostDone = yield* Deferred.make<void>();
    // Each cut loses what is on its way in both directions, acknowledgements included.
    const cutAt = (seen: ReadonlyArray<number>, at: ReadonlyArray<number>) =>
      Effect.sync(() => {
        if (at.includes(seen.length)) b.cut();
      });

    yield* hostAgents(b, (session) => ({
      receive: (message) =>
        Effect.gen(function* () {
          atHost.push(numberOf(message));
          yield* cutAt(atHost, [1, 150, 151, 420]);
          if (atHost.length !== 1) return;
          yield* Effect.gen(function* () {
            for (const n of numbers) yield* session.send(note(n));
            yield* session.call
              .runCommand({ command: "build", cwd: null })
              .pipe(Stream.runForEach((event) => Effect.sync(() => output.push(event))));
            yield* session.settled;
            yield* Deferred.succeed(hostDone, undefined);
          }).pipe(Effect.forkDetach);
        }),
    }));
    const session = yield* openSession(a, b, () => ({
      calls: {
        runCommand: ({ command }: { readonly command: string }) => {
          commands.push(command);
          return Stream.make(1, 2, 3).pipe(
            Stream.rechunk(1),
            Stream.tap(() => Effect.sync(b.cut)),
            Stream.map((n) => ({ type: "output", stream: "stdout", text: `${n}` }) as const),
            Stream.concat(Stream.make({ type: "exited", exitCode: 0 } as const)),
          );
        },
      } as never,
      receive: (message) =>
        Effect.suspend(() => {
          atProject.push(numberOf(message));
          return cutAt(atProject, [90, 300, 301, 599]);
        }),
    }));
    for (const n of numbers) yield* session.send(note(n));
    yield* session.settled;
    yield* Deferred.await(hostDone);

    expect(atHost).toEqual(numbers);
    expect(atProject).toEqual(numbers);
    expect(commands).toEqual(["build"]);
    expect(output).toMatchObject([{ text: "1" }, { text: "2" }, { text: "3" }, { exitCode: 0 }]);
    expect(b.network.dials).toBeGreaterThan(5);
  }),
);

it.live("a host names its copies at every link, and one in use can't be discarded", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    const held = Array.from({ length: MAX_POOL_COPIES_PER_FRAME + 1 }, (_, index) =>
      ThreadId.make(index === 0 ? "thread" : `thread-${index}`),
    );
    const discarded = yield* Queue.unbounded<ThreadId>();
    yield* hostAgents(b, undefined, {
      heldCopies: () => Effect.succeed(held),
      discardCopy: ({ threadId }) => Queue.offer(discarded, threadId),
    });
    yield* joinPool(a, b);
    const named = a.connection.heldCopies.pipe(
      Stream.take(2),
      Stream.runCollect,
      Effect.map((frames) => frames.flatMap(({ threadIds }) => threadIds)),
    );
    expect(yield* named).toEqual(held);

    yield* openSession(a, b);
    for (const threadId of held.slice(0, 2)) {
      yield* a.connection.discardUnusedCopy({ host: b.id, threadId });
    }
    expect(yield* Queue.take(discarded)).toBe("thread-1");

    b.cut();
    expect(yield* named).toEqual(held);
  }),
);

it.effect("a session outlives ten minutes offline by nothing", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    const hosted = yield* Deferred.make<PoolHostSession>();
    yield* hostAgents(b, (session) => {
      Deferred.doneUnsafe(hosted, Effect.succeed(session));
      return {};
    });
    const session = yield* openSession(a, b);
    const other = yield* Deferred.await(hosted);

    b.network.up = false;
    b.cut();
    yield* until(session.connected, (connected) => !connected);
    yield* until(other.connected, (connected) => !connected);
    const ended = yield* Effect.all([session.ended, other.ended]).pipe(Effect.forkScoped);
    yield* TestClock.adjust(POOL_RECONNECT_WINDOW_MS - 1_000);
    expect(ended.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1_000);
    expect(yield* Fiber.join(ended)).toMatchObject([
      { reason: "disconnected" },
      { reason: "disconnected" },
    ]);
  }),
);

it.live("a removed machine is cut off in the middle of a session", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    const hosted = yield* Deferred.make<PoolHostSession>();
    const asked = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    yield* hostAgents(b, (session) => {
      Deferred.doneUnsafe(hosted, Effect.succeed(session));
      return {
        calls: {
          bareCommandSent: () => Effect.void,
          hasPendingBackgroundWork: () =>
            Deferred.succeed(asked, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
            ),
        } as never,
      };
    });
    const session = yield* openSession(a, b);
    const call = yield* session.call
      .hasPendingBackgroundWork({})
      .pipe(Effect.flip, Effect.forkScoped);
    yield* Deferred.await(asked);

    yield* a.membership.removeMember(b.id);
    expect(yield* Fiber.join(call)).toMatchObject({ reason: "member_removed" });
    expect(yield* (yield* Deferred.await(hosted)).ended).toMatchObject({
      reason: "member_removed",
    });
    yield* Deferred.await(stopped);
    yield* until(b.membership.statusChanges, ({ poolId }) => poolId === null);
    expect(yield* session.send(note(1)).pipe(Effect.flip)).toMatchObject({
      reason: "member_removed",
    });
    expect(yield* Effect.flip(openSession(a, b))).toMatchObject({
      _tag: "PoolHostUnreachableError",
    });
  }),
);

it.live("the connect route lets a member in once, and nobody else", () =>
  Effect.gen(function* () {
    const [a, b, outsider] = yield* Effect.all([
      startMachine("a"),
      startMachine("b"),
      startMachine("c"),
    ]);
    yield* joinPool(a, b);
    yield* outsider.membership.join(null);
    const { poolId } = Option.getOrThrow(yield* a.membership.state);
    const sign = (machine: Machine, jti: string) =>
      machine.membership
        .signProof({ typ: POOL_CONNECT_JWT_TYP, audience: a.id, poolId, jti })
        .pipe(Effect.map((token) => `T3-Pool ${token}`));

    const proof = yield* sign(b, "1");
    expect(yield* a.knock(proof)).toBe(101);
    expect(yield* a.knock(proof)).toBe(401);
    expect(yield* a.knock(yield* sign(outsider, "2"))).toBe(401);
    expect(yield* a.knock("")).toBe(401);
  }),
);

it.live("machines on different versions say which one needs the update", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([
      startMachine("a"),
      startMachine("b", { protocolVersion: POOL_PROTOCOL_VERSION + 1 }),
    ]);
    yield* joinPool(a, b);
    expect(yield* Effect.flip(openSession(a, b))).toMatchObject({
      _tag: "PoolVersionMismatchError",
      ownVersion: POOL_PROTOCOL_VERSION,
      peerVersion: POOL_PROTOCOL_VERSION + 1,
    });
    expect(yield* Effect.flip(openSession(b, a))).toMatchObject({
      _tag: "PoolVersionMismatchError",
      ownVersion: POOL_PROTOCOL_VERSION + 1,
      peerVersion: POOL_PROTOCOL_VERSION,
    });

    // One that is updated under a running session can't resume it, so it doesn't wait.
    const c = yield* startMachine("c");
    yield* joinPool(a, c);
    yield* hostAgents(c);
    const session = yield* openSession(a, c);
    const updated = yield* startMachine("c", {
      stateFolder: c.stateFolder,
      protocolVersion: POOL_PROTOCOL_VERSION + 1,
    });
    c.network.target = updated.network.target;
    c.cut();
    expect(yield* session.ended).toMatchObject({
      reason: "failed",
      detail: "Update T3 Code on this machine to use this agent.",
    });
  }),
);

it.live("a machine whose address changed since it formed the pool can still be reached", () =>
  Effect.gen(function* () {
    const [host, project] = yield* Effect.all([startMachine("host"), startMachine("project")]);
    project.network.addresses = [];
    host.network.addresses = [];
    yield* joinPool(host, project).pipe(Effect.flip);
    host.network.addresses = [host.url];
    yield* joinPool(host, project);
    yield* seesOnline(project, "host");
  }).pipe(Effect.scoped),
);

it.effect("a machine tells the pool about a new address on its own", () =>
  Effect.gen(function* () {
    const machine = yield* startMachine("machine");
    yield* machine.membership.join(null);
    machine.network.addresses = ["http://192.168.1.20:3773/"];
    yield* TestClock.adjust("1 minute");
    yield* until(machine.membership.stateChanges, (state) =>
      Option.getOrThrow(state).members.some(({ urls }) => urls[0] === machine.network.addresses[0]),
    );
  }).pipe(Effect.scoped),
);
