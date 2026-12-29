import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ProviderSessionId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderAdapterEvent } from "@t3tools/provider-core/server/ProviderAdapter";
import { PoolCommandError } from "@t3tools/contracts/agentPoolWire";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makePooledCommands } from "./pooledCommands.ts";

const driver = ProviderDriverKind.make("agentPool");
const turnItem = Schema.decodeUnknownSync(Schema.toType(OrchestrationV2TurnItem));
const runTool = (id: string, command: string, cwd?: string): ProviderAdapterEvent => ({
  type: "turn_item.updated",
  driver,
  turnItem: turnItem({
    id,
    threadId: "thread",
    runId: "run",
    nodeId: "node",
    providerThreadId: "provider-thread",
    providerTurnId: "provider-turn",
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "running",
    title: null,
    startedAt: DateTime.makeUnsafe(0),
    completedAt: null,
    updatedAt: DateTime.makeUnsafe(0),
    type: "dynamic_tool",
    toolName: "mcp__t3-project__run_command",
    input: cwd === undefined ? { command } : { command, cwd },
  }),
});

it.effect("in Ask first, a command runs only once the user accepts it", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<ProviderAdapterEvent>();
    const ran: Array<string> = [];
    const commands = yield* makePooledCommands({
      driver,
      providerSessionId: ProviderSessionId.make("session"),
      emit: (event) => Queue.offerUnsafe(events, event),
      isActive: () => true,
      turnActive: () => true,
      currentRun: () => "run",
      projectRoot: "/project",
      asksFirst: () => true,
      stopTurn: Effect.void,
      execute: ({ command, approve }) =>
        Stream.unwrap(
          Effect.gen(function* () {
            if (!(yield* approve)) return Stream.fail(new PoolCommandError({ reason: "declined" }));
            ran.push(command);
            return Stream.succeed({ type: "exited" as const, exitCode: 0 });
          }),
        ),
    });
    const answered = Effect.fnUntraced(function* (command: string, decision: "accept" | "decline") {
      commands.show(runTool(command, command));
      const running = yield* commands
        .run({ command, cwd: null })
        .pipe(Stream.runDrain, Effect.exit, Effect.forkScoped);
      const asked = yield* Stream.fromQueue(events).pipe(
        Stream.filterMap((event) =>
          event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
            ? Result.succeed(event.runtimeRequest.id)
            : Result.failVoid,
        ),
        Stream.runHead,
      );
      assert.notInclude(ran, command);
      assert.equal(asked._tag, "Some");
      if (asked._tag === "Some") assert.isTrue(commands.answer(asked.value, decision));
      return yield* Fiber.join(running);
    });
    assert.equal((yield* answered("make", "accept"))._tag, "Success");
    assert.equal((yield* answered("rm -rf .", "decline"))._tag, "Failure");
    assert.deepEqual(ran, ["make"]);
    assert.isFalse(commands.isRunning());
  }).pipe(
    Effect.scoped,
    Effect.provide(IdAllocator.layer.pipe(Layer.provideMerge(NodeCrypto.layer))),
  ),
);

it.effect("pairs identical commands with the folder they ran in", () =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<ProviderAdapterEvent>();
    const commands = yield* makePooledCommands({
      driver,
      providerSessionId: ProviderSessionId.make("session"),
      emit: (event) => Queue.offerUnsafe(events, event),
      isActive: () => true,
      turnActive: () => true,
      currentRun: () => "run",
      projectRoot: "/project",
      asksFirst: () => false,
      stopTurn: Effect.void,
      execute: ({ cwd }) =>
        Stream.make(
          { type: "output" as const, stream: "stdout" as const, text: cwd ?? "root" },
          { type: "exited" as const, exitCode: 0 },
        ),
    });
    commands.show(runTool("row-a", "pwd", "a"));
    commands.show(runTool("row-b", "pwd", "b"));
    yield* commands.run({ command: "pwd", cwd: "b" }).pipe(Stream.runDrain);
    yield* commands.run({ command: "pwd", cwd: "a" }).pipe(Stream.runDrain);
    const outputs = new Map<string, string>();
    let event = yield* Queue.poll(events);
    while (event._tag === "Some") {
      if (
        event.value.type === "turn_item.updated" &&
        event.value.turnItem.type === "command_execution"
      ) {
        outputs.set(event.value.turnItem.id, event.value.turnItem.output ?? "");
      }
      event = yield* Queue.poll(events);
    }
    assert.equal(outputs.get("row-a"), "a");
    assert.equal(outputs.get("row-b"), "b");
  }).pipe(
    Effect.scoped,
    Effect.provide(IdAllocator.layer.pipe(Layer.provideMerge(NodeCrypto.layer))),
  ),
);

it.effect("refuses a command when this session has no active turn", () =>
  Effect.gen(function* () {
    const ran: Array<string> = [];
    const commands = yield* makePooledCommands({
      driver,
      providerSessionId: ProviderSessionId.make("session"),
      emit: () => undefined,
      isActive: () => true,
      turnActive: () => false,
      currentRun: () => undefined,
      projectRoot: "/project",
      asksFirst: () => false,
      stopTurn: Effect.void,
      execute: ({ command }) =>
        Stream.sync(() => {
          ran.push(command);
          return { type: "exited" as const, exitCode: 0 };
        }),
    });
    const refused = yield* commands
      .run({ command: "make", cwd: null })
      .pipe(Stream.runDrain, Effect.exit);
    assert.equal(refused._tag, "Failure");
    assert.deepEqual(ran, []);
  }).pipe(
    Effect.scoped,
    Effect.provide(IdAllocator.layer.pipe(Layer.provideMerge(NodeCrypto.layer))),
  ),
);

it.effect("Stop ends commands of the stopped turn and leaves earlier ones running", () =>
  Effect.gen(function* () {
    let run = "run-1";
    let active = true;
    const started = yield* Queue.unbounded<string>();
    const commands = yield* makePooledCommands({
      driver,
      providerSessionId: ProviderSessionId.make("session"),
      emit: () => undefined,
      isActive: () => true,
      turnActive: () => active,
      currentRun: () => run,
      projectRoot: "/project",
      asksFirst: () => false,
      stopTurn: Effect.void,
      execute: ({ command }) =>
        Stream.unwrap(Queue.offer(started, command).pipe(Effect.as(Stream.never))),
    });
    const earlier = yield* commands
      .run({ command: "serve", cwd: null })
      .pipe(Stream.runDrain, Effect.exit, Effect.forkScoped);
    assert.equal(yield* Queue.take(started), "serve");
    active = false;
    run = "run-2";
    active = true;
    const current = yield* commands
      .run({ command: "test", cwd: null })
      .pipe(Stream.runDrain, Effect.exit, Effect.forkScoped);
    assert.equal(yield* Queue.take(started), "test");
    active = false;
    commands.stopTurn("run-2");
    yield* Fiber.join(current);
    assert.isTrue(commands.isRunning());
    commands.stopTurn("run-1");
    yield* Fiber.join(earlier);
    assert.isFalse(commands.isRunning());
  }).pipe(
    Effect.scoped,
    Effect.provide(IdAllocator.layer.pipe(Layer.provideMerge(NodeCrypto.layer))),
  ),
);
