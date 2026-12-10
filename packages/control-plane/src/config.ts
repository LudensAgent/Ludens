/**
 * Control-plane configuration.
 *
 * Precedence is explicit values > environment > `<dataDir>/config.json` >
 * defaults, except for the two safety switches: remote binding and disabling
 * authentication are explicit-only. The data directory can be isolated per
 * deployment profile, as in `--data ./data/local` and `--data ./data/test`.
 */

import { readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { isRecord } from "@ludensagent/control-plane/guards";

export const DEFAULT_CONTROL_HOST = "127.0.0.1";
export const DEFAULT_CONTROL_PORT = 7777;
export const DEFAULT_MAX_BODY_BYTES = 1_048_576;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 600_000;
export const DEFAULT_IDEMPOTENCY_MAX_ENTRIES = 1_000;
export const DEFAULT_AUDIT_MAX_BYTES = 5_242_880;
/**
 * The implicit generation used when a deployment does not declare one.
 * Spatial production bindings fail closed on this value; it is never a
 * substitute for an operator-declared world generation.
 */
export const DEFAULT_WORLD_GENERATION = "default";
export const DEFAULT_MEMORY_BACKEND = "sqlite" as const;
export const DEFAULT_HINDSIGHT_BUDGET = "low" as const;
export const DEFAULT_HINDSIGHT_TIMEOUT_MS = 15_000;
export const DEFAULT_HINDSIGHT_CACHE_TTL_MS = 90_000;
export const TOKEN_USAGE_BUCKET_MINUTES = [1, 5, 15, 30, 60] as const;
export type TokenUsageBucketMinutes = (typeof TOKEN_USAGE_BUCKET_MINUTES)[number];
export const DEFAULT_TOKEN_USAGE_ENABLED = true;
export const DEFAULT_TOKEN_USAGE_BUCKET_MINUTES: TokenUsageBucketMinutes = 60;

export interface TokenUsageConfig {
  readonly enabled: boolean;
  readonly bucketMinutes: TokenUsageBucketMinutes;
}

export type MemoryBackendKind = "sqlite" | "hindsight";
export type HindsightBudgetSetting = "low" | "mid" | "high";

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "localhost",
]);

export class ControlPlaneConfigError extends Error {
  readonly code: "invalid_config";

  constructor(message: string) {
    super(message);
    this.name = "ControlPlaneConfigError";
    this.code = "invalid_config";
  }
}

export interface ControlPlaneConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly allowRemote: boolean;
  readonly staticDir?: string;
  readonly tokenFile: string;
  readonly auditFile: string;
  readonly maxBodyBytes: number;
  readonly idempotencyTtlMs: number;
  readonly idempotencyMaxEntries: number;
  readonly auditMaxBytes: number;
  /**
   * Operator-declared world generation for Sessions created by this
   * deployment. Spatial production bindings reject the implicit
   * `default` value, so a deployment that exposes spatial facts must declare
   * the save/reset generation here.
   */
  readonly worldGeneration: string;
  /** When false, requests are not authenticated. Local development only. */
  readonly requireToken: boolean;
  /** Memory provider backend (`sqlite` or `hindsight`). */
  readonly memoryBackend: MemoryBackendKind;
  /** Hindsight server base HTTP(S) URL (required when `memoryBackend === "hindsight"`). */
  readonly hindsightUrl?: string;
  /** Recall budget tier passed to Hindsight (`low` | `mid` | `high`). */
  readonly hindsightBudget: HindsightBudgetSetting;
  /** Request timeout (ms) for Hindsight HTTP calls. */
  readonly hindsightTimeoutMs: number;
  /** Short-TTL recall cache window (ms) for Hindsight (`0` disables cache). */
  readonly hindsightCacheTtlMs: number;
  /** Asynchronous token bucket statistics configuration. */
  readonly tokenUsage?: TokenUsageConfig;
}

