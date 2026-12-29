import {
  PoolPendingChange,
  type PoolChangeResult,
  type PoolSharedModel,
  type PoolTask,
  type PoolTaskLimit,
  type PoolWhenBusy,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";
import * as PoolLogins from "./PoolLogins.ts";
import * as PoolMembership from "./PoolMembership.ts";

const PENDING_FILE = "agent-pool-pending.json";

export class PoolTaskRefusedError extends Schema.TaggedError<PoolTaskRefusedError>()(
  "PoolTaskRefusedError",
  { reason: Schema.Literals(["not_shared", "ending"]) },
) {
  override get message(): string {
    return this.reason === "ending"
      ? "This model is about to stop being shared."
      : "This model is not shared with the pool.";
  }
}

export interface PoolTaskState {
  readonly status: "waiting" | "running" | "ended";
  /** Set while it waits for a place under the agent's limit. */
  readonly waiting: { readonly running: number; readonly limit: number } | null;
  /** A change that waits for this task takes its model away afterwards. */
  readonly ending: boolean;
}

export interface PoolTaskHandle {
  /** Where the task stands now and after every change, up to and with `ended`. */
  readonly states: Stream.Stream<PoolTaskState>;
  /**
   * The turn is over and its place is free. A change that waits for it holds off until
   * `delivered` completes, so ending the session can't drop the turn's last messages.
   */
  readonly finish: (delivered: Effect.Effect<void>) => Effect.Effect<void>;
  /** Also leaves the line. Runs by itself when the scope of `admit` closes. */
  readonly release: Effect.Effect<void>;
}

export type PoolStopReason = "not_shared" | "stopped_by_host";

/** A change that takes agents away. Absent `taskLimits` keeps the limits there are. */
export type PoolChange =
  | Exclude<PoolPendingChange, { readonly kind: "sharing" }>
  | {
      readonly kind: "sharing";
      readonly models: ReadonlyArray<PoolSharedModel>;
      readonly taskLimits?: ReadonlyArray<PoolTaskLimit>;
    };

/** Whether the change takes the model away from every machine. */
export const endsModel = (change: PoolPendingChange, { instanceId, model }: PoolSharedModel) => {
  switch (change.kind) {
    case "sharing":
      return !change.models.some((kept) => kept.instanceId === instanceId && kept.model === model);
    case "off":
    case "leave":
      return true;
    case "sign_out":
      return change.instanceId === instanceId;
    case "remove_member":
      return false;
  }
};

const takesAway = (
  change: PoolPendingChange,
  task: PoolSharedModel & { readonly environmentId: EnvironmentId },
) =>
  change.kind === "remove_member"
    ? change.environmentId === task.environmentId
    : endsModel(change, task);

type ChangeError =
  | PoolMembership.PoolNotJoinedError
  | PoolMembership.PoolStorageError
  | ProviderSetupError;

/**
 * The tasks other machines run on this one's agents, and every change that takes an agent away.
 * One lock covers both, so no task starts between checking a change and applying it.
 */
export class PoolTasks extends Context.Service<
  PoolTasks,
  {
    /**
     * Puts a turn in line for its agent. `stop` ends it, when the user of this machine takes the
     * agent away or stops the task.
     */
    readonly admit: (input: {
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
      readonly model: string;
      readonly stop: (reason: PoolStopReason) => Effect.Effect<void>;
    }) => Effect.Effect<PoolTaskHandle, PoolTaskRefusedError, Scope.Scope>;
    /** Replaces a change that was still waiting, unless the answer is `busy`. */
    readonly change: (
      change: PoolChange,
      whenBusy?: PoolWhenBusy,
    ) => Effect.Effect<PoolChangeResult, ChangeError>;
    /** Turns the pool on again, which also withdraws a change that was waiting. */
    readonly enable: Effect.Effect<
      void,
      PoolMembership.PoolNotJoinedError | PoolMembership.PoolStorageError
    >;
    readonly cancelPendingChange: Effect.Effect<void, PoolMembership.PoolStorageError>;
    /** Does nothing for a task that is already over. */
    readonly stopTask: (taskId: string) => Effect.Effect<void>;
  }
>()("t3/agentPool/PoolTasks") {}

interface Entry {
  readonly task: Omit<PoolTask, "state" | "since">;
  readonly state: SubscriptionRef.SubscriptionRef<PoolTaskState>;
  readonly stop: (reason: PoolStopReason) => Effect.Effect<void>;
  /** `finishing`: over and no longer counted, but not all of it has reached its machine. */
  status: "waiting" | "running" | "finishing";
  since: DateTime.Utc;
}

const PendingJson = Schema.fromJsonString(Schema.toCodecJson(PoolPendingChange));
const decodePending = Schema.decodeEffect(PendingJson);
const encodePending = Schema.encodeEffect(PendingJson);

const sameState = (left: PoolTaskState, right: PoolTaskState) =>
  left.status === right.status &&
  left.ending === right.ending &&
  left.waiting?.running === right.waiting?.running &&
  left.waiting?.limit === right.waiting?.limit;

const make = Effect.gen(function* () {
  const membership = yield* PoolMembership.PoolMembership;
  const logins = yield* PoolLogins.PoolLogins;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const file = path.join(config.stateDir, PENDING_FILE);
  const lock = yield* Semaphore.make(1);
  /** In the order they arrived, which is the order they get places in. */
  const entries = new Map<string, Entry>();

  let pending: PoolPendingChange | null = yield* fileSystem.readFileString(file).pipe(
    Effect.flatMap(decodePending),
    Effect.catch((error) =>
      error._tag === "PlatformError" && error.reason._tag === "NotFound"
        ? Effect.succeed(null)
        : Effect.logError("Could not read the agent pool's waiting change", error).pipe(
            Effect.as(null),
          ),
    ),
  );

  const self = membership.state.pipe(
    Effect.map((state) => PoolMembership.activeMember(Option.getOrNull(state), membership.self)),
  );

  const setPending = Effect.fnUntraced(function* (next: PoolPendingChange | null) {
    if (next === null && pending === null) return;
    const write =
      next === null
        ? fileSystem.remove(file, { force: true })
        : encodePending(next).pipe(
            Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
    yield* write.pipe(
      Effect.mapError(
        (cause) => new PoolMembership.PoolStorageError({ operation: "write", cause }),
      ),
    );
    pending = next;
  });

  const listed = () =>
    [...entries.values()]
      .flatMap(({ task, status, since }) =>
        status === "finishing"
          ? []
          : [{ ...task, state: status, since: DateTime.formatIso(since) }],
      )
      .toSorted((left, right) => left.since.localeCompare(right.since));

  /** Gives out free places, and tells each task and this machine's clients where things stand. */
  const refresh = Effect.gen(function* () {
    const limits = new Map(
      ((yield* self)?.taskLimits ?? []).map(({ instanceId, max }) => [instanceId, max]),
    );
    const running = new Map<ProviderInstanceId, number>();
    const count = (instanceId: ProviderInstanceId) => running.get(instanceId) ?? 0;
    for (const { task, status } of entries.values()) {
      if (status === "running") running.set(task.instanceId, count(task.instanceId) + 1);
    }
    const now = yield* DateTime.now;
    for (const entry of entries.values()) {
      const { instanceId } = entry.task;
      if (entry.status !== "waiting" || count(instanceId) >= (limits.get(instanceId) ?? Infinity)) {
        continue;
      }
      entry.status = "running";
      entry.since = now;
      running.set(instanceId, count(instanceId) + 1);
    }
    for (const { task, state, status } of entries.values()) {
      if (status === "finishing") continue;
      const limit = limits.get(task.instanceId);
      const next: PoolTaskState = {
        status,
        waiting:
          status === "waiting" && limit !== undefined
            ? { running: count(task.instanceId), limit }
            : null,
        ending: pending !== null && takesAway(pending, task),
      };
      if (!sameState(yield* SubscriptionRef.get(state), next)) {
        yield* SubscriptionRef.set(state, next);
      }
    }
    yield* membership.reportTasks({ tasks: listed(), pendingChange: pending });
  });

  const close = (entry: Entry) =>
    SubscriptionRef.set(entry.state, { status: "ended", waiting: null, ending: false });

  const perform = (change: PoolPendingChange): Effect.Effect<void, ChangeError> => {
    switch (change.kind) {
      case "sharing":
        return membership.setSharedModels(change.models, change.taskLimits);
      case "off":
        return membership.setEnabled(false);
      case "leave":
        return membership.leave;
      case "remove_member":
        return membership.removeMember(change.environmentId);
      case "sign_out":
        return logins.logout(change.instanceId).pipe(Effect.asVoid);
    }
  };

  const ready = () => {
    const change = pending;
    return change !== null && ![...entries.values()].some(({ task }) => takesAway(change, task));
  };

  const applyPending = Effect.suspend(() => {
    const change = pending;
    if (change === null || !ready()) return Effect.void;
    return perform(change).pipe(
      // Nothing is left to change once this machine is out of the pool.
      Effect.catchTags({ PoolNotJoinedError: () => Effect.void }),
      Effect.andThen(setPending(null)),
      Effect.andThen(refresh),
      // It stays saved, and keeps refusing tasks, until it is applied or cancelled.
      Effect.catch((error) =>
        Effect.logError("Could not apply the agent pool's waiting change", error),
      ),
    );
  }).pipe(lock.withPermits(1), Effect.uninterruptible);

  // Applying ends sessions, whose closing releases tasks, so no release may wait for it.
  const applySoon = Effect.suspend(() =>
    ready() ? applyPending.pipe(Effect.forkIn(scope), Effect.asVoid) : Effect.void,
  );

  const release = (taskId: string) =>
    Effect.suspend(() => {
      // Checked without the lock: a change that stops tasks holds it while their sessions close.
      if (!entries.has(taskId)) return Effect.void;
      return Effect.gen(function* () {
        const entry = entries.get(taskId);
        if (entry === undefined) return;
        entries.delete(taskId);
        yield* close(entry);
        yield* refresh;
      }).pipe(lock.withPermits(1), Effect.andThen(applySoon));
    }).pipe(Effect.uninterruptible);

  const finish = Effect.fn("PoolTasks.finish")(
    function* (taskId: string, delivered: Effect.Effect<void>) {
      const entry = entries.get(taskId);
      if (entry === undefined || entry.status === "finishing") return;
      entry.status = "finishing";
      yield* close(entry);
      yield* refresh;
      yield* delivered.pipe(
        Effect.andThen(release(taskId)),
        Effect.interruptible,
        Effect.forkIn(scope),
      );
    },
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  const admit: PoolTasks["Service"]["admit"] = Effect.fn("PoolTasks.admit")(function* ({
    environmentId,
    instanceId,
    model,
    stop,
  }) {
    const taskId = yield* random.uuidV4().pipe(Effect.orDie);
    return yield* Effect.gen(function* () {
      const state = Option.getOrNull(yield* membership.state);
      const own = PoolMembership.activeMember(state, membership.self);
      const peer = PoolMembership.activeMember(state, environmentId);
      if (
        own === undefined ||
        peer === undefined ||
        own.off === true ||
        !own.sharedModels.some(
          (shared) => shared.instanceId === instanceId && shared.model === model,
        )
      ) {
        return yield* new PoolTaskRefusedError({ reason: "not_shared" });
      }
      const task = { taskId, instanceId, model, environmentId, machineLabel: peer.label };
      if (pending !== null && takesAway(pending, task)) {
        return yield* new PoolTaskRefusedError({ reason: "ending" });
      }
      const taskState = yield* SubscriptionRef.make<PoolTaskState>({
        status: "waiting",
        waiting: null,
        ending: false,
      });
      entries.set(taskId, {
        task,
        state: taskState,
        stop,
        status: "waiting",
        since: yield* DateTime.now,
      });
      yield* Effect.addFinalizer(() => release(taskId));
      yield* refresh;
      return {
        states: SubscriptionRef.changes(taskState).pipe(
          Stream.takeUntil(({ status }) => status === "ended"),
        ),
        finish: (delivered) => finish(taskId, delivered),
        release: release(taskId),
      } satisfies PoolTaskHandle;
    }).pipe(Effect.uninterruptible, lock.withPermits(1));
  });

  /** The part of a change that waits which takes nothing away: added models and the limits. */
  const shareNow = Effect.fnUntraced(function* (
    next: Extract<PoolPendingChange, { readonly kind: "sharing" }>,
  ) {
    const shared = (yield* self)?.sharedModels ?? [];
    const added = next.models.filter(
      ({ instanceId, model }) =>
        !shared.some((kept) => kept.instanceId === instanceId && kept.model === model),
    );
    yield* membership.setSharedModels([...shared, ...added], next.taskLimits);
  });

  const change: PoolTasks["Service"]["change"] = Effect.fn("PoolTasks.change")(
    function* (requested, whenBusy = "stop") {
      const next: PoolPendingChange =
        requested.kind === "sharing"
          ? { ...requested, taskLimits: requested.taskLimits ?? (yield* self)?.taskLimits ?? [] }
          : requested;
      const affected = [...entries].filter(([, { task }]) => takesAway(next, task));
      const tasks = listed().filter((task) => takesAway(next, task));
      const held = pending;
      // Saving again while a removal waits for these tasks doesn't ask about them a second time.
      const answered =
        held?.kind === "sharing" &&
        next.kind === "sharing" &&
        tasks.every((task) => takesAway(held, task));
      if (tasks.length > 0 && whenBusy === "ask" && !answered) {
        return { outcome: "busy" as const, tasks };
      }
      // With nothing to ask about, what is affected may still be sending a turn's last messages.
      if (affected.length > 0 && whenBusy !== "stop") {
        if (next.kind === "sharing") yield* shareNow(next);
        yield* setPending(next);
        yield* refresh;
        return { outcome: "waiting" as const, tasks };
      }
      for (const [taskId, entry] of affected) {
        entries.delete(taskId);
        yield* close(entry);
        // Before the change: the session has to end with this reason, not with what follows.
        if (entry.status !== "finishing") yield* entry.stop("not_shared");
      }
      yield* perform(next).pipe(Effect.ensuring(refresh));
      yield* setPending(null);
      yield* refresh;
      return { outcome: "done" as const, tasks: [] };
    },
    lock.withPermits(1),
    Effect.uninterruptible,
  );

  const cancelPendingChange = setPending(null).pipe(
    Effect.andThen(refresh),
    lock.withPermits(1),
    Effect.uninterruptible,
    Effect.withSpan("PoolTasks.cancelPendingChange"),
  );

  const enable = membership
    .setEnabled(true)
    .pipe(
      Effect.andThen(setPending(null)),
      Effect.andThen(refresh),
      lock.withPermits(1),
      Effect.uninterruptible,
      Effect.withSpan("PoolTasks.enable"),
    );

  const stopTask: PoolTasks["Service"]["stopTask"] = Effect.fn("PoolTasks.stopTask")(
    function* (taskId) {
      yield* Effect.gen(function* () {
        const entry = entries.get(taskId);
        if (entry === undefined || entry.status === "finishing") return;
        entries.delete(taskId);
        yield* close(entry);
        yield* entry.stop("stopped_by_host");
        yield* refresh;
      }).pipe(lock.withPermits(1), Effect.uninterruptible);
      yield* applySoon;
    },
  );

  // A change saved for one pool must not reach the next one.
  const dropWhenOutOfPool = membership.stateChanges.pipe(
    Stream.filter(Option.isNone),
    Stream.runForEach(() =>
      setPending(null).pipe(
        Effect.andThen(refresh),
        Effect.catch((error) => Effect.logWarning(error.message, error)),
        lock.withPermits(1),
      ),
    ),
  );

  yield* refresh.pipe(lock.withPermits(1));
  // No task outlives the server, so a saved change has nothing left to wait for.
  yield* forkParked(applyPending.pipe(Effect.andThen(dropWhenOutOfPool)));

  return PoolTasks.of({ admit, change, enable, cancelPendingChange, stopTask });
});

export const layer = Layer.effect(PoolTasks, make);
