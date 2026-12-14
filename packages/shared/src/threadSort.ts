import { isListedThreadLineage, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { LEADING_ORDER_TIER } from "./pinOrderKey.ts";

type ShellMember = Pick<
  OrchestrationV2ThreadShell,
  "id" | "createdAt" | "lineage" | "delegatedFrom" | "settledOverride"
> & {
  readonly group?: { readonly id: string } | null | undefined;
};

// The first two local members define the origin and formation time even if settled.
// Snapshot trimming and live membership changes must agree on which rows those are.
export function shellGroupAnchors<T extends ShellMember>(rows: readonly T[]) {
  const groups = new Map<string, { first: T; second?: T; unsettled: boolean }>();
  const earlier = (a: T, b: T) =>
    (DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt) ||
      a.id.localeCompare(b.id)) < 0;
  for (const row of rows) {
    if (!row.group || !isListedThreadLineage(row.lineage) || row.delegatedFrom != null) continue;
    const group = groups.get(row.group.id);
    const unsettled = row.settledOverride !== "settled";
    if (!group) {
      groups.set(row.group.id, { first: row, unsettled });
      continue;
    }
    group.unsettled ||= unsettled;
    if (earlier(row, group.first)) {
      group.second = group.first;
      group.first = row;
    } else if (!group.second || earlier(row, group.second)) {
      group.second = row;
    }
  }
  return groups;
}

// Queue holds, releases and cancellations can expose a different run in either direction.
export function needsGroupOrigin(
  thread: OrchestrationV2ThreadShell,
  { formedAt, returnedAt, estimated }: NonNullable<OrchestrationV2ThreadShell["groupOrigin"]>,
) {
  if (estimated) return true;
  const requestedAt = thread.latestRunRequestedAt
    ? DateTime.toEpochMillis(thread.latestRunRequestedAt)
    : 0;
  const completedAt = thread.latestRunCompletedAt
    ? DateTime.toEpochMillis(thread.latestRunCompletedAt)
    : 0;
  return returnedAt !== groupReturnAt(formedAt, requestedAt, completedAt);
}

// A single-thread refresh lacks the other members needed to reconstruct a group's origin.
export function retainGroupOrigin(
  previous: OrchestrationV2ThreadShell | undefined,
  next: OrchestrationV2ThreadShell,
) {
  return previous?.groupOrigin &&
    previous.group?.id === next.group?.id &&
    !next.groupOrigin &&
    needsGroupOrigin(next, previous.groupOrigin)
    ? { ...next, groupOrigin: previous.groupOrigin }
    : next;
}

export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function activeThreadAnchorTimestampMs(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
}): number {
  return Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
  );
}

export function sortPinnedThreadsByOrderKey<
  T extends {
    readonly id: string;
    readonly createdAt: string;
    readonly pinOrderKey?: string | null | undefined;
    /** Thread ids are only unique within an environment, and the pinned
        block merges environments — the tiebreak needs both parts or two
        clients could render equal-key threads in stream-arrival order. */
    readonly environmentId?: string | undefined;
  } & GroupedOrderRow,
>(threads: readonly T[]): T[] {
  if (threads.length < 2) return [...threads];
  const memberKeys = groupMemberKeys(threads, threads, (thread) => thread.pinOrderKey ?? null);
  const keyOf = (thread: T) =>
    memberKeys.has(thread) ? memberKeys.get(thread)! : (thread.pinOrderKey ?? null);
  const keyed: T[] = [];
  const keyless: T[] = [];
  const keys = new Map<T, string>();
  for (const thread of threads) {
    const key = keyOf(thread);
    if (key === null) keyless.push(thread);
    else {
      keys.set(thread, key);
      keyed.push(thread);
    }
  }
  const identityTiebreak = (left: T, right: T) =>
    left.id.localeCompare(right.id) ||
    (left.environmentId ?? "").localeCompare(right.environmentId ?? "");
  keyed.sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : identityTiebreak(left, right);
  });
  const timestamps = new Map(
    keyless.map((thread) => [thread, toSortableTimestamp(thread.createdAt) ?? 0]),
  );
  // Newest first, but a group's keyless members list oldest first at its oldest member's place.
  const groupTimes = new Map<string, number>();
  for (const thread of keyless) {
    if (thread.group)
      groupTimes.set(
        thread.group.id,
        Math.min(groupTimes.get(thread.group.id) ?? Infinity, timestamps.get(thread)!),
      );
  }
  const placeOf = (thread: T) =>
    thread.group ? groupTimes.get(thread.group.id)! : timestamps.get(thread)!;
  keyless.sort(
    (left, right) =>
      placeOf(right) - placeOf(left) ||
      (left.group?.id ?? "").localeCompare(right.group?.id ?? "") ||
      timestamps.get(left)! - timestamps.get(right)! ||
      identityTiebreak(left, right),
  );
  return [...keyed, ...keyless];
}

