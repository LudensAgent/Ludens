/**
 * Session availability supervisor (health watchdog + guarded auto-reconnect/restart).
 *
 * Monitors live Sessions via `service.checkHealth()` and, when a Session opts in
 * via `spec.supervision.enabled === true`, recovers from adapter disconnects and
 * retryable runtime failures with exponential backoff:
 *   1. Stage 1: in-place `service.reconnect()` when the adapter host supports it.
 *   2. Stage 2: `service.restartFromError({ preserveCoreSession: true })` to
 *      rebuild the runtime while keeping the Agent's core Session and Workspace.
 *   3. Stage 3: `service.restartFromError({ preserveCoreSession: false })` cold
 *      restart when no core Session exists or the previous one cannot be restored.
 *
 * Hard boundaries:
 * - Never selects gameplay goals, executes Skills, or reacts to gameplay failures.
 * - Never overrides explicit operator `stop`, `pause`, or `delete` actions.
 * - Never retries permanent configuration/permission errors.
 */

import type { AdapterHealth } from "@ludensagent/composition/adapter-module";
import type { DriverStatus } from "@ludensagent/composition/driver";
import {
  DEFAULT_SUPERVISION_HEALTH_CHECK_INTERVAL_SECONDS,
  DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS,
  DEFAULT_SUPERVISION_MAX_ATTEMPTS,
  DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS,
  DEFAULT_SUPERVISION_STABLE_RESET_SECONDS,
  type PersistedSessionSpec,
  type SessionSupervisionConfig,
} from "@ludensagent/composition/profiles";
import type { SessionStateRecord } from "@ludensagent/composition/session-state";

export type SessionSupervisionState =
  | "idle"
  | "monitoring"
  | "backoff"
  | "recovering"
  | "exhausted";

export interface SessionSupervisionStatus {
  readonly enabled: boolean;
  readonly state: SessionSupervisionState;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: number | null;
  readonly lastFailure: string | null;
  readonly lastRecoveryAt: number | null;
  readonly totalRecoveries: number;
  readonly nonRetryable?: boolean;
}

export type SessionSupervisionEventKind =
  | "armed"
  | "disarmed"
  | "degraded"
  | "backoff_scheduled"
  | "recovering"
  | "reconnected"
  | "restarted"
  | "recovery_failed"
  | "stable_reset"
  | "exhausted"
  | "non_retryable";

export interface SessionSupervisionEvent {
  readonly sessionKey: string;
  readonly event: SessionSupervisionEventKind;
  readonly status: SessionSupervisionStatus;
  readonly detail?: string;
}

export interface SupervisorTimer {
  schedule(delayMs: number, callback: () => void): () => void;
}

export interface SupervisorServicePort {
  get(sessionKey: string): Promise<SessionStateRecord | null>;
  spec(sessionKey: string): Promise<PersistedSessionSpec | null>;
  checkHealth(sessionKey: string): Promise<SessionStateRecord>;
  adapterHealth(sessionKey: string): AdapterHealth | null;
  canReconnect(sessionKey: string): boolean;
  reconnect(sessionKey: string): Promise<SessionStateRecord>;
  restartFromError(
    sessionKey: string,
    options?: { readonly preserveCoreSession?: boolean }
  ): Promise<SessionStateRecord>;
}

export interface SupervisorDriverPort {
  start(
    sessionKey: string,
    options?: {
      readonly waitForFirstRun?: boolean;
      readonly triggerInitialRun?: boolean;
    }
  ): Promise<void>;
  stop(
    sessionKey: string,
    options?: { readonly timeoutMs?: number }
  ): Promise<void>;
  status(sessionKey: string): DriverStatus | null;
}

export interface SessionSupervisorOptions {
  readonly service: SupervisorServicePort;
  readonly driver: SupervisorDriverPort;
  /** Shared per-Session lifecycle lock so recovery cannot race with operator actions. */
  readonly serialize: <T>(
    sessionKey: string,
    action: () => Promise<T>
  ) => Promise<T>;
  readonly onSessionLive?: (sessionKey: string) => void | Promise<void>;
  readonly onSessionStopped?: (sessionKey: string) => void | Promise<void>;
  readonly onSessionState?: (
    state: SessionStateRecord,
    change: string
  ) => void | Promise<void>;
  readonly onEvent?: (event: SessionSupervisionEvent) => void;
  readonly clock?: () => number;
  readonly timer?: SupervisorTimer;
  /** Passive health check interval for non-auto-restart live Sessions. Defaults to 5s. */
  readonly passiveHealthIntervalSeconds?: number;
}

