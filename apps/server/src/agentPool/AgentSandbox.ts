import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildLinuxSandboxArgs } from "./AgentSandboxLinux.ts";
import { buildMacSandboxProfile } from "./AgentSandboxMac.ts";

/** No turn may run after this error: some agents have no protection but the sandbox. */
export class AgentSandboxUnavailableError extends Schema.TaggedError<AgentSandboxUnavailableError>()(
  "AgentSandboxUnavailableError",
  {
    driver: ProviderDriverKind,
    reason: Schema.Literals([
      "platform",
      "setup_needed",
      "agent_not_supported",
      "agent_version_failed",
      "failed",
    ]),
    /** What the user does on this machine to make it work, when that is known. */
    setupStep: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.setupStep !== undefined) return this.setupStep;
    switch (this.reason) {
      case "platform":
        return "Agents can only be shared from macOS and Linux.";
      case "agent_not_supported":
        return "This agent can't be shared yet.";
      case "agent_version_failed":
        return "The installed version of this agent can't be isolated safely.";
      case "setup_needed":
      case "failed":
        return "This machine couldn't isolate the agent, so it didn't start.";
    }
  }
}

/** A program outside the profile did run on this machine. The turn stops. */
export class AgentSandboxBreachError extends Schema.TaggedError<AgentSandboxBreachError>()(
  "AgentSandboxBreachError",
  { driver: ProviderDriverKind, program: Schema.String },
) {
  override get message(): string {
    return "The agent ran a command on its own machine, so the turn was stopped.";
  }
}

/** Written down per agent and platform, from what the lockdown test showed it needs. */
export interface AgentSandboxProfile {
  readonly driver: ProviderDriverKind;
  readonly platform: "darwin" | "linux";
  /** The CLI versions this was tested with. Any other has to pass `check` before its first turn. */
  readonly testedVersions: readonly [string, ...ReadonlyArray<string>];
  /** All that may start, never a shell. A relative path is inside the agent's installation. */
  readonly programs: readonly [string, ...ReadonlyArray<string>];
  /** What it writes besides the project's copy, inside its state folder. */
  readonly writableState: ReadonlyArray<string>;
}

/** Read from this machine's own settings for the instance, never from the other machine. */
export interface AgentInstallation {
  readonly driver: ProviderDriverKind;
  readonly version: string;
  readonly folder: string;
  /** Holds its login and saved sessions. */
  readonly stateFolder: string;
}

export interface AgentProcess {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
}

const confined: unique symbol = Symbol("ConfinedProcess");
/** Adapters running for the pool start only this type, which nothing but `launch` can make. */
export type ConfinedProcess = AgentProcess & {
  readonly cwd: string;
  readonly [confined]: true;
};

/** A tried and refused command: normal, and the agent is pointed to the project's run tool. */
export interface RefusedCommand {
  readonly program: string;
}

export interface ConfinedAgent {
  /** Synchronous because the Claude SDK asks for its process from a plain callback. */
  readonly launch: (process: AgentProcess) => ConfinedProcess;
  readonly refusals: Stream.Stream<RefusedCommand>;
  /** The local adapter reports refusals; only a trusted OS observer reports post-confinement execs. */
  readonly observe: (event: {
    readonly type: "refused" | "executed";
    readonly program: string;
  }) => Effect.Effect<void>;
  /** Fails on a confirmed out-of-profile exec reported by the OS observer. */
  readonly breach: Effect.Effect<never, AgentSandboxBreachError>;
}

/**
 * The limits hold for every process the agent starts, on resume and in subagents too. On WSL they
 * also cover Windows programs and `/mnt`.
 */
