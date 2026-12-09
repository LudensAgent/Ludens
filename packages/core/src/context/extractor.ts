import {
  isAbortSignal,
  isNonNegativeInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { isCancelled } from "@ludensagent/core/context/abort.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import { truncateTextToTokens } from "@ludensagent/core/context/truncate.ts";
import type {
  ContextEntry,
  ContextExtractor,
  DocumentReference,
  ExtractionRequest,
  ExtractionResult,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

function invalid(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

function validateRequest(request: unknown): ExtractionRequest {
  if (!isRecord(request)) {
    throw invalid("extraction request must be an object");
  }
  const entries = request.entries;
  if (!Array.isArray(entries)) {
    throw invalid("extraction request.entries must be an array");
  }
  const targetTokens = request.targetTokens;
  if (!isNonNegativeInteger(targetTokens)) {
    throw invalid(
      "extraction request.targetTokens must be a non-negative integer"
    );
  }
  const preserveReferences = request.preserveReferences;
  if (typeof preserveReferences !== "boolean") {
    throw invalid(
      "extraction request.preserveReferences must be a boolean"
    );
  }
  return {
    entries: entries as ContextEntry[],
    targetTokens,
    preserveReferences,
  };
}

function documentReference(entry: ContextEntry): DocumentReference | undefined {
  if (
    entry.contentHash === undefined ||
    entry.sourceId === undefined ||
    (entry.source !== "knowledge" && entry.source !== "skill")
  ) {
    return undefined;
  }
  return {
    id: `docref:${entry.id}`,
    source: entry.source,
    documentId: entry.sourceId,
    contentHash: entry.contentHash,
    ...(entry.sourceVersion === undefined
      ? {}
      : { version: entry.sourceVersion }),
    ...(entry.title === undefined ? {} : { summary: entry.title }),
  };
}

/**
 * Creates an extractor that only shortens content.
 *
 * It never rewrites transcript messages, infers facts, or calls a model.
 * Structured `metadata` and source/version/hash/reference fields survive.
 * With `preserveReferences`, truncated content without any traceable source
 * is omitted; setting the flag to false is an explicit caller relaxation.
 */
export function createTruncatingExtractor(
  estimator: TokenEstimator
): ContextExtractor {
  return {
    async extract(rawRequest, signal?: AbortSignal): Promise<ExtractionResult> {
      const request = validateRequest(rawRequest);
      if (signal !== undefined && !isAbortSignal(signal)) {
        throw invalid("signal must be an AbortSignal");
      }

      const entries: ContextEntry[] = [];
      const references: DocumentReference[] = [];
      const referenceIds = new Set<string>();
      const dropped: Array<{
        id: string;
        reason: "over_limit" | "unreferenced";
      }> = [];
      let remaining = request.targetTokens;

      for (const entry of request.entries) {
        if (isCancelled(signal)) {
          throw new ContextError("cancelled", "extraction was cancelled");
        }

        const cost = estimator.estimateText(entry.content);
        const keep = cost <= remaining;
        const reference = documentReference(entry);
        const traceable =
          reference !== undefined ||
          entry.sourceId !== undefined ||
          (entry.references !== undefined && entry.references.length > 0);
        let extracted: { content: string; tokenCount: number } | null = null;

        if (!keep) {
          extracted = truncateTextToTokens(
            entry.content,
            remaining,
            estimator
          );
          if (extracted === null) {
            dropped.push({ id: entry.id, reason: "over_limit" });
            continue;
          }
          if (request.preserveReferences && !traceable) {
            dropped.push({ id: entry.id, reason: "unreferenced" });
            continue;
          }
        }

        if (reference !== undefined && !referenceIds.has(reference.id)) {
          referenceIds.add(reference.id);
          references.push(reference);
        }

        if (extracted === null) {
          entries.push(entry);
          remaining -= cost;
          continue;
        }

        const extractedReferences =
          entry.references !== undefined && entry.references.length > 0
            ? entry.references
            : entry.sourceId === undefined
              ? entry.references
              : [`source:${entry.source}:${entry.sourceId}`];
        entries.push({
          ...entry,
          content: extracted.content,
          tokenCount: extracted.tokenCount,
          provenance: "extracted",
          synthetic: true,
          ...(extractedReferences === undefined
            ? {}
            : { references: extractedReferences }),
        });
        remaining -= extracted.tokenCount;
      }

      return {
        entries,
        references,
        droppedEntryIds: dropped.map((item) => item.id),
        dropped,
      };
    },
  };
}