export interface SessionSupervisor {
  /** Arms health monitoring (and auto-recovery when `spec.supervision.enabled` is true). */
  arm(sessionKey: string): Promise<void>;
  /** Cancels all supervision timers for a Session (called on stop/pause/delete). */
  disarm(sessionKey: string): void;
  /** Reports a start/resume/restore failure so enabled Sessions enter backoff recovery. */
  notifyError(sessionKey: string, error: unknown): Promise<void>;
  /** Runs one deterministic health/supervision check for `sessionKey`. */
  checkNow(sessionKey: string): Promise<void>;
  /** Read-only supervision status snapshot for a Session. */
  status(sessionKey: string): SessionSupervisionStatus | null;
  /** Stops all timers and awaits any in-flight recovery step. */
  close(): Promise<void>;
}

const NON_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  "profile_not_found",
  "profile_revision_mismatch",
  "package_not_found",
  "package_not_enabled",
  "digest_mismatch",
  "allowlist_denied",
  "identity_mismatch",
  "integrity_mismatch",
  "connection_invalid",
  "invalid_configuration",
  "invalid_input",
  "not_found",
]);

const UNRECOVERABLE_CORE_SESSION_CODES: ReadonlySet<string> = new Set([
  "session_not_found",
  "session_closed",
  "corrupt",
]);

const defaultTimer: SupervisorTimer = {
  schedule(delayMs, callback) {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    handle.unref?.();
    return () => clearTimeout(handle);
  },
};

function errorCodeOf(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { readonly code?: unknown }).code === "string"
  ) {
    return (error as { readonly code: string }).code;
  }
  return undefined;
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isNonRetryableSupervisionError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    const code = errorCodeOf(current);
    if (code !== undefined && NON_RETRYABLE_ERROR_CODES.has(code)) {
      return true;
    }
    if (typeof current !== "object" || !("cause" in current)) {
      break;
    }
    const next = (current as { readonly cause?: unknown }).cause;
    if (next === current) {
      break;
    }
    current = next;
  }
  return false;
}

function isUnrecoverableCoreSessionError(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code !== undefined && UNRECOVERABLE_CORE_SESSION_CODES.has(code)) {
    return true;
  }
  return /(?:core )?session .* (?:not found|does not exist|closed|corrupt)/i.test(
    errorMessageOf(error)
  );
}

interface ResolvedConfig {
  readonly enabled: boolean;
  readonly healthCheckIntervalMs: number;
  readonly initialBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxAttempts: number;
  readonly stableResetMs: number;
  readonly restartOnDriverLimit: boolean;
}

function resolveConfig(
  raw: SessionSupervisionConfig | undefined,
  passiveHealthSeconds: number
): ResolvedConfig {
  const enabled = raw?.enabled === true;
  const healthSeconds =
    raw?.healthCheckIntervalSeconds ??
    (enabled
      ? DEFAULT_SUPERVISION_HEALTH_CHECK_INTERVAL_SECONDS
      : passiveHealthSeconds);
  const initialSeconds =
    raw?.initialBackoffSeconds ?? DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS;
  const maxSeconds = Math.max(
    initialSeconds,
    raw?.maxBackoffSeconds ?? DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS
  );
  return {
    enabled,
    healthCheckIntervalMs: healthSeconds * 1_000,
    initialBackoffMs: initialSeconds * 1_000,
    maxBackoffMs: maxSeconds * 1_000,
    maxAttempts: raw?.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS,
    stableResetMs:
      (raw?.stableResetSeconds ?? DEFAULT_SUPERVISION_STABLE_RESET_SECONDS) *
      1_000,
    restartOnDriverLimit: raw?.restartOnDriverLimit === true,
  };
}

