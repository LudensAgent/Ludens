/**
 * Pure-topology analysis. Nodes, directed edges, conditions and evidence are
 * passed through; no coordinates, distance, area or heading are fabricated.
 *
 * An `opening` is geometric contact, not proof that the native graph connects
 * two nodes. Only a transition-link is a declared topology connection.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialDependencyRef,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type {
  SpatialTopologyEdge,
  SpatialTopologyNode,
  SpatialUnknownArea,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialAnalysisInput,
  SpatialAnalysisOutput,
} from "@ludensagent/cognitive-resources/spatial/analysis/types";
import {
  resolveConnectionDirection,
} from "@ludensagent/cognitive-resources/spatial/analysis/direction";
import {
  baseDependencies,
  completionOf,
  coverageDependencies,
  coverageGapReason,
  partitionDependencies,
  unknownDependencies,
} from "@ludensagent/cognitive-resources/spatial/analysis/common";

export const TOPOLOGY_ALGORITHM_ID = "spatial-topology-analysis";

export function analyzeTopology(
  input: SpatialAnalysisInput,
): SpatialAnalysisOutput {
  const nodes = new Map<string, SpatialTopologyNode>();
  const unknownNodes = new Map<string, { count: number; reason: ReturnType<typeof coverageGapReason> }>();
  for (const element of input.snapshot.elements) {
    const id = element.partitionId;
    if (element.state === "present") {
      nodes.set(id, {
        id,
        spaceId: input.scope.spaceId,
        kind: "region",
      });
    } else {
      const reason = coverageGapReason(element.state);
      const existing = unknownNodes.get(id);
      if (existing === undefined) {
        unknownNodes.set(id, { count: 1, reason });
      } else {
        existing.count += 1;
      }
    }
  }
  const maxNodes = Math.max(0, input.limits.maxGraphNodes);
  let nodeBudgetTruncated = false;
  if (nodes.size > maxNodes) {
    const kept = new Set([...nodes.keys()].sort().slice(0, maxNodes));
    for (const id of [...nodes.keys()]) {
      if (!kept.has(id)) {
        nodes.delete(id);
      }
    }
    nodeBudgetTruncated = true;
  }
  const nodeIds = new Set(nodes.keys());
  const edges: SpatialTopologyEdge[] = [];
  let relationCandidates = 0;
  let edgeBudgetTruncated = false;
  for (const observed of input.snapshot.interfaces) {
    if (relationCandidates >= input.limits.maxRelationCandidates) {
      edgeBudgetTruncated = true;
      break;
    }
    relationCandidates += 1;
    const from = observed.partitionId;
    if (!nodeIds.has(from)) {
      continue;
    }
    let to: string | undefined;
    if (
      observed.targetSpaceId !== undefined &&
      observed.targetSpaceId !== input.scope.spaceId
    ) {
      // A target partition id is local to the other space; never resolve it
      // against the current space's node table.
      to = `space:${observed.targetSpaceId}`;
    } else if (
      observed.targetPartitionId !== undefined &&
      nodeIds.has(observed.targetPartitionId)
    ) {
      to = observed.targetPartitionId;
    } else if (observed.targetPartitionId !== undefined) {
      to = observed.targetPartitionId;
    }
    if (to === undefined) {
      continue;
    }
    if (!nodeIds.has(to)) {
      if (nodes.size >= maxNodes) {
        edgeBudgetTruncated = true;
        continue;
      }
      nodeIds.add(to);
      nodes.set(to, {
        id: to,
        spaceId: observed.targetSpaceId ?? input.scope.spaceId,
        kind: to.startsWith("space:") ? "space" : "region",
      });
    }
    if (edges.length >= input.limits.maxGraphEdges) {
      edgeBudgetTruncated = true;
      break;
    }
    edges.push({
      id: `edge:${observed.id}`,
      from,
      to,
      relation:
        observed.kind === "transition-link"
          ? "transition_link"
          : "geometrically_connected",
      direction: resolveConnectionDirection(observed),
      candidate: observed.kind !== "transition-link",
      ...(observed.conditions === undefined
        ? {}
        : { conditions: observed.conditions }),
      ...(observed.evidence === undefined
        ? {}
        : { evidence: observed.evidence }),
    });
  }

  const unknowns: SpatialUnknownArea[] = [...unknownNodes.entries()].map(
    ([id, entry]) => ({
      id: `unknown:${id}:${entry.reason}`,
      partitionIds: [id],
      elementCount: entry.count,
      reason: entry.reason,
      boundary: "unread",
    }),
  );
  const dependencies: SpatialDependencyRef[] = [
    ...baseDependencies(input, TOPOLOGY_ALGORITHM_ID),
    ...partitionDependencies(input),
    ...coverageDependencies(input),
    ...unknownDependencies(input, unknowns),
  ];
  const { completion, partialReasons } = completionOf(
    input,
    nodeBudgetTruncated || edgeBudgetTruncated,
  );
  const evidence: EvidenceRef[] = input.snapshot.interfaces.flatMap(
    (observed) => observed.evidence ?? [],
  );
  const nodeList = [...nodes.values()].sort((left, right) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0,
  );
  return {
    completion,
    ...(partialReasons.length === 0 ? {} : { partialReasons }),
    topology: {
      nodes: nodeList,
      edges,
      unknownSeams: [],
    },
    unknowns,
    dependencies,
    assessment:
      completion === "complete" && unknowns.length === 0
        ? "supported"
        : "undetermined",
    evidence,
    supportedViews: ["topology"],
    graphNodes: nodeList.length,
    graphEdges: edges.length,
    relationCandidates,
  };
}
