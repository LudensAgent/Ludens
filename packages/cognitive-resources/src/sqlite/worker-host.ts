import { statSync } from "node:fs";
import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";

import { DomainProviderError, type DomainCallContext, type DomainProvider } from "@ludensagent/cognitive-resources/contracts";
import {
  REQUEST_CANCELLED,
  REQUEST_COMMITTING,
  REQUEST_PENDING,
  deserializeError,
  serializeError,
  type ProviderCall,
  type Reply,
  type SqliteWorkerData,
  type SqliteWorkerHooks,
  type SqliteWorkerOptions,
  type SqliteWorkerRequest,
  type WorkerMessage,
} from "./worker-protocol.ts";

const WAL_JOURNAL_SIZE_LIMIT_BYTES = 4 * 1024 * 1024;
const WAL_TRUNCATE_THRESHOLD_FRAMES = 1_000;

export async function serveSqliteWorker<P extends DomainProvider>(
  open: (
    options: SqliteWorkerOptions,
    hooks: SqliteWorkerHooks,
    clock?: () => number,
  ) => Promise<P>,
  dispatch: (provider: P, call: ProviderCall<P>, context: DomainCallContext) => Promise<unknown>,
) {
  const port = parentPort;
  if (!port) throw new Error("SQLite provider worker requires a parent port");
  const { options, clock } = workerData as SqliteWorkerData;
  const reply = (id: number, result: Reply) => {
    try {
      port.postMessage({ type: "reply", id, reply: result } satisfies WorkerMessage);
    } catch {
      const error = new DomainProviderError("storage_error", "SQLite worker reply could not be serialized");
      port.postMessage({ type: "reply", id, reply: { ok: false, error: serializeError(error) } } satisfies WorkerMessage);
    }
  };
  const disconnect = () => {
    clock?.port.close();
    port.close();
  };
  try {
    const { checkpointIntervalMs = 5_000 } = options;
    if (!Number.isInteger(checkpointIntervalMs) || checkpointIntervalMs < 1 || checkpointIntervalMs > 2_147_483_647) {
      throw new DomainProviderError("invalid_input", "checkpointIntervalMs must be a positive timer interval", {
        details: { field: "checkpointIntervalMs" },
      });
    }
    let checkpoint: (() => void) | undefined;
    let truncateOnClose: (() => void) | undefined;
    let checkpointFailed = false;
    let checkpointPending = true;
    let activeCancellation: SqliteWorkerRequest["cancellation"];
    const provider: P = await open(options, {
      configure(db) {
        db.exec("PRAGMA wal_autocheckpoint = 0");
        if (options.filePath !== ":memory:") {
          db.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT_BYTES}`);
          const passive = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
          const truncate = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)");
          const walPath = `${options.filePath}-wal`;
          const walOversized = (): boolean => {
            try {
              return statSync(walPath).size > WAL_JOURNAL_SIZE_LIMIT_BYTES;
            } catch {
              return false;
            }
          };
          checkpoint = () => {
            if (!checkpointPending) return;
            try {
              const result = passive.get()!;
              const done = result.busy === 0 && result.log === result.checkpointed;
              checkpointPending = !done;
              if (
                done &&
                (Number(result.log) >= WAL_TRUNCATE_THRESHOLD_FRAMES || walOversized())
              ) {
                try {
                  truncate.get();
                } catch {
                  // Best-effort WAL shrink; PASSIVE already persisted committed frames.
                }
              }
              checkpointFailed = false;
            } catch {
              checkpointFailed = true;
            }
          };
          truncateOnClose = () => {
            try {
              truncate.get();
            } catch {
              // Best-effort WAL shrink on worker shutdown.
            }
          };
        }
      },
      beforeCommit() {
        if (activeCancellation && Atomics.compareExchange(
          activeCancellation, 0, REQUEST_PENDING, REQUEST_COMMITTING,
        ) === REQUEST_CANCELLED) {
          throw new DomainProviderError("cancelled", `${provider.identity.domain} operation cancelled`);
        }
        checkpointPending = true;
      },
    }, clock && (() => {
      // Sample the caller's clock at the point of use. Only the SQLite worker waits.
      Atomics.store(clock.ready, 0, 0);
      port.postMessage({ type: "clock" } satisfies WorkerMessage);
      Atomics.wait(clock.ready, 0, 0);
      const result = receiveMessageOnPort(clock.port)!.message as Reply;
      if (!result.ok) throw deserializeError(result.error);
      return result.value as number;
    }));
    const timer = checkpoint && setInterval(checkpoint, checkpointIntervalMs).unref();
    let tail = Promise.resolve();
    type Request = SqliteWorkerRequest & (ProviderCall<P> | { method: "health" | "close" });
    port.on("message", (request: Request) => {
      tail = tail.then(async () => {
        const { id, method, cancellation } = request;
        activeCancellation = cancellation;
        try {
          if (method === "close") {
            clearInterval(timer);
            truncateOnClose?.();
            await provider.close?.();
            reply(id, { ok: true, value: undefined });
          } else if (method === "health") {
            const health = await provider.health();
            reply(id, {
              ok: true,
              value: health.status === "healthy" && checkpointFailed
                ? { status: "degraded", reason: "SQLite WAL checkpoint failed" }
                : health,
            });
          } else {
            const context = cancellation ? {
              ...request.context!,
              signal: Object.defineProperty(new AbortController().signal, "aborted", {
                get: () => Atomics.load(cancellation, 0) === REQUEST_CANCELLED,
              }),
            } : request.context!;
            reply(id, { ok: true, value: await dispatch(provider, request as ProviderCall<P>, context) });
          }
        } catch (error) {
          reply(id, { ok: false, error: serializeError(error) });
        } finally {
          activeCancellation = undefined;
          if (method === "close") disconnect();
        }
      });
    });
    reply(0, { ok: true, value: provider.identity });
  } catch (error) {
    reply(0, { ok: false, error: serializeError(error) });
    disconnect();
  }
}
