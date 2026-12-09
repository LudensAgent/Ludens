import { isNonEmptyString } from "@ludensagent/core/protocol/guards.ts";
import {
  invalidReasoningInput,
  isReasoningError,
} from "@ludensagent/core/reasoning/errors.ts";
import type { ReasoningModeManager } from "@ludensagent/core/reasoning/mode-manager.ts";
import { MODE_REQUEST_SCOPES } from "@ludensagent/core/reasoning/types.ts";
import type { ModeRequestScope } from "@ludensagent/core/reasoning/types.ts";
import { REASONING_MODES } from "@ludensagent/core/session/types.ts";
import type { ReasoningMode } from "@ludensagent/core/session/types.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";

export interface ReasoningModeRequestToolOptions {
  /** Only the request operation is needed; the tool never switches modes. */
  manager: Pick<ReasoningModeManager, "requestMode">;
  name?: string;
}

export const REASONING_MODE_REQUEST_TOOL_NAME = "reasoning__request_mode";

/**
 * Creates the Mind Runtime control tool that records an Agent's request for a
 * future Run. It never switches the current mode and never creates a Turn or
 * Run; the caller decides whether to register it.
 */
export function createReasoningModeRequestTool(
  options: ReasoningModeRequestToolOptions
): RegisteredTool {
  if (
    options === undefined ||
    options === null ||
    typeof options.manager?.requestMode !== "function"
  ) {
    throw invalidReasoningInput("manager must provide requestMode");
  }
  if (options.name !== undefined && !isNonEmptyString(options.name)) {
    throw invalidReasoningInput("tool name must be a non-empty string");
  }

  return {
    name: options.name ?? REASONING_MODE_REQUEST_TOOL_NAME,
    description:
      "Request that a future reasoning Run use fast or deliberate mode. " +
      "scope=turn (default) applies it to the Run that consumes it and then restores the previous mode; " +
      "scope=session keeps it for later Runs. This records a request only; it does not switch the current Run or create a new Run.",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: [...REASONING_MODES] },
        reason: {
          type: "string",
          description: "Short, auditable reason for the request.",
        },
        scope: { type: "string", enum: [...MODE_REQUEST_SCOPES] },
      },
      required: ["mode", "reason"],
      additionalProperties: false,
    },
    category: "cognition",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 5_000,
    metadata: { origin: "p4", tags: ["reasoning", "control"] },
    async handler(args, context) {
      if (context.signal.aborted) {
        return {
          status: "cancelled",
          content: "Reasoning mode request was cancelled.",
          metadata: { errorCode: "aborted" },
        };
      }

      try {
        const result = await options.manager.requestMode({
          sessionId: context.sessionId,
          mode: args.mode as ReasoningMode,
          reason: args.reason as string,
          source: "agent",
          ...(args.scope === undefined
            ? {}
            : { scope: args.scope as ModeRequestScope }),
          turnId: context.turnId,
          runId: context.runId,
        });
        if (context.signal.aborted) {
          return {
            status: "cancelled",
            content:
              "Cancellation was observed after submission; " +
              `request ${result.requestId} may already be recorded. ` +
              "The current Run is unchanged.",
            metadata: {
              errorCode: "aborted",
              requestId: result.requestId,
            },
          };
        }
        return {
          status: "completed",
          content:
            `Reasoning mode request recorded: ${result.mode} (scope ${
              (args.scope as string | undefined) ?? "turn"
            }). A later Run may consume it; the current Run is unchanged.`,
          metadata: {
            requestId: result.requestId,
            mode: result.mode,
            requestedAt: result.requestedAt,
          },
        };
      } catch (error) {
        if (!isReasoningError(error)) {
          throw error;
        }
        return {
          status: "failed",
          content: error.message,
          metadata: { errorCode: error.code },
        };
      }
    },
  };
}
