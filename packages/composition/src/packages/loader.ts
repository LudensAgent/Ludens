/**
 * Game package loader.
 *
 * `plan()` performs the nine prechecks of L3-E §2.1 and returns a validated
 * install plan. It never writes a store, never grants anything and never
 * imports code from a manifest path. Game-specific knowledge stays inside the
 * package assets; this module knows only the frozen package format.
 */

import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { BaseSkillDefinitionInput } from "@ludensagent/capabilities/registry";
import { normalizeDefinitionInput } from "@ludensagent/capabilities/registry/identity";
import {
  readContractDefinition,
  type ContractDefinition,
} from "@ludensagent/capabilities/validation/contracts";
import type { KnowledgeDomainDescriptor } from "@ludensagent/cognitive-resources/knowledge";
import {
  validateBlueprintDesignSpecShape,
  validateEvaluationSpecShape,
  type GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import {
  PackageValidationError,
  parseGameManifest,
  requirementIsCompatible,
} from "@ludensagent/composition/packages/manifest";
import {
  computeManifestDigest,
  computeModuleDigest,
  sha256Digest,
} from "@ludensagent/composition/packages/digest";
import type {
  BaseSkillPlan,
  ContractAssetPlan,
  GamePackageManifest,
  InstallPlan,
  KnowledgeAssetPlan,
  PackageErrorCode,
  PackageRecord,
  PlanOutcome,
  SchemaAssetPlan,
} from "@ludensagent/composition/packages/types";

/**
 * Recorded identity used to decide whether an operator approval still
 * applies. It is deliberately narrower than a full `PackageRecord`.
 */
export type InstalledPackageIdentity = Pick<
  PackageRecord,
  | "packageId"
  | "packageVersion"
  | "adapterId"
  | "runtimeVersion"
  | "moduleDigest"
  | "allowlist"
>;

/**
 * Identity facts checked against the trusted catalog (L3-E §8.1). They are
 * derived from the parsed manifest and the computed digests, never from the
 * module's own claims alone.
 */
export interface TrustedModuleFacts {
  readonly moduleId: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly runtimeVersion: string;
  readonly packageId: string;
  readonly packageVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
}

export interface PackageLoaderOptions {
  /**
   * Trusted-catalog membership check supplied by the composition layer
   * (L3-E §2.1 check 8). The default trusts the caller, which is correct for
   * the loader's own seam: composition only passes statically linked modules.
   */
  readonly isTrustedModule?: (facts: TrustedModuleFacts) => boolean;
}

export interface PackageLoader {
  /**
   * Validates one statically linked module and its package assets.
   * `installed` is only used to report an existing operator allowlist; a
   * mismatch never changes validation.
   */
  plan(
    module: GameAdapterModule,
    options?: {
      readonly installed?: InstalledPackageIdentity | null;
    }
  ): Promise<PlanOutcome>;
}

const MANIFEST_FILE = "ludens.game.json";
const JSON_SCHEMA_2020_12 = "https://json-schema.org/draft/2020-12/schema";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assetInvalid(path: string, reason: string): never {
  throw new PackageValidationError("asset_invalid", path, reason);
}

function missingOrUnreadable(
  path: string,
  error: unknown
): PackageValidationError {
  const code =
    (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "integrity_mismatch"
      : "io_error";
  return new PackageValidationError(
    code,
    path,
    `cannot be read: ${error instanceof Error ? error.message : String(error)}`
  );
}

function assertModuleShape(module: GameAdapterModule): void {
  if (!isRecord(module) || !isRecord(module.descriptor)) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.descriptor",
      "must be an object"
    );
  }
  for (const field of [
    "moduleId",
    "runtimeVersion",
    "adapterId",
    "gameId",
  ] as const) {
    const value = module.descriptor[field];
    if (typeof value !== "string" || value.length === 0) {
      throw new PackageValidationError(
        "identity_mismatch",
        `module.descriptor.${field}`,
        "must be a non-empty string"
      );
    }
  }
  if (!(module.packageRoot instanceof URL)) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "must be a URL"
    );
  }
  if (!module.packageRoot.pathname.endsWith("/")) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.packageRoot",
      "must point at a directory URL ending with /"
    );
  }
  if (
    !isRecord(module.capabilities) ||
    !Array.isArray(module.capabilities.supported) ||
    !Array.isArray(module.capabilities.unsupported) ||
    !module.capabilities.supported.every((item) => typeof item === "string") ||
    !module.capabilities.unsupported.every((item) => typeof item === "string")
  ) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.capabilities",
      "requires supported and unsupported string arrays"
    );
  }
  if (!isRecord(module.connectionSchema)) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.connectionSchema",
      "must be an object"
    );
  }
  if (typeof module.createHost !== "function") {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.createHost",
      "must be a function"
    );
  }
  if (module.learningSignals !== undefined && !Array.isArray(module.learningSignals)) {
    throw new PackageValidationError(
      "asset_invalid",
      "module.learningSignals",
      "must be an array"
    );
  }
  const blueprintIssue = validateBlueprintDesignSpecShape(module.blueprintDesign);
  if (blueprintIssue !== undefined) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.blueprintDesign",
      blueprintIssue
    );
  }
  const evaluationIssue = validateEvaluationSpecShape(module.evaluation);
  if (evaluationIssue !== undefined) {
    throw new PackageValidationError(
      "identity_mismatch",
      "module.evaluation",
      evaluationIssue
    );
  }
}

