/**
 * Knowledge-backed spatial interpretation contracts.
 *
 * Archetypes live in L5.2 Knowledge. L5.4 receives a bounded set of prototypes
 * and evaluates them against an existing projection. A prototype may generate
 * hypotheses and information needs; it must never add unobserved rooms,
 * objects, resources or coordinates.
 *
 * Visual evidence is an optional provider seam. Without a real provider it is
 * explicitly deferred and the deterministic geometry/topology path still works.
 */

import type {
  EvidenceRef,
  ResourceDiagnostics,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialProjectionRef,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

export const SPATIAL_ARCHETYPE_FEATURE_KINDS = [
  "region-count",
  "surface-count",
  "object-count",
  "object-kind",
  "transition",
  "unknown",
  "boundary",
  "slope-above",
  "organization-group-count",
] as const;

export type SpatialArchetypeFeatureKind =
  (typeof SPATIAL_ARCHETYPE_FEATURE_KINDS)[number];

export const SPATIAL_ARCHETYPE_FEATURE_ROLES = [
  "required",
  "optional",
  "contradicting",
] as const;

export type SpatialArchetypeFeatureRole =
  (typeof SPATIAL_ARCHETYPE_FEATURE_ROLES)[number];

/**
 * One testable structural feature. `region-count`/`surface-count`/
 * `object-count`/`organization-group-count` are minimum counts, not exact
 * classifications. `object-kind` matches a backend-declared native kind.
 */
export interface SpatialArchetypeFeature {
  readonly id: string;
  readonly kind: SpatialArchetypeFeatureKind;
  readonly label: string;
  readonly role: SpatialArchetypeFeatureRole;
  readonly value?: number;
  readonly nativeKind?: string;
}

export interface SpatialArchetypeApplicability {
  readonly gameId?: string;
  readonly gameVersions?: readonly string[];
  readonly representations?: readonly string[];
}

export interface SpatialArchetype {
  readonly id: string;
  readonly namespace: string;
  readonly label: string;
  readonly revision: string;
  readonly applicability?: SpatialArchetypeApplicability;
  readonly features: readonly SpatialArchetypeFeature[];
  readonly verificationQueries?: readonly string[];
  readonly source?: ResourceRef;
}

export interface SpatialArchetypeFindQuery {
  readonly scope: SpatialScope;
  readonly knowledgeScope: ResourceScope;
  readonly target: unknown;
}

export interface SpatialArchetypeFindResult {
  readonly archetypes: readonly SpatialArchetype[];
  readonly diagnostics: ResourceDiagnostics;
}

export interface SpatialArchetypeContext {
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly signal?: AbortSignal;
}

/** L5.2 Knowledge adapter seam. Retrieval never creates tasks or actions. */
export interface SpatialArchetypeSource {
  findArchetypes(
    query: SpatialArchetypeFindQuery,
    context: SpatialArchetypeContext,
  ): Promise<SpatialArchetypeFindResult>;
}

export interface SpatialVisualEvidenceRequest {
  readonly projectionRef: SpatialProjectionRef;
  readonly maxCandidates: number;
}

export interface SpatialVisualCandidate {
  readonly id: string;
  readonly label: string;
  readonly evidence: EvidenceRef;
}

export interface SpatialVisualEvidenceResult {
  readonly candidates: readonly SpatialVisualCandidate[];
  readonly diagnostics: ResourceDiagnostics;
}

/**
 * Optional visual evidence. A candidate without a reliable frame binding is a
 * semantic hint only; it is never converted into world coordinates or a
 * connectivity proof. No implementation ships in this phase.
 */
export interface SpatialVisualEvidencePort {
  findCandidates(
    request: SpatialVisualEvidenceRequest,
    context: SpatialArchetypeContext,
  ): Promise<SpatialVisualEvidenceResult>;
}
