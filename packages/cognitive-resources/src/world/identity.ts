/**
 * World identity and stable subject references for the L5.3 World Model.
 *
 * The World Model is a bounded cognitive projection over explicitly accepted
 * observations. These types do not mirror an Adapter's authoritative world
 * database, voxel space, inventory or entity table.
 *
 * `generation` distinguishes a reset/rolled-back/recreated world. Public input
 * may omit it; the boundary parser normalizes it to `"default"` so stored
 * facts always carry a concrete generation and never inherit another
 * generation's state implicitly.
 */

import type { ResourceRef, ResourceScope } from "@ludensagent/cognitive-resources/contracts";

export const WORLD_DEFAULT_GENERATION = "default" as const;

/** Provider domain bound explicitly by trusted composition. */
export const WORLD_PROVIDER_DOMAIN = "world" as const;

export interface WorldIdentity {
  readonly worldId: string;

  /** Reset/rollback/recreated-world discriminator; defaults to `"default"`. */
  readonly generation?: string;

  readonly gameId?: string;
  readonly edition?: string;

  /** Provider/Adapter identity that supplied the observation. */
  readonly adapterId: string;

  readonly environmentRevision?: string;
}

export interface NormalizedWorldIdentity extends WorldIdentity {
  readonly generation: string;
}

export const NATIVE_ENTITY_ID_STABILITIES = [
  "stable",
  "session",
  "ephemeral",
  "unknown",
] as const;

export type NativeEntityIdStability =
  (typeof NATIVE_ENTITY_ID_STABILITIES)[number];

/**
 * Adapter/game-native entity identity. A native id is not assumed stable:
 * `idStability` records the Adapter's guarantee, and `generation` scopes the
 * id so a reused numeric id cannot silently refer to a new entity after a
 * world reset. This module never invents a canonical id from a display name
 * or coordinate.
 */
export interface NativeEntityRef {
  readonly adapterId: string;
  readonly nativeEntityId: string;
  readonly generation?: string;
  readonly idStability: NativeEntityIdStability;

  /** Optional native revision/epoch supplied by the Adapter. */
  readonly nativeRevision?: string;
}

interface WorldSubjectBase {
  readonly worldId: string;
  readonly generation?: string;

  /** Adapter-native identity retained as an exact resource reference. */
  readonly nativeRef?: ResourceRef;

  /** Lightweight location/spatial reference; this module does no spatial work. */
  readonly locationRef?: ResourceRef;
}

export interface WorldEntityRef extends WorldSubjectBase {
  readonly kind: "entity";
  readonly entityId: string;

  /**
   * Adapter-native identity mapping. The canonical `entityId` remains the
   * World Model reference; a reused native id is distinguished by
   * `generation`/`nativeRevision` and never auto-merged.
   */
  readonly nativeIdentity?: NativeEntityRef;
}

export interface WorldObjectRef extends WorldSubjectBase {
  readonly kind: "object";
  readonly objectId: string;
}

export type WorldSubjectRef = WorldEntityRef | WorldObjectRef;

/**
 * World-scoped, agent-private or session-local are the only scopes accepted by
 * the first World Model provider. Scope is always supplied by trusted call
 * context; it is never derived from a model/tool payload.
 */
export type WorldFactScope =
  | { readonly type: "world"; readonly worldId: string }
  | { readonly type: "agent"; readonly agentId: string }
  | { readonly type: "session"; readonly sessionId: string };

export function normalizeGeneration(generation: string | undefined): string {
  return generation ?? WORLD_DEFAULT_GENERATION;
}

export function normalizeWorldIdentity(
  identity: WorldIdentity,
): NormalizedWorldIdentity {
  return {
    ...identity,
    generation: normalizeGeneration(identity.generation),
  };
}

export function normalizeSubjectRef(
  subject: WorldSubjectRef,
  worldGeneration: string,
): WorldSubjectRef {
  return {
    ...subject,
    generation: subject.generation ?? worldGeneration,
  };
}

export function worldSubjectId(subject: WorldSubjectRef): string {
  return subject.kind === "entity" ? subject.entityId : subject.objectId;
}

export function worldSubjectKey(subject: WorldSubjectRef): string {
  return `${subject.kind}:${worldSubjectId(subject)}`;
}

export function normalizeWorldFactScope(
  scope: ResourceScope,
): WorldFactScope {
  if (scope.type === "world") {
    return { type: "world", worldId: scope.worldId };
  }
  if (scope.type === "agent") {
    return { type: "agent", agentId: scope.agentId };
  }
  if (scope.type === "session") {
    return { type: "session", sessionId: scope.sessionId };
  }
  throw new Error("World Model accepts only world, agent or session scope");
}

export function worldFactScopeId(scope: WorldFactScope): string {
  return scope.type === "world"
    ? scope.worldId
    : scope.type === "agent"
      ? scope.agentId
      : scope.sessionId;
}

export function worldFactScopeKey(scope: WorldFactScope): string {
  return `${scope.type}:${worldFactScopeId(scope)}`;
}

export interface WorldEntityMappingInput {
  readonly world: WorldIdentity;
  readonly entityId: string;
  readonly native: NativeEntityRef;
  readonly nativeRef?: ResourceRef;
  readonly locationRef?: ResourceRef;
}

/**
 * Creates the canonical entity reference for an Adapter-native identity.
 * A mismatched adapter or generation is rejected rather than silently
 * merging two worlds or two spawn epochs.
 */
export function mapWorldEntityRef(
  input: WorldEntityMappingInput,
): WorldEntityRef {
  const world = normalizeWorldIdentity(input.world);
  if (input.entityId.length === 0) {
    throw new Error("World entity id must be non-empty");
  }
  if (input.native.adapterId !== world.adapterId) {
    throw new Error("Native entity adapter must match the world adapter");
  }
  const generation = input.native.generation ?? world.generation;
  if (generation !== world.generation) {
    throw new Error("Native entity generation must match the world generation");
  }
  return {
    kind: "entity",
    worldId: world.worldId,
    entityId: input.entityId,
    generation: world.generation,
    nativeIdentity: { ...input.native, generation },
    ...(input.nativeRef === undefined ? {} : { nativeRef: input.nativeRef }),
    ...(input.locationRef === undefined
      ? {}
      : { locationRef: input.locationRef }),
  };
}
