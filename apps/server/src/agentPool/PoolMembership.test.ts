import { expect, it } from "@effect/vitest";
import type { PoolMcpServer, PoolSetupEdit } from "@t3tools/contracts/agentPool";
import { POOL_CONNECT_JWT_TYP } from "@t3tools/contracts/agentPoolWire";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerConfig } from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { joinPool, type Machine, startMachine } from "./pool.testkit.ts";

/** Whether the machine deletes what it keeps for a pool. */
const hasDeparted = Effect.fn("hasDeparted")(function* ({ membership }: Machine) {
  const departure = yield* membership.departures.pipe(
    Stream.runHead,
    Effect.timeoutOption("1 second"),
    Effect.forkScoped,
  );
  yield* TestClock.adjust("1 second");
  return Option.isSome(yield* Fiber.join(departure));
});

const mcpEdit = (server: PoolMcpServer): PoolSetupEdit => ({
  kind: "mcp_server",
  name: "tracker" as never,
  server,
});

it.effect("an invite lets one machine in once, and only a new one undoes its removal", () =>
  Effect.gen(function* () {
    const [a, b, c] = yield* Effect.all([startMachine("a"), startMachine("b"), startMachine("c")]);
    yield* a.membership.join(null);
    const invite = yield* a.membership.createInvite;
    yield* b.membership.join(invite);

    expect((yield* b.membership.status).members.map((member) => member.label)).toEqual(["a", "b"]);
    const refused = yield* Effect.flip(c.membership.join(invite));
    expect(refused).toMatchObject({ _tag: "PoolJoinError", reason: "code_rejected" });

    const old = Option.getOrThrow(yield* a.membership.state);
    const unused = yield* b.membership.createInvite;
    yield* a.membership.removeMember(b.id);
    const removal = Option.getOrThrow(yield* a.membership.state);
    yield* b.membership.mergeState({ sender: a.id, state: removal });
    expect((yield* b.membership.status).poolId).toBeNull();

    // An invite made for the pool that is gone opens no later one.
    yield* b.membership.join(null);
    expect(yield* Effect.flip(c.membership.join(unused))).toMatchObject({
      reason: "code_rejected",
    });
    yield* b.membership.leave;

    const labels = a.membership.status.pipe(
      Effect.map(({ members }) => members.map((member) => member.label)),
    );
    /** What a machine holds that hasn't heard of the removal, with its entry changed since. */
    const claim = (change: { readonly generation: number; readonly publicKey?: string }) => ({
      ...old,
      members: old.members.map((member) =>
        member.environmentId === b.id
          ? { ...member, ...change, version: { counter: 1_000_000, environmentId: b.id } }
          : member,
      ),
    });
    yield* a.membership.mergeState({ sender: c.id, state: claim({ generation: 0 }) });
    yield* a.membership.mergeState({ sender: b.id, state: claim({ generation: 1 }) });
    expect(yield* labels).toEqual(["a"]);

    // Only a new invite lets it back in, and then the old removal is no longer news.
    yield* b.membership.join(yield* a.membership.createInvite);
    yield* a.membership.mergeState({ sender: c.id, state: removal });
    expect(yield* labels).toEqual(["a", "b"]);
    yield* a.membership.mergeState({
      sender: c.id,
      state: claim({ generation: 1, publicKey: "another key" }),
    });
    const [, held] = Option.getOrThrow(yield* a.membership.state).members;
    expect(held).toMatchObject({ generation: 1, publicKey: old.members[1]?.publicKey });
  }),
);

