/**
 * Runtime validation for design studies.
 *
 * Every requirement must be explicitly covered by every alternative; an
 * omission is not treated as "uncovered" or "not needed". Claims of full or
 * partial coverage require evidence.
 */

import {
  parseConfidence,
  parseResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  parseProjectConstraint,
  parseQuantity,
} from "@ludensagent/cognitive-resources/cognition/projects/validation";
import type { ProjectConstraint } from "@ludensagent/cognitive-resources/cognition/projects/types";
import {
  collectIds,
  parseEvidenceArray,
  parseOptionalEvidence,
  parseResourceRefArray,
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
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  DESIGN_ALTERNATIVE_KEYS,
  DESIGN_COVERAGE_KEYS,
  DESIGN_COVERAGE_STATUSES,
  DESIGN_REQUIREMENT_KEYS,
  DESIGN_REQUIREMENT_KINDS,
  DESIGN_REQUIREMENT_PRIORITIES,
  DESIGN_RESOURCE_ESTIMATE_KEYS,
  DESIGN_RISK_KEYS,
  DESIGN_RISK_KINDS,
  DESIGN_RISK_LIKELIHOODS,
  DESIGN_RISK_SEVERITIES,
  DESIGN_STUDY_KEYS,
  DESIGN_TRADEOFF_KEYS,
  type DesignAlternative,
  type DesignCoverage,
  type DesignRequirement,
  type DesignResourceEstimate,
  type DesignRisk,
  type DesignStudy,
  type DesignTradeoff,
} from "@ludensagent/cognitive-resources/cognition/design/types";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_DIMENSION_CHARS = 200;
const MAX_ARRAY_ENTRIES = 256;

export function parseDesignRequirement(
  value: unknown,
  path = "requirement",
): DesignRequirement {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_REQUIREMENT_KEYS, path);
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_TEXT_CHARS,
    ),
    kind: readOneOf(
      object.kind,
      DESIGN_REQUIREMENT_KINDS,
      `${path}.kind`,
    ),
    priority: readOneOf(
      object.priority,
      DESIGN_REQUIREMENT_PRIORITIES,
      `${path}.priority`,
    ),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseDesignCoverage(
  value: unknown,
  path = "coverage",
): DesignCoverage {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_COVERAGE_KEYS, path);
  const status = readOneOf(
    object.status,
    DESIGN_COVERAGE_STATUSES,
    `${path}.status`,
  );
  const evidence = parseEvidenceArray(
    object.evidence,
    `${path}.evidence`,
  );
  if (
    (status === "covered" || status === "partial") &&
    evidence.length === 0
  ) {
    throw invalid(
      `${path}.evidence`,
      `must contain evidence when coverage is ${status}`,
    );
  }
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    requirementId: readBoundedString(
      object.requirementId,
      `${path}.requirementId`,
      MAX_ID_CHARS,
    ),
    status,
    ...(note === undefined ? {} : { note }),
    evidence,
  });
}

export function parseDesignTradeoff(
  value: unknown,
  path = "tradeoff",
): DesignTradeoff {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_TRADEOFF_KEYS, path);
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    dimension: readBoundedString(
      object.dimension,
      `${path}.dimension`,
      MAX_DIMENSION_CHARS,
    ),
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_TEXT_CHARS,
    ),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseDesignRisk(
  value: unknown,
  path = "risk",
): DesignRisk {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_RISK_KEYS, path);
  const mitigation = readOptionalString(
    object,
    "mitigation",
    path,
    MAX_TEXT_CHARS,
  );
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(object.kind, DESIGN_RISK_KINDS, `${path}.kind`),
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_TEXT_CHARS,
    ),
    severity: readOneOf(
      object.severity,
      DESIGN_RISK_SEVERITIES,
      `${path}.severity`,
    ),
    likelihood: readOneOf(
      object.likelihood,
      DESIGN_RISK_LIKELIHOODS,
      `${path}.likelihood`,
    ),
    ...(mitigation === undefined ? {} : { mitigation }),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseDesignResourceEstimate(
  value: unknown,
  path = "estimate",
): DesignResourceEstimate {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_RESOURCE_ESTIMATE_KEYS, path);
  const evidence = parseOptionalEvidence(object, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    ...(object.amount === undefined
      ? {}
      : { amount: parseQuantity(object.amount, `${path}.amount`) }),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    ...(evidence === undefined ? {} : { evidence }),
  });
}

