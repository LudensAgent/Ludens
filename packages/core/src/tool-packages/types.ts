/**
 * System tool package contracts.
 *
 * A ToolPackage describes how to use already-registered tools. It is not a
 * game Skill, a Tool implementation, or a permission grant. Loading a package
 * changes the model-visible tool projection for later Model Calls only.
 */

export interface ToolPackageDocumentSection {
  readonly id: string;
  readonly title: string;
  readonly content: string;
}

export interface ToolPackageDocumentInput {
  readonly id: string;
  readonly title: string;
  readonly sections: readonly ToolPackageDocumentSection[];
}

export interface ToolPackageDocumentDescriptor {
  readonly id: string;
  readonly title: string;
}

export interface ToolPackageManifestInput {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly tags?: readonly string[];

  /** Names of already-registered tools. Never handlers or file paths. */
  readonly toolNames: readonly string[];

  /** Minimal bounded guidance required to call the package's tools. */
  readonly quickGuide: string;

  /**
   * Explicitly marks a documentation-only package. Required when toolNames is
   * empty so a package cannot silently claim a capability it does not expose.
   */
  readonly guideOnly?: boolean;

  readonly documents: readonly ToolPackageDocumentDescriptor[];
}

/** Trusted composition input accepted by `defineToolPackage`/catalog. */
export interface ToolPackageInput {
  readonly manifest: ToolPackageManifestInput;
  readonly documents: readonly ToolPackageDocumentInput[];
}

export interface ToolPackageDocument extends ToolPackageDocumentInput {
  readonly contentHash: string;
}

export interface ToolPackageManifest extends ToolPackageManifestInput {
  readonly tags: readonly string[];
  readonly toolNames: readonly string[];
  readonly documents: readonly ToolPackageDocumentDescriptor[];
}

/** A validated, immutable package supplied by trusted composition. */
export interface ToolPackage {
  readonly manifest: ToolPackageManifest;
  readonly documents: readonly ToolPackageDocument[];
  readonly contentHash: string;
}

export type ToolPackageAvailability =
  | "available"
  | "limited"
  | "unavailable"
  | "unknown";

/** Stable management entry points. They never grow with the catalog size. */
export const TOOL_PACKAGE_TOOL_NAMES = {
  discover: "system_tools__discover",
  read: "system_tools__read",
  load: "system_tools__load",
  unload: "system_tools__unload",
} as const;

/** Inputs P3 uses for its fixed prompt and tool token check. */
export interface ToolDisclosureFixedBudget {
  readonly maxInputTokens: number;
  readonly systemPrompt: string;
  readonly baseRuntimeInstructions: string;
}

/** Effective constraints derived from the current Run's ContextProfile. */
export interface ToolDisclosureRunLimits {
  /** `profile.maxToolDefinitions`, when configured. */
  readonly maxVisibleTools?: number;

  /**
   * Exact P3 fixed-budget inputs. Admission estimates the base runtime
   * instructions and the guidance as separate messages, matching the Context
   * Engine's cache-ordered layout, then adds the tool schema tokens.
   */
  readonly fixedTokens?: ToolDisclosureFixedBudget;
}

/** Disclosure projection bounds. Values are guards, not measured budgets. */
export interface ToolDisclosureLimits {
  readonly maxVisibleTools: number;
  readonly maxActivePackages: number;

  /** Estimated Token ceiling for visible tool schemas. */
  readonly maxSchemaTokens: number;

  /** Estimated Token ceiling for the aggregate guidance fragment. */
  readonly maxGuidanceTokens: number;

  /**
   * Character transport ceiling for aggregate guidance. This is an aggregate
   * bound, distinct from the per-package `quickGuide` character limit.
   */
  readonly maxQuickGuideChars: number;
}

/** Minimal read-only tool view used for package availability. */
export interface ToolPackageRegistryView {
  get(name: string): { readonly availability: string } | undefined;
}

/** Transport and discovery bounds. These are guards, not measured budgets. */
export interface ToolPackageCatalogLimits {
  /** Default discover page size. */
  readonly pageSize: number;

  /** Hard maximum for one discover page. */
  readonly maxPageSize: number;

  /** Default and hard maximum characters returned by one read page. */
  readonly maxReadChars: number;

