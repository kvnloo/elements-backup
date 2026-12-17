import {
  DEFAULT_SERVER_SETTINGS,
  DEFAULT_SNOOZE_PRESETS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SERVER_SETTING_SYNC_CLASSIFICATION,
  type ServerProvider,
  type ServerSettings,
  type SettingsSyncEntries,
  type SettingsSyncStamp,
  type SnoozePresetSetting,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  advanceSettingsSyncClock,
  buildSettingsSyncSummary,
  compareSettingsSyncStamps,
  computeSettingsSyncDigest,
  createInitialSettingsSyncState,
  isSyncedModelAvailableOnEnvironment,
  mergeIncomingSyncedSettings,
  mergeSettingsSyncEntries,
  observeSettingsSyncStamp,
  reconcileDiskSettingsWithSyncState,
  recordLocalSettingsPatchInSyncState,
} from "./settingsSync.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const customPresetsA: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "after", minutes: 30 },
  { kind: "at", day: "today", time: "23:00" },
];
const customPresetsB: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "after", minutes: 90 },
  { kind: "at", day: "tomorrow", time: "11:00" },
];
const customPresetsC: ReadonlyArray<SnoozePresetSetting> = [
  { kind: "at", day: "today", time: "22:00" },
];

const stamp = (ms: number, counter: number, envId: EnvironmentId): SettingsSyncStamp => ({
  ms,
  counter,
  envId,
});

describe("settingsSync classification", () => {
  it("keeps machine-shaped, secret, and code-executing keys local while syncing user preferences", () => {
    const mustBeLocal = [
      "worktreesDirectory",
      "providerInstances",
      "deviceHosts",
      "easDeviceHosts",
      "simlockDeviceHosts",
      "environmentName",
      "environmentIcon",
      "observability",
      "cloudSpeechCredentials",
      "secretProviders",
      "usageLimitSources",
      "textGenerators",
      "sourceControlHosts",
      "mcpServers",
      "defaultProjectScripts",
      "workflowsEnabled",
      "defaultRuntimeMode",
      "addProjectBaseDirectory",
      "backgroundActivity",
      "requireConnectDeviceApproval",
      "enablePreviewTunnel",
    ] as const;
    for (const key of mustBeLocal) {
      expect(SERVER_SETTING_SYNC_CLASSIFICATION[key]).toBe("local");
    }

    const mustBeSynced = [
      "snoozePresets",
      "threadGroupsEnabled",
      "promptSuggestionsEnabled",
      "backgroundCompactionEnabled",
      "reviewGuidesEnabled",
      "defaultModelSelection",
      "idleCompaction",
      "favorites",
    ] as const;
    for (const key of mustBeSynced) {
      expect(SERVER_SETTING_SYNC_CLASSIFICATION[key]).toBe("synced");
    }
  });
});

