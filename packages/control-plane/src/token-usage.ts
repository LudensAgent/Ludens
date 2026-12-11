/**
 * Asynchronous, off-main-thread Token Bucket Statistics store.
 *
 * Captures lightweight token counters from Session `model:before` / `model:after`
 * observer events in O(1) memory on the main thread, coalesces deltas per
 * `(sessionKey, bucketStartMs, bucketMinutes, providerId, model)`, and flushes
 * them asynchronously to `<dataDir>/deployment/token-usage.sqlite` inside a
 * dedicated `node:worker_threads` worker so Session execution is never blocked.
 *
 * Pure observability: write errors never propagate to Session runtimes.
 */

import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { SessionObserverEvent } from "@ludensagent/composition/session-runtime";
import type {
  TokenUsageBucketMinutesView,
  TokenUsageQueryResponse,
  TokenUsageSettingsView,
} from "@ludensagent/control-plane/api-types";
import {
  DEFAULT_TOKEN_USAGE_BUCKET_MINUTES,
  DEFAULT_TOKEN_USAGE_ENABLED,
} from "@ludensagent/control-plane/config";
import type {
  TokenUsageDelta,
  TokenUsageWorkerQueryInput,
  TokenUsageWorkerQueryResult,
  TokenUsageWorkerReply,
  TokenUsageWorkerRequest,
} from "@ludensagent/control-plane/token-usage-worker";

const SESSION_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_FLUSH_INTERVAL_MS = 3_000;
const MAX_DEDUP_KEYS = 2_048;
const MAX_PENDING_BEFORE_METADATA = 256;
const WORKER_TIMEOUT_MS = 10_000;

export interface TokenUsageStoreOptions {
  readonly dataDir: string;
  readonly enabled?: boolean;
  readonly bucketMinutes?: TokenUsageBucketMinutesView;
  readonly flushIntervalMs?: number;
  /** Optional provider lookup for Session metadata when hook payload omits providerId. */
  readonly resolveProviderId?: (sessionKey: string) => string | undefined;
}

export interface TokenUsageObserveInput {
  readonly sessionKey: string;
  readonly coreSessionId?: string;
  readonly event: SessionObserverEvent;
}

export interface TokenUsageQueryInput {
  readonly scope?: "all" | "session";
  readonly sessionKey?: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly granularityMinutes?: TokenUsageBucketMinutesView;
}

