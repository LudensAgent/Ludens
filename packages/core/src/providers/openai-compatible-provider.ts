import {
  ProviderError,
  isProviderError,
} from "@ludensagent/core/protocol/errors.ts";
import type { ProviderErrorCode } from "@ludensagent/core/protocol/errors.ts";
import {
  isNonEmptyString,
  isReasoningEffort,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ProviderId } from "@ludensagent/core/protocol/ids.ts";
import type {
  ModelRequest,
  ReasoningRequest,
} from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import {
  fromOpenAiChatResponse,
  toOpenAiChatRequest,
} from "@ludensagent/core/providers/openai-chat-mapper.ts";
import {
  fromOpenAiResponsesResponse,
  toOpenAiResponsesRequest,
  type OpenAiServiceTier,
} from "@ludensagent/core/providers/openai-responses-mapper.ts";
import type {
  MaxTokensField,
  OpenAiCacheFields,
  ReasoningDialect,
} from "@ludensagent/core/providers/openai-chat-types.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";

export type OpenAiApiMode = "chat_completions" | "responses";
export type { OpenAiServiceTier };

const VALID_SERVICE_TIERS: ReadonlySet<string> = new Set([
  "auto",
  "default",
  "flex",
  "priority",
]);

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_DECODE_TOKENS_PER_SEC = 140;
const DEFAULT_TIMEOUT_HEADROOM_MS = 15_000;
const MAX_DEFAULT_TIMEOUT_MS = 180_000;
const MAX_ERROR_MESSAGE_LENGTH = 512;

function resolveRequestTimeoutMs(
  requestTimeoutMs: number | undefined,
  providerTimeoutMs: number | undefined,
  maxOutputTokens: number
): number {
  if (requestTimeoutMs !== undefined) {
    return requestTimeoutMs;
  }
  if (providerTimeoutMs !== undefined) {
    return providerTimeoutMs;
  }
  const scaled =
    Math.ceil(maxOutputTokens / DEFAULT_TIMEOUT_DECODE_TOKENS_PER_SEC) * 1_000 +
    DEFAULT_TIMEOUT_HEADROOM_MS;
  return Math.min(
    MAX_DEFAULT_TIMEOUT_MS,
    Math.max(DEFAULT_TIMEOUT_MS, scaled)
  );
}

export interface OpenAiPromptCacheOptions {
  /** Send `prompt_cache_key` derived from session, model, and thinking mode. */
  key?: boolean;

  /** Send `user` derived from the session id. */
  user?: boolean;
}

export interface OpenAiCompatibleProviderOptions {
  /** Provider identity used by the registry and response metadata. */
  id: ProviderId;

  /** Base URL, for example https://api.deepseek.com or https://api.openai.com/v1. */
  baseUrl: string;

  /** Optional. When omitted, no Authorization header is sent. */
  apiKey?: string;

  /**
   * Request timeout in ms. Must be positive.
   * When omitted, defaults to 60000 ms and scales up to 180000 ms for large
   * `maxOutputTokens` requests so long completions return `finishReason="length"`
   * instead of failing on a premature transport timeout.
   */
  timeoutMs?: number;

  /** Injected for tests. Default: globalThis.fetch. */
  fetch?: typeof fetch;

  /** Additional headers. Reserved headers are rejected. */
  extraHeaders?: Record<string, string>;

  /**
   * Reasoning used when ModelRequest.reasoning is omitted.
   * Defaults to null, which omits reasoning fields and lets the endpoint decide.
   */
  defaultReasoning?: ReasoningRequest | null;

  /**
   * Wire dialect for reasoning fields.
   * "openai" sends only reasoning_effort; "deepseek" also sends thinking.
   * Defaults to "openai".
   */
  reasoningDialect?: ReasoningDialect;

  /**
   * Optional provider cache hints. Both default to disabled because not every
   * OpenAI-compatible endpoint accepts these fields.
   */
  promptCache?: OpenAiPromptCacheOptions;

  /**
   * Wire field name for the output token cap.
   * Defaults to "max_tokens"; OpenAI's official GPT-5+/o-series models require
   * "max_completion_tokens".
   */
  maxTokensField?: MaxTokensField;

  /**
   * OpenAI wire endpoint to target. Defaults to "chat_completions".
   * "responses" targets `/responses`, required by official OpenAI GPT-5.5+
   * models when combining function tools with reasoning_effort.
   */
  apiMode?: OpenAiApiMode;

