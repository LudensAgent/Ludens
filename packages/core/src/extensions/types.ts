import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type {
  ContextEntry,
  ContextPortSearchRequest,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import type { ToolAvailability } from "@ludensagent/core/tools/types.ts";

export const RESOURCE_KINDS = [
  "memory",
  "knowledge",
  "cognitive",
  "worldState",
  "spatial",
  "capability",
] as const;

export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/**
 * Source label every provider result must declare for its kind. P7 validates
 * the mapping instead of inventing a source for untrusted data.
 */
export const RESOURCE_ENTRY_SOURCES = {
  memory: "memory",
  knowledge: "knowledge",
  cognitive: "cognitive",
  worldState: "world",
  spatial: "spatial",
  capability: "skill",
} as const satisfies Record<ResourceKind, ContextEntry["source"]>;

/**
 * Document references are only valid for real skill/knowledge sources.
 * Memory, cognitive, and world-state results use entry/evidence references.
 */
export const RESOURCE_DOCUMENT_SOURCES: Partial<
  Record<ResourceKind, DocumentReference["source"]>
> = {
  knowledge: "knowledge",
  capability: "skill",
};

export interface ResourceBinding {
  adapterId: string;

  /** Stable, opaque server/save/world instance key. */
  worldKey: string;

  /** Derived from the P6 ExecutionBinding; never a second identity system. */
  executionBindingKey: string;
}

/**
 * Trusted access scope bound by the composition layer. It is never built from
 * model tool arguments.
 */
export interface ResourceAccessContext {
  sessionId: SessionId;

  /** Stable Agent/user memory owner, authorized by the composition layer. */
  principalKey: string;

  binding?: ResourceBinding;
}

export interface ResourceProviderIdentity<K extends ResourceKind> {
  id: string;
  kind: K;
  scope: "general" | "adapter";
  adapterId?: string;
  version?: string;
}

export interface ResourceQueryLimits {
  maxProviders: number;
  maxConcurrent: number;
  maxItems: number;

  /** Combined response body across providers for one query page. */
  maxContentChars: number;

  /** Serialized response guard, including metadata after content limits. */
  maxResponseBytes: number;

  /** Provider read page body limit. */
  maxReadChars: number;

  timeoutMs: number;
}

export const DEFAULT_RESOURCE_QUERY_LIMITS: Readonly<ResourceQueryLimits> =
  Object.freeze({
    maxProviders: 4,
    maxConcurrent: 2,
    maxItems: 12,
    maxContentChars: 8_000,
    maxResponseBytes: 32_000,
    maxReadChars: 4_000,
    timeoutMs: 10_000,
  });

export interface ResourceCallContext {
  access: ResourceAccessContext;
  generation: number;
  requestId: string;
  signal: AbortSignal;
  limits: Readonly<ResourceQueryLimits>;
}

export interface ResourceIssue {
  providerId: string;
  code: string;
  retryable: boolean;

  /** Bounded, sanitized description; never raw credentials or payloads. */
  message: string;
}

export interface ResourceQueryResult {
  entries: ContextEntry[];
  references: DocumentReference[];

  /**
   * Complete means every provider selected for this declared scope returned a
   * valid result. It does not mean the provider searched the entire world.
   */
  completeness: "complete" | "partial";
  issues: ResourceIssue[];
  truncated: boolean;
  nextCursor?: string;
}

/**
 * Provider-local resource identity. The document id is stable inside one
 * provider; it is not a filesystem path or arbitrary URL.
 */
export interface ResourceRef {
  providerId: string;
  documentId: string;
  version?: string;
  section?: string;
  contentHash?: string;
}

export interface ResourceReadRequest {
  ref: ResourceRef;
  mode: "exact" | "latest";
  cursor?: string;
}

export interface ResourceReadResult {
  ref: ResourceRef;
  entry: ContextEntry;
  references: DocumentReference[];
  truncated: boolean;
  nextCursor?: string;
}

/**
 * Search request passed to a resource provider. It extends the P3 port request
 * with a provider-local continuation cursor; P3 itself never sets one.
 */
export interface ResourceSearchRequest extends ContextPortSearchRequest {
  cursor?: string;
}

export interface MemoryProvider extends ResourceProviderIdentity<"memory"> {
  search(
    request: ResourceSearchRequest,
    call: ResourceCallContext
  ): Promise<ResourceQueryResult>;

  read?(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;
}

export interface KnowledgeProvider
  extends ResourceProviderIdentity<"knowledge"> {
  search(
    request: ResourceSearchRequest,
    call: ResourceCallContext
  ): Promise<ResourceQueryResult>;

  read?(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;
}

export interface CognitiveProvider
  extends ResourceProviderIdentity<"cognitive"> {
  query(
    request: ResourceSearchRequest,
    call: ResourceCallContext
  ): Promise<ResourceQueryResult>;

  read?(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;
}

/**
 * Resolves the start of the Session's most recent ended offline interval.
 * Absent or `undefined` means no offline gap is known for the Session.
 */
export type OfflineSinceResolver = () =>
  | number
  | undefined
  | Promise<number | undefined>;

/** Trusted snapshot lookup for one declared property and its optional subject. */
export interface WorldStateSnapshotFieldQuery {
  readonly property: string;
  readonly subject?: { readonly kind: "entity" | "object"; readonly id: string };
}

export interface WorldModelProvider
  extends ResourceProviderIdentity<"worldState"> {
  getCurrentState(
    request: ResourceSearchRequest,
    call: ResourceCallContext,
    snapshotFields?: readonly WorldStateSnapshotFieldQuery[],
  ): Promise<ResourceQueryResult>;
}

export interface SpatialProvider
  extends ResourceProviderIdentity<"spatial"> {
  query(
    request: ResourceSearchRequest,
    call: ResourceCallContext
  ): Promise<ResourceQueryResult>;

  read?(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;
}

export interface CapabilityProvider
  extends ResourceProviderIdentity<"capability"> {
  search(
    request: ResourceSearchRequest,
    call: ResourceCallContext
  ): Promise<ResourceQueryResult>;

  read?(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;

  list?(
    request: { limit: number; cursor?: string; query?: string },
    call: ResourceCallContext
  ): Promise<CapabilityPage>;
}

export type ResourceProvider =
  | MemoryProvider
  | KnowledgeProvider
  | CognitiveProvider
  | WorldModelProvider
  | SpatialProvider
  | CapabilityProvider;

export interface ResourceQueryInput {
  source: ResourceKind;
  query: string;

  /** May only narrow the authorized provider set. */
  providerIds?: string[];
  limit?: number;
  cursor?: string;
}

export interface CapabilityListInput {
  query?: string;
  tags?: string[];
  limit?: number;
  cursor?: string;
}

export interface CapabilityDescriptor {
  id: string;

  /**
   * Exact Skill identity when the descriptor projects a registered Skill.
   * `skill__execute` requires this four-field ref; exposing it here avoids
   * reconstructing it from an opaque document id. Absent for non-Skill
   * capabilities.
   */
  skillRef?: SkillRef;

  /** Actual registration owner, derived from the current registry/provider. */
  ownerId: string;

  /** Present when the descriptor came from a CapabilityProvider. */
  providerId?: string;

  name: string;

  /** Bounded guidance about when to use it. */
  description: string;

  /**
   * Compact one-line structural signature of a Skill's input contract. It
   * states field names, types and optionality only; semantic constraints are
   * read through the exact `inputContract` section. Absent when the trusted
   * contract is unavailable.
   */
  signature?: string;

  kind: "skill" | "tool" | "api";
  availability: ToolAvailability;
  version?: string;
  tags?: string[];

  documentRef?: ResourceRef;

  usage:
    | { type: "guide"; relatedTools?: string[] }
    | { type: "tool"; executionToolName: string };

  /** Why the descriptor is unavailable in this view. */
  unavailableReason?: string;

  /**
   * Fact-only explanation of why availability is not proven, for example a
   * matching game version without trusted execution-binding evidence in this
   * session. It never upgrades availability or grants execution.
   */
  availabilityReason?: string;
}

export interface CapabilityPage {
  items: CapabilityDescriptor[];
  nextCursor?: string;
  truncated: boolean;

  /** Present on aggregated pages; provider pages may omit it. */
  completeness?: "complete" | "partial";
  issues?: ResourceIssue[];
}

/**
 * Runtime-only metadata attached by P7 resource tools alongside their
 * LLM-facing projected `content`. Never serialized into `ModelRequest`;
 * consumed by runtime attribution seams such as subagent evidence ledgers.
 */
export interface ResourceToolResultMetadata {
  readonly resolvedRef?: ResourceRef;
  readonly references?: readonly DocumentReference[];
}

