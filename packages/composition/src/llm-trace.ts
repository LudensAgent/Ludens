/**
 * Operator-only LLM trace recorder.
 *
 * When a Session enables `debug.llmTrace`, its model provider is wrapped so
 * every generate() call writes the exact request and response into separate
 * files under `sessions/<sessionKey>/llm-traces/<callId>/`. Recording is
 * observability: a write failure never changes or fails the model call, and
 * disabling the switch stops future recordings without deleting history.
 *
 * Files are intentionally outside the core transcript: prompts may be large
 * and contain context that is not part of the conversation record. They are
 * read on demand by the control plane and removed with the Session.
 */

import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ModelProvider } from "@ludens/core/providers";
import type {
  ModelRequest,
  ModelResponse,
  TokenUsage,
} from "@ludens/core/protocol";

export interface LlmTraceSummary {
  /** Trace directory identity; suffixed when request ids collide. */
  readonly callId: string;

  /** Original ModelRequest.requestId, the model call id used for joins. */
  readonly requestId?: string;

  readonly at: string;
  readonly atMs: number;
  readonly model: string;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly maxOutputTokens: number;
  readonly durationMs: number;
  readonly status: "success" | "error" | "cancelled";
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly runId?: string;
  readonly turnId?: string;

  /** Provider-reported usage; absent when the call failed or omitted it. */
  readonly usage?: TokenUsage;
}

export interface LlmTraceDetail {
  readonly summary: LlmTraceSummary;
  readonly input: unknown;
  readonly output: unknown;
}

export interface LlmTraceRecorder {
  wrap(provider: ModelProvider): ModelProvider;
  list(limit?: number): Promise<readonly LlmTraceSummary[]>;
  read(callId: string): Promise<LlmTraceDetail | null>;
}

export interface LlmTraceRecorderOptions {
  readonly dataDir: string;
  readonly sessionKey: string;
  readonly clock?: () => number;
  readonly maxList?: number;
}

const CALL_ID = /^[A-Za-z0-9._-]{1,160}$/;
const DEFAULT_MAX_LIST = 200;
const MAX_MAX_LIST = 200;

function traceRoot(dataDir: string, sessionKey: string): string {
  return join(dataDir, "sessions", sessionKey, "llm-traces");
}

function safeCallId(value: unknown, fallback: () => string): string {
  return typeof value === "string" && CALL_ID.test(value) ? value : fallback();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runIdOf(request: ModelRequest): string | undefined {
  const value = request.metadata?.["runId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function turnIdOf(request: ModelRequest): string | undefined {
  const value = request.metadata?.["turnId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isTokenUsage(value: unknown): value is TokenUsage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const count = (item: unknown): boolean =>
    typeof item === "number" && Number.isInteger(item) && item >= 0;
  return (
    count(record.inputTokens) &&
    count(record.outputTokens) &&
    count(record.totalTokens) &&
    (record.cacheReadTokens === undefined ||
      count(record.cacheReadTokens)) &&
    (record.cacheMissTokens === undefined ||
      count(record.cacheMissTokens)) &&
    (record.cacheWriteTokens === undefined || count(record.cacheWriteTokens))
  );
}

function summaryOf(value: unknown): LlmTraceSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.callId !== "string" ||
    typeof record.at !== "string" ||
    typeof record.atMs !== "number" ||
    typeof record.model !== "string" ||
    typeof record.messageCount !== "number" ||
    typeof record.toolCount !== "number" ||
    typeof record.maxOutputTokens !== "number" ||
    typeof record.durationMs !== "number" ||
    (record.requestId !== undefined &&
      typeof record.requestId !== "string") ||
    (record.usage !== undefined && !isTokenUsage(record.usage)) ||
    (record.status !== "success" &&
      record.status !== "error" &&
      record.status !== "cancelled")
  ) {
    return null;
  }
  return value as LlmTraceSummary;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, path);
}

function isAlreadyExists(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

/** Claims a fresh directory so a duplicated request id cannot overwrite. */
async function claimDirectory(
  root: string,
  callId: string
): Promise<{ readonly callId: string; readonly directory: string }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? callId : `${callId}-${attempt + 1}`;
    const directory = join(root, candidate);
    try {
      await mkdir(directory, { recursive: false });
      return { callId: candidate, directory };
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }
  }
  throw new Error(`could not claim a trace directory for ${callId}`);
}

