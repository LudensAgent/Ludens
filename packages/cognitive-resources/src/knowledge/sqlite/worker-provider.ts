import type { KnowledgeCallContext, KnowledgeIngestionInput } from "@ludensagent/cognitive-resources/knowledge";
import {
  prepareKnowledgeIngestion, type SqliteKnowledgeProvider, type SqliteKnowledgeProviderOptions,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/provider";
import type { KnowledgeWorkerProvider } from "@ludensagent/cognitive-resources/knowledge/sqlite/worker-protocol";
import { openSqliteWorker } from "../../sqlite/worker-client.ts";
import type { SqliteWorkerOptions } from "../../sqlite/worker-protocol.ts";

export type WorkerSqliteKnowledgeProviderOptions = SqliteKnowledgeProviderOptions & SqliteWorkerOptions;

/** Opens a dedicated SQLite/FTS worker. An explicitly supplied parser runs on the caller thread. */
export async function createWorkerSqliteKnowledgeProvider(options: WorkerSqliteKnowledgeProviderOptions) {
  const parser = options?.parser ?? undefined;
  const workerExt = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const client = await openSqliteWorker<KnowledgeWorkerProvider>(new URL(`./worker${workerExt}`, import.meta.url), "knowledge", {
    filePath: options?.filePath,
    providerId: options?.providerId,
    checkpointIntervalMs: options?.checkpointIntervalMs,
  });
  function ingest(mode: "ingest" | "update", input: KnowledgeIngestionInput, context: KnowledgeCallContext) {
    if (parser === undefined) return client.call(mode, [input], context);
    return client.call("persistParsed", async () => [
      mode, await prepareKnowledgeIngestion(input, context, parser),
    ] as const, context);
  }
  return {
    identity: client.identity,
    health: client.health,
    discover: (input, context) => client.call("discover", [input], context),
    search: (input, context) => client.call("search", [input], context),
    read: (input, context) => client.call("read", [input], context),
    ingest: (input, context) => ingest("ingest", input, context),
    update: (input, context) => ingest("update", input, context),
    rebuildSearchIndex: (context) => client.call("rebuildSearchIndex", [], context),
    readSourceSnapshot: (id, hash, context) => client.call("readSourceSnapshot", [id, hash], context),
    removeSearchIndexRefs: (refs, context) => client.call("removeSearchIndexRefs", [refs], context),
    close: client.close,
  } satisfies SqliteKnowledgeProvider;
}
