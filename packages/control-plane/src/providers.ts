/**
 * Operator-managed model provider configuration.
 *
 * Provider metadata and credentials are stored apart from Agent Profiles.
 * Read views never contain the credential; only the check call uses it. A
 * provider check is a minimal model request whose usage fields are returned
 * verbatim so the operator can verify caching.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { createSerialQueue } from "@ludensagent/composition/packages/serialize";
import { ProviderError, type ReasoningEffort } from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import { createOpenAiCompatibleProvider } from "@ludensagent/core/providers";

export const PROVIDER_KINDS = ["openai-compatible", "deepseek"] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "host",
  "content-length",
  "connection",
  "cookie",
]);
const CREDENTIAL_HEADER = /(auth|api[-_]?key|token|secret|credential)/i;
const MAX_HEADERS = 32;
const MAX_HEADER_VALUE = 4_096;
const MAX_API_KEY = 8_192;
const SNAPSHOT_FORMAT = "ludens.control-plane.providers";
const SECRETS_FORMAT = "ludens.control-plane.provider-secrets";
const SNAPSHOT_VERSION = 1;

export interface ProviderConfig {
  readonly providerId: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Filled in when a request enables reasoning without an explicit effort. */
  readonly reasoningEffort?: ReasoningEffort;
  readonly createdAt: string;
  readonly revision: number;
}

export interface ProviderDraft {
  readonly providerId: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface ProviderSecret {
  readonly apiKey?: string;
}

export interface ProviderView extends ProviderConfig {
  readonly hasApiKey: boolean;
  /** Display-only mask; never the full credential. */
  readonly apiKeyMask?: string;
}

export function maskApiKey(apiKey: string): string {
  return apiKey.length <= 4 ? "••••" : `••••${apiKey.slice(-4)}`;
}

export function isOfficialOpenAiBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.toLowerCase() === "api.openai.com";
  } catch {
    return false;
  }
}

export class ProviderStoreError extends Error {
  readonly code:
    | "invalid_input"
    | "already_exists"
    | "not_found"
    | "revision_conflict"
    | "corrupt";

  constructor(code: ProviderStoreError["code"], message: string) {
    super(message);
    this.name = "ProviderStoreError";
    this.code = code;
  }
}

interface Snapshot {
  readonly format: string;
  readonly schemaVersion: number;
  readonly revision: number;
  readonly providers: Readonly<Record<string, ProviderConfig>>;
}

interface Secrets {
  readonly format: string;
  readonly schemaVersion: number;
  readonly revision: number;
  readonly secrets: Readonly<Record<string, ProviderSecret>>;
}

const EMPTY_SNAPSHOT: Snapshot = {
  format: SNAPSHOT_FORMAT,
  schemaVersion: SNAPSHOT_VERSION,
  revision: 0,
  providers: {},
};

const EMPTY_SECRETS: Secrets = {
  format: SECRETS_FORMAT,
  schemaVersion: SNAPSHOT_VERSION,
  revision: 0,
  secrets: {},
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new ProviderStoreError("invalid_input", message);
}

function validateHeaders(
  value: unknown
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value)) {
    invalid("extraHeaders must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) {
    invalid(`extraHeaders must have at most ${MAX_HEADERS} entries`);
  }
  const result: Record<string, string> = {};
  for (const [key, header] of entries) {
    const name = key.trim().toLowerCase();
    if (
      name.length === 0 ||
      RESERVED_HEADERS.has(name) ||
      CREDENTIAL_HEADER.test(name)
    ) {
      invalid(
        `extraHeaders must not set the credential or reserved header "${key}"; use apiKey`
      );
    }
    if (typeof header !== "string" || header.length > MAX_HEADER_VALUE) {
      invalid(`extraHeaders.${key} must be a string of at most ${MAX_HEADER_VALUE} characters`);
    }
    result[key] = header;
  }
  return result;
}

