import { randomUUID } from "node:crypto";

import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { MessageId } from "@ludensagent/core/protocol/ids.ts";
import {
  isToolResultStatus,
  toolResultToMessage,
  type MindMessage,
  type ToolCall,
  type ToolResult,
} from "@ludensagent/core/protocol/message.ts";
import { isFinishReason } from "@ludensagent/core/protocol/model.ts";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol/model.ts";
import {
  errorMessage,
  isProviderError,
} from "@ludensagent/core/protocol/errors.ts";
import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import { isToolExposureSnapshot } from "@ludensagent/core/tools/registry.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  AgentLoop,
  AgentLoopDependencies,
  AgentRunBudget,
  AgentRunEndReason,
  AgentRunInput,
  AgentRunResult,
} from "@ludensagent/core/agent/types.ts";
import { parseToolCallShape } from "@ludensagent/core/session/tool-call.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type {
  FailureInfo,
  RunId,
  RunStatus,
  SessionId,
  TurnId,
} from "@ludensagent/core/session/types.ts";

interface RunOutcome {
  status: AgentRunResult["status"];
  endReason: AgentRunEndReason;
  finalMessage?: MindMessage;
  failure?: FailureInfo;
  closePendingReason?: string;
}

interface RunIds {
  sessionId: SessionId;
  turnId: TurnId;
  runId: RunId;
}

function invalidInput(message: string): AgentLoopError {
  return new AgentLoopError("invalid_input", message);
}

const LENGTH_RETRY_NOTICE =
  "[Runtime notice] Previous response in this Run hit the output token limit before emitting a complete tool call or final reply. " +
  "Keep internal reasoning brief and emit one concrete tool call or concise response now.";

const DEFAULT_LENGTH_RETRY_MAX_OUTPUT_TOKENS = 16_384;

function escalatedLengthRetryMaxOutputTokens(
  current: number | undefined,
  retryAttempt: number,
  ceiling: number
): number | undefined {
  if (!isPositiveInteger(current) || current >= ceiling) {
    return current;
  }
  const scaled = current * Math.pow(2, retryAttempt);
  const linear = current + 2_048 * retryAttempt;
  return Math.min(ceiling, Math.max(scaled, linear));
}

function withLengthRetryNotice(
  request: ModelRequest,
  clock: () => number,
  retryAttempt: number,
  maxOutputTokensCeiling: number
): ModelRequest {
  // Copy after assembly so the notice never enters the transcript or Epoch Anchor.
  const messages = [...request.messages];
  let noticeIndex = messages.map(({ role }) => role).lastIndexOf("user");
  if (noticeIndex < 0 && messages.at(-1)?.role === "tool") {
    // A new user turn here would drop the reasoning paired with the tool call.
    noticeIndex = messages.length - 1;
  }
  if (noticeIndex >= 0) {
    const message = messages[noticeIndex];
    messages[noticeIndex] = {
      ...message,
      content: `${message.content}\n\n${LENGTH_RETRY_NOTICE}`,
    };
  } else {
    messages.push({
      id: `msg_length_retry_${request.requestId}`,
      role: "user",
      content: LENGTH_RETRY_NOTICE,
      createdAt: clock(),
    });
  }
  const maxOutputTokens = escalatedLengthRetryMaxOutputTokens(
    request.maxOutputTokens,
    retryAttempt,
    maxOutputTokensCeiling
  );
  return {
    ...request,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    messages,
  };
}

/**
 * Validates dispatcher output before any result reaches the Session.
 *
 * The real dispatcher guarantees these facts; this guard keeps a non-conforming
 * dispatcher from persisting an invalid or unpairable Tool Result.
 */
