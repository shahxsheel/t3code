import { PoolRelativePath, type PoolSetupEntry } from "@t3tools/contracts/agentPool";
import {
  MAX_POOL_COMMAND_CHARS,
  type PoolCommandError,
  type PoolCommandEvent,
} from "@t3tools/contracts/agentPoolWire";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  CopyFileTools,
  type CopyFileToolError,
  CopyListInput,
  CopyReadInput,
  CopySearchInput,
} from "./CopyFileTools.ts";
import type { PoolSessionEndedError } from "./PoolConnection.ts";

/** The MCP server the pool gives every agent, next to those that run on the project's machine. */
export const PROJECT_SERVER = "t3-project";
export const RUN_TOOL = "run_command";
export const RUN_TOOLS = [RUN_TOOL, "read_command_output", "stop_command"] as const;

/** What the agent hears of a command's output at once, and what is kept until it asks. */
const MAX_OUTPUT_CHARS = 30_000;
const MAX_KEPT_CHARS = 256 * 1024;
const DEFAULT_WAIT_SECONDS = 120;
const MAX_WAIT_SECONDS = 600;
/** Commands the agent left running. The oldest finished ones are forgotten first. */
const MAX_COMMANDS = 32;
const MAX_RUNNING_COMMANDS = 32;

/** The last `max` characters, never starting with the second half of one. */
export const tailOf = (text: string, max: number) => {
  if (text.length <= max) return text;
  const start = text.length - max;
  return text.slice(splitsSurrogatePair(text, start) ? start + 1 : start);
};

const waitSeconds = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_WAIT_SECONDS }));
const decodeFolder = Schema.decodeOption(PoolRelativePath);
const CommandId = Schema.String.annotate({ description: "The id run_command returned." });

const RunInput = Schema.Struct({
  command: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_POOL_COMMAND_CHARS),
  ).annotate({ description: "Run by the project's shell, so pipes and && work." }),
  cwd: Schema.optionalKey(
    Schema.String.annotate({ description: "Folder in the project. Defaults to its root." }),
  ),
  wait_seconds: Schema.optionalKey(
    waitSeconds.annotate({
      description: `How long to wait for it to finish. Defaults to ${DEFAULT_WAIT_SECONDS}. Use 5 for a dev server or watcher.`,
    }),
  ),
});
const ReadInput = Schema.Struct({
  id: CommandId,
  wait_seconds: Schema.optionalKey(
    waitSeconds.annotate({ description: "How long to wait for it to finish. Defaults to 0." }),
  ),
});
const StopInput = Schema.Struct({ id: CommandId });

export class ProjectToolError extends Schema.TaggedError<ProjectToolError>()("ProjectToolError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export interface ProjectTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: object;
  readonly call: (
    input: unknown,
    callId?: string,
  ) => Effect.Effect<
    string,
    ProjectToolError | PoolCommandError | PoolSessionEndedError | CopyFileToolError
  >;
}

const defineTool = <S extends Schema.Codec<any, any>, E>(
  name: string,
  description: string,
  input: S,
  call: (input: S["Type"], callId?: string) => Effect.Effect<string, E>,
) => {
  const decode = Schema.decodeUnknownEffect(input);
  return {
    name,
    description,
    inputSchema: Schema.toJsonSchemaDocument(input).schema,
    call: (raw: unknown, callId?: string) =>
      decode(raw ?? {}).pipe(
        Effect.mapError(({ message }) => new ProjectToolError({ detail: message })),
        Effect.flatMap((input) => call(input, callId)),
      ),
  };
};

interface Command {
  readonly id: string;
  /** What the agent hasn't been told yet. */
  output: string;
  dropped: boolean;
  /** Undefined while it runs. */
  end?: string;
  readonly ended: Deferred.Deferred<void, PoolCommandError | PoolSessionEndedError>;
  readonly fiber: Fiber.Fiber<void>;
}

/**
 * The tools that run commands on the project's machine. A command outlives the call that started
 * it once that call has returned, and is stopped when the call is cancelled or the scope closes.
 */
