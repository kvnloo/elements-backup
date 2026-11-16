import { describe, expect, it } from "@effect/vitest";

import {
  emptySelection,
  isSelected,
  selectionChanges,
  toggleOnlySelection,
  toggleSelection,
  type SelectionDraft,
} from "./pullRequestSelection.ts";

const host = new Set(["bug"]);
const hostSelected = (key: string) => host.has(key);

function pick(draft: SelectionDraft<string>, key: string) {
  return toggleSelection(draft, key, key, hostSelected(key));
}

describe("pull request selection draft", () => {
  it("collapses several picks into one add and one remove", () => {
    let draft = emptySelection<string>();
    for (const key of ["docs", "bug", "feature", "chore", "chore"]) draft = pick(draft, key);
    expect(isSelected(draft, "bug", true)).toBe(false);
    expect(isSelected(draft, "docs", false)).toBe(true);
    expect(selectionChanges(draft, hostSelected)).toEqual({
      add: ["docs", "feature"],
      remove: ["bug"],
    });
  });

  it("keeps one pick where the host keeps one reviewer", () => {
    const listed = ["bug", "docs", "chore"].map((key) => ({
      key,
      item: key,
      hostSelected: hostSelected(key),
    }));
    const only = (draft: SelectionDraft<string>, key: string) =>
      toggleOnlySelection(draft, key, key, hostSelected(key), listed);

    // A search result outside the listed rows is replaced too.
    let draft = only(emptySelection(), "search-hit");
    draft = only(draft, "docs");
    expect(selectionChanges(draft, hostSelected)).toEqual({ add: ["docs"], remove: ["bug"] });

    draft = only(draft, "docs");
    expect(selectionChanges(draft, hostSelected)).toEqual({ add: [], remove: ["bug"] });
    expect(only(draft, "bug").size).toBe(0);
  });
});
