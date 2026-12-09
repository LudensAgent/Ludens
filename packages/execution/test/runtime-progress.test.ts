import assert from "node:assert/strict";
import test from "node:test";

import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  deriveMaterialRef,
} from "@ludensagent/execution";
import type {
  AdapterOperationProgress,
  ExecutionMaterialStore,
  SkillAdapterPort,
  SkillExecutionLifecycleEvent,
} from "@ludensagent/execution";
import {
  allowAllGrants,
  createFakeAdapter,
  derivedFixedDescription,
  environment,
  fixedDescription,
  waitForStatus,
  type FakeAdapterOptions,
} from "./helpers.ts";

const SESSION = "session-progress";
const ORIGIN = {
  sessionId: SESSION,
  turnId: "turn-1",
  runId: "run-1",
  toolCallId: "call-root",
} as const;

interface Fixture {
  readonly store: ExecutionMaterialStore;
  readonly runtime: ReturnType<typeof createSkillExecutionRuntime>;
  readonly adapter: ReturnType<typeof createFakeAdapter>;
  readonly executionId: string;
}

function progressEvent(
  operationId: string,
  sequence: number,
  overrides: Partial<AdapterOperationProgress> = {},
): AdapterOperationProgress {
  return {
    operationId,
    sequence,
    eventId: `${operationId}:${sequence}`,
    occurredAt: 1_000 + sequence,
    environmentRevision: "env-r1",
    summary: `step ${sequence}`,
    ...overrides,
  };
}

async function runProgressFixture(
  description: ReturnType<typeof derivedFixedDescription>,
  options: FakeAdapterOptions = {},
): Promise<Fixture & { readonly events: SkillExecutionLifecycleEvent[] }> {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter(options);
  const executionId = "exec-progress";
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: `origin:${executionId}`,
  });
  await store.create(
    createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description,
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
  );
  const events: SkillExecutionLifecycleEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  await runtime.start({
    executionId,
    materialRef,
    adapter: adapter.port,
    grantAuthority: allowAllGrants,
  });
  return { store, runtime, adapter, executionId, events };
}

test("an important adapter progress event is routed as important_event", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: {
      onInvoke: (operationId) => [
        progressEvent(operationId, 1, {
          important: true,
          stage: "near_end",
          fraction: 0.6,
          summary: "the delegation is still running near its time budget",
        }),
      ],
    },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    const operationId = fixture.adapter.invocations[0]!;
    const important = fixture.events.filter(
      (event) => event.type === "important_event",
    );
    assert.equal(important.length, 1);
    assert.equal(
      important[0]?.summary,
      "the delegation is still running near its time budget",
    );
    assert.equal(
      important[0]?.progress,
      undefined,
      "only ordinary progress events carry progress evidence",
    );
    assert.equal(important[0]?.status, "running");
    assert.equal(
      fixture.events.some(
        (event) =>
          event.type === "progress" &&
          event.progress?.operationEventId === `${operationId}:1`
      ),
      false,
      "an important milestone is not also reported as ordinary progress"
    );
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("adapter progress is associated with the pending base call", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: {
      onInvoke: (operationId) => [
        progressEvent(operationId, 1, {
          stage: "stage-a",
          fraction: 0.25,
          summary: "stage A completed",
        }),
        progressEvent(operationId, 2, {
          stage: "stage-b",
          fraction: 0.75,
          summary: "stage B completed",
        }),
      ],
    },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    const progress = fixture.events.filter(
      (event) => event.type === "progress" && event.progress !== undefined,
    );
    assert.equal(progress.length, 2);
    assert.equal(fixture.adapter.invocations.length, 1);
    const operationId = fixture.adapter.invocations[0]!;
    assert.deepEqual(
      progress.map((event) => event.progress?.operationId),
      [operationId, operationId],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.callId),
      ["call-1", "call-1"],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.path),
      ["root", "root"],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.operationSequence),
      [1, 2],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.operationEventId),
      [`${operationId}:1`, `${operationId}:2`],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.stage),
      ["stage-a", "stage-b"],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.fraction),
      [0.25, 0.75],
    );
    assert.deepEqual(
      progress.map((event) => event.summary),
      ["stage A completed", "stage B completed"],
    );
    assert.deepEqual(
      progress.map((event) => event.executionId),
      [fixture.executionId, fixture.executionId],
    );
    assert.ok(progress[1]!.revision > progress[0]!.revision);
    assert.ok(progress[0]!.revision > 0);
    assert.deepEqual(
      progress.map((event) => event.status),
      ["running", "running"],
    );
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("stale, duplicate, foreign and environment-mismatched progress is rejected", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: {
      onInvoke: (operationId) => [
        progressEvent(operationId, 1, { eventId: "stable-1" }),
        progressEvent(operationId, 2, { eventId: "stable-1" }),
        progressEvent(operationId, 1, { eventId: "stable-2" }),
        progressEvent("other-operation", 3, { eventId: "stable-3" }),
        progressEvent(operationId, 4, {
          eventId: "stable-4",
          environmentRevision: "env-other",
        }),
        progressEvent(operationId, 5, {
          eventId: "stable-5",
          fraction: 1.5,
        }),
        progressEvent(operationId, 6, {
          eventId: "stable-6",
          important: "yes" as unknown as boolean,
        }),
        progressEvent(operationId, 3, { eventId: "stable-3" }),
      ],
    },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    const progress = fixture.events.filter(
      (event) => event.type === "progress" && event.progress !== undefined,
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.operationEventId),
      ["stable-1", "stable-3"],
    );
    assert.deepEqual(
      progress.map((event) => event.progress?.operationSequence),
      [1, 3],
    );
    // The adapter stream is closed at the terminal boundary: a later event
    // for the same operation never reaches the execution lifecycle.
    fixture.adapter.emitProgress(
      fixture.adapter.invocations[0]!,
      progressEvent(fixture.adapter.invocations[0]!, 4, {
        eventId: "stable-4",
      }),
    );
    assert.equal(
      fixture.events.filter(
        (event) => event.type === "progress" && event.progress !== undefined,
      ).length,
      2,
    );
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("an adapter without progress support executes unchanged", async () => {
  const store = createInMemoryExecutionMaterialStore();
  const runtime = createSkillExecutionRuntime({ store, clock: () => 2_000 });
  const adapter = createFakeAdapter();
  const executionId = "exec-legacy";
  const materialRef = deriveMaterialRef({
    sessionId: SESSION,
    idempotencyKey: `origin:${executionId}`,
  });
  await store.create(
    createExecutionMaterial({
      materialRef,
      sessionId: SESSION,
      origin: ORIGIN,
      description: fixedDescription(),
      binding: adapter.port.binding,
      environment: environment(),
      clock: () => 1_000,
    }),
  );
  const events: SkillExecutionLifecycleEvent[] = [];
  runtime.subscribe((event) => events.push(event));
  try {
    await runtime.start({
      executionId,
      materialRef,
      adapter: adapter.port as SkillAdapterPort,
      grantAuthority: allowAllGrants,
    });
    await waitForStatus(runtime, executionId, "completed");
    assert.equal(
      events.filter(
        (event) => event.type === "progress" && event.progress !== undefined,
      ).length,
      0,
    );
    assert.equal(adapter.invocations.length, 1);
  } finally {
    await runtime.shutdown();
  }
});

