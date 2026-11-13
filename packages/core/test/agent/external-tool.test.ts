import assert from "node:assert/strict";
import test from "node:test";

import { testTool } from "../tools/helpers.ts";
import {
  createAgentHarness,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";

function externalTool() {
  return testTool({
    name: "test__external_start",
    executionMode: "long_running",
    sideEffect: "external",
    handler: async () => ({
      status: "running",
      content: "external operation accepted",
      externalExecutionId: "exec_1",
    }),
  });
}

const allowAll = {
  async check() {
    return { allowed: true as const };
  },
};

test("records an execution ref when a long-running tool returns a receipt", async () => {
  const harness = await createAgentHarness({
    tools: [externalTool()],
    accessPolicy: allowAll,
    responses: [
      toolResponse([{ id: "call_1", name: "test__external_start" }]),
      textResponse("continuing"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "final_response");
    assert.equal(result.toolCallCount, 1);

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const toolMessages = transcript.filter(
      (message) => message.toolCallId === "call_1"
    );
    assert.equal(toolMessages.length, 1);
    assert.equal(toolMessages[0].metadata?.toolResultStatus, "running");
    assert.equal(
      toolMessages[0].metadata?.externalExecutionId,
      "exec_1"
    );

    const refs = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.equal(refs.length, 1);
    assert.deepEqual(
      {
        externalExecutionId: refs[0].externalExecutionId,
        sessionId: refs[0].sessionId,
        turnId: refs[0].turnId,
        runId: refs[0].runId,
        toolCallId: refs[0].toolCallId,
        capability: refs[0].capability,
        status: refs[0].status,
      },
      {
        externalExecutionId: "exec_1",
        sessionId: harness.session.id,
        turnId: harness.turn.id,
        runId: harness.run.id,
        toolCallId: "call_1",
        capability: "test__external_start",
        status: "running",
      }
    );
  } finally {
    await harness.cleanup();
  }
});

test("ends the current run on budget without waiting for the external task", async () => {
  const harness = await createAgentHarness({
    tools: [externalTool()],
    accessPolicy: allowAll,
    budget: { maxModelCalls: 1, maxToolCalls: 1 },
    responses: [
      toolResponse([{ id: "call_1", name: "test__external_start" }]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "budget_exhausted");
    assert.equal(result.endReason, "budget_exhausted");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );

    const refs = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.equal(refs.length, 1);
    assert.equal(refs[0].externalExecutionId, "exec_1");

    const transcript = await harness.manager.getTranscript(harness.session.id);
    assert.equal(
      transcript.filter((message) => message.toolCallId === "call_1").length,
      1
    );
  } finally {
    await harness.cleanup();
  }
});