function decodeText(bytes: Uint8Array, path: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return assetInvalid(path, "must be valid UTF-8");
  }
}

function parseJson(bytes: Uint8Array, path: string, code: PackageErrorCode): unknown {
  try {
    return JSON.parse(decodeText(bytes, path));
  } catch (error) {
    if (error instanceof PackageValidationError) {
      throw error;
    }
    throw new PackageValidationError(code, path, "must be valid JSON");
  }
}

/** Reads one package-relative file, rejecting missing and escaping paths. */
async function readPackageFile(
  packageRoot: URL,
  relativePath: string
): Promise<Uint8Array> {
  const rootPath = fileURLToPath(packageRoot);
  const target = resolve(rootPath, relativePath);
  const direct = relative(rootPath, target);
  if (direct.startsWith("..") || isAbsolute(direct)) {
    throw new PackageValidationError(
      "path_unsafe",
      relativePath,
      "resolves outside the package root"
    );
  }
  try {
    const realRoot = await realpath(rootPath);
    const realTarget = await realpath(target);
    const real = relative(realRoot, realTarget);
    if (real.startsWith("..") || isAbsolute(real)) {
      throw new PackageValidationError(
        "path_unsafe",
        relativePath,
        "escapes the package root through a link"
      );
    }
    return await readFile(realTarget);
  } catch (error) {
    if (error instanceof PackageValidationError) {
      throw error;
    }
    throw missingOrUnreadable(relativePath, error);
  }
}

async function readManifest(
  module: GameAdapterModule
): Promise<{
  readonly bytes: Uint8Array;
  readonly manifest: GamePackageManifest;
  readonly digest: string;
}> {
  const bytes = await readPackageFile(module.packageRoot, MANIFEST_FILE);
  const manifest = parseGameManifest(
    parseJson(bytes, MANIFEST_FILE, "manifest_invalid")
  );
  return {
    bytes,
    manifest,
    digest: computeManifestDigest(bytes),
  };
}

function assertModuleIdentity(
  module: GameAdapterModule,
  manifest: GamePackageManifest
): void {
  const pairs: readonly (readonly [string, string, string])[] = [
    ["moduleId", module.descriptor.moduleId, manifest.adapter.runtime.moduleId],
    ["adapterId", module.descriptor.adapterId, manifest.adapter.adapterId],
    ["gameId", module.descriptor.gameId, manifest.game.gameId],
    [
      "runtimeVersion",
      module.descriptor.runtimeVersion,
      manifest.adapter.runtimeVersion,
    ],
  ];
  for (const [field, declared, actual] of pairs) {
    if (declared !== actual) {
      throw new PackageValidationError(
        "identity_mismatch",
        `manifest.adapter.${field}`,
        `expected "${actual}" but the module declares "${declared}"`
      );
    }
  }
}

function domainDescriptors(
  manifest: GamePackageManifest
): ReadonlyMap<string, KnowledgeDomainDescriptor> {
  return new Map(
    manifest.assets.knowledgeDomains.map((declaration) => [
      declaration.domainId,
      {
        domainId: declaration.domainId,
        ...(declaration.title === undefined ? {} : { title: declaration.title }),
        ...(declaration.description === undefined
          ? {}
          : { description: declaration.description }),
        authority: declaration.authority,
      } satisfies KnowledgeDomainDescriptor,
    ])
  );
}

