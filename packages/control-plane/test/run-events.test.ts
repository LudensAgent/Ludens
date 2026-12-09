import assert from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";

import type { SessionStateRecord } from "@ludensagent/composition/session-state";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { createRunEventProjector } from "@ludensagent/control-plane/run-events";

const START = 1_000;
const POLL_MS = 5;

function state(overrides: Partial<SessionStateRecord> = {}): SessionStateRecord {
  return {
    sessionKey: "s1",
    phase: "running",
    coreSessionId: "ses_1",
    profileId: "alpha",
    profileRevision: 1,
    packageId: "pkg",
    worldKey: "w",
    memoryPartition: { kind: "world", profileId: "alpha", worldKey: "w" },
    world: { worldKey: "w", worldId: "w", generation: "g" },
    createdAt: 1,
    updatedAt: 1,
    pausedIntervals: [],
    offlineIntervals: [],
    briefDelivered: false,
    ...overrides,
  };
}

function harness(options: {
  readonly states: SessionStateRecord[];
  readonly runs: unknown[];
  readonly turns?: unknown[];
  readonly transcript?: unknown[];
  readonly failStorage?: boolean;
  readonly failFirstStateRead?: boolean;
  readonly failTranscript?: boolean;
  readonly delayMs?: number;
  readonly versioned?: boolean | "unavailable";
  readonly assistantOutputs?: Record<string, { content?: string; toolCalls: { id: string; name: string }[] }>;
}) {
  let now = START;
  let revision = 0;
  let failStateRead = options.failFirstStateRead;
  const reads = { runs: 0, turns: 0 };
  const ranges: ({ fromSequence: number; toSequence: number } | undefined)[] = [];
  const hub = createEventHub({ bufferSize: 50 });
  const data = {
    states: options.states,
    runs: options.runs,
    turns: options.turns ?? [],
    transcript: options.transcript ?? [],
  };
  const stores = {
    sessionStorage: {
      async read(work: (value: unknown) => Promise<unknown>) {
        if (options.failStorage === true) {
          throw new Error("storage failed");
        }
        if (options.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        return work({
          sessions: {
            ...(options.versioned && {
              async runHistoryRevision() {
                if (options.versioned === "unavailable") throw new Error("revision unavailable");
                return String(revision);
              },
            }),
            async listRuns() {
              reads.runs++;
              return data.runs;
            },
            async listTurns() {
              reads.turns++;
              return data.turns;
            },
          },
          transcript: {
            ...(options.assistantOutputs && {
              async lookup() {
                return { assistantOutput: (runId: string) => options.assistantOutputs?.[runId] };
              },
            }),
            async lastSequence() {
              if (options.failTranscript) throw new Error("transcript unavailable");
              return data.transcript.length;
            },
            async read(_id: string, range?: { fromSequence: number; toSequence: number }) {
              ranges.push(range);
              return range ? data.transcript.slice(range.fromSequence - 1, range.toSequence) : data.transcript;
            },
          },
        });
      },
    },
  } as unknown as DeploymentStores;
  const projector = createRunEventProjector({
    hub,
    states: {
      async list() {
        if (failStateRead) {
          failStateRead = false;
          throw new Error("states unavailable");
        }
        return data.states;
      },
    } as never,
    stores,
    clock: () => now,
    pollMs: POLL_MS,
    adapterHealth: (sessionKey) =>
      sessionKey === "s1" ? { state: "ready" } : null,
  });
  return {
    hub,
    projector,
    reads,
    ranges,
    set<K extends keyof typeof data>(key: K, value: (typeof data)[K]) {
      data[key] = value;
      if (key === "runs" || key === "turns") revision++;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

function startPolling(t: TestContext, h: ReturnType<typeof harness>) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  h.projector.start();
  t.after(h.projector.close);
  return async () => {
    t.mock.timers.tick(POLL_MS);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
}

describe("run event projection", () => {
  it("reads indexed assistant output for each finished run without requesting historical entries", async (t) => {
    const run = {
      id: "has-output", turnId: "t", status: "completed", createdAt: START,
      reasoningMode: "fast", modelCallCount: 2, toolCallCount: 1,
    };
    const indexed = {
      content: "reply", toolCalls: [{ id: "call", name: "observe", arguments: { private: true } }],
      extra: "private",
    };
    const h = harness({
      states: [state()], runs: [run, { ...run, id: "tool-only" }, { ...run, id: "silent" }],
      assistantOutputs: { "has-output": indexed, "tool-only": { toolCalls: [{ id: "c", name: "inspect" }] } },
    });
    const tick = startPolling(t, h);
    await tick();
    const events = h.hub.history({ sessionKey: "s1" });
    assert.deepEqual(events.map(({ type }) => type), [
      "run.started", "run.started", "run.started",
      "run.finished", "model.output", "run.finished", "model.output", "run.finished",
    ]);
    assert.deepEqual(events[4].data, {
      runId: "has-output", content: "reply", toolCalls: [{ id: "call", name: "observe" }],
    });
    assert.deepEqual(events[6].data, { runId: "tool-only", toolCalls: [{ id: "c", name: "inspect" }] });
    assert.deepEqual(h.ranges, []);
  });

  it("still observes run transitions when the storage revision is unavailable", async (t) => {
    const run = {
      id: "r", turnId: "t", status: "running", createdAt: START,
      reasoningMode: "fast", modelCallCount: 0, toolCallCount: 0,
    };
    const h = harness({ states: [state()], runs: [run], versioned: "unavailable" });
    const tick = startPolling(t, h);
    await tick();
    h.set("runs", [{ ...run, status: "failed" }]);
    await tick();
    assert.deepEqual(h.hub.history({ sessionKey: "s1" }).map(({ type }) => type), ["run.started", "run.finished"]);
  });

  it("resumes after a state read failure and projects terminal facts even if the transcript is unavailable", async (t) => {
    const h = harness({
      states: [state()], failFirstStateRead: true, failTranscript: true,
      runs: [{ id: "r", turnId: "t", status: "failed", createdAt: START, failure: {},
        reasoningMode: "fast", startedAt: START, modelCallCount: 1, toolCallCount: 0 }],
    });
    const tick = startPolling(t, h);
    await tick();
    assert.equal(h.hub.publishedCount(), 0);
    await tick();
    const events = h.hub.history({ sessionKey: "s1" });
    assert.deepEqual(events.map(({ type }) => type), ["run.started", "run.finished"]);
    assert.deepEqual(events[1].data, {
      runId: "r", status: "failed", modelCallCount: 1, toolCallCount: 0,
      durationMs: null, failure: { message: null },
    });
  });

  it("reads older transcript windows only in bounded pages and preserves all tool calls in order", async (t) => {
    const run = {
      id: "r", turnId: "t", status: "completed", createdAt: START,
      reasoningMode: "fast", modelCallCount: 0, toolCallCount: 0,
    };
    const transcript = [
      { message: { role: "assistant", metadata: { runId: "r" }, content: "early",
        toolCalls: [{ id: "a", name: "first", arguments: { private: true } }, { id: "b", name: "second" }] } },
      ...Array.from({ length: 250 }, () => ({ message: { role: "assistant", metadata: { runId: "other" }, content: "other" } })),
      { message: { role: "user", metadata: { runId: "r" }, content: "not a reply" } },
      { message: { role: "assistant", content: "unscoped" } },
      { message: { role: "assistant", metadata: { runId: "r" }, content: "" } },
      { message: { role: "assistant", metadata: { runId: "r" }, toolCalls: [{ id: "c", name: "third" }] } },
    ];
    const h = harness({ states: [state()], runs: [run], transcript });
    const tick = startPolling(t, h);
    await tick();
    assert.deepEqual(h.hub.history({ sessionKey: "s1" }).find(({ type }) => type === "model.output")?.data, {
      runId: "r", content: "", toolCalls: [
        { id: "a", name: "first" }, { id: "b", name: "second" }, { id: "c", name: "third" },
      ],
    });
    assert.ok(h.ranges.length > 1, "read the entire transcript in one operation");
    assert.equal(h.ranges[0]?.toSequence, transcript.length);
    assert.ok(h.ranges.every((range) => range && range.toSequence - range.fromSequence < 128));
  });

  it("skips unchanged histories and detects committed writes with identical session timestamps", async (t) => {
    const run = {
      id: "r", turnId: "t", status: "running", createdAt: START,
      reasoningMode: "fast", modelCallCount: 0, toolCallCount: 0,
    };
    const h = harness({ states: [state()], runs: [run], versioned: true });
    const tick = startPolling(t, h);
    await tick();
    await tick();
    h.set("states", [state({ phase: "paused" })]);
    await tick();
    assert.deepEqual(h.reads, { runs: 1, turns: 1 });
    h.set("turns", [{ id: "t", trigger: { type: "scheduled", reason: "late" } }]);
    await tick();
    h.set("runs", [{ ...run, status: "completed" }]);
    await tick();
    await tick();
    assert.deepEqual(h.reads, { runs: 3, turns: 3 });
    assert.deepEqual(h.hub.history({ sessionKey: "s1" }).map(({ type }) => type), [
      "run.started", "session.state", "adapter.health", "run.finished",
    ]);
    h.set("states", [state({ phase: "stopped" }), state({ sessionKey: "unbound", coreSessionId: undefined })]);
    await tick();
    assert.deepEqual(h.reads, { runs: 3, turns: 3 });
    h.set("states", [state()]);
    await tick();
    assert.deepEqual(h.reads, { runs: 4, turns: 4 }, "re-observe a reactivated session");
  });

  it("projects runs that finish within one poll and sanitizes failures", async () => {
    const harnessed = harness({
      states: [state()],
      runs: [
        {
          id: "run-1",
          turnId: "turn-1",
          status: "completed",
          createdAt: 2_000,
          startedAt: 2_100,
          finishedAt: 2_400,
          reasoningMode: "deliberate",
          modeDecisionSource: "operator",
          modelCallCount: 2,
          toolCallCount: 1,
          failure: { code: "x", message: "failed at C:\\secret\\run.json" },
        },
      ],
      turns: [
        {
          id: "turn-1",
          trigger: { type: "scheduled", reason: "idle_heartbeat" },
        },
      ],
      transcript: [
        {
          message: {
            role: "assistant",
            content: "done",
            metadata: { runId: "run-1" },
            toolCalls: [{ id: "call-1", name: "skill__execute" }],
          },
        },
      ],
    });
    harnessed.projector.start();
    harnessed.projector.start();
    await settle();
    const types = harnessed.hub
      .history({ sessionKey: "s1" })
      .map((event) => event.type);
    assert.deepEqual(types, [
      "run.started",
      "driver.tick",
      "run.finished",
      "model.output",
    ]);
    const started = harnessed.hub.history({ sessionKey: "s1" })[0]!;
    assert.deepEqual(started.data, {
      runId: "run-1",
      turnId: "turn-1",
      trigger: { type: "scheduled", reason: "idle_heartbeat" },
      reasoningMode: "deliberate",
      modeDecisionSource: "operator",
      startedAt: 2_100,
    });
    const finished = harnessed.hub.history({ sessionKey: "s1" })[2]!;
    assert.equal((finished.data as Record<string, unknown>)["durationMs"], 300);
    assert.deepEqual(
      (finished.data as Record<string, unknown>)["failure"],
      { code: "x", message: "failed at [path]" }
    );
    const output = harnessed.hub.history({ sessionKey: "s1" })[3]!;
    assert.deepEqual(output.data, {
      runId: "run-1",
      content: "done",
      toolCalls: [{ id: "call-1", name: "skill__execute" }],
    });

    harnessed.set("states", [state({ phase: "degraded" })]);
    await settle();
    const observed = harnessed.hub
      .history({ sessionKey: "s1" })
      .filter(
        (event) =>
          event.type === "session.state" || event.type === "adapter.health"
      );
    assert.equal(observed.length, 2);
    assert.deepEqual(
      (observed[0]!.data as Record<string, unknown>)["change"],
      "observed"
    );
    harnessed.projector.close();
    harnessed.projector.close();
  });

  it("summarizes triggers without prompt text and handles later transitions", async () => {
    const harnessed = harness({
      states: [state()],
      runs: [
        {
          id: "run-1",
          turnId: "turn-1",
          status: "running",
          createdAt: 2_000,
          reasoningMode: "fast",
          modelCallCount: 0,
          toolCallCount: 0,
        },
        {
          id: "run-2",
          turnId: "turn-2",
          status: "running",
          createdAt: 2_000,
          reasoningMode: "fast",
          modelCallCount: 0,
          toolCallCount: 0,
        },
      ],
      turns: [
        {
          id: "turn-1",
          trigger: { type: "user_input", content: "secret prompt" },
        },
        {
          id: "turn-2",
          trigger: { type: "game_event", event: "entity_entered" },
        },
      ],
    });
    harnessed.projector.start();
    await settle();
    const started = harnessed.hub
      .history({ sessionKey: "s1" })
      .filter((event) => event.type === "run.started");
    assert.deepEqual(
      (started[0]!.data as Record<string, unknown>)["trigger"],
      { type: "user_input", annotation: "operator_message" }
    );
    assert.doesNotMatch(JSON.stringify(started), /secret prompt/);
    assert.deepEqual(
      (started[1]!.data as Record<string, unknown>)["trigger"],
      { type: "game_event", event: "entity_entered" }
    );

    harnessed.set("runs", [
      {
        id: "run-1",
        turnId: "turn-1",
        status: "completed",
        createdAt: 2_000,
        startedAt: 2_100,
        finishedAt: 2_200,
        reasoningMode: "fast",
        modelCallCount: 1,
        toolCallCount: 0,
      },
      {
        id: "run-2",
        turnId: "turn-2",
        status: "waiting_tool",
        createdAt: 2_000,
        reasoningMode: "fast",
        modelCallCount: 1,
        toolCallCount: 1,
      },
    ]);
    await settle();
    const finished = harnessed.hub
      .history({ sessionKey: "s1" })
      .filter((event) => event.type === "run.finished");
    assert.equal(finished.length, 1);
    harnessed.projector.close();
  });

  it("summarizes execution triggers and ignores historical runs", async () => {
    const harnessed = harness({
      states: [state()],
      runs: [
        {
          id: "run-1",
          turnId: "turn-1",
          status: "running",
          createdAt: 2_000,
          reasoningMode: "fast",
          modelCallCount: 0,
          toolCallCount: 0,
        },
        {
          id: "run-2",
          turnId: "turn-2",
          status: "running",
          createdAt: 2_000,
          reasoningMode: "fast",
          modelCallCount: 0,
          toolCallCount: 0,
        },
        {
          id: "run-3",
          turnId: "turn-3",
          status: "running",
          createdAt: 2_000,
          reasoningMode: "fast",
          modelCallCount: 0,
          toolCallCount: 0,
        },
        {
          id: "run-old",
          turnId: "turn-4",
          status: "completed",
          createdAt: 1,
          reasoningMode: "fast",
          modelCallCount: 1,
          toolCallCount: 0,
        },
      ],
      turns: [
        {
          id: "turn-1",
          trigger: { type: "execution_completed", externalExecutionId: "e1" },
        },
        { id: "turn-2", trigger: { type: "mystery", secret: "x" } },
        { id: "turn-3", trigger: "legacy" },
      ],
    });
    harnessed.projector.start();
    await settle();
    const started = harnessed.hub
      .history({ sessionKey: "s1" })
      .filter((event) => event.type === "run.started");
    assert.deepEqual(
      (started[0]!.data as Record<string, unknown>)["trigger"],
      { type: "execution_completed", externalExecutionId: "e1" }
    );
    assert.deepEqual(
      (started[1]!.data as Record<string, unknown>)["trigger"],
      { type: "mystery" }
    );
    assert.deepEqual(
      (started[2]!.data as Record<string, unknown>)["trigger"],
      "legacy"
    );
    assert.equal(started.length, 3);

    harnessed.set("runs", []);
    await settle();
    harnessed.projector.close();
  });

  it("skips a tick while the previous poll is still running", async () => {
    const harnessed = harness({
      states: [state()],
      runs: [],
      delayMs: 20,
    });
    harnessed.projector.start();
    await new Promise((resolve) => setTimeout(resolve, 70));
    harnessed.projector.close();
    assert.equal(harnessed.hub.publishedCount(), 0);
  });

  it("closes safely before start and ignores storage failures", async () => {
    const harnessed = harness({
      states: [state()],
      runs: [],
      failStorage: true,
    });
    harnessed.projector.close();
    harnessed.projector.start();
    await settle();
    assert.equal(harnessed.hub.publishedCount(), 0);
    harnessed.projector.close();
  });

  it("observes HTTP state once and survives storage failures", async () => {
    const harnessed = harness({
      states: [state({ phase: "paused" })],
      runs: [],
      failStorage: true,
    });
    harnessed.projector.observeState(state(), "start");
    harnessed.projector.observeState(
      { ...state(), phase: "paused" },
      "pause"
    );
    harnessed.projector.start();
    await settle();
    const states = harnessed.hub
      .history({ sessionKey: "s1" })
      .filter((event) => event.type === "session.state");
    assert.equal(states.length, 2);
    harnessed.projector.close();
  });
});
