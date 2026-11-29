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

import { createAffectCognitionModule, type AffectCognitionState } from "@ludens/cognitive-resources/cognition/affect";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";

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
  createProject,
  createStockPolicy,
  openCognitiveAssetStore,
  type CognitiveAssetStore,
  type EconomicCognitionState,
  type EnvironmentCognitionState,
  type FacilityComponent,
  type MaintenanceCandidate,
  type ResourceAssetSnapshot,
  type ResourceAmountSource,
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
  WorldStateItem,
  WorldStateQuery,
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
  auditBlueprintIntegrity,
  compileBlueprintInPlaceTransformations,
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
  mapL3SpatialWorldBinding,
  parseBlueprintDesignJobRecord,
  parseSpatialBlueprintRecord,
  withBlueprintProgress,
  type BlueprintDesignDomainSpec,
  type BlueprintDesignJobRecord,
  type BlueprintDesignJobStore,
  type L3SpatialEnvironmentIdentity,
  type LearningEvidenceReader,
  type ResolveCognitiveInputsRequest,
  type SpatialBlueprintBounds,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintRecord,
  type SpatialBlueprintStore,
  type SpatialCellCoord,
  type WorldSelfSubject,
} from "@ludens/core/extensions";
import { createDirectorySpatialBlueprintStore } from "@ludens/composition/blueprint-directory-store";
import { readJsonFile, writeJsonAtomic } from "@ludens/composition/json-store";
import type { ContextPorts } from "@ludens/core/context";
import type { WorkingContextNeed } from "@ludens/core/context-state";
import type { ReasoningRequest } from "@ludens/core/protocol";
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
  /** Adapter-observed space for the current call. */
  readonly resolveSpaceId?: () => string | undefined | Promise<string | undefined>;
  /** Epoch from the same environment observation when the host has no native spatial identity. */
  readonly readSourceEpoch?: () => string;
  /** Optional live target resolver for the bound space. */
  readonly resolveTarget?: (spaceId?: string, sourceEpoch?: string) => SpatialReadTarget;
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
  readonly readAffectState?: () => AffectCognitionState | undefined;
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
  /** Current Agent-declared requirements, read for economics when no stock targets override them. */
  readonly readActiveWorkspaceNeeds?: () => Promise<readonly WorkingContextNeed[] | undefined>;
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
   * Optional isolated L5 blueprint-design subagent configuration. When supplied,
   * exposes `blueprint__design` using the adapter's optional `domainSpec` and
   * the same trusted spatial observer + blueprint store as `blueprint__plan`.
   */
  readonly blueprintDesigner?: {
    readonly model: ModelProvider;
    readonly modelName: string;
    readonly reasoning?: ReasoningRequest;
    readonly domainSpec?: BlueprintDesignDomainSpec;
    readonly maxDurationMs?: number;
    readonly onJobCompleted?: (record: BlueprintDesignJobRecord, blueprint?: SpatialBlueprintRecord) => void;
  };
  /** Optional finite page cap override for live object-projection scans. */
  readonly maxLiveWorldPages?: number;
  readonly clock?: () => number;
}

