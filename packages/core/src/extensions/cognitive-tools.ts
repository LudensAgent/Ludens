/**
 * `cognitive__analyze` tool.
 *
 * The tool accepts an explicit module selection, exact refs, a narrowing
 * budget and optional Agent-declared economic inputs. Its analysis port
 * resolves the refs, builds per-analysis modules and invokes the existing
 * registry/invocation path. It never selects goals, modules or extra reads.
 */

import type {
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  COGNITIVE_BUDGET_KEYS,
  DEFAULT_COGNITIVE_BUDGET,
  parseCognitiveBudget,
  type CognitiveBudget,
} from "@ludensagent/cognitive-resources/cognition";
import {
  COGNITIVE_PROJECT_SUBJECT_EXAMPLE,
  COGNITIVE_PROJECT_SUBJECT_HINT,
  type CognitiveAnalysisPort,
  type CognitiveAnalysisRequest,
  type CognitiveEconomicCandidateInput,
  type CognitiveStockTargetInput,
} from "@ludensagent/core/extensions/cognitive-analysis.ts";
import { isPlainObject } from "@ludensagent/core/protocol/guards.ts";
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
} from "@ludensagent/core/extensions/l5-tool-support.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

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

const MAX_ID = 128;
const MAX_TEXT = 512;
const MAX_TARGETS = 16;
const MAX_CANDIDATES = 8;
const MAX_DETAILS = 16;
const STR = { type: "string" } as const;
const NUM = { type: "number" } as const;
const STR_LIST = { type: "array", maxItems: MAX_DETAILS, items: STR } as const;
const targetFields = { id: STR, resourceId: STR, reserve: NUM, protected: NUM, unit: STR, note: STR };
const costFields = { resourceId: STR, amount: NUM, unit: STR, note: STR };
const quantityFields = { value: NUM, unit: STR };
const knownTimeFields = { status: { type: "string", enum: ["known"] }, ...quantityFields };
const unknownTimeFields = { status: { type: "string", enum: ["unknown"] }, reason: STR };

function objectSchema(properties: Record<string, unknown>, required: string[]) {
  return { type: "object", properties, required };
}

const resourceCostsSchema = {
  type: "array", maxItems: MAX_DETAILS,
  items: { ...objectSchema(costFields, ["resourceId"]), additionalProperties: false },
};
const timeCostSchema = {
  oneOf: [
    { ...objectSchema(knownTimeFields, ["status", "value", "unit"]), additionalProperties: false },
    { ...objectSchema(unknownTimeFields, ["status"]), additionalProperties: false },
  ],
};
const candidateFields = {
  id: STR, label: STR,
  resources: resourceCostsSchema, time: timeCostSchema,
  perAttemptResources: resourceCostsSchema, perAttemptTime: timeCostSchema,
  durability: STR,
  space: { ...objectSchema(quantityFields, ["value", "unit"]), additionalProperties: false },
  risks: STR_LIST, benefits: STR_LIST, displaces: STR_LIST, assumptions: STR_LIST, unknowns: STR_LIST,
};

function checkFields(value: Record<string, unknown>, fields: object, path: string) {
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key)) {
      const hint = fields === targetFields && (key === "quantity" || key === "amount") ? ' (use "reserve" for target quantity)' : "";
      throw new Error(`${path}.${key} is not supported${hint}`);
    }
  }
}

function readFields(value: unknown, fields: object, path: string) {
  if (!isPlainObject(value)) throw new Error(`${path} must be an object`);
  checkFields(value, fields, path);
  return value;
}

function readText(value: unknown, path: string, max: number) {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new Error(`${path} must contain nonblank text of at most ${max} characters`);
  }
  return value;
}

function optionalText(record: Record<string, unknown>, key: string, path: string, max = MAX_TEXT) {
  return record[key] === undefined ? {} : { [key]: readText(record[key], `${path}.${key}`, max) };
}

