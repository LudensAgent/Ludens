import { join } from "node:path";
import {
  DEFAULT_AFFECT_VECTOR,
  MINOR_SETBACK_FRUSTRATION_DELTA,
  applyAffectEvent,
  computeNextReviewCooldownMs,
  evaluateAffectReview,
  parseAffectCognitionState,
  parseAffectVector,
  relaxAffect,
  resolveAffectConfig,
  type AffectCognitionState,
  type AffectDriver,
  type AffectMode,
  type AffectReviewClock,
  type AffectStageHistoryEntry,
  type AffectStageSnapshot,
  type AffectVector,
} from "@ludensagent/cognitive-resources/cognition/affect";
import type { ContextSignal } from "@ludensagent/core/context";
import {
  STALE_SUMMARY_REVISION_LAG,
  type AgendaItemSummary,
  type WorkingContext,
  type WorkingContextAnchor,
  type WorkingContextConstraint,
  type WorkingContextFinding,
  type WorkingContextSummary,
} from "@ludensagent/core/context-state";
import type { GameSignal } from "@ludensagent/core/events";
import { computeOnlineElapsedMs, type OfflineTimeInterval } from "@ludensagent/composition/goal-progress";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { CompositionStoreError, type SessionAffectConfig } from "@ludensagent/composition/profiles";

const REPETITION_AFFECT_COOLDOWN_MS = 90_000;
const MINOR_SETBACK_COOLDOWN_MS = 30_000;
const FATAL_HIT_DEDUPE_WINDOW_MS = 5_000;
const NOVELTY_COOLDOWN_MS = 120_000;
const DIMENSION_NOVELTY_COOLDOWN_MS = 600_000;

type Intervals = readonly OfflineTimeInterval[];
interface Observation {
  at: number;
  offlineIntervals: Intervals;
  pausedIntervals: Intervals;
}

export interface ConstraintAuditItem {
  readonly id: string;
  readonly text: string;
  readonly appliesWhen?: string;
  readonly missingAppliesWhen?: true;
  readonly revisitWhen?: string;
  readonly missingRevisitWhen?: true;
  readonly ageMinutes?: number;
}

export interface AnchorAuditItem {
  readonly id: string;
  readonly label: string;
  readonly location: string;
  readonly space?: string;
  readonly note?: string;
  readonly ageMinutes?: number;
}

export interface FindingAuditItem {
  readonly id: string;
  readonly kind: WorkingContextFinding["kind"];
  readonly statement: string;
  readonly ageMinutes?: number;
}

export interface StageMethodAuditItem {
  readonly workspaceId: string;
  readonly currentMethod: string;
  readonly methodRevision: number;
  readonly workspaceRevision: number;
  readonly stale: boolean;
}

export function summarizeCurrentMethodForAudit(
  ws: WorkingContext | null | undefined,
): StageMethodAuditItem | undefined {
  if (!ws || ws.lifecycle !== "open" || ws.horizon === "project") return undefined;
  const text = ws.currentMethod?.trim();
  if (!text) return undefined;
  const methodRevision = ws.currentMethodRevision ?? 1;
  const summaryRevision = ws.summaryRevision ?? 1;
  const methodLag = Math.max(0, ws.revision - methodRevision);
  const stale =
    (ws.summary.length > 0 && summaryRevision > methodRevision) ||
    methodLag >= STALE_SUMMARY_REVISION_LAG;
  return {
    workspaceId: ws.workspaceId,
    currentMethod: text.slice(0, 160),
    methodRevision,
    workspaceRevision: ws.revision,
    stale,
  };
}

export function summarizeAnchorsForAudit(
  anchors: readonly WorkingContextAnchor[],
  now: number,
  limit = 12,
): readonly AnchorAuditItem[] {
  return anchors.slice(-limit).map(({ id, label, location, space, note, createdAt }) => ({
    id,
    label: label.slice(0, 80),
    location: location.slice(0, 120),
    ...(space !== undefined ? { space } : {}),
    ...(note !== undefined ? { note: note.slice(0, 140) } : {}),
    ...(now >= createdAt ? { ageMinutes: Math.round((now - createdAt) / 60_000) } : {}),
  }));
}

export function summarizeFindingsForAudit(
  findings: readonly WorkingContextFinding[],
  now: number,
  limit = 8,
): readonly FindingAuditItem[] {
  return findings.slice(-limit).map(({ id, kind, statement, createdAt }) => ({
    id,
    kind,
    statement: statement.slice(0, 160),
    ...(now >= createdAt ? { ageMinutes: Math.round((now - createdAt) / 60_000) } : {}),
  }));
}

