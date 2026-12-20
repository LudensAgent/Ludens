import { describe, expect, it } from "vitest";
import {
  applySessionEvent,
  emptySessionModel,
  reduceSessionEvents,
  type SessionLiveModel,
} from "@ludensagent/web/stream/session-model";
import type { StreamEvent } from "@ludensagent/web/stream/store";

function frame(
  id: number,
  type: string,
  data: unknown,
  at = 1_000 + id
): StreamEvent {
  return { id, type, data, at };
}

function reduce(events: readonly StreamEvent[]): SessionLiveModel {
  return reduceSessionEvents(events);
}

describe("session live model", () => {
  it("projects runs, calls, executions and observed facts", () => {
    const model = reduce([
      frame(1, "run.started", {
        runId: "run-1",
        turnId: "turn-1",
        trigger: { type: "scheduled", reason: "first_run" },
        reasoningMode: "fast",
        modeDecisionSource: "event_suggestion",
        startedAt: 1_001,
      }),
      frame(2, "model.call", {
        phase: "before",
        model: "fast-model",
        messageCount: 3,
        toolCount: 1,
        maxOutputTokens: 100,
        ttftMs: null,
        runId: "run-1",
        turnId: "turn-1",
        operationId: "call-1",
      }),
      frame(3, "model.call", {
        phase: "after",
        model: "fast-model",
        durationMs: 9,
        runId: "run-1",
        turnId: "turn-1",
        operationId: "call-1",
        outcome: {
          outcome: "success",
          value: {
            finishReason: "stop",
            usage: {
              inputTokens: 100,
              outputTokens: 10,
              cacheReadTokens: 80,
              cacheMissTokens: 20,
            },
          },
        },
        ttftMs: null,
      }),
      frame(4, "context.built", { perSourceTrace: null }),
      frame(5, "tool.batch", { phase: "after", callCount: 1, argumentSummaries: null }),
      frame(6, "model.output", {
        runId: "run-1",
        content: "hello",
        toolCalls: [{ id: "call-1", name: "skill__execute" }],
      }),
      frame(7, "execution.progress", {
        executionId: "exec-1",
        type: "progress",
        status: "running",
        summary: "moving",
        occurredAt: 1_111,
      }),
      frame(8, "execution.result", {
        executionId: "exec-1",
        type: "completed",
        status: "completed",
        summary: "done",
        occurredAt: 1_120,
      }),
      frame(9, "world.ingest", {
        revision: "r2",
        accepted: 1,
        rejected: 0,
        conflicts: 0,
        issueCodes: [],
      }),
      frame(10, "event.decision", {
        eventCount: 2,
        eventIds: ["e1", "e2"],
        handling: "wakeup",
        urgency: "high",
        wakeup: true,
        deferred: false,
      }),
      frame(11, "driver.tick", { type: "scheduled", reason: "idle_heartbeat" }),
      frame(12, "session.state", {
        sessionKey: "alpha",
        phase: "running",
        change: "start",
      }),
      frame(13, "adapter.health", { state: "ready", since: 1 }),
      frame(14, "skill.lifecycle", {
        observationId: "o1",
        operation: "create",
        status: "candidate",
        recordedAt: 1_014,
      }),
      frame(15, "run.finished", {
        runId: "run-1",
        status: "completed",
        modelCallCount: 1,
        toolCallCount: 1,
        durationMs: 20,
        failure: null,
      }),
      frame(16, "run.started", {}),
    ]);

    expect(model.phase).toBe("running");
    expect(model.phaseChange).toBe("start");
    expect(model.adapterHealth).toMatchObject({ state: "ready" });
    expect(model.skillEvents).toHaveLength(1);
    expect(model.malformedEvents).toBe(1);
    expect(model.modelCalls).toHaveLength(1);
    expect(model.modelCalls[0]).toMatchObject({
      model: "fast-model",
      runId: "run-1",
      turnId: "turn-1",
      operationId: "call-1",
      durationMs: 9,
      finishReason: "stop",
      inputTokens: 100,
      outputTokens: 10,
      cacheReadTokens: 80,
      cacheMissTokens: 20,
      outcome: "success",
      paired: true,
    });
    expect(model.runs).toHaveLength(1);
    expect(model.runs[0]).toMatchObject({
      id: "run-1",
      status: "completed",
      reasoningMode: "fast",
      modeDecisionSource: "event_suggestion",
      output: "hello",
      toolCalls: [{ id: "call-1", name: "skill__execute" }],
      modelCallCount: 1,
      toolCallCount: 1,
      durationMs: 20,
      failure: null,
    });
    expect(model.runs[0]?.startedAt).toBe(1_001);
    expect(model.runs[0]?.finishedAt).toBe(1_015);
    expect(model.executions["exec-1"]).toMatchObject({
      status: "completed",
      type: "completed",
      summary: "done",
      occurredAt: 1_120,
    });
    expect(model.worldIngests[0]).toMatchObject({
      accepted: 1,
      rejected: 0,
      conflicts: 0,
      revision: "r2",
    });
    expect(model.eventDecisions[0]).toMatchObject({
      handling: "wakeup",
      eventCount: 2,
      at: 1_010,
    });
    expect(model.heartbeats[0]).toMatchObject({
      reason: "idle_heartbeat",
    });
  });

  it("pairs model calls by operation id instead of position", () => {
    const model = reduce([
      frame(1, "model.call", {
        phase: "before",
        model: "fast-model",
        operationId: "call-a",
        ttftMs: null,
      }),
      frame(2, "model.call", {
        phase: "before",
        model: "fast-model",
        operationId: "call-b",
        ttftMs: null,
      }),
      frame(3, "model.call", {
        phase: "after",
        model: "fast-model",
        operationId: "call-a",
        durationMs: 5,
        ttftMs: null,
      }),
    ]);
    expect(model.modelCalls).toHaveLength(2);
    const first = model.modelCalls.find((call) => call.operationId === "call-a");
    const second = model.modelCalls.find((call) => call.operationId === "call-b");
    expect(first).toMatchObject({ paired: true, durationMs: 5 });
    expect(second).toMatchObject({ paired: false });
    expect(second?.durationMs).toBeUndefined();
  });

  it("never associates an unmatched explicit call id by position", () => {
    const model = reduce([
      frame(1, "model.call", {
        phase: "before",
        model: "fast-model",
        operationId: "call-a",
        ttftMs: null,
      }),
      frame(2, "model.call", {
        phase: "after",
        model: "fast-model",
        operationId: "call-z",
        durationMs: 7,
        ttftMs: null,
      }),
    ]);
    expect(model.modelCalls).toHaveLength(2);
    const before = model.modelCalls.find((call) => call.operationId === "call-a");
    const after = model.modelCalls.find((call) => call.operationId === "call-z");
    expect(before).toMatchObject({ paired: false });
    expect(before?.durationMs).toBeUndefined();
    expect(after).toMatchObject({ paired: true, durationMs: 7 });
  });

  it("keeps unknown world counts unknown instead of zero", () => {
    const model = reduce([
      frame(1, "world.ingest", { accepted: 0, rejected: 1, reason: "late" }),
    ]);
    expect(model.worldIngests[0]).toMatchObject({ accepted: 0, rejected: 1 });
    expect(model.worldIngests[0]?.duplicate).toBeUndefined();
    expect(model.worldIngests[0]?.failed).toBeUndefined();
  });

  it("ignores malformed frames and unknown event types", () => {
    const model = reduce([
      frame(1, "run.started", { runId: 42 }),
      frame(2, "model.call", { phase: "sideways" }),
      frame(3, "unknown.event", {}),
      frame(4, "gap", { since: 1, reason: "buffer_overflow" }),
    ]);
    expect(model.malformedEvents).toBe(3);
    expect(model.runs).toHaveLength(0);
    expect(model.modelCalls).toHaveLength(0);
  });

  it("handles optional and malformed field variants", () => {
    const model = reduce([
      frame(1, "run.started", {
        runId: "run-a",
        trigger: { type: "user_input", annotation: "operator_message", event: { id: "e" } },
      }, 5),
      frame(2, "run.started", {
        runId: "run-b",
        trigger: null,
        reasoningMode: "deliberate",
        modeDecisionSource: null,
        startedAt: null,
      }, 6),
      frame(3, "run.started", {
        runId: "run-c",
        trigger: { type: "game_event", reason: "trap", externalExecutionId: "exec" },
      }, 7),
      frame(4, "run.finished", {
        runId: "run-a",
        status: "failed",
        durationMs: null,
        failure: { code: "failed" },
      }, 8),
      frame(5, "run.finished", {
        runId: "run-b",
        status: "cancelled",
        failure: {},
      }, 9),
      frame(6, "model.output", { runId: "run-c", content: "answer" }, 10),
      frame(7, "model.output", {
        runId: "run-d",
        toolCalls: [{ id: "c1", name: "skill__execute" }, { id: 1 }, {}],
      }, 11),
      frame(8, "model.output", { runId: "run-e" }, 12),
      frame(9, "model.call", {
        phase: "after",
        durationMs: 3,
        outcome: { outcome: "error", errorCode: "provider" },
        ttftMs: null,
      }, 13),
      frame(10, "model.call", {
        phase: "after",
        outcome: { outcome: "cancelled", reasonCode: "timeout" },
        ttftMs: null,
      }, 14),
      frame(11, "model.call", {
        phase: "after",
        outcome: { outcome: "success", value: {} },
        ttftMs: null,
      }, 15),
      frame(12, "model.call", { phase: "after", ttftMs: null }, 16),
      frame(13, "model.call", { phase: "before", ttftMs: null }, 17),
      frame(14, "execution.progress", { executionId: "exec-min" }, 18),
      frame(15, "execution.result", {
        executionId: "exec-full",
        status: "failed",
        resultRefs: [1, "ref"],
        revision: 2,
      }, 19),
      frame(16, "event.decision", { eventCount: 1, handling: "ignore" }, 20),
      frame(17, "event.decision", { eventCount: 1, handling: "ignore", eventIds: [1, "e"], urgency: "low" }, 21),
      frame(18, "world.ingest", "not-an-object", 22),
      frame(19, "world.ingest", { issueCodes: [1, "late"] }, 23),
      frame(20, "driver.tick", "bad", 24),
      frame(21, "driver.tick", {}, 25),
      frame(22, "adapter.health", {}, 26),
      frame(23, "adapter.health", "bad", 27),
      frame(24, "adapter.health", { state: "disconnected", since: 3, detail: "lost" }, 28),
      frame(25, "skill.lifecycle", "bad", 29),
      frame(26, "session.state", {}, 30),
      frame(27, "session.state", "bad", 31),
    ]);

    expect(model.runs.find((run) => run.id === "run-a")?.startedAt).toBeUndefined();
    expect(model.runs.find((run) => run.id === "run-a")?.trigger).toMatchObject({
      type: "user_input",
      annotation: "operator_message",
    });
    expect(model.runs.find((run) => run.id === "run-a")?.failure).toEqual({ code: "failed" });
    expect(model.runs.find((run) => run.id === "run-b")?.failure).toEqual({});
    expect(model.runs.find((run) => run.id === "run-b")?.startedAt).toBeUndefined();
    expect(model.runs.find((run) => run.id === "run-c")?.trigger).toMatchObject({
      externalExecutionId: "exec",
    });
    expect(model.runs.find((run) => run.id === "run-c")?.output).toBe("answer");
    expect(model.runs.find((run) => run.id === "run-d")?.toolCalls).toEqual([
      { id: "c1", name: "skill__execute" },
    ]);
    expect(model.runs.find((run) => run.id === "run-e")?.status).toBe("unknown");

    expect(model.modelCalls).toHaveLength(5);
    expect(model.executions["exec-min"]).toMatchObject({ executionId: "exec-min" });
    expect(model.executions["exec-full"]).toMatchObject({
      status: "failed",
      resultRefs: ["ref"],
      revision: 2,
    });
    expect(model.eventDecisions).toHaveLength(2);
    expect(model.eventDecisions[0]).toMatchObject({
      eventIds: [],
      handling: "ignore",
    });
    expect(model.eventDecisions[0]?.urgency).toBeUndefined();
    expect(model.eventDecisions[0]?.wakeup).toBeUndefined();
    expect(model.eventDecisions[0]?.deferred).toBeUndefined();
    expect(model.eventDecisions[1]).toMatchObject({
      eventIds: ["e"],
      urgency: "low",
    });
    expect(model.worldIngests).toHaveLength(1);
    expect(model.worldIngests[0]?.issueCodes).toEqual(["late"]);
    expect(model.heartbeats).toHaveLength(1);
    expect(model.heartbeats[0]).toMatchObject({ id: 21, at: 25 });
    expect(model.heartbeats[0]?.reason).toBeUndefined();
    expect(model.adapterHealth).toMatchObject({
      state: "disconnected",
      since: 3,
      detail: "lost",
    });
    expect(model.skillEvents).toHaveLength(0);
    expect(model.malformedEvents).toBeGreaterThan(0);
  });

  it("covers null payloads and paired-call variants", () => {
    const model = reduce([
      frame(1, "run.started", null),
      frame(2, "run.started", { runId: "r1", trigger: {} }),
      frame(3, "run.finished", null),
      frame(4, "run.finished", { runId: "r1" }),
      frame(5, "run.finished", {
        runId: "r1",
        status: "failed",
        failure: { message: "boom" },
      }),
      frame(6, "model.output", null),
      frame(7, "model.output", { toolCalls: [null, { id: "c" }] }),
      frame(8, "model.call", null),
      frame(9, "model.call", { phase: "before", ttftMs: null }),
      frame(10, "model.call", { phase: "after", ttftMs: null }),
      frame(11, "execution.progress", null),
      frame(12, "execution.progress", {}),
      frame(13, "event.decision", null),
      frame(14, "event.decision", { eventCount: 1 }),
      frame(15, "world.ingest", {
        accepted: 1,
        duplicate: 2,
        late: 3,
        rejected: 4,
        failed: 5,
        conflicts: 6,
      }),
      frame(16, "adapter.health", { state: "connecting" }),
      frame(17, "gate.state", { state: "open", activeRuns: 0 }),
      frame(18, "package.lifecycle", {}),
    ]);

    expect(model.runs.find((run) => run.id === "r1")?.failure).toEqual({
      message: "boom",
    });
    expect(model.modelCalls).toHaveLength(1);
    expect(model.modelCalls[0]).toMatchObject({ paired: true });
    expect(model.executions).toEqual({});
    expect(model.eventDecisions).toHaveLength(0);
    expect(model.worldIngests[0]).toMatchObject({
      accepted: 1,
      duplicate: 2,
      late: 3,
      rejected: 4,
      failed: 5,
      conflicts: 6,
    });
    expect(model.adapterHealth).toEqual({ state: "connecting" });
    expect(model.malformedEvents).toBeGreaterThan(0);
  });

  it("accepts external execution snapshots and progress", () => {
    const model = reduce([
      frame(1, "execution.progress", {
        executionId: "exec-ext",
        type: "progress",
        summary: "moving",
        occurredAt: 20,
        snapshot: { status: "running" },
        progress: { stage: "walking", fraction: 0.4 },
      }),
      frame(2, "execution.progress", {
        executionId: "exec-unknown",
        type: "important_event",
        snapshot: { status: "unknown" },
      }),
      frame(3, "execution.result", {
        executionId: "exec-term",
        type: "completed",
        snapshot: { observedAt: 30, summary: "finished" },
      }),
    ]);
    expect(model.executions["exec-ext"]).toMatchObject({
      status: "running",
      stage: "walking",
      fraction: 0.4,
    });
    expect(model.executions["exec-unknown"]?.status).toBe("unknown");
    expect(model.executions["exec-term"]).toMatchObject({
      status: "completed",
      summary: "finished",
      occurredAt: 30,
    });
  });

  it("bounds the executions map", () => {
    let model = emptySessionModel();
    for (let index = 1; index <= 150; index += 1) {
      model = applySessionEvent(
        model,
        frame(index, "execution.progress", {
          executionId: `exec-${index}`,
          status: "running",
        })
      );
    }
    expect(Object.keys(model.executions)).toHaveLength(100);
    expect(model.executions["exec-1"]).toBeUndefined();
    expect(model.executions["exec-150"]).toBeDefined();
  });

  it("bounds retained runs and model calls", () => {
    let model = emptySessionModel();
    for (let index = 1; index <= 60; index += 1) {
      model = applySessionEvent(
        model,
        frame(index, "run.started", { runId: `run-${index}` })
      );
    }
    expect(model.runs).toHaveLength(50);
    expect(model.runs[0]?.id).toBe("run-60");

    model = emptySessionModel();
    for (let index = 1; index <= 250; index += 1) {
      model = applySessionEvent(
        model,
        frame(index, "model.call", { phase: "before", ttftMs: null })
      );
    }
    expect(model.modelCalls).toHaveLength(200);
  });

  it("bounds retained lists", () => {
    let model = emptySessionModel();
    for (let index = 1; index <= 250; index += 1) {
      model = applySessionEvent(
        model,
        frame(index, "driver.tick", { type: "scheduled", reason: "idle" })
      );
    }
    expect(model.heartbeats).toHaveLength(200);
    expect(model.heartbeats[0]?.id).toBe(51);
  });

  it("projects tool.batch pairing and context.built events", () => {
    const model = reduce([
      frame(1, "context.built", {
        runId: "run-1",
        turnId: "turn-1",
        modelCallId: "mc-1",
        durationMs: 14,
        selectedEntryCount: 12,
        documentRefCount: 2,
        estimatedInputTokens: 900,
        truncated: true,
        perSourceTrace: null,
      }),
      frame(2, "context.built", "bad"),
      frame(3, "tool.batch", {
        phase: "before",
        runId: "run-1",
        operationId: "op-1",
        callCount: 2,
        toolNames: ["move", "scan"],
        argumentSummaries: null,
      }),
      frame(4, "tool.batch", {
        phase: "after",
        runId: "run-1",
        operationId: "op-1",
        durationMs: 42,
        statusCounts: { ok: 1, error: 1 },
        argumentSummaries: null,
      }),
      frame(5, "tool.batch", {
        phase: "before",
        callCount: 1,
        toolNames: ["look"],
        argumentSummaries: null,
      }),
      frame(6, "tool.batch", {
        phase: "after",
        durationMs: 11,
        statusCounts: { ok: 1 },
        argumentSummaries: null,
      }),
      frame(7, "tool.batch", {
        phase: "after",
        operationId: "unmatched",
        durationMs: 9,
        argumentSummaries: null,
      }),
      frame(8, "tool.batch", { phase: "invalid" }),
    ]);

    expect(model.contextBuilds).toHaveLength(1);
    expect(model.contextBuilds[0]).toMatchObject({
      runId: "run-1",
      modelCallId: "mc-1",
      durationMs: 14,
      selectedEntryCount: 12,
      documentRefCount: 2,
      estimatedInputTokens: 900,
      truncated: true,
    });
    expect(model.toolBatches).toHaveLength(3);
    expect(model.toolBatches[0]).toMatchObject({
      operationId: "op-1",
      paired: true,
      callCount: 2,
      toolNames: ["move", "scan"],
      durationMs: 42,
      statusCounts: { ok: 1, error: 1 },
    });
    expect(model.toolBatches[1]).toMatchObject({
      paired: true,
      toolNames: ["look"],
      durationMs: 11,
      statusCounts: { ok: 1 },
    });
    expect(model.toolBatches[2]).toMatchObject({
      operationId: "unmatched",
      paired: true,
      durationMs: 9,
    });
    expect(model.malformedEvents).toBe(2);
  });

  it("captures execution scope on model calls and actionSummary on tool batches", () => {
    const model = reduce([
      frame(1, "model.call", {
        phase: "before",
        model: "deepseek-flash",
        operationId: "mc-sub",
        scope: "subagent",
        ttftMs: null,
      }),
      frame(2, "model.call", {
        phase: "after",
        model: "deepseek-flash",
        operationId: "mc-sub",
        scope: "subagent",
        outcome: {
          outcome: "success",
          value: { usage: { inputTokens: 1_200, outputTokens: 80 } },
        },
        ttftMs: null,
      }),
      frame(3, "tool.batch", {
        phase: "before",
        operationId: "tb-seq",
        scope: "main",
        callCount: 1,
        toolNames: ["skill__sequence"],
      }),
      frame(4, "tool.batch", {
        phase: "after",
        operationId: "tb-seq",
        scope: "main",
        durationMs: 18,
        statusCounts: { running: 1 },
        actionSummary: { dispatches: 1, units: 6, rejected: 0 },
      }),
      frame(5, "tool.batch", {
        phase: "after",
        operationId: "tb-bad-summary",
        scope: "invalid",
        actionSummary: { dispatches: -1, units: 1, rejected: 0 },
      }),
    ]);

    expect(model.modelCalls[0]).toMatchObject({
      operationId: "mc-sub",
      scope: "subagent",
      paired: true,
      inputTokens: 1_200,
    });
    expect(model.toolBatches[0]).toMatchObject({
      operationId: "tb-seq",
      scope: "main",
      paired: true,
      actionSummary: { dispatches: 1, units: 6, rejected: 0 },
    });
    expect(model.toolBatches[1]?.scope).toBeUndefined();
    expect(model.toolBatches[1]?.actionSummary).toBeUndefined();
  });
});
