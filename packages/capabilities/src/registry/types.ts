/**
 * Internal domain records for the L6.1 Skill Registry.
 *
 * These records are stored behind the Registry facade. Selected immutable
 * validation/trial/usage records are exposed read-only for evidence
 * inspection and comparison; this is not a second management API and does not
 * contain runtime objects, SDK handles, Sessions, Runs, or execution state.
 */

import type {
  GameVersion,
  GameVersionRequirement,
  SkillKind,
  SkillRef,
} from "@ludensagent/capabilities/contracts";

export const CONTENT_SCHEMA_VERSION = 1 as const;
export const CANONICALIZATION_VERSION = 1 as const;

export interface ContractRef {
  readonly id: string;
  readonly version: string;
}

export type LineageRelation =
  | "derived-from"
  | "combined-from"
  | "adapted-from";

export interface LineageDeclaration {
  readonly relation: LineageRelation;
  readonly sources: readonly SkillRef[];
}

export interface BaseSkillExecution {
  readonly type: "base";
  readonly contract: ContractRef;
}

export interface DerivedSkillExecution {
  readonly type: "derived";
  readonly artifact: {
    readonly id: string;
    readonly version: string;
    /**
     * Embedded artifact bytes. L6.1 accepts only embedded content so the
     * content identity never depends on an unverified file path.
     */
    readonly content: string;
  };
}

export type SkillExecution = BaseSkillExecution | DerivedSkillExecution;

interface SkillDefinitionFields {
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly gameVersionRequirement: GameVersionRequirement;
  readonly description: string;
  readonly inputContract: ContractRef;
  readonly outputContract: ContractRef;
  readonly dependencyRefs: readonly SkillRef[];
}

export interface BaseSkillDefinitionInput extends SkillDefinitionFields {
  readonly kind: "base";
  readonly execution: BaseSkillExecution;
  readonly lineage?: null;
}

export interface DerivedSkillDefinitionInput extends SkillDefinitionFields {
  readonly kind: "derived";
  readonly execution: DerivedSkillExecution;
  readonly lineage: LineageDeclaration;
}

export type SkillDefinitionInput =
  | BaseSkillDefinitionInput
  | DerivedSkillDefinitionInput;

export type NormalizedSkillDefinitionInput =
  | (Omit<BaseSkillDefinitionInput, "lineage"> & { readonly lineage: null })
  | DerivedSkillDefinitionInput;

export type SkillDefinition =
  | (Omit<NormalizedSkillDefinitionInput, "kind" | "execution" | "lineage"> & {
      readonly kind: "base";
      readonly execution: BaseSkillExecution;
      readonly lineage: null;
      readonly contentSchemaVersion: typeof CONTENT_SCHEMA_VERSION;
      readonly contentHash: string;
    })
  | (Omit<NormalizedSkillDefinitionInput, "kind" | "execution" | "lineage"> & {
      readonly kind: "derived";
      readonly execution: DerivedSkillExecution;
      readonly lineage: LineageDeclaration;
      readonly contentSchemaVersion: typeof CONTENT_SCHEMA_VERSION;
      readonly contentHash: string;
    });

export type RegistrationStatus = "registered" | "disabled" | "revoked";

export interface ImplementationBinding {
  readonly implementationId: string;
  readonly implementationVersion: string;
  /**
   * Stable external binding identity, not a function object or SDK handle.
   * Actual installation and availability are checked by the trusted
   * composition layer, not inferred from this record.
   */
  readonly bindingKey: string;
}

export interface BaseRegistration {
  readonly registrationId: string;
  readonly ref: SkillRef;
  readonly providerId: string;
  readonly providerRegistrationRevision: string;
  readonly contract: ContractRef;
  readonly implementation: ImplementationBinding;
  readonly status: RegistrationStatus;
  readonly registeredBy: string;
  readonly source: string;
  readonly registeredAt: string;
  readonly aggregateRevision: number;
}

export type CandidateStatus = "open" | "superseded";

export interface CandidateRevision {
  readonly candidateId: string;
  readonly namespace: string;
  readonly skillId: string;
  readonly candidateRevision: number;
  readonly ref: SkillRef;
  readonly createdBy: string;
  readonly source: string;
  readonly createdAt: string;
  readonly changeSummary: string;
  readonly aggregateRevision: number;
}

export type ReleaseStatus = "active" | "deprecated" | "disabled" | "revoked";