export const makeRunTools = Effect.fn("projectTools.makeRunTools")(function* (input: {
  readonly copyRoot: string;
  readonly run: (request: {
    readonly command: string;
    readonly cwd: PoolRelativePath | null;
    readonly id?: string;
  }) => Stream.Stream<PoolCommandEvent, PoolCommandError | PoolSessionEndedError>;
}) {
  const scope = yield* Effect.scope;
  const commands = new Map<string, Command>();
  let started = 0;

  const folder = (cwd: string | undefined) => {
    const inside = cwd?.startsWith(input.copyRoot) ? cwd.slice(input.copyRoot.length) : cwd;
    const parts = (inside ?? "").split("/").filter((part) => part !== "" && part !== ".");
    if (parts.length === 0) return Effect.succeed(null);
    const relative = decodeFolder(parts.join("/"));
    return Option.isNone(relative) || (inside === cwd && cwd?.startsWith("/") === true)
      ? Effect.fail(new ProjectToolError({ detail: "That folder is outside the project." }))
      : Effect.succeed(relative.value);
  };

  const begin = Effect.fnUntraced(function* (
    command: string,
    cwd: PoolRelativePath | null,
    callId?: string,
  ) {
    const running = [...commands.values()].filter(({ end }) => end === undefined).length;
    if (running >= MAX_RUNNING_COMMANDS) {
      return yield* new ProjectToolError({
        detail: "32 commands are already running. Stop one or wait for one to finish.",
      });
    }
    const ended = yield* Deferred.make<void, PoolCommandError | PoolSessionEndedError>();
    const id = `cmd-${(started += 1)}`;
    const ready = yield* Deferred.make<Command>();
    const fiber = yield* Deferred.await(ready).pipe(
      Effect.flatMap((entry) =>
        input.run({ command, cwd, ...(callId === undefined ? {} : { id: callId }) }).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "exited") {
                entry.end =
                  event.exitCode === null ? "It was stopped." : `Exit code: ${event.exitCode}`;
                return;
              }
              const output = entry.output + event.text;
              entry.dropped ||= output.length > MAX_KEPT_CHARS;
              entry.output = tailOf(output, MAX_KEPT_CHARS);
            }),
          ),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              entry.end ??= "It was stopped.";
              return Deferred.done(ended, exit);
            }),
          ),
        ),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const entry: Command = { id, output: "", dropped: false, ended, fiber };
    commands.set(id, entry);
    let finished = [...commands.values()].filter(({ end }) => end !== undefined).length;
    for (const [other, { end }] of commands) {
      if (finished <= MAX_COMMANDS) break;
      if (end !== undefined) {
        commands.delete(other);
        finished -= 1;
      }
    }
    yield* Deferred.succeed(ready, entry);
    return entry;
  });

  const wait = (command: Command, seconds: number) =>
    Deferred.await(command.ended).pipe(Effect.timeoutOption(seconds * 1_000), Effect.asVoid);

  /** Everything since the last report, so the agent never reads the same output twice. */
  const report = (command: Command) => {
    const dropped = command.dropped || command.output.length > MAX_OUTPUT_CHARS;
    const output = tailOf(command.output, MAX_OUTPUT_CHARS).trimEnd();
    command.output = "";
    command.dropped = false;
    if (command.end !== undefined) commands.delete(command.id);
    return [
      ...(dropped ? ["[Earlier output was dropped]"] : []),
      ...(output === "" ? [] : [output]),
      command.end ?? `Still running, id: ${command.id}`,
    ].join("\n");
  };

  const find = (id: string) =>
    Effect.suspend(() => {
      const command = commands.get(id);
      return command === undefined
        ? Effect.fail(new ProjectToolError({ detail: "No running command has that id." }))
        : Effect.succeed(command);
    });

  const [run, read, stop] = RUN_TOOLS;
  const tools: ReadonlyArray<ProjectTool> = [
    defineTool(
      run,
      "Runs a shell command in the project and returns its output and exit code. The project is on another computer, and this is the only way to run anything there. If the command is still running after `wait_seconds` it keeps running, and you get an id to read or stop it with.",
      RunInput,
      Effect.fnUntraced(function* ({ command, cwd, wait_seconds }, callId) {
        const entry = yield* begin(command, yield* folder(cwd), callId);
        yield* wait(entry, wait_seconds ?? DEFAULT_WAIT_SECONDS).pipe(
          Effect.onInterrupt(() => Fiber.interrupt(entry.fiber)),
        );
        return report(entry);
      }),
    ),
    defineTool(
      read,
      "Returns what a command left running by run_command has printed since you last looked, and its exit code once it has finished.",
      ReadInput,
      Effect.fnUntraced(function* ({ id, wait_seconds }) {
        const entry = yield* find(id);
        yield* wait(entry, wait_seconds ?? 0);
        return report(entry);
      }),
    ),
    defineTool(
      stop,
      "Stops a command left running by run_command, with everything it started.",
      StopInput,
      Effect.fnUntraced(function* ({ id }) {
        const entry = yield* find(id);
        yield* Fiber.interrupt(entry.fiber);
        return report(entry);
      }),
    ),
  ];
  return tools;
});

const SkillInput = Schema.Struct({
  skill: Schema.String,
  file: Schema.optionalKey(
    Schema.String.annotate({ description: "A file of the skill. Defaults to its SKILL.md." }),
  ),
});