it.effect("shares no MCP value unasked, and starts no shared program unasked", () =>
  Effect.gen(function* () {
    const [a, b] = yield* Effect.all([startMachine("a"), startMachine("b")]);
    yield* joinPool(a, b);
    const server: PoolMcpServer = {
      enabled: true,
      safe: ["debug", "eu"],
      transport: {
        type: "stdio",
        command: "npx",
        args: [
          ["-y"],
          ["mcp-tracker@2.0.0"],
          ["--region=eu"],
          ["--api-key"],
          ["hidden-1"],
          ["--token=hidden-2"],
          ["--header=Authorization: Bearer hidden-3"],
          ["https://me:hidden-4@tracker.test/hiddenpath5aaaaaaaaaa/sse?q=1&access_token=hidden-6"],
          ['{"password":"hidden-7"}'],
        ],
        env: [
          { name: "LOG_LEVEL", value: "debug" },
          { name: "TEAM", value: "hidden-8" },
        ],
      },
    };
    yield* a.membership.editSetup(mcpEdit(server));

    const shared = Option.getOrThrow(yield* a.membership.state);
    expect(JSON.stringify(shared)).not.toContain("hidden");
    expect(JSON.stringify(shared)).toContain("--region=eu");
    yield* b.membership.mergeState({ sender: a.id, state: shared });

    // The machine that made the edit can run the server; the other one asks for its own values.
    const [own] = yield* a.membership.mcpServers;
    const transport = own?.transport.type === "stdio" ? own.transport : undefined;
    expect(transport?.args).toEqual(
      server.transport.type === "stdio" ? server.transport.args.flat() : [],
    );
    expect(transport?.env.map((variable) => variable.value)).toEqual(["debug", "hidden-8"]);
    expect(yield* b.membership.mcpServers).toEqual([]);

    const { missingSecrets } = yield* b.membership.status;
    expect(missingSecrets).toHaveLength(8);
    yield* Effect.forEach(missingSecrets, (ref) =>
      b.membership.saveSecret(ref, Redacted.make("own")),
    );
    expect(yield* b.membership.mcpServers).toEqual([]);
    const [asked] = (yield* b.membership.status).unapprovedServers;
    if (asked === undefined) throw new Error("nothing to approve");
    expect(asked).toMatchObject({ server: "tracker", transport: { command: "npx" } });
    yield* b.membership.approveServer(asked);
    expect(yield* b.membership.mcpServers).toHaveLength(1);

    // Saving the shared form again, as a client does to switch it off, cuts nothing twice.
    const entry = shared.setup[0];
    if (entry?.kind !== "mcp_server" || entry.server === null) throw new Error("no server");
    yield* a.membership.editSetup(mcpEdit({ ...entry.server, enabled: false }));
    expect((yield* a.membership.setup)[0]).toMatchObject({
      server: { ...entry.server, enabled: false },
    });
    expect((yield* a.membership.status).missingSecrets).toEqual([]);

    // The same server with one harmless argument more is another program to the other machine.
    const changed: PoolMcpServer = {
      ...entry.server,
      transport: { ...entry.server.transport, args: [["-y"], ["mcp-tracker@2.0.1"]] } as never,
    };
    yield* a.membership.editSetup(mcpEdit(changed));
    expect(yield* a.membership.mcpServers).toHaveLength(1);
    const state = Option.getOrThrow(yield* a.membership.state);
    yield* b.membership.mergeState({ sender: a.id, state });
    expect(yield* b.membership.mcpServers).toEqual([]);
    expect(yield* Effect.flip(b.membership.approveServer(asked))).toMatchObject({
      _tag: "PoolServerChangedError",
    });
    // Switching it off and on says nothing about what it runs.
    yield* b.membership.editSetup(mcpEdit({ ...changed, enabled: false }));
    yield* b.membership.editSetup(mcpEdit(changed));
    expect((yield* b.membership.status).unapprovedServers).toHaveLength(1);

    expect(yield* b.savedSecrets).toBe(1);
    yield* b.membership.leave;
    expect(yield* b.savedSecrets).toBe(0);
  }),
);

