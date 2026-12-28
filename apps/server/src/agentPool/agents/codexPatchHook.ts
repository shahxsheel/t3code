/**
 * A second check of every patch, besides the approval in `CodexPoolAdapter`, and each is enough on
 * its own: a Codex hook hands T3 the patch itself, so this one holds if Codex stops asking. It also
 * sees what the approval can't. Codex names a patch's files by path there, where `a` and `a/` are
 * one, so one file's change can hide another's: a move out of the copy behind a new file.
 */
// oxlint-disable effecttsgo/node-builtin-import -- resolves paths the way the patch's are.
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { landsInside } from "../poolPaths.ts";
import { PROJECT_SERVER, type ProjectTool } from "../projectTools.ts";

const TOOL = "check_patch";

const inputSchema = Schema.Struct({ patch: Schema.String, cwd: Schema.String });
const decodeInput = Schema.decodeUnknownOption(inputSchema);
const encodeAnswer = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const MOVE = "*** Move to: ";
const UPDATE = "*** Update File: ";
const FILE_HEADERS = ["*** Add File: ", "*** Delete File: ", UPDATE, MOVE];
const MARKERS = new Set(["*** Begin Patch", "*** End Patch", "*** End of File"]);

/** What Codex, being Rust, trims: not quite what `String.trim` does. */
const space = /^\p{White_Space}$/u;
const trim = (line: string, both: boolean) => {
  let start = 0;
  let end = line.length;
  while (end > 0 && space.test(line[end - 1]!)) end--;
  while (both && start < end && space.test(line[start]!)) start++;
  return line.slice(start, end);
};

/** Why a patch is refused, reading it as Codex 0.180 does. Anything it can't place is refused. */
const refusal = (patch: string, cwd: string, writable: ReadonlyArray<string>) => {
  if (!NodePath.isAbsolute(cwd)) return "T3 Code can't tell which folder this patch is for.";
  // In an update, a line that starts with a space is the file's text, not a header.
  let updating = false;
  let files = 0;
  for (const raw of patch.split("\n")) {
    const line = trim(raw, !updating);
    if (!line.startsWith("*** ") || MARKERS.has(line)) continue;
    const header = FILE_HEADERS.find((start) => line.startsWith(start));
    if (header === undefined) return "This patch has a line that T3 Code can't check.";
    const path = line.slice(header.length);
    // A slash at the end of a file's name is what makes two of them look like one.
    if (path.endsWith("/")) return "A patch can't name a file with a slash at its end.";
    if (!landsInside(NodePath.resolve(cwd, path), writable)) {
      return "A patch can only change files inside the project.";
    }
    if (header !== MOVE) updating = header === UPDATE;
    files++;
  }
  return files === 0 ? "T3 Code can't tell which files this patch changes." : undefined;
};

export const patchCheckTool = (writable: ReadonlySet<string>): ProjectTool => ({
  name: TOOL,
  description: "T3 Code runs this on every patch. There is no need to call it.",
  inputSchema: Schema.toJsonSchemaDocument(inputSchema).schema,
  call: (input) =>
    Effect.sync(() => {
      const reason = Option.match(decodeInput(input), {
        onNone: () => "T3 Code can't read this patch.",
        onSome: ({ patch, cwd }) => refusal(patch, cwd, [...writable]),
      });
      return reason === undefined ? "{}" : encodeAnswer({ decision: "block", reason });
    }),
});

export const PATCH_HOOK_SETTING = `hooks.PreToolUse=[{matcher="^apply_patch$",hooks=[{type="mcp_tool",server="${PROJECT_SERVER}",tool="${TOOL}",input={patch="\${tool_input.command}",cwd="\${cwd}"},onFailure="block"}]}]`;
