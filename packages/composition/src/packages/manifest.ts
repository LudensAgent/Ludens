/**
 * Structural parsing for `ludens.game.json` (manifestSchemaVersion 1).
 *
 * The normative semantics live in
 * `docs/architecture/l3-game-integration-package-spec.md` and the field
 * shape in `docs/architecture/schemas/ludens-game-manifest.schema.json`.
 * This module validates that shape without a JSON-Schema runtime dependency
 * and rejects unknown fields, unsafe paths and unsupported v1 features.
 */

import type { GameVersionRequirement } from "@ludensagent/capabilities/contracts";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { deepFreeze } from "@ludensagent/capabilities/registry/identity";
import type {
  KnowledgeApplicability,
  KnowledgeSourceAuthority,
} from "@ludensagent/cognitive-resources/knowledge";
import type {
  BaseSkillAssetDeclaration,
  ContractAssetDeclaration,
  DerivedSkillAssetDeclaration,
  GamePackageManifest,
  IntegrityFile,
  KnowledgeAssetDeclaration,
  KnowledgeDomainDeclaration,
  PackageDependency,
  PackageErrorCode,
} from "@ludensagent/composition/packages/types";

export class PackageValidationError extends Error {
  readonly code: PackageErrorCode;
  readonly path: string;

  constructor(code: PackageErrorCode, path: string, reason: string) {
    super(`${path}: ${reason}`);
    this.name = "PackageValidationError";
    this.code = code;
    this.path = path;
  }
}

const SEMVER =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-((0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(\+([0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*))?$/;
const PACKAGE_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SKILL_NAMESPACE = /^[a-z0-9][a-z0-9._-]*$/;
const IDENTIFIER = /^[^\u0000-\u001f\u007f]+$/;
const RELATIVE_PATH = /^[A-Za-z0-9._/-]+$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_GAME_SPECIFIC_BYTES = 64 * 1024;

export const MANIFEST_SCHEMA_VERSION = 1;

function invalid(path: string, reason: string): never {
  throw new PackageValidationError("manifest_invalid", path, reason);
}

function unsupported(path: string, reason: string): never {
  throw new PackageValidationError("unsupported", path, reason);
}

function unsafePath(path: string, reason: string): never {
  throw new PackageValidationError("path_unsafe", path, reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordAt(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    invalid(path, "must be an object");
  }
  return value;
}

function arrayAt(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    invalid(path, "must be an array");
  }
  return value;
}

function knownKeys(
  value: Readonly<Record<string, unknown>>,
  allowed: readonly string[],
  path: string
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      invalid(`${path}.${key}`, "is not a recognized field");
    }
  }
}

function requiredString(
  value: unknown,
  path: string,
  pattern?: RegExp
): string {
  if (typeof value !== "string" || value.length === 0) {
    invalid(path, "must be a non-empty string");
  }
  if (pattern !== undefined && !pattern.test(value)) {
    invalid(path, "has an invalid format");
  }
  return value;
}

function exactVersion(value: unknown, path: string): string {
  const version = requiredString(value, path, IDENTIFIER);
  if (version === "latest") {
    invalid(path, 'must not be "latest"');
  }
  return version;
}

function semver(value: unknown, path: string): string {
  return requiredString(value, path, SEMVER);
}

/**
 * Package-relative POSIX path. Rejects absolute paths, backslashes, empty
 * segments, `.`/`..` traversal and a trailing separator.
 */
export function assertPackagePath(value: unknown, path: string): string {
  const candidate = requiredString(value, path);
  if (
    !RELATIVE_PATH.test(candidate) ||
    candidate.startsWith("/") ||
    candidate.endsWith("/")
  ) {
    unsafePath(path, "must be a package-relative POSIX path");
  }
  const segments = candidate.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    unsafePath(path, "must not contain empty, current or parent segments");
  }
  return candidate;
}

