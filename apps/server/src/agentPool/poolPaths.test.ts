// oxlint-disable effecttsgo/node-builtin-import -- the check follows real links.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { patchCheckTool } from "./agents/codexPatchHook.ts";
import { landsInside, makePoolPaths } from "./poolPaths.ts";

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

it("refuses a path that reaches outside the writable folders", () => {
  const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pool-paths-"));
  try {
    const copy = NodePath.join(base, "copy");
    NodeFS.mkdirSync(NodePath.join(copy, "src"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(base, "login"), "");
    NodeFS.symlinkSync(base, NodePath.join(copy, "up"));
    NodeFS.symlinkSync("../login", NodePath.join(copy, "login"));
    NodeFS.symlinkSync("../gone", NodePath.join(copy, "dangling"));
    NodeFS.symlinkSync("src", NodePath.join(copy, "alias"));
    NodeFS.symlinkSync("copy/src", NodePath.join(base, "into"));
    // A folder that's gone takes nothing with it.
    const folders = [copy, NodePath.join(base, "gone-temporary")];
    for (const path of ["src/a", "new/deep/a", "alias/a", "up/copy/a"]) {
      assert.isTrue(landsInside(`${copy}/${path}`, folders), path);
    }
    for (const path of ["up/login", "login", "dangling", "up", "../login", "src/a/", "."]) {
      assert.isFalse(landsInside(`${copy}/${path}`, folders), path);
    }
    // Reaching inside by a way that isn't the folder's name.
    assert.isFalse(landsInside(NodePath.join(base, "into/a"), folders));
    assert.isFalse(landsInside("src/a", folders));
    assert.isFalse(landsInside(NodePath.join(base, "login"), folders));
  } finally {
    NodeFS.rmSync(base, { recursive: true, force: true });
  }
});

// The hook's check, which has to hold when Codex applies a patch without asking.
it.effect("refuses a patch whose files it can't place inside the project", () =>
  Effect.gen(function* () {
    const copy = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-pool-patch-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(copy, { recursive: true, force: true })),
    );
    const tool = patchCheckTool(new Set([copy]));
    const check = (...lines: ReadonlyArray<string>) =>
      tool.call({ patch: ["*** Begin Patch", ...lines, "*** End Patch"].join("\n"), cwd: copy });
    // A header's own text inside an update is the file's.
    for (const lines of [
      ["*** Add File: a", "+x/"],
      [`*** Update File: ${copy}/a`, "*** Move to: b", "@@", " *** Add File: /etc/x"],
    ]) {
      assert.equal(yield* check(...lines), "{}", lines.join());
    }
    for (const lines of [
      ["*** Add File: ../x"],
      ["\u0085*** Delete File: /etc/x "],
      ["*** Update File: a", "*** Move to: /etc/x"],
      // Codex would show this as one new file, and ask nothing about the move.
      ["*** Update File: a", "*** Move to: b", `*** Add File: ${copy}/a/`],
      ["*** Environment ID: other", "*** Add File: a"],
      ["*** Rename File: a"],
      [],
    ]) {
      assert.include(yield* check(...lines), "block", lines.join());
    }
    assert.include(yield* tool.call({ patch: "*** Add File: a" }), "block");
  }),
);
