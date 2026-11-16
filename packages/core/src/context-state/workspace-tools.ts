import type { RegisteredTool } from "@ludens/core/tools/types.ts";
import {
  completedToolResult,
  toolFailure,
} from "@ludens/core/context-state/tool-response.ts";
import {
  CONTEXT_MANAGEMENT_PACKAGE_ID,
  type WorkingContextConstraintInput,
  type WorkingContextFindingInput,
  type WorkingContextLimits,
  type WorkingContextStore,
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
      summary: { type: "string", maxLength: limits.maxSummaryChars },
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
        "Create, select, read, update, suspend, close, or list bounded task workspaces. Writes use expectedRevision for CAS; retries are idempotent by tool call id. Closing a workspace never completes a goal.",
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
              const summary = optionalString(args, "summary");
              const workspace = await store.create({
                sessionId: context.sessionId,
                ...(taskRef === undefined ? {} : { taskRef }),
                ...(summary === undefined ? {} : { summary }),
              });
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
            case "select": {
              const workspace = await store.select(
                context.sessionId,
                requiredString(args, "workspaceId")
              );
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
                workspace,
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
              const workspace = await store.setLifecycle({
                sessionId: context.sessionId,
                workspaceId,
                expectedRevision,
                operationId: context.toolCallId,
                lifecycle: operation === "suspend" ? "suspended" : "closed",
              });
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
        "context__workspace manages task workspaces.",
        "create starts a workspace and selects it; taskRef is optional.",
        "select switches the active workspace; read with workspaceId inspects one, or omit workspaceId for the active workspace.",
        "update requires workspaceId and expectedRevision. Add findings, constraints, uncertainties, conflicts, pending queries, or references. The tool call id is the idempotency key.",
        "suspend removes a workspace from the current set but keeps it readable. close makes it read-only. Neither action completes a task.",
        "context__commit stages structured findings and constraints with evidence ranges and coverage. It returns accepted_pending_commit; publication happens after the tool result is persisted.",
        "Artifact evidence must have been read with context__read in this Session. releaseCandidates require a full read. A revision_conflict means another update won; read the current revision and retry.",
      ].join("\n"),
      documents: [],
    },
    documents: [],
  };
}
