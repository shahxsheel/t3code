import type {
  ProviderInstanceHostedOn,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ProviderAdapter } from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/** Everything the adapter emits carries the pooled instance's id and driver, not the host's own. */
export class PooledProviderAdapter extends Context.Service<
  PooledProviderAdapter,
  {
    /**
     * One session serves one thread, and refuses a mode or an extra folder the pool can't honour.
     * A turn is reported over only once the agent's last edits are merged, and a conflict steers
     * the agent instead of ending it. The run tool's call and its command are one timeline row.
     */
    readonly make: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly hostedOn: ProviderInstanceHostedOn;
    }) => Effect.Effect<ProviderAdapter["Service"], never, Scope.Scope>;
  }
>()("t3/agentPool/PooledProviderAdapter") {}
