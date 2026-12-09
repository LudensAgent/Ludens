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
import type { GameAdapterModule } from "@ludensagent/composition/adapter-module";
import {
  createPackageLoader,
  type TrustedModuleFacts,
} from "@ludensagent/composition/packages/loader";
import type {
  CatalogEntry,
  GamePackageManifest,
  PackageErrorCode,
  PackageRecord,
} from "@ludensagent/composition/packages/types";

export interface CatalogAdapterPackage {
  readonly module: GameAdapterModule;
  readonly manifest: GamePackageManifest;
  readonly contracts: readonly ContractDefinition[];
  readonly packageId: string;
  readonly packageVersion: string;
  readonly adapterId: string;
  readonly gameId: string;
  readonly moduleId: string;
  readonly runtimeVersion: string;
  readonly moduleDigest: string;
  readonly manifestDigest: string;
}

export interface AdapterCatalog {
  list(): readonly CatalogAdapterPackage[];
  get(packageId: string): CatalogAdapterPackage | undefined;
  /**
   * Dynamically registers an operator-installed adapter module after running
   * the full package loader validation. Returns the existing entry when an
   * identical package + digests is already registered.
   */
  register?(module: GameAdapterModule): Promise<CatalogAdapterPackage>;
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
    if (seen.has(moduleId)) {
      throw new Error(`adapter catalog contains duplicate moduleId "${moduleId}"`);
    }
    seen.add(moduleId);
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
  record: PackageRecord | undefined
): CatalogEntry {
  return {
    packageId: entry.packageId,
    packageVersion: entry.packageVersion,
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
  };
}

export async function createAdapterCatalog(
  modules: readonly GameAdapterModule[]
): Promise<AdapterCatalog> {
  const loader = createPackageLoader();
  const entries: CatalogAdapterPackage[] = [];
  const byPackage = new Map<string, CatalogAdapterPackage>();
  const byModule = new Map<string, CatalogAdapterPackage>();
  let snapshot: readonly CatalogAdapterPackage[] = Object.freeze([]);

  const addModule = async (
    module: GameAdapterModule,
    allowIdempotent: boolean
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
    const existingPkg = byPackage.get(plan.packageId);
    if (existingPkg !== undefined) {
      if (
        allowIdempotent &&
        existingPkg.moduleId === plan.moduleId &&
        existingPkg.moduleDigest === plan.moduleDigest &&
        existingPkg.manifestDigest === plan.manifestDigest
      ) {
        return existingPkg;
      }
      throw new AdapterCatalogError(
        plan.moduleId,
        "duplicate",
        `packageId "${plan.packageId}" is already in the catalog`
      );
    }
    if (byModule.has(plan.moduleId)) {
      throw new AdapterCatalogError(
        plan.moduleId,
        "duplicate",
        "moduleId is already in the catalog"
      );
    }
    const entry: CatalogAdapterPackage = Object.freeze({
      module,
      manifest: plan.manifest,
      contracts: Object.freeze(plan.contracts.map((c) => c.definition)),
      packageId: plan.packageId,
      packageVersion: plan.packageVersion,
      adapterId: plan.adapterId,
      gameId: plan.gameId,
      moduleId: plan.moduleId,
      runtimeVersion: plan.runtimeVersion,
      moduleDigest: plan.moduleDigest,
      manifestDigest: plan.manifestDigest,
    });
    entries.push(entry);
    byPackage.set(entry.packageId, entry);
    byModule.set(entry.moduleId, entry);
    snapshot = Object.freeze([...entries]);
    return entry;
  };

  for (const module of modules) {
    await addModule(module, false);
  }

  return {
    list() {
      return snapshot;
    },
    get(packageId) {
      return byPackage.get(packageId);
    },
    async register(module) {
      return addModule(module, true);
    },
    isTrustedModule(facts) {
      const entry = byModule.get(facts.moduleId);
      return (
        entry !== undefined &&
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
