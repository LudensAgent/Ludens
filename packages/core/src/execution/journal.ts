import { createHash, randomUUID } from "node:crypto";

import { renameWithRetry } from "@ludensagent/core/fs";
import {
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";

import {
  ExecutionError,
  invalidExecutionInput,
} from "@ludensagent/core/execution/errors.ts";
import type {
  ExecutionBinding,
  ExecutionControlRecord,
  ExecutionOrigin,
  ExecutionValidity,
  ReservationResult,
} from "@ludensagent/core/execution/types.ts";
import {
  isExecutionClosed,
  isExecutionTerminalStatus,
  isSettledUnknownSnapshot,
} from "@ludensagent/core/execution/types.ts";
import {
  validateExecutionBinding,
  validateExecutionControlRecord,
  validateExecutionOrigin,
  validateExecutionStartRequest,
} from "@ludensagent/core/execution/validation.ts";
import { isNonNegativeInteger } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";

const MAX_PENDING_PAGE = 100;
const JOURNAL_FORMAT_VERSION = 1;
const DEFAULT_JOURNAL_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export interface ListPendingInput {
  sessionId?: SessionId;
  binding?: ExecutionBinding;
  cursor?: string;
  limit: number;
}

export interface ExecutionJournal {
  /** Atomically checks identity and resources, then stores a prepared record. */
  reserve(record: ExecutionControlRecord): Promise<ReservationResult>;

  /** Reads return detached records that callers can retain or modify. */
  get(
    executionId: string
  ): Promise<ExecutionControlRecord | null>;

  findByKey(
    binding: ExecutionBinding,
    sessionId: SessionId,
    key: string
  ): Promise<ExecutionControlRecord | null>;

  compareAndSet(
    record: ExecutionControlRecord,
    expectedVersion: number
  ): Promise<void>;

  listPending(input: ListPendingInput): Promise<{
    records: ExecutionControlRecord[];
    nextCursor?: string;
  }>;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(
        ([key, item]) =>
          `${JSON.stringify(key)}:${canonicalJson(item)}`
      );
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function deriveIdempotencyKey(
  origin: ExecutionOrigin
): string {
  return `origin:${sha256(
    canonicalJson(validateExecutionOrigin(origin))
  )}`;
}

export interface ExecutionFingerprintInput {
  origin: ExecutionOrigin;
  binding: ExecutionBinding;
  capability: string;
  arguments: Record<string, unknown>;
  resourceKeys?: readonly string[];
  validity?: ExecutionValidity;
}

/**
 * Fingerprint covers the full origin, binding, capability, canonical
 * arguments, resource declarations, and validity constraints.
 */
export function computeRequestFingerprint(
  input: ExecutionFingerprintInput
): string {
  const origin = validateExecutionOrigin(input.origin);
  const binding = validateExecutionBinding(input.binding);
  const start = validateExecutionStartRequest({
    ...origin,
    capability: input.capability,
    arguments: input.arguments,
    ...(input.validity === undefined
      ? {}
      : { validity: input.validity }),
    ...(input.resourceKeys === undefined
      ? {}
      : { resourceKeys: input.resourceKeys }),
  });
  return sha256(
    canonicalJson({
      origin: {
        sessionId: origin.sessionId,
        turnId: origin.turnId,
        runId: origin.runId,
        toolCallId: origin.toolCallId,
      },
      binding,
      capability: start.capability,
      arguments: start.arguments,
      resourceKeys: [...(start.resourceKeys ?? [])].sort(),
      ...(start.validity === undefined
        ? {}
        : { validity: start.validity }),
    })
  );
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

function originKey(origin: ExecutionOrigin): string {
  return JSON.stringify([origin.sessionId, origin.turnId, origin.runId, origin.toolCallId]);
}

function scopedKey(binding: ExecutionBinding, ...parts: string[]): string {
  return JSON.stringify([binding.portId, binding.scopeId, ...parts]);
}

function sameResources(
  left: readonly string[],
  right: readonly string[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every(
    (value, index) => value === sortedRight[index]
  );
}

function sameValidity(
  left: ExecutionControlRecord,
  right: ExecutionControlRecord
): boolean {
  return (
    canonicalJson(left.validity ?? null) ===
    canonicalJson(right.validity ?? null)
  );
}

/** A replay may carry a newly allocated executionId. */
function sameLogicalRequest(
  left: ExecutionControlRecord,
  right: ExecutionControlRecord
): boolean {
  return (
    sameOrigin(left.origin, right.origin) &&
    sameBinding(left.binding, right.binding) &&
    left.capability === right.capability &&
    left.idempotencyKey === right.idempotencyKey &&
    left.requestFingerprint === right.requestFingerprint &&
    sameResources(left.resourceKeys, right.resourceKeys) &&
    sameValidity(left, right)
  );
}

/** CAS may not rewrite creation provenance or fingerprint-covered facts. */
function sameImmutableIdentity(
  left: ExecutionControlRecord,
  right: ExecutionControlRecord
): boolean {
  return (
    left.executionId === right.executionId &&
    left.createdAt === right.createdAt &&
    sameLogicalRequest(left, right)
  );
}

function holdsResources(record: ExecutionControlRecord): boolean {
  return !isExecutionClosed(record);
}

function isPending(record: ExecutionControlRecord): boolean {
  if (
    record.phase === "rejected" ||
    isSettledUnknownSnapshot(record.lastKnown)
  ) {
    // Rejection and executor-settled unknown outcomes are closed at the
    // control plane, though independent pending categories (unsettled notices,
    // ref sync, cancel intent) still surface.
    return (
      record.refSync === "pending" ||
      record.notifications.some((entry) => entry.stage !== "settled") ||
      (record.cancelIntent !== undefined &&
        (record.cancelIntent.state === "pending" ||
          record.cancelIntent.state === "requested"))
    );
  }
  const terminal =
    record.lastKnown !== undefined &&
    isExecutionTerminalStatus(record.lastKnown.status);
  if (
    !terminal &&
    (record.phase === "prepared" ||
      record.phase === "dispatching" ||
      record.phase === "uncertain")
  ) {
    return true;
  }
  if (record.phase === "accepted" && !terminal) {
    return true;
  }
  if (record.knowledge === "unknown") {
    return true;
  }
  if (record.refSync === "pending") {
    return true;
  }
  if (
    record.cancelIntent !== undefined &&
    (record.cancelIntent.state === "pending" ||
      record.cancelIntent.state === "requested")
  ) {
    return true;
  }
  return record.notifications.some(
    (delivery) => delivery.stage !== "settled"
  );
}

function encodeCursor(record: ExecutionControlRecord): string {
  return `${record.createdAt}|${record.executionId}`;
}

function decodeCursor(cursor: string): {
  createdAt: number;
  executionId: string;
} {
  const separator = cursor.indexOf("|");
  if (separator <= 0) {
    throw invalidExecutionInput("journal cursor is invalid");
  }
  const createdAt = Number(cursor.slice(0, separator));
  const executionId = cursor.slice(separator + 1);
  if (
    !Number.isFinite(createdAt) ||
    createdAt < 0 ||
    executionId.length === 0
  ) {
    throw invalidExecutionInput("journal cursor is invalid");
  }
  return { createdAt, executionId };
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

function afterCursor(
  record: ExecutionControlRecord,
  cursor: { createdAt: number; executionId: string }
): boolean {
  if (record.createdAt !== cursor.createdAt) {
    return record.createdAt > cursor.createdAt;
  }
  return record.executionId > cursor.executionId;
}

interface JournalPersistence {
  load(): Promise<ExecutionControlRecord[]>;
  save(record: ExecutionControlRecord): Promise<void>;
  remove?(executionId: string): Promise<void>;
}

interface JournalRetentionPolicy {
  readonly retentionMs?: number;
  readonly maxTerminalRecords?: number;
  readonly pruneIntervalMs?: number;
  readonly clock?: () => number;
}

function cloneRecord(
  record: ExecutionControlRecord
): ExecutionControlRecord {
  return structuredClone(record);
}

function createJournalWithPersistence(
  persistence: JournalPersistence,
  retention?: JournalRetentionPolicy
): ExecutionJournal {
  const records = new Map<string, ExecutionControlRecord>();
  const idsByOrigin = new Map<string, string>();
  const idsByKey = new Map<string, string>();
  const resourceHolders = new Map<string, Set<string>>();
  const pending = new Map<string, ExecutionControlRecord>();
  const retentionMs = retention?.retentionMs ?? 0;
  const maxTerminalRecords = retention?.maxTerminalRecords ?? 0;
  const pruneIntervalMs = retention?.pruneIntervalMs ?? DEFAULT_JOURNAL_PRUNE_INTERVAL_MS;
  const clock = retention?.clock ?? Date.now;
  let lastPrunedAtMs: number | undefined;
  let loaded = false;
  let lock: Promise<void> = Promise.resolve();

  const withLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = lock.then(task, task);
    lock = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  function indexRecord(
    record: ExecutionControlRecord,
    previous?: ExecutionControlRecord
  ): void {
    const id = record.executionId;
    if (previous === undefined) {
      const origin = originKey(record.origin);
      const key = scopedKey(record.binding, record.origin.sessionId, record.idempotencyKey);
      // A historical file set can contain duplicates. Lookup keeps its first match.
      if (!idsByOrigin.has(origin)) idsByOrigin.set(origin, id);
      if (!idsByKey.has(key)) idsByKey.set(key, id);
    }
    const holds = holdsResources(record);
    if (holds !== (previous !== undefined && holdsResources(previous))) {
      for (const resource of record.resourceKeys) {
        const key = scopedKey(record.binding, resource);
        const holders = resourceHolders.get(key);
        if (holds) {
          if (holders === undefined) {
            resourceHolders.set(key, new Set([id]));
          } else {
            holders.add(id);
          }
        } else if (holders !== undefined) {
          holders.delete(id);
          if (holders.size === 0) resourceHolders.delete(key);
        }
      }
    }
    if (isPending(record)) {
      pending.set(id, record);
    } else {
      pending.delete(id);
    }
  }

  const pruneExpired = async (force: boolean): Promise<void> => {
    if (
      persistence.remove === undefined ||
      (retentionMs <= 0 && maxTerminalRecords <= 0)
    ) {
      return;
    }
    const now = clock();
    const cutoffMs = retentionMs > 0 ? now - retentionMs : 0;
    if (!force && lastPrunedAtMs !== undefined && now - lastPrunedAtMs < pruneIntervalMs) {
      return;
    }
    lastPrunedAtMs = now;
    const toRemove: ExecutionControlRecord[] = [];
    const surviving: ExecutionControlRecord[] = [];
    for (const [id, record] of records) {
      if (pending.has(id) || holdsResources(record)) continue;
      if (retentionMs > 0 && cutoffMs > 0 && record.updatedAt < cutoffMs) {
        toRemove.push(record);
      } else {
        surviving.push(record);
      }
    }
    if (maxTerminalRecords > 0 && surviving.length > maxTerminalRecords) {
      surviving.sort(
        (left, right) =>
          left.updatedAt - right.updatedAt ||
          left.executionId.localeCompare(right.executionId)
      );
      const overflow = surviving.length - maxTerminalRecords;
      for (let i = 0; i < overflow; i += 1) {
        toRemove.push(surviving[i]!);
      }
    }
    for (const record of toRemove) {
      try {
        await persistence.remove(record.executionId);
        records.delete(record.executionId);
        const origin = originKey(record.origin);
        if (idsByOrigin.get(origin) === record.executionId) {
          idsByOrigin.delete(origin);
        }
        const key = scopedKey(
          record.binding,
          record.origin.sessionId,
          record.idempotencyKey
        );
        if (idsByKey.get(key) === record.executionId) {
          idsByKey.delete(key);
        }
      } catch {
        // Best-effort retention cleanup; keep entry indexed if disk removal fails.
      }
    }
  };

  const ensureLoaded = async (): Promise<void> => {
    if (loaded) {
      return;
    }
    const stored = await persistence.load();
    records.clear();
    for (const record of stored) {
      records.set(record.executionId, record);
    }
    for (const record of records.values()) indexRecord(record);
    loaded = true;
    await pruneExpired(true);
  };

  const reserve = (
    input: ExecutionControlRecord
  ): Promise<ReservationResult> =>
    withLock(async () => {
      await ensureLoaded();
      const record = validateExecutionControlRecord(input);
      if (record.phase !== "prepared") {
        throw invalidExecutionInput(
          "reserve requires a prepared control record"
        );
      }
      if (record.version !== 0) {
        throw invalidExecutionInput(
          "reserve requires a record at version 0"
        );
      }

      const byId = records.get(record.executionId);
      if (byId !== undefined) {
        return sameLogicalRequest(byId, record)
          ? { kind: "existing", record: cloneRecord(byId) }
          : {
              kind: "conflict",
              code: "key_mismatch",
              executionIds: [byId.executionId],
            };
      }

      const originId = idsByOrigin.get(originKey(record.origin));
      if (originId !== undefined) {
        const byOrigin = records.get(originId)!;
        return sameLogicalRequest(byOrigin, record)
          ? { kind: "existing", record: cloneRecord(byOrigin) }
          : {
              kind: "conflict",
              code: "key_mismatch",
              executionIds: [byOrigin.executionId],
            };
      }

      const keyId = idsByKey.get(
        scopedKey(record.binding, record.origin.sessionId, record.idempotencyKey)
      );
      if (keyId !== undefined) {
        // sameLogicalRequest includes the origin, so a match here would have
        // been found by the origin check above.
        return {
          kind: "conflict",
          code: "key_mismatch",
          executionIds: [keyId],
        };
      }

      const busy = new Set<string>();
      for (const resource of record.resourceKeys) {
        const holders = resourceHolders.get(scopedKey(record.binding, resource));
        holders?.forEach((id) => busy.add(id));
      }
      if (busy.size > 0) {
        return {
          kind: "conflict",
          code: "resource_busy",
          executionIds: [...busy].sort(),
        };
      }

      await persistence.save(record);
      records.set(record.executionId, record);
      indexRecord(record);
      return { kind: "created", record: cloneRecord(record) };
    });

  const get = (
    executionId: string
  ): Promise<ExecutionControlRecord | null> =>
    withLock(async () => {
      await ensureLoaded();
      const record = records.get(executionId);
      return record === undefined ? null : cloneRecord(record);
    });

  const findByKey = (
    binding: ExecutionBinding,
    sessionId: SessionId,
    key: string
  ): Promise<ExecutionControlRecord | null> =>
    withLock(async () => {
      await ensureLoaded();
      const id = idsByKey.get(scopedKey(binding, sessionId, key));
      return id === undefined ? null : cloneRecord(records.get(id)!);
    });

  const compareAndSet = (
    input: ExecutionControlRecord,
    expectedVersion: number
  ): Promise<void> =>
    withLock(async () => {
      await ensureLoaded();
      const record = validateExecutionControlRecord(input);
      if (!isNonNegativeInteger(expectedVersion)) {
        throw invalidExecutionInput(
          "expected version must be a non-negative integer"
        );
      }
      const existing = records.get(record.executionId);
      if (existing === undefined) {
        throw new ExecutionError(
          "execution_not_found",
          `execution ${record.executionId} does not exist`
        );
      }
      if (existing.version !== expectedVersion) {
        throw new ExecutionError(
          "stale_snapshot",
          `execution ${record.executionId} is at version ${existing.version}`
        );
      }
      if (record.version !== expectedVersion + 1) {
        throw invalidExecutionInput(
          "control.version must increase by exactly one"
        );
      }
      if (record.updatedAt < existing.updatedAt) {
        throw invalidExecutionInput(
          "control.updatedAt must not move backwards"
        );
      }
      if (!sameImmutableIdentity(existing, record)) {
        throw new ExecutionError(
          "binding_mismatch",
          `execution ${record.executionId} identity is immutable`
        );
      }
      await persistence.save(record);
      records.set(record.executionId, record);
      indexRecord(record, existing);
      if (!isPending(record) && !holdsResources(record)) {
        await pruneExpired(false);
      }
    });

  const listPending = (
    input: ListPendingInput
  ): Promise<{
    records: ExecutionControlRecord[];
    nextCursor?: string;
  }> =>
    withLock(async () => {
      await ensureLoaded();
      if (
        !isNonNegativeInteger(input.limit) ||
        input.limit < 1 ||
        input.limit > MAX_PENDING_PAGE
      ) {
        throw invalidExecutionInput(
          `journal limit must be between 1 and ${MAX_PENDING_PAGE}`
        );
      }
      const cursor =
        input.cursor === undefined
          ? undefined
          : decodeCursor(input.cursor);
      const matching: ExecutionControlRecord[] = [];
      for (const record of pending.values()) {
        if (
          (input.sessionId === undefined || record.origin.sessionId === input.sessionId) &&
          (input.binding === undefined || sameBinding(record.binding, input.binding)) &&
          (cursor === undefined || afterCursor(record, cursor))
        ) {
          matching.push(record);
        }
      }
      matching.sort(compareRecords);
      const page = matching.slice(0, input.limit);
      const last = page[page.length - 1];
      return {
        records: page.map(cloneRecord),
        ...(matching.length > page.length && last !== undefined
          ? { nextCursor: encodeCursor(last) }
          : {}),
      };
    });

  return {
    reserve,
    get,
    findByKey,
    compareAndSet,
    listPending,
  };
}

export function createInMemoryExecutionJournal(): ExecutionJournal {
  return createJournalWithPersistence({
    async load() {
      return [];
    },
    async save() {
      return undefined;
    },
  });
}

export interface FileExecutionJournalOptions {
  dataDir: string;
  /** Maximum age of closed, non-pending journal records to retain on disk; omitted or 0 disables age pruning. */
  retentionMs?: number;
  /** Maximum number of closed, non-pending journal records to retain on disk; omitted or 0 disables count pruning. */
  maxTerminalRecords?: number;
  /** Minimum interval between retention pruning sweeps. Defaults to 1 hour. */
  pruneIntervalMs?: number;
  clock?: () => number;
}

function fileNameFor(executionId: string): string {
  return `${encodeURIComponent(executionId)}.json`;
}

function executionIdFromFileName(fileName: string): string | null {
  if (!fileName.endsWith(".json")) {
    return null;
  }
  try {
    return decodeURIComponent(fileName.slice(0, -5));
  } catch {
    return null;
  }
}

export function createFileExecutionJournal(
  options: FileExecutionJournalOptions
): ExecutionJournal {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    throw invalidExecutionInput(
      "file journal dataDir must be a non-empty string"
    );
  }
  const dataDir = options.dataDir;
  if (
    options.retentionMs !== undefined &&
    (typeof options.retentionMs !== "number" ||
      !Number.isFinite(options.retentionMs) ||
      options.retentionMs < 0)
  ) {
    throw invalidExecutionInput(
      "file journal retentionMs must be a non-negative finite number"
    );
  }
  if (
    options.maxTerminalRecords !== undefined &&
    (typeof options.maxTerminalRecords !== "number" ||
      !Number.isFinite(options.maxTerminalRecords) ||
      !Number.isInteger(options.maxTerminalRecords) ||
      options.maxTerminalRecords < 0)
  ) {
    throw invalidExecutionInput(
      "file journal maxTerminalRecords must be a non-negative integer"
    );
  }
  if (
    options.pruneIntervalMs !== undefined &&
    (typeof options.pruneIntervalMs !== "number" ||
      !Number.isFinite(options.pruneIntervalMs) ||
      options.pruneIntervalMs < 0)
  ) {
    throw invalidExecutionInput(
      "file journal pruneIntervalMs must be a non-negative finite number"
    );
  }
  let prepared: Promise<void> | undefined;

  const ensureDir = async (): Promise<void> => {
    if (prepared === undefined) {
      prepared = mkdir(dataDir, { recursive: true }).then(
        () => undefined
      );
    }
    try {
      await prepared;
    } catch (error) {
      prepared = undefined;
      throw error;
    }
  };

  return createJournalWithPersistence({
    async load() {
      let names: string[];
      try {
        await ensureDir();
        names = await readdir(dataDir);
      } catch (error) {
        throw new ExecutionError(
          "journal_write_failed",
          "journal directory is unreadable",
          { cause: error, details: { dataDir } }
        );
      }
      const files = names.flatMap((name) => {
        const executionId = executionIdFromFileName(name);
        return executionId === null ? [] : [{ name, executionId }];
      });
      const records: ExecutionControlRecord[] = [];
      const batchSize = 32;
      for (let offset = 0; offset < files.length; offset += batchSize) {
        const batch = files.slice(offset, offset + batchSize);
        const results = await Promise.allSettled(
          batch.map(async ({ name, executionId }) => {
            try {
              const raw = await readFile(join(dataDir, name), "utf8");
              const envelope = JSON.parse(raw) as unknown;
              if (
                typeof envelope !== "object" ||
                envelope === null ||
                (envelope as { formatVersion?: unknown })
                  .formatVersion !== JOURNAL_FORMAT_VERSION
              ) {
                throw new Error("unsupported journal record format");
              }
              const record = validateExecutionControlRecord(
                (envelope as { record?: unknown }).record
              );
              if (record.executionId !== executionId) {
                throw new Error(
                  "journal record executionId does not match its file name"
                );
              }
              return record;
            } catch (error) {
              throw new ExecutionError(
                "journal_write_failed",
                `journal record ${name} is unreadable`,
                { cause: error, details: { file: name } }
              );
            }
          })
        );

        for (const result of results) {
          if (result.status === "rejected") {
            throw result.reason;
          }
          records.push(result.value);
        }
      }
      return records;
    },

    async save(record) {
      const name = fileNameFor(record.executionId);
      const path = join(dataDir, name);
      const temporary = `${path}.tmp-${randomUUID()}`;
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        await ensureDir();
        handle = await open(temporary, "w");
        await handle.writeFile(
          JSON.stringify({
            formatVersion: JOURNAL_FORMAT_VERSION,
            record,
          }),
          "utf8"
        );
        await handle.sync();
        await handle.close();
        handle = undefined;
        await renameWithRetry({ rename }, temporary, path);
      } catch (error) {
        // Best-effort cleanup; the primary failure is reported below.
        if (handle !== undefined) {
          try {
            await handle.close();
          } catch {
            // The primary failure already carries the diagnostic.
          }
        }
        try {
          await rm(temporary, { force: true });
        } catch {
          // The primary failure already carries the diagnostic.
        }
        throw new ExecutionError(
          "journal_write_failed",
          `journal record ${record.executionId} could not be saved`,
          {
            cause: error,
            details: { executionId: record.executionId },
          }
        );
      }
    },

    async remove(executionId) {
      await ensureDir();
      await rm(join(dataDir, fileNameFor(executionId)), { force: true });
    },
  }, {
    ...(options.retentionMs === undefined ? {} : { retentionMs: options.retentionMs }),
    ...(options.maxTerminalRecords === undefined
      ? {}
      : { maxTerminalRecords: options.maxTerminalRecords }),
    ...(options.pruneIntervalMs === undefined ? {} : { pruneIntervalMs: options.pruneIntervalMs }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}
