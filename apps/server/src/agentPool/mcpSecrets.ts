import type { PoolMcpServer, PoolMcpText, PoolSetupEntry } from "@t3tools/contracts/agentPool";
import type { McpServerTransport, McpServerVariable } from "@t3tools/contracts/agentTools";

const KEY_LIKE =
  /key|token|secret|passw|pwd|auth|cred|bearer|signature|cookie|session|license|\b(?:sig|pat|dsn|pin)\b/i;
/** A key-like name with its value inside longer text, such as JSON or a shell command. */
const HOLDS_KEY = new RegExp(`(?:${KEY_LIKE.source})[\\w-]*["']?\\s*[:=]|\\bbearer\\s`, "i");
const KNOWN_TOKEN = /^(?:sk-|pk-|gh[a-z]_|github_pat_|glpat-|xox[a-z]-|ya29\.|AKIA|AIza|eyJ)/;

/** Random-looking text. It also catches some harmless names, which the user can mark safe. */
const looksRandom = (text: string) =>
  KNOWN_TOKEN.test(text) ||
  (/^[\w+=.~-]{20,}$/.test(text) && /\d/.test(text) && /[A-Za-z]/.test(text));

type Part = PoolMcpText[number];
/** A piece of text, and the name to keep it under when it is to be a secret. */
type Piece = string | { readonly text: string; readonly name: string };

