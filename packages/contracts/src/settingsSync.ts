import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

/**
 * Explicit sync classification for every top-level `ServerSettings` key.
 * Synced keys are user preferences; machine-shaped, secret, consent, and code-executing keys stay local.
 */
export const SERVER_SETTING_SYNC_CLASSIFICATION = {
  favorites: "local",
  providerModelPreferences: "local",
  worktreeCleanup: "local",
  storageCleanup: "local",
  worktreesDirectory: "local",
  fastWorktreeCheckout: "local",
  previousWorktreesDirectories: "local",
  responseStreamingMode: "synced",
  agentFeedback: "local",
  enableProviderUpdateChecks: "local",
  autoUpdateProviders: "local",
  continueThreadsAfterServerUpdate: "synced",
  keepAwakeWhileAgentsWork: "local",
  requireConnectDeviceApproval: "local",
  enableAgentBrowserAccess: "local",
  enablePreviewTunnel: "local",
  cloudSpeechCredentials: "local",
  speechModelId: "local",
  speechAcceleration: "local",
  speechModelUnloadTimeout: "local",
  speechProjectCustomWords: "synced",
  speechPostProcessingModelSelection: "synced",
  projectAgentBrowserAccessOverrides: "local",
  defaultAutoPull: "synced",
  defaultProjectScripts: "local",
  projectScriptOverrides: "local",
  projectAutoPullOverrides: "local",
  defaultModelSelection: "synced",
  fallbackModelSelection: "synced",
  defaultRuntimeMode: "local",
  projectSettingsOverrides: "local",
  projectSettingsFolded: "local",
  providerDisplayNamesMigrated: "local",
  enableAgentDeviceAccess: "local",
  enableDeviceSupport: "local",
  deviceOnboardingCompleted: "local",
  githubStarPromptDismissed: "synced",
  deviceHosts: "local",
  easDeviceHosts: "local",
  simlockDeviceHosts: "local",
  simlockDeviceHostsEnabled: "local",
  sidebarAutoSettleAfterDays: "synced",
  compactIdleThreads: "local",
  idleCompaction: "synced",
  snoozeLimitedThreads: "synced",
  autoResumeLimitedThreads: "synced",
  snoozePresets: "synced",
  hiddenThreadTags: "synced",
  hideTaggedThreads: "synced",
  guestSharingEnabled: "local",
  threadGroupsEnabled: "synced",
  syncSettingsEnabled: "local",
  syncedSettings: "local",
  deferredSyncedKeys: "local",
  workflowsEnabled: "local",
  workflowSkippedRunsKept: "local",
  promptSuggestionsEnabled: "synced",
  backgroundCompactionEnabled: "synced",
  mcpGatewayEnabled: "local",
  dismissedMcpSignIns: "local",
  disabledAgentMcpServers: "local",
  sidebarAutoSettleKeepPullRequests: "synced",
  sidebarAutoSettleOnMerge: "synced",
  backgroundActivity: "local",
  automaticGitFetchInterval: "local",
  providerHealthRefreshInterval: "local",
  backgroundActivityProfile: "local",
  defaultTheme: "local",
  defaultThemeSetAt: "local",
  defaultAppearance: "local",
  defaultAppearanceSetAt: "local",
  defaultSidebarRowLayout: "local",
  defaultSidebarRowLayoutSetAt: "local",
  environmentIcon: "local",
  environmentName: "local",
  defaultThreadEnvMode: "synced",
  newWorktreesStartFromOrigin: "synced",
  worktreeSubmodules: "synced",
  addProjectBaseDirectory: "local",
  ghqCloneLayout: "synced",
  textGenerationModelSelection: "synced",
  threadTitleInstructions: "synced",
  branchNamingMode: "synced",
  branchNamePrefix: "synced",
  branchNameInstructions: "synced",
  removeAgentCreditsOnMerge: "synced",
  sourceControlWritingStyle: "synced",
  sourceControlWriterModelSelection: "synced",
  reviewGuidesEnabled: "synced",
  reviewGuideModelSelection: "synced",
  reviewGuideInstructions: "synced",
  pullRequestMergeMethod: "synced",
  providerInstances: "local",
  observability: "local",
  sourceControlHosts: "local",
  offeredSourceControlProviders: "local",
  usageLimitSources: "local",
  textGenerators: "local",
  secretProviders: "local",
  usageHistoryRetentionDays: "local",
  usagePriceOverrides: "synced",
  usageModelAliases: "synced",
  usageModelFilter: "local",
  mcpServers: "local",
  codexMcpToolApprovals: "local",
  disabledSkills: "local",
} as const satisfies Record<keyof ServerSettings, "synced" | "local">;

