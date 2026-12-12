/**
 * Session-lifetime STEH telemetry persistence and pre-windowed projection.
 *
 * Records provider-reported token usage facts (`model:after`) and game-agnostic
 * action dispatch counts (`tool:batch_before` / `tool:batch_after`) as compact
 * append-only JSONL under `<dataDir>/sessions/<sessionKey>/steh-telemetry.jsonl`,
 * independent of `debug.llmTrace`. Sealed 2-minute windows are pre-aggregated on
 * read while open trailing segment samples are returned so the operator console
 * can merge live SSE frames without losing early Session history.
 *
 * Pure read/write observability: write failures never affect runtime execution,
 * prompts, or gameplay decisions.
 */

import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { SessionObserverEvent } from "@ludensagent/composition/session-runtime";
import type {
  SessionStehTelemetryView,
  StehETokBreakdownView,
  StehEpochBalanceView,
  StehPricingWeightsView,
  StehSealedWindowView,
  StehTailActionView,
  StehTailCallView,
  TimeIntervalView,
} from "@ludensagent/control-plane/api-types";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";

const SESSION_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;
const STEH_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "skill__execute",
  "skill__sequence",
  "skill__queue_next",
]);
const STEH_WINDOW_MS = 120_000;
const STEH_TAIL_SLACK_MS = 15_000;
const STEH_MAX_GAP_MS = 120_000;
const STEH_EPOCH_RESET_DROP_TOKENS = 1_500;
const MAX_PENDING_BATCHES = 64;

/**
 * Legacy default weights. The baseline ETok is one cache-miss input token.
 */
export const DEFAULT_STEH_PRICING_WEIGHTS: StehPricingWeightsView = Object.freeze({
  hit: 0.1,
  miss: 1.0,
  out: 1.5,
});

/** DeepSeek V4.1 Flash public price ratio ¥0.04 / ¥2.00 / ¥8.00. */
const DEEPSEEK_FLASH_WEIGHTS = Object.freeze({
  hit: 0.02,
  miss: 1.0,
  out: 4.0,
});

const DEEPSEEK_FLASH_PREFIXES = ["deepseek-flash", "deepseek-v4.1-flash"];

/**
 * Resolves model-aware pricing weights, then applies valid caller overrides.
 * `model` is normalized only for matching; the returned label is preserved.
 */
export function resolveStehPricingWeights(
  model?: string,
  override?: Partial<StehPricingWeightsView>
): StehPricingWeightsView {
  const normalized = model?.trim().toLowerCase() ?? "";
  const profile = DEEPSEEK_FLASH_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix)
  )
    ? DEEPSEEK_FLASH_WEIGHTS
    : DEFAULT_STEH_PRICING_WEIGHTS;
  const validOverride = override ?? {};
  const hit =
    typeof validOverride.hit === "number" &&
    Number.isFinite(validOverride.hit) &&
    validOverride.hit >= 0
      ? validOverride.hit
      : profile.hit;
  const miss =
    typeof validOverride.miss === "number" &&
    Number.isFinite(validOverride.miss) &&
    validOverride.miss > 0
      ? validOverride.miss
      : profile.miss;
  const out =
    typeof validOverride.out === "number" &&
    Number.isFinite(validOverride.out) &&
    validOverride.out >= 0
      ? validOverride.out
      : profile.out;
  const label = normalized.length > 0 && model !== undefined ? { model } : {};
  return { hit, miss, out, ...label };
}

function weightsKey(weights: StehPricingWeightsView): string {
  return `${weights.hit}:${weights.miss}:${weights.out}:${weights.model ?? ""}`;
}

interface PersistedCallRecord {
  readonly v: 1;
  readonly kind: "call";
  readonly at: number;
  readonly in: number;
  readonly out?: number;
  readonly hit?: number;
  readonly miss?: number;
  readonly sid?: string;
  readonly op?: string;
  /** Run correlation captured from the observer event. */
  readonly rid?: string;
  /** Provider model label captured from `model:after`. */
  readonly model?: string;
}

interface PersistedActionRecord {
  readonly v: 1;
  readonly kind: "action";
  readonly at: number;
  readonly n: number;
  readonly sid?: string;
  readonly op?: string;
}