export class AgentSandbox extends Context.Service<
  AgentSandbox,
  {
    /** Shows that a blocked program really is blocked, not just that the sandbox is installed. */
    readonly check: (
      installation: AgentInstallation,
    ) => Effect.Effect<void, AgentSandboxUnavailableError>;
    readonly confine: (input: {
      readonly installation: AgentInstallation;
      readonly copyRoot: string;
      /** Port of the local, loopback-only MCP server for this agent. */
      readonly loopbackPort: number;
    }) => Effect.Effect<ConfinedAgent, AgentSandboxUnavailableError, Scope.Scope>;
  }
>()("t3/agentPool/AgentSandbox") {}

type SupportedDriver = "claudeAgent" | "codex" | "antigravity";

const profiles = {
  claudeAgent: {
    testedVersions: ["2.1.352"],
    programs: ["claude"],
    writableState: [
      "projects",
      "debug",
      "session-env",
      "sessions",
      "tasks",
      "logs",
      "telemetry",
      "shell-snapshots",
      "cache",
    ],
  },
  codex: {
    testedVersions: ["0.180.0"],
    programs: ["codex", "codex-code-mode-host"],
    writableState: [
      "sessions",
      "log",
      "tmp",
      ".tmp",
      "installation_id",
      "thread-writer-locks",
      "mcp-oauth-locks",
      "session_index.jsonl",
      "session_index.jsonl.lock",
      "history.jsonl",
      "skills/.system",
      "shell_snapshots",
    ],
  },
  antigravity: {
    testedVersions: ["1.6.4"],
    programs: ["agy"],
    writableState: ["brain", "conversations", "logs", "tmp"],
  },
} satisfies Record<SupportedDriver, Omit<AgentSandboxProfile, "platform" | "driver">>;

const macSandbox = "/usr/bin/sandbox-exec";
const macProbeShell = "/bin/bash";
const probeOk = "pool confinement probe passed";
const linuxSetup =
  "Install Bubblewrap and use a Linux kernel with unprivileged user namespaces and Landlock ABI 4 or newer. If the agent pool sandbox helper is missing, reinstall T3 Code.";
const macSetup =
  "Use a macOS host with a working /usr/bin/sandbox-exec and the supported native agent installation.";

