import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import { CONTEXT_ARTIFACT_PREFIX, CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import { WorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import type {
  DistillationConstraint,
  DistillationCoverage,
  DistillationDraft,
  DistillationEvidenceRef,
  DistillationFinding,
  DistillationFreshness,
  DistillationReceipt,
  StoredDistillationCandidate,
  SubmitDistillationInput,
  SubmitDistillationResult,
} from "@ludensagent/core/context-state/distillation-types.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  MAX_PLAN_TEXT_CHARS,
  WORKING_CONTEXT_GOAL_KINDS,
  type CreateWorkingContextInput,
  type ListWorkingContextsOptions,
  type SelectWorkingContextOptions,
  type SetWorkingContextLifecycleInput,
  type UpdateWorkingContextInput,
  type WorkingContext,
  type WorkingContextAnchor,
  type WorkingContextAnchorInput,
  type WorkingContextApproach,
  type WorkingContextApproachInput,
  type WorkingContextChecklistItem,
  type WorkingContextChecklistStatus,
  type WorkingContextConstraint,
  type WorkingContextConstraintInput,
  type WorkingContextCoverage,
  type WorkingContextDetour,
  type WorkingContextFinding,
  type WorkingContextFindingInput,
  type WorkingContextGoalKind,
  type WorkingContextHorizon,
  type WorkingContextLifecycle,
  type WorkingContextLimits,
  type WorkingContextMilestone,
  type WorkingContextMilestoneInput,
  type WorkingContextMilestoneStatus,
  type WorkingContextNeed,
  type WorkingContextNeedInput,
  type WorkingContextStore,
  type WorkingContextSummary,
  type WorkingContextSwitchKind,
} from "@ludensagent/core/context-state/workspace-types.ts";

const MAX_CHECKLIST_ITEMS = 16;
const MAX_MILESTONES = 12;
const MAX_ANCHORS = 12;
const MAX_NEEDS = 12;
const MAX_ANCHOR_LABEL_CHARS = 80;
const MAX_ANCHOR_LOCATION_CHARS = 120;
const MAX_RESOURCE_NAME_CHARS = 80;
const HORIZONS: ReadonlySet<string> = new Set(["project", "stage"]);
const SWITCH_KINDS: ReadonlySet<string> = new Set([
  "survival_urgent",
  "prerequisite",
  "blocked",
  "reprioritize",
]);
const CHECKLIST_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "active",
  "done",
  "blocked",
  "dropped",
]);
const MILESTONE_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "active",
  "done",
  "deferred",
  "dropped",
]);

function pruneClosedPlanItems<
  T extends { readonly id: string; readonly status: string; readonly updatedAt: number },
>(items: T[], limit: number, protectedId?: string): T[] {
  if (items.length <= limit) return items;
  const excess = items.length - limit;
  const closedIndices = items
    .map((item, index) => ({ item, index }))
    .filter(
      ({ item }) =>
        item.id !== protectedId &&
        (item.status === "dropped" || item.status === "done")
    )
    .sort((left, right) => {
      const leftRank = left.item.status === "dropped" ? 0 : 1;
      const rightRank = right.item.status === "dropped" ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      if (left.item.updatedAt !== right.item.updatedAt) {
        return left.item.updatedAt - right.item.updatedAt;
      }
      return left.index - right.index;
    });
  if (closedIndices.length === 0) return items;
  const toRemove = new Set(
    closedIndices.slice(0, excess).map((entry) => entry.index)
  );
  return items.filter((_, index) => !toRemove.has(index));
}

function nextPlanId(
  existingIds: readonly string[],
  prefix: "chk" | "anc" | "ms"
): string {
  let max = 0;
  const pattern = new RegExp(`^${prefix}_(\\d+)$`);
  for (const id of existingIds) {
    const match = pattern.exec(id);
    if (match !== null) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > max) {
        max = n;
      }
    }
  }
  return `${prefix}_${max + 1}`;
}

const FORMAT_VERSION = 1;
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const FRESHNESS_VALUES: ReadonlySet<string> = new Set([
  "current",
  "recent",
  "historical",
  "unknown",
]);

function isFreshness(value: unknown): value is DistillationFreshness {
  return typeof value === "string" && FRESHNESS_VALUES.has(value);
}
const WORKSPACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export interface StoredWorkingContextRecord {
  formatVersion: 1;
  workspace: WorkingContext;
  operations: Array<{ id: string; revision: number }>;
  /** Highest approach ID issued on this project, retained after clearing the declaration. */
  lastApproachSeq?: number;

  /** Pending distillation candidates, keyed by Tool Call operation id. */
  candidates?: StoredDistillationCandidate[];
}

/**
 * Storage-facing seam. Implementations return raw values; the core store
 * validates them so a corrupt or unknown file fails closed.
 */
export interface WorkingContextPersistence {
  load(sessionId: SessionId, workspaceId: string): Promise<unknown>;
  save(
    sessionId: SessionId,
    record: StoredWorkingContextRecord
  ): Promise<void>;
  listWorkspaceIds(sessionId: SessionId): Promise<string[]>;
  loadActive(sessionId: SessionId): Promise<string | null>;
  saveActive(
    sessionId: SessionId,
    workspaceId: string | null
  ): Promise<void>;
}

export interface WorkingContextStoreDeps {
  persistence: WorkingContextPersistence;
  limits?: Partial<WorkingContextLimits>;
  clock?: () => number;
  generateId?: (prefix: "ws" | "wf" | "wc" | "dc") => string;

  /** Trusted binding recorded on created workspaces. */
  worldBindingKey?: string;
}

export type WorkspaceFence = <T>(task: () => Promise<T>) => Promise<T>;

function invalidRequest(message: string): WorkingContextError {
  return new WorkingContextError("invalid_request", message);
}

export function assertChecklistDropReasonPlacement(op: object, index: number): void {
  if (Object.hasOwn(op, "revisionReason")) {
    throw invalidRequest(
      `Found revisionReason inside checklistOps[${index}]. Pass revisionReason as a top-level field on ${CONTEXT_STATE_TOOL_NAMES.workspace}.`
    );
  }
}

function workspaceError(
  code: WorkingContextError["code"],
  message: string,
  details?: Record<string, unknown>
): WorkingContextError {
  return new WorkingContextError(code, message, {
    ...(details === undefined ? {} : { details }),
  });
}

function corrupt(workspaceId: string): WorkingContextError {
  return workspaceError(
    "workspace_corrupt",
    `workspace ${workspaceId} is corrupt or uses an unsupported format`,
    { workspaceId }
  );
}

function cloneWorkspace(workspace: WorkingContext): WorkingContext {
  return structuredClone(workspace);
}

function cloneRecord(
  record: StoredWorkingContextRecord
): StoredWorkingContextRecord {
  return structuredClone(record);
}

export function validateWorkingContextLimits(
  limits: WorkingContextLimits
): WorkingContextLimits {
  for (const key of [
    "maxWorkspacesPerSession",
    "maxFindings",
    "maxConstraints",
    "maxUncertainties",
    "maxConflicts",
    "maxPendingQueries",
    "maxDecisionRefs",
    "maxEvidenceRefs",
    "maxArtifactRefs",
    "maxSummaryChars",
    "maxStatementChars",
    "maxConstraintChars",
    "maxRefChars",
    "maxTaskRefChars",
    "maxOverviewChars",
    "maxTotalChars",
    "maxOperations",
    "maxListItems",
    "maxCandidates",
  ] as const) {
    if (!isPositiveInteger(limits[key])) {
      throw invalidRequest(`${key} must be a positive integer`);
    }
  }
  if (
    limits.maxSuspendedStages !== undefined &&
    !isPositiveInteger(limits.maxSuspendedStages)
  ) {
    throw invalidRequest("maxSuspendedStages must be a positive integer");
  }
  if (limits.maxStageChecklistItems !== undefined && !isPositiveInteger(limits.maxStageChecklistItems)) {
    throw invalidRequest("maxStageChecklistItems must be a positive integer");
  }
  return limits;
}

function assertSessionId(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !SESSION_ID_PATTERN.test(value)
  ) {
    throw invalidRequest("sessionId is invalid");
  }
}

function assertWorkspaceId(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !WORKSPACE_ID_PATTERN.test(value)
  ) {
    throw invalidRequest("workspaceId is invalid");
  }
}

function assertOperationId(value: unknown): asserts value is string {
  if (!isNonEmptyString(value) || value.length > 200) {
    throw invalidRequest("operationId is invalid");
  }
}

function parseStringArray(
  value: unknown,
  workspaceId: string
): string[] {
  if (!isStringArray(value)) {
    throw corrupt(workspaceId);
  }
  for (const item of value) {
    if (!isNonEmptyString(item)) {
      throw corrupt(workspaceId);
    }
  }
  return [...value];
}

function parseFindings(
  value: unknown,
  workspaceId: string
): WorkingContextFinding[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.statement) ||
      (candidate.kind !== "extracted" && candidate.kind !== "inferred") ||
      !isStringArray(candidate.evidenceRefs) ||
      (candidate.assumptions !== undefined &&
        !isStringArray(candidate.assumptions)) ||
      (candidate.applicability !== undefined &&
        !isStringArray(candidate.applicability)) ||
      !isNonNegativeInteger(candidate.createdAt)
    ) {
      throw corrupt(workspaceId);
    }
    const evidenceRefs = candidate.evidenceRefs as string[];
    const evidence =
      candidate.evidence === undefined
        ? undefined
        : parseEvidenceRefs(candidate.evidence, workspaceId);
    if (
      evidence !== undefined &&
      evidence.some((ref) => !evidenceRefs.includes(ref.ref))
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      statement: candidate.statement,
      kind: candidate.kind,
      evidenceRefs: [...evidenceRefs],
      ...(evidence === undefined ? {} : { evidence }),
      ...(candidate.assumptions === undefined
        ? {}
        : { assumptions: [...candidate.assumptions] }),
      ...(candidate.applicability === undefined
        ? {}
        : { applicability: [...candidate.applicability] }),
      createdAt: candidate.createdAt,
    };
  });
}

function constraintConditions(value: Record<string, unknown>, workspaceId?: string) {
  const conditions: Pick<WorkingContextConstraint, "appliesWhen" | "revisitWhen"> = {};
  for (const key of ["appliesWhen", "revisitWhen"] as const) {
    const raw = value[key];
    if (raw === undefined) continue;
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text || text.length > MAX_PLAN_TEXT_CHARS) {
      if (workspaceId !== undefined) throw corrupt(workspaceId);
      enforceStringBounds(text, `constraint.${key}`, MAX_PLAN_TEXT_CHARS);
      throw invalidRequest(`constraint.${key} must be a non-empty string`);
    }
    conditions[key] = text;
  }
  return conditions;
}

function parseConstraints(
  value: unknown,
  workspaceId: string
): WorkingContextConstraint[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.text) ||
      !isStringArray(candidate.evidenceRefs)
    ) {
      throw corrupt(workspaceId);
    }
    const evidenceRefs = candidate.evidenceRefs as string[];
    const evidence =
      candidate.evidence === undefined
        ? undefined
        : parseEvidenceRefs(candidate.evidence, workspaceId);
    if (
      evidence !== undefined &&
      evidence.some((ref) => !evidenceRefs.includes(ref.ref))
    ) {
      throw corrupt(workspaceId);
    }
    if (
      candidate.createdAt !== undefined &&
      (typeof candidate.createdAt !== "number" || !Number.isFinite(candidate.createdAt))
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      text: candidate.text,
      ...constraintConditions(candidate, workspaceId),
      evidenceRefs: [...evidenceRefs],
      ...(evidence === undefined ? {} : { evidence }),
      ...(candidate.createdAt === undefined ? {} : { createdAt: candidate.createdAt }),
    };
  });
}

function parseChecklist(
  value: unknown,
  workspaceId: string
): WorkingContextChecklistItem[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.text) ||
      typeof candidate.status !== "string" ||
      !CHECKLIST_STATUSES.has(candidate.status) ||
      (candidate.evidence !== undefined &&
        !isNonEmptyString(candidate.evidence)) ||
      (candidate.note !== undefined && !isNonEmptyString(candidate.note)) ||
      !isNonNegativeInteger(candidate.updatedAt)
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      text: candidate.text,
      status: candidate.status as WorkingContextChecklistStatus,
      ...(candidate.evidence === undefined
        ? {}
        : { evidence: candidate.evidence }),
      ...(candidate.note === undefined ? {} : { note: candidate.note }),
      updatedAt: candidate.updatedAt,
    };
  });
}

function parseDetour(
  value: unknown,
  workspaceId: string
): WorkingContextDetour {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.reason) ||
    (value.resumeAnchorId !== undefined &&
      !isNonEmptyString(value.resumeAnchorId)) ||
    (value.note !== undefined && !isNonEmptyString(value.note)) ||
    !isNonNegativeInteger(value.startedAt)
  ) {
    throw corrupt(workspaceId);
  }
  return {
    reason: value.reason,
    ...(value.resumeAnchorId === undefined
      ? {}
      : { resumeAnchorId: value.resumeAnchorId }),
    ...(value.note === undefined ? {} : { note: value.note }),
    startedAt: value.startedAt,
  };
}

function parseAnchors(
  value: unknown,
  workspaceId: string
): WorkingContextAnchor[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.label) ||
      !isNonEmptyString(candidate.location) ||
      (candidate.space !== undefined &&
        (!isNonEmptyString(candidate.space) || candidate.space.trim().length === 0)) ||
      (candidate.note !== undefined && !isNonEmptyString(candidate.note)) ||
      !isNonNegativeInteger(candidate.createdAt)
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      label: candidate.label,
      location: candidate.location,
      ...(candidate.space === undefined ? {} : { space: candidate.space }),
      ...(candidate.note === undefined ? {} : { note: candidate.note }),
      createdAt: candidate.createdAt,
    };
  });
}

function parseNeeds(
  value: unknown,
  workspaceId: string
): WorkingContextNeed[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.resource) ||
      typeof candidate.quantity !== "number" ||
      !Number.isFinite(candidate.quantity) ||
      candidate.quantity <= 0 ||
      (candidate.note !== undefined && !isNonEmptyString(candidate.note))
    ) {
      throw corrupt(workspaceId);
    }
    return {
      resource: candidate.resource,
      quantity: candidate.quantity,
      ...(candidate.note === undefined ? {} : { note: candidate.note }),
    };
  });
}

function parseMilestones(
  value: unknown,
  workspaceId: string
): WorkingContextMilestone[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.title) ||
      typeof candidate.status !== "string" ||
      !MILESTONE_STATUSES.has(candidate.status) ||
      (candidate.successCriterion !== undefined &&
        !isNonEmptyString(candidate.successCriterion)) ||
      (candidate.evidence !== undefined &&
        !isNonEmptyString(candidate.evidence)) ||
      (candidate.note !== undefined && !isNonEmptyString(candidate.note)) ||
      !isNonNegativeInteger(candidate.updatedAt)
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      title: candidate.title,
      status: candidate.status as WorkingContextMilestoneStatus,
      ...(candidate.successCriterion === undefined
        ? {}
        : { successCriterion: candidate.successCriterion }),
      ...(candidate.evidence === undefined
        ? {}
        : { evidence: candidate.evidence }),
      ...(candidate.note === undefined ? {} : { note: candidate.note }),
      updatedAt: candidate.updatedAt,
    };
  });
}

const PROJECT_WRITE_GUIDANCE =
  'Project workspaces store a long-horizon goal and milestones. Put checklist, needs, currentMethod, exitCriterion, and detours in a bounded horizon:"stage" workspace linked via parentWorkspaceId.';

export const PROJECT_APPROACH_ONLY = "approach is only supported on horizon:'project' workspaces";

