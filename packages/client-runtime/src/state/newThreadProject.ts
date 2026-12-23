import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import { isProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { fileBasename } from "@t3tools/shared/path";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { availableScratchWorkspaceRoot } from "../operations/projects.ts";
import type { EnvironmentProject } from "./models.ts";
import { orderPinnedEnvironmentsFirst } from "./presentation.ts";
import {
  deriveLogicalProjectKeyFromSettings,
  isPickableProjectMember,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";
import { isScratchProject } from "./projects.ts";
import { isProviderSnapshotPickerReady } from "./providerInstanceDisplay.ts";

type ProviderSettings = Pick<
  ServerConfig["settings"],
  "providerInstances" | "projectSettingsOverrides"
>;

/**
 * A provider whose first check has not finished. Placeholders report it as not installed, or, for
 * one bundled with the server, without a version.
 */
const isAwaitingFirstCheck = ({ installed, status, version }: ServerProvider) =>
  status === "disabled" || (status === "warning" && (!installed || version === null));

/**
 * Whether the project's machine has a provider that can start a thread. Null while that is
 * unknown: the machine is not connected, or a provider's first check is still pending.
 */
export function projectHasReadyProvider(
  connected: boolean,
  config:
    | {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly settings?: ProviderSettings | undefined;
        readonly managedPolicy?: ServerConfig["managedPolicy"] | undefined;
      }
    | undefined,
  projectId: ProjectId,
): boolean | null {
  if (!connected || config === undefined) return null;
  const { managedPolicy, providers, settings } = config;
  const usable = providers.filter(
    (provider) =>
      (!isProviderDriverKind(provider.driver) ||
        isManagedDriverAllowed(managedPolicy, provider.driver)) &&
      (settings
        ? resolveReportedProviderEnabled(settings, projectId, provider)
        : provider.enabled) &&
      provider.availability !== "unavailable" &&
      provider.auth.status !== "unauthenticated",
  );
  if (usable.some(isProviderSnapshotPickerReady)) return true;
  return usable.some(isAwaitingFirstCheck) ? null : false;
}

/**
 * The checkout a new thread opens on when nobody picked a machine: `project`, unless its machine
 * has no ready provider and another of the group's `members` is on one that does.
 */
export function selectProjectWithProvider<TProject extends EnvironmentProject>(
  project: TProject,
  members: ReadonlyArray<TProject>,
  hasReadyProvider: (project: TProject) => boolean | null,
): TProject {
  if (hasReadyProvider(project) !== false) return project;
  return (
    selectGroupDefaultProject(
      members.filter(
        (member) =>
          member.environmentId !== project.environmentId &&
          isPickableProjectMember(member) &&
          hasReadyProvider(member) === true,
      ),
    ) ?? project
  );
}

/** `selectProjectWithProvider` over the checkouts `settings` group with `project`. */
export function resolveNewThreadProject<TProject extends EnvironmentProject>(input: {
  readonly project: TProject;
  readonly projects: ReadonlyArray<TProject>;
  readonly settings: ProjectGroupingSettings;
  readonly hasReadyProvider: (project: TProject) => boolean | null;
}): TProject {
  const { hasReadyProvider, project, projects, settings } = input;
  if (hasReadyProvider(project) !== false) return project;
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  return selectProjectWithProvider(
    project,
    projects.filter(
      (candidate) => deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ),
    hasReadyProvider,
  );
}

/** A workspace root's folder name on any host OS. Empty placeholder roots and drive roots have none. */
function workspaceFolderName(workspaceRoot: string): string | null {
  return /^(?:[a-zA-Z]:)?[/\\]*$/.test(workspaceRoot) ? null : fileBasename(workspaceRoot);
}

function findEnvironmentProjectMatch<TProject extends EnvironmentProject>(
  projectsOnTarget: ReadonlyArray<TProject>,
  selectedProject: EnvironmentProject | null,
): TProject | null {
  const repositoryKey = selectedProject?.repositoryIdentity
    ? repositoryGroupingKeyOf(selectedProject.repositoryIdentity)
    : null;
  const workspaceBasename = selectedProject
    ? workspaceFolderName(selectedProject.workspaceRoot)
    : null;
  // Use weaker signals only when identity is unknown; different known repositories never match by basename or title.
  const isKnownMismatch = (project: EnvironmentProject) => {
    const projectKey = project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;
    return repositoryKey !== null && projectKey !== null && projectKey !== repositoryKey;
  };
  return (
    (repositoryKey !== null
      ? projectsOnTarget.find(
          (project) =>
            (project.repositoryIdentity
              ? repositoryGroupingKeyOf(project.repositoryIdentity)
              : null) === repositoryKey,
        )
      : undefined) ??
    (workspaceBasename !== null
      ? projectsOnTarget.find(
          (project) =>
            !isKnownMismatch(project) &&
            workspaceFolderName(project.workspaceRoot) === workspaceBasename,
        )
      : undefined) ??
    (selectedProject !== null
      ? projectsOnTarget.find(
          (project) => !isKnownMismatch(project) && project.title === selectedProject.title,
        )
      : undefined) ??
    null
  );
}

/** Both projects have a known repository identity, and it is the same one. */
function isSameRepository(
  left: EnvironmentProject | null,
  right: EnvironmentProject | null,
): boolean {
  return (
    left?.repositoryIdentity != null &&
    right?.repositoryIdentity != null &&
    repositoryGroupingKeyOf(left.repositoryIdentity) ===
      repositoryGroupingKeyOf(right.repositoryIdentity)
  );
}

export function resolveNewTaskEnvironments(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
    readonly isEnabled: boolean;
    readonly isPinned: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly requireScratch: boolean;
}) {
  const pickableEnvironments = new Set<EnvironmentId>();
  for (const project of input.projects) {
    if (isPickableProjectMember(project)) pickableEnvironments.add(project.environmentId);
  }
  const candidates = input.environments.filter(
    (environment) =>
      environment.isEnabled || environment.environmentId === input.selectedEnvironmentId,
  );
  return orderPinnedEnvironmentsFirst(
    candidates.map((environment) => {
      const hasReadyScratch =
        availableScratchWorkspaceRoot(
          environment.connectionState,
          input.serverConfigs.get(environment.environmentId),
        ) !== null;
      return {
        environmentId: environment.environmentId,
        environmentLabel: environment.environmentLabel,
        isPinned: environment.isPinned,
        canSwitch: input.requireScratch
          ? hasReadyScratch
          : hasReadyScratch || pickableEnvironments.has(environment.environmentId),
      };
    }),
    (environment) => environment.isPinned,
  );
}

export function resolveDefaultNewTaskEnvironmentId(input: {
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly isEnabled: boolean;
    readonly isPinned: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
  }>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>;
}): EnvironmentId | null {
  const hasPickable = new Set<EnvironmentId>();
  for (const project of input.projects) {
    if (
      isPickableProjectMember(project) &&
      !isScratchProject(
        project,
        input.serverConfigs.get(project.environmentId)?.scratchWorkspaceRoot,
      )
    ) {
      hasPickable.add(project.environmentId);
    }
  }
  const enabled = orderPinnedEnvironmentsFirst(
    input.environments.filter((environment) => environment.isEnabled),
    (environment) => environment.isPinned,
  );
  return (
    enabled.find(
      (environment) =>
        environment.connectionState === "connected" && hasPickable.has(environment.environmentId),
    )?.environmentId ??
    enabled.find((environment) => hasPickable.has(environment.environmentId))?.environmentId ??
    input.projects[0]?.environmentId ??
    null
  );
}

