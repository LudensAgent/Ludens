/**
 * Game-agnostic broad spatial recall over coarse partition summaries.
 *
 * Filters observed partition digests against a structural predicate, clusters
 * contiguous partitions into macro regions, aggregates morphology and tags,
 * and returns ranked historical memory leads without asserting live state.
 */

import {
  SPATIAL_FACTS_LIMITS,
  type SpatialPartitionSummary,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";
import type { SpatialBounds } from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialRecalledRegion,
  SpatialRecalledRegionTag,
  SpatialRecallPredicate,
} from "@ludensagent/cognitive-resources/spatial/contracts/query";

const DEFAULT_RECALL_LIMIT = 6;
const ENCLOSED_MIN_RATIO = 0.35;
const OPEN_MAX_RATIO = 0.25;
const NATURAL_MAX_MODIFIED_RATIO = 0.05;
const FRONTIER_MIN_RATIO = 0.1;
const POINT_CLUSTER_RADIUS = 24;
const MAX_DOMINANT_TAGS = 6;

export interface EvaluateSpatialRecallResult {
  readonly regions: readonly SpatialRecalledRegion[];
  readonly matchedPartitions: number;
  readonly totalRegions: number;
  readonly truncated: boolean;
}

interface MatchedPartition {
  readonly summary: SpatialPartitionSummary;
  readonly matchedTagCount: number;
  readonly signal: number;
}

function matchesTagPattern(tag: string, pattern: string): boolean {
  const normalizedTag = tag.toLowerCase();
  const normalizedPattern = pattern.toLowerCase();
  if (normalizedPattern.endsWith("*")) {
    const prefix = normalizedPattern.slice(0, -1);
    return prefix.length > 0 && normalizedTag.startsWith(prefix);
  }
  if (normalizedPattern.startsWith("*")) {
    const suffix = normalizedPattern.slice(1);
    return suffix.length > 0 && normalizedTag.endsWith(suffix);
  }
  return normalizedTag === normalizedPattern;
}

function distanceBetween(left: readonly number[], right: readonly number[]): number | undefined {
  if (left.length !== right.length || left.length === 0) return undefined;
  let sumSq = 0;
  for (let i = 0; i < left.length; i += 1) {
    const delta = left[i]! - right[i]!;
    sumSq += delta * delta;
  }
  return Math.sqrt(sumSq);
}

