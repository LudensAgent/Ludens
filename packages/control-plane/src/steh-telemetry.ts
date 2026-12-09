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
const STEH_HIT_WEIGHT = 0.1;
const STEH_MISS_WEIGHT = 1.0;
const STEH_OUT_WEIGHT = 1.5;
const STEH_WINDOW_MS = 120_000;
const STEH_TAIL_SLACK_MS = 15_000;
const STEH_MAX_GAP_MS = 120_000;
const MAX_PENDING_BATCHES = 64;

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

function opDedupKey(op: string, sid: string | undefined): string {
  return sid === undefined ? op : `${sid}\0${op}`;
}

function countActionTools(toolNames: unknown): number {
  if (!Array.isArray(toolNames)) return 0;
  return toolNames.filter(
    (name): name is string =>
      typeof name === "string" && STEH_ACTION_TOOLS.has(name)
  ).length;
}

function computeEquivalentTokens(record: PersistedCallRecord): number {
  const hit = record.hit ?? 0;
  const miss = record.miss ?? Math.max(0, record.in - hit);
  const out = record.out ?? 0;
  return (
    STEH_HIT_WEIGHT * hit + STEH_MISS_WEIGHT * miss + STEH_OUT_WEIGHT * out
  );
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
        });
      }
    },

    async readSummary({
      sessionKey,
      coreSessionId,
      pausedIntervals,
      offlineIntervals,
    }) {
      if (!SESSION_KEY_RE.test(sessionKey)) {
        return { sealedWindows: [], tailCalls: [], tailActions: [] };
      }
      const state = stateFor(sessionKey);
      await state.writeTail;
      await hydrateFromDisk(sessionKey, state);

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
        cached.excludedKey === excludedKey
      ) {
        return cached.summary;
      }
      const cacheSummary = (summary: SessionStehTelemetryView) => {
        for (const samples of [summary.sealedWindows, summary.tailCalls, summary.tailActions]) {
          samples.forEach(Object.freeze);
          Object.freeze(samples);
        }
        state.summaryCache = {
          revision: state.revision,
          coreSessionId,
          excludedKey,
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

      // Chronological appends and changes to exclusions can reuse the stable timestamp order.
      if (state.recordsNeedSort) {
        state.records.sort((a, b) => a.at - b.at);
        state.recordsNeedSort = false;
      }
      const segments: PersistedCallRecord[][] = [];
      const actions: PersistedActionRecord[] = [];
      let current: PersistedCallRecord[] = [];
      let prev: PersistedCallRecord | undefined;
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
        if (
          prev === undefined ||
          call.at - prev.at > STEH_MAX_GAP_MS ||
          crossedExcluded ||
          crossedRestart
        ) {
          current = [call];
          segments.push(current);
        } else {
          current.push(call);
        }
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
          const eTokSum = slice.reduce(
            (sum, item) => sum + computeEquivalentTokens(item),
            0
          );
          sealedWindows.push({
            endAt: Math.min(endAt, windowEnd - 1),
            actionsPerHour: actionCount * hourScale,
            eTokPerHour: eTokSum * hourScale,
            eTokPerCall: eTokSum / slice.length,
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
          eTok: computeEquivalentTokens(c),
          ...(c.op === undefined ? {} : { operationId: c.op }),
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

      return cacheSummary({
        firstAtMs: segments[0]![0]!.at,
        latestSegmentStartAt,
        tailWindowStartAt,
        sealedWindows,
        tailCalls,
        tailActions,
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
