/**
 * Recovery validation for a persisted Registry snapshot.
 *
 * Corrupt or inconsistent data fails closed with a `storage_corrupt` error
 * that identifies the object path. A parse error is never treated as an
 * empty Registry, and unknown future schema versions are rejected rather
 * than silently downgraded.
 */

import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import {
  CONTENT_HASH_PATTERN,
  DEFINITION_SEMANTIC_FIELDS,
  deepFreeze,
  skillIdentityKey,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import type {
  BaseRegistration,
  CandidateRevision,
  LifecycleObjectType,
  LifecycleOperation,
  LifecycleRecord,
  LineageRecord,
  LineageRelation,
  RegistrationStatus,
  ReleaseStatus,
  SkillDefinition,
  SkillDefinitionInput,
  SkillRelease,
  TrialOutcome,
  TrialRecord,
  UsageRecord,
  ValidationRecord,
  ValidationStatus,
} from "@ludensagent/capabilities/registry/types";
import { CONTENT_SCHEMA_VERSION } from "@ludensagent/capabilities/registry/types";
import { STORE_SCHEMA_VERSION } from "@ludensagent/capabilities/storage/store";
import type {
  AggregateState,
  MutationReceipt,
  RegistryState,
} from "@ludensagent/capabilities/storage/store";
import {
  candidateKey,
  mutationKey,
} from "@ludensagent/capabilities/storage/store";

function corrupt(
  path: string,
  message: string,
  objectType?: string,
  objectId?: string,
): RegistryError {
  return new RegistryError("storage_corrupt", `${path} ${message}`, {
    objectType,
    objectId,
    field: path,
  });
}

function asRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw corrupt(path, "must be a non-null object");
  }
  return value as Record<string, unknown>;
}

function knownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw corrupt(`${path}.${unknown}`, "is not a supported field");
  }
}

function text(
  value: Record<string, unknown>,
  key: string,
  path: string,
  objectType?: string,
  objectId?: string,
): string {
  const entry = value[key];
  if (typeof entry !== "string" || entry.length === 0) {
    throw corrupt(
      `${path}.${key}`,
      "must be a non-empty string",
      objectType,
      objectId,
    );
  }
  return entry;
}

function nullableText(
  value: Record<string, unknown>,
  key: string,
  path: string,
  objectType?: string,
  objectId?: string,
): string | null {
  if (value[key] === null) {
    return null;
  }
  return text(value, key, path, objectType, objectId);
}

function integer(
  value: Record<string, unknown>,
  key: string,
  path: string,
  minimum: number,
  objectType?: string,
  objectId?: string,
): number {
  const entry = value[key];
  if (
    typeof entry !== "number" ||
    !Number.isInteger(entry) ||
    entry < minimum
  ) {
    throw corrupt(
      `${path}.${key}`,
      `must be an integer >= ${minimum}`,
      objectType,
      objectId,
    );
  }
  return entry;
}

function oneOfString<T extends string>(
  value: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  path: string,
  objectType?: string,
  objectId?: string,
): T {
  const entry = value[key];
  if (typeof entry !== "string" || !allowed.includes(entry as T)) {
    throw corrupt(
      `${path}.${key}`,
      `must be one of: ${allowed.join(", ")}`,
      objectType,
      objectId,
    );
  }
  return entry as T;
}

function stringArray(
  value: Record<string, unknown>,
  key: string,
  path: string,
  objectType?: string,
  objectId?: string,
): readonly string[] {
  const entry = value[key];
  if (!Array.isArray(entry)) {
    throw corrupt(
      `${path}.${key}`,
      "must be an array",
      objectType,
      objectId,
    );
  }
  return entry.map((item: unknown, index: number) => {
    if (typeof item !== "string") {
      throw corrupt(
        `${path}.${key}[${index}]`,
        "must be a string",
        objectType,
        objectId,
      );
    }
    return item;
  });
}

function readRef(
  value: unknown,
  path: string,
  objectType?: string,
  objectId?: string,
): SkillRef {
  try {
    return validateSkillRef(value, path);
  } catch (error) {
    throw corrupt(
      path,
      `must be an exact SkillRef (${error instanceof Error ? error.message : "invalid"})`,
      objectType,
      objectId,
    );
  }
}

function readRefs(
  value: Record<string, unknown>,
  key: string,
  path: string,
): readonly SkillRef[] {
  const entry = value[key];
  if (!Array.isArray(entry)) {
    throw corrupt(`${path}.${key}`, "must be an array");
  }
  return entry.map((item, index) =>
    readRef(item, `${path}.${key}[${index}]`),
  );
}

