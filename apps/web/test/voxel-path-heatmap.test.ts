import { describe, expect, it } from "vitest";
import {
  parseVoxelRegionData,
  ResponseValidationError,
} from "@ludensagent/web/api/validate";
import {
  buildPathHeatEdges,
  CORRIDOR_FLAG_DOORWAY,
  countOutgoingCorridorDirections,
  filterVisiblePathHeatCells,
  pathHeatColorRgb,
  pathHeatNormalized,
  type PathHeatEdge,
} from "../src/voxel-atlas/path-heatmap";
import type { PathHeatCell } from "../src/voxel-atlas/types";
import { voxelRegionSample } from "./api-samples";

function cell(
  overrides: Partial<PathHeatCell> &
    Pick<PathHeatCell, "bx" | "by" | "bz" | "x" | "y" | "z">
): PathHeatCell {
  return { outMask: 0, hits: 1, lastVisitedAt: 0, flags: 0, ...overrides };
}

/** Direction bit indexes decoded from the documented 3x3x3 skip-origin scan. */
const BITS = {
  negativeX: 4,
  positiveY: 15,
  positiveZ: 13,
  diagonalPositiveXY: 24,
  reverseDiagonalXY: 1,
  positiveX: 21,
} as const;

function summarize(edges: readonly PathHeatEdge[]) {
  return edges.map((edge) => ({
    from: [edge.from.bx, edge.from.by, edge.from.bz],
    to: [edge.to.bx, edge.to.by, edge.to.bz],
    maxHits: edge.maxHits,
    bidirectional: edge.bidirectional,
  }));
}

describe("filterVisiblePathHeatCells", () => {
  const cells = [
    cell({ bx: 0, by: 0, bz: 0, x: 0, y: 10, z: 0, hits: 4 }),
    cell({ bx: 1, by: 0, bz: 0, x: 1, y: 10, z: 0, hits: 0 }),
    cell({ bx: 2, by: 0, bz: 1, x: 2, y: 12, z: 1, hits: 2 }),
  ];

  it.each([
    ["keeps every positive-hit cell when unsliced", null, ["0,0,0", "2,0,1"]],
    [
      "keeps only cells inside the height slice and drops zero-hit cells",
      { minY: 10, maxY: 10 },
      ["0,0,0"],
    ],
    ["returns nothing for an empty slice", { minY: 11, maxY: 11 }, []],
  ] as const)("%s", (_name, heightRange, expected) => {
    expect(
      filterVisiblePathHeatCells(cells, heightRange).map(
        (entry) => `${entry.bx},${entry.by},${entry.bz}`
      )
    ).toEqual(expected);
  });
});

describe("buildPathHeatEdges", () => {
  it.each([
    {
      name: "decodes a horizontal +x bit and deduplicates the reverse +x pairing",
      cells: [
        cell({
          bx: 0,
          by: 0,
          bz: 0,
          x: 0,
          y: 0,
          z: 0,
          hits: 2,
          outMask: 1 << BITS.positiveX,
        }),
        cell({
          bx: 1,
          by: 0,
          bz: 0,
          x: 1,
          y: 0,
          z: 0,
          hits: 5,
          outMask: 1 << BITS.negativeX,
        }),
      ],
      expected: [
        { from: [0, 0, 0], to: [1, 0, 0], maxHits: 5, bidirectional: true },
      ],
    },
    {
      name: "decodes a vertical +y bit as unidirectional when the reverse bit is clear",
      cells: [
        cell({
          bx: 0,
          by: 0,
          bz: 0,
          x: 0,
          y: 0,
          z: 0,
          outMask: 1 << BITS.positiveY,
        }),
        cell({ bx: 0, by: 1, bz: 0, x: 0, y: 1, z: 0, hits: 3 }),
      ],
      expected: [
        { from: [0, 0, 0], to: [0, 1, 0], maxHits: 3, bidirectional: false },
      ],
    },
    {
      name: "decodes a +z bit across the skipped origin slot (index 13)",
      cells: [
        cell({
          bx: 0,
          by: 0,
          bz: 0,
          x: 0,
          y: 0,
          z: 0,
          outMask: 1 << BITS.positiveZ,
        }),
        cell({ bx: 0, by: 0, bz: 1, x: 0, y: 0, z: 1, hits: 2 }),
      ],
      expected: [
        { from: [0, 0, 0], to: [0, 0, 1], maxHits: 2, bidirectional: false },
      ],
    },
    {
      name: "decodes a diagonal +x+y neighbor and its reverse bit",
      cells: [
        cell({
          bx: 0,
          by: 0,
          bz: 0,
          x: 0,
          y: 0,
          z: 0,
          outMask: 1 << BITS.diagonalPositiveXY,
        }),
        cell({
          bx: 1,
          by: 1,
          bz: 0,
          x: 1,
          y: 1,
          z: 0,
          outMask: 1 << BITS.reverseDiagonalXY,
        }),
      ],
      expected: [
        { from: [0, 0, 0], to: [1, 1, 0], maxHits: 1, bidirectional: true },
      ],
    },
    {
      name: "skips bits whose neighbor is outside the visible slice",
      cells: [
        cell({
          bx: 0,
          by: 0,
          bz: 0,
          x: 0,
          y: 0,
          z: 0,
          outMask: 1 << BITS.positiveX,
        }),
      ],
      expected: [],
    },
  ])("$name", ({ cells, expected }) => {
    expect(summarize(buildPathHeatEdges(cells))).toEqual(expected);
  });
});

