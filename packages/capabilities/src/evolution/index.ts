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
} from "@ludens/capabilities/evolution/profile";
export type {
  SkillDataSchema,
} from "@ludens/capabilities/validation/contracts";
export type {
  SkillValidationDiagnostic,
  SkillValidationErrorCode,
} from "@ludens/capabilities/validation/diagnostics";
export type {
  SkillValidationAnalysis,
  SkillValidationFailureStatus,
  SkillValidationOutcome,
} from "@ludens/capabilities/validation/validator";
export {
  buildSkillBehaviorProfile,
  readSkillBehaviorProfiles,
} from "@ludens/capabilities/evolution/profile";
export {
  irFactsOfDefinition,
  irLiteralOutputsOfDefinition,
  irOutputKeysOfDefinition,
} from "@ludens/capabilities/evolution/ir-facts";
export {
  analyzeSkillConflicts,
  buildConflictRegressionScenarios,
} from "@ludens/capabilities/evolution/conflict";
export {
  resolveEvolutionLimits,
} from "@ludens/capabilities/evolution/limits";
export type {
  ResolvedEvolutionLimits,
} from "@ludens/capabilities/evolution/limits";
export type {
  HistoricalDefinitionReader,
} from "@ludens/capabilities/evolution/derivation";
export {
  createDerivedCandidate,
  createMergeCandidate,
  readHistoricalDefinition,
  reviseDerivedCandidate,
} from "@ludens/capabilities/evolution/derivation";
export type {
  CandidateRevisionRequest,
  DerivationOutcome,
  DerivationRequest,
  HistoricalDefinition,
} from "@ludens/capabilities/evolution/types";
export type {
  SkillValidationSeam,
  ValidateCandidateRequest,
} from "@ludens/capabilities/evolution/evidence";
export {
  mapTrialEvidence,
  recordCandidateValidation,
} from "@ludens/capabilities/evolution/evidence";
export {
  compareSkills,
} from "@ludens/capabilities/evolution/comparison";
export {
  assessPublishFacts,
  assessSourceRetirement,
} from "@ludens/capabilities/evolution/lifecycle";
export type {
  CompareSubjectInput,
  SkillComparisonInput,
  SkillEvidenceReader,
} from "@ludens/capabilities/evolution/types";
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
} from "@ludens/capabilities/evolution/types";
export {
  DEFAULT_EVOLUTION_LIMITS,
  EVOLUTION_LIMIT_KEYS,
} from "@ludens/capabilities/evolution/types";
