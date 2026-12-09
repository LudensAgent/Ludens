import { randomUUID } from "node:crypto";

import {
  isNonEmptyString,
  isNonNegativeInteger,
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import { withLock } from "@ludensagent/core/session/locks.ts";
import { isSafePathSegment } from "@ludensagent/core/session/session-io.ts";
import { isReasoningMode } from "@ludensagent/core/session/types.ts";
import type {
  ReasoningMode,
  SessionId,
} from "@ludensagent/core/session/types.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import {
  invalidReasoningInput,
  ReasoningError,
} from "@ludensagent/core/reasoning/errors.ts";
import { createInMemoryReasoningRequestStore } from "@ludensagent/core/reasoning/pending-requests.ts";
import {
  createDefaultModePolicy,
  validateModeEvaluationInput,
} from "@ludensagent/core/reasoning/policy.ts";
import type { ModePolicy } from "@ludensagent/core/reasoning/policy.ts";
import { validateReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import {
  MODE_DECISION_SOURCES,
} from "@ludensagent/core/reasoning/types.ts";
import type {
  ModeChangeRecord,
  ModeDecision,
  ModeDecisionSource,
  ModeEvaluationInput,
  ModeRequestInput,
  ModeRequestResult,
  ModeSwitchOptions,
  ModeSwitchResult,
  PendingModeRequest,
  ReasoningProfile,
  ReasoningProfiles,
  ReasoningRequestStore,
} from "@ludensagent/core/reasoning/types.ts";

export const MAX_MODE_REQUEST_REASON_LENGTH = 512;

/** Sessions without a stored mode are interpreted as fast (P4 design 10.2). */
const DEFAULT_MODE: ReasoningMode = "fast";

const MODE_DECISION_SOURCE_SET: ReadonlySet<string> = new Set(
  MODE_DECISION_SOURCES
);

export interface ModeRequestRateLimit {
  /** Minimum delay between accepted requests for one session. */
  cooldownMs?: number;

  /** Sliding window length; requires maxRequests. */
  windowMs?: number;

  /** Maximum accepted requests per window; requires windowMs. */
  maxRequests?: number;
}

export interface ReasoningModeManagerDeps {
  sessions: Pick<SessionManager, "get" | "setReasoningMode">;
  profiles: ReasoningProfiles;

  policy?: ModePolicy;
  pendingStore?: ReasoningRequestStore;

  requestRateLimit?: ModeRequestRateLimit;

  clock?: () => number;
  generateRequestId?: () => string;

  /** Structured audit sink for successful mode changes (best-effort). */
  onModeChange?: (record: ModeChangeRecord) => void | Promise<void>;

  /**
   * Observes audit-sink failures without changing the committed switch. The
   * composition layer can use this to alert that a change was persisted but
   * its audit record may be missing. Its own sync throws or async rejections
   * are swallowed.
   */
  onModeChangeError?: (
    error: unknown,
    record: ModeChangeRecord
  ) => void | Promise<void>;
}

export interface ReasoningModeManager {
  /** Reads the P1 session mode; absent means fast. Never writes. */
  getMode(sessionId: SessionId): Promise<ReasoningMode>;

  /** Profile for the session's next Run, based on its current mode. */
  getProfile(sessionId: SessionId): Promise<ReasoningProfile>;

  /**
   * Profile for a Run mode pinned at creation. Use this for an existing Run;
   * the session's current mode may already have changed.
   */
  getProfileFor(mode: ReasoningMode): ReasoningProfile;

  /** Evaluates facts without touching the Session. */
  evaluate(input: ModeEvaluationInput): Promise<ModeDecision>;

  /**
   * Persists the mode for subsequent Runs. The session must already be
   * restored in the provided SessionManager, because P1 writes are rejected
   * otherwise (`session_not_loaded`). Reads and writes for one session are
   * serialized in this manager; audit emission happens after the lock is
   * released.
   */
  switchMode(
    sessionId: SessionId,
    mode: ReasoningMode,
    reason: string,
    options?: ModeSwitchOptions
  ): Promise<ModeSwitchResult>;

  /**
   * Records an advisory request for a future Run. It never switches the
   * current mode or creates a Turn/Run. Requests for one session are
   * serialized, the newest request replaces the previous one regardless of
   * source, and rate limiting is checked before the write. Runtime-enforced
   * constraints must not rely on this store; they belong to a separate runtime
   * policy applied before a Run.
   */
  requestMode(input: ModeRequestInput): Promise<ModeRequestResult>;

  /**
   * Clears transient rate-limit state for one session. The caller should
   * invoke this when the Session closes. It serializes with in-flight requests
   * for the same session; pending requests are unaffected.
   */
  clearRateLimitState(sessionId: SessionId): Promise<void>;

  /**
   * Non-destructive read for the consumption flow. The caller should evaluate
   * and switch first, then acknowledge the same request id. A failed evaluate
   * or switch leaves the request in place for a later Turn.
   */
  peekPendingRequest(
    sessionId: SessionId
  ): Promise<PendingModeRequest | null>;

  /**
   * Removes only the matching request id. Returns false for a stale id, so a
   * newer overwriting request is never deleted.
   */
  acknowledgePendingRequest(
    sessionId: SessionId,
    requestId: string
  ): Promise<boolean>;
}

function rateLimited(sessionId: SessionId): ReasoningError {
  return new ReasoningError(
    "request_rate_limited",
    `reasoning mode requests for session ${sessionId} are rate limited`
  );
}

function validateSessionId(input: unknown): SessionId {
  if (!isNonEmptyString(input)) {
    throw invalidReasoningInput("sessionId must be a non-empty string");
  }
  if (!isSafePathSegment(input)) {
    throw invalidReasoningInput("sessionId must be a safe path segment");
  }
  return input;
}

function validateReason(
  value: unknown,
  label: string,
  maxLength?: number
): string {
  if (!isNonEmptyString(value)) {
    throw invalidReasoningInput(`${label} must be a non-empty string`);
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw invalidReasoningInput(
      `${label} must be at most ${maxLength} characters`
    );
  }
  return value;
}

function isModeDecisionSource(value: unknown): value is ModeDecisionSource {
  return typeof value === "string" && MODE_DECISION_SOURCE_SET.has(value);
}

export function createReasoningModeManager(
  deps: ReasoningModeManagerDeps
): ReasoningModeManager {
  if (!isRecord(deps)) {
    throw invalidReasoningInput("manager dependencies must be an object");
  }
  if (
    !isRecord(deps.sessions) ||
    typeof deps.sessions.get !== "function" ||
    typeof deps.sessions.setReasoningMode !== "function"
  ) {
    throw invalidReasoningInput(
      "sessions must provide get and setReasoningMode"
    );
  }
  if (
    deps.requestRateLimit !== undefined &&
    !isRecord(deps.requestRateLimit)
  ) {
    throw invalidReasoningInput("requestRateLimit must be an object");
  }

  const profiles = validateReasoningProfiles(deps.profiles);
  const policy =
    deps.policy === undefined ? createDefaultModePolicy() : deps.policy;
  if (!isRecord(policy) || typeof policy.evaluate !== "function") {
    throw invalidReasoningInput("policy must provide evaluate");
  }
  const pendingStore =
    deps.pendingStore === undefined
      ? createInMemoryReasoningRequestStore()
      : deps.pendingStore;
  if (
    !isRecord(pendingStore) ||
    typeof pendingStore.put !== "function" ||
    typeof pendingStore.peek !== "function" ||
    typeof pendingStore.acknowledge !== "function"
  ) {
    throw invalidReasoningInput(
      "pendingStore must provide put, peek, and acknowledge"
    );
  }
  for (const [field, value] of [
    ["onModeChange", deps.onModeChange],
    ["onModeChangeError", deps.onModeChangeError],
  ] as const) {
    if (value !== undefined && typeof value !== "function") {
      throw invalidReasoningInput(`${field} must be a function`);
    }
  }

  const clock = deps.clock === undefined ? () => Date.now() : deps.clock;
  const generateRequestId =
    deps.generateRequestId === undefined
      ? () => `mreq_${randomUUID()}`
      : deps.generateRequestId;
  const cooldownMs =
    deps.requestRateLimit?.cooldownMs === undefined
      ? 0
      : deps.requestRateLimit.cooldownMs;
  const windowMs = deps.requestRateLimit?.windowMs;
  const maxRequests = deps.requestRateLimit?.maxRequests;

  for (const [field, value] of [
    ["clock", clock],
    ["generateRequestId", generateRequestId],
  ] as const) {
    if (typeof value !== "function") {
      throw invalidReasoningInput(`${field} must be a function`);
    }
  }
  if (!isNonNegativeInteger(cooldownMs)) {
    throw invalidReasoningInput("requestRateLimit.cooldownMs must be a non-negative integer");
  }
  if (
    (windowMs === undefined) !== (maxRequests === undefined) ||
    (windowMs !== undefined && !isPositiveInteger(windowMs)) ||
    (maxRequests !== undefined && !isPositiveInteger(maxRequests))
  ) {
    throw invalidReasoningInput(
      "requestRateLimit.windowMs and maxRequests must be positive integers provided together"
    );
  }

  const lastRequestAt = new Map<SessionId, number>();
  const requestTimes = new Map<SessionId, number[]>();
  const sessionLocks = new Map<string, Promise<void>>();
  const rateLimitEnabled =
    cooldownMs > 0 ||
    (windowMs !== undefined && maxRequests !== undefined);

  const recentRequests = (
    sessionId: SessionId,
    now: number,
    window: number
  ): number[] =>
    (requestTimes.get(sessionId) ?? []).filter(
      (time) => now - time < window
    );

  const checkRateLimit = (sessionId: SessionId, now: number): void => {
    if (!rateLimitEnabled) {
      return;
    }
    const last = lastRequestAt.get(sessionId);
    if (cooldownMs > 0 && last !== undefined && now - last < cooldownMs) {
      throw rateLimited(sessionId);
    }
    if (windowMs !== undefined && maxRequests !== undefined) {
      if (recentRequests(sessionId, now, windowMs).length >= maxRequests) {
        throw rateLimited(sessionId);
      }
    }
  };

  const recordAcceptedRequest = (
    sessionId: SessionId,
    now: number
  ): void => {
    if (!rateLimitEnabled) {
      return;
    }
    lastRequestAt.set(sessionId, now);
    if (windowMs !== undefined && maxRequests !== undefined) {
      const recent = recentRequests(sessionId, now, windowMs);
      recent.push(now);
      requestTimes.set(sessionId, recent);
    }
  };

  const requireSession = async (sessionId: SessionId) => {
    const session = await deps.sessions.get(sessionId);
    if (session === null) {
      throw new ReasoningError(
        "session_not_found",
        `session ${sessionId} does not exist`
      );
    }
    return session;
  };

  const emitAudit = (record: ModeChangeRecord): void => {
    if (deps.onModeChange === undefined) {
      return;
    }
    const reportFailure = (error: unknown): void => {
      if (deps.onModeChangeError === undefined) {
        return;
      }
      try {
        const monitoring = deps.onModeChangeError(error, record);
        if (monitoring !== undefined) {
          void Promise.resolve(monitoring).catch(() => undefined);
        }
      } catch {
        // A monitoring hook must not invert the committed switch either.
      }
    };
    try {
      const audit = deps.onModeChange(record);
      if (audit !== undefined) {
        void Promise.resolve(audit).catch(reportFailure);
      }
    } catch (error) {
      // The state transition is already committed. An observability sink must
      // not turn a successful switch into a reported failure.
      reportFailure(error);
    }
  };

  const clearRateLimitState = async (
    rawSessionId: SessionId
  ): Promise<void> => {
    const sessionId = validateSessionId(rawSessionId);
    await withLock(sessionLocks, sessionId, async () => {
      lastRequestAt.delete(sessionId);
      requestTimes.delete(sessionId);
    });
  };

  const getMode = async (sessionId: SessionId): Promise<ReasoningMode> => {
    const id = validateSessionId(sessionId);
    const session = await requireSession(id);
    return session.currentReasoningMode ?? DEFAULT_MODE;
  };

  const getProfileFor = (mode: ReasoningMode): ReasoningProfile => {
    if (!isReasoningMode(mode)) {
      throw invalidReasoningInput("mode must be fast or deliberate");
    }
    return profiles[mode];
  };

  const getProfile = async (
    sessionId: SessionId
  ): Promise<ReasoningProfile> => {
    const mode = await getMode(sessionId);
    return getProfileFor(mode);
  };

  const validateDecision = (
    decision: unknown,
    input: ModeEvaluationInput
  ): ModeDecision => {
    if (!isRecord(decision)) {
      throw invalidReasoningInput("mode policy returned an invalid decision");
    }
    if (!isReasoningMode(decision.mode)) {
      throw invalidReasoningInput("mode policy returned an invalid mode");
    }
    if (!isNonEmptyString(decision.reason)) {
      throw invalidReasoningInput("mode policy returned an empty reason");
    }
    if (!isModeDecisionSource(decision.source)) {
      throw invalidReasoningInput("mode policy returned an invalid source");
    }
    if (
      decision.confidence !== undefined &&
      (typeof decision.confidence !== "number" ||
        !Number.isFinite(decision.confidence) ||
        decision.confidence < 0 ||
        decision.confidence > 1)
    ) {
      throw invalidReasoningInput("mode policy returned an invalid confidence");
    }
    return {
      mode: decision.mode,
      previousMode: input.currentMode,
      changed: decision.mode !== input.currentMode,
      reason: decision.reason,
      source: decision.source,
      ...(decision.confidence === undefined
        ? {}
        : { confidence: decision.confidence }),
    };
  };

  const evaluate = async (
    rawInput: ModeEvaluationInput
  ): Promise<ModeDecision> => {
    const input = validateModeEvaluationInput(rawInput);
    return validateDecision(policy.evaluate(input), input);
  };

  const switchMode = async (
    rawSessionId: SessionId,
    mode: ReasoningMode,
    reason: string,
    options: ModeSwitchOptions = {}
  ): Promise<ModeSwitchResult> => {
    const sessionId = validateSessionId(rawSessionId);
    if (!isRecord(options)) {
      throw invalidReasoningInput("options must be an object");
    }
    if (!isReasoningMode(mode)) {
      throw invalidReasoningInput("mode must be fast or deliberate");
    }
    const validatedReason = validateReason(reason, "reason");
    const source = options.source ?? "manual";
    if (!isModeDecisionSource(source)) {
      throw invalidReasoningInput("options.source is invalid");
    }
    const requestId = options.requestId as string | undefined;
    if (requestId !== undefined && !isNonEmptyString(requestId)) {
      throw invalidReasoningInput("options.requestId must be a non-empty string");
    }
    if (
      options.clearPendingRequest !== undefined &&
      typeof options.clearPendingRequest !== "boolean"
    ) {
      throw invalidReasoningInput(
        "options.clearPendingRequest must be a boolean"
      );
    }
    const clearPendingRequest = options.clearPendingRequest === true;

    const outcome: {
      result: ModeSwitchResult;
      record?: ModeChangeRecord;
    } = await withLock(sessionLocks, sessionId, async () => {
      const session = await requireSession(sessionId);
      if (clearPendingRequest) {
        const pending = await pendingStore.peek(sessionId);
        if (pending !== null) {
          await pendingStore.acknowledge(sessionId, pending.id);
        }
      }
      const previousMode = session.currentReasoningMode ?? DEFAULT_MODE;
      if (previousMode === mode) {
        return {
          result: {
            sessionId,
            previousMode,
            mode,
            changed: false,
            reason: validatedReason,
            source,
            switchedAt: clock(),
            ...(requestId === undefined ? {} : { requestId }),
          },
        };
      }

      await deps.sessions.setReasoningMode(sessionId, mode);
      const switchedAt = clock();
      return {
        result: {
          sessionId,
          previousMode,
          mode,
          changed: true,
          reason: validatedReason,
          source,
          switchedAt,
          ...(requestId === undefined ? {} : { requestId }),
        },
        record: {
          sessionId,
          previousMode,
          nextMode: mode,
          source,
          reason: validatedReason,
          changedAt: switchedAt,
          ...(requestId === undefined ? {} : { requestId }),
        },
      };
    });

    if (outcome.record !== undefined) {
      emitAudit(outcome.record);
    }
    return outcome.result;
  };

  const requestMode = async (
    rawInput: ModeRequestInput
  ): Promise<ModeRequestResult> => {
    if (!isRecord(rawInput)) {
      throw invalidReasoningInput("mode request must be an object");
    }
    const sessionId = validateSessionId(rawInput.sessionId);
    if (!isReasoningMode(rawInput.mode)) {
      throw invalidReasoningInput("mode request.mode must be fast or deliberate");
    }
    const reason = validateReason(
      rawInput.reason,
      "mode request.reason",
      MAX_MODE_REQUEST_REASON_LENGTH
    );
    if (rawInput.source !== "agent" && rawInput.source !== "runtime") {
      throw invalidReasoningInput("mode request.source must be agent or runtime");
    }
    if (
      rawInput.turnId !== undefined &&
      !isNonEmptyString(rawInput.turnId)
    ) {
      throw invalidReasoningInput("mode request.turnId must be a non-empty string");
    }
    if (
      rawInput.runId !== undefined &&
      !isNonEmptyString(rawInput.runId)
    ) {
      throw invalidReasoningInput("mode request.runId must be a non-empty string");
    }
    if (
      rawInput.scope !== undefined &&
      rawInput.scope !== "turn" &&
      rawInput.scope !== "session"
    ) {
      throw invalidReasoningInput(
        "mode request.scope must be turn or session"
      );
    }

    await requireSession(sessionId);

    // Serializing per session keeps the rate check, newest-wins write, and
    // limit bookkeeping one unit, so interleaved calls cannot both pass.
    return withLock(sessionLocks, sessionId, async () => {
      const now = clock();
      checkRateLimit(sessionId, now);

      const requestId = generateRequestId();
      if (!isNonEmptyString(requestId)) {
        throw invalidReasoningInput("generateRequestId returned an invalid id");
      }

      const request: PendingModeRequest = {
        id: requestId,
        sessionId,
        mode: rawInput.mode,
        reason,
        source: rawInput.source,
        scope: rawInput.scope ?? "turn",
        ...(rawInput.turnId === undefined ? {} : { turnId: rawInput.turnId }),
        ...(rawInput.runId === undefined ? {} : { runId: rawInput.runId }),
        requestedAt: now,
      };
      await pendingStore.put(request);
      recordAcceptedRequest(sessionId, now);

      return {
        requestId,
        sessionId,
        mode: rawInput.mode,
        requestedAt: now,
      };
    });
  };

  const peekPendingRequest = async (
    sessionId: SessionId
  ): Promise<PendingModeRequest | null> => {
    return pendingStore.peek(validateSessionId(sessionId));
  };

  const acknowledgePendingRequest = async (
    sessionId: SessionId,
    requestId: string
  ): Promise<boolean> => {
    const id = validateSessionId(sessionId);
    if (!isNonEmptyString(requestId)) {
      throw invalidReasoningInput("requestId must be a non-empty string");
    }
    return pendingStore.acknowledge(id, requestId);
  };

  return {
    getMode,
    getProfile,
    getProfileFor,
    evaluate,
    switchMode,
    requestMode,
    clearRateLimitState,
    peekPendingRequest,
    acknowledgePendingRequest,
  };
}