function matchPartition(
  summary: SpatialPartitionSummary,
  predicate: SpatialRecallPredicate,
): MatchedPartition | null {
  if (predicate.enclosure === "enclosed") {
    if (summary.enclosedRatio === undefined || summary.enclosedRatio < ENCLOSED_MIN_RATIO) {
      return null;
    }
  } else if (predicate.enclosure === "open") {
    if (summary.enclosedRatio === undefined || summary.enclosedRatio > OPEN_MAX_RATIO) {
      return null;
    }
  }

  if (predicate.minOpenCount !== undefined) {
    if (summary.openCount === undefined || summary.openCount < predicate.minOpenCount) {
      return null;
    }
  }

  if (predicate.minWalkableCount !== undefined) {
    if (summary.walkableCount === undefined || summary.walkableCount < predicate.minWalkableCount) {
      return null;
    }
  }

  if (predicate.minHorizontalSpan !== undefined) {
    if (
      summary.maxHorizontalSpan === undefined ||
      summary.maxHorizontalSpan < predicate.minHorizontalSpan
    ) {
      return null;
    }
  }

  if (predicate.minVerticalClearance !== undefined) {
    if (
      summary.verticalClearanceRange === undefined ||
      summary.verticalClearanceRange[1] < predicate.minVerticalClearance
    ) {
      return null;
    }
  }

  if (predicate.maxTerrainRelief !== undefined) {
    if (
      summary.terrainRelief === undefined ||
      summary.terrainRelief > predicate.maxTerrainRelief
    ) {
      return null;
    }
  }

  if (predicate.elevationRange !== undefined) {
    if (summary.elevationRange === undefined) return null;
    const [reqMin, reqMax] = predicate.elevationRange;
    const [obsMin, obsMax] = summary.elevationRange;
    if (obsMax < reqMin || obsMin > reqMax) return null;
  }

  if (predicate.activity === "natural") {
    if (
      summary.modifiedRatio !== undefined &&
      summary.modifiedRatio > NATURAL_MAX_MODIFIED_RATIO
    ) {
      return null;
    }
  } else if (predicate.activity === "modified") {
    if (
      summary.modifiedRatio === undefined ||
      summary.modifiedRatio <= NATURAL_MAX_MODIFIED_RATIO
    ) {
      return null;
    }
  } else if (predicate.activity === "traversed") {
    if (summary.traversedRatio === undefined || summary.traversedRatio <= 0) {
      return null;
    }
  } else if (predicate.activity === "untraversed") {
    if (summary.traversedRatio !== undefined && summary.traversedRatio > 0) {
      return null;
    }
  } else if (predicate.activity === "frontier") {
    if (summary.frontierRatio === undefined || summary.frontierRatio < FRONTIER_MIN_RATIO) {
      return null;
    }
  }

  const tagEntries = summary.tags === undefined ? [] : Object.entries(summary.tags);

  if (predicate.excludeTags !== undefined && predicate.excludeTags.length > 0) {
    for (const [tag, count] of tagEntries) {
      if (count <= 0) continue;
      if (predicate.excludeTags.some((pattern) => matchesTagPattern(tag, pattern))) {
        return null;
      }
    }
  }

  if (predicate.hazardTags !== undefined && predicate.hazardTags.length > 0) {
    const observedHazards = summary.hazardTags ?? [];
    const hasHazard = predicate.hazardTags.some((pattern) =>
      observedHazards.some((hazard) => matchesTagPattern(hazard, pattern)),
    );
    if (!hasHazard) return null;
  }

  let matchedTagCount = 0;
  if (predicate.includeTags !== undefined && predicate.includeTags.length > 0) {
    const matchAll = predicate.tagMatch === "all";
    const matchedTagKeys = new Set<string>();
    for (const pattern of predicate.includeTags) {
      let patternMatched = false;
      for (const [tag, count] of tagEntries) {
        if (count > 0 && matchesTagPattern(tag, pattern)) {
          patternMatched = true;
          matchedTagKeys.add(tag);
        }
      }
      if (matchAll && !patternMatched) return null;
    }
    if (matchedTagKeys.size === 0) return null;
    for (const [tag, count] of tagEntries) {
      if (matchedTagKeys.has(tag)) matchedTagCount += count;
    }
    const minTagCount = predicate.minTagCount ?? 1;
    if (matchedTagCount < minTagCount) return null;
  }

  const morphologySignal =
    Math.log2(1 + (summary.walkableCount ?? summary.openCount ?? 0)) +
    (summary.maxHorizontalSpan ?? 0) * 0.4 +
    (summary.enclosedRatio !== undefined && predicate.enclosure === "enclosed"
      ? summary.enclosedRatio * 2
      : 0) +
    (summary.frontierRatio !== undefined && predicate.activity === "frontier"
      ? summary.frontierRatio * 3
      : 0);
  const tagSignal = matchedTagCount > 0 ? Math.log2(1 + matchedTagCount) * 1.5 : 0;

  return {
    summary,
    matchedTagCount,
    signal: Math.max(0.5, morphologySignal + tagSignal),
  };
}

function boundsTouch(left: SpatialBounds, right: SpatialBounds): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "bounds-2d" && right.kind === "bounds-2d") {
    return (
      left.max[0] + 1 >= right.min[0] &&
      right.max[0] + 1 >= left.min[0] &&
      left.max[1] + 1 >= right.min[1] &&
      right.max[1] + 1 >= left.min[1]
    );
  }
  if (left.kind === "bounds-3d" && right.kind === "bounds-3d") {
    return (
      left.max[0] + 1 >= right.min[0] &&
      right.max[0] + 1 >= left.min[0] &&
      left.max[1] + 1 >= right.min[1] &&
      right.max[1] + 1 >= left.min[1] &&
      left.max[2] + 1 >= right.min[2] &&
      right.max[2] + 1 >= left.min[2]
    );
  }
  return false;
}

function partitionsAdjacent(
  left: SpatialPartitionSummary,
  right: SpatialPartitionSummary,
): boolean {
  if (left.bounds !== undefined && right.bounds !== undefined) {
    return boundsTouch(left.bounds, right.bounds);
  }
  const dist = distanceBetween(left.center, right.center);
  return dist !== undefined && dist <= POINT_CLUSTER_RADIUS;
}