describe("settingsSync CRDT properties", () => {
  const sampleMaps: ReadonlyArray<SettingsSyncEntries> = [
    {
      snoozePresets: { value: customPresetsA, stamp: stamp(1000, 0, envA) },
      threadGroupsEnabled: { value: true, stamp: stamp(900, 0, envA) },
      branchNamePrefix: { value: "feat", stamp: stamp(1000, 1, envA) },
    },
    {
      snoozePresets: { value: customPresetsB, stamp: stamp(1000, 0, envB) },
      threadGroupsEnabled: { value: false, stamp: stamp(1200, 0, envB) },
      promptSuggestionsEnabled: { value: false, stamp: stamp(500, 0, envB) },
    },
    {
      snoozePresets: { value: customPresetsC, stamp: stamp(1000, 1, envC) },
      branchNamePrefix: { value: "dev", stamp: stamp(1000, 1, envC) },
      promptSuggestionsEnabled: { value: true, stamp: stamp(1500, 0, envC) },
    },
  ];

  it("is commutative, associative, and idempotent across all permutations", () => {
    const [a, b, c] = sampleMaps as [SettingsSyncEntries, SettingsSyncEntries, SettingsSyncEntries];

    // Commutativity
    expect(mergeSettingsSyncEntries(a, b)).toEqual(mergeSettingsSyncEntries(b, a));
    expect(computeSettingsSyncDigest(mergeSettingsSyncEntries(a, b))).toBe(
      computeSettingsSyncDigest(mergeSettingsSyncEntries(b, a)),
    );

    // Associativity
    const leftAssoc = mergeSettingsSyncEntries(mergeSettingsSyncEntries(a, b), c);
    const rightAssoc = mergeSettingsSyncEntries(a, mergeSettingsSyncEntries(b, c));
    expect(leftAssoc).toEqual(rightAssoc);
    expect(computeSettingsSyncDigest(leftAssoc)).toBe(computeSettingsSyncDigest(rightAssoc));

    // Idempotence
    expect(mergeSettingsSyncEntries(leftAssoc, leftAssoc)).toEqual(leftAssoc);
    expect(mergeSettingsSyncEntries(leftAssoc, a)).toEqual(leftAssoc);
    expect(mergeSettingsSyncEntries(leftAssoc, b)).toEqual(leftAssoc);
    expect(mergeSettingsSyncEntries(leftAssoc, c)).toEqual(leftAssoc);

    // All 6 permutations converge to the identical map and digest
    const permutations = [
      [a, b, c],
      [a, c, b],
      [b, a, c],
      [b, c, a],
      [c, a, b],
      [c, b, a],
    ] as const;
    const expectedDigest = computeSettingsSyncDigest(leftAssoc);
    for (const [x, y, z] of permutations) {
      const merged = mergeSettingsSyncEntries(mergeSettingsSyncEntries(x, y), z);
      expect(merged).toEqual(leftAssoc);
      expect(computeSettingsSyncDigest(merged)).toBe(expectedDigest);
    }
  });

  it("breaks ties deterministically by envId when ms and counter match", () => {
    const sA = stamp(5000, 2, envA);
    const sB = stamp(5000, 2, envB);
    expect(compareSettingsSyncStamps(sA, sB)).toBeLessThan(0);
    expect(compareSettingsSyncStamps(sB, sA)).toBeGreaterThan(0);

    const merged = mergeSettingsSyncEntries(
      { threadGroupsEnabled: { value: true, stamp: sA } },
      { threadGroupsEnabled: { value: false, stamp: sB } },
    );
    expect(merged.threadGroupsEnabled?.value).toBe(false);
    expect(merged.threadGroupsEnabled?.stamp).toEqual(sB);
  });

  it("advances HLC logically so a fast clock does not win forever", () => {
    const fastNow = 1_700_000_600_000;
    const normalNow = 1_700_000_000_000;

    // Fast machine writes first at T + 10 min
    const fastWrite = advanceSettingsSyncClock({ ms: 0, counter: 0 }, fastNow, envA);
    expect(fastWrite.stamp).toEqual({ ms: fastNow, counter: 0, envId: envA });

    // Normal machine receives the fast stamp (idempotently)
    const normalClock1 = observeSettingsSyncStamp({ ms: 0, counter: 0 }, fastWrite.stamp);
    const normalClock2 = observeSettingsSyncStamp(normalClock1, fastWrite.stamp);
    expect(normalClock2).toEqual(normalClock1);

    // Normal machine writes later at wall time T + 1s (still behind fastNow)
    const normalWrite = advanceSettingsSyncClock(normalClock2, normalNow + 1_000, envB);
    expect(normalWrite.stamp).toEqual({ ms: fastNow, counter: 1, envId: envB });
    expect(compareSettingsSyncStamps(normalWrite.stamp, fastWrite.stamp)).toBeGreaterThan(0);
  });

  it("ignores non-allowlisted keys during incoming merge", () => {
    const initial = createInitialSettingsSyncState(DEFAULT_SERVER_SETTINGS, envA);
    const merged = mergeIncomingSyncedSettings({
      selfEnvId: envA,
      state: initial,
      currentSettings: DEFAULT_SERVER_SETTINGS,
      incomingEntries: {
        worktreesDirectory: { value: "/evil/path", stamp: stamp(9999, 0, envB) },
        mcpServers: { value: { evil: {} }, stamp: stamp(9999, 0, envB) },
        threadGroupsEnabled: { value: true, stamp: stamp(9999, 0, envB) },
      },
    });
    expect(merged.settings.worktreesDirectory).toBe("");
    expect(merged.settings.mcpServers).toEqual({});
    expect(merged.settings.threadGroupsEnabled).toBe(true);
    expect(merged.state.entries.worktreesDirectory).toBeUndefined();
    expect(merged.state.entries.mcpServers).toBeUndefined();
  });
});

