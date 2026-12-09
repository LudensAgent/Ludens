import {
  isAbortSignal,
  isNonEmptyString,
  isPlainObject,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import {
  isToolResultStatus,
  type ToolCall,
  type ToolResult,
} from "@ludensagent/core/protocol/message.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { readToolCallShape } from "@ludensagent/core/protocol/validation.ts";
import { ToolError } from "@ludensagent/core/tools/errors.ts";
import type { ToolErrorCode } from "@ludensagent/core/tools/errors.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type {
  RegisteredTool,
  ToolArgumentIssue,
  ToolCallContext,
  ToolContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";
import {
  limitToolArgumentIssues,
  validateToolArguments,
} from "@ludensagent/core/tools/validation.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface ToolAccessRequest {
  tool: RegisteredTool;
  context: ToolCallContext;
}

export type ToolAccessDecision =
  | { allowed: true }
  | {
      allowed: false;
      code: "permission_denied" | "unavailable";
      reason: string;
    };

/**
 * Runtime access-policy port. A policy only allows or denies; it must not
 * change the tool, arguments, goal, or select a replacement.
 *
 * Without a policy, tools with side effects or declared permissions fail
 * closed. A policy that throws or returns an invalid decision also denies.
 */
export interface ToolAccessPolicy {
  check(request: ToolAccessRequest): Promise<ToolAccessDecision>;
}

export interface ToolDispatcherDeps {
  registry: ToolRegistry;
  accessPolicy?: ToolAccessPolicy;
  /** Observes a rejected argument payload before a handler is invoked. */
  onInvalidArguments?: (
    call: Readonly<ToolCall>,
    context: ToolCallContext,
    message: string
  ) => void;
  /** Used when a tool does not declare timeoutMs. Must be a positive integer. */
  defaultTimeoutMs?: number;
}

/**
 * Executes already-selected tool calls sequentially.
 *
 * Contract:
 * - Input order is execution order; output order matches input order.
 * - One failed call does not block later calls.
 * - No automatic concurrency, retry, rerouting, or replacement selection.
 * - Each call gets its own timeout and is linked to the caller's AbortSignal.
 * - Every call produces a ToolResult; only structurally invalid input throws.
 * - The dispatcher never writes sessions, calls models, or changes arguments.
 * - An optional tool registry snapshot pins the definitions used for this
 *   dispatch; omitted means the dispatcher-bound registry is used.
 */
export interface ToolDispatcher {
  dispatch(
    calls: ToolCall[],
    context: ToolContext,
    tools?: ToolRegistry
  ): Promise<ToolResult[]>;
}

function invalidInvocation(message: string): ToolError {
  return new ToolError("invalid_invocation", message);
}

function assertInvocation(
  calls: unknown,
  context: unknown,
  tools: unknown
): void {
  if (!Array.isArray(calls)) {
    throw invalidInvocation("calls must be an array");
  }
  const seenIds = new Set<string>();
  for (const [index, call] of calls.entries()) {
    const parsed = readToolCallShape(call, `calls[${index}]`);
    if (!parsed.valid) {
      throw invalidInvocation(parsed.issue);
    }
    if (seenIds.has(parsed.value.id)) {
      throw invalidInvocation(`duplicate tool call id: ${parsed.value.id}`);
    }
    seenIds.add(parsed.value.id);
  }
  if (!isRecord(context)) {
    throw invalidInvocation("context must be an object");
  }
  for (const field of ["sessionId", "turnId", "runId"] as const) {
    if (!isNonEmptyString(context[field])) {
      throw invalidInvocation(`context.${field} must be a non-empty string`);
    }
  }
  if (!isAbortSignal(context.signal)) {
    throw invalidInvocation("context.signal must be an AbortSignal");
  }
  if (
    tools !== undefined &&
    (!isRecord(tools) || typeof tools.get !== "function")
  ) {
    throw invalidInvocation("tools must be a ToolRegistry snapshot");
  }
}

function toolMetadata(tool: RegisteredTool): Record<string, unknown> {
  return { toolName: tool.name, toolVersion: tool.version };
}

function failedResult(
  callId: string,
  code: ToolErrorCode,
  content: string,
  tool: RegisteredTool | undefined,
  extra?: Record<string, unknown>
): ToolResult {
  return {
    callId,
    status: "failed",
    content,
    metadata: {
      ...(tool === undefined ? {} : toolMetadata(tool)),
      ...(extra ?? {}),
      errorCode: code,
    },
  };
}

function cancelledResult(
  callId: string,
  tool: RegisteredTool | undefined
): ToolResult {
  return {
    callId,
    status: "cancelled",
    content: "Tool call was cancelled",
    metadata: {
      ...(tool === undefined ? {} : toolMetadata(tool)),
      errorCode: "aborted",
    },
  };
}

function formatIssues(issues: ToolArgumentIssue[]): string {
  return issues
    .map((issue) =>
      issue.path === "" ? issue.message : `${issue.path}: ${issue.message}`
    )
    .join("; ");
}

