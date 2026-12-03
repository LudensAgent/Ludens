/**
 * Core L4-E Skill execution bridge.
 *
 * Stable bridge tools resolve an exact Skill, persist L4 material before P6
 * dispatch, map P6 ExecutionPort to L4, and expose authorized status, cancel,
 * and bounded result reads. P6 remains the external handoff/Journal/Notice
 * authority; L4 remains the only interpreter.
 */

export {
  SKILL_CANCEL_TOOL_NAME,
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
} from "@ludens/core/skill-execution/types.ts";
export type {
  SkillEnvironmentRequest,
  SkillExecutionPortOptions,
  SkillExecutionResolver,
  SkillExecutionRuntimePort,
  SkillExecutionToolOptions,
  SkillFocusRefObservation,
} from "@ludens/core/skill-execution/types.ts";
export {
  canonicalJson,
  normalizeFocusRef,
  readSkillSequenceArguments,
  readSkillStartArguments,
} from "@ludens/core/skill-execution/arguments.ts";
export type {
  SkillHandleResolver,
  SkillSequenceArguments,
  SkillSequenceLimits,
  SkillSequenceStepArguments,
  SkillStartArguments,
} from "@ludens/core/skill-execution/arguments.ts";
export {
  createSkillExecutionPort,
} from "@ludens/core/skill-execution/port.ts";
export {
  createSkillExecutionTools,
} from "@ludens/core/skill-execution/tools.ts";
export {
  createFocusAlignmentTracker,
  type FocusAlignmentSignalOptions,
  type FocusAlignmentTracker,
  type FocusAlignmentTrackerOptions,
} from "@ludens/core/skill-execution/focus-alignment.ts";
