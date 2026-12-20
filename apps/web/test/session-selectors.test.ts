import { describe, expect, it } from "vitest";
import type {
  ExecutionView,
  RunDetailView,
  RunView,
  SessionStateView,
  WorldStateView,
} from "@ludensagent/control-plane/api-types";
import type {
  LiveModelCall,
  LiveRun,
  LiveToolBatch,
} from "@ludensagent/web/stream/session-model";
import {
  formatIsoTime,
  formatTime,
  shortTime,
} from "@ludensagent/web/format";
import {
  compactRunId,
  contextSnapshotSummary,
  executionEvidence,
  extractExecutionSummary,
  formatDuration,
  formatIntervalDuration,
  formatJsonSafe,
  formatWorldValue,
  liveActivity,
  mergeExecutions,
  mergeRuns,
  runDurations,
  sessionTimeline,
  statusTone,
  stehSummary,
  summarizeToolBatches,
  summarizeToolRecord,
  tokenSummary,
  transcriptInputSummary,
  transcriptOutput,
  transcriptToolCalls,
  transcriptToolExecutions,
  triggerText,
  worldRows,
} from "@ludensagent/web/pages/session-selectors";
import { reduceSessionEvents } from "@ludensagent/web/stream/session-model";

function restRun(overrides: Partial<RunView> = {}): RunView {
  return {
    id: "run-1",
    turnId: "turn-1",
    reasoningMode: "fast",
    status: "completed",
    modelCallCount: 1,
    toolCallCount: 2,
    createdAt: 100,
    startedAt: 110,
    finishedAt: 1_110,
    trigger: { type: "scheduled", reason: "first_run" },
    usage: { available: false, reason: "not projected" },
    ...overrides,
  };
}

function liveRun(overrides: Partial<LiveRun> = {}): LiveRun {
  return {
    id: "run-2",
    status: "running",
    reasoningMode: "deliberate",
    startedAt: 200,
    ...overrides,
  };
}

describe("run summaries", () => {
  it("merges REST and live runs with live status winning", () => {
    const runs = mergeRuns(
      [restRun(), restRun({ id: "run-old", createdAt: 1, startedAt: 2, finishedAt: 3 })],
      [liveRun(), liveRun({ id: "run-1", status: "interrupted", durationMs: 50 })]
    );
    expect(runs.map((run) => run.id)).toEqual(["run-1", "run-2", "run-old"]);
    expect(runs[0]).toMatchObject({
      id: "run-1",
      status: "interrupted",
      durationMs: 50,
      source: "both",
    });
    expect(runs[1]).toMatchObject({ id: "run-2", source: "live" });
    expect(runDurations(runs).map((run) => run.id)).toEqual(["run-1", "run-old"]);
  });
});

