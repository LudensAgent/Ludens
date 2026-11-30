/**
 * Cross-domain resource contracts shared by Memory and Knowledge.
 *
 * These types describe stable semantics only. They do not contain a universal
 * resource record, a backend schema, a Core context type, or a game SDK type.
 * Revision is an opaque domain string; it is never a timestamp or a package
 * version.
 */

/**
 * Contract version. It stays below 1.0 while the shared vocabulary is
 * additive and no Memory/Knowledge consumer exists yet; L5.1/L5.2 compile
 * consumers validate the seam before it is declared stable at 1.0.
 *
 * 0.2.0 adds controlled domain generics, trusted expected-domain parsers and
 * minimal operation declarations. The default known provider domains remain
 * memory/knowledge; identity `contractVersion` values are opaque strings, so
 * existing 0.1.0 fixtures stay valid.
 *
 * Compatibility policy: parsers reject unknown fields deliberately, so
 * adding a field is a coordinated minor-version change that updates all L5
 * producers/consumers in the same workspace change; removing or renaming a
 * field requires a major-version change and an ADR update. A parser never
 * silently drops an unknown field to fake backward compatibility.
 */
export const CONTRACT_VERSION = "0.2.0" as const;

export const RESOURCE_SCOPE_TYPES = [
  "global",
  "agent",
  "world",
  "session",
  "project",
  "adapter",
] as const;

export type ResourceScope =
  | { readonly type: "global" }
  | { readonly type: "agent"; readonly agentId: string }
  | { readonly type: "world"; readonly worldId: string }
  | { readonly type: "session"; readonly sessionId: string }
  | { readonly type: "project"; readonly projectId: string }
  | { readonly type: "adapter"; readonly adapterId: string };

const _scopeTypesComplete: Exclude<
  ResourceScope["type"],
  (typeof RESOURCE_SCOPE_TYPES)[number]
> extends never
  ? true
  : never = true;
void _scopeTypesComplete;

/**
 * Exact domain resource identity. `providerId` names the domain provider;
 * `resourceType` is a stable type, not display text; `resourceId` is stable
 * within one provider/type/scope. Scope itself is supplied by the trusted
 * call context and is deliberately not encoded in ResourceRef. `revision`
 * and `contentHash` are optional and are not interchangeable. `revision` is
 * an opaque domain string; it is not parsed as a timestamp, number, SemVer,
 * or package version.
 */
export interface ResourceRef {
  readonly providerId: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly revision?: string;
  readonly contentHash?: string;
}

export const RESOURCE_REF_KEYS = [
  "providerId",
  "resourceType",
  "resourceId",
  "revision",
  "contentHash",
] as const satisfies readonly (keyof ResourceRef)[];

type MissingContractKeys<T, K extends readonly (keyof T)[]> = Exclude<
  keyof T,
  K[number]
>;

const _resourceRefKeysComplete: MissingContractKeys<
  ResourceRef,
  typeof RESOURCE_REF_KEYS
> extends never
  ? true
  : never = true;
void _resourceRefKeysComplete;

export const PROVENANCE_KINDS = [
  "direct_observation",
  "adapter_report",
  "execution_result",
  "agent_experience",
  "external_source",
  "structured_extraction",
  "model_inference",
  "user_supplied",
  "system_generated",
] as const;

export type ProvenanceKind = (typeof PROVENANCE_KINDS)[number];

/** How a resource was obtained. It is not a trust or confidence level. */
export interface Provenance {
  readonly kind: ProvenanceKind;
  readonly recordedAt: number;
  readonly sourceId?: string;
  readonly sourceRef?: ResourceRef;
  readonly method?: string;
  readonly actorId?: string;
}

export const PROVENANCE_KEYS = [
  "kind",
  "recordedAt",
  "sourceId",
  "sourceRef",
  "method",
  "actorId",
] as const satisfies readonly (keyof Provenance)[];

