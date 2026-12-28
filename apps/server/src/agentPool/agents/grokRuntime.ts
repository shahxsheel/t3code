// oxlint-disable effecttsgo/node-builtin-import -- resolving packages is Node's own job.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/**
 * Grok Build has no program of its own. Its agent is T3's Cursor SDK worker, so the sandbox runs
 * this server's Node on this server's code.
 */
export const grokWorkerEntry = () =>
  // A bundle is one bin.mjs; development and tests run the sources.
  NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../../bin.ts" : "./bin.mjs", import.meta.url),
  );

const present = (paths: ReadonlyArray<string>) =>
  paths.flatMap((entry) => (NodeFS.existsSync(entry) ? [NodeFS.realpathSync(entry)] : []));

/** The code the worker loads, and nothing else of a source checkout (its `.env` and `.git`). */
const codeOf = (entry: string) => {
  const installed = entry.indexOf(`${NodePath.sep}node_modules${NodePath.sep}`);
  if (installed >= 0) return [entry.slice(0, installed + `${NodePath.sep}node_modules`.length)];
  const server = NodePath.resolve(entry, "../..");
  const root = NodePath.resolve(server, "../..");
  return present([
    NodePath.join(root, "node_modules"),
    NodePath.join(root, "package.json"),
    NodePath.join(root, "packages"),
    NodePath.join(root, "scripts"),
    ...["dist", "node_modules", "package.json", "src"].map((name) => NodePath.join(server, name)),
  ]);
};

/** Homebrew's Node loads libraries from beside it. */
const sharedLibraries = (program: string) =>
  ["/opt/homebrew", "/usr/local"].flatMap((prefix) =>
    program.startsWith(`${prefix}/Cellar/`) ? present([`${prefix}/Cellar`, `${prefix}/opt`]) : [],
  );

/** Throws where the SDK is not installed. */
export const grokRuntime = (program: string, platform: NodeJS.Platform, arch: string) => {
  const entry = NodeFS.realpathSync(grokWorkerEntry());
  const sdk = NodeModule.createRequire(entry).resolve("@cursor/sdk");
  const native = NodeModule.createRequire(sdk).resolve(
    `@cursor/sdk-${platform}-${arch}/package.json`,
  );
  const libraries = sharedLibraries(program);
  return {
    version: NodePath.resolve(sdk, "../../../package.json"),
    readOnlyTrees: [...codeOf(entry), ...libraries],
    libraries: [
      ...libraries,
      ...present([NodePath.join(NodeFS.realpathSync(native), "../vendor")]),
    ],
  };
};

/**
 * The SDK refuses every file change until it has seen that the system won't follow a link, and it
 * makes a link to find out. The pool's sandbox forbids links, so this answers for that one check.
 * macOS refuses them since version 11.
 */
export const grokPreload = `const fs = require("node:fs/promises");
const { symlink, open } = fs;
const probes = [];
fs.symlink = async (target, path, type) => {
  if (/\\/cursor-nofollow-any-[^/]+\\/link$/.test(String(path))) return void probes.push(path + "/");
  return symlink(target, path, type);
};
fs.open = async (path, ...rest) => {
  if (probes.some((probe) => String(path).startsWith(probe))) {
    throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
  }
  return open(path, ...rest);
};
require("node:module").syncBuiltinESMExports();
`;
