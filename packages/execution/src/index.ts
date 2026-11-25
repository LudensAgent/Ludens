/**
 * Public L4 entry.
 *
 * Exposes the narrow Adapter Port vocabulary, the execution-material store,
 * the runtime factory, and budget helpers. Internal interpreter/admission
 * modules remain available through explicit subpath seams for tests and
 * Core composition but are not the package's main surface.
 */

export type {
  AdapterEffectDeclaration,
  AdapterEffectReserveReply,
  AdapterEffectReserveRequest,
  AdapterEffectSettleRequest,
  AdapterEnvironmentSnapshot,
  AdapterOperationEvidence,
  AdapterOperationLookup,
  AdapterOperationProgress,
  AdapterOperationProgressReplay,
  AdapterOperationProgressReplayPage,
  AdapterOperationProgressReplayRequest,
  AdapterOperationRequest,
  AdapterOperationResult,
  AdapterInputValidationIssue,
  AdapterInputValidationRequest,
  AdapterInputValidationResult,
  AdapterOperationStatus,
  AdapterValidationRequest,
  AdapterValidationResult,
  BaseImplementationIdentity,
  BaseSkillImplementation,
  CallOutput,
  EffectEnforcement,
  EffectLedgerEntry,
  ExecutionBindingRef,
  ExecutionBudgetState,
  ExecutionCallReport,
  ExecutionCompleteness,
  ExecutionMaterial,
  ExecutionMaterialStore,
  ExecutionOriginRef,
  ExecutionProgramPhase,
  ExecutionProgramState,
  ExecutionReport,
  MaterialCreateResult,
  PendingOperation,
  SkillAdapterPort,
  SkillExecutionCancelOutcome,
  SkillExecutionLifecycleEvent,
  SkillExecutionLifecycleEventType,
  SkillExecutionProgress,
  SkillExecutionRuntime,
  SkillExecutionStartInput,
  SkillExecutionStartOutcome,
  SkillExecutionStatus,
  SkillExecutionStatusRecord,
  SkillExecutionTerminalStatus,
  SkillGrantAuthority,
  SkillGrantCheck,
  SkillGrantDecision,
  SkillGrantOperation,
  SkillResultPage,
  SkillResultReadInput,
} from "@ludens/execution/contracts";

export {
  EXECUTION_MATERIAL_FORMAT,
  EXECUTION_MATERIAL_SCHEMA_VERSION,
  INTERPRETER_VERSION,
  JS_INTERPRETER_VERSION,
  SUPPORTED_INTERPRETER_VERSIONS,
  SUPPORTED_FIXED_EXECUTION_SCHEMA_VERSION,
} from "@ludens/execution/contracts";

export {
  sameBinding,
  sameEnvironment,
  sameImplementationIdentity,
} from "@ludens/execution/adapter";

export {
  createFileExecutionMaterialStore,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
  resultRefFor,
  serializeReport,
} from "@ludens/execution/material-store";

export {
  createExecutionMaterial,
  createSkillExecutionRuntime,
} from "@ludens/execution/runtime";
export type {
  ExecutionMaterialDraft,
  SkillExecutionRuntimeOptions,
} from "@ludens/execution/runtime";

export {
  createSkillFeedbackConsumer,
} from "@ludens/execution/feedback";
export type {
  SkillFeedbackConsumer,
  SkillFeedbackConsumerOptions,
  SkillFeedbackEvent,
  SkillFeedbackSubscription,
} from "@ludens/execution/feedback";

export {
  SKILL_EXECUTION_ERROR_CODES,
  SkillExecutionError,
  executionFailure,
  isSkillExecutionError,
} from "@ludens/execution/errors";
export type {
  SkillExecutionErrorCode,
  SkillExecutionErrorDetails,
} from "@ludens/execution/errors";