async function knowledgePlan(
  module: GameAdapterModule,
  manifest: GamePackageManifest
): Promise<readonly KnowledgeAssetPlan[]> {
  const domains = domainDescriptors(manifest);
  return awaitPromiseMap(manifest.assets.knowledge, async (asset, index) => {
    const path = `manifest.assets.knowledge[${index}]`;
    const domain = domains.get(asset.domainId);
    if (domain === undefined) {
      return assetInvalid(
        `${path}.domainId`,
        `references undeclared domain "${asset.domainId}"`
      );
    }
    const canonicalId =
      asset.canonicalId ?? `package:${manifest.packageId}/${asset.assetId}`;
    if (!canonicalId.startsWith(`package:${manifest.packageId}/`)) {
      return assetInvalid(
        `${path}.canonicalId`,
        `must start with "package:${manifest.packageId}/"`
      );
    }
    if (asset.sourceRevision === manifest.packageVersion) {
      return assetInvalid(
        `${path}.sourceRevision`,
        "must not be the packageVersion"
      );
    }
    const content = decodeText(
      await readPackageFile(module.packageRoot, asset.path),
      asset.path
    );
    return {
      asset,
      domain,
      canonicalId,
      content,
    } satisfies KnowledgeAssetPlan;
  });
}

function contractKey(id: string, version: string): string {
  return `${id}@${version}`;
}

async function contractPlan(
  module: GameAdapterModule,
  manifest: GamePackageManifest
): Promise<readonly ContractAssetPlan[]> {
  const contracts = await awaitPromiseMap(
    manifest.assets.contracts,
    async (asset, index) => {
      const path = `manifest.assets.contracts[${index}]`;
      const parsed = parseJson(
        await readPackageFile(module.packageRoot, asset.path),
        asset.path,
        "asset_invalid"
      );
      let definition: ContractDefinition;
      try {
        definition = readContractDefinition(parsed, {
          id: asset.id,
          version: asset.version,
        });
      } catch (error) {
        return assetInvalid(
          path,
          error instanceof Error ? error.message : "invalid contract definition"
        );
      }
      return { ...asset, definition } satisfies ContractAssetPlan;
    }
  );
  return contracts;
}

async function schemaPlan(
  module: GameAdapterModule,
  manifest: GamePackageManifest
): Promise<{
  readonly observation: readonly SchemaAssetPlan[];
  readonly events: readonly SchemaAssetPlan[];
  readonly eventTypes: ReadonlySet<string>;
  readonly eventFields: ReadonlyMap<string, ReadonlyMap<string, string>>;
}> {
  const read = async (
    assets: GamePackageManifest["assets"]["observationContracts"],
    label: string
  ): Promise<readonly SchemaAssetPlan[]> =>
    awaitPromiseMap(assets, async (asset, index) => {
      const path = `manifest.assets.${label}[${index}]`;
      const parsed = parseJson(
        await readPackageFile(module.packageRoot, asset.path),
        asset.path,
        "asset_invalid"
      );
      if (!isRecord(parsed)) {
        return assetInvalid(path, "schema must be a JSON object");
      }
      if (
        parsed.$schema !== undefined &&
        parsed.$schema !== JSON_SCHEMA_2020_12
      ) {
        return assetInvalid(
          `${path}.$schema`,
          `must be "${JSON_SCHEMA_2020_12}"`
        );
      }
      return { ...asset, schema: parsed } satisfies SchemaAssetPlan;
    });

  const observation = await read(
    manifest.assets.observationContracts,
    "observationContracts"
  );
  const events = await read(manifest.assets.eventContracts, "eventContracts");
  const eventTypes = new Set<string>();
  const eventFields = new Map<string, Map<string, string>>();
  for (const asset of events) {
    const types = eventTypesIn(asset.schema);
    if (types.length === 0) {
      continue;
    }
    const properties = isRecord(asset.schema.properties)
      ? Object.entries(asset.schema.properties)
      : [];
    const fields = properties
      .filter(([key]) => key !== "type" && key !== "eventType")
      .map(([key, value]) => [
        key,
        isRecord(value) && typeof value.type === "string"
          ? value.type
          : "unknown",
      ] as const);
    for (const type of types) {
      eventTypes.add(type);
      const known = eventFields.get(type) ?? new Map<string, string>();
      for (const [field, fieldType] of fields) {
        known.set(field, fieldType);
      }
      eventFields.set(type, known);
    }
  }
  return { observation, events, eventTypes, eventFields };
}

