import assert from "node:assert/strict";
import test from "node:test";

import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import {
  createFakeProvider,
  textResponse,
} from "../agent/helpers.ts";
import {
  createRuntimeHarness,
  readSessionRecords,
} from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
});

const STAGE_ORDER = [
  "lease",
  "session",
  "adapter",
  "execution",
  "subagent",
  "wakeup",
  "notice",
  "reasoning",
];

test("restore reports ordered recovery stages and honest readiness", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([textResponse("noted")]),
    profiles
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_recovery_order",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });
  await runtime.shutdown();

  const reopened = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  const restored = await reopened.restoreSession(session.id);
  assert.equal(restored.ready, true);
  assert.deepEqual(
    restored.recovery.stages.map((stage) => stage.name),
    STAGE_ORDER
  );
  const byName = new Map(
    restored.recovery.stages.map((stage) => [stage.name, stage])
  );
  assert.equal(byName.get("lease")?.status, "completed");
  assert.equal(byName.get("session")?.status, "completed");
  assert.equal(byName.get("adapter")?.status, "completed");
  assert.equal(byName.get("execution")?.status, "skipped");
  assert.equal(byName.get("subagent")?.status, "skipped");
  assert.equal(byName.get("notice")?.status, "completed");
  assert.equal(
    byName.get("reasoning")?.issues.some((issue) =>
      issue.includes("advisory")
    ),
    true
  );
  await reopened.shutdown();
});

test("repeated restore is idempotent", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([textResponse("noted")]),
    profiles
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_recovery_repeat",
  });
  await runtime.run({
    trigger: { type: "user_input", content: "hello" },
  });
  await runtime.shutdown();

  const reopened = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  try {
    const first = await reopened.restoreSession(session.id);
    const second = await reopened.restoreSession(session.id);
    assert.equal(first.ready, true);
    assert.equal(second.ready, true);
    assert.deepEqual(
      second.recovery.stages.map((stage) => stage.name),
      STAGE_ORDER
    );
    assert.equal(second.observedNotices, 0);
    assert.equal(
      typeof first.wakeupRecovery?.delivered,
      "number"
    );
    assert.equal(
      second.wakeupRecovery?.delivered,
      first.wakeupRecovery?.delivered
    );
    const records = await readSessionRecords(
      harness.storage,
      session.id
    );
    assert.equal(records.turns.length, 1);
    assert.equal(records.runs.length, 1);
  } finally {
    await reopened.shutdown();
  }
});

test("runtime-owned in-memory subagent stores are reported", async (t) => {
  const harness = await createRuntimeHarness(
    createFakeProvider([]),
    profiles,
    {
      subagents: {
        runner: {
          async run() {
            throw new Error("unused");
          },
        },
        async resolveWork() {
          throw new Error("unused");
        },
      },
    }
  );
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  const session = await runtime.createSession({
    worldSessionId: "world_recovery_subagent_memory",
  });
  await runtime.shutdown();

  const reopened = createMindRuntimeInst({
    ...harness.options,
    model: createFakeProvider([]),
  });
  try {
    const restored = await reopened.restoreSession(session.id);
    const subagent = restored.recovery.stages.find(
      (stage) => stage.name === "subagent"
    );
    assert.equal(subagent?.status, "completed");
    assert.equal(
      subagent?.issues.some((issue) =>
        issue.includes("in-memory artifact")
      ),
      true
    );
    assert.equal(
      subagent?.issues.some((issue) =>
        issue.includes("in-memory Journal")
      ),
      true
    );
    assert.equal(restored.ready, true);
  } finally {
    await reopened.shutdown();
  }
});
