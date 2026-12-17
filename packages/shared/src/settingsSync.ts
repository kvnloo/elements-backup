import {
  canonicalJsonDigest,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  IdleCompactionMode,
  isModelSelectionSyncedSettingKey,
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  isProviderTextGenerationCapable,
  isSyncedServerSettingKey,
  type ModelSelection,
  type ModelSelectionSyncedSettingKey,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  SettingsSyncEntries,
  type SettingsSyncEntry,
  type SettingsSyncSnapshot,
  type SettingsSyncStamp,
  type SettingsSyncSummary,
  SYNCED_SERVER_SETTING_KEYS,
  type SyncedServerSettingKey,
  textGeneratorForSelection,
  ThreadEnvMode,
  withIdleCompaction,
  WorktreeSubmodules,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readCustomModelEntries } from "./model.ts";

export const SettingsSyncClock = Schema.Struct({
  ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  counter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type SettingsSyncClock = typeof SettingsSyncClock.Type;

export const PersistedSettingsSyncState = Schema.Struct({
  version: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
  clock: SettingsSyncClock.pipe(Schema.withDecodingDefault(Effect.succeed({ ms: 0, counter: 0 }))),
  entries: SettingsSyncEntries.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  localOverrides: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  trackedKeys: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  lastDiskValues: Schema.Record(Schema.String, Schema.Unknown).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type PersistedSettingsSyncState = typeof PersistedSettingsSyncState.Type;

const SYNCED_FIELD_JSON_CODECS: ReadonlyMap<
  SyncedServerSettingKey,
  {
    readonly encode: (value: unknown) => unknown;
    readonly decode: (raw: unknown) => Option.Option<unknown>;
  }
> = new Map(
  SYNCED_SERVER_SETTING_KEYS.map((key) => {
    const fieldSchema: Schema.Top =
      key === "idleCompaction"
        ? IdleCompactionMode
        : key === "defaultThreadEnvMode"
          ? Schema.NullOr(ThreadEnvMode)
          : key === "worktreeSubmodules"
            ? Schema.NullOr(WorktreeSubmodules)
            : key === "hiddenThreadTags"
              ? Schema.Array(Schema.String)
              : (ServerSettings.fields[key] as Schema.Top);
    const jsonCodec = Schema.toCodecJson(fieldSchema as Schema.Codec<unknown, unknown>);
    const encodeSync = Schema.encodeUnknownSync(jsonCodec);
    const decodeOption = Schema.decodeUnknownOption(jsonCodec);
    return [key, { encode: encodeSync, decode: decodeOption }] as const;
  }),
);

function encodeSyncedSettingValue(key: SyncedServerSettingKey, value: unknown): unknown {
  const codec = SYNCED_FIELD_JSON_CODECS.get(key);
  return codec ? codec.encode(value) : value;
}

function decodeSyncedSettingValue(
  key: SyncedServerSettingKey,
  raw: unknown,
): Option.Option<unknown> {
  const codec = SYNCED_FIELD_JSON_CODECS.get(key);
  return codec ? codec.decode(raw) : Option.none();
}

function defaultSyncedSettingValue(key: SyncedServerSettingKey): unknown {
  return key === "idleCompaction"
    ? globalIdleCompaction(DEFAULT_SERVER_SETTINGS)
    : DEFAULT_SERVER_SETTINGS[key];
}

function readSyncedSettingValue(settings: ServerSettings, key: SyncedServerSettingKey): unknown {
  return key === "idleCompaction" ? globalIdleCompaction(settings) : settings[key];
}

function applySyncedSettingValue(
  settings: ServerSettings,
  key: SyncedServerSettingKey,
  value: unknown,
): ServerSettings {
  if (key === "idleCompaction") {
    return withIdleCompaction(settings, value as IdleCompactionMode);
  }
  return { ...settings, [key]: value };
}

function sameSyncedSettingValue(
  key: SyncedServerSettingKey,
  left: unknown,
  right: unknown,
): boolean {
  return (
    canonicalJsonDigest(encodeSyncedSettingValue(key, left)) ===
    canonicalJsonDigest(encodeSyncedSettingValue(key, right))
  );
}

/** Strict total order on HLC stamps: wall ms, then logical counter, then environment id. */
export function compareSettingsSyncStamps(a: SettingsSyncStamp, b: SettingsSyncStamp): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.counter !== b.counter) return a.counter - b.counter;
  if (a.envId !== b.envId) return a.envId < b.envId ? -1 : 1;
  return 0;
}

/** Idempotently advances local HLC state to at least the observed remote stamp (ignoring legacy 0). */
export function observeSettingsSyncStamp(
  clock: SettingsSyncClock,
  stamp: SettingsSyncStamp,
): SettingsSyncClock {
  if (stamp.ms === 0) return clock;
  if (stamp.ms > clock.ms) return { ms: stamp.ms, counter: stamp.counter };
  if (stamp.ms === clock.ms && stamp.counter > clock.counter) {
    return { ms: clock.ms, counter: stamp.counter };
  }
  return clock;
}

/** Produces a strictly greater stamp for a new local write, never moving backwards on clock skew. */
export function advanceSettingsSyncClock(
  clock: SettingsSyncClock,
  nowMs: number,
  envId: EnvironmentId,
): { readonly clock: SettingsSyncClock; readonly stamp: SettingsSyncStamp } {
  // Real writes always use ms >= 1 so they strictly outrank ms === 0 legacy upgrade seeds.
  const physical = Math.max(1, Math.floor(nowMs));
  const nextClock: SettingsSyncClock =
    physical > clock.ms
      ? { ms: physical, counter: 0 }
      : { ms: clock.ms, counter: clock.counter + 1 };
  return {
    clock: nextClock,
    stamp: { ms: nextClock.ms, counter: nextClock.counter, envId },
  };
}

/** Deterministic digest over the allowlisted stamped entries only (local overrides excluded). */
export function computeSettingsSyncDigest(entries: SettingsSyncEntries): string {
  const normalized: Record<string, SettingsSyncEntry> = {};
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    const entry = Object.hasOwn(entries, key) ? entries[key] : undefined;
    if (entry !== undefined) {
      normalized[key] = entry;
    }
  }
  return canonicalJsonDigest(normalized);
}

/** Pure LWW-Element-Map merge of two stamped maps; commutative, associative, and idempotent. */
export function mergeSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): SettingsSyncEntries {
  const merged: Record<string, SettingsSyncEntry> = {};
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    const a = Object.hasOwn(left, key) ? left[key] : undefined;
    const b = Object.hasOwn(right, key) ? right[key] : undefined;
    if (a === undefined && b === undefined) continue;
    if (a === undefined) {
      merged[key] = b!;
    } else if (b === undefined) {
      merged[key] = a;
    } else {
      merged[key] = compareSettingsSyncStamps(b.stamp, a.stamp) > 0 ? b : a;
    }
  }
  return merged;
}

