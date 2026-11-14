import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { join } from "node:path";

import {
  EventError,
  invalidEventInput,
} from "@ludens/core/events/errors.ts";
import type {
  WakeupDeliveryRecord,
  WakeupDeliveryStore,
} from "@ludens/core/events/wakeup.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludens/core/protocol/guards.ts";

export interface FileWakeupDeliveryStoreOptions {
  dataDir: string;
}

function fileNameFor(deliveryKey: string): string {
  return `${createHash("sha256")
    .update(deliveryKey)
    .digest("hex")}.json`;
}

function parseRecord(raw: unknown): WakeupDeliveryRecord {
  if (
    !isRecord(raw) ||
    !isNonEmptyString(raw.turnId) ||
    (raw.runId !== undefined && !isNonEmptyString(raw.runId))
  ) {
    throw invalidEventInput(
      "wakeup delivery record is corrupt"
    );
  }
  return {
    turnId: raw.turnId,
    ...(raw.runId === undefined ? {} : { runId: raw.runId }),
  };
}

/**
 * Single-process persistent WakeupDeliveryStore. Records are written with a
 * temporary file and rename so a crash never leaves a partially written
 * acceptance record. A corrupt record is an error, never "not found": treating
 * it as absent could create a duplicate Run.
 */
export function createFileWakeupDeliveryStore(
  options: FileWakeupDeliveryStoreOptions
): WakeupDeliveryStore {
  if (!isRecord(options) || !isNonEmptyString(options.dataDir)) {
    throw invalidEventInput(
      "file wakeup delivery store requires a non-empty dataDir"
    );
  }
  const directory = join(options.dataDir, "wakeup-delivery");
  const fileFor = (deliveryKey: string): string =>
    join(directory, fileNameFor(deliveryKey));

  return {
    async find(deliveryKey) {
      if (!isNonEmptyString(deliveryKey)) {
        throw invalidEventInput(
          "wakeup delivery key must be a non-empty string"
        );
      }
      let text: string;
      try {
        text = await readFile(fileFor(deliveryKey), "utf8");
      } catch (error) {
        if (isRecord(error) && error.code === "ENOENT") {
          return null;
        }
        throw error;
      }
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
      return parseRecord(parsed);
    },

    async save(deliveryKey, record) {
      if (!isNonEmptyString(deliveryKey)) {
        throw invalidEventInput(
          "wakeup delivery key must be a non-empty string"
        );
      }
      const parsed = parseRecord(record);
      await mkdir(directory, { recursive: true });
      const target = fileFor(deliveryKey);
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporary, "w");
        try {
          await handle.writeFile(
            `${JSON.stringify(parsed)}\n`,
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
    },
  };
}
