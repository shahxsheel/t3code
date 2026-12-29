import { createAgentPoolEnvironmentAtoms } from "@t3tools/client-runtime/state/agentPool";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const agentPoolEnvironment = createAgentPoolEnvironmentAtoms(connectionAtomRuntime);