export function parseApproachInput(value: unknown, persistedId?: string): WorkingContextApproachInput {
  const invalid = (message: string) => persistedId === undefined ? invalidRequest(message) : corrupt(persistedId);
  if (!isRecord(value)) throw invalid("approach must be an object");
  if (persistedId === undefined) {
    const unexpected = Object.keys(value).find(key => !["summary", "targetMilestoneId", "expectedStages", "revisitWhen"].includes(key));
    if (unexpected !== undefined) throw invalidRequest(`unexpected approach field "${unexpected}"`);
  }
  const text = (key: "summary" | "revisitWhen") => {
    const field = value[key];
    const trimmed = typeof field === "string" ? field.trim() : "";
    if (!trimmed || trimmed.length > MAX_PLAN_TEXT_CHARS) {
      throw invalid(`approach.${key} must be non-blank text of at most ${MAX_PLAN_TEXT_CHARS} characters`);
    }
    return trimmed;
  };
  const { targetMilestoneId, expectedStages } = value;
  if (targetMilestoneId !== undefined && !isNonEmptyString(targetMilestoneId)) {
    throw invalid("approach.targetMilestoneId must be a milestone ID");
  }
  if (expectedStages !== undefined && !isPositiveInteger(expectedStages)) {
    throw invalid("approach.expectedStages must be a positive integer");
  }
  return {
    summary: text("summary"),
    ...(targetMilestoneId === undefined ? {} : { targetMilestoneId }),
    ...(expectedStages === undefined ? {} : { expectedStages }),
    ...(value.revisitWhen === undefined ? {} : { revisitWhen: text("revisitWhen") }),
  };
}

function declareApproach(
  input: WorkingContextApproachInput,
  sequence: number,
  now: number,
  milestones?: readonly WorkingContextMilestone[],
): WorkingContextApproach {
  const fields = parseApproachInput(input);
  if (fields.targetMilestoneId !== undefined && !milestones?.some(item =>
    item.id === fields.targetMilestoneId && item.status !== "dropped"
  )) {
    throw invalidRequest("approach.targetMilestoneId must identify a non-dropped milestone on this project");
  }
  return { ...fields, id: `app_${sequence}`, declaredAt: now };
}

function parseWorkingContextGoalKind(value: unknown, persistedId?: string): WorkingContextGoalKind {
  const kind = WORKING_CONTEXT_GOAL_KINDS.find(candidate => candidate === value);
  if (kind === undefined) {
    throw persistedId === undefined
      ? invalidRequest(`goalKind must be one of ${WORKING_CONTEXT_GOAL_KINDS.join(", ")}`)
      : corrupt(persistedId);
  }
  return kind;
}

function workspaceLinks(value: { parentMilestoneId?: unknown; agendaItemId?: unknown }, persistedId?: string) {
  const links: Pick<WorkingContext, "parentMilestoneId" | "agendaItemId"> = {};
  for (const key of ["parentMilestoneId", "agendaItemId"] as const) {
    const id = value[key];
    if (id === undefined) continue;
    if (typeof id !== "string" || !id.trim() || id.length > 80) {
      throw persistedId === undefined
        ? invalidRequest(`${key} must be a non-empty string of at most 80 characters`)
        : corrupt(persistedId);
    }
    links[key] = id;
  }
  return links;
}

function assertParentMilestone(parent: WorkingContext | undefined, parentMilestoneId: string) {
  if (parent?.horizon !== "project" || parent.lifecycle !== "open") return;
  const milestone = parent.milestones?.find(item => item.id === parentMilestoneId);
  if (milestone === undefined) {
    throw invalidRequest(`parentMilestoneId "${parentMilestoneId}" was not found on parent project ${parent.workspaceId}`);
  }
  if (milestone.status === "done" || milestone.status === "dropped") {
    throw invalidRequest(
      `parentMilestoneId "${parentMilestoneId}" is already ${milestone.status} on parent project ${parent.workspaceId}; ` +
      "link to an open/active milestone, omit parentMilestoneId, or reopen it on the parent project first"
    );
  }
}

function checkStageChecklist(workspace: WorkingContext, limits: WorkingContextLimits) {
  if (workspace.horizon !== "stage") return;
  const count = workspace.checklist?.filter(item => item.status !== "done" && item.status !== "dropped").length ?? 0;
  if (count > (limits.maxStageChecklistItems ?? 8)) {
    throw invalidRequest("Keep one stage bounded to 3–6 steps. Record later work in context__agenda or a future stage.");
  }
}

function parseWorkspace(
  value: unknown,
  expectedSessionId: SessionId,
  expectedWorkspaceId: string
): WorkingContext {
  if (!isRecord(value)) {
    throw corrupt(expectedWorkspaceId);
  }
  if (
    value.workspaceId !== expectedWorkspaceId ||
    value.sessionId !== expectedSessionId ||
    !isPositiveInteger(value.revision) ||
    (value.taskRef !== undefined && !isNonEmptyString(value.taskRef)) ||
    (value.horizon !== undefined &&
      (typeof value.horizon !== "string" || !HORIZONS.has(value.horizon))) ||
    (value.parentWorkspaceId !== undefined &&
      (!isNonEmptyString(value.parentWorkspaceId) ||
        !WORKSPACE_ID_PATTERN.test(value.parentWorkspaceId))) ||
    (value.lifecycle !== "open" &&
      value.lifecycle !== "suspended" &&
      value.lifecycle !== "closed") ||
    typeof value.summary !== "string" ||
    (value.summaryRevision !== undefined &&
      !isPositiveInteger(value.summaryRevision)) ||
    (value.summaryUpdatedAt !== undefined &&
      !isNonNegativeInteger(value.summaryUpdatedAt)) ||
    (value.goal !== undefined && !isNonEmptyString(value.goal)) ||
    (value.exitCriterion !== undefined &&
      !isNonEmptyString(value.exitCriterion)) ||
    (value.switchKind !== undefined &&
      (typeof value.switchKind !== "string" ||
        !SWITCH_KINDS.has(value.switchKind))) ||
    (value.switchReason !== undefined &&
      !isNonEmptyString(value.switchReason)) ||
    (value.resumeWorkspaceId !== undefined &&
      (!isNonEmptyString(value.resumeWorkspaceId) ||
        !WORKSPACE_ID_PATTERN.test(value.resumeWorkspaceId))) ||
    (value.currentMethod !== undefined &&
      !isNonEmptyString(value.currentMethod)) ||
    (value.currentMethodRevision !== undefined &&
      !isPositiveInteger(value.currentMethodRevision)) ||
    (value.unfinishedRevisions !== undefined &&
      !isNonNegativeInteger(value.unfinishedRevisions)) ||
    (value.lastProgressAt !== undefined &&
      !isNonNegativeInteger(value.lastProgressAt)) ||
    !isNonNegativeInteger(value.createdAt) ||
    !isNonNegativeInteger(value.updatedAt) ||
    (value.worldBindingKey !== undefined &&
      !isNonEmptyString(value.worldBindingKey))
  ) {
    throw corrupt(expectedWorkspaceId);
  }
  let lastDeferredStage: WorkingContext["lastDeferredStage"];
  if (value.lastDeferredStage !== undefined) {
    const draft = value.lastDeferredStage;
    if (value.horizon !== "project" || !isRecord(draft) || !isNonEmptyString(draft.label) ||
        !isNonNegativeInteger(draft.recordedAt) || !isRecord(draft.request) || draft.request.operation !== "create") {
      throw corrupt(expectedWorkspaceId);
    }
    lastDeferredStage = { label: draft.label, request: draft.request, recordedAt: draft.recordedAt };
  }
  const milestones = value.milestones === undefined ? undefined : parseMilestones(value.milestones, expectedWorkspaceId);
  let approach: WorkingContextApproach | undefined;
  if (value.approach !== undefined) {
    const stored = value.approach;
    if (
      value.horizon !== "project" || !isRecord(stored) ||
      typeof stored.id !== "string" || !/^app_[1-9]\d*$/.test(stored.id) ||
      !isNonNegativeInteger(stored.declaredAt) ||
      (stored.reaffirmedAt !== undefined && !isNonNegativeInteger(stored.reaffirmedAt))
    ) {
      throw corrupt(expectedWorkspaceId);
    }
    const fields = parseApproachInput(stored, expectedWorkspaceId);
    // A later drop preserves the milestone and the Agent's original target.
    if (fields.targetMilestoneId !== undefined && !milestones?.some(item => item.id === fields.targetMilestoneId)) {
      throw corrupt(expectedWorkspaceId);
    }
    approach = {
      ...fields, id: stored.id, declaredAt: stored.declaredAt,
      ...(stored.reaffirmedAt === undefined ? {} : { reaffirmedAt: stored.reaffirmedAt }),
    };
  }
  return {
    workspaceId: value.workspaceId,
    sessionId: value.sessionId,
    revision: value.revision,
    ...(value.taskRef === undefined ? {} : { taskRef: value.taskRef }),
    ...(value.horizon === undefined
      ? {}
      : { horizon: value.horizon as WorkingContextHorizon }),
    ...(value.goalKind === undefined ? {} : { goalKind: parseWorkingContextGoalKind(value.goalKind, expectedWorkspaceId) }),
    ...(value.parentWorkspaceId === undefined
      ? {}
      : { parentWorkspaceId: value.parentWorkspaceId }),
    ...workspaceLinks(value, expectedWorkspaceId),
    lifecycle: value.lifecycle,
    summary: value.summary,
    ...(value.summaryRevision === undefined
      ? {}
      : { summaryRevision: value.summaryRevision }),
    ...(value.summaryUpdatedAt === undefined
      ? {}
      : { summaryUpdatedAt: value.summaryUpdatedAt }),
    ...(value.goal === undefined ? {} : { goal: value.goal }),
    ...(value.exitCriterion === undefined
      ? {}
      : { exitCriterion: value.exitCriterion }),
    ...(value.switchKind === undefined
      ? {}
      : { switchKind: value.switchKind as WorkingContextSwitchKind }),
    ...(value.switchReason === undefined
      ? {}
      : { switchReason: value.switchReason }),
    ...(value.resumeWorkspaceId === undefined
      ? {}
      : { resumeWorkspaceId: value.resumeWorkspaceId }),
    ...(milestones === undefined ? {} : { milestones }),
    ...(approach === undefined ? {} : { approach }),
    ...(lastDeferredStage === undefined ? {} : { lastDeferredStage }),
    ...(value.checklist === undefined
      ? {}
      : { checklist: parseChecklist(value.checklist, expectedWorkspaceId) }),
    ...(value.currentMethod === undefined
      ? {}
      : { currentMethod: value.currentMethod }),
    ...(value.currentMethodRevision === undefined
      ? {}
      : { currentMethodRevision: value.currentMethodRevision }),
    ...(value.detour === undefined
      ? {}
      : { detour: parseDetour(value.detour, expectedWorkspaceId) }),
    ...(value.anchors === undefined
      ? {}
      : { anchors: parseAnchors(value.anchors, expectedWorkspaceId) }),
    ...(value.needs === undefined
      ? {}
      : { needs: parseNeeds(value.needs, expectedWorkspaceId) }),
    ...(value.unfinishedRevisions === undefined
      ? {}
      : { unfinishedRevisions: value.unfinishedRevisions }),
    ...(value.lastProgressAt === undefined
      ? {}
      : { lastProgressAt: value.lastProgressAt }),
    findings: parseFindings(value.findings, expectedWorkspaceId),
    constraints: parseConstraints(value.constraints, expectedWorkspaceId),
    uncertainties: parseStringArray(
      value.uncertainties,
      expectedWorkspaceId
    ),
    conflicts: parseStringArray(
      value.conflicts,
      expectedWorkspaceId
    ),
    pendingQueries: parseStringArray(
      value.pendingQueries,
      expectedWorkspaceId
    ),
    decisionRefs: parseStringArray(
      value.decisionRefs,
      expectedWorkspaceId
    ),
    evidenceRefs: parseStringArray(
      value.evidenceRefs,
      expectedWorkspaceId
    ),
    artifactRefs: parseStringArray(
      value.artifactRefs,
      expectedWorkspaceId
    ),
    ...(value.coverage === undefined
      ? {}
      : {
          coverage: parseWorkspaceCoverage(
            value.coverage,
            expectedWorkspaceId
          ),
        }),
    ...(value.releaseCandidates === undefined
      ? {}
      : {
          releaseCandidates: parseStringArray(
            value.releaseCandidates,
            expectedWorkspaceId
          ),
        }),
    ...(value.worldBindingKey === undefined
      ? {}
      : { worldBindingKey: value.worldBindingKey }),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function parseWorkspaceCoverage(
  value: unknown,
  workspaceId: string
): WorkingContextCoverage {
  if (!isRecord(value)) {
    throw corrupt(workspaceId);
  }
  return {
    reviewedRefs: parseEvidenceRefs(value.reviewedRefs, workspaceId),
    omittedRefs: parseStringArray(value.omittedRefs, workspaceId),
    unresolved: parseStringArray(value.unresolved, workspaceId),
    ...(value.partialRefs === undefined
      ? {}
      : {
          partialRefs: parseStringArray(
            value.partialRefs,
            workspaceId
          ),
        }),
    ...(value.unverifiedRefs === undefined
      ? {}
      : {
          unverifiedRefs: parseStringArray(
            value.unverifiedRefs,
            workspaceId
          ),
        }),
  };
}

function parseEvidenceRefs(
  value: unknown,
  workspaceId: string
): DistillationEvidenceRef[] {
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) => {
    if (!isRecord(candidate) || !isNonEmptyString(candidate.ref)) {
      throw corrupt(workspaceId);
    }
    if (
      candidate.contentHash !== undefined &&
      (typeof candidate.contentHash !== "string" ||
        !HASH_PATTERN.test(candidate.contentHash))
    ) {
      throw corrupt(workspaceId);
    }
    if (
      candidate.freshness !== undefined &&
      !isFreshness(candidate.freshness)
    ) {
      throw corrupt(workspaceId);
    }
    let ranges: Array<{ offset: number; endOffset: number }> | undefined;
    if (candidate.ranges !== undefined) {
      if (!Array.isArray(candidate.ranges)) {
        throw corrupt(workspaceId);
      }
      ranges = candidate.ranges.map((range) => {
        if (
          !isRecord(range) ||
          !isNonNegativeInteger(range.offset) ||
          !isNonNegativeInteger(range.endOffset) ||
          range.offset > range.endOffset
        ) {
          throw corrupt(workspaceId);
        }
        return {
          offset: range.offset,
          endOffset: range.endOffset,
        };
      });
    }
    return {
      ref: candidate.ref,
      ...(candidate.contentHash === undefined
        ? {}
        : { contentHash: candidate.contentHash }),
      ...(ranges === undefined ? {} : { ranges }),
      ...(candidate.freshness === undefined
        ? {}
        : { freshness: candidate.freshness }),
    };
  });
}

function parseDraftCoverage(
  value: unknown,
  workspaceId: string
): DistillationCoverage {
  if (!isRecord(value)) {
    throw corrupt(workspaceId);
  }
  return {
    reviewedRefs: parseEvidenceRefs(value.reviewedRefs, workspaceId),
    omittedRefs: parseStringArray(value.omittedRefs, workspaceId),
    unresolved: parseStringArray(value.unresolved, workspaceId),
    ...(value.partialRefs === undefined
      ? {}
      : {
          partialRefs: parseStringArray(
            value.partialRefs,
            workspaceId
          ),
        }),
    ...(value.unverifiedRefs === undefined
      ? {}
      : {
          unverifiedRefs: parseStringArray(
            value.unverifiedRefs,
            workspaceId
          ),
        }),
  };
}

function parseDraft(
  value: unknown,
  workspaceId: string
): DistillationDraft {
  if (
    !isRecord(value) ||
    value.workspaceId !== workspaceId ||
    !isPositiveInteger(value.expectedRevision) ||
    typeof value.summary !== "string"
  ) {
    throw corrupt(workspaceId);
  }
  if (!Array.isArray(value.findings) || !Array.isArray(value.constraints)) {
    throw corrupt(workspaceId);
  }
  const findings: DistillationFinding[] = value.findings.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isNonEmptyString(candidate.statement) ||
      (candidate.kind !== "extracted" && candidate.kind !== "inferred")
    ) {
      throw corrupt(workspaceId);
    }
    return {
      id: candidate.id,
      statement: candidate.statement,
      kind: candidate.kind,
      evidenceRefs: parseEvidenceRefs(candidate.evidenceRefs, workspaceId),
      ...(candidate.assumptions === undefined
        ? {}
        : {
            assumptions: parseStringArray(
              candidate.assumptions,
              workspaceId
            ),
          }),
      ...(candidate.applicability === undefined
        ? {}
        : {
            applicability: parseStringArray(
              candidate.applicability,
              workspaceId
            ),
          }),
    };
  });
  const constraints: DistillationConstraint[] = value.constraints.map(
    (candidate) => {
      if (
        !isRecord(candidate) ||
        !isNonEmptyString(candidate.text)
      ) {
        throw corrupt(workspaceId);
      }
      return {
        text: candidate.text,
        ...constraintConditions(candidate, workspaceId),
        evidenceRefs: parseEvidenceRefs(
          candidate.evidenceRefs,
          workspaceId
        ),
      };
    }
  );
  return {
    workspaceId,
    expectedRevision: value.expectedRevision,
    summary: value.summary,
    findings,
    constraints,
    uncertainties: parseStringArray(
      value.uncertainties,
      workspaceId
    ),
    coverage: parseDraftCoverage(value.coverage, workspaceId),
    ...(value.releaseCandidates === undefined
      ? {}
      : {
          releaseCandidates: parseStringArray(
            value.releaseCandidates,
            workspaceId
          ),
        }),
  };
}

