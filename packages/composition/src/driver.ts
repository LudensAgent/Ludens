/**
 * Session Driver (F3-T3).
 *
 * The Driver answers exactly one question: should the Agent get a thinking
 * opportunity now? Its inputs are facts (Run state, pending events, open
 * executions, the Agent's own wakeup, adapter health, Session limits). Its
 * outputs are `run(trigger)` or nothing. It never chooses a goal, never calls
 * a Skill, and never edits a standing plan.
 */

import type { ContextSignal } from "@ludensagent/core/context";
import type { WorkspaceSpaceFrontierEnvelope } from "@ludensagent/core/context-state";
import type { MindRuntimeRunInput } from "@ludensagent/core/runtime";
import type { SessionService } from "@ludensagent/composition/session-service";
import {
  DEFAULT_ACTIVE_WORKSPACE_FOLLOWUP_SECONDS,
  DEFAULT_DRIVER_CONFIG,
  DEFAULT_SESSION_LIMITS,
  resolveEffectiveDriverConfig,
  type ResolvedDriverConfig,
} from "@ludensagent/composition/profiles";
import type { ContinuationStateSnapshot } from "@ludensagent/composition/continuation";
import { STANDALONE_APPROACH_SCOPE_ID } from "@ludensagent/composition/goal-progress";
import type { RetrospectivePreferredMode } from "@ludensagent/composition/retrospective";
import type {
  ScheduledWakeup,
  WakeupStore,
} from "@ludensagent/composition/wakeups";

/** Legacy short follow-up interval used for pending review scheduling when fast follow-up is disabled. */
const LEGACY_REVIEW_FOLLOWUP_MS = DEFAULT_ACTIVE_WORKSPACE_FOLLOWUP_SECONDS * 1_000;
/** Cap consecutive fast follow-ups after budget-exhausted runs to avoid runaway loops. */
const MAX_CONSECUTIVE_BUDGET_FOLLOWUPS = 2;
/** Consecutive blocking `mode: "fast"` agent wakeups before releasing withheld `stage_review` signals. */
const FAST_IDLE_WAKEUP_REVIEW_COUNT = 3;
/** Cumulative blocking wait (ms) across consecutive `mode: "fast"` agent wakeups before releasing `stage_review`. */
const FAST_IDLE_WAKEUP_REVIEW_MS = 5 * 60_000;
const RUN_WINDOW_MS = 3_600_000;

export interface DriverTimer {
  /** Runs `callback` after `delayMs`; returns a cancellation function. */
  schedule(delayMs: number, callback: () => void): () => void;
}

/** Narrow service surface the Driver needs; SessionService satisfies it. */
export type DriverServicePort = Pick<
  SessionService,
  | "get"
  | "spec"
  | "driverPort"
  | "openingRunInput"
  | "markOpeningDelivered"
  | "recordRunFinished"
  | "subscribeReflexTriggers"
  | "adapterHealth"
  | "flushLearning"
> &
  Partial<
    Pick<
      SessionService,
      | "effectiveDriver"
      | "workspace"
      | "agenda"
      | "consumeGoalStagnationEscalation"
      | "hasPendingClosedStageBoundary"
      | "withMacroRetrospectiveGate"
      | "peekMacroRetrospective"
      | "consumeMacroRetrospective"
      | "registerMacroRetrospectiveDeferral"
      | "isRetrospectiveSafeToRun"
      | "retrospectiveContext"
      | "subscribePeerChatTriggers"
      | "subscribeRetrospectiveTriggers"
      | "consumePeerChatWakeup"
    >
  > & {
    readonly continuationState?: (
      sessionKey: string
    ) => ContinuationStateSnapshot | null;
    readonly subscribeContinuationTriggers?: (
      sessionKey: string,
      listener: (sessionKey: string) => void
    ) => () => void;
  };

export interface SessionDriverOptions {
  readonly service: DriverServicePort;
  readonly wakeups: WakeupStore;
  readonly clock?: () => number;
  readonly timer?: DriverTimer;
}

export interface DriverStatus {
  readonly active: boolean;
  readonly limited: boolean;
  /** True only when consecutive runtime Run failures hit maxConsecutiveFailedRuns (not hourly run quotas). */
  readonly failureLimited?: boolean;
  readonly lastRunEndedAt: number | null;
  readonly pendingMissedWakeups: number;
  readonly runsThisWindow: number;
  readonly lastError: string | null;
}

export interface SessionDriver {
  /**
   * Starts the Driver. By default the opening Run is awaited. Callers that
   * need an early start receipt can pass `waitForFirstRun: false`; the first
   * Run then continues in the background after it has started.
   */
  start(
    sessionKey: string,
    options?: {
      readonly waitForFirstRun?: boolean;
      /**
       * Trigger one immediate `session_start` Run even when the one-time
       * operator brief was already delivered in an earlier run. Never
       * re-injects the operator brief or suggested goal.
       */
      readonly triggerInitialRun?: boolean;
    }
  ): Promise<void>;
  stop(
    sessionKey: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<void>;
  /** One deterministic evaluation, used by tests and by the timer. */
  tick(sessionKey: string): Promise<void>;
  /** Wakes a fast Run to report a standing-order result (reflex). */
  notifyReflexResult(sessionKey: string): Promise<void>;
  status(sessionKey: string): DriverStatus | null;
}

interface DriverSession {
  active: boolean;
  limited: boolean;
  failureLimited: boolean;
  cancelTimer?: () => void;
  unsubscribe?: () => void;
  unsubscribeObserver?: () => void;
  unsubscribeReflex?: () => void;
  unsubscribeContinuation?: () => void;
  unsubscribePeerChat?: () => void;
  unsubscribeRetrospective?: () => void;
  unsubscribeRetroDeferral?: () => void;
  /** True while one evaluation is in flight. */
  evaluating: boolean;
  /** Prevents repeated microtask ticks from one deferred notice burst. */
  deferredRetroTickScheduled: boolean;
  tickChain: Promise<void> | undefined;
  lastError: string | null;
  consecutiveFailures: number;
  running: Promise<unknown> | undefined;
  lastRunEndedAt: number | null;
  startedAt: number;
  heartbeatIntervalMs: number;
  nextHeartbeatAt: number | null;
  pendingSignals: ContextSignal[];
  runTimestamps: number[];
  executionFirstSeen: Map<string, number>;
  prePlannedExecutionId: string | null;
  pendingInitialRun: boolean;
  pendingContinuationWakeup: boolean;
  pendingPeerChatWakeup: boolean;
  pendingReflexWakeup: boolean;
  consecutiveIdleHeartbeats: number;
  consecutiveFastIdleWakeups: number;
  cumulativeFastIdleWaitMs: number;
  lastRunBudgetExhausted: boolean;
  consecutiveBudgetFollowups: number;
  toolBatchCount: number;
  wakeupChangeSeq: number;
  wakeupSeqAtRunStart: number | null;
  supersededSleepWakeupId: string | null;
}

const defaultTimer: DriverTimer = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    return () => clearTimeout(handle);
  },
};

function isProductiveRunBudgetFailure(result: {
  readonly status?: string;
  readonly endReason?: string;
  readonly failure?: { readonly code?: string };
  readonly toolCallCount?: number;
  readonly modelCallCount?: number;
}): boolean {
  if (result.status !== "failed") {
    return false;
  }
  const hasProgress =
    (result.toolCallCount ?? 0) > 0 || (result.modelCallCount ?? 0) > 1;
  if (!hasProgress) {
    return false;
  }
  if (result.endReason === "timeout") {
    return true;
  }
  const failureCode = result.failure?.code;
  return (
    failureCode === "output_truncated" ||
    failureCode === "incomplete_tool_calls"
  );
}

function readWakeupFinishOutcome(payload: unknown): {
  readonly failed: boolean;
  readonly budgetExhausted: boolean;
  readonly runId?: string;
} {
  if (typeof payload !== "object" || payload === null) {
    return { failed: false, budgetExhausted: false };
  }
  const record = payload as Record<string, unknown>;
  const topRunId =
    typeof record.runId === "string" && record.runId.length > 0
      ? record.runId
      : undefined;
  if ("error" in record && record.error !== undefined) {
    return {
      failed: true,
      budgetExhausted: false,
      ...(topRunId === undefined ? {} : { runId: topRunId }),
    };
  }
  const result = record.result;
  if (typeof result !== "object" || result === null) {
    return {
      failed: false,
      budgetExhausted: false,
      ...(topRunId === undefined ? {} : { runId: topRunId }),
    };
  }
  const runResult = result as Record<string, unknown>;
  const runId =
    typeof runResult.runId === "string" && runResult.runId.length > 0
      ? runResult.runId
      : topRunId;
  const status =
    typeof runResult.status === "string" ? runResult.status : undefined;
  const endReason =
    typeof runResult.endReason === "string" ? runResult.endReason : undefined;
  const rawFailure = runResult.failure;
  const failure =
    typeof rawFailure === "object" &&
    rawFailure !== null &&
    typeof (rawFailure as Record<string, unknown>).code === "string"
      ? { code: (rawFailure as Record<string, unknown>).code as string }
      : undefined;
  const toolCallCount =
    typeof runResult.toolCallCount === "number"
      ? runResult.toolCallCount
      : undefined;
  const modelCallCount =
    typeof runResult.modelCallCount === "number"
      ? runResult.modelCallCount
      : undefined;
  if (status === "budget_exhausted") {
    return {
      failed: false,
      budgetExhausted: true,
      ...(runId === undefined ? {} : { runId }),
    };
  }
  if (status === "failed") {
    const productiveBudgetFailure = isProductiveRunBudgetFailure({
      status,
      endReason,
      failure,
      toolCallCount,
      modelCallCount,
    });
    return {
      failed: !productiveBudgetFailure,
      budgetExhausted: productiveBudgetFailure,
      ...(runId === undefined ? {} : { runId }),
    };
  }
  return {
    failed: false,
    budgetExhausted: false,
    ...(runId === undefined ? {} : { runId }),
  };
}

