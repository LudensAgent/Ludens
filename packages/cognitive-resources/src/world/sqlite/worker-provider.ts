import { MessageChannel, Worker } from "node:worker_threads";

import {
  DomainProviderError,
  type ProviderHealth,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldModelCallContext,
  WorldModelProvider,
  WorldModelProviderOptions,
} from "@ludensagent/cognitive-resources/world";
import { createWorldProviderIdentity } from "@ludensagent/cognitive-resources/world/provider";
import {
  DEFAULT_SQLITE_WORLD_PROVIDER_ID,
  type SqliteWorldStoreOptions,
} from "@ludensagent/cognitive-resources/world/sqlite/backend";
import {
  REQUEST_CANCELLED,
  REQUEST_PENDING,
  deserializeError,
  isAbortError,
  serializeError,
  type WorldCall,
  type WorldOperation,
  type WorldResult,
  type WorldWorkerClockResult,
  type WorldWorkerData,
  type WorldWorkerRequest,
  type WorldWorkerResponse,
} from "@ludensagent/cognitive-resources/world/sqlite/worker-protocol";

export interface WorkerSqliteWorldModelProviderOptions
  extends Omit<SqliteWorldStoreOptions, "walAutoCheckpointPages">,
    Omit<WorldModelProviderOptions, "store"> {
  /** Try a passive checkpoint after this many successful ingests (default 100). */
  readonly checkpointEveryWrites?: number;
  /** Try a passive checkpoint of outstanding writes after this interval (default 5 s). */
  readonly checkpointIntervalMs?: number;
}

/**
 * Owns one SQLite connection in a worker. Calls execute in submission order.
 * Inputs and options sent to the worker must be structured-cloneable.
 * A custom clock runs on the caller thread when queried by the worker.
 * Cancellation can roll back a write until SQLite begins its commit.
 * By default, file-backed workers retain 20,000 changes and 5,000 revisions
 * per partition and prune every 200 successful ingests, with up to 256 pages
 * vacuumed per pass. Explicit `retention: undefined` disables maintenance.
 * Close drains all submitted calls and waits for the worker to exit.
 */