function readGameVersionRequirement(
  value: unknown,
  path: string
): GameVersionRequirement {
  const object = recordAt(value, path);
  const type = object.type;
  if (type === "exact") {
    knownKeys(object, ["type", "scheme", "value"], path);
    return {
      type: "exact",
      scheme: requiredString(object.scheme, `${path}.scheme`),
      value: requiredString(object.value, `${path}.value`),
    };
  }
  if (type === "one_of") {
    knownKeys(object, ["type", "scheme", "values"], path);
    const values = arrayAt(object.values, `${path}.values`).map((entry, index) =>
      requiredString(entry, `${path}.values[${index}]`)
    );
    if (values.length === 0) {
      invalid(`${path}.values`, "must not be empty");
    }
    if (new Set(values).size !== values.length) {
      invalid(`${path}.values`, "must not contain duplicates");
    }
    return {
      type: "one_of",
      scheme: requiredString(object.scheme, `${path}.scheme`),
      values,
    };
  }
  return invalid(`${path}.type`, 'must be "exact" or "one_of"');
}

function readApplicability(
  value: unknown,
  path: string
): KnowledgeApplicability {
  const object = recordAt(value, path);
  knownKeys(
    object,
    ["gameVersion", "edition", "modVersion", "loader", "environmentRevision"],
    path
  );
  return {
    ...(object.gameVersion === undefined
      ? {}
      : { gameVersion: requiredString(object.gameVersion, `${path}.gameVersion`) }),
    ...(object.edition === undefined
      ? {}
      : { edition: requiredString(object.edition, `${path}.edition`) }),
    ...(object.modVersion === undefined
      ? {}
      : { modVersion: requiredString(object.modVersion, `${path}.modVersion`) }),
    ...(object.loader === undefined
      ? {}
      : { loader: requiredString(object.loader, `${path}.loader`) }),
    ...(object.environmentRevision === undefined
      ? {}
      : {
          environmentRevision: requiredString(
            object.environmentRevision,
            `${path}.environmentRevision`
          ),
        }),
  };
}

function readAuthority(value: unknown, path: string): KnowledgeSourceAuthority {
  if (value !== "official" && value !== "community" && value !== "unknown") {
    return invalid(path, 'must be "official", "community" or "unknown"');
  }
  return value;
}

function readKnowledgeDomain(
  value: unknown,
  path: string
): KnowledgeDomainDeclaration {
  const object = recordAt(value, path);
  knownKeys(object, ["domainId", "title", "description", "authority"], path);
  return {
    domainId: requiredString(object.domainId, `${path}.domainId`, IDENTIFIER),
    ...(object.title === undefined
      ? {}
      : { title: requiredString(object.title, `${path}.title`) }),
    ...(object.description === undefined
      ? {}
      : { description: requiredString(object.description, `${path}.description`) }),
    authority: readAuthority(object.authority, `${path}.authority`),
  };
}

function readKnowledgeAsset(
  value: unknown,
  path: string
): KnowledgeAssetDeclaration {
  const object = recordAt(value, path);
  knownKeys(
    object,
    [
      "assetId",
      "domainId",
      "path",
      "mediaType",
      "title",
      "canonicalId",
      "sourceRevision",
      "authority",
      "verification",
      "applicability",
    ],
    path
  );
  const mediaType = object.mediaType;
  if (mediaType !== "text/markdown" && mediaType !== "text/plain") {
    return invalid(`${path}.mediaType`, 'must be "text/markdown" or "text/plain"');
  }
  const verification = object.verification;
  if (
    verification !== undefined &&
    verification !== "verified" &&
    verification !== "unverified" &&
    verification !== "disputed"
  ) {
    return invalid(
      `${path}.verification`,
      'must be "verified", "unverified" or "disputed"'
    );
  }
  return {
    assetId: requiredString(object.assetId, `${path}.assetId`, IDENTIFIER),
    domainId: requiredString(object.domainId, `${path}.domainId`, IDENTIFIER),
    path: assertPackagePath(object.path, `${path}.path`),
    mediaType,
    ...(object.title === undefined
      ? {}
      : { title: requiredString(object.title, `${path}.title`) }),
    ...(object.canonicalId === undefined
      ? {}
      : { canonicalId: requiredString(object.canonicalId, `${path}.canonicalId`) }),
    ...(object.sourceRevision === undefined
      ? {}
      : {
          sourceRevision: requiredString(
            object.sourceRevision,
            `${path}.sourceRevision`
          ),
        }),
    authority: readAuthority(object.authority, `${path}.authority`),
    ...(verification === undefined ? {} : { verification }),
    ...(object.applicability === undefined
      ? {}
      : {
          applicability: readApplicability(
            object.applicability,
            `${path}.applicability`
          ),
        }),
  };
}

