import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import {
  AGENT_POOL_DRIVER,
  AgentPoolInstanceConfig,
  type ProviderInstanceHostedOn,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as PooledProviderAdapter from "../../agentPool/PooledProviderAdapter.ts";
import * as PoolMembership from "../../agentPool/PoolMembership.ts";

export type AgentPoolDriverEnv =
  | PooledProviderAdapter.PooledProviderAdapter
  | PoolMembership.PoolMembership;

const noTextGeneration = (operation: string) => () =>
  Effect.fail(
    new TextGenerationError({
      operation,
      detail: "Agents on other machines don't write titles or messages. Pick another agent.",
    }),
  );

/** `PoolMembership` alone adds and removes these instances, one per agent another member shares. */
export const AgentPoolDriver: ProviderDriver<AgentPoolInstanceConfig, AgentPoolDriverEnv> = {
  driverKind: AGENT_POOL_DRIVER,
  metadata: {
    displayName: "Agent pool",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: AgentPoolInstanceConfig,
  // An instance that lost its config has no machine, and decoding refuses it.
  defaultConfig: () => ({ hostedOn: undefined as unknown as ProviderInstanceHostedOn }),
  create: Effect.fn("AgentPoolDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    enabled,
    config: { hostedOn },
  }) {
    const membership = yield* PoolMembership.PoolMembership;
    const adapters = yield* PooledProviderAdapter.PooledProviderAdapter;
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: AGENT_POOL_DRIVER,
      instanceId,
    });
    const snapshotOf = Effect.fnUntraced(function* (peer: Option.Option<PoolMembership.PeerAgent>) {
      const shared = {
        instanceId,
        driver: AGENT_POOL_DRIVER,
        ...(accentColor === undefined ? {} : { accentColor }),
        continuation: { groupKey: continuationIdentity.continuationKey },
        enabled,
        supportedRuntimeModes: ["approval-required", "full-access"],
        supportsTextGeneration: false,
        auth: { status: "unknown" },
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        slashCommands: [],
        skills: [],
      } satisfies Partial<ServerProvider>;
      if (Option.isNone(peer)) {
        return {
          ...shared,
          ...(displayName === undefined ? {} : { displayName }),
          installed: false,
          version: null,
          status: enabled ? "error" : "disabled",
          message:
            "Its machine isn't offering this agent. It stopped sharing it, or the agent there is signed out or can't start. Open the agent pool in that machine's settings.",
          models: [],
        } satisfies ServerProvider;
      }
      const { label, online, agent } = peer.value;
      const { provider } = agent;
      return {
        ...shared,
        displayName: displayName ?? provider.displayName,
        iconUrl: provider.iconUrl,
        badgeLabel: label,
        showInteractionModeToggle: provider.showInteractionModeToggle,
        reportsContextWindow: provider.reportsContextWindow,
        supportsConversationRollback: provider.supportsConversationRollback,
        installed: true,
        version: provider.version,
        status: enabled ? (online ? provider.status : "error") : "disabled",
        message: online ? provider.message : `${label} is offline.`,
        models: provider.models,
        usageLimits: provider.usageLimits,
        subProviders: provider.subProviders,
        hostedOn: {
          ...hostedOn,
          label,
          online,
          ...(agent.endingModels.length > 0 ? { endingModels: agent.endingModels } : {}),
        },
      } satisfies ServerProvider;
    });
    const getSnapshot = membership.peerAgent(hostedOn).pipe(Effect.flatMap(snapshotOf));
    return {
      instanceId,
      driverKind: AGENT_POOL_DRIVER,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot: {
        // The machine it is installed on keeps it up to date.
        resolveMaintenance: () =>
          Effect.succeed({ provider: AGENT_POOL_DRIVER, packageName: null, update: null }),
        getSnapshot,
        refresh: getSnapshot,
        streamChanges: membership.peerAgentChanges(hostedOn).pipe(Stream.mapEffect(snapshotOf)),
        applyUsageLimits: () => Effect.void,
      },
      orchestrationAdapter: yield* adapters.make({ instanceId, hostedOn }),
      textGeneration: {
        generateTranscriptionPostProcessing: noTextGeneration(
          "generateTranscriptionPostProcessing",
        ),
        generateCommitMessage: noTextGeneration("generateCommitMessage"),
        generatePrContent: noTextGeneration("generatePrContent"),
        generateBranchName: noTextGeneration("generateBranchName"),
        generateThreadTitle: noTextGeneration("generateThreadTitle"),
        generateReviewGuide: noTextGeneration("generateReviewGuide"),
      },
    } satisfies ProviderInstance;
  }),
};

/** For a provider registry that runs no such instance. */
export const layerTestOutsidePool = Layer.merge(
  Layer.mock(PoolMembership.PoolMembership)({ self: EnvironmentId.make("outside-the-pool") }),
  Layer.mock(PooledProviderAdapter.PooledProviderAdapter)({}),
);
