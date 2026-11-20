import { describe, expect, it } from "vitest";
import type {
  ExecutionView,
  RunDetailView,
  RunView,
  SessionStateView,
  WorldStateView,
} from "@ludens/control-plane/api-types";
import type { LiveModelCall, LiveRun } from "@ludens/console/stream/session-model";
import {
  contextSnapshotSummary,
  executionEvidence,
  liveActivity,
  mergeExecutions,
  mergeRuns,
  runDurations,
  sessionTimeline,
  formatDuration,
  tokenSummary,
  transcriptInputSummary,
  transcriptOutput,
  transcriptToolCalls,
  worldRows,
} from "@ludens/console/pages/session-selectors";
import { reduceSessionEvents } from "@ludens/console/stream/session-model";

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
});