export function buildSettingsSyncSummary(state: PersistedSettingsSyncState): SettingsSyncSummary {
  const localOverrides = [...new Set(state.localOverrides.filter(isSyncedServerSettingKey))].sort();
  const overriddenSyncedValues: Record<string, unknown> = {};
  for (const key of localOverrides) {
    const entry = Object.hasOwn(state.entries, key) ? state.entries[key] : undefined;
    if (entry !== undefined) {
      overriddenSyncedValues[key] = entry.value;
    }
  }
  return {
    digest: computeSettingsSyncDigest(state.entries),
    localOverrides,
    ...(Object.keys(overriddenSyncedValues).length > 0 ? { overriddenSyncedValues } : {}),
  };
}

export function buildSettingsSyncSnapshot(state: PersistedSettingsSyncState): SettingsSyncSnapshot {
  const entries: Record<string, SettingsSyncEntry> = {};
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    const entry = Object.hasOwn(state.entries, key) ? state.entries[key] : undefined;
    if (entry !== undefined) {
      entries[key] = entry;
    }
  }
  return {
    digest: computeSettingsSyncDigest(entries),
    entries,
    localOverrides: [...new Set(state.localOverrides.filter(isSyncedServerSettingKey))].sort(),
  };
}

/** Synced keys whose values are directly or indirectly modified by `patch`. */
export function touchedSyncedKeysForPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<SyncedServerSettingKey> {
  const touched = new Set<SyncedServerSettingKey>();
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && isSyncedServerSettingKey(key)) {
      touched.add(key);
    }
  }
  if (
    patch.setModelFavorites !== undefined ||
    patch.migrateModelPreferences?.favorites !== undefined
  ) {
    touched.add("favorites");
  }
  if (
    patch.setModelsHidden !== undefined ||
    patch.setProviderModelOrder !== undefined ||
    patch.migrateModelPreferences?.providerModelPreferences !== undefined
  ) {
    touched.add("providerModelPreferences");
  }
  if (patch.compactIdleThreads !== undefined) {
    touched.add("idleCompaction");
  }
  return [...touched];
}

