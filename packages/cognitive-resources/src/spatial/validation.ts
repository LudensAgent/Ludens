/**
 * Runtime validation at the L5.4 trust boundary.
 *
 * TypeScript types are not a validation boundary. These parsers reject
 * unknown fields, unbounded values, malformed frames, cross-scope references
 * and invalid budget shapes before a fact read or query starts. Provider
 * output is validated again before it reaches analysis.
 */

import {
  DomainProviderError,
  isDomainProviderError,
} from "@ludensagent/cognitive-resources/contracts/errors";
import {
  RESOURCE_DIAGNOSTICS_KEYS,
  parseEvidenceRef,
  parseResourceRef,
  parseResourceScope,
  type EvidenceRef,
  type ResourceDiagnostics,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  SPATIAL_COVERAGE_GAP_KEYS,
  SPATIAL_COVERAGE_GAP_REASONS,
  SPATIAL_COVERAGE_KEYS,
  SPATIAL_DEFAULT_LIMITS,
  SPATIAL_DEPENDENCY_KINDS,
  SPATIAL_DIRECTIONS,
  SPATIAL_ELEMENT_STATES,
  SPATIAL_FRAME_KEYS,
  SPATIAL_FRAME_KINDS,
  SPATIAL_FRAME_TRANSFORM_KEYS,
  SPATIAL_FRAME_TRANSFORM_KINDS,
  SPATIAL_OBJECT_GEOMETRY_DETAILS,
  SPATIAL_REPRESENTATIONS,
  SPATIAL_WORK_LIMIT_CEILINGS,
  SPATIAL_DEPENDENCY_KEYS,
  SPATIAL_SCOPE_KEYS,
  SPATIAL_WORLD_BINDING_KEYS,
  expectedAxisCount,
  type SpatialAxis,
  type SpatialBounds,
  type SpatialCoverage,
  type SpatialCoverageGap,
  type SpatialDependencyRef,
  type SpatialFrame,
  type SpatialFrameTransformRef,
  type SpatialReadTarget,
  type SpatialRepresentationKind,
  type SpatialScope,
  type SpatialWorkLimits,
  type SpatialWorldBinding,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import {
  SPATIAL_ANCHOR_CATEGORIES,
  SPATIAL_ANCHOR_COUNT_KEYS,
  SPATIAL_ANCHOR_FACT_KEYS,
  SPATIAL_ANCHOR_ORIGINS,
  SPATIAL_ANCHOR_SEARCH_RESULT_KEYS,
  SPATIAL_BOUNDARY_SPAN_KEYS,
  SPATIAL_CHANGE_KINDS,
  SPATIAL_CHANGE_BATCH_KEYS,
  SPATIAL_DESCRIBE_QUERY_KEYS,
  SPATIAL_DESCRIBE_RESULT_KEYS,
  SPATIAL_ELEMENT_FACT_KEYS,
  SPATIAL_FACTS_CONTEXT_KEYS,
  SPATIAL_FACTS_LIMITS,
  SPATIAL_FACT_CHANGE_KEYS,
  SPATIAL_FACT_FIELDS,
  SPATIAL_INTERFACE_KINDS,
  SPATIAL_OBSERVED_INTERFACE_KEYS,
  SPATIAL_OPERATION_CAPABILITY_KEYS,
  SPATIAL_PARTITION_READ_STATES,
  SPATIAL_PARTITION_SNAPSHOT_KEYS,
  SPATIAL_PARTITION_SUMMARY_KEYS,
  SPATIAL_READ_LIMITS_KEYS,
  SPATIAL_READ_PARTITION_SUMMARIES_QUERY_KEYS,
  SPATIAL_READ_PARTITION_SUMMARIES_RESULT_KEYS,
  SPATIAL_READ_WINDOW_QUERY_KEYS,
  SPATIAL_READ_WINDOW_RESULT_KEYS,
  SPATIAL_REF_STATUSES,
  SPATIAL_REF_VALIDATION_KEYS,
  SPATIAL_SPACE_DESCRIPTION_KEYS,
  SPATIAL_VALIDATE_REFS_QUERY_KEYS,
  SPATIAL_VALIDATE_REFS_RESULT_KEYS,
  SPATIAL_WINDOW_SNAPSHOT_KEYS,
  type SpatialAnchorFact,
  type SpatialAnchorSearchQuery,
  type SpatialAnchorSearchResult,
  type SpatialBoundarySpan,
  type SpatialChangeBatch,
  type SpatialDescribeQuery,
  type SpatialDescribeResult,
  type SpatialElementFact,
  type SpatialFactsContext,
  type SpatialFactChange,
  type SpatialFactField,
  type SpatialObservedInterface,
  type SpatialOperationCapability,
  type SpatialPartitionSnapshot,
  type SpatialPartitionSummary,
  type SpatialReadLimits,
  type SpatialReadPartitionSummariesQuery,
  type SpatialReadPartitionSummariesResult,
  type SpatialReadWindowQuery,
  type SpatialReadWindowResult,
  type SpatialRefValidation,
  type SpatialSpaceDescription,
  type SpatialValidateRefsQuery,
  type SpatialValidateRefsResult,
  type SpatialWindowSnapshot,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import {
  SPATIAL_COMPARE_QUERY_KEYS,
  SPATIAL_DETAIL_LEVELS,
  SPATIAL_EVIDENCE_USES,
  SPATIAL_INSPECT_QUERY_KEYS,
  SPATIAL_INTERPRET_QUERY_KEYS,
  SPATIAL_OPERATIONS,
  SPATIAL_OVERVIEW_QUERY_KEYS,
  SPATIAL_RECALL_ACTIVITIES,
  SPATIAL_RECALL_CONCEPT_KEYS,
  SPATIAL_RECALL_ENCLOSURES,
  SPATIAL_RECALL_PREDICATE_KEYS,
  SPATIAL_RECALL_QUERY_KEYS,
  SPATIAL_RECALL_TAG_MATCHES,
  SPATIAL_RELATE_QUERY_KEYS,
  type SpatialCallContext,
  type SpatialQuery,
  type SpatialRecallConcept,
  type SpatialRecallPredicate,
} from "@ludensagent/cognitive-resources/spatial/contracts/query";
import {
  SPATIAL_CONNECTION_DIRECTIONS,
  SPATIAL_RELATION_KINDS,
  SPATIAL_VIEWS,
  type SpatialEntityRef,
  type SpatialProjectionRef,
  type SpatialView,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

const SPATIAL_AXIS_KEYS = ["name", "unit", "direction"] as const;

const SPATIAL_BOUNDS_2_KEYS = [
  "kind",
  "frameRef",
  "min",
  "max",
] as const;
const SPATIAL_BOUNDS_3_KEYS = [
  "kind",
  "frameRef",
  "min",
  "max",
] as const;

const SPATIAL_WORK_LIMIT_KEYS = [
  "maxElements",
  "maxPartitions",
  "maxGraphNodes",
  "maxGraphEdges",
  "maxRelationCandidates",
  "maxSnapshotBytes",
  "maxScratchBytes",
  "maxResultBytes",
  "maxModelCalls",
  "remainingWallTimeMs",
] as const;

function invalid(path: string, message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", `${path} ${message}`, {
    details: { field: path },
  });
}

function invalidResult(path: string, message: string): DomainProviderError {
  return new DomainProviderError(
    "provider_degraded",
    `${path} ${message}`,
    { details: { field: path, kind: "provider_invalid_result" } },
  );
}

function reclassifyProviderError(
  error: unknown,
  path: string,
): DomainProviderError {
  if (isDomainProviderError(error)) {
    return invalidResult(path, error.message);
  }
  return invalidResult(path, "malformed provider output");
}

/**
 * Shared contracts parsers throw `invalid_input` for caller payloads. When the
 * same shapes arrive as backend output, the owning parser must reclassify them
 * as `provider_invalid_result`, not blame the caller.
 */
function parseProviderEvidenceRef(
  value: unknown,
  path: string,
): EvidenceRef {
  try {
    return parseEvidenceRef(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function parseProviderFrame(value: unknown, path: string): SpatialFrame {
  try {
    return parseSpatialFrame(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function parseProviderScope(value: unknown, path: string): SpatialScope {
  try {
    return parseSpatialScope(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function parseProviderResourceRef(value: unknown, path: string): ResourceRef {
  try {
    return parseResourceRef(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function parseProviderBounds(value: unknown, path: string): SpatialBounds {
  try {
    return parseSpatialBounds(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function parseProviderDependencyRef(
  value: unknown,
  path: string,
): SpatialDependencyRef {
  try {
    return parseSpatialDependencyRef(value, path);
  } catch (error) {
    throw reclassifyProviderError(error, path);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw error(path, "must be a non-null object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw error(path, "must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw error(path, "must not contain symbol keys");
  }
  return value;
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw error(`${path}.${unknown}`, "is not a supported field");
  }
}

function readNonEmptyString(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw error(path, "must be a non-empty string");
  }
  return value;
}

function readOptionalString(
  value: Record<string, unknown>,
  key: string,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): string | undefined {
  if (value[key] === undefined) {
    return undefined;
  }
  return readNonEmptyString(value[key], `${path}.${key}`, error);
}

function readNonNegativeInteger(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw error(path, "must be a non-negative safe integer");
  }
  return value;
}

function readPositiveInteger(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): number {
  const integer = readNonNegativeInteger(value, path, error);
  if (integer === 0) {
    throw error(path, "must be a positive integer");
  }
  return integer;
}

function readFiniteNumber(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw error(path, "must be a finite number");
  }
  return value;
}

function readBoolean(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): boolean {
  if (typeof value !== "boolean") {
    throw error(path, "must be a boolean");
  }
  return value;
}

function readArray(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw error(path, "must be an array");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== value.length ||
    keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))
  ) {
    throw error(path, "must not be sparse or contain non-index properties");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw error(path, "must not contain symbol keys");
  }
  return value;
}

function readStringArray(
  value: unknown,
  path: string,
  maxItems: number,
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly string[] {
  const items = readArray(value, path, error);
  if (items.length > maxItems) {
    throw error(path, `must contain at most ${maxItems} items`);
  }
  return items.map((entry, index) =>
    readNonEmptyString(entry, `${path}[${index}]`, error),
  );
}

function readOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw error(path, `must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function readUniqueOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
  maxItems: number,
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly T[] {
  const items = readStringArray(value, path, maxItems, error).map(
    (entry, index) =>
      readOneOf(entry, allowed, `${path}[${index}]`, error),
  );
  if (items.length === 0) {
    throw error(path, "must contain at least one item");
  }
  if (new Set(items).size !== items.length) {
    throw error(path, "must not contain duplicates");
  }
  return items;
}

function readOptionalAbortSignal(
  value: Record<string, unknown>,
  key: string,
  path: string,
): AbortSignal | undefined {
  const signal = value[key];
  if (signal === undefined) {
    return undefined;
  }
  if (typeof signal !== "object" || signal === null) {
    throw invalid(`${path}.${key}`, "must be an AbortSignal");
  }
  const candidate = signal as {
    readonly aborted?: unknown;
    readonly throwIfAborted?: unknown;
  };
  if (
    typeof candidate.aborted !== "boolean" ||
    typeof candidate.throwIfAborted !== "function"
  ) {
    throw invalid(`${path}.${key}`, "must be an AbortSignal");
  }
  return signal as AbortSignal;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function readCoordinateTuple(
  value: unknown,
  path: string,
  dimensions: number,
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly number[] {
  const items = readArray(value, path, error);
  if (items.length !== dimensions) {
    throw error(path, `must contain exactly ${dimensions} coordinates`);
  }
  const tuple = items.map((entry, index) =>
    readFiniteNumber(entry, `${path}[${index}]`, error),
  );
  return tuple as unknown as readonly number[];
}

export function parseSpatialAxis(value: unknown, path = "axis"): SpatialAxis {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_AXIS_KEYS, path);
  const direction =
    record.direction === undefined
      ? undefined
      : readOneOf(record.direction, SPATIAL_DIRECTIONS, `${path}.direction`);
  const unit = readOptionalString(record, "unit", path);
  const axis: SpatialAxis = {
    name: readNonEmptyString(record.name, `${path}.name`),
    ...(unit === undefined ? {} : { unit }),
    ...(direction === undefined ? {} : { direction }),
  };
  return deepFreeze(axis);
}

export function parseSpatialFrameTransformRef(
  value: unknown,
  path = "transform",
): SpatialFrameTransformRef {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_FRAME_TRANSFORM_KEYS, path);
  const revision = readOptionalString(record, "revision", path);
  const accuracy =
    record.accuracy === undefined
      ? undefined
      : readFiniteNumber(record.accuracy, `${path}.accuracy`);
  if (accuracy !== undefined && accuracy < 0) {
    throw invalid(`${path}.accuracy`, "must be non-negative");
  }
  return deepFreeze({
    targetFrameRef: parseResourceRef(
      record.targetFrameRef,
      `${path}.targetFrameRef`,
    ),
    transformRef: parseResourceRef(record.transformRef, `${path}.transformRef`),
    kind: readOneOf(
      record.kind,
      SPATIAL_FRAME_TRANSFORM_KINDS,
      `${path}.kind`,
    ),
    ...(revision === undefined ? {} : { revision }),
    ...(accuracy === undefined ? {} : { accuracy }),
  });
}

export function parseSpatialFrame(
  value: unknown,
  path = "frame",
): SpatialFrame {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_FRAME_KEYS, path);
  const kind = readOneOf(record.kind, SPATIAL_FRAME_KINDS, `${path}.kind`);
  const axes = readArray(record.axes, `${path}.axes`).map((entry, index) =>
    parseSpatialAxis(entry, `${path}.axes[${index}]`),
  );
  const expectedAxes = expectedAxisCount(kind);
  if (axes.length !== expectedAxes) {
    throw invalid(
      `${path}.axes`,
      `must contain exactly ${expectedAxes} axes for ${kind}`,
    );
  }
  const unit = readOptionalString(record, "unit", path);
  const orientation = readOptionalString(record, "orientation", path);
  const revision = readOptionalString(record, "revision", path);
  const up =
    record.up === undefined
      ? undefined
      : readOneOf(record.up, SPATIAL_DIRECTIONS, `${path}.up`);
  const accuracy =
    record.accuracy === undefined
      ? undefined
      : readFiniteNumber(record.accuracy, `${path}.accuracy`);
  if (accuracy !== undefined && accuracy < 0) {
    throw invalid(`${path}.accuracy`, "must be non-negative");
  }
  let origin: readonly number[] | undefined;
  if (record.origin !== undefined) {
    const items = readArray(record.origin, `${path}.origin`);
    if (items.length !== axes.length) {
      throw invalid(
        `${path}.origin`,
        "must contain one value per axis",
      );
    }
    origin = items.map((entry, index) =>
      readFiniteNumber(entry, `${path}.origin[${index}]`),
    );
  }
  let resolution: number | readonly number[] | undefined;
  if (record.resolution !== undefined) {
    if (Array.isArray(record.resolution)) {
      const items = readArray(record.resolution, `${path}.resolution`);
      if (items.length !== axes.length) {
        throw invalid(
          `${path}.resolution`,
          "must contain one value per axis",
        );
      }
      resolution = items.map((entry, index) => {
        const number = readFiniteNumber(
          entry,
          `${path}.resolution[${index}]`,
        );
        if (number <= 0) {
          throw invalid(`${path}.resolution[${index}]`, "must be positive");
        }
        return number;
      });
    } else {
      const number = readFiniteNumber(record.resolution, `${path}.resolution`);
      if (number <= 0) {
        throw invalid(`${path}.resolution`, "must be positive");
      }
      resolution = number;
    }
  }
  const transforms =
    record.transforms === undefined
      ? undefined
      : readArray(record.transforms, `${path}.transforms`).map(
          (entry, index) =>
            parseSpatialFrameTransformRef(
              entry,
              `${path}.transforms[${index}]`,
            ),
        );
  if (
    transforms !== undefined &&
    transforms.length > SPATIAL_FACTS_LIMITS.maxLimitations
  ) {
    throw invalid(
      `${path}.transforms`,
      `must contain at most ${SPATIAL_FACTS_LIMITS.maxLimitations} entries`,
    );
  }
  const frame: SpatialFrame = {
    kind,
    axes,
    ...(unit === undefined ? {} : { unit }),
    ...(origin === undefined ? {} : { origin }),
    ...(resolution === undefined ? {} : { resolution }),
    ...(orientation === undefined ? {} : { orientation }),
    ...(up === undefined ? {} : { up }),
    ...(revision === undefined ? {} : { revision }),
    ...(accuracy === undefined ? {} : { accuracy }),
    ...(transforms === undefined ? {} : { transforms }),
  };
  return deepFreeze(frame);
}

export function parseSpatialScope(
  value: unknown,
  path = "scope",
): SpatialScope {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_SCOPE_KEYS, path);
  const representation = readOneOf(
    record.representation,
    SPATIAL_REPRESENTATIONS,
    `${path}.representation`,
  );
  const scope: SpatialScope = {
    worldId: readNonEmptyString(record.worldId, `${path}.worldId`),
    generation: readNonEmptyString(record.generation, `${path}.generation`),
    spaceId: readNonEmptyString(record.spaceId, `${path}.spaceId`),
    representation,
    frameRef: parseResourceRef(record.frameRef, `${path}.frameRef`),
    sourceProviderId: readNonEmptyString(
      record.sourceProviderId,
      `${path}.sourceProviderId`,
    ),
    sourceEpoch: readNonEmptyString(
      record.sourceEpoch,
      `${path}.sourceEpoch`,
    ),
    ...optionalL3IdentityFields(record, path),
  };
  return deepFreeze(scope);
}

function optionalL3IdentityFields(
  record: Record<string, unknown>,
  path: string,
): Pick<
  SpatialScope,
  | "worldKey"
  | "gameId"
  | "gameVersion"
  | "sourceId"
  | "adapterId"
  | "packageId"
  | "environmentBindingId"
  | "environmentRevision"
> {
  const worldKey = readOptionalString(record, "worldKey", path);
  const gameId = readOptionalString(record, "gameId", path);
  const gameVersion = readOptionalString(record, "gameVersion", path);
  const sourceId = readOptionalString(record, "sourceId", path);
  const adapterId = readOptionalString(record, "adapterId", path);
  const packageId = readOptionalString(record, "packageId", path);
  const environmentBindingId = readOptionalString(
    record,
    "environmentBindingId",
    path,
  );
  const environmentRevision = readOptionalString(
    record,
    "environmentRevision",
    path,
  );
  return {
    ...(worldKey === undefined ? {} : { worldKey }),
    ...(gameId === undefined ? {} : { gameId }),
    ...(gameVersion === undefined ? {} : { gameVersion }),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(adapterId === undefined ? {} : { adapterId }),
    ...(packageId === undefined ? {} : { packageId }),
    ...(environmentBindingId === undefined ? {} : { environmentBindingId }),
    ...(environmentRevision === undefined
      ? {}
      : { environmentRevision }),
  };
}

export function parseSpatialWorldBinding(
  value: unknown,
  path = "binding",
): SpatialWorldBinding {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_WORLD_BINDING_KEYS, path);
  const binding: SpatialWorldBinding = {
    worldId: readNonEmptyString(record.worldId, `${path}.worldId`),
    generation: readNonEmptyString(record.generation, `${path}.generation`),
    sourceProviderId: readNonEmptyString(
      record.sourceProviderId,
      `${path}.sourceProviderId`,
    ),
    sourceEpoch: readNonEmptyString(
      record.sourceEpoch,
      `${path}.sourceEpoch`,
    ),
    ...optionalL3IdentityFields(record, path),
  };
  return deepFreeze(binding);
}

export function parseSpatialBounds2(
  value: unknown,
  path = "bounds",
): SpatialBounds {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_BOUNDS_2_KEYS, path);
  if (record.kind !== "bounds-2d") {
    throw invalid(`${path}.kind`, 'must be "bounds-2d"');
  }
  const min = readCoordinateTuple(record.min, `${path}.min`, 2) as unknown as readonly [
    number,
    number,
  ];
  const max = readCoordinateTuple(record.max, `${path}.max`, 2) as unknown as readonly [
    number,
    number,
  ];
  assertBoundsOrdered(min, max, path);
  return deepFreeze({
    kind: "bounds-2d" as const,
    frameRef: parseResourceRef(record.frameRef, `${path}.frameRef`),
    min,
    max,
  });
}

export function parseSpatialBounds3(
  value: unknown,
  path = "bounds",
): SpatialBounds {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_BOUNDS_3_KEYS, path);
  if (record.kind !== "bounds-3d") {
    throw invalid(`${path}.kind`, 'must be "bounds-3d"');
  }
  const min = readCoordinateTuple(record.min, `${path}.min`, 3) as unknown as readonly [
    number,
    number,
    number,
  ];
  const max = readCoordinateTuple(record.max, `${path}.max`, 3) as unknown as readonly [
    number,
    number,
    number,
  ];
  assertBoundsOrdered(min, max, path);
  return deepFreeze({
    kind: "bounds-3d" as const,
    frameRef: parseResourceRef(record.frameRef, `${path}.frameRef`),
    min,
    max,
  });
}

function assertBoundsOrdered(
  min: readonly number[],
  max: readonly number[],
  path: string,
): void {
  for (let index = 0; index < min.length; index += 1) {
    if (min[index]! > max[index]!) {
      throw invalid(
        `${path}.min[${index}]`,
        "must not exceed the corresponding max",
      );
    }
  }
}

export function parseSpatialBounds(
  value: unknown,
  path = "bounds",
): SpatialBounds {
  const record = readRecord(value, path);
  if (record.kind === "bounds-2d") {
    return parseSpatialBounds2(value, path);
  }
  if (record.kind === "bounds-3d") {
    return parseSpatialBounds3(value, path);
  }
  throw invalid(`${path}.kind`, 'must be "bounds-2d" or "bounds-3d"');
}

export function parseSpatialReadTarget(
  value: unknown,
  path = "target",
): SpatialReadTarget {
  const record = readRecord(value, path);
  if (record.kind === "metric-window") {
    assertKnownKeys(record, ["kind", "bounds", "halo"], path);
    const halo =
      record.halo === undefined
        ? undefined
        : readNonNegativeInteger(record.halo, `${path}.halo`);
    if (halo !== undefined && halo > SPATIAL_FACTS_LIMITS.maxHalo) {
      throw invalid(
        `${path}.halo`,
        `must be at most ${SPATIAL_FACTS_LIMITS.maxHalo}`,
      );
    }
    return deepFreeze({
      kind: "metric-window" as const,
      bounds: parseSpatialBounds(record.bounds, `${path}.bounds`),
      ...(halo === undefined ? {} : { halo }),
    });
  }
  if (record.kind === "topology-neighborhood") {
    assertKnownKeys(record, ["kind", "seeds", "maxHops"], path);
    const seeds = readStringArray(
      record.seeds,
      `${path}.seeds`,
      SPATIAL_FACTS_LIMITS.maxSeeds,
    );
    if (seeds.length === 0) {
      throw invalid(`${path}.seeds`, "must contain at least one seed");
    }
    const maxHops = readPositiveInteger(record.maxHops, `${path}.maxHops`);
    if (maxHops > SPATIAL_FACTS_LIMITS.maxTopologyHops) {
      throw invalid(
        `${path}.maxHops`,
        `must be at most ${SPATIAL_FACTS_LIMITS.maxTopologyHops}`,
      );
    }
    return deepFreeze({
      kind: "topology-neighborhood" as const,
      seeds,
      maxHops,
    });
  }
  if (record.kind === "object") {
    assertKnownKeys(record, ["kind", "objects", "geometryDetail"], path);
    const objects = readArray(record.objects, `${path}.objects`).map(
      (entry, index) =>
        parseResourceRef(entry, `${path}.objects[${index}]`),
    );
    if (objects.length === 0) {
      throw invalid(`${path}.objects`, "must contain at least one object");
    }
    if (objects.length > SPATIAL_FACTS_LIMITS.maxSeeds) {
      throw invalid(
        `${path}.objects`,
        `must contain at most ${SPATIAL_FACTS_LIMITS.maxSeeds} objects`,
      );
    }
    return deepFreeze({
      kind: "object" as const,
      objects,
      geometryDetail: readOneOf(
        record.geometryDetail,
        SPATIAL_OBJECT_GEOMETRY_DETAILS,
        `${path}.geometryDetail`,
      ),
    });
  }
  throw invalid(
    `${path}.kind`,
    'must be "metric-window", "topology-neighborhood" or "object"',
  );
}

export function parseSpatialWorkLimits(
  value: unknown,
  path = "limits",
): SpatialWorkLimits {
  if (value === undefined) {
    return SPATIAL_DEFAULT_LIMITS;
  }
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_WORK_LIMIT_KEYS, path);
  const limits: SpatialWorkLimits = {
    maxElements: readCappedInteger(
      record.maxElements,
      `${path}.maxElements`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxElements,
    ),
    maxPartitions: readCappedInteger(
      record.maxPartitions,
      `${path}.maxPartitions`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxPartitions,
    ),
    maxGraphNodes: readCappedInteger(
      record.maxGraphNodes,
      `${path}.maxGraphNodes`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxGraphNodes,
    ),
    maxGraphEdges: readCappedInteger(
      record.maxGraphEdges,
      `${path}.maxGraphEdges`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxGraphEdges,
    ),
    maxRelationCandidates: readCappedInteger(
      record.maxRelationCandidates,
      `${path}.maxRelationCandidates`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxRelationCandidates,
    ),
    maxSnapshotBytes: readCappedInteger(
      record.maxSnapshotBytes,
      `${path}.maxSnapshotBytes`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxSnapshotBytes,
    ),
    maxScratchBytes: readCappedInteger(
      record.maxScratchBytes,
      `${path}.maxScratchBytes`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxScratchBytes,
    ),
    maxResultBytes: readCappedInteger(
      record.maxResultBytes,
      `${path}.maxResultBytes`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxResultBytes,
    ),
    maxModelCalls: readCappedInteger(
      record.maxModelCalls,
      `${path}.maxModelCalls`,
      SPATIAL_WORK_LIMIT_CEILINGS.maxModelCalls,
    ),
    remainingWallTimeMs: readCappedInteger(
      record.remainingWallTimeMs,
      `${path}.remainingWallTimeMs`,
      SPATIAL_WORK_LIMIT_CEILINGS.remainingWallTimeMs,
    ),
  };
  if (limits.remainingWallTimeMs === 0) {
    throw invalid(`${path}.remainingWallTimeMs`, "must be positive");
  }
  return deepFreeze(limits);
}

function readCappedInteger(
  value: unknown,
  path: string,
  ceiling: number,
): number {
  const number = readNonNegativeInteger(value, path);
  if (number > ceiling) {
    throw invalid(path, `must be at most ${ceiling}`);
  }
  return number;
}

export function parseSpatialReadLimits(
  value: unknown,
  path = "limits",
): SpatialReadLimits {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_READ_LIMITS_KEYS, path);
  const limits: SpatialReadLimits = {
    maxElements: readCappedInteger(
      record.maxElements,
      `${path}.maxElements`,
      SPATIAL_FACTS_LIMITS.maxElementsPerRead,
    ),
    maxPartitions: readCappedInteger(
      record.maxPartitions,
      `${path}.maxPartitions`,
      SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
    ),
    maxSnapshotBytes: readCappedInteger(
      record.maxSnapshotBytes,
      `${path}.maxSnapshotBytes`,
      SPATIAL_FACTS_LIMITS.maxSnapshotBytes,
    ),
    maxResultBytes: readCappedInteger(
      record.maxResultBytes,
      `${path}.maxResultBytes`,
      SPATIAL_FACTS_LIMITS.maxResultBytes,
    ),
    timeoutMs: readCappedInteger(
      record.timeoutMs,
      `${path}.timeoutMs`,
      SPATIAL_FACTS_LIMITS.maxTimeoutMs,
    ),
  };
  if (limits.maxElements === 0 || limits.maxPartitions === 0) {
    throw invalid(path, "element and partition limits must be positive");
  }
  if (
    limits.maxSnapshotBytes === 0 ||
    limits.maxResultBytes === 0 ||
    limits.timeoutMs === 0
  ) {
    throw invalid(path, "byte and timeout limits must be positive");
  }
  return deepFreeze(limits);
}

export function parseSpatialDependencyRef(
  value: unknown,
  path = "dependency",
): SpatialDependencyRef {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_DEPENDENCY_KEYS, path);
  const kind = readOneOf(
    record.kind,
    SPATIAL_DEPENDENCY_KINDS,
    `${path}.kind`,
  );
  const version = readOptionalString(record, "version", path);
  const spaceId = readOptionalString(record, "spaceId", path);
  const partitionId = readOptionalString(record, "partitionId", path);
  return deepFreeze({
    kind,
    id: readNonEmptyString(record.id, `${path}.id`),
    ...(version === undefined ? {} : { version }),
    ...(spaceId === undefined ? {} : { spaceId }),
    ...(partitionId === undefined ? {} : { partitionId }),
  });
}

export function parseSpatialFactsContext(
  value: unknown,
  path = "context",
): SpatialFactsContext {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_FACTS_CONTEXT_KEYS, path);
  const scope = parseResourceScope(record.scope, `${path}.scope`);
  const signal = readOptionalAbortSignal(record, "signal", path);
  const actorId = readOptionalString(record, "actorId", path);
  return {
    scope,
    spatialScope: parseSpatialScope(record.spatialScope, `${path}.spatialScope`),
    ...(signal === undefined ? {} : { signal }),
    ...(actorId === undefined ? {} : { actorId }),
  };
}

export function parseSpatialDescribeQuery(
  value: unknown,
  path = "query",
): SpatialDescribeQuery {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_DESCRIBE_QUERY_KEYS, path);
  const timeoutMs =
    record.timeoutMs === undefined
      ? undefined
      : readCappedInteger(
          record.timeoutMs,
          `${path}.timeoutMs`,
          SPATIAL_FACTS_LIMITS.maxTimeoutMs,
        );
  if (timeoutMs === 0) {
    throw invalid(`${path}.timeoutMs`, "must be positive");
  }
  return deepFreeze({
    scope: parseSpatialScope(record.scope, `${path}.scope`),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

export function parseSpatialAnchorSearchQuery(
  value: unknown,
): SpatialAnchorSearchQuery {
  const path = "query";
  const record = readRecord(value, path);
  assertKnownKeys(record, ["scope", "query", "center", "limit", "timeoutMs"], path);
  const query = record.query;
  if (query !== undefined && typeof query !== "string") {
    throw invalid(`${path}.query`, "must be a string");
  }
  const center =
    record.center === undefined
      ? undefined
      : readArray(record.center, `${path}.center`).map((entry, index) =>
          readFiniteNumber(entry, `${path}.center[${index}]`),
        );
  const limit =
    record.limit === undefined
      ? undefined
      : readFiniteNumber(record.limit, `${path}.limit`);
  const timeoutMs =
    record.timeoutMs === undefined
      ? undefined
      : readPositiveInteger(record.timeoutMs, `${path}.timeoutMs`);
  return deepFreeze({
    scope: parseSpatialScope(record.scope, `${path}.scope`),
    ...(query === undefined ? {} : { query }),
    ...(center === undefined ? {} : { center }),
    ...(limit === undefined ? {} : { limit }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

function readUnitRatio(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): number {
  const num = readFiniteNumber(value, path, error);
  if (num < 0 || num > 1) {
    throw error(path, "must be a finite number between 0 and 1");
  }
  return num;
}

function readRangeTuple(
  value: unknown,
  path: string,
  options: { readonly nonNegative?: boolean } = {},
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly [number, number] {
  const items = readArray(value, path, error);
  if (items.length !== 2) {
    throw error(path, "must contain exactly 2 finite numbers [min, max]");
  }
  const min = readFiniteNumber(items[0], `${path}[0]`, error);
  const max = readFiniteNumber(items[1], `${path}[1]`, error);
  if (options.nonNegative === true && min < 0) {
    throw error(`${path}[0]`, "must be non-negative");
  }
  if (min > max) {
    throw error(path, "must have min <= max");
  }
  return [min, max];
}

function readNonNegativeFinite(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): number {
  const num = readFiniteNumber(value, path, error);
  if (num < 0) {
    throw error(path, "must be non-negative");
  }
  return num;
}

function readPointCoords(
  value: unknown,
  path: string,
  error: (path: string, message: string) => DomainProviderError = invalid,
): readonly number[] {
  const items = readArray(value, path, error);
  if (items.length < 1 || items.length > 3) {
    throw error(path, "must contain between 1 and 3 coordinates");
  }
  return items.map((entry, index) =>
    readFiniteNumber(entry, `${path}[${index}]`, error),
  );
}

export function parseSpatialReadPartitionSummariesQuery(
  value: unknown,
  path = "query",
): SpatialReadPartitionSummariesQuery {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_READ_PARTITION_SUMMARIES_QUERY_KEYS, path);
  const center =
    record.center === undefined
      ? undefined
      : readPointCoords(record.center, `${path}.center`);
  const maxPartitions =
    record.maxPartitions === undefined
      ? undefined
      : readPositiveInteger(record.maxPartitions, `${path}.maxPartitions`);
  const timeoutMs =
    record.timeoutMs === undefined
      ? undefined
      : readPositiveInteger(record.timeoutMs, `${path}.timeoutMs`);
  return deepFreeze({
    scope: parseSpatialScope(record.scope, `${path}.scope`),
    ...(center === undefined ? {} : { center }),
    ...(maxPartitions === undefined ? {} : { maxPartitions }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

export function parseSpatialRecallPredicate(
  value: unknown,
  path = "predicate",
): SpatialRecallPredicate {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_RECALL_PREDICATE_KEYS, path);
  const enclosure =
    record.enclosure === undefined
      ? undefined
      : readOneOf(record.enclosure, SPATIAL_RECALL_ENCLOSURES, `${path}.enclosure`);
  const minOpenCount =
    record.minOpenCount === undefined
      ? undefined
      : readNonNegativeInteger(record.minOpenCount, `${path}.minOpenCount`);
  const minWalkableCount =
    record.minWalkableCount === undefined
      ? undefined
      : readNonNegativeInteger(record.minWalkableCount, `${path}.minWalkableCount`);
  const minHorizontalSpan =
    record.minHorizontalSpan === undefined
      ? undefined
      : readNonNegativeFinite(record.minHorizontalSpan, `${path}.minHorizontalSpan`);
  const minVerticalClearance =
    record.minVerticalClearance === undefined
      ? undefined
      : readNonNegativeFinite(record.minVerticalClearance, `${path}.minVerticalClearance`);
  const maxTerrainRelief =
    record.maxTerrainRelief === undefined
      ? undefined
      : readNonNegativeFinite(record.maxTerrainRelief, `${path}.maxTerrainRelief`);
  const elevationRange =
    record.elevationRange === undefined
      ? undefined
      : readRangeTuple(record.elevationRange, `${path}.elevationRange`);
  const includeTags =
    record.includeTags === undefined
      ? undefined
      : readStringArray(record.includeTags, `${path}.includeTags`, SPATIAL_FACTS_LIMITS.maxRecallTags);
  const tagMatch =
    record.tagMatch === undefined
      ? undefined
      : readOneOf(record.tagMatch, SPATIAL_RECALL_TAG_MATCHES, `${path}.tagMatch`);
  const minTagCount =
    record.minTagCount === undefined
      ? undefined
      : readPositiveInteger(record.minTagCount, `${path}.minTagCount`);
  const excludeTags =
    record.excludeTags === undefined
      ? undefined
      : readStringArray(record.excludeTags, `${path}.excludeTags`, SPATIAL_FACTS_LIMITS.maxRecallTags);
  const hazardTags =
    record.hazardTags === undefined
      ? undefined
      : readStringArray(record.hazardTags, `${path}.hazardTags`, SPATIAL_FACTS_LIMITS.maxRecallTags);
  const activity =
    record.activity === undefined
      ? undefined
      : readOneOf(record.activity, SPATIAL_RECALL_ACTIVITIES, `${path}.activity`);
  const reference =
    record.reference === undefined
      ? undefined
      : readPointCoords(record.reference, `${path}.reference`);
  const minDistance =
    record.minDistance === undefined
      ? undefined
      : readNonNegativeFinite(record.minDistance, `${path}.minDistance`);
  const maxDistance =
    record.maxDistance === undefined
      ? undefined
      : readNonNegativeFinite(record.maxDistance, `${path}.maxDistance`);
  if (minDistance !== undefined && maxDistance !== undefined && minDistance > maxDistance) {
    throw invalid(`${path}.minDistance`, "must be <= maxDistance");
  }
  const limit =
    record.limit === undefined
      ? undefined
      : readPositiveInteger(record.limit, `${path}.limit`);
  return deepFreeze({
    ...(enclosure === undefined ? {} : { enclosure }),
    ...(minOpenCount === undefined ? {} : { minOpenCount }),
    ...(minWalkableCount === undefined ? {} : { minWalkableCount }),
    ...(minHorizontalSpan === undefined ? {} : { minHorizontalSpan }),
    ...(minVerticalClearance === undefined ? {} : { minVerticalClearance }),
    ...(maxTerrainRelief === undefined ? {} : { maxTerrainRelief }),
    ...(elevationRange === undefined ? {} : { elevationRange }),
    ...(includeTags === undefined ? {} : { includeTags }),
    ...(tagMatch === undefined ? {} : { tagMatch }),
    ...(minTagCount === undefined ? {} : { minTagCount }),
    ...(excludeTags === undefined ? {} : { excludeTags }),
    ...(hazardTags === undefined ? {} : { hazardTags }),
    ...(activity === undefined ? {} : { activity }),
    ...(reference === undefined ? {} : { reference }),
    ...(minDistance === undefined ? {} : { minDistance }),
    ...(maxDistance === undefined ? {} : { maxDistance }),
    ...(limit === undefined ? {} : { limit }),
  });
}

export function parseSpatialRecallConcept(
  value: unknown,
  path = "concept",
): SpatialRecallConcept {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_RECALL_CONCEPT_KEYS, path);
  const aliases = readStringArray(record.aliases, `${path}.aliases`, 32);
  if (aliases.length === 0) {
    throw invalid(`${path}.aliases`, "must contain at least one alias");
  }
  const spaceIds =
    record.spaceIds === undefined
      ? undefined
      : readStringArray(record.spaceIds, `${path}.spaceIds`, 16);
  return deepFreeze({
    concept: readNonEmptyString(record.concept, `${path}.concept`),
    aliases,
    predicate: parseSpatialRecallPredicate(record.predicate, `${path}.predicate`),
    ...(spaceIds === undefined ? {} : { spaceIds }),
  });
}

export function parseSpatialReadWindowQuery(
  value: unknown,
  path = "query",
): SpatialReadWindowQuery {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_READ_WINDOW_QUERY_KEYS, path);
  const fields = readUniqueOneOf(
    record.fields,
    SPATIAL_FACT_FIELDS,
    `${path}.fields`,
    SPATIAL_FACT_FIELDS.length,
  ) as readonly SpatialFactField[];
  const scope = parseSpatialScope(record.scope, `${path}.scope`);
  const target = parseSpatialReadTarget(record.target, `${path}.target`);
  if (target.kind === "metric-window") {
    const boundsFrame = target.bounds.frameRef;
    if (
      boundsFrame.providerId !== scope.frameRef.providerId ||
      boundsFrame.resourceType !== scope.frameRef.resourceType ||
      boundsFrame.resourceId !== scope.frameRef.resourceId
    ) {
      throw invalid(
        `${path}.target.bounds.frameRef`,
        "must identify the scope frame",
      );
    }
    for (let axis = 0; axis < target.bounds.min.length; axis += 1) {
      const span = target.bounds.max[axis]! - target.bounds.min[axis]!;
      if (span > SPATIAL_FACTS_LIMITS.maxRangePerAxis) {
        throw invalid(
          `${path}.target.bounds`,
          `axis ${axis} span must be at most ${SPATIAL_FACTS_LIMITS.maxRangePerAxis}`,
        );
      }
    }
  }
  return deepFreeze({
    scope,
    target,
    fields,
    limits: parseSpatialReadLimits(record.limits, `${path}.limits`),
  });
}

export function parseSpatialValidateRefsQuery(
  value: unknown,
  path = "query",
): SpatialValidateRefsQuery {
  const record = readRecord(value, path);
  assertKnownKeys(record, SPATIAL_VALIDATE_REFS_QUERY_KEYS, path);
  const dependencies = readArray(
    record.dependencies,
    `${path}.dependencies`,
  ).map((entry, index) =>
    parseSpatialDependencyRef(entry, `${path}.dependencies[${index}]`),
  );
  if (dependencies.length === 0) {
    throw invalid(`${path}.dependencies`, "must contain at least one item");
  }
  if (dependencies.length > SPATIAL_FACTS_LIMITS.maxDependencyRefs) {
    throw invalid(
      `${path}.dependencies`,
      `must contain at most ${SPATIAL_FACTS_LIMITS.maxDependencyRefs} items`,
    );
  }
  const timeoutMs =
    record.timeoutMs === undefined
      ? undefined
      : readCappedInteger(
          record.timeoutMs,
          `${path}.timeoutMs`,
          SPATIAL_FACTS_LIMITS.maxTimeoutMs,
        );
  if (timeoutMs === 0) {
    throw invalid(`${path}.timeoutMs`, "must be positive");
  }
  return deepFreeze({
    scope: parseSpatialScope(record.scope, `${path}.scope`),
    dependencies,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

export function parseSpatialCallContext(
  value: unknown,
  path = "context",
): SpatialCallContext {
  const facts = parseSpatialFactsContext(value, path);
  return facts;
}

export function parseSpatialQuery(
  value: unknown,
  path = "query",
): SpatialQuery {
  const record = readRecord(value, path);
  const operation = readOneOf(
    record.operation,
    SPATIAL_OPERATIONS,
    `${path}.operation`,
  );
  const common = {
    scope: parseSpatialScope(record.scope, `${path}.scope`),
    limits: parseSpatialWorkLimits(record.limits, `${path}.limits`),
    evidenceUse: readOneOf(
      record.evidenceUse,
      SPATIAL_EVIDENCE_USES,
      `${path}.evidenceUse`,
    ),
    detail: readOneOf(
      record.detail,
      SPATIAL_DETAIL_LEVELS,
      `${path}.detail`,
    ),
  };
  if (operation === "overview") {
    assertKnownKeys(record, SPATIAL_OVERVIEW_QUERY_KEYS, path);
    return deepFreeze({
      operation,
      ...common,
      target: parseSpatialReadTarget(record.target, `${path}.target`),
      views: readUniqueOneOf(
        record.views,
        SPATIAL_VIEWS,
        `${path}.views`,
        SPATIAL_VIEWS.length,
      ),
    });
  }
  if (operation === "inspect") {
    assertKnownKeys(record, SPATIAL_INSPECT_QUERY_KEYS, path);
    const ref = parseResourceRef(record.ref, `${path}.ref`);
    if (
      ref.resourceType !== "spatial-projection" &&
      ref.resourceType !== "spatial-entity"
    ) {
      throw invalid(
        `${path}.ref.resourceType`,
        "must be spatial-projection or spatial-entity",
      );
    }
    return deepFreeze({
      operation,
      ...common,
      ref: ref as SpatialProjectionRef | SpatialEntityRef,
      fields: readUniqueOneOf(
        record.fields,
        SPATIAL_VIEWS,
        `${path}.fields`,
        SPATIAL_VIEWS.length,
      ),
    });
  }
  if (operation === "relate") {
    assertKnownKeys(record, SPATIAL_RELATE_QUERY_KEYS, path);
    const relations = readUniqueOneOf(
      record.relations,
      SPATIAL_RELATION_KINDS,
      `${path}.relations`,
      SPATIAL_RELATION_KINDS.length,
    );
    const other =
      record.other === undefined
        ? undefined
        : parseSpatialReadTarget(record.other, `${path}.other`);
    const actorModelRef =
      record.actorModelRef === undefined
        ? undefined
        : parseResourceRef(record.actorModelRef, `${path}.actorModelRef`);
    return deepFreeze({
      operation,
      ...common,
      target: parseSpatialReadTarget(record.target, `${path}.target`),
      ...(other === undefined ? {} : { other }),
      relations,
      ...(actorModelRef === undefined ? {} : { actorModelRef }),
    });
  }
  if (operation === "compare") {
    assertKnownKeys(record, SPATIAL_COMPARE_QUERY_KEYS, path);
    const left = parseSpatialProjectionRef(record.left, `${path}.left`);
    const right =
      record.right === undefined
        ? undefined
        : parseSpatialProjectionRef(record.right, `${path}.right`);
    return deepFreeze({
      operation,
      ...common,
      left,
      ...(right === undefined ? {} : { right }),
    });
  }
  if (operation === "recall") {
    assertKnownKeys(record, SPATIAL_RECALL_QUERY_KEYS, path);
    return deepFreeze({
      operation,
      ...common,
      predicate: parseSpatialRecallPredicate(record.predicate, `${path}.predicate`),
    });
  }
  assertKnownKeys(record, SPATIAL_INTERPRET_QUERY_KEYS, path);
  const maxModelCalls =
    record.maxModelCalls === undefined
      ? undefined
      : readNonNegativeInteger(
          record.maxModelCalls,
          `${path}.maxModelCalls`,
        );
  if (
    maxModelCalls !== undefined &&
    (maxModelCalls > common.limits.maxModelCalls ||
      maxModelCalls > SPATIAL_WORK_LIMIT_CEILINGS.maxModelCalls)
  ) {
    throw invalid(
      `${path}.maxModelCalls`,
      "must not exceed the authorized work limit",
    );
  }
  return deepFreeze({
    operation,
    ...common,
    target: parseSpatialReadTarget(record.target, `${path}.target`),
    knowledgeScope: parseResourceScope(
      record.knowledgeScope,
      `${path}.knowledgeScope`,
    ),
    ...(maxModelCalls === undefined ? {} : { maxModelCalls }),
  });
}

export function parseSpatialProjectionRef(
  value: unknown,
  path = "ref",
): SpatialProjectionRef {
  const ref = parseResourceRef(value, path);
  if (ref.resourceType !== "spatial-projection") {
    throw invalid(`${path}.resourceType`, 'must be "spatial-projection"');
  }
  return ref as SpatialProjectionRef;
}

export function parseSpatialEntityRef(
  value: unknown,
  path = "ref",
): SpatialEntityRef {
  const ref = parseResourceRef(value, path);
  if (ref.resourceType !== "spatial-entity") {
    throw invalid(`${path}.resourceType`, 'must be "spatial-entity"');
  }
  return ref as SpatialEntityRef;
}

// ---------------------------------------------------------------------------
// Provider output validation
// ---------------------------------------------------------------------------

export function parseSpatialBoundarySpan(
  value: unknown,
  path = "span",
): SpatialBoundarySpan {
  const record = readRecord(
    value,
    path,
    invalidResult,
  );
  assertKnownKeys(record, SPATIAL_BOUNDARY_SPAN_KEYS, path, invalidResult);
  const fixed =
    record.fixed === undefined
      ? undefined
      : readArray(record.fixed, `${path}.fixed`, invalidResult).map(
          (entry, index) =>
            readFiniteNumber(entry, `${path}.fixed[${index}]`, invalidResult),
        );
  if (fixed !== undefined && (fixed.length === 0 || fixed.length > 2)) {
    throw invalidResult(
      `${path}.fixed`,
      "must contain one or two fixed coordinates",
    );
  }
  const axis = readNonNegativeInteger(
    record.axis,
    `${path}.axis`,
    invalidResult,
  );
  if (axis > 2 || (fixed !== undefined && axis > fixed.length)) {
    throw invalidResult(
      `${path}.axis`,
      "must address an axis outside the supplied fixed coordinates",
    );
  }
  return deepFreeze({
    axis,
    offset: readFiniteNumber(record.offset, `${path}.offset`, invalidResult),
    from: readFiniteNumber(record.from, `${path}.from`, invalidResult),
    to: readFiniteNumber(record.to, `${path}.to`, invalidResult),
    ...(fixed === undefined ? {} : { fixed }),
  });
}

function parseEvidenceRefs(
  value: unknown,
  path: string,
): readonly EvidenceRef[] {
  if (value === undefined) {
    return [];
  }
  return readArray(value, path, invalidResult).map((entry, index) =>
    parseProviderEvidenceRef(entry, `${path}[${index}]`),
  );
}

export function parseSpatialElementFact(
  value: unknown,
  path = "element",
): SpatialElementFact {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_ELEMENT_FACT_KEYS, path, invalidResult);
  const coordinates = readArray(
    record.coordinates,
    `${path}.coordinates`,
    invalidResult,
  ).map((entry, index) =>
    readFiniteNumber(entry, `${path}.coordinates[${index}]`, invalidResult),
  );
  const material = readOptionalString(record, "material", path, invalidResult);
  const version = readOptionalString(record, "version", path, invalidResult);
  const height =
    record.height === undefined
      ? undefined
      : readFiniteNumber(record.height, `${path}.height`, invalidResult);
  const nativeRef =
    record.nativeRef === undefined
      ? undefined
      : parseProviderResourceRef(record.nativeRef, `${path}.nativeRef`);
  const nativeKind = readOptionalString(
    record,
    "nativeKind",
    path,
    invalidResult,
  );
  const bounds =
    record.bounds === undefined
      ? undefined
      : parseProviderBounds(record.bounds, `${path}.bounds`);
  return deepFreeze({
    partitionId: readNonEmptyString(
      record.partitionId,
      `${path}.partitionId`,
      invalidResult,
    ),
    coordinates,
    state: readOneOf(
      record.state,
      SPATIAL_ELEMENT_STATES,
      `${path}.state`,
      invalidResult,
    ),
    ...(material === undefined ? {} : { material }),
    ...(version === undefined ? {} : { version }),
    ...(height === undefined ? {} : { height }),
    ...(bounds === undefined ? {} : { bounds }),
    ...(nativeRef === undefined ? {} : { nativeRef }),
    ...(nativeKind === undefined ? {} : { nativeKind }),
  });
}

export function parseSpatialAnchorFact(
  value: unknown,
  path = "anchor",
): SpatialAnchorFact {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_ANCHOR_FACT_KEYS, path, invalidResult);
  const coordinates = readArray(
    record.coordinates,
    `${path}.coordinates`,
    invalidResult,
  ).map((entry, index) =>
    readFiniteNumber(entry, `${path}.coordinates[${index}]`, invalidResult),
  );
  const approximateRadius = record.approximateRadius;
  if (
    approximateRadius !== undefined &&
    (typeof approximateRadius !== "number" ||
      !Number.isFinite(approximateRadius) ||
      approximateRadius <= 0)
  ) {
    throw invalidResult(`${path}.approximateRadius`, "must be a positive finite number");
  }
  const observedCount = record.observedCount;
  if (
    observedCount !== undefined &&
    (typeof observedCount !== "number" ||
      !Number.isSafeInteger(observedCount) ||
      observedCount < 1)
  ) {
    throw invalidResult(`${path}.observedCount`, "must be a positive safe integer");
  }
  const stale =
    record.stale === undefined
      ? undefined
      : readBoolean(record.stale, `${path}.stale`, invalidResult);
  const origin =
    record.origin === undefined
      ? undefined
      : readOneOf(record.origin, SPATIAL_ANCHOR_ORIGINS, `${path}.origin`, invalidResult);
  const note = record.note;
  if (note !== undefined && typeof note !== "string") {
    throw invalidResult(`${path}.note`, "must be a string");
  }
  return deepFreeze({
    id: readNonEmptyString(record.id, `${path}.id`, invalidResult),
    category: readOneOf(
      record.category,
      SPATIAL_ANCHOR_CATEGORIES,
      `${path}.category`,
      invalidResult,
    ),
    label: readNonEmptyString(record.label, `${path}.label`, invalidResult),
    coordinates,
    ...(approximateRadius === undefined ? {} : { approximateRadius }),
    ...(observedCount === undefined ? {} : { observedCount }),
    observedAt: readNonNegativeInteger(record.observedAt, `${path}.observedAt`, invalidResult),
    ...(stale === undefined ? {} : { stale }),
    ...(origin === undefined ? {} : { origin }),
    ...(note === undefined ? {} : { note }),
  });
}

export function parseSpatialPartitionSnapshot(
  value: unknown,
  path = "partition",
): SpatialPartitionSnapshot {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_PARTITION_SNAPSHOT_KEYS,
    path,
    invalidResult,
  );
  const detail = readOptionalString(record, "detail", path, invalidResult);
  return deepFreeze({
    partitionId: readNonEmptyString(
      record.partitionId,
      `${path}.partitionId`,
      invalidResult,
    ),
    version: readNonEmptyString(
      record.version,
      `${path}.version`,
      invalidResult,
    ),
    state: readOneOf(
      record.state,
      SPATIAL_PARTITION_READ_STATES,
      `${path}.state`,
      invalidResult,
    ),
    elementCount: readNonNegativeInteger(
      record.elementCount,
      `${path}.elementCount`,
      invalidResult,
    ),
    ...(detail === undefined ? {} : { detail }),
  });
}

export function parseSpatialObservedInterface(
  value: unknown,
  path = "interface",
): SpatialObservedInterface {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_OBSERVED_INTERFACE_KEYS,
    path,
    invalidResult,
  );
  const targetSpaceId = readOptionalString(
    record,
    "targetSpaceId",
    path,
    invalidResult,
  );
  const targetPartitionId = readOptionalString(
    record,
    "targetPartitionId",
    path,
    invalidResult,
  );
  const version = readOptionalString(record, "version", path, invalidResult);
  const conditions =
    record.conditions === undefined
      ? undefined
      : readStringArray(
          record.conditions,
          `${path}.conditions`,
          SPATIAL_FACTS_LIMITS.maxConditions,
          invalidResult,
        );
  const evidence = parseEvidenceRefs(record.evidence, `${path}.evidence`);
  const connectionDirection =
    record.connectionDirection === undefined
      ? undefined
      : readOneOf(
          record.connectionDirection,
          SPATIAL_CONNECTION_DIRECTIONS,
          `${path}.connectionDirection`,
          invalidResult,
        );
  return deepFreeze({
    id: readNonEmptyString(record.id, `${path}.id`, invalidResult),
    kind: readOneOf(
      record.kind,
      SPATIAL_INTERFACE_KINDS,
      `${path}.kind`,
      invalidResult,
    ),
    partitionId: readNonEmptyString(
      record.partitionId,
      `${path}.partitionId`,
      invalidResult,
    ),
    direction: readNonEmptyString(
      record.direction,
      `${path}.direction`,
      invalidResult,
    ),
    spans: readArray(record.spans, `${path}.spans`, invalidResult).map(
      (entry, index) =>
        parseSpatialBoundarySpan(entry, `${path}.spans[${index}]`),
    ),
    ...(targetSpaceId === undefined ? {} : { targetSpaceId }),
    ...(targetPartitionId === undefined ? {} : { targetPartitionId }),
    ...(connectionDirection === undefined ? {} : { connectionDirection }),
    ...(conditions === undefined ? {} : { conditions }),
    ...(version === undefined ? {} : { version }),
    ...(evidence.length === 0 ? {} : { evidence }),
  });
}

export function parseSpatialCoverageGap(
  value: unknown,
  path = "gap",
): SpatialCoverageGap {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_COVERAGE_GAP_KEYS,
    path,
    invalidResult,
  );
  const dependency =
    record.dependency === undefined
      ? undefined
      : parseProviderDependencyRef(
          record.dependency,
          `${path}.dependency`,
        );
  const elementCount =
    record.elementCount === undefined
      ? undefined
      : readNonNegativeInteger(
          record.elementCount,
          `${path}.elementCount`,
          invalidResult,
        );
  const detail = readOptionalString(record, "detail", path, invalidResult);
  return deepFreeze({
    reason: readOneOf(
      record.reason,
      SPATIAL_COVERAGE_GAP_REASONS,
      `${path}.reason`,
      invalidResult,
    ),
    ...(dependency === undefined ? {} : { dependency }),
    ...(elementCount === undefined ? {} : { elementCount }),
    ...(detail === undefined ? {} : { detail }),
  });
}

export function parseSpatialCoverage(
  value: unknown,
  path = "coverage",
): SpatialCoverage {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_COVERAGE_KEYS, path, invalidResult);
  const readExtent = readOptionalString(
    record,
    "readExtent",
    path,
    invalidResult,
  );
  const gaps = readArray(record.gaps, `${path}.gaps`, invalidResult).map(
    (entry, index) => parseSpatialCoverageGap(entry, `${path}.gaps[${index}]`),
  );
  return deepFreeze({
    requestedExtent: readNonEmptyString(
      record.requestedExtent,
      `${path}.requestedExtent`,
      invalidResult,
    ),
    ...(readExtent === undefined ? {} : { readExtent }),
    elementCount: readNonNegativeInteger(
      record.elementCount,
      `${path}.elementCount`,
      invalidResult,
    ),
    observedEmpty: readNonNegativeInteger(
      record.observedEmpty,
      `${path}.observedEmpty`,
      invalidResult,
    ),
    observedOccupied: readNonNegativeInteger(
      record.observedOccupied,
      `${path}.observedOccupied`,
      invalidResult,
    ),
    observedPresent: readNonNegativeInteger(
      record.observedPresent,
      `${path}.observedPresent`,
      invalidResult,
    ),
    unknown: readNonNegativeInteger(
      record.unknown,
      `${path}.unknown`,
      invalidResult,
    ),
    notResident: readNonNegativeInteger(
      record.notResident,
      `${path}.notResident`,
      invalidResult,
    ),
    unreadable: readNonNegativeInteger(
      record.unreadable,
      `${path}.unreadable`,
      invalidResult,
    ),
    unscanned: readNonNegativeInteger(
      record.unscanned,
      `${path}.unscanned`,
      invalidResult,
    ),
    partitionsRead: readNonNegativeInteger(
      record.partitionsRead,
      `${path}.partitionsRead`,
      invalidResult,
    ),
    gaps,
    complete: readBoolean(record.complete, `${path}.complete`, invalidResult),
  });
}

export function parseSpatialWindowSnapshot(
  value: unknown,
  path = "snapshot",
  limits?: { readonly maxElements: number; readonly maxPartitions: number },
): SpatialWindowSnapshot {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_WINDOW_SNAPSHOT_KEYS, path, invalidResult);
  const elements = readArray(
    record.elements,
    `${path}.elements`,
    invalidResult,
  ).map((entry, index) =>
    parseSpatialElementFact(entry, `${path}.elements[${index}]`),
  );
  if (limits !== undefined && elements.length > limits.maxElements) {
    throw invalidResult(
      `${path}.elements`,
      `must not exceed the requested ${limits.maxElements} elements`,
    );
  }
  const partitions = readArray(
    record.partitions,
    `${path}.partitions`,
    invalidResult,
  ).map((entry, index) =>
    parseSpatialPartitionSnapshot(
      entry,
      `${path}.partitions[${index}]`,
    ),
  );
  if (limits !== undefined && partitions.length > limits.maxPartitions) {
    throw invalidResult(
      `${path}.partitions`,
      `must not exceed the requested ${limits.maxPartitions} partitions`,
    );
  }
  const interfaces = readArray(
    record.interfaces,
    `${path}.interfaces`,
    invalidResult,
  ).map((entry, index) =>
    parseSpatialObservedInterface(
      entry,
      `${path}.interfaces[${index}]`,
    ),
  );
  const observedAt =
    record.observedAt === undefined
      ? undefined
      : readNonNegativeInteger(
          record.observedAt,
          `${path}.observedAt`,
          invalidResult,
        );
  const recordedAt =
    record.recordedAt === undefined
      ? undefined
      : readNonNegativeInteger(
          record.recordedAt,
          `${path}.recordedAt`,
          invalidResult,
        );
  const scope = parseProviderScope(record.scope, `${path}.scope`);
  if (
    scope.representation === "layered" ||
    scope.representation === "native-geometry"
  ) {
    const dimensions = new Set(
      elements
        .map((element) => element.coordinates.length)
        .filter((length) => length > 0),
    );
    if (dimensions.size > 1) {
      throw invalidResult(
        `${path}.elements`,
        "must not mix coordinate dimensions in one space",
      );
    }
  }
  elements.forEach((element, index) => {
    const frameRef = element.bounds?.frameRef;
    if (
      frameRef !== undefined &&
      (frameRef.providerId !== scope.frameRef.providerId ||
        frameRef.resourceType !== scope.frameRef.resourceType ||
        frameRef.resourceId !== scope.frameRef.resourceId)
    ) {
      throw invalidResult(
        `${path}.elements[${index}].bounds.frameRef`,
        "must identify the snapshot scope frame",
      );
    }
    if (scope.representation === "topology") {
      if (element.coordinates.length !== 0) {
        throw invalidResult(
          `${path}.elements[${index}].coordinates`,
          "a topology representation has no coordinates",
        );
      }
      return;
    }
    if (element.coordinates.length === 0) {
      if (
        scope.representation !== "native-geometry" &&
        scope.representation !== "layered"
      ) {
        throw invalidResult(
          `${path}.elements[${index}].coordinates`,
          "must contain one coordinate per metric axis",
        );
      }
      return;
    }
    if (
      scope.representation === "native-geometry" ||
      scope.representation === "layered"
    ) {
      if (
        element.coordinates.length !== 2 &&
        element.coordinates.length !== 3
      ) {
        throw invalidResult(
          `${path}.elements[${index}].coordinates`,
          "must contain two or three coordinates for this representation",
        );
      }
      return;
    }
    const expectedAxes = scope.representation === "voxel-3d" ? 3 : 2;
    if (element.coordinates.length !== expectedAxes) {
      throw invalidResult(
        `${path}.elements[${index}].coordinates`,
        `must contain ${expectedAxes} coordinates for this representation`,
      );
    }
  });
  return deepFreeze({
    scope,
    revision: readNonEmptyString(
      record.revision,
      `${path}.revision`,
      invalidResult,
    ),
    sourceEpoch: readNonEmptyString(
      record.sourceEpoch,
      `${path}.sourceEpoch`,
      invalidResult,
    ),
    elements,
    partitions,
    interfaces,
    coverage: parseSpatialCoverage(record.coverage, `${path}.coverage`),
    truncated: readBoolean(record.truncated, `${path}.truncated`, invalidResult),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(recordedAt === undefined ? {} : { recordedAt }),
  });
}

export function parseSpatialOperationCapability(
  value: unknown,
  path = "capability",
): SpatialOperationCapability {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_OPERATION_CAPABILITY_KEYS,
    path,
    invalidResult,
  );
  const maxElements =
    record.maxElements === undefined
      ? undefined
      : readPositiveInteger(
          record.maxElements,
          `${path}.maxElements`,
          invalidResult,
        );
  const maxPartitions =
    record.maxPartitions === undefined
      ? undefined
      : readPositiveInteger(
          record.maxPartitions,
          `${path}.maxPartitions`,
          invalidResult,
        );
  const maxSnapshotBytes =
    record.maxSnapshotBytes === undefined
      ? undefined
      : readPositiveInteger(
          record.maxSnapshotBytes,
          `${path}.maxSnapshotBytes`,
          invalidResult,
        );
  const precision = readOptionalString(
    record,
    "precision",
    path,
    invalidResult,
  );
  const geometryPredicates =
    record.geometryPredicates === undefined
      ? undefined
      : readStringArray(
          record.geometryPredicates,
          `${path}.geometryPredicates`,
          SPATIAL_FACTS_LIMITS.maxGeometryPredicates,
          invalidResult,
        );
  return deepFreeze({
    operationId: readNonEmptyString(
      record.operationId,
      `${path}.operationId`,
      invalidResult,
    ),
    contractVersion: readNonEmptyString(
      record.contractVersion,
      `${path}.contractVersion`,
      invalidResult,
    ),
    representations: readUniqueOneOf(
      record.representations,
      SPATIAL_REPRESENTATIONS,
      `${path}.representations`,
      SPATIAL_REPRESENTATIONS.length,
      invalidResult,
    ) as readonly SpatialRepresentationKind[],
    fields: readUniqueOneOf(
      record.fields,
      SPATIAL_FACT_FIELDS,
      `${path}.fields`,
      SPATIAL_FACT_FIELDS.length,
      invalidResult,
    ) as readonly SpatialFactField[],
    supportsSnapshotConsistency: readBoolean(
      record.supportsSnapshotConsistency,
      `${path}.supportsSnapshotConsistency`,
      invalidResult,
    ),
    supportsVersionValidation: readBoolean(
      record.supportsVersionValidation,
      `${path}.supportsVersionValidation`,
      invalidResult,
    ),
    ...(maxElements === undefined ? {} : { maxElements }),
    ...(maxPartitions === undefined ? {} : { maxPartitions }),
    ...(maxSnapshotBytes === undefined ? {} : { maxSnapshotBytes }),
    ...(precision === undefined ? {} : { precision }),
    ...(geometryPredicates === undefined
      ? {}
      : { geometryPredicates }),
  });
}

export function parseSpatialSpaceDescription(
  value: unknown,
  path = "space",
): SpatialSpaceDescription {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_SPACE_DESCRIPTION_KEYS,
    path,
    invalidResult,
  );
  const bounds =
    record.bounds === undefined
      ? undefined
      : parseProviderBounds(record.bounds, `${path}.bounds`);
  const capabilities = readArray(
    record.capabilities,
    `${path}.capabilities`,
    invalidResult,
  ).map((entry, index) =>
    parseSpatialOperationCapability(
      entry,
      `${path}.capabilities[${index}]`,
    ),
  );
  return deepFreeze({
    spaceId: readNonEmptyString(
      record.spaceId,
      `${path}.spaceId`,
      invalidResult,
    ),
    representation: readOneOf(
      record.representation,
      SPATIAL_REPRESENTATIONS,
      `${path}.representation`,
      invalidResult,
    ),
    frame: parseProviderFrame(record.frame, `${path}.frame`),
    ...(bounds === undefined ? {} : { bounds }),
    capabilities,
    changeSubscription: readBoolean(
      record.changeSubscription,
      `${path}.changeSubscription`,
      invalidResult,
    ),
    limitations: readStringArray(
      record.limitations,
      `${path}.limitations`,
      SPATIAL_FACTS_LIMITS.maxLimitations,
      invalidResult,
    ),
  });
}

export function parseSpatialDescribeResult(
  value: unknown,
  path = "result",
): SpatialDescribeResult {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_DESCRIBE_RESULT_KEYS, path, invalidResult);
  const spaces = readArray(record.spaces, `${path}.spaces`, invalidResult).map(
    (entry, index) =>
      parseSpatialSpaceDescription(entry, `${path}.spaces[${index}]`),
  );
  if (spaces.length > SPATIAL_FACTS_LIMITS.maxSpacesPerDescription) {
    throw invalidResult(
      `${path}.spaces`,
      `must contain at most ${SPATIAL_FACTS_LIMITS.maxSpacesPerDescription} spaces`,
    );
  }
  return deepFreeze({
    providerId: readNonEmptyString(
      record.providerId,
      `${path}.providerId`,
      invalidResult,
    ),
    spaces,
    diagnostics: parseDiagnostics(record.diagnostics, `${path}.diagnostics`),
  });
}

export function parseSpatialReadWindowResult(
  value: unknown,
  path = "result",
  limits?: { readonly maxElements: number; readonly maxPartitions: number },
): SpatialReadWindowResult {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_READ_WINDOW_RESULT_KEYS,
    path,
    invalidResult,
  );
  return deepFreeze({
    snapshot: parseSpatialWindowSnapshot(
      record.snapshot,
      `${path}.snapshot`,
      limits,
    ),
    diagnostics: parseDiagnostics(record.diagnostics, `${path}.diagnostics`),
  });
}

export function parseSpatialAnchorSearchResult(
  value: unknown,
): SpatialAnchorSearchResult {
  const path = "result";
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_ANCHOR_SEARCH_RESULT_KEYS, path, invalidResult);
  const anchors = readArray(record.anchors, `${path}.anchors`, invalidResult).map((entry, index) =>
    parseSpatialAnchorFact(entry, `${path}.anchors[${index}]`),
  );
  const totalMatched = record.totalMatched === undefined
    ? undefined
    : readNonNegativeInteger(record.totalMatched, `${path}.totalMatched`, invalidResult);
  if (totalMatched !== undefined && totalMatched < anchors.length) {
    throw invalidResult(`${path}.totalMatched`, "must be at least the number of returned anchors");
  }
  const countsPath = `${path}.labelCounts`;
  const counts = record.labelCounts === undefined
    ? undefined
    : readArray(record.labelCounts, countsPath, invalidResult);
  const maxLabelCounts = 64;
  if (counts !== undefined && counts.length > maxLabelCounts) {
    throw invalidResult(countsPath, `must contain at most ${maxLabelCounts} items`);
  }
  const labelCounts = counts?.map((entry, index) => {
    const itemPath = `${countsPath}[${index}]`;
    const item = readRecord(entry, itemPath, invalidResult);
    assertKnownKeys(item, SPATIAL_ANCHOR_COUNT_KEYS, itemPath, invalidResult);
    return {
      category: readOneOf(item.category, SPATIAL_ANCHOR_CATEGORIES, `${itemPath}.category`, invalidResult),
      label: readNonEmptyString(item.label, `${itemPath}.label`, invalidResult),
      count: readPositiveInteger(item.count, `${itemPath}.count`, invalidResult),
    };
  });
  return deepFreeze({
    anchors,
    truncated: readBoolean(record.truncated, `${path}.truncated`, invalidResult),
    ...(totalMatched === undefined ? {} : { totalMatched }),
    ...(labelCounts === undefined ? {} : { labelCounts }),
    diagnostics: parseDiagnostics(record.diagnostics, `${path}.diagnostics`),
  });
}

export function parseSpatialPartitionSummary(
  value: unknown,
  path = "summary",
): SpatialPartitionSummary {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_PARTITION_SUMMARY_KEYS, path, invalidResult);
  const bounds =
    record.bounds === undefined
      ? undefined
      : parseProviderBounds(record.bounds, `${path}.bounds`);
  const stale =
    record.stale === undefined
      ? undefined
      : readBoolean(record.stale, `${path}.stale`, invalidResult);
  const observedRatio =
    record.observedRatio === undefined
      ? undefined
      : readUnitRatio(record.observedRatio, `${path}.observedRatio`, invalidResult);
  const openCount =
    record.openCount === undefined
      ? undefined
      : readNonNegativeInteger(record.openCount, `${path}.openCount`, invalidResult);
  const enclosedRatio =
    record.enclosedRatio === undefined
      ? undefined
      : readUnitRatio(record.enclosedRatio, `${path}.enclosedRatio`, invalidResult);
  const maxHorizontalSpan =
    record.maxHorizontalSpan === undefined
      ? undefined
      : readNonNegativeFinite(record.maxHorizontalSpan, `${path}.maxHorizontalSpan`, invalidResult);
  const verticalClearanceRange =
    record.verticalClearanceRange === undefined
      ? undefined
      : readRangeTuple(
          record.verticalClearanceRange,
          `${path}.verticalClearanceRange`,
          { nonNegative: true },
          invalidResult,
        );
  const walkableCount =
    record.walkableCount === undefined
      ? undefined
      : readNonNegativeInteger(record.walkableCount, `${path}.walkableCount`, invalidResult);
  const elevationRange =
    record.elevationRange === undefined
      ? undefined
      : readRangeTuple(record.elevationRange, `${path}.elevationRange`, {}, invalidResult);
  const terrainRelief =
    record.terrainRelief === undefined
      ? undefined
      : readNonNegativeFinite(record.terrainRelief, `${path}.terrainRelief`, invalidResult);
  let tags: Record<string, number> | undefined;
  if (record.tags !== undefined) {
    const rawTags = readRecord(record.tags, `${path}.tags`, invalidResult);
    const entries = Object.entries(rawTags);
    if (entries.length > SPATIAL_FACTS_LIMITS.maxTagsPerSummary) {
      throw invalidResult(
        `${path}.tags`,
        `must contain at most ${SPATIAL_FACTS_LIMITS.maxTagsPerSummary} entries`,
      );
    }
    tags = {};
    for (const [key, count] of entries) {
      readNonEmptyString(key, `${path}.tags key`, invalidResult);
      tags[key] = readPositiveInteger(count, `${path}.tags.${key}`, invalidResult);
    }
  }
  const traversedRatio =
    record.traversedRatio === undefined
      ? undefined
      : readUnitRatio(record.traversedRatio, `${path}.traversedRatio`, invalidResult);
  const modifiedRatio =
    record.modifiedRatio === undefined
      ? undefined
      : readUnitRatio(record.modifiedRatio, `${path}.modifiedRatio`, invalidResult);
  const frontierRatio =
    record.frontierRatio === undefined
      ? undefined
      : readUnitRatio(record.frontierRatio, `${path}.frontierRatio`, invalidResult);
  const hazardTags =
    record.hazardTags === undefined
      ? undefined
      : readStringArray(
          record.hazardTags,
          `${path}.hazardTags`,
          SPATIAL_FACTS_LIMITS.maxHazardTagsPerSummary,
          invalidResult,
        );
  return deepFreeze({
    partitionId: readNonEmptyString(record.partitionId, `${path}.partitionId`, invalidResult),
    ...(bounds === undefined ? {} : { bounds }),
    center: readPointCoords(record.center, `${path}.center`, invalidResult),
    observedAt: readNonNegativeInteger(record.observedAt, `${path}.observedAt`, invalidResult),
    ...(stale === undefined ? {} : { stale }),
    ...(observedRatio === undefined ? {} : { observedRatio }),
    ...(openCount === undefined ? {} : { openCount }),
    ...(enclosedRatio === undefined ? {} : { enclosedRatio }),
    ...(maxHorizontalSpan === undefined ? {} : { maxHorizontalSpan }),
    ...(verticalClearanceRange === undefined ? {} : { verticalClearanceRange }),
    ...(walkableCount === undefined ? {} : { walkableCount }),
    ...(elevationRange === undefined ? {} : { elevationRange }),
    ...(terrainRelief === undefined ? {} : { terrainRelief }),
    ...(tags === undefined ? {} : { tags }),
    ...(traversedRatio === undefined ? {} : { traversedRatio }),
    ...(modifiedRatio === undefined ? {} : { modifiedRatio }),
    ...(frontierRatio === undefined ? {} : { frontierRatio }),
    ...(hazardTags === undefined ? {} : { hazardTags }),
  });
}

export function parseSpatialReadPartitionSummariesResult(
  value: unknown,
  path = "result",
  maxPartitions: number = SPATIAL_FACTS_LIMITS.maxPartitionsPerRead,
): SpatialReadPartitionSummariesResult {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_READ_PARTITION_SUMMARIES_RESULT_KEYS,
    path,
    invalidResult,
  );
  const rawSummaries = readArray(record.summaries, `${path}.summaries`, invalidResult);
  if (rawSummaries.length > maxPartitions) {
    throw invalidResult(
      `${path}.summaries`,
      `must contain at most ${maxPartitions} summaries`,
    );
  }
  const summaries = rawSummaries.map((entry, index) =>
    parseSpatialPartitionSummary(entry, `${path}.summaries[${index}]`),
  );
  const totalPartitions =
    record.totalPartitions === undefined
      ? undefined
      : readNonNegativeInteger(record.totalPartitions, `${path}.totalPartitions`, invalidResult);
  if (totalPartitions !== undefined && totalPartitions < summaries.length) {
    throw invalidResult(
      `${path}.totalPartitions`,
      "must be at least the number of returned summaries",
    );
  }
  return deepFreeze({
    summaries,
    truncated: readBoolean(record.truncated, `${path}.truncated`, invalidResult),
    ...(totalPartitions === undefined ? {} : { totalPartitions }),
    diagnostics: parseDiagnostics(record.diagnostics, `${path}.diagnostics`),
  });
}

export function parseSpatialRefValidation(
  value: unknown,
  path = "validation",
): SpatialRefValidation {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_REF_VALIDATION_KEYS, path, invalidResult);
  const observedVersion = readOptionalString(
    record,
    "observedVersion",
    path,
    invalidResult,
  );
  const detail = readOptionalString(record, "detail", path, invalidResult);
  return deepFreeze({
    dependency: parseProviderDependencyRef(
      record.dependency,
      `${path}.dependency`,
    ),
    status: readOneOf(
      record.status,
      SPATIAL_REF_STATUSES,
      `${path}.status`,
      invalidResult,
    ),
    ...(observedVersion === undefined ? {} : { observedVersion }),
    ...(detail === undefined ? {} : { detail }),
  });
}

export function parseSpatialValidateRefsResult(
  value: unknown,
  path = "result",
): SpatialValidateRefsResult {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(
    record,
    SPATIAL_VALIDATE_REFS_RESULT_KEYS,
    path,
    invalidResult,
  );
  return deepFreeze({
    referenceEpoch: readNonEmptyString(
      record.referenceEpoch,
      `${path}.referenceEpoch`,
      invalidResult,
    ),
    results: readArray(record.results, `${path}.results`, invalidResult).map(
      (entry, index) =>
        parseSpatialRefValidation(entry, `${path}.results[${index}]`),
    ),
    diagnostics: parseDiagnostics(record.diagnostics, `${path}.diagnostics`),
  });
}

export function parseSpatialFactChange(
  value: unknown,
  path = "change",
): SpatialFactChange {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_FACT_CHANGE_KEYS, path, invalidResult);
  const version = readOptionalString(record, "version", path, invalidResult);
  const spaceId = readOptionalString(record, "spaceId", path, invalidResult);
  return deepFreeze({
    kind: readOneOf(
      record.kind,
      SPATIAL_CHANGE_KINDS,
      `${path}.kind`,
      invalidResult,
    ),
    id: readNonEmptyString(record.id, `${path}.id`, invalidResult),
    ...(version === undefined ? {} : { version }),
    ...(spaceId === undefined ? {} : { spaceId }),
  });
}

export function parseSpatialChangeBatch(
  value: unknown,
  path = "batch",
): SpatialChangeBatch {
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, SPATIAL_CHANGE_BATCH_KEYS, path, invalidResult);
  const sequence = readOptionalString(record, "sequence", path, invalidResult);
  const changes = readArray(
    record.changes,
    `${path}.changes`,
    invalidResult,
  ).map((entry, index) =>
    parseSpatialFactChange(entry, `${path}.changes[${index}]`),
  );
  if (changes.length > SPATIAL_FACTS_LIMITS.maxChangeBatchItems) {
    throw invalidResult(
      `${path}.changes`,
      `must contain at most ${SPATIAL_FACTS_LIMITS.maxChangeBatchItems} items`,
    );
  }
  return deepFreeze({
    scope: parseProviderScope(record.scope, `${path}.scope`),
    sourceEpoch: readNonEmptyString(
      record.sourceEpoch,
      `${path}.sourceEpoch`,
      invalidResult,
    ),
    ...(sequence === undefined ? {} : { sequence }),
    changes,
  });
}

function parseDiagnostics(
  value: unknown,
  path: string,
): ResourceDiagnostics {
  if (value === undefined) {
    return {
      completeness: "complete",
      failedProviderIds: [],
      notQueriedProviderIds: [],
      truncated: false,
      issues: [],
    };
  }
  const record = readRecord(value, path, invalidResult);
  assertKnownKeys(record, RESOURCE_DIAGNOSTICS_KEYS, path, invalidResult);
  const completeness = readOneOf(
    record.completeness,
    ["complete", "partial"] as const,
    `${path}.completeness`,
    invalidResult,
  );
  const failedProviderIds = readStringArray(
    record.failedProviderIds,
    `${path}.failedProviderIds`,
    SPATIAL_FACTS_LIMITS.maxProviderIds,
    invalidResult,
  );
  const notQueriedProviderIds = readStringArray(
    record.notQueriedProviderIds,
    `${path}.notQueriedProviderIds`,
    SPATIAL_FACTS_LIMITS.maxProviderIds,
    invalidResult,
  );
  const issueEntries = readArray(
    record.issues,
    `${path}.issues`,
    invalidResult,
  );
  if (issueEntries.length > SPATIAL_FACTS_LIMITS.maxIssues) {
    throw invalidResult(
      `${path}.issues`,
      `must contain at most ${SPATIAL_FACTS_LIMITS.maxIssues} items`,
    );
  }
  const issues = issueEntries.map(
    (entry, index) => {
      const issue = readRecord(
        entry,
        `${path}.issues[${index}]`,
        invalidResult,
      );
      return deepFreeze({
        providerId: readNonEmptyString(
          issue.providerId,
          `${path}.issues[${index}].providerId`,
          invalidResult,
        ),
        code: readNonEmptyString(
          issue.code,
          `${path}.issues[${index}].code`,
          invalidResult,
        ),
        retryable: readBoolean(
          issue.retryable,
          `${path}.issues[${index}].retryable`,
          invalidResult,
        ),
        message: readNonEmptyString(
          issue.message,
          `${path}.issues[${index}].message`,
          invalidResult,
        ),
      });
    },
  );
  const nextCursor = readOptionalString(
    record,
    "nextCursor",
    path,
    invalidResult,
  );
  return deepFreeze({
    completeness,
    failedProviderIds,
    notQueriedProviderIds,
    truncated: readBoolean(
      record.truncated,
      `${path}.truncated`,
      invalidResult,
    ),
    issues,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}

export type SpatialViewList = readonly SpatialView[];
