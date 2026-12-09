import assert from "node:assert/strict";
import test from "node:test";

import type { ToolCall, ToolResult } from "@ludensagent/core/protocol/message.ts";
import { ToolError, isToolError } from "@ludensagent/core/tools/errors.ts";
import type { ToolErrorCode } from "@ludensagent/core/tools/errors.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type {
  ToolAccessDecision,
  ToolDispatcher,
} from "@ludensagent/core/tools/dispatcher.ts";
import {
  createAddTool,
  createEchoTool,
  createSleepTool,
} from "@ludensagent/core/tools/examples/index.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";
import { delay, testContext, testTool, toolCall } from "./helpers.ts";

function registryWith(...tools: RegisteredTool[]): ToolRegistry {
  const registry = createToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  return registry;
}

function errorCodeOf(result: ToolResult): unknown {
  return result.metadata?.errorCode;
}

function expectToolError(
  fn: () => unknown,
  code: ToolErrorCode,
  label?: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(error instanceof ToolError, label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

test("dispatcher executes tools and preserves call/result order", async () => {
  const registry = registryWith(
    createEchoTool(),
    createAddTool(),
    testTool({ name: "test__fail", handler: async () => {
      throw new Error("boom");
    } }),
    testTool({
      name: "test__non_error",
      handler: async () => {
        throw { code: 42 };
      },
    }),
    testTool({
      name: "test__non_error_secret",
      handler: async () => {
        throw { message: "secret-key" };
      },
    })
  );
  const dispatcher = createToolDispatcher({ registry });

  const calls: ToolCall[] = [
    toolCall("call_1", "example__echo", { text: "hello" }),
    toolCall("call_2", "test__unknown"),
    toolCall("call_3", "example__add", { a: 2, b: 3 }),
    toolCall("call_4", "test__fail"),
    toolCall("call_5", "test__non_error"),
    toolCall("call_6", "test__non_error_secret"),
  ];
  const results = await dispatcher.dispatch(calls, testContext());

  assert.deepEqual(
    results.map((result) => result.callId),
    ["call_1", "call_2", "call_3", "call_4", "call_5", "call_6"]
  );
  assert.equal(results[0].status, "completed");
  assert.equal(results[0].content, "echo: hello");
  assert.equal(results[0].metadata?.toolName, "example__echo");
  assert.equal(results[0].metadata?.toolVersion, "1.0.0");
  assert.ok(
    typeof results[0].metadata?.durationMs === "number" &&
      results[0].metadata.durationMs >= 0
  );

  assert.equal(results[1].status, "failed");
  assert.equal(errorCodeOf(results[1]), "unknown_tool");
  assert.doesNotMatch(results[1].content, /skill__execute/);

  assert.equal(results[2].content, "5");

  assert.equal(results[3].status, "failed");
  assert.equal(errorCodeOf(results[3]), "handler_error");
  assert.match(results[3].content, /boom/);
  assert.doesNotMatch(results[3].content, /at /);

  assert.equal(results[4].status, "failed");
  assert.equal(results[4].content, "Tool execution failed: unknown error");

  assert.equal(results[5].status, "failed");
  assert.equal(results[5].content, "Tool execution failed: unknown error");
  assert.doesNotMatch(results[5].content, /secret-key/);
});

test("dispatcher executes against a supplied tool snapshot", async () => {
  const live = registryWith(
    testTool({
      name: "test__version",
      version: "2.0.0",
      handler: async () => ({ status: "completed", content: "v2" }),
    })
  );
  const snapshot = createToolRegistry();
  snapshot.register(
    testTool({
      name: "test__version",
      version: "1.0.0",
      handler: async () => ({ status: "completed", content: "v1" }),
    })
  );

  const dispatcher = createToolDispatcher({ registry: live });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__version")],
    testContext(),
    snapshot
  );

  assert.equal(result.status, "completed");
  assert.equal(result.content, "v1");
  assert.equal(result.metadata?.toolVersion, "1.0.0");
});

test("dispatcher returns an empty result array for no calls", async () => {
  const dispatcher = createToolDispatcher({ registry: registryWith() });
  assert.deepEqual(await dispatcher.dispatch([], testContext()), []);
});

test("dispatcher reports invalid argument shapes before execution", async () => {
  const registry = registryWith(
    createEchoTool(),
    testTool({
      name: "test__integer",
      parameters: {
        type: "object",
        properties: { count: { type: "integer" } },
        required: ["count"],
        additionalProperties: false,
      },
    })
  );
  const observed: string[] = [];
  const dispatcher = createToolDispatcher({
    registry,
    onInvalidArguments(_call, context) {
      observed.push(context.toolCallId);
      throw new Error("observer unavailable");
    },
  });

  const calls: ToolCall[] = [
    {
      id: "call_json",
      name: "example__echo",
      arguments: {},
      rawArguments: "{bad json",
      argumentsError: "Unexpected token",
    },
    toolCall("call_required", "example__echo", {}),
    toolCall("call_type", "test__integer", { count: 1.5 }),
    toolCall("call_extra", "example__echo", { text: "ok", extra: 1 }),
  ];
  const results = await dispatcher.dispatch(calls, testContext());
  assert.deepEqual(observed, ["call_json", "call_required", "call_type", "call_extra"]);

  for (const result of results) {
    assert.equal(result.status, "failed");
    assert.equal(errorCodeOf(result), "invalid_arguments");
  }
  assert.match(results[0].content, /Unexpected token/);
  assert.deepEqual(results[1].metadata?.issues, [
    { path: "/text", message: "is required" },
  ]);
  assert.deepEqual(results[2].metadata?.issues, [
    { path: "/count", message: "expected integer" },
  ]);
  assert.deepEqual(results[3].metadata?.issues, [
    { path: "/extra", message: "is not an allowed property" },
  ]);
});

test("dispatcher runs custom validators after schema validation", async () => {
  let validatorCalls = 0;
  let handlerCalls = 0;
  const registry = registryWith(
    testTool({
      name: "test__custom",
      parameters: { type: "object", properties: { value: { type: "string" } } },
      validateArguments: (args) => {
        validatorCalls += 1;
        return args.value === "bad"
          ? [{ path: "/value", message: "must not be bad" }]
          : [];
      },
      handler: async () => {
        handlerCalls += 1;
        return { status: "completed", content: "ran" };
      },
    })
  );
  const dispatcher = createToolDispatcher({ registry });
  const results = await dispatcher.dispatch(
    [
      toolCall("call_1", "test__custom", { value: "bad" }),
      toolCall("call_2", "test__custom", { value: "ok" }),
    ],
    testContext()
  );

  assert.equal(results[0].status, "failed");
  assert.deepEqual(results[0].metadata?.issues, [
    { path: "/value", message: "must not be bad" },
  ]);
  assert.equal(results[1].status, "completed");
  assert.equal(validatorCalls, 2);
  assert.equal(handlerCalls, 1);
});

test("dispatcher fails closed on a throwing custom validator", async () => {
  let handlerCalls = 0;
  const registry = registryWith(
    testTool({
      name: "test__throwing_validator",
      validateArguments: () => {
        throw new Error("secret detail");
      },
      handler: async () => {
        handlerCalls += 1;
        return { status: "completed", content: "ran" };
      },
    })
  );
  const dispatcher = createToolDispatcher({ registry });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__throwing_validator")],
    testContext()
  );

  assert.equal(result.status, "failed");
  assert.equal(errorCodeOf(result), "invalid_arguments");
  assert.doesNotMatch(result.content, /secret detail/);
  assert.equal(handlerCalls, 0);
});

