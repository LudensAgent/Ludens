/**
 * In-process registry for asynchronous operator operations (package install,
 * enable, disable, uninstall, retry).
 *
 * The registry records acceptance and completion facts. It never retries,
 * changes a package, or chooses a next step. Progress is projected to SSE in
 * F4-T4; tests and the health view read it directly.
 */

import { randomUUID } from "node:crypto";

export type OperationStatus = "running" | "completed" | "failed";

export interface OperationRecord {
  readonly operationId: string;
  readonly kind: string;
  readonly packageId: string;
  readonly actor: string;
  readonly status: OperationStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly result?: unknown;
  readonly error?: string;
}

export interface OperationRegistry {
  /** Starts `run` in the background and returns the accepted record. */
  start(input: {
    readonly kind: string;
    readonly packageId: string;
    readonly actor: string;
    readonly run: () => Promise<unknown>;
  }): OperationRecord;
  get(operationId: string): OperationRecord | null;
  list(): readonly OperationRecord[];
  subscribe(listener: (record: OperationRecord) => void): () => void;
  /** Resolves true when no operation is running, false on timeout. */
  waitForIdle(timeoutMs: number): Promise<boolean>;
  close(): void;
}

export interface OperationRegistryOptions {
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  /** Completed records retained for operator inspection. */
  readonly maxRecords?: number;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createOperationRegistry(
  options: OperationRegistryOptions = {}
): OperationRegistry {
  const clock = options.clock ?? Date.now;
  const generateId = options.generateId ?? (() => randomUUID());
  const maxRecords = options.maxRecords ?? 200;
  const records = new Map<string, OperationRecord>();
  const listeners = new Set<(record: OperationRecord) => void>();
  let closed = false;

  const publish = (record: OperationRecord): void => {
    for (const listener of listeners) {
      // A faulty observer must not break acceptance or the operation itself.
      try {
        listener(record);
      } catch {
        // Isolated by design; the registry has no error channel of its own.
      }
    }
  };

  const evict = (): void => {
    while (records.size > maxRecords) {
      const victim = [...records].find(
        ([, record]) => record.status !== "running"
      );
      if (victim === undefined) {
        return;
      }
      records.delete(victim[0]);
    }
  };

  return {
    start(input) {
      if (closed) {
        throw new Error("the operation registry is closed");
      }
      const operationId = generateId("op");
      const running: OperationRecord = {
        operationId,
        kind: input.kind,
        packageId: input.packageId,
        actor: input.actor,
        status: "running",
        startedAt: clock(),
      };
      records.set(operationId, running);
      publish(running);
      void input.run().then(
        (result) => {
          const finished: OperationRecord = {
            ...running,
            status: "completed",
            finishedAt: clock(),
            result,
          };
          records.set(operationId, finished);
          evict();
          publish(finished);
        },
        (error: unknown) => {
          const finished: OperationRecord = {
            ...running,
            status: "failed",
            finishedAt: clock(),
            error: errorText(error),
          };
          records.set(operationId, finished);
          evict();
          publish(finished);
        }
      );
      return running;
    },
    get(operationId) {
      return records.get(operationId) ?? null;
    },
    list() {
      return [...records.values()];
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async waitForIdle(timeoutMs) {
      const deadline = clock() + timeoutMs;
      for (;;) {
        const running = [...records.values()].some(
          (record) => record.status === "running"
        );
        if (!running) {
          return true;
        }
        if (clock() >= deadline) {
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    close() {
      closed = true;
      listeners.clear();
    },
  };
}