export type SyncedServerSettingKey = {
  [
    K in keyof typeof SERVER_SETTING_SYNC_CLASSIFICATION
  ]: (typeof SERVER_SETTING_SYNC_CLASSIFICATION)[K] extends "synced" ? K : never;
}[keyof typeof SERVER_SETTING_SYNC_CLASSIFICATION];

export const SYNCED_SERVER_SETTING_KEYS: ReadonlyArray<SyncedServerSettingKey> = (
  Object.entries(SERVER_SETTING_SYNC_CLASSIFICATION) as Array<
    [keyof ServerSettings, "synced" | "local"]
  >
).flatMap(([key, classification]) =>
  classification === "synced" ? [key as SyncedServerSettingKey] : [],
);

const SYNCED_KEY_SET: ReadonlySet<string> = new Set(SYNCED_SERVER_SETTING_KEYS);

export function isSyncedServerSettingKey(key: string): key is SyncedServerSettingKey {
  return SYNCED_KEY_SET.has(key);
}

const MODEL_SELECTION_SYNCED_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies ReadonlyArray<SyncedServerSettingKey>;

export type ModelSelectionSyncedSettingKey = (typeof MODEL_SELECTION_SYNCED_KEYS)[number];

const MODEL_SELECTION_SYNCED_KEY_SET: ReadonlySet<string> = new Set(MODEL_SELECTION_SYNCED_KEYS);

export function isModelSelectionSyncedSettingKey(
  key: string,
): key is ModelSelectionSyncedSettingKey {
  return MODEL_SELECTION_SYNCED_KEY_SET.has(key);
}

const HOST_OVERRIDE_PREFIX = "host:";

/** Encodes a per-environment override key inside the unified replicated settings map. */
export function hostOverrideEntryKey(envId: EnvironmentId, key: string): string {
  return `${HOST_OVERRIDE_PREFIX}${encodeURIComponent(envId)}:${key}`;
}

export type ParsedSettingsSyncEntryKey =
  | { readonly kind: "default"; readonly key: SyncedServerSettingKey }
  | { readonly kind: "hostOverride"; readonly envId: EnvironmentId; readonly key: string }
  | { readonly kind: "unknown"; readonly key: string };

function isLocalServerSettingKey(key: string): boolean {
  return (
    Object.hasOwn(SERVER_SETTING_SYNC_CLASSIFICATION, key) &&
    SERVER_SETTING_SYNC_CLASSIFICATION[key as keyof ServerSettings] === "local"
  );
}

/** Returns `null` for malformed `host:` keys or keys explicitly classified as `"local"` in this version. */
export function parseSettingsSyncEntryKey(rawKey: string): ParsedSettingsSyncEntryKey | null {
  if (rawKey.startsWith(HOST_OVERRIDE_PREFIX)) {
    const sep = rawKey.indexOf(":", HOST_OVERRIDE_PREFIX.length);
    if (sep <= HOST_OVERRIDE_PREFIX.length || sep >= rawKey.length - 1) return null;
    const settingKey = rawKey.slice(sep + 1);
    if (isLocalServerSettingKey(settingKey)) return null;
    try {
      const envId = decodeURIComponent(rawKey.slice(HOST_OVERRIDE_PREFIX.length, sep));
      if (envId.length === 0) return null;
      return { kind: "hostOverride", envId: envId as EnvironmentId, key: settingKey };
    } catch {
      return null;
    }
  }
  if (isLocalServerSettingKey(rawKey)) return null;
  return isSyncedServerSettingKey(rawKey)
    ? { kind: "default", key: rawKey }
    : { kind: "unknown", key: rawKey };
}

/**
 * Hybrid logical clock stamp ordering writes across environments without a leader.
 * `ms === 0` is reserved for pre-upgrade custom values so defaults adopt them without clobbering peers.
 */
export const SettingsSyncStamp = Schema.Struct({
  ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  counter: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  envId: EnvironmentId,
});
export type SettingsSyncStamp = typeof SettingsSyncStamp.Type;

export const SettingsSyncEntry = Schema.Struct({
  value: Schema.Unknown,
  stamp: SettingsSyncStamp,
  /** Tombstone marking a cleared host override (distinct from a valid `null` setting value). */
  cleared: Schema.optionalKey(Schema.Boolean),
});
export type SettingsSyncEntry = typeof SettingsSyncEntry.Type;

export const SettingsSyncEntries = Schema.Record(Schema.String, SettingsSyncEntry);
export type SettingsSyncEntries = typeof SettingsSyncEntries.Type;
