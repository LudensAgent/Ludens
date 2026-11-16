import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludens/core/protocol/guards.ts";
import type { SessionId } from "@ludens/core/protocol/ids.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import type { ContextArtifactAccess } from "@ludens/core/context-state/types.ts";
import {
  CONTEXT_ARTIFACT_PREFIX,
  CONTEXT_STATE_TOOL_NAMES,
} from "@ludens/core/context-state/types.ts";
import {
  completedToolResult,
  toolFailure,
} from "@ludens/core/context-state/tool-response.ts";
import type {
  DistillationConstraint,
  DistillationCoverage,
  DistillationDraft,
  DistillationEvidenceRef,
  DistillationFinding,
  DistillationFreshness,
} from "@ludens/core/context-state/distillation-types.ts";
import {
  WorkingContextError,
} from "@ludens/core/context-state/workspace-errors.ts";
import type {
  WorkingContextLimits,
  WorkingContextStore,
} from "@ludens/core/context-state/workspace-types.ts";

export interface DistillationToolOptions {
  readonly store: WorkingContextStore;
  readonly access: ContextArtifactAccess;
  readonly sessions: SessionManager;
  readonly limits: WorkingContextLimits;
  readonly worldBindingKey?: string;
}

interface ReadPageEvidence {
  artifactId: string;
  contentHash: string;
  offset: number;
  endOffset: number;
  reachedEnd: boolean;
}

function invalid(message: string): WorkingContextError {
  return new WorkingContextError("invalid_request", message);
}

function requiredString(
  args: Record<string, unknown>,
  key: string
): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw invalid(`${key} must be a string`);
  }
  return value;
}

function optionalStringArray(
  args: Record<string, unknown>,
  key: string
): string[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.length === 0)
  ) {
    throw invalid(`${key} must be an array of non-empty strings`);
  }
  return [...value];
}

function requiredStringArray(
  args: Record<string, unknown>,
  key: string
): string[] {
  const value = optionalStringArray(args, key);
  if (value === undefined) {
    throw invalid(`${key} is required`);
  }
  return value;
}

function parseEvidenceRef(
  value: unknown,
  label: string
): DistillationEvidenceRef {
  if (!isRecord(value) || !isNonEmptyString(value.ref)) {
    throw invalid(`${label} is invalid`);
  }
  if (
    value.contentHash !== undefined &&
    typeof value.contentHash !== "string"
  ) {
    throw invalid(`${label}.contentHash must be a string`);
  }
  if (
    value.freshness !== undefined &&
    value.freshness !== "current" &&
    value.freshness !== "recent" &&
    value.freshness !== "historical" &&
    value.freshness !== "unknown"
  ) {
    throw invalid(`${label}.freshness is invalid`);
  }
  let ranges: Array<{ offset: number; endOffset: number }> | undefined;
  if (value.ranges !== undefined) {
    if (!Array.isArray(value.ranges)) {
      throw invalid(`${label}.ranges must be an array`);
    }
    ranges = value.ranges.map((range, index) => {
      if (
        !isRecord(range) ||
        !isNonNegativeInteger(range.offset) ||
        !isNonNegativeInteger(range.endOffset) ||
        range.offset > range.endOffset
      ) {
        throw invalid(`${label}.ranges[${index}] is invalid`);
      }
      return {
        offset: range.offset,
        endOffset: range.endOffset,
      };
    });
  }
  return {
    ref: value.ref,
    ...(value.contentHash === undefined
      ? {}
      : { contentHash: value.contentHash }),
    ...(ranges === undefined ? {} : { ranges }),
    ...(value.freshness === undefined
      ? {}
      : { freshness: value.freshness as DistillationFreshness }),
  };
}

function parseEvidenceRefs(
  value: unknown,
  label: string
): DistillationEvidenceRef[] {
  if (!Array.isArray(value)) {
    throw invalid(`${label} must be an array`);
  }
  return value.map((candidate, index) =>
    parseEvidenceRef(candidate, `${label}[${index}]`)
  );
}

