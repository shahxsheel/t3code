import { createAgentPoolEnvironmentAtoms } from "@t3tools/client-runtime/state/agentPool";

import { connectionAtomRuntime } from "../connection/runtime";

export const agentPoolEnvironment = createAgentPoolEnvironmentAtoms(connectionAtomRuntime);
