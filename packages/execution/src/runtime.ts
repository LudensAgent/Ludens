/**
 * L4 execution runtime.
 *
 * It admits a fixed description against the current trusted Adapter and
 * grant, persists program/budget/report material, performs bounded base
 * operations, and reports facts through its lifecycle subscription. It does
 * not start L7 Runs, create P6 records, or choose goals/strategies.
 *
 * Batch L4-B implements the base-root path. Derived IR interpretation is
 * added by L4-C; the admission and state model are shared.
 */

import { runSkillJs, type JsRunnerOptions } from "@ludensagent/execution/js-runner";
import { createHash } from "node:crypto";

import type {
  FixedExecutionNode,
} from "@ludensagent/capabilities/resolution/fixed-description";
import type {
  AdapterEffectDeclaration,
  AdapterEffectSettleRequest,
  AdapterEnvironmentSnapshot,
  AdapterOperationProgress,
  AdapterOperationResult,
  AdapterOperationStatus,
  BaseSkillImplementation,
  CallOutput,
  ExecutionBudgetState,
  ExecutionCallReport,
  ExecutionCompleteness,
  ExecutionMaterial,
  ExecutionMaterialStore,
  ExecutionOriginRef,
  ExecutionReport,
  PendingOperation,
  EffectEnforcement,
  SkillAdapterPort,
  SkillExecutionCancelOutcome,
  SkillExecutionLifecycleEvent,
  SkillExecutionLifecycleEventType,
  SkillExecutionRuntime,
  SkillExecutionStartInput,
  SkillExecutionStartOutcome,
  SkillExecutionStatus,
  SkillExecutionStatusRecord,
  SkillResultPage,
} from "@ludensagent/execution/contracts";
import {
  EXECUTION_MATERIAL_FORMAT,
  EXECUTION_MATERIAL_SCHEMA_VERSION,
  INTERPRETER_VERSION,
  JS_INTERPRETER_VERSION,
  SUPPORTED_INTERPRETER_VERSIONS,
} from "@ludensagent/execution/contracts";
import type { AdmissionResult } from "@ludensagent/execution/admission";
import {
  admitExecution,
  mergeEffectLimits,
} from "@ludensagent/execution/admission";
import {
  bindingFailure,
  sameEnvironment,
  sameImplementationIdentity,
} from "@ludensagent/execution/adapter";
import {
  accountCall,
  accountLoopIteration,
  createBudgetState,
  observeDepth,
  releaseEffects,
  reservedDeclarations,
  reserveEffects,
  settleEffects,
} from "@ludensagent/execution/budget";
import {
  sameSkillRef,
  skillRefKey,
  verifyFixedDescription,
} from "@ludensagent/execution/description";
import {
  interpretSkillIr,
  remainingUntriedPaths,
  type CallRequest,
  type InterpreterHooks,
  type NodeOutcome,
} from "@ludensagent/execution/interpreter";
import {
  executionFailure,
  isSkillExecutionError,
} from "@ludensagent/execution/errors";
import {
  resultRefFor,
  sequenceSteps,
  serializeReport,
} from "@ludensagent/execution/material-store";

const ROOT_PATH = "root";
const DEFAULT_RESULT_BYTES = 16_384;
const MAX_RESULT_BYTES = 64_000;
const RESULT_CURSOR_VERSION = 1;
/** Recent operation eventIds retained for duplicate detection. */
const MAX_PROGRESS_EVENT_IDS = 64;
/** Byte bound for the lifecycle summary derived from Adapter progress. */
const MAX_PROGRESS_SUMMARY_BYTES = 512;

function boundedProgressSummary(summary: string): string {
  if (Buffer.byteLength(summary, "utf8") <= MAX_PROGRESS_SUMMARY_BYTES) {
    return summary;
  }
  let kept = "";
  let used = 0;
  for (const character of summary) {
    const size = Buffer.byteLength(character, "utf8");
    if (used + size + 3 > MAX_PROGRESS_SUMMARY_BYTES) break;
    kept += character;
    used += size;
  }
  return `${kept}...`;
}
const MAX_RESULT_CURSOR_CHARS = 512;

interface ResultCursor {
  readonly executionKey: string;
  readonly reportHash: string;
  readonly offset: number;
}

/** Keep the cursor bounded regardless of execution-id length. */
function executionKeyFor(executionId: string): string {
  return createHash("sha256").update(executionId, "utf8").digest("hex");
}

/**
 * Opaque page continuation bound to one execution and one report revision.
 * A report update invalidates older cursors instead of letting a reader
 * concatenate pages from different revisions.
 */
function encodeResultCursor(cursor: ResultCursor): string {
  return Buffer.from(
    JSON.stringify({
      version: RESULT_CURSOR_VERSION,
      executionKey: cursor.executionKey,
      reportHash: cursor.reportHash,
      offset: cursor.offset,
    }),
    "utf8",
  ).toString("base64url");
}

function decodeResultCursor(raw: string): ResultCursor | null {
  if (raw.length > MAX_RESULT_CURSOR_CHARS) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const value = parsed as Record<string, unknown>;
  return value.version === RESULT_CURSOR_VERSION &&
    typeof value.executionKey === "string" &&
    typeof value.reportHash === "string" &&
    typeof value.offset === "number" &&
    Number.isInteger(value.offset) &&
    value.offset >= 0
    ? {
        executionKey: value.executionKey,
        reportHash: value.reportHash,
        offset: value.offset,
      }
    : null;
}

/**
 * Choose a page end that never splits a UTF-8 sequence. When the byte window
 * is smaller than one code point, that whole code point is included so the
 * cursor always advances.
 */
function resultPageEnd(
  bytes: Buffer,
  offset: number,
  maxBytes: number,
): number {
  const limit = Math.min(bytes.length, offset + maxBytes);
  if (limit >= bytes.length) {
    return bytes.length;
  }
  let end = limit;
  while (end > offset && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > offset) {
    return end;
  }
  // The window is smaller than one code point: extend to its final byte so
  // the next cursor always moves forward.
  end = limit;
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) {
    end += 1;
  }
  return end;
}

export interface SkillExecutionRuntimeOptions {
  readonly js?: JsRunnerOptions;
  readonly store: ExecutionMaterialStore;
  readonly clock?: () => number;
}

export interface ExecutionMaterialDraft {
  readonly materialRef: string;
  readonly sessionId: string;
  readonly origin: ExecutionOriginRef;
  readonly description: ExecutionMaterial["description"];
  readonly binding: ExecutionMaterial["binding"];
  readonly environment: AdapterEnvironmentSnapshot;
  readonly expectedEffects?: readonly AdapterEffectDeclaration[];
  readonly interpreterVersion?: string;
  readonly clock?: () => number;
}

/**
 * Build the immutable invocation material that must be persisted before P6
 * dispatch. The description is structurally verified here; full admission
 * against the live Adapter happens again in `start`.
 */
export function createExecutionMaterial(
  input: ExecutionMaterialDraft,
): ExecutionMaterial {
  verifyFixedDescription(input.description);
  const root = input.description.nodes.find((node) =>
    sameSkillRef(node.ref, input.description.root),
  );
  const interpreterVersion =
    input.interpreterVersion ??
    (root?.kind === "derived" && root.derived.kind === "js"
      ? JS_INTERPRETER_VERSION
      : INTERPRETER_VERSION);
  const now = input.clock?.() ?? Date.now();
  const report: ExecutionReport = {
    executionId: "",
    materialRef: input.materialRef,
    root: input.description.root,
    descriptionFingerprint: input.description.fingerprint,
    interpreterVersion,
    startedAt: now,
    status: "queued",
    calls: [],
    observedEffects: [],
    expectedEffects: [...(input.expectedEffects ?? [])],
    domainValidations: [],
    budgetRequested: input.description.budget.request,
    budgetGranted: input.description.budget.granted,
    budgetConsumed: createBudgetState(),
    validator: input.description.validator,
    effectEnforcement: "none",
    completeness: "unknown",
    evidenceRefs: [resultRefFor(input.materialRef)],
    untriedPaths: [],
    environment: input.environment,
    binding: input.binding,
  };
  return {
    format: EXECUTION_MATERIAL_FORMAT,
    schemaVersion: EXECUTION_MATERIAL_SCHEMA_VERSION,
    materialRef: input.materialRef,
    executionId: null,
    sessionId: input.sessionId,
    origin: input.origin,
    description: input.description,
    descriptionFingerprint: input.description.fingerprint,
    binding: input.binding,
    environment: input.environment,
    interpreterVersion,
    expectedEffects: [...(input.expectedEffects ?? [])],
    program: {
      phase: "admitted",
      programCounter: [],
      calls: {},
      cancellationRequested: false,
      completedLoopIterations: [],
      trace: [],
    },
    budget: createBudgetState(),
    report,
    version: 0,
    createdAt: now,
    updatedAt: now,
  };
}

function operationIdFor(executionId: string, path: string): string {
  return `op_${createHash("sha256")
    .update(`${executionId}|${path}`)
    .digest("hex")}`;
}

function isTerminalStatus(
  status: SkillExecutionStatus,
): status is "completed" | "failed" | "cancelled" {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "cancelled"
  );
}

/**
 * One Adapter-to-Skill status mapping. An unconfirmed cancellation or an
 * unknown operation is never terminal; a confirmed one keeps its own status.
 */
type OutcomeStatus = "completed" | "failed" | "cancelled" | "unknown";

interface BaseOperationResult {
  readonly outcome: NodeOutcome;
  readonly callOutput?: CallOutput;
  readonly budget: ExecutionBudgetState;
  readonly pendingOperation?: PendingOperation;
}

/**
 * Best-effort Adapter settlement. The operation fact and the L4 ledger are
 * already authoritative, so settlement failure cannot rewrite them.
 */
async function settleAdapterEffects(
  adapter: SkillAdapterPort,
  request: AdapterEffectSettleRequest,
): Promise<void> {
  if (adapter.settleEffect === undefined) {
    return;
  }
  try {
    await adapter.settleEffect(request);
  } catch {
    // Intentionally ignored; execution facts remain authoritative.
  }
}

/**
 * Replace a recovered operation's previously recorded consumed effects with
 * its confirmed effects. The prior call output at the same path is the exact
 * provenance for what that operation contributed to the flat report list.
 */
function replaceObservedEffects(
  observed: readonly AdapterEffectDeclaration[],
  previous: readonly AdapterEffectDeclaration[],
  next: readonly AdapterEffectDeclaration[],
): AdapterEffectDeclaration[] {
  const amounts = new Map<string, number>();
  const accumulate = (
    effects: readonly AdapterEffectDeclaration[],
    sign: 1 | -1,
  ): void => {
    for (const effect of effects) {
      amounts.set(
        effect.effectKey,
        (amounts.get(effect.effectKey) ?? 0) + sign * effect.amount,
      );
    }
  };
  accumulate(observed, 1);
  accumulate(previous, -1);
  accumulate(next, 1);
  return [...amounts].flatMap(([effectKey, amount]) =>
    amount === 0 ? [] : [{ effectKey, amount }],
  );
}

/**
 * Ask the Adapter for a dispatched operation's definitive outcome. Only a
 * known result for the exact requested operation id is accepted; anything
 * else leaves the operation unknown and it is never replayed.
 */
