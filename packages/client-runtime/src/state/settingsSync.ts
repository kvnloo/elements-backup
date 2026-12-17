import {
  type EnvironmentId,
  type SettingsSyncEntries,
  type SettingsSyncSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import { computeSettingsSyncDigest, mergeSettingsSyncEntries } from "@t3tools/shared/settingsSync";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { request } from "../rpc/client.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import { runEnvironmentRpcCommand } from "./runtime.ts";

/**
 * Reconciles synced settings across connected, writable environments without a leader.
 * Compares live digests from `EnvironmentServers`, fetches stamped maps only when digests
 * differ, merges them with the shared LWW rule, and sends the union to every stale peer.
 */
export class SettingsSync extends Context.Service<
  SettingsSync,
  {
    readonly reconcileNow: Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/state/settingsSync") {}

function roundKeyFor(digests: ReadonlyMap<EnvironmentId, string>): string {
  return [...digests.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([environmentId, digest]) => `${environmentId}:${digest}`)
    .join("|");
}

const make = Effect.fn("SettingsSync.make")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const servers = yield* EnvironmentServers.EnvironmentServers;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  const reconcileLock = yield* Semaphore.make(1);
  const wakeups = yield* Queue.sliding<void>(1);
  const lastAttemptedRoundKeyRef = yield* Ref.make<string | null>(null);

  const reconcileOnce = Effect.fn("SettingsSync.reconcileOnce")(function* () {
    const digests = yield* SubscriptionRef.get(servers.liveSyncDigests);
    if (digests.size < 2 || new Set(digests.values()).size <= 1) {
      yield* Ref.set(lastAttemptedRoundKeyRef, null);
      return;
    }

    const roundKey = roundKeyFor(digests);
    if ((yield* Ref.get(lastAttemptedRoundKeyRef)) === roundKey) {
      return;
    }

    const candidates = [...digests.entries()].map(([environmentId, digest]) => ({
      environmentId,
      digest,
    }));

    const authorized = yield* Effect.forEach(
      candidates,
      (candidate) =>
        sessions.authorize(candidate.environmentId, WS_METHODS.serverMergeSyncedSettings).pipe(
          Effect.as(Option.some(candidate)),
          Effect.orElseSucceed(() => Option.none<typeof candidate>()),
        ),
      { concurrency: "unbounded" },
    );
    const writable = authorized.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
    if (writable.length < 2 || new Set(writable.map((entry) => entry.digest)).size <= 1) {
      yield* Ref.set(lastAttemptedRoundKeyRef, roundKey);
      return;
    }

    // Fetch once per distinct digest rather than once per environment.
    const representativesByDigest = new Map<string, EnvironmentId>();
    for (const entry of writable) {
      if (!representativesByDigest.has(entry.digest)) {
        representativesByDigest.set(entry.digest, entry.environmentId);
      }
    }

    const snapshots = yield* Effect.forEach(
      [...representativesByDigest.values()],
      (environmentId) =>
        registry.run(environmentId, request(WS_METHODS.serverGetSyncedSettings, {})).pipe(
          Effect.asSome,
          Effect.catch((error) =>
            Effect.logWarning("Could not read synced settings snapshot for reconciliation.").pipe(
              Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
              Effect.as(Option.none<SettingsSyncSnapshot>()),
            ),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const fetched = snapshots.flatMap((entry) => (Option.isSome(entry) ? [entry.value] : []));
    if (fetched.length < 2) {
      return;
    }

    let mergedEntries: SettingsSyncEntries = {};
    for (const snapshot of fetched) {
      mergedEntries = mergeSettingsSyncEntries(mergedEntries, snapshot.entries);
    }
    const mergedDigest = computeSettingsSyncDigest(mergedEntries);

    yield* Ref.set(lastAttemptedRoundKeyRef, roundKey);

    const staleTargets = writable.filter((entry) => entry.digest !== mergedDigest);
    if (staleTargets.length === 0) {
      return;
    }

    yield* Effect.forEach(
      staleTargets,
      ({ environmentId }) =>
        runEnvironmentRpcCommand(environmentId, WS_METHODS.serverMergeSyncedSettings, {
          entries: mergedEntries,
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
          Effect.provideService(EnvironmentSessions.EnvironmentSessions, sessions),
          Effect.catch((error) =>
            Effect.logWarning("Could not merge synced settings onto environment.").pipe(
              Effect.annotateLogs({ environmentId, ...safeErrorLogAttributes(error) }),
              Effect.asVoid,
            ),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  const reconcileNow = reconcileLock.withPermits(1)(reconcileOnce());

  yield* SubscriptionRef.changes(servers.liveSyncDigests).pipe(
    Stream.runForEach(() => Queue.offer(wakeups, undefined).pipe(Effect.asVoid)),
    Effect.forkScoped,
  );

  yield* Effect.forever(Queue.take(wakeups).pipe(Effect.andThen(reconcileNow))).pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkScoped,
  );

  return SettingsSync.of({ reconcileNow });
});

export const layer = Layer.effect(SettingsSync, make());
