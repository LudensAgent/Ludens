/**
 * Environment & Infrastructure Cognition contracts.
 *
 * Facilities are functional cognitive assets identified by evidence. They
 * reference spatial entities, world facts, knowledge and history instead of
 * copying maps, inventory or databases. No operation maintains, repairs,
 * harvests or modifies a design automatically.
 */

import type {
  Confidence,
  EvidenceRef,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";

export const FACILITY_LIFECYCLE_STATUSES = [
  "proposed",
  "active",
  "paused",
  "retired",
  "unknown",
] as const;

export type FacilityLifecycleStatus =
  (typeof FACILITY_LIFECYCLE_STATUSES)[number];

export interface FacilityIdentity {
  readonly id: string;
  readonly projectId?: string;
  readonly ownerScope: ResourceScope;
  /** Open domain/type identity; defined by a domain extension or knowledge. */
  readonly domain: string;
  readonly facilityType: string;
  /** Facility is not a SpatialEntity; it references zero or more of them. */
  readonly spatialRefs: readonly ResourceRef[];
  readonly recognitionEvidence: readonly EvidenceRef[];
  readonly recognizedAt: number;
  readonly confidence: Confidence;
  /** A candidate identity is not merged by distance or name similarity. */
  readonly status: "candidate" | "confirmed";
  /** Lifecycle is separate from observed operational state. */
  readonly lifecycle: FacilityLifecycleStatus;
  /**
   * Exact reference to an assessment record supplied by composition. The
   * environment module never dereferences it here; a missing ref means no
   * assessment is attached, not that the facility is healthy.
   */
  readonly currentAssessmentRef?: ResourceRef;
  readonly note?: string;
}

export const COMPONENT_OBSERVATION_STATES = [
  "present",
  "absent",
  "unknown",
  "unavailable",
  "stale",
] as const;

export type ComponentObservationState =
  (typeof COMPONENT_OBSERVATION_STATES)[number];

export interface FacilityComponent {
  readonly id: string;
  /** Open semantic kind supplied by a domain extension/Knowledge. */
  readonly kind: string;
  readonly name: string;
  readonly spatialRefs: readonly ResourceRef[];
  readonly observedState: ComponentObservationState;
  readonly evidence: readonly EvidenceRef[];
  readonly reason?: string;
}

export interface FacilityRelation {
  readonly id: string;
  /** Open functional relation kind (input/output/supports/...). */
  readonly kind: string;
  readonly fromComponentId: string;
  readonly toComponentId: string;
  readonly evidence: readonly EvidenceRef[];
  readonly description?: string;
}

export const FACILITY_STRUCTURE_COVERAGE_STATUSES = [
  "complete",
  "partial",
  "unknown",
] as const;

export type FacilityStructureCoverageStatus =
  (typeof FACILITY_STRUCTURE_COVERAGE_STATUSES)[number];

/**
 * Declares how much of the facility's spatial extent was observed. Missing
 * components are only `removed` when coverage is complete; partial/unknown
 * coverage keeps them unconfirmed.
 */
export interface FacilityStructureCoverage {
  readonly status: FacilityStructureCoverageStatus;
  readonly unobservedSpatialRefs?: readonly ResourceRef[];
  readonly note?: string;
}

export interface FacilityStructure {
  readonly facilityId: string;
  readonly components: readonly FacilityComponent[];
  readonly relations: readonly FacilityRelation[];
  /** Components expected but not observed; never invented as absent. */
  readonly unknownComponentKinds: readonly string[];
  readonly coverage?: FacilityStructureCoverage;
  readonly evidence: readonly EvidenceRef[];
  readonly asOf: number;
}

export interface FacilityComponentStateChange {
  readonly componentId: string;
  readonly previous: ComponentObservationState;
  readonly current: ComponentObservationState;
}

/**
 * Evidence-backed difference between two structure observations. It is an
 * analysis record, not a mutation of either structure.
 */
export interface FacilityStructureChange {
  readonly facilityId: string;
  readonly previousAsOf: number;
  readonly currentAsOf: number;
  readonly addedComponentIds: readonly string[];
  /** Only populated when the current observation coverage is complete. */
  readonly removedComponentIds: readonly string[];
  /** Missing under partial/unknown coverage; not proof of removal. */
  readonly unconfirmedAbsentComponentIds: readonly string[];
  readonly stateChanges: readonly FacilityComponentStateChange[];
  readonly addedRelationIds: readonly string[];
  /** Only populated when the current observation coverage is complete. */
  readonly removedRelationIds: readonly string[];
  /** Missing relations under partial/unknown coverage; not proof of removal. */
  readonly unconfirmedAbsentRelationIds: readonly string[];
  readonly addedUnknownComponentKinds: readonly string[];
  readonly removedUnknownComponentKinds: readonly string[];
  readonly evidence: readonly EvidenceRef[];
}

export const OPERATIONAL_STATUSES = [
  "operational",
  "degraded",
  "blocked",
  "inactive",
  "damaged",
  "unknown",
  "stale",
] as const;

export type OperationalStatus = (typeof OPERATIONAL_STATUSES)[number];

export interface StalenessOptions {
  readonly now?: number;
  readonly staleAfterMs?: number;
}

export interface OperationalObservation {
  readonly id: string;
  readonly status: OperationalStatus;
  readonly observedAt: number;
  readonly evidence: readonly EvidenceRef[];
  readonly cause?: string;
}

export interface OperationalState {
  readonly facilityId: string;
  /** `stale` is a status, never a separate boolean flag. */
  readonly status: OperationalStatus;
  readonly observedAt?: number;
  readonly evidence: readonly EvidenceRef[];
  readonly reasons: readonly string[];
}

export const PRODUCTION_STATUSES = [
  "productive",
  "idle",
  "blocked",
  "unknown",
  "stale",
] as const;

export type ProductionStatus = (typeof PRODUCTION_STATUSES)[number];

export interface ProductionAvailability {
  readonly resource: ResourceRef;
  readonly status: "available" | "unavailable" | "unknown" | "stale";
  readonly evidence: readonly EvidenceRef[];
  readonly reason?: string;
}

export interface ProductionObservation {
  readonly observedAt: number;
  readonly observedOutput?: number;
  readonly expectedOutput?: number;
  readonly unit?: string;
  readonly throughput?: number;
  readonly cycleMs?: number;
  readonly downtimeMs?: number;
  readonly evidence: readonly EvidenceRef[];
}

export interface ProductionState {
  readonly facilityId: string;
  readonly status: ProductionStatus;
  readonly availability: readonly ProductionAvailability[];
  readonly observedOutput?: number;
  readonly expectedOutput?: number;
  readonly throughput?: number;
  readonly cycleMs?: number;
  readonly downtimeMs?: number;
  readonly unit?: string;
  readonly observedAt?: number;
  readonly evidence: readonly EvidenceRef[];
  readonly reasons: readonly string[];
}

export const MAINTENANCE_STATUSES = [
  "ok",
  "inspection-required",
  "repair-required",
  "overdue",
  "unknown",
  "stale",
] as const;

export type MaintenanceStatus = (typeof MAINTENANCE_STATUSES)[number];

export const MAINTENANCE_SIGNAL_KINDS = [
  "inspection-passed",
  "inspection-required",
  "known-defect",
  "repair-evidence",
  "overdue",
  "unknown",
] as const;

export type MaintenanceSignalKind =
  (typeof MAINTENANCE_SIGNAL_KINDS)[number];

export interface MaintenanceSignal {
  readonly id: string;
  readonly kind: MaintenanceSignalKind;
  readonly severity?: "low" | "medium" | "high";
  readonly observedAt: number;
  readonly evidence: readonly EvidenceRef[];
  readonly note?: string;
}

export interface MaintenanceState {
  readonly facilityId: string;
  readonly status: MaintenanceStatus;
  readonly signals: readonly MaintenanceSignal[];
  readonly historyRefs: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
  readonly reasons: readonly string[];
}

export const MAINTENANCE_URGENCIES = ["low", "medium", "high"] as const;

export type MaintenanceUrgency = (typeof MAINTENANCE_URGENCIES)[number];

/**
 * A maintenance suggestion. It is never selected or executed here; L7 decides
 * whether any maintenance action should happen.
 */
export interface MaintenanceCandidate {
  readonly id: string;
  readonly facilityId: string;
  readonly description: string;
  readonly status: "suggested";
  readonly urgency?: MaintenanceUrgency;
  readonly references: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
}

export const FAULT_CANDIDATE_STATUSES = [
  "supported",
  "hypothesis",
  "contradicted",
  "unknown",
] as const;

export type FaultCandidateStatus =
  (typeof FAULT_CANDIDATE_STATUSES)[number];

export interface FaultCauseCandidate {
  readonly id: string;
  readonly cause: string;
  readonly status: FaultCandidateStatus;
  readonly confidence: Confidence;
  readonly supporting: readonly EvidenceRef[];
  readonly counter: readonly EvidenceRef[];
  readonly requiredObservations: readonly string[];
  readonly impact?: string;
  readonly mitigations?: readonly string[];
}

export interface FaultDiagnosis {
  readonly facilityId: string;
  readonly symptom: string;
  readonly status: "diagnosed" | "hypothesis" | "unknown";
  readonly candidates: readonly FaultCauseCandidate[];
  readonly evidence: readonly EvidenceRef[];
  readonly diagnosedAt: number;
}

export interface FaultDiagnosisInput {
  readonly facilityId: string;
  readonly symptom: string;
  readonly candidates: readonly FaultCauseCandidate[];
  readonly diagnosedAt: number;
  /** Additional symptom evidence not owned by any single cause. */
  readonly evidence?: readonly EvidenceRef[];
}

export const IMPROVEMENT_KINDS = [
  "throughput",
  "layout",
  "resource",
  "reliability",
  "maintenance",
] as const;

export type ImprovementKind = (typeof IMPROVEMENT_KINDS)[number];

export interface ImprovementCandidate {
  readonly id: string;
  readonly kind: ImprovementKind;
  readonly description: string;
  /** References to design/project assets; never mutated by this record. */
  readonly references: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
  readonly status: "suggested";
}

export const FACILITY_HISTORY_EVENT_KINDS = [
  "identity",
  "structure",
  "operational",
  "production",
  "fault",
  "maintenance",
  "review",
] as const;

export type FacilityHistoryEventKind =
  (typeof FACILITY_HISTORY_EVENT_KINDS)[number];

export interface FacilityHistoryEvent {
  readonly id: string;
  readonly facilityId: string;
  readonly kind: FacilityHistoryEventKind;
  readonly at: number;
  readonly summary: string;
  readonly evidence: readonly EvidenceRef[];
  readonly references: readonly ResourceRef[];
}

export interface FacilityHistory {
  readonly facilityId: string;
  readonly events: readonly FacilityHistoryEvent[];
}
