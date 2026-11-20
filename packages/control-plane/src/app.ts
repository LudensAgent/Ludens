/**
 * Composition root for the control plane.
 *
 * It builds the deployment stores, adapter catalog, package lifecycle, F3
 * Profile/Session stores, provider store and operation registry, then exposes
 * their routes. Session runtime assembly remains F3's responsibility and is
 * wired in F4-T3.
 */

import { join } from "node:path";

import type { GameAdapterModule } from "@ludens/composition/adapter-module";
import {
  createAdapterCatalog,
  createAdmissionGate,
  createPackageLifecycle,
  createPackageStateStore,
  type AdapterCatalog,
  type AdmissionGate,
  type PackageLifecycle,
} from "@ludens/composition/packages";
import {
  createProfileStore,
  createSessionSpecStore,
  type ProfileStore,
  type SessionSpecStore,
} from "@ludens/composition/profiles";
import {
  createSessionStateStore,
  type SessionStateStore,
} from "@ludens/composition/session-state";
import {
  createDeploymentStores,
  type DeploymentStores,
} from "@ludens/composition/stores";
import type { ControlPlaneConfig } from "@ludens/control-plane/config";
import { createAdapterRoutes } from "@ludens/control-plane/adapters-routes";
import type { ControlRoute } from "@ludens/control-plane/http";
import {
  createOperationRegistry,
  type OperationRecord,
  type OperationRegistry,
} from "@ludens/control-plane/operations";
import { createProfileRoutes } from "@ludens/control-plane/profile-routes";
import { createProviderRoutes } from "@ludens/control-plane/provider-routes";
import {
  createProviderStore,
  type ProviderStore,
} from "@ludens/control-plane/providers";

const CLOSED_PHASES: ReadonlySet<string> = new Set(["stopped", "failed"]);

export interface CreateControlPlaneAppOptions {
  readonly config: ControlPlaneConfig;
  readonly modules: readonly GameAdapterModule[];
  /** Trusted L6 provider identity for a package's knowledge. */
  readonly providerIdFor?: (packageId: string) => string;
  /** Injected for provider checks; defaults to global fetch. */
  readonly providerFetch?: typeof fetch;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  /** Receives settled operation records for auditing/observability. */
  readonly onOperationFinished?: (record: OperationRecord) => Promise<void>;
}

export interface ControlPlaneApp {
  readonly routes: readonly ControlRoute[];
  readonly stores: DeploymentStores;
  readonly catalog: AdapterCatalog;
  readonly lifecycle: PackageLifecycle;
  readonly gate: AdmissionGate;
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly states: SessionStateStore;
  readonly providers: ProviderStore;
  readonly operations: OperationRegistry;
  health(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export async function createControlPlaneApp(
  options: CreateControlPlaneAppOptions
): Promise<ControlPlaneApp> {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId;
  const stores = await createDeploymentStores({
    dataDir: options.config.dataDir,
    clock,
  });
  try {
    const catalog = await createAdapterCatalog(options.modules);
    const stateStore = createPackageStateStore({
      path: join(options.config.dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const gate = createAdmissionGate();
    const profiles = createProfileStore({
      dataDir: options.config.dataDir,
      clock,
    });
    const specs = createSessionSpecStore({
      dataDir: options.config.dataDir,
      clock,
    });
    const states = createSessionStateStore({ dataDir: options.config.dataDir });
    const providers = createProviderStore({
      dataDir: options.config.dataDir,
      ...(generateId === undefined ? {} : { generateId }),
    });
    await providers.open();
    const operations = createOperationRegistry({
      clock,
      ...(generateId === undefined ? {} : { generateId }),
    });
    if (options.onOperationFinished !== undefined) {
      const notify = options.onOperationFinished;
      operations.subscribe((record) => {
        if (record.status === "running") {
          return;
        }
        void notify(record).catch(() => undefined);
      });
    }

    const isPackageInUse = async (packageId: string): Promise<boolean> => {
      const records = await states.list();
      if (
        records.some(
          (record) =>
            record.packageId === packageId &&
            !CLOSED_PHASES.has(record.phase)
        )
      ) {
        return true;
      }
      const persisted = await specs.list();
      return persisted.some(
        (spec) =>
          spec.packageId === packageId &&
          !records.some((record) => record.sessionKey === spec.sessionKey)
      );
    };

    const lifecycle = createPackageLifecycle({
      catalog,
      stateStore,
      stores,
      providerIdFor:
        options.providerIdFor ?? ((packageId) => `${packageId}:knowledge`),
      gate,
      isPackageInUse,
      clock,
    });

    const routes: ControlRoute[] = [
      ...createAdapterRoutes({ lifecycle, catalog, operations }),
      ...createProviderRoutes({
        providers,
        profiles,
        ...(options.providerFetch === undefined
          ? {}
          : { fetch: options.providerFetch }),
      }),
      ...createProfileRoutes({ profiles, specs, states }),
    ];

    let closed = false;
    return {
      routes,
      stores,
      catalog,
      lifecycle,
      gate,
      profiles,
      specs,
      states,
      providers,
      operations,
      async health() {
        const records = await states.list();
        return {
          packages: catalog.list().length,
          sessionCount: records.length,
          sessions: records.map((record) => ({
            sessionKey: record.sessionKey,
            phase: record.phase,
            packageId: record.packageId,
          })),
          gate: gate.state(),
          activeRuns: gate.activeRuns(),
        };
      },
      async close() {
        if (closed) {
          return;
        }
        closed = true;
        operations.close();
        await stores.close();
      },
    };
  } catch (error) {
    await stores.close().catch(() => undefined);
    throw error;
  }
}
