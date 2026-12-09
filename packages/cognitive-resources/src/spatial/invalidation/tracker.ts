/**
 * Bounded dirty-ticket tracker for derived spatial projections.
 *
 * Change notifications only mark dependencies dirty. The tracker never runs
 * geometry/topology analysis and never treats a notification as a new fact.
 * When the queue would overflow it keeps the already-recorded tickets and
 * raises a coarse generation flag, so every cached projection must be
 * revalidated instead of being silently treated as current.
 */

import type {
  SpatialDependencyRef,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialChangeBatch,
  SpatialFactChange,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";

export interface SpatialInvalidationTrackerOptions {
  /** Maximum distinct dependency keys held at once. */
  readonly maxTickets?: number;
  readonly clock?: () => number;
}

export interface SpatialDirtyTicket {
  readonly dependency: SpatialDependencyRef;
  readonly since: number;
}

export interface SpatialInvalidationTrackerStats {
  readonly tickets: number;
  readonly overflow: boolean;
  readonly generation: number;
}

export interface SpatialInvalidationConsumption {
  readonly tickets: readonly SpatialDirtyTicket[];
  readonly overflow: boolean;
  readonly generation: number;
}

export interface SpatialInvalidationTracker {
  /** Record one changed dependency. Repeated keys coalesce. */
  mark(dependency: SpatialDependencyRef): void;
  /** Map a trusted change batch to dependency tickets. */
  applyChangeBatch(batch: SpatialChangeBatch): void;
  /** True when a projection depending on this key must be revalidated. */
  isDirty(dependency: SpatialDependencyRef): boolean;
  /** Drain the bounded queue. Overflow stays set until `resetOverflow`. */
  consume(): SpatialInvalidationConsumption;
  /** Call only after every affected cached projection was removed. */
  resetOverflow(): void;
  stats(): SpatialInvalidationTrackerStats;
}

const DEFAULT_MAX_TICKETS = 256;

function dependencyKey(dependency: SpatialDependencyRef): string {
  return `${dependency.kind}:${dependency.id}`;
}

function changeToDependency(
  change: SpatialFactChange,
): SpatialDependencyRef | undefined {
  switch (change.kind) {
    case "partition":
      return {
        kind: "partition",
        id: change.id,
        ...(change.version === undefined ? {} : { version: change.version }),
        ...(change.spaceId === undefined ? {} : { spaceId: change.spaceId }),
      };
    case "element":
      return {
        kind: "element",
        id: change.id,
        ...(change.version === undefined ? {} : { version: change.version }),
        ...(change.spaceId === undefined ? {} : { spaceId: change.spaceId }),
      };
    case "space":
      return {
        kind: "space",
        id: change.id,
        ...(change.version === undefined ? {} : { version: change.version }),
        ...(change.spaceId === undefined ? {} : { spaceId: change.spaceId }),
      };
    case "frame":
      return {
        kind: "frame",
        id: change.id,
        ...(change.version === undefined ? {} : { version: change.version }),
      };
    case "residency":
      return {
        kind: "partition",
        id: change.id,
        ...(change.version === undefined ? {} : { version: change.version }),
        ...(change.spaceId === undefined ? {} : { spaceId: change.spaceId }),
      };
  }
}

export function createSpatialInvalidationTracker(
  options: SpatialInvalidationTrackerOptions = {},
): SpatialInvalidationTracker {
  const maxTickets = Math.max(1, options.maxTickets ?? DEFAULT_MAX_TICKETS);
  const clock = options.clock ?? Date.now;
  const dirty = new Map<string, SpatialDirtyTicket>();
  let overflow = false;
  let generation = 0;

  function mark(dependency: SpatialDependencyRef): void {
    const key = dependencyKey(dependency);
    const existing = dirty.get(key);
    if (existing !== undefined) {
      // Coalesce: keep the newest opaque version but preserve first-seen time.
      dirty.set(key, { dependency, since: existing.since });
      return;
    }
    if (dirty.size >= maxTickets) {
      if (!overflow) {
        overflow = true;
        generation += 1;
      }
      return;
    }
    dirty.set(key, { dependency, since: clock() });
  }

  return {
    mark,

    applyChangeBatch(batch) {
      for (const change of batch.changes) {
        const dependency = changeToDependency(change);
        if (dependency !== undefined) {
          mark(dependency);
        }
      }
    },

    isDirty(dependency) {
      return overflow || dirty.has(dependencyKey(dependency));
    },

    consume() {
      const tickets = [...dirty.values()].sort((left, right) =>
        left.since === right.since
          ? dependencyKey(left.dependency) < dependencyKey(right.dependency)
            ? -1
            : 1
          : left.since - right.since,
      );
      dirty.clear();
      return { tickets, overflow, generation };
    },

    resetOverflow() {
      overflow = false;
    },

    stats() {
      return { tickets: dirty.size, overflow, generation };
    },
  };
}