  /**
   * Optional OpenAI Responses API `service_tier` (e.g. "flex" for 50% off).
   * When set to "flex", HTTP 429/503 capacity errors or HTTP 400 unsupported
   * `service_tier` errors automatically retry once on the default tier.
   */
  serviceTier?: OpenAiServiceTier;
}

interface StatusMapping {
  code: ProviderErrorCode;
  retryable: boolean;
}

function configurationError(
  message: string,
  providerId?: ProviderId
): ProviderError {
  return new ProviderError({
    code: "configuration",
    message,
    retryable: false,
    providerId,
  });
}

function validateOptions(
  options: OpenAiCompatibleProviderOptions,
  fetchImpl: typeof fetch
): void {
  if (!isNonEmptyString(options.id)) {
    throw configurationError("Provider id must be a non-empty string");
  }
  if (!isNonEmptyString(options.baseUrl)) {
    throw configurationError(
      "Provider baseUrl must be a non-empty string",
      options.id
    );
  }
  if (
    options.apiKey !== undefined &&
    !isNonEmptyString(options.apiKey)
  ) {
    throw configurationError(
      "Provider apiKey must be a non-empty string when provided",
      options.id
    );
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw configurationError(
      "Provider timeoutMs must be a positive number",
      options.id
    );
  }
  if (typeof fetchImpl !== "function") {
    throw configurationError(
      "A fetch implementation is required",
      options.id
    );
  }
  if (
    options.reasoningDialect !== undefined &&
    options.reasoningDialect !== "openai" &&
    options.reasoningDialect !== "deepseek"
  ) {
    throw configurationError(
      "reasoningDialect must be openai or deepseek",
      options.id
    );
  }
  if (
    options.maxTokensField !== undefined &&
    options.maxTokensField !== "max_tokens" &&
    options.maxTokensField !== "max_completion_tokens"
  ) {
    throw configurationError(
      "maxTokensField must be max_tokens or max_completion_tokens",
      options.id
    );
  }
  if (
    options.apiMode !== undefined &&
    options.apiMode !== "chat_completions" &&
    options.apiMode !== "responses"
  ) {
    throw configurationError(
      "apiMode must be chat_completions or responses",
      options.id
    );
  }
  if (
    options.apiMode === "responses" &&
    options.reasoningDialect === "deepseek"
  ) {
    throw configurationError(
      "apiMode responses is not supported with the deepseek dialect",
      options.id
    );
  }
  if (options.serviceTier !== undefined) {
    if (!VALID_SERVICE_TIERS.has(options.serviceTier)) {
      throw configurationError(
        "serviceTier must be auto, default, flex, or priority",
        options.id
      );
    }
    if ((options.apiMode ?? "chat_completions") !== "responses") {
      throw configurationError(
        "serviceTier is only supported when apiMode is responses",
        options.id
      );
    }
  }
  if (options.promptCache !== undefined) {
    if (
      !isRecord(options.promptCache) ||
      (options.promptCache.key !== undefined &&
        typeof options.promptCache.key !== "boolean") ||
      (options.promptCache.user !== undefined &&
        typeof options.promptCache.user !== "boolean")
    ) {
      throw configurationError(
        "promptCache.key and promptCache.user must be booleans",
        options.id
      );
    }
  }
  if (
    options.defaultReasoning !== undefined &&
    options.defaultReasoning !== null
  ) {
    if (
      !isRecord(options.defaultReasoning) ||
      typeof options.defaultReasoning.enabled !== "boolean"
    ) {
      throw configurationError(
        "defaultReasoning.enabled must be a boolean",
        options.id
      );
    }
    if (
      options.defaultReasoning.effort !== undefined &&
      !isReasoningEffort(options.defaultReasoning.effort)
    ) {
      throw configurationError(
        "defaultReasoning.effort must be low, medium, high, or max",
        options.id
      );
    }
    if (
      options.defaultReasoning.enabled === false &&
      options.defaultReasoning.effort !== undefined
    ) {
      throw configurationError(
        "defaultReasoning.effort requires enabled to be true",
        options.id
      );
    }
    if ((options.reasoningDialect ?? "openai") === "openai") {
      if (
        options.defaultReasoning.enabled &&
        options.defaultReasoning.effort === undefined
      ) {
        throw configurationError(
          "defaultReasoning.effort is required when enabled for the openai dialect",
          options.id
        );
      }
      if (options.defaultReasoning.effort === "max") {
        throw configurationError(
          "defaultReasoning.effort max is only supported by the deepseek dialect",
          options.id
        );
      }
    }
  }

  const extraHeaders = options.extraHeaders ?? {};
  if (!isRecord(extraHeaders)) {
    throw configurationError("extraHeaders must be an object", options.id);
  }

  for (const [key, value] of Object.entries(extraHeaders)) {
    if (typeof value !== "string") {
      throw configurationError(
        `extraHeaders.${key} must be a string`,
        options.id
      );
    }
    const normalizedKey = key.toLowerCase();
    if (normalizedKey === "content-type") {
      throw configurationError(
        "extraHeaders must not override Content-Type",
        options.id
      );
    }
    if (
      normalizedKey === "authorization" &&
      options.apiKey !== undefined
    ) {
      throw configurationError(
        "extraHeaders.Authorization conflicts with apiKey",
        options.id
      );
    }
  }
}

