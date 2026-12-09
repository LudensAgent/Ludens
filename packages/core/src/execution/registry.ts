import type {
  ExecutionBinding,
  ExecutionControlRecord,
  ExecutionOrigin,
} from "@ludensagent/core/execution/types.ts";
import type { ExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { isExecutionClosed } from "@ludensagent/core/execution/types.ts";
import {
  ExecutionError,
  invalidExecutionInput,
} from "@ludensagent/core/execution/errors.ts";
import { isNonNegativeInteger } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

const MAX_REGISTRY_PAGE = 100;

export interface ExecutionRegistry {
  /** Authoritative read through the Journal, then cached. */
  get(
    executionId: string
  ): Promise<ExecutionControlRecord | null>;

  /** Active/live index lookup; terminal records may be absent until recalled. */
  findByOrigin(
    origin: ExecutionOrigin
  ): Promise<ExecutionControlRecord | null>;

  /** Authoritative idempotency lookup through the Journal. */
  findByIdempotencyKey(
    binding: ExecutionBinding,
    sessionId: SessionId,
    key: string
  ): Promise<ExecutionControlRecord | null>;

  findByResource(
    binding: ExecutionBinding,
    resourceKey: string
  ): Promise<ExecutionControlRecord[]>;

  listBySession(
    sessionId: SessionId,
    limit?: number
  ): Promise<ExecutionControlRecord[]>;

  /** Caches a committed record; rejects uncommitted or stale versions. */
  remember(record: ExecutionControlRecord): Promise<void>;

  /** Rebuilds the active index from pending Journal records. */
  rebuild(): Promise<void>;

  clear(): void;
}

function sameOrigin(
  left: ExecutionOrigin,
  right: ExecutionOrigin
): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.turnId === right.turnId &&
    left.runId === right.runId &&
    left.toolCallId === right.toolCallId
  );
}

function sameBinding(
  left: ExecutionBinding,
  right: ExecutionBinding
): boolean {
  return (
    left.portId === right.portId &&
    left.scopeId === right.scopeId
  );
}

function holdsResources(record: ExecutionControlRecord): boolean {
  return !isExecutionClosed(record);
}

function cloneRecord(
  record: ExecutionControlRecord
): ExecutionControlRecord {
  return structuredClone(record);
}

function compareRecords(
  left: ExecutionControlRecord,
  right: ExecutionControlRecord
): number {
  if (left.createdAt !== right.createdAt) {
    return left.createdAt - right.createdAt;
  }
  return left.executionId < right.executionId ? -1 : 1;
}

/**
 * Rebuildable in-memory index over a Journal. It never owns a second
 * independently mutable lifecycle state; callers persist through the Journal
 * and then remember the committed record.
 */
export function createExecutionRegistry(
  journal: ExecutionJournal
): ExecutionRegistry {
  const records = new Map<string, ExecutionControlRecord>();

  return {
    async get(executionId) {
      const record = await journal.get(executionId);
      if (record !== null) {
        records.set(record.executionId, cloneRecord(record));
      }
      return record;
    },

    async findByOrigin(origin) {
      for (const record of records.values()) {
        if (sameOrigin(record.origin, origin)) return cloneRecord(record);
      }
      return null;
    },

    async findByIdempotencyKey(binding, sessionId, key) {
      const record = await journal.findByKey(
        binding,
        sessionId,
        key
      );
      if (record !== null) {
        records.set(record.executionId, cloneRecord(record));
      }
      return record;
    },

    async findByResource(binding, resourceKey) {
      const matching: ExecutionControlRecord[] = [];
      for (const record of records.values()) {
        if (
          holdsResources(record) &&
          sameBinding(record.binding, binding) &&
          record.resourceKeys.includes(resourceKey)
        ) {
          matching.push(record);
        }
      }
      return matching.sort(compareRecords).map(cloneRecord);
    },

    async listBySession(sessionId, limit = MAX_REGISTRY_PAGE) {
      if (
        !isNonNegativeInteger(limit) ||
        limit < 1 ||
        limit > MAX_REGISTRY_PAGE
      ) {
        throw invalidExecutionInput(
          `registry limit must be between 1 and ${MAX_REGISTRY_PAGE}`
        );
      }
      const matching: ExecutionControlRecord[] = [];
      for (const record of records.values()) {
        if (record.origin.sessionId === sessionId) matching.push(record);
      }
      return matching.sort(compareRecords).slice(0, limit).map(cloneRecord);
    },

    async remember(record) {
      const stored = await journal.get(record.executionId);
      if (stored === null) {
        throw new ExecutionError(
          "execution_not_found",
          `execution ${record.executionId} is not committed`
        );
      }
      if (stored.version !== record.version) {
        throw new ExecutionError(
          "stale_snapshot",
          `execution ${record.executionId} is at version ${stored.version}`
        );
      }
      records.set(stored.executionId, stored);
    },

    async rebuild() {
      records.clear();
      let cursor: string | undefined;
      do {
        const page = await journal.listPending({
          ...(cursor === undefined ? {} : { cursor }),
          limit: MAX_REGISTRY_PAGE,
        });
        for (const record of page.records) {
          records.set(record.executionId, record);
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
    },

    clear() {
      records.clear();
    },
  };
}
