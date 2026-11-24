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
  /** Optional readable-name resolver so tool calls can reference base/derived skills by name. */
  readonly resolveSkillName?: (identifier: string) => Promise<SkillRef | null>;
  /** Optional callback invoked when derive/revise/publish creates or publishes a SkillRef. */
  readonly onSkillRefMutated?: (ref: SkillRef) => void;
  /** Default contract ref applied when a derived Skill omits inputContract/outputContract. */
  readonly defaultDerivedContract?: ContractRef;
  /** Trusted game version used as default exact gameVersionRequirement for derived Skills. */
  readonly defaultGameVersion?: {
    readonly scheme: string;
    readonly value: string;
  };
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSkillRefObject(value: unknown): value is SkillRef {
  return (
    isPlainRecord(value) &&
    typeof value.namespace === "string" &&
    typeof value.skillId === "string" &&
    typeof value.version === "string" &&
    typeof value.contentHash === "string"
  );
}

async function resolveSkillRefValue(
  value: unknown,
  path: string,
  resolveSkillName?: (identifier: string) => Promise<SkillRef | null>,
): Promise<SkillRef> {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0 || resolveSkillName === undefined) {
      throw new ExecutionError(
        "invalid_input",
        `${path} must be an exact SkillRef`,
      );
    }
    const resolved = await resolveSkillName(trimmed);
    if (resolved === null) {
      throw new ExecutionError(
        "invalid_input",
        `${path}: skill "${trimmed}" was not found or is ambiguous; pass an exact SkillRef or inspect an active skill name`,
      );
    }
    return resolved;
  }
  return value as SkillRef;
}

async function resolveIrNodeTargets(
  node: unknown,
  resolveSkillName: ((identifier: string) => Promise<SkillRef | null>) | undefined,
  collected: Map<string, SkillRef>,
): Promise<unknown> {
  if (!isPlainRecord(node)) return node;
  const type = node.type;
  if (type === "call") {
    const target = await resolveSkillRefValue(
      node.target,
      "definition.execution.artifact.content.root.call.target",
      resolveSkillName,
    );
    if (isSkillRefObject(target)) {
      collected.set(
        `${target.namespace}/${target.skillId}@${target.version}#${target.contentHash}`,
        target,
      );
    }
    return { ...node, target };
  }
  if (type === "sequence" && Array.isArray(node.steps)) {
    const steps = await Promise.all(
      node.steps.map((step) =>
        resolveIrNodeTargets(step, resolveSkillName, collected),
      ),
    );
    return { ...node, steps };
  }
  if (type === "if") {
    return {
      ...node,
      then: await resolveIrNodeTargets(node.then, resolveSkillName, collected),
      ...(node.else === undefined
        ? {}
        : {
            else: await resolveIrNodeTargets(
              node.else,
              resolveSkillName,
              collected,
            ),
          }),
      ...(node.unknown === undefined
        ? {}
        : {
            unknown: await resolveIrNodeTargets(
              node.unknown,
              resolveSkillName,
              collected,
            ),
          }),
    };
  }
  if ((type === "foreach" || type === "repeat") && node.body !== undefined) {
    return {
      ...node,
      body: await resolveIrNodeTargets(node.body, resolveSkillName, collected),
    };
  }
  return node;
}

async function normalizeDerivedPayload(
  payload: Record<string, unknown>,
  options: SkillManagementToolOptions,
): Promise<Record<string, unknown>> {
  if (!isPlainRecord(payload.definition)) return payload;
  const def = payload.definition;
  if (def.kind !== "derived") return payload;

  const collectedTargets = new Map<string, SkillRef>();
  let execution = def.execution;
  if (
    isPlainRecord(execution) &&
    execution.type === "derived" &&
    isPlainRecord(execution.artifact)
  ) {
    const rawContent = execution.artifact.content;
    let parsedDoc: Record<string, unknown> | null = null;
    if (isPlainRecord(rawContent)) {
      parsedDoc = rawContent;
    } else if (typeof rawContent === "string") {
      try {
        const parsed = JSON.parse(rawContent) as unknown;
        if (isPlainRecord(parsed)) parsedDoc = parsed;
      } catch {
        // Leave malformed JSON string untouched so L6 validator reports the exact error.
      }
    }
    if (parsedDoc !== null && parsedDoc.root !== undefined) {
      const resolvedRoot = await resolveIrNodeTargets(
        parsedDoc.root,
        options.resolveSkillName,
        collectedTargets,
      );
      execution = {
        ...execution,
        artifact: {
          ...execution.artifact,
          content: JSON.stringify({ ...parsedDoc, root: resolvedRoot }),
        },
      };
    }
  }

  let dependencyRefs: unknown = def.dependencyRefs;
  if (Array.isArray(dependencyRefs)) {
    dependencyRefs = await Promise.all(
      dependencyRefs.map((entry, idx) =>
        resolveSkillRefValue(
          entry,
          `definition.dependencyRefs[${idx}]`,
          options.resolveSkillName,
        ),
      ),
    );
  } else if (dependencyRefs === undefined && collectedTargets.size > 0) {
    dependencyRefs = [...collectedTargets.values()];
  }

  let lineage: unknown = def.lineage;
  if (isPlainRecord(lineage) && Array.isArray(lineage.sources)) {
    lineage = {
      ...lineage,
      sources: await Promise.all(
        lineage.sources.map((entry, idx) =>
          resolveSkillRefValue(
            entry,
            `definition.lineage.sources[${idx}]`,
            options.resolveSkillName,
          ),
        ),
      ),
    };
  } else if (
    lineage === undefined &&
    Array.isArray(dependencyRefs) &&
    dependencyRefs.length > 0
  ) {
    lineage = {
      relation: dependencyRefs.length > 1 ? "combined-from" : "derived-from",
      sources: dependencyRefs,
    };
  }

  const defaultContract = options.defaultDerivedContract;
  const defaultGameVersionRequirement =
    options.defaultGameVersion === undefined
      ? undefined
      : {
          type: "exact" as const,
          scheme: options.defaultGameVersion.scheme,
          value: options.defaultGameVersion.value,
        };

  return {
    ...payload,
    definition: {
      ...def,
      ...(def.inputContract === undefined && defaultContract !== undefined
        ? { inputContract: defaultContract }
        : {}),
      ...(def.outputContract === undefined && defaultContract !== undefined
        ? { outputContract: defaultContract }
        : {}),
      ...(def.gameVersionRequirement === undefined &&
      defaultGameVersionRequirement !== undefined
        ? { gameVersionRequirement: defaultGameVersionRequirement }
        : {}),
      ...(execution === undefined ? {} : { execution }),
      ...(dependencyRefs === undefined ? {} : { dependencyRefs }),
      ...(lineage === undefined ? {} : { lineage }),
    },
  };
}