export function createInitialSettingsSyncState(
  diskSettings: ServerSettings,
  envId: EnvironmentId,
): PersistedSettingsSyncState {
  const entries: Record<string, SettingsSyncEntry> = {};
  const lastDiskValues: Record<string, unknown> = {};
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    const currentValue = readSyncedSettingValue(diskSettings, key);
    const encoded = encodeSyncedSettingValue(key, currentValue);
    lastDiskValues[key] = encoded;
    if (!sameSyncedSettingValue(key, currentValue, defaultSyncedSettingValue(key))) {
      // Seed pre-existing custom values with ms=0 so default machines adopt them without clobbering another custom machine.
      entries[key] = {
        value: encoded,
        stamp: { ms: 0, counter: 0, envId },
      };
    }
  }
  return {
    version: 1,
    clock: { ms: 0, counter: 0 },
    entries,
    localOverrides: [],
    trackedKeys: [...SYNCED_SERVER_SETTING_KEYS],
    lastDiskValues,
  };
}

/**
 * Reconciles `settings.json` read from disk against persisted sync metadata.
 * Newly allowlisted non-default keys get a legacy seed (`ms = 0`); hand-edits to already tracked
 * keys get a fresh HLC write stamp (unless the key is pinned as a local override).
 */
export function reconcileDiskSettingsWithSyncState(input: {
  readonly state: PersistedSettingsSyncState | null;
  readonly diskSettings: ServerSettings;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
}): { readonly state: PersistedSettingsSyncState; readonly changed: boolean } {
  if (input.state === null) {
    return {
      state: createInitialSettingsSyncState(input.diskSettings, input.envId),
      changed: true,
    };
  }
  let clock = input.state.clock;
  const entries: Record<string, SettingsSyncEntry> = { ...input.state.entries };
  const localOverrides = new Set(input.state.localOverrides.filter(isSyncedServerSettingKey));
  const trackedKeys = new Set(input.state.trackedKeys);
  const lastDiskValues: Record<string, unknown> = { ...input.state.lastDiskValues };
  let changed = false;

  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    const currentValue = readSyncedSettingValue(input.diskSettings, key);
    const encodedCurrent = encodeSyncedSettingValue(key, currentValue);
    if (!trackedKeys.has(key)) {
      trackedKeys.add(key);
      lastDiskValues[key] = encodedCurrent;
      changed = true;
      if (
        !Object.hasOwn(entries, key) &&
        !sameSyncedSettingValue(key, currentValue, defaultSyncedSettingValue(key))
      ) {
        entries[key] = {
          value: encodedCurrent,
          stamp: { ms: 0, counter: 0, envId: input.envId },
        };
      }
      continue;
    }

    const previousRaw = Object.hasOwn(lastDiskValues, key)
      ? lastDiskValues[key]
      : Object.hasOwn(entries, key)
        ? entries[key]!.value
        : encodeSyncedSettingValue(key, defaultSyncedSettingValue(key));
    if (canonicalJsonDigest(encodedCurrent) !== canonicalJsonDigest(previousRaw)) {
      lastDiskValues[key] = encodedCurrent;
      changed = true;
      if (!localOverrides.has(key)) {
        const advanced = advanceSettingsSyncClock(clock, input.nowMs, input.envId);
        clock = advanced.clock;
        entries[key] = { value: encodedCurrent, stamp: advanced.stamp };
      }
    }
  }

  if (!changed) {
    return { state: input.state, changed: false };
  }
  return {
    state: {
      version: 1,
      clock,
      entries,
      localOverrides: [...localOverrides].sort(),
      trackedKeys: [...trackedKeys].sort(),
      lastDiskValues,
    },
    changed: true,
  };
}

export interface SettingsSyncApplyOptions {
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly isModelAvailable?: (
    key: ModelSelectionSyncedSettingKey,
    selection: ModelSelection | null,
  ) => boolean;
}

