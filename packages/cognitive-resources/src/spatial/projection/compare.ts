/**
 * Bounded comparison of two accessible projections.
 *
 * The comparison is a structural change summary, not a substitute for
 * history. Callers must supply two projections that still exist; when one is
 * missing the provider returns `unavailable` instead of comparing against
 * current world content.
 */

import type {
  SpatialComparison,
  SpatialComparisonChange,
  SpatialProjection,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";

function countChanges(
  subject: string,
  left: number,
  right: number,
  changes: SpatialComparisonChange[],
  maxChanges: number,
): void {
  if (left === right || changes.length >= maxChanges) {
    return;
  }
  changes.push({
    kind: "changed",
    subject,
    detail: `${left} -> ${right}`,
  });
}

function summaryChanges<T extends { readonly id: string }>(
  subject: string,
  left: readonly T[] | undefined,
  right: readonly T[] | undefined,
  describe: (item: T) => string,
  changes: SpatialComparisonChange[],
  maxChanges: number,
): void {
  const leftById = new Map((left ?? []).map((item) => [item.id, item]));
  const rightById = new Map((right ?? []).map((item) => [item.id, item]));
  for (const [id, leftItem] of leftById) {
    const rightItem = rightById.get(id);
    if (rightItem === undefined) {
      if (changes.length >= maxChanges) {
        return;
      }
      changes.push({ kind: "disappeared", subject: `${subject}:${id}` });
      continue;
    }
    const leftSummary = describe(leftItem);
    const rightSummary = describe(rightItem);
    if (leftSummary === rightSummary) {
      continue;
    }
    if (changes.length >= maxChanges) {
      return;
    }
    changes.push({
      kind: "changed",
      subject: `${subject}:${id}`,
      detail: `${leftSummary} -> ${rightSummary}`,
    });
  }
  for (const id of rightById.keys()) {
    if (leftById.has(id)) {
      continue;
    }
    if (changes.length >= maxChanges) {
      return;
    }
    changes.push({ kind: "appeared", subject: `${subject}:${id}` });
  }
}

function identityChanges(
  subject: string,
  leftIds: readonly string[],
  rightIds: readonly string[],
  changes: SpatialComparisonChange[],
  maxChanges: number,
): void {
  const left = new Set(leftIds);
  const right = new Set(rightIds);
  for (const id of left) {
    if (right.has(id) || changes.length >= maxChanges) {
      continue;
    }
    changes.push({ kind: "disappeared", subject: `${subject}:${id}` });
  }
  for (const id of right) {
    if (left.has(id) || changes.length >= maxChanges) {
      continue;
    }
    changes.push({ kind: "appeared", subject: `${subject}:${id}` });
  }
}

export function compareProjections(
  left: SpatialProjection,
  right: SpatialProjection,
  maxChanges: number,
): SpatialComparison {
  const limit = Math.max(0, maxChanges);
  const changes: SpatialComparisonChange[] = [];

  if (left.ref.resourceId === right.ref.resourceId) {
    return {
      mode: "change-summary",
      changes: [],
      note: "the refs identify the same projection",
    };
  }

  if (left.geometry?.representation !== right.geometry?.representation) {
    changes.push({
      kind: "changed",
      subject: "geometry.representation",
      detail: `${left.geometry?.representation ?? "none"} -> ${right.geometry?.representation ?? "none"}`,
    });
  }
  countChanges(
    "geometry.freeRegions",
    left.geometry?.freeRegions.length ?? 0,
    right.geometry?.freeRegions.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "geometry.surfaces",
    left.geometry?.surfaces?.length ?? 0,
    right.geometry?.surfaces?.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "geometry.objects",
    left.geometry?.objects?.length ?? 0,
    right.geometry?.objects?.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "geometry.boundaries",
    left.geometry?.boundaries.length ?? 0,
    right.geometry?.boundaries.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "unknowns",
    left.geometry?.unknowns.length ?? 0,
    right.geometry?.unknowns.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "topology.nodes",
    left.topology?.nodes.length ?? 0,
    right.topology?.nodes.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "topology.edges",
    left.topology?.edges.length ?? 0,
    right.topology?.edges.length ?? 0,
    changes,
    limit,
  );
  countChanges(
    "topology.unknownSeams",
    left.topology?.unknownSeams.length ?? 0,
    right.topology?.unknownSeams.length ?? 0,
    changes,
    limit,
  );

  summaryChanges(
    "geometry.freeRegion",
    left.geometry?.freeRegions,
    right.geometry?.freeRegions,
    (region) =>
      `elements=${region.elementCount};partitions=${region.partitionIds.join(",")}`,
    changes,
    limit,
  );
  summaryChanges(
    "geometry.surface",
    left.geometry?.surfaces,
    right.geometry?.surfaces,
    (surface) =>
      `elements=${surface.elementCount};height=${surface.minHeight}..${surface.maxHeight}`,
    changes,
    limit,
  );
  summaryChanges(
    "geometry.object",
    left.geometry?.objects,
    right.geometry?.objects,
    (object) =>
      `state=${object.state};bounds=${object.bounds === undefined ? "none" : `${object.bounds.min.join(",")}:${object.bounds.max.join(",")}`}`,
    changes,
    limit,
  );

  summaryChanges(
    "interpretation.candidate",
    left.interpretation?.candidates,
    right.interpretation?.candidates,
    (candidate) => `assessment=${candidate.assessment}`,
    changes,
    limit,
  );
  summaryChanges(
    "interpretation.knowledge",
    left.interpretation?.knowledgeDependencies,
    right.interpretation?.knowledgeDependencies,
    (dependency) => `version=${dependency.version ?? ""}`,
    changes,
    limit,
  );

  identityChanges(
    "topology.node",
    (left.topology?.nodes ?? []).map((node) => node.id),
    (right.topology?.nodes ?? []).map((node) => node.id),
    changes,
    limit,
  );
  identityChanges(
    "topology.edge",
    (left.topology?.edges ?? []).map((edge) => edge.id),
    (right.topology?.edges ?? []).map((edge) => edge.id),
    changes,
    limit,
  );

  if (left.assessment !== right.assessment) {
    changes.push({
      kind: "changed",
      subject: "assessment",
      detail: `${left.assessment} -> ${right.assessment}`,
    });
  }
  if (left.completion !== right.completion) {
    changes.push({
      kind: "changed",
      subject: "completion",
      detail: `${left.completion} -> ${right.completion}`,
    });
  }
  if (left.validity !== right.validity) {
    changes.push({
      kind: "changed",
      subject: "validity",
      detail: `${left.validity} -> ${right.validity}`,
    });
  }

  const bounded = changes.slice(0, limit);
  return {
    mode: "change-summary",
    changes: bounded,
    ...(changes.length >= limit
      ? {
          note: "change list reached the configured limit; more changes may exist",
        }
      : {}),
  };
}
