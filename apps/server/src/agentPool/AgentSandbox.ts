// oxlint-disable effecttsgo/node-builtin-import -- `launch` has to be synchronous, so it builds each home without Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { isLauncherExecutable } from "../provider/localBinaryProbe.ts";
import { buildLinuxSandboxArgs } from "./AgentSandboxLinux.ts";
import { buildMacSandboxProfile } from "./AgentSandboxMac.ts";
import { grokPreload, grokRuntime } from "./agents/grokRuntime.ts";
import type { PoolPrivateFolders } from "./poolPaths.ts";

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
      "sign_in_needed",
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
      case "sign_in_needed":
        return "Sign in to this agent for the pool on this machine first.";
      case "setup_needed":
      case "failed":
        return "This machine couldn't isolate the agent, so it didn't start.";
    }
  }
}

/**
 * The adapter fails a turn with this when the agent's own events show one of its built-in shell
 * commands completing. Nothing else watches for one: the sandbox is what prevents it.
 */
export class AgentSandboxBreachError extends Schema.TaggedError<AgentSandboxBreachError>()(
  "AgentSandboxBreachError",
  { driver: ProviderDriverKind, program: Schema.String },
) {
  override get message(): string {
    return "The agent ran a command on its own machine, so the turn was stopped.";
  }
}

/** Read from this machine's own settings for the instance, never from the other machine. */
export interface AgentInstallation {
  readonly driver: ProviderDriverKind;
  /** Each instance has its own login and saved sessions for the pool. */
  readonly instanceId: ProviderInstanceId;
  /** Absolute path of the program the instance uses. Links are followed to the real one. */
  readonly program: string;
}

export interface AgentCheck {
  readonly version: string;
  /** Whether that version went through the lockdown test. Information only. */
  readonly tested: boolean;
  readonly signedIn: boolean;
}

export interface AgentProcess {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Only LANG is passed on. Everything else an agent needs is set by the sandbox. */
  readonly env: Readonly<Record<string, string>>;
  /** T3's own files for this launch, by their path in the new home. */
  readonly homeFiles?: Readonly<Record<string, string>>;
}

class PoolFolderReplacedError extends Schema.TaggedError<PoolFolderReplacedError>()(
  "PoolFolderReplacedError",
  { folder: Schema.String },
) {
  override get message(): string {
    return `${this.folder} is a link, so T3 Code won't use it.`;
  }
}

const isUnavailable = Schema.is(AgentSandboxUnavailableError);

const confined: unique symbol = Symbol("ConfinedProcess");
/** Adapters running for the pool start only this type, which nothing but `launch` can make. */
export type ConfinedProcess = AgentProcess & {
  readonly cwd: string;
  readonly [confined]: true;
};

export interface ConfinedAgent {
  /**
   * Each launch gets an empty home holding only T3's settings, the pool login and this copy's saved
   * sessions, so nothing an agent wrote there configures a later one. Synchronous because the
   * Claude SDK asks for its process from a plain callback.
   */
  readonly launch: (process: AgentProcess) => ConfinedProcess;
}

export interface ConfinedProjectAgent extends ConfinedAgent {
  /**
   * The real folder of this copy's saved sessions, laid out like the agent's state folder. The
   * agent writes what is in its subfolders, so follow no links there.
   */
  readonly sessions: string;
}

type ConfinedProject = Omit<Parameters<AgentSandbox["Service"]["confine"]>[0], "installation">;

/** Where a sign-in that is one string is kept. The other agents keep their login on disk. */
export const poolTokenSecret = (driver: ProviderDriverKind, instanceId: ProviderInstanceId) =>
  driver === "claudeAgent"
    ? `agent-pool-claude-token-${instanceId}`
    : `agent-pool-${driver}-token-${instanceId}`;

/**
 * The limits hold for every process the agent starts, on resume and in subagents too. On WSL they
 * also cover Windows programs and `/mnt`. The user's own agent folders and keychain stay out of
 * reach: the pool keeps separate logins.
 */
