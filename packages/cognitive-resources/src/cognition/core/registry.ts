/**
 * Explicit cognitive module registry and lifecycle.
 *
 * States: registered → available → activated → evaluated → (retain → activated)
 * or released. `failed` is terminal until a release/replacement. Nothing here
 * chooses a goal, a strategy or an action; the registry only runs modules the
 * caller selected.
 *
 * Diagnostics reuse the frozen L5.0 `ResourceDiagnostics` vocabulary. A
 * truncated result is `partial` with `truncated = true`, never a separate
 * completeness value.
 */

import {
  DomainProviderError,
  isDomainProviderError,
} from "@ludensagent/cognitive-resources/contracts/errors";
import {
  parseResourceScope,
  type Confidence,
  type EvidenceRef,
  type ResourceDiagnostics,
  type ResourceIssue,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type { CognitiveDomainResults } from "@ludensagent/cognitive-resources/cognition/contracts/domain-results";
import { deepFreeze } from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  DEFAULT_COGNITIVE_BUDGET,
  type CognitiveAssessmentStatus,
  type CognitiveBudget,
  type CognitiveContextContribution,
  type CognitiveContextRequest,
  type CognitiveContextResult,
  type CognitiveEvaluationAggregate,
  type CognitiveEvaluationRequest,
  type CognitiveEvaluationResult,
  type CognitiveEvent,
  type CognitiveEventAggregate,
  type CognitiveEventResult,
  type CognitiveFinding,
  type CognitiveFollowUpRequest,
  type CognitiveModuleContribution,
  type CognitiveModuleDescriptor,
  type CognitiveModuleEvaluation,
  type CognitiveModuleEvent,
  type CognitiveModuleReflection,
  type CognitiveModuleState,
  type CognitiveModuleStatus,
  type CognitiveReflectionAggregate,
  type CognitiveReflectionRequest,
  type CognitiveReflectionResult,
  type CognitiveStateSummary,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";
import {
  parseCognitiveBudget,
  parseCognitiveContextContribution,
  parseCognitiveContextRequest,
  parseCognitiveEvaluationRequest,
  parseCognitiveEvaluationResult,
  parseCognitiveEvent,
  parseCognitiveEventResult,
  parseCognitiveModuleDescriptor,
  parseCognitiveReflectionRequest,
  parseCognitiveReflectionResult,
} from "@ludensagent/cognitive-resources/cognition/contracts/validation";
import type { CognitiveModule } from "@ludensagent/cognitive-resources/cognition/core/module";

const MAX_AGGREGATE_SUMMARY_CHARS = 4_000;
const MAX_AGGREGATE_REFERENCES = 256;
const MAX_ISSUE_MESSAGE_CHARS = 1_000;
const CORE_MODULE_ID = "core";

const DEADLINE_EXCEEDED = Symbol("deadline-exceeded");

interface RegistryEntry {
  readonly module: CognitiveModule;
  readonly descriptor: CognitiveModuleDescriptor;
  status: CognitiveModuleStatus;
  disposeCalled: boolean;
}

interface Deadline {
  readonly maxAnalysisMs: number;
  readonly startedAt: number;
  readonly clock: () => number;
  readonly signal?: AbortSignal;
}

interface DiagnosticState {
  completeness: "complete" | "partial";
  truncated: boolean;
  readonly failedProviderIds: string[];
  readonly notQueriedProviderIds: string[];
  readonly issues: ResourceIssue[];
}

type InvokeOutcome<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "error"; readonly issue: ResourceIssue }
  | { readonly kind: "timeout"; readonly issue: ResourceIssue }
  | { readonly kind: "cancelled" };

export interface CognitiveRegistryOptions {
  /** Trusted scope supplied by composition; never derived from a model. */
  readonly scope: ResourceScope;
  /** Trusted budget ceiling. A request may only narrow it. */
  readonly budget?: CognitiveBudget;
  readonly clock?: () => number;
}

export interface CognitiveRegistry {
  register(module: CognitiveModule): CognitiveModuleState;
  initialize(moduleId: string): Promise<CognitiveModuleState>;
  activate(moduleId: string): CognitiveModuleState;
  /** Explicit "keep it after evaluation" decision: evaluated → activated. */
  retain(moduleId: string): CognitiveModuleState;
  release(moduleId: string): Promise<CognitiveModuleState>;
  status(moduleId: string): CognitiveModuleState | undefined;
  list(): readonly CognitiveModuleState[];
  contributeContext(
    request: CognitiveContextRequest,
  ): Promise<CognitiveContextResult>;
  evaluate(
    request: CognitiveEvaluationRequest,
  ): Promise<CognitiveEvaluationAggregate>;
  handleEvent(event: CognitiveEvent): Promise<CognitiveEventAggregate>;
  reflect(
    request: CognitiveReflectionRequest,
  ): Promise<CognitiveReflectionAggregate>;
  dispose(): Promise<void>;
}

