/**
 * Public L6.5 evolution seam.
 *
 * Provides exact behavior projection, conflict facts, derivation guards,
 * evidence mapping, comparison and lifecycle assessment. L7 remains the
 * decision maker; this module never selects goals, trials, merges or releases.
 */

export type {
  CandidateEvidenceEntry,
  CandidateProfileEvidence,
  BuildSkillBehaviorProfileInput,
  ReadSkillBehaviorProfilesInput,
  SkillBehaviorReader,
} from "@ludensagent/capabilities/evolution/profile";
export type {
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
export type {
  SkillValidationDiagnostic,
  SkillValidationErrorCode,
} from "@ludensagent/capabilities/validation/diagnostics";
export type {
  SkillValidationAnalysis,
  SkillValidationFailureStatus,
  SkillValidationOutcome,
} from "@ludensagent/capabilities/validation/validator";
export {
  buildSkillBehaviorProfile,
  readSkillBehaviorProfiles,
} from "@ludensagent/capabilities/evolution/profile";
export {
  irFactsOfDefinition,
  irLiteralOutputsOfDefinition,
  irOutputKeysOfDefinition,
} from "@ludensagent/capabilities/evolution/ir-facts";
export {
  analyzeSkillConflicts,
  buildConflictRegressionScenarios,
} from "@ludensagent/capabilities/evolution/conflict";
export {
  resolveEvolutionLimits,
} from "@ludensagent/capabilities/evolution/limits";
export type {
  ResolvedEvolutionLimits,
} from "@ludensagent/capabilities/evolution/limits";
export type {
  HistoricalDefinitionReader,
} from "@ludensagent/capabilities/evolution/derivation";
export {
  createDerivedCandidate,
  createMergeCandidate,
  readHistoricalDefinition,
  reviseDerivedCandidate,
} from "@ludensagent/capabilities/evolution/derivation";
export type {
  CandidateRevisionRequest,
  DerivationOutcome,
  DerivationRequest,
  HistoricalDefinition,
} from "@ludensagent/capabilities/evolution/types";
export type {
  SkillValidationSeam,
  ValidateCandidateRequest,
} from "@ludensagent/capabilities/evolution/evidence";
export {
  mapTrialEvidence,
  recordCandidateValidation,
} from "@ludensagent/capabilities/evolution/evidence";
export {
  compareSkills,
} from "@ludensagent/capabilities/evolution/comparison";
export {
  assessPublishFacts,
  assessSourceRetirement,
} from "@ludensagent/capabilities/evolution/lifecycle";
export type {
  CompareSubjectInput,
  SkillComparisonInput,
  SkillEvidenceReader,
} from "@ludensagent/capabilities/evolution/types";
export type {
  ComparisonDimension,
  ConflictConfidence,
  ConflictRegressionScenario,
  ConflictResolutionKind,
  ConflictSeverity,
  ConflictType,
  DeclaredBehaviorEntry,
  DeclaredConstraint,
  DeclaredConstraintFact,
  DeclaredSkillBehavior,
  DeclaredTextFact,
  SkillBehaviorProfile,
  SkillComparison,
  SkillComparisonSubject,
  SkillConflictAnalysis,
  SkillConflictAnalysisInput,
  SkillConflictFinding,
  SkillConflictReport,
  SkillEvolutionLimits,
  SkillEvidenceSummary,
  SkillInteractionContext,
  SkillInteractionObservation,
  SkillInteractionSignal,
  SkillIrSummary,
  SkillResolutionSuggestion,
  SkillVerifyContract,
  PublishFacts,
  PublishFactsInput,
  SourceRetirementAssessment,
  SourceRetirementInput,
  TrialEvidence,
  TrialEvidenceCompleteness,
  TrialExecutionFact,
  TrialVerification,
  ValidationEvidenceResult,
} from "@ludensagent/capabilities/evolution/types";
export {
  DEFAULT_EVOLUTION_LIMITS,
  EVOLUTION_LIMIT_KEYS,
} from "@ludensagent/capabilities/evolution/types";
