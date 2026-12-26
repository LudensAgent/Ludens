/**
 * GameAdapterModule: the composition-owned assembly contract for one
 * statically linked game adapter.
 *
 * An adapter module supplies a host (connection, environment, base
 * implementation catalog, shared event source, optional spatial facts) and
 * one ref-counted lease per Session runtime. The module never declares itself
 * trusted and never loads code from manifest paths. Composition validates the
 * three identity declarations before activation and fails closed.
 */

import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import type { StateSnapshotDeclaration } from "@ludensagent/core/context";
import type { ResourceMetricCatalog } from "@ludensagent/core/context-state";
import type { SessionId } from "@ludensagent/core/protocol";
import type {
  BlueprintDesignDomainSpec,
  L3SpatialEnvironmentIdentity,
  GameAdapterManifest,
  GameAdapterPort,
  SpatialBlueprintBounds,
  SpatialBlueprintObservedCell,
} from "@ludensagent/core/extensions";
import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";
import {
  SPATIAL_REPRESENTATIONS,
  parseSpatialReadTarget,
  parseSpatialRecallConcept,
  parseSpatialWorkLimits,
  type SpatialFactsPort,
  type SpatialReadTarget,
  type SpatialRecallConcept,
  type SpatialScope,
  type SpatialWorkLimits,
  type SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import type {
  BaseSkillImplementation,
  ExecutionBindingRef,
  SkillAdapterPort,
} from "@ludensagent/execution";
import type { AdapterDefaultDriverConfig } from "@ludensagent/composition/profiles";
import {
  EVALUATION_CAPABILITY,
  EVALUATION_MODES,
  resolveAdapterEvaluationSupport,
  validateAdapterEvaluationDeclaration,
  validateAdapterEvaluationReport,
  validateEvaluationSpecShape,
  type AdapterEvaluationInput,
  type AdapterEvaluationReport,
  type AdapterEvaluationSaveProbe,
  type AdapterEvaluationSpec,
  type EvaluationDiagnostic,
  type EvaluationDiagnosticLocaleOverlay,
  type EvaluationDiagnosticSeverity,
  type EvaluationDimension,
  type EvaluationDimensionLocaleOverlay,
  type EvaluationInvocationFact,
  type EvaluationMetric,
  type EvaluationMetricLocaleOverlay,
  type EvaluationMetricStatus,
  type EvaluationMode,
  type EvaluationOverallScore,
  type EvaluationProvenance,
  type EvaluationReportLocaleOverlay,
  type EvaluationSourceKind,
} from "@ludensagent/composition/evaluation";
import type {
  RetrospectiveCheckpointContext,
  RetrospectiveCheckpointEvaluator,
  RetrospectiveItemDescriptor,
  RetrospectiveTriggerHandle,
  RetrospectiveTriggerProposal,
  SessionRetrospectiveConfig,
} from "@ludensagent/composition/retrospective";

export type {
  AdapterDefaultDriverConfig,
  AdapterEvaluationInput,
  AdapterEvaluationReport,
  AdapterEvaluationSaveProbe,
  AdapterEvaluationSpec,
  EvaluationDiagnostic,
  EvaluationDiagnosticLocaleOverlay,
  EvaluationDiagnosticSeverity,
  EvaluationDimension,
  EvaluationDimensionLocaleOverlay,
  EvaluationInvocationFact,
  EvaluationMetric,
  EvaluationMetricLocaleOverlay,
  EvaluationMetricStatus,
  EvaluationMode,
  EvaluationOverallScore,
  EvaluationProvenance,
  EvaluationReportLocaleOverlay,
  EvaluationSourceKind,
  RetrospectiveCheckpointContext,
  RetrospectiveCheckpointEvaluator,
  RetrospectiveItemDescriptor,
  RetrospectiveTriggerHandle,
  RetrospectiveTriggerProposal,
  SessionRetrospectiveConfig,
};
export {
  EVALUATION_CAPABILITY,
  EVALUATION_MODES,
  resolveAdapterEvaluationSupport,
  validateAdapterEvaluationDeclaration,
  validateAdapterEvaluationReport,
  validateEvaluationSpecShape,
};

/** JSON-Schema subset rendered by the console for operator connection input. */
export type ConnectionSchema = Readonly<Record<string, unknown>>;

/**
 * Data-only mapping of one adapter event type to a generic learning-signal
 * category (F3a). It never supplies a lesson, a skill, or a next action.
 *
 * `eventType` and every referenced field must be declared by the package's
 * event contract. v1 supports only the `setback` category.
 */
export interface LearningSignalDeclaration {
  readonly eventType: string;
  readonly category: "setback";
  readonly severity: "notable" | "severe";
  /** Numeric field feeding the pain meter. Required for `notable`. */
  readonly magnitudeField?: string;
  /** Event fields copied into bounded signal facts. */
  readonly factFields?: readonly string[];
}

export interface AdapterWorldIdentity {
  readonly worldKey: string;
  readonly worldId: string;
  readonly generation: string;
}

/** Trusted implementation catalog produced from L6 registration (F2). */
export interface BaseImplementationCatalogInput {
  readonly entries: readonly BaseSkillImplementation[];
}

export interface AdapterHostInput {
  /** Validated against the module's connectionSchema by composition first. */
  readonly connection: unknown;
  /** Adapter-private persistent directory (operation ledger, caches). */
  readonly dataDir: string;
  readonly worldIdentity: AdapterWorldIdentity;
  readonly baseImplementations: BaseImplementationCatalogInput;
  readonly clock?: () => number;
  readonly signal?: AbortSignal;
}

export const ADAPTER_HEALTH_STATES = [
  "connecting",
  "ready",
  "disconnected",
  "failed",
] as const;

export type AdapterHealthState = (typeof ADAPTER_HEALTH_STATES)[number];

/** Connection health facts for the console; never a gameplay signal. */
export interface AdapterHealth {
  readonly state: AdapterHealthState;
  readonly since: number;
  readonly detail?: string;
}

/**
 * Adapter-reported environment facts. They are never trusted as the binding:
 * composition compares them with its explicit configuration, fails closed on a
 * mismatch, and derives `environmentBindingId` from trusted input only.
 */
export interface AdapterEnvironmentFacts {
  readonly world: AdapterWorldIdentity;
  readonly adapterId: string;
  readonly gameId: string;
  readonly gameVersion: string;
  readonly environmentRevision: string;
  readonly sourceEpoch: string;
  /**
   * Current adapter-side space (for example a dimension). Optional because
   * not every game exposes one; composition never derives it from package
   * data.
   */
  readonly dimension?: string;
  /**
   * The epoch the adapter's own spatial store fences reads with, when it
   * differs from the event-source epoch. Optional and adapter-owned:
   * composition uses it only for the trusted P7 spatial scope.
   */
  readonly spatialSourceEpoch?: string;
  /**
   * P2: optional mapping from generic state-snapshot slots to this adapter's
   * world-fact property names. Absent means Core renders generic world facts;
   * an unmapped slot is never fabricated.
   */
  readonly stateSnapshot?: StateSnapshotDeclaration;
  /**
   * Optional game-agnostic scalar metric catalog for interchangeable
   * consumable or fuel resources (for example nutrition/saturation or fuel energy).
   * Absent means Core and Composition account for assets strictly by item count.
   */
  readonly resourceMetrics?: ResourceMetricCatalog;
  /**
   * Optional 8-way horizontal bearing labels ordered clockwise from `-Z`
   * (`[-Z, +X/-Z, +X, +X/+Z, +Z, -X/+Z, -X, -X/-Z]`), for example compass
   * bearings `["N","NE","E","SE","S","SW","W","NW"]`.
   */
  readonly horizontalBearingLabels?: readonly [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
}

export interface AdapterEventSource {
  /** Shared, stable source object; never replaced across reconnects. */
  readonly source: GameEventSource;
  createNormalizer(sessionId: SessionId): GameEventNormalizer;
}

export interface AdapterLease {
  /** Core view. MUST NOT implement getEventSource / getExecutionPort. */
  readonly gameAdapterPort: GameAdapterPort;
  /** L4 view bound to the same host state. */
  readonly skillAdapterPort: SkillAdapterPort;
}

/**
 * One bounded, already-observed fact exposed to the next Run.
 *
 * It is evidence, not a goal, plan, or action. Composition maps it to a
 * generic `observation` ContextSignal; the adapter keeps every game-specific
 * detail behind this neutral shape.
 */
/**
 * One game-agnostic progression branch/category reported by an adapter.
 *
 * Progression is purely factual observation (for example unlocked achievements,
 * quest chapters, or observed milestones). It is never a mandatory goal or plan.
 */
export interface AdapterProgressionTrack {
  readonly id: string;
  readonly label: string;
  readonly reached: number;
  readonly total: number;
  readonly nextUnreached?: readonly string[];
}

/**
 * Game-agnostic progression snapshot exposed optionally by an adapter.
 * Games without a progression/milestone concept omit `readProgression` or
 * return `{ status: "unsupported", ... }`; adapters must never fabricate tracks.
 */
export interface AdapterProgressionSummary {
  /** Display observed quantities without interpreting their totals as capacity or goals. */
  readonly presentation?: "counts";
  readonly status: "available" | "partial" | "unsupported" | "unknown";
  readonly reached: number;
  readonly total: number;
  readonly tracks: readonly AdapterProgressionTrack[];
  readonly recentUnlocks?: readonly string[];
  readonly observedAt: number;
}

export interface AdapterRunObservation {
  /** Unique within the observation set returned for one Run. */
  readonly id: string;
  /** Bounded natural-language evidence summary. */
  readonly summary: string;
  /** Time of the newest underlying observation (Unix milliseconds). */
  readonly observedAt: number;
  /** Optional source label; composition defaults it to the adapter id. */
  readonly source?: string;
}

/**
 * Adapter-owned spatial identity captured in one read. `scope` is what the
 * adapter accepts in a P7 query; `binding` is what it validates that scope
 * against. They must come from the same adapter session/epoch.
 */
export interface AdapterSpatialIdentity {
  readonly scope: SpatialScope;
  readonly binding: SpatialWorldBinding;
}

export interface GameAdapterHost {
  /** One lease per MindRuntimeInst; initialize/shutdown are ref-counted. */
  openLease(binding: ExecutionBindingRef): AdapterLease;
  readonly eventSource?: AdapterEventSource;
  /** Absence means spatial capability is unsupported, never fabricated. */
  readonly spatialFacts?: SpatialFactsPort;
  /**
   * Optional synchronous read of grounded integer [x, y, z] positions previously
   * visited in `spaceId` and persisted by the adapter, oldest first. Must be zero-I/O
   * and factual. Adapters without persistent spatial footprints omit it.
   */
  readVisitedSpatialCells?(spaceId?: string): ReadonlyArray<readonly [number, number, number]>;
  /**
   * Optional bounded live line-of-sight region observation for spatial blueprints.
   * Returns only cells within `bounds` that are directly observed in the live view
   * (including confirmed empty cells and visible solid materials), omitting occluded,
   * unloaded, or out-of-range cells so remembered spatial facts remain intact.
   */
  observeSpatialRegion?(
    bounds: SpatialBlueprintBounds,
    signal?: AbortSignal
  ): Promise<readonly SpatialBlueprintObservedCell[]> | readonly SpatialBlueprintObservedCell[];
  subscribeObservations?(
    listener: (batch: WorldObservationBatch) => void
  ): () => void;
  /**
   * Optional trusted per-Run observation bridge.
   *
   * Composition reads it synchronously once at Run admission, including for
   * wakeup Runs, from already-completed in-memory facts. Implementations must
   * return only fresh, in-scope, bounded evidence; they must not trigger a
   * scan, await I/O, choose goals, or mutate state. Stale, out-of-scope,
   * unavailable, and empty evidence must be omitted rather than returned as
   * a current fact.
   */
  readRunObservations?(): readonly AdapterRunObservation[];
  /**
   * Optional synchronous read of observed game progression / milestones.
   * Composition projects this strictly into the ephemeral per-call runtime
   * context tail (never into system prompts or persisted history) so prompt
   * prefix caching is preserved.
   */
  readProgression?(): AdapterProgressionSummary | undefined;
  readEnvironmentIdentity(): Promise<AdapterEnvironmentFacts>;
  /**
   * Optional read-only identity of the adapter's spatial facts for one space.
   * The scope and binding are captured together so composition echoes the
   * adapter-owned session token, epoch, and version fields that the adapter
   * itself validates. Absent means composition derives the trusted L3 scope
   * and binding.
   */
  readSpatialIdentity?(spaceId: string): AdapterSpatialIdentity | undefined;
  readHealth(): AdapterHealth;
  /**
   * Optional session-scoped hook binding for adapter-detected factual
   * retrospective checkpoints. Composition calls this on Session start with a
   * handle bound to that Session's `RetrospectiveCoordinator` and invokes the
   * returned cleanup callback on Session stop.
   */
  bindRetrospectiveHook?(
    binding: ExecutionBindingRef,
    handle: RetrospectiveTriggerHandle
  ): () => void;
  /**
   * Optional in-place reconnect preserving the host instance and shared
   * eventSource object. Absent means a supervisor rebuilds the runtime instead.
   */
  reconnect?(): void | Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Deployment-owned binding for an adapter's spatial facts provider. The
 * module supplies the trusted space/frame/source identity and the bounded read
 * target; composition never derives them from package data or a model input.
 */
export interface AdapterSpatialOptions {
  readonly space: {
    readonly spaceId: string;
    readonly representation: SpatialScope["representation"];
    readonly frameRef: SpatialScope["frameRef"];
  };
  readonly target: SpatialReadTarget;
  readonly limits?: SpatialWorkLimits;
  readonly sourceProviderId: string;
  /** Optional declarative domain concepts mapping query terms to generic recall predicates. */
  readonly recallVocabulary?: readonly SpatialRecallConcept[];
  /** Optional occupied material names that cannot support a standing actor (e.g. fluids or hazards). */
  readonly nonStandableMaterials?: readonly string[];
  /** Optional concise factual note surfaced when a spatial query asks about macro blank-region coverage. */
  readonly coverageQueryNote?: string;
}

/** Authoritative event payload schema exported by an adapter for Reflex IR design. */
export interface ReflexEventSchemaDeclaration {
  readonly eventType: string;
  readonly description: string;
  readonly payloadSchema: Extract<SkillDataSchema, { readonly type: "object" }>;
}

/**
 * Optional game-specific factual specification injected into the isolated
 * `reflex__design` IR compiler subagent while keeping Composition game-agnostic.
 */
export interface ReflexDesignDomainSpec {
  readonly eventSchemas: readonly ReflexEventSchemaDeclaration[];
  /** Optional concise domain mechanics notes (factual only; no gameplay walkthroughs). */
  readonly domainNotes?: string;
  /** Optional read-only projection of live carried/equipped inventory facts. */
  readonly readEquipmentSummary?: (host: GameAdapterHost) => string | undefined;
}

export interface GameAdapterModule {
  readonly descriptor: {
    /** npm package name, for example "@ludensagent/gridworld-adapter". */
    readonly moduleId: string;
    /** Must equal manifest.adapter.runtimeVersion. */
    readonly runtimeVersion: string;
    /** Must equal manifest.adapter.adapterId. */
    readonly adapterId: string;
    readonly gameId: string;
  };
  /** Absolute URL of the directory holding ludens.game.json (data assets). */
  readonly packageRoot: URL;
  /**
   * Structured capability declaration. Unsupported optional concepts are
   * listed explicitly; composition must never fabricate them.
   */
  readonly capabilities: {
    readonly supported: readonly string[];
    readonly unsupported: readonly string[];
  };
  readonly connectionSchema: ConnectionSchema;
  /** Connection fields that must never be echoed or logged. */
  readonly secretFields?: readonly string[];
  /**
   * How composition should bind this module's trusted `host.spatialFacts` to
   * one Session. Absent means the adapter exposes no spatial resource binding;
   * a host without `spatialFacts` is never wired even when this is present.
   */
  readonly spatialFor?: (input: {
    readonly environment: L3SpatialEnvironmentIdentity;
    readonly world: AdapterHostInput["worldIdentity"];
    readonly dimension?: string;
  }) => AdapterSpatialOptions | undefined;
  createHost(input: AdapterHostInput): Promise<GameAdapterHost>;
  readonly learningSignals?: readonly LearningSignalDeclaration[];
  /**
   * Optional factual domain design specification injected into Ludens's
   * spatial blueprint subsystem (`blueprint__design` and `blueprint__plan`).
   * Supplying `blueprintDesign` opts this adapter into Ludens's spatial
   * blueprint planning, design subagent, storage, and patrol capabilities;
   * omitting it disables spatial blueprints entirely with zero prompt, tool,
   * storage, or patrol overhead.
   */
  readonly blueprintDesign?: BlueprintDesignDomainSpec;
  /**
   * Optional developer-facing evaluation / scoring specification (e.g. save-file
   * or live-memory benchmark evaluators). Strictly isolated from Agent prompts,
   * memory, and decision loops.
   */
  readonly evaluation?: AdapterEvaluationSpec;
  /**
   * Optional factual event schemas and read-only equipment projection injected
   * into the isolated `reflex__design` IR compiler subagent.
   */
  readonly reflexDomain?: ReflexDesignDomainSpec;
  /**
   * Optional per-game default driver pacing, safety, and sequence policy
   * conforming to the fixed `AdapterDefaultDriverConfig` schema. Resolved at
   * runtime via 3-layer precedence:
   *   `DEFAULT_DRIVER_CONFIG <- adapter.defaultDriver <- spec.driver`.
   */
  readonly defaultDriver?: AdapterDefaultDriverConfig;
  /**
   * Declarative catalog of adapter-provided domain retrospective items.
   * Pure metadata so consoles and Session Spec validation can list and toggle
   * items before a Session starts.
   */
  readonly retrospectiveItems?: readonly RetrospectiveItemDescriptor[];
  /**
   * Optional per-game default retrospective switches and thresholds. Resolved
   * at runtime underneath explicit `spec.retrospective` overrides.
   */
  readonly defaultRetrospective?: SessionRetrospectiveConfig;
  /**
   * Optional pure evaluator invoked at approach expenditure checkpoints
   * (stage-count or online-duration gates after commitment shielding passes).
   * Returns factual proposals managed by Composition's `RetrospectiveCoordinator`.
   */
  readonly evaluateRetrospectiveCheckpoint?: RetrospectiveCheckpointEvaluator;
}

/** Canonical capability token for adapter-supported spatial blueprint design & planning. */
export const BLUEPRINT_CAPABILITY = "blueprint" as const;

/**
 * Validates the structural shape of an optional `BlueprintDesignDomainSpec`.
 * Returns a human-readable error message on defect, or `undefined` when valid
 * or omitted.
 */
export function validateBlueprintDesignSpecShape(
  spec: unknown
): string | undefined {
  if (spec === undefined) {
    return undefined;
  }
  if (!isRecord(spec)) {
    return "module.blueprintDesign must be an object";
  }
  for (const field of ["domainId", "representation", "designPrompt"] as const) {
    const value = spec[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      return `module.blueprintDesign.${field} must be a non-empty string`;
    }
  }
  return undefined;
}

/**
 * Validates the adapter's blueprint declaration (`blueprintDesign` shape and
 * consistency with `capabilities.supported` / `capabilities.unsupported`).
 * Returns a human-readable error message on defect, or `undefined` when valid.
 */
export function validateAdapterBlueprintDeclaration(
  module: Pick<GameAdapterModule, "capabilities" | "blueprintDesign">
): string | undefined {
  const spec = module.blueprintDesign;
  const hasSpec = spec !== undefined;
  const supported = module.capabilities.supported.includes(BLUEPRINT_CAPABILITY);
  const unsupported = module.capabilities.unsupported.includes(BLUEPRINT_CAPABILITY);
  if (supported && unsupported) {
    return `module.capabilities declares ${BLUEPRINT_CAPABILITY} both supported and unsupported`;
  }
  if (unsupported && hasSpec) {
    return `module.capabilities declares ${BLUEPRINT_CAPABILITY} unsupported while supplying blueprintDesign`;
  }
  if (supported && !hasSpec) {
    return `module.capabilities declares ${BLUEPRINT_CAPABILITY} supported without supplying blueprintDesign`;
  }
  return validateBlueprintDesignSpecShape(spec);
}

/**
 * Resolves whether an adapter module opts into Ludens's spatial blueprint
 * design and planning subsystem. Supplying `blueprintDesign` is the single
 * source of truth; contradictory capability declarations fail closed.
 */
export function resolveAdapterBlueprintSupport(
  module: Pick<GameAdapterModule, "capabilities" | "blueprintDesign">
): boolean {
  const issue = validateAdapterBlueprintDeclaration(module);
  if (issue !== undefined) {
    throw new TypeError(issue);
  }
  return module.blueprintDesign !== undefined;
}

/**
 * Resolves the adapter's spatial binding for one Session. It returns options
 * only when both the module supplies them and the host actually exposes
 * `spatialFacts`; a malformed module answer is a defect and fails closed.
 */
export function resolveAdapterSpatialOptions(input: {
  readonly module: Pick<GameAdapterModule, "spatialFor">;
  readonly host: Pick<GameAdapterHost, "spatialFacts">;
  readonly environment: L3SpatialEnvironmentIdentity;
  readonly world: AdapterHostInput["worldIdentity"];
  readonly dimension?: string;
}): AdapterSpatialOptions | undefined {
  if (input.host.spatialFacts === undefined) return undefined;
  const factory = input.module.spatialFor;
  if (factory === undefined) return undefined;
  const value = factory({
    environment: input.environment,
    world: input.world,
    ...(input.dimension === undefined ? {} : { dimension: input.dimension }),
  });
  if (value === undefined) return undefined;
  if (!isRecord(value) || !isRecord(value.space) || !isRecord(value.target)) {
    throw new TypeError("adapter spatialFor must return space and target objects");
  }
  const { space } = value;
  if (
    typeof space.spaceId !== "string" ||
    space.spaceId.length === 0 ||
    !SPATIAL_REPRESENTATIONS.includes(space.representation)
  ) {
    throw new TypeError("adapter spatialFor returned an invalid space/frame");
  }
  const frameRef = parseResourceRef(
    space.frameRef,
    "spatialFor.space.frameRef"
  );
  if (
    typeof value.sourceProviderId !== "string" ||
    value.sourceProviderId.length === 0
  ) {
    throw new TypeError("adapter spatialFor returned no sourceProviderId");
  }
  const target = parseSpatialReadTarget(value.target, "spatialFor.target");
  const limits =
    value.limits === undefined
      ? undefined
      : parseSpatialWorkLimits(value.limits, "spatialFor.limits");
  let recallVocabulary: readonly SpatialRecallConcept[] | undefined;
  if (value.recallVocabulary !== undefined) {
    if (!Array.isArray(value.recallVocabulary) || value.recallVocabulary.length > 64) {
      throw new TypeError("adapter spatialFor.recallVocabulary must be an array of at most 64 concepts");
    }
    recallVocabulary = Object.freeze(
      value.recallVocabulary.map((entry, index) =>
        parseSpatialRecallConcept(entry, `spatialFor.recallVocabulary[${index}]`)
      )
    );
  }
  let nonStandableMaterials: readonly string[] | undefined;
  if (value.nonStandableMaterials !== undefined) {
    if (!Array.isArray(value.nonStandableMaterials) || value.nonStandableMaterials.length > 64) {
      throw new TypeError(
        "adapter spatialFor.nonStandableMaterials must be an array of at most 64 material names"
      );
    }
    const normalized: string[] = [];
    for (let index = 0; index < value.nonStandableMaterials.length; index += 1) {
      const entry = value.nonStandableMaterials[index];
      if (typeof entry !== "string" || entry.trim().length === 0 || entry.trim().length > 64) {
        throw new TypeError(
          `adapter spatialFor.nonStandableMaterials[${index}] must be a non-empty string (<= 64 chars)`
        );
      }
      normalized.push(entry.trim().toLowerCase());
    }
    nonStandableMaterials = Object.freeze(normalized);
  }
  let coverageQueryNote: string | undefined;
  if (value.coverageQueryNote !== undefined) {
    if (
      typeof value.coverageQueryNote !== "string" ||
      value.coverageQueryNote.trim().length === 0 ||
      value.coverageQueryNote.trim().length > 240
    ) {
      throw new TypeError(
        "adapter spatialFor.coverageQueryNote must be a non-empty string (<= 240 chars)"
      );
    }
    coverageQueryNote = value.coverageQueryNote.trim();
  }
  return {
    ...value,
    space: { ...space, frameRef },
    target,
    ...(limits === undefined ? {} : { limits }),
    ...(recallVocabulary === undefined ? {} : { recallVocabulary }),
    ...(nonStandableMaterials === undefined ? {} : { nonStandableMaterials }),
    ...(coverageQueryNote === undefined ? {} : { coverageQueryNote }),
  };
}

/** Manifest identity fields the validator can reconcile without a loader. */
export interface GamePackageManifestIdentity {
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapter: {
    readonly adapterId: string;
    readonly runtimeVersion: string;
    readonly runtime: {
      readonly moduleId: string;
    };
  };
  readonly game: {
    readonly gameId: string;
  };
}

export interface AdapterModuleValidationInput {
  readonly module: GameAdapterModule;
  readonly manifest: GamePackageManifestIdentity;
  readonly host: GameAdapterHost;
  readonly lease: AdapterLease;
  readonly binding: ExecutionBindingRef;
}

export type AdapterModuleValidationFailureCode =
  | "invalid_input"
  | "identity_mismatch"
  | "forbidden_port_method"
  | "binding_mismatch"
  | "invalid_host";

export type AdapterModuleValidation =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly code: AdapterModuleValidationFailureCode;
      readonly reason: string;
    };

export interface AdapterModuleValidator {
  validate(input: AdapterModuleValidationInput): AdapterModuleValidation;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

function isStringList(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && item.length > 0)
  );
}

function failure(
  code: AdapterModuleValidationFailureCode,
  reason: string
): AdapterModuleValidation {
  return { valid: false, code, reason };
}

function identityFailure(
  field: string,
  left: string,
  right: string
): AdapterModuleValidation {
  return failure(
    "identity_mismatch",
    `${field} mismatch: ${left} vs ${right}`
  );
}

/** Requires every value to be identical; reports the first difference. */
function sameIdentity(
  field: string,
  ...values: readonly string[]
): AdapterModuleValidation | undefined {
  const first = values[0]!;
  const other = values.find((value) => value !== first);
  return other === undefined ? undefined : identityFailure(field, first, other);
}

function checkManifestIdentity(
  module: GameAdapterModule,
  manifest: GamePackageManifestIdentity,
  adapterManifest: GameAdapterManifest
): AdapterModuleValidation | undefined {
  if (!isNonEmptyString(manifest.packageId)) {
    return failure("invalid_input", "manifest.packageId must be non-empty");
  }
  if (!isNonEmptyString(manifest.packageVersion)) {
    return failure(
      "invalid_input",
      "manifest.packageVersion must be non-empty"
    );
  }
  const adapter = manifest.adapter;
  const game = manifest.game;
  if (
    !isRecord(adapter) ||
    !isNonEmptyString(adapter.adapterId) ||
    !isNonEmptyString(adapter.runtimeVersion) ||
    !isRecord(adapter.runtime) ||
    !isNonEmptyString(adapter.runtime.moduleId)
  ) {
    return failure(
      "invalid_input",
      "manifest.adapter requires adapterId, runtimeVersion and runtime.moduleId"
    );
  }
  if (!isRecord(game) || !isNonEmptyString(game.gameId)) {
    return failure("invalid_input", "manifest.game.gameId must be non-empty");
  }
  return (
    sameIdentity(
      "moduleId",
      adapter.runtime.moduleId,
      module.descriptor.moduleId
    ) ??
    sameIdentity(
      "adapterId",
      adapter.adapterId,
      module.descriptor.adapterId,
      adapterManifest.adapterId
    ) ??
    sameIdentity(
      "gameId",
      game.gameId,
      module.descriptor.gameId,
      adapterManifest.gameId
    ) ??
    sameIdentity(
      "runtimeVersion",
      adapter.runtimeVersion,
      module.descriptor.runtimeVersion,
      adapterManifest.extensionVersion
    )
  );
}

function checkHost(host: GameAdapterHost): AdapterModuleValidation | undefined {
  if (!isRecord(host)) {
    return failure("invalid_host", "host must be an object");
  }
  if (!isFunction(host.openLease)) {
    return failure("invalid_host", "host.openLease must be a function");
  }
  if (!isFunction(host.readEnvironmentIdentity)) {
    return failure(
      "invalid_host",
      "host.readEnvironmentIdentity must be a function"
    );
  }
  if (!isFunction(host.readHealth)) {
    return failure("invalid_host", "host.readHealth must be a function");
  }
  if (!isFunction(host.shutdown)) {
    return failure("invalid_host", "host.shutdown must be a function");
  }
  if (host.reconnect !== undefined && !isFunction(host.reconnect)) {
    return failure("invalid_host", "host.reconnect must be a function");
  }
  if (host.eventSource !== undefined) {
    if (!isRecord(host.eventSource)) {
      return failure("invalid_host", "host.eventSource must be an object");
    }
    if (
      !isRecord(host.eventSource.source) ||
      !isNonEmptyString(host.eventSource.source.id) ||
      !isFunction(host.eventSource.source.subscribe)
    ) {
      return failure(
        "invalid_host",
        "host.eventSource.source requires id and subscribe"
      );
    }
    if (!isFunction(host.eventSource.createNormalizer)) {
      return failure(
        "invalid_host",
        "host.eventSource.createNormalizer must be a function"
      );
    }
  }
  if (host.spatialFacts !== undefined) {
    if (
      !isRecord(host.spatialFacts) ||
      !isFunction(host.spatialFacts.describe) ||
      !isFunction(host.spatialFacts.readWindow) ||
      !isFunction(host.spatialFacts.validateRefs)
    ) {
      return failure(
        "invalid_host",
        "host.spatialFacts requires describe, readWindow and validateRefs"
      );
    }
  }
  if (
    host.subscribeObservations !== undefined &&
    !isFunction(host.subscribeObservations)
  ) {
    return failure(
      "invalid_host",
      "host.subscribeObservations must be a function"
    );
  }
  if (
    host.readRunObservations !== undefined &&
    !isFunction(host.readRunObservations)
  ) {
    return failure(
      "invalid_host",
      "host.readRunObservations must be a function"
    );
  }
  if (
    host.readProgression !== undefined &&
    !isFunction(host.readProgression)
  ) {
    return failure(
      "invalid_host",
      "host.readProgression must be a function"
    );
  }
  if (
    host.readSpatialIdentity !== undefined &&
    !isFunction(host.readSpatialIdentity)
  ) {
    return failure(
      "invalid_host",
      "host.readSpatialIdentity must be a function"
    );
  }
  if (
    host.bindRetrospectiveHook !== undefined &&
    !isFunction(host.bindRetrospectiveHook)
  ) {
    return failure(
      "invalid_host",
      "host.bindRetrospectiveHook must be a function"
    );
  }
  return undefined;
}

/**
 * Creates the activation-time validator. It is pure: it reads the supplied
 * module, manifest, host and lease, and never mutates or activates them.
 */
export function createAdapterModuleValidator(): AdapterModuleValidator {
  return {
    validate(input) {
      if (!isRecord(input)) {
        return failure("invalid_input", "validation input must be an object");
      }
      const { module, manifest, host, lease, binding } = input;
      if (!isRecord(module) || !isRecord(module.descriptor)) {
        return failure("invalid_input", "module.descriptor must be an object");
      }
      for (const field of [
        "moduleId",
        "runtimeVersion",
        "adapterId",
        "gameId",
      ] as const) {
        if (!isNonEmptyString(module.descriptor[field])) {
          return failure(
            "invalid_input",
            `module.descriptor.${field} must be non-empty`
          );
        }
      }
      if (!(module.packageRoot instanceof URL)) {
        return failure("invalid_input", "module.packageRoot must be a URL");
      }
      if (
        !isRecord(module.capabilities) ||
        !isStringList(module.capabilities.supported) ||
        !isStringList(module.capabilities.unsupported)
      ) {
        return failure(
          "invalid_input",
          "module.capabilities requires supported and unsupported string lists"
        );
      }
      const blueprintIssue = validateAdapterBlueprintDeclaration(module);
      if (blueprintIssue !== undefined) {
        return failure("invalid_input", blueprintIssue);
      }
      const evaluationIssue = validateAdapterEvaluationDeclaration(module);
      if (evaluationIssue !== undefined) {
        return failure("invalid_input", evaluationIssue);
      }
      if (!isRecord(module.connectionSchema)) {
        return failure(
          "invalid_input",
          "module.connectionSchema must be an object"
        );
      }
      if (!isFunction(module.createHost)) {
        return failure("invalid_input", "module.createHost must be a function");
      }
      if (!isRecord(manifest)) {
        return failure("invalid_input", "manifest must be an object");
      }

      const hostFailure = checkHost(host);
      if (hostFailure !== undefined) {
        return hostFailure;
      }

      if (!isRecord(lease) || !isRecord(lease.gameAdapterPort)) {
        return failure("invalid_input", "lease.gameAdapterPort is required");
      }
      if (!isRecord(lease.skillAdapterPort)) {
        return failure("invalid_input", "lease.skillAdapterPort is required");
      }
      if (!isRecord(binding)) {
        return failure("invalid_input", "binding must be an object");
      }
      if (
        !isNonEmptyString(binding.portId) ||
        !isNonEmptyString(binding.scopeId)
      ) {
        return failure(
          "invalid_input",
          "binding requires non-empty portId and scopeId"
        );
      }

      const adapterManifest = lease.gameAdapterPort.manifest;
      if (
        !isRecord(adapterManifest) ||
        !isNonEmptyString(adapterManifest.adapterId) ||
        !isNonEmptyString(adapterManifest.gameId) ||
        !isNonEmptyString(adapterManifest.extensionVersion)
      ) {
        return failure(
          "invalid_input",
          "lease.gameAdapterPort.manifest requires adapterId, gameId and extensionVersion"
        );
      }

      const identityFailure = checkManifestIdentity(
        module,
        manifest,
        adapterManifest
      );
      if (identityFailure !== undefined) {
        return identityFailure;
      }

      if ("getEventSource" in lease.gameAdapterPort) {
        return failure(
          "forbidden_port_method",
          "lease.gameAdapterPort must not implement getEventSource; use host.eventSource"
        );
      }
      if ("getExecutionPort" in lease.gameAdapterPort) {
        return failure(
          "forbidden_port_method",
          "lease.gameAdapterPort must not implement getExecutionPort; composition owns the P6 port"
        );
      }

      const skillBinding = lease.skillAdapterPort.binding;
      if (
        !isRecord(skillBinding) ||
        skillBinding.portId !== binding.portId ||
        skillBinding.scopeId !== binding.scopeId
      ) {
        return failure(
          "binding_mismatch",
          `lease.skillAdapterPort.binding=${String(skillBinding?.portId)}/${String(skillBinding?.scopeId)} expected=${binding.portId}/${binding.scopeId}`
        );
      }
      if (!isFunction(lease.skillAdapterPort.getEnvironment)) {
        return failure(
          "invalid_input",
          "lease.skillAdapterPort.getEnvironment must be a function"
        );
      }
      if (!isFunction(lease.skillAdapterPort.getBaseImplementation)) {
        return failure(
          "invalid_input",
          "lease.skillAdapterPort.getBaseImplementation must be a function"
        );
      }

      return { valid: true };
    },
  };
}