/** Such an agent can't open the folder where the others find the pool's shared skills. */
const makeSkillTools = (setup: ReadonlyArray<PoolSetupEntry>): ReadonlyArray<ProjectTool> => {
  const skills = new Map(
    setup.flatMap((entry) =>
      entry.kind === "skill" && entry.files !== null ? [[entry.name, entry.files] as const] : [],
    ),
  );
  if (skills.size === 0) return [];
  const read = (skill: string, file: string) => {
    const found = skills.get(skill)?.find(({ path }) => path === file);
    return found === undefined ? undefined : new TextDecoder().decode(found.content);
  };
  const listed = [...skills.keys()].map((name) => {
    const about = /^description:[ \t]*(.+)$/mu.exec(read(name, "SKILL.md") ?? "")?.[1]?.trim();
    return about === undefined ? `- ${name}` : `- ${name}: ${about.slice(0, 500)}`;
  });
  return [
    defineTool(
      "read_skill",
      `Reads one of the user's shared skills. Read a skill before you do work it covers.\n${listed.join("\n")}`,
      SkillInput,
      ({ skill, file }) => {
        const text = read(skill, file ?? "SKILL.md");
        return text === undefined
          ? Effect.fail(new ProjectToolError({ detail: "There is no such skill or file." }))
          : Effect.succeed(text);
      },
    ),
  ];
};

/** For an agent whose own file tools are part of the shell it doesn't get. */
export const makeFileTools = Effect.fn("projectTools.makeFileTools")(function* (
  copyRoot: string,
  setup: ReadonlyArray<PoolSetupEntry>,
  attachmentsDir: string,
) {
  const files = yield* CopyFileTools;
  const read = (root: string) =>
    defineTool(
      "read_file",
      "Reads a text file of the project, with paths relative to its root.",
      CopyReadInput,
      (input) =>
        files
          .read(root, input)
          .pipe(
            Effect.map(({ text, totalLines, truncated }) =>
              truncated ? `${text}\n[Cut off. The file has ${totalLines} lines.]` : text,
            ),
          ),
    );
  const readAttachment = read(attachmentsDir);
  const call = Effect.fn("projectTools.call")((tool: ProjectTool, given: unknown) => {
    if (typeof given !== "object" || given === null || !("path" in given)) return tool.call(given);
    const { path, ...rest } = given;
    if (path === copyRoot || path === "." || path === "") return tool.call(rest);
    if (typeof path !== "string") return tool.call(given);
    if (tool.name === readAttachment.name && path.startsWith(attachmentsDir + "/")) {
      return readAttachment.call({ ...rest, path: path.slice(attachmentsDir.length + 1) });
    }
    return tool.call(
      path.startsWith(copyRoot + "/") ? { ...rest, path: path.slice(copyRoot.length + 1) } : given,
    );
  });
  const tools: ReadonlyArray<ProjectTool> = [
    read(copyRoot),
    defineTool(
      "list_files",
      "Lists one folder of the project. Without a path, its root.",
      CopyListInput,
      (input) =>
        files
          .list(copyRoot, input)
          .pipe(
            Effect.map(({ entries, truncated }) =>
              [
                ...entries.map(({ path, kind }) => (kind === "directory" ? `${path}/` : path)),
                ...(truncated ? ["[More entries were left out]"] : []),
              ].join("\n"),
            ),
          ),
    ),
    defineTool(
      "search_files",
      "Searches the project's text files with a regular expression, line by line.",
      CopySearchInput,
      (input) =>
        files
          .search(copyRoot, input)
          .pipe(
            Effect.map(({ matches, truncated }) =>
              matches.length === 0
                ? "No matches."
                : [
                    ...matches.map(({ path, line, text }) => `${path}:${line}: ${text}`),
                    ...(truncated ? ["[More matches were left out]"] : []),
                  ].join("\n"),
            ),
          ),
    ),
  ];
  return [
    ...tools.map((tool) => ({ ...tool, call: (given: unknown) => call(tool, given) })),
    ...makeSkillTools(setup),
  ];
});

/** Added to the agent's instructions. The shared setup's own come after it. */
export const projectInstructions = (input: {
  readonly os: "darwin" | "linux";
  readonly shell: string;
  readonly readsFiles: boolean;
  readonly shared: Option.Option<string>;
}) =>
  [
    `The project is on another computer (${input.os === "darwin" ? "macOS" : "Linux"}, ${input.shell}). Your file changes reach it by themselves, as you make them. You have no shell here: run every command with \`${RUN_TOOL}\` from the \`${PROJECT_SERVER}\` MCP server, which runs it in the real project.${
      input.readsFiles
        ? ""
        : ` Read files with \`read_file\`, \`list_files\` and \`search_files\` from the same server.`
    } When someone else changed the same lines, your change is dropped and you are told: read the file again and redo it.`,
    ...Option.toArray(input.shared),
  ].join("\n\n");
