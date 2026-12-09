/**
 * Structured domain results attached to a cognitive evaluation.
 *
 * Modules own the typed payloads; the registry transports them without
 * flattening the analysis into prose. The registry applies a structural
 * array/byte budget (`maxDomainResults`/`maxResultBytes`) and marks the
 * envelope `truncated` when it prunes entries; payload size otherwise follows
 * the trusted state supplied for the call.
 */

import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory/contracts";
import type { AffectDomainResults } from "@ludensagent/cognitive-resources/cognition/affect/types";
import type {
  EconomicCandidateComparison,
  EconomicExperience,
  ObservedExpenditureBaseline,
  PersonalProjectCandidate,
  ProjectEconomyAssessment,
  ResourceEconomyAssessment,
  StockGapAssessment,
} from "@ludensagent/cognitive-resources/cognition/economics/types";
import type { BehavioralTraitAssessment } from "@ludensagent/cognitive-resources/cognition/economics/traits";
import type {
  FacilityHistory,
  FacilityStructure,
  FaultDiagnosis,
  ImprovementCandidate,
  MaintenanceState,
  OperationalState,
  ProductionState,
} from "@ludensagent/cognitive-resources/cognition/environment/types";

export type EconomicTraitAssessment = BehavioralTraitAssessment & {
  readonly traitId: string;
};

export interface EconomicDomainResults {
  readonly resourceEconomy: ResourceEconomyAssessment;
  readonly stockGap?: StockGapAssessment;
  readonly projectEconomy?: ProjectEconomyAssessment;
  readonly opportunityCost?: EconomicCandidateComparison;
  readonly observedExpenditureBaseline?: ObservedExpenditureBaseline;
  readonly memoryCandidates: readonly MemoryWriteInput[];
  readonly personalProjectCandidates: readonly PersonalProjectCandidate[];
  readonly traitAssessments: readonly EconomicTraitAssessment[];
  /** Experiences used to derive memory candidates; never stored by L5.5. */
  readonly experiences: readonly EconomicExperience[];
}

export interface EnvironmentDomainResults {
  readonly structure?: FacilityStructure;
  readonly operational?: OperationalState;
  readonly production?: ProductionState;
  readonly maintenance?: MaintenanceState;
  readonly diagnosis?: FaultDiagnosis;
  readonly improvements?: readonly ImprovementCandidate[];
  readonly history?: FacilityHistory;
}

export interface CognitiveDomainResultsEnvelope<TKind extends string, TValue> {
  readonly kind: TKind;
  readonly value: TValue;
  /** True when structural budget truncation removed array entries. */
  readonly truncated?: boolean;
  /** Number of array entries omitted by truncation. */
  readonly omittedEntries?: number;
}

export type CognitiveDomainResults =
  | CognitiveDomainResultsEnvelope<"affect", AffectDomainResults>
  | CognitiveDomainResultsEnvelope<"economic", EconomicDomainResults>
  | CognitiveDomainResultsEnvelope<"environment", EnvironmentDomainResults>;

export const COGNITIVE_DOMAIN_RESULT_KINDS = [
  "economic",
  "environment",
  "affect",
] as const;

export const COGNITIVE_DOMAIN_RESULTS_KEYS = [
  "kind",
  "value",
  "truncated",
  "omittedEntries",
] as const;