async function lookupDispatchedOperation(
  adapter: SkillAdapterPort,
  operationId: string,
  signal: AbortSignal,
): Promise<AdapterOperationResult | null> {
  const getOperationStatus = adapter.getOperationStatus;
  if (getOperationStatus === undefined) {
    return null;
  }
  try {
    const lookup = await getOperationStatus.call(
      adapter,
      operationId,
      signal,
    );
    if (lookup.status !== "known" || lookup.result === undefined) {
      return null;
    }
    return lookup.result.operationId === operationId
      ? lookup.result
      : null;
  } catch {
    return null;
  }
}

function remainingPathsForPending(
  material: ExecutionMaterial,
  pendingPath: string,
): string[] {
  const rootNode = material.description.nodes.find((node) =>
    sameSkillRef(node.ref, material.description.root),
  );
  if (rootNode?.kind !== "derived" || rootNode.derived.kind === "js") {
    return [];
  }
  return remainingUntriedPaths(
    rootNode.derived.ir,
    pendingPath,
    (callNode) => {
      const target = material.description.nodes.find((node) =>
        sameSkillRef(node.ref, callNode.target),
      );
      return target?.kind === "derived" && target.derived.kind !== "js" ? target.derived.ir : null;
    },
  );
}

function outcomeStatus(result: {
  readonly status: AdapterOperationStatus;
  readonly effectsKnown: boolean;
}): {
  readonly status: OutcomeStatus;
  readonly unknownOutcome: boolean;
} {
  const unknownOutcome =
    result.status === "unknown" ||
    (result.status === "cancelled" && !result.effectsKnown);
  const status: OutcomeStatus = unknownOutcome
    ? "unknown"
    : result.status === "completed"
      ? "completed"
      : result.status === "cancelled"
        ? "cancelled"
        : "failed";
  return { status, unknownOutcome };
}

const MAX_FAILURE_DETAIL_CHARS = 1_200;
const MAX_RUNNING_SUMMARY_CHARS = 1_200;
/** Cap routine completed-step details so outer running wrappers stay compact. */
const MAX_RUNNING_NORMAL_DETAIL_CHARS = 700;
const MAX_OUTCOME_DETAIL_CHARS = 3_200;
const MAX_MULTI_STEP_DETAIL_CHARS = 4_000;
const MAX_OUTCOME_OUTPUT_CHARS = 1_600;
const MAX_OUTCOME_OUTPUT_FIELDS = 24;
const MAX_PRIOR_STEP_SUMMARY_CHARS = 800;
const MAX_FINAL_STEP_SUMMARY_CHARS = 2_400;
const MAX_MULTI_STEP_SHOWN_CALLS = 12;

function boundedText(message: string, maxChars: number): string {
  const detail = message.trim();
  return detail.length <= maxChars
    ? detail
    : `${detail.slice(0, Math.max(0, maxChars - 3))}...`;
}

function boundedFailureDetail(message: string): string {
  return boundedText(message, MAX_FAILURE_DETAIL_CHARS);
}

/**
 * Lifecycle/status keys commonly repeated at the front of large adapter output
 * objects. When a plain-object output exceeds `MAX_OUTCOME_OUTPUT_CHARS`,
 * packing domain fields ahead of these keys keeps concrete outcome facts
 * visible in the inline summary without suppressing any key that fits (and
 * without altering the full `ExecutionMaterial.report.output`).
 */
const OVERFLOW_DEPRIORITIZED_OUTPUT_KEYS: ReadonlySet<string> = new Set([
  "status",
  "accepted",
  "started",
  "observedOutcome",
  "attribution",
  "effectsKnown",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function safeJsonStringify(value: unknown): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    return undefined;
  }
}

function compactVerifiedOutput(
  output: unknown,
  includedSummary = "",
  maxChars = Infinity,
): string {
  if (maxChars < 16 || output === undefined) {
    return "";
  }
  // The payload has its own cap. A step's budget also includes the label and omission note.
  const prefix = "output=";
  const payloadLimit = Math.min(MAX_OUTCOME_OUTPUT_CHARS, maxChars - prefix.length);
  const effectiveOutput =
    isPlainObject(output) &&
    includedSummary.length > 0 &&
    typeof output.summary === "string" &&
    output.summary.trim() === includedSummary
      ? Object.fromEntries(
          Object.entries(output).filter(
            ([key, value]) => key !== "summary" && value !== undefined,
          ),
        )
      : output;
  const raw = safeJsonStringify(effectiveOutput);
  if (raw === undefined || raw === "{}") {
    return "";
  }
  if (raw.length <= payloadLimit) {
    return prefix + raw;
  }
  if (isPlainObject(effectiveOutput)) {
    const definedEntries = Object.entries(effectiveOutput).filter(
      ([, value]) => value !== undefined,
    );
    const primary = definedEntries.filter(
      ([key]) => !OVERFLOW_DEPRIORITIZED_OUTPUT_KEYS.has(key),
    );
    const secondary = definedEntries.filter(([key]) =>
      OVERFLOW_DEPRIORITIZED_OUTPUT_KEYS.has(key),
    );
    const orderedEntries = [...primary, ...secondary];
    const kept: Record<string, unknown> = {};
    let count = 0;
    for (const [key, value] of orderedEntries) {
      const candidate = { ...kept, [key]: value };
      const encoded = safeJsonStringify(candidate);
      if (encoded === undefined || encoded.length > payloadLimit) {
        continue;
      }
      kept[key] = value;
      count += 1;
      if (count >= MAX_OUTCOME_OUTPUT_FIELDS) {
        break;
      }
    }
    if (count > 0) {
      const omitted = orderedEntries.length - count;
      const suffix =
        omitted > 0
          ? ` (+${omitted} ${omitted === 1 ? "field" : "fields"} omitted)`
          : "";
      const compact = prefix + JSON.stringify(kept);
      return compact.length + suffix.length <= maxChars ? compact + suffix : compact;
    }
  }
  return prefix + boundedText(raw, payloadLimit);
}

function verifiedOutcomeOutput(material: ExecutionMaterial): unknown {
  if (material.report.output !== undefined) {
    return material.report.output;
  }
  const lastCall =
    material.report.calls.length > 0
      ? material.report.calls[material.report.calls.length - 1]
      : undefined;
  return lastCall === undefined
    ? undefined
    : material.program.calls[lastCall.path]?.output;
}

function isOptimisticSequenceMaterial(material: ExecutionMaterial): boolean {
  const rootNode = material.description.nodes.find((node) =>
    sameSkillRef(node.ref, material.description.root),
  );
  return (
    rootNode?.kind === "derived" &&
    rootNode.derived.kind !== "js" &&
    rootNode.derived.ir.root.type === "sequence" &&
    rootNode.derived.ir.root.onError === "continue"
  );
}

function formatMultiStepSummaries(
  calls: readonly ExecutionCallReport[],
  maxTotalChars = MAX_MULTI_STEP_DETAIL_CHARS - 64,
): string {
  const shownCalls = calls.slice(0, MAX_MULTI_STEP_SHOWN_CALLS);
  // Keep summary-only lists flexible. Once outputs are packed, a longer
  // neighboring label must not force a second cut through those outputs.
  const hasStepOutputs = shownCalls.some((call) => call.output !== undefined);
  const overflowEntry =
    calls.length > MAX_MULTI_STEP_SHOWN_CALLS
      ? `+${calls.length - MAX_MULTI_STEP_SHOWN_CALLS} more`
      : undefined;
  const entries = shownCalls.map((call, index) => {
    const status = call.status === "unknown" || call.status === "cancelled" ? call.status + " " : "";
    const effects = call.effectsKnown === false ? "(effects unconfirmed) " : "";
    const prefix = `${call.callId}: ${status}${effects}`;
    const share = Math.max(
      0,
      Math.floor(maxTotalChars / shownCalls.length) - prefix.length - 3,
    );
    const callSummary = call.summary.trim();
    let diagnostic = callSummary;
    if (call.error !== undefined) {
      const errMsg = call.error.message.trim();
      diagnostic = errMsg.includes(callSummary)
        ? `${call.error.code}: ${errMsg}`
        : callSummary.includes(errMsg)
          ? `${call.error.code}: ${callSummary}`
          : `${call.error.code}: ${errMsg} · ${callSummary}`;
    }
    const outputBudget = share < 96
      ? 0
      : Math.min(Math.floor(share * 0.45), MAX_OUTCOME_OUTPUT_CHARS);
    let text = diagnostic;
    let output = compactVerifiedOutput(call.output, callSummary, outputBudget);
    const outputCost = output ? output.length + 1 : 0;
    if (hasStepOutputs && diagnostic.length + outputCost > share) {
      if (outputCost <= Math.floor(share * 0.35)) {
        text = boundedText(diagnostic, share - outputCost);
      } else {
        text = boundedText(diagnostic, Math.floor(share * 0.6));
        output = compactVerifiedOutput(
          call.output, callSummary, share - text.length - 1,
        );
      }
    }
    const summary = [text, output].filter(Boolean).join(" ");
    const isFinal = index === shownCalls.length - 1;
    const demand = isFinal
      ? Math.min(summary.length, MAX_FINAL_STEP_SUMMARY_CHARS)
      : summary.length;
    return { prefix, summary, demand };
  });
  const totalItems = entries.length + (overflowEntry === undefined ? 0 : 1);
  const structuralOverhead =
    2 +
    Math.max(0, totalItems - 1) * 2 +
    (overflowEntry?.length ?? 0) +
    entries.reduce((sum, entry) => sum + entry.prefix.length, 0);
  let remainingBudget = Math.max(0, maxTotalChars - structuralOverhead);
  const allocations = entries.map((entry) => entry.demand);
  const totalDemand = allocations.reduce((sum, len) => sum + len, 0);

  if (totalDemand > remainingBudget) {
    let remaining = entries.map((_, index) => index);
    for (;;) {
      const fairShare = Math.floor(remainingBudget / remaining.length);
      const fits = remaining.filter(
        (index) => entries[index]!.demand <= fairShare,
      );
      if (fits.length === 0) {
        break;
      }
      for (const index of fits) {
        remainingBudget -= entries[index]!.demand;
      }
      remaining = remaining.filter(
        (index) => entries[index]!.demand > fairShare,
      );
    }

    const finalIndex = entries.length - 1;
    const fairShare = Math.floor(remainingBudget / remaining.length);
    if (
      remaining.length > 1 &&
      remaining[remaining.length - 1] === finalIndex &&
      fairShare >= MAX_PRIOR_STEP_SUMMARY_CHARS
    ) {
      const priorCount = remaining.length - 1;
      const finalAlloc = Math.min(
        entries[finalIndex]!.demand,
        remainingBudget - priorCount * MAX_PRIOR_STEP_SUMMARY_CHARS,
      );
      allocations[finalIndex] = finalAlloc;
      remainingBudget -= finalAlloc;
      remaining = remaining.slice(0, priorCount);
    }
    const evenShare = Math.floor(remainingBudget / remaining.length);
    for (const index of remaining) {
      allocations[index] = evenShare;
    }
  }

  const shown = entries.map(
    (entry, index) =>
      `${entry.prefix}${boundedText(entry.summary, allocations[index]!)}`,
  );
  if (overflowEntry !== undefined) {
    shown.push(overflowEntry);
  }
  return `[${shown.join("; ")}]`;
}

