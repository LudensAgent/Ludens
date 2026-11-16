import type { ContextFocus } from "@ludens/core/context/types.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludens/core/context-state/types.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
  type WorkingContextLimits,
} from "@ludens/core/context-state/workspace-types.ts";

const MAX_OVERVIEW_FINDINGS = 6;
const MAX_OVERVIEW_FINDING_CHARS = 300;

/**
 * Renders a bounded, task-focused overview. The full workspace remains in
 * the store and is read on demand; constraints and the newest conclusions are
 * placed before the summary so truncation cannot hide both a distilled view
 * and its source evidence without an explicit marker. Findings cited by a
 * release candidate are shown first so a dropped distilled group's committed
 * conclusions are still represented in the mandatory focus.
 */
export function renderWorkingContextOverview(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS
): string {
  const lines = [
    `Workspace ${workspace.workspaceId} (revision ${workspace.revision}, ${workspace.lifecycle})`,
  ];
  if (workspace.taskRef !== undefined) {
    lines.push(`Task: ${workspace.taskRef}`);
  }
  if (workspace.constraints.length > 0) {
    lines.push("Constraints:");
    for (const constraint of workspace.constraints) {
      lines.push(`- ${constraint.text}`);
    }
  }
  if (workspace.findings.length > 0) {
    const releaseCandidates = new Set(workspace.releaseCandidates ?? []);
    const prioritized = [...workspace.findings]
      .reverse()
      .sort(
        (left, right) =>
          Number(
            right.evidenceRefs.some((ref) => releaseCandidates.has(ref))
          ) -
          Number(
            left.evidenceRefs.some((ref) => releaseCandidates.has(ref))
          )
      );
    lines.push("Findings:");
    for (const finding of prioritized.slice(0, MAX_OVERVIEW_FINDINGS)) {
      const statement =
        finding.statement.length <= MAX_OVERVIEW_FINDING_CHARS
          ? finding.statement
          : `${finding.statement.slice(
              0,
              MAX_OVERVIEW_FINDING_CHARS
            )}...`;
      const evidence = finding.evidenceRefs[0];
      lines.push(
        `- (${finding.kind}) ${statement}${
          evidence === undefined ? "" : ` [${evidence}]`
        }`
      );
    }
    if (workspace.findings.length > MAX_OVERVIEW_FINDINGS) {
      lines.push(
        `- ... ${workspace.findings.length - MAX_OVERVIEW_FINDINGS} more findings`
      );
    }
  }
  if (workspace.summary.length > 0) {
    lines.push(`Summary: ${workspace.summary}`);
  }
  lines.push(
    `Findings: ${workspace.findings.length}; Uncertainties: ${workspace.uncertainties.length}; Conflicts: ${workspace.conflicts.length}; Pending queries: ${workspace.pendingQueries.length}.`
  );
  lines.push(
    `Read details with ${CONTEXT_STATE_TOOL_NAMES.workspace} (operation: read, workspaceId: ${workspace.workspaceId}).`
  );
  const text = lines.join("\n");
  if (text.length <= limits.maxOverviewChars) {
    return text;
  }
  const marker = `\n...[workspace overview truncated; read ${workspace.workspaceId} for details]`;
  const keep = Math.max(0, limits.maxOverviewChars - marker.length);
  return `${text.slice(0, keep)}${marker}`;
}

/**
 * Merges the selected workspace overview into the caller's focus. The
 * overview becomes part of the mandatory focus entry, so P3 preserves it or
 * fails the build explicitly. No other workspace is included.
 */
export function mergeWorkingContextFocus(
  base: ContextFocus,
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS
): ContextFocus {
  const overview = renderWorkingContextOverview(workspace, limits);
  const baseSummary = base.stateSummary;
  const stateSummary =
    baseSummary === undefined || baseSummary.length === 0
      ? overview
      : `${baseSummary}\n\n${overview}`;
  const activeTaskIds = [
    ...new Set([
      ...(base.activeTaskIds ?? []),
      ...(workspace.taskRef === undefined ? [] : [workspace.taskRef]),
    ]),
  ];
  return {
    ...base,
    stateSummary,
    ...(activeTaskIds.length === 0 ? {} : { activeTaskIds }),
  };
}
