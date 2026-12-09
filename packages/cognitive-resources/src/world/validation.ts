/**
 * Runtime validation at the World Model trust boundary.
 *
 * TypeScript types are not a validation boundary. These parsers reject
 * unknown fields, unbounded values, cross-world references, origin/provenance
 * mismatches and malformed query inputs before any state is accepted.
 */

import {
  DomainProviderError,
  PROVENANCE_KINDS,
  parseConfidence,
  parseDomainProviderIdentityFor,
  parseEvidenceRef,
  parseFreshness,
  parseProvenance,
  parseResourceRef,
  parseResourceScope,
  type Confidence,
  type DomainProviderIdentity,
  type EvidenceRef,
  type Provenance,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  normalizeSubjectRef,
  normalizeWorldIdentity,
  normalizeWorldFactScope,
  NATIVE_ENTITY_ID_STABILITIES,
  WORLD_DEFAULT_GENERATION,
  WORLD_PROVIDER_DOMAIN,
  type NativeEntityIdStability,
  type NativeEntityRef,
  type NormalizedWorldIdentity,
  type WorldFactScope,
  type WorldEntityRef,
  type WorldIdentity,
  type WorldObjectRef,
  type WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import {
  WORLD_BATCH_LIMITS,
  WORLD_FACT_ORIGINS,
  type WorldApplicability,
  type WorldAssertionObservation,
  type WorldDerivation,
  type WorldFactOrigin,
  type WorldObservationBatch,
  type WorldObservationInput,
  type WorldRetractionObservation,
} from "@ludensagent/cognitive-resources/world/observation";
import {
  WORLD_PROPERTY_LIMITS,
  WORLD_PROPERTY_VALUE_TYPES,
  isBoundedJson,
  type WorldPropertyKey,
  type WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import type {
  WorldFreshnessPolicy,
  WorldFreshnessRule,
} from "@ludensagent/cognitive-resources/world/freshness";
import {
  WORLD_CHANGE_KINDS,
  WORLD_KNOWLEDGE_STATUSES,
  worldRevisionNumber,
  type WorldChangeEvent,
  type WorldChangeKind,
  type WorldFactAssertionRef,
  type WorldKnowledgeState,
  type WorldKnowledgeStatus,
  type WorldStateRevision,
} from "@ludensagent/cognitive-resources/world/state";
import type { WorldProjectionRecord } from "@ludensagent/cognitive-resources/world/ports";
import {
  WORLD_FRESHNESS_STATUSES,
  WORLD_QUERY_LIMITS,
  type WorldChangeQuery,
  type WorldEntityReadInput,
  type WorldRevisionQuery,
  type WorldStateQuery,
  type WorldUnknownQuery,
} from "@ludensagent/cognitive-resources/world/query";

const WORLD_IDENTITY_KEYS = [
  "worldId",
  "generation",
  "gameId",
  "edition",
  "adapterId",
  "environmentRevision",
] as const;

const WORLD_SUBJECT_COMMON_KEYS = [
  "kind",
  "worldId",
  "generation",
  "nativeRef",
  "locationRef",
] as const;

const WORLD_ENTITY_KEYS = [
  ...WORLD_SUBJECT_COMMON_KEYS,
  "entityId",
  "nativeIdentity",
] as const;
const WORLD_OBJECT_KEYS = [...WORLD_SUBJECT_COMMON_KEYS, "objectId"] as const;

const NATIVE_ENTITY_REF_KEYS = [
  "adapterId",
  "nativeEntityId",
  "generation",
  "idStability",
  "nativeRevision",
] as const;

const WORLD_PROPERTY_KEY_KEYS = ["namespace", "name"] as const;

const WORLD_APPLICABILITY_KEYS = [
  "validFrom",
  "validUntil",
  "conditions",
] as const;

const WORLD_DERIVATION_KEYS = [
  "ruleId",
  "ruleVersion",
  "inputRefs",
] as const;

const WORLD_OBSERVATION_COMMON_KEYS = [
  "kind",
  "observationId",
  "world",
  "subject",
  "property",
  "origin",
  "observedAt",
  "assertedAt",
  "recordedAt",
  "source",
  "evidenceRefs",
  "sourceRevision",
  "sourceSequence",
  "confidence",
  "applicability",
  "idempotencyKey",
  "supersedesObservationId",
  "derivation",
] as const;

const WORLD_STATE_QUERY_KEYS = [
  "world",
  "subjectKind",
  "subjects",
  "properties",
  "propertyName",
  "locationRefs",
  "text",
  "origins",
  "freshness",
  "statuses",
  "limit",
  "cursor",
  "maxBytes",
] as const;

function invalid(path: string, message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", `${path} ${message}`, {
    details: { field: path },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw invalid(path, "must be a non-null object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(path, "must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalid(path, "must not contain symbol keys");
  }
  return value;
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw invalid(`${path}.${unknown}`, "is not a supported field");
  }
}

function readNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalid(path, "must be a non-empty string");
  }
  return value;
}

function readBoundedString(
  value: unknown,
  path: string,
  maxChars: number,
): string {
  const text = readNonEmptyString(value, path);
  if (text.length > maxChars) {
    throw invalid(path, `must be at most ${maxChars} characters`);
  }
  return text;
}

function readOptionalString(
  object: Record<string, unknown>,
  key: string,
  path: string,
  maxChars: number,
): string | undefined {
  if (object[key] === undefined) {
    return undefined;
  }
  return readBoundedString(object[key], `${path}.${key}`, maxChars);
}

function readOptionalAbortSignal(
  object: Record<string, unknown>,
  key: string,
  path: string,
): AbortSignal | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "object" || value === null) {
    throw invalid(`${path}.${key}`, "must be an AbortSignal");
  }
  const candidate = value as {
    readonly aborted?: unknown;
    readonly throwIfAborted?: unknown;
  };
  if (
    typeof candidate.aborted !== "boolean" ||
    typeof candidate.throwIfAborted !== "function"
  ) {
    throw invalid(`${path}.${key}`, "must be an AbortSignal");
  }
  return value as AbortSignal;
}

function readNonNegativeInteger(value: unknown, path: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw invalid(path, "must be a non-negative safe integer");
  }
  return value;
}

function readOptionalNonNegativeInteger(
  object: Record<string, unknown>,
  key: string,
  path: string,
): number | undefined {
  if (object[key] === undefined) {
    return undefined;
  }
  return readNonNegativeInteger(object[key], `${path}.${key}`);
}

