import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

/** Far above any real conversation, so only a runaway or hostile agent gets there. */
const MAX_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 50_000;

/**
 * A copy's saved sessions, which T3 reads back outside the sandbox. The agent can write anything
 * there: a link would have T3 read, or on a rollback write, the user's own files for it.
 */
export const makeSavedSessions = (input: {
  /** With links resolved. */
  readonly root: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) => {
  const { root, fileSystem, path } = input;
  const refused = (pathOrDescriptor: string, description: string) =>
    Effect.fail(
      PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "savedSessions",
        pathOrDescriptor,
        description,
      }),
    );

  /** Passes a path outside the folder, and one that doesn't exist yet in a folder that does. */
  const check = Effect.fnUntraced(function* (given: string) {
    const target = path.resolve(given);
    if (target === root || !target.startsWith(root + path.sep)) return;
    const parent = path.dirname(target);
    const real = yield* fileSystem
      .realPath(parent)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(parent)));
    const info = yield* fileSystem
      .lstat(target)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
    if (real !== parent || info?.type === "SymbolicLink") {
      return yield* refused(target, "Saved sessions can't hold links.");
    }
    if (Number(info?.size ?? 0) > MAX_BYTES) {
      return yield* refused(target, "This saved session is too large to read.");
    }
  });
  const checked =
    <Rest extends ReadonlyArray<unknown>, A, R>(
      call: (target: string, ...rest: Rest) => Effect.Effect<A, PlatformError.PlatformError, R>,
    ) =>
    (target: string, ...rest: Rest) =>
      Effect.andThen(check(target), call(target, ...rest));
  const checkedPair =
    <Rest extends ReadonlyArray<unknown>, A, R>(
      call: (
        from: string,
        to: string,
        ...rest: Rest
      ) => Effect.Effect<A, PlatformError.PlatformError, R>,
    ) =>
    (from: string, to: string, ...rest: Rest) =>
      Effect.andThen(Effect.andThen(check(from), check(to)), call(from, to, ...rest));

  return {
    /** Before a library reads the folder by itself. */
    verify: Effect.gen(function* () {
      const folders = [root];
      let bytes = 0;
      let entries = 0;
      for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
        for (const entry of yield* fileSystem.readDirectoryEntries(folder)) {
          const target = path.join(folder, entry.name);
          entries += 1;
          if (entry.type === "Directory") folders.push(target);
          else if (entry.type === "File") bytes += Number((yield* fileSystem.lstat(target)).size);
          else return yield* refused(target, "Saved sessions can only hold files and folders.");
          if (bytes > MAX_BYTES || entries > MAX_ENTRIES) {
            return yield* refused(root, "The saved sessions are too large to read.");
          }
        }
      }
    }).pipe(Effect.withSpan("savedSessions.verify")),
    fileSystem: {
      ...fileSystem,
      copy: checkedPair(fileSystem.copy),
      copyFile: checkedPair(fileSystem.copyFile),
      link: checkedPair(fileSystem.link),
      rename: checkedPair(fileSystem.rename),
      open: checked(fileSystem.open),
      makeDirectory: checked(fileSystem.makeDirectory),
      readDirectory: checked(fileSystem.readDirectory),
      readDirectoryEntries: checked(fileSystem.readDirectoryEntries),
      readFile: checked(fileSystem.readFile),
      readFileString: checked(fileSystem.readFileString),
      remove: checked(fileSystem.remove),
      stat: checked(fileSystem.stat),
      stream: (target, options) =>
        Stream.unwrap(Effect.as(check(target), fileSystem.stream(target, options))),
      writeFile: checked(fileSystem.writeFile),
      writeFileString: checked(fileSystem.writeFileString),
    } satisfies FileSystem.FileSystem,
  };
};