function isAbortError(error: unknown): boolean {
  return isRecord(error) && error.name === "AbortError";
}

function normalizeHandlerResult(
  raw: unknown,
  call: ToolCall,
  tool: RegisteredTool,
  durationMs: number
): ToolResult {
  const invalid = (reason: string): ToolResult =>
    failedResult(
      call.id,
      "invalid_result",
      `Tool ${tool.name} returned an invalid result: ${reason}`,
      tool
    );

  if (!isRecord(raw)) {
    return invalid("result must be an object");
  }
  if (raw.callId !== undefined) {
    return invalid("result must not include callId; the dispatcher assigns it");
  }
  const status = raw.status;
  if (!isToolResultStatus(status)) {
    return invalid("status is invalid");
  }
  if (typeof raw.content !== "string") {
    return invalid("content must be a string");
  }
  if (
    raw.externalExecutionId !== undefined &&
    !isNonEmptyString(raw.externalExecutionId)
  ) {
    return invalid("externalExecutionId must be a non-empty string");
  }
  if (status === "running" && raw.externalExecutionId === undefined) {
    return invalid("running results require externalExecutionId");
  }
  if (
    tool.executionMode === "long_running" &&
    status === "completed" &&
    raw.externalExecutionId === undefined
  ) {
    return invalid(
      "long_running tools may return completed only with the externalExecutionId of the accepted execution"
    );
  }
  if (raw.metadata !== undefined && !isPlainObject(raw.metadata)) {
    return invalid("metadata must be an object");
  }

  const handlerMetadata = isPlainObject(raw.metadata) ? raw.metadata : {};
  const metadata: Record<string, unknown> = {
    ...handlerMetadata,
    ...toolMetadata(tool),
    durationMs,
  };
  if (
    (status === "failed" || status === "cancelled") &&
    metadata.errorCode === undefined
  ) {
    metadata.errorCode = status === "failed" ? "handler_error" : "aborted";
  }

  return {
    callId: call.id,
    status,
    content: raw.content,
    ...(raw.externalExecutionId === undefined
      ? {}
      : { externalExecutionId: raw.externalExecutionId }),
    metadata,
  };
}

