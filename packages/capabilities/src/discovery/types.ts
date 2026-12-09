/**
 * Public types for L6.2 Skill discovery.
 *
 * Discovery exposes candidates and facts reconstructed from the L6.1 Registry.
 * It never selects a goal or method, grants execution, resolves dependencies,
 * or publishes anything.
 */

import type {
  GameVersion,
  GameVersionMatch,
  GameVersionRequirement,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type {
  ContractRef,
  LineageRelation,
  RegistryContext,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";
import type { SkillDiscoveryErrorCode } from "@ludensagent/capabilities/discovery/errors";

/**
 * Trusted discovery context bound by the composition layer. Query inputs can
 * never supply or override these values.
 */
export interface SkillDiscoveryContext {
  readonly registryContext: RegistryContext;

  /**
   * Trusted observed game version. When absent, every version match is
   * `unknown / actual_version_unavailable`; no scheme is inferred from
   * gameId or any other field.
   */
  readonly actualGameVersion?: GameVersion;

  /** Trusted namespace scope. Query inputs may only narrow it. */
  readonly namespaceScope?: readonly string[];
}

export const SKILL_COMPATIBILITY_MODES = [
  "compatible_only",
  "compatible_or_unknown",
  "all",
] as const;

export type SkillCompatibilityMode =
  (typeof SKILL_COMPATIBILITY_MODES)[number];

export interface SkillDiscoveryQuery {
  /** Free text matched against skillId, namespace, and description. */
  readonly query?: string;

  /** Namespace filter; intersected with the trusted scope. */
  readonly namespaces?: readonly string[];

  readonly kind?: SkillKind;

  /** Include derived candidates visible to the caller. */
  readonly includeCandidates?: boolean;

  /** Include deprecated/disabled/revoked and superseded state for diagnosis. */
  readonly includeInactive?: boolean;

  /**
   * Compatibility filter. Defaults to `compatible_or_unknown`: unknown is not
   * treated as compatible, but a possibly relevant candidate is not silently
   * dropped. A strict callable list uses `compatible_only`; diagnostics use
   * `all`.
   */
  readonly compatibility?: SkillCompatibilityMode;

  readonly limit?: number;
  readonly cursor?: string;
}

/** Catalog listing filters; free-text query belongs to search only. */
export type SkillDiscoveryListInput = Omit<SkillDiscoveryQuery, "query">;

/**
 * Declared implementation binding identity. This is a Registry fact, not
 * proof that the implementation is installed, authorized, or executable.
 */
export interface SkillDiscoveryImplementationBinding {
  readonly implementationId: string;
  readonly implementationVersion: string;
  readonly bindingKey: string;
}

export interface SkillDiscoveryRegistrationOwner {
  readonly registrationId: string;
  readonly providerId: string;
  readonly providerRegistrationRevision: string;
  readonly registeredBy: string;
  readonly source: string;
  readonly status: "registered" | "disabled" | "revoked";
  readonly implementation: SkillDiscoveryImplementationBinding;
}

export interface SkillDiscoveryOwner {
  /** Trusted base registration provenance, when one exists. */
  readonly registration: SkillDiscoveryRegistrationOwner | null;

  /** Actor that created the visible derived candidate. */
  readonly candidateOwnerId: string | null;
  readonly candidateSource: string | null;
}

export interface SkillDiscoveryRelease {
  readonly releaseId: string;
  readonly status: "active" | "deprecated" | "disabled" | "revoked";
  readonly releaseRevision: number;
  readonly publishedAt: string;
  readonly publishedBy: string;
  readonly isDefault: boolean;
  readonly validationRecordIds: readonly string[];
  readonly trialRecordIds: readonly string[];
}

export interface SkillDiscoveryCandidate {
  readonly candidateRevision: number;
  readonly status: "open" | "superseded";
  readonly createdBy: string;
  readonly source: string;
  readonly createdAt: string;
}

/**
 * One discoverable Skill. The complete four-field SkillRef is always present;
 * it is never reduced to a skill id or a namespace/skillId pair.
 */
export interface SkillDiscoveryItem {
  readonly ref: SkillRef;
  readonly kind: SkillKind;
  readonly gameVersionRequirement: GameVersionRequirement;
  readonly compatibility: GameVersionMatch;
  readonly description: string;
  readonly release: SkillDiscoveryRelease | null;
  readonly candidate: SkillDiscoveryCandidate | null;
  readonly owner: SkillDiscoveryOwner;
  readonly dependencyRefs?: readonly SkillRef[];
  readonly lineageSources?: readonly SkillRef[];
  /** Latest readable candidate validation. "none" means no records exist. */
  readonly candidateValidationStatus?: "passed" | "failed" | "none";
  /** Complete compatible dependency bindings. An empty list is a valid closure. */
  readonly requiredImplementations?: readonly SkillDiscoveryImplementationBinding[];

  /** Stable provider-local document identity for exact reads. */
  readonly documentId: string;

  /**
   * Exact input contract ref for this definition. Optional so an existing
   * discovery implementation remains valid; the bundled projection always
   * supplies it, which lets a listing render a compact input signature
   * without an extra document read.
   */
  readonly inputContract?: ContractRef;

  /**
   * Optional inline input schema parsed from a derived Skill's artifact.
   * When present, discovery and capability providers project it as the
   * Skill's effective input schema.
   */
  readonly inlineInputSchema?: SkillDataSchema;

  /** Derived artifact format when the Skill is derived and parseable. */
  readonly artifactFormat?: "ludens.skill-ir" | "ludens.skill-js";

  /** Whether a derived JS Skill includes a post-execution read-only verifier. */
  readonly hasVerify?: boolean;

  /**
   * Epoch milliseconds from the release/candidate record. Absent when no
   * record exists or the stored timestamp is invalid; absence is not 1970.
   */
  readonly createdAt?: number;
}

export type SkillDiscoveryIssueCode = Extract<
  SkillDiscoveryErrorCode,
  "catalog_changed" | "record_changed_during_read" | "read_unavailable"
>;

export interface SkillDiscoveryIssue {
  readonly code: SkillDiscoveryIssueCode;
  readonly retryable: boolean;
  readonly message: string;
  readonly ref?: SkillRef;
}

export interface SkillDiscoveryPage {
  readonly items: readonly SkillDiscoveryItem[];

  /**
   * Present only when the page is coherent and more filtered items exist.
   * A partial page never offers a cursor.
   */
  readonly nextCursor?: string;
  readonly truncated: boolean;

  /**
   * `complete` means every in-scope catalog summary was hydrated without a
   * read issue. It is not a transactional snapshot guarantee.
   */
  readonly completeness: "complete" | "partial";
  readonly issues: readonly SkillDiscoveryIssue[];
}

export type SkillDiscoveryExecution =
  | {
      readonly type: "base";
      readonly contract: ContractRef;
    }
  | {
      readonly type: "derived";
      readonly artifact: {
        readonly id: string;
        readonly version: string;
        /**
         * Bounded artifact body. `contentTruncated` is true when the body was
         * clipped; a truncated body must never be treated as executable.
         */
        readonly content: string;
        readonly contentTruncated: boolean;
      };
    };

export interface SkillDiscoveryLineage {
  readonly relation: LineageRelation;
  readonly sources: readonly SkillRef[];
}

export interface SkillDiscoveryEvidence {
  readonly releaseValidationRecordIds: readonly string[];
  readonly releaseTrialRecordIds: readonly string[];
  readonly candidateValidationRecordIds: readonly string[];
  readonly candidateTrialRecordIds: readonly string[];
}

/**
 * Exact-read result. Identity, status, and evidence fields are complete even
 * when the synthesized `content` summary is truncated.
 */
export interface SkillDiscoveryDocument {
  readonly ref: SkillRef;
  readonly kind: SkillKind;
  readonly description: string;
  readonly gameVersionRequirement: GameVersionRequirement;
  readonly compatibility: GameVersionMatch;
  readonly release: SkillDiscoveryRelease | null;
  readonly candidate: SkillDiscoveryCandidate | null;
  readonly owner: SkillDiscoveryOwner;
  readonly lineage: SkillDiscoveryLineage | null;
  readonly dependencyRefs: readonly SkillRef[];
  readonly inputContract: ContractRef;
  readonly inlineInputSchema?: SkillDataSchema;
  readonly outputContract: ContractRef;
  readonly execution: SkillDiscoveryExecution;
  readonly evidence: SkillDiscoveryEvidence;
  readonly createdAt?: number;
  readonly content: string;
  readonly truncated: boolean;
  readonly documentId: string;
}

export interface SkillDiscoveryLimits {
  readonly maxCatalogEntries?: number;
  readonly maxHydrationConcurrency?: number;
  readonly maxPageSize?: number;
  readonly maxCursorChars?: number;
  readonly maxDocumentChars?: number;
  readonly maxArtifactChars?: number;
}

export interface SkillDiscoveryOptions {
  readonly registry: SkillRegistry;
  readonly context: SkillDiscoveryContext;
  readonly limits?: SkillDiscoveryLimits;
}

export interface SkillDiscovery {
  search(input: SkillDiscoveryQuery): Promise<SkillDiscoveryPage>;
  list(input: SkillDiscoveryListInput): Promise<SkillDiscoveryPage>;
  read(ref: SkillRef): Promise<SkillDiscoveryDocument | null>;
}