test("dispatcher rejects unavailable tools", async () => {
  const registry = registryWith(
    testTool({ name: "test__unavailable", availability: "unavailable" }),
    testTool({ name: "test__unknown_availability", availability: "unknown" })
  );
  const dispatcher = createToolDispatcher({ registry });
  const results = await dispatcher.dispatch(
    [
      toolCall("call_1", "test__unavailable"),
      toolCall("call_2", "test__unknown_availability"),
    ],
    testContext()
  );

  for (const result of results) {
    assert.equal(result.status, "failed");
    assert.equal(errorCodeOf(result), "unavailable");
  }
});

test("dispatcher enforces access policy requirements", async () => {
  const allowedCalls: string[] = [];
  const registry = registryWith(
    testTool({ name: "test__external", sideEffect: "external" }),
    testTool({ name: "test__privileged", permissions: ["world:write"] }),
    createEchoTool(),
    testTool({ name: "test__denied" }),
    testTool({ name: "test__unavailable_by_policy", sideEffect: "external" }),
    testTool({ name: "test__throwing_policy" }),
    testTool({ name: "test__invalid_decision" }),
    testTool({ name: "test__allowed_external", sideEffect: "external" }),
  );

  const withoutPolicy = createToolDispatcher({ registry });
  const noPolicyResults = await withoutPolicy.dispatch(
    [
      toolCall("call_1", "test__external"),
      toolCall("call_2", "test__privileged"),
      toolCall("call_3", "example__echo", { text: "ok" }),
    ],
    testContext()
  );
  assert.equal(errorCodeOf(noPolicyResults[0]), "permission_denied");
  assert.equal(errorCodeOf(noPolicyResults[1]), "permission_denied");
  assert.equal(noPolicyResults[2].status, "completed");

  const policyDispatcher = createToolDispatcher({
    registry,
    accessPolicy: {
      async check(request) {
        allowedCalls.push(request.tool.name);
        if (request.tool.name === "test__denied") {
          return {
            allowed: false,
            code: "permission_denied",
            reason: "not permitted",
          };
        }
        if (request.tool.name === "test__unavailable_by_policy") {
          return {
            allowed: false,
            code: "unavailable",
            reason: "world is not ready",
          };
        }
        if (request.tool.name === "test__throwing_policy") {
          throw new Error("policy failure");
        }
        if (request.tool.name === "test__invalid_decision") {
          return null as unknown as ToolAccessDecision;
        }
        return { allowed: true };
      },
    },
  });

  const results = await policyDispatcher.dispatch(
    [
      toolCall("call_1", "example__echo", { text: "policy applies" }),
      toolCall("call_2", "test__denied"),
      toolCall("call_3", "test__unavailable_by_policy"),
      toolCall("call_4", "test__throwing_policy"),
      toolCall("call_5", "test__invalid_decision"),
      toolCall("call_6", "test__allowed_external"),
    ],
    testContext()
  );

  assert.equal(results[0].status, "completed");
  assert.equal(errorCodeOf(results[1]), "permission_denied");
  assert.equal(errorCodeOf(results[2]), "unavailable");
  assert.equal(errorCodeOf(results[3]), "permission_denied");
  assert.equal(errorCodeOf(results[4]), "permission_denied");
  assert.equal(results[5].status, "completed");
  assert.deepEqual(allowedCalls, [
    "example__echo",
    "test__denied",
    "test__unavailable_by_policy",
    "test__throwing_policy",
    "test__invalid_decision",
    "test__allowed_external",
  ]);
});

