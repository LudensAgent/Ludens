/**
 * Strict runtime parsers for environment & infrastructure records.
 *
 * Records cross composition and persistence boundaries as unknown data. These
 * parsers reject unknown fields, duplicate ids and malformed refs, and freeze
 * the accepted value so later mutation cannot rewrite evidence or history.
 */

import {
  parseConfidence,
  parseResourceRef,
  parseResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  ComponentObservationState,
  FacilityComponent,
  FacilityHistory,
  FacilityHistoryEvent,
  FacilityIdentity,
  FacilityLifecycleStatus,
  FacilityRelation,
  FacilityStructure,
  FacilityStructureCoverage,
  FaultCauseCandidate,
  FaultDiagnosisInput,
  ImprovementCandidate,
  ImprovementKind,
  MaintenanceCandidate,
  MaintenanceSignal,
  MaintenanceSignalKind,
  MaintenanceUrgency,
  OperationalObservation,
  OperationalStatus,
  ProductionAvailability,
  ProductionObservation,
  StalenessOptions,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import {
  COMPONENT_OBSERVATION_STATES,
  FACILITY_HISTORY_EVENT_KINDS,
  FACILITY_LIFECYCLE_STATUSES,
  FACILITY_STRUCTURE_COVERAGE_STATUSES,
  IMPROVEMENT_KINDS,
  MAINTENANCE_SIGNAL_KINDS,
  MAINTENANCE_URGENCIES,
  OPERATIONAL_STATUSES,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import {
  deepFreeze,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readNonNegativeNumber,
  readOneOf,
  readOptionalString,
  readRecord,
  readStringArray,
  assertKnownKeys,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseEvidenceArray,
  parseResourceRefArray,
} from "@ludensagent/cognitive-resources/cognition/record-validation";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_ARRAY_ENTRIES = 256;

const FACILITY_IDENTITY_KEYS = [
  "id",
  "projectId",
  "ownerScope",
  "domain",
  "facilityType",
  "spatialRefs",
  "recognitionEvidence",
  "recognizedAt",
  "confidence",
  "status",
  "lifecycle",
  "currentAssessmentRef",
  "note",
] as const;

const FACILITY_COMPONENT_KEYS = [
  "id",
  "kind",
  "name",
  "spatialRefs",
  "observedState",
  "evidence",
  "reason",
] as const;

const FACILITY_RELATION_KEYS = [
  "id",
  "kind",
  "fromComponentId",
  "toComponentId",
  "evidence",
  "description",
] as const;

const FACILITY_STRUCTURE_KEYS = [
  "facilityId",
  "components",
  "relations",
  "unknownComponentKinds",
  "coverage",
  "evidence",
  "asOf",
] as const;

const FACILITY_STRUCTURE_COVERAGE_KEYS = [
  "status",
  "unobservedSpatialRefs",
  "note",
] as const;

const OPERATIONAL_OBSERVATION_KEYS = [
  "id",
  "status",
  "observedAt",
  "evidence",
  "cause",
] as const;

const PRODUCTION_AVAILABILITY_KEYS = [
  "resource",
  "status",
  "evidence",
  "reason",
] as const;

const PRODUCTION_OBSERVATION_KEYS = [
  "observedAt",
  "observedOutput",
  "expectedOutput",
  "unit",
  "throughput",
  "cycleMs",
  "downtimeMs",
  "evidence",
] as const;

const MAINTENANCE_SIGNAL_KEYS = [
  "id",
  "kind",
  "severity",
  "observedAt",
  "evidence",
  "note",
] as const;

const FAULT_CANDIDATE_KEYS = [
  "id",
  "cause",
  "status",
  "confidence",
  "supporting",
  "counter",
  "requiredObservations",
  "impact",
  "mitigations",
] as const;

const FAULT_DIAGNOSIS_INPUT_KEYS = [
  "facilityId",
  "symptom",
  "candidates",
  "diagnosedAt",
  "evidence",
] as const;

const IMPROVEMENT_CANDIDATE_KEYS = [
  "id",
  "kind",
  "description",
  "references",
  "evidence",
  "status",
] as const;

const MAINTENANCE_CANDIDATE_KEYS = [
  "id",
  "facilityId",
  "description",
  "status",
  "urgency",
  "references",
  "evidence",
] as const;

const FACILITY_HISTORY_EVENT_KEYS = [
  "id",
  "facilityId",
  "kind",
  "at",
  "summary",
  "evidence",
  "references",
] as const;

const FACILITY_HISTORY_KEYS = ["facilityId", "events"] as const;

const IMPROVEMENT_REFERENCE_TYPES = ["design", "blueprint", "project"] as const;

function readOptionalNumber(
  object: Record<string, unknown>,
  key: string,
  path: string,
): number | undefined {
  if (object[key] === undefined) {
    return undefined;
  }
  return readNonNegativeNumber(object[key], `${path}.${key}`);
}

function parseFacilityComponent(
  value: unknown,
  path: string,
): FacilityComponent {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_COMPONENT_KEYS, path);
  const reason = readOptionalString(object, "reason", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readBoundedString(object.kind, `${path}.kind`, MAX_ID_CHARS),
    name: readBoundedString(object.name, `${path}.name`, MAX_TEXT_CHARS),
    spatialRefs: parseResourceRefArray(
      object.spatialRefs,
      `${path}.spatialRefs`,
    ),
    observedState: readOneOf<ComponentObservationState>(
      object.observedState,
      COMPONENT_OBSERVATION_STATES,
      `${path}.observedState`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    ...(reason === undefined ? {} : { reason }),
  });
}

function parseFacilityRelation(
  value: unknown,
  path: string,
): FacilityRelation {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_RELATION_KEYS, path);
  const description = readOptionalString(
    object,
    "description",
    path,
    MAX_TEXT_CHARS,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readBoundedString(object.kind, `${path}.kind`, MAX_ID_CHARS),
    fromComponentId: readBoundedString(
      object.fromComponentId,
      `${path}.fromComponentId`,
      MAX_ID_CHARS,
    ),
    toComponentId: readBoundedString(
      object.toComponentId,
      `${path}.toComponentId`,
      MAX_ID_CHARS,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    ...(description === undefined ? {} : { description }),
  });
}

