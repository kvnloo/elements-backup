import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  hostOverrideEntryKey,
  type IdleCompactionMode,
  isManagedSettingPath,
  isModelSelectionSyncedSettingKey,
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  isProviderTextGenerationCapable,
  isSyncedServerSettingKey,
  type ManagedPolicySummary,
  type ModelSelection,
  type ModelSelectionSyncedSettingKey,
  parseSettingsSyncEntryKey,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ServerProvider,
  type ServerSettings,
  ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncEntry,
  type SettingsSyncStamp,
  SYNCED_SERVER_SETTING_KEYS,
  type SyncedServerSettingKey,
  textGeneratorForSelection,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readCustomModelEntries } from "./model.ts";

export interface SettingsSyncApplyOptions {
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly isModelAvailable?: (
    key: ModelSelectionSyncedSettingKey,
    selection: ModelSelection | null,
  ) => boolean;
}

export interface SyncedKeyState {
  readonly localOverride: boolean;
  readonly hasFleetValue: boolean;
  readonly fleetValue: unknown;
  readonly unapplied: boolean;
}

let cachedDecodePatchJson: ((input: unknown) => Option.Option<ServerSettingsPatch>) | undefined;
function getDecodePatchJson() {
  return (cachedDecodePatchJson ??= Schema.decodeUnknownOption(
    Schema.toCodecJson(ServerSettingsPatch),
  ));
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (
    left === null ||
    right === null ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  if (Array.isArray(left)) {
    const rightArr = right as ReadonlyArray<unknown>;
    if (left.length !== rightArr.length) return false;
    for (let i = 0; i < left.length; i += 1) {
      if (!jsonEqual(left[i], rightArr[i])) return false;
    }
    return true;
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    if (a[key] === undefined) continue;
    if (!Object.hasOwn(b, key) || !jsonEqual(a[key], b[key])) return false;
  }
  for (const key of Object.keys(b)) {
    if (b[key] === undefined) continue;
    if (!Object.hasOwn(a, key) || a[key] === undefined) return false;
  }
  return true;
}

function isValidDecodedValue(key: SyncedServerSettingKey, value: unknown): boolean {
  if (value === undefined) return false;
  if (key === "textGenerationModelSelection") {
    const sel = value as { readonly instanceId?: unknown; readonly model?: unknown };
    return typeof sel.instanceId === "string" && typeof sel.model === "string";
  }
  return true;
}

function decodeIncomingBatch(
  candidates: ReadonlyArray<readonly [SyncedServerSettingKey, unknown]>,
): ReadonlyMap<number, unknown> {
  const result = new Map<number, unknown>();
  if (candidates.length === 0) return result;
  const decode = getDecodePatchJson();
  // Fast path: validate all distinct keys in one schema pass; fall back per-entry only if any key fails.
  const byKey = new Map<SyncedServerSettingKey, number[]>();
  const batchObj: Record<string, unknown> = {};
  let hasDuplicateKeys = false;
  for (let i = 0; i < candidates.length; i += 1) {
    const [key, raw] = candidates[i]!;
    if (byKey.has(key)) {
      hasDuplicateKeys = true;
      break;
    }
    byKey.set(key, [i]);
    batchObj[key] = raw;
  }
  if (!hasDuplicateKeys) {
    const decoded = decode(batchObj);
    if (Option.isSome(decoded)) {
      for (let i = 0; i < candidates.length; i += 1) {
        const [key] = candidates[i]!;
        const value = decoded.value[key];
        if (isValidDecodedValue(key, value)) result.set(i, value);
      }
      return result;
    }
  }
  for (let i = 0; i < candidates.length; i += 1) {
    const [key, raw] = candidates[i]!;
    const decoded = decode({ [key]: raw });
    if (Option.isSome(decoded) && isValidDecodedValue(key, decoded.value[key])) {
      result.set(i, decoded.value[key]);
    }
  }
  return result;
}

function defaultValueFor(key: SyncedServerSettingKey): unknown {
  return key === "idleCompaction"
    ? globalIdleCompaction(DEFAULT_SERVER_SETTINGS)
    : DEFAULT_SERVER_SETTINGS[key];
}

function readValue(settings: ServerSettings, key: SyncedServerSettingKey): unknown {
  return key === "idleCompaction" ? globalIdleCompaction(settings) : settings[key];
}

function applyValue(
  settings: ServerSettings,
  key: SyncedServerSettingKey,
  value: unknown,
): ServerSettings {
  return key === "idleCompaction"
    ? withIdleCompaction(settings, value as IdleCompactionMode)
    : { ...settings, [key]: value };
}

function normalizeEntry(entry: SettingsSyncEntry): SettingsSyncEntry {
  return entry.cleared === true
    ? { value: null, cleared: true, stamp: entry.stamp }
    : { value: entry.value, stamp: entry.stamp };
}

function activeHostOverride(
  entries: SettingsSyncEntries,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
): SettingsSyncEntry | undefined {
  const hostKey = hostOverrideEntryKey(selfEnvId, key);
  const entry = Object.hasOwn(entries, hostKey) ? entries[hostKey] : undefined;
  return entry !== undefined && entry.cleared !== true ? entry : undefined;
}

function desiredEntryFor(
  entries: SettingsSyncEntries,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
): SettingsSyncEntry | undefined {
  const hostEntry = activeHostOverride(entries, selfEnvId, key);
  if (hostEntry !== undefined) return hostEntry;
  const defaultEntry = Object.hasOwn(entries, key) ? entries[key] : undefined;
  return defaultEntry !== undefined && defaultEntry.cleared !== true ? defaultEntry : undefined;
}

/** Strict total order on HLC stamps: wall ms, then logical counter, then environment id. */
export function compareSettingsSyncStamps(a: SettingsSyncStamp, b: SettingsSyncStamp): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.counter !== b.counter) return a.counter - b.counter;
  return a.envId === b.envId ? 0 : a.envId < b.envId ? -1 : 1;
}

