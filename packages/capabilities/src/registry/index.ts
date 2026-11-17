/**
 * Public entry for the L6.1 Skill Registry domain.
 *
 * Exposes the identity/definition vocabulary, the pure content-hash rule, and
 * the cohesive Registry facade. Storage backends remain internal seams.
 */

export { RegistryError } from "@ludens/capabilities/registry/errors";
export type {
  CommitState,
  RegistryErrorCode,
  RegistryErrorDetail,
} from "@ludens/capabilities/registry/errors";
export type {
  BaseSkillDefinitionInput,
  BaseSkillExecution,
  CandidateView,
  ContractRef,
  CreateCandidateInput,
  DerivedSkillDefinitionInput,
  DerivedSkillExecution,
  ExactSkillView,
  LineageDeclaration,
  LineageRelation,
  LockedClosureInput,
  LockedClosureValidation,
  LockedClosureValidator,
  MutationOutcome,
  PublishInput,
  PublishTarget,
  RecordTrialInput,
  RecordUsageInput,
  RecordValidationInput,
  RegisterBaseInput,
  RegistryContext,
  RegistryEvidenceRecord,
  RegistryMutationView,
  RegistryPermission,
  RegistryReadScope,
  RegistrySkillSummary,
  ReleaseLifecycleInput,
  ReviseCandidateInput,
  SkillDefinition,
  SkillDefinitionInput,
  SkillExecution,
  TrialOutcome,
  TrialRecord,
  UsageRecord,
  ValidationRecord,
} from "@ludens/capabilities/registry/types";
export { createSkillRegistry } from "@ludens/capabilities/registry/registry";
export type {
  SkillRegistry,
  SkillRegistryOptions,
} from "@ludens/capabilities/registry/registry";
export {
  computeContentHash,
  contentHashOfDefinition,
} from "@ludens/capabilities/registry/content-hash";
