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
  ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import {
  MEMORY_CLAIM_KINDS,
  MEMORY_RECORD_KINDS,
  type MemoryClaimKind,
  type MemoryExactRef,
  type MemoryProvider,
  type MemoryRecordKind,
  type MemoryWriteInput,
} from "@ludens/cognitive-resources/memory";
import {
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES,
  L5_TOOL_MAX_RESPONSE_BYTES,
  assertResponseLimit,
  boundedMessage,
  boundedResponse,
  failureResult,
  readResourceRefArgument,
  resolveSessionBinding,
} from "@ludens/core/extensions/l5-tool-support.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export const MEMORY_TOOL_NAMES = {
  record: "memory__record",
} as const;

export const DEFAULT_MEMORY_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_MEMORY_TOOL_RESPONSE_BYTES = L5_TOOL_MAX_RESPONSE_BYTES;

const MAX_CATEGORY_CHARS = 64;
const MAX_CONTENT_CHARS = 1_000;
const MAX_RELATED_IDS = 8;
const MAX_ID_CHARS = 128;
const CONFIDENCE_LEVELS = ["low", "medium", "high", "unknown"] as const;
type MemoryConfidenceInput = (typeof CONFIDENCE_LEVELS)[number];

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
  "relatedEntityIds",
  "relatedGoalIds",
  "supersedes",
  "idempotencyKey",
]);

function readOptionalSupersedes(value: unknown): MemoryExactRef | undefined {
  if (value === undefined) {
    return undefined;
  }
  const ref = readResourceRefArgument(value, "supersedes", true);
  if (ref.resourceType !== "memory") {
    throw new Error("supersedes.resourceType must be memory");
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
        "Logical memory kind: experience (what happened), semantic (durable world/storage/economic fact), or procedural (reusable technique/route note).",
    },
    claim: {
      type: "string",
      enum: [...MEMORY_CLAIM_KINDS],
      description:
        "Honest epistemic status: fact (directly observed), interpretation, summary, or hypothesis. Never label guesses as fact.",
    },
    category: {
      type: "string",
      minLength: 1,
      maxLength: MAX_CATEGORY_CHARS,
      description:
        "Short stable category tag (for example: economics, storage, route, hazard, lesson).",
    },
    content: {
      type: "string",
      minLength: 1,
      maxLength: MAX_CONTENT_CHARS,
      description: "Concise durable memory text to store across sessions.",
    },
    confidence: {
      type: "string",
      enum: [...CONFIDENCE_LEVELS],
    },
    relatedEntityIds: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: MAX_ID_CHARS },
      maxItems: MAX_RELATED_IDS,
    },
    relatedGoalIds: {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: MAX_ID_CHARS },
      maxItems: MAX_RELATED_IDS,
    },
    supersedes: {
      type: "object",
      properties: {
        providerId: { type: "string", minLength: 1, maxLength: 500 },
        resourceType: { type: "string", enum: ["memory"] },
        resourceId: { type: "string", minLength: 1, maxLength: 500 },
        revision: { type: "string", minLength: 1, maxLength: 500 },
        contentHash: { type: "string", minLength: 1, maxLength: 500 },
      },
      required: ["providerId", "resourceType", "resourceId"],
      additionalProperties: false,
      description:
        "Optional anchored ref (requires revision or contentHash) of an older memory record superseded by this one.",
    },
    idempotencyKey: {
      type: "string",
      minLength: 1,
      maxLength: MAX_ID_CHARS,
    },
  },
  required: ["kind", "claim", "category", "content"],
  additionalProperties: false,
};

function parseRecordArgs(
  args: Record<string, unknown>,
  options: MemoryToolsOptions,
  now: number,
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
  const relatedEntityIds = readOptionalIdList(
    args.relatedEntityIds,
    "relatedEntityIds",
  );
  const relatedGoalIds = readOptionalIdList(
    args.relatedGoalIds,
    "relatedGoalIds",
  );
  const supersedes = readOptionalSupersedes(args.supersedes);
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
        "Persist one bounded durable long-term memory record (experience, semantic fact, or procedural note) into the session's memory store so it survives context compaction and restarts. Query stored memories later via resource__query.",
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
        let writeInput: MemoryWriteInput;
        try {
          writeInput = parseRecordArgs(args, options, clock());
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
              kind: writeInput.kind,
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
  ];
}