const _provenanceKeysComplete: MissingContractKeys<
  Provenance,
  typeof PROVENANCE_KEYS
> extends never
  ? true
  : never = true;
void _provenanceKeysComplete;

export const EVIDENCE_RELATIONS = [
  "supports",
  "contradicts",
  "derived_from",
  "observed_at",
] as const;

export type EvidenceRelation = (typeof EVIDENCE_RELATIONS)[number];

/**
 * A lightweight reference back to evidence; not the evidence payload.
 * `excerpt` is a bounded snippet (at most 512 characters at the boundary).
 */
export interface EvidenceRef {
  readonly id: string;
  readonly source: ResourceRef;
  readonly relation: EvidenceRelation;
  readonly excerpt?: string;
}

export const EVIDENCE_REF_KEYS = [
  "id",
  "source",
  "relation",
  "excerpt",
] as const satisfies readonly (keyof EvidenceRef)[];

const _evidenceRefKeysComplete: MissingContractKeys<
  EvidenceRef,
  typeof EVIDENCE_REF_KEYS
> extends never
  ? true
  : never = true;
void _evidenceRefKeysComplete;

/**
 * A provider assertion about applicability. `current`/`recent` may omit
 * `verifiedAt` when the provider cannot supply an observation time; that is
 * still a provider claim, never a Core-invented timestamp. `unknown` is never
 * promoted to `current`.
 */
export type Freshness =
  | {
      readonly status: "current";
      readonly verifiedAt?: number;
      readonly validUntil?: number;
    }
  | {
      readonly status: "recent";
      readonly verifiedAt?: number;
      readonly validUntil?: number;
    }
  | { readonly status: "historical"; readonly recordedAt: number }
  | { readonly status: "stale"; readonly lastVerifiedAt?: number }
  | { readonly status: "unknown" };

export type Confidence =
  | { readonly kind: "unknown" }
  | { readonly kind: "qualitative"; readonly level: "low" | "medium" | "high" }
  | { readonly kind: "numeric"; readonly value: number };

/**
 * Provider issue. `code` is a provider-owned stable code space, not a closed
 * enum: P7 resource issues also use provider-defined codes. `message` is a
 * bounded description (at most 1,000 characters at the boundary); Core
 * adapters may bound it further when projecting.
 */
export interface ResourceIssue {
  readonly providerId: string;
  readonly code: string;
  readonly retryable: boolean;
  readonly message: string;
}

export const RESOURCE_ISSUE_KEYS = [
  "providerId",
  "code",
  "retryable",
  "message",
] as const satisfies readonly (keyof ResourceIssue)[];

const _resourceIssueKeysComplete: MissingContractKeys<
  ResourceIssue,
  typeof RESOURCE_ISSUE_KEYS
> extends never
  ? true
  : never = true;
void _resourceIssueKeysComplete;

/**
 * Domain diagnostics. They map losslessly to P3
 * `ContextRetrievalDiagnostics`; `nextCursor` is reported but cannot be
 * round-tripped through P3 requests.
 */
export interface ResourceDiagnostics {
  readonly completeness: "complete" | "partial";
  readonly failedProviderIds: readonly string[];
  readonly notQueriedProviderIds: readonly string[];
  readonly truncated: boolean;
  readonly issues: readonly ResourceIssue[];
  readonly nextCursor?: string;
}

export const RESOURCE_DIAGNOSTICS_KEYS = [
  "completeness",
  "failedProviderIds",
  "notQueriedProviderIds",
  "truncated",
  "issues",
  "nextCursor",
] as const satisfies readonly (keyof ResourceDiagnostics)[];

const _resourceDiagnosticsKeysComplete: MissingContractKeys<
  ResourceDiagnostics,
  typeof RESOURCE_DIAGNOSTICS_KEYS
> extends never
  ? true
  : never = true;
void _resourceDiagnosticsKeysComplete;
