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
} from "@ludensagent/core/skill-management/types.ts";
export {
  createSkillEvidenceRecorder,
} from "@ludensagent/core/skill-management/evidence.ts";
export type {
  DerivedSkillArtifactFormat,
  SkillManageOperation,
  SkillManagementContexts,
  SkillManagementToolOptions,
} from "@ludensagent/core/skill-management/tools.ts";
export {
  createSkillManagementTools,
  SKILL_MANAGE_OPERATIONS,
  SKILL_MANAGE_TOOL_NAME,
} from "@ludensagent/core/skill-management/tools.ts";
export type {
  SkillAuthorCatalogSummaryEntry,
  SkillAuthorContractDetail,
  SkillAuthorJobRecord,
  SkillAuthorJobStatus,
  SkillAuthorJobStore,
  SkillAuthorMode,
  SkillAuthorOpenCandidateSummary,
  SkillAuthorOperation,
  SkillAuthorSubagentHandle,
  SkillAuthorSubagentLimits,
  SkillAuthorSubagentOptions,
} from "@ludensagent/core/skill-management/author-subagent.ts";
export {
  createMemorySkillAuthorJobStore,
  createSkillAuthorSubagent,
  DEFAULT_AUTHOR_REPAIR_THINKING_GUIDANCE,
  DEFAULT_AUTHOR_THINKING_GUIDANCE,
  formatSkillAuthorJobsTail,
  SKILL_AUTHOR_ALLOWED_MANAGE_OPS,
  SKILL_AUTHOR_JOB_STATUSES,
  SKILL_AUTHOR_MODES,
  SKILL_AUTHOR_OPERATIONS,
  SKILL_AUTHOR_TOOL_NAME,
} from "@ludensagent/core/skill-management/author-subagent.ts";
