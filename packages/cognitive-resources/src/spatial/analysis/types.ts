/**
 * Internal analysis contracts for L5.4.
 *
 * An analyzer is selected by representation and capability, not by game name.
 * It turns one bounded immutable fact snapshot into geometry/topology views
 * plus explicit dependencies. It never reads a backend, executes an action or
 * invents cells outside the snapshot.
 */

import type { EvidenceRef } from "@ludensagent/cognitive-resources/contracts";
import type {
  SpatialCompletionStatus,
  SpatialAssessmentStatus,
  SpatialGeometryView,
  SpatialOrganizationView,
  SpatialPartialReason,
  SpatialTopologyView,
  SpatialUnknownArea,
  SpatialView,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialDependencyRef,
  SpatialFrame,
  SpatialScope,
  SpatialWorkLimits,
} from "@ludensagent/cognitive-resources/spatial/contracts/identity";
import type { SpatialWindowSnapshot } from "@ludensagent/cognitive-resources/spatial/contracts/facts";

export interface SpatialAnalysisInput {
  readonly scope: SpatialScope;
  readonly frame: SpatialFrame;
  readonly snapshot: SpatialWindowSnapshot;
  readonly limits: SpatialWorkLimits;
  readonly algorithmVersion: string;
}

export interface SpatialAnalysisOutput {
  readonly completion: SpatialCompletionStatus;
  readonly partialReasons?: readonly SpatialPartialReason[];
  readonly geometry?: SpatialGeometryView;
  readonly topology?: SpatialTopologyView;
  readonly organization?: SpatialOrganizationView;
  readonly unknowns: readonly SpatialUnknownArea[];
  readonly dependencies: readonly SpatialDependencyRef[];
  readonly assessment: SpatialAssessmentStatus;
  readonly evidence: readonly EvidenceRef[];
  /**
   * Views this analyzer can answer for the representation. An absent view
   * whose kind is listed here means "supported but empty", not unsupported.
   */
  readonly supportedViews?: readonly SpatialView[];
  readonly graphNodes: number;
  readonly graphEdges: number;
  readonly relationCandidates: number;
}

export type SpatialAnalyzer = (
  input: SpatialAnalysisInput,
) => SpatialAnalysisOutput;

export const SPATIAL_SUPPORTED_VIEWS: readonly SpatialView[] = [
  "geometry",
  "topology",
];
