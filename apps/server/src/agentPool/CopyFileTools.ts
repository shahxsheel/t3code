// oxlint-disable effecttsgo/node-builtin-import -- search uses a bounded regex worker and descriptor-relative reads
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import {
  isBlockedPoolPath,
  closeEntry,
  fdChunks,
  hasCode,
  poolPath,
  PoolTree,
  isUnsafePoolPath,
} from "./PoolFilesystem.ts";
import { walk } from "./PoolSyncSession.ts";

export class CopyFileToolError extends Schema.TaggedError<CopyFileToolError>()(
  "CopyFileToolError",
  {
    reason: Schema.Literals([
      "outside_copy",
      "not_found",
      "not_a_file",
      "not_a_folder",
      "not_text",
      "invalid_pattern",
      "file_system",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "outside_copy":
        return "That path is outside the project.";
      case "not_found":
        return "Nothing exists at that path.";
      case "not_a_file":
        return "That path is not a file.";
      case "not_a_folder":
        return "That path is not a folder.";
      case "not_text":
        return "That file is not text.";
      case "invalid_pattern":
        return "That search pattern or glob isn't valid, or takes too long to match.";
      case "file_system":
        return "The project's copy could not be read.";
    }
  }
}

export const CopyReadInput = Schema.Struct({
  path: PoolRelativePath,
  /** The first line to return, from 1. */
  line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }))),
});
export type CopyReadInput = typeof CopyReadInput.Type;

export const CopyListInput = Schema.Struct({
  /** Left out for the project's folder. */
  path: Schema.optionalKey(PoolRelativePath),
});
export type CopyListInput = typeof CopyListInput.Type;

export const CopySearchInput = Schema.Struct({
  /** A regular expression, matched line by line. */
  pattern: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  path: Schema.optionalKey(PoolRelativePath),
  /** Only files whose path matches this glob. */
  glob: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type CopySearchInput = typeof CopySearchInput.Type;

/**
 * Runs outside the sandbox, so it checks for itself that the real path, links resolved, is inside
 * `root`. Agents reach it as MCP tools over loopback HTTP: the sandbox lets no MCP server start.
 */
export class CopyFileTools extends Context.Service<
  CopyFileTools,
  {
    readonly read: (
      root: string,
      input: CopyReadInput,
    ) => Effect.Effect<
      { readonly text: string; readonly totalLines: number; readonly truncated: boolean },
      CopyFileToolError
    >;
    readonly list: (
      root: string,
      input: CopyListInput,
    ) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<{
          readonly path: PoolRelativePath;
          readonly kind: "file" | "directory" | "link";
        }>;
        readonly truncated: boolean;
      },
      CopyFileToolError
    >;
    readonly search: (
      root: string,
      input: CopySearchInput,
    ) => Effect.Effect<
      {
        readonly matches: ReadonlyArray<{
          readonly path: PoolRelativePath;
          readonly line: number;
          readonly text: string;
        }>;
        readonly truncated: boolean;
      },
      CopyFileToolError
    >;
  }
>()("t3/agentPool/CopyFileTools") {}

const MAX_READ_CHARS = 128 * 1024;
const MAX_LIST_ENTRIES = 1_000;
const MAX_MATCHES = 200;
const MAX_MATCH_CHARS = 2_048;
const MAX_SEARCH_LINE_CHARS = 32 * 1024;
const MAX_SEARCH_BYTES = 128 * 1024 * 1024;
const MAX_SEARCH_FILES = 50_000;

/** Installed and built files, which can be most of a copy and would use up a search's limits. */
const SEARCHED_LAST = new Set([
  "node_modules",
  "vendor",
  ".venv",
  "venv",
  "target",
  "dist",
  "build",
  ".next",
  "__pycache__",
]);

async function* ownFilesFirst(tree: PoolTree, folder: PoolRelativePath | undefined) {
  const later: PoolRelativePath[] = [];
  yield* walk(tree, folder, {
    defer: (path, name) => SEARCHED_LAST.has(name) && later.push(path) > 0,
  });
  for (const path of later) yield* walk(tree, path);
}

function toolError(reason: CopyFileToolError["reason"]) {
  return new CopyFileToolError({ reason });
}

const isToolError = Schema.is(CopyFileToolError);

function copyIo<A>(work: (signal: AbortSignal) => Promise<A>) {
  return Effect.tryPromise({
    try: work,
    catch: (cause) => {
      if (isToolError(cause)) return cause;
      const reason =
        isUnsafePoolPath(cause) || isBlockedPoolPath(cause) || hasCode(cause, "ELOOP", "EMLINK")
          ? "outside_copy"
          : hasCode(cause, "ENOENT")
            ? "not_found"
            : "file_system";
      return new CopyFileToolError({ reason, cause });
    },
  }).pipe(Effect.uninterruptible);
}

function* openCopy(root: string) {
  return yield* Effect.acquireRelease(
    copyIo(async () => new PoolTree(root)),
    (tree) => Effect.sync(() => tree.close()),
  );
}

function resolveCopyPath(tree: PoolTree, requested: PoolRelativePath) {
  let path = poolPath(requested);
  for (let links = 0; links < 40; links++) {
    const parts = path.split("/");
    let next: PoolRelativePath | undefined;
    for (let index = 0; index < parts.length; index++) {
      const name = poolPath(parts.slice(0, index + 1).join("/"));
      const entry = tree.entry(name);
      closeEntry(entry);
      if (!entry) throw toolError("not_found");
      if (entry.kind === "link") {
        const rest = parts.slice(index + 1).join("/");
        const target = NodePath.isAbsolute(entry.target)
          ? NodePath.relative(tree.root, entry.target)
          : NodePath.join(NodePath.dirname(name), entry.target);
        const relative = NodePath.normalize(NodePath.join(target, rest));
        if (relative === ".") return undefined;
        next = poolPath(relative);
        break;
      }
      if (index < parts.length - 1 && entry.kind !== "directory") throw toolError("not_a_folder");
    }
    if (next === undefined) return path;
    path = next;
  }
  throw toolError("outside_copy");
}

async function* lines(fd: number, size: number, limit: number, signal: AbortSignal) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let line = "";
  let clipped = false;
  let hasTail = false;
  for await (const chunk of fdChunks(fd, size, 64 * 1024)) {
    signal.throwIfAborted();
    let data: string;
    try {
      data = decoder.decode(chunk, { stream: true });
      if (data.includes("\0")) throw toolError("not_text");
    } catch {
      throw toolError("not_text");
    }
    let start = 0;
    for (let end = data.indexOf("\n"); end !== -1; end = data.indexOf("\n", start)) {
      const room = limit - line.length;
      line += data.slice(start, Math.min(end, start + room));
      yield {
        text: line.endsWith("\r") ? line.slice(0, -1) : line,
        clipped: clipped || end - start > room,
      };
      line = "";
      clipped = false;
      start = end + 1;
    }
    const tail = data.length - start;
    const room = limit - line.length;
    line += data.slice(start, start + room);
    clipped ||= tail > room;
    if (data.length > 0) hasTail = !data.endsWith("\n");
  }
  try {
    decoder.decode();
  } catch {
    throw toolError("not_text");
  }
  if (hasTail) yield { text: line, clipped };
}

