/**
 * Runtime validation for Skill identity and definition input.
 *
 * TypeScript types are not trust boundaries. Every registry input is checked
 * here, unknown fields are rejected, and normalized records are deep-frozen
 * before they can enter the store.
 */

import type { GameVersionRequirement, SkillRef } from "@ludensagent/capabilities/contracts";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import type {
  BaseSkillExecution,
  ContractRef,
  DerivedSkillExecution,
  LineageDeclaration,
  LineageRelation,
  NormalizedSkillDefinitionInput,
} from "@ludensagent/capabilities/registry/types";

export const CONTENT_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * The closed semantic field set of a Skill definition. A field belongs here
 * exactly when changing it changes the Skill's meaning, compatibility,
 * execution description, dependencies, or declared lineage.
 */
export const DEFINITION_SEMANTIC_FIELDS = [
  "kind",
  "namespace",
  "skillId",
  "version",
  "gameVersionRequirement",
  "description",
  "inputContract",
  "outputContract",
  "execution",
  "dependencyRefs",
  "lineage",
] as const;

const LINEAGE_RELATIONS: readonly LineageRelation[] = [
  "derived-from",
  "combined-from",
  "adapted-from",
];

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPlainObject(
  value: unknown,
  path: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw invalidInput(path, "must be a non-null object");
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalidInput(path, "must be a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalidInput(path, "must not contain symbol keys");
  }
  return value;
}

export function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).find((key) => !allowedSet.has(key));
  if (unknown !== undefined) {
    throw invalidInput(`${path}.${unknown}`, "is not a supported field");
  }
}

export function readNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidInput(path, "must be a non-empty string");
  }
  return value;
}

export function readIdentifier(value: unknown, path: string): string {
  const text = readNonEmptyString(value, path);
  if (CONTROL_CHARACTER_PATTERN.test(text)) {
    throw invalidInput(path, "must not contain control characters");
  }
  return text;
}

export function readVersion(value: unknown, path: string): string {
  const text = readIdentifier(value, path);
  if (text === "latest") {
    throw invalidInput(path, 'must not be "latest"; exact identity is required');
  }
  return text;
}

export function readArray(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw invalidInput(path, "must be an array");
  }
  const keys = Object.keys(value);
  if (
    keys.length !== value.length ||
    keys.some((key) => !/^(0|[1-9]\d*)$/.test(key))
  ) {
    throw invalidInput(
      path,
      "must not be sparse or contain non-index properties",
    );
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalidInput(path, "must not contain symbol keys");
  }
  return value;
}

export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      deepFreeze(record[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export function validateSkillRef(value: unknown, path = "ref"): SkillRef {
  const object = readPlainObject(value, path);
  assertKnownKeys(
    object,
    ["namespace", "skillId", "version", "contentHash"],
    path,
  );

  const namespace = readIdentifier(object.namespace, `${path}.namespace`);
  const skillId = readIdentifier(object.skillId, `${path}.skillId`);
  const version = readVersion(object.version, `${path}.version`);
  const contentHash = readNonEmptyString(
    object.contentHash,
    `${path}.contentHash`,
  );

  if (!CONTENT_HASH_PATTERN.test(contentHash)) {
    throw invalidInput(
      `${path}.contentHash`,
      "must match sha256:<64 lowercase hex characters>",
    );
  }

  return deepFreeze({ namespace, skillId, version, contentHash });
}

export function skillRefKey(ref: SkillRef): string {
  return JSON.stringify([
    ref.namespace,
    ref.skillId,
    ref.version,
    ref.contentHash,
  ]);
}

export function skillIdentityKey(namespace: string, skillId: string): string {
  return JSON.stringify([namespace, skillId]);
}

function readContractRef(value: unknown, path: string): ContractRef {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["id", "version"], path);
  return deepFreeze({
    id: readNonEmptyString(object.id, `${path}.id`),
    version: readNonEmptyString(object.version, `${path}.version`),
  });
}

function readGameVersionRequirement(
  value: unknown,
  path: string,
): GameVersionRequirement {
  const object = readPlainObject(value, path);

  if (object.type === "exact") {
    assertKnownKeys(object, ["type", "scheme", "value"], path);
    return deepFreeze({
      type: "exact" as const,
      scheme: readNonEmptyString(object.scheme, `${path}.scheme`),
      value: readNonEmptyString(object.value, `${path}.value`),
    });
  }

  if (object.type === "one_of") {
    assertKnownKeys(object, ["type", "scheme", "values"], path);
    const values = readArray(object.values, `${path}.values`);
    if (values.length === 0) {
      throw invalidInput(`${path}.values`, "must not be empty");
    }
    return deepFreeze({
      type: "one_of" as const,
      scheme: readNonEmptyString(object.scheme, `${path}.scheme`),
      values: values.map((entry, index) =>
        readNonEmptyString(entry, `${path}.values[${index}]`),
      ),
    });
  }

  throw invalidInput(
    `${path}.type`,
    'must be "exact" or "one_of"',
  );
}

function readBaseExecution(
  value: unknown,
  path: string,
): BaseSkillExecution {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["type", "contract"], path);
  if (object.type !== "base") {
    throw invalidInput(
      `${path}.type`,
      'must be "base" when definition kind is "base"',
    );
  }
  return deepFreeze({
    type: "base" as const,
    contract: readContractRef(object.contract, `${path}.contract`),
  });
}