test("a throwing invoke releases the progress subscription", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    invoke: async () => {
      throw new Error("SDK continuation lost");
    },
    progress: {
      onInvoke: (operationId) => [
        progressEvent(operationId, 1, { summary: "started" }),
      ],
    },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "unknown");
    const before = fixture.events.filter(
      (event) => event.type === "progress" && event.progress !== undefined,
    );
    assert.equal(before.length, 1);
    fixture.adapter.emitProgress(
      fixture.adapter.invocations[0]!,
      progressEvent(fixture.adapter.invocations[0]!, 2, {
        eventId: "after-throw",
        summary: "late",
      }),
    );
    assert.equal(
      fixture.events.filter(
        (event) => event.type === "progress" && event.progress !== undefined,
      ).length,
      1,
    );
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("a throwing progress subscription never blocks an admitted operation", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: { subscribeThrows: true },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    assert.equal(fixture.adapter.invocations.length, 1);
    assert.equal(
      fixture.events.filter(
        (event) => event.type === "progress" && event.progress !== undefined,
      ).length,
      0,
    );
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("a throwing progress unsubscribe does not discard a valid result", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: { unsubscribeThrows: true },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    assert.equal(fixture.adapter.invocations.length, 1);
    const status = await fixture.runtime.getStatus(fixture.executionId);
    assert.equal(status?.status, "completed");
  } finally {
    await fixture.runtime.shutdown();
  }
});

test("a long progress summary is bounded by UTF-8 bytes", async () => {
  const fixture = await runProgressFixture(derivedFixedDescription(), {
    progress: {
      onInvoke: (operationId) => [
        progressEvent(operationId, 1, {
          summary: `😀${"x".repeat(600)}`,
        }),
      ],
    },
  });
  try {
    await waitForStatus(fixture.runtime, fixture.executionId, "completed");
    const progress = fixture.events.filter(
      (event) => event.type === "progress" && event.progress !== undefined,
    );
    assert.equal(progress.length, 1);
    const summary = progress[0]!.summary;
    assert.ok(Buffer.byteLength(summary, "utf8") <= 512);
    assert.ok(summary.endsWith("..."));
    assert.ok(!summary.includes("�"));
  } finally {
    await fixture.runtime.shutdown();
  }
});