export interface SkillRelease {
  readonly releaseId: string;
  readonly ref: SkillRef;
  readonly releaseRevision: number;
  readonly origin:
    | {
        readonly type: "base";
        readonly registrationId: string;
      }
    | {
        readonly type: "candidate";
        readonly candidateRevision: number;
      };
  readonly publishedBy: string;
  readonly source: string;
  readonly publishedAt: string;
  readonly validationRecordIds: readonly string[];
  readonly trialRecordIds: readonly string[];
  readonly dependencyLock: readonly SkillRef[];
  readonly policyRef: string | null;
  readonly status: ReleaseStatus;
  readonly mutationId: string;
  readonly aggregateRevision: number;
}

export type LifecycleOperation =
  | "register"
  | "create_candidate"
  | "revise_candidate"
  | "publish"
  | "deprecate"
  | "disable"
  | "enable"
  | "revoke";

export type LifecycleObjectType =
  | "definition"
  | "base_registration"
  | "candidate"
  | "release";

export interface LifecycleRecord {
  readonly lifecycleId: string;
  readonly objectType: LifecycleObjectType;
  readonly objectId: string;
  readonly ref: SkillRef;
  readonly operation: LifecycleOperation;
  readonly fromStatus: string | null;
  readonly toStatus: string;
  readonly actorId: string;
  readonly source: string;
  readonly mutationId: string;
  readonly recordedAt: string;
  readonly aggregateRevision: number;
  readonly reason: string | null;
  readonly evidenceRefs: readonly string[];
}

export interface LineageRecord {
  readonly lineageId: string;
  readonly candidateId: string;
  readonly candidateRevision: number;
  readonly ref: SkillRef;
  readonly relation: LineageRelation;
  readonly sources: readonly SkillRef[];
  readonly createdBy: string;
  readonly source: string;
  readonly createdAt: string;
  readonly aggregateRevision: number;
}

export type ValidationStatus = "passed" | "failed";

export interface ValidationRecord {
  readonly validationId: string;
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly validatorId: string;
  readonly validatorVersion: string;
  readonly status: ValidationStatus;
  readonly diagnostics: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly recordedBy: string;
  readonly source: string;
  readonly recordedAt: string;
  readonly mutationId: string;
}

export type TrialOutcome = "observed" | "inconclusive" | "failed";

export interface TrialRecord {
  readonly trialId: string;
  readonly ref: SkillRef;
  readonly contentHash: string;
  readonly outcome: TrialOutcome;
  readonly environment: {
    readonly gameVersion: GameVersion;
    readonly environmentRevision: string | null;
  };
  readonly evidenceRefs: readonly string[];
  readonly recordedBy: string;
  readonly source: string;
  readonly recordedAt: string;
  readonly mutationId: string;
}

export interface UsageRecord {
  readonly usageId: string;
  readonly ref: SkillRef;
  readonly releaseId: string;
  readonly executionId: string | null;
  readonly summary: string;
  readonly recordedBy: string;
  readonly source: string;
  readonly recordedAt: string;
  readonly mutationId: string;
}

export interface ExactSkillView {
  readonly definition: SkillDefinition;
  readonly baseRegistration: BaseRegistration | null;
  readonly releases: readonly SkillRelease[];
  readonly lifecycle: readonly LifecycleRecord[];
  readonly defaultReleaseId: string | null;
  readonly aggregateRevision: number;
}

export interface CandidateView {
  readonly candidate: CandidateRevision;
  /**
   * Derived from the aggregate head: only the highest candidate revision is
   * open; earlier immutable revisions are superseded.
   */
  readonly status: CandidateStatus;
  readonly definition: SkillDefinition;
  readonly lineage: LineageRecord | null;
  /**
   * Evidence links are derived by exact contentHash when the view is built.
   * The immutable CandidateRevision record does not carry mutable evidence
   * arrays, so recording validation or trial evidence never rewrites it.
   */
  readonly validationRecordIds: readonly string[];
  readonly trialRecordIds: readonly string[];
}

export type RegistryEvidenceRecord =
  | ValidationRecord
  | TrialRecord
  | UsageRecord;

export interface RegistryReadScope {
  readonly namespaces?: readonly string[];
  readonly includeCandidates?: boolean;
}

export interface RegistrySkillSummary {
  readonly kind: SkillKind;
  readonly namespace: string;
  readonly skillId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly candidateRevision?: number;
}

export type RegistryPermission =
  | "registry.read"
  | "registry.candidate.read"
  | "registry.candidate.write"
  | "registry.base.register"
  | "registry.publish"
  | "registry.lifecycle"
  | "registry.evidence.validation"
  | "registry.evidence.trial"
  | "registry.evidence.usage";