export function createToolDispatcher(
  deps: ToolDispatcherDeps
): ToolDispatcher {
  const { registry, accessPolicy } = deps;
  const defaultTimeoutMs = deps.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!isPositiveInteger(defaultTimeoutMs)) {
    throw invalidInvocation("defaultTimeoutMs must be a positive integer");
  }
  if (
    accessPolicy !== undefined &&
    typeof accessPolicy.check !== "function"
  ) {
    throw invalidInvocation("accessPolicy.check must be a function");
  }

  const checkAccess = async (
    tool: RegisteredTool,
    context: ToolCallContext
  ): Promise<ToolResult | undefined> => {
    const requiresPolicy =
      tool.sideEffect !== "none" || tool.permissions.length > 0;

    if (accessPolicy === undefined) {
      if (!requiresPolicy) {
        return undefined;
      }
      return failedResult(
        context.toolCallId,
        "permission_denied",
        `Tool ${tool.name} requires an access policy before it can run`,
        tool
      );
    }

    let decision: unknown;
    try {
      decision = await accessPolicy.check({ tool, context });
    } catch {
      return failedResult(
        context.toolCallId,
        "permission_denied",
        `Access policy could not be evaluated for ${tool.name}; the call was denied`,
        tool
      );
    }

    if (!isRecord(decision) || typeof decision.allowed !== "boolean") {
      return failedResult(
        context.toolCallId,
        "permission_denied",
        `Access policy returned an invalid decision for ${tool.name}; the call was denied`,
        tool
      );
    }
    if (decision.allowed === true) {
      return undefined;
    }
    const code =
      decision.code === "permission_denied" ||
      decision.code === "unavailable"
        ? decision.code
        : "permission_denied";
    const reason = isNonEmptyString(decision.reason)
      ? decision.reason
      : "no reason";
    return failedResult(
      context.toolCallId,
      code,
      `Tool ${tool.name} was denied: ${reason}`,
      tool
    );
  };

  const collectArgumentIssues = (
    tool: RegisteredTool,
    args: Record<string, unknown>
  ): ToolArgumentIssue[] => {
    const issues = validateToolArguments(tool.parameters, args);
    if (issues.length > 0 || tool.validateArguments === undefined) {
      return issues;
    }
    try {
      return limitToolArgumentIssues(tool.validateArguments(args, tool));
    } catch {
      return [{ path: "", message: "argument validation failed" }];
    }
  };

  const execute = async (
    call: ToolCall,
    tool: RegisteredTool,
    context: ToolCallContext,
    timeoutMs: number,
    startedAt: number
  ): Promise<ToolResult> => {
    if (context.signal.aborted) {
      return cancelledResult(call.id, tool);
    }

    const controller = new AbortController();
    let timeoutFired = false;
    const onCallerAbort = (): void => {
      controller.abort(context.signal.reason);
    };
    context.signal.addEventListener("abort", onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      timeoutFired = true;
      controller.abort(new Error("tool timeout"));
    }, timeoutMs);

    const aborted = new Promise<"aborted">((resolve) => {
      controller.signal.addEventListener(
        "abort",
        () => {
          resolve("aborted");
        },
        { once: true }
      );
    });

    let outcome:
      | { kind: "result"; result: ToolHandlerResult }
      | { kind: "error"; error: unknown }
      | "aborted";

    try {
      const handler = Promise.resolve()
        .then(() =>
          tool.handler(call.arguments, {
            ...context,
            signal: controller.signal,
          })
        )
        .then(
          (result) => ({ kind: "result" as const, result }),
          (error) => ({ kind: "error" as const, error })
        );
      outcome = await Promise.race([handler, aborted]);
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onCallerAbort);
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const abortOutcome = (): ToolResult | undefined => {
      if (context.signal.aborted) {
        return cancelledResult(call.id, tool);
      }
      if (timeoutFired) {
        return failedResult(
          call.id,
          "timeout",
          `Tool timed out after ${timeoutMs}ms`,
          tool,
          { durationMs }
        );
      }
      return undefined;
    };

    if (outcome === "aborted") {
      return abortOutcome() ?? cancelledResult(call.id, tool);
    }

    if (outcome.kind === "error") {
      const error = outcome.error;
      if (isAbortError(error)) {
        const abortResult = abortOutcome();
        if (abortResult !== undefined) {
          return abortResult;
        }
      }
      return failedResult(
        call.id,
        "handler_error",
        `Tool execution failed: ${errorMessage(error)}`,
        tool,
        { durationMs }
      );
    }

    const normalized = normalizeHandlerResult(
      outcome.result,
      call,
      tool,
      durationMs
    );
    return normalized;
  };

  const callMetadata = (
    call: ToolCall,
    startedAt: number
  ): Record<string, unknown> => ({
    toolName: call.name,
    durationMs: Math.max(0, Date.now() - startedAt),
  });

  const dispatchOne = async (
    call: ToolCall,
    context: ToolContext,
    activeRegistry: ToolRegistry
  ): Promise<ToolResult> => {
    const startedAt = Date.now();
    const callContext: ToolCallContext = { ...context, toolCallId: call.id };
    const rejectArguments = (
      message: string,
      tool: RegisteredTool | undefined,
      metadata: Record<string, unknown>
    ): ToolResult => {
      try {
        deps.onInvalidArguments?.(call, callContext, message);
      } catch {
        // A diagnostic observer cannot override validation.
      }
      return failedResult(call.id, "invalid_arguments", message, tool, metadata);
    };

    if (call.argumentsError !== undefined) {
      return rejectArguments(
        `Invalid arguments JSON for ${call.name}: ${call.argumentsError}`,
        undefined,
        callMetadata(call, startedAt)
      );
    }

    const tool = activeRegistry.get(call.name);
    if (tool === undefined) {
      const hasSkillExecute = activeRegistry.get("skill__execute") !== undefined;
      const hasCapabilityList =
        activeRegistry.get("capability__list") !== undefined;
      const skillHint = hasSkillExecute
        ? hasCapabilityList
          ? " (Game Skills are not standalone tools; invoke them through skill__execute with the skill name from capability__list)"
          : " (Game Skills are not standalone tools; invoke them through skill__execute)"
        : "";
      return failedResult(
        call.id,
        "unknown_tool",
        `Unknown tool: ${call.name}${skillHint}`,
        undefined,
        callMetadata(call, startedAt)
      );
    }

    if (
      tool.availability === "unavailable" ||
      tool.availability === "unknown"
    ) {
      return failedResult(
        call.id,
        "unavailable",
        `Tool ${tool.name} is ${tool.availability}`,
        tool,
        { durationMs: Math.max(0, Date.now() - startedAt) }
      );
    }

    const accessFailure = await checkAccess(tool, callContext);
    if (accessFailure !== undefined) {
      return accessFailure;
    }

    const issues = collectArgumentIssues(tool, call.arguments);
    if (issues.length > 0) {
      return rejectArguments(
        `Invalid arguments for ${tool.name}: ${formatIssues(issues)}`,
        tool,
        { issues }
      );
    }

    return execute(
      call,
      tool,
      callContext,
      tool.timeoutMs ?? defaultTimeoutMs,
      startedAt
    );
  };

  return {
    async dispatch(calls, context, tools) {
      assertInvocation(calls, context, tools);
      const activeRegistry = tools ?? registry;
      const results: ToolResult[] = [];
      for (const call of calls) {
        results.push(await dispatchOne(call, context, activeRegistry));
      }
      return results;
    },
  };
}