interface GroupedOrderRow {
  readonly settledOverride?: "settled" | "active" | null | undefined;
  readonly id: string;
  readonly environmentId?: string | undefined;
  readonly createdAt: string;
  readonly archivedAt?: string | null | undefined;
  readonly group?: { readonly id: string } | null | undefined;
}

interface GroupFormation {
  readonly formedAt: number;
  readonly second: Pick<GroupedOrderRow, "id" | "environmentId"> | undefined;
}

/**
 * Keys that hold each group at its first member's place. A member without its own key lists below
 * members created before it and members moved before it was created, so a later move does not
 * drag it along. `context` adds members outside `threads`, so one that leaves does not move them.
 */
function groupMemberKeys<T extends GroupedOrderRow>(
  threads: readonly T[],
  context: readonly T[],
  ownKey: (thread: T, formation?: GroupFormation) => string | null,
  firstKey: (thread: T, formation: GroupFormation) => string | null = ownKey,
  ownKeyAt: (thread: T) => number = () => -Infinity,
): Map<T, string | null> {
  const keys = new Map<T, string | null>();
  if (!threads.some((thread) => thread.group)) return keys;
  const rowKey = (thread: T) => `${thread.environmentId ?? ""}:${thread.id}`;
  // A listed copy wins over its context copy: it can carry an unsaved group change.
  const rows = new Map<string, T>();
  for (const thread of context)
    if (thread.group && thread.archivedAt == null) rows.set(rowKey(thread), thread);
  for (const thread of threads) rows.set(rowKey(thread), thread);
  const groups = new Map<string, T[]>();
  for (const thread of rows.values()) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  const listed = new Set(threads);
  const createdAt = (thread: T) => toSortableTimestamp(thread.createdAt) ?? 0;
  const later = (left: string | null, right: string | null) =>
    left === null || (right !== null && right > left) ? right : left;
  for (const group of groups.values()) {
    if (!group.some((thread) => listed.has(thread))) continue;
    group.sort(
      (left, right) =>
        createdAt(left) - createdAt(right) ||
        left.id.localeCompare(right.id) ||
        (left.environmentId ?? "").localeCompare(right.environmentId ?? ""),
    );
    // Beyond the two anchors, loading another page of Settled must not introduce
    // extra automatic positions between the Active members.
    const members = group.filter(
      (thread, i) => i < 2 || thread.settledOverride !== "settled" || listed.has(thread),
    );
    const first = members[0]!;
    const second = members[1];
    const formation = { second, formedAt: second ? createdAt(second) : Number.POSITIVE_INFINITY };
    const own = members.flatMap((thread) => {
      const key = thread === first ? ownKey(thread, formation) : ownKey(thread);
      return key === null ? [] : [{ thread, key, at: ownKeyAt(thread) }];
    });
    const firstPlace = firstKey(first, formation);
    let floor = own.some((row) => row.thread === first)
      ? own.reduce((min, row) => (row.key < min ? row.key : min), firstPlace!)
      : firstPlace;
    for (const thread of members) {
      let key = thread === first ? firstPlace : ownKey(thread);
      // A first member with no place of its own lists like the rest: below the keyed members.
      if (key === null) {
        const base = own
          .filter((row) => row.at < createdAt(thread))
          .reduce((max, row) => later(max, row.key), floor);
        // "n" sorts the key just after `base`, with room on both sides for a later drop.
        key = floor = base === null ? null : `${base}n`;
      }
      if (listed.has(thread)) keys.set(thread, key);
    }
  }
  return keys;
}

const IMPLIED_KEY_WIDTH = 10;
const IMPLIED_KEY_MAX_MS = 26 ** IMPLIED_KEY_WIDTH - 1;