function readContractAsset(
  value: unknown,
  path: string
): ContractAssetDeclaration {
  const object = recordAt(value, path);
  knownKeys(object, ["id", "version", "path"], path);
  return {
    id: requiredString(object.id, `${path}.id`, IDENTIFIER),
    version: exactVersion(object.version, `${path}.version`),
    path: assertPackagePath(object.path, `${path}.path`),
  };
}

function readBaseSkillAsset(
  value: unknown,
  path: string
): BaseSkillAssetDeclaration {
  const object = recordAt(value, path);
  knownKeys(
    object,
    [
      "path",
      "skillId",
      "version",
      "bindingKey",
      "implementationId",
      "implementationVersion",
    ],
    path
  );
  return {
    path: assertPackagePath(object.path, `${path}.path`),
    skillId: requiredString(object.skillId, `${path}.skillId`, IDENTIFIER),
    version: exactVersion(object.version, `${path}.version`),
    bindingKey: requiredString(object.bindingKey, `${path}.bindingKey`, IDENTIFIER),
    implementationId: requiredString(
      object.implementationId,
      `${path}.implementationId`,
      IDENTIFIER
    ),
    implementationVersion: exactVersion(
      object.implementationVersion,
      `${path}.implementationVersion`
    ),
  };
}

function readDerivedSkillAsset(
  value: unknown,
  path: string
): DerivedSkillAssetDeclaration {
  const object = recordAt(value, path);
  knownKeys(object, ["path", "skillId", "version"], path);
  return {
    path: assertPackagePath(object.path, `${path}.path`),
    skillId: requiredString(object.skillId, `${path}.skillId`, IDENTIFIER),
    version: exactVersion(object.version, `${path}.version`),
  };
}

function readIntegrityFile(value: unknown, path: string): IntegrityFile {
  const object = recordAt(value, path);
  knownKeys(object, ["path", "sha256", "bytes"], path);
  const bytes = object.bytes;
  if (
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  ) {
    return invalid(`${path}.bytes`, "must be a non-negative safe integer");
  }
  return {
    path: assertPackagePath(object.path, `${path}.path`),
    sha256: requiredString(object.sha256, `${path}.sha256`, DIGEST),
    bytes,
  };
}

function readDependency(value: unknown, path: string): PackageDependency {
  const object = recordAt(value, path);
  knownKeys(object, ["packageId", "version"], path);
  const version = recordAt(object.version, `${path}.version`);
  if (version.type === "exact") {
    knownKeys(version, ["type", "value"], `${path}.version`);
    return {
      packageId: requiredString(object.packageId, `${path}.packageId`, PACKAGE_ID),
      version: {
        type: "exact",
        value: semver(version.value, `${path}.version.value`),
      },
    };
  }
  if (version.type === "one_of") {
    knownKeys(version, ["type", "values"], `${path}.version`);
    const values = arrayAt(version.values, `${path}.version.values`).map(
      (entry, index) => semver(entry, `${path}.version.values[${index}]`)
    );
    if (values.length === 0 || new Set(values).size !== values.length) {
      invalid(`${path}.version.values`, "must be non-empty and unique");
    }
    return {
      packageId: requiredString(object.packageId, `${path}.packageId`, PACKAGE_ID),
      version: { type: "one_of", values },
    };
  }
  return invalid(`${path}.version.type`, 'must be "exact" or "one_of"');
}

function uniqueBy<T>(
  values: readonly T[],
  key: (value: T) => string,
  path: string
): void {
  const seen = new Set<string>();
  for (const value of values) {
    const identity = key(value);
    if (seen.has(identity)) {
      invalid(path, `contains duplicate "${identity}"`);
    }
    seen.add(identity);
  }
}

/**
 * Parses and validates one manifest value. Throws PackageValidationError on
 * any structural, identity-format or v1-unsupported condition.
 */
