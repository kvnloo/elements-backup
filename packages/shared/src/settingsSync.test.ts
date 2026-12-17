import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  EnvironmentId,
  hostOverrideEntryKey,
  ProviderDriverKind,
  ProviderInstanceId,
  SERVER_SETTING_SYNC_CLASSIFICATION,
  type ServerProvider,
  type ServerSettings,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
  type SnoozePresetSetting,
  type SyncedServerSettingKey,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  advanceSettingsSyncStamp,
  applyLocalPatchToSyncedSettings,
  compareSettingsSyncStamps,
  getSyncedKeyState,
  isSyncedModelAvailableOnEnvironment,
  mergeIncomingSyncedSettings,
  mergeSettingsSyncEntries,
  reapplyPendingSyncedSettings,
  reconcileDiskSyncedSettings,
  sameSettingsSyncEntries,
} from "./settingsSync.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const presetsA: ReadonlyArray<SnoozePresetSetting> = [{ kind: "after", minutes: 30 }];
const presetsB: ReadonlyArray<SnoozePresetSetting> = [{ kind: "after", minutes: 90 }];
const presetsC: ReadonlyArray<SnoozePresetSetting> = [{ kind: "at", day: "today", time: "22:00" }];
const stamp = (ms: number, counter: number, envId: EnvironmentId): SettingsSyncStamp => ({
  ms,
  counter,
  envId,
});

describe("settingsSync classification & CRDT invariants", () => {
  it("keeps machine, secret, consent, and code-executing keys local while syncing preferences", () => {
    for (const key of [
      "worktreesDirectory",
      "providerInstances",
      "deviceHosts",
      "environmentName",
      "observability",
      "cloudSpeechCredentials",
      "secretProviders",
      "mcpServers",
      "defaultProjectScripts",
      "workflowsEnabled",
      "defaultRuntimeMode",
      "favorites",
      "providerModelPreferences",
      "agentFeedback",
      "syncSettingsEnabled",
      "syncedSettings",
    ] as const) {
      expect(SERVER_SETTING_SYNC_CLASSIFICATION[key]).toBe("local");
    }
    for (const key of [
      "snoozePresets",
      "threadGroupsEnabled",
      "promptSuggestionsEnabled",
      "defaultModelSelection",
      "idleCompaction",
    ] as const) {
      expect(SERVER_SETTING_SYNC_CLASSIFICATION[key]).toBe("synced");
    }
  });

  it("merges commutatively, associatively, and idempotently across all permutations with HLC tie-break", () => {
    const a: SettingsSyncEntries = {
      snoozePresets: { value: presetsA, stamp: stamp(1000, 0, envA) },
      threadGroupsEnabled: { value: true, stamp: stamp(900, 0, envA) },
      [hostOverrideEntryKey(envA, "threadGroupsEnabled")]: {
        value: false,
        stamp: stamp(950, 0, envA),
      },
    };
    const b: SettingsSyncEntries = {
      snoozePresets: { value: presetsB, stamp: stamp(1000, 0, envB) },
      threadGroupsEnabled: { value: false, stamp: stamp(1200, 0, envB) },
      futureV2Key: { value: { on: true }, stamp: stamp(1100, 0, envB) },
    };
    const c: SettingsSyncEntries = {
      snoozePresets: { value: presetsC, stamp: stamp(1000, 1, envC) },
      [hostOverrideEntryKey(envA, "threadGroupsEnabled")]: {
        value: null,
        cleared: true,
        stamp: stamp(1600, 0, envC),
      },
    };

    const baseline = mergeSettingsSyncEntries(mergeSettingsSyncEntries(a, b), c);
    expect(mergeSettingsSyncEntries(a, mergeSettingsSyncEntries(b, c))).toEqual(baseline);
    expect(mergeSettingsSyncEntries(baseline, baseline)).toEqual(baseline);
    for (const [x, y, z] of [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ] as const) {
      const merged = mergeSettingsSyncEntries(mergeSettingsSyncEntries(x, y), z);
      expect(sameSettingsSyncEntries(merged, baseline)).toBe(true);
    }

    // Equal ms/counter breaks ties deterministically by envId; fast clock cannot win forever.
    const fast = advanceSettingsSyncStamp({}, 1_700_000_600_000, envA);
    const laterNormal = advanceSettingsSyncStamp(
      { threadGroupsEnabled: { value: true, stamp: fast } },
      1_700_000_001_000,
      envB,
    );
    expect(laterNormal).toEqual({ ms: 1_700_000_600_000, counter: 1, envId: envB });
    expect(compareSettingsSyncStamps(laterNormal, fast)).toBeGreaterThan(0);
  });

  it("drops known local keys while passing unknown future keys through opaquely", () => {
    const incoming: SettingsSyncEntries = {
      worktreesDirectory: { value: "/evil", stamp: stamp(9000, 0, envB) },
      mcpServers: { value: { evil: {} }, stamp: stamp(9000, 0, envB) },
      [hostOverrideEntryKey(envA, "mcpServers")]: { value: {}, stamp: stamp(9000, 0, envB) },
      threadGroupsEnabled: { value: true, stamp: stamp(9000, 0, envB) },
      futureV2Toggle: { value: "on", stamp: stamp(9000, 0, envB) },
      [hostOverrideEntryKey(envB, "futureV2Toggle")]: { value: "off", stamp: stamp(9001, 0, envB) },
    };
    const merged = mergeIncomingSyncedSettings({
      selfEnvId: envA,
      currentSettings: DEFAULT_SERVER_SETTINGS,
      incomingEntries: incoming,
    });
    expect(merged.settings.worktreesDirectory).toBe("");
    expect(merged.settings.mcpServers).toEqual({});
    expect(merged.settings.threadGroupsEnabled).toBe(true);
    expect(merged.settings.syncedSettings.worktreesDirectory).toBeUndefined();
    expect(merged.settings.syncedSettings.mcpServers).toBeUndefined();
    expect(merged.settings.syncedSettings.futureV2Toggle?.value).toBe("on");
    expect(sameSettingsSyncEntries(merged.settings.syncedSettings, incoming)).toBe(true);
  });
});