function parseCandidate(
  value: unknown,
  expectedSessionId: SessionId,
  expectedWorkspaceId: string
): StoredDistillationCandidate {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.candidateId) ||
    value.sessionId !== expectedSessionId ||
    value.workspaceId !== expectedWorkspaceId ||
    !isPositiveInteger(value.expectedRevision) ||
    !isNonEmptyString(value.operationId) ||
    !isNonNegativeInteger(value.createdAt)
  ) {
    throw corrupt(expectedWorkspaceId);
  }
  const draft = parseDraft(value.draft, expectedWorkspaceId);
  if (draft.expectedRevision !== value.expectedRevision) {
    throw corrupt(expectedWorkspaceId);
  }
  return {
    candidateId: value.candidateId,
    sessionId: value.sessionId,
    workspaceId: value.workspaceId,
    expectedRevision: value.expectedRevision,
    operationId: value.operationId,
    draft,
    createdAt: value.createdAt,
  };
}

function parseCandidates(
  value: unknown,
  sessionId: SessionId,
  workspaceId: string
): StoredDistillationCandidate[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw corrupt(workspaceId);
  }
  return value.map((candidate) =>
    parseCandidate(candidate, sessionId, workspaceId)
  );
}

function parseStoredRecord(
  value: unknown,
  sessionId: SessionId,
  workspaceId: string
): StoredWorkingContextRecord {
  if (
    !isRecord(value) ||
    value.formatVersion !== FORMAT_VERSION
  ) {
    throw corrupt(workspaceId);
  }
  const workspace = parseWorkspace(
    value.workspace,
    sessionId,
    workspaceId
  );
  const activeSeq = workspace.approach === undefined ? 0 : Number(workspace.approach.id.slice("app_".length));
  const lastApproachSeq = value.lastApproachSeq === undefined ? activeSeq : value.lastApproachSeq;
  if (!isNonNegativeInteger(lastApproachSeq) || !Number.isSafeInteger(lastApproachSeq) ||
    lastApproachSeq < activeSeq || (lastApproachSeq > 0 && workspace.horizon !== "project")) {
    throw corrupt(workspaceId);
  }
  if (!Array.isArray(value.operations)) {
    throw corrupt(workspaceId);
  }
  const operations = value.operations.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.id) ||
      !isPositiveInteger(candidate.revision)
    ) {
      throw corrupt(workspaceId);
    }
    return { id: candidate.id, revision: candidate.revision };
  });
  return {
    formatVersion: 1,
    workspace,
    ...(lastApproachSeq === 0 ? {} : { lastApproachSeq }),
    operations,
    candidates: parseCandidates(
      value.candidates,
      sessionId,
      workspaceId
    ),
  };
}

function summaryOf(workspace: WorkingContext): WorkingContextSummary {
  const activeChecklist = (workspace.checklist ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const doneChecklist = activeChecklist.filter(
    (item) => item.status === "done"
  ).length;
  return {
    workspaceId: workspace.workspaceId,
    ...(workspace.taskRef === undefined
      ? {}
      : { taskRef: workspace.taskRef }),
    ...(workspace.horizon === undefined
      ? {}
      : { horizon: workspace.horizon }),
    ...(workspace.parentMilestoneId === undefined ? {} : { parentMilestoneId: workspace.parentMilestoneId }),
    ...(workspace.agendaItemId === undefined ? {} : { agendaItemId: workspace.agendaItemId }),
    ...(workspace.parentWorkspaceId === undefined
      ? {}
      : { parentWorkspaceId: workspace.parentWorkspaceId }),
    ...(workspace.goal === undefined ? {} : { goal: workspace.goal }),
    ...(workspace.goalKind === undefined ? {} : { goalKind: workspace.goalKind }),
    ...(workspace.exitCriterion === undefined
      ? {}
      : { exitCriterion: workspace.exitCriterion }),
    ...(workspace.switchKind === undefined ? {} : { switchKind: workspace.switchKind }),
    ...(workspace.switchReason === undefined ? {} : { switchReason: workspace.switchReason }),
    ...(workspace.resumeWorkspaceId === undefined
      ? {}
      : { resumeWorkspaceId: workspace.resumeWorkspaceId }),
    ...(activeChecklist.length === 0
      ? {}
      : { checklistDone: doneChecklist, checklistTotal: activeChecklist.length }),
    lifecycle: workspace.lifecycle,
    revision: workspace.revision,
    summary: workspace.summary,
    updatedAt: workspace.updatedAt,
  };
}

function uniqueStrings(
  existing: readonly string[],
  additions: readonly string[],
  label: string
): string[] {
  const next = [...existing];
  const seen = new Set(next);
  for (const item of additions) {
    if (!isNonEmptyString(item)) {
      throw invalidRequest(`${label} must contain non-empty strings`);
    }
    if (!seen.has(item)) {
      seen.add(item);
      next.push(item);
    }
  }
  return next;
}

function enforceStringBounds(
  value: string,
  label: string,
  maxChars: number
): void {
  if (value.length > maxChars) {
    throw workspaceError(
      "budget_exceeded",
      `${label} exceeds ${maxChars} characters`,
      { label, maxChars, actual: value.length }
    );
  }
}

function isDeterministicCandidateFailure(error: unknown): boolean {
  return (
    error instanceof WorkingContextError &&
    (error.code === "invalid_request" || error.code === "budget_exceeded")
  );
}

/**
 * Advances a merged workspace to the exact object publish persists and
 * validates it. Submission calls this on a preview so a candidate that cannot
 * survive the revision/JSON growth is rejected before it occupies capacity;
 * publish calls it on the real object inside the deterministic settlement.
 */
function advanceToPublishedRevision(
  workspace: WorkingContext,
  now: number,
  limits: WorkingContextLimits
): void {
  workspace.revision += 1;
  workspace.updatedAt = now;
  enforceWorkspaceBounds(workspace, limits);
}

/**
 * Applies one draft to a workspace copy. Submission uses the same function to
 * reject deterministic merge failures before a candidate is stored; publish
 * re-runs it because the workspace may have changed since submission.
 */
function mergeDraft(
  workspace: WorkingContext,
  draft: DistillationDraft,
  now: number,
  limits: WorkingContextLimits,
  nextConstraintId: () => string
): void {
  workspace.summary = draft.summary;
  if (draft.summary.length > 0) {
    workspace.summaryRevision = workspace.revision + 1;
    workspace.summaryUpdatedAt = now;
  } else {
    delete workspace.summaryRevision;
    delete workspace.summaryUpdatedAt;
  }
  const findingIds = new Set(
    workspace.findings.map((finding) => finding.id)
  );
  for (const finding of draft.findings) {
    if (findingIds.has(finding.id)) {
      throw invalidRequest(`duplicate finding id ${finding.id}`);
    }
    findingIds.add(finding.id);
    workspace.findings.push({
      id: finding.id,
      statement: finding.statement,
      kind: finding.kind,
      evidenceRefs: finding.evidenceRefs.map((ref) => ref.ref),
      evidence: structuredClone(finding.evidenceRefs),
      ...(finding.assumptions === undefined
        ? {}
        : { assumptions: [...finding.assumptions] }),
      ...(finding.applicability === undefined
        ? {}
        : { applicability: [...finding.applicability] }),
      createdAt: now,
    });
  }
  for (const { evidenceRefs, ...constraint } of draft.constraints) {
    workspace.constraints.push({
      ...constraint,
      id: nextConstraintId(),
      evidenceRefs: evidenceRefs.map((ref) => ref.ref),
      evidence: structuredClone(evidenceRefs),
      createdAt: now,
    });
  }
workspace.uncertainties = appendUniqueStrings(
  workspace.uncertainties,
  draft.uncertainties,
  "uncertainties"
);
workspace.pendingQueries = appendUniqueStrings(
  workspace.pendingQueries,
  draft.coverage.unresolved,
  "pendingQueries"
);
workspace.coverage = {
  reviewedRefs: appendEvidenceRefs(
    workspace.coverage?.reviewedRefs ?? [],
    draft.coverage.reviewedRefs
  ),
  omittedRefs: appendUniqueStrings(
    workspace.coverage?.omittedRefs ?? [],
    draft.coverage.omittedRefs,
    "coverage.omittedRefs"
  ),
  unresolved: appendUniqueStrings(
    workspace.coverage?.unresolved ?? [],
    draft.coverage.unresolved,
    "coverage.unresolved"
  ),
  partialRefs: appendUniqueStrings(
    workspace.coverage?.partialRefs ?? [],
    draft.coverage.partialRefs ?? [],
    "coverage.partialRefs"
  ),
  unverifiedRefs: appendUniqueStrings(
    workspace.coverage?.unverifiedRefs ?? [],
    draft.coverage.unverifiedRefs ?? [],
    "coverage.unverifiedRefs"
  ),
};
workspace.evidenceRefs = [
  ...new Set([
    ...workspace.evidenceRefs,
    ...draft.findings.flatMap((finding) =>
      finding.evidenceRefs.map((ref) => ref.ref)
    ),
    ...draft.constraints.flatMap((constraint) =>
      constraint.evidenceRefs.map((ref) => ref.ref)
    ),
    ...draft.coverage.reviewedRefs.map((ref) => ref.ref),
    ...draft.coverage.omittedRefs,
  ]),
];
workspace.artifactRefs = [
  ...new Set([
    ...workspace.artifactRefs,
    ...draft.findings.flatMap((finding) =>
      finding.evidenceRefs
        .map((ref) => ref.ref)
        .filter((ref) => ref.startsWith(CONTEXT_ARTIFACT_PREFIX))
    ),
    ...draft.constraints.flatMap((constraint) =>
      constraint.evidenceRefs
        .map((ref) => ref.ref)
        .filter((ref) => ref.startsWith(CONTEXT_ARTIFACT_PREFIX))
    ),
    ...draft.coverage.reviewedRefs
      .map((ref) => ref.ref)
      .filter((ref) => ref.startsWith(CONTEXT_ARTIFACT_PREFIX)),
    ...(draft.releaseCandidates ?? []),
  ]),
];
workspace.releaseCandidates = appendUniqueStrings(
  workspace.releaseCandidates ?? [],
  draft.releaseCandidates ?? [],
  "releaseCandidates"
);
enforceWorkspaceBounds(workspace, limits);
}

function enforceWorkspaceBounds(
  workspace: WorkingContext,
  limits: WorkingContextLimits
): void {
  enforceStringBounds(workspace.summary, "summary", limits.maxSummaryChars);
  if (workspace.taskRef !== undefined) {
    enforceStringBounds(
      workspace.taskRef,
      "taskRef",
      limits.maxTaskRefChars
    );
  }
  if (workspace.goal !== undefined) {
    enforceStringBounds(workspace.goal, "goal", MAX_PLAN_TEXT_CHARS);
  }
  if (workspace.exitCriterion !== undefined) {
    enforceStringBounds(
      workspace.exitCriterion,
      "exitCriterion",
      MAX_PLAN_TEXT_CHARS
    );
  }
  if (workspace.switchReason !== undefined) {
    enforceStringBounds(
      workspace.switchReason,
      "switchReason",
      MAX_PLAN_TEXT_CHARS
    );
  }
  if (workspace.currentMethod !== undefined) {
    enforceStringBounds(
      workspace.currentMethod,
      "currentMethod",
      MAX_PLAN_TEXT_CHARS
    );
  }
  if (workspace.detour !== undefined) {
    enforceStringBounds(
      workspace.detour.reason,
      "detour.reason",
      MAX_PLAN_TEXT_CHARS
    );
    if (workspace.detour.note !== undefined) {
      enforceStringBounds(
        workspace.detour.note,
        "detour.note",
        MAX_PLAN_TEXT_CHARS
      );
    }
  }
  const milestones = workspace.milestones ?? [];
  const checklist = workspace.checklist ?? [];
  const anchors = workspace.anchors ?? [];
  const needs = workspace.needs ?? [];
  const counts: Array<[string, number, number]> = [
    ["milestones", milestones.length, MAX_MILESTONES],
    ["checklist", checklist.length, MAX_CHECKLIST_ITEMS],
    ["anchors", anchors.length, MAX_ANCHORS],
    ["needs", needs.length, MAX_NEEDS],
    ["findings", workspace.findings.length, limits.maxFindings],
    ["constraints", workspace.constraints.length, limits.maxConstraints],
    ["uncertainties", workspace.uncertainties.length, limits.maxUncertainties],
    ["conflicts", workspace.conflicts.length, limits.maxConflicts],
    [
      "pendingQueries",
      workspace.pendingQueries.length,
      limits.maxPendingQueries,
    ],
    ["decisionRefs", workspace.decisionRefs.length, limits.maxDecisionRefs],
    ["evidenceRefs", workspace.evidenceRefs.length, limits.maxEvidenceRefs],
    ["artifactRefs", workspace.artifactRefs.length, limits.maxArtifactRefs],
  ];
  for (const [field, actual, limit] of counts) {
    if (actual > limit) {
      const hint =
        field === "anchors"
          ? ` (pass removeAnchorIds in a ${CONTEXT_STATE_TOOL_NAMES.workspace} update to retire superseded anchors)`
          : field === "milestones"
            ? " (mark_done or drop finished milestones first; closed milestones are pruned automatically when adding new ones)"
            : "";
      throw workspaceError(
        "budget_exceeded",
        `${field} exceeds ${limit} entries${hint}`,
        { field, limit, actual }
      );
    }
  }
  for (const item of milestones) {
    enforceStringBounds(item.title, "milestones.title", MAX_PLAN_TEXT_CHARS);
    if (item.successCriterion !== undefined) {
      enforceStringBounds(
        item.successCriterion,
        "milestones.successCriterion",
        MAX_PLAN_TEXT_CHARS
      );
    }
    if (item.evidence !== undefined) {
      enforceStringBounds(
        item.evidence,
        "milestones.evidence",
        MAX_PLAN_TEXT_CHARS
      );
    }
    if (item.note !== undefined) {
      enforceStringBounds(item.note, "milestones.note", MAX_PLAN_TEXT_CHARS);
    }
  }
  for (const item of checklist) {
    enforceStringBounds(item.text, "checklist.text", MAX_PLAN_TEXT_CHARS);
    if (item.evidence !== undefined) {
      enforceStringBounds(
        item.evidence,
        "checklist.evidence",
        MAX_PLAN_TEXT_CHARS
      );
    }
    if (item.note !== undefined) {
      enforceStringBounds(item.note, "checklist.note", MAX_PLAN_TEXT_CHARS);
    }
  }
  for (const anchor of anchors) {
    enforceStringBounds(anchor.label, "anchor.label", MAX_ANCHOR_LABEL_CHARS);
    enforceStringBounds(
      anchor.location,
      "anchor.location",
      MAX_ANCHOR_LOCATION_CHARS
    );
    if (anchor.note !== undefined) {
      enforceStringBounds(anchor.note, "anchor.note", MAX_PLAN_TEXT_CHARS);
    }
  }
  for (const need of needs) {
    enforceStringBounds(
      need.resource,
      "need.resource",
      MAX_RESOURCE_NAME_CHARS
    );
    if (need.note !== undefined) {
      enforceStringBounds(need.note, "need.note", MAX_PLAN_TEXT_CHARS);
    }
  }
  for (const finding of workspace.findings) {
    enforceStringBounds(
      finding.statement,
      "finding.statement",
      limits.maxStatementChars
    );
    for (const reference of finding.evidenceRefs) {
      enforceStringBounds(reference, "finding.evidenceRef", limits.maxRefChars);
    }
    for (const assumption of finding.assumptions ?? []) {
      enforceStringBounds(assumption, "finding.assumption", limits.maxStatementChars);
    }
    for (const item of finding.applicability ?? []) {
      enforceStringBounds(item, "finding.applicability", limits.maxStatementChars);
    }
  }
  for (const constraint of workspace.constraints) {
    enforceStringBounds(
      constraint.text,
      "constraint.text",
      limits.maxConstraintChars
    );
    for (const reference of constraint.evidenceRefs) {
      enforceStringBounds(
        reference,
        "constraint.evidenceRef",
        limits.maxRefChars
      );
    }
  }
  for (const field of [
    workspace.uncertainties,
    workspace.conflicts,
    workspace.pendingQueries,
  ]) {
    for (const item of field) {
      enforceStringBounds(item, "workspace text", limits.maxStatementChars);
    }
  }
  for (const field of [
    workspace.decisionRefs,
    workspace.evidenceRefs,
    workspace.artifactRefs,
  ]) {
    for (const reference of field) {
      enforceStringBounds(reference, "workspace reference", limits.maxRefChars);
    }
  }
  if (workspace.coverage !== undefined) {
    const coverageCounts: Array<[string, number, number]> = [
      [
        "coverage.reviewedRefs",
        workspace.coverage.reviewedRefs.length,
        limits.maxEvidenceRefs,
      ],
      [
        "coverage.omittedRefs",
        workspace.coverage.omittedRefs.length,
        limits.maxEvidenceRefs,
      ],
      [
        "coverage.unresolved",
        workspace.coverage.unresolved.length,
        limits.maxPendingQueries,
      ],
    ];
    for (const [field, actual, limit] of coverageCounts) {
      if (actual > limit) {
        throw workspaceError(
          "budget_exceeded",
          `${field} exceeds ${limit} entries`,
          { field, limit, actual }
        );
      }
    }
    for (const reference of workspace.coverage.reviewedRefs) {
      enforceStringBounds(
        reference.ref,
        "coverage.reviewedRef",
        limits.maxRefChars
      );
    }
    for (const reference of workspace.coverage.omittedRefs) {
      enforceStringBounds(
        reference,
        "coverage.omittedRef",
        limits.maxRefChars
      );
    }
    for (const item of workspace.coverage.unresolved) {
      enforceStringBounds(
        item,
        "coverage.unresolved",
        limits.maxStatementChars
      );
    }
    for (const field of ["partialRefs", "unverifiedRefs"] as const) {
      const values = workspace.coverage[field];
      if (values === undefined) {
        continue;
      }
      if (values.length > limits.maxEvidenceRefs) {
        throw workspaceError(
          "budget_exceeded",
          `coverage.${field} exceeds ${limits.maxEvidenceRefs} entries`,
          {
            field: `coverage.${field}`,
            limit: limits.maxEvidenceRefs,
            actual: values.length,
          }
        );
      }
      for (const reference of values) {
        enforceStringBounds(
          reference,
          `coverage.${field}`,
          limits.maxRefChars
        );
      }
    }
  }
  if (workspace.releaseCandidates !== undefined) {
    if (workspace.releaseCandidates.length > limits.maxArtifactRefs) {
      throw workspaceError(
        "budget_exceeded",
        `releaseCandidates exceeds ${limits.maxArtifactRefs} entries`,
        {
          field: "releaseCandidates",
          limit: limits.maxArtifactRefs,
          actual: workspace.releaseCandidates.length,
        }
      );
    }
    for (const reference of workspace.releaseCandidates) {
      enforceStringBounds(reference, "releaseCandidate", limits.maxRefChars);
    }
  }
  const totalChars = JSON.stringify(workspace).length;
  if (totalChars > limits.maxTotalChars) {
    throw workspaceError(
      "budget_exceeded",
      `workspace exceeds ${limits.maxTotalChars} characters`,
      { maxTotalChars: limits.maxTotalChars, actual: totalChars }
    );
  }
}

function normalizeFinding(
  input: WorkingContextFindingInput,
  id: string,
  now: number
): WorkingContextFinding {
  if (
    !isRecord(input) ||
    !isNonEmptyString(input.statement) ||
    (input.kind !== "extracted" && input.kind !== "inferred")
  ) {
    throw invalidRequest("finding input is invalid");
  }
  const evidenceRefs = input.evidenceRefs ?? [];
  const assumptions = input.assumptions;
  const applicability = input.applicability;
  for (const [label, value] of [
    ["finding.evidenceRefs", evidenceRefs],
    ["finding.assumptions", assumptions],
    ["finding.applicability", applicability],
  ] as const) {
    if (value !== undefined && !isStringArray(value)) {
      throw invalidRequest(`${label} must be a string array`);
    }
  }
  return {
    id,
    statement: input.statement,
    kind: input.kind,
    evidenceRefs: [...evidenceRefs],
    evidence: evidenceRefs.map((ref) => ({ ref })),
    ...(assumptions === undefined ? {} : { assumptions: [...assumptions] }),
    ...(applicability === undefined
      ? {}
      : { applicability: [...applicability] }),
    createdAt: now,
  };
}

function normalizeAnchorInput(
  input: WorkingContextAnchorInput,
  id: string,
  now: number
): WorkingContextAnchor {
  if (
    !isRecord(input) ||
    !isNonEmptyString(input.label) ||
    !isNonEmptyString(input.location) ||
    (input.space !== undefined &&
      (typeof input.space !== "string" || input.space.trim().length === 0)) ||
    (input.note !== undefined && !isNonEmptyString(input.note))
  ) {
    throw invalidRequest(
      "anchor input requires non-empty label and location; space, when given, must be non-blank"
    );
  }
  return {
    id,
    label: input.label,
    location: input.location,
    ...(input.space === undefined ? {} : { space: input.space }),
    ...(input.note === undefined ? {} : { note: input.note }),
    createdAt: now,
  };
}

function normalizeNeedsInput(
  inputs: readonly WorkingContextNeedInput[]
): WorkingContextNeed[] {
  if (!Array.isArray(inputs)) {
    throw invalidRequest("needs must be an array");
  }
  return inputs.map((entry, index) => {
    if (
      !isRecord(entry) ||
      !isNonEmptyString(entry.resource) ||
      typeof entry.quantity !== "number" ||
      !Number.isFinite(entry.quantity) ||
      entry.quantity <= 0 ||
      (entry.note !== undefined && !isNonEmptyString(entry.note))
    ) {
      throw invalidRequest(
        `needs[${index}] requires non-empty resource and positive finite quantity`
      );
    }
    return {
      resource: entry.resource,
      quantity: entry.quantity,
      ...(entry.note === undefined ? {} : { note: entry.note }),
    };
  });
}

function normalizeConstraint(
  input: WorkingContextConstraintInput,
  id: string,
  horizon: WorkingContextHorizon | undefined,
  createdAt: number
): WorkingContextConstraint {
  if (!isRecord(input) || !isNonEmptyString(input.text)) {
    throw invalidRequest("constraint input is invalid");
  }
  const conditions = constraintConditions(input);
  if (
    (horizon === "stage" || horizon === "project") &&
    (conditions.appliesWhen === undefined || conditions.revisitWhen === undefined)
  ) {
    throw invalidRequest(
      `${horizon} constraints require both appliesWhen (specific hazard, site, or condition) and revisitWhen (observable change warranting reconsideration)`
    );
  }
  if (
    input.evidenceRefs !== undefined &&
    !isStringArray(input.evidenceRefs)
  ) {
    throw invalidRequest("constraint.evidenceRefs must be a string array");
  }
  return {
    id,
    text: input.text,
    ...conditions,
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    evidence: (input.evidenceRefs ?? []).map((ref) => ({ ref })),
    createdAt,
  };
}

function appendEvidenceRefs(
  existing: readonly DistillationEvidenceRef[],
  additions: readonly DistillationEvidenceRef[]
): DistillationEvidenceRef[] {
  const next = [...existing];
  const seen = new Set(existing.map((ref) => JSON.stringify(ref)));
  for (const reference of additions) {
    const key = JSON.stringify(reference);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(structuredClone(reference));
    }
  }
  return next;
}