export type EnvironmentSwitchTarget<TProject extends EnvironmentProject = EnvironmentProject> =
  | {
      readonly kind: "match";
      readonly project: TProject;
      readonly sameRepository: boolean;
    }
  | { readonly kind: "fallback"; readonly project: TProject };

export function resolveEnvironmentSwitchTarget<TProject extends EnvironmentProject>(input: {
  readonly projects: ReadonlyArray<TProject>;
  readonly environmentId: EnvironmentId;
  readonly selectedProject: EnvironmentProject | null;
  readonly scratchWorkspaceRoot: string | null | undefined;
  readonly threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly archivedAt: string | null;
    readonly updatedAt: string;
  }>;
}): EnvironmentSwitchTarget<TProject> | null {
  const pickable = input.projects.filter(
    (project) =>
      project.environmentId === input.environmentId &&
      isPickableProjectMember(project) &&
      !isScratchProject(project, input.scratchWorkspaceRoot),
  );
  const matched = findEnvironmentProjectMatch(pickable, input.selectedProject);
  if (matched !== null) {
    return {
      kind: "match",
      project: matched,
      sameRepository: isSameRepository(matched, input.selectedProject),
    };
  }
  const byId = new Map(pickable.map((project) => [project.id, project] as const));
  let fallback = pickable[0] ?? null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  for (const thread of input.threads) {
    if (thread.environmentId !== input.environmentId || thread.archivedAt !== null) continue;
    const candidate = byId.get(thread.projectId);
    const timestamp = candidate ? Date.parse(thread.updatedAt) : Number.NaN;
    if (candidate && Number.isFinite(timestamp) && timestamp > latestTimestamp) {
      latestTimestamp = timestamp;
      fallback = candidate;
    }
  }
  return fallback === null ? null : { kind: "fallback", project: fallback };
}
