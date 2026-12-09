/**
 * Public implementation entry for the persistent Knowledge provider.
 *
 * `@ludensagent/cognitive-resources/knowledge` stays contract/domain-only; a
 * consumer opts into SQLite/FTS5 through this subpath. The internal port
 * types are re-exported here deliberately so a replacement backend can be
 * implemented and composed with `createKnowledgeProvider` without importing
 * a wildcard internal seam.
 */

export {
  createKnowledgeProvider,
  createSqliteKnowledgeProvider,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/provider";
export { createSqliteKnowledgeBackend } from "@ludensagent/cognitive-resources/knowledge/sqlite/backend";
export { createWorkerSqliteKnowledgeProvider, type WorkerSqliteKnowledgeProviderOptions } from "@ludensagent/cognitive-resources/knowledge/sqlite/worker-provider";
export type {
  KnowledgeIndexRemovalResult,
  KnowledgeMaintenanceProvider,
  KnowledgeMaintenanceResult,
  KnowledgeProviderCompositionOptions,
  SqliteKnowledgeProvider,
  SqliteKnowledgeProviderOptions,
} from "@ludensagent/cognitive-resources/knowledge/sqlite/provider";
export type { SqliteKnowledgeBackendOptions } from "@ludensagent/cognitive-resources/knowledge/sqlite/backend";
export type * from "@ludensagent/cognitive-resources/knowledge/ports";