test("dispatcher enforces timeouts without waiting for the handler", async () => {
  const registry = registryWith(
    testTool({
      name: "test__slow",
      timeoutMs: 20,
      handler: async (_args, context) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          context.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
        return { status: "completed", content: "done" };
      },
    })
  );
  const dispatcher = createToolDispatcher({ registry });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__slow")],
    testContext()
  );

  assert.equal(result.status, "failed");
  assert.equal(errorCodeOf(result), "timeout");
  assert.match(result.content, /timed out after 20ms/);
});

test("dispatcher applies the default timeout when a tool declares none", async () => {
  const registry = registryWith(
    testTool({
      name: "test__default_timeout",
      handler: async (_args, context) => {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 5_000);
          context.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
        return { status: "completed", content: "done" };
      },
    })
  );
  const dispatcher = createToolDispatcher({
    registry,
    defaultTimeoutMs: 20,
  });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__default_timeout")],
    testContext()
  );

  assert.equal(result.status, "failed");
  assert.equal(errorCodeOf(result), "timeout");
  assert.match(result.content, /timed out after 20ms/);
});

test("dispatcher caps custom validator issues", async () => {
  const dispatcher = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "test__many_issues",
        validateArguments: () =>
          Array.from({ length: 12 }, (_, index) => ({
            path: `/p${index}`,
            message: "bad",
          })),
      })
    ),
  });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__many_issues")],
    testContext()
  );

  const issues = result.metadata?.issues as Array<{
    path: string;
    message: string;
  }>;
  assert.equal(issues.length, 10);
  assert.deepEqual(issues[9], {
    path: "",
    message: "additional issues omitted",
  });
});

test("dispatcher does not mutate call arguments", async () => {
  const args: Record<string, unknown> = Object.freeze({ text: "frozen" });
  const dispatcher = createToolDispatcher({
    registry: registryWith(createEchoTool()),
  });
  const [result] = await dispatcher.dispatch(
    [{ id: "call_1", name: "example__echo", arguments: args }],
    testContext()
  );

  assert.equal(result.status, "completed");
  assert.deepEqual(args, { text: "frozen" });
});