function buildHeaders(
  apiKey: string | undefined,
  extraHeaders: Record<string, string>
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };

  if (apiKey !== undefined) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  for (const [key, value] of Object.entries(extraHeaders)) {
    headers[key] = value;
  }

  return headers;
}

function statusMapping(statusCode: number): StatusMapping {
  switch (statusCode) {
    case 400:
      return { code: "invalid_request", retryable: false };
    case 401:
    case 403:
      return { code: "auth", retryable: false };
    case 404:
      return { code: "invalid_request", retryable: false };
    case 429:
      return { code: "rate_limited", retryable: true };
    case 500:
    case 502:
    case 503:
    case 504:
      return { code: "server", retryable: true };
    default:
      return { code: "server", retryable: false };
  }
}

function truncate(value: string): string {
  return value.length > MAX_ERROR_MESSAGE_LENGTH
    ? value.slice(0, MAX_ERROR_MESSAGE_LENGTH)
    : value;
}

function extractErrorMessage(bodyText: string): string | undefined {
  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
        return truncate(parsed.error.message);
      }
      if (typeof parsed.message === "string") {
        return truncate(parsed.message);
      }
    }
  } catch {
    // Fall through to the raw body.
  }

  return truncate(trimmed);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }

  const date = Date.parse(trimmed);
  if (Number.isFinite(date)) {
    return Math.max(0, date - Date.now());
  }

  return undefined;
}

function mapHttpError(
  response: Response,
  bodyText: string,
  providerId: ProviderId
): ProviderError {
  const statusCode = response.status;
  const mapping = statusMapping(statusCode);
  const message =
    extractErrorMessage(bodyText) ?? `Provider request failed with HTTP ${statusCode}`;

  return new ProviderError({
    code: mapping.code,
    message,
    retryable: mapping.retryable,
    statusCode,
    requestId: response.headers.get("x-request-id") ?? undefined,
    providerId,
    retryAfterMs:
      statusCode === 429 || statusCode === 503
        ? parseRetryAfter(response.headers.get("retry-after"))
        : undefined,
  });
}

function abortedError(
  providerId: ProviderId,
  message: string,
  cause?: unknown
): ProviderError {
  return new ProviderError({
    code: "aborted",
    message,
    retryable: false,
    providerId,
    cause,
  });
}

function timeoutError(
  providerId: ProviderId,
  timeoutMs: number,
  cause?: unknown
): ProviderError {
  return new ProviderError({
    code: "timeout",
    message: `Model request timed out after ${timeoutMs} ms`,
    retryable: false,
    providerId,
    cause,
  });
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function mapRequestError(
  error: unknown,
  providerId: ProviderId,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal
): ProviderError {
  if (isProviderError(error)) {
    return error;
  }

  if (callerSignal?.aborted) {
    return abortedError(providerId, "Model request was aborted", error);
  }

  if (timeoutSignal.aborted) {
    return timeoutError(providerId, timeoutMs, error);
  }

  if (isAbortError(error)) {
    return abortedError(providerId, "Model request was aborted", error);
  }

  return new ProviderError({
    code: "network",
    message: "Model request failed",
    retryable: true,
    providerId,
    cause: error,
  });
}

function promptCacheFields(
  request: ModelRequest,
  options: OpenAiCompatibleProviderOptions
): OpenAiCacheFields | undefined {
  const cache = options.promptCache;
  if (cache === undefined) {
    return undefined;
  }
  const sessionId = request.metadata?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    return undefined;
  }
  // Match the mapper: an omitted request reasoning falls back to the
  // provider default, so the key must describe the mode actually sent.
  const reasoning = request.reasoning ?? options.defaultReasoning;
  const mode =
    reasoning !== undefined && reasoning !== null && reasoning.enabled
      ? "thinking"
      : "plain";
  return {
    ...(cache.key === true
      ? { promptCacheKey: `${sessionId}:${request.model}:${mode}` }
      : {}),
    ...(cache.user === true ? { user: sessionId } : {}),
  };
}