function validateDraft(value: unknown): ProviderDraft {
  if (!isRecord(value)) {
    invalid("provider must be an object");
  }
  const providerId = value.providerId;
  if (typeof providerId !== "string" || !PROVIDER_ID.test(providerId)) {
    invalid("providerId must match [a-z0-9][a-z0-9._-]{0,127}");
  }
  const kind = value.kind;
  if (
    typeof kind !== "string" ||
    !(PROVIDER_KINDS as readonly string[]).includes(kind)
  ) {
    invalid(`kind must be one of ${PROVIDER_KINDS.join(", ")}`);
  }
  const baseUrl = value.baseUrl;
  if (typeof baseUrl !== "string") {
    invalid("baseUrl must be a string");
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    invalid("baseUrl must be an absolute URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    invalid("baseUrl must use http or https");
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    invalid("baseUrl must not embed credentials; use apiKey");
  }
  const extraHeaders = validateHeaders(value.extraHeaders);
  const reasoningEffort = value.reasoningEffort;
  if (
    reasoningEffort !== undefined &&
    !["low", "medium", "high", "max"].includes(String(reasoningEffort))
  ) {
    invalid("reasoningEffort must be low, medium, high or max");
  }
  return {
    providerId,
    kind: kind as ProviderKind,
    baseUrl,
    ...(extraHeaders === undefined ? {} : { extraHeaders }),
    ...(reasoningEffort === undefined
      ? {}
      : { reasoningEffort: reasoningEffort as ReasoningEffort }),
  };
}

function validateSecret(value: unknown): ProviderSecret {
  if (value === undefined) {
    return {};
  }
  if (!isRecord(value)) {
    invalid("secret must be an object");
  }
  const apiKey = value.apiKey;
  if (apiKey === undefined) {
    return {};
  }
  if (typeof apiKey !== "string" || apiKey.length === 0 || apiKey.length > MAX_API_KEY) {
    invalid(`apiKey must be a non-empty string of at most ${MAX_API_KEY} characters`);
  }
  return { apiKey };
}

function parseSnapshot(value: unknown): Snapshot {
  if (!isRecord(value)) {
    throw new ProviderStoreError("corrupt", "provider state must be an object");
  }
  if (
    value.format !== SNAPSHOT_FORMAT ||
    value.schemaVersion !== SNAPSHOT_VERSION ||
    typeof value.revision !== "number" ||
    !isRecord(value.providers)
  ) {
    throw new ProviderStoreError("corrupt", "provider state has an invalid shape");
  }
  const providers: Record<string, ProviderConfig> = {};
  for (const [providerId, entry] of Object.entries(value.providers)) {
    if (
      !isRecord(entry) ||
      entry.providerId !== providerId ||
      typeof entry.createdAt !== "string" ||
      typeof entry.revision !== "number"
    ) {
      throw new ProviderStoreError("corrupt", `provider ${providerId} is invalid`);
    }
    let draft: ProviderDraft;
    try {
      draft = validateDraft(entry);
    } catch {
      throw new ProviderStoreError("corrupt", `provider ${providerId} is invalid`);
    }
    providers[providerId] = {
      ...draft,
      createdAt: entry.createdAt,
      revision: entry.revision,
    };
  }
  return {
    format: SNAPSHOT_FORMAT,
    schemaVersion: SNAPSHOT_VERSION,
    revision: value.revision,
    providers,
  };
}

function parseSecrets(value: unknown): Secrets {
  if (!isRecord(value)) {
    throw new ProviderStoreError("corrupt", "provider secrets must be an object");
  }
  if (
    value.format !== SECRETS_FORMAT ||
    value.schemaVersion !== SNAPSHOT_VERSION ||
    !isRecord(value.secrets)
  ) {
    throw new ProviderStoreError("corrupt", "provider secrets have an invalid shape");
  }
  const secrets: Record<string, ProviderSecret> = {};
  for (const [providerId, entry] of Object.entries(value.secrets)) {
    if (!isRecord(entry)) {
      throw new ProviderStoreError(
        "corrupt",
        `provider secret ${providerId} is invalid`
      );
    }
    try {
      secrets[providerId] = validateSecret(entry);
    } catch {
      throw new ProviderStoreError(
        "corrupt",
        `provider secret ${providerId} is invalid`
      );
    }
  }
  return {
    format: SECRETS_FORMAT,
    schemaVersion: SNAPSHOT_VERSION,
    revision: typeof value.revision === "number" ? value.revision : 0,
    secrets,
  };
}

export interface ProviderCheckInput {
  readonly model: string;
  readonly fetch?: typeof fetch;
}

export type ProviderCheckResult =
  | {
      readonly ok: true;
      readonly latencyMs: number;
      readonly finishReason: string;
      readonly usage?: unknown;
    }
  | {
      readonly ok: false;
      readonly latencyMs: number;
      readonly code: string;
      readonly message: string;
      readonly retryable?: boolean;
    };

export interface ProviderStore {
  open(): Promise<void>;
  list(): readonly ProviderView[];
  get(providerId: string): ProviderView | null;
  create(draft: ProviderDraft, secret?: ProviderSecret): Promise<ProviderView>;
  update(
    providerId: string,
    expectedRevision: number,
    draft: ProviderDraft,
    secret?: ProviderSecret
  ): Promise<ProviderView>;
  remove(providerId: string, expectedRevision?: number): Promise<boolean>;
  secret(providerId: string): Promise<ProviderSecret | null>;
  check(
    providerId: string,
    input: ProviderCheckInput
  ): Promise<ProviderCheckResult>;
}

export interface ProviderStoreOptions {
  readonly dataDir: string;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
}

export function createProviderStore(
  options: ProviderStoreOptions
): ProviderStore {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  const snapshotPath = join(options.dataDir, "providers.json");
  const secretsPath = join(options.dataDir, "secrets", "providers.json");
  let snapshot: Snapshot = EMPTY_SNAPSHOT;
  let secrets: Secrets = EMPTY_SECRETS;
  let opened = false;
  const { serialize } = createSerialQueue();

  const secretFor = (providerId: string): ProviderSecret | undefined =>
    secrets.secrets[providerId];

  const view = (config: ProviderConfig): ProviderView => {
    const apiKey = secretFor(config.providerId)?.apiKey;
    return {
      ...config,
      hasApiKey: apiKey !== undefined,
      ...(apiKey === undefined ? {} : { apiKeyMask: maskApiKey(apiKey) }),
    };
  };

  const writeSnapshot = async (next: Snapshot): Promise<void> => {
    await writeJsonAtomic(snapshotPath, next);
    snapshot = next;
  };

  const writeSecrets = async (next: Secrets): Promise<void> => {
    await writeJsonAtomic(secretsPath, next, { mode: 0o600 });
    secrets = next;
  };

  const requireConfig = (providerId: string): ProviderConfig => {
    const config = snapshot.providers[providerId];
    if (config === undefined) {
      throw new ProviderStoreError(
        "not_found",
        `provider ${providerId} does not exist`
      );
    }
    return config;
  };

  const readStateFile = async (path: string): Promise<unknown | undefined> => {
    try {
      return await readJsonFile(path);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new ProviderStoreError("corrupt", `${path} is not valid JSON`);
      }
      throw error;
    }
  };

  return {
    async open() {
      if (opened) {
        return;
      }
      const rawSnapshot = await readStateFile(snapshotPath);
      snapshot =
        rawSnapshot === undefined ? EMPTY_SNAPSHOT : parseSnapshot(rawSnapshot);
      const rawSecrets = await readStateFile(secretsPath);
      secrets =
        rawSecrets === undefined ? EMPTY_SECRETS : parseSecrets(rawSecrets);
      opened = true;
    },
    list() {
      return Object.values(snapshot.providers)
        .sort((left, right) =>
          left.providerId.localeCompare(right.providerId)
        )
        .map(view);
    },
    get(providerId) {
      const config = snapshot.providers[providerId];
      return config === undefined ? null : view(config);
    },
    create(draft, secret) {
      return serialize(async () => {
        const validated = validateDraft(draft);
        const validatedSecret = validateSecret(secret);
        if (snapshot.providers[validated.providerId] !== undefined) {
          throw new ProviderStoreError(
            "already_exists",
            `provider ${validated.providerId} already exists`
          );
        }
        const config: ProviderConfig = {
          ...validated,
          createdAt: new Date(clock()).toISOString(),
          revision: 1,
        };
        await writeSnapshot({
          ...snapshot,
          revision: snapshot.revision + 1,
          providers: { ...snapshot.providers, [config.providerId]: config },
        });
        if (validatedSecret.apiKey !== undefined) {
          await writeSecrets({
            ...secrets,
            revision: secrets.revision + 1,
            secrets: {
              ...secrets.secrets,
              [config.providerId]: validatedSecret,
            },
          });
        }
        return view(config);
      });
    },
    update(providerId, expectedRevision, draft, secret) {
      return serialize(async () => {
        const current = requireConfig(providerId);
        if (current.revision !== expectedRevision) {
          throw new ProviderStoreError(
            "revision_conflict",
            `provider ${providerId} is at revision ${current.revision}`
          );
        }
        const validated = validateDraft(draft);
        if (validated.providerId !== providerId) {
          invalid("providerId must not change");
        }
        const validatedSecret = validateSecret(secret);
        const next: ProviderConfig = {
          ...validated,
          createdAt: current.createdAt,
          revision: current.revision + 1,
        };
        await writeSnapshot({
          ...snapshot,
          revision: snapshot.revision + 1,
          providers: { ...snapshot.providers, [providerId]: next },
        });
        if (validatedSecret.apiKey !== undefined) {
          await writeSecrets({
            ...secrets,
            revision: secrets.revision + 1,
            secrets: {
              ...secrets.secrets,
              [providerId]: validatedSecret,
            },
          });
        }
        return view(next);
      });
    },
    remove(providerId, expectedRevision) {
      return serialize(async () => {
        const current = snapshot.providers[providerId];
        if (current === undefined) {
          return false;
        }
        if (
          expectedRevision !== undefined &&
          current.revision !== expectedRevision
        ) {
          throw new ProviderStoreError(
            "revision_conflict",
            `provider ${providerId} is at revision ${current.revision}`
          );
        }
        // Remove the credential first; a stale key must not outlive the
        // provider when the second write fails.
        if (secrets.secrets[providerId] !== undefined) {
          const nextSecrets = { ...secrets.secrets };
          delete nextSecrets[providerId];
          await writeSecrets({
            ...secrets,
            revision: secrets.revision + 1,
            secrets: nextSecrets,
          });
        }
        const providers = { ...snapshot.providers };
        delete providers[providerId];
        await writeSnapshot({
          ...snapshot,
          revision: snapshot.revision + 1,
          providers,
        });
        return true;
      });
    },
    async secret(providerId) {
      const config = snapshot.providers[providerId];
      return config === undefined
        ? null
        : (secretFor(providerId) ?? {});
    },
    async check(providerId, input) {
      const config = requireConfig(providerId);
      const secret = secretFor(providerId);
      const model = input.model.trim();
      if (model.length === 0) {
        invalid("model must be a non-empty string");
      }
      if (config.kind === "deepseek" && secret?.apiKey === undefined) {
        invalid("deepseek providers require an apiKey");
      }
      const dialect = config.kind === "deepseek" ? "deepseek" : "openai";
      const officialOpenAi =
        dialect === "openai" && isOfficialOpenAiBaseUrl(config.baseUrl);
      const provider: ModelProvider = createOpenAiCompatibleProvider({
        id: generateId("provider"),
        baseUrl: config.baseUrl,
        ...(secret?.apiKey === undefined ? {} : { apiKey: secret.apiKey }),
        ...(config.extraHeaders === undefined
          ? {}
          : { extraHeaders: { ...config.extraHeaders } }),
        ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
        reasoningDialect: dialect,
        defaultReasoning: { enabled: false },
        ...(officialOpenAi
          ? { apiMode: "responses" as const }
          : {}),
      });
      const started = clock();
      try {
        const response = await provider.generate({
          requestId: "model_check",
          model,
          messages: [
            {
              id: "msg_check",
              role: "user",
              content: "ping",
              createdAt: clock(),
            },
          ],
          tools: [],
          maxOutputTokens: officialOpenAi ? 16 : 1,
          reasoning: { enabled: false },
          metadata: { purpose: "provider_check" },
        });
        return {
          ok: true,
          latencyMs: Math.max(0, clock() - started),
          finishReason: response.finishReason,
          ...(response.usage === undefined ? {} : { usage: response.usage }),
        };
      } catch (error) {
        const latencyMs = Math.max(0, clock() - started);
        if (error instanceof ProviderError) {
          return {
            ok: false,
            latencyMs,
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          };
        }
        return {
          ok: false,
          latencyMs,
          code: "unknown",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