describe("execution evidence", () => {
  const execution: ExecutionView = {
    ref: {
      externalExecutionId: "exec-1",
      status: "running",
      startedAt: 100,
      updatedAt: 110,
    },
    journal: null,
  };

  it("separates accepted, started, completed and observed facts", () => {
    const running = executionEvidence(execution, undefined, undefined);
    expect(running.map((row) => [row.key, row.status])).toEqual([
      ["accepted", "done"],
      ["started", "done"],
      ["completed", "pending"],
      ["observed", "unknown"],
    ]);
    expect(running[3]!.detail).toContain("没有可用于关联");

    const completed = executionEvidence(
      execution,
      {
        executionId: "exec-1",
        status: "completed",
        occurredAt: 120,
      },
      130
    );
    expect(completed[2]).toMatchObject({
      status: "done",
      at: 120,
      detail: "适配器报告 completed",
    });
    expect(completed[3]).toMatchObject({
      status: "unknown",
      source: "world",
      at: 130,
    });
    expect(completed[3]!.detail).toContain("未提供与本次执行的关联");
  });

  it("reports no execution as unknown", () => {
    expect(executionEvidence(undefined, undefined).map((row) => row.status)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("does not treat an unknown execution status as started", () => {
    const rows = executionEvidence(undefined, {
      executionId: "e",
      status: "unknown",
    });
    expect(rows.map((row) => row.status)).toEqual([
      "done",
      "unknown",
      "unknown",
      "unknown",
    ]);
  });

  it("carries live stage and fraction through the execution merge", () => {
    const merged = mergeExecutions([], {
      e: {
        executionId: "e",
        status: "running",
        stage: "walking",
        fraction: 0.5,
        occurredAt: 1,
      },
    });
    expect(merged[0]).toMatchObject({ stage: "walking", fraction: 0.5 });
  });
});

describe("execution merge variants", () => {
  it("merges REST refs and live facts", () => {
    const merged = mergeExecutions(
      [
        {
          ref: {
            externalExecutionId: "exec-1",
            runId: "run-1",
            capability: "move",
            status: "running",
            startedAt: 10,
            updatedAt: 20,
          },
          journal: null,
        },
        {
          ref: { externalExecutionId: "exec-rest" },
          journal: null,
        },
      ],
      {
        "exec-1": {
          executionId: "exec-1",
          status: "completed",
          summary: "done",
          type: "completed",
          occurredAt: 30,
        },
        "exec-live": { executionId: "exec-live", status: "running" },
      }
    );
    expect(merged.map((execution) => execution.executionId)).toEqual([
      "exec-1",
      "exec-rest",
      "exec-live",
    ]);
    expect(merged[0]).toMatchObject({
      source: "both",
      status: "completed",
      runId: "run-1",
      capability: "move",
      occurredAt: 30,
    });
    expect(merged[1]).toMatchObject({ source: "rest" });
    expect(merged[2]).toMatchObject({ source: "live", status: "running" });
  });

  it("covers full live fields and empty execution/world details", () => {
    const runs = mergeRuns(
      [],
      [
        {
          id: "live-full",
          status: "completed",
          turnId: "turn",
          reasoningMode: "deliberate",
          modeDecisionSource: "agent_request",
          startedAt: 10,
          finishedAt: 20,
          durationMs: 10,
          modelCallCount: 1,
          toolCallCount: 2,
          trigger: { type: "scheduled", reason: "x" },
          failure: { message: "boom" },
        },
      ]
    );
    expect(runs[0]).toMatchObject({
      turnId: "turn",
      finishedAt: 20,
      durationMs: 10,
      modelCallCount: 1,
      toolCallCount: 2,
      failure: { message: "boom" },
    });
    const merged = mergeExecutions([], { e: { executionId: "e" } });
    expect(merged[0]).toMatchObject({ executionId: "e", source: "live" });
    const activity = liveActivity(
      reduceSessionEvents([
        { id: 1, type: "run.started", at: 5, data: { runId: "r" } },
        { id: 2, type: "execution.progress", at: 6, data: { executionId: "e", occurredAt: 6 } },
        { id: 3, type: "world.ingest", at: 7, data: { accepted: 1 } },
        { id: 4, type: "driver.tick", at: 8, data: {} },
      ])
    );
    expect(activity.length).toBeGreaterThan(0);
    const timeline = sessionTimeline({
      sessionKey: "s",
      phase: "running",
      profileId: "p",
      profileRevision: 1,
      packageId: "pkg",
      worldKey: "w",
      memoryPartition: { kind: "shared", profileId: "p" },
      world: { worldKey: "w", worldId: "w", generation: "g" },
      createdAt: 1,
      updatedAt: 2,
      pausedIntervals: [],
      offlineIntervals: [{ from: 3, to: 4 }],
      briefDelivered: false,
    });
    expect(timeline.intervals[0]?.to).toBe(4);
    expect(worldRows({
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [{ subject: {}, property: { namespace: "n", name: "p" } }],
    })[0]?.subject).toBe("—");
  });

  it("keeps started pending for a queued execution", () => {
    const rows = executionEvidence(undefined, { executionId: "e", status: "queued" });
    expect(rows.map((row) => row.status)).toEqual([
      "done",
      "pending",
      "unknown",
      "unknown",
    ]);
  });
});

describe("run summary variants", () => {
  it("handles missing times, triggers and failures", () => {
    const runs = mergeRuns(
      [
        {
          id: "rest-min",
          turnId: "t",
          reasoningMode: "fast",
          status: "created",
          modelCallCount: 0,
          toolCallCount: 0,
          createdAt: 1,
          trigger: null,
          usage: { available: true },
        },
      ],
      [
        {
          id: "live-min",
          status: "running",
        },
      ]
    );
    expect(runs.map((run) => run.id)).toEqual(["rest-min", "live-min"]);
    expect(runs[0]).toMatchObject({ trigger: null, durationMs: undefined });
    expect(runDurations([
      { id: "x", status: "running", source: "live" },
      { id: "y", status: "completed", durationMs: null, source: "live" },
    ])).toEqual([]);
  });
});

describe("token summary", () => {
  function call(overrides: Partial<LiveModelCall>): LiveModelCall {
    return {
      id: 1,
      at: 1,
      paired: true,
      ...overrides,
    };
  }

  it("reports observed totals and a hit rate only when the denominator is known", () => {
    const known = tokenSummary([
      call({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheMissTokens: 20 }),
      call({
        id: 2,
        at: 2,
        inputTokens: 50,
        outputTokens: 5,
        cacheReadTokens: 30,
        runId: "run-1",
        operationId: "call-2",
      }),
    ]);
    expect(known).toMatchObject({
      observedInput: 150,
      observedOutput: 15,
      observedCacheRead: 110,
      cacheKnown: true,
    });
    expect(known.hitRate).toBeCloseTo(110 / 150);
    expect(known.samples[1]).toMatchObject({
      runId: "run-1",
      operationId: "call-2",
    });

    const unknown = tokenSummary([
      call({ inputTokens: 100, cacheReadTokens: 80, cacheMissTokens: 20 }),
      call({ id: 2, at: 2, inputTokens: 50 }),
    ]);
    expect(unknown.cacheKnown).toBe(false);
    expect(unknown.hitRate).toBeUndefined();
  });

  it("formats durations without raw float noise", () => {
    expect(formatDuration(undefined)).toBe("—");
    expect(formatDuration(17.768)).toBe("18 ms");
    expect(formatDuration(1_234.5)).toBe("1.23 s");
  });

  it("reports an empty summary", () => {
    expect(tokenSummary([])).toEqual({
      samples: [],
      observedInput: 0,
      observedOutput: 0,
      observedCacheRead: 0,
      observedCacheMiss: 0,
      cacheKnown: false,
      inputUnknown: 0,
    });
  });

  it("keeps cache numerator and denominator on the same known-input basis", () => {
    const summary = tokenSummary([
      call({ inputTokens: 100, cacheReadTokens: 100 }),
      call({ id: 2, at: 2, cacheReadTokens: 500 }),
    ]);
    expect(summary.observedInput).toBe(100);
    expect(summary.observedCacheRead).toBe(100);
    expect(summary.hitRate).toBe(1);
    expect(summary.inputUnknown).toBe(1);
  });

  it("ignores before-only calls without usage", () => {
    expect(
      tokenSummary([call({ paired: false, inputTokens: undefined })]).samples
    ).toHaveLength(0);
  });
});

describe("activity and timeline variants", () => {
  it("covers execution, skill and heartbeat activity", () => {
    const model = reduceSessionEvents([
      { id: 1, type: "run.started", at: 10, data: { runId: "r", turnId: "t", trigger: null, reasoningMode: "fast", modeDecisionSource: null, startedAt: 10 } },
      { id: 2, type: "run.finished", at: 20, data: { runId: "r", status: "completed", modelCallCount: 1, toolCallCount: 0, durationMs: 5, failure: null } },
      { id: 3, type: "execution.progress", at: 15, data: { executionId: "e1", status: "running", occurredAt: 15 } },
      { id: 4, type: "driver.tick", at: 25, data: { type: "scheduled" } },
      { id: 5, type: "skill.lifecycle", at: 30, data: { observationId: "o", operation: "verify", status: "valid", recordedAt: 30 } },
    ]);
    const activity = liveActivity(model);
    expect(activity.map((item) => item.source)).toEqual([
      "skill",
      "driver",
      "run",
      "execution",
      "run",
    ]);
    expect(liveActivity(reduceSessionEvents([]))).toEqual([]);
  });

  it("handles empty context and missing transcript content", () => {
    expect(contextSnapshotSummary({ items: [] })).toEqual({ itemCount: 0 });
    expect(transcriptInputSummary(undefined)).toBeUndefined();
    expect(transcriptOutput(undefined)).toBeUndefined();
    expect(transcriptToolCalls(undefined)).toEqual([]);
    const detail = {
      run: restRun(),
      transcriptScope: "run",
      contextSnapshot: null,
      contextTrace: { available: true },
      transcript: [],
    } satisfies RunDetailView;
    expect(transcriptInputSummary(detail)).toBeUndefined();
    expect(transcriptOutput(detail)).toBeUndefined();
  });

  it("handles optional activity and timeline facts", () => {
    const model = reduceSessionEvents([
      { id: 1, type: "run.started", at: 10, data: { runId: "r", startedAt: 10 } },
      { id: 2, type: "execution.progress", at: 11, data: { executionId: "e" } },
      { id: 3, type: "world.ingest", at: 12, data: { rejected: 1, conflicts: 2 } },
      { id: 4, type: "event.decision", at: 13, data: { eventCount: 1, handling: "ignore" } },
      { id: 5, type: "skill.lifecycle", at: 14, data: {} },
      { id: 6, type: "driver.tick", at: 15, data: {} },
    ]);
    const activity = liveActivity(model);
    expect(activity.map((item) => item.source)).toEqual([
      "driver",
      "event",
      "world",
      "run",
    ]);
    const timeline = sessionTimeline({
      sessionKey: "s",
      phase: "running",
      profileId: "p",
      profileRevision: 1,
      packageId: "pkg",
      worldKey: "w",
      memoryPartition: { kind: "shared", profileId: "p" },
      world: { worldKey: "w", worldId: "w", generation: "g" },
      createdAt: 1,
      updatedAt: 2,
      pausedIntervals: [{ from: 3 }],
      offlineIntervals: [],
      briefDelivered: false,
    });
    expect(timeline.lastObservedAt).toBeUndefined();
    expect(timeline.intervals[0]?.to).toBeUndefined();
  });

  it("handles optional context fields and long transcript input", () => {
    expect(contextSnapshotSummary({ documentRefs: [] })).toEqual({ documentCount: 0 });
    expect(contextSnapshotSummary({ tokenCount: 5 })).toEqual({ tokenCount: 5 });
    expect(contextSnapshotSummary({ budgetTokens: 6 })).toEqual({ budgetTokens: 6 });
    expect(contextSnapshotSummary("bad")).toBeNull();
    const long = "x".repeat(500);
    const detail = {
      run: restRun(),
      transcriptScope: "run",
      contextSnapshot: null,
      contextTrace: { available: false, reason: "x" },
      transcript: [
        { sequence: 1, appendedAt: 1, message: { role: "user", content: long } },
      ],
    } satisfies RunDetailView;
    expect(transcriptInputSummary(detail)?.endsWith("…")).toBe(true);
    expect(transcriptInputSummary(detail)?.length).toBe(401);
  });

  it("handles missing world facts", () => {
    expect(worldRows(undefined)).toEqual([]);
    const world: WorldStateView = {
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [
        { subject: { type: "agent" }, property: { namespace: "gridworld", name: "inventory" }, state: { status: "stale", value: "stone" } },
      ],
    };
    expect(worldRows(world)).toEqual([
      { key: "agent-gridworld.inventory-0", subject: "agent", property: "gridworld.inventory", status: "stale", value: "stone" },
    ]);
    const longValue = "y".repeat(200);
    const longWorld: WorldStateView = {
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [{ subject: { type: "t" }, property: { namespace: "g", name: "p" }, state: { value: longValue } }],
    };
    expect(worldRows(longWorld)[0]?.value.endsWith("…")).toBe(true);
    expect(worldRows(longWorld)[0]?.status).toBe("unknown");

    const objectProperty: WorldStateView = {
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [
        {
          subject: { kind: "entity", entityId: "agent" },
          property: { namespace: "gridworld", name: "position" },
        },
      ],
    };
    expect(worldRows(objectProperty)[0]?.property).toBe("gridworld.position");
    expect(worldRows(objectProperty)[0]?.subject).toBe("agent");
  });
});

describe("session facts", () => {
  it("summarizes the persisted context snapshot", () => {
    expect(
      contextSnapshotSummary({
        items: [1, 2],
        documentRefs: [1],
        tokenCount: 10,
        budgetTokens: 20,
      })
    ).toEqual({ itemCount: 2, documentCount: 1, tokenCount: 10, budgetTokens: 20 });
    expect(contextSnapshotSummary({})).toBeNull();
    expect(contextSnapshotSummary(null)).toBeNull();
  });

  it("lists recorded timeline intervals without inventing online time", () => {
    const state = {
      sessionKey: "alpha",
      phase: "running",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "p",
      worldKey: "w",
      memoryPartition: { kind: "world", profileId: "alpha", worldKey: "w" },
      world: { worldKey: "w", worldId: "w", generation: "g" },
      createdAt: 10,
      updatedAt: 20,
      lastObservedAt: 25,
      pausedIntervals: [{ from: 30, to: 40 }],
      offlineIntervals: [{ from: 50 }],
      briefDelivered: false,
    } satisfies SessionStateView;
    const timeline = sessionTimeline(state);
    expect(timeline.createdAt).toBe(10);
    expect(timeline.lastObservedAt).toBe(25);
    expect(timeline.intervals).toEqual([
      {
        kind: "paused",
        from: 30,
        to: 40,
        label: "暂停",
        note: "暂停期间世界可能变化；恢复时以事实 signal 告知 Agent。",
      },
      {
        kind: "offline",
        from: 50,
        label: "离线 · 未知",
        note: "离线期间 Agent 未观察；变化未知。",
      },
    ]);
    expect(sessionTimeline(undefined).intervals).toEqual([]);
  });

  it("formats world rows and transcript summaries", () => {
    const world: WorldStateView = {
      worldId: "w",
      generation: "g",
      revision: "r1",
      summary: "map",
      items: [
        {
          subject: { id: "agent" },
          property: { namespace: "gridworld", name: "position" },
          state: { status: "known", value: { x: 1, y: 2 } },
        },
        {},
      ],
    };
    expect(worldRows(world)).toEqual([
      {
        key: "agent-gridworld.position-0",
        subject: "agent",
        property: "gridworld.position",
        status: "known",
        value: '{"x":1,"y":2}',
      },
      {
        key: "—-—-1",
        subject: "—",
        property: "—",
        status: "unknown",
        value: "",
      },
    ]);

    const detail = {
      run: restRun(),
      transcriptScope: "run",
      contextSnapshot: null,
      contextTrace: { available: false, reason: "x" },
      transcript: [
        { sequence: 1, appendedAt: 1, message: { role: "user", content: "go" } },
        {
          sequence: 2,
          appendedAt: 2,
          message: {
            role: "assistant",
            content: "moving",
            toolCalls: [{ id: "c1", name: "skill__execute" }],
          },
        },
        { sequence: 3, appendedAt: 3, message: { role: "assistant", content: "done" } },
      ],
    } satisfies RunDetailView;
    expect(transcriptInputSummary(detail)).toBe("go");
    expect(transcriptOutput(detail)).toBe("done");
    expect(transcriptToolCalls(detail)).toEqual([
      { id: "c1", name: "skill__execute" },
    ]);
  });

  it("builds bounded activity from live facts", () => {
    const model = reduceSessionEvents([
      { id: 1, type: "run.started", at: 10, data: { runId: "r1", turnId: "t1", trigger: { type: "scheduled" }, reasoningMode: "fast", modeDecisionSource: null, startedAt: 10 } },
      { id: 2, type: "world.ingest", at: 20, data: { accepted: 1, rejected: 0 } },
      { id: 3, type: "event.decision", at: 30, data: { eventCount: 1, eventIds: ["e"], handling: "wakeup", urgency: "high", wakeup: true, deferred: false } },
    ]);
    const activity = liveActivity(model);
    expect(activity[0]).toMatchObject({ at: 30, source: "event" });
    expect(activity[1]).toMatchObject({ at: 20, source: "world" });
    expect(activity[2]).toMatchObject({ at: 10, source: "run" });
  });

  it("pairs transcript tool calls with tool results and execution journals", () => {
    const executions = mergeExecutions(
      [
        {
          ref: {
            externalExecutionId: "exec-1",
            runId: "run-1",
            toolCallId: "call-1",
            capability: "move_to",
            status: "completed",
            startedAt: 10,
            updatedAt: 25,
          },
          journal: {
            phase: "terminal",
            capability: "move_to",
            lastKnown: { pos: [1, 2, 3] },
            lastIssue: { code: "blocked", message: "obstacle" },
            progressHistory: [{ stage: "walk" }],
          },
        },
      ],
      {
        "exec-1": {
          executionId: "exec-1",
          status: "completed",
          resultRefs: ["ref-a"],
        },
      }
    );

    expect(executions[0]).toMatchObject({
      toolCallId: "call-1",
      journalPhase: "terminal",
      lastKnown: { pos: [1, 2, 3] },
      lastIssue: { code: "blocked", message: "obstacle" },
      resultRefs: ["ref-a"],
    });

    const detail = {
      run: restRun(),
      transcriptScope: "run",
      contextSnapshot: null,
      contextTrace: { available: false, reason: "x" },
      transcript: [
        {
          sequence: 1,
          appendedAt: 10,
          message: {
            role: "assistant",
            content: "walking",
            toolCalls: [
              { id: "call-1", name: "move_to", arguments: { x: 1, y: 2 } },
              { id: "call-2", name: "check_bag" },
            ],
          },
        },
        {
          sequence: 2,
          appendedAt: 20,
          message: {
            role: "tool",
            toolCallId: "call-1",
            content: '{"ok":true,"arrived":true}',
          },
        },
        {
          sequence: 3,
          appendedAt: 21,
          message: {
            role: "tool",
            toolCallId: "call-2",
            content: '{"ok":false,"error":"empty"}',
          },
        },
        {
          sequence: 4,
          appendedAt: 22,
          message: {
            role: "tool",
            toolCallId: "call-orphan",
            content: "plain text output",
          },
        },
      ],
    } satisfies RunDetailView;

    const paired = transcriptToolExecutions(detail, executions);
    expect(paired).toHaveLength(3);
    expect(paired[0]).toMatchObject({
      id: "call-1",
      name: "move_to",
      arguments: { x: 1, y: 2 },
      resultContent: '{"ok":true,"arrived":true}',
      status: "completed",
      source: "transcript",
    });
    expect(paired[0]?.execution?.executionId).toBe("exec-1");
    expect(paired[1]).toMatchObject({
      id: "call-2",
      name: "check_bag",
      status: "failed",
    });
    expect(paired[2]).toMatchObject({
      id: "call-orphan",
      name: "tool",
      resultContent: "plain text output",
      status: "returned",
    });

    const liveFallback = transcriptToolExecutions(undefined, [], [
      { id: "live-1", name: "scan" },
      { id: "live-2", name: "wait" },
    ]);
    expect(liveFallback).toEqual([
      { id: "live-1", name: "scan", status: "unknown", source: "live" },
      { id: "live-2", name: "wait", status: "unknown", source: "live" },
    ]);

    const pendingExec = transcriptToolExecutions(
      undefined,
      [{ executionId: "e-q", toolCallId: "q-1", status: "queued", source: "rest" }],
      [{ id: "q-1", name: "queued_op" }]
    );
    expect(pendingExec[0]?.status).toBe("pending");

    const malformedToolJson = transcriptToolExecutions(
      {
        run: restRun(),
        transcriptScope: "run",
        contextSnapshot: null,
        contextTrace: { available: false, reason: "x" },
        transcript: [
          { sequence: 1, appendedAt: 1, message: { role: "tool", toolCallId: "bad-json", content: "{not json}" } },
          { sequence: 2, appendedAt: 2, message: { role: "tool", toolCallId: "plain-obj", content: '{"note":"hi"}' } },
          { sequence: 3, appendedAt: 3, message: { role: "tool", toolCallId: "err-obj", content: '{"error":"boom"}' } },
        ],
      },
      []
    );
    expect(malformedToolJson.map((item) => item.status)).toEqual(["returned", "returned", "failed"]);

    // executionEvidence accepts ExecutionSummary directly without { ref } wrapping.
    const directEvidence = executionEvidence(executions[0], undefined, 99);
    expect(directEvidence.map((row) => row.status)).toEqual([
      "done",
      "done",
      "done",
      "unknown",
    ]);
  });

  it("formats JSON safely, formats times, maps tones/triggers and computes interval durations", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(formatJsonSafe(undefined)).toEqual({ text: "", isJson: false });
    expect(formatJsonSafe('{"a":1}')).toEqual({ text: '{\n  "a": 1\n}', isJson: true });
    expect(formatJsonSafe("{bad}")).toEqual({ text: "{bad}", isJson: false });
    expect(formatJsonSafe("{bad")).toEqual({ text: "{bad", isJson: false });
    expect(formatJsonSafe("plain")).toEqual({ text: "plain", isJson: false });
    expect(formatJsonSafe({ ok: true })).toEqual({ text: '{\n  "ok": true\n}', isJson: true });
    expect(formatJsonSafe(cyclic).isJson).toBe(false);

    expect(formatTime(undefined)).toBe("—");
    expect(formatTime(1_000)).not.toBe("—");
    expect(shortTime(undefined)).toBe("—");
    expect(shortTime(1_000)).not.toBe("—");
    expect(formatIsoTime("not-a-date")).toBe("not-a-date");
    expect(formatIsoTime("2026-11-20T00:00:00.000Z")).not.toBe("2026-11-20T00:00:00.000Z");

    expect(statusTone("completed")).toBe("positive");
    expect(statusTone("running")).toBe("info");
    expect(statusTone("returned")).toBe("info");
    expect(statusTone("interrupted")).toBe("critical");
    expect(statusTone("queued")).toBe("warning");
    expect(statusTone(undefined)).toBe("neutral");

    expect(triggerText({ trigger: null })).toBe("trigger 未记录");
    expect(triggerText({ trigger: { type: "scheduled", reason: "idle" } })).toBe("scheduled · idle");
    expect(triggerText({ trigger: { type: "game_event", event: {} } })).toBe("game_event · game_event");
    expect(triggerText({ trigger: { type: "manual" } })).toBe("manual");

    expect(formatIntervalDuration(0, undefined)).toBe("进行中 / 结束未知");
    expect(formatIntervalDuration(0, 500)).toBe("500 ms");
    expect(formatIntervalDuration(0, 12_000)).toBe("12 秒");
    expect(formatIntervalDuration(0, 120_000)).toBe("2 分钟");
    expect(formatIntervalDuration(0, 125_000)).toBe("2 分 5 秒");
    expect(formatIntervalDuration(0, 3_600_000)).toBe("1 小时");
    expect(formatIntervalDuration(0, 3_900_000)).toBe("1 小时 5 分");
  });

  it.each<{
    label: string;
    batches: readonly LiveToolBatch[];
    expected: ReturnType<typeof summarizeToolBatches>;
  }>([
    {
      label: "empty batches returns null",
      batches: [],
      expected: null,
    },
    {
      label: "mixed failed and completed omits zeros and yields warning tone",
      batches: [
        {
          id: 1,
          at: 10,
          phase: "after" as const,
          callCount: 1,
          toolNames: ["a"],
          durationMs: 400,
          statusCounts: { completed: 0, failed: 1, running: 0 },
          paired: true,
        },
        {
          id: 2,
          at: 20,
          phase: "after" as const,
          toolNames: ["b", "c"],
          durationMs: 100,
          statusCounts: { completed: 2, failed: 0 },
          paired: true,
        },
      ],
      expected: {
        batchCount: 2,
        totalCalls: 3,
        totalDurationMs: 500,
        hasDuration: true,
        statusCounts: { failed: 1, completed: 2 },
        tone: "warning",
      },
    },
    {
      label: "in-progress running batch yields info tone rather than positive",
      batches: [
        {
          id: 1,
          at: 10,
          phase: "after" as const,
          toolNames: ["a"],
          statusCounts: { running: 1 },
          paired: true,
        },
      ],
      expected: {
        batchCount: 1,
        totalCalls: 1,
        totalDurationMs: 0,
        hasDuration: false,
        statusCounts: { running: 1 },
        tone: "info",
      },
    },
    {
      label: "all-completed batch yields positive tone",
      batches: [
        {
          id: 1,
          at: 10,
          phase: "after" as const,
          toolNames: ["a"],
          statusCounts: { completed: 1 },
          paired: true,
        },
      ],
      expected: {
        batchCount: 1,
        totalCalls: 1,
        totalDurationMs: 0,
        hasDuration: false,
        statusCounts: { completed: 1 },
        tone: "positive",
      },
    },
    {
      label: "unpaired batch with no status counts yields neutral tone",
      batches: [
        {
          id: 1,
          at: 10,
          phase: "before" as const,
          toolNames: ["a"],
          paired: false,
        },
      ],
      expected: {
        batchCount: 1,
        totalCalls: 1,
        totalDurationMs: 0,
        hasDuration: false,
        statusCounts: {},
        tone: "neutral",
      },
    },
  ])("summarizeToolBatches: $label", ({ batches, expected }) => {
    expect(summarizeToolBatches(batches)).toEqual(expected);
  });

  it.each([
    { label: "undefined execution", input: undefined, expected: undefined },
    {
      label: "trimmed live summary",
      input: { executionId: "e1", summary: "  done  ", source: "live" as const },
      expected: "done",
    },
    {
      label: "persisted journal lastKnown.summary",
      input: {
        executionId: "e2",
        lastKnown: { summary: "from journal" },
        source: "rest" as const,
      },
      expected: "from journal",
    },
    {
      label: "missing summary",
      input: { executionId: "e3", source: "rest" as const },
      expected: undefined,
    },
  ])("extractExecutionSummary: $label", ({ input, expected }) => {
    expect(extractExecutionSummary(input)).toBe(expected);
  });

  it.each([
    {
      label: "skillRef.skillId with execution issue",
      record: {
        id: "c1",
        name: "skill__execute",
        arguments: { skillRef: { skillId: "move.approach" } },
        execution: {
          executionId: "e1",
          lastIssue: { code: "blocked", message: "wall ahead" },
          source: "rest" as const,
        },
        status: "failed" as const,
        source: "transcript" as const,
      },
      expected: { argHint: "move.approach", outcomePreview: "blocked: wall ahead" },
    },
    {
      label: "whitespace-only skillRef.skillId omitted",
      record: {
        id: "c1b",
        name: "skill__execute",
        arguments: { skillRef: { skillId: "   " } },
        status: "unknown" as const,
        source: "transcript" as const,
      },
      expected: {},
    },
    {
      label: "providerId arg with JSON summary result",
      record: {
        id: "c2",
        name: "resource__read",
        arguments: { providerId: "l6-skills" },
        resultContent: '{"summary":"loaded contract"}',
        status: "returned" as const,
        source: "transcript" as const,
      },
      expected: { argHint: "l6-skills", outcomePreview: "loaded contract" },
    },
    {
      label: "multiline plain text result",
      record: {
        id: "c3",
        name: "skill__execute",
        resultContent: "plain text result\nsecond line",
        status: "returned" as const,
        source: "transcript" as const,
      },
      expected: { outcomePreview: "plain text result second line" },
    },
    {
      label: "malformed JSON result falls back to raw preview",
      record: {
        id: "c4",
        name: "skill__execute",
        resultContent: "{bad json}",
        status: "returned" as const,
        source: "transcript" as const,
      },
      expected: { outcomePreview: "{bad json}" },
    },
  ])("summarizeToolRecord: $label", ({ record, expected }) => {
    expect(summarizeToolRecord(record)).toEqual(expected);
  });

  it.each([
    { label: "string envelope", raw: '{"type":"string","value":"spider"}', expected: "spider" },
    {
      label: "number envelope with unit",
      raw: '{"type":"number","value":13.4552,"unit":"block"}',
      expected: "13.46 block",
    },
    { label: "integer envelope", raw: '{"type":"number","value":20}', expected: "20" },
    { label: "boolean true", raw: '{"type":"boolean","value":true}', expected: "true" },
    { label: "boolean false", raw: '{"type":"boolean","value":false}', expected: "false" },
    {
      label: "pure vec3 json envelope",
      raw: '{"type":"json","value":{"x":-802.69,"y":78,"z":-161.29}}',
      expected: "(-802.7, 78, -161.3)",
    },
    {
      label: "vec3 with extra keys preserves all fields",
      raw: { type: "json", value: { x: 1, y: 2, z: 3, yaw: 90 } },
      expected: '{"x":1,"y":2,"z":3,"yaw":90}',
    },
    {
      label: "non-finite vec3 coordinate avoids tuple format",
      raw: { type: "json", value: { x: Number.NaN, y: 2, z: 3 } },
      expected: '{"x":null,"y":2,"z":3}',
    },
    {
      label: "array json envelope unwraps value",
      raw: { type: "json", value: ["a", "b"] },
      expected: '["a","b"]',
    },
    { label: "generic json object envelope", raw: '{"type":"json","value":{"a":1}}', expected: '{"a":1}' },
    { label: "undefined value", raw: undefined, expected: "" },
    { label: "malformed JSON string", raw: "{broken", expected: "{broken" },
    { label: "plain string", raw: "healthy", expected: "healthy" },
  ])("formatWorldValue: $label", ({ raw, expected }) => {
    expect(formatWorldValue(raw)).toBe(expected);
  });

  it("unwraps >120-char typed observation envelopes in worldRows and compacts long run ids", () => {
    const wrappedWorld = worldRows({
      worldId: "w",
      generation: "g",
      revision: "r",
      summary: "",
      items: [
        {
          subject: { id: "entity:1" },
          property: { namespace: "obs", name: "position" },
          state: {
            status: "known",
            value: {
              type: "json",
              schemaId: "generic.vec3.v1.with.very.long.schema.name.over.120.chars",
              value: {
                x: -802.6999999880791,
                y: 78.10000002384186,
                z: -161.2999995672213,
              },
            },
          },
        },
      ],
    });
    expect(wrappedWorld[0]?.value).toBe("(-802.7, 78.1, -161.3)");
    expect(compactRunId("run-1")).toBe("run-1");
    expect(compactRunId("run_91d46291-cca5-498b-928c-f06110fb9ba3")).toBe(
      "run_91d46291…9ba3"
    );
  });
});

describe("stehSummary real-time estimation", () => {
  it("returns unavailable when no model calls with positive inputTokens exist", () => {
    expect(
      stehSummary({
        modelCalls: [
          { id: 1, at: 1_000, paired: true },
          { id: 2, at: 2_000, inputTokens: 0, paired: true },
        ],
        traceSummaries: [
          {
            callId: "mcall_no_usage",
            at: "2026-11-25T10:00:00.000Z",
            atMs: 500,
            model: "deepseek-flash",
            messageCount: 1,
            toolCount: 0,
            maxOutputTokens: 100,
            durationMs: 10,
            status: "success",
          },
        ],
      })
    ).toEqual({
      available: false,
      confidence: "provisional",
      activeWindows: 0,
      nonActionWindows: 0,
      quietWindows: 0,
      standbyWindows: 0,
      windowMs: 120_000,
      rows: [],
    });
  });

  it("discards <105s trailing fragments from average STEH while still reporting live instantaneous rate", () => {
    // 4 calls spanning 0..60s (< 105s minimum standardized window span)
    // ETok per call: 0.1*20000 + 1.0*4000 + 1.5*200 = 6,300 ETok; total = 25,200 ETok over 60s -> 1.51 M/h instantaneous
    const shortCalls: LiveModelCall[] = [0, 20_000, 40_000, 60_000].map(
      (at, idx) => ({
        id: idx + 1,
        at,
        inputTokens: 24_000,
        outputTokens: 200,
        cacheReadTokens: 20_000,
        cacheMissTokens: 4_000,
        paired: true,
      })
    );
    const shortResult = stehSummary({
      modelCalls: shortCalls,
      toolBatches: [
        {
          id: 1,
          at: 10_000,
          phase: "after",
          toolNames: ["skill__execute", "skill__sequence", "skill__queue_next"],
          paired: true,
        },
      ],
    });
    expect(shortResult.available).toBe(true);
    expect(shortResult.instantaneousMegaETokPerHour).toBe(1.51);
    expect(shortResult.averageMegaETokPerHour).toBeUndefined();
    expect(shortResult.eTokPerCallIqm).toBeUndefined();
    expect(shortResult.activeWindows).toBe(0);
    expect(shortResult.rows).toEqual([]);
  });

  it("computes instantaneous and duty-cycle STEH across backfill, SSE calls, crossed/open intervals, and standby gating", () => {
    // Backfilled trace at t=0..110_000 (110s >= 105s window; 4 actions -> 130.9 actions/h Cruise)
    // The trace model resolves DeepSeek Flash weights: 0.02*20000 + 1.0*4000 + 4.0*200 = 5,200 ETok;
    // 4 * 5,200 * (3600/110) = 680,727 -> 0.68 M/h
    const traceSummaries = [0, 35_000, 70_000, 110_000].map((atMs, idx) => ({
      callId: `mcall_${idx}`,
      at: new Date(atMs).toISOString(),
      atMs,
      model: "deepseek-flash",
      messageCount: 20,
      toolCount: 25,
      maxOutputTokens: 2000,
      durationMs: 1200,
      status: "success" as const,
      usage: {
        inputTokens: 24_000,
        outputTokens: 200,
        totalTokens: 24_200,
        cacheReadTokens: 20_000,
        cacheMissTokens: 4_000,
      },
    }));

    // Segment 2 split by crossed pausedInterval [125_000, 140_000] (even though 150_000 - 110_000 = 40s <= 120s!)
    // Live calls at 500_000..610_000 (110s >= 105s window; 20 actions -> 654.5 actions/h Burst under STEH-RT-v2) + trailing 640_000 (<105s tail discarded!)
    // Missing cacheMissTokens fallback exercised on the first call; the resolved
    // DeepSeek Flash weights give: 0.02*25000 + 1.0*(28000-25000) + 4.0*200 = 4,300 ETok
    const liveCalls: LiveModelCall[] = [
      500_000,
      535_000,
      570_000,
      610_000,
      640_000,
    ].map((at, idx) => ({
      id: idx + 1,
      at,
      inputTokens: 28_000,
      outputTokens: 200,
      cacheReadTokens: 25_000,
      ...(idx === 0 ? {} : { cacheMissTokens: 3_000 }),
      paired: true,
    }));
    // Calls inside closed paused interval and open-ended offline interval must be ignored
    const excludedCalls: LiveModelCall[] = [
      {
        id: 98,
        at: 130_000,
        inputTokens: 99_000,
        paired: true,
      },
      {
        id: 99,
        at: 900_000,
        inputTokens: 99_000,
        paired: true,
      },
    ];

    const toolBatches: LiveToolBatch[] = Array.from({ length: 20 }, (_, idx) => ({
      id: idx + 1,
      at: 500_000 + idx * 5_000,
      phase: "after",
      toolNames: ["skill__execute", "resource__read"],
      paired: true,
    }));

    const executions = [10_000, 35_000, 65_000, 95_000].map((startedAt) => ({
      startedAt,
    }));

    const result = stehSummary({
      modelCalls: [...liveCalls, ...excludedCalls],
      toolBatches,
      traceSummaries,
      executions,
      pausedIntervals: [{ from: 125_000, to: 140_000 }],
      offlineIntervals: [{ from: 850_000, to: null }],
    });

    expect(result.available).toBe(true);
    expect(result.confidence).toBe("provisional");
    expect(result.activeWindows).toBe(2);
    expect(result.standbyWindows).toBe(0);
    // Trailing call at 640_000 (20s into 2nd window < 105s) is discarded from standardized windows!
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]?.value).toBe(0.68);
    // Window 2 spans [500_000, 620_000) with endAt=640_000 -> full 120s span: 4 * 4,300 * 30 = 516,000 -> 0.52 M/h
    expect(result.rows[1]?.value).toBe(0.52);
    expect(result.rows[1]?.secondary).toBeDefined();
    // Two active windows fall back to their global IQM: (680,727 + 516,000) / 2 = 598,364 -> 0.60 M/h
    expect(result.averageMegaETokPerHour).toBe(0.6);
    expect(result.eTokPerCallIqm).toBe(4750);

    // Zero-action online window with model calls still reports its real online burn rate,
    // while activeWindows stays 0 and STEA stays undefined.
    const pureStandby = stehSummary({
      modelCalls: liveCalls.slice(0, 4),
      toolBatches: [],
    });
    expect(pureStandby.nonActionWindows).toBe(1);
    expect(pureStandby.standbyWindows).toBe(1);
    expect(pureStandby.activeWindows).toBe(0);
    expect(pureStandby.averageMegaETokPerHour).toBe(0.76);
    expect(pureStandby.nonActionMegaETokPerHour).toBe(0.76);
    expect(pureStandby.steaKiloETokPerAction).toBeUndefined();
    expect(pureStandby.eTokPerCallIqm).toBeUndefined();
    expect(pureStandby.rows[0]?.secondary).toBe(0.76);

    // No-action-telemetry fallback (neither toolBatches nor executions supplied)
    const noActionTelemetry = stehSummary({ modelCalls: liveCalls.slice(0, 4) });
    expect(noActionTelemetry.activeWindows).toBe(1);
    expect(noActionTelemetry.averageMegaETokPerHour).toBe(0.76);
  });

  it.each([
    // Window rates: low=0.6, mid=1.2, high=6.0 M ETok/h, nonAction=0.3 M ETok/h (0 actions).
    // Under v2.1 online-weighted IQM:
    //   STEH = (N_active * IQM(active) + N_nonAction * IQM(nonAction)) / (N_active + N_nonAction + N_quiet)
    // Confidence becomes "standard" once activeWindows >= 10 regardless of game pace.
    // (9 * 0.84 + 1 * 0.30) / 10 = 0.786 -> 0.79
    { low: 5, mid: 4, high: 0, nonAction: 1, rate: 0.79, confidence: "provisional", nonActionRate: 0.3 },
    { low: 4, mid: 4, high: 2, nonAction: 0, rate: 1.0, confidence: "standard", nonActionRate: undefined },
    // (10 * 2.80 + 2 * 0.30) / 12 = 2.383 -> 2.38
    { low: 1, mid: 5, high: 4, nonAction: 2, rate: 2.38, confidence: "standard", nonActionRate: 0.3 },
    // 9 values [0.6×3, 1.2×3, 6.0×3]: q1=2, q3=7 -> slice [0.6, 1.2, 1.2, 1.2, 6.0] -> mean 2.04.
    { low: 3, mid: 3, high: 3, nonAction: 0, rate: 2.04, confidence: "provisional", nonActionRate: undefined },
    // (10 * 1.80 + 1 * 0.30) / 11 = 1.6636 -> 1.66
    { low: 4, mid: 3, high: 3, nonAction: 1, rate: 1.66, confidence: "standard", nonActionRate: 0.3 },
    // Slow-paced game (only 1 action per 2-min window = 30 actions/h): still active, never misclassified as standby!
    { low: 10, mid: 0, high: 0, nonAction: 0, rate: 0.6, confidence: "standard", nonActionRate: undefined, lowActions: 1 },
  ])("computes online-weighted IQM $rate ($confidence) and non-action rate for low=$low, mid=$mid, high=$high, nonAction=$nonAction", ({
    low, mid, high, nonAction, rate, confidence, nonActionRate, lowActions = 4,
  }) => {
    const windows = [
      { count: low, actions: lowActions, inputTokens: 20_000 },
      { count: mid, actions: 12, inputTokens: 40_000 },
      { count: high, actions: 30, inputTokens: 200_000 },
      { count: nonAction, actions: 0, inputTokens: 10_000 },
    ].flatMap((group) => Array.from({ length: group.count }, () => group));
    const modelCalls = windows.map(({ inputTokens }, i) => ({
      id: i + 1, at: i * 120_000, inputTokens, paired: true,
    }));
    modelCalls.push({ id: windows.length + 1, at: windows.length * 120_000, inputTokens: 1, paired: true });
    const toolBatches = windows.flatMap(({ actions }, i) =>
      actions === 0
        ? []
        : [{
            id: i + 1, at: i * 120_000, phase: "after" as const, paired: true,
            toolNames: Array.from({ length: actions }, () => "skill__execute"),
          }]
    );
    const summary = stehSummary({ modelCalls, toolBatches });
    expect(summary.activeWindows).toBe(low + mid + high);
    expect(summary.nonActionWindows).toBe(nonAction);
    expect(summary.standbyWindows).toBe(nonAction);
    expect(summary.averageMegaETokPerHour).toBe(rate);
    expect(summary.nonActionMegaETokPerHour).toBe(nonActionRate);
    expect(summary.confidence).toBe(confidence);
  });

  it("reaches standard confidence across >=10 active windows with IQM outlier trimming and separates zero-action windows", () => {
    // 12 active 2-minute windows with extreme low/high outliers trimmed by IQM,
    // plus 1 zero-action window after a >120s gap classified as non-action overhead.
    const calls: LiveModelCall[] = [];
    const batches: LiveToolBatch[] = [];
    let id = 1;

    const windowConfigs = [
      // Sorted active rates (M/h): 0.12, 0.24, 0.36, 0.48, 0.48, 0.72, 0.72, 0.96, 0.96, 4.80, 6.00, 7.20
      // IQM middle 6 (indices 3..8): (0.48 + 0.48 + 0.72 + 0.72 + 0.96 + 0.96) / 6 = 0.72 M/h!
      { actions: 4, input: 1_000 },
      { actions: 4, input: 4_000 },
      { actions: 4, input: 4_000 },
      { actions: 4, input: 50_000 },
      { actions: 12, input: 2_000 },
      { actions: 12, input: 6_000 },
      { actions: 12, input: 6_000 },
      { actions: 12, input: 40_000 },
      { actions: 30, input: 3_000 },
      { actions: 30, input: 8_000 },
      { actions: 30, input: 8_000 },
      { actions: 30, input: 60_000 },
    ];

    windowConfigs.forEach((cfg, wIdx) => {
      const base = wIdx * 120_000;
      for (const offset of [0, 35_000, 75_000, 115_000]) {
        calls.push({
          id: id++,
          at: base + offset,
          inputTokens: cfg.input,
          paired: true,
        });
      }
      batches.push({
        id: wIdx + 1,
        at: base + 10_000,
        phase: "after",
        toolNames: Array.from({ length: cfg.actions }, () => "skill__queue_next"),
        paired: true,
      });
    });

    // Separate zero-action cognitive/idle segment after >120s gap (1,435,000 -> 1,600,000 = 165s gap)
    for (const offset of [0, 60_000, 115_000]) {
      calls.push({
        id: id++,
        at: 1_600_000 + offset,
        inputTokens: 90_000,
        paired: true,
      });
    }

    const summary = stehSummary({ modelCalls: calls, toolBatches: batches });
    expect(summary.available).toBe(true);
    expect(summary.confidence).toBe("standard");
    expect(summary.activeWindows).toBe(12);
    expect(summary.nonActionWindows).toBe(1);
    expect(summary.standbyWindows).toBe(1);
    // Active IQM = 0.72 M/h (12w); non-action = 3 * 90k * (3600/115) = 8.452 M/h (1w)
    // Online-weighted STEH = (12 * 0.72 + 1 * 8.452174) / 13 = 1.3148 -> 1.31 M/h
    expect(summary.averageMegaETokPerHour).toBe(1.31);
    expect(summary.nonActionMegaETokPerHour).toBe(8.45);
  });

  it("prevents fake 30x spikes on SSE since=0 replay bursts via trace hydration, server occurredAt, and untrusted burst filtering", () => {
    // Simulate 9 historical calls spanning 0..230s (two >=105s windows, true rate ~0.85 M ETok/h)
    // replayed over SSE in a single 4ms socket burst (browser receive at = 900_000..900_004)!
    const trueTimes = [
      0, 30_000, 60_000, 90_000, 120_000, 150_000, 180_000, 210_000, 230_000,
    ];
    const replayedCalls: LiveModelCall[] = trueTimes.map((_, idx) => ({
      id: idx + 1,
      at: 900_000 + Math.floor(idx / 2), // Collapsed onto browser receive millisecond!
      operationId: `mcall_replay_${idx}`,
      inputTokens: 28_000,
      outputTokens: 200,
      cacheReadTokens: 25_000,
      cacheMissTokens: 3_000,
      paired: true,
    }));
    const replayedBatches: LiveToolBatch[] = trueTimes.map((_, idx) => ({
      id: idx + 1,
      at: 900_000 + Math.floor(idx / 2),
      phase: "after",
      toolNames: ["skill__execute"],
      paired: true,
    }));

    // 1) Before traceSummaries resolves on an un-restarted server: untrusted 4ms replay burst is suppressed, NOT multiplied by 120x!
    const beforeTraces = stehSummary({
      modelCalls: replayedCalls,
      toolBatches: replayedBatches.slice(0, 2), // Even 1..2 asymmetric untrusted batches are aligned with callBurst!
    });
    expect(beforeTraces.available).toBe(false);

    const traceSummaryItems = trueTimes.map((atMs, idx) => ({
      callId: `mcall_replay_${idx}`,
      at: new Date(atMs).toISOString(),
      atMs,
      model: "deepseek-flash",
      messageCount: 20,
      toolCount: 25,
      maxOutputTokens: 2000,
      durationMs: 1200,
      status: "success" as const,
      usage: {
        inputTokens: 28_000,
        outputTokens: 200,
        totalTokens: 28_200,
        cacheReadTokens: 25_000,
        cacheMissTokens: 3_000,
      },
    }));

    // 1b) If traceSummaries resolves before executions (executions === undefined), degraded IQM fallback is used rather than false standby!
    const tracesBeforeExecs = stehSummary({
      modelCalls: replayedCalls,
      toolBatches: replayedBatches.slice(0, 2),
      traceSummaries: traceSummaryItems,
    });
    expect(tracesBeforeExecs.available).toBe(true);
    expect(tracesBeforeExecs.activeWindows).toBe(2);
    expect(tracesBeforeExecs.standbyWindows).toBe(0);
    expect(tracesBeforeExecs.averageMegaETokPerHour).toBeLessThan(1.0);

    // 2) Once traceSummaries & executions resolve: operationId === callId hydrates exact historical timestamps without double-counting!
    const hydrated = stehSummary({
      modelCalls: replayedCalls,
      toolBatches: replayedBatches,
      traceSummaries: traceSummaryItems,
      executions: trueTimes.map((startedAt) => ({ startedAt })),
    });
    expect(hydrated.available).toBe(true);
    expect(hydrated.instantaneousMegaETokPerHour).toBeLessThan(1.2);
    expect(hydrated.averageMegaETokPerHour).toBeLessThan(1.0);
    expect(hydrated.rows).toHaveLength(2);

    // 3) With server `occurredAt` projected over SSE (paired before -> after): reduceSessionEvents preserves true server timestamps even when event.at is identical!
    const projected = reduceSessionEvents(
      trueTimes.flatMap((occurredAt, idx) => [
        {
          id: idx * 4 + 1,
          type: "model.call",
          at: 900_000,
          data: {
            phase: "before",
            occurredAt: Math.max(0, occurredAt - 1_000),
            operationId: `mcall_srv_${idx}`,
          },
        },
        {
          id: idx * 4 + 2,
          type: "model.call",
          at: 900_000,
          data: {
            phase: "after",
            occurredAt,
            operationId: `mcall_srv_${idx}`,
            outcome: {
              outcome: "success",
              value: {
                usage: {
                  inputTokens: 28_000,
                  outputTokens: 200,
                  cacheReadTokens: 25_000,
                  cacheMissTokens: 3_000,
                },
              },
            },
          },
        },
        {
          id: idx * 4 + 3,
          type: "tool.batch",
          at: 900_000,
          data: {
            phase: "before",
            occurredAt: occurredAt + 100,
            operationId: `tbatch_srv_${idx}`,
            toolNames: ["skill__execute"],
          },
        },
        {
          id: idx * 4 + 4,
          type: "tool.batch",
          at: 900_000,
          data: {
            phase: "after",
            occurredAt: occurredAt + 500,
            operationId: `tbatch_srv_${idx}`,
            toolNames: ["skill__execute"],
          },
        },
      ])
    );
    const fromServerAt = stehSummary({
      modelCalls: projected.modelCalls,
      toolBatches: projected.toolBatches,
    });
    expect(fromServerAt.available).toBe(true);
    expect(fromServerAt.instantaneousMegaETokPerHour).toBeLessThan(1.2);
    expect(fromServerAt.averageMegaETokPerHour).toBeLessThan(1.0);
  });

  it("combines persisted Session-start sealed windows with open tail + live SSE calls and downsamples >120 chart rows cleanly", () => {
    // 150 historical 2-minute windows (5h continuous Session):
    // 50 Cruise @ 480_000 ETok/h, 50 Normal @ 720_000 ETok/h, 50 Burst @ 960_000 ETok/h
    // (actions/h classified under STEH-RT-v2: 180 cruise, 360 normal, 900 burst)
    // Duty-cycle STEH = 0.25 * 0.48 + 0.55 * 0.72 + 0.20 * 0.96 = 0.708 -> 0.71 M ETok/h
    const sealedWindows = Array.from({ length: 150 }, (_, idx) => {
      const tier = idx % 3;
      const actionsPerHour = tier === 0 ? 180 : tier === 1 ? 360 : 900;
      const eTokPerHour = tier === 0 ? 480_000 : tier === 1 ? 720_000 : 960_000;
      return {
        endAt: (idx + 1) * 120_000 - 1,
        actionsPerHour,
        eTokPerHour,
        eTokPerCall: eTokPerHour / 120,
      };
    });
    const tailWindowStartAt = 150 * 120_000; // 18,000,000

    const summary = stehSummary({
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt,
        sealedWindows,
        tailCalls: [
          { at: tailWindowStartAt - 30_000, eTok: 6_000, operationId: "mcall_prev" },
          { at: tailWindowStartAt + 10_000, eTok: 6_000, operationId: "mcall_tail_1" },
        ],
        tailActions: [
          { at: tailWindowStartAt + 12_000, count: 2, operationId: "tb_tail_1" },
        ],
      },
      modelCalls: [
        // Duplicate of persisted tail call (must be deduped by operationId)
        {
          id: 1,
          at: tailWindowStartAt + 10_000,
          serverTimestamp: true,
          operationId: "mcall_tail_1",
          inputTokens: 6_000,
          paired: true,
        },
        // Live SSE calls completing a new >=105s window [18_000_000 .. 18_115_000] (span = 115s; 4 * 6_000 ETok * 3600 / 115 = 751,304 ETok/h)
        {
          id: 2,
          at: tailWindowStartAt + 45_000,
          serverTimestamp: true,
          operationId: "mcall_live_2",
          inputTokens: 6_000,
          paired: true,
        },
        {
          id: 3,
          at: tailWindowStartAt + 80_000,
          serverTimestamp: true,
          operationId: "mcall_live_3",
          inputTokens: 6_000,
          paired: true,
        },
        {
          id: 4,
          at: tailWindowStartAt + 115_000,
          serverTimestamp: true,
          operationId: "mcall_live_4",
          inputTokens: 6_000,
          paired: true,
        },
      ],
      toolBatches: [
        // Duplicate batch ignored
        {
          id: 1,
          at: tailWindowStartAt + 12_000,
          serverTimestamp: true,
          phase: "after",
          operationId: "tb_tail_1",
          toolNames: ["skill__execute", "skill__queue_next"],
          paired: true,
        },
        // Live batch adding 2 more actions -> 4 actions in 115s = 125.2 actions/h (Cruise)
        {
          id: 2,
          at: tailWindowStartAt + 85_000,
          serverTimestamp: true,
          phase: "after",
          operationId: "tb_live_2",
          toolNames: ["skill__execute", "skill__sequence"],
          paired: true,
        },
      ],
    });

    expect(summary.available).toBe(true);
    expect(summary.confidence).toBe("standard");
    expect(summary.activeWindows).toBe(151);
    // 50 @ 0.48, 50 @ 0.72, 50 @ 0.96, 1 @ 0.751 -> IQM middle 77 windows sit around 0.72 M ETok/h
    expect(summary.averageMegaETokPerHour).toBe(0.72);
    expect(summary.rows.length).toBeLessThanOrEqual(120);
    expect(summary.rows.at(-1)?.secondary).toBe(0.72);

    // If a live pause excludes all tail calls, sealed historical average STEH still renders cleanly
    const pausedTail = stehSummary({
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt,
        sealedWindows,
        tailCalls: [{ at: tailWindowStartAt + 5_000, eTok: 6_000, operationId: "mcall_p" }],
        tailActions: [],
      },
      modelCalls: [],
      pausedIntervals: [{ from: tailWindowStartAt, to: null }],
    });
    expect(pausedTail.available).toBe(true);
    expect(pausedTail.activeWindows).toBe(150);
    expect(pausedTail.averageMegaETokPerHour).toBe(0.72);
    expect(pausedTail.instantaneousMegaETokPerHour).toBeUndefined();
  });

  it("adapts windowing and gap tolerance to slow-paced games, respects actionSummary units, and isolates subagent live calls", () => {
    // Stellaris-style paced driver: 90s idleHeartbeat, 600s maxIdle -> 5m window (300s), 900s maxGap.
    const driverPacing = {
      idleHeartbeatSeconds: 90,
      maxIdleHeartbeatSeconds: 600,
      activeWorkspaceFollowupSeconds: 0,
      maxScheduleWakeupSeconds: 600,
    };
    // Calls every 4 minutes (240s > old 120s maxGap!), plus one subagent call that must be ignored.
    const modelCalls: LiveModelCall[] = [
      { id: 1, at: 0, serverTimestamp: true, scope: "main", inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 200, model: "deepseek-flash", paired: true },
      { id: 2, at: 60_000, serverTimestamp: true, scope: "subagent", inputTokens: 500_000, cacheReadTokens: 0, outputTokens: 5_000, model: "deepseek-flash", paired: true },
      { id: 3, at: 240_000, serverTimestamp: true, scope: "main", inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 200, model: "deepseek-flash", paired: true },
      { id: 4, at: 360_000, serverTimestamp: true, scope: "main", inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 200, model: "deepseek-flash", paired: true },
      { id: 5, at: 600_000, serverTimestamp: true, scope: "main", inputTokens: 10_000, cacheReadTokens: 8_000, outputTokens: 200, model: "deepseek-flash", paired: true },
    ];
    // Window 1 [0..300s): 2 main calls, one 6-step skill__sequence -> eTok = 2 * (0.02*8000 + 2000 + 4*200) = 5,920 -> 5,920 * 12 = 71,040 ETok/h, STEA = 5,920 / 6 = 986.7 -> 0.99 k/act
    // Window 2 [300s..600s): 1 main call, one 3-step sequence -> eTok = 2,960 -> 35,520 ETok/h, STEA = 2,960 / 3 = 986.7 -> 0.99 k/act
    const toolBatches: LiveToolBatch[] = [
      {
        id: 1,
        at: 10_000,
        serverTimestamp: true,
        phase: "after",
        scope: "main",
        toolNames: ["skill__sequence"],
        actionSummary: { dispatches: 1, units: 6, rejected: 0 },
        paired: true,
      },
      {
        id: 2,
        at: 65_000,
        serverTimestamp: true,
        phase: "after",
        scope: "subagent",
        toolNames: ["skill__execute"],
        actionSummary: { dispatches: 1, units: 1, rejected: 0 },
        paired: true,
      },
      {
        id: 3,
        at: 370_000,
        serverTimestamp: true,
        phase: "after",
        scope: "main",
        toolNames: ["skill__sequence"],
        actionSummary: { dispatches: 1, units: 3, rejected: 0 },
        paired: true,
      },
    ];

    const summary = stehSummary({ modelCalls, toolBatches, driverPacing });
    expect(summary.available).toBe(true);
    expect(summary.windowMs).toBe(300_000);
    expect(summary.activeWindows).toBe(2);
    expect(summary.nonActionWindows).toBe(0);
    expect(summary.averageMegaETokPerHour).toBe(0.05); // (71,040 + 35,520) / 2 = 53,280 -> 0.05 M/h
    expect(summary.steaKiloETokPerAction).toBe(0.99);
    expect(summary.cacheHitRate).toBeCloseTo(0.8, 6);
  });

  it("weights active, non-action, and quiet online windows into true 1h expenditure for cross-game comparison", () => {
    // 1-hour Stellaris session = 12 five-minute online windows:
    // - 4 active windows @ 0.48 M/h (40k ETok, 4 actions => 10 k/act)
    // - 4 non-action windows @ 0.18 M/h (15k ETok, 0 actions)
    // - 4 quiet online windows (0 calls, 0 ETok, represented via quietBefore)
    // True 1h online STEH = (4*0.48 + 4*0.18 + 4*0) / 12 = 0.22 M/h; STEA = 10.00 k/act.
    const sealedWindows = [
      { endAt: 299_999, actionsPerHour: 48, eTokPerHour: 480_000, eTokPerCall: 10_000, eTokPerAction: 10_000 },
      { endAt: 599_999, actionsPerHour: 0, eTokPerHour: 180_000, eTokPerCall: 7_500 },
      { endAt: 1_199_999, actionsPerHour: 48, eTokPerHour: 480_000, eTokPerCall: 10_000, eTokPerAction: 10_000, quietBefore: 1 },
      { endAt: 1_499_999, actionsPerHour: 0, eTokPerHour: 180_000, eTokPerCall: 7_500 },
      { endAt: 2_099_999, actionsPerHour: 48, eTokPerHour: 480_000, eTokPerCall: 10_000, eTokPerAction: 10_000, quietBefore: 1 },
      { endAt: 2_399_999, actionsPerHour: 0, eTokPerHour: 180_000, eTokPerCall: 7_500 },
      { endAt: 2_999_999, actionsPerHour: 48, eTokPerHour: 480_000, eTokPerCall: 10_000, eTokPerAction: 10_000, quietBefore: 1 },
      { endAt: 3_599_999, actionsPerHour: 0, eTokPerHour: 180_000, eTokPerCall: 7_500, quietBefore: 1 },
    ];
    const summary = stehSummary({
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt: 3_600_000,
        windowMs: 300_000,
        tailSlackMs: 30_000,
        maxGapMs: 900_000,
        quietWindows: 4,
        onlineMs: 3_600_000,
        sealedWindows,
        tailCalls: [],
        tailActions: [],
      },
      modelCalls: [],
    });
    expect(summary.activeWindows).toBe(4);
    expect(summary.nonActionWindows).toBe(4);
    expect(summary.quietWindows).toBe(4);
    expect(summary.standbyWindows).toBe(8);
    expect(summary.averageMegaETokPerHour).toBe(0.22);
    expect(summary.nonActionMegaETokPerHour).toBe(0.18);
    expect(summary.steaKiloETokPerAction).toBe(10);
    expect(summary.rows.at(-1)?.secondary).toBe(0.22);
  });

  it("derives STEA, call/run cadence, and passes through weights, breakdown, and epoch balance", () => {
    const sealedWindows = Array.from({ length: 6 }, (_, index) => ({
      endAt: (index + 1) * 120_000 - 1,
      actionsPerHour: 200,
      eTokPerHour: 600_000,
      eTokPerCall: 6_000,
      callsPerHour: [100, 110, 120, 130, 140, 150][index]!,
      runsPerHour: [10, 11, 12, 13, 14, 15][index]!,
      eTokPerAction: [2_000, 3_000, 4_000, 5_000, 6_000, 7_000][index]!,
    }));
    const weights = { hit: 0.02, miss: 1, out: 4, model: "deepseek-flash" };
    const breakdown = {
      hitBase: 1,
      hitGrowth: 2,
      missBreak: 3,
      missDelta: 4,
      missTail: 5,
      out: 6,
    };
    const epochBalance = {
      epochs: 3,
      observedLength: 12,
      optimalLength: 10,
      balanceIndex: 1.1,
      excessETokPerCall: 42,
      breakEvenVsShort5: 16,
      balanceZone: "balanced" as const,
    };
    const summary = stehSummary({
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt: 6 * 120_000,
        sealedWindows,
        tailCalls: [],
        tailActions: [],
        weights,
        breakdown,
        epochBalance,
      },
      modelCalls: [],
    });

    // IQM of eTokPerAction trims the extremes: (3,000 + 4,000 + 5,000 + 6,000) / 4 = 4,500 -> 4.5 k/act
    expect(summary.steaKiloETokPerAction).toBe(4.5);
    // IQM of calls/h: (110 + 120 + 130 + 140) / 4 = 125
    expect(summary.callsPerHourIqm).toBe(125);
    // IQM of runs/h: (11 + 12 + 13 + 14) / 4 = 12.5 -> 13
    expect(summary.runsPerHourIqm).toBe(13);
    expect(summary.avgRunLength).toBe(9.6);
    expect(summary.weights).toEqual(weights);
    expect(summary.breakdown).toEqual(breakdown);
    expect(summary.epochBalance).toEqual(epochBalance);
  });

  it.each([
    {
      model: "deepseek-flash",
      weights: { hit: 0.02, miss: 1, out: 4 },
      value: 0.65,
    },
    {
      model: "deepseek-v4.1-flash",
      weights: { hit: 0.02, miss: 1, out: 4 },
      value: 0.65,
    },
    {
      model: "custom-model",
      weights: { hit: 0.1, miss: 1, out: 1.5 },
      value: 0.79,
    },
  ])(
    "resolves $model pricing weights for live ETok",
    ({ model, weights, value }) => {
      const calls: LiveModelCall[] = [0, 35_000, 75_000, 115_000].map(
        (at, index) => ({
          id: index + 1,
          at,
          model,
          inputTokens: 24_000,
          outputTokens: 200,
          cacheReadTokens: 20_000,
          cacheMissTokens: 4_000,
          paired: true,
        })
      );
      const summary = stehSummary({ modelCalls: calls });
      expect(summary.weights).toEqual(weights);
      expect(summary.rows[0]?.value).toBeCloseTo(value, 2);
    }
  );

  it("resolves flash weights from trace summaries when live calls carry no model", () => {
    const traceSummaries = [0, 35_000, 75_000, 115_000].map((atMs, index) => ({
      callId: `mcall_${index}`,
      at: new Date(atMs).toISOString(),
      atMs,
      model: "deepseek-flash",
      messageCount: 1,
      toolCount: 0,
      maxOutputTokens: 100,
      durationMs: 10,
      status: "success" as const,
      usage: {
        inputTokens: 24_000,
        outputTokens: 200,
        totalTokens: 24_200,
        cacheReadTokens: 20_000,
        cacheMissTokens: 4_000,
      },
    }));

    const summary = stehSummary({ modelCalls: [], traceSummaries });
    expect(summary.weights).toEqual({ hit: 0.02, miss: 1, out: 4 });
    expect(summary.rows[0]?.value).toBeCloseTo(0.65, 2);
  });

  it("prefers persisted pricing weights over the model-derived fallback", () => {
    const calls: LiveModelCall[] = [1_000, 36_000, 76_000, 116_000].map(
      (at, index) => ({
        id: index + 1,
        at,
        model: "deepseek-flash",
        inputTokens: 24_000,
        outputTokens: 200,
        cacheReadTokens: 20_000,
        cacheMissTokens: 4_000,
        paired: true,
      })
    );
    const summary = stehSummary({
      modelCalls: calls,
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt: 0,
        sealedWindows: [],
        tailCalls: [],
        tailActions: [],
        weights: { hit: 0, miss: 1, out: 0 },
      },
    });

    expect(summary.weights).toEqual({ hit: 0, miss: 1, out: 0 });
    // Misses only: 4 * 4,000 * (3,600,000 / 115,000) = 500,869 -> 0.50 M ETok/h
    expect(summary.rows[0]?.value).toBeCloseTo(0.5, 2);
  });

  it("computes callsPerHour, runsPerHour, avgRunLength, and STEA from pure-live and persisted-tail window builders", () => {
    // 1. Pure-live path: 1 full 2-minute window [0, 120_000) with 6 calls across 2 runs and 3 actions
    // (a 7th boundary call at 120_000 anchors segment endAt = 120_000 so spanMs = 120_000 exact).
    // Default weights (0.1/1/1.5): each call = 0.1*20,000 + 1*4,000 + 1.5*0 = 6,000 ETok -> 36,000 total.
    // callsPerHour = 6 * 30 = 180, runsPerHour = 2 * 30 = 60, avgRunLength = 3.0, STEA = (36,000 / 3) / 1000 = 12.00 k/act.
    const liveCalls = [
      { at: 0, runId: "run_a" },
      { at: 20_000, runId: "run_a" },
      { at: 40_000, runId: "run_a" },
      { at: 60_000, runId: "run_b" },
      { at: 80_000, runId: "run_b" },
      { at: 100_000, runId: "run_b" },
      { at: 120_000, runId: "run_c" },
    ].map((item, idx) => ({
      id: idx + 1,
      at: item.at,
      runId: item.runId,
      inputTokens: 24_000,
      outputTokens: 0,
      cacheReadTokens: 20_000,
      cacheMissTokens: 4_000,
      paired: true,
    }));
    const liveBatches = [10_000, 50_000, 90_000].map((at, idx) => ({
      id: idx + 1,
      at,
      phase: "after" as const,
      toolNames: ["skill__execute"],
      paired: true,
      serverTimestamp: true,
    }));
    const pureLive = stehSummary({
      modelCalls: liveCalls,
      toolBatches: liveBatches,
    });
    expect(pureLive.callsPerHourIqm).toBe(180);
    expect(pureLive.runsPerHourIqm).toBe(60);
    expect(pureLive.avgRunLength).toBe(3);
    expect(pureLive.steaKiloETokPerAction).toBe(12);

    // 2. Persisted-tail continuation path: sealedWindow ends before tailWindowStartAt=120_000.
    // Tail window [120_000, 240_000) starts with a call continuing run_prev (no pre-window carry-over),
    // followed by 3 calls of run_next (1 new run start -> 30 runs/h), 4 calls total (120 calls/h), 4 actions (6.00 k/act);
    // boundary call at 240_000 anchors endAt = 240_000 so spanMs = 120_000 exact.
    const tailCont = stehSummary({
      modelCalls: [],
      persistedSteh: {
        firstAtMs: 0,
        latestSegmentStartAt: 0,
        tailWindowStartAt: 120_000,
        sealedWindows: [
          {
            endAt: 119_999,
            actionsPerHour: 180,
            eTokPerHour: 1_080_000,
            eTokPerCall: 6_000,
            callsPerHour: 180,
            runsPerHour: 60,
            eTokPerAction: 6_000,
          },
        ],
        tailCalls: [
          { at: 130_000, eTok: 6_000, runId: "run_prev", operationId: "op_1" },
          { at: 160_000, eTok: 6_000, runId: "run_next", operationId: "op_2" },
          { at: 190_000, eTok: 6_000, runId: "run_next", operationId: "op_3" },
          { at: 220_000, eTok: 6_000, runId: "run_next", operationId: "op_4" },
          { at: 240_000, eTok: 6_000, runId: "run_next", operationId: "op_5" },
        ],
        tailActions: [
          { at: 135_000, count: 1, operationId: "act_1" },
          { at: 165_000, count: 1, operationId: "act_2" },
          { at: 195_000, count: 1, operationId: "act_3" },
          { at: 225_000, count: 1, operationId: "act_4" },
        ],
      },
    });
    // Two windows: sealed (180 calls/h, 60 runs/h, 6k/act) + tail (120 calls/h, 30 runs/h, 6k/act)
    // IQM of 2 values = mean: callsPerHour=150, runsPerHour=45, avgRunLength=150/45=3.3, STEA=6.00
    expect(tailCont.callsPerHourIqm).toBe(150);
    expect(tailCont.runsPerHourIqm).toBe(45);
    expect(tailCont.avgRunLength).toBe(3.3);
    expect(tailCont.steaKiloETokPerAction).toBe(6);
  });
});