function amount(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${path} must be a finite, non-negative number`);
  }
  return value;
}

function entries<T>(value: unknown, path: string, max: number, read: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value) || value.length > max) {
    throw new Error(`${path} must be an array with at most ${max} entries`);
  }
  return Array.from(value, (item: unknown, i) => read(item, `${path}[${i}]`));
}

function unique(values: readonly string[], path: string) {
  if (new Set(values).size !== values.length) throw new Error(`${path} must use unique ids`);
}

function readStockTarget(value: unknown, path: string): CognitiveStockTargetInput {
  const target = readFields(value, targetFields, path);
  return {
    resourceId: readText(target.resourceId, `${path}.resourceId`, MAX_ID),
    reserve: amount(target.reserve, `${path}.reserve`),
    ...(target.protected === undefined ? {} : { protected: amount(target.protected, `${path}.protected`) }),
    ...optionalText(target, "id", path, MAX_ID),
    ...optionalText(target, "unit", path, MAX_ID),
    ...optionalText(target, "note", path),
  };
}

function readQuantity(record: Record<string, unknown>, path: string) {
  return {
    value: amount(record.value, `${path}.value`),
    unit: readText(record.unit, `${path}.unit`, MAX_ID),
  };
}

function readTime(value: unknown, path: string): NonNullable<CognitiveEconomicCandidateInput["time"]> {
  if (!isPlainObject(value)) throw new Error(`${path} must be an object`);
  if (value.status === "unknown") {
    checkFields(value, unknownTimeFields, path);
    return { status: "unknown", ...optionalText(value, "reason", path) };
  }
  if (value.status !== "known") throw new Error(`${path}.status must be known or unknown`);
  checkFields(value, knownTimeFields, path);
  return { status: "known", ...readQuantity(value, path) };
}

function readResourceCosts(value: unknown, path: string) {
  const resources = entries(value, path, MAX_DETAILS, (entry, field) => {
    const cost = readFields(entry, costFields, field);
    return {
      resourceId: readText(cost.resourceId, `${field}.resourceId`, MAX_ID),
      ...(cost.amount === undefined ? {} : { amount: amount(cost.amount, `${field}.amount`) }),
      ...optionalText(cost, "unit", field, MAX_ID),
      ...optionalText(cost, "note", field),
    };
  });
  unique(resources.map(cost => cost.resourceId), path);
  return resources;
}

function readCandidate(value: unknown, path: string): CognitiveEconomicCandidateInput {
  const candidate = readFields(value, candidateFields, path);
  const spacePath = `${path}.space`;
  const space = candidate.space === undefined ? undefined
    : readQuantity(readFields(candidate.space, quantityFields, spacePath), spacePath);
  const listFields = ["risks", "benefits", "displaces", "assumptions", "unknowns"] as const;
  const lists: Partial<Record<typeof listFields[number], string[]>> = {};
  for (const key of listFields) {
    if (candidate[key] === undefined) continue;
    const maxLength = key === "displaces" ? MAX_ID : MAX_TEXT;
    lists[key] = entries(candidate[key], `${path}.${key}`, MAX_DETAILS,
      (item, field) => readText(item, field, maxLength));
  }
  return {
    id: readText(candidate.id, `${path}.id`, MAX_ID),
    label: readText(candidate.label, `${path}.label`, MAX_TEXT),
    ...(candidate.resources === undefined ? {} : { resources: readResourceCosts(candidate.resources, `${path}.resources`) }),
    ...(candidate.time === undefined ? {} : { time: readTime(candidate.time, `${path}.time`) }),
    ...(candidate.perAttemptResources === undefined ? {} : {
      perAttemptResources: readResourceCosts(candidate.perAttemptResources, `${path}.perAttemptResources`),
    }),
    ...(candidate.perAttemptTime === undefined ? {} : { perAttemptTime: readTime(candidate.perAttemptTime, `${path}.perAttemptTime`) }),
    ...(space === undefined ? {} : { space }),
    ...optionalText(candidate, "durability", path),
    ...lists,
  };
}

function requestFromArgs(args: Record<string, unknown>): CognitiveAnalysisRequest {
  checkFields(args, ANALYZE_PARAMETERS.properties, "arguments");
  const operation = args.operation;
  if (operation !== "context" && operation !== "evaluate") {
    throw new Error("operation must be context or evaluate");
  }
  if (!Array.isArray(args.moduleIds) || args.moduleIds.length === 0) {
    throw new Error("moduleIds must be a non-empty array");
  }
  const moduleIds = args.moduleIds.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error(`moduleIds[${index}] must be a non-empty string`);
    }
    return entry;
  });
  const subject =
    args.subject === undefined
      ? undefined
      : (() => {
          if (
            !isRecord(args.subject) ||
            args.subject.kind !== "project" ||
            typeof args.subject.projectId !== "string" ||
            args.subject.projectId.trim().length === 0
          ) {
            throw new Error(COGNITIVE_PROJECT_SUBJECT_HINT);
          }
          checkFields(args.subject, ANALYZE_PARAMETERS.properties.subject.properties, "subject");
          return {
            kind: "project" as const,
            projectId: args.subject.projectId,
          };
        })();
  const stockTargets = args.stockTargets === undefined ? undefined :
    entries(args.stockTargets, "stockTargets", MAX_TARGETS, readStockTarget);
  if (stockTargets) {
    unique(stockTargets.map((target) => target.id ?? target.resourceId), "stockTargets");
    unique(stockTargets.map((target) => target.resourceId), "stockTargets.resourceId");
  }
  const candidates = args.candidates === undefined ? undefined :
    entries(args.candidates, "candidates", MAX_CANDIDATES, readCandidate);
  if (candidates) unique(candidates.map((candidate) => candidate.id), "candidates");
  const topic = args.topic === undefined && operation === "context" ? moduleIds.join(", ") : args.topic;
  return {
    operation,
    moduleIds,
    inputRefs: readRefs(args.inputRefs),
    ...(typeof topic === "string" ? { topic } : {}),
    ...(stockTargets === undefined ? {} : { stockTargets }),
    ...(candidates === undefined ? {} : { candidates }),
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
    COGNITIVE_BUDGET_KEYS.map((key) => [key, { type: "integer" }]),
  ),
  additionalProperties: false,
};

const ANALYZE_PARAMETERS = {
  type: "object",
  properties: {
    operation: { type: "string", enum: ["context", "evaluate"] },
    moduleIds: { type: "array", items: STR },
    inputRefs: {
      type: "array",
      items: objectSchema(
        { providerId: STR, resourceType: STR, resourceId: STR, revision: STR, contentHash: STR },
        ["providerId", "resourceType", "resourceId"],
      ),
    },
    stockTargets: {
      type: "array", maxItems: MAX_TARGETS,
      items: { ...objectSchema(targetFields, ["resourceId", "reserve"]), additionalProperties: false },
    },
    candidates: {
      type: "array", maxItems: MAX_CANDIDATES,
      items: { ...objectSchema(candidateFields, ["id", "label"]), additionalProperties: false },
    },
    topic: STR,
    projectId: STR,
    planId: STR,
    subject: {
      ...objectSchema({ kind: { type: "string", enum: ["project"] }, projectId: STR }, ["kind", "projectId"]),
      additionalProperties: false,
      examples: [COGNITIVE_PROJECT_SUBJECT_EXAMPLE],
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
        'Analyze live holdings/facilities with operation "context", moduleIds ["economics"]|["environment"], inputRefs [] (or exact refs with revision|contentHash; "evaluate" requires project subject). Optional stockTargets (max 16): [{resourceId,reserve,protected?,id?,unit?,note?}]. Optional candidates (max 8): [{id,label,resources?:[{resourceId,amount?,unit?,note?}],time?:{status:"known",value,unit}|{status:"unknown",reason?},perAttemptResources?,perAttemptTime?,durability?,space?:{value,unit},risks?,benefits?,displaces?,assumptions?,unknowns?}]. Per-attempt costs use the same formats as upfront costs.',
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
