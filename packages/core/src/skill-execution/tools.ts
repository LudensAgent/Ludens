import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import type {
  FixedExecutionDescription,
  ResolveResult,
  SequencePlan,
  StaticBudgetGrant,
  TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { SkillValueExpression } from "@ludensagent/capabilities/ir/types";
import {
  createExecutionMaterial,
  deriveMaterialRef,
  SkillExecutionError,
  type SkillAdapterPort,
} from "@ludensagent/execution";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import { deriveIdempotencyKey } from "@ludensagent/core/execution/journal.ts";
import {
  createLongRunningToolHandler,
  trimRedundantExecutionPrefix,
} from "@ludensagent/core/execution/tool-handler.ts";
import {
  isExecutionTerminalStatus,
  type ExecutionAccessContext,
  type ExecutionSnapshot,
  type ExecutionStartRequest,
} from "@ludensagent/core/execution/types.ts";
import type {
  RegisteredTool,
  ToolArgumentValidator,
  ToolHandler,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";
import {
  canonicalJson,
  readSkillSequenceArguments,
  readSkillStartArguments,
  type SkillSequenceArguments,
  type SkillSequenceStepArguments,
} from "@ludensagent/core/skill-execution/arguments.ts";
import {
  SKILL_CANCEL_TOOL_NAME,
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
  type SkillExecutionToolOptions,
  type SkillFocusRefObservation,
} from "@ludensagent/core/skill-execution/types.ts";

// Leave room for the status, report header and cursor below the live
// session's 16,384-character artifact projection threshold.
const INLINE_REPORT_BYTES = 12_000;
const INLINE_AUTO_REPORT_BYTES = 4_000;

function nextPageHint(executionId: string, cursor: string): string {
  return `Continue with ${SKILL_RESULT_TOOL_NAME}({ executionId: ${JSON.stringify(executionId)}, cursor: ${JSON.stringify(cursor)}, includeContinuation: true }).`;
}

function bounded(content: string): string {
  return content.length <= 2_000 ? content : `${content.slice(0, 1_997)}...`;
}

type ResolutionFailure = Exclude<ResolveResult, { status: "resolved" }>;

const SEQUENCE_STEP_PATH = /^(?:ir\.root\.)?steps\[(\d+)\](?:\.then)?(?:\.(.*))?$/;

function formatSkillLabel(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}`;
}

function isReadOnlyClosure(
  description: FixedExecutionDescription,
  env: TrustedResolveEnvironment,
): boolean {
  const baseNodes = description.nodes.filter((node) => node.kind === "base");
  return (
    baseNodes.length > 0 &&
    baseNodes.every(
      (node) =>
        env.bindings.find(
          (binding) =>
            binding.bindingKey === node.base.implementation.bindingKey,
        )?.readOnly === true,
    )
  );
}

/**
 * The first diagnostic that explains why resolution failed (preferring input
 * or sequence-step input errors, then falling back to the first diagnostic).
 * Normalizes internal IR step paths back to `steps[i]...` and locates the
 * owning sequence step so the Agent can see which step, field, and Skill failed.
 */
function resolutionDiagnosticDetail(
  diagnostics: ResolutionFailure["diagnostics"],
  steps?: readonly SkillSequenceStepArguments[],
): {
  readonly suffix: string;
  readonly step?: SkillSequenceStepArguments;
} {
  const first =
    diagnostics.find(
      (diagnostic) =>
        diagnostic.path === "inputs" ||
        diagnostic.path.startsWith("inputs.") ||
        diagnostic.path.includes(".inputs"),
    ) ?? diagnostics[0];
  if (first === undefined) {
    return { suffix: "" };
  }
  const match =
    steps === undefined ? null : SEQUENCE_STEP_PATH.exec(first.path);
  // Keep both ends of an oversized path and reserve space for the cause,
  // step identity and contract. The metadata retains the complete diagnostic.
  const diagnostic = (path: string) => {
    if (path.length <= 128) return ` at ${path}: ${first.message}`;
    const message = first.message.length <= 240 ? first.message : first.message.slice(0, 237) + "...";
    return ` at ${path.slice(0, 60)}...${path.slice(-60)}: ${message}`;
  };
  if (match !== null) {
    const index = Number(match[1]);
    const step = steps?.[index];
    const rest = match[2];
    const displayPath =
      rest === undefined || rest.length === 0
        ? `steps[${index}]`
        : `steps[${index}].${rest}`;
    return {
      suffix: diagnostic(displayPath),
      ...(step === undefined ? {} : { step }),
    };
  }
  return { suffix: diagnostic(first.path) };
}

type AdapterInputTarget = {
  readonly ref: SkillRef;
  readonly inputs: Readonly<Record<string, unknown>>;
};

function usesComputedInput(expression: SkillValueExpression): boolean {
  if (expression.type === "ref") return true;
  if (expression.type === "array") return expression.items.some(usesComputedInput);
  return expression.type === "object" &&
    Object.values(expression.fields).some(usesComputedInput);
}

/**
 * Read-only Adapter input check before persistence and admission.
 * Derived child inputs are computed during interpretation. An explicit
 * replacement sequence can also preflight unconditional Base calls whose
 * inputs are already known.
 */
async function validateAdapterInputs(
  adapter: SkillAdapterPort,
  description: FixedExecutionDescription,
  signal?: AbortSignal,
  inputSignature?: string,
  handles?: SkillExecutionToolOptions["handles"],
  stepInputs?: readonly AdapterInputTarget[],
): Promise<void> {
  if (adapter.validateInputs === undefined) {
    return;
  }
  const targets = stepInputs ?? [{
    ref: description.root,
    inputs: isRecord(description.inputs) ? description.inputs : undefined,
  }];
  for (const { ref, inputs } of targets) {
    const node = description.nodes.find(
      (node) =>
        node.ref.namespace === ref.namespace &&
        node.ref.skillId === ref.skillId &&
        node.ref.version === ref.version &&
        node.ref.contentHash === ref.contentHash,
    );
    if (node === undefined) {
      throw new ExecutionError(
        "invalid_input",
        stepInputs === undefined
          ? "the fixed execution closure does not contain its root Skill"
          : `the fixed execution closure does not contain step Skill ${formatSkillLabel(ref)}`,
      );
    }
    if (node.kind !== "base" || inputs === undefined) continue;
    const { base } = node;
    const result = await adapter.validateInputs({
      implementation: {
        registrationId: base.registrationId,
        providerRegistrationRevision: base.providerRegistrationRevision,
        bindingKey: base.implementation.bindingKey,
        implementationId: base.implementation.implementationId,
        implementationVersion: base.implementation.implementationVersion,
      },
      inputs,
      ...(signal === undefined ? {} : { signal }),
    });
    if (result.valid) continue;
    const first = result.issues[0];
    const skillLabel = formatSkillLabel(ref);
    if (inputSignature) {
      handles?.projectSkillRef?.(ref, inputSignature, { markUsed: true });
    }
    const sigHint = inputSignature ? `; expected inputContract: ${inputSignature}` : "";
    throw new ExecutionError(
      "invalid_input",
      first === undefined
        ? `the Adapter rejected the Skill inputs for ${skillLabel}${sigHint}`
        : `the Adapter rejected inputs for ${skillLabel} at ${first.path}: ${first.message}${sigHint}`,
      {
        details: {
          issues: result.issues.slice(0, 8),
          skill: skillLabel,
          ...(inputSignature ? { inputSignature } : {}),
        },
      },
    );
  }
}

function resolutionError(
  result: ResolutionFailure,
  context: {
    readonly skill?: SkillRef;
    readonly steps?: readonly SkillSequenceStepArguments[];
    readonly handles?: SkillExecutionToolOptions["handles"];
  },
): ExecutionError {
  const code =
    result.status === "denied"
      ? "permission_denied"
      : result.status === "stale"
        ? "stale_decision"
        : "invalid_input";
  const detail = resolutionDiagnosticDetail(result.diagnostics, context.steps);
  const hintRef = detail.step?.skill ?? context.skill;
  const resolvedRef = hintRef ?? result.root ?? undefined;
  if (hintRef !== undefined && result.inputSignature !== undefined) {
    context.handles?.projectSkillRef?.(hintRef, result.inputSignature, {
      markUsed: true,
    });
  }
  const targetNote =
    detail.step !== undefined
      ? ` (step "${detail.step.callId}", skill: ${formatSkillLabel(detail.step.skill)})`
      : resolvedRef !== undefined
        ? ` (skill: ${formatSkillLabel(resolvedRef)})`
        : "";
  const sigHint =
    typeof result.inputSignature === "string" &&
    result.inputSignature.length > 0
      ? `; expected inputContract: ${result.inputSignature}`
      : "";
  return new ExecutionError(
    code,
    `skill resolution ${result.status}: ${result.code}${detail.suffix}${targetNote}${sigHint}`,
    {
      details: {
        resolutionStatus: result.status,
        resolutionCode: result.code,
        ...(resolvedRef === undefined
          ? {}
          : { skill: formatSkillLabel(resolvedRef) }),
        ...(detail.step === undefined ? {} : { stepId: detail.step.callId }),
        ...(typeof result.inputSignature === "string" &&
        result.inputSignature.length > 0
          ? { inputSignature: result.inputSignature }
          : {}),
        diagnostics: result.diagnostics.slice(0, 8),
      },
    },
  );
}

/**
 * A status query completed successfully. The execution's own status is only
 * metadata; reporting it as the tool result status would create a second P1
 * execution ref for a P6-owned execution.
 */
function snapshotContent(snapshot: ExecutionSnapshot): ToolHandlerResult {
  const refs =
    snapshot.resultRefs === undefined || snapshot.resultRefs.length === 0
      ? ""
      : ` resultRefs: ${snapshot.resultRefs.join(", ")}`;
  const progress =
    snapshot.progress === undefined
      ? ""
      : (() => {
          const detail = [
            ...(snapshot.progress.stage === undefined
              ? []
              : [snapshot.progress.stage]),
            ...(snapshot.progress.fraction === undefined
              ? []
              : [`${Math.round(snapshot.progress.fraction * 100)}%`]),
          ];
          return ` Latest progress: ${snapshot.progress.summary}${
            detail.length === 0 ? "" : ` (${detail.join(", ")})`
          }.`;
        })();
  const waitNote =
    snapshot.status === "running" || snapshot.status === "queued"
      ? ` You will be notified automatically on completion — do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn with plain text while it runs.`
      : "";
  return {
    status: "completed",
    content: bounded(
      `Execution ${snapshot.executionId} is ${snapshot.status}. ${snapshot.summary}${refs}${progress}${waitNote}`,
    ),
    externalExecutionId: snapshot.executionId,
    metadata: {
      executionStatus: snapshot.status,
      ...(snapshot.resultRefs === undefined
        ? {}
        : { resultRefs: [...snapshot.resultRefs] }),
      ...(snapshot.error === undefined
        ? {}
        : { errorCode: snapshot.error.code }),
      ...(snapshot.progress === undefined
        ? {}
        : { progress: { ...snapshot.progress } }),
    },
  };
}

function failedTool(error: unknown, executionId?: string): ToolHandlerResult {
  const code =
    error instanceof ExecutionError
      ? error.code
      : error instanceof SkillExecutionError
        ? error.code
        : "internal_error";
  const message =
    error instanceof Error ? error.message : "skill bridge failed";
  return {
    status: "failed",
    content: bounded(message),
    ...(executionId === undefined ? {} : { externalExecutionId: executionId }),
    metadata: { errorCode: code },
  };
}

function tightenedBudget(
  grant: StaticBudgetGrant,
  limits: SkillSequenceArguments["limits"],
): StaticBudgetGrant {
  if (limits === undefined) {
    return grant;
  }
  return {
    ...grant,
    ...(limits.maxCalls === undefined
      ? {}
      : { maxCalls: Math.min(grant.maxCalls, limits.maxCalls) }),
    ...(limits.maxDepth === undefined
      ? {}
      : { maxDepth: Math.min(grant.maxDepth, limits.maxDepth) }),
    ...(limits.maxLoopIterations === undefined
      ? {}
      : {
          maxLoopIterations: Math.min(
            grant.maxLoopIterations,
            limits.maxLoopIterations,
          ),
        }),
  };
}

function sequencePlanId(
  args: SkillSequenceArguments,
  effectiveOnError: "stop" | "continue",
): string {
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        steps: args.steps,
        onError: effectiveOnError,
        limits: args.limits,
      }),
    )
    .digest("hex");
  return `seq-${digest.slice(0, 32)}`;
}

type ReplacedExecution = Pick<ExecutionSnapshot, "executionId" | "status"> |
  { readonly executionId: string; readonly status: "stopped" };

type PrepareExecution = (
  request: ExecutionStartRequest,
  recordReplacement: (execution: ReplacedExecution) => void,
  signal?: AbortSignal,
) => Promise<{ request: ExecutionStartRequest; idempotencyKey: string; readOnly: boolean }>;

async function waitForStop<T>(
  read: (signal: AbortSignal) => T | undefined | Promise<T | undefined>,
  settleWaitMs: number,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (settleWaitMs <= 0 || signal?.aborted) return undefined;
  const controller = new AbortController();
  const waitSignal = signal === undefined
    ? controller.signal
    : AbortSignal.any([signal, controller.signal]);
  const poll = async () => {
    while (!waitSignal.aborted) {
      const stopped = await read(waitSignal);
      if (stopped !== undefined) return stopped;
      await delay(50, undefined, { signal: waitSignal });
    }
  };
  try {
    return await Promise.race([
      delay(settleWaitMs, undefined, { signal: waitSignal }),
      poll(),
    ]);
  } catch {
    return undefined;
  } finally {
    controller.abort();
  }
}

/**
 * Create the small stable Skill bridge tool set. The execute tool resolves the
 * exact Skill, persists L4 material, then hands off to P6; status/cancel use
 * P6; result reads the authorized L4 report. The sequence tool submits one
 * trusted one-shot plan through the same admission and receipt path.
 */
export function createSkillExecutionTools(
  options: SkillExecutionToolOptions,
): RegisteredTool[] {
  const clock = options.clock ?? (() => Date.now());
  const actor = options.actor ?? "agent";
  const defaultSequenceOnError = options.defaultSequenceOnError ?? "stop";
  const cancelSettleWaitMs =
    options.cancelSettleWaitMs !== undefined &&
    Number.isFinite(options.cancelSettleWaitMs) &&
    options.cancelSettleWaitMs > 0
      ? Math.min(2_000, Math.floor(options.cancelSettleWaitMs))
      : 0;
  const replaceSettleWaitMs = cancelSettleWaitMs || 1_500;
  // A continuation tracker can clear as soon as cancellation is requested.
  // Keep the ID available to both start tools until L4 confirms it stopped.
  const pendingContinuationStops = new Map<string, {
    readonly executionId: string;
    readonly skillLabel: string;
    readonly kind?: "continuation" | "standing_order";
  }>();
  const inFlightLabel = (
    kind: "continuation" | "standing_order" | undefined,
    capitalized = false,
  ): string => {
    if (kind === "standing_order") {
      return capitalized ? "Standing reflex" : "standing reflex";
    }
    return capitalized ? "Staged continuation" : "staged continuation";
  };
  const readContinuationStop = async (
    executionId: string,
    kind?: "continuation" | "standing_order",
  ) => {
    if (options.getActiveContinuation?.()?.executionId === executionId) {
      return undefined;
    }
    if (options.runtime.getStatus === undefined) {
      return { executionId, status: "stopped" as const };
    }
    const snapshot = await options.runtime.getStatus(executionId);
    if (snapshot === null) {
      return kind === "standing_order"
        ? { executionId, status: "stopped" as const }
        : undefined;
    }
    return isExecutionTerminalStatus(snapshot.status) || snapshot.status === "unknown"
      ? snapshot
      : undefined;
  };
  const replaceActiveProperty = {
    type: "boolean",
    description:
      "When true, cancel any currently running mutating execution (waiting briefly for confirmed stop) before starting this action in the same turn.",
  };
  const cancelAndWait = async (
    executionId: string,
    request: { requestId: string; reason: string },
    access: ExecutionAccessContext,
    settleWaitMs: number,
    signal?: AbortSignal,
  ) => {
    const outcome = await options.execution.cancel(executionId, request, access, signal);
    if (outcome.kind !== "requested") return outcome;
    const snapshot = await waitForStop(async (waitSignal) => {
      const snap = await options.execution.getStatus(executionId, access, waitSignal);
      return isExecutionTerminalStatus(snap.status) || snap.status === "unknown"
        ? snap
        : undefined;
    }, settleWaitMs, signal);
    return snapshot === undefined ? outcome : { kind: "confirmed" as const, snapshot };
  };
  // When focusRef is unadvertised, the argument readers enforce the allowed
  // keys so the dispatcher's schema check can pass the annotation through.
  const advertiseFocusRef = options.includeFocusRefArgument === true;
  const focusRefProperty = advertiseFocusRef
    ? {
        focusRef: {
          description:
            "Optional checklist item id (e.g. chk_1), 'detour', or 'survival' that this action serves.",
          oneOf: [{ type: "string" }, { type: "null" }],
        },
      }
    : {};

  const observeFocusRef = (
    request: ExecutionStartRequest,
    toolName: SkillFocusRefObservation["toolName"],
    skill: SkillRef,
    focusRef: string | undefined,
  ): void => {
    if (options.onFocusRefObserved === undefined) return;
    try {
      const observed = options.onFocusRefObserved({
        toolName,
        skillLabel: formatSkillLabel(skill),
        ...(focusRef === undefined ? {} : { focusRef }),
        sessionId: request.sessionId,
        ...(request.runId ? { runId: request.runId } : {}),
        ...(request.turnId ? { turnId: request.turnId } : {}),
        at: clock(),
      });
      // A void callback can be implemented by an async observer.
      void Promise.resolve(observed).catch(() => {});
    } catch {
      // Continue preparing the requested action when a synchronous observer fails.
    }
  };

  const prepareMaterial = async (
    request: ExecutionStartRequest,
    ref: SkillRef,
    describe: (
      env: TrustedResolveEnvironment,
    ) => Promise<{
      readonly description: FixedExecutionDescription;
      readonly inputSignature?: string;
      readonly stepInputs?: readonly AdapterInputTarget[];
    }>,
    replaceActive: boolean | undefined,
    recordReplacement: (execution: ReplacedExecution) => void,
    signal?: AbortSignal,
  ) => {
    const env = await options.environmentFor({
      sessionId: request.sessionId,
      turnId: request.turnId,
      runId: request.runId,
      toolCallId: request.toolCallId,
      ref,
    });
    const { description, inputSignature, stepInputs } = await describe(env);
    const mutating = !isReadOnlyClosure(description, env);
    if (mutating && !replaceActive) {
      let inFlight = options.getActiveContinuation?.() ?? undefined;
      const pending = pendingContinuationStops.get(request.sessionId);
      if (inFlight === undefined && pending !== undefined) {
        const stopped = await readContinuationStop(pending.executionId, pending.kind)
          .catch(() => undefined);
        if (stopped === undefined) {
          inFlight = pending;
        } else {
          pendingContinuationStops.delete(request.sessionId);
        }
      }
      if (inFlight !== undefined) {
        const subject = inFlight.kind === "standing_order"
          ? `standing reflex ${inFlight.executionId} (${inFlight.skillLabel})`
          : `your staged continuation ${inFlight.executionId} (${inFlight.skillLabel})`;
        const queueHint =
          inFlight.kind === "standing_order" &&
          options.queueNextToolName !== undefined
            ? `, stage the follow-up with ${options.queueNextToolName}`
            : "";
        throw new ExecutionError(
          "resource_busy",
          `${subject} is already running in flight; wait for its automatic completion notification (do not poll ${SKILL_STATUS_TOOL_NAME} or schedule a wakeup merely to wait)${queueHint}, cancel it with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${inFlight.executionId}" }), or pass replaceActive: true to cancel and replace it in one call`,
        );
      }
      const active = (await options.getActiveExecution?.()) ?? null;
      if (active !== null) {
        const label = active.label === undefined ? "" : ` (${active.label})`;
        const queueHint =
          options.queueNextToolName === undefined
            ? ""
            : `, stage the follow-up with ${options.queueNextToolName}`;
        throw new ExecutionError(
          "resource_busy",
          `execution ${active.executionId}${label} is already running in flight; wait for its automatic completion notification (do not poll ${SKILL_STATUS_TOOL_NAME} or schedule a wakeup merely to wait)${queueHint}, cancel it with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${active.executionId}" }), or pass replaceActive: true to cancel and replace it in one call`,
        );
      }
    }
    let environment;
    try {
      environment = await options.adapter.getEnvironment(signal);
    } catch (error) {
      throw new ExecutionError(
        "binding_mismatch",
        "the Adapter environment is unavailable",
        { cause: error },
      );
    }
    const idempotencyKey = deriveIdempotencyKey(request);
    const materialRef = deriveMaterialRef({
      sessionId: request.sessionId,
      idempotencyKey,
    });
    const existing = await options.materialStore.get(materialRef);
    if (existing !== null) {
      if (
        existing.description.fingerprint !== description.fingerprint ||
        existing.sessionId !== request.sessionId ||
        existing.binding.portId !== options.adapter.binding.portId ||
        existing.binding.scopeId !== options.adapter.binding.scopeId
      ) {
        throw new ExecutionError(
          "duplicate_execution",
          "the idempotency key was used with different execution material",
        );
      }
      // An unbound material may have been saved before an interrupted start.
      // A retry can still reach the Adapter, so it must respect a busy session.
      if (mutating && replaceActive && existing.executionId === null) {
        const active =
          options.getActiveContinuation?.() ??
          pendingContinuationStops.get(request.sessionId) ??
          (await options.getActiveExecution?.());
        if (active != null) {
          throw new ExecutionError(
            "resource_busy",
            `Cannot retry this start while execution ${active.executionId} is running.`,
          );
        }
      }
      return { idempotencyKey, readOnly: !mutating };
    }
    // A duplicate request reuses the admitted execution; only a new request
    // runs the read-only Adapter check before material and P6 admission.
    await validateAdapterInputs(
      options.adapter,
      description,
      signal,
      inputSignature,
      options.handles,
      mutating && replaceActive ? stepInputs : undefined,
    );
    const material = createExecutionMaterial({
      materialRef,
      sessionId: request.sessionId,
      origin: {
        sessionId: request.sessionId,
        turnId: request.turnId,
        runId: request.runId,
        toolCallId: request.toolCallId,
      },
      description,
      binding: options.adapter.binding,
      environment,
      ...(options.expectedEffects === undefined
        ? {}
        : { expectedEffects: options.expectedEffects }),
      clock,
    });
    if (mutating && replaceActive) {
      const throwIfAborted = () => {
        if (signal?.aborted) {
          throw new ExecutionError("cancelled", "replacement was cancelled before start");
        }
      };
      throwIfAborted();
      const tracked = options.getActiveContinuation?.();
      const inFlight = pendingContinuationStops.get(request.sessionId) ?? tracked;
      if (inFlight != null) {
        const label = inFlightLabel(inFlight.kind, true);
        if (options.cancelActiveContinuation === undefined) {
          throw new ExecutionError(
            "resource_busy",
            `${label} ${inFlight.executionId} is running and cancellation is unavailable.`,
          );
        }
        if (tracked?.executionId === inFlight.executionId) {
          if (options.runtime.getStatus !== undefined) {
            pendingContinuationStops.set(request.sessionId, inFlight);
          }
          await options.cancelActiveContinuation(inFlight.executionId, "replaced by agent");
        }
        const stopped = await waitForStop(
          () => readContinuationStop(inFlight.executionId, inFlight.kind),
          replaceSettleWaitMs,
          signal,
        );
        if (stopped === undefined) {
          throw new ExecutionError(
            "resource_busy",
            `Cancellation was requested for ${inFlightLabel(inFlight.kind)} ${inFlight.executionId}, but its stop is not confirmed.`,
          );
        }
        pendingContinuationStops.delete(request.sessionId);
        recordReplacement(stopped);
        const next = options.getActiveContinuation?.() ?? null;
        if (next !== null) {
          throw new ExecutionError(
            "resource_busy",
            `${inFlightLabel(next.kind, true)} ${next.executionId} is already running.`,
          );
        }
      }
      const active = (await options.getActiveExecution?.()) ?? null;
      throwIfAborted();
      if (active !== null) {
        const outcome = await cancelAndWait(
          active.executionId,
          { requestId: request.toolCallId, reason: "replaced by agent" },
          { sessionId: request.sessionId, actor },
          replaceSettleWaitMs,
          signal,
        );
        if (outcome.kind !== "confirmed" && outcome.kind !== "already_terminal") {
          throw new ExecutionError(
            "resource_busy",
            `Cancellation of ${active.executionId} was not confirmed.`,
          );
        }
        recordReplacement(outcome.snapshot);
      }
      const continuation = options.getActiveContinuation?.() ?? null;
      if (continuation !== null) {
        throw new ExecutionError(
          "resource_busy",
          `${inFlightLabel(continuation.kind, true)} ${continuation.executionId} is already running.`,
        );
      }
      throwIfAborted();
    }
    let created;
    try {
      created = await options.materialStore.create(material);
    } catch (error) {
      throw new ExecutionError(
        "journal_write_failed",
        "the execution material could not be persisted",
        { cause: error },
      );
    }
    if (created.kind === "conflict") {
      throw new ExecutionError(
        "duplicate_execution",
        "execution material already exists for a different invocation",
      );
    }
    return { idempotencyKey, readOnly: !mutating };
  };

  const resolveSkillHandle =
    options.handles === undefined
      ? undefined
      : (handle: string) => options.handles?.resolveSkillRef(handle);

  const validateSkillArguments = (
    read: typeof readSkillStartArguments | typeof readSkillSequenceArguments,
  ): ToolArgumentValidator => (args) => {
    // Preserve dispatch's existing check for an unadvertised thought.
    if (options.includeThoughtArgument !== true && args.thought !== undefined) {
      return [{ path: "/thought", message: "is not an allowed property" }];
    }
    try {
      read(args, resolveSkillHandle);
      return [];
    } catch (error) {
      return [{
        path: "/",
        message: error instanceof Error ? error.message : "arguments are invalid",
      }];
    }
  };

  const prepareSingle: PrepareExecution = async (request, recordReplacement, signal) => {
    const args = readSkillStartArguments(request.arguments, resolveSkillHandle);
    observeFocusRef(request, SKILL_EXECUTE_TOOL_NAME, args.skill, args.focusRef);
    // Resolve short Session handles once at the tool boundary so P6 journal
    // records, idempotency keys, and durable recovery see canonical SkillRefs.
    const canonicalRequest: ExecutionStartRequest = {
      ...request,
      arguments: {
        skill: args.skill,
        inputs: args.inputs,
      },
    };
    const prepared = await prepareMaterial(
      canonicalRequest,
      args.skill,
      async (env) => {
        const resolved = await options.resolve.resolve(
          args.skill,
          args.inputs,
          env,
        );
        if (resolved.status !== "resolved") {
          throw resolutionError(resolved, {
            skill: args.skill,
            handles: options.handles,
          });
        }
        return {
          description: resolved.description,
          ...(resolved.inputSignature === undefined
            ? {}
            : { inputSignature: resolved.inputSignature }),
        };
      },
      args.replaceActive,
      recordReplacement,
      signal,
    );
    return { request: canonicalRequest, ...prepared };
  };

  const prepareSequence: PrepareExecution = async (request, recordReplacement, signal) => {
    const args = readSkillSequenceArguments(
      request.arguments,
      resolveSkillHandle,
    );
    const first = args.steps[0]!;
    observeFocusRef(request, SKILL_SEQUENCE_TOOL_NAME, first.skill, args.focusRef);
    const effectiveOnError = args.onError ?? defaultSequenceOnError;
    const rawSteps = request.arguments.steps as readonly {
      readonly inputs: Readonly<Record<string, unknown>>;
    }[];
    const canonicalRequest: ExecutionStartRequest = {
      ...request,
      arguments: {
        steps: rawSteps.map((step, index) => ({
          ...step,
          skill: args.steps[index]!.skill,
        })),
        ...(args.onError === undefined && defaultSequenceOnError === "stop"
          ? {}
          : { onError: effectiveOnError }),
        ...(args.limits === undefined ? {} : { limits: args.limits }),
      },
    };
    const plan: SequencePlan = {
      planId: sequencePlanId(args, effectiveOnError),
      onError: effectiveOnError,
      steps: args.steps.map((step) => ({
        callId: step.callId,
        ref: step.skill,
        inputs: step.inputs,
        ...(step.condition === undefined
          ? {}
          : { condition: step.condition }),
      })),
    };
    const prepared = await prepareMaterial(
      canonicalRequest,
      first.skill,
      async (env) => {
        const budget = tightenedBudget(env.budget, args.limits);
        const resolved = await options.resolve.resolveSequence(
          plan,
          budget === env.budget ? env : { ...env, budget },
        );
        if (resolved.status !== "resolved") {
          throw resolutionError(resolved, {
            steps: args.steps,
            handles: options.handles,
          });
        }
        return {
          description: resolved.description,
          ...(args.replaceActive === true ? {
            stepInputs: args.steps.flatMap((step, index) =>
              step.condition === undefined &&
              !Object.values(step.inputs).some(usesComputedInput)
                ? [{ ref: step.skill, inputs: rawSteps[index]!.inputs }]
                : [],
            ),
          } : {}),
        };
      },
      args.replaceActive,
      recordReplacement,
      signal,
    );
    return { request: canonicalRequest, ...prepared };
  };

  const executionHandler = (toolName: string, prepare: PrepareExecution): ToolHandler =>
    async (args, context) => {
      const replacements: ReplacedExecution[] = [];
      let startAccepted = false;
      let readOnly = false;
      const handler = createLongRunningToolHandler({
        runtime: {
          async start(request, access, signal) {
            const prepared = await prepare(
              request,
              (prior) => replacements.push(prior),
              signal,
            );
            readOnly = prepared.readOnly;
            const started = await options.execution.start(
              { ...prepared.request, idempotencyKey: prepared.idempotencyKey },
              access,
              signal,
            );
            startAccepted = started.kind === "accepted";
            return started;
          },
          getStatus(executionId, access, signal) {
            return options.execution.getStatus(executionId, access, signal);
          },
        },
        toolName,
        statusToolName: SKILL_STATUS_TOOL_NAME,
        resultToolName: SKILL_RESULT_TOOL_NAME,
        ...(options.queueNextToolName === undefined
          ? {}
          : { queueNextToolName: options.queueNextToolName }),
        ...(options.terminalWaitMs === undefined
          ? {}
          : { terminalWaitMs: options.terminalWaitMs }),
        ...(options.shouldYieldWait === undefined
          ? {}
          : { shouldYieldWait: options.shouldYieldWait }),
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        actor,
      });
      const result = await handler(args, context);
      // The journal summary is for status and notifications. A completed read can
      // carry its actual scoped result without expanding those persistent records.
      if (readOnly && result.status === "completed" && result.externalExecutionId) {
        const executionId = result.externalExecutionId;
        const page = await options.runtime.readResult({
          executionId, sessionId: context.sessionId, binding: options.adapter.binding,
          maxBytes: INLINE_AUTO_REPORT_BYTES,
        }).catch(() => undefined);
        if (page?.status !== "completed") {
          return { ...result, content: `${result.content} Full query details unavailable on this read.` };
        }
        if (page.cursor !== undefined) {
          return {
            ...result,
            content: `${result.content}\nFull report is ${page.totalBytes} bytes; read pages with ${SKILL_RESULT_TOOL_NAME}({ executionId: ${JSON.stringify(executionId)}, includeContinuation: true }).`,
          };
        }
        const report: unknown = JSON.parse(page.content);
        if (isRecord(report) && report.output !== undefined) {
          const output = JSON.stringify(report.output);
          if (!result.content.includes(`output=${output}`)) {
            const content = result.content.replace(/ \| output=\{[^\n]*?\} \(\+\d+ fields? omitted\)/, "");
            return { ...result, content: `${content}\nFull query output=${output}` };
          }
        }
      }
      const prior = replacements.at(-1);
      if (prior === undefined) return result;
      const action = startAccepted ? "Replaced" : "Stopped";
      const evidence = replacements.map(
        ({ executionId, status }) => `${action} prior execution ${executionId} (${status}).`,
      ).join(" ");
      return {
        ...result,
        content: bounded(`${evidence} ${result.content}`),
        metadata: {
          ...result.metadata,
          replacedExecutionId: prior.executionId,
          replacedExecutionStatus: prior.status,
        },
      };
    };

  let lastStatusPollTurnId: string | null = null;
  const runningPolledInTurn = new Set<string>();
  let lastResultPollTurnId: string | null = null;
  const runningResultPolledInTurn = new Set<string>();

  const statusTool: RegisteredTool = {
    name: SKILL_STATUS_TOOL_NAME,
    description:
      "Read the current lifecycle status and result references of one Skill execution started by this Agent.",
    parameters: {
      type: "object",
      properties: {
        executionId: {
          type: "string",
          description: "External execution id returned by skill__execute.",
        },
      },
      required: ["executionId"],
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    // Reconciliation can update the Journal and persist a terminal Notice.
    sideEffect: "session",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 10_000,
    handler: async (args, context) => {
      try {
        const executionId = readExecutionId(args);
        const turnId =
          typeof context.turnId === "string" && context.turnId.length > 0
            ? context.turnId
            : null;
        if (turnId !== null && turnId !== lastStatusPollTurnId) {
          lastStatusPollTurnId = turnId;
          runningPolledInTurn.clear();
        }
        const inFlight = options.getActiveContinuation?.() ?? null;
        if (inFlight !== null && inFlight.executionId === executionId) {
          const label = inFlightLabel(inFlight.kind, true);
          if (turnId !== null && runningPolledInTurn.has(executionId)) {
            return {
              status: "failed",
              content: bounded(
                `${label} ${executionId} (${inFlight.skillLabel}) was already checked as running in this turn. Do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn now with plain text and wait for the automatic completion event.`,
              ),
              externalExecutionId: executionId,
              metadata: { errorCode: "redundant_status_poll" },
            };
          }
          if (turnId !== null) {
            runningPolledInTurn.add(executionId);
          }
          return {
            status: "completed",
            content: bounded(
              `${label} ${inFlight.executionId} (${inFlight.skillLabel}) is running in flight. Auto-notified on completion (do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn now with plain text, or cancel it with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${inFlight.executionId}" })).`,
            ),
            externalExecutionId: inFlight.executionId,
            metadata: { executionStatus: "running" },
          };
        }
        if (
          options.getActiveContinuation !== undefined &&
          (executionId.startsWith("queued_") || executionId.startsWith("standing_"))
        ) {
          const label = executionId.startsWith("standing_")
            ? "Standing reflex"
            : "Staged continuation";
          return {
            status: "failed",
            content: bounded(
              `${label} ${executionId} is not currently running in flight (it may have already finished, failed, or been cancelled; check your latest event observations instead of polling ${SKILL_STATUS_TOOL_NAME}).`,
            ),
            externalExecutionId: executionId,
            metadata: {
              errorCode: executionId.startsWith("standing_")
                ? "standing_order_not_in_flight"
                : "continuation_not_in_flight",
            },
          };
        }
        if (turnId !== null && runningPolledInTurn.has(executionId)) {
          return {
            status: "failed",
            content: bounded(
              `Execution ${executionId} was already checked as running in this turn. Do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn now with plain text and wait for the automatic completion event.`,
            ),
            externalExecutionId: executionId,
            metadata: { errorCode: "redundant_status_poll" },
          };
        }
        const snapshot = await options.execution.getStatus(
          executionId,
          { sessionId: context.sessionId, actor },
          context.signal,
        );
        const stillInFlight =
          snapshot.status === "running" || snapshot.status === "queued";
        if (turnId !== null) {
          if (stillInFlight) {
            runningPolledInTurn.add(executionId);
          } else {
            runningPolledInTurn.delete(executionId);
          }
        }
        return snapshotContent(snapshot);
      } catch (error) {
        return failedTool(error, optionalExecutionId(args));
      }
    },
  };

  const cancelTool: RegisteredTool = {
    name: SKILL_CANCEL_TOOL_NAME,
    description:
      "Request cancellation of one Skill execution started by this Agent and wait briefly for confirmation. Once confirmed stopped (or already terminal), a follow-up skill__execute or skill__sequence in the same turn can start immediately; an unconfirmed request is not a confirmed stop.",
    parameters: {
      type: "object",
      properties: {
        executionId: {
          type: "string",
          description: "External execution id returned by skill__execute.",
        },
      },
      required: ["executionId"],
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "external",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 10_000,
    handler: async (args, context) => {
      try {
        const executionId = readExecutionId(args);
        const inFlight = options.getActiveContinuation?.() ?? null;
        if (
          inFlight !== null &&
          inFlight.executionId === executionId &&
          options.cancelActiveContinuation !== undefined
        ) {
          const cancelled = await options.cancelActiveContinuation(
            executionId,
            "agent requested",
          );
          if (cancelled) {
            const stopped =
              cancelSettleWaitMs > 0 && options.runtime.getStatus !== undefined
                ? await waitForStop(
                    () => readContinuationStop(executionId, inFlight.kind),
                    cancelSettleWaitMs,
                    context.signal,
                  )
                : undefined;
            if (stopped !== undefined) {
              pendingContinuationStops.delete(context.sessionId);
              return {
                status: "completed",
                content: bounded(
                  `Cancellation of ${inFlightLabel(inFlight.kind)} ${executionId} (${inFlight.skillLabel}) was confirmed (${stopped.status}).`,
                ),
                externalExecutionId: executionId,
                metadata: {
                  cancelState: "confirmed",
                  executionStatus: stopped.status,
                },
              };
            }
            if (options.runtime.getStatus !== undefined) {
              pendingContinuationStops.set(context.sessionId, inFlight);
            }
            return {
              status: "completed",
              content: bounded(
                `Cancellation of ${inFlightLabel(inFlight.kind)} ${executionId} (${inFlight.skillLabel}) was requested, but the stop is not confirmed.`,
              ),
              externalExecutionId: executionId,
              metadata: { cancelState: "requested" },
            };
          }
        }
        const outcome = await cancelAndWait(
          executionId,
          { requestId: context.toolCallId, reason: "agent requested" },
          { sessionId: context.sessionId, actor },
          cancelSettleWaitMs,
          context.signal,
        );
        if (outcome.kind === "confirmed") {
          const snap = outcome.snapshot;
          return {
            status: "completed",
            content: bounded(
              `Execution ${snap.executionId} stopped (${snap.status}). ${snap.summary}`,
            ),
            externalExecutionId: snap.executionId,
            metadata: {
              cancelState: "confirmed",
              executionStatus: snap.status,
            },
          };
        }
        if (outcome.kind === "requested") {
          return {
            status: "completed",
            content: bounded(
              `Cancellation of ${executionId} was requested, but the stop is not confirmed.`,
            ),
            externalExecutionId: executionId,
            metadata: { cancelState: "requested" },
          };
        }
        if (outcome.kind === "already_terminal") {
          const snap = snapshotContent(outcome.snapshot);
          return {
            ...snap,
            content: bounded(
              `Execution ${outcome.snapshot.executionId} is already ${outcome.snapshot.status} and cannot be cancelled. ${outcome.snapshot.summary}`,
            ),
            metadata: {
              ...snap.metadata,
              cancelState: "already_terminal",
            },
          };
        }
        if (outcome.kind === "unconfirmed") {
          return {
            status: "failed",
            content: bounded(
              `Cancellation of ${executionId} was not confirmed: ${outcome.reason}`,
            ),
            externalExecutionId: executionId,
            metadata: { cancelState: "unconfirmed" },
          };
        }
        return {
          status: "failed",
          content: bounded(
            `Cancellation is unsupported: ${outcome.reason}`,
          ),
          externalExecutionId: executionId,
          metadata: { cancelState: "unsupported" },
        };
      } catch (error) {
        return failedTool(error, optionalExecutionId(args));
      }
    },
  };

  const resultTool: RegisteredTool = {
    name: SKILL_RESULT_TOOL_NAME,
    description:
      "Read report pages with direct step output/error. includeContinuation adds the next call (12,000-byte cap).",
    parameters: {
      type: "object",
      properties: {
        executionId: { type: "string" },
        cursor: { type: "string" },
        maxBytes: { type: "integer" },
        includeContinuation: { type: "boolean" },
      },
      required: ["executionId"],
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 10_000,
    handler: async (args, context) => {
      try {
        const executionId = readExecutionId(args);
        const cursor =
          args.cursor === undefined ? undefined : String(args.cursor);
        const requestedBytes = typeof args.maxBytes === "number" ? args.maxBytes : undefined;
        const maxBytes = args.includeContinuation === true
          ? Math.min(requestedBytes ?? INLINE_REPORT_BYTES, INLINE_REPORT_BYTES)
          : requestedBytes;
        const turnId =
          typeof context.turnId === "string" && context.turnId.length > 0
            ? context.turnId
            : null;
        if (turnId !== null && turnId !== lastResultPollTurnId) {
          lastResultPollTurnId = turnId;
          runningResultPolledInTurn.clear();
        }
        if (
          cursor === undefined &&
          turnId !== null &&
          runningResultPolledInTurn.has(executionId)
        ) {
          return {
            status: "failed",
            content: bounded(
              `Execution ${executionId} was already checked as running in this turn; no final report is available yet. Do not poll ${SKILL_RESULT_TOOL_NAME} again; end your turn now with plain text and wait for the automatic completion event.`,
            ),
            externalExecutionId: executionId,
            metadata: { errorCode: "redundant_result_poll" },
          };
        }
        const page = await options.runtime.readResult({
          executionId,
          sessionId: context.sessionId,
          binding: options.adapter.binding,
          ...(cursor === undefined ? {} : { cursor }),
          ...(maxBytes === undefined ? {} : { maxBytes }),
        });
        const stillInFlight =
          page.status === "running" || page.status === "queued";
        if (cursor === undefined && stillInFlight) {
          if (turnId !== null) {
            runningResultPolledInTurn.add(executionId);
          }
          // readResult has checked session and binding. Only show the bounded
          // live summary, never an unfinished report or nested call outputs.
          const current = await options.runtime.getStatus?.(executionId);
          const detail = current?.status === page.status
            ? trimRedundantExecutionPrefix(executionId, page.status, current.summary)
            : "";
          return {
            status: "completed",
            content: bounded(
              `Execution ${executionId} is still ${page.status}; no final report is available yet.${detail ? ` ${detail}` : ""} Do not poll ${SKILL_RESULT_TOOL_NAME} or ${SKILL_STATUS_TOOL_NAME} — end your turn with plain text and wait for the automatic completion event.`,
            ),
            externalExecutionId: executionId,
            metadata: {
              executionStatus: page.status,
              completeness: page.completeness,
              complete: page.complete,
              totalBytes: page.totalBytes,
              byteLength: page.byteLength,
              sha256: page.sha256,
              truncated: page.truncated,
              resultRefs: [...page.resultRefs],
              ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
            },
          };
        }
        if (turnId !== null) {
          runningResultPolledInTurn.delete(executionId);
        }
        return {
          status: "completed",
          content: args.includeContinuation === true && page.cursor !== undefined
            ? `${page.content}\n${nextPageHint(executionId, page.cursor)}`
            : page.content,
          externalExecutionId: executionId,
          metadata: {
            executionStatus: page.status,
            completeness: page.completeness,
            complete: page.complete,
            totalBytes: page.totalBytes,
            byteLength: page.byteLength,
            sha256: page.sha256,
            truncated: page.truncated,
            resultRefs: [...page.resultRefs],
            ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
          },
        };
      } catch (error) {
        return failedTool(error, optionalExecutionId(args));
      }
    },
  };

  return [
    {
      name: SKILL_EXECUTE_TOOL_NAME,
      description:
        "Start one pinned Skill execution. Pass skill (discovered Skill name like domain.action, sk_... handle, or exact SkillRef) and inputs. When multiple already-decided Skills follow back-to-back, use skill__sequence to run 1-16 steps continuously without inter-step turn pauses. Pass replaceActive: true to cancel and replace an in-flight execution.",
      parameters: {
        type: "object",
        properties: {
          skill: {
            description:
              "Skill name, sk_... handle, or exact SkillRef.",
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  namespace: { type: "string" },
                  skillId: { type: "string" },
                  version: { type: "string" },
                  contentHash: { type: "string" },
                },
                required: ["namespace", "skillId", "version", "contentHash"],
                additionalProperties: false,
              },
            ],
          },
          inputs: { type: "object", description: "Skill input object (defaults to {} when omitted)." },
          replaceActive: replaceActiveProperty,
          ...focusRefProperty,
          ...(options.includeThoughtArgument === true
            ? {
                thought: {
                  description: `Optional brief inner thought or intention before executing this action (concise single sentence, <= ${options.thoughtMaxChars ?? 50} chars).`,
                  oneOf: [{ type: "string" }, { type: "null" }],
                },
              }
            : {}),
        },
        required: ["skill"],
        additionalProperties: !advertiseFocusRef,
      },
      category: "capability",
      executionMode: "long_running",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      externalExecutionOwner: "p6",
      timeoutMs: 30_000,
      validateArguments: validateSkillArguments(readSkillStartArguments),
      handler: executionHandler(SKILL_EXECUTE_TOOL_NAME, prepareSingle),
    },
    {
      name: SKILL_SEQUENCE_TOOL_NAME,
      description:
        `Run 1-16 ordered Skills without a model turn between steps. Defaults to onError: '${defaultSequenceOnError}'. ` +
        "onError: 'continue' runs remaining independent steps after a failure, while onError: 'stop' halts dependent chains at the first failure. " +
        'Use {"$from":{"step":"<id>","path":"<field>"}} for prior outputs. A failed step cannot supply inputs. ' +
        "Use when for guards. replaceActive cancels and replaces an in-flight execution.",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "Optional step id (defaults to step_1..step_N); required only when referenced by later $from/when." },
                skill: {
                  oneOf: [
                    { type: "string" },
                    {
                      type: "object",
                      properties: {
                        namespace: { type: "string" },
                        skillId: { type: "string" },
                        version: { type: "string" },
                        contentHash: { type: "string" },
                      },
                      required: ["namespace", "skillId", "version", "contentHash"],
                    },
                  ],
                },
                inputs: { type: "object", description: "Step input object (defaults to {} when omitted)." },
                when: {
                  type: "object",
                  description: 'Prior output guard {"step":"preview","path":"allowed","cmp":"eq","value":true}. False stops the chain. Unknown fails this step in continue mode, otherwise stops.',
                  properties: {
                    step: { type: "string" },
                    path: { type: "string" },
                    cmp: {
                      type: "string",
                      enum: ["eq", "neq", "gt", "gte", "lt", "lte", "exists"],
                    },
                    value: {},
                  },
                  required: ["step", "path", "cmp"],
                },
              },
              required: ["skill"],
            },
          },
          onError: {
            type: "string",
            enum: ["continue", "stop"],
            description:
              defaultSequenceOnError === "continue"
                ? "Error policy across steps: 'continue' (default for this session) executes remaining independent steps and reports succeeded and failed steps together; 'stop' halts at the first failure."
                : "Error policy across steps: 'stop' (default for this session) halts at the first failure; 'continue' executes remaining independent steps and reports succeeded and failed steps together.",
          },
          limits: {
            type: "object",
            description: "Tighter { maxCalls, maxDepth, maxLoopIterations }.",
          },
          replaceActive: replaceActiveProperty,
          ...focusRefProperty,
          ...(options.includeThoughtArgument === true
            ? {
                thought: {
                  description: `Optional brief inner thought or intention before executing this action (concise single sentence, <= ${options.thoughtMaxChars ?? 50} chars).`,
                  oneOf: [{ type: "string" }, { type: "null" }],
                },
              }
            : {}),
        },
        required: ["steps"],
        additionalProperties: !advertiseFocusRef,
      },
      category: "capability",
      executionMode: "long_running",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      externalExecutionOwner: "p6",
      timeoutMs: 30_000,
      validateArguments: validateSkillArguments(readSkillSequenceArguments),
      handler: executionHandler(SKILL_SEQUENCE_TOOL_NAME, prepareSequence),
    },
    statusTool,
    cancelTool,
    resultTool,
  ];
}

function optionalExecutionId(
  args: Record<string, unknown>,
): string | undefined {
  return typeof args.executionId === "string" &&
    args.executionId.length > 0
    ? args.executionId
    : undefined;
}

function readExecutionId(args: Record<string, unknown>): string {
  const executionId = args.executionId;
  if (typeof executionId !== "string" || executionId.length === 0) {
    throw new ExecutionError(
      "invalid_input",
      "executionId must be a non-empty string",
    );
  }
  return executionId;
}