function mutatedRefOf(value: unknown): SkillRef | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (isSkillRefObject(value.ref)) return value.ref;
  if (isPlainRecord(value.outcome) && isSkillRefObject(value.outcome.ref)) {
    return value.outcome.ref;
  }
  return undefined;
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
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      const profiles = await readSkillBehaviorProfiles(options.reader, {
        refs: [ref],
        ...(payload.declared === undefined
          ? {}
          : {
              declared: [
                {
                  ref,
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
    case "derive": {
      const normalized = await normalizeDerivedPayload(payload, options);
      const result = await createDerivedCandidate(
        options.registry,
        normalized as unknown as DerivationRequest,
        options.contexts.candidate,
      );
      const ref = mutatedRefOf(result);
      if (ref !== undefined) options.onSkillRefMutated?.(ref);
      return result;
    }
    case "revise": {
      const normalized = await normalizeDerivedPayload(payload, options);
      const result = await reviseDerivedCandidate(
        options.registry,
        normalized as unknown as CandidateRevisionRequest,
        options.contexts.candidate,
      );
      const ref = mutatedRefOf(result);
      if (ref !== undefined) options.onSkillRefMutated?.(ref);
      return result;
    }
    case "validate": {
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      return recordCandidateValidation(
        options.registry,
        options.validator,
        {
          ...(payload as unknown as {
            readonly mutationId: string;
            readonly expectedRevision: number;
          }),
          ref,
        },
        options.contexts.evidence,
      );
    }
    case "record_trial": {
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      const recorder = createSkillEvidenceRecorder({
        registry: options.registry,
        materialStore: options.materialStore,
        resolveOutputContract: options.resolveOutputContract,
      });
      return recorder.recordTrial(
        {
          ...(payload as unknown as RecordTrialFromExecutionInput),
          ref,
          sessionId: trustedSessionId,
          binding: undefined,
        },
        options.contexts.evidence,
      );
    }
    case "record_usage": {
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      const recorder = createSkillEvidenceRecorder({
        registry: options.registry,
        materialStore: options.materialStore,
        resolveOutputContract: options.resolveOutputContract,
      });
      return recorder.recordUsage(
        {
          ...(payload as unknown as RecordUsageFromExecutionInput),
          ref,
          sessionId: trustedSessionId,
          binding: undefined,
        },
        options.contexts.evidence,
      );
    }
    case "publish": {
      let publishPayload: Record<string, unknown> = payload;
      if (isPlainRecord(payload.target) && payload.target.type === "base") {
        const baseRef = await resolveSkillRefValue(
          payload.target.ref,
          "payload.target.ref",
          options.resolveSkillName,
        );
        publishPayload = {
          ...payload,
          target: { ...payload.target, ref: baseRef },
        };
      } else if (payload.target === undefined && payload.ref !== undefined) {
        const resolvedRef = await resolveSkillRefValue(
          payload.ref,
          "payload.ref",
          options.resolveSkillName,
        );
        const summaries = await options.registry.listAuthorized(
          { namespaces: [resolvedRef.namespace], includeCandidates: true },
          options.contexts.candidate,
        );
        const candidateMatch = summaries.find(
          (summary) =>
            summary.namespace === resolvedRef.namespace &&
            summary.skillId === resolvedRef.skillId &&
            summary.version === resolvedRef.version &&
            summary.contentHash === resolvedRef.contentHash &&
            summary.candidateRevision !== undefined,
        );
        const target =
          candidateMatch?.candidateRevision !== undefined
            ? {
                type: "candidate" as const,
                namespace: resolvedRef.namespace,
                skillId: resolvedRef.skillId,
                candidateRevision: candidateMatch.candidateRevision,
              }
            : { type: "base" as const, ref: resolvedRef };
        const { ref: _ignoredRef, ...rest } = payload;
        publishPayload = { ...rest, target };
      }
      const result = await options.registry.publish(
        publishPayload as unknown as PublishInput,
        options.contexts.publish,
      );
      const publishedRef = mutatedRefOf(result);
      if (publishedRef !== undefined) options.onSkillRefMutated?.(publishedRef);
      return result;
    }
    case "deprecate":
    case "disable":
    case "revoke": {
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      const input = { ...(payload as unknown as ReleaseLifecycleInput), ref };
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