function parseFindings(value: unknown): DistillationFinding[] {
  if (!Array.isArray(value)) {
    throw invalid("findings must be an array");
  }
  return value.map((candidate, index) => {
    const label = `findings[${index}]`;
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.statement) ||
      (candidate.kind !== "extracted" && candidate.kind !== "inferred")
    ) {
      throw invalid(`${label} is invalid`);
    }
    const evidenceRefs = parseEvidenceRefs(
      candidate.evidenceRefs,
      `${label}.evidenceRefs`
    );
    if (evidenceRefs.length === 0) {
      throw invalid(`${label}.evidenceRefs must not be empty`);
    }
    const assumptions = optionalStringArray(candidate, "assumptions");
    const applicability = optionalStringArray(
      candidate,
      "applicability"
    );
    return {
      id: candidate.id,
      statement: candidate.statement,
      kind: candidate.kind,
      evidenceRefs,
      ...(assumptions === undefined ? {} : { assumptions }),
      ...(applicability === undefined ? {} : { applicability }),
    };
  });
}

function parseConstraints(value: unknown): DistillationConstraint[] {
  if (!Array.isArray(value)) {
    throw invalid("constraints must be an array");
  }
  return value.map((candidate, index) => {
    const label = `constraints[${index}]`;
    if (!isRecord(candidate) || !isNonEmptyString(candidate.text)) {
      throw invalid(`${label} is invalid`);
    }
    const evidenceRefs = parseEvidenceRefs(
      candidate.evidenceRefs,
      `${label}.evidenceRefs`
    );
    if (evidenceRefs.length === 0) {
      throw invalid(`${label}.evidenceRefs must not be empty`);
    }
    return { text: candidate.text, evidenceRefs };
  });
}

function parseCoverage(value: unknown): DistillationCoverage {
  if (!isRecord(value)) {
    throw invalid("coverage must be an object");
  }
  return {
    reviewedRefs: parseEvidenceRefs(
      value.reviewedRefs,
      "coverage.reviewedRefs"
    ),
    omittedRefs: requiredStringArray(value, "omittedRefs"),
    unresolved: requiredStringArray(value, "unresolved"),
  };
}

async function collectReadEvidence(
  sessions: SessionManager,
  sessionId: SessionId
): Promise<Map<string, ReadPageEvidence[]>> {
  const entries = await sessions.getTranscriptEntries(sessionId);
  const evidence = new Map<string, ReadPageEvidence[]>();
  for (const entry of entries) {
    const message = entry.message;
    if (message.role !== "tool") {
      continue;
    }
    const metadata = message.metadata as
      | Record<string, unknown>
      | undefined;
    if (metadata?.contextArtifactPage !== true) {
      continue;
    }
    const artifactId = metadata.artifactId;
    const contentHash = metadata.contentHash;
    const offset = metadata.pageOffset;
    const endOffset = metadata.pageEndOffset;
    const reachedEnd = metadata.pageReachedEnd;
    if (
      !isNonEmptyString(artifactId) ||
      !isNonEmptyString(contentHash) ||
      !isNonNegativeInteger(offset) ||
      !isNonNegativeInteger(endOffset) ||
      offset > endOffset ||
      typeof reachedEnd !== "boolean"
    ) {
      continue;
    }
    const pages = evidence.get(artifactId) ?? [];
    pages.push({
      artifactId,
      contentHash,
      offset,
      endOffset,
      reachedEnd,
    });
    evidence.set(artifactId, pages);
  }
  return evidence;
}

function rangeCovered(
  pages: ReadPageEvidence[],
  range: { offset: number; endOffset: number }
): boolean {
  if (range.offset === range.endOffset) {
    return true;
  }
  const sorted = [...pages].sort((a, b) => a.offset - b.offset);
  let cursor = range.offset;
  for (const page of sorted) {
    if (page.endOffset <= cursor) {
      continue;
    }
    if (page.offset > cursor) {
      return false;
    }
    cursor = Math.max(cursor, page.endOffset);
    if (cursor >= range.endOffset) {
      return true;
    }
  }
  return cursor >= range.endOffset;
}

