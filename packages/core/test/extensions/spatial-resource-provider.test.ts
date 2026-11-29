import assert from "node:assert/strict";
import test from "node:test";

import {
  SPATIAL_DEFAULT_LIMITS, createSpatialCognitionProvider, createSpatialFactsBridge,
  type SpatialAnchorFact,
} from "@ludens/cognitive-resources/spatial";
import { createResourceService } from "@ludens/core/extensions/resources.ts";
import { createSpatialResourceProvider } from "@ludens/core/extensions/spatial-resource-provider.ts";
import {
  createFakeGridProvider, emptyDiagnostics, makeBinding, makeScope, resourceRef,
} from "../../../cognitive-resources/test/spatial-fake-providers.ts";
import { TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

test("spatial queries identify self-placed routes within the returned anchor sample", async () => {
  const providerId = "spatial:survey";
  const frameRef = resourceRef(providerId, "spatial-frame", "frame-1", "f1");
  const grid = createFakeGridProvider({ providerId, frameRef, cells: { "0,0": "empty" } });
  const scope = makeScope({ providerId, spaceId: grid.spaceId, representation: "grid-2d", frameRef });
  const anchors: SpatialAnchorFact[] = Array.from({ length: 12 }, (_, x) => ({
    id: `a${x}`, category: "place", coordinates: [x, 0], observedAt: 1,
    label: x < 7 ? `outcrop-${x}` : `route-${x}`, origin: x < 7 ? "observed" : "self_placed",
    note: x < 7 ? "A detailed survey of the corridor. ".repeat(5) : "Return marker.",
  }));
  const facts = createSpatialFactsBridge({
    binding: makeBinding({ providerId }),
    port: {
      ...grid,
      async searchAnchors({ query, limit }) {
        const matches = anchors.filter(anchor => !query || anchor.label.includes(query));
        const sample = matches.slice(0, limit);
        return { anchors: sample, totalMatched: matches.length, truncated: sample.length < matches.length, diagnostics: emptyDiagnostics() };
      },
    },
  });
  const provider = createSpatialCognitionProvider({ facts });
  for (const [query, maxContentChars, header, routes] of [
    ["outcrop", undefined, "remembered anchors (cross-distance, observed only, 7):", []],
    ["route", undefined, "remembered anchors (cross-distance, observed only, 5, 5 self-placed):", ["route-7", "route-8", "route-9", "route-10", "route-11"]],
    ["unseen region", undefined, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 10 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
    ["unseen region", 700, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 6 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
    ["unseen region", 1_200, 'no anchors matched "unseen region"; other remembered anchors (cross-distance, observed only, showing 6 of 12, 3 self-placed):', ["route-7", "route-8", "route-9"]],
  ] as const) {
    const spatial = createSpatialResourceProvider({
      provider, facts, scope, resourceScope: { type: "world", worldId: scope.worldId },
      target: { kind: "metric-window", bounds: { kind: "bounds-2d", frameRef, min: [0, 0], max: [0, 0] } },
      limits: SPATIAL_DEFAULT_LIMITS, maxContentChars,
    });
    const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([spatial]) });
    const result = await service.query({ source: "spatial", query }, service.createCallContext());
    if (maxContentChars !== undefined) assert.equal(result.truncated, true, query);
    const lines = result.entries[0]?.content.split("\n") ?? [];
    assert.equal(lines.find(line => line.includes("remembered anchors (")), header, query);
    assert.deepEqual(lines.filter(line => line.includes("[self-placed]")).map(line => line.split(" ")[2]), routes, query);
  }
});
