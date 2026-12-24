/**
 * Operator-facing developer evaluation / scoring manager for Ludens sessions.
 *
 * Strictly isolated from Agent prompts, memory, and decision loops. Manages:
 * 1. Per-session evaluation history (`evaluation-history.jsonl`) and latest
 *    full report (`evaluation-latest.json`).
 * 2. Universal execution invocation collection from `skill-metrics/invocations.jsonl`
 *    with fallback to `sessionStorage.listExecutions`.
 * 3. Hybrid real-time sampling (auto-save stat probe + periodic live-memory
 *    snapshots when the adapter supports both) and SSE `evaluation.updated`
 *    broadcasts.
 */

import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

import {
  resolveAdapterEvaluationSupport,
  validateAdapterEvaluationReport,
  type AdapterEvaluationReport,
  type AdapterEvaluationSpec,
  type EvaluationInvocationFact,
  type EvaluationMode,
  type GameAdapterHost,
} from "@ludensagent/composition/adapter-module";
import type { AdapterCatalog } from "@ludensagent/composition/packages";
import type { SessionService } from "@ludensagent/composition/session-service";
import { assertSafePathSegment, type DeploymentStores } from "@ludensagent/composition/stores";
import type {
  EvaluationHistoryPointView,
  SessionEvaluationView,
} from "@ludensagent/control-plane/api-types";
import type { EventHub } from "@ludensagent/control-plane/event-hub";
import { isMissingFileError } from "@ludensagent/control-plane/fs-errors";
import { HttpError } from "@ludensagent/control-plane/http";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";

export const MAX_EVALUATION_UPLOAD_BYTES = 24 * 1024 * 1024;
export const MAX_EVALUATION_HISTORY_POINTS = 500;
const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_LIVE_INTERVAL_MS = 60_000;
/** Grace window (ms) tolerating coarse filesystem mtime granularity against `session.createdAt`. */
const PRE_SESSION_SAVE_GRACE_MS = 2_000;

export interface SessionEvaluationRunInput {
  readonly mode?: EvaluationMode;
  readonly upload?: {
    readonly filename: string;
    readonly bytes: Uint8Array;
  };
}

export interface SessionEvaluationManager {
  read(sessionKey: string): Promise<SessionEvaluationView>;
  evaluateNow(
    sessionKey: string,
    input?: SessionEvaluationRunInput
  ): Promise<SessionEvaluationView>;
  startWatching(sessionKey: string): void;
  stopWatching(sessionKey: string): void;
  clear(sessionKey: string): Promise<void>;
  close(): void;
}

export interface CreateSessionEvaluationManagerOptions {
  readonly dataDir: string;
  readonly service: Pick<SessionService, "get" | "spec" | "adapterHost">;
  readonly stores: Pick<DeploymentStores, "sessionStorage" | "journal">;
  readonly catalog: AdapterCatalog;
  readonly events?: Pick<EventHub, "publish">;
  readonly clock?: () => number;
  readonly pollIntervalMs?: number;
  readonly liveIntervalMs?: number;
}

function toHistoryPoint(report: AdapterEvaluationReport): EvaluationHistoryPointView {
  const dimensionScores: Record<string, number | null> = {};
  for (const dim of report.dimensions) {
    dimensionScores[dim.id] = dim.score;
  }
  return {
    evaluatedAt: report.evaluatedAt,
    gameTimeLabel: report.gameTimeLabel,
    gameTimeNumeric: report.gameTimeNumeric,
    sourceKind: report.sourceKind,
    sourceRef: report.sourceRef,
    provenance: report.provenance,
    score: report.overall.score,
    maxScore: report.overall.maxScore,
    ...(report.overall.grade === undefined ? {} : { grade: report.overall.grade }),
    ...(report.overall.tier === undefined ? {} : { tier: report.overall.tier }),
    dimensionScores,
  };
}

function sameHistoryPoint(
  left: EvaluationHistoryPointView | undefined,
  right: EvaluationHistoryPointView
): boolean {
  if (left === undefined) return false;
  return (
    left.sourceKind === right.sourceKind &&
    left.sourceRef === right.sourceRef &&
    left.gameTimeLabel === right.gameTimeLabel &&
    left.score === right.score &&
    left.grade === right.grade
  );
}

function sessionEvalDir(dataDir: string, sessionKey: string): string {
  assertSafePathSegment(sessionKey, "sessionKey");
  return join(resolve(dataDir, "sessions"), sessionKey);
}

