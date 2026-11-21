/**
 * Cognition wiring for one Session runtime.
 *
 * Memory and Knowledge are direct P3 context ports (on-demand retrieval) and
 * are also exposed as read-only P7 resource providers through
 * `resource__query`. World, Spatial, and Cognitive assets are P7 resource
 * providers only. Each source is authorized once; the P3 ports and P7 views
 * share that authorization. The trusted scope is supplied here and never
 * derived from model arguments.
 */

import { join } from "node:path";

import type {
  ResourceDiagnostics,
  ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import type {
  KnowledgeProvider,
  KnowledgeSearchInput,
  KnowledgeSearchResult,
} from "@ludens/cognitive-resources/knowledge";
import type {
  MemoryExactRef,
  MemoryProvider,
} from "@ludens/cognitive-resources/memory";
import {
  createCognitiveAssetProvider,
  createCognitiveLearningService,
  createEconomicCognitionModule,
  createEnvironmentCognitionModule,
  createJsonFileCognitiveAssetStorage,
  openCognitiveAssetStore,
  type CognitiveAssetStore,
  type EconomicCognitionState,
  type EnvironmentCognitionState,
} from "@ludens/cognitive-resources/cognition";
import {
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  SPATIAL_DEFAULT_LIMITS,
  type SpatialReadTarget,
  type SpatialScope,
  type SpatialWorkLimits,
  type SpatialWorldBinding,
} from "@ludens/cognitive-resources/spatial";
import type {
  WorldFreshnessPolicy,
  WorldIdentity,
  WorldModelProvider,
} from "@ludens/cognitive-resources/world";
import type {
  AdapterHostInput,
  GameAdapterHost,
} from "@ludens/composition/adapter-module";
import type {
  DeploymentStores,
  MemoryPartitionScope,
} from "@ludens/composition/stores";
import {
  assertNoCaseCollision,
  assertSafePathSegment,
} from "@ludens/composition/stores";
import {
  createCognitiveAnalysisPort,
  createCognitiveResourceProvider,
  createCognitiveTools,
  createKnowledgeContextPort,
  createKnowledgeResourceProvider,
  createLearningEvidenceBridge,
  createLearningTools,
  createMemoryContextPort,
  createMemoryResourceProvider,
  createSpatialResourceProvider,
  createWorldStateResourceProvider,
  mapL3SpatialWorldBinding,
  type L3SpatialEnvironmentIdentity,
  type LearningEvidenceReader,
  type WorldSelfSubject,
} from "@ludens/core/extensions";
import type { ContextPorts } from "@ludens/core/context";
import type {
  OfflineSinceResolver,
  ResourceProvider,
} from "@ludens/core/extensions";
import type { RegisteredTool } from "@ludens/core/tools";

export interface CognitionSpatialOptions {
  readonly space: {
    readonly spaceId: string;
    readonly representation: SpatialScope["representation"];
    readonly frameRef: SpatialScope["frameRef"];
  };
  readonly target: SpatialReadTarget;
  /** Optional live target resolver evaluated on each spatial query. */
  readonly resolveTarget?: () => SpatialReadTarget;
  readonly limits?: SpatialWorkLimits;
  readonly sourceProviderId: string;
  /**
   * Adapter-owned scope identity, when the adapter exposes one. It carries
   * the adapter's own session/epoch fields that composition cannot derive
   * from package data. Absent means composition builds the trusted L3 scope.
   */
  readonly scope?: SpatialScope;
  /**
   * Adapter-owned world binding that the adapter validates every read
   * against. Absent means composition maps the trusted L3 identity.
   */
  readonly binding?: SpatialWorldBinding;
}

/**
 * Default freshness policy for World Model observations in composition.
 * Observed dynamic `entity` facts degrade from `current` to `recent` after
 * 60 seconds and become `stale` after 5 minutes without re-observation, while
 * preserving the last known value and verification timestamp.
 */
export const DEFAULT_WORLD_FRESHNESS_POLICY: WorldFreshnessPolicy = {
  rules: [
    {
      subjectKind: "entity",
      origin: "observed",
      recentAfterMs: 60_000,
      maxAgeMs: 300_000,
    },
  ],
};

export interface CognitionOptions {
  readonly dataDir: string;
  readonly profileId: string;
  /** Cognitive asset partition (world/<key> or shared). */
  readonly partition: string;
  readonly stores: DeploymentStores;
  readonly host: GameAdapterHost;
  readonly scope: ResourceScope;
  readonly memoryScope: MemoryPartitionScope;
  readonly world: AdapterHostInput["worldIdentity"];
  readonly environment: L3SpatialEnvironmentIdentity;
  readonly knowledgeDomains?: readonly string[];
  readonly spatial?: CognitionSpatialOptions;
  /** Trusted module states supplied by the caller; never inferred here. */
  readonly cognitiveStates?: ReadonlyMap<string, unknown>;
  /**
   * Start of the Session's most recent offline interval, resolved per read.
   * World facts verified before it are projected as stale.
   */
  readonly offlineSince?: OfflineSinceResolver;
  /**
   * Optional adapter-declared self subject prioritized on the first page of
   * unfiltered `world__status` queries.
   */
  readonly selfSubject?: WorldSelfSubject;
  /** Optional World freshness policy override; defaults to `DEFAULT_WORLD_FRESHNESS_POLICY`. */
  readonly worldFreshnessPolicy?: WorldFreshnessPolicy;
  readonly clock?: () => number;
}

export interface CognitionLayer {
  readonly contextPorts: ContextPorts;
  readonly providers: readonly ResourceProvider[];
  readonly tools: readonly RegisteredTool[];
  readonly cognitiveStore: CognitiveAssetStore;
  /** Borrowed Memory provider used by the learning evidence bridge. */
  readonly memoryProvider: MemoryProvider;
  readonly knowledgeProvider: KnowledgeProvider;
  /** Present only when the host exposes an observation stream. */
  readonly worldProvider?: WorldModelProvider;
  readonly evidence: ReturnType<typeof createLearningEvidenceBridge>;
}

function emptyDiagnostics(): ResourceDiagnostics {
  return {
    completeness: "complete",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: false,
    issues: [],
  };
}

function filterKnowledgeProvider(
  provider: KnowledgeProvider,
  domains: readonly string[] | undefined
): KnowledgeProvider {
  if (domains === undefined) {
    return provider;
  }
  const allowed = [...domains];
  return {
    identity: provider.identity,
    health: () => provider.health(),
    async discover(input, context) {
      if (input.domainId !== undefined) {
        return allowed.includes(input.domainId)
          ? provider.discover(input, context)
          : {
              items: [],
              diagnostics: {
                ...emptyDiagnostics(),
                completeness: "partial" as const,
                notQueriedProviderIds: [],
                issues: [
                  {
                    providerId: provider.identity.providerId,
                    code: "domain_not_visible",
                    retryable: false,
                    message: `domain ${input.domainId} is not visible in this Session`,
                  },
                ],
              },
            };
      }
      const results = await Promise.all(
        allowed.map((domainId) =>
          provider.discover({ ...input, domainId }, context)
        )
      );
      const items = results.flatMap((result) => result.items);
      const limit = input.limit ?? items.length;
      return {
        items: items.slice(0, limit),
        diagnostics: {
          ...emptyDiagnostics(),
          completeness: results.some(
            (result) => result.diagnostics.completeness === "partial"
          )
            ? "partial"
            : items.length > limit
              ? "partial"
              : "complete",
          truncated: items.length > limit,
          issues: results.flatMap((result) => result.diagnostics.issues),
        },
      };
    },
    // Exact reads carry an anchored ref obtained from a filtered search or
    // discover result; the provider contract has no domain field to re-check.
    read: (input, context) => provider.read(input, context),
    async search(
      input: KnowledgeSearchInput,
      context
    ): Promise<KnowledgeSearchResult> {
      const results: KnowledgeSearchResult[] = [];
      for (const domainId of allowed) {
        results.push(
          await provider.search({ ...input, domainId }, context)
        );
      }
      const items = results.flatMap((result) => result.items);
      const limit = input.limit ?? items.length;
      const truncated = items.length > limit;
      return {
        items: truncated ? items.slice(0, limit) : items,
        diagnostics: {
          completeness: results.some(
            (result) => result.diagnostics.completeness === "partial"
          )
            ? "partial"
            : truncated
              ? "partial"
              : "complete",
          failedProviderIds: results.flatMap(
            (result) => result.diagnostics.failedProviderIds
          ),
          notQueriedProviderIds: [],
          truncated,
          issues: results.flatMap((result) => result.diagnostics.issues),
        },
      };
    },
  };
}

function sameResource(
  left: { readonly providerId: string; readonly resourceType: string; readonly resourceId: string },
  right: { readonly providerId: string; readonly resourceType: string; readonly resourceId: string }
): boolean {
  return (
    left.providerId === right.providerId &&
    left.resourceType === right.resourceType &&
    left.resourceId === right.resourceId
  );
}

export async function createCognitionLayer(
  options: CognitionOptions
): Promise<CognitionLayer> {
  const clock = options.clock ?? Date.now;
  const memory: MemoryProvider = await options.stores.getMemoryProvider(
    options.memoryScope
  );
  const knowledge = filterKnowledgeProvider(
    options.stores.knowledge,
    options.knowledgeDomains
  );
  const memoryPort = createMemoryContextPort({
    provider: memory,
    scope: options.scope,
  });
  const knowledgePort = createKnowledgeContextPort({
    provider: knowledge,
    scope: options.scope,
  });
  const contextPorts: ContextPorts = {
    memory: memoryPort,
    knowledge: knowledgePort,
  };

  // Read-only P7 views over the same authorized P3 ports. Automatic retrieval
  // keeps using the ports; these providers only serve explicit queries.
  const providers: ResourceProvider[] = [
    createMemoryResourceProvider({
      providerId: memory.identity.providerId,
      version: memory.identity.implementationVersion,
      port: memoryPort,
    }),
    createKnowledgeResourceProvider({
      providerId: knowledge.identity.providerId,
      version: knowledge.identity.implementationVersion,
      port: knowledgePort,
    }),
  ];
  let worldProvider: WorldModelProvider | undefined;
  if (options.host.subscribeObservations !== undefined) {
    worldProvider = options.stores.openWorldProvider(
      options.world.worldKey,
      {
        trustedSourceIds: [options.environment.adapterId],
        freshnessPolicy:
          options.worldFreshnessPolicy ?? DEFAULT_WORLD_FRESHNESS_POLICY,
        clock,
      }
    );
    const worldIdentity: WorldIdentity = {
      worldId: options.world.worldId,
      generation: options.world.generation,
      adapterId: options.environment.adapterId,
      gameId: options.environment.gameId,
    };
    providers.push(
      createWorldStateResourceProvider({
        provider: worldProvider,
        world: worldIdentity,
        scope: options.scope,
        clock,
        ...(options.selfSubject === undefined
          ? {}
          : { selfSubject: options.selfSubject }),
        ...(options.offlineSince === undefined
          ? {}
          : { offlineSince: options.offlineSince }),
      })
    );
  }

  if (options.spatial !== undefined && options.host.spatialFacts !== undefined) {
    const spatial = options.spatial;
    const bridge = createSpatialFactsBridge({
      port: options.host.spatialFacts,
      // The adapter validates its own binding; echo it when supplied. The L3
      // mapping remains the fallback for adapters without a native binding.
      binding:
        spatial.binding ??
        mapL3SpatialWorldBinding(options.environment, {
          sourceProviderId: spatial.sourceProviderId,
          allowDefaultGeneration: true,
        }),
      clock,
    });
    const spatialProvider = createSpatialCognitionProvider({
      facts: bridge,
      clock,
    });
    providers.push(
      createSpatialResourceProvider({
        provider: spatialProvider,
        scope: spatialTargetScope(options.environment, spatial),
        resourceScope: options.scope,
        target: spatial.target,
        ...(spatial.resolveTarget === undefined
          ? {}
          : { resolveTarget: spatial.resolveTarget }),
        facts: bridge,
        limits: spatial.limits ?? SPATIAL_DEFAULT_LIMITS,
        clock,
      })
    );
  }

  const profileId = assertSafePathSegment(
    options.profileId,
    "profileId"
  );
  const partition = assertSafePathSegment(options.partition, "partition");
  assertNoCaseCollision(
    join(options.dataDir, "profiles"),
    profileId,
    "profileId"
  );
  assertNoCaseCollision(
    join(options.dataDir, "profiles", profileId, "cognitive"),
    partition,
    "partition"
  );
  const storage = createJsonFileCognitiveAssetStorage({
    path: join(
      options.dataDir,
      "profiles",
      profileId,
      "cognitive",
      partition,
      "assets.json"
    ),
    providerId: "cognitive:json",
    clock,
  });
  const opened = openCognitiveAssetStore(storage, { clock });
  const cognitiveStore = opened.store;
  const cognitiveProvider = createCognitiveAssetProvider({
    store: cognitiveStore,
  });
  providers.push(
    createCognitiveResourceProvider({
      provider: cognitiveProvider,
      resourceScope: options.scope,
      clock,
    })
  );

  const learningService = createCognitiveLearningService({
    store: cognitiveStore,
    storage,
    scope: options.scope,
    memory,
    clock,
  });

  const memoryReader: LearningEvidenceReader = {
    sourceKind: "memory",
    providerIds: [memory.identity.providerId],
    async read(ref, context) {
      const record = await memory.read(
        { ref: ref as MemoryExactRef },
        {
          scope: context.scope,
          ...(context.signal === undefined
            ? {}
            : { signal: context.signal }),
        }
      );
      if (record === null) {
        return null;
      }
      return {
        ref: record.ref,
        recordedAt: record.record.recordedAt,
        occurredAt: record.record.occurredAt,
        claimOrigin:
          record.record.claim === "fact" ? "reported" : "inferred",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
  const cognitiveReader: LearningEvidenceReader = {
    sourceKind: "cognitive-asset",
    providerIds: [cognitiveProvider.identity.providerId],
    async read(ref, context) {
      const stored = cognitiveStore
        .snapshot()
        .snapshots.find((entry) => sameResource(entry.ref, ref));
      if (stored === undefined) {
        return null;
      }
      const result = await cognitiveProvider.read(
        { ref, mode: "exact" },
        {
          scope: context.scope,
          ...(context.signal === undefined
            ? {}
            : { signal: context.signal }),
        }
      );
      if (result.asset === null) {
        return null;
      }
      return {
        ref: result.ref,
        recordedAt: stored.storedAt,
        claimOrigin: "inferred",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
  const evidence = createLearningEvidenceBridge({
    readers: [memoryReader, cognitiveReader],
    scope: options.scope,
    clock,
  });
  const learningTools = createLearningTools({
    service: learningService,
    evidence,
  });

  const states = options.cognitiveStates ?? new Map<string, unknown>();
  const analysisPort = createCognitiveAnalysisPort({
    scope: options.scope,
    moduleFactories: new Map([
      [
        "economics",
        (state: unknown) =>
          createEconomicCognitionModule({
            readState: () =>
              state as EconomicCognitionState | undefined,
          }),
      ],
      [
        "environment",
        (state: unknown) =>
          createEnvironmentCognitionModule({
            readState: () =>
              state as EnvironmentCognitionState | undefined,
          }),
      ],
    ]),
    resolveInputs: async ({ moduleIds }) => {
      const selected = new Map<string, unknown>();
      const missing: string[] = [];
      for (const moduleId of moduleIds) {
        if (states.has(moduleId)) {
          selected.set(moduleId, states.get(moduleId));
        } else {
          missing.push(moduleId);
        }
      }
      const diagnostics =
        missing.length === 0
          ? emptyDiagnostics()
          : {
              ...emptyDiagnostics(),
              completeness: "partial" as const,
              notQueriedProviderIds: missing,
              issues: missing.map((moduleId) => ({
                providerId: moduleId,
                code: "state_not_supplied",
                retryable: false,
                message: `no trusted state was supplied for module ${moduleId}`,
              })),
            };
      return { states: selected, retrievedRefs: [], diagnostics };
    },
    clock,
  });
  const cognitiveTools = createCognitiveTools({ port: analysisPort });

  return {
    contextPorts,
    providers,
    tools: [...cognitiveTools, ...learningTools],
    cognitiveStore,
    memoryProvider: memory,
    knowledgeProvider: knowledge,
    ...(worldProvider === undefined ? {} : { worldProvider }),
    evidence,
  };
}

function spatialTargetScope(
  environment: L3SpatialEnvironmentIdentity,
  spatial: CognitionSpatialOptions
): SpatialScope {
  if (spatial.scope !== undefined) {
    return spatial.scope;
  }
  return {
    worldId: environment.worldId,
    generation: environment.generation,
    spaceId: spatial.space.spaceId,
    representation: spatial.space.representation,
    frameRef: spatial.space.frameRef,
    sourceProviderId: spatial.sourceProviderId,
    sourceEpoch: environment.sourceEpoch,
    worldKey: environment.worldKey,
    gameId: environment.gameId,
    sourceId: environment.sourceId,
    adapterId: environment.adapterId,
    packageId: environment.packageId,
    environmentBindingId: environment.environmentBindingId,
  };
}
