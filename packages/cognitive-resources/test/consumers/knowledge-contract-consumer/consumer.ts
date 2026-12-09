/**
 * Compile-only consumer fixture: proves a Knowledge implementation can depend
 * only on L5 public contracts and the knowledge domain interface. It connects
 * no database, network, index, or external service.
 */

import type {
  DomainProviderIdentity,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeIngestionProvider,
  KnowledgeIngestionResult,
  KnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge";

const EMPTY_DIAGNOSTICS = {
  completeness: "complete" as const,
  failedProviderIds: [],
  notQueriedProviderIds: [],
  truncated: false,
  issues: [],
};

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

export function createKnowledgeIngestionConsumer(): KnowledgeIngestionProvider {
  const result = (status: "created" | "unchanged"): KnowledgeIngestionResult => ({
    document: {
      ref: {
        providerId: knowledgeConsumerIdentity.providerId,
        resourceType: "document",
        resourceId: "fixture-document",
        revision: "r1",
        contentHash: "sha256:fixture",
      },
      documentKey: "fixture-document",
      domainId: "fixture",
      title: "Fixture",
      source: {
        canonicalId: "repo:fixture",
        fetchedAt: 0,
        authority: "unknown",
      },
      contentHash: "sha256:fixture",
      revision: "r1",
      parserVersion: 1,
      structureSummary: { sectionCount: 0, chunkCount: 0 },
      updatedAt: 0,
    },
    status,
    accepted: true,
    persisted: status === "created",
    indexed: status === "created",
    sectionCount: 0,
    chunkCount: 0,
    changedSectionCount: 0,
    changedChunkCount: 0,
    diagnostics: EMPTY_DIAGNOSTICS,
  });

  return {
    async ingest() {
      return result("created");
    },
    async update() {
      return result("unchanged");
    },
  };
}