/** Closed permission vocabulary shared by Registry and trusted consumers. */
export const REGISTRY_PERMISSIONS: readonly RegistryPermission[] = [
  "registry.read",
  "registry.candidate.read",
  "registry.candidate.write",
  "registry.base.register",
  "registry.publish",
  "registry.lifecycle",
  "registry.evidence.validation",
  "registry.evidence.trial",
  "registry.evidence.usage",
];

/**
 * Trusted caller context supplied by the composition layer. Payload fields can
 * never grant permissions or provide a provider identity.
 */
export interface RegistryContext {
  readonly actorId: string;
  readonly source: string;
  readonly permissions: readonly RegistryPermission[];
  readonly providerId?: string;
  readonly readableNamespaces?: readonly string[];
}

export interface LockedClosureInput {
  readonly root: SkillRef;
  readonly dependencies: readonly SkillRef[];
  readonly gameVersionRequirement: GameVersionRequirement;
}

export type LockedClosureValidation =
  | { readonly status: "valid" }
  | { readonly status: "invalid"; readonly diagnostics: readonly string[] }
  | { readonly status: "unavailable"; readonly reason: string };

/**
 * Narrow publication seam owned by L6.3. L6.1 only delegates locked-closure
 * validation for an already exact dependency set; it never resolves `latest`
 * or creates an invocation binding.
 */
export interface LockedClosureValidator {
  validate(
    input: LockedClosureInput,
  ): LockedClosureValidation | Promise<LockedClosureValidation>;
}

export interface RegisterBaseInput {
  readonly definition: SkillDefinitionInput;
  readonly providerRegistrationRevision: string;
  readonly contract: ContractRef;
  readonly implementation: ImplementationBinding;
  readonly mutationId: string;
  readonly expectedRevision: number;
  readonly declaredContentHash?: string;
}

export interface CreateCandidateInput {
  readonly definition: SkillDefinitionInput;
  readonly changeSummary: string;
  /** Exact evidence references, e.g. the conflict report used for derivation. */
  readonly evidenceRefs?: readonly string[];
  readonly mutationId: string;
  readonly expectedRevision: number;
  readonly declaredContentHash?: string;
}

export interface ReviseCandidateInput {
  readonly namespace: string;
  readonly skillId: string;
  readonly candidateRevision: number;
  readonly definition: SkillDefinitionInput;
  readonly changeSummary: string;
  /** Exact evidence references, e.g. the conflict report used for derivation. */
  readonly evidenceRefs?: readonly string[];
  readonly mutationId: string;
  readonly expectedRevision: number;
  readonly declaredContentHash?: string;
}

export interface RecordValidationInput {
  readonly ref: SkillRef;
  readonly validatorId: string;
  readonly validatorVersion: string;
  readonly status: ValidationStatus;
  readonly diagnostics?: readonly string[];
  readonly evidenceRefs?: readonly string[];
  readonly mutationId: string;
  readonly expectedRevision: number;
}

export interface RecordTrialInput {
  readonly ref: SkillRef;
  readonly outcome: TrialOutcome;
  readonly environment: {
    readonly gameVersion: GameVersion;
    readonly environmentRevision?: string | null;
  };
  readonly evidenceRefs?: readonly string[];
  readonly mutationId: string;
  readonly expectedRevision: number;
}

export interface RecordUsageInput {
  readonly ref: SkillRef;
  readonly releaseId: string;
  readonly executionId?: string | null;
  readonly summary: string;
  readonly mutationId: string;
  readonly expectedRevision: number;
}

/**
 * Stable result of an idempotent mutation. `recordIds` point to committed
 * records in the same snapshot as the mutation receipt.
 */
export interface MutationOutcome {
  readonly mutationId: string;
  readonly operation: string;
  readonly ref: SkillRef;
  readonly recordIds: readonly string[];
}

export interface RegistryMutationView {
  readonly mutationId: string;
  readonly actorId: string;
  readonly operation: string;
  readonly ref: SkillRef;
  readonly recordIds: readonly string[];
}

export type PublishTarget =
  | {
      readonly type: "candidate";
      readonly namespace: string;
      readonly skillId: string;
      readonly candidateRevision: number;
    }
  | {
      readonly type: "base";
      readonly ref: SkillRef;
    };

export interface PublishInput {
  readonly target: PublishTarget;
  readonly policyRef?: string | null;
  readonly mutationId: string;
  readonly expectedRevision: number;
}

export interface ReleaseLifecycleInput {
  readonly ref: SkillRef;
  readonly reason: string;
  readonly evidenceRefs?: readonly string[];
  readonly mutationId: string;
  readonly expectedRevision: number;
}
