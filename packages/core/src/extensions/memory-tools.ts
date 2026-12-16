/**
 * `memory__record` tool.
 *
 * Allows the Agent to explicitly persist one bounded long-term memory entry
 * into the session's authorized `MemoryProvider`. Scope, actor, provenance
 * boundary, and online occurrence timestamp stay owned by composition; the
 * tool never reads unselected sources, creates goals, or mutates world state.
 */

import type {
  Confidence,
  Freshness,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  MEMORY_CLAIM_KINDS,
  MEMORY_RECORD_KINDS,
  type MemoryClaimKind,
  type MemoryExactRef,
  type MemoryProvider,
  type MemoryRecordKind,
  type MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";
import { decodeMemoryDocumentId } from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  L5_TOOL_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  readResourceRefArgument,
  resolveSessionBinding,
} from "@ludensagent/core/extensions/l5-tool-support.ts";
import {
  isDocumentHandle,
  type ToolHandleStore,
} from "@ludensagent/core/extensions/tool-projection.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

export const MEMORY_TOOL_NAMES = {
  record: "memory__record",
  retire: "memory__retire",
} as const;

export const DEFAULT_MEMORY_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_MEMORY_TOOL_RESPONSE_BYTES = L5_TOOL_MAX_RESPONSE_BYTES;
export const DEFAULT_VOLATILE_MEMORY_WINDOW_MS = 30 * 60_000;
export const DEFAULT_STAGE_MEMORY_WINDOW_MS = 6 * 60 * 60_000;

const MAX_CATEGORY_CHARS = 64;
const MAX_CONTENT_CHARS = 1_000;
const MAX_REASON_CHARS = 256;
const MAX_RELATED_IDS = 8;
const MAX_ID_CHARS = 128;
const CONFIDENCE_LEVELS = ["low", "medium", "high", "unknown"] as const;
const VOLATILITY_LEVELS = ["durable", "stage", "volatile"] as const;
type MemoryConfidenceInput = (typeof CONFIDENCE_LEVELS)[number];
type MemoryVolatilityInput = (typeof VOLATILITY_LEVELS)[number];

export interface MemoryToolsOptions {
  readonly provider: MemoryProvider;
  readonly scope: ResourceScope;
  readonly actorId?: string;
  /**
   * Optional trusted Session binding. Omitted is a wildcard only for
   * non-session scopes; a session-scoped provider requires an explicit
   * matching id and rejects an omitted or mismatched binding.
   */
  readonly sessionId?: string;
  /**
   * Optional Session handle store shared with `resource__query`, allowing
   * `supersedes` and `memory__retire` to accept short `doc_...` handles directly.
   */
  readonly handles?: Pick<ToolHandleStore, "resolveDocumentRef">;
  /** Freshness window in ms for `volatility: "volatile"`. Defaults to 30m. */
  readonly volatileWindowMs?: number;
  /** Safety freshness window in ms for `volatility: "stage"`. Defaults to 6h. */
  readonly stageWindowMs?: number;
  /** Optional resolver for the active stage workspace id when storing stage-scoped memories. */
  readonly resolveActiveStageId?: () => Promise<string | undefined> | string | undefined;
  readonly clock?: () => number;
  /** Defaults to 32 KiB; never above 128 KiB. */
  readonly maxResponseBytes?: number;
}

function isMemoryKind(value: unknown): value is MemoryRecordKind {
  return (
    typeof value === "string" &&
    MEMORY_RECORD_KINDS.includes(value as MemoryRecordKind)
  );
}

function isMemoryClaim(value: unknown): value is MemoryClaimKind {
  return (
    typeof value === "string" &&
    MEMORY_CLAIM_KINDS.includes(value as MemoryClaimKind)
  );
}

function isConfidenceInput(value: unknown): value is MemoryConfidenceInput {
  return (
    typeof value === "string" &&
    CONFIDENCE_LEVELS.includes(value as MemoryConfidenceInput)
  );
}