function createStampGenerator(
  entries: SettingsSyncEntries,
  nowMs: number,
  envId: EnvironmentId,
): () => SettingsSyncStamp {
  let maxMs = 0;
  let maxCounter = 0;
  for (const entry of Object.values(entries)) {
    if (entry.stamp.ms === 0) continue;
    if (entry.stamp.ms > maxMs) {
      maxMs = entry.stamp.ms;
      maxCounter = entry.stamp.counter;
    } else if (entry.stamp.ms === maxMs && entry.stamp.counter > maxCounter) {
      maxCounter = entry.stamp.counter;
    }
  }
  const physical = Math.max(1, Math.floor(nowMs));
  return () => {
    if (physical > maxMs) {
      maxMs = physical;
      maxCounter = 0;
    } else {
      maxCounter += 1;
    }
    return { ms: maxMs, counter: maxCounter, envId };
  };
}

/** Produces a strictly greater HLC stamp derived from the max observed stamp in `entries`. */
export function advanceSettingsSyncStamp(
  entries: SettingsSyncEntries,
  nowMs: number,
  envId: EnvironmentId,
): SettingsSyncStamp {
  return createStampGenerator(entries, nowMs, envId)();
}

/** Fast structural comparison of two replicated maps (ignoring known local/malformed keys). */
export function sameSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): boolean {
  if (left === right) return true;
  let leftCount = 0;
  for (const [key, a] of Object.entries(left)) {
    if (parseSettingsSyncEntryKey(key) === null) continue;
    leftCount += 1;
    const b = Object.hasOwn(right, key) ? right[key] : undefined;
    if (b === undefined) return false;
    if (
      compareSettingsSyncStamps(a.stamp, b.stamp) !== 0 ||
      Boolean(a.cleared) !== Boolean(b.cleared) ||
      !jsonEqual(a.cleared === true ? null : a.value, b.cleared === true ? null : b.value)
    ) {
      return false;
    }
  }
  let rightCount = 0;
  for (const key of Object.keys(right)) {
    if (parseSettingsSyncEntryKey(key) !== null) rightCount += 1;
  }
  return leftCount === rightCount;
}

/** Pure LWW-Element-Map merge; commutative, associative, idempotent, with opaque future-key passthrough. */
export function mergeSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): SettingsSyncEntries {
  const merged: Record<string, SettingsSyncEntry> = {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (parseSettingsSyncEntryKey(key) === null) continue;
    const a = Object.hasOwn(left, key) ? left[key] : undefined;
    const b = Object.hasOwn(right, key) ? right[key] : undefined;
    if (a === undefined && b === undefined) continue;
    merged[key] = normalizeEntry(
      a === undefined
        ? b!
        : b === undefined
          ? a
          : compareSettingsSyncStamps(b.stamp, a.stamp) > 0
            ? b
            : a,
    );
  }
  return merged;
}