function invalid(message: string, field: string): DomainProviderError {
  return new DomainProviderError("invalid_input", `${field} ${message}`, {
    details: { field },
  });
}

function notFound(moduleId: string): DomainProviderError {
  return new DomainProviderError(
    "not_found",
    `module ${moduleId} is not registered`,
    { details: { moduleId } },
  );
}

function cancelled(): DomainProviderError {
  return new DomainProviderError("cancelled", "cognitive analysis was cancelled");
}

function boundedMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.length <= MAX_ISSUE_MESSAGE_CHARS
    ? text
    : `${text.slice(0, MAX_ISSUE_MESSAGE_CHARS - 1)}…`;
}

function issue(
  providerId: string,
  code: string,
  message: string,
  retryable = false,
): ResourceIssue {
  return {
    providerId,
    code,
    retryable,
    message: boundedMessage(message),
  };
}

function budgetIssue(moduleId: string, message: string): ResourceIssue {
  return issue(moduleId, "budget_exhausted", message);
}

function createDiagnostics(): DiagnosticState {
  return {
    completeness: "complete",
    truncated: false,
    failedProviderIds: [],
    notQueriedProviderIds: [],
    issues: [],
  };
}

function addFailed(diagnostics: DiagnosticState, providerId: string): void {
  if (!diagnostics.failedProviderIds.includes(providerId)) {
    diagnostics.failedProviderIds.push(providerId);
  }
}

function addNotQueried(
  diagnostics: DiagnosticState,
  providerId: string,
): void {
  if (!diagnostics.notQueriedProviderIds.includes(providerId)) {
    diagnostics.notQueriedProviderIds.push(providerId);
  }
}

function markTruncated(
  diagnostics: DiagnosticState,
  entry: ResourceIssue,
): void {
  diagnostics.truncated = true;
  diagnostics.completeness = "partial";
  diagnostics.issues.push(entry);
}

function mergeDiagnostics(
  diagnostics: DiagnosticState,
  incoming: ResourceDiagnostics | undefined,
): void {
  if (incoming === undefined) {
    return;
  }
  if (incoming.completeness === "partial") {
    diagnostics.completeness = "partial";
  }
  if (incoming.truncated) {
    diagnostics.truncated = true;
    diagnostics.completeness = "partial";
  }
  for (const providerId of incoming.failedProviderIds) {
    addFailed(diagnostics, providerId);
  }
  for (const providerId of incoming.notQueriedProviderIds) {
    addNotQueried(diagnostics, providerId);
  }
  diagnostics.issues.push(...incoming.issues);
}

function finalizeDiagnostics(
  diagnostics: DiagnosticState,
): ResourceDiagnostics {
  return {
    completeness: diagnostics.truncated
      ? "partial"
      : diagnostics.completeness,
    failedProviderIds: [...diagnostics.failedProviderIds],
    notQueriedProviderIds: [...diagnostics.notQueriedProviderIds],
    truncated: diagnostics.truncated,
    issues: [...diagnostics.issues],
  };
}

function clampBudget(
  requested: CognitiveBudget,
  ceiling: CognitiveBudget,
): CognitiveBudget {
  return {
    maxDepth: Math.min(requested.maxDepth, ceiling.maxDepth),
    maxCandidates: Math.min(requested.maxCandidates, ceiling.maxCandidates),
    maxTasks: Math.min(requested.maxTasks, ceiling.maxTasks),
    maxAnalysisMs: Math.min(
      requested.maxAnalysisMs,
      ceiling.maxAnalysisMs,
    ),
    maxResultBytes: Math.min(
      requested.maxResultBytes ?? DEFAULT_COGNITIVE_BUDGET.maxResultBytes!,
      ceiling.maxResultBytes ?? DEFAULT_COGNITIVE_BUDGET.maxResultBytes!,
    ),
    maxDomainResults: Math.min(
      requested.maxDomainResults ?? DEFAULT_COGNITIVE_BUDGET.maxDomainResults!,
      ceiling.maxDomainResults ?? DEFAULT_COGNITIVE_BUDGET.maxDomainResults!,
    ),
  };
}

