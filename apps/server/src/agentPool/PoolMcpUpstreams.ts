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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

const SESSION_HEADER = "mcp-session-id";
const MAX_CLIENTS = 32;
const decodeMessages = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));

interface ClientState {
  sessionId: string | undefined;
  protocolVersion: string | undefined;
  used: number;
  /** The client's own `initialize`, to start over with when the server forgets the session. */
  hello?: Schema.Json;
  readonly renewing: Semaphore.Semaphore;
}

interface Upstream {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly clients: Map<string, ClientState>;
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
  readonly reply: (server: string, client: string, message: Schema.Json) => Effect.Effect<void>;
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
                clients: new Map(),
              },
            ],
          ]
        : [],
    ),
  );

  const drop = (upstream: Upstream, client: string) => {
    upstream.clients.delete(client);
  };

  let used = 0;
  const stateOf = (upstream: Upstream, client: string) => {
    const held = upstream.clients.get(client);
    if (held !== undefined) {
      held.used = ++used;
      return held;
    }
    if (upstream.clients.size >= MAX_CLIENTS) {
      let oldest: string | undefined;
      let oldestUsed = Infinity;
      for (const [id, state] of upstream.clients) {
        if (state.used < oldestUsed) {
          oldest = id;
          oldestUsed = state.used;
        }
      }
      if (oldest !== undefined) drop(upstream, oldest);
    }
    const created: ClientState = {
      sessionId: undefined,
      protocolVersion: undefined,
      used: ++used,
      renewing: Semaphore.makeUnsafe(1),
    };
    upstream.clients.set(client, created);
    return created;
  };

  const post = Effect.fnUntraced(
    function* (name: string, client: string, upstream: Upstream, message: Schema.Json) {
      const state = stateOf(upstream, client);
      const id = requestId(message);
      let answered = id === undefined;
      const exchange = (body: Schema.Json, session: string | undefined) =>
        HttpClientRequest.post(upstream.url).pipe(
          HttpClientRequest.setHeaders({
            accept: "application/json, text/event-stream",
            ...upstream.headers,
            ...(session === undefined ? {} : { [SESSION_HEADER]: session }),
            ...(state.protocolVersion === undefined
              ? {}
              : { "mcp-protocol-version": state.protocolVersion }),
          }),
          HttpClientRequest.bodyJson(body),
          Effect.flatMap(http.execute),
        );
      if (Predicate.isObject(message) && message.method === "initialize") {
        state.hello = message;
        state.sessionId = undefined;
      }
      const sent = state.sessionId;
      let response = yield* exchange(message, sent);
      // The server forgot the session, as after a restart. The agent can't see that from here, so
      // start the next one for it.
      const { hello } = state;
      if (response.status === 404 && sent !== undefined && hello !== undefined) {
        yield* Effect.gen(function* () {
          if (state.sessionId !== sent) return;
          const started = yield* exchange(hello, undefined);
          yield* started.text;
          const session = started.headers[SESSION_HEADER];
          const ready = { jsonrpc: "2.0", method: "notifications/initialized" };
          yield* (yield* exchange(ready, session)).text;
          state.sessionId = session;
        }).pipe(state.renewing.withPermits(1));
        response = yield* exchange(message, state.sessionId);
      }
      state.sessionId = response.headers[SESSION_HEADER] ?? state.sessionId;
      const deliver = Effect.fnUntraced(function* (text: string) {
        const decoded = yield* decodeMessages(text);
        for (const heard of Array.isArray(decoded) ? decoded : [decoded]) {
          if (Predicate.isObject(heard) && heard.id === id && !("method" in heard)) {
            answered = true;
            const result = heard.result as Schema.Json | undefined;
            if (Predicate.isObject(result) && typeof result.protocolVersion === "string") {
              state.protocolVersion ??= result.protocolVersion;
            }
          }
          yield* input.reply(name, client, heard);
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

  const fail = (name: string, client: string, message: Schema.Json, detail: string) => {
    const id = requestId(message);
    return id === undefined
      ? Effect.void
      : input.reply(name, client, {
          jsonrpc: "2.0",
          id,
          error: { code: -32000, message: `The MCP server ${name} did not answer. ${detail}` },
        });
  };

  return {
    names: [...upstreams.keys()],
    /** Returns at once; answers go to `reply`. */
    send: (name: string, client: string, message: Schema.Json) => {
      const upstream = upstreams.get(name);
      runFork(
        upstream === undefined
          ? fail(name, client, message, "It is not available in this project.")
          : post(name, client, upstream, message).pipe(
              Effect.catch((error) =>
                fail(name, client, message, typeof error === "string" ? `(${error})` : ""),
              ),
            ),
      );
    },
    close: (name: string, client: string) => {
      const upstream = upstreams.get(name);
      if (upstream !== undefined) drop(upstream, client);
    },
  };
});
