import { invalidExecutionInput } from "@ludensagent/core/execution/errors.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import type {
  ExecutionControlRecord,
  NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";
import {
  isExecutionClosed,
  isSettledUnknownSnapshot,
} from "@ludensagent/core/execution/types.ts";
import { isNonEmptyString, isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

const PAGE_LIMIT = 100;
const MAX_PAGES = 10;

export interface ExecutionCloseInspection {
  canClose: boolean;
  activeExecutionIds: readonly string[];
  issues: readonly string[];
}

export interface ExecutionCloseInspectOptions {
  /**
   * When true, terminal notices whose observation is already persisted and
   * that only wait for a wakeup (`pending_wakeup`) are ignored on confirmed
   * closed, synced records. Used as a read-only preflight before settling
   * those wakeups during Session close.
   */
  readonly ignoreClosingWakeups?: boolean;
}

/**
 * True for a persisted terminal or settled-unknown notice that only awaits a
 * wakeup that cannot fire once the Session closes. Unsettled notices and
 * `pending_observation` notices never match.
 */
export function isClosingWakeupNotice(
  entry: NoticeDeliveryRecord,
  record?: ExecutionControlRecord
): boolean {
  if (entry.stage !== "pending_wakeup") {
    return false;
  }
  if (
    entry.notice.type === "completed" ||
    entry.notice.type === "failed" ||
    entry.notice.type === "cancelled"
  ) {
    return true;
  }
  return (
    entry.notice.type === "important_event" &&
    record !== undefined &&
    isSettledUnknownSnapshot(record.lastKnown)
  );
}

/**
 * Read-only Session-close guard. It reports executions that are not safe to
 * close: unconfirmed terminal states, dispatching/uncertain records that never
 * reached P1, pending Ref projections, and terminal notices that have not
 * settled. It never cancels, resolves, or rewrites an execution.
 */
export interface ExecutionCloseGuard {
  inspect(
    sessionId: SessionId,
    options?: ExecutionCloseInspectOptions
  ): Promise<ExecutionCloseInspection>;
}

function blocksClose(
  record: ExecutionControlRecord,
  ignoreClosingWakeups: boolean
): boolean {
  if (!isExecutionClosed(record) || record.refSync === "pending") {
    return true;
  }
  return record.notifications.some(
    (entry) =>
      entry.stage !== "settled" &&
      !(ignoreClosingWakeups && isClosingWakeupNotice(entry, record))
  );
}

export function createExecutionCloseGuard(deps: {
  journal: Pick<ExecutionJournal, "listPending">;
}): ExecutionCloseGuard {
  if (
    !isRecord(deps) ||
    !isRecord(deps.journal) ||
    typeof deps.journal.listPending !== "function"
  ) {
    throw invalidExecutionInput(
      "execution close guard journal must provide listPending"
    );
  }
  const journal = deps.journal;

  return {
    async inspect(sessionId, options) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidExecutionInput(
          "execution close guard sessionId must be a non-empty string"
        );
      }
      const ignoreClosingWakeups = options?.ignoreClosingWakeups === true;
      const active: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const page = await journal.listPending({
          sessionId,
          limit: PAGE_LIMIT,
          ...(cursor === undefined ? {} : { cursor }),
        });
        for (const record of page.records) {
          if (blocksClose(record, ignoreClosingWakeups)) {
            active.push(record.executionId);
          }
        }
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor !== undefined && pages < MAX_PAGES);

      const incomplete = cursor !== undefined;
      return {
        canClose: active.length === 0 && !incomplete,
        activeExecutionIds: active,
        issues: incomplete
          ? [
              "close guard page limit reached; more executions may be active",
            ]
          : [],
      };
    },
  };
}