function verifiedOutcomeDetail(
  material: ExecutionMaterial,
  alreadyMentioned = "",
): string {
  const report = material.report;
  const sequence = sequenceSteps(material);
  const baseCalls = report.calls.filter((call) => call.kind === "base");
  const stepCalls = sequence ?? (baseCalls.length > 0 ? baseCalls : report.calls);
  const lastCall =
    report.calls.length > 0
      ? report.calls[report.calls.length - 1]
      : undefined;
  const lastCallSummary = lastCall === undefined ? "" : lastCall.summary.trim();
  const parts: string[] = [];
  let hasMultiStepDetail = stepCalls.length > 1;
  let includedSummary = "";
  const optimistic = isOptimisticSequenceMaterial(material);

  // P6 accepts at most 2,000 characters including the execution prefix.
  const detailBudget = sequence
    ? Math.max(200, 1_850 - alreadyMentioned.length)
    : MAX_MULTI_STEP_DETAIL_CHARS;
  if (sequence && report.stopReason) {
    const untried = report.untriedPaths;
    if (report.stopReason.startsWith("precondition_")) {
      const root = material.description.nodes.find((node) => sameSkillRef(node.ref, report.root));
      const ir = root?.kind === "derived" && root.derived.kind !== "js" ? root.derived.ir.root : undefined;
      const index = /^root\/steps\[(\d+)\]\/then$/.exec(untried[0] ?? "");
      const guard = ir?.type === "sequence" && index ? ir.steps[Number(index[1])] : undefined;
      let reason = report.stopReason;
      if (guard?.type === "if" && guard.then.type === "call") {
        reason += ` at ${guard.then.callId}`;
        const condition = guard.condition;
        if (condition.op === "compare" && condition.left.type === "ref" &&
            condition.left.source === "call" && condition.right.type === "literal") {
          const ref = condition.left;
          reason += ` when ${ref.callId}.${ref.path.join(".")} ${condition.cmp} ${JSON.stringify(condition.right.value)}`;
        }
      }
      parts.push(`stopped: ${boundedText(reason, 300)}`);
    } else if (report.stopReason !== report.status) {
      parts.push(`stopped: ${report.stopReason}`);
    }
    if (untried.length) parts.push(`untried (${untried.length}): ${untried.slice(0, 3).join(", ")}`);
  }
  const stepBudget = Math.max(0, detailBudget - 64 - parts.join(" | ").length);
  if (report.status === "completed") {
    if (stepCalls.length > 1 || (sequence && stepCalls.length === 1)) {
      parts.push(
        `steps (${stepCalls.length}): ${formatMultiStepSummaries(stepCalls, stepBudget)}`,
      );
    } else if (
      lastCallSummary.length > 0 &&
      !alreadyMentioned.includes(lastCallSummary)
    ) {
      parts.push(lastCallSummary);
      includedSummary = lastCallSummary;
    }
  } else if (sequence || (optimistic && report.status !== "cancelled")) {
    const completedSteps = stepCalls.filter(
      (call) => call.status === "completed" || call.status === "derived",
    );
    const failedSteps = stepCalls.filter(
      (call) => call.status !== "completed" && call.status !== "derived",
    );
    const optimisticBudget = stepBudget;
    const minFailedBudget = Math.floor(detailBudget * 0.6);
    const fullSucceeded =
      completedSteps.length > 0
        ? formatMultiStepSummaries(completedSteps, optimisticBudget)
        : "";
    let failedText = "";
    if (failedSteps.length > 0) {
      hasMultiStepDetail = true;
      const failedBudget =
        completedSteps.length > 0
          ? Math.max(minFailedBudget, optimisticBudget - fullSucceeded.length)
          : optimisticBudget;
      failedText = formatMultiStepSummaries(failedSteps, failedBudget);
      const label = failedSteps.every((step) => step.effectsKnown !== false && (step.status === "failed" || step.status === "rejected"))
        ? "failed" : "not confirmed completed";
      parts.push(`${label} (${failedSteps.length}/${stepCalls.length}): ${failedText}`);
    }
    if (completedSteps.length > 0) {
      hasMultiStepDetail = true;
      const succeededBudget = Math.max(0, optimisticBudget - failedText.length);
      const succeededText =
        fullSucceeded.length <= succeededBudget
          ? fullSucceeded
          : formatMultiStepSummaries(completedSteps, succeededBudget);
      parts.push(
        `succeeded (${completedSteps.length}/${stepCalls.length}): ${succeededText}`,
      );
    }
  } else {
    const completedSteps = stepCalls.filter(
      (call) => call.status === "completed" || call.status === "derived",
    );
    if (completedSteps.length > 0) {
      hasMultiStepDetail = true;
      parts.push(
        `completed ${completedSteps.length} prior step(s) before stopping: ${formatMultiStepSummaries(completedSteps, stepBudget)}`,
      );
    }
    const lastCallCovered =
      lastCall !== undefined && completedSteps.includes(lastCall);
    if (
      !lastCallCovered &&
      lastCallSummary.length > 0 &&
      !alreadyMentioned.includes(lastCallSummary)
    ) {
      parts.push(lastCallSummary);
      includedSummary = lastCallSummary;
    }
  }

  const outputText = compactVerifiedOutput(
    sequence ? undefined : verifiedOutcomeOutput(material),
    includedSummary,
  );
  if (
    outputText.length > 0 &&
    !lastCallSummary.includes(outputText.slice("output=".length))
  ) {
    parts.push(outputText);
  }
  const limit = hasMultiStepDetail || sequence
    ? detailBudget
    : MAX_OUTCOME_DETAIL_CHARS;
  return parts.length === 0
    ? ""
    : boundedText(parts.join(" | "), limit);
}

function hasJsExecutionActivity(material: ExecutionMaterial): boolean {
  const isJsPath = (path: string | undefined): boolean =>
    path !== undefined && (path.includes("/code#") || path.includes("/verify#"));
  return (
    material.program.programCounter.some(isJsPath) ||
    Object.keys(material.program.calls).some(isJsPath) ||
    material.report.calls.some((call) => isJsPath(call.path)) ||
    isJsPath(material.program.pendingOperation?.path)
  );
}

function buildJsInterruptedSummary(
  material: ExecutionMaterial,
  executionId: string,
): string | undefined {
  const root = material.description.nodes.find((node) =>
    sameSkillRef(node.ref, material.description.root),
  );
  const rootIsJs = root?.kind === "derived" && root.derived.kind === "js";
  const jsNodes = material.description.nodes.filter(
    (
      node,
    ): node is Extract<FixedExecutionNode, { kind: "derived" }> & {
      readonly derived: Extract<
        Extract<FixedExecutionNode, { kind: "derived" }>["derived"],
        { kind: "js" }
      >;
    } => node.kind === "derived" && node.derived.kind === "js",
  );
  if (!rootIsJs && (jsNodes.length === 0 || !hasJsExecutionActivity(material))) {
    return undefined;
  }
  const hasVerify = rootIsJs
    ? root.derived.js.verify !== undefined
    : jsNodes.some((node) => node.derived.js.verify !== undefined);
  const label = rootIsJs
    ? `JS skill ${root.ref.skillId}`
    : `Skill ${material.description.root.skillId} (active nested JS skill)`;
  const calls = material.report.calls;
  const entries = calls
    .slice(0, 8)
    .map((call) => `${call.ref.skillId}: ${call.status}`);
  if (calls.length > 8) entries.push(`${calls.length - 8} more`);
  const pending = material.program.pendingOperation;
  const pendingRef =
    pending?.ref ?? calls.find((call) => call.path === pending?.path)?.ref;
  return [
    `${label} (${executionId}) was interrupted by runtime restart and was NOT replayed.`,
    `Recorded calls before interruption: ${calls.length}${entries.length ? " (" + entries.join("; ") + ")" : ""}.`,
    pending?.status === "dispatching"
      ? `Pending operation ${pending.operationId} (${pendingRef?.skillId ?? "unknown skill"}) remains unconfirmed by adapter.`
      : "No unconfirmed pending operation.",
    `Remaining JS code${hasVerify ? " and post-verify" : ""} did not finish; re-observe current state before deciding next step.`,
  ].join(" ");
}

function summaryFor(material: ExecutionMaterial): string {
  const report = material.report;
  if (report.error?.code === "js_interrupted_on_restart") return report.error.message;
  if (report.status === "completed") {
    const detail = verifiedOutcomeDetail(material);
    return detail.length === 0
      ? `Skill execution ${material.executionId ?? ""} completed.`
      : `Skill execution ${material.executionId ?? ""} completed. ${detail}`;
  }
  if (report.status === "failed") {
    // The Adapter's rejection message is the diagnostic the Agent needs to
    // correct its inputs; the code alone ("invalid_input") is not actionable.
    const detail =
      report.error === undefined
        ? ""
        : boundedFailureDetail(report.error.message);
    const base =
      report.error === undefined
        ? `Skill execution ${material.executionId ?? ""} failed.`
        : `Skill execution ${material.executionId ?? ""} failed: ${
            report.error.code
          }${detail.length === 0 ? "" : `: ${detail}`}.`;
    const outcome = verifiedOutcomeDetail(material, base);
    return outcome.length === 0 ? base : `${base} ${outcome}`;
  }
  if (report.status === "cancelled") {
    const detail = verifiedOutcomeDetail(material);
    return detail.length === 0
      ? `Skill execution ${material.executionId ?? ""} was cancelled.`
      : `Skill execution ${material.executionId ?? ""} was cancelled. ${detail}`;
  }
  if (report.status === "unknown") {
    const detail =
      report.error === undefined
        ? ""
        : boundedFailureDetail(report.error.message);
    const base =
      report.error === undefined
        ? `Skill execution ${material.executionId ?? ""} outcome is unknown.`
        : `Skill execution ${material.executionId ?? ""} outcome is unknown: ${
            report.error.code
          }${detail.length === 0 ? "" : `: ${detail}`}.`;
    const outcome = verifiedOutcomeDetail(material, base);
    return outcome.length === 0 ? base : `${base} ${outcome}`;
  }
  const running = `Skill execution ${material.executionId ?? ""} is ${report.status}.`;
  const steps = sequenceSteps(material);
  if (!steps?.length) return running;
  // Leave room for every direct step's id and status even when individual
  // summaries are long. Do not expose nested calls or raw output payloads.
  const prefix = `${running} Step receipts so far: `;
  const separator = " | ";
  const entries = steps.map((step) => {
    const status = step.effectsKnown === false
      ? `${step.status} (effects unconfirmed)`
      : step.status;
    const label = `${step.callId} ${status}`;
    const detail = (step.error ? `${step.error.code}: ${step.error.message}` : step.summary).trim();
    const priority = step.error !== undefined || step.effectsKnown === false
      || step.status === "failed" || step.status === "rejected" || step.status === "unknown";
    return { label, detail, priority };
  });
  const overhead = prefix.length + separator.length * (entries.length - 1)
    + entries.reduce((sum, entry) => sum + entry.label.length + (entry.detail ? 2 : 0), 0);
  const budget = Math.max(0, MAX_RUNNING_SUMMARY_CHARS - overhead);
  const allocate = (group: typeof entries, available: number) => {
    let used = 0;
    // Short entries spend only their demand. Sort each group, leaving receipt order intact.
    group.sort((a, b) => a.detail.length - b.detail.length).forEach((entry, index) => {
      const share = Math.ceil((available - used) / (group.length - index));
      if (entry.detail.length > share) {
        entry.detail = share > 1 ? `${entry.detail.slice(0, share - 1).trimEnd()}…` : "";
      }
      used += entry.detail.length;
    });
    return used;
  };
  // Reserve 60% for diagnostics, returning unused space in either direction.
  const normal = entries.filter((entry) => !entry.priority);
  const normalDemand = Math.min(
    MAX_RUNNING_NORMAL_DETAIL_CHARS,
    normal.reduce((sum, entry) => sum + entry.detail.length, 0),
  );
  const priorityBudget = Math.max(Math.ceil(budget * 0.6), budget - normalDemand);
  const used = allocate(entries.filter((entry) => entry.priority), priorityBudget);
  allocate(normal, Math.min(budget - used, MAX_RUNNING_NORMAL_DETAIL_CHARS));
  const summary = prefix + entries.map(({ label, detail }) => detail ? `${label}: ${detail}` : label).join(separator);
  return boundedText(summary, MAX_RUNNING_SUMMARY_CHARS);
}

