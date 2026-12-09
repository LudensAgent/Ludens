import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isAbortSignal,
  isMessageRole,
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { TranscriptSearchResult } from "@ludensagent/core/session/types.ts";
import { isCancelled } from "@ludensagent/core/context/abort.ts";
import { ContextError, isContextError } from "@ludensagent/core/context/errors.ts";
import { CONTEXT_RETRIEVAL_SOURCES } from "@ludensagent/core/context/types.ts";
import {
  parseContextEntry,
  parseDocumentReference,
} from "@ludensagent/core/context/validation.ts";
import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  ContextPorts,
  ContextRetrievalDiagnostics,
  ContextRetrievalPlan,
  ContextRetrievalResult,
  ContextRetrievalSource,
  ContextRetrievalSourceDiagnostics,
  ContextRetrievalTrace,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";

/**
 * Adapter seam for P1 transcript search. Implementations should honor the
 * signal when possible; the retriever still checks cancellation before and
 * after each source, so an adapter that ignores it cannot return a cancelled
 * build as successful.
 */
export interface TranscriptRetrievalPort {
  search(
    sessionId: SessionId,
    query: string,
    limit?: number,
    signal?: AbortSignal
  ): Promise<TranscriptSearchResult[]>;
}

export interface ContextRetrieverDeps {
  ports?: ContextPorts;
  transcript?: TranscriptRetrievalPort;
  clock?: () => number;
}

export interface ContextRetrievalRequest {
  sessionId: SessionId;
  plan?: ContextRetrievalPlan;
  signal?: AbortSignal;
}

export interface ContextRetriever {
  retrieve(request: ContextRetrievalRequest): Promise<ContextRetrievalResult>;
}

const RETRIEVAL_SOURCES: ReadonlySet<string> = new Set(
  CONTEXT_RETRIEVAL_SOURCES
);

