import { assert, it } from "@effect/vitest";

import { makePoolPaths } from "./poolPaths.ts";

const folders = {
  state: ["/home/bo/.t3/userdata"],
  home: "/home/bo",
  temporary: "/private/var/folders/x1/T/t3-pool-sandbox-",
};
const paths = makePoolPaths({
  copyRoot: "/b/copies/1/work",
  projectRoot: "/work/app",
  folders,
});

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

it("keeps the sharing machine's other folders to itself, under any spelling", () => {
  const shown = paths.toProject({
    home: "HOME=/var/folders/x1/T/t3-pool-sandbox-aB3/home-9/.claude",
    real: "/private/var/folders/x1/T/t3-pool-sandbox-zz9/tmp",
    json: String.raw`{"path":"\/home\/bo\/.t3\/userdata\/agent-pool\/agents"}`,
    dashed: ".claude/projects/-home-bo--t3-userdata-agent-pool-copies-1/a.jsonl",
    user: "/home/bo/.local/bin, not /home/bob or /home/bo.old",
  });
  assert.deepEqual(shown, {
    home: "HOME=/agent-private/home-9/.claude",
    real: "/agent-private/tmp",
    json: String.raw`{"path":"\/agent-private\/agents"}`,
    dashed: ".claude/projects/-agent-private-copies-1/a.jsonl",
    user: "/agent-private/.local/bin, not /home/bob or /home/bo.old",
  });
});

it("leaves a shared home folder alone, except where the pool keeps its files", () => {
  const same = makePoolPaths({ projectRoot: "/home/bo/app", folders });
  assert.equal(
    same.toProject("/home/bo/.cargo /home/bo/.t3/userdata/agent-pool/agents"),
    "/home/bo/.cargo /agent-private/agents",
  );
});

it("holds back the start of a private folder, and answers to what was shown get the real text", () => {
  assert.equal(paths.withoutPartialPath("in /home/b"), "in ");
  assert.equal(paths.withoutPartialPath("in /var/folders/x1/T/t3-po"), "in ");
  assert.equal(paths.withoutPartialPath("in /home/bobby"), "in /home/bobby");
  paths.keep(["Delete /home/bo/x?"]);
  assert.deepEqual(paths.toCopy<Record<string, string>>({ "Delete /agent-private/x?": "yes" }), {
    "Delete /home/bo/x?": "yes",
  });
});
