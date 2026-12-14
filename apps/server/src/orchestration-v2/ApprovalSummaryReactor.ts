import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type OrchestrationV2TurnItem, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const MAX_CONCURRENT_SUMMARIES = 4;
const MAX_ATTEMPTED_KEYS = 2048;

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

export class ApprovalSummaryReactor extends Context.Service<
  ApprovalSummaryReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ApprovalSummaryReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_SUMMARIES);

  type InFlightEntry = { readonly threadId: ThreadId; fiber?: Fiber.Fiber<void, never> };
  const inFlight = new Map<string, InFlightEntry>();
  const attempted = new Map<string, string>();
  const activeRuns = yield* FiberSet.make<void, never>();

  const cancel = (key: string) => {
    const entry = inFlight.get(key);
    if (!entry) return;
    inFlight.delete(key);
    entry.fiber?.interruptUnsafe();
  };

  const cancelThread = (threadId: ThreadId) => {
    for (const [key, entry] of inFlight) {
      if (entry.threadId === threadId) cancel(key);
    }
  };

  const hasSummarizableContent = (item: ApprovalRequestTurnItem) =>
    Boolean(item.prompt?.trim() || item.reason?.trim() || item.appName?.trim());

  const approvalContentKey = (item: ApprovalRequestTurnItem) =>
    JSON.stringify([
      item.requestKind,
      item.prompt ?? null,
      item.reason ?? null,
      item.appName ?? null,
      item.pushHooks === undefined ? 0 : 1,
    ]);

  const schedule = Effect.fn("ApprovalSummaryReactor.schedule")(function* (
    threadId: ThreadId,
    item: ApprovalRequestTurnItem,
    scope: Scope.Scope,
  ): Effect.fn.Return<void> {
    const key = `${threadId}:${item.requestId}`;
    if (
      item.status !== "waiting" ||
      item.summary !== undefined ||
      item.pushHooks !== undefined ||
      !hasSummarizableContent(item)
    ) {
      cancel(key);
      return;
    }
    const contentKey = approvalContentKey(item);
    if (attempted.get(key) === contentKey) {
      return;
    }
    cancel(key);
    if (!attempted.has(key) && attempted.size >= MAX_ATTEMPTED_KEYS) {
      const oldest = attempted.keys().next().value;
      if (oldest !== undefined) attempted.delete(oldest);
    }
    attempted.set(key, contentKey);
    // Register before forking so a synchronous finish or cancellation cannot leave a stale entry.
    const entry: InFlightEntry = { threadId };
    inFlight.set(key, entry);
    const fiber = yield* summarize(threadId, item, contentKey, entry, scope).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (inFlight.get(key) === entry) inFlight.delete(key);
        }),
      ),
      Effect.forkIn(scope, { startImmediately: true }),
    );
    FiberSet.addUnsafe(activeRuns, fiber);
    if (inFlight.get(key) === entry) {
      entry.fiber = fiber;
    } else if (fiber.pollUnsafe() === undefined) {
      fiber.interruptUnsafe();
    }
  });

  const summarize = Effect.fn("ApprovalSummaryReactor.summarize")(
    function* (
      threadId: ThreadId,
      item: ApprovalRequestTurnItem,
      contentKey: string,
      entry: InFlightEntry,
      scope: Scope.Scope,
    ) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null) return;

      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return;

      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
      ).settings;

      const worktreePath = thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const cwd = worktreeExists ? worktreePath : project.value.workspaceRoot;

      const result = yield* semaphore.withPermits(1)(
        textGeneration.generateApprovalSummary({
          cwd,
          requestKind: item.requestKind,
          ...(item.prompt ? { prompt: item.prompt } : {}),
          ...(item.reason ? { reason: item.reason } : {}),
          ...(item.appName ? { appName: item.appName } : {}),
          projectTitle: project.value.title,
          modelSelection: settings.textGenerationModelSelection,
          projectId: thread.projectId,
          responseTimeout: "30 seconds",
        }),
      );

      const current = yield* projections.getTurnItem({ threadId, itemId: item.id });
      const runtimeRequest = yield* projections.getRuntimeRequest(threadId, item.requestId);
      if (
        current?.type !== "approval_request" ||
        current.status !== "waiting" ||
        current.summary !== undefined ||
        current.pushHooks !== undefined ||
        (runtimeRequest !== undefined && runtimeRequest.status !== "pending")
      ) {
        return;
      }

      const key = `${threadId}:${item.requestId}`;
      if (approvalContentKey(current) !== contentKey) {
        // Detach this run first so schedule's cancel(key) does not interrupt the active fiber before spawning the replacement.
        if (inFlight.get(key) === entry) inFlight.delete(key);
        yield* schedule(threadId, current, scope);
        return;
      }

      const id = yield* idAllocator.allocate.event({ threadId });
      const now = yield* DateTime.now;
      const write = yield* eventSink.writeIfTurnItemUnchanged({
        expected: current,
        events: [
          {
            id,
            type: "turn-item.updated",
            threadId,
            ...(current.runId === null ? {} : { runId: current.runId }),
            ...(current.nodeId === null ? {} : { nodeId: current.nodeId }),
            occurredAt: now,
            payload: { ...current, summary: result.summary, updatedAt: now },
          },
        ],
      });
      if (!write.committed) {
        const latest = yield* projections.getTurnItem({ threadId, itemId: item.id });
        const latestRuntimeRequest = yield* projections.getRuntimeRequest(threadId, item.requestId);
        if (
          latest?.type === "approval_request" &&
          latest.status === "waiting" &&
          latest.summary === undefined &&
          latest.pushHooks === undefined &&
          (latestRuntimeRequest === undefined || latestRuntimeRequest.status === "pending") &&
          approvalContentKey(latest) !== contentKey
        ) {
          if (inFlight.get(key) === entry) inFlight.delete(key);
          yield* schedule(threadId, latest, scope);
        }
      }
    },
    (effect, threadId, item) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Approval summary generation failed", {
                threadId,
                requestId: item.requestId,
                cause,
              }),
        ),
      ),
  );

  const start: ApprovalSummaryReactor["Service"]["start"] = Effect.fn(
    "ApprovalSummaryReactor.start",
  )(function* () {
    const scope = yield* Effect.scope;
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        Effect.gen(function* () {
          if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
            yield* schedule(event.threadId, event.payload, scope);
            return;
          }
          if (event.type === "runtime-request.updated" && event.payload.status !== "pending") {
            cancel(`${event.threadId}:${event.payload.id}`);
            return;
          }
          if (event.type === "thread.deleted") {
            cancelThread(event.threadId);
          }
        }),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Approval summary event stream failed", { cause }),
        ),
      ),
    );
  });

  return ApprovalSummaryReactor.of({
    start,
    drain: FiberSet.awaitEmpty(activeRuns),
  });
});

export const layer = Layer.effect(ApprovalSummaryReactor, make);