/**
 * Updates sync state for a local `updateSettings` call, handling `settingsSyncLocalOverrides`
 * toggles and stamping every touched non-overridden synced key (including resets to default).
 */
export function recordLocalSettingsPatchInSyncState(input: {
  readonly state: PersistedSettingsSyncState;
  readonly patch: ServerSettingsPatch;
  readonly nextSettings: ServerSettings;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
  readonly options?: SettingsSyncApplyOptions;
}): {
  readonly state: PersistedSettingsSyncState;
  readonly settings: ServerSettings;
  readonly syncChanged: boolean;
} {
  let clock = input.state.clock;
  const entries: Record<string, SettingsSyncEntry> = { ...input.state.entries };
  const localOverrides = new Set(input.state.localOverrides.filter(isSyncedServerSettingKey));
  const lastDiskValues: Record<string, unknown> = { ...input.state.lastDiskValues };
  let settings = input.nextSettings;
  let syncChanged = false;

  const touchedKeys = new Set(touchedSyncedKeysForPatch(input.patch));

  if (input.patch.settingsSyncLocalOverrides !== undefined) {
    for (const [rawKey, keepLocal] of Object.entries(input.patch.settingsSyncLocalOverrides)) {
      if (!isSyncedServerSettingKey(rawKey)) continue;
      if (keepLocal) {
        if (!localOverrides.has(rawKey)) {
          localOverrides.add(rawKey);
          syncChanged = true;
        }
      } else if (localOverrides.has(rawKey)) {
        localOverrides.delete(rawKey);
        syncChanged = true;
        // Rejoining sync without a simultaneous explicit write immediately adopts the shared value.
        if (!touchedKeys.has(rawKey) && input.options?.isKeyLocked?.(rawKey) !== true) {
          const sharedEntry = Object.hasOwn(entries, rawKey) ? entries[rawKey] : undefined;
          const decodedShared =
            sharedEntry !== undefined
              ? decodeSyncedSettingValue(rawKey, sharedEntry.value)
              : Option.some(defaultSyncedSettingValue(rawKey));
          if (Option.isSome(decodedShared)) {
            const candidate = decodedShared.value;
            const modelAllowed =
              !isModelSelectionSyncedSettingKey(rawKey) ||
              candidate === null ||
              input.options?.isModelAvailable?.(rawKey, candidate as ModelSelection) !== false;
            if (modelAllowed) {
              settings = applySyncedSettingValue(settings, rawKey, candidate);
              lastDiskValues[rawKey] = encodeSyncedSettingValue(rawKey, candidate);
            }
          }
        }
      }
    }
  }

  for (const key of touchedKeys) {
    const value = readSyncedSettingValue(settings, key);
    const encoded = encodeSyncedSettingValue(key, value);
    if (canonicalJsonDigest(lastDiskValues[key]) !== canonicalJsonDigest(encoded)) {
      lastDiskValues[key] = encoded;
      syncChanged = true;
    }
    if (!localOverrides.has(key)) {
      const advanced = advanceSettingsSyncClock(clock, input.nowMs, input.envId);
      clock = advanced.clock;
      entries[key] = { value: encoded, stamp: advanced.stamp };
      syncChanged = true;
    }
  }

  if (!syncChanged) {
    return { state: input.state, settings, syncChanged: false };
  }
  return {
    state: {
      version: 1,
      clock,
      entries,
      localOverrides: [...localOverrides].sort(),
      trackedKeys: [...new Set([...input.state.trackedKeys, ...SYNCED_SERVER_SETTING_KEYS])].sort(),
      lastDiskValues,
    },
    settings,
    syncChanged: true,
  };
}

/**
 * Merges incoming stamped entries from another environment into this environment's state and settings.
 * Preserves local overrides, skips managed-policy locked keys and unavailable models, and converts
 * collisions between two different pre-existing custom values (`ms === 0`) into a local override
 * on the losing machine so neither user customization is silently discarded on upgrade.
 */
