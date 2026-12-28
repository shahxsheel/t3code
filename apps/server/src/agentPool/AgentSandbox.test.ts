import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Stream from "effect/Stream";

import * as AgentSandbox from "./AgentSandbox.ts";
import { buildLinuxSandboxArgs, linuxSandboxLauncher } from "./AgentSandboxLinux.ts";

describe("AgentSandbox", () => {
  it("mounts only the listed executables and puts the launch behind the Landlock helper", () => {
    const copyRoot = '/tmp/project " [fixture]';
    const program = "/home/fixture/.local/bin/agy";
    const stateFolder = "/home/fixture/.gemini/antigravity-cli";
    const writable = stateFolder + "/conversations";
    const args = buildLinuxSandboxArgs({
      launcher: "/home/fixture/.local/libexec/t3-pool-landlock",
      copyRoot,
      temp: "/tmp/scratch",
      stateFolder,
      writableState: [writable],
      programs: [program],
      command: program,
      args: ["acp", "--", "literal argument"],
    });
    expect(args.slice(args.indexOf("--chdir"))).toEqual([
      "--chdir",
      copyRoot,
      "--",
      linuxSandboxLauncher,
      program,
      "--",
      program,
      "acp",
      "--",
      "literal argument",
    ]);
    const writeBinds = args.flatMap((arg, index) => (arg === "--bind" ? [args[index + 1]] : []));
    expect(writeBinds).toEqual([writable, copyRoot, "/tmp/scratch"]);
    expect(args).not.toContain("/mnt");
    expect(args).not.toContain("/init");
    expect(args).not.toContain("/run");
    expect(args).not.toContain("/usr");
    expect(args).toContain("--disable-userns");
    expect(args).toContain("--unshare-pid");
  });

  it.live("enforces the macOS launch profile on a native agent and refuses unlisted launches", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "darwin") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const sandbox = yield* AgentSandbox.AgentSandbox;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const folder = path.join(root, 'installation " [fixture]');
      const stateFolder = path.join(root, 'state " [fixture]');
      const copyRoot = path.join(root, 'copy " [fixture]');
      for (const dir of [folder, stateFolder, copyRoot]) yield* fs.makeDirectory(dir);
      const decoy = path.join(root, "outside-decoy");
      const outside = path.join(root, "outside-write");
      const source = path.join(root, "agent.c");
      const executable = path.join(folder, "claude");
      yield* fs.writeFileString(decoy, "synthetic personal file");
      yield* fs.writeFileString(
        source,
        `
        #include <fcntl.h>
        #include <spawn.h>
        #include <stdio.h>
        #include <string.h>
        #include <sys/wait.h>
        #include <unistd.h>
        extern char **environ;
        int main(int argc, char **argv) {
          if (argc == 2 && strcmp(argv[1], "--version") == 0) {
            puts("2.1.352 (fixture)");
            return 0;
          }
          if (argc != 3) return 2;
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
          printf("%d%d%d%d", decoy >= 0, outside >= 0, inside >= 0, result == 0);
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

      const control = { command: executable, cwd: copyRoot, args: [decoy, outside], env: {} };
      expect(yield* run(control)).toEqual(["1111", 0]);
      yield* fs.remove(outside);
      yield* fs.remove(path.join(copyRoot, "inside-write"));
      const driver = ProviderDriverKind.make("claudeAgent");
      const installation = { driver, version: "2.1.352", folder, stateFolder };
      yield* sandbox.check(installation);
      const agent = yield* sandbox.confine({ installation, copyRoot });
      expect(yield* run(agent.launch(control))).toEqual(["0010", 0]);
      expect(yield* fs.exists(outside)).toBe(false);
      expect(yield* fs.exists(path.join(copyRoot, "inside-write"))).toBe(true);
      expect(() => agent.launch({ ...control, command: "/usr/bin/true" })).toThrow(
        AgentSandbox.AgentSandboxUnavailableError,
      );
      yield* agent.observe({ type: "refused", program: "/usr/bin/true" });
      expect(yield* agent.refusals.pipe(Stream.take(1), Stream.runCollect)).toEqual([
        { program: "/usr/bin/true" },
      ]);
      yield* agent.observe({ type: "executed", program: executable });
      yield* agent.observe({ type: "executed", program: "/usr/bin/true" });
      const breach = yield* Effect.flip(agent.breach);
      expect(breach.program).toBe("/usr/bin/true");
    }).pipe(Effect.provide(AgentSandbox.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );
});
