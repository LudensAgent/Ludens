/**
 * Public entry for L6.2 Skill discovery.
 *
 * Exposes one cohesive facade plus its trusted context and result vocabulary.
 * The document identity codec is public so trusted P7 adapters can map a
 * provider-local document id back to the exact SkillRef. Cursor encoding and
 * the rest of the projection remain internal seams.
 */

export { createSkillDiscovery } from "@ludens/capabilities/discovery/discovery";
export {
  decodeSkillDocumentId,
  encodeSkillDocumentId,
} from "@ludens/capabilities/discovery/projection";
export {
  SkillDiscoveryError,
} from "@ludens/capabilities/discovery/errors";
export type {
  SkillDiscoveryErrorCode,
  SkillDiscoveryErrorDetail,
} from "@ludens/capabilities/discovery/errors";
export { SKILL_COMPATIBILITY_MODES } from "@ludens/capabilities/discovery/types";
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
} from "@ludens/capabilities/discovery/types";
