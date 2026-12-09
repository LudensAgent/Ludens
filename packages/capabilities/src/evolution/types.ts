/**
 * L6.5 evolution vocabulary.
 *
 * These records describe Skill behavior for conflict analysis, candidate
 * derivation, evidence and comparison. They are analysis-time projections over
 * exact L6.1/L6.3 facts; they do not become a second persisted Skill model and
 * do not change content identity.
 */

import type {
  GameVersion,
  GameVersionRequirement,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type {
  ContractRef,
  LineageRelation,
  MutationOutcome,
  RegistryEvidenceRecord,
  SkillDefinition,
  SkillDefinitionInput,
  TrialOutcome,
} from "@ludensagent/capabilities/registry";

export const EVOLUTION_LIMIT_KEYS = [
  "maxSubjects",
  "maxDeclaredEntries",
  "maxTextLength",
  "maxFindings",
  "maxInteractions",
  "maxEvidenceRefs",
] as const;

export interface SkillEvolutionLimits {
  readonly maxSubjects?: number;
  readonly maxDeclaredEntries?: number;
  readonly maxTextLength?: number;
  readonly maxFindings?: number;
  readonly maxInteractions?: number;
  readonly maxEvidenceRefs?: number;
}

export const DEFAULT_EVOLUTION_LIMITS = Object.freeze({
  maxSubjects: 16,
  maxDeclaredEntries: 32,
  maxTextLength: 512,
  maxFindings: 64,
  maxInteractions: 128,
  maxEvidenceRefs: 32,
});

export interface DeclaredConstraint {
  readonly key: string;
  readonly value: string;
  readonly hardness: "hard" | "preference";
}

/**
 * Caller-declared behavior hints. They are not part of the definition content
 * hash and never become observed facts. Findings influenced by them are
 * reported as `inferred`.
 */
export interface DeclaredSkillBehavior {
  readonly applicability?: readonly string[];
  readonly exclusions?: readonly string[];
  readonly triggers?: readonly string[];
  readonly preconditions?: readonly string[];
  readonly constraints?: readonly DeclaredConstraint[];
  readonly verifyNotes?: readonly string[];
  readonly failureSemantics?: readonly string[];
  readonly recoveryBoundary?: readonly string[];
}

export interface DeclaredBehaviorEntry {
  readonly ref: SkillRef;
  readonly behavior: DeclaredSkillBehavior;
}

export type DeclaredTextFact = {
  readonly values: readonly string[];
  readonly source: "declared" | "unknown";
};

export type DeclaredConstraintFact = {
  readonly values: readonly DeclaredConstraint[];
  readonly source: "declared" | "unknown";
};

export interface SkillIrSummary {
  readonly format: string;
  readonly schemaVersion: number;
  readonly nodeCount: number;
  readonly maxDepth: number;
  readonly callSites: number;
  readonly callTargets: readonly SkillRef[];
}

/**
 * Structured result contract. `ir-outputs` means the exact IR root outputs,
 * statically checked against the exact output contract by the L6.3 Validator.
 * `base-contract` means only the base implementation contract is available.
 */
export interface SkillVerifyContract {
  readonly kind: "ir-outputs" | "base-contract" | "unavailable";
  readonly outputContract: ContractRef;
  readonly outputKeys: readonly string[];
  readonly outputSchema?: SkillDataSchema;
  readonly hasInterpretableIr: boolean;
  readonly notes: readonly string[];
}

export interface SkillEvidenceSummary {
  readonly candidateRevision: number | null;
  readonly releaseIds: readonly string[];
  readonly defaultReleaseId: string | null;
  readonly validationRecordIds: readonly string[];
  readonly trialRecordIds: readonly string[];
}

export interface SkillBehaviorProfile {
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly kind: SkillKind;
  readonly description: string;
  readonly gameVersionRequirement: GameVersionRequirement;
  readonly inputContract: ContractRef;
  readonly outputContract: ContractRef;
  readonly dependencyRefs: readonly SkillRef[];
  readonly lineage: {
    readonly relation: LineageRelation;
    readonly sources: readonly SkillRef[];
  } | null;
  readonly ir: SkillIrSummary | null;
  readonly applicability: DeclaredTextFact;
  readonly exclusions: DeclaredTextFact;
  readonly triggers: DeclaredTextFact;
  readonly preconditions: DeclaredTextFact;
  readonly constraints: DeclaredConstraintFact;
  readonly verify: SkillVerifyContract;
  readonly failureSemantics: DeclaredTextFact;
  readonly recoveryBoundary: DeclaredTextFact;
  readonly evidence: SkillEvidenceSummary;
  /**
   * `complete` means every fact the projection can obtain was read. It never
   * means the Skill is effective or that declared hints are true.
   */
  readonly completeness: "complete" | "partial";
}

export type ConflictType =
  | "trigger_overlap"
  | "procedure_conflict"
  | "constraint_conflict"
  | "action_family_conflict"
  | "priority_conflict"
  | "scope_conflict"
  | "duplicate_capability"
  | "dependency_conflict"
  | "evidence_conflict"
  | "recovery_conflict";

export type ConflictConfidence = "observed" | "static" | "inferred" | "unknown";

export type ConflictSeverity = "informational" | "material" | "blocking";

export interface SkillConflictFinding {
  readonly type: ConflictType;
  readonly severity: ConflictSeverity;
  readonly subjects: readonly SkillRef[];
  readonly description: string;
  readonly evidenceRefs: readonly string[];
  readonly confidence: ConflictConfidence;
}

export interface SkillInteractionContext {
  readonly signal: SkillInteractionSignal;
  readonly subjects: readonly SkillRef[];
  readonly goalRef?: string;
  readonly scenarioRef?: string;
  readonly environmentRevision?: string;
  readonly gameVersion?: GameVersion;
  readonly executionIds: readonly string[];
  readonly sequence: readonly {
    readonly ref: SkillRef;
    readonly executionId: string;
    readonly observedAt: number;
  }[];
  readonly evidenceRefs: readonly string[];
}

export interface SkillConflictReport {
  readonly reportId: string;
  readonly subjects: readonly SkillRef[];
  readonly scope: {
    readonly namespace: string;
    readonly gameVersion?: GameVersion;
    readonly environmentRevision?: string;
    readonly scenarioRef?: string;
  };
  readonly findings: readonly SkillConflictFinding[];
  readonly evidenceRefs: readonly string[];
  readonly completeness: "complete" | "partial";
  readonly signals: readonly SkillInteractionSignal[];
  /** Normalized per-observation context folded into the report identity. */
  readonly contexts: readonly SkillInteractionContext[];
}

export type ConflictResolutionKind =
  | "keep_separate"
  | "clarify_scope"
  | "adjust_trigger"
  | "clarify_preconditions"
  | "clarify_constraints"
  | "clarify_verify"
  | "compose"
  | "split"
  | "merge"
  | "deprecate"
  | "no_change";

/**
 * A deterministic suggestion derived from finding types. It is a fact for the
 * Agent to consider, never an automatic decision.
 */
export interface SkillResolutionSuggestion {
  readonly kind: ConflictResolutionKind;
  readonly rationale: string;
  readonly findingTypes: readonly ConflictType[];
}

export type SkillInteractionSignal =
  | "selection_overlap"
  | "execution_oscillation"
  | "effect_undo"
  | "no_effect_invocation"
  | "precondition_interference"
  | "resource_contention"
  | "goal_interruption"
  | "verify_disagreement"
  | "version_regression";

/**
 * One execution-level fact supplied by trusted composition, not by L7 tool
 * payloads. Large reports remain external and are referenced through
 * `evidenceRefs`.
 */
export interface SkillInteractionObservation {
  readonly signal: SkillInteractionSignal;
  readonly subjects: readonly SkillRef[];
  readonly executionIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly goalRef?: string;
  readonly scenarioRef?: string;
  readonly environmentRevision?: string;
  readonly gameVersion?: GameVersion;
  readonly sequence?: readonly {
    readonly ref: SkillRef;
    readonly executionId: string;
    readonly observedAt: number;
  }[];
  readonly description: string;
}

export interface SkillConflictAnalysisInput {
  readonly subjects: readonly SkillRef[];
  readonly declared?: readonly DeclaredBehaviorEntry[];
  readonly interactions?: readonly SkillInteractionObservation[];
  readonly scenarioRef?: string;
  readonly environmentRevision?: string;
  readonly gameVersion?: GameVersion;
  readonly limits?: SkillEvolutionLimits;
}

export interface ConflictRegressionScenario {
  readonly id: string;
  readonly subjects: readonly SkillRef[];
  readonly description: string;
  readonly expectation:
    | "should_apply"
    | "should_not_apply"
    | "should_defer_to_agent"
    | "unknown";
}

export interface SkillConflictAnalysis {
  readonly report: SkillConflictReport;
  readonly profiles: readonly SkillBehaviorProfile[];
  readonly suggestions: readonly SkillResolutionSuggestion[];
}

export interface DerivationRequest {
  readonly definition: SkillDefinitionInput;
  readonly changeSummary: string;
  readonly mutationId: string;
  readonly expectedRevision: number;
  readonly declaredContentHash?: string;
  /**
   * Content-addressed conflict report id. Derivation persists it as candidate
   * lifecycle evidence; it remains caller-supplied and is not verified against
   * the report content.
   */
  readonly conflictReportId?: string;
}

export interface CandidateRevisionRequest extends DerivationRequest {
  readonly namespace: string;
  readonly skillId: string;
  readonly candidateRevision: number;
}

export interface DerivationOutcome {
  readonly outcome: MutationOutcome;
  readonly conflictReportId: string | null;
}

export interface HistoricalDefinition {
  readonly source: SkillRef;
  readonly definition: SkillDefinition;
}

export type TrialEvidenceCompleteness = "complete" | "partial";

export interface TrialEvidence {
  readonly outcome: TrialOutcome;
  readonly environment: {
    readonly gameVersion: GameVersion;
    readonly environmentRevision: string | null;
  };
  readonly evidenceRefs: readonly string[];
  /** Facts that prevented `observed`; empty when outcome is observed. */
  readonly blockers: readonly string[];
  readonly completeness: TrialEvidenceCompleteness;
}

export type ComparisonDimension =
  | "identity"
  | "scope"
  | "contracts"
  | "procedure"
  | "dependencies"
  | "lineage"
  | "verify"
  | "validation"
  | "trial";

export interface SkillComparisonSubject {
  readonly ref: SkillRef;
  readonly profile: SkillBehaviorProfile;
  readonly validationRecordIds: readonly string[];
  readonly trialRecordIds: readonly string[];
}

export interface SkillComparison {
  readonly subjects: readonly SkillComparisonSubject[];
  /**
   * True only for the conditions this module can check: compatible game
   * version scheme, consistent/declared environment revision, and trial
   * evidence presence. Trial goal, input difficulty, budget and sample window
   * have no persisted representation and are not claimed to be comparable.
   */
  readonly comparable: boolean;
  readonly reasons: readonly string[];
  readonly differences: readonly {
    readonly dimension: ComparisonDimension;
    readonly description: string;
  }[];
  readonly unverified: readonly string[];
}

export interface CompareSubjectInput {
  readonly ref: SkillRef;
  readonly validationRecordIds?: readonly string[];
  readonly trialRecordIds?: readonly string[];
}

export interface SkillComparisonInput {
  readonly subjects: readonly CompareSubjectInput[];
  readonly declared?: readonly DeclaredBehaviorEntry[];
  readonly gameVersion?: GameVersion;
  readonly environmentRevision?: string;
  readonly limits?: SkillEvolutionLimits;
}

/** Trusted evidence lookup bound by Core; one immutable record per id. */
export interface SkillEvidenceReader {
  getEvidenceRecord(recordId: string): Promise<RegistryEvidenceRecord | null>;
}

/**
 * Structural execution fact produced by Core from a real L4 ExecutionReport.
 * The mapper never reads Adapter internals; every field must already exist in
 * the trusted report.
 */
export interface TrialExecutionFact {
  readonly verifyPassed?: boolean;
  readonly executionId: string;
  readonly root: SkillRef;
  readonly status:
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "unknown";
  readonly completeness: "complete" | "partial" | "unknown";
  readonly output?: unknown;
  readonly evidenceRefs: readonly string[];
  readonly gameVersion: GameVersion;
  readonly environmentRevision: string | null;
  readonly errorCode?: string;
  readonly callStatuses: readonly string[];
}

/**
 * Verify contract bound to the exact Skill definition, never to a value chosen
 * by the caller after observing the result.
 */
export interface TrialVerification {
  readonly outputSchema: SkillDataSchema;
  readonly requiredOutputKeys: readonly string[];
  /**
   * Literal root outputs declared by the exact IR. Empty when the definition
   * declares no literal expectation; without at least one value an `observed`
   * outcome is not granted.
   */
  readonly expectedLiterals: Readonly<Record<string, unknown>>;
}

export interface ValidationEvidenceResult {
  readonly recorded: boolean;
  readonly status: "passed" | "failed" | "invalid" | "unknown" | "unavailable";
  readonly recordId: string | null;
  readonly validatorId: string;
  readonly validatorVersion: string;
  readonly contentHash: string | null;
  readonly diagnostics: readonly string[];
}

export interface PublishFactsInput {
  readonly target: "base" | "candidate";
  readonly candidateRevision?: number;
  readonly currentCandidateHead?: number | null;
  readonly hasPassedValidation: boolean;
  readonly hasObservedTrial: boolean;
  readonly dependencyRefs: readonly SkillRef[];
}

export interface PublishFacts {
  /**
   * True only for the gates supplied in this assessment. The Registry remains
   * the authority and may still reject for registration/closure/permission
   * reasons not represented here.
   */
  readonly suppliedGatesSatisfied: boolean;
  readonly blockers: readonly string[];
  readonly facts: {
    readonly target: "base" | "candidate";
    readonly currentCandidateHead: number | null;
    readonly hasPassedValidation: boolean;
    readonly hasObservedTrial: boolean;
    readonly dependencyCount: number;
  };
}

export interface SourceRetirementInput {
  readonly source: SkillRef;
  readonly replacement: SkillRef;
  readonly explicitRequest: boolean;
  readonly replacementPublished: boolean;
  readonly replacementHasPassedValidation: boolean;
  readonly replacementHasObservedTrial: boolean;
  readonly dependentRefs: readonly SkillRef[];
  readonly replacementLineageSources: readonly SkillRef[];
  readonly sourceStillHasIndependentUse: boolean;
  readonly sourceHasPublishedRelease: boolean;
  readonly historicalExecutionRefs: readonly string[];
}

export interface SourceRetirementAssessment {
  readonly allowed: boolean;
  readonly recommended: boolean;
  readonly blockers: readonly string[];
  readonly notes: readonly string[];
}
