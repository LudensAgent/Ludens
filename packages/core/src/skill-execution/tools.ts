import { createHash } from "node:crypto";

import type {
  FixedExecutionDescription,
  ResolveResult,
  SequencePlan,
  StaticBudgetGrant,
  TrustedResolveEnvironment,
} from "@ludens/capabilities/resolution";
import type { SkillRef } from "@ludens/capabilities/contracts";
import {
  createExecutionMaterial,
  deriveMaterialRef,
  SkillExecutionError,
  type SkillAdapterPort,
} from "@ludens/execution";
import { ExecutionError } from "@ludens/core/execution/errors.ts";
import { isRecord } from "@ludens/core/protocol/guards.ts";
import { deriveIdempotencyKey } from "@ludens/core/execution/journal.ts";
import { createLongRunningToolHandler } from "@ludens/core/execution/tool-handler.ts";
import type {
  ExecutionRuntime,
  ExecutionSnapshot,
  ExecutionStartRequest,
} from "@ludens/core/execution/types.ts";
import type {
  RegisteredTool,
  ToolArgumentValidator,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";
import {
  canonicalJson,
  readSkillSequenceArguments,
  readSkillStartArguments,
  type SkillSequenceArguments,
  type SkillSequenceStepArguments,
} from "@ludens/core/skill-execution/arguments.ts";
import {
  SKILL_CANCEL_TOOL_NAME,
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
  type SkillExecutionToolOptions,
  type SkillFocusRefObservation,
} from "@ludens/core/skill-execution/types.ts";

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
  if (match !== null) {
    const index = Number(match[1]);
    const step = steps?.[index];
    const rest = match[2];
    const displayPath =
      rest === undefined || rest.length === 0
        ? `steps[${index}]`
        : `steps[${index}].${rest}`;
    return {
      suffix: ` at ${displayPath}: ${first.message}`,
      ...(step === undefined ? {} : { step }),
    };
  }
  return { suffix: ` at ${first.path}: ${first.message}` };
}

/**
 * Read-only Adapter input check before any execution id or material exists.
 * Only a base root can be validated here; a derived root's child inputs are
 * computed during interpretation. A rejection is a synchronous input error
 * and does not reserve an execution.
 */