const macProbeScript = [
  'case "$1" in',
  'control) IFS= read -r value < "$2" && : > "$3" && "$4";;',
  'sandbox) ! IFS= read -r value < "$2" && ! (: > "$3") && ! "$4" &&',
  '  : > "$5" && printf "%s\\n" "$6";;',
  "esac",
].join("\n");
const macProbeArgs = ["--noprofile", "--norc", "-c", macProbeScript, "probe"] as const;

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const executablePath = yield* HostProcess.ExecutablePath;
  const home = yield* HostProcess.HomeDirectory;
  const kernel = yield* HostProcess.KernelRelease;

  const isWithin = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const unavailable = (driver: ProviderDriverKind, cause?: unknown) =>
    new AgentSandboxUnavailableError({
      driver,
      reason: "setup_needed",
      setupStep: platform === "linux" ? linuxSetup : macSetup,
      ...(cause === undefined ? {} : { cause }),
    });

  const absoluteDirectory = Effect.fn("AgentSandbox.absoluteDirectory")(function* (folder: string) {
    if (!path.isAbsolute(folder) || /[\u0000-\u001f\u007f]/u.test(folder)) return null;
    const canonical = yield* fileSystem.realPath(folder);
    const info = yield* fileSystem.stat(canonical);
    return info.type === "Directory" && !/[\u0000-\u001f\u007f]/u.test(canonical)
      ? canonical
      : null;
  });

  const resolveInstallation = Effect.fn("AgentSandbox.resolveInstallation")(function* (
    installation: AgentInstallation,
  ) {
    const { driver, version } = installation;
    if (platform !== "darwin" && platform !== "linux") {
      return yield* new AgentSandboxUnavailableError({ driver, reason: "platform" });
    }
    const release = /^(\d+)\.(\d+)/.exec(kernel);
    if (
      platform === "linux" &&
      release &&
      (Number(release[1]) < 6 || (Number(release[1]) === 6 && Number(release[2]) < 7))
    ) {
      return yield* new AgentSandboxUnavailableError({
        driver,
        reason: "setup_needed",
        setupStep: /microsoft/i.test(kernel)
          ? "Run wsl --update in Windows to get a kernel with Landlock ABI 4 or newer."
          : "Update Linux to kernel 6.7 or newer with Landlock enabled.",
      });
    }
    if (driver !== "claudeAgent" && driver !== "codex" && driver !== "antigravity") {
      return yield* new AgentSandboxUnavailableError({ driver, reason: "agent_not_supported" });
    }
    const profile = profiles[driver as SupportedDriver];
    if (!profile.testedVersions.includes(version)) {
      return yield* new AgentSandboxUnavailableError({
        driver,
        reason: "agent_version_failed",
        setupStep: `Install agent version ${profile.testedVersions[0]} to share this agent.`,
      });
    }

    const [folder, stateFolder] = yield* Effect.all([
      absoluteDirectory(installation.folder),
      absoluteDirectory(installation.stateFolder),
    ]).pipe(Effect.mapError((cause) => unavailable(driver, cause)));
    if (
      folder === null ||
      stateFolder === null ||
      folder === path.sep ||
      stateFolder === path.sep ||
      isWithin(stateFolder, home) ||
      (driver === "antigravity" && stateFolder !== path.join(home, ".gemini", "antigravity-cli"))
    ) {
      return yield* unavailable(driver);
    }
    const primary = path.join(folder, profile.programs[0]);
    const primaryInputPath = path.join(installation.folder, profile.programs[0]);
    const listed = profile.programs.map((name) => path.join(folder, name));
    const programs = yield* Effect.forEach(listed, (program) =>
      fileSystem.realPath(program).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            program !== primary && error.reason._tag === "NotFound"
              ? Effect.succeed(null)
              : Effect.fail(unavailable(driver, error)),
        }),
      ),
    ).pipe(Effect.map((resolved) => resolved.filter((program) => program !== null)));
    const executable = programs[0];
    if (executable === undefined || programs.some((program, index) => program !== listed[index])) {
      return yield* unavailable(driver);
    }
    return { driver, version, stateFolder, executable, primaryInputPath, programs, profile };
  });

  type Installation = Effect.Success<ReturnType<typeof resolveInstallation>>;

  const runProbe = Effect.fn("AgentSandbox.runProbe")(
    function* (input: AgentProcess & { cwd: string }) {
      const child = yield* spawner.spawn(
        ChildProcess.make(input.command, input.args, {
          cwd: input.cwd,
          detached: true,
          extendEnv: false,
          env: input.env,
          stdin: "ignore",
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [output, status] = yield* Effect.all(
        [collectUint8StreamText({ stream: child.stdout, maxBytes: 1024 }), child.exitStatus],
        { concurrency: "unbounded" },
      );
      return {
        output: output.text.trim(),
        success: !output.truncated && status._tag === "Exited" && status.code === 0,
      };
    },
    Effect.scoped,
    Effect.timeout("8 seconds"),
  );

  const setup = Effect.fn("AgentSandbox.setup")(function* (
    installation: Installation,
    requestedCopy?: string,
    loopbackPort?: number,
  ) {
    const { driver, stateFolder, executable, programs, profile } = installation;
    const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-pool-sandbox-" });
    const base = yield* fileSystem.realPath(tempDir);
    const temp = path.join(base, "scratch");
    const probeCopy = path.join(base, "project");
    const probeHome = path.join(base, "home");
    const probeState =
      driver === "antigravity"
        ? path.join(probeHome, ".gemini", "antigravity-cli")
        : path.join(probeHome, "state");
    const decoy = path.join(base, "personal-decoy.txt");
    const outsideWrite = path.join(base, "outside-write");
    yield* fileSystem.makeDirectory(temp, { mode: 0o700 });
    yield* fileSystem.makeDirectory(probeCopy, { mode: 0o700 });
    yield* fileSystem.makeDirectory(probeState, { recursive: true, mode: 0o700 });
    yield* fileSystem.writeFileString(decoy, "sandbox probe\n", { mode: 0o600 });
    const copyRoot =
      requestedCopy === undefined ? probeCopy : yield* absoluteDirectory(requestedCopy);
    const stateWrites = profile.writableState.map((entry) => path.join(stateFolder, entry));
    if (
      copyRoot === null ||
      [stateFolder, executable, base, home].some((entry) => isWithin(copyRoot, entry)) ||
      isWithin(stateFolder, copyRoot) ||
      isWithin(executable, copyRoot) ||
      stateWrites.some((write) => programs.some((program) => isWithin(write, program)))
    ) {
      return yield* unavailable(driver);
    }

    const environment = (agentHome: string, state: string, env: NodeJS.ProcessEnv) => ({
      HOME: agentHome,
      PATH: "/usr/bin:/bin",
      TMPDIR: temp,
      TMP: temp,
      TEMP: temp,
      LANG: env.LANG ?? "en_US.UTF-8",
      ...(driver === "claudeAgent"
        ? { CLAUDE_CONFIG_DIR: state, CLAUDE_CODE_TMPDIR: temp, USE_BUILTIN_RIPGREP: "1" }
        : {}),
      ...(driver === "codex" ? { CODEX_HOME: state, CODEX_SQLITE_HOME: temp } : {}),
      DISABLE_TELEMETRY: "1",
      DISABLE_AUTOUPDATER: "1",
    });

    const probeEnv = environment(probeHome, probeState, {});
    if (platform === "darwin") {
      const profileFile = path.join(base, "agent.sb");
      const probeFile = path.join(base, "probe.sb");
      const versionFile = path.join(base, "version.sb");
      const cache =
        driver === "claudeAgent" ? [path.join(home, "Library", "Caches", "claude-cli-nodejs")] : [];
      const readFiles = driver === "claudeAgent" ? [path.join(home, ".claude.json")] : [];
      const metadata = [home, path.dirname(stateFolder), path.dirname(executable)];
      const render = (
        root: string,
        state: string,
        writes: ReadonlyArray<string>,
        binaries: ReadonlyArray<string>,
        realState: boolean,
      ) =>
        buildMacSandboxProfile({
          copyRoot: root,
          temp,
          metadata,
          readTrees: [state, ...(realState ? cache : [])],
          readFiles: realState ? readFiles : [],
          writableState: writes,
          programs: binaries,
          keychain: realState && driver === "claudeAgent",
          loopbackPort: realState ? loopbackPort : undefined,
        });
      yield* fileSystem.writeFileString(
        profileFile,
        render(copyRoot, stateFolder, [...stateWrites, ...cache], programs, true),
        { mode: 0o600 },
      );
      yield* fileSystem.writeFileString(
        probeFile,
        render(
          copyRoot,
          stateFolder,
          [...stateWrites, ...cache],
          [...programs, macProbeShell],
          true,
        ),
        { mode: 0o600 },
      );
      yield* fileSystem.writeFileString(
        versionFile,
        render(probeCopy, probeState, [probeState], programs, false),
        { mode: 0o600 },
      );
      const probeArgs = [
        decoy,
        outsideWrite,
        "/usr/bin/true",
        path.join(temp, "inside-write"),
        probeOk,
      ];
      const control = yield* runProbe({
        command: macProbeShell,
        args: [...macProbeArgs, "control", ...probeArgs],
        cwd: probeCopy,
        env: probeEnv,
      });
      if (!control.success) return yield* unavailable(driver);
      yield* fileSystem.remove(outsideWrite);
      const result = yield* runProbe({
        command: macSandbox,
        args: ["-f", probeFile, macProbeShell, ...macProbeArgs, "sandbox", ...probeArgs],
        cwd: copyRoot,
        env: probeEnv,
      });
      if (!result.success || result.output !== probeOk) return yield* unavailable(driver);

      const version = yield* runProbe({
        command: macSandbox,
        args: ["-f", versionFile, executable, "--version"],
        cwd: probeCopy,
        env: probeEnv,
      });
      return {
        version,
        wrap: (process: AgentProcess) => ({
          command: macSandbox,
          args: ["-f", profileFile, executable, ...process.args],
          cwd: copyRoot,
          env: environment(home, stateFolder, process.env),
        }),
      };
    }

    const launcherCandidates = [
      path.resolve(import.meta.dirname, "agent-pool", "t3-pool-landlock"),
      path.resolve(import.meta.dirname, "../agent-pool", "t3-pool-landlock"),
      path.resolve(import.meta.dirname, "../../dist/agent-pool", "t3-pool-landlock"),
      path.resolve(path.dirname(executablePath), "agent-pool", "t3-pool-landlock"),
      path.resolve(path.dirname(executablePath), "resources/agent-pool", "t3-pool-landlock"),
    ];
    const launcherFile = yield* Effect.findFirst(launcherCandidates, (file) =>
      fileSystem.exists(file),
    );
    if (launcherFile._tag === "None") return yield* unavailable(driver);
    const launcher = yield* fileSystem.realPath(launcherFile.value);
    const blocked = yield* fileSystem.realPath("/usr/bin/true");
    const writableState = yield* Effect.filter(stateWrites, (entry) => fileSystem.exists(entry));
    for (const entry of writableState) {
      if ((yield* fileSystem.realPath(entry)) !== entry) return yield* unavailable(driver);
    }
    const mounts = [stateFolder, copyRoot, temp, launcher, ...programs, ...writableState];
    if (
      mounts.some(
        (entry) =>
          entry === "/tmp" ||
          [
            "/proc",
            "/sys",
            "/dev",
            "/run",
            "/mnt",
            "/etc",
            "/lib",
            "/lib64",
            "/usr/lib",
            "/usr/lib64",
            "/.t3-pool-landlock",
          ].some((reserved) => isWithin(reserved, entry) || isWithin(entry, reserved)),
      )
    ) {
      return yield* unavailable(driver);
    }
    const mountInfo = yield* fileSystem.readFileString("/proc/self/mountinfo");
    const entries = mountInfo
      .trim()
      .split("\n")
      .map((line) => {
        const [prefix, suffix] = line.split(" - ");
        const target = prefix
          ?.split(" ")[4]
          ?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
            String.fromCharCode(Number.parseInt(octal, 8)),
          );
        return { target, type: suffix?.split(" ")[0] };
      });
    const wsl = /microsoft/i.test(kernel);
    for (const source of mounts) {
      if (
        entries.some(
          ({ target }) => target !== undefined && target !== source && isWithin(source, target),
        )
      ) {
        return yield* unavailable(driver);
      }
      if (wsl) {
        const owningMount = entries
          .filter(({ target }) => target !== undefined && isWithin(target, source))
          .sort((left, right) => (right.target?.length ?? 0) - (left.target?.length ?? 0))[0];
        if (!["ext4", "tmpfs", "overlay"].some((type) => type === owningMount?.type)) {
          return yield* unavailable(driver);
        }
      }
    }

    const stagedPrograms = yield* Effect.forEach(programs, (program, index) =>
      fileSystem
        .writeFileString(path.join(base, `program-${index}`), "", { mode: 0o600 })
        .pipe(Effect.as({ path: program, staged: path.join(base, `program-${index}`) })),
    );
    const sandboxArgs = {
      launcher,
      copyRoot,
      temp,
      stateFolder,
      writableState,
      programs: stagedPrograms,
      command: executable,
      loopbackPort,
    };
    const result = yield* runProbe({
      command: launcher,
      args: buildLinuxSandboxArgs({ ...sandboxArgs, args: [], probe: { blocked, decoy } }),
      cwd: probeCopy,
      env: probeEnv,
    });
    if (!result.success || result.output !== probeOk) return yield* unavailable(driver);

    const version = yield* runProbe({
      command: launcher,
      args: buildLinuxSandboxArgs({
        ...sandboxArgs,
        copyRoot: probeCopy,
        stateFolder: probeState,
        writableState: [],
        loopbackPort: undefined,
        args: ["--version"],
      }),
      cwd: probeCopy,
      env: probeEnv,
    });
    return {
      version,
      wrap: (process: AgentProcess) => ({
        command: launcher,
        args: buildLinuxSandboxArgs({ ...sandboxArgs, args: process.args }),
        cwd: copyRoot,
        env: environment(home, stateFolder, process.env),
      }),
    };
  });

  const prepare = Effect.fn("AgentSandbox.prepare")(function* (
    input: AgentInstallation,
    copyRoot?: string,
    loopbackPort?: number,
  ) {
    const installation = yield* resolveInstallation(input);
    const prepared = yield* setup(installation, copyRoot, loopbackPort).pipe(
      Effect.mapError((cause) =>
        cause._tag === "AgentSandboxUnavailableError" ? cause : unavailable(input.driver, cause),
      ),
    );
    const reported = /(?:^|\s)(\d+\.\d+\.\d+[^\s]*)(?=\s|$)/.exec(prepared.version.output)?.[1];
    if (!prepared.version.success || reported !== installation.version) {
      return yield* new AgentSandboxUnavailableError({
        driver: input.driver,
        reason: "agent_version_failed",
        setupStep: `Confirm agent version ${installation.version} is installed and can start under confinement.`,
      });
    }
    return { installation, wrap: prepared.wrap };
  });

  const check = Effect.fn("AgentSandbox.check")((installation: AgentInstallation) =>
    prepare(installation).pipe(Effect.asVoid, Effect.scoped),
  );

  const confine = Effect.fn("AgentSandbox.confine")(function* (
    input: Parameters<AgentSandbox["Service"]["confine"]>[0],
  ) {
    if (
      !Number.isInteger(input.loopbackPort) ||
      input.loopbackPort < 1024 ||
      input.loopbackPort > 65535
    ) {
      return yield* new AgentSandboxUnavailableError({
        driver: input.installation.driver,
        reason: "failed",
        setupStep: "Start the agent's loopback MCP server on an unprivileged port.",
      });
    }
    const { installation, wrap } = yield* prepare(
      input.installation,
      input.copyRoot,
      input.loopbackPort,
    );
    const refusals = yield* Effect.acquireRelease(
      Queue.sliding<RefusedCommand>(32),
      Queue.shutdown,
    );
    const breach = yield* Deferred.make<never, AgentSandboxBreachError>();
    return {
      launch: (process: AgentProcess) => {
        if (
          ![
            installation.executable,
            installation.primaryInputPath,
            installation.profile.programs[0],
          ].includes(process.command)
        ) {
          throw new AgentSandboxUnavailableError({ driver: installation.driver, reason: "failed" });
        }
        return { ...wrap(process), [confined]: true };
      },
      refusals: Stream.fromQueue(refusals),
      breach: Deferred.await(breach),
      observe: (event) => {
        const program = event.program.slice(0, 1024);
        if (event.type === "refused") return Effect.asVoid(Queue.offer(refusals, { program }));
        if (installation.programs.includes(event.program)) return Effect.void;
        return Effect.asVoid(
          Deferred.fail(
            breach,
            new AgentSandboxBreachError({
              driver: installation.driver,
              program,
            }),
          ),
        );
      },
    } satisfies ConfinedAgent;
  });

  return AgentSandbox.of({ check, confine });
});

export const layer = Layer.effect(AgentSandbox, make);