function appendUniqueStrings(
  existing: readonly string[],
  additions: readonly string[] | undefined,
  label: string
): string[] {
  return additions === undefined
    ? [...existing]
    : uniqueStrings(existing, additions, label);
}

function validateDraftEvidenceRefs(
  value: unknown,
  label: string,
  limits: WorkingContextLimits,
  requireNonEmpty: boolean
): asserts value is DistillationEvidenceRef[] {
  if (!Array.isArray(value)) {
    throw invalidRequest(`${label} must be an array`);
  }
  if (requireNonEmpty && value.length === 0) {
    throw invalidRequest(`${label} must contain at least one reference`);
  }
  if (value.length > limits.maxEvidenceRefs) {
    throw workspaceError(
      "budget_exceeded",
      `${label} exceeds ${limits.maxEvidenceRefs} entries`,
      { field: label, limit: limits.maxEvidenceRefs, actual: value.length }
    );
  }
  for (const candidate of value) {
    if (!isRecord(candidate) || !isNonEmptyString(candidate.ref)) {
      throw invalidRequest(`${label} contains an invalid reference`);
    }
    enforceStringBounds(candidate.ref, `${label}.ref`, limits.maxRefChars);
    if (
      candidate.contentHash !== undefined &&
      (typeof candidate.contentHash !== "string" ||
        !HASH_PATTERN.test(candidate.contentHash))
    ) {
      throw invalidRequest(`${label}.contentHash is invalid`);
    }
    if (
      candidate.freshness !== undefined &&
      !isFreshness(candidate.freshness)
    ) {
      throw invalidRequest(`${label}.freshness is invalid`);
    }
    if (candidate.ranges !== undefined) {
      if (!Array.isArray(candidate.ranges)) {
        throw invalidRequest(`${label}.ranges must be an array`);
      }
      for (const range of candidate.ranges) {
        if (
          !isRecord(range) ||
          !isNonNegativeInteger(range.offset) ||
          !isNonNegativeInteger(range.endOffset) ||
          range.offset > range.endOffset
        ) {
          throw invalidRequest(`${label}.ranges contains an invalid range`);
        }
      }
    }
  }
}

function normalizeDraft(
  draft: DistillationDraft,
  workspaceId: string,
  limits: WorkingContextLimits
): DistillationDraft {
  if (
    !isRecord(draft) ||
    draft.workspaceId !== workspaceId ||
    !isPositiveInteger(draft.expectedRevision) ||
    typeof draft.summary !== "string"
  ) {
    throw invalidRequest("distillation draft is invalid");
  }
  enforceStringBounds(
    draft.summary,
    "draft.summary",
    limits.maxSummaryChars
  );
  if (
    !Array.isArray(draft.findings) ||
    draft.findings.length > limits.maxFindings
  ) {
    throw workspaceError(
      "budget_exceeded",
      `draft.findings exceeds ${limits.maxFindings} entries`,
      {
        field: "draft.findings",
        limit: limits.maxFindings,
        actual: Array.isArray(draft.findings)
          ? draft.findings.length
          : 0,
      }
    );
  }
  const findingIds = new Set<string>();
  for (const finding of draft.findings) {
    if (
      !isRecord(finding) ||
      !isNonEmptyString(finding.id) ||
      !isNonEmptyString(finding.statement) ||
      (finding.kind !== "extracted" && finding.kind !== "inferred")
    ) {
      throw invalidRequest("distillation finding is invalid");
    }
    if (findingIds.has(finding.id)) {
      throw invalidRequest(`duplicate finding id ${finding.id}`);
    }
    findingIds.add(finding.id);
    enforceStringBounds(
      finding.statement,
      "draft.finding.statement",
      limits.maxStatementChars
    );
    validateDraftEvidenceRefs(
      finding.evidenceRefs,
      "draft.finding.evidenceRefs",
      limits,
      true
    );
    for (const field of ["assumptions", "applicability"] as const) {
      const values = finding[field];
      if (values === undefined) {
        continue;
      }
      if (!Array.isArray(values) || values.length > limits.maxFindings) {
        throw invalidRequest(`draft.finding.${field} is invalid`);
      }
      for (const item of values) {
        if (!isNonEmptyString(item)) {
          throw invalidRequest(
            `draft.finding.${field} must contain non-empty strings`
          );
        }
        enforceStringBounds(
          item,
          `draft.finding.${field}`,
          limits.maxStatementChars
        );
      }
    }
  }
  if (
    !Array.isArray(draft.constraints) ||
    draft.constraints.length > limits.maxConstraints
  ) {
    throw workspaceError(
      "budget_exceeded",
      `draft.constraints exceeds ${limits.maxConstraints} entries`,
      {
        field: "draft.constraints",
        limit: limits.maxConstraints,
        actual: Array.isArray(draft.constraints)
          ? draft.constraints.length
          : 0,
      }
    );
  }
  const constraints = Array.from(draft.constraints, constraint => {
    if (!isRecord(constraint) || !isNonEmptyString(constraint.text)) {
      throw invalidRequest("distillation constraint is invalid");
    }
    enforceStringBounds(
      constraint.text,
      "draft.constraint.text",
      limits.maxConstraintChars
    );
    validateDraftEvidenceRefs(
      constraint.evidenceRefs,
      "draft.constraint.evidenceRefs",
      limits,
      true
    );
    return { text: constraint.text, ...constraintConditions(constraint), evidenceRefs: constraint.evidenceRefs };
  });
  if (
    !Array.isArray(draft.uncertainties) ||
    draft.uncertainties.length > limits.maxUncertainties
  ) {
    throw workspaceError(
      "budget_exceeded",
      `draft.uncertainties exceeds ${limits.maxUncertainties} entries`,
      {
        field: "draft.uncertainties",
        limit: limits.maxUncertainties,
        actual: Array.isArray(draft.uncertainties)
          ? draft.uncertainties.length
          : 0,
      }
    );
  }
  for (const item of draft.uncertainties) {
    if (!isNonEmptyString(item)) {
      throw invalidRequest("draft.uncertainties must be non-empty strings");
    }
    enforceStringBounds(
      item,
      "draft.uncertainties",
      limits.maxStatementChars
    );
  }
  if (!isRecord(draft.coverage)) {
    throw invalidRequest("draft.coverage is invalid");
  }
  validateDraftEvidenceRefs(
    draft.coverage.reviewedRefs,
    "draft.coverage.reviewedRefs",
    limits,
    false
  );
  if (
    !Array.isArray(draft.coverage.omittedRefs) ||
    draft.coverage.omittedRefs.length > limits.maxEvidenceRefs
  ) {
    throw invalidRequest("draft.coverage.omittedRefs is invalid");
  }
  for (const reference of draft.coverage.omittedRefs) {
    if (!isNonEmptyString(reference)) {
      throw invalidRequest(
        "draft.coverage.omittedRefs must contain non-empty strings"
      );
    }
    enforceStringBounds(
      reference,
      "draft.coverage.omittedRefs",
      limits.maxRefChars
    );
  }
  if (
    !Array.isArray(draft.coverage.unresolved) ||
    draft.coverage.unresolved.length > limits.maxPendingQueries
  ) {
    throw invalidRequest("draft.coverage.unresolved is invalid");
  }
  for (const item of draft.coverage.unresolved) {
    if (!isNonEmptyString(item)) {
      throw invalidRequest(
        "draft.coverage.unresolved must contain non-empty strings"
      );
    }
    enforceStringBounds(
      item,
      "draft.coverage.unresolved",
      limits.maxStatementChars
    );
  }
  for (const field of ["partialRefs", "unverifiedRefs"] as const) {
    const values = draft.coverage[field];
    if (values === undefined) {
      continue;
    }
    if (!Array.isArray(values) || values.length > limits.maxEvidenceRefs) {
      throw invalidRequest(`draft.coverage.${field} is invalid`);
    }
    for (const item of values) {
      if (!isNonEmptyString(item)) {
        throw invalidRequest(
          `draft.coverage.${field} must contain non-empty strings`
        );
      }
      enforceStringBounds(
        item,
        `draft.coverage.${field}`,
        limits.maxRefChars
      );
    }
  }
  if (draft.releaseCandidates !== undefined) {
    if (
      !Array.isArray(draft.releaseCandidates) ||
      draft.releaseCandidates.length > limits.maxArtifactRefs
    ) {
      throw invalidRequest("draft.releaseCandidates is invalid");
    }
    for (const reference of draft.releaseCandidates) {
      if (
        !isNonEmptyString(reference) ||
        !reference.startsWith(CONTEXT_ARTIFACT_PREFIX)
      ) {
        throw invalidRequest(
          "draft.releaseCandidates must contain context artifact refs"
        );
      }
      enforceStringBounds(
        reference,
        "draft.releaseCandidates",
        limits.maxRefChars
      );
    }
  }
  const normalized: DistillationDraft = { ...draft, constraints };
  if (JSON.stringify(normalized).length > limits.maxTotalChars) {
    throw workspaceError(
      "budget_exceeded",
      `distillation draft exceeds ${limits.maxTotalChars} characters`,
      { maxTotalChars: limits.maxTotalChars }
    );
  }
  return normalized;
}

