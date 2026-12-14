/**
 * L5-side bounded consumption boundary for a SpatialFactsPort.
 *
 * The bridge does not read a game map itself. It verifies that every request
 * belongs to the trusted world/space binding, enforces admission and byte/
 * element budgets, maps cancellation and deadlines, and validates the copied
 * snapshot before any analysis can use it. Core composition maps L3 identity
 * to `SpatialWorldBinding` and constructs this bridge; an Adapter never
 * imports L5 internal types.
 */

import {
  DomainProviderError,
  normalizeDomainProviderError,
} from "@ludensagent/cognitive-resources/contracts/errors";
import type { ResourceDiagnostics } from "@ludensagent/cognitive-resources/contracts";
import {
  assertSpatialBinding,
  spatialScopeKey,
  type SpatialDependencyRef,
  type SpatialScope,
  type SpatialWorkLimits,
  type SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import {
  SPATIAL_FACTS_LIMITS,
  type SpatialAnchorSearchQuery,
  type SpatialAnchorSearchResult,
  type SpatialChangeBatch,
  type SpatialChangeListener,
  type SpatialDescribeQuery,
  type SpatialDescribeResult,
  type SpatialFactsContext,
  type SpatialFactsPort,
  type SpatialReadLimits,
  type SpatialReadPartitionSummariesQuery,
  type SpatialReadPartitionSummariesResult,
  type SpatialReadWindowQuery,
  type SpatialReadWindowResult,
  type SpatialSubscription,
  type SpatialValidateRefsQuery,
  type SpatialValidateRefsResult,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import {
  parseSpatialAnchorSearchQuery,
  parseSpatialAnchorSearchResult,
  parseSpatialChangeBatch,
  parseSpatialDescribeQuery,
  parseSpatialDescribeResult,
  parseSpatialFactsContext,
  parseSpatialReadPartitionSummariesQuery,
  parseSpatialReadPartitionSummariesResult,
  parseSpatialReadWindowQuery,
  parseSpatialReadWindowResult,
  parseSpatialValidateRefsQuery,
  parseSpatialValidateRefsResult,
  parseSpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/validation";

export interface SpatialFactsBridgeOptions {
  readonly port: SpatialFactsPort;
  readonly binding: SpatialWorldBinding;
  readonly clock?: () => number;
  /** Concurrent fact reads; defaults to the contract limit. */
  readonly maxConcurrentReads?: number;
  /** Bounded admission waiters; excess readers are rejected, not queued. */
  readonly maxQueuedReads?: number;
  /**
   * Receives subscription callback failures. Listener errors never propagate
   * into the backend's change dispatch.
   */
  readonly onListenerError?: (error: unknown) => void;
}

export interface SpatialFactsBridgeStats {
  readonly reads: number;
  readonly elements: number;
  readonly snapshotBytes: number;
  readonly rejected: number;
  readonly timedOut: number;
  readonly cancelled: number;
}

export interface SpatialFactsBridge {
  readonly providerId: string;
  readonly binding: SpatialWorldBinding;
  describe(
    query: SpatialDescribeQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialDescribeResult>;
  readWindow(
    query: SpatialReadWindowQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialReadWindowResult>;
  validateRefs(
    query: SpatialValidateRefsQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialValidateRefsResult>;
  subscribeChanges(
    listener: SpatialChangeListener,
    context: SpatialFactsContext,
  ): Promise<SpatialSubscription>;
  searchAnchors?(
    query: SpatialAnchorSearchQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialAnchorSearchResult>;
  readPartitionSummaries?(
    query: SpatialReadPartitionSummariesQuery,
    context: SpatialFactsContext,
  ): Promise<SpatialReadPartitionSummariesResult>;
  stats(): SpatialFactsBridgeStats;
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

function utf8Bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Derives a read limit that never exceeds the analysis budget. A caller may
 * lower a limit but cannot widen it past `SpatialWorkLimits`.
 */
export function deriveSpatialReadLimits(
  limits: SpatialWorkLimits,
): SpatialReadLimits {
  const timeoutMs = Math.max(
    1,
    Math.min(
      limits.remainingWallTimeMs,
      SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
    ),
  );
  return {
    maxElements: Math.min(
      limits.maxElements,
      SPATIAL_FACTS_LIMITS.maxElementsPerRead,
    ),
    maxPartitions: Math.min(
      limits.maxPartitions,
      SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
    ),
    maxSnapshotBytes: Math.min(
      limits.maxSnapshotBytes,
      SPATIAL_FACTS_LIMITS.maxSnapshotBytes,
    ),
    maxResultBytes: Math.min(
      limits.maxResultBytes,
      SPATIAL_FACTS_LIMITS.maxResultBytes,
    ),
    timeoutMs,
  };
}

export function createSpatialFactsBridge(
  options: SpatialFactsBridgeOptions,
): SpatialFactsBridge {
  const binding = parseSpatialWorldBinding(options.binding);
  const providerId = binding.sourceProviderId;
  const maxConcurrent = Math.max(
    1,
    Math.min(
      options.maxConcurrentReads ?? SPATIAL_FACTS_LIMITS.maxConcurrentReads,
      SPATIAL_FACTS_LIMITS.maxConcurrentReads,
    ),
  );
  const maxQueued = Math.max(
    0,
    Math.min(
      options.maxQueuedReads ?? SPATIAL_FACTS_LIMITS.maxQueuedReads,
      SPATIAL_FACTS_LIMITS.maxQueuedReads,
    ),
  );

  let activeReads = 0;
  const waiters: Array<{
    readonly resolve: () => void;
    readonly reject: (error: unknown) => void;
    readonly signal?: AbortSignal;
    readonly onAbort: () => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];

  const stats = {
    reads: 0,
    elements: 0,
    snapshotBytes: 0,
    rejected: 0,
    timedOut: 0,
    cancelled: 0,
  };

  function release(): void {
    activeReads -= 1;
    const next = waiters.shift();
    if (next !== undefined) {
      next.signal?.removeEventListener("abort", next.onAbort);
      next.resolve();
    }
  }

  async function acquire(
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<void> {
    signal?.throwIfAborted();
    if (activeReads < maxConcurrent) {
      activeReads += 1;
      return;
    }
    if (waiters.length >= maxQueued) {
      stats.rejected += 1;
      throw new DomainProviderError(
        "provider_degraded",
        "spatial facts read queue is full",
      );
    }
    await new Promise<void>((resolve, reject) => {
      const remove = () => {
        const index = waiters.findIndex((waiter) => waiter.onAbort === onAbort);
        if (index >= 0) {
          waiters.splice(index, 1);
        }
      };
      const onAbort = () => {
        remove();
        clearTimeout(timer);
        reject(
          new DomainProviderError("cancelled", "spatial facts read was cancelled"),
        );
      };
      const timer = setTimeout(() => {
        remove();
        signal?.removeEventListener("abort", onAbort);
        stats.timedOut += 1;
        reject(
          new DomainProviderError(
            "timeout",
            "spatial facts read exceeded its deadline while queued",
            { retryable: true },
          ),
        );
      }, Math.max(1, timeoutMs));
      waiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        signal,
        onAbort,
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    activeReads += 1;
  }

  function verifyTrustedScope(
    scope: SpatialScope,
    context: SpatialFactsContext,
  ): void {
    assertSpatialBinding(scope, binding);
    if (spatialScopeKey(context.spatialScope) !== spatialScopeKey(scope)) {
      throw new DomainProviderError(
        "permission_denied",
        "trusted spatial context does not match the request scope",
      );
    }
    assertSpatialBinding(context.spatialScope, binding);
  }

  function invalidResult(message: string): DomainProviderError {
    return new DomainProviderError("provider_degraded", message, {
      details: { kind: "provider_invalid_result" },
    });
  }

  function sameDependency(
    left: SpatialDependencyRef,
    right: SpatialDependencyRef,
  ): boolean {
    return (
      left.kind === right.kind &&
      left.id === right.id &&
      left.version === right.version &&
      left.spaceId === right.spaceId &&
      left.partitionId === right.partitionId
    );
  }

  function verifySnapshot(
    request: SpatialReadWindowQuery,
    result: SpatialReadWindowResult,
  ): void {
    const snapshot = result.snapshot;
    if (spatialScopeKey(snapshot.scope) !== spatialScopeKey(request.scope)) {
      throw invalidResult(
        "spatial backend returned a snapshot for a different scope",
      );
    }
    if (snapshot.sourceEpoch !== request.scope.sourceEpoch) {
      throw invalidResult(
        "spatial backend snapshot source epoch does not match the request",
      );
    }
    const bytes = utf8Bytes(snapshot);
    if (bytes > request.limits.maxSnapshotBytes) {
      throw invalidResult(
        "spatial backend exceeded the requested snapshot byte budget",
      );
    }
    if (utf8Bytes(result) > request.limits.maxResultBytes) {
      throw invalidResult(
        "spatial backend exceeded the requested result byte budget",
      );
    }
    stats.elements += snapshot.elements.length;
    stats.snapshotBytes += bytes;
    stats.reads += 1;
  }

  /**
   * Cancellation rejects the caller promptly and releases the admission slot
   * even when a backend ignores the inner signal. The bridge does not claim
   * that such a backend stopped working; it only stops waiting for it.
   */
  async function withinDeadline<T>(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    operation: (innerSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    let rejectAborted: ((error: DomainProviderError) => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAborted = reject;
    });
    const onAbort = () => {
      controller.abort();
      rejectAborted?.(
        new DomainProviderError(
          "cancelled",
          "spatial facts read was cancelled",
        ),
      );
    };
    if (signal?.aborted === true) {
      stats.cancelled += 1;
      throw new DomainProviderError("cancelled", "spatial facts read was cancelled");
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(
          new DomainProviderError(
            "timeout",
            "spatial facts read exceeded its deadline",
            { retryable: true },
          ),
        );
      }, timeoutMs);
    });
    try {
      const value = await Promise.race([
        operation(controller.signal),
        deadline,
        aborted,
      ]);
      controller.signal.throwIfAborted();
      return value;
    } catch (error) {
      if (timedOut) {
        stats.timedOut += 1;
        throw new DomainProviderError(
          "timeout",
          "spatial facts read exceeded its deadline",
          { retryable: true, cause: error },
        );
      }
      if (signal?.aborted) {
        stats.cancelled += 1;
        throw new DomainProviderError(
          "cancelled",
          "spatial facts read was cancelled",
          { cause: error },
        );
      }
      const providerError = normalizeDomainProviderError(error);
      if (providerError !== null) {
        throw providerError;
      }
      if (isAbortError(error)) {
        stats.cancelled += 1;
        throw new DomainProviderError(
          "cancelled",
          "spatial facts read was cancelled",
          { cause: error },
        );
      }
      throw new DomainProviderError(
        "provider_unavailable",
        "spatial facts backend failed",
        { retryable: true, cause: error },
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener("abort", onAbort);
    }
  }

  return {
    providerId,
    binding,

    async describe(query, context) {
      const parsedQuery = parseSpatialDescribeQuery(query);
      const parsedContext = parseSpatialFactsContext(context);
      verifyTrustedScope(parsedQuery.scope, parsedContext);
      // Description shares the caller's wall-time budget; a caller can lower
      // the bridge default but cannot raise it.
      const timeoutMs = Math.min(
        parsedQuery.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
        SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
      );
      const result = parseSpatialDescribeResult(
        await withinDeadline(
          timeoutMs,
          parsedContext.signal,
          (signal) =>
            options.port.describe(parsedQuery, {
              ...parsedContext,
              signal,
            }),
        ),
      );
      if (result.providerId !== providerId) {
        throw invalidResult(
          "spatial backend described a different provider identity",
        );
      }
      const described = result.spaces.find(
        (space) => space.spaceId === parsedQuery.scope.spaceId,
      );
      if (
        described !== undefined &&
        described.representation !== parsedQuery.scope.representation
      ) {
        throw invalidResult(
          "spatial backend representation does not match the bound space",
        );
      }
      return result;
    },

    async readWindow(query, context) {
      const parsedQuery = parseSpatialReadWindowQuery(query);
      const parsedContext = parseSpatialFactsContext(context);
      verifyTrustedScope(parsedQuery.scope, parsedContext);
      if (parsedContext.signal?.aborted) {
        stats.cancelled += 1;
        throw new DomainProviderError(
          "cancelled",
          "spatial facts read was cancelled",
        );
      }
      const timeoutMs = parsedQuery.limits.timeoutMs;
      const acquireStartedAt = Date.now();
      await acquire(parsedContext.signal, timeoutMs);
      try {
        const raw = await withinDeadline(
          Math.max(1, timeoutMs - (Date.now() - acquireStartedAt)),
          parsedContext.signal,
          (signal) =>
            options.port.readWindow(parsedQuery, {
              ...parsedContext,
              signal,
            }),
        );
        const result = parseSpatialReadWindowResult(raw, "result", {
          maxElements: parsedQuery.limits.maxElements,
          maxPartitions: parsedQuery.limits.maxPartitions,
        });
        verifySnapshot(parsedQuery, result);
        return result;
      } finally {
        release();
      }
    },

    async validateRefs(query, context) {
      const parsedQuery = parseSpatialValidateRefsQuery(query);
      const parsedContext = parseSpatialFactsContext(context);
      verifyTrustedScope(parsedQuery.scope, parsedContext);
      if (parsedContext.signal?.aborted) {
        stats.cancelled += 1;
        throw new DomainProviderError(
          "cancelled",
          "spatial reference validation was cancelled",
        );
      }
      // Validation shares the caller's wall-time budget; a caller can lower
      // the bridge default but cannot raise it.
      const timeoutMs = Math.min(
        parsedQuery.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
        SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
      );
      const acquireStartedAt = Date.now();
      await acquire(parsedContext.signal, timeoutMs);
      try {
        const result = parseSpatialValidateRefsResult(
          await withinDeadline(
            Math.max(1, timeoutMs - (Date.now() - acquireStartedAt)),
            parsedContext.signal,
            (signal) =>
              options.port.validateRefs(parsedQuery, {
                ...parsedContext,
                signal,
              }),
          ),
        );
        if (result.referenceEpoch !== parsedQuery.scope.sourceEpoch) {
          throw invalidResult(
            "spatial backend validated references against another source epoch",
          );
        }
        if (result.results.length !== parsedQuery.dependencies.length) {
          throw invalidResult(
            "spatial backend did not validate every requested dependency",
          );
        }
        for (let index = 0; index < parsedQuery.dependencies.length; index += 1) {
          const requested = parsedQuery.dependencies[index]!;
          const returned = result.results[index]!.dependency;
          if (!sameDependency(requested, returned)) {
            throw invalidResult(
              "spatial backend returned a validation result for another dependency",
            );
          }
        }
        return result;
      } finally {
        release();
      }
    },

    async subscribeChanges(listener, context) {
      if (options.port.subscribeChanges === undefined) {
        throw new DomainProviderError(
          "unsupported_operation",
          "spatial backend does not support change subscription",
        );
      }
      const parsedContext = parseSpatialFactsContext(context);
      verifyTrustedScope(parsedContext.spatialScope, parsedContext);
      const port = options.port as SpatialFactsPort & {
        subscribeChanges: NonNullable<SpatialFactsPort["subscribeChanges"]>;
      };
      return port.subscribeChanges((batch) => {
        let parsed: SpatialChangeBatch;
        try {
          parsed = parseSpatialChangeBatch(batch);
          assertSpatialBinding(parsed.scope, binding);
          if (
            spatialScopeKey(parsed.scope) !==
            spatialScopeKey(parsedContext.spatialScope)
          ) {
            throw new DomainProviderError(
              "permission_denied",
              "spatial change batch escaped the trusted scope",
            );
          }
          if (parsed.sourceEpoch !== binding.sourceEpoch) {
            throw new DomainProviderError(
              "permission_denied",
              "spatial change batch belongs to another source epoch",
            );
          }
        } catch (error) {
          options.onListenerError?.(error);
          return;
        }
        try {
          const result = listener(parsed);
          if (result instanceof Promise) {
            return result.catch((error: unknown) => {
              options.onListenerError?.(error);
            });
          }
          return result;
        } catch (error) {
          options.onListenerError?.(error);
          return;
        }
      }, parsedContext);
    },

    ...(options.port.searchAnchors === undefined
      ? {}
      : {
          async searchAnchors(
            query: SpatialAnchorSearchQuery,
            context: SpatialFactsContext,
          ): Promise<SpatialAnchorSearchResult> {
            const parsedQuery = parseSpatialAnchorSearchQuery(query);
            const parsedContext = parseSpatialFactsContext(context);
            verifyTrustedScope(parsedQuery.scope, parsedContext);
            if (parsedContext.signal?.aborted) {
              stats.cancelled += 1;
              throw new DomainProviderError(
                "cancelled",
                "spatial anchor search was cancelled",
              );
            }
            const timeoutMs = Math.min(
              parsedQuery.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
              SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
            );
            const acquireStartedAt = Date.now();
            await acquire(parsedContext.signal, timeoutMs);
            try {
              const limit = Math.max(1, Math.min(64, Math.floor(parsedQuery.limit ?? 24)));
              return parseSpatialAnchorSearchResult(
                await withinDeadline(
                  Math.max(1, timeoutMs - (Date.now() - acquireStartedAt)),
                  parsedContext.signal,
                  (signal) =>
                    options.port.searchAnchors!(
                      { ...parsedQuery, limit, timeoutMs },
                      { ...parsedContext, signal },
                    ),
                ),
              );
            } finally {
              release();
            }
          },
        }),

    ...(options.port.readPartitionSummaries === undefined
      ? {}
      : {
          async readPartitionSummaries(
            query: SpatialReadPartitionSummariesQuery,
            context: SpatialFactsContext,
          ): Promise<SpatialReadPartitionSummariesResult> {
            const readSummaries = options.port.readPartitionSummaries;
            if (readSummaries === undefined) {
              throw new DomainProviderError(
                "unsupported_operation",
                "spatial backend does not support partition summaries",
              );
            }
            const parsedQuery = parseSpatialReadPartitionSummariesQuery(query);
            const parsedContext = parseSpatialFactsContext(context);
            verifyTrustedScope(parsedQuery.scope, parsedContext);
            if (parsedContext.signal?.aborted) {
              stats.cancelled += 1;
              throw new DomainProviderError(
                "cancelled",
                "spatial partition summary read was cancelled",
              );
            }
            const timeoutMs = Math.min(
              parsedQuery.timeoutMs ?? SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
              SPATIAL_FACTS_LIMITS.defaultOperationTimeoutMs,
            );
            const maxPartitions = Math.max(
              1,
              Math.min(
                parsedQuery.maxPartitions ?? SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
                SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
              ),
            );
            const acquireStartedAt = Date.now();
            await acquire(parsedContext.signal, timeoutMs);
            try {
              const raw = await withinDeadline(
                Math.max(1, timeoutMs - (Date.now() - acquireStartedAt)),
                parsedContext.signal,
                (signal) =>
                  readSummaries(
                    { ...parsedQuery, maxPartitions, timeoutMs },
                    { ...parsedContext, signal },
                  ),
              );
              const parsed = parseSpatialReadPartitionSummariesResult(
                raw,
                "result",
                maxPartitions,
              );
              const bytes = utf8Bytes(parsed);
              if (bytes > SPATIAL_FACTS_LIMITS.maxResultBytes) {
                throw invalidResult(
                  "spatial backend exceeded the partition summary result byte budget",
                );
              }
              stats.reads += 1;
              stats.snapshotBytes += bytes;
              return parsed;
            } finally {
              release();
            }
          },
        }),

    stats() {
      return { ...stats };
    },
  };
}

export function emptySpatialDiagnostics(): ResourceDiagnostics {
  return {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  };
}
