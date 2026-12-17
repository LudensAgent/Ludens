/**
 * Dedicated Worker Thread SQLite engine for token bucket statistics.
 *
 * All SQLite schema initialization, batched UPSERT writes, and cross-session
 * roll-up queries execute strictly inside this worker thread so Session
 * execution on the main Node.js event loop is never blocked by disk I/O.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

import type {
  TokenUsageBucketMinutesView,
  TokenUsageBucketView,
  TokenUsageModelBreakdownView,
  TokenUsageSessionBreakdownView,
  TokenUsageTotalsView,
} from "@ludensagent/control-plane/api-types";

export interface TokenUsageDelta {
  readonly sessionKey: string;
  readonly bucketStartMs: number;
  readonly bucketMinutes: TokenUsageBucketMinutesView;
  readonly providerId: string;
  readonly model: string;
  readonly callCount: number;
  readonly errorCount: number;
  readonly inputTokens: number;
  readonly cacheHitTokens: number;
  readonly cacheMissTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly totalDurationMs: number;
  readonly updatedAtMs: number;
}

export interface TokenUsageWorkerQueryInput {
  readonly scope: "all" | "session";
  readonly sessionKey?: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly granularityMinutes: TokenUsageBucketMinutesView;
}

export interface TokenUsageWorkerQueryResult {
  readonly totals: TokenUsageTotalsView;
  readonly buckets: readonly TokenUsageBucketView[];
  readonly bySession: readonly TokenUsageSessionBreakdownView[];
  readonly byModel: readonly TokenUsageModelBreakdownView[];
}

export type TokenUsageWorkerRequest =
  | { readonly id: number; readonly kind: "upsert"; readonly deltas: readonly TokenUsageDelta[] }
  | { readonly id: number; readonly kind: "query"; readonly input: TokenUsageWorkerQueryInput }
  | { readonly id: number; readonly kind: "clear"; readonly sessionKey?: string }
  | { readonly id: number; readonly kind: "close" };

export type TokenUsageWorkerReply = { readonly id: number } & (
  | { readonly ok: true; readonly result?: TokenUsageWorkerQueryResult | { readonly deleted: number } }
  | { readonly ok: false; readonly message: string }
);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS token_usage_buckets (
  session_key TEXT NOT NULL,
  bucket_start_ms INTEGER NOT NULL,
  bucket_minutes INTEGER NOT NULL,
  provider_id TEXT NOT NULL,
  model TEXT NOT NULL,
  call_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
  cache_miss_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_key, bucket_start_ms, bucket_minutes, provider_id, model)
);
CREATE INDEX IF NOT EXISTS idx_token_usage_time
  ON token_usage_buckets (bucket_start_ms);
CREATE INDEX IF NOT EXISTS idx_token_usage_session_time
  ON token_usage_buckets (session_key, bucket_start_ms);
`;

const UPSERT_SQL = `
INSERT INTO token_usage_buckets (
  session_key,
  bucket_start_ms,
  bucket_minutes,
  provider_id,
  model,
  call_count,
  error_count,
  input_tokens,
  cache_hit_tokens,
  cache_miss_tokens,
  output_tokens,
  reasoning_tokens,
  total_duration_ms,
  updated_at_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(session_key, bucket_start_ms, bucket_minutes, provider_id, model)
DO UPDATE SET
  call_count = call_count + excluded.call_count,
  error_count = error_count + excluded.error_count,
  input_tokens = input_tokens + excluded.input_tokens,
  cache_hit_tokens = cache_hit_tokens + excluded.cache_hit_tokens,
  cache_miss_tokens = cache_miss_tokens + excluded.cache_miss_tokens,
  output_tokens = output_tokens + excluded.output_tokens,
  reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
  total_duration_ms = total_duration_ms + excluded.total_duration_ms,
  updated_at_ms = MAX(updated_at_ms, excluded.updated_at_ms)
`;

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toTotals(row: Record<string, unknown> | undefined): TokenUsageTotalsView {
  return {
    callCount: num(row?.["callCount"]),
    errorCount: num(row?.["errorCount"]),
    inputTokens: num(row?.["inputTokens"]),
    cacheHitTokens: num(row?.["cacheHitTokens"]),
    cacheMissTokens: num(row?.["cacheMissTokens"]),
    outputTokens: num(row?.["outputTokens"]),
    reasoningTokens: num(row?.["reasoningTokens"]),
    totalDurationMs: num(row?.["totalDurationMs"]),
  };
}

const DEFAULT_CHECKPOINT_BATCH_INTERVAL = 50;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 5 * 60_000;

export interface TokenUsageDatabaseOptions {
  readonly clock?: () => number;
  readonly checkpointBatchInterval?: number;
  readonly checkpointIntervalMs?: number;
}

export class TokenUsageDatabase {
  private readonly db: DatabaseSync;
  private readonly upsertStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly clock: () => number;
  private readonly checkpointBatchInterval: number;
  private readonly checkpointIntervalMs: number;
  private batchesSinceCheckpoint = 0;
  private lastCheckpointAtMs: number;
  private closed = false;

  constructor(dbPath: string, options: TokenUsageDatabaseOptions = {}) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    this.upsertStmt = this.db.prepare(UPSERT_SQL);
    this.clock = options.clock ?? Date.now;
    this.checkpointBatchInterval =
      options.checkpointBatchInterval !== undefined &&
      Number.isInteger(options.checkpointBatchInterval) &&
      options.checkpointBatchInterval >= 1
        ? options.checkpointBatchInterval
        : DEFAULT_CHECKPOINT_BATCH_INTERVAL;
    this.checkpointIntervalMs =
      options.checkpointIntervalMs !== undefined &&
      Number.isFinite(options.checkpointIntervalMs) &&
      options.checkpointIntervalMs >= 0
        ? options.checkpointIntervalMs
        : DEFAULT_CHECKPOINT_INTERVAL_MS;
    this.lastCheckpointAtMs = this.clock();
  }

  checkpoint(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): void {
    if (this.closed) return;
    this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    this.batchesSinceCheckpoint = 0;
    this.lastCheckpointAtMs = this.clock();
  }

  upsertBatch(deltas: readonly TokenUsageDelta[]): void {
    if (this.closed || deltas.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const delta of deltas) {
        this.upsertStmt.run(
          delta.sessionKey,
          delta.bucketStartMs,
          delta.bucketMinutes,
          delta.providerId,
          delta.model,
          delta.callCount,
          delta.errorCount,
          delta.inputTokens,
          delta.cacheHitTokens,
          delta.cacheMissTokens,
          delta.outputTokens,
          delta.reasoningTokens,
          delta.totalDurationMs,
          delta.updatedAtMs
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.batchesSinceCheckpoint += 1;
    if (
      this.batchesSinceCheckpoint >= this.checkpointBatchInterval ||
      this.clock() - this.lastCheckpointAtMs >= this.checkpointIntervalMs
    ) {
      try {
        this.checkpoint("PASSIVE");
      } catch {
        // Best-effort WAL maintenance; retry on a later batch or close.
      }
    }
  }

  query(input: TokenUsageWorkerQueryInput): TokenUsageWorkerQueryResult {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (input.scope === "session" && input.sessionKey !== undefined) {
      clauses.push("session_key = ?");
      params.push(input.sessionKey);
    }
    if (input.fromMs !== undefined) {
      clauses.push("bucket_start_ms >= ?");
      params.push(input.fromMs);
    }
    if (input.toMs !== undefined) {
      clauses.push("bucket_start_ms <= ?");
      params.push(input.toMs);
    }
    const whereSql = clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`;
    const bucketMs = input.granularityMinutes * 60_000;

    const totalsRow = this.db
      .prepare(
        `SELECT
          COALESCE(SUM(call_count), 0) AS callCount,
          COALESCE(SUM(error_count), 0) AS errorCount,
          COALESCE(SUM(input_tokens), 0) AS inputTokens,
          COALESCE(SUM(cache_hit_tokens), 0) AS cacheHitTokens,
          COALESCE(SUM(cache_miss_tokens), 0) AS cacheMissTokens,
          COALESCE(SUM(output_tokens), 0) AS outputTokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoningTokens,
          COALESCE(SUM(total_duration_ms), 0) AS totalDurationMs
        FROM token_usage_buckets
        ${whereSql}`
      )
      .get(...params) as Record<string, unknown> | undefined;

    const bucketRows = this.db
      .prepare(
        `SELECT
          (CAST(bucket_start_ms / ? AS INTEGER) * ?) AS bucketStartMs,
          MAX(bucket_minutes) AS maxStoredMinutes,
          SUM(call_count) AS callCount,
          SUM(error_count) AS errorCount,
          SUM(input_tokens) AS inputTokens,
          SUM(cache_hit_tokens) AS cacheHitTokens,
          SUM(cache_miss_tokens) AS cacheMissTokens,
          SUM(output_tokens) AS outputTokens,
          SUM(reasoning_tokens) AS reasoningTokens,
          SUM(total_duration_ms) AS totalDurationMs
        FROM token_usage_buckets
        ${whereSql}
        GROUP BY bucketStartMs
        ORDER BY bucketStartMs ASC`
      )
      .all(bucketMs, bucketMs, ...params) as Array<Record<string, unknown>>;

    const sessionRows = this.db
      .prepare(
        `SELECT
          session_key AS sessionKey,
          MAX(updated_at_ms) AS lastActiveAt,
          SUM(call_count) AS callCount,
          SUM(error_count) AS errorCount,
          SUM(input_tokens) AS inputTokens,
          SUM(cache_hit_tokens) AS cacheHitTokens,
          SUM(cache_miss_tokens) AS cacheMissTokens,
          SUM(output_tokens) AS outputTokens,
          SUM(reasoning_tokens) AS reasoningTokens,
          SUM(total_duration_ms) AS totalDurationMs
        FROM token_usage_buckets
        ${whereSql}
        GROUP BY session_key
        ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC, session_key ASC`
      )
      .all(...params) as Array<Record<string, unknown>>;

    const modelRows = this.db
      .prepare(
        `SELECT
          provider_id AS providerId,
          model AS model,
          SUM(call_count) AS callCount,
          SUM(error_count) AS errorCount,
          SUM(input_tokens) AS inputTokens,
          SUM(cache_hit_tokens) AS cacheHitTokens,
          SUM(cache_miss_tokens) AS cacheMissTokens,
          SUM(output_tokens) AS outputTokens,
          SUM(reasoning_tokens) AS reasoningTokens,
          SUM(total_duration_ms) AS totalDurationMs
        FROM token_usage_buckets
        ${whereSql}
        GROUP BY provider_id, model
        ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC, model ASC`
      )
      .all(...params) as Array<Record<string, unknown>>;

    return {
      totals: toTotals(totalsRow),
      buckets: bucketRows.map((row) => ({
        bucketStartMs: num(row["bucketStartMs"]),
        bucketMinutes: Math.max(
          input.granularityMinutes,
          num(row["maxStoredMinutes"])
        ),
        ...toTotals(row),
      })),
      bySession: sessionRows.map((row) => ({
        sessionKey: String(row["sessionKey"] ?? ""),
        lastActiveAt: num(row["lastActiveAt"]),
        ...toTotals(row),
      })),
      byModel: modelRows.map((row) => ({
        providerId: String(row["providerId"] ?? "unknown"),
        model: String(row["model"] ?? "unknown"),
        ...toTotals(row),
      })),
    };
  }

  clear(sessionKey?: string): number {
    if (this.closed) return 0;
    if (sessionKey !== undefined) {
      const info = this.db
        .prepare("DELETE FROM token_usage_buckets WHERE session_key = ?")
        .run(sessionKey);
      return Number(info.changes ?? 0);
    }
    const info = this.db.prepare("DELETE FROM token_usage_buckets").run();
    return Number(info.changes ?? 0);
  }

  close(): void {
    if (this.closed) return;
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Best-effort truncate before closing the database handle.
    }
    this.closed = true;
    this.db.close();
  }
}

if (parentPort !== null) {
  const port = parentPort;
  const data = workerData as { readonly dbPath?: string } | null;
  const dbPath = data?.dbPath;
  if (typeof dbPath !== "string" || dbPath.length === 0) {
    throw new Error("token-usage-worker requires workerData.dbPath");
  }
  const database = new TokenUsageDatabase(dbPath);
  port.on("message", (request: TokenUsageWorkerRequest) => {
    try {
      if (request.kind === "upsert") {
        database.upsertBatch(request.deltas);
        port.postMessage({ id: request.id, ok: true } satisfies TokenUsageWorkerReply);
        return;
      }
      if (request.kind === "query") {
        const result = database.query(request.input);
        port.postMessage({
          id: request.id,
          ok: true,
          result,
        } satisfies TokenUsageWorkerReply);
        return;
      }
      if (request.kind === "clear") {
        const deleted = database.clear(request.sessionKey);
        port.postMessage({
          id: request.id,
          ok: true,
          result: { deleted },
        } satisfies TokenUsageWorkerReply);
        return;
      }
      database.close();
      port.postMessage({ id: request.id, ok: true } satisfies TokenUsageWorkerReply);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({
        id: request.id,
        ok: false,
        message,
      } satisfies TokenUsageWorkerReply);
    }
  });
}
