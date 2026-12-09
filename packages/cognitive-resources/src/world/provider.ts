/**
 * Public World Model provider contract.
 *
 * The provider is an L5 domain module (`DomainProvider<"world">`), not a Core
 * P3/P7 adapter and not an execution gateway. It answers what the Agent
 * currently knows, with provenance and bounded queries; it never starts an
 * action, Run, Skill or L4 execution.
 */

import type {
  DomainCallContext,
  DomainProvider,
  DomainProviderIdentity,
} from "@ludensagent/cognitive-resources/contracts/provider";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts/errors";
import { CONTRACT_VERSION } from "@ludensagent/cognitive-resources/contracts/types";
import { ingestWorldObservationBatch } from "@ludensagent/cognitive-resources/world/acceptance";
import {
  emptyWorldFreshnessPolicy,
  type WorldFreshnessPolicy,
} from "@ludensagent/cognitive-resources/world/freshness";
import {
  WORLD_PROVIDER_DOMAIN,
  type WorldFactScope,
  type WorldIdentity,
} from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldPartition,
  WorldStore,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  readWorldAtRevision,
  readWorldChanges,
  readWorldCurrent,
  readWorldEntity,
  readWorldUnknowns,
  worldPartitionFor,
  type WorldReadOptions,
} from "@ludensagent/cognitive-resources/world/read";
import {
  parseWorldCallContext,
  parseWorldChangeQuery,
  parseWorldEntityReadInput,
  parseWorldFreshnessPolicy,
  parseWorldObservationBatch,
  parseWorldRevisionQuery,
  parseWorldStateQuery,
  parseWorldUnknownQuery,
} from "@ludensagent/cognitive-resources/world/validation";
import type {
  WorldEntityReadInput,
  WorldEntityReadResult,
  WorldChangeQuery,
  WorldChangeQueryResult,
  WorldIngestionResult,
  WorldRevisionQuery,
  WorldStateQuery,
  WorldStateQueryResult,
  WorldUnknownQuery,
  WorldUnknownQueryResult,
} from "@ludensagent/cognitive-resources/world/query";
import type {
  WorldObservationBatch,
} from "@ludensagent/cognitive-resources/world/observation";

export type WorldModelCallContext = DomainCallContext;

export interface WorldModelProvider
  extends DomainProvider<typeof WORLD_PROVIDER_DOMAIN> {
  /**
   * Explicit observation intake. Acceptance is per item; an invalid item is
   * reported, not silently dropped, and a storage failure fails the batch.
   */
  ingest(
    input: WorldObservationBatch,
    context: WorldModelCallContext,
  ): Promise<WorldIngestionResult>;

  getCurrent(
    input: WorldStateQuery,
    context: WorldModelCallContext,
  ): Promise<WorldStateQueryResult>;

  /** Exact entity read; `null` means the entity was never observed. */
  getEntity(
    input: WorldEntityReadInput,
    context: WorldModelCallContext,
  ): Promise<WorldEntityReadResult | null>;

  getChanges(
    input: WorldChangeQuery,
    context: WorldModelCallContext,
  ): Promise<WorldChangeQueryResult>;

  getUnknowns(
    input: WorldUnknownQuery,
    context: WorldModelCallContext,
  ): Promise<WorldUnknownQueryResult>;

  /** Historical projection; current is never returned as the old revision. */
  getAtRevision(
    input: WorldRevisionQuery,
    context: WorldModelCallContext,
  ): Promise<WorldStateQueryResult>;
}

export function createWorldProviderIdentity(
  providerId: string,
  implementationVersion: string,
): DomainProviderIdentity<typeof WORLD_PROVIDER_DOMAIN> {
  return {
    providerId,
    domain: WORLD_PROVIDER_DOMAIN,
    implementationVersion,
    contractVersion: CONTRACT_VERSION,
  };
}

export interface WorldModelProviderOptions {
  readonly store: WorldStore;
  readonly implementationVersion?: string;

  /**
   * Optional trusted source allowlist supplied by composition. When present,
   * every accepted observation source id must be in this set.
   */
  readonly trustedSourceIds?: readonly string[];

  /**
   * Property/origin freshness rules evaluated at query time. Without a rule,
   * a known fact stays current with its verification time.
   */
  readonly freshnessPolicy?: WorldFreshnessPolicy;

