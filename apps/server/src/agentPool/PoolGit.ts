// oxlint-disable effecttsgo/node-builtin-import -- filesystem paths and immutable merge inputs stay on the host
import * as NodeFSP from "node:fs/promises";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import type { PoolFile } from "@t3tools/contracts/agentPoolWire";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { isGitName, isStagingName, poolPath } from "./PoolFilesystem.ts";
import type { PoolBlobs } from "./PoolSnapshot.ts";

const MAX_GIT_LIST_BYTES = 64 * 1024 * 1024;
const MAX_MERGE_BYTES = 4 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class PoolGitError extends Schema.TaggedError<PoolGitError>()("PoolGitError", {
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

interface LineEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function editsFromGit(diff: string, text: string) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits: LineEdit[] = [];
  for (const hunk of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const previous = Number(hunk[2] ?? 1);
    const next = Number(hunk[4] ?? 1);
    const start = Number(hunk[1]) - (previous === 0 ? 0 : 1);
    const nextStart = Number(hunk[3]) - (next === 0 ? 0 : 1);
    edits.push({
      start,
      end: start + previous,
      replacement: lines.slice(nextStart, nextStart + next).join(""),
    });
  }
  return edits;
}

function mergeLineEdits(base: string, project: LineEdit[], agent: LineEdit[]) {
  const lines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits = [...project, ...agent].sort((a, b) => a.start - b.start || a.end - b.end);
  const output: string[] = [];
  let previous: LineEdit | undefined;
  let cursor = 0;
  for (const edit of edits) {
    if (previous?.start === edit.start && previous.end === edit.end) {
      if (previous.replacement !== edit.replacement) return null;
      continue;
    }
    if (edit.start < cursor) return null;
    output.push(lines.slice(cursor, edit.start).join(""), edit.replacement);
    cursor = edit.end;
    previous = edit;
  }
  output.push(lines.slice(cursor).join(""));
  return output.join("");
}

export function poolGit(vcs: VcsProcess.VcsProcess["Service"]) {
  const run = Effect.fn("ProjectSync.git")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly gitDir?: string;
      readonly isolated?: boolean;
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
    } = {},
  ) {
    return yield* vcs.run({
      operation: "ProjectSync.git",
      command: "git",
      args: [
        ...VcsProcess.WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.quotePath=false",
        "-c",
        "submodule.recurse=false",
        ...(options.gitDir ? [`--git-dir=${options.gitDir}`, `--work-tree=${cwd}`] : []),
        ...args,
      ],
      cwd,
      env:
        options.isolated || options.gitDir
          ? { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0" }
          : {},
      allowNonZeroExit: true,
      maxOutputBytes: options.maxOutputBytes ?? MAX_GIT_LIST_BYTES,
      timeoutMs: 30_000,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
  });

  // Git's NUL framing keeps whitespace and newlines in paths.
  const paths = Effect.fnUntraced(function* (
    root: string,
    mode: "visible" | "ignored" | "ignoredEntries",
    gitDir?: string,
    pathspecs: ReadonlyArray<PoolRelativePath> = [],
  ) {
    const result = yield* run(
      root,
      [
        "ls-files",
        "-z",
        "--others",
        "--exclude-standard",
        ...(mode === "visible" ? ["--cached"] : ["--ignored"]),
        ...(mode === "ignoredEntries" ? ["--directory"] : []),
        "--",
        ...pathspecs.map((path) => `:(literal)${path}`),
      ],
      gitDir ? { gitDir } : {},
    );
    if (result.exitCode !== 0 || result.stdoutTruncated || result.stdoutInvalidUtf8) {
      return yield* new PoolGitError({});
    }
    return yield* Effect.try({
      try: () =>
        result.stdout
          .split("\0")
          .filter(Boolean)
          .flatMap((raw) => {
            const path = raw.endsWith("/") ? raw.slice(0, -1) : raw;
            if (path.split("/").some((name) => isGitName(name) || isStagingName(name))) return [];
            return [{ path: poolPath(path), directory: raw.endsWith("/") }];
          }),
      catch: (cause) => new PoolGitError({ cause }),
    });
  });

  const ignored = Effect.fnUntraced(function* (
    root: string,
    paths: ReadonlyArray<PoolRelativePath>,
    gitDir?: string,
  ) {
    const ignored = new Set<PoolRelativePath>();
    for (let start = 0; start < paths.length; start += 500) {
      const chunk = paths.slice(start, start + 500);
      const result = yield* run(root, ["check-ignore", "-z", "--stdin"], {
        ...(gitDir ? { gitDir } : {}),
        stdin: chunk.map((path) => `./${path}\0`).join(""),
      });
      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new PoolGitError({});
      }
      for (const raw of result.stdout.split("\0").filter(Boolean)) {
        ignored.add(poolPath(raw.slice(2)));
      }
    }
    return ignored;
  });

  const merge = Effect.fn("ProjectSync.mergeText")(function* (
    cwd: string,
    blobs: PoolBlobs,
    base: PoolFile | null,
    project: PoolFile | null,
    agent: PoolFile | null,
  ) {
    if (base?.type !== "file" || project?.type !== "file" || agent?.type !== "file") return null;
    if (Math.max(base.size, project.size, agent.size) > MAX_MERGE_BYTES) return null;
    const inputs = [project, base, agent].map(({ hash }) => blobs.path(hash));
    const contents = yield* Effect.promise(async () => {
      try {
        const text: string[] = [];
        for (const file of inputs) {
          const bytes = await NodeFSP.readFile(file);
          if (bytes.includes(0)) return null;
          text.push(utf8.decode(bytes));
        }
        return text;
      } catch {
        return null;
      }
    });
    if (!contents) return null;
    const executable =
      project.executable === base.executable ? agent.executable : project.executable;
    if (project.hash === agent.hash || agent.hash === base.hash) return { ...project, executable };
    if (project.hash === base.hash) return { ...agent, executable };

    const diff = (variant: number) =>
      run(
        cwd,
        [
          "diff",
          "--no-index",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=0",
          "--text",
          "--no-color",
          "--",
          inputs[1]!,
          inputs[variant]!,
        ],
        { isolated: true, maxOutputBytes: MAX_MERGE_BYTES * 3 },
      ).pipe(Effect.option);
    const [projectDiff, agentDiff] = yield* Effect.all([diff(0), diff(2)], { concurrency: 2 });
    if (projectDiff._tag === "None" || agentDiff._tag === "None") return null;
    for (const result of [projectDiff.value, agentDiff.value]) {
      if (result.exitCode !== 1 || result.stdoutTruncated || result.stdoutInvalidUtf8) return null;
    }
    const projectEdits = editsFromGit(projectDiff.value.stdout, contents[0]!);
    const agentEdits = editsFromGit(agentDiff.value.stdout, contents[2]!);
    if (projectEdits.length === 0 || agentEdits.length === 0) return null;
    const merged = mergeLineEdits(contents[1]!, projectEdits, agentEdits);
    if (merged === null) return null;
    return yield* Effect.tryPromise({
      try: () => blobs.store(Buffer.from(merged), executable),
      catch: (cause) => new PoolGitError({ cause }),
    });
  });

  return { run, paths, ignored, merge };
}

export type PoolGit = ReturnType<typeof poolGit>;
