import { parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  createWorldModelProvider,
  type WorldModelCallContext,
} from "@ludensagent/cognitive-resources/world";
import {
  DEFAULT_SQLITE_WORLD_WORKER_RETENTION,
  openSqliteWorldStore,
} from "@ludensagent/cognitive-resources/world/sqlite/backend";
import {
  REQUEST_CANCELLED,
  REQUEST_COMMITTING,
  REQUEST_PENDING,
  deserializeError,
  serializeError,
  type WorldWorkerClockResult,
  type WorldWorkerData,
  type WorldWorkerRequest,
  type WorldWorkerResponse,
} from "@ludensagent/cognitive-resources/world/sqlite/worker-protocol";

const port = parentPort;
if (port === null) throw new Error("world SQLite worker requires a parent port");
const post = (message: WorldWorkerResponse) => port.postMessage(message);
const { options: workerOptions, clock } = workerData as WorldWorkerData;
const {
  checkpointEveryWrites = 100,
  checkpointIntervalMs = 5_000,
  ...options
} = workerOptions;
const fileBacked = options.filePath !== ":memory:";
const retention = fileBacked && (!("retention" in options) || options.retention !== undefined)
  ? {
      maxChangesPerPartition:
        options.retention?.maxChangesPerPartition ??
        DEFAULT_SQLITE_WORLD_WORKER_RETENTION.maxChangesPerPartition,
      maxRevisionsPerPartition:
        options.retention?.maxRevisionsPerPartition ??
        DEFAULT_SQLITE_WORLD_WORKER_RETENTION.maxRevisionsPerPartition,
      pruneEveryWrites:
        options.retention?.pruneEveryWrites ??
        DEFAULT_SQLITE_WORLD_WORKER_RETENTION.pruneEveryWrites,
      incrementalVacuumPages:
        options.retention?.incrementalVacuumPages ??
        DEFAULT_SQLITE_WORLD_WORKER_RETENTION.incrementalVacuumPages,
    }
  : options.retention;

try {
  for (const [field, value, max] of [
    ["checkpointEveryWrites", checkpointEveryWrites, Number.MAX_SAFE_INTEGER],
    ["checkpointIntervalMs", checkpointIntervalMs, 2_147_483_647],
  ] as const) {
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new DomainProviderError("invalid_input", `${field} must be an integer between 1 and ${max}`, {
        details: { field },
      });
    }
  }

  let writeCancellation: WorldWorkerRequest["cancellation"];
  const abort = () => new DOMException("This operation was aborted", "AbortError");
  const { store, pruneEveryWrites, checkpointWal } = openSqliteWorldStore(
    { ...options, retention, walAutoCheckpointPages: 0 },
    () => {
      if (writeCancellation !== undefined &&
        Atomics.compareExchange(writeCancellation, 0, REQUEST_PENDING, REQUEST_COMMITTING) === REQUEST_CANCELLED) {
        throw abort();
      }
    },
  );
  let provider;
  try {
    provider = createWorldModelProvider({
      ...options,
      store,
      clock: clock === undefined ? undefined : () => {
        // A custom clock runs on the caller's thread when the provider needs it.
        // Only the SQLite worker waits for the reply.
        Atomics.store(clock.ready, 0, 0);
        post({ type: "clockRequest" });
        Atomics.wait(clock.ready, 0, 0);
        const reply = receiveMessageOnPort(clock.port)?.message as WorldWorkerClockResult | undefined;
        if (reply?.type === "time") return reply.time;
        if (reply?.type === "error") throw deserializeError(reply.error);
        throw new DomainProviderError("provider_unavailable", "world clock reply was not received");
      },
    });
  } catch (error) {
    await store.close?.();
    throw error;
  }

  let writesSinceCheckpoint = 0;
  let writesSincePrune = 0;
  let checkpointPending = fileBacked;
  let checkpointFailed = false;
  let pruneFailed = false;
  const checkpoint = () => {
    if (!checkpointPending) return;
    writesSinceCheckpoint = 0;
    try {
      checkpointPending = !checkpointWal();
      checkpointFailed = false;
    } catch {
      checkpointFailed = true;
    }
  };
  const timer = fileBacked ? setInterval(checkpoint, checkpointIntervalMs).unref() : undefined;
  let tail = Promise.resolve();
  port.on("message", (request: WorldWorkerRequest) => {
    tail = tail.then(async () => {
      const { id, operation, cancellation } = request;
      const respond = (value: Extract<WorldWorkerResponse, { type: "result" }>["value"]) =>
        post({ type: "result", id, value });
      writeCancellation = operation.method === "ingest" ? cancellation : undefined;
      let context: WorldModelCallContext | undefined = request.context;
      if (cancellation !== undefined) {
        const state = cancellation;
        const isCancelled = () => Atomics.load(state, 0) === REQUEST_CANCELLED;
        // A message handler cannot interrupt synchronous SQLite work. The
        // provider's existing cancellation checks read the shared state.
        const signal = Object.defineProperties(new AbortController().signal, {
          aborted: { get: isCancelled },
          throwIfAborted: { value: () => { if (isCancelled()) throw abort(); } },
        });
        context = { ...context!, signal };
      }
      try {
        switch (operation.method) {
          case "health": {
            const health = await provider.health();
            respond(health.status === "healthy" && (pruneFailed || checkpointFailed)
              ? {
                  status: "degraded",
                  reason: pruneFailed ? "world SQLite history maintenance failed" : "world SQLite WAL checkpoint failed",
                }
              : health);
            break;
          }
          case "close":
            clearInterval(timer);
            await store.close?.();
            respond(undefined);
            break;
          case "ingest": {
            const result = await provider.ingest(operation.input, context!);
            if (fileBacked) {
              checkpointPending = true;
              writesSinceCheckpoint++;
            }
            respond(result);
            const pruneDue = pruneEveryWrites > 0 && ++writesSincePrune >= pruneEveryWrites;
            if (pruneDue) {
              writesSincePrune = 0;
              try {
                await store.pruneHistory();
                pruneFailed = false;
              } catch {
                pruneFailed = true;
              }
            }
            if (writesSinceCheckpoint >= checkpointEveryWrites || pruneDue) checkpoint();
            break;
          }
          case "getCurrent":
            respond(await provider.getCurrent(operation.input, context!));
            break;
          case "getEntity":
            respond(await provider.getEntity(operation.input, context!));
            break;
          case "getChanges":
            respond(await provider.getChanges(operation.input, context!));
            break;
          case "getUnknowns":
            respond(await provider.getUnknowns(operation.input, context!));
            break;
          case "getAtRevision":
            respond(await provider.getAtRevision(operation.input, context!));
            break;
        }
      } catch (error) {
        post({ type: "error", id, error: serializeError(error) });
      } finally {
        writeCancellation = undefined;
        if (operation.method === "close") {
          clock?.port.close();
          port.close();
        }
      }
    });
  });
} catch (error) {
  post({ type: "startupError", error: serializeError(error) });
  clock?.port.close();
  port.close();
}
