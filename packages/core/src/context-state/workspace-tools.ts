import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type { RegisteredTool, ToolCallContext } from "@ludensagent/core/tools/types.ts";
import {
  workspaceCarriedNeeds,
  type ResourceMetricCatalog,
  type WorkspaceRuntimeFacts,
} from "@ludensagent/core/context-state/workspace-overview.ts";
import {
  completedToolResult,
  toolFailure,
} from "@ludensagent/core/context-state/tool-response.ts";
import {
  CONTEXT_MANAGEMENT_PACKAGE_ID,
  MAX_PLAN_TEXT_CHARS,
  WORKING_CONTEXT_GOAL_KINDS,
  type WorkingContext,
  type WorkingContextAnchorInput,
  type WorkingContextChecklistOp,
  type WorkingContextDetourInput,
  type WorkingContextFindingInput,
  type WorkingContextGoalKind,
  type WorkingContextHorizon,
  type WorkingContextLimits,
  type WorkingContextMilestoneInput,
  type WorkingContextMilestoneOp,
  type WorkingContextNeedInput,
  type SetWorkingContextLifecycleInput,
  type UpdateWorkingContextInput,
  type WorkingContextStore,
  type WorkingContextSwitchKind,
} from "@ludensagent/core/context-state/workspace-types.ts";
import {
  assertChecklistDropReasonPlacement,
  parseApproachInput,
  PROJECT_APPROACH_ONLY,
  validateWorkingContextClose,
} from "@ludensagent/core/context-state/workspace-store.ts";
import { WorkingContextError } from "@ludensagent/core/context-state/workspace-errors.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import type { ToolPackageInput } from "@ludensagent/core/tool-packages/types.ts";

export interface WorkspacePromoteArchiveEvent {
  readonly sessionId: SessionId;
  readonly stageWorkspaceId: string;
  readonly parentWorkspaceId: string;
  readonly anchors: readonly WorkingContextAnchorInput[];
  readonly findings: readonly WorkingContextFindingInput[];
}

export interface WorkspaceToolsOptions {
  readonly store: WorkingContextStore;
  readonly limits: WorkingContextLimits;
  /** The same model call's resolved inventory, when available. */
  readonly currentFacts?: (context: ToolCallContext) => WorkspaceRuntimeFacts | undefined;
  /** Best-effort archive hook when durable anchors or findings are promoted to a project workspace. */
  readonly onPromoteToParent?: (event: WorkspacePromoteArchiveEvent) => Promise<void> | void;
  /** Optional adapter-declared aggregate resource metrics exposed in the `needs` schema. */
  readonly resourceMetrics?: ResourceMetricCatalog;
  /**
   * Optional composition policy predicate returning true when closing a stage
   * inside a `fast` Run should defer next-stage creation to the next Run so
   * strategic-boundary escalation to `deliberate` is not bypassed in-turn.
   */
  readonly deferSameRunStageCreate?: (context: ToolCallContext) => boolean;
  /**
   * Optional composition predicate returning true while a closed-stage or
   * stage-review deliberate planning boundary is still pending across Runs.
   */
  readonly hasPendingStageBoundary?: (context: ToolCallContext) => boolean;
  /**
   * Optional composition predicate returning true when abandoning an unfinished
   * stage inside a `fast` Run should defer to a `deliberate` review turn.
   */
  readonly deferFastUnfinishedStageClose?: (context: ToolCallContext) => boolean;
  /**
   * Optional composition hook invoked when a `fast`-mode stage close or create
   * is deferred so the next non-emergency turn escalates to `deliberate`.
   */
  readonly onFastStageBoundaryDeferred?: (
    context: ToolCallContext,
    kind: "close" | "create",
    workspaceId?: string
  ) => void;
}

const STAGE_BOUNDARY_DEFER_MESSAGE =
  "Stage closed in fast mode. End this turn without creating the next stage so the next turn automatically opens in deliberate mode with the project ledger for next-stage planning.";

const STAGE_PLANNING_DEFER_MESSAGE =
  "No active stage is open in fast mode. End this turn without creating the next stage so the next turn automatically opens in deliberate mode with the project ledger and current live state for next-stage planning.";

const STAGE_BOUNDARY_REPEAT_DEFER_MESSAGE =
  "Repeated stage creation in the same fast turn is blocked: stop calling context__workspace now and end this turn without further tool calls so the next turn opens in deliberate mode.";

const FAST_UNFINISHED_STAGE_CLOSE_DEFER_MESSAGE =
  "This stage still has unfinished checklist items in fast mode. End this turn without closing so the next turn automatically opens in deliberate mode with the full project ledger to decide whether to continue, adjust the method, suspend, or close.";

function unfinishedStageItems(
  previous: WorkingContext | null,
  checklistOps: readonly WorkingContextChecklistOp[] | undefined
) {
  if (
    previous === null ||
    previous.horizon !== "stage" ||
    previous.lifecycle !== "open" ||
    previous.checklist === undefined ||
    previous.checklist.length === 0
  ) {
    return;
  }
  const statuses = new Map(previous.checklist.map((item) => [item.id, item.status]));
  let addedPending = 0;
  const dropped: string[] = [];
  for (const op of checklistOps ?? []) {
    if (op.op === "add") {
      addedPending += 1;
      continue;
    }
    const existing = statuses.get(op.id);
    if (existing === undefined) continue;
    if (op.op === "activate") statuses.set(op.id, "active");
    else if (op.op === "mark_done") statuses.set(op.id, "done");
    else if (op.op === "mark_blocked") statuses.set(op.id, "blocked");
    else if (op.op === "reopen") statuses.set(op.id, "pending");
    else if (op.op === "drop") {
      if (existing !== "dropped" && existing !== "done") dropped.push(op.id);
      statuses.set(op.id, "dropped");
    }
  }
  const open = Array.from(statuses)
    .filter(([, status]) => status === "pending" || status === "active" || status === "blocked")
    .map(([id]) => id);
  if (addedPending || dropped.length || open.length) return { dropped, open, addedPending };
}

function invalid(
  message: string,
  details?: Record<string, unknown>
): WorkingContextError {
  return new WorkingContextError(
    "invalid_request",
    message,
    details === undefined ? undefined : { details }
  );
}

async function resolveExpectedRevision(
  store: WorkingContextStore,
  sessionId: SessionId,
  workspaceId: string,
  args: Record<string, unknown>
): Promise<number> {
  const expectedRevision = optionalPositiveInteger(args, "expectedRevision");
  if (expectedRevision !== undefined) {
    return expectedRevision;
  }
  const existing = await store.get(sessionId, workspaceId);
  if (existing !== null) {
    return existing.revision;
  }
  throw new WorkingContextError("workspace_not_found", `workspace "${workspaceId}" not found`);
}

function requiredString(
  args: Record<string, unknown>,
  key: string
): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(`${key} must be a non-empty string`);
  }
  return value;
}

function optionalString(
  args: Record<string, unknown>,
  key: string
): string | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw invalid(`${key} must be a string`);
  }
  return value;
}

function optionalPositiveInteger(
  args: Record<string, unknown>,
  key: string
): number | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw invalid(`${key} must be a positive integer`);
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

