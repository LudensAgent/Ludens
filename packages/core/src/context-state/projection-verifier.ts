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
        const descriptor = await deps.access.describe(
          {
            artifactRef: entry.artifactRef,
            contentHash: entry.sourceContentHash,
          },
          context
        );
        if (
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
          if (active.releaseCandidates?.includes(entry.artifactRef) !== true) {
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
              !includesAll(stored.evidenceRefs, constraint.evidenceRefs)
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
