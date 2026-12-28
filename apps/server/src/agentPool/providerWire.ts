/**
 * Provider events and errors as another machine of the pool may receive them: no functions, dates
 * as ISO strings, and no causes or payloads, which can hold paths, tokens or whole responses.
 */
import {
  ProviderAdapterError,
  ProviderAdapterEvent,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

const eventCodec = Schema.toCodecJson(ProviderAdapterEvent);
const encodeEvent = Schema.encodeEffect(eventCodec);
export const decodeProviderEvent = Schema.decodeUnknownEffect(eventCodec);

export const encodeProviderEvent = (event: ProviderAdapterEvent) =>
  encodeEvent(event.type === "command_output.delta" ? Struct.omit(event, ["snapshot"]) : event);

const decodeError = Schema.decodeUnknownEffect(Schema.toCodecJson(ProviderAdapterError));

export const encodeProviderError = (error: ProviderAdapterError): Schema.Json =>
  Object.fromEntries(
    // `cause` isn't enumerable on an error; it is named here so that stays true if that changes.
    Object.entries(error).filter(
      ([key, value]) => key !== "cause" && key !== "payload" && value !== undefined,
    ),
  );

/** Some of these errors require a cause; the real one stays on the machine that raised it. */
export const decodeProviderError = (
  wire: Schema.Json,
  cause: unknown = "Reported by another machine.",
) =>
  decodeError(Object.assign({ cause: "" }, wire)).pipe(
    Effect.map((error) =>
      Object.defineProperty(error, "cause", { value: cause, configurable: true, writable: true }),
    ),
  );