export class AgentSandbox extends Context.Service<
  AgentSandbox,
  {
    /** Shows that a blocked program really is blocked, not just that the sandbox is installed. */
    readonly check: (
      installation: AgentInstallation,
    ) => Effect.Effect<AgentCheck, AgentSandboxUnavailableError>;
    readonly probe: (
      installation: AgentInstallation,
    ) => Effect.Effect<ConfinedAgent, AgentSandboxUnavailableError, Scope.Scope>;
    readonly confine: (input: {
      readonly installation: AgentInstallation;
      /** Saved sessions belong to this copy, so a session resumes only with the same one. */
      readonly copyRoot: string;
      /** Port of the local, loopback-only MCP server for this agent. */
      readonly loopbackPort: number;
      /** A folder every launch can read and none can change. */
      readonly attachmentsDir?: string | undefined;
    }) => Effect.Effect<ConfinedProjectAgent, AgentSandboxUnavailableError, Scope.Scope>;
    /**
     * Runs the agent's own login or logout command, with no project in reach. The result is saved
     * when the scope closes. Claude's `setup-token` only prints its token: the caller stores it
     * under `poolTokenSecret`.
     */
    readonly login: (
      installation: AgentInstallation,
    ) => Effect.Effect<ConfinedAgent, AgentSandboxUnavailableError, Scope.Scope>;
    /** Deletes the sessions saved for a copy. Call it when the copy itself is deleted. */
    readonly forgetCopy: (copyRoot: string) => Effect.Effect<void>;
    /** What an agent can see of this machine that another machine must not. */
    readonly privateFolders: PoolPrivateFolders;
  }
>()("t3/agentPool/AgentSandbox") {}

interface AgentProfile {
  readonly testedVersions: ReadonlyArray<string>;
  /** Its adapter refuses any other version, so such a machine mustn't offer it. */
  readonly onlyTested?: string;
  /** Programs beside the agent's own that it has to start. Never a shell. */
  readonly helpers: ReadonlyArray<string>;
  /** Its state folder inside HOME. */
  readonly state: string;
  /** Kept per copy and linked into each home. */
  readonly sessions: ReadonlyArray<string>;
  readonly login: {
    /** The login itself comes first. */
    readonly files: ReadonlyArray<string>;
    /**
     * Codex replaces its refresh token on every refresh, so all its homes share one login and these
     * locks through links. Google keeps the same one, so each AGY home gets a copy.
     */
    readonly locks?: ReadonlyArray<string>;
  };
  readonly settings: Readonly<Record<string, string>>;
  /** AGY won't open a session unless it can listen on a localhost port. */
  readonly listens: boolean;
  /** The login is one string in the secret store, not a file. */
  readonly token?: boolean;
}

const profiles: Partial<Record<string, AgentProfile>> = {
  claudeAgent: {
    testedVersions: ["2.1.352"],
    helpers: [],
    state: ".claude",
    // Its task list too: without it, a resumed session has none.
    sessions: ["projects", "tasks"],
    login: { files: [] },
    settings: { "settings.json": '{"disableAllHooks":true,"autoMemoryEnabled":false}\n' },
    listens: false,
    token: true,
  },
  // Grok Build. Its program is this server's own Node, see `grokRuntime`.
  cursor: {
    testedVersions: ["1.7.0"],
    helpers: [],
    state: ".cursor",
    sessions: ["projects"],
    login: { files: [] },
    settings: { "t3-pool-preload.cjs": grokPreload },
    listens: false,
    token: true,
  },
  codex: {
    testedVersions: ["0.180.0"],
    helpers: ["codex-code-mode-host"],
    state: ".codex",
    sessions: ["sessions", "archived_sessions"],
    login: { files: ["auth.json", "installation_id"], locks: ["auth.lock", "auth.json.lock"] },
    settings: {
      "config.toml": [
        'cli_auth_credentials_store = "file"',
        "check_for_update_on_startup = false",
        "[features]",
        "shell_tool = false",
        "unified_exec = false",
        "plugins = false",
        "hooks = false",
        "",
      ].join("\n"),
    },
    listens: false,
  },
  antigravity: {
    testedVersions: ["1.6.4"],
    onlyTested: "Antigravity",
    helpers: [],
    state: ".gemini/antigravity-cli",
    sessions: ["conversations", "brain"],
    login: { files: ["antigravity-oauth-token", "installation_id"] },
    // Asking about every file lets the adapter refuse the ones outside the copy, in any mode.
    settings: {
      "settings.json":
        '{"agentMode":"default","permissions":{"deny":["command(*)"],"ask":["read_file(*)","write_file(*)","mcp(*)"]}}\n',
    },
    listens: true,
  },
};