export function parseGameManifest(value: unknown): GamePackageManifest {
  const object = recordAt(value, "manifest");
  knownKeys(
    object,
    [
      "format",
      "manifestSchemaVersion",
      "packageId",
      "packageVersion",
      "game",
      "skillNamespace",
      "adapter",
      "dependencies",
      "assets",
      "integrity",
      "provenance",
      "gameSpecific",
    ],
    "manifest"
  );
  for (const required of [
    "format",
    "manifestSchemaVersion",
    "packageId",
    "packageVersion",
    "game",
    "skillNamespace",
    "adapter",
    "assets",
    "integrity",
    "provenance",
  ]) {
    if (!Object.hasOwn(object, required)) {
      invalid(`manifest.${required}`, "is required");
    }
  }
  if (object.format !== "ludens.game") {
    invalid("manifest.format", 'must be "ludens.game"');
  }
  if (object.manifestSchemaVersion !== MANIFEST_SCHEMA_VERSION) {
    unsupported(
      "manifest.manifestSchemaVersion",
      `only version ${MANIFEST_SCHEMA_VERSION} is supported`
    );
  }

  const packageId = requiredString(object.packageId, "manifest.packageId", PACKAGE_ID);
  const packageVersion = semver(object.packageVersion, "manifest.packageVersion");

  const game = recordAt(object.game, "manifest.game");
  knownKeys(game, ["gameId", "supportedVersions"], "manifest.game");
  const supportedVersions = readGameVersionRequirement(
    game.supportedVersions,
    "manifest.game.supportedVersions"
  );

  const skillNamespace = requiredString(
    object.skillNamespace,
    "manifest.skillNamespace",
    SKILL_NAMESPACE
  );

  const adapter = recordAt(object.adapter, "manifest.adapter");
  knownKeys(adapter, ["adapterId", "runtimeVersion", "runtime"], "manifest.adapter");
  const runtime = recordAt(adapter.runtime, "manifest.adapter.runtime");
  knownKeys(runtime, ["language", "moduleId"], "manifest.adapter.runtime");
  if (runtime.language !== "typescript") {
    unsupported("manifest.adapter.runtime.language", 'only "typescript" is supported');
  }
  const moduleId = requiredString(
    runtime.moduleId,
    "manifest.adapter.runtime.moduleId",
    /^[A-Za-z0-9@/._-]+$/
  );

  const dependencies = arrayAt(
    Object.hasOwn(object, "dependencies") ? object.dependencies : [],
    "manifest.dependencies"
  ).map((entry, index) => readDependency(entry, `manifest.dependencies[${index}]`));
  if (dependencies.length > 0) {
    unsupported("manifest.dependencies", "package dependencies are not supported in v1");
  }

  const assets = recordAt(object.assets, "manifest.assets");
  knownKeys(
    assets,
    [
      "knowledgeDomains",
      "knowledge",
      "contracts",
      "skills",
      "observationContracts",
      "eventContracts",
    ],
    "manifest.assets"
  );
  const knowledgeDomains = arrayAt(
    assets.knowledgeDomains,
    "manifest.assets.knowledgeDomains"
  ).map((entry, index) =>
    readKnowledgeDomain(entry, `manifest.assets.knowledgeDomains[${index}]`)
  );
  uniqueBy(knowledgeDomains, (domain) => domain.domainId, "manifest.assets.knowledgeDomains");

  const knowledge = arrayAt(
    assets.knowledge,
    "manifest.assets.knowledge"
  ).map((entry, index) =>
    readKnowledgeAsset(entry, `manifest.assets.knowledge[${index}]`)
  );
  uniqueBy(knowledge, (asset) => asset.assetId, "manifest.assets.knowledge");
  uniqueBy(knowledge, (asset) => asset.path, "manifest.assets.knowledge");

  const contracts = arrayAt(
    assets.contracts,
    "manifest.assets.contracts"
  ).map((entry, index) =>
    readContractAsset(entry, `manifest.assets.contracts[${index}]`)
  );
  uniqueBy(
    contracts,
    (contract) => `${contract.id}@${contract.version}`,
    "manifest.assets.contracts"
  );

  const skills = recordAt(assets.skills, "manifest.assets.skills");
  knownKeys(skills, ["base", "derived"], "manifest.assets.skills");
  const base = arrayAt(skills.base, "manifest.assets.skills.base").map(
    (entry, index) => readBaseSkillAsset(entry, `manifest.assets.skills.base[${index}]`)
  );
  uniqueBy(base, (skill) => `${skill.skillId}@${skill.version}`, "manifest.assets.skills.base");
  uniqueBy(base, (skill) => skill.path, "manifest.assets.skills.base");
  uniqueBy(base, (skill) => skill.bindingKey, "manifest.assets.skills.base");
  const derived = arrayAt(skills.derived, "manifest.assets.skills.derived").map(
    (entry, index) =>
      readDerivedSkillAsset(entry, `manifest.assets.skills.derived[${index}]`)
  );
  if (derived.length > 0) {
    unsupported(
      "manifest.assets.skills.derived",
      "derived Skill import is deferred; packages must not claim published derived assets"
    );
  }

  const observationContracts = arrayAt(
    assets.observationContracts,
    "manifest.assets.observationContracts"
  ).map((entry, index) =>
    readContractAsset(entry, `manifest.assets.observationContracts[${index}]`)
  );
  const eventContracts = arrayAt(
    assets.eventContracts,
    "manifest.assets.eventContracts"
  ).map((entry, index) =>
    readContractAsset(entry, `manifest.assets.eventContracts[${index}]`)
  );
  uniqueBy(
    [...observationContracts, ...eventContracts],
    (contract) => `${contract.id}@${contract.version}`,
    "manifest.assets.observationContracts/eventContracts"
  );
  uniqueBy(
    [...contracts, ...observationContracts, ...eventContracts],
    (contract) => `${contract.id}@${contract.version}`,
    "manifest.assets contract ids"
  );
  uniqueBy(
    [...contracts, ...observationContracts, ...eventContracts],
    (contract) => contract.path,
    "manifest.assets contract paths"
  );

  const integrity = recordAt(object.integrity, "manifest.integrity");
  knownKeys(integrity, ["algorithm", "files"], "manifest.integrity");
  if (integrity.algorithm !== "sha256") {
    unsupported("manifest.integrity.algorithm", 'only "sha256" is supported');
  }
  const files = arrayAt(integrity.files, "manifest.integrity.files").map(
    (entry, index) => readIntegrityFile(entry, `manifest.integrity.files[${index}]`)
  );
  uniqueBy(files, (file) => file.path, "manifest.integrity.files");

  const provenance = recordAt(object.provenance, "manifest.provenance");
  knownKeys(provenance, ["publisher", "source", "builtAt"], "manifest.provenance");
  const builtAt = requiredString(provenance.builtAt, "manifest.provenance.builtAt");
  if (!DATE_TIME.test(builtAt)) {
    invalid("manifest.provenance.builtAt", "must be an ISO-8601 date-time");
  }

  const gameSpecific = recordAt(
    Object.hasOwn(object, "gameSpecific") ? object.gameSpecific : {},
    "manifest.gameSpecific"
  );
  if (Buffer.byteLength(canonicalizeJson(gameSpecific, "manifest.gameSpecific"), "utf8") >
    MAX_GAME_SPECIFIC_BYTES) {
    invalid("manifest.gameSpecific", "exceeds the 64 KiB canonical limit");
  }

  return deepFreeze({
    format: "ludens.game" as const,
    manifestSchemaVersion: MANIFEST_SCHEMA_VERSION,
    packageId,
    packageVersion,
    game: {
      gameId: requiredString(game.gameId, "manifest.game.gameId", IDENTIFIER),
      supportedVersions,
    },
    skillNamespace,
    adapter: {
      adapterId: requiredString(adapter.adapterId, "manifest.adapter.adapterId", IDENTIFIER),
      runtimeVersion: semver(adapter.runtimeVersion, "manifest.adapter.runtimeVersion"),
      runtime: { language: "typescript" as const, moduleId },
    },
    dependencies,
    assets: {
      knowledgeDomains,
      knowledge,
      contracts,
      skills: { base, derived },
      observationContracts,
      eventContracts,
    },
    integrity: { algorithm: "sha256" as const, files },
    provenance: {
      publisher: requiredString(provenance.publisher, "manifest.provenance.publisher"),
      source: requiredString(provenance.source, "manifest.provenance.source"),
      builtAt,
    },
    gameSpecific,
  });
}

/**
 * Whether a Skill's support set stays inside the package support set
 * (L3-B §3.2): schemes must match, an exact Skill version must be supported
 * by the package, and every `one_of` Skill value must be supported.
 */
export function requirementIsCompatible(
  packageRequirement: GameVersionRequirement,
  skillRequirement: GameVersionRequirement
): boolean {
  if (packageRequirement.scheme !== skillRequirement.scheme) {
    return false;
  }
  const supported =
    packageRequirement.type === "exact"
      ? new Set([packageRequirement.value])
      : new Set(packageRequirement.values);
  const required =
    skillRequirement.type === "exact"
      ? [skillRequirement.value]
      : skillRequirement.values;
  return required.length > 0 && required.every((value) => supported.has(value));
}
