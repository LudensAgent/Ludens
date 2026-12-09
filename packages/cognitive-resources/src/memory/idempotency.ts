/**
 * Canonical semantic payload for Memory idempotency.
 *
 * The domain contract compares idempotent writes by semantic payload, not by
 * caller field order. Object keys are sorted recursively; evidence refs and
 * derived-from refs are ordered by their stable identity; related id lists are
 * sorted. `idempotencyKey` and provider-assigned `recordedAt` are excluded.
 *
 * This helper contains no backend access and no clock. Providers should use
 * it (or an equivalent canonical form) so that a retried write with reordered
 * collections is recognized as the same payload.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory/contracts";

/**
 * Compile-time guard: a new semantic write field must be added to the
 * canonical payload below, otherwise it would be silently ignored by
 * idempotency equality. `idempotencyKey` is deliberately excluded.
 */
const MEMORY_WRITE_PAYLOAD_KEYS = [
  "kind",
  "claim",
  "category",
  "content",
  "contentMediaType",
  "scope",
  "provenance",
  "evidenceRefs",
  "occurredAt",
  "recordedAt",
  "applicability",
  "relatedEntityIds",
  "relatedGoalIds",
  "confidence",
  "freshness",
  "supersedes",
  "derivedFrom",
] as const satisfies readonly (keyof MemoryWriteInput)[];

type MissingMemoryWritePayloadKeys = Exclude<
  Exclude<keyof MemoryWriteInput, "idempotencyKey">,
  (typeof MEMORY_WRITE_PAYLOAD_KEYS)[number]
>;

const _memoryWritePayloadKeysComplete: MissingMemoryWritePayloadKeys extends
  never
  ? true
  : never = true;
void _memoryWritePayloadKeysComplete;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value !== null && typeof value === "object") {
    const source = value as Readonly<Record<string, unknown>>;
    return Object.fromEntries(
      Object.keys(source)
        .sort(compareStrings)
        .map((key) => [key, canonicalizeJson(source[key])]),
    );
  }
  return value;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalRef(ref: ResourceRef): unknown {
  return canonicalizeJson(ref);
}

function refKey(ref: ResourceRef): string {
  return JSON.stringify(canonicalRef(ref));
}

/**
 * Evidence is canonicalized from the evidence object itself, so a new
 * EvidenceRef field participates in both sort order and payload equality
 * without a second field list to maintain.
 */
function canonicalEvidence(evidence: EvidenceRef): unknown {
  return canonicalizeJson(evidence);
}

function evidenceKey(evidence: EvidenceRef): string {
  return JSON.stringify(canonicalEvidence(evidence));
}

/**
 * Returns the canonical JSON string used for idempotency equality. Two write
 * inputs produce the same string exactly when their semantic payload matches.
 */
export function canonicalMemoryWritePayload(
  input: MemoryWriteInput,
): string {
  const evidenceRefs = [...(input.evidenceRefs ?? [])]
    .sort((a, b) => compareStrings(evidenceKey(a), evidenceKey(b)))
    .map(canonicalEvidence);
  const derivedFrom = [...(input.derivedFrom ?? [])]
    .sort((a, b) => compareStrings(refKey(a), refKey(b)))
    .map(canonicalRef);

  return JSON.stringify(
    canonicalizeJson({
      kind: input.kind,
      claim: input.claim,
      category: input.category,
      content: input.content,
      contentMediaType: input.contentMediaType ?? "text/plain",
      scope: input.scope,
      provenance: input.provenance,
      evidenceRefs,
      occurredAt: input.occurredAt,
      recordedAt: input.recordedAt ?? null,
      applicability: input.applicability ?? null,
      relatedEntityIds: [...(input.relatedEntityIds ?? [])].sort(
        compareStrings,
      ),
      relatedGoalIds: [...(input.relatedGoalIds ?? [])].sort(compareStrings),
      confidence: input.confidence ?? null,
      freshness: input.freshness ?? null,
      supersedes:
        input.supersedes === undefined
          ? null
          : canonicalRef(input.supersedes),
      derivedFrom,
    }),
  );
}
