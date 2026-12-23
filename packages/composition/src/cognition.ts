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

import { createAffectCognitionModule, type AffectCognitionState } from "@ludensagent/cognitive-resources/cognition/affect";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";

import {
  DomainProviderError,
  type EvidenceRef,
  type Freshness,
  type ResourceDiagnostics,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  KnowledgeProvider,
  KnowledgeSearchInput,
  KnowledgeSearchResult,
} from "@ludensagent/cognitive-resources/knowledge";
import type {
  MemoryExactRef,
  MemoryProvider,
} from "@ludensagent/cognitive-resources/memory";
import {
  analyzeProjectEconomy,
  analyzeResourceEconomy,
  analyzeStockGap,
  compareEconomicCandidates,
  createCognitiveAssetProvider,
  createCognitiveLearningService,
  createEconomicCognitionModule,
  createEnvironmentCognitionModule,
  createInMemoryCognitiveAssetStore,
  createJsonFileCognitiveAssetStorage,
  createProject,
  createStockPolicy,
  currentStockPolicyRevision,
  DEFAULT_COGNITIVE_BUDGET,
  type CognitiveAssetStore,
  type CognitiveModule,
  type EconomicCognitionState,
  type EconomicResourceCost,
  type EconomicTimeCost,
  type EnvironmentCognitionState,
  type FacilityComponent,
  type ImprovementCandidate,
  type MaintenanceCandidate,
  type ObservedExpenditureBaseline,
  type ResourceAssetSnapshot,
  type ResourceAmountSource,
} from "@ludensagent/cognitive-resources/cognition";
import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  deriveSpatialReadLimits,
  SPATIAL_DEFAULT_LIMITS,
  type SpatialFactsPort,
  type SpatialReadTarget,
  type SpatialRecallConcept,
  type SpatialScope,
  type SpatialWorkLimits,
  type SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial";
import type {
  WorldFreshnessPolicy,
  WorldIdentity,
  WorldModelProvider,
  WorldPropertyValue,
  WorldStateItem,
  WorldStateQuery,
} from "@ludensagent/cognitive-resources/world";
import type {
  AdapterHostInput,
  GameAdapterHost,
} from "@ludensagent/composition/adapter-module";
import type {
  DeploymentStores,
  MemoryPartitionScope,
} from "@ludensagent/composition/stores";
import {
  assertNoCaseCollision,
  assertSafePathSegment,
} from "@ludensagent/composition/stores";
import {
  FACILITY_APRON_WIDTH,
  auditBlueprintIntegrity,
  compileBlueprintCultivationRules,
  compileBlueprintEquivalentMaterialRules,
  compileBlueprintInPlaceTransformations,
  compileBlueprintSubgradeMaterialRules,
  createBlueprintDesignSubagent,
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
  isFacilityApronEligible,
  mapL3SpatialWorldBinding,
  matchesBlueprintSpaceEvidence,
  normalizeBlueprintSpaceId,
  parseBlueprintDesignJobRecord,
  parseSpatialBlueprintRecord,
  summarizeAnchorApronTerrain,
  summarizeBlueprintCultivation,
  summarizeFacilityApronTerrain,
  withBlueprintProgress,
  type BlueprintCultivationSummary,
  type BlueprintDesignDomainSpec,
  type BlueprintDesignJobRecord,
  type BlueprintDesignJobStore,
  type BlueprintToolsOptions,
  type CognitiveEconomicCandidateInput,
  type FacilityApronMaterialCell,
  type FacilityApronPitPatch,
  type L3SpatialEnvironmentIdentity,
  type LearningEvidenceReader,
  type ResolveCognitiveInputsRequest,
  type SpatialBlueprintBounds,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type SpatialCellCoord,
  type ToolHandleStore,
  type WorldSelfSubject,
} from "@ludensagent/core/extensions";
import { createDirectorySpatialBlueprintStore } from "@ludensagent/composition/blueprint-directory-store";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import type { ContextPorts } from "@ludensagent/core/context";
import type { WorkingContextNeed } from "@ludensagent/core/context-state";
import type { ReasoningRequest } from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import type {
  OfflineSinceResolver,
  ResourceProvider,
} from "@ludensagent/core/extensions";
import type { RegisteredTool } from "@ludensagent/core/tools";

export interface CognitionSpatialOptions {
  readonly space: {
    readonly spaceId: string;
    readonly representation: SpatialScope["representation"];
    readonly frameRef: SpatialScope["frameRef"];
  };
  readonly target: SpatialReadTarget;
  /** Adapter-observed space for the current call. */
  readonly resolveSpaceId?: () => string | undefined | Promise<string | undefined>;
  /** Epoch from the same environment observation when the host has no native spatial identity. */
  readonly readSourceEpoch?: () => string;
  /** Optional live target resolver for the bound space. */
  readonly resolveTarget?: (spaceId?: string, sourceEpoch?: string) => SpatialReadTarget;
  readonly readVisitedCells?: (spaceId?: string) => ReadonlyArray<readonly number[]>;
  readonly limits?: SpatialWorkLimits;
  readonly sourceProviderId: string;
  /** Optional declarative domain concepts mapping query terms to generic recall predicates. */
  readonly recallVocabulary?: readonly SpatialRecallConcept[];
  /** Optional occupied material names that cannot support a standing actor. */
  readonly nonStandableMaterials?: readonly string[];
  /** Optional concise factual note surfaced when a spatial query asks about macro blank-region coverage. */
  readonly coverageQueryNote?: string;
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

export interface CognitionObjectSnapshot {
  readonly items: Iterable<WorldStateItem>;
  readonly truncated: boolean;
}

/** Enables session-local snapshot wiring through the runtime's stores dependency. */
export const readCognitionObjectSnapshot = Symbol("readCognitionObjectSnapshot");

export interface CognitionOptions {
  readonly readAffectState?: () => AffectCognitionState | undefined;
  readonly dataDir: string;
  readonly sessionKey?: string;
  readonly profileId: string;
  /** Cognitive asset partition (world/<key>, shared, or session key). */
  readonly partition: string;
  readonly stores: DeploymentStores & {
    readonly [readCognitionObjectSnapshot]?: CognitionOptions["readObjectSnapshot"];
  };
  readonly readObjectSnapshot?: () => CognitionObjectSnapshot | undefined;
  readonly host: GameAdapterHost;
  readonly scope: ResourceScope;
  readonly memoryScope: MemoryPartitionScope;
  readonly world: AdapterHostInput["worldIdentity"];
  readonly environment: L3SpatialEnvironmentIdentity & { readonly dimension?: string };
  readonly knowledgeDomains?: readonly string[];
  readonly spatial?: CognitionSpatialOptions;
  /** Live space identity for hosts that expose region reads without a spatial provider. */
  readonly resolveSpaceId?: NonNullable<CognitionSpatialOptions["resolveSpaceId"]>;
  /** Live actor position and eye height used by blueprint planning when callers omit pose arguments. */
  readonly resolveActorPose?: BlueprintToolsOptions["resolveActorPose"];
  /** Trusted module states supplied by the caller; never inferred here. */
  readonly cognitiveStates?: ReadonlyMap<string, unknown>;
  /** Current Agent-declared requirements, read for economics when no stock targets override them. */
  readonly readActiveWorkspaceNeeds?: () => Promise<readonly WorkingContextNeed[] | undefined>;
  /** Read current project ledger facts for each economics request, overriding any supplied state's baseline. */
  readonly readObservedExpenditureBaseline?: () => ObservedExpenditureBaseline | undefined;
  /**
   * Start of the Session's most recent offline interval, resolved per read.
   * World facts verified before it are projected as stale.
   */
  readonly offlineSince?: OfflineSinceResolver;
  /**
   * Adapter-declared owner of carried holdings, also prioritized on the first
   * page of unfiltered `world__status` queries.
   */
  readonly selfSubject?: WorldSelfSubject;
  /** Optional World freshness policy override; defaults to `DEFAULT_WORLD_FRESHNESS_POLICY`. */
  readonly worldFreshnessPolicy?: WorldFreshnessPolicy;
  /**
   * When false, disables the spatial blueprint store, design job store,
   * patrol hooks, and `blueprint__plan`/`blueprint__design` tools completely.
   * Defaults to true for direct cognition callers; `createSessionRuntime`
   * always passes the adapter's resolved blueprint capability explicitly.
   */
  readonly blueprintsEnabled?: boolean;
  /**
   * Optional isolated L5 blueprint-design subagent configuration. When supplied
   * and `blueprintsEnabled !== false`, exposes `blueprint__design` using the
   * adapter's optional `domainSpec` and the same trusted spatial observer +
   * blueprint store as `blueprint__plan`.
   */
  readonly blueprintDesigner?: {
    readonly model: ModelProvider;
    readonly modelName: string;
    readonly reasoning?: ReasoningRequest;
    /** Overrides reasoning on the first attempt of a fresh draft only. */
    readonly initialReasoning?: ReasoningRequest;
    readonly domainSpec?: BlueprintDesignDomainSpec;
    readonly maxDurationMs?: number;
    readonly onJobCompleted?: (record: BlueprintDesignJobRecord, blueprint?: SpatialBlueprintRecord) => void;
  };
  /** Optional finite page cap override for live object-projection scans. */
  readonly maxLiveWorldPages?: number;
  /** Optional Session handle bridge shared with `resource__query` for `memory__record`/`memory__retire` and auto-recalled memory handles. */
  readonly handles?: Pick<ToolHandleStore, "resolveDocumentRef"> & {
    projectDocumentRef?(ref: Parameters<ToolHandleStore["projectDocumentRef"]>[0]): string | undefined;
  };
  readonly resolveActiveStageId?: () => Promise<string | undefined> | string | undefined;
  readonly clock?: () => number;
}

export interface BlueprintIntegrityAlert {
  readonly blueprintId: string;
  readonly title: string;
  readonly spaceId?: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly baselineSolidCount: number;
  readonly breachedSolidCount: number;
  readonly integrityRatio: number;
  readonly missingByMaterial: Readonly<Record<string, number>>;
  readonly obstructedEmptyCount?: number;
  readonly obstructedByMaterial?: Readonly<Record<string, number>>;
  readonly sampleCoords: readonly SpatialCellCoord[];
  readonly detectedAt: number;
}

export interface FacilityApronReport {
  readonly blueprintId: string;
  readonly title: string;
  readonly spaceId?: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly apronWidth: number;
  readonly pitCount: number;
  readonly pillarCount: number;
  readonly floatingRemnantCount: number;
  readonly pitSampleCoords: readonly SpatialCellCoord[];
  readonly pillarSampleCoords: readonly FacilityApronMaterialCell[];
  readonly floatingSampleCoords: readonly FacilityApronMaterialCell[];
  readonly priorityPatch?: FacilityApronPitPatch;
  readonly patches?: readonly FacilityApronPitPatch[];
  readonly detectedAt: number;
}

export interface BlueprintCultivationReport extends Omit<BlueprintCultivationSummary, "bareCoords"> {
  readonly blueprintId: string;
  readonly title: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly spaceId?: string;
  readonly bareSampleCoords: readonly SpatialCellCoord[];
  /** Retained bare substrate coordinates within reach of the supplied actor position. */
  readonly reachableBareCount: number;
  readonly detectedAt: number;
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
  readonly readActiveBlueprints: (filter?: {
    readonly spaceId?: string;
    readonly actorPosition?: SpatialCellCoord;
  }) => readonly SpatialBlueprintRecord[];
  readonly readBlueprintIntegrityAlerts: (filter?: {
    readonly spaceId?: string;
    readonly actorPosition?: SpatialCellCoord;
  }) => readonly BlueprintIntegrityAlert[];
  readonly readFacilityApronReports: (filter?: {
    readonly spaceId?: string;
    readonly actorPosition?: SpatialCellCoord;
  }) => readonly FacilityApronReport[];
  readonly readBlueprintCultivationReports: (filter?: {
    readonly spaceId?: string;
    readonly actorPosition?: SpatialCellCoord;
  }) => readonly BlueprintCultivationReport[];
  readonly patrolCompletedBlueprints: (options?: {
    readonly force?: boolean;
    readonly signal?: AbortSignal;
    readonly anchors?: readonly {
      readonly anchorId: string;
      readonly label: string;
      readonly coord: SpatialCellCoord;
      readonly spaceId?: string;
    }[];
  }) => Promise<readonly BlueprintIntegrityAlert[]>;
  /** Mark cached completed-blueprint patrol reports stale so the next patrol/run refreshes immediately. */
  readonly invalidateBlueprintPatrol: () => void;
  /** True when a prior world-mutating action invalidated cached patrol reports and no newer patrol has completed. */
  readonly needsBlueprintPatrolRefresh: () => boolean;
  /** Synchronous snapshot of tracked blueprint-design subagent jobs for ephemeral tail projection. */
  readonly readBlueprintDesignJobs: () => readonly BlueprintDesignJobRecord[];
  disposeBlueprintDesigner(): Promise<void>;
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
    ...(options.handles === undefined ? {} : { handles: options.handles }),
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
    const worldSessionKey =
      options.sessionKey ??
      (options.memoryScope.kind === "session"
        ? options.memoryScope.sessionKey
        : undefined);
    worldProvider = options.stores.openWorldProvider(
      options.world.worldKey,
      {
        ...(worldSessionKey === undefined
          ? {}
          : { sessionKey: worldSessionKey }),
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
        readonly resolveContext: (liveSpaceId?: string) => {
          readonly bridge: ReturnType<typeof createSpatialFactsBridge>;
          readonly scope: SpatialScope;
        };
        readonly limits: SpatialWorkLimits;
      }
    | undefined;
  if (options.spatial !== undefined && options.host.spatialFacts !== undefined) {
    const spatial = options.spatial;
    const initialBinding =
      spatial.binding ??
      mapL3SpatialWorldBinding(options.environment, {
        sourceProviderId: spatial.sourceProviderId,
        allowDefaultGeneration: true,
      });
    const bind = (
      port: SpatialFactsPort,
      scope: SpatialScope,
      binding: SpatialWorldBinding,
    ) => {
      const bridge = createSpatialFactsBridge({ port, binding, clock });
      const provider = createSpatialCognitionProvider({ facts: bridge, clock });
      return { port, scope, bridge, provider };
    };
    let cached = bind(
      options.host.spatialFacts,
      spatialTargetScope(options.environment, spatial),
      initialBinding,
    );
    const resolveContext = (liveSpaceId?: string) => {
      const livePort = options.host.spatialFacts;
      if (livePort === undefined) {
        throw new DomainProviderError(
          "provider_unavailable",
          "spatial facts port is unavailable",
          { retryable: true },
        );
      }
      const observed = liveSpaceId?.trim();
      const spaceId = observed && observed !== "unknown" ? observed : cached.scope.spaceId;
      const live = options.host.readSpatialIdentity?.(spaceId);
      const binding = live?.binding ?? {
        ...cached.bridge.binding,
        sourceEpoch: spatial.readSourceEpoch?.() ?? cached.bridge.binding.sourceEpoch,
      };
      const scope = live?.scope ?? { ...cached.scope, spaceId, sourceEpoch: binding.sourceEpoch };
      if (
        livePort !== cached.port ||
        binding.sourceEpoch !== cached.bridge.binding.sourceEpoch ||
        binding.environmentBindingId !== cached.bridge.binding.environmentBindingId ||
        binding.environmentRevision !== cached.bridge.binding.environmentRevision ||
        scope.spaceId !== cached.scope.spaceId
      ) {
        cached = bind(livePort, scope, binding);
      } else {
        cached.scope = scope;
      }
      return cached;
    };
    const limits = spatial.limits ?? SPATIAL_DEFAULT_LIMITS;
    spatialBlueprintReader = { resolveContext, limits };
    providers.push(
      createSpatialResourceProvider({
        provider: cached.provider,
        scope: cached.scope,
        resourceScope: options.scope,
        target: spatial.target,
        ...(spatial.recallVocabulary === undefined ? {} : { recallVocabulary: spatial.recallVocabulary }),
        ...(spatial.nonStandableMaterials === undefined
          ? {}
          : { nonStandableMaterials: spatial.nonStandableMaterials }),
        ...(spatial.coverageQueryNote === undefined
          ? {}
          : { coverageQueryNote: spatial.coverageQueryNote }),
        ...(spatial.readVisitedCells === undefined ? {} : { visitedCells: spatial.readVisitedCells(cached.scope.spaceId) }),
        resolveContext: async () => {
          const { bridge, provider, scope } = resolveContext(await spatial.resolveSpaceId?.());
          return {
            provider,
            scope,
            facts: bridge,
            target: spatial.resolveTarget?.(scope.spaceId, scope.sourceEpoch) ?? spatial.target,
            ...(spatial.readVisitedCells === undefined ? {} : { visitedCells: spatial.readVisitedCells(scope.spaceId) }),
          };
        },
        limits,
        clock,
      })
    );
  }

  let cognitiveDir: string;
  if (options.memoryScope.kind === "session") {
    const sessionKey = assertSafePathSegment(
      options.memoryScope.sessionKey,
      "sessionKey"
    );
    assertNoCaseCollision(
      join(options.dataDir, "sessions"),
      sessionKey,
      "sessionKey"
    );
    cognitiveDir = join(options.dataDir, "sessions", sessionKey, "cognitive");
  } else {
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
    cognitiveDir = join(
      options.dataDir,
      "profiles",
      profileId,
      "cognitive",
      partition
    );
  }
  const storage = createJsonFileCognitiveAssetStorage({
    path: join(cognitiveDir, "assets.json"),
    providerId: "cognitive:json",
    clock,
  });
  const savedAssets = storage.load();
  const assetStore = createInMemoryCognitiveAssetStore({
    providerId: storage.providerId, snapshot: savedAssets?.snapshot, clock,
  });
  // Evidence timestamps identify the first recording of a resource across its revisions.
  const firstRecording = new Map<string, ResourceRef>();
  const recordingKey = (ref: ResourceRef) => JSON.stringify([ref.resourceType, ref.resourceId]);
  const rememberRecording = (ref: ResourceRef) => {
    const key = recordingKey(ref);
    if (!firstRecording.has(key)) firstRecording.set(key, ref);
    return ref;
  };
  for (const { ref } of savedAssets?.snapshot.snapshots ?? []) rememberRecording(ref);
  const cognitiveStore: CognitiveAssetStore = {
    ...assetStore,
    put: (asset) => rememberRecording(assetStore.put(asset)),
  };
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
      const firstRef = firstRecording.get(recordingKey(ref));
      if (firstRef === undefined) return null;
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
      const stored = cognitiveStore.get(firstRef, undefined, ref.resourceType === "learning-record" ? context.scope : undefined);
      if (stored?.storedAt === undefined) return null;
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
            const current = await readCurrentWorldFacts(
              worldProvider,
              { world: worldIdentity },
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
    ...(options.handles === undefined ? {} : { handles: options.handles }),
    ...(options.resolveActiveStageId === undefined
      ? {}
      : { resolveActiveStageId: options.resolveActiveStageId }),
    clock,
  });

