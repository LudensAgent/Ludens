import assert from "node:assert/strict";
import test from "node:test";

import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import {
  createSleepTool,
  registerExampleTools,
} from "@ludensagent/core/tools/examples/index.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { testContext, toolCall } from "./helpers.ts";

test("example tools are not registered automatically", () => {
  const registry = createToolRegistry();
  assert.deepEqual(registry.definitions(), []);
  assert.deepEqual(registry.list(), []);
});

test("registerExampleTools registers the debug tools", async () => {
  const registry = createToolRegistry();
  registerExampleTools(registry);
  assert.deepEqual(
    registry.definitions().map((definition) => definition.name),
    ["example__add", "example__echo", "example__sleep"]
  );

  const dispatcher = createToolDispatcher({ registry });
  const results = await dispatcher.dispatch(
    [
      toolCall("call_1", "example__echo", { text: "hi" }),
      toolCall("call_2", "example__add", { a: 1, b: 2 }),
      toolCall("call_3", "example__sleep", { ms: 1 }),
    ],
    testContext()
  );

  assert.deepEqual(
    results.map((result) => [result.status, result.content]),
    [
      ["completed", "echo: hi"],
      ["completed", "3"],
      ["completed", "slept 1ms"],
    ]
  );
});

test("example__sleep rejects out-of-range durations", async () => {
  const registry = createToolRegistry();
  registerExampleTools(registry);
  const dispatcher = createToolDispatcher({ registry });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "example__sleep", { ms: -1 })],
    testContext()
  );

  assert.equal(result.status, "failed");
  assert.deepEqual(result.metadata?.issues, [
    { path: "/ms", message: "must be between 0 and 10000" },
  ]);
});

test("example__sleep aborts before starting when the signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const tool = createSleepTool();
  await assert.rejects(
    tool.handler(
      { ms: 1 },
      { ...testContext(controller.signal), toolCallId: "call_1" }
    ),
    (error: unknown) =>
      error instanceof Error && error.name === "AbortError"
  );
});

test("example__sleep is cancellable", async () => {
  const registry = createToolRegistry();
  registerExampleTools(registry);
  const dispatcher = createToolDispatcher({ registry });
  const controller = new AbortController();
  const pending = dispatcher.dispatch(
    [toolCall("call_1", "example__sleep", { ms: 5_000 })],
    testContext(controller.signal)
  );
  controller.abort();
  const [result] = await pending;

  assert.equal(result.status, "cancelled");
});
