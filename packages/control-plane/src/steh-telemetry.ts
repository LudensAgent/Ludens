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

import type { SessionObserverEvent } from "@ludens/composition/session-runtime";
import type {
  SessionStehTelemetryView,
  StehSealedWindowView,
  StehTailActionView,
  StehTailCallView,
  TimeIntervalView,
} from "@ludens/control-plane/api-types";
import { isMissingFileError } from "@ludens/control-plane/fs-errors";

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
          if (callOps.has(entry.op)) continue;
          callOps.add(entry.op);
        }
      } else if (entry.op !== undefined) {
        if (actionOps.has(entry.op)) continue;
        actionOps.add(entry.op);
      }
      merged.push(entry);
    }
    state.records = merged;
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
    state.records.push(record);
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
        if (opKey !== undefined && state.seenActionOps.has(opKey)) {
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
        if (opKey !== undefined) {
          state.seenActionOps.add(opKey);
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
        if (opKey !== undefined && state.seenCallOps.has(opKey)) {
          return;
        }
        if (opKey !== undefined) {
          state.seenCallOps.add(opKey);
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
      const isExcluded = (at: number): boolean =>
        excluded.some(
          (iv) => at >= iv.from && (iv.to === undefined || at <= iv.to)
        );
      const matchesLifecycle = (sid: string | undefined): boolean =>
        coreSessionId === undefined || sid === coreSessionId;

      const calls = state.records
        .filter(
          (rec): rec is PersistedCallRecord =>
            rec.kind === "call" &&
            matchesLifecycle(rec.sid) &&
            !isExcluded(rec.at)
        )
        .map((rec) => ({
          at: rec.at,
          eTok: computeEquivalentTokens(rec),
          ...(rec.op === undefined ? {} : { op: rec.op }),
        }))
        .sort((a, b) => a.at - b.at);

      if (calls.length === 0) {
        return { sealedWindows: [], tailCalls: [], tailActions: [] };
      }

      const actions = state.records
        .filter(
          (rec): rec is PersistedActionRecord =>
            rec.kind === "action" &&
            matchesLifecycle(rec.sid) &&
            !isExcluded(rec.at)
        )
        .sort((a, b) => a.at - b.at);

      const countActionsIn = (from: number, to: number): number =>
        actions.reduce(
          (sum, act) => (act.at >= from && act.at < to ? sum + act.n : sum),
          0
        );

      const segments: Array<typeof calls> = [];
      for (const call of calls) {
        const current = segments.at(-1);
        const prev = current?.at(-1);
        const crossedExcluded =
          prev !== undefined &&
          excluded.some((iv) => iv.from > prev.at && iv.from < call.at);
        if (
          current === undefined ||
          prev === undefined ||
          call.at - prev.at > STEH_MAX_GAP_MS ||
          crossedExcluded
        ) {
          segments.push([call]);
        } else {
          current.push(call);
        }
      }

      const sealedWindows: StehSealedWindowView[] = [];
      for (let segIdx = 0; segIdx < segments.length - 1; segIdx += 1) {
        const segment = segments[segIdx]!;
        const startAt = segment[0]!.at;
        const endAt = segment.at(-1)!.at;
        for (
          let t = startAt;
          t + STEH_WINDOW_MS <= endAt + STEH_TAIL_SLACK_MS;
          t += STEH_WINDOW_MS
        ) {
          const slice = segment.filter(
            (c) => c.at >= t && c.at < t + STEH_WINDOW_MS
          );
          const spanMs = Math.min(
            STEH_WINDOW_MS,
            Math.max(STEH_WINDOW_MS - STEH_TAIL_SLACK_MS, endAt - t)
          );
          const hourScale = 3_600_000 / spanMs;
          const eTokSum = slice.reduce((sum, item) => sum + item.eTok, 0);
          sealedWindows.push({
            endAt: Math.min(endAt, t + STEH_WINDOW_MS - 1),
            actionsPerHour: countActionsIn(t, t + STEH_WINDOW_MS) * hourScale,
            eTokPerHour: eTokSum * hourScale,
            eTokPerCall: eTokSum / slice.length,
          });
        }
      }

      const latestSeg = segments.at(-1)!;
      const latestSegmentStartAt = latestSeg[0]!.at;
      const latestSegEndAt = latestSeg.at(-1)!.at;
      let t = latestSegmentStartAt;
      while (t + STEH_WINDOW_MS <= latestSegEndAt) {
        const slice = latestSeg.filter(
          (c) => c.at >= t && c.at < t + STEH_WINDOW_MS
        );
        const hourScale = 3_600_000 / STEH_WINDOW_MS;
        const eTokSum = slice.reduce((sum, item) => sum + item.eTok, 0);
        sealedWindows.push({
          endAt: t + STEH_WINDOW_MS - 1,
          actionsPerHour: countActionsIn(t, t + STEH_WINDOW_MS) * hourScale,
          eTokPerHour: eTokSum * hourScale,
          eTokPerCall: eTokSum / slice.length,
        });
        t += STEH_WINDOW_MS;
      }

      const tailWindowStartAt = t;
      const tailCallsCutoff = Math.min(
        tailWindowStartAt,
        latestSegEndAt - STEH_WINDOW_MS
      );
      const tailCalls: StehTailCallView[] = latestSeg
        .filter((c) => c.at >= tailCallsCutoff)
        .map((c) => ({
          at: c.at,
          eTok: c.eTok,
          ...(c.op === undefined ? {} : { operationId: c.op }),
        }));
      const tailActions: StehTailActionView[] = actions
        .filter((a) => a.at >= tailWindowStartAt)
        .map((a) => ({
          at: a.at,
          count: a.n,
          ...(a.op === undefined ? {} : { operationId: a.op }),
        }));

      return {
        firstAtMs: calls[0]!.at,
        latestSegmentStartAt,
        tailWindowStartAt,
        sealedWindows,
        tailCalls,
        tailActions,
      };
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
