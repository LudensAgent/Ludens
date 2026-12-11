import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import type { SqliteMemoryProviderOptions } from "@ludensagent/cognitive-resources/memory/sqlite/provider";
import { invalidInput } from "@ludensagent/cognitive-resources/memory/sqlite/shared";
import { openSqliteWorker } from "../../sqlite/worker-client.ts";
import type { SqliteWorkerOptions } from "../../sqlite/worker-protocol.ts";

export type WorkerSqliteMemoryProviderOptions = SqliteMemoryProviderOptions & SqliteWorkerOptions;

/** Opens and migrates SQLite off-thread. An injected clock is sampled on its owner's thread. */
export async function createWorkerSqliteMemoryProvider(options: WorkerSqliteMemoryProviderOptions) {
  const clock = options?.clock ?? Date.now;
  if (typeof clock !== "function") throw invalidInput("clock", "must be a function");
  const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const client = await openSqliteWorker<MemoryProvider>(new URL(`./worker${workerExt}`, import.meta.url), "memory", {
    filePath: options?.filePath,
    providerId: options?.providerId,
    checkpointIntervalMs: options?.checkpointIntervalMs,
  }, clock === Date.now ? undefined : clock);
  return {
    identity: client.identity,
    health: client.health,
    store: (input, context) => client.call("store", [input], context),
    read: (input, context) => client.call("read", [input], context),
    retrieve: (input, context) => client.call("retrieve", [input], context),
    retire: (input, context) => client.call("retire", [input], context),
    close: client.close,
  } satisfies MemoryProvider;
}
