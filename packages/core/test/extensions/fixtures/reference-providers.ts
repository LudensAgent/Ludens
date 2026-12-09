import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import type {
  CapabilityDescriptor,
  CapabilityProvider,
  CognitiveProvider,
  KnowledgeProvider,
  MemoryProvider,
  ResourceReadRequest,
  WorldModelProvider,
} from "@ludensagent/core/extensions/types.ts";

function entry(
  overrides: Partial<ContextEntry> & Pick<ContextEntry, "id">,
  defaults: Partial<ContextEntry> = {}
): ContextEntry {
  return {
    type: "observation",
    source: "memory",
    content: `content ${overrides.id}`,
    createdAt: 1_000,
    provenance: "source",
    freshness: "historical",
    ...defaults,
    ...overrides,
  };
}

function reference(
  overrides: Partial<DocumentReference> & Pick<DocumentReference, "id">
): DocumentReference {
  return {
    source: "knowledge",
    documentId: "rules",
    contentHash: "hash_v1",
    ...overrides,
  };
}

export function createExperienceMemoryProvider(): MemoryProvider {
  return {
    id: "experience_memory",
    kind: "memory",
    scope: "general",
    async search() {
      return {
        entries: [
          entry(
            {
              id: "experience_1",
              content: "At the old base, mining at night attracted hostile mobs.",
              createdAt: 2_000,
            },
            {
              type: "memory",
              freshness: "historical",
              provenance: "source",
              metadata: {
                subject: "player_1",
                observedAt: 1_900,
              },
            }
          ),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  };
}

const RULES: Record<string, string> = {
  "1.0": "Version 1 rule: a furnace needs eight cobblestone.",
  "2.0": "Version 2 rule: a furnace needs eight cobblestone and one fuel.",
};

export function createWikiProvider(): KnowledgeProvider {
  return {
    id: "wiki",
    kind: "knowledge",
    scope: "general",
    async search() {
      return {
        entries: Object.entries(RULES).map(([version, content]) =>
          entry(
            {
              id: `rules_${version}`,
              sourceId: "rules",
              sourceVersion: version,
              contentHash: `hash_v${version}`,
              content,
            },
            {
              type: "knowledge",
              source: "knowledge",
              freshness: "historical",
              title: `Rules ${version}`,
              references: ["rules"],
            }
          )
        ),
        references: Object.entries(RULES).map(([version]) =>
          reference({
            id: `ref_rules_${version}`,
            documentId: "rules",
            version,
            section: "overview",
            contentHash: `hash_v${version}`,
          })
        ),
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async read(request: ResourceReadRequest) {
      if (
        request.ref.section !== undefined &&
        request.ref.section !== "overview"
      ) {
        return null;
      }
      const hashVersion =
        request.ref.contentHash === undefined
          ? undefined
          : Object.keys(RULES).find(
              (version) =>
                `hash_v${version}` === request.ref.contentHash
            );
      const version =
        request.mode === "latest" ? "2.0" : request.ref.version ?? hashVersion;
      if (
        request.ref.version !== undefined &&
        hashVersion !== undefined &&
        request.ref.version !== hashVersion
      ) {
        return null;
      }
      const content =
        version === undefined ? undefined : RULES[version];
      if (content === undefined) {
        return null;
      }
      return {
        ref: {
          providerId: "wiki",
          documentId: "rules",
          version,
          section: "overview",
          contentHash: `hash_v${version}`,
        },
        entry: entry(
          {
            id: `rules_${version}`,
            sourceId: "rules",
            sourceVersion: version,
            contentHash: `hash_v${version}`,
            content,
          },
          {
            type: "knowledge",
            source: "knowledge",
            title: `Rules ${version}`,
            references: ["rules"],
          }
        ),
        references: [
          reference({
            id: `ref_rules_${version}`,
            version,
            section: "overview",
            contentHash: `hash_v${version}`,
          }),
        ],
        truncated: false,
      };
    },
  };
}

export function createSpatialMemoryProvider(options: {
  worldKey: string;
  adapterId: string;
}): MemoryProvider {
  return {
    id: `spatial_${options.worldKey}`,
    kind: "memory",
    scope: "adapter",
    adapterId: options.adapterId,
    async search(_request, call) {
      if (call.access.binding?.worldKey !== options.worldKey) {
        throw new Error(
          `spatial memory belongs to ${options.worldKey}`
        );
      }
      return {
        entries: [
          entry(
            {
              id: `spatial_${options.worldKey}`,
              content: `Observed passable route at (10, 64, 10) in ${options.worldKey}.`,
              createdAt: 3_000,
            },
            {
              type: "memory",
              freshness: "historical",
              metadata: {
                worldKey: options.worldKey,
                coordinates: { x: 10, y: 64, z: 10 },
                observedAt: 3_000,
              },
            }
          ),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  };
}

export function createCurrentObservationProvider(): WorldModelProvider {
  return {
    id: "world_observation",
    kind: "worldState",
    scope: "general",
    async getCurrentState() {
      return {
        entries: [
          entry(
            {
              id: "observation_1",
              content: "A wolf is visible 12 blocks north.",
              createdAt: 4_000,
            },
            {
              type: "observation",
              source: "world",
              freshness: "current",
              metadata: { observedAt: 4_000 },
            }
          ),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  };
}

export function createEconomicEstimateProvider(): CognitiveProvider {
  return {
    id: "economic_cognition",
    kind: "cognitive",
    scope: "general",
    async query() {
      return {
        entries: [
          entry(
            {
              id: "estimate_1",
              content:
                "Estimated 20 minutes to gather 8 cobblestone; assumes a stone pickaxe and nearby exposed stone.",
            },
            {
              type: "state",
              source: "cognitive",
              freshness: "recent",
              provenance: "inferred",
              metadata: {
                assumptions: [
                  "stone pickaxe is available",
                  "exposed stone within 32 blocks",
                ],
                confidence: 0.6,
              },
            }
          ),
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  };
}

function guideDescriptor(): CapabilityDescriptor {
  return {
    id: "explore_guide",
    ownerId: "skill_catalog",
    providerId: "skill_catalog",
    name: "Explore Guide",
    description: "How to scout a new area and return safely.",
    kind: "skill",
    availability: "available",
    version: "1.0.0",
    tags: ["exploration"],
    documentRef: {
      providerId: "skill_catalog",
      documentId: "guide",
      version: "1.0.0",
      section: "overview",
      contentHash: "guide_hash_1",
    },
    usage: { type: "guide", relatedTools: ["game__move"] },
  };
}

function executableDescriptor(): CapabilityDescriptor {
  return {
    id: "mine_skill",
    ownerId: "skill_catalog",
    providerId: "skill_catalog",
    name: "Mine Stone",
    description: "Start a bounded stone-mining execution.",
    kind: "tool",
    availability: "available",
    tags: ["mining"],
    usage: { type: "tool", executionToolName: "game__mine" },
  };
}

export function createSkillCatalogProvider(): CapabilityProvider {
  return {
    id: "skill_catalog",
    kind: "capability",
    scope: "general",
    async search() {
      return {
        entries: [
          entry(
            {
              id: "guide_pointer",
              content: "Explore Guide is available as a skill.",
            },
            {
              type: "skill",
              source: "skill",
              freshness: "historical",
              references: ["guide"],
            }
          ),
        ],
        references: [
          reference({
            id: "guide_ref",
            source: "skill",
            documentId: "guide",
            version: "1.0.0",
            section: "overview",
            contentHash: "guide_hash_1",
          }),
        ],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
    async list() {
      return {
        items: [guideDescriptor(), executableDescriptor()],
        truncated: false,
      };
    },
    async read(request: ResourceReadRequest) {
      if (request.ref.documentId !== "guide") {
        return null;
      }
      return {
        ref: {
          providerId: "skill_catalog",
          documentId: "guide",
          version: "1.0.0",
          section: "overview",
          contentHash: "guide_hash_1",
        },
        entry: entry(
          {
            id: "guide_body",
            content:
              "Carry food, mark the return path, and avoid unexplored caves at night.",
            sourceId: "guide",
            sourceVersion: "1.0.0",
            contentHash: "guide_hash_1",
          },
          {
            type: "skill",
            source: "skill",
            freshness: "historical",
            title: "Explore Guide",
            references: ["guide"],
          }
        ),
        references: [
          reference({
            id: "guide_ref",
            source: "skill",
            documentId: "guide",
            version: "1.0.0",
            section: "overview",
            contentHash: "guide_hash_1",
          }),
        ],
        truncated: false,
      };
    },
  };
}
