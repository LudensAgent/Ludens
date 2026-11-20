import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SessionStateRecord } from "@ludens/composition/session-state";
import type { DeploymentStores } from "@ludens/composition/stores";
import { createEventHub } from "@ludens/control-plane/event-hub";
import { createRunEventProjector } from "@ludens/control-plane/run-events";

const START = 1_000;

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
  readonly delayMs?: number;
}) {
  let now = START;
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
            async listRuns() {
              return data.runs;
            },
            async listTurns() {
              return data.turns;
            },
          },
          transcript: {
            async read() {
              return data.transcript;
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
        return data.states;
      },
    } as never,
    stores,
    clock: () => now,
    pollMs: 5,
    adapterHealth: (sessionKey) =>
      sessionKey === "s1" ? { state: "ready" } : null,
  });
  return {
    hub,
    projector,
    set<K extends keyof typeof data>(key: K, value: (typeof data)[K]) {
      data[key] = value;
    },
    advance(ms: number) {
      now += ms;
    },
  };
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40));
}

describe("run event projection", () => {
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
