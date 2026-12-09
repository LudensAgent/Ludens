import test from "node:test";
import assert from "node:assert/strict";

import {
  type SpatialChangeBatch,
  type SpatialDependencyRef,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";
import { createSpatialInvalidationTracker } from "@ludensagent/cognitive-resources/spatial/invalidation/tracker";
import {
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";

function scope(): SpatialScope {
  return makeScope({
    providerId: "spatial:invalidation",
    spaceId: "space-1",
    representation: "grid-2d",
    frameRef: resourceRef(
      "spatial:invalidation",
      "spatial-frame",
      "frame-1",
      "f1",
    ),
  });
}

function dependency(
  id: string,
  version = "v1",
): SpatialDependencyRef {
  return {
    kind: "partition",
    id,
    version,
    spaceId: "space-1",
    partitionId: id,
  };
}

test("dirty tickets coalesce by dependency key and keep the newest version", () => {
  let now = 1;
  const tracker = createSpatialInvalidationTracker({
    clock: () => {
      now += 1;
      return now;
    },
  });
  tracker.mark(dependency("p0", "v1"));
  tracker.mark(dependency("p0", "v2"));
  assert.equal(tracker.stats().tickets, 1);
  assert.equal(tracker.isDirty(dependency("p0")), true);
  assert.equal(tracker.isDirty(dependency("p1")), false);
  const consumed = tracker.consume();
  assert.equal(consumed.tickets.length, 1);
  assert.equal(consumed.tickets[0]?.dependency.version, "v2");
  assert.equal(consumed.overflow, false);
  assert.equal(tracker.stats().tickets, 0);
});

test("tickets recorded at the same time sort deterministically by dependency key", () => {
  const tracker = createSpatialInvalidationTracker({ clock: () => 7 });
  tracker.mark(dependency("p-b"));
  tracker.mark(dependency("p-a"));
  const consumed = tracker.consume();
  assert.deepEqual(
    consumed.tickets.map((ticket) => ticket.dependency.id),
    ["p-a", "p-b"],
  );
});

test("change batches map partitions, elements, spaces, frames and residency", () => {
  const tracker = createSpatialInvalidationTracker();
  const batch: SpatialChangeBatch = {
    scope: scope(),
    sourceEpoch: "epoch-1",
    changes: [
      { kind: "partition", id: "p0", version: "v2", spaceId: "space-1" },
      { kind: "element", id: "e0", version: "v2", spaceId: "space-1" },
      { kind: "space", id: "space-1", version: "v2", spaceId: "space-1" },
      { kind: "frame", id: "frame-1", version: "f2" },
      { kind: "residency", id: "p1", version: "v3", spaceId: "space-1" },
    ],
  };
  tracker.applyChangeBatch(batch);
  assert.equal(tracker.isDirty({ kind: "partition", id: "p0" }), true);
  assert.equal(tracker.isDirty({ kind: "element", id: "e0" }), true);
  assert.equal(tracker.isDirty({ kind: "space", id: "space-1" }), true);
  assert.equal(tracker.isDirty({ kind: "frame", id: "frame-1" }), true);
  assert.equal(tracker.isDirty({ kind: "partition", id: "p1" }), true);
});

test("change batches without versions or space ids still become tickets", () => {
  const tracker = createSpatialInvalidationTracker();
  tracker.applyChangeBatch({
    scope: scope(),
    sourceEpoch: "epoch-1",
    changes: [
      { kind: "partition", id: "p0" },
      { kind: "element", id: "e0" },
      { kind: "space", id: "space-1" },
      { kind: "frame", id: "frame-1" },
      { kind: "residency", id: "p1" },
    ],
  });
  const consumed = tracker.consume();
  assert.equal(consumed.tickets.length, 5);
  assert.ok(
    consumed.tickets.every(
      (ticket) =>
        ticket.dependency.version === undefined &&
        ticket.dependency.spaceId === undefined,
    ),
  );
});

test("queue overflow raises a coarse generation and never drops recorded tickets", () => {
  const tracker = createSpatialInvalidationTracker({ maxTickets: 1 });
  tracker.mark(dependency("p0"));
  tracker.mark(dependency("p1"));
  const stats = tracker.stats();
  assert.equal(stats.tickets, 1);
  assert.equal(stats.overflow, true);
  assert.equal(stats.generation, 1);
  assert.equal(tracker.isDirty(dependency("p-any")), true);
  const consumed = tracker.consume();
  assert.equal(consumed.tickets.length, 1);
  assert.equal(consumed.overflow, true);
  assert.equal(consumed.generation, 1);
  tracker.resetOverflow();
  assert.equal(tracker.isDirty(dependency("p-any")), false);
});
