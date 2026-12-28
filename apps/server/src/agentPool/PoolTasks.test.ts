import { assert, expect, it } from "@effect/vitest";
import type { PoolStatus } from "@t3tools/contracts/agentPool";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { joinPool, type Machine, startMachine } from "./pool.testkit.ts";
import type { PoolStopReason, PoolTaskHandle } from "./PoolTasks.ts";

const codex = ProviderInstanceId.make("codex");
const shared = [{ instanceId: codex, model: "gpt" }];

const admit = (host: Machine, project: Machine, stops: Array<PoolStopReason> = []) =>
  host.tasks.admit({
    environmentId: project.id,
    instanceId: codex,
    model: "gpt",
    stop: (reason) => Effect.sync(() => void stops.push(reason)),
  });

const current = (task: PoolTaskHandle) =>
  Effect.map(Stream.runHead(task.states), Option.getOrThrow);

const statusWhere = (machine: Machine, passes: (status: PoolStatus) => boolean) =>
  machine.membership.statusChanges.pipe(Stream.filter(passes), Stream.runHead);

const unshared = (status: PoolStatus) =>
  status.pendingChange === null &&
  status.members.find((member) => member.self)?.sharedModels.length === 0;

it.live("a change that takes an agent away asks, waits for the running task or stops it", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    yield* a.tasks.change({ kind: "sharing", models: shared });
    const task = yield* admit(a, b);
    const takeAway = { kind: "sharing", models: [] } as const;

    expect(yield* a.tasks.change(takeAway, "ask")).toMatchObject({
      outcome: "busy",
      tasks: [{ model: "gpt", environmentId: b.id, state: "running" }],
    });
    expect(yield* a.membership.status).toMatchObject({ pendingChange: null });

    expect((yield* a.tasks.change(takeAway, "wait")).outcome).toBe("waiting");
    expect(yield* current(task)).toMatchObject({ status: "running", ending: true });
    expect(yield* Effect.flip(admit(a, b))).toMatchObject({ reason: "ending" });

    // Over, but its last messages are still on the way.
    const delivered = yield* Deferred.make<void>();
    yield* task.finish(Deferred.await(delivered));
    expect(yield* a.membership.status).toMatchObject({
      tasks: [],
      pendingChange: { kind: "sharing" },
    });
    yield* Deferred.succeed(delivered, undefined);
    yield* statusWhere(a, unshared);

    yield* a.tasks.change({ kind: "sharing", models: shared });
    const stops: Array<PoolStopReason> = [];
    yield* admit(a, b, stops);
    expect((yield* a.tasks.change(takeAway, "stop")).outcome).toBe("done");
    expect(stops).toEqual(["not_shared"]);
    assert(unshared(yield* a.membership.status));
  }),
);

it.live("a full agent gives out places in the order the tasks arrived", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    yield* a.tasks.change({
      kind: "sharing",
      models: shared,
      taskLimits: [{ instanceId: codex, max: 1 }],
    });
    const session = yield* Scope.make();
    const first = yield* admit(a, b).pipe(Scope.provide(session));
    const second = yield* admit(a, b);
    const third = yield* admit(a, b);
    const fourth = yield* admit(a, b);
    expect(yield* current(first)).toMatchObject({ status: "running" });
    expect(yield* current(second)).toMatchObject({
      status: "waiting",
      waiting: { running: 1, limit: 1 },
    });

    // One leaves the line, and the session of the running one ends.
    yield* second.release;
    yield* Scope.close(session, yield* Effect.exit(Effect.void));
    expect(yield* current(third)).toMatchObject({ status: "running", waiting: null });
    expect(yield* current(fourth)).toMatchObject({ status: "waiting" });
    expect((yield* a.membership.status).tasks).toHaveLength(2);
  }),
);

it.live(
  "while a removal waits, what takes nothing away applies at once and isn't asked again",
  () =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
      yield* joinPool(a, b);
      yield* a.tasks.change({ kind: "sharing", models: shared });
      const task = yield* admit(a, b);
      yield* a.tasks.change({ kind: "sharing", models: [] }, "wait");

      // What the share page saves next: the waiting removal, plus a model and a limit.
      const added = { instanceId: codex, model: "other" };
      const saved = {
        kind: "sharing",
        models: [added],
        taskLimits: [{ instanceId: codex, max: 2 }],
      } as const;
      expect((yield* a.tasks.change(saved, "ask")).outcome).toBe("waiting");
      expect(yield* a.membership.status).toMatchObject({
        members: expect.arrayContaining([
          expect.objectContaining({ self: true, sharedModels: [...shared, added] }),
        ]),
        taskLimits: [{ instanceId: codex, max: 2 }],
        pendingChange: saved,
      });
      expect(yield* current(task)).toMatchObject({ status: "running", ending: true });
    }),
);

it.live("a change asked for while a turn's last messages are on the way waits for them", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    yield* a.tasks.change({ kind: "sharing", models: shared });
    const stops: Array<PoolStopReason> = [];
    const task = yield* admit(a, b, stops);
    const delivered = yield* Deferred.make<void>();
    yield* task.finish(Deferred.await(delivered));

    expect((yield* a.tasks.change({ kind: "sharing", models: [] }, "ask")).outcome).toBe("waiting");
    expect(stops).toEqual([]);
    yield* Deferred.succeed(delivered, undefined);
    yield* statusWhere(a, unshared);
  }),
);

it.live("a change that was still waiting is applied when the server starts again", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    yield* a.tasks.change({ kind: "sharing", models: shared });
    yield* admit(a, b);
    yield* a.tasks.change({ kind: "sharing", models: [] }, "wait");

    const restarted = yield* startMachine("a", { stateFolder: a.stateFolder });
    yield* statusWhere(restarted, unshared);
  }),
);
