import { useAtomValue } from "@effect/atom-react";
import {
  MOBILE_DEFAULT_STORED_LAYOUT,
  resolveSidebarRowLayout,
  withoutSidebarRowItem,
  type SidebarRowLayout,
  type SidebarRowToken,
} from "@t3tools/client-runtime/thread-row-layout";
import { AsyncResult } from "effect/reactivity";
import { useMemo } from "react";

import { mobilePreferencesAtom } from "../../state/preferences";

const EMPTY_LAYOUT = {};

/** Items a folder row draws itself or leaves out, as the desktop folder rows do. */
const FOLDER_ROW_TITLE_OMITTED = new Set(["projectIcon", "projectName", "title"]);
const FOLDER_ROW_META_OMITTED = new Set([...FOLDER_ROW_TITLE_OMITTED, "time"]);

function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>): SidebarRowToken[] {
  const kept: SidebarRowToken[] = [];
  for (const token of tokens) {
    if (token.id === "spacer" && (kept.length === 0 || kept.at(-1)?.id === "spacer")) continue;
    kept.push(token);
  }
  while (kept.at(-1)?.id === "spacer") kept.pop();
  return kept;
}

/**
 * The same saved layout, shaped like a desktop folder row: the title keeps its own line,
 * and the other lines merge under it without the project item the folder already shows.
 */
function folderRowLayout(layout: SidebarRowLayout): SidebarRowLayout {
  const titleLine =
    (["top", "middle", "bottom"] as const).find((line) =>
      layout[line].some((token) => token.id === "title"),
    ) ?? "middle";
  const title = layout[titleLine].find((token) => token.id === "title");
  const merged = (["top", "middle", "bottom"] as const)
    .filter((line) => line !== titleLine)
    .flatMap((line) => layout[line].filter((token) => !FOLDER_ROW_META_OMITTED.has(token.id)));
  return {
    top: [
      ...(title ? [{ ...title, form: "truncate" as const }] : []),
      ...layout[titleLine].filter((token) => !FOLDER_ROW_TITLE_OMITTED.has(token.id)),
    ],
    middle: [],
    bottom: withoutStraySpacers(merged),
    hidden: layout.hidden,
    keepLines: layout.keepLines.length > 0 ? ["bottom"] : [],
  };
}

function useStoredThreadRowLayout() {
  return useAtomValue(mobilePreferencesAtom, (preferences) =>
    AsyncResult.isSuccess(preferences)
      ? (preferences.value.threadRowLayout ?? EMPTY_LAYOUT)
      : EMPTY_LAYOUT,
  );
}

/** The thread list card layout saved on this device, resolved against mobile's defaults. */
export function useThreadRowLayout() {
  const stored = useStoredThreadRowLayout();
  // The thread list does not track terminals, so the item never takes a line here.
  return useMemo(
    () =>
      withoutSidebarRowItem(
        resolveSidebarRowLayout(stored, MOBILE_DEFAULT_STORED_LAYOUT),
        "terminals",
      ),
    [stored],
  );
}

/** The same saved layout, shaped like the desktop's two-line project-folder rows. */
export function useThreadFolderRowLayout() {
  const rowLayout = useThreadRowLayout();
  return useMemo(() => folderRowLayout(rowLayout), [rowLayout]);
}

/**
 * A thread with no branch or pull request leaves their items out of the folder row, so the row
 * does not keep the empty space or height they would take.
 */
export function withoutMissingFolderRowItems(
  layout: SidebarRowLayout,
  input: { readonly hasBranch: boolean; readonly hasPullRequest: boolean },
): SidebarRowLayout {
  const keep = (token: SidebarRowToken) =>
    (token.id !== "branch" || input.hasBranch) &&
    (token.id !== "pullRequest" || input.hasPullRequest);
  const shape = (tokens: ReadonlyArray<SidebarRowToken>) =>
    withoutStraySpacers(tokens.filter(keep));
  return {
    ...layout,
    top: shape(layout.top),
    middle: shape(layout.middle),
    bottom: shape(layout.bottom),
  };
}
