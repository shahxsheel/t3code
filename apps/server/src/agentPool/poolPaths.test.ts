import { assert, it } from "@effect/vitest";

import { makePoolPaths } from "./poolPaths.ts";

const paths = makePoolPaths({ copyRoot: "/b/copies/1/work", projectRoot: "/work/app" });

it("never shows one machine's folder to the other", () => {
  const event = {
    text: "Wrote /b/copies/1/work/src/a.ts",
    changes: { "/b/copies/1/work/b.ts": { path: "/b/copies/1/work/b.ts" } },
  };
  const shown: unknown = paths.toProject(event);
  assert.deepEqual(shown, {
    text: "Wrote /work/app/src/a.ts",
    changes: { "/work/app/b.ts": { path: "/work/app/b.ts" } },
  });
  assert.deepEqual(paths.toCopy(shown), event);
  // Half of the folder's name is still that machine's folder.
  assert.equal(paths.withoutPartialPath("See /b/copies/1/wo"), "See ");
});

it("leaves folders that only start like the project alone", () => {
  for (const text of [
    "/work/app-2/a",
    "/work/app.old/a",
    "/home/work/app/a",
    "/work/application",
  ]) {
    assert.equal(paths.toCopy(text), text);
  }
  assert.equal(paths.toCopy("cd /work/app."), "cd /b/copies/1/work.");
});
