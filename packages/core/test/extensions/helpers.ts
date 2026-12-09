import type {
  CapabilityDescriptor,
  CapabilityProvider,
  KnowledgeProvider,
  MemoryProvider,
  ResourceAccessContext,
  ResourceProvider,
  ResourceQueryResult,
} from "@ludensagent/core/extensions/types.ts";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";

export function resourceEntry(
  overrides: Partial<ContextEntry> = {}
): ContextEntry {
  return {
    id: "entry_1",
    type: "memory",
    source: "memory",
    content: "content",
    createdAt: 1_000,
    provenance: "source",
    freshness: "recent",
    ...overrides,
  };
}

export function knowledgeEntry(
  overrides: Partial<ContextEntry> = {}
): ContextEntry {
  return resourceEntry({
    id: "entry_1",
    type: "knowledge",
    source: "knowledge",
    ...overrides,
  });
}

export function capabilityEntry(
  overrides: Partial<ContextEntry> = {}
): ContextEntry {
  return resourceEntry({
    id: "entry_1",
    type: "skill",
    source: "skill",
    ...overrides,
  });
}

export function documentReference(
  overrides: Partial<DocumentReference> = {}
): DocumentReference {
  return {
    id: "ref_1",
    source: "knowledge",
    documentId: "intro",
    contentHash: "hash_1",
    ...overrides,
  };
}

export function completeResult(
  overrides: Partial<ResourceQueryResult> = {}
): ResourceQueryResult {
  return {
    entries: [],
    references: [],
    completeness: "complete",
    issues: [],
    truncated: false,
    ...overrides,
  };
}

export function memoryProvider(
  overrides: Partial<MemoryProvider> = {}
): MemoryProvider {
  return {
    id: "memory_1",
    kind: "memory",
    scope: "general",
    async search() {
      return completeResult();
    },
    ...overrides,
  };
}

export function knowledgeProvider(
  overrides: Partial<KnowledgeProvider> = {}
): KnowledgeProvider {
  return {
    id: "knowledge_1",
    kind: "knowledge",
    scope: "general",
    async search() {
      return completeResult();
    },
    ...overrides,
  };
}

export function capabilityProvider(
  overrides: Partial<CapabilityProvider> = {}
): CapabilityProvider {
  return {
    id: "capability_1",
    kind: "capability",
    scope: "general",
    async search() {
      return completeResult();
    },
    ...overrides,
  };
}

export function capabilityDescriptor(
  overrides: Partial<CapabilityDescriptor> = {}
): CapabilityDescriptor {
  return {
    id: "cap_1",
    ownerId: "capability_1",
    providerId: "capability_1",
    name: "Guide",
    description: "How to explore.",
    kind: "skill",
    availability: "available",
    usage: { type: "guide" },
    ...overrides,
  };
}

export const TEST_ACCESS: ResourceAccessContext = {
  sessionId: "ses_1",
  principalKey: "user_1",
};
