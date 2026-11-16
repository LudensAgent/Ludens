import type { SessionId } from "@ludens/core/protocol/ids.ts";
import type { SessionManager } from "@ludens/core/session/session-manager.ts";
import {
  contentHashOf,
  encodeArtifactId,
} from "@ludens/core/context-state/artifact-access.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludens/core/context-state/types.ts";
import type { WorkingContextStore } from "@ludens/core/context-state/workspace-types.ts";
import {
  projectedContentIsBounded,
  renderProjectedToolContent,
  MAX_PROJECTION_CONSTRAINTS,
  MAX_PROJECTION_FINDINGS,
  MAX_PROJECTION_NOTES,
  MAX_PROJECTION_REFS,
  MAX_PROJECTION_UNCERTAINTIES,
} from "@ludens/core/context/projection.ts";
import type {
  ContextProjectionEntry,
  ContextProjectionPlan,
} from "@ludens/core/context/types.ts";

const PROJECTION_SCAN_ENTRIES = 64;

export interface ProjectionPlanOptions {
  minProjectedChars: number;
  maxEntries: number;
}

export interface ProjectionPlanDeps {
  sessions: Pick<SessionManager, "get" | "getTranscriptEntries">;
  workspace?: Pick<WorkingContextStore, "getActive">;
  options: ProjectionPlanOptions;
}

/**
 * Builds one bounded projection snapshot from persisted, completed Tool
 * Results. It never summarizes content with a model and never writes the
 * transcript. A release candidate with committed conclusions becomes a
 * distilled view; every other large result becomes a reference view.
 *
 * Context-management results are excluded: a workspace/read/commit result is
 * the direct answer to a model request, and projecting it would hide that
 * answer behind another reference loop.
 */
export async function buildProjectionPlan(
  deps: ProjectionPlanDeps,
  sessionId: SessionId
): Promise<ContextProjectionPlan | undefined> {
  const session = await deps.sessions.get(sessionId);
  if (session === null) {
    return undefined;
  }
  const transcript = await deps.sessions.getTranscriptEntries(sessionId, {
    fromSequence: Math.max(
      1,
      session.transcriptVersion - PROJECTION_SCAN_ENTRIES + 1
    ),
    toSequence: session.transcriptVersion,
  });
  const workspace =
    deps.workspace === undefined
      ? null
      : await deps.workspace.getActive(sessionId);
  const entries: ContextProjectionEntry[] = [];
  for (const entry of [...transcript].reverse()) {
    if (entries.length >= deps.options.maxEntries) {
      break;
    }
    const message = entry.message;
    if (message.role !== "tool") {
      continue;
    }
    if (message.metadata?.toolResultStatus !== "completed") {
      continue;
    }
    if (message.metadata?.contextArtifactPage === true) {
      continue;
    }
    const toolName = message.metadata?.toolName;
    if (
      toolName === CONTEXT_STATE_TOOL_NAMES.read ||
      toolName === CONTEXT_STATE_TOOL_NAMES.workspace ||
      toolName === CONTEXT_STATE_TOOL_NAMES.commit
    ) {
      continue;
    }
    const content = message.content ?? "";
    if (content.length < deps.options.minProjectedChars) {
      continue;
    }
    const contentHash = contentHashOf(content);
    const artifactRef = encodeArtifactId(sessionId, message.id, contentHash);
    const base: Omit<ContextProjectionEntry, "presentation"> = {
      sourceMessageId: message.id,
      sourceSequence: entry.sequence,
      sourceContentHash: contentHash,
      artifactRef,
      readTool: CONTEXT_STATE_TOOL_NAMES.read,
    };
    if (
      workspace !== null &&
      workspace.releaseCandidates?.includes(artifactRef) === true
    ) {
      const findings = workspace.findings
        .filter((finding) => finding.evidenceRefs.includes(artifactRef))
        .slice(0, MAX_PROJECTION_FINDINGS)
        .map((finding) => ({
          id: finding.id,
          statement: finding.statement,
          kind: finding.kind,
          evidenceRefs: finding.evidenceRefs.slice(0, MAX_PROJECTION_REFS),
          ...(finding.assumptions === undefined
            ? {}
            : {
                assumptions: finding.assumptions.slice(
                  0,
                  MAX_PROJECTION_NOTES
                ),
              }),
          ...(finding.applicability === undefined
            ? {}
            : {
                applicability: finding.applicability.slice(
                  0,
                  MAX_PROJECTION_NOTES
                ),
              }),
        }));
      const constraints = workspace.constraints
        .filter((constraint) => constraint.evidenceRefs.includes(artifactRef))
        .slice(0, MAX_PROJECTION_CONSTRAINTS)
        .map((constraint) => ({
          id: constraint.id,
          text: constraint.text,
          evidenceRefs: constraint.evidenceRefs.slice(0, MAX_PROJECTION_REFS),
        }));
      if (findings.length > 0 || constraints.length > 0) {
        const candidate: ContextProjectionEntry = {
          ...base,
          presentation: "distilled",
          workspaceId: workspace.workspaceId,
          workspaceRevision: workspace.revision,
          findings,
          constraints,
          uncertainties: workspace.uncertainties.slice(
            0,
            MAX_PROJECTION_UNCERTAINTIES
          ),
        };
        // A retained-conclusion view that exceeds the P3 view bound or is not
        // smaller than the body falls back to the reference view.
        const rendered = renderProjectedToolContent(candidate, message);
        if (
          projectedContentIsBounded(rendered) &&
          rendered.length < content.length
        ) {
          entries.push(candidate);
          continue;
        }
      }
    }
    const reference: ContextProjectionEntry = {
      ...base,
      presentation: "reference",
    };
    // Do not grow the request: a small body plus a reference envelope would
    // cost more than presenting the body unchanged.
    if (
      renderProjectedToolContent(reference, message).length < content.length
    ) {
      entries.push(reference);
    }
  }
  if (entries.length === 0) {
    return undefined;
  }
  return {
    version: 1,
    ...(workspace === null
      ? {}
      : {
          workspaceId: workspace.workspaceId,
          workspaceRevision: workspace.revision,
        }),
    entries,
  };
}
