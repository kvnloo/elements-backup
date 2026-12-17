import * as Schema from "effect/Schema";
import { EnvironmentId } from "./baseSchemas.ts";
import type { ServerSettings } from "./settings.ts";

/**
 * Explicit sync classification for every top-level `ServerSettings` key.
 * Synced keys are user preferences that follow the user across environments; machine-shaped,
 * security-sensitive, secret-bearing, project-ID-keyed, or code-executing keys stay local.
 */
export const SERVER_SETTING_SYNC_CLASSIFICATION = {
  favorites: "synced",
  providerModelPreferences: "synced",
  worktreeCleanup: "local",
  storageCleanup: "local",
  worktreesDirectory: "local",
  fastWorktreeCheckout: "local",
  previousWorktreesDirectories: "local",
  responseStreamingMode: "synced",
  agentFeedback: "synced",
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

const SYNCED_SERVER_SETTING_KEY_SET: ReadonlySet<string> = new Set(SYNCED_SERVER_SETTING_KEYS);

export function isSyncedServerSettingKey(key: string): key is SyncedServerSettingKey {
  return SYNCED_SERVER_SETTING_KEY_SET.has(key);
}

/** Synced keys holding a `ModelSelection` whose application is skipped when an environment does not offer the model. */
const MODEL_SELECTION_SYNCED_SETTING_KEYS = [
  "defaultModelSelection",
  "fallbackModelSelection",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "speechPostProcessingModelSelection",
] as const satisfies ReadonlyArray<SyncedServerSettingKey>;

export type ModelSelectionSyncedSettingKey = (typeof MODEL_SELECTION_SYNCED_SETTING_KEYS)[number];

const MODEL_SELECTION_SYNCED_SETTING_KEY_SET: ReadonlySet<string> = new Set(
  MODEL_SELECTION_SYNCED_SETTING_KEYS,
);

export function isModelSelectionSyncedSettingKey(
  key: string,
): key is ModelSelectionSyncedSettingKey {
  return MODEL_SELECTION_SYNCED_SETTING_KEY_SET.has(key);
}

/**
 * Hybrid logical clock stamp ordering writes across environments without a leader.
 * `ms === 0` is reserved for pre-existing custom values seeded on first upgrade so a
 * default machine adopts them without overwriting another machine's pre-existing custom value.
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
});
export type SettingsSyncEntry = typeof SettingsSyncEntry.Type;

export const SettingsSyncEntries = Schema.Record(Schema.String, SettingsSyncEntry);
export type SettingsSyncEntries = typeof SettingsSyncEntries.Type;

/** Compact sync summary carried on `ServerConfig` and settings updates for cheap digest comparison. */
export const SettingsSyncSummary = Schema.Struct({
  digest: Schema.String,
  localOverrides: Schema.Array(Schema.String),
  /** Shared synced values for keys kept local on this environment, so UI can show both layers. */
  overriddenSyncedValues: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type SettingsSyncSummary = typeof SettingsSyncSummary.Type;

export const SettingsSyncSnapshot = Schema.Struct({
  digest: Schema.String,
  entries: SettingsSyncEntries,
  localOverrides: Schema.Array(Schema.String),
});
export type SettingsSyncSnapshot = typeof SettingsSyncSnapshot.Type;

export const ServerMergeSyncedSettingsInput = Schema.Struct({
  entries: SettingsSyncEntries,
});
export type ServerMergeSyncedSettingsInput = typeof ServerMergeSyncedSettingsInput.Type;

export const ServerMergeSyncedSettingsResult = Schema.Struct({
  digest: Schema.String,
  changed: Schema.Boolean,
  appliedKeys: Schema.Array(Schema.String),
  skippedUnavailableModelKeys: Schema.Array(Schema.String),
  preservedLegacyKeys: Schema.Array(Schema.String),
});
export type ServerMergeSyncedSettingsResult = typeof ServerMergeSyncedSettingsResult.Type;
