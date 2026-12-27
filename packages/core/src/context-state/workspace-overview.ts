import { DEFAULT_AGENDA_LIMITS, type AgendaItemSummary } from "@ludensagent/core/context-state/agenda-types.ts";
import type { ContextFocus } from "@ludensagent/core/context/types.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state/types.ts";
import {
  DEFAULT_WORKING_CONTEXT_LIMITS,
  type WorkingContext,
  type WorkingContextAnchor,
  type WorkingContextApproach,
  type WorkingContextChecklistStatus,
  type WorkingContextConstraint,
  type WorkingContextGoalKind,
  type WorkingContextLimits,
  type WorkingContextMilestoneStatus,
  type WorkingContextNeed,
  type WorkingContextStore,
  type WorkingContextSummary,
} from "@ludensagent/core/context-state/workspace-types.ts";

const MAX_OVERVIEW_FINDINGS = 4;
const MAX_OVERVIEW_FINDING_CHARS = 140;
const MAX_OVERVIEW_LINE_CHARS = 140;
const MAX_OVERVIEW_EVIDENCE_CHARS = 80;
const MAX_OVERVIEW_SUMMARY_CHARS = 240;
const MAX_OVERVIEW_CHECKLIST_ITEMS = 10;
const MAX_OVERVIEW_BLOCKED_ITEMS = 2;
const MAX_COMPACT_PROJECT_HEADER_CHARS = 900;
const MAX_PROJECT_HEADER_CHARS = 1_600;
// Strategic boundaries (retrospective or no active stage) may show more history.
const MAX_STRATEGIC_PROJECT_HEADER_CHARS = 1_800;
const MAX_PROJECT_APPROACH_CHARS = 160;
const MAX_APPROACH_LEDGER_CHARS = 420;
const MAX_EXPANDED_APPROACH_LEDGER_CHARS = 720;
const MAX_PROJECT_HEADER_ANCHORS = 4;
// Space for a distance and signed height delta, even when the observer's position is absent.
const ANCHOR_DISTANCE_BUDGET = 64;
const ANCHOR_OCTANT_MIN_HORIZONTAL_M = 16;
const HORIZONTAL_OCTANTS = ["-Z", "+X/-Z", "+X", "+X/+Z", "+Z", "-X/+Z", "-X", "-X/-Z"] as const;
const RESERVE_HOLDINGS_BUDGET = 96;
const RESERVE_BASIS_BUDGET = 64;
export const STALE_SUMMARY_REVISION_LAG = 3;
const STALE_SUMMARY_NEWER_FINDINGS = 2;
const PROGRESS_FACT_RUN_THRESHOLD = 100;
const DETOUR_AGE_FACT_MIN_MS = 5 * 60_000;
const DURABLE_DEPLETION_CACHE_MIN_WINDOW_MS = 10 * 60_000;
const DURABLE_DEPLETION_BUCKET_MS = 15 * 60_000;
const COMMITMENT_DWELL_HINT_RUNS = 3;
const SWITCH_FACT_MIN_COUNT = 2;
const DEFAULT_SWITCH_WINDOW_RUNS = 60;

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

function isOperatorConstraint({ id, text }: Pick<WorkingContextConstraint, "id" | "text">): boolean {
  return (
    id.startsWith("wc_operator") ||
    text.startsWith("[operator_constraint]") ||
    text.startsWith("[operator_suggested]")
  );
}

