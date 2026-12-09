/**
 * Public entry for L6.2 Skill discovery.
 *
 * Exposes one cohesive facade plus its trusted context and result vocabulary.
 * The document identity codec is public so trusted P7 adapters can map a
 * provider-local document id back to the exact SkillRef. Cursor encoding and
 * the rest of the projection remain internal seams.
 */

export { createSkillDiscovery } from "@ludensagent/capabilities/discovery/discovery";
export {
  decodeSkillDocumentId,
  encodeSkillDocumentId,
} from "@ludensagent/capabilities/discovery/projection";
export {
  SkillDiscoveryError,
} from "@ludensagent/capabilities/discovery/errors";
export type {
  SkillDiscoveryErrorCode,
  SkillDiscoveryErrorDetail,
} from "@ludensagent/capabilities/discovery/errors";
export { SKILL_COMPATIBILITY_MODES } from "@ludensagent/capabilities/discovery/types";
export type {
  SkillCompatibilityMode,
  SkillDiscovery,
  SkillDiscoveryCandidate,
  SkillDiscoveryContext,
  SkillDiscoveryDocument,
  SkillDiscoveryEvidence,
  SkillDiscoveryExecution,
  SkillDiscoveryImplementationBinding,
  SkillDiscoveryIssue,
  SkillDiscoveryIssueCode,
  SkillDiscoveryItem,
  SkillDiscoveryLimits,
  SkillDiscoveryLineage,
  SkillDiscoveryListInput,
  SkillDiscoveryOptions,
  SkillDiscoveryOwner,
  SkillDiscoveryPage,
  SkillDiscoveryQuery,
  SkillDiscoveryRegistrationOwner,
  SkillDiscoveryRelease,
} from "@ludensagent/capabilities/discovery/types";
