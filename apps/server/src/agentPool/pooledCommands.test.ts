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
const runTool = (id: string, command: string): ProviderAdapterEvent => ({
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
    input: { command },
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
