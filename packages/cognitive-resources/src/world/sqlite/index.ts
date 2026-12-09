/**
 * Persistent World Model store entry.
 *
 * `createSqliteWorldStore` is a `WorldStore` consumed by
 * `createWorldModelProvider`. SQLite types stay behind this entry; the
 * `./world` contracts remain backend-free. Internal schema helpers are not
 * re-exported; the port types are re-exported as a deliberate type-only seam
 * so a replacement backend can be composed without importing internal paths.
 */

export {
  createSqliteWorldStore,
  type SqliteWorldStoreOptions,
} from "@ludensagent/cognitive-resources/world/sqlite/backend";
export {
  createWorkerSqliteWorldModelProvider,
  type WorkerSqliteWorldModelProviderOptions,
} from "@ludensagent/cognitive-resources/world/sqlite/worker-provider";
export type * from "@ludensagent/cognitive-resources/world/ports";
