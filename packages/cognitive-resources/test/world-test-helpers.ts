/**
 * Shared fixtures for World Model tests. This module creates typed domain
 * inputs only; it is not a production consumer and stores nothing.
 */

import {
  createWorldModelProvider,
  type WorldAssertionObservation,
  type WorldModelCallContext,
  type WorldModelProvider,
  type WorldObservationBatch,
  type WorldRetractionObservation,
  type WorldEntityRef,
} from "@ludensagent/cognitive-resources/world";
import { createInMemoryWorldStore } from "@ludensagent/cognitive-resources/world/in-memory";
import type {
  WorldFactAddress,
  WorldPartition,
  WorldProjectionRecord,
  WorldStore,
  WorldStoredObservation,
} from "@ludensagent/cognitive-resources/world/ports";

export const WORLD = {
  worldId: "world-1",
  generation: "gen-1",
  adapterId: "adapter:fixture",
} as const;

export const WORLD_CONTEXT: WorldModelCallContext = {
  scope: { type: "world", worldId: "world-1" },
  actorId: "agent-1",
};

export const SUBJECT: WorldEntityRef = {
  kind: "entity",
  worldId: "world-1",
  generation: "gen-1",
  entityId: "player-1",
};

export const PROPERTY = { namespace: "fixture", name: "health" } as const;

export const PARTITION: WorldPartition = {
  scope: { type: "world", worldId: "world-1" },
  worldId: "world-1",
  generation: "gen-1",
};

export const ADDRESS: WorldFactAddress = {
  ...PARTITION,
  subject: SUBJECT,
  property: PROPERTY,
};

export function assertion(
  overrides: Partial<WorldAssertionObservation> = {},
): WorldAssertionObservation {
  return {
    kind: "assertion",
    observationId: "obs-1",
    world: WORLD,
    subject: SUBJECT,
    property: PROPERTY,
    origin: "observed",
    observedAt: 1_000,
    assertedAt: 1_000,
    recordedAt: 1_001,
    source: {
      kind: "direct_observation",
      recordedAt: 1_001,
      sourceId: "adapter:fixture",
    },
    evidenceRefs: [],
    value: { type: "number", value: 20, unit: "hp" },
    ...overrides,
  };
}

export function retraction(
  overrides: Partial<WorldRetractionObservation> = {},
): WorldRetractionObservation {
  return {
    kind: "retraction",
    observationId: "obs-retract-1",
    targetObservationId: "obs-1",
    world: WORLD,
    subject: SUBJECT,
    property: PROPERTY,
    origin: "observed",
    observedAt: 1_002,
    recordedAt: 1_003,
    source: {
      kind: "direct_observation",
      recordedAt: 1_003,
      sourceId: "adapter:fixture",
    },
    evidenceRefs: [],
    ...overrides,
  };
}

export function batch(
  observations: readonly (
    | WorldAssertionObservation
    | WorldRetractionObservation
  )[],
  extra: { readonly cursor?: string } = {},
): WorldObservationBatch {
  return {
    world: WORLD,
    observations,
    ...(extra.cursor === undefined
      ? {}
      : { cursor: extra.cursor }),
  };
}

export function setup(): {
  readonly store: WorldStore;
  readonly provider: WorldModelProvider;
} {
  const store = createInMemoryWorldStore({
    providerId: "world:memory",
  });
  return {
    store,
    provider: createWorldModelProvider({ store }),
  };
}

export async function projection(
  store: WorldStore,
  address: WorldFactAddress = ADDRESS,
): Promise<WorldProjectionRecord | null> {
  return store.transaction((tx) => tx.getProjection(address));
}

export async function activeCount(
  store: WorldStore,
  address: WorldFactAddress = ADDRESS,
): Promise<number> {
  return store.transaction(
    (tx) => tx.listActiveAssertions(address).length,
  );
}

export async function findObservation(
  store: WorldStore,
  observationId: string,
): Promise<WorldStoredObservation | null> {
  return store.transaction((tx) =>
    tx.findObservation(observationId),
  );
}
