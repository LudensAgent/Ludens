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
  if (workspace.goal !== undefined && workspace.goal.length > 0) {
    lines.push(`Goal: ${workspace.goal}`);
  }
  if (workspace.detour !== undefined) {
    const resume =
      workspace.detour.resumeAnchorId === undefined
        ? ""
        : ` (resume anchor: ${workspace.detour.resumeAnchorId})`;
    const note =
      workspace.detour.note === undefined ? "" : ` — ${workspace.detour.note}`;
    lines.push(`Active detour: ${workspace.detour.reason}${resume}${note}`);
  }
  if (workspace.checklist !== undefined && workspace.checklist.length > 0) {
    const activeItems = workspace.checklist.filter(
      (item) => item.status !== "dropped"
    );
    const doneCount = activeItems.filter((item) => item.status === "done").length;
    lines.push(`Checklist (${doneCount}/${activeItems.length} done):`);
    for (const item of activeItems.slice(0, 10)) {
      const box =
        item.status === "done"
          ? "[x]"
          : item.status === "blocked"
            ? "[!]"
            : "[ ]";
      const detail =
        item.status === "done" && item.evidence !== undefined
          ? ` (evidence: ${item.evidence})`
          : item.note !== undefined
            ? ` (${item.note})`
            : "";
      lines.push(`- ${box} ${item.id}: ${item.text}${detail}`);
    }
    if (activeItems.length > 10) {
      lines.push(`- ... ${activeItems.length - 10} more checklist items`);
    }
  }
  if (
    workspace.currentMethod !== undefined &&
    workspace.currentMethod.length > 0
  ) {
    lines.push(`Current method: ${workspace.currentMethod}`);
  }
  if (workspace.anchors !== undefined && workspace.anchors.length > 0) {
    lines.push("Anchors (reusable checkpoints/routes):");
    for (const anchor of workspace.anchors.slice(-6)) {
      const note = anchor.note === undefined ? "" : ` — ${anchor.note}`;
      lines.push(`- ${anchor.id} [${anchor.label}]: ${anchor.location}${note}`);
    }
  }
  if (workspace.needs !== undefined && workspace.needs.length > 0) {
    const formattedNeeds = workspace.needs
      .slice(0, 8)
      .map(
        (need) =>
          `${need.resource} x${need.quantity}${need.note === undefined ? "" : ` (${need.note})`}`
      )
      .join(", ");
    lines.push(`Declared needs (budget only, not owned): ${formattedNeeds}`);
  }
  if ((workspace.unfinishedRevisions ?? 0) >= 2) {
    lines.push(
      `Plan stability fact: ${workspace.unfinishedRevisions} unfinished goal/checklist revision(s) since last completed item; consider setDetour + anchors to reuse reached progress instead of rewriting the plan.`
    );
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
  if (workspace.pendingQueries.length > 0) {
    lines.push("Pending next steps / queries:");
    for (const item of workspace.pendingQueries.slice(0, 4)) {
      lines.push(`- ${item}`);
    }
  }
  if (workspace.uncertainties.length > 0) {
    lines.push("Uncertainties:");
    for (const item of workspace.uncertainties.slice(0, 4)) {
      lines.push(`- ${item}`);
    }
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
