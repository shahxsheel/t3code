/**
 * Codex names a patch's files by path, where `a` and `a/` are one, so one file's change can hide
 * another's in what it asks about: a move out of the copy behind a new file. A hook therefore hands
 * the patch itself to T3, and `CodexPoolAdapter` refuses a patch the hook didn't pass.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { PROJECT_SERVER, type ProjectTool } from "../projectTools.ts";

const TOOL = "check_patch";

const inputSchema = Schema.Struct({ patch: Schema.String });
const decodeInput = Schema.decodeUnknownOption(inputSchema);
const encodeAnswer = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/** A slash at the end of a file's name is what makes two of them look like one. */
const namesAFolder = (patch: string) =>
  patch.split("\n").some((line) => {
    // Codex trims a line as Rust does, which takes U+0085 for a space.
    const text = line.replace(/^[\s\u0085]+|[\s\u0085]+$/gu, "");
    return text.startsWith("*** ") && text.endsWith("/");
  });

export const patchCheckTool: ProjectTool = {
  name: TOOL,
  description: "T3 Code runs this on every patch. There is no need to call it.",
  inputSchema: Schema.toJsonSchemaDocument(inputSchema).schema,
  call: (input) =>
    Effect.succeed(
      Option.exists(decodeInput(input), ({ patch }) => !namesAFolder(patch))
        ? "{}"
        : encodeAnswer({
            decision: "block",
            reason: "A patch can't name a file with a slash at its end.",
          }),
    ),
};

export const PATCH_HOOK_SETTING = `hooks.PreToolUse=[{matcher="^apply_patch$",hooks=[{type="mcp_tool",server="${PROJECT_SERVER}",tool="${TOOL}",input={patch="\${tool_input.command}"},onFailure="block"}]}]`;
