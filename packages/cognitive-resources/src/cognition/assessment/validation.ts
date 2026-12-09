/**
 * Runtime validation for assessments and plan attempts.
 *
 * Verified/not-verified/failed checks require evidence. A stored assessment's
 * status must equal the deterministic aggregate of its checks, so a caller
 * cannot persist `complete` without verified checks. A plan attempt is a
 * finished attempt with an explicit outcome, not an inferred plan status.
 */

import {
  parseConfidence,
  parseResourceRef,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  COGNITIVE_ASSESSMENT_STATUSES,
  type CognitiveAssessmentStatus,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";
import { aggregateAssessmentStatus } from "@ludensagent/cognitive-resources/cognition/assessment/status";
import { parseProjectProgress } from "@ludensagent/cognitive-resources/cognition/projects/validation";
import {
  collectIds,
  parseEvidenceArray,
  parseExactRevisionRef,
} from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  ASSESSMENT_CHECK_KEYS,
  ASSESSMENT_CHECK_STATUSES,
  ASSESSMENT_KEYS,
  CREATE_ASSESSMENT_INPUT_KEYS,
  ASSESSMENT_KINDS,
  ASSESSMENT_RISK_KEYS,
  ASSESSMENT_RISK_LIKELIHOODS,
  ASSESSMENT_RISK_SEVERITIES,
  ATTEMPT_BLOCKER_KEYS,
  ATTEMPT_BLOCKER_KINDS,
  PLAN_ATTEMPT_KEYS,
  PLAN_ATTEMPT_STATUSES,
  type Assessment,
  type AssessmentCheck,
  type AssessmentKind,
  type AssessmentRisk,
  type AttemptBlocker,
  type PlanAttempt,
} from "@ludensagent/cognitive-resources/cognition/assessment/types";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_ARRAY_ENTRIES = 256;

export function parseAssessmentCheck(
  value: unknown,
  path = "check",
): AssessmentCheck {
  const object = readRecord(value, path);
  assertKnownKeys(object, ASSESSMENT_CHECK_KEYS, path);
  const status = readOneOf(
    object.status,
    ASSESSMENT_CHECK_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  if (
    (status === "verified" ||
      status === "not-verified" ||
      status === "failed") &&
    evidence.length === 0
  ) {
    throw invalid(
      `${path}.evidence`,
      `must contain evidence when the check is ${status}`,
    );
  }
  const observed = readOptionalString(
    object,
    "observed",
    path,
    MAX_TEXT_CHARS,
  );
  const difference = readOptionalString(
    object,
    "difference",
    path,
    MAX_TEXT_CHARS,
  );
  if (
    (status === "verified" ||
      status === "not-verified" ||
      status === "failed") &&
    observed === undefined
  ) {
    throw invalid(
      `${path}.observed`,
      `is required when the check is ${status}`,
    );
  }
  if (
    (status === "verified" ||
      status === "not-verified" ||
      status === "failed") &&
    difference === undefined
  ) {
    throw invalid(
      `${path}.difference`,
      `is required when the check is ${status}`,
    );
  }
  const observedAt =
    object.observedAt === undefined
      ? undefined
      : readNonNegativeInteger(object.observedAt, `${path}.observedAt`);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_TEXT_CHARS,
    ),
    expected: readBoundedString(
      object.expected,
      `${path}.expected`,
      MAX_TEXT_CHARS,
    ),
    ...(observed === undefined ? {} : { observed }),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(difference === undefined ? {} : { difference }),
    status,
    evidence,
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    ...(note === undefined ? {} : { note }),
  });
}

function parseTarget(
  kind: AssessmentKind,
  value: unknown,
  path: string,
): ResourceRef {
  if (kind === "plan") {
    return parseExactRevisionRef(value, "plan", path);
  }
  if (kind === "blueprint") {
    return parseExactRevisionRef(value, "blueprint", path);
  }
  if (kind === "construction") {
    return parseExactRevisionRef(value, "construction-plan", path);
  }
  // Resource and risk assessments may target a ref without a revision.
  return parseResourceRef(value, path);
}

export function parseAssessmentRisk(
  value: unknown,
  path = "risk",
): AssessmentRisk {
  const object = readRecord(value, path);
  assertKnownKeys(object, ASSESSMENT_RISK_KEYS, path);
  const mitigation = readOptionalString(
    object,
    "mitigation",
    path,
    MAX_TEXT_CHARS,
  );
  return deepFreeze({
    severity: readOneOf(
      object.severity,
      ASSESSMENT_RISK_SEVERITIES,
      `${path}.severity`,
    ),
    likelihood: readOneOf(
      object.likelihood,
      ASSESSMENT_RISK_LIKELIHOODS,
      `${path}.likelihood`,
    ),
    ...(mitigation === undefined ? {} : { mitigation }),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
  });
}

/**
 * Checks are parsed once to derive the status, then the stored-shape parser
 * re-reads them to validate the complete assessment. The aggregate equality
 * check keeps both views consistent.
 */
export function parseAssessmentDraft(
  value: unknown,
  path = "assessment",
): Assessment {
  const object = readRecord(value, path);
  assertKnownKeys(object, CREATE_ASSESSMENT_INPUT_KEYS, path);
  const at = readNonNegativeInteger(object.at, `${path}.at`);
  const checks = readBoundedArray(
    object.checks,
    `${path}.checks`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseAssessmentCheck(entry, `${path}.checks[${index}]`),
  );
  return parseAssessment(
    {
      id: object.id,
      kind: object.kind,
      ...(object.projectId === undefined ? {} : { projectId: object.projectId }),
      target: object.target,
      status: aggregateAssessmentStatus(checks),
      summary: object.summary,
      checks: object.checks,
      ...(object.progress === undefined ? {} : { progress: object.progress }),
      ...(object.risk === undefined ? {} : { risk: object.risk }),
      affectedTaskIds: object.affectedTaskIds ?? [],
      evidence: object.evidence ?? [],
      confidence: object.confidence,
      createdAt: at,
    },
    path,
  );
}

