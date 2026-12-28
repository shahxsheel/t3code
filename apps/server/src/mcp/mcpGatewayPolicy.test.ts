import { assert, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";

import { gatewayStillAllows } from "./mcpGatewayPolicy.ts";

const settingsWith = (url: string, authorization: string) => ({
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    [McpServerName.make("notes")]: {
      enabled: true,
      transport: {
        type: "http" as const,
        url,
        headers: [{ name: "Authorization", value: authorization, sensitive: true }],
      },
    },
  },
});

const routed = {
  name: McpServerName.make("notes"),
  transport: {
    type: "http" as const,
    url: "https://notes.example/mcp",
    headers: [{ name: "Authorization", value: "Bearer abc123", sensitive: true }],
  },
};

it("allows a route whose config is the configured one with its references expanded", () => {
  const thread = { projectId: null };
  // Sessions route the expanded config; settings keep the references.
  assert.isTrue(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Bearer ${TOKEN}"), thread, routed),
  );
  assert.isTrue(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer abc123"), thread, routed),
  );
  // A changed literal ends the route, as before.
  assert.isFalse(
    gatewayStillAllows(settingsWith("https://notes.example/mcp", "Bearer other"), thread, routed),
  );
  assert.isFalse(
    gatewayStillAllows(settingsWith("${NOTES_URL}", "Token ${TOKEN}"), thread, routed),
  );
});

it("allows a pooled thread's shared server and never treats it as a local one", () => {
  const pooled = {
    projectId: null,
    providerInstanceId: ProviderInstanceId.make("pool-0123456789abcdef0123"),
  };
  const local = { projectId: null, providerInstanceId: ProviderInstanceId.make("claudeAgent") };
  const shared = {
    name: McpServerName.make("files"),
    transport: {
      type: "stdio" as const,
      command: "files-mcp",
      args: ["--token", "secret-value"],
      env: [{ name: "TOKEN", value: "secret-value", sensitive: true }],
    },
  };
  assert.isTrue(gatewayStillAllows(DEFAULT_SERVER_SETTINGS, pooled, shared, [shared]));
  assert.isFalse(gatewayStillAllows(DEFAULT_SERVER_SETTINGS, pooled, shared));
  assert.isFalse(gatewayStillAllows(DEFAULT_SERVER_SETTINGS, local, shared, [shared]));
  const own = {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: {
      [McpServerName.make("files")]: { enabled: true, transport: shared.transport },
    },
  };
  assert.isTrue(gatewayStillAllows(own, local, shared));
  assert.isFalse(gatewayStillAllows(own, pooled, shared, []));
  assert.isFalse(
    gatewayStillAllows(DEFAULT_SERVER_SETTINGS, pooled, shared, [
      { ...shared, transport: { ...shared.transport, args: ["--token", "other"] } },
    ]),
  );
});