test("dispatcher maps caller cancellation to cancelled", async () => {
  const controller = new AbortController();
  const dispatcher = createToolDispatcher({
    registry: registryWith(createSleepTool()),
  });
  const pending = dispatcher.dispatch(
    [toolCall("call_1", "example__sleep", { ms: 5_000 })],
    testContext(controller.signal)
  );
  await delay(10);
  controller.abort();
  const [result] = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(errorCodeOf(result), "aborted");
  assert.equal(result.content, "Tool call was cancelled");
});

test("dispatcher does not invoke handlers after cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  let handlerCalls = 0;
  const dispatcher = createToolDispatcher({
    registry: registryWith(
      testTool({
        handler: async () => {
          handlerCalls += 1;
          return { status: "completed", content: "ran" };
        },
      })
    ),
  });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__noop")],
    testContext(controller.signal)
  );

  assert.equal(result.status, "cancelled");
  assert.equal(handlerCalls, 0);
});

test("dispatcher classifies handler AbortError outcomes", async () => {
  const registry = registryWith(
    testTool({
      name: "test__abort_without_signal",
      handler: async () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    }),
    testTool({
      name: "test__returns_cancelled",
      handler: async () => ({ status: "cancelled", content: "stopped" }),
    }),
    testTool({
      name: "test__returns_failed",
      handler: async () => ({ status: "failed", content: "no" }),
    }),
  );
  const dispatcher = createToolDispatcher({ registry });
  const results = await dispatcher.dispatch(
    [
      toolCall("call_1", "test__abort_without_signal"),
      toolCall("call_2", "test__returns_cancelled"),
      toolCall("call_3", "test__returns_failed"),
    ],
    testContext()
  );

  assert.equal(results[0].status, "failed");
  assert.equal(errorCodeOf(results[0]), "handler_error");
  assert.equal(results[1].status, "cancelled");
  assert.equal(errorCodeOf(results[1]), "aborted");
  assert.equal(results[2].status, "failed");
  assert.equal(errorCodeOf(results[2]), "handler_error");
});

test("dispatcher normalizes handler results and rejects invalid shapes", async () => {
  const invalidResults: Array<{
    name: string;
    executionMode?: RegisteredTool["executionMode"];
    result: unknown;
  }> = [
    { name: "null result", result: null },
    { name: "missing status", result: { content: "x" } },
    { name: "invalid status", result: { status: "done", content: "x" } },
    { name: "non-string content", result: { status: "completed", content: 1 } },
    {
      name: "running without execution id",
      result: { status: "running", content: "accepted" },
    },
    {
      name: "non-string execution id",
      result: {
        status: "running",
        content: "accepted",
        externalExecutionId: 1,
      },
    },
    {
      name: "non-object metadata",
      result: { status: "completed", content: "x", metadata: [] },
    },
    {
      name: "handler-supplied callId",
      result: { status: "completed", content: "x", callId: "fake" },
    },
    {
      name: "long_running tool reporting completed without execution id",
      executionMode: "long_running",
      result: { status: "completed", content: "done" },
    },
  ];

  for (const testCase of invalidResults) {
    const dispatcher = createToolDispatcher({
      registry: registryWith(
        testTool({
          name: "test__invalid_result",
          ...(testCase.executionMode === undefined
            ? {}
            : { executionMode: testCase.executionMode }),
          handler: async () =>
            testCase.result as unknown as ToolHandlerResult,
        })
      ),
    });
    const [result] = await dispatcher.dispatch(
      [toolCall("call_1", "test__invalid_result")],
      testContext()
    );
    assert.equal(result.status, "failed", testCase.name);
    assert.equal(errorCodeOf(result), "invalid_result", testCase.name);
  }

  const dispatcher = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "test__running",
        executionMode: "long_running",
        handler: async () => ({
          status: "running",
          content: "accepted",
          externalExecutionId: "exec_1",
          metadata: { accepted: true },
        }),
      })
    ),
  });
  const [result] = await dispatcher.dispatch(
    [toolCall("call_1", "test__running")],
    testContext()
  );
  assert.equal(result.status, "running");
  assert.equal(result.externalExecutionId, "exec_1");
  assert.equal(result.metadata?.accepted, true);
  assert.equal(result.metadata?.toolName, "test__running");

  const completedDispatcher = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "test__completed_with_id",
        executionMode: "long_running",
        handler: async () => ({
          status: "completed",
          content: "done",
          externalExecutionId: "exec_done",
        }),
      })
    ),
  });
  const [completed] = await completedDispatcher.dispatch(
    [toolCall("call_1", "test__completed_with_id")],
    testContext()
  );
  assert.equal(completed.status, "completed");
  assert.equal(completed.externalExecutionId, "exec_done");
});

