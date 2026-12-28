import { PoolRelativePath } from "@t3tools/contracts/agentPool";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CopyFileToolError extends Schema.TaggedError<CopyFileToolError>()(
  "CopyFileToolError",
  {
    reason: Schema.Literals([
      "outside_copy",
      "not_found",
      "not_a_file",
      "not_a_folder",
      "not_text",
      "invalid_pattern",
      "file_system",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "outside_copy":
        return "That path is outside the project.";
      case "not_found":
        return "Nothing exists at that path.";
      case "not_a_file":
        return "That path is not a file.";
      case "not_a_folder":
        return "That path is not a folder.";
      case "not_text":
        return "That file is not text.";
      case "invalid_pattern":
        return "That search pattern is not a valid regular expression.";
      case "file_system":
        return "The project's copy could not be read.";
    }
  }
}

export const CopyReadInput = Schema.Struct({
  path: PoolRelativePath,
  /** The first line to return, from 1. */
  line: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 }))),
});
export type CopyReadInput = typeof CopyReadInput.Type;

export const CopyListInput = Schema.Struct({
  /** Left out for the project's folder. */
  path: Schema.optionalKey(PoolRelativePath),
});
export type CopyListInput = typeof CopyListInput.Type;

export const CopySearchInput = Schema.Struct({
  /** A regular expression, matched line by line. */
  pattern: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  path: Schema.optionalKey(PoolRelativePath),
  /** Only files whose path matches this glob. */
  glob: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type CopySearchInput = typeof CopySearchInput.Type;

/**
 * Runs outside the sandbox, so it checks for itself that the real path, links resolved, is inside
 * `root`. Agents reach it as MCP tools over loopback HTTP: the sandbox lets no MCP server start.
 */
export class CopyFileTools extends Context.Service<
  CopyFileTools,
  {
    readonly read: (
      root: string,
      input: CopyReadInput,
    ) => Effect.Effect<
      { readonly text: string; readonly totalLines: number; readonly truncated: boolean },
      CopyFileToolError
    >;
    readonly list: (
      root: string,
      input: CopyListInput,
    ) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<{
          readonly path: PoolRelativePath;
          readonly kind: "file" | "directory" | "link";
        }>;
        readonly truncated: boolean;
      },
      CopyFileToolError
    >;
    readonly search: (
      root: string,
      input: CopySearchInput,
    ) => Effect.Effect<
      {
        readonly matches: ReadonlyArray<{
          readonly path: PoolRelativePath;
          readonly line: number;
          readonly text: string;
        }>;
        readonly truncated: boolean;
      },
      CopyFileToolError
    >;
  }
>()("t3/agentPool/CopyFileTools") {}
