/**
 * One bounded L6.5 management tool.
 *
 * Every call performs exactly the requested operation. It never chains
 * analyze → derive → validate → publish, never chooses a resolution, never
 * starts a trial, and never changes a default pointer implicitly.
 */

import { randomUUID } from "node:crypto";

import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import { parseDerivedArtifact } from "@ludensagent/capabilities/js/parser";
import { describeSignature } from "@ludensagent/capabilities/validation/schema-description";
import type { SkillDefinition } from "@ludensagent/capabilities/registry";
import type { SkillRef } from "@ludensagent/capabilities/contracts";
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
} from "@ludensagent/capabilities/evolution";
import {
  RegistryError,
  type PublishInput,
  type RegistryContext,
  type ReleaseLifecycleInput,
  type SkillRegistry,
  type TrialRecord,
} from "@ludensagent/capabilities/registry";
import type { ContractRef } from "@ludensagent/capabilities/registry";
import { resultRefFor, type ExecutionMaterialStore } from "@ludensagent/execution";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import { createSkillEvidenceRecorder } from "@ludensagent/core/skill-management/evidence.ts";
import type { RecordTrialResult } from "@ludensagent/core/skill-management/types.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

export const SKILL_MANAGE_TOOL_NAME = "skill__manage";

export const SKILL_MANAGE_OPERATIONS = [
  "inspect",
  "conflict",
  "compare",
  "derive",
  "revise",
  "validate",
  "record_trial",
  "promote_after_trial",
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

export type DerivedSkillArtifactFormat = "ludens.skill-js" | "ludens.skill-ir";

const DEFAULT_ALLOWED_DERIVED_FORMATS: readonly DerivedSkillArtifactFormat[] = [
  "ludens.skill-js",
];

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
  readonly onSkillRefMutated?: (
    ref: SkillRef,
    kind?: "candidate" | "release",
    details?: { readonly inputSignature?: string },
  ) => void;
  /** Default contract ref applied when a derived Skill omits inputContract/outputContract. */
  readonly defaultDerivedContract?: ContractRef;
  /** Trusted game version used as default exact gameVersionRequirement for derived Skills. */
  readonly defaultGameVersion?: {
    readonly scheme: string;
    readonly value: string;
  };
  /** Optional composition-supplied hint pointing callers to the Skill authoring guide. */
  readonly authoringGuideHint?: string;
  /**
   * Allowed artifact formats for `derive` and `revise` operations.
   * Defaults to `["ludens.skill-js"]`; Schema-1 IR (`ludens.skill-ir`) is
   * reserved for event-triggered standing reflexes (`reflex__design`).
   */
  readonly allowedDerivedFormats?: readonly DerivedSkillArtifactFormat[];
}

