import type { ContextFocus } from "@ludens/core/context/types.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludens/core/context-state/types.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
  type WorkingContextLimits,
} from "@ludens/core/context-state/workspace-types.ts";

const MAX_OVERVIEW_FINDINGS = 4;
const MAX_OVERVIEW_FINDING_CHARS = 140;
const MAX_OVERVIEW_LINE_CHARS = 140;
const MAX_OVERVIEW_EVIDENCE_CHARS = 80;
const MAX_OVERVIEW_SUMMARY_CHARS = 240;

function truncateOverviewText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}...`;
}

/**
 * Optional read-only runtime facts observed for the current model call.
 * Used strictly for factual arithmetic (anchor distance and declared-need
 * inventory comparison); never creates goals, tasks, or strategies.
 */
export interface WorkspaceRuntimeFacts {
  readonly assetCounts?: ReadonlyMap<string, number>;
  readonly currentPosition?: readonly [number, number, number];
}

const LABELED_COORD_RE =
  /\bx\s*[:=]\s*(-?\d+(?:\.\d+)?)\b[\s,;]+y\s*[:=]\s*(-?\d+(?:\.\d+)?)\b[\s,;]+z\s*[:=]\s*(-?\d+(?:\.\d+)?)\b/i;
const TUPLE_COORD_RE =
  /\(?\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)?/;

/**
 * Parses a 3D coordinate triple from JSON (`{"x":..,"y":..,"z":..}`),
 * labeled text (`x=1, y=2, z=3`), or a tuple (`(1, 2, 3)` / `1,2,3`).
 * Returns `undefined` when no finite 3D coordinate is present.
 */
export function parsePosition3D(
  text: string
): readonly [number, number, number] | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const braceStart = trimmed.indexOf("{");
  const braceEnd = trimmed.lastIndexOf("}");
  if (braceStart !== -1 && braceEnd > braceStart) {
    try {
      const parsed: unknown = JSON.parse(
        trimmed.slice(braceStart, braceEnd + 1)
      );
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        const record = parsed as Record<string, unknown>;
        if (
          typeof record.x === "number" &&
          Number.isFinite(record.x) &&
          typeof record.y === "number" &&
          Number.isFinite(record.y) &&
          typeof record.z === "number" &&
          Number.isFinite(record.z)
        ) {
          return [record.x, record.y, record.z];
        }
      }
    } catch {
      // Fall through to text coordinate parsers.
    }
  }
  const labeled = LABELED_COORD_RE.exec(trimmed);
  if (labeled !== null) {
    const x = Number(labeled[1]);
    const y = Number(labeled[2]);
    const z = Number(labeled[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  const tuple = TUPLE_COORD_RE.exec(trimmed);
  if (tuple !== null) {
    const x = Number(tuple[1]);
    const y = Number(tuple[2]);
    const z = Number(tuple[3]);
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      return [x, y, z];
    }
  }
  return undefined;
}

function normalizeAssetKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function addAssetCount(
  counts: Map<string, number>,
  rawName: string,
  quantity: number
): void {
  const key = normalizeAssetKey(rawName);
  if (key.length === 0 || !Number.isFinite(quantity) || quantity < 0) {
    return;
  }
  counts.set(key, (counts.get(key) ?? 0) + quantity);
}

/**
 * Parses observed asset quantities from a generic inventory snapshot value.
 * Supports JSON maps/arrays, `"empty"` summaries, and comma-separated
 * `<name> x<count>` entries (summing across multiple stacks). Returns
 * `undefined` when the value does not encode observable asset counts.
 */
export function parseAssetCounts(
  text: string
): ReadonlyMap<string, number> | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const counts = new Map<string, number>();
      if (Array.isArray(parsed)) {
        let recognized = parsed.length === 0;
        for (const item of parsed) {
          if (typeof item !== "object" || item === null || Array.isArray(item)) {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const name =
            typeof rec.name === "string"
              ? rec.name
              : typeof rec.resource === "string"
                ? rec.resource
                : typeof rec.id === "string"
                  ? rec.id
                  : undefined;
          const qty =
            typeof rec.count === "number"
              ? rec.count
              : typeof rec.quantity === "number"
                ? rec.quantity
                : undefined;
          if (name !== undefined && qty !== undefined) {
            addAssetCount(counts, name, qty);
            recognized = true;
          }
        }
        return recognized ? counts : undefined;
      }
      if (typeof parsed === "object" && parsed !== null) {
        const entries = Object.entries(parsed as Record<string, unknown>);
        let recognized = entries.length === 0;
        for (const [key, value] of entries) {
          if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
            addAssetCount(counts, key, value);
            recognized = true;
          }
        }
        return recognized ? counts : undefined;
      }
    } catch {
      // Fall through to text summary parser.
    }
  }
  if (/^empty(?:\s*\(|$)/i.test(trimmed)) {
    return new Map();
  }
  // Strip trailing capacity annotation such as "(32 empty, e.g. s9,s10)" or
  // "(0 empty — INVENTORY FULL ...)" before parsing item entries.
  const withoutTrailingCapacity = trimmed.replace(/\(\s*\d+\s+empty\b.*$/i, "");
  const counts = new Map<string, number>();
  let matchedAny = false;
  for (const part of withoutTrailingCapacity.split(",")) {
    const entry = part.trim();
    if (entry.length === 0 || entry.startsWith("+")) {
      continue;
    }
    const match = /^(?:[a-z0-9_-]+:)?([a-z0-9_ -]+?)\s+x(\d+)\b/i.exec(entry);
    if (match === null) {
      continue;
    }
    const name = match[1];
    const quantity = Number(match[2]);
    if (name !== undefined && Number.isFinite(quantity) && quantity >= 0) {
      addAssetCount(counts, name, quantity);
      matchedAny = true;
    }
  }
  return matchedAny ? counts : undefined;
}

function lookupAssetCount(
  counts: ReadonlyMap<string, number>,
  resource: string
): number {
  const key = normalizeAssetKey(resource);
  const exact = counts.get(key);
  if (exact !== undefined) {
    return exact;
  }
  if (key.endsWith("es") && key.length > 2) {
    const singularEs = counts.get(key.slice(0, -2));
    if (singularEs !== undefined) {
      return singularEs;
    }
  }
  if (key.endsWith("s") && key.length > 1) {
    const singularS = counts.get(key.slice(0, -1));
    if (singularS !== undefined) {
      return singularS;
    }
  }
  return 0;
}

function formatAnchorDistance(
  location: string,
  currentPosition: readonly [number, number, number] | undefined
): string {
  if (currentPosition === undefined) {
    return "";
  }
  const anchorPos = parsePosition3D(location);
  if (anchorPos === undefined) {
    return "";
  }
  const dx = anchorPos[0] - currentPosition[0];
  const dy = anchorPos[1] - currentPosition[1];
  const dz = anchorPos[2] - currentPosition[2];
  const dist = Math.round(Math.hypot(dx, dy, dz));
  const roundedDy = Math.round(dy);
  const dyText = roundedDy > 0 ? `+${roundedDy}` : String(roundedDy);
  return ` [~${dist}m, dy=${dyText}]`;
}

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
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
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
          ? ` (evidence: ${truncateOverviewText(item.evidence, MAX_OVERVIEW_EVIDENCE_CHARS)})`
          : item.note !== undefined
            ? ` (${truncateOverviewText(item.note, MAX_OVERVIEW_EVIDENCE_CHARS)})`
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
      const distance = formatAnchorDistance(
        anchor.location,
        runtimeFacts?.currentPosition
      );
      const note = anchor.note === undefined ? "" : ` — ${anchor.note}`;
      lines.push(
        `- ${anchor.id} [${anchor.label}]: ${anchor.location}${distance}${note}`
      );
    }
  }
  if (workspace.needs !== undefined && workspace.needs.length > 0) {
    const assetCounts = runtimeFacts?.assetCounts;
    if (assetCounts !== undefined) {
      const reconciledNeeds = workspace.needs
        .slice(0, 8)
        .map((need) => {
          const have = lookupAssetCount(assetCounts, need.resource);
          const status =
            have >= need.quantity
              ? "met"
              : `short ${need.quantity - have}`;
          const note = need.note === undefined ? "" : ` (${need.note})`;
          return `${need.resource} ${have}/${need.quantity} [${status}]${note}`;
        })
        .join(", ");
      lines.push(`Declared needs (observed vs budget): ${reconciledNeeds}`);
    } else {
      const formattedNeeds = workspace.needs
        .slice(0, 8)
        .map(
          (need) =>
            `${need.resource} x${need.quantity}${need.note === undefined ? "" : ` (${need.note})`}`
        )
        .join(", ");
      lines.push(`Declared needs (budget only, not owned): ${formattedNeeds}`);
    }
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
      const statement = truncateOverviewText(
        finding.statement,
        MAX_OVERVIEW_FINDING_CHARS
      );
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
    lines.push(
      `Summary: ${truncateOverviewText(workspace.summary, MAX_OVERVIEW_SUMMARY_CHARS)}`
    );
  }
  if (workspace.pendingQueries.length > 0) {
    lines.push("Pending next steps / queries:");
    for (const item of workspace.pendingQueries.slice(0, 4)) {
      lines.push(`- ${truncateOverviewText(item, MAX_OVERVIEW_LINE_CHARS)}`);
    }
  }
  if (workspace.uncertainties.length > 0) {
    lines.push("Uncertainties:");
    for (const item of workspace.uncertainties.slice(0, 4)) {
      lines.push(`- ${truncateOverviewText(item, MAX_OVERVIEW_LINE_CHARS)}`);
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
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): ContextFocus {
  const overview = renderWorkingContextOverview(workspace, limits, runtimeFacts);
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