function optionalFindings(
  args: Record<string, unknown>,
  key: string
): WorkingContextFindingInput[] | undefined {
  const value = args[key];
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalid(`${key} must be an array`);
  }
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be an object`);
    }
    const record = candidate as Record<string, unknown>;
    const statement = record.statement;
    const kind = record.kind;
    if (typeof statement !== "string" || statement.length === 0) {
      throw invalid(`${key}[${index}].statement is invalid`);
    }
    if (kind !== "extracted" && kind !== "inferred") {
      throw invalid(`${key}[${index}].kind is invalid`);
    }
    const evidenceRefs = optionalStringArray(record, "evidenceRefs");
    const assumptions = optionalStringArray(record, "assumptions");
    const applicability = optionalStringArray(record, "applicability");
    return {
      statement,
      kind,
      ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
      ...(assumptions === undefined ? {} : { assumptions }),
      ...(applicability === undefined ? {} : { applicability }),
    };
  });
}

function optionalChecklistOps(
  args: Record<string, unknown>,
  key: string
): WorkingContextChecklistOp[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(`${key} must be a non-empty array`);
  }
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be an object`);
    }
    const rec = candidate as Record<string, unknown>;
    const op = rec.op;
    if (op === "add") {
      const text = requiredString(rec, "text");
      const note = optionalString(rec, "note");
      return { op, text, ...(note === undefined ? {} : { note }) };
    }
    if (op === "mark_done") {
      const id = requiredString(rec, "id");
      const evidence = optionalString(rec, "evidence");
      const text = optionalString(rec, "text");
      const note = [...new Set([optionalString(rec, "note"), text].filter(value => value !== undefined))].join(" / ") || undefined;
      return {
        op,
        id,
        ...(evidence === undefined ? {} : { evidence }),
        ...(note === undefined ? {} : { note }),
      };
    }
    if (op === "activate" || op === "mark_blocked" || op === "reopen" || op === "drop") {
      const id = requiredString(rec, "id");
      const note = optionalString(rec, "note");
      if (op === "drop") assertChecklistDropReasonPlacement(rec, index);
      // Only the store can compare an echoed description with the current item.
      const text = op === "activate" ? optionalString(rec, "text") : undefined;
      return { op, id, ...(note === undefined ? {} : { note }), ...(text === undefined ? {} : { text }) };
    }
    throw invalid(
      `${key}[${index}].op is invalid (got "${String(op)}"; expected one of: add, activate, mark_done, mark_blocked, reopen, drop)`
    );
  });
}

function optionalDetour(
  args: Record<string, unknown>,
  key: string
): WorkingContextDetourInput | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalid(`${key} must be an object`);
  }
  const rec = value as Record<string, unknown>;
  const reason = requiredString(rec, "reason");
  const resumeAnchorId = optionalString(rec, "resumeAnchorId");
  const note = optionalString(rec, "note");
  return {
    reason,
    ...(resumeAnchorId === undefined ? {} : { resumeAnchorId }),
    ...(note === undefined ? {} : { note }),
  };
}

function optionalAnchors(
  args: Record<string, unknown>,
  key: string
): WorkingContextAnchorInput[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid(`${key} must be an array`);
  }
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be an object`);
    }
    const rec = candidate as Record<string, unknown>;
    const label = requiredString(rec, "label");
    const location = requiredString(rec, "location");
    const space = optionalString(rec, "space");
    const note = optionalString(rec, "note");
    return {
      label,
      location,
      ...(space === undefined ? {} : { space }),
      ...(note === undefined ? {} : { note }),
    };
  });
}

function optionalHorizon(
  args: Record<string, unknown>,
  key: string
): WorkingContextHorizon | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (value !== "project" && value !== "stage") {
    throw invalid(`${key} must be project or stage`);
  }
  return value;
}

function optionalSwitchKind(
  args: Record<string, unknown>,
  key: string
): WorkingContextSwitchKind | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (
    value !== "survival_urgent" &&
    value !== "prerequisite" &&
    value !== "blocked" &&
    value !== "reprioritize"
  ) {
    throw invalid(
      `${key} must be survival_urgent, prerequisite, blocked, or reprioritize`
    );
  }
  return value;
}

function optionalMilestones(
  args: Record<string, unknown>,
  key: string
): Array<string | WorkingContextMilestoneInput> | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid(`${key} must be an array`);
  }
  return value.map((candidate, index) => {
    if (typeof candidate === "string") {
      if (candidate.length === 0) {
        throw invalid(`${key}[${index}] must be a non-empty string`);
      }
      return candidate;
    }
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be a string or object`);
    }
    const rec = candidate as Record<string, unknown>;
    const title = requiredString(rec, "title");
    const successCriterion = optionalString(rec, "successCriterion");
    const note = optionalString(rec, "note");
    return {
      title,
      ...(successCriterion === undefined ? {} : { successCriterion }),
      ...(note === undefined ? {} : { note }),
    };
  });
}

