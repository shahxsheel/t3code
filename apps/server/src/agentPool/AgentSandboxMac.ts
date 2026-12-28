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
  readonly copyRoot: string;
  readonly temp: string;
  readonly readTrees: ReadonlyArray<string>;
  readonly readFiles: ReadonlyArray<string>;
  readonly metadata: ReadonlyArray<string>;
  readonly writableState: ReadonlyArray<string>;
  readonly programs: ReadonlyArray<string>;
  readonly keychain: boolean;
  readonly loopbackPort: number | undefined;
}) {
  return [
    "(version 1)",
    "(deny default)",
    "(allow process-fork)",
    "(allow signal (target self))",
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "vm.") (sysctl-name "kern.hostname" "kern.osproductversion" "kern.osrelease" "kern.ostype" "kern.osversion" "kern.version" "kern.maxfilesperproc" "kern.usrstack64" "kern.osvariant_status" "sysctl.proc_cputype"))',
    "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6) (socket-domain AF_UNIX))",
    '(allow network-outbound (remote ip "*:443") (remote ip "*:53") (literal "/private/var/run/mDNSResponder"))',
    '(deny network-outbound (remote ip "localhost:*"))',
    ...(input.loopbackPort === undefined
      ? []
      : [`(allow network-outbound (remote tcp "localhost:${input.loopbackPort}"))`]),
    '(allow mach-lookup (global-name "com.apple.dnssd.service" "com.apple.trustd" "com.apple.trustd.agent"))',
    ...(input.keychain
      ? ['(allow mach-lookup (global-name "com.apple.securityd" "com.apple.SecurityServer"))']
      : []),
    ...pathRule("allow file-read*", "subpath", [
      ...runtimeTrees,
      ...input.readTrees,
      input.copyRoot,
      input.temp,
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
      ...input.readFiles,
      ...input.programs,
    ]),
    ...pathRule("allow file-read-metadata", "literal", input.metadata),
    ...pathRule("allow file-write*", "subpath", [
      input.copyRoot,
      input.temp,
      ...input.writableState,
    ]),
    '(allow file-write-data (literal "/dev/null"))',
    ...pathRule("allow file-map-executable", "subpath", runtimeTrees),
    ...pathRule("allow file-map-executable", "literal", input.programs),
    ...pathRule("allow process-exec", "literal", input.programs),
  ].join("\n");
}
