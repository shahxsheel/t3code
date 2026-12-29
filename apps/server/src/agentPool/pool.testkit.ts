import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { POOL_CONNECT_ROUTE, POOL_PROTOCOL_VERSION } from "@t3tools/contracts/agentPoolWire";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NodeNet from "node:net";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "../environment/DirectEndpoints.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as NodePtyAdapter from "../terminal/NodePtyAdapter.ts";
import * as AgentSandbox from "./AgentSandbox.ts";
import * as PoolConnection from "./PoolConnection.ts";
import * as PoolLogins from "./PoolLogins.ts";
import * as PoolMembership from "./PoolMembership.ts";
import * as PoolTasks from "./PoolTasks.ts";

/** The network in front of one machine: it can drop every connection at once, or go away. */
const makeNetwork = Effect.gen(function* () {
  const sockets = new Set<NodeNet.Socket>();
  const network = { target: 0, up: true, dials: 0, addresses: [] as ReadonlyArray<string> };
  const cut = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeNet.Server>((resume) => {
      const listening = NodeNet.createServer((client) => {
        network.dials += 1;
        if (!network.up) return client.destroy();
        const upstream = NodeNet.connect(network.target, "127.0.0.1");
        for (const [from, to] of [
          [client, upstream],
          [upstream, client],
        ] as const) {
          sockets.add(from);
          from.on("error", () => {});
          from.on("close", () => {
            sockets.delete(from);
            to.destroy();
          });
          from.pipe(to);
        }
      });
      listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
    }),
    (listening) =>
      Effect.callback<void>((resume) => {
        cut();
        listening.close(() => resume(Effect.void));
      }),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  const url = `http://127.0.0.1:${port}/`;
  network.addresses = [url];
  return { network, cut, url };
});

/**
 * A machine as the server runs it, on a temporary state folder and a loopback port, with only
 * what the pool needs. `stateFolder` starts it on a folder that an earlier machine left.
 */
export const startMachine = (
  name: string,
  options: {
    readonly policy?: ManagedPolicyDocument;
    readonly stateFolder?: string;
    readonly protocolVersion?: number;
  } = {},
) =>
  Effect.gen(function* () {
    const { network, cut, url } = yield* makeNetwork;
    const descriptor = descriptorOf(name, name);
    const ownEndpoints = () =>
      network.addresses.map((httpBaseUrl) => ({ kind: "lan" as const, httpBaseUrl }));
    const layerMachine = Layer.merge(PoolConnection.layer, PoolTasks.layer).pipe(
      Layer.provide(PoolLogins.layer),
      Layer.provide(AgentSandbox.layer),
      Layer.provideMerge(PoolMembership.layer),
      Layer.provideMerge(EnvironmentKeys.layer),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(ManagedPolicy.layerTest(options.policy)),
      Layer.provideMerge(
        ServerConfig.layerTest(
          process.cwd(),
          options.stateFolder ?? { prefix: `t3-pool-${name}-` },
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(descriptor.environmentId),
            getDescriptor: Effect.succeed(descriptor),
          }),
          Layer.succeed(DirectEndpoints.DirectEndpoints, {
            resolve: () => Effect.sync(ownEndpoints),
            resolveAvailable: () => Effect.sync(ownEndpoints),
            subscribeChanges: Effect.succeed(Stream.empty),
          }),
          // T3 Connect as it is on a machine that isn't linked.
          Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, {
            applyConfig: () => Effect.succeed({ status: "disabled" as const }),
            inspectConnector: Effect.succeed(null),
            readinessChanged: Stream.never,
            recoveryRequests: Stream.never,
            requestRecovery: () => Effect.void,
            restartConnector: () => Effect.succeed(false),
            tunnelConnected: Stream.never,
            tunnelWanted: Stream.succeed(false),
            withLinkStateLock: (effect) => effect,
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          FetchHttpClient.layer,
          NodePtyAdapter.layer.pipe(Layer.provide(NodeServices.layer)),
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.succeed(
            PoolConnection.ProtocolVersion,
            options.protocolVersion ?? POOL_PROTOCOL_VERSION,
          ),
        ),
      ),
    );
    const services = yield* layerMachine.pipe(Layer.fresh, Layer.build);
    // As in `server.ts`, requests don't see the services the routes were built with.
    const serving = yield* HttpRouter.serve(
      Layer.merge(PoolMembership.joinRoute, PoolConnection.connectRoute).pipe(
        Layer.provide(Layer.succeedContext(services)),
      ),
      { disableListenLog: true, disableLogger: true },
    ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
    const { address } = Context.get(serving, HttpServer.HttpServer);
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    network.target = address.port;
    return {
      id: descriptor.environmentId,
      stateFolder: Context.get(services, ServerConfig.ServerConfig).baseDir,
      /** How many of the shared setup's MCP secrets this machine holds. */
      savedSecrets: Context.get(services, FileSystem.FileSystem)
        .readDirectory(Context.get(services, ServerConfig.ServerConfig).secretsDir)
        .pipe(
          Effect.map((names) => names.filter((name) => name.startsWith("agent-pool-mcp-")).length),
        ),
      membership: Context.get(services, PoolMembership.PoolMembership),
      connection: Context.get(services, PoolConnection.PoolConnection),
      tasks: Context.get(services, PoolTasks.PoolTasks),
      settings: Context.get(services, ServerSettings.ServerSettingsService),
      services,
      network,
      url,
      /** Opens a socket the way a member does. The status is 101 when it is let in. */
      knock: (authorization: string) =>
        Effect.callback<number>((resume) => {
          const socket = new NodeWS.WebSocket(
            `${url.replace("http", "ws")}${POOL_CONNECT_ROUTE.slice(1)}`,
            {
              headers: { authorization },
            },
          );
          socket.on("open", () => {
            socket.close();
            resume(Effect.succeed(101));
          });
          socket.on("error", () => {});
          socket.on("unexpected-response", (request, response) => {
            request.destroy();
            resume(Effect.succeed(response.statusCode ?? 0));
          });
        }),
      /** Drops every connection to this machine, with whatever was in flight. */
      cut,
    };
  });

export type Machine = Effect.Success<ReturnType<typeof startMachine>>;

/** `second` joins the pool of `first`, which starts one when it is in none. */
export const joinPool = Effect.fn("joinPool")(function* (first: Machine, second: Machine) {
  if ((yield* first.membership.status).poolId === null) yield* first.membership.join(null);
  yield* second.membership.join(yield* first.membership.createInvite);
});