/**
 * Extracts declared event type strings from a package event schema.
 *
 * Convention (recorded in the F2 tracker): an event contract declares its
 * event types in `properties.type.enum` or `properties.eventType.enum`.
 * Schemas without either enum contribute no event types.
 */
function eventTypesIn(schema: Readonly<Record<string, unknown>>): readonly string[] {
  const properties = isRecord(schema.properties) ? schema.properties : undefined;
  const candidates =
    properties === undefined ? [] : [properties.type, properties.eventType];
  const types: string[] = [];
  for (const candidate of candidates) {
    if (isRecord(candidate) && Array.isArray(candidate.enum)) {
      for (const value of candidate.enum) {
        if (typeof value === "string" && value.length > 0) {
          types.push(value);
        }
      }
    }
  }
  return types;
}

function assertLearningSignals(
  module: GameAdapterModule,
  eventTypes: ReadonlySet<string>,
  eventFields: ReadonlyMap<string, ReadonlyMap<string, string>>
): void {
  const signals = module.learningSignals;
  if (signals === undefined || signals.length === 0) {
    return;
  }
  const allowed = new Set([
    "eventType",
    "category",
    "severity",
    "magnitudeField",
    "factFields",
  ]);
  const seenTypes = new Set<string>();
  signals.forEach((signal, index) => {
    const path = `module.learningSignals[${index}]`;
    if (!isRecord(signal)) {
      return assetInvalid(path, "must be an object");
    }
    for (const key of Object.keys(signal)) {
      if (!allowed.has(key)) {
        return assetInvalid(`${path}.${key}`, "is not a recognized field");
      }
    }
    if (typeof signal.eventType !== "string" || signal.eventType.length === 0) {
      return assetInvalid(`${path}.eventType`, "must be a non-empty string");
    }
    if (!eventTypes.has(signal.eventType)) {
      return assetInvalid(
        `${path}.eventType`,
        `"${signal.eventType}" is not declared by an event contract`
      );
    }
    if (seenTypes.has(signal.eventType)) {
      return assetInvalid(
        `${path}.eventType`,
        `"${signal.eventType}" is declared more than once`
      );
    }
    seenTypes.add(signal.eventType);
    if (signal.category !== "setback") {
      return assetInvalid(`${path}.category`, "v1 only supports setback");
    }
    if (signal.severity !== "notable" && signal.severity !== "severe") {
      return assetInvalid(`${path}.severity`, "must be notable or severe");
    }
    const fields = eventFields.get(signal.eventType) ?? new Map<string, string>();
    const magnitudeField = signal.magnitudeField;
    if (magnitudeField !== undefined) {
      if (
        typeof magnitudeField !== "string" ||
        magnitudeField.length === 0
      ) {
        return assetInvalid(
          `${path}.magnitudeField`,
          "must be a non-empty string"
        );
      }
      const magnitudeType = fields.get(magnitudeField);
      if (magnitudeType !== "number" && magnitudeType !== "integer") {
        return assetInvalid(
          `${path}.magnitudeField`,
          `"${magnitudeField}" must be a declared number field`
        );
      }
    } else if (signal.severity === "notable") {
      return assetInvalid(
        `${path}.magnitudeField`,
        "notable declarations require a magnitudeField"
      );
    }
    if (signal.factFields !== undefined) {
      if (
        !Array.isArray(signal.factFields) ||
        !signal.factFields.every(
          (field): field is string =>
            typeof field === "string" && field.length > 0
        )
      ) {
        return assetInvalid(
          `${path}.factFields`,
          "must be an array of non-empty strings"
        );
      }
      if (new Set(signal.factFields).size !== signal.factFields.length) {
        return assetInvalid(`${path}.factFields`, "must not contain duplicates");
      }
      for (const field of signal.factFields) {
        const fieldType = fields.get(field);
        if (
          fieldType !== "string" &&
          fieldType !== "number" &&
          fieldType !== "boolean"
        ) {
          return assetInvalid(
            `${path}.factFields`,
            `"${field}" must be a declared scalar field`
          );
        }
      }
    }
  });
}

