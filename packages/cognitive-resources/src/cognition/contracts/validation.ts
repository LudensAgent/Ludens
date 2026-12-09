/**
 * Runtime validation at the L5.5 trust boundary.
 *
 * TypeScript types are not a validation boundary. Module output is validated
 * again after every call so unknown fields, unsupported statuses and malformed
 * envelopes are rejected. `domainResults` payloads are the exception: they are
 * trusted in-process module output typed at compile time, so only the envelope
 * is checked and frozen. Diagnostics reuse the frozen L5.0 parser.
 */

import {
  parseConfidence,
  parseEvidenceRef,
  parseFreshness,
  parseResourceDiagnostics,
  parseResourceRef,
  parseResourceScope,
  type EvidenceRef,
  type ResourceDiagnostics,
} from "@ludensagent/cognitive-resources/contracts";
import {
  COGNITIVE_DOMAIN_RESULTS_KEYS,
  COGNITIVE_DOMAIN_RESULT_KINDS,
  type CognitiveDomainResults,
} from "@ludensagent/cognitive-resources/cognition/contracts/domain-results";
import {
  COGNITIVE_ASSESSMENT_STATUSES,
  COGNITIVE_BUDGET_KEYS,
  COGNITIVE_BUDGET_LIMITS,
  COGNITIVE_CONTEXT_CONTRIBUTION_KEYS,
  COGNITIVE_CONTEXT_REQUEST_KEYS,
  COGNITIVE_EVALUATION_REQUEST_KEYS,
  COGNITIVE_EVALUATION_RESULT_KEYS,
  COGNITIVE_EVALUATION_SUBJECT_TYPES,
  COGNITIVE_EVENT_KEYS,
  COGNITIVE_EVENT_RESULT_KEYS,
  COGNITIVE_FINDING_KEYS,
  COGNITIVE_FOLLOW_UP_KEYS,
  COGNITIVE_MODULE_DESCRIPTOR_KEYS,
  COGNITIVE_REFLECTION_REQUEST_KEYS,
  COGNITIVE_REFLECTION_RESULT_KEYS,
  COGNITIVE_STATE_SUMMARY_KEYS,
  VALIDATION_CONDITION_KEYS,
  VALIDATION_CONDITION_KINDS,
  VALIDATION_CONDITION_STATUSES,
  type CognitiveBudget,
  type CognitiveCallContext,
  type CognitiveContextContribution,
  type CognitiveContextRequest,
  type CognitiveEvaluationRequest,
  type CognitiveEvaluationResult,
  type CognitiveEvaluationSubject,
  type CognitiveEvent,
  type CognitiveEventResult,
  type CognitiveFinding,
  type CognitiveFollowUpRequest,
  type CognitiveModuleDescriptor,
  type CognitiveReflectionRequest,
  type CognitiveReflectionResult,
  type CognitiveStateSummary,
  type ValidationCondition,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readAbortSignal,
  readBoolean,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

const MAX_ID_CHARS = 200;
const MAX_VERSION_CHARS = 100;
const MAX_PURPOSE_CHARS = 200;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_HEADLINE_CHARS = 500;
const MAX_FINDING_SUMMARY_CHARS = 2_000;
const MAX_FOLLOW_UP_PURPOSE_CHARS = 500;
const MAX_ARRAY_ENTRIES = COGNITIVE_BUDGET_LIMITS.maxCandidates;

const COGNITIVE_CALL_CONTEXT_KEYS = ["scope", "actorId", "signal"] as const;

function readOptionalDiagnostics(
  object: Record<string, unknown>,
  path: string,
): ResourceDiagnostics | undefined {
  if (object.diagnostics === undefined) {
    return undefined;
  }
  return parseResourceDiagnostics(
    object.diagnostics,
    `${path}.diagnostics`,
  );
}

export function parseCognitiveBudget(
  value: unknown,
  path = "budget",
): CognitiveBudget {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_BUDGET_KEYS, path);
  const parsed: CognitiveBudget = {
    maxDepth: readNonNegativeInteger(object.maxDepth, `${path}.maxDepth`),
    maxCandidates: readNonNegativeInteger(
      object.maxCandidates,
      `${path}.maxCandidates`,
    ),
    maxTasks: readNonNegativeInteger(object.maxTasks, `${path}.maxTasks`),
    maxAnalysisMs: readNonNegativeInteger(
      object.maxAnalysisMs,
      `${path}.maxAnalysisMs`,
    ),
    ...(object.maxResultBytes === undefined
      ? {}
      : {
          maxResultBytes: readNonNegativeInteger(
            object.maxResultBytes,
            `${path}.maxResultBytes`,
          ),
        }),
    ...(object.maxDomainResults === undefined
      ? {}
      : {
          maxDomainResults: readNonNegativeInteger(
            object.maxDomainResults,
            `${path}.maxDomainResults`,
          ),
        }),
  };
  for (const key of COGNITIVE_BUDGET_KEYS) {
    const value = parsed[key];
    if (value !== undefined && value > COGNITIVE_BUDGET_LIMITS[key]) {
      throw invalid(
        `${path}.${key}`,
        `must be at most ${COGNITIVE_BUDGET_LIMITS[key]}`,
      );
    }
  }
  return deepFreeze(parsed);
}