function clusterMatchedPartitions(
  matched: readonly MatchedPartition[],
): readonly (readonly MatchedPartition[])[] {
  if (matched.length === 0) return [];
  // Sort by primary axis min (or center[0]) so bounds adjacency checks can
  // sweep forward and terminate early without an O(N^2) full scan.
  const ordered = [...matched].sort((a, b) => {
    const aMin = a.summary.bounds?.min[0] ?? a.summary.center[0] ?? 0;
    const bMin = b.summary.bounds?.min[0] ?? b.summary.center[0] ?? 0;
    return aMin - bMin || a.summary.partitionId.localeCompare(b.summary.partitionId);
  });

  const parent = ordered.map((_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let current = index;
    while (parent[current] !== root) {
      const next = parent[current]!;
      parent[current] = root;
      current = next;
    }
    return root;
  };
  const union = (left: number, right: number): void => {
    const rLeft = find(left);
    const rRight = find(right);
    if (rLeft !== rRight) parent[rRight] = rLeft;
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const left = ordered[i]!.summary;
    const leftMaxX = left.bounds?.max[0] ?? (left.center[0] ?? 0) + POINT_CLUSTER_RADIUS;
    for (let j = i + 1; j < ordered.length; j += 1) {
      const right = ordered[j]!.summary;
      const rightMinX = right.bounds?.min[0] ?? right.center[0] ?? 0;
      if (rightMinX > leftMaxX + 1) break;
      if (partitionsAdjacent(left, right)) {
        union(i, j);
      }
    }
  }

  const groups = new Map<number, MatchedPartition[]>();
  for (let i = 0; i < ordered.length; i += 1) {
    const root = find(i);
    const group = groups.get(root);
    if (group === undefined) groups.set(root, [ordered[i]!]);
    else group.push(ordered[i]!);
  }
  return [...groups.values()];
}

function unionBounds(
  cluster: readonly MatchedPartition[],
): SpatialBounds | undefined {
  const first = cluster[0]?.summary.bounds;
  if (first === undefined) return undefined;
  if (first.kind === "bounds-2d") {
    let min0 = first.min[0];
    let min1 = first.min[1];
    let max0 = first.max[0];
    let max1 = first.max[1];
    for (const member of cluster.slice(1)) {
      const bounds = member.summary.bounds;
      if (bounds === undefined || bounds.kind !== "bounds-2d") return undefined;
      if (bounds.min[0] < min0) min0 = bounds.min[0];
      if (bounds.min[1] < min1) min1 = bounds.min[1];
      if (bounds.max[0] > max0) max0 = bounds.max[0];
      if (bounds.max[1] > max1) max1 = bounds.max[1];
    }
    return { kind: "bounds-2d", frameRef: first.frameRef, min: [min0, min1], max: [max0, max1] };
  }
  let min0 = first.min[0];
  let min1 = first.min[1];
  let min2 = first.min[2];
  let max0 = first.max[0];
  let max1 = first.max[1];
  let max2 = first.max[2];
  for (const member of cluster.slice(1)) {
    const bounds = member.summary.bounds;
    if (bounds === undefined || bounds.kind !== "bounds-3d") return undefined;
    if (bounds.min[0] < min0) min0 = bounds.min[0];
    if (bounds.min[1] < min1) min1 = bounds.min[1];
    if (bounds.min[2] < min2) min2 = bounds.min[2];
    if (bounds.max[0] > max0) max0 = bounds.max[0];
    if (bounds.max[1] > max1) max1 = bounds.max[1];
    if (bounds.max[2] > max2) max2 = bounds.max[2];
  }
  return {
    kind: "bounds-3d",
    frameRef: first.frameRef,
    min: [min0, min1, min2],
    max: [max0, max1, max2],
  };
}

function selectInteriorCenter(cluster: readonly MatchedPartition[]): readonly number[] {
  const dims = cluster[0]!.summary.center.length;
  const weighted = Array.from({ length: dims }, () => 0);
  let totalWeight = 0;
  for (const member of cluster) {
    if (member.summary.center.length !== dims) continue;
    const weight = Math.max(
      1,
      member.matchedTagCount + (member.summary.walkableCount ?? member.summary.openCount ?? 1),
    );
    totalWeight += weight;
    for (let axis = 0; axis < dims; axis += 1) {
      weighted[axis] = weighted[axis]! + member.summary.center[axis]! * weight;
    }
  }
  const centroid =
    totalWeight > 0 ? weighted.map((sum) => sum / totalWeight) : [...cluster[0]!.summary.center];
  let best = cluster[0]!.summary.center;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const member of cluster) {
    const dist = distanceBetween(member.summary.center, centroid);
    if (dist !== undefined && dist < bestDist) {
      bestDist = dist;
      best = member.summary.center;
    }
  }
  return best.map((value) => Math.round(value));
}

