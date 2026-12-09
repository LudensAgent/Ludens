import assert from "node:assert/strict";
import test from "node:test";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextBuildRequest,
  ContextBuildResult,
  ContextProfile,
  ContextProjectionVerifier,
  ContextRetrievalPlan,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import { createInMemoryHarness } from "../session/helpers.ts";

const profile: ContextProfile = {
  mode: "fast",
  budget: { maxInputTokens: 10_000, maxOutputTokens: 100 },
  maxHistoryMessages: 20,
  maxDynamicEntries: 10,
  retrieval: "minimal",
};

const messages: MindMessage[] = [
  { id: "msg_user", role: "user", content: "go", createdAt: 1 },
  { id: "msg_assistant", role: "assistant", content: "done", createdAt: 2 },
];

interface SnapshotHarness {
  manager: SessionManager;
  session: MindSession;
  calls(): number;
  build(
    runId: string,
    retrievalPlan?: ContextRetrievalPlan,
    projection?: ContextBuildRequest["projection"]
  ): Promise<ContextBuildResult>;
  cleanup(): Promise<void>;
}

async function createSnapshotHarness(
  projectionVerifier?: ContextProjectionVerifier
): Promise<SnapshotHarness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(session.id, messages);
  let calls = 0;
  let sequence = 0;
  const engine = createContextEngine({
    sessions: base.manager,
    prompts: {
      systemPrompt: () => "SYSTEM",
      runtimeInstructions: () => "RUNTIME",
    },
    ports: {
      memory: {
        search: async () => {
          calls += 1;
          return {
            entries: [
              {
                id: "memory:1",
                type: "memory",
                source: "memory",
                content: "remembered fact",
                createdAt: 1,
                provenance: "source",
                freshness: "recent",
                references: ["memory:1"],
              },
            ],
            references: [],
          };
        },
      },
    },
    validateModelRequest,
    tokenEstimator: createTokenEstimator(),
    generateMessageId: (prefix) => `${prefix}_${++sequence}`,
    ...(projectionVerifier === undefined
      ? {}
      : { projectionVerifier }),
  });
  return {
    manager: base.manager,
    session,
    calls: () => calls,
    build: (runId, retrievalPlan, projection) => {
      sequence += 1;
      return engine.buildRequest({
        sessionId: session.id,
        turnId: `turn_${sequence}`,
        runId,
        modelCallId: `mcall_${sequence}`,
        model: "fake-model",
        profile,
        trigger: { type: "scheduled", reason: "tick" },
        focus: {},
        ...(retrievalPlan === undefined ? {} : { retrievalPlan }),
        ...(projection === undefined ? {} : { projection }),
      } satisfies ContextBuildRequest);
    },
    cleanup: base.cleanup,
  };
}

test("retrieval is a Run snapshot with labelled cases", async () => {
  const harness = await createSnapshotHarness();
  const plan: ContextRetrievalPlan = { sources: ["memory"] };
  const otherPlan: ContextRetrievalPlan = {
    sources: ["memory", "knowledge"],
  };
  const cases: Array<{
    name: string;
    runId: string;
    plan?: ContextRetrievalPlan;
    expectedStatus: "fresh" | "reused" | undefined;
    expectedCalls: number;
  }> = [
    {
      name: "first call retrieves",
      runId: "run_1",
      plan,
      expectedStatus: "fresh",
      expectedCalls: 1,
    },
    {
      name: "same Run and plan reuses",
      runId: "run_1",
      plan,
      expectedStatus: "reused",
      expectedCalls: 1,
    },
    {
      name: "new Run retrieves",
      runId: "run_2",
      plan,
      expectedStatus: "fresh",
      expectedCalls: 2,
    },
    {
      name: "changed plan retrieves",
      runId: "run_2",
      plan: otherPlan,
      expectedStatus: "fresh",
      expectedCalls: 3,
    },
    {
      name: "empty plan is not reported as retrieval",
      runId: "run_3",
      expectedStatus: undefined,
      expectedCalls: 3,
    },
  ];
  let firstAnchor: string | undefined;
  try {
    for (const item of cases) {
      const result = await harness.build(item.runId, item.plan);
      assert.equal(
        result.trace.retrievalSnapshotStatus,
        item.expectedStatus,
        item.name
      );
      assert.equal(harness.calls(), item.expectedCalls, item.name);
      if (item.name === "first call retrieves") {
        assert.ok(result.selectedEntryIds.includes("memory:1"), item.name);
        assert.match(result.request.messages.at(-2)!.content!, /remembered fact/);
        firstAnchor = result.trace.cache?.segments.history.at(-1);
        assert.ok(firstAnchor, item.name);
      }
      if (item.name === "same Run and plan reuses") {
        assert.equal(
          result.trace.cache?.segments.history.at(-1),
          firstAnchor,
          "the anchor containing the retrieved fact is byte-identical on the Call 1 retry"
        );
      }
    }
  } finally {
    await harness.cleanup();
  }
});

test("a failed build does not define the Run retrieval snapshot", async () => {
  const harness = await createSnapshotHarness({
    async verify() {
      throw new Error("projection verification failed");
    },
  });
  const plan: ContextRetrievalPlan = { sources: ["memory"] };
  try {
    await assert.rejects(
      harness.build("run_1", plan, { version: 1, entries: [] }),
      /projection verification failed/
    );
    assert.equal(harness.calls(), 1);

    const retry = await harness.build("run_1", plan);
    assert.equal(retry.trace.retrievalSnapshotStatus, "fresh");
    assert.equal(harness.calls(), 2);
  } finally {
    await harness.cleanup();
  }
});

test("malformed retrieval plans fail with invalid_request before retrieval", async () => {
  const harness = await createSnapshotHarness();
  const cases: Array<{ name: string; plan: unknown }> = [
    { name: "missing sources", plan: {} },
    { name: "null sources", plan: { sources: null } },
    { name: "string sources", plan: { sources: "memory" } },
    {
      name: "non-array requiredSources",
      plan: { sources: ["memory"], requiredSources: "memory" },
    },
  ];
  try {
    for (const item of cases) {
      await assert.rejects(
        harness.build("run_bad", item.plan as ContextRetrievalPlan),
        (error: unknown) =>
          (error as { code?: string }).code === "invalid_request",
        item.name
      );
    }
    assert.equal(harness.calls(), 0);
  } finally {
    await harness.cleanup();
  }
});
