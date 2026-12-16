import { createHash, randomUUID } from "node:crypto";

import {
  ExecutionError,
  invalidExecutionInput,
  isExecutionError,
} from "@ludensagent/core/execution/errors.ts";
import {
  computeRequestFingerprint,
  deriveIdempotencyKey,
  type ExecutionJournal,
} from "@ludensagent/core/execution/journal.ts";
import { normalizeProgressGaps } from "@ludensagent/core/execution/progress-gaps.ts";
import {
  createProgressIngress,
  type ExecutionProgressIngressMetrics,
  type ExecutionProgressIngressOutcome,
  type ExecutionProgressIngressShutdownResult,
} from "@ludensagent/core/execution/progress-ingress.ts";
import type { ExecutionRegistry } from "@ludensagent/core/execution/registry.ts";
import type {
  ExecutionAccessContext,
  ExecutionBinding,
  ExecutionCancelResult,
  ExecutionControlRecord,
  ExecutionNotice,
  ExecutionOrigin,
  ExecutionProgress,
  ExecutionProgressHistory,
  ExecutionProgressOperationWatermark,
  ExecutionProgressPage,
  ExecutionProgressReplay,
  ExecutionProgressReplayRequest,
  ExecutionProgressRecord,
  ExecutionProgressSequenceGap,
  ExecutionRecoveryReport,
  ExecutionRuntime,
  ExecutionSnapshot,
  ExecutionStartRequest,
  ExecutionStartResult,
  ExecutionStatus,
  ExecutionVersionGuard,
  ExecutionVersionCheck,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
  ExecutionOriginValidator,
  ExecutionPort,
} from "@ludensagent/core/execution/types.ts";
import {
  isExecutionClosed,
  isExecutionSnapshotSettled,
  isExecutionTerminalStatus,
  isSettledUnknownSnapshot,
  type ExecutionTerminalStatus,
  type NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import {
  EXECUTION_LIMITS,
  validateExecutionAccessContext,
  validateExecutionBinding,
  validateExecutionCancelRequest,
  validateExecutionOrigin,
  validateExecutionStartRequest,
  validateExternalCancelReply,
  validateExternalExecutionEvent,
  validateExternalStartReply,
  validateExecutionProgressReplay,
  validateExternalStatusReply,
} from "@ludensagent/core/execution/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";

export interface ExecutionRuntimeOptions {
  port: ExecutionPort;
  journal: ExecutionJournal;

  /** Read-only origin validation owned by the composition layer. */
  originValidator: ExecutionOriginValidator;

  sessions: Pick<SessionManager, "recordExecutionRef"> &
    Partial<Pick<SessionManager, "listOpenExecutionRefs">>;

  registry?: ExecutionRegistry;
  versionGuard?: ExecutionVersionGuard;

  generateExecutionId?: () => string;
  clock?: () => number;
  onEventError?: (error: unknown, event: ExternalExecutionEvent) => void;

  /**
   * Notification-only hook invoked after a notice is persisted. It must not
   * throw or change execution state; the composition uses it to trigger a
   * delivery check.
   */
  onNotice?: (executionId: string) => void;

  /**
   * Observability hook for the bounded ingress. It reports pending counts,
   * bytes, high-water marks and coalesced/dropped/write counters; it never
   * changes event handling.
   */
  onProgressIngress?: (metrics: ExecutionProgressIngressMetrics) => void;

  /** Bound on shutdown draining; undrained events become explicit drops. */
  progressIngressShutdownTimeoutMs?: number;

  /**
   * Observability hook for the bounded shutdown outcome. `incomplete` means
   * an in-flight writer may still settle after shutdown returns; its
   * `whenSettled` promise is the explicit completion point.
   */
  onProgressIngressShutdown?: (
    result: ExecutionProgressIngressShutdownResult
  ) => void;
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function phaseStatus(
  record: ExecutionControlRecord
): ExecutionStatus {
  switch (record.phase) {
    case "prepared":
    case "dispatching":
      return "queued";
    case "accepted":
      return record.lastKnown?.status ?? "running";
    case "uncertain":
      return "unknown";
    case "rejected":
      return "failed";
  }
}

type KnownSnapshot = ExecutionSnapshot & {
  status: Exclude<ExecutionStatus, "unknown">;
};

type ProjectableSnapshot =
  | KnownSnapshot
  | (ExecutionSnapshot & { status: "unknown"; settled: true });

function isKnownSnapshot(
  snapshot: ExecutionSnapshot
): snapshot is KnownSnapshot {
  return snapshot.status !== "unknown";
}

function isProjectableSnapshot(
  snapshot: ExecutionSnapshot
): snapshot is ProjectableSnapshot {
  return isKnownSnapshot(snapshot) || isSettledUnknownSnapshot(snapshot);
}

/** Latest durable progress derived from the bounded one-owner history. */
function latestProgressOf(
  record: ExecutionControlRecord
): ExecutionProgress | undefined {
  const items = record.progressHistory?.items;
  if (items === undefined || items.length === 0) return undefined;
  const item = items[items.length - 1]!;
  return {
    ...(item.stage === undefined ? {} : { stage: item.stage }),
    ...(item.fraction === undefined ? {} : { fraction: item.fraction }),
    summary: item.summary,
  };
}

/** A status snapshot never erases the latest durable ordinary progress. */
function withLatestProgress(
  record: ExecutionControlRecord,
  snapshot: ExecutionSnapshot
): ExecutionSnapshot {
  if (snapshot.progress !== undefined) return snapshot;
  const progress = latestProgressOf(record);
  return progress === undefined ? snapshot : { ...snapshot, progress };
}

function unknownIssueMessage(snapshot: ExecutionSnapshot): string {
  const detail =
    snapshot.error?.message.trim() || snapshot.summary.trim();
  return detail.length > 0 ? detail : "execution status is unknown";
}

function synthesizeSnapshot(
  record: ExecutionControlRecord
): ExecutionSnapshot {
  // An unconfirmed execution must surface as unknown; a previous running
  // snapshot is not evidence that the current state is still running.
  const status =
    record.knowledge === "unknown" &&
    (record.phase === "accepted" || record.phase === "dispatching")
      ? "unknown"
      : phaseStatus(record);
  const progress = latestProgressOf(record);
  const issueDetail =
    status === "unknown" &&
    record.lastIssue?.code === "unknown_status" &&
    record.lastIssue.message.length > 0 &&
    record.lastIssue.message !== "execution status is unknown"
      ? ` ${record.lastIssue.message}`
      : "";
  return {
    executionId: record.executionId,
    status,
    ...(record.lastKnown?.revision === undefined
      ? {}
      : { revision: record.lastKnown.revision }),
    observedAt: record.updatedAt,
    summary:
      status === "unknown"
        ? `Execution ${record.executionId} is unknown; the last confirmed state was ${record.lastKnown?.status ?? "unavailable"}.${issueDetail}`
        : (record.lastKnown?.summary ??
          `Execution ${record.executionId} is ${status}.`),
    ...(progress === undefined ? {} : { progress }),
  };
}

function encodeProgressCursor(
  executionId: string,
  latestRevision: number,
  afterRevision: number
): string {
  return `${latestRevision}:${afterRevision}:${encodeURIComponent(executionId)}`;
}

function decodeProgressCursor(cursor: string): {
  executionId: string;
  latestRevision: number;
  afterRevision: number;
} {
  const parts = cursor.split(":");
  if (parts.length !== 3) {
    throw invalidExecutionInput("progress cursor is invalid");
  }
  const [latestRaw, afterRaw, encoded] = parts as [string, string, string];
  if (!/^\d+$/.test(latestRaw) || !/^\d+$/.test(afterRaw)) {
    throw invalidExecutionInput("progress cursor is invalid");
  }
  let executionId: string;
  try {
    executionId = decodeURIComponent(encoded);
  } catch {
    throw invalidExecutionInput("progress cursor is invalid");
  }
  if (executionId.length === 0) {
    throw invalidExecutionInput("progress cursor is invalid");
  }
  return {
    executionId,
    latestRevision: Number(latestRaw),
    afterRevision: Number(afterRaw),
  };
}

function acceptedFromRecord(
  record: ExecutionControlRecord,
  deduplicated: boolean
): ExecutionStartResult {
  return {
    kind: "accepted",
    executionId: record.executionId,
    snapshot: record.lastKnown ?? synthesizeSnapshot(record),
    deduplicated,
    refSync: record.refSync === "synced" ? "synced" : "pending",
  };
}

function existingResult(
  record: ExecutionControlRecord,
  deduplicated: boolean
): ExecutionStartResult {
  if (record.phase === "rejected") {
    // A cancelled pre-dispatch snapshot is internal evidence; Port rejection
    // codes are adapter-controlled and must not be used as this discriminator.
    if (record.lastKnown?.status === "cancelled") {
      throw new ExecutionError(
        "cancelled",
        record.lastIssue?.message ??
          "execution was cancelled before dispatch",
        { details: { executionId: record.executionId } }
      );
    }
    throw new ExecutionError(
      "port_rejected",
      record.lastIssue?.message ?? "execution was rejected",
      { details: { executionId: record.executionId } }
    );
  }
  if (
    record.phase === "prepared" ||
    record.phase === "dispatching" ||
    record.phase === "uncertain"
  ) {
    return {
      kind: "uncertain",
      executionId: record.executionId,
      reason:
        record.lastIssue?.message ??
        "execution start is unconfirmed",
    };
  }
  return acceptedFromRecord(record, deduplicated);
}

function noticeId(executionId: string, key: string): string {
  const digest = createHash("sha256")
    .update(`${executionId}:${key}`)
    .digest("hex")
    .slice(0, 32);
  return `execnotice_${digest}`;
}

function buildTerminalNotice(
  record: ExecutionControlRecord,
  snapshot: ExecutionSnapshot,
  status: ExecutionTerminalStatus
): ExecutionNotice {
  return {
    id: noticeId(
      record.executionId,
      snapshot.revision === undefined
        ? `terminal:${status}`
        : `${snapshot.revision}:${status}`
    ),
    executionId: record.executionId,
    origin: record.origin,
    ...(snapshot.revision === undefined
      ? {}
      : { revision: snapshot.revision }),
    type: status,
    occurredAt: snapshot.observedAt,
    summary: snapshot.summary,
    resultRefs: snapshot.resultRefs ?? [],
  };
}

function buildSettledUnknownNotice(
  record: ExecutionControlRecord,
  snapshot: ExecutionSnapshot
): ExecutionNotice {
  return {
    id: noticeId(record.executionId, "settled:unknown"),
    executionId: record.executionId,
    origin: record.origin,
    ...(snapshot.revision === undefined
      ? {}
      : { revision: snapshot.revision }),
    type: "important_event",
    occurredAt: snapshot.observedAt,
    summary: snapshot.summary,
    resultRefs: snapshot.resultRefs ?? [],
  };
}

function pendingNotice(notice: ExecutionNotice): NoticeDeliveryRecord {
  return { notice, stage: "pending_observation", attempts: 0 };
}

export function createExecutionRuntime(
  options: ExecutionRuntimeOptions
): ExecutionRuntime {
  if (!isRecord(options)) {
    throw invalidExecutionInput(
      "execution runtime options must be an object"
    );
  }
  if (
    !isRecord(options.port) ||
    typeof options.port.start !== "function" ||
    typeof options.port.getStatus !== "function" ||
    typeof options.port.cancel !== "function" ||
    typeof options.port.subscribe !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime port must provide start, getStatus, cancel, and subscribe"
    );
  }
  if (
    !isRecord(options.journal) ||
    typeof options.journal.reserve !== "function" ||
    typeof options.journal.get !== "function" ||
    typeof options.journal.findByKey !== "function" ||
    typeof options.journal.compareAndSet !== "function" ||
    typeof options.journal.listPending !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime journal is invalid"
    );
  }
  if (
    !isRecord(options.originValidator) ||
    typeof options.originValidator.validate !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime originValidator is invalid"
    );
  }
  if (
    !isRecord(options.sessions) ||
    typeof options.sessions.recordExecutionRef !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime sessions must provide recordExecutionRef"
    );
  }
  if (
    options.sessions.listOpenExecutionRefs !== undefined &&
    typeof options.sessions.listOpenExecutionRefs !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime listOpenExecutionRefs must be a function"
    );
  }
  if (
    options.registry !== undefined &&
    (typeof options.registry !== "object" ||
      options.registry === null ||
      typeof options.registry.remember !== "function")
  ) {
    throw invalidExecutionInput(
      "execution runtime registry must provide remember"
    );
  }
  if (
    options.versionGuard !== undefined &&
    (typeof options.versionGuard !== "object" ||
      options.versionGuard === null ||
      typeof options.versionGuard.validate !== "function")
  ) {
    throw invalidExecutionInput(
      "execution runtime versionGuard is invalid"
    );
  }
  if (
    options.clock !== undefined &&
    typeof options.clock !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime clock must be a function"
    );
  }
  if (
    options.generateExecutionId !== undefined &&
    typeof options.generateExecutionId !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime generateExecutionId must be a function"
    );
  }
  if (
    options.onEventError !== undefined &&
    typeof options.onEventError !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime onEventError must be a function"
    );
  }
  if (
    options.onNotice !== undefined &&
    typeof options.onNotice !== "function"
  ) {
    throw invalidExecutionInput(
      "execution runtime onNotice must be a function"
    );
  }

  const port = options.port;
  const journal = options.journal;
  const originValidator = options.originValidator;
  const sessions = options.sessions;
  const registry = options.registry;
  const versionGuard = options.versionGuard;
  const clock = options.clock ?? Date.now;
  const generateExecutionId =
    options.generateExecutionId ?? (() => `exec_${randomUUID()}`);
  const onEventError = options.onEventError;
  const onNotice = options.onNotice;
  const notifyNotice = (executionId: string): void => {
    try {
      onNotice?.(executionId);
    } catch {
      // A notification callback never changes execution state.
    }
  };
  const binding = validateExecutionBinding(port.binding);
  const locks = new Map<string, Promise<unknown>>();
  let shutDown = false;
  let lastIngressShutdown: ExecutionProgressIngressShutdownResult | null = null;
  let admissionPaused = false;

  const remember = async (
    record: ExecutionControlRecord
  ): Promise<void> => {
    if (registry !== undefined) {
      await registry.remember(record);
    }
  };

  const report = (
    error: unknown,
    event: ExternalExecutionEvent
  ): void => {
    if (onEventError === undefined) {
      return;
    }
    try {
      onEventError(error, event);
    } catch {
      // An observer must not break execution event handling.
    }
  };

  /**
   * Serializes control-plane mutations for one execution (cancel admission,
   * terminal/status projection, notice repair). Ordinary progress persistence
   * deliberately does not take this lock: it is a CAS writer that re-reads the
   * record and re-applies the terminal fence on every attempt. Cancellation,
   * recovery, and control-plane admission therefore never wait for a slow
   * progress write; the ingress still services that execution's own terminal
   * after its in-flight progress write (ordering within one execution).
   */
  const withControlLock = <T>(
    executionId: string,
    task: () => Promise<T>
  ): Promise<T> => {
    const previous = locks.get(executionId) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined
    );
    locks.set(executionId, tail);
    void tail.finally(() => {
      if (locks.get(executionId) === tail) {
        locks.delete(executionId);
      }
    });
    return run;
  };

  const projectRef = async (
    record: ExecutionControlRecord,
    snapshot: ProjectableSnapshot
  ): Promise<{
    record: ExecutionControlRecord;
    refSync: "synced" | "pending";
  }> => {
    const status =
      snapshot.status === "queued" ||
      snapshot.status === "running"
        ? "running"
        : snapshot.status;
    const needsProjection =
      record.refSync !== "synced" ||
      isExecutionSnapshotSettled(snapshot);
    if (!needsProjection) {
      return { record, refSync: "synced" };
    }

    try {
      await sessions.recordExecutionRef({
        externalExecutionId: record.executionId,
        sessionId: record.origin.sessionId,
        turnId: record.origin.turnId,
        runId: record.origin.runId,
        toolCallId: record.origin.toolCallId,
        capability: record.capability,
        status,
        startedAt: record.createdAt,
        updatedAt: clock(),
      });
      if (record.refSync !== "synced") {
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: clock(),
          refSync: "synced",
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return { record: next, refSync: "synced" };
      }
      return { record, refSync: "synced" };
    } catch (error) {
      const next: ExecutionControlRecord = {
        ...record,
        version: record.version + 1,
        updatedAt: clock(),
        refSync: "pending",
        lastIssue: {
          code: "execution_ref_sync_pending",
          message: errorMessage(error),
        },
      };
      await journal.compareAndSet(next, record.version);
      await remember(next);
      return { record: next, refSync: "pending" };
    }
  };

  const applySnapshot = async (
    executionId: string,
    snapshot: ExecutionSnapshot
  ): Promise<{
    snapshot: ExecutionSnapshot;
    refSync: "synced" | "pending";
  }> => {
    return withControlLock(executionId, async () => {
      const record = await journal.get(executionId);
      if (record === null) {
        throw new ExecutionError(
          "execution_not_found",
          `execution ${executionId} does not exist`
        );
      }
      if (
        record.binding.portId !== binding.portId ||
        record.binding.scopeId !== binding.scopeId
      ) {
        throw new ExecutionError(
          "binding_mismatch",
          `execution ${executionId} belongs to another binding`
        );
      }
      const now = clock();
      if (record.phase === "rejected") {
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: now,
          lastIssue: {
            code: "rejected_after_start",
            message: "event arrived after an explicit rejection",
          },
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return {
          snapshot: next.lastKnown ?? synthesizeSnapshot(next),
          refSync: next.refSync === "synced" ? "synced" : "pending",
        };
      }
      const existing = record.lastKnown;

      if (
        existing !== undefined &&
        isExecutionTerminalStatus(existing.status)
      ) {
        if (
          isExecutionTerminalStatus(snapshot.status) &&
          snapshot.status !== existing.status
        ) {
          const next: ExecutionControlRecord = {
            ...record,
            version: record.version + 1,
            updatedAt: now,
            lastIssue: {
              code: "terminal_conflict",
              message: `execution is already ${existing.status}`,
            },
          };
          await journal.compareAndSet(next, record.version);
          await remember(next);
          return {
            snapshot: existing,
            refSync: next.refSync === "synced" ? "synced" : "pending",
          };
        }
        if (!isExecutionTerminalStatus(snapshot.status)) {
          const next: ExecutionControlRecord = {
            ...record,
            version: record.version + 1,
            updatedAt: now,
            lastIssue: {
              code: "stale_snapshot",
              message: "late event ignored after a terminal state",
            },
          };
          await journal.compareAndSet(next, record.version);
          await remember(next);
          return {
            snapshot: existing,
            refSync: next.refSync === "synced" ? "synced" : "pending",
          };
        }
        return {
          snapshot: existing,
          refSync: record.refSync === "synced" ? "synced" : "pending",
        };
      }

      if (isSettledUnknownSnapshot(existing)) {
        if (isSettledUnknownSnapshot(snapshot)) {
          if (record.refSync === "synced") {
            return { snapshot: existing, refSync: "synced" };
          }
          const projected = await projectRef(record, existing);
          return {
            snapshot: projected.record.lastKnown ?? existing,
            refSync: projected.refSync,
          };
        }
        if (!isExecutionTerminalStatus(snapshot.status)) {
          if (isKnownSnapshot(snapshot)) {
            const next: ExecutionControlRecord = {
              ...record,
              version: record.version + 1,
              updatedAt: now,
              lastIssue: {
                code: "stale_snapshot",
                message: "late event ignored after a settled unknown state",
              },
            };
            await journal.compareAndSet(next, record.version);
            await remember(next);
            return {
              snapshot: existing,
              refSync: next.refSync === "synced" ? "synced" : "pending",
            };
          }
          return {
            snapshot: existing,
            refSync: record.refSync === "synced" ? "synced" : "pending",
          };
        }
      }

      if (
        existing?.revision !== undefined &&
        snapshot.revision !== undefined &&
        snapshot.revision < existing.revision
      ) {
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: now,
          lastIssue: {
            code: "stale_snapshot",
            message: "execution event is older than the stored snapshot",
          },
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return {
          snapshot: existing,
          refSync: record.refSync === "synced" ? "synced" : "pending",
        };
      }

      if (
        existing?.revision !== undefined &&
        snapshot.revision === existing.revision &&
        snapshot.status !== existing.status
      ) {
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: now,
          lastIssue: {
            code: "stale_snapshot",
            message: "conflicting snapshot at the same revision",
          },
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return {
          snapshot: existing,
          refSync: record.refSync === "synced" ? "synced" : "pending",
        };
      }

      if (isSettledUnknownSnapshot(snapshot)) {
        const settledNotice = buildSettledUnknownNotice(record, snapshot);
        const addedNotice = !record.notifications.some(
          (entry) => entry.notice.id === settledNotice.id
        );
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: now,
          phase:
            record.phase === "prepared" ||
            record.phase === "dispatching" ||
            record.phase === "uncertain"
              ? "accepted"
              : record.phase,
          knowledge: "unknown",
          lastKnown: withLatestProgress(record, snapshot),
          lastIssue: {
            code: "unknown_status",
            message: unknownIssueMessage(snapshot),
          },
          notifications: addedNotice
            ? [...record.notifications, pendingNotice(settledNotice)]
            : record.notifications,
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        if (addedNotice) {
          notifyNotice(next.executionId);
        }
        const projected = await projectRef(next, snapshot);
        return {
          snapshot: projected.record.lastKnown ?? snapshot,
          refSync: projected.refSync,
        };
      }

      if (!isKnownSnapshot(snapshot)) {
        const message = unknownIssueMessage(snapshot);
        if (
          record.knowledge === "unknown" &&
          record.lastIssue?.code === "unknown_status" &&
          record.lastIssue.message === message
        ) {
          return {
            snapshot: synthesizeSnapshot(record),
            refSync: record.refSync === "synced" ? "synced" : "pending",
          };
        }
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: now,
          knowledge: "unknown",
          lastIssue: {
            code: "unknown_status",
            message,
          },
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return {
          snapshot: synthesizeSnapshot(next),
          refSync: record.refSync === "synced" ? "synced" : "pending",
        };
      }

      const sameNonTerminal =
        !isExecutionTerminalStatus(snapshot.status) &&
        record.phase === "accepted" &&
        record.knowledge === "known" &&
        existing !== undefined &&
        existing.status === snapshot.status &&
        existing.revision === snapshot.revision &&
        existing.summary === snapshot.summary &&
        existing.progress?.stage === snapshot.progress?.stage &&
        existing.progress?.fraction === snapshot.progress?.fraction &&
        existing.progress?.summary === snapshot.progress?.summary &&
        (existing.resultRefs?.length ?? 0) ===
          (snapshot.resultRefs?.length ?? 0) &&
        (existing.resultRefs ?? []).every(
          (ref, index) => ref === snapshot.resultRefs?.[index]
        );
      if (sameNonTerminal) {
        if (record.refSync === "synced") {
          return { snapshot: existing, refSync: "synced" };
        }
        const projected = await projectRef(record, snapshot);
        return {
          snapshot: projected.record.lastKnown ?? existing,
          refSync: projected.refSync,
        };
      }

      const terminalNotice = isExecutionTerminalStatus(snapshot.status)
        ? buildTerminalNotice(record, snapshot, snapshot.status)
        : undefined;
      const addedNotice =
        terminalNotice !== undefined &&
        !record.notifications.some(
          (entry) => entry.notice.id === terminalNotice.id
        );
      const next: ExecutionControlRecord = {
        ...record,
        version: record.version + 1,
        updatedAt: now,
        phase:
          record.phase === "prepared" ||
          record.phase === "dispatching"
            ? "accepted"
            : record.phase,
        knowledge: "known",
        lastKnown: withLatestProgress(record, snapshot),
        notifications: addedNotice
          ? [...record.notifications, pendingNotice(terminalNotice)]
          : record.notifications,
      };
      await journal.compareAndSet(next, record.version);
      await remember(next);
      if (addedNotice) {
        notifyNotice(next.executionId);
      }
      const projected = await projectRef(next, snapshot);
      return {
        snapshot: projected.record.lastKnown ?? snapshot,
        refSync: projected.refSync,
      };
    });
  };

  /**
   * A progress writer may commit between this snapshot's journal read and its
   * CAS (ordinary progress deliberately does not take the control lock). That
   * is a retryable stale read, not a journal failure: re-read and re-apply the
   * snapshot instead of pausing admission.
   */
  const applySnapshotWithRetry = async (
    executionId: string,
    snapshot: ExecutionSnapshot
  ) => {
    let lastError: unknown;
    for (let attempt = 0; attempt < EXECUTION_LIMITS.maxCasRetries; attempt += 1) {
      try {
        return await applySnapshot(executionId, snapshot);
      } catch (error) {
        lastError = error;
        if (!isExecutionError(error) || error.code !== "stale_snapshot") {
          throw error;
        }
      }
    }
    throw lastError;
  };

  const recordImportantNotice = async (
    event: ExternalExecutionEvent
  ): Promise<void> => {
    await withControlLock(event.executionId, async () => {
      const record = await journal.get(event.executionId);
      if (record === null) {
        return;
      }
      if (
        record.binding.portId !== binding.portId ||
        record.binding.scopeId !== binding.scopeId
      ) {
        throw new ExecutionError(
          "binding_mismatch",
          `execution ${event.executionId} belongs to another binding`
        );
      }
      if (record.phase === "rejected") {
        const next: ExecutionControlRecord = {
          ...record,
          version: record.version + 1,
          updatedAt: clock(),
          lastIssue: {
            code: "rejected_after_start",
            message: "event arrived after an explicit rejection",
          },
        };
        await journal.compareAndSet(next, record.version);
        await remember(next);
        return;
      }
      const notice: ExecutionNotice = {
        id: noticeId(event.executionId, event.eventId),
        executionId: event.executionId,
        origin: record.origin,
        revision: event.revision,
        type: "important_event",
        occurredAt: event.occurredAt,
        summary: event.summary,
        resultRefs: event.resultRefs ?? [],
      };
      if (
        record.notifications.some(
          (entry) => entry.notice.id === notice.id
        )
      ) {
        return;
      }
      const candidateRevision = event.snapshot?.revision ?? event.revision;
      const notOlder =
        record.lastKnown?.revision === undefined ||
        candidateRevision >= record.lastKnown.revision;
      const unknownSnapshot =
        event.snapshot !== undefined &&
        !isKnownSnapshot(event.snapshot) &&
        !isExecutionClosed(record) &&
        notOlder
          ? event.snapshot
          : undefined;
      const next: ExecutionControlRecord = {
        ...record,
        version: record.version + 1,
        updatedAt: clock(),
        ...(unknownSnapshot === undefined ? {} : { knowledge: "unknown" }),
        notifications: [
          ...record.notifications,
          pendingNotice(notice),
        ],
        ...(event.snapshot === undefined
          ? {}
          : unknownSnapshot !== undefined
            ? {
                lastIssue: {
                  code: "unknown_status",
                  message: unknownIssueMessage(unknownSnapshot),
                },
              }
            : {
                lastIssue: {
                  code: "ignored_snapshot",
                  message:
                    "important_event snapshot is not applied to execution state",
                },
              }),
      };
      await journal.compareAndSet(next, record.version);
      await remember(next);
      notifyNotice(event.executionId);
    });
  };

  /**
   * Persist one ordinary progress record as a pure CAS writer. It never takes
   * the control lock; every attempt re-reads the record and re-applies the
   * terminal fence, so safety does not depend on mutual exclusion. Bounded
   * retry lives with the caller: the ingress owns its own retry diagnostics,
   * and replay uses `applyProgressWithRetry`.
   */
  const applyProgress = async (
    event: ExternalExecutionEvent
  ): Promise<ExecutionProgressIngressOutcome> => {
    const evidence = event.progress;
    if (evidence === undefined) return { kind: "ignored", reason: "other" };
    const record = await journal.get(event.executionId);
    if (record === null) {
      throw new ExecutionError(
        "execution_not_found",
        `execution ${event.executionId} does not exist`
      );
    }
    if (
      record.binding.portId !== binding.portId ||
      record.binding.scopeId !== binding.scopeId
    ) {
      throw new ExecutionError(
        "binding_mismatch",
        `execution ${event.executionId} belongs to another binding`
      );
    }
    const noteIgnored = async (
      code: string,
      message: string
    ): Promise<void> => {
      // A duplicate flood must not create one journal write per dropped
      // event; the first ignored event of a code leaves the diagnostic.
      if (record.lastIssue?.code === code) return;
      const ignored: ExecutionControlRecord = {
        ...record,
        version: record.version + 1,
        updatedAt: clock(),
        lastIssue: { code, message },
      };
      try {
        await journal.compareAndSet(ignored, record.version);
        await remember(ignored);
      } catch {
        // A diagnostic write failure cannot make ignored progress durable.
      }
    };
    if (isExecutionClosed(record)) {
      await noteIgnored(
        "progress_after_terminal",
        `progress ${evidence.eventId} arrived after the execution was closed`
      );
      return { kind: "ignored", reason: "terminal" };
    }
    const history = record.progressHistory;
    const watermarks = new Map<string, ExecutionProgressOperationWatermark>();
    let watermarkState: "complete" | "legacy" | undefined;
    if (history !== undefined) {
      if (history.operationWatermarks !== undefined) {
        for (const watermark of history.operationWatermarks) {
          watermarks.set(watermark.operationId, watermark);
        }
        watermarkState = history.watermarkState ?? "legacy";
      } else if (history.items.length > 0) {
        // A pre-watermark journal only proves the retained window. Rebuild
        // a lower-bound watermark and keep the legacy marker; a later
        // replay reconciliation must not claim the truncated history.
        watermarkState = "legacy";
        for (const retained of history.items) {
          const existing = watermarks.get(retained.operationId);
          if (
            existing === undefined ||
            retained.operationSequence > existing.latestSequence
          ) {
            watermarks.set(
              retained.operationId,
              Object.freeze({
                operationId: retained.operationId,
                latestSequence: retained.operationSequence,
                latestEventId: retained.eventId,
                latestOccurredAt: retained.occurredAt,
                callId: retained.callId,
                path: retained.path,
                ...(retained.environmentRevision === undefined
                  ? {}
                  : {
                      environmentRevision: retained.environmentRevision,
                    }),
              })
            );
          }
        }
      }
    }
    const watermark = watermarks.get(evidence.operationId);
    if (watermark !== undefined) {
      if (evidence.eventId === watermark.latestEventId) {
        if (evidence.operationSequence === watermark.latestSequence) {
          await noteIgnored(
            "progress_ignored",
            `progress ${evidence.eventId} is a duplicate`
          );
          return { kind: "ignored", reason: "duplicate" };
        }
        await noteIgnored(
          "progress_identity_conflict",
          `progress event identity ${evidence.eventId} reappeared at sequence ${evidence.operationSequence}`
        );
        return { kind: "ignored", reason: "identity_conflict" };
      }
      if (evidence.operationSequence === watermark.latestSequence) {
        await noteIgnored(
          "progress_identity_conflict",
          `operation ${evidence.operationId} sequence ${evidence.operationSequence} has two identities`
        );
        return { kind: "ignored", reason: "identity_conflict" };
      }
      if (evidence.operationSequence < watermark.latestSequence) {
        await noteIgnored(
          "progress_stale",
          `operation ${evidence.operationId} sequence ${evidence.operationSequence} is below watermark ${watermark.latestSequence}`
        );
        return { kind: "ignored", reason: "stale" };
      }
    } else if (
      watermarks.size >= EXECUTION_LIMITS.maxProgressWatermarks
    ) {
      await noteIgnored(
        "progress_watermark_limit",
        `execution ${record.executionId} reached the operation watermark limit`
      );
      return { kind: "ignored", reason: "watermark_limit" };
    }
    const firstSequence =
      evidence.firstOperationSequence ?? evidence.operationSequence;
    const gapRanges: ExecutionProgressSequenceGap[] = [
      ...(evidence.gaps ?? []),
    ];
    if (watermark !== undefined) {
      if (firstSequence > watermark.latestSequence + 1) {
        gapRanges.push({
          fromSequence: watermark.latestSequence + 1,
          toSequence: firstSequence - 1,
        });
      }
    } else if (firstSequence > 1) {
      gapRanges.push({
        fromSequence: 1,
        toSequence: firstSequence - 1,
      });
    }
    const mergedGaps = normalizeProgressGaps(
      gapRanges,
      EXECUTION_LIMITS.maxProgressGaps
    );
    const gaps = mergedGaps.gaps;
    const gapSummaryTruncated =
      evidence.gapSummaryTruncated === true || mergedGaps.truncated;
    watermarks.set(
      evidence.operationId,
      Object.freeze({
        operationId: evidence.operationId,
        latestSequence: evidence.operationSequence,
        latestEventId: evidence.eventId,
        latestOccurredAt: evidence.occurredAt,
        callId: evidence.callId,
        path: evidence.path,
        ...(evidence.environmentRevision === undefined
          ? {}
          : { environmentRevision: evidence.environmentRevision }),
      })
    );
    const operationWatermarks = Object.freeze(
      [...watermarks.values()].sort((left, right) =>
        left.operationId < right.operationId ? -1 : 1
      )
    );
    // P6 owns the durable revision. The incoming revision is only an
    // ordering hint: an L4 process restart can reset its counter, so the
    // journal advances monotonically without dropping new eventIds.
    const revision =
      history === undefined
        ? Math.max(1, event.revision)
        : Math.max(history.latestRevision + 1, event.revision);
    const item: ExecutionProgressRecord = Object.freeze({
      eventId: evidence.eventId,
      revision,
      occurredAt: evidence.occurredAt,
      operationId: evidence.operationId,
      callId: evidence.callId,
      path: evidence.path,
      operationSequence: evidence.operationSequence,
      ...(evidence.environmentRevision === undefined
        ? {}
        : { environmentRevision: evidence.environmentRevision }),
      ...(evidence.firstOperationSequence === undefined
        ? {}
        : { firstOperationSequence: evidence.firstOperationSequence }),
      ...(evidence.coalescedCount === undefined
        ? {}
        : { coalescedCount: evidence.coalescedCount }),
      ...(gaps.length === 0 ? {} : { gaps: Object.freeze(gaps) }),
      ...(gapSummaryTruncated ? { gapSummaryTruncated: true } : {}),
      ...(evidence.stage === undefined ? {} : { stage: evidence.stage }),
      ...(evidence.fraction === undefined
        ? {}
        : { fraction: evidence.fraction }),
      summary: evidence.summary,
    });
    const appended = [...(history?.items ?? []), item];
    const overflow =
      appended.length > EXECUTION_LIMITS.maxProgressHistory;
    const items = overflow
      ? appended.slice(-EXECUTION_LIMITS.maxProgressHistory)
      : appended;
    const nextHistory: ExecutionProgressHistory = Object.freeze({
      items: Object.freeze(items),
      firstRetainedRevision: items[0]!.revision,
      latestRevision: item.revision,
      truncated: (history?.truncated ?? false) || overflow,
      operationWatermarks,
      watermarkState: watermarkState ?? "complete",
    });
    const latest = latestProgressOf({
      ...record,
      progressHistory: nextHistory,
    })!;
    const next: ExecutionControlRecord = {
      ...record,
      version: record.version + 1,
      updatedAt: clock(),
      progressHistory: nextHistory,
      ...(record.lastKnown === undefined
        ? {}
        : {
            lastKnown: {
              ...record.lastKnown,
              progress: latest,
            },
          }),
    };
    await journal.compareAndSet(next, record.version);
    try {
      await remember(next);
    } catch (error) {
      // A concurrent terminal/control commit may have advanced the record;
      // the durable progress write is already committed. Other projection
      // failures stay diagnosable.
      if (!isExecutionError(error) || error.code !== "stale_snapshot") {
        throw error;
      }
    }
    return { kind: "persisted" };
  };

  const applyProgressWithRetry = async (
    event: ExternalExecutionEvent
  ): Promise<ExecutionProgressIngressOutcome> => {
    let lastError: unknown;
    for (
      let attempt = 0;
      attempt < EXECUTION_LIMITS.maxCasRetries;
      attempt += 1
    ) {
      try {
        return await applyProgress(event);
      } catch (error) {
        lastError = error;
        if (
          !isExecutionError(error) ||
          error.code !== "stale_snapshot"
        ) {
          throw error;
        }
      }
    }
    throw lastError;
  };

  /**
   * Control-lane processor: important notices and execution status snapshots
   * (including terminal facts). Ordinary progress is handled by the bounded
   * ingress so it cannot starve these events.
   */
  const processControlEvent = async (
    event: ExternalExecutionEvent
  ): Promise<void> => {
    if (event.type === "important_event") {
      if (isSettledUnknownSnapshot(event.snapshot)) {
        await applySnapshotWithRetry(event.executionId, {
          ...event.snapshot,
          revision: event.snapshot.revision ?? event.revision,
          ...(event.snapshot.resultRefs === undefined &&
          event.resultRefs !== undefined
            ? { resultRefs: event.resultRefs }
            : {}),
        });
        return;
      }
      await recordImportantNotice(event);
      return;
    }
    if (event.progress !== undefined) {
      // The ingress owns progress routing; reaching this lane is a bug.
      throw new Error("progress event routed to the control lane");
    }
    const snapshot =
      (event.snapshot === undefined
        ? undefined
        : {
            ...event.snapshot,
            revision: event.snapshot.revision ?? event.revision,
          }) ??
      (event.type === "completed" ||
      event.type === "failed" ||
      event.type === "cancelled"
        ? {
            executionId: event.executionId,
            status: event.type,
            revision: event.revision,
            observedAt: event.occurredAt,
            summary: event.summary,
            ...(event.resultRefs === undefined
              ? {}
              : { resultRefs: event.resultRefs }),
          }
        : undefined);
    if (snapshot === undefined) {
      return;
    }
    await applySnapshotWithRetry(event.executionId, snapshot);
  };

  const ingress = createProgressIngress({
    processProgress: (event) => applyProgress(event),
    processControl: processControlEvent,
    report,
    ...(options.onProgressIngress === undefined
      ? {}
      : { onMetrics: options.onProgressIngress }),
    ...(options.progressIngressShutdownTimeoutMs === undefined
      ? {}
      : {
          shutdownDrainTimeoutMs:
            options.progressIngressShutdownTimeoutMs,
        }),
  });

  const unsubscribe = port.subscribe((raw) => {
    let event: ExternalExecutionEvent;
    try {
      event = validateExternalExecutionEvent(raw);
    } catch (error) {
      report(error, raw);
      return;
    }
    ingress.push(event);
  });

  const assertRunning = (): void => {
    if (shutDown) {
      throw new ExecutionError(
        "unsupported",
        "execution runtime is shut down"
      );
    }
    if (admissionPaused) {
      throw new ExecutionError(
        "journal_write_failed",
        "execution admission is paused after a journal failure"
      );
    }
  };

  const assertAccess = (
    access: ExecutionAccessContext,
    origin: ExecutionOrigin
  ): void => {
    if (access.sessionId !== origin.sessionId) {
      throw new ExecutionError(
        "permission_denied",
        "access session does not own this execution"
      );
    }
  };

  const start = async (
    rawRequest: ExecutionStartRequest,
    rawAccess: ExecutionAccessContext,
    signal?: AbortSignal
  ): Promise<ExecutionStartResult> => {
    assertRunning();
    const request = validateExecutionStartRequest(rawRequest);
    const access = validateExecutionAccessContext(rawAccess);
    assertAccess(access, request);
    if (isAborted(signal)) {
      throw new ExecutionError("cancelled", "start was cancelled");
    }

    const idempotencyKey =
      request.idempotencyKey ?? deriveIdempotencyKey(request);
    const fingerprint = computeRequestFingerprint({
      origin: request,
      binding,
      capability: request.capability,
      arguments: request.arguments,
      ...(request.resourceKeys === undefined
        ? {}
        : { resourceKeys: request.resourceKeys }),
      ...(request.validity === undefined
        ? {}
        : { validity: request.validity }),
    });

    const existing = await journal.findByKey(
      binding,
      request.sessionId,
      idempotencyKey
    );
    if (existing !== null) {
      if (existing.requestFingerprint !== fingerprint) {
        throw new ExecutionError(
          "duplicate_execution",
          "idempotency key was used with different request facts",
          { details: { executionId: existing.executionId } }
        );
      }
      return existingResult(existing, true);
    }

    try {
      const originCheck = await originValidator.validate(request);
      if (!originCheck.valid) {
        throw new ExecutionError(
          "binding_mismatch",
          originCheck.reason ?? "execution origin is invalid"
        );
      }
    } catch (error) {
      if (error instanceof ExecutionError) {
        throw error;
      }
      throw new ExecutionError(
        "binding_mismatch",
        "execution origin validation failed",
        { cause: error }
      );
    }

    if (request.validity !== undefined) {
      if (
        request.validity.notAfter !== undefined &&
        clock() > request.validity.notAfter
      ) {
        throw new ExecutionError(
          "stale_decision",
          "execution validity expired before start"
        );
      }
      if (versionGuard === undefined) {
        throw new ExecutionError(
          "guard_unavailable",
          "validity constraints require a version guard"
        );
      }
      let check: ExecutionVersionCheck;
      try {
        check = await versionGuard.validate(
          {
            binding,
            origin: request,
            capability: request.capability,
            arguments: request.arguments,
            validity: request.validity,
          },
          signal
        );
      } catch (error) {
        throw new ExecutionError(
          "guard_unavailable",
          "version guard failed",
          { cause: error }
        );
      }
      if (!check.valid) {
        throw new ExecutionError(
          "stale_decision",
          check.reason
        );
      }
    }

    if (isAborted(signal)) {
      throw new ExecutionError("cancelled", "start was cancelled");
    }

    const executionId = generateExecutionId();
    if (
      typeof executionId !== "string" ||
      executionId.length === 0
    ) {
      throw invalidExecutionInput(
        "generated execution id must be a non-empty string"
      );
    }
    const now = clock();
    const record: ExecutionControlRecord = {
      executionId,
      origin: {
        sessionId: request.sessionId,
        turnId: request.turnId,
        runId: request.runId,
        toolCallId: request.toolCallId,
      },
      binding,
      capability: request.capability,
      idempotencyKey,
      requestFingerprint: fingerprint,
      resourceKeys: [...(request.resourceKeys ?? [])],
      ...(request.validity === undefined
        ? {}
        : { validity: request.validity }),
      version: 0,
      phase: "prepared",
      createdAt: now,
      updatedAt: now,
      knowledge: "unknown",
      refSync: "none",
      notifications: [],
    };

    const reservation = await journal.reserve(record);
    if (reservation.kind === "conflict") {
      if (reservation.code === "resource_busy") {
        throw new ExecutionError(
          "resource_busy",
          "requested execution resources are busy",
          { details: { executionIds: reservation.executionIds } }
        );
      }
      throw new ExecutionError(
        "duplicate_execution",
        "execution identity conflict",
        { details: { executionIds: reservation.executionIds } }
      );
    }
    if (reservation.kind === "existing") {
      return existingResult(reservation.record, true);
    }
    await remember(record);

    if (isAborted(signal)) {
      const rejected: ExecutionControlRecord = {
        ...record,
        version: 1,
        phase: "rejected",
        updatedAt: clock(),
        lastKnown: {
          executionId,
          status: "cancelled",
          observedAt: clock(),
          summary:
            "Execution start was cancelled before dispatch; " +
            "no external execution was started.",
        },
        lastIssue: {
          code: "cancelled_before_dispatch",
          message: "start was cancelled before dispatch",
        },
      };
      await journal.compareAndSet(rejected, 0);
      await remember(rejected);
      throw new ExecutionError(
        "cancelled",
        "start was cancelled before dispatch"
      );
    }

    const dispatching: ExecutionControlRecord = {
      ...record,
      version: 1,
      phase: "dispatching",
      updatedAt: clock(),
    };
    await journal.compareAndSet(dispatching, 0);
    await remember(dispatching);

    const externalRequest: ExternalExecutionRequest = {
      ...request,
      executionId,
      binding,
      idempotencyKey,
      requestFingerprint: fingerprint,
    };

    let reply: Awaited<ReturnType<typeof validateExternalStartReply>>;
    try {
      reply = validateExternalStartReply(
        await port.start(externalRequest, signal),
        executionId
      );
    } catch (error) {
      const reason = errorMessage(error);
      let reconciled: ExecutionSnapshot | undefined;
      try {
        const statusReply = validateExternalStatusReply(
          await port.getStatus(executionId, signal),
          executionId
        );
        if (
          statusReply.kind === "known" &&
          isProjectableSnapshot(statusReply.snapshot)
        ) {
          reconciled = statusReply.snapshot;
        }
      } catch {
        // The status query is a best-effort reconciliation.
      }

      if (reconciled !== undefined) {
        try {
          const applied = await applySnapshotWithRetry(
            executionId,
            reconciled
          );
          return {
            kind: "accepted",
            executionId,
            snapshot: applied.snapshot,
            deduplicated: false,
            refSync: applied.refSync,
          };
        } catch {
          admissionPaused = true;
          return {
            kind: "accepted",
            executionId,
            snapshot: reconciled,
            deduplicated: false,
            refSync: "pending",
          };
        }
      }

      const settled = await withControlLock(
        executionId,
        async () => {
          let current: ExecutionControlRecord | null;
          try {
            current = await journal.get(executionId);
          } catch {
            return {
              kind: "uncertain",
              executionId,
              reason,
            } satisfies ExecutionStartResult;
          }
          if (current === null) {
            return {
              kind: "uncertain",
              executionId,
              reason,
            } satisfies ExecutionStartResult;
          }
          if (
            current.lastKnown !== undefined ||
            current.phase === "accepted" ||
            current.phase === "rejected" ||
            current.phase === "uncertain"
          ) {
            return existingResult(current, false);
          }
          const uncertain: ExecutionControlRecord = {
            ...current,
            version: current.version + 1,
            phase: "uncertain",
            knowledge: "unknown",
            updatedAt: clock(),
            lastIssue: {
              code: "execution_start_unknown",
              message: reason,
            },
          };
          try {
            await journal.compareAndSet(
              uncertain,
              current.version
            );
            await remember(uncertain);
          } catch {
            admissionPaused = true;
          }
          return {
            kind: "uncertain",
            executionId,
            reason,
          } satisfies ExecutionStartResult;
        }
      );
      return settled;
    }

    if (reply.kind === "rejected") {
      return withControlLock(executionId, async () => {
        const current = await journal.get(executionId);
        if (
          current !== null &&
          (current.lastKnown !== undefined ||
            current.phase === "accepted" ||
            current.phase === "rejected")
        ) {
          return existingResult(current, false);
        }
        if (current === null) {
          throw new ExecutionError(
            "port_rejected",
            reply.reason,
            { details: { executionId, code: reply.code } }
          );
        }
        const rejected: ExecutionControlRecord = {
          ...current,
          version: current.version + 1,
          phase: "rejected",
          updatedAt: clock(),
          lastIssue: { code: reply.code, message: reply.reason },
        };
        await journal.compareAndSet(rejected, current.version);
        await remember(rejected);
        throw new ExecutionError(
          "port_rejected",
          reply.reason,
          {
            details: {
              executionId,
              code: reply.code,
            },
          }
        );
      });
    }

    try {
      const applied = await applySnapshotWithRetry(
        executionId,
        reply.snapshot
      );
      return {
        kind: "accepted",
        executionId,
        snapshot: applied.snapshot,
        deduplicated: false,
        refSync: applied.refSync,
      };
    } catch {
      admissionPaused = true;
      let current: ExecutionControlRecord | null = null;
      try {
        current = await journal.get(executionId);
      } catch {
        // Keep the Port snapshot when the journal is unavailable.
      }
      return {
        kind: "accepted",
        executionId,
        snapshot:
          current?.lastKnown ?? reply.snapshot,
        deduplicated: false,
        refSync: "pending",
      };
    }
  };

  const markStatusUnknown = async (
    executionId: string,
    fallback: ExecutionControlRecord,
    startedVersion: number,
    code: string,
    message: string,
    observed?: ExecutionSnapshot
  ): Promise<ExecutionSnapshot> => {
    let snapshot: ExecutionSnapshot =
      fallback.lastKnown ?? observed ?? synthesizeSnapshot(fallback);
    await withControlLock(executionId, async () => {
      const current = await journal.get(executionId);
      if (current === null) {
        return;
      }
      if (
        current.lastKnown !== undefined &&
        isExecutionSnapshotSettled(current.lastKnown)
      ) {
        // A terminal or settled-unknown fact that landed while the Port query
        // was in flight must not be downgraded to unsettled unknown.
        snapshot = current.lastKnown;
        return;
      }
      if (current.version !== startedVersion) {
        // A newer fact (including notification/ref-sync bookkeeping) landed
        // while this query was in flight. Never replace it with an older
        // failure diagnostic.
        snapshot =
          current.lastKnown ?? observed ?? synthesizeSnapshot(current);
        return;
      }
      if (
        current.knowledge === "unknown" &&
        current.lastIssue?.code === code &&
        current.lastIssue.message === message
      ) {
        snapshot = current.lastKnown ?? observed ?? synthesizeSnapshot(current);
        return;
      }
      const next: ExecutionControlRecord = {
        ...current,
        version: current.version + 1,
        updatedAt: clock(),
        knowledge: "unknown",
        lastIssue: { code, message },
      };
      try {
        await journal.compareAndSet(next, current.version);
      } catch (error) {
        if (
          error instanceof ExecutionError &&
          error.code === "stale_snapshot"
        ) {
          // A concurrent writer changed the record after our read. Re-read
          // once and preserve the newer fact instead of retrying the write.
          try {
            const latest = await journal.get(executionId);
            if (latest !== null) {
              snapshot =
                latest.lastKnown ??
                observed ??
                synthesizeSnapshot(latest);
            }
          } catch {
            // Keep the fallback evidence.
          }
          return;
        }
        snapshot = current.lastKnown ?? observed ?? snapshot;
        return;
      }
      try {
        await remember(next);
      } catch {
        // The diagnostic is persisted; the observation cache is best effort.
      }
      snapshot = next.lastKnown ?? observed ?? synthesizeSnapshot(next);
    });
    return snapshot;
  };

  const getStatus = async (
    executionId: string,
    rawAccess: ExecutionAccessContext,
    signal?: AbortSignal
  ): Promise<ExecutionSnapshot> => {
    if (isAborted(signal)) {
      throw new ExecutionError(
        "cancelled",
        "status request was cancelled"
      );
    }
    const access = validateExecutionAccessContext(rawAccess);
    const record = await journal.get(executionId);
    if (record === null) {
      throw new ExecutionError(
        "execution_not_found",
        `execution ${executionId} does not exist`
      );
    }
    assertAccess(access, record.origin);
    if (
      record.binding.portId !== binding.portId ||
      record.binding.scopeId !== binding.scopeId
    ) {
      throw new ExecutionError(
        "binding_mismatch",
        `execution ${executionId} belongs to another binding`
      );
    }
    if (
      isExecutionClosed(record) ||
      record.phase === "prepared" ||
      shutDown
    ) {
      return record.lastKnown ?? synthesizeSnapshot(record);
    }
    if (isAborted(signal)) {
      throw new ExecutionError(
        "cancelled",
        "status request was cancelled"
      );
    }

    // Reconcile non-terminal executions with the Port. A transient query or
    // merge failure keeps the last confirmed evidence and records diagnostics;
    // it never downgrades a confirmed terminal state. The version captured
    // here makes the downgrade conditional on no newer fact arriving.
    const startedVersion = record.version;
    let reply;
    try {
      reply = validateExternalStatusReply(
        await port.getStatus(executionId, signal),
        executionId
      );
    } catch (error) {
      if (isAborted(signal)) {
        throw new ExecutionError(
          "cancelled",
          "status request was cancelled",
          { cause: error }
        );
      }
      return markStatusUnknown(
        executionId,
        record,
        startedVersion,
        "status_query_failed",
        errorMessage(error)
      );
    }

    if (reply.kind === "unknown") {
      return markStatusUnknown(
        executionId,
        record,
        startedVersion,
        "unknown_status",
        reply.reason
      );
    }

    try {
      const applied = await applySnapshotWithRetry(
        executionId,
        reply.snapshot
      );
      return applied.snapshot;
    } catch (error) {
      if (isAborted(signal)) {
        throw new ExecutionError(
          "cancelled",
          "status request was cancelled",
          { cause: error }
        );
      }
      return markStatusUnknown(
        executionId,
        record,
        startedVersion,
        "status_reconciliation_failed",
        errorMessage(error),
        reply.snapshot
      );
    }
  };

  const assertBinding = (record: ExecutionControlRecord): void => {
    if (
      record.binding.portId !== binding.portId ||
      record.binding.scopeId !== binding.scopeId
    ) {
      throw new ExecutionError(
        "binding_mismatch",
        `execution ${record.executionId} belongs to another binding`
      );
    }
  };

  const updateRecord = async (
    executionId: string,
    patch:
      | Partial<ExecutionControlRecord>
      | ((
          current: ExecutionControlRecord
        ) => Partial<ExecutionControlRecord>)
  ): Promise<ExecutionControlRecord> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await journal.get(executionId);
      if (current === null) {
        throw new ExecutionError(
          "execution_not_found",
          `execution ${executionId} does not exist`
        );
      }
      const resolved =
        typeof patch === "function" ? patch(current) : patch;
      const next: ExecutionControlRecord = {
        ...current,
        ...resolved,
        version: current.version + 1,
        updatedAt: clock(),
      };
      try {
        await journal.compareAndSet(next, current.version);
        await remember(next);
        return next;
      } catch (error) {
        if (
          error instanceof ExecutionError &&
          error.code === "stale_snapshot"
        ) {
          continue;
        }
        throw error;
      }
    }
    throw new ExecutionError(
      "stale_snapshot",
      `execution ${executionId} changed while updating control state`
    );
  };

  const tryUpdateRecord = async (
    executionId: string,
    patch:
      | Partial<ExecutionControlRecord>
      | ((
          current: ExecutionControlRecord
        ) => Partial<ExecutionControlRecord>)
  ): Promise<void> => {
    try {
      await updateRecord(executionId, patch);
    } catch {
      // The external fact is already known; the intent can be reconciled.
    }
  };

  const getProgress = async (
    executionId: string,
    rawAccess: ExecutionAccessContext,
    input: {
      cursor?: string;
      limit?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<ExecutionProgressPage> => {
    if (isAborted(input.signal)) {
      throw new ExecutionError(
        "cancelled",
        "progress request was cancelled"
      );
    }
    const access = validateExecutionAccessContext(rawAccess);
    const limit = input.limit ?? 20;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > EXECUTION_LIMITS.maxProgressPage
    ) {
      throw invalidExecutionInput(
        `progress limit must be between 1 and ${EXECUTION_LIMITS.maxProgressPage}`
      );
    }
    const record = await journal.get(executionId);
    if (record === null) {
      throw new ExecutionError(
        "execution_not_found",
        `execution ${executionId} does not exist`
      );
    }
    assertAccess(access, record.origin);
    if (
      record.binding.portId !== binding.portId ||
      record.binding.scopeId !== binding.scopeId
    ) {
      throw new ExecutionError(
        "binding_mismatch",
        `execution ${executionId} belongs to another binding`
      );
    }
    const history = record.progressHistory ?? {
      items: [] as readonly ExecutionProgressRecord[],
      firstRetainedRevision: 0,
      latestRevision: 0,
      truncated: false,
    };
    let afterRevision = 0;
    if (input.cursor !== undefined) {
      const cursor = decodeProgressCursor(input.cursor);
      if (cursor.executionId !== executionId) {
        throw invalidExecutionInput(
          "progress cursor belongs to another execution"
        );
      }
      if (cursor.latestRevision !== history.latestRevision) {
        throw new ExecutionError(
          "stale_cursor",
          "progress history changed since this cursor was issued"
        );
      }
      afterRevision = cursor.afterRevision;
    }
    const items = history.items
      .filter((item) => item.revision > afterRevision)
      .slice(0, limit);
    const last = items[items.length - 1];
    const hasMore =
      last !== undefined &&
      history.items.some((item) => item.revision > last.revision);
    return {
      executionId,
      items,
      firstRetainedRevision: history.firstRetainedRevision,
      latestRevision: history.latestRevision,
      truncated: history.truncated,
      ...(hasMore
        ? {
            nextCursor: encodeProgressCursor(
              executionId,
              history.latestRevision,
              last.revision
            ),
          }
        : {}),
    };
  };

  const cancel = async (
    executionId: string,
    rawRequest: unknown,
    rawAccess: unknown,
    signal?: AbortSignal
  ): Promise<ExecutionCancelResult> => {
    assertRunning();
    if (isAborted(signal)) {
      throw new ExecutionError(
        "cancelled",
        "cancel request was cancelled"
      );
    }
    const request = validateExecutionCancelRequest(rawRequest);
    const access = validateExecutionAccessContext(rawAccess);

    const admission = await withControlLock(
      executionId,
      async (): Promise<
        | { kind: "done"; result: ExecutionCancelResult }
        | { kind: "dispatch"; record: ExecutionControlRecord }
      > => {
        const record = await journal.get(executionId);
        if (record === null) {
          throw new ExecutionError(
            "execution_not_found",
            `execution ${executionId} does not exist`
          );
        }
        assertAccess(access, record.origin);
        assertBinding(record);

        if (isExecutionClosed(record)) {
          return {
            kind: "done",
            result: {
              kind: "already_terminal",
              snapshot:
                record.lastKnown ?? synthesizeSnapshot(record),
            },
          };
        }

        if (record.phase === "prepared") {
          // Prepared means the request never crossed the Port boundary.
          // Rejecting the record releases its resource reservation without
          // pretending an external execution was cancelled.
          const rejected = await updateRecord(executionId, {
            phase: "rejected",
            lastKnown: {
              executionId,
              status: "cancelled",
              observedAt: clock(),
              summary:
                "Execution was cancelled before dispatch; " +
                "no external execution was started.",
            },
            cancelIntent: {
              requestId: request.requestId,
              reason: request.reason,
              actor: access.actor,
              state: "confirmed",
            },
            lastIssue: {
              code: "cancelled_before_dispatch",
              message: request.reason,
            },
          });
          return {
            kind: "done",
            result: {
              kind: "already_terminal",
              snapshot:
                rejected.lastKnown ?? synthesizeSnapshot(rejected),
            },
          };
        }

        const intent = record.cancelIntent;
        if (intent !== undefined) {
          if (intent.state === "unsupported") {
            return {
              kind: "done",
              result: {
                kind: "unsupported",
                reason:
                  record.lastIssue?.message ?? "cancel is unsupported",
              },
            };
          }
          if (intent.state === "confirmed") {
            const snapshot = record.lastKnown;
            return {
              kind: "done",
              result:
                snapshot !== undefined &&
                isExecutionTerminalStatus(snapshot.status)
                  ? { kind: "already_terminal", snapshot }
                  : {
                      kind: "unconfirmed",
                      executionId,
                      reason:
                        record.lastIssue?.message ??
                        "cancel is confirmed but no terminal state is recorded",
                    },
            };
          }
          if (intent.state === "requested") {
            return {
              kind: "done",
              result: { kind: "requested", executionId },
            };
          }
          return {
            kind: "done",
            result: {
              kind: "unconfirmed",
              executionId,
              reason:
                record.lastIssue?.message ??
                "a cancel request is already pending",
            },
          };
        }

        const admitted = await updateRecord(executionId, {
          cancelIntent: {
            requestId: request.requestId,
            reason: request.reason,
            actor: access.actor,
            state: "pending",
          },
        });
        return { kind: "dispatch", record: admitted };
      }
    );

    if (admission.kind === "done") {
      return admission.result;
    }
    const withIntent = admission.record;

    let reply;
    try {
      reply = validateExternalCancelReply(
        await port.cancel(
          executionId,
          { requestId: request.requestId, reason: request.reason },
          signal
        ),
        executionId
      );
    } catch (error) {
      const reason = errorMessage(error);
      await tryUpdateRecord(executionId, {
        lastIssue: {
          code: "cancellation_unconfirmed",
          message: reason,
        },
      });
      return { kind: "unconfirmed", executionId, reason };
    }

    if (reply.kind === "unsupported") {
      await tryUpdateRecord(executionId, {
        cancelIntent: {
          ...withIntent.cancelIntent!,
          state: "unsupported",
        },
        lastIssue: {
          code: "cancellation_unsupported",
          message: reply.reason,
        },
      });
      return { kind: "unsupported", reason: reply.reason };
    }

    if (reply.kind === "terminal") {
      let applied: ExecutionSnapshot = reply.snapshot;
      type FallbackOutcome =
        | "applied"
        | "existing"
        | "conflict"
        | "stale";
      const outcome: { value: FallbackOutcome } = {
        value: "applied",
      };
      try {
        const projection = await applySnapshot(
          executionId,
          reply.snapshot
        );
        applied = projection.snapshot;
      } catch {
        // The Port confirmed a terminal state; re-read the record that won
        // the race and persist the reply only if it is still current.
        try {
          // validateExternalCancelReply enforces a terminal snapshot.
          const terminalStatus =
            reply.snapshot.status as ExecutionTerminalStatus;
          const updated = await updateRecord(
            executionId,
            (current) => {
              outcome.value = "applied";
              const intent = {
                ...(current.cancelIntent ??
                  withIntent.cancelIntent!),
                state: "confirmed" as const,
              };
              const existing = current.lastKnown;
              if (
                existing !== undefined &&
                isExecutionTerminalStatus(existing.status)
              ) {
                if (existing.status === reply.snapshot.status) {
                  outcome.value = "existing";
                  return {
                    refSync: "pending",
                    cancelIntent: intent,
                  };
                }
                outcome.value = "conflict";
                return {
                  lastIssue: {
                    code: "terminal_conflict",
                    message: `execution is already ${existing.status}`,
                  },
                  cancelIntent: intent,
                };
              }
              if (
                existing?.revision !== undefined &&
                reply.snapshot.revision !== undefined &&
                reply.snapshot.revision <= existing.revision
              ) {
                outcome.value = "stale";
                return {
                  lastIssue: {
                    code: "stale_snapshot",
                    message:
                      "terminal cancel reply is older than the recorded state",
                  },
                  cancelIntent: {
                    ...intent,
                    state: "requested",
                  },
                };
              }
              const notice = buildTerminalNotice(
                current,
                reply.snapshot,
                terminalStatus
              );
              return {
                phase: "accepted",
                knowledge: "known",
                lastKnown: reply.snapshot,
                refSync: "pending",
                notifications: current.notifications.some(
                  (entry) => entry.notice.id === notice.id
                )
                  ? current.notifications
                  : [
                      ...current.notifications,
                      pendingNotice(notice),
                    ],
                cancelIntent: intent,
                lastIssue: undefined,
              };
            }
          );
          applied = updated.lastKnown ?? reply.snapshot;
          if (outcome.value === "conflict") {
            return {
              kind: "already_terminal",
              snapshot:
                updated.lastKnown ?? synthesizeSnapshot(updated),
            };
          }
          if (outcome.value === "existing") {
            await tryUpdateRecord(executionId, (current) =>
              current.cancelIntent === undefined
                ? {}
                : {
                    cancelIntent: {
                      ...current.cancelIntent,
                      state: "confirmed",
                    },
                  }
            );
            return { kind: "already_terminal", snapshot: applied };
          }
          if (outcome.value === "stale") {
            return {
              kind: "unconfirmed",
              executionId,
              reason:
                "terminal cancel reply is older than the recorded state",
            };
          }
        } catch {
          await tryUpdateRecord(executionId, {
            cancelIntent: {
              ...withIntent.cancelIntent!,
              state: "requested",
            },
            lastIssue: {
              code: "cancellation_unconfirmed",
              message:
                "terminal cancel reply could not be persisted",
            },
          });
          return {
            kind: "unconfirmed",
            executionId,
            reason:
              "the Port confirmed a terminal state but it could not be persisted",
          };
        }
      }

      if (!isExecutionTerminalStatus(applied.status)) {
        await tryUpdateRecord(executionId, (current) => ({
          cancelIntent: {
            ...withIntent.cancelIntent!,
            state: "requested",
          },
          ...(current.lastIssue === undefined
            ? {
                lastIssue: {
                  code: "cancellation_unconfirmed",
                  message:
                    "terminal cancel reply conflicts with the recorded state",
                },
              }
            : {}),
        }));
        return {
          kind: "unconfirmed",
          executionId,
          reason:
            "the Port confirmed a terminal state but the local state disagrees",
        };
      }

      const current = await journal.get(executionId);
      const conflicting =
        applied.status !== reply.snapshot.status ||
        current?.lastIssue?.code === "stale_snapshot" ||
        current?.lastIssue?.code === "terminal_conflict";
      await tryUpdateRecord(executionId, {
        cancelIntent: {
          ...withIntent.cancelIntent!,
          state: "confirmed",
        },
        ...(conflicting ? {} : { lastIssue: undefined }),
      });
      return {
        kind: "already_terminal",
        snapshot: current?.lastKnown ?? applied,
      };
    }

    await tryUpdateRecord(executionId, {
      cancelIntent: {
        ...withIntent.cancelIntent!,
        state: "requested",
      },
      lastIssue: undefined,
    });
    return { kind: "requested", executionId };
  };

  const list = async (rawInput: unknown): Promise<{
    items: ExecutionSnapshot[];
    nextCursor?: string;
  }> => {
    if (!isRecord(rawInput)) {
      throw invalidExecutionInput(
        "execution list input must be an object"
      );
    }
    const access = validateExecutionAccessContext(rawInput.access);
    const limit = rawInput.limit ?? 50;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw invalidExecutionInput(
        "execution list limit must be an integer between 1 and 100"
      );
    }
    if (
      rawInput.cursor !== undefined &&
      typeof rawInput.cursor !== "string"
    ) {
      throw invalidExecutionInput(
        "execution list cursor must be a string"
      );
    }
    const page = await journal.listPending({
      sessionId: access.sessionId,
      binding,
      limit,
      ...(rawInput.cursor === undefined
        ? {}
        : { cursor: rawInput.cursor }),
    });
    const items = page.records
      .map((record) => record.lastKnown ?? synthesizeSnapshot(record))
      .filter((snapshot) => !isExecutionSnapshotSettled(snapshot));
    return {
      items,
      ...(page.nextCursor === undefined
        ? {}
        : { nextCursor: page.nextCursor }),
    };
  };

  const ensureTerminalNotice = async (
    record: ExecutionControlRecord
  ): Promise<ExecutionControlRecord> => {
    const snapshot = record.lastKnown;
    if (
      snapshot === undefined ||
      !isExecutionSnapshotSettled(snapshot)
    ) {
      return record;
    }
    const notice = isExecutionTerminalStatus(snapshot.status)
      ? buildTerminalNotice(record, snapshot, snapshot.status)
      : buildSettledUnknownNotice(record, snapshot);
    if (
      record.notifications.some(
        (entry) => entry.notice.id === notice.id
      )
    ) {
      return record;
    }
    const next: ExecutionControlRecord = {
      ...record,
      version: record.version + 1,
      updatedAt: clock(),
      notifications: [
        ...record.notifications,
        pendingNotice(notice),
      ],
    };
    await journal.compareAndSet(next, record.version);
    await remember(next);
    return next;
  };

  /**
   * Terminal-first replay: the caller has already reconciled the Adapter
   * operation status and only invokes this while the execution is still
   * non-terminal. Replay appends persisted progress through the same durable
   * CAS path as live progress; it never invokes, settles effects, or turns a
   * sequence into completion. A missing capability, unknown operation,
   * unreadable record or environment mismatch is reported, never treated as
   * zero progress.
   */
  const reconcileProgressReplay = async (
    record: ExecutionControlRecord,
    report: ExecutionRecoveryReport,
    signal?: AbortSignal
  ): Promise<ExecutionControlRecord> => {
    const history = record.progressHistory;
    const items = history?.items ?? [];
    const watermarks = history?.operationWatermarks ?? [];
    const operationIds = new Set<string>();
    for (const item of items) operationIds.add(item.operationId);
    for (const watermark of watermarks) operationIds.add(watermark.operationId);
    if (operationIds.size === 0) {
      // Replay is only expected when the port exposes the capability. A
      // missing operationId then means the execution cannot be reconciled and
      // must be reported, not assumed to have zero progress. Ports without
      // replay are not degraded by an issue for every ordinary execution.
      if (
        port.readOperationProgress !== undefined &&
        port.getOperationStatus !== undefined
      ) {
        report.issues.push({
          executionId: record.executionId,
          code: "progress_replay_unavailable",
          message:
            "no persisted operationId; replay cannot be safely attempted",
        });
      }
      return record;
    }
    if (
      history?.watermarkState === "legacy" ||
      (history !== undefined &&
        history.operationWatermarks === undefined &&
        history.items.length > 0)
    ) {
      // A pre-watermark journal only proves a lower bound. Replaying it could
      // re-derive truncated positions as new, so it stays explicitly
      // unavailable until a controlled reconciliation exists.
      report.issues.push({
        executionId: record.executionId,
        code: "progress_replay_legacy_unavailable",
        message:
          "the journal has legacy watermarks; progress replay is not safe",
      });
      return record;
    }
    if (port.readOperationProgress === undefined) {
      report.issues.push({
        executionId: record.executionId,
        code: "progress_replay_unsupported",
        message: "the adapter port does not expose progress replay",
      });
      return record;
    }
    if (port.getOperationStatus === undefined) {
      // Terminal-first requires an authoritative operation status query.
      // Without it, replay could re-open an operation that already ended.
      report.issues.push({
        executionId: record.executionId,
        code: "progress_operation_status_unsupported",
        message:
          "the adapter port does not expose operation status; replay is deferred",
      });
      return record;
    }
    let replayedAny = false;
    let appended = 0;
    let totalEvents = 0;
    const operations = [...operationIds];
    for (const [operationIndex, operationId] of operations.entries()) {
      const itemAnchor = items.find(
        (item) => item.operationId === operationId
      );
      const watermarkEntry = watermarks.find(
        (entry) => entry.operationId === operationId
      );
      const callId = itemAnchor?.callId ?? watermarkEntry?.callId;
      const path = itemAnchor?.path ?? watermarkEntry?.path;
      if (callId === undefined || path === undefined) {
        report.issues.push({
          executionId: record.executionId,
          code: "progress_replay_unavailable",
          message: `operation ${operationId} has no retained item or watermark anchor for call/path`,
        });
        continue;
      }
      const watermark =
        watermarkEntry?.latestSequence ??
        items
          .filter((item) => item.operationId === operationId)
          .reduce(
            (max, item) => Math.max(max, item.operationSequence),
            0
          );
      const expectedEnvironment =
        itemAnchor?.environmentRevision ?? watermarkEntry?.environmentRevision;
      let operationStatus: Awaited<
        ReturnType<NonNullable<ExecutionPort["getOperationStatus"]>>
      >;
      try {
        operationStatus = await port.getOperationStatus(operationId, signal);
      } catch (error) {
        if (isAborted(signal)) {
          throw new ExecutionError("cancelled", "recovery was cancelled");
        }
        report.issues.push({
          executionId: record.executionId,
          code: "progress_operation_status_failed",
          message: `operation ${operationId}: ${errorMessage(error)}`,
        });
        operationStatus = { kind: "unknown", reason: "status query failed" };
      }
      if (operationStatus.kind === "terminal") {
        report.issues.push({
          executionId: record.executionId,
          code: "progress_replay_operation_terminal",
          message: `operation ${operationId} is ${operationStatus.status}; replay skipped`,
        });
        continue;
      }
      if (expectedEnvironment === undefined) {
        report.issues.push({
          executionId: record.executionId,
          code: "progress_replay_environment_unknown",
          message: `operation ${operationId}: admission environment is unknown; replay is unfenced`,
        });
      }
      let cursor: string | undefined;
      let afterSequence = watermark;
      let pages = 0;
      let events = 0;
      let stopOperation = false;
      let lastPageHadMore = false;
      while (
        pages < EXECUTION_LIMITS.maxProgressReplayPages &&
        !stopOperation
      ) {
        if (isAborted(signal)) {
          throw new ExecutionError("cancelled", "recovery was cancelled");
        }
        const request: ExecutionProgressReplayRequest = {
          operationId,
          limit: EXECUTION_LIMITS.maxProgressReplayPageSize,
          ...(cursor === undefined ? { afterSequence } : { cursor }),
        };
        let raw: unknown;
        try {
          raw = await port.readOperationProgress(request, signal);
        } catch (error) {
          if (isAborted(signal)) {
            throw new ExecutionError("cancelled", "recovery was cancelled");
          }
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_failed",
            message: `operation ${operationId}: ${errorMessage(error)}`,
          });
          break;
        }
        let result: ExecutionProgressReplay;
        try {
          result = validateExecutionProgressReplay(raw, operationId);
        } catch (error) {
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_invalid",
            message: `operation ${operationId}: ${errorMessage(error)}`,
          });
          break;
        }
        if (result.kind !== "page") {
          report.issues.push({
            executionId: record.executionId,
            code:
              result.kind === "unknown_operation"
                ? "progress_replay_unknown_operation"
                : result.kind === "unavailable"
                  ? "progress_replay_unavailable"
                  : result.kind === "invalid_cursor"
                    ? "progress_replay_invalid_cursor"
                    : result.kind === "invalid_request"
                      ? "progress_replay_invalid_request"
                      : "progress_replay_unsupported",
            message: `operation ${operationId}: ${result.reason}`,
          });
          break;
        }
        const page = result.page;
        if (
          expectedEnvironment !== undefined &&
          page.environmentRevision !== expectedEnvironment
        ) {
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_environment_mismatch",
            message: `operation ${operationId}: admission environment ${expectedEnvironment} differs from replay ${page.environmentRevision}`,
          });
          break;
        }
        replayedAny = true;
        if (page.retentionGap && page.events.length === 0) {
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_retention_gap",
            message: `operation ${operationId}: retained history starts at ${page.firstRetainedSequence ?? "unknown"} and no retained event exists to attach the gap`,
          });
        }
        const retentionGaps =
          page.retentionGap &&
          page.firstRetainedSequence !== null &&
          afterSequence < page.firstRetainedSequence - 1
            ? [
                {
                  fromSequence: afterSequence + 1,
                  toSequence: page.firstRetainedSequence - 1,
                },
              ]
            : undefined;
        for (const [eventIndex, event] of page.events.entries()) {
          if (
            events >= EXECUTION_LIMITS.maxProgressReplayEvents ||
            totalEvents >= EXECUTION_LIMITS.maxProgressReplayEvents
          ) {
            break;
          }
          events += 1;
          totalEvents += 1;
          const eventId = `progress:${record.executionId}:${event.eventId}`;
          if (eventId.length > EXECUTION_LIMITS.maxIdLength) {
            report.issues.push({
              executionId: record.executionId,
              code: "progress_replay_invalid",
              message: `operation ${operationId}: composed event id exceeds ${EXECUTION_LIMITS.maxIdLength} characters`,
            });
            stopOperation = true;
            break;
          }
          let outcome: ExecutionProgressIngressOutcome;
          try {
            outcome = await applyProgressWithRetry({
            eventId,
            executionId: record.executionId,
            revision: 0,
            occurredAt: event.occurredAt,
            type: "progress",
            summary: event.summary,
            progress: {
              eventId,
              occurredAt: event.occurredAt,
              operationId,
              callId,
              path,
              operationSequence: event.sequence,
              environmentRevision: event.environmentRevision,
              ...(eventIndex !== 0 || retentionGaps === undefined
                ? {}
                : { gaps: retentionGaps }),
              ...(event.stage === undefined ? {} : { stage: event.stage }),
              ...(event.fraction === undefined
                ? {}
                : { fraction: event.fraction }),
              summary: event.summary,
            },
            });
          } catch (error) {
            // Invalid replay data is the adapter's fault; a journal/binding
            // failure is infrastructure and must stay diagnosable as such.
            const invalidData =
              error instanceof ExecutionError && error.code === "invalid_input";
            report.issues.push({
              executionId: record.executionId,
              code: invalidData
                ? "progress_replay_invalid"
                : "progress_replay_failed",
              message: `operation ${operationId}: ${errorMessage(error)}`,
            });
            stopOperation = true;
            break;
          }
          if (outcome.kind === "persisted") appended += 1;
        }
        pages += 1;
        afterSequence =
          page.events[page.events.length - 1]?.sequence ?? afterSequence;
        lastPageHadMore = page.hasMore && page.nextCursor !== null;
        if (!page.hasMore || page.nextCursor === null) break;
        cursor = page.nextCursor;
        if (pages >= EXECUTION_LIMITS.maxProgressReplayPages) {
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_bounded",
            message: `operation ${operationId}: replay stopped after ${pages} pages; more progress remains for a later recovery`,
          });
          break;
        }
      }
      if (
        events >= EXECUTION_LIMITS.maxProgressReplayEvents &&
        lastPageHadMore
      ) {
        report.issues.push({
          executionId: record.executionId,
          code: "progress_replay_bounded",
          message: `operation ${operationId}: replay stopped after ${events} events; more progress remains for a later recovery`,
        });
      }
      if (totalEvents >= EXECUTION_LIMITS.maxProgressReplayEvents) {
        if (
          lastPageHadMore ||
          operationIndex < operations.length - 1
        ) {
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_bounded",
            message: `replay stopped after ${totalEvents} events across operations; more progress remains for a later recovery`,
          });
        }
        break;
      }
    }
    if (replayedAny) {
      report.progressReplayed = (report.progressReplayed ?? 0) + 1;
    }
    if (appended > 0) {
      report.progressEvents = (report.progressEvents ?? 0) + appended;
    }
    const latest = await journal.get(record.executionId);
    return latest ?? record;
  };

  const recover = async (
    rawInput: unknown,
    signal?: AbortSignal
  ): Promise<ExecutionRecoveryReport> => {
    assertRunning();
    if (isAborted(signal)) {
      throw new ExecutionError(
        "cancelled",
        "recovery was cancelled"
      );
    }
    if (!isRecord(rawInput)) {
      throw invalidExecutionInput(
        "execution recovery input must be an object"
      );
    }
    if (
      rawInput.sessionId !== undefined &&
      (typeof rawInput.sessionId !== "string" ||
        rawInput.sessionId.length === 0)
    ) {
      throw invalidExecutionInput(
        "execution recovery sessionId must be a non-empty string"
      );
    }
    if (
      rawInput.cursor !== undefined &&
      typeof rawInput.cursor !== "string"
    ) {
      throw invalidExecutionInput(
        "execution recovery cursor must be a string"
      );
    }
    const limit = rawInput.limit ?? 50;
    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100
    ) {
      throw invalidExecutionInput(
        "execution recovery limit must be an integer between 1 and 100"
      );
    }

    const page = await journal.listPending({
      limit,
      ...(rawInput.sessionId === undefined
        ? {}
        : { sessionId: rawInput.sessionId }),
      ...(rawInput.cursor === undefined
        ? {}
        : { cursor: rawInput.cursor }),
    });

    const report: ExecutionRecoveryReport = {
      checked: 0,
      reconciled: 0,
      unknown: 0,
      pendingRefSync: 0,
      pendingDelivery: 0,
      issues: [],
    };

    for (const listed of page.records) {
      if (isAborted(signal)) {
        throw new ExecutionError(
          "cancelled",
          "recovery was cancelled"
        );
      }
      report.checked += 1;
      if (
        listed.binding.portId !== binding.portId ||
        listed.binding.scopeId !== binding.scopeId
      ) {
        report.issues.push({
          executionId: listed.executionId,
          code: "binding_mismatch",
          message: "execution belongs to another binding",
        });
        continue;
      }

      let record = listed;

      if (record.phase === "prepared") {
        report.issues.push({
          executionId: record.executionId,
          code: "prepared_not_dispatched",
          message:
            "prepared execution was never dispatched; it requires new authorization",
        });
        continue;
      }

      if (
        record.lastKnown === undefined ||
        !isExecutionSnapshotSettled(record.lastKnown)
      ) {
        try {
          const reply = validateExternalStatusReply(
            await port.getStatus(record.executionId, signal),
            record.executionId
          );
          if (reply.kind === "known") {
            let applied: Awaited<ReturnType<typeof applySnapshot>> | undefined;
            for (
              let attempt = 0;
              attempt < EXECUTION_LIMITS.maxCasRetries;
              attempt += 1
            ) {
              try {
                applied = await applySnapshot(
                  record.executionId,
                  reply.snapshot
                );
                break;
              } catch (error) {
                if (
                  !isExecutionError(error) ||
                  error.code !== "stale_snapshot" ||
                  attempt === EXECUTION_LIMITS.maxCasRetries - 1
                ) {
                  throw error;
                }
              }
            }
            if (applied === undefined) {
              throw new ExecutionError(
                "stale_snapshot",
                `status reconciliation for ${record.executionId} kept conflicting`
              );
            }
            if (!isKnownSnapshot(reply.snapshot)) {
              report.unknown += 1;
            } else {
              const matches =
                applied.snapshot.status === reply.snapshot.status &&
                applied.snapshot.revision ===
                  reply.snapshot.revision;
              if (matches) {
                report.reconciled += 1;
              } else {
                report.issues.push({
                  executionId: record.executionId,
                  code: "reconciliation_conflict",
                  message: `Port reported ${reply.snapshot.status} at revision ${
                    reply.snapshot.revision ?? "unknown"
                  }, but the record kept ${applied.snapshot.status} at revision ${
                    applied.snapshot.revision ?? "unknown"
                  }`,
                });
              }
            }
            const latest = await journal.get(record.executionId);
            if (latest !== null) {
              record = latest;
            }
          } else {
            report.unknown += 1;
          }
        } catch (error) {
          report.issues.push({
            executionId: record.executionId,
            code: "status_query_failed",
            message: errorMessage(error),
          });
        }
      }

      // Terminal-first: only a still-open execution may replay progress.
      // The status reconciliation above is authoritative.
      if (
        record.lastKnown === undefined ||
        !isExecutionSnapshotSettled(record.lastKnown)
      ) {
        try {
          record = await reconcileProgressReplay(record, report, signal);
        } catch (error) {
          if (isAborted(signal)) {
            throw new ExecutionError("cancelled", "recovery was cancelled");
          }
          report.issues.push({
            executionId: record.executionId,
            code: "progress_replay_failed",
            message: errorMessage(error),
          });
          // Events persisted before the failure must still be visible to the
          // notice/ref stages below.
          record = (await journal.get(record.executionId)) ?? record;
        }
      }

      try {
        record = await ensureTerminalNotice(record);
      } catch (error) {
        report.issues.push({
          executionId: record.executionId,
          code: "notice_repair_failed",
          message: errorMessage(error),
        });
      }

      if (
        record.refSync === "pending" &&
        record.lastKnown !== undefined &&
        isProjectableSnapshot(record.lastKnown)
      ) {
        try {
          const projected = await projectRef(record, record.lastKnown);
          record = projected.record;
        } catch (error) {
          report.issues.push({
            executionId: record.executionId,
            code: "ref_projection_failed",
            message: errorMessage(error),
          });
        }
      }
      if (record.refSync === "pending") {
        report.pendingRefSync += 1;
      }
      report.pendingDelivery += record.notifications.filter(
        (entry) => entry.stage !== "settled"
      ).length;
    }

    // Legacy refs are session-wide, not paged; scan them once on the first
    // page so later pages do not duplicate issues or repeat port queries.
    if (rawInput.cursor === undefined) {
      const listOpenRefs = sessions.listOpenExecutionRefs;
      if (listOpenRefs === undefined) {
        if (rawInput.sessionId !== undefined) {
          report.issues.push({
            code: "legacy_ref_scan_unavailable",
            message:
              "listOpenExecutionRefs is not wired; legacy refs were not scanned",
          });
        }
      } else {
        if (rawInput.sessionId === undefined) {
          report.issues.push({
            code: "legacy_ref_scan_skipped",
            message:
              "legacy ref scanning requires a sessionId",
          });
        } else {
          try {
            const refs = await listOpenRefs(rawInput.sessionId);
            for (const ref of refs) {
              const existing = await journal.get(
                ref.externalExecutionId
              );
              if (existing === null) {
                let detail = "";
                try {
                  const reply = validateExternalStatusReply(
                    await port.getStatus(
                      ref.externalExecutionId,
                      signal
                    ),
                    ref.externalExecutionId
                  );
                  detail =
                    reply.kind === "known"
                      ? `Port reports ${reply.snapshot.status}`
                      : "Port reports unknown";
                } catch (error) {
                  detail = `Port query failed: ${errorMessage(error)}`;
                }
                report.issues.push({
                  executionId: ref.externalExecutionId,
                  code: "legacy_execution_ref",
                  message: `P1 open ref (${ref.status}) has no Journal record; ${detail}; no legacy identity is fabricated`,
                });
              }
            }
          } catch (error) {
            report.issues.push({
              code: "legacy_ref_scan_failed",
              message: errorMessage(error),
            });
          }
        }
      }
    }

    return {
      ...report,
      ...(page.nextCursor === undefined
        ? {}
        : { nextCursor: page.nextCursor }),
    };
  };

  return {
    start,
    getStatus,
    getProgress,
    cancel,
    list,
    recover,
    getProgressIngressShutdown: () => lastIngressShutdown,
    async shutdown() {
      if (shutDown) {
        return;
      }
      shutDown = true;
      unsubscribe();
      // The ingress drains accepted work within its bound; undrained events
      // are counted as explicit drops rather than silently kept in memory.
      const result = await ingress.shutdown();
      lastIngressShutdown = result;
      try {
        options.onProgressIngressShutdown?.(result);
      } catch {
        // An observer must not change shutdown semantics.
      }
    },
  };
}
