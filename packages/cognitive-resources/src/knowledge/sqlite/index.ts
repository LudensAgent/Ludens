/**
 * Public implementation entry for the persistent Knowledge provider.
 *
 * `@ludens/cognitive-resources/knowledge` stays contract/domain-only; a
 * consumer opts into SQLite/FTS5 through this subpath.
 */

export {
  createSqliteKnowledgeProvider,
} from "@ludens/cognitive-resources/knowledge/sqlite/provider";
export type {
  KnowledgeIndexRemovalResult,
  KnowledgeMaintenanceProvider,
  KnowledgeMaintenanceResult,
  SqliteKnowledgeProvider,
  SqliteKnowledgeProviderOptions,
} from "@ludens/cognitive-resources/knowledge/sqlite/provider";
export type {
  KnowledgeContentParser,
  KnowledgeSourceSnapshot,
} from "@ludens/cognitive-resources/knowledge/ports";
