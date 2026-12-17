import { DEFAULT_SERVER_SETTINGS, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("labels idle compaction modes and resolves the default layer", () => {
    const cases = [
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
        [
          ["environment", "Inherits", false],
          ["built-in", "When you return", true],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
        [
          ["environment", "Never", true],
          ["built-in", "When you return", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
        [
          ["environment", "Before the cache expires (beta)", true],
          ["built-in", "When you return", false],
        ],
      ],
    ] as const;

    for (const [settings, expected] of cases) {
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });

  it("shows the pull request templates value, not the writing mode, on the templates row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
        followChangeRequestTemplates: false,
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      "followChangeRequestTemplates",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Off", true],
      ["built-in", "On", false],
    ]);
    const modeOnly = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...settings.sourceControlWritingStyle,
        followChangeRequestTemplates: true,
      },
    };
    expect(
      isEnvironmentSettingCustomized(
        modeOnly,
        "sourceControlWritingStyle",
        "followChangeRequestTemplates",
      ),
    ).toBe(false);
  });
  it("treats a project's pull request templates override as inherited on the writing row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
            followChangeRequestTemplates: false,
          },
        },
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      ["mode", "customInstructions"],
    );
    expect(layers.map((layer) => [layer.key, layer.effective])).toEqual([
      ["project", false],
      ["environment", false],
      ["built-in", true],
    ]);
  });
});

describe("settingInheritanceLayers agent feedback", () => {
  it("labels agent feedback modes as the Labs picker does", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, agentFeedback: { mode: "on-request" as const } };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "agentFeedback",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "When I ask", true],
      ["built-in", "Off", false],
    ]);
  });

  it("shows Synced layer for synced settings and Environment -> Synced -> Default when locally overridden", () => {
    const settings = { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true };
    const syncedLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "threadGroupsEnabled",
      undefined,
      undefined,
      { localOverride: false, hasFleetValue: true, fleetValue: true, unapplied: false },
    );
    expect(syncedLayers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["synced", "On", true],
      ["built-in", "Off", false],
    ]);

    const overriddenSettings = { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: false };
    const overriddenLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(overriddenSettings, projectId),
      },
      overriddenSettings,
      "threadGroupsEnabled",
      undefined,
      undefined,
      {
        localOverride: true,
        hasFleetValue: true,
        fleetValue: true,
        unapplied: false,
      },
    );
    expect(overriddenLayers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Off", true],
      ["synced", "On", false],
      ["built-in", "Off", false],
    ]);

    const unappliedLayers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(overriddenSettings, projectId),
      },
      overriddenSettings,
      "threadGroupsEnabled",
      undefined,
      undefined,
      {
        localOverride: false,
        hasFleetValue: true,
        fleetValue: true,
        unapplied: true,
      },
    );
    expect(unappliedLayers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "Off", true],
      ["synced", "Not applied here", false],
      ["built-in", "Off", false],
    ]);
  });
});
