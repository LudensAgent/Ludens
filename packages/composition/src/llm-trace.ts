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

import type { BigIntStats } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createSerialQueue, type SerialQueue } from "@ludensagent/composition/packages/serialize";
import type { ModelProvider } from "@ludensagent/core/providers";
import type {
  ModelRequest,
  ModelResponse,
  TokenUsage,
} from "@ludensagent/core/protocol";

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
  /** Maximum age of completed trace directories to retain on disk. Defaults to 7 days; 0 disables age pruning. */
  readonly retentionMs?: number;
  /** Maximum total bytes across completed trace directories on disk. Defaults to 512 MiB; 0 disables byte pruning. */
  readonly maxTotalBytes?: number;
  /** Maximum number of completed trace directories retained on disk. Defaults to 4,000; 0 disables count pruning. */
  readonly maxTraces?: number;
  /** Minimum interval between retention pruning sweeps. Defaults to 1 hour. */
  readonly pruneIntervalMs?: number;
}

export const DEFAULT_LLM_TRACE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_LLM_TRACE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const DEFAULT_LLM_TRACE_MAX_TRACES = 4_000;
export const DEFAULT_LLM_TRACE_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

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

async function writeJson(path: string, value: unknown, published?: (json: string) => void): Promise<void> {
  const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const json = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(temporary, json, "utf8");
  await rename(temporary, path);
  published?.(json);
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

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function readJson(path: string): Promise<unknown> {
  return readFile(path, "utf8").then(parseJson, () => undefined);
}

interface TraceIndex {
  ranks: Map<string, number>;
  pending: Set<string>;
  summaries: Map<string, LlmTraceSummary>;
  sizes: Map<string, number>;
  names: string[];
  ranked?: string[];
  stamp?: BigIntStats;
  membershipChanged: boolean;
  lastPrunedAtMs?: number;
  updates: SerialQueue;
  journal: SerialQueue;
}

type RankChange = readonly [name: string, atMs: number | null];

// HTTP requests construct separate recorders for the same session.
const traceIndexes = new Map<string, TraceIndex>();
const inFlightTracesByRoot = new Map<string, Set<string>>();
const TRACE_IO_BATCH = 32;
const MAX_CACHED_SUMMARIES = 2048;
const MAX_TRACE_INDEXES = 8;
// The prefix cannot collide with a directory claimed from a model request ID.
const RANK_FILE = "@ranks-v1.jsonl";

function markInFlight(root: string, callId: string): () => void {
  let set = inFlightTracesByRoot.get(root);
  if (set === undefined) {
    set = new Set();
    inFlightTracesByRoot.set(root, set);
  }
  set.add(callId);
  return () => {
    const active = inFlightTracesByRoot.get(root);
    if (active === undefined) return;
    active.delete(callId);
    if (active.size === 0) inFlightTracesByRoot.delete(root);
  };
}

function withIndex<T>(root: string, work: (index: TraceIndex) => Promise<T>): Promise<T> {
  const index: TraceIndex = traceIndexes.get(root) ?? {
    ranks: new Map(), pending: new Set(), summaries: new Map(), sizes: new Map(), names: [],
    membershipChanged: false, updates: createSerialQueue(), journal: createSerialQueue(),
  };
  traceIndexes.delete(root);
  traceIndexes.set(root, index);
  if (traceIndexes.size > MAX_TRACE_INDEXES) traceIndexes.delete(traceIndexes.keys().next().value!);
  return index.updates.serialize(() => work(index));
}

function cacheSummary(index: TraceIndex, name: string, summary: LlmTraceSummary): void {
  index.summaries.delete(name);
  index.summaries.set(name, summary);
  if (index.summaries.size > MAX_CACHED_SUMMARIES) {
    index.summaries.delete(index.summaries.keys().next().value!);
  }
}

function recordRank(index: TraceIndex, name: string, summary: LlmTraceSummary | null, changes: RankChange[]): void {
  const oldRank = index.ranks.get(name);
  if (summary) {
    index.pending.delete(name);
    index.ranks.set(name, summary.atMs);
    cacheSummary(index, name, summary);
  } else {
    index.ranks.delete(name);
    index.summaries.delete(name);
    index.sizes.delete(name);
    index.pending.add(name);
  }
  if (oldRank !== summary?.atMs) {
    index.sizes.delete(name);
    index.ranked = undefined;
    changes.push([name, summary?.atMs ?? null]);
  }
}

async function readSummaries(root: string, index: TraceIndex, names: string[], changes: RankChange[]): Promise<void> {
  for (let start = 0; start < names.length; start += TRACE_IO_BATCH) {
    await Promise.all(names.slice(start, start + TRACE_IO_BATCH).map(async (name) => {
      const value = await readJson(join(root, name, "meta.json"));
      recordRank(index, name, summaryOf(value), changes);
    }));
  }
}

async function appendRanks(root: string, index: TraceIndex, changes: RankChange[]): Promise<void> {
  if (changes.length) {
    const rows = changes.map((row) => JSON.stringify(row)).join("\n") + "\n";
    await index.journal.serialize(() =>
      appendFile(join(root, RANK_FILE), rows, "utf8").catch(() => undefined));
  }
}

async function rewriteRanks(root: string, index: TraceIndex): Promise<void> {
  const path = join(root, RANK_FILE);
  const rows = Array.from(index.ranks, (row) => `${JSON.stringify(row)}\n`).join("");
  await index.journal.serialize(async () => {
    const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      await writeFile(temporary, rows, "utf8");
      await rename(temporary, path);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  });
}

async function measureTraceDirectoryBytes(
  root: string,
  name: string
): Promise<number> {
  const dir = join(root, name);
  const files = await readdir(dir).catch(() => []);
  let total = 0;
  for (const file of files) {
    const info = await stat(join(dir, file)).catch(() => undefined);
    if (info !== undefined && info.isFile()) {
      total += info.size;
    }
  }
  return total;
}

async function pruneExpiredTraces(
  root: string,
  index: TraceIndex,
  now: number,
  retentionMs: number,
  maxTotalBytes: number,
  maxTraces: number,
  pruneIntervalMs: number,
  justPublishedName: string
): Promise<boolean> {
  if (retentionMs <= 0 && maxTotalBytes <= 0 && maxTraces <= 0) return false;
  if (index.lastPrunedAtMs !== undefined && now - index.lastPrunedAtMs < pruneIntervalMs) {
    return false;
  }
  index.lastPrunedAtMs = now;
  try {
    if (!index.stamp) {
      await index.journal.serialize(() => restoreRanks(root, index));
      const entries = await readdir(root, { withFileTypes: true });
      index.names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      const present = new Set(index.names);
      for (const name of index.ranks.keys()) {
        if (!present.has(name)) {
          index.ranks.delete(name);
          index.summaries.delete(name);
          index.sizes.delete(name);
        }
      }
      const unseen = index.names.filter((name) => !index.ranks.has(name));
      if (unseen.length > 0) {
        await readSummaries(root, index, unseen, []);
      }
      index.stamp = await stat(root, { bigint: true });
      index.membershipChanged = false;
    }
  } catch {
    return false;
  }
  const active = inFlightTracesByRoot.get(root);
  const cutoffMs = retentionMs > 0 ? now - retentionMs : 0;
  const toRemove: string[] = [];
  const surviving: { readonly name: string; readonly atMs: number }[] = [];
  for (const [name, atMs] of index.ranks) {
    if (name !== justPublishedName && (active?.has(name) ?? false)) continue;
    if (
      name !== justPublishedName &&
      retentionMs > 0 &&
      cutoffMs > 0 &&
      atMs < cutoffMs
    ) {
      toRemove.push(name);
    } else {
      surviving.push({ name, atMs });
    }
  }
  surviving.sort(
    (left, right) => left.atMs - right.atMs || left.name.localeCompare(right.name)
  );
  if (maxTraces > 0 && surviving.length > maxTraces) {
    let excess = surviving.length - maxTraces;
    const kept: { readonly name: string; readonly atMs: number }[] = [];
    for (const entry of surviving) {
      if (excess > 0 && entry.name !== justPublishedName) {
        toRemove.push(entry.name);
        excess -= 1;
      } else {
        kept.push(entry);
      }
    }
    surviving.length = 0;
    surviving.push(...kept);
  }
  if (maxTotalBytes > 0 && surviving.length > 1) {
    const unmeasured = surviving.filter((entry) => !index.sizes.has(entry.name));
    for (let start = 0; start < unmeasured.length; start += TRACE_IO_BATCH) {
      await Promise.all(
        unmeasured.slice(start, start + TRACE_IO_BATCH).map(async (entry) => {
          index.sizes.set(entry.name, await measureTraceDirectoryBytes(root, entry.name));
        })
      );
    }
    let totalBytes = 0;
    for (const entry of surviving) {
      totalBytes += index.sizes.get(entry.name) ?? 0;
    }
    let remainingCount = surviving.length;
    for (const entry of surviving) {
      if (totalBytes <= maxTotalBytes || remainingCount <= 1) break;
      if (entry.name === justPublishedName) continue;
      totalBytes -= index.sizes.get(entry.name) ?? 0;
      toRemove.push(entry.name);
      remainingCount -= 1;
    }
  }
  if (toRemove.length === 0) return false;
  const removed = new Set<string>();
  for (let start = 0; start < toRemove.length; start += TRACE_IO_BATCH) {
    await Promise.all(
      toRemove.slice(start, start + TRACE_IO_BATCH).map(async (name) => {
        try {
          await rm(join(root, name), { recursive: true, force: true });
          removed.add(name);
        } catch {
          // Best-effort cleanup; keep index entry if removal failed.
        }
      })
    );
  }
  if (removed.size === 0) return false;
  for (const name of removed) {
    index.ranks.delete(name);
    index.summaries.delete(name);
    index.sizes.delete(name);
    index.pending.delete(name);
  }
  index.names = index.names.filter((name) => !removed.has(name));
  index.ranked = undefined;
  await rewriteRanks(root, index);
  if (!index.membershipChanged) {
    index.stamp = await stat(root, { bigint: true }).catch(() => index.stamp);
  }
  return true;
}

async function restoreRanks(root: string, index: TraceIndex): Promise<void> {
  const path = join(root, RANK_FILE);
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text !== undefined && (text === "" || text.endsWith("\n"))) {
    const restored = new Map<string, number>();
    let valid = true;
    for (const line of text.split("\n")) {
      if (!line) continue;
      const row = parseJson(line);
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== "string" ||
          (row[1] !== null && !Number.isFinite(row[1]))) {
        valid = false;
        break;
      }
      if (row[1] === null) restored.delete(row[0]);
      else restored.set(row[0], row[1]);
    }
    if (valid) {
      // A recorder may have published traces before the first listing, including
      // when a best-effort index append failed.
      for (const [name, atMs] of index.ranks) restored.set(name, atMs);
      index.ranks = restored;
      return;
    }
  }
  // Metadata is authoritative. Rebuild a missing or torn derivative from the
  // known publications and the directory scan that follows.
  const rows = Array.from(index.ranks, (row) => JSON.stringify(row) + "\n").join("");
  await writeFile(path, rows, { flag: text === undefined ? "wx" : "w" }).catch(() => undefined);
}