test("dispatcher validates invocation structure and configuration", async () => {
  const dispatcher = createToolDispatcher({ registry: registryWith() });
  assert.equal(isToolError(new ToolError("unknown_tool", "x")), true);
  assert.equal(isToolError(new Error("x")), false);

  const badCalls: unknown[] = [
    "not an array",
    [null],
    [{ id: "", name: "x", arguments: {} }],
    [{ id: "call_1", name: "", arguments: {} }],
    [{ id: "call_1", name: "x", arguments: [] }],
    [{ id: "call_1", name: "x", arguments: {}, rawArguments: 1 }],
    [{ id: "call_1", name: "x", arguments: {}, argumentsError: 1 }],
    [
      toolCall("call_1", "example__echo"),
      toolCall("call_1", "example__echo"),
    ],
  ];
  for (const calls of badCalls) {
    await assert.rejects(
      dispatcher.dispatch(calls as ToolCall[], testContext()),
      (error: unknown) =>
        error instanceof ToolError && error.code === "invalid_invocation"
    );
  }

  const badContexts: unknown[] = [
    null,
    { sessionId: "", turnId: "t", runId: "r", signal: new AbortController().signal },
    {
      sessionId: "s",
      turnId: "t",
      runId: "r",
      signal: { aborted: false },
    },
  ];
  for (const context of badContexts) {
    await assert.rejects(
      dispatcher.dispatch(
        [],
        context as unknown as ReturnType<typeof testContext>
      ),
      (error: unknown) =>
        error instanceof ToolError && error.code === "invalid_invocation"
    );
  }

  await assert.rejects(
    dispatcher.dispatch(
      [],
      testContext(),
      {} as Parameters<typeof dispatcher.dispatch>[2]
    ),
    (error: unknown) =>
      error instanceof ToolError && error.code === "invalid_invocation"
  );

  expectToolError(
    () => createToolDispatcher({ registry: registryWith(), defaultTimeoutMs: 0 }),
    "invalid_invocation",
    "zero default timeout"
  );
  expectToolError(
    () =>
      createToolDispatcher({
        registry: registryWith(),
        accessPolicy: {} as unknown as { check: () => Promise<ToolAccessDecision> },
      }),
    "invalid_invocation",
    "invalid policy"
  );
});

test("dispatcher does not retry, reorder, or select replacement tools", async () => {
  let calls = 0;
  const dispatcher: ToolDispatcher = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "test__first",
        handler: async () => {
          calls += 1;
          return { status: "failed", content: "not retried" };
        },
      }),
      testTool({
        name: "test__second",
        handler: async () => {
          calls += 1;
          return { status: "completed", content: "second" };
        },
      })
    ),
  });

  const results = await dispatcher.dispatch(
    [
      toolCall("call_1", "test__first"),
      toolCall("call_2", "test__second"),
    ],
    testContext()
  );

  assert.equal(calls, 2);
  assert.deepEqual(
    results.map((result) => result.callId),
    ["call_1", "call_2"]
  );
  assert.match(results[0].content, /not retried/);
  assert.equal(results[1].content, "second");
});

test("unknown_tool points to skill__execute only when skill__execute is registered", async () => {
  const withoutList = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "skill__execute",
        handler: async () => ({ status: "completed", content: "ok" }),
      }),
    ),
  });
  const [resultWithoutList] = await withoutList.dispatch(
    [toolCall("call_look", "look")],
    testContext(),
  );
  assert.equal(resultWithoutList.status, "failed");
  assert.equal(errorCodeOf(resultWithoutList), "unknown_tool");
  assert.match(resultWithoutList.content, /Unknown tool: look/);
  assert.match(resultWithoutList.content, /skill__execute/);
  assert.doesNotMatch(resultWithoutList.content, /capability__list/);

  const withList = createToolDispatcher({
    registry: registryWith(
      testTool({
        name: "skill__execute",
        handler: async () => ({ status: "completed", content: "ok" }),
      }),
      testTool({
        name: "capability__list",
        handler: async () => ({ status: "completed", content: "ok" }),
      }),
    ),
  });
  const [resultWithList] = await withList.dispatch(
    [toolCall("call_look_2", "look")],
    testContext(),
  );
  assert.equal(resultWithList.status, "failed");
  assert.equal(errorCodeOf(resultWithList), "unknown_tool");
  assert.match(resultWithList.content, /skill__execute/);
  assert.match(resultWithList.content, /capability__list/);
});
