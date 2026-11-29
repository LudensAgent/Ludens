import { DEFAULT_AGENDA_LIMITS, type AgendaItemSummary } from "@ludens/core/context-state/agenda-types.ts";
import type { ContextFocus } from "@ludens/core/context/types.ts";
import type { SessionId } from "@ludens/core/protocol/ids.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludens/core/context-state/types.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
  type WorkingContextChecklistStatus,
  type WorkingContextConstraint,
  type WorkingContextLimits,
  type WorkingContextMilestoneStatus,
  type WorkingContextStore,
  type WorkingContextSummary,
} from "@ludens/core/context-state/workspace-types.ts";

const MAX_OVERVIEW_FINDINGS = 4;
const MAX_OVERVIEW_FINDING_CHARS = 140;
const MAX_OVERVIEW_LINE_CHARS = 140;
const MAX_OVERVIEW_EVIDENCE_CHARS = 80;
const MAX_OVERVIEW_SUMMARY_CHARS = 240;
const MAX_OVERVIEW_CHECKLIST_ITEMS = 10;
const MAX_OVERVIEW_BLOCKED_ITEMS = 2;
const MAX_COMPACT_PROJECT_HEADER_CHARS = 900;
const MAX_PROJECT_HEADER_CHARS = 1_600;
// Space for the distance and signed height delta, including numeric notation and labels.
const ANCHOR_DISTANCE_BUDGET = 64;
export const STALE_SUMMARY_REVISION_LAG = 3;
const STALE_SUMMARY_NEWER_FINDINGS = 2;
const PROGRESS_FACT_RUN_THRESHOLD = 30;
const DETOUR_AGE_FACT_MIN_MS = 5 * 60_000;
const COMMITMENT_DWELL_HINT_RUNS = 3;
const SWITCH_FACT_MIN_COUNT = 2;
const DEFAULT_SWITCH_WINDOW_RUNS = 30;

function progressStatusGlyph(
  status: WorkingContextChecklistStatus | WorkingContextMilestoneStatus
): string {
  switch (status) {
    case "done":
      return "[x]";
    case "active":
      return "[>]";
    case "blocked":
      return "[!]";
    case "deferred":
      return "[~]";
    default:
      return "[ ]";
  }
}

function selectVisibleProgressItems<T extends { readonly status: string }>(
  activeItems: readonly T[],
  maxVisible: number
): {
  readonly visible: readonly T[];
  readonly omittedEarlierDoneCount: number;
  readonly omittedTrailingCount: number;
} {
  if (activeItems.length <= maxVisible) {
    return {
      visible: activeItems,
      omittedEarlierDoneCount: 0,
      omittedTrailingCount: 0,
    };
  }
  const unfinished = activeItems.filter((item) => item.status !== "done");
  const done = activeItems.filter((item) => item.status === "done");
  const visibleUnfinished = unfinished.slice(0, maxVisible);
  const remainingSlots = Math.max(0, maxVisible - visibleUnfinished.length);
  const recentDone =
    remainingSlots > 0 ? done.slice(done.length - remainingSlots) : [];
  const selected = new Set<T>([...recentDone, ...visibleUnfinished]);
  return {
    visible: activeItems.filter((item) => selected.has(item)),
    omittedEarlierDoneCount: done.length - recentDone.length,
    omittedTrailingCount: unfinished.length - visibleUnfinished.length,
  };
}

