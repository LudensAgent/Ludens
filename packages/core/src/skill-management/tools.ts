/**
 * One bounded L6.5 management tool.
 *
 * Every call performs exactly the requested operation. It never chains
 * analyze → derive → validate → publish, never chooses a resolution, never
 * starts a trial, and never changes a default pointer implicitly.
 */

import type { SkillRef } from "@ludens/capabilities/contracts";
import {
  analyzeSkillConflicts,
  assessPublishFacts,
  assessSourceRetirement,
  compareSkills,
  createDerivedCandidate,
  readSkillBehaviorProfiles,
  recordCandidateValidation,
  reviseDerivedCandidate,
  type CandidateRevisionRequest,
  type DerivationRequest,
  type PublishFactsInput,
  type SkillBehaviorReader,
  type SkillComparisonInput,
  type SkillConflictAnalysisInput,
  type SkillEvidenceReader,
  type SkillDataSchema,
  type SkillEvolutionLimits,
  type SkillValidationSeam,
  type SourceRetirementInput,
} from "@ludens/capabilities/evolution";
import {
  RegistryError,
  type PublishInput,
  type RegistryContext,
  type ReleaseLifecycleInput,
  type SkillRegistry,
} from "@ludens/capabilities/registry";
import type { ContractRef } from "@ludens/capabilities/registry";
import type { ExecutionMaterialStore } from "@ludens/execution";
import { ExecutionError } from "@ludens/core/execution/errors.ts";
import {
  createSkillEvidenceRecorder,
} from "@ludens/core/skill-management/evidence.ts";
import type {
  RecordTrialFromExecutionInput,
  RecordUsageFromExecutionInput,
} from "@ludens/core/skill-management/types.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export const SKILL_MANAGE_TOOL_NAME = "skill__manage";

export const SKILL_MANAGE_OPERATIONS = [
  "inspect",
  "conflict",
  "compare",
  "derive",
  "revise",
  "validate",
  "record_trial",
  "record_usage",
  "publish",
  "deprecate",
  "disable",
  "revoke",
  "assess_publish",
  "assess_retirement",
] as const;

export type SkillManageOperation = (typeof SKILL_MANAGE_OPERATIONS)[number];

export interface SkillManagementContexts {
  /** Candidate create/revise context. */
  readonly candidate: RegistryContext;
  /** Validation and trial evidence context. */
  readonly evidence: RegistryContext;
  /** Publication context. */
  readonly publish: RegistryContext;
  /** Deprecate/disable/revoke context. */
  readonly lifecycle: RegistryContext;
}

export interface SkillManagementToolOptions {
  readonly registry: SkillRegistry;
  readonly reader: SkillBehaviorReader;
  readonly evidenceReader: SkillEvidenceReader;
  readonly validator: SkillValidationSeam;
  readonly materialStore: ExecutionMaterialStore;
  readonly resolveOutputContract: (
    contract: ContractRef,
  ) => Promise<SkillDataSchema | null>;
  readonly contexts: SkillManagementContexts;
  readonly limits?: SkillEvolutionLimits;
}

const MAX_CONTENT_CHARS = 8_000;

interface ManagementSuccess {
  readonly status: "completed";
  readonly content: string;
  readonly metadata: Record<string, unknown>;
}

function boundedContent(value: unknown): {
  readonly content: string;
  readonly truncated: boolean;
} {
  const serialized = JSON.stringify(value);
  if (serialized.length <= MAX_CONTENT_CHARS) {
    return { content: serialized, truncated: false };
  }
  return {
    content: JSON.stringify({
      truncated: true,
      preview: serialized.slice(0, MAX_CONTENT_CHARS - 256),
    }),
    truncated: true,
  };
}

function completed(operation: string, value: unknown): ManagementSuccess {
  const bounded = boundedContent(value);
  return {
    status: "completed",
    content: bounded.content,
    metadata: { operation, truncated: bounded.truncated },
  };
}

function failed(error: unknown): ToolHandlerResult {
  const code =
    error instanceof RegistryError
      ? error.code
      : error instanceof ExecutionError
        ? error.code
        : "internal_error";
  return {
    status: "failed",
    content: error instanceof Error ? error.message : "skill management failed",
    metadata: { errorCode: code },
  };
}

function readOperation(value: unknown): SkillManageOperation {
  if (
    typeof value !== "string" ||
    !SKILL_MANAGE_OPERATIONS.includes(value as SkillManageOperation)
  ) {
    throw new ExecutionError(
      "invalid_input",
      `op must be one of: ${SKILL_MANAGE_OPERATIONS.join(", ")}`,
    );
  }
  return value as SkillManageOperation;
}

function readPayload(value: unknown): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value)
  ) {
    throw new ExecutionError("invalid_input", "payload must be an object");
  }
  return value as Record<string, unknown>;
}