/**
 * Deep workspace module: lifecycle, CAS revisions, operation idempotency,
 * bounded entries/references, selection, and persistence live behind seven
 * methods. Storage adapters only load and save validated records.
 */
export function createWorkingContextStore(
  deps: WorkingContextStoreDeps
): WorkingContextStore {
  if (
    !isRecord(deps) ||
    !isRecord(deps.persistence) ||
    typeof deps.persistence.load !== "function" ||
    typeof deps.persistence.save !== "function" ||
    typeof deps.persistence.listWorkspaceIds !== "function" ||
    typeof deps.persistence.loadActive !== "function" ||
    typeof deps.persistence.saveActive !== "function"
  ) {
    throw invalidRequest("workspace persistence is invalid");
  }
  if (deps.clock !== undefined && typeof deps.clock !== "function") {
    throw invalidRequest("clock must be a function");
  }
  if (
    deps.generateId !== undefined &&
    typeof deps.generateId !== "function"
  ) {
    throw invalidRequest("generateId must be a function");
  }
  if (
    deps.worldBindingKey !== undefined &&
    !isNonEmptyString(deps.worldBindingKey)
  ) {
    throw invalidRequest("worldBindingKey must be a non-empty string");
  }
  const limits = validateWorkingContextLimits({
    ...DEFAULT_WORKING_CONTEXT_LIMITS,
    ...deps.limits,
  });
  const clock = deps.clock ?? (() => Date.now());
  const generateId =
    deps.generateId ?? ((prefix) => `${prefix}_${randomUUID()}`);
  const persistence = deps.persistence;
  const worldBindingKey = deps.worldBindingKey;

  const loadRecord = async (
    sessionId: SessionId,
    workspaceId: string
  ): Promise<StoredWorkingContextRecord | null> => {
    const raw = await persistence.load(sessionId, workspaceId);
    return raw === null
      ? null
      : parseStoredRecord(raw, sessionId, workspaceId);
  };

  const clearActiveIf = async (
    sessionId: SessionId,
    workspaceId: string
  ): Promise<void> => {
    if ((await persistence.loadActive(sessionId)) === workspaceId) {
      await persistence.saveActive(sessionId, null);
    }
  };

  const loadParentWorkspace = async (
    sessionId: SessionId,
    parentWorkspaceId: string,
    selfWorkspaceId?: string
  ) => {
    assertWorkspaceId(parentWorkspaceId);
    if (selfWorkspaceId !== undefined && parentWorkspaceId === selfWorkspaceId) {
      throw invalidRequest("parentWorkspaceId cannot reference itself");
    }
    const parent = await loadRecord(sessionId, parentWorkspaceId);
    if (parent === null) {
      throw workspaceError(
        "workspace_not_found",
        `parent workspace ${parentWorkspaceId} does not exist`
      );
    }
    if (parent.workspace.lifecycle === "closed") {
      throw workspaceError(
        "workspace_closed",
        `parent workspace ${parentWorkspaceId} is closed`
      );
    }
    return parent.workspace;
  };

  function hasActionableStageItems(workspace: WorkingContext): boolean {
    if (workspace.horizon === "project") {
      return false;
    }
    return (workspace.checklist ?? []).some(
      (item) => item.status === "pending" || item.status === "active"
    );
  }

  async function listSuspendedStages(
    sessionId: SessionId,
    excludeWorkspaceId?: string
  ): Promise<WorkingContext[]> {
    const ids = await persistence.listWorkspaceIds(sessionId);
    const suspended: WorkingContext[] = [];
    for (const id of ids) {
      if (id === excludeWorkspaceId) continue;
      assertWorkspaceId(id);
      const record = await loadRecord(sessionId, id);
      if (
        record !== null &&
        record.workspace.lifecycle === "suspended" &&
        record.workspace.horizon !== "project"
      ) {
        suspended.push(record.workspace);
      }
    }
    return suspended;
  }

  async function assertSuspendedStageCapacity(
    sessionId: SessionId,
    excludeWorkspaceId?: string
  ): Promise<void> {
    const maxSuspended =
      limits.maxSuspendedStages ??
      DEFAULT_WORKING_CONTEXT_LIMITS.maxSuspendedStages!;
    const suspended = await listSuspendedStages(sessionId, excludeWorkspaceId);
    if (suspended.length >= maxSuspended) {
      const summaryList = suspended
        .map((s) => `${s.workspaceId} ("${s.goal ?? s.summary}")`)
        .join(", ");
      throw workspaceError(
        "suspended_stage_limit_reached",
        `suspended stage limit (${maxSuspended}) reached: ${summaryList}; resume or close an existing suspended stage first`,
        {
          limit: maxSuspended,
          actual: suspended.length,
          suspendedWorkspaceIds: suspended.map((s) => s.workspaceId),
        }
      );
    }
  }

  const create = async (
    input: CreateWorkingContextInput
  ): Promise<WorkingContext> => {
    if (!isRecord(input)) {
      throw invalidRequest("create input is invalid");
    }
    const goalKind = input.goalKind === undefined ? undefined : parseWorkingContextGoalKind(input.goalKind);
    assertSessionId(input.sessionId);
    if (
      input.taskRef !== undefined &&
      (!isNonEmptyString(input.taskRef) ||
        input.taskRef.length > limits.maxTaskRefChars)
    ) {
      throw invalidRequest("taskRef is invalid");
    }
    if (input.summary !== undefined && typeof input.summary !== "string") {
      throw invalidRequest("summary is invalid");
    }
    if (
      input.horizon !== undefined &&
      (typeof input.horizon !== "string" || !HORIZONS.has(input.horizon))
    ) {
      throw invalidRequest("horizon must be project or stage");
    }
    if (input.approach !== undefined && input.horizon !== "project") throw invalidRequest(PROJECT_APPROACH_ONLY);
    if (input.horizon === "project" && (input.checklist !== undefined || input.needs !== undefined ||
      input.currentMethod !== undefined || input.exitCriterion !== undefined)) {
      throw invalidRequest(PROJECT_WRITE_GUIDANCE);
    }
    const links = workspaceLinks(input);
    const parent = input.parentWorkspaceId === undefined
      ? undefined
      : await loadParentWorkspace(input.sessionId, input.parentWorkspaceId);
    if (input.horizon === "stage" && links.parentMilestoneId !== undefined) {
      assertParentMilestone(parent, links.parentMilestoneId);
    }
    if (input.select !== undefined && typeof input.select !== "boolean") {
      throw invalidRequest("select must be a boolean");
    }
    if (input.activateFirst !== undefined && typeof input.activateFirst !== "boolean") {
      throw invalidRequest("activateFirst must be a boolean");
    }
    const summaries = await persistence.listWorkspaceIds(input.sessionId);
    let activeCount = 0;
    for (const id of summaries) {
      assertWorkspaceId(id);
      const record = await loadRecord(input.sessionId, id);
      if (record !== null && record.workspace.lifecycle !== "closed") {
        activeCount += 1;
      }
    }
    if (activeCount >= limits.maxWorkspacesPerSession) {
      throw workspaceError(
        "budget_exceeded",
        `workspace count exceeds ${limits.maxWorkspacesPerSession}`,
        {
          limit: limits.maxWorkspacesPerSession,
          actual: activeCount,
        }
      );
    }
    let workspaceId: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const candidate = generateId("ws");
      assertWorkspaceId(candidate);
      if ((await persistence.load(input.sessionId, candidate)) === null) {
        workspaceId = candidate;
        break;
      }
    }
    if (workspaceId === undefined) {
      throw workspaceError(
        "storage_unavailable",
        "could not allocate a workspace id"
      );
    }
    const now = clock();
    const initialMilestones: WorkingContextMilestone[] | undefined =
      input.milestones === undefined
        ? undefined
        : (() => {
            if (!Array.isArray(input.milestones)) {
              throw invalidRequest("milestones must be an array");
            }
            return input.milestones.map((entry, index) => {
              if (typeof entry === "string") {
                if (!isNonEmptyString(entry)) {
                  throw invalidRequest(
                    `milestones[${index}] must be a non-empty string`
                  );
                }
                return {
                  id: `ms_${index + 1}`,
                  title: entry,
                  status: "pending" as const,
                  updatedAt: now,
                };
              }
              if (
                !isRecord(entry) ||
                !isNonEmptyString(entry.title) ||
                (entry.successCriterion !== undefined &&
                  !isNonEmptyString(entry.successCriterion)) ||
                (entry.note !== undefined && !isNonEmptyString(entry.note))
              ) {
                throw invalidRequest(`milestones[${index}] is invalid`);
              }
              const ms: WorkingContextMilestoneInput = entry;
              return {
                id: `ms_${index + 1}`,
                title: ms.title,
                status: "pending" as const,
                ...(ms.successCriterion === undefined
                  ? {}
                  : { successCriterion: ms.successCriterion }),
                ...(ms.note === undefined ? {} : { note: ms.note }),
                updatedAt: now,
              };
            });
          })();
    const initialChecklist: WorkingContextChecklistItem[] | undefined =
      input.checklist === undefined
        ? undefined
        : (() => {
            if (!Array.isArray(input.checklist)) {
              throw invalidRequest("checklist must be an array of non-empty strings");
            }
            return input.checklist.map((text, index): WorkingContextChecklistItem => {
              if (!isNonEmptyString(text)) {
                throw invalidRequest(`checklist[${index}] must be a non-empty string`);
              }
              return {
                id: `chk_${index + 1}`,
                text,
                status: index === 0 && (input.activateFirst ?? (input.horizon === "stage")) ? "active" : "pending",
                updatedAt: now,
              };
            });
          })();
    const initialAnchors: WorkingContextAnchor[] | undefined =
      input.anchors === undefined
        ? undefined
        : (() => {
            if (!Array.isArray(input.anchors)) {
              throw invalidRequest("anchors must be an array");
            }
            return input.anchors.map((anchor, index) =>
              normalizeAnchorInput(anchor, `anc_${index + 1}`, now)
            );
          })();
    const initialNeeds: WorkingContextNeed[] | undefined =
      input.needs === undefined ? undefined : normalizeNeedsInput(input.needs);
    if (input.goal !== undefined && !isNonEmptyString(input.goal)) {
      throw invalidRequest("goal must be a non-empty string");
    }
    if (
      input.exitCriterion !== undefined &&
      !isNonEmptyString(input.exitCriterion)
    ) {
      throw invalidRequest("exitCriterion must be a non-empty string");
    }
    if (
      input.switchKind !== undefined &&
      (typeof input.switchKind !== "string" ||
        !SWITCH_KINDS.has(input.switchKind))
    ) {
      throw invalidRequest(
        "switchKind must be survival_urgent, prerequisite, blocked, or reprioritize"
      );
    }
    if (
      input.switchReason !== undefined &&
      !isNonEmptyString(input.switchReason)
    ) {
      throw invalidRequest("switchReason must be a non-empty string");
    }
    if (
      input.currentMethod !== undefined &&
      !isNonEmptyString(input.currentMethod)
    ) {
      throw invalidRequest("currentMethod must be a non-empty string");
    }

    let preemptedActiveRecord: StoredWorkingContextRecord | null = null;
    if (input.select !== false && input.horizon !== "project") {
      const currentActiveId = await persistence.loadActive(input.sessionId);
      if (currentActiveId !== null) {
        assertWorkspaceId(currentActiveId);
        const activeRecord = await loadRecord(input.sessionId, currentActiveId);
        if (
          activeRecord !== null &&
          activeRecord.workspace.lifecycle === "open" &&
          hasActionableStageItems(activeRecord.workspace)
        ) {
          if (
            input.switchKind === undefined ||
            !isNonEmptyString(input.switchReason) ||
            !isNonEmptyString(input.exitCriterion)
          ) {
            throw invalidRequest(
              "switching away from an unfinished stage requires switchKind, switchReason, and exitCriterion"
            );
          }
          await assertSuspendedStageCapacity(input.sessionId, currentActiveId);
          preemptedActiveRecord = activeRecord;
        }
      }
    }

    const initialSummary = input.summary ?? "";
    if (input.constraints !== undefined && !Array.isArray(input.constraints)) {
      throw invalidRequest("constraints must be an array");
    }
    const workspace: WorkingContext = {
      workspaceId,
      sessionId: input.sessionId,
      revision: 1,
      ...(input.taskRef === undefined ? {} : { taskRef: input.taskRef }),
      ...links,
      ...(input.horizon === undefined ? {} : { horizon: input.horizon }),
      ...(input.parentWorkspaceId === undefined
        ? {}
        : { parentWorkspaceId: input.parentWorkspaceId }),
      lifecycle: "open",
      summary: initialSummary,
      ...(initialSummary.length === 0
        ? {}
        : { summaryRevision: 1, summaryUpdatedAt: now }),
      ...(input.goal === undefined ? {} : { goal: input.goal }),
      ...(goalKind === undefined ? {} : { goalKind }),
      ...(input.exitCriterion === undefined
        ? {}
        : { exitCriterion: input.exitCriterion }),
      ...(input.switchKind === undefined
        ? {}
        : { switchKind: input.switchKind }),
      ...(input.switchReason === undefined
        ? {}
        : { switchReason: input.switchReason }),
      ...(preemptedActiveRecord === null
        ? {}
        : { resumeWorkspaceId: preemptedActiveRecord.workspace.workspaceId }),
      ...(initialMilestones === undefined
        ? {}
        : { milestones: initialMilestones }),
      ...(input.approach === undefined ? {} : { approach: declareApproach(input.approach, 1, now, initialMilestones) }),
      ...(initialChecklist === undefined
        ? {}
        : { checklist: initialChecklist }),
      ...(initialChecklist === undefined && initialMilestones === undefined
        ? {}
        : { lastProgressAt: now }),
      ...(input.currentMethod === undefined
        ? {}
        : { currentMethod: input.currentMethod, currentMethodRevision: 1 }),
      ...(initialAnchors === undefined ? {} : { anchors: initialAnchors }),
      ...(initialNeeds === undefined ? {} : { needs: initialNeeds }),
      findings: [],
      constraints: (input.constraints ?? []).map(constraint =>
        normalizeConstraint(constraint, generateId("wc"), input.horizon, now)
      ),
      uncertainties: [],
      conflicts: [],
      pendingQueries: [],
      decisionRefs: [],
      evidenceRefs: [],
      artifactRefs: [],
      ...(worldBindingKey === undefined ? {} : { worldBindingKey }),
      createdAt: now,
      updatedAt: now,
    };
    checkStageChecklist(workspace, limits);
    enforceWorkspaceBounds(workspace, limits);
    if (preemptedActiveRecord !== null) {
      const suspendedActive = cloneWorkspace(preemptedActiveRecord.workspace);
      suspendedActive.lifecycle = "suspended";
      suspendedActive.revision += 1;
      suspendedActive.updatedAt = now;
      await persistence.save(input.sessionId, {
        ...preemptedActiveRecord,
        workspace: suspendedActive,
      });
    }
    await persistence.save(input.sessionId, {
      formatVersion: 1,
      workspace,
      ...(workspace.approach === undefined ? {} : { lastApproachSeq: 1 }),
      operations: [],
      candidates: [],
    });
    if (input.select !== false) {
      await persistence.saveActive(input.sessionId, workspaceId);
    }
    if (workspace.horizon !== "project" && parent?.horizon === "project" && parent.lifecycle === "open" && parent.lastDeferredStage) {
      await update({
        sessionId: input.sessionId, workspaceId: parent.workspaceId, expectedRevision: parent.revision,
        operationId: `clear-draft:${workspaceId}`, deferStage: null,
      });
    }
    return cloneWorkspace(workspace);
  };

  const get = async (
    sessionId: SessionId,
    workspaceId: string
  ): Promise<WorkingContext | null> => {
    assertSessionId(sessionId);
    assertWorkspaceId(workspaceId);
    const record = await loadRecord(sessionId, workspaceId);
    return record === null ? null : cloneWorkspace(record.workspace);
  };

  const list = async (
    sessionId: SessionId,
    options?: ListWorkingContextsOptions
  ): Promise<WorkingContextSummary[]> => {
    assertSessionId(sessionId);
    if (options !== undefined && !isRecord(options)) {
      throw invalidRequest("list options are invalid");
    }
    if (
      options?.limit !== undefined &&
      !isPositiveInteger(options.limit)
    ) {
      throw invalidRequest("limit must be a positive integer");
    }
    const ids = await persistence.listWorkspaceIds(sessionId);
    const summaries: WorkingContextSummary[] = [];
    for (const workspaceId of ids) {
      assertWorkspaceId(workspaceId);
      const record = await loadRecord(sessionId, workspaceId);
      if (record !== null) {
        summaries.push(summaryOf(record.workspace));
      }
    }
    summaries.sort(
      (a, b) =>
        b.updatedAt - a.updatedAt ||
        a.workspaceId.localeCompare(b.workspaceId)
    );
    const limit = Math.min(
      options?.limit ?? limits.maxListItems,
      limits.maxListItems
    );
    return summaries.slice(0, limit);
  };

  /**
   * Shared CAS mutation path for updates and lifecycle changes. It owns the
   * not-found, idempotency-retry, closed, revision-conflict, operation-log,
   * selection cleanup, and persistence sequence exactly once.
   */
  const mutateWorkspace = async (
    input: {
      sessionId: SessionId;
      workspaceId: string;
      expectedRevision: number;
      operationId: string;
    },
    mutate: (draft: StoredWorkingContextRecord, now: number) => void | Promise<void>,
    options: { enforceBounds?: boolean } = {}
  ): Promise<WorkingContext> => {
    const record = await loadRecord(input.sessionId, input.workspaceId);
    if (record === null) {
      throw workspaceError(
        "workspace_not_found",
        `workspace ${input.workspaceId} does not exist`
      );
    }
    if (
      record.operations.some(
        (operation) => operation.id === input.operationId
      )
    ) {
      return cloneWorkspace(record.workspace);
    }
    if (record.workspace.lifecycle === "closed") {
      throw workspaceError(
        "workspace_closed",
        `workspace ${input.workspaceId} is closed`
      );
    }
    if (record.workspace.revision !== input.expectedRevision) {
      throw workspaceError(
        "revision_conflict",
        `expected revision ${input.expectedRevision}, found ${record.workspace.revision}`,
        {
          expectedRevision: input.expectedRevision,
          currentRevision: record.workspace.revision,
        }
      );
    }

    const now = clock();
    const workspace = cloneWorkspace(record.workspace);
    const draft = { ...record, workspace };
    await mutate(draft, now);
    if (workspace.lifecycle === "closed") delete workspace.lastDeferredStage;
    workspace.revision += 1;
    workspace.updatedAt = now;
    // Content updates must respect current budgets. Lifecycle changes may
    // still suspend or close an over-budget workspace so it can leave the
    // working set without deleting conclusions.
    if (options.enforceBounds !== false) {
      enforceWorkspaceBounds(workspace, limits);
    }

    const operations = [
      ...record.operations,
      { id: input.operationId, revision: workspace.revision },
    ];
    if (operations.length > limits.maxOperations) {
      operations.splice(0, operations.length - limits.maxOperations);
    }
    if (
      workspace.lifecycle === "suspended" ||
      workspace.lifecycle === "closed"
    ) {
      await clearActiveIf(input.sessionId, input.workspaceId);
    }
    await persistence.save(input.sessionId, {
      ...draft,
      operations,
      candidates: workspace.lifecycle === "closed" ? [] : (record.candidates ?? []),
    });
    return cloneWorkspace(workspace);
  };

  const update = async (
    input: UpdateWorkingContextInput
  ): Promise<WorkingContext> => {
    if (!isRecord(input)) {
      throw invalidRequest("update input is invalid");
    }
    const goalKind = input.goalKind == null ? input.goalKind : parseWorkingContextGoalKind(input.goalKind);
    if (input.lifecycle === "closed") {
      // A lifecycle-only close stays available even when existing content exceeds today's limits.
      const { sessionId, workspaceId, expectedRevision, operationId, lifecycle,
        switchKind, switchReason, revisionReason, ...content } = input;
      if (Object.values(content).every(value => value === undefined)) {
        return setLifecycle({ sessionId, workspaceId, expectedRevision, operationId,
          lifecycle, switchKind, switchReason, revisionReason });
      }
    }
    assertSessionId(input.sessionId);
    assertWorkspaceId(input.workspaceId);
    assertOperationId(input.operationId);
    if (!isPositiveInteger(input.expectedRevision)) {
      throw invalidRequest("expectedRevision must be a positive integer");
    }
    if (
      input.lifecycle !== undefined &&
      input.lifecycle !== "open" &&
      input.lifecycle !== "suspended" &&
      input.lifecycle !== "closed"
    ) {
      throw invalidRequest("lifecycle must be open, suspended, or closed");
    }
    const requestedParent = input.parentWorkspaceId == null
      ? undefined
      : await loadParentWorkspace(input.sessionId, input.parentWorkspaceId, input.workspaceId);
    if (input.lifecycle === "suspended") {
      const existing = await loadRecord(input.sessionId, input.workspaceId);
      if (
        existing !== null &&
        existing.workspace.lifecycle === "open" &&
        existing.workspace.horizon !== "project"
      ) {
        if (
          hasActionableStageItems(existing.workspace) &&
          !isNonEmptyString(input.switchReason) &&
          !isNonEmptyString(input.revisionReason)
        ) {
          throw invalidRequest(
            "suspending an unfinished stage requires switchReason or revisionReason"
          );
        }
        await assertSuspendedStageCapacity(input.sessionId, input.workspaceId);
      }
    }
    return mutateWorkspace(input, async (draft, now) => {
      const { workspace } = draft;
      if (input.deferStage !== undefined) {
        if (workspace.horizon !== "project" || workspace.lifecycle !== "open") {
          throw invalidRequest("a deferred stage draft requires an open project workspaceId");
        }
        if (input.deferStage === null) delete workspace.lastDeferredStage;
        else {
          const draft = input.deferStage;
          if (!isRecord(draft) || !isNonEmptyString(draft.label) || !isRecord(draft.request) || draft.request.operation !== "create") {
            throw invalidRequest("a deferred stage draft requires a label and create request");
          }
          workspace.lastDeferredStage = { label: draft.label, request: structuredClone(draft.request), recordedAt: now };
        }
      }
      if (workspace.horizon !== "project" && (input.setApproach !== undefined || input.reaffirmApproach !== undefined)) {
        const hint = workspace.parentWorkspaceId === undefined
          ? ""
          : ` (target parentWorkspaceId "${workspace.parentWorkspaceId}")`;
        throw invalidRequest(`${PROJECT_APPROACH_ONLY}${hint}`);
      }
      if (input.reaffirmApproach !== undefined && typeof input.reaffirmApproach !== "boolean") {
        throw invalidRequest("reaffirmApproach must be a boolean");
      }
      if (input.reaffirmApproach === true && input.setApproach !== undefined) {
        throw invalidRequest("setApproach and reaffirmApproach cannot be combined");
      }
      if (workspace.horizon === "project" && (input.setNeeds !== undefined || input.setDetour !== undefined ||
        input.currentMethod !== undefined || input.exitCriterion !== undefined)) {
        throw invalidRequest(PROJECT_WRITE_GUIDANCE);
      }
      Object.assign(workspace, workspaceLinks(input));
      if (input.summary !== undefined) {
        if (typeof input.summary !== "string") {
          throw invalidRequest("summary must be a string");
        }
        workspace.summary = input.summary;
        if (input.summary.length > 0) {
          workspace.summaryRevision = workspace.revision + 1;
          workspace.summaryUpdatedAt = now;
        } else {
          delete workspace.summaryRevision;
          delete workspace.summaryUpdatedAt;
        }
      }
      if (input.parentWorkspaceId === null) {
        delete workspace.parentWorkspaceId;
      } else if (input.parentWorkspaceId !== undefined) {
        workspace.parentWorkspaceId = input.parentWorkspaceId;
      }
      if (
        (input.parentMilestoneId !== undefined || requestedParent !== undefined) &&
        workspace.horizon === "stage" &&
        workspace.parentWorkspaceId !== undefined &&
        workspace.parentMilestoneId !== undefined
      ) {
        const parent = requestedParent ??
          (await loadRecord(input.sessionId, workspace.parentWorkspaceId))?.workspace;
        assertParentMilestone(parent, workspace.parentMilestoneId);
      }
      const hasReason = isNonEmptyString(input.revisionReason);
      if (input.milestoneOps !== undefined) {
        if (!Array.isArray(input.milestoneOps) || input.milestoneOps.length === 0) {
          throw invalidRequest("milestoneOps must be a non-empty array");
        }
        const items = workspace.milestones ?? [];
        for (const op of input.milestoneOps) {
          if (!isRecord(op) || typeof op.op !== "string") {
            throw invalidRequest("invalid milestone operation");
          }
          switch (op.op) {
            case "add": {
              if (!isNonEmptyString(op.title)) {
                throw invalidRequest("milestone add requires non-empty title");
              }
              if (
                op.successCriterion !== undefined &&
                !isNonEmptyString(op.successCriterion)
              ) {
                throw invalidRequest(
                  "milestone add successCriterion must be a non-empty string"
                );
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("milestone add note must be a non-empty string");
              }
              items.push({
                id: nextPlanId(
                  items.map((item) => item.id),
                  "ms"
                ),
                title: op.title,
                status: "pending",
                ...(op.successCriterion === undefined
                  ? {}
                  : { successCriterion: op.successCriterion }),
                ...(op.note === undefined ? {} : { note: op.note }),
                updatedAt: now,
              });
              workspace.lastProgressAt ??= now;
              break;
            }
            case "activate": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`milestone ${String(op.id)} does not exist`);
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest(
                  "milestone activate note must be a non-empty string"
                );
              }
              for (const item of items) {
                if (item.id !== target.id && item.status === "active") {
                  item.status = "pending";
                  item.updatedAt = now;
                }
              }
              target.status = "active";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            case "mark_done": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`milestone ${String(op.id)} does not exist`);
              }
              if (op.evidence !== undefined && !isNonEmptyString(op.evidence)) {
                throw invalidRequest(
                  "milestone mark_done evidence must be a non-empty string"
                );
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest(
                  "milestone mark_done note must be a non-empty string"
                );
              }
              if (target.status !== "done") delete target.evidence;
              target.status = "done";
              if (op.evidence !== undefined) target.evidence = op.evidence;
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              workspace.unfinishedRevisions = 0;
              workspace.lastProgressAt = now;
              break;
            }
            case "defer": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`milestone ${String(op.id)} does not exist`);
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest(
                  "milestone defer note must be a non-empty string"
                );
              }
              target.status = "deferred";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            case "drop": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`milestone ${String(op.id)} does not exist`);
              }
              if (target.status === "pending" || target.status === "active") {
                if (!hasReason) {
                  throw invalidRequest(
                    "dropping an unfinished milestone requires revisionReason"
                  );
                }
                workspace.unfinishedRevisions =
                  (workspace.unfinishedRevisions ?? 0) + 1;
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest(
                  "milestone drop note must be a non-empty string"
                );
              }
              target.status = "dropped";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            default:
              throw invalidRequest(
                `unknown milestone op: ${String((op as { op?: unknown }).op)}`
              );
          }
        }
        const protectedMilestoneId =
          input.setApproach === null
            ? undefined
            : input.setApproach?.targetMilestoneId ??
              workspace.approach?.targetMilestoneId;
        workspace.milestones = pruneClosedPlanItems(
          items,
          MAX_MILESTONES,
          protectedMilestoneId
        );
      }
      if (input.setApproach === null) {
        delete workspace.approach;
      } else if (input.setApproach !== undefined) {
        const sequence = (draft.lastApproachSeq ?? 0) + 1;
        if (!Number.isSafeInteger(sequence)) throw invalidRequest("approach ID sequence exhausted");
        workspace.approach = declareApproach(input.setApproach, sequence, now, workspace.milestones);
        draft.lastApproachSeq = sequence;
      } else if (input.reaffirmApproach) {
        if (!workspace.approach) throw invalidRequest("reaffirmApproach requires an existing approach");
        workspace.approach = { ...workspace.approach, reaffirmedAt: now };
      }
      if (input.goal !== undefined) {
        if (!isNonEmptyString(input.goal)) {
          throw invalidRequest("goal must be a non-empty string");
        }
        const hasUnfinished = (workspace.checklist ?? []).some(
          (item) => item.status !== "done" && item.status !== "dropped"
        );
        if (workspace.goal !== undefined && input.goal !== workspace.goal && hasUnfinished) {
          if (!hasReason) {
            throw invalidRequest(
              "changing goal while unfinished checklist items remain requires revisionReason; use setDetour for a temporary side-trip"
            );
          }
          workspace.unfinishedRevisions =
            (workspace.unfinishedRevisions ?? 0) + 1;
        }
        workspace.goal = input.goal;
      }
      if (goalKind === null) {
        delete workspace.goalKind;
      } else if (goalKind !== undefined) {
        workspace.goalKind = goalKind;
      }
      if (input.exitCriterion !== undefined) {
        if (!isNonEmptyString(input.exitCriterion)) {
          throw invalidRequest("exitCriterion must be a non-empty string");
        }
        workspace.exitCriterion = input.exitCriterion;
      }
      if (input.switchKind !== undefined) {
        if (
          typeof input.switchKind !== "string" ||
          !SWITCH_KINDS.has(input.switchKind)
        ) {
          throw invalidRequest(
            "switchKind must be survival_urgent, prerequisite, blocked, or reprioritize"
          );
        }
        workspace.switchKind = input.switchKind;
      }
      if (input.switchReason !== undefined) {
        if (!isNonEmptyString(input.switchReason)) {
          throw invalidRequest("switchReason must be a non-empty string");
        }
        workspace.switchReason = input.switchReason;
      }
      if (input.currentMethod !== undefined) {
        if (!isNonEmptyString(input.currentMethod)) {
          throw invalidRequest("currentMethod must be a non-empty string");
        }
        workspace.currentMethod = input.currentMethod;
        workspace.currentMethodRevision = workspace.revision + 1;
      }
      if (input.checklistOps !== undefined) {
        if (!Array.isArray(input.checklistOps) || input.checklistOps.length === 0) {
          throw invalidRequest("checklistOps must be a non-empty array");
        }
        const items = workspace.checklist ?? [];
        for (const [index, op] of input.checklistOps.entries()) {
          if (!isRecord(op) || typeof op.op !== "string") {
            throw invalidRequest("invalid checklist operation");
          }
          if (workspace.horizon === "project" && ["add", "activate", "reopen"].includes(op.op)) {
            throw invalidRequest(PROJECT_WRITE_GUIDANCE);
          }
          switch (op.op) {
            case "add": {
              if (!isNonEmptyString(op.text)) {
                throw invalidRequest("checklist add requires non-empty text");
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist add note must be a non-empty string");
              }
              items.push({
                id: nextPlanId(
                  items.map((item) => item.id),
                  "chk"
                ),
                text: op.text,
                status: "pending",
                ...(op.note === undefined ? {} : { note: op.note }),
                updatedAt: now,
              });
              workspace.lastProgressAt ??= now;
              break;
            }
            case "activate": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`checklist item ${String(op.id)} does not exist`);
              }
              if ("text" in op && op.text !== undefined && op.text !== target.text) {
                throw invalidRequest("checklist activate cannot change text. To replace an item, add the new item and drop the old one with a revisionReason.");
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist activate note must be a non-empty string");
              }
              for (const item of items) {
                if (item.id !== target.id && item.status === "active") {
                  item.status = "pending";
                  item.updatedAt = now;
                }
              }
              target.status = "active";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            case "mark_done": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`checklist item ${String(op.id)} does not exist`);
              }
              if (op.evidence !== undefined && !isNonEmptyString(op.evidence)) {
                throw invalidRequest("checklist mark_done evidence must be a non-empty string");
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist mark_done note must be a non-empty string");
              }
              if (target.status !== "done") delete target.evidence;
              target.status = "done";
              if (op.evidence !== undefined) target.evidence = op.evidence;
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              workspace.unfinishedRevisions = 0;
              workspace.lastProgressAt = now;
              break;
            }
            case "mark_blocked": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`checklist item ${String(op.id)} does not exist`);
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist mark_blocked note must be a non-empty string");
              }
              target.status = "blocked";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            case "reopen": {
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`checklist item ${String(op.id)} does not exist`);
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist reopen note must be a non-empty string");
              }
              target.status = "pending";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            case "drop": {
              assertChecklistDropReasonPlacement(op, index);
              const target = items.find((item) => item.id === op.id);
              if (target === undefined) {
                throw invalidRequest(`checklist item ${String(op.id)} does not exist`);
              }
              if (target.status !== "done" && target.status !== "dropped") {
                if (!hasReason) {
                  throw invalidRequest(
                    input.lifecycle === "closed"
                      ? `Dropping ${op.id} requires top-level revisionReason. Include the drop in checklistOps when resubmitting the close. No changes saved.`
                      : `dropping an unfinished checklist item requires revisionReason as a top-level field on ${CONTEXT_STATE_TOOL_NAMES.workspace}, not inside checklistOps[${index}].`
                  );
                }
                workspace.unfinishedRevisions =
                  (workspace.unfinishedRevisions ?? 0) + 1;
              }
              if (op.note !== undefined && !isNonEmptyString(op.note)) {
                throw invalidRequest("checklist drop note must be a non-empty string");
              }
              target.status = "dropped";
              if (op.note !== undefined) target.note = op.note;
              target.updatedAt = now;
              break;
            }
            default:
              throw invalidRequest(
                `unknown checklist op: ${String((op as { op?: unknown }).op)}`
              );
          }
        }
        workspace.checklist = pruneClosedPlanItems(
          items,
          MAX_CHECKLIST_ITEMS
        );
      }
      checkStageChecklist(workspace, limits);
      if (input.addAnchors !== undefined) {
        if (!Array.isArray(input.addAnchors)) {
          throw invalidRequest("addAnchors must be an array");
        }
        const anchors = workspace.anchors ?? [];
        for (const anchorInput of input.addAnchors) {
          anchors.push(
            normalizeAnchorInput(
              anchorInput,
              nextPlanId(
                anchors.map((a) => a.id),
                "anc"
              ),
              now
            )
          );
        }
        workspace.anchors = anchors;
      }
      if (input.removeAnchorIds !== undefined) {
        if (!isStringArray(input.removeAnchorIds)) {
          throw invalidRequest("removeAnchorIds must be a string array");
        }
        const removeSet = new Set(input.removeAnchorIds);
        if (workspace.anchors !== undefined) {
          workspace.anchors = workspace.anchors.filter(
            (anchor) => !removeSet.has(anchor.id)
          );
          if (workspace.anchors.length === 0) {
            delete workspace.anchors;
          }
        }
        if (
          workspace.detour?.resumeAnchorId !== undefined &&
          removeSet.has(workspace.detour.resumeAnchorId)
        ) {
          delete workspace.detour.resumeAnchorId;
        }
      }
      if (
        workspace.horizon === "project" &&
        input.addAnchors !== undefined &&
        workspace.anchors !== undefined &&
        workspace.anchors.length > MAX_ANCHORS
      ) {
        workspace.anchors = workspace.anchors.slice(-MAX_ANCHORS);
      }
      if (input.clearDetour === true) {
        delete workspace.detour;
      }
      if (input.setDetour !== undefined) {
        if (!isRecord(input.setDetour) || !isNonEmptyString(input.setDetour.reason)) {
          throw invalidRequest("setDetour requires a non-empty reason");
        }
        if (
          input.setDetour.note !== undefined &&
          !isNonEmptyString(input.setDetour.note)
        ) {
          throw invalidRequest("setDetour.note must be a non-empty string");
        }
        if (input.setDetour.resumeAnchorId !== undefined) {
          const anchors = workspace.anchors ?? [];
          const hasAnchor = anchors.some(
            (anchor) => anchor.id === input.setDetour!.resumeAnchorId
          );
          if (!hasAnchor) {
            const anchorHint =
              anchors.length === 0
                ? "no anchors recorded yet; call addAnchors first (use anc_* anchor ids, not chk_* checklist ids)"
                : `recorded anchors: ${anchors
                    .slice(0, 8)
                    .map((anchor) => anchor.id)
                    .join(", ")}${anchors.length > 8 ? ` (+${anchors.length - 8} more)` : ""} (use anc_* anchor ids, not chk_* checklist ids)`;
            throw invalidRequest(
              `setDetour.resumeAnchorId ${input.setDetour.resumeAnchorId} does not match a recorded anchor (${anchorHint})`
            );
          }
        }
        workspace.detour = {
          reason: input.setDetour.reason,
          ...(input.setDetour.resumeAnchorId === undefined
            ? {}
            : { resumeAnchorId: input.setDetour.resumeAnchorId }),
          ...(input.setDetour.note === undefined
            ? {}
            : { note: input.setDetour.note }),
          startedAt: now,
        };
      }
      if (input.setNeeds !== undefined) {
        const normalized = normalizeNeedsInput(input.setNeeds);
        if (normalized.length === 0) {
          delete workspace.needs;
        } else {
          workspace.needs = normalized;
        }
      }
      if (input.addFindings !== undefined) {
        if (!Array.isArray(input.addFindings)) {
          throw invalidRequest("addFindings must be an array");
        }
        workspace.findings.push(
          ...input.addFindings.map((finding) =>
            normalizeFinding(finding, generateId("wf"), now)
          )
        );
      }
      const { removeFindingIds } = input;
      if (removeFindingIds !== undefined) {
        if (
          !Array.isArray(removeFindingIds) ||
          removeFindingIds.length === 0 ||
          !removeFindingIds.every(isNonEmptyString)
        ) {
          throw invalidRequest("removeFindingIds must be a non-empty array of non-empty strings");
        }
        const removeSet = new Set(removeFindingIds);
        workspace.findings = workspace.findings.filter(({ id }) => !removeSet.has(id));
      }
      if (
        workspace.horizon === "project" &&
        input.addFindings !== undefined &&
        workspace.findings.length > limits.maxFindings
      ) {
        workspace.findings = workspace.findings.slice(-limits.maxFindings);
      }
      if (input.addConstraints !== undefined) {
        if (!Array.isArray(input.addConstraints)) {
          throw invalidRequest("addConstraints must be an array");
        }
        workspace.constraints.push(
          ...input.addConstraints.map((constraint) =>
            normalizeConstraint(constraint, generateId("wc"), workspace.horizon, now)
          )
        );
      }
      const { removeConstraintIds } = input;
      if (removeConstraintIds !== undefined) {
        if (
          !Array.isArray(removeConstraintIds) ||
          removeConstraintIds.length === 0 ||
          !removeConstraintIds.every(isNonEmptyString)
        ) {
          throw invalidRequest("removeConstraintIds must be a non-empty array of non-empty strings");
        }
        const removeSet = new Set(removeConstraintIds);
        workspace.constraints = workspace.constraints.filter(({ id }) => !removeSet.has(id));
      }
      workspace.uncertainties = appendUniqueStrings(
        workspace.uncertainties,
        input.addUncertainties,
        "addUncertainties"
      );
      workspace.conflicts = appendUniqueStrings(
        workspace.conflicts,
        input.addConflicts,
        "addConflicts"
      );
      workspace.pendingQueries = appendUniqueStrings(
        workspace.pendingQueries,
        input.addPendingQueries,
        "addPendingQueries"
      );
      workspace.decisionRefs = appendUniqueStrings(
        workspace.decisionRefs,
        input.addDecisionRefs,
        "addDecisionRefs"
      );
      workspace.evidenceRefs = appendUniqueStrings(
        workspace.evidenceRefs,
        input.addEvidenceRefs,
        "addEvidenceRefs"
      );
      workspace.artifactRefs = appendUniqueStrings(
        workspace.artifactRefs,
        input.addArtifactRefs,
        "addArtifactRefs"
      );
      if (input.lifecycle !== undefined) {
        workspace.lifecycle = input.lifecycle;
      }
    });
  };

  const setLifecycle = async (
    input: SetWorkingContextLifecycleInput
  ): Promise<WorkingContext> => {
    if (!isRecord(input)) {
      throw invalidRequest("lifecycle input is invalid");
    }
    assertSessionId(input.sessionId);
    assertWorkspaceId(input.workspaceId);
    assertOperationId(input.operationId);
    if (!isPositiveInteger(input.expectedRevision)) {
      throw invalidRequest("expectedRevision must be a positive integer");
    }
    if (input.lifecycle !== "suspended" && input.lifecycle !== "closed") {
      throw invalidRequest("lifecycle must be suspended or closed");
    }
    if (
      input.switchKind !== undefined &&
      (typeof input.switchKind !== "string" ||
        !SWITCH_KINDS.has(input.switchKind))
    ) {
      throw invalidRequest(
        "switchKind must be survival_urgent, prerequisite, blocked, or reprioritize"
      );
    }
    if (input.switchReason !== undefined) {
      if (!isNonEmptyString(input.switchReason)) {
        throw invalidRequest("switchReason must be a non-empty string");
      }
      enforceStringBounds(
        input.switchReason,
        "switchReason",
        MAX_PLAN_TEXT_CHARS
      );
    }
    if (input.lifecycle === "suspended") {
      const existing = await loadRecord(input.sessionId, input.workspaceId);
      if (
        existing !== null &&
        existing.workspace.lifecycle === "open" &&
        existing.workspace.horizon !== "project"
      ) {
        if (
          hasActionableStageItems(existing.workspace) &&
          !isNonEmptyString(input.switchReason) &&
          !isNonEmptyString(input.revisionReason)
        ) {
          throw invalidRequest(
            "suspending an unfinished stage requires switchReason or revisionReason"
          );
        }
        await assertSuspendedStageCapacity(input.sessionId, input.workspaceId);
      }
    }
    return mutateWorkspace(
      input,
      ({ workspace }) => {
        workspace.lifecycle = input.lifecycle;
        if (input.switchKind !== undefined) {
          workspace.switchKind = input.switchKind;
        }
        if (input.switchReason !== undefined) {
          workspace.switchReason = input.switchReason;
        }
      },
      {
        enforceBounds: false,
      }
    );
  };

  const select = async (
    sessionId: SessionId,
    workspaceId: string,
    options?: SelectWorkingContextOptions
  ): Promise<WorkingContext> => {
    assertSessionId(sessionId);
    assertWorkspaceId(workspaceId);
    if (options !== undefined && !isRecord(options)) {
      throw invalidRequest("select options are invalid");
    }
    if (
      options?.reopen !== undefined &&
      typeof options.reopen !== "boolean"
    ) {
      throw invalidRequest("reopen must be a boolean");
    }
    if (
      options?.switchKind !== undefined &&
      (typeof options.switchKind !== "string" ||
        !SWITCH_KINDS.has(options.switchKind))
    ) {
      throw invalidRequest(
        "switchKind must be survival_urgent, prerequisite, blocked, or reprioritize"
      );
    }
    if (options?.switchReason !== undefined) {
      if (!isNonEmptyString(options.switchReason)) {
        throw invalidRequest("switchReason must be a non-empty string");
      }
      enforceStringBounds(
        options.switchReason,
        "switchReason",
        MAX_PLAN_TEXT_CHARS
      );
    }
    const record = await loadRecord(sessionId, workspaceId);
    if (record === null) {
      throw workspaceError(
        "workspace_not_found",
        `workspace ${workspaceId} does not exist`
      );
    }
    if (record.workspace.lifecycle === "closed") {
      throw workspaceError(
        "workspace_closed",
        `workspace ${workspaceId} is closed`
      );
    }

    const now = clock();
    let preemptedActiveRecord: StoredWorkingContextRecord | null = null;
    const currentActiveId = await persistence.loadActive(sessionId);
    // Selecting a long-horizon project workspace inspects/manages milestones without auto-suspending the active stage.
    if (
      record.workspace.horizon !== "project" &&
      currentActiveId !== null &&
      currentActiveId !== workspaceId
    ) {
      assertWorkspaceId(currentActiveId);
      const activeRecord = await loadRecord(sessionId, currentActiveId);
      if (
        activeRecord !== null &&
        activeRecord.workspace.lifecycle === "open" &&
        hasActionableStageItems(activeRecord.workspace)
      ) {
        if (
          options?.switchKind === undefined ||
          !isNonEmptyString(options.switchReason)
        ) {
          throw invalidRequest(
            "switching away from an unfinished stage requires switchKind and switchReason"
          );
        }
        const targetFreesSuspendedSlot =
          options?.reopen === true &&
          record.workspace.lifecycle === "suspended";
        if (!targetFreesSuspendedSlot) {
          await assertSuspendedStageCapacity(sessionId, currentActiveId);
        }
        preemptedActiveRecord = activeRecord;
      }
    }

    if (preemptedActiveRecord !== null) {
      const suspendedActive = cloneWorkspace(preemptedActiveRecord.workspace);
      suspendedActive.lifecycle = "suspended";
      suspendedActive.revision += 1;
      suspendedActive.updatedAt = now;
      if (options?.switchKind !== undefined) {
        suspendedActive.switchKind = options.switchKind as WorkingContextSwitchKind;
      }
      if (options?.switchReason !== undefined) {
        suspendedActive.switchReason = options.switchReason;
      }
      await persistence.save(sessionId, {
        ...preemptedActiveRecord,
        workspace: suspendedActive,
      });
    }

    let selectedWorkspace = record.workspace;
    if (options?.reopen === true && record.workspace.lifecycle === "suspended") {
      const reopened = cloneWorkspace(record.workspace);
      reopened.lifecycle = "open";
      reopened.revision += 1;
      reopened.updatedAt = now;
      await persistence.save(sessionId, {
        ...record,
        workspace: reopened,
      });
      selectedWorkspace = reopened;
    }

    await persistence.saveActive(sessionId, workspaceId);
    return cloneWorkspace(selectedWorkspace);
  };

  const getActive = async (
    sessionId: SessionId
  ): Promise<WorkingContext | null> => {
    assertSessionId(sessionId);
    const workspaceId = await persistence.loadActive(sessionId);
    if (workspaceId === null) {
      return null;
    }
    assertWorkspaceId(workspaceId);
    const record = await loadRecord(sessionId, workspaceId);
    if (record === null || record.workspace.lifecycle === "closed") {
      return null;
    }
    return cloneWorkspace(record.workspace);
  };

  const submitCandidate = async (
    input: SubmitDistillationInput
  ): Promise<SubmitDistillationResult> => {
    if (!isRecord(input) || !isRecord(input.draft)) {
      throw invalidRequest("candidate input is invalid");
    }
    assertSessionId(input.sessionId);
    assertWorkspaceId(input.workspaceId);
    assertOperationId(input.operationId);
    if (!isPositiveInteger(input.expectedRevision)) {
      throw invalidRequest("expectedRevision must be a positive integer");
    }
    const draft = normalizeDraft(input.draft, input.workspaceId, limits);
    const record = await loadRecord(input.sessionId, input.workspaceId);
    if (record === null) {
      throw workspaceError(
        "workspace_not_found",
        `workspace ${input.workspaceId} does not exist`
      );
    }
    if (
      record.operations.some(
        (operation) => operation.id === input.operationId
      )
    ) {
      return {
        status: "already_published",
        workspaceId: input.workspaceId,
        revision: record.workspace.revision,
      };
    }
    if (record.workspace.lifecycle === "closed") {
      throw workspaceError(
        "workspace_closed",
        `workspace ${input.workspaceId} is closed`
      );
    }
    if (record.workspace.revision !== input.expectedRevision) {
      throw workspaceError(
        "revision_conflict",
        `expected revision ${input.expectedRevision}, found ${record.workspace.revision}`,
        {
          expectedRevision: input.expectedRevision,
          currentRevision: record.workspace.revision,
        }
      );
    }
    const candidates = record.candidates ?? [];
    const existing = candidates.find(
      (candidate) => candidate.operationId === input.operationId
    );
    if (existing !== undefined) {
      return {
        status: "accepted_pending_commit",
        candidateId: existing.candidateId,
        workspaceId: input.workspaceId,
        expectedRevision: existing.expectedRevision,
        coverage: structuredClone(existing.draft.coverage),
      };
    }
    if (candidates.length >= limits.maxCandidates) {
      throw workspaceError(
        "budget_exceeded",
        `pending candidates exceed ${limits.maxCandidates}`,
        {
          limit: limits.maxCandidates,
          actual: candidates.length,
        }
      );
    }
    const now = clock();
    const preview = cloneWorkspace(record.workspace);
    mergeDraft(preview, draft, now, limits, () => generateId("wc"));
    advanceToPublishedRevision(preview, now, limits);
    const candidateId = generateId("dc");
    if (!isNonEmptyString(candidateId) || candidateId.length > 128) {
      throw invalidRequest("generated candidateId is invalid");
    }
    const candidate: StoredDistillationCandidate = {
      candidateId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId,
      draft: structuredClone(draft),
      createdAt: clock(),
    };
    await persistence.save(input.sessionId, {
      ...record,
      candidates: [...candidates, candidate],
    });
    return {
      status: "accepted_pending_commit",
      candidateId,
      workspaceId: input.workspaceId,
      expectedRevision: input.expectedRevision,
      coverage: structuredClone(input.draft.coverage),
    };
  };

  const publishCandidate = async (
    sessionId: SessionId,
    workspaceId: string,
    operationId: string,
    receipt: DistillationReceipt
  ): Promise<WorkingContext> => {
    assertSessionId(sessionId);
    assertWorkspaceId(workspaceId);
    assertOperationId(operationId);
    if (
      !isRecord(receipt) ||
      receipt.status !== "accepted_pending_commit" ||
      !isNonEmptyString(receipt.candidateId) ||
      !isNonEmptyString(receipt.workspaceId) ||
      !isPositiveInteger(receipt.revision)
    ) {
      throw invalidRequest("publication receipt is invalid");
    }
    const record = await loadRecord(sessionId, workspaceId);
    if (record === null) {
      throw workspaceError(
        "workspace_not_found",
        `workspace ${workspaceId} does not exist`
      );
    }
    if (
      record.operations.some(
        (operation) => operation.id === operationId
      )
    ) {
      return cloneWorkspace(record.workspace);
    }
    const candidates = record.candidates ?? [];
    const index = candidates.findIndex(
      (candidate) => candidate.operationId === operationId
    );
    if (index < 0) {
      throw workspaceError(
        "candidate_not_found",
        `no pending candidate for operation ${operationId}`
      );
    }
    if (record.workspace.lifecycle === "closed") {
      throw workspaceError(
        "workspace_closed",
        `workspace ${workspaceId} is closed`
      );
    }
    const candidate = candidates[index];
    if (
      receipt.candidateId !== candidate.candidateId ||
      receipt.workspaceId !== workspaceId ||
      receipt.revision !== candidate.expectedRevision
    ) {
      throw invalidRequest(
        "publication receipt does not match the pending candidate"
      );
    }
    if (record.workspace.revision !== candidate.expectedRevision) {
      // The candidate can never apply to this revision. Settle it before
      // reporting the conflict so it does not occupy pending capacity, but
      // never apply its draft to the newer revision.
      await persistence.save(sessionId, {
        ...record,
        candidates: candidates.filter(
          (_candidate, candidateIndex) => candidateIndex !== index
        ),
      });
      throw workspaceError(
        "revision_conflict",
        `candidate expected revision ${candidate.expectedRevision}, found ${record.workspace.revision}`,
        {
          expectedRevision: candidate.expectedRevision,
          currentRevision: record.workspace.revision,
          candidateId: candidate.candidateId,
          candidateRetired: true,
        }
      );
    }

    const now = clock();
    const draft = candidate.draft;
    const workspace = cloneWorkspace(record.workspace);
    try {
      mergeDraft(workspace, draft, now, limits, () => generateId("wc"));
      advanceToPublishedRevision(workspace, now, limits);
    } catch (error) {
      if (isDeterministicCandidateFailure(error)) {
        // A draft that cannot merge or fit at the current revision will never
        // publish; settle it instead of leaking pending capacity.
        await persistence.save(sessionId, {
          ...record,
          candidates: candidates.filter(
            (_candidate, candidateIndex) => candidateIndex !== index
          ),
        });
      }
      throw error;
    }

    const operations = [
      ...record.operations,
      { id: operationId, revision: workspace.revision },
    ];
    if (operations.length > limits.maxOperations) {
      operations.splice(0, operations.length - limits.maxOperations);
    }
    const remaining = candidates.filter(
      (_candidate, candidateIndex) => candidateIndex !== index
    );
    await persistence.save(sessionId, {
      ...record,
      workspace,
      operations,
      candidates: remaining,
    });
    return cloneWorkspace(workspace);
  };

  const hasPublishedOperation = async (
    sessionId: SessionId,
    workspaceId: string,
    operationId: string
  ): Promise<boolean> => {
    assertSessionId(sessionId);
    assertWorkspaceId(workspaceId);
    assertOperationId(operationId);
    const record = await loadRecord(sessionId, workspaceId);
    return (
      record?.operations.some((operation) => operation.id === operationId) ??
      false
    );
  };

  const getCandidate = async (
    sessionId: SessionId,
    workspaceId: string,
    operationId: string
  ): Promise<StoredDistillationCandidate | null> => {
    assertSessionId(sessionId);
    assertWorkspaceId(workspaceId);
    assertOperationId(operationId);
    const record = await loadRecord(sessionId, workspaceId);
    if (record === null) {
      return null;
    }
    const candidate = (record.candidates ?? []).find(
      (item) => item.operationId === operationId
    );
    return candidate === undefined ? null : structuredClone(candidate);
  };

  const carryOverSession = async (
    fromSessionId: SessionId,
    toSessionId: SessionId
  ): Promise<number> => {
    assertSessionId(fromSessionId);
    assertSessionId(toSessionId);
    if (fromSessionId === toSessionId) {
      return 0;
    }
    const existingIds = await persistence.listWorkspaceIds(toSessionId);
    if (existingIds.length > 0) {
      return 0;
    }
    const sourceIds = await persistence.listWorkspaceIds(fromSessionId);
    if (sourceIds.length === 0) {
      return 0;
    }
    const sourceActiveId = await persistence.loadActive(fromSessionId);
    const now = clock();
    // Phase 1: validate and load all source records before any write so a
    // corrupt record never leaves the target session half-migrated.
    const staged: StoredWorkingContextRecord[] = [];
    const carriedIds = new Set<string>();
    for (const workspaceId of sourceIds) {
      assertWorkspaceId(workspaceId);
      const record = await loadRecord(fromSessionId, workspaceId);
      if (record === null || record.workspace.lifecycle === "closed") {
        continue;
      }
      const carriedWorkspace: WorkingContext = {
        ...cloneWorkspace(record.workspace),
        sessionId: toSessionId,
        pendingQueries: [],
        decisionRefs: [],
        artifactRefs: [],
        updatedAt: now,
      };
      delete carriedWorkspace.coverage;
      delete carriedWorkspace.releaseCandidates;
      staged.push({
        formatVersion: 1,
        workspace: carriedWorkspace,
        ...(record.lastApproachSeq === undefined ? {} : { lastApproachSeq: record.lastApproachSeq }),
        operations: [],
        candidates: [],
      });
      carriedIds.add(workspaceId);
    }
    if (staged.length === 0) {
      return 0;
    }
    // Phase 2: prune references to skipped (closed/missing) workspaces so the
    // target session never carries dangling parent or resume pointers.
    for (const entry of staged) {
      if (
        entry.workspace.parentWorkspaceId !== undefined &&
        !carriedIds.has(entry.workspace.parentWorkspaceId)
      ) {
        delete entry.workspace.parentWorkspaceId;
      }
      if (
        entry.workspace.resumeWorkspaceId !== undefined &&
        !carriedIds.has(entry.workspace.resumeWorkspaceId)
      ) {
        delete entry.workspace.resumeWorkspaceId;
      }
    }
    // Phase 3: persist all validated records and active selection.
    for (const entry of staged) {
      await persistence.save(toSessionId, entry);
    }
    if (sourceActiveId !== null && carriedIds.has(sourceActiveId)) {
      await persistence.saveActive(toSessionId, sourceActiveId);
    }
    return carriedIds.size;
  };

  return {
    create,
    get,
    list,
    update,
    setLifecycle,
    select,
    getActive,
    submitCandidate,
    publishCandidate,
    getCandidate,
    hasPublishedOperation,
    carryOverSession,
  };
}