export function parseFacilityIdentity(
  value: unknown,
  path = "facility",
): FacilityIdentity {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_IDENTITY_KEYS, path);
  const status = readOneOf(object.status, ["candidate", "confirmed"] as const,
    `${path}.status`);
  const recognitionEvidence = parseEvidenceArray(
    object.recognitionEvidence,
    `${path}.recognitionEvidence`,
  );
  if (status === "confirmed" && recognitionEvidence.length === 0) {
    throw invalid(
      `${path}.recognitionEvidence`,
      "confirmed identity requires evidence",
    );
  }
  const projectId = readOptionalString(object, "projectId", path, MAX_ID_CHARS);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    ...(projectId === undefined ? {} : { projectId }),
    ownerScope: parseResourceScope(
      object.ownerScope,
      `${path}.ownerScope`,
    ),
    domain: readBoundedString(object.domain, `${path}.domain`, MAX_ID_CHARS),
    facilityType: readBoundedString(
      object.facilityType,
      `${path}.facilityType`,
      MAX_ID_CHARS,
    ),
    spatialRefs: parseResourceRefArray(
      object.spatialRefs,
      `${path}.spatialRefs`,
    ),
    recognitionEvidence,
    recognizedAt: readNonNegativeInteger(
      object.recognizedAt,
      `${path}.recognizedAt`,
    ),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    status,
    lifecycle: readOneOf<FacilityLifecycleStatus>(
      object.lifecycle,
      FACILITY_LIFECYCLE_STATUSES,
      `${path}.lifecycle`,
    ),
    ...(object.currentAssessmentRef === undefined
      ? {}
      : {
          currentAssessmentRef: parseResourceRef(
            object.currentAssessmentRef,
            `${path}.currentAssessmentRef`,
          ),
        }),
    ...(note === undefined ? {} : { note }),
  });
}

