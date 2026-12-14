import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  EventId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ApprovalSummaryReactor from "./ApprovalSummaryReactor.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

type TurnItemUnchangedInput = Parameters<
  EventSink.EventSinkV2["Service"]["writeIfTurnItemUnchanged"]
>[0];

const MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const makeHarness = Effect.fn("makeApprovalSummaryReactorHarness")(function* (options: {
  readonly generateApprovalSummary: TextGeneration.TextGeneration["Service"]["generateApprovalSummary"];
  readonly beforeWrite?: (
    input: TurnItemUnchangedInput,
    sink: EventSink.EventSinkV2["Service"],
  ) => Effect.Effect<void, EventSink.EventSinkV2Error>;
  readonly onGetRuntimeRequest?: () => Effect.Effect<void>;
}) {
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const writes = yield* Queue.unbounded<{
    readonly committed: boolean;
    readonly input: TurnItemUnchangedInput;
  }>();

  const layerSql = Sqlite.layerMemory;
  const layerProjectionStoreBase = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerSql),
  );
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerSql));
  const layerEventStore = EventStore.layer.pipe(Layer.provide(layerSql));
  const layerRealSink = EventSink.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSql, layerEventStore, layerProjectionStoreBase)),
  );

  const layerWrappedSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      writeIfTurnItemUnchanged: Effect.fn("TestEventSink.writeIfTurnItemUnchanged")(function* (
        input: TurnItemUnchangedInput,
      ) {
        if (options.beforeWrite !== undefined) {
          yield* options.beforeWrite(input, sink);
        }
        const result = yield* sink.writeIfTurnItemUnchanged(input);
        yield* Queue.offer(writes, { committed: result.committed, input });
        return result;
      }),
    })),
  ).pipe(Layer.provide(layerRealSink));

  const layerWrappedProjections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (projections) => ({
      ...projections,
      getRuntimeRequest: (threadId, requestId) =>
        projections
          .getRuntimeRequest(threadId, requestId)
          .pipe(Effect.tap(() => options.onGetRuntimeRequest?.() ?? Effect.void)),
    })),
  ).pipe(Layer.provide(layerProjectionStoreBase));

  const orchestratorStub: Orchestrator.OrchestratorV2["Service"] = {
    resumeQueuedRuns: Effect.die("unused"),
    recoverDelegatedTasks: Effect.die("unused"),
    recoverDelegatedTask: () => Effect.die("unused"),
    cancelDelegatedTask: () => Effect.die("unused"),
    delegatedTaskResultPending: () => Effect.die("unused"),
    interruptRunFollowingRestart: () => Effect.die("unused"),
    restartContinuationPending: () => Effect.die("unused"),
    awaitRestartContinuation: () => Effect.die("unused"),
    dispatch: () => Effect.die("unused"),
    autoArmLimitRecovery: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    searchThread: () => Effect.die("unused"),
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("unused"),
    getMessageCount: () => Effect.die("unused"),
    getRunCount: () => Effect.die("unused"),
    getMessagesById: () => Effect.die("unused"),
    getTranscriptByteFloor: () => Effect.die("unused"),
    getTurnItem: () => Effect.die("unused"),
    getThreadRecords: () => Effect.die("unused"),
    getWorkspaceMoveBlocker: () => Effect.die("unused"),
    hasUnsettledCheckpointCapture: () => Effect.die("unused"),
    awaitActiveSteerDelivery: () => Effect.die("unused"),
    listAppOwnedChildThreadIds: () => Effect.die("unused"),
    findAppOwnedTaskThreadId: () => Effect.die("unused"),
    getThreadProjection: () => Effect.die("unused"),
    getCheckpointContext: () => Effect.die("unused"),
    getThreadSnapshot: () => Effect.die("unused"),
    getThreadSnapshotWindow: () => Effect.die("unused"),
    getPullRequestSnapshot: () => Effect.die("unused"),
    getAgentAwarenessSnapshot: () => Effect.die("unused"),
    getShellSnapshot: () => Effect.die("unused"),
    listActiveSubagentThreadIds: () => Effect.die("unused"),
    countThreads: () => Effect.die("unused"),
    listActiveShellIndex: () => Effect.die("unused"),
    listActiveThreads: () => Effect.die("unused"),
    listOlderSettledThreads: () => Effect.die("unused"),
    readShellSnapshot: () => Effect.die("unused"),
    getThreadShell: () => Effect.die("unused"),
    findGuestShareThreadId: () => Effect.die("unused"),
    getThreadLinkMetadata: () => Effect.die("unused"),
    getThreadTitles: () => Effect.die("unused"),
    getThreadEventSequence: () => Effect.die("unused"),
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: Stream.fromQueue(domainEvents),
    streamDomainEventsFrom: () => Stream.empty,
  };

  const layerDeps = Layer.mergeAll(
    layerWrappedSink,
    layerWrappedProjections,
    layerProjectStore,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layer)),
    ServerSettings.layerTest(),
    Layer.succeed(Orchestrator.OrchestratorV2, orchestratorStub),
    Layer.succeed(TextGeneration.TextGeneration, {
      generateCommitMessage: () => Effect.die("unused"),
      generatePrContent: () => Effect.die("unused"),
      generateBranchName: () => Effect.die("unused"),
      generateReviewGuide: () => Effect.die("unused"),
      generateTranscriptionPostProcessing: () => Effect.die("unused"),
      generateApprovalSummary: options.generateApprovalSummary,
      generateThreadTitle: () => Effect.die("unused"),
    }),
    FileSystem.layerNoop({
      exists: () => Effect.succeed(false),
    }),
  );

  return {
    domainEvents,
    writes,
    layer: ApprovalSummaryReactor.layer.pipe(Layer.provideMerge(layerDeps)),
  };
});