export function summarizeConstraintsForAudit(
  constraints: readonly WorkingContextConstraint[],
  now: number,
  limit = 6,
): readonly ConstraintAuditItem[] {
  return constraints.slice(0, limit).map(({ id, text, appliesWhen, revisitWhen, createdAt }) => ({
    id,
    text: text.slice(0, 160),
    ...(appliesWhen ? { appliesWhen } : { missingAppliesWhen: true as const }),
    ...(revisitWhen ? { revisitWhen } : { missingRevisitWhen: true as const }),
    ...(createdAt !== undefined && now >= createdAt
      ? { ageMinutes: Math.round((now - createdAt) / 60_000) }
      : {}),
  }));
}

export function classifySignalForAffect(signal: GameSignal) {
  const type = signal.type;
  const detail = signal.summary;
  if ((signal.urgency === "critical" || signal.urgency === "high") && /(?:^|\.)(?:death|died|defeated|fatal)$/i.test(type))
    return { event: { type: "severe_setback" }, driverKind: "severe_setback", detail } as const;
  if (/(?:^|\.)(?:hurt|damage|damaged|injured)$/i.test(type))
    return { event: { type: "minor_setback" }, driverKind: "minor_setback", detail } as const;
  if (/(?:^|\.)dimension_changed$/i.test(type))
    return { event: { type: "novelty", strength: 0.35 }, driverKind: "novelty", noveltyScope: "dimension", detail } as const;
  if (/(?:^|\.)(?:discovery|discovered|milestone|advancement)$/i.test(type))
    return { event: { type: "novelty", strength: 1 }, driverKind: "novelty", noveltyScope: "general", detail } as const;
  return undefined;
}

export interface AffectControllerOptions {
  readonly sessionKey: string;
  readonly sessionDir: string;
  readonly config: SessionAffectConfig;
  readonly clock?: () => number;
  readonly rand?: () => number;
}

function counter(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid affect-state " + name);
  return value;
}

/** Session-owned factual model. Workspace and agenda inputs are read-only observations. */
export class AffectSessionController {
  private readonly options: AffectControllerOptions;
  private readonly path: string;
  private readonly config;
  private vector: AffectVector = DEFAULT_AFFECT_VECTOR;
  private lastMode: AffectMode = "idle";
  private updatedAt: number;
  private stage: AffectStageSnapshot | undefined;
  private recentStages: readonly AffectStageHistoryEntry[] = [];
  private recentDrivers: readonly AffectDriver[] = [];
  private executions: { ok: boolean; skillId: string; frontierExpanded?: true; externalProgress?: true }[] = [];
  private stageStartedAt = 0;
  private lastProgressAt = 0;
  private milestoneDone = 0;
  private milestoneWorkspaceId?: string;
  private stagesCompletedSinceMilestoneProgress = 0;
  private lastMilestoneReviewStages = 0;
  private lastFrontierNoveltyTier = 0;
  private reviewClock: AffectReviewClock = {
    lastReviewOnlineMs: 0,
    lastReviewTotalRuns: 0,
    cooldownOnlineMs: 0,
    totalOnlineMs: 0,
    totalRuns: 0,
  };
  private lastMinorSetbackAt: number | undefined;
  private pendingMinorSetbackAt: number | undefined;
  private lastNoveltyAt: number | undefined;
  private lastDimensionNoveltyAt: number | undefined;
  private lastRepetitionAffectAt: number | undefined;
  private lastReviewAt: number | undefined;
  private sequence = 0;
  private pendingEscalation = false;
  private pendingWrite = Promise.resolve();

  constructor(options: AffectControllerOptions) {
    this.options = options;
    this.path = join(options.sessionDir, "affect-state.json");
    const { enabled: _enabled, ...overrides } = options.config;
    this.config = resolveAffectConfig(overrides);
    this.updatedAt = (options.clock ?? Date.now)();
  }