export function parseAssessment(
  value: unknown,
  path = "assessment",
): Assessment {
  const object = readRecord(value, path);
  assertKnownKeys(object, ASSESSMENT_KEYS, path);
  const kind = readOneOf(object.kind, ASSESSMENT_KINDS, `${path}.kind`);
  const projectId = readOptionalString(object, "projectId", path, MAX_ID_CHARS);
  const checks = readBoundedArray(
    object.checks,
    `${path}.checks`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseAssessmentCheck(entry, `${path}.checks[${index}]`),
  );
  collectIds(checks, `${path}.checks`, "check");
  if (checks.length === 0) {
    throw invalid(
      `${path}.checks`,
      "must contain at least one assessment check",
    );
  }
  const status: CognitiveAssessmentStatus = readOneOf(
    object.status,
    COGNITIVE_ASSESSMENT_STATUSES,
    `${path}.status`,
  );
  const expectedStatus = aggregateAssessmentStatus(checks);
  if (status !== expectedStatus) {
    throw invalid(
      `${path}.status`,
      `must equal the aggregate check status ${expectedStatus}`,
    );
  }
  const progress =
    object.progress === undefined
      ? undefined
      : parseProjectProgress(object.progress, `${path}.progress`);
  const risk =
    object.risk === undefined
      ? undefined
      : parseAssessmentRisk(object.risk, `${path}.risk`);
  if ((kind === "risk") !== (risk !== undefined)) {
    throw invalid(
      `${path}.risk`,
      "must be present exactly for a risk assessment",
    );
  }
  const affectedTaskIds =
    object.affectedTaskIds === undefined
      ? []
      : readStringArray(
          object.affectedTaskIds,
          `${path}.affectedTaskIds`,
          MAX_ARRAY_ENTRIES,
          MAX_ID_CHARS,
        );
  if (
    kind !== "plan" &&
    kind !== "construction" &&
    affectedTaskIds.length > 0
  ) {
    throw invalid(
      `${path}.affectedTaskIds`,
      "must be empty for blueprint/resource/risk assessments",
    );
  }
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind,
    ...(projectId === undefined ? {} : { projectId }),
    target: parseTarget(kind, object.target, `${path}.target`),
    status,
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_TEXT_CHARS,
    ),
    checks,
    ...(progress === undefined ? {} : { progress }),
    ...(risk === undefined ? {} : { risk }),
    affectedTaskIds,
    evidence,
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
  });
}

export function parseAttemptBlocker(
  value: unknown,
  path = "blocker",
): AttemptBlocker {
  const object = readRecord(value, path);
  assertKnownKeys(object, ATTEMPT_BLOCKER_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(
      object.kind,
      ATTEMPT_BLOCKER_KINDS,
      `${path}.kind`,
    ),
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_TEXT_CHARS,
    ),
    ...(object.resource === undefined
      ? {}
      : {
          resource: parseResourceRef(
            object.resource,
            `${path}.resource`,
          ),
        }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

function parseAttemptPlanRef(value: unknown, path: string): ResourceRef {
  const ref = parseResourceRef(value, path);
  if (ref.revision === undefined) {
    throw invalid(`${path}.revision`, "must anchor an exact revision");
  }
  if (ref.resourceType !== "plan" && ref.resourceType !== "construction-plan") {
    throw invalid(
      `${path}.resourceType`,
      'must be "plan" or "construction-plan"',
    );
  }
  return ref;
}

export function parsePlanAttempt(
  value: unknown,
  path = "planAttempt",
): PlanAttempt {
  const object = readRecord(value, path);
  assertKnownKeys(object, PLAN_ATTEMPT_KEYS, path);
  const projectId = readOptionalString(object, "projectId", path, MAX_ID_CHARS);
  const status = readOneOf(
    object.status,
    PLAN_ATTEMPT_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  const outcome = parseEvidenceArray(object.outcome, `${path}.outcome`);
  const blockers = readBoundedArray(
    object.blockers,
    `${path}.blockers`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseAttemptBlocker(entry, `${path}.blockers[${index}]`),
  );
  collectIds(blockers, `${path}.blockers`, "blocker");
  const startedAt = readNonNegativeInteger(
    object.startedAt,
    `${path}.startedAt`,
  );
  const completedAt = readNonNegativeInteger(
    object.completedAt,
    `${path}.completedAt`,
  );
  if (completedAt < startedAt) {
    throw invalid(`${path}.completedAt`, "must not precede startedAt");
  }
  if (
    (status === "completed" || status === "partial") &&
    outcome.length === 0
  ) {
    throw invalid(
      `${path}.outcome`,
      `must contain observed outcome evidence when the attempt is ${status}`,
    );
  }
  if (status === "failed" && evidence.length === 0) {
    throw invalid(
      `${path}.evidence`,
      "must contain failure evidence when the attempt failed",
    );
  }
  if (status === "blocked" && blockers.length === 0) {
    throw invalid(
      `${path}.blockers`,
      "must contain at least one blocker when the attempt is blocked",
    );
  }
  const taskId = readOptionalString(object, "taskId", path, MAX_ID_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    ...(projectId === undefined ? {} : { projectId }),
    planRef: parseAttemptPlanRef(object.planRef, `${path}.planRef`),
    ...(taskId === undefined ? {} : { taskId }),
    status,
    evidence,
    outcome,
    blockers,
    startedAt,
    completedAt,
  });
}