function parseMap<T>(
  value: unknown,
  path: string,
  parse: (entry: unknown, key: string, entryPath: string) => T,
): Record<string, T> {
  const record = asRecord(value, path);
  const result = Object.create(null) as Record<string, T>;
  for (const [key, entry] of Object.entries(record)) {
    result[key] = parse(entry, key, `${path}.${key}`);
  }
  return result;
}

function parseDefinition(
  value: unknown,
  key: string,
  path: string,
): SkillDefinition {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [...DEFINITION_SEMANTIC_FIELDS, "contentSchemaVersion", "contentHash"],
    path,
  );

  const contentSchemaVersion = integer(
    object,
    "contentSchemaVersion",
    path,
    1,
    "definition",
    key,
  );
  if (contentSchemaVersion !== CONTENT_SCHEMA_VERSION) {
    throw new RegistryError(
      "unsupported_schema",
      `${path}.contentSchemaVersion ${contentSchemaVersion} is not supported`,
      { objectType: "definition", objectId: key },
    );
  }

  const declaredHash = object.contentHash;
  if (typeof declaredHash !== "string" || !CONTENT_HASH_PATTERN.test(declaredHash)) {
    throw corrupt(
      `${path}.contentHash`,
      "must match sha256:<64 lowercase hex characters>",
      "definition",
      key,
    );
  }

  const input: Record<string, unknown> = {};
  for (const field of DEFINITION_SEMANTIC_FIELDS) {
    input[field] = object[field];
  }

  let definition: SkillDefinition;
  try {
    definition = withContentHash(input as unknown as SkillDefinitionInput);
  } catch (error) {
    throw corrupt(
      path,
      `is not a valid Skill definition (${
        error instanceof Error ? error.message : "invalid"
      })`,
      "definition",
      key,
    );
  }

  if (definition.contentHash !== declaredHash) {
    throw corrupt(
      `${path}.contentHash`,
      "does not match the canonical definition",
      "definition",
      key,
    );
  }

  const ref = {
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: definition.contentHash,
  };
  if (skillRefKey(ref) !== key) {
    throw corrupt(
      path,
      "map key does not match the definition identity",
      "definition",
      key,
    );
  }

  return definition;
}

function parseBaseRegistration(
  value: unknown,
  key: string,
  path: string,
): BaseRegistration {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "registrationId",
      "ref",
      "providerId",
      "providerRegistrationRevision",
      "contract",
      "implementation",
      "status",
      "registeredBy",
      "source",
      "registeredAt",
      "aggregateRevision",
    ],
    path,
  );

  const contractObject = asRecord(object.contract, `${path}.contract`);
  knownKeys(contractObject, ["id", "version"], `${path}.contract`);
  const implementationObject = asRecord(
    object.implementation,
    `${path}.implementation`,
  );
  knownKeys(
    implementationObject,
    ["implementationId", "implementationVersion", "bindingKey"],
    `${path}.implementation`,
  );

  const registration: BaseRegistration = deepFreeze({
    registrationId: text(object, "registrationId", path),
    ref: readRef(object.ref, `${path}.ref`),
    providerId: text(object, "providerId", path),
    providerRegistrationRevision: text(
      object,
      "providerRegistrationRevision",
      path,
    ),
    contract: deepFreeze({
      id: text(contractObject, "id", `${path}.contract`),
      version: text(contractObject, "version", `${path}.contract`),
    }),
    implementation: deepFreeze({
      implementationId: text(
        implementationObject,
        "implementationId",
        `${path}.implementation`,
      ),
      implementationVersion: text(
        implementationObject,
        "implementationVersion",
        `${path}.implementation`,
      ),
      bindingKey: text(
        implementationObject,
        "bindingKey",
        `${path}.implementation`,
      ),
    }),
    status: oneOfString<RegistrationStatus>(
      object,
      "status",
      ["registered", "disabled", "revoked"],
      path,
    ),
    registeredBy: text(object, "registeredBy", path),
    source: text(object, "source", path),
    registeredAt: text(object, "registeredAt", path),
    aggregateRevision: integer(object, "aggregateRevision", path, 0),
  });

  if (registration.registrationId !== key) {
    throw corrupt(path, "map key does not match registrationId");
  }
  return registration;
}