function roundRatio(value: number): number {
  return Math.round(value * 100) / 100;
}

function aggregateCluster(
  cluster: readonly MatchedPartition[],
  predicate: SpatialRecallPredicate,
): SpatialRecalledRegion | null {
  const sortedIds = cluster
    .map((member) => member.summary.partitionId)
    .sort((a, b) => a.localeCompare(b));
  const approximateCenter = selectInteriorCenter(cluster);
  const distance =
    predicate.reference === undefined
      ? undefined
      : distanceBetween(approximateCenter, predicate.reference);
  if (distance !== undefined) {
    if (predicate.minDistance !== undefined && distance < predicate.minDistance) return null;
    if (predicate.maxDistance !== undefined && distance > predicate.maxDistance) return null;
  }

  let observedAt = 0;
  let allStale = true;
  let openCountSum = 0;
  let hasOpenCount = false;
  let walkableCountSum = 0;
  let hasWalkableCount = false;
  let enclosedWeightedSum = 0;
  let enclosedWeight = 0;
  let maxHorizontalSpan: number | undefined;
  let maxVerticalClearance: number | undefined;
  let minElev = Number.POSITIVE_INFINITY;
  let maxElev = Number.NEGATIVE_INFINITY;
  let maxRelief: number | undefined;
  let frontierSum = 0;
  let frontierCount = 0;
  let traversedSum = 0;
  let traversedCount = 0;
  let modifiedSum = 0;
  let modifiedCount = 0;
  let totalSignal = 0;
  const tagTotals = new Map<string, number>();
  const hazardSet = new Set<string>();

  for (const member of cluster) {
    const s = member.summary;
    if (s.observedAt > observedAt) observedAt = s.observedAt;
    if (s.stale !== true) allStale = false;
    if (s.openCount !== undefined) {
      hasOpenCount = true;
      openCountSum += s.openCount;
    }
    if (s.walkableCount !== undefined) {
      hasWalkableCount = true;
      walkableCountSum += s.walkableCount;
    }
    if (s.enclosedRatio !== undefined) {
      const weight = Math.max(1, s.openCount ?? 1);
      enclosedWeightedSum += s.enclosedRatio * weight;
      enclosedWeight += weight;
    }
    if (
      s.maxHorizontalSpan !== undefined &&
      (maxHorizontalSpan === undefined || s.maxHorizontalSpan > maxHorizontalSpan)
    ) {
      maxHorizontalSpan = s.maxHorizontalSpan;
    }
    if (
      s.verticalClearanceRange !== undefined &&
      (maxVerticalClearance === undefined || s.verticalClearanceRange[1] > maxVerticalClearance)
    ) {
      maxVerticalClearance = s.verticalClearanceRange[1];
    }
    if (s.elevationRange !== undefined) {
      if (s.elevationRange[0] < minElev) minElev = s.elevationRange[0];
      if (s.elevationRange[1] > maxElev) maxElev = s.elevationRange[1];
    }
    if (s.terrainRelief !== undefined && (maxRelief === undefined || s.terrainRelief > maxRelief)) {
      maxRelief = s.terrainRelief;
    }
    if (s.frontierRatio !== undefined) {
      frontierSum += s.frontierRatio;
      frontierCount += 1;
    }
    if (s.traversedRatio !== undefined) {
      traversedSum += s.traversedRatio;
      traversedCount += 1;
    }
    if (s.modifiedRatio !== undefined) {
      modifiedSum += s.modifiedRatio;
      modifiedCount += 1;
    }
    if (s.tags !== undefined) {
      for (const [tag, count] of Object.entries(s.tags)) {
        tagTotals.set(tag, (tagTotals.get(tag) ?? 0) + count);
      }
    }
    if (s.hazardTags !== undefined) {
      for (const hazard of s.hazardTags) hazardSet.add(hazard);
    }
    totalSignal += member.signal;
  }

  const includePatterns = predicate.includeTags;
  const isRequestedTag = (tag: string) =>
    includePatterns !== undefined &&
    includePatterns.some((pattern) => matchesTagPattern(tag, pattern));
  const dominantTags: SpatialRecalledRegionTag[] = [...tagTotals.entries()]
    .sort(
      (a, b) =>
        Number(isRequestedTag(b[0])) - Number(isRequestedTag(a[0])) ||
        b[1] - a[1] ||
        a[0].localeCompare(b[0]),
    )
    .slice(0, MAX_DOMINANT_TAGS)
    .map(([tag, count]) => ({ tag, count }));
  const hazardTags = [...hazardSet].sort((a, b) => a.localeCompare(b));
  const bounds = unionBounds(cluster);
  const averageSignal = totalSignal / cluster.length;
  const rawScore = averageSignal + Math.log2(1 + cluster.length) * 1.5;
  const proximityFactor = distance === undefined ? 1 : 1 / (1 + distance / 64);
  const score = Math.round(rawScore * proximityFactor * 1000) / 1000;

  return {
    regionId: `recall:${sortedIds[0]}#${cluster.length}`,
    partitionCount: cluster.length,
    ...(bounds === undefined ? {} : { bounds }),
    approximateCenter,
    ...(distance === undefined ? {} : { distance: Math.round(distance * 10) / 10 }),
    score,
    observedAt,
    stale: allStale,
    ...(hasOpenCount ? { openCount: openCountSum } : {}),
    ...(hasWalkableCount ? { walkableCount: walkableCountSum } : {}),
    ...(enclosedWeight > 0 ? { enclosedRatio: roundRatio(enclosedWeightedSum / enclosedWeight) } : {}),
    ...(maxHorizontalSpan === undefined ? {} : { maxHorizontalSpan }),
    ...(maxVerticalClearance === undefined ? {} : { maxVerticalClearance }),
    ...(minElev <= maxElev ? { elevationRange: [minElev, maxElev] as const } : {}),
    ...(maxRelief === undefined ? {} : { terrainRelief: maxRelief }),
    ...(frontierCount > 0 ? { frontierRatio: roundRatio(frontierSum / frontierCount) } : {}),
    ...(traversedCount > 0 ? { traversedRatio: roundRatio(traversedSum / traversedCount) } : {}),
    ...(modifiedCount > 0 ? { modifiedRatio: roundRatio(modifiedSum / modifiedCount) } : {}),
    dominantTags,
    ...(hazardTags.length === 0 ? {} : { hazardTags }),
    provenance: "spatial_memory_recall",
  };
}