function signal(input: {
  readonly sessionKey: string;
  readonly kind: string;
  readonly source: string;
  readonly summary: string;
  readonly createdAt: number;
}): ContextSignal {
  return {
    id: `session:${input.sessionKey}:${input.kind}`,
    kind: "event",
    source: input.source,
    summary: input.summary,
    createdAt: input.createdAt,
  };
}

export function createSessionDriver(
  options: SessionDriverOptions
): SessionDriver {
  const clock = options.clock ?? Date.now;
  const timer = options.timer ?? defaultTimer;
  const sessions = new Map<string, DriverSession>();
  const driverRef: SessionDriver = {
    start: async () => undefined,
    stop: async () => undefined,
    tick: async () => undefined,
    notifyReflexResult: async () => undefined,
    status: () => null,
  };

  const stateFor = (sessionKey: string): DriverSession => {
    const existing = sessions.get(sessionKey);
    if (existing !== undefined) {
      return existing;
    }
    const created: DriverSession = {
      active: false,
      limited: false,
      failureLimited: false,
      running: undefined,
      lastRunEndedAt: null,
      startedAt: clock(),
      heartbeatIntervalMs: DEFAULT_DRIVER_CONFIG.idleHeartbeatSeconds * 1_000,
      nextHeartbeatAt: null,
      pendingSignals: [],
      runTimestamps: [],
      executionFirstSeen: new Map(),
      prePlannedExecutionId: null,
      pendingInitialRun: false,
      pendingContinuationWakeup: false,
      pendingPeerChatWakeup: false,
      pendingReflexWakeup: false,
      consecutiveIdleHeartbeats: 0,
      consecutiveFastIdleWakeups: 0,
      cumulativeFastIdleWaitMs: 0,
      lastRunBudgetExhausted: false,
      consecutiveBudgetFollowups: 0,
      toolBatchCount: 0,
      wakeupChangeSeq: 0,
      wakeupSeqAtRunStart: null,
      supersededSleepWakeupId: null,
      evaluating: false,
      deferredRetroTickScheduled: false,
      tickChain: undefined,
      lastError: null,
      consecutiveFailures: 0,
    };
    sessions.set(sessionKey, created);
    return created;
  };

  const pruneRuns = (state: DriverSession, now: number): void => {
    state.runTimestamps = state.runTimestamps.filter(
      (timestamp) => now - timestamp < RUN_WINDOW_MS
    );
  };

  const isActiveRunRaceError = (error: unknown): boolean =>
    error instanceof Error && /already has an active run/i.test(error.message);

  const hasActiveSleepWakeup = (
    state: DriverSession,
    wakeup: { readonly id: string } | null
  ): boolean => wakeup !== null && wakeup.id !== state.supersededSleepWakeupId;

  const prePlanQuietSince = (seenAt: number, state: DriverSession): number =>
    Math.max(seenAt, state.lastRunEndedAt ?? 0);

  const resolveDriver = async (
    sessionKey: string,
    spec: Awaited<ReturnType<DriverServicePort["spec"]>>
  ): Promise<ResolvedDriverConfig> =>
    (await options.service.effectiveDriver?.(sessionKey)) ??
    resolveEffectiveDriverConfig(undefined, spec?.driver);

  const runOnce = async (
    sessionKey: string,
    input: MindRuntimeRunInput,
    runOptions?: {
      readonly retrospectivePreferredMode?: RetrospectivePreferredMode;
    }
  ): Promise<string> => {
    const state = stateFor(sessionKey);
    const port = await options.service.driverPort(sessionKey);
    if (port === null) {
      throw new Error(`session ${sessionKey} is not running`);
    }
    const currentStatus = await port.runtime.getSessionStatus(port.sessionId);
    if (currentStatus.activeRun !== undefined) {
      return "skipped_active_run";
    }
    const retrospective = input.trigger.type === "scheduled" && input.trigger.reason === "macro_retrospective";
    if (
      retrospective &&
      ((currentStatus.runningExecutionIds ?? currentStatus.openExecutionIds).length > 0 ||
        options.service.continuationState?.(sessionKey)?.inFlight != null ||
        state.pendingReflexWakeup || state.pendingContinuationWakeup || state.pendingPeerChatWakeup)
    ) {
      return "skipped_non_quiescent";
    }
    const now = clock();
    pruneRuns(state, now);
    state.runTimestamps.push(now);
    const isFastLockedWakeup =
      input.trigger.type === "scheduled" &&
      (input.trigger.reason === "peer_chat" ||
        input.trigger.reason === "pre_plan" ||
        input.trigger.reason === "reflex_result" ||
        (input.trigger.reason === "agent_wakeup" && input.trigger.mode === "fast"));
    if (
      !isFastLockedWakeup &&
      (input.trigger.type !== "scheduled" ||
        input.trigger.reason !== "agent_wakeup")
    ) {
      state.consecutiveFastIdleWakeups = 0;
      state.cumulativeFastIdleWaitMs = 0;
    }
    const serviceSignals = port.drainSignals(
      isFastLockedWakeup ? { reasoningMode: "fast" } : undefined
    );
    const retainedPendingSignals = isFastLockedWakeup
      ? state.pendingSignals.filter((signal) => signal.source === "stage_review")
      : [];
    const deliverablePendingSignals = isFastLockedWakeup
      ? state.pendingSignals.filter((signal) => signal.source !== "stage_review")
      : state.pendingSignals;
    state.pendingContinuationWakeup = false;
    const latestById = new Map<string, ContextSignal>();
    // Equal timestamps favor current Run input, then fresh service signals.
    for (const candidate of [
      ...deliverablePendingSignals,
      ...serviceSignals,
      ...(input.signals ?? []),
    ]) {
      const previous = latestById.get(candidate.id);
      if (previous === undefined || candidate.createdAt >= previous.createdAt) {
        latestById.set(candidate.id, candidate);
      }
    }
    const terminalExecutionIds = new Set([...latestById.keys()]
      .map(id => /^continuation:terminal:(.+):[^:]+$/.exec(id)?.[1])
      .filter(id => id !== undefined));
    const signals = [...latestById.values()].filter(({ id }) => {
      const startedExecutionId = /^continuation:started:(.+):[^:]+$/.exec(id)?.[1];
      return startedExecutionId === undefined || !terminalExecutionIds.has(startedExecutionId);
    });
    const seqAtStart = state.wakeupChangeSeq;
    const task = (async () => {
      let result: Awaited<ReturnType<typeof port.runtime.run>>;
      let productiveBudgetFailure = false;
      let signalsDelivered = false;
      try {
        const run = () => port.runtime.run({
          ...input,
          signals,
        });
        // The runtime can accept another Run while the Driver persists this one's result.
        result = retrospective && options.service.withMacroRetrospectiveGate
          ? await options.service.withMacroRetrospectiveGate(
              sessionKey,
              run,
              runOptions?.retrospectivePreferredMode
            )
          : await run();
        signalsDelivered = true;
        if (retainedPendingSignals.length === 0) {
          state.pendingSignals.length = 0;
        } else {
          state.pendingSignals.splice(
            0,
            state.pendingSignals.length,
            ...retainedPendingSignals
          );
        }
        state.lastError = null;
        // A wall-clock timeout or output-token truncation after real tool or
        // multi-turn progress behaves like budget exhaustion rather than a
        // broken provider failure.
        productiveBudgetFailure = isProductiveRunBudgetFailure(result);
        state.consecutiveFailures =
          result.status === "failed" && !productiveBudgetFailure
            ? state.consecutiveFailures + 1
            : 0;
        state.lastRunBudgetExhausted =
          result.status === "budget_exhausted" || productiveBudgetFailure;
        if (!state.lastRunBudgetExhausted) {
          state.consecutiveBudgetFollowups = 0;
        }
        state.lastRunEndedAt = clock();
        if (!retrospective && state.wakeupChangeSeq === seqAtStart) {
          try {
            const existingWakeup = await options.wakeups.read(sessionKey);
            if (
              existingWakeup !== null &&
              state.active &&
              state.wakeupChangeSeq === seqAtStart
            ) {
              state.supersededSleepWakeupId = existingWakeup.id;
            }
          } catch (error) {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          }
        }
        await options.service.recordRunFinished(sessionKey, result.runId);
      } catch (error) {
        if (!signalsDelivered) {
          state.pendingSignals.push(...serviceSignals);
          if (
            state.pendingSignals.some(
              (s) =>
                s.source === "continuation_result" || s.source === "continuation"
            )
          ) {
            state.pendingContinuationWakeup = true;
          }
        }
        if (isActiveRunRaceError(error)) {
          state.runTimestamps.pop();
          return "skipped_active_run";
        }
        throw error;
      }
      try {
        await options.service.flushLearning?.(sessionKey);
      } catch (error) {
        state.lastError =
          error instanceof Error ? error.message : String(error);
      }
      return productiveBudgetFailure ? "budget_exhausted" : result.status;
    })();
    state.running = task;
    try {
      return await task;
    } finally {
      state.running = undefined;
      if (
        state.active &&
        typeof port.runtime.getPendingEventCount === "function"
      ) {
        void port.runtime
          .getPendingEventCount(port.sessionId)
          .then((count) => {
            if (count > 0 && state.active) {
              return tick(sessionKey);
            }
            return undefined;
          })
          .catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
      }
    }
  };

  const canRun = (
    state: DriverSession,
    maxRuns: number,
    maxConsecutiveFailures: number,
    now: number
  ): boolean => {
    pruneRuns(state, now);
    state.failureLimited = state.consecutiveFailures >= maxConsecutiveFailures;
    return state.runTimestamps.length < maxRuns && !state.failureLimited;
  };

  const evaluate = async (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    if (!state.active) {
      return;
    }
    state.evaluating = true;
    state.deferredRetroTickScheduled = false;
    try {
      await evaluateSession(sessionKey, state);
    } finally {
      state.evaluating = false;
    }
  };

  const evaluateSession = async (
    sessionKey: string,
    state: DriverSession
  ): Promise<void> => {
    const record = await options.service.get(sessionKey);
    if (record === null) {
      return;
    }
    if (record.phase !== "running") {
      return;
    }
    await options.service.flushLearning?.(sessionKey);
    const spec = await options.service.spec(sessionKey);
    const driverCfg = await resolveDriver(sessionKey, spec);
    const now = clock();
    const maxRuns =
      spec?.limits.maxRunsPerHour ?? DEFAULT_SESSION_LIMITS.maxRunsPerHour;
    const maxConsecutiveFailures =
      spec?.limits.maxConsecutiveFailedRuns ??
      DEFAULT_SESSION_LIMITS.maxConsecutiveFailedRuns;
    const port = await options.service.driverPort(sessionKey);
    if (port === null) {
      return;
    }
    let status = await port.runtime.getSessionStatus(port.sessionId);
    if (status.activeRun !== undefined) {
      return;
    }
    if (
      typeof port.runtime.getPendingEventCount === "function" &&
      typeof port.runtime.processPendingEvents === "function"
    ) {
      const pendingEvents = await port.runtime.getPendingEventCount(
        port.sessionId
      );
      if (pendingEvents > 0) {
        try {
          const flushed = await port.runtime.processPendingEvents(
            port.sessionId
          );
          if (flushed.wakeup?.started) {
            state.pendingContinuationWakeup = false;
            return;
          }
          status = await port.runtime.getSessionStatus(port.sessionId);
          if (status.activeRun !== undefined) return;
        } catch (error) {
          if (isActiveRunRaceError(error)) {
            return;
          }
          throw error;
        }
      }
    }
    if (state.pendingReflexWakeup) {
      state.pendingReflexWakeup = false;
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      state.limited = false;
      state.consecutiveIdleHeartbeats = 0;
      const reflexStatus = await runOnce(sessionKey, {
        trigger: { type: "scheduled", reason: "reflex_result" },
      });
      if (reflexStatus === "skipped_active_run") {
        state.pendingReflexWakeup = true;
      }
      return;
    }
    const continuation = options.service.continuationState?.(sessionKey) ?? null;
    const runningIds = status.runningExecutionIds ?? status.openExecutionIds;
    const newestOpenExecId =
      runningIds.length > 0
        ? runningIds[runningIds.length - 1]
        : undefined;
    const activeExecId =
      continuation?.inFlight?.executionId ?? newestOpenExecId;

    if (state.pendingContinuationWakeup && activeExecId === undefined) {
      state.pendingContinuationWakeup = false;
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      state.limited = false;
      state.consecutiveIdleHeartbeats = 0;
      const continuationStatus = await runOnce(sessionKey, {
        trigger: { type: "scheduled", reason: "continuation_result" },
      });
      if (continuationStatus === "skipped_active_run") {
        state.pendingContinuationWakeup = true;
      }
      return;
    }
    if (!record.briefDelivered) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      const opening = await options.service.openingRunInput(sessionKey);
      if (opening !== null) {
        state.pendingInitialRun = false;
        try {
          const runStatus = await runOnce(sessionKey, opening);
          if (runStatus === "skipped_active_run") {
            state.pendingSignals.push(...(opening.signals ?? []));
          } else if (
            runStatus === "completed" ||
            runStatus === "budget_exhausted"
          ) {
            await options.service.markOpeningDelivered(sessionKey);
          }
        } catch (error) {
          state.pendingSignals.push(...(opening.signals ?? []));
          throw error;
        }
        return;
      }
    }

    if (state.pendingInitialRun) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      state.pendingInitialRun = false;
      state.limited = false;
      state.consecutiveIdleHeartbeats = 0;
      const startStatus = await runOnce(sessionKey, {
        trigger: { type: "scheduled", reason: "session_start" },
      });
      if (startStatus === "skipped_active_run") {
        state.pendingInitialRun = true;
      } else {
        const baseSeconds = driverCfg.idleHeartbeatSeconds;
        state.heartbeatIntervalMs = baseSeconds * 1_000;
        state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
      }
      return;
    }

    if (activeExecId === undefined && state.pendingPeerChatWakeup) {
      const wakeup = options.service.consumePeerChatWakeup?.(sessionKey);
      if (wakeup?.eligible !== true) {
        state.pendingPeerChatWakeup = false;
      } else {
        if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
          wakeup.restore();
          state.limited = true;
          return;
        }
        state.pendingPeerChatWakeup = false;
        state.limited = false;
        state.consecutiveIdleHeartbeats = 0;
        const peerChatStatus = await runOnce(sessionKey, {
          trigger: { type: "scheduled", reason: "peer_chat" },
        });
        if (peerChatStatus === "skipped_active_run") {
          wakeup.restore();
          state.pendingPeerChatWakeup = true;
        } else {
          const baseSeconds = driverCfg.idleHeartbeatSeconds;
          state.heartbeatIntervalMs = baseSeconds * 1_000;
          state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
        }
        return;
      }
    }

    const wakeup = await options.wakeups.read(sessionKey);
    if (wakeup !== null && wakeup.at <= now) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
        return;
      }
      state.limited = false;
      // `wakeup.mode` is the Agent's recorded preference; the core default
      // mapping routes it as an Agent suggestion. Repeated blocking `fast`
      // wakeups (count >= 3 or cumulative wait >= 5 min) release withheld
      // `stage_review` observations so fast polling cannot suppress review
      // signals indefinitely.
      const wakeupWaitMs =
        typeof wakeup.scheduledAt === "number" &&
        Number.isFinite(wakeup.scheduledAt)
          ? Math.max(0, wakeup.at - wakeup.scheduledAt)
          : 0;
      const isBlockingFastWakeup = wakeup.mode === "fast" && wakeupWaitMs > 0;
      const nextFastIdleCount = isBlockingFastWakeup
        ? state.consecutiveFastIdleWakeups + 1
        : 0;
      const nextFastIdleWaitMs = isBlockingFastWakeup
        ? state.cumulativeFastIdleWaitMs + wakeupWaitMs
        : 0;
      const releaseFastStageReview =
        isBlockingFastWakeup &&
        (nextFastIdleCount >= FAST_IDLE_WAKEUP_REVIEW_COUNT ||
          nextFastIdleWaitMs >= FAST_IDLE_WAKEUP_REVIEW_MS);
      const effectiveWakeupMode = releaseFastStageReview
        ? undefined
        : wakeup.mode;
      const signals: ContextSignal[] =
        wakeup.note === undefined
          ? []
          : [
              {
                id: `session:${sessionKey}:agent_wakeup:${wakeup.id}`,
                kind: "event",
                source: "agent_self_note",
                summary: wakeup.note,
                createdAt: now,
              },
            ];
      const wakeupStatus = await runOnce(sessionKey, {
        trigger: {
          type: "scheduled",
          reason: "agent_wakeup",
          ...(effectiveWakeupMode === undefined
            ? {}
            : { mode: effectiveWakeupMode }),
        },
        signals,
      });
      if (wakeupStatus === "skipped_active_run") {
        return;
      }
      if (releaseFastStageReview || !isBlockingFastWakeup) {
        state.consecutiveFastIdleWakeups = 0;
        state.cumulativeFastIdleWaitMs = 0;
      } else {
        state.consecutiveFastIdleWakeups = nextFastIdleCount;
        state.cumulativeFastIdleWaitMs = nextFastIdleWaitMs;
      }
      {
        const current = await options.wakeups.read(sessionKey);
        if (current !== null && current.id === wakeup.id) {
          await options.wakeups.clear(sessionKey);
        }
        const baseSeconds = driverCfg.idleHeartbeatSeconds;
        state.heartbeatIntervalMs = baseSeconds * 1_000;
        state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
      }
      return;
    }

    const activeSleepWakeup = hasActiveSleepWakeup(state, wakeup);
    if (activeExecId !== undefined) {
      let seenAt = state.executionFirstSeen.get(activeExecId);
      if (seenAt === undefined) {
        seenAt = continuation?.inFlight?.executionId === activeExecId
          ? continuation.inFlight.startedAt
          : now;
        state.executionFirstSeen.set(activeExecId, seenAt);
      }
      const quietSince = prePlanQuietSince(seenAt, state);
      const prePlanDelayMs = driverCfg.prePlanDelayMs;
      // Think-while-acting: once a long execution has been running quietly for
      // prePlanDelayMs after the latest Run ended, no Agent sleep wakeup is
      // active, and no next skill is staged yet, offer one fast, non-blocking
      // planning turn so the Agent can stage its follow-up via
      // `skill__queue_next` (or update `context__workspace`) in parallel.
      // prePlanDelayMs === 0 disables the pre_plan Run.
      if (
        prePlanDelayMs > 0 &&
        !activeSleepWakeup &&
        continuation !== null &&
        continuation.queued === null &&
        state.prePlannedExecutionId !== activeExecId &&
        now - quietSince >= prePlanDelayMs &&
        canRun(state, maxRuns, maxConsecutiveFailures, now)
      ) {
        state.prePlannedExecutionId = activeExecId;
        state.limited = false;
        const prePlanStatus = await runOnce(sessionKey, {
          trigger: { type: "scheduled", reason: "pre_plan" },
          signals: [
            signal({
              sessionKey,
              kind: "pre_plan",
              source: "pre_plan",
              summary: JSON.stringify({
                fact: "execution_in_flight",
                executionId: activeExecId,
                elapsedMs: Math.max(0, now - seenAt),
                note: "Execution in flight (auto-notified on completion). Optional lookahead turn for the active stage only: stage the immediate follow-up with skill__queue_next or update context__workspace if helpful, otherwise end with plain text. Do not call skill__execute, poll skill__status, or switch to unrelated side activities while this execution is running.",
              }),
              createdAt: now,
            }),
          ],
        });
        if (prePlanStatus === "skipped_active_run") {
          state.prePlannedExecutionId = null;
        }
      }
      return;
    }
    if (state.executionFirstSeen.size > 0) {
      state.executionFirstSeen.clear();
      state.prePlannedExecutionId = null;
    }

    const heartbeatSeconds = driverCfg.idleHeartbeatSeconds;
    if (options.service.consumeMacroRetrospective &&
        typeof port.runtime.getPendingEventCount === "function") {
      // Only queued urgent events (or a pending response wakeup) outrank a
      // scheduled strategic turn. A non-urgent retained event must not starve
      // the retrospective: it stays queued and is processed on the next tick
      // once the review completes.
      const hasBlockingPendingEvents =
        typeof port.runtime.hasUrgentPendingEvents === "function"
          ? await port.runtime.hasUrgentPendingEvents(port.sessionId)
          : (await port.runtime.getPendingEventCount(port.sessionId)) > 0;
      if (hasBlockingPendingEvents ||
          options.service.isRetrospectiveSafeToRun?.(sessionKey, now) === false ||
          state.pendingReflexWakeup || state.pendingContinuationWakeup || state.pendingPeerChatWakeup) {
        return;
      }
      const review = options.service.consumeMacroRetrospective(sessionKey);
      if (review !== undefined) {
        if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
          review.restore();
          state.limited = true;
          return;
        }
        const ledger = review.approachLedger;
        const isStandaloneScope =
          ledger !== undefined &&
          ledger.projectWorkspaceId === STANDALONE_APPROACH_SCOPE_ID;
        let approachLedgerPayload: Record<string, unknown> | undefined;
        if (ledger !== undefined) {
          const byGoalKindSummary: Record<string, {
            stages: number;
            avgOnlineMinutes: number;
            avgKnownCommuteMeters: number;
          }> = {};
          for (const [goalKind, entry] of Object.entries(ledger.byGoalKind ?? {})) {
            if (entry === undefined || entry.stages <= 0) continue;
            byGoalKindSummary[goalKind] = {
              stages: entry.stages,
              avgOnlineMinutes:
                Math.round((entry.onlineMs / entry.stages / 60_000) * 10) / 10,
              avgKnownCommuteMeters: Math.round(
                (entry.knownCommuteM ?? 0) / entry.stages
              ),
            };
          }
          const recentStagesSummary = (ledger.recentStages ?? []).map((stage) => ({
            goalKind: stage.goalKind,
            ...(stage.goal !== undefined && { goal: stage.goal }),
            onlineMinutes: Math.round(stage.onlineMs / 60_000),
            closed: stage.closed,
          }));
          const projectSinceSummary =
            ledger.projectSinceLastMilestone === undefined
              ? undefined
              : {
                  onlineMinutes: Math.round(
                    ledger.projectSinceLastMilestone.onlineMs / 60_000
                  ),
                  approachSwitches:
                    ledger.projectSinceLastMilestone.approachSwitches,
                  setbacks: ledger.projectSinceLastMilestone.setbacks,
                  stagesInterruptedBySetback:
                    ledger.projectSinceLastMilestone.stagesInterruptedBySetback,
                  ...(ledger.projectSinceLastMilestone.closedStages !== undefined && {
                    closedStages: ledger.projectSinceLastMilestone.closedStages,
                  }),
                  ...(ledger.projectSinceLastMilestone.reworkOnlineMs !== undefined && {
                    reworkMinutes: Math.round(
                      ledger.projectSinceLastMilestone.reworkOnlineMs / 60_000
                    ),
                  }),
                  ...(ledger.projectSinceLastMilestone.idleWaitMs !== undefined &&
                    ledger.projectSinceLastMilestone.idleWaitMs >= 60_000 && {
                      idleWaitMinutes: Math.round(
                        ledger.projectSinceLastMilestone.idleWaitMs / 60_000
                      ),
                    }),
                };
          approachLedgerPayload = {
            ...(isStandaloneScope
              ? { scope: "standalone_stages" }
              : { projectWorkspaceId: ledger.projectWorkspaceId }),
            ...(ledger.targetMilestoneId !== undefined && { targetMilestoneId: ledger.targetMilestoneId }),
            ...(ledger.approachId !== undefined && { approachId: ledger.approachId }),
            ...(ledger.expectedStages !== undefined && { expectedStages: ledger.expectedStages }),
            closedStagesWithoutMilestone: ledger.closedStagesWithoutMilestone,
            ...(ledger.expectedStages !== undefined && ledger.expectedStages > 0 &&
              ledger.closedStagesWithoutMilestone > ledger.expectedStages && {
                stageBudgetOverrunRatio:
                  Math.round((ledger.closedStagesWithoutMilestone / ledger.expectedStages) * 10) / 10,
              }),
            ...((ledger.reaffirmsWithoutMilestone ?? 0) > 0 && {
              reaffirmsWithoutMilestone: ledger.reaffirmsWithoutMilestone,
            }),
            totalOnlineMinutes: Math.round(ledger.totalOnlineMs / 60_000),
            reworkAndUpkeepMinutes: Math.round(ledger.reworkAndUpkeepOnlineMs / 60_000),
            ...(ledger.idleWaitMs !== undefined && ledger.idleWaitMs >= 60_000 && {
              idleWaitMinutes: Math.round(ledger.idleWaitMs / 60_000),
            }),
            knownCommuteMeters: Math.round(ledger.totalKnownCommuteM),
            topLosses: ledger.topLosses,
            ...(ledger.setbacksBySpace !== undefined && Object.keys(ledger.setbacksBySpace).length > 0 && {
              setbacksBySpace: ledger.setbacksBySpace,
            }),
            ...(ledger.recentSetbacks !== undefined && ledger.recentSetbacks.length > 0 && {
              recentSetbacks: ledger.recentSetbacks,
            }),
            ...(projectSinceSummary !== undefined && {
              projectSinceLastMilestone: projectSinceSummary,
            }),
            ...(Object.keys(byGoalKindSummary).length > 0
              ? { byGoalKind: byGoalKindSummary }
              : {}),
            ...(recentStagesSummary.length > 0
              ? { recentStages: recentStagesSummary }
              : {}),
          };
        }
        const triggerProposalsPayload =
          review.triggerProposals !== undefined && review.triggerProposals.length > 0
            ? review.triggerProposals.map((proposal) => ({
                itemId: proposal.itemId,
                reason: proposal.reason,
                ...(proposal.phase !== undefined && { phase: proposal.phase }),
                ...(proposal.facts !== undefined && { facts: proposal.facts }),
              }))
            : undefined;
        let droppedAgendaAlternatives:
          | ReadonlyArray<{
              readonly id: string;
              readonly text: string;
              readonly note?: string;
            }>
          | undefined;
        let openLearningOpportunities:
          | ReadonlyArray<{
              readonly key: string;
              readonly kind: string;
              readonly severity: string;
              readonly occurrences: number;
            }>
          | undefined;
        let activeReflexCount: number | undefined;
        let exploredEnvelope: WorkspaceSpaceFrontierEnvelope | undefined;
        let stageCurrentMethod:
          | {
              readonly workspaceId: string;
              readonly currentMethod: string;
              readonly methodRevision: number;
              readonly workspaceRevision: number;
              readonly stale: boolean;
            }
          | undefined;
        let stageConstraints:
          | {
              readonly workspaceId: string;
              readonly constraints: ReadonlyArray<{
                readonly id: string;
                readonly text: string;
                readonly appliesWhen?: string;
                readonly missingAppliesWhen?: true;
                readonly revisitWhen?: string;
                readonly missingRevisitWhen?: true;
                readonly ageMinutes?: number;
              }>;
            }
          | undefined;
        let projectConstraints: typeof stageConstraints;
        let projectAnchors:
          | {
              readonly workspaceId: string;
              readonly anchors: ReadonlyArray<{
                readonly id: string;
                readonly label: string;
                readonly location: string;
                readonly space?: string;
                readonly note?: string;
                readonly ageMinutes?: number;
              }>;
            }
          | undefined;
        let projectFindings:
          | {
              readonly workspaceId: string;
              readonly findings: ReadonlyArray<{
                readonly id: string;
                readonly kind: string;
                readonly statement: string;
                readonly ageMinutes?: number;
              }>;
            }
          | undefined;
        let parentProject:
          | {
              readonly workspaceId: string;
              readonly revision: number;
              readonly approachId?: string;
            }
          | undefined;
        let openAgendaItems:
          | ReadonlyArray<{
              readonly id: string;
              readonly kind: string;
              readonly horizon: string;
              readonly text: string;
              readonly note?: string;
              readonly due?: boolean;
            }>
          | undefined;
        let durableDepletions:
          | ReadonlyArray<{
              readonly resource: string;
              readonly depletedCount: number;
              readonly replacedCount: number;
              readonly unitMaxDurability?: number;
              readonly itemCount?: number;
              readonly onlineMinutes: number;
            }>
          | undefined;
        let skillDerivationEnabled = true;
        if (options.service.retrospectiveContext !== undefined) {
          try {
            const ctx = await options.service.retrospectiveContext(sessionKey, now);
            droppedAgendaAlternatives = ctx.droppedAgendaAlternatives;
            openLearningOpportunities = ctx.openLearningOpportunities;
            activeReflexCount = ctx.activeReflexCount;
            exploredEnvelope = ctx.exploredEnvelope;
            durableDepletions = ctx.durableDepletions;
            stageCurrentMethod = ctx.stageCurrentMethod;
            stageConstraints = ctx.stageConstraints;
            projectConstraints = ctx.projectConstraints;
            projectAnchors = ctx.projectAnchors;
            projectFindings = ctx.projectFindings;
            parentProject = ctx.parentProject;
            openAgendaItems = ctx.openAgendaItems;
            if (ctx.skillDerivationEnabled === false) {
              skillDerivationEnabled = false;
            }
          } catch {
            // Read-only retrospective context is best-effort; never block review delivery.
          }
        } else if (options.service.agenda !== undefined) {
          try {
            const dropped = await options.service.agenda(sessionKey, {
              status: "dropped",
              limit: 5,
            });
            if (dropped.length > 0) {
              droppedAgendaAlternatives = dropped.map((item) => ({
                id: item.id,
                text: item.text,
                ...(item.note !== undefined && { note: item.note }),
              }));
            }
          } catch {
            // Read-only agenda snapshot is best-effort; never block retrospective delivery.
          }
        }
        const hasDurableOrReworkSignals =
          (durableDepletions !== undefined && durableDepletions.length > 0) ||
          (ledger !== undefined &&
            (ledger.reworkAndUpkeepOnlineMs > 0 ||
              (ledger.projectSinceLastMilestone?.reworkOnlineMs ?? 0) > 0 ||
              (ledger.setbacksBySpace !== undefined &&
                Object.keys(ledger.setbacksBySpace).length > 0)));
        const hasSpatialScaleSignals =
          exploredEnvelope !== undefined ||
          (ledger !== undefined && ledger.totalKnownCommuteM > 0);
        const reviewContextFields: string[] = [];
        if (triggerProposalsPayload !== undefined) {
          reviewContextFields.push("triggerProposals");
        }
        if (ledger !== undefined) {
          reviewContextFields.push(
            "stageBudgetOverrunRatio",
            "projectSinceLastMilestone"
          );
        }
        if (hasDurableOrReworkSignals) {
          reviewContextFields.push("durableDepletions", "setbacksBySpace");
        }
        if (ledger !== undefined) {
          reviewContextFields.push("recentSetbacks");
        }
        if (hasSpatialScaleSignals) {
          reviewContextFields.push("exploredEnvelope");
        }
        reviewContextFields.push(
          "droppedAgendaAlternatives",
          "openLearningOpportunities",
          "stageCurrentMethod",
          "stageConstraints",
          "projectConstraints",
          "projectAnchors",
          "projectFindings",
          "openAgendaItems"
        );
        const lastReviewField = reviewContextFields.pop();
        const reviewFieldList =
          lastReviewField === undefined
            ? ""
            : `${reviewContextFields.join(", ")}, or ${lastReviewField}`;
        const noteSegments: string[] = [
          `Single-turn strategic retrospective (mutating action tools are paused for this turn only and resume automatically next turn). Review cumulative stage expenditure, recentStages, and reaffirmsWithoutMilestone vs milestone progress (and ${reviewFieldList} when present).`,
        ];
        if (hasDurableOrReworkSignals) {
          noteSegments.push(
            "Weigh cumulative multi-stage rework and setbacksBySpace against isolated recent tool friction (1-2 failed tries) so you do not discard a viable alternative after two tries and revert to a path that has already accumulated hours of rework or dozens of setbacks. When durableDepletions shows repeated replacement of the same equipment or tool tier, or when reworkAndUpkeepMinutes / projectSinceLastMilestone.reworkMinutes dominates online time or setbacksBySpace shows repeated losses before reaching the target region/space, compare ongoing low-tier repair/replacement cost against a bounded upfront tier, capability, or infrastructure upgrade (verifying mechanics and requirements via resource__query(source:\"knowledge\"))."
          );
        }
        noteSegments.push(
          "Brief setDetour patches or unexecuted fallback items inside a stalled stage rarely break the loop — consider suspending the stalled stage, adding an explicit prerequisite milestone via milestoneOps on the parent project, and opening a dedicated bounded prerequisite stage linked via parentMilestoneId (with verifiable checklist items for missing prerequisites, capability upgrades, or reserves) before resuming the main stage so prerequisite investment is tracked as milestone progress rather than rework. Before updating context__workspace or calling reaffirmApproach:true, you may make read-only queries (resource__query for knowledge/spatial, or load cognitive-learning for cognitive__analyze) to verify game-mechanic, environment, or resource constraints and compare upfront capability/infrastructure investments against recurring per-stage losses."
        );
        if (hasSpatialScaleSignals || ledger !== undefined) {
          noteSegments.push(
            hasSpatialScaleSignals
              ? "When stages overrun expectedStages or a search/trip repeatedly completes with empty or zero yield in the same searched area, record a scoped negative finding (searched region/condition and what was absent, without generalizing a small sample to rare/sparse targets globally) via addFindings or memory__record, update currentMethod to an unsearched area or alternative method, and explicitly check whether the blocked sub-goal is truly a hard prerequisite for downstream milestones (or can be reordered/split) and whether exploredEnvelope reach matches the target's spatial scale (or calls for multi-leg checkpointed frontier progression rather than short single-leg round-trips)."
              : "When stages overrun expectedStages or a search/check repeatedly completes with empty or zero yield under the same condition, record a scoped negative finding via addFindings or memory__record, update currentMethod to an alternative method, and explicitly check whether the blocked sub-goal is truly a hard prerequisite for downstream milestones (or can be reordered/split)."
          );
        }
        noteSegments.push(
          "Explicitly audit persisted state: check whether recorded inferred findings or checklist tactics confused a coincidental background condition or small local scan with the direct failure mechanism, update or clear stale/disproven stageCurrentMethod (context__workspace), retire legacy or overly broad stageConstraints/projectConstraints (removeConstraintIds), disproven or outdated projectAnchors (removeAnchorIds), outdated projectFindings (removeFindingIds), superseded openAgendaItems (context__agenda drop/done), and any disproven [memory] entries (memory__retire or memory__record supersedes using the doc_... handle in Refs:). Record new hazards or preconditions as factual addFindings rather than self-imposed capability bans. On stage close with promoteToParent:true you can also pass removeAnchorIds/removeFindingIds/removeConstraintIds to clean parent project state atomically."
        );
        noteSegments.push(
          skillDerivationEnabled
            ? "If you have been repeating a multi-step procedure or reactive maneuver across stages, you may also use skill__author to distill it into a reusable multi-step derived Skill or use reflex__design to mount an event-triggered standing response; creating a Skill or reflex is optional."
            : "If you have been repeating a reactive maneuver across stages, you may also use reflex__design to mount an event-triggered standing response; creating a reflex is optional."
        );
        noteSegments.push(
          "After recording your workspace/agenda/memory cleanup and decision, stop calling tools and reply with a brief text summary to end this review turn so action tools resume immediately on the next turn."
        );
        if (isStandaloneScope) {
          noteSegments.push(
            "Note: no parent horizon:\"project\" workspace is currently open (reaffirmApproach applies only to a project workspace); update your active stage workspace or open a project workspace if you choose."
          );
        }
        const retroSignal = signal({
          sessionKey, kind: "macro_retrospective", source: "macro_retrospective", createdAt: now,
          summary: JSON.stringify({
            fact: "macro_retrospective",
            actionDispatchPausedForThisTurn: true,
            triggerReasons: review.triggerReasons,
            ...(approachLedgerPayload !== undefined && {
              approachLedger: approachLedgerPayload,
            }),
            ...(triggerProposalsPayload !== undefined && {
              triggerProposals: triggerProposalsPayload,
            }),
            ...(exploredEnvelope !== undefined && {
              exploredEnvelope: {
                ...exploredEnvelope,
                bearings: exploredEnvelope.bearings.slice(0, 6),
              },
            }),
            ...(durableDepletions !== undefined && durableDepletions.length > 0 && {
              durableDepletions,
            }),
            ...(droppedAgendaAlternatives !== undefined && droppedAgendaAlternatives.length > 0 && {
              droppedAgendaAlternatives,
            }),
            ...(openLearningOpportunities !== undefined && openLearningOpportunities.length > 0 && {
              openLearningOpportunities,
            }),
            ...(activeReflexCount !== undefined && { activeReflexCount }),
            ...(parentProject !== undefined && { parentProject }),
            ...(stageCurrentMethod !== undefined && { stageCurrentMethod }),
            ...(stageConstraints !== undefined && { stageConstraints }),
            ...(projectConstraints !== undefined && { projectConstraints }),
            ...(projectAnchors !== undefined && { projectAnchors }),
            ...(projectFindings !== undefined && { projectFindings }),
            ...(openAgendaItems !== undefined && openAgendaItems.length > 0 && { openAgendaItems }),
            note: noteSegments.join(" "),
          }),
        });
        state.limited = false;
        const retroStatus = await runOnce(
          sessionKey,
          {
            trigger: { type: "scheduled", reason: "macro_retrospective" },
            signals: [retroSignal],
          },
          review.preferredMode === undefined
            ? undefined
            : { retrospectivePreferredMode: review.preferredMode }
        );
        if (retroStatus === "skipped_active_run" || retroStatus === "skipped_non_quiescent") {
          review.restore();
          return;
        }
        state.consecutiveIdleHeartbeats = 0;
        // scheduleNext applies the fast follow-up to the workspace left open by the Agent.
        state.heartbeatIntervalMs = heartbeatSeconds === 0 ? Number.POSITIVE_INFINITY : heartbeatSeconds * 1_000;
        state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
        return;
      }
    }
    const idleSeconds = Math.max(
      0,
      Math.floor((now - (state.lastRunEndedAt ?? state.startedAt)) / 1_000)
    );
    const workspaceLifecycle =
      (await options.service.workspace?.(sessionKey))?.lifecycle ?? null;
    const pendingStageBoundary =
      !activeSleepWakeup &&
      (options.service.hasPendingClosedStageBoundary?.(sessionKey) ?? false);
    const unfinishedWorkspace =
      workspaceLifecycle === "open" || workspaceLifecycle === "suspended";
    const activeWorkspaceFollowupMs =
      driverCfg.activeWorkspaceFollowupSeconds * 1_000;
    const fastFollowupEnabled = activeWorkspaceFollowupMs > 0;
    const budgetFollowupActive =
      fastFollowupEnabled &&
      state.lastRunBudgetExhausted &&
      state.consecutiveBudgetFollowups < MAX_CONSECUTIVE_BUDGET_FOLLOWUPS &&
      heartbeatSeconds * 1_000 > activeWorkspaceFollowupMs;
    const fastFollowupActive =
      (fastFollowupEnabled &&
        (workspaceLifecycle === "open" || pendingStageBoundary) &&
        state.consecutiveIdleHeartbeats < 2 &&
        heartbeatSeconds * 1_000 > activeWorkspaceFollowupMs) ||
      budgetFollowupActive;
    const effectiveMinWaitMs = fastFollowupActive
      ? activeWorkspaceFollowupMs
      : heartbeatSeconds * 1_000;
    const effectiveHeartbeatAt =
      state.nextHeartbeatAt === null
        ? null
        : fastFollowupActive
          ? Math.min(
              state.nextHeartbeatAt,
              (state.lastRunEndedAt ?? state.startedAt) +
                activeWorkspaceFollowupMs
            )
          : state.nextHeartbeatAt;
    if (
      heartbeatSeconds <= 0 ||
      activeSleepWakeup ||
      effectiveHeartbeatAt === null ||
      now < effectiveHeartbeatAt ||
      now - (state.lastRunEndedAt ?? state.startedAt) < effectiveMinWaitMs ||
      !canRun(state, maxRuns, maxConsecutiveFailures, now)
    ) {
      if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
        state.limited = true;
      }
      return;
    }
    state.limited = false;
    const health = options.service.adapterHealth(sessionKey);
    const unfinishedWorkspaceIdle =
      unfinishedWorkspace && state.consecutiveIdleHeartbeats >= 1;
    const facts = {
      idleSeconds,
      lastRunEndedAt:
        state.lastRunEndedAt === null
          ? null
          : new Date(state.lastRunEndedAt).toISOString(),
      scheduledWakeup:
        wakeup === null ? null : new Date(wakeup.at).toISOString(),
      adapterHealth: health,
      ...(unfinishedWorkspaceIdle
        ? {
            workspaceLifecycle,
            activeRunningExecutions: 0,
            consecutiveIdleHeartbeats: state.consecutiveIdleHeartbeats,
            operatorInputPending: false,
            runtimeFact: `Autonomous session: workspace lifecycle is ${workspaceLifecycle} with 0 active executions and no operator reply pending; waiting passively does not produce an operator prompt.`,
          }
        : {}),
    };
    const escalateUnfinishedWorkspaceIdle =
      unfinishedWorkspace && state.consecutiveIdleHeartbeats >= 2;
    const escalateGoalStagnation =
      options.service.consumeGoalStagnationEscalation?.(sessionKey) ?? false;
    const escalateDeliberate =
      escalateUnfinishedWorkspaceIdle || escalateGoalStagnation;
    const toolBatchesBefore = state.toolBatchCount;
    const runStatus = await runOnce(sessionKey, {
      trigger: {
        type: "scheduled",
        reason: "idle_heartbeat",
        ...(escalateDeliberate ? { mode: "deliberate" as const } : {}),
      },
      signals: [
        signal({
          sessionKey,
          kind: "idle_heartbeat",
          source: "idle_heartbeat",
          summary: JSON.stringify(facts),
          createdAt: now,
        }),
      ],
    });
    if (budgetFollowupActive && runStatus === "budget_exhausted") {
      state.consecutiveBudgetFollowups += 1;
    }
    if (state.toolBatchCount > toolBatchesBefore) {
      // Tool activity occurred during this wakeup; keep the base heartbeat
      // interval instead of backing off an active session.
      state.consecutiveIdleHeartbeats = 0;
      state.heartbeatIntervalMs = heartbeatSeconds * 1_000;
    } else {
      state.consecutiveIdleHeartbeats += 1;
      const maxIdleSeconds = driverCfg.maxIdleHeartbeatSeconds;
      const activeWorkspaceMaxIdleSeconds =
        driverCfg.activeWorkspaceMaxIdleSeconds;
      const effectiveMaxIdleSeconds = unfinishedWorkspace
        ? Math.min(maxIdleSeconds, activeWorkspaceMaxIdleSeconds)
        : maxIdleSeconds;
      if (
        fastFollowupEnabled &&
        workspaceLifecycle === "open" &&
        state.consecutiveIdleHeartbeats === 1 &&
        heartbeatSeconds * 1_000 > activeWorkspaceFollowupMs
      ) {
        state.heartbeatIntervalMs = activeWorkspaceFollowupMs;
      } else {
        state.heartbeatIntervalMs = Math.min(
          Math.max(state.heartbeatIntervalMs, heartbeatSeconds * 1_000) * 2,
          effectiveMaxIdleSeconds * 1_000
        );
      }
    }
    state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
  };

  const scheduleNext = async (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    state.cancelTimer?.();
    state.cancelTimer = undefined;
    if (!state.active) {
      return;
    }
    const record = await options.service.get(sessionKey);
    if (!state.active) {
      return;
    }
    if (record === null || record.phase !== "running") {
      state.cancelTimer = timer.schedule(5_000, () => {
        void tick(sessionKey).catch((error: unknown) => {
          state.lastError = error instanceof Error ? error.message : String(error);
        });
      });
      return;
    }
    const spec = await options.service.spec(sessionKey);
    const driverCfg = await resolveDriver(sessionKey, spec);
    const now = clock();
    const heartbeatSeconds = driverCfg.idleHeartbeatSeconds;
    if (state.nextHeartbeatAt === null) {
      state.nextHeartbeatAt =
        (state.lastRunEndedAt ?? state.startedAt) +
        (heartbeatSeconds === 0
          ? Number.POSITIVE_INFINITY
          : heartbeatSeconds * 1_000);
    }
    const wakeup = await options.wakeups.read(sessionKey);
    const activeSleepWakeup = hasActiveSleepWakeup(state, wakeup);
    const activeWorkspace =
      (await options.service.workspace?.(sessionKey))?.lifecycle === "open";
    const pendingStageBoundary =
      !activeSleepWakeup &&
      (options.service.hasPendingClosedStageBoundary?.(sessionKey) ?? false);
    const activeWorkspaceFollowupMs =
      driverCfg.activeWorkspaceFollowupSeconds * 1_000;
    const fastFollowupEnabled = activeWorkspaceFollowupMs > 0;
    const budgetFollowupActive =
      fastFollowupEnabled &&
      state.lastRunBudgetExhausted &&
      state.consecutiveBudgetFollowups < MAX_CONSECUTIVE_BUDGET_FOLLOWUPS;
    const fastFollowupAt =
      heartbeatSeconds > 0 &&
      fastFollowupEnabled &&
      (((activeWorkspace || pendingStageBoundary) &&
        state.consecutiveIdleHeartbeats < 2) ||
        budgetFollowupActive) &&
      heartbeatSeconds * 1_000 > activeWorkspaceFollowupMs
        ? (state.lastRunEndedAt ?? state.startedAt) +
          activeWorkspaceFollowupMs
        : Number.POSITIVE_INFINITY;
    const wakeupAt = wakeup?.at ?? Number.POSITIVE_INFINITY;
    let next = Math.min(
      wakeupAt,
      state.nextHeartbeatAt ?? Number.POSITIVE_INFINITY,
      fastFollowupAt
    );
    let prePlanAt = Number.POSITIVE_INFINITY;
    const prePlanDelayMs = driverCfg.prePlanDelayMs;
    const continuation = options.service.continuationState?.(sessionKey) ?? null;
    const canPrePlan = continuation !== null && continuation.queued === null;
    const pendingReview = options.service.peekMacroRetrospective?.(sessionKey) !== undefined;
    if ((!activeSleepWakeup && canPrePlan) || pendingReview) {
      const port = await options.service.driverPort(sessionKey);
      const openStatus =
        port === null
          ? null
          : await port.runtime.getSessionStatus(port.sessionId);
      const openIds =
        openStatus === null
          ? []
          : (openStatus.runningExecutionIds ?? openStatus.openExecutionIds);
      const newestOpen =
        openIds.length > 0 ? openIds[openIds.length - 1] : undefined;
      const activeExecId = continuation?.inFlight?.executionId ?? newestOpen;
      if (
        !activeSleepWakeup &&
        prePlanDelayMs > 0 &&
        canPrePlan &&
        activeExecId !== undefined &&
        state.prePlannedExecutionId !== activeExecId
      ) {
        let seenAt = state.executionFirstSeen.get(activeExecId);
        if (seenAt === undefined) {
          seenAt =
            continuation.inFlight?.executionId === activeExecId
              ? continuation.inFlight.startedAt
              : now;
          state.executionFirstSeen.set(activeExecId, seenAt);
        }
        prePlanAt = prePlanQuietSince(seenAt, state) + prePlanDelayMs;
      } else if (pendingReview && openStatus !== null && openStatus.activeRun === undefined && activeExecId === undefined) {
        const maxRuns = spec?.limits.maxRunsPerHour ?? DEFAULT_SESSION_LIMITS.maxRunsPerHour;
        const maxFailures = spec?.limits.maxConsecutiveFailedRuns ?? DEFAULT_SESSION_LIMITS.maxConsecutiveFailedRuns;
        if (canRun(state, maxRuns, maxFailures, now)) {
          // A pending review must schedule independently of the idle heartbeat,
          // so fall back to the legacy 3 s delay when fast follow-up is disabled (0).
          const reviewDelayMs = fastFollowupEnabled
            ? activeWorkspaceFollowupMs
            : LEGACY_REVIEW_FOLLOWUP_MS;
          next = Math.min(next, now + reviewDelayMs);
        } else {
          // An overdue heartbeat must not repeatedly claim and restore the same review.
          next = state.failureLimited ? now + 30_000 : (state.runTimestamps[0] ?? now) + RUN_WINDOW_MS;
        }
      }
    }
    if (!state.active) {
      return;
    }
    next = Math.min(next, prePlanAt);
    const delay =
      next === Number.POSITIVE_INFINITY
        ? 30_000
        : Math.max(prePlanAt <= next ? 200 : 1_000, next - now);
    state.cancelTimer = timer.schedule(delay, () => {
      void tick(sessionKey).catch((error: unknown) => {
        state.lastError = error instanceof Error ? error.message : String(error);
      });
    });
  };

  const runTick = async (sessionKey: string): Promise<void> => {
    try {
      await evaluate(sessionKey);
    } finally {
      await scheduleNext(sessionKey);
    }
  };

  const tick = (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    const next = (state.tickChain ?? Promise.resolve()).then(() =>
      runTick(sessionKey)
    );
    state.tickChain = next.catch(() => undefined);
    return next;
  };

  const reschedule = (sessionKey: string): Promise<void> => {
    const state = stateFor(sessionKey);
    const next = (state.tickChain ?? Promise.resolve()).then(async () => {
      if (state.active && state.running === undefined && !state.evaluating) {
        await scheduleNext(sessionKey);
      }
    });
    state.tickChain = next.catch(() => undefined);
    return next;
  };

  /**
   * Event-policy hook registered while this Driver is active. It reports
   * whether a pending macro retrospective owns the next idle thinking
   * opportunity, so non-urgent event wakeups stay queued instead of waking a
   * `fast` Run first. It never consumes the review, never drops an event, and
   * never blocks an urgent (high/critical) event.
   */
  const canDeferNonUrgentForMacroRetrospective = async (
    sessionKey: string
  ): Promise<boolean> => {
    const state = stateFor(sessionKey);
    if (
      !state.active ||
      state.pendingInitialRun ||
      state.pendingReflexWakeup ||
      state.pendingContinuationWakeup ||
      state.pendingPeerChatWakeup ||
      options.service.peekMacroRetrospective?.(sessionKey) === undefined ||
      options.service.isRetrospectiveSafeToRun?.(sessionKey, clock()) === false
    ) {
      return false;
    }
    const record = await options.service.get(sessionKey);
    if (
      record === null ||
      record.phase !== "running" ||
      !record.briefDelivered
    ) {
      return false;
    }
    const wakeup = await options.wakeups.read(sessionKey);
    const now = clock();
    if (wakeup !== null && wakeup.at <= now) {
      return false;
    }
    const spec = await options.service.spec(sessionKey);
    const maxRuns =
      spec?.limits.maxRunsPerHour ?? DEFAULT_SESSION_LIMITS.maxRunsPerHour;
    const maxConsecutiveFailures =
      spec?.limits.maxConsecutiveFailedRuns ??
      DEFAULT_SESSION_LIMITS.maxConsecutiveFailedRuns;
    if (!canRun(state, maxRuns, maxConsecutiveFailures, now)) {
      return false;
    }
    // A deferred background notice arriving while the Driver is idle would
    // otherwise wait for the next heartbeat timer. Wake one immediate
    // evaluation so the retrospective runs and the queue drains promptly.
    if (
      !state.evaluating &&
      !state.running &&
      !state.deferredRetroTickScheduled
    ) {
      state.deferredRetroTickScheduled = true;
      queueMicrotask(() => {
        state.deferredRetroTickScheduled = false;
        if (state.active && !state.evaluating && !state.running) {
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        }
      });
    }
    return true;
  };

  const missedWakeup = async (
    sessionKey: string,
    startedAt: number
  ): Promise<void> => {
    const state = stateFor(sessionKey);
    const wakeup: ScheduledWakeup | null = await options.wakeups.read(sessionKey);
    if (wakeup === null) {
      return;
    }
    const persisted = await options.service.get(sessionKey);
    const recoveredFromOffline =
      persisted?.offlineIntervals.some(
        (interval) =>
          interval.to !== undefined && interval.to > wakeup.scheduledAt
      ) === true;
    if (wakeup.at > startedAt && !recoveredFromOffline) {
      return;
    }
    await options.wakeups.clear(sessionKey);
    state.pendingSignals.push(
      signal({
        sessionKey,
        kind: "missed_wakeup",
        source: "agent_wakeup",
        summary: JSON.stringify({
          fact:
            wakeup.at <= startedAt
              ? "missed_while_offline"
              : "cleared_after_offline",
          scheduledAt: new Date(wakeup.scheduledAt).toISOString(),
          dueAt: new Date(wakeup.at).toISOString(),
          note: wakeup.note ?? null,
        }),
        createdAt: clock(),
      })
    );
  };

  const implementation: SessionDriver = {
    async start(sessionKey, startOptions = {}) {
      const state = stateFor(sessionKey);
      if (state.active) {
        return;
      }
      state.active = true;
      state.limited = false;
      state.failureLimited = false;
      state.consecutiveFailures = 0;
      state.lastError = null;
      const persisted = await options.service.get(sessionKey);
      if (persisted?.lastRunEndedAt !== undefined) {
        state.lastRunEndedAt = persisted.lastRunEndedAt;
      }
      const startedAt = clock();
      state.startedAt = startedAt;
      state.nextHeartbeatAt = null;
      state.consecutiveIdleHeartbeats = 0;
      state.lastRunBudgetExhausted = false;
      state.consecutiveBudgetFollowups = 0;
      state.executionFirstSeen.clear();
      state.prePlannedExecutionId = null;
      state.pendingContinuationWakeup = false;
      state.pendingPeerChatWakeup = false;
      state.pendingReflexWakeup = false;
      state.wakeupChangeSeq += 1;
      state.wakeupSeqAtRunStart = null;
      state.supersededSleepWakeupId = null;
      state.pendingInitialRun = startOptions.triggerInitialRun === true;
      state.unsubscribe = options.wakeups.subscribe((changed) => {
        if (changed === sessionKey) {
          state.wakeupChangeSeq += 1;
          state.supersededSleepWakeupId = null;
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        }
      });
      const port = await options.service.driverPort(sessionKey);
      const spec = await options.service.spec(sessionKey);
      const driverCfg = await resolveDriver(sessionKey, spec);
      const baseSeconds = driverCfg.idleHeartbeatSeconds;
      state.heartbeatIntervalMs = baseSeconds * 1_000;
      state.unsubscribeReflex = options.service.subscribeReflexTriggers(
        sessionKey,
        () => {
          void driverRef.notifyReflexResult(sessionKey).catch(
            (error: unknown) => {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            }
          );
        }
      );
      state.unsubscribeContinuation =
        options.service.subscribeContinuationTriggers?.(sessionKey, () => {
          const current = sessions.get(sessionKey);
          if (current === undefined || !current.active) return;
          current.pendingContinuationWakeup = true;
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        });
      state.unsubscribePeerChat =
        options.service.subscribePeerChatTriggers?.(sessionKey, () => {
          state.pendingPeerChatWakeup = true;
          if (state.active && state.running === undefined) {
            void tick(sessionKey).catch((error: unknown) => {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            });
          }
        });
      state.unsubscribeRetrospective?.();
      state.unsubscribeRetrospective =
        options.service.subscribeRetrospectiveTriggers?.(sessionKey, () => {
          if (
            state.active &&
            state.running === undefined &&
            !state.evaluating
          ) {
            void reschedule(sessionKey).catch((error: unknown) => {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            });
          }
        });
      state.unsubscribeRetroDeferral?.();
      state.unsubscribeRetroDeferral =
        options.service.registerMacroRetrospectiveDeferral?.(
          sessionKey,
          () => canDeferNonUrgentForMacroRetrospective(sessionKey)
        );
      state.unsubscribeObserver = port?.observer.subscribe((event) => {
        if (event.kind === "tool:batch_after") {
          state.toolBatchCount += 1;
          state.consecutiveIdleHeartbeats = 0;
          state.heartbeatIntervalMs = baseSeconds * 1_000;
          state.nextHeartbeatAt = clock() + state.heartbeatIntervalMs;
          void tick(sessionKey).catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        } else if (event.kind === "wakeup_run_accepted") {
          state.wakeupSeqAtRunStart = state.wakeupChangeSeq;
          state.pendingContinuationWakeup = false;
        } else if (event.kind === "wakeup_run_finished") {
          const wakeupOutcome = readWakeupFinishOutcome(event.payload);
          state.lastRunEndedAt = clock();
          state.consecutiveIdleHeartbeats = 0;
          if (!wakeupOutcome.failed) {
            state.consecutiveFailures = 0;
            state.limited = false;
            state.failureLimited = false;
          }
          state.lastRunBudgetExhausted = wakeupOutcome.budgetExhausted;
          if (!wakeupOutcome.budgetExhausted) {
            state.consecutiveBudgetFollowups = 0;
          }
          state.heartbeatIntervalMs = baseSeconds * 1_000;
          state.nextHeartbeatAt =
            state.lastRunEndedAt + state.heartbeatIntervalMs;
          const seqAtStart =
            state.wakeupSeqAtRunStart ?? state.wakeupChangeSeq;
          state.wakeupSeqAtRunStart = null;
          // Sequence run-finish recording before ticking (which flushes
          // learning opportunities and processes pending wakeups) so severe
          // setbacks (e.g. death) wake reflection immediately.
          void (async () => {
            if (state.wakeupChangeSeq === seqAtStart) {
              try {
                const existingWakeup = await options.wakeups.read(sessionKey);
                if (
                  existingWakeup !== null &&
                  state.active &&
                  state.wakeupChangeSeq === seqAtStart
                ) {
                  state.supersededSleepWakeupId = existingWakeup.id;
                }
              } catch (error) {
                state.lastError =
                  error instanceof Error ? error.message : String(error);
              }
            }
            try {
              await options.service.recordRunFinished(
                sessionKey,
                wakeupOutcome.runId
              );
            } catch (error) {
              state.lastError =
                error instanceof Error ? error.message : String(error);
            }
            await tick(sessionKey);
          })().catch((error: unknown) => {
            state.lastError =
              error instanceof Error ? error.message : String(error);
          });
        }
        // A terminal execution is delivered once by the P6 Notice Bridge:
        // it persists the notice, publishes the observation, and starts the
        // wakeup Run itself. The Driver must not turn the same observer event
        // into a second thinking opportunity.
      });
      await missedWakeup(sessionKey, startedAt);
      const record = await options.service.get(sessionKey);
      if (record === null || record.phase !== "running") {
        await scheduleNext(sessionKey);
        return;
      }
      if (startOptions.waitForFirstRun === false) {
        let settled = false;
        const tickPromise = tick(sessionKey);
        void tickPromise.then(
          () => {
            settled = true;
          },
          (error: unknown) => {
            settled = true;
            state.lastError =
              error instanceof Error ? error.message : String(error);
          }
        );
        // Return once the runtime reports an active Run (or the Driver
        // decided not to run). This closes the pause/stop race without
        // waiting for the Run itself.
        if (port === null) {
          return;
        }
        const deadline = Date.now() + 2_000;
        while (!settled && Date.now() < deadline) {
          let status;
          try {
            status = await port.runtime.getSessionStatus(port.sessionId);
          } catch (error) {
            state.lastError =
              error instanceof Error ? error.message : String(error);
            return;
          }
          if (status.activeRun !== undefined) {
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return;
      }
      await tick(sessionKey);
    },
    async stop(sessionKey, stopOptions) {
      const state = sessions.get(sessionKey);
      if (state === undefined) {
        return;
      }
      state.active = false;
      state.pendingInitialRun = false;
      state.pendingContinuationWakeup = false;
      state.pendingPeerChatWakeup = false;
      state.pendingReflexWakeup = false;
      state.lastRunBudgetExhausted = false;
      state.consecutiveBudgetFollowups = 0;
      state.wakeupChangeSeq += 1;
      state.wakeupSeqAtRunStart = null;
      state.supersededSleepWakeupId = null;
      state.nextHeartbeatAt = null;
      state.cancelTimer?.();
      state.cancelTimer = undefined;
      state.unsubscribe?.();
      state.unsubscribe = undefined;
      state.unsubscribeObserver?.();
      state.unsubscribeObserver = undefined;
      state.unsubscribeReflex?.();
      state.unsubscribeReflex = undefined;
      state.unsubscribeContinuation?.();
      state.unsubscribeContinuation = undefined;
      state.unsubscribePeerChat?.();
      state.unsubscribePeerChat = undefined;
      state.unsubscribeRetrospective?.();
      state.unsubscribeRetrospective = undefined;
      state.unsubscribeRetroDeferral?.();
      state.unsubscribeRetroDeferral = undefined;
      if (state.running === undefined) {
        return;
      }
      if (stopOptions?.timeoutMs === undefined) {
        await state.running;
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          state.running.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, stopOptions.timeoutMs!));
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
    tick,
    async notifyReflexResult(sessionKey) {
      const state = sessions.get(sessionKey);
      if (state === undefined || !state.active) {
        return;
      }
      const record = await options.service.get(sessionKey);
      if (record === null || record.phase !== "running") {
        return;
      }
      const reflexStatus = await runOnce(sessionKey, {
        trigger: { type: "scheduled", reason: "reflex_result" },
      });
      if (reflexStatus === "skipped_active_run") {
        state.pendingReflexWakeup = true;
      }
    },
    status(sessionKey) {
      const state = sessions.get(sessionKey);
      if (state === undefined || !state.active) {
        return null;
      }
      return {
        active: state.active,
        limited: state.limited,
        failureLimited: state.failureLimited,
        lastRunEndedAt: state.lastRunEndedAt,
        pendingMissedWakeups: state.pendingSignals.length,
        runsThisWindow: state.runTimestamps.length,
        lastError: state.lastError,
      };
    },
  };
  Object.assign(driverRef, implementation);
  return driverRef;
}