export function parseCognitiveCallContext(
  value: unknown,
  path = "context",
): CognitiveCallContext {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_CALL_CONTEXT_KEYS, path);
  const actorId = readOptionalString(object, "actorId", path, MAX_ID_CHARS);
  return deepFreeze({
    scope: parseResourceScope(object.scope, `${path}.scope`),
    ...(actorId === undefined ? {} : { actorId }),
    ...(object.signal === undefined
      ? {}
      : { signal: readAbortSignal(object.signal, `${path}.signal`) }),
  });
}

export function parseCognitiveModuleDescriptor(
  value: unknown,
  path = "module",
): CognitiveModuleDescriptor {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_MODULE_DESCRIPTOR_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    version: readBoundedString(
      object.version,
      `${path}.version`,
      MAX_VERSION_CHARS,
    ),
    purposes: readStringArray(
      object.purposes,
      `${path}.purposes`,
      MAX_ARRAY_ENTRIES,
      MAX_PURPOSE_CHARS,
    ),
  });
}

export function parseCognitiveFinding(
  value: unknown,
  path = "finding",
): CognitiveFinding {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_FINDING_KEYS, path);
  const references = readBoundedArray(
    object.references,
    `${path}.references`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseEvidenceRef(entry, `${path}.references[${index}]`),
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readBoundedString(object.kind, `${path}.kind`, MAX_ID_CHARS),
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_FINDING_SUMMARY_CHARS,
    ),
    references,
    ...(object.confidence === undefined
      ? {}
      : {
          confidence: parseConfidence(
            object.confidence,
            `${path}.confidence`,
          ),
        }),
    ...(object.freshness === undefined
      ? {}
      : {
          freshness: parseFreshness(object.freshness, `${path}.freshness`),
        }),
  });
}

function parseFindingArray(
  value: unknown,
  path: string,
): readonly CognitiveFinding[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseCognitiveFinding(entry, `${path}[${index}]`),
  );
}

function parseEvidenceArray(
  value: unknown,
  path: string,
): readonly EvidenceRef[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) => parseEvidenceRef(entry, `${path}[${index}]`),
  );
}

export function parseCognitiveStateSummary(
  value: unknown,
  path = "state",
): CognitiveStateSummary {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_STATE_SUMMARY_KEYS, path);
  const projectId = readOptionalString(
    object,
    "projectId",
    path,
    MAX_ID_CHARS,
  );
  const planId = readOptionalString(object, "planId", path, MAX_ID_CHARS);
  const phase = readOptionalString(object, "phase", path, MAX_ID_CHARS);
  const status = readOptionalString(object, "status", path, MAX_ID_CHARS);
  return deepFreeze({
    headline: readBoundedString(
      object.headline,
      `${path}.headline`,
      MAX_HEADLINE_CHARS,
    ),
    ...(projectId === undefined ? {} : { projectId }),
    ...(planId === undefined ? {} : { planId }),
    ...(phase === undefined ? {} : { phase }),
    ...(status === undefined ? {} : { status }),
  });
}

export function parseCognitiveFollowUpRequest(
  value: unknown,
  path = "followUp",
): CognitiveFollowUpRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_FOLLOW_UP_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    purpose: readBoundedString(
      object.purpose,
      `${path}.purpose`,
      MAX_FOLLOW_UP_PURPOSE_CHARS,
    ),
    ...(object.resource === undefined
      ? {}
      : { resource: parseResourceRef(object.resource, `${path}.resource`) }),
  });
}