export function mergeIncomingSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly state: PersistedSettingsSyncState;
  readonly currentSettings: ServerSettings;
  readonly incomingEntries: SettingsSyncEntries;
  readonly options?: SettingsSyncApplyOptions;
}): {
  readonly state: PersistedSettingsSyncState;
  readonly settings: ServerSettings;
  readonly changed: boolean;
  readonly settingsChanged: boolean;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
  readonly skippedUnavailableModelKeys: ReadonlyArray<ModelSelectionSyncedSettingKey>;
  readonly preservedLegacyKeys: ReadonlyArray<SyncedServerSettingKey>;
} {
  let clock = input.state.clock;
  const entries: Record<string, SettingsSyncEntry> = { ...input.state.entries };
  const localOverrides = new Set(input.state.localOverrides.filter(isSyncedServerSettingKey));
  const lastDiskValues: Record<string, unknown> = { ...input.state.lastDiskValues };
  let settings = input.currentSettings;
  let stateChanged = false;
  let settingsChanged = false;
  const appliedKeys: SyncedServerSettingKey[] = [];
  const skippedUnavailableModelKeys: ModelSelectionSyncedSettingKey[] = [];
  const preservedLegacyKeys: SyncedServerSettingKey[] = [];

  for (const [rawKey, incoming] of Object.entries(input.incomingEntries)) {
    if (!isSyncedServerSettingKey(rawKey)) continue;
    const decoded = decodeSyncedSettingValue(rawKey, incoming.value);
    if (Option.isNone(decoded)) continue;

    const nextClock = observeSettingsSyncStamp(clock, incoming.stamp);
    if (nextClock.ms !== clock.ms || nextClock.counter !== clock.counter) {
      clock = nextClock;
      stateChanged = true;
    }

    const encodedIncoming = encodeSyncedSettingValue(rawKey, decoded.value);
    const localEntry = Object.hasOwn(entries, rawKey) ? entries[rawKey] : undefined;
    if (
      localEntry !== undefined &&
      compareSettingsSyncStamps(incoming.stamp, localEntry.stamp) <= 0
    ) {
      continue;
    }

    // Two pre-existing custom values on upgrade (`ms === 0`) must not silently discard one another.
    // The shared map still converges to the winning stamp while the losing machine pins its value locally.
    const isOwnLegacyCollision =
      !localOverrides.has(rawKey) &&
      localEntry !== undefined &&
      localEntry.stamp.ms === 0 &&
      localEntry.stamp.envId === input.selfEnvId &&
      incoming.stamp.ms === 0 &&
      incoming.stamp.envId !== input.selfEnvId &&
      canonicalJsonDigest(localEntry.value) !== canonicalJsonDigest(encodedIncoming);

    entries[rawKey] = { value: encodedIncoming, stamp: incoming.stamp };
    stateChanged = true;

    if (isOwnLegacyCollision) {
      localOverrides.add(rawKey);
      preservedLegacyKeys.push(rawKey);
      continue;
    }

    if (localOverrides.has(rawKey)) continue;
    if (input.options?.isKeyLocked?.(rawKey) === true) continue;

    if (
      isModelSelectionSyncedSettingKey(rawKey) &&
      decoded.value !== null &&
      input.options?.isModelAvailable?.(rawKey, decoded.value as ModelSelection) === false
    ) {
      skippedUnavailableModelKeys.push(rawKey);
      continue;
    }

    const currentValue = readSyncedSettingValue(settings, rawKey);
    if (!sameSyncedSettingValue(rawKey, currentValue, decoded.value)) {
      settings = applySyncedSettingValue(settings, rawKey, decoded.value);
      settingsChanged = true;
      appliedKeys.push(rawKey);
    }
    if (canonicalJsonDigest(lastDiskValues[rawKey]) !== canonicalJsonDigest(encodedIncoming)) {
      lastDiskValues[rawKey] = encodedIncoming;
      stateChanged = true;
    }
  }

  if (!stateChanged && !settingsChanged) {
    return {
      state: input.state,
      settings: input.currentSettings,
      changed: false,
      settingsChanged: false,
      appliedKeys,
      skippedUnavailableModelKeys,
      preservedLegacyKeys,
    };
  }
  return {
    state: {
      version: 1,
      clock,
      entries,
      localOverrides: [...localOverrides].sort(),
      trackedKeys: [...new Set([...input.state.trackedKeys, ...SYNCED_SERVER_SETTING_KEYS])].sort(),
      lastDiskValues,
    },
    settings,
    changed: true,
    settingsChanged,
    appliedKeys,
    skippedUnavailableModelKeys,
    preservedLegacyKeys,
  };
}

/**
 * Checks whether `selection` can run on an environment given its settings and live provider snapshots,
 * mirroring the model availability rules used by scoped model pickers.
 */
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