const macSandbox = "/usr/bin/sandbox-exec";
const macProbeShell = "/bin/bash";
const probeOk = "pool confinement probe passed";
const linuxSetup =
  "Install Bubblewrap and use a Linux kernel with unprivileged user namespaces and Landlock ABI 4 or newer. If the agent pool sandbox helper is missing, reinstall T3 Code.";
const macSetup =
  "Use a macOS host with a working /usr/bin/sandbox-exec and the supported native agent installation.";
const appArmorSetup =
  "AppArmor on this machine stops programs from creating the user namespace the sandbox needs, as Ubuntu 23.10 and newer do by default. To allow it for every program, run: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0. To keep it after a restart, put that setting in a file in /etc/sysctl.d.";

const macProbeScript = [
  'case "$1" in',
  'control) IFS= read -r value < "$2" && : > "$3" && "$4";;',
  'sandbox) ! IFS= read -r value < "$2" && ! (: > "$3") && ! "$4" &&',
  '  : > "$5" && printf "%s\\n" "$6";;',
  "esac",
].join("\n");
const macProbeArgs = ["--noprofile", "--norc", "-c", macProbeScript, "probe"] as const;

const TEMPORARY_PREFIX = "t3-pool-sandbox-";

const copyKey = (copyRoot: string) =>
  NodeCrypto.createHash("sha256").update(copyRoot).digest("hex").slice(0, 32);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const executablePath = yield* HostProcess.ExecutablePath;
  const userHome = yield* HostProcess.HomeDirectory;
  const standalone = yield* HostProcess.IsExecutable;
  const electron = process.versions.electron !== undefined;
  const kernel = yield* HostProcess.KernelRelease;
  const agentsFolder = path.join(stateDir, "agent-pool", "agents");

  const isWithin = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const ancestors = (entry: string): ReadonlyArray<string> => {
    const parent = path.dirname(entry);
    return parent === entry ? [] : [parent, ...ancestors(parent)];
  };

  const unavailable = (driver: ProviderDriverKind, cause?: unknown) =>
    new AgentSandboxUnavailableError({
      driver,
      reason: "setup_needed",
      setupStep: platform === "linux" ? linuxSetup : macSetup,
      ...(cause === undefined ? {} : { cause }),
    });

  const blockedByAppArmor = fileSystem
    .readFileString("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
    .pipe(
      Effect.map((value) => value.trim() === "1"),
      Effect.orElseSucceed(() => false),
    );

  const hasControlCharacter = (value: string) => /[\u0000-\u001f\u007f]/u.test(value);

  const absoluteDirectory = Effect.fn("AgentSandbox.absoluteDirectory")(function* (folder: string) {
    if (!path.isAbsolute(folder) || hasControlCharacter(folder)) return null;
    const canonical = yield* fileSystem.realPath(folder);
    const info = yield* fileSystem.stat(canonical);
    return info.type === "Directory" && !hasControlCharacter(canonical) ? canonical : null;
  });

  const privateDirectory = Effect.fn("AgentSandbox.privateDirectory")(function* (folder: string) {
    yield* fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 });
    const parent = yield* fileSystem.realPath(path.dirname(folder));
    const canonical = path.join(parent, path.basename(folder));
    if ((yield* fileSystem.realPath(folder)) !== canonical) {
      return yield* new PoolFolderReplacedError({ folder });
    }
    yield* fileSystem.chmod(canonical, 0o700);
    return canonical;
  });

  const resolveInstallation = Effect.fn("AgentSandbox.resolveInstallation")(function* (
    installation: AgentInstallation,
  ) {
    const { driver, instanceId } = installation;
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
    const profile = profiles[driver];
    if (profile === undefined) {
      return yield* new AgentSandboxUnavailableError({ driver, reason: "agent_not_supported" });
    }
    if (!path.isAbsolute(installation.program) || hasControlCharacter(installation.program)) {
      return yield* unavailable(driver);
    }

    const executable = yield* fileSystem.realPath(installation.program).pipe(
      Effect.mapError(
        (cause) =>
          new AgentSandboxUnavailableError({
            driver,
            reason: "setup_needed",
            setupStep:
              "Install this agent on this machine, or correct its program path in settings.",
            cause,
          }),
      ),
    );
    if (
      hasControlCharacter(executable) ||
      (yield* isLauncherExecutable({
        realExecutablePath: executable,
        platform,
        fs: fileSystem,
        path,
      }))
    ) {
      return yield* new AgentSandboxUnavailableError({
        driver,
        reason: "setup_needed",
        setupStep:
          "This agent is started by a script, which the sandbox blocks. Point its provider settings at the agent's own standalone program.",
      });
    }
    const helpers = yield* Effect.filter(
      profile.helpers.map((name) => path.join(path.dirname(executable), name)),
      (helper) => fileSystem.exists(helper),
    );
    const programs = [executable, ...helpers];
    for (const helper of helpers) {
      if ((yield* fileSystem.realPath(helper)) !== helper) return yield* unavailable(driver);
    }

    const folder = yield* privateDirectory(path.join(agentsFolder, instanceId));
    const loginFolder = yield* privateDirectory(path.join(folder, "login"));
    // This server's own Node or Electron. The standalone server has neither to give.
    let runtime: ReturnType<typeof grokRuntime> | undefined;
    if (driver === "cursor") {
      if (platform !== "darwin" || standalone || executable !== executablePath) {
        return yield* new AgentSandboxUnavailableError({
          driver,
          reason: "agent_not_supported",
        });
      }
      // The SDK keeps a session's database in a folder named after the copy's whole path, so the
      // data folder's path is in there twice, and SQLite opens none longer than 512 bytes.
      const hash = "0".repeat(64);
      const copy = path.join(stateDir, "agent-pool", "copies", hash, hash, "work");
      const database = path.join(
        folder,
        "sessions",
        copyKey(copy),
        "projects",
        copy.slice(1).replaceAll(path.sep, "-"),
        "sdk-agent-store",
        hash,
        "index.db",
      );
      if (Buffer.byteLength(database) > 500) {
        return yield* new AgentSandboxUnavailableError({
          driver,
          reason: "setup_needed",
          setupStep:
            "The path of T3 Code's data folder on this machine is too long for Grok Build. Move it to a shorter path.",
        });
      }
      runtime = yield* Effect.try({
        try: () => grokRuntime(executable, platform, arch),
        catch: (cause) => unavailable(driver, cause),
      });
    }
    const token =
      profile.token === true
        ? yield* secrets
            .get(poolTokenSecret(driver, instanceId))
            .pipe(
              Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes).trim())),
              Effect.map(Option.getOrElse(() => "")),
            )
        : undefined;
    const [credential] = profile.login.files;
    const signedIn =
      credential === undefined
        ? token !== undefined && token !== ""
        : yield* fileSystem.exists(path.join(loginFolder, credential));
    return {
      driver,
      profile,
      programs,
      executable,
      given: installation.program,
      folder,
      loginFolder,
      token,
      signedIn,
      runtime,
    };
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

  type Purpose = "check" | "login" | "probe" | "run";

  const readIfPresent = (file: string) =>
    NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : null;

  /** What one launch gets. `linked` is what it can write outside its own home. */
  const makeHome = (
    installation: Installation,
    base: string,
    purpose: Purpose,
    sessions: string | undefined,
  ) => {
    const { driver, profile, loginFolder, token } = installation;
    const home = NodeFS.mkdtempSync(path.join(base, "home-"));
    const state = path.join(home, profile.state);
    const temp = path.join(home, "tmp");
    const linked: Array<string> = [];
    const copied = new Map<string, string>();
    NodeFS.mkdirSync(temp, { mode: 0o700 });
    NodeFS.mkdirSync(path.dirname(state), { recursive: true, mode: 0o700 });
    NodeFS.mkdirSync(state, { mode: 0o700 });
    for (const [name, content] of Object.entries(profile.settings)) {
      NodeFS.writeFileSync(path.join(state, name), content, { mode: 0o600 });
    }
    if ((purpose === "run" || purpose === "probe") && profile.login.locks !== undefined) {
      for (const name of [...profile.login.files, ...profile.login.locks]) {
        NodeFS.symlinkSync(path.join(loginFolder, name), path.join(state, name));
      }
      linked.push(loginFolder);
    } else if (purpose !== "check") {
      for (const name of profile.login.files) {
        const saved = readIfPresent(path.join(loginFolder, name));
        if (saved === null) continue;
        NodeFS.writeFileSync(path.join(state, name), saved, { mode: 0o600 });
        copied.set(name, saved);
      }
    }
    if (sessions !== undefined) {
      for (const name of profile.sessions) {
        const saved = path.join(sessions, name);
        NodeFS.symlinkSync(saved, path.join(state, name));
        if (platform !== "linux") linked.push(saved);
      }
      // One mount for all of them: Codex archives a session by moving it to the next folder.
      if (platform === "linux") linked.push(sessions);
    }
    return {
      home,
      state,
      copied,
      linked,
      // An argument: a packaged Electron ignores it in NODE_OPTIONS.
      preload: driver === "cursor" ? ["--require", path.join(state, "t3-pool-preload.cjs")] : [],
      env: (lang: string | undefined) => ({
        HOME: home,
        PATH: "/usr/bin:/bin",
        TMPDIR: temp,
        TMP: temp,
        TEMP: temp,
        LANG: lang ?? "en_US.UTF-8",
        ...(driver === "claudeAgent"
          ? {
              CLAUDE_CONFIG_DIR: state,
              CLAUDE_CODE_TMPDIR: temp,
              USE_BUILTIN_RIPGREP: "1",
              ...(purpose === "run" && token !== undefined
                ? { CLAUDE_CODE_OAUTH_TOKEN: token }
                : {}),
            }
          : {}),
        ...(driver === "codex" ? { CODEX_HOME: state, CODEX_SQLITE_HOME: temp } : {}),
        // Codex otherwise checks certificates through the keychain service, which stays closed.
        ...(driver === "codex" && platform === "darwin"
          ? { SSL_CERT_FILE: "/private/etc/ssl/cert.pem" }
          : {}),
        ...(driver === "cursor"
          ? {
              // Without it the desktop app's program starts the app, not Node.
              ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
              // Homebrew's Node stops if it may not read its OpenSSL settings in /opt/homebrew.
              OPENSSL_CONF: "/dev/null",
              ...(purpose === "run" && token !== undefined ? { CURSOR_API_KEY: token } : {}),
            }
          : {}),
        ...(driver === "antigravity"
          ? {
              // Google can switch on AGY's Python tool at any time, and no setting refuses it.
              ANTIGRAVITY_PYTHON: "/dev/null",
              // The keychain stays closed.
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
              AGY_ACP_FORCE_FILE_STORAGE: "1",
            }
          : {}),
        DISABLE_TELEMETRY: "1",
        DISABLE_AUTOUPDATER: "1",
      }),
    };
  };

  type Home = ReturnType<typeof makeHome>;

  /**
   * A login command works on copies, out of reach of running agents. What it changed is moved back
   * at the end, so one that is given up leaves a login alone that an agent refreshed meanwhile.
   */
  const saveLogin = ({ loginFolder, profile }: Installation, { home, state, copied }: Home) => {
    for (const name of profile.login.files) {
      const after = readIfPresent(path.join(state, name));
      if (after === (copied.get(name) ?? null)) continue;
      const saved = path.join(loginFolder, name);
      if (after === null) {
        NodeFS.rmSync(saved, { force: true });
        continue;
      }
      const staged = path.join(loginFolder, `.${path.basename(home)}-${name}`);
      NodeFS.writeFileSync(staged, after, { mode: 0o600, flag: "wx" });
      NodeFS.renameSync(staged, saved);
    }
  };

  const findLauncher = Effect.fn("AgentSandbox.findLauncher")(function* (
    driver: ProviderDriverKind,
  ) {
    const found = yield* Effect.findFirst(
      [
        path.resolve(import.meta.dirname, "agent-pool", "t3-pool-landlock"),
        path.resolve(import.meta.dirname, "../agent-pool", "t3-pool-landlock"),
        path.resolve(import.meta.dirname, "../../dist/agent-pool", "t3-pool-landlock"),
        path.resolve(path.dirname(executablePath), "agent-pool", "t3-pool-landlock"),
        path.resolve(path.dirname(executablePath), "resources/agent-pool", "t3-pool-landlock"),
      ],
      (file) => fileSystem.exists(file),
    );
    if (Option.isNone(found)) return yield* unavailable(driver);
    return yield* fileSystem.realPath(found.value);
  });

  const canMountSafely = Effect.fn("AgentSandbox.canMountSafely")(function* (
    mounts: ReadonlyArray<string>,
  ) {
    const reserved = [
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
    ];
    if (
      mounts.some(
        (entry) =>
          entry === "/tmp" ||
          reserved.some((root) => isWithin(root, entry) || isWithin(entry, root)),
      )
    ) {
      return false;
    }
    const entries = (yield* fileSystem.readFileString("/proc/self/mountinfo"))
      .trim()
      .split("\n")
      .flatMap((line) => {
        const [prefix, suffix] = line.split(" - ");
        const target = prefix?.split(" ")[4];
        if (target === undefined) return [];
        return {
          target: target.replace(/\\([0-7]{3})/g, (_, octal: string) =>
            String.fromCharCode(Number.parseInt(octal, 8)),
          ),
          type: suffix?.split(" ")[0] ?? "",
        };
      });
    const wsl = /microsoft/i.test(kernel);
    return mounts.every((source) => {
      if (entries.some(({ target }) => target !== source && isWithin(source, target))) return false;
      if (!wsl) return true;
      const owner = entries
        .filter(({ target }) => isWithin(target, source))
        .sort((left, right) => right.target.length - left.target.length)[0];
      return owner !== undefined && ["ext4", "tmpfs", "overlay"].includes(owner.type);
    });
  });

  const prepare = Effect.fn("AgentSandbox.prepare")(function* (
    installation: Installation,
    purpose: Purpose,
    project?: ConfinedProject,
  ) {
    const { driver, profile, executable, programs, folder } = installation;
    const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: TEMPORARY_PREFIX });
    const base = yield* fileSystem.realPath(tempDir);
    const probeCopy = path.join(base, "project");
    const decoy = path.join(base, "personal-decoy.txt");
    const outsideWrite = path.join(base, "outside-write");
    yield* fileSystem.makeDirectory(probeCopy, { mode: 0o700 });
    yield* fileSystem.writeFileString(decoy, "sandbox probe\n", { mode: 0o600 });
    const copyRoot = project === undefined ? probeCopy : yield* absoluteDirectory(project.copyRoot);
    if (
      copyRoot === null ||
      [executable, base, folder, userHome].some((entry) => isWithin(copyRoot, entry)) ||
      isWithin(folder, copyRoot) ||
      programs.some((program) => isWithin(folder, program))
    ) {
      return yield* unavailable(driver);
    }
    const attachments =
      project?.attachmentsDir === undefined
        ? undefined
        : yield* absoluteDirectory(project.attachmentsDir);
    if (
      attachments === null ||
      (attachments !== undefined &&
        [copyRoot, base, folder].some(
          (entry) => isWithin(attachments, entry) || isWithin(entry, attachments),
        ))
    ) {
      return yield* unavailable(driver);
    }
    const { runtime } = installation;
    const readOnly = [
      ...(attachments === undefined ? [] : [attachments]),
      ...(runtime?.readOnlyTrees ?? []),
    ];
    let sessions: string | undefined;
    if (project !== undefined) {
      sessions = yield* privateDirectory(
        path.join(folder, "sessions", copyKey(path.resolve(project.copyRoot))),
      );
      for (const name of profile.sessions) yield* privateDirectory(path.join(sessions, name));
    }
    const listens = profile.listens || purpose === "login";
    const newHome = (use: Purpose) =>
      makeHome(installation, base, use, use === "check" ? undefined : sessions);
    const probeHome = newHome(purpose);
    const versionHome = newHome("check");

    let wrap: (
      home: Home,
      args: ReadonlyArray<string>,
      lang?: string,
    ) => AgentProcess & { readonly cwd: string };
    let probe: Parameters<typeof runProbe>[0];
    if (platform === "darwin") {
      const writeProfile = (home: Home, extraProgram?: string) => {
        const file = `${home.home}.sb`;
        const allowed = extraProgram === undefined ? programs : [...programs, extraProgram];
        const trees = [copyRoot, home.home, ...home.linked];
        NodeFS.writeFileSync(
          file,
          buildMacSandboxProfile({
            trees,
            readOnlyTrees: readOnly,
            programs: allowed,
            // Codex and AGY resolve their own paths step by step, and read /etc/hosts through a link.
            metadata:
              driver === "claudeAgent"
                ? []
                : [
                    "/etc",
                    "/private/etc",
                    ...new Set([...trees, ...readOnly, ...programs].flatMap(ancestors)),
                    // Grok Build refuses every file it can't check against these.
                    ...(driver === "cursor"
                      ? ["/tmp", "/private/etc/ssl", "/private/etc/ssl/certs"]
                      : []),
                  ],
            preferences: driver === "codex",
            libraries: runtime?.libraries ?? [],
            listens,
            loopbackPort: project?.loopbackPort,
          }),
          { mode: 0o600 },
        );
        return file;
      };
      wrap = (home, args, lang) => ({
        command: macSandbox,
        args: ["-f", writeProfile(home), executable, ...home.preload, ...args],
        cwd: copyRoot,
        env: home.env(lang),
      });
      const probeArgs = [
        decoy,
        outsideWrite,
        "/usr/bin/true",
        path.join(probeHome.home, "inside-write"),
        probeOk,
      ];
      const control = yield* runProbe({
        command: macProbeShell,
        args: [...macProbeArgs, "control", ...probeArgs],
        cwd: probeCopy,
        env: probeHome.env(undefined),
      });
      if (!control.success) return yield* unavailable(driver);
      yield* fileSystem.remove(outsideWrite);
      probe = {
        command: macSandbox,
        args: [
          "-f",
          writeProfile(probeHome, macProbeShell),
          macProbeShell,
          ...macProbeArgs,
          "sandbox",
          ...probeArgs,
        ],
        cwd: copyRoot,
        env: probeHome.env(undefined),
      };
    } else {
      const launcher = yield* findLauncher(driver);
      const blocked = yield* fileSystem.realPath("/usr/bin/true");
      if (
        !(yield* canMountSafely([
          base,
          copyRoot,
          launcher,
          ...programs,
          ...readOnly,
          ...probeHome.linked,
        ]))
      ) {
        return yield* unavailable(driver);
      }
      const stagedPrograms = yield* Effect.forEach(programs, (program, index) =>
        fileSystem
          .writeFileString(path.join(base, `program-${index}`), "", { mode: 0o600 })
          .pipe(Effect.as({ path: program, staged: path.join(base, `program-${index}`) })),
      );
      const sandboxArgs = (home: Home) => ({
        launcher,
        copyRoot,
        writable: [home.home, ...home.linked],
        readOnly,
        programs: stagedPrograms,
        command: executable,
        loopbackPort: project?.loopbackPort,
        listens,
      });
      wrap = (home, args, lang) => ({
        command: launcher,
        args: buildLinuxSandboxArgs({ ...sandboxArgs(home), args }),
        cwd: copyRoot,
        env: home.env(lang),
      });
      probe = {
        command: launcher,
        args: buildLinuxSandboxArgs({
          ...sandboxArgs(probeHome),
          args: [],
          probe: { blocked, decoy, temp: probeHome.home },
        }),
        cwd: probeCopy,
        env: probeHome.env(undefined),
      };
    }

    const probed = yield* runProbe(probe);
    if (!probed.success || probed.output !== probeOk) {
      if (platform === "linux" && (yield* blockedByAppArmor)) {
        return yield* new AgentSandboxUnavailableError({
          driver,
          reason: "setup_needed",
          setupStep: appArmorSetup,
        });
      }
      return yield* unavailable(driver);
    }

    const started = yield* runProbe(
      wrap(
        versionHome,
        // Node's own version says nothing about the agent, and the SDK's also shows it can be read.
        runtime === undefined
          ? ["--version"]
          : ["--print", "require(process.argv[1]).version", runtime.version],
      ),
    );
    const version = /(?:^|\s)(\d+\.\d+\.\d+[^\s]*)(?=\s|$)/.exec(started.output)?.[1];
    if (!started.success || version === undefined) {
      return yield* new AgentSandboxUnavailableError({
        driver,
        reason: "agent_version_failed",
        setupStep: "Check that this agent is installed and starts on this machine.",
      });
    }
    const homes: Array<Home> = [];
    const agent: ConfinedAgent = {
      launch: (process) => {
        if (process.command !== executable && process.command !== installation.given) {
          throw new AgentSandboxUnavailableError({ driver, reason: "failed" });
        }
        try {
          const home = newHome(purpose);
          homes.push(home);
          for (const [name, content] of Object.entries(process.homeFiles ?? {})) {
            const file = path.join(home.home, name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
            NodeFS.writeFileSync(file, content, { mode: 0o600, flag: "wx" });
          }
          return { ...wrap(home, process.args, process.env.LANG), [confined]: true };
        } catch (cause) {
          throw new AgentSandboxUnavailableError({ driver, reason: "failed", cause });
        }
      },
    };
    return { agent, version, homes, sessions };
  });

  const open = Effect.fnUntraced(function* (
    input: AgentInstallation,
    purpose: Purpose,
    project?: ConfinedProject,
  ) {
    const installation = yield* resolveInstallation(input);
    if ((purpose === "run" || purpose === "probe") && !installation.signedIn) {
      return yield* new AgentSandboxUnavailableError({
        driver: input.driver,
        reason: "sign_in_needed",
      });
    }
    return { installation, ...(yield* prepare(installation, purpose, project)) };
  });

  const withError =
    (driver: ProviderDriverKind) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((cause) => (isUnavailable(cause) ? cause : unavailable(driver, cause))),
      );

  const check = Effect.fn("AgentSandbox.check")((input: AgentInstallation) =>
    open(input, "check").pipe(
      Effect.flatMap(({ installation, version }) => {
        const { testedVersions, onlyTested } = installation.profile;
        const tested = testedVersions.includes(version);
        return onlyTested !== undefined && !tested
          ? Effect.fail(
              new AgentSandboxUnavailableError({
                driver: input.driver,
                reason: "agent_version_failed",
                setupStep: `The agent pool only runs ${onlyTested} ${testedVersions.join(" or ")}. Install that version on this machine.`,
              }),
            )
          : Effect.succeed({ version, tested, signedIn: installation.signedIn });
      }),
      Effect.scoped,
      withError(input.driver),
    ),
  );

  const confine = Effect.fn("AgentSandbox.confine")(function* (
    input: Parameters<AgentSandbox["Service"]["confine"]>[0],
  ) {
    const { driver } = input.installation;
    if (
      !Number.isInteger(input.loopbackPort) ||
      input.loopbackPort < 1024 ||
      input.loopbackPort > 65535
    ) {
      return yield* new AgentSandboxUnavailableError({
        driver,
        reason: "failed",
        setupStep: "Start the agent's loopback MCP server on an unprivileged port.",
      });
    }
    const { agent, sessions } = yield* open(input.installation, "run", input).pipe(
      withError(driver),
    );
    if (sessions === undefined) return yield* unavailable(driver);
    return { ...agent, sessions };
  });

  const probe = Effect.fn("AgentSandbox.probe")((input: AgentInstallation) =>
    open(input, "probe").pipe(
      Effect.map(({ agent }) => agent),
      withError(input.driver),
    ),
  );

  const login = Effect.fn("AgentSandbox.login")(function* (input: AgentInstallation) {
    const { agent, homes, installation } = yield* open(input, "login").pipe(
      withError(input.driver),
    );
    yield* Effect.addFinalizer(() =>
      Effect.try({
        try: () => homes.forEach((home) => saveLogin(installation, home)),
        catch: (cause) => unavailable(input.driver, cause),
      }).pipe(Effect.catch((cause) => Effect.logWarning("Could not save a pool login", { cause }))),
    );
    return agent;
  });

  const forgetCopy = Effect.fn("AgentSandbox.forgetCopy")(
    function* (copyRoot: string) {
      if (!(yield* fileSystem.exists(agentsFolder))) return;
      const key = copyKey(path.resolve(copyRoot));
      for (const instance of yield* fileSystem.readDirectory(agentsFolder)) {
        yield* fileSystem.remove(path.join(agentsFolder, instance, "sessions", key), {
          recursive: true,
          force: true,
        });
      }
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not delete a pool copy's sessions", { cause }),
    ),
  );

  const realFolder = (folder: string) =>
    fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
  const privateFolders: PoolPrivateFolders = {
    state: [stateDir, yield* realFolder(stateDir)],
    home: userHome,
    temporary: path.join(yield* realFolder(NodeOS.tmpdir()), TEMPORARY_PREFIX),
  };

  return AgentSandbox.of({ check, probe, confine, login, forgetCopy, privateFolders });
});

export const layer = Layer.effect(AgentSandbox, make);