// A hostile expression or glob must not run on the server event loop. Only bounded text batches cross
// the worker boundary, and a batch that exhausts its time budget terminates the worker.
const regexWorkerSource = `
  const { parentPort, workerData } = require("node:worker_threads");
  const { matchesGlob } = require("node:path");
  let expression;
  try { expression = new RegExp(workerData.pattern, "u"); }
  catch { parentPort.postMessage(null); }
  if (expression) {
    parentPort.on("message", ({ lines, paths }) => parentPort.postMessage(
      lines ? lines.map(line => expression.test(line)) : paths.map(path => matchesGlob(path, workerData.glob))
    ));
    parentPort.postMessage(true);
  }
`;

function workerResult<A>(
  worker: NodeWorkerThreads.Worker,
  signal: AbortSignal,
  batch?: { readonly lines: ReadonlyArray<string> } | { readonly paths: ReadonlyArray<string> },
) {
  return new Promise<A>((resolve, reject) => {
    const finish = () => {
      deadline.removeEventListener("abort", fail);
      worker.off("message", reply);
      worker.off("error", fail);
      worker.off("exit", fail);
      signal.removeEventListener("abort", fail);
    };
    const reply = (value: A) => {
      finish();
      resolve(value);
    };
    const fail = () => {
      finish();
      reject(toolError("invalid_pattern"));
    };
    const deadline = AbortSignal.timeout(1_000);
    deadline.addEventListener("abort", fail, { once: true });
    worker.once("message", reply).once("error", fail).once("exit", fail);
    if (signal.aborted) fail();
    else {
      signal.addEventListener("abort", fail, { once: true });
      if (batch) worker.postMessage(batch, []);
    }
  });
}

const read = Effect.fn("CopyFileTools.read")(function* (root: string, input: CopyReadInput) {
  const tree = yield* openCopy(root);
  return yield* copyIo(async (signal) => {
    const relative = resolveCopyPath(tree, input.path);
    const entry = relative ? tree.entry(relative) : null;
    if (entry?.kind !== "file") throw toolError("not_a_file");
    const start = input.line ?? 1;
    const end = start + (input.limit ?? 200);
    let totalLines = 0;
    let text = "";
    let truncated = false;
    try {
      for await (const row of lines(entry.fd, Number(entry.stat.size), MAX_READ_CHARS, signal)) {
        totalLines++;
        if (totalLines < start) continue;
        if (totalLines >= end || text.length >= MAX_READ_CHARS) {
          truncated = true;
          continue;
        }
        const prefix = totalLines > start ? "\n" : "";
        const available = MAX_READ_CHARS - text.length;
        const output = prefix + row.text;
        text += output.slice(0, available);
        truncated ||= row.clipped || output.length > available;
      }
      return { text, totalLines, truncated };
    } finally {
      closeEntry(entry);
    }
  });
}, Effect.scoped);