/**
 * Binds workspace writes to one Session and the runtime's ownership fence.
 * Reads remain direct. A caller cannot use the bound store for another
 * Session.
 */
export function createFencedWorkingContextStore(
  store: WorkingContextStore,
  sessionId: SessionId,
  fence: WorkspaceFence
): WorkingContextStore {
  if (!isRecord(store)) {
    throw invalidRequest("workspace store is invalid");
  }
  for (const method of [
    "create",
    "get",
    "list",
    "update",
    "setLifecycle",
    "select",
    "getActive",
    "submitCandidate",
    "publishCandidate",
    "getCandidate",
    "hasPublishedOperation",
  ] as const) {
    if (typeof store[method] !== "function") {
      throw invalidRequest(`workspace store.${method} must be a function`);
    }
  }
  assertSessionId(sessionId);
  if (typeof fence !== "function") {
    throw invalidRequest("workspace fence must be a function");
  }
  const assertOwned = (value: SessionId): void => {
    if (value !== sessionId) {
      throw invalidRequest(
        "workspace store is bound to a different Session"
      );
    }
  };
  const sessionOf = (value: unknown): SessionId => {
    if (!isRecord(value) || !isNonEmptyString(value.sessionId)) {
      throw invalidRequest("workspace input is invalid");
    }
    return value.sessionId;
  };
  return {
    async create(input) {
      assertOwned(sessionOf(input));
      return fence(() => store.create(input));
    },
    async get(requestedSessionId, workspaceId) {
      assertOwned(requestedSessionId);
      return store.get(requestedSessionId, workspaceId);
    },
    async list(requestedSessionId, options) {
      assertOwned(requestedSessionId);
      return store.list(requestedSessionId, options);
    },
    async update(input) {
      assertOwned(sessionOf(input));
      return fence(() => store.update(input));
    },
    async setLifecycle(input) {
      assertOwned(sessionOf(input));
      return fence(() => store.setLifecycle(input));
    },
    async select(requestedSessionId, workspaceId, options) {
      assertOwned(requestedSessionId);
      return fence(() => store.select(requestedSessionId, workspaceId, options));
    },
    async getActive(requestedSessionId) {
      assertOwned(requestedSessionId);
      return store.getActive(requestedSessionId);
    },
    async submitCandidate(input) {
      assertOwned(sessionOf(input));
      return fence(() => store.submitCandidate(input));
    },
    async publishCandidate(
      requestedSessionId,
      workspaceId,
      operationId,
      receipt
    ) {
      assertOwned(requestedSessionId);
      return fence(() =>
        store.publishCandidate(
          requestedSessionId,
          workspaceId,
          operationId,
          receipt
        )
      );
    },
    async getCandidate(requestedSessionId, workspaceId, operationId) {
      assertOwned(requestedSessionId);
      return store.getCandidate(
        requestedSessionId,
        workspaceId,
        operationId
      );
    },
    async hasPublishedOperation(requestedSessionId, workspaceId, operationId) {
      assertOwned(requestedSessionId);
      return store.hasPublishedOperation(
        requestedSessionId,
        workspaceId,
        operationId
      );
    },
  };
}

