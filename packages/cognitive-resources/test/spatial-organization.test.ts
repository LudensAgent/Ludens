import test from "node:test";
import assert from "node:assert/strict";

import {
  SPATIAL_DEFAULT_LIMITS,
  type SpatialGeometryView,
  type SpatialTopologyView,
} from "@ludensagent/cognitive-resources/spatial";
import { buildOrganization } from "@ludensagent/cognitive-resources/spatial/organization/build";
import {
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";

function scopeFor(spaceId = "space-1") {
  return makeScope({
    providerId: "spatial:organization",
    spaceId,
    representation: "grid-2d",
    frameRef: resourceRef(
      "spatial:organization",
      "spatial-frame",
      "frame-1",
      "f1",
    ),
  });
}

function geometryWith(
  regions: readonly { id: string; spaceId: string }[],
): SpatialGeometryView {
  return {
    representation: "grid-2d",
    freeRegions: regions.map((region, index) => ({
      id: region.id,
      label: index,
      kind: "free",
      spaceId: region.spaceId,
      partitionIds: ["p0"],
      elementCount: 1,
      spans: [],
    })),
    boundaries: [],
    unknowns: [],
  };
}

test("organization groups units by declared space and explicit transitions only", () => {
  const scope = scopeFor();
  const geometry = geometryWith([
    { id: "region:0", spaceId: "floor-1" },
    { id: "region:1", spaceId: "floor-2" },
  ]);
  const topology: SpatialTopologyView = {
    nodes: [
      { id: "region:0", spaceId: "floor-1", kind: "region" },
      { id: "region:1", spaceId: "floor-2", kind: "region" },
    ],
    edges: [
      {
        id: "stairs",
        from: "region:0",
        to: "region:1",
        relation: "transition_link",
        direction: "forward",
        candidate: false,
      },
      {
        id: "opening",
        from: "region:0",
        to: "region:1",
        relation: "geometrically_connected",
        direction: "bidirectional",
        candidate: false,
      },
    ],
    unknownSeams: [],
  };
  const result = buildOrganization({
    scope,
    geometry,
    topology,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  const spaceGroups = result.organization.groups.filter(
    (group) => group.level === "structure",
  );
  assert.equal(spaceGroups.length, 2);
  assert.equal(result.organization.groups.length, 3);
  const overview = result.organization.groups.find(
    (group) => group.level === "overview",
  );
  assert.ok(overview !== undefined);
  assert.equal(overview.memberIds.length, 2);
  assert.ok(
    spaceGroups.every((group) => group.parentId === overview.id),
  );
  assert.ok(
    result.organization.relations.every(
      (relation) => relation.kind === "part_of",
    ),
  );
  assert.equal(result.partialReasons.length, 0);
});

test("organization keeps one scale when no explicit transition exists", () => {
  const result = buildOrganization({
    scope: scopeFor(),
    geometry: geometryWith([
      { id: "region:0", spaceId: "space-1" },
      { id: "region:1", spaceId: "space-1" },
    ]),
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.equal(result.organization.groups.length, 1);
  assert.equal(result.organization.groups[0]?.level, "structure");
  assert.equal(result.organization.groups[0]?.memberCount, 2);
  assert.equal(
    result.organization.relations.filter(
      (relation) => relation.kind === "part_of",
    ).length,
    2,
  );
});

test("organization is bounded and reports a budget gap instead of dropping units silently", () => {
  const result = buildOrganization({
    scope: scopeFor(),
    geometry: geometryWith([
      { id: "region:0", spaceId: "floor-1" },
      { id: "region:1", spaceId: "floor-2" },
    ]),
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 1 },
  });
  assert.equal(result.organization.groups.length, 1);
  assert.ok(result.partialReasons.includes("budget"));
});

test("organization includes surfaces and native objects and bounds members/relations", () => {
  const geometry: SpatialGeometryView = {
    representation: "heightfield",
    freeRegions: [],
    boundaries: [],
    unknowns: [],
    surfaces: [
      {
        id: "surface:0",
        spaceId: "space-1",
        partitionIds: ["p0"],
        elementCount: 1,
        minHeight: 1,
        maxHeight: 1,
      },
    ],
    objects: [
      {
        id: "obj:0",
        spaceId: "space-1",
        state: "present",
        partitionIds: ["p0"],
      },
    ],
  };
  const result = buildOrganization({
    scope: scopeFor(),
    geometry,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.equal(result.organization.groups[0]?.memberIds.length, 2);
  assert.ok(
    result.organization.groups[0]?.memberIds.includes("surface:0"),
  );
  assert.ok(result.organization.groups[0]?.memberIds.includes("obj:0"));

  const memberCapped = buildOrganization({
    scope: scopeFor(),
    geometry,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxElements: 1 },
  });
  assert.ok(memberCapped.partialReasons.includes("budget"));

  const relationCapped = buildOrganization({
    scope: scopeFor(),
    geometry,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxRelationCandidates: 0 },
  });
  assert.ok(relationCapped.partialReasons.includes("budget"));
});

test("organization bounds transition overview groups", () => {
  const topology: SpatialTopologyView = {
    nodes: [
      { id: "A", spaceId: "floor-1", kind: "region" },
      { id: "B", spaceId: "floor-2", kind: "region" },
    ],
    edges: [
      {
        id: "stairs",
        from: "A",
        to: "B",
        relation: "transition_link",
        direction: "forward",
        candidate: false,
      },
    ],
    unknownSeams: [],
  };
  const result = buildOrganization({
    scope: scopeFor(),
    topology,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxGraphNodes: 2 },
  });
  assert.equal(result.organization.groups.length, 2);
  assert.ok(result.partialReasons.includes("budget"));

  const relationCapped = buildOrganization({
    scope: scopeFor(),
    topology,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxRelationCandidates: 3 },
  });
  assert.ok(relationCapped.partialReasons.includes("budget"));

  const memberCapped = buildOrganization({
    scope: scopeFor(),
    topology,
    limits: { ...SPATIAL_DEFAULT_LIMITS, maxElements: 1 },
  });
  assert.ok(memberCapped.partialReasons.includes("budget"));
});

test("external space nodes do not create organization components", () => {
  const topology: SpatialTopologyView = {
    nodes: [
      { id: "A", spaceId: "floor-1", kind: "region" },
      { id: "space:floor-2", spaceId: "floor-2", kind: "space" },
    ],
    edges: [
      {
        id: "stairs",
        from: "A",
        to: "space:floor-2",
        relation: "transition_link",
        direction: "forward",
        candidate: false,
      },
    ],
    unknownSeams: [],
  };
  const result = buildOrganization({
    scope: scopeFor(),
    topology,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.equal(result.organization.groups.length, 1);
  assert.equal(
    result.organization.groups.filter(
      (group) => group.level === "overview",
    ).length,
    0,
  );
});

test("zero organization budgets produce partial empty views", () => {
  const result = buildOrganization({
    scope: scopeFor(),
    geometry: geometryWith([{ id: "region:0", spaceId: "space-1" }]),
    limits: {
      ...SPATIAL_DEFAULT_LIMITS,
      maxGraphNodes: 0,
      maxElements: 0,
      maxRelationCandidates: 0,
    },
  });
  assert.deepEqual(result.organization.groups, []);
  assert.ok(result.partialReasons.includes("budget"));
});

test("absent objects are not organization members", () => {
  const result = buildOrganization({
    scope: scopeFor(),
    geometry: {
      representation: "native-geometry",
      freeRegions: [],
      boundaries: [],
      unknowns: [],
      objects: [
        {
          id: "obj:absent",
          spaceId: "space-1",
          state: "absent",
          partitionIds: ["p0"],
        },
      ],
    },
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.deepEqual(result.organization.groups, []);
  assert.deepEqual(result.organization.relations, []);
});

test("organization supports topology-only units and an empty projection", () => {
  const topology: SpatialTopologyView = {
    nodes: [
      { id: "A", spaceId: "graph", kind: "region" },
      { id: "B", spaceId: "graph", kind: "region" },
    ],
    edges: [],
    unknownSeams: [],
  };
  const result = buildOrganization({
    scope: scopeFor("graph"),
    topology,
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.equal(result.organization.groups.length, 1);
  assert.deepEqual(result.organization.groups[0]?.memberIds, ["A", "B"]);

  const empty = buildOrganization({
    scope: scopeFor(),
    limits: SPATIAL_DEFAULT_LIMITS,
  });
  assert.deepEqual(empty.organization.groups, []);
  assert.deepEqual(empty.organization.relations, []);
});
