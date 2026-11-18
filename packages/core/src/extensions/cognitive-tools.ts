/**
 * `cognitive__analyze` tool.
 *
 * The tool only accepts an explicit module selection, exact input refs and a
 * narrowing budget. It delegates to a composition-owned analysis port that
 * resolves the refs, builds per-analysis modules and invokes the existing
 * registry/invocation path. It never selects goals, modules or extra reads.
 */

import type {
  ResourceRef,
} from "@ludens/cognitive-resources/contracts";
import {
  COGNITIVE_BUDGET_KEYS,
  DEFAULT_COGNITIVE_BUDGET,
  parseCognitiveBudget,
  type CognitiveBudget,
} from "@ludens/cognitive-resources/cognition";
import type {
  CognitiveAnalysisPort,
  CognitiveAnalysisRequest,
} from "@ludens/core/extensions/cognitive-analysis.ts";
import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  L5_TOOL_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  isRecord,
  readResourceRefArgument,
  resolveSessionBinding,
} from "@ludens/core/extensions/l5-tool-support.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export const COGNITIVE_TOOL_NAMES = {
  analyze: "cognitive__analyze",
} as const;

/** Default serialized response bound for one analysis. */
export const DEFAULT_COGNITIVE_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
/** Hard ceiling a composition may configure. */
export const MAX_COGNITIVE_TOOL_RESPONSE_BYTES =
  L5_TOOL_MAX_RESPONSE_BYTES;

export interface CognitiveToolsOptions {
  readonly port: CognitiveAnalysisPort;
  /** Defaults to 32 KiB; never above 128 KiB. */
  readonly maxResponseBytes?: number;
  /**
   * Optional trusted Session binding. Omitted is a wildcard only for
   * non-session scopes; a session-scoped service/port requires an explicit
   * matching id and rejects an omitted or mismatched binding.
   */
  readonly sessionId?: string;
  readonly clock?: () => number;
}

function readBudget(value: unknown): CognitiveBudget | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new Error("budget must be an object");
  }
  // Strict parsing rejects unknown keys and hard-limit overruns; missing
  // fields take the registry default before the trusted ceiling narrows them.
  return parseCognitiveBudget(
    { ...DEFAULT_COGNITIVE_BUDGET, ...value },
    "budget",
  );
}

function readRefs(value: unknown): ResourceRef[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("inputRefs must be an array");
  }
  return value.map((entry, index) =>
    readResourceRefArgument(entry, `inputRefs[${index}]`, true),
  );
}

function requestFromArgs(args: Record<string, unknown>): CognitiveAnalysisRequest {
  const operation = args.operation;
  if (operation !== "context" && operation !== "evaluate") {
    throw new Error("operation must be context or evaluate");
  }
  if (!Array.isArray(args.moduleIds) || args.moduleIds.length === 0) {
    throw new Error("moduleIds must be a non-empty array");
  }
  const moduleIds = args.moduleIds.map((entry, index) => {
    if (typeof entry !== "string" || entry.length === 0) {
      throw new Error(`moduleIds[${index}] must be a non-empty string`);
    }
    return entry;
  });
  const subject =
    args.subject === undefined
      ? undefined
      : (() => {
          if (!isRecord(args.subject)) {
            throw new Error("subject must be an object");
          }
          if (
            args.subject.kind !== "project" ||
            typeof args.subject.projectId !== "string" ||
            args.subject.projectId.length === 0
          ) {
            throw new Error(
              "subject must be { kind: \"project\", projectId }",
            );
          }
          return {
            kind: "project" as const,
            projectId: args.subject.projectId,
          };
        })();
  return {
    operation,
    moduleIds,
    inputRefs: readRefs(args.inputRefs),
    ...(typeof args.topic === "string" ? { topic: args.topic } : {}),
    ...(typeof args.projectId === "string"
      ? { projectId: args.projectId }
      : {}),
    ...(typeof args.planId === "string" ? { planId: args.planId } : {}),
    ...(subject === undefined ? {} : { subject }),
    ...(args.budget === undefined ? {} : { budget: readBudget(args.budget) }),
  };
}