const seedApproval = Effect.fn("seedApproval")(function* (input: {
  readonly key: string;
  readonly prompt: string;
}) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const nowIso = DateTime.formatIso(now);
  const projectId = ProjectId.make(`project:${input.key}`);
  const threadId = ThreadId.make(`thread:${input.key}`);
  const runId = RunId.make(`run:${input.key}`);
  const nodeId = NodeId.make(`node:${input.key}`);
  const itemId = TurnItemId.make(`item:${input.key}`);
  const requestId = RuntimeRequestId.make(`request:${input.key}`);

  yield* projects
    .apply({
      sequence: 0,
      eventId: EventId.make(`event:project:${input.key}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: nowIso,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: `Project ${input.key}`,
        workspaceRoot: `/workspace/${input.key}`,
        defaultModelSelection: MODEL_SELECTION,
        scripts: [],
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    })
    .pipe(Effect.orDie);

  const approvalItem: ApprovalRequestTurnItem = {
    id: itemId,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    type: "approval_request",
    status: "waiting",
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    requestId,
    requestKind: "command",
    prompt: input.prompt,
  };

  const runtimeRequest: OrchestrationV2RuntimeRequest = {
    id: requestId,
    nodeId,
    providerTurnId: null,
    nativeRequestRef: null,
    kind: "command",
    status: "pending",
    responseCapability: {
      type: "live",
      providerSessionId: ProviderSessionId.make(`session:${input.key}`),
    },
    createdAt: now,
    resolvedAt: null,
  };

  const itemEvent: OrchestrationV2DomainEvent = {
    id: EventId.make(`event:turn-item:${input.key}:waiting`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: approvalItem,
  };

  yield* sink.write({
    events: [
      {
        id: EventId.make(`event:thread:${input.key}`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          id: threadId,
          projectId,
          title: `Thread ${input.key}`,
          createdBy: "user",
          creationSource: "web",
          providerInstanceId: MODEL_SELECTION.instanceId,
          modelSelection: MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          deletedAt: null,
          settledOverride: null,
          settledAt: null,
          snoozedUntil: null,
          snoozedAt: null,
          lastVisitedAt: null,
        },
      },
      {
        id: EventId.make(`event:runtime-request:${input.key}:pending`),
        type: "runtime-request.updated",
        threadId,
        runId,
        nodeId,
        occurredAt: now,
        payload: runtimeRequest,
      },
      itemEvent,
    ],
  });

  return {
    threadId,
    itemId,
    runtimeRequest,
    approvalItem,
    itemEvent,
  };
});

describe("ApprovalSummaryReactor", () => {
  it.effect("persists a generated summary for a waiting approval request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        generateApprovalSummary: () => Effect.succeed({ summary: "Run database migrations" }),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalSummaryReactor.ApprovalSummaryReactor;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* reactor.start();

        const seeded = yield* seedApproval({ key: "basic", prompt: "pnpm db:migrate" });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);

        const write = yield* Queue.take(harness.writes);
        assert.isTrue(write.committed);

        const persisted = yield* projections.getTurnItem({
          threadId: seeded.threadId,
          itemId: seeded.itemId,
        });
        assert.equal(persisted?.type, "approval_request");
        if (persisted?.type === "approval_request") {
          assert.equal(persisted.summary, "Run database migrations");
          assert.equal(persisted.prompt, "pnpm db:migrate");
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect("cancels in-flight generation when runtime-request.updated resolves the request", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<TextGeneration.ApprovalSummaryGenerationResult>();

      const harness = yield* makeHarness({
        generateApprovalSummary: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(gate)),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ApprovalSummaryReactor.ApprovalSummaryReactor;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* reactor.start();

        const seeded = yield* seedApproval({ key: "cancel", prompt: "rm -rf /tmp" });
        yield* Queue.offer(harness.domainEvents, seeded.itemEvent);
        yield* Deferred.await(started);

        const now = yield* DateTime.now;
        const resolvedEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("event:runtime-request:cancel:resolved"),
          type: "runtime-request.updated",
          threadId: seeded.threadId,
          occurredAt: now,
          payload: { ...seeded.runtimeRequest, status: "resolved", resolvedAt: now },
        };
        yield* sink.write({ events: [resolvedEvent] });
        yield* Queue.offer(harness.domainEvents, resolvedEvent);

        yield* Deferred.await(interrupted);
        yield* TestClock.adjust(0);
        assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

        const persisted = yield* projections.getTurnItem({
          threadId: seeded.threadId,
          itemId: seeded.itemId,
        });
        assert.equal(persisted?.type, "approval_request");
        if (persisted?.type === "approval_request") {
          assert.isUndefined(persisted.summary);
        }
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "skips persisting an obsolete summary when the runtime request resolves before commit without a cancellation event",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const gate = yield* Deferred.make<TextGeneration.ApprovalSummaryGenerationResult>();
        const runtimeRequestChecked = yield* Deferred.make<void>();

        const harness = yield* makeHarness({
          generateApprovalSummary: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(gate))),
          onGetRuntimeRequest: () =>
            Deferred.succeed(runtimeRequestChecked, undefined).pipe(Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalSummaryReactor.ApprovalSummaryReactor;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({
            key: "resolved-race",
            prompt: "docker system prune",
          });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);
          yield* Deferred.await(started);

          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("event:runtime-request:resolved-race:resolved"),
                type: "runtime-request.updated",
                threadId: seeded.threadId,
                occurredAt: now,
                payload: { ...seeded.runtimeRequest, status: "resolved", resolvedAt: now },
              },
            ],
          });

          yield* Deferred.succeed(gate, { summary: "Obsolete summary" });
          yield* Deferred.await(runtimeRequestChecked);
          yield* TestClock.adjust(0);
          assert.isTrue(Option.isNone(yield* Queue.poll(harness.writes)));

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.isUndefined(persisted.summary);
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "cancels stale generation and reschedules when turn-item.updated refreshes fields",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const firstInterrupted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<TextGeneration.ApprovalSummaryGenerationResult>();
        const prompts: Array<string> = [];

        const harness = yield* makeHarness({
          generateApprovalSummary: (input) => {
            prompts.push(input.prompt ?? "");
            if (input.prompt === "git status") {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(firstGate)),
                Effect.onInterrupt(() => Deferred.succeed(firstInterrupted, undefined)),
              );
            }
            return Effect.succeed({ summary: "Force-push main branch" });
          },
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalSummaryReactor.ApprovalSummaryReactor;
          const sink = yield* EventSink.EventSinkV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({ key: "refresh", prompt: "git status" });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);
          yield* Deferred.await(firstStarted);

          const now = yield* DateTime.now;
          const refreshedEvent: OrchestrationV2DomainEvent = {
            id: EventId.make("event:turn-item:refresh:updated"),
            type: "turn-item.updated",
            threadId: seeded.threadId,
            occurredAt: now,
            payload: {
              ...seeded.approvalItem,
              prompt: "git push --force origin main",
              updatedAt: now,
            },
          };
          yield* sink.write({ events: [refreshedEvent] });
          yield* Queue.offer(harness.domainEvents, refreshedEvent);

          yield* Deferred.await(firstInterrupted);
          const write = yield* Queue.take(harness.writes);
          assert.isTrue(write.committed);
          assert.deepEqual(prompts, ["git status", "git push --force origin main"]);

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.equal(persisted.prompt, "git push --force origin main");
            assert.equal(persisted.summary, "Force-push main branch");
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "recovers from an eventSink.writeIfTurnItemUnchanged conflict and writes only the refreshed summary",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<TextGeneration.ApprovalSummaryGenerationResult>();
        let injectedConflict = false;

        const harness = yield* makeHarness({
          generateApprovalSummary: (input) => {
            if (input.prompt === "ls -la") {
              return Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Deferred.await(firstGate)),
              );
            }
            return Effect.succeed({ summary: "Make /tmp/app world-writable" });
          },
          beforeWrite: Effect.fn("beforeWriteConflict")(function* (input, sink) {
            if (injectedConflict || input.expected.type !== "approval_request") return;
            injectedConflict = true;
            const now = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:turn-item:cas:conflict"),
                  type: "turn-item.updated",
                  threadId: input.expected.threadId,
                  occurredAt: now,
                  payload: {
                    ...input.expected,
                    prompt: "chmod -R 777 /tmp/app",
                    updatedAt: now,
                  },
                },
              ],
            });
          }),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ApprovalSummaryReactor.ApprovalSummaryReactor;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          yield* reactor.start();

          const seeded = yield* seedApproval({ key: "cas", prompt: "ls -la" });
          yield* Queue.offer(harness.domainEvents, seeded.itemEvent);
          yield* Deferred.await(firstStarted);
          yield* Deferred.succeed(firstGate, { summary: "List directory contents" });

          const firstWrite = yield* Queue.take(harness.writes);
          assert.isFalse(firstWrite.committed);

          const secondWrite = yield* Queue.take(harness.writes);
          assert.isTrue(secondWrite.committed);

          const persisted = yield* projections.getTurnItem({
            threadId: seeded.threadId,
            itemId: seeded.itemId,
          });
          assert.equal(persisted?.type, "approval_request");
          if (persisted?.type === "approval_request") {
            assert.equal(persisted.prompt, "chmod -R 777 /tmp/app");
            assert.equal(persisted.summary, "Make /tmp/app world-writable");
          }
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
  );
});
