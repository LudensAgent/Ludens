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
} from "@ludens/capabilities/resolution/locked-closure-validator";
export type {
  SkillLockedClosureValidatorOptions,
} from "@ludens/capabilities/resolution/locked-closure-validator";
export type {
  SkillClosureLimits,
} from "@ludens/capabilities/resolution/dependency-graph";
export {
  FIXED_EXECUTION_FORMAT,
  FIXED_EXECUTION_SCHEMA_VERSION,
  computeFixedDescriptionFingerprint,
} from "@ludens/capabilities/resolution/fixed-description";
export type {
  FixedBaseExecution,
  FixedDerivedExecution,
  FixedExecutionDescription,
  FixedExecutionNode,
  FixedImplementationBinding,
  StaticBudgetGrant,
  StaticBudgetRequest,
} from "@ludens/capabilities/resolution/fixed-description";
export { createSkillResolver } from "@ludens/capabilities/resolution/resolver";
export type {
  ResolveFailure,
  ResolveResult,
  ResolveStatus,
  SkillResolutionErrorCode,
  SkillResolutionLimits,
  SkillResolver,
  SkillResolverOptions,
  TrustedBindingView,
  TrustedResolveEnvironment,
} from "@ludens/capabilities/resolution/resolver";
export type {
  SkillIrDocument,
} from "@ludens/capabilities/ir/types";
export type {
  SkillValidationDiagnostic,
} from "@ludens/capabilities/validation/diagnostics";
export type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludens/capabilities/validation/contracts";