/** Synced keys whose values are directly or indirectly modified by `patch`. */
export function touchedSyncedKeysForPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<SyncedServerSettingKey> {
  const touched = new Set<SyncedServerSettingKey>();
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && isSyncedServerSettingKey(key)) touched.add(key);
  }
  if (patch.compactIdleThreads !== undefined) touched.add("idleCompaction");
  return [...touched];
}

/** O(1) per-key sync view for React rows and inheritance popovers (zero full-key scans). */
export function getSyncedKeyState(
  settings: ServerSettings,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
  managedPolicy?: ManagedPolicySummary,
): SyncedKeyState {
  const entries = settings.syncedSettings;
  const hostEntry = activeHostOverride(entries, selfEnvId, key);
  const defaultEntry = Object.hasOwn(entries, key) ? entries[key] : undefined;
  const hasFleetValue = defaultEntry !== undefined && defaultEntry.cleared !== true;
  const locked = managedPolicy !== undefined && isManagedSettingPath(managedPolicy, key);
  return {
    localOverride: hostEntry !== undefined,
    hasFleetValue,
    fleetValue: hasFleetValue ? defaultEntry.value : undefined,
    unapplied: !locked && settings.deferredSyncedKeys.includes(key),
  };
}

/**
 * Reconciles `settings.json` read from disk against `settings.syncedSettings`.
 * First boot seeds pre-upgrade custom values at `ms = 0`; later hand-edits receive fresh HLC stamps.
 */
