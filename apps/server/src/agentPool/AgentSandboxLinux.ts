export const linuxSandboxLauncher = "/.t3-pool-landlock";

const libraryDirectories = [
  "/lib",
  "/lib64",
  "/lib/x86_64-linux-gnu",
  "/lib/aarch64-linux-gnu",
  "/usr/lib",
  "/usr/lib64",
  "/usr/lib/x86_64-linux-gnu",
  "/usr/lib/aarch64-linux-gnu",
];
const libraries = [
  "libc.so.6",
  "libc.musl-x86_64.so.1",
  "libc.musl-aarch64.so.1",
  "libdl.so.2",
  "libgcc_s.so.1",
  "libm.so.6",
  "libpthread.so.0",
  "libresolv.so.2",
  "librt.so.1",
  "libstdc++.so.6",
  "libz.so.1",
];
const systemLoaders = [
  "/lib64/ld-linux-x86-64.so.2",
  "/lib/ld-linux-aarch64.so.1",
  "/lib/ld-musl-x86_64.so.1",
  "/lib/ld-musl-aarch64.so.1",
];
const runtimeFiles = [
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/resolv.conf",
  "/etc/ssl/cert.pem",
  "/etc/ssl/certs",
  "/etc/pki/tls/certs",
];

export function buildLinuxSandboxArgs(input: {
  readonly launcher: string;
  readonly copyRoot: string;
  /** Its home first, then its saved sessions and login. */
  readonly writable: ReadonlyArray<string>;
  readonly readOnly?: ReadonlyArray<string>;
  readonly programs: ReadonlyArray<{ readonly path: string; readonly staged: string }>;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly loopbackPort: number | undefined;
  /** Whether it may accept connections, on a port the system picks. */
  readonly listens: boolean;
  readonly probe?: { readonly blocked: string; readonly decoy: string; readonly temp: string };
}): ReadonlyArray<string> {
  const readOnly = input.readOnly ?? [];
  const writable = [...input.writable, input.copyRoot];
  const noexecPaths = [...writable, ...readOnly];
  const programPaths = input.programs.map((program) => program.path);
  const runtime = [
    ...runtimeFiles,
    ...systemLoaders,
    ...libraryDirectories.flatMap((directory) =>
      libraries.map((library) => `${directory}/${library}`),
    ),
  ];
  return [
    "--sandbox",
    ...input.programs.flatMap((program) => [program.path, program.staged]),
    "--",
    ...noexecPaths,
    "--",
    "/usr/bin/bwrap",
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
    ...runtime.flatMap((source) => ["--ro-bind-try", source, source]),
    "--ro-bind",
    input.launcher,
    linuxSandboxLauncher,
    ...writable.flatMap((source) => ["--bind", source, source]),
    ...readOnly.flatMap((source) => ["--ro-bind", source, source]),
    ...input.programs.flatMap((program) => ["--ro-bind", program.staged, program.path]),
    ...(input.probe === undefined ? [] : ["--ro-bind", input.probe.blocked, input.probe.blocked]),
    "--remount-ro",
    "/dev",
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
    String(input.loopbackPort ?? 0),
    input.listens ? "listen" : "no-listen",
    ...noexecPaths,
    "--",
    ...programPaths,
    "--",
    ...(input.probe === undefined
      ? [input.command, ...input.args]
      : ["--probe", input.probe.blocked, input.probe.decoy, input.probe.temp]),
  ];
}