/** Check a proposed stage close against the same mutation rules before writing to its parent. */
export async function validateWorkingContextClose(
  stage: WorkingContext,
  close: UpdateWorkingContextInput,
  limits: WorkingContextLimits
): Promise<void> {
  const persistence = createInMemoryWorkingContextPersistence();
  await persistence.save(close.sessionId, { formatVersion: FORMAT_VERSION, workspace: stage, operations: [] });
  await createWorkingContextStore({ persistence, limits }).update(close);
}

export function createInMemoryWorkingContextPersistence(): WorkingContextPersistence {
  const records = new Map<
    string,
    Map<string, StoredWorkingContextRecord>
  >();
  const active = new Map<string, string>();
  return {
    async load(sessionId, workspaceId) {
      const record = records.get(sessionId)?.get(workspaceId);
      return record === undefined ? null : cloneRecord(record);
    },
    async save(sessionId, record) {
      let sessionRecords = records.get(sessionId);
      if (sessionRecords === undefined) {
        sessionRecords = new Map();
        records.set(sessionId, sessionRecords);
      }
      sessionRecords.set(
        record.workspace.workspaceId,
        cloneRecord(record)
      );
    },
    async listWorkspaceIds(sessionId) {
      return [...(records.get(sessionId)?.keys() ?? [])].sort();
    },
    async loadActive(sessionId) {
      return active.get(sessionId) ?? null;
    },
    async saveActive(sessionId, workspaceId) {
      if (workspaceId === null) {
        active.delete(sessionId);
      } else {
        active.set(sessionId, workspaceId);
      }
    },
  };
}