  async load(observingSince?: number) {
    const raw = await readJsonFile(this.path);
    if (raw === undefined) return;
    if (!raw || typeof raw !== "object" || !("state" in raw)) throw new Error("Invalid affect-state");
    const row = raw as Record<string, unknown>;
    const state = parseAffectCognitionState(row.state);
    if (
      !state.reviewClock ||
      (state.stage && (!state.stage.workspaceId || !state.stage.goal)) ||
      state.now === undefined ||
      !Array.isArray(row.executions) ||
      typeof row.pendingEscalation !== "boolean"
    )
      throw new Error("Incomplete affect-state");
    this.executions = row.executions.slice(-this.config.recentFailureWindow).map((sample: unknown) => {
      if (
        !sample ||
        typeof sample !== "object" ||
        !("ok" in sample) ||
        typeof sample.ok !== "boolean" ||
        !("skillId" in sample) ||
        typeof sample.skillId !== "string"
      )
        throw new Error("Invalid affect-state execution");
      const frontierExpanded = "frontierExpanded" in sample ? sample.frontierExpanded : undefined;
      if (frontierExpanded !== undefined && typeof frontierExpanded !== "boolean")
        throw new Error("Invalid affect-state execution");
      const externalProgress = "externalProgress" in sample ? sample.externalProgress : undefined;
      if (externalProgress !== undefined && typeof externalProgress !== "boolean")
        throw new Error("Invalid affect-state execution");
      return {
        ok: sample.ok,
        skillId: sample.skillId,
        ...(frontierExpanded ? { frontierExpanded: true } : {}),
        ...(externalProgress ? { externalProgress: true } : {}),
      };
    });
    this.vector = state.vector;
    this.updatedAt = Math.max(state.now, observingSince ?? state.now);
    this.stage = state.stage;
    this.recentStages = (state.recentStages ?? []).slice(-12);
    this.recentDrivers = (state.recentDrivers ?? []).slice(-8);
    this.reviewClock = state.reviewClock;
    this.pendingEscalation = row.pendingEscalation;
    this.stageStartedAt = counter(row.stageStartedAt, "stageStartedAt");
    this.lastProgressAt = counter(row.lastProgressAt, "lastProgressAt");
    this.milestoneDone = counter(row.milestoneDone, "milestoneDone");
    if (row.milestoneWorkspaceId !== undefined && typeof row.milestoneWorkspaceId !== "string")
      throw new Error("Invalid affect-state milestoneWorkspaceId");
    this.milestoneWorkspaceId = row.milestoneWorkspaceId;
    this.stagesCompletedSinceMilestoneProgress = row.stagesCompletedSinceMilestoneProgress === undefined
      ? 0 : counter(row.stagesCompletedSinceMilestoneProgress, "stagesCompletedSinceMilestoneProgress");
    this.lastMilestoneReviewStages = state.lastMilestoneReviewStages ?? 0;
    this.lastFrontierNoveltyTier = row.lastFrontierNoveltyTier === undefined
      ? 0 : counter(row.lastFrontierNoveltyTier, "lastFrontierNoveltyTier");
    this.sequence = counter(row.sequence, "sequence");
    this.lastReviewAt =
      row.lastReviewAt === undefined ? undefined : counter(row.lastReviewAt, "lastReviewAt");
    this.lastMinorSetbackAt =
      row.lastMinorSetbackAt === undefined
        ? undefined
        : counter(row.lastMinorSetbackAt, "lastMinorSetbackAt");
    this.lastNoveltyAt =
      row.lastNoveltyAt === undefined ? undefined : counter(row.lastNoveltyAt, "lastNoveltyAt");
    this.lastDimensionNoveltyAt =
      row.lastDimensionNoveltyAt === undefined ? undefined : counter(row.lastDimensionNoveltyAt, "lastDimensionNoveltyAt");
    this.lastRepetitionAffectAt =
      row.lastRepetitionAffectAt === undefined
        ? undefined
        : counter(row.lastRepetitionAffectAt, "lastRepetitionAffectAt");
  }

  private project(
    now: number,
    offline: Intervals,
    paused: Intervals,
    mode: AffectMode,
    expandingFrontier = false,
  ) {
    const delta = computeOnlineElapsedMs(this.updatedAt, now, [...offline, ...paused]);
    const stage = this.stage && {
      ...this.stage,
      stageOnlineMs: this.stage.stageOnlineMs + delta,
      stalledOnlineMs: this.stage.stalledOnlineMs + delta,
    };
    const reviewClock = { ...this.reviewClock, totalOnlineMs: this.reviewClock.totalOnlineMs + delta };
    const state = {
      vector: this.vector,
      config: this.config,
      stagesCompletedSinceMilestoneProgress: this.stagesCompletedSinceMilestoneProgress,
      lastMilestoneReviewStages: this.lastMilestoneReviewStages,
      ...(stage && { stage }),
      ...(this.lastReviewAt !== undefined && { reviewClock }),
      recentDrivers: this.recentDrivers,
      recentStages: this.recentStages,
      now,
    };
    const { stalled } = evaluateAffectReview(state);
    const allBlocked = !!stage && stage.blockedCount > 0 && !stage.pendingCount;
    const relaxStalled = stalled && !(expandingFrontier && !allBlocked);
    const highFailureRate = this.executions.length >= 4 &&
      this.executions.filter((sample) => !sample.ok).length * 2 >= this.executions.length;
    const vector = relaxAffect(this.vector, delta / 1000, mode, {
      stalled: relaxStalled,
      allBlocked,
      highFailureRate,
    });
    return { state: { ...state, vector }, stage, reviewClock, stalled };
  }