function renderConstraint(
  { text, appliesWhen, revisitWhen, createdAt }: WorkingContextConstraint,
  maxChars = Infinity,
  nowMs?: number
): string {
  const ageMinutes =
    nowMs !== undefined && createdAt !== undefined && nowMs >= createdAt
      ? Math.floor((nowMs - createdAt) / 60_000)
      : undefined;
  const notes = [
    ...(ageMinutes !== undefined && ageMinutes >= 1 ? [`${ageMinutes}m`] : []),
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

export interface AssetDurabilityReading {
  /** Remaining and maximum points across all copies in the measured stacks. */
  readonly remaining: number;
  readonly maximum: number;
  readonly stacks: number;
  /** Lowest single-copy remaining and maximum durability across measured stacks. */
  readonly minRemaining?: number;
  readonly minMaximum?: number;
}

export interface WorkspaceRouteLedgerFacts {
  readonly space?: string;
  readonly cumulativePathM: number;
  readonly netDisplacementM: number;
  readonly maxFrontierRadiusM: number;
  readonly furthestPosition?: readonly [number, number, number];
  readonly revisitedSectors: number;
  /** Coarse sectors entered in this stage visit that had not been visited earlier in the same space. */
  readonly unvisitedSectors?: number;
  /** Coarse sectors entered in this stage visit that were already visited prior to this stage visit in the same space. */
  readonly priorVisitedSectors?: number;
  /** Horizontal 16m columns entered in this stage visit that had never been visited at any elevation in the same space. */
  readonly unvisitedHorizontalSectors?: number;
  /** Horizontal 16m columns entered in this stage visit that were already visited at some elevation in the same space. */
  readonly priorHorizontalSectors?: number;
  /** Path distance (meters) travelled across previously visited sectors during this stage visit. */
  readonly knownCommuteM?: number;
  /** Path distance (meters) travelled inside unvisited sectors during this stage visit. */
  readonly unvisitedPathM?: number;
  /** Maximum Euclidean span (meters) from the first unvisited entry point to the furthest unvisited position. */
  readonly unvisitedSpanM?: number;
  /** Furthest coordinates reached inside unvisited territory during this stage visit. */
  readonly furthestUnvisitedPosition?: readonly [number, number, number];
}

/** Furthest observed reach within one Cartesian octant of a space. */
export interface WorkspaceSpaceFrontierBearing {
  /** Axis-relative 8-way octant label (`-Z`, `+X/-Z`, `+X`, `+X/+Z`, `+Z`, `-X/+Z`, `-X`, `-X/-Z`). */
  readonly octant: string;
  readonly maxRadiusM: number;
  readonly furthestPosition: readonly [number, number, number];
}

/** Cumulative cross-stage exploration coverage envelope for one space. */
export interface WorkspaceSpaceFrontierEnvelope {
  readonly space: string;
  readonly origin: readonly [number, number, number];
  readonly totalHorizontalSectors: number;
  readonly maxRadiusM: number;
  readonly bearings: readonly WorkspaceSpaceFrontierBearing[];
}

export interface WorkspaceResourceRateEntry {
  readonly resource: string;
  readonly kind: "count" | "durability" | "metric";
  /** Optional display unit for metric-pool rates (for example "foodPts" or "MJ"). */
  readonly unit?: string;
  /** Consumed stack units, lost durability points, or consumed metric units within the observed online window. */
  readonly consumed: number;
  /** Online duration in milliseconds over which the loss was observed. */
  readonly onlineWindowMs: number;
  /** Carried units, remaining durability, or carried metric total at the latest reading, when known. */
  readonly remainingCarried?: number;
  readonly maxDurability?: number;
  /** Verified stored units and last-observed stored units have separate provenance. */
  readonly storedVerified?: number;
  readonly storedRemembered?: number;
}

/**
 * Game-agnostic per-unit scalar metric contributions for interchangeable
 * consumable or fuel resources (for example nutrition/saturation, fuel energy,
 * or potion recovery). Optional; adapters without such resources omit it.
 */
export interface ResourceMetricDefinition {
  /** Optional human-readable label used in rendered prose (for example `"food_reserve"` while preserving key `"hunger"`). */
  readonly displayLabel?: string;
  /** Short display unit label (for example "foodPts", "sat", "MJ"). Defaults to the metric key. */
  readonly unit?: string;
  /** Optional secondary metric displayed alongside this primary metric. */
  readonly companionMetric?: string;
  /** Per-item unit contribution for reliable (non-adverse) items, keyed by normalized asset id. */
  readonly perUnit: Readonly<Record<string, number>>;
  /** Optional adverse/risky items excluded from reliable pool totals (reported separately when carried). */
  readonly excludedItems?: readonly string[];
}

export type ResourceMetricCatalog = Readonly<Record<string, ResourceMetricDefinition>>;

export interface WorkspaceDurableDepletionEntry {
  readonly resource: string;
  readonly depletedCount: number;
  readonly replacedCount: number;
  readonly unitMaxDurability?: number;
  readonly onlineWindowMs: number;
  /** Present on a game-agnostic prefix rollup summarizing this many distinct items. */
  readonly itemCount?: number;
}

/** Observed expenditure across closed project stages since milestone progress. */
export interface ApproachExpenditureLedgerFact {
  readonly projectWorkspaceId: string;
  readonly targetMilestoneId?: string;
  readonly approachId?: string;
  readonly expectedStages?: number;
  readonly closedStagesWithoutMilestone: number;
  readonly stagesSinceLastRetrospective: number;
  readonly totalOnlineMs: number;
  readonly reworkAndUpkeepOnlineMs: number;
  /** Scheduled idle wait accumulated in this approach scope (ms). */
  readonly idleWaitMs?: number;
  readonly totalMovementOnlineMs: number;
  readonly totalKnownCommuteM: number;
  readonly detourCount: number;
  readonly setbackCount: number;
  /** Severe setback counts grouped by observed coordinate space / dimension. */
  readonly setbacksBySpace?: Readonly<Record<string, number>>;
  /** Most recent severe setback facts (bounded), each prefixed with its observed space when known. */
  readonly recentSetbacks?: readonly string[];
  /**
   * Project-wide cumulative facts since the last parent milestone completion.
   * Unlike per-approach counters, these never reset when `approachId` or
   * `targetMilestoneId` changes without completing a milestone.
   */
  readonly projectSinceLastMilestone?: {
    readonly onlineMs: number;
    readonly approachSwitches: number;
    readonly setbacks: number;
    readonly stagesInterruptedBySetback: number;
    readonly closedStages?: number;
    readonly reworkOnlineMs?: number;
    readonly idleWaitMs?: number;
  };
  /** Times the Agent reaffirmed the current approach within this scope without advancing a parent milestone. */
  readonly reaffirmsWithoutMilestone?: number;
  /** Last observed stages in this approach scope, oldest first, bounded to the most recent five. */
  readonly recentStages?: ReadonlyArray<{
    readonly workspaceId: string;
    readonly goalKind: WorkingContextGoalKind;
    readonly goal?: string;
    readonly onlineMs: number;
    readonly closed: boolean;
  }>;
  readonly byGoalKind: Readonly<Partial<Record<WorkingContextGoalKind, {
    readonly stages: number;
    readonly onlineMs: number;
    readonly knownCommuteM?: number;
  }>>>;
  readonly topLosses: ReadonlyArray<{
    readonly resource: string;
    readonly kind: "count" | "durability" | "metric";
    /** Optional display unit for metric-pool losses (for example "foodPts" or "MJ"). */
    readonly unit?: string;
    readonly totalConsumed: number;
    readonly meanPerStage: number;
    readonly verifiedStageRunway?: number;
  }>;
}

/**
 * Optional read-only runtime facts observed for the current model call.
 * Used for factual arithmetic, parent-project recall, elapsed online duration,
 * and local observations. These facts do not change workspace records.
 */
export interface WorkspaceRuntimeFacts {
  readonly affectSummary?: string;
  readonly facilityPerimeterFact?: string;
  readonly cultivatedPlotFact?: string;
  readonly localAccessFrictionFact?: string;
  readonly showFacilityPerimeterInActiveStage?: boolean;
  readonly showCultivatedPlotInActiveStage?: boolean;
  readonly openAgendas?: readonly AgendaItemSummary[];
  readonly maxOpenAgendas?: number;
  readonly openAgendaCount?: number;
  /** Current wall-clock timestamp (ms) used to format factual ages (e.g. stale open agendas). */
  readonly now?: number;
  /** Observed carried quantities from the adapter's inventory field. */
  readonly assetCounts?: ReadonlyMap<string, number>;
  /** Lower bounds from a partial inventory. Omitted stacks do not establish absence. */
  readonly partialAssetCounts?: ReadonlyMap<string, number>;
  /** Provenance of the latest carried inventory/durability reading when known. */
  readonly carriedOrigin?: "observed" | "reported";
  /** Remaining and maximum durability summed across freshly reported or observed carried stacks. */
  readonly carriedDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  /** Durability readings from the visible stacks of a partial inventory. */
  readonly partialCarriedDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  /** Fresh adapter-reported carried quantities, with their report provenance preserved. */
  readonly reportedAssetCounts?: ReadonlyMap<string, number>;
  /** Confirmed placed quantities from active reconciled spatial blueprints. Never inferred. */
  readonly placedAssetCounts?: ReadonlyMap<string, number>;
  /** Last observed container quantities. Present access and contents are unverified. */
  readonly storageAssetCounts?: ReadonlyMap<string, number>;
  /** Current-session observed or adapter-reported container quantities. */
  readonly verifiedStorageAssetCounts?: ReadonlyMap<string, number>;
  /** Optional game-agnostic scalar metric definitions for interchangeable consumable/fuel pools. */
  readonly resourceMetrics?: ResourceMetricCatalog;
  /**
   * Optional 8-way bearing labels ordered clockwise from `-Z`
   * (`[-Z, +X/-Z, +X, +X/+Z, +Z, -X/+Z, -X, -X/-Z]`), e.g. compass directions.
   */
  readonly horizontalBearingLabels?: readonly [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  readonly currentPosition?: readonly [number, number, number];
  /** Fresh observed or adapter-reported space from the declared dimension slot. */
  readonly currentSpace?: string;
  /** Adapter space identifiers used to distinguish ambiguous anchor labels from spaces. */
  readonly knownSpaces?: readonly string[];
  /** Linked or active open long-horizon project workspace, rendered as a compact header. */
  readonly parentProject?: WorkingContext;
  readonly approachLedgerFact?: ApproachExpenditureLedgerFact;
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
  /** Severe setbacks observed in this workspace since last checklist or milestone completion. */
  readonly setbacksSinceProgress?: number;
  /** Most recent severe setback summary observed since last checklist or milestone completion. */
  readonly lastSetbackSummary?: string;
  /** Top repeated action labels observed since last checklist or milestone completion. */
  readonly recentActionCounts?: ReadonlyArray<{
    readonly action: string;
    readonly count: number;
  }>;
  /** Online duration (ms) that the active detour has remained open. */
  readonly detourOnlineMs?: number;
  /** Workspace observed for the stage ledger, when supplied by a tracker. */
  readonly stageWorkspaceId?: string;
  /** Conservative fallback for a stage without an Agent-declared activity kind. */
  readonly inferredGoalKind?: WorkingContextGoalKind;
  readonly stageRouteFacts?: WorkspaceRouteLedgerFacts;
  readonly priorStageSpaceRoutes?: ReadonlyArray<WorkspaceRouteLedgerFacts & { readonly space: string }>;
  readonly spaceFrontierStagnation?: {
    readonly space: string;
    readonly zeroNewSectorStages: number;
    readonly cumulativeKnownPathM: number;
    readonly totalVisitedSectors: number;
  };
  /** Cross-stage cumulative explored envelope for the active space. */
  readonly spaceFrontierEnvelope?: WorkspaceSpaceFrontierEnvelope;
  readonly recentStageMixFact?: {
    readonly resupplyStages: number;
    readonly resupplyOnlineMs: number;
    readonly explorationStages: number;
    readonly explorationOnlineMs: number;
    readonly windowStages: number;
  };
  /** Consecutive completed resupply stages in the current project or unparented session streak. */
  readonly projectReworkFact?: {
    readonly resupplyStagesSinceParentMilestone: number;
    readonly resupplyOnlineMs: number;
    /** Last observed milestone baseline for a linked project, comparable with the live project header. */
    readonly parent?: { readonly workspaceId: string; readonly completedMilestones: number };
  };
  /** Observed stack and durability losses in this stage and space. */
  readonly explorationDrainRates?: readonly WorkspaceResourceRateEntry[];
  /** Observed stack and durability losses across the session's online windows. */
  readonly sessionBurnRates?: readonly WorkspaceResourceRateEntry[];
  /** Observed durable-copy decreases accompanied by wear loss, and subsequent count increases. */
  readonly durableDepletionFacts?: readonly WorkspaceDurableDepletionEntry[];
  /** True during a single-turn scheduled macro retrospective run. */
  readonly isMacroRetrospective?: boolean;
  /** Active run reasoning mode ("fast" tactical vs "deliberate" strategic). */
  readonly reasoningMode?: "fast" | "deliberate";
  /** Concise factual container distribution for strategic-boundary overviews. */
  readonly storageSummaryFact?: string;
  /** Online milliseconds since this visit to the workspace was first observed. */
  readonly stageOnlineMs?: number;
  /** Online milliseconds since this stage visit entered its current coordinate space. */
  readonly stageSpaceOnlineMs?: number;
  /** Runs with tool activity observed during this visit. */
  readonly stageRuns?: number;
  /** Movement or navigation executions recorded during this stage visit. */
  readonly stageMovementExecutions?: number;
  /** Online milliseconds spent in movement or navigation during this stage visit. */
  readonly stageMovementOnlineMs?: number;
  /** Resource targets recorded in needs across recent stage workspaces. */
  readonly recurringResupplyFacts?: ReadonlyArray<{
    readonly resource: string;
    readonly stageCount: number;
    readonly quantities: readonly number[];
  }>;
  /** Number of active runs spent on the currently active stage workspace. */
  readonly activeStageRuns?: number;
  /** Count of unfinished non-blocked stage switches observed in the recent sliding window. */
  readonly recentUnfinishedSwitches?: number;
  /** Sliding window size in runs for `recentUnfinishedSwitches`. */
  readonly switchWindowRuns?: number;
}

export function resolveEffectiveGoalKind(
  workspace: WorkingContext,
  runtimeFacts?: WorkspaceRuntimeFacts,
): WorkingContextGoalKind | undefined {
  if (workspace.horizon === "project") return undefined;
  const inferred = runtimeFacts?.stageWorkspaceId === undefined || runtimeFacts.stageWorkspaceId === workspace.workspaceId
    ? runtimeFacts?.inferredGoalKind
    : undefined;
  return workspace.goalKind ?? inferred ?? (workspace.needs?.length ? "gathering" : undefined);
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

const PROJECT_ANCHOR_CLUSTER_RADIUS_M = 32;

function sameAnchorClusterSpace(
  left: SpaceIdentity | undefined,
  right: SpaceIdentity | undefined
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return sameSpace(left, right);
}

function isWithinAnchorCluster(
  a: readonly [number, number, number] | undefined,
  b: readonly [number, number, number] | undefined
): boolean {
  if (a === undefined || b === undefined) return false;
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  const dz = a[2] - b[2];
  return dx * dx + dy * dy + dz * dz <= PROJECT_ANCHOR_CLUSTER_RADIUS_M * PROJECT_ANCHOR_CLUSTER_RADIUS_M;
}

function selectSpatiallyDiverseAnchors<T extends {
  readonly tag: {
    readonly anchorPos: readonly [number, number, number] | undefined;
    readonly staticSpace: SpaceIdentity | undefined;
    readonly anchorSpace: SpaceIdentity | undefined;
  };
}>(
  pool: readonly T[],
  count: number,
  spaceMode: "static" | "resolved"
): T[] {
  if (count <= 0) return [];
  if (pool.length <= count) return [...pool];
  const spaceOf = (item: T) => spaceMode === "static" ? item.tag.staticSpace : item.tag.anchorSpace;
  const kept: T[] = [];
  const deferred: T[] = [];
  for (let i = pool.length - 1; i >= 0; i--) {
    const candidate = pool[i];
    const space = spaceOf(candidate);
    const crowded = kept.some(existing =>
      sameAnchorClusterSpace(spaceOf(existing), space) &&
      isWithinAnchorCluster(existing.tag.anchorPos, candidate.tag.anchorPos)
    );
    if (!crowded) {
      kept.push(candidate);
      if (kept.length >= count) break;
    } else {
      deferred.push(candidate);
    }
  }
  for (const candidate of deferred) {
    if (kept.length >= count) break;
    kept.push(candidate);
  }
  const selected = new Set(kept);
  return pool.filter(candidate => selected.has(candidate));
}

function prepareProjectAnchorLine(
  anchors: readonly WorkingContextAnchor[],
  facts: WorkspaceRuntimeFacts | undefined,
  maxChars: number
) {
  const count = Math.min(anchors.length, MAX_PROJECT_HEADER_ANCHORS);
  const overflow = anchors.length > count ? ` (+${anchors.length - count} more)` : "";
  const prefix = "\n- Project anchors: ";
  const overhead = prefix.length + "; ".length * (count - 1) + overflow.length;
  const perAnchor = Math.floor((maxChars - overhead) / count);
  const currentSpace = normalizeSpace(facts?.currentSpace);
  const explicitSpaceKeys = new Set(
    anchors.flatMap(({ location, space }) => {
      const resolved = normalizeSpace(
        space?.trim() || parseAnchorSpace(location, facts?.knownSpaces)
      );
      return resolved === undefined ? [] : [resolved.id];
    })
  );
  const multiSpacePool = explicitSpaceKeys.size >= 2;
  const candidates = anchors.map(({ id, label, location, space, note }) => {
    const rawTag = formatAnchorLocationTag(
      location,
      facts?.currentPosition,
      currentSpace,
      facts?.knownSpaces,
      space,
      facts?.horizontalBearingLabels,
    );
    const tag =
      multiSpacePool &&
      currentSpace !== undefined &&
      rawTag.anchorSpace === undefined &&
      rawTag.text.length > 0
        ? { ...rawTag, text: "" }
        : rawTag;
    const shortNote = note ? truncateOverviewText(note, 48) : "";
    const delimiters = " [] @ ".length + (shortNote ? " ()".length : 0);
    const available = perAnchor - id.length - delimiters - tag.budgetChars;
    const fieldBudget = label.length + location.length + shortNote.length <= available
      ? Infinity : Math.max(0, Math.floor(available / (shortNote ? 3 : 2)) - 3);
    const description = `${id} [${truncateOverviewText(label, fieldBudget)}] @ ${truncateOverviewText(location, fieldBudget)}`;
    const suffix = shortNote ? ` (${truncateOverviewText(shortNote, fieldBudget)})` : "";
    return { id, label, description, tag, suffix, width: description.length + tag.budgetChars + suffix.length };
  });
  const recent = selectSpatiallyDiverseAnchors(candidates, count, "static");
  // Prefer matching anchors when an omitted qualified anchor can displace a default one
  // in the observer's current space, or when a foreign-space anchor would crowd out
  // same-space/unscoped anchors. Static anchor descriptions stay in the cached body for
  // the active space (rebuilding only on rare space changes) while live tags stay in focus.
  const variesBySpace =
    candidates.some(candidate =>
      !recent.includes(candidate) &&
      candidate.tag.staticSpace !== undefined &&
      recent.some(shown =>
        shown.tag.staticSpace?.id !== candidate.tag.staticSpace?.id || (candidate.tag.explicit && !shown.tag.explicit)
      )
    ) ||
    (currentSpace !== undefined &&
      recent.some(shown => shown.tag.anchorSpace !== undefined && !sameSpace(shown.tag.anchorSpace, currentSpace)) &&
      candidates.some(candidate => !recent.includes(candidate) && (
        candidate.tag.anchorSpace === undefined || sameSpace(candidate.tag.anchorSpace, currentSpace)
      )));
  let visible = recent;
  if (variesBySpace && currentSpace !== undefined) {
    const matching = candidates.filter(({ tag }) => tag.anchorSpace !== undefined && sameSpace(tag.anchorSpace, currentSpace));
    const unscoped = candidates.filter(({ tag }) => tag.anchorSpace === undefined);
    const foreign = candidates.filter(candidate => !matching.includes(candidate) && !unscoped.includes(candidate));
    const recentMatches = selectSpatiallyDiverseAnchors(matching, count, "resolved");
    const afterMatches = count - recentMatches.length;
    const recentUnscoped = selectSpatiallyDiverseAnchors(unscoped, afterMatches, "resolved");
    const afterUnscoped = afterMatches - recentUnscoped.length;
    const selected = new Set([
      ...recentMatches,
      ...recentUnscoped,
      ...selectSpatiallyDiverseAnchors(foreign, afterUnscoped, "resolved"),
    ]);
    visible = candidates.filter(candidate => selected.has(candidate));
  }
  // Reserve the widest rows so changing dimensions cannot shift later cached facts.
  const widths = variesBySpace
    ? candidates.map(row => row.width).sort((a, b) => b - a).slice(0, count)
    : visible.map(row => row.width);
  const budgetChars = overhead + widths.reduce((sum, width) => sum + width, 0);
  return {
    budgetChars,
    render(available: number) {
      const end = available >= prefix.length + overflow.length ? overflow : "";
      let room = available - end.length;
      let text = "";
      let bodyText = "";
      const tags: string[] = [];
      function appendStatic(field: string) {
        const shown = field.slice(0, room);
        text += shown;
        bodyText += shown;
        room -= shown.length;
      }
      visible.forEach(({ id, label, description, tag, suffix }, index) => {
        appendStatic((index === 0 ? prefix : "; ") + description);
        if (tag.budgetChars <= room && tag.text) {
          text += tag.text;
          const trimmedLabel = label.trim();
          const shortLabel =
            trimmedLabel.length > 0 && trimmedLabel.toLowerCase() !== id.toLowerCase()
              ? ` (${truncateOverviewText(trimmedLabel, 24)})`
              : "";
          tags.push(`${id}${shortLabel}${tag.text}`);
        }
        room = Math.max(0, room - tag.budgetChars);
        appendStatic(suffix);
      });
      text += end;
      const liveTags = tags.length ? `Project anchors: ${tags.join("; ")}` : undefined;
      return {
        text,
        bodyText: bodyText + end,
        liveFocus: liveTags,
      };
    },
  };
}

function clipProjectText(text: string, budget: number) {
  return text.length <= budget ? text : `${text.slice(0, budget - 1)}…`;
}

function projectApproachLine(approach: WorkingContextApproach) {
  const target = approach.targetMilestoneId === undefined ? "" : ` -> ${approach.targetMilestoneId}`;
  const estimate = approach.expectedStages === undefined ? "" : `, est <=${approach.expectedStages} ${approach.expectedStages === 1 ? "stage" : "stages"}`;
  const prefix = `- Approach (${approach.id}${target}${estimate}): `.replace(/\s+/g, " ");
  const summary = approach.summary.replace(/\s+/g, " ");
  const revisit = approach.revisitWhen?.replace(/\s+/g, " ");
  const room = MAX_PROJECT_APPROACH_CHARS - prefix.length - " [revisit: ]".length;
  const revisitBudget = Math.max(room - summary.length, Math.floor(room / 2));
  const suffix = revisit !== undefined && revisitBudget > 0 ? ` [revisit: ${clipProjectText(revisit, revisitBudget)}]` : "";
  return clipProjectText(prefix + summary, MAX_PROJECT_APPROACH_CHARS - suffix.length) + suffix;
}

function projectApproachLedgerLine(
  projectWorkspaceId: string,
  fact?: ApproachExpenditureLedgerFact,
  expanded = false,
  resourceMetrics?: ResourceMetricCatalog,
) {
  if (fact?.projectWorkspaceId !== projectWorkspaceId) return undefined;
  const projectSince = fact.projectSinceLastMilestone;
  const hasIdleWait = fact.idleWaitMs !== undefined && fact.idleWaitMs >= 60_000;
  if (fact.closedStagesWithoutMilestone < 1 && projectSince === undefined && !hasIdleWait) return undefined;
  const { closedStagesWithoutMilestone: stages, topLosses } = fact;
  const duration = (ms: number) => ms === 0 ? "0min" : approximateDuration(ms / 1000);
  const milestoneSuffix = projectSince === undefined
    ? ""
    : `; since last milestone: ${[
        `${duration(projectSince.onlineMs)} online`,
        ...(projectSince.closedStages !== undefined && projectSince.closedStages > 0
          ? [`${projectSince.closedStages} closed ${projectSince.closedStages === 1 ? "stage" : "stages"}`]
          : []),
        ...(projectSince.reworkOnlineMs !== undefined && projectSince.reworkOnlineMs > 0
          ? [`${duration(projectSince.reworkOnlineMs)} rework/upkeep`]
          : []),
        ...(projectSince.idleWaitMs !== undefined && projectSince.idleWaitMs >= 60_000
          ? [`${duration(projectSince.idleWaitMs)} idle wait`]
          : []),
        ...(projectSince.approachSwitches > 0
          ? [`${projectSince.approachSwitches} approach ${projectSince.approachSwitches === 1 ? "switch" : "switches"}`]
          : []),
        ...(projectSince.setbacks > 0
          ? [`${projectSince.setbacks} ${projectSince.setbacks === 1 ? "setback" : "setbacks"}`]
          : []),
      ].join(", ")}`;
  const id = fact.approachId === undefined ? "" : ` (${clipProjectText(fact.approachId.replace(/\s+/g, " "), 24)})`;
  if (stages < 1) {
    const idlePart = fact.idleWaitMs !== undefined && fact.idleWaitMs >= 60_000
      ? `, ${duration(fact.idleWaitMs)} idle wait`
      : "";
    return clipProjectText(
      `- Approach ledger${id}: 0 closed stages in current approach${idlePart}${milestoneSuffix}`,
      expanded ? MAX_EXPANDED_APPROACH_LEDGER_CHARS : MAX_APPROACH_LEDGER_CHARS
    );
  }
  const budgetSuffix = expanded && fact.expectedStages !== undefined && stages > fact.expectedStages
    ? ` (est <=${fact.expectedStages})`
    : "";
  const details = [
    `${stages} closed ${stages === 1 ? "stage" : "stages"}${budgetSuffix} without milestone progress`,
    `${duration(fact.totalOnlineMs)} online`,
    `${duration(fact.reworkAndUpkeepOnlineMs)} rework/upkeep`,
  ];
  if (fact.idleWaitMs !== undefined && fact.idleWaitMs >= 60_000) {
    details.push(`${duration(fact.idleWaitMs)} idle wait`);
  }
  if (fact.totalKnownCommuteM > 0) details.push(`${fact.totalKnownCommuteM < 1 ? "<1" : Math.round(fact.totalKnownCommuteM)}m known commute`);
  if (fact.setbackCount > 0) details.push(`${fact.setbackCount} ${fact.setbackCount === 1 ? "setback" : "setbacks"}`);
  if ((fact.reaffirmsWithoutMilestone ?? 0) > 0) {
    details.push(`${fact.reaffirmsWithoutMilestone} ${fact.reaffirmsWithoutMilestone === 1 ? "reaffirm" : "reaffirms"}`);
  }
  const lossSegment = topLosses.length
    ? (() => {
        const unitOf = (kind: "count" | "durability" | "metric", unit?: string) =>
          kind === "durability" ? "dur" : kind === "metric" ? unit ?? "metric" : "units";
        const losses = topLosses.slice(0, expanded ? 4 : 3).map(({ resource, kind, unit, totalConsumed, verifiedStageRunway }) => {
          const runway = verifiedStageRunway === undefined ? "" : ` (runway ${verifiedStageRunway} stg)`;
          const metricLabel = kind === "metric"
            ? (resolveResourceMetric(resource, resourceMetrics)?.definition.displayLabel ?? resource)
            : resource;
          return `${clipProjectText(metricLabel.replace(/\s+/g, " "), 24)} -${totalConsumed} ${unitOf(kind, unit)}${runway}`;
        });
        return `, losses: ${losses.join(", ")}`;
      })()
    : "";
  return clipProjectText(`- Approach ledger${id}: ${details.join(", ")}${milestoneSuffix}${lossSegment}`,
    expanded ? MAX_EXPANDED_APPROACH_LEDGER_CHARS : MAX_APPROACH_LEDGER_CHARS);
}

function deferredStageLine(project: WorkingContext) {
  const draft = project.lastDeferredStage;
  return draft && `Last deferred draft (not executed by deferral, may be stale) ${truncateOverviewText(draft.label, 120)}. context__workspace operation:read workspaceId:${project.workspaceId} draftOnly:true. To discard, update with clearDraft:true.`;
}

function renderProjectHeader(
  project: WorkingContext,
  runtimeFacts?: WorkspaceRuntimeFacts,
  backgroundOnly = false,
  maxChars = MAX_PROJECT_HEADER_CHARS,
  strategicBoundary = false
) {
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
  if (project.approach) lines.push(projectApproachLine(project.approach));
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
      const operator = constraints.filter(isOperatorConstraint).slice(0, 2);
      const recent = constraints.filter(constraint => !operator.includes(constraint)).slice(-(5 - operator.length));
      const selected = new Set([...operator, ...recent]);
      visible = constraints.filter(constraint => selected.has(constraint));
    }
    const omitted = constraints.length - visible.length;
    const overflow = omitted > 0 ? ` (+${omitted} more)` : "";
    const compact = visible
      .map(constraint => renderConstraint(constraint, 100, runtimeFacts?.onlineNowMs))
      .join("; ");
    constraintLine = `- Project guardrails (editable): ${compact}${overflow}`;
  }
  const intro = lines.join("\n");
  const parts: (string | ReturnType<typeof prepareProjectAnchorLine>
    | { bodyText: string; text: string; budgetChars: number; liveFocus?: string })[] = [intro];
  let introBudget = intro.length;
  const expandedLedger = runtimeFacts?.isMacroRetrospective === true;
  const ledger = projectApproachLedgerLine(
    project.workspaceId,
    runtimeFacts?.approachLedgerFact,
    expandedLedger,
    runtimeFacts?.resourceMetrics,
  );
  if (ledger) {
    const budgetChars = (expandedLedger ? MAX_EXPANDED_APPROACH_LEDGER_CHARS : MAX_APPROACH_LEDGER_CHARS) + 1;
    parts.push({
      budgetChars,
      render(available) {
        const line = available > 1 ? clipProjectText(ledger, available - 1) : "";
        return { text: line ? `\n${line}` : "", bodyText: "", liveFocus: line || undefined };
      },
    });
    introBudget += budgetChars;
  }
  if (project.needs?.length) {
    const visible = project.needs.slice(0, 6);
    const overflow = project.needs.length > visible.length ? ` (+${project.needs.length - visible.length} more)` : "";
    const targets = visible.map(need => formatNeedHoldings(need, undefined)).join(", ");
    const basis = needsBasis(runtimeFacts);
    const items = basis ? visible.map(need => formatNeedHoldings(need, runtimeFacts)).join(", ") : targets;
    const line = `Project reserves (${basis ?? "budget only"}): ${items}${overflow}`;
    const bodyText = `\n- Project reserves: ${targets}${overflow}`;
    const budgetChars = bodyText.length + RESERVE_BASIS_BUDGET + RESERVE_HOLDINGS_BUDGET * visible.length;
    parts.push({ bodyText, text: `\n- ${line}`, budgetChars, liveFocus: basis && line });
    introBudget += budgetChars;
  }
  if (project.anchors?.length && strategicBoundary) {
    // Reserve the constraint line and allow for anchor separators and line breaks.
    const anchorBudget = expandedConstraints || project.anchors.length > MAX_PROJECT_HEADER_ANCHORS
      ? budget - introBudget - (constraintLine ? constraintLine.length + 1 : 0)
      : Infinity;
    parts.push(prepareProjectAnchorLine(project.anchors, runtimeFacts, anchorBudget));
  }
  if (constraintLine) parts.push(`\n${constraintLine}`);
  if (project.findings.length) {
    // Strategic boundaries surface more history; active-stage headers stay compact.
    const findingCount = runtimeFacts?.isMacroRetrospective === true || strategicBoundary ? 5 : 2;
    const findings = project.findings.slice(-findingCount).reverse().map(({ id, kind, statement, evidenceRefs }) =>
      `${id} (${kind}) ${truncateOverviewText(statement, 120)} [${evidenceRefs.length ? `${evidenceRefs.length} refs` : "uncited"}]`
    );
    parts.push(`\n- Historical notes, not live. Search all ${project.findings.length} with operation:read workspaceId:${project.workspaceId} findingQuery:<id or text>.`);
    parts.push(`\n- Project findings (editable): ${findings.join("; ")}`);
  }
  // Clip static fields against fixed tag widths. The split view keeps live distances in the focus.
  const length = parts.reduce((sum, part) => sum + (typeof part === "string" ? part.length : part.budgetChars), 0);
  // Keep the header truncation marker outside the bounded approach and ledger rows.
  const marker = (project.approach || ledger) && budget > 3 ? "\n..." : "...";
  const suffix = length > budget ? marker.slice(0, budget) : "";
  let remaining = budget - suffix.length;
  let text = "";
  let bodyText = "";
  const liveFocus: string[] = [];
  for (const part of parts) {
    if (remaining <= 0) break;
    if (typeof part === "string") {
      const visible = part.slice(0, remaining);
      text += visible;
      bodyText += visible;
      remaining -= visible.length;
    } else if ("render" in part) {
      const rendered = part.render(Math.min(remaining, part.budgetChars));
      text += rendered.text;
      bodyText += rendered.bodyText;
      if (rendered.liveFocus) liveFocus.push(rendered.liveFocus);
      remaining -= part.budgetChars;
    } else {
      const available = Math.min(remaining, part.budgetChars);
      const targets = part.bodyText.slice(0, available);
      bodyText += targets;
      if (part.text.length <= available) {
        text += part.text;
        if (part.liveFocus) liveFocus.push(part.liveFocus);
      } else {
        text += targets;
      }
      remaining -= part.budgetChars;
    }
  }
  return {
    text: text + suffix,
    bodyText: bodyText + suffix,
    liveFocus: liveFocus.join("\n") || undefined,
    budgetChars: Math.min(length, budget),
  };
}

function approximateDuration(seconds: number) {
  return seconds < 60 ? "~" + Math.max(1, Math.round(seconds)) + "sec" : "~" + Math.round(seconds / 60) + "min";
}

function projectReworkLine(facts?: WorkspaceRuntimeFacts, stageParentId?: string) {
  const fact = facts?.projectReworkFact;
  if (!fact || fact.resupplyStagesSinceParentMilestone < 2 || fact.resupplyOnlineMs < 120_000) return undefined;
  const parent = facts.parentProject;
  const baseline = fact.parent;
  if (baseline && stageParentId !== undefined && stageParentId !== baseline.workspaceId) return undefined;
  if (baseline && parent) {
    const completed = (parent.milestones ?? []).filter(item => item.status === "done").length;
    if (parent.workspaceId !== baseline.workspaceId || completed !== baseline.completedMilestones) return undefined;
  }
  return `Project rework fact: ${fact.resupplyStagesSinceParentMilestone} recent gathering/production stages (~${Math.round(fact.resupplyOnlineMs / 60_000)}min online) completed with 0 parent project milestones advanced.`;
}

function renderDurableDepletion(
  facts?: readonly WorkspaceDurableDepletionEntry[],
  carriedCounts?: ReadonlyMap<string, number>,
  allowBodyCache = false,
): { readonly text: string; readonly cacheable: boolean } | undefined {
  if (!facts?.length) return undefined;
  const individual = facts
    .filter(({ depletedCount, replacedCount, itemCount }) =>
      itemCount === undefined && (depletedCount >= 2 || (depletedCount >= 1 && replacedCount >= 1)))
    .slice(0, 4);
  const family = facts.filter(({ itemCount }) => itemCount !== undefined).slice(0, 1);
  const rendered = [...individual, ...family];
  if (!rendered.length) return undefined;
  const cacheable = allowBodyCache &&
    rendered.every(({ onlineWindowMs }) => onlineWindowMs >= DURABLE_DEPLETION_CACHE_MIN_WINDOW_MS);
  const durationOf = (onlineWindowMs: number) => {
    if (onlineWindowMs === 0) return "~0sec";
    const effectiveMs = cacheable
      ? Math.max(
          DURABLE_DEPLETION_BUCKET_MS,
          Math.round(onlineWindowMs / DURABLE_DEPLETION_BUCKET_MS) * DURABLE_DEPLETION_BUCKET_MS,
        )
      : onlineWindowMs;
    return approximateDuration(effectiveMs / 1_000);
  };
  const labelOf = (resource: string) => truncateOverviewText(resource, MAX_OVERVIEW_EVIDENCE_CHARS);
  const entries = [
    ...individual.map(({ resource, depletedCount, replacedCount, unitMaxDurability, onlineWindowMs }) => {
      const carried = carriedCounts === undefined ? undefined : lookupAssetCount(carriedCounts, resource);
      const details = [
        replacedCount > 0 && `replaced ${replacedCount}x`,
        unitMaxDurability !== undefined && `unit capacity ${unitMaxDurability} dur`,
        carried !== undefined && Number.isFinite(carried) && carried >= 0 && `now ${carried} carried`,
      ].filter(Boolean).join(", ");
      return `${labelOf(resource)} depleted ${depletedCount}x${details ? ` (${details})` : ""} over ${durationOf(onlineWindowMs)} online`;
    }),
    ...family.map(({ resource, depletedCount, replacedCount, itemCount, onlineWindowMs }) =>
      `${labelOf(resource)} combined depleted ${depletedCount}x across ${itemCount} items ` +
      `(${replacedCount}x replaced) over ${durationOf(onlineWindowMs)} online`),
  ];
  return { text: `Durable depletion fact: ${entries.join("; ")}.`, cacheable };
}

const RECENT_RATE_EXTRAPOLATION_MIN_WINDOW_MS = 120_000;

function resourceRateFact(
  view: "exploration" | "gathering" | "recent",
  rates?: readonly WorkspaceResourceRateEntry[],
  options?: { readonly suppressShortWindowRate?: boolean },
): string | undefined {
  const observed = rates?.filter(entry => entry.consumed > 0 && entry.onlineWindowMs > 0);
  if (!observed?.length) return undefined;
  if (view === "recent") observed.sort((a, b) => b.consumed / b.onlineWindowMs - a.consumed / a.onlineWindowMs);
  const entries = observed.slice(0, view === "recent" ? 3 : 4).map(entry => {
    const { resource, kind, consumed, onlineWindowMs, remainingCarried, maxDurability, storedVerified, storedRemembered } = entry;
    const unit = kind === "durability" ? " dur" : kind === "metric" && entry.unit ? ` ${entry.unit}` : "";
    const per10m = Math.round((consumed / (onlineWindowMs / 600_000)) * 10) / 10;
    const rate = `~${per10m}${unit}/10min`;
    if (view === "recent") {
      const stockout = kind === "metric" && remainingCarried === 0 ? ` (0${unit} carried)` : "";
      if (options?.suppressShortWindowRate === true && onlineWindowMs < RECENT_RATE_EXTRAPOLATION_MIN_WINDOW_MS) {
        return `${resource} -${consumed}${unit} over ${approximateDuration(onlineWindowMs / 1_000)} online${stockout}`;
      }
      return `${resource} ${rate} online${stockout}`;
    }
    const loss = `${resource} -${consumed}${unit}`;
    if (view === "exploration") {
      let runway = "";
      if (remainingCarried === 0) runway = `, 0${kind === "metric" ? unit : ""} left`;
      else if (remainingCarried !== undefined) {
        const runwaySeconds = (remainingCarried / consumed) * (onlineWindowMs / 1_000);
        const capacity = kind === "durability" && maxDurability ? `/${maxDurability} dur` : kind === "metric" ? unit : "";
        runway = `, ${remainingCarried}${capacity} left (${approximateDuration(runwaySeconds)} at current drain)`;
      }
      return `${loss} (${rate}${runway})`;
    }
    let stock = "";
    if (kind === "durability" && remainingCarried !== undefined) {
      const capacity = maxDurability === undefined ? "" : `/${maxDurability}`;
      stock = `, stock: ${remainingCarried}${capacity} dur carried`;
    } else if ((kind === "count" || kind === "metric") && (remainingCarried !== undefined || storedVerified !== undefined || storedRemembered !== undefined)) {
      const metricUnit = kind === "metric" ? unit : "";
      const verified = (storedVerified ?? 0) > 0 ? ` + ${storedVerified}${metricUnit} stored` : "";
      const remembered = (storedRemembered ?? 0) > 0 ? ` + ${storedRemembered}${metricUnit} remembered` : "";
      stock = `, stock: ${remainingCarried === undefined ? "unknown" : `${remainingCarried}${metricUnit}`} carried${verified}${remembered}`;
    }
    return `${loss} over ${approximateDuration(onlineWindowMs / 1_000)} online (${rate}${stock})`;
  });
  const label = {
    exploration: "Exploration drain fact",
    gathering: "Gathering burn-rate fact (session-wide)",
    recent: "Recent consumption fact",
  }[view];
  return `${label}: ${entries.join("; ")}.`;
}

function facilityPerimeterFact(runtimeFacts?: WorkspaceRuntimeFacts): string | undefined {
  const fact = runtimeFacts?.facilityPerimeterFact?.trim();
  return fact ? truncateOverviewText(fact, 320) : undefined;
}

function localAccessFrictionFact(runtimeFacts?: WorkspaceRuntimeFacts): string | undefined {
  const fact = runtimeFacts?.localAccessFrictionFact?.trim();
  return fact ? truncateOverviewText(fact, 317) : undefined;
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

function formatAgendaAgeBucket(ageMs: number): string {
  return ageMs >= 24 * 60 * 60_000
    ? `${Math.floor(ageMs / (24 * 60 * 60_000))}d`
    : ageMs >= 60 * 60_000
      ? `${Math.floor(ageMs / (60 * 60_000))}h`
      : `${Math.floor(ageMs / 60_000)}m`;
}

function formatStaticReminderDelay(delayMs: number): string {
  const sec = Math.max(1, Math.round(delayMs / 1_000));
  if (sec < 60 || (sec < 120 && sec % 60 !== 0)) return `+${sec}s`;
  if (sec < 3_600) return `+${Math.round(sec / 60)}m`;
  return `+${Math.round(sec / 3_600)}h`;
}

function dueAgendaLine(runtimeFacts?: WorkspaceRuntimeFacts): string | undefined {
  const now = runtimeFacts?.now;
  const agendas = runtimeFacts?.openAgendas;
  if (now === undefined || !Number.isFinite(now) || agendas === undefined || agendas.length === 0) {
    return undefined;
  }
  const dueItems = agendas
    .filter((item) => item.status === "open" && item.checkAfterAt !== undefined && now >= item.checkAfterAt)
    .sort((a, b) => (a.checkAfterAt ?? 0) - (b.checkAfterAt ?? 0));
  if (dueItems.length === 0) return undefined;
  const rendered = dueItems.slice(0, 3).map((item) => {
    const text = truncateOverviewText(item.text.replace(/\s+/g, " "), 72);
    const overdueMs = now - item.checkAfterAt!;
    const overdueMin = Math.floor(overdueMs / 60_000);
    const overdueTag = overdueMin >= 60
      ? ` (+${Math.floor(overdueMin / 60)}h)`
      : overdueMin >= 1
        ? ` (+${overdueMin}m)`
        : "";
    return `${item.id} [DUE] ${text}${overdueTag}`;
  });
  const suffix = dueItems.length > 3 ? ` (+${dueItems.length - 3} more)` : "";
  return `Due agenda: ${rendered.join("; ")}${suffix}`;
}

function continuityBody(
  limits: WorkingContextLimits,
  runtimeFacts?: WorkspaceRuntimeFacts,
  compactContinuity = false,
  compactAgenda = compactContinuity,
  includeAgendaAge = false,
  stageCreatedAt?: number
) {
  const suspended: string[] = [];
  const agenda: string[] = [];
  if (
    !compactContinuity &&
    runtimeFacts?.suspendedStages !== undefined &&
    runtimeFacts.suspendedStages.length > 0
  ) {
    const maxSuspended =
      runtimeFacts.maxSuspendedStages ??
      limits.maxSuspendedStages ??
      DEFAULT_WORKING_CONTEXT_LIMITS.maxSuspendedStages!;
    suspended.push(
      `Suspended stages (${runtimeFacts.suspendedStages.length}/${maxSuspended}):`
    );
    for (const suspendedStage of runtimeFacts.suspendedStages.slice(0, maxSuspended)) {
      const label = truncateOverviewText(
        suspendedStage.goal ?? suspendedStage.summary ?? suspendedStage.taskRef ?? "(untitled)",
        80
      );
      const progress =
        suspendedStage.checklistTotal !== undefined && suspendedStage.checklistTotal > 0
          ? ` (${suspendedStage.checklistDone ?? 0}/${suspendedStage.checklistTotal} done)`
          : "";
      const { switchKind, switchReason } = suspendedStage;
      const normalizedReason = switchReason?.replace(/\s+/g, " ").trim() ?? "";
      const switchContext = normalizedReason.length > 0
        ? ` [${switchKind ?? "reason"}: ${truncateOverviewText(normalizedReason, 90)}]`
        : switchKind !== undefined ? ` [${switchKind}]` : "";
      suspended.push(`- ${suspendedStage.workspaceId}: ${label}${progress}${switchContext}`);
    }
  }
  if (runtimeFacts?.openAgendas !== undefined || runtimeFacts?.openAgendaCount !== undefined) {
    const agendas = runtimeFacts.openAgendas ?? [];
    const openCount = runtimeFacts.openAgendaCount ?? agendas.length;
    const occupancy = `${openCount}/${runtimeFacts.maxOpenAgendas ?? DEFAULT_AGENDA_LIMITS.maxOpenItems}`;
    if (openCount === 0) {
      agenda.push(`Next-stage agenda: ${occupancy} open (use context__agenda to record future goals, ideas, or questions).`);
    } else if (compactAgenda) {
      agenda.push(`Next-stage agenda: ${occupancy} open (query context__agenda when choosing the next stage).`);
    } else {
      agenda.push(`Next-stage agenda (open ${occupancy}):`);
      const now = includeAgendaAge ? runtimeFacts.now : undefined;
      for (const item of [...agendas].sort((a, b) => Number(b.horizon === "soon") - Number(a.horizon === "soon")).slice(0, 6)) {
        const text = truncateOverviewText(item.text.replace(/\s+/g, " "), 100);
        const note = item.note ? ` (note: ${truncateOverviewText(item.note.replace(/\s+/g, " "), 60)})` : "";
        const liveAgeMs = now !== undefined && item.updatedAt !== undefined ? now - item.updatedAt : undefined;
        const preStageAgeMs =
          !includeAgendaAge && stageCreatedAt !== undefined && item.updatedAt !== undefined
            ? stageCreatedAt - item.updatedAt
            : undefined;
        const ageTag =
          liveAgeMs !== undefined && liveAgeMs >= 15 * 60_000
            ? `, age ${formatAgendaAgeBucket(liveAgeMs)}`
            : preStageAgeMs !== undefined && preStageAgeMs >= 15 * 60_000
              ? `, pre-stage ${formatAgendaAgeBucket(preStageAgeMs)}`
              : "";
        const reminderTag =
          item.checkAfterAt !== undefined && item.updatedAt !== undefined && item.checkAfterAt > item.updatedAt
            ? `, check ${formatStaticReminderDelay(item.checkAfterAt - item.updatedAt)}`
            : "";
        agenda.push(`- ${item.id} [${item.kind}, ${item.horizon}${ageTag}${reminderTag}]: ${text}${note}`);
      }
    }
  }
  return { suspended, agenda };
}

const COORD_NUMBER = /[+-]?\d+(?:\.\d+)?/.source;
const COORD_AXIS = String.raw`(${COORD_NUMBER}(?:\.\.${COORD_NUMBER})?)`;
const LABELED_COORD_RE = new RegExp(String.raw`\bx\s*[:=]\s*${COORD_AXIS}\b[\s,;]+y\s*[:=]\s*${COORD_AXIS}\b[\s,;]+z\s*[:=]\s*${COORD_AXIS}\b`, "i");
const TUPLE_COORD_RE = new RegExp(String.raw`\(?\s*${COORD_AXIS}\s*,\s*${COORD_AXIS}\s*,\s*${COORD_AXIS}\s*\)?`);
const ANCHOR_COORD_RE = new RegExp(`${LABELED_COORD_RE.source}|${TUPLE_COORD_RE.source}`, "i");

function locationRecord(text: string) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function anchorSpaceCandidate(text: string) {
  const record = locationRecord(text);
  if (record) {
    for (const value of [record.space, record.dimension]) {
      if (typeof value === "string" && value.trim()) return { name: value.trim(), explicit: true };
    }
  }
  const textStart = text.search(ANCHOR_COORD_RE);
  const jsonStart = record && [record.x, record.y, record.z].every(Number.isFinite) ? text.indexOf("{") : -1;
  const coords = Math.min(textStart >= 0 ? textStart : Infinity, jsonStart >= 0 ? jsonStart : Infinity);
  if (!Number.isFinite(coords)) return undefined;
  const prefix = text.slice(0, coords).trim();
  const explicit = /^in\s+/i.test(prefix) || prefix.endsWith(":");
  const name = prefix.replace(/^in\s+/i, "").replace(/[@:]$/, "").trimEnd();
  if (!explicit && !prefix.endsWith("@") && /\s/.test(name)) return undefined;
  if (!name || !/^[\p{L}\p{N}_./: -]+$/u.test(name) ||
    /^(?:[xyz]|pos(?:ition)?|coords?|coordinates?)$/i.test(name) ||
    (!explicit && /^(?:at|near|around|from|to|by)$/i.test(name))) {
    return undefined;
  }
  return { name, explicit };
}

function resolveAnchorSpace(candidate: ReturnType<typeof anchorSpaceCandidate>, knownSpaces?: readonly string[]) {
  if (!candidate || candidate.explicit || knownSpaces === undefined) return candidate?.name;
  const space = normalizeSpace(candidate.name);
  return space && knownSpaces.some(name => {
    const known = normalizeSpace(name);
    return known !== undefined && sameSpace(space, known);
  }) ? candidate.name : undefined;
}

/** Reads a declared space or resolves an ambiguous coordinate prefix against the supplied catalog. */
export function parseAnchorSpace(text: string, knownSpaces?: readonly string[]): string | undefined {
  return resolveAnchorSpace(anchorSpaceCandidate(text), knownSpaces);
}

/**
 * Parses a 3D coordinate triple from JSON (`{"x":..,"y":..,"z":..}`),
 * labeled text (`x=1, y=2, z=3`), or a tuple (`(1, 2, 3)` / `1,2,3`).
 * Text axes expressed as intervals use their midpoints.
 * Returns `undefined` when no finite 3D coordinate is present.
 */
export function parsePosition3D(
  text: string
): readonly [number, number, number] | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const record = locationRecord(trimmed);
  if (record &&
    typeof record.x === "number" && Number.isFinite(record.x) &&
    typeof record.y === "number" && Number.isFinite(record.y) &&
    typeof record.z === "number" && Number.isFinite(record.z)
  ) {
    return [record.x, record.y, record.z];
  }
  for (const pattern of [LABELED_COORD_RE, TUPLE_COORD_RE]) {
    const match = pattern.exec(trimmed);
    if (!match) continue;
    const [x, y, z] = match.slice(1).map(axis => {
      const [start, end] = axis.split("..");
      return end === undefined ? Number(start) : (Number(start) + Number(end)) / 2;
    });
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

function isValidAssetKey(key: string): boolean {
  return key.length > 0 && !key.startsWith(":") && !key.endsWith(":") && !key.startsWith("/") && !key.endsWith("/");
}

const EMPTY_INVENTORY_RE = /^(?:empty(?:\s*\(\s*\d+\s+empty\b.*\))?|0 items?)$/i;
const INVENTORY_STACK_RE = /^([\p{L}\p{N}\p{M}_.:/-][\p{L}\p{N}\p{M}_.: /-]*?)\s+x(\d+)\b(?:\s+\(([^()]*)\))?/iu;

function inventoryTextEntries(text: string) {
  // Capacity and slot annotations can contain commas of their own.
  return text.replace(/\(\s*\d+\s+empty\b.*$/i, "").replace(/\s+\[[^\[\]\r\n]+\]/g, "")
    .split(",").map(part => part.trim());
}

function inventoryItemName(item: Readonly<Record<string, unknown>>) {
  const ids = [item.resourceId, item.id, item.item, item.resource]
    .filter(id => typeof id === "string").map(id => id.trim()).filter(Boolean);
  return ids.find(id => id.includes(":")) ?? ids[0] ?? (typeof item.name === "string" ? item.name.trim() || undefined : undefined);
}

/** Sums the remaining and maximum durability of individual carried stacks with a usable reading. */
export function parseAssetDurability(
  value: string | Readonly<Record<string, unknown>> | readonly unknown[],
  mode: "partial" | "complete" = "complete",
): ReadonlyMap<string, AssetDurabilityReading> | undefined {
  const readings = new Map<string, AssetDurabilityReading>();
  const unitMins = new Map<string, { remaining: number; maximum: number }>();
  const addReading = (name: string, remaining: unknown, maximum: unknown, count: number) => {
    if (typeof maximum !== "number" || !Number.isFinite(maximum) || maximum <= 0 ||
      typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > maximum ||
      count <= 0 || !Number.isFinite(maximum * count)) return;
    const key = name.trim();
    if (!isValidAssetKey(key)) return;
    const prior = readings.get(key);
    const priorMin = unitMins.get(key);
    let minRemaining = remaining;
    let minMaximum = maximum;
    if (
      priorMin !== undefined &&
      priorMin.maximum > 0 &&
      (priorMin.remaining / priorMin.maximum < remaining / maximum ||
        (priorMin.remaining / priorMin.maximum === remaining / maximum && priorMin.remaining < remaining))
    ) {
      minRemaining = priorMin.remaining;
      minMaximum = priorMin.maximum;
    }
    unitMins.set(key, { remaining: minRemaining, maximum: minMaximum });
    const nextStacks = (prior?.stacks ?? 0) + 1;
    readings.set(key, {
      remaining: (prior?.remaining ?? 0) + remaining * count,
      maximum: (prior?.maximum ?? 0) + maximum * count,
      stacks: nextStacks,
      ...(nextStacks > 1 ? { minRemaining, minMaximum } : {}),
    });
  };
  if (typeof value === "string") {
    let text = value.trim().replace(/^json \S+ (?=[[{])/, "");
    const ellipsis = /(?:…|\.\.\.)$/;
    if (ellipsis.test(text)) {
      if (mode === "complete") return undefined;
      text = text.replace(ellipsis, "").trimEnd();
    }
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const inventory: Record<string, unknown> | unknown[] = JSON.parse(text);
        return parseAssetDurability(inventory, mode);
      } catch {
        if (mode === "complete") return undefined;
        // Fall through to the text summary parser.
      }
    }
    if (EMPTY_INVENTORY_RE.test(text)) return readings;
    for (const entry of inventoryTextEntries(text)) {
      const stack = INVENTORY_STACK_RE.exec(entry);
      if (mode === "complete" && stack?.[0] !== entry) return undefined;
      if (stack === null) continue;
      const wear = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(stack[3]?.trim() ?? "");
      if (wear) addReading(stack[1], Number(wear[1]), Number(wear[2]), Number(stack[2]));
    }
    return mode === "complete" || readings.size > 0 ? readings : undefined;
  }
  if (isRecord(value)) {
    if (Array.isArray(value.items)) value = value.items;
    else if (inventoryItemName(value) !== undefined) value = [value];
    else {
      // Count maps carry no wear. A keyed stack may carry a reading under its asset name.
      value = Object.entries(value).map(([name, item]) => {
        if (typeof item === "number") return { name, count: item };
        if (isRecord(item) && ["count", "quantity", "amount", "maxDurability"].some(key => key in item)) return { ...item, name };
        return undefined;
      });
    }
  }
  for (const item of value) {
    if (item === null) continue;
    if (!isRecord(item)) {
      if (mode === "complete") return undefined;
      continue;
    }
    const name = inventoryItemName(item);
    const count = item.count ?? item.quantity ?? item.amount;
    if (!name || (count !== undefined && (typeof count !== "number" || !Number.isFinite(count) || count < 0))) {
      if (mode === "complete") return undefined;
      continue;
    }
    const maximum = item.maxDurability;
    const remaining = item.durability ?? (typeof item.durabilityUsed === "number" && typeof maximum === "number"
      ? maximum - item.durabilityUsed : undefined);
    addReading(name, remaining, maximum, count ?? 1);
  }
  return mode === "complete" || readings.size > 0 ? readings : undefined;
}

function addAssetCount(
  counts: Map<string, number>,
  rawName: string | undefined,
  quantity: unknown,
  mode: "partial" | "complete",
): boolean {
  if (rawName === undefined || typeof quantity !== "number") return false;
  const trimmed = rawName.trim();
  if (!isValidAssetKey(trimmed) || !Number.isFinite(quantity) || quantity < 0) return false;
  const key = mode === "complete" ? trimmed : normalizeAssetKey(trimmed.replace(/^[\p{L}\p{N}\p{M}_.-]+:/u, ""));
  if (!isValidAssetKey(key)) return false;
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
        if (!isRecord(item)) {
          if (mode === "complete") return undefined;
          continue;
        }
        const name = inventoryItemName(item);
        const quantity = [item.count, item.quantity, item.amount]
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
  if (EMPTY_INVENTORY_RE.test(trimmed) ||
      (mode === "partial" && /^empty(?:\s*\(|$)/i.test(trimmed))) {
    return new Map();
  }
  const counts = new Map<string, number>();
  for (const entry of inventoryTextEntries(trimmed)) {
    const match = INVENTORY_STACK_RE.exec(entry);
    if (mode === "complete" && match?.[0] !== entry) return undefined;
    if (match === null) continue;
    if (!addAssetCount(counts, match[1], Number(match[2]), mode) && mode === "complete") return undefined;
  }
  return counts.size > 0 ? counts : undefined;
}

function roundMetricValue(value: number): number {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function localAssetKey(id: string): string {
  const separator = id.lastIndexOf(":");
  return separator >= 0 ? id.slice(separator + 1) : id;
}

export interface ResourceMetricContributor {
  readonly label: string;
  readonly count: number;
  readonly perUnit: number;
  readonly total: number;
}

export interface ResourceMetricTotalResult {
  readonly total: number;
  readonly contributors: readonly ResourceMetricContributor[];
  readonly excludedCarried: ReadonlyArray<{ readonly label: string; readonly count: number }>;
}

/**
 * Resolves a declared need resource against an optional adapter metric catalog.
 * Exact or normalized metric-key match returns the metric definition; otherwise
 * a unique metric unit label (exact normalized or underscore-free compact form)
 * resolves to that metric as long as it does not collide with an item key in
 * any metric's `perUnit` or `excludedItems`. Ordinary item names return
 * `undefined`.
 */
export function resolveResourceMetric(
  resource: string,
  catalog?: ResourceMetricCatalog,
): { readonly key: string; readonly definition: ResourceMetricDefinition } | undefined {
  if (catalog === undefined) return undefined;
  const trimmed = resource.trim();
  if (!trimmed) return undefined;
  if (Object.hasOwn(catalog, trimmed)) return { key: trimmed, definition: catalog[trimmed]! };
  const normalized = normalizeAssetKey(trimmed);
  const entries = Object.entries(catalog);
  for (const [key, definition] of entries) {
    if (normalizeAssetKey(key) === normalized) return { key, definition };
    if (definition.displayLabel !== undefined && normalizeAssetKey(definition.displayLabel) === normalized) {
      return { key, definition };
    }
  }
  const normalizedLocal = normalizeAssetKey(localAssetKey(trimmed));
  for (const [, definition] of entries) {
    for (const itemKey of Object.keys(definition.perUnit)) {
      const normItem = normalizeAssetKey(itemKey);
      if (normItem === normalized || normalizeAssetKey(localAssetKey(itemKey)) === normalizedLocal) {
        return undefined;
      }
    }
    for (const excluded of definition.excludedItems ?? []) {
      const normExcluded = normalizeAssetKey(excluded);
      if (normExcluded === normalized || normalizeAssetKey(localAssetKey(excluded)) === normalizedLocal) {
        return undefined;
      }
    }
  }
  const compact = normalized.replace(/_/g, "");
  const exactUnitMatches: { readonly key: string; readonly definition: ResourceMetricDefinition }[] = [];
  const compactUnitMatches: { readonly key: string; readonly definition: ResourceMetricDefinition }[] = [];
  for (const [key, definition] of entries) {
    if (definition.unit === undefined) continue;
    const normUnit = normalizeAssetKey(definition.unit);
    if (!normUnit) continue;
    if (normUnit === normalized) {
      exactUnitMatches.push({ key, definition });
    }
    if (normUnit.replace(/_/g, "") === compact) {
      compactUnitMatches.push({ key, definition });
    }
  }
  if (exactUnitMatches.length === 1 && compactUnitMatches.length === 1) {
    return exactUnitMatches[0];
  }
  if (exactUnitMatches.length > 1) return undefined;
  return compactUnitMatches.length === 1 ? compactUnitMatches[0] : undefined;
}

/**
 * Aggregates reliable metric units across an inventory or storage count map
 * using a game-agnostic `ResourceMetricDefinition`. Adverse/excluded items are
 * never added to the reliable total and are returned separately.
 */
export function computeResourceMetricTotal(
  counts: ReadonlyMap<string, number>,
  definition: ResourceMetricDefinition,
): ResourceMetricTotalResult {
  const excluded = new Set(
    (definition.excludedItems ?? []).map(item => normalizeAssetKey(localAssetKey(item))),
  );
  const perUnitByKey = new Map<string, number>();
  for (const [key, value] of Object.entries(definition.perUnit)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    perUnitByKey.set(normalizeAssetKey(key), value);
  }
  let rawTotal = 0;
  const contributorsByLabel = new Map<string, { count: number; perUnit: number; total: number }>();
  const excludedByLabel = new Map<string, number>();
  for (const [rawKey, rawQty] of counts) {
    if (!Number.isFinite(rawQty) || rawQty <= 0) continue;
    const normalizedFull = normalizeAssetKey(rawKey);
    const normalizedLocal = normalizeAssetKey(localAssetKey(rawKey));
    const displayLabel = localAssetKey(rawKey.trim()) || rawKey.trim();
    if (excluded.has(normalizedFull) || excluded.has(normalizedLocal)) {
      excludedByLabel.set(displayLabel, (excludedByLabel.get(displayLabel) ?? 0) + Math.round(rawQty));
      continue;
    }
    const perUnit = perUnitByKey.get(normalizedFull) ?? perUnitByKey.get(normalizedLocal);
    if (perUnit === undefined) continue;
    const added = rawQty * perUnit;
    rawTotal += added;
    const prev = contributorsByLabel.get(displayLabel);
    contributorsByLabel.set(displayLabel, {
      count: (prev?.count ?? 0) + Math.round(rawQty),
      perUnit,
      total: (prev?.total ?? 0) + added,
    });
  }
  const contributors = [...contributorsByLabel.entries()]
    .map(([label, entry]) => ({ label, count: entry.count, perUnit: entry.perUnit, total: roundMetricValue(entry.total) }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label));
  const excludedCarried = [...excludedByLabel.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  return { total: roundMetricValue(rawTotal), contributors, excludedCarried };
}

function lookupAssetCount(
  counts: ReadonlyMap<string, number>,
  resource: string
): number | undefined {
  const exact = counts.get(resource.trim());
  if (exact !== undefined) return exact;
  const aliasesOf = (term: string): readonly string[] => [
    term,
    ...(term.endsWith("es") && term.length > 2 ? [term.slice(0, -2)] : []),
    ...(term.endsWith("s") && term.length > 1 ? [term.slice(0, -1)] : []),
  ];
  const key = normalizeAssetKey(resource);
  const aliases = aliasesOf(key);
  const entries = [...counts];
  // A human-readable alias can refer to an exact asset only when the match is unique.
  const matches = entries.filter(([id]) => {
    const candidate = key.includes(":") ? id : localAssetKey(id);
    return aliases.includes(normalizeAssetKey(candidate));
  });
  if (matches.length > 0) {
    return matches.length > 1 ? undefined : matches[0]![1];
  }
  if (!key.includes(":")) return 0;
  const local = localAssetKey(key);
  if (!local) return 0;
  // A qualified need (e.g. "supply:crystal") matches an unqualified inventory key
  // ("crystal") only when no foreign-namespaced key shares that local name.
  const localAliases = aliasesOf(local);
  const bareMatches = entries.filter(
    ([id]) => !id.includes(":") && localAliases.includes(normalizeAssetKey(id))
  );
  if (bareMatches.length === 0) return 0;
  const hasForeignQualified = entries.some(
    ([id]) => id.includes(":") && localAliases.includes(normalizeAssetKey(localAssetKey(id)))
  );
  return hasForeignQualified || bareMatches.length > 1 ? undefined : bareMatches[0]![1];
}

function lookupNeedHolding(
  counts: ReadonlyMap<string, number>,
  resource: string,
  catalog?: ResourceMetricCatalog,
): number | undefined {
  const metric = resolveResourceMetric(resource, catalog);
  if (metric !== undefined) return computeResourceMetricTotal(counts, metric.definition).total;
  return lookupAssetCount(counts, resource);
}

function confirmedPlacedCount(facts: WorkspaceRuntimeFacts | undefined, resource: string): number {
  const counts = facts?.placedAssetCounts;
  return counts === undefined ? 0 : Math.max(0, lookupAssetCount(counts, resource) ?? 0);
}

function needsBasis(facts?: WorkspaceRuntimeFacts, hasPlacement = false) {
  const { assetCounts, reportedAssetCounts, partialAssetCounts, carriedOrigin, verifiedStorageAssetCounts, storageAssetCounts } = facts ?? {};
  const sources = [
    assetCounts ? "carried" : reportedAssetCounts ? "reported carried"
      : partialAssetCounts ? (carriedOrigin === "reported" ? "partial reported carried" : "partial carried") : undefined,
    hasPlacement ? "placed" : undefined,
    verifiedStorageAssetCounts ? "verified storage" : undefined,
    storageAssetCounts ? "remembered storage" : undefined,
  ].filter(Boolean);
  if (sources.length === 1) {
    if (assetCounts || reportedAssetCounts) return `${assetCounts ? "observed" : "reported"} vs budget`;
    if (partialAssetCounts) return `partial ${carriedOrigin === "reported" ? "reported" : "observed"} vs budget`;
  }
  return sources.length ? `${sources.join(" and ")} vs budget` : undefined;
}

function formatNeedHoldings(
  { resource, quantity, note }: WorkingContextNeed,
  facts: WorkspaceRuntimeFacts | undefined,
  stagePlacement?: number
) {
  const catalog = facts?.resourceMetrics;
  const metric = resolveResourceMetric(resource, catalog);
  const label = metric?.definition.displayLabel ?? resource;
  const unit = metric?.definition.unit ? ` ${metric.definition.unit}` : "";
  const carried = facts?.assetCounts ?? facts?.reportedAssetCounts;
  const partial = carried === undefined ? facts?.partialAssetCounts : undefined;
  const verified = facts?.verifiedStorageAssetCounts;
  const remembered = facts?.storageAssetCounts;
  const suffix = note === undefined ? "" : ` (${stagePlacement === undefined ? truncateOverviewText(note, 48) : note})`;
  if (!carried && !partial && !verified && !remembered && !stagePlacement) {
    return metric ? `${label} ${quantity}${unit}${suffix}` : `${label} x${quantity}${suffix}`;
  }

  const partialHave = partial && lookupNeedHolding(partial, resource, catalog);
  const hasPartialHave = partialHave !== undefined && partialHave > 0;
  const have = carried ? lookupNeedHolding(carried, resource, catalog) : hasPartialHave ? partialHave : undefined;
  const stored = verified ? lookupNeedHolding(verified, resource, catalog) : 0;
  const recalled = remembered ? lookupNeedHolding(remembered, resource, catalog) : 0;
  const holdings = [hasPartialHave ? `>=${partialHave}${unit} carried (partial)` : `${have === undefined ? "unknown" : `${have}${unit}`} carried`];
  const placed = stagePlacement ?? 0;
  if (placed > 0) holdings.push(`${placed}${unit} placed`);
  if (stored !== 0 || (!carried && !hasPartialHave && verified)) holdings.push(`${stored === undefined ? "unknown" : `${stored}${unit}`} stored`);
  if (recalled !== 0 || (!carried && !hasPartialHave && remembered && !placed)) holdings.push(`${recalled === undefined ? "unknown" : `${recalled}${unit}`} remembered (unverified)`);
  const available = (have ?? 0) + placed;
  const verifiedTotal = available + (stored ?? 0);
  const verifiedShort = roundMetricValue(quantity - verifiedTotal);
  let status: string;
  if (have !== undefined && have >= quantity) {
    status = stagePlacement !== undefined && (placed > 0 || (stored ?? 0) > 0 || (recalled ?? 0) > 0) ? "met carried" : "met";
  } else if (available >= quantity) status = "met";
  else if (verifiedTotal >= quantity) status = "covered with storage";
  else if (hasPartialHave || have === undefined || stored === undefined || recalled === undefined) status = "unknown";
  else if (recalled > 0) status = `short ${verifiedShort}${unit} verified; ${recalled}${unit} remembered`;
  else status = `short ${verifiedShort}${unit}`;
  return `${label} ${holdings.join(" + ")} / ${quantity}${unit} [${status}]${suffix}`;
}

/** Compares declared targets with carried and confirmed placed quantities, retaining their provenance. */
export function workspaceCarriedNeeds(workspace: WorkingContext, facts?: WorkspaceRuntimeFacts) {
  const counts = facts?.assetCounts ?? facts?.reportedAssetCounts;
  if (counts === undefined || !workspace.needs?.length) return undefined;
  const catalog = facts?.resourceMetrics;
  const reported = facts?.assetCounts === undefined;
  const shortfalls = workspace.needs.flatMap(({ resource, quantity }) => {
    const metric = resolveResourceMetric(resource, catalog);
    const label = metric?.definition.displayLabel ?? resource;
    const unit = metric?.definition.unit ? ` ${metric.definition.unit}` : "";
    const have = lookupNeedHolding(counts, resource, catalog);
    if (have === undefined) return [];
    const placed = metric ? 0 : confirmedPlacedCount(facts, resource);
    const short = roundMetricValue(quantity - have - placed);
    return short > 0
      ? [`${label} short ${short}${unit}${placed > 0 ? ` (after ${placed} placed)` : ""}`]
      : [];
  });
  const shortfallNote = shortfalls.length > 0
    ? `${reported ? "Reported" : "Observed"} carried shortfalls: ${shortfalls.join(", ")}.` : undefined;
  return { counts, reported, shortfallNote };
}

function normalizeSpace(space: string | undefined) {
  if (space === undefined) return undefined;
  const name = space.trim().toLowerCase();
  const separator = name.lastIndexOf(":");
  const ns = separator > 0 ? name.slice(0, separator).trim() : undefined;
  const localKey = name.slice(separator + 1).trim().replace(/^the[_-](?=[\p{L}\p{N}]{2})/u, "");
  return { ns, localKey, id: `${ns ?? ""}:${localKey}` };
}

type SpaceIdentity = NonNullable<ReturnType<typeof normalizeSpace>>;

function sameSpace(anchorSpace: SpaceIdentity, currentSpace: SpaceIdentity) {
  return anchorSpace.localKey === currentSpace.localKey &&
    (anchorSpace.ns === undefined || currentSpace.ns === undefined || anchorSpace.ns === currentSpace.ns);
}

export interface ExtractedWorkspaceAnchorLocation {
  readonly id: string;
  readonly label: string;
  readonly location: string;
  readonly coord: readonly [number, number, number];
  readonly space?: string;
}

/** Extracts static coordinates in workspace priority order, without changing the workspaces. */
export function extractWorkspaceAnchorLocations(
  workspaces: readonly (WorkingContext | undefined)[],
  options?: { readonly currentSpace?: string; readonly knownSpaces?: readonly string[] },
): readonly ExtractedWorkspaceAnchorLocation[] {
  const currentSpace = normalizeSpace(options?.currentSpace?.trim() || undefined);
  const seen = new Set<string>();
  return workspaces.flatMap((workspace) => (workspace?.anchors ?? []).flatMap(({ id, label, location, space: anchorSpace }) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const coord = parsePosition3D(location);
    if (coord === undefined) return [];
    // A first-class space is authoritative; only fall back to parsing `location`.
    const space = anchorSpace?.trim() || parseAnchorSpace(location, options?.knownSpaces);
    const identity = normalizeSpace(space);
    if (currentSpace && identity && !sameSpace(identity, currentSpace)) return [];
    return [{ id, label, location, coord, ...(space === undefined ? {} : { space }) }];
  }));
}

function formatAnchorLocationTag(
  location: string,
  currentPosition: WorkspaceRuntimeFacts["currentPosition"],
  currentSpace: SpaceIdentity | undefined,
  knownSpaces: WorkspaceRuntimeFacts["knownSpaces"],
  anchorSpaceInput?: string,
  bearingLabels: readonly string[] = HORIZONTAL_OCTANTS,
) {
  const explicitSpaceName = anchorSpaceInput?.trim();
  const candidate = explicitSpaceName
    ? { name: explicitSpaceName, explicit: true }
    : anchorSpaceCandidate(location);
  const staticName = candidate?.name;
  const staticSpace = normalizeSpace(staticName);
  const name = resolveAnchorSpace(candidate, knownSpaces);
  const anchorSpace = normalizeSpace(name);
  const anchorPos = parsePosition3D(location);
  const spaceTag = name === undefined ? "" : ` [space: ${name}]`;
  const budgetChars = anchorPos || staticSpace
    ? Math.max(ANCHOR_DISTANCE_BUDGET, staticName ? ` [space: ${staticName}]`.length : 0) : 0;
  let text = "";
  if (anchorSpace !== undefined && currentSpace !== undefined && !sameSpace(anchorSpace, currentSpace)) {
    text = spaceTag;
  } else if (currentPosition !== undefined && anchorPos !== undefined) {
    const dx = anchorPos[0] - currentPosition[0];
    const dy = anchorPos[1] - currentPosition[1];
    const dz = anchorPos[2] - currentPosition[2];
    const dist = Math.round(Math.hypot(dx, dy, dz));
    const signed = (delta: number) => {
      const rounded = Math.round(delta);
      return rounded > 0 ? `+${rounded}` : String(rounded);
    };
    const octant =
      Math.hypot(dx, dz) >= ANCHOR_OCTANT_MIN_HORIZONTAL_M
        ? bearingLabels[Math.round((Math.atan2(dx, -dz) * 4) / Math.PI + 8) % 8]
        : undefined;
    const bearing = octant === undefined ? "" : ` ${octant}`;
    text = ` [~${dist}m${bearing}, dx=${signed(dx)}, dy=${signed(dy)}, dz=${signed(dz)}]`;
  }
  return { text, budgetChars, anchorSpace, staticSpace, anchorPos, explicit: candidate?.explicit };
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
  runtimeFacts?: WorkspaceRuntimeFacts,
  layout: "overview" | "split" = "overview",
) {
  const lines: {
    text: string;
    bodyText?: string;
    liveFocus?: string;
    budgetChars?: number;
    section: "body" | "focus" | "milestones" | "checklist" | "completed";
  }[] = [];
  const marker = `...[workspace overview truncated; read ${workspace.workspaceId} for details]`.slice(0, limits.maxOverviewChars);
  const truncatedBudget = Math.max(0, limits.maxOverviewChars - marker.length - 1);
  const focus = (text: string, budgetChars?: number) => lines.push({ text, section: "focus", budgetChars });
  // Slow-changing macro facts (header, goal, stage ledger, continuity) anchor in the cached body in
  // split layout so the volatile focus keeps only per-step observations. The overview layout keeps
  // its original placement, so `renderWorkingContextOverview` output is unchanged.
  const macro = (text: string, fallback: (text: string) => void = focus) => {
    if (layout === "split") lines.push({ text, bodyText: text, section: "body" });
    else fallback(text);
  };
  let elidedFocusHeader:
    | { line: (typeof lines)[number]; text: string; activeRow?: (typeof lines)[number] }
    | undefined;
  let currentMethodLine: (typeof lines)[number] | undefined;
  const body = (text: string) => lines.push({ text, section: "body" });
  const completed = (text: string) => lines.push({ text, section: "completed" });
  const checklist = workspace.checklist ?? [];
  const checklistComplete = workspace.lifecycle === "open" && workspace.horizon !== "project" &&
    checklist.length > 0 && checklist.every((item) => item.status === "done" || item.status === "dropped");
  const allBlocked = checklist.some(item => item.status === "blocked") &&
    checklist.every(item => item.status === "blocked" || item.status === "done" || item.status === "dropped");
  const isRetrospective = runtimeFacts?.isMacroRetrospective === true;
  const isFastTacticalStage =
    runtimeFacts?.reasoningMode === "fast" &&
    workspace.horizon === "stage" &&
    workspace.lifecycle === "open" &&
    !checklistComplete &&
    !allBlocked &&
    !isRetrospective;
  if (
    runtimeFacts?.parentProject !== undefined &&
    runtimeFacts.parentProject.workspaceId !== workspace.workspaceId
  ) {
    const isPreemptiveSideStage =
      workspace.horizon !== "project" &&
      (workspace.switchKind !== undefined ||
        workspace.resumeWorkspaceId !== undefined);
    // Reserve room for the stage and keep the outer truncation marker out of project tag slots.
    const expandedLedger = isRetrospective;
    const headerMax = expandedLedger ? MAX_STRATEGIC_PROJECT_HEADER_CHARS : MAX_PROJECT_HEADER_CHARS;
    const headerBudget = Math.min(headerMax, Math.floor(limits.maxOverviewChars * 2 / 3), truncatedBudget);
    if (headerBudget > 0) {
      // Keep the live expenditure ledger outside the cached parent header's budget,
      // and omit the cross-stage macro ledger during routine fast tactical turns so
      // historical project totals do not bias short in-progress stages.
      let headerFacts = isFastTacticalStage
        ? { ...runtimeFacts, approachLedgerFact: undefined }
        : runtimeFacts;
      if (layout === "split" && !isFastTacticalStage && runtimeFacts.approachLedgerFact) {
        const ledger = projectApproachLedgerLine(runtimeFacts.parentProject.workspaceId, runtimeFacts.approachLedgerFact, expandedLedger);
        if (ledger) focus(ledger);
        headerFacts = { ...headerFacts, approachLedgerFact: undefined };
      }
      const header = renderProjectHeader(runtimeFacts.parentProject, headerFacts, isPreemptiveSideStage, headerBudget,
        expandedLedger);
      lines.push({ section: "body", ...header });
    }
  }
  const horizonTag =
    workspace.horizon === undefined ? "" : `, ${workspace.horizon}`;
  const kindTag = workspace.goalKind === undefined ? "" : `, ${workspace.goalKind}`;
  const parentTag =
    workspace.parentWorkspaceId === undefined
      ? ""
      : `, parent ${workspace.parentWorkspaceId}`;
  macro(
    `Workspace ${workspace.workspaceId} (revision ${workspace.revision}, ${workspace.lifecycle}${horizonTag}${kindTag}${parentTag}${workspace.parentMilestoneId ? `, milestone ${workspace.parentMilestoneId}` : ""})`
  );
  if (workspace.horizon === "project") {
    const proposal = deferredStageLine(workspace);
    if (proposal) focus(proposal);
    if (workspace.approach) body(projectApproachLine(workspace.approach));
    const expandedLedger = runtimeFacts?.isMacroRetrospective === true;
    const ledger = projectApproachLedgerLine(workspace.workspaceId, runtimeFacts?.approachLedgerFact, expandedLedger);
    if (ledger) focus(ledger, expandedLedger ? MAX_EXPANDED_APPROACH_LEDGER_CHARS : MAX_APPROACH_LEDGER_CHARS);
  }
  if (workspace.lifecycle === "suspended") {
    focus('Status fact: this workspace is suspended; resume with context__workspace (operation: select, reopen: true) or update lifecycle:"open".');
  }
  if (runtimeFacts?.affectSummary?.trim()) focus(`Affect: ${truncateOverviewText(runtimeFacts.affectSummary.trim().replace(/\s+/g, " "), MAX_OVERVIEW_LINE_CHARS)}`);
  if (workspace.lifecycle === "open") {
    const access = localAccessFrictionFact(runtimeFacts);
    if (access) focus(access);
  }
  const stageFacts =
    runtimeFacts?.stageWorkspaceId === undefined || runtimeFacts.stageWorkspaceId === workspace.workspaceId
      ? runtimeFacts
      : undefined;
  const effectiveGoalKind = resolveEffectiveGoalKind(workspace, stageFacts);
  const isResupplyStage = effectiveGoalKind === "gathering" || effectiveGoalKind === "production";
  const hasMetricStockout = (runtimeFacts?.sessionBurnRates ?? []).some(
    (entry) => entry.kind === "metric" && entry.consumed > 0 && entry.remainingCarried === 0
  );
  const cultivatedPlotFact = runtimeFacts?.cultivatedPlotFact?.trim();
  if (cultivatedPlotFact && workspace.lifecycle === "open" &&
    (workspace.horizon === "project" || checklistComplete || allBlocked || workspace.detour !== undefined ||
      isResupplyStage || isRetrospective || hasMetricStockout || runtimeFacts?.showCultivatedPlotInActiveStage === true)
  ) {
    focus(cultivatedPlotFact.length <= 320 ? cultivatedPlotFact : truncateOverviewText(cultivatedPlotFact, 317));
  }
  let renderedRecentConsumption = false;
  if (checklistComplete) {
    const dropped = checklist.filter((item) => item.status === "dropped").length;
    const outcome = dropped > 0 ? ` (${checklist.length - dropped} done, ${dropped} dropped)` : "";
    focus(`[all checklist items completed — close or update this workspace]${outcome}`);
    if (effectiveGoalKind !== "gathering" && effectiveGoalKind !== "exploration") {
      const recent = resourceRateFact("recent", runtimeFacts?.sessionBurnRates);
      if (recent) {
        focus(recent);
        renderedRecentConsumption = true;
      }
    }
  }
  if (
    !renderedRecentConsumption &&
    workspace.lifecycle === "open" &&
    (isRetrospective || hasMetricStockout) &&
    effectiveGoalKind !== "gathering" &&
    effectiveGoalKind !== "exploration"
  ) {
    const recent = resourceRateFact("recent", runtimeFacts?.sessionBurnRates, {
      suppressShortWindowRate: true,
    });
    if (recent) {
      focus(recent);
      renderedRecentConsumption = true;
    }
  }
  const { stageOnlineMs, stageRuns, stageMovementOnlineMs: moveMs = 0, stageMovementExecutions: execs = 0 } = stageFacts ?? {};
  const matureStage =
    workspace.lifecycle === "open" &&
    workspace.horizon !== "project" &&
    !checklistComplete &&
    !allBlocked &&
    workspace.detour === undefined &&
    (stageRuns ?? 0) > 5;
  const matureProgressingStage = matureStage && (stageFacts?.runsSinceLastProgress ?? 0) < 6;
  // Preserve the orientation slots when clipping at tight overview limits.
  const orientation = (text: string) => focus(matureProgressingStage ? "" : text, text.length);
  const storageSummaryFact = runtimeFacts?.storageSummaryFact?.trim();
  if (storageSummaryFact && (workspace.horizon === "project" || isRetrospective)) {
    focus(truncateOverviewText(storageSummaryFact.replace(/\s+/g, " "), 320));
  }
  const hasLowDurabilityGear = workspace.horizon !== "project" && lowDurabilityGearFact(runtimeFacts) !== undefined;
  if (workspace.lifecycle === "open" &&
    (checklistComplete || isResupplyStage || effectiveGoalKind === "exploration" || isRetrospective || hasLowDurabilityGear)
  ) {
    const rework = runtimeFacts?.projectReworkFact;
    if (rework && !isFastTacticalStage && (checklistComplete || isResupplyStage || effectiveGoalKind === "exploration" || isRetrospective)) {
      const scopeParentId = workspace.horizon === "project" ? workspace.workspaceId : workspace.parentWorkspaceId;
      const line = projectReworkLine(runtimeFacts, scopeParentId);
      const render = checklistComplete || isRetrospective || rework.resupplyStagesSinceParentMilestone >= 3 ? focus : orientation;
      if (line) macro(line, render);
    }
    if (checklistComplete || isResupplyStage || isRetrospective || hasLowDurabilityGear) {
      // Anchor long-lived (>=10min) durable depletion in cached body with 15-minute
      // bucketed durations so minute-by-minute ticks do not churn the cached body,
      // while keeping volatile focus slim. Short (<10min) windows stay exact in focus.
      const depletion = renderDurableDepletion(
        runtimeFacts?.durableDepletionFacts,
        runtimeFacts?.assetCounts ?? runtimeFacts?.reportedAssetCounts,
        layout === "split" && !isRetrospective,
      );
      if (depletion) {
        if (depletion.cacheable) body(depletion.text);
        else focus(depletion.text);
      }
    }
  }
  const carriedNeeds = workspaceCarriedNeeds(workspace, runtimeFacts);
  const carried = carriedNeeds?.counts;
  if (carriedNeeds?.shortfallNote !== undefined) focus(carriedNeeds.shortfallNote);
  if (workspace.taskRef !== undefined) {
    body(`Task: ${workspace.taskRef}`);
  }
  if (workspace.goal !== undefined && workspace.goal.length > 0) {
    macro(`Goal: ${workspace.goal}`);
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
  const moveTrigger = moveMs >= 30_000 || execs >= 3;
  const gatheringCommute = effectiveGoalKind === "gathering" && execs >= 1 && moveMs >= 10_000;
  const showStageDuration = isFastTacticalStage
    ? (stageOnlineMs ?? 0) >= 10 * 60_000 || (stageFacts?.runsSinceLastProgress ?? 0) >= 12
    : (stageRuns ?? 0) >= 2 || (stageOnlineMs ?? 0) >= 60_000 || moveTrigger;
  if (
    workspace.lifecycle === "open" &&
    showStageDuration
  ) {
    const duration = stageOnlineMs !== undefined && stageOnlineMs >= 60_000
      ? `~${Math.round(stageOnlineMs / 60_000)}min online`
      : moveTrigger && (stageRuns ?? 0) < 2 && stageOnlineMs !== undefined && stageOnlineMs > 0
        ? `~${Math.round(stageOnlineMs / 1_000)}sec online` : undefined;
    const runs = stageRuns === undefined || stageRuns === 0
      ? undefined
      : `${stageRuns} ${stageRuns === 1 ? "run" : "runs"} with tool activity`;
    let activity = [duration, runs].filter(Boolean).join(" across ");
    if (moveTrigger && !gatheringCommute) {
      const moveDuration = moveMs >= 60_000 ? `~${Math.round(moveMs / 60_000)}min`
        : moveMs >= 30_000 ? `~${Math.round(moveMs / 1_000)}sec` : undefined;
      const moveExecs = execs > 0 ? `${execs} movement ${execs === 1 ? "execution" : "executions"}` : undefined;
      const movement = moveExecs === undefined ? `${moveDuration} movement`
        : [moveDuration, moveExecs].filter(Boolean).join(" across ");
      activity = activity ? `${activity} (${movement})` : movement;
    }
    if (activity) {
      const breakdown: string[] = [];
      const hasCompletedChecklistItem = (workspace.checklist ?? []).some(
        (item) => item.status === "done"
      );
      if (
        hasCompletedChecklistItem &&
        !checklistComplete &&
        stageFacts?.onlineNowMs !== undefined &&
        workspace.lastProgressAt !== undefined &&
        stageFacts.onlineNowMs >= workspace.lastProgressAt &&
        stageOnlineMs !== undefined
      ) {
        const sinceCompletedMs = stageFacts.onlineNowMs - workspace.lastProgressAt;
        if (stageOnlineMs - sinceCompletedMs >= 60_000) {
          breakdown.push(
            sinceCompletedMs >= 60_000
              ? `~${Math.round(sinceCompletedMs / 60_000)}min since last completed item`
              : "<1min since last completed item"
          );
        }
      }
      const durationSpace = (stageFacts?.stageRouteFacts?.space ?? runtimeFacts?.currentSpace)?.trim();
      if (
        durationSpace &&
        stageFacts?.stageSpaceOnlineMs !== undefined &&
        stageOnlineMs !== undefined &&
        stageOnlineMs - stageFacts.stageSpaceOnlineMs >= 60_000
      ) {
        breakdown.push(
          stageFacts.stageSpaceOnlineMs >= 60_000
            ? `~${Math.round(stageFacts.stageSpaceOnlineMs / 60_000)}min in ${durationSpace}`
            : `<1min in ${durationSpace}`
        );
      }
      const breakdownSuffix = breakdown.length > 0 ? ` (${breakdown.join("; ")})` : "";
      focus(`Stage duration fact: ${activity} in this workspace${breakdownSuffix}.`);
    }
  }
  const route = stageFacts?.stageRouteFacts;
  const hasSurveyedRouteProgress =
    route !== undefined &&
    route.unvisitedSectors !== undefined &&
    (
      (route.unvisitedSectors === 0 &&
        (route.knownCommuteM ?? route.cumulativePathM) >= 64 &&
        (route.priorVisitedSectors ?? 0) >= 3) ||
      ((route.unvisitedHorizontalSectors ?? route.unvisitedSectors) > 0 &&
        route.cumulativePathM >= 64)
    );
  const hasNonExplorationMacroRoute =
    effectiveGoalKind !== "exploration" &&
    (hasSurveyedRouteProgress ||
      (effectiveGoalKind !== "general" &&
        effectiveGoalKind !== "gathering" &&
        effectiveGoalKind !== "production" &&
        stageFacts?.inferredGoalKind === "exploration" &&
        route !== undefined &&
        route.cumulativePathM >= 32));
  const hasMacroRouteActivity = effectiveGoalKind === "exploration" || hasNonExplorationMacroRoute;
  if (
    workspace.lifecycle === "open" &&
    (effectiveGoalKind === "exploration" || effectiveGoalKind === "gathering" || hasNonExplorationMacroRoute)
  ) {
    const explorationEffortTrigger = (stageRuns ?? 0) >= 3 || (stageOnlineMs ?? 0) >= 120_000 || moveTrigger;
    if (
      route &&
      ((effectiveGoalKind === "exploration" && (route.cumulativePathM >= 32 || explorationEffortTrigger)) ||
        (!gatheringCommute && hasNonExplorationMacroRoute))
    ) {
      focus(formatExplorationRouteFact(route));
    } else if (gatheringCommute) {
      const moveSpan = moveMs >= 60_000 ? `~${Math.round(moveMs / 60_000)}min` : `~${Math.round(moveMs / 1_000)}sec`;
      const zeroNewSuffix =
        route && route.unvisitedSectors === 0 && (route.priorVisitedSectors ?? 0) >= 3
          ? ", 0m in unvisited area"
          : "";
      const routeSpace = (route?.space ?? runtimeFacts?.currentSpace)?.trim();
      const spaceSuffix = routeSpace ? ` in ${routeSpace}` : "";
      const routeNote = route && route.cumulativePathM >= 16
        ? ` (~${Math.round(route.cumulativePathM)}m travelled${spaceSuffix}, furthest site ~${Math.round(route.maxFrontierRadiusM)}m from start${zeroNewSuffix})`
        : "";
      focus(`Gathering commute fact: ${moveSpan} across ${execs} movement ${execs === 1 ? "execution" : "executions"} in this stage${routeNote}.`);
    }
    if (effectiveGoalKind === "exploration") {
      const prior = stageFacts?.priorStageSpaceRoutes?.find(route => route.cumulativePathM >= 32);
      if (prior) orientation(`Prior-space stage route (${prior.space}): ${formatExplorationRouteFact(prior).replace(/^Exploration route fact:\s*/, "")}`);
      const readiness = carriedReadinessFact(runtimeFacts, !matureProgressingStage);
      const fullReadiness = matureProgressingStage ? carriedReadinessFact(runtimeFacts) : readiness;
      if (fullReadiness) focus(readiness ?? "", fullReadiness.length);
    }
    if (effectiveGoalKind === "exploration" || effectiveGoalKind === "gathering") {
      const rates = effectiveGoalKind === "exploration" ? stageFacts?.explorationDrainRates : runtimeFacts?.sessionBurnRates;
      const rateFact = resourceRateFact(effectiveGoalKind, rates);
      if (rateFact) focus(rateFact);
    }
  }
  if (workspace.lifecycle === "open" && isResupplyStage) {
    const lowGear = lowDurabilityGearFact(runtimeFacts);
    if (lowGear) focus(lowGear);
  }
  if (workspace.lifecycle === "open" && (isResupplyStage || hasMacroRouteActivity)) {
    const stagnation = stageFacts?.spaceFrontierStagnation;
    if (stagnation && stagnation.zeroNewSectorStages >= 2) {
      const { space, zeroNewSectorStages, cumulativeKnownPathM, totalVisitedSectors } = stagnation;
      const renderFrontier = hasMacroRouteActivity ? focus : orientation;
      renderFrontier(`Space frontier fact (${space}): 0 new 16m sectors across the last ${zeroNewSectorStages} stages (~${Math.round(cumulativeKnownPathM)}m travelled within ${totalVisitedSectors} already-visited sectors).`);
    }
    const mix = runtimeFacts?.recentStageMixFact;
    if ((isResupplyStage || effectiveGoalKind === "exploration") && workspace.horizon !== "project" && mix && mix.resupplyStages >= 2 && mix.resupplyOnlineMs >= 120_000) {
      const resupplyMinutes = Math.max(1, Math.round(mix.resupplyOnlineMs / 60_000));
      const explorationMinutes = Math.round(mix.explorationOnlineMs / 60_000);
      macro(`Recent stage time fact: ~${resupplyMinutes}min online across ${mix.resupplyStages} gathering/production stages vs ~${explorationMinutes}min across ${mix.explorationStages} exploration ${mix.explorationStages === 1 ? "stage" : "stages"} in the last ${mix.windowStages} closed stages.`, orientation);
    }
  }
  if (
    workspace.lifecycle === "open" &&
    (hasMacroRouteActivity || runtimeFacts?.isMacroRetrospective === true) &&
    runtimeFacts?.spaceFrontierEnvelope !== undefined &&
    runtimeFacts.spaceFrontierEnvelope.totalHorizontalSectors >= 2
  ) {
    focus(
      formatSpaceFrontierEnvelopeFact(
        runtimeFacts.spaceFrontierEnvelope,
        runtimeFacts.horizontalBearingLabels,
      ),
    );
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
        `Detour age fact: active detour has remained open for ~${minutes}min online.`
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
      const headerText = `Current focus item: ${progressStatusGlyph(firstActionable.status)} ${firstActionable.id}: ${text}`;
      if (matureStage && selection.visible.some((item) => item.id === firstActionable.id)) {
        const entry = { text: "", section: "focus" as const, budgetChars: headerText.length };
        lines.push(entry);
        elidedFocusHeader = { line: entry, text: headerText };
      } else {
        focus(headerText);
      }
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
      const rowText = `- ${box} ${item.id}: ${item.text}${detail}`;
      if (item.status === "done") {
        completed(rowText);
      } else {
        const rowEntry = { text: rowText, section: "focus" as const };
        lines.push(rowEntry);
        if (elidedFocusHeader !== undefined && item.id === firstActionable?.id) {
          elidedFocusHeader.activeRow = rowEntry;
        }
      }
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
    currentMethodLine = { section: "focus", text: `Current method${staleMethodTag}: ${workspace.currentMethod}` };
    lines.push(currentMethodLine);
  }
  if (workspace.anchors !== undefined && workspace.anchors.length > 0) {
    focus("Anchors (reusable checkpoints/routes, editable via removeAnchorIds):");
    const currentSpace = normalizeSpace(runtimeFacts?.currentSpace);
    for (const anchor of workspace.anchors.slice(-6)) {
      const tag = formatAnchorLocationTag(
        anchor.location,
        runtimeFacts?.currentPosition,
        currentSpace,
        runtimeFacts?.knownSpaces,
        anchor.space,
        runtimeFacts?.horizontalBearingLabels,
      );
      const note = anchor.note === undefined ? "" : ` — ${anchor.note}`;
      const text = `- ${anchor.id} [${anchor.label}]: ${anchor.location}${tag.text}${note}`;
      // Keep later details in the combined overview stable as the observer moves.
      lines.push({ section: "focus", text,
        budgetChars: text.length - tag.text.length + tag.budgetChars });
    }
  }
  if (workspace.needs !== undefined && workspace.needs.length > 0) {
    const storageAssetCounts = runtimeFacts?.storageAssetCounts;
    const needs = workspace.needs.slice(0, 8).map((need) => ({
      ...need,
      placed: confirmedPlacedCount(runtimeFacts, need.resource),
    }));
    const basis = needsBasis(runtimeFacts, needs.some(({ placed }) => placed > 0)) ?? "budget only, not owned";
    const formattedNeeds = needs.map(need => {
      if (runtimeFacts?.verifiedStorageAssetCounts !== undefined || need.placed > 0 || (carried === undefined && runtimeFacts?.partialAssetCounts)) {
        return formatNeedHoldings(need, runtimeFacts, need.placed);
      }
      const { resource, quantity, note } = need;
      const catalog = runtimeFacts?.resourceMetrics;
      const metric = resolveResourceMetric(resource, catalog);
      const label = metric?.definition.displayLabel ?? resource;
      const unit = metric?.definition.unit ? ` ${metric.definition.unit}` : "";
      const suffix = note === undefined ? "" : ` (${note})`;
      const stored = storageAssetCounts === undefined ? 0 : lookupNeedHolding(storageAssetCounts, resource, catalog);
      const have = carried === undefined ? undefined : lookupNeedHolding(carried, resource, catalog);
      if (carried === undefined) {
        return storageAssetCounts === undefined
          ? (metric ? `${label} ${quantity}${unit}${suffix}` : `${label} x${quantity}${suffix}`)
          : `${label} ${stored === undefined ? "unknown" : `${stored}${unit}`} remembered (unverified) / ${quantity}${unit}${suffix}`;
      }
      if (have === undefined) return `${label} [carried quantity unknown for this resource ID] / ${quantity}${unit}${suffix}`;
      if (stored === undefined) return `${label} ${have}${unit} carried / ${quantity}${unit} [storage quantity unknown]${suffix}`;
      if (stored === 0) {
        const short = roundMetricValue(quantity - have);
        const status = have >= quantity ? "met" : `short ${short}${unit}`;
        return `${label} ${have}/${quantity}${unit} [${status}]${suffix}`;
      }
      const verifiedShort = roundMetricValue(quantity - have);
      const status = have >= quantity
        ? "met carried"
        : `short ${verifiedShort}${unit} verified; ${stored}${unit} remembered`;
      return `${label} ${have}${unit} carried + ${stored}${unit} remembered (unverified) / ${quantity}${unit} [${status}]${suffix}`;
    });
    focus(`Declared needs (${basis}): ${formattedNeeds.join(", ")}`);
  } else if (workspace.lifecycle === "open" && workspace.horizon === "stage" && !checklistComplete) {
    orientation("For supply targets, needs can record each resource and quantity.");
  }
  if (workspace.lifecycle === "open" && workspace.horizon !== "project" &&
    runtimeFacts?.recurringResupplyFacts?.length) {
    const entries = runtimeFacts.recurringResupplyFacts.slice(0, 4).map(({ resource, stageCount, quantities }) =>
      `${resource} declared in needs across ${stageCount} recent stages (targets: ${quantities.join(", ")})`);
    const line = `Recurring resupply fact: ${entries.join("; ")}.`;
    if (isResupplyStage) macro(line, orientation);
    else if (isRetrospective || hasMetricStockout) focus(line);
  }
  let planStabilityLine: (typeof lines)[number] | undefined;
  let progressFactLine: (typeof lines)[number] | undefined;
  let setbackFactLine: (typeof lines)[number] | undefined;
  let recentFindingsFocusLine: (typeof lines)[number] | undefined;
  const hasBlockedChecklistItem = (workspace.checklist ?? []).some(
    (item) => item.status === "blocked"
  );
  const protectContinuityFacts =
    (workspace.unfinishedRevisions ?? 0) >= 2 || hasBlockedChecklistItem;
  if ((workspace.unfinishedRevisions ?? 0) >= 2) {
    const route = stageFacts?.stageRouteFacts;
    const revisitPct =
      (workspace.unfinishedRevisions ?? 0) >= 3 &&
      route !== undefined &&
      route.cumulativePathM >= 200
        ? Math.round(
            (Math.max(
              0,
              route.knownCommuteM ??
                route.cumulativePathM -
                  (route.unvisitedPathM ??
                    (route.unvisitedSectors ? route.cumulativePathM : 0))
            ) /
              route.cumulativePathM) *
              100
          )
        : undefined;
    const commuteNote =
      revisitPct !== undefined && revisitPct >= 65
        ? ` (${revisitPct}% of stage travel in revisited sectors)`
        : "";
    focus(
      `Plan stability fact: ${workspace.unfinishedRevisions} unfinished goal/checklist revision(s) since last completed item${commuteNote}; consider setDetour + anchors to reuse reached progress instead of rewriting the plan.`
    );
    planStabilityLine = lines.at(-1);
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
        ? ` (~${Math.round(elapsedMs / 60_000)}min online)`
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
    progressFactLine = lines.at(-1);
  }
  const stageSetbacks = stageFacts?.setbacksSinceProgress ?? 0;
  if (
    !checklistComplete &&
    workspace.lifecycle === "open" &&
    workspace.horizon !== "project" &&
    stageSetbacks >= 1
  ) {
    const latestSummary = stageFacts?.lastSetbackSummary?.replace(/\s+/g, " ").trim();
    const latestSuffix = latestSummary
      ? ` (latest: ${truncateOverviewText(latestSummary, 100)})`
      : "";
    focus(
      `Setback fact: ${stageSetbacks} severe setback(s) since last checklist/milestone completion${latestSuffix}.`
    );
    setbackFactLine = lines.at(-1);
  }
  if (
    workspace.lifecycle === "open" &&
    workspace.horizon === "stage" &&
    workspace.findings.length > 0 &&
    ((workspace.unfinishedRevisions ?? 0) >= 2 || hasBlockedChecklistItem)
  ) {
    const latestTwo = workspace.findings
      .slice(-2)
      .reverse()
      .map((finding) => truncateOverviewText(finding.statement, 110))
      .join(" | ");
    focus(`Historical notes. Recent findings: ${latestTwo}`);
    recentFindingsFocusLine = lines.at(-1);
  }
  if (workspace.constraints.length > 0) {
    const hasOperator = workspace.constraints.some(isOperatorConstraint);
    body(
      hasOperator
        ? "Guardrails (editable via removeConstraintIds):"
        : "Self-imposed guardrails (editable via removeConstraintIds):"
    );
    for (const constraint of workspace.constraints) {
      body(`- ${renderConstraint(constraint, Infinity, runtimeFacts?.onlineNowMs)}`);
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
    body("Historical notes, not live. Search with operation:read and findingQuery:<id or text>.");
    body("Findings (editable via removeFindingIds):");
    for (const finding of prioritized.slice(0, MAX_OVERVIEW_FINDINGS)) {
      const statement = truncateOverviewText(
        finding.statement,
        MAX_OVERVIEW_FINDING_CHARS
      );
      const evidence = finding.evidenceRefs[0];
      body(
        `- [${finding.id}] (${finding.kind}) ${statement}${
          evidence === undefined ? " [uncited]" : ` [${evidence}]`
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
  const dueAgenda = dueAgendaLine(runtimeFacts);
  let dueAgendaFocusLine: (typeof lines)[number] | undefined;
  if (dueAgenda) {
    focus(dueAgenda);
    dueAgendaFocusLine = lines.at(-1);
  }
  const perimeterFact = facilityPerimeterFact(runtimeFacts);
  if (perimeterFact && workspace.horizon !== "project" &&
    (checklistComplete || allBlocked || workspace.detour !== undefined ||
      (stageFacts?.runsSinceLastProgress ?? 0) >= PROGRESS_FACT_RUN_THRESHOLD ||
      runtimeFacts?.showFacilityPerimeterInActiveStage === true)
  ) focus(perimeterFact);
  const workingStage = workspace.lifecycle === "open" && workspace.horizon === "stage" && !checklistComplete && !allBlocked;
  const compactContinuity = workingStage && (stageFacts?.runsSinceLastProgress ?? 0) < PROGRESS_FACT_RUN_THRESHOLD;
  const continuityCanExpand = workingStage && ((runtimeFacts?.suspendedStages?.length ?? 0) > 0 ||
    (runtimeFacts?.openAgendaCount ?? runtimeFacts?.openAgendas?.length ?? 0) > 0);
  // Split layout anchors the agenda (without its live-bound compaction) in the cached body; suspended
  // stages keep their existing placement so the cached body does not depend on the live run counter.
  const continuity = continuityBody(
    limits,
    runtimeFacts,
    compactContinuity,
    layout === "split" ? false : compactContinuity,
    runtimeFacts?.isMacroRetrospective === true,
    workspace.horizon === "stage" ? workspace.createdAt : undefined
  );
  const routeContinuity = (line: string, isAgenda: boolean) => {
    if (layout === "split" && isAgenda) body(line);
    else if (continuityCanExpand) focus(line);
    else body(line);
  };
  for (const line of continuity.suspended) routeContinuity(line, false);
  for (const line of continuity.agenda) routeContinuity(line, true);
  body(
    `Findings: ${workspace.findings.length}; Uncertainties: ${workspace.uncertainties.length}; Conflicts: ${workspace.conflicts.length}; Pending queries: ${workspace.pendingQueries.length}.`
  );
  body(
    `Read details with ${CONTEXT_STATE_TOOL_NAMES.workspace} (operation: read, workspaceId: ${workspace.workspaceId}).`
  );
  const exceedsLimit = (rows: typeof lines) =>
    rows.reduce((sum, line) => sum + (line.budgetChars ?? line.text.length) + 1, -1) > limits.maxOverviewChars;
  function render(rows: typeof lines, section: "body" | "focus" | "overview") {
    if (!exceedsLimit(rows)) {
      const text = rows.map(line => line.text).filter(Boolean).join("\n");
      if (section !== "focus" || !exceedsLimit(lines)) return text;
      // Only spare focus space is available for the combined overview's truncation notice.
      const room = limits.maxOverviewChars - text.length - 1;
      const hint = room >= marker.length ? marker : "...[workspace overview truncated]";
      return hint.length <= room ? [text, hint].filter(Boolean).join("\n") : text;
    }
    // Keep the complete method and critical continuity facts when earlier live
    // facts would consume focus space.
    const protectedLines: (typeof lines)[number][] = [];
    if (section === "focus") {
      const candidates = protectContinuityFacts
        ? [
            currentMethodLine,
            setbackFactLine,
            dueAgendaFocusLine,
            planStabilityLine,
            progressFactLine,
            recentFindingsFocusLine,
          ]
        : [currentMethodLine, setbackFactLine, dueAgendaFocusLine];
      let protectedBudget = 0;
      for (const candidate of candidates) {
        if (candidate === undefined) continue;
        const nextBudget =
          protectedBudget === 0
            ? candidate.text.length
            : protectedBudget + 1 + candidate.text.length;
        if (nextBudget <= truncatedBudget) {
          protectedLines.push(candidate);
          protectedBudget = nextBudget;
        }
      }
    }
    const protectedSet = new Set(protectedLines);
    const protectedReserve = protectedLines.reduce((sum, line) => sum + line.text.length + 1, 0);
    let remaining = truncatedBudget - protectedReserve;
    const kept: typeof lines = [];
    let focusHeaderFallback: { index: number; remaining: number } | undefined;
    for (const line of rows) {
      if (protectedSet.has(line)) remaining += line.text.length + 1;
      if (line === elidedFocusHeader?.line && remaining > 0) {
        focusHeaderFallback = { index: kept.length, remaining };
      }
      if (line.text.length <= remaining) {
        if (line.text.length > 0) kept.push(line);
      } else if (remaining > 0) {
        const sliced = truncateLineAtBoundary(line.text, remaining);
        if (sliced.length > 0) kept.push({ text: sliced, section: line.section });
      }
      remaining -= (line.budgetChars ?? line.text.length) + 1;
      if (remaining <= 0) break;
    }
    if (elidedFocusHeader?.activeRow && focusHeaderFallback && !kept.includes(elidedFocusHeader.activeRow)) {
      kept.splice(focusHeaderFallback.index, 0, {
        text: truncateLineAtBoundary(elidedFocusHeader.text, focusHeaderFallback.remaining),
        section: "focus",
      });
    }
    for (const protectedLine of protectedLines) {
      if (!kept.includes(protectedLine)) kept.push(protectedLine);
    }
    const text = kept.map(line => line.text).join("\n");
    if (section === "body") return text && !text.endsWith("...") ? `${text}...` : text;
    return [text, marker].filter(Boolean).join("\n");
  }
  return { lines, render };
}

export function renderWorkingContextOverview(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): string {
  const { lines, render } = workingContextLines(workspace, limits, runtimeFacts);
  return render(lines, "overview");
}

/** Keeps the live workspace facts at the end of the current Model Call. */
export function renderWorkingContextSplit(
  workspace: WorkingContext,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): { body: string | undefined; activeFocus: string } {
  const { lines, render } = workingContextLines(workspace, limits, runtimeFacts, "split");
  const body = lines.filter(line => line.section !== "focus").map(line => ({
    ...line, text: line.section === "completed" ? line.text.replace(/\s+/g, " ") : line.bodyText ?? line.text,
  }));
  const focus = lines.flatMap(line => {
    if (line.liveFocus) return [{ section: "focus" as const, text: line.liveFocus }];
    if (line.section === "milestones") return [{ section: "focus" as const, text: "Open milestones:" }];
    if (line.section === "checklist") return [{ section: "focus" as const, text: "Open checklist:" }];
    return line.section === "focus" ? [line] : [];
  });
  return {
    body: render(body, "body") || undefined,
    activeFocus: render(focus, "focus"),
  };
}

function formatExplorationRouteFact(route: WorkspaceRouteLedgerFacts): string {
  const path = Math.round(route.cumulativePathM);
  const net = Math.round(route.netDisplacementM);
  const furthest = route.furthestPosition ? `@(${route.furthestPosition.map(Math.round).join(",")})` : undefined;
  if (route.unvisitedSectors === undefined) {
    const radius = Math.round(route.maxFrontierRadiusM);
    const pos = furthest ? ` ${furthest}` : "";
    const revisits = route.revisitedSectors >= 2 ? `; ${route.revisitedSectors} coarse 16m sectors revisited` : "";
    return `Exploration route fact: ~${path}m cumulative travel vs ~${net}m net from stage start, max reach ~${radius}m${pos}${revisits}.`;
  }
  const revisits = route.revisitedSectors >= 2
    ? `; revisiting surveyed ground (${route.revisitedSectors} sectors re-entered)`
    : "";
  const unvisitedPath = Math.round(route.unvisitedPathM ?? (route.unvisitedSectors > 0 ? route.cumulativePathM : 0));
  const knownCommute = Math.round(route.knownCommuteM ?? Math.max(0, route.cumulativePathM - unvisitedPath));
  const priorCount = route.priorVisitedSectors ?? 0;
  if (route.unvisitedSectors === 0 || unvisitedPath <= 0) {
    const priorNote = priorCount > 0
      ? ` across ${priorCount} previously visited 16m ${priorCount === 1 ? "sector" : "sectors"}`
      : " within previously explored area";
    const furthestPart = furthest ? `, furthest ${furthest}` : "";
    return `Exploration route fact: 0m in unvisited area (~${knownCommute || path}m travelled${priorNote}, ~${net}m net from stage start${furthestPart})${revisits}.`;
  }
  const horizUnvisited = route.unvisitedHorizontalSectors ?? route.unvisitedSectors;
  const horizPrior = route.priorHorizontalSectors ?? priorCount;
  if (horizUnvisited === 0) {
    const priorHorizCount = Math.max(1, horizPrior);
    const bandLabel = `${route.unvisitedSectors} new 8m elevation ${route.unvisitedSectors === 1 ? "band" : "bands"}`;
    const furthestPart = furthest ? `, furthest ${furthest}` : "";
    return `Exploration route fact: 0 new horizontal 16m sectors (~${path}m travelled within ${priorHorizCount} already-visited horizontal ${priorHorizCount === 1 ? "sector" : "sectors"}; ~${unvisitedPath}m across ${bandLabel}, ~${net}m net from stage start${furthestPart})${revisits}.`;
  }
  const span = Math.round(route.unvisitedSpanM ?? route.maxFrontierRadiusM);
  const frontierCoords = route.furthestUnvisitedPosition ?? route.furthestPosition;
  const pos = frontierCoords ? ` @(${frontierCoords.map(Math.round).join(",")})` : "";
  const hasElevationSplits = route.unvisitedHorizontalSectors !== undefined && horizUnvisited !== route.unvisitedSectors;
  const newSectorLabel = hasElevationSplits
    ? `${horizUnvisited} new horizontal 16m ${horizUnvisited === 1 ? "sector" : "sectors"}`
    : `${route.unvisitedSectors} new 16m ${route.unvisitedSectors === 1 ? "sector" : "sectors"}`;
  const effectivePrior = hasElevationSplits ? horizPrior : priorCount;
  const knownLabel = effectivePrior > 0
    ? `known/revisited area (${effectivePrior} prior ${effectivePrior === 1 ? "sector" : "sectors"})`
    : "re-treaded ground";
  const detail = knownCommute >= 8
    ? `~${unvisitedPath}m in ${newSectorLabel}, ~${knownCommute}m in ${knownLabel}; ~${net}m net from stage start`
    : `~${unvisitedPath}m in ${newSectorLabel}, ~${net}m net from stage start`;
  return `Exploration route fact: ~${span}m net new-territory span${pos} (${detail})${revisits}.`;
}

function truncateLineAtBoundary(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  const limit = maxChars - 3;
  const candidate = text.slice(0, limit);
  const lastSpace = Math.max(
    candidate.lastIndexOf(" "),
    candidate.lastIndexOf(";"),
    candidate.lastIndexOf(","),
  );
  const cut = lastSpace >= Math.floor(limit * 0.45) ? lastSpace : limit;
  return `${candidate.slice(0, cut).replace(/[\s,;:(]+$/, "")}...`;
}

function formatSpaceFrontierEnvelopeFact(
  envelope: WorkspaceSpaceFrontierEnvelope,
  bearingLabels: readonly string[] = HORIZONTAL_OCTANTS,
): string {
  const mapOctant = (octant: string): string => {
    const idx = (HORIZONTAL_OCTANTS as readonly string[]).indexOf(octant);
    return idx >= 0 ? (bearingLabels[idx] ?? octant) : octant;
  };
  const origin = envelope.origin.map(Math.round).join(",");
  const maxRadius = Math.round(envelope.maxRadiusM);
  const base = `Space explored envelope (${envelope.space}, origin (${origin})): ${envelope.totalHorizontalSectors} horiz 16m sectors, max ~${maxRadius}m`;
  if (envelope.bearings.length === 0) {
    return `${base} (local area only).`;
  }
  const shown = envelope.bearings
    .slice(0, 4)
    .map(({ octant, maxRadiusM, furthestPosition }) =>
      `${mapOctant(octant)}: ~${Math.round(maxRadiusM)}m @(${furthestPosition.map(Math.round).join(",")})`
    )
    .join("; ");
  const extraCount = envelope.bearings.length - 4;
  const more = extraCount > 0 ? `; +${extraCount} ${extraCount === 1 ? "octant" : "octants"}` : "";
  const visitedOctants = new Set(envelope.bearings.map(({ octant }) => octant));
  const unvisited = HORIZONTAL_OCTANTS.filter((octant) => !visitedOctants.has(octant));
  const leastEntries = unvisited.length > 0
    ? unvisited.slice(0, 3).map((octant) => `${mapOctant(octant)} (<16m)`)
    : [...envelope.bearings]
        .sort((a, b) => a.maxRadiusM - b.maxRadiusM || a.octant.localeCompare(b.octant))
        .slice(0, 2)
        .map(({ octant, maxRadiusM }) => `${mapOctant(octant)} (~${Math.round(maxRadiusM)}m)`);
  const least = leastEntries.length > 0
    ? `; least from origin (${origin}): ${leastEntries.join(", ")}`
    : "";
  return `${base} [${shown}${more}${least}].`;
}

function carriedGear(runtimeFacts?: WorkspaceRuntimeFacts) {
  const completeCounts = runtimeFacts?.assetCounts ?? runtimeFacts?.reportedAssetCounts;
  const partialCounts = completeCounts === undefined ? runtimeFacts?.partialAssetCounts : undefined;
  const partialWear = runtimeFacts?.carriedDurability?.size ? undefined : runtimeFacts?.partialCarriedDurability;
  const counts = completeCounts ?? partialCounts;
  const durability = partialWear ?? runtimeFacts?.carriedDurability;
  const isPartial = partialCounts !== undefined || partialWear !== undefined;
  const basis = runtimeFacts?.carriedOrigin
    ?? (runtimeFacts?.assetCounts !== undefined ? "observed" : runtimeFacts?.reportedAssetCounts !== undefined ? "reported" : undefined);
  const basisTag = basis ? ` (${basis}${isPartial ? ", partial" : ""})` : isPartial ? " (partial)" : "";
  const localOf = (id: string) => {
    const idx = id.lastIndexOf(":");
    return idx >= 0 ? id.slice(idx + 1) : id;
  };
  const localOwners = new Map<string, string | null>();
  for (const rawKey of [...(counts?.keys() ?? []), ...(durability?.keys() ?? [])]) {
    const id = normalizeAssetKey(rawKey);
    if (!id.includes(":")) continue;
    const local = localOf(id);
    if (!localOwners.has(local)) localOwners.set(local, id);
    else if (localOwners.get(local) !== id) localOwners.set(local, null);
  }
  const displayOf = (rawKey: string) => {
    const id = normalizeAssetKey(rawKey);
    const local = localOf(id);
    return localOwners.get(local) === null && id.includes(":") ? id : local;
  };
  const gearIds = new Set<string>();
  const gearUniqueLocals = new Set<string>();
  type GearAggregate = {
    remaining: number;
    maximum: number;
    stacks: number;
    minRemaining?: number;
    minMaximum?: number;
  };
  const gearAgg = new Map<string, GearAggregate>();
  const updateMinCopy = (target: GearAggregate, minRem: number | undefined, minMax: number | undefined) => {
    if (minRem === undefined || minMax === undefined || minMax <= 0) return;
    if (
      target.minRemaining === undefined ||
      target.minMaximum === undefined ||
      target.minMaximum <= 0 ||
      minRem / minMax < target.minRemaining / target.minMaximum ||
      (minRem / minMax === target.minRemaining / target.minMaximum && minRem < target.minRemaining)
    ) {
      target.minRemaining = minRem;
      target.minMaximum = minMax;
    }
  };
  for (const [rawKey, reading] of durability ?? []) {
    if (!Number.isFinite(reading.maximum) || reading.maximum <= 0) continue;
    const id = normalizeAssetKey(rawKey);
    if (!id) continue;
    gearIds.add(id);
    const local = localOf(id);
    if (localOwners.get(local) !== null) gearUniqueLocals.add(local);
    if (!Number.isFinite(reading.remaining) || reading.remaining < 0) continue;
    const label = displayOf(rawKey);
    const readingStacks = Number.isFinite(reading.stacks) && reading.stacks > 0 ? Math.round(reading.stacks) : 1;
    const copyMinRem = reading.minRemaining ?? (readingStacks === 1 ? reading.remaining : undefined);
    const copyMinMax = reading.minMaximum ?? (readingStacks === 1 ? reading.maximum : undefined);
    const prev = gearAgg.get(label);
    if (prev) {
      prev.remaining += reading.remaining;
      prev.maximum += reading.maximum;
      prev.stacks += readingStacks;
      updateMinCopy(prev, copyMinRem, copyMinMax);
    } else {
      const next: GearAggregate = {
        remaining: reading.remaining,
        maximum: reading.maximum,
        stacks: readingStacks,
      };
      if (readingStacks > 1 || (reading.minRemaining !== undefined && reading.minMaximum !== undefined)) {
        updateMinCopy(next, copyMinRem, copyMinMax);
      } else {
        next.minRemaining = reading.remaining;
        next.minMaximum = reading.maximum;
      }
      gearAgg.set(label, next);
    }
  }
  const gearList = [...gearAgg.entries()].map(([label, g]) => ({ label, ...g }));
  const isLowCopy = (rem: number, max: number) => rem / max <= 0.25 || (max > 15 && rem <= 15);
  const isLow = (g: GearAggregate) =>
    isLowCopy(g.remaining, g.maximum) ||
    (g.minRemaining !== undefined && g.minMaximum !== undefined && g.minMaximum > 0 && isLowCopy(g.minRemaining, g.minMaximum));
  const lowestRatio = (g: GearAggregate) =>
    g.minRemaining !== undefined && g.minMaximum !== undefined && g.minMaximum > 0
      ? Math.min(g.remaining / g.maximum, g.minRemaining / g.minMaximum)
      : g.remaining / g.maximum;
  const lowGear = gearList
    .filter(isLow)
    .sort((a, b) => lowestRatio(a) - lowestRatio(b) || (a.minRemaining ?? a.remaining) - (b.minRemaining ?? b.remaining) || a.label.localeCompare(b.label));
  const intactGear = gearList.filter(g => !isLow(g));
  return { counts, basisTag, isPartial, localOf, displayOf, gearIds, gearUniqueLocals, lowGear, intactGear };
}

function formatGearList(
  gear: ReadonlyArray<{
    label: string;
    remaining: number;
    maximum: number;
    stacks: number;
    minRemaining?: number;
    minMaximum?: number;
  }>,
  limit: number,
) {
  const formatGear = (g: (typeof gear)[number]) => {
    if (g.stacks <= 1) return `${g.label} ${Math.round(g.remaining)}/${Math.round(g.maximum)}`;
    if (g.minRemaining !== undefined && g.minMaximum !== undefined) {
      return `${g.label} x${g.stacks} (lowest ${Math.round(g.minRemaining)}/${Math.round(g.minMaximum)}, total ${Math.round(g.remaining)}/${Math.round(g.maximum)})`;
    }
    return `${g.label} x${g.stacks} (total ${Math.round(g.remaining)}/${Math.round(g.maximum)})`;
  };
  return `${gear.slice(0, limit).map(formatGear).join(", ")}${gear.length > limit ? ` (+${gear.length - limit} more)` : ""}`;
}

function lowDurabilityGearFact(runtimeFacts?: WorkspaceRuntimeFacts): string | undefined {
  const { basisTag, lowGear } = carriedGear(runtimeFacts);
  if (lowGear.length > 0) return `Low-durability gear fact${basisTag}: ${formatGearList(lowGear, 4)}.`;
  return undefined;
}

function carriedMetricReserves(
  counts: ReadonlyMap<string, number> | undefined,
  catalog: ResourceMetricCatalog | undefined,
): string[] {
  if (counts === undefined || counts.size === 0 || catalog === undefined) return [];
  const companionKeys = new Set(
    Object.values(catalog)
      .map(def => def.companionMetric)
      .filter((key): key is string => typeof key === "string" && key.length > 0),
  );
  const parts: string[] = [];
  for (const [metricKey, def] of Object.entries(catalog)) {
    if (companionKeys.has(metricKey)) continue;
    const primary = computeResourceMetricTotal(counts, def);
    const companionDef = def.companionMetric ? catalog[def.companionMetric] : undefined;
    const companion = companionDef ? computeResourceMetricTotal(counts, companionDef) : undefined;
    const companionByLabel = new Map(companion?.contributors.map(c => [c.label, c]) ?? []);
    const ranked = [...primary.contributors].sort((a, b) => {
      const aScore = a.total + (companionByLabel.get(a.label)?.total ?? 0);
      const bScore = b.total + (companionByLabel.get(b.label)?.total ?? 0);
      return bScore - aScore || a.label.localeCompare(b.label);
    });
    const unit = def.unit ? ` ${def.unit}` : "";
    const compUnit = companionDef?.unit ? ` ${companionDef.unit}` : "";
    const compText = companion ? ` (${companion.total}${compUnit})` : "";
    const topItems = ranked.slice(0, 3).map(item => {
      const compItem = companionByLabel.get(item.label);
      const perUnitText = compItem !== undefined
        ? `+${item.perUnit}/+${compItem.perUnit}`
        : `+${item.perUnit}`;
      return `${item.label} x${item.count} (${perUnitText})`;
    });
    const breakdown = topItems.length > 0
      ? ` [${topItems.join(", ")}${ranked.length > 3 ? `, +${ranked.length - 3} more` : ""}]`
      : "";
    const excludedText = primary.excludedCarried.length > 0
      ? ` (excluded: ${primary.excludedCarried.slice(0, 2).map(e => `${e.label} x${e.count}`).join(", ")}${primary.excludedCarried.length > 2 ? `, +${primary.excludedCarried.length - 2} more` : ""})`
      : "";
    const label = def.displayLabel ?? metricKey;
    parts.push(`${label} ${primary.total}${unit}${compText}${breakdown}${excludedText}`);
  }
  return parts;
}

function carriedReadinessFact(runtimeFacts?: WorkspaceRuntimeFacts, includeIntactGear = true): string | undefined {
  const { counts, basisTag, isPartial, localOf, displayOf, gearIds, gearUniqueLocals, lowGear, intactGear } = carriedGear(runtimeFacts);
  const stackAgg = new Map<string, number>();
  for (const [rawKey, rawVal] of counts ?? []) {
    if (!Number.isFinite(rawVal) || rawVal <= 0) continue;
    const id = normalizeAssetKey(rawKey);
    if (!id || gearIds.has(id) || gearUniqueLocals.has(localOf(id))) continue;
    const label = displayOf(rawKey);
    stackAgg.set(label, (stackAgg.get(label) ?? 0) + Math.round(rawVal));
  }
  const positiveStacks = [...stackAgg.entries()].filter(([, n]) => n > 0);
  const bulkStacks = positiveStacks.filter(([, n]) => n >= 2);
  const chosenStacks = (bulkStacks.length > 0 ? bulkStacks : positiveStacks)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const stackPart = chosenStacks.length === 0
    ? undefined
    : `stacks ${chosenStacks.slice(0, 4).map(([k, n]) => `${k} x${n}`).join(", ")}${chosenStacks.length > 4 ? ` (+${chosenStacks.length - 4} more)` : ""}`;

  const metricParts = carriedMetricReserves(counts, runtimeFacts?.resourceMetrics);
  intactGear.sort((a, b) => b.maximum - a.maximum || b.remaining - a.remaining || a.label.localeCompare(b.label));
  const lowPart = lowGear.length === 0
    ? undefined
    : `low gear ${formatGearList(lowGear, 3)}`;
  const intactPart = !includeIntactGear || intactGear.length === 0
    ? undefined
    : `intact gear ${formatGearList(intactGear, 4)}`;

  const parts = [stackPart, ...metricParts, lowPart, intactPart].filter(Boolean);
  if (parts.length === 0) {
    return !isPartial && counts !== undefined && intactGear.length === 0
      ? `Carried supplies & gear fact${basisTag}: 0 carried items.`
      : undefined;
  }
  return `Carried supplies & gear fact${basisTag}: ${parts.join("; ")}.`;
}

export function mergeNoActiveWorkspaceFocus(
  base: ContextFocus,
  limits: WorkingContextLimits = DEFAULT_WORKING_CONTEXT_LIMITS,
  runtimeFacts?: WorkspaceRuntimeFacts
): ContextFocus {
  const parent = runtimeFacts?.parentProject;
  const switchFact = goalSwitchingFact(runtimeFacts);
  const perimeterFact = facilityPerimeterFact(runtimeFacts);
  const rework = projectReworkLine(runtimeFacts);
  const depletion = renderDurableDepletion(
    runtimeFacts?.durableDepletionFacts,
    runtimeFacts?.assetCounts ?? runtimeFacts?.reportedAssetCounts,
  )?.text;
  const storage = runtimeFacts?.storageSummaryFact?.trim();
  const hasContinuity = parent || runtimeFacts?.suspendedStages?.length || runtimeFacts?.openAgendas?.length || switchFact || perimeterFact;
  if (!hasContinuity && !rework && !depletion && !storage) return base;
  const header = parent &&
    renderProjectHeader(parent, runtimeFacts, false, Math.min(MAX_STRATEGIC_PROJECT_HEADER_CHARS, limits.maxOverviewChars), true);
  const remaining = Math.max(0, limits.maxOverviewChars - (header ? header.budgetChars + 1 : 0));
  const continuityLines = hasContinuity ? continuityBody(limits, runtimeFacts, false, false, true) : undefined;
  const continuity = continuityLines &&
    [...continuityLines.suspended, ...continuityLines.agenda].join("\n").slice(0, remaining);
  const body = [header?.bodyText, continuity].filter(Boolean).join("\n");
  const guidance = 'No active stage workspace. Use context__workspace to resume a suspended stage (operation: select, reopen: true) or create a bounded horizon:"stage" workspace (operation:"create", goal, parentWorkspaceId for a project).';
  const readiness = hasContinuity && carriedReadinessFact(runtimeFacts);
  const dueAgenda = dueAgendaLine(runtimeFacts);
  const access = parent?.lifecycle === "open" ? localAccessFrictionFact(runtimeFacts) : undefined;
  return {
    ...base,
    ...(body ? { stateBody: [base.stateBody, body].filter(Boolean).join("\n\n") } : {}),
    stateSummary: [base.stateSummary, [hasContinuity && guidance, parent && deferredStageLine(parent), header?.liveFocus, rework, depletion, storage,
      readiness, dueAgenda, perimeterFact, access, switchFact].filter(Boolean).join("\n")].filter(Boolean).join("\n\n"),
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
