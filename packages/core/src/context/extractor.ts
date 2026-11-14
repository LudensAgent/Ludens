import {
  isAbortSignal,
  isNonNegativeInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import { ContextError } from "@ludens/core/context/errors.ts";
import type {
  ContextEntry,
  ContextExtractor,
  DocumentReference,
  ExtractionRequest,
  ExtractionResult,
  TokenEstimator,
} from "@ludens/core/context/types.ts";

const TRUNCATION_MARKER = "[…truncated…]";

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

function truncateContent(
  content: string,
  availableTokens: number,
  estimator: TokenEstimator
): { content: string; tokenCount: number } | null {
  if (availableTokens <= 0) {
    return null;
  }
  const marker = ` ${TRUNCATION_MARKER} `;
  const markerTokens = estimator.estimateText(marker);
  if (markerTokens > availableTokens) {
    return null;
  }

  const characters = Array.from(content);
  const build = (keep: number): string => {
    const head = Math.ceil(keep / 2);
    const tail = Math.floor(keep / 2);
    const headText = characters.slice(0, head).join("");
    const tailText = characters.slice(characters.length - tail).join("");
    return `${headText}${marker}${tailText}`;
  };

  let low = 0;
  let high = characters.length;
  let best = build(0);
  let bestTokens = estimator.estimateText(best);
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = build(middle);
    const tokens = estimator.estimateText(candidate);
    if (tokens <= availableTokens) {
      best = candidate;
      bestTokens = tokens;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  return bestTokens <= availableTokens
    ? { content: best, tokenCount: bestTokens }
    : null;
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
        if (signal?.aborted === true) {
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
          extracted = truncateContent(entry.content, remaining, estimator);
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