function eventTypeFor(
  status: SkillExecutionStatus,
): SkillExecutionLifecycleEventType {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "unknown":
    case "running":
    case "queued":
      return status === "unknown" ? "important_event" : "progress";
  }
}

function resultRefsFor(material: ExecutionMaterial): readonly string[] {
  return [resultRefFor(material.materialRef)];
}

function effectBoundaryUnknown(material: ExecutionMaterial): boolean {
  return Object.values(material.program.calls).some(
    (call) => call.effectsKnown === false,
  );
}

/**
 * One completeness rule for failed, unknown, and cancelled outcomes. An
 * unknown boundary or no recorded result cannot claim partial progress.
 */
function failureCompleteness(
  material: ExecutionMaterial,
  status: Exclude<OutcomeStatus, "completed">,
): ExecutionCompleteness {
  return status === "unknown" ||
    effectBoundaryUnknown(material) ||
    material.report.calls.length === 0
    ? "unknown"
    : "partial";
}

function outcomeFromCallOutput(memo: CallOutput): NodeOutcome {
  if (memo.status === "completed" || memo.status === "derived") {
    return {
      status: "completed",
      ...(memo.output === undefined ? {} : { output: memo.output }),
    };
  }
  return {
    status:
      memo.status === "cancelled"
        ? "cancelled"
        : memo.status === "unknown"
          ? "unknown"
          : "failed",
    code: memo.error?.code ?? "operation_recovered",
    message: memo.error?.message ?? memo.summary,
  };
}

function errorFor(
  error: unknown,
): { code: string; message: string } {
  if (isSkillExecutionError(error)) {
    return { code: error.code, message: error.message };
  }
  return {
    code: "interpreter_failure",
    message: error instanceof Error ? error.message : "unknown failure",
  };
}

function isSettledUnknownMaterial(material: ExecutionMaterial): boolean {
  return (
    material.report.status === "unknown" &&
    (material.report.endedAt !== undefined ||
      material.program.phase === "unknown")
  );
}

function statusRecord(
  material: ExecutionMaterial,
): SkillExecutionStatusRecord {
  const report = material.report;
  return {
    executionId: material.executionId ?? "",
    status: report.status,
    summary: summaryFor(material),
    updatedAt: material.updatedAt,
    resultRefs: resultRefsFor(material),
    completeness: report.completeness,
    ...(isSettledUnknownMaterial(material) ? { settled: true } : {}),
    ...(report.error === undefined ? {} : { error: report.error }),
  };
}

interface ActiveExecution {
  readonly executionId: string;
  readonly materialRef: string;
  material: ExecutionMaterial;
  readonly controller: AbortController;
  task?: Promise<void>;
  lock: Promise<void>;
}

