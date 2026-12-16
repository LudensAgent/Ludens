import {
  isSettledUnknownSnapshot,
  type ExecutionActor,
  type ExecutionRuntime,
  type ExecutionSnapshot,
  type ExecutionStartResult,
  type ExecutionStatus,
  type ExecutionValidity,
} from "@ludensagent/core/execution/types.ts";
import {
  EXECUTION_START_UNKNOWN_CODE,
  isExecutionError,
} from "@ludensagent/core/execution/errors.ts";
import type { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import { isNonEmptyString } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";
import type {
  ToolCallContext,
  ToolHandler,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

const MAX_SUMMARY_CHARS = 2_000;
const TERMINAL_POLL_MS = 25;
/** Keep the wait below the default 30 s tool timeout to leave margin. */
const MAX_TERMINAL_WAIT_MS = 20_000;
/**
 * Allow one transient `unknown` poll to settle on the next check, but stop
 * waiting once `unknown` persists across consecutive polls instead of
 * tight-polling until `terminalWaitMs` expires.
 */
const MAX_CONSECUTIVE_UNKNOWN_POLLS = 2;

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
   * Optional early-yield predicate checked during `terminalWaitMs`. When it
   * returns true (for example because a high/critical event arrived after
   * `sinceMs`), the handler stops waiting and returns the running handoff so
   * the Mind can observe the urgent event immediately.
   */
  shouldYieldWait?: (
    sessionId: SessionId,
    sinceMs: number
  ) => Promise<boolean> | boolean;

  /**
   * Registered tool name. It is also the execution capability so P1 cold
   * recovery, which derives capability from the tool call, stays consistent.
   */
  toolName: string;

  actor?: ExecutionActor;
  authorizationRef?: string;

  /** Trusted tool declaration, never model-supplied. */
  resourceKeys?: readonly string[];

  /**
   * Optional companion tool names surfaced as factual follow-up hints so the
   * model knows how to inspect in-flight progress, read full reports, or stage
   * a continuation while an execution is running.
   */
  statusToolName?: string;
  resultToolName?: string;
  queueNextToolName?: string;

  validity?: (context: ToolCallContext) => ExecutionValidity | undefined;

  /** Optional clock for `sinceMs` passed to `shouldYieldWait` (defaults to `Date.now`). */
  clock?: () => number;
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

interface ToolHintNames {
  readonly statusToolName?: string;
  readonly resultToolName?: string;
  readonly queueNextToolName?: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips a redundant leading `"Skill execution <id> <status>."` / `":"` or
 * `"Execution <id> <status>."` prefix when the caller is already prepending
 * the same execution ID and status. Returns `""` when the entire summary was
 * that redundant prefix, and preserves all trailing facts intact.
 */
export function trimRedundantExecutionPrefix(
  executionId: string,
  status: string,
  summary: string
): string {
  const pattern = new RegExp(
    `^(?:Skill\\s+)?execution\\s+${escapeRegExp(executionId)}\\s+(?:is\\s+|was\\s+)?${escapeRegExp(status)}(?:[:.]\\s*|\\s+|$)`,
    "i"
  );
  return summary.replace(pattern, "").trim();
}

export function formatResultReportHint(
  executionId: string,
  resultToolName: string | undefined
): string {
  return resultToolName === undefined
    ? ""
    : ` Read full report with ${resultToolName}({ executionId: "${executionId}" }).`;
}

function resultHint(
  snapshot: ExecutionSnapshot,
  resultToolName: string | undefined
): string {
  if ((snapshot.resultRefs?.length ?? 0) === 0) {
    return "";
  }
  return formatResultReportHint(snapshot.executionId, resultToolName);
}

function formatExecutionSentence(
  prefix: string,
  summary: string,
  suffix: string
): string {
  const detail = summary.trim();
  return detail.length === 0
    ? `${prefix}${suffix}`
    : `${prefix} ${detail}${suffix}`;
}

function acceptedResult(
  snapshot: ExecutionSnapshot,
  hints: ToolHintNames
): ToolHandlerResult {
  const executionId = snapshot.executionId;
  const rawSummary = boundedSummary(snapshot.summary);
  const summary = trimRedundantExecutionPrefix(
    executionId,
    snapshot.status,
    rawSummary
  );
  const fullReportHint = resultHint(snapshot, hints.resultToolName);
  const results: Record<ExecutionStatus, () => ToolHandlerResult> = {
    queued: () =>
      runningResult(
        executionId,
        "queued",
        summary,
        hints.statusToolName,
        hints.queueNextToolName
      ),
    running: () =>
      runningResult(
        executionId,
        "running",
        summary,
        hints.statusToolName,
        hints.queueNextToolName
      ),
    completed: () => ({
      status: "completed",
      content: formatExecutionSentence(
        `Execution ${executionId} completed.`,
        summary,
        fullReportHint
      ),
      externalExecutionId: executionId,
      metadata: { executionStatus: "completed" },
    }),
    failed: () => ({
      status: "failed",
      content: formatExecutionSentence(
        `Execution ${executionId} failed.`,
        summary,
        fullReportHint
      ),
      externalExecutionId: executionId,
      metadata: {
        executionStatus: "failed",
        errorCode: snapshot.error?.code ?? "execution_failed",
      },
    }),
    cancelled: () => ({
      status: "cancelled",
      content: formatExecutionSentence(
        `Execution ${executionId} was cancelled.`,
        summary,
        fullReportHint
      ),
      externalExecutionId: executionId,
      metadata: { executionStatus: "cancelled" },
    }),
    unknown: () => {
      if (isSettledUnknownSnapshot(snapshot)) {
        return {
          status: "failed",
          content: formatExecutionSentence(
            `Execution ${executionId} ended with an unconfirmed outcome.`,
            summary,
            fullReportHint
          ),
          externalExecutionId: executionId,
          metadata: {
            executionStatus: "unknown",
            errorCode: snapshot.error?.code ?? "execution_outcome_unknown",
          },
        };
      }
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
  summary: string,
  statusToolName?: string,
  queueNextToolName?: string
): ToolHandlerResult {
  const statusHint =
    statusToolName === undefined
      ? ""
      : queueNextToolName === undefined
        ? ` Auto-notified on completion (no polling; inspect with ${statusToolName} only if needed).`
        : ` Auto-notified on completion (no polling; stage next step with ${queueNextToolName} or end turn; inspect with ${statusToolName} only if needed).`;
  return {
    status: "running",
    content: formatExecutionSentence(
      `Execution ${executionId} is ${status}.`,
      summary,
      statusHint
    ),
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
  const hints: ToolHintNames = {
    ...(options.statusToolName === undefined
      ? {}
      : { statusToolName: options.statusToolName }),
    ...(options.resultToolName === undefined
      ? {}
      : { resultToolName: options.resultToolName }),
    ...(options.queueNextToolName === undefined
      ? {}
      : { queueNextToolName: options.queueNextToolName }),
  };
  return async (args, context) => {
    const validity = options.validity?.(context);
    let result: ExecutionStartResult;
    const waitStartedAt = (options.clock ?? Date.now)();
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
        const shouldYield = async (): Promise<boolean> => {
          if (options.shouldYieldWait === undefined) return false;
          try {
            return (
              (await options.shouldYieldWait(context.sessionId, waitStartedAt)) ===
              true
            );
          } catch {
            return false;
          }
        };
        const isAborted = (): boolean => context.signal?.aborted === true;
        const deadline = Date.now() + waitMs;
        let consecutiveUnknownPolls = 0;
        while (Date.now() < deadline) {
          if (isAborted() || (await shouldYield())) {
            // The caller only stops waiting; P6/L4 owns the running execution
            // and the Mind immediately receives any urgent event on its next call.
            return acceptedResult(latestSnapshot, hints);
          }
          const pollDelay = Math.min(
            TERMINAL_POLL_MS,
            Math.max(0, deadline - Date.now())
          );
          await new Promise((resolve) => setTimeout(resolve, pollDelay));
          if (isAborted() || (await shouldYield())) {
            return acceptedResult(latestSnapshot, hints);
          }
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
            return acceptedResult(latestSnapshot, hints);
          } finally {
            if (timeoutHandle !== undefined) {
              clearTimeout(timeoutHandle);
            }
          }
          if (snapshot === null) {
            return acceptedResult(latestSnapshot, hints);
          }
          latestSnapshot = snapshot;
          if (
            snapshot.status === "completed" ||
            snapshot.status === "failed" ||
            snapshot.status === "cancelled" ||
            isSettledUnknownSnapshot(snapshot)
          ) {
            return acceptedResult(snapshot, hints);
          }
          if (snapshot.status === "unknown") {
            consecutiveUnknownPolls += 1;
            if (consecutiveUnknownPolls >= MAX_CONSECUTIVE_UNKNOWN_POLLS) {
              return acceptedResult(snapshot, hints);
            }
          } else {
            consecutiveUnknownPolls = 0;
          }
        }
      }
      return acceptedResult(latestSnapshot, hints);
    }
    return unconfirmedStart(
      result.executionId,
      `Execution ${result.executionId} may have started, but its state is unknown. ` +
        `Do not assume the action failed or is running. Reason: ${boundedSummary(result.reason)}`
    );
  };
}