  /** Test/composition clock for freshness evaluation. */
  readonly clock?: () => number;
}

function partitionForQuery(
  world: WorldIdentity,
  scope: WorldFactScope,
): WorldPartition {
  if (scope.type === "world" && scope.worldId !== world.worldId) {
    throw new DomainProviderError(
      "permission_denied",
      "trusted world scope does not match the query world",
    );
  }
  return worldPartitionFor(world, scope);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

async function runRead<T>(
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    signal?.throwIfAborted();
    const result = await operation();
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (signal?.aborted === true && isAbortError(error)) {
      throw new DomainProviderError(
        "cancelled",
        "world query was cancelled",
      );
    }
    throw error;
  }
}

/**
 * Composes the public provider over a store. Reads are bounded projections;
 * they never create tasks, Runs, Skills or executions.
 */
export function createWorldModelProvider(
  options: WorldModelProviderOptions,
): WorldModelProvider {
  const identity = createWorldProviderIdentity(
    options.store.providerId,
    options.implementationVersion ?? "1",
  );
  const freshnessPolicy =
    options.freshnessPolicy === undefined
      ? emptyWorldFreshnessPolicy()
      : parseWorldFreshnessPolicy(options.freshnessPolicy);
  const readOptions: WorldReadOptions = {
    store: options.store,
    providerId: identity.providerId,
    freshnessPolicy,
    clock: options.clock ?? Date.now,
  };

  return {
    identity,

    async health() {
      return options.store.health();
    },

    async ingest(input, context) {
      const batch = parseWorldObservationBatch(input);
      const parsedContext = parseWorldCallContext(context);
      if (
        parsedContext.factScope.type === "world" &&
        parsedContext.factScope.worldId !== batch.world.worldId
      ) {
        throw new DomainProviderError(
          "permission_denied",
          "trusted world scope does not match the observation world",
        );
      }
      try {
        return await ingestWorldObservationBatch(
          options.store,
          identity.providerId,
          batch,
          {
            factScope: parsedContext.factScope,
            expectedAdapterId: batch.world.adapterId,
            ...(options.trustedSourceIds === undefined
              ? {}
              : { trustedSourceIds: options.trustedSourceIds }),
            ...(parsedContext.signal === undefined
              ? {}
              : { signal: parsedContext.signal }),
          },
        );
      } catch (error) {
        if (
          parsedContext.signal?.aborted === true &&
          isAbortError(error)
        ) {
          throw new DomainProviderError(
            "cancelled",
            "world observation ingest was cancelled",
          );
        }
        throw error;
      }
    },

    async getCurrent(input, context) {
      const query = parseWorldStateQuery(input);
      const parsedContext = parseWorldCallContext(context);
      const partition = partitionForQuery(
        query.world,
        parsedContext.factScope,
      );
      return runRead(parsedContext.signal, () =>
        readWorldCurrent(readOptions, partition, query),
      );
    },

    async getEntity(input, context) {
      const parsedInput = parseWorldEntityReadInput(input);
      const parsedContext = parseWorldCallContext(context);
      const partition = partitionForQuery(
        parsedInput.world,
        parsedContext.factScope,
      );
      return runRead(parsedContext.signal, () =>
        readWorldEntity(readOptions, partition, parsedInput),
      );
    },

    async getChanges(input, context) {
      const query = parseWorldChangeQuery(input);
      const parsedContext = parseWorldCallContext(context);
      const partition = partitionForQuery(
        query.world,
        parsedContext.factScope,
      );
      return runRead(parsedContext.signal, () =>
        readWorldChanges(readOptions, partition, query),
      );
    },

    async getUnknowns(input, context) {
      const query = parseWorldUnknownQuery(input);
      const parsedContext = parseWorldCallContext(context);
      const partition = partitionForQuery(
        query.world,
        parsedContext.factScope,
      );
      return runRead(parsedContext.signal, () =>
        readWorldUnknowns(readOptions, partition, query),
      );
    },

    async getAtRevision(input, context) {
      const query = parseWorldRevisionQuery(input);
      const parsedContext = parseWorldCallContext(context);
      const partition = partitionForQuery(
        query.world,
        parsedContext.factScope,
      );
      return runRead(parsedContext.signal, () =>
        readWorldAtRevision(readOptions, partition, query),
      );
    },

    async close() {
      await options.store.close?.();
    },
  };
}