function truncateOverviewText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}...`;
}

function renderConstraint({ text, appliesWhen, revisitWhen }: WorkingContextConstraint, maxChars = Infinity): string {
  const notes = [
    ...(appliesWhen === undefined ? [] : [`when: ${appliesWhen.replace(/\s+/g, " ")}`]),
    ...(revisitWhen === undefined ? [] : [`revisit: ${revisitWhen.replace(/\s+/g, " ")}`]),
  ];
  if (!notes.length) return truncateOverviewText(text, maxChars);
  const budget = Math.min(maxChars, MAX_OVERVIEW_LINE_CHARS);
  const full = `${text} [${notes.join("; ")}]`;
  if (full.length <= budget) return full;

  // Reserve space for each qualifier so a long statement still reads as conditional.
  const delimiters = " []".length + "; ".length * (notes.length - 1);
  const perPart = Math.max(4, Math.floor((budget - delimiters) / (1 + notes.length)));
  const suffix = ` [${notes.map(note => truncateOverviewText(note, perPart - 3)).join("; ")}]`;
  const remaining = budget - suffix.length;
  if (remaining <= 3) return truncateOverviewText(full, Math.max(0, budget - 3));
  return (text.length <= remaining ? text : truncateOverviewText(text, remaining - 3)) + suffix;
}

/**
 * Optional read-only runtime facts observed for the current model call.
 * Used strictly for factual arithmetic, parent-project recall, and elapsed
 * online duration; never creates goals, tasks, or strategies.
 */
export interface WorkspaceRuntimeFacts {
  readonly affectSummary?: string;
  readonly openAgendas?: readonly AgendaItemSummary[];
  readonly maxOpenAgendas?: number;
  readonly openAgendaCount?: number;
  /** Observed carried quantities from the adapter's inventory field. */
  readonly assetCounts?: ReadonlyMap<string, number>;
  /** Fresh adapter-reported carried quantities, with their report provenance preserved. */
  readonly reportedAssetCounts?: ReadonlyMap<string, number>;
  /** Confirmed placed quantities from active reconciled spatial blueprints. Never inferred. */
  readonly placedAssetCounts?: ReadonlyMap<string, number>;
  /** Last observed container quantities. Present access and contents are unverified. */
  readonly storageAssetCounts?: ReadonlyMap<string, number>;
  readonly currentPosition?: readonly [number, number, number];
  /** Linked or active open long-horizon project workspace, rendered as a compact header. */
  readonly parentProject?: WorkingContext;
  /** Compact list of currently suspended non-project stage workspaces for this session. */
  readonly suspendedStages?: readonly WorkingContextSummary[];
  /** Configured maximum number of simultaneously suspended stage workspaces. */
  readonly maxSuspendedStages?: number;
  /** Online-adjusted wall clock timestamp (ms) used for progress/detour age facts. */
  readonly onlineNowMs?: number;
  /** Consecutive runs with tool activity since last checklist or milestone completion. */
  readonly runsSinceLastProgress?: number;
  /** Number of `currentMethod` revisions recorded since last checklist or milestone completion. */
  readonly methodRevisionsSinceProgress?: number;
  /** Top repeated action labels observed since last checklist or milestone completion. */
  readonly recentActionCounts?: ReadonlyArray<{
    readonly action: string;
    readonly count: number;
  }>;
  /** Online duration (ms) that the active detour has remained open. */
  readonly detourOnlineMs?: number;
  /** Workspace observed for the stage ledger, when supplied by a tracker. */
  readonly stageWorkspaceId?: string;
  /** Online milliseconds since this visit to the workspace was first observed. */
  readonly stageOnlineMs?: number;
  /** Runs with tool activity observed during this visit. */
  readonly stageRuns?: number;
  /** Number of active runs spent on the currently active stage workspace. */
  readonly activeStageRuns?: number;
  /** Count of unfinished non-blocked stage switches observed in the recent sliding window. */
  readonly recentUnfinishedSwitches?: number;
  /** Sliding window size in runs for `recentUnfinishedSwitches`. */
  readonly switchWindowRuns?: number;
}

/**
 * Resolves compact summaries of currently suspended stage workspaces so the
 * Agent can see paused work without losing focus on the active stage.
 */
export async function resolveSuspendedStages(
  store: WorkingContextStore,
  sessionId: SessionId,
  activeWorkspaceId?: string,
  limit = DEFAULT_WORKING_CONTEXT_LIMITS.maxSuspendedStages!
): Promise<readonly WorkingContextSummary[]> {
  const listed = await store.list(sessionId, { limit: 32 });
  return listed
    .filter(
      (entry) =>
        entry.lifecycle === "suspended" &&
        entry.horizon !== "project" &&
        entry.workspaceId !== activeWorkspaceId
    )
    .slice(0, limit);
}

/**
 * Resolves the compact long-horizon project header for an active stage
 * workspace without widening the WorkingContextStore seam.
 */
export async function resolveParentProject(
  store: WorkingContextStore,
  sessionId: SessionId,
  active: WorkingContext
): Promise<WorkingContext | undefined> {
  if (active.horizon === "project") {
    return undefined;
  }
  if (active.parentWorkspaceId !== undefined) {
    const linked = await store.get(sessionId, active.parentWorkspaceId);
    return linked?.horizon === "project" && linked.lifecycle !== "closed"
      ? linked
      : undefined;
  }
  return resolveOpenProject(store, sessionId);
}

export async function resolveOpenProject(
  store: WorkingContextStore,
  sessionId: SessionId
): Promise<WorkingContext | undefined> {
  const listed = await store.list(sessionId, { limit: 16 });
  const openProject = listed.find(
    (entry) =>
      entry.horizon === "project" &&
      entry.lifecycle === "open"
  );
  if (openProject === undefined) {
    return undefined;
  }
  const loaded = await store.get(sessionId, openProject.workspaceId);
  return loaded !== null && loaded.lifecycle === "open" ? loaded : undefined;
}

function renderProjectHeader(
  project: WorkingContext,
  backgroundOnly = false,
  maxChars = MAX_PROJECT_HEADER_CHARS
): string {
  const heading = truncateOverviewText(
    project.goal ?? project.summary ?? project.taskRef ?? "(untitled)",
    120
  );
  const milestones = (project.milestones ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const doneCount = milestones.filter((item) => item.status === "done").length;
  const progressSuffix =
    milestones.length > 0
      ? ` (milestones ${doneCount}/${milestones.length} done)`
      : "";
  const label = backgroundOnly
    ? `Long-horizon project (background) ${project.workspaceId}`
    : `Long-horizon project ${project.workspaceId}`;
  const lines = [
    `${label} (rev ${project.revision}, ${project.lifecycle}): ${heading}${progressSuffix}`,
  ];
  if (milestones.length > 0) {
    const compact = milestones
      .slice(0, 6)
      .map(
        (item) =>
          `${progressStatusGlyph(item.status)} ${item.id}: ${truncateOverviewText(item.title, 48)}`
      )
      .join(" | ");
    const overflow =
      milestones.length > 6 ? ` (+${milestones.length - 6} more)` : "";
    lines.push(`- ${compact}${overflow}`);
  }
  const { constraints } = project;
  const expandedConstraints = constraints.length > 3;
  const budget = expandedConstraints ? maxChars : Math.min(maxChars, MAX_COMPACT_PROJECT_HEADER_CHARS);
  let constraintLine = "";
  if (constraints.length > 0) {
    let visible = constraints;
    if (constraints.length > 5) {
      const operator = constraints.filter(({ id, text }) =>
        id.startsWith("wc_operator") ||
        text.startsWith("[operator_constraint]") ||
        text.startsWith("[operator_suggested]")
      ).slice(0, 2);
      const recent = constraints.filter(constraint => !operator.includes(constraint)).slice(-(5 - operator.length));
      const selected = new Set([...operator, ...recent]);
      visible = constraints.filter(constraint => selected.has(constraint));
    }
    const omitted = constraints.length - visible.length;
    const overflow = omitted > 0 ? ` (+${omitted} more)` : "";
    const compact = visible.map(constraint => renderConstraint(constraint, 100)).join("; ");
    constraintLine = `- Project constraints: ${compact}${overflow}`;
  }
  if (project.anchors?.length) {
    const anchors = project.anchors.slice(-4);
    const prefix = "- Project anchors: ";
    // Reserve the constraint line and allow for anchor separators and line breaks.
    const anchorBudget = expandedConstraints
      ? Math.floor((budget - lines.join("\n").length - constraintLine.length - prefix.length) / anchors.length) - 2
      : Infinity;
    const visibleAnchors = anchors.map(({ id, label, location, note }) => {
      const shortNote = note ? truncateOverviewText(note, 48) : "";
      const full = `${id} [${label}] @ ${location}${shortNote ? ` (${shortNote})` : ""}`;
      if (full.length <= anchorBudget) return full;
      const delimiters = " [] @ ".length + (shortNote ? " ()".length : 0);
      const fieldBudget = Math.max(0, Math.floor((anchorBudget - id.length - delimiters) / (shortNote ? 3 : 2)) - 3);
      const suffix = shortNote ? ` (${truncateOverviewText(shortNote, fieldBudget)})` : "";
      return `${id} [${truncateOverviewText(label, fieldBudget)}] @ ${truncateOverviewText(location, fieldBudget)}${suffix}`;
    });
    lines.push(prefix + visibleAnchors.join("; "));
  }
  if (constraintLine) lines.push(constraintLine);
  if (project.findings.length) {
    const findings = project.findings.slice(-2).map(({ kind, statement }) => `(${kind}) ${truncateOverviewText(statement, 120)}`);
    lines.push(`- Project findings: ${findings.join("; ")}`);
  }
  const header = lines.join("\n");
  return header.length <= budget
    ? header
    : `${header.slice(0, Math.max(0, budget - 3))}...`;
}

function goalSwitchingFact(runtimeFacts?: WorkspaceRuntimeFacts): string | undefined {
  if (
    runtimeFacts?.recentUnfinishedSwitches !== undefined &&
    runtimeFacts.recentUnfinishedSwitches >= SWITCH_FACT_MIN_COUNT
  ) {
    const windowRuns = runtimeFacts.switchWindowRuns ?? DEFAULT_SWITCH_WINDOW_RUNS;
    return `Goal switching fact: ${runtimeFacts.recentUnfinishedSwitches} unfinished stage switch(es) in the last ${windowRuns} run(s). Brief side-trips can use setDetour and anchors within the active stage without abandoning unfinished steps.`;
  }
  return undefined;
}

function continuityBody(limits: WorkingContextLimits, runtimeFacts?: WorkspaceRuntimeFacts, compactAgenda = false) {
  const lines: string[] = [];
  if (
    runtimeFacts?.suspendedStages !== undefined &&
    runtimeFacts.suspendedStages.length > 0
  ) {
    const maxSuspended =
      runtimeFacts.maxSuspendedStages ??
      limits.maxSuspendedStages ??
      DEFAULT_WORKING_CONTEXT_LIMITS.maxSuspendedStages!;
    lines.push(
      `Suspended stages (${runtimeFacts.suspendedStages.length}/${maxSuspended}):`
    );
    for (const suspended of runtimeFacts.suspendedStages.slice(0, maxSuspended)) {
      const label = truncateOverviewText(
        suspended.goal ?? suspended.summary ?? suspended.taskRef ?? "(untitled)",
        80
      );
      const progress =
        suspended.checklistTotal !== undefined && suspended.checklistTotal > 0
          ? ` (${suspended.checklistDone ?? 0}/${suspended.checklistTotal} done)`
          : "";
      const { switchKind, switchReason } = suspended;
      const normalizedReason = switchReason?.replace(/\s+/g, " ").trim() ?? "";
      const switchContext = normalizedReason.length > 0
        ? ` [${switchKind ?? "reason"}: ${truncateOverviewText(normalizedReason, 90)}]`
        : switchKind !== undefined ? ` [${switchKind}]` : "";
      lines.push(`- ${suspended.workspaceId}: ${label}${progress}${switchContext}`);
    }
  }
  if (runtimeFacts?.openAgendas !== undefined || runtimeFacts?.openAgendaCount !== undefined) {
    const agendas = runtimeFacts.openAgendas ?? [];
    const openCount = runtimeFacts.openAgendaCount ?? agendas.length;
    const occupancy = `${openCount}/${runtimeFacts.maxOpenAgendas ?? DEFAULT_AGENDA_LIMITS.maxOpenItems}`;
    if (openCount === 0) {
      lines.push(`Next-stage agenda: ${occupancy} open (use context__agenda to record future goals, ideas, or questions).`);
      return lines;
    }
    if (compactAgenda) {
      lines.push(`Next-stage agenda: ${occupancy} open (query context__agenda when choosing the next stage).`);
      return lines;
    }
    lines.push(`Next-stage agenda (open ${occupancy}):`);
    for (const item of [...agendas].sort((a, b) => Number(b.horizon === "soon") - Number(a.horizon === "soon")).slice(0, 6)) {
      const text = truncateOverviewText(item.text.replace(/\s+/g, " "), 100);
      const note = item.note ? ` (note: ${truncateOverviewText(item.note.replace(/\s+/g, " "), 60)})` : "";
      lines.push(`- ${item.id} [${item.kind}, ${item.horizon}]: ${text}${note}`);
    }
  }
  return lines;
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
  rawName: string | undefined,
  quantity: unknown,
  mode: "partial" | "complete",
): boolean {
  if (rawName === undefined || typeof quantity !== "number") return false;
  const key = mode === "complete" ? rawName.trim() : normalizeAssetKey(rawName);
  if (key.length === 0 || !Number.isFinite(quantity) || quantity < 0) {
    return false;
  }
  counts.set(key, (counts.get(key) ?? 0) + quantity);
  return true;
}

/**
 * Parses observed asset quantities from a generic inventory snapshot value.
 * Supports structured or serialized count maps and item lists, `"empty"`
 * summaries, and comma-separated `<name> x<count>` entries. Returns
 * `undefined` when the value does not encode observable asset counts. Complete
 * mode preserves qualified IDs and requires every entry before inferring absence.
 */
export function parseAssetCounts(
  value: string | Readonly<Record<string, unknown>> | readonly unknown[],
  mode: "partial" | "complete" = "partial",
): ReadonlyMap<string, number> | undefined {
  if (typeof value !== "string") {
    const counts = new Map<string, number>();
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item !== "object" || item === null || Array.isArray(item)) {
          if (mode === "complete") return undefined;
          continue;
        }
        const rec = item as Record<string, unknown>;
        const name = [rec.item, rec.name, rec.resource, rec.id, rec.resourceId]
          .find((id) => typeof id === "string");
        const quantity = [rec.count, rec.quantity, rec.amount]
          .find((n) => typeof n === "number");
        if (!addAssetCount(counts, name, quantity, mode) && mode === "complete") return undefined;
      }
      return value.length === 0 || counts.size > 0 ? counts : undefined;
    }
    const entries = Object.entries(value);
    for (const [key, count] of entries) {
      if (!addAssetCount(counts, key, count, mode) && mode === "complete") return undefined;
    }
    return entries.length === 0 || counts.size > 0 ? counts : undefined;
  }
  const trimmed = value.trim().replace(/^json \S+ (?=[[{])/, "");
  if (trimmed.length === 0 || (mode === "complete" && /(?:…|\.\.\.)$/.test(trimmed))) {
    return undefined;
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const collection: Record<string, unknown> | unknown[] = JSON.parse(trimmed);
      return parseAssetCounts(collection, mode);
    } catch {
      if (mode === "complete") return undefined;
      // Fall through to text summary parser.
    }
  }
  if (/^(?:empty(?:\s*\(\s*\d+\s+empty\b.*\))?|0 items?)$/i.test(trimmed) ||
      (mode === "partial" && /^empty(?:\s*\(|$)/i.test(trimmed))) {
    return new Map();
  }
  // Strip trailing capacity annotation such as "(32 empty, e.g. s9,s10)" or
  // "(0 empty — INVENTORY FULL ...)" before parsing item entries.
  const withoutTrailingCapacity = trimmed.replace(/\(\s*\d+\s+empty\b.*$/i, "")
    .replace(/\s+\[[^\[\]\r\n]+\]/g, "");
  const counts = new Map<string, number>();
  for (const part of withoutTrailingCapacity.split(",")) {
    const entry = part.trim();
    const match = /^([\w.:-][\w.: -]*?)\s+x(\d+)\b(?:\s+\([^()]*\))?/i.exec(entry);
    if (mode === "complete" && match?.[0] !== entry) return undefined;
    if (match === null) continue;
    const name = mode === "complete" ? match[1] : match[1]!.replace(/^[\w.-]+:/, "");
    if (!addAssetCount(counts, name, Number(match[2]), mode) && mode === "complete") return undefined;
  }
  return counts.size > 0 ? counts : undefined;
}

function lookupAssetCount(
  counts: ReadonlyMap<string, number>,
  resource: string
): number | undefined {
  const exact = counts.get(resource.trim());
  if (exact !== undefined) return exact;
  const key = normalizeAssetKey(resource);
  const aliases = [key];
  if (key.endsWith("es") && key.length > 2) aliases.push(key.slice(0, -2));
  if (key.endsWith("s") && key.length > 1) aliases.push(key.slice(0, -1));
  // A human-readable alias can refer to an exact asset only when the match is unique.
  const matches = [...counts].filter(([id]) => {
    const candidate = key.includes(":") ? id : id.slice(id.lastIndexOf(":") + 1);
    return aliases.includes(normalizeAssetKey(candidate));
  });
  return matches.length > 1 ? undefined : matches[0]?.[1] ?? 0;
}

function confirmedPlacedCount(facts: WorkspaceRuntimeFacts | undefined, resource: string): number {
  const counts = facts?.placedAssetCounts;
  return counts === undefined ? 0 : Math.max(0, lookupAssetCount(counts, resource) ?? 0);
}

/** Compares declared targets with carried and confirmed placed quantities, retaining their provenance. */
export function workspaceCarriedNeeds(workspace: WorkingContext, facts?: WorkspaceRuntimeFacts) {
  const counts = facts?.assetCounts ?? facts?.reportedAssetCounts;
  if (counts === undefined || !workspace.needs?.length) return undefined;
  const reported = facts?.assetCounts === undefined;
  const shortfalls = workspace.needs.flatMap(({ resource, quantity }) => {
    const have = lookupAssetCount(counts, resource);
    if (have === undefined) return [];
    const placed = confirmedPlacedCount(facts, resource);
    const short = quantity - have - placed;
    return short > 0
      ? [`${resource} short ${short}${placed > 0 ? ` (after ${placed} placed)` : ""}`]
      : [];
  });
  const shortfallNote = shortfalls.length > 0
    ? `${reported ? "Reported" : "Observed"} carried shortfalls: ${shortfalls.join(", ")}.` : undefined;
  return { counts, reported, shortfallNote };
}

function formatAnchorDistance(
  anchorPos: readonly [number, number, number] | undefined,
  currentPosition: readonly [number, number, number] | undefined
): string {
  if (currentPosition === undefined || anchorPos === undefined) {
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
function workingContextLines(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
) {
  const lines: { text: string; budgetChars?: number; section: "body" | "focus" | "milestones" | "checklist" | "completed" }[] = [];
  const focus = (text: string) => lines.push({ text, section: "focus" });
  const body = (text: string) => lines.push({ text, section: "body" });
  const completed = (text: string) => lines.push({ text, section: "completed" });
  if (
    runtimeFacts?.parentProject !== undefined &&
    runtimeFacts.parentProject.workspaceId !== workspace.workspaceId
  ) {
    const isPreemptiveSideStage =
      workspace.horizon !== "project" &&
      (workspace.switchKind !== undefined ||
        workspace.resumeWorkspaceId !== undefined);
    // Reserve room for the active stage even with a small overview budget.
    const headerBudget = Math.min(MAX_PROJECT_HEADER_CHARS, Math.floor(limits.maxOverviewChars * 2 / 3));
    body(renderProjectHeader(runtimeFacts.parentProject, isPreemptiveSideStage, headerBudget));
  }
  const horizonTag =
    workspace.horizon === undefined ? "" : `, ${workspace.horizon}`;
  const parentTag =
    workspace.parentWorkspaceId === undefined
      ? ""
      : `, parent ${workspace.parentWorkspaceId}`;
  focus(
    `Workspace ${workspace.workspaceId} (revision ${workspace.revision}, ${workspace.lifecycle}${horizonTag}${parentTag}${workspace.parentMilestoneId ? `, milestone ${workspace.parentMilestoneId}` : ""})`
  );
  if (workspace.lifecycle === "suspended") {
    focus('Status fact: this workspace is suspended; resume with context__workspace (operation: select, reopen: true) or update lifecycle:"open".');
  }
  if (runtimeFacts?.affectSummary?.trim()) focus(`Affect: ${truncateOverviewText(runtimeFacts.affectSummary.trim().replace(/\s+/g, " "), MAX_OVERVIEW_LINE_CHARS)}`);
  const checklist = workspace.checklist ?? [];
  const checklistComplete = workspace.lifecycle === "open" && workspace.horizon !== "project" &&
    checklist.length > 0 && checklist.every((item) => item.status === "done" || item.status === "dropped");
  if (checklistComplete) {
    const dropped = checklist.filter((item) => item.status === "dropped").length;
    const outcome = dropped > 0 ? ` (${checklist.length - dropped} done, ${dropped} dropped)` : "";
    focus(`[all checklist items completed — close or update this workspace]${outcome}`);
  }
  const carriedNeeds = workspaceCarriedNeeds(workspace, runtimeFacts);
  const carried = carriedNeeds?.counts;
  const reported = carriedNeeds?.reported;
  if (carriedNeeds?.shortfallNote !== undefined) focus(carriedNeeds.shortfallNote);
  if (workspace.taskRef !== undefined) {
    body(`Task: ${workspace.taskRef}`);
  }
  if (workspace.goal !== undefined && workspace.goal.length > 0) {
    focus(`Goal: ${workspace.goal}`);
  }
  if (
    workspace.switchKind !== undefined ||
    workspace.exitCriterion !== undefined ||
    workspace.resumeWorkspaceId !== undefined
  ) {
    const parts: string[] = [];
    if (workspace.switchKind !== undefined) {
      parts.push(`mode=${workspace.switchKind}`);
    }
    if (workspace.exitCriterion !== undefined) {
      parts.push(`exit when: ${truncateOverviewText(workspace.exitCriterion, MAX_OVERVIEW_LINE_CHARS)}`);
    }
    if (workspace.resumeWorkspaceId !== undefined) {
      parts.push(`resume after exit: ${workspace.resumeWorkspaceId}`);
    }
    focus(`Stage scope: ${parts.join(" | ")}`);
  }
  const stageFacts =
    runtimeFacts?.stageWorkspaceId === undefined || runtimeFacts.stageWorkspaceId === workspace.workspaceId
      ? runtimeFacts
      : undefined;
  const { stageOnlineMs, stageRuns } = stageFacts ?? {};
  if (
    workspace.lifecycle === "open" &&
    ((stageRuns ?? 0) >= 2 || (stageOnlineMs ?? 0) >= 60_000)
  ) {
    const duration = stageOnlineMs !== undefined && stageOnlineMs >= 60_000
      ? `~${Math.round(stageOnlineMs / 60_000)}m online`
      : undefined;
    const runs = stageRuns === undefined || stageRuns === 0
      ? undefined
      : `${stageRuns} ${stageRuns === 1 ? "run" : "runs"} with tool activity`;
    focus(`Stage duration fact: ${[duration, runs].filter(Boolean).join(" across ")} in this workspace.`);
  }
  if (workspace.lifecycle === "open" && workspace.horizon === "project") {
    focus(`Stage scope fact: active workspace is a long-horizon project. Create a bounded horizon:"stage" workspace for the active phase linked via parentWorkspaceId:"${workspace.workspaceId}". This project remains pinned as the header.`);
  } else if (workspace.lifecycle === "open") {
    const openMilestones = (workspace.milestones ?? []).filter(
      (item) => item.status !== "dropped" && item.status !== "done"
    );
    const activeChecklist = (workspace.checklist ?? []).filter(
      (item) => item.status !== "dropped" && item.status !== "done"
    );
    if (openMilestones.length >= 2 && activeChecklist.length >= 3) {
      focus(
        `Planning scope fact: this single workspace (horizon:"${workspace.horizon ?? "unspecified"}") holds ${openMilestones.length} open milestones and ${activeChecklist.length} unfinished checklist items. Multi-stage initiatives can keep a horizon:"project" parent header with bounded horizon:"stage" children, needs budgets, and anchors.`
      );
    }
  }
  if (workspace.detour !== undefined) {
    const resume =
      workspace.detour.resumeAnchorId === undefined
        ? ""
        : ` (resume anchor: ${workspace.detour.resumeAnchorId})`;
    const note =
      workspace.detour.note === undefined ? "" : ` — ${workspace.detour.note}`;
    focus(`Active detour: ${workspace.detour.reason}${resume}${note}`);
    if (
      stageFacts?.detourOnlineMs !== undefined &&
      stageFacts.detourOnlineMs >= DETOUR_AGE_FACT_MIN_MS
    ) {
      const minutes = Math.max(1, Math.round(stageFacts.detourOnlineMs / 60_000));
      focus(
        `Detour age fact: active detour has remained open for ~${minutes}m online.`
      );
    }
  }
  if (workspace.milestones !== undefined && workspace.milestones.length > 0) {
    const activeMilestones = workspace.milestones.filter(
      (item) => item.status !== "dropped"
    );
    const doneCount = activeMilestones.filter(
      (item) => item.status === "done"
    ).length;
    const selection = selectVisibleProgressItems(activeMilestones, 8);
    lines.push({
      text: `Milestones (${doneCount}/${activeMilestones.length} done):`,
      section: doneCount < activeMilestones.length ? "milestones" : "body",
    });
    if (selection.omittedEarlierDoneCount > 0) {
      body(
        `- [x] ... ${selection.omittedEarlierDoneCount} earlier completed ${selection.omittedEarlierDoneCount === 1 ? "milestone" : "milestones"}`
      );
    }
    for (const item of selection.visible) {
      const box = progressStatusGlyph(item.status);
      const criterion =
        item.successCriterion === undefined
          ? ""
          : ` [done when: ${truncateOverviewText(item.successCriterion, MAX_OVERVIEW_EVIDENCE_CHARS)}]`;
      const detail =
        item.status === "done" && item.evidence !== undefined
          ? ` (evidence: ${truncateOverviewText(item.evidence, MAX_OVERVIEW_EVIDENCE_CHARS)})`
          : item.note !== undefined
            ? ` (${truncateOverviewText(item.note, MAX_OVERVIEW_EVIDENCE_CHARS)})`
            : "";
      const progress = item.status === "done" ? completed : focus;
      progress(`- ${box} ${item.id}: ${item.title}${criterion}${detail}`);
    }
    if (selection.omittedTrailingCount > 0) {
      focus(`- ... ${selection.omittedTrailingCount} more milestones`);
    }
  }
  if (workspace.checklist !== undefined && workspace.checklist.length > 0) {
    const activeItems = workspace.checklist.filter(
      (item) => item.status !== "dropped"
    );
    const actionable = ["active", "pending"].flatMap((status) =>
      activeItems.filter((item) => item.status === status)
    );
    const blocked = activeItems
      .filter((item) => item.status === "blocked")
      .sort((left, right) => left.updatedAt - right.updatedAt);
    const blockedSlots = Math.min(
      MAX_OVERVIEW_BLOCKED_ITEMS,
      Math.max(0, MAX_OVERVIEW_CHECKLIST_ITEMS - actionable.length)
    );
    const recentBlocked = blocked.slice(Math.max(0, blocked.length - blockedSlots));
    const omittedBlockedCount = blocked.length - recentBlocked.length;
    const done = activeItems.filter((item) => item.status === "done");
    const selection = selectVisibleProgressItems(
      [...actionable, ...recentBlocked, ...done], MAX_OVERVIEW_CHECKLIST_ITEMS
    );
    const firstActionable = actionable[0];
    if (firstActionable?.status === "active") {
      const text = truncateOverviewText(firstActionable.text, MAX_OVERVIEW_LINE_CHARS);
      focus(
        `Current focus item: ${progressStatusGlyph(firstActionable.status)} ${firstActionable.id}: ${text}`
      );
    }
    lines.push({
      text: `Checklist (${done.length}/${activeItems.length} done):`,
      section: done.length < activeItems.length ? "checklist" : "body",
    });
    for (const item of selection.visible) {
      const box = progressStatusGlyph(item.status);
      const detail =
        item.status === "done" && item.evidence !== undefined
          ? ` (evidence: ${truncateOverviewText(item.evidence, MAX_OVERVIEW_EVIDENCE_CHARS)})`
          : item.note !== undefined
            ? ` (${truncateOverviewText(item.note, MAX_OVERVIEW_EVIDENCE_CHARS)})`
            : "";
      const progress = item.status === "done" ? completed : focus;
      progress(`- ${box} ${item.id}: ${item.text}${detail}`);
    }
    if (selection.omittedTrailingCount > 0) {
      focus(`- ... ${selection.omittedTrailingCount} more checklist items`);
    }
    if (omittedBlockedCount > 0) {
      focus(
        `- [!] ... ${omittedBlockedCount} earlier blocked checklist ${omittedBlockedCount === 1 ? "item" : "items"}`
      );
    }
    if (selection.omittedEarlierDoneCount > 0) {
      body(
        `- [x] ... ${selection.omittedEarlierDoneCount} earlier completed checklist ${selection.omittedEarlierDoneCount === 1 ? "item" : "items"}`
      );
    }
  }
  if (
    workspace.currentMethod !== undefined &&
    workspace.currentMethod.length > 0
  ) {
    const methodRev = workspace.currentMethodRevision ?? 1;
    const summaryRev = workspace.summaryRevision ?? 1;
    const methodLag = Math.max(0, workspace.revision - methodRev);
    const staleMethodTag =
      (workspace.summary.length > 0 && summaryRev > methodRev) ||
      methodLag >= STALE_SUMMARY_REVISION_LAG
        ? ` (stale: rev ${methodRev}, ${methodLag} newer revision(s) — verify or update with ${CONTEXT_STATE_TOOL_NAMES.workspace})`
        : "";
    focus(`Current method${staleMethodTag}: ${workspace.currentMethod}`);
  }
  if (workspace.anchors !== undefined && workspace.anchors.length > 0) {
    focus("Anchors (reusable checkpoints/routes):");
    for (const anchor of workspace.anchors.slice(-6)) {
      const position = parsePosition3D(anchor.location);
      const distance = formatAnchorDistance(position, runtimeFacts?.currentPosition);
      const note = anchor.note === undefined ? "" : ` — ${anchor.note}`;
      const text = `- ${anchor.id} [${anchor.label}]: ${anchor.location}${distance}${note}`;
      // Moving the observer must never change which later body lines fit the epoch anchor.
      lines.push({ section: "focus", text,
        budgetChars: text.length - distance.length + (position ? ANCHOR_DISTANCE_BUDGET : 0) });
    }
  }
  if (workspace.needs !== undefined && workspace.needs.length > 0) {
    const storageAssetCounts = runtimeFacts?.storageAssetCounts;
    const needs = workspace.needs.slice(0, 8).map((need) => ({
      ...need,
      placed: confirmedPlacedCount(runtimeFacts, need.resource),
    }));
    const sources = [
      ...(carried === undefined ? [] : [reported ? "reported carried" : "carried"]),
      ...(needs.some(({ placed }) => placed > 0) ? ["placed"] : []),
      ...(storageAssetCounts === undefined ? [] : ["remembered storage"]),
    ];
    const basis = sources.length === 0 ? "budget only, not owned"
      : sources.length === 1 && carried !== undefined ? `${reported ? "reported" : "observed"} vs budget`
      : `${sources.join(" and ")} vs budget`;
    const formattedNeeds = needs.map(({ resource, quantity, note, placed }) => {
      const suffix = note === undefined ? "" : ` (${note})`;
      const stored = storageAssetCounts === undefined ? 0 : lookupAssetCount(storageAssetCounts, resource);
      const have = carried === undefined ? undefined : lookupAssetCount(carried, resource);
      if (placed > 0) {
        const storage = stored === 0 ? "" : ` + ${stored ?? "unknown"} remembered (unverified)`;
        const remaining = quantity - placed - (have ?? 0) - (stored ?? 0);
        const status = remaining <= 0 ? "met"
          : have === undefined || stored === undefined ? "unknown" : `short ${remaining}`;
        return `${resource} ${have ?? "unknown"} carried + ${placed} placed${storage} / ${quantity} [${status}]${suffix}`;
      }
      if (carried === undefined) {
        return storageAssetCounts === undefined
          ? `${resource} x${quantity}${suffix}`
          : `${resource} ${stored ?? "unknown"} remembered (unverified) / ${quantity}${suffix}`;
      }
      if (have === undefined) return `${resource} [carried quantity unknown for this resource ID] / ${quantity}${suffix}`;
      if (stored === undefined) return `${resource} ${have} carried / ${quantity} [storage quantity unknown]${suffix}`;
      if (stored === 0) {
        const status = have >= quantity ? "met" : `short ${quantity - have}`;
        return `${resource} ${have}/${quantity} [${status}]${suffix}`;
      }
      const remaining = quantity - have - stored;
      const status = have >= quantity
        ? "met carried"
        : remaining <= 0 ? "covered with remembered" : `short ${remaining}`;
      return `${resource} ${have} carried + ${stored} remembered (unverified) / ${quantity} [${status}]${suffix}`;
    });
    focus(`Declared needs (${basis}): ${formattedNeeds.join(", ")}`);
  } else if (workspace.lifecycle === "open" && workspace.horizon === "stage" && !checklistComplete) {
    focus("For supply targets, needs can record each resource and quantity.");
  }
  if ((workspace.unfinishedRevisions ?? 0) >= 2) {
    focus(
      `Plan stability fact: ${workspace.unfinishedRevisions} unfinished goal/checklist revision(s) since last completed item; consider setDetour + anchors to reuse reached progress instead of rewriting the plan.`
    );
  }
  if (
    !checklistComplete &&
    stageFacts?.runsSinceLastProgress !== undefined &&
    stageFacts.runsSinceLastProgress >= PROGRESS_FACT_RUN_THRESHOLD
  ) {
    const elapsedMs =
      stageFacts.onlineNowMs !== undefined &&
      workspace.lastProgressAt !== undefined &&
      stageFacts.onlineNowMs > workspace.lastProgressAt
        ? stageFacts.onlineNowMs - workspace.lastProgressAt
        : undefined;
    const elapsedSuffix =
      elapsedMs !== undefined && elapsedMs >= 60_000
        ? ` (~${Math.round(elapsedMs / 60_000)}m online)`
        : "";
    const checklistItems = (workspace.checklist ?? []).filter(
      (item) => item.status !== "dropped"
    );
    const blockedCount = checklistItems.filter(
      (item) => item.status === "blocked"
    ).length;
    const blockedSuffix =
      blockedCount > 0 ? `, ${blockedCount} blocked` : "";
    const methodRevCount = stageFacts.methodRevisionsSinceProgress ?? 0;
    const methodSuffix =
      methodRevCount >= 2 ? `, ${methodRevCount} method revision(s)` : "";
    const topActions = (stageFacts.recentActionCounts ?? [])
      .filter((entry) => entry.action.length > 0 && entry.count > 0)
      .slice(0, 3)
      .map((entry) => `${entry.action} x${entry.count}`);
    const actionsSuffix =
      topActions.length > 0
        ? `; top actions since last progress: ${topActions.join(", ")}`
        : "";
    focus(
      `Progress fact: ${stageFacts.runsSinceLastProgress} run(s)${elapsedSuffix} since last checklist/milestone completion${blockedSuffix}${methodSuffix}${actionsSuffix}.`
    );
  }
  if (workspace.constraints.length > 0) {
    body("Constraints:");
    for (const constraint of workspace.constraints) {
      body(`- ${renderConstraint(constraint)}`);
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
    body("Findings:");
    for (const finding of prioritized.slice(0, MAX_OVERVIEW_FINDINGS)) {
      const statement = truncateOverviewText(
        finding.statement,
        MAX_OVERVIEW_FINDING_CHARS
      );
      const evidence = finding.evidenceRefs[0];
      body(
        `- (${finding.kind}) ${statement}${
          evidence === undefined ? "" : ` [${evidence}]`
        }`
      );
    }
    if (workspace.findings.length > MAX_OVERVIEW_FINDINGS) {
      body(
        `- ... ${workspace.findings.length - MAX_OVERVIEW_FINDINGS} more findings`
      );
    }
  }
  if (workspace.summary.length > 0) {
    const summaryRev = workspace.summaryRevision ?? 1;
    const revLag = Math.max(0, workspace.revision - summaryRev);
    const newerFindings =
      workspace.summaryUpdatedAt === undefined
        ? 0
        : workspace.findings.filter(
            (finding) => finding.createdAt > workspace.summaryUpdatedAt!
          ).length;
    const staleTag =
      revLag >= STALE_SUMMARY_REVISION_LAG ||
      newerFindings >= STALE_SUMMARY_NEWER_FINDINGS
        ? ` (stale: rev ${summaryRev}, ${revLag} newer revision(s)${newerFindings > 0 ? `, ${newerFindings} newer finding(s)` : ""} — verify against live observations)`
        : "";
    body(
      `Summary${staleTag}: ${truncateOverviewText(workspace.summary, MAX_OVERVIEW_SUMMARY_CHARS)}`
    );
  }
  if (workspace.pendingQueries.length > 0) {
    body("Pending next steps / queries:");
    for (const item of workspace.pendingQueries.slice(0, 4)) {
      body(`- ${truncateOverviewText(item, MAX_OVERVIEW_LINE_CHARS)}`);
    }
  }
  if (workspace.uncertainties.length > 0) {
    body("Uncertainties:");
    for (const item of workspace.uncertainties.slice(0, 4)) {
      body(`- ${truncateOverviewText(item, MAX_OVERVIEW_LINE_CHARS)}`);
    }
  }
  if (
    workspace.horizon !== "project" &&
    stageFacts?.activeStageRuns !== undefined &&
    stageFacts.activeStageRuns > 0 &&
    stageFacts.activeStageRuns < COMMITMENT_DWELL_HINT_RUNS
  ) {
    const checklist = workspace.checklist ?? [];
    if (
      checklist.some((item) => item.status === "pending" || item.status === "active") &&
      !checklist.some((item) => item.status === "done")
    ) {
      focus(
        `Commitment fact: active stage has run ${stageFacts.activeStageRuns} run(s) with 0 completed steps.`
      );
    }
  }
  const switchFact = goalSwitchingFact(runtimeFacts);
  if (switchFact) focus(switchFact);
  const allBlocked = checklist.some(item => item.status === "blocked") &&
    checklist.every(item => item.status === "blocked" || item.status === "done" || item.status === "dropped");
  const compactAgenda = workspace.lifecycle === "open" && workspace.horizon === "stage" &&
    !checklistComplete && !allBlocked && (stageFacts?.runsSinceLastProgress ?? 0) < PROGRESS_FACT_RUN_THRESHOLD;
  continuityBody(limits, runtimeFacts, compactAgenda).forEach(body);
  body(
    `Findings: ${workspace.findings.length}; Uncertainties: ${workspace.uncertainties.length}; Conflicts: ${workspace.conflicts.length}; Pending queries: ${workspace.pendingQueries.length}.`
  );
  body(
    `Read details with ${CONTEXT_STATE_TOOL_NAMES.workspace} (operation: read, workspaceId: ${workspace.workspaceId}).`
  );
  // Clip in the original presentation order so both views retain the same facts.
  const length = lines.reduce((sum, line) => sum + (line.budgetChars ?? line.text.length) + 1, -1);
  if (length <= limits.maxOverviewChars) return lines;
  const marker = `...[workspace overview truncated; read ${workspace.workspaceId} for details]`;
  let remaining = Math.max(0, limits.maxOverviewChars - marker.length - 1);
  const kept: typeof lines = [];
  for (const line of lines) {
    if (line.text.length <= remaining) {
      kept.push(line);
    } else if (remaining > 0) {
      kept.push({ text: line.text.slice(0, remaining), section: line.section });
    }
    remaining -= (line.budgetChars ?? line.text.length) + 1;
    if (remaining <= 0) break;
  }
  kept.push({ text: marker, section: "focus" });
  return kept;
}

export function renderWorkingContextOverview(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): string {
  return workingContextLines(workspace, limits, runtimeFacts).map((line) => line.text).join("\n");
}

/** Keeps the live workspace facts at the end of the current Model Call. */
export function renderWorkingContextSplit(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): { body: string | undefined; activeFocus: string } {
  const lines = workingContextLines(workspace, limits, runtimeFacts);
  const body = lines.filter((line) => line.section !== "focus")
    .map(({ section, text }) => section === "completed" ? text.replace(/\s+/g, " ") : text)
    .join("\n");
  const activeFocus = lines.flatMap(({ section, text }) => {
    if (section === "milestones") return ["Milestones:"];
    if (section === "checklist") return ["Checklist:"];
    return section === "focus" ? [text] : [];
  }).join("\n");
  return {
    body: body || undefined,
    activeFocus,
  };
}

export function mergeNoActiveWorkspaceFocus(
  base: ContextFocus,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): ContextFocus {
  const parent = runtimeFacts?.parentProject;
  const switchFact = goalSwitchingFact(runtimeFacts);
  if (!parent && !runtimeFacts?.suspendedStages?.length && !runtimeFacts?.openAgendas?.length && !switchFact) {
    return base;
  }
  const body = [
    ...(parent ? [renderProjectHeader(parent)] : []),
    ...continuityBody(limits, runtimeFacts),
  ].join("\n");
  const guidance = 'No active stage workspace. Use context__workspace to resume a suspended stage (operation: select, reopen: true) or create a bounded horizon:"stage" workspace.';
  return {
    ...base,
    ...(body ? { stateBody: [base.stateBody, body.slice(0, limits.maxOverviewChars)].filter(Boolean).join("\n\n") } : {}),
    stateSummary: [base.stateSummary, [guidance, switchFact].filter(Boolean).join("\n")].filter(Boolean).join("\n\n"),
  };
}

/** Merges the selected workspace into the caller's mandatory context entries. */
export function mergeWorkingContextFocus(
  base: ContextFocus,
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): ContextFocus {
  const { body, activeFocus } = renderWorkingContextSplit(workspace, limits, runtimeFacts);
  const baseSummary = base.stateSummary;
  const stateSummary =
    baseSummary === undefined || baseSummary.length === 0
      ? activeFocus
      : `${baseSummary}\n\n${activeFocus}`;
  const activeTaskIds = [
    ...new Set([
      ...(base.activeTaskIds ?? []),
      ...(workspace.taskRef === undefined ? [] : [workspace.taskRef]),
    ]),
  ];
  return {
    ...base,
    ...(body === undefined ? {} : { stateBody: [base.stateBody, body].filter(Boolean).join("\n\n") }),
    stateSummary,
    ...(activeTaskIds.length === 0 ? {} : { activeTaskIds }),
  };
}