async function verifyEvidence(
  draft: DistillationDraft,
  sessionId: SessionId,
  options: DistillationToolOptions
): Promise<{ partialRefs: string[]; unverifiedRefs: string[] }> {
  const evidence = await collectReadEvidence(
    options.sessions,
    sessionId
  );
  const partialRefs = new Set<string>();
  const unverifiedRefs = new Set<string>();
  const references = [
    ...draft.findings.flatMap((finding) => finding.evidenceRefs),
    ...draft.constraints.flatMap((constraint) =>
      constraint.evidenceRefs
    ),
    ...draft.coverage.reviewedRefs,
  ];
  for (const reference of references) {
    if (!reference.ref.startsWith(CONTEXT_ARTIFACT_PREFIX)) {
      // Declared but not resolvable by the current trusted access layer.
      unverifiedRefs.add(reference.ref);
      continue;
    }
    const pages = evidence.get(reference.ref);
    if (pages === undefined || pages.length === 0) {
      throw new WorkingContextError(
        "unread_evidence",
        `artifact ${reference.ref} was not read in this Session`
      );
    }
    const descriptor = await options.access.describe(
      {
        artifactRef: reference.ref,
        ...(reference.contentHash === undefined
          ? {}
          : { contentHash: reference.contentHash }),
      },
      {
        sessionId,
        ...(options.worldBindingKey === undefined
          ? {}
          : { worldBindingKey: options.worldBindingKey }),
      }
    );
    if (descriptor.completeness !== "complete") {
      partialRefs.add(reference.ref);
    }
    if (reference.contentHash !== undefined) {
      const matched = pages.some(
        (page) => page.contentHash === reference.contentHash
      );
      if (!matched) {
        throw new WorkingContextError(
          "hash_mismatch",
          `read pages for ${reference.ref} do not match the claimed hash`
        );
      }
    }
    for (const range of reference.ranges ?? []) {
      if (!rangeCovered(pages, range)) {
        throw new WorkingContextError(
          "coverage_exceeded",
          `claimed range ${range.offset}-${range.endOffset} was not read for ${reference.ref}`,
          {
            details: {
              artifactRef: reference.ref,
              offset: range.offset,
              endOffset: range.endOffset,
            },
          }
        );
      }
    }
  }
  for (const releaseCandidate of draft.releaseCandidates ?? []) {
    const pages = evidence.get(releaseCandidate);
    const endPage = pages?.find((page) => page.reachedEnd);
    if (pages === undefined || endPage === undefined) {
      throw new WorkingContextError(
        "release_not_eligible",
        `artifact ${releaseCandidate} was not read to the end`
      );
    }
    if (
      !rangeCovered(pages, {
        offset: 0,
        endOffset: endPage.endOffset,
      })
    ) {
      throw new WorkingContextError(
        "release_not_eligible",
        `artifact ${releaseCandidate} was not read from the start`
      );
    }
    const descriptor = await options.access.describe(
      { artifactRef: releaseCandidate },
      {
        sessionId,
        ...(options.worldBindingKey === undefined
          ? {}
          : { worldBindingKey: options.worldBindingKey }),
      }
    );
    if (descriptor.completeness !== "complete") {
      throw new WorkingContextError(
        "release_not_eligible",
        `artifact ${releaseCandidate} is not a complete source`
      );
    }
  }
  return {
    partialRefs: [...partialRefs],
    unverifiedRefs: [...unverifiedRefs],
  };
}

function commitParameters(
  limits: WorkingContextLimits
): Record<string, unknown> {
  const evidenceRef = {
    type: "object",
    properties: {
      ref: { type: "string", maxLength: limits.maxRefChars },
      contentHash: { type: "string", maxLength: 80 },
      freshness: {
        type: "string",
        enum: ["current", "recent", "historical", "unknown"],
      },
      ranges: {
        type: "array",
        maxItems: limits.maxEvidenceRefs,
        items: {
          type: "object",
          properties: {
            offset: { type: "integer", minimum: 0 },
            endOffset: { type: "integer", minimum: 0 },
          },
          required: ["offset", "endOffset"],
          additionalProperties: false,
        },
      },
    },
    required: ["ref"],
    additionalProperties: false,
  };
  return {
    type: "object",
    properties: {
      workspaceId: { type: "string", maxLength: 128 },
      expectedRevision: { type: "integer", minimum: 1 },
      summary: { type: "string", maxLength: limits.maxSummaryChars },
      findings: {
        type: "array",
        maxItems: limits.maxFindings,
        items: {
          type: "object",
          properties: {
            id: { type: "string", maxLength: 128 },
            statement: {
              type: "string",
              maxLength: limits.maxStatementChars,
            },
            kind: { type: "string", enum: ["extracted", "inferred"] },
            evidenceRefs: {
              type: "array",
              maxItems: limits.maxEvidenceRefs,
              items: evidenceRef,
            },
            assumptions: {
              type: "array",
              maxItems: limits.maxFindings,
              items: {
                type: "string",
                maxLength: limits.maxStatementChars,
              },
            },
            applicability: {
              type: "array",
              maxItems: limits.maxFindings,
              items: {
                type: "string",
                maxLength: limits.maxStatementChars,
              },
            },
          },
          required: [
            "id",
            "statement",
            "kind",
            "evidenceRefs",
          ],
          additionalProperties: false,
        },
      },
      constraints: {
        type: "array",
        maxItems: limits.maxConstraints,
        items: {
          type: "object",
          properties: {
            text: {
              type: "string",
              maxLength: limits.maxConstraintChars,
            },
            evidenceRefs: {
              type: "array",
              maxItems: limits.maxEvidenceRefs,
              items: evidenceRef,
            },
          },
          required: ["text", "evidenceRefs"],
          additionalProperties: false,
        },
      },
      uncertainties: {
        type: "array",
        maxItems: limits.maxUncertainties,
        items: {
          type: "string",
          maxLength: limits.maxStatementChars,
        },
      },
      coverage: {
        type: "object",
        properties: {
          reviewedRefs: {
            type: "array",
            maxItems: limits.maxEvidenceRefs,
            items: evidenceRef,
          },
          omittedRefs: {
            type: "array",
            maxItems: limits.maxEvidenceRefs,
            items: {
              type: "string",
              maxLength: limits.maxRefChars,
            },
          },
          unresolved: {
            type: "array",
            maxItems: limits.maxPendingQueries,
            items: {
              type: "string",
              maxLength: limits.maxStatementChars,
            },
          },
        },
        required: ["reviewedRefs", "omittedRefs", "unresolved"],
        additionalProperties: false,
      },
      releaseCandidates: {
        type: "array",
        maxItems: limits.maxArtifactRefs,
        items: {
          type: "string",
          maxLength: limits.maxRefChars,
        },
      },
    },
    required: [
      "workspaceId",
      "expectedRevision",
      "summary",
      "findings",
      "constraints",
      "uncertainties",
      "coverage",
    ],
    additionalProperties: false,
  };
}

