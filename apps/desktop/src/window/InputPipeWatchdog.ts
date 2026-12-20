import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

// Event-driven watchdog for Chromium's browser-side WidgetInputHandler wedge
// (pingdotgg/t3code#39329, electron/electron#56084). Arms on blur->focus and real browser input,
// never polls continuously, and reloads only after two missed canaries while IPC stays healthy.

export interface InputPipeProbeRequest {
  readonly probeId: number;
  /** Null when recovery is unavailable (cooldown/budget), skipping hit-test and canary arming. */
  readonly canaryPoint: { readonly x: number; readonly y: number } | null;
  /** When non-null, input at least this fresh proves health without a hit-test or canary. */
  readonly freshWindowMs: number | null;
}

const InputPipeProbeReply = Schema.Struct({
  probeId: Schema.Int,
  trustedInputSeq: Schema.Int,
  msSinceLastTrustedInput: Schema.NullOr(Schema.Number),
  // False when the page is hidden or the canary point does not hit the host document.
  canaryTargetsApp: Schema.Boolean,
});
export type InputPipeProbeReply = typeof InputPipeProbeReply.Type;
const isInputPipeProbeReply = Schema.is(InputPipeProbeReply);

export interface InputPipeRecoveryDetails {
  readonly trigger: "focus" | "input";
  readonly attempt: number;
  readonly probeLatencyMs: number;
}

interface InputPipeWatchdogOptions {
  readonly isWindowEligible: () => boolean;
  readonly sendProbe: (request: InputPipeProbeRequest) => void;
  readonly sendCanaryMouseMove: (x: number, y: number) => void;
  readonly onRecover: (details: InputPipeRecoveryDetails) => void;
}

export const INPUT_PIPE_ACK_GRACE_MS = 250;
export const INPUT_PIPE_FOCUS_SETTLE_MS = 300;
export const INPUT_PIPE_CANARY_SETTLE_MS = 300;
export const INPUT_PIPE_CANARY_RETRY_DELAY_MS = 350;
export const INPUT_PIPE_PROBE_TIMEOUT_MS = 500;
export const INPUT_PIPE_HEALTHY_COOLDOWN_MS = 2_000;
export const INPUT_PIPE_RECOVERY_COOLDOWN_MS = 30_000;
const INPUT_PIPE_MAX_CONSECUTIVE_RECOVERIES = 3;
// Real input this soon before the trigger still counts as arriving after it.
const INPUT_PIPE_TRIGGER_SLACK_MS = 50;

