/**
 * Core L6.5 Skill management seam.
 *
 * Trusted evidence recording from real L4 executions and the bounded
 * `skill__manage` tool. The Registry remains the only writer of
 * Skill/candidate/evidence facts.
 */

export type {
  RecordTrialFromExecutionInput,
  RecordTrialResult,
  RecordUsageFromExecutionInput,
  RecordUsageResult,
  SkillEvidenceRecorder,
  SkillEvidenceRecorderOptions,
} from "@ludens/core/skill-management/types.ts";
export {
  createSkillEvidenceRecorder,
} from "@ludens/core/skill-management/evidence.ts";
export type {
  SkillManageOperation,
  SkillManagementContexts,
  SkillManagementToolOptions,
} from "@ludens/core/skill-management/tools.ts";
export {
  createSkillManagementTools,
  SKILL_MANAGE_OPERATIONS,
  SKILL_MANAGE_TOOL_NAME,
} from "@ludens/core/skill-management/tools.ts";