function parseFacilityStructureCoverage(
  value: unknown,
  path: string,
): FacilityStructureCoverage {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_STRUCTURE_COVERAGE_KEYS, path);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    status: readOneOf(
      object.status,
      FACILITY_STRUCTURE_COVERAGE_STATUSES,
      `${path}.status`,
    ),
    ...(object.unobservedSpatialRefs === undefined
      ? {}
      : {
          unobservedSpatialRefs: parseResourceRefArray(
            object.unobservedSpatialRefs,
            `${path}.unobservedSpatialRefs`,
          ),
        }),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseFacilityStructure(
  value: unknown,
  path = "structure",
): FacilityStructure {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_STRUCTURE_KEYS, path);
  const components = readBoundedArray(
    object.components,
    `${path}.components`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseFacilityComponent(entry, `${path}.components[${index}]`),
  );
  const componentIds = new Set<string>();
  components.forEach((component, index) => {
    if (componentIds.has(component.id)) {
      throw invalid(
        `${path}.components[${index}].id`,
        "must not repeat another component id",
      );
    }
    componentIds.add(component.id);
  });
  const relations = readBoundedArray(
    object.relations,
    `${path}.relations`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseFacilityRelation(entry, `${path}.relations[${index}]`),
  );
  const relationIds = new Set<string>();
  relations.forEach((relation, index) => {
    if (relationIds.has(relation.id)) {
      throw invalid(
        `${path}.relations[${index}].id`,
        "must not repeat another relation id",
      );
    }
    relationIds.add(relation.id);
    if (
      !componentIds.has(relation.fromComponentId) ||
      !componentIds.has(relation.toComponentId)
    ) {
      throw invalid(
        `${path}.relations[${index}]`,
        "must reference existing components",
      );
    }
  });
  const coverage =
    object.coverage === undefined
      ? undefined
      : parseFacilityStructureCoverage(
          object.coverage,
          `${path}.coverage`,
        );
  return deepFreeze({
    facilityId: readBoundedString(
      object.facilityId,
      `${path}.facilityId`,
      MAX_ID_CHARS,
    ),
    components,
    relations,
    unknownComponentKinds: readStringArray(
      object.unknownComponentKinds,
      `${path}.unknownComponentKinds`,
      MAX_ARRAY_ENTRIES,
      MAX_TEXT_CHARS,
    ),
    ...(coverage === undefined ? {} : { coverage }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    asOf: readNonNegativeInteger(object.asOf, `${path}.asOf`),
  });
}

export function parseStalenessOptions(
  value: unknown = {},
  path = "options",
): StalenessOptions {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["now", "staleAfterMs"] as const, path);
  const now = readOptionalNumber(object, "now", path);
  const staleAfterMs = readOptionalNumber(object, "staleAfterMs", path);
  if ((now === undefined) !== (staleAfterMs === undefined)) {
    throw invalid(path, "now and staleAfterMs must be provided together");
  }
  return deepFreeze({
    ...(now === undefined ? {} : { now }),
    ...(staleAfterMs === undefined ? {} : { staleAfterMs }),
  });
}

export function parseOperationalObservation(
  value: unknown,
  path: string,
): OperationalObservation {
  const object = readRecord(value, path);
  assertKnownKeys(object, OPERATIONAL_OBSERVATION_KEYS, path);
  const cause = readOptionalString(object, "cause", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    status: readOneOf<OperationalStatus>(
      object.status,
      OPERATIONAL_STATUSES,
      `${path}.status`,
    ),
    observedAt: readNonNegativeInteger(
      object.observedAt,
      `${path}.observedAt`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    ...(cause === undefined ? {} : { cause }),
  });
}