function parseCandidate(
  value: unknown,
  key: string,
  path: string,
): CandidateRevision {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "candidateId",
      "namespace",
      "skillId",
      "candidateRevision",
      "ref",
      "createdBy",
      "source",
      "createdAt",
      "changeSummary",
      "aggregateRevision",
    ],
    path,
  );

  const candidate: CandidateRevision = deepFreeze({
    candidateId: text(object, "candidateId", path),
    namespace: text(object, "namespace", path),
    skillId: text(object, "skillId", path),
    candidateRevision: integer(object, "candidateRevision", path, 1),
    ref: readRef(object.ref, `${path}.ref`),
    createdBy: text(object, "createdBy", path),
    source: text(object, "source", path),
    createdAt: text(object, "createdAt", path),
    changeSummary: text(object, "changeSummary", path),
    aggregateRevision: integer(object, "aggregateRevision", path, 0),
  });

  if (candidate.candidateId !== key) {
    throw corrupt(path, "map key does not match candidateId");
  }
  return candidate;
}

function parseRelease(
  value: unknown,
  key: string,
  path: string,
): SkillRelease {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "releaseId",
      "ref",
      "releaseRevision",
      "origin",
      "publishedBy",
      "source",
      "publishedAt",
      "validationRecordIds",
      "trialRecordIds",
      "dependencyLock",
      "policyRef",
      "status",
      "mutationId",
      "aggregateRevision",
    ],
    path,
  );

  const originObject = asRecord(object.origin, `${path}.origin`);
  let origin: SkillRelease["origin"];
  if (originObject.type === "base") {
    knownKeys(originObject, ["type", "registrationId"], `${path}.origin`);
    origin = deepFreeze({
      type: "base" as const,
      registrationId: text(originObject, "registrationId", `${path}.origin`),
    });
  } else if (originObject.type === "candidate") {
    knownKeys(
      originObject,
      ["type", "candidateRevision"],
      `${path}.origin`,
    );
    origin = deepFreeze({
      type: "candidate" as const,
      candidateRevision: integer(
        originObject,
        "candidateRevision",
        `${path}.origin`,
        1,
      ),
    });
  } else {
    throw corrupt(
      `${path}.origin.type`,
      'must be "base" or "candidate"',
    );
  }

  const release: SkillRelease = deepFreeze({
    releaseId: text(object, "releaseId", path),
    ref: readRef(object.ref, `${path}.ref`),
    releaseRevision: integer(object, "releaseRevision", path, 1),
    origin,
    publishedBy: text(object, "publishedBy", path),
    source: text(object, "source", path),
    publishedAt: text(object, "publishedAt", path),
    validationRecordIds: stringArray(
      object,
      "validationRecordIds",
      path,
    ),
    trialRecordIds: stringArray(object, "trialRecordIds", path),
    dependencyLock: readRefs(object, "dependencyLock", path),
    policyRef: nullableText(object, "policyRef", path),
    status: oneOfString<ReleaseStatus>(
      object,
      "status",
      ["active", "deprecated", "disabled", "revoked"],
      path,
    ),
    mutationId: text(object, "mutationId", path),
    aggregateRevision: integer(object, "aggregateRevision", path, 0),
  });

  if (release.releaseId !== key) {
    throw corrupt(path, "map key does not match releaseId");
  }
  return release;
}

function parseLifecycle(
  value: unknown,
  path: string,
): LifecycleRecord {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "lifecycleId",
      "objectType",
      "objectId",
      "ref",
      "operation",
      "fromStatus",
      "toStatus",
      "actorId",
      "source",
      "mutationId",
      "recordedAt",
      "aggregateRevision",
      "reason",
      "evidenceRefs",
    ],
    path,
  );

  return deepFreeze({
    lifecycleId: text(object, "lifecycleId", path),
    objectType: oneOfString<LifecycleObjectType>(
      object,
      "objectType",
      ["definition", "base_registration", "candidate", "release"],
      path,
    ),
    objectId: text(object, "objectId", path),
    ref: readRef(object.ref, `${path}.ref`),
    operation: oneOfString<LifecycleOperation>(
      object,
      "operation",
      [
        "register",
        "create_candidate",
        "revise_candidate",
        "publish",
        "deprecate",
        "disable",
        "enable",
        "revoke",
      ],
      path,
    ),
    fromStatus: nullableText(object, "fromStatus", path),
    toStatus: text(object, "toStatus", path),
    actorId: text(object, "actorId", path),
    source: text(object, "source", path),
    mutationId: text(object, "mutationId", path),
    recordedAt: text(object, "recordedAt", path),
    aggregateRevision: integer(object, "aggregateRevision", path, 0),
    reason: nullableText(object, "reason", path),
    evidenceRefs: stringArray(object, "evidenceRefs", path),
  });
}