export interface BlueprintIntegrityAlert {
  readonly blueprintId: string;
  readonly title: string;
  readonly bounds: SpatialBlueprintBounds;
  readonly baselineSolidCount: number;
  readonly breachedSolidCount: number;
  readonly integrityRatio: number;
  readonly missingByMaterial: Readonly<Record<string, number>>;
  readonly sampleCoords: readonly SpatialCellCoord[];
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
  readonly readActiveBlueprints: () => readonly SpatialBlueprintRecord[];
  readonly readBlueprintIntegrityAlerts: () => readonly BlueprintIntegrityAlert[];
  readonly patrolCompletedBlueprints: (options?: { readonly force?: boolean; readonly signal?: AbortSignal }) =>
    Promise<readonly BlueprintIntegrityAlert[]>;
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
        readonly resolveContext: (liveSpaceId?: string) => {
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
    const bind = (scope: SpatialScope, binding: SpatialWorldBinding) => {
      const bridge = createSpatialFactsBridge({ port: spatialPort, binding, clock });
      const provider = createSpatialCognitionProvider({ facts: bridge, clock });
      return { scope, bridge, provider };
    };
    let cached = bind(spatialTargetScope(options.environment, spatial), initialBinding);
    const resolveContext = (liveSpaceId?: string) => {
      const observed = liveSpaceId?.trim();
      const spaceId = observed && observed !== "unknown" ? observed : cached.scope.spaceId;
      const live = options.host.readSpatialIdentity?.(spaceId);
      const binding = live?.binding ?? {
        ...cached.bridge.binding,
        sourceEpoch: spatial.readSourceEpoch?.() ?? cached.bridge.binding.sourceEpoch,
      };
      const scope = live?.scope ?? { ...cached.scope, spaceId, sourceEpoch: binding.sourceEpoch };
      if (
        binding.sourceEpoch !== cached.bridge.binding.sourceEpoch ||
        scope.spaceId !== cached.scope.spaceId
      ) {
        cached = bind(scope, binding);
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
        resolveContext: async () => {
          const { bridge, provider, scope } = resolveContext(await spatial.resolveSpaceId?.());
          return {
            provider,
            scope,
            facts: bridge,
            target: spatial.resolveTarget?.(scope.spaceId, scope.sourceEpoch) ?? spatial.target,
          };
        },
        limits,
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
    clock,
  });

  const states = options.cognitiveStates ?? new Map<string, unknown>();
  const analysisPort = createCognitiveAnalysisPort({
    scope: options.scope,
    moduleFactories: new Map([
      ...(options.readAffectState === undefined ? [] : [
        ["affect", (state: unknown) => createAffectCognitionModule({
          readState: () => state as AffectCognitionState | undefined,
        })] as const,
      ]),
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
    resolveInputs: async (request) => {
      const { moduleIds, signal } = request;
      const selected = new Map<string, unknown>();
      const retrievedRefs: ResourceRef[] = [];
      let truncatedEconomics = false;
      let holdingReferencesTruncated = false;
      let truncatedEnvironment = false;
      for (const moduleId of moduleIds) {
        if (moduleId === "affect" && options.readAffectState) {
          selected.set(moduleId, options.readAffectState());
        } else if (states.has(moduleId) && (moduleId !== "environment" || integrityAlerts.size === 0)) {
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
            options.maxLiveWorldPages
          );
          truncatedEconomics = liveEconomics.truncated;
          holdingReferencesTruncated = liveEconomics.referencesTruncated;
          if (liveEconomics.state.snapshots.length > 0) {
            selected.set(moduleId, liveEconomics.state);
            retrievedRefs.push(...liveEconomics.retrievedRefs);
          }
        } else if (moduleId === "environment") {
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
            signal,
            options.maxLiveWorldPages
          );
          if (liveEnvironment !== undefined) {
            const supplied = states.get(moduleId) as EnvironmentCognitionState | undefined;
            selected.set(moduleId, { ...supplied, ...liveEnvironment.state });
            retrievedRefs.push(...liveEnvironment.retrievedRefs);
            truncatedEnvironment = liveEnvironment.truncated;
          }
        }
      }
      if (moduleIds.includes("economics")) {
        const base = selected.get("economics") as EconomicCognitionState | undefined;
        const needs = request.stockTargets === undefined && base?.project === undefined
          ? await options.readActiveWorkspaceNeeds?.()
          : undefined;
        if (request.stockTargets !== undefined || request.candidates !== undefined || needs?.length) {
          selected.set("economics", economicStateForRequest(
            base ?? { snapshots: [] }, request, needs, worldProvider?.identity.providerId, options.scope, clock(),
          ));
        }
      }
      const missing = moduleIds.filter((id) => !selected.has(id));
      const anyTruncated = truncatedEconomics || truncatedEnvironment || holdingReferencesTruncated;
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
        ...(holdingReferencesTruncated ? [{
          providerId: "economics", code: "holding_references_truncated", retryable: false,
          message: "Quantities include every recognized holding in the facts read. The analysis shows a bounded sample of their references.",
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
  const initialBlueprints = blueprintStore.list().then((records) => {
    if (!hasLiveBlueprintUpdate) activeBlueprints = records;
  });
  void initialBlueprints.catch(() => undefined);
  const integrityAlerts = new Map<string, {
    readonly alert: BlueprintIntegrityAlert;
    readonly breachedCells: ReturnType<typeof auditBlueprintIntegrity>["breachedCells"];
    readonly revision: number;
  }>();
  const readBlueprintIntegrityAlerts = () => [...integrityAlerts.values()].map(({ alert }) => alert);
  const readObservedRegion =
    spatialBlueprintReader === undefined && options.host.observeSpatialRegion === undefined
      ? undefined
      : async (
          bounds: SpatialBlueprintBounds,
          signal?: AbortSignal,
          preferLive = false,
        ): Promise<readonly SpatialBlueprintObservedCell[]> => {
          const paddedBounds = {
            min: { x: bounds.min.x - 2, y: bounds.min.y - 3, z: bounds.min.z - 2 },
            max: { x: bounds.max.x + 2, y: bounds.max.y + 1, z: bounds.max.z + 2 },
          };
          const merged = new Map<string, SpatialBlueprintObservedCell>();
          if (spatialBlueprintReader !== undefined) {
            const { resolveContext, limits } = spatialBlueprintReader;
            const spaceId = await options.spatial?.resolveSpaceId?.();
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
    for (const [blueprintId, entry] of integrityAlerts) {
      const record = records.find((candidate) => candidate.blueprintId === blueprintId);
      if (record?.status !== "in_progress" || record.revision !== entry.revision) {
        integrityAlerts.delete(blueprintId);
        continue;
      }
      const statuses = record.progress?.observedCellStatuses;
      const remaining = entry.breachedCells.filter(({ x, y, z }) => {
        const status = statuses?.[`${x},${y},${z}`];
        return status !== "matched" && status !== "misplaced";
      });
      if (remaining.length === 0) {
        integrityAlerts.delete(blueprintId);
      } else if (remaining.length !== entry.breachedCells.length) {
        const counts = new Map<string, number>();
        for (const { expect } of remaining) counts.set(expect, (counts.get(expect) ?? 0) + 1);
        const { baselineSolidCount } = entry.alert;
        integrityAlerts.set(blueprintId, {
          ...entry,
          breachedCells: remaining,
          alert: {
            ...entry.alert,
            breachedSolidCount: remaining.length,
            integrityRatio: (baselineSolidCount - remaining.length) / baselineSolidCount,
            missingByMaterial: Object.fromEntries(counts),
            sampleCoords: remaining.slice(0, 6).map(({ x, y, z }) => ({ x, y, z })),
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
        readObservedRegion,
        clock,
        onChanged: onBlueprintChanged,
        onJobChanged: onDesignJobChanged,
      });
  const domainSpec = options.blueprintDesigner?.domainSpec;
  let patrolInFlight = false;
  let lastPatrolAt = -Infinity;
  const patrolCompletedBlueprints: CognitionLayer["patrolCompletedBlueprints"] = async (patrolOptions) => {
    const signal = patrolOptions?.signal;
    const now = clock();
    if (readObservedRegion === undefined || patrolInFlight || signal?.aborted ||
      (patrolOptions?.force !== true && now - lastPatrolAt < 15_000)) return readBlueprintIntegrityAlerts();
    patrolInFlight = true;
    lastPatrolAt = now;
    try {
      await initialBlueprints.catch(() => undefined);
      for (const record of activeBlueprints) {
        if (signal?.aborted) break;
        if (record.status !== "completed") continue;
        const observations = await readObservedRegion(record.bounds, signal, true).catch(() => []);
        if (observations.length === 0 || signal?.aborted) continue;
        const audit = auditBlueprintIntegrity(record, observations, integrityOptions);
        const { progress } = audit;
        if (progress === undefined) continue;
        const current = await blueprintStore.get(record.blueprintId);
        if (current?.status !== "completed" || current.revision !== record.revision || signal?.aborted) continue;
        if (blueprintStore.saveProgress !== undefined) {
          await blueprintStore.saveProgress(progress);
        } else {
          await blueprintStore.save(withBlueprintProgress(record, progress));
        }
        const records = await blueprintStore.list();
        onBlueprintChanged(records);
        if (!records.some((entry) => entry.blueprintId === record.blueprintId &&
          entry.status === "in_progress" && entry.progress?.updatedAt === progress.updatedAt)) continue;
        const { blueprintId, title, bounds, revision } = record;
        const { baselineSolidCount, breachedSolidCount, integrityRatio, breachedCells, missingByMaterial } = audit;
        integrityAlerts.set(blueprintId, {
          revision, breachedCells,
          alert: {
            blueprintId, title, bounds, baselineSolidCount, breachedSolidCount, integrityRatio, missingByMaterial,
            sampleCoords: breachedCells.slice(0, 6).map(({ x, y, z }) => ({ x, y, z })),
            detectedAt: progress.updatedAt,
          },
        });
      }
      return readBlueprintIntegrityAlerts();
    } finally {
      patrolInFlight = false;
    }
  };
  const blueprintTools = [
    ...createBlueprintTools({
      store: blueprintStore,
      clock,
      onChanged: onBlueprintChanged,
      ...(readObservedRegion === undefined ? {} : { readObservedRegion }),
      ...(domainSpec?.nonSupportingLabels === undefined
        ? {}
        : { nonSupportingLabels: domainSpec.nonSupportingLabels }),
      ...(domainSpec?.inPlaceTransformations === undefined
        ? {}
        : { inPlaceTransformations: domainSpec.inPlaceTransformations }),
      ...(domainSpec?.toleratedEmptyLabels === undefined
        ? {}
        : { toleratedEmptyLabels: domainSpec.toleratedEmptyLabels }),
    }),
    ...(designSubagent === undefined ? [] : [designSubagent.tool]),
  ];
  const integrityOptions = {
    clock,
    nonSupportingLabels: new Set(domainSpec?.nonSupportingLabels),
    inPlaceTransformations: compileBlueprintInPlaceTransformations(domainSpec?.inPlaceTransformations),
    toleratedEmptyLabels: new Set(domainSpec?.toleratedEmptyLabels),
  };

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
    readBlueprintIntegrityAlerts,
    patrolCompletedBlueprints,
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

/** Bind Agent-declared quantities to the same resource identities as the trusted holdings. */
function economicStateForRequest(
  base: EconomicCognitionState,
  { stockTargets, candidates }: ResolveCognitiveInputsRequest,
  needs: readonly WorkingContextNeed[] | undefined,
  worldProviderId: string | undefined,
  scope: ResourceScope,
  asOf: number,
): EconomicCognitionState {
  const resource = (resourceId: string): ResourceRef =>
    base.snapshots.find((entry) => entry.resource.resourceId === resourceId)?.resource ??
    { providerId: worldProviderId ?? "cognitive:request", resourceType: "world.resource", resourceId };
  const quantity = (value: number, unit: string, source: ResourceAmountSource) =>
    ({ status: "known", value, unit, source, evidence: [] } as const);
  return {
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
          targets: stockTargets.map((target) => ({
            id: target.id ?? target.resourceId,
            resource: resource(target.resourceId),
            reserve: quantity(target.reserve, target.unit ?? "count", "reserved"),
            ...(target.protected === undefined ? {} : {
              protected: quantity(target.protected, target.unit ?? "count", "reserved"),
            }),
            ...(target.note === undefined ? {} : { note: target.note }),
          })),
        },
      }),
    }),
    ...(candidates === undefined ? {} : {
      candidates: candidates.map(({ resources = [], space, risks = [], benefits = [], assumptions = [], unknowns = [], ...candidate }) => ({
        ...candidate, risks, benefits, assumptions, unknowns, evidence: [],
        resources: resources.map((cost) => ({
          resource: resource(cost.resourceId),
          ...(cost.amount === undefined ? {} : { amount: quantity(cost.amount, cost.unit ?? "count", "estimated") }),
          ...(cost.note === undefined ? {} : { note: cost.note }),
        })),
        ...(space === undefined ? {} : { space: quantity(space.value, space.unit, "estimated") }),
      })),
    }),
  };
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
    return collections.flatMap(([, child]) => {
      if (Array.isArray(child)) return child.flatMap(extractStack);
      if (child === null) return [];
      return extractCountMap(child as Record<string, unknown>);
    });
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
const MAX_HOLDING_EVIDENCE_PER_SOURCE = 4;
const MAX_HOLDING_TRACE_REFS = 64;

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
  maxObjectPages = MAX_LIVE_OBJECT_WORLD_PAGES
) {
  const self = selfSubject === undefined ? undefined : selfSubject.kind === "entity"
    ? { kind: "entity" as const, entityId: selfSubject.id, worldId: world.worldId }
    : { kind: "object" as const, objectId: selfSubject.id, worldId: world.worldId };
  // Query self and object projections directly under finite page caps so
  // unrelated entity rows are neither scanned nor counted as truncation.
  const [carried, storage] = await Promise.all([
    self && readCurrentWorldFacts(worldProvider, { world, subjects: [self] }, scope, signal, MAX_LIVE_SELF_WORLD_PAGES),
    readCurrentWorldFacts(worldProvider, { world, subjectKind: "object" }, scope, signal, maxObjectPages),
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

/**
 * Derives a game-agnostic EnvironmentCognitionState from observed located
 * object facts in the World Model (such as stations or containers in any game).
 * Returns undefined when no located object facts exist so games without
 * facility observations keep reporting `state_not_supplied` honestly.
 */
async function deriveLiveEnvironmentState(
  worldProvider: WorldModelProvider | undefined,
  world: WorldIdentity,
  scope: ResourceScope,
  clock: () => number,
  integrityAlerts: readonly BlueprintIntegrityAlert[],
  signal?: AbortSignal,
  maxObjectPages = MAX_LIVE_OBJECT_WORLD_PAGES
): Promise<
  | {
      readonly state: EnvironmentCognitionState;
      readonly retrievedRefs: readonly ResourceRef[];
      readonly truncated: boolean;
    }
  | undefined
> {
  const result = worldProvider === undefined ? { items: [], truncated: false }
    : await readCurrentWorldFacts(worldProvider, { world, subjectKind: "object" }, scope, signal, maxObjectPages);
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
  if (byObject.size === 0 && integrityAlerts.length === 0) {
    return undefined;
  }
  const asOf = clock();
  const facilityId = "observed-facilities";
  const observations = integrityAlerts.map((alert) => {
    const materials = Object.entries(alert.missingByMaterial).slice(0, 6).map(([label, count]) => `${label} x${count}`).join(", ");
    return {
      id: `blueprint:${alert.blueprintId}`,
      observedAt: alert.detectedAt,
      description: `${alert.title} (${alert.blueprintId}): ${alert.breachedSolidCount}/${alert.baselineSolidCount} solid cells breached; missing ${materials}`,
    };
  });
  const reasons = observations.map(({ description }) => description);
  const candidates = observations.map(({ id, description }): MaintenanceCandidate => ({
    id, facilityId, description, status: "suggested", references: [], evidence: [],
  }));
  const conditions = observations.length === 0 ? {} : {
    operational: {
      facilityId, status: "degraded" as const, reasons, evidence: [], asOf,
      observedAt: Math.max(...observations.map(({ observedAt }) => observedAt)),
    },
    maintenance: {
      facilityId, status: "repair-required" as const, reasons, evidence: [], asOf, candidates, historyRefs: [],
      signals: observations.map(({ id, observedAt, description }) => ({
        id, kind: "known-defect" as const, observedAt, note: description, evidence: [],
      })),
    },
  };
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
      facilityId,
      ...conditions,
      ...(components.length === 0 ? {} : { structure: {
        facilityId,
        components,
        relations: [],
        unknownComponentKinds: [],
        coverage: {
          status: "partial",
          note: "derived from currently observed located world objects",
        },
        evidence: allEvidence,
        asOf,
      } }),
    },
    retrievedRefs,
    truncated: result.truncated,
  };
}