/** Everything in a URL after its host. Services put keys in the path as well as in parameters. */
const splitUrlRest = (text: string): ReadonlyArray<Piece> =>
  text.split(/([/?#&])/).flatMap((segment): ReadonlyArray<Piece> => {
    const [, name, value] = /^([^=]+)=(.+)$/s.exec(segment) ?? [];
    if (name !== undefined && value !== undefined && (KEY_LIKE.test(name) || looksRandom(value))) {
      return [`${name}=`, { text: value, name: `url ${name}` }];
    }
    return [looksRandom(segment) ? { text: segment, name: "url part" } : segment];
  });

const splitUrl = (url: string): ReadonlyArray<Piece> => {
  const [, scheme = "", signIn, host = "", rest = ""] =
    /^([a-z][a-z\d+.-]*:\/\/)?(?:([^/?#]*)@)?([^/?#]*)(.*)$/is.exec(url) ?? [];
  return [
    scheme,
    ...(signIn === undefined ? [] : [{ text: signIn, name: "url sign-in" }, "@"]),
    host,
    ...splitUrlRest(rest),
  ];
};

const splitArgument = (text: string, flag = ""): ReadonlyArray<Piece> => {
  if (/^-[^=:\s]*$/.test(flag) && KEY_LIKE.test(flag) && !text.startsWith("-")) {
    return [{ text, name: `argument ${flag}` }];
  }
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) return splitUrl(text);
  // `--api-key=…`, `API_KEY=…` as in `docker run -e`, and `Authorization: …` as in `--header`.
  const [, name, separator, value] = /^([\w.-]+)(=|:\s*)(\S.*)$/s.exec(text) ?? [];
  if (name !== undefined && separator !== undefined && value !== undefined) {
    return KEY_LIKE.test(name)
      ? [name + separator, { text: value, name: `argument ${name}` }]
      : [name + separator, ...splitArgument(value)];
  }
  const secret = HOLDS_KEY.test(text) || text.split(/[\s"',;]+/).some(looksRandom);
  return [secret ? { text, name: "argument" } : text];
};

/**
 * Cuts out of an edited server every value the user didn't mark safe, and names what it cut.
 * Splitting an already split server changes nothing.
 */
export const splitMcpSecrets = (
  server: PoolMcpServer,
): { readonly server: PoolMcpServer; readonly secrets: ReadonlyMap<string, string> } => {
  const safe = new Set(server.safe);
  const secrets = new Map<string, string>();
  const texts = server.transport.type === "stdio" ? server.transport.args : [server.transport.url];
  const taken = new Set(
    texts.flat().flatMap((part) => (typeof part === "string" ? [] : [part.secret])),
  );
  const keep = (piece: { readonly text: string; readonly name: string }) => {
    let unused = piece.name;
    for (let count = 2; taken.has(unused); count++) unused = `${piece.name} ${count}`;
    taken.add(unused);
    secrets.set(unused, piece.text);
    return { secret: unused };
  };
  const cut = (text: PoolMcpText, split: (text: string) => ReadonlyArray<Piece>): PoolMcpText => {
    const parts: Array<Part> = [];
    const add = (part: Part) => {
      const last = parts.at(-1);
      if (part === "") return;
      if (typeof part === "string" && typeof last === "string")
        parts[parts.length - 1] = last + part;
      else parts.push(part);
    };
    text.forEach((part, index) => {
      if (typeof part !== "string" || safe.has(part)) return add(part);
      // The label of a value that was cut out earlier, which holds nothing itself.
      const label =
        typeof text[index + 1] === "object" ? (/[\w.-]*(?:=|:\s*)$/.exec(part)?.[0] ?? "") : "";
      const rest = part.slice(0, part.length - label.length);
      for (const piece of [...(index > 0 ? splitUrlRest(rest) : split(rest)), label]) {
        if (typeof piece === "string") add(piece);
        else add(safe.has(piece.text) || piece.text === "" ? piece.text : keep(piece));
      }
    });
    return parts;
  };
  const variables = <Variable extends { readonly name: string }>(
    entries: ReadonlyArray<Variable & ({ readonly secret: true } | { readonly value: string })>,
  ) =>
    entries.map((entry) => {
      if ("secret" in entry || safe.has(entry.value)) return entry;
      if (entry.value !== "") secrets.set(entry.name, entry.value);
      return { name: entry.name, secret: true as const };
    });
  const { transport } = server;
  return {
    server: {
      ...server,
      transport:
        transport.type === "stdio"
          ? {
              ...transport,
              args: transport.args.map((argument, index) =>
                cut(argument, (text) => splitArgument(text, String(transport.args[index - 1]))),
              ),
              env: variables(transport.env),
            }
          : {
              ...transport,
              url: cut(transport.url, splitUrl),
              headers: variables(transport.headers),
            },
    },
    secrets,
  };
};

/** The names of the secrets a server needs. Null is its OAuth client secret. */
export const mcpSecretNames = (server: PoolMcpServer): ReadonlyArray<string | null> => {
  const { transport } = server;
  const texts = transport.type === "stdio" ? transport.args : [transport.url];
  const variables = transport.type === "stdio" ? transport.env : transport.headers;
  return [
    ...texts.flat().flatMap((part) => (typeof part === "string" ? [] : [part.secret])),
    ...variables.flatMap((variable) => ("secret" in variable ? [variable.name] : [])),
    ...(transport.type === "http" && transport.oauth?.clientSecret !== undefined ? [null] : []),
  ];
};

type McpServerEntry = Extract<PoolSetupEntry, { readonly kind: "mcp_server" }>;

/** The server as agents get it, or undefined while this machine lacks one of its secrets. */
export const resolveMcpTransport = (
  server: NonNullable<McpServerEntry["server"]>,
  secrets: ReadonlyMap<string | null, string>,
): McpServerTransport | undefined => {
  if (mcpSecretNames(server).some((name) => !secrets.has(name))) return undefined;
  const text = (parts: PoolMcpText) =>
    parts.map((part) => (typeof part === "string" ? part : secrets.get(part.secret)!)).join("");
  const variable = (
    entry: { readonly name: string } & ({ readonly secret: true } | { readonly value: string }),
  ): McpServerVariable =>
    "secret" in entry
      ? { name: entry.name, value: secrets.get(entry.name)!, sensitive: true }
      : { name: entry.name, value: entry.value, sensitive: false };
  const { transport } = server;
  if (transport.type === "stdio") {
    return { ...transport, args: transport.args.map(text), env: transport.env.map(variable) };
  }
  const { oauth, ...http } = transport;
  const resolved = {
    ...http,
    url: text(transport.url),
    headers: transport.headers.map(variable),
  };
  if (oauth === undefined) return resolved;
  const { clientSecret, ...client } = oauth;
  return {
    ...resolved,
    oauth:
      clientSecret === undefined
        ? client
        : { ...client, clientSecret: { value: secrets.get(null)!, sensitive: true } },
  };
};