/**
 * Sort key for the Active section. A thread nobody arranged takes an implied key from its
 * anchor time, newest first, in a tier ahead of every arranged key. A move then only writes
 * the moved thread, even beside threads whose server is offline.
 */
export function activeThreadSortKey(thread: {
  readonly createdAt: string;
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
}): string {
  if (thread.activeOrderKey != null) return thread.activeOrderKey;
  return activeOrderKeyAt(activeThreadAnchorTimestampMs(thread));
}

export function activeOrderKeyAt(timestamp: number): string {
  let value = IMPLIED_KEY_MAX_MS - Math.min(Math.max(timestamp, 0), IMPLIED_KEY_MAX_MS);
  let digits = "";
  for (let index = 0; index < IMPLIED_KEY_WIDTH; index += 1) {
    digits = String.fromCharCode(97 + (value % 26)) + digits;
    value = Math.floor(value / 26);
  }
  // A trailing "a" leaves no room to place a thread directly above this one.
  return `${LEADING_ORDER_TIER}${digits}n`;
}

type ActiveOrderRow = GroupedOrderRow & {
  readonly unsettledAt?: string | null | undefined;
  readonly activeOrderKey?: string | null | undefined;
  readonly activeOrderAt?: string | null | undefined;
};

/** How a shelf mode places Active threads. */
export interface ActiveOrder<T> {
  /** The sort key of an ungrouped thread. */
  readonly key: (thread: T) => string;
  /** The place a user gave this thread, or null when none still holds at `since`. */
  readonly arrangedKey: (thread: T, since: number) => string | null;
  /** When a group's first thread last returned, as seen when its group formed. */
  readonly originAt?: (thread: T, formation: GroupFormation) => number;
}

const ACTIVE_ORDER: ActiveOrder<ActiveOrderRow> = {
  key: activeThreadSortKey,
  arrangedKey: (thread) => thread.activeOrderKey ?? null,
};

// A first thread's return before its group formed supersedes a move saved before that return.
export function activeThreadPlacedAt<T extends ActiveOrderRow>(
  thread: T,
  order: ActiveOrder<T>,
  formation?: GroupFormation,
) {
  return Math.max(
    activeThreadAnchorTimestampMs(thread),
    formation === undefined ? 0 : (order.originAt?.(thread, formation) ?? 0),
  );
}

/**
 * Sort keys for the Active section. A group sits at its first thread's place and does not follow
 * its members' runs, or move when a member joins. Drop and move planners read these keys so that
 * they match the listed order. `context` adds the visible threads of other sections, so a member
 * that settles or snoozes still holds the group's place.
 */
export function activeSortKeys<T extends ActiveOrderRow>(
  threads: readonly T[],
  order: ActiveOrder<T> = ACTIVE_ORDER,
  context: readonly T[] = threads,
): Map<T, string> {
  const arranged = (thread: T, formation?: GroupFormation) =>
    order.arrangedKey(thread, activeThreadPlacedAt(thread, order, formation));
  const memberKeys = groupMemberKeys(
    threads,
    context,
    arranged,
    (thread, formation) =>
      arranged(thread, formation) ??
      activeOrderKeyAt(activeThreadPlacedAt(thread, order, formation)),
    // A key saved without a time came from before stamps; treat it as older than every member.
    (thread) => toSortableTimestamp(thread.activeOrderAt ?? undefined) ?? -Infinity,
  );
  return new Map(threads.map((thread) => [thread, memberKeys.get(thread) ?? order.key(thread)]));
}

export function sortActiveThreadsByOrderKey<T extends ActiveOrderRow>(
  threads: readonly T[],
  order?: ActiveOrder<T>,
  context?: readonly T[],
): T[] {
  if (threads.length < 2) return [...threads];
  const keys = activeSortKeys(threads, order, context);
  return [...threads].sort((left, right) => {
    const leftKey = keys.get(left)!;
    const rightKey = keys.get(right)!;
    return (
      (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0) ||
      // Equal positions belong to groups even when a different member moves to the front.
      (left.group?.id ?? "").localeCompare(right.group?.id ?? "") ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? "")
    );
  });
}

type WorkingSortInput = GroupedOrderRow & {
  readonly latestRun: { readonly requestedAt?: string | null | undefined } | null;
  readonly latestUserAuthoredMessageAt?: string | null | undefined;
};

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      (left.environmentId ?? "").localeCompare(right.environmentId ?? ""),
  );
}