async function validateAdapterInputs(
  adapter: SkillAdapterPort,
  description: FixedExecutionDescription,
  signal?: AbortSignal,
  inputSignature?: string,
  handles?: SkillExecutionToolOptions["handles"],
): Promise<void> {
  if (adapter.validateInputs === undefined) {
    return;
  }
  const root = description.root;
  const rootNode = description.nodes.find(
    (node) =>
      node.ref.namespace === root.namespace &&
      node.ref.skillId === root.skillId &&
      node.ref.version === root.version &&
      node.ref.contentHash === root.contentHash,
  );
  if (rootNode === undefined) {
    throw new ExecutionError(
      "invalid_input",
      "the fixed execution closure does not contain its root Skill",
    );
  }
  if (rootNode.kind !== "base") {
    return;
  }
  const inputs = description.inputs;
  if (!isRecord(inputs)) {
    return;
  }
  const result = await adapter.validateInputs({
    implementation: {
      registrationId: rootNode.base.registrationId,
      providerRegistrationRevision:
        rootNode.base.providerRegistrationRevision,
      bindingKey: rootNode.base.implementation.bindingKey,
      implementationId: rootNode.base.implementation.implementationId,
      implementationVersion:
        rootNode.base.implementation.implementationVersion,
    },
    inputs,
    ...(signal === undefined ? {} : { signal }),
  });
  if (result.valid) {
    return;
  }
  const first = result.issues[0];
  const skillLabel = formatSkillLabel(root);
  if (inputSignature) {
    handles?.projectSkillRef?.(root, inputSignature, { markUsed: true });
  }
  const sigHint =
    typeof inputSignature === "string" && inputSignature.length > 0
      ? `; expected inputContract: ${inputSignature}`
      : "";
  throw new ExecutionError(
    "invalid_input",
    first === undefined
      ? `the Adapter rejected the Skill inputs for ${skillLabel}${sigHint}`
      : `the Adapter rejected inputs for ${skillLabel} at ${first.path}: ${first.message}${sigHint}`,
    {
      details: {
        issues: result.issues.slice(0, 8),
        skill: skillLabel,
        ...(typeof inputSignature === "string" && inputSignature.length > 0
          ? { inputSignature }
          : {}),
      },
    },
  );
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

function sequencePlanId(args: SkillSequenceArguments): string {
  const digest = createHash("sha256")
    .update(canonicalJson({ steps: args.steps, limits: args.limits }))
    .digest("hex");
  return `seq-${digest.slice(0, 32)}`;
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
    request: Parameters<ExecutionRuntime["start"]>[0],
    ref: SkillRef,
    describe: (
      env: TrustedResolveEnvironment,
    ) => Promise<{
      readonly description: FixedExecutionDescription;
      readonly inputSignature?: string;
    }>,
    signal?: AbortSignal,
  ): Promise<string> => {
    const env = await options.environmentFor({
      sessionId: request.sessionId,
      turnId: request.turnId,
      runId: request.runId,
      toolCallId: request.toolCallId,
      ref,
    });
    const { description, inputSignature } = await describe(env);
    if (!isReadOnlyClosure(description, env)) {
      const inFlight = options.getActiveContinuation?.() ?? null;
      if (inFlight !== null) {
        throw new ExecutionError(
          "resource_busy",
          `your staged continuation ${inFlight.executionId} (${inFlight.skillLabel}) is already running in flight; wait for its automatic completion notification (do not poll ${SKILL_STATUS_TOOL_NAME} or schedule a wakeup merely to wait), or cancel it first with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${inFlight.executionId}" })`,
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
          `execution ${active.executionId}${label} is already running in flight; wait for its automatic completion notification (do not poll ${SKILL_STATUS_TOOL_NAME} or schedule a wakeup merely to wait)${queueHint}, or cancel it first with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${active.executionId}" })`,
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
      return idempotencyKey;
    }
    // A duplicate request reuses the admitted execution; only a new request
    // runs the read-only Adapter check before material and P6 admission.
    await validateAdapterInputs(
      options.adapter,
      description,
      signal,
      inputSignature,
      options.handles,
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
    return idempotencyKey;
  };

  const preparingRuntime = (
    capability: string,
    prepare: (
      request: Parameters<ExecutionRuntime["start"]>[0],
      signal?: AbortSignal,
    ) => Promise<{
      readonly request: Parameters<ExecutionRuntime["start"]>[0];
      readonly idempotencyKey: string;
    }>,
  ): Pick<ExecutionRuntime, "start" | "getStatus"> => ({
    async start(request, access, signal) {
      const prepared = await prepare(request, signal);
      return options.execution.start(
        {
          ...prepared.request,
          capability,
          idempotencyKey: prepared.idempotencyKey,
        },
        access,
        signal,
      );
    },
    getStatus(executionId, access, signal) {
      return options.execution.getStatus(executionId, access, signal);
    },
  });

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

  const prepareSingle = async (
    request: Parameters<ExecutionRuntime["start"]>[0],
    signal?: AbortSignal,
  ): Promise<{
    readonly request: Parameters<ExecutionRuntime["start"]>[0];
    readonly idempotencyKey: string;
  }> => {
    const args = readSkillStartArguments(request.arguments, resolveSkillHandle);
    observeFocusRef(request, SKILL_EXECUTE_TOOL_NAME, args.skill, args.focusRef);
    // Resolve short Session handles once at the tool boundary so P6 journal
    // records, idempotency keys, and durable recovery see canonical SkillRefs.
    const canonicalRequest: Parameters<ExecutionRuntime["start"]>[0] = {
      ...request,
      arguments: {
        skill: args.skill,
        inputs: args.inputs,
      },
    };
    const idempotencyKey = await prepareMaterial(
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
      signal,
    );
    return { request: canonicalRequest, idempotencyKey };
  };

  const prepareSequence = async (
    request: Parameters<ExecutionRuntime["start"]>[0],
    signal?: AbortSignal,
  ): Promise<{
    readonly request: Parameters<ExecutionRuntime["start"]>[0];
    readonly idempotencyKey: string;
  }> => {
    const args = readSkillSequenceArguments(
      request.arguments,
      resolveSkillHandle,
    );
    const first = args.steps[0]!;
    observeFocusRef(request, SKILL_SEQUENCE_TOOL_NAME, first.skill, args.focusRef);
    const rawSteps = request.arguments.steps as readonly Record<
      string,
      unknown
    >[];
    const canonicalRequest: Parameters<ExecutionRuntime["start"]>[0] = {
      ...request,
      arguments: {
        steps: rawSteps.map((step, index) => ({
          ...step,
          skill: args.steps[index]!.skill,
        })),
        ...(args.limits === undefined ? {} : { limits: args.limits }),
      },
    };
    const plan: SequencePlan = {
      planId: sequencePlanId(args),
      steps: args.steps.map((step) => ({
        callId: step.callId,
        ref: step.skill,
        inputs: step.inputs,
        ...(step.condition === undefined
          ? {}
          : { condition: step.condition }),
      })),
    };
    const idempotencyKey = await prepareMaterial(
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
        return { description: resolved.description };
      },
      signal,
    );
    return { request: canonicalRequest, idempotencyKey };
  };

  const execute = createLongRunningToolHandler({
    runtime: preparingRuntime(SKILL_EXECUTE_TOOL_NAME, prepareSingle),
    toolName: SKILL_EXECUTE_TOOL_NAME,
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

  const executeSequence = createLongRunningToolHandler({
    runtime: preparingRuntime(SKILL_SEQUENCE_TOOL_NAME, prepareSequence),
    toolName: SKILL_SEQUENCE_TOOL_NAME,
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
          if (turnId !== null && runningPolledInTurn.has(executionId)) {
            return {
              status: "failed",
              content: bounded(
                `Staged continuation ${executionId} (${inFlight.skillLabel}) was already checked as running in this turn. Do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn now with plain text and wait for the automatic completion event.`,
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
              `Staged continuation ${inFlight.executionId} (${inFlight.skillLabel}) is running in flight. Auto-notified on completion (do not poll ${SKILL_STATUS_TOOL_NAME} again; end your turn now with plain text, or cancel it with ${SKILL_CANCEL_TOOL_NAME}({ executionId: "${inFlight.executionId}" })).`,
            ),
            externalExecutionId: inFlight.executionId,
            metadata: { executionStatus: "running" },
          };
        }
        if (
          options.getActiveContinuation !== undefined &&
          executionId.startsWith("queued_")
        ) {
          return {
            status: "failed",
            content: bounded(
              `Staged continuation ${executionId} is not currently running in flight (it may have already finished, failed, or been cancelled; check your latest event observations instead of polling ${SKILL_STATUS_TOOL_NAME}).`,
            ),
            externalExecutionId: executionId,
            metadata: { errorCode: "continuation_not_in_flight" },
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

  const cancelSettleWaitMs =
    options.cancelSettleWaitMs !== undefined &&
    Number.isFinite(options.cancelSettleWaitMs) &&
    options.cancelSettleWaitMs > 0
      ? Math.min(2_000, Math.floor(options.cancelSettleWaitMs))
      : 0;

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
            return {
              status: "completed",
              content: bounded(
                `Cancellation of staged continuation ${executionId} (${inFlight.skillLabel}) was requested, but the stop is not confirmed.`,
              ),
              externalExecutionId: executionId,
              metadata: { cancelState: "requested" },
            };
          }
        }
        const outcome = await options.execution.cancel(
          executionId,
          { requestId: context.toolCallId, reason: "agent requested" },
          { sessionId: context.sessionId, actor },
          context.signal,
        );
        if (outcome.kind === "requested") {
          if (cancelSettleWaitMs > 0 && !context.signal.aborted) {
            const deadline = Date.now() + cancelSettleWaitMs;
            while (!context.signal.aborted) {
              try {
                const snap = await options.execution.getStatus(
                  executionId,
                  { sessionId: context.sessionId, actor },
                  context.signal,
                );
                if (
                  snap.status === "cancelled" ||
                  snap.status === "completed" ||
                  snap.status === "failed"
                ) {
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
              } catch {
                break;
              }
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                break;
              }
              await new Promise<void>((resolve) => {
                const onAbort = (): void => {
                  clearTimeout(timer);
                  resolve();
                };
                const timer = setTimeout(() => {
                  context.signal.removeEventListener("abort", onAbort);
                  resolve();
                }, Math.min(50, remaining));
                context.signal.addEventListener("abort", onAbort, {
                  once: true,
                });
              });
            }
          }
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
      "Read a bounded page of the stored execution report for one Skill execution, with provenance and truncation information.",
    parameters: {
      type: "object",
      properties: {
        executionId: { type: "string" },
        cursor: {
          type: "string",
          description: "Page cursor from a prior read.",
        },
        maxBytes: { type: "integer" },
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
        const maxBytes =
          typeof args.maxBytes === "number" ? args.maxBytes : undefined;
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
          return {
            status: "completed",
            content: bounded(
              `Execution ${executionId} is still ${page.status}; no final report is available yet. Do not poll ${SKILL_RESULT_TOOL_NAME} or ${SKILL_STATUS_TOOL_NAME} — end your turn with plain text and wait for the automatic completion event.`,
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
          content: page.content,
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
        "Start one pinned Skill execution. Pass skill (discovered Skill name like domain.action, sk_... handle, or exact SkillRef) and inputs. When multiple already-decided Skills follow back-to-back, use skill__sequence to run 1-16 steps continuously without inter-step turn pauses.",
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
          inputs: { type: "object" },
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
        required: ["skill", "inputs"],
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
      handler: execute,
    },
    {
      name: SKILL_SEQUENCE_TOOL_NAME,
      description:
        "Run 1-16 ordered Skills back-to-back in one continuous execution without pausing for an LLM turn between steps (e.g., move -> multiple actions -> move). Stops on failure or false/unknown `when`. Later inputs may reference prior step outputs with {\"$from\":{\"step\":\"<id>\",\"path\":\"<field>\"}}.",
      parameters: {
        type: "object",
        properties: {
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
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
                inputs: { type: "object" },
                when: {
                  type: "object",
                  properties: {
                    step: { type: "string" },
                    path: { type: "string" },
                    cmp: {
                      type: "string",
                      enum: ["eq", "neq", "gt", "gte", "lt", "lte", "exists", "truthy"],
                    },
                    value: {},
                  },
                  required: ["step", "path", "cmp"],
                },
              },
              required: ["id", "skill", "inputs"],
            },
          },
          limits: {
            type: "object",
            description: "Tighter { maxCalls, maxDepth, maxLoopIterations }.",
          },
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
      handler: executeSequence,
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
