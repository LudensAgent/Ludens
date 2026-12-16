import { createHash } from "node:crypto";

import { isNonEmptyString, isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { ContextError } from "@ludensagent/core/context/errors.ts";
import type {
  ContextMessageGroup,
  ContextProjectionEntry,
  ContextProjectionPlan,
  ContextProjectionReceipt,
  ContextProjectionTrace,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const ARTIFACT_HANDLE_PATTERN = /^art_[1-9]\d*$/;

/** Bounds for one trusted projection entry. */
export const MAX_PROJECTION_ENTRIES = 512;
export const MAX_PROJECTION_REFS = 32;
export const MAX_PROJECTION_RANGES = 16;
export const MAX_PROJECTION_FINDINGS = 6;
export const MAX_PROJECTION_CONSTRAINTS = 6;
export const MAX_PROJECTION_UNCERTAINTIES = 4;
export const MAX_PROJECTION_NOTES = 6;
export const MAX_PROJECTION_REF_CHARS = 512;
export const MAX_PROJECTION_TEXT_CHARS = 2_000;
export const MAX_PROJECTED_CONTENT_CHARS = 16_000;
export const PROJECTION_PREVIEW_CHARS = 400;

function invalidContext(message: string): ContextError {
  return new ContextError("invalid_context", message);
}

function invalidRequest(message: string): ContextError {
  return new ContextError("invalid_request", message);
}

/**
 * Artifact hashes are a cross-layer contract. P3 does not depend on the
 * Context State module, so the SHA-256 shape is defined locally; the value
 * must stay byte-identical to `contentHashOf` in context-state.
 */
export function projectedContentHashOf(content: string): string {
  return `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}`;
}

function validateEvidenceArray(
  value: unknown,
  label: string
): void {
  if (!Array.isArray(value) || value.length > MAX_PROJECTION_REFS) {
    throw invalidRequest(`${label} is invalid`);
  }
  for (const [index, raw] of value.entries()) {
    const refLabel = `${label}[${index}]`;
    if (!isRecord(raw) || !isNonEmptyString(raw.ref)) {
      throw invalidRequest(`${refLabel} is invalid`);
    }
    if (
      raw.contentHash !== undefined &&
      (typeof raw.contentHash !== "string" ||
        !CONTENT_HASH_PATTERN.test(raw.contentHash))
    ) {
      throw invalidRequest(`${refLabel}.contentHash is invalid`);
    }
    if (
      raw.freshness !== undefined &&
      raw.freshness !== "current" &&
      raw.freshness !== "recent" &&
      raw.freshness !== "historical" &&
      raw.freshness !== "unknown"
    ) {
      throw invalidRequest(`${refLabel}.freshness is invalid`);
    }
    if (raw.ranges !== undefined) {
      if (
        !Array.isArray(raw.ranges) ||
        raw.ranges.length > MAX_PROJECTION_RANGES
      ) {
        throw invalidRequest(`${refLabel}.ranges is invalid`);
      }
      for (const range of raw.ranges) {
        if (
          !isRecord(range) ||
          typeof range.offset !== "number" ||
          !Number.isInteger(range.offset) ||
          range.offset < 0 ||
          typeof range.endOffset !== "number" ||
          !Number.isInteger(range.endOffset) ||
          range.endOffset < range.offset
        ) {
          throw invalidRequest(`${refLabel}.ranges is invalid`);
        }
      }
    }
  }
}

function validateStringArray(
  value: unknown,
  label: string,
  maxItems: number
): string[] {
  if (
    !Array.isArray(value) ||
    value.length > maxItems ||
    value.some(
      (item) =>
        !isNonEmptyString(item) || item.length > MAX_PROJECTION_TEXT_CHARS
    )
  ) {
    throw invalidRequest(`${label} is invalid`);
  }
  return [...value];
}

function validateEntry(
  raw: unknown,
  index: number
): asserts raw is ContextProjectionEntry {
  const label = `projection.entries[${index}]`;
  if (!isRecord(raw)) {
    throw invalidRequest(`${label} must be an object`);
  }
  if (!isNonEmptyString(raw.sourceMessageId)) {
    throw invalidRequest(`${label}.sourceMessageId is invalid`);
  }
  if (
    typeof raw.sourceSequence !== "number" ||
    !Number.isInteger(raw.sourceSequence) ||
    raw.sourceSequence < 1
  ) {
    throw invalidRequest(`${label}.sourceSequence is invalid`);
  }
  if (
    typeof raw.sourceContentHash !== "string" ||
    !CONTENT_HASH_PATTERN.test(raw.sourceContentHash)
  ) {
    throw invalidRequest(`${label}.sourceContentHash is invalid`);
  }
  if (
    raw.presentation !== "original" &&
    raw.presentation !== "reference" &&
    raw.presentation !== "distilled"
  ) {
    throw invalidRequest(`${label}.presentation is invalid`);
  }
  if (
    !isNonEmptyString(raw.artifactRef) ||
    raw.artifactRef.length > MAX_PROJECTION_REF_CHARS
  ) {
    throw invalidRequest(`${label}.artifactRef is invalid`);
  }
  if (
    raw.artifactHandle !== undefined &&
    (typeof raw.artifactHandle !== "string" ||
      !ARTIFACT_HANDLE_PATTERN.test(raw.artifactHandle))
  ) {
    throw invalidRequest(`${label}.artifactHandle is invalid`);
  }
  if (raw.presentation !== "original") {
    if (
      typeof raw.readTool !== "string" ||
      !TOOL_NAME_PATTERN.test(raw.readTool) ||
      raw.readTool.length > 64
    ) {
      throw invalidRequest(`${label}.readTool is invalid`);
    }
  }
  if (
    (raw.artifactContentHash === undefined) !==
    (raw.pageRange === undefined)
  ) {
    throw invalidRequest(
      `${label} artifactContentHash and pageRange must be provided together`
    );
  }
  if (
    raw.artifactContentHash !== undefined &&
    (typeof raw.artifactContentHash !== "string" ||
      !CONTENT_HASH_PATTERN.test(raw.artifactContentHash))
  ) {
    throw invalidRequest(`${label}.artifactContentHash is invalid`);
  }
  if (raw.pageRange !== undefined) {
    if (
      raw.consumedAfterSequence === undefined ||
      typeof raw.consumedAfterSequence !== "number" ||
      !Number.isInteger(raw.consumedAfterSequence) ||
      raw.consumedAfterSequence <= raw.sourceSequence
    ) {
      throw invalidRequest(`${label}.consumedAfterSequence is invalid`);
    }
    if (
      !isRecord(raw.pageRange) ||
      typeof raw.pageRange.offset !== "number" ||
      !Number.isInteger(raw.pageRange.offset) ||
      raw.pageRange.offset < 0 ||
      typeof raw.pageRange.endOffset !== "number" ||
      !Number.isInteger(raw.pageRange.endOffset) ||
      raw.pageRange.endOffset < raw.pageRange.offset
    ) {
      throw invalidRequest(`${label}.pageRange is invalid`);
    }
  }
  if (
    raw.workspaceId !== undefined &&
    (!isNonEmptyString(raw.workspaceId) || raw.workspaceId.length > 128)
  ) {
    throw invalidRequest(`${label}.workspaceId is invalid`);
  }
  if (
    raw.workspaceRevision !== undefined &&
    (typeof raw.workspaceRevision !== "number" ||
      !Number.isInteger(raw.workspaceRevision) ||
      raw.workspaceRevision < 1)
  ) {
    throw invalidRequest(`${label}.workspaceRevision is invalid`);
  }
  if (raw.presentation === "distilled") {
    if (raw.workspaceId === undefined || raw.workspaceRevision === undefined) {
      throw invalidRequest(
        `${label} distilled views require workspaceId and workspaceRevision`
      );
    }
  }
  if (raw.findings !== undefined) {
    if (
      !Array.isArray(raw.findings) ||
      raw.findings.length > MAX_PROJECTION_FINDINGS
    ) {
      throw invalidRequest(`${label}.findings is invalid`);
    }
    for (const [findingIndex, finding] of raw.findings.entries()) {
      const findingLabel = `${label}.findings[${findingIndex}]`;
      if (!isRecord(finding)) {
        throw invalidRequest(`${findingLabel} must be an object`);
      }
      if (!isNonEmptyString(finding.id)) {
        throw invalidRequest(`${findingLabel}.id is invalid`);
      }
      if (
        !isNonEmptyString(finding.statement) ||
        finding.statement.length > MAX_PROJECTION_TEXT_CHARS
      ) {
        throw invalidRequest(`${findingLabel}.statement is invalid`);
      }
      if (finding.kind !== "extracted" && finding.kind !== "inferred") {
        throw invalidRequest(`${findingLabel}.kind is invalid`);
      }
      validateStringArray(
        finding.evidenceRefs,
        `${findingLabel}.evidenceRefs`,
        MAX_PROJECTION_REFS
      );
      if (finding.evidence !== undefined) {
        validateEvidenceArray(
          finding.evidence,
          `${findingLabel}.evidence`
        );
      }
      if (finding.assumptions !== undefined) {
        validateStringArray(
          finding.assumptions,
          `${findingLabel}.assumptions`,
          MAX_PROJECTION_NOTES
        );
      }
      if (finding.applicability !== undefined) {
        validateStringArray(
          finding.applicability,
          `${findingLabel}.applicability`,
          MAX_PROJECTION_NOTES
        );
      }
    }
  }
  if (raw.constraints !== undefined) {
    if (
      !Array.isArray(raw.constraints) ||
      raw.constraints.length > MAX_PROJECTION_CONSTRAINTS
    ) {
      throw invalidRequest(`${label}.constraints is invalid`);
    }
    for (const [constraintIndex, constraint] of raw.constraints.entries()) {
      const constraintLabel = `${label}.constraints[${constraintIndex}]`;
      if (!isRecord(constraint)) {
        throw invalidRequest(`${constraintLabel} must be an object`);
      }
      if (!isNonEmptyString(constraint.id)) {
        throw invalidRequest(`${constraintLabel}.id is invalid`);
      }
      if (
        !isNonEmptyString(constraint.text) ||
        constraint.text.length > MAX_PROJECTION_TEXT_CHARS
      ) {
        throw invalidRequest(`${constraintLabel}.text is invalid`);
      }
      validateStringArray(
        constraint.evidenceRefs,
        `${constraintLabel}.evidenceRefs`,
        MAX_PROJECTION_REFS
      );
      if (constraint.evidence !== undefined) {
        validateEvidenceArray(
          constraint.evidence,
          `${constraintLabel}.evidence`
        );
      }
    }
  }
  if (raw.uncertainties !== undefined) {
    validateStringArray(
      raw.uncertainties,
      `${label}.uncertainties`,
      MAX_PROJECTION_UNCERTAINTIES
    );
  }
  if (
    raw.presentation === "distilled" &&
    (raw.findings === undefined || raw.findings.length === 0) &&
    (raw.constraints === undefined || raw.constraints.length === 0)
  ) {
    throw invalidRequest(
      `${label} distilled views require at least one retained finding or constraint`
    );
  }
}

/** Validates a caller-supplied projection plan at the P3 boundary. */
export function validateProjectionPlan(
  raw: unknown
): asserts raw is ContextProjectionPlan {
  if (!isRecord(raw)) {
    throw invalidRequest("projection must be an object");
  }
  if (raw.version !== 1) {
    throw invalidRequest("projection.version must be 1");
  }
  if (raw.workspaceId !== undefined && !isNonEmptyString(raw.workspaceId)) {
    throw invalidRequest("projection.workspaceId is invalid");
  }
  if (
    raw.workspaceRevision !== undefined &&
    (typeof raw.workspaceRevision !== "number" ||
      !Number.isInteger(raw.workspaceRevision) ||
      raw.workspaceRevision < 1)
  ) {
    throw invalidRequest("projection.workspaceRevision is invalid");
  }
  if (
    !Array.isArray(raw.entries) ||
    raw.entries.length > MAX_PROJECTION_ENTRIES
  ) {
    throw invalidRequest("projection.entries is invalid");
  }
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries.entries()) {
    validateEntry(entry, index);
    if (
      entry.presentation === "distilled" &&
      raw.workspaceId !== undefined &&
      entry.workspaceId !== raw.workspaceId
    ) {
      throw invalidRequest(
        `projection.entries[${index}].workspaceId does not match the plan`
      );
    }
    if (
      entry.presentation === "distilled" &&
      raw.workspaceRevision !== undefined &&
      entry.workspaceRevision !== raw.workspaceRevision
    ) {
      throw invalidRequest(
        `projection.entries[${index}].workspaceRevision does not match the plan`
      );
    }
    if (seen.has(entry.sourceMessageId)) {
      throw invalidRequest(
        `projection.entries[${index}] duplicates sourceMessageId`
      );
    }
    seen.add(entry.sourceMessageId);
  }
}

/**
 * Binds the trusted verifier's receipt back to the exact plan P3 is about to
 * apply. A receipt that names a different source, hash, ref, or workspace
 * revision is rejected before any content is rendered.
 */
export function validateProjectionReceipt(
  receipt: ContextProjectionReceipt,
  plan: ContextProjectionPlan
): void {
  if (receipt.entries.length !== plan.entries.length) {
    throw invalidContext(
      "projection receipt does not cover the plan entries"
    );
  }
  for (const [index, entry] of plan.entries.entries()) {
    const verified = receipt.entries[index];
    if (
      verified === undefined ||
      verified.sourceMessageId !== entry.sourceMessageId ||
      verified.artifactRef !== entry.artifactRef ||
      verified.contentHash !== entry.sourceContentHash ||
      verified.sourceSequence !== entry.sourceSequence
    ) {
      throw invalidContext(
        `projection receipt does not match entry ${entry.sourceMessageId}`
      );
    }
    if (entry.pageRange !== undefined) {
      if (
        verified.artifactContentHash !== entry.artifactContentHash ||
        verified.pageRange?.offset !== entry.pageRange.offset ||
        verified.pageRange?.endOffset !== entry.pageRange.endOffset ||
        verified.consumedAfterSequence !== entry.consumedAfterSequence
      ) {
        throw invalidContext(
          `projection receipt does not bind the consumed page for ${entry.sourceMessageId}`
        );
      }
    }
    if (
      (entry.presentation === "distilled" ||
        entry.pageRange !== undefined) &&
      entry.workspaceId !== undefined
    ) {
      const workspace = receipt.workspaces.find(
        (candidate) => candidate.workspaceId === entry.workspaceId
      );
      if (
        workspace === undefined ||
        workspace.revision !== entry.workspaceRevision
      ) {
        throw invalidContext(
          `projection receipt does not verify workspace revision for ${entry.sourceMessageId}`
        );
      }
    }
  }
}

function previewOf(content: string): { preview: string; truncated: boolean } {
  const points = Array.from(content);
  if (points.length <= PROJECTION_PREVIEW_CHARS) {
    return { preview: content, truncated: false };
  }
  return {
    preview: `${points.slice(0, PROJECTION_PREVIEW_CHARS).join("")}...`,
    truncated: true,
  };
}

/**
 * Renders the only content a projected Tool Result may carry. The output is a
 * deterministic function of the persisted source message and the trusted plan
 * entry; no free-form replacement text is accepted.
 */
export function renderProjectedToolContent(
  entry: ContextProjectionEntry,
  source: MindMessage
): string {
  if (source.role !== "tool") {
    throw invalidContext(
      `projection source ${source.id} is not a tool result`
    );
  }
  if (
    projectedContentHashOf(source.content ?? "") !== entry.sourceContentHash
  ) {
    throw invalidContext(
      `projection source ${source.id} does not match its content hash`
    );
  }
  if (entry.presentation === "original") {
    return source.content ?? "";
  }
  if (source.metadata?.toolResultStatus !== "completed") {
    throw invalidContext(
      `projection source ${source.id} is not a completed tool result`
    );
  }
  const status = source.metadata.toolResultStatus;
  const externalExecutionId = source.metadata.externalExecutionId;
  const isPage = entry.pageRange !== undefined;
  if (isPage) {
    if (
      source.metadata?.contextArtifactPage !== true ||
      source.metadata.artifactId !== entry.artifactRef ||
      source.metadata.contentHash !== entry.artifactContentHash ||
      source.metadata.pageOffset !== entry.pageRange!.offset ||
      source.metadata.pageEndOffset !== entry.pageRange!.endOffset
    ) {
      throw invalidContext(
        `projection source ${source.id} is not the declared consumed page`
      );
    }
  }
  const artifactContentHash = isPage
    ? entry.artifactContentHash!
    : entry.sourceContentHash;
  const renderedArtifactRef = entry.artifactHandle ?? entry.artifactRef;
  if (entry.presentation === "reference") {
    const preview = isPage
      ? undefined
      : previewOf(source.content ?? "");
    return JSON.stringify({
      status,
      ...(externalExecutionId === undefined ? {} : { externalExecutionId }),
      presentation: "reference",
      artifactRef: renderedArtifactRef,
      contentHash: artifactContentHash,
      ...(isPage
        ? {
            pageRange: entry.pageRange,
            consumed: true,
          }
        : {
            bodyAvailable: true,
            analysisState: "not_analyzed",
            preview: preview!.preview,
            previewTruncated: preview!.truncated,
          }),
      coverage: { complete: false, reason: "body_not_presented" },
      readWith: entry.readTool,
    });
  }
  return JSON.stringify({
    status,
    ...(externalExecutionId === undefined ? {} : { externalExecutionId }),
    presentation: "distilled",
    artifactRef: renderedArtifactRef,
    contentHash: artifactContentHash,
    ...(isPage
      ? { pageRange: entry.pageRange, consumed: true }
      : {}),
    workspaceId: entry.workspaceId,
    // The workspace revision stays in the plan entry for verification but is
    // not rendered: including it would rewrite every distilled view whenever
    // the workspace advances, which breaks the cached history prefix.
    findings: (entry.findings ?? []).map((finding) => ({
      id: finding.id,
      statement: finding.statement,
      kind: finding.kind,
      evidenceRefs: finding.evidenceRefs,
      ...(finding.evidence === undefined
        ? {}
        : { evidence: finding.evidence }),
      ...(finding.assumptions === undefined
        ? {}
        : { assumptions: finding.assumptions }),
      ...(finding.applicability === undefined
        ? {}
        : { applicability: finding.applicability }),
    })),
    constraints: (entry.constraints ?? []).map((constraint) => ({
      id: constraint.id,
      text: constraint.text,
      evidenceRefs: constraint.evidenceRefs,
      ...(constraint.evidence === undefined
        ? {}
        : { evidence: constraint.evidence }),
    })),
    uncertainties: entry.uncertainties ?? [],
    coverage: { complete: false, reason: "body_not_presented" },
    readWith: entry.readTool,
  });
}

export interface ProjectedMessageCost {
  messageId: string;
  presentation: "reference" | "distilled";
  sourceTokens: number;
  projectedTokens: number;
}

export interface ProjectionApplication {
  groups: ContextMessageGroup[];
  trace: ContextProjectionTrace;
  projected: ProjectedMessageCost[];
}

/**
 * Applies a trusted plan to complete groups after protocol legality checks and
 * before token selection. Messages without an entry stay byte-identical.
 * Entries whose source was compacted or dropped are ignored; an entry that
 * matches a present source must be valid or the build fails.
 */
export function applyProjectionPlan(
  groups: ContextMessageGroup[],
  plan: ContextProjectionPlan,
  estimator: TokenEstimator
): ProjectionApplication {
  validateProjectionPlan(plan);
  const entriesById = new Map(
    plan.entries.map((entry) => [entry.sourceMessageId, entry])
  );
  if (entriesById.size === 0) {
    return {
      groups,
      trace: {
        entries: 0,
        applied: 0,
        referenceViews: 0,
        distilledViews: 0,
        sourceTokens: 0,
        projectedTokens: 0,
        savedTokens: 0,
      },
      projected: [],
    };
  }
  let applied = 0;
  let referenceViews = 0;
  let distilledViews = 0;
  let sourceTokens = 0;
  let projectedTokens = 0;
  const projectedMessages: ProjectedMessageCost[] = [];
  const projectedGroups = groups.map((group) => {
    if (!group.messages.some((message) => entriesById.has(message.id))) {
      return group;
    }
    if (!group.complete) {
      throw invalidContext(
        `projection cannot target incomplete group ${group.id}`
      );
    }
    let changed = false;
    let tokenCount = group.tokenCount;
    const messages = group.messages.map((message) => {
      const entry = entriesById.get(message.id);
      if (entry === undefined) {
        return message;
      }
      if (
        (group.firstSequence !== undefined &&
          entry.sourceSequence < group.firstSequence) ||
        (group.lastSequence !== undefined &&
          entry.sourceSequence > group.lastSequence)
      ) {
        throw invalidContext(
          `projection source ${message.id} is outside its group sequence range`
        );
      }
      const projected = renderProjectedToolContent(entry, message);
      if (!projectedContentIsBounded(projected)) {
        throw invalidContext(
          `projection source ${message.id} renders more than ${MAX_PROJECTED_CONTENT_CHARS} characters`
        );
      }
      if (projected === (message.content ?? "")) {
        return message;
      }
      const projectedMessage = { ...message, content: projected };
      const sourceCost = estimator.estimateMessage(message);
      const projectedCost = estimator.estimateMessage(projectedMessage);
      sourceTokens += sourceCost;
      projectedTokens += projectedCost;
      tokenCount += projectedCost - sourceCost;
      if (entry.presentation === "reference") {
        referenceViews += 1;
      } else if (entry.presentation === "distilled") {
        distilledViews += 1;
      }
      projectedMessages.push({
        messageId: message.id,
        presentation:
          entry.presentation === "distilled" ? "distilled" : "reference",
        sourceTokens: sourceCost,
        projectedTokens: projectedCost,
      });
      applied += 1;
      changed = true;
      return projectedMessage;
    });
    if (!changed) {
      return group;
    }
    return {
      ...group,
      messages,
      tokenCount,
    };
  });
  return {
    groups: projectedGroups,
    trace: {
      entries: plan.entries.length,
      applied,
      referenceViews,
      distilledViews,
      sourceTokens,
      projectedTokens,
      savedTokens: sourceTokens - projectedTokens,
    },
    projected: projectedMessages,
  };
}

/** True when rendered content exceeds the bounded view size. */
export function projectedContentIsBounded(content: string): boolean {
  return content.length <= MAX_PROJECTED_CONTENT_CHARS;
}
