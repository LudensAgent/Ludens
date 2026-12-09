/**
 * Compile-only World Model consumer fixture.
 *
 * It proves a consumer can depend only on public world contracts and the
 * provider surface. It does not represent a real Adapter and stores nothing.
 */

import type { WorldModelProvider } from "@ludensagent/cognitive-resources/world";
import { createWorldProviderIdentity } from "@ludensagent/cognitive-resources/world";

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

export const worldConsumerIdentity = createWorldProviderIdentity(
  "world:consumer-fixture",
  "0.0.0",
);

export function createWorldContractConsumer(): WorldModelProvider {
  const emptyState = () => ({
    worldId: "fixture-world",
    generation: "default",
    revision: "r0",
    items: [],
    summary: "no known world state",
    diagnostics: EMPTY_DIAGNOSTICS,
  });

  return {
    identity: worldConsumerIdentity,

    async health() {
      return { status: "unavailable", reason: "compile-only fixture" };
    },

    async ingest() {
      return {
        revision: "r0",
        results: [],
        diagnostics: EMPTY_DIAGNOSTICS,
      };
    },

    async getCurrent() {
      return emptyState();
    },

    async getEntity() {
      return null;
    },

    async getChanges() {
      return {
        worldId: "fixture-world",
        generation: "default",
        revision: "r0",
        changes: [],
        summary: "no changes",
        diagnostics: EMPTY_DIAGNOSTICS,
      };
    },

    async getUnknowns() {
      return {
        worldId: "fixture-world",
        generation: "default",
        revision: "r0",
        items: [],
        summary: "no unknown state",
        diagnostics: EMPTY_DIAGNOSTICS,
      };
    },

    async getAtRevision() {
      return emptyState();
    },
  };
}