interface Entry {
  armed: boolean;
  generation: number;
  config: ResolvedConfig;
  state: SessionSupervisionState;
  attempt: number;
  nextRetryAt: number | null;
  lastFailure: string | null;
  lastRecoveryAt: number | null;
  totalRecoveries: number;
  nonRetryable: boolean;
  cancelHealth?: () => void;
  cancelRetry?: () => void;
  cancelStable?: () => void;
  inFlight?: Promise<void>;
}

export function createSessionSupervisor(
  options: SessionSupervisorOptions
): SessionSupervisor {
  const clock = options.clock ?? Date.now;
  const timer = options.timer ?? defaultTimer;
  const passiveHealthSeconds =
    options.passiveHealthIntervalSeconds ??
    DEFAULT_SUPERVISION_HEALTH_CHECK_INTERVAL_SECONDS;
  const entries = new Map<string, Entry>();
  let closed = false;

  const entryFor = (sessionKey: string, config?: ResolvedConfig): Entry => {
    let entry = entries.get(sessionKey);
    if (entry === undefined) {
      entry = {
        armed: false,
        generation: 0,
        config: config ?? resolveConfig(undefined, passiveHealthSeconds),
        state: "idle",
        attempt: 0,
        nextRetryAt: null,
        lastFailure: null,
        lastRecoveryAt: null,
        totalRecoveries: 0,
        nonRetryable: false,
      };
      entries.set(sessionKey, entry);
    } else if (config !== undefined) {
      entry.config = config;
    }
    return entry;
  };

  const clearTimers = (entry: Entry): void => {
    entry.cancelHealth?.();
    entry.cancelHealth = undefined;
    entry.cancelRetry?.();
    entry.cancelRetry = undefined;
    entry.cancelStable?.();
    entry.cancelStable = undefined;
  };

  const snapshotOf = (entry: Entry): SessionSupervisionStatus => ({
    enabled: entry.config.enabled,
    state: entry.state,
    attempt: entry.attempt,
    maxAttempts: entry.config.enabled ? entry.config.maxAttempts : 0,
    nextRetryAt: entry.nextRetryAt,
    lastFailure: entry.lastFailure,
    lastRecoveryAt: entry.lastRecoveryAt,
    totalRecoveries: entry.totalRecoveries,
    ...(entry.nonRetryable ? { nonRetryable: true } : {}),
  });

  const emit = (
    sessionKey: string,
    event: SessionSupervisionEventKind,
    entry: Entry,
    detail?: string
  ): void => {
    options.onEvent?.({
      sessionKey,
      event,
      status: snapshotOf(entry),
      ...(detail === undefined ? {} : { detail }),
    });
  };

  const isStale = (entry: Entry, generation: number): boolean =>
    closed || !entry.armed || entry.generation !== generation;

  const scheduleHealth = (
    sessionKey: string,
    entry: Entry,
    generation: number
  ): void => {
    entry.cancelHealth?.();
    entry.cancelHealth = undefined;
    if (isStale(entry, generation)) {
      return;
    }
    entry.cancelHealth = timer.schedule(entry.config.healthCheckIntervalMs, () => {
      entry.cancelHealth = undefined;
      if (isStale(entry, generation)) {
        return;
      }
      void runCheck(sessionKey, generation);
    });
  };

  const scheduleStableReset = (
    sessionKey: string,
    entry: Entry,
    generation: number
  ): void => {
    entry.cancelStable?.();
    entry.cancelStable = undefined;
    if (isStale(entry, generation) || !entry.config.enabled || entry.attempt === 0) {
      return;
    }
    entry.cancelStable = timer.schedule(entry.config.stableResetMs, () => {
      entry.cancelStable = undefined;
      if (isStale(entry, generation) || entry.state !== "monitoring") {
        return;
      }
      entry.attempt = 0;
      entry.lastFailure = null;
      emit(sessionKey, "stable_reset", entry);
    });
  };

  const scheduleBackoff = (
    sessionKey: string,
    entry: Entry,
    generation: number,
    reason: string,
    error?: unknown
  ): void => {
    if (isStale(entry, generation) || !entry.config.enabled) {
      return;
    }
    entry.cancelHealth?.();
    entry.cancelHealth = undefined;
    entry.cancelStable?.();
    entry.cancelStable = undefined;
    entry.lastFailure = reason;

    if (error !== undefined && isNonRetryableSupervisionError(error)) {
      entry.state = "exhausted";
      entry.nextRetryAt = null;
      entry.nonRetryable = true;
      emit(sessionKey, "non_retryable", entry, reason);
      return;
    }

    const nextAttempt = entry.attempt + 1;
    if (entry.config.maxAttempts > 0 && nextAttempt > entry.config.maxAttempts) {
      entry.state = "exhausted";
      entry.nextRetryAt = null;
      emit(sessionKey, "exhausted", entry, reason);
      return;
    }

    const delayMs = Math.min(
      entry.config.initialBackoffMs * 2 ** entry.attempt,
      entry.config.maxBackoffMs
    );
    entry.attempt = nextAttempt;
    entry.state = "backoff";
    entry.nextRetryAt = clock() + delayMs;
    entry.nonRetryable = false;
    emit(sessionKey, "backoff_scheduled", entry, reason);

    entry.cancelRetry?.();
    entry.cancelRetry = timer.schedule(delayMs, () => {
      entry.cancelRetry = undefined;
      if (isStale(entry, generation)) {
        return;
      }
      void runRecovery(sessionKey, generation);
    });
  };

  const runRecovery = async (
    sessionKey: string,
    generation: number
  ): Promise<void> => {
    const entry = entries.get(sessionKey);
    if (entry === undefined || isStale(entry, generation)) {
      return;
    }
    const task = options
      .serialize(sessionKey, async () => {
        if (isStale(entry, generation)) {
          return;
        }
        const spec = await options.service.spec(sessionKey);
        const config = resolveConfig(spec?.supervision, passiveHealthSeconds);
        entry.config = config;
        if (!config.enabled) {
          entry.state = "idle";
          entry.nextRetryAt = null;
          return;
        }
        const record = await options.service.get(sessionKey);
        if (
          record === null ||
          record.phase === "stopped" ||
          record.phase === "paused" ||
          record.phase === "created" ||
          record.phase === "stopping"
        ) {
          entry.armed = false;
          entry.state = "idle";
          entry.nextRetryAt = null;
          clearTimers(entry);
          return;
        }
        entry.state = "recovering";
        entry.nextRetryAt = null;
        emit(sessionKey, "recovering", entry);

        // If the adapter self-healed to ready while waiting in backoff, resume
        // monitoring without tearing down a healthy runtime.
        if (record.phase === "degraded") {
          const checked = await options.service.checkHealth(sessionKey);
          if (isStale(entry, generation)) {
            return;
          }
          if (checked.phase === "running") {
            await options.onSessionState?.(checked, "auto_reconnect");
            entry.state = "monitoring";
            entry.lastRecoveryAt = clock();
            entry.totalRecoveries += 1;
            entry.lastFailure = null;
            emit(sessionKey, "reconnected", entry);
            scheduleHealth(sessionKey, entry, generation);
            scheduleStableReset(sessionKey, entry, generation);
            return;
          }
        }

        const health = options.service.adapterHealth(sessionKey);
        const canInPlaceReconnect =
          record.phase === "degraded" &&
          health?.state === "disconnected" &&
          options.service.canReconnect(sessionKey);

        if (canInPlaceReconnect) {
          try {
            await options.driver
              .stop(sessionKey, { timeoutMs: 2_000 })
              .catch(() => undefined);
            if (isStale(entry, generation)) {
              return;
            }
            const reconnected = await options.service.reconnect(sessionKey);
            await options.onSessionState?.(reconnected, "auto_reconnect");
            await options.driver.start(sessionKey, {
              waitForFirstRun: false,
              triggerInitialRun: true,
            });
            if (isStale(entry, generation)) {
              return;
            }
            entry.state = "monitoring";
            entry.lastRecoveryAt = clock();
            entry.totalRecoveries += 1;
            entry.lastFailure = null;
            emit(sessionKey, "reconnected", entry);
            scheduleHealth(sessionKey, entry, generation);
            scheduleStableReset(sessionKey, entry, generation);
            return;
          } catch (reconnectError) {
            if (isNonRetryableSupervisionError(reconnectError)) {
              scheduleBackoff(
                sessionKey,
                entry,
                generation,
                errorMessageOf(reconnectError),
                reconnectError
              );
              return;
            }
            // Fall through to Stage 2 runtime rebuild.
          }
        }

        if (isStale(entry, generation)) {
          return;
        }

        await options.driver
          .stop(sessionKey, { timeoutMs: 2_000 })
          .catch(() => undefined);
        await Promise.resolve(
          options.onSessionStopped?.(sessionKey)
        ).catch(() => undefined);

        if (isStale(entry, generation)) {
          return;
        }

        let restarted: SessionStateRecord | undefined;
        let lastError: unknown;
        const hadCoreSession = record.coreSessionId !== undefined;
        if (hadCoreSession) {
          try {
            restarted = await options.service.restartFromError(sessionKey, {
              preserveCoreSession: true,
            });
          } catch (stage2Error) {
            lastError = stage2Error;
            if (
              !isNonRetryableSupervisionError(stage2Error) &&
              isUnrecoverableCoreSessionError(stage2Error)
            ) {
              // Stage 3 fallback: core Session cannot be restored; start fresh.
              try {
                restarted = await options.service.restartFromError(sessionKey, {
                  preserveCoreSession: false,
                });
                lastError = undefined;
              } catch (stage3Error) {
                lastError = stage3Error;
              }
            }
          }
        } else {
          try {
            restarted = await options.service.restartFromError(sessionKey, {
              preserveCoreSession: false,
            });
          } catch (stage3Error) {
            lastError = stage3Error;
          }
        }

        if (restarted === undefined) {
          const reason = errorMessageOf(lastError ?? "restart failed");
          emit(sessionKey, "recovery_failed", entry, reason);
          scheduleBackoff(sessionKey, entry, generation, reason, lastError);
          return;
        }

        if (isStale(entry, generation)) {
          return;
        }

        try {
          await options.onSessionLive?.(sessionKey);
          await options.onSessionState?.(restarted, "auto_restart");
          await options.driver.start(sessionKey, {
            waitForFirstRun: false,
            triggerInitialRun: true,
          });
        } catch (wireError) {
          const reason = errorMessageOf(wireError);
          emit(sessionKey, "recovery_failed", entry, reason);
          scheduleBackoff(sessionKey, entry, generation, reason, wireError);
          return;
        }

        if (isStale(entry, generation)) {
          return;
        }
        entry.state = "monitoring";
        entry.lastRecoveryAt = clock();
        entry.totalRecoveries += 1;
        entry.lastFailure = null;
        emit(sessionKey, "restarted", entry);
        scheduleHealth(sessionKey, entry, generation);
        scheduleStableReset(sessionKey, entry, generation);
      })
      .catch((error: unknown) => {
        if (!isStale(entry, generation)) {
          const reason = errorMessageOf(error);
          emit(sessionKey, "recovery_failed", entry, reason);
          scheduleBackoff(sessionKey, entry, generation, reason, error);
        }
      });
    entry.inFlight = task;
    try {
      await task;
    } finally {
      if (entry.inFlight === task) {
        entry.inFlight = undefined;
      }
    }
  };

  const runCheck = async (
    sessionKey: string,
    generation: number
  ): Promise<void> => {
    const entry = entries.get(sessionKey);
    if (entry === undefined || isStale(entry, generation)) {
      return;
    }
    if (entry.state === "backoff" || entry.state === "recovering") {
      return;
    }
    const task = options
      .serialize(sessionKey, async () => {
        if (isStale(entry, generation)) {
          return;
        }
        const before = await options.service.get(sessionKey);
        if (isStale(entry, generation)) {
          return;
        }
        if (
          before === null ||
          before.phase === "stopped" ||
          before.phase === "paused" ||
          before.phase === "created" ||
          before.phase === "stopping"
        ) {
          entry.armed = false;
          entry.state = "idle";
          clearTimers(entry);
          return;
        }
        if (before.phase === "failed") {
          if (entry.config.enabled) {
            scheduleBackoff(
              sessionKey,
              entry,
              generation,
              before.lastError ?? "session entered failed phase"
            );
          }
          return;
        }
        if (before.phase === "running" || before.phase === "degraded") {
          const after = await options.service.checkHealth(sessionKey);
          if (isStale(entry, generation)) {
            return;
          }
          if (after.phase !== before.phase) {
            await options.onSessionState?.(after, "health");
          }
          if (after.phase === "degraded") {
            const health = options.service.adapterHealth(sessionKey);
            const detail =
              health?.detail ??
              `adapter health is ${health?.state ?? "disconnected"}`;
            if (before.phase !== "degraded") {
              emit(sessionKey, "degraded", entry, detail);
            }
            if (entry.config.enabled) {
              scheduleBackoff(sessionKey, entry, generation, detail);
              return;
            }
          } else if (
            after.phase === "running" &&
            entry.config.enabled &&
            entry.config.restartOnDriverLimit
          ) {
            const driverStatus = options.driver.status(sessionKey);
            if (driverStatus?.failureLimited === true) {
              scheduleBackoff(
                sessionKey,
                entry,
                generation,
                driverStatus.lastError ??
                  "driver consecutive failure limit reached"
              );
              return;
            }
          }
        }
        scheduleHealth(sessionKey, entry, generation);
      })
      .catch(() => {
        if (!isStale(entry, generation)) {
          scheduleHealth(sessionKey, entry, generation);
        }
      });
    entry.inFlight = task;
    try {
      await task;
    } finally {
      if (entry.inFlight === task) {
        entry.inFlight = undefined;
      }
    }
  };

  return {
    async arm(sessionKey) {
      if (closed) {
        return;
      }
      const spec = await options.service.spec(sessionKey);
      const config = resolveConfig(spec?.supervision, passiveHealthSeconds);
      const entry = entryFor(sessionKey, config);
      clearTimers(entry);
      entry.generation += 1;
      entry.armed = true;
      entry.attempt = 0;
      entry.nextRetryAt = null;
      entry.nonRetryable = false;
      entry.state = config.enabled ? "monitoring" : "idle";
      if (config.enabled) {
        emit(sessionKey, "armed", entry);
      }
      scheduleHealth(sessionKey, entry, entry.generation);
    },

    disarm(sessionKey) {
      const entry = entries.get(sessionKey);
      if (entry === undefined) {
        return;
      }
      const wasActive =
        entry.armed ||
        entry.state === "backoff" ||
        entry.state === "monitoring" ||
        entry.state === "recovering";
      entry.generation += 1;
      entry.armed = false;
      clearTimers(entry);
      entry.nextRetryAt = null;
      entry.attempt = 0;
      entry.nonRetryable = false;
      entry.state = "idle";
      if (wasActive && entry.config.enabled) {
        emit(sessionKey, "disarmed", entry);
      }
    },

    async notifyError(sessionKey, error) {
      if (closed) {
        return;
      }
      const spec = await options.service.spec(sessionKey);
      const config = resolveConfig(spec?.supervision, passiveHealthSeconds);
      if (!config.enabled) {
        return;
      }
      const record = await options.service.get(sessionKey);
      if (
        record === null ||
        record.phase === "stopped" ||
        record.phase === "paused" ||
        record.phase === "stopping"
      ) {
        return;
      }
      const entry = entryFor(sessionKey, config);
      if (entry.state === "backoff" || entry.state === "recovering") {
        return;
      }
      clearTimers(entry);
      entry.generation += 1;
      entry.armed = true;
      entry.attempt = 0;
      entry.nonRetryable = false;
      scheduleBackoff(
        sessionKey,
        entry,
        entry.generation,
        errorMessageOf(error),
        error
      );
    },

    async checkNow(sessionKey) {
      const entry = entries.get(sessionKey);
      if (entry === undefined || !entry.armed || closed) {
        return;
      }
      await runCheck(sessionKey, entry.generation);
    },

    status(sessionKey) {
      const entry = entries.get(sessionKey);
      if (entry === undefined) {
        return null;
      }
      return snapshotOf(entry);
    },

    async close() {
      if (closed) {
        return;
      }
      closed = true;
      const pending: Promise<void>[] = [];
      for (const entry of entries.values()) {
        entry.generation += 1;
        entry.armed = false;
        clearTimers(entry);
        entry.nextRetryAt = null;
        if (entry.inFlight !== undefined) {
          pending.push(entry.inFlight.catch(() => undefined));
        }
      }
      await Promise.all(pending);
      entries.clear();
    },
  };
}
