import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type OrchestrationV2TurnItem, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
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
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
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

  const inFlight = new Map<
    string,
    { readonly threadId: ThreadId; fiber?: Fiber.Fiber<void, never> }
  >();
  const attempted = new Set<string>();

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

  const summarize = Effect.fn("ApprovalSummaryReactor.summarize")(
    function* (threadId: ThreadId, item: ApprovalRequestTurnItem) {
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
        (runtimeRequest !== undefined && runtimeRequest.status !== "pending")
      ) {
        return;
      }

      const id = yield* idAllocator.allocate.event({ threadId });
      const now = yield* DateTime.now;
      yield* eventSink.writeIfTurnItemUnchanged({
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
            const item = event.payload;
            const key = `${event.threadId}:${item.requestId}`;
            if (item.status !== "waiting") {
              cancel(key);
              return;
            }
            if (
              item.summary !== undefined ||
              item.pushHooks !== undefined ||
              !hasSummarizableContent(item) ||
              attempted.has(key)
            ) {
              return;
            }
            if (attempted.size >= MAX_ATTEMPTED_KEYS) {
              const oldest = attempted.values().next().value;
              if (oldest !== undefined) attempted.delete(oldest);
            }
            attempted.add(key);
            // Register before forking so a synchronous finish or cancellation cannot leave a stale entry.
            const entry: { readonly threadId: ThreadId; fiber?: Fiber.Fiber<void, never> } = {
              threadId: event.threadId,
            };
            inFlight.set(key, entry);
            const fiber = yield* summarize(event.threadId, item).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (inFlight.get(key) === entry) inFlight.delete(key);
                }),
              ),
              Effect.forkIn(scope, { startImmediately: true }),
            );
            if (inFlight.get(key) === entry) {
              entry.fiber = fiber;
            } else if (fiber.pollUnsafe() === undefined) {
              fiber.interruptUnsafe();
            }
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

  return ApprovalSummaryReactor.of({ start });
});

export const layer = Layer.effect(ApprovalSummaryReactor, make);