function optionalMilestoneOps(
  args: Record<string, unknown>,
  key: string
): WorkingContextMilestoneOp[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw invalid(`${key} must be a non-empty array`);
  }
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be an object`);
    }
    const rec = candidate as Record<string, unknown>;
    const op = rec.op;
    if (op === "add") {
      const title = requiredString(rec, "title");
      const successCriterion = optionalString(rec, "successCriterion");
      const note = optionalString(rec, "note");
      return {
        op,
        title,
        ...(successCriterion === undefined ? {} : { successCriterion }),
        ...(note === undefined ? {} : { note }),
      };
    }
    if (op === "mark_done") {
      const id = requiredString(rec, "id");
      const evidence = optionalString(rec, "evidence");
      const note = optionalString(rec, "note");
      return {
        op,
        id,
        ...(evidence === undefined ? {} : { evidence }),
        ...(note === undefined ? {} : { note }),
      };
    }
    if (op === "activate" || op === "defer" || op === "drop") {
      const id = requiredString(rec, "id");
      const note = optionalString(rec, "note");
      return { op, id, ...(note === undefined ? {} : { note }) };
    }
    throw invalid(
      `${key}[${index}].op is invalid (got "${String(op)}"; expected one of: add, activate, mark_done, defer, drop)`
    );
  });
}

function optionalNeeds(
  args: Record<string, unknown>,
  key: string
): WorkingContextNeedInput[] | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw invalid(`${key} must be an array`);
  }
  return value.map((candidate, index) => {
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      Array.isArray(candidate)
    ) {
      throw invalid(`${key}[${index}] must be an object`);
    }
    const rec = candidate as Record<string, unknown>;
    const resource = requiredString(rec, "resource");
    const quantity = rec.quantity;
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity <= 0) {
      throw invalid(`${key}[${index}].quantity must be a positive finite number`);
    }
    const note = optionalString(rec, "note");
    return { resource, quantity, ...(note === undefined ? {} : { note }) };
  });
}

/**
 * Preflight the stage against the store's close rules, then write the parent first.
 * If the closing write fails, the same call ID replays the parent update before retrying the stage.
 */
async function reconcileCloseParent(
  { store, limits, onPromoteToParent }: WorkspaceToolsOptions,
  close: UpdateWorkingContextInput,
  args: Record<string, unknown>
): Promise<WorkingContext | undefined> {
  const milestoneOps = optionalMilestoneOps(args, "milestoneOps");
  const promote = args.promoteToParent;
  if (promote !== undefined && typeof promote !== "boolean") {
    throw invalid("promoteToParent must be a boolean");
  }
  const anchors = optionalAnchors(args, "anchors") ?? optionalAnchors(args, "addAnchors");
  const removeAnchorIds = optionalStringArray(args, "removeAnchorIds");
  const addFindings = optionalFindings(args, "addFindings");
  const removeFindingIds = optionalStringArray(args, "removeFindingIds");
  const removeConstraintIds = optionalStringArray(args, "removeConstraintIds");
  if (
    !promote &&
    (anchors !== undefined ||
      removeAnchorIds !== undefined ||
      addFindings !== undefined ||
      removeFindingIds !== undefined ||
      removeConstraintIds !== undefined)
  ) {
    throw invalid(
      "close requires promoteToParent: true for anchors, removeAnchorIds, addFindings, removeFindingIds or removeConstraintIds"
    );
  }

  const stage = await store.get(close.sessionId, close.workspaceId);
  const linked = stage?.horizon === "stage" && stage.parentWorkspaceId !== undefined
    ? await store.get(close.sessionId, stage.parentWorkspaceId) : null;
  const parent = linked?.horizon === "project" && linked.lifecycle === "open" ? linked : undefined;
  if (!promote && milestoneOps === undefined) return parent;
  if (stage?.lifecycle === "closed" && await store.hasPublishedOperation(close.sessionId, close.workspaceId, close.operationId)) {
    return parent;
  }
  if (!stage || !parent) {
    throw invalid("milestoneOps and promoteToParent on close require a stage linked to an open project parentWorkspaceId");
  }

  let promotedAnchors = anchors;
  if (promote && anchors === undefined) {
    promotedAnchors = stage.anchors
      ?.filter(anchor => !parent.anchors?.some(existing =>
        existing.label.trim() === anchor.label.trim() &&
        existing.location.trim() === anchor.location.trim() &&
        (existing.space?.trim() ?? "") === (anchor.space?.trim() ?? "")
      ))
      .map(({ label, location, space, note }) => ({
        label,
        location,
        ...(space === undefined ? {} : { space }),
        ...(note === undefined ? {} : { note }),
      }));
  }
  if (
    !milestoneOps &&
    !promotedAnchors?.length &&
    removeAnchorIds === undefined &&
    !addFindings?.length &&
    removeFindingIds === undefined &&
    removeConstraintIds === undefined
  ) {
    return parent;
  }

  await validateWorkingContextClose(stage, close, limits);
  const updatedParent = await store.update({
    sessionId: close.sessionId, workspaceId: parent.workspaceId, expectedRevision: parent.revision,
    operationId: `${close.operationId}:parent`,
    ...(milestoneOps ? { milestoneOps, revisionReason: close.revisionReason } : {}),
    ...(promotedAnchors?.length ? { addAnchors: promotedAnchors } : {}),
    ...(removeAnchorIds !== undefined ? { removeAnchorIds } : {}),
    ...(addFindings?.length ? { addFindings } : {}),
    ...(removeFindingIds !== undefined ? { removeFindingIds } : {}),
    ...(removeConstraintIds !== undefined ? { removeConstraintIds } : {}),
  });
  if (
    onPromoteToParent !== undefined &&
    ((promotedAnchors?.length ?? 0) > 0 || (addFindings?.length ?? 0) > 0)
  ) {
    await Promise.resolve(
      onPromoteToParent({
        sessionId: close.sessionId,
        stageWorkspaceId: stage.workspaceId,
        parentWorkspaceId: parent.workspaceId,
        anchors: promotedAnchors ?? [],
        findings: addFindings ?? [],
      })
    ).catch(() => undefined);
  }
  return updatedParent;
}

function formatNeedResourceDescription(
  resourceMetrics?: ResourceMetricCatalog
): string | undefined {
  if (resourceMetrics === undefined) return undefined;
  const entries = Object.entries(resourceMetrics)
    .filter(([key]) => key.trim().length > 0)
    .map(([key, def]) => {
      const unit = def.unit?.trim();
      return unit ? `${key} (unit: ${unit})` : key;
    });
  if (entries.length === 0) return undefined;
  return `Exact item ID, or one of the aggregate resource metric keys: ${entries.join(", ")}.`;
}

function workspaceParameters(resourceMetrics?: ResourceMetricCatalog): Record<string, unknown> {
  const stringArraySchema: Record<string, unknown> = {
    type: "array",
    items: { type: "string" },
  };
  const anchors = {
    type: "array",
    items: {
      type: "object",
      properties: {
        label: { type: "string" },
        location: { type: "string" },
        space: {
          type: "string",
          description:
            "Coordinate space, dimension, realm, or map zone for location when the world has multiple spaces.",
        },
        note: { type: "string" },
      },
      required: ["label", "location"],
    },
  };
  const planText = { type: "string", minLength: 1, maxLength: MAX_PLAN_TEXT_CHARS };
  const approach = {
    type: "object",
    properties: {
      summary: planText,
      targetMilestoneId: { type: "string", description: "A non-dropped milestone on this project." },
      expectedStages: { type: "integer", minimum: 1 },
      revisitWhen: planText,
    },
    required: ["summary"],
    additionalProperties: false,
  };
  return {
    type: "object",
    properties: {
      operation: {
        type: "string",
        enum: [
          "create",
          "select",
          "read",
          "update",
          "suspend",
          "close",
          "list",
        ],
      },
      workspaceId: { type: "string" },
      draftOnly: { type: "boolean", description: "read saved project draft (unexecuted)." },
      clearDraft: { type: "boolean", description: "update to discard the project draft." },
      taskRef: { type: "string" },
      horizon: {
        type: "string",
        enum: ["project", "stage"],
      },
      parentMilestoneId: { type: "string", maxLength: 80 },
      agendaItemId: { type: "string", maxLength: 80 },
      parentWorkspaceId: {
        oneOf: [{ type: "string" }, { type: "null" }],
      },
      select: { type: "boolean" },
      activateFirst: { type: "boolean", description: "Activate chk_1 on create (default for stages)." },
      reopen: { type: "boolean" },
      summary: { type: "string" },
      goal: {
        type: "string",
        description:
          "Bounded current-stage objective or project milestone goal.",
      },
      goalKind: {
        enum: [...WORKING_CONTEXT_GOAL_KINDS, null],
        description: "Optional mutually exclusive stage activity kind (exploration, gathering, construction, production, combat, general) selecting one runtime ledger: use exploration for discovering unknown regions, landmarks, structures, or routes; use gathering (with needs) when prospecting for or harvesting raw materials, even at new sites.",
      },
      exitCriterion: { type: "string" },
      approach: { ...approach, description: "Create only, horizon:'project'." },
      setApproach: { oneOf: [approach, { type: "null" }], description: "Update horizon:'project' only. Null clears." },
      reaffirmApproach: { type: "boolean", description: "Timestamp reaffirmation on horizon:'project' only." },
      switchKind: {
        type: "string",
        enum: ["survival_urgent", "prerequisite", "blocked", "reprioritize"],
      },
      switchReason: planText,
      milestones: {
        type: "array",
        items: {
          oneOf: [
            { type: "string" },
            {
              type: "object",
              properties: {
                title: { type: "string" },
                successCriterion: { type: "string" },
                note: { type: "string" },
              },
              required: ["title"],
            },
          ],
        },
      },
      milestoneOps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["add", "activate", "mark_done", "defer", "drop"],
            },
            id: { type: "string" },
            title: { type: "string" },
            successCriterion: { type: "string" },
            evidence: { type: "string" },
            note: { type: "string" },
          },
          required: ["op"],
        },
      },
      checklist: {
        ...stringArraySchema,
        description:
          "3-6 verifiable steps for this single stage only.",
      },
      currentMethod: {
        ...planText,
        description: `Concise active method (<= ${MAX_PLAN_TEXT_CHARS} chars).`,
      },
      revisionReason: planText,
      checklistOps: {
        type: "array",
        description:
          "Activate to focus. No update op. Revise via drop + add with revisionReason. To switch, close the workspace and create a new one. mark_done takes id, evidence for observations and note/text for reports.",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["add", "activate", "mark_done", "mark_blocked", "reopen", "drop"],
            },
            id: { type: "string" },
            text: { type: "string" },
            evidence: { type: "string" },
            note: { type: "string" },
          },
          required: ["op"],
        },
      },
      setDetour: {
        type: "object",
        properties: {
          reason: { type: "string" },
          resumeAnchorId: { type: "string" },
          note: { type: "string" },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      clearDetour: { type: "boolean" },
      anchors,
      addAnchors: anchors,
      promoteToParent: { type: "boolean" },
      removeAnchorIds: {
        type: "array",
        minItems: 1,
        items: { type: "string", minLength: 1 },
        description:
          "Retire disproven anchors on update or parent promotion on close. Unknown IDs ignored.",
      },
      needs: {
        type: "array",
        description: "Stage gathering/preparation or project standing reserve resource and target quantity, compared with carried and stored holdings.",
        items: {
          type: "object",
          properties: {
            resource: {
              type: "string",
              ...(formatNeedResourceDescription(resourceMetrics) === undefined
                ? {}
                : { description: formatNeedResourceDescription(resourceMetrics) }),
            },
            quantity: { type: "number" },
            note: { type: "string" },
          },
          required: ["resource", "quantity"],
        },
      },
      expectedRevision: { type: "integer" },
      lifecycle: { type: "string", enum: ["open", "suspended", "closed"] },
      limit: { type: "integer" },
      findingQuery: { type: "string", minLength: 1, description: "Read history by ID, text, reference, assumption or applicability. Newest first." },
      findingPage: { type: "integer", minimum: 1, description: "findingQuery page from 1, limit defaults to 3." },
      addFindings: {
        type: "array",
        description: "Record observations, hazards and failed conditions. Avoid self-imposed bans.",
        items: {
          type: "object",
          properties: {
            statement: { type: "string" },
            kind: { type: "string", enum: ["extracted", "inferred"] },
            evidenceRefs: stringArraySchema,
            assumptions: stringArraySchema,
            applicability: stringArraySchema,
          },
          required: ["statement", "kind"],
        },
      },
      removeFindingIds: {
        type: "array",
        minItems: 1,
        items: { type: "string", minLength: 1 },
        description:
          "Retire disproven findings on update or parent promotion on close. Unknown IDs ignored.",
      },
      removeConstraintIds: {
        type: "array", minItems: 1, items: { type: "string", minLength: 1 },
        description: "Remove constraints on update or parent promotion on close. Unknown IDs ignored.",
      },
      addUncertainties: stringArraySchema,
      addConflicts: stringArraySchema,
      addPendingQueries: stringArraySchema,
      addDecisionRefs: stringArraySchema,
      addEvidenceRefs: stringArraySchema,
      addArtifactRefs: stringArraySchema,
    },
    required: ["operation"],
    additionalProperties: false,
  };
}

interface WorkspaceWriteReceipt {
  readonly ok: true;
  readonly operation: "create" | "select" | "update" | "suspend" | "close";
  readonly workspaceId: string;
  readonly revision: number;
  readonly lifecycle: WorkingContext["lifecycle"];
  readonly horizon?: WorkingContext["horizon"];
  readonly parentWorkspaceId?: string;
  readonly parentMilestoneId?: string;
  readonly agendaItemId?: string;
  readonly taskRef?: string;
  readonly goal?: string;
  readonly goalKind?: WorkingContext["goalKind"];
  readonly exitCriterion?: string;
  readonly switchKind?: WorkingContext["switchKind"];
  readonly switchReason?: string;
  readonly resumeWorkspaceId?: string;
  readonly milestoneIds?: readonly string[];
  readonly milestoneProgress?: string;
  readonly checklistIds?: readonly string[];
  readonly checklistProgress?: string;
  readonly completionBasis?: string;
  readonly anchorIds?: readonly string[];
  readonly detourActive?: boolean;
  readonly declaredNeeds?: { resource: string; quantity: number }[];
  readonly needsNote?: string;
  readonly parentProject?: {
    readonly workspaceId: string;
    readonly revision: number;
    readonly milestoneProgress?: string;
    readonly unfinishedMilestones?: readonly string[];
  };
  readonly counts: {
    readonly findings: number;
    readonly constraints: number;
    readonly uncertainties: number;
  };
  readonly nextTurnEscalation?: "deliberate";
  readonly nextStepHint?: string;
}

/**
 * Returns a compact write receipt instead of echoing the full WorkingContext
 * JSON into transcript history (the active workspace overview is rendered live
 * in the ephemeral tail on every call, and `operation: "read"` returns the
 * full document on demand).
 */
function workspaceWriteReceipt(
  operation: WorkspaceWriteReceipt["operation"],
  workspace: WorkingContext,
  completion?: { currentFacts?: WorkspaceRuntimeFacts },
  parent?: WorkingContext,
  stageBoundaryDeferral = false
): WorkspaceWriteReceipt {
  const milestones = workspace.milestones ?? [];
  const activeMilestones = milestones.filter((item) => item.status !== "dropped");
  const doneMilestones = activeMilestones.filter((item) => item.status === "done").length;
  const checklist = workspace.checklist ?? [];
  const activeItems = checklist.filter((item) => item.status !== "dropped");
  const doneCount = activeItems.filter((item) => item.status === "done").length;
  const anchors = workspace.anchors ?? [];
  const parentMilestones = parent?.milestones?.filter(item => item.status !== "dropped") ?? [];
  const unfinished = parentMilestones.filter(item => item.status !== "done");
  return {
    ok: true,
    operation,
    workspaceId: workspace.workspaceId,
    revision: workspace.revision,
    lifecycle: workspace.lifecycle,
    ...(completion || workspace.lifecycle === "closed" ? {
      completionBasis: "Agent report only. Goal attainment not verified by workspace.",
    } : {}),
    ...(completion && workspace.needs?.length ? {
      declaredNeeds: workspace.needs.map(({ resource, quantity }) => ({ resource, quantity })),
      needsNote: workspaceCarriedNeeds(workspace, completion.currentFacts)?.shortfallNote ??
        "Compare these targets with observed or reported carried quantities in the workspace overview.",
    } : {}),
    ...(workspace.horizon === undefined ? {} : { horizon: workspace.horizon }),
    ...(workspace.parentMilestoneId === undefined ? {} : { parentMilestoneId: workspace.parentMilestoneId }),
    ...(workspace.agendaItemId === undefined ? {} : { agendaItemId: workspace.agendaItemId }),
    ...(workspace.parentWorkspaceId === undefined
      ? {}
      : { parentWorkspaceId: workspace.parentWorkspaceId }),
    ...(workspace.taskRef === undefined ? {} : { taskRef: workspace.taskRef }),
    ...(workspace.goal === undefined ? {} : { goal: workspace.goal }),
    ...(workspace.goalKind === undefined ? {} : { goalKind: workspace.goalKind }),
    ...(workspace.exitCriterion === undefined
      ? {}
      : { exitCriterion: workspace.exitCriterion }),
    ...(workspace.switchKind === undefined
      ? {}
      : { switchKind: workspace.switchKind }),
    ...(workspace.switchReason === undefined
      ? {}
      : { switchReason: workspace.switchReason }),
    ...(workspace.resumeWorkspaceId === undefined
      ? {}
      : { resumeWorkspaceId: workspace.resumeWorkspaceId }),
    ...(activeMilestones.length === 0
      ? {}
      : {
          milestoneIds: activeMilestones.map((item) => item.id),
          milestoneProgress: `${doneMilestones}/${activeMilestones.length} done`,
        }),
    ...(activeItems.length === 0
      ? {}
      : {
          checklistIds: activeItems.map((item) => item.id),
          checklistProgress: `${doneCount}/${activeItems.length} done`,
        }),
    ...(anchors.length === 0
      ? {}
      : { anchorIds: anchors.map((anchor) => anchor.id) }),
    ...(workspace.detour === undefined ? {} : { detourActive: true }),
    ...(parent ? { parentProject: {
      workspaceId: parent.workspaceId,
      revision: parent.revision,
      ...(parent.milestones?.length ? {
        milestoneProgress: `${parentMilestones.length - unfinished.length}/${parentMilestones.length} done`,
        unfinishedMilestones: unfinished.slice(0, 6).map(item => `${item.id}: ${item.title}`),
      } : {}),
    } } : {}),
    counts: {
      findings: workspace.findings.length,
      constraints: workspace.constraints.length,
      uncertainties: workspace.uncertainties.length,
    },
    ...(stageBoundaryDeferral
      ? {
          nextTurnEscalation: "deliberate" as const,
          nextStepHint: STAGE_BOUNDARY_DEFER_MESSAGE,
        }
      : {}),
  };
}

/**
 * Task-workspace management tool. It only performs the operation selected by
 * the Agent; it never chooses a task, writes long-term memory, or completes a
 * goal. Writes carry `session` side effects and require caller authorization.
 */
export function createWorkspaceTools(
  options: WorkspaceToolsOptions
): RegisteredTool[] {
  const store = options.store;
  let lastClosedStageRunId: string | undefined;
  let lastDeferredCreateRunId: string | undefined;
  let sameRunCreateDeferral: { runId: string; projects: Set<string> } | undefined;
  let lastDeferredClose:
    | { readonly workspaceId: string; readonly revision: number; readonly runId: string }
    | undefined;
  const resolveDraftProject = async (sessionId: SessionId, parentWorkspaceId?: string) => {
    const parent = parentWorkspaceId === undefined
      ? await store.getActive(sessionId)
      : await store.get(sessionId, parentWorkspaceId);
    if (parent?.horizon === "project" && parent.lifecycle === "open") return parent;
    if (parentWorkspaceId !== undefined) return;
    const projects = (await store.list(sessionId)).filter(item => item.horizon === "project" && item.lifecycle === "open");
    if (projects.length === 1) return store.get(sessionId, projects[0].workspaceId);
  };
  const throwCreateDeferral = async (
    context: ToolCallContext,
    initialMessage: string,
    proposal: Record<string, unknown> & { parentWorkspaceId?: string; goal?: string; summary?: string; checklist?: string[] }
  ): Promise<never> => {
    context.signal.throwIfAborted();
    const repeated = sameRunCreateDeferral?.runId === context.runId;
    if (!sameRunCreateDeferral || !repeated) {
      sameRunCreateDeferral = { runId: context.runId, projects: new Set() };
    }
    const { projects } = sameRunCreateDeferral;
    options.onFastStageBoundaryDeferred?.(context, "create");
    const project = await resolveDraftProject(context.sessionId, proposal.parentWorkspaceId);
    if (!project) {
      const reason = repeated ? STAGE_BOUNDARY_REPEAT_DEFER_MESSAGE : initialMessage;
      throw invalid(`${reason} Draft not saved. No unambiguous open project. Supply parentWorkspaceId on create.`);
    }
    if (projects.has(project.workspaceId)) {
      const state = project.lastDeferredStage ? "was preserved" : "was cleared and was not recreated";
      throw invalid(`${STAGE_BOUNDARY_REPEAT_DEFER_MESSAGE} The first draft for ${project.workspaceId} ${state}.`);
    }
    context.signal.throwIfAborted();
    const saved = await store.update({
      sessionId: context.sessionId, workspaceId: project.workspaceId, expectedRevision: project.revision,
      operationId: context.toolCallId,
      deferStage: {
        label: proposal.goal || proposal.summary || proposal.checklist?.[0] || "(untitled)",
        request: { operation: "create", ...proposal },
      },
    });
    projects.add(saved.workspaceId);
    throw invalid(`${initialMessage} Unexecuted draft stored on ${saved.workspaceId} rev ${saved.revision}. Review with operation:read, draftOnly:true.`, {
      workspaceId: saved.workspaceId, revision: saved.revision, draftSaved: true, stageCreated: false,
    });
  };
  const shouldDeferAfterStageClose = (context: ToolCallContext): boolean =>
    options.currentFacts?.(context)?.reasoningMode === "fast" &&
    options.deferSameRunStageCreate?.(context) === true;
  const checkFastUnfinishedStageClose = (
    context: ToolCallContext,
    previous: WorkingContext | null,
    checklistOps: readonly WorkingContextChecklistOp[] | undefined,
    switchKind: WorkingContextSwitchKind | undefined,
    revisionReason: string | undefined
  ): void => {
    if (
      switchKind === "survival_urgent" ||
      options.currentFacts?.(context)?.reasoningMode !== "fast" ||
      options.deferFastUnfinishedStageClose?.(context) !== true ||
      previous === null
    ) {
      return;
    }
    const remaining = unfinishedStageItems(previous, checklistOps);
    if (!remaining) return;
    const alreadyDeferredPriorRun =
      lastDeferredClose !== undefined &&
      lastDeferredClose.workspaceId === previous.workspaceId &&
      lastDeferredClose.revision === previous.revision &&
      lastDeferredClose.runId !== context.runId;
    if (alreadyDeferredPriorRun) return;
    lastDeferredClose = {
      workspaceId: previous.workspaceId,
      revision: previous.revision,
      runId: context.runId,
    };
    options.onFastStageBoundaryDeferred?.(context, "close", previous.workspaceId);
    const { dropped, open, addedPending } = remaining;
    const details = [
      dropped.length && `Requested drop ${dropped.join(", ")}${revisionReason?.trim() ? "" : " requires top-level revisionReason"}.`,
      open.length && `Still open after proposed changes: ${open.join(", ")}.`,
      addedPending && `New pending items: ${addedPending}.`,
      "No changes saved. Include checklistOps again if resubmitting.",
      FAST_UNFINISHED_STAGE_CLOSE_DEFER_MESSAGE,
    ];
    throw invalid(details.filter(Boolean).join(" "));
  };
  return [
    {
      name: CONTEXT_STATE_TOOL_NAMES.workspace,
      description:
        "Track long-horizon project milestones or a bounded execution stage. Activate to focus. Stage creation takes operation:create, horizon:stage and goal. Read fast-mode drafts on the project with draftOnly:true. Close accepts summary/checklistOps, plus milestoneOps or promoteToParent (anchors/addAnchors, removeAnchorIds, addFindings, removeFindingIds, removeConstraintIds) for an open parentWorkspaceId.",
      parameters: workspaceParameters(options.resourceMetrics),
      category: "memory",
      executionMode: "immediate",
      sideEffect: "session",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      metadata: { contextState: "workspace" },
      handler: async (args, context) => {
        try {
          if (options.currentFacts?.(context)?.reasoningMode === "deliberate") {
            lastDeferredCreateRunId = undefined;
            lastDeferredClose = undefined;
          }
          const rawOperation = args.operation;
          if (typeof rawOperation !== "string" || rawOperation.length === 0) {
            throw invalid(
              "operation is required; expected one of: create, select, read, update, suspend, close, list. Example: {\"operation\":\"create\",\"horizon\":\"stage\",\"goal\":\"...\"}"
            );
          }
          const operation = rawOperation;
          if ((args.findingQuery !== undefined || args.findingPage !== undefined) &&
              (operation !== "read" || args.draftOnly || !requiredString(args, "findingQuery").trim())) {
            throw invalid("Use operation:read with a nonblank findingQuery and optional findingPage, without draftOnly");
          }
          if (args.draftOnly !== undefined && (operation !== "read" || typeof args.draftOnly !== "boolean")) {
            throw invalid("draftOnly requires operation:read and a boolean value");
          }
          if (args.clearDraft !== undefined && (operation !== "update" || typeof args.clearDraft !== "boolean")) {
            throw invalid("clearDraft requires operation:update and a boolean value");
          }
          if (args.approach !== undefined && operation !== "create") {
            throw invalid("Use approach on create and setApproach on update.");
          }
          if ((args.setApproach !== undefined || args.reaffirmApproach !== undefined) && operation !== "update") {
            throw invalid("setApproach and reaffirmApproach require update");
          }
          if (args.constraints !== undefined || args.addConstraints !== undefined) {
            throw invalid(
              "Agent-authored workspace constraints are disabled; record hazards, preconditions, and setbacks as factual addFindings (or memory__record) instead. Use removeConstraintIds to retire legacy constraints."
            );
          }
          if (args.promoteToParent !== undefined && operation !== "close") {
            throw invalid("promoteToParent requires operation: close");
          }
          switch (operation) {
            case "create": {
              const taskRef = optionalString(args, "taskRef");
              const horizon = optionalHorizon(args, "horizon");
              if (args.approach !== undefined && horizon !== "project") throw invalid(PROJECT_APPROACH_ONLY);
              const parentWorkspaceId = optionalString(
                args,
                "parentWorkspaceId"
              );
              const select =
                args.select === undefined
                  ? undefined
                  : typeof args.select === "boolean"
                    ? args.select
                    : (() => {
                        throw invalid("select must be a boolean");
                      })();
              const summary = optionalString(args, "summary");
              const goal = optionalString(args, "goal");
              const exitCriterion = optionalString(args, "exitCriterion");
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const milestones = optionalMilestones(args, "milestones");
              const checklist = optionalStringArray(args, "checklist");
              const activateFirst = args.activateFirst;
              if (activateFirst !== undefined && typeof activateFirst !== "boolean") {
                throw invalid("activateFirst must be a boolean");
              }
              const parentMilestoneId = optionalString(args, "parentMilestoneId");
              const agendaItemId = optionalString(args, "agendaItemId");
              const currentMethod = optionalString(args, "currentMethod");
              const anchors = optionalAnchors(args, "anchors");
              const needs = optionalNeeds(args, "needs");
              const proposal = {
                ...(taskRef === undefined ? {} : { taskRef }),
                ...(horizon === undefined ? {} : { horizon }),
                ...(parentWorkspaceId === undefined
                  ? {}
                  : { parentWorkspaceId }),
                ...(select === undefined ? {} : { select }),
                ...(summary === undefined ? {} : { summary }),
                ...(goal === undefined ? {} : { goal }),
                ...(args.goalKind === undefined ? {} : { goalKind: args.goalKind as WorkingContextGoalKind }),
                ...(exitCriterion === undefined ? {} : { exitCriterion }),
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(milestones === undefined ? {} : { milestones }),
                ...(args.approach === undefined ? {} : { approach: parseApproachInput(args.approach) }),
                ...(checklist === undefined ? {} : { checklist }),
                ...(activateFirst === undefined ? {} : { activateFirst }),
                ...(parentMilestoneId === undefined ? {} : { parentMilestoneId }),
                ...(agendaItemId === undefined ? {} : { agendaItemId }),
                ...(currentMethod === undefined ? {} : { currentMethod }),
                ...(anchors === undefined ? {} : { anchors }),
                ...(needs === undefined ? {} : { needs }),
              };
              if (
                horizon !== "project" &&
                select !== false &&
                switchKind !== "survival_urgent" &&
                shouldDeferAfterStageClose(context)
              ) {
                if (
                  lastClosedStageRunId !== undefined &&
                  lastClosedStageRunId === context.runId
                ) {
                  return await throwCreateDeferral(context, STAGE_BOUNDARY_DEFER_MESSAGE, proposal);
                }
                const alreadyDeferredPriorRun =
                  lastDeferredCreateRunId !== undefined &&
                  lastDeferredCreateRunId !== context.runId;
                if (!alreadyDeferredPriorRun) {
                  if (options.hasPendingStageBoundary?.(context) === true) {
                    lastDeferredCreateRunId = context.runId;
                    return await throwCreateDeferral(context, STAGE_BOUNDARY_DEFER_MESSAGE, proposal);
                  }
                  if (options.onFastStageBoundaryDeferred !== undefined) {
                    const active = await store.getActive(context.sessionId);
                    const noOpenStage =
                      active === null ||
                      active.lifecycle !== "open" ||
                      active.horizon === "project";
                    if (noOpenStage) {
                      const hasOpenProject =
                        (active?.horizon === "project" && active.lifecycle === "open") ||
                        (await store.list(context.sessionId)).some(
                          (item) => item.horizon === "project" && item.lifecycle === "open"
                        );
                      if (hasOpenProject) {
                        lastDeferredCreateRunId = context.runId;
                        return await throwCreateDeferral(context, STAGE_PLANNING_DEFER_MESSAGE, proposal);
                      }
                    }
                  }
                }
              }
              // Resolve before create changes the active workspace, without assigning an implicit parent.
              const draftProject = horizon !== "project" && parentWorkspaceId === undefined
                ? await resolveDraftProject(context.sessionId)
                : undefined;
              const workspace = await store.create({ sessionId: context.sessionId, ...proposal });
              if (workspace.horizon !== "project" && workspace.lifecycle === "open") {
                lastDeferredCreateRunId = undefined;
                if (draftProject?.lastDeferredStage) {
                  await store.update({
                    sessionId: context.sessionId, workspaceId: draftProject.workspaceId, expectedRevision: draftProject.revision,
                    operationId: `clear-draft:${workspace.workspaceId}`, deferStage: null,
                  });
                }
              }
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt("create", workspace),
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "select": {
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const reopen =
                args.reopen === undefined
                  ? undefined
                  : typeof args.reopen === "boolean"
                    ? args.reopen
                    : (() => {
                        throw invalid("reopen must be a boolean");
                      })();
              const workspace = await store.select(
                context.sessionId,
                requiredString(args, "workspaceId"),
                switchKind === undefined &&
                  switchReason === undefined &&
                  reopen === undefined
                  ? undefined
                  : {
                      ...(switchKind === undefined ? {} : { switchKind }),
                      ...(switchReason === undefined ? {} : { switchReason }),
                      ...(reopen === undefined ? {} : { reopen }),
                    }
              );
              if (workspace.horizon !== "project" && workspace.lifecycle === "open") {
                lastDeferredCreateRunId = undefined;
              }
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt("select", workspace),
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "read": {
              const workspaceId = optionalString(args, "workspaceId");
              const workspace =
                workspaceId === undefined
                  ? await store.getActive(context.sessionId)
                  : await store.get(context.sessionId, workspaceId);
              if (workspace === null) {
                throw new WorkingContextError(
                  workspaceId === undefined
                    ? "no_active_workspace"
                    : "workspace_not_found",
                  workspaceId === undefined
                    ? "no active workspace is selected. Use operation:list, then operation:read with workspaceId."
                    : `workspace ${workspaceId} does not exist`
                );
              }
              if (args.findingQuery !== undefined) {
                const query = requiredString(args, "findingQuery").trim().toLowerCase();
                const findingPage = optionalPositiveInteger(args, "findingPage") ?? 1;
                const limit = optionalPositiveInteger(args, "limit") ?? 3;
                const start = (findingPage - 1) * limit;
                const matches = workspace.findings.filter(finding =>
                  finding.id.toLowerCase() === query ||
                  [finding.statement, ...finding.evidenceRefs, ...finding.assumptions ?? [], ...finding.applicability ?? []]
                    .some(field => field.toLowerCase().includes(query))
                ).reverse();
                const metadata = { operation, workspaceId: workspace.workspaceId, revision: workspace.revision };
                return completedToolResult(CONTEXT_STATE_TOOL_NAMES.workspace, {
                  ...metadata, basis: "Historical notes, not live observations. Source claims may be unverified.",
                  matches: matches.length, findingPage, limit, findings: matches.slice(start, start + limit),
                  ...(start + limit < matches.length ? { nextFindingPage: findingPage + 1 } : {}),
                }, metadata);
              }
              if (args.draftOnly && !workspace.lastDeferredStage) {
                throw invalid("No deferred draft here. Use operation:read with the project workspaceId and draftOnly:true.");
              }
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                args.draftOnly ? workspace.lastDeferredStage : workspace,
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "update": {
              const workspaceId = requiredString(args, "workspaceId");
              const expectedRevision = await resolveExpectedRevision(
                store,
                context.sessionId,
                workspaceId,
                args
              );
              const summary = optionalString(args, "summary");
              const parentWorkspaceId =
                args.parentWorkspaceId === undefined
                  ? undefined
                  : args.parentWorkspaceId === null
                    ? null
                    : requiredString(args, "parentWorkspaceId");
              const goal = optionalString(args, "goal");
              const goalKind = args.goalKind as UpdateWorkingContextInput["goalKind"];
              const exitCriterion = optionalString(args, "exitCriterion");
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const parentMilestoneId = optionalString(args, "parentMilestoneId");
              const agendaItemId = optionalString(args, "agendaItemId");
              const currentMethod = optionalString(args, "currentMethod");
              const revisionReason = optionalString(args, "revisionReason");
              const milestoneOps = optionalMilestoneOps(args, "milestoneOps");
              const setApproach = args.setApproach == null ? args.setApproach : parseApproachInput(args.setApproach);
              const reaffirmApproach = args.reaffirmApproach;
              if (reaffirmApproach !== undefined && typeof reaffirmApproach !== "boolean") {
                throw invalid("reaffirmApproach must be a boolean");
              }
              const checklistOps = optionalChecklistOps(args, "checklistOps");
              const setDetour = optionalDetour(args, "setDetour");
              const clearDetour =
                args.clearDetour === undefined
                  ? undefined
                  : typeof args.clearDetour === "boolean"
                    ? args.clearDetour
                    : (() => {
                        throw invalid("clearDetour must be a boolean");
                      })();
              const addAnchors =
                optionalAnchors(args, "anchors") ??
                optionalAnchors(args, "addAnchors");
              const removeAnchorIds = optionalStringArray(
                args,
                "removeAnchorIds"
              );
              const setNeeds =
                optionalNeeds(args, "needs") ??
                optionalNeeds(args, "setNeeds");
              const lifecycle = args.lifecycle;
              if (
                lifecycle !== undefined &&
                lifecycle !== "open" &&
                lifecycle !== "suspended" &&
                lifecycle !== "closed"
              ) {
                throw invalid("lifecycle must be open, suspended, or closed");
              }
              const addFindings = optionalFindings(args, "addFindings");
              const removeFindingIds = optionalStringArray(args, "removeFindingIds");
              const removeConstraintIds = optionalStringArray(args, "removeConstraintIds");
              const addUncertainties = optionalStringArray(
                args,
                "addUncertainties"
              );
              const addConflicts = optionalStringArray(args, "addConflicts");
              const addPendingQueries = optionalStringArray(
                args,
                "addPendingQueries"
              );
              const addDecisionRefs = optionalStringArray(
                args,
                "addDecisionRefs"
              );
              const addEvidenceRefs = optionalStringArray(
                args,
                "addEvidenceRefs"
              );
              const addArtifactRefs = optionalStringArray(
                args,
                "addArtifactRefs"
              );
              const hasChange =
                summary !== undefined ||
                parentWorkspaceId !== undefined ||
                goal !== undefined ||
                goalKind !== undefined ||
                exitCriterion !== undefined ||
                switchKind !== undefined ||
                switchReason !== undefined ||
                parentMilestoneId !== undefined || agendaItemId !== undefined ||
                currentMethod !== undefined ||
                milestoneOps !== undefined ||
                setApproach !== undefined || reaffirmApproach === true ||
                checklistOps !== undefined ||
                setDetour !== undefined ||
                clearDetour === true ||
                addAnchors !== undefined ||
                removeAnchorIds !== undefined ||
                setNeeds !== undefined ||
                lifecycle !== undefined ||
                addFindings !== undefined ||
                removeFindingIds !== undefined ||
                removeConstraintIds !== undefined ||
                addUncertainties !== undefined ||
                addConflicts !== undefined ||
                addPendingQueries !== undefined ||
                addDecisionRefs !== undefined ||
                addEvidenceRefs !== undefined ||
                args.clearDraft === true ||
                addArtifactRefs !== undefined;
              if (!hasChange) {
                throw invalid("update requires at least one change");
              }
              const markedDone = checklistOps?.some((op) => op.op === "mark_done") ||
                milestoneOps?.some((op) => op.op === "mark_done");
              const completion = markedDone ? { currentFacts: options.currentFacts?.(context) } : undefined;
              const previousForClose =
                lifecycle === "closed"
                  ? await store.get(context.sessionId, workspaceId)
                  : null;
              if (lifecycle === "closed") {
                checkFastUnfinishedStageClose(context, previousForClose, checklistOps, switchKind, revisionReason);
              }
              const workspace = await store.update({
                sessionId: context.sessionId,
                workspaceId,
                expectedRevision,
                operationId: context.toolCallId,
                ...(args.clearDraft === true ? { deferStage: null } : {}),
                ...(summary === undefined ? {} : { summary }),
                ...(parentWorkspaceId === undefined
                  ? {}
                  : { parentWorkspaceId }),
                ...(goal === undefined ? {} : { goal }),
                ...(goalKind === undefined ? {} : { goalKind }),
                ...(exitCriterion === undefined ? {} : { exitCriterion }),
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(parentMilestoneId === undefined ? {} : { parentMilestoneId }),
                ...(agendaItemId === undefined ? {} : { agendaItemId }),
                ...(currentMethod === undefined ? {} : { currentMethod }),
                ...(revisionReason === undefined ? {} : { revisionReason }),
                ...(milestoneOps === undefined ? {} : { milestoneOps }),
                ...(setApproach === undefined ? {} : { setApproach }),
                ...(reaffirmApproach === undefined ? {} : { reaffirmApproach }),
                ...(checklistOps === undefined ? {} : { checklistOps }),
                ...(setDetour === undefined ? {} : { setDetour }),
                ...(clearDetour === undefined ? {} : { clearDetour }),
                ...(addAnchors === undefined ? {} : { addAnchors }),
                ...(removeAnchorIds === undefined ? {} : { removeAnchorIds }),
                ...(setNeeds === undefined ? {} : { setNeeds }),
                ...(lifecycle === undefined ? {} : { lifecycle }),
                ...(addFindings === undefined ? {} : { addFindings }),
                ...(removeFindingIds === undefined ? {} : { removeFindingIds }),
                ...(removeConstraintIds === undefined ? {} : { removeConstraintIds }),
                ...(addUncertainties === undefined
                  ? {}
                  : { addUncertainties }),
                ...(addConflicts === undefined ? {} : { addConflicts }),
                ...(addPendingQueries === undefined
                  ? {}
                  : { addPendingQueries }),
                ...(addDecisionRefs === undefined
                  ? {}
                  : { addDecisionRefs }),
                ...(addEvidenceRefs === undefined
                  ? {}
                  : { addEvidenceRefs }),
                ...(addArtifactRefs === undefined
                  ? {}
                  : { addArtifactRefs }),
              });
              if (
                workspace.horizon === "project" &&
                options.onPromoteToParent !== undefined &&
                ((addAnchors?.length ?? 0) > 0 || (addFindings?.length ?? 0) > 0)
              ) {
                await Promise.resolve(
                  options.onPromoteToParent({
                    sessionId: context.sessionId,
                    stageWorkspaceId: workspace.workspaceId,
                    parentWorkspaceId: workspace.workspaceId,
                    anchors: addAnchors ?? [],
                    findings: addFindings ?? [],
                  })
                ).catch(() => undefined);
              }
              const transitionedStageToClosed =
                lifecycle === "closed" &&
                previousForClose?.lifecycle !== "closed" &&
                workspace.horizon === "stage" &&
                workspace.lifecycle === "closed";
              if (transitionedStageToClosed) {
                lastClosedStageRunId = context.runId;
              }
              const stageBoundaryDeferral =
                transitionedStageToClosed && shouldDeferAfterStageClose(context);
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt("update", workspace, completion, undefined, stageBoundaryDeferral),
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "suspend":
            case "close": {
              const workspaceId = requiredString(args, "workspaceId");
              const expectedRevision = await resolveExpectedRevision(
                store,
                context.sessionId,
                workspaceId,
                args
              );
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const revisionReason = optionalString(args, "revisionReason");
              const summary = operation === "close" ? optionalString(args, "summary") : undefined;
              const checklistOps = operation === "close" ? optionalChecklistOps(args, "checklistOps") : undefined;
              const completion = checklistOps?.some(op => op.op === "mark_done")
                ? { currentFacts: options.currentFacts?.(context) } : undefined;
              const transition: SetWorkingContextLifecycleInput = {
                sessionId: context.sessionId,
                workspaceId,
                expectedRevision,
                operationId: context.toolCallId,
                lifecycle: operation === "suspend" ? "suspended" : "closed",
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(revisionReason === undefined ? {} : { revisionReason }),
              };
              const close = { ...transition, summary, checklistOps };
              const previousForClose =
                operation === "close"
                  ? await store.get(context.sessionId, workspaceId)
                  : null;
              if (operation === "close") {
                checkFastUnfinishedStageClose(context, previousForClose, checklistOps, switchKind, revisionReason);
              }
              const parent = operation === "close" ? await reconcileCloseParent(options, close, args) : undefined;
              const workspace = summary !== undefined || checklistOps !== undefined
                ? await store.update(close)
                : await store.setLifecycle(transition);
              const transitionedStageToClosed =
                operation === "close" &&
                previousForClose?.lifecycle !== "closed" &&
                workspace.horizon === "stage" &&
                workspace.lifecycle === "closed";
              if (transitionedStageToClosed) {
                lastClosedStageRunId = context.runId;
              }
              const stageBoundaryDeferral =
                transitionedStageToClosed && shouldDeferAfterStageClose(context);
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt(operation, workspace, completion, parent, stageBoundaryDeferral),
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "list": {
              const limit = optionalPositiveInteger(args, "limit");
              const workspaces = await store.list(context.sessionId, {
                ...(limit === undefined ? {} : { limit }),
              });
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                { workspaces },
                { operation, count: workspaces.length }
              );
            }
            default:
              throw invalid(
                `unknown workspace operation "${operation}"; expected one of: create, select, read, update, suspend, close, list`
              );
          }
        } catch (error) {
          return toolFailure(error, {
            toolName: CONTEXT_STATE_TOOL_NAMES.workspace,
            failureLabel: "workspace request failed",
            cancelledMessage: "workspace request was cancelled",
          });
        }
      },
    },
  ];
}

/** Trusted composition package for the workspace management tool. */
export function createContextManagementPackage({ workspace = true, agenda = false } = {}): ToolPackageInput {
  return {
    manifest: {
      id: CONTEXT_MANAGEMENT_PACKAGE_ID,
      version: "1.0.0",
      title: "Context management",
      description:
        agenda ? "Manage staged work and future agenda items." : "Create, select, read, and version a bounded task workspace.",
      tags: ["context", "workspace"],
      toolNames: [
        ...(workspace ? [CONTEXT_STATE_TOOL_NAMES.workspace, CONTEXT_STATE_TOOL_NAMES.commit] : []),
        ...(agenda ? [CONTEXT_STATE_TOOL_NAMES.agenda] : []),
      ],
      quickGuide: [
        ...(agenda ? ["context__agenda records future stage goals, ideas, and open questions."] : []),
        ...(workspace ? [
          "context__workspace projects project/stage goals, milestones, checklist, detour, anchors, needs, and findings into runtime context.",
          "Horizons: horizon:'project' (select:false if background) holds milestones; horizon:'stage' (parentWorkspaceId, null to unlink) scopes a current-stage objective or project slice (3-6 steps or anchors) — close the workspace when that stage finishes.",
          "update takes workspaceId + expectedRevision; use milestoneOps/checklistOps (revisionReason to change goal or drop open items).",
          "Side work: anchors + setDetour/clearDetour for brief detours; multi-step prerequisites use a stage with switchKind, switchReason, exitCriterion (suspends <=3; reopen:true to resume).",
          "Leaving an unfinished stage needs switchKind + switchReason; in fast mode, non-urgent stage close/create defers to deliberate (end turn, do not retry).",
          "context__commit stages findings/constraints with read-verified evidence; on revision_conflict, read and retry.",
        ] : []),
      ].join("\n"),
      documents: [],
    },
    documents: [],
  };
}