function parseLineage(value: unknown, key: string, path: string): LineageRecord {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "lineageId",
      "candidateId",
      "candidateRevision",
      "ref",
      "relation",
      "sources",
      "createdBy",
      "source",
      "createdAt",
      "aggregateRevision",
    ],
    path,
  );

  const sources = readRefs(object, "sources", path);
  if (sources.length === 0) {
    throw corrupt(`${path}.sources`, "must not be empty");
  }

  const lineage: LineageRecord = deepFreeze({
    lineageId: text(object, "lineageId", path),
    candidateId: text(object, "candidateId", path),
    candidateRevision: integer(object, "candidateRevision", path, 1),
    ref: readRef(object.ref, `${path}.ref`),
    relation: oneOfString<LineageRelation>(
      object,
      "relation",
      ["derived-from", "combined-from", "adapted-from"],
      path,
    ),
    sources,
    createdBy: text(object, "createdBy", path),
    source: text(object, "source", path),
    createdAt: text(object, "createdAt", path),
    aggregateRevision: integer(object, "aggregateRevision", path, 0),
  });

  if (lineage.lineageId !== key) {
    throw corrupt(path, "map key does not match lineageId");
  }
  return lineage;
}

function parseGameVersion(value: unknown, path: string): GameVersion {
  const object = asRecord(value, path);
  knownKeys(object, ["scheme", "value"], path);
  return deepFreeze({
    scheme: text(object, "scheme", path),
    value: text(object, "value", path),
  });
}

function parseValidation(
  value: unknown,
  key: string,
  path: string,
): ValidationRecord {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "validationId",
      "ref",
      "contentHash",
      "validatorId",
      "validatorVersion",
      "status",
      "diagnostics",
      "evidenceRefs",
      "recordedBy",
      "source",
      "recordedAt",
      "mutationId",
    ],
    path,
  );

  const validation: ValidationRecord = deepFreeze({
    validationId: text(object, "validationId", path),
    ref: readRef(object.ref, `${path}.ref`),
    contentHash: text(object, "contentHash", path),
    validatorId: text(object, "validatorId", path),
    validatorVersion: text(object, "validatorVersion", path),
    status: oneOfString<ValidationStatus>(
      object,
      "status",
      ["passed", "failed"],
      path,
    ),
    diagnostics: stringArray(object, "diagnostics", path),
    evidenceRefs: stringArray(object, "evidenceRefs", path),
    recordedBy: text(object, "recordedBy", path),
    source: text(object, "source", path),
    recordedAt: text(object, "recordedAt", path),
    mutationId: text(object, "mutationId", path),
  });

  if (validation.validationId !== key) {
    throw corrupt(path, "map key does not match validationId");
  }
  if (
    !CONTENT_HASH_PATTERN.test(validation.contentHash) ||
    validation.contentHash !== validation.ref.contentHash
  ) {
    throw corrupt(
      `${path}.contentHash`,
      "must match the referenced definition content hash",
    );
  }
  return validation;
}

function parseTrial(value: unknown, key: string, path: string): TrialRecord {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "trialId",
      "ref",
      "contentHash",
      "outcome",
      "environment",
      "evidenceRefs",
      "recordedBy",
      "source",
      "recordedAt",
      "mutationId",
    ],
    path,
  );

  const environment = asRecord(object.environment, `${path}.environment`);
  knownKeys(
    environment,
    ["gameVersion", "environmentRevision"],
    `${path}.environment`,
  );

  const trial: TrialRecord = deepFreeze({
    trialId: text(object, "trialId", path),
    ref: readRef(object.ref, `${path}.ref`),
    contentHash: text(object, "contentHash", path),
    outcome: oneOfString<TrialOutcome>(
      object,
      "outcome",
      ["observed", "inconclusive", "failed"],
      path,
    ),
    environment: deepFreeze({
      gameVersion: parseGameVersion(
        environment.gameVersion,
        `${path}.environment.gameVersion`,
      ),
      environmentRevision: nullableText(
        environment,
        "environmentRevision",
        `${path}.environment`,
      ),
    }),
    evidenceRefs: stringArray(object, "evidenceRefs", path),
    recordedBy: text(object, "recordedBy", path),
    source: text(object, "source", path),
    recordedAt: text(object, "recordedAt", path),
    mutationId: text(object, "mutationId", path),
  });

  if (trial.trialId !== key) {
    throw corrupt(path, "map key does not match trialId");
  }
  if (!CONTENT_HASH_PATTERN.test(trial.contentHash) || trial.contentHash !== trial.ref.contentHash) {
    throw corrupt(
      `${path}.contentHash`,
      "must match the referenced definition content hash",
    );
  }
  return trial;
}

