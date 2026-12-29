import { assert, it } from "@effect/vitest";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  ProviderAdapterEvent,
  ProviderAdapterProtocolError,
  ProviderAdapterThreadInUseError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  decodeProviderError,
  decodeProviderEvent,
  encodeProviderError,
  encodeProviderEvent,
} from "./providerWire.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const event = Schema.decodeUnknownSync(Schema.toType(ProviderAdapterEvent));

it.effect("provider events survive JSON without their functions", () =>
  Effect.gen(function* () {
    const output = {
      type: "command_output.delta",
      driver,
      threadId: "thread",
      itemId: "item",
      chunk: "ok",
    };
    const terminal = event({
      type: "turn.terminal",
      driver,
      providerThreadId: "provider-thread",
      providerTurnId: "provider-turn",
      runOrdinal: 1,
      failureItemOrdinal: 1,
      status: "failed",
      failure: { class: "transport_error", message: "Lost", code: null, retryable: true },
      retryStartedAt: DateTime.makeUnsafe("2026-12-27T10:00:00.000Z"),
      threadDisposition: "reusable",
    });
    const overJson = (sent: ProviderAdapterEvent) =>
      encodeProviderEvent(sent).pipe(
        Effect.flatMap((wire) => decodeProviderEvent(JSON.parse(JSON.stringify(wire)))),
      );

    assert.deepEqual(yield* overJson(event({ ...output, snapshot: () => "ok" })), event(output));
    assert.deepEqual(yield* overJson(terminal), terminal);
  }),
);

it.effect("provider errors keep what callers branch on and leave the rest behind", () =>
  Effect.gen(function* () {
    const wire = encodeProviderError(
      new ProviderAdapterProtocolError({
        driver,
        detail: "The last turn is still running",
        reason: "previous_turn_active",
        cause: new Error("private cause"),
        payload: { token: "private payload" },
      }),
    );
    assert.notInclude(JSON.stringify(wire), "private");
    const received = yield* decodeProviderError(wire);
    assert(received._tag === "ProviderAdapterProtocolError");
    assert.strictEqual(received.reason, "previous_turn_active");

    const inUse = yield* decodeProviderError(
      encodeProviderError(
        new ProviderAdapterThreadInUseError({
          driver,
          providerThreadId: ProviderThreadId.make("provider-thread"),
          detail: "Open elsewhere",
          cause: new Error("private cause"),
        }),
      ),
    );
    assert.strictEqual(inUse._tag, "ProviderAdapterThreadInUseError");
  }),
);