function resourceScopeKey(scope: ResourceScope): string {
  switch (scope.type) {
    case "global":
      return "global";
    case "agent":
      return `agent:${scope.agentId}`;
    case "world":
      return `world:${scope.worldId}`;
    case "session":
      return `session:${scope.sessionId}`;
    case "project":
      return `project:${scope.projectId}`;
    case "adapter":
      return `adapter:${scope.adapterId}`;
  }
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function remainingMs(deadline: Deadline): number {
  return (
    deadline.maxAnalysisMs - (deadline.clock() - deadline.startedAt)
  );
}

async function runWithinDeadline<T>(
  operation: () => Promise<T>,
  deadline: Deadline,
  onTimeout?: () => void,
): Promise<T | typeof DEADLINE_EXCEEDED> {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) {
    onTimeout?.();
    return DEADLINE_EXCEEDED;
  }
  if (isAborted(deadline.signal)) {
    throw cancelled();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof DEADLINE_EXCEEDED>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve(DEADLINE_EXCEEDED);
    }, remaining);
  });

  let abortListener: (() => void) | undefined;
  const abort = new Promise<never>((_, reject) => {
    if (deadline.signal !== undefined) {
      abortListener = () => reject(cancelled());
      deadline.signal.addEventListener("abort", abortListener, {
        once: true,
      });
    }
  });

  try {
    return await Promise.race([operation(), timeout, abort]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (deadline.signal !== undefined && abortListener !== undefined) {
      deadline.signal.removeEventListener("abort", abortListener);
    }
  }
}

function boundedSummary(summaries: readonly string[]): string {
  const text = summaries.filter((entry) => entry.length > 0).join("\n");
  return text.length <= MAX_AGGREGATE_SUMMARY_CHARS
    ? text
    : `${text.slice(0, MAX_AGGREGATE_SUMMARY_CHARS - 1)}…`;
}

function appendFindings(
  target: CognitiveFinding[],
  incoming: readonly CognitiveFinding[],
  limit: number,
): boolean {
  let dropped = false;
  for (const finding of incoming) {
    if (target.length >= limit) {
      dropped = true;
      break;
    }
    target.push(finding);
  }
  return dropped;
}

function appendReferences(
  target: EvidenceRef[],
  incoming: readonly EvidenceRef[],
): boolean {
  let dropped = false;
  for (const reference of incoming) {
    if (target.length >= MAX_AGGREGATE_REFERENCES) {
      dropped = true;
      break;
    }
    target.push(reference);
  }
  return dropped;
}

function appendFollowUp(
  target: CognitiveFollowUpRequest[],
  incoming: readonly CognitiveFollowUpRequest[],
  limit: number,
): boolean {
  let dropped = false;
  for (const followUp of incoming) {
    if (target.length >= limit) {
      dropped = true;
      break;
    }
    target.push(followUp);
  }
  return dropped;
}


function truncateDomainResults(
  payload: CognitiveDomainResults,
  maxEntries: number,
  maxBytes: number,
): CognitiveDomainResults | undefined {
  const record = payload.value as unknown as Record<string, unknown>;
  const value: Record<string, unknown> = { ...record };
  const arrays = Object.entries(value)
    .filter((entry): entry is [string, unknown[]] => Array.isArray(entry[1]))
    .map(([key, array]) => ({ key, array }));
  let total = arrays.reduce((sum, entry) => sum + entry.array.length, 0);
  let omitted = 0;
  for (let index = arrays.length - 1; index >= 0 && total > maxEntries; index -= 1) {
    const entry = arrays[index]!;
    const excess = total - maxEntries;
    const removed = Math.min(excess, entry.array.length);
    if (removed === 0) {
      continue;
    }
    value[entry.key] = entry.array.slice(0, entry.array.length - removed);
    total -= removed;
    omitted += removed;
  }
  const measure = (candidate: Record<string, unknown>): number =>
    new TextEncoder().encode(JSON.stringify(candidate)).length;
  while (measure(value) > maxBytes) {
    const largest = arrays
      .map((entry) => ({
        key: entry.key,
        length: Array.isArray(value[entry.key])
          ? (value[entry.key] as unknown[]).length
          : 0,
      }))
      .sort((left, right) => right.length - left.length)[0];
    if (largest === undefined || largest.length === 0) {
      return undefined;
    }
    const current = value[largest.key] as unknown[];
    const removed = Math.max(1, Math.ceil(current.length / 2));
    value[largest.key] = current.slice(0, current.length - removed);
    omitted += removed;
  }
  if (omitted === 0) {
    return payload;
  }
  return deepFreeze({
    ...payload,
    value: value as never,
    truncated: true,
    omittedEntries: omitted,
  });
}

