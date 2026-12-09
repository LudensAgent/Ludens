import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";

export function createAddTool(): RegisteredTool {
  return {
    name: "example__add",
    description: "Add two numbers. Debug-only, no external side effects.",
    parameters: {
      type: "object",
      properties: {
        a: { type: "number" },
        b: { type: "number" },
      },
      required: ["a", "b"],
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
      content: String(Number(args.a) + Number(args.b)),
    }),
  };
}