export function createSkillExecutionRuntime(
  options: SkillExecutionRuntimeOptions,
): SkillExecutionRuntime {
  const store = options.store;
  const clock = options.clock ?? (() => Date.now());
  const active = new Map<string, ActiveExecution>();
  const startedInInstance = new Set<string>();
  const starting = new Map<
    string,
    Promise<SkillExecutionStartOutcome>
  >();
  const listeners = new Set<
    (event: SkillExecutionLifecycleEvent) => void
  >();
  let shutDown = false;

  const notify = (event: SkillExecutionLifecycleEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // A lifecycle observer must not break execution.
      }
    }
  };

  /** Execution-level progress order, separate from Adapter operation sequence. */
  const progressRevisions = new Map<string, number>();

  const emit = (material: ExecutionMaterial): void => {
    const event: SkillExecutionLifecycleEvent = {
      eventId: `${material.executionId ?? material.materialRef}:${material.version}:${material.report.status}`,
      executionId: material.executionId ?? "",
      revision: material.version,
      occurredAt: material.updatedAt,
      type: eventTypeFor(material.report.status),
      summary: summaryFor(material),
      status: material.report.status,
      resultRefs: resultRefsFor(material),
      ...(isSettledUnknownMaterial(material) ? { settled: true } : {}),
      ...(material.report.error === undefined
        ? {}
        : { error: material.report.error }),
    };
    notify(event);
  };

  const withRecordLock = <T>(
    record: ActiveExecution,
    task: () => Promise<T>,
  ): Promise<T> => {
    const run = record.lock.then(task, task);
    record.lock = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  /**
   * Persist a derived material snapshot. The projection must leave identity
   * fields untouched; this function owns version and updatedAt.
   */
  const mutate = (
    record: ActiveExecution,
    project: (material: ExecutionMaterial) => ExecutionMaterial,
  ): Promise<void> =>
    withRecordLock(record, async () => {
      const next = project(record.material);
      if (next === record.material) {
        return;
      }
      const persisted: ExecutionMaterial = {
        ...next,
        version: record.material.version + 1,
        updatedAt: clock(),
      };
      await store.update(persisted, record.material.version);
      record.material = persisted;
      emit(persisted);
    });

  const loadMaterial = async (
    executionId: string,
    materialRef?: string,
  ): Promise<ExecutionMaterial | null> => {
    if (materialRef !== undefined) {
      const byRef = await store.get(materialRef);
      if (byRef !== null) {
        return byRef;
      }
    }
    return store.findByExecutionId(executionId);
  };

  /**
   * Query the Adapter for a previously dispatched operation and fold the
   * confirmed fact into the material. Returning null means the outcome cannot
   * be confirmed and the operation must stay unknown rather than replay.
   * A confirmed nested result is folded into the program and the IR walk is
   * resumed; only a confirmed base root, or an unconfirmable operation, ends
   * the execution here.
   */
  const reconcilePending = async (
    material: ExecutionMaterial,
    input: SkillExecutionStartInput,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: "outcome"; readonly outcome: SkillExecutionStartOutcome }
    | { readonly kind: "resume"; readonly material: ExecutionMaterial }
    | null
  > => {
    const pending = material.program.pendingOperation;
    if (pending === undefined || pending.status !== "dispatching") {
      // A prepared operation was never dispatched, so the Adapter has no
      // authoritative result for it; it is retried, not reconciled.
      return null;
    }
    // A dispatched operation belongs to the environment snapshot recorded in
    // the material. Reconciliation must not settle it against a different
    // Adapter environment: the lookup may reuse the Adapter's durable ledger,
    // but the result is only meaningful in the environment that dispatched it.
    let environment: AdapterEnvironmentSnapshot;
    try {
      environment = await input.adapter.getEnvironment(signal);
    } catch {
      return {
        kind: "outcome",
        outcome: {
          kind: "rejected",
          executionId: input.executionId,
          code: "adapter_unavailable",
          reason: "the Adapter environment is unavailable during reconciliation",
        },
      };
    }
    if (!sameEnvironment(environment, material.environment)) {
      return {
        kind: "outcome",
        outcome: {
          kind: "rejected",
          executionId: input.executionId,
          code: "stale_environment",
          reason:
            "the Adapter environment no longer matches the invocation snapshot",
        },
      };
    }
    const result = await lookupDispatchedOperation(
      input.adapter,
      pending.operationId,
      signal,
    );
    if (result === null) {
      return null;
    }
    const { status, unknownOutcome } = outcomeStatus(result);
    const needsReconciliation = unknownOutcome || !result.effectsKnown;
    const rootNode = material.description.nodes.find((node) =>
      sameSkillRef(node.ref, material.description.root),
    );
    const root = rootNode?.ref ?? material.description.root;
    const priorReport = material.report.calls.find(
      (call) => call.path === pending.path,
    );
    const alreadyReported = priorReport !== undefined;
    // An older checkpoint may lack the persisted identity, but a call report
    // recorded during the original run still carries it.
    const ref = pending.ref ?? priorReport?.ref ?? root;
    const callId = pending.callId ?? priorReport?.callId ?? pending.path;
    // A derived root must continue walking its IR after the pending nested
    // call is reconciled. Only a base root is finished by this operation.
    const resumesIr = !needsReconciliation && rootNode?.kind === "derived";
    // An unconfirmed boundary leaves the derived execution unfinished: the
    // remaining IR cannot run and the call cannot be confirmed complete. Park
    // it as unknown even when the Adapter reports the operation completed.
    const parksDerivedExecution =
      !unknownOutcome &&
      needsReconciliation &&
      rootNode?.kind === "derived";
    const reportStatus = parksDerivedExecution ? "unknown" : status;
    const reserved = reservedDeclarations(material.budget);
    let budget = material.budget;
    if (!unknownOutcome && result.effectsKnown) {
      budget =
        result.status === "rejected"
          ? releaseEffects(budget, reserved)
          : settleEffects(budget, reserved, result.consumedEffects);
      if (result.status !== "rejected") {
        await settleAdapterEffects(input.adapter, {
          operationId: pending.operationId,
          reserved,
          consumed: result.consumedEffects,
          outcome: result.status,
        });
      }
    }
    const callOutput: CallOutput = {
      path: pending.path,
      callId,
      ref,
      status: result.status,
      ...(result.output === undefined ? {} : { output: result.output }),
      summary: result.summary,
      observedAt: result.observedAt,
      evidence: [...result.evidence],
      consumedEffects: [...result.consumedEffects],
      effectsKnown: result.effectsKnown,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
    const callReport: ExecutionCallReport = {
      path: pending.path,
      callId,
      ref,
      kind: "base",
      ...(priorReport?.inputs === undefined ? {} : { inputs: priorReport.inputs }),
      status: result.status,
      operationId: pending.operationId,
      summary: result.summary,
      observedAt: result.observedAt,
      evidence: [...result.evidence],
      consumedEffects: [...result.consumedEffects],
    };
    const confirmed = !needsReconciliation;
    // A confirmed lookup supersedes an earlier unknown record for the same
    // call; an unconfirmed one must not rewrite the recorded evidence.
    const calls = !alreadyReported
      ? [...material.report.calls, callReport]
      : confirmed
        ? material.report.calls.map((call) =>
            call.path === pending.path ? callReport : call,
          )
        : material.report.calls;
    const priorConsumedEffects =
      material.program.calls[pending.path]?.consumedEffects ?? [];
    const observedEffects = !alreadyReported
      ? [...material.report.observedEffects, ...result.consumedEffects]
      : confirmed
        ? replaceObservedEffects(
            material.report.observedEffects,
            priorConsumedEffects,
            result.consumedEffects,
          )
        : material.report.observedEffects;
    // An unconfirmed lookup must not rewrite the call output that the report
    // already reflects; only a confirmed result supersedes it.
    const reconciledCalls =
      alreadyReported && !confirmed
        ? material.program.calls
        : {
            ...material.program.calls,
            [pending.path]: callOutput,
          };
    const boundaryUnknown = Object.values(reconciledCalls).some(
      (call) => call.effectsKnown === false,
    );
    if (resumesIr) {
      const resumed: ExecutionMaterial = {
        ...material,
        executionId: input.executionId,
        program: {
          ...material.program,
          phase: "running",
          calls: reconciledCalls,
          pendingOperation: undefined,
        },
        budget,
        report: {
          ...material.report,
          executionId: input.executionId,
          // A previously parked unknown report must not keep its terminal
          // error, stop reason, or end time once the operation is confirmed
          // and the IR walk resumes.
          status: "running",
          error: undefined,
          stopReason: undefined,
          endedAt: undefined,
          calls,
          observedEffects,
          budgetConsumed: budget,
          completeness: "unknown",
        },
        version: material.version + 1,
        updatedAt: clock(),
      };
      try {
        await store.update(resumed, material.version);
      } catch {
        return null;
      }
      return { kind: "resume", material: resumed };
    }
    const next: ExecutionMaterial = {
      ...material,
      executionId: input.executionId,
      program: {
        ...material.program,
        phase: reportStatus,
        calls: reconciledCalls,
        ...(needsReconciliation
          ? { pendingOperation: pending }
          : { pendingOperation: undefined }),
      },
      budget,
      report: {
        ...material.report,
        executionId: input.executionId,
        status: reportStatus,
        ...(unknownOutcome || parksDerivedExecution
          ? {
              error: {
                code: "operation_unknown",
                message: parksDerivedExecution
                  ? "the Adapter operation's effect boundary is unconfirmed"
                  : result.summary,
              },
              stopReason: "unknown_side_effect_pending_reconciliation",
            }
          : status === "completed"
            ? {
                error: undefined,
                ...(boundaryUnknown || !result.effectsKnown
                  ? { stopReason: "effect_boundary_unknown" }
                  : { stopReason: undefined }),
              }
            : {
                error: {
                  code: result.error?.code ?? "operation_failed",
                  message: result.error?.message ?? result.summary,
                },
                stopReason: "adapter_reconciled",
              }),
        ...(unknownOutcome || parksDerivedExecution
          ? { endedAt: undefined }
          : { endedAt: clock() }),
        calls,
        observedEffects,
        budgetConsumed: budget,
        completeness:
          needsReconciliation || boundaryUnknown
            ? "unknown"
            : status === "completed"
              ? "complete"
              : "partial",
        untriedPaths:
          parksDerivedExecution &&
          material.report.untriedPaths.length === 0
            ? remainingPathsForPending(material, pending.path)
            : material.report.untriedPaths,
      },
      version: material.version + 1,
      updatedAt: clock(),
    };
    try {
      await store.update(next, material.version);
    } catch {
      return null;
    }
    if (rootNode?.kind === "derived" && rootNode.derived.kind === "js") return { kind: "resume", material: next };
    return {
      kind: "outcome",
      outcome: {
        kind: "accepted",
        executionId: input.executionId,
        status: reportStatus,
        summary: summaryFor(next),
        ...(reportStatus === "unknown" ? { settled: true } : {}),
        ...(next.report.error === undefined
          ? {}
          : { error: next.report.error }),
      },
    };
  };

  const finish = async (
    record: ActiveExecution,
    outcome: {
      readonly status: OutcomeStatus;
      readonly summary: string;
      readonly error?: { code: string; message: string };
      readonly stopReason?: string;
      readonly output?: unknown;
      readonly jsLogs?: readonly string[];
      readonly budget: ExecutionMaterial["budget"];
      readonly completeness: ExecutionMaterial["report"]["completeness"];
      readonly untriedPaths?: readonly string[];
      readonly pendingOperation?: ExecutionMaterial["program"]["pendingOperation"];
    },
  ): Promise<void> => {
    await mutate(record, (material) => ({
      ...material,
      program: {
        ...material.program,
        phase: outcome.status,
        ...(outcome.pendingOperation === undefined
          ? { pendingOperation: undefined }
          : { pendingOperation: outcome.pendingOperation }),
      },
      budget: outcome.budget,
      report: {
        ...material.report,
        endedAt: clock(),
        ...(outcome.jsLogs?.length ? {jsLogs: outcome.jsLogs} : {}),
        status: outcome.status,
        ...(outcome.stopReason === undefined
          ? {}
          : { stopReason: outcome.stopReason }),
        ...(outcome.error === undefined
          ? { error: undefined }
          : { error: outcome.error }),
        ...(outcome.output === undefined
          ? {}
          : { output: outcome.output }),
        budgetConsumed: outcome.budget,
        completeness: outcome.completeness,
        untriedPaths:
          outcome.untriedPaths ?? material.report.untriedPaths,
      },
    }));
  };

  const descriptionInputs = (
    record: ActiveExecution,
  ): Readonly<Record<string, unknown>> => {
    const raw = record.material.description.inputs;
    return typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Readonly<Record<string, unknown>>)
      : {};
  };

  const recordCallEvidence = async (
    record: ActiveExecution,
    callOutput: CallOutput,
    callReport: ExecutionCallReport,
    observedEffects: readonly AdapterEffectDeclaration[],
    domainValidations: ExecutionReport["domainValidations"],
    budget: ExecutionBudgetState,
    effectEnforcement: EffectEnforcement,
    pendingOperation: PendingOperation | undefined,
  ): Promise<void> => {
    await mutate(record, (current) => {
      const alreadyReported = current.report.calls.some(
        (call) => call.path === callReport.path,
      );
      return {
        ...current,
        budget,
        program: {
          ...current.program,
          calls: {
            ...current.program.calls,
            [callOutput.path]: callOutput,
          },
          ...(pendingOperation === undefined
            ? { pendingOperation: undefined }
            : { pendingOperation }),
        },
        report: {
          ...current.report,
          effectEnforcement,
          budgetConsumed: budget,
          calls: alreadyReported
            ? current.report.calls
            : [...current.report.calls, callReport],
          observedEffects: alreadyReported
            ? current.report.observedEffects
            : [...current.report.observedEffects, ...observedEffects],
          domainValidations,
        },
      };
    });
  };

  /**
   * Execute exactly one base operation. The caller owns IR-level call and
   * depth accounting; this function owns authorization, effect reservation,
   * dispatch evidence, settlement, and memoizable call output.
   */
  const runBaseOperation = async (
    record: ActiveExecution,
    node: Extract<FixedExecutionNode, { kind: "base" }>,
    inputs: Readonly<Record<string, unknown>>,
    path: string,
    callId: string,
    depth: number,
    chargeCallBudget: boolean,
    admission: AdmissionResult,
    input: SkillExecutionStartInput,
    signal: AbortSignal,
    readOnly = false,
  ): Promise<BaseOperationResult> => {
    // Admission fails closed unless every base node has an exact binding.
    const implementation = admission.implementations.get(
      skillRefKey(node.ref),
    ) as BaseSkillImplementation;

    await mutate(record, (current) => ({
      ...current,
      program: {
        ...current.program,
        phase: "running",
        programCounter: [path],
      },
      report: { ...current.report, status: "running" },
    }));
    if (signal.aborted || record.material.program.cancellationRequested) {
      return {
        outcome: {
          status: "cancelled",
          code: "cancelled",
          message: "execution was cancelled before dispatch",
        },
        budget: record.material.budget,
      };
    }

    const declaredEffects =
      implementation.declareEffects === undefined
        ? []
        : implementation.declareEffects(inputs);
    if (
      readOnly &&
      (implementation.readOnly !== true || declaredEffects.length > 0)
    ) {
      return {
        outcome: {
          status: "failed",
          code: "verify_write_denied",
          message: "verify phase permits only read-only zero-effect calls",
        },
        budget: record.material.budget,
      };
    }
    const operationId = operationIdFor(record.executionId, path);
    // A persisted `prepared` checkpoint means the operation was reserved and
    // counted but never invoked. The retry keeps its persisted call charge
    // and revalidates the reservation under the current grants.
    const pendingBefore = record.material.program.pendingOperation;
    if (
      pendingBefore !== undefined &&
      pendingBefore.status === "prepared" &&
      (pendingBefore.operationId !== operationId ||
        !sameImplementationIdentity(
          pendingBefore.implementation,
          implementation.identity,
        ))
    ) {
      // Keep the persisted reservation: the mismatch is an audit signal, not
      // a confirmed no-side-effect retry.
      return {
        outcome: {
          status: "failed",
          code: "material_conflict",
          message: "the prepared operation identity does not match the retry",
        },
        budget: record.material.budget,
      };
    }
    const resumesPrepared =
      pendingBefore !== undefined &&
      pendingBefore.status === "prepared" &&
      pendingBefore.operationId === operationId;
    /** Release the Adapter side of a never-invoked prepared operation. */
    const settlePreparedAdapterReservation = async (): Promise<void> => {
      if (
        !resumesPrepared ||
        record.material.report.effectEnforcement !== "strict"
      ) {
        return;
      }
      await settleAdapterEffects(input.adapter, {
        operationId,
        reserved: declaredEffects,
        consumed: [],
        outcome: "failed",
      });
    };

    const grantAuthority = admission.grantAuthority;
    let effectiveLimits = admission.effectLimits;
    const decision = await grantAuthority.check(
      {
        sessionId: record.material.sessionId,
        grantRef: record.material.description.authorization.grantRef,
        root: record.material.description.root,
        requiredNamespaces:
          record.material.description.authorization.requiredNamespaces,
        operation: {
          implementation: implementation.identity,
          namespace: node.ref.namespace,
          inputs,
        },
      },
      signal,
    );
    if (!decision.allowed) {
      await settlePreparedAdapterReservation();
      return {
        outcome: {
          status: "failed",
          code: "permission_denied",
          message: decision.reason,
        },
        budget: resumesPrepared
          ? releaseEffects(record.material.budget, declaredEffects)
          : record.material.budget,
      };
    }
    if (!decision.allowedNamespaces.includes(node.ref.namespace)) {
      await settlePreparedAdapterReservation();
      return {
        outcome: {
          status: "failed",
          code: "permission_denied",
          message: `the action namespace ${node.ref.namespace} is no longer granted`,
        },
        budget: resumesPrepared
          ? releaseEffects(record.material.budget, declaredEffects)
          : record.material.budget,
      };
    }
    if (decision.effectLimits !== undefined) {
      effectiveLimits = mergeEffectLimits(
        decision.effectLimits,
        effectiveLimits,
      );
    }

    let budget = record.material.budget;
    if (resumesPrepared) {
      // Reuse the persisted reservation but revalidate it under the current
      // grant limits: a narrowed cap must still block the retry.
      budget = releaseEffects(budget, declaredEffects);
    }
    try {
      budget = reserveEffects(budget, declaredEffects, effectiveLimits);
    } catch (error) {
      const failure = errorFor(error);
      await settlePreparedAdapterReservation();
      return {
        outcome: {
          status: "failed",
          code: failure.code,
          message: failure.message,
        },
        budget,
      };
    }

    let effectEnforcement: EffectEnforcement =
      declaredEffects.length === 0 ? "none" : "estimated";
    if (
      input.adapter.reserveEffect !== undefined &&
      declaredEffects.length > 0
    ) {
      let reply;
      try {
        reply = await input.adapter.reserveEffect({
          operationId,
          implementation: implementation.identity,
          effects: declaredEffects,
          signal,
        });
      } catch {
        await settlePreparedAdapterReservation();
        return {
          outcome: {
            status: "failed",
            code: "adapter_unavailable",
            message: "the Adapter effect reservation is unavailable",
          },
          budget: releaseEffects(budget, declaredEffects),
        };
      }
      if (reply.kind === "rejected") {
        await settlePreparedAdapterReservation();
        return {
          outcome: {
            status: "failed",
            code: "effect_budget_exhausted",
            message: reply.reason,
          },
          budget: releaseEffects(budget, declaredEffects),
        };
      }
      effectEnforcement =
        reply.kind === "reserved" ? "strict" : "estimated";
    }

    if (signal.aborted || record.material.program.cancellationRequested) {
      await settleAdapterEffects(input.adapter, {
        operationId,
        reserved: declaredEffects,
        consumed: [],
        outcome: "cancelled",
      });
      return {
        outcome: {
          status: "cancelled",
          code: "cancelled",
          message: "execution was cancelled before dispatch",
        },
        budget: releaseEffects(budget, declaredEffects),
      };
    }
    // Count the call only once dispatch is certain: a denied, unreserved, or
    // cancelled operation must not appear as an executed call. A base root is
    // recorded but not charged against the zero IR call-site budget. A
    // prepared retry already carries its persisted call charge.
    if (!resumesPrepared) {
      try {
        budget = chargeCallBudget
          ? observeDepth(
              accountCall(
                budget,
                record.material.description.budget.granted,
              ),
              depth,
              record.material.description.budget.granted,
            )
          : { ...budget, calls: budget.calls + 1 };
      } catch (error) {
        const failure = errorFor(error);
        await settleAdapterEffects(input.adapter, {
          operationId,
          reserved: declaredEffects,
          consumed: [],
          outcome: "failed",
        });
        return {
          outcome: {
            status: "failed",
            code: failure.code,
            message: failure.message,
          },
          budget: releaseEffects(budget, declaredEffects),
        };
      }
    }

    await mutate(record, (current) => ({
      ...current,
      budget,
      report: { ...current.report, effectEnforcement },
      program: {
        ...current.program,
        pendingOperation: {
          path,
          callId,
          operationId,
          implementation: implementation.identity,
          ref: node.ref,
          status: "prepared",
          preparedAt: clock(),
        },
      },
    }));
    await mutate(record, (current) => ({
      ...current,
      program: {
        ...current.program,
        pendingOperation: {
          path,
          callId,
          operationId,
          implementation: implementation.identity,
          ref: node.ref,
          status: "dispatching",
          preparedAt: current.program.pendingOperation?.preparedAt ?? clock(),
        },
      },
    }));

    let lastProgressSequence = 0;
    // Bounded duplicate window: sequence monotonicity already rejects stale
    // events, so only a small recent window of eventIds needs retention.
    const seenProgress = new Set<string>();
    const seenProgressOrder: string[] = [];
    const onProgress = (event: AdapterOperationProgress): void => {
      if (event.operationId !== operationId) return;
      if (
        event.environmentRevision !==
        record.material.environment.environmentRevision
      ) {
        return;
      }
      if (
        event.sequence <= lastProgressSequence ||
        seenProgress.has(event.eventId)
      ) {
        return;
      }
      if (
        event.fraction !== undefined &&
        (!Number.isFinite(event.fraction) ||
          event.fraction < 0 ||
          event.fraction > 1)
      ) {
        return;
      }
      if (
        event.important !== undefined &&
        typeof event.important !== "boolean"
      ) {
        return;
      }
      lastProgressSequence = event.sequence;
      seenProgress.add(event.eventId);
      seenProgressOrder.push(event.eventId);
      if (seenProgressOrder.length > MAX_PROGRESS_EVENT_IDS) {
        const oldest = seenProgressOrder.shift();
        if (oldest !== undefined) seenProgress.delete(oldest);
      }
      // The durable material version is the floor so a process restart
      // cannot make execution progress revisions regress below what P6
      // already persisted; the in-memory counter orders events that do
      // not mutate the material.
      const revision = Math.max(
        record.material.version + 1,
        (progressRevisions.get(record.executionId) ?? 0) + 1,
      );
      progressRevisions.set(record.executionId, revision);
      // Only ordinary progress events may carry progress evidence; an
      // important milestone is a standalone notice, so it keeps just the
      // bounded summary and execution identity.
      const important = event.important === true;
      notify({
        eventId: `progress:${record.executionId}:${event.eventId}`,
        executionId: record.executionId,
        revision,
        occurredAt: event.occurredAt,
        type: important ? "important_event" : "progress",
        summary: boundedProgressSummary(event.summary),
        status: record.material.report.status,
        resultRefs: resultRefsFor(record.material),
        ...(important
          ? {}
          : {
              progress: {
                operationId,
                callId,
                path,
                operationSequence: event.sequence,
                operationEventId: event.eventId,
                environmentRevision: event.environmentRevision,
                ...(event.stage === undefined
                  ? {}
                  : { stage: event.stage }),
                ...(event.fraction === undefined
                  ? {}
                  : { fraction: event.fraction }),
              },
            }),
      });
    };

    // Progress is optional assistance. A subscription failure must not stop
    // (or replay) an operation that is already durably dispatching.
    let unsubscribeProgress: (() => void) | undefined;
    try {
      unsubscribeProgress = input.adapter.subscribeOperationProgress?.(
        operationId,
        onProgress,
      );
    } catch {
      unsubscribeProgress = undefined;
    }
    const releaseProgress = (): void => {
      try {
        unsubscribeProgress?.();
      } catch {
        // Unsubscribe is diagnostic-only and must not change the outcome.
      }
    };

    let result: AdapterOperationResult;
    try {
      result = await implementation.invoke({
        operationId,
        executionId: record.executionId,
        implementation: implementation.identity,
        inputs,
        reservedEffects: declaredEffects,
        signal,
      });
      releaseProgress();
    } catch (error) {
      releaseProgress();
      // The operation is already marked dispatching, so it may have happened.
      // Ask the Adapter once for the exact operation id; a definitive result
      // settles through the normal path, anything else stays unknown.
      const reconciled = await lookupDispatchedOperation(
        input.adapter,
        operationId,
        signal,
      );
      if (reconciled === null) {
        const failure = errorFor(error);
        const observedAt = clock();
        const callOutput: CallOutput = {
          path,
          callId,
          ref: node.ref,
          status: "unknown",
          summary: failure.message,
          observedAt,
          evidence: [],
          consumedEffects: [],
          effectsKnown: false,
          error: { code: "operation_unknown", message: failure.message },
        };
        const callReport: ExecutionCallReport = {
          path,
          callId,
          ref: node.ref,
          kind: "base",
          inputs,
          status: "unknown",
          operationId,
          summary: failure.message,
          observedAt,
          evidence: [],
          consumedEffects: [],
        };
        const pending = record.material.program.pendingOperation;
        await recordCallEvidence(
          record,
          callOutput,
          callReport,
          [],
          record.material.report.domainValidations,
          budget,
          effectEnforcement,
          pending,
        );
        return {
          outcome: {
            status: "unknown",
            code: "operation_unknown",
            message: failure.message,
          },
          callOutput,
          budget,
          ...(pending === undefined ? {} : { pendingOperation: pending }),
        };
      }
      result = reconciled;
    }

    const observedAt = result.observedAt;
    const callOutput: CallOutput = {
      path,
      callId,
      ref: node.ref,
      status: result.status,
      ...(result.output === undefined ? {} : { output: result.output }),
      summary: result.summary,
      observedAt,
      evidence: [...result.evidence],
      consumedEffects: [...result.consumedEffects],
      effectsKnown: result.effectsKnown,
      ...(result.error === undefined ? {} : { error: result.error }),
    };
    const callReport: ExecutionCallReport = {
      path,
      callId,
      ref: node.ref,
      kind: "base",
      inputs,
      status: result.status,
      operationId,
      summary: result.summary,
      observedAt,
      evidence: [...result.evidence],
      consumedEffects: [...result.consumedEffects],
    };
    let domainValidations = record.material.report.domainValidations;
    if (input.adapter.validate !== undefined) {
      try {
        const validation = await input.adapter.validate({
          operationId,
          expected: { ref: node.ref, inputs },
          observed: {
            status: result.status,
            output: result.output ?? null,
          },
          signal,
        });
        domainValidations = [...domainValidations, validation];
      } catch {
        // Adapter validation unavailability does not rewrite execution facts.
      }
    }

    if (result.status === "unknown" || !result.effectsKnown) {
      const { status, unknownOutcome } = outcomeStatus(result);
      const pending = record.material.program.pendingOperation;
      await recordCallEvidence(
        record,
        callOutput,
        callReport,
        result.consumedEffects,
        domainValidations,
        budget,
        effectEnforcement,
        pending,
      );
      const outcome: NodeOutcome =
        status === "completed"
          ? { status: "completed", output: result.output }
          : {
              status:
                status === "cancelled"
                  ? "cancelled"
                  : status === "unknown"
                    ? "unknown"
                    : "failed",
              code: unknownOutcome
                ? "operation_unknown"
                : (result.error?.code ?? "operation_failed"),
              message: result.error?.message ?? result.summary,
            };
      return {
        outcome,
        callOutput,
        budget,
        ...(pending === undefined ? {} : { pendingOperation: pending }),
      };
    }

    if (result.status === "rejected") {
      const released = releaseEffects(budget, declaredEffects);
      await settleAdapterEffects(input.adapter, {
        operationId,
        reserved: declaredEffects,
        consumed: [],
        outcome: result.status,
      });
      await recordCallEvidence(
        record,
        callOutput,
        callReport,
        result.consumedEffects,
        domainValidations,
        released,
        effectEnforcement,
        undefined,
      );
      return {
        outcome: {
          status: "failed",
          code: result.error?.code ?? "operation_rejected",
          message: result.error?.message ?? result.summary,
        },
        callOutput,
        budget: released,
      };
    }

    const settled = settleEffects(
      budget,
      declaredEffects,
      result.consumedEffects,
    );
    await settleAdapterEffects(input.adapter, {
      operationId,
      reserved: declaredEffects,
      consumed: result.consumedEffects,
      outcome: result.status,
    });
    await recordCallEvidence(
      record,
      callOutput,
      callReport,
      result.consumedEffects,
      domainValidations,
      settled,
      effectEnforcement,
      undefined,
    );
    const { status } = outcomeStatus(result);
    const outcome: NodeOutcome =
      status === "completed"
        ? { status: "completed", output: result.output }
        : {
            status:
              status === "cancelled"
                ? "cancelled"
                : status === "unknown"
                  ? "unknown"
                  : "failed",
            code: result.error?.code ?? "operation_failed",
            message: result.error?.message ?? result.summary,
          };
    return { outcome, callOutput, budget: settled };
  };

  const recordDerivedCall = async (
    record: ActiveExecution,
    request: CallRequest,
    outcome: NodeOutcome,
  ): Promise<void> => {
    const callReport: ExecutionCallReport = {
      path: request.path,
      callId: request.callId,
      ref: request.ref,
      kind: "derived",
      inputs: request.inputs,
      status: outcome.status === "completed" ? "derived" : outcome.status,
      summary:
        outcome.status === "completed"
          ? "derived Skill completed"
          : outcome.message,
      evidence: [],
      consumedEffects: [],
    };
    const callOutput: CallOutput | undefined =
      outcome.status === "completed"
        ? {
            path: request.path,
            callId: request.callId,
            ref: request.ref,
            status: "derived",
            ...(outcome.output === undefined
              ? {}
              : { output: outcome.output }),
            summary: "derived Skill completed",
            observedAt: clock(),
            evidence: [],
            consumedEffects: [],
          }
        : undefined;
    await mutate(record, (current) => {
      if (
        current.report.calls.some((call) => call.path === request.path)
      ) {
        return current;
      }
      return {
        ...current,
        program:
          callOutput === undefined
            ? current.program
            : {
                ...current.program,
                calls: {
                  ...current.program.calls,
                  [request.path]: callOutput,
                },
              },
        report: {
          ...current.report,
          calls: [...current.report.calls, callReport],
        },
      };
    });
  };

  const finishBaseOutcome = async (
    record: ActiveExecution,
    result: BaseOperationResult,
  ): Promise<void> => {
    const outcome = result.outcome;
    const boundary = effectBoundaryUnknown(record.material);
    const completeness =
      outcome.status === "completed"
        ? boundary
          ? "unknown"
          : "complete"
        : failureCompleteness(record.material, outcome.status);
    await finish(record, {
      status: outcome.status,
      summary:
        outcome.status === "completed"
          ? "base Skill execution completed."
          : outcome.message,
      ...(outcome.status === "completed"
        ? { output: outcome.output }
        : outcome.status === "cancelled"
          ? {}
          : {
              error: {
                code: outcome.code,
                message: outcome.message,
              },
            }),
      ...(outcome.status === "completed"
        ? boundary
          ? { stopReason: "effect_boundary_unknown" }
          : {}
        : { stopReason: outcome.status }),
      budget: result.budget,
      completeness,
      ...(result.pendingOperation === undefined
        ? {}
        : { pendingOperation: result.pendingOperation }),
    });
  };

  const runDerivedRoot = async (
    record: ActiveExecution,
    rootNode: Extract<FixedExecutionNode, { kind: "derived" }>,
    admission: AdmissionResult,
    input: SkillExecutionStartInput,
    signal: AbortSignal,
  ): Promise<void> => {
    const granted = record.material.description.budget.granted;
    const jsLogs = [...(record.material.report.jsLogs ?? [])];
    const accountCallAndDepth = async (depth: number): Promise<void> => {
      const next = observeDepth(
        accountCall(record.material.budget, granted),
        depth,
        granted,
      );
      await mutate(record, (current) => ({
        ...current,
        budget: next,
        report: { ...current.report, budgetConsumed: next },
      }));
    };
    const hooks: InterpreterHooks = {
      accountCall: accountCallAndDepth,
      async accountLoopIteration() {
        const next = accountLoopIteration(record.material.budget, granted);
        await mutate(record, (current) => ({
          ...current,
          budget: next,
          report: { ...current.report, budgetConsumed: next },
        }));
      },
      memoized(path) {
        return record.material.program.calls[path];
      },
      loopIterationCompleted(path) {
        return (record.material.program.completedLoopIterations ?? []).includes(
          path,
        );
      },
      async recordLoopIteration(path) {
        await mutate(record, (current) => {
          const completed = current.program.completedLoopIterations ?? [];
          return completed.includes(path)
            ? current
            : {
                ...current,
                program: {
                  ...current.program,
                  completedLoopIterations: [...completed, path],
                },
              };
        });
      },
      async nodeEntered(path, nodeType) {
        await mutate(record, (current) => {
          const trace = current.program.trace ?? [];
          if (trace.length >= 512) {
            return current;
          }
          return {
            ...current,
            program: {
              ...current.program,
              trace: [...trace, { path, node: nodeType }],
            },
          };
        });
      },
      async checkpoint(path) {
        await mutate(record, (current) =>
          current.program.programCounter[0] === path
            ? current
            : {
                ...current,
                program: {
                  ...current.program,
                  programCounter: [path],
                },
              },
        );
      },
      checkCancelled() {
        if (signal.aborted || record.material.program.cancellationRequested) {
          throw executionFailure("cancelled", "execution was cancelled");
        }
      },
      async callBase(request, node, nestedSignal = signal, readOnly = false) {
        // The interpreter checks completed/terminal memo first. Accounting
        // happens inside runBaseOperation once dispatch is certain.
        const result = await runBaseOperation(
          record,
          node,
          request.inputs,
          request.path,
          request.callId,
          request.depth,
          true,
          admission,
          input,
          nestedSignal,
          readOnly,
        );
        if (
          nestedSignal !== signal &&
          result.callOutput?.effectsKnown === false
        )
          return {
            status: "unknown",
            code: "effect_boundary_unknown",
            message: result.callOutput.summary,
          };
        return result.outcome;
      },
      callJsDerived(request, node) {
        return runSkillJs({
          request,
          node,
          hooks,
          admission,
          executionId: record.executionId,
          clock,
          signal,
          maxDepth: granted.maxDepth,
          hasCallBudget: () => record.material.budget.calls < granted.maxCalls,
          options: {
            ...options.js,
            onLog(message) {
              if (jsLogs.length >= 32) return;
              jsLogs.push(message);
              options.js?.onLog?.(message);
            },
          },
          recordValidation: (validation) =>
            mutate(record, (current) => ({
              ...current,
              report: {
                ...current.report,
                domainValidations: [
                  ...current.report.domainValidations,
                  validation,
                ],
              },
            })),
        });
      },
      async recordDerivedCall(request, outcome) {
        await recordDerivedCall(record, request, outcome);
      },
    };

    const result =
      rootNode.derived.kind === "js"
        ? {
            outcome: await hooks.callJsDerived!(
              {
                ref: rootNode.ref,
                path: "root",
                callId: "root",
                inputs: descriptionInputs(record),
                depth: 0,
              },
              rootNode,
            ),
            untriedPaths: [],
          }
        : await interpretSkillIr(
            { nodes: admission.nodes, hooks },
            rootNode.derived.ir,
            descriptionInputs(record),
            "root",
            0,
          );
    const boundary = effectBoundaryUnknown(record.material);
    const pendingDispatch = record.material.program.pendingOperation?.status === "dispatching";
    const outcome: NodeOutcome =
      (result.outcome.status === "cancelled" ||
        result.outcome.status === "failed") &&
      (boundary || pendingDispatch) &&
      record.material.description.nodes.some(
        (node) => node.kind === "derived" && node.derived.kind === "js",
      )
        ? {
            status: "unknown",
            code: "effect_boundary_unknown",
            message:
              result.outcome.status === "cancelled"
                ? "Cancellation left an Adapter operation unconfirmed."
                : `JS interruption (${result.outcome.code}) left an Adapter operation unconfirmed.`,
          }
        : result.outcome;
    if (outcome.status === "completed") {
      await finish(record, {
        status: "completed",
        summary: "derived Skill execution completed.",
        jsLogs,
        output: outcome.output,
        ...(boundary
          ? { stopReason: "effect_boundary_unknown" }
          : outcome.stopReason === undefined
            ? {}
            : { stopReason: outcome.stopReason }),
        budget: record.material.budget,
        completeness: boundary ? "unknown" : "complete",
        untriedPaths: result.untriedPaths,
        ...(record.material.program.pendingOperation === undefined
          ? {}
          : {
              pendingOperation:
                record.material.program.pendingOperation,
            }),
      });
      return;
    }
    const status = outcome.status;
    const completeness = pendingDispatch
      ? "unknown"
      : status === "failed" &&
          !boundary &&
          (outcome.code === "verify_failed" || rootNode.derived.kind === "js")
        ? "complete"
        : failureCompleteness(record.material, status);
    await finish(record, {
      status,
      summary: outcome.message,
      error: { code: outcome.code, message: outcome.message },
      stopReason: outcome.code === "verify_failed" ? outcome.code : status,
      jsLogs,
      ...(rootNode.derived.kind === "js" ? { output: outcome.output } : {}),
      budget: record.material.budget,
      completeness,
      untriedPaths: result.untriedPaths,
      ...(record.material.program.pendingOperation === undefined
        ? {}
        : {
            pendingOperation: record.material.program.pendingOperation,
          }),
    });
  };

  const runRecord = async (
    record: ActiveExecution,
    admission: AdmissionResult,
    rootNode: FixedExecutionNode,
    input: SkillExecutionStartInput,
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      if (rootNode.kind === "base") {
        const memo = record.material.program.calls[ROOT_PATH];
        if (memo !== undefined) {
          await finishBaseOutcome(record, {
            outcome: outcomeFromCallOutput(memo),
            budget: record.material.budget,
            ...(record.material.program.pendingOperation === undefined
              ? {}
              : {
                  pendingOperation:
                    record.material.program.pendingOperation,
                }),
          });
          return;
        }
        // The root base operation's call is recorded at dispatch. The IR
        // call-site budget excludes it because L6.3 reports zero call sites
        // for a base definition.
        const result = await runBaseOperation(
          record,
          rootNode,
          descriptionInputs(record),
          ROOT_PATH,
          ROOT_PATH,
          0,
          false,
          admission,
          input,
          signal,
        );
        await finishBaseOutcome(record, result);
        return;
      }
      await runDerivedRoot(record, rootNode, admission, input, signal);
    } catch (error) {
      if (
        isSkillExecutionError(error) &&
        error.code === "cancelled"
      ) {
        try {
          await finish(record, {
            status: "cancelled",
            summary: "Skill execution was cancelled.",
            stopReason: "cancelled",
            budget: record.material.budget,
            completeness: failureCompleteness(
              record.material,
              "cancelled",
            ),
            ...(record.material.program.pendingOperation === undefined
              ? {}
              : {
                  pendingOperation:
                    record.material.program.pendingOperation,
                }),
          });
        } catch {
          // The store failure is already reflected in the in-memory record.
        }
        return;
      }
      const failure = errorFor(error);
      const pending = record.material.program.pendingOperation;
      const boundary = effectBoundaryUnknown(record.material);
      try {
        await finish(record, {
          status: "failed",
          summary: failure.message,
          error: failure,
          stopReason: boundary ? "effect_boundary_unknown" : failure.code,
          budget: record.material.budget,
          completeness: failureCompleteness(record.material, "failed"),
          ...(pending === undefined
            ? {}
            : { pendingOperation: pending }),
        });
      } catch {
        // The store failure is already reflected in the in-memory record.
      }
    }
  };

  const startInternal = async (
    input: SkillExecutionStartInput,
    signal?: AbortSignal,
  ): Promise<SkillExecutionStartOutcome> => {
    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort(signal?.reason);
    if (signal !== undefined) {
      if (signal.aborted) {
        controller.abort(signal.reason);
      } else {
        signal.addEventListener("abort", forwardAbort, { once: true });
      }
    }
    let material = await loadMaterial(
      input.executionId,
      input.materialRef,
    );
    if (material === null) {
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: "material_missing",
        reason: "execution material is missing",
      };
    }
    if (
      material.materialRef !== input.materialRef ||
      (material.executionId !== null &&
        material.executionId !== input.executionId)
    ) {
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: "material_conflict",
        reason: "execution material identity does not match the request",
      };
    }
    // Admission re-checks this later, but reconciliation writes an Adapter
    // fact into the material. A foreign binding must never settle another
    // environment's pending operation, even before admission runs.
    const bindingError = bindingFailure(
      material.binding,
      input.adapter.binding,
    );
    if (bindingError !== null) {
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: bindingError.code,
        reason: bindingError.reason,
      };
    }
    const reconciled = await reconcilePending(
      material,
      input,
      controller.signal,
    );
    if (reconciled !== null) {
      if (reconciled.kind === "outcome") {
        return reconciled.outcome;
      }
      material = reconciled.material;
    }
    if (isTerminalStatus(material.report.status)) {
      return {
        kind: "accepted",
        executionId: input.executionId,
        status: material.report.status,
        summary: summaryFor(material),
      };
    }
    const interrupted = buildJsInterruptedSummary(material, input.executionId);
    if (
      interrupted &&
      (material.program.phase === "running" ||
        material.program.programCounter.length ||
        Object.keys(material.program.calls).length ||
        material.report.stopReason === "js_interrupted_on_restart" ||
        material.program.pendingOperation !== undefined)
    ) {
      if (
        material.report.error?.message !== interrupted ||
        material.report.stopReason !== "js_interrupted_on_restart"
      ) {
        const now = Math.max(material.updatedAt, clock());
        try {
          await store.update(
            {
              ...material,
              executionId: input.executionId,
              version: material.version + 1,
              updatedAt: now,
              program: { ...material.program, phase: "unknown" },
              report: {
                ...material.report,
                executionId: input.executionId,
                status: "unknown",
                completeness: "unknown",
                stopReason: "js_interrupted_on_restart",
                endedAt: now,
                error: {
                  code: "js_interrupted_on_restart",
                  message: interrupted,
                },
              },
            },
            material.version,
          );
        } catch (error) {
          return {
            kind: "rejected",
            executionId: input.executionId,
            code: isSkillExecutionError(error)
              ? error.code
              : "persistence_failure",
            reason:
              error instanceof Error
                ? error.message
                : "Could not persist the interrupted JS execution",
          };
        }
      }
      return {
        kind: "accepted",
        executionId: input.executionId,
        status: "unknown",
        summary: interrupted,
        settled: true,
        error: {
          code: "js_interrupted_on_restart",
          message: interrupted,
        },
      };
    }
    if (
      material.report.status === "unknown" ||
      material.program.pendingOperation?.status === "dispatching"
    ) {
      // A dispatched operation with an unconfirmed result must not be
      // replayed. Keep it unknown until an Adapter reconciliation exists.
      const pending = material.program.pendingOperation;
      const computedUntried =
        pending === undefined
          ? []
          : remainingPathsForPending(material, pending.path);
      const unknownMaterial: ExecutionMaterial = {
        ...material,
        executionId: input.executionId,
        program: { ...material.program, phase: "unknown" },
        report: {
          ...material.report,
          executionId: input.executionId,
          status: "unknown",
          error: {
            code: "operation_unknown",
            message:
              "a dispatched Adapter operation has an unconfirmed outcome",
          },
          stopReason: "unknown_side_effect_pending_reconciliation",
          completeness: "unknown",
          // Preserve an earlier, more precise list if one exists; otherwise
          // report the still-unattempted sibling paths from the fixed IR.
          untriedPaths:
            material.report.untriedPaths.length > 0
              ? material.report.untriedPaths
              : computedUntried,
          endedAt: clock(),
        },
        version: material.version + 1,
        updatedAt: clock(),
      };
      try {
        await store.update(unknownMaterial, material.version);
      } catch {
        // The execution still must not be replayed.
      }
      return {
        kind: "accepted",
        executionId: input.executionId,
        status: "unknown",
        summary: summaryFor(unknownMaterial),
        settled: true,
        ...(unknownMaterial.report.error === undefined
          ? {}
          : { error: unknownMaterial.report.error }),
      };
    }

    if (!SUPPORTED_INTERPRETER_VERSIONS.some(version => version === material.interpreterVersion)) {
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: "unsupported_schema",
        reason: `interpreter version ${material.interpreterVersion} is not supported`,
      };
    }
    let admission: AdmissionResult;
    try {
      admission = await admitExecution({
        executionId: input.executionId,
        material,
        adapter: input.adapter,
        ...(input.grantAuthority === undefined
          ? {}
          : { grantAuthority: input.grantAuthority }),
        ...(input.effectLimits === undefined
          ? {}
          : { effectLimits: input.effectLimits }),
        signal: controller.signal,
      });
    } catch (error) {
      const failure = errorFor(error);
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: failure.code,
        reason: failure.message,
      };
    }

    // Admission verified the root is present in the fixed closure.
    const rootNode = admission.nodes.get(
      skillRefKey(material.description.root),
    ) as FixedExecutionNode;

    const record: ActiveExecution = {
      executionId: input.executionId,
      materialRef: input.materialRef,
      material,
      controller,
      lock: Promise.resolve(),
    };
    active.set(input.executionId, record);

    try {
      await mutate(record, (current) => ({
        ...current,
        executionId: input.executionId,
        program: {
          ...current.program,
          phase: "running",
        },
        report: {
          ...current.report,
          executionId: input.executionId,
          status: "running",
          startedAt:
            current.program.phase === "admitted"
              ? clock()
              : current.report.startedAt,
          environment: admission.environment,
        },
      }));
    } catch (error) {
      active.delete(input.executionId);
      const failure = errorFor(error);
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: failure.code,
        reason: failure.message,
      };
    }

    startedInInstance.add(input.executionId);
    record.task = runRecord(record, admission, rootNode, input, controller.signal)
      .finally(() => {
        if (signal !== undefined) {
          signal.removeEventListener("abort", forwardAbort);
        }
        active.delete(input.executionId);
        progressRevisions.delete(input.executionId);
      });

    return {
      kind: "accepted",
      executionId: input.executionId,
      status: "running",
      summary: `Skill execution ${input.executionId} was accepted and is running.`,
    };
  };

  const start = async (
    input: SkillExecutionStartInput,
    signal?: AbortSignal,
  ): Promise<SkillExecutionStartOutcome> => {
    if (shutDown) {
      return {
        kind: "rejected",
        executionId: input.executionId,
        code: "cancelled",
        reason: "execution runtime is shut down",
      };
    }
    const inFlight = starting.get(input.executionId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    if (active.has(input.executionId)) {
      return {
        kind: "accepted",
        executionId: input.executionId,
        status: "running",
        summary: `Skill execution ${input.executionId} is already running.`,
      };
    }
    const run = startInternal(input, signal ?? input.signal);
    starting.set(input.executionId, run);
    try {
      return await run;
    } finally {
      if (starting.get(input.executionId) === run) {
        starting.delete(input.executionId);
      }
    }
  };

  const getStatus = async (
    executionId: string,
  ): Promise<SkillExecutionStatusRecord | null> => {
    const record = active.get(executionId);
    if (record !== undefined) {
      return statusRecord(record.material);
    }
    const material = await store.findByExecutionId(executionId);
    if (material === null) {
      return null;
    }
    if (
      !starting.has(executionId) &&
      !startedInInstance.has(executionId) &&
      material.report.status === "running"
    ) {
      const summary = buildJsInterruptedSummary(material, executionId);
      if (summary)
        return {
          ...statusRecord(material),
          status: "unknown",
          settled: true,
          summary,
          completeness: "unknown",
          error: { code: "js_interrupted_on_restart", message: summary },
        };
      // A persisted material still marked running that was never started in
      // this runtime instance was orphaned by a process restart or crash.
      // Reporting it as "running" would permanently deadlock P6 recovery and
      // SessionDriver idle heartbeats; report honest settled "unknown" instead.
      return {
        ...statusRecord(material),
        status: "unknown",
        settled: true,
        summary: `Skill execution ${executionId} is not active in this runtime instance (interrupted by runtime restart); outcome is unknown.`,
        updatedAt: Math.max(material.updatedAt, clock()),
        completeness: "unknown",
        error: {
          code: "runtime_interrupted",
          message: "execution is not active in this runtime instance",
        },
      };
    }
    return statusRecord(material);
  };

  const cancel = async (
    executionId: string,
    _request: { readonly requestId: string; readonly reason: string },
  ): Promise<SkillExecutionCancelOutcome> => {
    const record = active.get(executionId);
    if (record === undefined) {
      const material = await store.findByExecutionId(executionId);
      if (material === null) {
        return { kind: "not_found", executionId };
      }
      if (isTerminalStatus(material.report.status)) {
        return {
          kind: "terminal",
          executionId,
          status: material.report.status,
        };
      }
      return {
        kind: "unconfirmed",
        reason: "execution is not active in this runtime instance",
      };
    }
    // A lifecycle observer may request cancellation while the terminal
    // mutation is being emitted, before the active record is removed.
    if (isTerminalStatus(record.material.report.status)) {
      return {
        kind: "terminal",
        executionId,
        status: record.material.report.status,
      };
    }
    record.controller.abort("cancellation requested");
    try {
      await mutate(record, (current) =>
        current.program.cancellationRequested
          ? current
          : {
              ...current,
              program: {
                ...current.program,
                cancellationRequested: true,
              },
            },
      );
    } catch {
      // The cancellation request still reaches the in-flight execution.
    }
    return { kind: "requested", executionId };
  };

  const readResult = async (
    input: Parameters<SkillExecutionRuntime["readResult"]>[0],
  ): Promise<SkillResultPage> => {
    const material = await store.findByExecutionId(input.executionId);
    if (material === null || material.sessionId !== input.sessionId) {
      throw executionFailure(
        "result_unavailable",
        "execution result is unavailable for this session",
      );
    }
    if (
      input.binding !== undefined &&
      (material.binding.portId !== input.binding.portId ||
        material.binding.scopeId !== input.binding.scopeId)
    ) {
      throw executionFailure(
        "result_unavailable",
        "execution result is unavailable for this binding",
      );
    }
    const serialized = serializeReport(material);
    const bytes = Buffer.from(serialized, "utf8");
    const reportHash = `sha256:${createHash("sha256")
      .update(serialized, "utf8")
      .digest("hex")}`;
    const maxBytes = Math.min(
      Math.max(1, input.maxBytes ?? DEFAULT_RESULT_BYTES),
      MAX_RESULT_BYTES,
    );
    let offset = 0;
    if (input.cursor !== undefined) {
      const executionKey = executionKeyFor(input.executionId);
      const cursor = decodeResultCursor(input.cursor);
      if (cursor === null || cursor.executionKey !== executionKey) {
        throw executionFailure("invalid_input", "result cursor is invalid");
      }
      if (cursor.reportHash !== reportHash) {
        throw executionFailure(
          "stale_cursor",
          "the execution report changed since the cursor was issued",
        );
      }
      if (
        cursor.offset >= bytes.length ||
        (bytes[cursor.offset]! & 0xc0) === 0x80
      ) {
        throw executionFailure("invalid_input", "result cursor is invalid");
      }
      offset = cursor.offset;
    }
    const end = resultPageEnd(bytes, offset, maxBytes);
    const content = bytes.subarray(offset, end).toString("utf8");
    return {
      executionId: input.executionId,
      status: material.report.status,
      completeness: material.report.completeness,
      content,
      ...(end < bytes.length
        ? {
            cursor: encodeResultCursor({
              executionKey: executionKeyFor(input.executionId),
              reportHash,
              offset: end,
            }),
          }
        : {}),
      complete: end >= bytes.length,
      byteLength: Buffer.byteLength(content, "utf8"),
      totalBytes: bytes.length,
      sha256: reportHash,
      truncated: end < bytes.length,
      resultRefs: resultRefsFor(material),
    };
  };

  return {
    start,
    getStatus,
    cancel,
    readResult,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async shutdown() {
      if (shutDown) {
        return;
      }
      shutDown = true;
      const records = [...active.values()];
      for (const record of records) {
        record.controller.abort("runtime shutdown");
      }
      await Promise.allSettled(
        records.map((record) => record.task ?? Promise.resolve()),
      );
      active.clear();
      listeners.clear();
      progressRevisions.clear();
    },
  };
}