async function baseSkillPlan(
  module: GameAdapterModule,
  manifest: GamePackageManifest,
  contracts: ReadonlyMap<string, ContractDefinition>
): Promise<readonly BaseSkillPlan[]> {
  return awaitPromiseMap(
    manifest.assets.skills.base,
    async (asset, index) => {
      const path = `manifest.assets.skills.base[${index}]`;
      const parsed = parseJson(
        await readPackageFile(module.packageRoot, asset.path),
        asset.path,
        "asset_invalid"
      );
      if (!isRecord(parsed)) {
        return assetInvalid(asset.path, "must be a JSON object");
      }
      for (const key of Object.keys(parsed)) {
        if (key !== "definition" && key !== "implementation") {
          return assetInvalid(`${asset.path}.${key}`, "is not a recognized field");
        }
      }
      if (parsed.definition === undefined) {
        return assetInvalid(`${asset.path}.definition`, "is required");
      }
      let definition: BaseSkillDefinitionInput;
      try {
        const normalized = normalizeDefinitionInput(parsed.definition);
        if (normalized.kind !== "base") {
          return assetInvalid(`${asset.path}.definition.kind`, 'must be "base"');
        }
        // L6 assigns contentHash/registrationId; the plan carries only the
        // normalized declaration.
        definition = normalized;
      } catch (error) {
        return assetInvalid(
          `${asset.path}.definition`,
          error instanceof Error ? error.message : "invalid Skill definition"
        );
      }
      if (definition.namespace !== manifest.skillNamespace) {
        return assetInvalid(
          `${asset.path}.definition.namespace`,
          `must equal "${manifest.skillNamespace}"`
        );
      }
      if (
        definition.skillId !== asset.skillId ||
        definition.version !== asset.version
      ) {
        return assetInvalid(
          `${asset.path}.definition`,
          "skillId and version must match the manifest list entry"
        );
      }
      if (definition.dependencyRefs.length > 0) {
        return assetInvalid(
          `${asset.path}.definition.dependencyRefs`,
          "v1 base Skills must not declare dependencies"
        );
      }
      for (const contract of [
        definition.inputContract,
        definition.outputContract,
      ]) {
        if (!contracts.has(contractKey(contract.id, contract.version))) {
          return assetInvalid(
            `${asset.path}.definition`,
            `references missing contract "${contractKey(contract.id, contract.version)}"`
          );
        }
      }
      if (
        !requirementIsCompatible(
          manifest.game.supportedVersions,
          definition.gameVersionRequirement
        )
      ) {
        return assetInvalid(
          `${asset.path}.definition.gameVersionRequirement`,
          "is not compatible with the package supported versions"
        );
      }
      const implementation = parsed.implementation;
      if (!isRecord(implementation)) {
        return assetInvalid(`${asset.path}.implementation`, "must be an object");
      }
      for (const key of Object.keys(implementation)) {
        if (
          key !== "bindingKey" &&
          key !== "implementationId" &&
          key !== "implementationVersion"
        ) {
          return assetInvalid(
            `${asset.path}.implementation.${key}`,
            "is not a recognized field"
          );
        }
      }
      if (
        implementation.bindingKey !== asset.bindingKey ||
        implementation.implementationId !== asset.implementationId ||
        implementation.implementationVersion !== asset.implementationVersion
      ) {
        return assetInvalid(
          `${asset.path}.implementation`,
          "must match the manifest list entry"
        );
      }
      return { asset, definition } satisfies BaseSkillPlan;
    }
  );
}

function referencedPaths(manifest: GamePackageManifest): readonly string[] {
  return [
    ...manifest.assets.knowledge.map((asset) => asset.path),
    ...manifest.assets.contracts.map((asset) => asset.path),
    ...manifest.assets.skills.base.map((asset) => asset.path),
    ...manifest.assets.skills.derived.map((asset) => asset.path),
    ...manifest.assets.observationContracts.map((asset) => asset.path),
    ...manifest.assets.eventContracts.map((asset) => asset.path),
  ];
}