export function parseProductionAvailability(
  value: unknown,
  path: string,
): ProductionAvailability {
  const object = readRecord(value, path);
  assertKnownKeys(object, PRODUCTION_AVAILABILITY_KEYS, path);
  const reason = readOptionalString(object, "reason", path, MAX_TEXT_CHARS);
  return deepFreeze({
    resource: parseResourceRef(object.resource, `${path}.resource`),
    status: readOneOf(
      object.status,
      ["available", "unavailable", "unknown", "stale"] as const,
      `${path}.status`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    ...(reason === undefined ? {} : { reason }),
  });
}

export function parseProductionObservation(
  value: unknown,
  path: string,
): ProductionObservation {
  const object = readRecord(value, path);
  assertKnownKeys(object, PRODUCTION_OBSERVATION_KEYS, path);
  const unit = readOptionalString(object, "unit", path, MAX_ID_CHARS);
  const observedOutput = readOptionalNumber(object, "observedOutput", path);
  const expectedOutput = readOptionalNumber(object, "expectedOutput", path);
  const throughput = readOptionalNumber(object, "throughput", path);
  const cycleMs = readOptionalNumber(object, "cycleMs", path);
  const downtimeMs = readOptionalNumber(object, "downtimeMs", path);
  return deepFreeze({
    observedAt: readNonNegativeInteger(
      object.observedAt,
      `${path}.observedAt`,
    ),
    ...(observedOutput === undefined ? {} : { observedOutput }),
    ...(expectedOutput === undefined ? {} : { expectedOutput }),
    ...(unit === undefined ? {} : { unit }),
    ...(throughput === undefined ? {} : { throughput }),
    ...(cycleMs === undefined ? {} : { cycleMs }),
    ...(downtimeMs === undefined ? {} : { downtimeMs }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

export function parseMaintenanceSignal(
  value: unknown,
  path: string,
): MaintenanceSignal {
  const object = readRecord(value, path);
  assertKnownKeys(object, MAINTENANCE_SIGNAL_KEYS, path);
  const severity = readOptionalString(object, "severity", path, MAX_ID_CHARS);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf<MaintenanceSignalKind>(
      object.kind,
      MAINTENANCE_SIGNAL_KINDS,
      `${path}.kind`,
    ),
    ...(severity === undefined
      ? {}
      : {
          severity: readOneOf(
            severity,
            ["low", "medium", "high"] as const,
            `${path}.severity`,
          ),
        }),
    observedAt: readNonNegativeInteger(
      object.observedAt,
      `${path}.observedAt`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    ...(note === undefined ? {} : { note }),
  });
}

function parseFaultCandidate(
  value: unknown,
  path: string,
): FaultCauseCandidate {
  const object = readRecord(value, path);
  assertKnownKeys(object, FAULT_CANDIDATE_KEYS, path);
  const status = readOneOf(
    object.status,
    ["supported", "hypothesis", "contradicted", "unknown"] as const,
    `${path}.status`,
  );
  const supporting = parseEvidenceArray(
    object.supporting,
    `${path}.supporting`,
  );
  const counter = parseEvidenceArray(object.counter, `${path}.counter`);
  if (status === "supported" && supporting.length === 0) {
    throw invalid(
      `${path}.supporting`,
      "supported causes require evidence",
    );
  }
  if (status === "contradicted" && counter.length === 0) {
    throw invalid(
      `${path}.counter`,
      "contradicted causes require counter-evidence",
    );
  }
  const impact = readOptionalString(object, "impact", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    cause: readBoundedString(object.cause, `${path}.cause`, MAX_TEXT_CHARS),
    status,
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    supporting,
    counter,
    requiredObservations: readBoundedArray(
      object.requiredObservations,
      `${path}.requiredObservations`,
      MAX_ARRAY_ENTRIES,
    ).map((entry, index) =>
      readBoundedString(
        entry,
        `${path}.requiredObservations[${index}]`,
        MAX_TEXT_CHARS,
      ),
    ),
    ...(impact === undefined ? {} : { impact }),
    ...(object.mitigations === undefined
      ? {}
      : {
          mitigations: readBoundedArray(
            object.mitigations,
            `${path}.mitigations`,
            MAX_ARRAY_ENTRIES,
          ).map((entry, index) =>
            readBoundedString(
              entry,
              `${path}.mitigations[${index}]`,
              MAX_TEXT_CHARS,
            ),
          ),
        }),
  });
}

export function parseFaultDiagnosisInput(
  value: unknown,
  path = "diagnosis",
): FaultDiagnosisInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, FAULT_DIAGNOSIS_INPUT_KEYS, path);
  const candidates = readBoundedArray(
    object.candidates,
    `${path}.candidates`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseFaultCandidate(entry, `${path}.candidates[${index}]`),
  );
  if (candidates.length === 0) {
    throw invalid(`${path}.candidates`, "must contain at least one candidate");
  }
  const ids = new Set<string>();
  candidates.forEach((candidate, index) => {
    if (ids.has(candidate.id)) {
      throw invalid(
        `${path}.candidates[${index}].id`,
        "must not repeat another candidate id",
      );
    }
    ids.add(candidate.id);
  });
  return deepFreeze({
    facilityId: readBoundedString(
      object.facilityId,
      `${path}.facilityId`,
      MAX_ID_CHARS,
    ),
    symptom: readBoundedString(
      object.symptom,
      `${path}.symptom`,
      MAX_TEXT_CHARS,
    ),
    candidates,
    diagnosedAt: readNonNegativeInteger(
      object.diagnosedAt,
      `${path}.diagnosedAt`,
    ),
    ...(object.evidence === undefined
      ? {}
      : { evidence: parseEvidenceArray(object.evidence, `${path}.evidence`) }),
  });
}

export function parseImprovementCandidate(
  value: unknown,
  path = "improvement",
): ImprovementCandidate {
  const object = readRecord(value, path);
  assertKnownKeys(object, IMPROVEMENT_CANDIDATE_KEYS, path);
  if (object.status !== "suggested") {
    throw invalid(
      `${path}.status`,
      "must remain suggested; selection belongs to L7",
    );
  }
  const references = parseResourceRefArray(
    object.references,
    `${path}.references`,
  );
  references.forEach((reference, index) => {
    if (
      !IMPROVEMENT_REFERENCE_TYPES.includes(
        reference.resourceType as (typeof IMPROVEMENT_REFERENCE_TYPES)[number],
      )
    ) {
      throw invalid(
        `${path}.references[${index}]`,
        "may only reference a design, blueprint or project",
      );
    }
  });
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf<ImprovementKind>(
      object.kind,
      IMPROVEMENT_KINDS,
      `${path}.kind`,
    ),
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_TEXT_CHARS,
    ),
    references,
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    status: "suggested" as const,
  });
}