interface FileConfig {
  readonly host?: string;
  readonly port?: number;
  readonly staticDir?: string;
  readonly maxBodyBytes?: number;
  readonly idempotencyTtlMs?: number;
  readonly idempotencyMaxEntries?: number;
  readonly auditMaxBytes?: number;
  readonly worldGeneration?: string;
  readonly memoryBackend?: string;
  readonly hindsightUrl?: string;
  readonly hindsightBudget?: string;
  readonly hindsightTimeoutMs?: number;
  readonly hindsightCacheTtlMs?: number;
  readonly tokenUsage?: unknown;
}

const FILE_KEYS: ReadonlySet<string> = new Set([
  "host",
  "port",
  "staticDir",
  "maxBodyBytes",
  "idempotencyTtlMs",
  "idempotencyMaxEntries",
  "auditMaxBytes",
  "worldGeneration",
  "memoryBackend",
  "hindsightUrl",
  "hindsightBudget",
  "hindsightTimeoutMs",
  "hindsightCacheTtlMs",
  "tokenUsage",
]);

export interface LoadControlPlaneConfigInput {
  readonly dataDir: string;
  readonly host?: string;
  readonly port?: number | string;
  /** Explicit-only: never read from the config file or environment. */
  readonly allowRemote?: boolean;
  readonly staticDir?: string;
  readonly maxBodyBytes?: number | string;
  readonly idempotencyTtlMs?: number | string;
  readonly idempotencyMaxEntries?: number | string;
  readonly auditMaxBytes?: number | string;
  /** Operator-declared world generation; defaults to the implicit value. */
  readonly worldGeneration?: string;
  /** Explicit-only: local development without a token. */
  readonly requireToken?: boolean;
  readonly memoryBackend?: string;
  readonly hindsightUrl?: string;
  readonly hindsightBudget?: string;
  readonly hindsightTimeoutMs?: number | string;
  readonly hindsightCacheTtlMs?: number | string;
  readonly tokenUsage?: Partial<TokenUsageConfig>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Overrides the default `<dataDir>/config.json`. */
  readonly filePath?: string;
  /** Test seam: returns `null` when the file does not exist. */
  readonly readFile?: (path: string) => Promise<string | null>;
  readonly cwd?: string;
}

export interface LoadedControlPlaneConfig {
  readonly config: ControlPlaneConfig;
  readonly warnings: readonly string[];
}

function fail(message: string): never {
  throw new ControlPlaneConfigError(message);
}

async function defaultReadFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isMissingFileError(error)) {
      return null;
    }
    throw error;
  }
}

function parseFileConfig(text: string, path: string): FileConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(`config file ${path} is not valid JSON`);
  }
  if (!isRecord(parsed)) {
    fail(`config file ${path} must contain a JSON object`);
  }
  for (const key of Object.keys(parsed)) {
    if (!FILE_KEYS.has(key)) {
      fail(`config file ${path} has an unknown field "${key}"`);
    }
  }
  return parsed as FileConfig;
}

function integerValue(
  value: unknown,
  field: string,
  minimum: number,
  maximum: number
): number {
  const parsed =
    typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (
    typeof parsed !== "number" ||
    !Number.isSafeInteger(parsed) ||
    parsed < minimum ||
    parsed > maximum
  ) {
    return fail(
      `${field} must be an integer between ${minimum} and ${maximum}`
    );
  }
  return parsed;
}

function stringValue(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fail(`${field} must be a non-empty string`);
  }
  return value;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  name: string
): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

function absolutePath(value: string, base: string): string {
  return isAbsolute(value) ? value : resolve(base, value);
}

function limitValue(
  explicit: number | string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  envName: string,
  file: number | undefined,
  fallback: number,
  field: string,
  minimum: number,
  maximum: number
): number {
  return integerValue(
    explicit ?? envValue(env, envName) ?? file ?? fallback,
    field,
    minimum,
    maximum
  );
}

