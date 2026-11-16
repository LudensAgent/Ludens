import type { SessionId } from "@ludens/core/protocol/ids.ts";
import type {
  ContextProjectionPlan,
  ContextProjectionReceipt,
  ContextProjectionVerifier,
} from "@ludens/core/context/types.ts";
import { ContextArtifactError } from "@ludens/core/context-state/errors.ts";
import type {
  ContextArtifactAccess,
  ContextArtifactReadContext,
} from "@ludens/core/context-state/types.ts";
import { WorkingContextError } from "@ludens/core/context-state/workspace-errors.ts";
import type {
  WorkingContextStore,
} from "@ludens/core/context-state/workspace-types.ts";

export interface ProjectionVerifierDeps {
  readonly access: Pick<ContextArtifactAccess, "describe">;
  readonly workspace?: {
    readonly store: Pick<WorkingContextStore, "getActive">;
  };
  readonly worldBindingKey?: string;
}

function artifactError(
  code: ContextArtifactError["code"],
  message: string
): ContextArtifactError {
  return new ContextArtifactError(code, message);
}

function includesAll(
  stored: readonly string[],
  claimed: readonly string[]
): boolean {
  return claimed.every((item) => stored.includes(item));
}

function evidenceMatches(
  finding: {
    evidenceRefs: string[];
    evidence?: Array<{
      ref: string;
      contentHash?: string;
      ranges?: Array<{ offset: number; endOffset: number }>;
      freshness?: string;
    }>;
  },
  claimed: Array<{
    ref: string;
    contentHash?: string;
    ranges?: Array<{ offset: number; endOffset: number }>;
    freshness?: string;
  }>
): boolean {
  const stored: Array<{
    ref: string;
    contentHash?: string;
    ranges?: Array<{ offset: number; endOffset: number }>;
    freshness?: string;
  }> = finding.evidence ?? finding.evidenceRefs.map((ref) => ({ ref }));
  return claimed.every((claim) =>
    stored.some(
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
 * L7 verifier for a P3 projection plan. It resolves every artifact through the
 * same session/world-bound access used for reading, and checks each distilled
 * entry against the live active workspace revision, release candidates, and
 * retained conclusions. P3 consumes the returned receipt and never trusts a
 * plan field on its own.
 */
export function createProjectionVerifier(
  deps: ProjectionVerifierDeps
): ContextProjectionVerifier {
  return {
    async verify(input: {
      sessionId: SessionId;
      plan: ContextProjectionPlan;
    }): Promise<ContextProjectionReceipt> {
      const active =
        deps.workspace === undefined
          ? null
          : await deps.workspace.store.getActive(input.sessionId);
      const context: ContextArtifactReadContext = {
        sessionId: input.sessionId,
        ...(deps.worldBindingKey === undefined
          ? {}
          : { worldBindingKey: deps.worldBindingKey }),
      };
      const workspaces = new Map<string, number>();
      const entries = [];
      for (const entry of input.plan.entries) {
        const isPage = entry.pageRange !== undefined;
        const descriptor = await deps.access.describe(
          {
            artifactRef: entry.artifactRef,
            contentHash: isPage
              ? entry.artifactContentHash
              : entry.sourceContentHash,
          },
          context
        );
        if (isPage) {
          if (
            entry.consumedAfterSequence === undefined ||
            entry.consumedAfterSequence <= entry.sourceSequence
          ) {
            throw new WorkingContextError(
              "invalid_request",
              "consumed page projection requires a later Assistant commit sequence"
            );
          }
          if (
            entry.artifactContentHash === undefined ||
            descriptor.contentHash !== entry.artifactContentHash ||
            descriptor.source.status !== "completed"
          ) {
            throw artifactError(
              "artifact_unavailable",
              "projection page does not match a completed artifact"
            );
          }
          if (
            entry.workspaceId === undefined ||
            entry.workspaceRevision === undefined
          ) {
            throw new WorkingContextError(
              "invalid_request",
              "consumed page projection requires a workspace revision"
            );
          }
          if (active === null || active.workspaceId !== entry.workspaceId) {
            throw new WorkingContextError(
              "workspace_not_found",
              "projection page workspace is not active"
            );
          }
          if (active.revision !== entry.workspaceRevision) {
            throw new WorkingContextError(
              "revision_conflict",
              "projection page workspace revision is stale"
            );
          }
          const covered = (active.coverage?.reviewedRefs ?? []).some(
            (ref) =>
              ref.ref === entry.artifactRef &&
              (ref.contentHash === undefined ||
                ref.contentHash === entry.artifactContentHash) &&
              (ref.ranges ?? []).some(
                (range) =>
                  range.offset <= entry.pageRange!.offset &&
                  range.endOffset >= entry.pageRange!.endOffset
              )
          );
          if (!covered) {
            throw new WorkingContextError(
              "unread_evidence",
              "projection page is not covered by published coverage"
            );
          }
          workspaces.set(active.workspaceId, active.revision);
        } else if (
          descriptor.contentHash !== entry.sourceContentHash ||
          descriptor.source.messageId !== entry.sourceMessageId ||
          descriptor.source.sequence !== entry.sourceSequence
        ) {
          throw artifactError(
            "artifact_unavailable",
            "projection source does not match the referenced artifact"
          );
        }
        if (
          !isPage &&
          entry.presentation !== "original" &&
          descriptor.source.status !== "completed"
        ) {
          throw artifactError(
            "artifact_unavailable",
            "projection source is not a completed tool result"
          );
        }
        if (entry.presentation === "distilled") {
          if (
            entry.workspaceId === undefined ||
            entry.workspaceRevision === undefined
          ) {
            throw new WorkingContextError(
              "invalid_request",
              "distilled projection requires a workspace revision"
            );
          }
          if (active === null || active.workspaceId !== entry.workspaceId) {
            throw new WorkingContextError(
              "workspace_not_found",
              "projection workspace is not the active workspace"
            );
          }
          if (active.revision !== entry.workspaceRevision) {
            throw new WorkingContextError(
              "revision_conflict",
              "projection workspace revision is stale",
              {
                details: {
                  claimed: entry.workspaceRevision,
                  current: active.revision,
                },
              }
            );
          }
          if (
            !isPage &&
            active.releaseCandidates?.includes(entry.artifactRef) !== true
          ) {
            throw new WorkingContextError(
              "release_not_eligible",
              "projection source is not a release candidate"
            );
          }
          for (const finding of entry.findings ?? []) {
            const stored = active.findings.find(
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
                !includesAll(
                  stored.assumptions ?? [],
                  finding.assumptions
                )) ||
              (finding.applicability !== undefined &&
                !includesAll(
                  stored.applicability ?? [],
                  finding.applicability
                ))
            ) {
              throw new WorkingContextError(
                "unread_evidence",
                "projection retained finding is not committed in the workspace",
                { details: { findingId: finding.id } }
              );
            }
          }
          for (const constraint of entry.constraints ?? []) {
            const stored = active.constraints.find(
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
              throw new WorkingContextError(
                "unread_evidence",
                "projection retained constraint is not committed in the workspace",
                { details: { constraintId: constraint.id } }
              );
            }
          }
          for (const uncertainty of entry.uncertainties ?? []) {
            if (!active.uncertainties.includes(uncertainty)) {
              throw new WorkingContextError(
                "unread_evidence",
                "projection uncertainty is not committed in the workspace"
              );
            }
          }
          workspaces.set(active.workspaceId, active.revision);
        }
        entries.push({
          sourceMessageId: entry.sourceMessageId,
          artifactRef: entry.artifactRef,
          contentHash: entry.sourceContentHash,
          sourceSequence: entry.sourceSequence,
          ...(isPage
            ? {
                artifactContentHash: entry.artifactContentHash,
                pageRange: entry.pageRange,
                consumedAfterSequence: entry.consumedAfterSequence,
              }
            : {}),
        });
      }
      return {
        workspaces: [...workspaces].map(([workspaceId, revision]) => ({
          workspaceId,
          revision,
        })),
        entries,
      };
    },
  };
}
