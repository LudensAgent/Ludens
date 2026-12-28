import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import type {
  ContextEntry,
  ContextEntryType,
  ContextFocus,
  ContextFreshness,
  ContextProvenance,
  ContextSignal,
  ContextSourceKind,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";

const ENTRY_TYPES: ReadonlySet<string> = new Set<ContextEntryType>([
  "observation",
  "signal",
  "tool_result",
  "skill",
  "knowledge",
  "memory",
  "document",
  "decision",
  "state",
  "event",
  "execution",
]);

const SOURCE_KINDS: ReadonlySet<string> = new Set<ContextSourceKind>([
  "session",
  "memory",
  "knowledge",
  "skill",
  "world",
  "spatial",
  "cognitive",
  "event",
  "execution",
  "runtime",
  "external",
]);

const PROVENANCES: ReadonlySet<string> = new Set<ContextProvenance>([
  "source",
  "extracted",
  "summary",
  "inferred",
]);

const FRESHNESS_VALUES: ReadonlySet<string> = new Set<ContextFreshness>([
  "current",
  "recent",
  "historical",
  "unknown",
]);

function invalid(label: string, message: string): ContextError {
  return new ContextError("invalid_context", `${label} ${message}`);
}

function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

/** Validates caller-supplied focus before any selection or compaction work. */
export function validateContextFocus(
  value: unknown
): asserts value is ContextFocus {
  if (!isRecord(value)) {
    throw invalidRequest("focus must be an object");
  }
  if (value.goal !== undefined) {
    if (
      !isRecord(value.goal) ||
      !isNonEmptyString(value.goal.id) ||
      !isNonEmptyString(value.goal.description)
    ) {
      throw invalidRequest("focus.goal is invalid");
    }
    if (
      value.goal.status !== undefined &&
      typeof value.goal.status !== "string"
    ) {
      throw invalidRequest("focus.goal.status is invalid");
    }
    if (
      value.goal.constraints !== undefined &&
      !isStringArray(value.goal.constraints)
    ) {
      throw invalidRequest("focus.goal.constraints is invalid");
    }
  }
  for (const field of ["stateSummary", "stateBody"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      throw invalidRequest(`focus.${field} is invalid`);
    }
  }
  for (const field of [
    "activeTaskIds",
    "activeExternalExecutionIds",
  ] as const) {
    const ids = value[field];
    if (
      ids !== undefined &&
      (!Array.isArray(ids) || ids.some((id) => !isNonEmptyString(id)))
    ) {
      throw invalidRequest(`focus.${field} is invalid`);
    }
  }
  if (value.importantDecisions !== undefined) {
    if (!Array.isArray(value.importantDecisions)) {
      throw invalidRequest("focus.importantDecisions is invalid");
    }
    for (const decision of value.importantDecisions) {
      if (
        !isRecord(decision) ||
        !isNonEmptyString(decision.id) ||
        !isNonEmptyString(decision.summary)
      ) {
        throw invalidRequest("focus decision is invalid");
      }
      if (
        decision.references !== undefined &&
        !isStringArray(decision.references)
      ) {
        throw invalidRequest("focus decision references are invalid");
      }
    }
  }
}

function optionalNonEmptyString(
  raw: Record<string, unknown>,
  field: string,
  label: string
): string | undefined {
  const value = raw[field];
  if (value === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(value)) {
    throw invalid(label, `has an invalid ${field}`);
  }
  return value;
}

function optionalString(
  raw: Record<string, unknown>,
  field: string,
  label: string
): string | undefined {
  const value = raw[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalid(label, `has an invalid ${field}`);
  }
  return value;
}

function parseAnchorScope(scope: unknown, label: string) {
  if (scope === undefined) return {};
  if (scope !== "epoch" && scope !== "run" && scope !== "volatile") {
    throw invalid(label, "has an invalid anchorScope");
  }
  return { anchorScope: scope } as const;
}

/**
 * Validates one externally supplied context entry.
 *
 * Unknown fields are discarded so provider payloads cannot smuggle additional
 * structure into the request. The result is a plain, typed value.
 */
export function parseContextEntry(
  value: unknown,
  label: string
): ContextEntry {
  if (!isRecord(value)) {
    throw invalid(label, "must be an object");
  }
  if (!isNonEmptyString(value.id)) {
    throw invalid(label, "must have a non-empty id");
  }
  if (typeof value.type !== "string" || !ENTRY_TYPES.has(value.type)) {
    throw invalid(label, "has an invalid type");
  }
  if (
    typeof value.source !== "string" ||
    !SOURCE_KINDS.has(value.source)
  ) {
    throw invalid(label, "has an invalid source");
  }
  if (typeof value.content !== "string") {
    throw invalid(label, "must have string content");
  }
  if (!isNonNegativeInteger(value.createdAt)) {
    throw invalid(label, "must have a non-negative createdAt");
  }
  if (
    typeof value.provenance !== "string" ||
    !PROVENANCES.has(value.provenance)
  ) {
    throw invalid(label, "has an invalid provenance");
  }
  if (
    typeof value.freshness !== "string" ||
    !FRESHNESS_VALUES.has(value.freshness)
  ) {
    throw invalid(label, "has an invalid freshness");
  }
  if (
    value.transcriptSequence !== undefined &&
    !isPositiveInteger(value.transcriptSequence)
  ) {
    throw invalid(label, "has an invalid transcriptSequence");
  }
  if (
    value.tokenCount !== undefined &&
    !isNonNegativeInteger(value.tokenCount)
  ) {
    throw invalid(label, "has an invalid tokenCount");
  }
  if (
    value.expiresAt !== undefined &&
    !isNonNegativeInteger(value.expiresAt)
  ) {
    throw invalid(label, "has an invalid expiresAt");
  }
  if (
    value.importance !== undefined &&
    (typeof value.importance !== "number" ||
      !Number.isFinite(value.importance))
  ) {
    throw invalid(label, "has an invalid importance");
  }
  if (
    value.synthetic !== undefined &&
    typeof value.synthetic !== "boolean"
  ) {
    throw invalid(label, "has an invalid synthetic flag");
  }
  if (value.references !== undefined && !isStringArray(value.references)) {
    throw invalid(label, "has invalid references");
  }
  if (
    (value.provenance === "extracted" || value.provenance === "summary") &&
    (value.references === undefined || value.references.length === 0)
  ) {
    throw invalid(
      label,
      "must retain references for extracted or summary content"
    );
  }
  if (
    value.metadata !== undefined &&
    !isPlainObject(value.metadata)
  ) {
    throw invalid(label, "has invalid metadata");
  }

  const sourceId = optionalString(value, "sourceId", label);
  const sourceVersion = optionalString(value, "sourceVersion", label);
  const title = optionalString(value, "title", label);
  const contentHash = optionalNonEmptyString(value, "contentHash", label);

  return {
    id: value.id,
    ...parseAnchorScope(value.anchorScope, label),
    type: value.type as ContextEntryType,
    source: value.source as ContextSourceKind,
    content: value.content,
    createdAt: value.createdAt,
    provenance: value.provenance as ContextProvenance,
    freshness: value.freshness as ContextFreshness,
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(sourceVersion === undefined ? {} : { sourceVersion }),
    ...(title === undefined ? {} : { title }),
    ...(contentHash === undefined ? {} : { contentHash }),
    ...(value.transcriptSequence === undefined
      ? {}
      : { transcriptSequence: value.transcriptSequence }),
    ...(value.tokenCount === undefined
      ? {}
      : { tokenCount: value.tokenCount }),
    ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    ...(value.importance === undefined
      ? {}
      : { importance: value.importance }),
    ...(value.synthetic === undefined
      ? {}
      : { synthetic: value.synthetic }),
    ...(value.references === undefined
      ? {}
      : { references: [...value.references] }),
    ...(value.metadata === undefined
      ? {}
      : { metadata: { ...value.metadata } }),
  };
}

export function parseContextSignal(
  value: unknown,
  label: string
): ContextSignal {
  if (!isRecord(value)) {
    throw invalid(label, "must be an object");
  }
  if (!isNonEmptyString(value.id)) {
    throw invalid(label, "must have a non-empty id");
  }
  if (
    value.kind !== "event" &&
    value.kind !== "observation" &&
    value.kind !== "execution" &&
    value.kind !== "external"
  ) {
    throw invalid(label, "has an invalid kind");
  }
  if (!isNonEmptyString(value.summary)) {
    throw invalid(label, "must have a non-empty summary");
  }
  if (!isNonNegativeInteger(value.createdAt)) {
    throw invalid(label, "must have a non-negative createdAt");
  }
  if (value.source !== undefined && typeof value.source !== "string") {
    throw invalid(label, "has an invalid source");
  }
  if (value.references !== undefined && !isStringArray(value.references)) {
    throw invalid(label, "has invalid references");
  }
  if (
    value.tokenCount !== undefined &&
    !isNonNegativeInteger(value.tokenCount)
  ) {
    throw invalid(label, "has an invalid tokenCount");
  }
  return {
    id: value.id,
    ...parseAnchorScope(value.anchorScope, label),
    kind: value.kind,
    summary: value.summary,
    createdAt: value.createdAt,
    ...(value.source === undefined ? {} : { source: value.source }),
    ...(value.references === undefined
      ? {}
      : { references: [...value.references] }),
    ...(value.tokenCount === undefined
      ? {}
      : { tokenCount: value.tokenCount }),
  };
}

export function parseDocumentReference(
  value: unknown,
  label: string
): DocumentReference {
  if (!isRecord(value)) {
    throw invalid(label, "must be an object");
  }
  if (!isNonEmptyString(value.id)) {
    throw invalid(label, "must have a non-empty id");
  }
  if (
    value.source !== "skill" &&
    value.source !== "knowledge" &&
    value.source !== "file"
  ) {
    throw invalid(label, "has an invalid source");
  }
  if (!isNonEmptyString(value.documentId)) {
    throw invalid(label, "must have a non-empty documentId");
  }
  if (!isNonEmptyString(value.contentHash)) {
    throw invalid(label, "must have a non-empty contentHash");
  }
  const section = optionalString(value, "section", label);
  const version = optionalString(value, "version", label);
  const summary = optionalString(value, "summary", label);
  const relevance = optionalString(value, "relevance", label);
  return {
    id: value.id,
    source: value.source,
    documentId: value.documentId,
    contentHash: value.contentHash,
    ...(section === undefined ? {} : { section }),
    ...(version === undefined ? {} : { version }),
    ...(summary === undefined ? {} : { summary }),
    ...(relevance === undefined ? {} : { relevance }),
  };
}