function parseUsage(value: unknown, key: string, path: string): UsageRecord {
  const object = asRecord(value, path);
  knownKeys(
    object,
    [
      "usageId",
      "ref",
      "releaseId",
      "executionId",
      "summary",
      "recordedBy",
      "source",
      "recordedAt",
      "mutationId",
    ],
    path,
  );

  const usage: UsageRecord = deepFreeze({
    usageId: text(object, "usageId", path),
    ref: readRef(object.ref, `${path}.ref`),
    releaseId: text(object, "releaseId", path),
    executionId: nullableText(object, "executionId", path),
    summary: text(object, "summary", path),
    recordedBy: text(object, "recordedBy", path),
    source: text(object, "source", path),
    recordedAt: text(object, "recordedAt", path),
    mutationId: text(object, "mutationId", path),
  });

  if (usage.usageId !== key) {
    throw corrupt(path, "map key does not match usageId");
  }
  return usage;
}

function parseAggregate(
  value: unknown,
  key: string,
  path: string,
): AggregateState {
  const object = asRecord(value, path);
  knownKeys(
    object,
    ["revision", "candidateRevision", "releaseRevision"],
    path,
  );
  return deepFreeze({
    revision: integer(object, "revision", path, 0),
    candidateRevision: integer(object, "candidateRevision", path, 0),
    releaseRevision: integer(object, "releaseRevision", path, 0),
  });
}

function parseMutation(
  value: unknown,
  key: string,
  path: string,
): MutationReceipt {
  const object = asRecord(value, path);
  knownKeys(
    object,
    ["key", "actorId", "mutationId", "operation", "fingerprint", "result"],
    path,
  );

  const resultObject = asRecord(object.result, `${path}.result`);
  knownKeys(resultObject, ["ref", "recordIds"], `${path}.result`);
  const recordIds = stringArray(resultObject, "recordIds", `${path}.result`);
  if (recordIds.length === 0) {
    throw corrupt(
      `${path}.result.recordIds`,
      "must reference at least one committed record",
    );
  }

  const receipt: MutationReceipt = deepFreeze({
    key: text(object, "key", path),
    actorId: text(object, "actorId", path),
    mutationId: text(object, "mutationId", path),
    operation: text(object, "operation", path),
    fingerprint: text(object, "fingerprint", path),
    result: deepFreeze({
      ref: readRef(resultObject.ref, `${path}.result.ref`),
      recordIds,
    }),
  });

  if (
    receipt.key !== key ||
    receipt.key !== mutationKey(receipt.actorId, receipt.mutationId)
  ) {
    throw corrupt(path, "mutation key does not match actor and mutation id");
  }
  if (!CONTENT_HASH_PATTERN.test(receipt.fingerprint)) {
    throw corrupt(
      `${path}.fingerprint`,
      "must match sha256:<64 lowercase hex characters>",
    );
  }
  return receipt;
}

function definitionFor(
  definitions: Readonly<Record<string, SkillDefinition>>,
  ref: SkillRef,
  path: string,
): SkillDefinition {
  const definition = definitions[skillRefKey(ref)];
  if (definition === undefined) {
    throw corrupt(
      path,
      "references a missing definition",
      "definition",
      skillRefKey(ref),
    );
  }
  return definition;
}

function aggregateFor(
  aggregates: Readonly<Record<string, AggregateState>>,
  ref: SkillRef,
  path: string,
): AggregateState {
  const aggregate = aggregates[skillIdentityKey(ref.namespace, ref.skillId)];
  if (aggregate === undefined) {
    throw corrupt(
      path,
      "references a missing aggregate",
      "aggregate",
      skillIdentityKey(ref.namespace, ref.skillId),
    );
  }
  return aggregate;
}

/**
 * Validate a decoded snapshot and return a deep-frozen state. Throws
 * `unsupported_schema` or `storage_corrupt`; never returns a partial state.
 */
