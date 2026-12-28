// oxlint-disable effecttsgo/node-builtin-import -- a loopback-only listener that streams each answer itself
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import type { PoolSessionEndedError } from "./PoolConnection.ts";
import { PROJECT_SERVER, type ProjectTool } from "./projectTools.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** A client gives up on an answer that stays silent for minutes, and some calls take that long. */
const KEEP_ALIVE = "15 seconds";

class PoolToolServerError extends Schema.TaggedError<PoolToolServerError>()("PoolToolServerError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The agent's local tool server could not start.";
  }
}

type JsonRpc = Readonly<Record<string, Schema.Json>>;
const isMessage = (value: unknown): value is JsonRpc =>
  Predicate.isObject(value) && !Array.isArray(value);
const toolCallId = (message: JsonRpc) => {
  const params = isMessage(message.params) ? message.params : undefined;
  const meta = params !== undefined && isMessage(params._meta) ? params._meta : undefined;
  if (meta === undefined) return undefined;
  for (const key of ["claudecode/toolUseId", "codex/callId", "codex/toolCallId"] as const) {
    const value = meta[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
};
const MessageJson = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownExit(MessageJson);
const encodeJson = Schema.encodeSync(MessageJson);

/** One HTTP answer that can stay open. */
interface Answer {
  readonly write: (message: unknown) => void;
  readonly end: (message: unknown) => void;
}

/**
 * The only thing on this machine that a pooled agent can reach besides its copy: the pool's own
 * tools, and a relay for the MCP servers that run on the project's machine. It listens on
 * loopback, and every request needs this session's secret.
 */
export const makePoolToolServer = Effect.fn("PoolToolServer.make")(function* (input: {
  readonly tools: ReadonlyArray<ProjectTool>;
  /** Hands one JSON-RPC message to a server on the project's machine. */
  readonly forward: (
    server: string,
    client: string,
    message: JsonRpc,
  ) => Effect.Effect<void, PoolSessionEndedError>;
  readonly close?: (server: string, client: string) => Effect.Effect<void, PoolSessionEndedError>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const secret = `Bearer ${Hex.encode(yield* random.randomBytes(32).pipe(Effect.orDie))}`;
  const runFork = yield* FiberSet.makeRuntime<never>();
  const tools = new Map(input.tools.map((tool) => [tool.name, tool]));
  const calls = new Map<string, Fiber.Fiber<void>>();
  /** By the ID a request got here: every client of an agent counts its own from zero. */
  const forwarded = new Map<
    string,
    {
      readonly answers: Map<
        unknown,
        { readonly id: Schema.Json; readonly answer: Answer; readonly client: string }
      >;
      /** A client's own ID for a request to the one it got here. */
      readonly ids: Map<string, number>;
      readonly notices: Map<string, Answer>;
    }
  >();
  let requests = 0;
  const callKey = (client: string, id: unknown) => `${client}/${encodeJson(id)}`;

  const expected = Buffer.from(secret);
  const isAllowed = (header: string | undefined) => {
    const given = Buffer.from(header ?? "");
    return given.length === expected.length && NodeCrypto.timingSafeEqual(given, expected);
  };

  const openStream = (response: NodeHttp.ServerResponse): Answer => {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    response.flushHeaders();
    const alive = runFork(
      Effect.sync(() => response.write(": waiting\n\n")).pipe(
        Effect.delay(KEEP_ALIVE),
        Effect.forever,
      ),
    );
    response.once("close", () => alive.interruptUnsafe());
    return {
      write: (message) => void response.write(`data: ${encodeJson(message)}\n\n`),
      end: (message) => void response.end(`data: ${encodeJson(message)}\n\n`),
    };
  };

  const callTool = (key: string, message: JsonRpc, answer: Answer) => {
    const params = isMessage(message.params) ? message.params : {};
    const tool = typeof params.name === "string" ? tools.get(params.name) : undefined;
    const reply = (text: string, isError: boolean) =>
      answer.end({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text }], ...(isError ? { isError } : {}) },
      });
    if (tool === undefined) {
      reply("There is no such tool.", true);
      return undefined;
    }
    const fiber = runFork(
      tool.call(params.arguments, toolCallId(message)).pipe(
        Effect.exit,
        Effect.flatMap((exit) =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) {
              reply(exit.value, false);
              return;
            }
            const failure = Exit.findErrorOption(exit);
            reply(
              failure._tag === "Some" ? failure.value.message : "The tool stopped unexpectedly.",
              true,
            );
          }),
        ),
      ),
    );
    calls.set(key, fiber);
    fiber.addObserver(() => calls.delete(key));
    return fiber;
  };

  const own = (client: string, message: JsonRpc, response: NodeHttp.ServerResponse) => {
    if (message.id === undefined || typeof message.method !== "string") {
      if (message.method === "notifications/cancelled" && isMessage(message.params)) {
        calls.get(callKey(client, message.params.requestId))?.interruptUnsafe();
      }
      return response.writeHead(202).end();
    }
    const answer = openStream(response);
    const result = (value: unknown) =>
      answer.end({ jsonrpc: "2.0", id: message.id, result: value });
    switch (message.method) {
      case "initialize":
        return result({
          protocolVersion:
            isMessage(message.params) && typeof message.params.protocolVersion === "string"
              ? message.params.protocolVersion
              : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: PROJECT_SERVER, version: "1" },
        });
      case "ping":
        return result({});
      case "tools/list":
        return result({
          tools: input.tools.map(({ name, description, inputSchema }) => ({
            name,
            description,
            inputSchema,
          })),
        });
      case "tools/call": {
        const fiber = callTool(callKey(client, message.id), message, answer);
        // The client went away without cancelling: nobody is left to read the answer.
        response.once("close", () => {
          if (!response.writableEnded) fiber?.interruptUnsafe();
        });
        return;
      }
      default:
        return answer.end({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
    }
  };

  const relay = (
    client: string,
    name: string,
    message: JsonRpc,
    response: NodeHttp.ServerResponse,
  ) => {
    const server = forwarded.get(name);
    if (server === undefined) return response.writeHead(404).end();
    let sent = message;
    if (message.id !== undefined && typeof message.method === "string") {
      const key = callKey(client, message.id);
      const id = (requests += 1);
      const answer = openStream(response);
      server.answers.set(id, { id: message.id, answer, client });
      server.ids.set(key, id);
      sent = { ...message, id };
      response.once("close", () => {
        server.answers.delete(id);
        if (server.ids.get(key) === id) server.ids.delete(key);
      });
    } else {
      response.writeHead(202).end();
      if (message.method === "notifications/cancelled" && isMessage(message.params)) {
        const requestId = server.ids.get(callKey(client, message.params.requestId));
        if (requestId === undefined) return;
        sent = { ...message, params: { ...message.params, requestId } };
      }
    }
    runFork(input.forward(name, client, sent).pipe(Effect.ignore));
  };

  /** The agent sends these, and what Node's own callbacks throw would stop the whole server. */
  const guarded = (response: NodeHttp.ServerResponse, handle: () => void) => {
    try {
      handle();
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(400).end();
    }
  };

  const receive = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const name = /^\/mcp\/([^/?]+)$/u.exec(request.url ?? "")?.[1];
    if (name === undefined || !isAllowed(request.headers.authorization)) {
      return void response.writeHead(name === undefined ? 404 : 401).end();
    }
    const server = decodeURIComponent(name);
    if (request.method === "GET" && forwarded.has(server)) {
      const route = forwarded.get(server)!;
      const session = request.headers["mcp-session-id"];
      const client = typeof session === "string" ? session : "";
      const notices = openStream(response);
      if (client !== "") route.notices.set(client, notices);
      return void response.once("close", () => {
        if (client !== "" && route.notices.get(client) === notices) route.notices.delete(client);
      });
    }
    if (request.method === "DELETE" && forwarded.has(server)) {
      const session = request.headers["mcp-session-id"];
      if (typeof session === "string") {
        const route = forwarded.get(server)!;
        route.notices.delete(session);
        if (input.close !== undefined) runFork(input.close(server, session).pipe(Effect.ignore));
      }
      return void response.writeHead(204).end();
    }
    if (request.method !== "POST") return void response.writeHead(405).end();
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () =>
      guarded(response, () => {
        const message = decodeJson(Buffer.concat(chunks).toString("utf8"));
        if (Exit.isFailure(message) || !isMessage(message.value)) {
          response.writeHead(400).end();
          return;
        }
        // An agent, and each of its subagents, can be a client of its own.
        const session = request.headers["mcp-session-id"];
        const client =
          typeof session === "string"
            ? session
            : message.value.method === "initialize"
              ? NodeCrypto.randomUUID()
              : "sessionless";
        if (message.value.method === "initialize") response.setHeader("mcp-session-id", client);
        if (server === PROJECT_SERVER) own(client, message.value, response);
        else relay(client, server, message.value, response);
      }),
    );
  };

  const listener = NodeHttp.createServer((request, response) => {
    // A connection that breaks, or an answer after the end of one.
    request.on("error", () => {});
    response.on("error", () => {});
    guarded(response, () => receive(request, response));
  });
  // A call may wait for a person or a long command, and the listener is only reachable from here.
  listener.requestTimeout = 0;

  const port = yield* Effect.acquireRelease(
    Effect.callback<number, PoolToolServerError>((resume) => {
      listener.once("error", (cause) => resume(Effect.fail(new PoolToolServerError({ cause }))));
      listener.listen(0, "127.0.0.1", () => {
        const address = listener.address();
        resume(
          typeof address === "object" && address !== null
            ? Effect.succeed(address.port)
            : Effect.die("a loopback listener has a port"),
        );
      });
    }),
    () =>
      Effect.callback<void>((resume) => {
        listener.close(() => resume(Effect.void));
        listener.closeAllConnections();
      }),
  );

  const describe = (name: string): ResolvedMcpServer => ({
    name,
    transport: {
      type: "http",
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(name)}`,
      headers: [{ name: "Authorization", value: secret, sensitive: true }],
    },
  });

  return {
    port,
    project: describe(PROJECT_SERVER),
    /** Adds the servers that run on the project's machine and returns where the agent finds them. */
    serve: (names: ReadonlyArray<string>) =>
      names
        .filter((name) => name !== PROJECT_SERVER)
        .map((name) => {
          if (!forwarded.has(name)) {
            forwarded.set(name, {
              answers: new Map(),
              ids: new Map(),
              notices: new Map(),
            });
          }
          return describe(name);
        }),
    /** What a server on the project's machine said. Never waits. */
    deliver: (name: string, message: JsonRpc, client?: string) => {
      const server = forwarded.get(name);
      if (server === undefined) return;
      if (typeof message.method !== "string") {
        const asked = server.answers.get(message.id);
        server.answers.delete(message.id);
        asked?.answer.end({ ...message, id: asked.id });
        return;
      }
      const open =
        (client === undefined ? undefined : server.notices.get(client)) ??
        [...server.answers.values()].find((asked) => asked.client === client)?.answer;
      open?.write(message);
    },
  };
});
