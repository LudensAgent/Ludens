/**
 * Public implementation entry for the first persistent Memory provider.
 *
 * It is deliberately separate from `@ludensagent/cognitive-resources/memory`,
 * which stays contract-only. A consumer that wants the SQLite backend opts in
 * through this subpath; the domain contract surface does not import
 * `node:sqlite`. Port types are re-exported here so a replacement backend
 * can be composed with `createMemoryProvider` without a wildcard import.
 */

export {
  createMemoryProvider,
  createSqliteMemoryProvider,
} from "@ludensagent/cognitive-resources/memory/sqlite/provider";
export { createSqliteMemoryBackend } from "@ludensagent/cognitive-resources/memory/sqlite/backend";
export { createWorkerSqliteMemoryProvider, type WorkerSqliteMemoryProviderOptions } from "@ludensagent/cognitive-resources/memory/sqlite/worker-provider";
export type {
  MemoryProviderCompositionOptions,
  SqliteMemoryProviderOptions,
} from "@ludensagent/cognitive-resources/memory/sqlite/provider";
export type { SqliteMemoryBackendOptions } from "@ludensagent/cognitive-resources/memory/sqlite/backend";
export type * from "@ludensagent/cognitive-resources/memory/ports";
