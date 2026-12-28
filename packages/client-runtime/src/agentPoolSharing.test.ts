import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  applyPoolSharingDraft,
  draftPoolModels,
  draftPoolTaskLimit,
  EMPTY_POOL_SHARING_DRAFT,
  poolSharingChangeCount,
} from "./agentPoolSharing.ts";

const codex = ProviderInstanceId.make("codex");
const shared = (...models: string[]) => models.map((model) => ({ instanceId: codex, model }));

describe("pool sharing draft", () => {
  it("keeps the user's edits when the saved list changes underneath", () => {
    const saved = { models: shared("a", "b"), taskLimits: [] };
    let draft = draftPoolModels(EMPTY_POOL_SHARING_DRAFT, saved, codex, ["a"], false);
    draft = draftPoolModels(draft, saved, codex, ["c"], true);
    draft = draftPoolTaskLimit(draft, saved, codex, 2);
    expect(poolSharingChangeCount(saved, draft)).toBe(3);

    // Another device unticked "a" too, and ticked "d".
    const changed = { models: shared("b", "d"), taskLimits: [] };
    expect(poolSharingChangeCount(changed, draft)).toBe(2);
    expect(applyPoolSharingDraft(changed, draft)).toEqual({
      models: shared("b", "d", "c"),
      taskLimits: [{ instanceId: codex, max: 2 }],
    });
  });

  it("drops an edit that is taken back", () => {
    const saved = { models: shared("a"), taskLimits: [{ instanceId: codex, max: 1 }] };
    let draft = draftPoolModels(EMPTY_POOL_SHARING_DRAFT, saved, codex, ["a"], false);
    draft = draftPoolModels(draft, saved, codex, ["a"], true);
    draft = draftPoolTaskLimit(draft, saved, codex, null);
    draft = draftPoolTaskLimit(draft, saved, codex, 1);
    expect(draft).toEqual(EMPTY_POOL_SHARING_DRAFT);
  });
});