export function parseValidationCondition(
  value: unknown,
  path = "validationCondition",
): ValidationCondition {
  const object = readRecord(value, path);
  assertKnownKeys(object, VALIDATION_CONDITION_KEYS, path);
  const status = readOneOf(
    object.status,
    VALIDATION_CONDITION_STATUSES,
    `${path}.status`,
  );
  const evidence = readBoundedArray(
    object.evidence,
    `${path}.evidence`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseEvidenceRef(entry, `${path}.evidence[${index}]`),
  );
  if (
    (status === "satisfied" || status === "violated") &&
    evidence.length === 0
  ) {
    throw invalid(
      `${path}.evidence`,
      `must contain evidence when the condition is ${status}`,
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_SUMMARY_CHARS,
    ),
    kind: readOneOf(
      object.kind,
      VALIDATION_CONDITION_KINDS,
      `${path}.kind`,
    ),
    status,
    evidence,
  });
}

function parseFollowUpArray(
  value: unknown,
  path: string,
): readonly CognitiveFollowUpRequest[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) =>
      parseCognitiveFollowUpRequest(entry, `${path}[${index}]`),
  );
}

export function parseCognitiveContextRequest(
  value: unknown,
  path = "request",
): CognitiveContextRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_CONTEXT_REQUEST_KEYS, path);
  const projectId = readOptionalString(
    object,
    "projectId",
    path,
    MAX_ID_CHARS,
  );
  const planId = readOptionalString(object, "planId", path, MAX_ID_CHARS);
  return deepFreeze({
    context: parseCognitiveCallContext(object.context, `${path}.context`),
    topic: readBoundedString(object.topic, `${path}.topic`, MAX_SUMMARY_CHARS),
    ...(projectId === undefined ? {} : { projectId }),
    ...(planId === undefined ? {} : { planId }),
    ...(object.moduleIds === undefined
      ? {}
      : {
          moduleIds: readStringArray(
            object.moduleIds,
            `${path}.moduleIds`,
            MAX_ARRAY_ENTRIES,
            MAX_ID_CHARS,
          ),
        }),
    ...(object.budget === undefined
      ? {}
      : { budget: parseCognitiveBudget(object.budget, `${path}.budget`) }),
  });
}

export function parseCognitiveContextContribution(
  value: unknown,
  path = "contribution",
): CognitiveContextContribution {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_CONTEXT_CONTRIBUTION_KEYS, path);
  const diagnostics = readOptionalDiagnostics(object, path);
  return deepFreeze({
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_SUMMARY_CHARS,
    ),
    findings: parseFindingArray(object.findings, `${path}.findings`),
    references: parseEvidenceArray(object.references, `${path}.references`),
    ...(object.state === undefined
      ? {}
      : {
          state: parseCognitiveStateSummary(object.state, `${path}.state`),
        }),
    ...(object.followUp === undefined
      ? {}
      : {
          followUp: parseFollowUpArray(
            object.followUp,
            `${path}.followUp`,
          ),
        }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

function parseEvaluationSubject(
  value: unknown,
  path: string,
): CognitiveEvaluationSubject {
  const object = readRecord(value, path);
  const kind = readOneOf(
    object.kind,
    COGNITIVE_EVALUATION_SUBJECT_TYPES,
    `${path}.kind`,
  );
  assertKnownKeys(object, ["kind", "projectId"], path);
  return deepFreeze({
    kind,
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
  });
}

export function parseCognitiveEvaluationRequest(
  value: unknown,
  path = "request",
): CognitiveEvaluationRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_EVALUATION_REQUEST_KEYS, path);
  return deepFreeze({
    context: parseCognitiveCallContext(object.context, `${path}.context`),
    subject: parseEvaluationSubject(object.subject, `${path}.subject`),
    ...(object.moduleIds === undefined
      ? {}
      : {
          moduleIds: readStringArray(
            object.moduleIds,
            `${path}.moduleIds`,
            MAX_ARRAY_ENTRIES,
            MAX_ID_CHARS,
          ),
        }),
    ...(object.budget === undefined
      ? {}
      : { budget: parseCognitiveBudget(object.budget, `${path}.budget`) }),
  });
}

/**
 * Envelope validation for module-produced typed payloads. Payloads are trusted
 * in-process module output typed at compile time; this boundary validates the
 * envelope (`kind` + object value) and freezes it. It does not independently
 * re-parse every domain field, and `kind` is not yet bound to module identity.
 */
