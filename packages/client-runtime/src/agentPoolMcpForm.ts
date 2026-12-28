import type { PoolMcpServer, PoolMcpText } from "@t3tools/contracts/agentPool";

import { newArgumentRow } from "./argumentRows.ts";
import {
  draftOf,
  draftProblem,
  newVariableDraft,
  type McpServerDraft,
  type McpServerDraftProblem,
} from "./mcpServerForm.ts";

/** How a form shows a part of an argument or URL that each machine keeps to itself. */
const placeholder = (name: string) => `<secret: ${name}>`;

export const poolMcpTextLabel = (text: PoolMcpText) =>
  text.map((part) => (typeof part === "string" ? part : placeholder(part.secret))).join("");

const secretNames = (server: PoolMcpServer | null) => {
  if (server === null) return [];
  const { transport } = server;
  const texts = transport.type === "stdio" ? transport.args : [transport.url];
  return texts.flat().flatMap((part) => (typeof part === "string" ? [] : [part.secret]));
};

/** Turns the form's text back into parts, keeping the placeholders of the secrets it had. */
function parseText(text: string, names: ReadonlyArray<string>): PoolMcpText {
  let parts: PoolMcpText = [text];
  for (const name of names) {
    parts = parts.flatMap((part): PoolMcpText => {
      if (typeof part !== "string") return [part];
      return part
        .split(placeholder(name))
        .flatMap((piece, index): PoolMcpText => [
          ...(index === 0 ? [] : [{ secret: name }]),
          ...(piece === "" ? [] : [piece]),
        ]);
    });
  }
  return parts;
}

/** The plain strings of a server's arguments or URL, which can be marked safe to share. */
const plainParts = (texts: ReadonlyArray<PoolMcpText>) =>
  texts.flat().filter((part) => typeof part === "string");

const textsOf = (server: PoolMcpServer) =>
  server.transport.type === "stdio" ? server.transport.args : [server.transport.url];

export const poolMcpSharesArguments = (server: PoolMcpServer) => {
  const plain = plainParts(textsOf(server));
  return plain.length > 0 && plain.every((part) => server.safe.includes(part));
};

/** The pool's own tools server, which hides a shared server of the same name from agents. */
const PROJECT_SERVER_NAME = "t3-project";

/**
 * `draftProblem`, and what only matters for a shared server: the command is sent to every machine
 * as written, so a command line pasted into it would take its keys along.
 */
export function poolMcpProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const problem = draftProblem(draft, new Set([...taken, PROJECT_SERVER_NAME]));
  if (problem !== undefined || draft.kind !== "stdio") return problem;
  const command = draft.command.trim();
  // A path can hold spaces; a program looked up by name can't usefully.
  return /\s-/.test(command) || (/\s/.test(command) && !/^[/~.$]/.test(command))
    ? { field: "command", reason: "arguments" }
    : undefined;
}

/** The shared server form's starting draft: the same one as for a machine's own servers. */
export function poolMcpDraft(name: string, server: PoolMcpServer | null): McpServerDraft {
  if (server === null) return draftOf(name);
  const { transport } = server;
  const variables = (transport.type === "stdio" ? transport.env : transport.headers).map(
    (variable) => ({
      ...newVariableDraft(),
      name: variable.name,
      ...("secret" in variable
        ? { savedAs: variable.name }
        : { value: variable.value, sensitive: false }),
    }),
  );
  const oauth = transport.type === "http" ? transport.oauth : undefined;
  const empty = draftOf(name);
  return {
    ...empty,
    kind: transport.type,
    command: transport.type === "stdio" ? transport.command : "",
    args:
      transport.type === "stdio"
        ? transport.args.map((argument) => newArgumentRow(poolMcpTextLabel(argument)))
        : [],
    url: transport.type === "http" ? poolMcpTextLabel(transport.url) : "",
    variables,
    oauth: {
      ...empty.oauth,
      manual: oauth !== undefined,
      clientId: oauth?.clientId ?? "",
      issuer: oauth?.issuer ?? "",
      tokenEndpoint: oauth?.tokenEndpoint ?? "",
      secretSaved: oauth?.clientSecret !== undefined,
    },
  };
}

/**
 * The server to save. The machine that saves it keeps every value that isn't in `safe`, so a
 * value is only shared when the user says so. A client secret is saved on its own, afterwards.
 */
export function poolMcpServer(
  draft: McpServerDraft,
  options: {
    readonly saved: PoolMcpServer | null;
    readonly shareArguments: boolean;
  },
): { readonly server: PoolMcpServer; readonly clientSecret: string | null } {
  const names = secretNames(options.saved);
  // A blank row isn't an argument, but a saved server can have an empty one.
  const keptEmpty =
    options.saved?.transport.type === "stdio" &&
    options.saved.transport.args.some((argument) => argument.length === 0);
  const rows = draft.args.filter((row) => keptEmpty || row.value.trim() !== "");
  const variables = draft.variables.map((variable) => {
    const name = variable.name.trim();
    return variable.savedAs !== undefined && variable.value === ""
      ? { name, secret: true as const }
      : { name, value: variable.value };
  });
  const { oauth } = draft;
  const clientId = oauth.clientId.trim();
  const clientSecret = oauth.clientSecret.length > 0 ? oauth.clientSecret : null;
  const transport: PoolMcpServer["transport"] =
    draft.kind === "stdio"
      ? {
          type: "stdio",
          command: draft.command.trim(),
          args: rows.map((row) => parseText(row.value, names)),
          env: variables,
        }
      : {
          type: "http",
          url: parseText(draft.url.trim(), names),
          headers: variables,
          ...(oauth.manual && clientId.length > 0
            ? {
                oauth: {
                  clientId,
                  ...(oauth.issuer.trim() === "" ? {} : { issuer: oauth.issuer.trim() }),
                  ...(oauth.tokenEndpoint.trim() === ""
                    ? {}
                    : { tokenEndpoint: oauth.tokenEndpoint.trim() }),
                  ...(clientSecret !== null || oauth.secretSaved
                    ? { clientSecret: { secret: true as const } }
                    : {}),
                },
              }
            : {}),
        };
  const server: PoolMcpServer = { enabled: options.saved?.enabled ?? true, safe: [], transport };
  const plain = plainParts(textsOf(server));
  // Switching sharing off takes back what it shared.
  const kept = new Set(
    options.saved !== null && poolMcpSharesArguments(options.saved) ? [] : options.saved?.safe,
  );
  // `safe` lists values, not places: one that is also a secret somewhere must not be in it.
  const withheld = new Set(
    draft.variables.flatMap((variable) =>
      variable.sensitive && variable.value !== "" ? [variable.value] : [],
    ),
  );
  return {
    server: {
      ...server,
      safe: [
        ...new Set([
          ...draft.variables.flatMap((variable) =>
            variable.sensitive || variable.savedAs !== undefined ? [] : [variable.value],
          ),
          ...(options.shareArguments ? plain : plain.filter((part) => kept.has(part))),
        ]),
      ].filter((value) => !withheld.has(value)),
    },
    clientSecret: draft.kind === "http" && oauth.manual ? clientSecret : null,
  };
}
