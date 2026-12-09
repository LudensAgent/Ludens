/**
 * Runtime validation for shared contracts. Callers use these parsers at trust
 * boundaries; TypeScript types alone are not a validation boundary.
 */

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import {
  DOMAIN_OPERATION_DECLARATION_KEYS,
  OPERATION_SCHEMA_REF_KEYS,
  type DomainOperationDeclaration,
  type OperationSchemaRef,
} from "@ludensagent/cognitive-resources/contracts/operations";
import {
  DOMAIN_PROVIDER_IDENTITY_KEYS,
  PROVIDER_DOMAINS,
  PROVIDER_HEALTH_STATUSES,
  PROVIDER_LIFECYCLE_STATUSES,
  PROVIDER_LIFECYCLE_STATE_KEYS,
  type DomainProviderIdentity,
  type ProviderDomain,
  type ProviderHealth,
  type ProviderLifecycleState,
  type ProviderLifecycleStatus,
} from "@ludensagent/cognitive-resources/contracts/provider";
import {
  EVIDENCE_REF_KEYS,
  EVIDENCE_RELATIONS,
  PROVENANCE_KEYS,
  PROVENANCE_KINDS,
  RESOURCE_DIAGNOSTICS_KEYS,
  RESOURCE_ISSUE_KEYS,
  RESOURCE_REF_KEYS,
  RESOURCE_SCOPE_TYPES,
  type Confidence,
  type EvidenceRef,
  type EvidenceRelation,
  type Freshness,
  type Provenance,
  type ProvenanceKind,
  type ResourceDiagnostics,
  type ResourceIssue,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";

const MAX_EXCERPT_CHARS = 512;
const MAX_ISSUE_MESSAGE_CHARS = 1_000;
const MAX_OPERATION_ID_CHARS = 200;
const MAX_OPERATION_CONTRACT_VERSION_CHARS = 100;
const MAX_SCHEMA_ID_CHARS = 500;
const MAX_SCHEMA_REVISION_CHARS = 200;

function invalid(path: string, message: string): DomainProviderError {
  return new DomainProviderError(
    "invalid_input",
    `${path} ${message}`,
    { details: { field: path } },
  );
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
  value: Record<string, unknown>,
  key: string,
  path: string,
): string | undefined {
  if (value[key] === undefined) {
    return undefined;
  }
  return readNonEmptyString(value[key], `${path}.${key}`);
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

function readArray(value: unknown, path: string): readonly unknown[] {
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
  return value;
}

function readStringArray(value: unknown, path: string): readonly string[] {
  return readArray(value, path).map((entry, index) =>
    readNonEmptyString(entry, `${path}[${index}]`),
  );
}

function readOneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
  path: string,
): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw invalid(path, `must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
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

export function parseResourceRef(
  value: unknown,
  path = "resourceRef",
): ResourceRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_REF_KEYS, path);
  return deepFreeze({
    providerId: readNonEmptyString(object.providerId, `${path}.providerId`),
    resourceType: readNonEmptyString(
      object.resourceType,
      `${path}.resourceType`,
    ),
    resourceId: readNonEmptyString(object.resourceId, `${path}.resourceId`),
    ...(object.revision === undefined
      ? {}
      : { revision: readNonEmptyString(object.revision, `${path}.revision`) }),
    ...(object.contentHash === undefined
      ? {}
      : {
          contentHash: readNonEmptyString(
            object.contentHash,
            `${path}.contentHash`,
          ),
        }),
  });
}

type ScopeParser = (
  object: Record<string, unknown>,
  path: string,
) => ResourceScope;

const SCOPE_PARSERS: Record<ResourceScope["type"], ScopeParser> = {
  global: (object, path) => {
    assertKnownKeys(object, ["type"], path);
    return deepFreeze({ type: "global" as const });
  },
  agent: (object, path) => {
    assertKnownKeys(object, ["type", "agentId"], path);
    return deepFreeze({
      type: "agent" as const,
      agentId: readNonEmptyString(object.agentId, `${path}.agentId`),
    });
  },
  world: (object, path) => {
    assertKnownKeys(object, ["type", "worldId"], path);
    return deepFreeze({
      type: "world" as const,
      worldId: readNonEmptyString(object.worldId, `${path}.worldId`),
    });
  },
  session: (object, path) => {
    assertKnownKeys(object, ["type", "sessionId"], path);
    return deepFreeze({
      type: "session" as const,
      sessionId: readNonEmptyString(object.sessionId, `${path}.sessionId`),
    });
  },
  project: (object, path) => {
    assertKnownKeys(object, ["type", "projectId"], path);
    return deepFreeze({
      type: "project" as const,
      projectId: readNonEmptyString(object.projectId, `${path}.projectId`),
    });
  },
  adapter: (object, path) => {
    assertKnownKeys(object, ["type", "adapterId"], path);
    return deepFreeze({
      type: "adapter" as const,
      adapterId: readNonEmptyString(object.adapterId, `${path}.adapterId`),
    });
  },
};

export function parseResourceScope(
  value: unknown,
  path = "scope",
): ResourceScope {
  const object = readRecord(value, path);
  const type = readOneOf(
    object.type,
    RESOURCE_SCOPE_TYPES,
    `${path}.type`,
  );
  return SCOPE_PARSERS[type](object, path);
}

export function parseProvenance(
  value: unknown,
  path = "provenance",
): Provenance {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROVENANCE_KEYS, path);
  const kind = readOneOf<ProvenanceKind>(
    object.kind,
    PROVENANCE_KINDS,
    `${path}.kind`,
  );
  const sourceId = readOptionalString(object, "sourceId", path);
  const method = readOptionalString(object, "method", path);
  const actorId = readOptionalString(object, "actorId", path);
  return deepFreeze({
    kind,
    recordedAt: readNonNegativeInteger(
      object.recordedAt,
      `${path}.recordedAt`,
    ),
    ...(sourceId === undefined ? {} : { sourceId }),
    ...(object.sourceRef === undefined
      ? {}
      : {
          sourceRef: parseResourceRef(
            object.sourceRef,
            `${path}.sourceRef`,
          ),
        }),
    ...(method === undefined ? {} : { method }),
    ...(actorId === undefined ? {} : { actorId }),
  });
}

export function parseEvidenceRef(
  value: unknown,
  path = "evidenceRef",
): EvidenceRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, EVIDENCE_REF_KEYS, path);
  const excerpt = readOptionalString(object, "excerpt", path);
  if (excerpt !== undefined && excerpt.length > MAX_EXCERPT_CHARS) {
    throw invalid(
      `${path}.excerpt`,
      `must be at most ${MAX_EXCERPT_CHARS} characters`,
    );
  }
  return deepFreeze({
    id: readNonEmptyString(object.id, `${path}.id`),
    source: parseResourceRef(object.source, `${path}.source`),
    relation: readOneOf<EvidenceRelation>(
      object.relation,
      EVIDENCE_RELATIONS,
      `${path}.relation`,
    ),
    ...(excerpt === undefined ? {} : { excerpt }),
  });
}

export function parseFreshness(value: unknown, path = "freshness"): Freshness {
  const object = readRecord(value, path);
  if (object.status === "current" || object.status === "recent") {
    assertKnownKeys(object, ["status", "verifiedAt", "validUntil"], path);
    const verifiedAt =
      object.verifiedAt === undefined
        ? undefined
        : readNonNegativeInteger(
            object.verifiedAt,
            `${path}.verifiedAt`,
          );
    const validUntil =
      object.validUntil === undefined
        ? undefined
        : readNonNegativeInteger(
            object.validUntil,
            `${path}.validUntil`,
          );
    return deepFreeze({
      status: object.status,
      ...(verifiedAt === undefined ? {} : { verifiedAt }),
      ...(validUntil === undefined ? {} : { validUntil }),
    });
  }
  if (object.status === "historical") {
    assertKnownKeys(object, ["status", "recordedAt"], path);
    return deepFreeze({
      status: "historical" as const,
      recordedAt: readNonNegativeInteger(
        object.recordedAt,
        `${path}.recordedAt`,
      ),
    });
  }
  if (object.status === "stale") {
    assertKnownKeys(object, ["status", "lastVerifiedAt"], path);
    const lastVerifiedAt =
      object.lastVerifiedAt === undefined
        ? undefined
        : readNonNegativeInteger(
            object.lastVerifiedAt,
            `${path}.lastVerifiedAt`,
          );
    return deepFreeze({
      status: "stale" as const,
      ...(lastVerifiedAt === undefined ? {} : { lastVerifiedAt }),
    });
  }
  if (object.status === "unknown") {
    assertKnownKeys(object, ["status"], path);
    return deepFreeze({ status: "unknown" as const });
  }
  throw invalid(
    `${path}.status`,
    "must be one of: current, recent, historical, stale, unknown",
  );
}

export function parseConfidence(
  value: unknown,
  path = "confidence",
): Confidence {
  const object = readRecord(value, path);
  if (object.kind === "unknown") {
    assertKnownKeys(object, ["kind"], path);
    return deepFreeze({ kind: "unknown" as const });
  }
  if (object.kind === "qualitative") {
    assertKnownKeys(object, ["kind", "level"], path);
    return deepFreeze({
      kind: "qualitative" as const,
      level: readOneOf(object.level, ["low", "medium", "high"] as const, `${path}.level`),
    });
  }
  if (object.kind === "numeric") {
    assertKnownKeys(object, ["kind", "value"], path);
    if (
      typeof object.value !== "number" ||
      !Number.isFinite(object.value) ||
      object.value < 0 ||
      object.value > 1
    ) {
      throw invalid(`${path}.value`, "must be a finite number in [0, 1]");
    }
    return deepFreeze({
      kind: "numeric" as const,
      value: object.value,
    });
  }
  throw invalid(
    `${path}.kind`,
    "must be one of: unknown, qualitative, numeric",
  );
}

function readKnownProviderDomain(
  object: Record<string, unknown>,
  path: string,
): ProviderDomain {
  return readOneOf<ProviderDomain>(
    object.domain,
    PROVIDER_DOMAINS,
    `${path}.domain`,
  );
}

function readExpectedProviderDomain<D extends string>(
  object: Record<string, unknown>,
  expectedDomain: D,
  path: string,
): D {
  if (typeof expectedDomain !== "string" || expectedDomain.length === 0) {
    throw invalid("expectedDomain", "must be a non-empty string");
  }
  if (object.domain !== expectedDomain) {
    throw invalid(
      `${path}.domain`,
      `must equal expected domain ${expectedDomain}`,
    );
  }
  return expectedDomain;
}

function identityFromObject<D extends string>(
  object: Record<string, unknown>,
  resolveDomain: () => D,
  path: string,
): DomainProviderIdentity<D> {
  // Preserve the historical error order: providerId before domain.
  const providerId = readNonEmptyString(
    object.providerId,
    `${path}.providerId`,
  );
  const domain = resolveDomain();
  return deepFreeze({
    providerId,
    domain,
    implementationVersion: readNonEmptyString(
      object.implementationVersion,
      `${path}.implementationVersion`,
    ),
    contractVersion: readNonEmptyString(
      object.contractVersion,
      `${path}.contractVersion`,
    ),
  });
}

function lifecycleFromObject<D extends string>(
  object: Record<string, unknown>,
  resolveDomain: () => D,
  path: string,
): ProviderLifecycleState<D> {
  // Preserve the historical error order: providerId before domain.
  const providerId = readNonEmptyString(
    object.providerId,
    `${path}.providerId`,
  );
  const domain = resolveDomain();
  return deepFreeze({
    providerId,
    domain,
    status: readOneOf<ProviderLifecycleStatus>(
      object.status,
      PROVIDER_LIFECYCLE_STATUSES,
      `${path}.status`,
    ),
  });
}

export function parseDomainProviderIdentity(
  value: unknown,
  path = "identity",
): DomainProviderIdentity {
  const object = readRecord(value, path);
  assertKnownKeys(object, DOMAIN_PROVIDER_IDENTITY_KEYS, path);
  return identityFromObject(
    object,
    () => readKnownProviderDomain(object, path),
    path,
  );
}

export function parseDomainProviderIdentityFor<D extends string>(
  value: unknown,
  expectedDomain: D,
  path = "identity",
): DomainProviderIdentity<D> {
  const object = readRecord(value, path);
  assertKnownKeys(object, DOMAIN_PROVIDER_IDENTITY_KEYS, path);
  return identityFromObject(
    object,
    () => readExpectedProviderDomain(object, expectedDomain, path),
    path,
  );
}

export function parseProviderLifecycleState(
  value: unknown,
  path = "lifecycle",
): ProviderLifecycleState {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROVIDER_LIFECYCLE_STATE_KEYS, path);
  return lifecycleFromObject(
    object,
    () => readKnownProviderDomain(object, path),
    path,
  );
}

export function parseProviderLifecycleStateFor<D extends string>(
  value: unknown,
  expectedDomain: D,
  path = "lifecycle",
): ProviderLifecycleState<D> {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROVIDER_LIFECYCLE_STATE_KEYS, path);
  return lifecycleFromObject(
    object,
    () => readExpectedProviderDomain(object, expectedDomain, path),
    path,
  );
}

function parseOperationSchemaRef(
  value: unknown,
  path: string,
): OperationSchemaRef {
  const object = readRecord(value, path);
  assertKnownKeys(object, OPERATION_SCHEMA_REF_KEYS, path);
  return deepFreeze({
    schemaId: readBoundedString(
      object.schemaId,
      `${path}.schemaId`,
      MAX_SCHEMA_ID_CHARS,
    ),
    revision: readBoundedString(
      object.revision,
      `${path}.revision`,
      MAX_SCHEMA_REVISION_CHARS,
    ),
  });
}

export function parseDomainOperationDeclaration(
  value: unknown,
  path = "operation",
): DomainOperationDeclaration {
  const object = readRecord(value, path);
  assertKnownKeys(object, DOMAIN_OPERATION_DECLARATION_KEYS, path);
  return deepFreeze({
    operationId: readBoundedString(
      object.operationId,
      `${path}.operationId`,
      MAX_OPERATION_ID_CHARS,
    ),
    contractVersion: readBoundedString(
      object.contractVersion,
      `${path}.contractVersion`,
      MAX_OPERATION_CONTRACT_VERSION_CHARS,
    ),
    inputSchema: parseOperationSchemaRef(
      object.inputSchema,
      `${path}.inputSchema`,
    ),
    outputSchema: parseOperationSchemaRef(
      object.outputSchema,
      `${path}.outputSchema`,
    ),
  });
}

export function parseProviderHealth(
  value: unknown,
  path = "health",
): ProviderHealth {
  const object = readRecord(value, path);
  if (object.status === "healthy") {
    assertKnownKeys(object, ["status"], path);
    return deepFreeze({ status: "healthy" as const });
  }
  if (
    object.status === "degraded" ||
    object.status === "unavailable"
  ) {
    assertKnownKeys(object, ["status", "reason"], path);
    const reason = readOptionalString(object, "reason", path);
    return deepFreeze({
      status: object.status,
      ...(reason === undefined ? {} : { reason }),
    });
  }
  throw invalid(
    `${path}.status`,
    `must be one of: ${PROVIDER_HEALTH_STATUSES.join(", ")}`,
  );
}

export function parseResourceIssue(
  value: unknown,
  path = "issue",
): ResourceIssue {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_ISSUE_KEYS, path);
  if (typeof object.retryable !== "boolean") {
    throw invalid(`${path}.retryable`, "must be a boolean");
  }
  const message = readNonEmptyString(object.message, `${path}.message`);
  if (message.length > MAX_ISSUE_MESSAGE_CHARS) {
    throw invalid(
      `${path}.message`,
      `must be at most ${MAX_ISSUE_MESSAGE_CHARS} characters`,
    );
  }
  return deepFreeze({
    providerId: readNonEmptyString(object.providerId, `${path}.providerId`),
    code: readNonEmptyString(object.code, `${path}.code`),
    retryable: object.retryable,
    message,
  });
}

export function parseResourceDiagnostics(
  value: unknown,
  path = "diagnostics",
): ResourceDiagnostics {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_DIAGNOSTICS_KEYS, path);
  if (typeof object.truncated !== "boolean") {
    throw invalid(`${path}.truncated`, "must be a boolean");
  }
  const nextCursor = readOptionalString(object, "nextCursor", path);
  return deepFreeze({
    completeness: readOneOf(
      object.completeness,
      ["complete", "partial"] as const,
      `${path}.completeness`,
    ),
    failedProviderIds: readStringArray(
      object.failedProviderIds,
      `${path}.failedProviderIds`,
    ),
    notQueriedProviderIds: readStringArray(
      object.notQueriedProviderIds,
      `${path}.notQueriedProviderIds`,
    ),
    truncated: object.truncated,
    issues: readArray(object.issues, `${path}.issues`).map(
      (entry, index) =>
        parseResourceIssue(entry, `${path}.issues[${index}]`),
    ),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
}
