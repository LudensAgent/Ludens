/**
 * Internal persistence seam for the Skill Registry.
 *
 * The store owns the authoritative commit boundary. It never decides whether
 * a Skill may be published, who is authorized, or how dependencies resolve;
 * those decisions belong to the Registry facade.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { RegistryError } from "@ludensagent/capabilities/registry/errors";
import { deepFreeze } from "@ludensagent/capabilities/registry/identity";
import type {
  BaseRegistration,
  CandidateRevision,
  LifecycleRecord,
  LineageRecord,
  SkillDefinition,
  SkillRelease,
  TrialRecord,
  UsageRecord,
  ValidationRecord,
} from "@ludensagent/capabilities/registry/types";

export const STORE_SCHEMA_VERSION = 1 as const;

export interface AggregateState {
  /** Monotonic mutation revision used for `expectedRevision`. */
  readonly revision: number;
  readonly candidateRevision: number;
  readonly releaseRevision: number;
}

export interface MutationResult {
  readonly ref: SkillRef;
  readonly recordIds: readonly string[];
}

export interface MutationReceipt {
  readonly key: string;
  readonly actorId: string;
  readonly mutationId: string;
  readonly operation: string;
  readonly fingerprint: string;
  readonly result: MutationResult;
}

export interface RegistryState {
  readonly schemaVersion: typeof STORE_SCHEMA_VERSION;
  /** Global audit ordering only; never used for conflict detection. */
  readonly registryRevision: number;
  readonly aggregates: Readonly<Record<string, AggregateState>>;
  readonly definitions: Readonly<Record<string, SkillDefinition>>;
  readonly baseRegistrations: Readonly<Record<string, BaseRegistration>>;
  readonly candidates: Readonly<Record<string, CandidateRevision>>;
  readonly releases: Readonly<Record<string, SkillRelease>>;
  readonly defaultReleases: Readonly<Record<string, string>>;
  readonly lifecycle: readonly LifecycleRecord[];
  readonly lineages: Readonly<Record<string, LineageRecord>>;
  readonly validations: Readonly<Record<string, ValidationRecord>>;
  readonly trials: Readonly<Record<string, TrialRecord>>;
  readonly usages: Readonly<Record<string, UsageRecord>>;
  readonly mutations: Readonly<Record<string, MutationReceipt>>;
}

export interface CommitOptions {
  /**
   * Per-aggregate revisions the caller based this mutation on. Unrelated
   * aggregates never conflict; a missing aggregate is expected to be 0.
   */
  readonly expectedAggregates: Readonly<Record<string, number>>;
}

/**
 * Persistence seam. `open` returns the committed state and acquires the
 * single-writer resource; `commit` validates the complete next state, applies
 * an optimistic revision check, and replaces the snapshot atomically;
 * `readMutation` reads an idempotency receipt from the same committed state;
 * `close` releases the resource. A store is not a public business manager.
 */
export interface RegistryStore {
  open(): Promise<RegistryState>;
  commit(state: RegistryState, options: CommitOptions): Promise<void>;
  readMutation(
    actorId: string,
    mutationId: string,
  ): Promise<MutationReceipt | null>;
  close(): Promise<void>;
}

/**
 * Shared commit precondition for every store backend: validate the option
 * shape, check each declared aggregate revision, require the global audit
 * revision to advance, and reject undeclared or decreasing aggregate changes.
 */
export function assertCommitAllowed(
  committed: RegistryState,
  next: RegistryState,
  options: CommitOptions,
): void {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.expectedAggregates !== "object" ||
    options.expectedAggregates === null ||
    Array.isArray(options.expectedAggregates)
  ) {
    throw new RegistryError(
      "invalid_input",
      "commit requires expectedAggregates",
      { field: "expectedAggregates" },
    );
  }

  for (const [identity, expected] of Object.entries(
    options.expectedAggregates,
  )) {
    if (!Number.isInteger(expected) || expected < 0) {
      throw new RegistryError(
        "invalid_input",
        "expected aggregate revisions must be non-negative integers",
        { field: `expectedAggregates.${identity}` },
      );
    }
    const actual = committed.aggregates[identity]?.revision ?? 0;
    if (actual !== expected) {
      throw new RegistryError(
        "revision_conflict",
        "aggregate revision changed before commit",
        {
          objectId: identity,
          expectedRevision: expected,
          actualRevision: actual,
          commitState: "not_committed",
        },
      );
    }
  }

  if (next.registryRevision <= committed.registryRevision) {
    throw new RegistryError(
      "invalid_input",
      "a committed mutation must advance registryRevision",
      { field: "registryRevision" },
    );
  }

  for (const identity of Object.keys(committed.aggregates)) {
    if (!Object.hasOwn(next.aggregates, identity)) {
      throw new RegistryError(
        "invalid_input",
        "a committed mutation must not remove an aggregate",
        { field: `aggregates.${identity}` },
      );
    }
  }

  for (const [identity, aggregate] of Object.entries(next.aggregates)) {
    const previous = committed.aggregates[identity]?.revision ?? 0;
    if (aggregate.revision < previous) {
      throw new RegistryError(
        "invalid_input",
        "aggregate revision must not decrease",
        { field: `aggregates.${identity}.revision` },
      );
    }
    if (
      aggregate.revision !== previous &&
      !Object.hasOwn(options.expectedAggregates, identity)
    ) {
      throw new RegistryError(
        "invalid_input",
        "a changed aggregate must be declared in expectedAggregates",
        { field: `aggregates.${identity}.revision` },
      );
    }
  }
}

export function mutationKey(actorId: string, mutationId: string): string {
  return JSON.stringify([actorId, mutationId]);
}

export function candidateKey(
  namespace: string,
  skillId: string,
  candidateRevision: number,
): string {
  return JSON.stringify([namespace, skillId, candidateRevision]);
}

export function createEmptyState(): RegistryState {
  return deepFreeze({
    schemaVersion: STORE_SCHEMA_VERSION,
    registryRevision: 0,
    aggregates: {},
    definitions: {},
    baseRegistrations: {},
    candidates: {},
    releases: {},
    defaultReleases: {},
    lifecycle: [],
    lineages: {},
    validations: {},
    trials: {},
    usages: {},
    mutations: {},
  });
}
