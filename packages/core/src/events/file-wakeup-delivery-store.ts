import { createHash, randomUUID } from "node:crypto";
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
  EventError,
  invalidEventInput,
} from "@ludensagent/core/events/errors.ts";
import {
  prepareWakeupDeliverySave,
  validateWakeupDeliveryRecord,
  type WakeupDeliveryRecord,
  type WakeupDeliveryStore,
} from "@ludensagent/core/events/wakeup.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/session/types.ts";

const DEFAULT_WAKEUP_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export interface FileWakeupDeliveryStoreOptions {
  dataDir: string;
  /** Maximum age of delivered wakeup records to retain on disk; omitted or 0 disables pruning. */
  retentionMs?: number;
  /** Minimum interval between retention pruning sweeps. Defaults to 1 hour. */
  pruneIntervalMs?: number;
  clock?: () => number;
}

interface StoredRecord {
  path: string;
  record: WakeupDeliveryRecord;
}

function fileNameFor(deliveryKey: string): string {
  return `${createHash("sha256")
    .update(deliveryKey)
    .digest("hex")}.json`;
}

async function readRecord(path: string): Promise<WakeupDeliveryRecord> {
  const text = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new EventError(
      "invalid_input",
      "wakeup delivery record is corrupt",
      { cause: error }
    );
  }
  return validateWakeupDeliveryRecord(parsed);
}

async function readStoredRecords(
  directory: string
): Promise<StoredRecord[]> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  const files = names.sort().filter((name) => name.endsWith(".json"));
  const stored: StoredRecord[] = [];
  const batchSize = 32;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    const batch = files.slice(offset, offset + batchSize);
    const results = await Promise.allSettled(
      batch.map(async (name) => {
        const path = join(directory, name);
        return { path, record: await readRecord(path) };
      })
    );

    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
      stored.push(result.value);
    }
  }
  return stored;
}

/**
 * Single-process persistent WakeupDeliveryStore. Records are written with a
 * temporary file and rename so a crash never leaves a partially written
 * acceptance record. A corrupt record is an error, never "not found": treating
 * it as absent could create a duplicate Run.
 *
 * This is not a multi-process coordination primitive. Two processes sharing
 * `dataDir` can race between `find` and `save`; cross-process deployment needs
 * a store with atomic create/CAS semantics.
 */
export function createFileWakeupDeliveryStore(
  options: FileWakeupDeliveryStoreOptions
): WakeupDeliveryStore {
  if (!isRecord(options) || !isNonEmptyString(options.dataDir)) {
    throw invalidEventInput(
      "file wakeup delivery store requires a non-empty dataDir"
    );
  }
  const retentionMs = options.retentionMs ?? 0;
  if (typeof retentionMs !== "number" || !Number.isFinite(retentionMs) || retentionMs < 0) {
    throw invalidEventInput(
      "file wakeup delivery store retentionMs must be a non-negative finite number"
    );
  }
  const pruneIntervalMs = options.pruneIntervalMs ?? DEFAULT_WAKEUP_PRUNE_INTERVAL_MS;
  if (typeof pruneIntervalMs !== "number" || !Number.isFinite(pruneIntervalMs) || pruneIntervalMs < 0) {
    throw invalidEventInput(
      "file wakeup delivery store pruneIntervalMs must be a non-negative finite number"
    );
  }
  const clock = options.clock ?? Date.now;
  let lastPrunedAtMs: number | undefined;
  const directory = join(options.dataDir, "wakeup-delivery");
  const fileFor = (deliveryKey: string): string =>
    join(directory, fileNameFor(deliveryKey));

  const pruneExpired = async (excludeFileName?: string): Promise<void> => {
    if (retentionMs <= 0) return;
    const now = clock();
    const cutoffMs = now - retentionMs;
    if (cutoffMs <= 0) return;
    if (lastPrunedAtMs !== undefined && now - lastPrunedAtMs < pruneIntervalMs) {
      return;
    }
    lastPrunedAtMs = now;
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return;
    }
    const files = names.filter(
      (name) => name.endsWith(".json") && name !== excludeFileName
    );
    const batchSize = 32;
    for (let offset = 0; offset < files.length; offset += batchSize) {
      const batch = files.slice(offset, offset + batchSize);
      await Promise.all(
        batch.map(async (name) => {
          const path = join(directory, name);
          try {
            const record = await readRecord(path);
            const terminal =
              record.stage === "delivered" ||
              (record.stage === "failed" && record.failureKind === "permanent");
            if (terminal && record.updatedAt < cutoffMs) {
              await rm(path, { force: true });
            }
          } catch {
            // Best-effort pruning never hides corrupt records from find/list.
          }
        })
      );
    }
  };

  return {
    async find(deliveryKey) {
      if (!isNonEmptyString(deliveryKey)) {
        throw invalidEventInput(
          "wakeup delivery key must be a non-empty string"
        );
      }
      try {
        return await readRecord(fileFor(deliveryKey));
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") {
          return null;
        }
        throw error;
      }
    },

    async save(deliveryKey, record) {
      const validated = prepareWakeupDeliverySave(
        deliveryKey,
        record
      );
      await mkdir(directory, { recursive: true });
      const target = fileFor(deliveryKey);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "w");
        try {
          await handle.writeFile(
            `${JSON.stringify(validated)}\n`,
            "utf8"
          );
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temporary, target);
      } catch (error) {
        try {
          await rm(temporary, { force: true });
        } catch {
          // Keep the original failure.
        }
        throw error;
      }
      if (
        validated.stage === "delivered" ||
        (validated.stage === "failed" && validated.failureKind === "permanent") ||
        lastPrunedAtMs === undefined
      ) {
        await pruneExpired(fileNameFor(deliveryKey));
      }
    },

    async list(sessionId: SessionId) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidEventInput(
          "wakeup delivery sessionId must be a non-empty string"
        );
      }
      const stored = await readStoredRecords(directory);
      return stored
        .filter(({ record }) => record.sessionId === sessionId)
        .map(({ record }) => record);
    },

    async clearSession(sessionId: SessionId) {
      if (!isNonEmptyString(sessionId)) {
        throw invalidEventInput(
          "wakeup delivery sessionId must be a non-empty string"
        );
      }
      const stored = await readStoredRecords(directory);
      for (const { path, record } of stored) {
        if (record.sessionId === sessionId) {
          await rm(path, { force: true });
        }
      }
    },
  };
}
