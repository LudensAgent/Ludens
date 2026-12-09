/**
 * `learning__propose` and `learning__review` tools.
 *
 * The tools only pass model-authored candidate content to the trusted service;
 * scope, actor, record time, writable providers and approval identity stay in
 * composition. Both tools declare an external side effect so the existing tool
 * access policy governs candidate persistence and any approved write.
 */

import {
  EVIDENCE_RELATIONS,
  type EvidenceRelation,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  LEARNING_SOURCE_KINDS,
  type LearningEvidenceDescriptor,
  type LearningSourceKind,
} from "@ludensagent/cognitive-resources/cognition/learning";
import type {
  CognitiveLearningService,
} from "@ludensagent/cognitive-resources/cognition/learning";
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
import type {
  LearningEvidenceBridge,
} from "@ludensagent/core/extensions/learning-evidence.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

export const LEARNING_TOOL_NAMES = {
  propose: "learning__propose",
  review: "learning__review",
} as const;

export const DEFAULT_LEARNING_TOOL_MAX_RESPONSE_BYTES =
  L5_TOOL_DEFAULT_MAX_RESPONSE_BYTES;
export const MAX_LEARNING_TOOL_RESPONSE_BYTES =
  L5_TOOL_MAX_RESPONSE_BYTES;
const MAX_EVIDENCE_ENTRIES = 32;

export interface LearningToolsOptions {
  readonly service: CognitiveLearningService;
  readonly evidence: LearningEvidenceBridge;
  /**
   * Optional trusted Session binding. Omitted is a wildcard only for
   * non-session scopes; a session-scoped service/port requires an explicit
   * matching id and rejects an omitted or mismatched binding.
   */
  readonly sessionId?: string;
  readonly maxResponseBytes?: number;
}

interface EvidenceArgument {
  readonly ref: ResourceRef;
  readonly sourceKind: LearningSourceKind;
  readonly relation: EvidenceRelation;
}

function isSourceKind(value: unknown): value is LearningSourceKind {
  return (
    typeof value === "string" &&
    LEARNING_SOURCE_KINDS.includes(value as LearningSourceKind)
  );
}

function isRelation(value: unknown): value is EvidenceRelation {
  return (
    typeof value === "string" &&
    EVIDENCE_RELATIONS.includes(value as EvidenceRelation)
  );
}