export function createOpenAiCompatibleProvider(
  options: OpenAiCompatibleProviderOptions
): ModelProvider {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  validateOptions(options, fetchImpl);

  const id = options.id;
  const apiKey = options.apiKey;
  const configuredTimeoutMs = options.timeoutMs;
  const apiMode: OpenAiApiMode = options.apiMode ?? "chat_completions";
  const configuredServiceTier = options.serviceTier;
  const unsupportedFlexModels = new Set<string>();
  const endpoint = `${options.baseUrl.replace(/\/+$/, "")}/${
    apiMode === "responses" ? "responses" : "chat/completions"
  }`;
  const headers = buildHeaders(apiKey, options.extraHeaders ?? {});

  return {
    id,
    capabilities: {
      promptCacheKey: options.promptCache?.key === true,
      user: options.promptCache?.user === true,
    },

    async generate(request: ModelRequest, signal?: AbortSignal) {
      validateModelRequest(request);

      const cache = promptCacheFields(request, options);
      const tryFlex =
        apiMode === "responses" &&
        configuredServiceTier === "flex" &&
        !unsupportedFlexModels.has(request.model);
      const effectiveServiceTier = tryFlex
        ? "flex"
        : configuredServiceTier === "flex"
          ? undefined
          : configuredServiceTier;
      const body =
        apiMode === "responses"
          ? toOpenAiResponsesRequest(
              request,
              options.defaultReasoning,
              cache,
              effectiveServiceTier
            )
          : toOpenAiChatRequest(
              request,
              options.defaultReasoning,
              options.reasoningDialect ?? "openai",
              cache,
              options.maxTokensField ?? "max_tokens"
            );

      if (signal?.aborted) {
        throw abortedError(
          id,
          "Model request was aborted before it started"
        );
      }

      const requestTimeoutMs = resolveRequestTimeoutMs(
        request.timeoutMs,
        configuredTimeoutMs,
        request.maxOutputTokens
      );
      const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
      const combinedSignal =
        signal === undefined
          ? timeoutSignal
          : AbortSignal.any([signal, timeoutSignal]);
      const startedAt = Date.now();

      try {
        let response = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: combinedSignal,
        });
        let flexFallbackFrom: number | undefined;

        if (!response.ok) {
          const bodyText = await response.text();
          const flexUnsupportedModel =
            tryFlex &&
            response.status === 400 &&
            /service_tier/i.test(bodyText);
          const flexCapacityRetry =
            tryFlex && (response.status === 429 || response.status === 503);

          if (flexUnsupportedModel || flexCapacityRetry) {
            if (flexUnsupportedModel) {
              unsupportedFlexModels.add(request.model);
            }
            flexFallbackFrom = response.status;
            const fallbackBody = toOpenAiResponsesRequest(
              request,
              options.defaultReasoning,
              cache,
              undefined
            );
            response = await fetchImpl(endpoint, {
              method: "POST",
              headers,
              body: JSON.stringify(fallbackBody),
              signal: combinedSignal,
            });
            if (!response.ok) {
              const fallbackText = await response.text();
              throw mapHttpError(response, fallbackText, id);
            }
          } else {
            throw mapHttpError(response, bodyText, id);
          }
        }

        let parsed: unknown;
        try {
          parsed = await response.json();
        } catch (error) {
          if (signal?.aborted) {
            throw abortedError(
              id,
              "Model request was aborted while reading the response body",
              error
            );
          }
          if (timeoutSignal.aborted) {
            throw timeoutError(id, requestTimeoutMs, error);
          }
          throw new ProviderError({
            code: "protocol",
            message: "Provider returned invalid JSON",
            retryable: false,
            providerId: id,
            cause: error,
          });
        }

        const responseContext = {
          providerId: id,
          latencyMs: Date.now() - startedAt,
          responseRequestId:
            response.headers.get("x-request-id") ?? undefined,
        };
        const mapped =
          apiMode === "responses"
            ? fromOpenAiResponsesResponse(parsed, request, responseContext)
            : fromOpenAiChatResponse(parsed, request, responseContext);
        if (flexFallbackFrom !== undefined) {
          return {
            ...mapped,
            metadata: {
              ...mapped.metadata,
              extensions: {
                ...mapped.metadata.extensions,
                flexFallbackFrom,
              },
            },
          };
        }
        return mapped;
      } catch (error) {
        throw mapRequestError(
          error,
          id,
          requestTimeoutMs,
          signal,
          timeoutSignal
        );
      }
    },
  };
}
