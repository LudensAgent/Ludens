/**
 * Internal Memory ports. The public `MemoryProvider` composes these
 * capabilities; it does not depend on SQLite, a file format, or a specific
 * index.
 *
 * `MemoryStore` is the canonical authority. `MemoryRetriever` is a derived
 * read capability over the store; a separate MemoryIndex is Not Needed in the
 * first implementation because retrieval is metadata/lexical filtering over
 * the canonical store. Future derived indexes (if added) must be rebuildable
 * from the store and must not become content authorities.
 *
 * ExperienceSource, consolidation/reflection and archive ports are Deferred
 * or Not Needed until a real consumer exists. Memory formation is explicit
 * through `store`; there is no automatic log/observation ingestion.
 *
 * Ports accept an optional `AbortSignal` so remote backends (such as HTTP
 * providers) can abort in-flight requests immediately when a Run is cancelled,
 * while local backends may ignore it because the composing provider also checks
 * cancellation before and after port calls.
 */

import type { ProviderHealth } from "@ludensagent/cognitive-resources/contracts/provider";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts/types";
import type {
  MemoryExactRef,
  MemoryQuery,
  MemoryQueryResult,
  MemoryRecord,
  MemoryRetireInput,
  MemoryRetireResult,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory/contracts";

export type MemoryRecordLookup =
  | { readonly status: "found"; readonly record: MemoryRecord }
  | { readonly status: "not_found" }
  | { readonly status: "stale" };

export interface MemoryStore {
  /**
   * Persists one canonical memory record. The caller has validated the input;
   * the store enforces the trusted scope and canonical idempotency.
   */
  write(
    input: MemoryWriteInput,
    scope: ResourceScope,
    signal?: AbortSignal,
  ): Promise<MemoryWriteResult>;

  /**
   * Exact read by anchored ref. `not_found` and `stale` are distinct; a
   * foreign scope is an explicit permission error, not an empty result.
   */
  read(
    ref: MemoryExactRef,
    scope: ResourceScope,
    signal?: AbortSignal,
  ): Promise<MemoryRecordLookup>;

  retire?(
    input: MemoryRetireInput,
    scope: ResourceScope,
    signal?: AbortSignal,
  ): Promise<MemoryRetireResult>;
}

/** Derived retrieval over the canonical store; not a content authority. */
export interface MemoryRetriever {
  retrieve(
    query: MemoryQuery,
    scope: ResourceScope,
    signal?: AbortSignal,
  ): Promise<MemoryQueryResult>;
}

export interface MemoryBackend {
  /** Stable identity stamped on refs produced by this backend. */
  readonly providerId: string;
  readonly store: MemoryStore;
  readonly retriever: MemoryRetriever;
  health(): Promise<ProviderHealth>;

  /** Idempotent close of the composed backend. */
  close(): Promise<void>;
}
