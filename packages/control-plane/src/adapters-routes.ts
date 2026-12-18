/**
 * Adapter/package routes (F4-T2 + multi-version coexistence).
 *
 * Lifecycle actions delegate to the F2 `PackageLifecycle` under its admission
 * gate. Install/uninstall-shaped actions are accepted asynchronously and
 * return `202 + operationId`; the operation registry records the outcome.
 * These routes never create a Session, start a Run or grant a Skill.
 */

import type {
  AdapterCatalog,
  OperatorRef,
  PackageLifecycle,
} from "@ludensagent/composition/packages";
import type { SessionBackupManager } from "@ludensagent/composition/session-backup";
import type { SessionStateStore } from "@ludensagent/composition/session-state";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import type { OperationRegistry } from "@ludensagent/control-plane/operations";
import { paginate } from "@ludensagent/control-plane/pagination";
import {
  readPersistedPluginRegistry,
  removePersistedPluginSlot,
  setDefaultPersistedPluginSlot,
} from "@ludensagent/control-plane/plugin-installer";
import {
  objectBody,
  pageInput,
  requiredString,
} from "@ludensagent/control-plane/route-utils";

export interface AdapterRoutesOptions {
  readonly lifecycle: PackageLifecycle;
  readonly catalog: AdapterCatalog;
  readonly operations: OperationRegistry;
  readonly dataDir?: string;
  readonly states?: SessionStateStore;
  readonly backups?: SessionBackupManager;
}

type LifecycleAction =
  | "install"
  | "enable"
  | "disable"
  | "uninstall"
  | "upgrade"
  | "retry";

function operator(context: { readonly actor: string }): OperatorRef {
  return { actorId: context.actor, source: "control-plane" };
}

