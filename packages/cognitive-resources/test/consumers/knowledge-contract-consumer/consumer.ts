/**
 * Compile-only consumer fixture: proves a Knowledge implementation can depend
 * only on L5 public contracts and the knowledge domain interface. It connects
 * no database, network, index, or external service.
 */

import type {
  DomainProviderIdentity,
} from "@ludens/cognitive-resources/contracts";
import type { KnowledgeProvider } from "@ludens/cognitive-resources/knowledge";

export const knowledgeConsumerIdentity: DomainProviderIdentity<"knowledge"> = {
  providerId: "knowledge:consumer-fixture",
  domain: "knowledge",
  implementationVersion: "0.0.0",
  contractVersion: "0.1.0",
};

export function createKnowledgeConsumerProvider(): KnowledgeProvider {
  return {
    identity: knowledgeConsumerIdentity,
    async health() {
      return { status: "unavailable", reason: "compile-only fixture" };
    },
    async discover() {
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
    async search() {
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
    async read() {
      return null;
    },
  };
}