function isVolatilityInput(value: unknown): value is MemoryVolatilityInput {
  return (
    typeof value === "string" &&
    VOLATILITY_LEVELS.includes(value as MemoryVolatilityInput)
  );
}

function readBoundedString(
  value: unknown,
  label: string,
  maxChars: number,
): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (trimmed.length > maxChars) {
    throw new Error(`${label} must not exceed ${maxChars} characters`);
  }
  return trimmed;
}

function readOptionalIdList(
  value: unknown,
  label: string,
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  if (value.length > MAX_RELATED_IDS) {
    throw new Error(`${label} must not exceed ${MAX_RELATED_IDS} entries`);
  }
  return value.map((entry, index) =>
    readBoundedString(entry, `${label}[${index}]`, MAX_ID_CHARS),
  );
}

function toConfidence(value: MemoryConfidenceInput): Confidence {
  return value === "unknown"
    ? { kind: "unknown" }
    : { kind: "qualitative", level: value };
}

const ALLOWED_RECORD_KEYS = new Set([
  "kind",
  "claim",
  "category",
  "content",
  "confidence",
  "volatility",
  "relatedEntityIds",
  "relatedGoalIds",
  "supersedes",
  "idempotencyKey",
]);

function readOptionalSupersedes(
  value: unknown,
  options: MemoryToolsOptions,
  fieldName: "supersedes" | "target" = "supersedes",
): MemoryExactRef | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!isDocumentHandle(trimmed)) {
      throw new Error(
        `${fieldName} string must be a current memory handle (doc_...) from recalled [memory] Refs or resource__query, or an anchored memory ref object`,
      );
    }
    const resolved = options.handles?.resolveDocumentRef(trimmed);
    if (resolved === undefined) {
      throw new Error(
        `Unknown or expired memory handle ${trimmed}; query memory again via resource__query to obtain a current handle`,
      );
    }
    const expectedProviderId = options.provider.identity.providerId;
    if (resolved.providerId !== expectedProviderId) {
      throw new Error(
        `Handle ${trimmed} belongs to provider ${resolved.providerId}, not memory provider ${expectedProviderId}`,
      );
    }
    const resourceId = decodeMemoryDocumentId(resolved.documentId);
    if (resourceId === null) {
      throw new Error(`Handle ${trimmed} is not a memory record handle`);
    }
    if (resolved.version === undefined && resolved.contentHash === undefined) {
      throw new Error(
        `Handle ${trimmed} is missing an exact revision or contentHash anchor`,
      );
    }
    return {
      providerId: resolved.providerId,
      resourceType: "memory",
      resourceId,
      ...(resolved.version === undefined ? {} : { revision: resolved.version }),
      ...(resolved.contentHash === undefined
        ? {}
        : { contentHash: resolved.contentHash }),
    } as MemoryExactRef;
  }
  const ref = readResourceRefArgument(value, fieldName, true);
  if (ref.resourceType !== "memory") {
    throw new Error(`${fieldName}.resourceType must be memory`);
  }
  return ref as MemoryExactRef;
}

const RECORD_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: [...MEMORY_RECORD_KINDS],
      description:
        "experience (event), semantic (durable structure/mechanic/world fact), or procedural (technique/route).",
    },
    claim: {
      type: "string",
      enum: [...MEMORY_CLAIM_KINDS],
      description:
        "Epistemic status; use fact only for direct observations.",
    },
    category: {
      type: "string",
      description: "Short tag (e.g. economics, storage, route, hazard, lesson).",
    },
    content: {
      type: "string",
      description: "Concise memory text.",
    },
    confidence: {
      type: "string",
      enum: [...CONFIDENCE_LEVELS],
    },
    volatility: {
      type: "string",
      enum: [...VOLATILITY_LEVELS],
      description:
        "durable (long-term landmarks, topology, mechanics, hazard lessons), stage (working notes/route attempts tied to the active stage; auto-retired when the stage closes), or volatile (depletable outcrops, live counts, transient sightings; expires after 30m). Keep next-step plans in context__workspace rather than durable memory.",
    },
    relatedEntityIds: {
      type: "array",
      items: { type: "string" },
    },
    relatedGoalIds: {
      type: "array",
      items: { type: "string" },
    },
    supersedes: {
      oneOf: [
        { type: "string" },
        {
          type: "object",
          properties: {
            providerId: { type: "string" },
            resourceType: { type: "string", enum: ["memory"] },
            resourceId: { type: "string" },
            revision: { type: "string" },
            contentHash: { type: "string" },
          },
          required: ["providerId", "resourceType", "resourceId"],
          additionalProperties: false,
        },
      ],
      description:
        "Ref handle (doc_... from recalled [memory] Refs or resource__query) or anchored memory ref of an outdated memory to retire and replace.",
    },
    idempotencyKey: { type: "string" },
  },
  required: ["kind", "claim", "category", "content"],
  additionalProperties: false,
};