describe("settingsSync fleet defaults, host overrides, legacy upgrades, and models", () => {
  it("propagates resets, keeps pinned hosts across plain fleet writes, and distinguishes null pins from tombstones", () => {
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

    // A sets snoozePresets & defaultModelSelection, B adopts them.
    const editA = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: DEFAULT_SERVER_SETTINGS,
      nextSettings: {
        ...DEFAULT_SERVER_SETTINGS,
        snoozePresets: presetsA,
        defaultModelSelection: selection,
      },
      patch: { snoozePresets: presetsA, defaultModelSelection: selection },
      nowMs: 1000,
    });
    const syncedB = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      currentSettings: DEFAULT_SERVER_SETTINGS,
      incomingEntries: editA.syncedSettings,
    }).settings;
    expect(syncedB.snoozePresets).toEqual(presetsA);
    expect(syncedB.defaultModelSelection).toEqual(selection);

    // A resets snoozePresets to default at t=2000; stale B cannot resurrect presetsA.
    const resetA = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: editA,
      nextSettings: { ...editA, snoozePresets: DEFAULT_SNOOZE_PRESETS },
      patch: { snoozePresets: DEFAULT_SNOOZE_PRESETS },
      nowMs: 2000,
    });
    const afterResetB = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      currentSettings: syncedB,
      incomingEntries: resetA.syncedSettings,
    }).settings;
    expect(afterResetB.snoozePresets).toEqual(DEFAULT_SNOOZE_PRESETS);

    // Pin defaultModelSelection = null on A, then send a plain fleet write -> A stays null while fleet updates!
    const pinnedNull = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: resetA,
      nextSettings: { ...resetA, defaultModelSelection: null },
      patch: {
        defaultModelSelection: null,
        settingsSyncLocalOverrides: { defaultModelSelection: true },
      },
      nowMs: 3000,
    });
    expect(pinnedNull.defaultModelSelection).toBeNull();
    expect(getSyncedKeyState(pinnedNull, envA, "defaultModelSelection").localOverride).toBe(true);

    const otherSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" };
    const plainFleetWrite = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: pinnedNull,
      nextSettings: { ...pinnedNull, defaultModelSelection: otherSelection },
      patch: { defaultModelSelection: otherSelection },
      nowMs: 4000,
    });
    expect(plainFleetWrite.defaultModelSelection).toBeNull();
    expect(plainFleetWrite.syncedSettings.defaultModelSelection?.value).toEqual(otherSelection);

    // Unpinning writes a cleared tombstone and adopts the fleet selection.
    const unpinned = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: plainFleetWrite,
      nextSettings: plainFleetWrite,
      patch: { settingsSyncLocalOverrides: { defaultModelSelection: false } },
      nowMs: 5000,
    });
    expect(unpinned.defaultModelSelection).toEqual(otherSelection);
    expect(
      unpinned.syncedSettings[hostOverrideEntryKey(envA, "defaultModelSelection")]?.cleared,
    ).toBe(true);
  });

  it("preserves conflicting legacy custom values across 2-way and 3-way equal-then-conflict upgrades", () => {
    const syncPair = (
      settings: Record<"A" | "B" | "C", ServerSettings>,
      legacy: Record<"A" | "B" | "C", Set<SyncedServerSettingKey>>,
      from: "A" | "B" | "C",
      to: "A" | "B" | "C",
    ) => {
      const ids = { A: envA, B: envB, C: envC } as const;
      settings[to] = mergeIncomingSyncedSettings({
        selfEnvId: ids[to],
        currentSettings: settings[to],
        incomingEntries: settings[from].syncedSettings,
        legacyOriginatedKeys: legacy[to],
      }).settings;
      settings[from] = mergeIncomingSyncedSettings({
        selfEnvId: ids[from],
        currentSettings: settings[from],
        incomingEntries: settings[to].syncedSettings,
        legacyOriginatedKeys: legacy[from],
      }).settings;
    };

    const legacy = {
      A: new Set<SyncedServerSettingKey>(),
      B: new Set<SyncedServerSettingKey>(),
      C: new Set<SyncedServerSettingKey>(),
    };
    const settings: Record<"A" | "B" | "C", ServerSettings> = {
      A: reconcileDiskSyncedSettings({
        settings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetsA },
        previousSettings: null,
        envId: envA,
        nowMs: 0,
        legacyOriginatedKeys: legacy.A,
      }).settings,
      B: reconcileDiskSyncedSettings({
        settings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetsA },
        previousSettings: null,
        envId: envB,
        nowMs: 0,
        legacyOriginatedKeys: legacy.B,
      }).settings,
      C: reconcileDiskSyncedSettings({
        settings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: presetsC },
        previousSettings: null,
        envId: envC,
        nowMs: 0,
        legacyOriginatedKeys: legacy.C,
      }).settings,
    };

    syncPair(settings, legacy, "A", "B");
    syncPair(settings, legacy, "A", "C");
    syncPair(settings, legacy, "B", "C");
    syncPair(settings, legacy, "A", "B");
    syncPair(settings, legacy, "A", "C");

    expect(settings.A.snoozePresets).toEqual(presetsA);
    expect(settings.B.snoozePresets).toEqual(presetsA);
    expect(settings.C.snoozePresets).toEqual(presetsC);
    expect(getSyncedKeyState(settings.A, envA, "snoozePresets").localOverride).toBe(true);
    expect(getSyncedKeyState(settings.B, envB, "snoozePresets").localOverride).toBe(true);
    expect(sameSettingsSyncEntries(settings.A.syncedSettings, settings.C.syncedSettings)).toBe(
      true,
    );
  });

  it("stamps disk hand-edits, ignores locked echoes, and re-applies skipped models when ready", () => {
    const initial = DEFAULT_SERVER_SETTINGS;
    const edited = reconcileDiskSyncedSettings({
      settings: { ...initial, threadGroupsEnabled: true },
      previousSettings: initial,
      envId: envA,
      nowMs: 5000,
    });
    expect(edited.changed).toBe(true);
    expect(edited.settings.syncedSettings.threadGroupsEnabled?.stamp.ms).toBe(5000);

    // Echoing a policy-locked key must not stamp it.
    const lockedEcho = applyLocalPatchToSyncedSettings({
      selfEnvId: envA,
      previousSettings: edited.settings,
      nextSettings: { ...edited.settings, promptSuggestionsEnabled: false },
      patch: { promptSuggestionsEnabled: false },
      nowMs: 6000,
      options: { isKeyLocked: (key) => key === "promptSuggestionsEnabled" },
    });
    expect(lockedEcho.syncedSettings.promptSuggestionsEnabled).toBeUndefined();

    // Unavailable model is tracked in unappliedSyncedKeys, then applied when provider is ready.
    const claudeId = ProviderInstanceId.make("claudeAgent");
    const claudeSel = { instanceId: claudeId, model: "claude-opus-4-6" };
    const codexProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-17T00:00:00.000Z",
      models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    };
    const claudeProvider: ServerProvider = {
      ...codexProvider,
      instanceId: claudeId,
      driver: ProviderDriverKind.make("claudeAgent"),
      models: [
        { slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false, capabilities: null },
      ],
    };
    const merged = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      currentSettings: DEFAULT_SERVER_SETTINGS,
      incomingEntries: { defaultModelSelection: { value: claudeSel, stamp: stamp(7000, 0, envA) } },
      options: {
        isModelAvailable: (k, s) =>
          isSyncedModelAvailableOnEnvironment(k, s, DEFAULT_SERVER_SETTINGS, [codexProvider]),
      },
    }).settings;
    expect(merged.defaultModelSelection).toBeNull();
    expect(getSyncedKeyState(merged, envB, "defaultModelSelection").unapplied).toBe(true);

    const reapplied = reapplyPendingSyncedSettings({
      selfEnvId: envB,
      currentSettings: merged,
      options: {
        isModelAvailable: (k, s) =>
          isSyncedModelAvailableOnEnvironment(k, s, merged, [codexProvider, claudeProvider]),
      },
    });
    expect(reapplied.appliedKeys).toEqual(["defaultModelSelection"]);
    expect(reapplied.settings.defaultModelSelection).toEqual(claudeSel);
    expect(getSyncedKeyState(reapplied.settings, envB, "defaultModelSelection").unapplied).toBe(
      false,
    );

    // Offline hand-edit to a non-deferred model key on disk is stamped on restart (not overwritten).
    const codexSel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const handEditedModel = reconcileDiskSyncedSettings({
      settings: { ...reapplied.settings, defaultModelSelection: codexSel },
      previousSettings: null,
      envId: envB,
      nowMs: 8000,
    });
    expect(handEditedModel.changed).toBe(true);
    expect(handEditedModel.settings.syncedSettings.defaultModelSelection?.value).toEqual(codexSel);
  });
});
