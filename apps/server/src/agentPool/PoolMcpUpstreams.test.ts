// oxlint-disable effecttsgo/node-builtin-import -- the upstream MCP server is a plain node:http fixture
import * as NodeHttp from "node:http";

import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import { makePoolMcpUpstreams } from "./PoolMcpUpstreams.ts";

it.live("gives each MCP client its own upstream session", () =>
  Effect.gen(function* () {
    const seen: Array<{ client: string; session: string | undefined }> = [];
    let issued = 0;
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const listener = NodeHttp.createServer((request, response) => {
          if (request.method === "DELETE") {
            response.writeHead(204).end();
            return;
          }
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              id?: number;
              method?: string;
              params?: { client?: string };
            };
            const incoming = request.headers["mcp-session-id"];
            const session = typeof incoming === "string" ? incoming : `session-${(issued += 1)}`;
            seen.push({
              client: body.params?.client ?? body.method ?? "",
              session: typeof incoming === "string" ? incoming : undefined,
            });
            response.writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": session,
            });
            response.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { protocolVersion: "2025-06-18" },
              }),
            );
          });
        });
        listener.listen(0, "127.0.0.1", () => resume(Effect.succeed(listener)));
      }),
      (listener) =>
        Effect.callback<void>((resume) => {
          listener.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    if (typeof address !== "object" || address === null) return yield* Effect.die("no port");
    const replies = yield* Queue.unbounded<unknown>();
    const upstreams = yield* makePoolMcpUpstreams({
      servers: [
        {
          name: "notes",
          transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: [] },
        },
      ],
      reply: (_, __, message) => Queue.offer(replies, message),
    });
    upstreams.send("notes", "agent", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { client: "agent" },
    });
    yield* Queue.take(replies);
    upstreams.send("notes", "subagent", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { client: "subagent" },
    });
    yield* Queue.take(replies);
    upstreams.send("notes", "agent", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { client: "agent" },
    });
    yield* Queue.take(replies);
    upstreams.send("notes", "subagent", {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { client: "subagent" },
    });
    yield* Queue.take(replies);
    expect(seen).toEqual([
      { client: "agent", session: undefined },
      { client: "subagent", session: undefined },
      { client: "agent", session: "session-1" },
      { client: "subagent", session: "session-2" },
    ]);
    upstreams.close("notes", "agent");
    upstreams.send("notes", "agent", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: { client: "agent" },
    });
    yield* Queue.take(replies);
    expect(seen.at(-1)).toEqual({ client: "agent", session: undefined });
  }).pipe(Effect.scoped),
);

it.live("starts a new session when the server forgot the old one", () =>
  Effect.gen(function* () {
    let known: string | undefined;
    let issued = 0;
    const server = yield* Effect.acquireRelease(
      Effect.callback<NodeHttp.Server>((resume) => {
        const listener = NodeHttp.createServer((request, response) => {
          const chunks: Array<Buffer> = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              id?: number;
              method?: string;
            };
            if (body.method === "initialize") known = `session-${(issued += 1)}`;
            else if (request.headers["mcp-session-id"] !== known) {
              response.writeHead(404).end();
              return;
            }
            if (body.id === undefined) {
              response.writeHead(202).end();
              return;
            }
            response.writeHead(200, {
              "content-type": "application/json",
              "mcp-session-id": known!,
            });
            response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }));
          });
        });
        listener.listen(0, "127.0.0.1", () => resume(Effect.succeed(listener)));
      }),
      (listener) =>
        Effect.callback<void>((resume) => {
          listener.close(() => resume(Effect.void));
        }),
    );
    const address = server.address();
    if (typeof address !== "object" || address === null) return yield* Effect.die("no port");
    const replies = yield* Queue.unbounded<unknown>();
    const upstreams = yield* makePoolMcpUpstreams({
      servers: [
        {
          name: "notes",
          transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: [] },
        },
      ],
      reply: (_, __, message) => Queue.offer(replies, message),
    });
    upstreams.send("notes", "agent", { jsonrpc: "2.0", id: 1, method: "initialize" });
    yield* Queue.take(replies);
    // The server restarts.
    known = undefined;

    upstreams.send("notes", "agent", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    upstreams.send("notes", "agent", { jsonrpc: "2.0", id: 3, method: "tools/list" });
    const answers = [yield* Queue.take(replies), yield* Queue.take(replies)];

    expect(answers).toEqual(
      expect.arrayContaining([
        { jsonrpc: "2.0", id: 2, result: {} },
        { jsonrpc: "2.0", id: 3, result: {} },
      ]),
    );
    expect(issued).toBe(2);
  }).pipe(Effect.scoped),
);
