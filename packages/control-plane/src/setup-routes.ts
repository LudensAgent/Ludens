/**
 * Local Visual Setup Wizard routes (`/api/v1/setup/*`).
 *
 * Provides first-run status, plugin installation (npm / local / built-in) into
 * the live catalog + package lifecycle, server-side provider `/models`
 * discovery (avoiding browser CORS), and SQLite / optional Hindsight memory
 * configuration persisted to `<dataDir>/config.json`.
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import type {
  AdapterCatalog,
  PackageLifecycle,
} from "@ludensagent/composition/packages";
import type { ProfileStore, SessionSpecStore } from "@ludensagent/composition/profiles";
import type { HindsightStoresConfig } from "@ludensagent/composition/stores";
import { renameWithRetry } from "@ludensagent/core/fs";
import { API_PREFIX } from "@ludensagent/control-plane/api-types";
import type {
  ControlPlaneConfig,
  HindsightBudgetSetting,
  MemoryBackendKind,
} from "@ludensagent/control-plane/config";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { isRecord } from "@ludensagent/control-plane/guards";
import { HttpError, type ControlRoute } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import {
  CURATED_PLUGINS,
  checkCuratedPluginUpdates,
  loadPluginModule,
  pluginsDirFor,
  readPersistedPlugins,
  setIgnoredPluginUpdate,
  upsertPersistedPlugin,
  type CuratedPluginDefinition,
  type PluginInstallerSeams,
  type SetupPluginSource,
} from "@ludensagent/control-plane/plugin-installer";
import type { ProviderStore } from "@ludensagent/control-plane/providers";
import { objectBody, requiredString } from "@ludensagent/control-plane/route-utils";

export interface SetupRoutesOptions {
  readonly config: ControlPlaneConfig;
  readonly catalog: AdapterCatalog;
  readonly lifecycle: PackageLifecycle;
  readonly providers: ProviderStore;
  readonly profiles: ProfileStore;
  readonly specs: SessionSpecStore;
  readonly listenUrl?: () => string;
  readonly onMemoryConfigChanged?: (
    next: {
      readonly backend: MemoryBackendKind;
      readonly hindsight?: HindsightStoresConfig;
    }
  ) => void;
  readonly fetch?: typeof fetch;
  readonly pluginSeams?: PluginInstallerSeams;
  readonly clock?: () => number;
}

interface SetupOperationStep {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  status: "pending" | "running" | "completed" | "failed";
}

interface MutableSetupOperation {
  readonly operationId: string;
  readonly pluginId: string;
  status: "running" | "completed" | "failed";
  progress: number;
  readonly steps: SetupOperationStep[];
  readonly logs: string[];
  error?: string;
}

const MAX_SETUP_OPERATIONS = 50;
const MAX_OPERATION_LOGS = 200;
const MODELS_TIMEOUT_MS = 10_000;
const MEMORY_TEST_TIMEOUT_MS = 5_000;
const SQLITE_NOTE =
  "默认内置本地 SQLite 记忆库，每个 Session 独立隔离、零外部依赖，开箱即用。";

function assertHttpUrl(raw: string, field: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new HttpError(400, "invalid_input", `${field} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      400,
      "invalid_input",
      `${field} must use http or https`
    );
  }
  return parsed;
}

function buildModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  assertHttpUrl(trimmed, "baseUrl");
  return `${trimmed}/models`;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function persistMemoryConfigFile(
  dataDir: string,
  update: {
    readonly backend: MemoryBackendKind;
    readonly hindsightUrl?: string;
    readonly hindsightBudget: HindsightBudgetSetting;
  }
): Promise<void> {
  const filePath = join(dataDir, "config.json");
  let current: Record<string, unknown> = {};
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      current = { ...parsed };
    }
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw error;
    }
  }
  current["memoryBackend"] = update.backend;
  if (update.backend === "hindsight" && update.hindsightUrl !== undefined) {
    current["hindsightUrl"] = update.hindsightUrl;
    current["hindsightBudget"] = update.hindsightBudget;
  } else {
    delete current["hindsightUrl"];
  }
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(`${JSON.stringify(current, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await renameWithRetry({ rename }, tempPath, filePath);
}

function serializeOperation(op: MutableSetupOperation) {
  return {
    operationId: op.operationId,
    pluginId: op.pluginId,
    status: op.status,
    progress: op.progress,
    steps: op.steps.map((step) => ({
      id: step.id,
      label: step.label,
      ...(step.detail === undefined ? {} : { detail: step.detail }),
      status: step.status,
    })),
    logs: [...op.logs],
    ...(op.error === undefined ? {} : { error: op.error }),
  };
}

export function createSetupRoutes(
  options: SetupRoutesOptions
): readonly ControlRoute[] {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const clock = options.clock ?? Date.now;
  const operations = new Map<string, MutableSetupOperation>();
  const activeByPlugin = new Map<string, string>();
  const failedByPlugin = new Map<string, string>();

  let memoryState: {
    backend: MemoryBackendKind;
    hindsightUrl?: string;
    hindsightBudget: HindsightBudgetSetting;
  } = {
    backend: options.config.memoryBackend,
    ...(options.config.hindsightUrl === undefined
      ? {}
      : { hindsightUrl: options.config.hindsightUrl }),
    hindsightBudget: options.config.hindsightBudget,
  };

  const memoryView = () => ({
    backend: memoryState.backend,
    ...(memoryState.hindsightUrl === undefined
      ? {}
      : { hindsightUrl: memoryState.hindsightUrl }),
    hindsightBudget: memoryState.hindsightBudget,
    sqliteNote: SQLITE_NOTE,
  });

  const appendLog = (op: MutableSetupOperation, line: string): void => {
    const safe = sanitizeOperatorError(line) ?? line;
    op.logs.push(safe);
    if (op.logs.length > MAX_OPERATION_LOGS) {
      op.logs.splice(0, op.logs.length - MAX_OPERATION_LOGS);
    }
  };

  const evictOldOperations = (): void => {
    while (operations.size > MAX_SETUP_OPERATIONS) {
      const oldest = [...operations].find(([, op]) => op.status !== "running");
      if (oldest === undefined) break;
      operations.delete(oldest[0]);
    }
  };

  const buildStatus = async () => {
    const [catalogEntries, persistedPlugins, profileList, specList] =
      await Promise.all([
        options.lifecycle.listCatalog(),
        readPersistedPlugins(options.config.dataDir),
        options.profiles.list(),
        options.specs.list(),
      ]);
    const providerList = options.providers.list();
    const catalogByPackage = new Map(
      catalogEntries.map((entry) => [entry.packageId, entry])
    );
    const persistedById = new Map(
      persistedPlugins.map((entry) => [entry.id, entry])
    );

    const plugins = CURATED_PLUGINS.map((def: CuratedPluginDefinition) => {
      const persisted = persistedById.get(def.id);
      const effectivePackageId = persisted?.packageId ?? def.packageId;
      const cat =
        catalogByPackage.get(effectivePackageId) ??
        catalogByPackage.get(def.packageId);
      const runningOpId = activeByPlugin.get(def.id);
      const isInstalling =
        runningOpId !== undefined &&
        operations.get(runningOpId)?.status === "running";
      const lastFailure = failedByPlugin.get(def.id);

      let status: "not_installed" | "installing" | "installed" | "enabled" | "failed" =
        "not_installed";
      if (isInstalling) {
        status = "installing";
      } else if (cat !== undefined) {
        if (cat.state === "enabled") status = "enabled";
        else if (cat.state === "installed") status = "installed";
        else if (cat.state === "installing") status = "installing";
        else if (cat.state === "install_failed") status = "failed";
        else status = "not_installed";
      } else if (lastFailure !== undefined) {
        status = "failed";
      }

      return {
        id: def.id,
        packageId: effectivePackageId,
        ...(def.npmPackage === undefined ? {} : { npmPackage: def.npmPackage }),
        title: def.title,
        subtitle: def.subtitle,
        description: def.description,
        ...(def.recommended === true ? { recommended: true } : {}),
        ...(def.builtIn === true ? { builtIn: true } : {}),
        status,
        ...(cat?.packageVersion !== undefined
          ? { installedVersion: cat.packageVersion }
          : persisted?.installedVersion !== undefined
            ? { installedVersion: persisted.installedVersion }
            : {}),
        ...(persisted?.sourceKind !== undefined
          ? { sourceKind: persisted.sourceKind }
          : def.builtIn === true
            ? { sourceKind: "builtin" as const }
            : {}),
        ...(persisted?.localPath !== undefined
          ? { localPath: persisted.localPath }
          : {}),
        ...(status === "failed" && lastFailure !== undefined
          ? { error: lastFailure }
          : {}),
      };
    });

    const enabledAdapterCount = catalogEntries.filter(
      (entry) => entry.state === "enabled"
    ).length;
    const listenUrl =
      options.listenUrl?.() ??
      `http://${options.config.host}:${options.config.port}`;

    return {
      available: true,
      configured:
        enabledAdapterCount > 0 &&
        providerList.length > 0 &&
        profileList.length > 0,
      mockMode: false,
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        dataDir: options.config.dataDir,
        pluginsDir: pluginsDirFor(options.config.dataDir),
        listenUrl,
      },
      plugins,
      memory: memoryView(),
      summary: {
        enabledAdapterCount,
        providerCount: providerList.length,
        profileCount: profileList.length,
        sessionCount: specList.length,
      },
    };
  };

  return [
    {
      method: "GET",
      path: `${API_PREFIX}/setup/status`,
      handler: async () => ({
        status: 200,
        body: await buildStatus(),
      }),
    },
    {
      method: "POST",
      path: `${API_PREFIX}/setup/plugins/install`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const pluginId = requiredString(body["pluginId"], "pluginId");
        const source = body["source"];
        if (source !== "npm" && source !== "local" && source !== "builtin") {
          throw new HttpError(
            400,
            "invalid_input",
            "source must be npm, local, or builtin"
          );
        }
        const plugin = CURATED_PLUGINS.find((item) => item.id === pluginId);
        if (plugin === undefined) {
          throw new HttpError(
            404,
            "plugin_not_found",
            `unknown setup plugin "${pluginId}"`
          );
        }
        if (source === "builtin" && plugin.builtinSpecifier === undefined) {
          throw new HttpError(
            400,
            "invalid_input",
            `plugin "${pluginId}" is not available as a built-in adapter`
          );
        }
        if (source === "npm" && plugin.npmPackage === undefined) {
          throw new HttpError(
            400,
            "invalid_input",
            `plugin "${pluginId}" does not publish an npm package`
          );
        }
        const localPath =
          typeof body["localPath"] === "string" && body["localPath"].trim().length > 0
            ? body["localPath"].trim()
            : undefined;
        if (source === "local" && localPath === undefined) {
          throw new HttpError(
            400,
            "invalid_input",
            "localPath is required when source is local"
          );
        }
        const npmRegistry =
          typeof body["npmRegistry"] === "string" &&
          body["npmRegistry"].trim().length > 0
            ? body["npmRegistry"].trim()
            : undefined;
        if (npmRegistry !== undefined) {
          assertHttpUrl(npmRegistry, "npmRegistry");
        }
        const requestedVersion =
          typeof body["version"] === "string" && body["version"].trim().length > 0
            ? body["version"].trim()
            : undefined;
        const setAsDefault =
          typeof body["setAsDefault"] === "boolean" ? body["setAsDefault"] : true;

        const existingOpId = activeByPlugin.get(pluginId);
        if (existingOpId !== undefined) {
          const runningOp = operations.get(existingOpId);
          if (runningOp !== undefined && runningOp.status === "running") {
            return { status: 202, body: serializeOperation(runningOp) };
          }
        }

        const operationId = `setup-op-${randomUUID().slice(0, 12)}`;
        const steps: SetupOperationStep[] = [
          {
            id: "fetch",
            label:
              source === "npm"
                ? "下载并安装适配器包"
                : source === "local"
                  ? "校验本地适配器目录"
                  : "定位内置适配器模块",
            status: "running",
          },
          { id: "catalog", label: "加载并校验适配器清单", status: "pending" },
          { id: "install", label: "导入知识库与注册基础技能", status: "pending" },
          { id: "enable", label: "启用适配器", status: "pending" },
        ];
        const op: MutableSetupOperation = {
          operationId,
          pluginId,
          status: "running",
          progress: 10,
          steps,
          logs: [],
        };
        operations.set(operationId, op);
        activeByPlugin.set(pluginId, operationId);
        failedByPlugin.delete(pluginId);
        evictOldOperations();

        const actor = { actorId: context.actor, source: "control-plane" as const };
        void (async () => {
          let activeStepIndex = 0;
          try {
            const loaded = await loadPluginModule(
              {
                dataDir: options.config.dataDir,
                plugin,
                source: source as SetupPluginSource,
                ...(requestedVersion === undefined
                  ? {}
                  : { version: requestedVersion }),
                ...(localPath === undefined ? {} : { localPath }),
                ...(npmRegistry === undefined ? {} : { npmRegistry }),
                cacheBustReload: source === "local",
                onLog: (line) => appendLog(op, line),
              },
              options.pluginSeams
            );
            steps[0]!.status = "completed";
            op.progress = 35;

            activeStepIndex = 1;
            steps[1]!.status = "running";
            appendLog(op, `Validating ${loaded.module.descriptor.moduleId}…`);
            if (options.catalog.register === undefined) {
              throw new Error(
                "adapter catalog does not support runtime registration"
              );
            }
            const registered = await options.catalog.register(loaded.module, {
              replaceVersion: source === "local",
            });
            const effectiveVersion =
              loaded.installedVersion ?? registered.packageVersion;
            await upsertPersistedPlugin(
              options.config.dataDir,
              {
                id: plugin.id,
                packageId: registered.packageId,
                sourceKind: source,
                ...(loaded.layout === undefined ? {} : { layout: loaded.layout }),
                ...(plugin.npmPackage === undefined
                  ? {}
                  : { npmPackage: plugin.npmPackage }),
                ...(loaded.resolvedCompanions === undefined
                  ? {}
                  : { resolvedCompanions: loaded.resolvedCompanions }),
                ...(loaded.resolvedLocalPath === undefined
                  ? {}
                  : { localPath: loaded.resolvedLocalPath }),
                installedVersion: effectiveVersion,
                installedAt: new Date(clock()).toISOString(),
              },
              { setAsDefault }
            );
            steps[1]!.status = "completed";
            op.progress = 55;

            activeStepIndex = 2;
            steps[2]!.status = "running";
            const currentEntries = await options.lifecycle.listCatalog();
            const currentEntry = currentEntries.find(
              (entry) =>
                entry.packageId === registered.packageId &&
                entry.packageVersion === registered.packageVersion
            );
            if (
              currentEntry === undefined ||
              currentEntry.state === "available" ||
              currentEntry.state === "install_failed"
            ) {
              appendLog(
                op,
                `Installing package ${registered.packageId}@${registered.packageVersion} (knowledge & base skills)…`
              );
              const installResult = await options.lifecycle.install(
                registered.packageId,
                actor,
                registered.packageVersion
              );
              if (!installResult.ok) {
                throw new Error(
                  `adapter install failed (${installResult.code}${
                    installResult.step === undefined
                      ? ""
                      : ` at ${installResult.step}`
                  })`
                );
              }
            } else {
              appendLog(
                op,
                `Package ${registered.packageId}@${registered.packageVersion} is already ${currentEntry.state}; skipping install step.`
              );
            }
            steps[2]!.status = "completed";
            op.progress = 85;

            activeStepIndex = 3;
            steps[3]!.status = "running";
            const refreshedEntries = await options.lifecycle.listCatalog();
            const refreshedEntry = refreshedEntries.find(
              (entry) =>
                entry.packageId === registered.packageId &&
                entry.packageVersion === registered.packageVersion
            );
            if (refreshedEntry?.state !== "enabled") {
              appendLog(
                op,
                `Enabling package ${registered.packageId}@${registered.packageVersion}…`
              );
              const enableResult = await options.lifecycle.enable(
                registered.packageId,
                actor,
                registered.packageVersion
              );
              if (!enableResult.ok) {
                throw new Error(
                  `adapter enable failed (${enableResult.code})`
                );
              }
            }
            if (setAsDefault) {
              await options.lifecycle.setDefaultVersion(
                registered.packageId,
                registered.packageVersion,
                actor
              );
            }
            steps[3]!.status = "completed";
            op.progress = 100;
            op.status = "completed";
            appendLog(
              op,
              `Adapter ${registered.packageId}@${registered.packageVersion} is ready.`
            );
          } catch (error) {
            const safeMessage =
              sanitizeOperatorError(
                error instanceof Error ? error.message : String(error)
              ) ?? "plugin installation failed";
            if (steps[activeStepIndex] !== undefined) {
              steps[activeStepIndex]!.status = "failed";
            }
            op.status = "failed";
            op.error = safeMessage;
            failedByPlugin.set(pluginId, safeMessage);
            appendLog(op, `ERROR: ${safeMessage}`);
          } finally {
            if (activeByPlugin.get(pluginId) === operationId) {
              activeByPlugin.delete(pluginId);
            }
          }
        })();

        return {
          status: 202,
          body: serializeOperation(op),
        };
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/setup/operations/:operationId`,
      handler: (context) => {
        const operationId = context.params["operationId"]!;
        const op = operations.get(operationId);
        if (op === null || op === undefined) {
          throw new HttpError(
            404,
            "not_found",
            `setup operation ${operationId} not found`
          );
        }
        return {
          status: 200,
          body: serializeOperation(op),
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/setup/memory`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const backend = body["backend"];
        if (backend !== "sqlite" && backend !== "hindsight") {
          throw new HttpError(
            400,
            "invalid_input",
            "backend must be sqlite or hindsight"
          );
        }
        const rawBudget = body["hindsightBudget"];
        const budget: HindsightBudgetSetting =
          rawBudget === undefined
            ? memoryState.hindsightBudget
            : rawBudget === "low" || rawBudget === "mid" || rawBudget === "high"
              ? rawBudget
              : (() => {
                  throw new HttpError(
                    400,
                    "invalid_input",
                    "hindsightBudget must be low, mid, or high"
                  );
                })();
        let hindsightUrl: string | undefined;
        if (backend === "hindsight") {
          hindsightUrl = requiredString(
            body["hindsightUrl"],
            "hindsightUrl"
          ).trim();
          assertHttpUrl(hindsightUrl, "hindsightUrl");
        }
        await persistMemoryConfigFile(options.config.dataDir, {
          backend,
          ...(hindsightUrl === undefined ? {} : { hindsightUrl }),
          hindsightBudget: budget,
        });
        memoryState = {
          backend,
          ...(hindsightUrl === undefined ? {} : { hindsightUrl }),
          hindsightBudget: budget,
        };
        options.onMemoryConfigChanged?.({
          backend,
          ...(backend === "hindsight" && hindsightUrl !== undefined
            ? {
                hindsight: {
                  baseUrl: hindsightUrl,
                  budget,
                  timeoutMs: options.config.hindsightTimeoutMs,
                  cacheTtlMs: options.config.hindsightCacheTtlMs,
                },
              }
            : {}),
        });
        return {
          status: 200,
          body: memoryView(),
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/setup/memory/test`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const rawUrl = requiredString(body["hindsightUrl"], "hindsightUrl").trim();
        const parsed = assertHttpUrl(rawUrl, "hindsightUrl");
        const base = parsed.toString().replace(/\/+$/, "");
        const startedAt = clock();
        try {
          const response = await fetchWithTimeout(
            fetchImpl,
            `${base}/health`,
            { method: "GET", headers: { accept: "application/json" } },
            MEMORY_TEST_TIMEOUT_MS
          );
          const latencyMs = Math.max(0, clock() - startedAt);
          if (!response.ok) {
            return {
              status: 200,
              body: {
                ok: false,
                latencyMs,
                message: `Hindsight 健康检查返回 HTTP ${response.status}`,
              },
            };
          }
          let version: string | undefined;
          const text = await response.text().catch(() => "");
          try {
            const parsedBody: unknown = JSON.parse(text);
            if (isRecord(parsedBody) && typeof parsedBody["version"] === "string") {
              version = parsedBody["version"];
            }
          } catch {
            // Non-JSON 200 health response is still healthy.
          }
          return {
            status: 200,
            body: {
              ok: true,
              latencyMs,
              message: "Hindsight 服务连接正常",
              ...(version === undefined ? {} : { version }),
            },
          };
        } catch (error) {
          const latencyMs = Math.max(0, clock() - startedAt);
          const safe =
            sanitizeOperatorError(
              error instanceof Error ? error.message : String(error)
            ) ?? "无法连接到 Hindsight 服务";
          return {
            status: 200,
            body: {
              ok: false,
              latencyMs,
              message: safe,
            },
          };
        }
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/setup/models`,
      handler: async (context) => {
        const body = objectBody(context.body);
        const baseUrl = requiredString(body["baseUrl"], "baseUrl").trim();
        const endpoint = buildModelsEndpoint(baseUrl);
        const apiKey =
          typeof body["apiKey"] === "string" && body["apiKey"].trim().length > 0
            ? body["apiKey"].trim()
            : undefined;
        const headers: Record<string, string> = { accept: "application/json" };
        if (apiKey !== undefined) {
          headers["authorization"] = `Bearer ${apiKey}`;
        }
        try {
          const response = await fetchWithTimeout(
            fetchImpl,
            endpoint,
            { method: "GET", headers },
            MODELS_TIMEOUT_MS
          );
          if (!response.ok) {
            return {
              status: 200,
              body: {
                ok: false,
                models: [],
                message: `模型列表接口返回 HTTP ${response.status}`,
              },
            };
          }
          const parsed: unknown = await response.json().catch(() => null);
          const rawList =
            isRecord(parsed) && Array.isArray(parsed["data"])
              ? parsed["data"]
              : Array.isArray(parsed)
                ? parsed
                : [];
          const models = [
            ...new Set(
              rawList
                .map((item) =>
                  typeof item === "string"
                    ? item.trim()
                    : isRecord(item) && typeof item["id"] === "string"
                      ? item["id"].trim()
                      : ""
                )
                .filter((id) => id.length > 0)
            ),
          ].sort();
          return {
            status: 200,
            body: {
              ok: true,
              models,
              ...(models.length === 0
                ? { message: "接口响应成功，但未返回可用模型 ID" }
                : {}),
            },
          };
        } catch (error) {
          const safe =
            sanitizeOperatorError(
              error instanceof Error ? error.message : String(error)
            ) ?? "获取模型列表失败";
          return {
            status: 200,
            body: {
              ok: false,
              models: [],
              message: safe,
            },
          };
        }
      },
    },
    {
      method: "GET",
      path: `${API_PREFIX}/setup/plugins/updates`,
      handler: async (context) => {
        const force = context.url.searchParams.get("force") === "true";
        const npmRegistry = context.url.searchParams.get("npmRegistry")?.trim();
        if (npmRegistry !== undefined && npmRegistry.length > 0) {
          assertHttpUrl(npmRegistry, "npmRegistry");
        }
        const catalogEntries = await options.lifecycle.listCatalog();
        const installedByPackage = new Map<string, string[]>();
        for (const entry of catalogEntries) {
          if (entry.state === "installed" || entry.state === "enabled") {
            const list = installedByPackage.get(entry.packageId) ?? [];
            list.push(entry.packageVersion);
            installedByPackage.set(entry.packageId, list);
          }
        }
        const updates = await checkCuratedPluginUpdates(
          {
            dataDir: options.config.dataDir,
            installedByPackage,
            ...(npmRegistry !== undefined && npmRegistry.length > 0
              ? { npmRegistry }
              : {}),
            force,
          },
          {
            fetch: fetchImpl,
            clock,
          }
        );
        return {
          status: 200,
          body: { updates },
        };
      },
    },
    {
      method: "POST",
      path: `${API_PREFIX}/setup/plugins/:pluginId/ignore-update`,
      handler: async (context) => {
        const pluginId = context.params["pluginId"]!;
        const plugin = CURATED_PLUGINS.find(
          (item) => item.id === pluginId || item.packageId === pluginId
        );
        if (plugin === undefined) {
          throw new HttpError(
            404,
            "plugin_not_found",
            `unknown setup plugin "${pluginId}"`
          );
        }
        const body = objectBody(context.body);
        const rawVersion = body["version"];
        if (
          rawVersion !== null &&
          rawVersion !== undefined &&
          typeof rawVersion !== "string"
        ) {
          throw new HttpError(
            400,
            "invalid_input",
            "version must be a string or null"
          );
        }
        const ignored =
          typeof rawVersion === "string" && rawVersion.trim().length > 0
            ? rawVersion.trim()
            : null;
        await setIgnoredPluginUpdate(
          options.config.dataDir,
          plugin.packageId,
          ignored
        );
        return {
          status: 200,
          body: {
            pluginId: plugin.id,
            packageId: plugin.packageId,
            ignoredVersion: ignored,
          },
        };
      },
    },
  ];
}
