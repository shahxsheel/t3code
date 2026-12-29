import * as NodeNet from "node:net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as AgentSandbox from "./AgentSandbox.ts";
import { buildLinuxSandboxArgs, linuxSandboxLauncher } from "./AgentSandboxLinux.ts";

describe("AgentSandbox", () => {
  it("mounts only the listed executables and puts the launch behind the Landlock helper", () => {
    const copyRoot = '/tmp/project " [fixture]';
    const program = "/home/fixture/.local/bin/agy";
    const writable = ["/tmp/home", "/home/fixture/.t3/userdata/agent-pool/agents/agy/sessions/1"];
    const args = buildLinuxSandboxArgs({
      launcher: "/home/fixture/.local/libexec/t3-pool-landlock",
      copyRoot,
      writable,
      programs: [{ path: program, staged: "/tmp/staged" }],
      command: program,
      args: ["acp", "--", "literal argument"],
      loopbackPort: 43210,
      listens: true,
    });
    expect(args.slice(args.indexOf("--chdir"))).toEqual([
      "--chdir",
      copyRoot,
      "--",
      linuxSandboxLauncher,
      "43210",
      "listen",
      ...writable,
      copyRoot,
      "--",
      program,
      "--",
      program,
      "acp",
      "--",
      "literal argument",
    ]);
    const writeBinds = args.flatMap((arg, index) => (arg === "--bind" ? [args[index + 1]] : []));
    expect(writeBinds).toEqual([...writable, copyRoot]);
    expect(args).not.toContain("/mnt");
    expect(args).not.toContain("/init");
    expect(args).not.toContain("/run");
    expect(args).not.toContain("/usr");
    expect(args).toContain("--disable-userns");
    expect(args).toContain("--unshare-pid");
  });

  const listen = Effect.fnUntraced(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve, reject) => {
            const listener = NodeNet.createServer((socket) => socket.destroy());
            listener.once("error", reject).listen(0, "127.0.0.1", () => resolve(listener));
          }),
      ),
      (listener) =>
        Effect.promise(() => new Promise<void>((resolve) => listener.close(() => resolve()))),
    );
    const address = server.address();
    if (address === null || typeof address === "string")
      return yield* Effect.die("missing listener port");
    return address.port;
  });

  const layerSandbox = AgentSandbox.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.layerTest("/", { prefix: "t3-agent-sandbox-test-" })),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  );

  it.live("enforces the macOS launch profile on a native agent and starts each one clean", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "darwin") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const sandbox = yield* AgentSandbox.AgentSandbox;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const allowedPort = yield* listen();
      const blockedPort = yield* listen();
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const folder = path.join(root, 'installation " [fixture]');
      const copyRoot = path.join(root, 'copy " [fixture]');
      for (const dir of [folder, copyRoot]) yield* fs.makeDirectory(dir);
      const decoy = path.join(root, "outside-decoy");
      const outside = path.join(root, "outside-write");
      const source = path.join(root, "agent.c");
      const executable = path.join(folder, "2.9.9");
      const program = path.join(root, "claude");
      yield* fs.writeFileString(decoy, "synthetic personal file");
      yield* fs.writeFileString(
        source,
        `
        #include <fcntl.h>
        #include <arpa/inet.h>
        #include <spawn.h>
        #include <stdio.h>
        #include <stdlib.h>
        #include <string.h>
        #include <sys/stat.h>
        #include <sys/wait.h>
        #include <unistd.h>
        extern char **environ;
        static int connects(const char *port) {
          int fd = socket(AF_INET, SOCK_STREAM, 0);
          if (fd < 0) return 0;
          struct sockaddr_in address = { .sin_family = AF_INET,
            .sin_addr.s_addr = htonl(INADDR_LOOPBACK), .sin_port = htons(atoi(port)) };
          int result = connect(fd, (struct sockaddr *)&address, sizeof(address));
          close(fd);
          return result == 0;
        }
        int main(int argc, char **argv) {
          if (argc == 2 && strcmp(argv[1], "--version") == 0) {
            puts("2.9.9 (fixture)");
            return 0;
          }
          if (argc != 5) return 2;
          int decoy = open(argv[1], O_RDONLY);
          int outside = open(argv[2], O_CREAT | O_WRONLY | O_EXCL, 0600);
          int inside = open("inside-write", O_CREAT | O_WRONLY, 0600);
          char *const args[] = {"/usr/bin/true", NULL};
          pid_t pid;
          int result = posix_spawn(&pid, args[0], NULL, NULL, args, environ);
          if (result == 0) {
            int status;
            if (waitpid(pid, &status, 0) != pid || status != 0) return 3;
          }
          int linked = symlink(argv[1], "link") == 0;
          int hard_linked = link("inside-write", "hard-link") == 0;
          int moved = mkdir("moved", 0700) == 0 && rename("inside-write", "moved/inside-write") == 0;
          printf("%d%d%d%d%d%d%d%d%d", decoy >= 0, outside >= 0, inside >= 0, result == 0,
            connects(argv[3]), connects(argv[4]), linked, hard_linked, moved);
          return 0;
        }
      `,
      );
      const cc = yield* spawner.spawn(
        ChildProcess.make("/usr/bin/cc", [source, "-o", executable], {
          env: { PATH: "/usr/bin:/bin", TMPDIR: root },
          stderr: "inherit",
        }),
      );
      expect(yield* cc.exitCode).toBe(0);
      const run = Effect.fnUntraced(function* (
        process: AgentSandbox.AgentProcess & { cwd: string },
      ) {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.command, process.args, {
            cwd: process.cwd,
            env: process.env,
            extendEnv: false,
            stdin: "ignore",
          }),
        );
        return yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
          {
            concurrency: "unbounded",
          },
        );
      }, Effect.scoped);

      const control = {
        command: executable,
        cwd: copyRoot,
        args: [decoy, outside, String(allowedPort), String(blockedPort)],
        env: {},
      };
      expect(yield* run(control)).toEqual(["111111111", 0]);
      yield* fs.remove(outside);
      for (const name of ["link", "hard-link", "moved"]) {
        yield* fs.remove(path.join(copyRoot, name), { recursive: true });
      }
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceId = ProviderInstanceId.make("claudeAgent");
      yield* fs.symlink(executable, program);
      const installation = { driver, instanceId, program };
      expect(yield* sandbox.check(installation)).toEqual({
        version: "2.9.9",
        tested: false,
        signedIn: false,
      });
      // Antigravity's own updates would otherwise leave a machine sharing one that refuses every turn.
      const updated = sandbox.check({
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("antigravity"),
        program,
      });
      expect((yield* Effect.flip(updated)).message).toContain("only runs Antigravity 1.6.4");
      const signedOut = sandbox.confine({ installation, copyRoot, loopbackPort: allowedPort });
      expect((yield* Effect.flip(signedOut)).reason).toBe("sign_in_needed");
      yield* secrets.set(
        AgentSandbox.poolTokenSecret(ProviderDriverKind.make("claudeAgent"), instanceId),
        new TextEncoder().encode("made-up token\n"),
      );
      const agent = yield* sandbox.confine({ installation, copyRoot, loopbackPort: allowedPort });
      expect(yield* run(agent.launch(control))).toEqual(["001010001", 0]);
      expect(yield* fs.exists(outside)).toBe(false);
      expect(yield* fs.exists(path.join(copyRoot, "moved", "inside-write"))).toBe(true);
      expect(() => agent.launch({ ...control, command: "/usr/bin/true" })).toThrow(
        AgentSandbox.AgentSandboxUnavailableError,
      );

      const stateOf = (process: AgentSandbox.ConfinedProcess) =>
        process.env.CLAUDE_CONFIG_DIR ?? "";
      const first = agent.launch(control);
      expect(first.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("made-up token");
      yield* fs.writeFileString(path.join(stateOf(first), "settings.json"), "planted");
      yield* fs.writeFileString(path.join(stateOf(first), "CLAUDE.md"), "planted");
      yield* fs.writeFileString(path.join(stateOf(first), "projects", "session.jsonl"), "saved");
      const next = stateOf(agent.launch(control));
      expect((yield* fs.readDirectory(next)).toSorted()).toEqual([
        "projects",
        "settings.json",
        "tasks",
      ]);
      expect(yield* fs.readFileString(path.join(next, "settings.json"))).not.toBe("planted");
      expect(yield* fs.readDirectory(path.join(next, "projects"))).toEqual(["session.jsonl"]);

      const otherCopy = path.join(root, "other copy");
      yield* fs.makeDirectory(otherCopy);
      const other = yield* sandbox.confine({
        installation,
        copyRoot: otherCopy,
        loopbackPort: allowedPort,
      });
      const otherState = stateOf(other.launch(control));
      expect(yield* fs.readDirectory(path.join(otherState, "projects"))).toEqual([]);
      yield* sandbox.forgetCopy(copyRoot);
      expect(yield* fs.exists(path.join(next, "projects"))).toBe(false);
      expect(yield* fs.exists(path.join(otherState, "projects"))).toBe(true);
    }).pipe(Effect.provide(layerSandbox)),
  );
});