  const blueprintsEnabled = options.blueprintsEnabled !== false;
  const resolveSpaceId = options.spatial?.resolveSpaceId ?? options.resolveSpaceId;
  let readBlueprintIntegrityAlerts: CognitionLayer["readBlueprintIntegrityAlerts"] = () => [];
  let readFacilityApronReports: CognitionLayer["readFacilityApronReports"] = () => [];
  let readBlueprintCultivationReports: CognitionLayer["readBlueprintCultivationReports"] = () => [];

  const states = options.cognitiveStates ?? new Map<string, unknown>();
  const analysisPort = createCognitiveAnalysisPort({
    scope: options.scope,
    moduleFactories: new Map([
      ...(options.readAffectState === undefined ? [] : [
        ["affect", (state: unknown) => createAffectCognitionModule({
          readState: () => state as AffectCognitionState | undefined,
        })] as const,
      ]),
      ["economics", (state: unknown) => economicModuleForRequest(state as RequestEconomicState | undefined)],
      [
        "environment",
        (state: unknown) =>
          createEnvironmentCognitionModule({
            readState: () =>
              state as EnvironmentCognitionState | undefined,
          }),
      ],
    ]),
    resolveInputs: async (request) => {
      const { moduleIds, signal } = request;
      const selected = new Map<string, unknown>();
      let holdingRefs: readonly ResourceRef[] = [];
      let priorityRefs: readonly ResourceRef[] = [];
      let facilityRefs: readonly ResourceRef[] = [];
      let truncatedEconomics = false;
      let candidateDetailsTruncated = false;
      let candidateComparisonOmitted = false;
      let holdingReferencesTruncated = false;
      let holdingSnapshotsTruncated: { total: number; kept: number } | undefined;
      let truncatedEnvironment = false;
      let componentsTruncated = false;
      for (const moduleId of moduleIds) {
        if (moduleId === "affect" && options.readAffectState) {
          selected.set(moduleId, options.readAffectState());
        } else if (states.has(moduleId) && (moduleId !== "environment" ||
          (readBlueprintIntegrityAlerts().length === 0 &&
            readFacilityApronReports().length === 0 &&
            readBlueprintCultivationReports().length === 0))) {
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
            options.selfSubject,
            await options.offlineSince?.(),
            signal,
            options.maxLiveWorldPages,
            (options.readObjectSnapshot ?? options.stores[readCognitionObjectSnapshot])?.()
          );
          truncatedEconomics = liveEconomics.truncated;
          holdingReferencesTruncated = liveEconomics.referencesTruncated;
          if (liveEconomics.state.snapshots.length > 0) {
            selected.set(moduleId, liveEconomics.state);
            holdingRefs = liveEconomics.retrievedRefs;
          }
        } else if (moduleId === "environment") {
          const spaceId =
            readFacilityApronReports().length === 0 && readBlueprintCultivationReports().length === 0
              ? undefined
              : await resolveSpaceId?.();
          const liveEnvironment = await deriveLiveEnvironmentState(
            worldProvider,
            {
              adapterId: options.environment.adapterId,
              worldId: options.world.worldId,
              generation: options.world.generation,
            },
            options.scope,
            clock,
            readBlueprintIntegrityAlerts(),
            readFacilityApronReports(spaceId === undefined ? undefined : { spaceId }),
            readBlueprintCultivationReports(spaceId === undefined ? undefined : { spaceId }),
            signal,
            options.maxLiveWorldPages,
            (options.readObjectSnapshot ?? options.stores[readCognitionObjectSnapshot])?.()
          );
          facilityRefs = liveEnvironment.retrievedRefs;
          truncatedEnvironment = liveEnvironment.truncated;
          componentsTruncated = liveEnvironment.componentsTruncated;
          if (liveEnvironment.state !== undefined) {
            const supplied = states.get(moduleId) as EnvironmentCognitionState | undefined;
            selected.set(moduleId, { ...supplied, ...liveEnvironment.state });
          } else if (states.has(moduleId)) {
            selected.set(moduleId, states.get(moduleId));
          }
        }
      }
      if (moduleIds.includes("economics")) {
        const base = selected.get("economics") as EconomicCognitionState | undefined;
        const observedExpenditureBaseline = options.readObservedExpenditureBaseline?.();
        const needs = request.stockTargets === undefined && base?.project === undefined
          ? await options.readActiveWorkspaceNeeds?.()
          : undefined;
        if (base !== undefined || observedExpenditureBaseline !== undefined ||
          request.stockTargets !== undefined || request.candidates !== undefined || needs?.length) {
          const resolved = economicStateForRequest(
            { snapshots: [], ...base, ...(options.readObservedExpenditureBaseline && { observedExpenditureBaseline }) },
            request, needs, worldProvider?.identity.providerId, options.scope, clock(), holdingRefs.length > 0,
          );
          const { state, requestedEvidence, referencesTruncated } = resolved;
          candidateDetailsTruncated = resolved.candidateDetailsTruncated;
          candidateComparisonOmitted = resolved.candidateComparisonOmitted;
          selected.set("economics", state);
          holdingReferencesTruncated ||= referencesTruncated;
          if (holdingRefs.length > 0) priorityRefs = requestedEvidence.map((ref) => ref.source);
          if (base !== undefined && base.snapshots.length > state.snapshots.length) {
            holdingSnapshotsTruncated = { total: base.snapshots.length, kept: state.snapshots.length };
          }
        }
      }
      // All live refs belong to this call's World provider and current-state projection.
      const trace = new Map<string, ResourceRef>();
      let traceBytes = 2;
      for (const ref of [...priorityRefs, ...facilityRefs, ...holdingRefs]) {
        if (trace.size === MAX_LIVE_TRACE_REFS) break;
        if (trace.has(ref.resourceId)) continue;
        const size = serializedBytes(ref) + 1;
        if (traceBytes + size > MAX_LIVE_TRACE_BYTES) continue;
        trace.set(ref.resourceId, ref);
        traceBytes += size;
      }
      holdingReferencesTruncated ||= [...priorityRefs, ...holdingRefs].some((ref) => !trace.has(ref.resourceId));
      componentsTruncated ||= facilityRefs.some((ref) => !trace.has(ref.resourceId));
      const missing = moduleIds.filter((id) => !selected.has(id));
      const anyTruncated = candidateDetailsTruncated || truncatedEconomics || truncatedEnvironment || holdingReferencesTruncated ||
        holdingSnapshotsTruncated !== undefined || componentsTruncated;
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
                  "a world fact scan reached its limit; holdings use the available self and object facts",
              },
            ]
          : []),
        ...(candidateDetailsTruncated ? [{
          providerId: "economics", code: "candidate_details_truncated", retryable: false,
          message: "Candidate detail lists exceeded the response budget cap; showing bounded summaries.",
        }] : []),
        ...(candidateComparisonOmitted ? [{
          providerId: "economics", code: "candidate_comparison_omitted", retryable: false,
          message: "The comparison exceeded the response budget even after compacting text. Request fewer candidates or resources.",
        }] : []),
        ...(holdingReferencesTruncated ? [{
          providerId: "economics", code: "holding_references_truncated", retryable: false,
          message: "Quantities include every recognized holding in the facts read. The analysis shows a bounded sample of their references.",
        }] : []),
        ...(holdingSnapshotsTruncated === undefined ? [] : [{
          providerId: "economics", code: "holding_snapshots_truncated", retryable: false,
          message: `Recognized ${holdingSnapshotsTruncated.total} resource holdings; itemized output is bounded to ${holdingSnapshotsTruncated.kept} priority holdings (pass stockTargets to inspect specific resources).`,
        }]),
        ...(componentsTruncated ? [{
          providerId: "environment", code: "facility_components_truncated", retryable: false,
          message: "Observed facility components or references exceeded the response budget cap; showing a bounded sample.",
        }] : []),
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
      return { states: selected, retrievedRefs: [...trace.values()], diagnostics };
    },
    clock,
  });
  const cognitiveTools = createCognitiveTools({
    port: {
      scope: analysisPort.scope,
      async analyze(request) {
        const analysis = await analysisPort.analyze(request);
        // The port exposes input-resolution diagnostics separately from module diagnostics.
        if (analysis.operation !== "evaluate") return analysis;
        const sampled = analysis.result.diagnostics.issues.filter((issue) => issue.providerId === "economics" &&
          ["holding_snapshots_truncated", "candidate_details_truncated", "candidate_comparison_omitted"].includes(issue.code));
        if (!sampled.length) return analysis;
        return { ...analysis, diagnostics: {
          ...analysis.diagnostics, completeness: "partial", truncated: true,
          issues: [...analysis.diagnostics.issues.filter((issue) => !sampled.some((entry) => entry.code === issue.code)), ...sampled],
        } };
      },
    },
    ...sessionBinding,
  });
  if (!blueprintsEnabled) {
    return {
      contextPorts,
      providers,
      tools: [...cognitiveTools, ...memoryTools, ...learningTools],
      cognitiveStore,
      memoryProvider: memory,
      knowledgeProvider: knowledge,
      ...(worldProvider === undefined ? {} : { worldProvider }),
      evidence,
      readActiveBlueprints: () => [],
      readBlueprintIntegrityAlerts,
      readFacilityApronReports,
      readBlueprintCultivationReports,
      patrolCompletedBlueprints: async () => [],
      invalidateBlueprintPatrol: () => undefined,
      needsBlueprintPatrolRefresh: () => false,
      readBlueprintDesignJobs: () => [],
      disposeBlueprintDesigner: () => Promise.resolve(),
    };
  }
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
  const initialBlueprints = blueprintStore.list().then((records) => {
    if (!hasLiveBlueprintUpdate) activeBlueprints = records;
  });
  void initialBlueprints.catch(() => undefined);
  const progressFingerprint = (progress: SpatialBlueprintRecord["progress"]): string | undefined =>
    progress === undefined
      ? undefined
      : `${progress.updatedAt}:${progress.matchedCells}:${progress.missingCells}:${progress.misplacedCells}:${progress.unobservedCells}:${progress.statusReason ?? ""}`;
  const integrityAlerts = new Map<string, {
    readonly alert: BlueprintIntegrityAlert;
    readonly breachedCells: ReturnType<typeof auditBlueprintIntegrity>["breachedCells"];
    readonly obstructedEmptyCells: NonNullable<ReturnType<typeof auditBlueprintIntegrity>["obstructedEmptyCells"]>;
    readonly revision: number;
    readonly auditedAt: number;
    readonly sourceProgressUpdatedAt?: number;
    readonly sourceProgressFingerprint?: string;
  }>();
  const BLUEPRINT_PROXIMITY_HORIZONTAL_LIMIT = 32;
  const BLUEPRINT_PROXIMITY_VERTICAL_LIMIT = 16;
  const boundsDistanceToActor = (
    { min, max }: SpatialBlueprintBounds,
    pos: SpatialCellCoord,
  ) => ({
    horizontal: Math.hypot(
      Math.max(min.x - pos.x, 0, pos.x - max.x),
      Math.max(min.z - pos.z, 0, pos.z - max.z),
    ),
    vertical: Math.max(min.y - pos.y, 0, pos.y - max.y),
  });
  const readActiveBlueprints: CognitionLayer["readActiveBlueprints"] = (filter) => {
    if (filter === undefined) return activeBlueprints;
    const liveSpaceId = normalizeBlueprintSpaceId(filter.spaceId);
    const pos = filter.actorPosition;
    const inSpace = liveSpaceId === undefined
      ? activeBlueprints
      : activeBlueprints.filter((record) => record.spaceId === undefined || record.spaceId === liveSpaceId);
    if (pos === undefined) return inSpace;
    return inSpace.flatMap((record) => {
      const { horizontal, vertical } = boundsDistanceToActor(record.bounds, pos);
      return horizontal <= BLUEPRINT_PROXIMITY_HORIZONTAL_LIMIT && vertical <= BLUEPRINT_PROXIMITY_VERTICAL_LIMIT
        ? [{ record, horizontal }]
        : [];
    }).sort((a, b) => a.horizontal - b.horizontal).map(({ record }) => record);
  };
  readBlueprintIntegrityAlerts = (filter) => {
    const alerts = [...integrityAlerts.values()].map(({ alert }) => alert);
    if (filter === undefined) return alerts;
    const liveSpaceId = normalizeBlueprintSpaceId(filter.spaceId);
    const pos = filter.actorPosition;
    const inSpace = liveSpaceId === undefined
      ? alerts
      : alerts.filter((alert) => alert.spaceId === liveSpaceId);
    if (pos === undefined) return inSpace;
    return inSpace.flatMap((alert) => {
      const { horizontal, vertical } = boundsDistanceToActor(alert.bounds, pos);
      return horizontal <= BLUEPRINT_PROXIMITY_HORIZONTAL_LIMIT && vertical <= BLUEPRINT_PROXIMITY_VERTICAL_LIMIT
        ? [{ alert, horizontal }]
        : [];
    }).sort((a, b) => a.horizontal - b.horizontal).map(({ alert }) => alert);
  };
  const setIntegrityAlert = (
    { blueprintId, title, bounds, revision, spaceId: recordSpaceId, progress }: SpatialBlueprintRecord,
    { baselineSolidCount, breachedSolidCount, integrityRatio, breachedCells, missingByMaterial,
      obstructedEmptyCells = [], obstructedEmptyCount, obstructedByMaterial }: ReturnType<typeof auditBlueprintIntegrity>,
    detectedAt: number,
    liveSpaceId?: string,
  ) => {
    const spaceId = recordSpaceId ?? liveSpaceId;
    integrityAlerts.set(blueprintId, {
      revision, breachedCells, obstructedEmptyCells,
      auditedAt: clock(),
      sourceProgressUpdatedAt: progress?.updatedAt,
      sourceProgressFingerprint: progressFingerprint(progress),
      alert: {
        blueprintId, title, ...(spaceId === undefined ? {} : { spaceId }), bounds,
        baselineSolidCount, breachedSolidCount, integrityRatio, missingByMaterial,
        ...(obstructedEmptyCount ? { obstructedEmptyCount, obstructedByMaterial } : {}),
        sampleCoords: [...breachedCells, ...obstructedEmptyCells].slice(0, 6).map(({ x, y, z }) => ({ x, y, z })),
        detectedAt,
      },
    });
  };
  const apronReports = new Map<string, { readonly report: FacilityApronReport; readonly revision?: number }>();
  const cultivationReports = new Map<string, {
    readonly report: Omit<BlueprintCultivationReport, "bareSampleCoords" | "reachableBareCount">;
    readonly bareCoords: readonly SpatialCellCoord[];
    readonly revision: number;
    readonly status: "completed" | "in_progress" | "planned";
  }>();
  const updateApronReport = (
    site: Pick<FacilityApronReport, "blueprintId" | "title" | "bounds" | "spaceId">,
    summary: ReturnType<typeof summarizeFacilityApronTerrain>,
    revision?: number,
  ) => {
    const { blueprintId, spaceId } = site;
    const {
      eligible, apronWidth, pitCount, pillarCount, floatingRemnantCount,
      pitSampleCoords, pillarSampleCoords, floatingSampleCoords, priorityPatch, patches,
    } = summary;
    const previous = apronReports.get(blueprintId);
    const hasReport = previous !== undefined && previous.report.spaceId === spaceId;
    const remnantTotal = pillarCount + floatingRemnantCount;
    if (eligible && (pitCount >= (hasReport ? 2 : 4) || remnantTotal >= (hasReport ? 1 : 2))) {
      apronReports.set(blueprintId, {
        revision,
        report: {
          ...site, apronWidth, pitCount, pillarCount, floatingRemnantCount,
          pitSampleCoords, pillarSampleCoords, floatingSampleCoords,
          ...(priorityPatch === undefined ? {} : { priorityPatch, patches }),
          detectedAt: clock(),
        },
      });
    } else {
      apronReports.delete(blueprintId);
    }
  };
  readFacilityApronReports = (filter) => {
    const liveSpaceId = normalizeBlueprintSpaceId(filter?.spaceId);
    const pos = filter?.actorPosition;
    const reports = [...apronReports.values()].flatMap(({ report }) =>
      liveSpaceId === undefined || report.spaceId === liveSpaceId ? [report] : []);
    if (pos === undefined) return reports;
    const distance = ({ min, max }: SpatialBlueprintBounds) => Math.hypot(
      Math.max(min.x - pos.x, 0, pos.x - max.x), Math.max(min.z - pos.z, 0, pos.z - max.z));
    return reports.flatMap((report) => {
      const boundsDistance = distance(report.bounds);
      if (boundsDistance > 20 || Math.abs(pos.y - report.bounds.min.y) > 8) return [];
      let resolved = report;
      if (report.patches !== undefined && report.patches.length > 1) {
        const nearest = report.patches.reduce((best, patch) => distance(patch.bounds) < distance(best.bounds) ? patch : best);
        if (distance(nearest.bounds) <= 10) resolved = { ...report, priorityPatch: nearest };
      }
      const patchDistance = resolved.priorityPatch === undefined ? Infinity : distance(resolved.priorityPatch.bounds);
      return [{ report: resolved, proximity: Math.min(boundsDistance, patchDistance), boundsDistance }];
    }).sort((a, b) => a.proximity - b.proximity || a.boundsDistance - b.boundsDistance).map(({ report }) => report);
  };
  readBlueprintCultivationReports = (filter) => {
    const liveSpaceId = normalizeBlueprintSpaceId(filter?.spaceId);
    const pos = filter?.actorPosition;
    const entries = [...cultivationReports.values()].filter(({ report }) => liveSpaceId === undefined || report.spaceId === liveSpaceId);
    if (pos === undefined) return entries.map(({ report, bareCoords }) =>
      ({ ...report, bareSampleCoords: bareCoords.slice(0, 8), reachableBareCount: 0 }));
    return entries.flatMap(({ report, bareCoords }) => {
      const { min, max } = report.bounds;
      const dx = Math.max(min.x - pos.x, 0, pos.x - max.x);
      const dy = Math.max(min.y - pos.y, 0, pos.y - max.y);
      const dz = Math.max(min.z - pos.z, 0, pos.z - max.z);
      const proximity = Math.hypot(dx, dz);
      if (proximity > 24 || dy > 10) return [];
      const distance = ({ x, y, z }: SpatialCellCoord) => Math.hypot(x - pos.x, y - pos.y, z - pos.z);
      const bareSampleCoords = [...bareCoords].sort((a, b) => distance(a) - distance(b)).slice(0, 8);
      const reachableBareCount = bareCoords.filter(({ x, y, z }) =>
        Math.hypot(x + 0.5 - pos.x, y + 1 - (pos.y + 1.62), z + 0.5 - pos.z) <= 4.5
      ).length;
      const priority = report.substrateTotal > 0 && (report.bareCount > 0 || report.matureCount > 0) ? 0 : 1;
      return [{ priority, proximity, report: { ...report, bareSampleCoords, reachableBareCount } }];
    }).sort((a, b) => a.priority - b.priority || a.proximity - b.proximity).map(({ report }) => report);
  };
  const readObservedRegion =
    spatialBlueprintReader === undefined && options.host.observeSpatialRegion === undefined
      ? undefined
      : async (
          bounds: SpatialBlueprintBounds,
          signal?: AbortSignal,
          preferLive = false,
          expectedSpaceId?: string,
        ): Promise<readonly SpatialBlueprintObservedCell[]> => {
          const spaceId = spatialBlueprintReader !== undefined || expectedSpaceId !== undefined
            ? normalizeBlueprintSpaceId(await resolveSpaceId?.())
            : undefined;
          if (expectedSpaceId !== undefined && spaceId !== undefined && spaceId !== expectedSpaceId) return [];
          const paddedBounds = {
            min: { x: bounds.min.x - 2, y: bounds.min.y - 3, z: bounds.min.z - 2 },
            max: { x: bounds.max.x + 2, y: bounds.max.y + 1, z: bounds.max.z + 2 },
          };
          const merged = new Map<string, SpatialBlueprintObservedCell>();
          if (spatialBlueprintReader !== undefined) {
            const { resolveContext, limits } = spatialBlueprintReader;
            const { bridge, scope: spatialScope } = resolveContext(spaceId);
            const { min, max } = paddedBounds;
            const snapshot = await bridge.readWindow(
              {
                scope: spatialScope,
                target: {
                  kind: "metric-window",
                  bounds: {
                    kind: "bounds-3d",
                    frameRef: spatialScope.frameRef,
                    min: [min.x, min.y, min.z],
                    max: [max.x, max.y, max.z],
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
            for (const element of snapshot.snapshot.elements) {
              if (element.coordinates.length < 3) continue;
              const [x, y, z] = element.coordinates;
              const { state, material } = element;
              if (state !== "empty" && state !== "occupied" && state !== "partial") continue;
              merged.set(`${x},${y},${z}`, {
                x: x!,
                y: y!,
                z: z!,
                status: state === "partial" ? "stale" : "observed",
                actual: state === "empty" ? "empty" : material ?? null,
                empty: state === "empty",
              });
            }
          }
          if (options.host.observeSpatialRegion !== undefined) {
            const observationRank = (cell?: SpatialBlueprintObservedCell) =>
              cell?.status !== "observed" ? 0 : cell.empty || cell.actual !== null ? 2 : 1;
            const live = await options.host.observeSpatialRegion(paddedBounds, signal);
            for (const entry of live) {
              const key = `${entry.x},${entry.y},${entry.z}`;
              if (preferLive && entry.status !== "observed") {
                merged.delete(key);
              } else if (preferLive || observationRank(entry) >= observationRank(merged.get(key))) {
                merged.set(key, entry);
              }
            }
          }
          return [...merged.values()];
        };
  const designJobStore = createFileBlueprintDesignJobStore(
    join(cognitiveDir, "blueprint-design-jobs.json")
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
  const domainSpec = options.blueprintDesigner?.domainSpec;
  const cultivationRules = compileBlueprintCultivationRules(domainSpec?.cultivationRules);
  const isStructurallyReopened = (record: SpatialBlueprintRecord) => {
    const reason = record.statusReason ?? record.progress?.statusReason;
    return record.status === "in_progress" &&
      (reason?.startsWith("Observed structural damage:") === true || reason?.startsWith("Observed clearance obstruction:") === true);
  };
  const hasSubstantialBuiltBaseline = (record: SpatialBlueprintRecord) => {
    if (record.solidCount <= 0) return false;
    const statuses = record.progress?.observedCellStatuses;
    if (statuses === undefined) return false;
    const transforms = record.progress?.observedInPlaceTransforms;
    let intactSolids = 0;
    for (const { x, y, z, expect } of record.cells) {
      if (expect === "empty") continue;
      const key = `${x},${y},${z}`;
      const status = statuses[key];
      if (status === "matched" || (status === "misplaced" && transforms?.[key] !== true)) {
        intactSolids++;
      }
    }
    return intactSolids >= Math.min(record.solidCount, 4) && intactSolids * 2 >= record.solidCount;
  };
  const hasCultivationSubstrate = (record: SpatialBlueprintRecord) => cultivationRules !== undefined &&
    [...cultivationRules.substrateLabels].reduce((sum, label) => sum + (record.countsByExpect[label] ?? 0), 0) >= 4;
  const integrityInPlaceTransformations = compileBlueprintInPlaceTransformations(domainSpec?.inPlaceTransformations);
  const equivalentRules = compileBlueprintEquivalentMaterialRules(
    domainSpec?.equivalentMaterialGroups, integrityInPlaceTransformations,
  );
  const subgradeRules = compileBlueprintSubgradeMaterialRules(
    domainSpec?.subgradeMaterialGroup, integrityInPlaceTransformations, equivalentRules.equivalentPlaceWithByTarget,
  );
  const integrityOptions = {
    clock,
    ...(cultivationRules === undefined ? {} : { cultivationRules }),
    nonSupportingLabels: new Set(domainSpec?.nonSupportingLabels),
    fluidLabels: new Set(domainSpec?.fluidLabels),
    inPlaceTransformations: integrityInPlaceTransformations,
    equivalentMaterials: equivalentRules.equivalentMaterials,
    equivalentPlaceWithByTarget: equivalentRules.equivalentPlaceWithByTarget,
    subgradeMaterials: subgradeRules?.subgradeMaterials,
    toleratedEmptyLabels: new Set(domainSpec?.toleratedEmptyLabels),
  };
  const onBlueprintChanged = (records: readonly SpatialBlueprintRecord[]) => {
    hasLiveBlueprintUpdate = true;
    activeBlueprints = records;
    for (const [blueprintId, entry] of apronReports) {
      if (entry.revision === undefined) continue;
      const record = records.find((candidate) => candidate.blueprintId === blueprintId);
      if (record?.status !== "completed" || record.revision !== entry.revision) apronReports.delete(blueprintId);
    }
    for (const [blueprintId, entry] of cultivationReports) {
      const record = records.find((candidate) => candidate.blueprintId === blueprintId);
      if (record === undefined || (record.status ?? "planned") !== entry.status || record.revision !== entry.revision) cultivationReports.delete(blueprintId);
    }
    for (const [blueprintId, entry] of integrityAlerts) {
      const record = records.find((candidate) => candidate.blueprintId === blueprintId);
      if (record?.status !== "in_progress" || record.revision !== entry.revision) {
        integrityAlerts.delete(blueprintId);
        continue;
      }
      const progress = record.progress;
      const fingerprint = progressFingerprint(progress);
      if (
        progress === undefined ||
        progress.updatedAt < entry.auditedAt ||
        (progress.updatedAt === entry.sourceProgressUpdatedAt && fingerprint === entry.sourceProgressFingerprint)
      ) {
        continue;
      }
      const { observedCellStatuses, observedInPlaceTransforms } = progress;
      const breachedCells = entry.breachedCells.filter(({ x, y, z }) => {
        const key = `${x},${y},${z}`;
        const status = observedCellStatuses?.[key];
        return status !== "matched" && (status !== "misplaced" || observedInPlaceTransforms?.[key] === true);
      });
      const obstructedEmptyCells = entry.obstructedEmptyCells.filter(({ x, y, z }) =>
        observedCellStatuses?.[`${x},${y},${z}`] === "misplaced");
      if (breachedCells.length === 0 && obstructedEmptyCells.length === 0) {
        integrityAlerts.delete(blueprintId);
      } else if (breachedCells.length !== entry.breachedCells.length || obstructedEmptyCells.length !== entry.obstructedEmptyCells.length) {
        const counts = new Map<string, number>();
        for (const { expect } of breachedCells) {
          const material = equivalentRules.equivalentPlaceWithByTarget.get(expect) ?? expect;
          counts.set(material, (counts.get(material) ?? 0) + 1);
        }
        const blocked = new Map<string, number>();
        for (const { actual } of obstructedEmptyCells) blocked.set(actual, (blocked.get(actual) ?? 0) + 1);
        const { baselineSolidCount } = entry.alert;
        integrityAlerts.set(blueprintId, {
          ...entry,
          sourceProgressUpdatedAt: progress.updatedAt,
          sourceProgressFingerprint: fingerprint,
          breachedCells, obstructedEmptyCells,
          alert: {
            ...entry.alert,
            breachedSolidCount: breachedCells.length,
            integrityRatio: baselineSolidCount === 0 ? 1 : (baselineSolidCount - breachedCells.length) / baselineSolidCount,
            missingByMaterial: Object.fromEntries(counts),
            ...(entry.alert.obstructedEmptyCount ? { obstructedEmptyCount: obstructedEmptyCells.length, obstructedByMaterial: Object.fromEntries(blocked) } : {}),
            sampleCoords: [...breachedCells, ...obstructedEmptyCells].slice(0, 6).map(({ x, y, z }) => ({ x, y, z })),
          },
        });
      }
    }
  };
  const onDesignJobChanged = (jobs: readonly BlueprintDesignJobRecord[]) => {
    hasLiveDesignJobUpdate = true;
    activeDesignJobs = jobs;
  };
  const designSubagent = options.blueprintDesigner === undefined
    ? undefined
    : createBlueprintDesignSubagent({
        ...options.blueprintDesigner,
        store: blueprintStore,
        jobStore: designJobStore,
        readObservedRegion: readObservedRegion === undefined
          ? undefined
          : (bounds, signal) => readObservedRegion(
              { min: { ...bounds.min, y: bounds.min.y - 1 }, max: bounds.max },
              signal
            ),
        ...(resolveSpaceId === undefined ? {} : { resolveSpaceId }),
        clock,
        onChanged: onBlueprintChanged,
        onJobChanged: onDesignJobChanged,
      });
  const maxPatrolRegionCells = 24_000;
  let patrolInFlightPromise: Promise<readonly BlueprintIntegrityAlert[]> | undefined;
  let inFlightPatrolGeneration = -1;
  let lastPatrolAt = -Infinity;
  let patrolGeneration = 0;
  let completedPatrolGeneration = 0;
  const invalidateBlueprintPatrol: CognitionLayer["invalidateBlueprintPatrol"] = () => {
    patrolGeneration += 1;
    lastPatrolAt = -Infinity;
  };
  const needsBlueprintPatrolRefresh: CognitionLayer["needsBlueprintPatrolRefresh"] = () =>
    readObservedRegion !== undefined && completedPatrolGeneration < patrolGeneration;
  const patrolCompletedBlueprints: CognitionLayer["patrolCompletedBlueprints"] = async (patrolOptions) => {
    const signal = patrolOptions?.signal;
    if (readObservedRegion === undefined || signal?.aborted) return readBlueprintIntegrityAlerts();
    if (patrolInFlightPromise !== undefined) {
      if (patrolOptions?.force !== true || patrolGeneration <= inFlightPatrolGeneration) {
        return readBlueprintIntegrityAlerts();
      }
      while (patrolInFlightPromise !== undefined) {
        const targetGeneration = patrolGeneration;
        await patrolInFlightPromise.catch(() => undefined);
        if (signal?.aborted) return readBlueprintIntegrityAlerts();
        if (completedPatrolGeneration >= targetGeneration) {
          return readBlueprintIntegrityAlerts();
        }
      }
    }
    const now = clock();
    if (patrolOptions?.force !== true && now - lastPatrolAt < 15_000) return readBlueprintIntegrityAlerts();
    const runGeneration = patrolGeneration;
    inFlightPatrolGeneration = runGeneration;
    lastPatrolAt = now;
    const run = (async (): Promise<readonly BlueprintIntegrityAlert[]> => {
      await initialBlueprints.catch(() => undefined);
      const liveSpaceId = normalizeBlueprintSpaceId(await resolveSpaceId?.());
      if (liveSpaceId !== undefined) {
        for (const [blueprintId, { report }] of cultivationReports) {
          if (report.spaceId !== liveSpaceId) cultivationReports.delete(blueprintId);
        }
      }
      const localBlueprints = activeBlueprints.filter((record) =>
        liveSpaceId === undefined || record.spaceId === undefined || record.spaceId === liveSpaceId);
      const candidates = localBlueprints.filter((record) => record.status === "completed");
      const uncompletedCandidates = localBlueprints.flatMap((record) => {
        const recordStatus = record.status ?? "planned";
        if (recordStatus !== "in_progress" && recordStatus !== "planned") return [];
        const reopened = isStructurallyReopened(record);
        const hasSubstrate = hasCultivationSubstrate(record);
        return reopened || hasSubstrate || hasSubstantialBuiltBaseline(record)
          ? [{ record, recordStatus, reopened, hasSubstrate } as const]
          : [];
      });
      for (let record of candidates) {
        if (signal?.aborted) break;
        const { min, max } = record.bounds;
        const apronEligible = isFacilityApronEligible(record);
        // The region reader adds two horizontal cells on each side and includes the cell above max.y.
        const horizontalPadding = FACILITY_APRON_WIDTH - 1;
        const paddedFootprint = (max.x - min.x + 1 + 2 * (FACILITY_APRON_WIDTH + 1)) *
          (max.z - min.z + 1 + 2 * (FACILITY_APRON_WIDTH + 1));
        const combinedRead = apronEligible && paddedFootprint * (max.y - min.y + 1 + 7) <= maxPatrolRegionCells;
        const apronBounds = {
          min: { x: min.x - horizontalPadding, y: min.y - 2, z: min.z - horizontalPadding },
          max: { x: max.x + horizontalPadding, y: max.y + 1, z: max.z + horizontalPadding },
        };
        const observations = await readObservedRegion(combinedRead ? apronBounds : record.bounds, signal, true, liveSpaceId)
          .catch(() => []);
        if (signal?.aborted) break;
        if (observations.length === 0) {
          cultivationReports.delete(record.blueprintId);
          if (combinedRead || !apronEligible) continue;
        }
        if (liveSpaceId !== undefined && record.spaceId === undefined) {
          if (!matchesBlueprintSpaceEvidence(record, observations, integrityOptions)) continue;
          const latest = await blueprintStore.get(record.blueprintId);
          if (latest?.status !== "completed" || latest.revision !== record.revision ||
            latest.spaceId !== undefined || signal?.aborted) continue;
          record = { ...latest, spaceId: liveSpaceId };
          await blueprintStore.save(record);
          onBlueprintChanged(await blueprintStore.list());
          if (signal?.aborted) continue;
        }
        const audit = auditBlueprintIntegrity(record, observations, integrityOptions);
        const { progress } = audit;
        const { blueprintId, title, bounds, revision } = record;
        if (progress === undefined) {
          if (!activeBlueprints.some((current) =>
            current.blueprintId === blueprintId && current.status === "completed" && current.revision === revision
          )) continue;
          const spaceId = record.spaceId ?? liveSpaceId;
          const site = { blueprintId, title, bounds, ...(spaceId === undefined ? {} : { spaceId }) };
          if (observations.length > 0) {
            const { bareCoords, ...summary } = summarizeBlueprintCultivation(record, observations, {
              ...integrityOptions, audit,
            });
            if (summary.bareCount > 0 || summary.matureCount > 0 || summary.minorMissingCount > 0 || (summary.minorObstructedCount ?? 0) > 0) {
              cultivationReports.set(blueprintId, { revision, status: "completed", bareCoords, report: { ...site, ...summary, detectedAt: clock() } });
            } else {
              cultivationReports.delete(blueprintId);
            }
          }
          if (!apronEligible || (!combinedRead && paddedFootprint * 10 > maxPatrolRegionCells)) continue;
          const terrain = combinedRead ? observations : await readObservedRegion({
            ...apronBounds,
            max: { ...apronBounds.max, y: Math.min(max.y, min.y + 3) },
          }, signal, true, liveSpaceId).catch(() => []);
          if (terrain.length === 0 || signal?.aborted || !activeBlueprints.some((current) =>
            current.blueprintId === record.blueprintId && current.status === "completed" && current.revision === record.revision
          )) continue;
          const inSpace = activeBlueprints.filter((other) => other.status !== "abandoned" &&
            (liveSpaceId === undefined || other.spaceId === undefined || other.spaceId === liveSpaceId));
          const summary = summarizeFacilityApronTerrain(record, inSpace, terrain, integrityOptions);
          updateApronReport(site, summary, revision);
          continue;
        }
        cultivationReports.delete(blueprintId);
        const current = await blueprintStore.get(record.blueprintId);
        if (current?.status !== "completed" || current.revision !== record.revision || signal?.aborted) continue;
        if (blueprintStore.saveProgress !== undefined) {
          await blueprintStore.saveProgress(progress);
        } else {
          await blueprintStore.save(withBlueprintProgress(current, progress));
        }
        const records = await blueprintStore.list();
        onBlueprintChanged(records);
        const reopenedRecord = records.find((entry) => entry.blueprintId === record.blueprintId &&
          entry.status === "in_progress" && entry.progress?.updatedAt === progress.updatedAt);
        if (reopenedRecord === undefined) continue;
        setIntegrityAlert(reopenedRecord, audit, progress.updatedAt, liveSpaceId);
      }
      for (const { record, recordStatus, reopened, hasSubstrate } of uncompletedCandidates) {
        if (signal?.aborted) break;
        const { blueprintId, title, bounds, revision } = record;
        const isCurrent = () => activeBlueprints.some((current) =>
          current.blueprintId === blueprintId && current.status === record.status && current.revision === revision &&
          isStructurallyReopened(current) === reopened);
        if (!isCurrent()) continue;
        const observations = await readObservedRegion(bounds, signal, true, liveSpaceId).catch(() => []);
        if (signal?.aborted) break;
        if (!isCurrent()) continue;
        if (observations.length === 0) {
          cultivationReports.delete(blueprintId);
          continue;
        }
        let audit: ReturnType<typeof auditBlueprintIntegrity> | undefined;
        let latestRecord = record;
        if (reopened) {
          const ignoreClearance = record.progress?.completionBaseline?.uncompletedBaseline === true;
          audit = auditBlueprintIntegrity(
            record,
            observations,
            ignoreClearance ? { ...integrityOptions, ignoreClearance: true } : integrityOptions,
          );
          if (audit.progress !== undefined) {
            const prev = record.progress;
            const next = audit.progress;
            const progressChanged =
              prev?.statusReason !== next.statusReason ||
              prev?.matchedCells !== next.matchedCells ||
              prev?.missingCells !== next.missingCells ||
              prev?.misplacedCells !== next.misplacedCells ||
              prev?.unobservedCells !== next.unobservedCells;
            if (progressChanged) {
              const current = await blueprintStore.get(blueprintId);
              if (
                current !== null &&
                current.status === record.status &&
                current.revision === revision &&
                current.progress?.updatedAt === record.progress?.updatedAt &&
                !signal?.aborted
              ) {
                if (blueprintStore.saveProgress !== undefined) {
                  await blueprintStore.saveProgress(next);
                } else {
                  await blueprintStore.save(withBlueprintProgress(current, next));
                }
                const records = await blueprintStore.list();
                onBlueprintChanged(records);
                latestRecord = records.find((entry) => entry.blueprintId === blueprintId) ?? withBlueprintProgress(current, next);
              }
            }
          }
          if (audit.breachedSolidCount > 0 || (audit.obstructedEmptyCount ?? 0) > 0) {
            const detectedAt = integrityAlerts.get(blueprintId)?.alert.detectedAt ?? latestRecord.progress?.updatedAt ?? latestRecord.updatedAt;
            setIntegrityAlert(latestRecord, audit, detectedAt, liveSpaceId);
          } else {
            integrityAlerts.delete(blueprintId);
          }
        } else if (hasSubstantialBuiltBaseline(record)) {
          if (liveSpaceId === undefined || record.spaceId !== undefined ||
            matchesBlueprintSpaceEvidence(record, observations, integrityOptions)) {
            audit = auditBlueprintIntegrity(record, observations, { ...integrityOptions, ignoreClearance: true });
            const { progress } = audit;
            if (progress !== undefined) {
              cultivationReports.delete(blueprintId);
              const current = await blueprintStore.get(blueprintId);
              if (current === null || current.status !== record.status || current.revision !== revision ||
                isStructurallyReopened(current) || signal?.aborted) continue;
              if (blueprintStore.saveProgress !== undefined) {
                await blueprintStore.saveProgress(progress);
              } else {
                await blueprintStore.save(withBlueprintProgress(current, progress));
              }
              const records = await blueprintStore.list();
              onBlueprintChanged(records);
              const saved = records.find((entry) => entry.blueprintId === blueprintId &&
                entry.status === "in_progress" && entry.progress?.updatedAt === progress.updatedAt);
              if (saved === undefined) continue;
              setIntegrityAlert(saved, audit, progress.updatedAt, liveSpaceId);
              continue;
            }
          }
        }
        if (!hasSubstrate) continue;
        const { bareCoords, minorObstructedCount: _mo, minorObstructedCells: _moc, ...summary } =
          summarizeBlueprintCultivation(record, observations, { ...integrityOptions, ...(audit === undefined ? {} : { audit }) });
        if (summary.substrateTotal >= 4 && summary.observedSubstrateCount >= 4 &&
          summary.observedSubstrateCount * 2 >= summary.substrateTotal && (summary.bareCount > 0 || summary.matureCount > 0)) {
          const spaceId = record.spaceId ?? liveSpaceId;
          cultivationReports.set(blueprintId, { revision, status: recordStatus, bareCoords, report: {
            blueprintId, title, bounds, ...(spaceId === undefined ? {} : { spaceId }), ...summary,
            minorMissingCount: 0, minorMissingCells: [], detectedAt: clock(),
          } });
        } else {
          cultivationReports.delete(blueprintId);
        }
      }
      if (patrolOptions?.anchors !== undefined && !signal?.aborted) {
        const anchors = patrolOptions.anchors.flatMap(({ anchorId, label, coord, spaceId: rawSpaceId }) => {
          const spaceId = normalizeBlueprintSpaceId(rawSpaceId);
          if (liveSpaceId !== undefined && spaceId !== undefined && spaceId !== liveSpaceId) return [];
          const reportSpaceId = spaceId ?? liveSpaceId;
          return [{ anchorId, label, coord, ...(reportSpaceId === undefined ? {} : { spaceId: reportSpaceId }) }];
        });
        const anchorSpaces = new Map(anchors.map(({ anchorId, spaceId }) => [`anchor:${anchorId}`, spaceId]));
        for (const [id, entry] of apronReports) {
          if (entry.revision === undefined && (!anchorSpaces.has(id) || anchorSpaces.get(id) !== entry.report.spaceId)) {
            apronReports.delete(id);
          }
        }
        const padding = FACILITY_APRON_WIDTH - 1;
        for (const anchor of anchors.slice(0, 4)) {
          const { anchorId, label, coord: { x, y, z }, spaceId } = anchor;
          const terrain = await readObservedRegion({
            min: { x: x - padding, y: y - 3, z: z - padding },
            max: { x: x + padding, y: y + 2, z: z + padding },
          }, signal, true, liveSpaceId).catch(() => []);
          if (signal?.aborted) break;
          const inSpace = activeBlueprints.filter((other) => other.status !== "abandoned" &&
            (liveSpaceId === undefined || other.spaceId === undefined || other.spaceId === liveSpaceId));
          const summary = summarizeAnchorApronTerrain(anchor, inSpace, terrain, integrityOptions);
          if (terrain.length === 0 && summary.eligible) continue;
          updateApronReport({
            blueprintId: `anchor:${anchorId}`,
            title: label,
            bounds: { min: { x, y: y - 1, z }, max: { x, y: y + 1, z } },
            ...(spaceId === undefined ? {} : { spaceId }),
          }, summary);
        }
      }
      if (!signal?.aborted) {
        completedPatrolGeneration = Math.max(completedPatrolGeneration, runGeneration);
      }
      return readBlueprintIntegrityAlerts();
    })();
    patrolInFlightPromise = run;
    try {
      return await run;
    } finally {
      if (patrolInFlightPromise === run) {
        patrolInFlightPromise = undefined;
        inFlightPatrolGeneration = -1;
      }
    }
  };
  const blueprintTools = [
    ...createBlueprintTools({
      store: blueprintStore,
      allowManualDefine: designSubagent === undefined,
      clock,
      onChanged: onBlueprintChanged,
      ...(resolveSpaceId === undefined ? {} : { resolveSpaceId }),
      ...(options.resolveActorPose === undefined ? {} : { resolveActorPose: options.resolveActorPose }),
      ...(readObservedRegion === undefined ? {} : { readObservedRegion }),
      ...(domainSpec?.nonSupportingLabels === undefined
        ? {}
        : { nonSupportingLabels: domainSpec.nonSupportingLabels }),
      ...(domainSpec?.fluidLabels === undefined ? {} : { fluidLabels: domainSpec.fluidLabels }),
      ...(domainSpec?.inPlaceTransformations === undefined
        ? {}
        : { inPlaceTransformations: domainSpec.inPlaceTransformations }),
      ...(domainSpec?.equivalentMaterialGroups === undefined
        ? {}
        : { equivalentMaterialGroups: domainSpec.equivalentMaterialGroups }),
      ...(domainSpec?.subgradeMaterialGroup === undefined
        ? {}
        : { subgradeMaterialGroup: domainSpec.subgradeMaterialGroup }),
      ...(domainSpec?.toleratedEmptyLabels === undefined
        ? {}
        : { toleratedEmptyLabels: domainSpec.toleratedEmptyLabels }),
      ...(domainSpec?.placementStateRules === undefined
        ? {}
        : { placementStateRules: domainSpec.placementStateRules }),
    }),
    ...(designSubagent === undefined ? [] : [designSubagent.tool]),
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
    readActiveBlueprints,
    readBlueprintIntegrityAlerts,
    readFacilityApronReports,
    readBlueprintCultivationReports,
    patrolCompletedBlueprints,
    invalidateBlueprintPatrol,
    needsBlueprintPatrolRefresh,
    readBlueprintDesignJobs: () => activeDesignJobs,
    disposeBlueprintDesigner: () => designSubagent?.dispose() ?? Promise.resolve(),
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

function resourceAlias(resourceId: string) {
  return resourceId.slice(resourceId.lastIndexOf(":") + 1).trim().toLowerCase().replace(/[\s-]+/g, "_");
}

function resolveSnapshotResource(snapshots: readonly ResourceAssetSnapshot[], rawResourceId: string, fallbackProviderId?: string): ResourceRef {
  const id = rawResourceId.trim();
  const exact = snapshots.find((entry) => entry.resource.resourceId === id);
  if (exact !== undefined) return exact.resource;
  const alias = resourceAlias(rawResourceId);
  const matches = snapshots.filter((entry) => resourceAlias(entry.resource.resourceId) === alias);
  return matches.length === 1 ? matches[0]!.resource : {
    providerId: fallbackProviderId ?? "cognitive:request", resourceType: "world.resource", resourceId: rawResourceId,
  };
}

function serializedBytes(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Keep quantity-specific observations and a primary observation per origin for requested assessments. */
function compactHolding(snapshot: ResourceAssetSnapshot, requested: boolean): ResourceAssetSnapshot {
  const primary = (evidence: readonly EvidenceRef[]) => requested
    ? evidence.filter((ref, i) => evidence.findIndex((other) => other.relation === ref.relation) === i)
    : evidence.slice(0, 1);
  const { observed, accessible, estimated, sourceRefs, ...rest } = snapshot;
  const carried = accessible?.evidence ?? [];
  const carriedIds = new Set(carried.map((ref) => ref.id));
  const storage = observed?.evidence.filter((ref) => !carriedIds.has(ref.id)) ?? [];
  const carriedEvidence = primary(carried);
  return {
    ...rest,
    evidence: requested ? primary(rest.evidence) : [],
    ...(observed === undefined ? {} : { observed: { ...observed, evidence: [...carriedEvidence, ...primary(storage)] } }),
    ...(accessible === undefined ? {} : { accessible: { ...accessible, evidence: carriedEvidence } }),
    ...(estimated === undefined ? {} : { estimated: { ...estimated, evidence: primary(estimated.evidence) } }),
  };
}

const MAX_CANDIDATE_COMPARISON_BYTES = 5 * 1024;

function boundCandidateComparison(originalCandidates: NonNullable<EconomicCognitionState["candidates"]>, comparisonBudget: number) {
  const full = compareEconomicCandidates(originalCandidates);
  if (serializedBytes(full) <= comparisonBudget) return { candidates: originalCandidates, comparison: full };
  for (const [items, chars] of [[4, 72], [2, 36], [1, 18], [0, 12]] as const) {
    const shorten = (text: string) => Array.from(text.trim()).slice(0, chars).join("");
    const list = (entries: readonly string[]) => entries.slice(0, items).map(shorten);
    const compactCost = (cost: EconomicResourceCost) =>
      cost.note === undefined ? cost : { ...cost, note: shorten(cost.note) };
    const compactTime = (time: EconomicTimeCost) =>
      time.reason === undefined ? time : { ...time, reason: shorten(time.reason) };
    const candidates = originalCandidates.map((entry) => ({
      ...entry, label: shorten(entry.label),
      ...(entry.durability !== undefined && { durability: shorten(entry.durability) }),
      resources: entry.resources.map(compactCost),
      ...(entry.perAttemptResources !== undefined && { perAttemptResources: entry.perAttemptResources.map(compactCost) }),
      ...(entry.time && { time: compactTime(entry.time) }),
      ...(entry.perAttemptTime && { perAttemptTime: compactTime(entry.perAttemptTime) }),
      risks: list(entry.risks), benefits: list(entry.benefits),
      assumptions: list(entry.assumptions), unknowns: list(entry.unknowns),
    }));
    const comparison = compareEconomicCandidates(candidates);
    if (serializedBytes(comparison) <= comparisonBudget) return { candidates, comparison };
  }
}

type RequestEconomicState = EconomicCognitionState & { readonly itemizationBudget?: number; readonly mandatoryDomainBudget?: number };

/** Assess every declared target before sampling the itemized detail for transport. */
function economicModuleForRequest(state: RequestEconomicState | undefined): CognitiveModule {
  const module = createEconomicCognitionModule({ readState: () => state });
  const budget = state?.itemizationBudget;
  if (budget === undefined) return module;
  return {
    ...module,
    async evaluate(request) {
      const result = await module.evaluate(request);
      const domain = result.domainResults;
      if (domain?.kind !== "economic" || serializedBytes(domain.value) <= budget) return result;
      const { resourceEconomy, stockGap } = domain.value;
      // Each gap already carries the references used for that target.
      const gapRefs = new Set(stockGap?.gaps.flatMap((gap) => gap.evidence.map((ref) => ref.id)));
      const value = {
        ...domain.value,
        ...(stockGap && { stockGap: { ...stockGap, evidence: stockGap.evidence.filter((ref) => !gapRefs.has(ref.id)) } }),
      };
      const itemizedValue = (count: number) => {
        const snapshots = resourceEconomy.snapshots.slice(0, count);
        const omitted = resourceEconomy.snapshots.slice(count);
        const omittedKeys = new Set(omitted.map((row) => resourceKey(row.resource)));
        return { ...value, resourceEconomy: {
          ...resourceEconomy, snapshots,
          availability: resourceEconomy.availability.slice(0, count),
          valuations: resourceEconomy.valuations.filter((row) => !omittedKeys.has(resourceKey(row.resource))),
          evidence: snapshots.flatMap((row) => row.evidence),
        } };
      };
      if (value.stockGap && serializedBytes(itemizedValue(1)) > budget) {
        // Keep evidence available in the evaluation findings without serializing it again in each gap.
        const findingRefs = new Set(result.findings.flatMap((finding) => finding.references.map((ref) => ref.id)));
        value.stockGap = { ...value.stockGap, gaps: value.stockGap.gaps.map((gap) => ({
          ...gap, evidence: gap.evidence.filter((ref) => !findingRefs.has(ref.id)),
        })) };
      }
      const issues = [];
      if (value.opportunityCost && state?.candidates) {
        const remaining = (state.mandatoryDomainBudget ?? budget) - serializedBytes(itemizedValue(0)) + serializedBytes(value.opportunityCost);
        if (serializedBytes(value.opportunityCost) > remaining) {
          const bounded = boundCandidateComparison(state.candidates, remaining);
          if (bounded) value.opportunityCost = bounded.comparison;
          else delete value.opportunityCost;
          issues.push({ providerId: "economics", retryable: false,
            code: bounded ? "candidate_details_truncated" : "candidate_comparison_omitted",
            message: bounded ? "Candidate detail lists were shortened to fit the economic assessment."
              : "The candidate comparison exceeded the remaining economic assessment budget.",
          });
        }
      }
      let low = 0;
      let high = resourceEconomy.snapshots.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (serializedBytes(itemizedValue(mid)) <= budget) low = mid;
        else high = mid - 1;
      }
      const shown = itemizedValue(low);
      const diagnostics = result.diagnostics ?? emptyDiagnostics();
      if (low < resourceEconomy.snapshots.length) issues.push({
        providerId: "economics", code: "holding_snapshots_truncated", retryable: false,
        message: `Assessed ${resourceEconomy.snapshots.length} holdings; itemized output is bounded to ${low} priority holdings.`,
      });
      return {
        ...result,
        domainResults: { ...domain, value: shown },
        ...(issues.length > 0 && { diagnostics: {
          ...diagnostics, completeness: "partial", truncated: true, issues: [...diagnostics.issues, ...issues],
        } }),
      };
    },
  };
}

/** Bind Agent-declared quantities to the same resource identities as the trusted holdings. */
function economicStateForRequest(
  base: EconomicCognitionState,
  { stockTargets, candidates, moduleIds }: ResolveCognitiveInputsRequest,
  needs: readonly WorkingContextNeed[] | undefined,
  worldProviderId: string | undefined,
  scope: ResourceScope,
  asOf: number,
  live: boolean,
) {
  const resource = (resourceId: string) => resolveSnapshotResource(base.snapshots, resourceId, worldProviderId);
  const quantity = (value: number, unit: string, source: ResourceAmountSource) =>
    ({ status: "known", value, unit, source, evidence: [] } as const);
  const resolveCost = (cost: NonNullable<CognitiveEconomicCandidateInput["resources"]>[number]) => ({
    resource: resource(cost.resourceId),
    ...(cost.amount === undefined ? {} : { amount: quantity(cost.amount, cost.unit ?? "count", "estimated") }),
    ...(cost.note === undefined ? {} : { note: cost.note }),
  });
  const usedIds = new Set(stockTargets?.flatMap((target) => target.id !== undefined ? [target.id]
    : Buffer.byteLength(target.resourceId, "utf8") <= 32 ? [target.resourceId] : []));
  let seq = 1;
  const state = {
    ...base,
    ...(needs?.length ? {
      project: createProject({
        id: "active-workspace-needs",
        title: "Active workspace requirements",
        scope: { resourceScope: scope, note: "Read-only projection of declared workspace needs" },
        at: asOf,
        resourceRequirements: needs.map((need, index) => ({
          id: `need-${index + 1}`, resource: resource(need.resource), kind: "material", criticality: "required",
          quantity: { value: need.quantity, unit: "count" },
          ...(need.note === undefined ? {} : { note: need.note }),
        })),
      }),
    } : {}),
    ...(stockTargets === undefined ? {} : {
      stockPolicy: createStockPolicy({
        id: "analysis-stock", revision: {
          id: "request", revision: "1", status: "active", evidence: [], createdAt: asOf,
          targets: stockTargets.map((target) => {
            let id = target.id ?? target.resourceId;
            if (target.id === undefined && Buffer.byteLength(id, "utf8") > 32) {
              while (usedIds.has(`target-${seq}`)) seq += 1;
              id = `target-${seq++}`;
              usedIds.add(id);
            }
            return {
              id, resource: resource(target.resourceId),
              reserve: quantity(target.reserve, target.unit ?? "count", "reserved"),
              ...(target.protected === undefined ? {} : {
                protected: quantity(target.protected, target.unit ?? "count", "reserved"),
              }),
              ...(target.note === undefined ? {} : { note: target.note }),
            };
          }),
        },
      }),
    }),
    ...(candidates === undefined ? {} : {
      candidates: candidates.map(({
        resources = [], perAttemptResources, space, risks = [], benefits = [], assumptions = [], unknowns = [], ...candidate
      }) => ({
        ...candidate, risks, benefits, assumptions, unknowns, evidence: [],
        resources: resources.map(resolveCost),
        ...(perAttemptResources !== undefined && { perAttemptResources: perAttemptResources.map(resolveCost) }),
        ...(space === undefined ? {} : { space: quantity(space.value, space.unit, "estimated") }),
      })),
    }),
  };
  const referenced = new Set([
    ...(state.stockPolicy === undefined ? [] : currentStockPolicyRevision(state.stockPolicy).targets),
    ...(state.project?.resourceRequirements ?? []),
    ...(state.commitments ?? []),
    ...(state.candidates?.flatMap((candidate) => [...candidate.resources, ...(candidate.perAttemptResources ?? [])]) ?? []),
  ].map((entry) => resourceKey(entry.resource)));
  const requested = new Map(base.snapshots.filter((entry) => referenced.has(resourceKey(entry.resource)))
    .map((entry) => [entry, live ? compactHolding(entry, true) : entry] as const));
  let priority = [...requested.values()];
  const lostReferences = (original: ResourceAssetSnapshot, kept: ResourceAssetSnapshot) => {
    const references = (row: ResourceAssetSnapshot) => [
      ...row.evidence, ...(row.observed?.evidence ?? []), ...(row.accessible?.evidence ?? []),
      ...(row.estimated?.evidence ?? []), ...(row.committed?.evidence ?? []), ...(row.reserved?.evidence ?? []),
    ];
    const keptIds = new Set(references(kept).map((ref) => ref.id));
    return references(original).some((ref) => !keptIds.has(ref.id));
  };
  const originals = [...requested.keys()];
  // A single-row assessment includes the copies in availability, valuations and aggregate evidence.
  // Charging its whole envelope per row gives a conservative bound as rows are combined.
  const rowBytes = (entry: ResourceAssetSnapshot) => serializedBytes(analyzeResourceEconomy({ snapshots: [entry] })) +
    (state.project === undefined ? 0 : serializedBytes(entry.evidence));
  const entries = state.candidates;
  const bounded = entries && boundCandidateComparison(entries, MAX_CANDIDATE_COMPARISON_BYTES);
  const comparison = bounded?.comparison;
  const candidateDetailsTruncated = entries !== bounded?.candidates;
  const candidateComparisonOmitted = entries !== undefined && !bounded;
  if (bounded) state.candidates = bounded.candidates;
  else delete state.candidates;
  const baselineBytes = state.observedExpenditureBaseline === undefined ? 0
    : serializedBytes({ observedExpenditureBaseline: state.observedExpenditureBaseline });
  const requestBytes = () => baselineBytes + serializedBytes([
    state.stockPolicy && analyzeStockGap(state.stockPolicy, priority),
    state.project && analyzeProjectEconomy({
      project: state.project, snapshots: priority, commitments: state.commitments, policy: state.stockPolicy,
    }),
    comparison,
  ]);
  // Small standalone analyses can use the full registry allowance, including space for the domain envelope.
  const mandatoryDomainBudget = moduleIds.length === 1 ? DEFAULT_COGNITIVE_BUDGET.maxResultBytes! - 512 : 14_848;
  const fullBudget = moduleIds.length === 1 ? DEFAULT_COGNITIVE_BUDGET.maxResultBytes! - 512 : MAX_ECONOMIC_DOMAIN_BYTES;
  if (base.snapshots.length <= MAX_ECONOMIC_ANALYSIS_SNAPSHOTS) {
    const snapshots = base.snapshots.map((entry) => requested.get(entry) ?? entry);
    if (snapshots.reduce((bytes, entry) => bytes + rowBytes(entry), requestBytes()) <= fullBudget) {
      return { candidateDetailsTruncated, candidateComparisonOmitted, state: { ...state, snapshots, mandatoryDomainBudget, itemizationBudget: fullBudget }, requestedEvidence: priority.flatMap((row) => row.evidence),
        referencesTruncated: originals.some((row, i) => lostReferences(row, priority[i]!)) };
    }
  }
  const remaining = base.snapshots.filter((entry) => !requested.has(entry)).map((entry) => {
    const observed = entry.observed?.status === "known" ? entry.observed.value : 0;
    const estimated = entry.estimated?.status === "known" ? entry.estimated.value : 0;
    return { entry, fresh: observed > 0, total: observed + estimated };
  }).sort((left, right) => Number(right.fresh) - Number(left.fresh) || right.total - left.total ||
    left.entry.resource.resourceId.localeCompare(right.entry.resource.resourceId));
  const targetBudget = moduleIds.length === 1 ? DEFAULT_COGNITIVE_BUDGET.maxResultBytes! - 1024 : MAX_ECONOMIC_DOMAIN_BYTES;
  const priorityBytes = () => priority.reduce((total, entry) => total + rowBytes(entry), requestBytes());
  let bytes = priorityBytes();
  if (bytes > targetBudget) {
    priority = priority.map((row) => ({
      ...row,
      ...(row.unknownReason && row.unknownReason.length > 140 ? { unknownReason: row.unknownReason.slice(0, 137) + "..." } : {}),
    }));
    bytes = priorityBytes();
    if (bytes > targetBudget) {
      priority = priority.map(({ sourceRefs, observed, accessible, estimated, ...row }) => ({
        ...row,
        evidence: [row.evidence[0] ?? observed?.evidence[0] ?? accessible?.evidence[0] ?? estimated?.evidence[0]]
          .filter((ref) => ref !== undefined),
        ...(observed && { observed: { ...observed, evidence: [] } }),
        ...(accessible && { accessible: { ...accessible, evidence: [] } }),
        ...(estimated && { estimated: { ...estimated, evidence: [] } }),
      }));
      bytes = priorityBytes();
    }
  }
  let referencesTruncated = originals.some((row, i) => lostReferences(row, priority[i]!));
  const requestedEvidence = priority.flatMap((row) => row.evidence);
  const snapshots = [...priority];
  for (const { entry } of remaining) {
    if (snapshots.length >= MAX_ECONOMIC_ANALYSIS_SNAPSHOTS) break;
    const compact = live ? compactHolding(entry, false) : entry;
    const size = rowBytes(compact);
    if (bytes + size > MAX_ECONOMIC_DOMAIN_BYTES) continue;
    bytes += size;
    referencesTruncated ||= live && lostReferences(entry, compact);
    snapshots.push(compact);
  }
  return { candidateDetailsTruncated, candidateComparisonOmitted, state: { ...state, snapshots, mandatoryDomainBudget, itemizationBudget: targetBudget },
    requestedEvidence, referencesTruncated };
}

interface ResourceStack {
  resourceId: string;
  count: number;
  durability?: string;
}

function extractCountMap(record: Record<string, unknown>): ResourceStack[] {
  const out: ResourceStack[] = [];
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

const STACK_ID_FIELDS = ["item", "name", "resource", "id", "resourceId"] as const;
const STACK_COUNT_FIELDS = ["count", "quantity", "amount"] as const;
const HOLDING_PROPERTY = /(?:^|[.:/_-])(?:inventory|slots?|holdings?)(?:$|[.:/_-])/i;

function extractStack(entry: unknown): ResourceStack[] {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return [];
  const stack = entry as Record<string, unknown>;
  const resourceId = STACK_ID_FIELDS.map((key) => stack[key]).find((id) => typeof id === "string");
  const count = STACK_COUNT_FIELDS.map((key) => stack[key]).find((value) => typeof value === "number");
  if (!resourceId?.trim() || count === undefined || !Number.isFinite(count) || count < 0) return [];
  const { durabilityUsed: used, maxDurability: max, durability } = stack;
  if (typeof used === "number" && typeof max === "number" &&
      Number.isFinite(max) && max > 0 && used >= 0 && used <= max) {
    return [{ resourceId, count, durability: `${max - used}/${max} remaining` }];
  }
  return [{
    resourceId,
    count,
    ...(typeof durability === "number" && Number.isFinite(durability) && durability >= 0
      ? { durability: String(durability) } : {}),
  }];
}

function extractResourcePairs(value: unknown, propertyName: string) {
  if (Array.isArray(value)) return value.flatMap(extractStack);
  if (typeof value !== "object" || value === null) return [];
  const record = value as Record<string, unknown>;
  const collections = Object.entries(record).filter(([key, child]) =>
    RESOURCE_COLLECTION_KEYS.has(key.toLowerCase()) && typeof child === "object");
  if (collections.length > 0) {
    const parsed = collections.map(([, child]) => ({
      isArray: Array.isArray(child),
      pairs: Array.isArray(child)
        ? child.flatMap(extractStack)
        : child === null
          ? []
          : extractCountMap(child as Record<string, unknown>),
    }));
    const preferred =
      parsed.find((entry) => entry.isArray && entry.pairs.length > 0) ??
      parsed.find((entry) => entry.pairs.length > 0) ??
      parsed[0]!;
    return preferred.pairs;
  }
  if (HOLDING_PROPERTY.test(propertyName) &&
      (STACK_ID_FIELDS.some((key) => typeof record[key] === "string") || STACK_COUNT_FIELDS.some((key) => key in record))) {
    return extractStack(record);
  }
  return RESOURCE_COLLECTION_KEYS.has(propertyName.toLowerCase()) ? extractCountMap(record) : [];
}

const MAX_LIVE_WORLD_PAGES = 8;
const MAX_LIVE_SELF_WORLD_PAGES = 32;
const MAX_LIVE_OBJECT_WORLD_PAGES = 512;
const LIVE_WORLD_PAGE_LIMIT = 64;
// The tool repeats evidence in several domain fields within its serialized response budget.
const MAX_HOLDING_EVIDENCE_PER_SOURCE = 2;
const MAX_HOLDING_TRACE_REFS = 16;
const MAX_ECONOMIC_ANALYSIS_SNAPSHOTS = 24;
const MAX_ECONOMIC_DOMAIN_BYTES = 10 * 1024;
const MAX_LIVE_TRACE_REFS = 12;
const MAX_LIVE_TRACE_BYTES = 2 * 1024;

async function readCurrentWorldFacts(
  worldProvider: WorldModelProvider,
  query: WorldStateQuery,
  scope: ResourceScope,
  signal?: AbortSignal,
  maxPages = MAX_LIVE_WORLD_PAGES,
) {
  const items: WorldStateItem[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await worldProvider.getCurrent(
      {
        ...query,
        limit: LIVE_WORLD_PAGE_LIMIT,
        ...(cursor === undefined ? {} : { cursor }),
      },
      {
        scope,
        ...(signal === undefined ? {} : { signal }),
      }
    );
    items.push(...page.items);
    cursor = page.nextCursor ?? page.diagnostics.nextCursor;
    if (cursor === undefined) {
      return { items, truncated: page.diagnostics.truncated };
    }
    // SQLite reads are synchronous within each page. Yield to cancellation and deadline timers between pages.
    await scheduler.yield();
  }
  return { items, truncated: true };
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
 * and adapter-reported resource counts. Only the declared self's fresh
 * holdings establish carried availability. Stale or pre-offline storage
 * stays in the unverified estimate. Empty scans retain their truncation flag.
 */
async function deriveLiveEconomicState(
  worldProvider: WorldModelProvider,
  world: WorldIdentity,
  scope: ResourceScope,
  clock: () => number,
  selfSubject: WorldSelfSubject | undefined,
  offlineSinceMs?: number,
  signal?: AbortSignal,
  maxObjectPages = MAX_LIVE_OBJECT_WORLD_PAGES,
  objectSnapshot?: CognitionObjectSnapshot,
) {
  const self = selfSubject === undefined ? undefined : selfSubject.kind === "entity"
    ? { kind: "entity" as const, entityId: selfSubject.id, worldId: world.worldId }
    : { kind: "object" as const, objectId: selfSubject.id, worldId: world.worldId };
  // Query self and object projections directly under finite page caps so
  // unrelated entity rows are neither scanned nor counted as truncation.
  const [carried, storage] = await Promise.all([
    self && readCurrentWorldFacts(worldProvider, { world, subjects: [self] }, scope, signal, MAX_LIVE_SELF_WORLD_PAGES),
    objectSnapshot ?? readCurrentWorldFacts(worldProvider, { world, subjectKind: "object" }, scope, signal, maxObjectPages),
  ]);
  const facts = new Map(carried?.items.map((item) => [item.ref.resourceId, item]));
  for (const item of storage.items) {
    if (!facts.has(item.ref.resourceId)) facts.set(item.ref.resourceId, item);
  }
  const totals = new Map<
    string,
    {
      carried: number;
      carriedDurability: Map<string, number>;
      freshStorage: number;
      rememberedStorage: number;
      carriedEvidence: EvidenceRef[];
      storageEvidence: EvidenceRef[];
      rememberedEvidence: EvidenceRef[];
    }
  >();
  const retrievedRefs: ResourceRef[] = [];
  let referencesTruncated = false;
  for (const item of facts.values()) {
    const { state } = item;
    if (state.status !== "known" && state.status !== "stale") continue;
    if (state.origin !== "observed" && state.origin !== "reported") continue;
    const fact = state.status === "known" ? state.value : state.lastKnown;
    if (fact.type !== "json") continue;
    const isObject = item.subject.kind === "object";
    const isSelf = item.subject.kind === selfSubject?.kind &&
      (isObject ? item.subject.objectId : item.subject.entityId) === selfSubject.id;
    const payloadRec =
      typeof fact.value === "object" && fact.value !== null && !Array.isArray(fact.value)
        ? (fact.value as Record<string, unknown>)
        : null;
    const payloadMarksStale = payloadRec?.stale === true || payloadRec?.fromPriorSession === true;
    const freshness = state.status === "known" ? state.freshness : { status: "stale" } as const;
    const isFreshStatus = freshness.status === "current" || freshness.status === "recent";
    const isFresh = isFreshStatus && !payloadMarksStale && !isBeforeOffline(freshness, offlineSinceMs);
    const isRememberedStorage = !isSelf && (freshness.status === "stale" || (isFreshStatus && !isFresh));
    if (!isFresh && !isRememberedStorage) {
      continue;
    }
    const pairs = extractResourcePairs(fact.value, item.property.name);
    if (pairs.length === 0) continue;
    if (retrievedRefs.length < MAX_HOLDING_TRACE_REFS) retrievedRefs.push(item.ref);
    else referencesTruncated = true;
    const refEvidence: EvidenceRef = {
      id: `world:${item.ref.resourceId}`,
      source: item.ref,
      relation: state.origin === "observed" ? "observed_at" : "supports",
    };
    for (const pair of pairs) {
      let existing = totals.get(pair.resourceId);
      if (existing === undefined) {
        existing = {
          carried: 0,
          carriedDurability: new Map(),
          freshStorage: 0,
          rememberedStorage: 0,
          carriedEvidence: [],
          storageEvidence: [],
          rememberedEvidence: [],
        };
        totals.set(pair.resourceId, existing);
      }
      let evidence: EvidenceRef[];
      if (isRememberedStorage) {
        existing.rememberedStorage += pair.count;
        evidence = existing.rememberedEvidence;
      } else if (!isSelf) {
        existing.freshStorage += pair.count;
        evidence = existing.storageEvidence;
      } else {
        existing.carried += pair.count;
        if (pair.count > 0 && pair.durability !== undefined) {
          const stacks = existing.carriedDurability.get(pair.durability) ?? 0;
          existing.carriedDurability.set(pair.durability, stacks + 1);
        }
        evidence = existing.carriedEvidence;
      }
      if (evidence.some((ev) => ev.id === refEvidence.id)) continue;
      if (evidence.length < MAX_HOLDING_EVIDENCE_PER_SOURCE) {
        evidence.push(refEvidence);
      } else {
        referencesTruncated = true;
        // Keep both observed and reported origins represented when sampling.
        if (!evidence.some((ev) => ev.relation === refEvidence.relation)) {
          evidence[evidence.length - 1] = refEvidence;
        }
      }
    }
  }
  const asOf = clock();
  const snapshots: ResourceAssetSnapshot[] = [];
  for (const [resourceId, entry] of totals) {
    const resourceRef: ResourceRef = {
      providerId: worldProvider.identity.providerId,
      resourceType: "world.resource",
      resourceId,
    };
    const freshEvidence = [...entry.carriedEvidence, ...entry.storageEvidence];
    const hasCarried = entry.carriedEvidence.length > 0;
    const hasRemembered = entry.rememberedEvidence.length > 0;
    const freshTotal = entry.carried + entry.freshStorage;
    const allEvidence = [...freshEvidence, ...entry.rememberedEvidence];
    const parts: string[] = [];
    if (hasCarried) {
      parts.push(`${entry.carried} carried`);
      const readings = [...entry.carriedDurability].map(([reading, stacks]) =>
        stacks === 1 ? reading : `${reading} (${stacks} stacks)`);
      if (readings.length > 0) {
        // Leave room for quantities and provenance in the domain's 2,000-character snapshot note.
        const details = readings.join(", ");
        const summary = details.length <= 1_200 ? details :
          `${details.slice(0, details.lastIndexOf(", ", 1_200))}, … (${readings.length} distinct readings)`;
        parts.push(`carried durability ${summary}`);
      }
    }
    if (entry.storageEvidence.length > 0) {
      const hasReports = entry.storageEvidence.some((ref) => ref.relation === "supports");
      const storage = !hasReports ? "observed storage"
        : entry.storageEvidence.every((ref) => ref.relation === "supports") ? "reported storage"
        : "observed and reported storage";
      parts.push(`${entry.freshStorage} in ${storage}`);
    }
    if (hasRemembered) {
      parts.push(
        `${entry.rememberedStorage} in remembered storage (unverified)`
      );
    }
    const basis = hasCarried
      ? "carried baseline assumes 0 reserved and 0 committed; stock targets are assessed separately"
      : "accessible quantity unknown";
    snapshots.push({
      id: `live-econ-${resourceId}`,
      resource: resourceRef,
      ...(freshEvidence.length > 0
        ? {
            observed: {
              status: "known" as const,
              value: freshTotal,
              unit: "count",
              source: "observed" as const,
              evidence: freshEvidence,
            },
          }
        : {}),
      ...(hasCarried ? {
        accessible: { status: "known", value: entry.carried, unit: "count", source: "accessible", evidence: entry.carriedEvidence },
        // These zeros describe the live accounting baseline, not observed allocations.
        reserved: { status: "known", value: 0, unit: "count", source: "reserved", evidence: [] },
        committed: { status: "known", value: 0, unit: "count", source: "committed", evidence: [] },
      } as const : {}),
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
      unknownReason: `${resourceId}: ${parts.join(", ")}; ${basis}`,
      evidence: allEvidence,
      asOf,
      sourceRefs: allEvidence.map((ref) => ref.source),
    });
  }
  return {
    state: { snapshots },
    retrievedRefs,
    referencesTruncated,
    truncated: storage.truncated || carried?.truncated === true,
  };
}

const MAX_ENVIRONMENT_COMPONENTS = 32;
const MAX_COMPONENT_EVIDENCE = 2;
const MAX_ENVIRONMENT_TRACE_REFS = 24;
const MAX_FACILITY_COMPONENT_BYTES = 6 * 1024;
const MAX_FACILITY_SUMMARY_EVIDENCE_BYTES = 1024;
const MAX_ALERT_CONDITION_BYTES = 3584;
const FACILITY_PROPERTY = /(?:^|[.:/_-])(?:container|facility|station|storage|depot|workstation|machine|fixture)(?:$|[.:/_-])/i;
const FACILITY_SCHEMA = /(?:^|[.:/_-])(?:container|facility|station|storage|stock)(?:$|[.:/_-])/i;

function facilityPayload(value: WorldPropertyValue, property: string) {
  if (value.type !== "json" || value.value === null || typeof value.value !== "object" ||
        Array.isArray(value.value) || /^(?:self|view|inventory)(?:\.|$)/i.test(property)) return undefined;
  if (!FACILITY_PROPERTY.test(property) && !FACILITY_SCHEMA.test(value.schemaId) &&
        !Object.entries(value.value).some(([key, child]) => RESOURCE_COLLECTION_KEYS.has(key.toLowerCase()) &&
          (Array.isArray(child) ? child.every((entry) => extractStack(entry).length > 0) :
            child !== null && typeof child === "object" && Object.values(child).every((count) =>
              typeof count === "number" && Number.isFinite(count) && count >= 0))) &&
        !(HOLDING_PROPERTY.test(property) && extractStack(value.value).length > 0) &&
        !(RESOURCE_COLLECTION_KEYS.has(property.toLowerCase()) &&
          extractCountMap(value.value as Record<string, unknown>).length > 0)) return undefined;
  return value.value as Record<string, unknown>;
}

/** Filters object projections before moving them from the producer to the consumer. */
export function isCognitionObjectFact(value: WorldPropertyValue, property: string, located: boolean) {
  return value.type === "json" &&
    (extractResourcePairs(value.value, property).length > 0 || (located && facilityPayload(value, property) !== undefined));
}

/** Derive facility state from located observations and blueprint patrol findings. */
async function deriveLiveEnvironmentState(
  worldProvider: WorldModelProvider | undefined,
  world: WorldIdentity,
  scope: ResourceScope,
  clock: () => number,
  integrityAlerts: readonly BlueprintIntegrityAlert[],
  apronReports: readonly FacilityApronReport[],
  cultivationReports: readonly BlueprintCultivationReport[],
  signal?: AbortSignal,
  maxObjectPages = MAX_LIVE_OBJECT_WORLD_PAGES,
  objectSnapshot?: CognitionObjectSnapshot,
): Promise<{
  readonly state: EnvironmentCognitionState | undefined;
  readonly retrievedRefs: readonly ResourceRef[];
  readonly truncated: boolean;
  readonly componentsTruncated: boolean;
}> {
  const result = objectSnapshot ?? (worldProvider === undefined ? { items: [], truncated: false }
    : await readCurrentWorldFacts(worldProvider, { world, subjectKind: "object" }, scope, signal, maxObjectPages));
  const byObject = new Map<string, FacilityComponent & { evidence: EvidenceRef[] }>();
  let componentsTruncated = false;
  for (const item of result.items) {
    if (item.state.status !== "known") continue;
    if (item.state.origin !== "observed") continue;
    if (item.subject.kind !== "object" || item.subject.locationRef === undefined) {
      continue;
    }
    const value = item.state.value;
    const payload = facilityPayload(value, item.property.name);
    if (payload === undefined) continue;
    const existing = byObject.get(item.subject.objectId);
    if (existing === undefined && byObject.size >= MAX_ENVIRONMENT_COMPONENTS) {
      componentsTruncated = true;
      continue;
    }
    const refEvidence: EvidenceRef = {
      id: `world:${item.ref.resourceId}`,
      source: item.ref,
      relation: "observed_at",
    };
    if (existing === undefined) {
      const label = (typeof payload.block === "string" && payload.block) ||
        (typeof payload.name === "string" && payload.name) || item.property.name;
      const { status } = item.state.freshness;
      byObject.set(item.subject.objectId, {
        id: `obj:${item.subject.objectId}`,
        spatialRefs: [item.subject.locationRef],
        kind: item.property.name,
        name: `${label} (${item.subject.objectId})`,
        observedState: status === "current" || status === "recent" ? "present" : status === "stale" ? "stale" : "unknown",
        evidence: [refEvidence],
      });
    } else if (
      !existing.evidence.some((entry) => entry.id === refEvidence.id)
    ) {
      if (existing.evidence.length < MAX_COMPONENT_EVIDENCE) existing.evidence.push(refEvidence);
      else componentsTruncated = true;
    }
  }
  const cultivationMaintenance = cultivationReports.filter(({ bareCount, minorMissingCount, minorObstructedCount }) =>
    bareCount > 0 || minorMissingCount > 0 || (minorObstructedCount ?? 0) > 0);
  if (byObject.size === 0 && integrityAlerts.length === 0 && apronReports.length === 0 && cultivationMaintenance.length === 0) {
    return { state: undefined, retrievedRefs: [], truncated: result.truncated, componentsTruncated: false };
  }
  const asOf = clock();
  const facilityId = "observed-facilities";
  const observations = integrityAlerts.slice(0, 6).map((alert) => {
    const materials = Object.entries(alert.missingByMaterial).slice(0, 6).map(([label, count]) => `${label} x${count}`).join(", ");
    const blocked = Object.entries(alert.obstructedByMaterial ?? {}).slice(0, 6).map(([label, count]) => `${label} x${count}`).join(", ");
    const damage = [
      ...(alert.breachedSolidCount ? [`${alert.breachedSolidCount}/${alert.baselineSolidCount} solid cells breached; missing ${materials}`] : []),
      ...(alert.obstructedEmptyCount ? [`${alert.obstructedEmptyCount} required empty cell(s) blocked (${blocked})`] : []),
    ].join("; ");
    const description = `${alert.title} (${alert.blueprintId}): ${damage}`;
    componentsTruncated ||= description.length > 140;
    return {
      id: `blueprint:${alert.blueprintId}`,
      observedAt: alert.detectedAt,
      description: description.length <= 140 ? description : damage.slice(0, 140),
    };
  });
  const alertConditions = (sample: typeof observations) => {
    const reasons = sample.map(({ description }) => description);
    const candidates = sample.map(({ id, description }): MaintenanceCandidate => ({
      id, facilityId, description, status: "suggested", references: [], evidence: [],
    }));
    return sample.length === 0 ? {} : {
      operational: {
        facilityId, status: "degraded" as const, reasons, evidence: [], asOf,
        observedAt: Math.max(...sample.map(({ observedAt }) => observedAt)),
      },
      maintenance: {
        facilityId, status: "repair-required" as const, reasons, evidence: [], asOf, candidates, historyRefs: [],
        signals: sample.map(({ id, observedAt, description }) => ({
          id, kind: "known-defect" as const, observedAt, note: description, evidence: [],
        })),
      },
    };
  };
  let conditions = alertConditions(observations);
  while (serializedBytes(conditions) > MAX_ALERT_CONDITION_BYTES) {
    observations.pop();
    conditions = alertConditions(observations);
  }
  componentsTruncated ||= observations.length < integrityAlerts.length;
  const components: FacilityComponent[] = [];
  const improvements: ImprovementCandidate[] = [];
  const apronCandidates = apronReports.slice(0, 4).map((report): ImprovementCandidate => {
    const patch = report.priorityPatch;
    const bounds = patch === undefined ? "" :
      `; nearest patch siteBounds=(${patch.bounds.min.x},${patch.bounds.min.y},${patch.bounds.min.z})` +
      `..(${patch.bounds.max.x},${patch.bounds.max.y},${patch.bounds.max.z}), rim y=${patch.rimY}`;
    return {
      id: `apron:${report.blueprintId}`,
      kind: "layout",
      description: `${report.blueprintId} ${JSON.stringify(report.title)} perimeter terrain: ` +
        `${report.pitCount} pit column(s), ${report.pillarCount} isolated pillar column(s), ` +
        `${report.floatingRemnantCount} floating remnant(s)${bounds}.`,
      references: [],
      evidence: [],
      status: "suggested",
    };
  });
  const cultivationCandidates = cultivationMaintenance.slice(0, 4).map((report): ImprovementCandidate => ({
    id: `cultivation:${report.blueprintId}`,
    kind: "maintenance",
    description: `${report.blueprintId} ${JSON.stringify(report.title)} ${report.substrateTotal ? "plot state" : "maintenance state"}: ` + [
      ...(report.substrateTotal ? [`${report.bareCount} bare substrate cells`] : []),
      ...(report.substrateTotal || report.minorMissingCount ? [`${report.minorMissingCount} minor missing solid cells`] : []),
      ...(report.minorObstructedCount ? [`${report.minorObstructedCount} minor blocked clearance cells`] : []),
    ].join(", ") + ".",
    references: [],
    evidence: [],
    status: "suggested",
  }));
  let bytes = serializedBytes(conditions);
  for (const candidate of [...apronCandidates, ...cultivationCandidates]) {
    const size = serializedBytes(candidate) + 1;
    if (bytes + size > MAX_FACILITY_COMPONENT_BYTES) break;
    bytes += size;
    improvements.push(candidate);
  }
  componentsTruncated ||= improvements.length < apronReports.length + cultivationMaintenance.length;
  for (const component of byObject.values()) {
    const size = serializedBytes(component) + 1;
    if (bytes + size > MAX_FACILITY_COMPONENT_BYTES) {
      componentsTruncated = true;
      continue;
    }
    bytes += size;
    components.push(component);
  }
  const distinct = new Map(components.flatMap((component) => component.evidence.map((ref) => [ref.id, ref] as const)));
  const trace = [...distinct.values()].slice(0, MAX_ENVIRONMENT_TRACE_REFS);
  // The registry repeats structure evidence in both module and aggregate findings.
  const evidence: EvidenceRef[] = [];
  let summaryBytes = 0;
  for (const ref of trace) {
    summaryBytes += serializedBytes(ref) + 1;
    if (summaryBytes > MAX_FACILITY_SUMMARY_EVIDENCE_BYTES) break;
    evidence.push(ref);
  }
  return {
    state: {
      facilityId,
      ...conditions,
      ...(improvements.length === 0 ? {} : { improvements }),
      ...(byObject.size === 0 ? {} : { structure: {
        facilityId,
        components,
        relations: [],
        unknownComponentKinds: [],
        coverage: {
          status: "partial",
          note: "derived from currently observed located world objects",
        },
        evidence,
        asOf,
      } }),
    },
    retrievedRefs: trace.map((ref) => ref.source),
    truncated: result.truncated,
    componentsTruncated: componentsTruncated || evidence.length < distinct.size,
  };
}
