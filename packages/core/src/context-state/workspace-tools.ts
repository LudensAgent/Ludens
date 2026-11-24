import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import {
  completedToolResult,
  toolFailure,
} from "@ludens/core/context-state/tool-response.ts";
import {
  CONTEXT_MANAGEMENT_PACKAGE_ID,
  type WorkingContext,
  type WorkingContextAnchorInput,
  type WorkingContextChecklistOp,
  type WorkingContextConstraintInput,
  type WorkingContextDetourInput,
  type WorkingContextFindingInput,
  type WorkingContextHorizon,
  type WorkingContextLimits,
  type WorkingContextMilestoneInput,
  type WorkingContextMilestoneOp,
  type WorkingContextNeedInput,
  type WorkingContextStore,
  type WorkingContextSwitchKind,
} from "@ludens/core/context-state/workspace-types.ts";
import { WorkingContextError } from "@ludens/core/context-state/workspace-errors.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludens/core/context-state/types.ts";
import type { ToolPackageInput } from "@ludens/core/tool-packages/types.ts";

export interface WorkspaceToolsOptions {
  readonly store: WorkingContextStore;
  readonly limits: WorkingContextLimits;
}

const WORKSPACE_ID_MAX_CHARS = 128;

function invalid(message: string): WorkingContextError {
  return new WorkingContextError("invalid_request", message);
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

function optionalConstraints(
  args: Record<string, unknown>,
  key: string
): WorkingContextConstraintInput[] | undefined {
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
    const text = record.text;
    if (typeof text !== "string" || text.length === 0) {
      throw invalid(`${key}[${index}].text is invalid`);
    }
    const evidenceRefs = optionalStringArray(record, "evidenceRefs");
    return {
      text,
      ...(evidenceRefs === undefined ? {} : { evidenceRefs }),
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
      const note = optionalString(rec, "note");
      return {
        op,
        id,
        ...(evidence === undefined ? {} : { evidence }),
        ...(note === undefined ? {} : { note }),
      };
    }
    if (op === "mark_blocked" || op === "reopen" || op === "drop") {
      const id = requiredString(rec, "id");
      const note = optionalString(rec, "note");
      return { op, id, ...(note === undefined ? {} : { note }) };
    }
    throw invalid(`${key}[${index}].op is invalid`);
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
    const note = optionalString(rec, "note");
    return { label, location, ...(note === undefined ? {} : { note }) };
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
    throw invalid(`${key}[${index}].op is invalid`);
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

function workspaceParameters(
  limits: WorkingContextLimits
): Record<string, unknown> {
  const stringArraySchema = (
    maxItems: number,
    maxLength: number
  ): Record<string, unknown> => ({
    type: "array",
    maxItems,
    items: { type: "string", maxLength },
  });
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
      workspaceId: {
        type: "string",
        maxLength: WORKSPACE_ID_MAX_CHARS,
      },
      taskRef: { type: "string", maxLength: limits.maxTaskRefChars },
      horizon: {
        type: "string",
        enum: ["project", "stage"],
        description:
          "Optional horizon scope: 'project' for a multi-stage long-horizon initiative with milestones (rendered compactly above active stages), or 'stage' for one current focused execution slice.",
      },
      parentWorkspaceId: {
        oneOf: [
          { type: "string", maxLength: WORKSPACE_ID_MAX_CHARS },
          { type: "null" },
        ],
        description:
          "Optional parent project workspaceId to keep the long-horizon project visible while working on a stage; pass null on update to unlink.",
      },
      select: {
        type: "boolean",
        description:
          "For create: defaults to true. Pass false when creating a background project workspace without switching away from your current active stage.",
      },
      reopen: {
        type: "boolean",
        description:
          "For select: when true, also reopens a suspended workspace to lifecycle 'open' in one step.",
      },
      summary: { type: "string", maxLength: limits.maxSummaryChars },
      goal: {
        type: "string",
        maxLength: 240,
        description:
          "One focused current-stage objective or project outcome (use horizon:'project' for a multi-stage initiative with milestones, or horizon:'stage' for one focused stage).",
      },
      exitCriterion: {
        type: "string",
        maxLength: 240,
        description:
          "Verifiable completion/exit condition for a stage workspace (required when creating a stage that switches away from an unfinished active stage).",
      },
      switchKind: {
        type: "string",
        enum: ["survival_urgent", "prerequisite", "blocked", "reprioritize"],
        description:
          "Categorized reason when switching away from an unfinished active stage via create/select/suspend.",
      },
      switchReason: {
        type: "string",
        maxLength: 240,
        description:
          "Brief explanation required when switching away from or suspending an unfinished active stage.",
      },
      milestones: {
        type: "array",
        maxItems: 12,
        description:
          "For create (typically horizon:'project'): ordered long-horizon milestones (strings or { title, successCriterion?, note? }).",
        items: {
          oneOf: [
            { type: "string", maxLength: 240 },
            {
              type: "object",
              properties: {
                title: { type: "string", maxLength: 240 },
                successCriterion: { type: "string", maxLength: 240 },
                note: { type: "string", maxLength: 240 },
              },
              required: ["title"],
              additionalProperties: false,
            },
          ],
        },
      },
      milestoneOps: {
        type: "array",
        maxItems: 12,
        description: "Incremental milestone updates (add, activate, mark_done, defer, drop).",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["add", "activate", "mark_done", "defer", "drop"],
            },
            id: { type: "string", maxLength: 32 },
            title: { type: "string", maxLength: 240 },
            successCriterion: { type: "string", maxLength: 240 },
            evidence: { type: "string", maxLength: 240 },
            note: { type: "string", maxLength: 240 },
          },
          required: ["op"],
          additionalProperties: false,
        },
      },
      checklist: {
        ...stringArraySchema(16, 240),
        description:
          "3-6 near-term verifiable steps for this single stage only; avoid packing later stages or unrelated projects into one workspace.",
      },
      currentMethod: { type: "string", maxLength: 240 },
      revisionReason: { type: "string", maxLength: 240 },
      checklistOps: {
        type: "array",
        maxItems: 16,
        description:
          "Incremental checklist updates for the current stage; when this stage finishes, close the workspace and create a new one instead of appending new stages here.",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: ["add", "mark_done", "mark_blocked", "reopen", "drop"],
            },
            id: { type: "string", maxLength: 32 },
            text: { type: "string", maxLength: 240 },
            evidence: { type: "string", maxLength: 240 },
            note: { type: "string", maxLength: 240 },
          },
          required: ["op"],
          additionalProperties: false,
        },
      },
      setDetour: {
        type: "object",
        properties: {
          reason: { type: "string", maxLength: 240 },
          resumeAnchorId: { type: "string", maxLength: 32 },
          note: { type: "string", maxLength: 240 },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      clearDetour: { type: "boolean" },
      anchors: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            label: { type: "string", maxLength: 80 },
            location: { type: "string", maxLength: 120 },
            note: { type: "string", maxLength: 240 },
          },
          required: ["label", "location"],
          additionalProperties: false,
        },
      },
      removeAnchorIds: stringArraySchema(12, 32),
      needs: {
        type: "array",
        maxItems: 12,
        items: {
          type: "object",
          properties: {
            resource: { type: "string", maxLength: 80 },
            quantity: { type: "number", exclusiveMinimum: 0 },
            note: { type: "string", maxLength: 240 },
          },
          required: ["resource", "quantity"],
          additionalProperties: false,
        },
      },
      expectedRevision: { type: "integer", minimum: 1 },
      lifecycle: { type: "string", enum: ["open", "suspended"] },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: limits.maxListItems,
      },
      addFindings: {
        type: "array",
        maxItems: limits.maxFindings,
        items: {
          type: "object",
          properties: {
            statement: {
              type: "string",
              maxLength: limits.maxStatementChars,
            },
            kind: { type: "string", enum: ["extracted", "inferred"] },
            evidenceRefs: stringArraySchema(
              limits.maxEvidenceRefs,
              limits.maxRefChars
            ),
            assumptions: stringArraySchema(
              limits.maxFindings,
              limits.maxStatementChars
            ),
            applicability: stringArraySchema(
              limits.maxFindings,
              limits.maxStatementChars
            ),
          },
          required: ["statement", "kind"],
          additionalProperties: false,
        },
      },
      addConstraints: {
        type: "array",
        maxItems: limits.maxConstraints,
        items: {
          type: "object",
          properties: {
            text: {
              type: "string",
              maxLength: limits.maxConstraintChars,
            },
            evidenceRefs: stringArraySchema(
              limits.maxEvidenceRefs,
              limits.maxRefChars
            ),
          },
          required: ["text"],
          additionalProperties: false,
        },
      },
      addUncertainties: stringArraySchema(
        limits.maxUncertainties,
        limits.maxStatementChars
      ),
      addConflicts: stringArraySchema(
        limits.maxConflicts,
        limits.maxStatementChars
      ),
      addPendingQueries: stringArraySchema(
        limits.maxPendingQueries,
        limits.maxStatementChars
      ),
      addDecisionRefs: stringArraySchema(
        limits.maxDecisionRefs,
        limits.maxRefChars
      ),
      addEvidenceRefs: stringArraySchema(
        limits.maxEvidenceRefs,
        limits.maxRefChars
      ),
      addArtifactRefs: stringArraySchema(
        limits.maxArtifactRefs,
        limits.maxRefChars
      ),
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
  readonly taskRef?: string;
  readonly goal?: string;
  readonly exitCriterion?: string;
  readonly switchKind?: WorkingContext["switchKind"];
  readonly switchReason?: string;
  readonly resumeWorkspaceId?: string;
  readonly milestoneIds?: readonly string[];
  readonly milestoneProgress?: string;
  readonly checklistIds?: readonly string[];
  readonly checklistProgress?: string;
  readonly anchorIds?: readonly string[];
  readonly detourActive?: boolean;
  readonly counts: {
    readonly findings: number;
    readonly constraints: number;
    readonly uncertainties: number;
  };
}

