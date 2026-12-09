/**
 * Compile-only consumer fixture: proves a Memory implementation can depend
 * only on L5 public contracts and the memory domain interface. It connects no
 * database or external service.
 */

import type {
  DomainProviderIdentity,
} from "@ludensagent/cognitive-resources/contracts";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";

export const memoryConsumerIdentity: DomainProviderIdentity<"memory"> = {
  providerId: "memory:consumer-fixture",
  domain: "memory",
  implementationVersion: "0.0.0",
  contractVersion: "0.1.0",
};

export function createMemoryConsumerProvider(): MemoryProvider {
  return {
    identity: memoryConsumerIdentity,
    async health() {
      return { status: "unavailable", reason: "compile-only fixture" };
    },
    async store() {
      return {
        ref: {
          providerId: memoryConsumerIdentity.providerId,
          resourceType: "memory",
          resourceId: "fixture",
          revision: "1",
          contentHash: "hash-fixture",
        },
        recordedAt: 0,
      };
    },
    async read() {
      return null;
    },
    async retrieve() {
      return {
        items: [],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },
  };
}
