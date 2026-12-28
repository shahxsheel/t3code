import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Queue from "effect/Queue";

import { makePoolToolServer } from "./PoolToolServer.ts";

const start = Effect.fnUntraced(function* () {
  const relayed = yield* Queue.unbounded<Readonly<Record<string, Schema.Json>>>();
  const server = yield* makePoolToolServer({
    tools: [],
    forward: (_, __, message) => Queue.offer(relayed, message),
  });
  const { transport } = server.serve(["shared"])[0]!;
  if (transport.type !== "http") return yield* Effect.die("the relay speaks HTTP");
  const { url } = transport;
  const headers = { authorization: transport.headers[0]!.value, "content-type": "text/plain" };
  const post = (to: string, body: unknown, session?: string) =>
    HttpClient.execute(
      HttpClientRequest.post(to).pipe(
        HttpClientRequest.setHeaders({
          ...headers,
          ...(session === undefined ? {} : { "mcp-session-id": session }),
        }),
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    );
  return { server, relayed, url, post };
});

it.layer(Layer.merge(NodeCrypto.layerSecureRandom, FetchHttpClient.layer))(
  "PoolToolServer",
  (it) => {
    it.effect("refuses a path it can't decode instead of throwing in the server's process", () =>
      Effect.gen(function* () {
        const { url, post } = yield* start();
        const refused = yield* post(url.replace(/shared$/u, "%zz"), {});
        expect(refused.status).toBe(400);
      }),
    );

    it.effect("gives each client the answer to its own request when two use the same ID", () =>
      Effect.gen(function* () {
        const { server, relayed, url, post } = yield* start();
        const ask = (client: string) =>
          post(
            url,
            { jsonrpc: "2.0", id: 1, method: "tools/call", params: { client } },
            client,
          ).pipe(
            Effect.flatMap((response) => response.text),
            Effect.forkScoped,
          );
        const agent = yield* ask("agent");
        const subagent = yield* ask("subagent");
        for (const message of yield* Queue.takeN(relayed, 2)) {
          server.deliver("shared", { jsonrpc: "2.0", id: message.id!, result: message.params! });
        }
        expect(yield* Fiber.join(agent)).toContain('"id":1,"result":{"client":"agent"}');
        expect(yield* Fiber.join(subagent)).toContain('"id":1,"result":{"client":"subagent"}');
      }),
    );
  },
);
