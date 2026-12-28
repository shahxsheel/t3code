import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  type ProviderAuthCancelInput,
  type ProviderAuthCompleteInput,
  type ProviderAuthRespondInput,
  type ProviderAuthStartInput,
  type ProviderAuthState,
  ProviderSetupError,
} from "@t3tools/contracts/providerSetup";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettings from "../serverSettings.ts";
import { AgentSandbox, claudeTokenSecret } from "./AgentSandbox.ts";
import {
  type PoolAgent,
  type PoolAgentInstance,
  poolAgentFor,
  type PoolSignInEnv,
} from "./PoolAgents.ts";
import * as PoolMembership from "./PoolMembership.ts";

export interface ResolvedPoolInstance {
  readonly agent: PoolAgent;
  readonly driver: ProviderDriverKind;
  readonly instance: PoolAgentInstance;
}

/** More than sessions can ever run at once, so holding all of them means that none does. */
const ALL_SESSIONS = 1_000_000;

/**
 * The pool's own sign-in for each agent this machine shares, apart from the user's: a folder per
 * provider instance, which the agent can write to, with its login and saved sessions. An agent
 * that could reach the user's own folder could leave something there that their sessions run.
 */
export class PoolLogins extends Context.Service<
  PoolLogins,
  {
    /** None for an instance that is off, gone, or of a kind the pool can't run. */
    readonly resolve: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<Option.Option<ResolvedPoolInstance>>;
    /** The program of an instance with links resolved, so the sandbox can allow exactly it. */
    readonly executable: (resolved: ResolvedPoolInstance) => Effect.Effect<Option.Option<string>>;
    /**
     * Holds the sign-in until the scope closes; `onSignedOut` runs when a sign-out or a new
     * sign-in ends it earlier. The sandbox tells whether there is one.
     */
    readonly use: (
      resolved: ResolvedPoolInstance,
      onSignedOut: Effect.Effect<void>,
    ) => Effect.Effect<void, ProviderSetupError, Scope.Scope>;
    /** The provider refused the sign-in, so it counts as signed out until a new one. */
    readonly reportExpired: (instanceId: ProviderInstanceId) => Effect.Effect<void>;
    readonly isExpired: (instanceId: ProviderInstanceId) => Effect.Effect<boolean>;
    readonly changes: Stream.Stream<void>;
    readonly discoverModels: (
      resolved: ResolvedPoolInstance,
      program: string,
    ) => Effect.Effect<ReadonlyArray<ServerProviderModel>>;

    readonly start: (
      input: ProviderAuthStartInput,
      owner: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly respond: (
      input: ProviderAuthRespondInput,
      owner: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly complete: (
      input: ProviderAuthCompleteInput,
      owner: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderAuthCancelInput,
      owner: string,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly logout: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderAuthState, ProviderSetupError>;
    readonly subscribe: (
      instanceId: ProviderInstanceId,
      owner: string,
    ) => Stream.Stream<ProviderAuthState, ProviderSetupError>;
  }
>()("t3/agentPool/PoolLogins") {}

const make = Effect.gen(function* () {
  const membership = yield* PoolMembership.PoolMembership;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sandbox = yield* AgentSandbox;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const environment = yield* HostProcess.Environment;
  const context = yield* Effect.context<PoolSignInEnv>();
  const scope = yield* Effect.scope;
  const root = path.join(stateDir, "agent-pool", "agents");
  const revision = yield* SubscriptionRef.make(0);
  const changed = SubscriptionRef.update(revision, (current) => current + 1);
  const expired = new Set<ProviderInstanceId>();
  const sessions = yield* Semaphore.make(ALL_SESSIONS);
  const opening = yield* Semaphore.make(1);
  const controllers = new Map<ProviderInstanceId, ProviderAuthController>();

  const failure = (instanceId: ProviderInstanceId, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId,
      operation: "agent-pool",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const resolve = Effect.fn("PoolLogins.resolve")(function* (instanceId: ProviderInstanceId) {
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) return Option.none();
    const config = deriveProviderInstanceConfigMap(current.value)[instanceId];
    const agent = config === undefined ? undefined : poolAgentFor(config.driver);
    if (config === undefined || agent === undefined || !resolveProviderInstanceEnabled(config)) {
      return Option.none();
    }
    return Option.some<ResolvedPoolInstance>({
      agent,
      driver: config.driver,
      instance: {
        instanceId,
        config: config.config,
        environment: Object.fromEntries(
          (config.environment ?? []).flatMap(({ name, value, sensitive }) =>
            typeof value === "string" && !sensitive ? [[name, value]] : [],
          ),
        ),
      },
    });
  });

  const executable = Effect.fn("PoolLogins.executable")(function* ({
    agent,
    instance,
  }: ResolvedPoolInstance) {
    const command = expandHomePath(agent.command(instance.config), home);
    const env = yield* withVendorCliInstallPath({ ...environment, ...instance.environment });
    const found = yield* resolveCommandPath(command, { env });
    return found === null ? Option.none() : yield* fileSystem.realPath(found).pipe(Effect.option);
  }, Effect.provideContext(context));

  const controller = Effect.fn("PoolLogins.controller")(function* (instanceId: ProviderInstanceId) {
    const existing = controllers.get(instanceId);
    if (existing !== undefined) return existing;
    if (Option.isNone(yield* membership.state)) {
      return yield* failure(instanceId, "This machine has not joined an agent pool.");
    }
    const resolved = yield* resolve(instanceId);
    if (Option.isNone(resolved)) {
      return yield* failure(instanceId, "This agent can't be shared yet.");
    }
    const { agent, instance } = resolved.value;
    const onChanged = Effect.suspend(() => {
      expired.delete(instanceId);
      return changed;
    });
    const program = resolve(instanceId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeed(Option.none<string>()),
          onSome: executable,
        }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failure(instanceId, `${agent.name} is not installed.`)),
          onSome: Effect.succeed,
        }),
      ),
    );
    const created = yield* agent
      .signIn({
        instance,
        executable: program,
        login: Effect.gen(function* () {
          const found = yield* program;
          const confined = yield* sandbox
            .login({ driver: resolved.value.driver, instanceId, program: found })
            .pipe(Effect.mapError((cause) => failure(instanceId, cause.message, cause)));
          return (args) => confined.launch({ command: found, args, env: {} });
        }),
        saveToken: (token) =>
          (token === null
            ? secrets.remove(claudeTokenSecret(instanceId))
            : secrets.set(
                claudeTokenSecret(instanceId),
                new TextEncoder().encode(Redacted.value(token)),
              )
          ).pipe(
            Effect.mapError((cause) =>
              failure(instanceId, "Could not save the pool's sign-in.", cause),
            ),
            Effect.andThen(onChanged),
          ),
        onChanged,
      })
      .pipe(Effect.provideContext(context), Scope.provide(scope));
    controllers.set(instanceId, created);
    return created;
  }, opening.withPermits(1));

  /** A machine out of the pool keeps nothing of it. Waits for the agents that use the folders. */
  const removeAll = Effect.gen(function* () {
    if (!(yield* fileSystem.exists(root))) return;
    yield* Effect.forEach(
      controllers.values(),
      (auth) => auth.logout(Effect.void).pipe(Effect.ignore),
      { discard: true },
    );
    controllers.clear();
    for (const instanceId of yield* fileSystem.readDirectory(root)) {
      yield* secrets.remove(claudeTokenSecret(ProviderInstanceId.make(instanceId)));
    }
    yield* fileSystem.remove(root, { recursive: true, force: true });
    expired.clear();
    yield* changed;
  }).pipe(
    sessions.withPermits(ALL_SESSIONS),
    opening.withPermits(1),
    Effect.catchCause((cause) =>
      Effect.logError("Could not remove the agent pool's sign-ins from this machine", cause),
    ),
  );
  yield* membership.stateChanges.pipe(
    Stream.map(Option.isSome),
    Stream.changes,
    Stream.runForEach((joined) => (joined ? Effect.void : removeAll)),
    Effect.forkScoped,
  );

  const discoverModels = Effect.fn("PoolLogins.discoverModels")(
    function* ({ agent, driver, instance }: ResolvedPoolInstance, program: string) {
      const discoverModels = agent.discoverModels;
      if (!discoverModels) return [];
      const auth = yield* controller(instance.instanceId);
      yield* Effect.acquireRelease(sessions.take(1), () => sessions.release(1));
      const discover = Effect.gen(function* () {
        const confined = yield* sandbox.probe({ driver, instanceId: instance.instanceId, program });
        return yield* discoverModels(program, confined);
      });
      return yield* auth.withAccess?.(discover) ?? discover;
    },
    Effect.scoped,
    Effect.provideContext(context),
    Effect.orElseSucceed(() => []),
  );

  return PoolLogins.of({
    discoverModels,
    resolve,
    executable,
    use: Effect.fn("PoolLogins.use")(function* ({ instance }, onSignedOut) {
      const auth = yield* controller(instance.instanceId);
      yield* Effect.acquireRelease(sessions.take(1), () => sessions.release(1));
      const held = Effect.addFinalizer(() => onSignedOut);
      yield* auth.withAccess?.(held) ?? held;
    }),
    reportExpired: Effect.fn("PoolLogins.reportExpired")(function* (instanceId) {
      expired.add(instanceId);
      yield* changed;
    }),
    isExpired: Effect.fn("PoolLogins.isExpired")((instanceId) =>
      Effect.sync(() => expired.has(instanceId)),
    ),
    changes: SubscriptionRef.changes(revision).pipe(Stream.map(() => undefined)),

    start: Effect.fn("PoolLogins.start")(function* (input, owner) {
      const auth = yield* controller(input.instanceId);
      return yield* auth.start(
        owner,
        Effect.void,
        input.methodId,
        input.returnUrl,
        input.callbackMode,
      );
    }),
    respond: Effect.fn("PoolLogins.respond")(function* (input, owner) {
      const auth = yield* controller(input.instanceId);
      if (auth.respond === undefined) {
        return yield* failure(input.instanceId, "This sign-in takes no answer.");
      }
      return yield* auth.respond(owner, input);
    }),
    complete: Effect.fn("PoolLogins.complete")(function* (input, owner) {
      return yield* (yield* controller(input.instanceId)).complete(owner, input);
    }),
    cancel: Effect.fn("PoolLogins.cancel")(function* (input, owner) {
      return yield* (yield* controller(input.instanceId)).cancel(owner, input.flowId);
    }),
    logout: Effect.fn("PoolLogins.logout")(function* (instanceId) {
      return yield* (yield* controller(instanceId)).logout(Effect.void);
    }),
    subscribe: (instanceId, owner) =>
      Stream.unwrap(controller(instanceId).pipe(Effect.map((auth) => auth.subscribe(owner)))),
  });
});

export const layer = Layer.effect(PoolLogins, make);