export function createCognitiveRegistry(
  options: CognitiveRegistryOptions,
): CognitiveRegistry {
  const scope = parseResourceScope(options.scope, "scope");
  const budget: CognitiveBudget =
    options.budget === undefined
      ? DEFAULT_COGNITIVE_BUDGET
      : parseCognitiveBudget(options.budget, "budget");
  const clock = options.clock ?? Date.now;
  const entries = new Map<string, RegistryEntry>();

  function stateOf(entry: RegistryEntry): CognitiveModuleState {
    return {
      id: entry.descriptor.id,
      version: entry.descriptor.version,
      status: entry.status,
    };
  }

  function requireEntry(moduleId: string): RegistryEntry {
    const entry = entries.get(moduleId);
    if (entry === undefined) {
      throw notFound(moduleId);
    }
    return entry;
  }

  function assertTrustedScope(requestScope: ResourceScope): void {
    if (resourceScopeKey(requestScope) !== resourceScopeKey(scope)) {
      throw invalid(
        "must match the registry's trusted scope",
        "context.scope",
      );
    }
  }

  function isActive(entry: RegistryEntry): boolean {
    // `evaluated` is intentionally inactive: the lifecycle sequence requires an
    // explicit retain/release decision before the module is used again.
    return entry.status === "activated";
  }

  function selectActive(
    moduleIds: readonly string[] | undefined,
    diagnostics: DiagnosticState,
  ): readonly RegistryEntry[] {
    if (moduleIds === undefined) {
      const selected = [...entries.values()].filter(isActive);
      if (selected.length === 0) {
        diagnostics.completeness = "partial";
        diagnostics.issues.push(
          issue(
            CORE_MODULE_ID,
            "no_active_modules",
            "no cognitive module is activated",
          ),
        );
      }
      return selected;
    }

    const selected: RegistryEntry[] = [];
    for (const moduleId of moduleIds) {
      const entry = requireEntry(moduleId);
      if (!isActive(entry)) {
        diagnostics.completeness = "partial";
        addNotQueried(diagnostics, moduleId);
        diagnostics.issues.push(
          issue(
            moduleId,
            "module_not_activated",
            `module ${moduleId} is ${entry.status}, not activated`,
          ),
        );
        continue;
      }
      selected.push(entry);
    }
    return selected;
  }

  function deadlineFor(
    requestedBudget: CognitiveBudget,
    signal: AbortSignal | undefined,
  ): Deadline {
    return {
      maxAnalysisMs: requestedBudget.maxAnalysisMs,
      startedAt: clock(),
      clock,
      ...(signal === undefined ? {} : { signal }),
    };
  }

  async function invokeModule<T>(
    entry: RegistryEntry,
    deadline: Deadline,
    signal: AbortSignal | undefined,
    operation: (moduleSignal: AbortSignal) => Promise<unknown>,
    parse: (raw: unknown, path: string) => T,
    label: string,
  ): Promise<InvokeOutcome<T>> {
    if (isAborted(signal)) {
      return { kind: "cancelled" };
    }
    if (remainingMs(deadline) <= 0) {
      return {
        kind: "timeout",
        issue: budgetIssue(
          entry.descriptor.id,
          `${label} budget reached before module ${entry.descriptor.id} ran`,
        ),
      };
    }

    // Each module call gets its own controller. Caller cancellation and the
    // internal deadline both abort it, but aborting it never aborts the
    // caller's shared signal or another module invocation.
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort();
    if (signal?.aborted === true) {
      controller.abort();
    } else {
      signal?.addEventListener("abort", onCallerAbort, { once: true });
    }

    let expired = false;
    let raw: unknown | typeof DEADLINE_EXCEEDED;
    try {
      raw = await runWithinDeadline(
        () => operation(controller.signal),
        deadline,
        () => {
          expired = true;
          controller.abort();
        },
      );
    } catch (error) {
      if (
        isAborted(signal) ||
        (isDomainProviderError(error) && error.code === "cancelled")
      ) {
        return { kind: "cancelled" };
      }
      return {
        kind: "error",
        issue: issue(
          entry.descriptor.id,
          "module_error",
          boundedMessage(error),
        ),
      };
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
    }

    if (expired || raw === DEADLINE_EXCEEDED) {
      return {
        kind: "timeout",
        issue: budgetIssue(
          entry.descriptor.id,
          `module ${entry.descriptor.id} exceeded the ${label} budget; cancellation was signalled but is cooperative`,
        ),
      };
    }
    // A result that races with caller cancellation is not accepted.
    if (isAborted(signal)) {
      return { kind: "cancelled" };
    }

    try {
      return {
        kind: "ok",
        value: parse(raw, `module ${entry.descriptor.id} ${label}`),
      };
    } catch (error) {
      return {
        kind: "error",
        issue: issue(
          entry.descriptor.id,
          "invalid_module_result",
          boundedMessage(error),
        ),
      };
    }
  }

  return {
    register(module: CognitiveModule): CognitiveModuleState {
      const descriptor = parseCognitiveModuleDescriptor(
        module.descriptor,
        "module.descriptor",
      );
      if (entries.has(descriptor.id)) {
        throw invalid(
          `module ${descriptor.id} is already registered`,
          "module.id",
        );
      }
      const entry: RegistryEntry = {
        module,
        descriptor,
        status: "registered",
        disposeCalled: false,
      };
      entries.set(descriptor.id, entry);
      return stateOf(entry);
    },

    async initialize(moduleId: string): Promise<CognitiveModuleState> {
      const entry = requireEntry(moduleId);
      if (
        entry.status === "available" ||
        entry.status === "activated" ||
        entry.status === "evaluated"
      ) {
        return stateOf(entry);
      }
      if (entry.status !== "registered") {
        throw invalid(
          `module ${moduleId} cannot initialize from ${entry.status}`,
          "moduleId",
        );
      }
      try {
        await entry.module.initialize({ scope, budget });
        entry.status = "available";
      } catch (error) {
        entry.status = "failed";
        throw error;
      }
      return stateOf(entry);
    },

    activate(moduleId: string): CognitiveModuleState {
      const entry = requireEntry(moduleId);
      if (entry.status === "activated") {
        return stateOf(entry);
      }
      if (entry.status !== "available") {
        throw invalid(
          `module ${moduleId} cannot activate from ${entry.status}`,
          "moduleId",
        );
      }
      entry.status = "activated";
      return stateOf(entry);
    },

    retain(moduleId: string): CognitiveModuleState {
      const entry = requireEntry(moduleId);
      if (entry.status === "activated") {
        return stateOf(entry);
      }
      if (entry.status !== "evaluated") {
        throw invalid(
          `module ${moduleId} cannot be retained from ${entry.status}`,
          "moduleId",
        );
      }
      entry.status = "activated";
      return stateOf(entry);
    },

    async release(moduleId: string): Promise<CognitiveModuleState> {
      const entry = requireEntry(moduleId);
      if (entry.status === "released") {
        return stateOf(entry);
      }
      if (entry.status === "registered") {
        entry.status = "released";
        return stateOf(entry);
      }
      if (entry.disposeCalled) {
        return stateOf(entry);
      }
      entry.disposeCalled = true;
      try {
        await entry.module.dispose();
        entry.status = "released";
      } catch (error) {
        entry.status = "failed";
        throw error;
      }
      return stateOf(entry);
    },

    status(moduleId: string): CognitiveModuleState | undefined {
      const entry = entries.get(moduleId);
      return entry === undefined ? undefined : stateOf(entry);
    },

    list(): readonly CognitiveModuleState[] {
      return [...entries.values()].map(stateOf);
    },

    async contributeContext(
      request: CognitiveContextRequest,
    ): Promise<CognitiveContextResult> {
      const parsed = parseCognitiveContextRequest(request);
      assertTrustedScope(parsed.context.scope);
      const effectiveBudget = clampBudget(
        parsed.budget ?? budget,
        budget,
      );
      const moduleRequest: CognitiveContextRequest = {
        ...parsed,
        budget: effectiveBudget,
      };
      const deadline = deadlineFor(
        effectiveBudget,
        parsed.context.signal,
      );
      const diagnostics = createDiagnostics();
      const selected = selectActive(parsed.moduleIds, diagnostics);
      const modules: CognitiveModuleContribution[] = [];
      const findings: CognitiveFinding[] = [];
      const references: EvidenceRef[] = [];
      const states: CognitiveStateSummary[] = [];
      const followUp: CognitiveFollowUpRequest[] = [];
      const summaries: string[] = [];
      let stop = false;

      for (const entry of selected) {
        if (stop) {
          break;
        }
        const outcome = await invokeModule(
          entry,
          deadline,
          parsed.context.signal,
          (moduleSignal) =>
            entry.module.contributeContext({
              ...moduleRequest,
              context: { ...moduleRequest.context, signal: moduleSignal },
            }),
          parseCognitiveContextContribution,
          "contribution",
        );
        if (outcome.kind === "cancelled") {
          throw cancelled();
        }
        if (outcome.kind === "timeout") {
          markTruncated(diagnostics, outcome.issue);
          addFailed(diagnostics, entry.descriptor.id);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          break;
        }
        if (outcome.kind === "error") {
          diagnostics.completeness = "partial";
          addFailed(diagnostics, entry.descriptor.id);
          diagnostics.issues.push(outcome.issue);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          continue;
        }

        const contribution = outcome.value;
        modules.push({
          moduleId: entry.descriptor.id,
          status: "ok",
          contribution,
        });
        summaries.push(contribution.summary);
        if (contribution.state !== undefined) {
          states.push(contribution.state);
        }
        mergeDiagnostics(diagnostics, contribution.diagnostics);
        if (
          appendFindings(findings, contribution.findings, effectiveBudget.maxCandidates)
        ) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "finding budget reached"),
          );
          stop = true;
        }
        if (appendReferences(references, contribution.references)) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "reference budget reached"),
          );
          stop = true;
        }
        if (contribution.followUp !== undefined) {
          if (
            appendFollowUp(
              followUp,
              contribution.followUp,
              effectiveBudget.maxCandidates,
            )
          ) {
            markTruncated(
              diagnostics,
              budgetIssue(CORE_MODULE_ID, "follow-up budget reached"),
            );
            stop = true;
          }
        }
      }

      return {
        summary: boundedSummary(summaries),
        findings,
        references,
        states,
        followUp,
        diagnostics: finalizeDiagnostics(diagnostics),
        modules,
      };
    },

    async evaluate(
      request: CognitiveEvaluationRequest,
    ): Promise<CognitiveEvaluationAggregate> {
      const parsed = parseCognitiveEvaluationRequest(request);
      assertTrustedScope(parsed.context.scope);
      const effectiveBudget = clampBudget(
        parsed.budget ?? budget,
        budget,
      );
      const moduleRequest: CognitiveEvaluationRequest = {
        ...parsed,
        budget: effectiveBudget,
      };
      const deadline = deadlineFor(
        effectiveBudget,
        parsed.context.signal,
      );
      const diagnostics = createDiagnostics();
      const selected = selectActive(parsed.moduleIds, diagnostics);
      const modules: CognitiveModuleEvaluation[] = [];
      const findings: CognitiveFinding[] = [];
      const references: EvidenceRef[] = [];
      const summaries: string[] = [];
      const statuses: CognitiveAssessmentStatus[] = [];
      const confidences: Confidence[] = [];
      // Single payload view: module entries keep status/summary only, and the
      // capped payload lives here with its moduleId provenance. The payload is
      // never duplicated on modules[].result.
      const domainResults: {
        moduleId: string;
        result: CognitiveDomainResults;
      }[] = [];
      let stop = false;

      for (const entry of selected) {
        if (stop) {
          break;
        }
        const outcome = await invokeModule(
          entry,
          deadline,
          parsed.context.signal,
          (moduleSignal) =>
            entry.module.evaluate({
              ...moduleRequest,
              context: { ...moduleRequest.context, signal: moduleSignal },
            }),
          parseCognitiveEvaluationResult,
          "evaluation",
        );
        if (outcome.kind === "cancelled") {
          throw cancelled();
        }
        if (outcome.kind === "timeout") {
          markTruncated(diagnostics, outcome.issue);
          addFailed(diagnostics, entry.descriptor.id);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          break;
        }
        if (outcome.kind === "error") {
          diagnostics.completeness = "partial";
          addFailed(diagnostics, entry.descriptor.id);
          diagnostics.issues.push(outcome.issue);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          continue;
        }

        const result = outcome.value;
        entry.status = "evaluated";
        // Payloads live only in the aggregate's flattened view; module entries
        // keep status/summary and never duplicate the payload on serialization.
        let moduleResult: CognitiveEvaluationResult = result;
        if (result.domainResults !== undefined) {
          const { domainResults: payload, ...withoutPayload } = result;
          moduleResult = withoutPayload;
          const capped = truncateDomainResults(
            payload,
            effectiveBudget.maxDomainResults ?? DEFAULT_COGNITIVE_BUDGET.maxDomainResults!,
            effectiveBudget.maxResultBytes ?? DEFAULT_COGNITIVE_BUDGET.maxResultBytes!,
          );
          if (capped === undefined) {
            markTruncated(
              diagnostics,
              budgetIssue(
                entry.descriptor.id,
                "domainResults exceed the payload budget and cannot be safely truncated",
              ),
            );
          } else {
            if (capped.truncated === true) {
              markTruncated(
                diagnostics,
                budgetIssue(
                  entry.descriptor.id,
                  `domainResults truncated by ${capped.omittedEntries ?? 0} entries`,
                ),
              );
            }
            domainResults.push({
              moduleId: entry.descriptor.id,
              result: capped,
            });
          }
        }
        modules.push({
          moduleId: entry.descriptor.id,
          status: "ok",
          result: moduleResult,
        });
        summaries.push(result.summary);
        statuses.push(result.status);
        confidences.push(result.confidence);
        mergeDiagnostics(diagnostics, result.diagnostics);
        if (
          appendFindings(findings, result.findings, effectiveBudget.maxCandidates)
        ) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "finding budget reached"),
          );
          stop = true;
        }
        if (appendReferences(references, result.references)) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "reference budget reached"),
          );
          stop = true;
        }
      }

      let status: CognitiveAssessmentStatus;
      if (statuses.length === 0) {
        if (diagnostics.truncated) {
          status = "budget-truncated";
        } else if (
          modules.length > 0 &&
          modules.every((entry) => entry.status === "failed")
        ) {
          status = "failed";
        } else {
          status = "unknown";
        }
      } else if (diagnostics.truncated) {
        status = "partial";
      } else if (statuses.every((entry) => entry === statuses[0])) {
        status = statuses[0] as CognitiveAssessmentStatus;
      } else {
        status = "partial";
      }

      const uniqueConfidences = new Set(confidences.map(confidenceKeyFromConfidence));
      const confidence: Confidence =
        uniqueConfidences.size === 1
          ? confidences[0] ?? { kind: "unknown" }
          : { kind: "unknown" };

      return {
        status,
        summary: boundedSummary(summaries),
        findings,
        references,
        confidence,
        diagnostics: finalizeDiagnostics(diagnostics),
        modules,
        ...(domainResults.length === 0 ? {} : { domainResults }),
      };
    },

    async handleEvent(
      event: CognitiveEvent,
    ): Promise<CognitiveEventAggregate> {
      const parsed = parseCognitiveEvent(event);
      assertTrustedScope(parsed.context.scope);
      const deadline = deadlineFor(budget, parsed.context.signal);
      const diagnostics = createDiagnostics();
      const modules: CognitiveModuleEvent[] = [];
      const findings: CognitiveFinding[] = [];
      const references: EvidenceRef[] = [];
      const followUp: CognitiveFollowUpRequest[] = [];
      const summaries: string[] = [];
      let accepted = false;
      let stop = false;

      const selected = [...entries.values()].filter(
        (entry) =>
          isActive(entry) &&
          typeof entry.module.handleEvent === "function",
      );
      if (selected.length === 0) {
        diagnostics.completeness = "partial";
        diagnostics.issues.push(
          issue(
            CORE_MODULE_ID,
            "no_active_modules",
            "no activated module handles events",
          ),
        );
      }

      for (const entry of selected) {
        if (stop) {
          break;
        }
        const outcome = await invokeModule(
          entry,
          deadline,
          parsed.context.signal,
          (moduleSignal) =>
            entry.module.handleEvent!({
              ...parsed,
              context: { ...parsed.context, signal: moduleSignal },
            }),
          (raw, path) =>
            raw === undefined ? undefined : parseCognitiveEventResult(raw, path),
          "event",
        );
        if (outcome.kind === "cancelled") {
          throw cancelled();
        }
        if (outcome.kind === "timeout") {
          markTruncated(diagnostics, outcome.issue);
          addFailed(diagnostics, entry.descriptor.id);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          break;
        }
        if (outcome.kind === "error") {
          diagnostics.completeness = "partial";
          addFailed(diagnostics, entry.descriptor.id);
          diagnostics.issues.push(outcome.issue);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          continue;
        }

        const result = outcome.value;
        if (result === undefined) {
          modules.push({ moduleId: entry.descriptor.id, status: "ok" });
          continue;
        }
        modules.push({
          moduleId: entry.descriptor.id,
          status: "ok",
          result,
        });
        accepted = accepted || result.accepted;
        if (result.summary !== undefined) {
          summaries.push(result.summary);
        }
        mergeDiagnostics(diagnostics, result.diagnostics);
        if (result.findings !== undefined) {
          if (
            appendFindings(findings, result.findings, budget.maxCandidates)
          ) {
            markTruncated(
              diagnostics,
              budgetIssue(CORE_MODULE_ID, "finding budget reached"),
            );
            stop = true;
          }
        }
        if (result.references !== undefined) {
          if (appendReferences(references, result.references)) {
            markTruncated(
              diagnostics,
              budgetIssue(CORE_MODULE_ID, "reference budget reached"),
            );
            stop = true;
          }
        }
        if (result.followUp !== undefined) {
          if (
            appendFollowUp(followUp, result.followUp, budget.maxCandidates)
          ) {
            markTruncated(
              diagnostics,
              budgetIssue(CORE_MODULE_ID, "follow-up budget reached"),
            );
            stop = true;
          }
        }
      }

      return {
        accepted,
        ...(summaries.length === 0
          ? {}
          : { summary: boundedSummary(summaries) }),
        findings,
        references,
        followUp,
        diagnostics: finalizeDiagnostics(diagnostics),
        modules,
      };
    },

    async reflect(
      request: CognitiveReflectionRequest,
    ): Promise<CognitiveReflectionAggregate> {
      const parsed = parseCognitiveReflectionRequest(request);
      assertTrustedScope(parsed.context.scope);
      const effectiveBudget = clampBudget(
        parsed.budget ?? budget,
        budget,
      );
      const moduleRequest: CognitiveReflectionRequest = {
        ...parsed,
        budget: effectiveBudget,
      };
      const deadline = deadlineFor(
        effectiveBudget,
        parsed.context.signal,
      );
      const diagnostics = createDiagnostics();
      const modules: CognitiveModuleReflection[] = [];
      const findings: CognitiveFinding[] = [];
      const references: EvidenceRef[] = [];
      const followUp: CognitiveFollowUpRequest[] = [];
      const summaries: string[] = [];
      let stop = false;

      const selected = selectActive(parsed.moduleIds, diagnostics).filter(
        (entry) => {
          if (typeof entry.module.reflect === "function") {
            return true;
          }
          diagnostics.completeness = "partial";
          addNotQueried(diagnostics, entry.descriptor.id);
          diagnostics.issues.push(
            issue(
              entry.descriptor.id,
              "unsupported_operation",
              `module ${entry.descriptor.id} does not support reflection`,
            ),
          );
          return false;
        },
      );
      if (selected.length === 0) {
        diagnostics.completeness = "partial";
        if (
          !diagnostics.issues.some(
            (entry) => entry.code === "no_active_modules",
          )
        ) {
          diagnostics.issues.push(
            issue(
              CORE_MODULE_ID,
              "no_active_modules",
              "no activated module supports reflection",
            ),
          );
        }
        return {
          summary: "",
          findings,
          references,
          followUp,
          diagnostics: finalizeDiagnostics(diagnostics),
          modules,
        };
      }

      for (const entry of selected) {
        if (stop) {
          break;
        }
        const outcome = await invokeModule(
          entry,
          deadline,
          parsed.context.signal,
          (moduleSignal) =>
            entry.module.reflect!({
              ...moduleRequest,
              context: { ...moduleRequest.context, signal: moduleSignal },
            }),
          parseCognitiveReflectionResult,
          "reflection",
        );
        if (outcome.kind === "cancelled") {
          throw cancelled();
        }
        if (outcome.kind === "timeout") {
          markTruncated(diagnostics, outcome.issue);
          addFailed(diagnostics, entry.descriptor.id);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          break;
        }
        if (outcome.kind === "error") {
          diagnostics.completeness = "partial";
          addFailed(diagnostics, entry.descriptor.id);
          diagnostics.issues.push(outcome.issue);
          modules.push({
            moduleId: entry.descriptor.id,
            status: "failed",
            issue: outcome.issue,
          });
          continue;
        }

        const result = outcome.value;
        modules.push({
          moduleId: entry.descriptor.id,
          status: "ok",
          result,
        });
        summaries.push(result.summary);
        mergeDiagnostics(diagnostics, result.diagnostics);
        if (
          appendFindings(findings, result.findings, effectiveBudget.maxCandidates)
        ) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "finding budget reached"),
          );
          stop = true;
        }
        if (appendReferences(references, result.references)) {
          markTruncated(
            diagnostics,
            budgetIssue(CORE_MODULE_ID, "reference budget reached"),
          );
          stop = true;
        }
        if (result.followUp !== undefined) {
          if (
            appendFollowUp(
              followUp,
              result.followUp,
              effectiveBudget.maxCandidates,
            )
          ) {
            markTruncated(
              diagnostics,
              budgetIssue(CORE_MODULE_ID, "follow-up budget reached"),
            );
            stop = true;
          }
        }
      }

      return {
        summary: boundedSummary(summaries),
        findings,
        references,
        followUp,
        diagnostics: finalizeDiagnostics(diagnostics),
        modules,
      };
    },

    async dispose(): Promise<void> {
      let firstError: unknown;
      for (const entry of entries.values()) {
        if (entry.status === "released") {
          continue;
        }
        if (entry.status === "registered") {
          entry.status = "released";
          continue;
        }
        if (entry.disposeCalled) {
          continue;
        }
        entry.disposeCalled = true;
        try {
          await entry.module.dispose();
          entry.status = "released";
        } catch (error) {
          entry.status = "failed";
          firstError ??= error;
        }
      }
      if (firstError !== undefined) {
        throw firstError;
      }
    },
  };
}

function confidenceKeyFromConfidence(confidence: Confidence): string {
  if (confidence.kind === "unknown") {
    return "unknown";
  }
  if (confidence.kind === "qualitative") {
    return `qualitative:${confidence.level}`;
  }
  return `numeric:${confidence.value}`;
}