function readDerivedExecution(
  value: unknown,
  path: string,
): DerivedSkillExecution {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["type", "artifact"], path);
  if (object.type !== "derived") {
    throw invalidInput(
      `${path}.type`,
      'must be "derived" when definition kind is "derived"',
    );
  }
  const artifact = readPlainObject(object.artifact, `${path}.artifact`);
  assertKnownKeys(artifact, ["id", "version", "content"], `${path}.artifact`);
  return deepFreeze({
    type: "derived" as const,
    artifact: {
      id: readNonEmptyString(artifact.id, `${path}.artifact.id`),
      version: readNonEmptyString(
        artifact.version,
        `${path}.artifact.version`,
      ),
      content: readNonEmptyString(
        artifact.content,
        `${path}.artifact.content`,
      ),
    },
  });
}

function readLineage(value: unknown, path: string): LineageDeclaration {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["relation", "sources"], path);

  const relation = object.relation;
  if (
    typeof relation !== "string" ||
    !LINEAGE_RELATIONS.includes(relation as LineageRelation)
  ) {
    throw invalidInput(
      `${path}.relation`,
      `must be one of: ${LINEAGE_RELATIONS.join(", ")}`,
    );
  }

  const sources = readArray(object.sources, `${path}.sources`);
  if (sources.length === 0) {
    throw invalidInput(`${path}.sources`, "must not be empty");
  }

  const validated = sources.map((source, index) =>
    validateSkillRef(source, `${path}.sources[${index}]`),
  );
  const keys = validated.map(skillRefKey);
  if (new Set(keys).size !== keys.length) {
    throw invalidInput(`${path}.sources`, "must not contain duplicates");
  }

  return deepFreeze({
    relation: relation as LineageRelation,
    sources: validated,
  });
}

/**
 * Validate and normalize one Skill definition input. The returned value is a
 * deep-frozen semantic record without `contentHash`; hashing is a separate
 * pure step so callers can detect a declared/actual hash mismatch.
 */
export function normalizeDefinitionInput(
  value: unknown,
  path = "definition",
): NormalizedSkillDefinitionInput {
  const object = readPlainObject(value, path);
  assertKnownKeys(object, DEFINITION_SEMANTIC_FIELDS, path);

  for (const required of DEFINITION_SEMANTIC_FIELDS) {
    if (required === "lineage") {
      continue;
    }
    if (!Object.hasOwn(object, required)) {
      throw invalidInput(`${path}.${required}`, "is required");
    }
  }

  const kind = object.kind;
  if (kind !== "base" && kind !== "derived") {
    throw invalidInput(`${path}.kind`, 'must be "base" or "derived"');
  }

  const namespace = readIdentifier(object.namespace, `${path}.namespace`);
  const skillId = readIdentifier(object.skillId, `${path}.skillId`);
  const version = readVersion(object.version, `${path}.version`);

  const dependencies = readArray(
    object.dependencyRefs,
    `${path}.dependencyRefs`,
  ).map((ref, index) =>
    validateSkillRef(ref, `${path}.dependencyRefs[${index}]`),
  );
  const dependencyKeys = dependencies.map(skillRefKey);
  if (new Set(dependencyKeys).size !== dependencyKeys.length) {
    throw invalidInput(
      `${path}.dependencyRefs`,
      "must not contain duplicates",
    );
  }

  const lineageValue =
    object.lineage === undefined || object.lineage === null
      ? null
      : readLineage(object.lineage, `${path}.lineage`);

  const fields = {
    namespace,
    skillId,
    version,
    gameVersionRequirement: readGameVersionRequirement(
      object.gameVersionRequirement,
      `${path}.gameVersionRequirement`,
    ),
    description: readNonEmptyString(object.description, `${path}.description`),
    inputContract: readContractRef(
      object.inputContract,
      `${path}.inputContract`,
    ),
    outputContract: readContractRef(
      object.outputContract,
      `${path}.outputContract`,
    ),
    dependencyRefs: dependencies,
  };

  if (kind === "derived") {
    if (lineageValue === null) {
      throw invalidInput(
        `${path}.lineage`,
        'is required when kind is "derived"',
      );
    }
    return deepFreeze({
      ...fields,
      kind: "derived" as const,
      execution: readDerivedExecution(object.execution, `${path}.execution`),
      lineage: lineageValue,
    });
  }

  if (lineageValue !== null) {
    throw invalidInput(
      `${path}.lineage`,
      'must be absent or null when kind is "base"',
    );
  }

  return deepFreeze({
    ...fields,
    kind: "base" as const,
    execution: readBaseExecution(object.execution, `${path}.execution`),
    lineage: null,
  });
}