type InboxOrderRow = ActiveOrderRow & {
  readonly groupOrigin?: OrchestrationV2ThreadShell["groupOrigin"];
  readonly latestRun: {
    readonly requestedAt?: string | null | undefined;
    readonly completedAt?: string | null | undefined;
  } | null;
};

const ORDER_CLOCK_SKEW_MS = 60_000;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const inboxKeys = new WeakMap<InboxOrderRow, { at: number | undefined; key: string }>();

function inboxThreadSortKey(thread: InboxOrderRow, observedReturnAt?: number): string {
  const cached = inboxKeys.get(thread);
  if (cached !== undefined && cached.at === observedReturnAt) return cached.key;
  const key = computeInboxThreadSortKey(thread, observedReturnAt);
  inboxKeys.set(thread, { at: observedReturnAt, key });
  return key;
}

function computeInboxThreadSortKey(thread: InboxOrderRow, observedReturnAt?: number): string {
  const returnedAt = Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
  );
  // The tracker drops an observed return when it sees a later move, so one still here is newer
  // than the move. Comparing it to the stamp would mix two clocks.
  return (
    (observedReturnAt === undefined ? arrangedInboxKey(thread, returnedAt) : null) ??
    activeOrderKeyAt(Math.max(returnedAt, observedReturnAt ?? 0))
  );
}

function arrangedInboxKey(thread: InboxOrderRow, returnedAt: number): string | null {
  const orderedAt = toSortableTimestamp(thread.activeOrderAt ?? undefined);
  // No stamp: saved before Working allowed moves, or by a server too old to stamp. Sort by return.
  if (thread.activeOrderKey == null || orderedAt === null || returnedAt > orderedAt) return null;
  // A midpoint above the first row can sort years into the future. A later return must beat it.
  // The margin keeps a drop above a fresh return in place when the two servers' clocks differ.
  const top = activeOrderKeyAt(orderedAt + ORDER_CLOCK_SKEW_MS);
  return thread.activeOrderKey < top ? top : thread.activeOrderKey;
}

/** Active order with the Working section on: a thread goes to the top when it returns. */
export function inboxActiveOrder<T extends InboxOrderRow>(
  observedReturnAt?: (thread: T) => number | undefined,
  originReturns?: Map<string, number>,
): ActiveOrder<T> {
  return {
    key: (thread) => inboxThreadSortKey(thread, observedReturnAt?.(thread)),
    arrangedKey: arrangedInboxKey,
    originAt: (thread, formation) => inboxOriginAt(thread, formation, originReturns),
  };
}

// Snapshots supply the return hidden by a later run or rollback. Single-thread updates can reuse
// what the client saw for this formation. Older servers fall back to formation time.
function inboxOriginAt(
  thread: InboxOrderRow,
  { formedAt, second }: GroupFormation,
  originReturns?: Map<string, number>,
): number {
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  const key = JSON.stringify([
    thread.environmentId,
    thread.id,
    second?.environmentId,
    second?.id,
    formedAt,
  ]);
  const origin = thread.groupOrigin;
  if (
    origin?.formedAt === formedAt &&
    (origin.secondThreadId === undefined ||
      (origin.secondThreadId === second?.id && thread.environmentId === second.environmentId))
  ) {
    originReturns?.set(key, origin.returnedAt);
    return origin.returnedAt;
  }
  // A linked member can move formation earlier. Prefer what we saw at that
  // cutoff, then a local return that had already occurred by then.
  if (origin && origin.returnedAt <= formedAt && formedAt < origin.formedAt) {
    const returnedAt = originReturns?.get(key) ?? origin.returnedAt;
    originReturns?.set(key, returnedAt);
    return returnedAt;
  }
  if (requestedAt > formedAt) return originReturns?.get(key) ?? formedAt;
  const returnedAt = groupReturnAt(formedAt, requestedAt, completedAt);
  if (formedAt !== Number.POSITIVE_INFINITY) originReturns?.set(key, returnedAt);
  return returnedAt;
}

// A run in progress at formation held its request position until it completed.
export function groupReturnAt(formedAt: number, requestedAt: number, completedAt: number) {
  return completedAt > formedAt ? requestedAt : Math.max(requestedAt, completedAt);
}