function errorCodeOf(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function createLlmTraceRecorder(
  options: LlmTraceRecorderOptions
): LlmTraceRecorder {
  if (
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0 ||
    typeof options.sessionKey !== "string" ||
    options.sessionKey.length === 0
  ) {
    throw new TypeError("llm trace requires dataDir and sessionKey");
  }
  const clock = options.clock ?? Date.now;
  const maxList = Math.min(
    MAX_MAX_LIST,
    Math.max(1, options.maxList ?? DEFAULT_MAX_LIST)
  );
  const root = traceRoot(options.dataDir, options.sessionKey);
  let fallbackCounter = 0;

  return {
    wrap(provider) {
      return {
        id: provider.id,
        ...(provider.capabilities === undefined
          ? {}
          : { capabilities: provider.capabilities }),
        async generate(request, signal) {
          const atMs = clock();
          const requested = safeCallId(
            request.requestId,
            () => `trace-${atMs}-${(fallbackCounter += 1)}`
          );
          let claimed:
            | { readonly callId: string; readonly directory: string }
            | undefined;
          try {
            await mkdir(root, { recursive: true });
            claimed = await claimDirectory(root, requested);
          } catch {
            // A trace directory failure must not affect the model call.
          }
          const callId = claimed?.callId ?? requested;
          const directory = claimed?.directory ?? join(root, callId);
          const base = {
            callId,
            requestId: requested,
            at: new Date(atMs).toISOString(),
            atMs,
            model: request.model,
            messageCount: request.messages.length,
            toolCount: request.tools.length,
            maxOutputTokens: request.maxOutputTokens,
            ...(runIdOf(request) === undefined
              ? {}
              : { runId: runIdOf(request) }),
            ...(turnIdOf(request) === undefined
              ? {}
              : { turnId: turnIdOf(request) }),
          };
          const inputPayload = {
            requestId: request.requestId,
            model: request.model,
            messages: request.messages,
            tools: request.tools,
            maxOutputTokens: request.maxOutputTokens,
            ...(request.reasoning === undefined
              ? {}
              : { reasoning: request.reasoning }),
            ...(request.metadata === undefined
              ? {}
              : { metadata: request.metadata }),
          };
          // Recording runs beside the provider call, never on its critical
          // path, and every write failure is swallowed.
          const inputWrite =
            claimed === undefined
              ? Promise.resolve()
              : writeJson(join(directory, "input.json"), inputPayload).catch(
                  () => undefined
                );
          const started = clock();
          try {
            const response: ModelResponse = await provider.generate(
              request,
              signal
            );
            await inputWrite;
            try {
              await writeJson(join(directory, "output.json"), response);
              await writeJson(join(directory, "meta.json"), {
                ...base,
                durationMs: Math.max(0, clock() - started),
                status: "success",
                ...(response.usage === undefined
                  ? {}
                  : { usage: response.usage }),
              });
            } catch {
              // See above.
            }
            return response;
          } catch (error) {
            await inputWrite;
            try {
              await writeJson(join(directory, "output.json"), {
                error: errorText(error),
              });
              const errorCode = errorCodeOf(error);
              await writeJson(join(directory, "meta.json"), {
                ...base,
                durationMs: Math.max(0, clock() - started),
                status: signal?.aborted === true ? "cancelled" : "error",
                ...(errorCode === undefined ? {} : { errorCode }),
                errorMessage: errorText(error),
              });
            } catch {
              // See above.
            }
            throw error;
          }
        },
      };
    },

    async list(limit) {
      let entries;
      try {
        entries = await readdir(root, { withFileTypes: true });
      } catch {
        return [];
      }
      const summaries: LlmTraceSummary[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const summary = summaryOf(
          await readJson(join(root, entry.name, "meta.json"))
        );
        if (summary !== null) summaries.push(summary);
      }
      summaries.sort((left, right) => right.atMs - left.atMs);
      const bounded = Math.min(
        maxList,
        Math.max(1, typeof limit === "number" ? limit : maxList)
      );
      return summaries.slice(0, bounded);
    },

    async read(callId) {
      if (typeof callId !== "string" || !CALL_ID.test(callId)) return null;
      const directory = join(root, callId);
      const summary = summaryOf(await readJson(join(directory, "meta.json")));
      if (summary === null) return null;
      const input = await readJson(join(directory, "input.json"));
      const output = await readJson(join(directory, "output.json"));
      if (input === undefined || output === undefined) return null;
      return { summary, input, output };
    },
  };
}
