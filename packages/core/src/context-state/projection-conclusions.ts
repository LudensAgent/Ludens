import type { DistillationEvidenceRef } from "@ludensagent/core/context-state/distillation-types.ts";
import type { WorkingContext } from "@ludensagent/core/context-state/workspace-types.ts";
import type {
  ContextProjectedEvidenceRef,
  ContextProjectionEntry,
} from "@ludensagent/core/context/types.ts";

/**
 * The first retained conclusion that the live workspace no longer proves.
 * Shared by the trusted projection verifier and the sticky-decision check so
 * both apply exactly the same rule.
 */
export type RetainedConclusionIssue =
  | { kind: "finding"; findingId: string }
  | { kind: "constraint"; constraintId: string }
  | { kind: "uncertainty"; uncertainty: string };

type StoredEvidence = ContextProjectedEvidenceRef | DistillationEvidenceRef;

function includesAll(
  stored: readonly string[],
  claimed: readonly string[]
): boolean {
  return claimed.every((item) => stored.includes(item));
}

function evidenceMatches(
  stored: {
    evidenceRefs: readonly string[];
    evidence?: readonly StoredEvidence[];
  },
  claimed: readonly ContextProjectedEvidenceRef[]
): boolean {
  const references: readonly StoredEvidence[] =
    stored.evidence ?? stored.evidenceRefs.map((ref) => ({ ref }));
  return claimed.every((claim) =>
    references.some(
      (reference) =>
        reference.ref === claim.ref &&
        (claim.contentHash === undefined ||
          reference.contentHash === claim.contentHash) &&
        (claim.freshness === undefined ||
          reference.freshness === claim.freshness) &&
        (claim.ranges ?? []).every((range) =>
          (reference.ranges ?? []).some(
            (candidate) =>
              candidate.offset <= range.offset &&
              candidate.endOffset >= range.endOffset
          )
        )
    )
  );
}

/**
 * Returns the first finding, constraint, or uncertainty in the projection
 * entry that is not backed by the current workspace, or undefined when every
 * retained conclusion is still verified.
 */
export function retainedConclusionIssue(
  entry: ContextProjectionEntry,
  workspace: WorkingContext
): RetainedConclusionIssue | undefined {
  for (const finding of entry.findings ?? []) {
    const stored = workspace.findings.find(
      (candidate) => candidate.id === finding.id
    );
    if (
      stored === undefined ||
      stored.statement !== finding.statement ||
      stored.kind !== finding.kind ||
      !stored.evidenceRefs.includes(entry.artifactRef) ||
      !includesAll(stored.evidenceRefs, finding.evidenceRefs) ||
      (finding.evidence !== undefined &&
        !evidenceMatches(stored, finding.evidence)) ||
      (finding.assumptions !== undefined &&
        !includesAll(stored.assumptions ?? [], finding.assumptions)) ||
      (finding.applicability !== undefined &&
        !includesAll(stored.applicability ?? [], finding.applicability))
    ) {
      return { kind: "finding", findingId: finding.id };
    }
  }
  for (const constraint of entry.constraints ?? []) {
    const stored = workspace.constraints.find(
      (candidate) => candidate.id === constraint.id
    );
    if (
      stored === undefined ||
      stored.text !== constraint.text ||
      !stored.evidenceRefs.includes(entry.artifactRef) ||
      !includesAll(stored.evidenceRefs, constraint.evidenceRefs) ||
      (constraint.evidence !== undefined &&
        !evidenceMatches(stored, constraint.evidence))
    ) {
      return { kind: "constraint", constraintId: constraint.id };
    }
  }
  for (const uncertainty of entry.uncertainties ?? []) {
    if (!workspace.uncertainties.includes(uncertainty)) {
      return { kind: "uncertainty", uncertainty };
    }
  }
  return undefined;
}
