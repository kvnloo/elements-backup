import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
// Through the entry apps import, which evaluates threadListV2.ts before threadList.ts.
import {
  buildThreadListV2Items,
  buildThreadListV2ListItems,
  threadListV2ListItemsAreEqual,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

describe("buildThreadListV2Items", () => {
  it("starts each shelf where its rows begin and keeps the open thread under a collapsed one", () => {
    const threads = [
      { ...settledOther!, settledOverride: "settled" as const },
      working!,
      active!,
      { ...settledOpen!, settledOverride: "settled" as const },
      { ...pinned!, pinnedAt: "2026-06-01T00:00:00.000Z" },
    ];
    const layout = buildThreadListV2Items({
      threads,
      environmentId: null,
      searchQuery: "",
      now: NOW,
      workingShelfEnabled: true,
      isWorking: (thread) => thread.id === working!.id,
      workingShelfExpanded: true,
      settledShelfExpanded: false,
      selectedThreadKey: `${settledOpen!.environmentId}:${settledOpen!.id}`,
    });

    expect(layout.items.map((item) => [item.thread.id, item.variant, item.pinned])).toEqual([
      [pinned!.id, "card", true],
      [active!.id, "card", false],
      [working!.id, "card", false],
      [settledOpen!.id, "slim", false],
    ]);
    expect(layout).toMatchObject({
      workingCount: 1,
      workingShelfHeaderIndex: 2,
      snoozedShelfHeaderIndex: null,
      settledCount: 2,
      settledShelfHeaderIndex: 3,
    });

    const rows = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [],
      workingShelfExpanded: true,
      settledShelfExpanded: false,
    });
    expect(rows.map((row) => (row.type === "v2-thread" ? row.item.thread.id : row.type))).toEqual([
      pinned!.id,
      active!.id,
      "v2-working-shelf",
      working!.id,
      "v2-settled-shelf",
      settledOpen!.id,
    ]);
  });

  it("marks only the last pending item with showPendingEndDivider when anything follows it", () => {
    const draft = { key: "draft-1" };
    const layout = buildThreadListV2Items({
      threads: [active!],
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    const withThreads = buildThreadListV2ListItems({
      ...layout,
      pendingTasks: [draft, { key: "queued-1" }],
    });
    expect(
      withThreads.flatMap((row) =>
        row.type === "v2-pending"
          ? [[row.showPendingDivider, row.showPendingEndDivider, row.showTrailingDivider]]
          : [],
      ),
    ).toEqual([
      [true, false, true],
      [false, true, true],
    ]);

    const beforeShelf = buildThreadListV2ListItems({
      items: [],
      pendingTasks: [draft],
      settledCount: 1,
      settledShelfHeaderIndex: 0,
      settledShelfExpanded: false,
    });
    const pendingOnly = buildThreadListV2ListItems({
      items: [],
      pendingTasks: [draft],
    });
    expect(beforeShelf[0]).toMatchObject({
      showPendingEndDivider: true,
      showTrailingDivider: false,
    });
    expect(pendingOnly[0]).toMatchObject({
      showPendingEndDivider: false,
      showTrailingDivider: false,
    });
    expect(threadListV2ListItemsAreEqual(beforeShelf[0]!, pendingOnly[0]!)).toBe(false);
  });
});
