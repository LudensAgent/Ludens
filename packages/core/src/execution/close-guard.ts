import { invalidExecutionInput } from "@ludens/core/execution/errors.ts";
import type { ExecutionJournal } from "@ludens/core/execution/journal.ts";
import type { ExecutionControlRecord } from "@ludens/core/execution/types.ts";
import { isExecutionTerminalStatus } from "@ludens/core/execution/types.ts";
import { isNonEmptyString, isRecord } from "@ludens/core/protocol/guards.ts";
import type { SessionId } from "@ludens/core/protocol/ids.ts";

const PAGE_LIMIT = 100;
const MAX_PAGES = 10;

export interface ExecutionCloseInspection {
  canClose: boolean;
  activeExecutionIds: readonly string[];
  issues: readonly string[];
}

/**
 * Read-only Session-close guard. It reports executions that are not safe to
 * close: unconfirmed terminal states, dispatching/uncertain records that never
 * reached P1, pending Ref projections, and terminal notices that have not
 * settled. It never cancels, resolves, or rewrites an execution.
 */
export interface ExecutionCloseGuard {
  inspect(sessionId: SessionId): Promise<ExecutionCloseInspection>;
}

function blocksClose(record: ExecutionControlRecord): boolean {
  if (record.phase === "rejected") {
    return false;
  }
  const terminal =
    record.lastKnown !== undefined &&
    isExecutionTerminalStatus(record.lastKnown.status);
  if (!terminal) {
    return true;
  }
  if (record.refSync === "pending") {
    return true;
  }
  return record.notifications.some(
    (entry) => entry.stage !== "settled"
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
    async inspect(sessionId) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidExecutionInput(
          "execution close guard sessionId must be a non-empty string"
        );
      }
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
          if (blocksClose(record)) {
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
