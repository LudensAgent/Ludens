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
} from "@ludensagent/execution/contracts";

export {
  EXECUTION_MATERIAL_FORMAT,
  EXECUTION_MATERIAL_SCHEMA_VERSION,
  INTERPRETER_VERSION,
  JS_INTERPRETER_VERSION,
  SUPPORTED_INTERPRETER_VERSIONS,
  SUPPORTED_FIXED_EXECUTION_SCHEMA_VERSION,
} from "@ludensagent/execution/contracts";

export {
  sameBinding,
  sameEnvironment,
  sameImplementationIdentity,
} from "@ludensagent/execution/adapter";

export {
  createFileExecutionMaterialStore,
  createInMemoryExecutionMaterialStore,
  deriveMaterialRef,
  resultRefFor,
  serializeReport,
} from "@ludensagent/execution/material-store";

export {
  createExecutionMaterial,
  createSkillExecutionRuntime,
} from "@ludensagent/execution/runtime";
export type {
  ExecutionMaterialDraft,
  SkillExecutionRuntimeOptions,
} from "@ludensagent/execution/runtime";

export {
  createSkillFeedbackConsumer,
} from "@ludensagent/execution/feedback";
export type {
  SkillFeedbackConsumer,
  SkillFeedbackConsumerOptions,
  SkillFeedbackEvent,
  SkillFeedbackSubscription,
} from "@ludensagent/execution/feedback";

export {
  SKILL_EXECUTION_ERROR_CODES,
  SkillExecutionError,
  executionFailure,
  isSkillExecutionError,
} from "@ludensagent/execution/errors";
export type {
  SkillExecutionErrorCode,
  SkillExecutionErrorDetails,
} from "@ludensagent/execution/errors";
