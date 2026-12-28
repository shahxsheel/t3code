import {
  PoolRelativePath,
  type PoolIgnoredEntry,
  type PoolIgnoredFilesChoice,
} from "@t3tools/contracts/agentPool";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type {
  PoolHostSession,
  PoolProjectSession,
  PoolSessionEndedError,
  PoolToHost,
  PoolToProject,
} from "./PoolConnection.ts";

export class ProjectSyncError extends Schema.TaggedError<ProjectSyncError>()("ProjectSyncError", {
  reason: Schema.Literals([
    "not_a_git_repository",
    "unsupported_name",
    "file_too_large",
    "disk_full",
    "file_system",
  ]),
  path: Schema.optional(PoolRelativePath),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const file = this.path ?? "A file";
    switch (this.reason) {
      case "not_a_git_repository":
        return "Agents on other machines need a project that uses Git.";
      case "unsupported_name":
        return `${file} has a name the other machine can't store.`;
      case "file_too_large":
        return `${file} is too large to send to the other machine.`;
      case "disk_full":
        return "The machine this agent runs on has no room for a copy of the project.";
      case "file_system":
        return "Could not sync the project with the machine this agent runs on.";
    }
  }
}

export interface ProjectSyncConflict {
  readonly path: PoolRelativePath;
  /** What the agent wrote, kept for the thread. Null when it deleted the file. */
  readonly agentVersion: ChatAttachment | null;
}

type FileMessage = "manifest" | "blob_chunk" | "blobs_needed" | "files" | "files_merged";
export type ProjectFilesToProject = Extract<PoolToProject, { readonly type: FileMessage }>;
export type ProjectFilesToHost = Extract<PoolToHost, { readonly type: FileMessage }>;

/** The project's own files. This side alone merges, so both machines end on the same content. */
export interface ProjectSide {
  readonly receive: (
    message: ProjectFilesToProject,
  ) => Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends what changed since the last sync, ignored files included. Run before each turn. */
  readonly beforeTurn: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends pending changes to files Git doesn't ignore, so the agent sees what a command did. */
  readonly flush: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  readonly conflicts: Stream.Stream<ProjectSyncConflict>;
}

/** The agent's temporary copy. */
export interface CopySide {
  /** Its folder is unique to the copy, so replacing it in text can't hit anything else. */
  readonly root: string;
  readonly ready: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  readonly receive: (
    message: ProjectFilesToHost,
  ) => Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
  /** Sends the agent's edits so far. Run before a command and before a turn is reported over. */
  readonly flush: Effect.Effect<void, ProjectSyncError | PoolSessionEndedError>;
}

/**
 * Neither side follows a link on the way to a file it reads or writes, and both check every path
 * against their own folder again: the other machine's agent chose it.
 */
export class ProjectSync extends Context.Service<
  ProjectSync,
  {
    /** A. The choice is absent until saved; entries that appeared since are still to be asked. */
    readonly ignoredFiles: (input: {
      readonly projectId: ProjectId;
      readonly projectRoot: string;
      readonly host: EnvironmentId;
    }) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<PoolIgnoredEntry>;
        readonly choice: Option.Option<PoolIgnoredFilesChoice>;
      },
      ProjectSyncError
    >;
    readonly saveIgnoredFilesChoice: (
      choice: PoolIgnoredFilesChoice,
    ) => Effect.Effect<void, ProjectSyncError>;
    /** A. Without a saved choice, sends only what Git doesn't ignore. */
    readonly attachProject: (input: {
      readonly session: PoolProjectSession;
      readonly projectId: ProjectId;
      readonly projectRoot: string;
    }) => Effect.Effect<ProjectSide, ProjectSyncError | PoolSessionEndedError, Scope.Scope>;

    /** B. Reuses the thread's copy when it has one. The copy stays after the scope closes. */
    readonly attachCopy: (
      session: PoolHostSession,
    ) => Effect.Effect<CopySide, ProjectSyncError, Scope.Scope>;
    readonly discardCopy: (input: {
      readonly project: EnvironmentId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<void, ProjectSyncError>;
    /** B. For a machine that left the pool. */
    readonly discardCopiesOf: (project: EnvironmentId) => Effect.Effect<void, ProjectSyncError>;
  }
>()("t3/agentPool/ProjectSync") {}