export function createWorkerSqliteWorldModelProvider(
  options: WorkerSqliteWorldModelProviderOptions,
): WorldModelProvider & {
  /** True once the worker cannot accept further calls. */
  readonly hasFailed: boolean;
  close(): Promise<void>;
} {
  const { clock: configuredClock, ...workerOptions } = options;
  const clock = configuredClock === Date.now ? undefined : configuredClock;
  const clockChannel = clock === undefined ? undefined : {
    ports: new MessageChannel(),
    ready: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)),
  };
  const identity = createWorldProviderIdentity(
    options.providerId ?? DEFAULT_SQLITE_WORLD_PROVIDER_ID,
    options.implementationVersion ?? "1",
  );
  const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const worker = new Worker(new URL(`./worker${workerExt}`, import.meta.url), {
    workerData: {
      options: workerOptions,
      clock: clockChannel === undefined
        ? undefined
        : { port: clockChannel.ports.port2, ready: clockChannel.ready },
    } satisfies WorldWorkerData,
    transferList: clockChannel === undefined ? [] : [clockChannel.ports.port2],
  });
  const pending = new Map<number, {
    resolve(value: WorldResult<WorldOperation>): void;
    reject(reason: unknown): void;
    cleanup(): void;
  }>();
  let nextId = 0;
  let failure: DomainProviderError | undefined;
  let closing: Promise<void> | undefined;

  function fail(error: DomainProviderError) {
    failure = error;
    for (const request of pending.values()) {
      request.cleanup();
      request.reject(error);
    }
  }

  const exited = new Promise<void>((resolve) => {
    worker.once("exit", (code) => {
      clockChannel?.ports.port1.close();
      if (failure === undefined && (closing === undefined || pending.size > 0)) {
        fail(new DomainProviderError(
          "provider_unavailable",
          `world SQLite worker exited unexpectedly (${code})`,
        ));
      }
      resolve();
    });
  });
  worker.on("error", (cause) => {
    fail(new DomainProviderError("provider_unavailable", "world SQLite worker failed", { cause }));
  });
  worker.on("message", (response: WorldWorkerResponse) => {
    if (response.type === "clockRequest") {
      if (clockChannel === undefined || clock === undefined) return;
      try {
        let reply: WorldWorkerClockResult;
        try {
          reply = { type: "time", time: clock() };
        } catch (error) {
          reply = { type: "error", error: serializeError(error) };
        }
        clockChannel.ports.port1.postMessage(reply);
      } catch {
        clockChannel.ports.port1.postMessage({
          type: "error",
          error: { kind: "error", name: "Error", message: "world clock reply could not be serialized" },
        } satisfies WorldWorkerClockResult);
      } finally {
        Atomics.store(clockChannel.ready, 0, 1);
        Atomics.notify(clockChannel.ready, 0);
      }
      return;
    }
    if (response.type === "startupError") {
      const error = deserializeError(response.error);
      fail(error instanceof DomainProviderError
        ? error
        : new DomainProviderError("provider_unavailable", "world SQLite worker could not open the store", { cause: error }));
      return;
    }
    const request = pending.get(response.id);
    if (request === undefined) return;
    request.cleanup();
    if (response.type === "result") {
      request.resolve(response.value);
    } else {
      request.reject(deserializeError(response.error));
    }
  });
  worker.unref();

  function send<Operation extends WorldOperation>(
    operation: Operation,
    context?: WorldModelCallContext,
  ): Promise<WorldResult<Operation>> {
    return new Promise((resolve, reject) => {
      const signal = context?.signal instanceof AbortSignal ? context.signal : undefined;
      const cancellation = signal === undefined
        ? undefined
        : new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const cancel = () => {
        if (cancellation !== undefined &&
          Atomics.compareExchange(cancellation, 0, REQUEST_PENDING, REQUEST_CANCELLED) === REQUEST_PENDING) {
          const reason: unknown = signal?.reason;
          reject(isAbortError(reason)
            ? new DomainProviderError("cancelled", operation.method === "ingest"
              ? "world observation ingest was cancelled"
              : "world query was cancelled")
            : reason);
        }
      };
      if (signal?.aborted) {
        cancel();
        return;
      }

      const id = ++nextId;
      const wireContext = signal === undefined || context === undefined
        ? context
        : { ...context, signal: undefined };
      const cleanup = () => {
        signal?.removeEventListener("abort", cancel);
        pending.delete(id);
        if (pending.size === 0) worker.unref();
      };
      pending.set(id, { resolve: (value) => resolve(value as WorldResult<Operation>), reject, cleanup });
      worker.ref();
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        worker.postMessage({ id, operation, context: wireContext, cancellation } satisfies WorldWorkerRequest);
      } catch (cause) {
        cleanup();
        reject(new DomainProviderError("invalid_input", "world SQLite request could not be serialized", { cause }));
      }
    });
  }

  function call<Operation extends WorldCall>(operation: Operation, context: WorldModelCallContext) {
    if (closing !== undefined || failure !== undefined) {
      return Promise.reject(failure ??
        new DomainProviderError("provider_unavailable", "provider is closing"));
    }
    return send(operation, context);
  }

  return {
    identity,
    get hasFailed() {
      return failure !== undefined;
    },
    async health(): Promise<ProviderHealth> {
      if (closing !== undefined || failure !== undefined) {
        return { status: "unavailable", reason: "world SQLite worker is unavailable" };
      }
      return send({ method: "health" }).catch(() => ({
        status: "unavailable",
        reason: "world SQLite worker is unavailable",
      }));
    },
    ingest: (input, context) => call({ method: "ingest", input }, context),
    getCurrent: (input, context) => call({ method: "getCurrent", input }, context),
    getEntity: (input, context) => call({ method: "getEntity", input }, context),
    getChanges: (input, context) => call({ method: "getChanges", input }, context),
    getUnknowns: (input, context) => call({ method: "getUnknowns", input }, context),
    getAtRevision: (input, context) => call({ method: "getAtRevision", input }, context),
    close() {
      closing ??= (async () => {
        try {
          if (failure === undefined) await send({ method: "close" });
        } finally {
          worker.ref();
          await exited;
        }
      })();
      return closing;
    },
  };
}
