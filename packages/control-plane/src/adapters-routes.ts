/**
 * Adapter/package routes (F4-T2).
 *
 * Lifecycle actions delegate to the F2 `PackageLifecycle` under its admission
 * gate. Install/uninstall-shaped actions are accepted asynchronously and
 * return `202 + operationId`; the operation registry records the outcome.
 * These routes never create a Session, start a Run or grant a Skill.
 */

import type { AdapterCatalog } from "@ludensagent/composition/packages";
import type {
  OperatorRef,
  PackageLifecycle,
} from "@ludensagent/composition/packages";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import type { OperationRegistry } from "@ludensagent/control-plane/operations";
import { paginate } from "@ludensagent/control-plane/pagination";
import { pageInput } from "@ludensagent/control-plane/route-utils";

export interface AdapterRoutesOptions {
  readonly lifecycle: PackageLifecycle;
  readonly catalog: AdapterCatalog;
  readonly operations: OperationRegistry;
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
  const { lifecycle, catalog, operations } = options;

  const requireCatalogEntry = (packageId: string) => {
    const entry = catalog.get(packageId);
    if (entry === undefined) {
      throw new HttpError(
        404,
        "package_not_found",
        `package ${packageId} is not in the adapter catalog`
      );
    }
    return entry;
  };

  const actionRoute = (action: LifecycleAction): ControlRoute => ({
    method: "POST",
    path: `${API_PREFIX}/adapters/:packageId/${action}`,
    handler: (context) => {
      const packageId = context.params["packageId"]!;
      requireCatalogEntry(packageId);
      const record = operations.start({
        kind: `package.${action}`,
        packageId,
        actor: context.actor,
        run: () => lifecycle[action](packageId, operator(context)),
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
        body: paginate(await lifecycle.listCatalog(), pageInput(context.url)),
      }),
    },
    {
      method: "GET",
      path: `${API_PREFIX}/adapters/:packageId`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        requireCatalogEntry(packageId);
        return { status: 200, body: await lifecycle.inspect(packageId) };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/adapters/:packageId/plan`,
      handler: async (context) => {
        const packageId = context.params["packageId"]!;
        requireCatalogEntry(packageId);
        return { status: 200, body: { plan: await lifecycle.plan(packageId) } };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/adapters/:packageId/connection-schema`,
      handler: (context) => {
        const packageId = context.params["packageId"]!;
        const entry = requireCatalogEntry(packageId);
        return {
          status: 200,
          body: {
            packageId,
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