async function listSummaries(root: string, index: TraceIndex, bounded: number): Promise<LlmTraceSummary[]> {
  const changes: RankChange[] = [];
  let unseen: string[];
  try {
    let stamp = await stat(root, { bigint: true });
    if (index.stamp && (index.stamp.dev !== stamp.dev || index.stamp.ino !== stamp.ino)) {
      index.ranks.clear();
      index.pending.clear();
      index.summaries.clear();
      index.sizes.clear();
      index.stamp = undefined;
    }
    if (!index.stamp) {
      await index.journal.serialize(() => restoreRanks(root, index));
      // Creating the index changes the root timestamp. Sample it before readdir
      // so a concurrent directory addition will be discovered on the next poll.
      stamp = await stat(root, { bigint: true });
    }
    if (!index.stamp || index.membershipChanged || index.stamp.mtimeNs !== stamp.mtimeNs ||
        index.stamp.ctimeNs !== stamp.ctimeNs || index.stamp.size !== stamp.size) {
      const entries = await readdir(root, { withFileTypes: true });
      index.names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      const present = new Set(index.names);
      for (const name of index.ranks.keys()) {
        if (!present.has(name)) {
          index.ranks.delete(name);
          index.summaries.delete(name);
          index.sizes.delete(name);
          changes.push([name, null]);
        }
      }
      for (const name of index.pending) {
        if (!present.has(name)) index.pending.delete(name);
      }
      unseen = index.names.filter((name) => !index.ranks.has(name));
      index.stamp = stamp;
      index.membershipChanged = false;
      index.ranked = undefined;
    } else {
      unseen = [...index.pending];
    }
  } catch {
    traceIndexes.delete(root);
    return [];
  }

  await readSummaries(root, index, unseen, changes);
  for (;;) {
    // Stable sort keeps directory order for equal start times, including imports.
    const ranked = index.ranked ??= index.names.filter((name) => index.ranks.has(name))
      .sort((a, b) => index.ranks.get(b)! - index.ranks.get(a)!);
    const page = ranked.slice(0, bounded);
    const missing = page.filter((name) => {
      const cached = index.summaries.get(name);
      if (!cached) return true;
      cacheSummary(index, name, cached);
      return false;
    });
    await readSummaries(root, index, missing, changes);
    // A winning entry restored from disk may be unreadable. Refill the page
    // with the next ranked trace and retry the unfinished directory next poll.
    if (index.ranked === ranked) {
      await appendRanks(root, index, changes);
      return structuredClone(page.map((name) => index.summaries.get(name)!));
    }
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
  const retentionMs = options.retentionMs ?? DEFAULT_LLM_TRACE_RETENTION_MS;
  if (typeof retentionMs !== "number" || !Number.isFinite(retentionMs) || retentionMs < 0) {
    throw new TypeError("llm trace retentionMs must be a non-negative finite number");
  }
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_LLM_TRACE_MAX_TOTAL_BYTES;
  if (
    typeof maxTotalBytes !== "number" ||
    !Number.isFinite(maxTotalBytes) ||
    maxTotalBytes < 0
  ) {
    throw new TypeError("llm trace maxTotalBytes must be a non-negative finite number");
  }
  const maxTraces = options.maxTraces ?? DEFAULT_LLM_TRACE_MAX_TRACES;
  if (
    typeof maxTraces !== "number" ||
    !Number.isFinite(maxTraces) ||
    !Number.isInteger(maxTraces) ||
    maxTraces < 0
  ) {
    throw new TypeError("llm trace maxTraces must be a non-negative integer");
  }
  const pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_LLM_TRACE_PRUNE_INTERVAL_MS;
  if (typeof pruneIntervalMs !== "number" || !Number.isFinite(pruneIntervalMs) || pruneIntervalMs < 0) {
    throw new TypeError("llm trace pruneIntervalMs must be a non-negative finite number");
  }
  const maxList = Math.min(
    MAX_MAX_LIST,
    Math.max(1, options.maxList ?? DEFAULT_MAX_LIST)
  );
  const root = resolve(traceRoot(options.dataDir, options.sessionKey));
  let fallbackCounter = 0;

  const writeSummary = (directory: string, summary: LlmTraceSummary): Promise<void> =>
    writeJson(join(directory, "meta.json"), summary, (json) => {
      const published = summaryOf(JSON.parse(json));
      const publishedAt = clock();
      // Queue publication before generate resolves, without waiting for the index disk write.
      void withIndex(root, async (index) => {
        const name = summary.callId;
        if (!index.ranks.has(name) && !index.pending.has(name)) index.membershipChanged = true;
        const changes: RankChange[] = [];
        recordRank(index, name, published, changes);
        const pruned = await pruneExpiredTraces(
          root,
          index,
          publishedAt,
          retentionMs,
          maxTotalBytes,
          maxTraces,
          pruneIntervalMs,
          name
        );
        if (!pruned) {
          void appendRanks(root, index, changes);
        }
      });
    });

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
          const releaseInFlight =
            claimed === undefined ? undefined : markInFlight(root, callId);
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
              await writeSummary(directory, {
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
              await writeSummary(directory, {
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
          } finally {
            releaseInFlight?.();
          }
        },
      };
    },

    list(limit) {
      const bounded = Math.trunc(Math.min(
        maxList,
        Math.max(1, typeof limit === "number" ? limit : maxList)
      ));
      return withIndex(root, (index) => listSummaries(root, index, bounded));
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