type PersistedStehRecord = PersistedCallRecord | PersistedActionRecord;

interface SessionTelemetryState {
  diskStamp: string | undefined;
  records: PersistedStehRecord[];
  recordsNeedSort: boolean;
  revision: number;
  summaryCache?: {
    readonly revision: number;
    readonly coreSessionId: string | undefined;
    readonly excludedKey: string;
    readonly weightsKey: string;
    readonly summary: SessionStehTelemetryView;
  };
  readonly seenCallOps: Set<string>;
  readonly seenActionOps: Set<string>;
  readonly pendingBatches: Array<{ readonly op?: string; readonly count: number }>;
  writeTail: Promise<void>;
}

export interface SessionStehStoreOptions {
  readonly dataDir: string;
}

export interface SessionStehObserveInput {
  readonly sessionKey: string;
  readonly coreSessionId?: string;
  readonly event: SessionObserverEvent;
}

export interface SessionStehReadInput {
  readonly sessionKey: string;
  readonly coreSessionId?: string;
  readonly pausedIntervals?: readonly TimeIntervalView[];
  readonly offlineIntervals?: readonly TimeIntervalView[];
  /** Provider model label used to resolve pricing weights. */
  readonly model?: string;
  /** Caller overrides applied on top of the resolved model profile. */
  readonly pricingWeights?: Partial<StehPricingWeightsView>;
}