export function parseCognitiveDomainResults(
  value: unknown,
  path = "domainResults",
): CognitiveDomainResults {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_DOMAIN_RESULTS_KEYS, path);
  const kind = readOneOf(
    object.kind,
    COGNITIVE_DOMAIN_RESULT_KINDS,
    `${path}.kind`,
  );
  const payload = readRecord(object.value, `${path}.value`);
  const truncated =
    object.truncated === undefined
      ? undefined
      : readBoolean(object.truncated, `${path}.truncated`);
  const omittedEntries =
    object.omittedEntries === undefined
      ? undefined
      : readNonNegativeInteger(
          object.omittedEntries,
          `${path}.omittedEntries`,
        );
  if (truncated === true && omittedEntries === undefined) {
    throw invalid(
      `${path}.omittedEntries`,
      "is required when the payload is truncated",
    );
  }
  if (truncated !== true && omittedEntries !== undefined) {
    throw invalid(
      `${path}.truncated`,
      "must be true when omittedEntries is present",
    );
  }
  return deepFreeze({
    kind,
    value: payload,
    ...(truncated === undefined ? {} : { truncated }),
    ...(omittedEntries === undefined ? {} : { omittedEntries }),
  } as CognitiveDomainResults);
}

export function parseCognitiveEvaluationResult(
  value: unknown,
  path = "result",
): CognitiveEvaluationResult {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_EVALUATION_RESULT_KEYS, path);
  const diagnostics = readOptionalDiagnostics(object, path);
  const domainResults =
    object.domainResults === undefined
      ? undefined
      : parseCognitiveDomainResults(object.domainResults, `${path}.domainResults`);
  return deepFreeze({
    status: readOneOf(
      object.status,
      COGNITIVE_ASSESSMENT_STATUSES,
      `${path}.status`,
    ),
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_SUMMARY_CHARS,
    ),
    findings: parseFindingArray(object.findings, `${path}.findings`),
    references: parseEvidenceArray(object.references, `${path}.references`),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(domainResults === undefined ? {} : { domainResults }),
  });
}

export function parseCognitiveEvent(
  value: unknown,
  path = "event",
): CognitiveEvent {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_EVENT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    type: readBoundedString(object.type, `${path}.type`, MAX_ID_CHARS),
    occurredAt: readNonNegativeInteger(
      object.occurredAt,
      `${path}.occurredAt`,
    ),
    context: parseCognitiveCallContext(object.context, `${path}.context`),
    ...(object.subject === undefined
      ? {}
      : { subject: parseResourceRef(object.subject, `${path}.subject`) }),
  });
}

export function parseCognitiveEventResult(
  value: unknown,
  path = "result",
): CognitiveEventResult {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_EVENT_RESULT_KEYS, path);
  const summary = readOptionalString(
    object,
    "summary",
    path,
    MAX_SUMMARY_CHARS,
  );
  const diagnostics = readOptionalDiagnostics(object, path);
  return deepFreeze({
    accepted: readBoolean(object.accepted, `${path}.accepted`),
    ...(summary === undefined ? {} : { summary }),
    ...(object.findings === undefined
      ? {}
      : { findings: parseFindingArray(object.findings, `${path}.findings`) }),
    ...(object.references === undefined
      ? {}
      : {
          references: parseEvidenceArray(
            object.references,
            `${path}.references`,
          ),
        }),
    ...(object.followUp === undefined
      ? {}
      : {
          followUp: parseFollowUpArray(
            object.followUp,
            `${path}.followUp`,
          ),
        }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

export function parseCognitiveReflectionRequest(
  value: unknown,
  path = "request",
): CognitiveReflectionRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_REFLECTION_REQUEST_KEYS, path);
  return deepFreeze({
    context: parseCognitiveCallContext(object.context, `${path}.context`),
    topic: readBoundedString(object.topic, `${path}.topic`, MAX_SUMMARY_CHARS),
    ...(object.moduleIds === undefined
      ? {}
      : {
          moduleIds: readStringArray(
            object.moduleIds,
            `${path}.moduleIds`,
            MAX_ARRAY_ENTRIES,
            MAX_ID_CHARS,
          ),
        }),
    ...(object.budget === undefined
      ? {}
      : { budget: parseCognitiveBudget(object.budget, `${path}.budget`) }),
  });
}

export function parseCognitiveReflectionResult(
  value: unknown,
  path = "result",
): CognitiveReflectionResult {
  const object = readRecord(value, path);
  assertKnownKeys(object, COGNITIVE_REFLECTION_RESULT_KEYS, path);
  const diagnostics = readOptionalDiagnostics(object, path);
  return deepFreeze({
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_SUMMARY_CHARS,
    ),
    findings: parseFindingArray(object.findings, `${path}.findings`),
    references: parseEvidenceArray(object.references, `${path}.references`),
    ...(object.followUp === undefined
      ? {}
      : {
          followUp: parseFollowUpArray(
            object.followUp,
            `${path}.followUp`,
          ),
        }),
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}
