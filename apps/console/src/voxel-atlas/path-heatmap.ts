/**
 * Pure geometry and encoding helpers for the 3D corridor path heatmap.
 *
 * The corridor lattice stores a 26-bit neighbor mask per bucket. Bit `i`
 * corresponds to the offset at `CORRIDOR_NEIGHBORS[i]`, derived by skipping the
 * origin slot in a 3x3x3 scan ordered by dx, dy, then dz. Everything here is
 * read-only observability: it derives display geometry from recorded history.
 */

import type { HeightRange } from "./height-slider";
import type { PathHeatCell } from "./types";

export const CORRIDOR_FLAG_DOORWAY = 1;

/** Direction offsets for bit indexes 0..25. */
const CORRIDOR_NEIGHBORS: readonly (readonly [number, number, number])[] =
  Array.from({ length: 26 }, (_, index) => {
    const slot = index < 13 ? index : index + 1;
    return [
      Math.floor(slot / 9) - 1,
      (Math.floor((slot % 9) / 3)) - 1,
      (slot % 3) - 1,
    ] as const;
  });

function corridorBitIndex(dx: number, dy: number, dz: number): number {
  const slot = (dx + 1) * 9 + (dy + 1) * 3 + (dz + 1);
  return slot < 13 ? slot : slot - 1;
}

const bucketKey = (cell: PathHeatCell): string =>
  `${cell.bx},${cell.by},${cell.bz}`;

const unorderedPairKey = (a: PathHeatCell, b: PathHeatCell): string => {
  const keyA = bucketKey(a);
  const keyB = bucketKey(b);
  return keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
};

export interface PathHeatEdge {
  readonly from: PathHeatCell;
  readonly to: PathHeatCell;
  readonly maxHits: number;
  readonly bidirectional: boolean;
}

/** Keeps only buckets with observed passages inside the active height slice. */
export function filterVisiblePathHeatCells(
  cells: readonly PathHeatCell[],
  heightRange: HeightRange | null
): PathHeatCell[] {
  return cells.filter(
    (cell) =>
      cell.hits > 0 &&
      (heightRange === null ||
        (cell.y >= heightRange.minY && cell.y <= heightRange.maxY))
  );
}

/**
 * Decodes `outMask` into deduplicated undirected corridor segments between
 * visible buckets. Missing neighbors outside the slice are simply skipped.
 */
export function buildPathHeatEdges(
  cells: readonly PathHeatCell[]
): PathHeatEdge[] {
  const byBucket = new Map<string, PathHeatCell>();
  for (const cell of cells) byBucket.set(bucketKey(cell), cell);

  const seenPairs = new Set<string>();
  const edges: PathHeatEdge[] = [];
  for (const from of cells) {
    CORRIDOR_NEIGHBORS.forEach(([dx, dy, dz], bit) => {
      if ((from.outMask & (1 << bit)) === 0) return;
      const to = byBucket.get(`${from.bx + dx},${from.by + dy},${from.bz + dz}`);
      if (to === undefined) return;
      const pairKey = unorderedPairKey(from, to);
      if (seenPairs.has(pairKey)) return;
      seenPairs.add(pairKey);
      const reverseBit = corridorBitIndex(-dx, -dy, -dz);
      edges.push({
        from,
        to,
        maxHits: Math.max(from.hits, to.hits),
        bidirectional: (to.outMask & (1 << reverseBit)) !== 0,
      });
    });
  }
  return edges;
}

/** Logarithmic 0..1 intensity so rare and heavily used corridors both read. */
export function pathHeatNormalized(hits: number, maxHits: number): number {
  if (hits <= 0) return 0;
  if (maxHits <= 1) return 0.5;
  return Math.min(1, Math.max(0, Math.log(hits) / Math.log(maxHits)));
}

const PATH_HEAT_STOPS: readonly (readonly [number, readonly [number, number, number]])[] = [
  [0, [14, 165, 233]],
  [0.35, [34, 197, 94]],
  [0.7, [245, 158, 11]],
  [1, [239, 68, 68]],
];

/** Smooth cool-to-hot gradient returned as normalized sRGB components. */
export function pathHeatColorRgb(
  t: number
): readonly [number, number, number] {
  const clamped = Math.min(1, Math.max(0, t));
  for (let index = 1; index < PATH_HEAT_STOPS.length; index += 1) {
    const [endPos, endColor] = PATH_HEAT_STOPS[index]!;
    const [startPos, startColor] = PATH_HEAT_STOPS[index - 1]!;
    if (clamped > endPos) continue;
    const ratio =
      endPos === startPos ? 0 : (clamped - startPos) / (endPos - startPos);
    return [
      (startColor[0] + (endColor[0] - startColor[0]) * ratio) / 255,
      (startColor[1] + (endColor[1] - startColor[1]) * ratio) / 255,
      (startColor[2] + (endColor[2] - startColor[2]) * ratio) / 255,
    ];
  }
  const lastColor = PATH_HEAT_STOPS[PATH_HEAT_STOPS.length - 1]![1];
  return [lastColor[0] / 255, lastColor[1] / 255, lastColor[2] / 255];
}

/** Population count of the 26 corridor direction bits. */
export function countOutgoingCorridorDirections(outMask: number): number {
  let count = 0;
  for (let bit = 0; bit < 26; bit += 1) {
    if ((outMask & (1 << bit)) !== 0) count += 1;
  }
  return count;
}
