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
  EvidenceRef,
  Freshness,
  ResourceDiagnostics,
  ResourceRef,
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
  type FacilityComponent,
  type ResourceAssetSnapshot,
} from "@ludens/cognitive-resources/cognition";
import {
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  deriveSpatialReadLimits,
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
  createBlueprintDesignTool,
  createBlueprintTools,
  createCognitiveAnalysisPort,
  createCognitiveResourceProvider,
  createCognitiveTools,
  createKnowledgeContextPort,
  createKnowledgeResourceProvider,
  createLearningEvidenceBridge,
  createLearningTools,
  createMemoryContextPort,
  createMemoryResourceProvider,
  createMemoryTools,
  createSpatialResourceProvider,
  createWorldStateResourceProvider,
  mapL3SpatialWorldBinding,
  parseBlueprintDesignJobRecord,
  parseSpatialBlueprintRecord,
  type BlueprintDesignDomainSpec,
  type BlueprintDesignJobRecord,
  type BlueprintDesignJobStore,
  type L3SpatialEnvironmentIdentity,
  type LearningEvidenceReader,
  type SpatialBlueprintBounds,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type WorldSelfSubject,
} from "@ludens/core/extensions";
import { createDirectorySpatialBlueprintStore } from "@ludens/composition/blueprint-directory-store";
import { readJsonFile, writeJsonAtomic } from "@ludens/composition/json-store";
import type { ContextPorts } from "@ludens/core/context";
import type { ModelProvider } from "@ludens/core/providers";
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
  /**
   * Optional isolated L5 blueprint-design subagent configuration. When supplied,
   * exposes `blueprint__design` using the adapter's optional `domainSpec` and
   * the same trusted spatial observer + blueprint store as `blueprint__plan`.
   */
  readonly blueprintDesigner?: {
    readonly model: ModelProvider;
    readonly modelName: string;
    readonly domainSpec?: BlueprintDesignDomainSpec;
  };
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
  /** Synchronous snapshot of active spatial blueprints for ephemeral tail projection. */
  readonly readActiveBlueprints: () => readonly SpatialBlueprintRecord[];
  /** Synchronous snapshot of tracked blueprint-design subagent jobs for ephemeral tail projection. */
  readonly readBlueprintDesignJobs: () => readonly BlueprintDesignJobRecord[];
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

  let spatialBlueprintReader:
    | {
        readonly resolveContext: () => {
          readonly bridge: ReturnType<typeof createSpatialFactsBridge>;
          readonly scope: SpatialScope;
        };
        readonly limits: SpatialWorkLimits;
      }
    | undefined;
  if (options.spatial !== undefined && options.host.spatialFacts !== undefined) {
    const spatial = options.spatial;
    const spatialPort = options.host.spatialFacts;
    const initialBinding =
      spatial.binding ??
      mapL3SpatialWorldBinding(options.environment, {
        sourceProviderId: spatial.sourceProviderId,
        allowDefaultGeneration: true,
      });
    const bridge = createSpatialFactsBridge({
      port: spatialPort,
      // The adapter validates its own binding; echo it when supplied. The L3
      // mapping remains the fallback for adapters without a native binding.
      binding: initialBinding,
      clock,
    });
    const spatialProvider = createSpatialCognitionProvider({
      facts: bridge,
      clock,
    });
    const resolvedScope = spatialTargetScope(options.environment, spatial);
    const resolvedLimits = spatial.limits ?? SPATIAL_DEFAULT_LIMITS;
    let cachedBridge = bridge;
    let cachedEpoch = initialBinding.sourceEpoch;
    let cachedSpaceId = resolvedScope.spaceId;
    spatialBlueprintReader = {
      resolveContext: () => {
        const live = options.host.readSpatialIdentity?.(spatial.space.spaceId);
        if (live === undefined) {
          return { bridge, scope: resolvedScope };
        }
        if (
          live.binding.sourceEpoch !== cachedEpoch ||
          live.scope.spaceId !== cachedSpaceId
        ) {
          cachedBridge = createSpatialFactsBridge({
            port: spatialPort,
            binding: live.binding,
            clock,
          });
          cachedEpoch = live.binding.sourceEpoch;
          cachedSpaceId = live.scope.spaceId;
        }
        return { bridge: cachedBridge, scope: live.scope };
      },
      limits: resolvedLimits,
    };
    providers.push(
      createSpatialResourceProvider({
        provider: spatialProvider,
        scope: resolvedScope,
        resourceScope: options.scope,
        target: spatial.target,
        ...(spatial.resolveTarget === undefined
          ? {}
          : { resolveTarget: spatial.resolveTarget }),
        facts: bridge,
        limits: resolvedLimits,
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
  const worldObservationReader: LearningEvidenceReader | undefined =
    worldProvider === undefined
      ? undefined
      : {
          sourceKind: "observation",
          providerIds: [worldProvider.identity.providerId],
          async read(ref, context) {
            const worldIdentity: WorldIdentity = {
              adapterId: options.environment.adapterId,
              worldId: options.world.worldId,
              generation: options.world.generation,
            };
            const current = await readAllCurrentWorldFacts(
              worldProvider,
              worldIdentity,
              context.scope,
              context.signal
            );
            const matched = current.items.find(
              (item) =>
                sameResource(item.ref, ref) &&
                (ref.revision === undefined ||
                  item.ref.revision === ref.revision) &&
                (ref.contentHash === undefined ||
                  item.ref.contentHash === ref.contentHash)
            );
            if (matched === undefined) {
              return null;
            }
            if (matched.state.status !== "known") {
              return {
                ref: matched.ref,
                recordedAt: clock(),
                claimOrigin: "unknown",
                completeness: "partial",
                resolution: "partial",
              };
            }
            const freshness = matched.state.freshness;
            const claimOrigin =
              matched.state.origin === "observed"
                ? ("observed" as const)
                : matched.state.origin === "reported"
                  ? ("reported" as const)
                  : matched.state.origin === "inferred"
                    ? ("inferred" as const)
                    : ("unknown" as const);
            if (freshness.status === "unknown") {
              return {
                ref: matched.ref,
                recordedAt: clock(),
                claimOrigin,
                completeness: "partial",
                resolution: "partial",
              };
            }
            const occurredAt = verifiedAtOf(freshness);
            const offlineSinceMs = await options.offlineSince?.();
            const resolution =
              freshness.status === "stale" ||
              isBeforeOffline(freshness, offlineSinceMs)
                ? ("stale" as const)
                : ("resolved" as const);
            return {
              ref: matched.ref,
              recordedAt: occurredAt ?? clock(),
              ...(occurredAt === undefined ? {} : { occurredAt }),
              claimOrigin,
              completeness: "complete",
              resolution,
            };
          },
        };
  const evidence = createLearningEvidenceBridge({
    readers: [
      memoryReader,
      cognitiveReader,
      ...(worldObservationReader === undefined ? [] : [worldObservationReader]),
    ],
    scope: options.scope,
    clock,
  });
  const sessionBinding =
    options.scope.type === "session"
      ? { sessionId: options.scope.sessionId }
      : {};
  const learningTools = createLearningTools({
    service: learningService,
    evidence,
    ...sessionBinding,
  });
  const memoryTools = createMemoryTools({
    provider: memory,
    scope: options.scope,
    actorId: options.profileId,
    ...sessionBinding,
    clock,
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
    resolveInputs: async ({ moduleIds, signal }) => {
      const selected = new Map<string, unknown>();
      const retrievedRefs: ResourceRef[] = [];
      const missing: string[] = [];
      let truncatedEconomics = false;
      let truncatedEnvironment = false;
      for (const moduleId of moduleIds) {
        if (states.has(moduleId)) {
          selected.set(moduleId, states.get(moduleId));
        } else if (moduleId === "economics" && worldProvider !== undefined) {
          const liveEconomics = await deriveLiveEconomicState(
            worldProvider,
            {
              adapterId: options.environment.adapterId,
              worldId: options.world.worldId,
              generation: options.world.generation,
            },
            options.scope,
            clock,
            await options.offlineSince?.(),
            signal
          );
          if (liveEconomics !== undefined) {
            selected.set(moduleId, liveEconomics.state);
            retrievedRefs.push(...liveEconomics.retrievedRefs);
            if (liveEconomics.truncated) {
              truncatedEconomics = true;
            }
          } else {
            missing.push(moduleId);
          }
        } else if (moduleId === "environment" && worldProvider !== undefined) {
          const liveEnvironment = await deriveLiveEnvironmentState(
            worldProvider,
            {
              adapterId: options.environment.adapterId,
              worldId: options.world.worldId,
              generation: options.world.generation,
            },
            options.scope,
            clock,
            signal
          );
          if (liveEnvironment !== undefined) {
            selected.set(moduleId, liveEnvironment.state);
            retrievedRefs.push(...liveEnvironment.retrievedRefs);
            if (liveEnvironment.truncated) {
              truncatedEnvironment = true;
            }
          } else {
            missing.push(moduleId);
          }
        } else {
          missing.push(moduleId);
        }
      }
      const anyTruncated = truncatedEconomics || truncatedEnvironment;
      const issues = [
        ...missing.map((moduleId) => ({
          providerId: moduleId,
          code: "state_not_supplied",
          retryable: false,
          message: `no trusted state was supplied for module ${moduleId}`,
        })),
        ...(truncatedEconomics
          ? [
              {
                providerId: "economics",
                code: "world_facts_truncated",
                retryable: false,
                message:
                  "world model current-state page was truncated; derived economic holdings may be partial",
              },
            ]
          : []),
        ...(truncatedEnvironment
          ? [
              {
                providerId: "environment",
                code: "world_facts_truncated",
                retryable: false,
                message:
                  "world model current-state page was truncated; derived observed facilities may be partial",
              },
            ]
          : []),
      ];
      const diagnostics =
        issues.length === 0
          ? emptyDiagnostics()
          : {
              ...emptyDiagnostics(),
              completeness: "partial" as const,
              ...(anyTruncated ? { truncated: true } : {}),
              notQueriedProviderIds: missing,
              issues,
            };
      return { states: selected, retrievedRefs, diagnostics };
    },
    clock,
  });
  const cognitiveTools = createCognitiveTools({
    port: analysisPort,
    ...sessionBinding,
  });
  const cognitiveDir = join(
    options.dataDir,
    "profiles",
    profileId,
    "cognitive",
    partition
  );
  const blueprintStore = createDirectorySpatialBlueprintStore(
    join(cognitiveDir, "blueprints"),
    {
      ...(options.blueprintDesigner?.domainSpec?.codec === undefined
        ? {}
        : { codec: options.blueprintDesigner.domainSpec.codec }),
      legacyFilePath: join(cognitiveDir, "spatial-blueprints.json"),
    }
  );
  let activeBlueprints: readonly SpatialBlueprintRecord[] = [];
  let hasLiveBlueprintUpdate = false;
  void blueprintStore
    .list()
    .then((records) => {
      if (!hasLiveBlueprintUpdate) {
        activeBlueprints = records;
      }
    })
    .catch(() => undefined);
  const readObservedRegion =
    spatialBlueprintReader === undefined
      ? undefined
      : async (
          bounds: SpatialBlueprintBounds,
          signal?: AbortSignal
        ): Promise<readonly SpatialBlueprintObservedCell[]> => {
          const { resolveContext, limits } = spatialBlueprintReader;
          const { bridge, scope: spatialScope } = resolveContext();
          const snapshot = await bridge.readWindow(
            {
              scope: spatialScope,
              target: {
                kind: "metric-window",
                bounds: {
                  kind: "bounds-3d",
                  frameRef: spatialScope.frameRef,
                  min: [bounds.min.x - 1, bounds.min.y - 1, bounds.min.z - 1],
                  max: [bounds.max.x + 1, bounds.max.y + 1, bounds.max.z + 1],
                },
              },
              fields: ["occupancy", "material"],
              limits: deriveSpatialReadLimits(limits),
            },
            {
              scope: options.scope,
              spatialScope,
              ...(signal === undefined ? {} : { signal }),
            }
          );
          const observed: SpatialBlueprintObservedCell[] = [];
          for (const element of snapshot.snapshot.elements) {
            if (element.coordinates.length < 3) continue;
            const x = element.coordinates[0]!;
            const y = element.coordinates[1]!;
            const z = element.coordinates[2]!;
            if (element.state === "empty") {
              observed.push({
                x,
                y,
                z,
                status: "observed",
                actual: "empty",
                empty: true,
              });
            } else if (element.state === "occupied") {
              observed.push({
                x,
                y,
                z,
                status: "observed",
                actual: element.material ?? null,
                empty: false,
              });
            } else if (element.state === "partial") {
              observed.push({
                x,
                y,
                z,
                status: "stale",
                actual: element.material ?? null,
                empty: false,
              });
            }
          }
          return observed;
        };
  const designJobStore = createFileBlueprintDesignJobStore(
    join(
      options.dataDir,
      "profiles",
      profileId,
      "cognitive",
      partition,
      "blueprint-design-jobs.json"
    )
  );
  let activeDesignJobs: readonly BlueprintDesignJobRecord[] = [];
  let hasLiveDesignJobUpdate = false;
  void designJobStore
    .list()
    .then((jobs) => {
      if (!hasLiveDesignJobUpdate) {
        activeDesignJobs = jobs;
      }
    })
    .catch(() => undefined);
  const onBlueprintChanged = (records: readonly SpatialBlueprintRecord[]) => {
    hasLiveBlueprintUpdate = true;
    activeBlueprints = records;
  };
  const onDesignJobChanged = (jobs: readonly BlueprintDesignJobRecord[]) => {
    hasLiveDesignJobUpdate = true;
    activeDesignJobs = jobs;
  };
  const blueprintTools = [
    ...createBlueprintTools({
      store: blueprintStore,
      clock,
      onChanged: onBlueprintChanged,
      ...(readObservedRegion === undefined ? {} : { readObservedRegion }),
    }),
    ...(options.blueprintDesigner === undefined
      ? []
      : [
          createBlueprintDesignTool({
            store: blueprintStore,
            jobStore: designJobStore,
            model: options.blueprintDesigner.model,
            modelName: options.blueprintDesigner.modelName,
            ...(options.blueprintDesigner.domainSpec === undefined
              ? {}
              : { domainSpec: options.blueprintDesigner.domainSpec }),
            ...(readObservedRegion === undefined ? {} : { readObservedRegion }),
            clock,
            onChanged: onBlueprintChanged,
            onJobChanged: onDesignJobChanged,
          }),
        ]),
  ];

  return {
    contextPorts,
    providers,
    tools: [...cognitiveTools, ...memoryTools, ...blueprintTools, ...learningTools],
    cognitiveStore,
    memoryProvider: memory,
    knowledgeProvider: knowledge,
    ...(worldProvider === undefined ? {} : { worldProvider }),
    evidence,
    readActiveBlueprints: () => activeBlueprints,
    readBlueprintDesignJobs: () => activeDesignJobs,
  };
}

export function createFileBlueprintDesignJobStore(
  filePath: string
): BlueprintDesignJobStore {
  let cache: Map<string, BlueprintDesignJobRecord> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = async (): Promise<Map<string, BlueprintDesignJobRecord>> => {
    if (cache !== null) {
      return cache;
    }
    const raw = await readJsonFile(filePath);
    const map = new Map<string, BlueprintDesignJobRecord>();
    if (raw !== undefined) {
      if (
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw) ||
        !("jobs" in raw) ||
        !Array.isArray((raw as { jobs?: unknown }).jobs)
      ) {
        throw new Error(
          "corrupt blueprint design job store: expected an object with a jobs array"
        );
      }
      const jobs = (raw as { jobs: unknown[] }).jobs;
      for (let index = 0; index < jobs.length; index += 1) {
        const parsed = parseBlueprintDesignJobRecord(
          jobs[index],
          `jobs[${index}]`
        );
        map.set(parsed.jobId, parsed);
      }
    }
    cache = map;
    return map;
  };

  const serializeMutation = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work);
    writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const persist = async (
    nextMap: Map<string, BlueprintDesignJobRecord>
  ): Promise<void> => {
    const sorted = [...nextMap.values()]
      .sort(
        (left, right) =>
          right.updatedAt - left.updatedAt || right.startedAt - left.startedAt
      )
      .slice(0, 32);
    await writeJsonAtomic(filePath, {
      version: 1,
      jobs: sorted,
    });
  };

  return {
    async get(jobId) {
      await writeChain;
      const map = await load();
      return map.get(jobId) ?? null;
    },
    async list() {
      await writeChain;
      const map = await load();
      return [...map.values()].sort(
        (left, right) =>
          right.updatedAt - left.updatedAt || right.startedAt - left.startedAt
      );
    },
    save(record) {
      return serializeMutation(async () => {
        const map = await load();
        const nextMap = new Map(map);
        nextMap.set(record.jobId, record);
        await persist(nextMap);
        cache = nextMap;
      });
    },
  };
}

export function createFileSpatialBlueprintStore(
  filePath: string
): SpatialBlueprintStore {
  let cache: Map<string, SpatialBlueprintRecord> | null = null;
  let writeChain: Promise<void> = Promise.resolve();

  const load = async (): Promise<Map<string, SpatialBlueprintRecord>> => {
    if (cache !== null) {
      return cache;
    }
    const raw = await readJsonFile(filePath);
    const map = new Map<string, SpatialBlueprintRecord>();
    if (raw !== undefined) {
      if (
        typeof raw !== "object" ||
        raw === null ||
        Array.isArray(raw) ||
        !("records" in raw) ||
        !Array.isArray((raw as { records?: unknown }).records)
      ) {
        throw new Error(
          "corrupt spatial blueprint store: expected an object with a records array"
        );
      }
      const records = (raw as { records: unknown[] }).records;
      for (let index = 0; index < records.length; index += 1) {
        const parsed = parseSpatialBlueprintRecord(
          records[index],
          `records[${index}]`
        );
        map.set(parsed.blueprintId, parsed);
      }
    }
    cache = map;
    return map;
  };

  const serializeMutation = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work);
    writeChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };

  const persist = async (
    nextMap: Map<string, SpatialBlueprintRecord>
  ): Promise<void> => {
    const payload = {
      version: 1,
      records: [...nextMap.values()].sort((left, right) =>
        left.blueprintId.localeCompare(right.blueprintId)
      ),
    };
    await writeJsonAtomic(filePath, payload);
  };

  return {
    async get(blueprintId) {
      await writeChain;
      const map = await load();
      return map.get(blueprintId) ?? null;
    },
    async list() {
      await writeChain;
      const map = await load();
      return [...map.values()].sort((left, right) =>
        left.blueprintId.localeCompare(right.blueprintId)
      );
    },
    save(record) {
      return serializeMutation(async () => {
        const map = await load();
        const nextMap = new Map(map);
        nextMap.set(record.blueprintId, record);
        // Persist before committing to the in-memory cache so a failed disk
        // write never causes cache/disk divergence.
        await persist(nextMap);
        cache = nextMap;
      });
    },
    delete(blueprintId) {
      return serializeMutation(async () => {
        const map = await load();
        if (!map.has(blueprintId)) {
          return false;
        }
        const nextMap = new Map(map);
        nextMap.delete(blueprintId);
        await persist(nextMap);
        cache = nextMap;
        return true;
      });
    },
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

const RESOURCE_COLLECTION_KEYS = new Set([
  "items",
  "slots",
  "inventory",
  "resources",
  "assets",
  "counts",
  "stock",
  "holdings",
]);

function extractCountMap(
  record: Record<string, unknown>
): Array<{ readonly resourceId: string; readonly count: number }> {
  const out: Array<{ readonly resourceId: string; readonly count: number }> = [];
  for (const [assetId, rawCount] of Object.entries(record)) {
    if (
      assetId.length > 0 &&
      typeof rawCount === "number" &&
      Number.isFinite(rawCount) &&
      rawCount >= 0
    ) {
      out.push({ resourceId: assetId, count: rawCount });
    }
  }
  return out;
}

function extractResourcePairs(
  value: unknown,
  propertyName: string,
  depth = 0
): Array<{ readonly resourceId: string; readonly count: number }> {
  if (depth > 3 || value === null || value === undefined) {
    return [];
  }
  if (Array.isArray(value)) {
    const out: Array<{ readonly resourceId: string; readonly count: number }> = [];
    for (const entry of value) {
      if (typeof entry !== "object" || entry === null) continue;
      const rec = entry as Record<string, unknown>;
      const rawId =
        typeof rec.item === "string"
          ? rec.item
          : typeof rec.name === "string"
            ? rec.name
            : typeof rec.resource === "string"
              ? rec.resource
              : typeof rec.id === "string"
                ? rec.id
                : null;
      const rawCount =
        typeof rec.count === "number"
          ? rec.count
          : typeof rec.quantity === "number"
            ? rec.quantity
            : typeof rec.amount === "number"
              ? rec.amount
              : null;
      if (
        rawId !== null &&
        rawId.length > 0 &&
        rawCount !== null &&
        Number.isFinite(rawCount) &&
        rawCount >= 0
      ) {
        out.push({ resourceId: rawId, count: rawCount });
      }
    }
    return out;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    const out: Array<{ readonly resourceId: string; readonly count: number }> = [];
    for (const [key, child] of Object.entries(rec)) {
      if (RESOURCE_COLLECTION_KEYS.has(key.toLowerCase())) {
        if (
          typeof child === "object" &&
          child !== null &&
          !Array.isArray(child)
        ) {
          out.push(...extractCountMap(child as Record<string, unknown>));
        } else {
          out.push(...extractResourcePairs(child, key, depth + 1));
        }
      }
    }
    if (
      out.length === 0 &&
      RESOURCE_COLLECTION_KEYS.has(propertyName.toLowerCase())
    ) {
      out.push(...extractCountMap(rec));
    }
    return out;
  }
  return [];
}

const MAX_LIVE_WORLD_PAGES = 8;
const LIVE_WORLD_PAGE_LIMIT = 64;

async function readAllCurrentWorldFacts(
  worldProvider: WorldModelProvider,
  world: WorldIdentity,
  scope: ResourceScope,
  signal?: AbortSignal
): Promise<{
  readonly items: readonly Awaited<
    ReturnType<WorldModelProvider["getCurrent"]>
  >["items"][number][];
  readonly truncated: boolean;
}> {
  const items: Awaited<
    ReturnType<WorldModelProvider["getCurrent"]>
  >["items"][number][] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let pageIndex = 0; pageIndex < MAX_LIVE_WORLD_PAGES; pageIndex += 1) {
    const page = await worldProvider.getCurrent(
      {
        world,
        limit: LIVE_WORLD_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
      {
        scope,
        ...(signal === undefined ? {} : { signal }),
      }
    );
    items.push(...page.items);
    const nextCursor = page.nextCursor ?? page.diagnostics.nextCursor;
    if (nextCursor === undefined) {
      truncated = false;
      break;
    }
    cursor = nextCursor;
    truncated = true;
  }
  return { items, truncated };
}

function verifiedAtOf(freshness: Freshness): number | undefined {
  switch (freshness.status) {
    case "current":
    case "recent":
      return freshness.verifiedAt;
    case "stale":
      return freshness.lastVerifiedAt;
    case "historical":
      return freshness.recordedAt;
    case "unknown":
      return undefined;
  }
}

function isBeforeOffline(
  freshness: Freshness,
  offlineSinceMs: number | undefined
): boolean {
  if (offlineSinceMs === undefined) {
    return false;
  }
  const ts = verifiedAtOf(freshness);
  return ts !== undefined && ts < offlineSinceMs;
}

/**
 * Derives a game-agnostic EconomicCognitionState snapshot from observed
 * countable resource facts in the World Model (both avatar inventory and
 * located container objects). Stale or pre-offline entity facts remain
 * excluded; stale or pre-offline located container objects are kept separately
 * as remembered/unverified (`estimated`) so storage holdings do not disappear
 * between visits or across restarts. Returns undefined when no observed
 * resource counts exist so games without inventory semantics keep reporting
 * `state_not_supplied` honestly. `accessible` is never fabricated from raw
 * observation.
 */
async function deriveLiveEconomicState(
  worldProvider: WorldModelProvider,
  world: WorldIdentity,
  scope: ResourceScope,
  clock: () => number,
  offlineSinceMs?: number,
  signal?: AbortSignal
): Promise<
  | {
      readonly state: EconomicCognitionState;
      readonly retrievedRefs: readonly ResourceRef[];
      readonly truncated: boolean;
    }
  | undefined
> {
  const result = await readAllCurrentWorldFacts(
    worldProvider,
    world,
    scope,
    signal
  );
  const totals = new Map<
    string,
    {
      carried: number;
      freshStorage: number;
      rememberedStorage: number;
      hasCarried: boolean;
      hasFreshStorage: boolean;
      refs: ResourceRef[];
      freshEvidence: EvidenceRef[];
      rememberedEvidence: EvidenceRef[];
    }
  >();
  const retrievedRefs: ResourceRef[] = [];
  for (const item of result.items) {
    if (item.state.status !== "known") continue;
    if (item.state.origin !== "observed") continue;
    if (item.state.value.type !== "json") continue;
    const isObject = item.subject.kind === "object";
    const payloadRec =
      typeof item.state.value.value === "object" &&
      item.state.value.value !== null &&
      !Array.isArray(item.state.value.value)
        ? (item.state.value.value as Record<string, unknown>)
        : null;
    const preOffline = isBeforeOffline(item.state.freshness, offlineSinceMs);
    const payloadMarksStale =
      isObject &&
      (payloadRec?.stale === true || payloadRec?.fromPriorSession === true);
    const isFreshStatus =
      item.state.freshness.status === "current" ||
      item.state.freshness.status === "recent";
    const isFresh = isFreshStatus && !preOffline && !payloadMarksStale;
    const isRememberedStorage =
      isObject &&
      (item.state.freshness.status === "stale" ||
        (isFreshStatus && (preOffline || payloadMarksStale)));
    if (!isFresh && !isRememberedStorage) {
      continue;
    }
    const pairs = extractResourcePairs(
      item.state.value.value,
      item.property.name
    );
    if (pairs.length === 0) continue;
    retrievedRefs.push(item.ref);
    const refEvidence: EvidenceRef = {
      id: `world:${item.ref.resourceId}`,
      source: item.ref,
      relation: "observed_at",
    };
    for (const pair of pairs) {
      let existing = totals.get(pair.resourceId);
      if (existing === undefined) {
        existing = {
          carried: 0,
          freshStorage: 0,
          rememberedStorage: 0,
          hasCarried: false,
          hasFreshStorage: false,
          refs: [],
          freshEvidence: [],
          rememberedEvidence: [],
        };
        totals.set(pair.resourceId, existing);
      }
      if (isRememberedStorage) {
        existing.rememberedStorage += pair.count;
        if (
          !existing.rememberedEvidence.some((ev) => ev.id === refEvidence.id)
        ) {
          existing.rememberedEvidence.push(refEvidence);
        }
      } else if (isObject) {
        existing.freshStorage += pair.count;
        existing.hasFreshStorage = true;
        if (!existing.freshEvidence.some((ev) => ev.id === refEvidence.id)) {
          existing.freshEvidence.push(refEvidence);
        }
      } else {
        existing.carried += pair.count;
        existing.hasCarried = true;
        if (!existing.freshEvidence.some((ev) => ev.id === refEvidence.id)) {
          existing.freshEvidence.push(refEvidence);
        }
      }
      if (!existing.refs.some((r) => r.resourceId === item.ref.resourceId)) {
        existing.refs.push(item.ref);
      }
    }
  }
  if (totals.size === 0) {
    return undefined;
  }
  const asOf = clock();
  const snapshots: ResourceAssetSnapshot[] = [];
  for (const [resourceId, entry] of totals) {
    const resourceRef: ResourceRef = {
      providerId: worldProvider.identity.providerId,
      resourceType: "world.resource",
      resourceId,
    };
    const hasFresh = entry.freshEvidence.length > 0;
    const hasRemembered = entry.rememberedEvidence.length > 0;
    const freshTotal = entry.carried + entry.freshStorage;
    const allEvidence = [...entry.freshEvidence, ...entry.rememberedEvidence];
    const parts: string[] = [];
    if (entry.carried > 0 || (entry.hasCarried && !entry.hasFreshStorage && !hasRemembered)) {
      parts.push(`${entry.carried} carried`);
    }
    if (entry.freshStorage > 0 || (entry.hasFreshStorage && !entry.hasCarried && !hasRemembered)) {
      parts.push(`${entry.freshStorage} in observed storage`);
    }
    if (hasRemembered) {
      parts.push(
        `${entry.rememberedStorage} in remembered storage (unverified)`
      );
    }
    const breakdown =
      parts.length > 0
        ? `${resourceId}: ${parts.join(", ")}; reserves/commitments not modeled`
        : `${resourceId}: 0 observed; reserves/commitments not modeled`;
    snapshots.push({
      id: `live-econ-${resourceId}`,
      resource: resourceRef,
      ...(hasFresh
        ? {
            observed: {
              status: "known" as const,
              value: freshTotal,
              unit: "count",
              source: "observed" as const,
              evidence: entry.freshEvidence,
            },
          }
        : {}),
      ...(hasRemembered
        ? {
            estimated: {
              status: "known" as const,
              value: entry.rememberedStorage,
              unit: "count",
              source: "estimated" as const,
              evidence: entry.rememberedEvidence,
            },
          }
        : {}),
      unknownReason: breakdown,
      evidence: allEvidence,
      asOf,
      sourceRefs: entry.refs,
    });
  }
  return {
    state: { snapshots },
    retrievedRefs,
    truncated: result.truncated,
  };
}

/**
 * Derives a game-agnostic EnvironmentCognitionState from observed located
 * object facts in the World Model (such as stations or containers in any game).
 * Returns undefined when no located object facts exist so games without
 * facility observations keep reporting `state_not_supplied` honestly.
 */
async function deriveLiveEnvironmentState(
  worldProvider: WorldModelProvider,
  world: WorldIdentity,
  scope: ResourceScope,
  clock: () => number,
  signal?: AbortSignal
): Promise<
  | {
      readonly state: EnvironmentCognitionState;
      readonly retrievedRefs: readonly ResourceRef[];
      readonly truncated: boolean;
    }
  | undefined
> {
  const result = await readAllCurrentWorldFacts(
    worldProvider,
    world,
    scope,
    signal
  );
  const byObject = new Map<
    string,
    {
      readonly objectId: string;
      readonly locationRef: ResourceRef;
      readonly kind: string;
      readonly name: string;
      readonly observedState: FacilityComponent["observedState"];
      readonly evidence: EvidenceRef[];
    }
  >();
  const retrievedRefs: ResourceRef[] = [];
  for (const item of result.items) {
    if (item.state.status !== "known") continue;
    if (item.state.origin !== "observed") continue;
    if (item.subject.kind !== "object" || item.subject.locationRef === undefined) {
      continue;
    }
    const observedState: FacilityComponent["observedState"] =
      item.state.freshness.status === "current" ||
      item.state.freshness.status === "recent"
        ? "present"
        : item.state.freshness.status === "stale"
          ? "stale"
          : "unknown";
    const payload =
      item.state.value.type === "json" &&
      typeof item.state.value.value === "object" &&
      item.state.value.value !== null &&
      !Array.isArray(item.state.value.value)
        ? (item.state.value.value as Record<string, unknown>)
        : null;
    const label =
      (typeof payload?.block === "string" && payload.block.length > 0
        ? payload.block
        : typeof payload?.name === "string" && payload.name.length > 0
          ? payload.name
          : item.property.name);
    retrievedRefs.push(item.ref);
    const refEvidence: EvidenceRef = {
      id: `world:${item.ref.resourceId}`,
      source: item.ref,
      relation: "observed_at",
    };
    const existing = byObject.get(item.subject.objectId);
    if (existing === undefined) {
      byObject.set(item.subject.objectId, {
        objectId: item.subject.objectId,
        locationRef: item.subject.locationRef,
        kind: item.property.name,
        name: `${label} (${item.subject.objectId})`,
        observedState,
        evidence: [refEvidence],
      });
    } else if (
      !existing.evidence.some((entry) => entry.id === refEvidence.id)
    ) {
      existing.evidence.push(refEvidence);
    }
  }
  if (byObject.size === 0) {
    return undefined;
  }
  const asOf = clock();
  const components: FacilityComponent[] = [];
  const allEvidence: EvidenceRef[] = [];
  for (const entry of byObject.values()) {
    components.push({
      id: `obj:${entry.objectId}`,
      kind: entry.kind,
      name: entry.name,
      spatialRefs: [entry.locationRef],
      observedState: entry.observedState,
      evidence: entry.evidence,
    });
    allEvidence.push(...entry.evidence);
  }
  return {
    state: {
      facilityId: "observed-facilities",
      structure: {
        facilityId: "observed-facilities",
        components,
        relations: [],
        unknownComponentKinds: [],
        coverage: {
          status: "partial",
          note: "derived from currently observed located world objects",
        },
        evidence: allEvidence,
        asOf,
      },
    },
    retrievedRefs,
    truncated: result.truncated,
  };
}