export async function loadControlPlaneConfig(
  input: LoadControlPlaneConfigInput
): Promise<LoadedControlPlaneConfig> {
  if (typeof input !== "object" || input === null) {
    fail("configuration input must be an object");
  }
  const cwd = input.cwd ?? process.cwd();
  const dataDir = absolutePath(stringValue(input.dataDir, "dataDir"), cwd);
  const filePath = input.filePath ?? join(dataDir, "config.json");
  const raw = await (input.readFile ?? defaultReadFile)(filePath);
  const file: FileConfig = raw === null ? {} : parseFileConfig(raw, filePath);
  const env = input.env ?? process.env;

  const host = stringValue(
    input.host ??
      envValue(env, "LUDENS_CONTROL_HOST") ??
      file.host ??
      DEFAULT_CONTROL_HOST,
    "host"
  );
  const port = integerValue(
    input.port ??
      envValue(env, "LUDENS_CONTROL_PORT") ??
      file.port ??
      DEFAULT_CONTROL_PORT,
    "port",
    0,
    65_535
  );
  const allowRemote = input.allowRemote ?? false;
  const requireToken = input.requireToken ?? true;
  const staticValue =
    input.staticDir ?? envValue(env, "LUDENS_CONTROL_STATIC") ?? file.staticDir;
  const maxBodyBytes = limitValue(
    input.maxBodyBytes,
    env,
    "LUDENS_CONTROL_MAX_BODY_BYTES",
    file.maxBodyBytes,
    DEFAULT_MAX_BODY_BYTES,
    "maxBodyBytes",
    1_024,
    64 * 1_024 * 1_024
  );
  const idempotencyTtlMs = limitValue(
    input.idempotencyTtlMs,
    env,
    "LUDENS_CONTROL_IDEMPOTENCY_TTL_MS",
    file.idempotencyTtlMs,
    DEFAULT_IDEMPOTENCY_TTL_MS,
    "idempotencyTtlMs",
    1_000,
    86_400_000
  );
  const idempotencyMaxEntries = limitValue(
    input.idempotencyMaxEntries,
    env,
    "LUDENS_CONTROL_IDEMPOTENCY_MAX_ENTRIES",
    file.idempotencyMaxEntries,
    DEFAULT_IDEMPOTENCY_MAX_ENTRIES,
    "idempotencyMaxEntries",
    1,
    100_000
  );
  const auditMaxBytes = limitValue(
    input.auditMaxBytes,
    env,
    "LUDENS_CONTROL_AUDIT_MAX_BYTES",
    file.auditMaxBytes,
    DEFAULT_AUDIT_MAX_BYTES,
    "auditMaxBytes",
    1_024,
    1_073_741_824
  );
  const worldGeneration = stringValue(
    input.worldGeneration ??
      envValue(env, "LUDENS_WORLD_GENERATION") ??
      file.worldGeneration ??
      DEFAULT_WORLD_GENERATION,
    "worldGeneration"
  );
  const rawMemoryBackend = stringValue(
    input.memoryBackend ??
      envValue(env, "LUDENS_MEMORY_BACKEND") ??
      file.memoryBackend ??
      DEFAULT_MEMORY_BACKEND,
    "memoryBackend"
  );
  if (rawMemoryBackend !== "sqlite" && rawMemoryBackend !== "hindsight") {
    fail('memoryBackend must be "sqlite" or "hindsight"');
  }
  const memoryBackend: MemoryBackendKind = rawMemoryBackend;
  const rawHindsightUrl =
    input.hindsightUrl ??
    envValue(env, "LUDENS_HINDSIGHT_URL") ??
    file.hindsightUrl;
  let hindsightUrl: string | undefined;
  if (rawHindsightUrl !== undefined) {
    const trimmed = stringValue(rawHindsightUrl, "hindsightUrl").trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(trimmed);
    } catch {
      fail("hindsightUrl must be a valid HTTP(S) URL");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      fail("hindsightUrl must use http or https protocol");
    }
    if (
      parsedUrl.search.length > 0 ||
      parsedUrl.hash.length > 0 ||
      parsedUrl.username.length > 0 ||
      parsedUrl.password.length > 0
    ) {
      fail(
        "hindsightUrl must not contain query parameters, fragments, or embedded credentials"
      );
    }
    hindsightUrl = parsedUrl.toString().replace(/\/+$/, "");
  }
  if (memoryBackend === "hindsight" && hindsightUrl === undefined) {
    fail(
      'hindsightUrl (or LUDENS_HINDSIGHT_URL) is required when memoryBackend is "hindsight"'
    );
  }
  const rawHindsightBudget = stringValue(
    input.hindsightBudget ??
      envValue(env, "LUDENS_HINDSIGHT_BUDGET") ??
      file.hindsightBudget ??
      DEFAULT_HINDSIGHT_BUDGET,
    "hindsightBudget"
  );
  if (
    rawHindsightBudget !== "low" &&
    rawHindsightBudget !== "mid" &&
    rawHindsightBudget !== "high"
  ) {
    fail('hindsightBudget must be "low", "mid", or "high"');
  }
  const hindsightBudget: HindsightBudgetSetting = rawHindsightBudget;
  const hindsightTimeoutMs = limitValue(
    input.hindsightTimeoutMs,
    env,
    "LUDENS_HINDSIGHT_TIMEOUT_MS",
    file.hindsightTimeoutMs,
    DEFAULT_HINDSIGHT_TIMEOUT_MS,
    "hindsightTimeoutMs",
    500,
    120_000
  );
  const hindsightCacheTtlMs = limitValue(
    input.hindsightCacheTtlMs,
    env,
    "LUDENS_HINDSIGHT_CACHE_TTL_MS",
    file.hindsightCacheTtlMs,
    DEFAULT_HINDSIGHT_CACHE_TTL_MS,
    "hindsightCacheTtlMs",
    0,
    600_000
  );
  let tokenUsageEnabled = DEFAULT_TOKEN_USAGE_ENABLED;
  let tokenUsageBucketMinutes: TokenUsageBucketMinutes =
    DEFAULT_TOKEN_USAGE_BUCKET_MINUTES;
  const applyTokenUsage = (raw: unknown): void => {
    if (raw === undefined) return;
    if (!isRecord(raw)) {
      fail("tokenUsage must be an object");
    }
    const rawEnabled = raw["enabled"];
    if (rawEnabled !== undefined) {
      if (typeof rawEnabled !== "boolean") {
        fail("tokenUsage.enabled must be a boolean");
      }
      tokenUsageEnabled = rawEnabled;
    }
    const rawMinutes = raw["bucketMinutes"];
    if (rawMinutes !== undefined) {
      if (
        typeof rawMinutes !== "number" ||
        !(TOKEN_USAGE_BUCKET_MINUTES as readonly number[]).includes(rawMinutes)
      ) {
        fail("tokenUsage.bucketMinutes must be one of 1, 5, 15, 30, 60");
      }
      tokenUsageBucketMinutes = rawMinutes as TokenUsageBucketMinutes;
    }
  };
  applyTokenUsage(file.tokenUsage);
  applyTokenUsage(input.tokenUsage);
  const tokenUsage: TokenUsageConfig = {
    enabled: tokenUsageEnabled,
    bucketMinutes: tokenUsageBucketMinutes,
  };
  if (!LOOPBACK_HOSTS.has(host) && !allowRemote) {
    fail(
      `host ${host} is not a loopback address; pass --allow-remote to bind it`
    );
  }
  const warnings: string[] = [];
  if (!LOOPBACK_HOSTS.has(host)) {
    warnings.push(
      `binding ${host}:${port}; put the control plane behind a TLS reverse proxy`
    );
  }
  if (!requireToken) {
    warnings.push(
      "token authentication is disabled; only use this on a trusted local machine"
    );
  }
  return {
    config: {
      dataDir,
      host,
      port,
      allowRemote,
      ...(staticValue === undefined
        ? {}
        : {
            staticDir: absolutePath(
              stringValue(staticValue, "staticDir"),
              cwd
            ),
          }),
      tokenFile: join(dataDir, "secrets", "console-token"),
      auditFile: join(dataDir, "deployment", "audit.jsonl"),
      maxBodyBytes,
      idempotencyTtlMs,
      idempotencyMaxEntries,
      auditMaxBytes,
      worldGeneration,
      requireToken,
      memoryBackend,
      ...(hindsightUrl === undefined ? {} : { hindsightUrl }),
      hindsightBudget,
      hindsightTimeoutMs,
      hindsightCacheTtlMs,
      tokenUsage,
    },
    warnings,
  };
}