  private advance(
    at: number,
    offline: Intervals,
    paused: Intervals,
    mode: AffectMode,
    patch?: Partial<AffectVector>,
    expandingFrontier = false,
  ) {
    const projected = this.project(at, offline, paused, mode, expandingFrontier);
    this.vector = patch === undefined
      ? projected.state.vector
      : parseAffectVector({ ...projected.state.vector, ...patch }, "vector");
    this.stage = projected.stage;
    this.reviewClock = projected.reviewClock;
    this.updatedAt = Math.max(at, this.updatedAt);
    return projected.stalled;
  }

  private save() {
    const snapshot = {
      state: {
        vector: this.vector,
        stage: this.stage,
        recentStages: this.recentStages,
        recentDrivers: this.recentDrivers,
        reviewClock: this.reviewClock,
        lastMilestoneReviewStages: this.lastMilestoneReviewStages,
        now: this.updatedAt,
      },
      executions: this.executions,
      stageStartedAt: this.stageStartedAt,
      lastProgressAt: this.lastProgressAt,
      milestoneDone: this.milestoneDone,
      milestoneWorkspaceId: this.milestoneWorkspaceId,
      stagesCompletedSinceMilestoneProgress: this.stagesCompletedSinceMilestoneProgress,
      lastFrontierNoveltyTier: this.lastFrontierNoveltyTier,
      sequence: this.sequence,
      lastReviewAt: this.lastReviewAt,
      lastMinorSetbackAt: this.lastMinorSetbackAt,
      lastNoveltyAt: this.lastNoveltyAt,
      lastDimensionNoveltyAt: this.lastDimensionNoveltyAt,
      lastRepetitionAffectAt: this.lastRepetitionAffectAt,
      pendingEscalation: this.pendingEscalation,
    };
    const write = () => writeJsonAtomic(this.path, snapshot);
    this.pendingWrite = this.pendingWrite.then(write, write);
    // Synchronous observation hooks cannot await I/O. flush() exposes the write result.
    void this.pendingWrite.catch(() => undefined);
    return this.pendingWrite;
  }

  flush() {
    return this.pendingWrite;
  }

  private driver(kind: string, detail: string, at: number) {
    this.recentDrivers = [
      ...this.recentDrivers,
      { kind, detail: detail.trim().slice(0, 240) || kind, at },
    ].slice(-8);
  }

  recordSignal(signal: GameSignal, offline: Intervals, paused: Intervals) {
    const classified = classifySignalForAffect(signal);
    if (!classified) return;
    const at = signal.timestamp;
    let refundFatalHitFrustration = false;
    if (classified.driverKind === "minor_setback") {
      if (
        this.lastMinorSetbackAt !== undefined &&
        computeOnlineElapsedMs(this.lastMinorSetbackAt, at, [...offline, ...paused]) < MINOR_SETBACK_COOLDOWN_MS
      )
        return;
      this.lastMinorSetbackAt = at;
      this.pendingMinorSetbackAt = at;
    } else if (classified.driverKind === "severe_setback") {
      if (
        this.pendingMinorSetbackAt !== undefined &&
        computeOnlineElapsedMs(this.pendingMinorSetbackAt, at, [...offline, ...paused]) <= FATAL_HIT_DEDUPE_WINDOW_MS
      ) {
        refundFatalHitFrustration = true;
      }
      this.pendingMinorSetbackAt = undefined;
      this.lastMinorSetbackAt = at;
    } else if (classified.driverKind === "novelty") {
      const dimension = classified.noveltyScope === "dimension";
      const lastAt = dimension ? this.lastDimensionNoveltyAt : this.lastNoveltyAt;
      const cooldownMs = dimension ? DIMENSION_NOVELTY_COOLDOWN_MS : NOVELTY_COOLDOWN_MS;
      if (lastAt !== undefined && computeOnlineElapsedMs(lastAt, at, [...offline, ...paused]) < cooldownMs)
        return;
      if (dimension) this.lastDimensionNoveltyAt = at;
      else this.lastNoveltyAt = at;
    }
    this.advance(at, offline, paused, this.lastMode);
    const baseVector = refundFatalHitFrustration
      ? { ...this.vector, frustration: Math.max(0, this.vector.frustration - MINOR_SETBACK_FRUSTRATION_DELTA) }
      : this.vector;
    this.vector = applyAffectEvent(baseVector, classified.event);
    this.driver(classified.driverKind, classified.detail, at);
    return this.save();
  }

