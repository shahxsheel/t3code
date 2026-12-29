import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { makeSavedSessions } from "./savedSessions.ts";

it.live("no link an agent leaves in its saved sessions reaches the user's files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
    const root = path.join(base, "sessions");
    const project = path.join(root, "projects", "one");
    const own = path.join(base, "own");
    const secret = path.join(own, "secret.jsonl");
    yield* fileSystem.makeDirectory(project, { recursive: true });
    yield* fileSystem.makeDirectory(own);
    yield* fileSystem.writeFileString(secret, "secret");
    yield* fileSystem.writeFileString(path.join(project, "real.jsonl"), "saved");
    const saved = makeSavedSessions({ root, fileSystem, path });
    yield* saved.verify;
    assert.equal(yield* saved.fileSystem.readFileString(path.join(project, "real.jsonl")), "saved");

    yield* fileSystem.symlink(secret, path.join(project, "file.jsonl"));
    yield* fileSystem.symlink(own, path.join(root, "projects", "folder"));
    yield* Effect.flip(saved.verify);
    for (const target of [
      path.join(project, "file.jsonl"),
      path.join(root, "projects", "folder", "secret.jsonl"),
    ]) {
      yield* Effect.flip(saved.fileSystem.readFileString(target));
      yield* Effect.flip(saved.fileSystem.writeFileString(target, "changed"));
    }
    assert.equal(yield* fileSystem.readFileString(secret), "secret");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