describe("pathHeatNormalized", () => {
  it.each([
    ["non-positive hits collapse to zero", 0, 10, 0],
    ["negative hits collapse to zero", -3, 10, 0],
    ["a single-hit maximum reads as half intensity", 1, 1, 0.5],
    ["the minimum hit at a larger maximum is zero", 1, 5, 0],
    ["the maximum hit reads as full intensity", 5, 5, 1],
    ["the logarithmic midpoint is 0.5", 25, 625, 0.5],
    ["hits above the maximum clamp to 1", 10, 5, 1],
  ] as const)("%s", (_name, hits, maxHits, expected) => {
    expect(pathHeatNormalized(hits, maxHits)).toBeCloseTo(expected, 10);
  });
});

describe("pathHeatColorRgb", () => {
  it.each([
    ["cool sky blue at 0", 0, [14, 165, 233]],
    ["emerald at 0.35", 0.35, [34, 197, 94]],
    ["amber at 0.7", 0.7, [245, 158, 11]],
    ["hot red at 1", 1, [239, 68, 68]],
  ] as const)("%s", (_name, t, rgb) => {
    const [r, g, b] = pathHeatColorRgb(t);
    expect(r * 255).toBeCloseTo(rgb[0], 6);
    expect(g * 255).toBeCloseTo(rgb[1], 6);
    expect(b * 255).toBeCloseTo(rgb[2], 6);
  });

  it("interpolates between stops and clamps outside 0..1", () => {
    const [r, g, b] = pathHeatColorRgb(0.175);
    expect(r * 255).toBeCloseTo(24, 6);
    expect(g * 255).toBeCloseTo(181, 6);
    expect(b * 255).toBeCloseTo(163.5, 6);
    expect(pathHeatColorRgb(-1)).toEqual(pathHeatColorRgb(0));
    expect(pathHeatColorRgb(2)).toEqual(pathHeatColorRgb(1));
  });
});

describe("countOutgoingCorridorDirections", () => {
  it.each([
    ["empty mask", 0, 0],
    ["two set bits", (1 << BITS.positiveX) | (1 << BITS.negativeX), 2],
    ["all 26 corridor bits", (1 << 26) - 1, 26],
    ["a bit outside the corridor range is ignored", 1 << 26, 0],
  ] as const)("%s", (_name, outMask, expected) => {
    expect(countOutgoingCorridorDirections(outMask)).toBe(expected);
  });
});

describe("parseVoxelRegionData path heat", () => {
  const heatCell = {
    bx: 0,
    by: 0,
    bz: 0,
    x: 1,
    y: 64,
    z: 2,
    outMask: 1 << BITS.positiveX,
    hits: 7,
    lastVisitedAt: 1_700_000_000_000,
    flags: CORRIDOR_FLAG_DOORWAY,
  };

  it("omits pathHeatmap for legacy payloads", () => {
    const { pathHeatmap: _heatmap, ...legacy } = voxelRegionSample;
    expect(parseVoxelRegionData(legacy).pathHeatmap).toBeUndefined();
  });

  it("decodes a present pathHeatmap array", () => {
    const parsed = parseVoxelRegionData({
      ...voxelRegionSample,
      pathHeatmap: [heatCell],
    });
    expect(parsed.pathHeatmap).toEqual([heatCell]);
  });

  it("rejects malformed heat cells", () => {
    const { flags: _flags, ...missingFlags } = heatCell;
    expect(() =>
      parseVoxelRegionData({
        ...voxelRegionSample,
        pathHeatmap: [missingFlags],
      })
    ).toThrow(ResponseValidationError);
  });
});
