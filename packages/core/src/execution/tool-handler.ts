import type {
  ExecutionActor,
  ExecutionRuntime,
  ExecutionSnapshot,
  ExecutionStartResult,
  ExecutionStatus,
  ExecutionValidity,
} from "@ludens/core/execution/types.ts";
import {
  EXECUTION_START_UNKNOWN_CODE,
  isExecutionError,
} from "@ludens/core/execution/errors.ts";
import type { ExecutionError } from "@ludens/core/execution/errors.ts";
import { isNonEmptyString } from "@ludens/core/protocol/guards.ts";
import type {
  ToolCallContext,
  ToolHandler,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

const MAX_SUMMARY_CHARS = 500;

export interface LongRunningToolHandlerOptions {
  /** Only the start handoff is used; the handler never polls or cancels. */
  runtime: Pick<ExecutionRuntime, "start">;

  /**
   * Registered tool name. It is also the execution capability so P1 cold
   * recovery, which derives capability from the tool call, stays consistent.
   */
  toolName: string;

  actor?: ExecutionActor;
  authorizationRef?: string;

  /** Trusted tool declaration, never model-supplied. */
  resourceKeys?: readonly string[];

  validity?: (context: ToolCallContext) => ExecutionValidity | undefined;
}

function boundedSummary(summary: string): string {
  return summary.length <= MAX_SUMMARY_CHARS
    ? summary
    : `${summary.slice(0, MAX_SUMMARY_CHARS)}...`;
}

/** A start whose outcome is not confirmed. The ID is kept, but never upgraded. */
function unconfirmedStart(
  executionId: string,
  content: string
): ToolHandlerResult {
  return {
    status: "failed",
    content,
    externalExecutionId: executionId,
    metadata: {
      executionStatus: "unknown",
      errorCode: EXECUTION_START_UNKNOWN_CODE,
    },
  };
}

function acceptedResult(
  snapshot: ExecutionSnapshot
): ToolHandlerResult {
  const executionId = snapshot.executionId;
  const summary = boundedSummary(snapshot.summary);
  const results: Record<ExecutionStatus, () => ToolHandlerResult> = {
    queued: () => runningResult(executionId, "queued", summary),
    running: () => runningResult(executionId, "running", summary),
    completed: () => ({
      status: "completed",
      content: `Execution ${executionId} completed. ${summary}`,
      externalExecutionId: executionId,
      metadata: { executionStatus: "completed" },
    }),
    failed: () => ({
      status: "failed",
      content: `Execution ${executionId} failed. ${summary}`,
      externalExecutionId: executionId,
      metadata: {
        executionStatus: "failed",
        errorCode: snapshot.error?.code ?? "execution_failed",
      },
    }),
    cancelled: () => ({
      status: "cancelled",
      content: `Execution ${executionId} was cancelled. ${summary}`,
      externalExecutionId: executionId,
      metadata: { executionStatus: "cancelled" },
    }),
    unknown: () =>
      unconfirmedStart(
        executionId,
        `Execution ${executionId} was accepted, but its current state is unknown. ` +
          "Do not assume it is running or finished."
      ),
  };
  return results[snapshot.status]();
}

function runningResult(
  executionId: string,
  status: "queued" | "running",
  summary: string
): ToolHandlerResult {
  return {
    status: "running",
    content: `Execution ${executionId} is ${status}. ${summary}`,
    externalExecutionId: executionId,
    metadata: { executionStatus: status },
  };
}

function failedFromError(error: ExecutionError): ToolHandlerResult {
  const details = error.details;
  const executionId =
    details !== undefined && isNonEmptyString(details.executionId)
      ? details.executionId
      : undefined;
  return {
    status: error.code === "cancelled" ? "cancelled" : "failed",
    content:
      error.code === "cancelled"
        ? "Execution start was cancelled before it was confirmed."
        : boundedSummary(error.message),
    ...(executionId === undefined
      ? {}
      : { externalExecutionId: executionId }),
    metadata: { errorCode: error.code },
  };
}

/**
 * Starts one Adapter execution and reports the observed facts as the Tool
 * Result. The handler does not poll, wait for completion, cancel, or choose
 * another method.
 */
export function createLongRunningToolHandler(
  options: LongRunningToolHandlerOptions
): ToolHandler {
  return async (args, context) => {
    const validity = options.validity?.(context);
    let result: ExecutionStartResult;
    try {
      result = await options.runtime.start(
        {
          sessionId: context.sessionId,
          turnId: context.turnId,
          runId: context.runId,
          toolCallId: context.toolCallId,
          capability: options.toolName,
          arguments: args,
          ...(validity === undefined ? {} : { validity }),
          ...(options.resourceKeys === undefined
            ? {}
            : { resourceKeys: options.resourceKeys }),
        },
        {
          sessionId: context.sessionId,
          actor: options.actor ?? "agent",
          ...(options.authorizationRef === undefined
            ? {}
            : { authorizationRef: options.authorizationRef }),
        },
        context.signal
      );
    } catch (error) {
      if (!isExecutionError(error)) {
        throw error;
      }
      return failedFromError(error);
    }

    if (result.kind === "accepted") {
      return acceptedResult(result.snapshot);
    }
    return unconfirmedStart(
      result.executionId,
      `Execution ${result.executionId} may have started, but its state is unknown. ` +
        `Do not assume the action failed or is running. Reason: ${boundedSummary(result.reason)}`
    );
  };
}
