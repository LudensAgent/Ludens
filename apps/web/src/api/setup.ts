/**
 * Typed REST helpers for the local Visual Setup Wizard (`#/setup`).
 *
 * Kept separate from the core `ApiClient` so plain control-plane deployments
 * that do not mount `/api/v1/setup/*` degrade gracefully (returning
 * `available: false`) without affecting existing console views or tests.
 */

import type { PluginUpdateInfoView } from "@ludensagent/control-plane/api-types";
import { ApiError } from "@ludensagent/web/api/client";
import { API_PREFIX } from "@ludensagent/web/api/contract";
import { tr } from "@ludensagent/web/i18n";

export type SetupPluginStatus =
  | "not_installed"
  | "installing"
  | "installed"
  | "enabled"
  | "failed";

export interface SetupPluginView {
  readonly id: string;
  readonly packageId: string;
  readonly npmPackage?: string;
  readonly companionPackage?: string;
  readonly title: string;
  readonly subtitle: string;
  readonly description: string;
  readonly recommended?: boolean;
  readonly builtIn?: boolean;
  readonly status: SetupPluginStatus;
  readonly installedVersion?: string;
  readonly sourceKind?: "npm" | "local" | "builtin";
  readonly localPath?: string;
  readonly error?: string;
}

export interface SetupMemoryConfigView {
  readonly backend: "sqlite" | "hindsight";
  readonly hindsightUrl?: string;
  readonly hindsightBudget?: "low" | "mid" | "high";
  readonly sqliteNote: string;
}

export interface SetupEnvironmentView {
  readonly nodeVersion: string;
  readonly platform: string;
  readonly dataDir: string;
  readonly pluginsDir: string;
  readonly listenUrl: string;
}

export interface SetupStatusView {
  readonly available: boolean;
  readonly configured?: boolean;
  readonly mockMode?: boolean;
  readonly environment: SetupEnvironmentView;
  readonly plugins: readonly SetupPluginView[];
  readonly memory: SetupMemoryConfigView;
  readonly summary: {
    readonly enabledAdapterCount: number;
    readonly providerCount: number;
    readonly profileCount: number;
    readonly sessionCount: number;
  };
}

export type SetupStepStatus = "pending" | "running" | "completed" | "failed";

export interface SetupOperationStepView {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly status: SetupStepStatus;
}

export interface SetupOperationView {
  readonly operationId: string;
  readonly pluginId: string;
  readonly status: "running" | "completed" | "failed";
  readonly progress: number;
  readonly steps: readonly SetupOperationStepView[];
  readonly logs: readonly string[];
  readonly error?: string;
}

export interface SetupInstallPluginRequest {
  readonly pluginId: string;
  readonly source: "npm" | "local" | "builtin";
  readonly version?: string;
  readonly setAsDefault?: boolean;
  readonly localPath?: string;
  readonly npmRegistry?: string;
}

export interface SetupMemoryUpdateRequest {
  readonly backend: "sqlite" | "hindsight";
  readonly hindsightUrl?: string;
  readonly hindsightBudget?: "low" | "mid" | "high";
}

export interface SetupMemoryTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly message: string;
  readonly version?: string;
}

export interface SetupProviderModelsRequest {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly kind?: "openai-compatible" | "deepseek";
}

export interface SetupProviderModelsResult {
  readonly ok: boolean;
  readonly models: readonly string[];
  readonly message?: string;
}

function defaultSetupIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `setup-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function authHeaders(
  method: "GET" | "POST",
  token: string | null,
  hasBody: boolean
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (token !== null && token.length > 0) {
    headers.authorization = `Bearer ${token}`;
  }
  if (hasBody) {
    headers["content-type"] = "application/json";
  }
  if (method === "POST") {
    headers["Idempotency-Key"] = defaultSetupIdempotencyKey();
  }
  return headers;
}

async function setupFetch<T>(
  method: "GET" | "POST",
  path: string,
  options: {
    readonly token: string | null;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  }
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${API_PREFIX}${path}`, {
      method,
      headers: authHeaders(method, options.token, options.body !== undefined),
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiError(
      0,
      "network_error",
      error instanceof Error ? error.message : String(error)
    );
  }

  const text = await response.text();
  let parsed: unknown;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ApiError(response.status, "invalid_response", tr("向导接口返回了无效 JSON", "Setup API returned invalid JSON"));
    }
  }

  if (!response.ok) {
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "object" &&
      (parsed as { error?: unknown }).error !== null
    ) {
      const err = (parsed as { error: { code?: unknown; message?: unknown } }).error;
      throw new ApiError(
        response.status,
        typeof err.code === "string" ? err.code : "setup_error",
        typeof err.message === "string" ? err.message : tr(`请求失败 (${response.status})`, `Request failed (${response.status})`)
      );
    }
    throw new ApiError(
      response.status,
      response.status === 404 ? "setup_unavailable" : "setup_error",
      tr(`请求失败 (${response.status})`, `Request failed (${response.status})`)
    );
  }

  return parsed as T;
}

export async function fetchSetupStatus(
  token: string | null,
  signal?: AbortSignal
): Promise<SetupStatusView | null> {
  try {
    return await setupFetch<SetupStatusView>("GET", "/setup/status", { token, signal });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

export function startSetupPluginInstall(
  token: string | null,
  request: SetupInstallPluginRequest
): Promise<SetupOperationView> {
  return setupFetch<SetupOperationView>("POST", "/setup/plugins/install", {
    token,
    body: request,
  });
}

export function fetchSetupOperation(
  token: string | null,
  operationId: string,
  signal?: AbortSignal
): Promise<SetupOperationView> {
  return setupFetch<SetupOperationView>(
    "GET",
    `/setup/operations/${encodeURIComponent(operationId)}`,
    { token, signal }
  );
}

export function updateSetupMemory(
  token: string | null,
  request: SetupMemoryUpdateRequest
): Promise<SetupMemoryConfigView> {
  return setupFetch<SetupMemoryConfigView>("POST", "/setup/memory", {
    token,
    body: request,
  });
}

export function testSetupMemory(
  token: string | null,
  url: string
): Promise<SetupMemoryTestResult> {
  return setupFetch<SetupMemoryTestResult>("POST", "/setup/memory/test", {
    token,
    body: { hindsightUrl: url },
  });
}

export function fetchSetupProviderModels(
  token: string | null,
  request: SetupProviderModelsRequest
): Promise<SetupProviderModelsResult> {
  return setupFetch<SetupProviderModelsResult>("POST", "/setup/models", {
    token,
    body: request,
  });
}

export function resetSetupMock(token: string | null): Promise<SetupStatusView> {
  return setupFetch<SetupStatusView>("POST", "/setup/mock/reset", {
    token,
    body: {},
  });
}

export async function fetchPluginUpdates(
  token: string | null,
  options?: {
    readonly force?: boolean;
    readonly npmRegistry?: string;
    readonly signal?: AbortSignal;
  }
): Promise<readonly PluginUpdateInfoView[]> {
  const params = new URLSearchParams();
  if (options?.force === true) params.set("force", "true");
  if (options?.npmRegistry !== undefined && options.npmRegistry.trim().length > 0) {
    params.set("npmRegistry", options.npmRegistry.trim());
  }
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  try {
    const res = await setupFetch<{ readonly updates: readonly PluginUpdateInfoView[] }>(
      "GET",
      `/setup/plugins/updates${suffix}`,
      { token, signal: options?.signal }
    );
    return Array.isArray(res?.updates) ? res.updates : [];
  } catch {
    return [];
  }
}

export function ignorePluginUpdate(
  token: string | null,
  pluginId: string,
  version: string | null
): Promise<{
  readonly pluginId: string;
  readonly packageId: string;
  readonly ignoredVersion: string | null;
}> {
  return setupFetch("POST", `/setup/plugins/${encodeURIComponent(pluginId)}/ignore-update`, {
    token,
    body: { version },
  });
}
