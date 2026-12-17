import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  WS_METHODS,
  type ServerMergeSyncedSettingsInput,
  type ServerMergeSyncedSettingsResult,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncSnapshot,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import {
  buildSettingsSyncSnapshot,
  computeSettingsSyncDigest,
  createInitialSettingsSyncState,
  mergeIncomingSyncedSettings,
  recordLocalSettingsPatchInSyncState,
  type PersistedSettingsSyncState,
} from "@t3tools/shared/settingsSync";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as SettingsSync from "./settingsSync.ts";

interface SimulatedEnvironment {
  readonly id: EnvironmentId;
  settings: ServerSettings;
  syncState: PersistedSettingsSyncState;
  writable: boolean;
  connected: boolean;
  readonly getCalls: number[];
  readonly mergeCalls: ServerMergeSyncedSettingsInput[];
}

function makeSimulatedEnv(
  id: string,
  options: {
    initialSettings?: Partial<ServerSettings>;
    writable?: boolean;
    connected?: boolean;
  } = {},
): SimulatedEnvironment {
  const envId = EnvironmentId.make(id);
  const settings: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, ...options.initialSettings };
  return {
    id: envId,
    settings,
    syncState: createInitialSettingsSyncState(settings, envId),
    writable: options.writable ?? true,
    connected: options.connected ?? true,
    getCalls: [],
    mergeCalls: [],
  };
}

function envDigest(env: SimulatedEnvironment): string {
  return computeSettingsSyncDigest(env.syncState.entries);
}

function editEnv(env: SimulatedEnvironment, patch: ServerSettingsPatch, nowMs: number): void {
  const patched = applyServerSettingsPatch(env.settings, patch);
  const updated = recordLocalSettingsPatchInSyncState({
    nextSettings: patched,
    patch,
    state: env.syncState,
    envId: env.id,
    nowMs,
  });
  env.syncState = updated.state;
  env.settings = updated.settings;
}

