const runtimeTrees = [
  "/System/Library",
  "/usr/lib",
  "/usr/share/icu",
  "/private/var/db/dyld",
  "/System/Volumes/Preboot/Cryptexes/OS",
];

function pathRule(operation: string, filter: "literal" | "subpath", paths: ReadonlyArray<string>) {
  return paths.length === 0
    ? []
    : [`(${operation} ${paths.map((path) => `(${filter} ${JSON.stringify(path)})`).join(" ")})`];
}

export function buildMacSandboxProfile(input: {
  /** All it can write: the project's copy, its home, its sessions and its login. */
  readonly trees: ReadonlyArray<string>;
  readonly readOnlyTrees: ReadonlyArray<string>;
  readonly programs: ReadonlyArray<string>;
  /** Folders whose libraries a program may load, beside the system's own. Never writable. */
  readonly libraries?: ReadonlyArray<string>;
  readonly metadata: ReadonlyArray<string>;
  /** Codex stops at startup when it can't ask for managed preferences. */
  readonly preferences: boolean;
  readonly listens: boolean;
  readonly loopbackPort: number | undefined;
}) {
  return [
    "(version 1)",
    "(deny default)",
    // The default rule still lets a program load a library built inside the project.
    "(deny file-map-executable)",
    "(allow process-fork)",
    "(allow signal (target self))",
    // The default rule still lets a process read another's environment by its ID.
    "(deny process-info*)",
    "(allow process-info* (target self))",
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "vm.") (sysctl-name "kern.hostname" "kern.osproductversion" "kern.osrelease" "kern.ostype" "kern.osversion" "kern.version" "kern.maxfilesperproc" "kern.usrstack64" "kern.osvariant_status" "sysctl.proc_cputype"))',
    "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6) (socket-domain AF_UNIX))",
    '(allow network-outbound (remote ip "*:443") (remote ip "*:53") (literal "/private/var/run/mDNSResponder"))',
    '(deny network-outbound (remote ip "localhost:*"))',
    ...(input.loopbackPort === undefined
      ? []
      : [`(allow network-outbound (remote tcp "localhost:${input.loopbackPort}"))`]),
    ...(input.listens
      ? [
          '(allow network-bind (local ip "localhost:*"))',
          '(allow network-inbound (local ip "localhost:*"))',
        ]
      : []),
    '(allow mach-lookup (global-name "com.apple.dnssd.service" "com.apple.trustd" "com.apple.trustd.agent"))',
    ...(input.preferences
      ? [
          '(allow mach-lookup (global-name "com.apple.cfprefsd.agent" "com.apple.cfprefsd.daemon"))',
          '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
        ]
      : []),
    ...pathRule("allow file-read*", "subpath", [
      ...runtimeTrees,
      ...input.trees,
      ...input.readOnlyTrees,
    ]),
    ...pathRule("allow file-read*", "literal", [
      "/",
      "/dev/null",
      "/dev/urandom",
      "/dev/random",
      "/private/etc/hosts",
      "/private/etc/resolv.conf",
      "/private/etc/localtime",
      "/private/etc/ssl/cert.pem",
      ...input.programs,
    ]),
    // Every name lookup reaches its service through the /var link.
    ...pathRule("allow file-read-metadata", "literal", ["/var", ...input.metadata]),
    ...pathRule("allow file-write*", "subpath", input.trees),
    // Moving one away and leaving a link in its place would lead T3 itself somewhere else.
    ...pathRule("deny file-write-unlink", "literal", input.trees),
    // T3 checks a saved session's path before it reads it, and a link made in between would lead it
    // out. Accepted gap: a link the project already has can be moved in along with its folder.
    "(deny file-write-create (vnode-type SYMLINK))",
    "(deny file-link)",
    '(allow file-write-data (literal "/dev/null"))',
    ...pathRule("allow file-map-executable", "subpath", [
      ...runtimeTrees,
      ...(input.libraries ?? []),
    ]),
    ...pathRule("allow file-map-executable", "literal", input.programs),
    ...pathRule("allow process-exec", "literal", input.programs),
  ].join("\n");
}
