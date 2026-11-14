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

function immediateTool() {
  return testTool({
    name: "test__immediate",
    executionMode: "immediate",
    sideEffect: "none",
    handler: async () => ({
      status: "completed",
      content: "immediate done",
    }),
  });
}

const allowAll = {
  async check() {
    return { allowed: true as const };
  },
};

test("hands off the run after a long-running receipt", async () => {
  const harness = await createAgentHarness({
    tools: [externalTool()],
    accessPolicy: allowAll,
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

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "external_handoff");
    assert.equal(result.toolCallCount, 1);
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );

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

test("external handoff takes precedence over the model-call budget", async () => {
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

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "external_handoff");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("mixed immediate and running results are persisted before handoff", async () => {
  const harness = await createAgentHarness({
    tools: [externalTool(), immediateTool()],
    accessPolicy: allowAll,
    responses: [
      toolResponse([
        { id: "call_1", name: "test__external_start" },
        { id: "call_2", name: "test__immediate" },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "external_handoff");
    assert.equal(result.toolCallCount, 2);
    assert.equal(harness.provider.requests.length, 1);

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const running = transcript.find(
      (message) => message.toolCallId === "call_1"
    );
    const immediate = transcript.find(
      (message) => message.toolCallId === "call_2"
    );
    assert.equal(running?.metadata?.toolResultStatus, "running");
    assert.equal(immediate?.metadata?.toolResultStatus, "completed");

    const refs = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.deepEqual(
      refs.map((ref) => ref.externalExecutionId),
      ["exec_1"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("deferred calls are closed as unknown when handing off", async () => {
  const harness = await createAgentHarness({
    tools: [externalTool()],
    accessPolicy: allowAll,
    budget: { maxToolCalls: 1 },
    responses: [
      toolResponse([
        { id: "call_1", name: "test__external_start" },
        { id: "call_2", name: "test__external_start" },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "external_handoff");

    const transcript = await harness.manager.getTranscript(harness.session.id);
    const running = transcript.find(
      (message) => message.toolCallId === "call_1"
    );
    const deferred = transcript.find(
      (message) => message.toolCallId === "call_2"
    );
    assert.equal(running?.metadata?.toolResultStatus, "running");
    assert.equal(deferred?.metadata?.toolResultStatus, "unknown");
    assert.equal(deferred?.metadata?.synthetic, true);
  } finally {
    await harness.cleanup();
  }
});

test("cancellation after persistence takes precedence over handoff", async () => {
  const controller = new AbortController();
  const harness = await createAgentHarness({
    tools: [externalTool()],
    accessPolicy: allowAll,
    wrapSessions: (sessions) => ({
      ...sessions,
      async appendMessages(sessionId, messages) {
        const result = await sessions.appendMessages(
          sessionId,
          messages
        );
        if (messages.some((message) => message.role === "tool")) {
          controller.abort();
        }
        return result;
      },
    }),
    responses: [
      toolResponse([{ id: "call_1", name: "test__external_start" }]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      controller.signal
    );

    assert.equal(result.status, "interrupted");
    assert.equal(result.endReason, "cancelled");
    assert.equal(harness.provider.requests.length, 1);
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "interrupted"]
    );
    const refs = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.deepEqual(
      refs.map((ref) => ref.externalExecutionId),
      ["exec_1"]
    );
  } finally {
    await harness.cleanup();
  }
});

test("a p6-owned tool does not write an ExecutionRef", async () => {
  const tool = testTool({
    name: "test__external_owned",
    executionMode: "long_running",
    sideEffect: "external",
    externalExecutionOwner: "p6",
    handler: async () => ({
      status: "running",
      content: "accepted",
      externalExecutionId: "exec_owned",
    }),
  });
  const harness = await createAgentHarness({
    tools: [tool],
    accessPolicy: allowAll,
    responses: [
      toolResponse([{ id: "call_1", name: "test__external_owned" }]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "external_handoff");
    assert.deepEqual(
      await harness.manager.listOpenExecutionRefs(harness.session.id),
      []
    );
  } finally {
    await harness.cleanup();
  }
});

test("mixed ownership writes only legacy ExecutionRefs", async () => {
  const legacy = testTool({
    name: "test__external_legacy",
    executionMode: "long_running",
    sideEffect: "external",
    handler: async () => ({
      status: "running",
      content: "accepted",
      externalExecutionId: "exec_legacy",
    }),
  });
  const owned = testTool({
    name: "test__external_p6",
    executionMode: "long_running",
    sideEffect: "external",
    externalExecutionOwner: "p6",
    handler: async () => ({
      status: "running",
      content: "accepted",
      externalExecutionId: "exec_p6",
    }),
  });
  const harness = await createAgentHarness({
    tools: [legacy, owned],
    accessPolicy: allowAll,
    responses: [
      toolResponse([
        { id: "call_1", name: "test__external_legacy" },
        { id: "call_2", name: "test__external_p6" },
      ]),
      textResponse("never"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );

    assert.equal(result.endReason, "external_handoff");
    const refs = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.deepEqual(
      refs.map((ref) => ({
        externalExecutionId: ref.externalExecutionId,
        toolCallId: ref.toolCallId,
      })),
      [{ externalExecutionId: "exec_legacy", toolCallId: "call_1" }]
    );
  } finally {
    await harness.cleanup();
  }
});

test("an immediate-only batch keeps the existing loop behavior", async () => {
  const harness = await createAgentHarness({
    tools: [immediateTool()],
    accessPolicy: allowAll,
    responses: [
      toolResponse([{ id: "call_1", name: "test__immediate" }]),
      textResponse("done"),
    ],
  });

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.status, "completed");
    assert.equal(result.endReason, "final_response");
    assert.equal(harness.provider.requests.length, 2);
  } finally {
    await harness.cleanup();
  }
});
