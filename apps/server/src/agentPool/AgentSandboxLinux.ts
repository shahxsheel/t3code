export const linuxSandboxLauncher = "/.t3-pool-landlock";

const runtimeDirectories = [
  "/usr/lib",
  "/usr/lib64",
  "/lib",
  "/lib64",
  "/usr/share/zoneinfo",
  "/etc/ssl/certs",
  "/etc/pki/tls/certs",
];

const runtimeFiles = ["/etc/ld.so.cache", "/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"];

export function buildLinuxSandboxArgs(input: {
  readonly launcher: string;
  readonly copyRoot: string;
  readonly temp: string;
  readonly stateFolder: string;
  readonly writableState: ReadonlyArray<string>;
  readonly programs: ReadonlyArray<string>;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly probe?: { readonly blocked: string; readonly decoy: string };
}): ReadonlyArray<string> {
  return [
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--unshare-cgroup-try",
    "--cap-drop",
    "ALL",
    "--die-with-parent",
    "--new-session",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    ...[...runtimeDirectories, ...runtimeFiles].flatMap((source) => [
      "--ro-bind-try",
      source,
      source,
    ]),
    "--ro-bind",
    input.launcher,
    linuxSandboxLauncher,
    "--ro-bind",
    input.stateFolder,
    input.stateFolder,
    ...input.writableState.flatMap((source) => ["--bind", source, source]),
    ...input.programs.flatMap((source) => ["--ro-bind", source, source]),
    "--bind",
    input.copyRoot,
    input.copyRoot,
    "--bind",
    input.temp,
    input.temp,
    ...(input.probe === undefined ? [] : ["--ro-bind", input.probe.blocked, input.probe.blocked]),
    "--remount-ro",
    "/tmp",
    "--remount-ro",
    "/proc",
    "--remount-ro",
    "/",
    "--chdir",
    input.copyRoot,
    "--",
    linuxSandboxLauncher,
    ...input.programs,
    "--",
    ...(input.probe === undefined
      ? [input.command, ...input.args]
      : ["--probe", input.probe.blocked, input.probe.decoy, input.temp]),
  ];
}