const list = Effect.fn("CopyFileTools.list")(function* (root: string, input: CopyListInput) {
  const tree = yield* openCopy(root);
  return yield* copyIo(async () => {
    const folder = input.path ? resolveCopyPath(tree, input.path) : undefined;
    const parent = folder ? tree.entry(folder) : null;
    closeEntry(parent);
    if (folder && parent?.kind !== "directory") throw toolError("not_a_folder");
    const entries: Array<{ path: PoolRelativePath; kind: "file" | "directory" | "link" }> = [];
    let truncated = false;
    for (const name of tree.list(folder)) {
      if (entries.length === MAX_LIST_ENTRIES) {
        truncated = true;
        break;
      }
      const child = tree.entry(poolPath(folder ? `${folder}/${name}` : name));
      closeEntry(child);
      if (!child || child.kind === "special") continue;
      entries.push({
        path: poolPath(input.path ? `${input.path}/${name}` : name),
        kind: child.kind,
      });
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    return { entries, truncated };
  });
}, Effect.scoped);

const search = Effect.fn("CopyFileTools.search")(function* (root: string, input: CopySearchInput) {
  const tree = yield* openCopy(root);
  return yield* copyIo(async (signal) => {
    const target = input.path ? resolveCopyPath(tree, input.path) : undefined;
    const node = target ? tree.entry(target) : null;
    closeEntry(node);
    const paths = target && node?.kind === "file" ? [target] : ownFilesFirst(tree, target);
    const worker = new NodeWorkerThreads.Worker(regexWorkerSource, {
      eval: true,
      workerData: { pattern: input.pattern, glob: input.glob },
      resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8 },
    });
    const matches: Array<{ path: PoolRelativePath; line: number; text: string }> = [];
    let truncated = false;
    let remaining = MAX_SEARCH_BYTES;
    let visited = 0;
    try {
      if (!(await workerResult<true | null>(worker, signal))) throw toolError("invalid_pattern");
      const wanted = async function* () {
        let batch: PoolRelativePath[] = [];
        const matching = async function* () {
          if (batch.length === 0) return;
          const matched = await workerResult<boolean[]>(worker, signal, { paths: batch });
          for (const [index, path] of batch.entries()) if (matched[index]) yield path;
          batch = [];
        };
        for await (const path of paths) {
          if (!input.glob) yield path;
          else if (batch.push(path) === 256) yield* matching();
        }
        yield* matching();
      };
      for await (const path of wanted()) {
        signal.throwIfAborted();
        if (++visited > MAX_SEARCH_FILES || remaining <= 0 || matches.length >= MAX_MATCHES) {
          truncated = true;
          break;
        }
        const file = tree.entry(path);
        if (file?.kind !== "file") continue;
        try {
          const size = Number(file.stat.size);
          if (size > remaining) {
            truncated = true;
            continue;
          }
          remaining -= size;
          const results: typeof matches = [];
          let batch: Array<{ line: number; text: string }> = [];
          const matchBatch = async () => {
            const selected = await workerResult<boolean[]>(worker, signal, {
              lines: batch.map(({ text }) => text),
            });
            for (const [index, match] of selected.entries()) {
              if (!match) continue;
              const { line, text } = batch[index]!;
              if (results.length + matches.length >= MAX_MATCHES) {
                truncated = true;
                break;
              }
              truncated ||= text.length > MAX_MATCH_CHARS;
              results.push({ path, line, text: text.slice(0, MAX_MATCH_CHARS) });
            }
            batch = [];
          };
          let line = 0;
          for await (const row of lines(file.fd, size, MAX_SEARCH_LINE_CHARS, signal)) {
            line++;
            if (row.clipped) {
              truncated = true;
              continue;
            }
            batch.push({ line, text: row.text });
            if (batch.length === 32) await matchBatch();
            if (matches.length + results.length >= MAX_MATCHES) {
              truncated = true;
              break;
            }
          }
          if (batch.length > 0) await matchBatch();
          for (const result of results) matches.push(result);
        } catch (error) {
          if (!isToolError(error) || error.reason !== "not_text") throw error;
        } finally {
          closeEntry(file);
        }
      }
      return { matches, truncated };
    } finally {
      await worker.terminate();
    }
  });
}, Effect.scoped);

export const layer = Layer.succeed(CopyFileTools, CopyFileTools.of({ read, list, search }));