function readEvidence(value: unknown, label: string): EvidenceArgument[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array`);
  }
  if (value.length > MAX_EVIDENCE_ENTRIES) {
    throw new Error(`${label} must not exceed ${MAX_EVIDENCE_ENTRIES} entries`);
  }
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`${label}[${index}] must be an object`);
    }
    if (!isSourceKind(entry.sourceKind)) {
      throw new Error(`${label}[${index}].sourceKind is unsupported`);
    }
    if (!isRelation(entry.relation)) {
      throw new Error(`${label}[${index}].relation is unsupported`);
    }
    return {
      ref: readResourceRefArgument(entry.ref, `${label}[${index}].ref`),
      sourceKind: entry.sourceKind,
      relation: entry.relation,
    };
  });
}

function evidenceFailure(error: unknown, toolName: string): ToolHandlerResult {
  return failureResult(error, toolName, "Learning evidence resolution");
}

const EVIDENCE_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    ref: {
      type: "object",
      properties: {
        providerId: { type: "string", minLength: 1, maxLength: 500 },
        resourceType: { type: "string", minLength: 1, maxLength: 200 },
        resourceId: { type: "string", minLength: 1, maxLength: 500 },
        revision: { type: "string", minLength: 1, maxLength: 500 },
        contentHash: { type: "string", minLength: 1, maxLength: 500 },
      },
      required: ["providerId", "resourceType", "resourceId"],
      additionalProperties: false,
    },
    sourceKind: { type: "string", enum: [...LEARNING_SOURCE_KINDS] },
    relation: { type: "string", enum: [...EVIDENCE_RELATIONS] },
  },
  required: ["ref", "sourceKind", "relation"],
  additionalProperties: false,
};

const PROPOSE_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    input: {
      type: "object",
      description:
        "Candidate summary, claim, optional applicability/hypothesis/unresolved items, and exactly one target. Trusted scope, actor and time are supplied by composition.",
    },
    evidence: {
      type: "array",
      items: EVIDENCE_SCHEMA,
      maxItems: MAX_EVIDENCE_ENTRIES,
    },
    counterEvidence: {
      type: "array",
      items: EVIDENCE_SCHEMA,
      maxItems: MAX_EVIDENCE_ENTRIES,
    },
  },
  required: ["input", "evidence"],
  additionalProperties: false,
};

const REVIEW_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    ref: {
      type: "object",
      properties: {
        providerId: { type: "string", minLength: 1, maxLength: 500 },
        resourceType: { type: "string", enum: ["learning-record"] },
        resourceId: { type: "string", minLength: 1, maxLength: 500 },
        revision: { type: "string", minLength: 1, maxLength: 500 },
      },
      required: ["providerId", "resourceType", "resourceId", "revision"],
      additionalProperties: false,
    },
    expectedProposalHash: { type: "string", minLength: 1, maxLength: 200 },
    action: {
      type: "string",
      enum: ["accept", "reject", "defer"],
    },
    reason: { type: "string", maxLength: 1_000 },
    expectedCurrentRevisionId: { type: "string", maxLength: 200 },
  },
  required: ["ref", "expectedProposalHash", "action"],
  additionalProperties: false,
};

export function createLearningTools(
  options: LearningToolsOptions,
): RegisteredTool[] {
  const maxResponseBytes = assertResponseLimit(
    options.maxResponseBytes ?? DEFAULT_LEARNING_TOOL_MAX_RESPONSE_BYTES,
  );
  const boundSessionId = resolveSessionBinding(
    options.service.scope,
    options.sessionId,
    "learning tools",
  );

  function wrongSession(
    context: ToolCallContext,
    toolName: string,
  ): ToolHandlerResult | undefined {
    if (
      boundSessionId !== undefined &&
      context.sessionId !== boundSessionId
    ) {
      return {
        status: "failed",
        content:
          "Learning tool is bound to another Session and cannot use its trusted scope",
        metadata: {
          toolName,
          errorCode: "learning_access_denied",
        },
      };
    }
    return undefined;
  }

  function finish(
    toolName: string,
    value: unknown,
    metadata: Record<string, unknown>,
  ): ToolHandlerResult {
    return boundedResponse(toolName, value, maxResponseBytes, metadata);
  }

  async function resolveEvidence(
    entries: readonly EvidenceArgument[],
    signal: AbortSignal,
    toolName: string,
  ): Promise<LearningEvidenceDescriptor[] | ToolHandlerResult> {
    const resolved: LearningEvidenceDescriptor[] = [];
    for (const entry of entries) {
      try {
        resolved.push(
          await options.evidence.resolve({
            ref: entry.ref,
            sourceKind: entry.sourceKind,
            relation: entry.relation,
            signal,
          }),
        );
      } catch (error) {
        return evidenceFailure(error, toolName);
      }
    }
    return resolved;
  }

  return [
    {
      name: LEARNING_TOOL_NAMES.propose,
      description:
        "Save one bounded learning candidate with resolved evidence and exactly one target. It never writes long-term memory or revises an asset; a later learning__review decides.",
      parameters: PROPOSE_PARAMETERS,
      category: "memory",
      executionMode: "immediate",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: async (args, context) => {
        const denied = wrongSession(
          context,
          LEARNING_TOOL_NAMES.propose,
        );
        if (denied !== undefined) {
          return denied;
        }
        let evidence: EvidenceArgument[];
        let counterEvidence: EvidenceArgument[];
        try {
          evidence = readEvidence(args.evidence, "evidence");
          counterEvidence = readEvidence(
            args.counterEvidence,
            "counterEvidence",
          );
        } catch (error) {
          return {
            status: "failed",
            content: `Learning proposal arguments are invalid: ${boundedMessage(errorMessage(error))}`,
            metadata: {
              toolName: LEARNING_TOOL_NAMES.propose,
              errorCode: "invalid_arguments",
            },
          };
        }
        const resolved = await resolveEvidence(
          evidence,
          context.signal,
          LEARNING_TOOL_NAMES.propose,
        );
        if (!Array.isArray(resolved)) {
          return resolved;
        }
        const resolvedCounter = await resolveEvidence(
          counterEvidence,
          context.signal,
          LEARNING_TOOL_NAMES.propose,
        );
        if (!Array.isArray(resolvedCounter)) {
          return resolvedCounter;
        }
        try {
          const result = await options.service.propose(
            {
              input: args.input,
              evidence: resolved,
              counterEvidence: resolvedCounter,
            },
            { signal: context.signal },
          );
          return finish(
            LEARNING_TOOL_NAMES.propose,
            {
              recordRef: result.recordRef,
              proposalDigest: result.proposalDigest,
              reviewStatus: "pending",
              applicationStatus: "not_applied",
              approvable: result.approvable,
              diagnostics: result.diagnostics,
              evidence: [...resolved, ...resolvedCounter].map((entry) => ({
                sourceKind: entry.sourceKind,
                ref: entry.ref,
                relation: entry.relation,
                resolution: entry.resolution,
                claimOrigin: entry.claimOrigin,
                completeness: entry.completeness,
              })),
            },
            {
              recordId: result.recordRef.resourceId,
              approvable: result.approvable,
              evidenceCount: resolved.length + resolvedCounter.length,
            },
          );
        } catch (error) {
          return failureResult(
            error,
            LEARNING_TOOL_NAMES.propose,
            "Learning operation",
          );
        }
      },
    },
    {
      name: LEARNING_TOOL_NAMES.review,
      description:
        "Accept, reject or defer one exact learning candidate. Accept performs only the candidate's single frozen target write after the approval intent is persisted; reject/defer never write a target.",
      parameters: REVIEW_PARAMETERS,
      category: "memory",
      executionMode: "immediate",
      sideEffect: "external",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: async (args, context) => {
        const denied = wrongSession(
          context,
          LEARNING_TOOL_NAMES.review,
        );
        if (denied !== undefined) {
          return denied;
        }
        try {
          const result = await options.service.review(args, {
            signal: context.signal,
          });
          return finish(
            LEARNING_TOOL_NAMES.review,
            {
              recordRef: result.recordRef,
              reviewStatus: result.reviewStatus,
              applicationStatus: result.applicationStatus,
              ...(result.targetRef === undefined
                ? {}
                : { targetRef: result.targetRef }),
              diagnostics: result.diagnostics,
            },
            {
              recordId: result.recordRef.resourceId,
              reviewStatus: result.reviewStatus,
              applicationStatus: result.applicationStatus,
            },
          );
        } catch (error) {
          return failureResult(
            error,
            LEARNING_TOOL_NAMES.review,
            "Learning operation",
          );
        }
      },
    },
  ];
}