export function reconcileDiskSyncedSettings(input: {
  readonly settings: ServerSettings;
  readonly previousSettings: ServerSettings | null;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly legacyOriginatedKeys?: Set<SyncedServerSettingKey>;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  const entries: Record<string, SettingsSyncEntry> = {};
  const deferred = new Set(input.settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  let changed = deferred.size !== input.settings.deferredSyncedKeys.length;

  for (const [key, entry] of Object.entries(input.settings.syncedSettings)) {
    if (parseSettingsSyncEntryKey(key) === null) {
      changed = true;
      continue;
    }
    entries[key] = normalizeEntry(entry);
    if (
      input.legacyOriginatedKeys !== undefined &&
      isSyncedServerSettingKey(key) &&
      entry.stamp.ms === 0 &&
      entry.stamp.envId === input.envId &&
      activeHostOverride(entries, input.envId, key) === undefined
    ) {
      input.legacyOriginatedKeys.add(key);
    }
  }

  const nextStamp = createStampGenerator(entries, input.nowMs, input.envId);
  const hadExistingEntries = Object.keys(entries).length > 0;
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    if (input.isKeyLocked?.(key) === true) continue;
    const diskValue = readValue(input.settings, key);
    if (input.previousSettings !== null) {
      if (jsonEqual(diskValue, readValue(input.previousSettings, key))) continue;
      input.legacyOriginatedKeys?.delete(key);
      deferred.delete(key);
      const targetKey =
        activeHostOverride(entries, input.envId, key) !== undefined
          ? hostOverrideEntryKey(input.envId, key)
          : key;
      entries[targetKey] = { value: diskValue, stamp: nextStamp() };
      changed = true;
      continue;
    }

    if (!hadExistingEntries) {
      if (!jsonEqual(diskValue, defaultValueFor(key))) {
        entries[key] = { value: diskValue, stamp: { ms: 0, counter: 0, envId: input.envId } };
        input.legacyOriginatedKeys?.add(key);
        changed = true;
      }
      continue;
    }

    // Only skip keys explicitly marked deferred (unavailable model); real offline hand-edits still stamp.
    if (deferred.has(key)) continue;
    const desired = desiredEntryFor(entries, input.envId, key);
    const expected = desired !== undefined ? desired.value : defaultValueFor(key);
    if (!jsonEqual(diskValue, expected)) {
      input.legacyOriginatedKeys?.delete(key);
      const targetKey =
        activeHostOverride(entries, input.envId, key) !== undefined
          ? hostOverrideEntryKey(input.envId, key)
          : key;
      entries[targetKey] = { value: diskValue, stamp: nextStamp() };
      changed = true;
    }
  }

  return changed
    ? {
        settings: {
          ...input.settings,
          syncedSettings: entries,
          deferredSyncedKeys: [...deferred].sort(),
        },
        changed: true,
      }
    : { settings: input.settings, changed: false };
}

function applyDesiredValues(input: {
  readonly selfEnvId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly entries: SettingsSyncEntries;
  readonly keys: ReadonlyArray<SyncedServerSettingKey>;
  readonly fallbackToCodeDefault?: ReadonlySet<SyncedServerSettingKey>;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): {
  readonly settings: ServerSettings;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
  readonly deferredChanged: boolean;
} {
  let settings = input.settings;
  const appliedKeys: SyncedServerSettingKey[] = [];
  const deferred = new Set(input.settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  let deferredChanged = false;

  for (const key of input.keys) {
    if (input.options?.isKeyLocked?.(key) === true) continue;
    const desired = desiredEntryFor(input.entries, input.selfEnvId, key);
    let candidate: unknown;
    if (desired !== undefined) {
      candidate = desired.value;
    } else if (input.fallbackToCodeDefault?.has(key) === true) {
      candidate = defaultValueFor(key);
    } else {
      continue;
    }

    if (
      isModelSelectionSyncedSettingKey(key) &&
      candidate !== null &&
      input.options?.isModelAvailable?.(key, candidate as ModelSelection) === false
    ) {
      if (!jsonEqual(readValue(settings, key), candidate) && !deferred.has(key)) {
        deferred.add(key);
        deferredChanged = true;
      }
      continue;
    }
    if (deferred.delete(key)) deferredChanged = true;
    if (!jsonEqual(readValue(settings, key), candidate)) {
      settings = applyValue(settings, key, candidate);
      appliedKeys.push(key);
    }
  }
  if (deferredChanged) {
    settings = { ...settings, deferredSyncedKeys: [...deferred].sort() };
  }
  return { settings, appliedKeys, deferredChanged };
}

/**
 * Server-authoritative write rule: plain writes stamp the fleet default without clobbering a pinned
 * host override; `settingsSyncLocalOverrides` pins (`true`) or tombstones/rejoins (`false`).
 */
export function applyLocalPatchToSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly previousSettings: ServerSettings;
  readonly nextSettings: ServerSettings;
  readonly patch: ServerSettingsPatch;
  readonly nowMs: number;
  readonly legacyOriginatedKeys?: Set<SyncedServerSettingKey>;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): ServerSettings {
  if (!input.nextSettings.syncSettingsEnabled) return input.nextSettings;

  const entries: Record<string, SettingsSyncEntry> = { ...input.previousSettings.syncedSettings };
  let settings = input.nextSettings;
  const touched = new Set(touchedSyncedKeysForPatch(input.patch));
  const overrides = input.patch.settingsSyncLocalOverrides ?? {};
  const affected = new Set<SyncedServerSettingKey>(touched);
  for (const key of Object.keys(overrides)) {
    if (isSyncedServerSettingKey(key)) affected.add(key);
  }
  if (affected.size === 0) return settings;

  const nextStamp = createStampGenerator(entries, input.nowMs, input.selfEnvId);
  const deferred = new Set(settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  let entriesChanged = false;
  let deferredChanged = false;

  for (const key of affected) {
    if (input.options?.isKeyLocked?.(key) === true) continue;
    input.legacyOriginatedKeys?.delete(key);

    const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
    const wasPinned = activeHostOverride(entries, input.selfEnvId, key) !== undefined;
    const intent = Object.hasOwn(overrides, key) ? overrides[key] : undefined;

    if (intent === true) {
      entries[hostKey] = { value: readValue(settings, key), stamp: nextStamp() };
      entriesChanged = true;
      if (deferred.delete(key)) deferredChanged = true;
    } else if (intent === false) {
      if (wasPinned) {
        entries[hostKey] = { value: null, cleared: true, stamp: nextStamp() };
        entriesChanged = true;
      }
      if (touched.has(key)) {
        entries[key] = { value: readValue(settings, key), stamp: nextStamp() };
        entriesChanged = true;
        if (deferred.delete(key)) deferredChanged = true;
      } else {
        const applied = applyDesiredValues({
          selfEnvId: input.selfEnvId,
          settings: deferredChanged
            ? { ...settings, deferredSyncedKeys: [...deferred].sort() }
            : settings,
          entries,
          keys: [key],
          fallbackToCodeDefault: new Set([key]),
          options: input.options,
        });
        settings = applied.settings;
        deferred.clear();
        for (const k of settings.deferredSyncedKeys) {
          if (isSyncedServerSettingKey(k)) deferred.add(k);
        }
        deferredChanged = false;
      }
    } else {
      entries[key] = { value: readValue(settings, key), stamp: nextStamp() };
      entriesChanged = true;
      if (wasPinned) {
        settings = applyValue(settings, key, readValue(input.previousSettings, key));
      } else if (deferred.delete(key)) {
        deferredChanged = true;
      }
    }
  }

  if (deferredChanged) {
    settings = { ...settings, deferredSyncedKeys: [...deferred].sort() };
  }
  return entriesChanged ? { ...settings, syncedSettings: entries } : settings;
}

/**
 * Merges incoming LWW entries into `currentSettings.syncedSettings` and applies eligible values,
 * preserving host overrides, unknown future keys, policy locks, unavailable models, and `ms === 0` collisions.
 */
export function mergeIncomingSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly currentSettings: ServerSettings;
  readonly incomingEntries: SettingsSyncEntries;
  readonly legacyOriginatedKeys?: Set<SyncedServerSettingKey>;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  if (!input.currentSettings.syncSettingsEnabled) {
    return { settings: input.currentSettings, changed: false };
  }

  const entries: Record<string, SettingsSyncEntry> = { ...input.currentSettings.syncedSettings };
  let entriesChanged = false;
  const keysToApply = new Set<SyncedServerSettingKey>(
    input.currentSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey),
  );
  const clearedSelfKeys = new Set<SyncedServerSettingKey>();

  // Filter winning entries first so schema validation runs once and only on newly winning known values.
  const toDecode: Array<readonly [SyncedServerSettingKey, unknown]> = [];
  const pendingWinning: Array<{
    readonly rawKey: string;
    readonly parsed: NonNullable<ReturnType<typeof parseSettingsSyncEntryKey>>;
    readonly incoming: SettingsSyncEntry;
    readonly decodeIndex: number;
  }> = [];

  for (const [rawKey, incoming] of Object.entries(input.incomingEntries)) {
    const parsed = parseSettingsSyncEntryKey(rawKey);
    if (parsed === null) continue;
    const existing = Object.hasOwn(entries, rawKey) ? entries[rawKey] : undefined;
    if (existing !== undefined && compareSettingsSyncStamps(incoming.stamp, existing.stamp) <= 0) {
      continue;
    }
    let decodeIndex = -1;
    if (parsed.kind === "default") {
      decodeIndex = toDecode.length;
      toDecode.push([parsed.key, incoming.value]);
    } else if (
      parsed.kind === "hostOverride" &&
      isSyncedServerSettingKey(parsed.key) &&
      incoming.cleared !== true
    ) {
      decodeIndex = toDecode.length;
      toDecode.push([parsed.key, incoming.value]);
    }
    pendingWinning.push({ rawKey, parsed, incoming, decodeIndex });
  }

  const decodedValues = decodeIncomingBatch(toDecode);

  for (const { rawKey, parsed, incoming, decodeIndex } of pendingWinning) {
    let normalized: SettingsSyncEntry;
    if (decodeIndex >= 0) {
      if (!decodedValues.has(decodeIndex)) continue;
      normalized = { value: decodedValues.get(decodeIndex), stamp: incoming.stamp };
    } else if (parsed.kind === "hostOverride" && incoming.cleared === true) {
      normalized = { value: null, cleared: true, stamp: incoming.stamp };
    } else {
      normalized = normalizeEntry(incoming);
    }

    const existing = Object.hasOwn(entries, rawKey) ? entries[rawKey] : undefined;
    if (parsed.kind === "default") {
      const key = parsed.key;
      const isOwnLegacy =
        (existing !== undefined &&
          existing.stamp.ms === 0 &&
          existing.stamp.envId === input.selfEnvId) ||
        input.legacyOriginatedKeys?.has(key) === true;
      const isLegacyCollision =
        incoming.stamp.ms === 0 &&
        incoming.stamp.envId !== input.selfEnvId &&
        isOwnLegacy &&
        activeHostOverride(entries, input.selfEnvId, key) === undefined &&
        !jsonEqual(readValue(input.currentSettings, key), normalized.value);

      entries[key] = normalized;
      entriesChanged = true;

      if (isLegacyCollision) {
        entries[hostOverrideEntryKey(input.selfEnvId, key)] = {
          value: readValue(input.currentSettings, key),
          stamp: { ms: 0, counter: 0, envId: input.selfEnvId },
        };
        input.legacyOriginatedKeys?.delete(key);
      } else {
        if (incoming.stamp.ms > 0) input.legacyOriginatedKeys?.delete(key);
        keysToApply.add(key);
      }
    } else {
      entries[rawKey] = normalized;
      entriesChanged = true;
      if (
        parsed.kind === "hostOverride" &&
        parsed.envId === input.selfEnvId &&
        isSyncedServerSettingKey(parsed.key)
      ) {
        input.legacyOriginatedKeys?.delete(parsed.key);
        keysToApply.add(parsed.key);
        if (normalized.cleared === true) clearedSelfKeys.add(parsed.key);
      }
    }
  }

  const applied = applyDesiredValues({
    selfEnvId: input.selfEnvId,
    settings: input.currentSettings,
    entries,
    keys: [...keysToApply],
    fallbackToCodeDefault: clearedSelfKeys,
    options: input.options,
  });

  if (!entriesChanged && applied.appliedKeys.length === 0 && !applied.deferredChanged) {
    return { settings: input.currentSettings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...applied.settings, syncedSettings: entries } : applied.settings,
    changed: true,
  };
}

/** O(1) fast-path re-apply for deferred model selections once providers/generators become ready. */
export function reapplyPendingSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly currentSettings: ServerSettings;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): {
  readonly settings: ServerSettings;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
} {
  if (
    !input.currentSettings.syncSettingsEnabled ||
    input.currentSettings.deferredSyncedKeys.length === 0
  ) {
    return { settings: input.currentSettings, appliedKeys: [] };
  }
  const deferredKeys = input.currentSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey);
  const fallbackKeys = new Set<SyncedServerSettingKey>();
  for (const key of deferredKeys) {
    const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
    if (input.currentSettings.syncedSettings[hostKey]?.cleared === true) {
      fallbackKeys.add(key);
    }
  }
  return applyDesiredValues({
    selfEnvId: input.selfEnvId,
    settings: input.currentSettings,
    entries: input.currentSettings.syncedSettings,
    keys: deferredKeys,
    fallbackToCodeDefault: fallbackKeys,
    options: input.options,
  });
}

