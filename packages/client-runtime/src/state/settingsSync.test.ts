import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  ServerSettingsError,
  WS_METHODS,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SyncedServerSettingKey,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  applyLocalPatchToSyncedSettings,
  getSyncedKeyState,
  mergeIncomingSyncedSettings,
  reconcileDiskSyncedSettings,
  sameSettingsSyncEntries,
} from "@t3tools/shared/settingsSync";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { TestClock } from "effect/testing";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as SettingsSync from "./settingsSync.ts";

interface SimulatedEnvironment {
  readonly id: EnvironmentId;
  settings: ServerSettings;
  readonly legacyOriginatedKeys: Set<SyncedServerSettingKey>;
  writable: boolean;
  connected: boolean;
  failNextUpdates: number;
  readonly updateCalls: ServerSettingsPatch[];
}

function makeSimulatedEnv(
  id: string,
  options: {
    initialSettings?: Partial<ServerSettings>;
    writable?: boolean;
    connected?: boolean;
    failNextUpdates?: number;
  } = {},
): SimulatedEnvironment {
  const envId = EnvironmentId.make(id);
  const legacyOriginatedKeys = new Set<SyncedServerSettingKey>();
  const settings = reconcileDiskSyncedSettings({
    settings: { ...DEFAULT_SERVER_SETTINGS, ...options.initialSettings },
    previousSettings: null,
    envId,
    nowMs: 0,
    legacyOriginatedKeys,
  }).settings;
  return {
    id: envId,
    settings,
    legacyOriginatedKeys,
    writable: options.writable ?? true,
    connected: options.connected ?? true,
    failNextUpdates: options.failNextUpdates ?? 0,
    updateCalls: [],
  };
}

function editEnv(env: SimulatedEnvironment, patch: ServerSettingsPatch, nowMs: number): void {
  const next = applyServerSettingsPatch(env.settings, patch);
  env.settings = applyLocalPatchToSyncedSettings({
    selfEnvId: env.id,
    previousSettings: env.settings,
    nextSettings: next,
    patch,
    nowMs,
    legacyOriginatedKeys: env.legacyOriginatedKeys,
  });
}

function makeHarness(envs: ReadonlyArray<SimulatedEnvironment>) {
  return Effect.gen(function* () {
    const byId = new Map<EnvironmentId, SimulatedEnvironment>(envs.map((env) => [env.id, env]));
    const buildMap = (): ReadonlyMap<EnvironmentId, SettingsSyncEntries> => {
      const map = new Map<EnvironmentId, SettingsSyncEntries>();
      for (const env of byId.values()) {
        if (env.connected && env.settings.syncSettingsEnabled) {
          map.set(env.id, env.settings.syncedSettings);
        }
      }
      return map;
    };

    const liveSyncedSettings = yield* SubscriptionRef.make(buildMap());
    const publish = () => SubscriptionRef.set(liveSyncedSettings, buildMap());
    const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();

    const register = (env: SimulatedEnvironment) =>
      Effect.gen(function* () {
        const client = {
          [WS_METHODS.serverUpdateSettings]: ({ patch }: { readonly patch: ServerSettingsPatch }) =>
            Effect.gen(function* () {
              env.updateCalls.push(patch);
              if (env.failNextUpdates > 0) {
                env.failNextUpdates -= 1;
                return yield* new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "write-file",
                  cause: "transient failure",
                });
              }
              if (patch.mergeSyncedSettings !== undefined) {
                env.settings = mergeIncomingSyncedSettings({
                  selfEnvId: env.id,
                  currentSettings: env.settings,
                  incomingEntries: patch.mergeSyncedSettings,
                  legacyOriginatedKeys: env.legacyOriginatedKeys,
                }).settings;
                yield* publish();
              }
              return env.settings;
            }),
        } as unknown as RpcSession["client"];

        const sessionRef = yield* SubscriptionRef.make(Option.some({ client }));
        supervisors.set(
          env.id,
          EnvironmentSupervisor.of({
            target: { environmentId: env.id, label: env.id },
            session: sessionRef,
          } as unknown as EnvironmentSupervisor["Service"]),
        );
      });

    for (const env of envs) yield* register(env);

    const registry = EnvironmentRegistry.of({
      run: (environmentId, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(environmentId)!),
    } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]);

    const sessions = EnvironmentSessions.EnvironmentSessions.of({
      authorize: (environmentId) =>
        byId.get(environmentId)?.writable
          ? Effect.void
          : Effect.fail(
              new EnvironmentAuthorizationError({
                message: "Settings write scope required.",
                requiredScope: AuthSettingsWriteScope,
                requiredPermission: "settings.write",
              }),
            ),
    } as Pick<
      EnvironmentSessions.EnvironmentSessions["Service"],
      "authorize"
    > as EnvironmentSessions.EnvironmentSessions["Service"]);

    const servers = EnvironmentServers.EnvironmentServers.of({
      liveSyncedSettings,
    } as Pick<
      EnvironmentServers.EnvironmentServers["Service"],
      "liveSyncedSettings"
    > as EnvironmentServers.EnvironmentServers["Service"]);

    const layer = SettingsSync.layer.pipe(
      Layer.provide(Layer.succeed(EnvironmentRegistry, registry)),
      Layer.provide(Layer.succeed(EnvironmentServers.EnvironmentServers, servers)),
      Layer.provide(Layer.succeed(EnvironmentSessions.EnvironmentSessions, sessions)),
    );

    return {
      layer,
      publish,
      addEnv: (env: SimulatedEnvironment) =>
        Effect.gen(function* () {
          byId.set(env.id, env);
          yield* register(env);
          yield* publish();
        }),
    };
  });
}