export function createAdapterRoutes(
  options: AdapterRoutesOptions
): readonly ControlRoute[] {
  const { lifecycle, catalog, operations, dataDir, states, backups } = options;

  const requireCatalogEntry = (packageId: string, version?: string) => {
    const entry = catalog.get(packageId, version);
    if (entry === undefined) {
      throw new HttpError(
        404,
        "package_not_found",
        version === undefined
          ? `package ${packageId} is not in the adapter catalog`
          : `package ${packageId}@${version} is not in the adapter catalog`
      );
    }
    return entry;
  };

  const enrichCatalogEntries = async () => {
    const [entries, sessionStates, pluginRegistry] = await Promise.all([
      lifecycle.listCatalog(),
      states !== undefined ? states.list() : Promise.resolve([]),
      dataDir !== undefined
        ? readPersistedPluginRegistry(dataDir)
        : Promise.resolve(null),
    ]);
    return Promise.all(
      entries.map(async (entry) => {
        const boundSessionCount = sessionStates.filter(
          (session) =>
            session.packageId === entry.packageId &&
            (session.adapterVersion === entry.packageVersion ||
              (session.adapterVersion === undefined &&
                catalog.listVersions(entry.packageId)[0]?.packageVersion ===
                  entry.packageVersion))
        ).length;
        const backupRefCount =
          backups !== undefined
            ? await backups.countBackupsForPackageVersion(
                entry.packageId,
                entry.packageVersion
              )
            : 0;
        const persistedSlot = pluginRegistry?.slots.find(
          (slot) =>
            slot.packageId === entry.packageId &&
            slot.installedVersion === entry.packageVersion
        );
        return {
          ...entry,
          boundSessionCount,
          backupRefCount,
          hostCompatible: true,
          ...(persistedSlot === undefined
            ? {}
            : { sourceKind: persistedSlot.sourceKind }),
        };
      })
    );
  };

  const actionRoute = (action: LifecycleAction): ControlRoute => ({
    method: "POST",
    path: `${API_PREFIX}/adapters/:packageId/${action}`,
    handler: (context) => {
      const packageId = context.params["packageId"]!;
      const version = context.url.searchParams.get("version") ?? undefined;
      requireCatalogEntry(packageId, version);
      const record = operations.start({
        kind: `package.${action}`,
        packageId,
        actor: context.actor,
        run: () => lifecycle[action](packageId, operator(context), version),
      });
      return {
        status: 202,
        body: { operationId: record.operationId, status: record.status },
      };
    },
  });

  const versionedActionRoute = (action: LifecycleAction): ControlRoute => ({
    method: "POST",
    path: `${API_PREFIX}/adapters/:packageId/versions/:version/${action}`,
    handler: (context) => {
      const packageId = context.params["packageId"]!;
      const version = context.params["version"]!;
      requireCatalogEntry(packageId, version);
      const record = operations.start({
        kind: `package.${action}`,
        packageId,
        actor: context.actor,
        run: async () => {
          const result = await lifecycle[action](
            packageId,
            operator(context),
            version
          );
          if (action === "uninstall" && result.ok && dataDir !== undefined) {
            await removePersistedPluginSlot(dataDir, packageId, version).catch(
              () => undefined
            );
          }
          return result;
        },
      });
      return {
        status: 202,
        body: { operationId: record.operationId, status: record.status },
      };
    },
  });

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/adapters`,
      handler: async (context) => ({
        status: 200,
        body: paginate(await enrichCatalogEntries(), pageInput(context.url)),
      }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/adapters/:packageId/versions`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        const versions = (await enrichCatalogEntries()).filter(
          (entry) => entry.packageId === packageId
        );
        if (versions.length === 0) {
          throw new HttpError(
            404,
            "package_not_found",
            `package ${packageId} is not in the adapter catalog`
          );
        }
        return {
          status: 200,
          body: {
            packageId,
            defaultVersion: lifecycle.getDefaultVersion(packageId) ?? null,
            versions,
          },
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/adapters/:packageId/default-version`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        const body = objectBody(context.body);
        const version = requiredString(body["version"], "version");
        requireCatalogEntry(packageId, version);
        const result = await lifecycle.setDefaultVersion(
          packageId,
          version,
          operator(context)
        );
        if (!result.ok) {
          throw new HttpError(
            result.code === "not_found" ? 404 : 409,
            result.code,
            `could not set default version for ${packageId}@${version} (${result.code})`
          );
        }
        if (dataDir !== undefined) {
          await setDefaultPersistedPluginSlot(dataDir, packageId, version).catch(
            () => undefined
          );
        }
        return {
          status: 200,
          body: {
            packageId,
            defaultVersion: version,
          },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/adapters/:packageId`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        const version = context.url.searchParams.get("version") ?? undefined;
        requireCatalogEntry(packageId, version);
        return { status: 200, body: await lifecycle.inspect(packageId, version) };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/adapters/:packageId/plan`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        const version = context.url.searchParams.get("version") ?? undefined;
        requireCatalogEntry(packageId, version);
        return {
          status: 200,
          body: { plan: await lifecycle.plan(packageId, version) },
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/adapters/:packageId/connection-schema`,
      handler: (context) => {
        const packageId = context.params["packageId"]!;
        const version = context.url.searchParams.get("version") ?? undefined;
        const entry = requireCatalogEntry(packageId, version);
        return {
          status: 200,
          body: {
            packageId,
            packageVersion: entry.packageVersion,
            adapterId: entry.adapterId,
            schema: entry.module.connectionSchema,
            secretFields: entry.module.secretFields ?? [],
          },
        };
      },
    },
    actionRoute("install"),
    actionRoute("enable"),
    actionRoute("disable"),
    actionRoute("uninstall"),
    actionRoute("upgrade"),
    actionRoute("retry"),
    versionedActionRoute("install"),
    versionedActionRoute("enable"),
    versionedActionRoute("disable"),
    versionedActionRoute("uninstall"),
    versionedActionRoute("upgrade"),
    versionedActionRoute("retry"),
    {
      method: "GET",
      path: `${API_PREFIX}/operations/:operationId`,
      handler: (context) => {
        const operationId = context.params["operationId"]!;
        const record = operations.get(operationId);
        if (record === null) {
          throw new HttpError(
            404,
            "not_found",
            `operation ${operationId} not found`
          );
        }
        const result =
          typeof record.result === "object" && record.result !== null
            ? (record.result as Record<string, unknown>)
            : null;
        return {
          status: 200,
          body: {
            operationId: record.operationId,
            kind: record.kind,
            packageId: record.packageId,
            actor: record.actor,
            status: record.status,
            startedAt: record.startedAt,
            finishedAt: record.finishedAt ?? null,
            error: sanitizeOperatorError(record.error) ?? null,
            result:
              result === null
                ? null
                : {
                    ok: result["ok"] ?? null,
                    code: result["ok"] === false ? result["code"] ?? null : null,
                    step: result["step"] ?? null,
                  },
          },
        };
      },
    },
  ];
}