function assertDispatchResults(
  results: ToolResult[],
  calls: ToolCall[]
): void {
  if (results.length !== calls.length) {
    throw new AgentLoopError(
      "tool_protocol_error",
      "dispatcher returned an unexpected number of results"
    );
  }
  for (const [index, result] of results.entries()) {
    const call = calls[index];
    if (!isRecord(result) || result.callId !== call.id) {
      throw new AgentLoopError(
        "tool_protocol_error",
        `dispatcher result ${index} does not match call ${call.id}`
      );
    }
    if (!isToolResultStatus(result.status)) {
      throw new AgentLoopError(
        "tool_protocol_error",
        `dispatcher result ${call.id} has an invalid status`
      );
    }
    if (typeof result.content !== "string") {
      throw new AgentLoopError(
        "tool_protocol_error",
        `dispatcher result ${call.id} must have string content`
      );
    }
    if (
      result.externalExecutionId !== undefined &&
      !isNonEmptyString(result.externalExecutionId)
    ) {
      throw new AgentLoopError(
        "tool_protocol_error",
        `dispatcher result ${call.id} has an invalid externalExecutionId`
      );
    }
    if (
      result.status === "running" &&
      result.externalExecutionId === undefined
    ) {
      throw new AgentLoopError(
        "tool_protocol_error",
        `running result ${call.id} requires externalExecutionId`
      );
    }
    if (
      result.metadata !== undefined &&
      !isPlainObject(result.metadata)
    ) {
      throw new AgentLoopError(
        "tool_protocol_error",
        `dispatcher result ${call.id} metadata must be an object`
      );
    }
  }
}

function validateBudget(budget: unknown): AgentRunBudget {
  if (!isRecord(budget)) {
    throw invalidInput("budget must be an object");
  }
  if (!isPositiveInteger(budget.maxModelCalls)) {
    throw invalidInput("budget.maxModelCalls must be a positive integer");
  }
  if (!isNonNegativeInteger(budget.maxToolCalls)) {
    throw invalidInput("budget.maxToolCalls must be a non-negative integer");
  }
  if (!isPositiveInteger(budget.maxDurationMs)) {
    throw invalidInput("budget.maxDurationMs must be a positive integer");
  }
  if (
    budget.maxOutputTokens !== undefined &&
    !isPositiveInteger(budget.maxOutputTokens)
  ) {
    throw invalidInput("budget.maxOutputTokens must be a positive integer");
  }
  return {
    maxModelCalls: budget.maxModelCalls,
    maxToolCalls: budget.maxToolCalls,
    maxDurationMs: budget.maxDurationMs,
    ...(budget.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: budget.maxOutputTokens }),
  };
}

function validateInput(input: unknown): AgentRunInput {
  if (!isRecord(input)) {
    throw invalidInput("input must be an object");
  }
  const sessionId = input.sessionId;
  if (!isNonEmptyString(sessionId)) {
    throw invalidInput("input.sessionId must be a non-empty string");
  }
  const turnId = input.turnId;
  if (!isNonEmptyString(turnId)) {
    throw invalidInput("input.turnId must be a non-empty string");
  }
  const runId = input.runId;
  if (!isNonEmptyString(runId)) {
    throw invalidInput("input.runId must be a non-empty string");
  }
  const reasoningMode = input.reasoningMode;
  if (!isReasoningMode(reasoningMode)) {
    throw invalidInput("input.reasoningMode must be fast or deliberate");
  }
  const preemptSignal = input.preemptSignal;
  if (preemptSignal !== undefined && !isAbortSignal(preemptSignal)) {
    throw invalidInput("input.preemptSignal must be an AbortSignal");
  }
  return {
    sessionId,
    turnId,
    runId,
    reasoningMode,
    budget: validateBudget(input.budget),
    ...(preemptSignal === undefined ? {} : { preemptSignal }),
  };
}

function failedOutcome(
  endReason: AgentRunEndReason,
  error: unknown
): RunOutcome {
  const code = isProviderError(error)
    ? error.code
    : error instanceof AgentLoopError
      ? error.code
      : endReason;
  return {
    status: "failed",
    endReason,
    failure: { code, message: errorMessage(error) },
  };
}