  recordExecution(
    input: Observation & {
      skillId: string;
      status: string;
      repetitionDetected: boolean;
      frontierExpanded?: boolean;
      externalStageProgress?: boolean;
    },
  ) {
    const definitive = input.status === "completed" || input.status === "failed";
    const shouldApplyRepetition =
      input.repetitionDetected &&
      input.status !== "completed" &&
      (this.lastRepetitionAffectAt === undefined ||
        computeOnlineElapsedMs(
          this.lastRepetitionAffectAt,
          input.at,
          [...input.offlineIntervals, ...input.pausedIntervals],
        ) >= REPETITION_AFFECT_COOLDOWN_MS);
    if (!definitive && !shouldApplyRepetition) return;
    this.lastMode = "working";
    const ok = input.status === "completed";
    const frontierExpanded = definitive && ok && input.frontierExpanded === true;
    const externalStageProgress = definitive && ok && input.externalStageProgress === true;
    const steadyExternalProgress = frontierExpanded || externalStageProgress;
    const stalled = this.advance(
      input.at,
      input.offlineIntervals,
      input.pausedIntervals,
      this.lastMode,
      undefined,
      steadyExternalProgress,
    );
    const allBlocked = !!this.stage && this.stage.blockedCount > 0 && !this.stage.pendingCount;
    if (definitive) {
      const entry: { ok: boolean; skillId: string; frontierExpanded?: true; externalProgress?: true } = {
        ok,
        skillId: input.skillId,
        ...(frontierExpanded ? { frontierExpanded: true } : {}),
        ...(externalStageProgress ? { externalProgress: true } : {}),
      };
      this.executions = [...this.executions, entry].slice(-this.config.recentFailureWindow);
      const sameActionStreak = steadyExternalProgress
        ? 0
        : this.executions.reduce(
            (count, sample) =>
              sample.skillId === input.skillId && !sample.frontierExpanded && !sample.externalProgress
                ? count + 1
                : 0,
            0,
          );
      this.vector = applyAffectEvent(
        this.vector,
        ok ? { type: "execution_completed", sameActionStreak } : { type: "execution_failed" },
        { stalled: stalled && !(steadyExternalProgress && !allBlocked) },
      );
      if (!ok) this.driver("execution_failed", input.skillId, input.at);
    }
    if (shouldApplyRepetition) {
      this.vector = applyAffectEvent(this.vector, { type: "repetition_detected" }, { stalled });
      this.driver("repetition_detected", input.skillId, input.at);
      this.lastRepetitionAffectAt = input.at;
    }
    if (this.stage)
      this.stage = {
        ...this.stage,
        ...(externalStageProgress && !allBlocked ? { stalledOnlineMs: 0, runsSinceLastProgress: 0 } : {}),
        recentExecutionsCount: this.executions.length,
        recentFailuresCount: this.executions.filter((sample) => !sample.ok).length,
      };
    return this.save();
  }