function invalid(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function isCancellationError(error: unknown): boolean {
  return (
    (isContextError(error) && error.code === "cancelled") ||
    (isRecord(error) && error.code === "cancelled")
  );
}

const MAX_DIAGNOSTIC_ISSUES = 32;
const MAX_DIAGNOSTIC_MESSAGE = 500;
const MAX_DIAGNOSTIC_CONTENT = 600;
const MAX_DIAGNOSTIC_ITEMS = 8;

function parseProviderIds(
  value: unknown,
  label: string
): string[] {
  if (!Array.isArray(value)) {
    throw new ContextError(
      "invalid_context",
      `${label} must be an array`
    );
  }
  const ids: string[] = [];
  for (const item of value) {
    if (!isNonEmptyString(item)) {
      throw new ContextError(
        "invalid_context",
        `${label} must contain non-empty strings`
      );
    }
    if (!ids.includes(item)) {
      ids.push(item);
    }
  }
  return ids.slice(0, MAX_DIAGNOSTIC_ISSUES);
}

function parseRetrievalDiagnostics(
  value: unknown,
  label: string
): ContextRetrievalDiagnostics {
  if (!isRecord(value)) {
    throw new ContextError(
      "invalid_context",
      `${label} must be an object`
    );
  }
  if (
    value.completeness !== "complete" &&
    value.completeness !== "partial"
  ) {
    throw new ContextError(
      "invalid_context",
      `${label}.completeness is invalid`
    );
  }
  if (typeof value.truncated !== "boolean") {
    throw new ContextError(
      "invalid_context",
      `${label}.truncated must be a boolean`
    );
  }
  if (!Array.isArray(value.issues)) {
    throw new ContextError(
      "invalid_context",
      `${label}.issues must be an array`
    );
  }
  const issues = value.issues
    .slice(0, MAX_DIAGNOSTIC_ISSUES)
    .map((item, index) => {
      const itemLabel = `${label}.issues[${index}]`;
      if (!isRecord(item)) {
        throw new ContextError(
          "invalid_context",
          `${itemLabel} must be an object`
        );
      }
      if (!isNonEmptyString(item.providerId)) {
        throw new ContextError(
          "invalid_context",
          `${itemLabel}.providerId is invalid`
        );
      }
      if (!isNonEmptyString(item.code)) {
        throw new ContextError(
          "invalid_context",
          `${itemLabel}.code is invalid`
        );
      }
      if (typeof item.retryable !== "boolean") {
        throw new ContextError(
          "invalid_context",
          `${itemLabel}.retryable is invalid`
        );
      }
      if (typeof item.message !== "string") {
        throw new ContextError(
          "invalid_context",
          `${itemLabel}.message is invalid`
        );
      }
      return {
        providerId: item.providerId,
        code: item.code,
        retryable: item.retryable,
        message:
          item.message.length <= MAX_DIAGNOSTIC_MESSAGE
            ? item.message
            : `${item.message.slice(0, MAX_DIAGNOSTIC_MESSAGE - 3)}...`,
      };
    });
  if (value.nextCursor !== undefined && !isNonEmptyString(value.nextCursor)) {
    throw new ContextError(
      "invalid_context",
      `${label}.nextCursor is invalid`
    );
  }
  return {
    completeness: value.completeness,
    failedProviderIds: parseProviderIds(
      value.failedProviderIds,
      `${label}.failedProviderIds`
    ),
    notQueriedProviderIds: parseProviderIds(
      value.notQueriedProviderIds,
      `${label}.notQueriedProviderIds`
    ),
    truncated: value.truncated,
    issues,
    ...(value.nextCursor === undefined
      ? {}
      : { nextCursor: value.nextCursor }),
  };
}

function diagnosticEntry(
  source: ContextRetrievalSource,
  diagnostics: ContextRetrievalDiagnostics,
  now: number
): ContextEntry {
  const providers = [
    ...new Set([
      ...diagnostics.failedProviderIds,
      ...diagnostics.notQueriedProviderIds,
    ]),
  ].slice(0, MAX_DIAGNOSTIC_ITEMS);
  const codes = [
    ...new Set(diagnostics.issues.map((item) => item.code)),
  ].slice(0, MAX_DIAGNOSTIC_ITEMS);
  const detail = [
    providers.length === 0 ? "" : `providers: ${providers.join(", ")}`,
    codes.length === 0 ? "" : `issues: ${codes.join(", ")}`,
  ]
    .filter((part) => part.length > 0)
    .join("; ");
  const content = `Retrieval diagnostic: ${source} results are incomplete${
    detail.length === 0 ? "" : ` (${detail})`
  }. Do not treat them as exhaustive.`;
  return {
    id: `ctx_retrieval_diagnostic_${source}`,
    type: "observation",
    source: "runtime",
    title: "Retrieval diagnostic",
    content:
      content.length <= MAX_DIAGNOSTIC_CONTENT
        ? content
        : `${content.slice(0, MAX_DIAGNOSTIC_CONTENT - 3)}...`,
    createdAt: now,
    provenance: "source",
    freshness: "current",
    synthetic: true,
    metadata: {
      retrievalSource: source,
      completeness: "partial",
    },
  };
}

function validatePlan(plan: unknown): ContextRetrievalPlan {
  if (!isRecord(plan)) {
    throw invalid("retrieval plan must be an object");
  }
  const rawSources = plan.sources;
  if (!Array.isArray(rawSources)) {
    throw invalid("retrieval plan.sources must be an array");
  }
  const sources: ContextRetrievalSource[] = [];
  for (const source of rawSources) {
    if (typeof source !== "string" || !RETRIEVAL_SOURCES.has(source)) {
      throw invalid(`retrieval plan has an invalid source ${String(source)}`);
    }
    if (!sources.includes(source as ContextRetrievalSource)) {
      sources.push(source as ContextRetrievalSource);
    }
  }
  if (plan.query !== undefined && typeof plan.query !== "string") {
    throw invalid("retrieval plan.query must be a string");
  }
  if (plan.limit !== undefined && !isPositiveInteger(plan.limit)) {
    throw invalid("retrieval plan.limit must be a positive integer");
  }

  const requiredSources: ContextRetrievalSource[] = [];
  if (plan.requiredSources !== undefined) {
    if (!Array.isArray(plan.requiredSources)) {
      throw invalid("retrieval plan.requiredSources must be an array");
    }
    for (const source of plan.requiredSources) {
      if (typeof source !== "string" || !RETRIEVAL_SOURCES.has(source)) {
        throw invalid(
          `retrieval plan has an invalid required source ${String(source)}`
        );
      }
      if (!sources.includes(source as ContextRetrievalSource)) {
        throw invalid(
          `retrieval plan.requiredSources contains ${source} outside sources`
        );
      }
      if (!requiredSources.includes(source as ContextRetrievalSource)) {
        requiredSources.push(source as ContextRetrievalSource);
      }
    }
  }

  return {
    sources,
    ...(plan.query === undefined ? {} : { query: plan.query as string }),
    ...(plan.limit === undefined ? {} : { limit: plan.limit as number }),
    ...(requiredSources.length === 0 ? {} : { requiredSources }),
  };
}

function validatePortResult(
  value: unknown,
  label: string
): {
  entries: ContextEntry[];
  references: DocumentReference[];
  diagnostics?: ContextRetrievalDiagnostics;
} {
  if (!isRecord(value)) {
    throw new ContextError(
      "invalid_context",
      `${label} must return an object`
    );
  }
  const entries = value.entries;
  const references = value.references;
  if (!Array.isArray(entries) || !Array.isArray(references)) {
    throw new ContextError(
      "invalid_context",
      `${label} must return entries and references arrays`
    );
  }
  return {
    entries: entries.map((entry, index) =>
      parseContextEntry(entry, `${label}.entries[${index}]`)
    ),
    references: references.map((reference, index) =>
      parseDocumentReference(reference, `${label}.references[${index}]`)
    ),
    ...(value.diagnostics === undefined
      ? {}
      : {
          diagnostics: parseRetrievalDiagnostics(
            value.diagnostics,
            `${label}.diagnostics`
          ),
        }),
  };
}

function transcriptEntries(
  sessionId: SessionId,
  results: unknown[]
): ContextEntry[] {
  return results.map((value, index) => {
    const label = `transcript.results[${index}]`;
    if (!isRecord(value)) {
      throw new ContextError("invalid_context", `${label} must be an object`);
    }
    const sequence = value.sequence;
    const messageId = value.messageId;
    const role = value.role;
    const snippet = value.snippet;
    const createdAt = value.createdAt;
    if (!isPositiveInteger(sequence)) {
      throw new ContextError(
        "invalid_context",
        `${label} has an invalid sequence`
      );
    }
    if (!isNonEmptyString(messageId)) {
      throw new ContextError(
        "invalid_context",
        `${label} has an invalid messageId`
      );
    }
    if (!isMessageRole(role)) {
      throw new ContextError("invalid_context", `${label} has an invalid role`);
    }
    if (typeof snippet !== "string") {
      throw new ContextError(
        "invalid_context",
        `${label} has an invalid snippet`
      );
    }
    if (!isNonNegativeInteger(createdAt)) {
      throw new ContextError(
        "invalid_context",
        `${label} has an invalid createdAt`
      );
    }
    return parseContextEntry(
      {
        id: `transcript:${messageId}`,
        type: "observation",
        source: "session",
        sourceId: messageId,
        transcriptSequence: sequence,
        title: role,
        content: snippet,
        createdAt,
        provenance: "source",
        freshness: "historical",
        references: [`transcript:${messageId}`],
        metadata: { sessionId },
      },
      label
    );
  });
}

/**
 * Runs only the sources named by an explicit retrieval plan.
 *
 * A missing or failing required source blocks the request. Optional failures
 * are reported as unavailable so the rest of the context can still be built.
 */
export function createContextRetriever(
  deps: ContextRetrieverDeps
): ContextRetriever {
  const clock = deps.clock ?? (() => Date.now());

  return {
    async retrieve(
      request: ContextRetrievalRequest
    ): Promise<ContextRetrievalResult> {
      if (request.signal !== undefined && !isAbortSignal(request.signal)) {
        throw invalid("signal must be an AbortSignal");
      }
      if (isCancelled(request.signal)) {
        throw new ContextError("cancelled", "retrieval was cancelled");
      }
      if (request.plan === undefined) {
        return {
          entries: [],
          references: [],
          unavailableSources: [],
          traces: [],
        };
      }

      const plan = validatePlan(request.plan);
      if (plan.sources.length === 0) {
        return {
          entries: [],
          references: [],
          unavailableSources: [],
          traces: [],
        };
      }
      const required = new Set(plan.requiredSources ?? []);
      const entries: ContextEntry[] = [];
      const references: DocumentReference[] = [];
      const entryIds = new Set<string>();
      const referenceIds = new Set<string>();
      const unavailableSources: ContextRetrievalSource[] = [];
      const sourceDiagnostics: ContextRetrievalSourceDiagnostics[] = [];
      const traces: ContextRetrievalTrace[] = [];
      const query = plan.query ?? "";

      for (const source of plan.sources) {
        if (isCancelled(request.signal)) {
          throw new ContextError("cancelled", "retrieval was cancelled");
        }

        const startedAt = clock();
        const recordFailure = (
          error: unknown,
          status: "unavailable" | "failed"
        ): void => {
          if (isCancelled(request.signal) || isCancellationError(error)) {
            throw new ContextError(
              "cancelled",
              "retrieval was cancelled",
              { cause: error }
            );
          }
          if (
            isContextError(error) &&
            error.code === "provider_required_unavailable" &&
            required.has(source)
          ) {
            throw error;
          }
          const trace: ContextRetrievalTrace = {
            source,
            status,
            entryCount: 0,
            durationMs: Math.max(0, clock() - startedAt),
            error: errorMessage(error),
          };
          if (required.has(source)) {
            if (isContextError(error) && error.code === "invalid_context") {
              throw new ContextError("invalid_context", error.message, {
                cause: error,
                details: { source, trace },
              });
            }
            throw new ContextError(
              "provider_required_unavailable",
              `required retrieval source ${source} is unavailable`,
              { cause: error, details: { source, trace } }
            );
          }
          unavailableSources.push(source);
          traces.push(trace);
        };
        const fail = (error: unknown): void =>
          recordFailure(error, "failed");
        const unavailable = (error: unknown): void =>
          recordFailure(error, "unavailable");

        if (source === "transcript") {
          if (deps.transcript === undefined) {
            unavailable(new ContextError(
              "provider_required_unavailable",
              "transcript retrieval port is not registered"
            ));
            continue;
          }
          try {
            const results = await deps.transcript.search(
              request.sessionId,
              query,
              plan.limit,
              request.signal
            );
            if (!Array.isArray(results)) {
              throw new ContextError(
                "invalid_context",
                "transcript retrieval must return an array"
              );
            }
            const converted = transcriptEntries(request.sessionId, results);
            const omittedEntryIds: string[] = [];
            for (const entry of converted) {
              if (entryIds.has(entry.id)) {
                omittedEntryIds.push(entry.id);
                continue;
              }
              entryIds.add(entry.id);
              entries.push(entry);
            }
            traces.push({
              source,
              status: "ok",
              entryCount: converted.length,
              durationMs: Math.max(0, clock() - startedAt),
              ...(omittedEntryIds.length === 0
                ? {}
                : { omittedEntryIds }),
            });
          } catch (error) {
            fail(error);
          }
          continue;
        }

        const requestForPort: ContextPortSearchRequest = {
          query,
          ...(plan.limit === undefined ? {} : { limit: plan.limit }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        };
        const port = getPort(source, deps.ports);
        if (port === undefined) {
          unavailable(new ContextError(
            "provider_required_unavailable",
            `retrieval source ${source} is not registered`
          ));
          continue;
        }
        let result: unknown;
        try {
          result = await port(requestForPort);
        } catch (error) {
          fail(error);
          continue;
        }
        if (result === undefined) {
          fail(new ContextError(
            "invalid_context",
            `retrieval source ${source} returned no result`
          ));
          continue;
        }

        try {
          const parsed = validatePortResult(result, source);
          if (isCancelled(request.signal)) {
            throw new ContextError("cancelled", "retrieval was cancelled");
          }
          if (parsed.diagnostics !== undefined) {
            if (
              required.has(source) &&
              parsed.diagnostics.completeness === "partial"
            ) {
              throw new ContextError(
                "provider_required_unavailable",
                `required retrieval source ${source} is incomplete`,
                {
                  details: {
                    source,
                    diagnostics: parsed.diagnostics,
                  },
                }
              );
            }
            sourceDiagnostics.push({
              source,
              ...parsed.diagnostics,
            });
          }
          const omittedEntryIds: string[] = [];
          let acceptedEntries = 0;
          for (const entry of parsed.entries) {
            if (entryIds.has(entry.id)) {
              omittedEntryIds.push(entry.id);
              continue;
            }
            entryIds.add(entry.id);
            entries.push(entry);
            acceptedEntries += 1;
          }
          const omittedReferenceIds: string[] = [];
          for (const reference of parsed.references) {
            // References from a source that contributed no entry are not
            // "actually used" context and would otherwise leak into the result.
            if (acceptedEntries === 0 || referenceIds.has(reference.id)) {
              omittedReferenceIds.push(reference.id);
              continue;
            }
            referenceIds.add(reference.id);
            references.push(reference);
          }
          if (
            parsed.diagnostics !== undefined &&
            parsed.diagnostics.completeness === "partial"
          ) {
            const diagnostic = diagnosticEntry(
              source,
              parsed.diagnostics,
              clock()
            );
            if (!entryIds.has(diagnostic.id)) {
              entryIds.add(diagnostic.id);
              entries.push(diagnostic);
            }
          }
          traces.push({
            source,
            status: "ok",
            entryCount: parsed.entries.length,
            durationMs: Math.max(0, clock() - startedAt),
            ...(omittedEntryIds.length === 0
              ? {}
              : { omittedEntryIds }),
            ...(omittedReferenceIds.length === 0
              ? {}
              : { omittedReferenceIds }),
            ...(parsed.diagnostics === undefined
              ? {}
              : { diagnostics: parsed.diagnostics }),
          });
        } catch (error) {
          fail(error);
        }
      }

      if (isCancelled(request.signal)) {
        throw new ContextError("cancelled", "retrieval was cancelled");
      }

      return {
        entries,
        references,
        unavailableSources,
        traces,
        ...(sourceDiagnostics.length === 0
          ? {}
          : { diagnostics: sourceDiagnostics }),
      };
    },
  };
}

type PortCall = (
  request: ContextPortSearchRequest
) => Promise<ContextPortResult>;

type PeerRetrievalSource = Exclude<ContextRetrievalSource, "transcript">;

/**
 * A record keyed by every peer source makes a new source a compile error
 * rather than a silently unregistered provider.
 */
const PORT_HANDLERS: Record<
  PeerRetrievalSource,
  (ports: ContextPorts | undefined) => PortCall | undefined
> = {
  memory: (ports) => {
    const port = ports?.memory;
    return port === undefined ? undefined : (request) => port.search(request);
  },
  knowledge: (ports) => {
    const port = ports?.knowledge;
    return port === undefined ? undefined : (request) => port.search(request);
  },
  worldState: (ports) => {
    const port = ports?.worldState;
    return port === undefined
      ? undefined
      : (request) => port.getCurrentState(request);
  },
  spatial: (ports) => {
    const port = ports?.spatial;
    return port === undefined ? undefined : (request) => port.overview(request);
  },
  cognitive: (ports) => {
    const port = ports?.cognitive;
    return port === undefined ? undefined : (request) => port.query(request);
  },
  capability: (ports) => {
    const port = ports?.capability;
    return port === undefined ? undefined : (request) => port.search(request);
  },
};

function getPort(
  source: PeerRetrievalSource,
  ports: ContextPorts | undefined
): PortCall | undefined {
  return PORT_HANDLERS[source](ports);
}