function toolFailure(error: unknown): RunOutcome {
  if (error instanceof AgentLoopError && error.code === "tool_protocol_error") {
    return failedOutcome("tool_protocol_error", error);
  }
  return failedOutcome("internal_error", error);
}

/**
 * Classifies terminal response states that must not be treated as a normal
 * answer. Returns undefined when the payload may be processed normally.
 */
function finishReasonFailure(response: unknown): RunOutcome | undefined {
  if (!isRecord(response)) {
    return undefined;
  }
  const finishReason = response.finishReason;
  if (!isFinishReason(finishReason)) {
    return {
      status: "failed",
      endReason: "tool_protocol_error",
      failure: {
        code: "invalid_finish_reason",
        message: "model response has an invalid finishReason",
      },
    };
  }

  const toolCalls = response.toolCalls;
  const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;

  switch (finishReason) {
    case "length":
      return hasToolCalls
        ? {
            status: "failed",
            endReason: "tool_protocol_error",
            failure: {
              code: "incomplete_tool_calls",
              message: "model output was truncated while emitting tool calls",
            },
          }
        : {
            status: "failed",
            endReason: "provider_error",
            failure: {
              code: "output_truncated",
              message: "model output was truncated by the token limit",
            },
          };
    case "error":
      return {
        status: "failed",
        endReason: "provider_error",
        failure: {
          code: "provider_error",
          message: "model provider reported an error finish reason",
        },
      };
    case "content_filter":
      return {
        status: "failed",
        endReason: "provider_error",
        failure: {
          code: "content_filtered",
          message: "model output was filtered",
        },
      };
    case "tool_calls":
      if (!hasToolCalls) {
        return {
          status: "failed",
          endReason: "tool_protocol_error",
          failure: {
            code: "missing_tool_calls",
            message: "model finished with tool_calls but returned none",
          },
        };
      }
      return undefined;
    case "stop":
      return undefined;
    case "other": {
      // The provider mapper normalizes missing or unknown wire reasons to
      // "other". Only an explicit raw "other" is treated as a normal payload;
      // missing/unknown reasons fail closed.
      const metadata = response.metadata;
      const rawFinishReason = isRecord(metadata)
        ? metadata.rawFinishReason
        : undefined;
      if (rawFinishReason !== "other") {
        return {
          status: "failed",
          endReason: "tool_protocol_error",
          failure: {
            code: "unknown_finish_reason",
            message: "model response has a missing or unknown finishReason",
          },
        };
      }
      return undefined;
    }
  }
}

function toAssistantMessage(
  response: unknown,
  request: ModelRequest,
  ids: RunIds,
  messageId: MessageId,
  createdAt: number
): MindMessage {
  if (!isRecord(response)) {
    throw new AgentLoopError(
      "tool_protocol_error",
      "model response must be an object"
    );
  }
  const content = response.content;
  if (content !== undefined && typeof content !== "string") {
    throw new AgentLoopError(
      "tool_protocol_error",
      "model response content must be a string"
    );
  }
  const reasoningContent = response.reasoningContent;
  if (
    reasoningContent !== undefined &&
    typeof reasoningContent !== "string"
  ) {
    throw new AgentLoopError(
      "tool_protocol_error",
      "model response reasoningContent must be a string"
    );
  }

  let toolCalls: ToolCall[] | undefined;
  if (response.toolCalls !== undefined) {
    if (!Array.isArray(response.toolCalls)) {
      throw new AgentLoopError(
        "tool_protocol_error",
        "model response toolCalls must be an array"
      );
    }
    if (response.toolCalls.length > 0) {
      const seen = new Set<string>();
      toolCalls = response.toolCalls.map((candidate, index) => {
        const call = parseToolCallShape(
          candidate,
          `response.toolCalls[${index}]`,
          "invalid_message"
        );
        if (seen.has(call.id)) {
          throw new AgentLoopError(
            "tool_protocol_error",
            `duplicate tool call id: ${call.id}`
          );
        }
        seen.add(call.id);
        return call;
      });
    }
  }

  const hasContent = typeof content === "string" && content.length > 0;
  if (!hasContent && toolCalls === undefined) {
    throw new AgentLoopError(
      "tool_protocol_error",
      "assistant response must have content or tool calls"
    );
  }

  return {
    id: messageId,
    role: "assistant",
    createdAt,
    metadata: {
      sessionId: ids.sessionId,
      turnId: ids.turnId,
      runId: ids.runId,
      modelCallId: request.requestId,
      source: "model",
    },
    ...(hasContent ? { content } : {}),
    ...(reasoningContent === undefined ? {} : { reasoningContent }),
    ...(toolCalls === undefined ? {} : { toolCalls }),
  };
}

