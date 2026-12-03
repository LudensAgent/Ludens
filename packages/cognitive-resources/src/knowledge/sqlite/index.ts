/**
 * Public implementation entry for the persistent Knowledge provider.
 *
 * `@ludens/cognitive-resources/knowledge` stays contract/domain-only; a
 * consumer opts into SQLite/FTS5 through this subpath. The internal port
 * types are re-exported here deliberately so a replacement backend can be
 * implemented and composed with `createKnowledgeProvider` without importing
 * a wildcard internal seam.
 */

export {
  createKnowledgeProvider,
  createSqliteKnowledgeProvider,
} from "@ludens/cognitive-resources/knowledge/sqlite/provider";
export { createSqliteKnowledgeBackend } from "@ludens/cognitive-resources/knowledge/sqlite/backend";
export { createWorkerSqliteKnowledgeProvider, type WorkerSqliteKnowledgeProviderOptions } from "@ludens/cognitive-resources/knowledge/sqlite/worker-provider";
export type {
  KnowledgeIndexRemovalResult,
  KnowledgeMaintenanceProvider,
  KnowledgeMaintenanceResult,
  KnowledgeProviderCompositionOptions,
  SqliteKnowledgeProvider,
  SqliteKnowledgeProviderOptions,
} from "@ludens/cognitive-resources/knowledge/sqlite/provider";
export type { SqliteKnowledgeBackendOptions } from "@ludens/cognitive-resources/knowledge/sqlite/backend";
export type * from "@ludens/cognitive-resources/knowledge/ports";