/** Checks whether `selection` can run on an environment given its settings and live provider snapshots. */
export function isSyncedModelAvailableOnEnvironment(
  key: ModelSelectionSyncedSettingKey,
  selection: ModelSelection | null,
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
): boolean {
  if (selection === null) return true;
  const textGeneration =
    key === "textGenerationModelSelection" ||
    key === "sourceControlWriterModelSelection" ||
    key === "speechPostProcessingModelSelection" ||
    key === "reviewGuideModelSelection";
  const requireCheckoutInvestigation = key === "reviewGuideModelSelection";

  const generator = textGeneratorForSelection(settings, selection.instanceId);
  if (generator !== undefined) {
    return textGeneration && !requireCheckoutInvestigation && generator.enabled;
  }

  if (providers === undefined) {
    return textGeneration
      ? resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId)
      : resolveProjectProviderInstanceEnabled(settings, null, selection.instanceId);
  }

  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (
    provider === undefined ||
    !provider.enabled ||
    !isProviderAvailable(provider) ||
    !resolveProjectProviderInstanceEnabled(settings, null, selection.instanceId)
  ) {
    return false;
  }
  if (textGeneration && !isProviderTextGenerationCapable(provider)) return false;
  if (requireCheckoutInvestigation && !isProviderCheckoutInvestigationCapable(provider)) {
    return false;
  }
  if (provider.models.length === 0 && provider.modelsIncomplete === true) return true;

  const instanceConfig = settings.providerInstances[selection.instanceId]?.config as
    | { readonly customModels?: unknown }
    | undefined;
  if (
    readCustomModelEntries(instanceConfig?.customModels).some((m) => m.slug === selection.model)
  ) {
    return true;
  }
  return provider.models.some(
    (model) =>
      (model.slug === selection.model || model.aliases?.includes(selection.model) === true) &&
      (!textGeneration || model.supportsTextGeneration !== false),
  );
}