/**
 * Returns a compact write receipt instead of echoing the full WorkingContext
 * JSON into transcript history (the active workspace overview is rendered live
 * in the ephemeral tail on every call, and `operation: "read"` returns the
 * full document on demand).
 */
function workspaceWriteReceipt(
  operation: WorkspaceWriteReceipt["operation"],
  workspace: WorkingContext
): WorkspaceWriteReceipt {
  const milestones = workspace.milestones ?? [];
  const activeMilestones = milestones.filter((item) => item.status !== "dropped");
  const doneMilestones = activeMilestones.filter((item) => item.status === "done").length;
  const checklist = workspace.checklist ?? [];
  const activeItems = checklist.filter((item) => item.status !== "dropped");
  const doneCount = activeItems.filter((item) => item.status === "done").length;
  const anchors = workspace.anchors ?? [];
  return {
    ok: true,
    operation,
    workspaceId: workspace.workspaceId,
    revision: workspace.revision,
    lifecycle: workspace.lifecycle,
    ...(workspace.horizon === undefined ? {} : { horizon: workspace.horizon }),
    ...(workspace.parentWorkspaceId === undefined
      ? {}
      : { parentWorkspaceId: workspace.parentWorkspaceId }),
    ...(workspace.taskRef === undefined ? {} : { taskRef: workspace.taskRef }),
    ...(workspace.goal === undefined ? {} : { goal: workspace.goal }),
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
    ...(milestones.length === 0
      ? {}
      : {
          milestoneIds: milestones.map((item) => item.id),
          milestoneProgress: `${doneMilestones}/${activeMilestones.length} done`,
        }),
    ...(checklist.length === 0
      ? {}
      : {
          checklistIds: checklist.map((item) => item.id),
          checklistProgress: `${doneCount}/${activeItems.length} done`,
        }),
    ...(anchors.length === 0
      ? {}
      : { anchorIds: anchors.map((anchor) => anchor.id) }),
    ...(workspace.detour === undefined ? {} : { detourActive: true }),
    counts: {
      findings: workspace.findings.length,
      constraints: workspace.constraints.length,
      uncertainties: workspace.uncertainties.length,
    },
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
  const limits = options.limits;
  return [
    {
      name: CONTEXT_STATE_TOOL_NAMES.workspace,
      description:
        "Create, select, read, update, suspend, close, or list bounded task workspaces. Scope each workspace to one focused current-stage objective or project rather than a whole-run roadmap; close it when that stage finishes and create the next. Writes use expectedRevision for CAS; retries are idempotent by tool call id. Closing a workspace never completes a goal.",
      parameters: workspaceParameters(limits),
      category: "memory",
      executionMode: "immediate",
      sideEffect: "session",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      metadata: { contextState: "workspace" },
      handler: async (args, context) => {
        try {
          const operation = requiredString(args, "operation");
          switch (operation) {
            case "create": {
              const taskRef = optionalString(args, "taskRef");
              const horizon = optionalHorizon(args, "horizon");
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
              const currentMethod = optionalString(args, "currentMethod");
              const anchors = optionalAnchors(args, "anchors");
              const needs = optionalNeeds(args, "needs");
              const workspace = await store.create({
                sessionId: context.sessionId,
                ...(taskRef === undefined ? {} : { taskRef }),
                ...(horizon === undefined ? {} : { horizon }),
                ...(parentWorkspaceId === undefined
                  ? {}
                  : { parentWorkspaceId }),
                ...(select === undefined ? {} : { select }),
                ...(summary === undefined ? {} : { summary }),
                ...(goal === undefined ? {} : { goal }),
                ...(exitCriterion === undefined ? {} : { exitCriterion }),
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(milestones === undefined ? {} : { milestones }),
                ...(checklist === undefined ? {} : { checklist }),
                ...(currentMethod === undefined ? {} : { currentMethod }),
                ...(anchors === undefined ? {} : { anchors }),
                ...(needs === undefined ? {} : { needs }),
              });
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
                    ? "no active workspace is selected"
                    : `workspace ${workspaceId} does not exist`
                );
              }
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspace,
                {
                  operation,
                  workspaceId: workspace.workspaceId,
                  revision: workspace.revision,
                }
              );
            }
            case "update": {
              const workspaceId = requiredString(args, "workspaceId");
              const expectedRevision = optionalPositiveInteger(
                args,
                "expectedRevision"
              );
              if (expectedRevision === undefined) {
                throw invalid("expectedRevision is required");
              }
              const summary = optionalString(args, "summary");
              const parentWorkspaceId =
                args.parentWorkspaceId === undefined
                  ? undefined
                  : args.parentWorkspaceId === null
                    ? null
                    : requiredString(args, "parentWorkspaceId");
              const goal = optionalString(args, "goal");
              const exitCriterion = optionalString(args, "exitCriterion");
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const currentMethod = optionalString(args, "currentMethod");
              const revisionReason = optionalString(args, "revisionReason");
              const milestoneOps = optionalMilestoneOps(args, "milestoneOps");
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
                lifecycle !== "suspended"
              ) {
                throw invalid("lifecycle must be open or suspended");
              }
              const addFindings = optionalFindings(args, "addFindings");
              const addConstraints = optionalConstraints(
                args,
                "addConstraints"
              );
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
                exitCriterion !== undefined ||
                switchKind !== undefined ||
                switchReason !== undefined ||
                currentMethod !== undefined ||
                milestoneOps !== undefined ||
                checklistOps !== undefined ||
                setDetour !== undefined ||
                clearDetour === true ||
                addAnchors !== undefined ||
                removeAnchorIds !== undefined ||
                setNeeds !== undefined ||
                lifecycle !== undefined ||
                addFindings !== undefined ||
                addConstraints !== undefined ||
                addUncertainties !== undefined ||
                addConflicts !== undefined ||
                addPendingQueries !== undefined ||
                addDecisionRefs !== undefined ||
                addEvidenceRefs !== undefined ||
                addArtifactRefs !== undefined;
              if (!hasChange) {
                throw invalid("update requires at least one change");
              }
              const workspace = await store.update({
                sessionId: context.sessionId,
                workspaceId,
                expectedRevision,
                operationId: context.toolCallId,
                ...(summary === undefined ? {} : { summary }),
                ...(parentWorkspaceId === undefined
                  ? {}
                  : { parentWorkspaceId }),
                ...(goal === undefined ? {} : { goal }),
                ...(exitCriterion === undefined ? {} : { exitCriterion }),
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(currentMethod === undefined ? {} : { currentMethod }),
                ...(revisionReason === undefined ? {} : { revisionReason }),
                ...(milestoneOps === undefined ? {} : { milestoneOps }),
                ...(checklistOps === undefined ? {} : { checklistOps }),
                ...(setDetour === undefined ? {} : { setDetour }),
                ...(clearDetour === undefined ? {} : { clearDetour }),
                ...(addAnchors === undefined ? {} : { addAnchors }),
                ...(removeAnchorIds === undefined ? {} : { removeAnchorIds }),
                ...(setNeeds === undefined ? {} : { setNeeds }),
                ...(lifecycle === undefined ? {} : { lifecycle }),
                ...(addFindings === undefined ? {} : { addFindings }),
                ...(addConstraints === undefined
                  ? {}
                  : { addConstraints }),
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
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt("update", workspace),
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
              const expectedRevision = optionalPositiveInteger(
                args,
                "expectedRevision"
              );
              if (expectedRevision === undefined) {
                throw invalid("expectedRevision is required");
              }
              const switchKind = optionalSwitchKind(args, "switchKind");
              const switchReason = optionalString(args, "switchReason");
              const revisionReason = optionalString(args, "revisionReason");
              const workspace = await store.setLifecycle({
                sessionId: context.sessionId,
                workspaceId,
                expectedRevision,
                operationId: context.toolCallId,
                lifecycle: operation === "suspend" ? "suspended" : "closed",
                ...(switchKind === undefined ? {} : { switchKind }),
                ...(switchReason === undefined ? {} : { switchReason }),
                ...(revisionReason === undefined ? {} : { revisionReason }),
              });
              return completedToolResult(
                CONTEXT_STATE_TOOL_NAMES.workspace,
                workspaceWriteReceipt(operation, workspace),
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
              throw invalid(`unknown workspace operation: ${operation}`);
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
export function createContextManagementPackage(): ToolPackageInput {
  return {
    manifest: {
      id: CONTEXT_MANAGEMENT_PACKAGE_ID,
      version: "1.0.0",
      title: "Context management",
      description:
        "Create, select, read, and version a bounded task workspace.",
      tags: ["context", "workspace"],
      toolNames: [
        CONTEXT_STATE_TOOL_NAMES.workspace,
        CONTEXT_STATE_TOOL_NAMES.commit,
      ],
      quickGuide: [
        "context__workspace manages persistent task workspaces whose long-horizon project header, active stage goal, milestones/checklist, detour, anchors, needs, constraints, and findings stay visible in the ephemeral runtime tail without breaking prompt prefix cache.",
        "Dual-horizon planning: use horizon:'project' with milestones for a multi-stage initiative (pinned as a compact header above active stages), and scope each stage workspace to one focused current-stage objective or project slice (linked via parentWorkspaceId) with 3-6 near-term verifiable checklist outcomes; close the workspace when that stage finishes and advance the project milestone.",
        "update requires workspaceId and expectedRevision. Use milestoneOps (add, activate, mark_done, defer, drop) and checklistOps (add, mark_done with evidence, mark_blocked, reopen, drop) for incremental progress instead of rewriting the plan. Changing goal with unfinished items or dropping an unfinished item/milestone requires revisionReason.",
        "For brief (<5 min) single-step side-trips (resupply, repair, shelter), record anchors and use setDetour (with resumeAnchorId); clearDetour when resuming.",
        "For multi-step prerequisite or side stages, create a focused horizon:'stage' workspace with switchKind ('survival_urgent'|'prerequisite'|'blocked'|'reprioritize'), switchReason, and a verifiable exitCriterion — this automatically suspends your current unfinished stage (up to 3 suspended stages) and records resumeWorkspaceId so you can close the side stage when done and select the suspended stage (with reopen:true) to resume cleanly without losing progress.",
        "select switches the active workspace (pass reopen:true to reopen a suspended stage in one step); read inspects the full workspace; suspend/close change lifecycle without completing a goal. Switching away from an unfinished stage requires switchKind + switchReason; avoid rapid back-and-forth stage switching.",
        "context__commit stages structured findings and constraints with evidence ranges and coverage. A revision_conflict means another update won; read the current revision and retry.",
      ].join("\n"),
      documents: [],
    },
    documents: [],
  };
}
