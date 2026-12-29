import type { PoolMcpServer } from "@t3tools/contracts/agentPool";
import { describe, expect, it } from "vite-plus/test";

import { poolMcpDraft, poolMcpProblem, poolMcpServer } from "./agentPoolMcpForm.ts";
import { newVariableDraft } from "./mcpServerForm.ts";

// Whatever a save lists in `safe` or writes as text is sent to every machine of the pool.
describe("saving a shared MCP server", () => {
  const saved: PoolMcpServer = {
    enabled: true,
    safe: ["--verbose"],
    transport: {
      type: "stdio",
      command: "npx",
      args: [["--verbose"], ["--token=", { secret: "TOKEN" }]],
      env: [{ name: "API_KEY", secret: true }],
    },
  };

  it("keeps each machine's secrets out of an edit that didn't touch them", () => {
    const { server } = poolMcpServer(poolMcpDraft("docs", saved), {
      saved,
      shareArguments: false,
    });

    expect(server.transport).toEqual(saved.transport);
    expect(server.safe).toEqual(["--verbose"]);
  });

  it("shares a new value only when the user says it isn't a secret", () => {
    const draft = poolMcpDraft("docs", saved);
    const { server } = poolMcpServer(
      {
        ...draft,
        variables: [...draft.variables, { ...newVariableDraft(), name: "KEY", value: "sk-1" }],
      },
      { saved, shareArguments: false },
    );

    expect(server.safe).not.toContain("sk-1");
  });

  it("stops sharing the arguments once sharing is switched off", () => {
    const shared: PoolMcpServer = {
      enabled: true,
      safe: ["sk-1"],
      transport: { type: "stdio", command: "npx", args: [["sk-1"]], env: [] },
    };
    const { server } = poolMcpServer(poolMcpDraft("docs", shared), {
      saved: shared,
      shareArguments: false,
    });

    expect(server.safe).not.toContain("sk-1");
  });

  it("keeps a secret value back when another field shares the same text", () => {
    const { server } = poolMcpServer(
      {
        ...poolMcpDraft("docs", null),
        command: "npx",
        variables: [
          { ...newVariableDraft(), name: "DB_USER", value: "admin", sensitive: false },
          { ...newVariableDraft(), name: "DB_PASSWORD", value: "admin" },
        ],
      },
      { saved: null, shareArguments: false },
    );

    expect(server.safe).not.toContain("admin");
  });

  it("refuses a command line in the command field, which is shared as written", () => {
    const problem = (command: string) =>
      poolMcpProblem({ ...poolMcpDraft("docs", null), command }, new Set());

    expect(problem("npx -y docs --api-key sk-1")?.field).toBe("command");
    expect(problem("/usr/bin/node server.js --token=sk-1")?.field).toBe("command");
    expect(problem("/Applications/My Tools/bin/docs")).toBeUndefined();
  });
});