export interface SessionStehStore {
  recordObserverEvent(input: SessionStehObserveInput): void;
  readSummary(input: SessionStehReadInput): Promise<SessionStehTelemetryView>;
  flush(sessionKey?: string): Promise<void>;
  clear(sessionKey: string): void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function opDedupKey(op: string, sid: string | undefined): string {
  return sid === undefined ? op : `${sid}\0${op}`;
}

/**
 * Reads the provider model label from the `model:after` payload. The core hook
 * exposes it at the top level; accepted variants keep older or wrapped payloads
 * readable without guessing from provider-specific fields.
 */
function modelLabelFrom(
  payload: Record<string, unknown>,
  outcomeValue: Record<string, unknown> | null
): string | undefined {
  const candidates: unknown[] = [
    payload["model"],
    isPlainRecord(payload["metadata"]) ? payload["metadata"]["model"] : undefined,
    isPlainRecord(payload["value"]) ? payload["value"]["model"] : undefined,
    outcomeValue?.["model"],
  ];
  return candidates.find(nonEmptyString);
}

function countActionTools(toolNames: unknown): number {
  if (!Array.isArray(toolNames)) return 0;
  return toolNames.filter(
    (name): name is string =>
      typeof name === "string" && STEH_ACTION_TOOLS.has(name)
  ).length;
}

function missTokensOf(record: PersistedCallRecord): number {
  return record.miss ?? Math.max(0, record.in - (record.hit ?? 0));
}

function computeEquivalentTokens(
  record: PersistedCallRecord,
  weights: StehPricingWeightsView
): number {
  const hit = record.hit ?? 0;
  const out = record.out ?? 0;
  return (
    weights.hit * hit + weights.miss * missTokensOf(record) + weights.out * out
  );
}

interface StehCallMetrics {
  readonly breakdown: StehETokBreakdownView;
  readonly eTok: number;
}

/**
 * Causal six-term ETok decomposition for one call. `epochStartIn` is the input
 * size of the epoch's first call; `previous` is the preceding call in the same
 * contiguous online segment. The six terms sum exactly to `eTok`.
 */
function computeCallMetrics(
  record: PersistedCallRecord,
  previous: PersistedCallRecord | undefined,
  epochStartIn: number,
  weights: StehPricingWeightsView
): StehCallMetrics {
  const hit = record.hit ?? 0;
  const miss = missTokensOf(record);
  const out = record.out ?? 0;
  const hitBase = weights.hit * Math.min(hit, epochStartIn);
  const hitGrowth = weights.hit * Math.max(0, hit - epochStartIn);
  let missBreak: number;
  let missDelta: number;
  let missTail: number;
  if (previous === undefined) {
    missBreak = weights.miss * miss;
    missDelta = 0;
    missTail = 0;
  } else {
    const din = record.in - previous.in;
    const prefixDrop = Math.max(0, (previous.hit ?? 0) - hit);
    const deltaTok = Math.min(miss, Math.max(0, din));
    const rem = miss - deltaTok;
    missDelta = weights.miss * deltaTok;
    const isEviction = din < -STEH_EPOCH_RESET_DROP_TOKENS;
    if (isEviction || prefixDrop > 1_024) {
      const breakTok = prefixDrop > 1_024 ? Math.min(rem, prefixDrop) : rem;
      missBreak = weights.miss * breakTok;
      missTail = weights.miss * (rem - breakTok);
    } else {
      missBreak = 0;
      missTail = weights.miss * rem;
    }
  }
  return {
    breakdown: {
      hitBase,
      hitGrowth,
      missBreak,
      missDelta,
      missTail,
      out: weights.out * out,
    },
    eTok: computeEquivalentTokens(record, weights),
  };
}

interface StehEpoch {
  readonly calls: PersistedCallRecord[];
  readonly startsByEviction: boolean;
}

function meanOf(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Generalized EOQ context-cache equilibrium view over contiguous epochs. Only
 * emitted when the stream has at least two epochs and at least one epoch began
 * after an eviction/compaction drop, which is the regime this triage targets.
 */
function computeEpochBalance(
  epochs: readonly StehEpoch[],
  metrics: ReadonlyMap<PersistedCallRecord, StehCallMetrics>,
  weights: StehPricingWeightsView
): StehEpochBalanceView | undefined {
  if (epochs.length < 2 || !epochs.some((epoch) => epoch.startsByEviction)) {
    return undefined;
  }
  const allCalls = epochs.flatMap((epoch) => epoch.calls);
  const kObs = allCalls.length / epochs.length;
  const evictionCalls = epochs
    .filter((epoch) => epoch.startsByEviction)
    .map((epoch) => epoch.calls[0]!);
  const evictionSet = new Set(evictionCalls);
  const steadyCalls = allCalls.filter((call) => !evictionSet.has(call));
  const meanEvictMiss = meanOf(evictionCalls.map(missTokensOf));
  const meanSteadyMiss = meanOf(steadyCalls.map(missTokensOf));
  const dM = Math.max(500, meanEvictMiss - meanSteadyMiss);

  const normalDeltas: number[] = [];
  for (const epoch of epochs) {
    for (let i = 1; i < epoch.calls.length; i += 1) {
      const din = epoch.calls[i]!.in - epoch.calls[i - 1]!.in;
      if (din >= -500 && din <= 4_000) normalDeltas.push(din);
    }
  }
  const g = Math.max(100, normalDeltas.length === 0 ? 700 : meanOf(normalDeltas));

  const outputs = allCalls.map((call) => call.out ?? 0);
  let gammaOut = 0;
  if (outputs.length >= 2) {
    const half = Math.floor(outputs.length / 2);
    const early = outputs.slice(0, half);
    const late = outputs.slice(outputs.length - half);
    const avgSpan = outputs.length - half;
    gammaOut = Math.max(0, (meanOf(late) - meanOf(early)) / Math.max(1, avgSpan));
  }

  const missSpread = Math.max(0.01, weights.miss - weights.hit);
  const growthRate = Math.max(1e-6, weights.hit * g + weights.out * gammaOut);
  const kStar = Math.sqrt((2 * missSpread * dM) / growthRate);
  const resetAmort = Math.max(1, (missSpread * dM) / Math.max(1, kObs));
  const meanHitGrowth = meanOf(
    allCalls.map((call) => metrics.get(call)!.breakdown.hitGrowth)
  );
  const balanceIndex = meanHitGrowth / resetAmort;
  const excessETokPerCall =
    (growthRate / (2 * Math.max(1, kObs))) * (kObs - kStar) ** 2;
  return {
    epochs: epochs.length,
    observedLength: kObs,
    optimalLength: kStar,
    balanceIndex,
    excessETokPerCall,
    breakEvenVsShort5: (kStar * kStar) / 5,
    balanceZone:
      balanceIndex < 0.6
        ? "under_cached"
        : balanceIndex <= 1.6
          ? "balanced"
          : "over_retained",
  };
}

function meanBreakdown(
  metrics: readonly StehCallMetrics[]
): StehETokBreakdownView {
  const count = metrics.length;
  const sum = metrics.reduce(
    (acc, item) => ({
      hitBase: acc.hitBase + item.breakdown.hitBase,
      hitGrowth: acc.hitGrowth + item.breakdown.hitGrowth,
      missBreak: acc.missBreak + item.breakdown.missBreak,
      missDelta: acc.missDelta + item.breakdown.missDelta,
      missTail: acc.missTail + item.breakdown.missTail,
      out: acc.out + item.breakdown.out,
    }),
    { hitBase: 0, hitGrowth: 0, missBreak: 0, missDelta: 0, missTail: 0, out: 0 }
  );
  if (count === 0) return sum;
  return {
    hitBase: sum.hitBase / count,
    hitGrowth: sum.hitGrowth / count,
    missBreak: sum.missBreak / count,
    missDelta: sum.missDelta / count,
    missTail: sum.missTail / count,
    out: sum.out / count,
  };
}

function parsePersistedLine(line: string): PersistedStehRecord | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (
    !isPlainRecord(parsed) ||
    parsed["v"] !== 1 ||
    typeof parsed["at"] !== "number" ||
    !Number.isFinite(parsed["at"])
  ) {
    return null;
  }
  const sid = typeof parsed["sid"] === "string" ? parsed["sid"] : undefined;
  const op = typeof parsed["op"] === "string" ? parsed["op"] : undefined;
  const rid = nonEmptyString(parsed["rid"]) ? parsed["rid"] : undefined;
  const model = nonEmptyString(parsed["model"]) ? parsed["model"] : undefined;
  if (
    parsed["kind"] === "call" &&
    typeof parsed["in"] === "number" &&
    Number.isFinite(parsed["in"]) &&
    parsed["in"] > 0
  ) {
    return {
      v: 1,
      kind: "call",
      at: parsed["at"],
      in: parsed["in"],
      ...(finiteNonNegative(parsed["out"]) ? { out: parsed["out"] } : {}),
      ...(finiteNonNegative(parsed["hit"]) ? { hit: parsed["hit"] } : {}),
      ...(finiteNonNegative(parsed["miss"]) ? { miss: parsed["miss"] } : {}),
      ...(sid === undefined ? {} : { sid }),
      ...(op === undefined ? {} : { op }),
      ...(rid === undefined ? {} : { rid }),
      ...(model === undefined ? {} : { model }),
    };
  }
  if (
    parsed["kind"] === "action" &&
    typeof parsed["n"] === "number" &&
    Number.isFinite(parsed["n"]) &&
    parsed["n"] > 0
  ) {
    return {
      v: 1,
      kind: "action",
      at: parsed["at"],
      n: parsed["n"],
      ...(sid === undefined ? {} : { sid }),
      ...(op === undefined ? {} : { op }),
    };
  }
  return null;
}

export function createSessionStehStore(
  options: SessionStehStoreOptions
): SessionStehStore {
  if (typeof options.dataDir !== "string" || options.dataDir.trim().length === 0) {
    throw new TypeError("steh telemetry requires a non-empty dataDir");
  }
  const dataDir = options.dataDir;
  const states = new Map<string, SessionTelemetryState>();

  const stateFor = (sessionKey: string): SessionTelemetryState => {
    let state = states.get(sessionKey);
    if (state === undefined) {
      state = {
        diskStamp: undefined,
        records: [],
        recordsNeedSort: false,
        revision: 0,
        seenCallOps: new Set(),
        seenActionOps: new Set(),
        pendingBatches: [],
        writeTail: Promise.resolve(),
      };
      states.set(sessionKey, state);
    }
    return state;
  };

  const sessionDirFor = (sessionKey: string): string =>
    join(dataDir, "sessions", sessionKey);
  const filePathFor = (sessionKey: string): string =>
    join(sessionDirFor(sessionKey), "steh-telemetry.jsonl");

  const hydrateFromDisk = async (
    sessionKey: string,
    state: SessionTelemetryState
  ): Promise<void> => {
    const filePath = filePathFor(sessionKey);
    let fileStats;
    try {
      fileStats = await stat(filePath);
    } catch (error) {
      if (isMissingFileError(error)) {
        state.diskStamp = "missing";
      }
      return;
    }
    const stamp = `${fileStats.size}:${fileStats.mtimeMs}`;
    if (state.diskStamp === stamp) {
      return;
    }
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch {
      return;
    }
    const diskRecords = text
      .split("\n")
      .map(parsePersistedLine)
      .filter((entry): entry is PersistedStehRecord => entry !== null);
    const merged: PersistedStehRecord[] = [];
    const callOps = new Set<string>();
    const actionOps = new Set<string>();
    for (const entry of [...diskRecords, ...state.records]) {
      if (entry.kind === "call") {
        if (entry.op !== undefined) {
          const key = opDedupKey(entry.op, entry.sid);
          if (callOps.has(key)) continue;
          callOps.add(key);
        }
      } else if (entry.op !== undefined) {
        const key = opDedupKey(entry.op, entry.sid);
        if (actionOps.has(key)) continue;
        actionOps.add(key);
      }
      merged.push(entry);
    }
    state.records = merged;
    state.recordsNeedSort = true;
    state.revision++;
    state.seenCallOps.clear();
    for (const op of callOps) state.seenCallOps.add(op);
    state.seenActionOps.clear();
    for (const op of actionOps) state.seenActionOps.add(op);
    state.diskStamp = stamp;
  };

  const enqueueRecord = (
    sessionKey: string,
    state: SessionTelemetryState,
    record: PersistedStehRecord
  ): void => {
    const last = state.records.at(-1);
    if (last !== undefined && last.at > record.at) state.recordsNeedSort = true;
    state.records.push(record);
    state.revision++;
    const line = `${JSON.stringify(record)}\n`;
    const dir = sessionDirFor(sessionKey);
    const filePath = filePathFor(sessionKey);
    state.writeTail = state.writeTail
      .then(async () => {
        if (state.diskStamp === undefined) {
          await hydrateFromDisk(sessionKey, state);
        }
        await mkdir(dir, { recursive: true });
        await appendFile(filePath, line, "utf8");
        const updated = await stat(filePath);
        state.diskStamp = `${updated.size}:${updated.mtimeMs}`;
      })
      .catch(() => {
        state.diskStamp = undefined;
      });
  };

  return {
    recordObserverEvent({ sessionKey, coreSessionId, event }) {
      if (
        !SESSION_KEY_RE.test(sessionKey) ||
        typeof event.at !== "number" ||
        !Number.isFinite(event.at)
      ) {
        return;
      }
      const state = stateFor(sessionKey);
      const payload = isPlainRecord(event.payload) ? event.payload : {};

      if (event.kind === "tool:batch_before") {
        const count = countActionTools(payload["toolNames"]);
        state.pendingBatches.push({
          ...(event.operationId === undefined ? {} : { op: event.operationId }),
          count,
        });
        if (state.pendingBatches.length > MAX_PENDING_BATCHES) {
          state.pendingBatches.shift();
        }
        return;
      }

      if (event.kind === "tool:batch_after") {
        const opKey = event.operationId ?? event.eventId;
        const dedupKey =
          opKey === undefined ? undefined : opDedupKey(opKey, coreSessionId);
        if (dedupKey !== undefined && state.seenActionOps.has(dedupKey)) {
          return;
        }
        let matchedCount: number | undefined;
        if (event.operationId !== undefined) {
          for (let i = state.pendingBatches.length - 1; i >= 0; i -= 1) {
            if (state.pendingBatches[i]!.op === event.operationId) {
              matchedCount = state.pendingBatches[i]!.count;
              state.pendingBatches.splice(i, 1);
              break;
            }
          }
        } else {
          const fifoIdx = state.pendingBatches.findIndex(
            (item) => item.op === undefined
          );
          if (fifoIdx !== -1) {
            matchedCount = state.pendingBatches[fifoIdx]!.count;
            state.pendingBatches.splice(fifoIdx, 1);
          }
        }
        const count = matchedCount ?? countActionTools(payload["toolNames"]);
        if (count <= 0) {
          return;
        }
        if (dedupKey !== undefined) {
          state.seenActionOps.add(dedupKey);
        }
        enqueueRecord(sessionKey, state, {
          v: 1,
          kind: "action",
          at: event.at,
          n: count,
          ...(coreSessionId === undefined ? {} : { sid: coreSessionId }),
          ...(opKey === undefined ? {} : { op: opKey }),
        });
        return;
      }

      if (event.kind === "model:after") {
        const outcome = isPlainRecord(payload["outcome"])
          ? payload["outcome"]
          : null;
        if (outcome === null || outcome["outcome"] !== "success") {
          return;
        }
        const value = isPlainRecord(outcome["value"]) ? outcome["value"] : null;
        const usage =
          value !== null && isPlainRecord(value["usage"]) ? value["usage"] : null;
        const inputTokens = usage?.["inputTokens"];
        if (
          typeof inputTokens !== "number" ||
          !Number.isFinite(inputTokens) ||
          inputTokens <= 0
        ) {
          return;
        }
        const opKey = event.operationId ?? event.eventId;
        const dedupKey =
          opKey === undefined ? undefined : opDedupKey(opKey, coreSessionId);
        if (dedupKey !== undefined && state.seenCallOps.has(dedupKey)) {
          return;
        }
        if (dedupKey !== undefined) {
          state.seenCallOps.add(dedupKey);
        }
        const out = usage?.["outputTokens"];
        const hit = usage?.["cacheReadTokens"];
        const miss = usage?.["cacheMissTokens"];
        const rid = nonEmptyString(event.runId) ? event.runId : undefined;
        const model = modelLabelFrom(payload, value);
        enqueueRecord(sessionKey, state, {
          v: 1,
          kind: "call",
          at: event.at,
          in: inputTokens,
          ...(finiteNonNegative(out) ? { out } : {}),
          ...(finiteNonNegative(hit) ? { hit } : {}),
          ...(finiteNonNegative(miss) ? { miss } : {}),
          ...(coreSessionId === undefined ? {} : { sid: coreSessionId }),
          ...(opKey === undefined ? {} : { op: opKey }),
          ...(rid === undefined ? {} : { rid }),
          ...(model === undefined ? {} : { model }),
        });
      }
    },

    async readSummary({
      sessionKey,
      coreSessionId,
      pausedIntervals,
      offlineIntervals,
      model,
      pricingWeights,
    }) {
      if (!SESSION_KEY_RE.test(sessionKey)) {
        return { sealedWindows: [], tailCalls: [], tailActions: [] };
      }
      const state = stateFor(sessionKey);
      await state.writeTail;
      await hydrateFromDisk(sessionKey, state);

      // Chronological appends and changes to exclusions can reuse the stable timestamp order.
      if (state.recordsNeedSort) {
        state.records.sort((a, b) => a.at - b.at);
        state.recordsNeedSort = false;
      }

      let recordedModel: string | undefined;
      if (model === undefined) {
        for (let i = state.records.length - 1; i >= 0; i--) {
          const record = state.records[i]!;
          if (
            record.kind === "call" &&
            (coreSessionId === undefined || record.sid === coreSessionId) &&
            record.model !== undefined
          ) {
            recordedModel = record.model;
            break;
          }
        }
      }
      const weights = resolveStehPricingWeights(
        model ?? recordedModel,
        pricingWeights
      );
      const pricingKey = weightsKey(weights);

      const excluded = [
        ...(pausedIntervals ?? []),
        ...(offlineIntervals ?? []),
      ];
      const excludedKey = excluded
        .map(({ from, to }) => `${from}:${to ?? ""}`)
        .join(",");
      const cached = state.summaryCache;
      if (
        cached !== undefined &&
        cached.revision === state.revision &&
        cached.coreSessionId === coreSessionId &&
        cached.excludedKey === excludedKey &&
        cached.weightsKey === pricingKey
      ) {
        return cached.summary;
      }
      const cacheSummary = (summary: SessionStehTelemetryView) => {
        for (const win of summary.sealedWindows) {
          if (win.breakdown !== undefined) Object.freeze(win.breakdown);
          Object.freeze(win);
        }
        Object.freeze(summary.sealedWindows);
        for (const samples of [summary.tailCalls, summary.tailActions]) {
          samples.forEach(Object.freeze);
          Object.freeze(samples);
        }
        if (summary.weights !== undefined) Object.freeze(summary.weights);
        if (summary.breakdown !== undefined) Object.freeze(summary.breakdown);
        if (summary.epochBalance !== undefined) Object.freeze(summary.epochBalance);
        state.summaryCache = {
          revision: state.revision,
          coreSessionId,
          excludedKey,
          weightsKey: pricingKey,
          summary: Object.freeze(summary),
        };
        return summary;
      };
      const intervals: { from: number; to: number }[] = [];
      for (const iv of excluded.sort((a, b) => a.from - b.from)) {
        const last = intervals.at(-1);
        const to = iv.to ?? Infinity;
        if (last !== undefined && iv.from <= last.to) {
          last.to = Math.max(last.to, to);
        } else {
          intervals.push({ from: iv.from, to });
        }
      }

      const segments: PersistedCallRecord[][] = [];
      const actions: PersistedActionRecord[] = [];
      const metrics = new Map<PersistedCallRecord, StehCallMetrics>();
      const epochs: StehEpoch[] = [];
      let current: PersistedCallRecord[] = [];
      let prev: PersistedCallRecord | undefined;
      let segmentPrev: PersistedCallRecord | undefined;
      let epochStartIn = 0;
      let epoch: StehEpoch | undefined;
      let intervalIdx = 0;
      for (const record of state.records) {
        if (coreSessionId !== undefined && record.sid !== coreSessionId) continue;
        while (intervalIdx < intervals.length && intervals[intervalIdx]!.to < record.at) {
          intervalIdx++;
        }
        if (intervalIdx < intervals.length && intervals[intervalIdx]!.from <= record.at) {
          continue;
        }
        if (record.kind === "action") {
          actions.push(record);
          continue;
        }
        const call = record;
        // Both calls survived exclusion. A gap separates them if the last interval
        // we passed started after the previous call.
        const crossedExcluded =
          prev !== undefined &&
          intervalIdx > 0 &&
          intervals[intervalIdx - 1]!.from > prev.at;
        const crossedRestart =
          prev !== undefined &&
          prev.sid !== undefined &&
          call.sid !== undefined &&
          prev.sid !== call.sid;
        const startsSegment =
          prev === undefined ||
          call.at - prev.at > STEH_MAX_GAP_MS ||
          crossedExcluded ||
          crossedRestart;
        let previousInSegment: PersistedCallRecord | undefined;
        if (startsSegment) {
          current = [call];
          segments.push(current);
          previousInSegment = undefined;
          epochStartIn = call.in;
          epoch = { calls: [call], startsByEviction: false };
          epochs.push(epoch);
        } else {
          previousInSegment = segmentPrev;
          const din = call.in - segmentPrev!.in;
          current.push(call);
          if (din < -STEH_EPOCH_RESET_DROP_TOKENS) {
            epochStartIn = call.in;
            epoch = { calls: [call], startsByEviction: true };
            epochs.push(epoch);
          } else {
            epoch!.calls.push(call);
          }
        }
        metrics.set(
          call,
          computeCallMetrics(call, previousInSegment, epochStartIn, weights)
        );
        segmentPrev = call;
        prev = call;
      }

      const latestSeg = segments.at(-1);
      if (latestSeg === undefined) {
        return cacheSummary({ sealedWindows: [], tailCalls: [], tailActions: [] });
      }

      const sealedWindows: StehSealedWindowView[] = [];
      let actionIdx = 0;
      let t = 0;
      for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
        const segment = segments[segIdx]!;
        const endAt = segment.at(-1)!.at;
        const nextSegStartAt = segments[segIdx + 1]?.[0].at ?? Infinity;
        const sealThrough =
          segment === latestSeg ? endAt : endAt + STEH_TAIL_SLACK_MS;
        let callIdx = 0;
        t = segment[0]!.at;
        while (t + STEH_WINDOW_MS <= sealThrough) {
          const windowEnd = t + STEH_WINDOW_MS;
          const firstCallIdx = callIdx;
          while (callIdx < segment.length && segment[callIdx]!.at < windowEnd) {
            callIdx++;
          }
          const slice = segment.slice(firstCallIdx, callIdx);
          if (slice.length === 0) {
            const steps = Math.max(
              1,
              Math.floor((segment[callIdx]!.at - t) / STEH_WINDOW_MS)
            );
            t += steps * STEH_WINDOW_MS;
            continue;
          }
          // Clamping at a restart keeps consecutive action ranges disjoint, even with tail slack.
          const actionEnd = Math.min(windowEnd, nextSegStartAt);
          while (actionIdx < actions.length && actions[actionIdx]!.at < t) {
            actionIdx++;
          }
          let actionCount = 0;
          while (actionIdx < actions.length && actions[actionIdx]!.at < actionEnd) {
            actionCount += actions[actionIdx++]!.n;
          }
          const spanMs =
            segment === latestSeg
              ? STEH_WINDOW_MS
              : Math.min(
                  STEH_WINDOW_MS,
                  Math.max(STEH_WINDOW_MS - STEH_TAIL_SLACK_MS, endAt - t)
                );
          const hourScale = 3_600_000 / spanMs;
          const windowMetrics = slice.map((item) => metrics.get(item)!);
          const eTokSum = windowMetrics.reduce((sum, item) => sum + item.eTok, 0);
          const runStarts = slice.reduce((count, item, index) => {
            if (item.rid === undefined) return count;
            const previousRid =
              index === 0 ? segment[firstCallIdx - 1]?.rid : slice[index - 1]!.rid;
            return item.rid === previousRid ? count : count + 1;
          }, 0);
          const hasRunIds = slice.some((item) => item.rid !== undefined);
          sealedWindows.push({
            endAt: Math.min(endAt, windowEnd - 1),
            actionsPerHour: actionCount * hourScale,
            eTokPerHour: eTokSum * hourScale,
            eTokPerCall: eTokSum / slice.length,
            callsPerHour: slice.length * hourScale,
            ...(hasRunIds ? { runsPerHour: runStarts * hourScale } : {}),
            ...(actionCount > 0 ? { eTokPerAction: eTokSum / actionCount } : {}),
            breakdown: meanBreakdown(windowMetrics),
          });
          t = windowEnd;
        }
      }

      const latestSegmentStartAt = latestSeg[0]!.at;
      const latestSegEndAt = latestSeg.at(-1)!.at;
      const tailWindowStartAt = t;
      const tailCallsCutoff = Math.min(
        tailWindowStartAt,
        latestSegEndAt - STEH_WINDOW_MS
      );
      let tailCallIdx = latestSeg.length;
      while (tailCallIdx > 0 && latestSeg[tailCallIdx - 1]!.at >= tailCallsCutoff) {
        tailCallIdx--;
      }
      const tailCalls: StehTailCallView[] = latestSeg
        .slice(tailCallIdx)
        .map((c) => ({
          at: c.at,
          eTok: metrics.get(c)!.eTok,
          ...(c.op === undefined ? {} : { operationId: c.op }),
          ...(c.rid === undefined ? {} : { runId: c.rid }),
          inputTokens: c.in,
          ...(c.hit === undefined ? {} : { cacheReadTokens: c.hit }),
          ...(c.miss === undefined ? {} : { cacheMissTokens: c.miss }),
          ...(c.out === undefined ? {} : { outputTokens: c.out }),
        }));
      while (actionIdx < actions.length && actions[actionIdx]!.at < tailWindowStartAt) {
        actionIdx++;
      }
      const tailActions: StehTailActionView[] = actions
        .slice(actionIdx)
        .map((a) => ({
          at: a.at,
          count: a.n,
          ...(a.op === undefined ? {} : { operationId: a.op }),
        }));

      const allMetrics = segments.flatMap((segment) =>
        segment.map((call) => metrics.get(call)!)
      );
      const epochBalance = computeEpochBalance(epochs, metrics, weights);
      return cacheSummary({
        firstAtMs: segments[0]![0]!.at,
        latestSegmentStartAt,
        tailWindowStartAt,
        sealedWindows,
        tailCalls,
        tailActions,
        weights,
        breakdown: meanBreakdown(allMetrics),
        ...(epochBalance === undefined ? {} : { epochBalance }),
      });
    },

    async flush(sessionKey) {
      if (sessionKey !== undefined) {
        await states.get(sessionKey)?.writeTail;
        return;
      }
      await Promise.all([...states.values()].map((s) => s.writeTail));
    },

    clear(sessionKey) {
      if (!SESSION_KEY_RE.test(sessionKey)) return;
      states.delete(sessionKey);
    },
  };
}
