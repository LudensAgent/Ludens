/**
 * Public implementation entry for the first persistent Memory provider.
 *
 * It is deliberately separate from `@ludens/cognitive-resources/memory`,
 * which stays contract-only. A consumer that wants the SQLite backend opts in
 * through this subpath; the domain contract surface does not import
 * `node:sqlite`.
 */

export {
  createSqliteMemoryProvider,
} from "@ludens/cognitive-resources/memory/sqlite/provider";
export type {
  SqliteMemoryProviderOptions,
} from "@ludens/cognitive-resources/memory/sqlite/provider";
