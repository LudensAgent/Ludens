import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";

export function createEchoTool(): RegisteredTool {
  return {
    name: "example__echo",
    description: "Echo the provided text. Debug-only, no external side effects.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to echo." },
      },
      required: ["text"],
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
      content: `echo: ${String(args.text)}`,
    }),
  };
}
