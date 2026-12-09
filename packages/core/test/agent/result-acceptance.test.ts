import assert from "node:assert/strict";
import test from "node:test";

import type { ToolResultPersistenceInput } from "@ludensagent/core/agent/types.ts";
import {
  createAgentHarness,
  runInputOf,
  textResponse,
  toolResponse,
} from "./helpers.ts";
import { testTool } from "../tools/helpers.ts";

function echoTool() {
  return testTool({
    name: "test__echo",
    async handler(args) {
      return {
        status: "completed",
        content: `echo:${String(args.value)}`,
      };
    },
  });
}

test("awaits result admission before the next Model Call", async (t) => {
  const seen: ToolResultPersistenceInput[] = [];
  let acknowledged = false;
  let providerChecked = false;
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        { id: "call_1", name: "test__echo", arguments: { value: "hello" } },
      ]),
      (request) => {
        providerChecked = true;
        assert.equal(acknowledged, true, "admission must be awaited");
        assert.equal(
          request.messages.some(
            (message) => message.role === "tool"
          ),
          true
        );
        return textResponse("done");
      },
    ],
    tools: [echoTool()],
    acceptToolResults: async (input) => {
      seen.push(input);
      await new Promise((resolve) => setTimeout(resolve, 0));
      acknowledged = true;
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    new AbortController().signal
  );

  assert.equal(result.endReason, "final_response");
  assert.equal(providerChecked, true);
  assert.equal(seen.length, 1);
  const admission = seen[0];
  assert.equal(admission.sessionId, harness.session.id);
  assert.equal(admission.runId, harness.run.id);
  assert.equal(admission.deferred, 0);
  assert.equal(admission.calls.length, 1);
  assert.equal(admission.results.length, 1);
  assert.equal(admission.results[0].status, "completed");
  assert.equal(admission.messages.length, 1);
  assert.equal(admission.messages[0].role, "tool");
  assert.equal(admission.messages[0].toolCallId, "call_1");
  assert.equal(admission.messages[0].content, "echo:hello");

  const transcript = await harness.manager.getTranscriptEntries(
    harness.session.id
  );
  const toolEntry = transcript.find(
    (entry) => entry.message.role === "tool"
  );
  assert.ok(toolEntry !== undefined);
  assert.equal(admission.messages[0].id, toolEntry.message.id);
  assert.equal(admission.firstSequence, toolEntry.sequence);
});

test("admits running results and keeps the handoff outcome", async (t) => {
  const seen: ToolResultPersistenceInput[] = [];
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        { id: "call_async", name: "test__external" },
      ]),
    ],
    tools: [
      testTool({
        name: "test__external",
        async handler() {
          return {
            status: "running",
            content: "started",
            externalExecutionId: "exec_async",
          };
        },
      }),
    ],
    acceptToolResults: (input) => {
      seen.push(input);
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    new AbortController().signal
  );

  assert.equal(result.status, "completed");
  assert.equal(result.endReason, "external_handoff");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].results[0].status, "running");
  assert.equal(
    seen[0].results[0].externalExecutionId,
    "exec_async"
  );
  assert.equal(seen[0].messages[0].metadata?.toolResultStatus, "running");
});

test("excludes deferred calls from admission", async (t) => {
  const seen: ToolResultPersistenceInput[] = [];
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        { id: "call_1", name: "test__echo", arguments: { value: "one" } },
        { id: "call_2", name: "test__echo", arguments: { value: "two" } },
      ]),
    ],
    tools: [echoTool()],
    budget: { maxToolCalls: 1 },
    acceptToolResults: (input) => {
      seen.push(input);
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    new AbortController().signal
  );

  assert.equal(result.endReason, "budget_exhausted");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].deferred, 1);
  assert.equal(seen[0].calls.length, 1);
  assert.equal(seen[0].calls[0].id, "call_1");
  assert.equal(seen[0].messages.length, 1);
});

test("reports admission failures without failing the Run", async (t) => {
  const observed: Array<{ error: unknown; input: ToolResultPersistenceInput }> =
    [];
  const harness = await createAgentHarness({
    responses: [
      toolResponse([
        { id: "call_1", name: "test__echo", arguments: { value: "hello" } },
      ]),
      textResponse("done"),
    ],
    tools: [echoTool()],
    acceptToolResults: async () => {
      throw new Error("index unavailable");
    },
    onToolResultAcceptanceError: (error, input) => {
      observed.push({ error, input });
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    new AbortController().signal
  );

  assert.equal(result.endReason, "final_response");
  assert.equal(observed.length, 1);
  assert.equal(
    (observed[0].error as Error).message,
    "index unavailable"
  );
  assert.equal(observed[0].input.messages.length, 1);
});

test("passes the Run cancellation signal to admission", async (t) => {
  const controller = new AbortController();
  const seen: ToolResultPersistenceInput[] = [];
  const harness = await createAgentHarness({
    responses: [
      toolResponse([{ id: "call_abort", name: "test__abort" }]),
    ],
    tools: [
      testTool({
        name: "test__abort",
        async handler() {
          controller.abort(new Error("stop"));
          return { status: "completed", content: "aborted during tool" };
        },
      }),
    ],
    acceptToolResults: (input) => {
      seen.push(input);
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    controller.signal
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal.aborted, true);
  assert.equal(result.status, "interrupted");
  assert.equal(result.endReason, "cancelled");
});

test("does not call admission for a final answer without tools", async (t) => {
  let calls = 0;
  const harness = await createAgentHarness({
    responses: [textResponse("done")],
    acceptToolResults: () => {
      calls += 1;
    },
  });
  t.after(harness.cleanup);

  const result = await harness.loop.run(
    runInputOf(harness),
    new AbortController().signal
  );

  assert.equal(result.endReason, "final_response");
  assert.equal(calls, 0);
});
