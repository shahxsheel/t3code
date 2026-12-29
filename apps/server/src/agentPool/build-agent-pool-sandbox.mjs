import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const { values } = NodeUtil.parseArgs({
  options: { output: { type: "string" }, arch: { type: "string" } },
});
const machine = { x64: 62, arm64: 183 }[values.arch];
if (!values.output || machine === undefined) {
  throw new Error("Usage: node build-agent-pool-sandbox.mjs --arch x64|arm64 --output PATH");
}
// oxlint-disable-next-line t3code/no-global-process-runtime -- Validate the native compiler host.
if (NodeOS.platform() !== "linux") throw new Error("Build the agent pool sandbox on Linux.");

const source = NodeURL.fileURLToPath(new URL("./AgentSandboxLandlock.c", import.meta.url));
const output = NodePath.resolve(values.output);
NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
const staging = NodeFS.mkdtempSync(NodePath.join(NodePath.dirname(output), ".pool-sandbox-"));
try {
  const executable = NodePath.join(staging, "t3-pool-landlock");
  NodeChildProcess.execFileSync(
    process.env.CC || "cc",
    ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-static", source, "-o", executable],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  const elf = NodeFS.readFileSync(executable);
  if (elf.subarray(0, 6).toString("hex") !== "7f454c460201" || elf.readUInt16LE(18) !== machine) {
    throw new Error(`The compiler did not produce a Linux ${values.arch} executable.`);
  }
  NodeFS.chmodSync(executable, 0o755);
  NodeFS.renameSync(executable, output);
} finally {
  NodeFS.rmSync(staging, { recursive: true, force: true });
}
