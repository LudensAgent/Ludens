/**
 * Per-analysis cognitive invocation port.
 *
 * L7 selects explicit module ids and exact input refs. Composition supplies a
 * trusted input resolver and one module factory per selectable module. Every
 * analysis builds its own registry/module instances, so no request state is
 * written onto a shared long-lived module. The port never selects modules,
 * goals or additional resources on its own.
 */

import type {
  CognitiveContextResult,
  CognitiveEvaluationAggregate,
} from "@ludens/cognitive-resources/cognition";
import {
  COGNITIVE_BUDGET_LIMITS,
  DEFAULT_COGNITIVE_BUDGET,
  createCognitiveRegistry,
  type CognitiveBudget,
  type CognitiveModule,
} from "@ludens/cognitive-resources/cognition";
import { parseCognitiveBudget } from "@ludens/cognitive-resources/cognition";
import {
  parseResourceRef,
  type ResourceDiagnostics,
  type ResourceRef,
  type ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import {
  createCognitiveInvocationPort,
  type CognitiveInvocationResult,
  type CognitiveInvocationStatus,
} from "@ludens/core/extensions/cognitive-invocation.ts";
import { ExtensionError } from "@ludens/core/extensions/errors.ts";

/** Default and hard ceiling for explicit module selection. */
export const COGNITIVE_ANALYSIS_MAX_MODULES = 4;
export const COGNITIVE_ANALYSIS_MAX_INPUT_REFS = 32;

export type CognitiveAnalysisOperation = "context" | "evaluate";

export interface CognitiveAnalysisSubject {
  readonly kind: "project";
  readonly projectId: string;
}

export interface CognitiveStockTargetInput {
  readonly id?: string;
  readonly resourceId: string;
  readonly reserve: number;
  readonly protected?: number;
  readonly unit?: string;
  readonly note?: string;
}

export interface CognitiveEconomicCandidateInput {
  readonly id: string;
  readonly label: string;
  readonly resources?: readonly {
    readonly resourceId: string;
    readonly amount?: number;
    readonly unit?: string;
    readonly note?: string;
  }[];
  readonly time?:
    | { readonly status: "known"; readonly value: number; readonly unit: string }
    | { readonly status: "unknown"; readonly reason?: string };
  readonly durability?: string;
  readonly space?: { readonly value: number; readonly unit: string };
  readonly risks?: readonly string[];
  readonly benefits?: readonly string[];
  readonly displaces?: readonly string[];
  readonly assumptions?: readonly string[];
  readonly unknowns?: readonly string[];
}

interface CognitiveEconomicInputs {
  /** Agent-declared reserve intent and hypothetical costs for this analysis only. */
  readonly stockTargets?: readonly CognitiveStockTargetInput[];
  readonly candidates?: readonly CognitiveEconomicCandidateInput[];
}

export interface CognitiveAnalysisRequest extends CognitiveEconomicInputs {
  readonly operation: CognitiveAnalysisOperation;
  /** Explicit selection; never expanded from all registered modules. */
  readonly moduleIds: readonly string[];
  /** Exact refs already chosen by L7; resolved by trusted composition. */
  readonly inputRefs: readonly ResourceRef[];
  readonly topic?: string;
  readonly projectId?: string;
  readonly planId?: string;
  readonly subject?: CognitiveAnalysisSubject;
  /** Request may narrow the trusted ceiling; it can never raise it. */
  readonly budget?: CognitiveBudget;
  readonly signal?: AbortSignal;
}

export interface ResolveCognitiveInputsRequest extends CognitiveEconomicInputs {
  readonly moduleIds: readonly string[];
  readonly refs: readonly ResourceRef[];
  readonly signal?: AbortSignal;
}

/**
 * Result of mapping caller-chosen exact refs to typed module inputs. A missing
 * state entry means "no typed state was available for this module"; the
 * module reports that honestly and the analysis stays partial.
 */
export interface CognitiveInputResolution {
  readonly states: ReadonlyMap<string, unknown>;
  /** Exact refs the trusted resolver actually read. Never inferred here. */
  readonly retrievedRefs: readonly ResourceRef[];
  readonly diagnostics: ResourceDiagnostics;
}

export interface CognitiveAnalysisTrace {
  /** Module ids the caller requested, including unconfigured ones. */
  readonly requestedModuleIds: readonly string[];
  /** Requested modules that were configured and actually invoked. */
  readonly selectedModuleIds: readonly string[];
  /** Exact refs the caller selected for this analysis. */
  readonly selectedRefs: readonly ResourceRef[];
  /** Exact refs the trusted resolver reported as actually read. */
  readonly retrievedRefs: readonly ResourceRef[];
  /**
   * Injected context is owned by the Context Engine and is intentionally not
   * duplicated here; its own trace remains the authority.
   */
}

export type CognitiveAnalysisStatus =
  | CognitiveInvocationStatus
  | "unsupported";

export type CognitiveAnalysisResult =
  | {
      readonly operation: "context";
      readonly status: CognitiveAnalysisStatus;
      readonly result: CognitiveContextResult;
      readonly diagnostics: ResourceDiagnostics;
      readonly moduleIds: readonly string[];
      readonly inputRefs: readonly ResourceRef[];
      readonly trace: CognitiveAnalysisTrace;
    }
  | {
      readonly operation: "evaluate";
      readonly status: CognitiveAnalysisStatus;
      readonly result: CognitiveEvaluationAggregate;
      readonly diagnostics: ResourceDiagnostics;
      readonly moduleIds: readonly string[];
      readonly inputRefs: readonly ResourceRef[];
      readonly trace: CognitiveAnalysisTrace;
    };

export interface CognitiveAnalysisPortOptions {
  /** Trusted scope; request arguments cannot override it. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  /** Trusted budget ceiling for every analysis. */
  readonly budget?: CognitiveBudget;
  /** One factory per module id the composition explicitly exposes. */
  readonly moduleFactories: ReadonlyMap<
    string,
    (state: unknown) => CognitiveModule
  >;
  /** Trusted reader/resolver; owns provider authorization for each ref. */
  readonly resolveInputs: (
    request: ResolveCognitiveInputsRequest,
  ) => Promise<CognitiveInputResolution>;
  readonly clock?: () => number;
}

export interface CognitiveAnalysisPort {
  readonly scope: ResourceScope;
  analyze(request: CognitiveAnalysisRequest): Promise<CognitiveAnalysisResult>;
}

function invalid(message: string, field: string): ExtensionError {
  return new ExtensionError("invalid_input", message, { details: { field } });
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function narrowBudget(
  requested: CognitiveBudget | undefined,
  ceiling: CognitiveBudget,
): CognitiveBudget {
  if (requested === undefined) {
    return ceiling;
  }
  const parsed = parseCognitiveBudget(
    { ...DEFAULT_COGNITIVE_BUDGET, ...requested },
    "budget",
  );
  const cap = (left: number, right: number): number => Math.min(left, right);
  return {
    maxDepth: cap(parsed.maxDepth, ceiling.maxDepth),
    maxCandidates: cap(parsed.maxCandidates, ceiling.maxCandidates),
    maxTasks: cap(parsed.maxTasks, ceiling.maxTasks),
    maxAnalysisMs: cap(parsed.maxAnalysisMs, ceiling.maxAnalysisMs),
    maxResultBytes: cap(
      parsed.maxResultBytes ?? COGNITIVE_BUDGET_LIMITS.maxResultBytes,
      ceiling.maxResultBytes ?? COGNITIVE_BUDGET_LIMITS.maxResultBytes,
    ),
    maxDomainResults: cap(
      parsed.maxDomainResults ?? COGNITIVE_BUDGET_LIMITS.maxDomainResults,
      ceiling.maxDomainResults ?? COGNITIVE_BUDGET_LIMITS.maxDomainResults,
    ),
  };
}

function budgetExceeded(maxAnalysisMs: number): ExtensionError {
  return new ExtensionError(
    "provider_timeout",
    "cognitive analysis exceeded its analysis budget",
    { details: { maxAnalysisMs } },
  );
}

function partialDiagnostics(
  base: ResourceDiagnostics,
  missingModuleIds: readonly string[],
): ResourceDiagnostics {
  const issues = [
    ...base.issues,
    ...missingModuleIds.map((moduleId) => ({
      providerId: moduleId,
      code: "module_not_configured",
      retryable: false,
      message: `module ${moduleId} has no configured factory in this composition`,
    })),
  ];
  return {
    completeness:
      base.completeness === "partial" || missingModuleIds.length > 0
        ? "partial"
        : "complete",
    failedProviderIds: [...base.failedProviderIds],
    notQueriedProviderIds: [
      ...base.notQueriedProviderIds,
      ...missingModuleIds,
    ],
    truncated: base.truncated,
    issues,
    ...(base.nextCursor === undefined ? {} : { nextCursor: base.nextCursor }),
  };
}

export function createCognitiveAnalysisPort(
  options: CognitiveAnalysisPortOptions,
): CognitiveAnalysisPort {
  const ceiling = options.budget ?? DEFAULT_COGNITIVE_BUDGET;
  const clock = options.clock ?? Date.now;

  return {
    scope: options.scope,

    async analyze(
      request: CognitiveAnalysisRequest,
    ): Promise<CognitiveAnalysisResult> {
      if (
        request.operation !== "context" &&
        request.operation !== "evaluate"
      ) {
        throw invalid(
          "must be context or evaluate",
          "operation",
        );
      }
      if (request.moduleIds.length === 0) {
        throw invalid(
          "must select at least one module id",
          "moduleIds",
        );
      }
      if (request.moduleIds.length > COGNITIVE_ANALYSIS_MAX_MODULES) {
        throw invalid(
          `must select at most ${COGNITIVE_ANALYSIS_MAX_MODULES} modules`,
          "moduleIds",
        );
      }
      const seen = new Set<string>();
      for (const moduleId of request.moduleIds) {
        if (moduleId.length === 0 || seen.has(moduleId)) {
          throw invalid(
            "module ids must be non-empty and unique",
            "moduleIds",
          );
        }
        seen.add(moduleId);
      }
      if (request.inputRefs.length > COGNITIVE_ANALYSIS_MAX_INPUT_REFS) {
        throw invalid(
          `must contain at most ${COGNITIVE_ANALYSIS_MAX_INPUT_REFS} refs`,
          "inputRefs",
        );
      }
      const refs = request.inputRefs.map((ref, index) => {
        const parsed = parseResourceRef(ref, `inputRefs[${index}]`);
        if (parsed.revision === undefined && parsed.contentHash === undefined) {
          throw invalid(
            "must anchor an exact revision or contentHash",
            `inputRefs[${index}]`,
          );
        }
        return parsed;
      });
      if (isAborted(request.signal)) {
        throw new ExtensionError("cancelled", "cognitive analysis was cancelled");
      }
      if (
        request.operation === "evaluate" &&
        (request.subject === undefined ||
          request.subject.kind !== "project" ||
          request.subject.projectId.length === 0)
      ) {
        throw invalid(
          "evaluate requires a project subject",
          "subject",
        );
      }
      if (request.operation === "context" && request.topic === undefined) {
        throw invalid("context requires a topic", "topic");
      }

      const missing = request.moduleIds.filter(
        (moduleId) => !options.moduleFactories.has(moduleId),
      );
      const selected = request.moduleIds.filter((moduleId) =>
        options.moduleFactories.has(moduleId),
      );
      if (selected.length === 0) {
        const diagnostics: ResourceDiagnostics = {
          completeness: "partial",
          failedProviderIds: [],
          notQueriedProviderIds: [...request.moduleIds],
          truncated: false,
          issues: request.moduleIds.map((moduleId) => ({
            providerId: moduleId,
            code: "module_not_configured",
            retryable: false,
            message: `module ${moduleId} has no configured factory in this composition`,
          })),
        };
        throw new ExtensionError(
          "unsupported_operation",
          "no selected module is configured in this composition",
          { details: { diagnostics } },
        );
      }

      const budget = narrowBudget(request.budget, ceiling);
      if (budget.maxAnalysisMs === 0) {
        throw new ExtensionError(
          "provider_timeout",
          "cognitive analysis budget is zero; no analysis work is allowed",
          { details: { maxAnalysisMs: 0 } },
        );
      }
      const startedAt = clock();
      const deadlineAt = startedAt + budget.maxAnalysisMs;
      const controller = new AbortController();
      const onCallerAbort = (): void => {
        controller.abort(request.signal?.reason);
      };
      if (request.signal !== undefined) {
        if (request.signal.aborted) {
          controller.abort(request.signal.reason);
        } else {
          request.signal.addEventListener("abort", onCallerAbort, {
            once: true,
          });
        }
      }
      const timer = setTimeout(() => {
        controller.abort(new Error("analysis deadline"));
      }, budget.maxAnalysisMs);
      let registry: ReturnType<typeof createCognitiveRegistry> | undefined;
      try {
        let resolution: CognitiveInputResolution;
        try {
          resolution = await options.resolveInputs({
            moduleIds: [...selected],
            refs,
            ...(request.stockTargets === undefined ? {} : { stockTargets: request.stockTargets }),
            ...(request.candidates === undefined ? {} : { candidates: request.candidates }),
            signal: controller.signal,
          });
        } catch (error) {
          if (isAborted(request.signal)) {
            throw new ExtensionError(
              "cancelled",
              "cognitive analysis was cancelled",
            );
          }
          if (controller.signal.aborted) {
            throw budgetExceeded(budget.maxAnalysisMs);
          }
          throw error;
        }
        if (isAborted(request.signal)) {
          throw new ExtensionError(
            "cancelled",
            "cognitive analysis was cancelled",
          );
        }
        const remainingMs = deadlineAt - clock();
        if (controller.signal.aborted || remainingMs <= 0) {
          throw budgetExceeded(budget.maxAnalysisMs);
        }
        const runBudget = { ...budget, maxAnalysisMs: remainingMs };
        registry = createCognitiveRegistry({
          scope: options.scope,
          budget: runBudget,
          clock,
        });
        for (const moduleId of selected) {
          const factory = options.moduleFactories.get(moduleId);
          if (factory === undefined) {
            continue;
          }
          const module = factory(resolution.states.get(moduleId));
          registry.register(module);
          await registry.initialize(moduleId);
          registry.activate(moduleId);
        }
        const port = createCognitiveInvocationPort({
          registry,
          scope: options.scope,
          ...(options.actorId === undefined
            ? {}
            : { actorId: options.actorId }),
          budget: runBudget,
          clock,
        });
        let invocation: CognitiveInvocationResult;
        try {
          invocation = await port.invoke(
            invocationRequest(
              request,
              selected,
              runBudget,
              controller.signal,
            ),
          );
        } catch (error) {
          if (isAborted(request.signal)) {
            throw new ExtensionError(
              "cancelled",
              "cognitive analysis was cancelled",
            );
          }
          if (controller.signal.aborted) {
            throw budgetExceeded(budget.maxAnalysisMs);
          }
          throw error;
        }
        if (isAborted(request.signal)) {
          throw new ExtensionError(
            "cancelled",
            "cognitive analysis was cancelled",
          );
        }
        if (controller.signal.aborted) {
          throw budgetExceeded(budget.maxAnalysisMs);
        }
        const elapsedMs = clock() - startedAt;
        if (elapsedMs > budget.maxAnalysisMs) {
          throw budgetExceeded(budget.maxAnalysisMs);
        }
        const diagnostics = partialDiagnostics(
          resolution.diagnostics,
          missing,
        );
        return mapResult(
          invocation,
          diagnostics,
          request.moduleIds,
          selected,
          refs,
          resolution.retrievedRefs,
        );
      } finally {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onCallerAbort);
        if (registry !== undefined) {
          await registry.dispose();
        }
      }
    },
  };
}

function invocationRequest(
  request: CognitiveAnalysisRequest,
  moduleIds: readonly string[],
  budget: CognitiveBudget,
  signal: AbortSignal,
) {
  const modules = moduleIds.map((id) => ({ id }));
  const base = {
    modules,
    budget,
    signal,
  };
  if (request.operation === "context") {
    if (request.topic === undefined) {
      throw invalid("context requires a topic", "topic");
    }
    return {
      operation: "context" as const,
      ...base,
      topic: request.topic,
      ...(request.projectId === undefined
        ? {}
        : { projectId: request.projectId }),
      ...(request.planId === undefined ? {} : { planId: request.planId }),
    };
  }
  if (request.subject === undefined) {
    throw invalid("evaluate requires a project subject", "subject");
  }
  return {
    operation: "evaluate" as const,
    ...base,
    subject: request.subject,
  };
}

function mapResult(
  invocation: CognitiveInvocationResult,
  diagnostics: ResourceDiagnostics,
  requestedModuleIds: readonly string[],
  moduleIds: readonly string[],
  inputRefs: readonly ResourceRef[],
  retrievedRefs: readonly ResourceRef[],
): CognitiveAnalysisResult {
  const trace = {
    requestedModuleIds,
    selectedModuleIds: moduleIds,
    selectedRefs: inputRefs,
    retrievedRefs,
  };
  const status =
    diagnostics.completeness === "partial" &&
    invocation.status === "complete"
      ? "partial"
      : invocation.status;
  if (invocation.operation === "context") {
    return {
      operation: "context",
      status,
      result: invocation.result,
      diagnostics,
      moduleIds,
      inputRefs,
      trace,
    };
  }
  if (invocation.operation === "evaluate") {
    return {
      operation: "evaluate",
      status,
      result: invocation.result,
      diagnostics,
      moduleIds,
      inputRefs,
      trace,
    };
  }
  throw new ExtensionError(
    "unsupported_operation",
    `analysis does not expose ${invocation.operation} invocations`,
  );
}
