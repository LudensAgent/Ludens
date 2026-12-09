/**
 * Domain types for the F2 package lifecycle.
 *
 * These types describe the data the composition layer validates, persists and
 * exposes. They never grant execution permission: installing or enabling a
 * package creates no Session, starts no Run and grants no Skill.
 */

import type { GameVersionRequirement, SkillRef } from "@ludensagent/capabilities/contracts";
import type { BaseSkillDefinitionInput } from "@ludensagent/capabilities/registry";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import type {
  KnowledgeApplicability,
  KnowledgeDomainDescriptor,
  KnowledgeSourceAuthority,
} from "@ludensagent/cognitive-resources/knowledge";

/**
 * Error codes returned by the loader and lifecycle.
 *
 * The first eleven come from F2-adapter-package-lifecycle.md §3.5. The
 * remaining codes are the closed extensions recorded in the F2 tracker:
 * - `validation_failed`: L6 validation returned a non-valid status.
 * - `unsupported`: a v1-deferred feature (dependencies, derived assets,
 *   non-TypeScript runtime) is declared.
 * - `path_unsafe`: a package path escapes the package root.
 * - `asset_invalid`: an asset file or reference is malformed.
 * - `allowlist_denied`: the runtime module is not in the trusted catalog.
 * - `state_conflict`: Package State Store revision CAS failed.
 * - `state_corrupt`: the persisted package state failed validation.
 * - `io_error`: an unexpected read/write failure (a missing declared asset
 *   is reported as `integrity_mismatch` instead).
 */
export const PACKAGE_ERROR_CODES = [
  "not_found",
  "invalid_state",
  "sessions_active",
  "gate_timeout",
  "manifest_invalid",
  "integrity_mismatch",
  "identity_mismatch",
  "digest_mismatch",
  "registration_conflict",
  "knowledge_ingest_failed",
  "registry_unavailable",
  "validation_failed",
  "unsupported",
  "path_unsafe",
  "asset_invalid",
  "allowlist_denied",
  "state_conflict",
  "state_corrupt",
  "io_error",
] as const;

export type PackageErrorCode = (typeof PACKAGE_ERROR_CODES)[number];

/** Steps recorded in the install/uninstall step log. */
export const INSTALL_STEPS = [
  "precheck",
  "knowledge",
  "register",
  "validate",
  "publish",
  "commit",
  "disable_releases",
] as const;

export type InstallStep = (typeof INSTALL_STEPS)[number];

export type StepStatus = "done" | "skipped" | "failed";

export interface PackageStepRecord {
  readonly step: InstallStep;
  readonly status: StepStatus;
  readonly at: string;
  readonly evidenceRef?: string;
  readonly error?: string;
}

export const PACKAGE_STATES = [
  "available",
  "installing",
  "install_failed",
  "installed",
  "enabled",
  "uninstalling",
  "uninstall_failed",
] as const;

export type PackageState = (typeof PACKAGE_STATES)[number];

export interface PackageAllowlistEntry {
  readonly approvedAt: string;
  readonly approvedBy: string;
  readonly digest: string;
}

export interface PackageBaseRegistrationRecord {
  readonly skillRef: SkillRef;
  readonly registrationId: string;
  readonly releaseStatus: string;
}

export interface PackageHistoryEntry {
  readonly action: string;
  readonly at: string;
  readonly by: string;
  readonly result: string;
}

/** One persisted package record. Package State Store owns this shape. */
export interface PackageRecord {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly state: PackageState;
  readonly steps: readonly PackageStepRecord[];
  readonly allowlist?: PackageAllowlistEntry;
  readonly knowledgeDomains: readonly string[];
  /**
   * `id@version` of every contract, observation and event schema this package
   * declares. Stored so a later install can check cross-package contract
   * uniqueness without re-planning an uninstalled package.
   */
  readonly contractRefs: readonly string[];
  readonly baseRegistrations: readonly PackageBaseRegistrationRecord[];
  readonly history: readonly PackageHistoryEntry[];
}

export interface PackageStateSnapshot {
  readonly revision: number;
  readonly packages: Readonly<Record<string, PackageRecord>>;
}

export interface PackageDependency {
  readonly packageId: string;
  readonly version:
    | { readonly type: "exact"; readonly value: string }
    | { readonly type: "one_of"; readonly values: readonly string[] };
}

export interface KnowledgeDomainDeclaration {
  readonly domainId: string;
  readonly title?: string;
  readonly description?: string;
  readonly authority: KnowledgeSourceAuthority;
}

export interface KnowledgeAssetDeclaration {
  readonly assetId: string;
  readonly domainId: string;
  readonly path: string;
  readonly mediaType: "text/markdown" | "text/plain";
  readonly title?: string;
  readonly canonicalId?: string;
  readonly sourceRevision?: string;
  readonly authority: KnowledgeSourceAuthority;
  readonly verification?: "verified" | "unverified" | "disputed";
  readonly applicability?: KnowledgeApplicability;
}

export interface ContractAssetDeclaration {
  readonly id: string;
  readonly version: string;
  readonly path: string;
}

export interface BaseSkillAssetDeclaration {
  readonly path: string;
  readonly skillId: string;
  readonly version: string;
  readonly bindingKey: string;
  readonly implementationId: string;
  readonly implementationVersion: string;
}

export interface DerivedSkillAssetDeclaration {
  readonly path: string;
  readonly skillId: string;
  readonly version: string;
}

