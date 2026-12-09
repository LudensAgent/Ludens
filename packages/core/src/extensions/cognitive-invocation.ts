/**
 * Bounded Core consumer for explicit cognitive-module invocation.
 *
 * L7 selects an operation and module set; Core supplies trusted scope/actor,
 * budget, cancellation and result validation. This is not an AgentLoop, tool
 * registry or authorization grant. P3 summaries and P7 asset reads remain
 * separate paths and never invoke the registry implicitly.
 */

import type {
  ResourceDiagnostics,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  DEFAULT_COGNITIVE_BUDGET,
  type CognitiveAssessmentStatus,
  type CognitiveBudget,
  type CognitiveEvaluationSubject,
} from "@ludensagent/cognitive-resources/cognition";
import type {
  CognitiveContextResult,
  CognitiveEvaluationAggregate,
  CognitiveEvent,
  CognitiveEventAggregate,
  CognitiveReflectionAggregate,
  CognitiveRegistry,
} from "@ludensagent/cognitive-resources/cognition";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  mapDomainProviderError,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
export const COGNITIVE_INVOCATION_OPERATIONS = [
  "context",
  "evaluate",
  "reflect",
  "event",
] as const;

export type CognitiveInvocationOperation =
  (typeof COGNITIVE_INVOCATION_OPERATIONS)[number];

export interface CognitiveInvocationModule {
  readonly id: string;
  /** Optional exact module version; mismatch is rejected. */
  readonly version?: string;
}

interface InvocationBase {
  readonly modules?: readonly CognitiveInvocationModule[];
  readonly budget?: CognitiveBudget;
  readonly signal?: AbortSignal;
}

export type CognitiveInvocationRequest =
  | (InvocationBase & {
      readonly operation: "context";
      readonly topic: string;
      readonly projectId?: string;
      readonly planId?: string;
    })
  | (InvocationBase & {
      readonly operation: "evaluate";
      readonly subject: CognitiveEvaluationSubject;
    })
  | (InvocationBase & {
      readonly operation: "reflect";
      readonly topic: string;
    })
  | (InvocationBase & {
      readonly operation: "event";
      readonly event: Omit<CognitiveEvent, "context">;
    });

export type CognitiveInvocationStatus =
  | "complete"
  | "partial"
  | "unsupported"
  | "unavailable";

export type CognitiveInvocationResult =
  | {
      readonly operation: "context";
      readonly status: CognitiveInvocationStatus;
      readonly result: CognitiveContextResult;
    }
  | {
      readonly operation: "evaluate";
      readonly status: CognitiveInvocationStatus;
      readonly result: CognitiveEvaluationAggregate;
    }
  | {
      readonly operation: "reflect";
      readonly status: CognitiveInvocationStatus;
      readonly result: CognitiveReflectionAggregate;
    }
  | {
      readonly operation: "event";
      readonly status: CognitiveInvocationStatus;
      readonly result: CognitiveEventAggregate;
    };

export interface CognitiveInvocationPortOptions {
  readonly registry: CognitiveRegistry;
  /** Trusted scope supplied by composition; requests cannot override it. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  /** Trusted budget ceiling for queueing and per-call narrowing. */
  readonly budget?: CognitiveBudget;
  readonly clock?: () => number;
}

export interface CognitiveInvocationPort {
  readonly scope: ResourceScope;
  invoke(
    request: CognitiveInvocationRequest,
  ): Promise<CognitiveInvocationResult>;
}

function invalid(message: string, field: string): ExtensionError {
  return new ExtensionError("invalid_input", message, {
    details: { field },
  });
}

function statusFromDiagnostics(
  diagnostics: ResourceDiagnostics,
): CognitiveInvocationStatus {
  return diagnostics.truncated || diagnostics.completeness === "partial"
    ? "partial"
    : "complete";
}

const EVALUATION_STATUS_MAP: Readonly<
  Record<CognitiveAssessmentStatus, CognitiveInvocationStatus>
> = {
  complete: "complete",
  partial: "partial",
  "budget-truncated": "partial",
  unsupported: "unsupported",
  unavailable: "unavailable",
  blocked: "partial",
  failed: "partial",
  stale: "partial",
  unknown: "partial",
};

function assertModules(
  registry: CognitiveRegistry,
  modules: readonly CognitiveInvocationModule[] | undefined,
): void {
  if (modules === undefined) {
    return;
  }
  const seen = new Set<string>();
  for (const module of modules) {
    if (module.id.length === 0 || seen.has(module.id)) {
      throw invalid(
        "module ids must be non-empty and unique",
        "modules",
      );
    }
    seen.add(module.id);
    const state = registry.status(module.id);
    if (
      module.version !== undefined &&
      state !== undefined &&
      state.version !== module.version
    ) {
      throw new ExtensionError(
        "unsupported_operation",
        `cognitive module ${module.id} version ${state.version} does not match ${module.version}`,
        { details: { moduleId: module.id } },
      );
    }
  }
}