function makeHarness(envs: ReadonlyArray<SimulatedEnvironment>) {
  return Effect.gen(function* () {
    const byId = new Map<EnvironmentId, SimulatedEnvironment>(envs.map((env) => [env.id, env]));
    const buildDigestMap = (): ReadonlyMap<EnvironmentId, string> => {
      const map = new Map<EnvironmentId, string>();
      for (const env of byId.values()) {
        if (env.connected) {
          map.set(env.id, envDigest(env));
        }
      }
      return map;
    };

    const liveSyncDigests =
      yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, string>>(buildDigestMap());

    const publishDigests = () => SubscriptionRef.set(liveSyncDigests, buildDigestMap());

    const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
    const registerEnvSupervisor = (env: SimulatedEnvironment) =>
      Effect.gen(function* () {
        const client = {
          [WS_METHODS.serverGetSyncedSettings]: () =>
            Effect.sync((): SettingsSyncSnapshot => {
              env.getCalls.push(env.getCalls.length + 1);
              return buildSettingsSyncSnapshot(env.syncState);
            }),
          [WS_METHODS.serverMergeSyncedSettings]: (input: ServerMergeSyncedSettingsInput) =>
            Effect.gen(function* () {
              env.mergeCalls.push(input);
              const merged = mergeIncomingSyncedSettings({
                currentSettings: env.settings,
                state: env.syncState,
                selfEnvId: env.id,
                incomingEntries: input.entries,
              });
              env.settings = merged.settings;
              env.syncState = merged.state;
              yield* publishDigests();
              const result: ServerMergeSyncedSettingsResult = {
                digest: envDigest(env),
                changed: merged.changed,
                appliedKeys: [...merged.appliedKeys],
                skippedUnavailableModelKeys: [...merged.skippedUnavailableModelKeys],
                preservedLegacyKeys: [...merged.preservedLegacyKeys],
              };
              return result;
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

    for (const env of envs) {
      yield* registerEnvSupervisor(env);
    }

    const registry = EnvironmentRegistry.of({
      run: (environmentId, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(environmentId)!),
    } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]);

    const sessions = EnvironmentSessions.EnvironmentSessions.of({
      authorize: (environmentId) => {
        const env = byId.get(environmentId);
        if (env?.writable) {
          return Effect.void;
        }
        return Effect.fail(
          new EnvironmentAuthorizationError({
            message: "Settings write scope required.",
            requiredScope: AuthSettingsWriteScope,
            requiredPermission: "settings.write",
          }),
        );
      },
    } as Pick<
      EnvironmentSessions.EnvironmentSessions["Service"],
      "authorize"
    > as EnvironmentSessions.EnvironmentSessions["Service"]);

    const servers = EnvironmentServers.EnvironmentServers.of({
      liveSyncDigests,
    } as Pick<
      EnvironmentServers.EnvironmentServers["Service"],
      "liveSyncDigests"
    > as EnvironmentServers.EnvironmentServers["Service"]);

    const layer = SettingsSync.layer.pipe(
      Layer.provide(Layer.succeed(EnvironmentRegistry, registry)),
      Layer.provide(Layer.succeed(EnvironmentServers.EnvironmentServers, servers)),
      Layer.provide(Layer.succeed(EnvironmentSessions.EnvironmentSessions, sessions)),
    );

    return {
      layer,
      publishDigests,
      addEnv: (env: SimulatedEnvironment) =>
        Effect.gen(function* () {
          byId.set(env.id, env);
          yield* registerEnvSupervisor(env);
          yield* publishDigests();
        }),
    };
  });
}

describe("SettingsSync client carrier", () => {
  it.effect(
    "propagates edits, converges offline conflicts, catches up fresh envs, and preserves local overrides",
    () =>
      Effect.gen(function* () {
        const envA = makeSimulatedEnv("env-a");
        const envB = makeSimulatedEnv("env-b");
        const envC = makeSimulatedEnv("env-c");
        const harness = yield* makeHarness([envA, envB, envC]);

        yield* Effect.gen(function* () {
          const sync = yield* SettingsSync.SettingsSync;
          const customSnooze = [{ kind: "after" as const, minutes: 90 }];

          // (a) Setting changed on A appears on B and C.
          editEnv(
            envA,
            {
              threadGroupsEnabled: true,
              snoozePresets: customSnooze,
            },
            1_000,
          );
          yield* harness.publishDigests();
          yield* sync.reconcileNow;

          expect(envB.settings.threadGroupsEnabled).toBe(true);
          expect(envC.settings.threadGroupsEnabled).toBe(true);
          expect(envB.settings.snoozePresets).toEqual(customSnooze);
          expect(envC.settings.snoozePresets).toEqual(customSnooze);
          expect(envDigest(envA)).toBe(envDigest(envB));
          expect(envDigest(envB)).toBe(envDigest(envC));

          // (b) Conflicting offline edits on A and B converge everywhere.
          envB.connected = false;
          yield* harness.publishDigests();
          editEnv(envA, { promptSuggestionsEnabled: false }, 2_000);
          editEnv(envB, { promptSuggestionsEnabled: true }, 2_500);
          envB.connected = true;
          yield* harness.publishDigests();
          yield* sync.reconcileNow;

          expect(envA.settings.promptSuggestionsEnabled).toBe(true);
          expect(envB.settings.promptSuggestionsEnabled).toBe(true);
          expect(envC.settings.promptSuggestionsEnabled).toBe(true);
          expect(envDigest(envA)).toBe(envDigest(envB));
          expect(envDigest(envB)).toBe(envDigest(envC));

          // (c) A freshly added environment picks up the synced settings.
          const envD = makeSimulatedEnv("env-d");
          yield* harness.addEnv(envD);
          yield* sync.reconcileNow;

          expect(envD.settings.threadGroupsEnabled).toBe(true);
          expect(envD.settings.snoozePresets).toEqual(customSnooze);
          expect(envD.settings.promptSuggestionsEnabled).toBe(true);
          expect(envDigest(envD)).toBe(envDigest(envA));

          // (e) A deliberately different machine stays different across peer edits.
          editEnv(
            envC,
            {
              threadGroupsEnabled: false,
              settingsSyncLocalOverrides: { threadGroupsEnabled: true },
            },
            3_000,
          );
          yield* harness.publishDigests();
          yield* sync.reconcileNow;

          expect(envC.settings.threadGroupsEnabled).toBe(false);
          expect(envA.settings.threadGroupsEnabled).toBe(true);
          expect(envB.settings.threadGroupsEnabled).toBe(true);

          // Another edit on A still leaves C's local override intact.
          editEnv(envA, { snoozeLimitedThreads: true }, 4_000);
          yield* harness.publishDigests();
          yield* sync.reconcileNow;
          expect(envC.settings.snoozeLimitedThreads).toBe(true);
          expect(envC.settings.threadGroupsEnabled).toBe(false);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("preserves two conflicting pre-existing custom values while converging digests", () =>
    Effect.gen(function* () {
      const presetA = [{ kind: "after" as const, minutes: 15 }];
      const presetB = [{ kind: "after" as const, minutes: 45 }];
      const envA = makeSimulatedEnv("env-a", {
        initialSettings: { snoozePresets: presetA },
      });
      const envB = makeSimulatedEnv("env-b", {
        initialSettings: { snoozePresets: presetB },
      });
      const harness = yield* makeHarness([envA, envB]);

      yield* Effect.gen(function* () {
        const sync = yield* SettingsSync.SettingsSync;
        yield* sync.reconcileNow;

        expect(envA.settings.snoozePresets).toEqual(presetA);
        expect(envB.settings.snoozePresets).toEqual(presetB);
        expect(envA.syncState.localOverrides).toContain("snoozePresets");
        expect(envDigest(envA)).toBe(envDigest(envB));
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("never reads from or writes to read-only environments", () =>
    Effect.gen(function* () {
      const writable = makeSimulatedEnv("env-mine");
      const readOnly = makeSimulatedEnv("env-guest", {
        initialSettings: { threadGroupsEnabled: true },
        writable: false,
      });
      const harness = yield* makeHarness([writable, readOnly]);

      yield* Effect.gen(function* () {
        const sync = yield* SettingsSync.SettingsSync;
        yield* sync.reconcileNow;

        expect(writable.settings.threadGroupsEnabled).toBe(false);
        expect(readOnly.getCalls).toEqual([]);
        expect(readOnly.mergeCalls).toEqual([]);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