export interface TokenUsageStore {
  getSettings(): TokenUsageSettingsView;
  updateSettings(patch: Partial<TokenUsageSettingsView>): Promise<TokenUsageSettingsView>;
  recordObserverEvent(input: TokenUsageObserveInput): void;
  query(input?: TokenUsageQueryInput): Promise<TokenUsageQueryResponse>;
  clear(sessionKey?: string): Promise<{ readonly deleted: number }>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

interface MutableDelta {
  readonly sessionKey: string;
  readonly bucketStartMs: number;
  readonly bucketMinutes: TokenUsageBucketMinutesView;
  readonly providerId: string;
  readonly model: string;
  callCount: number;
  errorCount: number;
  inputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalDurationMs: number;
  updatedAtMs: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function alignBucketStart(atMs: number, bucketMinutes: number): number {
  const bucketMs = bucketMinutes * 60_000;
  return Math.floor(atMs / bucketMs) * bucketMs;
}

function deltaKey(d: {
  readonly sessionKey: string;
  readonly bucketStartMs: number;
  readonly bucketMinutes: number;
  readonly providerId: string;
  readonly model: string;
}): string {
  return `${d.sessionKey}\0${d.bucketStartMs}\0${d.bucketMinutes}\0${d.providerId}\0${d.model}`;
}

export function createTokenUsageStore(
  options: TokenUsageStoreOptions
): TokenUsageStore {
  if (typeof options.dataDir !== "string" || options.dataDir.trim().length === 0) {
    throw new TypeError("token usage store requires a non-empty dataDir");
  }
  const dbPath = join(options.dataDir, "deployment", "token-usage.sqlite");
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;

  let enabled = options.enabled ?? DEFAULT_TOKEN_USAGE_ENABLED;
  let bucketMinutes: TokenUsageBucketMinutesView =
    options.bucketMinutes ?? DEFAULT_TOKEN_USAGE_BUCKET_MINUTES;
  let closed = false;

  const pendingDeltas = new Map<string, MutableDelta>();
  const seenOps = new Set<string>();
  const beforeMeta = new Map<
    string,
    { readonly model?: string; readonly providerId?: string }
  >();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  let activeFlush: Promise<void> = Promise.resolve();

  let worker: Worker | undefined;
  let nextRequestId = 1;
  const inflight = new Map<
    number,
    {
      readonly resolve: (reply: TokenUsageWorkerReply) => void;
      readonly reject: (error: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const rejectAllInflight = (reason: Error): void => {
    for (const [id, entry] of inflight.entries()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      inflight.delete(id);
    }
  };

  const ensureWorker = (): Worker => {
    if (worker !== undefined) {
      return worker;
    }
    const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const workerUrl = new URL(`./token-usage-worker${workerExt}`, import.meta.url);
    const created = new Worker(workerUrl, {
      workerData: { dbPath },
    });
    created.unref();
    created.on("message", (reply: TokenUsageWorkerReply) => {
      const pending = inflight.get(reply.id);
      if (pending === undefined) return;
      clearTimeout(pending.timer);
      inflight.delete(reply.id);
      pending.resolve(reply);
    });
    created.on("error", (error) => {
      worker = undefined;
      rejectAllInflight(
        error instanceof Error ? error : new Error(String(error))
      );
    });
    created.on("exit", (code) => {
      if (worker === created) {
        worker = undefined;
      }
      if (inflight.size > 0) {
        rejectAllInflight(
          new Error(`token usage worker exited unexpectedly (code ${code})`)
        );
      }
    });
    worker = created;
    return created;
  };

  const sendWorker = (
    payload:
      | { readonly kind: "upsert"; readonly deltas: readonly TokenUsageDelta[] }
      | { readonly kind: "query"; readonly input: TokenUsageWorkerQueryInput }
      | { readonly kind: "clear"; readonly sessionKey?: string }
      | { readonly kind: "close" }
  ): Promise<TokenUsageWorkerReply> => {
    const target = ensureWorker();
    const id = nextRequestId++;
    return new Promise<TokenUsageWorkerReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        inflight.delete(id);
        reject(new Error(`token usage worker request "${payload.kind}" timed out`));
      }, WORKER_TIMEOUT_MS);
      timer.unref?.();
      inflight.set(id, { resolve, reject, timer });
      const request: TokenUsageWorkerRequest = { id, ...payload };
      target.postMessage(request);
    });
  };

  const rememberSeenOp = (key: string): boolean => {
    if (seenOps.has(key)) return false;
    seenOps.add(key);
    if (seenOps.size > MAX_DEDUP_KEYS) {
      const oldest = seenOps.values().next().value;
      if (oldest !== undefined) seenOps.delete(oldest);
    }
    return true;
  };

