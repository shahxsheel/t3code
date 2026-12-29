import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { makeRunTools } from "./projectTools.ts";

it.effect("refuses a new command while 32 are already running", () =>
  Effect.gen(function* () {
    const tools = yield* makeRunTools({
      copyRoot: "/copy",
      run: () => Stream.never,
    });
    const run = tools.find((tool) => tool.name === "run_command")!;
    for (let index = 0; index < 32; index += 1) {
      yield* run.call({ command: `sleep ${index}`, wait_seconds: 0 });
    }
    const refused = yield* run.call({ command: "sleep 32", wait_seconds: 0 }).pipe(Effect.exit);
    expect(refused._tag).toBe("Failure");
    if (refused._tag === "Failure") {
      expect(String(refused.cause)).toMatch(/stop|wait/i);
    }
  }).pipe(Effect.scoped),
);

it.effect("cuts long command output between characters, not through one", () =>
  Effect.gen(function* () {
    const tools = yield* makeRunTools({
      copyRoot: "/copy",
      run: () =>
        Stream.make(
          { type: "output" as const, stream: "stdout" as const, text: `${"😀".repeat(20_000)}a` },
          { type: "exited" as const, exitCode: 0 },
        ),
    });
    const run = tools.find((tool) => tool.name === "run_command")!;

    const report = yield* run.call({ command: "cat emoji" });

    // A lone half of a character makes the model's API reject the whole request.
    expect(report.isWellFormed()).toBe(true);
  }).pipe(Effect.scoped),
);