export const makeInputPipeWatchdog = Effect.fn("desktop.window.makeInputPipeWatchdog")(function* (
  options: InputPipeWatchdogOptions,
) {
  const clock = yield* Clock.Clock;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const nowMs = () => clock.currentTimeMillisUnsafe();

  let ready = false;
  let hasBlurredSinceLoad = false;
  let lastHealthyAtMs = -Infinity;
  let lastRecoveryAtMs = -Infinity;
  let consecutiveRecoveries = 0;
  let activeCheckId = 0;
  let activeFiber: Fiber.Fiber<void> | undefined;
  let nextProbeId = 1;
  let canaryIndex = 0;
  let pendingProbe:
    | { readonly probeId: number; readonly deferred: Deferred.Deferred<InputPipeProbeReply> }
    | undefined;

  const cancelActiveCheck = () => {
    activeCheckId += 1;
    if (activeFiber !== undefined) {
      runFork(Fiber.interrupt(activeFiber));
      activeFiber = undefined;
    }
  };

  const canProbe = () => ready && options.isWindowEligible();
  const isCurrent = (checkId: number) => checkId === activeCheckId && canProbe();

  // Alternate x so Chromium cannot coalesce consecutive synthetic moves. The main window has a
  // minimum size, so (1|2, 1) is always inside its content area.
  const nextCanaryX = () => 1 + (canaryIndex++ % 2);

  const isWithinWindow = (sinceMs: number, windowMs: number) => {
    const elapsed = nowMs() - sinceMs;
    return elapsed >= 0 && elapsed < windowMs;
  };

  const markHealthy = () => {
    consecutiveRecoveries = 0;
    lastHealthyAtMs = nowMs();
  };

  const canRecover = () =>
    !isWithinWindow(lastRecoveryAtMs, INPUT_PIPE_RECOVERY_COOLDOWN_MS) &&
    consecutiveRecoveries < INPUT_PIPE_MAX_CONSECUTIVE_RECOVERIES;

  // Null when the renderer does not answer in time.
  const probe = Effect.fnUntraced(function* (
    canaryPoint: InputPipeProbeRequest["canaryPoint"],
    freshWindowMs: number | null,
  ) {
    const probeId = nextProbeId++;
    const sentAtMs = nowMs();
    const deferred = yield* Deferred.make<InputPipeProbeReply>();
    const entry = { probeId, deferred };
    pendingProbe = entry;
    const reply = yield* Effect.try({
      try: () => options.sendProbe({ probeId, canaryPoint, freshWindowMs }),
      catch: () => null,
    }).pipe(
      Effect.andThen(Deferred.await(deferred)),
      Effect.timeoutOption(INPUT_PIPE_PROBE_TIMEOUT_MS),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      Effect.ensuring(
        Effect.sync(() => {
          if (pendingProbe === entry) pendingProbe = undefined;
        }),
      ),
    );
    return reply === null ? null : { ...reply, latencyMs: Math.max(0, nowMs() - sentAtMs) };
  });

  const canaryRoundTrip = Effect.fnUntraced(function* (checkId: number, x: number) {
    const sent = yield* Effect.isSuccess(
      Effect.try({ try: () => options.sendCanaryMouseMove(x, 1), catch: () => null }),
    );
    if (!sent) return null;
    yield* Effect.sleep(INPUT_PIPE_CANARY_SETTLE_MS);
    if (!isCurrent(checkId)) return null;
    const verification = yield* probe({ x, y: 1 }, null);
    return verification?.canaryTargetsApp && isCurrent(checkId) ? verification : null;
  });

  const startCheck = (trigger: InputPipeRecoveryDetails["trigger"], initialDelayMs: number) => {
    const checkId = ++activeCheckId;
    const triggerAtMs = nowMs();

    const program = Effect.gen(function* () {
      yield* Effect.sleep(initialDelayMs);
      if (!isCurrent(checkId)) return;

      const x = nextCanaryX();
      // Cap elapsed so a system sleep mid-check cannot treat stale pre-sleep input as fresh.
      const freshWindowMs =
        Math.min(Math.max(0, nowMs() - triggerAtMs), initialDelayMs + INPUT_PIPE_PROBE_TIMEOUT_MS) +
        INPUT_PIPE_TRIGGER_SLACK_MS;
      const baseline = yield* probe(canRecover() ? { x, y: 1 } : null, freshWindowMs);
      if (baseline === null || !isCurrent(checkId)) return;
      if (baseline.trustedInputSeq > 0) consecutiveRecoveries = 0;
      if (
        baseline.msSinceLastTrustedInput !== null &&
        baseline.msSinceLastTrustedInput <= freshWindowMs
      ) {
        markHealthy();
        return;
      }
      if (!canRecover()) {
        // Throttle further probes while recovery is unavailable without resetting recovery budget.
        lastHealthyAtMs = nowMs();
        return;
      }
      if (!baseline.canaryTargetsApp) return;

      const delivered = (reply: InputPipeProbeReply) =>
        reply.trustedInputSeq > baseline.trustedInputSeq;
      let verification = yield* canaryRoundTrip(checkId, x);
      if (verification !== null && !delivered(verification)) {
        // A single missed canary can be transient; only a second miss counts as a wedge.
        yield* Effect.sleep(INPUT_PIPE_CANARY_RETRY_DELAY_MS);
        verification = isCurrent(checkId) ? yield* canaryRoundTrip(checkId, nextCanaryX()) : null;
      }
      if (verification === null) return;
      if (delivered(verification)) {
        markHealthy();
        return;
      }

      if (!canRecover()) return;
      ready = false;
      lastRecoveryAtMs = nowMs();
      consecutiveRecoveries += 1;
      options.onRecover({
        trigger,
        attempt: consecutiveRecoveries,
        probeLatencyMs: verification.latencyMs,
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (checkId === activeCheckId) activeFiber = undefined;
        }),
      ),
    );

    activeFiber = runFork(program);
  };

  return {
    onDidFinishLoad() {
      cancelActiveCheck();
      ready = true;
      hasBlurredSinceLoad = false;
      lastHealthyAtMs = -Infinity;
    },
    /** Stops checking until the next `onDidFinishLoad` (navigation, crash, or close). */
    disarm() {
      cancelActiveCheck();
      ready = false;
    },
    onBlur() {
      hasBlurredSinceLoad = true;
      cancelActiveCheck();
    },
    onFocus() {
      if (!hasBlurredSinceLoad || !canProbe()) return;
      hasBlurredSinceLoad = false;
      cancelActiveCheck();
      startCheck("focus", INPUT_PIPE_FOCUS_SETTLE_MS);
    },
    onBrowserInput() {
      // Cheap checks first: this runs on every key, click, and wheel event.
      if (
        !ready ||
        activeFiber !== undefined ||
        isWithinWindow(lastHealthyAtMs, INPUT_PIPE_HEALTHY_COOLDOWN_MS)
      ) {
        return;
      }
      if (!options.isWindowEligible()) return;
      startCheck("input", INPUT_PIPE_ACK_GRACE_MS);
    },
    onProbeReply(raw: unknown) {
      if (isInputPipeProbeReply(raw) && pendingProbe?.probeId === raw.probeId) {
        Deferred.doneUnsafe(pendingProbe.deferred, Exit.succeed(raw));
      }
    },
  };
});
