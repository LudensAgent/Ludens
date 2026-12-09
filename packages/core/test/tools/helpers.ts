import type { ToolCall } from "@ludensagent/core/protocol/message.ts";
import type {
  RegisteredTool,
  ToolContext,
} from "@ludensagent/core/tools/types.ts";

export function testContext(signal?: AbortSignal): ToolContext {
  return {
    sessionId: "ses_test",
    turnId: "turn_test",
    runId: "run_test",
    signal: signal ?? new AbortController().signal,
  };
}

export function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown> = {}
): ToolCall {
  return { id, name, arguments: args };
}

export function testTool(
  overrides: Partial<RegisteredTool> = {}
): RegisteredTool {
  return {
    name: "test__noop",
    description: "Test tool.",
    parameters: {
      type: "object",
      properties: {
        value: { type: "string" },
      },
      additionalProperties: false,
    },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    handler: async (args) => ({
      status: "completed",
      content: `value: ${String(args.value ?? "")}`,
    }),
    ...overrides,
  };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
