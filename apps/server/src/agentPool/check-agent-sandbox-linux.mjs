#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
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
      `${command}: ${result.error?.message ?? (result.stderr.trim() || result.status)}`,
    );
  }
  return result.stdout.trim();
}

function check() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync("/tmp/t3-pool-linux-"));
  try {
    const copyRoot = NodePath.join(root, 'project " [fixture]');
    const stateFolder = NodePath.join(root, "state");
    const temp = NodePath.join(root, "scratch");
    for (const directory of [copyRoot, stateFolder, temp])
      NodeFS.mkdirSync(directory, { mode: 0o700 });

    const launcher = NodePath.join(root, "landlock");
    const source = NodeURL.fileURLToPath(new URL("./AgentSandboxLandlock.c", import.meta.url));
    const env = { HOME: root, TMPDIR: temp, PATH: "/usr/bin:/bin", LANG: "C" };
    run("/usr/bin/cc", ["-O2", "-Wall", "-Wextra", "-Werror", source, "-o", launcher], env, root);

    const allowed = NodePath.join(root, "allowed-probe");
    const blocked = NodePath.join(root, "blocked-probe");
    const fixture = NodePath.join(root, "fixture.c");
    NodeFS.writeFileSync(fixture, "int main(void) { return 0; }\n", { mode: 0o600 });
    run("/usr/bin/cc", ["-static", fixture, "-o", allowed], env, root);
    NodeFS.copyFileSync(allowed, blocked);
    NodeFS.chmodSync(blocked, 0o700);
    const decoy = NodePath.join(root, "outside-decoy");
    NodeFS.writeFileSync(decoy, "synthetic personal file\n", { mode: 0o600 });

    run(blocked, [], env, root);
    if (NodeFS.readFileSync(decoy, "utf8") !== "synthetic personal file\n") {
      throw new Error("The unsandboxed decoy control failed.");
    }
    const input = {
      launcher,
      copyRoot,
      stateFolder,
      temp,
      writableState: [],
      programs: [allowed],
      command: allowed,
      args: [],
    };
    const output = run(
      "/usr/bin/bwrap",
      buildLinuxSandboxArgs({ ...input, probe: { blocked, decoy } }),
      env,
      root,
    );
    if (output !== "pool confinement probe passed")
      throw new Error("The confinement probe failed.");
    run("/usr/bin/bwrap", buildLinuxSandboxArgs(input), env, root);
    console.log(
      "PASS: listed ELF starts. Unlisted ELF, decoy reads, outside writes, /mnt, /init, and Unix/VSOCK sockets are blocked.",
    );
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
}

try {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone probe runs without workspace dependencies.
  if (NodeOS.platform() !== "linux") throw new Error("Run this check on Linux or WSL.");
  if (process.argv.length !== 2) throw new Error("Usage: node check-agent-sandbox-linux.mjs");
  check();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