async function runOperation(
  options: SkillManagementToolOptions,
  operation: SkillManageOperation,
  payload: Record<string, unknown>,
  trustedSessionId: string,
): Promise<unknown> {
  const limits = options.limits;
  switch (operation) {
    case "inspect": {
      const profiles = await readSkillBehaviorProfiles(options.reader, {
        refs: [payload.ref as SkillRef],
        ...(payload.declared === undefined
          ? {}
          : {
              declared: [
                {
                  ref: payload.ref as SkillRef,
                  behavior: payload.declared as never,
                },
              ],
            }),
        ...(limits === undefined ? {} : { limits }),
      });
      return profiles[0];
    }
    case "conflict": {
      if (Object.hasOwn(payload, "interactions")) {
        throw new ExecutionError(
          "invalid_input",
          "interactions are not accepted through this tool; trusted composition must derive them from real execution reports",
        );
      }
      return analyzeSkillConflicts(options.reader, {
        ...(payload as unknown as SkillConflictAnalysisInput),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      });
    }
    case "compare":
      return compareSkills(options.reader, options.evidenceReader, {
        ...(payload as unknown as SkillComparisonInput),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      });
    case "derive":
      return createDerivedCandidate(
        options.registry,
        payload as unknown as DerivationRequest,
        options.contexts.candidate,
      );
    case "revise":
      return reviseDerivedCandidate(
        options.registry,
        payload as unknown as CandidateRevisionRequest,
        options.contexts.candidate,
      );
    case "validate":
      return recordCandidateValidation(
        options.registry,
        options.validator,
        payload as unknown as {
          readonly ref: SkillRef;
          readonly mutationId: string;
          readonly expectedRevision: number;
        },
        options.contexts.evidence,
      );
    case "record_trial": {
      const recorder = createSkillEvidenceRecorder({
        registry: options.registry,
        materialStore: options.materialStore,
        resolveOutputContract: options.resolveOutputContract,
      });
      return recorder.recordTrial(
        {
          ...(payload as unknown as RecordTrialFromExecutionInput),
          sessionId: trustedSessionId,
          binding: undefined,
        },
        options.contexts.evidence,
      );
    }
    case "record_usage": {
      const recorder = createSkillEvidenceRecorder({
        registry: options.registry,
        materialStore: options.materialStore,
        resolveOutputContract: options.resolveOutputContract,
      });
      return recorder.recordUsage(
        {
          ...(payload as unknown as RecordUsageFromExecutionInput),
          sessionId: trustedSessionId,
          binding: undefined,
        },
        options.contexts.evidence,
      );
    }
    case "publish":
      return options.registry.publish(
        payload as unknown as PublishInput,
        options.contexts.publish,
      );
    case "deprecate":
    case "disable":
    case "revoke": {
      const input = payload as unknown as ReleaseLifecycleInput;
      if (operation === "deprecate") {
        return options.registry.deprecate(input, options.contexts.lifecycle);
      }
      if (operation === "disable") {
        return options.registry.disable(input, options.contexts.lifecycle);
      }
      return options.registry.revokeRegistration(
        input,
        options.contexts.lifecycle,
      );
    }
    case "assess_publish":
      return assessPublishFacts(payload as unknown as PublishFactsInput);
    case "assess_retirement":
      return assessSourceRetirement(payload as unknown as SourceRetirementInput);
  }
}

export function createSkillManagementTools(
  options: SkillManagementToolOptions,
): RegisteredTool[] {
  const tool: RegisteredTool = {
    name: SKILL_MANAGE_TOOL_NAME,
    description:
      "Perform exactly one Skill asset operation selected by the Agent: inspect, conflict analysis, comparison, derive/revise candidate, validate, record trial/usage evidence from a real execution, publish, lifecycle, or publish/retirement assessment. It never chains steps or chooses strategy. When metadata.truncated is true, content is a JSON envelope {truncated, preview}, not the operation result.",
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [...SKILL_MANAGE_OPERATIONS],
          description: "The single management operation to perform.",
        },
        payload: {
          type: "object",
          description:
            "Operation-specific exact payload. All ids are exact SkillRefs; permissions and actor identity are supplied by trusted composition.",
        },
      },
      required: ["op", "payload"],
      additionalProperties: false,
    },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "external",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    timeoutMs: 30_000,
    validateArguments: (args) => {
      try {
        readOperation(args.op);
        readPayload(args.payload);
        return [];
      } catch (error) {
        return [
          {
            path: "/",
            message:
              error instanceof Error
                ? error.message
                : "arguments are invalid",
          },
        ];
      }
    },
    handler: async (
      args: Record<string, unknown>,
      context: ToolCallContext,
    ) => {
      try {
        const operation = readOperation(args.op);
        const payload = readPayload(args.payload);
        const result = await runOperation(
          options,
          operation,
          payload,
          context.sessionId,
        );
        return completed(operation, result);
      } catch (error) {
        return failed(error);
      }
    },
  };
  return [tool];
}