function readBoundedInteger(
  value: unknown,
  path: string,
  min: number,
  max: number,
): number {
  const parsed = readNonNegativeInteger(value, path);
  if (parsed < min || parsed > max) {
    throw invalid(path, `must be between ${min} and ${max}`);
  }
  return parsed;
}

function readOptionalBoundedInteger(
  object: Record<string, unknown>,
  key: string,
  path: string,
  min: number,
  max: number,
): number | undefined {
  if (object[key] === undefined) {
    return undefined;
  }
  return readBoundedInteger(object[key], `${path}.${key}`, min, max);
}

function readArray(
  value: unknown,
  path: string,
  min: number,
  max: number,
): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw invalid(path, "must be an array");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== value.length ||
    keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))
  ) {
    throw invalid(path, "must not be sparse or contain non-index properties");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalid(path, "must not contain symbol keys");
  }
  if (value.length < min || value.length > max) {
    throw invalid(path, `must contain between ${min} and ${max} items`);
  }
  return value;
}

function readOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (
    typeof value !== "string" ||
    !(allowed as readonly string[]).includes(value)
  ) {
    throw invalid(path, `must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function readUniqueStrings(
  value: unknown,
  path: string,
  maxItems: number,
  maxChars: number,
): readonly string[] {
  const items = readArray(value, path, 0, maxItems).map((item, index) =>
    readBoundedString(item, `${path}[${index}]`, maxChars),
  );
  if (new Set(items).size !== items.length) {
    throw invalid(path, "must not contain duplicates");
  }
  return items;
}

function readOptionalStringArray(
  object: Record<string, unknown>,
  key: string,
  path: string,
  maxItems: number,
  maxChars: number,
): readonly string[] | undefined {
  if (object[key] === undefined) {
    return undefined;
  }
  return readUniqueStrings(object[key], `${path}.${key}`, maxItems, maxChars);
}

export function parseWorldIdentity(
  value: unknown,
  path = "world",
): NormalizedWorldIdentity {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_IDENTITY_KEYS, path);
  const maxChars = WORLD_PROPERTY_LIMITS.maxStringChars;
  const generation = readOptionalString(object, "generation", path, maxChars);
  const gameId = readOptionalString(object, "gameId", path, maxChars);
  const edition = readOptionalString(object, "edition", path, maxChars);
  const environmentRevision = readOptionalString(
    object,
    "environmentRevision",
    path,
    maxChars,
  );
  return normalizeWorldIdentity({
    worldId: readBoundedString(object.worldId, `${path}.worldId`, maxChars),
    adapterId: readBoundedString(
      object.adapterId,
      `${path}.adapterId`,
      maxChars,
    ),
    ...(generation === undefined ? {} : { generation }),
    ...(gameId === undefined ? {} : { gameId }),
    ...(edition === undefined ? {} : { edition }),
    ...(environmentRevision === undefined ? {} : { environmentRevision }),
  });
}

/**
 * World identities in a batch must not silently disagree. The batch world is
 * authoritative for omitted fields; a provided field must match exactly.
 */
function assertSameWorld(
  candidate: WorldIdentity,
  expected: NormalizedWorldIdentity,
  path: string,
): void {
  if (candidate.worldId !== expected.worldId) {
    throw invalid(`${path}.worldId`, "must match the batch world");
  }
  if ((candidate.generation ?? WORLD_DEFAULT_GENERATION) !== expected.generation) {
    throw invalid(`${path}.generation`, "must match the batch world generation");
  }
  if (candidate.adapterId !== expected.adapterId) {
    throw invalid(`${path}.adapterId`, "must match the batch world");
  }
  if (candidate.gameId !== undefined && candidate.gameId !== expected.gameId) {
    throw invalid(`${path}.gameId`, "must match the batch world");
  }
  if (candidate.edition !== undefined && candidate.edition !== expected.edition) {
    throw invalid(`${path}.edition`, "must match the batch world");
  }
  if (
    candidate.environmentRevision !== undefined &&
    candidate.environmentRevision !== expected.environmentRevision
  ) {
    throw invalid(`${path}.environmentRevision`, "must match the batch world");
  }
}

function parseNativeEntityRef(
  value: unknown,
  path: string,
  expected: { readonly adapterId?: string; readonly generation: string },
): NativeEntityRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, NATIVE_ENTITY_REF_KEYS, path);
  const adapterId = readBoundedString(
    object.adapterId,
    `${path}.adapterId`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  if (expected.adapterId !== undefined && adapterId !== expected.adapterId) {
    throw invalid(`${path}.adapterId`, "must match the world adapter");
  }
  const generation =
    readOptionalString(
      object,
      "generation",
      path,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ) ?? expected.generation;
  if (generation !== expected.generation) {
    throw invalid(`${path}.generation`, "must match the subject world generation");
  }
  const nativeRevision = readOptionalString(
    object,
    "nativeRevision",
    path,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const idStability = readOneOf(
    object.idStability,
    NATIVE_ENTITY_ID_STABILITIES,
    `${path}.idStability`,
  ) as NativeEntityIdStability;
  return {
    adapterId,
    nativeEntityId: readBoundedString(
      object.nativeEntityId,
      `${path}.nativeEntityId`,
      WORLD_BATCH_LIMITS.maxSubjectIdChars,
    ),
    generation,
    idStability,
    ...(nativeRevision === undefined ? {} : { nativeRevision }),
  };
}

function parseSubjectRef(
  value: unknown,
  path: string,
  kind: "entity" | "object",
  world?: NormalizedWorldIdentity,
): WorldSubjectRef {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    kind === "entity" ? WORLD_ENTITY_KEYS : WORLD_OBJECT_KEYS,
    path,
  );
  if (object.kind !== kind) {
    throw invalid(`${path}.kind`, `must be ${kind}`);
  }
  const worldId = readBoundedString(
    object.worldId,
    `${path}.worldId`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  if (world !== undefined && worldId !== world.worldId) {
    throw invalid(`${path}.worldId`, "must match the query world");
  }
  const generation =
    readOptionalString(
      object,
      "generation",
      path,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ) ?? world?.generation;
  if (
    world !== undefined &&
    (generation ?? WORLD_DEFAULT_GENERATION) !== world.generation
  ) {
    throw invalid(`${path}.generation`, "must match the query world generation");
  }
  const resolvedGeneration = generation ?? WORLD_DEFAULT_GENERATION;
  const idKey = kind === "entity" ? "entityId" : "objectId";
  const subjectId = readBoundedString(
    object[idKey],
    `${path}.${idKey}`,
    WORLD_BATCH_LIMITS.maxSubjectIdChars,
  );
  const nativeRef =
    object.nativeRef === undefined
      ? undefined
      : parseResourceRef(object.nativeRef, `${path}.nativeRef`);
  const locationRef =
    object.locationRef === undefined
      ? undefined
      : parseResourceRef(object.locationRef, `${path}.locationRef`);
  const nativeIdentity =
    kind === "entity" && object.nativeIdentity !== undefined
      ? parseNativeEntityRef(object.nativeIdentity, `${path}.nativeIdentity`, {
          ...(world === undefined ? {} : { adapterId: world.adapterId }),
          generation: resolvedGeneration,
        })
      : undefined;

  const base = {
    worldId,
    generation: resolvedGeneration,
    ...(nativeRef === undefined ? {} : { nativeRef }),
    ...(locationRef === undefined ? {} : { locationRef }),
  };
  if (kind === "entity") {
    return normalizeSubjectRef(
      {
        kind: "entity",
        entityId: subjectId,
        ...(nativeIdentity === undefined ? {} : { nativeIdentity }),
        ...base,
      },
      resolvedGeneration,
    ) as WorldEntityRef;
  }
  return normalizeSubjectRef(
    { kind: "object", objectId: subjectId, ...base },
    resolvedGeneration,
  ) as WorldObjectRef;
}

export function parseWorldEntityRef(
  value: unknown,
  path = "entity",
  world?: NormalizedWorldIdentity,
): WorldEntityRef {
  return parseSubjectRef(value, path, "entity", world) as WorldEntityRef;
}

export function parseWorldObjectRef(
  value: unknown,
  path = "object",
  world?: NormalizedWorldIdentity,
): WorldObjectRef {
  return parseSubjectRef(value, path, "object", world) as WorldObjectRef;
}

export function parseWorldSubjectRef(
  value: unknown,
  path = "subject",
  world?: NormalizedWorldIdentity,
): WorldSubjectRef {
  const object = readRecord(value, path);
  if (object.kind === "entity") {
    return parseWorldEntityRef(value, path, world);
  }
  if (object.kind === "object") {
    return parseWorldObjectRef(value, path, world);
  }
  throw invalid(`${path}.kind`, "must be entity or object");
}

export function parseWorldPropertyKey(
  value: unknown,
  path = "property",
): WorldPropertyKey {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_PROPERTY_KEY_KEYS, path);
  const namespace = readBoundedString(
    object.namespace,
    `${path}.namespace`,
    WORLD_PROPERTY_LIMITS.maxNamespaceChars,
  );
  const name = readBoundedString(
    object.name,
    `${path}.name`,
    WORLD_PROPERTY_LIMITS.maxNameChars,
  );
  for (const [label, text] of [
    ["namespace", namespace],
    ["name", name],
  ] as const) {
    if (/[\s:\u0000-\u001f]/u.test(text)) {
      throw invalid(
        `${path}.${label}`,
        "must not contain whitespace, ':' or control characters",
      );
    }
  }
  return { namespace, name };
}

function readBoundedJsonValue(value: unknown, path: string): unknown {
  if (!isBoundedJson(value)) {
    throw invalid(path, "must be bounded plain JSON");
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw invalid(path, "must be serializable JSON");
  }
  if (
    serialized === undefined ||
    Buffer.byteLength(serialized, "utf8") >
      WORLD_PROPERTY_LIMITS.maxJsonBytes
  ) {
    throw invalid(
      path,
      `must serialize to at most ${WORLD_PROPERTY_LIMITS.maxJsonBytes} bytes`,
    );
  }
  return value;
}

export function parseWorldPropertyValue(
  value: unknown,
  path = "value",
): WorldPropertyValue {
  const object = readRecord(value, path);
  const type = readOneOf(
    object.type,
    WORLD_PROPERTY_VALUE_TYPES,
    `${path}.type`,
  );
  switch (type) {
    case "null":
      assertKnownKeys(object, ["type"], path);
      return { type: "null" };
    case "boolean":
      assertKnownKeys(object, ["type", "value"], path);
      if (typeof object.value !== "boolean") {
        throw invalid(`${path}.value`, "must be a boolean");
      }
      return { type: "boolean", value: object.value };
    case "number": {
      assertKnownKeys(object, ["type", "value", "unit"], path);
      if (typeof object.value !== "number" || !Number.isFinite(object.value)) {
        throw invalid(`${path}.value`, "must be a finite number");
      }
      const unit = readOptionalString(
        object,
        "unit",
        path,
        WORLD_PROPERTY_LIMITS.maxUnitChars,
      );
      return {
        type: "number",
        value: object.value,
        ...(unit === undefined ? {} : { unit }),
      };
    }
    case "string":
      assertKnownKeys(object, ["type", "value"], path);
      return {
        type: "string",
        value: readBoundedString(
          object.value,
          `${path}.value`,
          WORLD_PROPERTY_LIMITS.maxStringChars,
        ),
      };
    case "enum": {
      assertKnownKeys(object, ["type", "value", "namespace"], path);
      const namespace = readOptionalString(
        object,
        "namespace",
        path,
        WORLD_PROPERTY_LIMITS.maxNamespaceChars,
      );
      return {
        type: "enum",
        value: readBoundedString(
          object.value,
          `${path}.value`,
          WORLD_PROPERTY_LIMITS.maxStringChars,
        ),
        ...(namespace === undefined ? {} : { namespace }),
      };
    }
    case "reference":
      assertKnownKeys(object, ["type", "value"], path);
      return {
        type: "reference",
        value: parseResourceRef(object.value, `${path}.value`),
      };
    case "json":
      assertKnownKeys(object, ["type", "schemaId", "value"], path);
      return {
        type: "json",
        schemaId: readBoundedString(
          object.schemaId,
          `${path}.schemaId`,
          WORLD_PROPERTY_LIMITS.maxSchemaIdChars,
        ),
        value: readBoundedJsonValue(object.value, `${path}.value`),
      };
  }
}

function parseWorldApplicability(
  value: unknown,
  path: string,
): WorldApplicability {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_APPLICABILITY_KEYS, path);
  const validFrom = readOptionalNonNegativeInteger(object, "validFrom", path);
  const validUntil = readOptionalNonNegativeInteger(object, "validUntil", path);
  if (
    validFrom !== undefined &&
    validUntil !== undefined &&
    validFrom > validUntil
  ) {
    throw invalid(path, "validFrom must not be after validUntil");
  }
  const conditions = readOptionalStringArray(object, "conditions", path, 16, 256);
  return {
    ...(validFrom === undefined ? {} : { validFrom }),
    ...(validUntil === undefined ? {} : { validUntil }),
    ...(conditions === undefined ? {} : { conditions }),
  };
}

function parseWorldDerivation(
  value: unknown,
  path: string,
): WorldDerivation {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_DERIVATION_KEYS, path);
  const inputRefs = readArray(object.inputRefs, `${path}.inputRefs`, 1, 16).map(
    (item, index) =>
      parseResourceRef(item, `${path}.inputRefs[${index}]`),
  );
  return {
    ruleId: readBoundedString(
      object.ruleId,
      `${path}.ruleId`,
      WORLD_BATCH_LIMITS.maxRuleIdChars,
    ),
    ruleVersion: readBoundedString(
      object.ruleVersion,
      `${path}.ruleVersion`,
      WORLD_BATCH_LIMITS.maxRuleVersionChars,
    ),
    inputRefs,
  };
}

function parseEvidenceRefs(
  value: unknown,
  path: string,
): readonly EvidenceRef[] {
  return readArray(value, path, 0, WORLD_BATCH_LIMITS.maxEvidenceRefs).map(
    (item, index) => parseEvidenceRef(item, `${path}[${index}]`),
  );
}

function assertOriginMatchesProvenance(
  origin: WorldFactOrigin,
  source: Provenance,
  path: string,
): void {
  const expected: Readonly<Record<WorldFactOrigin, readonly string[]>> = {
    observed: ["direct_observation"],
    reported: ["adapter_report", "execution_result"],
    derived: ["system_generated", "structured_extraction"],
    inferred: ["model_inference"],
  };
  if (!expected[origin].includes(source.kind)) {
    throw invalid(
      `${path}.source.kind`,
      `must be ${expected[origin].join(" or ")} for origin ${origin}`,
    );
  }
}

/**
 * Item worlds may omit fields supplied by the batch world, but never
 * contradict it. This keeps a batch on one world/generation without inventing
 * a second identity.
 */
function parseObservationWorld(
  value: unknown,
  path: string,
  batchWorld: NormalizedWorldIdentity,
): NormalizedWorldIdentity {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_IDENTITY_KEYS, path);
  const merged: Record<string, unknown> = { ...batchWorld };
  for (const key of WORLD_IDENTITY_KEYS) {
    if (object[key] !== undefined) {
      merged[key] = object[key];
    }
  }
  const world = parseWorldIdentity(merged, path);
  assertSameWorld(world, batchWorld, path);
  return world;
}

function parseObservationBase(
  object: Record<string, unknown>,
  path: string,
  batchWorld: NormalizedWorldIdentity,
): {
  readonly observationId: string;
  readonly world: NormalizedWorldIdentity;
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;
  readonly origin: WorldFactOrigin;
  readonly observedAt?: number;
  readonly assertedAt?: number;
  readonly recordedAt: number;
  readonly source: Provenance;
  readonly evidenceRefs: readonly EvidenceRef[];
  readonly sourceRevision?: string;
  readonly sourceSequence?: number;
  readonly confidence?: Confidence;
  readonly applicability?: WorldApplicability;
  readonly idempotencyKey?: string;
  readonly supersedesObservationId?: string;
  readonly derivation?: WorldDerivation;
} {
  const world = parseObservationWorld(
    object.world,
    `${path}.world`,
    batchWorld,
  );

  const origin = readOneOf(
    object.origin,
    WORLD_FACT_ORIGINS,
    `${path}.origin`,
  );
  const source = parseProvenance(object.source, `${path}.source`);
  assertOriginMatchesProvenance(origin, source, path);

  const derivation =
    object.derivation === undefined
      ? undefined
      : parseWorldDerivation(object.derivation, `${path}.derivation`);
  if (origin === "derived" && derivation === undefined) {
    throw invalid(
      `${path}.derivation`,
      "is required for a derived observation",
    );
  }
  if (origin !== "derived" && derivation !== undefined) {
    throw invalid(
      `${path}.derivation`,
      "is only allowed for a derived observation",
    );
  }

  return {
    observationId: readBoundedString(
      object.observationId,
      `${path}.observationId`,
      WORLD_BATCH_LIMITS.maxObservationIdChars,
    ),
    world,
    subject: parseWorldSubjectRef(object.subject, `${path}.subject`, world),
    property: parseWorldPropertyKey(object.property, `${path}.property`),
    origin,
    observedAt: readOptionalNonNegativeInteger(object, "observedAt", path),
    assertedAt: readOptionalNonNegativeInteger(object, "assertedAt", path),
    recordedAt: readNonNegativeInteger(
      object.recordedAt,
      `${path}.recordedAt`,
    ),
    source,
    evidenceRefs: parseEvidenceRefs(
      object.evidenceRefs,
      `${path}.evidenceRefs`,
    ),
    sourceRevision: readOptionalString(
      object,
      "sourceRevision",
      path,
      WORLD_BATCH_LIMITS.maxSourceRevisionChars,
    ),
    sourceSequence: readOptionalNonNegativeInteger(
      object,
      "sourceSequence",
      path,
    ),
    confidence:
      object.confidence === undefined
        ? undefined
        : parseConfidence(object.confidence, `${path}.confidence`),
    applicability:
      object.applicability === undefined
        ? undefined
        : parseWorldApplicability(
            object.applicability,
            `${path}.applicability`,
          ),
    idempotencyKey: readOptionalString(
      object,
      "idempotencyKey",
      path,
      WORLD_BATCH_LIMITS.maxIdempotencyKeyChars,
    ),
    supersedesObservationId: readOptionalString(
      object,
      "supersedesObservationId",
      path,
      WORLD_BATCH_LIMITS.maxObservationIdChars,
    ),
    ...(derivation === undefined ? {} : { derivation }),
  };
}

export function parseWorldObservation(
  value: unknown,
  path = "observation",
  batchWorld?: NormalizedWorldIdentity,
): WorldObservationInput {
  const object = readRecord(value, path);
  const kind = readOneOf(
    object.kind,
    ["assertion", "retraction"] as const,
    `${path}.kind`,
  );
  const world =
    batchWorld ?? parseWorldIdentity(object.world, `${path}.world`);
  const base = parseObservationBase(object, path, world);

  if (kind === "assertion") {
    assertKnownKeys(
      object,
      [...WORLD_OBSERVATION_COMMON_KEYS, "value"],
      path,
    );
    return {
      ...base,
      kind: "assertion",
      value: parseWorldPropertyValue(object.value, `${path}.value`),
    } satisfies WorldAssertionObservation;
  }

  assertKnownKeys(
    object,
    [...WORLD_OBSERVATION_COMMON_KEYS, "targetObservationId"],
    path,
  );
  if (object.supersedesObservationId !== undefined) {
    throw invalid(
      `${path}.supersedesObservationId`,
      "is not allowed on a retraction; use targetObservationId",
    );
  }
  if (object.derivation !== undefined) {
    throw invalid(
      `${path}.derivation`,
      "is not allowed on a retraction",
    );
  }
  const targetObservationId = readBoundedString(
    object.targetObservationId,
    `${path}.targetObservationId`,
    WORLD_BATCH_LIMITS.maxObservationIdChars,
  );
  if (targetObservationId === base.observationId) {
    throw invalid(
      `${path}.targetObservationId`,
      "must not refer to the retraction itself",
    );
  }
  return {
    ...base,
    kind: "retraction",
    targetObservationId,
  } satisfies WorldRetractionObservation;
}

export function parseWorldObservationBatch(
  value: unknown,
): WorldObservationBatch {
  const path = "batch";
  const object = readRecord(value, path);
  assertKnownKeys(object, ["world", "observations", "cursor"], path);

  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw invalid(path, "must be serializable");
  }
  if (
    Buffer.byteLength(serialized, "utf8") >
    WORLD_BATCH_LIMITS.maxSerializedBytes
  ) {
    throw invalid(
      path,
      `must serialize to at most ${WORLD_BATCH_LIMITS.maxSerializedBytes} bytes`,
    );
  }

  const world = parseWorldIdentity(object.world, `${path}.world`);
  const observations = readArray(
    object.observations,
    `${path}.observations`,
    0,
    WORLD_BATCH_LIMITS.maxObservations,
  ).map((item, index) =>
    parseWorldObservation(
      item,
      `${path}.observations[${index}]`,
      world,
    ),
  );

  const cursor = readOptionalString(
    object,
    "cursor",
    path,
    WORLD_BATCH_LIMITS.maxSourceRevisionChars,
  );
  return {
    world,
    observations,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

function parseSubjects(
  value: unknown,
  path: string,
  world: NormalizedWorldIdentity,
): readonly WorldSubjectRef[] {
  return readArray(
    value,
    path,
    0,
    WORLD_QUERY_LIMITS.maxSubjectFilters,
  ).map((item, index) =>
    parseWorldSubjectRef(item, `${path}[${index}]`, world),
  );
}

function parseProperties(
  value: unknown,
  path: string,
): readonly WorldPropertyKey[] {
  return readArray(
    value,
    path,
    0,
    WORLD_QUERY_LIMITS.maxPropertyFilters,
  ).map((item, index) =>
    parseWorldPropertyKey(item, `${path}[${index}]`),
  );
}

function parseLocationRefs(
  value: unknown,
  path: string,
): readonly ResourceRef[] {
  return readArray(
    value,
    path,
    0,
    WORLD_QUERY_LIMITS.maxLocationRefs,
  ).map((item, index) => parseResourceRef(item, `${path}[${index}]`));
}

export function parseWorldStateQuery(
  value: unknown,
  path = "query",
): WorldStateQuery {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_STATE_QUERY_KEYS, path);
  const world = parseWorldIdentity(object.world, `${path}.world`);
  const subjects =
    object.subjects === undefined
      ? undefined
      : parseSubjects(object.subjects, `${path}.subjects`, world);
  const properties =
    object.properties === undefined
      ? undefined
      : parseProperties(object.properties, `${path}.properties`);
  const locationRefs =
    object.locationRefs === undefined
      ? undefined
      : parseLocationRefs(object.locationRefs, `${path}.locationRefs`);
  const text =
    object.text === undefined
      ? undefined
      : readBoundedString(
          object.text,
          `${path}.text`,
          WORLD_QUERY_LIMITS.maxTextChars,
        );
  const origins =
    object.origins === undefined
      ? undefined
      : readUniqueStrings(
          object.origins,
          `${path}.origins`,
          WORLD_FACT_ORIGINS.length,
          64,
        ).map((item, index) =>
          readOneOf(
            item,
            WORLD_FACT_ORIGINS,
            `${path}.origins[${index}]`,
          ),
        );
  const freshness =
    object.freshness === undefined
      ? undefined
      : readUniqueStrings(
          object.freshness,
          `${path}.freshness`,
          WORLD_FRESHNESS_STATUSES.length,
          32,
        ).map((item, index) =>
          readOneOf(
            item,
            WORLD_FRESHNESS_STATUSES,
            `${path}.freshness[${index}]`,
          ),
        );
  const statuses =
    object.statuses === undefined
      ? undefined
      : (readUniqueStrings(
          object.statuses,
          `${path}.statuses`,
          WORLD_KNOWLEDGE_STATUSES.length,
          32,
        ).map((item, index) =>
          readOneOf(
            item,
            WORLD_KNOWLEDGE_STATUSES,
            `${path}.statuses[${index}]`,
          ),
        ) as readonly WorldKnowledgeStatus[]);
  const limit = readOptionalBoundedInteger(
    object,
    "limit",
    path,
    1,
    WORLD_QUERY_LIMITS.maxLimit,
  );
  const cursor = readOptionalString(
    object,
    "cursor",
    path,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  const maxBytes = readOptionalBoundedInteger(
    object,
    "maxBytes",
    path,
    1,
    WORLD_QUERY_LIMITS.maxMaxBytes,
  );
  return {
    world,
    ...(object.subjectKind === undefined ? {} : {
      subjectKind: readOneOf(object.subjectKind, WORLD_SUBJECT_KINDS, `${path}.subjectKind`),
    }),
    ...(subjects === undefined ? {} : { subjects }),
    ...(properties === undefined ? {} : { properties }),
    ...(object.propertyName === undefined ? {} : {
      propertyName: readBoundedString(
        object.propertyName,
        `${path}.propertyName`,
        WORLD_PROPERTY_LIMITS.maxNameChars,
      ),
    }),
    ...(locationRefs === undefined ? {} : { locationRefs }),
    ...(text === undefined ? {} : { text }),
    ...(origins === undefined ? {} : { origins }),
    ...(freshness === undefined ? {} : { freshness }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  };
}

export function parseWorldRevisionQuery(
  value: unknown,
  path = "query",
): WorldRevisionQuery {
  const object = readRecord(value, path);
  const { revision: revisionValue, ...stateQuery } = object;
  const base = parseWorldStateQuery(stateQuery, path);
  const revision = readBoundedString(
    revisionValue,
    `${path}.revision`,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  if (worldRevisionNumber(revision) === null) {
    throw invalid(`${path}.revision`, "must be a revision returned by this provider");
  }
  return { ...base, revision };
}

export function parseWorldEntityReadInput(
  value: unknown,
  path = "input",
): WorldEntityReadInput {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    ["world", "entity", "properties", "limit", "maxBytes"],
    path,
  );
  const world = parseWorldIdentity(object.world, `${path}.world`);
  const properties =
    object.properties === undefined
      ? undefined
      : parseProperties(object.properties, `${path}.properties`);
  const limit = readOptionalBoundedInteger(
    object,
    "limit",
    path,
    1,
    WORLD_QUERY_LIMITS.maxLimit,
  );
  const maxBytes = readOptionalBoundedInteger(
    object,
    "maxBytes",
    path,
    1,
    WORLD_QUERY_LIMITS.maxMaxBytes,
  );
  return {
    world,
    entity: parseWorldEntityRef(object.entity, `${path}.entity`, world),
    ...(properties === undefined ? {} : { properties }),
    ...(limit === undefined ? {} : { limit }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  };
}

export function parseWorldChangeQuery(
  value: unknown,
  path = "query",
): WorldChangeQuery {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    [
      "world",
      "sinceRevision",
      "untilRevision",
      "since",
      "until",
      "subjects",
      "kinds",
      "limit",
      "cursor",
      "maxBytes",
    ],
    path,
  );
  const world = parseWorldIdentity(object.world, `${path}.world`);
  const sinceRevision = readOptionalString(
    object,
    "sinceRevision",
    path,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  const untilRevision = readOptionalString(
    object,
    "untilRevision",
    path,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  for (const [label, token] of [
    ["sinceRevision", sinceRevision],
    ["untilRevision", untilRevision],
  ] as const) {
    if (token !== undefined && worldRevisionNumber(token) === null) {
      throw invalid(
        `${path}.${label}`,
        "must be a revision returned by this provider",
      );
    }
  }
  const since = readOptionalNonNegativeInteger(object, "since", path);
  const until = readOptionalNonNegativeInteger(object, "until", path);
  if (since !== undefined && until !== undefined && since > until) {
    throw invalid(path, "since must not be after until");
  }
  const subjects =
    object.subjects === undefined
      ? undefined
      : parseSubjects(object.subjects, `${path}.subjects`, world);
  const kinds =
    object.kinds === undefined
      ? undefined
      : (readUniqueStrings(
          object.kinds,
          `${path}.kinds`,
          WORLD_QUERY_LIMITS.maxChangeKinds,
          64,
        ).map((item, index) =>
          readOneOf(
            item,
            WORLD_CHANGE_KINDS,
            `${path}.kinds[${index}]`,
          ),
        ) as readonly WorldChangeKind[]);
  const limit = readOptionalBoundedInteger(
    object,
    "limit",
    path,
    1,
    WORLD_QUERY_LIMITS.maxLimit,
  );
  const cursor = readOptionalString(
    object,
    "cursor",
    path,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  const maxBytes = readOptionalBoundedInteger(
    object,
    "maxBytes",
    path,
    1,
    WORLD_QUERY_LIMITS.maxMaxBytes,
  );
  return {
    world,
    ...(sinceRevision === undefined ? {} : { sinceRevision }),
    ...(untilRevision === undefined ? {} : { untilRevision }),
    ...(since === undefined ? {} : { since }),
    ...(until === undefined ? {} : { until }),
    ...(subjects === undefined ? {} : { subjects }),
    ...(kinds === undefined ? {} : { kinds }),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  };
}

export function parseWorldUnknownQuery(
  value: unknown,
  path = "query",
): WorldUnknownQuery {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    [
      "world",
      "subjects",
      "properties",
      "limit",
      "cursor",
      "maxBytes",
    ],
    path,
  );
  const world = parseWorldIdentity(object.world, `${path}.world`);
  const subjects =
    object.subjects === undefined
      ? undefined
      : parseSubjects(object.subjects, `${path}.subjects`, world);
  const properties =
    object.properties === undefined
      ? undefined
      : parseProperties(object.properties, `${path}.properties`);
  const limit = readOptionalBoundedInteger(
    object,
    "limit",
    path,
    1,
    WORLD_QUERY_LIMITS.maxLimit,
  );
  const cursor = readOptionalString(
    object,
    "cursor",
    path,
    WORLD_QUERY_LIMITS.maxCursorChars,
  );
  const maxBytes = readOptionalBoundedInteger(
    object,
    "maxBytes",
    path,
    1,
    WORLD_QUERY_LIMITS.maxMaxBytes,
  );
  return {
    world,
    ...(subjects === undefined ? {} : { subjects }),
    ...(properties === undefined ? {} : { properties }),
    ...(limit === undefined ? {} : { limit }),
    ...(cursor === undefined ? {} : { cursor }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  };
}

/**
 * Validates a trusted call context and returns the normalized fact scope.
 * A caller cannot expand scope through query arguments; the composition binds
 * it before this boundary.
 */
export function parseWorldCallContext(
  value: unknown,
  path = "context",
): {
  readonly scope: ResourceScope;
  readonly factScope: WorldFactScope;
  readonly actorId?: string;
  readonly signal?: AbortSignal;
} {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["scope", "actorId", "signal"], path);
  const scope = parseResourceScope(object.scope, `${path}.scope`);
  let factScope: WorldFactScope;
  try {
    factScope = normalizeWorldFactScope(scope);
  } catch {
    throw invalid(
      `${path}.scope.type`,
      "must be world, agent or session for the World Model",
    );
  }
  const actorId = readOptionalString(
    object,
    "actorId",
    path,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const signal = readOptionalAbortSignal(object, "signal", path);
  return {
    scope,
    factScope,
    ...(actorId === undefined ? {} : { actorId }),
    ...(signal === undefined ? {} : { signal }),
  };
}

const WORLD_FRESHNESS_RULE_KEYS = [
  "property",
  "subjectKind",
  "origin",
  "sourceId",
  "recentAfterMs",
  "maxAgeMs",
] as const;

const WORLD_SUBJECT_KINDS = ["entity", "object"] as const;

function parseWorldFreshnessRule(
  value: unknown,
  path: string,
): WorldFreshnessRule {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_FRESHNESS_RULE_KEYS, path);
  const property =
    object.property === undefined
      ? undefined
      : parseWorldPropertyKey(object.property, `${path}.property`);
  const subjectKind =
    object.subjectKind === undefined
      ? undefined
      : readOneOf(
          object.subjectKind,
          WORLD_SUBJECT_KINDS,
          `${path}.subjectKind`,
        );
  const origin =
    object.origin === undefined
      ? undefined
      : readOneOf(
          object.origin,
          WORLD_FACT_ORIGINS,
          `${path}.origin`,
        );
  const sourceId = readOptionalString(
    object,
    "sourceId",
    path,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  if (
    property === undefined &&
    subjectKind === undefined &&
    origin === undefined &&
    sourceId === undefined
  ) {
    throw invalid(
      path,
      "must select at least one of property, subjectKind, origin or sourceId",
    );
  }
  const maxAgeMs = readNonNegativeInteger(
    object.maxAgeMs,
    `${path}.maxAgeMs`,
  );
  const recentAfterMs =
    object.recentAfterMs === undefined
      ? undefined
      : readNonNegativeInteger(
          object.recentAfterMs,
          `${path}.recentAfterMs`,
        );
  if (recentAfterMs !== undefined && recentAfterMs > maxAgeMs) {
    throw invalid(
      `${path}.recentAfterMs`,
      "must be less than or equal to maxAgeMs",
    );
  }
  return {
    ...(property === undefined ? {} : { property }),
    ...(subjectKind === undefined ? {} : { subjectKind }),
    ...(origin === undefined ? {} : { origin }),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(recentAfterMs === undefined ? {} : { recentAfterMs }),
    maxAgeMs,
  };
}

export function parseWorldFreshnessPolicy(
  value: unknown,
  path = "freshnessPolicy",
): WorldFreshnessPolicy {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["rules"], path);
  return {
    rules: readArray(object.rules, `${path}.rules`, 0, 64).map(
      (item, index) =>
        parseWorldFreshnessRule(
          item,
          `${path}.rules[${index}]`,
        ),
    ),
  };
}

export function parseWorldProviderIdentity(
  value: unknown,
  path = "identity",
): DomainProviderIdentity<typeof WORLD_PROVIDER_DOMAIN> {
  return parseDomainProviderIdentityFor(
    value,
    WORLD_PROVIDER_DOMAIN,
    path,
  );
}

// One conflict assertion is retained per active source, so this is a
// corruption guard rather than a domain limit; it must not reject a
// legitimately large conflict set.
const MAX_STORED_ASSERTIONS = 100_000;

const WORLD_PROJECTION_KEYS = [
  "scope",
  "worldId",
  "generation",
  "subject",
  "property",
  "state",
] as const;

const WORLD_CHANGE_EVENT_KEYS = [
  "eventId",
  "worldId",
  "generation",
  "scope",
  "revision",
  "kind",
  "subject",
  "property",
  "before",
  "after",
  "evidenceRefs",
  "recordedAt",
] as const;

const WORLD_STATE_REVISION_KEYS = [
  "worldId",
  "generation",
  "scope",
  "revision",
  "recordedAt",
  "sourceCursor",
  "changedRefs",
] as const;

const WORLD_FACT_ASSERTION_KEYS = [
  "observationId",
  "sourceKind",
  "sourceId",
  "sourceRevision",
  "sourceSequence",
  "origin",
  "observedAt",
  "assertedAt",
  "recordedAt",
  "applicability",
  "confidence",
  "evidenceRefs",
  "value",
] as const;

function parseStoredAssertionRef(
  value: unknown,
  path: string,
): WorldFactAssertionRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_FACT_ASSERTION_KEYS, path);
  const sourceId = readOptionalString(
    object,
    "sourceId",
    path,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const sourceRevision = readOptionalString(
    object,
    "sourceRevision",
    path,
    WORLD_BATCH_LIMITS.maxSourceRevisionChars,
  );
  const sourceSequence = readOptionalNonNegativeInteger(
    object,
    "sourceSequence",
    path,
  );
  const observedAt = readOptionalNonNegativeInteger(object, "observedAt", path);
  const assertedAt = readOptionalNonNegativeInteger(object, "assertedAt", path);
  return {
    observationId: readBoundedString(
      object.observationId,
      `${path}.observationId`,
      WORLD_BATCH_LIMITS.maxObservationIdChars,
    ),
    sourceKind: readOneOf(
      object.sourceKind,
      PROVENANCE_KINDS,
      `${path}.sourceKind`,
    ),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(sourceRevision === undefined ? {} : { sourceRevision }),
    ...(sourceSequence === undefined ? {} : { sourceSequence }),
    origin: readOneOf(object.origin, WORLD_FACT_ORIGINS, `${path}.origin`),
    ...(observedAt === undefined ? {} : { observedAt }),
    ...(assertedAt === undefined ? {} : { assertedAt }),
    recordedAt: readNonNegativeInteger(object.recordedAt, `${path}.recordedAt`),
    ...(object.applicability === undefined
      ? {}
      : {
          applicability: parseWorldApplicability(
            object.applicability,
            `${path}.applicability`,
          ),
        }),
    ...(object.confidence === undefined
      ? {}
      : {
          confidence: parseConfidence(
            object.confidence,
            `${path}.confidence`,
          ),
        }),
    evidenceRefs: parseEvidenceRefs(
      object.evidenceRefs,
      `${path}.evidenceRefs`,
    ),
    value: parseWorldPropertyValue(object.value, `${path}.value`),
  };
}

function parseStoredAssertionRefs(
  value: unknown,
  path: string,
  minimum: number,
): readonly WorldFactAssertionRef[] {
  return readArray(value, path, minimum, MAX_STORED_ASSERTIONS).map(
    (item, index) => parseStoredAssertionRef(item, `${path}[${index}]`),
  );
}

/**
 * Parses a persisted knowledge state. Stored projections are derived records;
 * a row that no longer matches this contract is corruption, not new input.
 */
export function parseStoredWorldKnowledgeState(
  value: unknown,
  path = "state",
): WorldKnowledgeState<WorldPropertyValue> {
  const object = readRecord(value, path);
  const status = readOneOf(
    object.status,
    WORLD_KNOWLEDGE_STATUSES,
    `${path}.status`,
  );
  if (status === "known") {
    assertKnownKeys(
      object,
      [
        "status",
        "value",
        "origin",
        "freshness",
        "confidence",
        "evidenceRefs",
        "assertions",
      ],
      path,
    );
    return {
      status,
      value: parseWorldPropertyValue(object.value, `${path}.value`),
      origin: readOneOf(object.origin, WORLD_FACT_ORIGINS, `${path}.origin`),
      freshness: parseFreshness(object.freshness, `${path}.freshness`),
      confidence: parseConfidence(object.confidence, `${path}.confidence`),
      evidenceRefs: parseEvidenceRefs(
        object.evidenceRefs,
        `${path}.evidenceRefs`,
      ),
      assertions: parseStoredAssertionRefs(
        object.assertions,
        `${path}.assertions`,
        1,
      ),
    };
  }
  if (status === "unknown") {
    assertKnownKeys(object, ["status", "reason", "lastKnown"], path);
    const reason = readOptionalString(
      object,
      "reason",
      path,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    );
    return {
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(object.lastKnown === undefined
        ? {}
        : {
            lastKnown: parseWorldPropertyValue(
              object.lastKnown,
              `${path}.lastKnown`,
            ),
          }),
    };
  }
  if (status === "stale") {
    assertKnownKeys(
      object,
      [
        "status",
        "lastKnown",
        "lastVerifiedAt",
        "reason",
        "origin",
        "evidenceRefs",
      ],
      path,
    );
    const lastVerifiedAt = readOptionalNonNegativeInteger(
      object,
      "lastVerifiedAt",
      path,
    );
    const reason = readOptionalString(
      object,
      "reason",
      path,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    );
    return {
      status,
      lastKnown: parseWorldPropertyValue(
        object.lastKnown,
        `${path}.lastKnown`,
      ),
      ...(lastVerifiedAt === undefined ? {} : { lastVerifiedAt }),
      ...(reason === undefined ? {} : { reason }),
      ...(object.origin === undefined
        ? {}
        : {
            origin: readOneOf(
              object.origin,
              WORLD_FACT_ORIGINS,
              `${path}.origin`,
            ),
          }),
      ...(object.evidenceRefs === undefined
        ? {}
        : {
            evidenceRefs: parseEvidenceRefs(
              object.evidenceRefs,
              `${path}.evidenceRefs`,
            ),
          }),
    };
  }
  if (status === "conflict") {
    assertKnownKeys(object, ["status", "assertions"], path);
    return {
      status,
      assertions: parseStoredAssertionRefs(
        object.assertions,
        `${path}.assertions`,
        2,
      ),
    };
  }
  assertKnownKeys(object, ["status", "reason", "lastKnown"], path);
  return {
    status,
    reason: readBoundedString(
      object.reason,
      `${path}.reason`,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ),
    ...(object.lastKnown === undefined
      ? {}
      : {
          lastKnown: parseWorldPropertyValue(
            object.lastKnown,
            `${path}.lastKnown`,
          ),
        }),
  };
}

export function parseStoredWorldProjection(
  value: unknown,
  path = "projection",
): WorldProjectionRecord {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_PROJECTION_KEYS, path);
  const worldId = readBoundedString(
    object.worldId,
    `${path}.worldId`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const generation = readBoundedString(
    object.generation,
    `${path}.generation`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const subject = parseWorldSubjectRef(object.subject, `${path}.subject`);
  if (subject.worldId !== worldId || subject.generation !== generation) {
    throw invalid(`${path}.subject`, "must match the projection world");
  }
  return {
    scope: normalizeWorldFactScope(
      parseResourceScope(object.scope, `${path}.scope`),
    ),
    worldId,
    generation,
    subject,
    property: parseWorldPropertyKey(object.property, `${path}.property`),
    state: parseStoredWorldKnowledgeState(object.state, `${path}.state`),
  };
}

function readStoredRevision(value: unknown, path: string): string {
  const revision = readBoundedString(value, path, 32);
  if (worldRevisionNumber(revision) === null) {
    throw invalid(path, "must be a well-formed world revision token");
  }
  return revision;
}

function parseOptionalStoredState(
  value: unknown,
  path: string,
): WorldKnowledgeState<WorldPropertyValue> | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  return parseStoredWorldKnowledgeState(value, path);
}

export function parseStoredWorldChange(
  value: unknown,
  path = "change",
): WorldChangeEvent {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_CHANGE_EVENT_KEYS, path);
  const worldId = readBoundedString(
    object.worldId,
    `${path}.worldId`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const generation = readBoundedString(
    object.generation,
    `${path}.generation`,
    WORLD_PROPERTY_LIMITS.maxStringChars,
  );
  const subject = parseWorldSubjectRef(object.subject, `${path}.subject`);
  if (subject.worldId !== worldId || subject.generation !== generation) {
    throw invalid(`${path}.subject`, "must match the change world");
  }
  const before = parseOptionalStoredState(object.before, `${path}.before`);
  const after = parseOptionalStoredState(object.after, `${path}.after`);
  return {
    eventId: readBoundedString(
      object.eventId,
      `${path}.eventId`,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ),
    worldId,
    generation,
    scope: parseResourceScope(object.scope, `${path}.scope`),
    revision: readStoredRevision(object.revision, `${path}.revision`),
    kind: readOneOf(object.kind, WORLD_CHANGE_KINDS, `${path}.kind`),
    subject,
    ...(object.property === undefined
      ? {}
      : {
          property: parseWorldPropertyKey(
            object.property,
            `${path}.property`,
          ),
        }),
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    evidenceRefs: parseEvidenceRefs(
      object.evidenceRefs,
      `${path}.evidenceRefs`,
    ),
    recordedAt: readNonNegativeInteger(object.recordedAt, `${path}.recordedAt`),
  };
}

export function parseStoredWorldRevision(
  value: unknown,
  path = "revision",
): WorldStateRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, WORLD_STATE_REVISION_KEYS, path);
  const sourceCursor = readOptionalString(
    object,
    "sourceCursor",
    path,
    WORLD_BATCH_LIMITS.maxSourceRevisionChars,
  );
  return {
    worldId: readBoundedString(
      object.worldId,
      `${path}.worldId`,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ),
    generation: readBoundedString(
      object.generation,
      `${path}.generation`,
      WORLD_PROPERTY_LIMITS.maxStringChars,
    ),
    scope: parseResourceScope(object.scope, `${path}.scope`),
    revision: readStoredRevision(object.revision, `${path}.revision`),
    recordedAt: readNonNegativeInteger(object.recordedAt, `${path}.recordedAt`),
    ...(sourceCursor === undefined ? {} : { sourceCursor }),
    changedRefs: readArray(
      object.changedRefs,
      `${path}.changedRefs`,
      0,
      MAX_STORED_ASSERTIONS,
    ).map((item, index) =>
      parseResourceRef(item, `${path}.changedRefs[${index}]`),
    ),
  };
}