it.effect("accepts a member's proof once, and nobody else's", () =>
  Effect.gen(function* () {
    const [a, b, outsider] = yield* Effect.all([
      startMachine("a"),
      startMachine("b"),
      startMachine("c"),
    ]);
    yield* joinPool(a, b);
    yield* outsider.membership.join(null);
    const { poolId } = Option.getOrThrow(yield* a.membership.state);
    const proof = { typ: POOL_CONNECT_JWT_TYP, audience: a.id, poolId } as const;
    const verify = (token: string) =>
      a.membership.verifyProof({ typ: POOL_CONNECT_JWT_TYP, token }).pipe(
        Effect.map(({ member, farewell }) => (farewell === undefined ? member.label : "farewell")),
        Effect.catchTags({ PoolProofError: (error) => Effect.succeed(error.reason) }),
      );

    const token = yield* b.membership.signProof({ ...proof, jti: "1" });
    expect(yield* verify(token)).toBe("b");
    expect(yield* verify(token)).toBe("replayed");

    // Another machine's key, first under its own name and then under a member's.
    const foreign = yield* outsider.membership.signProof({ ...proof, jti: "2" });
    expect(yield* verify(foreign)).toBe("not_a_member");
    const [header, , signature] = foreign.split(".");
    const claims = (yield* b.membership.signProof({ ...proof, jti: "3" })).split(".")[1];
    expect(yield* verify([header, claims, signature].join("."))).toBe("invalid");
    const elsewhere = yield* b.membership.signProof({ ...proof, audience: outsider.id, jti: "4" });
    expect(yield* verify(elsewhere)).toBe("invalid");

    // The two clocks needn't agree to the minute, in either direction.
    const signedAt = Duration.toMillis(Duration.hours(1));
    const after = (jti: string, minutes: number) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(signedAt);
        const made = yield* b.membership.signProof({ ...proof, jti });
        yield* TestClock.setTime(signedAt + Duration.toMillis(Duration.minutes(minutes)));
        return yield* verify(made);
      });
    expect(yield* after("slow", 4)).toBe("b");
    expect(yield* after("fast", -4)).toBe("b");
    expect(yield* after("stale", 10)).toBe("invalid");

    yield* a.membership.removeMember(b.id);
    const late = yield* b.membership.signProof({ ...proof, jti: "5" });
    expect(yield* verify(late)).toBe("farewell");
  }),
);

it.effect("a pool saved by an earlier version still opens with what it had heard", () =>
  Effect.gen(function* () {
    const a = yield* startMachine("a");
    const b = yield* startMachine("b");
    yield* joinPool(a, b);
    const { stateDir } = Context.get(a.services, ServerConfig);
    const fileSystem = Context.get(a.services, FileSystem.FileSystem);
    const file = `${stateDir}/agent-pool.json`;
    const stored = JSON.parse(yield* fileSystem.readFileString(file)) as Record<string, unknown>;
    yield* fileSystem.writeFileString(
      file,
      JSON.stringify({
        state: stored.state,
        left: null,
        approved: {},
        agents: {
          [b.id]: [
            {
              instanceId: "codex",
              driver: "codex",
              capabilities: CodexProviderCapabilities,
              provider: { status: "ready", version: "1.0.0", models: [] },
            },
          ],
        },
      }),
    );
    const restarted = yield* startMachine("a", { stateFolder: a.stateFolder });
    expect((yield* restarted.membership.status).members).toMatchObject([
      { label: "a" },
      { label: "b" },
    ]);
    const held = yield* restarted.membership.peerAgent({
      environmentId: b.id,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
    });
    expect(Option.isSome(held)).toBe(true);
  }),
);

it.effect("only leaving the pool counts as a departure, not a policy or an unreadable file", () =>
  Effect.gen(function* () {
    const a = yield* startMachine("a");
    const b = yield* startMachine("b");
    yield* joinPool(a, b);
    yield* b.membership.setSharedModels([
      { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
    ]);
    const { stateFolder } = b;
    const restarted = yield* startMachine("b", { stateFolder });
    expect((yield* restarted.membership.status).members).toMatchObject([
      { label: "a" },
      { label: "b", sharedModels: [{ model: "gpt" }] },
    ]);

    const policy = { version: 1, organization: "Acme", limits: { agentPool: false } } as never;
    const managed = yield* startMachine("b", { stateFolder, policy });
    expect((yield* managed.membership.status).poolId).toBeNull();
    expect(yield* Effect.flip(managed.membership.join(null))).toMatchObject({
      _tag: "ManagedPolicyRefusedError",
    });
    expect(yield* hasDeparted(managed)).toBe(false);

    // The server may have stopped before it cleaned up after leaving.
    yield* restarted.membership.leave;
    expect(yield* hasDeparted(yield* startMachine("b", { stateFolder }))).toBe(true);
    expect(yield* hasDeparted(yield* startMachine("b", { stateFolder, policy }))).toBe(true);

    // Alone in its pool: another member's news would have it save the file again.
    const lone = yield* startMachine("c");
    yield* lone.membership.join(null);
    const { stateDir } = Context.get(lone.services, ServerConfig);
    yield* Context.get(lone.services, FileSystem.FileSystem).writeFileString(
      `${stateDir}/agent-pool.json`,
      "{",
    );
    const unreadable = yield* startMachine("c", { stateFolder: lone.stateFolder });
    expect((yield* unreadable.membership.status).poolId).toBeNull();
    expect(yield* hasDeparted(unreadable)).toBe(false);
  }),
);
