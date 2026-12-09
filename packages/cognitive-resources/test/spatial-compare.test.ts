import test from "node:test";
import assert from "node:assert/strict";

import {
  SpatialProjectionCache,
  type SpatialProjection,
  type SpatialScope,
} from "@ludensagent/cognitive-resources/spatial";
import { compareProjections } from "@ludensagent/cognitive-resources/spatial/projection/compare";
import {
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";

function scope(): SpatialScope {
  return makeScope({
    providerId: "spatial:compare",
    spaceId: "space-1",
    representation: "grid-2d",
    frameRef: resourceRef(
      "spatial:compare",
      "spatial-frame",
      "frame-1",
      "f1",
    ),
  });
}

function projection(
  resourceId: string,
  overrides: Partial<SpatialProjection> = {},
): SpatialProjection {
  return {
    ref: {
      providerId: "spatial:compare",
      resourceType: "spatial-projection",
      resourceId,
    },
    scope: scope(),
    views: ["geometry", "topology"],
    completion: "complete",
    coverage: {
      requestedExtent: "bounds-2d:0,0:1,1",
      readExtent: "bounds-2d:0,0:1,1",
      elementCount: 2,
      observedEmpty: 2,
      observedOccupied: 0,
      observedPresent: 0,
      unknown: 0,
      notResident: 0,
      unreadable: 0,
      unscanned: 0,
      partitionsRead: 1,
      gaps: [],
      complete: true,
    },
    assessment: "supported",
    validity: "valid",
    dependencies: [],
    algorithmVersion: "test/v1",
    evidence: [],
    provenance: { kind: "structured_extraction", recordedAt: 1 },
    freshness: { status: "unknown" },
    createdAt: 1,
    ...overrides,
  };
}

const left = projection("a", {
  geometry: {
    representation: "grid-2d",
    freeRegions: [
      {
        id: "region:0",
        label: 0,
        kind: "free",
        spaceId: "space-1",
        partitionIds: ["p0"],
        elementCount: 2,
        spans: [],
      },
    ],
    boundaries: [
      { id: "b1", partitionId: "p0", direction: "max-x", spans: [] },
    ],
    unknowns: [
      {
        id: "u1",
        partitionIds: ["p0"],
        elementCount: 1,
        reason: "unobserved",
        boundary: "unread",
      },
    ],
    surfaces: [
      {
        id: "surface:0",
        spaceId: "space-1",
        partitionIds: ["p0"],
        elementCount: 1,
        minHeight: 1,
        maxHeight: 2,
      },
      {
        id: "surface:2",
        spaceId: "space-1",
        partitionIds: ["p2"],
        elementCount: 1,
        minHeight: 5,
        maxHeight: 5,
      },
    ],
    objects: [
      {
        id: "obj:0",
        spaceId: "space-1",
        state: "present",
        partitionIds: ["p0"],
      },
      {
        id: "obj:1",
        spaceId: "space-1",
        state: "present",
        partitionIds: ["p0"],
      },
    ],
  },
  topology: {
    nodes: [
      { id: "A", spaceId: "space-1", kind: "region" },
      { id: "B", spaceId: "space-1", kind: "region" },
    ],
    edges: [
      {
        id: "e1",
        from: "A",
        to: "B",
        relation: "transition_link",
        direction: "forward",
        candidate: false,
      },
    ],
    unknownSeams: [
      {
        id: "s1",
        partitionId: "p0",
        neighborPartitionId: "p1",
        direction: "max-x",
        reason: "unobserved",
      },
    ],
  },
});

const right = projection("b", {
  geometry: {
    representation: "heightfield",
    freeRegions: [],
    boundaries: [],
    unknowns: [
      {
        id: "u1",
        partitionIds: ["p0"],
        elementCount: 1,
        reason: "unobserved",
        boundary: "unread",
      },
      {
        id: "u2",
        partitionIds: ["p1"],
        elementCount: 1,
        reason: "unobserved",
        boundary: "unread",
      },
    ],
    surfaces: [
      {
        id: "surface:0",
        spaceId: "space-1",
        partitionIds: ["p0"],
        elementCount: 2,
        minHeight: 1,
        maxHeight: 3,
      },
      {
        id: "surface:1",
        spaceId: "space-1",
        partitionIds: ["p1"],
        elementCount: 1,
        minHeight: 1,
        maxHeight: 1,
      },
      {
        id: "surface:2",
        spaceId: "space-1",
        partitionIds: ["p2"],
        elementCount: 1,
        minHeight: 5,
        maxHeight: 5,
      },
    ],
    objects: [
      {
        id: "obj:0",
        spaceId: "space-1",
        state: "unknown",
        partitionIds: ["p0"],
      },
      {
        id: "obj:1",
        spaceId: "space-1",
        state: "present",
        partitionIds: ["p0"],
      },
    ],
  },
  topology: {
    nodes: [
      { id: "A", spaceId: "space-1", kind: "region" },
      { id: "C", spaceId: "space-1", kind: "region" },
    ],
    edges: [
      {
        id: "e2",
        from: "A",
        to: "C",
        relation: "transition_link",
        direction: "forward",
        candidate: false,
      },
    ],
    unknownSeams: [
      {
        id: "s1",
        partitionId: "p0",
        neighborPartitionId: "p1",
        direction: "max-x",
        reason: "unobserved",
      },
      {
        id: "s2",
        partitionId: "p1",
        neighborPartitionId: "p2",
        direction: "max-x",
        reason: "unobserved",
      },
    ],
  },
  assessment: "undetermined",
  completion: "partial",
  validity: "changed",
});

test("comparison reports representation, counts, summaries and identity changes", () => {
  const comparison = compareProjections(left, right, 64);
  assert.equal(comparison.mode, "change-summary");
  const subjects = comparison.changes.map((change) => change.subject);
  assert.ok(subjects.includes("geometry.representation"));
  assert.ok(subjects.includes("geometry.freeRegions"));
  assert.ok(subjects.includes("geometry.surface:surface:0"));
  assert.ok(subjects.includes("geometry.surface:surface:1"));
  assert.ok(subjects.includes("geometry.object:obj:0"));
  assert.ok(subjects.includes("topology.node:B"));
  assert.ok(subjects.includes("topology.node:C"));
  assert.ok(subjects.includes("topology.edge:e1"));
  assert.ok(subjects.includes("topology.edge:e2"));
  assert.ok(subjects.includes("assessment"));
  assert.ok(subjects.includes("completion"));
  assert.ok(subjects.includes("validity"));
});

test("reusing a request key evicts the previous projection entry", () => {
  const cache = new SpatialProjectionCache();
  const first = projection("first");
  const second = projection("second");
  cache.put(first, "request-1");
  cache.put(second, "request-1");
  assert.equal(cache.getById(first.ref.resourceId), undefined);
  assert.equal(
    cache.getByRequest("request-1")?.ref.resourceId,
    second.ref.resourceId,
  );
  assert.equal(cache.stats().entries, 1);
});

test("comparison is bounded and identifies the same projection", () => {
  const limited = compareProjections(left, right, 1);
  assert.equal(limited.changes.length, 1);
  assert.equal(
    limited.note,
    "change list reached the configured limit; more changes may exist",
  );

  const same = compareProjections(left, left, 64);
  assert.deepEqual(same.changes, []);
  assert.equal(same.note, "the refs identify the same projection");

  const zeroBudget = compareProjections(left, right, 0);
  assert.deepEqual(zeroBudget.changes, []);
  assert.equal(
    zeroBudget.note,
    "change list reached the configured limit; more changes may exist",
  );

  const empty = projection("empty", {
    geometry: {
      representation: "grid-2d",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
    },
  });
  const withSurface = projection("surface", {
    geometry: {
      representation: "heightfield",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
      surfaces: [
        {
          id: "surface:new",
          spaceId: "space-1",
          partitionIds: ["p0"],
          elementCount: 1,
          minHeight: 1,
          maxHeight: 1,
        },
      ],
    },
  });
  const appeared = compareProjections(empty, withSurface, 1);
  assert.equal(appeared.changes.length, 1);
  assert.equal(
    appeared.note,
    "change list reached the configured limit; more changes may exist",
  );
});