export function parseMaintenanceCandidate(
  value: unknown,
  path = "maintenance",
): MaintenanceCandidate {
  const object = readRecord(value, path);
  assertKnownKeys(object, MAINTENANCE_CANDIDATE_KEYS, path);
  if (object.status !== "suggested") {
    throw invalid(
      `${path}.status`,
      "must remain suggested; selection belongs to L7",
    );
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    facilityId: readBoundedString(
      object.facilityId,
      `${path}.facilityId`,
      MAX_ID_CHARS,
    ),
    description: readBoundedString(
      object.description,
      `${path}.description`,
      MAX_TEXT_CHARS,
    ),
    status: "suggested" as const,
    ...(object.urgency === undefined
      ? {}
      : {
          urgency: readOneOf<MaintenanceUrgency>(
            object.urgency,
            MAINTENANCE_URGENCIES,
            `${path}.urgency`,
          ),
        }),
    references: parseResourceRefArray(
      object.references,
      `${path}.references`,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

export function parseFacilityHistoryEvent(
  value: unknown,
  path: string,
): FacilityHistoryEvent {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_HISTORY_EVENT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    facilityId: readBoundedString(
      object.facilityId,
      `${path}.facilityId`,
      MAX_ID_CHARS,
    ),
    kind: readOneOf(
      object.kind,
      FACILITY_HISTORY_EVENT_KINDS,
      `${path}.kind`,
    ),
    at: readNonNegativeInteger(object.at, `${path}.at`),
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_TEXT_CHARS,
    ),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    references: parseResourceRefArray(
      object.references,
      `${path}.references`,
    ),
  });
}

export function parseFacilityHistory(
  value: unknown,
  path = "history",
): FacilityHistory {
  const object = readRecord(value, path);
  assertKnownKeys(object, FACILITY_HISTORY_KEYS, path);
  const facilityId = readBoundedString(
    object.facilityId,
    `${path}.facilityId`,
    MAX_ID_CHARS,
  );
  const events = readBoundedArray(
    object.events,
    `${path}.events`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseFacilityHistoryEvent(entry, `${path}.events[${index}]`),
  );
  const ids = new Set<string>();
  events.forEach((event, index) => {
    if (event.facilityId !== facilityId) {
      throw invalid(
        `${path}.events[${index}].facilityId`,
        "must match the owning facility",
      );
    }
    if (ids.has(event.id)) {
      throw invalid(
        `${path}.events[${index}].id`,
        "must not repeat another event id",
      );
    }
    ids.add(event.id);
  });
  return deepFreeze({ facilityId, events });
}
