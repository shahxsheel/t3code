import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Sse from "effect/encoding/Sse";
import * as FiberSet from "effect/FiberSet";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

const SESSION_HEADER = "mcp-session-id";
const decodeMessages = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

interface Upstream {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  sessionId: string | undefined;
  protocolVersion: string | undefined;
}

const requestId = (message: Schema.Json) =>
  Predicate.isObject(message) && "id" in message && typeof message.method === "string"
    ? (message.id as Schema.Json)
    : undefined;

/**
 * The project's machine's end of a pooled agent's MCP servers. Each message is one HTTP request,
 * so a slow tool never holds back another message, and the servers' secrets stay here.
 */
export const makePoolMcpUpstreams = Effect.fn("PoolMcpUpstreams.make")(function* (input: {
  readonly servers: ReadonlyArray<ResolvedMcpServer>;
  readonly reply: (server: string, message: Schema.Json) => Effect.Effect<void>;
}) {
  // Fetch gives up on a tool that stays silent for five minutes.
  const http = Context.get(yield* Layer.build(NodeHttpClient.layerNodeHttp), HttpClient.HttpClient);
  const runFork = yield* FiberSet.makeRuntime<never>();
  const upstreams = new Map(
    input.servers.flatMap(({ name, transport }): ReadonlyArray<[string, Upstream]> =>
      transport.type === "http"
        ? [
            [
              name,
              {
                url: transport.url,
                headers: Object.fromEntries(
                  transport.headers.map((header) => [header.name, header.value]),
                ),
                sessionId: undefined,
                protocolVersion: undefined,
              },
            ],
          ]
        : [],
    ),
  );

  const post = Effect.fnUntraced(
    function* (name: string, upstream: Upstream, message: Schema.Json) {
      const id = requestId(message);
      let answered = id === undefined;
      const response = yield* HttpClientRequest.post(upstream.url).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json, text/event-stream",
          ...upstream.headers,
          ...(upstream.sessionId === undefined ? {} : { [SESSION_HEADER]: upstream.sessionId }),
          ...(upstream.protocolVersion === undefined
            ? {}
            : { "mcp-protocol-version": upstream.protocolVersion }),
        }),
        HttpClientRequest.bodyJson(message),
        Effect.flatMap(http.execute),
      );
      upstream.sessionId = response.headers[SESSION_HEADER] ?? upstream.sessionId;
      const deliver = Effect.fnUntraced(function* (text: string) {
        const decoded = yield* decodeMessages(text);
        for (const heard of Array.isArray(decoded) ? decoded : [decoded]) {
          if (Predicate.isObject(heard) && heard.id === id && !("method" in heard)) {
            answered = true;
            const result = heard.result as Schema.Json | undefined;
            if (Predicate.isObject(result) && typeof result.protocolVersion === "string") {
              upstream.protocolVersion ??= result.protocolVersion;
            }
          }
          yield* input.reply(name, heard);
        }
      });
      const isStream = response.headers["content-type"]?.startsWith("text/event-stream") === true;
      if (isStream) {
        yield* response.stream.pipe(
          Stream.decodeText,
          Stream.pipeThroughChannel(Sse.decode()),
          Stream.filter(({ data }) => data.trim() !== ""),
          Stream.runForEach(({ data }) => deliver(data)),
        );
      } else {
        const text = yield* response.text;
        // A refusal can be JSON-RPC too, which says more than its status.
        if (text.trim() !== "") yield* deliver(text).pipe(Effect.ignore);
      }
      if (!answered) return yield* Effect.fail(`HTTP ${response.status}`);
    },
    Effect.scoped,
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );

  const fail = (name: string, message: Schema.Json, detail: string) => {
    const id = requestId(message);
    return id === undefined
      ? Effect.void
      : input.reply(name, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: `The MCP server ${name} did not answer. ${detail}` },
        });
  };

  return {
    names: [...upstreams.keys()],
    /** Returns at once; answers go to `reply`. */
    send: (name: string, message: Schema.Json) => {
      const upstream = upstreams.get(name);
      runFork(
        upstream === undefined
          ? fail(name, message, "It is not available in this project.")
          : post(name, upstream, message).pipe(
              Effect.catch((error) =>
                fail(name, message, typeof error === "string" ? `(${error})` : ""),
              ),
            ),
      );
    },
  };
});
