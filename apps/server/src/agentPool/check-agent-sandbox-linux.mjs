#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { buildLinuxSandboxArgs } from "./AgentSandboxLinux.ts";

function run(command, args, env, cwd) {
  const result = NodeChildProcess.spawnSync(command, args, {
    env,
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 4096,
    timeout: 10000,
    killSignal: "SIGKILL",
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${NodePath.basename(command)} exited ${result.status ?? result.signal}: ${result.error?.message ?? result.stderr.trim()}`,
    );
  }
  return result.stdout.trim();
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

async function check(arch) {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync("/tmp/t3-pool-linux-"));
  const allowedServer = NodeNet.createServer((socket) => socket.destroy());
  const blockedServer = NodeNet.createServer((socket) => socket.destroy());
  try {
    const [loopbackPort, blockedPort] = await Promise.all([
      listen(allowedServer),
      listen(blockedServer),
    ]);
    const copyRoot = NodePath.join(root, 'project " [fixture]');
    const home = NodePath.join(root, "home");
    for (const directory of [copyRoot, home]) {
      NodeFS.mkdirSync(directory, { mode: 0o700 });
    }

    function fixture(name) {
      const source = NodeURL.fileURLToPath(new URL(`./${name}-${arch}`, import.meta.url));
      const destination = NodePath.join(root, name);
      NodeFS.copyFileSync(source, destination);
      NodeFS.chmodSync(destination, 0o700);
      return destination;
    }

    const launcher = fixture("t3-pool-landlock");
    const staticAgent = fixture("agent-fixture-static");
    const dynamicAgent = fixture("agent-fixture-dynamic");
    const blocked = NodePath.join(root, "blocked-probe");
    const projectProgram = NodePath.join(copyRoot, "blocked-program");
    const decoy = NodePath.join(root, "outside-decoy");
    const staged = NodePath.join(root, "staged-program");
    NodeFS.copyFileSync(dynamicAgent, blocked);
    NodeFS.copyFileSync(dynamicAgent, projectProgram);
    NodeFS.chmodSync(blocked, 0o700);
    NodeFS.chmodSync(projectProgram, 0o700);
    NodeFS.writeFileSync(decoy, "synthetic personal file\n", { mode: 0o600 });
    NodeFS.writeFileSync(staged, "", { mode: 0o600 });
    const env = { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin", LANG: "C" };
    const systemProgram = "/usr/bin/true";
    const loader = arch === "x64" ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";

    run(projectProgram, [], env, root);
    run(loader, [projectProgram], env, root);
    run(loader, [systemProgram], env, root);
    if (NodeFS.readFileSync(decoy, "utf8") !== "synthetic personal file\n") {
      throw new Error("The unsandboxed decoy control failed.");
    }

    const input = {
      launcher,
      copyRoot,
      writable: [home],
      programs: [{ path: staticAgent, staged }],
      command: staticAgent,
      args: [],
      loopbackPort,
      listens: false,
    };
    for (const listens of [false, true]) {
      const output = run(
        launcher,
        buildLinuxSandboxArgs({ ...input, listens, probe: { blocked, decoy, temp: home } }),
        env,
        root,
      );
      if (output !== "pool confinement probe passed")
        throw new Error("The confinement probe failed.");
    }
    run(launcher, buildLinuxSandboxArgs(input), env, root);
    run(
      launcher,
      buildLinuxSandboxArgs({
        ...input,
        programs: [{ path: dynamicAgent, staged }],
        command: dynamicAgent,
        args: [String(loopbackPort), String(blockedPort), projectProgram, loader, systemProgram],
      }),
      env,
      root,
    );
    console.log(
      "PASS: static launch, dynamic self-exec, MCP port, and denied read, write, sockets, and unlisted execution.",
    );
  } finally {
    allowedServer.close();
    blockedServer.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

try {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone probe runs without workspace dependencies.
  if (NodeOS.platform() !== "linux") throw new Error("Run this check on Linux or WSL.");
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Selects a prebuilt fixture for the actual host.
  const arch = NodeOS.arch();
  if (arch !== "x64" && arch !== "arm64") throw new Error("Use an x64 or arm64 Linux host.");
  await check(arch);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
