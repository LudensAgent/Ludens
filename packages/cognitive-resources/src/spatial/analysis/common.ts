/**
 * Small shared pieces for representation-specific analyzers.
 *
 * These helpers only assemble dependency records and completion state. They do
 * not select a representation, walk geometry, or reinterpret another
 * analyzer's data.
 */

import type {
  SpatialCoverageGapReason,
  SpatialDependencyRef,
  SpatialElementState,
  SpatialFrame,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialPartialReason,
  SpatialUnknownArea,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialAnalysisInput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";

export function coverageGapReason(
  state: SpatialElementState,
): SpatialCoverageGapReason {
  switch (state) {
    case "not-resident":
      return "not-resident";
    case "unreadable":
      return "read-failed";
    case "unscanned":
      return "budget-truncated";
    default:
      return "unobserved";
  }
}

/** Grid spacing along one axis, defaulting to one cell. */
export function frameSpacing(frame: SpatialFrame, axis: number): number {
  if (frame.resolution === undefined) {
    return 1;
  }
  if (typeof frame.resolution === "number") {
    return frame.resolution;
  }
  return frame.resolution[axis] ?? 1;
}

export function baseDependencies(
  input: SpatialAnalysisInput,
  algorithmId: string,
): SpatialDependencyRef[] {
  return [
    {
      kind: "space",
      id: input.scope.spaceId,
      version: input.scope.sourceEpoch,
      spaceId: input.scope.spaceId,
    },
    {
      kind: "frame",
      id: input.scope.frameRef.resourceId,
      ...(input.frame.revision === undefined
        ? {}
        : { version: input.frame.revision }),
    },
    {
      kind: "algorithm",
      id: algorithmId,
      version: input.algorithmVersion,
    },
  ];
}

export function partitionDependencies(
  input: SpatialAnalysisInput,
): SpatialDependencyRef[] {
  return input.snapshot.partitions.map((partition) => ({
    kind: "partition" as const,
    id: partition.partitionId,
    version: partition.version,
    spaceId: input.scope.spaceId,
    partitionId: partition.partitionId,
  }));
}

/**
 * Negative/coverage dependencies supplied by the backend. A gap dependency
 * records that a negative or empty conclusion also depended on that range
 * still being unobserved; new facts entering it must invalidate the result.
 */
export function coverageDependencies(
  input: SpatialAnalysisInput,
): SpatialDependencyRef[] {
  const seen = new Set<string>();
  const dependencies: SpatialDependencyRef[] = [];
  for (const gap of input.snapshot.coverage.gaps) {
    const dependency = gap.dependency;
    if (dependency === undefined) {
      continue;
    }
    const key = [
      dependency.kind,
      dependency.id,
      dependency.version ?? "",
      dependency.spaceId ?? "",
      dependency.partitionId ?? "",
    ].join("\u0000");
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    dependencies.push(dependency);
  }
  return dependencies;
}

export function unknownDependencies(
  input: SpatialAnalysisInput,
  unknowns: readonly SpatialUnknownArea[],
): SpatialDependencyRef[] {
  return unknowns.map((unknown) => ({
    kind: "unknown-range" as const,
    id: unknown.id,
    spaceId: input.scope.spaceId,
  }));
}

export function completionOf(
  input: SpatialAnalysisInput,
  budgetTruncated = false,
): {
  readonly completion: "complete" | "partial";
  readonly partialReasons: readonly SpatialPartialReason[];
} {
  const partialReasons: SpatialPartialReason[] = [];
  if (input.snapshot.truncated || !input.snapshot.coverage.complete) {
    partialReasons.push("read");
  }
  if (budgetTruncated) {
    partialReasons.push("budget");
  }
  return {
    completion: partialReasons.length === 0 ? "complete" : "partial",
    partialReasons,
  };
}
