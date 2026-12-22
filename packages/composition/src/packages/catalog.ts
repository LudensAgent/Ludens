/**
 * Adapter Catalog.
 *
 * A deployment declares its statically linked adapter modules in one file via
 * `defineAdapterCatalog([...])`. `createAdapterCatalog` validates each module
 * and its package assets with the package loader, then records the module and
 * manifest digests. Installing or enabling a package never changes the
 * catalog: adding a module is a deployment change plus restart.
 */

import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import {
  resolveAdapterBlueprintSupport,
  resolveAdapterEvaluationSupport,
  type GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import {
  createPackageLoader,
  type TrustedModuleFacts,
} from "@ludensagent/composition/packages/loader";
import {
  comparePackageVersions,
  packageSlotKey,
  type CatalogEntry,
  type GamePackageManifest,
  type PackageErrorCode,
  type PackageRecord,
} from "@ludensagent/composition/packages/types";

export interface CatalogAdapterPackage {
  readonly module: GameAdapterModule;
  readonly manifest: GamePackageManifest;
  readonly contracts: readonly ContractDefinition[];
  readonly packageId: string;
  readonly packageVersion: string;
  readonly slotKey: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
}

export interface RegisterModuleOptions {
  /**
   * When true (used by local-path adapter reloads), replaces an existing entry
   * with the same `(packageId, packageVersion)` even when its digests changed.
   */
  readonly replaceVersion?: boolean;
}

export interface AdapterCatalog {
  list(): readonly CatalogAdapterPackage[];
  /**
   * Returns a specific version when `packageVersion` is provided, or the
   * highest-versioned catalog entry for `packageId` when omitted.
   */
  get(
    packageId: string,
    packageVersion?: string
  ): CatalogAdapterPackage | undefined;
  /** Lists all registered version entries for `packageId`, ordered oldest to newest. */
  listVersions(packageId: string): readonly CatalogAdapterPackage[];
  /**
   * Dynamically registers an operator-installed adapter module after running
   * the full package loader validation. Returns the existing entry when an
   * identical package + version + digests is already registered.
   */
  register?(
    module: GameAdapterModule,
    options?: RegisterModuleOptions
  ): Promise<CatalogAdapterPackage>;
  /**
   * Trusted-catalog membership check used by the package loader (L3-E §2.1
   * check 8). True only when the full allowlist identity
   * (`packageId + packageVersion + adapterId + runtimeVersion + digests`)
   * still matches the catalog entry.
   */
  isTrustedModule(facts: TrustedModuleFacts): boolean;
}

export class AdapterCatalogError extends Error {
  readonly moduleId: string;
  readonly code: PackageErrorCode | "duplicate";

  constructor(
    moduleId: string,
    code: PackageErrorCode | "duplicate",
    reason: string
  ) {
    super(`adapter catalog entry ${moduleId} is invalid: ${code}: ${reason}`);
    this.name = "AdapterCatalogError";
    this.moduleId = moduleId;
    this.code = code;
  }
}

function descriptorIdentity(module: GameAdapterModule): string {
  const descriptor = module?.descriptor;
  return typeof descriptor?.moduleId === "string"
    ? descriptor.moduleId
    : "<unknown>";
}

function descriptorVersion(module: GameAdapterModule): string {
  const descriptor = module?.descriptor;
  return typeof descriptor?.runtimeVersion === "string"
    ? descriptor.runtimeVersion
    : "";
}

/**
 * Deployment helper for the static catalog file. It only performs synchronous
 * structural checks; `createAdapterCatalog` performs the full validation.
 */
export function defineAdapterCatalog(
  modules: readonly GameAdapterModule[]
): readonly GameAdapterModule[] {
  if (!Array.isArray(modules)) {
    throw new Error("adapter catalog requires an array of modules");
  }
  const seen = new Set<string>();
  for (const module of modules) {
    const moduleId = descriptorIdentity(module);
    if (moduleId === "<unknown>") {
      throw new Error("adapter catalog entry has no moduleId");
    }
    const key = `${moduleId}@${descriptorVersion(module)}`;
    if (seen.has(key)) {
      throw new Error(`adapter catalog contains duplicate moduleId "${moduleId}"`);
    }
    seen.add(key);
  }
  return Object.freeze([...modules]);
}

/**
 * Combines one catalog entry with its persisted record for the operator view.
 * A record whose identity or digest no longer matches the catalog is marked
 * as an available upgrade; installing it is still an explicit operator action.
 */
export function toCatalogEntry(
  entry: CatalogAdapterPackage,
  record: PackageRecord | undefined,
  options?: { readonly isDefault?: boolean }
): CatalogEntry {
  return {
    packageId: entry.packageId,
    packageVersion: entry.packageVersion,
    slotKey: entry.slotKey,
    ...(options?.isDefault === undefined ? {} : { isDefault: options.isDefault }),
    adapterId: entry.adapterId,
    gameId: entry.gameId,
    moduleId: entry.moduleId,
    runtimeVersion: entry.runtimeVersion,
    moduleDigest: entry.moduleDigest,
    manifestDigest: entry.manifestDigest,
    state: record?.state ?? "available",
    allowlist: record?.allowlist ?? null,
    upgradeAvailable:
      record !== undefined &&
      (record.packageId !== entry.packageId ||
        record.packageVersion !== entry.packageVersion ||
        record.adapterId !== entry.adapterId ||
        record.runtimeVersion !== entry.runtimeVersion ||
        record.moduleDigest !== entry.moduleDigest ||
        record.manifestDigest !== entry.manifestDigest),
    supportsBlueprints: resolveAdapterBlueprintSupport(entry.module),
    supportsEvaluation: resolveAdapterEvaluationSupport(entry.module),
  };
}

export async function createAdapterCatalog(
  modules: readonly GameAdapterModule[]
): Promise<AdapterCatalog> {
  const loader = createPackageLoader();
  const entries: CatalogAdapterPackage[] = [];
  const bySlot = new Map<string, CatalogAdapterPackage>();
  const byPackage = new Map<string, CatalogAdapterPackage[]>();
  const moduleOwner = new Map<string, string>();
  let snapshot: readonly CatalogAdapterPackage[] = Object.freeze([]);

  const rebuildSnapshot = () => {
    for (const list of byPackage.values()) {
      list.sort((left, right) =>
        comparePackageVersions(left.packageVersion, right.packageVersion)
      );
    }
    snapshot = Object.freeze([...entries]);
  };

  const addModule = async (
    module: GameAdapterModule,
    allowIdempotent: boolean,
    replaceVersion: boolean
  ): Promise<CatalogAdapterPackage> => {
    const outcome = await loader.plan(module);
    if (!outcome.ok) {
      throw new AdapterCatalogError(
        descriptorIdentity(module),
        outcome.code,
        outcome.reason
      );
    }
    const { plan } = outcome;
    const owner = moduleOwner.get(plan.moduleId);
    if (owner !== undefined && owner !== plan.packageId) {
      throw new AdapterCatalogError(
        plan.moduleId,
        "duplicate",
        "moduleId is already in the catalog"
      );
    }
    const slotKey = packageSlotKey(plan.packageId, plan.packageVersion);
    const existingSlot = bySlot.get(slotKey);
    if (existingSlot !== undefined) {
      if (
        allowIdempotent &&
        existingSlot.moduleId === plan.moduleId &&
        existingSlot.moduleDigest === plan.moduleDigest &&
        existingSlot.manifestDigest === plan.manifestDigest
      ) {
        return existingSlot;
      }
      if (!replaceVersion) {
        throw new AdapterCatalogError(
          plan.moduleId,
          "duplicate",
          `packageId "${plan.packageId}@${plan.packageVersion}" is already in the catalog`
        );
      }
    }
    const entry: CatalogAdapterPackage = Object.freeze({
      module,
      manifest: plan.manifest,
      contracts: Object.freeze(plan.contracts.map((c) => c.definition)),
      packageId: plan.packageId,
      packageVersion: plan.packageVersion,
      slotKey,
      adapterId: plan.adapterId,
      gameId: plan.gameId,
      moduleId: plan.moduleId,
      runtimeVersion: plan.runtimeVersion,
      moduleDigest: plan.moduleDigest,
      manifestDigest: plan.manifestDigest,
    });
    if (existingSlot !== undefined) {
      const idx = entries.indexOf(existingSlot);
      if (idx >= 0) {
        entries[idx] = entry;
      }
      const pkgList = byPackage.get(plan.packageId);
      if (pkgList !== undefined) {
        const pkgIdx = pkgList.indexOf(existingSlot);
        if (pkgIdx >= 0) {
          pkgList[pkgIdx] = entry;
        }
      }
    } else {
      entries.push(entry);
      const pkgList = byPackage.get(plan.packageId) ?? [];
      pkgList.push(entry);
      byPackage.set(plan.packageId, pkgList);
    }
    bySlot.set(slotKey, entry);
    moduleOwner.set(entry.moduleId, entry.packageId);
    rebuildSnapshot();
    return entry;
  };

  for (const module of modules) {
    await addModule(module, false, false);
  }

  return {
    list() {
      return snapshot;
    },
    get(packageId, packageVersion) {
      if (packageVersion !== undefined) {
        return bySlot.get(packageSlotKey(packageId, packageVersion));
      }
      const versions = byPackage.get(packageId);
      if (versions === undefined || versions.length === 0) {
        return undefined;
      }
      return versions[versions.length - 1];
    },
    listVersions(packageId) {
      const versions = byPackage.get(packageId);
      return versions === undefined ? Object.freeze([]) : Object.freeze([...versions]);
    },
    async register(module, options) {
      return addModule(module, true, options?.replaceVersion === true);
    },
    isTrustedModule(facts) {
      const entry = bySlot.get(
        packageSlotKey(facts.packageId, facts.packageVersion)
      );
      return (
        entry !== undefined &&
        entry.moduleId === facts.moduleId &&
        entry.packageId === facts.packageId &&
        entry.packageVersion === facts.packageVersion &&
        entry.adapterId === facts.adapterId &&
        entry.gameId === facts.gameId &&
        entry.runtimeVersion === facts.runtimeVersion &&
        entry.moduleDigest === facts.moduleDigest &&
        entry.manifestDigest === facts.manifestDigest
      );
    },
  };
}
