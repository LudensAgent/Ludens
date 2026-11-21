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
const TERMINAL_POLL_MS = 25;
/** Keep the wait below the default 30 s tool timeout to leave margin. */
const MAX_TERMINAL_WAIT_MS = 20_000;

function terminalWaitMsOf(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Math.floor(value), MAX_TERMINAL_WAIT_MS);
}

export interface LongRunningToolHandlerOptions {
  /**
   * Start is always required. `getStatus` is only used inside the bounded
   * synchronous window; the handler never cancels or chooses a next action.
   */
  runtime: Pick<ExecutionRuntime, "start"> &
    Partial<Pick<ExecutionRuntime, "getStatus">>;

  /**
   * Bounded wait for a terminal snapshot after acceptance. Within the window a
   * terminal state is returned in this tool result and the P6 notice settles
   * as already reported. `0` keeps the immediate handoff behavior.
   */
  terminalWaitMs?: number;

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
    unknown: () => {
      const detail = summary.trim();
      return unconfirmedStart(
        executionId,
        `Execution ${executionId} was accepted, but its current state is unknown. ` +
          `Do not assume it is running or finished.${
            detail.length > 0 ? ` ${detail}` : ""
          }`
      );
    },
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
 * Result. It waits only inside the configured bounded window, never cancels,
 * never retries, and never chooses another method.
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
      let latestSnapshot = result.snapshot;
      const waitMs = terminalWaitMsOf(options.terminalWaitMs);
      if (
        waitMs > 0 &&
        options.runtime.getStatus !== undefined &&
        (result.snapshot.status === "queued" ||
          result.snapshot.status === "running")
      ) {
        const access = {
          sessionId: context.sessionId,
          actor: options.actor ?? "agent",
        };
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
          if (context.signal?.aborted === true) {
            // The caller only stops waiting; P6/L4 owns the cancellation
            // outcome through the same signal.
            return acceptedResult(latestSnapshot);
          }
          const pollDelay = Math.min(
            TERMINAL_POLL_MS,
            Math.max(0, deadline - Date.now())
          );
          await new Promise((resolve) => setTimeout(resolve, pollDelay));
          let snapshot: ExecutionSnapshot | null;
          let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
          try {
            // The read itself is bounded by the remaining window; a slow
            // status query must not extend the wait past the deadline.
            snapshot = await Promise.race([
              options.runtime.getStatus(
                result.snapshot.executionId,
                access,
                context.signal
              ),
              new Promise<null>((resolve) => {
                timeoutHandle = setTimeout(
                  () => resolve(null),
                  Math.max(0, deadline - Date.now())
                );
              }),
            ]);
          } catch {
            // The execution was accepted; a failed read is not a failed
            // action. Keep the latest observed handoff and let P6 notify later.
            return acceptedResult(latestSnapshot);
          } finally {
            if (timeoutHandle !== undefined) {
              clearTimeout(timeoutHandle);
            }
          }
          if (snapshot === null) {
            return acceptedResult(latestSnapshot);
          }
          latestSnapshot = snapshot;
          // `unknown` is not terminal; keep waiting until the deadline.
          if (
            snapshot.status === "completed" ||
            snapshot.status === "failed" ||
            snapshot.status === "cancelled"
          ) {
            return acceptedResult(snapshot);
          }
        }
      }
      return acceptedResult(latestSnapshot);
    }
    return unconfirmedStart(
      result.executionId,
      `Execution ${result.executionId} may have started, but its state is unknown. ` +
        `Do not assume the action failed or is running. Reason: ${boundedSummary(result.reason)}`
    );
  };
}