export function parseRegistryState(value: unknown): RegistryState {
  const object = asRecord(value, "state");

  // Diagnose a newer schema before unknown fields: new fields are expected
  // in a version bump and must not be reported as corruption.
  const rawSchemaVersion = object.schemaVersion;
  if (
    typeof rawSchemaVersion !== "number" ||
    !Number.isInteger(rawSchemaVersion) ||
    rawSchemaVersion < 1
  ) {
    throw corrupt(
      "state.schemaVersion",
      "must be a positive integer",
    );
  }
  if (rawSchemaVersion !== STORE_SCHEMA_VERSION) {
    throw new RegistryError(
      "unsupported_schema",
      `state.schemaVersion ${rawSchemaVersion} is not supported`,
      { objectType: "state" },
    );
  }

  knownKeys(
    object,
    [
      "schemaVersion",
      "registryRevision",
      "aggregates",
      "definitions",
      "baseRegistrations",
      "candidates",
      "releases",
      "defaultReleases",
      "lifecycle",
      "lineages",
      "validations",
      "trials",
      "usages",
      "mutations",
    ],
    "state",
  );

  const registryRevision = integer(
    object,
    "registryRevision",
    "state",
    0,
  );

  const aggregates = parseMap(
    object.aggregates,
    "state.aggregates",
    parseAggregate,
  );
  const definitions = parseMap(
    object.definitions,
    "state.definitions",
    parseDefinition,
  );
  const baseRegistrations = parseMap(
    object.baseRegistrations,
    "state.baseRegistrations",
    parseBaseRegistration,
  );
  const candidates = parseMap(
    object.candidates,
    "state.candidates",
    parseCandidate,
  );
  const releases = parseMap(
    object.releases,
    "state.releases",
    parseRelease,
  );
  const lineages = parseMap(
    object.lineages,
    "state.lineages",
    parseLineage,
  );
  const validations = parseMap(
    object.validations,
    "state.validations",
    parseValidation,
  );
  const trials = parseMap(object.trials, "state.trials", parseTrial);
  const usages = parseMap(object.usages, "state.usages", parseUsage);
  const mutations = parseMap(
    object.mutations,
    "state.mutations",
    parseMutation,
  );

  const lifecycleValue = object.lifecycle;
  if (!Array.isArray(lifecycleValue)) {
    throw corrupt("state.lifecycle", "must be an array");
  }
  const lifecycle = lifecycleValue.map((entry, index) =>
    parseLifecycle(entry, `state.lifecycle[${index}]`),
  );

  const defaultRecord = asRecord(
    object.defaultReleases,
    "state.defaultReleases",
  );
  const defaultReleases = Object.create(null) as Record<string, string>;
  for (const [identity, releaseId] of Object.entries(defaultRecord)) {
    if (typeof releaseId !== "string" || releaseId.length === 0) {
      throw corrupt(
        `state.defaultReleases.${identity}`,
        "must be a non-empty release id",
      );
    }
    defaultReleases[identity] = releaseId;
  }

  for (const [key, definition] of Object.entries(definitions)) {
    const aggregate = aggregates[
      skillIdentityKey(definition.namespace, definition.skillId)
    ];
    if (aggregate === undefined) {
      throw corrupt(
        `state.definitions.${key}`,
        "has no aggregate revision record",
      );
    }
  }

  for (const [key, registration] of Object.entries(baseRegistrations)) {
    const definition = definitionFor(
      definitions,
      registration.ref,
      `state.baseRegistrations.${key}.ref`,
    );
    if (definition.kind !== "base") {
      throw corrupt(
        `state.baseRegistrations.${key}.ref`,
        'must reference a "base" definition',
      );
    }
    const aggregate = aggregateFor(
      aggregates,
      registration.ref,
      `state.baseRegistrations.${key}`,
    );
    if (registration.aggregateRevision > aggregate.revision) {
      throw corrupt(
        `state.baseRegistrations.${key}.aggregateRevision`,
        "exceeds the aggregate revision",
      );
    }
  }

  for (const [key, candidate] of Object.entries(candidates)) {
    const definition = definitionFor(
      definitions,
      candidate.ref,
      `state.candidates.${key}.ref`,
    );
    if (definition.kind !== "derived") {
      throw corrupt(
        `state.candidates.${key}.ref`,
        'must reference a "derived" definition',
      );
    }
    if (
      candidate.namespace !== candidate.ref.namespace ||
      candidate.skillId !== candidate.ref.skillId
    ) {
      throw corrupt(
        `state.candidates.${key}`,
        "namespace or skillId does not match the referenced definition",
      );
    }
    if (
      candidate.candidateId !==
      candidateKey(
        candidate.namespace,
        candidate.skillId,
        candidate.candidateRevision,
      )
    ) {
      throw corrupt(
        `state.candidates.${key}`,
        "candidate id does not match identity and revision",
      );
    }
    const aggregate = aggregateFor(
      aggregates,
      candidate.ref,
      `state.candidates.${key}`,
    );
    if (
      candidate.candidateRevision > aggregate.candidateRevision ||
      candidate.aggregateRevision > aggregate.revision
    ) {
      throw corrupt(
        `state.candidates.${key}`,
        "exceeds the aggregate revision counters",
      );
    }
  }

  for (const [key, release] of Object.entries(releases)) {
    const definition = definitionFor(
      definitions,
      release.ref,
      `state.releases.${key}.ref`,
    );
    if (release.origin.type === "base") {
      const registration = baseRegistrations[release.origin.registrationId];
      if (registration === undefined) {
        throw corrupt(
          `state.releases.${key}.origin`,
          "references a missing base registration",
        );
      }
      if (skillRefKey(registration.ref) !== skillRefKey(release.ref)) {
        throw corrupt(
          `state.releases.${key}.origin`,
          "base registration does not match the release ref",
        );
      }
    } else {
      const candidate =
        candidates[
          candidateKey(
            release.ref.namespace,
            release.ref.skillId,
            release.origin.candidateRevision,
          )
        ];
      if (candidate === undefined) {
        throw corrupt(
          `state.releases.${key}.origin`,
          "references a missing candidate revision",
        );
      }
      if (candidate.ref.contentHash !== release.ref.contentHash) {
        throw corrupt(
          `state.releases.${key}.origin`,
          "candidate content does not match the release ref",
        );
      }
    }

    for (const validationId of release.validationRecordIds) {
      const validation = validations[validationId];
      if (validation === undefined) {
        throw corrupt(
          `state.releases.${key}.validationRecordIds`,
          `references missing validation ${validationId}`,
        );
      }
      if (validation.contentHash !== definition.contentHash) {
        throw corrupt(
          `state.releases.${key}.validationRecordIds`,
          "validation content hash does not match the release",
        );
      }
    }
    for (const trialId of release.trialRecordIds) {
      const trial = trials[trialId];
      if (trial === undefined) {
        throw corrupt(
          `state.releases.${key}.trialRecordIds`,
          `references missing trial ${trialId}`,
        );
      }
      if (trial.contentHash !== definition.contentHash) {
        throw corrupt(
          `state.releases.${key}.trialRecordIds`,
          "trial content hash does not match the release",
        );
      }
    }
    for (const dependency of release.dependencyLock) {
      definitionFor(
        definitions,
        dependency,
        `state.releases.${key}.dependencyLock`,
      );
    }

    const aggregate = aggregateFor(
      aggregates,
      release.ref,
      `state.releases.${key}`,
    );
    if (
      release.releaseRevision > aggregate.releaseRevision ||
      release.aggregateRevision > aggregate.revision
    ) {
      throw corrupt(
        `state.releases.${key}`,
        "exceeds the aggregate revision counters",
      );
    }
  }

  for (const [identity, releaseId] of Object.entries(defaultReleases)) {
    const release = releases[releaseId];
    if (release === undefined) {
      throw corrupt(
        `state.defaultReleases.${identity}`,
        "references a missing release",
      );
    }
    if (
      skillIdentityKey(release.ref.namespace, release.ref.skillId) !==
      identity
    ) {
      throw corrupt(
        `state.defaultReleases.${identity}`,
        "release does not belong to this identity",
      );
    }
    if (release.status !== "active") {
      throw corrupt(
        `state.defaultReleases.${identity}`,
        "must reference an active release",
      );
    }
  }

  for (const [key, lineage] of Object.entries(lineages)) {
    const candidate = candidates[lineage.candidateId];
    if (candidate === undefined) {
      throw corrupt(
        `state.lineages.${key}.candidateId`,
        "references a missing candidate",
      );
    }
    if (
      candidate.candidateRevision !== lineage.candidateRevision ||
      skillRefKey(candidate.ref) !== skillRefKey(lineage.ref)
    ) {
      throw corrupt(
        `state.lineages.${key}`,
        "does not match the candidate revision",
      );
    }
    for (const source of lineage.sources) {
      definitionFor(
        definitions,
        source,
        `state.lineages.${key}.sources`,
      );
    }
    const aggregate = aggregateFor(
      aggregates,
      lineage.ref,
      `state.lineages.${key}`,
    );
    if (lineage.aggregateRevision > aggregate.revision) {
      throw corrupt(
        `state.lineages.${key}.aggregateRevision`,
        "exceeds the aggregate revision",
      );
    }
  }

  for (const [key, validation] of Object.entries(validations)) {
    definitionFor(
      definitions,
      validation.ref,
      `state.validations.${key}.ref`,
    );
  }
  for (const [key, trial] of Object.entries(trials)) {
    definitionFor(definitions, trial.ref, `state.trials.${key}.ref`);
  }
  for (const [key, usage] of Object.entries(usages)) {
    const release = releases[usage.releaseId];
    if (release === undefined) {
      throw corrupt(
        `state.usages.${key}.releaseId`,
        "references a missing release",
      );
    }
    if (skillRefKey(release.ref) !== skillRefKey(usage.ref)) {
      throw corrupt(
        `state.usages.${key}.ref`,
        "does not match the referenced release",
      );
    }
  }

  const lifecycleOrder = new Map<string, number>();
  for (const [index, record] of lifecycle.entries()) {
    const path = `state.lifecycle[${index}]`;
    const identityKey = skillIdentityKey(
      record.ref.namespace,
      record.ref.skillId,
    );
    const previousRevision = lifecycleOrder.get(identityKey);
    if (
      previousRevision !== undefined &&
      record.aggregateRevision < previousRevision
    ) {
      throw corrupt(path, "is out of revision order");
    }
    lifecycleOrder.set(identityKey, record.aggregateRevision);

    const aggregate = aggregateFor(aggregates, record.ref, path);
    if (record.aggregateRevision > aggregate.revision) {
      throw corrupt(path, "exceeds the aggregate revision");
    }
    if (record.objectType === "definition") {
      definitionFor(definitions, record.ref, `${path}.ref`);
    } else if (record.objectType === "base_registration") {
      const registration = baseRegistrations[record.objectId];
      if (registration === undefined) {
        throw corrupt(`${path}.objectId`, "references a missing registration");
      }
      if (skillRefKey(registration.ref) !== skillRefKey(record.ref)) {
        throw corrupt(`${path}.ref`, "does not match the registration");
      }
    } else if (record.objectType === "candidate") {
      const candidate = candidates[record.objectId];
      if (candidate === undefined) {
        throw corrupt(`${path}.objectId`, "references a missing candidate");
      }
      if (skillRefKey(candidate.ref) !== skillRefKey(record.ref)) {
        throw corrupt(`${path}.ref`, "does not match the candidate");
      }
    } else {
      const release = releases[record.objectId];
      if (release === undefined) {
        throw corrupt(`${path}.objectId`, "references a missing release");
      }
      if (skillRefKey(release.ref) !== skillRefKey(record.ref)) {
        throw corrupt(`${path}.ref`, "does not match the release");
      }
    }
  }

  interface ReceiptRecord {
    readonly ref: SkillRef;
    readonly mutationId?: string;
  }
  const receiptRecords = new Map<string, ReceiptRecord>();

  for (const [key, definition] of Object.entries(definitions)) {
    receiptRecords.set(key, {
      ref: {
        namespace: definition.namespace,
        skillId: definition.skillId,
        version: definition.version,
        contentHash: definition.contentHash,
      },
    });
  }
  for (const [key, registration] of Object.entries(baseRegistrations)) {
    receiptRecords.set(key, { ref: registration.ref });
  }
  for (const [key, candidate] of Object.entries(candidates)) {
    receiptRecords.set(key, { ref: candidate.ref });
  }
  for (const [key, release] of Object.entries(releases)) {
    receiptRecords.set(key, {
      ref: release.ref,
      mutationId: release.mutationId,
    });
  }
  for (const [key, lineage] of Object.entries(lineages)) {
    receiptRecords.set(key, { ref: lineage.ref });
  }
  for (const [key, validation] of Object.entries(validations)) {
    receiptRecords.set(key, {
      ref: validation.ref,
      mutationId: validation.mutationId,
    });
  }
  for (const [key, trial] of Object.entries(trials)) {
    receiptRecords.set(key, { ref: trial.ref, mutationId: trial.mutationId });
  }
  for (const [key, usage] of Object.entries(usages)) {
    receiptRecords.set(key, { ref: usage.ref, mutationId: usage.mutationId });
  }
  for (const record of lifecycle) {
    receiptRecords.set(record.lifecycleId, {
      ref: record.ref,
      mutationId: record.mutationId,
    });
  }

  for (const [key, receipt] of Object.entries(mutations)) {
    for (const recordId of receipt.result.recordIds) {
      const record = receiptRecords.get(recordId);
      if (record === undefined) {
        throw corrupt(
          `state.mutations.${key}.result.recordIds`,
          `references missing record ${recordId}`,
        );
      }
      if (skillRefKey(record.ref) !== skillRefKey(receipt.result.ref)) {
        throw corrupt(
          `state.mutations.${key}.result.ref`,
          "does not match the referenced record",
        );
      }
      if (
        record.mutationId !== undefined &&
        record.mutationId !== receipt.mutationId
      ) {
        throw corrupt(
          `state.mutations.${key}.result.recordIds`,
          "record mutationId does not match the receipt",
        );
      }
    }
  }

  const state: RegistryState = {
    schemaVersion: STORE_SCHEMA_VERSION,
    registryRevision,
    aggregates,
    definitions,
    baseRegistrations,
    candidates,
    releases,
    defaultReleases,
    lifecycle,
    lineages,
    validations,
    trials,
    usages,
    mutations,
  };

  for (const [key, aggregate] of Object.entries(aggregates)) {
    if (aggregate.revision > registryRevision) {
      throw corrupt(
        `state.aggregates.${key}.revision`,
        "exceeds the global registry revision",
      );
    }
  }

  return deepFreeze(state);
}