export interface FileWorkingContextPersistenceOptions {
  dataDir: string;
}

function safeSegment(
  value: string,
  label: string,
  pattern: RegExp
): string {
  if (!pattern.test(value) || value.includes("..")) {
    throw invalidRequest(`${label} is not a safe path segment`);
  }
  return value;
}

function isNotFound(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

export function createFileWorkingContextPersistence(
  options: FileWorkingContextPersistenceOptions
): WorkingContextPersistence {
  if (!isRecord(options) || !isNonEmptyString(options.dataDir)) {
    throw invalidRequest("file workspace persistence requires a dataDir");
  }
  const dataDir = options.dataDir;
  const sessionDir = (sessionId: SessionId): string =>
    join(
      dataDir,
      safeSegment(sessionId, "sessionId", SESSION_ID_PATTERN)
    );
  const workspacePath = (
    sessionId: SessionId,
    workspaceId: string
  ): string =>
    join(
      sessionDir(sessionId),
      `${safeSegment(workspaceId, "workspaceId", WORKSPACE_ID_PATTERN)}.json`
    );
  const activePath = (sessionId: SessionId): string =>
    join(sessionDir(sessionId), "active.json");

  const writeJson = async (
    path: string,
    value: unknown
  ): Promise<void> => {
    const temporary = `${path}.tmp-${randomUUID()}`;
    try {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, JSON.stringify(value), "utf8");
      await rename(temporary, path);
    } catch (error) {
      try {
        await unlink(temporary);
      } catch {
        // The temporary file may not exist.
      }
      throw new WorkingContextError(
        "storage_unavailable",
        `workspace write failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }
  };

  const readJson = async (path: string): Promise<unknown | null> => {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      if (error instanceof SyntaxError) {
        throw workspaceError(
          "workspace_corrupt",
          `workspace file is not valid JSON: ${path}`
        );
      }
      throw new WorkingContextError(
        "storage_unavailable",
        `workspace read failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }
  };

  return {
    async load(sessionId, workspaceId) {
      return readJson(workspacePath(sessionId, workspaceId));
    },
    async save(sessionId, record) {
      await writeJson(
        workspacePath(sessionId, record.workspace.workspaceId),
        record
      );
    },
    async listWorkspaceIds(sessionId) {
      try {
        const names = await readdir(sessionDir(sessionId));
        return names
          .filter(
            (name) =>
              name.endsWith(".json") && name !== "active.json"
          )
          .map((name) => name.slice(0, -".json".length))
          .sort();
      } catch (error) {
        if (isNotFound(error)) {
          return [];
        }
        throw new WorkingContextError(
          "storage_unavailable",
          `workspace list failed: ${errorMessage(error)}`,
          { cause: error }
        );
      }
    },
    async loadActive(sessionId) {
      const value = await readJson(activePath(sessionId));
      if (value === null) {
        return null;
      }
      if (
        !isRecord(value) ||
        value.formatVersion !== 1 ||
        !isNonEmptyString(value.workspaceId)
      ) {
        throw workspaceError(
          "workspace_corrupt",
          "active workspace record is invalid"
        );
      }
      return value.workspaceId;
    },
    async saveActive(sessionId, workspaceId) {
      if (workspaceId === null) {
        try {
          await unlink(activePath(sessionId));
        } catch (error) {
          if (!isNotFound(error)) {
            throw new WorkingContextError(
              "storage_unavailable",
              `active workspace clear failed: ${errorMessage(error)}`,
              { cause: error }
            );
          }
        }
        return;
      }
      await writeJson(activePath(sessionId), {
        formatVersion: 1,
        workspaceId,
      });
    },
  };
}