async function readProbeMtimeMs(path: string | undefined): Promise<number | undefined> {
  if (path === undefined) return undefined;
  try {
    const info = await stat(path);
    return Number.isFinite(info.mtimeMs) ? info.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

async function hasEvaluatedSaveAtOrAfter(
  dir: string,
  sourceRef: string,
  mtimeMs: number
): Promise<boolean> {
  const history = await readHistoryPoints(dir);
  return history.some(
    (point) =>
      point.sourceKind === "save_file" &&
      point.sourceRef === sourceRef &&
      point.evaluatedAt >= mtimeMs
  );
}

async function readLatestReport(
  dir: string
): Promise<AdapterEvaluationReport | null> {
  try {
    const raw = await readFile(join(dir, "evaluation-latest.json"), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return validateAdapterEvaluationReport(parsed) === undefined
      ? (parsed as AdapterEvaluationReport)
      : null;
  } catch {
    return null;
  }
}

async function readHistoryPoints(
  dir: string
): Promise<EvaluationHistoryPointView[]> {
  let raw: string;
  try {
    raw = await readFile(join(dir, "evaluation-history.jsonl"), "utf8");
  } catch {
    return [];
  }
  const points: EvaluationHistoryPointView[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      const parsed = JSON.parse(trimmed) as Partial<EvaluationHistoryPointView>;
      if (
        typeof parsed.evaluatedAt === "number" &&
        typeof parsed.gameTimeLabel === "string" &&
        typeof parsed.gameTimeNumeric === "number" &&
        typeof parsed.score === "number" &&
        typeof parsed.maxScore === "number" &&
        typeof parsed.sourceKind === "string" &&
        typeof parsed.sourceRef === "string" &&
        typeof parsed.provenance === "string" &&
        typeof parsed.dimensionScores === "object" &&
        parsed.dimensionScores !== null &&
        !Array.isArray(parsed.dimensionScores)
      ) {
        points.push(parsed as EvaluationHistoryPointView);
      }
    } catch {
      // Ignore partial or malformed trailing line cleanly.
    }
  }
  return points.slice(-MAX_EVALUATION_HISTORY_POINTS);
}

async function persistReport(
  dir: string,
  report: AdapterEvaluationReport
): Promise<EvaluationHistoryPointView[]> {
  await mkdir(dir, { recursive: true });
  const latestPath = join(dir, "evaluation-latest.json");
  const tempPath = `${latestPath}.tmp.${String(process.pid)}.${randomUUID()}`;
  await writeFile(tempPath, JSON.stringify(report), "utf8");
  await rename(tempPath, latestPath);

  const history = await readHistoryPoints(dir);
  const point = toHistoryPoint(report);
  const last = history.at(-1);
  if (!sameHistoryPoint(last, point)) {
    history.push(point);
    const historyPath = join(dir, "evaluation-history.jsonl");
    if (history.length > MAX_EVALUATION_HISTORY_POINTS) {
      const trimmed = history.slice(-MAX_EVALUATION_HISTORY_POINTS);
      const historyTempPath = `${historyPath}.tmp.${String(process.pid)}.${randomUUID()}`;
      await writeFile(
        historyTempPath,
        `${trimmed.map((row) => JSON.stringify(row)).join("\n")}\n`,
        "utf8"
      );
      await rename(historyTempPath, historyPath);
      return trimmed;
    }
    await appendFile(historyPath, `${JSON.stringify(point)}\n`, "utf8");
  }
  return history;
}

async function readSessionInvocations(
  dataDir: string,
  sessionKey: string,
  coreSessionId: string | undefined,
  stores: Pick<DeploymentStores, "sessionStorage" | "journal">
): Promise<readonly EvaluationInvocationFact[]> {
  const dir = sessionEvalDir(dataDir, sessionKey);
  const metricsPath = join(dir, "skill-metrics", "invocations.jsonl");
  try {
    const raw = await readFile(metricsPath, "utf8");
    const byId = new Map<string, EvaluationInvocationFact>();
    const unkeyed: EvaluationInvocationFact[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (
          typeof parsed["skillId"] === "string" &&
          typeof parsed["status"] === "string"
        ) {
          const fact: EvaluationInvocationFact = {
            skillId: parsed["skillId"],
            ...(typeof parsed["kind"] === "string" ? { kind: parsed["kind"] } : {}),
            status: parsed["status"],
            ...(typeof parsed["errorCode"] === "string"
              ? { errorCode: parsed["errorCode"] }
              : {}),
            ...(typeof parsed["summary"] === "string"
              ? { summary: parsed["summary"] }
              : {}),
          };
          const recordId = parsed["id"];
          if (typeof recordId === "string" && recordId.length > 0) {
            if (byId.has(recordId)) byId.delete(recordId);
            byId.set(recordId, fact);
          } else {
            unkeyed.push(fact);
          }
        }
      } catch {
        // Ignore malformed lines.
      }
    }
    return [...byId.values(), ...unkeyed];
  } catch (error) {
    if (!isMissingFileError(error)) {
      return [];
    }
  }

  if (coreSessionId === undefined) {
    return [];
  }
  const refs = await stores.sessionStorage
    .read((session) => session.sessions.listExecutions(coreSessionId))
    .catch(() => []);
  const results: EvaluationInvocationFact[] = [];
  for (const ref of refs) {
    const journal = await stores.journal
      .get(ref.externalExecutionId)
      .catch(() => null);
    const skillId = ref.capability ?? journal?.capability ?? "unknown";
    const status = ref.status ?? journal?.phase ?? "unknown";
    const errorCode = journal?.lastIssue?.code;
    results.push({
      skillId,
      kind: "base",
      status,
      ...(errorCode === undefined ? {} : { errorCode }),
    });
  }
  return results;
}

export function createSessionEvaluationManager(
  options: CreateSessionEvaluationManagerOptions
): SessionEvaluationManager {
  const clock = options.clock ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const liveIntervalMs = options.liveIntervalMs ?? DEFAULT_LIVE_INTERVAL_MS;
  const inFlight = new Map<
    string,
    { readonly mode: EvaluationMode; readonly promise: Promise<SessionEvaluationView> }
  >();
  const watchers = new Map<
    string,
    {
      readonly timer: ReturnType<typeof setInterval>;
      readonly kickoff: ReturnType<typeof setTimeout>;
      lastSaveStamp: string | undefined;
      lastEvaluatedAt: number;
    }
  >();
  const closeController = new AbortController();
  let closed = false;

  const resolveAdapterEvaluation = async (
    sessionKey: string
  ): Promise<{
    readonly state: NonNullable<Awaited<ReturnType<SessionService["get"]>>>;
    readonly specRecord: Awaited<ReturnType<SessionService["spec"]>>;
    readonly evaluationSpec: AdapterEvaluationSpec | undefined;
  }> => {
    const state = await options.service.get(sessionKey);
    if (state === null) {
      throw new HttpError(404, "session_not_found", `session ${sessionKey} was not found`);
    }
    const specRecord = await options.service.spec(sessionKey);
    const entry =
      options.catalog.get(state.packageId, state.adapterVersion) ??
      options.catalog.get(state.packageId);
    if (entry === undefined) {
      return { state, specRecord, evaluationSpec: undefined };
    }
    const supported = resolveAdapterEvaluationSupport(entry.module);
    return {
      state,
      specRecord,
      evaluationSpec: supported ? entry.module.evaluation : undefined,
    };
  };

  const evaluatorMeta = (spec: AdapterEvaluationSpec) => ({
    evaluatorId: spec.evaluatorId,
    displayName: spec.displayName,
    supportedSources: spec.supportedSources,
    ...(spec.saveFileExtensions === undefined
      ? {}
      : { saveFileExtensions: spec.saveFileExtensions }),
  });

  const runEvaluation = async (
    sessionKey: string,
    input: SessionEvaluationRunInput = {}
  ): Promise<SessionEvaluationView> => {
    const requestedMode: EvaluationMode =
      input.upload !== undefined ? "save_file" : (input.mode ?? "auto");
    while (true) {
      const existing = inFlight.get(sessionKey);
      if (existing === undefined) break;
      if (input.upload === undefined && existing.mode === requestedMode) {
        return existing.promise;
      }
      await existing.promise.catch(() => undefined);
    }

    const task = (async (): Promise<SessionEvaluationView> => {
      const { state, specRecord, evaluationSpec } =
        await resolveAdapterEvaluation(sessionKey);
      if (evaluationSpec === undefined) {
        throw new HttpError(
          422,
          "not_supported",
          `adapter ${state.packageId} does not support developer evaluation`
        );
      }
      const mode: EvaluationMode = requestedMode;
      if (input.upload !== undefined) {
        if (input.upload.bytes.byteLength === 0) {
          throw new HttpError(400, "invalid_input", "uploaded save file is empty");
        }
        if (input.upload.bytes.byteLength > MAX_EVALUATION_UPLOAD_BYTES) {
          throw new HttpError(
            413,
            "payload_too_large",
            `uploaded save file exceeds ${String(MAX_EVALUATION_UPLOAD_BYTES)} bytes`
          );
        }
        const safeName = basename(input.upload.filename.trim());
        if (safeName.length === 0) {
          throw new HttpError(400, "invalid_input", "upload filename is required");
        }
        const allowedExts = evaluationSpec.saveFileExtensions;
        if (allowedExts !== undefined && allowedExts.length > 0) {
          const ext = extname(safeName).toLowerCase();
          if (!allowedExts.some((candidate) => candidate.toLowerCase() === ext)) {
            throw new HttpError(
              400,
              "invalid_input",
              `unsupported save file extension "${ext || "(none)"}"; expected ${allowedExts.join(", ")}`
            );
          }
        }
      }

      const invocations = await readSessionInvocations(
        options.dataDir,
        sessionKey,
        state.coreSessionId,
        options.stores
      );
      const liveHost: GameAdapterHost | undefined =
        options.service.adapterHost?.(sessionKey);

      let report: AdapterEvaluationReport;
      try {
        report = await evaluationSpec.evaluate({
          sessionKey,
          connection: specRecord?.connection,
          mode,
          ...(liveHost === undefined ? {} : { liveHost }),
          invocations,
          ...(input.upload === undefined
            ? {}
            : {
                uploadedSave: {
                  filename: basename(input.upload.filename.trim()),
                  bytes: input.upload.bytes,
                },
              }),
          signal: closeController.signal,
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const message =
          sanitizeOperatorError(
            error instanceof Error ? error.message : String(error)
          ) ?? "evaluation failed";
        throw new HttpError(422, "evaluation_failed", message);
      }

      const validationIssue = validateAdapterEvaluationReport(report);
      if (validationIssue !== undefined) {
        throw new HttpError(
          500,
          "evaluation_invalid",
          `adapter produced an invalid evaluation report: ${validationIssue}`
        );
      }

      const dir = sessionEvalDir(options.dataDir, sessionKey);
      const history = await persistReport(dir, report);
      const watcher = watchers.get(sessionKey);
      if (watcher !== undefined) {
        watcher.lastEvaluatedAt = clock();
      }

      options.events?.publish(
        "evaluation.updated",
        {
          sessionKey,
          evaluatedAt: report.evaluatedAt,
          gameTimeLabel: report.gameTimeLabel,
          sourceKind: report.sourceKind,
          sourceRef: report.sourceRef,
          provenance: report.provenance,
          score: report.overall.score,
          maxScore: report.overall.maxScore,
          ...(report.overall.grade === undefined ? {} : { grade: report.overall.grade }),
          ...(report.overall.tier === undefined ? {} : { tier: report.overall.tier }),
          label: report.overall.label,
        },
        { sessionKey, at: report.evaluatedAt }
      );

      return {
        sessionKey,
        supported: true,
        evaluator: evaluatorMeta(evaluationSpec),
        latest: report,
        history,
        updatedAt: report.evaluatedAt,
      };
    })();

    const entry = { mode: requestedMode, promise: task };
    inFlight.set(sessionKey, entry);
    try {
      return await task;
    } finally {
      if (inFlight.get(sessionKey) === entry) {
        inFlight.delete(sessionKey);
      }
    }
  };

  const pollSession = async (sessionKey: string): Promise<void> => {
    const watcher = watchers.get(sessionKey);
    if (closed || watcher === undefined || inFlight.has(sessionKey)) return;
    try {
      const { state, specRecord, evaluationSpec } =
        await resolveAdapterEvaluation(sessionKey);
      if (closed || watchers.get(sessionKey) !== watcher || evaluationSpec === undefined) return;
      if (evaluationSpec.probeLatestSave !== undefined) {
        const probe = await evaluationSpec.probeLatestSave(specRecord?.connection);
        if (closed || watchers.get(sessionKey) !== watcher) return;
        if (probe !== undefined && probe.stamp !== watcher.lastSaveStamp) {
          const mtimeMs = await readProbeMtimeMs(probe.path);
          if (closed || watchers.get(sessionKey) !== watcher) return;
          const isPreSession =
            mtimeMs !== undefined &&
            mtimeMs < state.createdAt - PRE_SESSION_SAVE_GRACE_MS;
          const alreadyEvaluatedOnRestart =
            !isPreSession &&
            watcher.lastSaveStamp === undefined &&
            mtimeMs !== undefined &&
            (await hasEvaluatedSaveAtOrAfter(
              sessionEvalDir(options.dataDir, sessionKey),
              probe.sourceRef,
              mtimeMs
            ));
          if (closed || watchers.get(sessionKey) !== watcher) return;
          if (isPreSession || alreadyEvaluatedOnRestart) {
            watcher.lastSaveStamp = probe.stamp;
          } else {
            try {
              await runEvaluation(sessionKey, { mode: "save_file" });
              if (!closed && watchers.get(sessionKey) === watcher) {
                watcher.lastSaveStamp = probe.stamp;
              }
              return;
            } catch {
              if (closed || watchers.get(sessionKey) !== watcher) return;
              watcher.lastSaveStamp = probe.stamp;
              // Fall through so live_memory sampling still proceeds when a
              // discovered save fails validation (e.g., foreign campaign).
            }
          }
        }
      }
      const now = clock();
      const canLive =
        evaluationSpec.supportedSources.includes("live_memory") &&
        options.service.adapterHost?.(sessionKey) !== undefined;
      if (
        canLive &&
        (watcher.lastEvaluatedAt === 0 ||
          now - watcher.lastEvaluatedAt >= liveIntervalMs)
      ) {
        await runEvaluation(sessionKey, { mode: "live_memory" });
      }
    } catch {
      // Background developer sampling must never crash or interfere with Session runs.
    }
  };

  return {
    async read(sessionKey) {
      const { evaluationSpec } = await resolveAdapterEvaluation(sessionKey);
      if (evaluationSpec === undefined) {
        return {
          sessionKey,
          supported: false,
          latest: null,
          history: [],
          updatedAt: null,
        };
      }
      const dir = sessionEvalDir(options.dataDir, sessionKey);
      const [latest, history] = await Promise.all([
        readLatestReport(dir),
        readHistoryPoints(dir),
      ]);
      return {
        sessionKey,
        supported: true,
        evaluator: evaluatorMeta(evaluationSpec),
        latest,
        history,
        updatedAt: latest?.evaluatedAt ?? history.at(-1)?.evaluatedAt ?? null,
      };
    },

    evaluateNow(sessionKey, input) {
      return runEvaluation(sessionKey, input);
    },

    startWatching(sessionKey) {
      if (closed || watchers.has(sessionKey)) return;
      const timer = setInterval(() => {
        void pollSession(sessionKey);
      }, pollIntervalMs);
      timer.unref?.();
      const kickoff = setTimeout(() => {
        void pollSession(sessionKey);
      }, Math.min(2_000, pollIntervalMs));
      kickoff.unref?.();
      watchers.set(sessionKey, {
        timer,
        kickoff,
        lastSaveStamp: undefined,
        lastEvaluatedAt: 0,
      });
    },

    stopWatching(sessionKey) {
      const watcher = watchers.get(sessionKey);
      if (watcher === undefined) return;
      clearInterval(watcher.timer);
      clearTimeout(watcher.kickoff);
      watchers.delete(sessionKey);
    },

    async clear(sessionKey) {
      const watcher = watchers.get(sessionKey);
      if (watcher !== undefined) {
        clearInterval(watcher.timer);
        clearTimeout(watcher.kickoff);
        watchers.delete(sessionKey);
      }
      try {
        const dir = sessionEvalDir(options.dataDir, sessionKey);
        await Promise.all([
          rm(join(dir, "evaluation-latest.json"), { force: true }),
          rm(join(dir, "evaluation-history.jsonl"), { force: true }),
        ]);
      } catch {
        // Ignore missing session directory during cleanup.
      }
    },

    close() {
      closed = true;
      closeController.abort();
      for (const watcher of watchers.values()) {
        clearInterval(watcher.timer);
        clearTimeout(watcher.kickoff);
      }
      watchers.clear();
    },
  };
}