async function verifyIntegrity(
  module: GameAdapterModule,
  manifest: GamePackageManifest
): Promise<number> {
  const declared = new Map(
    manifest.integrity.files.map((file) => [file.path, file])
  );
  for (const path of referencedPaths(manifest)) {
    if (!declared.has(path)) {
      throw new PackageValidationError(
        "integrity_mismatch",
        path,
        "is referenced by the manifest but not covered by integrity.files"
      );
    }
  }
  for (const file of manifest.integrity.files) {
    const bytes = await readPackageFile(module.packageRoot, file.path);
    if (bytes.byteLength !== file.bytes) {
      throw new PackageValidationError(
        "integrity_mismatch",
        file.path,
        `has ${bytes.byteLength} bytes but the manifest declares ${file.bytes}`
      );
    }
    if (sha256Digest(bytes) !== file.sha256) {
      throw new PackageValidationError(
        "integrity_mismatch",
        file.path,
        "sha256 does not match integrity.files"
      );
    }
  }
  return manifest.integrity.files.length;
}

async function awaitPromiseMap<T, R>(
  values: readonly T[],
  mapper: (value: T, index: number) => Promise<R>
): Promise<readonly R[]> {
  const results: R[] = [];
  for (const [index, value] of values.entries()) {
    results.push(await mapper(value, index));
  }
  return results;
}

export function createPackageLoader(
  loaderOptions: PackageLoaderOptions = {}
): PackageLoader {
  const isTrustedModule = loaderOptions.isTrustedModule ?? (() => true);
  return {
    async plan(module, options) {
      try {
        assertModuleShape(module);
        const { manifest, digest: manifestDigest } = await readManifest(module);
        assertModuleIdentity(module, manifest);
        const moduleDigest = await computeModuleDigest(module);
        if (
          !isTrustedModule({
            moduleId: module.descriptor.moduleId,
            adapterId: module.descriptor.adapterId,
            gameId: module.descriptor.gameId,
            runtimeVersion: module.descriptor.runtimeVersion,
            packageId: manifest.packageId,
            packageVersion: manifest.packageVersion,
            moduleDigest,
            manifestDigest,
          })
        ) {
          return {
            ok: false,
            code: "allowlist_denied",
            step: "precheck",
            reason: "the adapter runtime module is not in the trusted catalog",
          };
        }
        // Integrity precedes structural asset validation (L3-E §2.1 order).
        const verified = await verifyIntegrity(module, manifest);
        const knowledge = await knowledgePlan(module, manifest);
        const contracts = await contractPlan(module, manifest);
        const schemas = await schemaPlan(module, manifest);
        const baseSkills = await baseSkillPlan(
          module,
          manifest,
          new Map(
            contracts.map((contract) => [
              contractKey(contract.id, contract.version),
              contract.definition,
            ])
          )
        );
        assertLearningSignals(
          module,
          schemas.eventTypes,
          schemas.eventFields
        );
        const installed = options?.installed;
        const approved =
          installed !== null &&
          installed !== undefined &&
          installed.allowlist !== undefined &&
          installed.allowlist.digest === moduleDigest &&
          installed.packageId === manifest.packageId &&
          installed.packageVersion === manifest.packageVersion &&
          installed.adapterId === manifest.adapter.adapterId &&
          installed.runtimeVersion === manifest.adapter.runtimeVersion;
        const plan: InstallPlan = {
          packageId: manifest.packageId,
          packageVersion: manifest.packageVersion,
          adapterId: manifest.adapter.adapterId,
          gameId: manifest.game.gameId,
          moduleId: manifest.adapter.runtime.moduleId,
          runtimeVersion: manifest.adapter.runtimeVersion,
          moduleDigest,
          manifestDigest,
          manifest,
          knowledgeDomains: [...domainDescriptors(manifest).values()],
          knowledge,
          contracts,
          baseSkills,
          observationContracts: schemas.observation,
          eventContracts: schemas.events,
          integrity: { files: manifest.integrity.files.length, verified },
          allowlist: {
            runtimeTrusted: true,
            approved,
            ...(installed?.allowlist === undefined
              ? {}
              : { digest: installed.allowlist.digest }),
          },
        };
        return { ok: true, plan };
      } catch (error) {
        if (error instanceof PackageValidationError) {
          return {
            ok: false,
            code: error.code,
            step: "precheck",
            reason: error.message,
          };
        }
        return {
          ok: false,
          code: "asset_invalid",
          step: "precheck",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