  async recordRun(
    input: Observation & {
      workspace: WorkingContext | null;
      hasToolCalls: boolean;
      isWaiting: boolean;
      openAgendas: readonly AgendaItemSummary[];
      suspendedStages: readonly WorkingContextSummary[];
      previousWorkspace?: WorkingContext | null;
      parentProject?: WorkingContext | null;
      activelyExpandingFrontier?: boolean;
      externalStageProgress?: boolean;
      unvisitedHorizontalSectors?: number;
      recentUnfinishedSwitches?: number;
    },
  ): Promise<ContextSignal | undefined> {
    const { at, hasToolCalls, offlineIntervals, pausedIntervals } = input;
    const mode: AffectMode = input.isWaiting ? "waiting" : hasToolCalls ? "working" : "idle";
    this.lastMode = mode;
    const activeNonStalledProgress =
      input.activelyExpandingFrontier === true || input.externalStageProgress === true;
    const previousStalled = this.advance(
      at,
      offlineIntervals,
      pausedIntervals,
      mode,
      undefined,
      activeNonStalledProgress,
    );
    this.reviewClock = { ...this.reviewClock, totalRuns: this.reviewClock.totalRuns + Number(hasToolCalls) };
    const ws = input.workspace?.lifecycle === "open" ? input.workspace : null;
    const previous = this.stage;
    const switched = previous?.workspaceId !== ws?.workspaceId;
    const milestoneWorkspace = input.parentProject ?? ws;
    const milestoneDone = milestoneWorkspace?.milestones?.filter(item => item.status === "done").length ?? 0;
    // Recover the milestone owner from the observed stage when loading a legacy snapshot.
    const previousWorkspace = switched ? input.previousWorkspace : ws;
    const previousMilestoneWorkspaceId = this.milestoneWorkspaceId ??
      (previousWorkspace && previousWorkspace.workspaceId === previous?.workspaceId
        ? previousWorkspace.parentWorkspaceId ?? previousWorkspace.workspaceId : undefined);
    const sameProject = milestoneWorkspace !== null && milestoneWorkspace.workspaceId === previousMilestoneWorkspaceId;
    const progressedMilestoneNow = sameProject && milestoneDone > this.milestoneDone;
    if (milestoneWorkspace && (!sameProject || progressedMilestoneNow)) {
      this.stagesCompletedSinceMilestoneProgress = 0;
      this.lastMilestoneReviewStages = 0;
    }
    const hasPendingMilestones = input.parentProject?.milestones?.some(item => item.status !== "done" && item.status !== "dropped");
    const withoutMilestoneProgress = hasPendingMilestones && sameProject && !progressedMilestoneNow;
    if (switched && previous) {
      const final = [input.previousWorkspace, input.workspace, ...input.suspendedStages].find(
        (entry) => entry?.workspaceId === previous.workspaceId,
      );
      const checklist =
        final && "checklist" in final
          ? final.checklist?.filter((item) => item.status !== "dropped")
          : undefined;
      const checklistDone =
        checklist?.filter((item) => item.status === "done").length ??
        (final && "checklistDone" in final ? final.checklistDone : undefined) ??
        previous.checklistDone;
      const checklistTotal =
        checklist?.length ??
        (final && "checklistTotal" in final ? final.checklistTotal : undefined) ??
        previous.checklistTotal;
      const outcome: AffectStageHistoryEntry["outcome"] =
        checklistTotal > 0 && checklistTotal === checklistDone
          ? "completed"
          : final?.lifecycle === "suspended"
            ? "suspended"
            : final?.lifecycle !== "closed" && input.workspace?.lifecycle === "open"
              ? "switched"
              : "abandoned";
      this.recentStages = [
        ...this.recentStages,
        {
          goal: previous.goal!,
          ...(previous.horizon && { horizon: previous.horizon }),
          onlineMinutes: previous.stageOnlineMs / 60000,
          runs: previous.stageRuns,
          outcome,
          checklistDone,
          checklistTotal,
          endedAt: at,
        },
      ].slice(-12);
      const countStage = previous.horizon !== "project" && withoutMilestoneProgress;
      if (outcome === "completed") {
        const priorClosures = this.stagesCompletedSinceMilestoneProgress;
        const microStageChurn = countStage && priorClosures >= 2 &&
          (previous.stageOnlineMs < 180_000 || previous.stageRuns <= 2);
        this.vector = applyAffectEvent(this.vector, {
          type: "stage_completed", ...(microStageChurn ? { microStageChurn: true } : {}),
        });
        if (countStage) this.stagesCompletedSinceMilestoneProgress += 1;
      } else {
        const fromStruggle = previousStalled || this.vector.energy < 0.45 || this.vector.frustration >= 0.5;
        const unfinishedSwitches = input.recentUnfinishedSwitches ?? 0;
        // Count abandoned or switched non-project stages toward milestone stall tracking,
        // while keeping intentional suspend-for-prerequisite stages exempt.
        const countsAsUnfinishedChurn = countStage && outcome !== "suspended";
        const milestoneChurnAbandon =
          countsAsUnfinishedChurn && this.stagesCompletedSinceMilestoneProgress >= 2;
        const prematureAbandon =
          !fromStruggle &&
          (unfinishedSwitches >= 2 ||
            milestoneChurnAbandon ||
            (unfinishedSwitches >= 1 &&
              previous.checklistDone === 0 &&
              previous.stageOnlineMs < 15 * 60_000));
        this.vector = applyAffectEvent(this.vector, {
          type: "stage_switched",
          ...(fromStruggle ? { fromStruggle: true } : {}),
          ...(prematureAbandon ? { prematureAbandon: true } : {}),
        });
        if (countsAsUnfinishedChurn) this.stagesCompletedSinceMilestoneProgress += 1;
      }
      this.stage = undefined;
      this.executions = [];
      this.lastFrontierNoveltyTier = 0;
    }
    if (ws) {
      const checklist = (ws.checklist ?? []).filter((item) => item.status !== "dropped");
      const checklistDone = checklist.filter((item) => item.status === "done").length;
      const blockedCount = checklist.filter((item) => item.status === "blocked").length;
      const pendingCount = checklist.length - checklistDone - blockedCount;
      const progress =
        !switched &&
        previous !== undefined &&
        (checklistDone > previous.checklistDone ||
          progressedMilestoneNow ||
          (ws.lastProgressAt ?? 0) > this.lastProgressAt);
      if (progress) {
        const microStageChurn = withoutMilestoneProgress && this.stagesCompletedSinceMilestoneProgress >= 2 &&
          previous.stageOnlineMs < 180_000 && previous.stageRuns <= 2;
        this.vector = applyAffectEvent(this.vector, {
          type: "checklist_progress", ...(microStageChurn ? { microStageChurn: true } : {}),
        });
      }
      const allBlocked = blockedCount > 0 && !pendingCount;
      const resetStallCounters =
        progress || (!switched && input.externalStageProgress === true && !allBlocked);
      if (switched) this.stageStartedAt = at;
      this.lastProgressAt = ws.lastProgressAt ?? 0;
      this.stage = {
        workspaceId: ws.workspaceId,
        ...(ws.horizon && { horizon: ws.horizon }),
        goal: ws.goal?.trim() || ws.summary.trim() || ws.workspaceId,
        stageOnlineMs: this.stage?.stageOnlineMs ?? 0,
        stageRuns: (this.stage?.stageRuns ?? 0) + Number(hasToolCalls),
        stalledOnlineMs: resetStallCounters ? 0 : (this.stage?.stalledOnlineMs ?? 0),
        runsSinceLastProgress: resetStallCounters
          ? 0
          : (this.stage?.runsSinceLastProgress ?? 0) + Number(hasToolCalls),
        checklistDone,
        checklistTotal: checklist.length,
        blockedCount,
        pendingCount,
        recentExecutionsCount: this.executions.length,
        recentFailuresCount: this.executions.filter((sample) => !sample.ok).length,
      };
      const frontierSectors = input.unvisitedHorizontalSectors ?? 0;
      const frontierTier = Math.floor(frontierSectors / 4);
      if (input.activelyExpandingFrontier === true && frontierTier > this.lastFrontierNoveltyTier) {
        this.lastFrontierNoveltyTier = frontierTier;
        if (
          this.lastNoveltyAt === undefined ||
          computeOnlineElapsedMs(this.lastNoveltyAt, at, [...offlineIntervals, ...pausedIntervals]) >= NOVELTY_COOLDOWN_MS
        ) {
          this.lastNoveltyAt = at;
          this.vector = applyAffectEvent(this.vector, { type: "novelty", strength: 0.35 });
          this.driver("novelty", `frontier_expansion:${frontierSectors}`, at);
        }
      }
      if (
        !progress &&
        hasToolCalls &&
        !(activeNonStalledProgress && !allBlocked) &&
        evaluateAffectReview(this.readCognitionState(at, offlineIntervals, pausedIntervals)).stalled
      ) {
        this.vector = applyAffectEvent(this.vector, {
          type: "stagnant_run",
          allBlocked,
        });
      }
    }
    if (progressedMilestoneNow)
      this.vector = applyAffectEvent(this.vector, { type: "milestone_completed" });
    if (milestoneWorkspace) {
      this.milestoneWorkspaceId = milestoneWorkspace.workspaceId;
      this.milestoneDone = milestoneDone;
    }
    const assessment = evaluateAffectReview(this.readCognitionState(at, offlineIntervals, pausedIntervals));
    let signal: ContextSignal | undefined;
    if (assessment.reviewDue) {
      this.lastReviewAt = at;
      this.reviewClock = {
        ...this.reviewClock,
        lastReviewOnlineMs: this.reviewClock.totalOnlineMs,
        lastReviewTotalRuns: this.reviewClock.totalRuns,
        cooldownOnlineMs: computeNextReviewCooldownMs(this.config, this.options.rand),
      };
      this.pendingEscalation = true;
      const parentMilestones = input.parentProject?.milestones ?? [];
      const pendingMilestones = parentMilestones
        .filter((item) => item.status !== "done" && item.status !== "dropped")
        .slice(0, 6)
        .map(({ id, title, status }) => ({ id, title: title.slice(0, 120), status }));
      const isMilestoneStalled = assessment.triggers.includes("milestone_stalled");
      if (isMilestoneStalled)
        this.lastMilestoneReviewStages = this.stagesCompletedSinceMilestoneProgress;
      const completedParentMilestones = isMilestoneStalled
        ? parentMilestones
            .filter((item) => item.status === "done")
            .slice(-4)
            .map(({ id, title, status, evidence }) => ({
              id, title: title.slice(0, 120), status,
              ...(evidence ? { evidence: evidence.slice(0, 120) } : {}),
            }))
        : [];
      const stageCurrentMethod = summarizeCurrentMethodForAudit(ws);
      const stageConstraints = ws && ws.horizon !== "project" && ws.constraints.length
        ? summarizeConstraintsForAudit(ws.constraints, at)
        : undefined;
      const projectConstraints = input.parentProject?.constraints.length
        ? summarizeConstraintsForAudit(input.parentProject.constraints, at)
        : undefined;
      const projectAnchors = input.parentProject?.anchors?.length
        ? summarizeAnchorsForAudit(input.parentProject.anchors, at)
        : undefined;
      const projectFindings = input.parentProject?.findings.length
        ? summarizeFindingsForAudit(input.parentProject.findings, at)
        : undefined;
      const auditParts: string[] = [];
      if (stageCurrentMethod?.stale) {
        auditParts.push("verify or replace stale stageCurrentMethod via context__workspace");
      }
      if (stageConstraints || projectConstraints) {
        auditParts.push("retire or narrow over-broad/unreachable stageConstraints/projectConstraints via removeConstraintIds");
      }
      if (projectAnchors || projectFindings) {
        auditParts.push("retire disproven or wrongly-located projectAnchors/projectFindings via removeAnchorIds/removeFindingIds (including via close promoteToParent:true)");
      }
      const auditHint = auditParts.length > 0
        ? ` Audit stored state: ${auditParts.join("; ")}.`
        : "";
      signal = {
        id: `session:${this.options.sessionKey}:stage-review:${++this.sequence}`,
        kind: "event",
        source: "stage_review",
        createdAt: at,
        summary: JSON.stringify({
          fact: "stage_review",
          triggers: assessment.triggers,
          reason: assessment.reason,
          stagesCompletedSinceMilestoneProgress: this.stagesCompletedSinceMilestoneProgress,
          affect: { labels: assessment.labels, vector: this.vector },
          currentStage: this.stage,
          ...(pendingMilestones.length > 0 ? { parentMilestones: pendingMilestones } : {}),
          ...(completedParentMilestones.length > 0 ? { completedParentMilestones } : {}),
          ...(stageCurrentMethod ? { stageCurrentMethod } : {}),
          ...(stageConstraints ? { stageConstraints } : {}),
          ...(projectConstraints ? { projectConstraints } : {}),
          ...(projectAnchors ? { projectAnchors } : {}),
          ...(projectFindings ? { projectFindings } : {}),
          recentStages: this.recentStages.slice(-5),
          candidateAgendas: input.openAgendas.slice(0, 6),
          suspendedStages: input.suspendedStages.slice(0, 3),
          note: (isMilestoneStalled
            ? "Factual stage review (milestone_stalled): consecutive stages closed without advancing any parent project milestone. You decide whether to mark an achieved milestone done, defer a blocked milestone and add/activate an intermediate prerequisite milestone via milestoneOps when current capabilities or reserves prove insufficient, retire outdated projectConstraints/projectAnchors/projectFindings via removeConstraintIds/removeAnchorIds/removeFindingIds, record scoped negative findings for already-searched empty areas before shifting to unsearched areas or alternative methods, pursue a different activity/milestone, or scope a fuller stage with a concrete outcome instead of repeating brief micro-stages."
            : "Factual stage review only; you decide whether to adjust your method, record scoped negative findings for already-searched empty areas before shifting to unsearched areas or alternative methods, suspend this stage and switch to another agenda/stage, or keep going.") + auditHint,
        }),
      };
    }
    await this.save();
    return signal;
  }