export interface IntegrityFile {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface GamePackageManifest {
  readonly format: "ludens.game";
  readonly manifestSchemaVersion: 1;
  readonly packageId: string;
  readonly packageVersion: string;
  readonly game: {
    readonly gameId: string;
    readonly supportedVersions: GameVersionRequirement;
  };
  readonly skillNamespace: string;
  readonly adapter: {
    readonly adapterId: string;
    readonly runtimeVersion: string;
    readonly runtime: {
      readonly language: "typescript";
      readonly moduleId: string;
    };
  };
  readonly dependencies: readonly PackageDependency[];
  readonly assets: {
    readonly knowledgeDomains: readonly KnowledgeDomainDeclaration[];
    readonly knowledge: readonly KnowledgeAssetDeclaration[];
    readonly contracts: readonly ContractAssetDeclaration[];
    readonly skills: {
      readonly base: readonly BaseSkillAssetDeclaration[];
      readonly derived: readonly DerivedSkillAssetDeclaration[];
    };
    readonly observationContracts: readonly ContractAssetDeclaration[];
    readonly eventContracts: readonly ContractAssetDeclaration[];
  };
  readonly integrity: {
    readonly algorithm: "sha256";
    readonly files: readonly IntegrityFile[];
  };
  readonly provenance: {
    readonly publisher: string;
    readonly source: string;
    readonly builtAt: string;
  };
  readonly gameSpecific: Readonly<Record<string, unknown>>;
}

/** Verified knowledge asset ready for L5 ingestion. */
export interface KnowledgeAssetPlan {
  readonly asset: KnowledgeAssetDeclaration;
  readonly domain: KnowledgeDomainDescriptor;
  readonly canonicalId: string;
  readonly content: string;
}

export interface ContractAssetPlan extends ContractAssetDeclaration {
  readonly definition: ContractDefinition;
}

export interface SchemaAssetPlan extends ContractAssetDeclaration {
  readonly schema: Readonly<Record<string, unknown>>;
}

export interface BaseSkillPlan {
  readonly asset: BaseSkillAssetDeclaration;
  /**
   * Normalized declaration only. L6 owns `contentHash`, `SkillRef` and
   * `registrationId`; the loader never assigns them.
   */
  readonly definition: BaseSkillDefinitionInput;
}

/** A prevalidated install plan. Creating it writes no store. */
export interface InstallPlan {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly manifest: GamePackageManifest;
  readonly knowledgeDomains: readonly KnowledgeDomainDescriptor[];
  readonly knowledge: readonly KnowledgeAssetPlan[];
  readonly contracts: readonly ContractAssetPlan[];
  readonly baseSkills: readonly BaseSkillPlan[];
  readonly observationContracts: readonly SchemaAssetPlan[];
  readonly eventContracts: readonly SchemaAssetPlan[];
  readonly integrity: {
    readonly files: number;
    readonly verified: number;
  };
  /**
   * Allowlist reporting only. `runtimeTrusted` comes from the loader's
   * trusted-module predicate; `approved` requires a recorded operator
   * approval bound to the same package identity and module digest.
   */
  readonly allowlist: {
    readonly runtimeTrusted: boolean;
    readonly approved: boolean;
    readonly digest?: string;
  };
}

export type PlanOutcome =
  | { readonly ok: true; readonly plan: InstallPlan }
  | {
      readonly ok: false;
      readonly code: PackageErrorCode;
      readonly step: InstallStep;
      readonly reason: string;
    };

/** Trusted operator identity for lifecycle actions. */
export interface OperatorRef {
  readonly actorId: string;
  readonly source: string;
}

export type LifecycleResult =
  | { readonly ok: true; readonly record: PackageRecord }
  | {
      readonly ok: false;
      readonly code: PackageErrorCode;
      readonly step?: InstallStep;
      readonly record: PackageRecord | null;
    };

export interface CatalogEntry {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
  readonly state: PackageState;
  readonly allowlist: PackageAllowlistEntry | null;
  /** Catalog digest or manifest digest no longer matches the record. */
  readonly upgradeAvailable: boolean;
}

export interface PackageRegistrationDetail {
  readonly ref: SkillRef;
  readonly registrationId: string;
  readonly recordedReleaseStatus: string;
  readonly currentReleaseStatus: string;
}

export interface PackageDetail {
  readonly packageId: string;
  readonly record: PackageRecord | null;
  readonly catalog: CatalogEntry | null;
  readonly plan: PlanOutcome;
  readonly registrations: readonly PackageRegistrationDetail[];
  /**
   * Derived Skills that reference a base Skill from this package. This is a
   * read-only fact used by the uninstall confirmation; F2 never touches them.
   * `null` means the Registry read failed and the count is unknown — it is
   * never reported as zero when the fact could not be observed.
   */
  readonly affectedDerivedSkills: number | null;
}

/** Package identity used for the final activation recheck. */
export interface PackageActivationInput {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly runtimeVersion: string;
}

/** Final activation decision for one Session runtime. */
export interface PackageActivation {
  readonly packageId: string;
  readonly allowedNamespaces: readonly string[];
  readonly knowledgeDomains: readonly string[];
}

export type ActivationOutcome =
  | { readonly ok: true; readonly activation: PackageActivation }
  | { readonly ok: false; readonly code: PackageErrorCode; readonly reason: string };

export interface PackageLifecycle {
  listCatalog(): Promise<readonly CatalogEntry[]>;
  inspect(packageId: string): Promise<PackageDetail>;
  plan(packageId: string): Promise<PlanOutcome>;
  install(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  enable(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  disable(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  uninstall(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  upgrade(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  retry(packageId: string, actor: OperatorRef): Promise<LifecycleResult>;
  /**
   * Final TOCTOU check before a Session runtime is created. Not part of the
   * operator API; F2-T4 uses it to derive visible namespaces and knowledge
   * domains from the enabled package record.
   */
  resolveActivation(input: PackageActivationInput): Promise<ActivationOutcome>;
}