export function evaluateSpatialRecall(
  summaries: readonly SpatialPartitionSummary[],
  predicate: SpatialRecallPredicate,
): EvaluateSpatialRecallResult {
  const matched: MatchedPartition[] = [];
  for (const summary of summaries) {
    const match = matchPartition(summary, predicate);
    if (match !== null) matched.push(match);
  }
  const clusters = clusterMatchedPartitions(matched);
  const regions = clusters
    .map((cluster) => aggregateCluster(cluster, predicate))
    .filter((region): region is SpatialRecalledRegion => region !== null)
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      const leftDist = left.distance ?? Number.POSITIVE_INFINITY;
      const rightDist = right.distance ?? Number.POSITIVE_INFINITY;
      if (leftDist !== rightDist) return leftDist - rightDist;
      if (left.observedAt !== right.observedAt) return right.observedAt - left.observedAt;
      return left.regionId.localeCompare(right.regionId);
    });

  const limit = Math.max(
    1,
    Math.min(SPATIAL_FACTS_LIMITS.maxRecallRegions, predicate.limit ?? DEFAULT_RECALL_LIMIT),
  );
  const sliced = regions.slice(0, limit);
  return {
    regions: sliced,
    matchedPartitions: matched.length,
    totalRegions: regions.length,
    truncated: regions.length > sliced.length,
  };
}