  readCognitionState(now: number, offline: Intervals, paused: Intervals): AffectCognitionState {
    return this.project(now, offline, paused, this.lastMode).state;
  }

  readStatus(now: number, offline: Intervals, paused: Intervals) {
    const state = this.readCognitionState(now, offline, paused);
    const { labels, summary, stalled, reviewDue } = evaluateAffectReview(state);
    return {
      enabled: true as const,
      vector: state.vector,
      labels,
      summary,
      stalled,
      reviewDue,
      stageOnlineMinutes: (state.stage?.stageOnlineMs ?? 0) / 60000,
      stalledOnlineMinutes: (state.stage?.stalledOnlineMs ?? 0) / 60000,
      runsSinceLastProgress: state.stage?.runsSinceLastProgress ?? 0,
      ...(this.lastReviewAt !== undefined && { lastReviewAt: this.lastReviewAt }),
    };
  }

  async setVector(
    patch: Partial<AffectVector>,
    at = (this.options.clock ?? Date.now)(),
    offline: Intervals = [],
    paused: Intervals = [],
  ): Promise<AffectStatusSnapshot> {
    if (patch === null || typeof patch !== "object" || Array.isArray(patch) || Object.keys(patch).length === 0) {
      throw new CompositionStoreError("invalid_input", "vector must contain at least one affect field");
    }
    this.advance(at, offline, paused, "idle", patch);
    this.driver("operator_adjusted", "operator adjusted affect values", at);
    const status = this.readStatus(at, offline, paused);
    await this.save();
    return status;
  }

  readOverviewSummary(now: number, offline: Intervals, paused: Intervals) {
    return this.readStatus(now, offline, paused).summary;
  }

  consumeEscalation() {
    if (!this.pendingEscalation) return false;
    this.pendingEscalation = false;
    void this.save();
    return true;
  }
}

export type AffectStatusSnapshot = ReturnType<AffectSessionController["readStatus"]>;

/** Reads a non-observing session at a fixed instant. A missing file is created only by a subsequent mutation. */
export async function loadStoppedSessionAffect(options: AffectControllerOptions, at: number) {
  if (!options.config.enabled) return null;
  const controller = new AffectSessionController({ ...options, clock: () => at });
  await controller.load(at);
  return controller;
}