describe("SettingsSync client carrier", () => {
  it.effect(
    "propagates edits in 1 RTT, converges offline conflicts, catches up fresh envs, and preserves overrides",
    () =>
      Effect.gen(function* () {
        const envA = makeSimulatedEnv("env-a");
        const envB = makeSimulatedEnv("env-b");
        const envC = makeSimulatedEnv("env-c");
        const harness = yield* makeHarness([envA, envB, envC]);

        yield* Effect.gen(function* () {
          const sync = yield* SettingsSync.SettingsSync;
          const customSnooze = [{ kind: "after" as const, minutes: 90 }];

          editEnv(envA, { threadGroupsEnabled: true, snoozePresets: customSnooze }, 1_000);
          yield* harness.publish();
          yield* sync.reconcileNow;

          expect(envB.settings.threadGroupsEnabled).toBe(true);
          expect(envC.settings.snoozePresets).toEqual(customSnooze);
          expect(envA.updateCalls.length).toBe(0);
          expect(
            sameSettingsSyncEntries(envA.settings.syncedSettings, envB.settings.syncedSettings),
          ).toBe(true);

          // Conflicting offline edits converge everywhere.
          envB.connected = false;
          yield* harness.publish();
          editEnv(envA, { promptSuggestionsEnabled: false }, 2_000);
          editEnv(envB, { promptSuggestionsEnabled: true }, 2_500);
          envB.connected = true;
          yield* harness.publish();
          yield* sync.reconcileNow;

          expect(envA.settings.promptSuggestionsEnabled).toBe(true);
          expect(envC.settings.promptSuggestionsEnabled).toBe(true);

          // Fresh env adopts fleet settings on join.
          const envD = makeSimulatedEnv("env-d");
          yield* harness.addEnv(envD);
          yield* sync.reconcileNow;
          expect(envD.settings.threadGroupsEnabled).toBe(true);
          expect(envD.settings.snoozePresets).toEqual(customSnooze);

          // Pinned env stays different across peer edits.
          editEnv(
            envC,
            {
              threadGroupsEnabled: false,
              settingsSyncLocalOverrides: { threadGroupsEnabled: true },
            },
            3_000,
          );
          editEnv(envA, { snoozeLimitedThreads: true }, 4_000);
          yield* harness.publish();
          yield* sync.reconcileNow;
          expect(envC.settings.threadGroupsEnabled).toBe(false);
          expect(envC.settings.snoozeLimitedThreads).toBe(true);
          expect(envA.settings.threadGroupsEnabled).toBe(true);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "preserves conflicting legacy custom values, retries transient failures, and skips read-only envs",
    () =>
      Effect.gen(function* () {
        const presetA = [{ kind: "after" as const, minutes: 15 }];
        const presetB = [{ kind: "after" as const, minutes: 45 }];
        const envA = makeSimulatedEnv("env-a", { initialSettings: { snoozePresets: presetA } });
        const envB = makeSimulatedEnv("env-b", {
          initialSettings: { snoozePresets: presetB },
          failNextUpdates: 1,
        });
        const readOnly = makeSimulatedEnv("env-guest", {
          initialSettings: { threadGroupsEnabled: true },
          writable: false,
        });
        const harness = yield* makeHarness([envA, envB, readOnly]);

        yield* Effect.gen(function* () {
          const sync = yield* SettingsSync.SettingsSync;
          const first = yield* Effect.forkChild(sync.reconcileNow);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(first);
          const second = yield* Effect.forkChild(sync.reconcileNow);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(second);

          expect(envA.settings.snoozePresets).toEqual(presetA);
          expect(envB.settings.snoozePresets).toEqual(presetB);
          expect(getSyncedKeyState(envA.settings, envA.id, "snoozePresets").localOverride).toBe(
            true,
          );
          expect(
            sameSettingsSyncEntries(envA.settings.syncedSettings, envB.settings.syncedSettings),
          ).toBe(true);
          expect(envA.settings.threadGroupsEnabled).toBe(false);
          expect(readOnly.updateCalls).toEqual([]);
        }).pipe(Effect.provide(harness.layer));
      }),
  );
});