function toToolMessage(
  result: ToolResult,
  messageId: MessageId,
  createdAt: number,
  ids: RunIds
): MindMessage {
  const message = toolResultToMessage(result, messageId, createdAt);
  // The runtime owns synthetic message markers and context/model references.
  const {
    kind: _kind,
    synthetic: _synthetic,
    contextRefs: _contextRefs,
    modelCallId: _modelCallId,
    ...toolEvidence
  } = result.metadata ?? {};
  return {
    ...message,
    metadata: {
      ...toolEvidence,
      ...message.metadata,
      sessionId: ids.sessionId,
      turnId: ids.turnId,
      runId: ids.runId,
    },
  };
}

function mapRunStatus(outcome: RunOutcome): RunStatus {
  switch (outcome.status) {
    case "completed":
    case "budget_exhausted":
      return "completed";
    case "interrupted":
      return "interrupted";
    case "failed":
      return "failed";
  }
}

export function createAgentLoop(
  deps: AgentLoopDependencies
): AgentLoop {
  const {
    maxLengthRetries = 0,
    lengthRetryMaxOutputTokens = DEFAULT_LENGTH_RETRY_MAX_OUTPUT_TOKENS,
    minCallHeadroomMs,
  } = deps;
  if (!isNonNegativeInteger(maxLengthRetries)) {
    throw invalidInput("maxLengthRetries must be a non-negative integer");
  }
  if (!isPositiveInteger(lengthRetryMaxOutputTokens)) {
    throw invalidInput("lengthRetryMaxOutputTokens must be a positive integer");
  }
  if (minCallHeadroomMs !== undefined && !isNonNegativeInteger(minCallHeadroomMs)) {
    throw invalidInput("minCallHeadroomMs must be a non-negative integer");
  }
  if (
    deps.clock !== undefined &&
    typeof deps.clock !== "function"
  ) {
    throw invalidInput("clock must be a function");
  }
  if (
    deps.generateMessageId !== undefined &&
    typeof deps.generateMessageId !== "function"
  ) {
    throw invalidInput("generateMessageId must be a function");
  }
  const clock = deps.clock ?? (() => Date.now());
  const generateMessageId =
    deps.generateMessageId ?? (() => `msg_${randomUUID()}`);

  return {
    async run(rawInput, signal) {
      const input = validateInput(rawInput);
      if (!isAbortSignal(signal)) {
        throw invalidInput("signal must be an AbortSignal");
      }

      const { sessionId, turnId, runId } = input;
      const ids: RunIds = { sessionId, turnId, runId };
      const budget = input.budget;
      const effectiveHeadroomMs =
        minCallHeadroomMs ??
        (budget.maxDurationMs >= 30_000
          ? Math.min(20_000, Math.floor(budget.maxDurationMs * 0.15))
          : 0);
      const runStartedAt = clock();

      let modelCallCount = 0;
      let lengthRetries = 0;
      let lengthRetryPending = false;
      let stickyMaxOutputTokens: number | undefined;
      let toolCallCount = 0;
      let unresolvedCalls = false;

      const runController = new AbortController();
      let timedOut = false;
      const onCallerAbort = (): void => {
        runController.abort(signal.reason);
      };
      if (signal.aborted) {
        runController.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onCallerAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        runController.abort(
          new AgentLoopError(
            "timeout",
            `run exceeded ${budget.maxDurationMs}ms`
          )
        );
      }, budget.maxDurationMs);

      const runSignal = runController.signal;
      const abortedPromise = new Promise<"aborted">((resolve) => {
        if (runSignal.aborted) {
          resolve("aborted");
          return;
        }
        runSignal.addEventListener(
          "abort",
          () => {
            resolve("aborted");
          },
          { once: true }
        );
      });

      const abortOutcome = (): RunOutcome | undefined => {
        if (signal.aborted) {
          return { status: "interrupted", endReason: "cancelled" };
        }
        if (timedOut) {
          return {
            status: "failed",
            endReason: "timeout",
            failure: {
              code: "timeout",
              message: `run exceeded ${budget.maxDurationMs}ms`,
            },
          };
        }
        return undefined;
      };

      const recordExecutionRefs = async (
        results: ToolResult[],
        calls: ToolCall[],
        createdAt: number,
        toolSnapshot: ToolRegistry
      ): Promise<void> => {
        const callById = new Map(calls.map((call) => [call.id, call]));
        for (const result of results) {
          if (result.status !== "running") {
            continue;
          }
          const call = callById.get(result.callId);
          const externalExecutionId = result.externalExecutionId;
          if (call === undefined || externalExecutionId === undefined) {
            throw new AgentLoopError(
              "tool_protocol_error",
              `running tool result ${result.callId} is missing execution evidence`
            );
          }
          // Ownership is trusted from the request-fixed registry snapshot;
          // the Execution Runtime is the only writer for its executions.
          const owner = toolSnapshot.get(call.name);
          if (owner?.externalExecutionOwner === "p6") {
            continue;
          }
          await deps.sessions.recordExecutionRef({
            externalExecutionId,
            sessionId,
            turnId,
            runId,
            toolCallId: result.callId,
            capability: call.name,
            status: "running",
            startedAt: createdAt,
            updatedAt: createdAt,
          });
        }
      };

      const finish = async (outcome: RunOutcome): Promise<AgentRunResult> => {
        const failure =
          outcome.status === "failed"
            ? outcome.failure ?? {
                code: outcome.endReason,
                message: outcome.endReason,
              }
            : undefined;
        try {
          await deps.sessions.updateRunStatus(
            sessionId,
            runId,
            mapRunStatus(outcome),
            failure
          );
        } catch {
          return {
            runId,
            status: "failed",
            endReason: "internal_error",
            modelCallCount,
            toolCallCount,
            failure: { code: "internal_error", message: "internal_error" },
            ...(outcome.finalMessage === undefined
              ? {}
              : { finalMessage: outcome.finalMessage }),
          };
        }

        if (outcome.closePendingReason !== undefined) {
          try {
            await deps.sessions.closeUnresolvedToolCalls(
              sessionId,
              runId,
              outcome.closePendingReason
            );
          } catch {
            // The run terminal state is already recorded. A repair failure
            // cannot be re-recorded without fabricating another transition;
            // the returned result keeps the original failure evidence.
          }
        }

        return {
          runId,
          status: outcome.status,
          endReason: outcome.endReason,
          modelCallCount,
          toolCallCount,
          ...(failure === undefined ? {} : { failure }),
          ...(outcome.finalMessage === undefined
            ? {}
            : { finalMessage: outcome.finalMessage }),
        };
      };

      let outcome: RunOutcome | undefined;

      try {
        await deps.sessions.updateRunStatus(sessionId, runId, "running");
      } catch (error) {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
        throw new AgentLoopError(
          "invalid_run_state",
          `run ${runId} is not queued`,
          { cause: error }
        );
      }

      try {
        outcome = abortOutcome();
        while (outcome === undefined) {
            const abortedNow = abortOutcome();
            if (abortedNow !== undefined) {
              outcome = abortedNow;
              break;
            }
            if (modelCallCount >= budget.maxModelCalls) {
              outcome = {
                status: "budget_exhausted",
                endReason: "budget_exhausted",
              };
              break;
            }
            if (
              modelCallCount > 0 &&
              toolCallCount > 0 &&
              effectiveHeadroomMs > 0 &&
              budget.maxDurationMs - Math.max(0, clock() - runStartedAt) <=
                effectiveHeadroomMs
            ) {
              outcome = {
                status: "budget_exhausted",
                endReason: "budget_exhausted",
              };
              break;
            }

            const toolSnapshot = deps.tools.snapshot();

            const toolGuidance = isToolExposureSnapshot(toolSnapshot)
              ? toolSnapshot.exposure.guidance
              : undefined;
            const buildResult = await Promise.race([
              deps.requestBuilder
                .build(
                  {
                    sessionId,
                    turnId,
                    runId,
                    reasoningMode: input.reasoningMode,
                    tools: toolSnapshot.definitions(),
                    budget,
                    ...(toolGuidance === undefined
                      ? {}
                      : { toolGuidance }),
                  },
                  runSignal
                )
                .then(
                  (value) => ({ kind: "request" as const, value }),
                  (error) => ({ kind: "error" as const, error })
                ),
              abortedPromise.then(() => ({ kind: "aborted" as const })),
            ]);
            if (buildResult.kind === "aborted") {
              outcome = abortOutcome() ?? {
                status: "interrupted",
                endReason: "cancelled",
              };
              break;
            }
            if (buildResult.kind === "error") {
              const abortedDuringBuild = abortOutcome();
              if (abortedDuringBuild !== undefined) {
                outcome = abortedDuringBuild;
                break;
              }
              outcome = failedOutcome("internal_error", buildResult.error);
              break;
            }
            const abortedBeforeCall = abortOutcome();
            if (abortedBeforeCall !== undefined) {
              outcome = abortedBeforeCall;
              break;
            }
            if (input.preemptSignal?.aborted === true) {
              outcome = {
                status: "interrupted",
                endReason: "interrupted",
              };
              break;
            }

            modelCallCount += 1;
            try {
              await deps.sessions.incrementRunCounters(sessionId, runId, {
                modelCalls: 1,
              });
            } catch (error) {
              outcome = failedOutcome("internal_error", error);
              break;
            }

            const builtRequest = lengthRetryPending
              ? withLengthRetryNotice(
                  buildResult.value,
                  clock,
                  lengthRetries,
                  lengthRetryMaxOutputTokens
                )
              : buildResult.value;
            if (
              lengthRetryPending &&
              isPositiveInteger(builtRequest.maxOutputTokens)
            ) {
              stickyMaxOutputTokens = Math.max(
                stickyMaxOutputTokens ?? 0,
                builtRequest.maxOutputTokens
              );
            }
            // Keep the escalated output limit sticky for the remainder of the
            // Run so subsequent tool-calling steps do not drop back and truncate.
            const request =
              stickyMaxOutputTokens !== undefined &&
              isPositiveInteger(builtRequest.maxOutputTokens) &&
              builtRequest.maxOutputTokens < stickyMaxOutputTokens
                ? { ...builtRequest, maxOutputTokens: stickyMaxOutputTokens }
                : builtRequest;
            lengthRetryPending = false;
            const preemptSignal = input.preemptSignal;
            let modelSignal: AbortSignal = runSignal;
            let detachModelAbort: (() => void) | undefined;
            let preemptedPromise: Promise<"preempted"> | undefined;
            if (preemptSignal !== undefined) {
              const modelController = new AbortController();
              const onRunAbort = (): void => {
                modelController.abort(runSignal.reason);
              };
              let resolvePreempt: (() => void) | undefined;
              preemptedPromise = new Promise<"preempted">((resolve) => {
                resolvePreempt = () => resolve("preempted");
              });
              const onPreempt = (): void => {
                modelController.abort(preemptSignal.reason);
                resolvePreempt?.();
              };
              if (runSignal.aborted) {
                modelController.abort(runSignal.reason);
              } else {
                runSignal.addEventListener("abort", onRunAbort, { once: true });
              }
              if (preemptSignal.aborted) {
                onPreempt();
              } else {
                preemptSignal.addEventListener("abort", onPreempt, {
                  once: true,
                });
              }
              modelSignal = modelController.signal;
              detachModelAbort = () => {
                runSignal.removeEventListener("abort", onRunAbort);
                preemptSignal.removeEventListener("abort", onPreempt);
              };
            }
            let raced:
              | { kind: "response"; value: ModelResponse }
              | { kind: "error"; error: unknown }
              | "aborted"
              | "preempted";
            try {
              const generation = deps.provider
                .generate(request, modelSignal)
                .then(
                  (value) => ({ kind: "response" as const, value }),
                  (error) => ({ kind: "error" as const, error })
                );
              raced = await (preemptedPromise === undefined
                ? Promise.race([generation, abortedPromise])
                : Promise.race([generation, abortedPromise, preemptedPromise]));
            } finally {
              detachModelAbort?.();
            }
            if (raced === "aborted") {
              outcome = abortOutcome() ?? {
                status: "interrupted",
                endReason: "cancelled",
              };
              break;
            }
            if (raced === "preempted") {
              outcome = abortOutcome() ?? {
                status: "interrupted",
                endReason: "interrupted",
              };
              break;
            }
            if (raced.kind === "error") {
              outcome =
                abortOutcome() ??
                (preemptSignal?.aborted === true
                  ? { status: "interrupted", endReason: "interrupted" }
                  : failedOutcome("provider_error", raced.error));
              break;
            }

            const abortedAfterCall = abortOutcome();
            if (abortedAfterCall !== undefined) {
              outcome = abortedAfterCall;
              break;
            }
            if (preemptSignal?.aborted === true) {
              outcome = {
                status: "interrupted",
                endReason: "interrupted",
              };
              break;
            }

            const finishFailure = finishReasonFailure(raced.value);
            if (finishFailure !== undefined) {
              if (
                raced.value.finishReason === "length" &&
                lengthRetries < maxLengthRetries &&
                modelCallCount < budget.maxModelCalls
              ) {
                lengthRetries += 1;
                lengthRetryPending = true;
                continue;
              }
              outcome = finishFailure;
              break;
            }

            let assistant: MindMessage;
            try {
              assistant = toAssistantMessage(
                raced.value,
                request,
                ids,
                generateMessageId(),
                clock()
              );
            } catch (error) {
              outcome = failedOutcome("tool_protocol_error", error);
              break;
            }

            try {
              await deps.sessions.appendMessages(sessionId, [assistant]);
            } catch (error) {
              outcome = failedOutcome("internal_error", error);
              break;
            }

            const calls = assistant.toolCalls ?? [];
            if (calls.length === 0) {
              outcome = {
                status: "completed",
                endReason: "final_response",
                finalMessage: assistant,
              };
              break;
            }

            unresolvedCalls = true;

            const remaining = Math.max(
              0,
              budget.maxToolCalls - toolCallCount
            );
            const toDispatch = calls.slice(0, remaining);
            const deferred = calls.length - toDispatch.length;

            if (toDispatch.length > 0) {
              let results: ToolResult[];
              try {
                results = await deps.dispatcher.dispatch(
                  toDispatch,
                  {
                    sessionId,
                    turnId,
                    runId,
                    signal: runSignal,
                  },
                  toolSnapshot
                );
              } catch (error) {
                outcome = failedOutcome("internal_error", error);
                break;
              }
              try {
                assertDispatchResults(results, toDispatch);
              } catch (error) {
                outcome = toolFailure(error);
                break;
              }

              toolCallCount += results.length;
              const createdAt = clock();
              const toolMessages = results.map((result) =>
                toToolMessage(result, generateMessageId(), createdAt, ids)
              );

              try {
                const appended = await deps.sessions.appendMessages(
                  sessionId,
                  toolMessages
                );
                unresolvedCalls = deferred > 0;
                if (deps.acceptToolResults !== undefined) {
                  const acceptanceInput = {
                    sessionId,
                    turnId,
                    runId,
                    firstSequence: appended.firstSequence,
                    signal: runSignal,
                    calls: [...toDispatch],
                    results: results.map((result) => ({ ...result })),
                    messages: toolMessages.map((message) => ({
                      ...message,
                    })),
                    deferred,
                  };
                  try {
                    await deps.acceptToolResults(acceptanceInput);
                  } catch (error) {
                    try {
                      deps.onToolResultAcceptanceError?.(
                        error,
                        acceptanceInput
                      );
                    } catch {
                      // An observer must not change the Run outcome.
                    }
                  }
                }
                await deps.sessions.incrementRunCounters(sessionId, runId, {
                  toolCalls: results.length,
                });
                await recordExecutionRefs(
                  results,
                  toDispatch,
                  createdAt,
                  toolSnapshot
                );
              } catch (error) {
                outcome = toolFailure(error);
                break;
              }

              const batchCommitted =
                deferred === 0 &&
                !results.some((result) => result.status === "running");
              const committedInput = batchCommitted
                ? {
                    sessionId,
                    turnId,
                    runId,
                    calls: [...toDispatch],
                    results: results.map((result) => ({ ...result })),
                    deferred,
                  }
                : undefined;
              if (committedInput !== undefined) {
                deps.onToolBatchCommitted?.(committedInput);
              }
              const completion =
                committedInput === undefined
                  ? undefined
                  : await deps.afterToolBatchCommitted?.(committedInput);
              if (completion?.endRun === true) {
                // Cancellation or timeout that landed while the batch was
                // being persisted still takes precedence over completion.
                outcome = abortOutcome() ?? {
                  status: "completed",
                  endReason: "task_report",
                };
                break;
              }

              if (
                results.some((result) => result.status === "running")
              ) {
                const abortedAfterTools = abortOutcome();
                const closePendingReason =
                  deferred > 0
                    ? "tool call budget exhausted; the call was not executed"
                    : undefined;
                outcome =
                  abortedAfterTools === undefined
                    ? {
                        status: "completed",
                        endReason: "external_handoff",
                        ...(closePendingReason === undefined
                          ? {}
                          : { closePendingReason }),
                      }
                    : {
                        ...abortedAfterTools,
                        ...(closePendingReason === undefined
                          ? {}
                          : { closePendingReason }),
                      };
                break;
              }
            }

            if (deferred > 0) {
              const abortedAfterTools = abortOutcome();
              outcome =
                abortedAfterTools === undefined
                  ? {
                      status: "budget_exhausted",
                      endReason: "budget_exhausted",
                      closePendingReason:
                        "tool call budget exhausted; the call was not executed",
                    }
                  : {
                      ...abortedAfterTools,
                      closePendingReason:
                        "tool call budget exhausted; the call was not executed",
                    };
              break;
            }
        }
      } catch (error) {
        outcome = failedOutcome("internal_error", error);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onCallerAbort);
      }

      if (outcome === undefined) {
        outcome = failedOutcome(
          "internal_error",
          new AgentLoopError("invalid_run_state", "run ended without an outcome")
        );
      }

      if (
        unresolvedCalls &&
        outcome.closePendingReason === undefined
      ) {
        outcome = {
          ...outcome,
          closePendingReason:
            "run ended before all tool results were persisted",
        };
      }

      return finish(outcome);
    },
  };
}