function moduleIds(
  modules: readonly CognitiveInvocationModule[] | undefined,
): readonly string[] | undefined {
  return modules === undefined ? undefined : modules.map((module) => module.id);
}

export function createCognitiveInvocationPort(
  options: CognitiveInvocationPortOptions,
): CognitiveInvocationPort {
  const clock = options.clock ?? Date.now;
  const budget = options.budget ?? DEFAULT_COGNITIVE_BUDGET;
  let tail: Promise<unknown> = Promise.resolve();

  async function invokeExclusive(
    request: CognitiveInvocationRequest,
  ): Promise<CognitiveInvocationResult> {
    if (request.operation === "event") {
      if (request.modules !== undefined) {
        throw invalid(
          "event dispatch selects active handlers; modules is not allowed",
          "modules",
        );
      }
      if (request.budget !== undefined) {
        throw invalid(
          "event dispatch uses the registry budget; budget is not allowed",
          "budget",
        );
      }
    }
    assertModules(options.registry, request.modules);
    const context = {
      scope: options.scope,
      ...(options.actorId === undefined
        ? {}
        : { actorId: options.actorId }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
    const ids = moduleIds(request.modules);
    try {
      if (request.operation === "context") {
        const result = await options.registry.contributeContext({
          context,
          topic: request.topic,
          ...(request.projectId === undefined
            ? {}
            : { projectId: request.projectId }),
          ...(request.planId === undefined
            ? {}
            : { planId: request.planId }),
          ...(ids === undefined ? {} : { moduleIds: ids }),
          ...(request.budget === undefined
            ? {}
            : { budget: request.budget }),
        });
        return {
          operation: "context",
          status: statusFromDiagnostics(result.diagnostics),
          result,
        };
      }
      if (request.operation === "evaluate") {
        const result = await options.registry.evaluate({
          context,
          subject: request.subject,
          ...(ids === undefined ? {} : { moduleIds: ids }),
          ...(request.budget === undefined
            ? {}
            : { budget: request.budget }),
        });
        return {
          operation: "evaluate",
          status: EVALUATION_STATUS_MAP[result.status],
          result,
        };
      }
      if (request.operation === "reflect") {
        const result = await options.registry.reflect({
          context,
          topic: request.topic,
          ...(ids === undefined ? {} : { moduleIds: ids }),
          ...(request.budget === undefined
            ? {}
            : { budget: request.budget }),
        });
        return {
          operation: "reflect",
          status: statusFromDiagnostics(result.diagnostics),
          result,
        };
      }
      const event: CognitiveEvent = {
        id: request.event.id,
        type: request.event.type,
        occurredAt: request.event.occurredAt,
        context,
        ...(request.event.subject === undefined
          ? {}
          : { subject: request.event.subject }),
      };
      const result = await options.registry.handleEvent(event);
      return {
        operation: "event",
        status: statusFromDiagnostics(result.diagnostics),
        result,
      };
    } catch (error) {
      throw mapDomainProviderError(error, "cognitive-registry");
    }
  }

  return {
    scope: options.scope,
    invoke(
      request: CognitiveInvocationRequest,
    ): Promise<CognitiveInvocationResult> {
      if (!COGNITIVE_INVOCATION_OPERATIONS.includes(request.operation)) {
        return Promise.reject(
          invalid("is not a supported cognitive operation", "operation"),
        );
      }
      if (request.signal?.aborted === true) {
        return Promise.reject(
          new ExtensionError("cancelled", "cognitive invocation was cancelled"),
        );
      }
      const startedAt = clock();
      return new Promise<CognitiveInvocationResult>((resolve, reject) => {
        let settled = false;
        const cleanup = (): void => {
          request.signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = (): void => {
          settled = true;
          cleanup();
          reject(
            new ExtensionError("cancelled", "cognitive invocation was cancelled"),
          );
        };
        request.signal?.addEventListener("abort", onAbort, { once: true });

        const run = tail.then(async () => {
          if (settled) {
            return undefined;
          }
          const queueMs = clock() - startedAt;
          const requestedBudget = request.budget ?? budget;
          if (
            request.operation === "event" &&
            queueMs > requestedBudget.maxAnalysisMs
          ) {
            throw new ExtensionError(
              "provider_timeout",
              "event invocation exceeded its queue budget",
              { details: { operation: "event" } },
            );
          }
          if (request.operation === "event") {
            return invokeExclusive(request);
          }
          const remainingMs = Math.max(
            1,
            requestedBudget.maxAnalysisMs - queueMs,
          );
          return invokeExclusive({
            ...request,
            budget: { ...requestedBudget, maxAnalysisMs: remainingMs },
          });
        });
        tail = run.then(
          () => undefined,
          () => undefined,
        );
        run.then(
          (value) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            resolve(value as CognitiveInvocationResult);
          },
          (error: unknown) => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            reject(error);
          },
        );
      });
    },
  };
}