const BUDGET_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: Object.fromEntries(
    COGNITIVE_BUDGET_KEYS.map((key) => [
      key,
      { type: "integer", minimum: 0 },
    ]),
  ),
  additionalProperties: false,
};

const ANALYZE_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    operation: {
      type: "string",
      enum: ["context", "evaluate"],
    },
    moduleIds: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 200 },
      minItems: 1,
      maxItems: 4,
    },
    inputRefs: {
      type: "array",
      items: {
        type: "object",
        properties: {
          providerId: { type: "string", minLength: 1, maxLength: 500 },
          resourceType: { type: "string", minLength: 1, maxLength: 200 },
          resourceId: { type: "string", minLength: 1, maxLength: 500 },
          revision: { type: "string", minLength: 1, maxLength: 500 },
          contentHash: { type: "string", minLength: 1, maxLength: 500 },
        },
        description:
          "Each ref requires revision or contentHash; the handler rejects unanchored refs.",
        required: ["providerId", "resourceType", "resourceId"],
        additionalProperties: false,
      },
      maxItems: 32,
    },
    topic: { type: "string", minLength: 1, maxLength: 2_000 },
    projectId: { type: "string", maxLength: 200 },
    planId: { type: "string", maxLength: 200 },
    subject: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["project"] },
        projectId: { type: "string", minLength: 1, maxLength: 200 },
      },
      required: ["kind", "projectId"],
      additionalProperties: false,
    },
    budget: BUDGET_SCHEMA,
  },
  required: ["operation", "moduleIds"],
  additionalProperties: false,
};

export function createCognitiveTools(
  options: CognitiveToolsOptions,
): RegisteredTool[] {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? DEFAULT_COGNITIVE_TOOL_MAX_RESPONSE_BYTES,
  );
  const boundSessionId = resolveSessionBinding(
    options.port.scope,
    options.sessionId,
    "cognitive analysis tool",
  );

  async function handleAnalyze(
    args: Record<string, unknown>,
    context: ToolCallContext,
  ): Promise<ToolHandlerResult> {
    if (
      boundSessionId !== undefined &&
      context.sessionId !== boundSessionId
    ) {
      return {
        status: "failed",
        content:
          "Cognitive analysis is bound to another Session and cannot use its trusted scope",
        metadata: {
          toolName: COGNITIVE_TOOL_NAMES.analyze,
          errorCode: "cognitive_access_denied",
        },
      };
    }
    let request: CognitiveAnalysisRequest;
    try {
      const base = requestFromArgs(args);
      request = {
        ...base,
        signal: context.signal,
      };
    } catch (error) {
      return {
        status: "failed",
        content: `Cognitive analysis arguments are invalid: ${boundedMessage(errorMessage(error))}`,
        metadata: {
          toolName: COGNITIVE_TOOL_NAMES.analyze,
          errorCode: "invalid_arguments",
        },
      };
    }
    try {
      const result = await options.port.analyze(request);
      return boundedResponse(
        COGNITIVE_TOOL_NAMES.analyze,
        result,
        maxResponseBytes,
        {
          operation: result.operation,
          status: result.status,
          moduleCount: result.moduleIds.length,
          inputRefCount: result.inputRefs.length,
          retrievedRefCount: result.trace.retrievedRefs.length,
          completeness: result.diagnostics.completeness,
        },
      );
    } catch (error) {
      return failureResult(
        error,
        COGNITIVE_TOOL_NAMES.analyze,
        "Cognitive analysis",
      );
    }
  }

  return [
    {
      name: COGNITIVE_TOOL_NAMES.analyze,
      description:
        "Run an explicit cognitive context or project evaluation over selected modules and exact input refs. The caller chooses modules, refs and a narrowing budget; unselected resources/modules are not read or invoked.",
      parameters: ANALYZE_PARAMETERS,
      category: "cognition",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => handleAnalyze(args, context),
    },
  ];
}