/**
 * Explicit distillation commit. The handler verifies evidence ranges against
 * persisted read pages, stages a candidate, and does not publish it; the
 * AgentLoop post-persist hook publishes after the Tool Result is durable.
 */
export function createDistillationTool(
  options: DistillationToolOptions
): RegisteredTool[] {
  const store = options.store;
  return [
    {
      name: CONTEXT_STATE_TOOL_NAMES.commit,
      description:
        "Stage a structured task conclusion with evidence ranges and coverage. Returns accepted_pending_commit; publication happens after this tool result is persisted. Artifact evidence must have been read in this Session.",
      parameters: commitParameters(options.limits),
      category: "memory",
      executionMode: "immediate",
      sideEffect: "session",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      metadata: { contextState: "distillation" },
      handler: async (args, context) => {
        try {
          const draft: DistillationDraft = {
            workspaceId: requiredString(args, "workspaceId"),
            expectedRevision: (() => {
              const value = args.expectedRevision;
              if (!isPositiveInteger(value)) {
                throw invalid(
                  "expectedRevision must be a positive integer"
                );
              }
              return value;
            })(),
            summary: requiredString(args, "summary"),
            findings: parseFindings(args.findings),
            constraints: parseConstraints(args.constraints),
            uncertainties: requiredStringArray(args, "uncertainties"),
            coverage: parseCoverage(args.coverage),
            ...(args.releaseCandidates === undefined
              ? {}
              : {
                  releaseCandidates: optionalStringArray(
                    args,
                    "releaseCandidates"
                  ),
                }),
          };
          const evidence = await verifyEvidence(
            draft,
            context.sessionId,
            options
          );
          draft.coverage.partialRefs = evidence.partialRefs;
          draft.coverage.unverifiedRefs = evidence.unverifiedRefs;
          const result = await store.submitCandidate({
            sessionId: context.sessionId,
            workspaceId: draft.workspaceId,
            expectedRevision: draft.expectedRevision,
            operationId: context.toolCallId,
            draft,
          });
          return completedToolResult(
            CONTEXT_STATE_TOOL_NAMES.commit,
            result,
            {
              status: result.status,
              workspaceId: draft.workspaceId,
              revision:
                result.status === "accepted_pending_commit"
                  ? result.expectedRevision
                  : result.revision,
              candidateId:
                result.status === "accepted_pending_commit"
                  ? result.candidateId
                  : undefined,
              partialRefs: evidence.partialRefs,
              unverifiedRefs: evidence.unverifiedRefs,
            }
          );
        } catch (error) {
          return toolFailure(error, {
            toolName: CONTEXT_STATE_TOOL_NAMES.commit,
            failureLabel: "distillation commit failed",
            cancelledMessage: "distillation commit was cancelled",
          });
        }
      },
    },
  ];
}
