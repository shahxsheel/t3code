import type { PoolRelativePath } from "@t3tools/contracts/agentPool";
import type { PoolCommandError, PoolCommandEvent } from "@t3tools/contracts/agentPoolWire";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

/** Runs on the project's machine, with the thread's own environment, as a local agent's would. */
export class ProjectCommandRunner extends Context.Service<
  ProjectCommandRunner,
  {
    /**
     * Interrupting the stream ends the command's whole process group before it completes, so
     * nothing keeps changing files after a stop.
     */
    readonly run: (input: {
      readonly threadId: ThreadId;
      readonly projectRoot: string;
      readonly command: string;
      readonly cwd: PoolRelativePath | null;
      /** Asked before anything starts. */
      readonly approve: Effect.Effect<boolean>;
    }) => Stream.Stream<PoolCommandEvent, PoolCommandError>;
  }
>()("t3/agentPool/ProjectCommandRunner") {}