const ALLOWED_RETIRE_KEYS = new Set(["target", "reason"]);

const RETIRE_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    target: {
      oneOf: [
        { type: "string" },
        {
          type: "object",
          properties: {
            providerId: { type: "string" },
            resourceType: { type: "string", enum: ["memory"] },
            resourceId: { type: "string" },
            revision: { type: "string" },
            contentHash: { type: "string" },
          },
          required: ["providerId", "resourceType", "resourceId"],
          additionalProperties: false,
        },
      ],
      description:
        "Ref handle (doc_... from recalled [memory] Refs or resource__query) or anchored memory ref of an outdated, disproved, or superseded memory to soft-retire from active recall.",
    },
    reason: {
      type: "string",
      description:
        "Brief factual reason why this memory is outdated or disproved (stored for audit).",
    },
  },
  required: ["target", "reason"],
  additionalProperties: false,
};

function parseRecordArgs(
  args: Record<string, unknown>,
  options: MemoryToolsOptions,
  now: number,
  activeStageId?: string,
): MemoryWriteInput {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_RECORD_KEYS.has(key)) {
      throw new Error(`unsupported argument: ${key}`);
    }
  }
  if (!isMemoryKind(args.kind)) {
    throw new Error(
      `kind must be one of: ${MEMORY_RECORD_KINDS.join(", ")}`,
    );
  }
  if (!isMemoryClaim(args.claim)) {
    throw new Error(
      `claim must be one of: ${MEMORY_CLAIM_KINDS.join(", ")}`,
    );
  }
  const category = readBoundedString(
    args.category,
    "category",
    MAX_CATEGORY_CHARS,
  );
  const content = readBoundedString(
    args.content,
    "content",
    MAX_CONTENT_CHARS,
  );
  let confidence: Confidence | undefined;
  if (args.confidence !== undefined) {
    if (!isConfidenceInput(args.confidence)) {
      throw new Error(
        `confidence must be one of: ${CONFIDENCE_LEVELS.join(", ")}`,
      );
    }
    confidence = toConfidence(args.confidence);
  }
  let effectiveVolatility: MemoryVolatilityInput | undefined;
  if (args.volatility !== undefined) {
    if (!isVolatilityInput(args.volatility)) {
      throw new Error(
        `volatility must be one of: ${VOLATILITY_LEVELS.join(", ")}`,
      );
    }
    effectiveVolatility = args.volatility;
  } else if (args.claim === "hypothesis") {
    effectiveVolatility = activeStageId !== undefined ? "stage" : "volatile";
  }
  let freshness: Freshness | undefined;
  if (effectiveVolatility !== undefined) {
    const volatileWindowMs =
      options.volatileWindowMs ?? DEFAULT_VOLATILE_MEMORY_WINDOW_MS;
    const stageWindowMs =
      options.stageWindowMs ?? DEFAULT_STAGE_MEMORY_WINDOW_MS;
    freshness =
      effectiveVolatility === "volatile"
        ? {
            status: "recent",
            verifiedAt: now,
            validUntil: now + volatileWindowMs,
          }
        : effectiveVolatility === "stage"
          ? {
              status: "recent",
              verifiedAt: now,
              validUntil: now + stageWindowMs,
            }
          : { status: "recent", verifiedAt: now };
  }
  const relatedEntityIds = readOptionalIdList(
    args.relatedEntityIds,
    "relatedEntityIds",
  );
  const parsedGoalIds = readOptionalIdList(
    args.relatedGoalIds,
    "relatedGoalIds",
  );
  const relatedGoalIds =
    effectiveVolatility === "stage" && activeStageId !== undefined
      ? parsedGoalIds === undefined
        ? [activeStageId]
        : parsedGoalIds.includes(activeStageId)
          ? parsedGoalIds
          : [activeStageId, ...parsedGoalIds].slice(0, MAX_RELATED_IDS)
      : parsedGoalIds;
  const supersedes = readOptionalSupersedes(args.supersedes, options);
  const idempotencyKey =
    args.idempotencyKey === undefined
      ? undefined
      : readBoundedString(args.idempotencyKey, "idempotencyKey", MAX_ID_CHARS);

  // Never upgrade model inference into a direct observation; only explicit
  // fact records carry agent_experience provenance.
  const provenanceKind =
    args.claim === "fact" ? "agent_experience" : "model_inference";

  return {
    kind: args.kind,
    claim: args.claim,
    category,
    content,
    scope: options.scope,
    provenance: {
      kind: provenanceKind,
      recordedAt: now,
      ...(options.actorId === undefined ? {} : { actorId: options.actorId }),
      method: MEMORY_TOOL_NAMES.record,
    },
    occurredAt: now,
    ...(confidence === undefined ? {} : { confidence }),
    ...(freshness === undefined ? {} : { freshness }),
    ...(relatedEntityIds === undefined ? {} : { relatedEntityIds }),
    ...(relatedGoalIds === undefined ? {} : { relatedGoalIds }),
    ...(supersedes === undefined ? {} : { supersedes }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  };
}