const MAX_CONTENT_CHARS = 16_000;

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
  const baseMessage =
    error instanceof Error ? error.message : "skill management failed";
  const content =
    code === "identity_conflict"
      ? `${baseMessage}; bump definition.version and artifact.version (e.g. 1.0.0 -> 1.0.1) when revising Skill content`
      : baseMessage;
  return {
    status: "failed",
    content,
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
  let hasJsDependencies = false;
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
    const allowedFormats =
      options.allowedDerivedFormats ?? DEFAULT_ALLOWED_DERIVED_FORMATS;
    const isIrDoc =
      parsedDoc !== null &&
      (parsedDoc.format === "ludens.skill-ir" ||
        (parsedDoc.format === undefined && parsedDoc.root !== undefined));
    if (isIrDoc && !allowedFormats.includes("ludens.skill-ir")) {
      throw new ExecutionError(
        "invalid_input",
        'Derived Skill IR authoring ("ludens.skill-ir") is disabled; author derived Skills in "ludens.skill-js" instead, or use reflex__design for event-triggered IR standing orders.',
      );
    }
    if (
      parsedDoc?.format === "ludens.skill-js" &&
      !allowedFormats.includes("ludens.skill-js")
    ) {
      throw new ExecutionError(
        "invalid_input",
        'Derived Skill JS authoring ("ludens.skill-js") is disabled for this session.',
      );
    }
    if (parsedDoc?.format === "ludens.skill-js") {
      let dependencies = parsedDoc.dependencies;
      if (isPlainRecord(dependencies)) {
        const entries = await Promise.all(
          Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b)).map(async ([alias, value]) => {
            const ref = await resolveSkillRefValue(value, `dependencies.${alias}`, options.resolveSkillName);
            return [alias, ref] as const;
          }),
        );
        dependencies = Object.fromEntries(entries);
        for (const [, ref] of entries) {
          if (isSkillRefObject(ref)) collectedTargets.set(skillRefKey(ref), ref);
        }
        hasJsDependencies = true;
      }
      const content = canonicalizeJson({
        ...parsedDoc,
        ...(dependencies === undefined ? {} : { dependencies }),
        ...(parsedDoc.inputSchema === undefined && def.inputSchema !== undefined
          ? { inputSchema: def.inputSchema }
          : {}),
      });
      execution = { ...execution, artifact: { ...execution.artifact, content } };
    } else if (parsedDoc !== null && parsedDoc.root !== undefined) {
      if (def.inputSchema !== undefined && parsedDoc.inputSchema !== undefined) {
        throw new ExecutionError(
          "invalid_input",
          "Specify inputSchema in either execution.artifact.content.inputSchema or definition.inputSchema, not both.",
        );
      }
      const resolvedRoot = await resolveIrNodeTargets(
        parsedDoc.root,
        options.resolveSkillName,
        collectedTargets,
      );
      const mergedDoc =
        def.inputSchema !== undefined
          ? { ...parsedDoc, inputSchema: def.inputSchema, root: resolvedRoot }
          : { ...parsedDoc, root: resolvedRoot };
      execution = {
        ...execution,
        artifact: {
          ...execution.artifact,
          content: JSON.stringify(mergedDoc),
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
  } else if (dependencyRefs === undefined && (hasJsDependencies || collectedTargets.size > 0)) {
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

  const readableNamespaces = options.contexts.candidate.readableNamespaces;
  let namespace: unknown = def.namespace;
  if (
    (namespace === undefined ||
      (typeof namespace === "string" && namespace.trim().length === 0)) &&
    readableNamespaces !== undefined &&
    readableNamespaces.length === 1
  ) {
    namespace = readableNamespaces[0];
  } else if (
    typeof namespace === "string" &&
    namespace.trim().length > 0 &&
    readableNamespaces !== undefined &&
    readableNamespaces.length > 0 &&
    !readableNamespaces.includes(namespace)
  ) {
    throw new ExecutionError(
      "invalid_input",
      `definition.namespace "${namespace}" is not authorized in this session; use one of: ${readableNamespaces.join(", ")}`,
    );
  }

  const { inputSchema: _hoistedInputSchema, ...restDef } = def;
  return {
    ...payload,
    definition: {
      ...restDef,
      ...(namespace === undefined ? {} : { namespace }),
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

function ensureMutationId(
  payload: Record<string, unknown>,
  operation: SkillManageOperation,
): string {
  if (payload.mutationId === undefined) {
    return `auto_${operation}_${randomUUID().slice(0, 8)}`;
  }
  if (
    typeof payload.mutationId !== "string" ||
    payload.mutationId.trim().length === 0
  ) {
    throw new ExecutionError(
      "invalid_input",
      "mutationId must be a non-empty string when provided",
    );
  }
  return payload.mutationId;
}

async function resolveExpectedRevisionForRef(
  options: SkillManagementToolOptions,
  payload: Record<string, unknown>,
  ref: SkillRef,
  context: RegistryContext,
): Promise<number> {
  if (payload.expectedRevision !== undefined) {
    return payload.expectedRevision as number;
  }
  const view = await options.registry.getExact(ref, context);
  return view.aggregateRevision;
}

async function getExactCandidate(options: SkillManagementToolOptions, ref: SkillRef) {
  const key = skillRefKey(ref);
  const candidates = await options.registry.listAuthorized(
    { namespaces: [ref.namespace], includeCandidates: true },
    options.contexts.candidate,
  );
  const match = candidates.find((item) =>
    item.candidateRevision !== undefined && skillRefKey(item) === key,
  );
  if (match?.candidateRevision === undefined) return undefined;
  return options.registry.getCandidate(
    ref.namespace, ref.skillId, match.candidateRevision, options.contexts.candidate,
  );
}

function mutatedRefOf(value: unknown): SkillRef | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (isSkillRefObject(value.ref)) return value.ref;
  if (isPlainRecord(value.outcome) && isSkillRefObject(value.outcome.ref)) {
    return value.outcome.ref;
  }
  return undefined;
}

function artifactDetails(definition: SkillDefinition) {
  if (definition.kind !== "derived") return {};
  const parsed = parseDerivedArtifact(definition.execution.artifact.content);
  if (!parsed.ok) return {};
  const doc = parsed.document;
  return {
    format: doc.format,
    hasVerify: doc.format === "ludens.skill-js" && doc.verify !== undefined,
    ...(doc.inputSchema === undefined ? {} : { inputSignature: describeSignature(doc.inputSchema) }),
  };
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
      const view = await options.reader.getExact(ref);
      const profiles = await readSkillBehaviorProfiles({ getExact: async () => view }, {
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
      return { ...profiles[0], ...artifactDetails(view.definition) };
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
    case "revise": {
      const normalized = await normalizeDerivedPayload(payload, options);
      const mutationId = ensureMutationId(normalized, operation);
      const def = isPlainRecord(normalized.definition)
        ? normalized.definition
        : undefined;
      const namespace = operation === "derive" ? def?.namespace : normalized.namespace ?? def?.namespace;
      const skillId = operation === "derive" ? def?.skillId : normalized.skillId ?? def?.skillId;
      let candidateRevision = normalized.candidateRevision;
      let expectedRevision = normalized.expectedRevision;
      if (
        typeof namespace === "string" &&
        namespace.trim().length > 0 &&
        typeof skillId === "string" &&
        skillId.trim().length > 0
      ) {
        const summaries = await options.registry.listAuthorized(
          { namespaces: [namespace], includeCandidates: true },
          options.contexts.candidate,
        );
        const matches = summaries.filter((entry) => entry.namespace === namespace && entry.skillId === skillId);
        if (matches.some((entry) => entry.kind === "base")) {
          throw new ExecutionError(
            "invalid_input",
            `Cannot ${operation} "${namespace}/${skillId}" because it is an immutable adapter-backed base Skill; choose a distinct derived wrapper skillId (for example "${skillId}_verified").`,
          );
        }
        const [match] = matches;
        if (match !== undefined && expectedRevision === undefined) {
          const { version, contentHash } = match;
          expectedRevision = await resolveExpectedRevisionForRef(
            options, {}, { namespace, skillId, version, contentHash }, options.contexts.candidate,
          );
        }
        if (operation === "revise" && candidateRevision === undefined) {
          candidateRevision = matches.reduce<number | undefined>((highest, entry) => {
            const revision = entry.candidateRevision;
            return revision !== undefined && (highest === undefined || revision > highest) ? revision : highest;
          }, undefined);
        }
      }
      const request = { ...normalized, mutationId, expectedRevision: expectedRevision === undefined ? 0 : expectedRevision };
      const result = operation === "derive"
        ? await createDerivedCandidate(options.registry, request as unknown as DerivationRequest, options.contexts.candidate)
        : await reviseDerivedCandidate(options.registry, {
          ...request,
          ...(namespace === undefined ? {} : { namespace }),
          ...(skillId === undefined ? {} : { skillId }),
          ...(candidateRevision === undefined ? {} : { candidateRevision }),
        } as unknown as CandidateRevisionRequest, options.contexts.candidate);
      const ref = mutatedRefOf(result);
      if (ref === undefined) return result;
      const view = await options.registry.getExact(ref, options.contexts.candidate);
      const details = artifactDetails(view.definition);
      options.onSkillRefMutated?.(ref, "candidate", details);
      return { ...result, ...details };
    }
    case "validate": {
      const ref = await resolveSkillRefValue(
        payload.ref,
        "payload.ref",
        options.resolveSkillName,
      );
      const mutationId = ensureMutationId(payload, operation);
      const expectedRevision = await resolveExpectedRevisionForRef(
        options,
        payload,
        ref,
        options.contexts.evidence,
      );
      const validation = await recordCandidateValidation(
        options.registry,
        options.validator,
        {
          ...(payload as unknown as {
            readonly mutationId: string;
            readonly expectedRevision: number;
          }),
          mutationId,
          expectedRevision,
          ref,
        },
        options.contexts.evidence,
      );
      return { ...validation, ref };
    }
    case "record_trial":
    case "promote_after_trial":
    case "record_usage": {
      const executionId = typeof payload.executionId === "string" ? payload.executionId.trim() : "";
      if (executionId.length === 0) {
        throw new ExecutionError("invalid_input", "executionId must be a non-empty string");
      }
      const releaseId = operation === "record_usage" ? payload.releaseId : undefined;
      if (releaseId !== undefined && (typeof releaseId !== "string" || releaseId.trim().length === 0)) {
        throw new ExecutionError("invalid_input", "releaseId must be a non-empty string");
      }
      const material = await options.materialStore.findByExecutionId(executionId);
      if (material === null && payload.ref === undefined) {
        throw new ExecutionError(
          "execution_not_found",
          `execution "${executionId}" was not found in material store; pass an executionId from this session or an exact SkillRef`,
        );
      }
      if (material !== null && material.sessionId !== trustedSessionId) {
        throw new ExecutionError("binding_mismatch", "the execution material belongs to a different session");
      }
      const root = material?.report.root;
      const resolveSkillName = root === undefined
        ? options.resolveSkillName
        : async (identifier: string) => {
            const qualified = `${root.namespace}/${root.skillId}`;
            const versioned = `${qualified}@${root.version}`;
            const aliases = [
              root.skillId, qualified, `${root.skillId}@${root.version}`,
              versioned, `${versioned}#${root.contentHash}`,
            ];
            return aliases.includes(identifier) ? root : options.resolveSkillName?.(identifier) ?? null;
          };
      const ref = payload.ref === undefined && root !== undefined
        ? root
        : await resolveSkillRefValue(payload.ref, "payload.ref", resolveSkillName);
      if (!isSkillRefObject(ref)) {
        throw new ExecutionError("invalid_input", "ref must be an exact SkillRef object");
      }
      if (material !== null) {
        const key = skillRefKey(ref);
        if (skillRefKey(material.report.root) !== key || skillRefKey(material.description.root) !== key) {
          throw new ExecutionError("binding_mismatch", "the execution did not run the requested exact SkillRef");
        }
        if (material.report.executionId !== executionId) {
          throw new ExecutionError("binding_mismatch", "the execution report does not belong to the requested execution");
        }
      }
      const mutationId = ensureMutationId(payload, operation);
      let candidate = operation === "promote_after_trial" && material !== null
        ? await getExactCandidate(options, ref)
        : undefined;
      let existingTrial: TrialRecord | undefined;
      if (candidate?.status === "open" && material !== null) {
        const evidenceRef = resultRefFor(material.materialRef);
        for (const id of candidate.trialRecordIds) {
          const record = await options.registry.getEvidenceRecord(id, options.contexts.evidence);
          if (record !== null && "trialId" in record && record.outcome === "observed" &&
              record.contentHash === ref.contentHash && record.evidenceRefs.includes(evidenceRef)) {
            existingTrial = record;
            break;
          }
        }
      }
      let trial: RecordTrialResult | { recorded: true; outcome: "observed"; recordId: string };
      if (existingTrial !== undefined) {
        trial = { recorded: true, outcome: "observed", recordId: existingTrial.trialId };
      } else {
        const recorder = createSkillEvidenceRecorder({
          registry: options.registry,
          materialStore: options.materialStore,
          resolveOutputContract: options.resolveOutputContract,
        });
        const usageView = operation === "record_usage" && material !== null && releaseId === undefined
          ? await options.registry.getExact(ref, options.contexts.evidence)
          : undefined;
        const expectedRevision = payload.expectedRevision !== undefined
          ? payload.expectedRevision as number
          : usageView?.aggregateRevision ?? (material === null
            ? 0
            : await resolveExpectedRevisionForRef(options, payload, ref, options.contexts.evidence));
        const evidenceInput = { executionId, expectedRevision, ref, sessionId: trustedSessionId, mutationId };
        if (operation === "record_usage") {
          let usageReleaseId = releaseId;
          if (usageReleaseId === undefined) {
            const activeReleases = usageView?.releases.filter((entry) => entry.status === "active");
            if (activeReleases?.length !== 1) {
              throw new ExecutionError("invalid_input", "pass an exact releaseId when the execution's Skill lacks a unique active release");
            }
            usageReleaseId = activeReleases[0]!.releaseId;
          }
          return recorder.recordUsage({ ...evidenceInput, releaseId: usageReleaseId }, options.contexts.evidence);
        }
        trial = await recorder.recordTrial({
          ...evidenceInput,
          mutationId: operation === "record_trial" ? mutationId : `${mutationId}:trial`,
        }, options.contexts.evidence);
      }
      if (operation === "record_trial") return trial;
      if (!trial.recorded || trial.outcome !== "observed") {
        return { promoted: false, trial, reason: "trial_not_observed" };
      }
      if (existingTrial === undefined) candidate = await getExactCandidate(options, ref);
      if (candidate === undefined) {
        throw new ExecutionError("invalid_input", "Expected an exact candidate");
      }
      if (!candidate.validationRecordIds.length || !trial.recordId || !candidate.trialRecordIds.includes(trial.recordId)) {
        throw new ExecutionError("invalid_input", "Candidate lacks validation or exact trial evidence");
      }
      const publish = await options.registry.publish(
        {
          target: {
            type: "candidate",
            namespace: ref.namespace,
            skillId: ref.skillId,
            candidateRevision: candidate.candidate.candidateRevision,
          },
          expectedRevision: await resolveExpectedRevisionForRef(options, {}, ref, options.contexts.candidate),
          mutationId: `${mutationId}:publish`,
          ...(payload.policyRef === undefined ? {} : { policyRef: payload.policyRef as string }),
        },
        options.contexts.publish,
      );
      options.onSkillRefMutated?.(
        ref,
        "release",
        artifactDetails(candidate.definition),
      );
      return { promoted: true, trial, publish };
    }
    case "publish": {
      const mutationId = ensureMutationId(payload, operation);
      let publishPayload: Record<string, unknown> = {
        ...payload,
        mutationId,
      };
      let resolvedRefForRevision: SkillRef | undefined;
      let revisionLookupContext: RegistryContext = options.contexts.publish;
      if (isPlainRecord(payload.target) && payload.target.type === "base") {
        const baseRef = await resolveSkillRefValue(
          payload.target.ref,
          "payload.target.ref",
          options.resolveSkillName,
        );
        resolvedRefForRevision = baseRef;
        revisionLookupContext = options.contexts.publish;
        publishPayload = {
          ...publishPayload,
          target: { ...payload.target, ref: baseRef },
        };
      } else if (
        isPlainRecord(payload.target) &&
        payload.target.type === "candidate" &&
        publishPayload.expectedRevision === undefined &&
        typeof payload.target.namespace === "string" &&
        payload.target.namespace.trim().length > 0 &&
        typeof payload.target.skillId === "string" &&
        payload.target.skillId.trim().length > 0 &&
        typeof payload.target.candidateRevision === "number" &&
        Number.isInteger(payload.target.candidateRevision) &&
        payload.target.candidateRevision >= 1
      ) {
        const candidateTarget = payload.target;
        // Candidate metadata requires candidate-read visibility; use contexts.candidate.
        const summaries = await options.registry.listAuthorized(
          {
            namespaces: [candidateTarget.namespace as string],
            includeCandidates: true,
          },
          options.contexts.candidate,
        );
        const match = summaries.find(
          (summary) =>
            summary.namespace === candidateTarget.namespace &&
            summary.skillId === candidateTarget.skillId &&
            summary.candidateRevision === candidateTarget.candidateRevision,
        );
        if (match !== undefined) {
          resolvedRefForRevision = {
            namespace: match.namespace,
            skillId: match.skillId,
            version: match.version,
            contentHash: match.contentHash,
          };
          revisionLookupContext = options.contexts.candidate;
        }
      } else if (payload.target === undefined && payload.ref !== undefined) {
        const resolvedRef = await resolveSkillRefValue(
          payload.ref,
          "payload.ref",
          options.resolveSkillName,
        );
        resolvedRefForRevision = resolvedRef;
        // Candidate lookup requires candidate-read visibility; use contexts.candidate.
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
        revisionLookupContext =
          candidateMatch !== undefined
            ? options.contexts.candidate
            : options.contexts.publish;
        const target =
          candidateMatch?.candidateRevision !== undefined
            ? {
                type: "candidate" as const,
                namespace: resolvedRef.namespace,
                skillId: resolvedRef.skillId,
                candidateRevision: candidateMatch.candidateRevision,
              }
            : { type: "base" as const, ref: resolvedRef };
        const { ref: _ignoredRef, ...rest } = publishPayload;
        publishPayload = { ...rest, target };
      }
      if (
        publishPayload.expectedRevision === undefined &&
        resolvedRefForRevision !== undefined
      ) {
        publishPayload = {
          ...publishPayload,
          expectedRevision: await resolveExpectedRevisionForRef(
            options,
            publishPayload,
            resolvedRefForRevision,
            revisionLookupContext,
          ),
        };
      }
      const result = await options.registry.publish(
        publishPayload as unknown as PublishInput,
        options.contexts.publish,
      );
      const publishedRef = mutatedRefOf(result);
      if (publishedRef !== undefined) {
        const publishedView = await options.registry
          .getExact(publishedRef, options.contexts.publish)
          .catch(() => null);
        options.onSkillRefMutated?.(
          publishedRef,
          "release",
          publishedView === null
            ? undefined
            : artifactDetails(publishedView.definition),
        );
      }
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
      const mutationId = ensureMutationId(payload, operation);
      const expectedRevision = await resolveExpectedRevisionForRef(
        options,
        payload,
        ref,
        options.contexts.lifecycle,
      );
      const input = {
        ...(payload as unknown as ReleaseLifecycleInput),
        mutationId,
        expectedRevision,
        ref,
      };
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
  const guideSuffix =
    options.authoringGuideHint !== undefined &&
    options.authoringGuideHint.trim().length > 0
      ? ` ${options.authoringGuideHint.trim()}`
      : "";
  const tool: RegisteredTool = {
    name: SKILL_MANAGE_TOOL_NAME,
    description:
      `Manage derived Skills (one explicit operation per call). Lifecycle: derive/revise -> validate ({ref}) -> skill__execute trial -> promote_after_trial ({executionId} or {ref, executionId}), or record_trial then publish. Accepts readable skill names or SkillRef for refs and JS dependencies; mutationId and expectedRevision auto-resolve when omitted.${guideSuffix} Truncated output returns {truncated, preview}.`,
    parameters: {
      type: "object",
      properties: {
        op: {
          type: "string",
          enum: [...SKILL_MANAGE_OPERATIONS],
        },
        payload: {
          type: "object",
          description:
            "Operation arguments (e.g. {ref}, {ref, executionId}, or {changeSummary, definition}).",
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