  /** Maximum discover query length in characters. */
  readonly maxQueryChars: number;

  /** Transport budget for one serialized discover result. */
  readonly maxDiscoveryResponseChars: number;
}

export interface ToolPackageCatalogOptions {
  readonly limits?: Partial<ToolPackageCatalogLimits>;

  /**
   * Registration-time tool view. When supplied, discover/read default to it so
   * packages naming unregistered tools report `unavailable` without an
   * explicit per-call view.
   */
  readonly registry?: ToolPackageRegistryView;
}

export interface ToolPackageDiscoveryRequest {
  /** Optional free-text query. Empty or absent matches every package. */
  readonly query?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

/** Why a package appeared in a discover result. */
export type ToolPackageMatch =
  | "all"
  | "id"
  | "id_prefix"
  | "title"
  | "description"
  | "tags"
  | "fields";

export interface ToolPackageDiscoveryItem {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly guideOnly: boolean;

  /** Number of contributed tools; the full names live in read(packageId). */
  readonly toolCount: number;
  readonly availability: ToolPackageAvailability;
  readonly active: boolean;
  readonly contentHash: string;

  /** Deterministic match reason; `all` for an empty query. */
  readonly matchedBy: ToolPackageMatch;
}

export interface ToolPackageDiscoveryResult {
  /** Normalized query echoed back for diagnostics. */
  readonly query: string;
  readonly items: readonly ToolPackageDiscoveryItem[];

  /** Total matches before pagination. */
  readonly total: number;
  readonly nextCursor?: string;

  /** Bounded continuation hint when nothing matched. */
  readonly hint?: string;

  /** True when the response budget, not the page limit, ended this page. */
  readonly truncatedByBudget?: true;
}

export interface ToolPackageReadRequest {
  readonly packageId: string;

  /** Optional exact version constraint; never silently resolves to latest. */
  readonly version?: string;
  readonly documentId?: string;
  readonly section?: string;
  readonly cursor?: string;
  readonly maxChars?: number;
}

/** Package index returned when a read does not select a document. */
export interface ToolPackageIndexResult {
  readonly kind: "index";
  readonly packageId: string;
  readonly version: string;

  /** Package content hash (the whole package, not one document). */
  readonly contentHash: string;
  readonly active: boolean;
  readonly quickGuide: string;
  readonly toolNames: readonly string[];

  /** True when the read transport budget ended the tool-name list. */
  readonly toolNamesTruncated?: true;

  readonly documents: readonly ToolPackageDocumentDescriptor[];
}

/** Bounded documentation page. */
export interface ToolPackagePageResult {
  readonly kind: "page";
  readonly packageId: string;
  readonly version: string;

  /** Selected document content hash. */
  readonly contentHash: string;
  readonly active: boolean;
  readonly documentId: string;
  readonly section?: string;
  readonly offset: number;
  readonly totalChars: number;
  readonly content: string;
  readonly truncated: boolean;
  readonly nextCursor?: string;
}

export type ToolPackageReadResult =
  | ToolPackageIndexResult
  | ToolPackagePageResult;

/** Read-only registration/activation view supplied by the caller. */
export interface ToolPackageCatalogView {
  readonly registry?: ToolPackageRegistryView;
  readonly activePackageIds?: readonly string[];
}

export interface ToolPackageCatalog {
  get(packageId: string): ToolPackage | undefined;
  list(): readonly ToolPackage[];
  discover(
    request: ToolPackageDiscoveryRequest,
    view?: ToolPackageCatalogView
  ): ToolPackageDiscoveryResult;
  read(
    request: ToolPackageReadRequest,
    view?: ToolPackageCatalogView
  ): ToolPackageReadResult;
}

export const TOOL_PACKAGE_LIMITS = {
  maxIdChars: 64,
  maxVersionChars: 64,
  maxTitleChars: 120,
  maxDescriptionChars: 600,
  maxDescriptionTokens: 200,
  maxTags: 16,
  maxTagChars: 40,
  maxToolNames: 64,
  maxQuickGuideChars: 4_000,
  maxQuickGuideTokens: 1_200,
  maxDocuments: 32,
  maxSectionsPerDocument: 64,
  maxSectionTitleChars: 120,
  maxPackageContentChars: 200_000,
} as const;