export function createMemoryTools(
  options: MemoryToolsOptions,
): RegisteredTool[] {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? DEFAULT_MEMORY_TOOL_MAX_RESPONSE_BYTES,
  );
  const clock = options.clock ?? Date.now;
  const boundSessionId = resolveSessionBinding(
    options.scope,
    options.sessionId,
    "memory tools",
  );

  return [
    {
      name: MEMORY_TOOL_NAMES.record,
      description:
        "Persist one bounded long-term memory record (durable structure/route/mechanic/lesson, or snapshot marked volatility:'volatile') so it survives context compaction and restarts. Keep transient one-off resource outcrops or live stocks in the active workspace unless cross-session recall is needed; when a re-observation disproves an earlier recalled memory, pass its ref in supersedes to retire the stale claim. Query stored memories via resource__query.",
      parameters: RECORD_PARAMETERS,
      category: "memory",
      executionMode: "immediate",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: async (
        args: Record<string, unknown>,
        context: ToolCallContext,
      ): Promise<ToolHandlerResult> => {
        if (
          boundSessionId !== undefined &&
          context.sessionId !== boundSessionId
        ) {
          return {
            status: "failed",
            content:
              "Memory tool is bound to another Session and cannot use its trusted scope",
            metadata: {
              toolName: MEMORY_TOOL_NAMES.record,
              errorCode: "memory_access_denied",
            },
          };
        }
        if (context.signal.aborted) {
          return {
            status: "cancelled",
            content: "Memory write was cancelled",
            metadata: {
              toolName: MEMORY_TOOL_NAMES.record,
              errorCode: "cancelled",
            },
          };
        }
        let activeStageId: string | undefined;
        if (
          args.volatility === "stage" ||
          (args.volatility === undefined && args.claim === "hypothesis")
        ) {
          try {
            activeStageId = await options.resolveActiveStageId?.();
          } catch (error) {
            return failureResult(
              error,
              MEMORY_TOOL_NAMES.record,
              "Memory stage resolution",
            );
          }
        }
        let writeInput: MemoryWriteInput;
        try {
          writeInput = parseRecordArgs(args, options, clock(), activeStageId);
        } catch (error) {
          return {
            status: "failed",
            content: `Memory record arguments are invalid: ${boundedMessage(errorMessage(error))}`,
            metadata: {
              toolName: MEMORY_TOOL_NAMES.record,
              errorCode: "invalid_arguments",
            },
          };
        }
        try {
          const result = await options.provider.store(writeInput, {
            scope: options.scope,
            ...(options.actorId === undefined
              ? {}
              : { actorId: options.actorId }),
            signal: context.signal,
          });
          return boundedResponse(
            MEMORY_TOOL_NAMES.record,
            {
              ref: result.ref,
              recordedAt: result.recordedAt,
              ...(result.deduplicated === true ? { deduplicated: true } : {}),
            },
            maxResponseBytes,
            {
              resourceId: result.ref.resourceId,
              memoryKind: writeInput.kind,
              claim: writeInput.claim,
              category: writeInput.category,
            },
          );
        } catch (error) {
          return failureResult(
            error,
            MEMORY_TOOL_NAMES.record,
            "Memory write",
          );
        }
      },
    },
    {
      name: MEMORY_TOOL_NAMES.retire,
      description:
        "Soft-retire an outdated, disproved, or stale memory record by its doc_... handle (from resource__query) or anchored memory ref so it stops appearing in active recall. Use this instead of recording a placeholder when an earlier memory is no longer valid.",
      parameters: RETIRE_PARAMETERS,
      category: "memory",
      executionMode: "immediate",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: async (
        args: Record<string, unknown>,
        context: ToolCallContext,
      ): Promise<ToolHandlerResult> => {
        if (
          boundSessionId !== undefined &&
          context.sessionId !== boundSessionId
        ) {
          return {
            status: "failed",
            content:
              "Memory tool is bound to another Session and cannot use its trusted scope",
            metadata: {
              toolName: MEMORY_TOOL_NAMES.retire,
              errorCode: "memory_access_denied",
            },
          };
        }
        if (context.signal.aborted) {
          return {
            status: "cancelled",
            content: "Memory retire was cancelled",
            metadata: {
              toolName: MEMORY_TOOL_NAMES.retire,
              errorCode: "cancelled",
            },
          };
        }
        if (options.provider.retire === undefined) {
          return {
            status: "failed",
            content: "Configured memory provider does not support memory retirement",
            metadata: {
              toolName: MEMORY_TOOL_NAMES.retire,
              errorCode: "unsupported_operation",
            },
          };
        }
        let targetRef: MemoryExactRef;
        let reason: string;
        try {
          for (const key of Object.keys(args)) {
            if (!ALLOWED_RETIRE_KEYS.has(key)) {
              throw new Error(`unsupported argument: ${key}`);
            }
          }
          const resolved = readOptionalSupersedes(args.target, options, "target");
          if (resolved === undefined) {
            throw new Error("target is required");
          }
          targetRef = resolved;
          reason = readBoundedString(args.reason, "reason", MAX_REASON_CHARS);
        } catch (error) {
          return {
            status: "failed",
            content: `Memory retire arguments are invalid: ${boundedMessage(errorMessage(error))}`,
            metadata: {
              toolName: MEMORY_TOOL_NAMES.retire,
              errorCode: "invalid_arguments",
            },
          };
        }
        try {
          const result = await options.provider.retire(
            { ref: targetRef, reason },
            {
              scope: options.scope,
              ...(options.actorId === undefined
                ? {}
                : { actorId: options.actorId }),
              signal: context.signal,
            },
          );
          return boundedResponse(
            MEMORY_TOOL_NAMES.retire,
            {
              retiredCount: result.retiredCount,
              retiredResourceIds: result.retiredResourceIds,
            },
            maxResponseBytes,
            {
              resourceId: targetRef.resourceId,
              retiredCount: result.retiredCount,
            },
          );
        } catch (error) {
          return failureResult(
            error,
            MEMORY_TOOL_NAMES.retire,
            "Memory retire",
          );
        }
      },
    },
  ];
}
