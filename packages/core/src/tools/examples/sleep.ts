import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";

const MAX_SLEEP_MS = 10_000;

function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function createSleepTool(): RegisteredTool {
  return {
    name: "example__sleep",
    description:
      "Sleep for a bounded duration. Debug-only, used for timeout and cancellation tests.",
    parameters: {
      type: "object",
      properties: {
        ms: {
          type: "integer",
          description: "Sleep duration in milliseconds.",
        },
      },
      required: ["ms"],
      additionalProperties: false,
    },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 100,
    validateArguments: (args) => {
      const ms = args.ms;
      if (
        typeof ms === "number" &&
        (ms < 0 || ms > MAX_SLEEP_MS)
      ) {
        return [
          {
            path: "/ms",
            message: `must be between 0 and ${MAX_SLEEP_MS}`,
          },
        ];
      }
      return [];
    },
    handler: async (args, context) => {
      await sleepAbortable(Number(args.ms), context.signal);
      return { status: "completed", content: `slept ${String(args.ms)}ms` };
    },
  };
}
