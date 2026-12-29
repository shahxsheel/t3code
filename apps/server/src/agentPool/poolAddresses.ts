import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSharedAddressSpaceHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { isTailscaleInterface } from "../environment/DirectEndpoints.ts";
import { peerOrigin, sendsInClear } from "../peer/PeerLinks.ts";

export interface PoolOrigin {
  readonly origin: string;
  /** Over https, Tailscale or this machine alone. */
  readonly encrypted: boolean;
}

/**
 * Where a member can be dialed, encrypted addresses first. Carriers number their own networks like
 * Tailscale does, so a bare 100.x address counts only while this machine is on a tailnet.
 */
export const poolOrigins = Effect.fnUntraced(function* (urls: ReadonlyArray<string>) {
  const interfaces = (yield* HostProcess.NetworkInterfaces)();
  const onTailnet = Object.entries(interfaces).some(([name, entries = []]) =>
    isTailscaleInterface(name, entries),
  );
  const found = new Map<string, PoolOrigin>();
  for (const url of urls) {
    const parsed = URL.parse(url);
    const viaTailnet =
      onTailnet && parsed?.protocol === "http:" && isSharedAddressSpaceHost(parsed.hostname);
    const origin = viaTailnet ? Option.some(parsed.origin) : yield* Effect.option(peerOrigin(url));
    if (Option.isNone(origin)) continue;
    found.set(origin.value, {
      origin: origin.value,
      encrypted: viaTailnet || !sendsInClear(origin.value),
    });
  }
  const origins = [...found.values()];
  return {
    onTailnet,
    origins: [
      ...origins.filter(({ encrypted }) => encrypted),
      ...origins.filter(({ encrypted }) => !encrypted),
    ],
  };
});

/**
 * Where an invite's code may go. As with a pairing code, plain http counts only when nothing
 * encrypted is offered: whoever blocks the encrypted address could otherwise read the code and join
 * first. A tailnet this machine isn't on offers it nothing.
 */
export const inviteOrigins = Effect.fnUntraced(function* (urls: ReadonlyArray<string>) {
  const { onTailnet, origins } = yield* poolOrigins(urls);
  const encryptedOnly = origins.some(
    ({ origin, encrypted }) => encrypted && (onTailnet || !isTailnetHost(new URL(origin).hostname)),
  );
  return origins.filter(({ encrypted }) => encrypted || !encryptedOnly);
});
