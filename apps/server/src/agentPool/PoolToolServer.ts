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
    message: JsonRpc,
  ) => Effect.Effect<void, PoolSessionEndedError>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const secret = `Bearer ${Hex.encode(yield* random.randomBytes(32).pipe(Effect.orDie))}`;
  const runFork = yield* FiberSet.makeRuntime<never>();
  const tools = new Map(input.tools.map((tool) => [tool.name, tool]));
  const calls = new Map<unknown, Fiber.Fiber<void>>();
  const forwarded = new Map<
    string,
    { readonly answers: Map<unknown, Answer>; notices: Answer | undefined }
  >();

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

  const callTool = (message: JsonRpc, answer: Answer) => {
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
      tool.call(params.arguments).pipe(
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
    calls.set(message.id, fiber);
    fiber.addObserver(() => calls.delete(message.id));
    return fiber;
  };

  const own = (message: JsonRpc, response: NodeHttp.ServerResponse) => {
    if (message.id === undefined || typeof message.method !== "string") {
      if (message.method === "notifications/cancelled" && isMessage(message.params)) {
        calls.get(message.params.requestId)?.interruptUnsafe();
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
        const fiber = callTool(message, answer);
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

  const relay = (name: string, message: JsonRpc, response: NodeHttp.ServerResponse) => {
    const server = forwarded.get(name);
    if (server === undefined) return response.writeHead(404).end();
    if (message.id !== undefined && typeof message.method === "string") {
      const { id } = message;
      const answer = openStream(response);
      server.answers.set(id, answer);
      response.once("close", () => {
        if (server.answers.get(id) === answer) server.answers.delete(id);
      });
    } else response.writeHead(202).end();
    runFork(input.forward(name, message).pipe(Effect.ignore));
  };

  const listener = NodeHttp.createServer((request, response) => {
    const name = /^\/mcp\/([^/?]+)$/u.exec(request.url ?? "")?.[1];
    if (name === undefined || !isAllowed(request.headers.authorization)) {
      return void response.writeHead(name === undefined ? 404 : 401).end();
    }
    const server = decodeURIComponent(name);
    if (request.method === "GET" && forwarded.has(server)) {
      const route = forwarded.get(server)!;
      const notices = openStream(response);
      route.notices = notices;
      return void response.once("close", () => {
        if (route.notices === notices) route.notices = undefined;
      });
    }
    if (request.method !== "POST") return void response.writeHead(405).end();
    const chunks: Array<Buffer> = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", () => {
      const message = decodeJson(Buffer.concat(chunks).toString("utf8"));
      if (Exit.isFailure(message) || !isMessage(message.value)) {
        response.writeHead(400).end();
      } else if (server === PROJECT_SERVER) own(message.value, response);
      else relay(server, message.value, response);
    });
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
          if (!forwarded.has(name)) forwarded.set(name, { answers: new Map(), notices: undefined });
          return describe(name);
        }),
    /** What a server on the project's machine said. Never waits. */
    deliver: (name: string, message: JsonRpc) => {
      const server = forwarded.get(name);
      if (server === undefined) return;
      if (typeof message.method !== "string") {
        server.answers.get(message.id)?.end(message);
        return;
      }
      const open = server.notices ?? [...server.answers.values()].at(-1);
      open?.write(message);
    },
  };
});
