/**
 * Public entry for trusted L6.3 composition/resolution wiring.
 *
 * The Resolver is a deep operation called only by trusted composition. This
 * entry exposes its factory/result vocabulary, the injectable Registry
 * locked-closure validator, the contract lookup types composition injects, and
 * the description types callers read. Internal graph/validator implementation
 * types are not re-exported; `SkillIrDocument` appears because the fixed
 * description pins each derived node's parsed IR.
 */

export {
  createSkillLockedClosureValidator,
} from "@ludensagent/capabilities/resolution/locked-closure-validator";
export type {
  SkillLockedClosureValidatorOptions,
} from "@ludensagent/capabilities/resolution/locked-closure-validator";
export type {
  SkillClosureLimits,
} from "@ludensagent/capabilities/resolution/dependency-graph";
export {
  FIXED_EXECUTION_FORMAT,
  FIXED_EXECUTION_SCHEMA_VERSION,
  SEQUENCE_NAMESPACE,
  SEQUENCE_VALIDATOR_ID,
  SEQUENCE_VALIDATOR_VERSION,
  computeFixedDescriptionFingerprint,
  sequenceMatchesDescription,
} from "@ludensagent/capabilities/resolution/fixed-description";
export type {
  FixedBaseExecution,
  FixedDerivedExecution,
  FixedExecutionDescription,
  FixedExecutionNode,
  FixedImplementationBinding,
  SequenceStepMatchInput,
  StaticBudgetGrant,
  StaticBudgetRequest,
} from "@ludensagent/capabilities/resolution/fixed-description";
export {
  createSkillResolver,
  MAX_SEQUENCE_STEPS,
  SEQUENCE_PLAN_ID_PATTERN,
} from "@ludensagent/capabilities/resolution/resolver";
export type {
  IrProgramLimits,
  IrProgramPlan,
  ResolveFailure,
  ResolveResult,
  ResolveStatus,
  SequencePlan,
  SequenceStepPlan,
  SkillResolutionErrorCode,
  SkillResolutionLimits,
  SkillResolver,
  SkillResolverOptions,
  TrustedBindingView,
  TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution/resolver";
export type {
  SkillIrDocument,
} from "@ludensagent/capabilities/ir/types";
export type {
  SkillValidationDiagnostic,
} from "@ludensagent/capabilities/validation/diagnostics";
export type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