  const flushNow = (): Promise<void> => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer);
      flushTimer = undefined;
    }
    if (pendingDeltas.size === 0) {
      return activeFlush;
    }
    const batch: TokenUsageDelta[] = [...pendingDeltas.values()].map((entry) => ({
      ...entry,
    }));
    pendingDeltas.clear();

    const run = activeFlush.then(async () => {
      try {
        const reply = await sendWorker({ kind: "upsert", deltas: batch });
        if (!reply.ok) {
          // Pure observability: never throw into Session runtime.
          return;
        }
      } catch {
        // Pure observability: swallow background persistence errors.
      }
    });
    activeFlush = run;
    return run;
  };

  const scheduleFlush = (): void => {
    if (closed || flushTimer !== undefined) return;
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      void flushNow();
    }, flushIntervalMs);
    flushTimer.unref?.();
  };

  const accumulateDelta = (input: TokenUsageDelta): void => {
    const key = deltaKey(input);
    const existing = pendingDeltas.get(key);
    if (existing !== undefined) {
      existing.callCount += input.callCount;
      existing.errorCount += input.errorCount;
      existing.inputTokens += input.inputTokens;
      existing.cacheHitTokens += input.cacheHitTokens;
      existing.cacheMissTokens += input.cacheMissTokens;
      existing.outputTokens += input.outputTokens;
      existing.reasoningTokens += input.reasoningTokens;
      existing.totalDurationMs += input.totalDurationMs;
      existing.updatedAtMs = Math.max(existing.updatedAtMs, input.updatedAtMs);
    } else {
      pendingDeltas.set(key, { ...input });
    }
    scheduleFlush();
  };

  return {
    getSettings() {
      return { enabled, bucketMinutes };
    },

    async updateSettings(patch) {
      if (patch.enabled === false && enabled) {
        await flushNow();
      }
      if (typeof patch.enabled === "boolean") {
        enabled = patch.enabled;
      }
      if (patch.bucketMinutes !== undefined) {
        bucketMinutes = patch.bucketMinutes;
      }
      return { enabled, bucketMinutes };
    },

    recordObserverEvent({ sessionKey, coreSessionId, event }) {
      if (
        closed ||
        !enabled ||
        !SESSION_KEY_RE.test(sessionKey) ||
        typeof event.at !== "number" ||
        !Number.isFinite(event.at)
      ) {
        return;
      }
      const payload = isPlainRecord(event.payload) ? event.payload : {};

      if (event.kind === "model:before") {
        const opKey = event.operationId;
        if (opKey === undefined) return;
        const model = nonEmptyString(payload["model"]);
        const providerId = nonEmptyString(payload["providerId"]);
        if (model !== undefined || providerId !== undefined) {
          beforeMeta.set(`${sessionKey}\0${opKey}`, {
            ...(model === undefined ? {} : { model }),
            ...(providerId === undefined ? {} : { providerId }),
          });
          if (beforeMeta.size > MAX_PENDING_BEFORE_METADATA) {
            const oldest = beforeMeta.keys().next().value;
            if (oldest !== undefined) beforeMeta.delete(oldest);
          }
        }
        return;
      }

      if (event.kind !== "model:after") {
        return;
      }

      const opKey = event.operationId ?? event.eventId;
      if (opKey !== undefined) {
        const dedupKey = `${sessionKey}\0${coreSessionId ?? ""}\0${opKey}`;
        if (!rememberSeenOp(dedupKey)) {
          return;
        }
      }

      const metaKey =
        event.operationId === undefined
          ? undefined
          : `${sessionKey}\0${event.operationId}`;
      const priorMeta = metaKey === undefined ? undefined : beforeMeta.get(metaKey);
      if (metaKey !== undefined) {
        beforeMeta.delete(metaKey);
      }

      const outcome = isPlainRecord(payload["outcome"]) ? payload["outcome"] : null;
      const value =
        outcome !== null && isPlainRecord(outcome["value"])
          ? outcome["value"]
          : null;
      const usage =
        value !== null && isPlainRecord(value["usage"]) ? value["usage"] : null;

      const model =
        nonEmptyString(value?.["model"]) ??
        nonEmptyString(payload["model"]) ??
        priorMeta?.model ??
        "unknown";
      const providerId =
        nonEmptyString(payload["providerId"]) ??
        priorMeta?.providerId ??
        options.resolveProviderId?.(sessionKey) ??
        "unknown";
      const durationMs = finiteNonNegative(payload["durationMs"]);
      const currentBucketMinutes = bucketMinutes;
      const bucketStartMs = alignBucketStart(event.at, currentBucketMinutes);

      if (outcome === null || outcome["outcome"] !== "success") {
        accumulateDelta({
          sessionKey,
          bucketStartMs,
          bucketMinutes: currentBucketMinutes,
          providerId,
          model,
          callCount: 0,
          errorCount: 1,
          inputTokens: 0,
          cacheHitTokens: 0,
          cacheMissTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          totalDurationMs: durationMs,
          updatedAtMs: event.at,
        });
        return;
      }

      const inputTokens = finiteNonNegative(usage?.["inputTokens"]);
      const outputTokens = finiteNonNegative(usage?.["outputTokens"]);
      const cacheHitTokens = finiteNonNegative(usage?.["cacheReadTokens"]);
      const rawMiss = usage?.["cacheMissTokens"];
      const cacheMissTokens =
        typeof rawMiss === "number" && Number.isFinite(rawMiss) && rawMiss >= 0
          ? Math.trunc(rawMiss)
          : Math.max(0, inputTokens - cacheHitTokens);
      const reasoningTokens = finiteNonNegative(usage?.["reasoningTokens"]);

      accumulateDelta({
        sessionKey,
        bucketStartMs,
        bucketMinutes: currentBucketMinutes,
        providerId,
        model,
        callCount: 1,
        errorCount: 0,
        inputTokens,
        cacheHitTokens,
        cacheMissTokens,
        outputTokens,
        reasoningTokens,
        totalDurationMs: durationMs,
        updatedAtMs: event.at,
      });
    },

    async query(input = {}) {
      if (closed) {
        throw new Error("token usage store is closed");
      }
      await flushNow();
      const scope =
        input.scope ?? (input.sessionKey !== undefined ? "session" : "all");
      const granularityMinutes = input.granularityMinutes ?? bucketMinutes;
      const reply = await sendWorker({
        kind: "query",
        input: {
          scope,
          ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
          ...(input.fromMs === undefined ? {} : { fromMs: input.fromMs }),
          ...(input.toMs === undefined ? {} : { toMs: input.toMs }),
          granularityMinutes,
        },
      });
      if (!reply.ok || reply.result === undefined || !("totals" in reply.result)) {
        throw new Error(
          reply.ok ? "invalid token usage query reply" : reply.message
        );
      }
      const data: TokenUsageWorkerQueryResult = reply.result;
      return {
        enabled,
        bucketMinutes,
        granularityMinutes,
        scope,
        ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
        ...(input.fromMs === undefined ? {} : { fromMs: input.fromMs }),
        ...(input.toMs === undefined ? {} : { toMs: input.toMs }),
        totals: data.totals,
        buckets: data.buckets,
        bySession: data.bySession,
        byModel: data.byModel,
      };
    },

    async clear(sessionKey) {
      if (closed) {
        throw new Error("token usage store is closed");
      }
      if (sessionKey === undefined) {
        pendingDeltas.clear();
      } else {
        for (const [key, delta] of pendingDeltas.entries()) {
          if (delta.sessionKey === sessionKey) {
            pendingDeltas.delete(key);
          }
        }
      }
      await activeFlush;
      const reply = await sendWorker({
        kind: "clear",
        ...(sessionKey === undefined ? {} : { sessionKey }),
      });
      if (!reply.ok) {
        throw new Error(reply.message);
      }
      const deleted =
        reply.result !== undefined && "deleted" in reply.result
          ? reply.result.deleted
          : 0;
      return { deleted };
    },

    flush: flushNow,

    async close() {
      if (closed) return;
      closed = true;
      await flushNow();
      const activeWorker = worker;
      if (activeWorker !== undefined) {
        try {
          await sendWorker({ kind: "close" });
        } catch {
          // Force terminate below if graceful close fails.
        }
        worker = undefined;
        await activeWorker.terminate().catch(() => undefined);
      }
      beforeMeta.clear();
      seenOps.clear();
    },
  };
}