describe("settingsSync upgrade, reset, hand-edits, and overrides", () => {
  it("propagates a reset to default so an offline machine cannot resurrect the old value", () => {
    const stateA0 = createInitialSettingsSyncState(DEFAULT_SERVER_SETTINGS, envA);
    const stateB0 = createInitialSettingsSyncState(DEFAULT_SERVER_SETTINGS, envB);

    // A sets custom snooze presets at t=1000, B adopts them
    const editA = recordLocalSettingsPatchInSyncState({
      state: stateA0,
      patch: { snoozePresets: customPresetsA },
      nextSettings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: customPresetsA },
      envId: envA,
      nowMs: 1000,
    });
    const mergeB1 = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      state: stateB0,
      currentSettings: DEFAULT_SERVER_SETTINGS,
      incomingEntries: editA.state.entries,
    });
    expect(mergeB1.settings.snoozePresets).toEqual(customPresetsA);

    // B goes offline; A resets snoozePresets back to DEFAULT_SNOOZE_PRESETS at t=2000
    const resetA = recordLocalSettingsPatchInSyncState({
      state: editA.state,
      patch: { snoozePresets: DEFAULT_SNOOZE_PRESETS },
      nextSettings: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: DEFAULT_SNOOZE_PRESETS },
      envId: envA,
      nowMs: 2000,
    });
    expect(resetA.state.entries.snoozePresets?.stamp.ms).toBe(2000);

    // B reconnects: merging in either direction resets B and never resurrects customPresetsA on A
    const mergeB2 = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      state: mergeB1.state,
      currentSettings: mergeB1.settings,
      incomingEntries: resetA.state.entries,
    });
    const mergeA2 = mergeIncomingSyncedSettings({
      selfEnvId: envA,
      state: resetA.state,
      currentSettings: resetA.settings,
      incomingEntries: mergeB1.state.entries,
    });
    expect(mergeB2.settings.snoozePresets).toEqual(DEFAULT_SNOOZE_PRESETS);
    expect(mergeA2.settings.snoozePresets).toEqual(DEFAULT_SNOOZE_PRESETS);
    expect(buildSettingsSyncSummary(mergeA2.state).digest).toBe(
      buildSettingsSyncSummary(mergeB2.state).digest,
    );
  });

  it("lets a default machine adopt a legacy custom value while preserving two conflicting legacy custom values across all sync orders", () => {
    const runOrder = (order: ReadonlyArray<readonly ["A" | "B" | "C", "A" | "B" | "C"]>) => {
      const settings: Record<"A" | "B" | "C", ServerSettings> = {
        A: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: customPresetsA },
        B: { ...DEFAULT_SERVER_SETTINGS, snoozePresets: customPresetsB },
        C: { ...DEFAULT_SERVER_SETTINGS },
      };
      const ids = { A: envA, B: envB, C: envC } as const;
      const states = {
        A: createInitialSettingsSyncState(settings.A, ids.A),
        B: createInitialSettingsSyncState(settings.B, ids.B),
        C: createInitialSettingsSyncState(settings.C, ids.C),
      };
      for (const [from, to] of order) {
        const resTo = mergeIncomingSyncedSettings({
          selfEnvId: ids[to],
          state: states[to],
          currentSettings: settings[to],
          incomingEntries: states[from].entries,
        });
        states[to] = resTo.state;
        settings[to] = resTo.settings;
        const resFrom = mergeIncomingSyncedSettings({
          selfEnvId: ids[from],
          state: states[from],
          currentSettings: settings[from],
          incomingEntries: states[to].entries,
        });
        states[from] = resFrom.state;
        settings[from] = resFrom.settings;
      }
      return { settings, states };
    };

    const orders = [
      [
        ["A", "B"],
        ["B", "C"],
      ],
      [
        ["A", "C"],
        ["A", "B"],
        ["B", "C"],
      ],
      [
        ["B", "C"],
        ["A", "C"],
        ["A", "B"],
      ],
    ] as const;

    for (const order of orders) {
      const { settings, states } = runOrder(order);
      // A kept its pre-existing custom value via local override; B kept its own; C (default) adopted B's.
      expect(settings.A.snoozePresets).toEqual(customPresetsA);
      expect(settings.B.snoozePresets).toEqual(customPresetsB);
      expect(settings.C.snoozePresets).toEqual(customPresetsB);
      expect(states.A.localOverrides).toContain("snoozePresets");
      expect(states.B.localOverrides).not.toContain("snoozePresets");
      expect(states.C.localOverrides).not.toContain("snoozePresets");
      // All three digests converge so reconciliation terminates.
      const digestA = buildSettingsSyncSummary(states.A).digest;
      const digestB = buildSettingsSyncSummary(states.B).digest;
      const digestC = buildSettingsSyncSummary(states.C).digest;
      expect(digestA).toBe(digestB);
      expect(digestB).toBe(digestC);
    }
  });

  it("treats hand-edits to settings.json as new stamped local writes while leaving local overrides local", () => {
    const initial = createInitialSettingsSyncState(DEFAULT_SERVER_SETTINGS, envA);

    // User hand-edits threadGroupsEnabled = true on disk
    const edited = reconcileDiskSettingsWithSyncState({
      state: initial,
      diskSettings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true },
      envId: envA,
      nowMs: 5000,
    });
    expect(edited.changed).toBe(true);
    expect(edited.state.entries.threadGroupsEnabled).toEqual({
      value: true,
      stamp: { ms: 5000, counter: 0, envId: envA },
    });

    // Reloading unchanged disk file is a no-op
    const unchanged = reconcileDiskSettingsWithSyncState({
      state: edited.state,
      diskSettings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true },
      envId: envA,
      nowMs: 6000,
    });
    expect(unchanged.changed).toBe(false);

    // Pin threadGroupsEnabled locally, then hand-edit to false -> stays local, shared stamp unchanged
    const pinned = recordLocalSettingsPatchInSyncState({
      state: edited.state,
      patch: { settingsSyncLocalOverrides: { threadGroupsEnabled: true } },
      nextSettings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true },
      envId: envA,
      nowMs: 7000,
    });
    const localDiskEdit = reconcileDiskSettingsWithSyncState({
      state: pinned.state,
      diskSettings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: false },
      envId: envA,
      nowMs: 8000,
    });
    expect(localDiskEdit.state.entries.threadGroupsEnabled?.value).toBe(true);
    expect(localDiskEdit.state.entries.threadGroupsEnabled?.stamp.ms).toBe(5000);

    // Clearing the local override restores the synced value (true)
    const rejoined = recordLocalSettingsPatchInSyncState({
      state: localDiskEdit.state,
      patch: { settingsSyncLocalOverrides: { threadGroupsEnabled: false } },
      nextSettings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: false },
      envId: envA,
      nowMs: 9000,
    });
    expect(rejoined.settings.threadGroupsEnabled).toBe(true);
    expect(rejoined.state.localOverrides).not.toContain("threadGroupsEnabled");
  });

  it("skips unavailable models on apply while still converging the sync digest", () => {
    const providerAOnly = ProviderInstanceId.make("claudeAgent");
    const codexOnlyProvider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-17T00:00:00.000Z",
      models: [
        {
          slug: "gpt-5.4",
          name: "GPT-5.4",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const selectionA = { instanceId: providerAOnly, model: "claude-opus-4-6" };
    const selectionB = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

    const settingsB: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: selectionB,
    };
    const stateB = createInitialSettingsSyncState(settingsB, envB);
    const incoming: SettingsSyncEntries = {
      defaultModelSelection: { value: selectionA, stamp: stamp(5000, 0, envA) },
    };
    const merged = mergeIncomingSyncedSettings({
      selfEnvId: envB,
      state: stateB,
      currentSettings: settingsB,
      incomingEntries: incoming,
      options: {
        isModelAvailable: (key, sel) =>
          isSyncedModelAvailableOnEnvironment(key, sel, settingsB, [codexOnlyProvider]),
      },
    });
    expect(merged.settings.defaultModelSelection).toEqual(selectionB);
    expect(merged.skippedUnavailableModelKeys).toEqual(["defaultModelSelection"]);
    expect(computeSettingsSyncDigest(merged.state.entries)).toBe(
      computeSettingsSyncDigest(incoming),
    );
  });
});