export function parseDesignAlternative(
  value: unknown,
  path = "alternative",
): DesignAlternative {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_ALTERNATIVE_KEYS, path);
  const coverage = readBoundedArray(
    object.coverage,
    `${path}.coverage`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignCoverage(entry, `${path}.coverage[${index}]`),
  );
  const coverageByRequirement = new Map<string, DesignCoverage>();
  coverage.forEach((entry, index) => {
    if (coverageByRequirement.has(entry.requirementId)) {
      throw invalid(
        `${path}.coverage[${index}].requirementId`,
        "must not repeat another coverage entry",
      );
    }
    coverageByRequirement.set(entry.requirementId, entry);
  });

  const constraints: readonly ProjectConstraint[] = readBoundedArray(
    object.constraints,
    `${path}.constraints`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseProjectConstraint(entry, `${path}.constraints[${index}]`),
  );
  collectIds(constraints, `${path}.constraints`, "constraint");
  const tradeoffs = readBoundedArray(
    object.tradeoffs,
    `${path}.tradeoffs`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignTradeoff(entry, `${path}.tradeoffs[${index}]`),
  );
  collectIds(tradeoffs, `${path}.tradeoffs`, "tradeoff");
  const risks = readBoundedArray(
    object.risks,
    `${path}.risks`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignRisk(entry, `${path}.risks[${index}]`),
  );
  collectIds(risks, `${path}.risks`, "risk");
  const resourceEstimates = readBoundedArray(
    object.resourceEstimates,
    `${path}.resourceEstimates`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignResourceEstimate(
      entry,
      `${path}.resourceEstimates[${index}]`,
    ),
  );
  collectIds(
    resourceEstimates,
    `${path}.resourceEstimates`,
    "resource estimate",
  );
  const spatialRefs = parseResourceRefArray(
    object.spatialRefs,
    `${path}.spatialRefs`,
  );

  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    title: readBoundedString(object.title, `${path}.title`, MAX_ID_CHARS),
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_TEXT_CHARS,
    ),
    coverage,
    constraints,
    tradeoffs,
    risks,
    resourceEstimates,
    spatialRefs,
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

export function parseDesignStudy(
  value: unknown,
  path = "designStudy",
): DesignStudy {
  const object = readRecord(value, path);
  assertKnownKeys(object, DESIGN_STUDY_KEYS, path);
  const requirements = readBoundedArray(
    object.requirements,
    `${path}.requirements`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignRequirement(entry, `${path}.requirements[${index}]`),
  );
  const requirementById = collectIds(
    requirements,
    `${path}.requirements`,
    "requirement",
  );
  const alternatives = readBoundedArray(
    object.alternatives,
    `${path}.alternatives`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseDesignAlternative(entry, `${path}.alternatives[${index}]`),
  );
  collectIds(alternatives, `${path}.alternatives`, "alternative");
  if (alternatives.length === 0) {
    throw invalid(
      `${path}.alternatives`,
      "must contain at least one alternative",
    );
  }
  alternatives.forEach((alternative, index) => {
    for (const requirement of requirements) {
      if (
        !alternative.coverage.some(
          (entry) => entry.requirementId === requirement.id,
        )
      ) {
        throw invalid(
          `${path}.alternatives[${index}].coverage`,
          `must cover requirement ${requirement.id} explicitly`,
        );
      }
    }
    for (const coverage of alternative.coverage) {
      if (!requirementById.has(coverage.requirementId)) {
        throw invalid(
          `${path}.alternatives[${index}].coverage`,
          `references unknown requirement ${coverage.requirementId}`,
        );
      }
    }
  });

  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_ID_CHARS,
    ),
    projectId: readBoundedString(
      object.projectId,
      `${path}.projectId`,
      MAX_ID_CHARS,
    ),
    requirements,
    alternatives,
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
  });
}

