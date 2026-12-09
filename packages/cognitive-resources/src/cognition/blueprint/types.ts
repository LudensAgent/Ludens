/**
 * Versioned blueprint assets.
 *
 * A blueprint is a target-state design asset. It is not a map, a world fact,
 * a memory record, a skill or an execution queue. It may reference spatial
 * projections/evidence and knowledge, and it may carry target bounds, but it
 * never copies a voxel/tile map or claims the target already exists.
 *
 * Representations are cross-game: 2D, layered, 3D voxel, continuous 3D,
 * native schema or topology. A game-specific block placement list belongs to
 * a concrete representation extension, never to the generic contract.
 */

import type {
  EvidenceRef,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { SpatialBounds } from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type { ValidationCondition } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type { ProjectConstraint } from "@ludensagent/cognitive-resources/cognition/projects/types";

export const BLUEPRINT_REPRESENTATION_KINDS = [
  "planar-2d",
  "layered",
  "voxel-3d",
  "continuous-3d",
  "native-geometry",
  "topological",
  "extension",
] as const;

export type BlueprintRepresentationKind =
  (typeof BLUEPRINT_REPRESENTATION_KINDS)[number];

export const BLUEPRINT_LEVEL_KEYS = [
  "id",
  "index",
  "height",
  "label",
] as const;

export interface BlueprintLevel {
  readonly id: string;
  /** Non-negative, unique within one representation. Not a distance. */
  readonly index: number;
  readonly height?: number;
  readonly label?: string;
}

interface RepresentationBase {
  readonly note?: string;
}

export type BlueprintRepresentation =
  | (RepresentationBase & {
      readonly kind: "planar-2d";
      readonly frameRef?: ResourceRef;
    })
  | (RepresentationBase & {
      readonly kind: "layered";
      readonly frameRef?: ResourceRef;
      readonly levels: readonly BlueprintLevel[];
    })
  | (RepresentationBase & {
      readonly kind: "voxel-3d";
      readonly frameRef: ResourceRef;
    })
  | (RepresentationBase & {
      readonly kind: "continuous-3d";
      readonly frameRef: ResourceRef;
      readonly units: string;
    })
  | (RepresentationBase & {
      readonly kind: "native-geometry";
      readonly schemaId: string;
      readonly schemaRevision: string;
      readonly frameRef?: ResourceRef;
      /** Optional content payload reference; never inlined map data. */
      readonly contentRef?: ResourceRef;
    })
  | (RepresentationBase & {
      readonly kind: "topological";
      readonly nodes: readonly string[];
    })
  | (RepresentationBase & {
      /**
       * Declared representation extension. The core stores and references it
       * but does not interpret its schema; a registry/validator must do so.
       */
      readonly kind: "extension";
      /** Stable extension identity, independent of schema revision. */
      readonly extensionId: string;
      readonly schemaId: string;
      readonly schemaRevision: string;
      readonly frameRef?: ResourceRef;
      /** Optional exact content payload ref; never inlined layout data. */
      readonly contentRef?: ResourceRef;
    });

export const BLUEPRINT_DETAIL_LEVELS = [
  "conceptual",
  "layout",
  "detailed",
  "implementation-specific",
] as const;

export type BlueprintDetailLevel =
  (typeof BLUEPRINT_DETAIL_LEVELS)[number];

export const BLUEPRINT_DOMAIN_EXTENSION_KEYS = [
  "domainId",
  "schemaRevision",
] as const;

/** Opaque domain-extension identity declared by a blueprint revision. */
export interface BlueprintDomainExtensionRef {
  readonly domainId: string;
  readonly schemaRevision: string;
}

export const BLUEPRINT_ATTRIBUTE_KEYS = ["key", "value"] as const;

/** A semantic target attribute; interpretation belongs to the representation. */
export interface BlueprintAttribute {
  readonly key: string;
  readonly value: string;
}

export const BLUEPRINT_COMPONENT_KEYS = [
  "id",
  "kind",
  "label",
  "role",
  "levelRef",
  "bounds",
  "attributes",
  "requirementIds",
  "evidence",
] as const;

export interface BlueprintComponent {
  readonly id: string;
  /** Open semantic component kind; not a game item/block name. */
  readonly kind: string;
  readonly label: string;
  readonly role?: string;
  /** Layered representation level id; required to be absent otherwise. */
  readonly levelRef?: string;
  /** Target bounds in a spatial frame; never observed geometry. */
  readonly bounds?: SpatialBounds;
  readonly attributes?: readonly BlueprintAttribute[];
  readonly requirementIds?: readonly string[];
  readonly evidence?: readonly EvidenceRef[];
}

export const BLUEPRINT_RELATION_KEYS = [
  "id",
  "kind",
  "fromComponentId",
  "toComponentId",
  "description",
  "spatialRelationRef",
  "evidence",
] as const;

/** A target-state relation between components; not an observed fact. */
export interface BlueprintRelation {
  readonly id: string;
  readonly kind: string;
  readonly fromComponentId: string;
  readonly toComponentId: string;
  readonly description?: string;
  /** Optional reference to an L5.4 spatial relation used as design basis. */
  readonly spatialRelationRef?: ResourceRef;
  readonly evidence?: readonly EvidenceRef[];
}

export const BLUEPRINT_INTENT_KEYS = [
  "statement",
  "requirementIds",
  "designRef",
  "designAlternativeId",
] as const;

export interface BlueprintIntent {
  readonly statement: string;
  readonly requirementIds?: readonly string[];
  /** Exact design study snapshot used by this blueprint revision. */
  readonly designRef?: ResourceRef;
  /** Alternative id inside the referenced design study. */
  readonly designAlternativeId?: string;
}

export const BLUEPRINT_PROVENANCE_KEYS = [
  "recordedAt",
  "designRef",
  "designAlternativeId",
  "requirementIds",
  "spatialRefs",
  "knowledgeRefs",
  "evidence",
] as const;

/** Design basis. References are kept instead of copied content. */
export interface BlueprintProvenance {
  readonly recordedAt: number;
  readonly designRef?: ResourceRef;
  readonly designAlternativeId?: string;
  readonly requirementIds: readonly string[];
  readonly spatialRefs: readonly ResourceRef[];
  readonly knowledgeRefs: readonly ResourceRef[];
  readonly evidence: readonly EvidenceRef[];
}

export const BLUEPRINT_REVISION_KEYS = [
  "id",
  "revision",
  "intent",
  "components",
  "relations",
  "constraints",
  "validation",
  "representation",
  "domainExtension",
  "detailLevel",
  "provenance",
  "createdAt",
  "supersedes",
] as const;

export type BlueprintConstraint = ProjectConstraint;
export type BlueprintValidation = ValidationCondition;

export interface BlueprintRevision {
  readonly id: string;
  /** Opaque revision label; never parsed as a number or timestamp. */
  readonly revision: string;
  readonly intent: BlueprintIntent;
  readonly components: readonly BlueprintComponent[];
  readonly relations: readonly BlueprintRelation[];
  readonly constraints: readonly BlueprintConstraint[];
  readonly validation: readonly BlueprintValidation[];
  readonly representation: BlueprintRepresentation;
  /** Optional declared domain semantics; not interpreted by the core. */
  readonly domainExtension?: BlueprintDomainExtensionRef;
  /** Coarse-to-fine design state; not a construction precision claim. */
  readonly detailLevel?: BlueprintDetailLevel;
  readonly provenance: BlueprintProvenance;
  readonly createdAt: number;
  /** Previous revision id; absent on the first revision. */
  readonly supersedes?: string;
}

export const BLUEPRINT_KEYS = [
  "id",
  "projectId",
  "revisions",
  "currentRevisionId",
] as const;

/** A blueprint asset with an append-only linear revision chain. */
export interface Blueprint {
  readonly id: string;
  readonly projectId: string;
  readonly revisions: readonly BlueprintRevision[];
  readonly currentRevisionId: string;
}

export const BLUEPRINT_REVISION_INPUT_KEYS = [
  "id",
  "revision",
  "intent",
  "components",
  "relations",
  "constraints",
  "validation",
  "representation",
  "domainExtension",
  "detailLevel",
  "provenance",
  "createdAt",
] as const;

export interface BlueprintRevisionInput {
  readonly id: string;
  readonly revision: string;
  readonly intent: BlueprintIntent;
  readonly components: readonly BlueprintComponent[];
  readonly relations?: readonly BlueprintRelation[];
  readonly constraints?: readonly ProjectConstraint[];
  readonly validation?: readonly ValidationCondition[];
  readonly representation: BlueprintRepresentation;
  readonly domainExtension?: BlueprintDomainExtensionRef;
  readonly detailLevel?: BlueprintDetailLevel;
  readonly provenance: BlueprintProvenance;
  readonly createdAt: number;
}

export const CREATE_BLUEPRINT_INPUT_KEYS = [
  "id",
  "projectId",
  "revision",
] as const;

export interface CreateBlueprintInput {
  readonly id: string;
  readonly projectId: string;
  readonly revision: BlueprintRevisionInput;
}

export const REVISE_BLUEPRINT_OPTIONS_KEYS = [
  "expectedCurrentRevisionId",
] as const;

export interface ReviseBlueprintOptions {
  /** Must equal the blueprint's current revision id. */
  readonly expectedCurrentRevisionId: string;
}
