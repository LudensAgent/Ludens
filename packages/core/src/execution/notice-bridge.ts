import { isClosingWakeupNotice } from "@ludensagent/core/execution/close-guard.ts";
import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import type { ExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import {
  formatResultReportHint,
  trimRedundantExecutionPrefix,
} from "@ludensagent/core/execution/tool-handler.ts";
import {
  isExecutionClosed,
  isExecutionTerminalStatus,
  isSettledUnknownSnapshot,
  type ExecutionControlRecord,
  type ExecutionNotice,
  type ExecutionNoticeDeliveryResult,
  type ExecutionNoticeSink,
  type ExecutionNoticeWakeupState,
  type NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import { isEventError } from "@ludensagent/core/events/errors.ts";
import type {
  EventDecision,
  MindEvent,
  MindEventContext,
  WakeupResult,
} from "@ludensagent/core/events/types.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import type {
  MessageId,
  SessionId,
} from "@ludensagent/core/protocol/ids.ts";

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

export interface ExecutionNoticeBridgeOptions {
  journal: Pick<ExecutionJournal, "get" | "compareAndSet">;
  barrier: ExecutionReceiptBarrier;

  events: Pick<
    EventManager,
    "publish" | "process" | "evaluate" | "wakeup"
  >;

  /** Composition facts for P5; the bridge never derives Agent state. */
  context: (
    sessionId: SessionId,
    now: number
  ) => MindEventContext | Promise<MindEventContext>;

  clock?: () => number;
  maxAttempts?: number;
  backoffMs?: number;

  /**
   * Optional event mapping hook. It may enrich the P5 Observation with
   * bounded domain facts but cannot change delivery state or the execution.
   */
  eventForNotice?: (notice: ExecutionNotice) => MindEvent | Promise<MindEvent>;

  /**
   * Optional result-reading tool name (e.g. `skill__result`) appended to
   * terminal notice summaries when `notice.resultRefs` is non-empty.
   */
  resultToolName?: string;
}

const MAX_EVENT_SUMMARY_CHARS = 2_000;

function boundedSummary(
  value: string,
  maxChars = MAX_EVENT_SUMMARY_CHARS
): string {
  return value.length <= maxChars
    ? value
    : `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

function eventFromNotice(
  notice: ExecutionNotice,
  resultToolName?: string
): MindEvent {
  const revision =
    notice.revision === undefined ? "" : ` revision ${notice.revision}`;
  const isTerminal =
    notice.type === "completed" ||
    notice.type === "failed" ||
    notice.type === "cancelled";
  const resultHint =
    isTerminal && notice.resultRefs.length > 0
      ? formatResultReportHint(notice.executionId, resultToolName)
      : "";
  const bodyMax = Math.max(0, MAX_EVENT_SUMMARY_CHARS - resultHint.length);
  const summary = trimRedundantExecutionPrefix(
    notice.executionId,
    notice.type,
    notice.summary
  );
  const headline = `Execution ${notice.executionId} ${notice.type}${revision}`;
  const body = boundedSummary(
    summary.length === 0 ? headline : `${headline}: ${summary}`,
    bodyMax
  );
  return {
    id: notice.id,
    sessionId: notice.origin.sessionId,
    source: "execution",
    category: "execution",
    type: `execution_${notice.type}`,
    urgency: "normal",
    summary: boundedSummary(`${body}${resultHint}`),
    payload: {
      executionId: notice.executionId,
      ...(notice.revision === undefined
        ? {}
        : { revision: notice.revision }),
      resultRefs: [...notice.resultRefs],
    },
    createdAt: notice.occurredAt,
    evidence: { source: "game_event" },
    handlingHint: "fast_wakeup",
  };
}

function settledWakeup(
  delivery: NoticeDeliveryRecord
): ExecutionNoticeWakeupState {
  if (delivery.turnId !== undefined && delivery.runId !== undefined) {
    return {
      state: "started",
      turnId: delivery.turnId,
      runId: delivery.runId,
    };
  }
  return {
    state: "not_required",
    reason:
      delivery.settledReason ??
      delivery.lastError ??
      "delivery is already settled",
  };
}

function isRetryable(error: unknown): boolean {
  if (isEventError(error)) {
    return (
      error.code !== "session_not_found" &&
      error.code !== "session_not_active" &&
      error.code !== "invalid_input"
    );
  }
  if (error instanceof SessionError) {
    return (
      error.code !== "session_closed" &&
      error.code !== "session_not_found" &&
      error.code !== "invalid_input"
    );
  }
  if (error instanceof ExecutionError) {
    return error.code !== "invalid_input";
  }
  return true;
}

/**
 * Delivers persisted execution notices through P5.
 *
 * The bridge only reports facts: it never selects a goal, changes an
 * execution, or consumes an execution notice on the Agent's behalf. Delivery
 * state lives in the execution Journal, so retries resume at the recorded
 * stage.
 */
export function createExecutionNoticeBridge(
  options: ExecutionNoticeBridgeOptions
): ExecutionNoticeSink {
  if (!isRecord(options)) {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge options must be an object"
    );
  }
  if (
    !isRecord(options.journal) ||
    typeof options.journal.get !== "function" ||
    typeof options.journal.compareAndSet !== "function"
  ) {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge journal must provide get and compareAndSet"
    );
  }
  if (
    !isRecord(options.barrier) ||
    typeof options.barrier.inspect !== "function"
  ) {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge barrier must provide inspect"
    );
  }
  if (
    options.barrier.findObservationMessageIds !== undefined &&
    typeof options.barrier.findObservationMessageIds !== "function"
  ) {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge barrier.findObservationMessageIds must be a function"
    );
  }
  if (
    !isRecord(options.events) ||
    typeof options.events.publish !== "function" ||
    typeof options.events.process !== "function" ||
    typeof options.events.evaluate !== "function" ||
    typeof options.events.wakeup !== "function"
  ) {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge events must provide publish, process, evaluate, and wakeup"
    );
  }
  if (
    options.eventForNotice !== undefined &&
    typeof options.eventForNotice !== "function"
  ) {
    throw new ExecutionError(
      "invalid_input",
      "eventForNotice must be a function"
    );
  }
  if (typeof options.context !== "function") {
    throw new ExecutionError(
      "invalid_input",
      "execution notice bridge context must be a function"
    );
  }

  const journal = options.journal;
  const barrier = options.barrier;
  const events = options.events;
  const contextFor = options.context;
  const clock = options.clock ?? (() => Date.now());
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;

  type PersistOutcome =
    | { kind: "updated"; record: NoticeDeliveryRecord }
    | { kind: "missing" }
    | { kind: "contended" };

  const persist = async (
    executionId: string,
    noticeId: string,
    patch: Partial<NoticeDeliveryRecord>
  ): Promise<PersistOutcome> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await journal.get(executionId);
      if (current === null) {
        return { kind: "missing" };
      }
      const index = current.notifications.findIndex(
        (entry) => entry.notice.id === noticeId
      );
      if (index < 0) {
        return { kind: "missing" };
      }
      const notifications = [...current.notifications];
      notifications[index] = {
        ...notifications[index],
        ...patch,
      };
      const next = {
        ...current,
        version: current.version + 1,
        updatedAt: clock(),
        notifications,
      };
      try {
        await journal.compareAndSet(next, current.version);
        return { kind: "updated", record: notifications[index] };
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
    return { kind: "contended" };
  };

  const nextAttemptAt = (attempts: number, now: number): number =>
    now +
    Math.min(backoffMs * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);

  const pendingResult = (
    delivery: NoticeDeliveryRecord,
    reason: string,
    retryable: boolean
  ): ExecutionNoticeDeliveryResult => ({
    stage: "pending",
    reason:
      delivery.attempts >= maxAttempts
        ? `delivery attempts exhausted after ${delivery.attempts}: ${reason}`
        : reason,
    retryable: retryable && delivery.attempts < maxAttempts,
  });

  const markPending = async (
    delivery: NoticeDeliveryRecord,
    patch: Partial<NoticeDeliveryRecord>,
    reason: string,
    retryable: boolean,
    options?: { readonly deferred?: boolean }
  ): Promise<ExecutionNoticeDeliveryResult> => {
    const now = clock();
    const isDeferred = options?.deferred === true;
    // Active-run deferrals still record attempt progression for observability,
    // but never cross `maxAttempts` into permanent abandonment while a Run is
    // legitimately busy.
    const attempts = isDeferred
      ? Math.min(delivery.attempts + 1, Math.max(0, maxAttempts - 1))
      : delivery.attempts + 1;
    const retryAt = isDeferred ? now + backoffMs : nextAttemptAt(attempts, now);
    const updated = await persist(
      delivery.notice.executionId,
      delivery.notice.id,
      {
        ...patch,
        attempts,
        lastError: reason,
        nextAttemptAt: retryAt,
      }
    );
    if (updated.kind === "missing") {
      return {
        stage: "pending",
        reason: "notice delivery record is unavailable",
        retryable: false,
      };
    }
    if (updated.kind === "contended") {
      return {
        stage: "pending",
        reason: "notice delivery record update was contended",
        retryable: true,
      };
    }
    return pendingResult(updated.record, reason, retryable);
  };

  const markWakeupPending = async (
    delivery: NoticeDeliveryRecord,
    observationMessageIds: readonly string[] | undefined,
    reason: string
  ): Promise<ExecutionNoticeDeliveryResult> => {
    const now = clock();
    const attempts = delivery.attempts + 1;
    const updated = await persist(
      delivery.notice.executionId,
      delivery.notice.id,
      {
        stage: "pending_wakeup",
        observationMessageIds,
        attempts,
        lastError: reason,
        nextAttemptAt: nextAttemptAt(attempts, now),
      }
    );
    if (updated.kind === "missing") {
      return {
        stage: "pending",
        reason: "notice delivery record is unavailable",
        retryable: false,
      };
    }
    if (updated.kind === "contended") {
      return {
        stage: "pending",
        reason: "notice delivery record update was contended",
        retryable: true,
      };
    }
    return observedResult(updated.record, { state: "pending", reason });
  };

  const observedResult = (
    delivery: NoticeDeliveryRecord,
    wakeup: ExecutionNoticeWakeupState
  ): ExecutionNoticeDeliveryResult => ({
    stage: "observed",
    observationMessageIds: delivery.observationMessageIds ?? [],
    wakeup,
  });

  const settle = async (
    delivery: NoticeDeliveryRecord,
    patch: Partial<NoticeDeliveryRecord>,
    wakeup: ExecutionNoticeWakeupState
  ): Promise<ExecutionNoticeDeliveryResult> => {
    const updated = await persist(
      delivery.notice.executionId,
      delivery.notice.id,
      {
        ...patch,
        stage: "settled",
        attempts: delivery.attempts + 1,
        lastError: undefined,
        nextAttemptAt: undefined,
        settledReason:
          wakeup.state === "not_required" ? wakeup.reason : undefined,
      }
    );
    if (updated.kind === "missing") {
      return {
        stage: "pending",
        reason: "notice delivery record is unavailable",
        retryable: false,
      };
    }
    if (updated.kind === "contended") {
      return {
        stage: "pending",
        reason: "notice delivery record update was contended",
        retryable: true,
      };
    }
    return observedResult(updated.record, wakeup);
  };

  const wakeupState = (
    result: WakeupResult | undefined
  ): ExecutionNoticeWakeupState => {
    if (
      result?.started === true &&
      result.turnId !== undefined &&
      result.runId !== undefined
    ) {
      return {
        state: "started",
        turnId: result.turnId,
        runId: result.runId,
      };
    }
    if (result?.started === true) {
      return {
        state: "pending",
        reason: "wakeup started without a traceable turn and run",
      };
    }
    return {
      state: "pending",
      reason: result?.reason ?? "wakeup did not start a run",
    };
  };

  const eventFor = async (notice: ExecutionNotice): Promise<MindEvent> => {
    const event =
      options.eventForNotice === undefined
        ? eventFromNotice(notice, options.resultToolName)
        : await options.eventForNotice(notice);
    if (
      event.id !== notice.id ||
      event.sessionId !== notice.origin.sessionId
    ) {
      throw new ExecutionError(
        "invalid_input",
        "eventForNotice must preserve the notice id and session"
      );
    }
    return event;
  };

  const supersededByTerminal = (
    currentRecord: ExecutionControlRecord | null,
    notice: ExecutionNotice
  ): boolean =>
    currentRecord !== null &&
    isExecutionClosed(currentRecord) &&
    currentRecord.notifications.some(
      (entry) =>
        entry.notice.type !== "important_event" &&
        entry.notice.revision !== undefined &&
        (notice.revision === undefined ||
          entry.notice.revision > notice.revision)
    );

  const retryWakeup = async (
    delivery: NoticeDeliveryRecord,
    signal: AbortSignal | undefined
  ): Promise<ExecutionNoticeDeliveryResult> => {
    const notice = delivery.notice;
    const sessionId = notice.origin.sessionId;
    if (notice.type === "important_event") {
      const currentRecord = await journal.get(notice.executionId);
      if (supersededByTerminal(currentRecord, notice)) {
        return settle(
          delivery,
          { observationMessageIds: delivery.observationMessageIds },
          {
            state: "not_required",
            reason:
              "a newer terminal notice already supersedes this progress notice",
          }
        );
      }
    }
    let event: MindEvent;
    try {
      event = await eventFor(notice);
    } catch (error) {
      return markWakeupPending(
        delivery,
        delivery.observationMessageIds,
        errorMessage(error)
      );
    }
    const now = clock();

    let decision: EventDecision;
    try {
      decision = await events.evaluate(
        [event],
        await contextFor(sessionId, now)
      );
    } catch (error) {
      return markWakeupPending(
        delivery,
        delivery.observationMessageIds,
        errorMessage(error)
      );
    }
    if (!decision.wakeup) {
      return settle(
        delivery,
        {
          observationMessageIds: delivery.observationMessageIds,
        },
        { state: "not_required", reason: decision.reason }
      );
    }

    let wake: WakeupResult;
    try {
      wake = await events.wakeup(sessionId, [event], decision, signal);
    } catch (error) {
      return markWakeupPending(
        delivery,
        delivery.observationMessageIds,
        errorMessage(error)
      );
    }

    const state = wakeupState(wake);
    if (state.state !== "started") {
      return markWakeupPending(
        delivery,
        delivery.observationMessageIds,
        state.reason
      );
    }
    return settle(
      delivery,
      {
        observationMessageIds: delivery.observationMessageIds,
        turnId: state.turnId,
        runId: state.runId,
      },
      state
    );
  };

  const observe = async (
    delivery: NoticeDeliveryRecord,
    signal: AbortSignal | undefined
  ): Promise<ExecutionNoticeDeliveryResult> => {
    const notice = delivery.notice;
    const sessionId = notice.origin.sessionId;

    const inspection = await barrier.inspect(notice.origin);
    if (inspection.state !== "settled") {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        inspection.state === "pending"
          ? "the original tool batch is not fully paired"
          : inspection.reason,
        inspection.state === "pending"
      );
    }

    if (
      inspection.receiptStatus !== undefined &&
      inspection.receiptStatus === notice.type &&
      inspection.externalExecutionId === notice.executionId
    ) {
      return settle(
        delivery,
        { observationMessageIds: [] },
        {
          state: "not_required",
          reason:
            "the terminal fact was already returned in the tool result",
        }
      );
    }

    if (notice.type === "important_event") {
      if (
        inspection.receiptStatus !== undefined &&
        isExecutionTerminalStatus(inspection.receiptStatus) &&
        inspection.externalExecutionId === notice.executionId
      ) {
        return settle(
          delivery,
          { observationMessageIds: [] },
          {
            state: "not_required",
            reason:
              "the execution already settled in the tool result before this progress notice was delivered",
          }
        );
      }
      const currentRecord = await journal.get(notice.executionId);
      if (supersededByTerminal(currentRecord, notice)) {
        return settle(
          delivery,
          { observationMessageIds: [] },
          {
            state: "not_required",
            reason:
              "a newer terminal notice already supersedes this progress notice",
          }
        );
      }
      if (
        inspection.receiptUnknownOutcome === true &&
        inspection.externalExecutionId === notice.executionId &&
        currentRecord !== null &&
        (isSettledUnknownSnapshot(currentRecord.lastKnown) ||
          (!isExecutionClosed(currentRecord) &&
            currentRecord.knowledge === "unknown" &&
            currentRecord.lastIssue?.code === "unknown_status"))
      ) {
        return settle(
          delivery,
          { observationMessageIds: [] },
          {
            state: "not_required",
            reason:
              "the unknown execution outcome was already returned in the tool result",
          }
        );
      }
    }

    let event: MindEvent;
    try {
      event = await eventFor(notice);
    } catch (error) {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        errorMessage(error),
        isRetryable(error)
      );
    }
    let duplicatePublish = false;
    try {
      const published = await events.publish(event);
      duplicatePublish = published.duplicate;
      if (!published.accepted && !published.duplicate) {
        return markPending(
          delivery,
          { stage: "pending_observation" },
          "the event queue did not accept the notice",
          true
        );
      }
    } catch (error) {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        errorMessage(error),
        isRetryable(error)
      );
    }

    let processed;
    try {
      processed = await events.process(
        sessionId,
        await contextFor(sessionId, clock()),
        signal,
        async () => contextFor(sessionId, clock())
      );
    } catch (error) {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        errorMessage(error),
        isRetryable(error)
      );
    }

    const findPersistedObservationIds = async (): Promise<
      readonly MessageId[] | undefined
    > => {
      if (barrier.findObservationMessageIds === undefined) {
        return undefined;
      }
      try {
        const persisted = await barrier.findObservationMessageIds(
          sessionId,
          notice.id
        );
        return persisted.length > 0 ? persisted : undefined;
      } catch {
        return undefined;
      }
    };

    if (processed.decision === null) {
      const known = delivery.observationMessageIds;
      const confirmed =
        duplicatePublish && known !== undefined && known.length > 0
          ? known
          : await findPersistedObservationIds();
      if (confirmed !== undefined) {
        return settle(
          delivery,
          { observationMessageIds: confirmed },
          {
            state: "not_required",
            reason: "the queued notice was already consumed",
          }
        );
      }
      return markPending(
        delivery,
        { stage: "pending_observation" },
        duplicatePublish
          ? "the notice event was already consumed but its observation is unconfirmed"
          : "P5 returned no decision for the queued notice",
        true
      );
    }
    if (!processed.consumed) {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        processed.deferred
          ? processed.decision.reason
          : "P5 did not consume the notice",
        true,
        { deferred: processed.deferred }
      );
    }
    if (!processed.events.some((item) => item.id === notice.id)) {
      const confirmed = await findPersistedObservationIds();
      if (confirmed !== undefined) {
        return settle(
          delivery,
          { observationMessageIds: confirmed },
          {
            state: "not_required",
            reason: "the queued notice was already consumed",
          }
        );
      }
      return markPending(
        delivery,
        { stage: "pending_observation" },
        "the notice is still queued behind other events",
        true
      );
    }

    const observationMessageIds = processed.observations
      .filter(
        (message) =>
          message.metadata?.contextRefs?.includes(notice.id) === true
      )
      .map((message) => message.id);
    if (!processed.decision.wakeup) {
      return settle(
        delivery,
        { observationMessageIds },
        { state: "not_required", reason: processed.decision.reason }
      );
    }
    if (observationMessageIds.length === 0) {
      return markPending(
        delivery,
        { stage: "pending_observation" },
        "the notice observation was not appended",
        true
      );
    }

    const state = wakeupState(processed.wakeup);
    if (state.state === "started") {
      return settle(
        delivery,
        {
          observationMessageIds,
          turnId: state.turnId,
          runId: state.runId,
        },
        state
      );
    }
    return markWakeupPending(
      delivery,
      observationMessageIds,
      state.reason
    );
  };

  return {
    async deliver(notice, signal) {
      if (signal?.aborted === true) {
        throw new ExecutionError(
          "cancelled",
          "notice delivery was cancelled"
        );
      }
      const record = await journal.get(notice.executionId);
      if (record === null) {
        return {
          stage: "pending",
          reason: "execution record is missing",
          retryable: false,
        };
      }
      const delivery = record.notifications.find(
        (entry) => entry.notice.id === notice.id
      );
      if (delivery === undefined) {
        return {
          stage: "pending",
          reason: "notice delivery record is unavailable",
          retryable: false,
        };
      }
      if (delivery.stage === "settled") {
        return observedResult(delivery, settledWakeup(delivery));
      }
      if (delivery.attempts >= maxAttempts) {
        return {
          stage: "pending",
          reason: `delivery attempts exhausted after ${delivery.attempts}: ${
            delivery.lastError ?? "unknown"
          }`,
          retryable: false,
        };
      }
      if (delivery.stage === "pending_wakeup") {
        return retryWakeup(delivery, signal);
      }
      return observe(delivery, signal);
    },
  };
}

const CLOSE_SETTLE_PAGE_LIMIT = 100;
const CLOSE_SETTLE_MAX_PAGES = 10;
const SESSION_CLOSING_SETTLED_REASON =
  "session closing; terminal observation persisted and no wakeup required";

/**
 * Settles persisted terminal notices waiting only for a wakeup (`pending_wakeup`)
 * on executions that are already confirmed closed with no pending Ref sync.
 *
 * Unconfirmed or active executions, pending Ref syncs, and `pending_observation`
 * notices are never modified so `ExecutionCloseGuard` still blocks closing.
 */
export async function settleClosingWakeups(
  deps: {
    readonly journal: Pick<
      ExecutionJournal,
      "listPending" | "get" | "compareAndSet"
    >;
    readonly clock?: () => number;
  },
  sessionId: SessionId
): Promise<number> {
  const clock = deps.clock ?? (() => Date.now());
  let settledCount = 0;
  let cursor: string | undefined;
  let pages = 0;

  do {
    const page = await deps.journal.listPending({
      sessionId,
      limit: CLOSE_SETTLE_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const record of page.records) {
      if (
        !isExecutionClosed(record) ||
        record.refSync === "pending" ||
        !record.notifications.some((entry) =>
          isClosingWakeupNotice(entry, record)
        ) ||
        record.notifications.some(
          (entry) =>
            entry.stage !== "settled" && !isClosingWakeupNotice(entry, record)
        )
      ) {
        continue;
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await deps.journal.get(record.executionId);
        if (
          current === null ||
          !isExecutionClosed(current) ||
          current.refSync === "pending" ||
          current.notifications.some(
            (entry) =>
              entry.stage !== "settled" &&
              !isClosingWakeupNotice(entry, current)
          )
        ) {
          break;
        }
        let changed = 0;
        const notifications = current.notifications.map((entry) => {
          if (!isClosingWakeupNotice(entry, current)) {
            return entry;
          }
          changed += 1;
          return {
            ...entry,
            stage: "settled" as const,
            lastError: undefined,
            nextAttemptAt: undefined,
            settledReason: SESSION_CLOSING_SETTLED_REASON,
          };
        });
        if (changed === 0) {
          break;
        }
        try {
          await deps.journal.compareAndSet(
            {
              ...current,
              version: current.version + 1,
              updatedAt: Math.max(current.updatedAt, clock()),
              notifications,
            },
            current.version
          );
          settledCount += changed;
          break;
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
    }
    cursor = page.nextCursor;
    pages += 1;
  } while (cursor !== undefined && pages < CLOSE_SETTLE_MAX_PAGES);

  return settledCount;
}
