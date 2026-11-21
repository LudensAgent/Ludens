import assert from "node:assert/strict";
import test from "node:test";

import { textResponse, toolResponse } from "../agent/helpers.ts";
import {
  createLiveComposition,
  createLiveSkillCatalog,
} from "../fixtures/live-skill-composition.ts";
import {
  createQueuedProvider,
  metadataValue,
  runWhenIdle,
  toolCall,
  toolResult,
  waitForTerminal,
} from "../fixtures/live-skill-test-helpers.ts";

test("a one-shot sequence dispatches steps without another model call", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "oak",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe twice" },
    });
    const result = await toolResult(composition, session.id, "call_seq");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]", "root/steps[1]/then"]
    );
    assert.deepEqual(
      composition.adapter.invocations.map((call) => call.inputs.target),
      ["oak", "oak"]
    );
    // The receipt records each step's resolved inputs, not only its ref.
    assert.deepEqual(material?.report.calls[1]?.inputs, { target: "oak" });
    // One model call produced the sequence; the next saw its result. No model
    // call happened between the steps.
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a tightened call budget fails before any step dispatches", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_budget", "skill__sequence", {
        steps: [
          { id: "first", skill: catalog.baseRef, inputs: { target: "oak" } },
          { id: "second", skill: catalog.baseRef, inputs: { target: "oak" } },
        ],
        limits: { maxCalls: 1 },
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({ catalog, provider });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-budget",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "run a bounded sequence" },
    });
    const result = await toolResult(composition, session.id, "call_seq_budget");
    assert.equal(result.metadata?.toolResultStatus, "failed");
    assert.match(result.content ?? "", /budget_exceeded/);
    assert.equal(composition.adapter.invocations.length, 0);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});

test("a false step precondition stops the remaining steps", async () => {
  const catalog = await createLiveSkillCatalog();
  const provider = createQueuedProvider();
  provider.push(
    toolResponse([
      toolCall("call_seq_stop", "skill__sequence", {
        steps: [
          {
            id: "first",
            skill: catalog.baseRef,
            inputs: { target: "oak" },
          },
          {
            id: "second",
            skill: catalog.baseRef,
            inputs: {
              target: { $from: { step: "first", path: "result" } },
            },
            when: {
              step: "first",
              path: "result",
              cmp: "eq",
              value: "wrong",
            },
          },
        ],
      }),
    ]),
    textResponse("done")
  );
  const composition = await createLiveComposition({
    catalog,
    provider,
    shortActionWaitMs: 1_500,
  });
  try {
    const session = await composition.runtime.createSession({
      worldSessionId: "world-live-sequence-stop",
    });
    await runWhenIdle(composition, {
      trigger: { type: "user_input", content: "observe once" },
    });
    const result = await toolResult(composition, session.id, "call_seq_stop");
    assert.equal(
      result.metadata?.toolResultStatus,
      "completed",
      result.content ?? ""
    );
    const executionId = metadataValue(result, "externalExecutionId");
    assert.equal(typeof executionId, "string");
    await waitForTerminal(composition, executionId as string);
    const material = await composition.materialStore.findByExecutionId(
      executionId as string
    );
    assert.equal(material?.report.status, "completed");
    assert.equal(material?.report.stopReason, "precondition_false");
    assert.deepEqual(
      material?.report.calls.map((call) => call.path),
      ["root/steps[0]"]
    );
    assert.deepEqual(material?.report.untriedPaths, [
      "root/steps[1]/then",
    ]);
    assert.equal(composition.adapter.invocations.length, 1);
    assert.equal(provider.requests.length, 2);
  } finally {
    await composition.shutdown();
  }
});
