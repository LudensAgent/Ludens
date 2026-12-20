/**
 * Game-agnostic goal-level progress and stagnation fact tracker.
 *
 * Tracks checklist progress, observed stage routes, terminal movement, and
 * online inventory losses. Child-stage expenditure and retrospective reasons
 * are scoped to the parent project's current milestone and declared approach.
 */

import type { ContextSignal } from "@ludensagent/core/context";
import {
  STALE_SUMMARY_REVISION_LAG,
  WORKING_CONTEXT_GOAL_KINDS,
  computeResourceMetricTotal,
  resolveResourceMetric,
  type ApproachExpenditureLedgerFact,
  type AssetDurabilityReading,
  type ResourceMetricCatalog,
  type WorkingContext,
  type WorkingContextGoalKind,
  type WorkingContextNeed,
  type WorkspaceResourceRateEntry,
  type WorkspaceRouteLedgerFacts,
  type WorkspaceRuntimeFacts,
  type WorkspaceSpaceFrontierBearing,
  type WorkspaceSpaceFrontierEnvelope,
} from "@ludensagent/core/context-state";
import {
  parseRetrospectiveCoordinatorState,
  type PersistedRetrospectiveCoordinatorState,
  type RetrospectiveCheckpointContext,
} from "@ludensagent/composition/retrospective";

export interface OfflineTimeInterval {
  readonly from: number;
  readonly to?: number;
}

export interface PersistedStageRoute {
  readonly origin: Position;
  readonly last: Position;
  readonly cumulativePathM: number;
  readonly horizontalPathM?: number;
  readonly knownCommuteM: number;
  readonly unvisitedPathM: number;
  readonly firstUnvisitedOrigin?: Position;
  readonly unvisitedSpanM: number;
  readonly furthestUnvisitedPosition?: Position;
  readonly netDisplacementM: number;
  readonly maxFrontierRadiusM: number;
  readonly furthestPosition: Position;
  readonly lastSector: string;
  readonly revisitedSectors: number;
  readonly sectorEntries: ReadonlyArray<readonly [string, number]>;
  readonly unvisitedSectors: readonly string[];
  readonly priorVisitedSectors: readonly string[];
  readonly unvisitedHorizontalSectors?: readonly string[];
  readonly priorHorizontalSectors?: readonly string[];
  readonly exitedSubcells?: readonly string[];
  readonly lastSubcell?: string;
  readonly recentVisitedPositions?: ReadonlyArray<Position>;
}

export interface PersistedActiveStageState {
  readonly workspaceId: string;
  readonly horizon?: WorkingContext["horizon"];
  readonly startedAt: number;
  readonly spaceStartedAt: number;
  readonly runs: number;
  readonly movementExecutions: number;
  readonly movementOnlineMs: number;
  readonly latestSpace?: string;
  readonly explored?: boolean;
  readonly routes: Readonly<Record<string, PersistedStageRoute>>;
}

interface PersistedClosedStage {
  readonly workspaceId: string;
  readonly goalKind?: WorkingContext["goalKind"];
  readonly onlineMs: number;
}

interface PersistedProjectRework {
  readonly parentWorkspaceId?: string;
  readonly completedMilestones?: number;
  readonly since?: number;
  readonly stages: ReadonlyArray<{
    readonly workspaceId: string;
    readonly onlineMs: number;
    readonly status: "visited" | "resupply" | "completed";
  }>;
}

interface PersistedSpaceStagnation {
  readonly zeroNewSectorStages: number;
  readonly cumulativeKnownPathM: number;
}

interface PersistedStageNeeds {
  readonly workspaceId: string;
  readonly needs: readonly WorkingContextNeed[];
}

interface ApproachStage {
  workspaceId: string;
  goalKind: WorkingContextGoalKind;
  goal?: string;
  closed: boolean;
  onlineMs: number;
  detourOnlineMs: number;
  movementOnlineMs: number;
  knownCommuteM: number;
  detourStarts: readonly number[];
  /** Milestone this stage explicitly declares as a prerequisite, when known. */
  parentMilestoneId?: string;
  /** True when an explicit `general` stage was observed performing non-building upkeep/gathering without frontier expansion. */
  observedUpkeep?: boolean;
}

const MACRO_RETROSPECTIVE_REASONS = [
  "expected_stages_exceeded",
  "repeated_setbacks",
  "milestone_stalled",
  "stage_stalled",
] as const;
type MacroRetrospectiveReason = (typeof MACRO_RETROSPECTIVE_REASONS)[number];

/**
 * Legacy domain-specific retrospective reasons that previously lived inside
 * `goal-progress.ts` before moving to Game Adapters. Accepted gracefully when
 * deserializing older `visited-sectors.json` files and stripped on restore.
 */
const LEGACY_DOMAIN_RETROSPECTIVE_REASONS = new Set<string>([
  "high_rework_ratio",
  "high_commute_ratio",
  "low_verified_runway",
]);

function isMacroRetrospectiveReason(
  value: unknown
): value is MacroRetrospectiveReason {
  return MACRO_RETROSPECTIVE_REASONS.some((known) => known === value);
}

/** Synthetic ledger scope id for standalone stages opened without an active `horizon: "project"` parent. */
export const STANDALONE_APPROACH_SCOPE_ID = "__standalone__";

interface ApproachExpenditureLedger {
  scopeKey: string;
  resetAt?: number;
  projectWorkspaceId: string;
  targetMilestoneId?: string;
  approachId?: string;
  expectedStages?: number;
  doneMilestoneIds: readonly string[];
  stages: Map<string, ApproachStage>;
  losses: Map<string, ConsumptionTotal>;
  setbackCount: number;
  /** Severe setback counts grouped by observed space/dimension (bounded). */
  setbacksBySpace?: Record<string, number>;
  /** Most recent severe setback summaries (bounded, up to 5). */
  recentSetbacks?: readonly string[];
  /** Count of distinct approach reaffirmations in this scope without a milestone advance. */
  reaffirmsWithoutMilestone?: number;
  lastReaffirmedAt?: number;
  reaffirmedAtStageCount?: number;
  lastRetrospectiveAtStageCount: number;
  /** Total observed approach online ms at the last consumed or reaffirmed retrospective. */
  lastRetrospectiveAtOnlineMs?: number;
  /** Project-wide online ms (prior approaches + current approach) at the last consumed or reaffirmed retrospective. */
  lastRetrospectiveAtProjectOnlineMs?: number;
  /** Project-wide setback count at the last consumed or reaffirmed retrospective. */
  setbacksAtLastRetrospective?: number;
  /** Project-wide online ms accumulated in prior approach scopes since last parent milestone completion. */
  priorApproachesOnlineMs?: number;
  /** Closed stages accumulated in prior approach scopes since last parent milestone completion. */
  priorApproachesClosedStages?: number;
  /** Rework/upkeep online ms accumulated in prior approach scopes since last parent milestone completion. */
  priorApproachesReworkOnlineMs?: number;
  /** Scheduled idle wait accumulated in this approach scope (ms). */
  idleWaitMs?: number;
  /** Scheduled idle wait accumulated in prior approach scopes since last parent milestone completion (ms). */
  priorApproachesIdleWaitMs?: number;
  /** Approach scope switches within the same project without completing a milestone. */
  projectApproachSwitches?: number;
  /** Cumulative setbacks across all approach scopes since last parent milestone completion. */
  projectSetbackCount?: number;
  /** Distinct non-project stage workspace IDs interrupted by a setback since last milestone completion. */
  projectInterruptedStageIds?: readonly string[];
  pendingMacroRetrospectiveReasons: readonly MacroRetrospectiveReason[];
}

interface MacroRetrospective {
  readonly triggerReasons: readonly string[];
  readonly approachLedger: ApproachExpenditureLedgerFact;
}

/** Observed visit totals and review state. Current holdings require a fresh world observation. */
export interface PersistedApproachLedgerState extends Readonly<Omit<ApproachExpenditureLedger, "stages" | "losses">> {
  readonly stages: readonly Readonly<ApproachStage>[];
  readonly losses: readonly Readonly<ConsumptionTotal>[];
  readonly pendingMacroRetrospective: boolean;
}

interface ApproachVisit {
  stage: ApproachStage;
  from: number;
  at: number;
  detours: { startedAt: number; from: number; to?: number }[];
  movements: { from: number; to: number }[];
  gaps: OfflineTimeInterval[];
}

function approachScopeKey(projectId: string, milestoneId?: string, approachId?: string) {
  return `${projectId}:${milestoneId ?? "__project__"}:${approachId ?? "__implicit__"}`;
}

/**
 * A stage belongs to an explicit prerequisite milestone when it declares a
 * `parentMilestoneId` different from the approach's current target milestone.
 * Such stages are legitimately off the active milestone path, so their online
 * time is not rework/upkeep for the current approach.
 */
function isPrerequisiteMilestoneStage(
  stage: Pick<ApproachStage, "parentMilestoneId">,
  targetMilestoneId?: string,
) {
  return stage.parentMilestoneId !== undefined && targetMilestoneId !== undefined &&
    stage.parentMilestoneId !== targetMilestoneId;
}

function isReworkStage(
  stage: Pick<ApproachStage, "parentMilestoneId" | "observedUpkeep">,
  effectiveKind: WorkingContextGoalKind,
  targetMilestoneId?: string,
  observedUpkeep = stage.observedUpkeep === true,
) {
  if (isPrerequisiteMilestoneStage(stage, targetMilestoneId)) return false;
  return (
    effectiveKind === "gathering" ||
    effectiveKind === "production" ||
    (effectiveKind === "general" && observedUpkeep)
  );
}

function approachStage(ledger: ApproachExpenditureLedger, workspace: WorkingContext): ApproachStage {
  const existing = ledger.stages.get(workspace.workspaceId);
  const goal = stageGoalLabel(workspace);
  if (existing) {
    if (workspace.parentMilestoneId !== undefined && existing.parentMilestoneId !== workspace.parentMilestoneId) {
      existing.parentMilestoneId = workspace.parentMilestoneId;
    }
    if (goal !== undefined && existing.goal !== goal) existing.goal = goal;
    return existing;
  }
  const stage = { workspaceId: workspace.workspaceId, goalKind: workspace.goalKind ?? "general",
    closed: false, onlineMs: 0, detourOnlineMs: 0, movementOnlineMs: 0, knownCommuteM: 0, detourStarts: [],
    ...(goal !== undefined && { goal }),
    ...(workspace.parentMilestoneId !== undefined && { parentMilestoneId: workspace.parentMilestoneId }) };
  ledger.stages.set(stage.workspaceId, stage);
  return stage;
}

const MAX_STAGE_GOAL_LABEL_CHARS = 90;

function stageGoalLabel(workspace: WorkingContext): string | undefined {
  const text = (workspace.goal ?? workspace.summary)?.replace(/\s+/g, " ").trim();
  if (!text) return undefined;
  return text.length <= MAX_STAGE_GOAL_LABEL_CHARS
    ? text
    : `${text.slice(0, MAX_STAGE_GOAL_LABEL_CHARS - 1)}…`;
}

function unobservedIntervals(offline?: readonly OfflineTimeInterval[], paused?: readonly OfflineTimeInterval[]) {
  return paused?.length ? (offline?.length ? [...offline, ...paused] : paused) : offline;
}

function observeDetour(visit: ApproachVisit, startedAt: number | undefined, at: number) {
  const last = visit.detours.at(-1);
  const open = last?.to === undefined ? last : undefined;
  if (open?.startedAt === startedAt) return;
  const from = Math.max(visit.at, startedAt ?? at);
  if (open) open.to = Math.min(at, from);
  if (startedAt !== undefined) {
    visit.detours.push({ startedAt, from });
    if (!visit.stage.detourStarts.includes(startedAt)) visit.stage.detourStarts = [...visit.stage.detourStarts, startedAt];
  }
}

function visitDurations(visit: ApproachVisit, now?: number, latestGaps: readonly OfflineTimeInterval[] = []) {
  const at = now ?? visit.movements.reduce((last, movement) => Math.max(last, movement.to), visit.at);
  const gaps = visit.gaps.length ? [...visit.gaps, ...latestGaps] : latestGaps;
  const onlineMs = computeOnlineElapsedMs(visit.from, at, gaps);
  // Subtracting the complement counts overlapping movement or detour intervals only once.
  const observed = (intervals: readonly OfflineTimeInterval[]) => intervals.length
    ? onlineMs - computeOnlineElapsedMs(visit.from, at, [...gaps, ...intervals]) : 0;
  return {
    onlineMs: visit.stage.onlineMs + onlineMs,
    detourOnlineMs: visit.stage.detourOnlineMs + observed(visit.detours),
    movementOnlineMs: visit.stage.movementOnlineMs + observed(visit.movements),
  };
}

export interface ExplorationLedgerFile {
  readonly formatVersion: 1;
  readonly updatedAt: number;
  readonly spaces: Record<string, string[]>;
  readonly spaceOrigins?: Readonly<Record<string, Position>>;
  readonly visitedPositions?: Readonly<Record<string, ReadonlyArray<Position>>>;
  readonly activeStage?: PersistedActiveStageState;
  readonly spaceStagnation?: Readonly<Record<string, PersistedSpaceStagnation>>;
  readonly recentStageNeeds?: readonly PersistedStageNeeds[];
  readonly recentClosedStages?: readonly PersistedClosedStage[];
  readonly projectRework?: PersistedProjectRework;
  readonly approachLedger?: PersistedApproachLedgerState;
  readonly durableDepletions?: ReadonlyArray<{ readonly resource: string; readonly changes: readonly DurableChange[] }>;
  readonly retrospectiveState?: PersistedRetrospectiveCoordinatorState;
}

export interface GoalProgressTrackerOptions {
  /** Runs with tool activity without checklist/milestone completion before surfacing stagnation facts. */
  readonly stagnationRunsThreshold?: number;
  /** Runs spent inside an active detour before surfacing detour-duration facts. */
  readonly detourRunsThreshold?: number;
  /** Runs without completion when all remaining checklist items are blocked. */
  readonly allBlockedRunsThreshold?: number;
  /** Minimum run spacing between repeated stagnation signals. */
  readonly signalCooldownRuns?: number;
  /** Minimum run spacing between deliberate-mode escalations. */
  readonly escalationCooldownRuns?: number;
  /** Online time without checklist progress that counts as time-backed stagnation, when runs also reach `stagnationTimeMinRuns`. */
  readonly stagnationOnlineMsThreshold?: number;
  /** Minimum tool-active runs since the last progress before time-backed stagnation can apply. */
  readonly stagnationTimeMinRuns?: number;
  /** Total online approach time before a duration-channel macro retrospective is eligible. */
  readonly macroRetrospectiveMinOnlineMs?: number;
  /** Online time since the last retrospective before a duration-channel retrospective repeats. */
  readonly macroRetrospectiveCooldownOnlineMs?: number;
  /** Online time without checklist progress in an active non-project stage before reporting `stage_stalled`. */
  readonly macroRetrospectiveStageStalledMs?: number;
  /** Minimum online time a newly opened stage is shielded from mid-stage duration/switch retrospectives unless fresh setbacks occur. */
  readonly macroRetrospectiveStageCommitmentMs?: number;
  /**
   * Optional per-reason filter supplied by `RetrospectiveCoordinator` so
   * disabled built-in cognitive retrospective items never enqueue pending reasons.
   */
  readonly isMacroRetrospectiveReasonEnabled?: (
    reason: MacroRetrospectiveReason
  ) => boolean;
  /**
   * Optional read-only predicate reporting whether `RetrospectiveCoordinator`
   * currently holds any enabled pending adapter retrospective proposal.
   */
  readonly hasPendingExternalMacroRetrospective?: () => boolean;
  /**
   * Optional checkpoint hook invoked whenever a stage-count or online-duration
   * checkpoint passes commitment shielding, allowing adapter-defined domain
   * retrospective evaluators to inspect the read-only approach ledger fact.
   */
  readonly onMacroRetrospectiveCheckpoint?: (
    context: RetrospectiveCheckpointContext
  ) => void;
  /**
   * Optional callback invoked when the active approach resets, switches, or
   * is reaffirmed so checkpoint-scoped adapter proposals can be cleared.
   */
  readonly onMacroRetrospectiveApproachReset?: () => void;
  /** Optional persisted state for `RetrospectiveCoordinator` loaded alongside this ledger. */
  readonly initialRetrospectiveState?: PersistedRetrospectiveCoordinatorState;
  /** Sliding window in runs used to detect repeated unfinished stage switching. */
  readonly switchWindowRuns?: number;
  /** Unfinished stage switches within `switchWindowRuns` before emitting thrashing facts & escalating. */
  readonly thrashingSwitchesThreshold?: number;
  readonly sessionKey: string;
  /** Previously persisted visited coarse sectors keyed by normalized space id. */
  readonly initialVisitedSectors?: Readonly<Record<string, readonly string[]>>;
  readonly initialSpaceOrigins?: Readonly<Record<string, Position>>;
  readonly initialVisitedPositions?: Readonly<Record<string, ReadonlyArray<Position>>>;
  /** Previously persisted open-stage route and duration state. */
  readonly initialActiveStage?: PersistedActiveStageState;
  readonly initialSpaceStagnation?: ExplorationLedgerFile["spaceStagnation"];
  readonly initialRecentStageNeeds?: ExplorationLedgerFile["recentStageNeeds"];
  readonly initialRecentClosedStages?: ExplorationLedgerFile["recentClosedStages"];
  readonly initialProjectRework?: PersistedProjectRework;
  readonly initialApproachLedger?: PersistedApproachLedgerState;
  /** Optional game-agnostic scalar metric catalog for aggregating interchangeable consumable burn rates. */
  readonly resourceMetrics?: ResourceMetricCatalog;
  readonly initialDurableDepletions?: ExplorationLedgerFile["durableDepletions"];
}

export interface GoalProgressWorldObservation {
  readonly workspace: WorkingContext | null;
  readonly parentProject?: WorkingContext | null;
  readonly previousWorkspace?: WorkingContext | null;
  readonly at: number;
  readonly offlineIntervals?: readonly OfflineTimeInterval[];
  readonly pausedIntervals?: readonly OfflineTimeInterval[];
  readonly currentPosition?: Position;
  readonly currentSpace?: string;
  readonly worldLedger?: WorldLedger;
  /** Items intentionally disposed of between samples; subtracted from count losses before recording. */
  readonly disposedCounts?: ReadonlyMap<string, number>;
  /** When true, count losses are treated as deliberate disposal and omitted entirely. */
  readonly suppressCountLosses?: boolean;
}

export interface GoalProgressRunObservation extends GoalProgressWorldObservation {
  readonly hasToolCalls: boolean;
}

type Position = NonNullable<WorkspaceRuntimeFacts["currentPosition"]>;

export interface VerifiedContainer {
  readonly counts: ReadonlyMap<string, number>;
  readonly durability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly durabilityCoveredCounts?: ReadonlyMap<string, number>;
}

export interface WorldLedger {
  readonly carriedOrigin?: "observed" | "reported";
  readonly verifiedContainers?: ReadonlyMap<string, VerifiedContainer>;
  readonly rememberedContainerKeys?: ReadonlySet<string>;
  readonly carriedCounts?: ReadonlyMap<string, number>;
  readonly partialCarriedCounts?: ReadonlyMap<string, number>;
  readonly carriedDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly partialCarriedDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly carriedDurabilityCoveredCounts?: ReadonlyMap<string, number>;
  readonly verifiedStorageCounts?: ReadonlyMap<string, number>;
  readonly verifiedStorageDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly rememberedStorageCounts?: ReadonlyMap<string, number>;
  readonly storageComplete?: boolean;
}

interface ConsumptionTotal {
  resource: string;
  kind: "count" | "durability";
  consumed: number;
}

interface DurableChange {
  readonly from: number;
  readonly at: number;
  readonly delta: number;
  readonly unitMaxDurability?: number;
}

const BURN_WINDOW_MS = 30 * 60_000;
const DURABLE_WINDOW_MS = 12 * 60 * 60_000;
const MAX_TRACKED_DURABLE_DEPLETIONS = 16;
const MAX_DURABLE_CHANGES_PER_RESOURCE = 128;

function addConsumption(totals: Map<string, ConsumptionTotal>, loss: ConsumptionTotal) {
  const key = `${loss.kind}:${loss.resource}`;
  const prior = totals.get(key);
  if (prior) prior.consumed += loss.consumed;
  else totals.set(key, { ...loss });
}

export function normalizeResourceKey(resource: string) {
  return resource.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

/**
 * Resolves a declared need against the metric catalog by contributor item rather
 * than by metric key or unit. `resolveResourceMetric` matches metric keys and
 * unique unit labels (for example `"energy"` or `"MJ"`), so interchangeable
 * contributor items (for example `"ration_a"`) return `undefined`. This returns
 * the owning non-companion metric key for a reliable, non-excluded `perUnit`
 * contributor so alias variants roll up under a single recurrence bucket.
 */
function resolveContributorMetric(resource: string, catalog?: ResourceMetricCatalog): string | undefined {
  if (catalog === undefined) return undefined;
  const normalized = normalizeResourceKey(resource);
  if (!normalized) return undefined;
  const local = normalized.slice(normalized.lastIndexOf(":") + 1);
  const companionKeys = new Set(
    Object.values(catalog)
      .map(def => def.companionMetric)
      .filter((key): key is string => typeof key === "string" && key.length > 0),
  );
  for (const [metricKey, def] of Object.entries(catalog)) {
    if (companionKeys.has(metricKey)) continue;
    const perUnitKeys = new Set(Object.keys(def.perUnit).map(normalizeResourceKey));
    const excluded = new Set((def.excludedItems ?? []).map(normalizeResourceKey));
    if (excluded.has(normalized) || excluded.has(local)) continue;
    if (perUnitKeys.has(normalized) || perUnitKeys.has(local)) return metricKey;
  }
  return undefined;
}

function resourceKeys(ledger: WorldLedger, includeRemembered = false) {
  return [ledger.carriedCounts, ledger.verifiedStorageCounts, ledger.carriedDurability, ledger.verifiedStorageDurability,
    ...(includeRemembered ? [ledger.rememberedStorageCounts] : [])].flatMap(map => map ? [...map.keys()] : []);
}

/** Resolve local names only when all measured holdings identify the same qualified resource. */
function resourceIdentity(resources: readonly string[]) {
  const ids = new Set(resources.map(normalizeResourceKey));
  const byLocal = new Map<string, string | null>();
  for (const id of ids) {
    if (!id.includes(":")) continue;
    const local = id.slice(id.lastIndexOf(":") + 1);
    byLocal.set(local, byLocal.has(local) ? null : id);
  }
  return (name: string, forTransfer = false) => {
    const id = normalizeResourceKey(name);
    const local = id.slice(id.lastIndexOf(":") + 1);
    const qualified = byLocal.get(local);
    // An unidentified transfer could involve either qualified stack. Withhold that delta.
    if (qualified === null && (id === local || (forTransfer && ids.has(local)))) return undefined;
    return id === local ? qualified ?? id : id;
  };
}

function indexLedger(ledger: WorldLedger, identify: (id: string) => string | undefined) {
  function index<T>(map: ReadonlyMap<string, T> | undefined, combine: (a: T, b: T) => T) {
    if (!map) return undefined;
    const indexed = new Map<string, T>();
    for (const [name, value] of map) {
      const id = identify(name);
      if (id === undefined) continue;
      const prior = indexed.get(id);
      indexed.set(id, prior === undefined ? value : combine(prior, value));
    }
    return indexed;
  }
  const add = (a: number, b: number) => a + b;
  const addWear = (a: AssetDurabilityReading, b: AssetDurabilityReading): AssetDurabilityReading => {
    const aMinRem = a.minRemaining ?? (a.stacks === 1 ? a.remaining : undefined);
    const aMinMax = a.minMaximum ?? (a.stacks === 1 ? a.maximum : undefined);
    const bMinRem = b.minRemaining ?? (b.stacks === 1 ? b.remaining : undefined);
    const bMinMax = b.minMaximum ?? (b.stacks === 1 ? b.maximum : undefined);
    let minRemaining = aMinRem;
    let minMaximum = aMinMax;
    if (bMinRem !== undefined && bMinMax !== undefined && bMinMax > 0) {
      if (
        minRemaining === undefined ||
        minMaximum === undefined ||
        minMaximum <= 0 ||
        bMinRem / bMinMax < minRemaining / minMaximum ||
        (bMinRem / bMinMax === minRemaining / minMaximum && bMinRem < minRemaining)
      ) {
        minRemaining = bMinRem;
        minMaximum = bMinMax;
      }
    }
    return {
      remaining: a.remaining + b.remaining,
      maximum: a.maximum + b.maximum,
      stacks: a.stacks + b.stacks,
      ...(minRemaining !== undefined && minMaximum !== undefined ? { minRemaining, minMaximum } : {}),
    };
  };
  return {
    carriedCounts: index(ledger.carriedCounts, add), verifiedStorageCounts: index(ledger.verifiedStorageCounts, add),
    carriedDurability: index(ledger.carriedDurability, addWear), verifiedStorageDurability: index(ledger.verifiedStorageDurability, addWear),
    rememberedStorageCounts: index(ledger.rememberedStorageCounts, add),
  };
}

function verifiedContainers(ledger: WorldLedger) {
  // Legacy aggregate samples represent one container for the duration of their coverage.
  return ledger.verifiedContainers ?? new Map<string, VerifiedContainer>(
    ledger.verifiedStorageCounts ? [["", { counts: ledger.verifiedStorageCounts, durability: ledger.verifiedStorageDurability }]] : []);
}

function incompleteHoldings(ledger: WorldLedger, stock: ReturnType<typeof indexLedger>,
  identify: (name: string) => string | undefined, containers = verifiedContainers(ledger)) {
  const counts = new Set<string>();
  const wear = new Set<string>();
  const carried = { counts: ledger.carriedCounts, durability: ledger.carriedDurability,
    durabilityCoveredCounts: ledger.carriedDurabilityCoveredCounts };
  for (const inventory of [carried, ...containers.values()]) {
    for (const [name, count] of inventory.counts ?? []) {
      const id = identify(name);
      if (!id || count <= 0) continue;
      const stored = inventory !== carried;
      if (stored && !stock.verifiedStorageCounts?.has(id)) counts.add(id);
      // Without explicit copy coverage a stack reading proves at least one measured copy.
      const reading = inventory.durability?.get(name);
      const covered = inventory.durabilityCoveredCounts?.get(name) ?? reading?.stacks ?? 0;
      if (!reading || covered < count || (stored && !stock.verifiedStorageDurability?.has(id))) wear.add(id);
    }
  }
  return { counts, wear };
}

function ledgerChanges(
  before: WorldLedger,
  after: WorldLedger,
  disposal?: { readonly disposedCounts?: ReadonlyMap<string, number>; readonly suppressCountLosses?: boolean },
) {
  const losses: ConsumptionTotal[] = [];
  const durable: { resource: string; delta: number; unitMaxDurability?: number }[] = [];
  if (before.storageComplete === false || after.storageComplete === false) return { losses, durable };
  const identify = resourceIdentity([...resourceKeys(before), ...resourceKeys(after)]);
  const forTransfer = (name: string) => identify(name, true);
  const disposed = disposal?.disposedCounts?.size
    ? (() => {
        const indexed = new Map<string, number>();
        for (const [name, count] of disposal.disposedCounts!) {
          const id = forTransfer(name);
          if (id === undefined || !Number.isFinite(count) || count <= 0) continue;
          indexed.set(id, (indexed.get(id) ?? 0) + count);
        }
        return indexed;
      })()
    : undefined;
  const prev = indexLedger(before, forTransfer);
  const curr = indexLedger(after, forTransfer);
  const changingCoverage = new Set<string>();
  const priorContainers = verifiedContainers(before);
  const nextContainers = verifiedContainers(after);
  if ([...priorContainers.keys()].some(key => !nextContainers.has(key))) return { losses, durable };
  const priorIncomplete = incompleteHoldings(before, prev, forTransfer, priorContainers);
  const nextIncomplete = incompleteHoldings(after, curr, forTransfer, nextContainers);
  for (const [key, container] of nextContainers) {
    if (priorContainers.has(key)) continue;
    for (const [name, count] of container.counts) {
      const id = forTransfer(name);
      if (id && count > 0) changingCoverage.add(id);
    }
  }
  for (const resource of new Set([...resourceKeys(prev), ...resourceKeys(curr)])) {
    if (changingCoverage.has(resource)) continue;
    const delta = prev.carriedCounts && curr.carriedCounts && !priorIncomplete.counts.has(resource) && !nextIncomplete.counts.has(resource)
      ? (curr.carriedCounts.get(resource) ?? 0) + (curr.verifiedStorageCounts?.get(resource) ?? 0)
        - (prev.carriedCounts.get(resource) ?? 0) - (prev.verifiedStorageCounts?.get(resource) ?? 0)
      : 0;
    if (delta < 0 && disposal?.suppressCountLosses !== true) {
      // Deliberate disposal is not consumption: subtract it before recording a count loss.
      const consumed = Math.max(0, -delta - (disposed?.get(resource) ?? 0));
      if (consumed > 0) losses.push({ resource, kind: "count", consumed });
    }
    if (priorIncomplete.wear.has(resource) || nextIncomplete.wear.has(resource)) continue;
    const held = prev.carriedDurability?.get(resource);
    const stored = prev.verifiedStorageDurability?.get(resource);
    const currentHeld = curr.carriedDurability?.get(resource);
    const currentStored = curr.verifiedStorageDurability?.get(resource);
    const wearLoss = (held?.remaining ?? 0) + (stored?.remaining ?? 0)
      - (currentHeld?.remaining ?? 0) - (currentStored?.remaining ?? 0);
    if (wearLoss > 0 && prev.carriedDurability && curr.carriedDurability) {
      losses.push({ resource, kind: "durability", consumed: wearLoss });
    }
    if (delta < 0 && wearLoss > 0) {
      const stacks = (held?.stacks ?? 0) + (stored?.stacks ?? 0);
      durable.push({ resource, delta, ...(stacks > 0 && {
        unitMaxDurability: Math.round(((held?.maximum ?? 0) + (stored?.maximum ?? 0)) / stacks),
      }) });
    } else if (delta > 0 && (currentHeld || currentStored)) {
      durable.push({ resource, delta });
    }
  }
  return { losses, durable };
}

type ApproachTopLoss = ApproachExpenditureLedgerFact["topLosses"][number];

function approachTopLosses(
  losses: ReadonlyMap<string, ConsumptionTotal>,
  closed: number,
  latest?: WorldLedger,
  resourceMetrics?: ResourceMetricCatalog,
): ApproachTopLoss[] {
  if (!losses.size) return [];
  const holdings = latest?.storageComplete === false ? {} : latest ?? {};
  const identify = resourceIdentity([...resourceKeys(holdings), ...Array.from(losses.values(), loss => loss.resource)]);
  const forTransfer = (name: string) => identify(name, true);
  const stock = indexLedger(holdings, forTransfer);
  const incomplete = incompleteHoldings(holdings, stock, forTransfer);
  const totals = new Map<string, ConsumptionTotal>();
  const countTotals = new Map<string, number>();
  for (const loss of losses.values()) {
    const resource = identify(loss.resource) ?? loss.resource;
    addConsumption(totals, { ...loss, resource });
    if (loss.kind === "count") countTotals.set(resource, (countTotals.get(resource) ?? 0) + loss.consumed);
  }
  const meanFor = (consumed: number) => consumed / Math.max(1, closed);
  const toEntry = ({ resource, kind, consumed }: ConsumptionTotal): ApproachTopLoss => {
    const mean = meanFor(consumed);
    const meanPerStage = Math.round(mean * 100) / 100;
    let available: number | undefined;
    if (forTransfer(resource) !== undefined && stock.carriedCounts) {
      if (kind === "count" && !incomplete.counts.has(resource)) {
        available = (stock.carriedCounts.get(resource) ?? 0) + (stock.verifiedStorageCounts?.get(resource) ?? 0);
      } else if (kind === "durability" && stock.carriedDurability && !incomplete.wear.has(resource)) {
        available = (stock.carriedDurability.get(resource)?.remaining ?? 0) + (stock.verifiedStorageDurability?.get(resource)?.remaining ?? 0);
      }
    }
    return { resource, kind, totalConsumed: consumed, meanPerStage,
      ...(available !== undefined && { verifiedStageRunway: Math.round(available / (meanPerStage || mean) * 10) / 10 }) };
  };
  const byConsumed = (a: ApproachTopLoss, b: ApproachTopLoss) =>
    b.totalConsumed - a.totalConsumed || a.resource.localeCompare(b.resource) || a.kind.localeCompare(b.kind);
  const durability = [...totals.values()].filter(loss => loss.kind === "durability").map(toEntry).sort(byConsumed);
  const counts = [...totals.values()].filter(loss => loss.kind === "count").map(toEntry).sort(byConsumed);
  const metrics: ApproachTopLoss[] = [];
  const metricCoverage = new Map<string, Set<string>>();
  if (resourceMetrics !== undefined) {
    const companionKeys = new Set(
      Object.values(resourceMetrics)
        .map(def => def.companionMetric)
        .filter((key): key is string => typeof key === "string" && key.length > 0),
    );
    for (const [metricKey, def] of Object.entries(resourceMetrics)) {
      // Without declared needs there is nothing requesting a companion-only metric.
      if (companionKeys.has(metricKey)) continue;
      const metricConsumed = computeResourceMetricTotal(countTotals, def).total;
      if (metricConsumed <= 0) continue;
      const perUnitKeys = new Set(Object.keys(def.perUnit).map(normalizeResourceKey));
      const excluded = new Set((def.excludedItems ?? []).map(normalizeResourceKey));
      const isReliableContributor = (resource: string) => {
        const local = resource.slice(resource.lastIndexOf(":") + 1);
        return !excluded.has(resource) && !excluded.has(local) &&
          (perUnitKeys.has(resource) || perUnitKeys.has(local));
      };
      // An incomplete contributing item leaves reliable stock unknown, so the
      // metric runway must be withheld just like the count/durability channels.
      const incompleteContributor = [...incomplete.counts].some(isReliableContributor);
      const mean = meanFor(metricConsumed);
      const meanPerStage = Math.round(mean * 100) / 100;
      let available: number | undefined;
      if (stock.carriedCounts && !incompleteContributor) {
        available = computeResourceMetricTotal(stock.carriedCounts, def).total +
          computeResourceMetricTotal(stock.verifiedStorageCounts ?? new Map(), def).total;
      }
      metrics.push({
        resource: metricKey, kind: "metric", ...(def.unit ? { unit: def.unit } : {}),
        totalConsumed: metricConsumed, meanPerStage,
        ...(available !== undefined && { verifiedStageRunway: Math.round(available / (meanPerStage || mean) * 10) / 10 }),
      });
      const covered = new Set<string>();
      for (const resource of countTotals.keys()) {
        if (isReliableContributor(resource)) covered.add(resource);
      }
      metricCoverage.set(metricKey, covered);
    }
    metrics.sort(byConsumed);
  }
  // Reserve distinct channel slots so bulk count losses cannot crowd out gear
  // wear or interchangeable metric pools, then fill unused slots by consumption.
  const emittedMetrics = new Set(metrics.slice(0, 1).map(entry => entry.resource));
  const coveredByEmittedMetric = (resource: string) =>
    [...emittedMetrics].some(key => metricCoverage.get(key)?.has(resource) === true);
  const selected = [
    ...durability.slice(0, 2),
    ...metrics.slice(0, 1),
    ...counts.filter(entry => !coveredByEmittedMetric(entry.resource)).slice(0, 1),
  ];
  const chosen = new Set(selected);
  const rank = { durability: 0, metric: 1, count: 2 } as const;
  const leftover = [
    ...durability,
    ...metrics,
    ...counts,
  ].filter(entry => !chosen.has(entry) &&
    !(entry.kind === "count" && coveredByEmittedMetric(entry.resource))).sort((a, b) =>
    rank[a.kind] - rank[b.kind] || byConsumed(a, b));
  for (const entry of leftover) {
    if (selected.length >= 4) break;
    if (entry.kind === "count" && coveredByEmittedMetric(entry.resource)) continue;
    if (entry.kind === "metric" && selected.some(shown =>
      shown.kind === "count" && metricCoverage.get(entry.resource)?.has(shown.resource))) continue;
    if (entry.kind === "metric") emittedMetrics.add(entry.resource);
    selected.push(entry);
  }
  return selected.slice(0, 4);
}

function consumptionRates(events: readonly ConsumptionTotal[], latest: WorldLedger | undefined, onlineWindowMs: number,
  needs?: WorkingContext["needs"], resourceMetrics?: ResourceMetricCatalog): WorkspaceResourceRateEntry[] | undefined {
  if (!events.length) return undefined;
  const identify = resourceIdentity([...resourceKeys(latest ?? {}, true), ...events.map(event => event.resource)]);
  const stock = indexLedger(latest ?? {}, identify);
  const targets = new Set(needs?.map(need => {
    const metric = resolveResourceMetric(need.resource, resourceMetrics);
    return metric ? metric.key : identify(need.resource);
  }));
  const totals = new Map<string, WorkspaceResourceRateEntry>();
  const consumedCounts = new Map<string, number>();
  for (const event of events) {
    const id = identify(event.resource);
    const resource = id ?? event.resource;
    const { kind } = event;
    if (kind === "count") consumedCounts.set(resource, (consumedCounts.get(resource) ?? 0) + event.consumed);
    const key = `${kind}:${resource}`;
    const prev = totals.get(key);
    const wear = stock.carriedDurability?.get(resource);
    const carried = id !== undefined && (kind === "count" ? stock.carriedCounts : stock.carriedDurability);
    const includeStock = needs !== undefined && id !== undefined && latest?.storageComplete !== false;
    totals.set(key, {
      resource, kind, consumed: (prev?.consumed ?? 0) + event.consumed, onlineWindowMs,
      ...(carried && { remainingCarried: kind === "count" ? stock.carriedCounts?.get(resource) ?? 0 : wear?.remaining ?? 0 }),
      ...(kind === "durability" && wear && { maxDurability: wear.maximum }),
      ...(includeStock && stock.verifiedStorageCounts && { storedVerified: stock.verifiedStorageCounts.get(resource) ?? 0 }),
      ...(includeStock && stock.rememberedStorageCounts && { storedRemembered: stock.rememberedStorageCounts.get(resource) ?? 0 }),
    });
  }
  if (resourceMetrics !== undefined && consumedCounts.size > 0) {
    const companionKeys = new Set(
      Object.values(resourceMetrics)
        .map(def => def.companionMetric)
        .filter((key): key is string => typeof key === "string" && key.length > 0),
    );
    const includeStorage = needs !== undefined && latest?.storageComplete !== false;
    for (const [metricKey, def] of Object.entries(resourceMetrics)) {
      if (companionKeys.has(metricKey) && !targets.has(metricKey)) continue;
      const metricConsumed = computeResourceMetricTotal(consumedCounts, def).total;
      if (metricConsumed <= 0) continue;
      totals.set(`metric:${metricKey}`, {
        resource: metricKey,
        kind: "metric",
        ...(def.unit ? { unit: def.unit } : {}),
        consumed: metricConsumed,
        onlineWindowMs,
        ...(latest?.carriedCounts && { remainingCarried: computeResourceMetricTotal(latest.carriedCounts, def).total }),
        ...(includeStorage && latest?.verifiedStorageCounts && {
          storedVerified: computeResourceMetricTotal(latest.verifiedStorageCounts, def).total,
        }),
        ...(includeStorage && latest?.rememberedStorageCounts && {
          storedRemembered: computeResourceMetricTotal(latest.rememberedStorageCounts, def).total,
        }),
      });
    }
  }
  return [...totals.values()].sort((a, b) => Number(targets.has(b.resource)) - Number(targets.has(a.resource)) ||
    b.consumed - a.consumed || a.resource.localeCompare(b.resource));
}

const MAX_TRACKED_SPACES = 32;
const MAX_VISITED_SECTORS_PER_SPACE = 16_384;
const MAX_PERSISTED_SPACE_VISITED_POSITIONS = 2_048;
const MAX_PERSISTED_VISITED_POSITIONS = 256;
const MAX_STAGE_ROUTE_SPACES = 8;
const MAX_STAGE_SECTORS = 4_096;
const MAX_PERSISTED_STAGE_SECTORS = 1_024;
const MAX_STAGE_SUBCELLS = 1_024;
const MAX_PERSISTED_SUBCELLS = 512;
const SECTOR_VERTICAL_BAND_M = 8;
const SUBCELL_SIZE_M = 2;
const SUBCELL_VERTICAL_BAND_M = 4;
const SUBCELL_FRESH_ALLOWANCE_M = 4;
const MAX_MIDPOINT_SUBCELL_SAMPLES = 64;
const DEFAULT_STAGE_FLUSH_INTERVAL_MS = 15_000;
const MIN_SPACE_ROUTE_M = 32;
const MAX_RECENT_STAGE_NEEDS = 12;
const MAX_RECENT_CLOSED_STAGES = 8;
const MIN_CLOSED_STAGE_ONLINE_MS = 15_000;
const SECTOR_KEY_RE = /^-?\d+,-?\d+(?:,-?\d+)?$/;
const HORIZONTAL_SECTOR_KEY_RE = /^-?\d+,-?\d+$/;

function horizontalSectorFromKey(key: string): string {
  const first = key.indexOf(",");
  const last = key.lastIndexOf(",");
  return first === last ? key : `${key.slice(0, first)}${key.slice(last)}`;
}

function setBoundedRecent<T>(map: Map<string, T>, key: string, value: T, cap: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > cap) map.delete(map.keys().next().value!);
}

function recordBoundedSet(set: Set<string>, value: string, cap: number): boolean {
  if (set.has(value)) return false;
  if (set.size >= cap) {
    set.delete(set.values().next().value!);
  }
  set.add(value);
  return true;
}

function incrementBoundedCounter(map: Map<string, number>, key: string, cap: number): number {
  const prev = map.get(key) ?? 0;
  if (prev === 0 && map.size >= cap) {
    map.delete(map.keys().next().value!);
  }
  map.set(key, prev + 1);
  return prev;
}

function recordVisitedSector(spaceVisited: Set<string>, sector: string): boolean {
  return recordBoundedSet(spaceVisited, sector, MAX_VISITED_SECTORS_PER_SPACE);
}

function isPosition(value: unknown): value is Position {
  return Array.isArray(value) && value.length === 3 &&
    Number.isFinite(value[0]) && Number.isFinite(value[1]) && Number.isFinite(value[2]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonnegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isApproachLedgerState(value: unknown): value is PersistedApproachLedgerState {
  if (!isPlainRecord(value)) return false;
  const id = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
  const integer = (v: unknown): v is number => isNonnegative(v) && Number.isSafeInteger(v);
  const optionalNonNeg = (v: unknown) => v === undefined || isNonnegative(v);
  const optionalInt = (v: unknown) => v === undefined || integer(v);
  const { projectWorkspaceId, targetMilestoneId, approachId, expectedStages, lastReaffirmedAt, reaffirmedAtStageCount,
    reaffirmsWithoutMilestone, lastRetrospectiveAtStageCount, lastRetrospectiveAtOnlineMs,
    lastRetrospectiveAtProjectOnlineMs, setbacksAtLastRetrospective,
    priorApproachesOnlineMs, priorApproachesClosedStages, priorApproachesReworkOnlineMs,
    idleWaitMs, priorApproachesIdleWaitMs,
    projectApproachSwitches, projectSetbackCount, projectInterruptedStageIds,
    setbacksBySpace, recentSetbacks,
    pendingMacroRetrospectiveReasons: reasons, stages, losses, doneMilestoneIds } = value;
  const validSetbacksBySpace =
    setbacksBySpace === undefined ||
    (isPlainRecord(setbacksBySpace) &&
      Object.entries(setbacksBySpace).every(([space, count]) => id(space) && integer(count) && count > 0));
  const validRecentSetbacks =
    recentSetbacks === undefined ||
    (Array.isArray(recentSetbacks) && recentSetbacks.every((entry) => typeof entry === "string" && entry.length > 0));
  if (!id(projectWorkspaceId) || (value.resetAt !== undefined && !isNonnegative(value.resetAt)) ||
    (targetMilestoneId !== undefined && !id(targetMilestoneId)) || (approachId !== undefined && !id(approachId)) ||
    value.scopeKey !== approachScopeKey(projectWorkspaceId, targetMilestoneId, approachId) ||
    (expectedStages !== undefined && (!integer(expectedStages) || expectedStages < 1)) ||
    (lastReaffirmedAt !== undefined && !isNonnegative(lastReaffirmedAt)) ||
    (reaffirmsWithoutMilestone !== undefined && !integer(reaffirmsWithoutMilestone)) || !integer(value.setbackCount) ||
    !validSetbacksBySpace || !validRecentSetbacks ||
    !integer(lastRetrospectiveAtStageCount) || !optionalNonNeg(lastRetrospectiveAtOnlineMs) ||
    !optionalNonNeg(lastRetrospectiveAtProjectOnlineMs) || !optionalInt(setbacksAtLastRetrospective) ||
    !optionalNonNeg(priorApproachesOnlineMs) || !optionalInt(priorApproachesClosedStages) ||
    !optionalNonNeg(priorApproachesReworkOnlineMs) ||
    !optionalNonNeg(idleWaitMs) || !optionalNonNeg(priorApproachesIdleWaitMs) ||
    !optionalInt(projectApproachSwitches) || !optionalInt(projectSetbackCount) ||
    (projectInterruptedStageIds !== undefined && (!Array.isArray(projectInterruptedStageIds) || !projectInterruptedStageIds.every(id))) ||
    !Array.isArray(doneMilestoneIds) || !doneMilestoneIds.every(id) ||
    !Array.isArray(reasons) ||
    !reasons.every(
      (reason) =>
        isMacroRetrospectiveReason(reason) ||
        (typeof reason === "string" && LEGACY_DOMAIN_RETROSPECTIVE_REASONS.has(reason))
    ) ||
    value.pendingMacroRetrospective !== (reasons.length > 0) || !Array.isArray(stages) || !Array.isArray(losses)) return false;
  const stageIds = new Set<string>();
  let closed = 0;
  for (const stage of stages) {
    if (!isPlainRecord(stage) || !id(stage.workspaceId) || stageIds.has(stage.workspaceId) || typeof stage.closed !== "boolean" ||
      !WORKING_CONTEXT_GOAL_KINDS.some(kind => kind === stage.goalKind) || !isNonnegative(stage.onlineMs) ||
      !isNonnegative(stage.detourOnlineMs) || stage.detourOnlineMs > stage.onlineMs || !isNonnegative(stage.movementOnlineMs) ||
      stage.movementOnlineMs > stage.onlineMs || !isNonnegative(stage.knownCommuteM) || !Array.isArray(stage.detourStarts) ||
      !stage.detourStarts.every(isNonnegative) || new Set(stage.detourStarts).size !== stage.detourStarts.length ||
      (stage.goal !== undefined && (typeof stage.goal !== "string" || stage.goal.trim().length === 0 || stage.goal.length > 120)) ||
      (stage.parentMilestoneId !== undefined && !id(stage.parentMilestoneId)) ||
      (stage.observedUpkeep !== undefined && typeof stage.observedUpkeep !== "boolean")) return false;
    stageIds.add(stage.workspaceId);
    if (stage.closed) closed++;
  }
  return lastRetrospectiveAtStageCount <= closed && (reaffirmedAtStageCount === undefined ||
    (lastReaffirmedAt !== undefined && integer(reaffirmedAtStageCount) && reaffirmedAtStageCount <= closed)) &&
    losses.every((loss: unknown) => isPlainRecord(loss) && id(loss.resource) && (loss.kind === "count" || loss.kind === "durability") &&
      isNonnegative(loss.consumed) && loss.consumed > 0);
}

function parseProjectRework(value: unknown): PersistedProjectRework | undefined {
  if (!isPlainRecord(value) || !Array.isArray(value.stages)) return undefined;
  const { parentWorkspaceId, completedMilestones, since } = value;
  if ((parentWorkspaceId === undefined) !== (completedMilestones === undefined) ||
    (parentWorkspaceId !== undefined && (typeof parentWorkspaceId !== "string" || !parentWorkspaceId.trim())) ||
    (completedMilestones !== undefined && (!isNonnegative(completedMilestones) || !Number.isSafeInteger(completedMilestones))) ||
    (since !== undefined && !isNonnegative(since))) return undefined;
  const stages = new Map<string, PersistedProjectRework["stages"][number]>();
  for (const entry of value.stages) {
    if (!isPlainRecord(entry)) continue;
    const { workspaceId, onlineMs, status } = entry;
    if (typeof workspaceId === "string" && workspaceId.trim() && isNonnegative(onlineMs) &&
      (status === "visited" || status === "resupply" || status === "completed")) {
      setBoundedRecent(stages, workspaceId, { workspaceId, onlineMs, status }, MAX_RECENT_CLOSED_STAGES);
    }
  }
  return { parentWorkspaceId, completedMilestones, since, stages: [...stages.values()] };
}

function parseDurableDepletions(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const history = new Map<string, DurableChange[]>();
  for (const entry of value) {
    if (!isPlainRecord(entry) || typeof entry.resource !== "string" || !entry.resource.trim() || !Array.isArray(entry.changes)) continue;
    const changes: DurableChange[] = [];
    for (const sample of entry.changes.slice(-MAX_DURABLE_CHANGES_PER_RESOURCE)) {
      if (!isPlainRecord(sample)) continue;
      const { from, at, delta, unitMaxDurability } = sample;
      if (!isNonnegative(from) || !isNonnegative(at) || from > at || from < (changes.at(-1)?.at ?? 0) ||
        typeof delta !== "number" || !Number.isSafeInteger(delta) || delta === 0 || (delta > 0 && !changes.length) ||
        (unitMaxDurability !== undefined && (!isNonnegative(unitMaxDurability) || !Number.isSafeInteger(unitMaxDurability)))) continue;
      changes.push({ from, at, delta, ...(unitMaxDurability !== undefined && { unitMaxDurability }) });
    }
    if (changes.length) setBoundedRecent(history, normalizeResourceKey(entry.resource), changes, MAX_TRACKED_DURABLE_DEPLETIONS);
  }
  return history.size ? [...history].map(([resource, changes]) => ({ resource, changes })) : undefined;
}

/** Validates and extracts persisted exploration ledger data from untrusted JSON. */
export function parseExplorationLedgerFile(raw: unknown): Pick<GoalProgressTrackerOptions,
  "initialVisitedSectors" | "initialSpaceOrigins" | "initialVisitedPositions" | "initialActiveStage" |
  "initialSpaceStagnation" | "initialRecentStageNeeds" | "initialRecentClosedStages" | "initialProjectRework" | "initialDurableDepletions" | "initialApproachLedger" | "initialRetrospectiveState"
> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  let initialVisitedSectors: Record<string, readonly string[]> | undefined;
  if (isPlainRecord(raw.spaces)) {
    const spaces: Record<string, readonly string[]> = {};
    for (const [space, entries] of Object.entries(raw.spaces)) {
      if (!Array.isArray(entries)) continue;
      const valid = entries.filter((item): item is string => typeof item === "string" && SECTOR_KEY_RE.test(item));
      if (valid.length > 0) spaces[space] = valid;
    }
    if (Object.keys(spaces).length > 0) initialVisitedSectors = spaces;
  }
  const spaceOrigins = isPlainRecord(raw.spaceOrigins)
    ? Object.entries(raw.spaceOrigins).flatMap(([space, pos]) =>
        space.trim() && isPosition(pos) ? [[space.trim().toLowerCase(), pos] as const] : []
      )
    : [];
  const visitedPositions = isPlainRecord(raw.visitedPositions)
    ? Object.entries(raw.visitedPositions).flatMap(([space, entries]) => {
        const positions = Array.isArray(entries) ? entries.filter(isPosition) : [];
        return positions.length ? [[space, positions] as const] : [];
      })
    : [];
  let initialActiveStage: PersistedActiveStageState | undefined;
  const stage = raw.activeStage;
  if (isPlainRecord(stage) && typeof stage.workspaceId === "string" && stage.workspaceId.trim().length > 0 &&
    stage.horizon !== "project" && typeof stage.startedAt === "number" && Number.isFinite(stage.startedAt) &&
    typeof stage.spaceStartedAt === "number" && Number.isFinite(stage.spaceStartedAt) &&
    typeof stage.runs === "number" && Number.isFinite(stage.runs) && stage.runs >= 0 &&
    typeof stage.movementExecutions === "number" && Number.isFinite(stage.movementExecutions) && stage.movementExecutions >= 0 &&
    typeof stage.movementOnlineMs === "number" && Number.isFinite(stage.movementOnlineMs) && stage.movementOnlineMs >= 0 &&
    isPlainRecord(stage.routes)) {
    const routes: Record<string, PersistedStageRoute> = {};
    for (const [spaceKey, r] of Object.entries(stage.routes).slice(0, MAX_STAGE_ROUTE_SPACES)) {
      if (!isPlainRecord(r) || !isPosition(r.origin) || !isPosition(r.last) || !isPosition(r.furthestPosition) ||
        typeof r.cumulativePathM !== "number" || !Number.isFinite(r.cumulativePathM) || r.cumulativePathM < 0 ||
        typeof r.knownCommuteM !== "number" || !Number.isFinite(r.knownCommuteM) || r.knownCommuteM < 0 ||
        typeof r.unvisitedPathM !== "number" || !Number.isFinite(r.unvisitedPathM) || r.unvisitedPathM < 0 ||
        typeof r.unvisitedSpanM !== "number" || !Number.isFinite(r.unvisitedSpanM) || r.unvisitedSpanM < 0 ||
        typeof r.netDisplacementM !== "number" || !Number.isFinite(r.netDisplacementM) || r.netDisplacementM < 0 ||
        typeof r.maxFrontierRadiusM !== "number" || !Number.isFinite(r.maxFrontierRadiusM) || r.maxFrontierRadiusM < 0 ||
        typeof r.lastSector !== "string" || !SECTOR_KEY_RE.test(r.lastSector) ||
        typeof r.revisitedSectors !== "number" || !Number.isFinite(r.revisitedSectors) || r.revisitedSectors < 0) {
        continue;
      }
      const sectorEntries = Array.isArray(r.sectorEntries)
        ? r.sectorEntries.filter((pair): pair is [string, number] =>
            Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && SECTOR_KEY_RE.test(pair[0]) &&
            typeof pair[1] === "number" && Number.isFinite(pair[1]) && pair[1] >= 1).slice(-MAX_PERSISTED_STAGE_SECTORS)
        : [];
      const unvisitedSectors = Array.isArray(r.unvisitedSectors)
        ? r.unvisitedSectors.filter((s): s is string => typeof s === "string" && SECTOR_KEY_RE.test(s)).slice(-MAX_PERSISTED_STAGE_SECTORS)
        : [];
      const priorVisitedSectors = Array.isArray(r.priorVisitedSectors)
        ? r.priorVisitedSectors.filter((s): s is string => typeof s === "string" && SECTOR_KEY_RE.test(s)).slice(-MAX_PERSISTED_STAGE_SECTORS)
        : [];
      const unvisitedHorizontalSectors = Array.isArray(r.unvisitedHorizontalSectors)
        ? r.unvisitedHorizontalSectors.filter((s): s is string => typeof s === "string" && HORIZONTAL_SECTOR_KEY_RE.test(s)).slice(-MAX_PERSISTED_STAGE_SECTORS)
        : undefined;
      const priorHorizontalSectors = Array.isArray(r.priorHorizontalSectors)
        ? r.priorHorizontalSectors.filter((s): s is string => typeof s === "string" && HORIZONTAL_SECTOR_KEY_RE.test(s)).slice(-MAX_PERSISTED_STAGE_SECTORS)
        : undefined;
      const horizontalPathM = typeof r.horizontalPathM === "number" && Number.isFinite(r.horizontalPathM) && r.horizontalPathM >= 0
        ? r.horizontalPathM
        : undefined;
      const exitedSubcells = Array.isArray(r.exitedSubcells)
        ? r.exitedSubcells.filter((s): s is string => typeof s === "string" && SECTOR_KEY_RE.test(s)).slice(-MAX_PERSISTED_SUBCELLS)
        : undefined;
      const recentVisitedPositions = Array.isArray(r.recentVisitedPositions)
        ? r.recentVisitedPositions
            .filter((p): p is Position => isPosition(p) && p.every(Number.isInteger))
            .slice(-MAX_PERSISTED_VISITED_POSITIONS)
            .map(([x, y, z]) => [x, y, z] as const)
        : undefined;
      routes[spaceKey.trim().toLowerCase()] = {
        origin: [r.origin[0], r.origin[1], r.origin[2]],
        last: [r.last[0], r.last[1], r.last[2]],
        cumulativePathM: r.cumulativePathM,
        ...(horizontalPathM !== undefined && { horizontalPathM }),
        knownCommuteM: r.knownCommuteM,
        unvisitedPathM: r.unvisitedPathM,
        ...(isPosition(r.firstUnvisitedOrigin) && { firstUnvisitedOrigin: [r.firstUnvisitedOrigin[0], r.firstUnvisitedOrigin[1], r.firstUnvisitedOrigin[2]] }),
        unvisitedSpanM: r.unvisitedSpanM,
        ...(isPosition(r.furthestUnvisitedPosition) && { furthestUnvisitedPosition: [r.furthestUnvisitedPosition[0], r.furthestUnvisitedPosition[1], r.furthestUnvisitedPosition[2]] }),
        netDisplacementM: r.netDisplacementM,
        maxFrontierRadiusM: r.maxFrontierRadiusM,
        furthestPosition: [r.furthestPosition[0], r.furthestPosition[1], r.furthestPosition[2]],
        lastSector: r.lastSector,
        revisitedSectors: r.revisitedSectors,
        sectorEntries,
        unvisitedSectors,
        priorVisitedSectors,
        ...(unvisitedHorizontalSectors !== undefined && { unvisitedHorizontalSectors }),
        ...(priorHorizontalSectors !== undefined && { priorHorizontalSectors }),
        ...(exitedSubcells?.length && { exitedSubcells }),
        ...(typeof r.lastSubcell === "string" && SECTOR_KEY_RE.test(r.lastSubcell) && { lastSubcell: r.lastSubcell }),
        ...(recentVisitedPositions?.length && { recentVisitedPositions }),
      };
    }
    initialActiveStage = {
      workspaceId: stage.workspaceId,
      ...(stage.horizon === "stage" && { horizon: "stage" }),
      startedAt: stage.startedAt,
      spaceStartedAt: stage.spaceStartedAt,
      runs: Math.trunc(stage.runs),
      movementExecutions: Math.trunc(stage.movementExecutions),
      movementOnlineMs: stage.movementOnlineMs,
      ...(typeof stage.latestSpace === "string" && stage.latestSpace.trim().length > 0 && { latestSpace: stage.latestSpace.trim() }),
      ...(stage.explored === true && { explored: true }),
      routes,
    };
  }
  const spaceStagnation = new Map<string, PersistedSpaceStagnation>();
  if (isPlainRecord(raw.spaceStagnation)) {
    for (const [space, entry] of Object.entries(raw.spaceStagnation)) {
      const key = space.trim().toLowerCase();
      if (!key || !isPlainRecord(entry)) continue;
      const { zeroNewSectorStages, cumulativeKnownPathM } = entry;
      if (typeof zeroNewSectorStages !== "number" || !Number.isInteger(zeroNewSectorStages) || zeroNewSectorStages < 1 ||
        typeof cumulativeKnownPathM !== "number" || !Number.isFinite(cumulativeKnownPathM) || cumulativeKnownPathM < 0) continue;
      setBoundedRecent(spaceStagnation, key, { zeroNewSectorStages, cumulativeKnownPathM }, MAX_TRACKED_SPACES);
    }
  }
  const recentStageNeeds = new Map<string, PersistedStageNeeds>();
  if (Array.isArray(raw.recentStageNeeds)) {
    for (const entry of raw.recentStageNeeds) {
      if (!isPlainRecord(entry) || typeof entry.workspaceId !== "string" || !entry.workspaceId.trim() || !Array.isArray(entry.needs)) continue;
      const needs = entry.needs.flatMap((need: unknown): WorkingContextNeed[] => {
        if (!isPlainRecord(need)) return [];
        const { resource, quantity, note } = need;
        if (typeof resource !== "string" || !resource.trim() || typeof quantity !== "number" ||
          !Number.isFinite(quantity) || quantity <= 0 || (note !== undefined && typeof note !== "string")) return [];
        return [{ resource, quantity, ...(note !== undefined && { note }) }];
      });
      if (needs.length || !entry.needs.length) {
        setBoundedRecent(recentStageNeeds, entry.workspaceId, { workspaceId: entry.workspaceId, needs }, MAX_RECENT_STAGE_NEEDS);
      }
    }
  }
  const recentClosedStages = new Map<string, PersistedClosedStage>();
  if (Array.isArray(raw.recentClosedStages)) {
    for (const entry of raw.recentClosedStages) {
      if (!isPlainRecord(entry)) continue;
      const { workspaceId, onlineMs } = entry;
      if (typeof workspaceId !== "string" || !workspaceId.trim() ||
        typeof onlineMs !== "number" || !Number.isFinite(onlineMs) || onlineMs < 0) continue;
      const goalKind = WORKING_CONTEXT_GOAL_KINDS.find(kind => kind === entry.goalKind);
      if (entry.goalKind !== undefined && goalKind === undefined) continue;
      setBoundedRecent(recentClosedStages, workspaceId, { workspaceId, onlineMs, ...(goalKind && { goalKind }) }, MAX_RECENT_CLOSED_STAGES);
    }
  }
  const initialProjectRework = parseProjectRework(raw.projectRework);
  const rawApproachLedger = isApproachLedgerState(raw.approachLedger)
    ? raw.approachLedger
    : undefined;
  const initialApproachLedger =
    rawApproachLedger === undefined
      ? undefined
      : (() => {
          const filteredReasons =
            rawApproachLedger.pendingMacroRetrospectiveReasons.filter(
              isMacroRetrospectiveReason
            );
          return filteredReasons.length ===
            rawApproachLedger.pendingMacroRetrospectiveReasons.length
            ? rawApproachLedger
            : {
                ...rawApproachLedger,
                pendingMacroRetrospective: filteredReasons.length > 0,
                pendingMacroRetrospectiveReasons: filteredReasons,
              };
        })();
  const initialDurableDepletions = parseDurableDepletions(raw.durableDepletions);
  const initialRetrospectiveState = parseRetrospectiveCoordinatorState(raw.retrospectiveState);
  if (!initialVisitedSectors && !spaceOrigins.length && !visitedPositions.length && !initialActiveStage &&
    !spaceStagnation.size && !recentStageNeeds.size && !recentClosedStages.size && !initialProjectRework && !initialDurableDepletions && !initialApproachLedger && !initialRetrospectiveState) {
    return undefined;
  }
  return {
    ...(initialVisitedSectors && { initialVisitedSectors }),
    ...(spaceOrigins.length > 0 && { initialSpaceOrigins: Object.fromEntries(spaceOrigins) }),
    ...(visitedPositions.length > 0 && { initialVisitedPositions: Object.fromEntries(visitedPositions) }),
    ...(initialActiveStage && { initialActiveStage }),
    ...(spaceStagnation.size > 0 && { initialSpaceStagnation: Object.fromEntries(spaceStagnation) }),
    ...(recentStageNeeds.size > 0 && { initialRecentStageNeeds: [...recentStageNeeds.values()] }),
    ...(recentClosedStages.size > 0 && { initialRecentClosedStages: [...recentClosedStages.values()] }),
    ...(initialProjectRework && { initialProjectRework }),
    ...(initialApproachLedger && { initialApproachLedger }),
    ...(initialDurableDepletions && { initialDurableDepletions }),
    ...(initialRetrospectiveState && { initialRetrospectiveState }),
  };
}

type DiscontinuityKind = "offline" | "space_return";

const FRONTIER_OCTANTS = ["-Z", "+X/-Z", "+X", "+X/+Z", "+Z", "-X/+Z", "-X", "-X/-Z"] as const;
const MIN_FRONTIER_OCTANT_RADIUS_M = 16;
const ORIGIN_OUTLIER_MIN_HORIZONTAL_SECTORS = 3;
const ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV = 2;

function parseHorizontalSector(key: string): readonly [number, number] | undefined {
  const comma = key.indexOf(",");
  if (comma <= 0) return undefined;
  const sx = Number(key.slice(0, comma));
  const sz = Number(key.slice(comma + 1));
  return Number.isFinite(sx) && Number.isFinite(sz) ? [sx, sz] : undefined;
}

/**
 * Self-heals a space whose recorded origin sits in a lone isolated horizontal
 * sector (zero other visited horizontal sectors within Chebyshev distance 2)
 * while the remaining sectors contain a connected explored cluster — the exact
 * signature of a single-sample cross-space coordinate leak during transition.
 */
function healIsolatedSpaceOrigin(
  origin: Position | undefined,
  visitedSectors: Set<string> | undefined,
  horizontalSectors: Set<string> | undefined,
  visitedPositions: Map<string, Position> | undefined,
): Position | undefined {
  if (
    origin === undefined ||
    horizontalSectors === undefined ||
    horizontalSectors.size < ORIGIN_OUTLIER_MIN_HORIZONTAL_SECTORS
  ) {
    return undefined;
  }
  const oxs = Math.floor(origin[0] / 16);
  const ozs = Math.floor(origin[2] / 16);
  const originHorizKey = `${oxs},${ozs}`;
  const others: Array<{ readonly key: string; readonly sx: number; readonly sz: number }> = [];
  for (const key of horizontalSectors) {
    if (key === originHorizKey) continue;
    const coords = parseHorizontalSector(key);
    if (coords === undefined) continue;
    if (Math.max(Math.abs(coords[0] - oxs), Math.abs(coords[1] - ozs)) <= ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV) {
      return undefined;
    }
    others.push({ key, sx: coords[0], sz: coords[1] });
  }
  if (others.length < 2) return undefined;
  const otherKeys = new Set(others.map(entry => entry.key));
  const clusteredKeys = new Set<string>();
  for (const { key, sx, sz } of others) {
    let hasNeighbor = false;
    for (let dx = -ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV; dx <= ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV && !hasNeighbor; dx += 1) {
      for (let dz = -ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV; dz <= ORIGIN_OUTLIER_NEIGHBOR_CHEBYSHEV; dz += 1) {
        if (dx === 0 && dz === 0) continue;
        if (otherKeys.has(`${sx + dx},${sz + dz}`)) {
          hasNeighbor = true;
          break;
        }
      }
    }
    if (hasNeighbor) clusteredKeys.add(key);
  }
  if (clusteredKeys.size === 0) return undefined;
  let replacementSector: string | undefined;
  let replacementHorizKey: string | undefined;
  if (visitedSectors !== undefined) {
    for (const sector of visitedSectors) {
      const horizKey = horizontalSectorFromKey(sector);
      if (clusteredKeys.has(horizKey)) {
        replacementSector = sector;
        replacementHorizKey = horizKey;
        break;
      }
    }
  }
  let replacementOrigin: Position | undefined;
  if (replacementHorizKey !== undefined && visitedPositions !== undefined) {
    for (const pos of visitedPositions.values()) {
      if (`${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}` === replacementHorizKey) {
        replacementOrigin = [Math.floor(pos[0]), Math.floor(pos[1]), Math.floor(pos[2])];
        break;
      }
    }
  }
  if (replacementOrigin === undefined && replacementSector !== undefined) {
    replacementOrigin = parseSectorCenter(replacementSector);
  }
  if (replacementOrigin === undefined && visitedPositions !== undefined) {
    for (const pos of visitedPositions.values()) {
      if (clusteredKeys.has(`${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`)) {
        replacementOrigin = [Math.floor(pos[0]), Math.floor(pos[1]), Math.floor(pos[2])];
        break;
      }
    }
  }
  if (replacementOrigin === undefined) return undefined;
  horizontalSectors.delete(originHorizKey);
  if (visitedSectors !== undefined) {
    for (const sector of [...visitedSectors]) {
      if (horizontalSectorFromKey(sector) === originHorizKey) {
        visitedSectors.delete(sector);
      }
    }
  }
  if (visitedPositions !== undefined) {
    for (const [key, pos] of [...visitedPositions]) {
      if (`${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}` === originHorizKey) {
        visitedPositions.delete(key);
      }
    }
  }
  return replacementOrigin;
}

function parseSectorCenter(sector: string): Position | undefined {
  const parts = sector.split(",");
  if (parts.length !== 3) return undefined;
  const sx = Number(parts[0]);
  const sy = Number(parts[1]);
  const sz = Number(parts[2]);
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)) return undefined;
  return [sx * 16 + 8, sy * 8 + 4, sz * 16 + 8];
}

function computeSpaceFrontierEnvelope(
  space: string,
  visitedSectors: ReadonlySet<string> | undefined,
  horizontalSectors: ReadonlySet<string> | undefined,
  visitedPositions: ReadonlyMap<string, Position> | undefined,
  explicitOrigin: Position | undefined,
  currentRoute: StageTrajectory | undefined,
): WorkspaceSpaceFrontierEnvelope | undefined {
  const totalHorizontalSectors = horizontalSectors?.size ?? 0;
  if (totalHorizontalSectors < 2) return undefined;
  const firstVisited = visitedPositions?.values().next().value as Position | undefined;
  const firstSector = visitedSectors?.values().next().value as string | undefined;
  const origin = explicitOrigin ?? firstVisited ?? (firstSector ? parseSectorCenter(firstSector) : undefined);
  if (origin === undefined) return undefined;
  const [ox, oy, oz] = origin;

  let maxRadiusM = 0;
  const octants = new Map<number, { maxRadiusM: number; furthestPosition: Position }>();
  const consider = (pos: Position) => {
    const dx = pos[0] - ox;
    const dz = pos[2] - oz;
    const h = Math.hypot(dx, dz);
    if (h > maxRadiusM) maxRadiusM = h;
    if (h < MIN_FRONTIER_OCTANT_RADIUS_M) return;
    const index = Math.round((Math.atan2(dx, -dz) * 4) / Math.PI + 8) % 8;
    const prev = octants.get(index);
    if (prev === undefined || h > prev.maxRadiusM) {
      octants.set(index, { maxRadiusM: h, furthestPosition: pos });
    }
  };

  const exactHorizSectors = new Set<string>();
  const addExact = (pos: Position | undefined) => {
    if (pos === undefined) return;
    exactHorizSectors.add(`${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`);
    consider(pos);
  };
  for (const pos of visitedPositions?.values() ?? []) {
    addExact(pos);
  }
  addExact(currentRoute?.furthestPosition);
  addExact(currentRoute?.furthestUnvisitedPosition);
  for (const sector of visitedSectors ?? []) {
    const parts = sector.split(",");
    if (parts.length !== 3) continue;
    if (exactHorizSectors.has(`${parts[0]},${parts[2]}`)) continue;
    const center = parseSectorCenter(sector);
    if (center !== undefined) consider(center);
  }

  const bearings: WorkspaceSpaceFrontierBearing[] = [...octants.entries()]
    .sort((a, b) => b[1].maxRadiusM - a[1].maxRadiusM || a[0] - b[0])
    .map(([index, entry]) => ({
      octant: FRONTIER_OCTANTS[index]!,
      maxRadiusM: Math.round(entry.maxRadiusM),
      furthestPosition: [
        Math.round(entry.furthestPosition[0]),
        Math.round(entry.furthestPosition[1]),
        Math.round(entry.furthestPosition[2]),
      ],
    }));

  return {
    space,
    origin: [Math.round(ox), Math.round(oy), Math.round(oz)],
    totalHorizontalSectors,
    maxRadiusM: Math.round(maxRadiusM),
    bearings,
  };
}

interface StageTrajectory {
  origin: Position;
  last: Position;
  cumulativePathM: number;
  horizontalPathM: number;
  knownCommuteM: number;
  unvisitedPathM: number;
  firstUnvisitedOrigin?: Position;
  unvisitedSpanM: number;
  furthestUnvisitedPosition?: Position;
  netDisplacementM: number;
  maxFrontierRadiusM: number;
  furthestPosition: Position;
  lastSector: string;
  sectorEntries: Map<string, number>;
  revisitedSectors: number;
  unvisitedSectors: Set<string>;
  priorVisitedSectors: Set<string>;
  unvisitedHorizontalSectors: Set<string>;
  priorHorizontalSectors: Set<string>;
  lastSubcell: string;
  currentSubcellPathM: number;
  exitedSubcells: Set<string>;
  pendingDiscontinuity?: DiscontinuityKind;
}

function toRouteLedgerFacts(r: StageTrajectory): WorkspaceRouteLedgerFacts {
  const hasHorizontalSplit =
    r.unvisitedHorizontalSectors.size !== r.unvisitedSectors.size ||
    r.priorHorizontalSectors.size !== r.priorVisitedSectors.size;
  return {
    cumulativePathM: r.cumulativePathM, netDisplacementM: r.netDisplacementM,
    maxFrontierRadiusM: r.maxFrontierRadiusM, furthestPosition: r.furthestPosition,
    revisitedSectors: r.revisitedSectors,
    ...(r.unvisitedSectors.size + r.priorVisitedSectors.size > 0 && {
      unvisitedSectors: r.unvisitedSectors.size,
      priorVisitedSectors: r.priorVisitedSectors.size,
      ...(hasHorizontalSplit && {
        unvisitedHorizontalSectors: r.unvisitedHorizontalSectors.size,
        priorHorizontalSectors: r.priorHorizontalSectors.size,
      }),
      knownCommuteM: r.knownCommuteM,
      unvisitedPathM: r.unvisitedPathM,
      unvisitedSpanM: r.unvisitedSpanM,
      ...(r.furthestUnvisitedPosition && { furthestUnvisitedPosition: r.furthestUnvisitedPosition }),
    }),
  };
}

function qualifiesKnownRoute(route: StageTrajectory) {
  return route.horizontalPathM >= MIN_SPACE_ROUTE_M &&
    route.unvisitedHorizontalSectors.size === 0 &&
    route.priorHorizontalSectors.size > 0;
}

function isVerticalShaftProgress(route: StageTrajectory) {
  return route.unvisitedHorizontalSectors.size === 0 &&
    route.unvisitedSectors.size > 0 &&
    route.horizontalPathM < MIN_SPACE_ROUTE_M;
}

function hasDistinctHorizontalSets(route: StageTrajectory): boolean {
  const derivedUnvisited = new Set([...route.unvisitedSectors].map(horizontalSectorFromKey));
  const derivedPrior = new Set([...route.priorVisitedSectors].map(horizontalSectorFromKey));
  return derivedUnvisited.size !== route.unvisitedHorizontalSectors.size ||
    derivedPrior.size !== route.priorHorizontalSectors.size ||
    [...route.unvisitedHorizontalSectors].some(k => !derivedUnvisited.has(k)) ||
    [...route.priorHorizontalSectors].some(k => !derivedPrior.has(k));
}

function sectorKey(x: number, y: number, z: number): string {
  const sx = Math.floor(x / 16);
  const band = Math.floor(y / SECTOR_VERTICAL_BAND_M);
  const sz = Math.floor(z / 16);
  return band === 0 ? `${sx},${sz}` : `${sx},${band},${sz}`;
}

function subcellKey(x: number, y: number, z: number): string {
  const sx = Math.floor(x / SUBCELL_SIZE_M);
  const band = Math.floor(y / SUBCELL_VERTICAL_BAND_M);
  const sz = Math.floor(z / SUBCELL_SIZE_M);
  return band === 0 ? `${sx},${sz}` : `${sx},${band},${sz}`;
}

function observePosition(
  route: StageTrajectory | undefined,
  position: Position,
  spaceVisited?: Set<string>,
  spaceHorizontalVisited?: Set<string>,
  onSectorAdded?: (addedHorizontal: boolean) => void,
  discontinuity?: DiscontinuityKind,
  onRouteChanged?: () => void,
  elapsedMs?: number
): StageTrajectory {
  const [x, y, z] = position;
  const sector = sectorKey(x, y, z);
  const horizSector = `${Math.floor(x / 16)},${Math.floor(z / 16)}`;
  const subcell = subcellKey(x, y, z);
  const classifyVisitedKey = (
    key: string,
    spaceSet: Set<string> | undefined,
    unvisited: Set<string>,
    priorVisited: Set<string>
  ): { inUnvisited: boolean; addedNew: boolean } => {
    if (!spaceSet) return { inUnvisited: true, addedNew: false };
    if (unvisited.has(key)) return { inUnvisited: true, addedNew: false };
    if (priorVisited.has(key)) return { inUnvisited: false, addedNew: false };
    if (spaceSet.has(key)) {
      recordBoundedSet(priorVisited, key, MAX_STAGE_SECTORS);
      return { inUnvisited: false, addedNew: false };
    }
    recordBoundedSet(unvisited, key, MAX_STAGE_SECTORS);
    return { inUnvisited: true, addedNew: recordVisitedSector(spaceSet, key) };
  };
  const classifyHorizontal = (unvisited: Set<string>, priorVisited: Set<string>) =>
    classifyVisitedKey(horizSector, spaceHorizontalVisited, unvisited, priorVisited);
  const classifySector = (unvisited: Set<string>, priorVisited: Set<string>, addedHorizontal: boolean): boolean => {
    const classified = classifyVisitedKey(sector, spaceVisited, unvisited, priorVisited);
    if (classified.addedNew || addedHorizontal) onSectorAdded?.(addedHorizontal);
    return classified.inUnvisited;
  };
  if (!route) {
    const unvisitedSectors = new Set<string>();
    const priorVisitedSectors = new Set<string>();
    const unvisitedHorizontalSectors = new Set<string>();
    const priorHorizontalSectors = new Set<string>();
    const horiz = classifyHorizontal(unvisitedHorizontalSectors, priorHorizontalSectors);
    const inUnvisited = classifySector(unvisitedSectors, priorVisitedSectors, horiz.addedNew);
    onRouteChanged?.();
    return {
      origin: position,
      last: position,
      cumulativePathM: 0,
      horizontalPathM: 0,
      knownCommuteM: 0,
      unvisitedPathM: 0,
      ...(inUnvisited ? { firstUnvisitedOrigin: position, furthestUnvisitedPosition: position } : {}),
      unvisitedSpanM: 0,
      netDisplacementM: 0,
      maxFrontierRadiusM: 0,
      furthestPosition: position,
      lastSector: sector,
      sectorEntries: new Map([[sector, 1]]),
      revisitedSectors: 0,
      unvisitedSectors,
      priorVisitedSectors,
      unvisitedHorizontalSectors,
      priorHorizontalSectors,
      lastSubcell: subcell,
      currentSubcellPathM: 0,
      exitedSubcells: new Set<string>(),
    };
  }
  const gap = discontinuity ?? route.pendingDiscontinuity;
  route.pendingDiscontinuity = undefined;
  const prevLast = route.last;
  const prevHorizSector = `${Math.floor(prevLast[0] / 16)},${Math.floor(prevLast[2] / 16)}`;
  const hadZeroHorizontal = route.unvisitedHorizontalSectors.size === 0;
  const horiz = classifyHorizontal(route.unvisitedHorizontalSectors, route.priorHorizontalSectors);
  const inUnvisited = classifySector(route.unvisitedSectors, route.priorVisitedSectors, horiz.addedNew);
  const enteredFirstHorizontalAfterVertical = hadZeroHorizontal && horiz.inUnvisited && route.unvisitedSectors.size > 1;
  if (enteredFirstHorizontalAfterVertical) {
    route.unvisitedSpanM = 0;
    route.firstUnvisitedOrigin = undefined;
  }
  const step = Math.hypot(x - prevLast[0], y - prevLast[1], z - prevLast[2]);
  if (gap !== undefined) {
    // Never attribute offline relocations or cross-space jumps as walked path or frontier span.
    const activeUnvisited = route.unvisitedHorizontalSectors.size > 0 ? horiz.inUnvisited : inUnvisited;
    route.firstUnvisitedOrigin = activeUnvisited ? position : undefined;
    const distFromOrigin = Math.hypot(x - route.origin[0], y - route.origin[1], z - route.origin[2]);
    const jumpedBeyondWalkedSpan = gap === "space_return" && distFromOrigin > route.maxFrontierRadiusM + SUBCELL_SIZE_M;
    if (((gap === "offline" && step > SUBCELL_SIZE_M) || jumpedBeyondWalkedSpan)) {
      route.origin = position;
    }
    if (route.unvisitedSpanM === 0) {
      route.furthestUnvisitedPosition = activeUnvisited ? position : (enteredFirstHorizontalAfterVertical ? position : route.furthestUnvisitedPosition);
    }
    if (subcell !== route.lastSubcell) {
      recordBoundedSet(route.exitedSubcells, route.lastSubcell, MAX_STAGE_SUBCELLS);
      route.lastSubcell = subcell;
      route.currentSubcellPathM = 0;
    }
    route.last = position;
    route.netDisplacementM = Math.hypot(x - route.origin[0], y - route.origin[1], z - route.origin[2]);
    if (sector !== route.lastSector) {
      const entries = incrementBoundedCounter(route.sectorEntries, sector, MAX_STAGE_SECTORS);
      if (entries === 1) route.revisitedSectors++;
      route.lastSector = sector;
    }
    onRouteChanged?.();
    return route;
  }
  const horizStep = Math.hypot(x - prevLast[0], z - prevLast[2]);
  const plausibleWalk =
    elapsedMs === undefined ||
    (elapsedMs > 0 && horizStep / (elapsedMs / 1000) <= MAX_INTERPOLATED_TRAVEL_SPEED_MPS);
  if (horizStep >= 16 && horizStep <= MAX_INTERPOLATED_HORIZONTAL_STEP_M && plausibleWalk) {
    const steps = Math.min(32, Math.ceil(horizStep / 8));
    let addedIntermediateHorizontal = false;
    let addedIntermediateSector = false;
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps;
      const midX = prevLast[0] + (x - prevLast[0]) * t;
      const midY = prevLast[1] + (y - prevLast[1]) * t;
      const midZ = prevLast[2] + (z - prevLast[2]) * t;
      const midHorizKey = `${Math.floor(midX / 16)},${Math.floor(midZ / 16)}`;
      if (midHorizKey !== prevHorizSector && midHorizKey !== horizSector) {
        if (classifyVisitedKey(midHorizKey, spaceHorizontalVisited, route.unvisitedHorizontalSectors, route.priorHorizontalSectors).addedNew) {
          addedIntermediateHorizontal = true;
        }
      }
      const midSector = sectorKey(midX, midY, midZ);
      if (midSector !== route.lastSector && midSector !== sector) {
        if (classifyVisitedKey(midSector, spaceVisited, route.unvisitedSectors, route.priorVisitedSectors).addedNew) {
          addedIntermediateSector = true;
        }
      }
    }
    if (addedIntermediateSector || addedIntermediateHorizontal) {
      onSectorAdded?.(addedIntermediateHorizontal);
    }
  }
  if (step >= 0.5) {
    route.cumulativePathM += step;
    route.horizontalPathM += Math.hypot(x - prevLast[0], z - prevLast[2]);
    const subcellChanged = subcell !== route.lastSubcell;
    const reenteredSubcell = route.exitedSubcells.has(subcell);
    if (subcellChanged) {
      recordBoundedSet(route.exitedSubcells, route.lastSubcell, MAX_STAGE_SUBCELLS);
      const samples = Math.min(MAX_MIDPOINT_SUBCELL_SAMPLES, Math.floor(step / SUBCELL_SIZE_M));
      for (let i = 1; i < samples; i += 1) {
        const t = i / samples;
        const midCell = subcellKey(
          prevLast[0] + (x - prevLast[0]) * t,
          prevLast[1] + (y - prevLast[1]) * t,
          prevLast[2] + (z - prevLast[2]) * t,
        );
        if (midCell !== subcell) recordBoundedSet(route.exitedSubcells, midCell, MAX_STAGE_SUBCELLS);
      }
      route.lastSubcell = subcell;
      route.currentSubcellPathM = 0;
    }
    if (inUnvisited && !reenteredSubcell) {
      const freshAllowance = subcellChanged ? step : Math.max(0, Math.min(step, SUBCELL_FRESH_ALLOWANCE_M - route.currentSubcellPathM));
      route.unvisitedPathM += freshAllowance;
      route.knownCommuteM += step - freshAllowance;
      if (!subcellChanged) route.currentSubcellPathM += step;
    } else {
      route.knownCommuteM += step;
    }
    route.last = position;
    onRouteChanged?.();
  }
  const trackUnvisited = route.unvisitedHorizontalSectors.size > 0 ? horiz.inUnvisited : inUnvisited;
  if (trackUnvisited && (horiz.inUnvisited || horizSector === prevHorizSector)) {
    if (!route.firstUnvisitedOrigin) {
      route.firstUnvisitedOrigin = prevLast;
      if (route.unvisitedSpanM === 0) route.furthestUnvisitedPosition = position;
    }
    const span = Math.hypot(
      x - route.firstUnvisitedOrigin[0],
      y - route.firstUnvisitedOrigin[1],
      z - route.firstUnvisitedOrigin[2]
    );
    if (span > route.unvisitedSpanM) {
      route.unvisitedSpanM = span;
      route.furthestUnvisitedPosition = position;
    }
  } else {
    route.firstUnvisitedOrigin = trackUnvisited ? position : undefined;
  }
  route.netDisplacementM = Math.hypot(x - route.origin[0], y - route.origin[1], z - route.origin[2]);
  if (route.netDisplacementM > route.maxFrontierRadiusM) {
    route.maxFrontierRadiusM = route.netDisplacementM;
    route.furthestPosition = position;
  }
  if (sector !== route.lastSector) {
    const entries = incrementBoundedCounter(route.sectorEntries, sector, MAX_STAGE_SECTORS);
    if (entries === 1) route.revisitedSectors++;
    route.lastSector = sector;
  }
  return route;
}

interface ProjectMilestoneFacts {
  readonly stagesCompletedSinceMilestoneProgress?: number;
  readonly pendingProjectMilestones?: number;
}

export interface GoalProgressSnapshot extends ProjectMilestoneFacts {
  readonly workspaceId: string;
  readonly runsSinceLastProgress: number;
  readonly methodRevisionsSinceProgress?: number;
  readonly setbacksSinceProgress?: number;
  readonly lastSetbackSummary?: string;
  readonly recentActionCounts?: ReadonlyArray<{
    readonly action: string;
    readonly count: number;
  }>;
  readonly onlineMsSinceLastProgress?: number;
  readonly blockedCount: number;
  readonly pendingCount: number;
  readonly detourOnlineMs?: number;
  readonly runsInDetour: number;
  readonly staleSummaryLag: number;
  readonly activeStageRuns: number;
  readonly recentUnfinishedSwitches: number;
  readonly switchWindowRuns: number;
  readonly activelyExpandingFrontier?: boolean;
  readonly unvisitedHorizontalSectors?: number;
}

export interface MarkStagesClosedOptions {
  readonly at?: number;
  readonly offlineIntervals?: readonly OfflineTimeInterval[];
  readonly pausedIntervals?: readonly OfflineTimeInterval[];
}

export interface GoalProgressTracker {
  observeWorld(observation: GoalProgressWorldObservation): void;
  recordRun(observation: GoalProgressRunObservation): void;
  /**
   * Synchronizes out-of-band stage closures (e.g. auto-archived suspended stages
   * or persisted closed workspaces on startup) into the approach expenditure
   * ledger. Returns the number of newly closed ledger entries.
   */
  markStagesClosed(
    workspaceIds: readonly string[],
    options?: MarkStagesClosedOptions,
  ): number;
  recordAction(action: string): void;
  recordExecution(event: {
    readonly actions: readonly string[];
    readonly startedAt?: number;
    readonly endedAt?: number;
    readonly status: "completed" | "failed" | "cancelled";
    readonly offlineIntervals?: readonly OfflineTimeInterval[];
    readonly pausedIntervals?: readonly OfflineTimeInterval[];
  }): void;
  snapshot(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): GoalProgressSnapshot | undefined;
  runtimeFacts(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[],
    pausedIntervals?: readonly OfflineTimeInterval[]
  ): (Partial<WorkspaceRuntimeFacts> & ProjectMilestoneFacts) | undefined;
  /** Includes the open child's observed visit. With no time argument the last observation bounds the fact. */
  readApproachLedger(now?: number, offlineIntervals?: readonly OfflineTimeInterval[],
    pausedIntervals?: readonly OfflineTimeInterval[]): ApproachExpenditureLedgerFact | undefined;
  recordSetback(detail?: { readonly space?: string; readonly summary?: string }): void;
  /** Records scheduled idle wait (positive on schedule, negative on early-replacement clamp) against the active approach. */
  recordIdleWait(deltaMs: number): void;
  /** Returns true when the project retrospective handles the affect event. */
  noteAffectMilestoneStalled(): boolean;
  peekMacroRetrospective(now?: number, offlineIntervals?: readonly OfflineTimeInterval[],
    pausedIntervals?: readonly OfflineTimeInterval[]): MacroRetrospective | undefined;
  /** Claims the pending review. Restore its reasons and cooldown if the run cannot start. */
  consumeMacroRetrospective(now?: number, offlineIntervals?: readonly OfflineTimeInterval[],
    pausedIntervals?: readonly OfflineTimeInterval[]): (MacroRetrospective & { readonly restore: () => void }) | undefined;
  /**
   * Advances the active approach's retrospective stage/duration/setback baseline
   * when an adapter checkpoint proposal is consumed without any pending built-in
   * cognitive reason, returning a rollback callback for deferred runs.
   */
  markMacroRetrospectiveConsumed(
    now?: number,
    offlineIntervals?: readonly OfflineTimeInterval[],
    pausedIntervals?: readonly OfflineTimeInterval[]
  ): { readonly restore: () => void } | undefined;
  signal(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): ContextSignal | undefined;
  consumeEscalation(): boolean;
  /**
   * Claims the pending stage-boundary planning escalation. Independent of
   * stagnation escalation: it never clears `consumeEscalation`'s pending flag.
   */
  consumePlanningEscalation(): boolean;
  /** Returns recent observed and interpolated integer cells, most recent last, in the requested or active space. */
  readVisitedPositions(space?: string): ReadonlyArray<Position>;
  exportVisitedSectors(): Record<string, string[]>;
  exportExplorationLedger(updatedAt: number): ExplorationLedgerFile;
  consumeVisitedDirty(options?: {
    readonly force?: boolean;
    readonly now?: number;
    readonly minStageIntervalMs?: number;
  }): boolean;
  reset(): void;
}

const DEFAULT_STAGNATION_RUNS = 100;
const DEFAULT_DETOUR_RUNS = 25;
const DEFAULT_ALL_BLOCKED_RUNS = 8;
const DEFAULT_SIGNAL_COOLDOWN_RUNS = 30;
const DEFAULT_ESCALATION_COOLDOWN_RUNS = 30;
const DEFAULT_SWITCH_WINDOW_RUNS = 60;
const DEFAULT_THRASHING_SWITCHES = 3;
const DEFAULT_STAGNATION_ONLINE_MS = 15 * 60_000;
const DEFAULT_STAGNATION_TIME_MIN_RUNS = 20;
const DEFAULT_MACRO_RETRO_MIN_ONLINE_MS = 45 * 60_000;
const DEFAULT_MACRO_RETRO_COOLDOWN_ONLINE_MS = 45 * 60_000;
const DEFAULT_MACRO_RETRO_STAGE_STALLED_MS = 35 * 60_000;
const DEFAULT_MACRO_RETRO_STAGE_COMMITMENT_MS = 15 * 60_000;
const DEFAULT_MACRO_RETRO_RECENT_PROGRESS_MS = 10 * 60_000;
const ACTIVE_FRONTIER_EXPANSION_WINDOW_MS = 5 * 60_000;
const ACTIVE_FRONTIER_EXPANSION_MAX_RUNS = 6;
const MAX_INTERPOLATED_TRAVEL_SPEED_MPS = 12;
const MAX_INTERPOLATED_HORIZONTAL_STEP_M = 256;
const MOVEMENT_ACTION_RE = /(?:^|[._/-])(?:travel_to|walk_waypoints|move(?:[._-]?step|[._-]?to)?|approach|explore_toward|descend|ascend|swim|pillar|navigate)$/i;

export function isMovementAction(action: string): boolean {
  return MOVEMENT_ACTION_RE.test(action);
}

/**
 * Computes online elapsed milliseconds between `from` and `to`, subtracting
 * any overlapping offline intervals. Never counts offline time as gameplay.
 */
export function computeOnlineElapsedMs(from: number, to: number, offlineIntervals?: readonly OfflineTimeInterval[]): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return 0;
  if (!offlineIntervals?.length) return to - from;
  const unavailable = mergedIntervals(offlineIntervals, from, to).reduce((sum, gap) => sum + (gap.to - gap.from), 0);
  return Math.max(0, to - from - unavailable);
}

function mergedIntervals(intervals: readonly OfflineTimeInterval[], from: number, to: number) {
  const merged: { from: number; to: number }[] = [];
  const sorted = intervals.map(gap => ({ from: Math.max(from, gap.from), to: Math.min(to, gap.to ?? to) }))
    .filter(gap => gap.to > gap.from).sort((a, b) => a.from - b.from);
  for (const gap of sorted) {
    const last = merged.at(-1);
    if (last && gap.from <= last.to) last.to = Math.max(last.to, gap.to);
    else merged.push(gap);
  }
  return merged;
}

function progressSignature(workspace: WorkingContext): {
  readonly doneCount: number;
  readonly pendingCount: number;
  readonly blockedCount: number;
  readonly lastProgressAt?: number;
} {
  const checklist = (workspace.checklist ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const milestones = (workspace.milestones ?? []).filter(
    (item) => item.status !== "dropped"
  );
  const doneCount =
    checklist.filter((item) => item.status === "done").length +
    milestones.filter((item) => item.status === "done").length;
  const pendingCount = checklist.filter(
    (item) => item.status === "pending" || item.status === "active"
  ).length;
  const blockedCount = checklist.filter(
    (item) => item.status === "blocked"
  ).length;
  return {
    doneCount,
    pendingCount,
    blockedCount,
    ...(workspace.lastProgressAt === undefined
      ? {}
      : { lastProgressAt: workspace.lastProgressAt }),
  };
}

export function extractObservedExecutionActions(
  description: {
    readonly root: { readonly namespace: string; readonly skillId: string };
    readonly nodes: ReadonlyArray<{
      readonly ref: { readonly namespace: string; readonly skillId: string };
    }>;
  },
  status: "completed" | "failed" | "cancelled",
): readonly string[] {
  if (description.root.namespace !== "ludens.sequence") {
    return [description.root.skillId];
  }
  if (status !== "completed") {
    // Do not attribute unexecuted planned sequence steps on failed/cancelled runs.
    return ["skill__sequence"];
  }
  return description.nodes
    .filter((node) => node.ref.namespace !== "ludens.sequence")
    .map((node) => node.ref.skillId);
}

export function createGoalProgressTracker(
  options: GoalProgressTrackerOptions
): GoalProgressTracker {
  const stagnationThreshold =
    options.stagnationRunsThreshold ?? DEFAULT_STAGNATION_RUNS;
  const detourThreshold = options.detourRunsThreshold ?? DEFAULT_DETOUR_RUNS;
  const allBlockedThreshold =
    options.allBlockedRunsThreshold ?? DEFAULT_ALL_BLOCKED_RUNS;
  const signalCooldown =
    options.signalCooldownRuns ?? DEFAULT_SIGNAL_COOLDOWN_RUNS;
  const escalationCooldown =
    options.escalationCooldownRuns ?? DEFAULT_ESCALATION_COOLDOWN_RUNS;
  const switchWindowRuns =
    options.switchWindowRuns ?? DEFAULT_SWITCH_WINDOW_RUNS;
  const thrashingThreshold =
    options.thrashingSwitchesThreshold ?? DEFAULT_THRASHING_SWITCHES;
  const stagnationOnlineMs =
    options.stagnationOnlineMsThreshold ?? DEFAULT_STAGNATION_ONLINE_MS;
  const stagnationTimeMinRuns =
    options.stagnationTimeMinRuns ?? DEFAULT_STAGNATION_TIME_MIN_RUNS;
  const macroRetroMinOnlineMs =
    options.macroRetrospectiveMinOnlineMs ?? DEFAULT_MACRO_RETRO_MIN_ONLINE_MS;
  const macroRetroCooldownOnlineMs =
    options.macroRetrospectiveCooldownOnlineMs ?? DEFAULT_MACRO_RETRO_COOLDOWN_ONLINE_MS;
  const macroRetroStageStalledMs =
    options.macroRetrospectiveStageStalledMs ?? DEFAULT_MACRO_RETRO_STAGE_STALLED_MS;
  const macroRetroStageCommitmentMs =
    options.macroRetrospectiveStageCommitmentMs ??
    Math.min(DEFAULT_MACRO_RETRO_STAGE_COMMITMENT_MS, Math.floor(macroRetroMinOnlineMs / 3));
  const macroRetroRecentProgressMs = Math.min(
    DEFAULT_MACRO_RETRO_RECENT_PROGRESS_MS,
    Math.floor(macroRetroStageStalledMs / 3)
  );

  let trackedWorkspaceId: string | null = null;
  let trackedHorizon: WorkingContext["horizon"];
  let trackedChecklistComplete = false;
  let lastUnfinishedStageId: string | null = null;
  let lastDoneCount = 0;
  let lastProgressAt: number | undefined;
  let lastChecklistProgressAt: number | undefined;
  let runsSinceLastProgress = 0;
  let lastMethodRevision: number | undefined;
  let methodRevisionsSinceProgress = 0;
  let setbackWorkspaceId: string | null = null;
  let setbacksSinceProgress = 0;
  let lastSetbackSummarySinceProgress: string | undefined;
  const actionCountsSinceProgress = new Map<string, number>();
  let stageStartedAt = 0;
  let stageMovementExecutions = 0;
  let stageMovementOnlineMs = 0;
  let latestSpace: string | undefined;
  const routesBySpace = new Map<string, StageTrajectory>();
  let route: StageTrajectory | undefined;
  let stageSpaceStartedAt = 0;
  let lastPositionAt: number | undefined;
  let lastFrontierExpansionAt: number | undefined;
  let lastFrontierExpansionRun: number | undefined;
  let setbackSinceLastExpansion = false;
  let setbackSinceLastRetrospective = false;
  const stageDrainTotals = new Map<string, ConsumptionTotal>();
  let activeWorkspace: WorkingContext | undefined;
  const recentStageNeeds = new Map<string, readonly WorkingContextNeed[]>();
  const recentClosedStages = new Map<string, PersistedClosedStage>();
  const reworkStages = new Map(options.initialProjectRework?.stages.slice(-MAX_RECENT_CLOSED_STAGES)
    .map(({ workspaceId, ...stage }) => [workspaceId, stage]));
  let reworkSince = options.initialProjectRework?.since;
  let explored = false;
  let crafted = false;
  let gatheringActions = 0;
  let buildingActions = 0;
  let prevLedger: { at: number; value: WorldLedger; workspaceId: string | null; space?: string } | undefined;
  const currentWorldLedger = (now: number, gaps?: readonly OfflineTimeInterval[]) => {
    const latest = prevLedger;
    return latest && !gaps?.some(interval => (interval.to ?? Infinity) > latest.at && interval.from <= now) ? latest.value : undefined;
  };
  let sessionLedgerStartedAt: number | undefined;
  let onlineSegmentLedgerStartedAt: number | undefined;
  const sessionBurnEntries: { at: number; totals: Map<string, ConsumptionTotal> }[] = [];
  const durableChanges = new Map(options.initialDurableDepletions?.slice(-MAX_TRACKED_DURABLE_DEPLETIONS)
    .map(({ resource, changes }) => [resource, changes.slice(-MAX_DURABLE_CHANGES_PER_RESOURCE)]));
  let hadPrunedBurnEntry = false;
  const pruneConsumption = (now: number, offline?: readonly OfflineTimeInterval[]) => {
    while (sessionBurnEntries.length && computeOnlineElapsedMs(sessionBurnEntries[0].at, now, offline) >= BURN_WINDOW_MS) {
      sessionBurnEntries.shift();
      hadPrunedBurnEntry = true;
    }
    for (const [resource, changes] of durableChanges) {
      // Both readings must fit in the window, and a replacement needs a preceding retained depletion.
      while (changes.length && (changes[0].delta > 0 || computeOnlineElapsedMs(changes[0].from, now, offline) > DURABLE_WINDOW_MS)) {
        changes.shift();
        stageStateDirty = true;
      }
      if (!changes.length) durableChanges.delete(resource);
    }
  };
  let stageRuns = 0;
  let totalRuns = 0;
  let unfinishedSwitchRuns: number[] = [];
  let survivalUrgentExemptionRuns: number[] = [];
  let projectWorkspaceId = options.initialProjectRework?.parentWorkspaceId;
  let milestoneDone = options.initialProjectRework?.completedMilestones;
  let pendingProjectMilestones = 0;
  let stagesCompletedSinceMilestoneProgress = 0;
  let lastProjectSignalAtRun = -Infinity;
  let lastThrashingSignalAtRun = -Infinity;
  let lastThrashingEscalationAtRun = -Infinity;
  let trackedDetourStartedAt: number | undefined;
  let trackedDetourReason: string | undefined;
  let runsInDetour = 0;
  let blockedCount = 0;
  let pendingCount = 0;
  let staleSummaryLag = 0;
  let lastSignalAtRuns = -Infinity;
  let lastEscalationAtRuns = -Infinity;
  let pendingEscalation = false;
  let pendingPlanningEscalation = false;
  let pendingSetbackEscalation = false;
  let hasSeenOpenWorkspace = false;
  let escalatedEmptyWorkspace = false;
  let escalatedProjectWorkspaceId: string | null = null;
  let signalSeq = 0;

  let visitWorkspaceId: string | null = null;
  let visitHorizon: WorkingContext["horizon"];
  const visitedSectorsBySpace = new Map<string, Set<string>>();
  const visitedHorizontalSectorsBySpace = new Map<string, Set<string>>();
  const spaceOriginBySpace = new Map<string, Position>();
  const recentVisitedPositionsBySpace = new Map<string, Map<string, Position>>();
  let lastTrailSample: { at: number; spaceKey: string; position: Position } | undefined;
  const spaceStagnation = new Map<string, PersistedSpaceStagnation>();
  let seenNamedSpace = false;
  let visitedDirty = false;
  let stageStateDirty = false;
  const initial = options.initialApproachLedger;
  const hadPriorRetro =
    isApproachLedgerState(initial) &&
    (initial.lastRetrospectiveAtOnlineMs !== undefined ||
      initial.lastRetrospectiveAtProjectOnlineMs !== undefined ||
      initial.lastRetrospectiveAtStageCount > 0 ||
      initial.reaffirmedAtStageCount !== undefined);
  let approach: ApproachExpenditureLedger | undefined = isApproachLedgerState(initial) ? { ...initial,
    // Legacy checkpoints predate the reaffirmation counter; one prior reaffirmation is provable.
    reaffirmsWithoutMilestone: initial.reaffirmsWithoutMilestone ??
      (initial.reaffirmedAtStageCount !== undefined ? 1 : 0),
    // Legacy checkpoints that already had a retrospective retire prior historical setbacks as reviewed.
    ...(initial.setbacksAtLastRetrospective !== undefined
      ? { setbacksAtLastRetrospective: initial.setbacksAtLastRetrospective }
      : hadPriorRetro
        ? { setbacksAtLastRetrospective: initial.projectSetbackCount ?? initial.setbackCount }
        : {}),
    ...(initial.projectInterruptedStageIds !== undefined && {
      projectInterruptedStageIds: [...initial.projectInterruptedStageIds],
    }),
    doneMilestoneIds: [...initial.doneMilestoneIds],
    pendingMacroRetrospectiveReasons: initial.pendingMacroRetrospectiveReasons.filter(isMacroRetrospectiveReason),
    stages: new Map(initial.stages.map(stage => [stage.workspaceId, { ...stage, detourStarts: [...stage.detourStarts] }])),
    losses: new Map(initial.losses.map(loss => [`${loss.kind}:${loss.resource}`, { ...loss }])),
  } : undefined;
  let approachVisit: ApproachVisit | undefined;
  let observedRuns = 0;
  let affectCoveredThroughRun = -1;
  let observedOffline: readonly OfflineTimeInterval[] | undefined;
  let observedPauses: readonly OfflineTimeInterval[] | undefined;
  let lastFlushAt: number | undefined;
  const markSectorAdded = (spaceKey: string, resetStagnation = true) => {
    visitedDirty = true;
    if (resetStagnation && spaceStagnation.delete(spaceKey)) stageStateDirty = true;
  };
  const markStageStateDirty = () => {
    stageStateDirty = true;
  };
  const clearStageVisit = () => {
    if (visitWorkspaceId !== null && visitHorizon !== "project") {
      visitedDirty = true;
    }
    visitWorkspaceId = null;
    visitHorizon = undefined;
    stageRuns = 0;
    stageMovementExecutions = 0;
    stageMovementOnlineMs = 0;
    latestSpace = undefined;
    activeWorkspace = undefined;
    explored = false;
    crafted = false;
    gatheringActions = 0;
    buildingActions = 0;
    routesBySpace.clear();
    route = undefined;
    lastPositionAt = undefined;
    lastChecklistProgressAt = undefined;
    lastFrontierExpansionAt = undefined;
    lastFrontierExpansionRun = undefined;
    setbackSinceLastExpansion = false;
    stageDrainTotals.clear();
  };
  const clearStagnation = (): void => {
    clearStageVisit();
    trackedWorkspaceId = null;
    trackedHorizon = undefined;
    trackedChecklistComplete = false;
    lastDoneCount = 0;
    lastProgressAt = undefined;
    lastChecklistProgressAt = undefined;
    runsSinceLastProgress = 0;
    lastMethodRevision = undefined;
    methodRevisionsSinceProgress = 0;
    setbackWorkspaceId = null;
    setbacksSinceProgress = 0;
    lastSetbackSummarySinceProgress = undefined;
    actionCountsSinceProgress.clear();
    trackedDetourStartedAt = undefined;
    trackedDetourReason = undefined;
    runsInDetour = 0;
    blockedCount = 0;
    pendingCount = 0;
    staleSummaryLag = 0;
    lastSignalAtRuns = -Infinity;
    lastEscalationAtRuns = -Infinity;
    pendingEscalation = false;
  };

  if (options.initialVisitedSectors) {
    for (const [rawSpace, sectors] of Object.entries(options.initialVisitedSectors)) {
      if (!Array.isArray(sectors) || sectors.length === 0) continue;
      const key = rawSpace.trim().toLowerCase();
      if (key) seenNamedSpace = true;
      if (visitedSectorsBySpace.size >= MAX_TRACKED_SPACES && !visitedSectorsBySpace.has(key)) continue;
      const set = visitedSectorsBySpace.get(key) ?? new Set<string>();
      const horizSet = visitedHorizontalSectorsBySpace.get(key) ?? new Set<string>();
      for (const s of sectors) {
        if (typeof s === "string" && SECTOR_KEY_RE.test(s)) {
          recordVisitedSector(set, s);
          recordVisitedSector(horizSet, horizontalSectorFromKey(s));
        }
      }
      if (set.size > 0) {
        visitedSectorsBySpace.set(key, set);
        visitedHorizontalSectorsBySpace.set(key, horizSet);
      }
    }
    if (seenNamedSpace) {
      visitedSectorsBySpace.delete("");
      visitedHorizontalSectorsBySpace.delete("");
    }
  }
  const restoreVisitedPositions = (spaceKey: string, positions: ReadonlyArray<Position>) => {
    if (!spaceKey && seenNamedSpace) return;
    const existing = recentVisitedPositionsBySpace.get(spaceKey);
    const cells = existing ?? new Map<string, Position>();
    for (const position of positions) {
      if (!isPosition(position)) continue;
      const [x, y, z] = position;
      const cell = [Math.floor(x), Math.floor(y), Math.floor(z)] as const;
      setBoundedRecent(cells, cell.join(","), cell, MAX_PERSISTED_SPACE_VISITED_POSITIONS);
    }
    if (cells.size === 0) return;
    if (spaceKey && !seenNamedSpace) {
      seenNamedSpace = true;
      recentVisitedPositionsBySpace.delete("");
      visitedSectorsBySpace.delete("");
      visitedHorizontalSectorsBySpace.delete("");
    }
    if (!existing) setBoundedRecent(recentVisitedPositionsBySpace, spaceKey, cells, MAX_TRACKED_SPACES);
  };
  for (const [space, positions] of Object.entries(options.initialVisitedPositions ?? {})) {
    restoreVisitedPositions(space.trim().toLowerCase(), positions);
  }
  for (const [space, origin] of Object.entries(options.initialSpaceOrigins ?? {})) {
    const key = space.trim().toLowerCase();
    if (key && isPosition(origin)) setBoundedRecent(spaceOriginBySpace, key, origin, MAX_TRACKED_SPACES);
  }
  // Seed legacy ledgers (which predate spaceOrigins) from their earliest restored
  // position or sector so the first post-restart observation does not relocate origin.
  for (const spaceKey of new Set([...visitedSectorsBySpace.keys(), ...recentVisitedPositionsBySpace.keys()])) {
    if (!spaceKey || spaceOriginBySpace.has(spaceKey)) continue;
    const firstPos = recentVisitedPositionsBySpace.get(spaceKey)?.values().next().value as Position | undefined;
    const firstSector = visitedSectorsBySpace.get(spaceKey)?.values().next().value as string | undefined;
    const fallback = firstPos ?? (firstSector ? parseSectorCenter(firstSector) : undefined);
    if (fallback !== undefined) {
      setBoundedRecent(spaceOriginBySpace, spaceKey, fallback, MAX_TRACKED_SPACES);
    }
  }
  const reconcileIsolatedSpaceOrigin = (spaceKey: string): void => {
    const healed = healIsolatedSpaceOrigin(
      spaceOriginBySpace.get(spaceKey),
      visitedSectorsBySpace.get(spaceKey),
      visitedHorizontalSectorsBySpace.get(spaceKey),
      recentVisitedPositionsBySpace.get(spaceKey),
    );
    if (healed !== undefined) {
      setBoundedRecent(spaceOriginBySpace, spaceKey, healed, MAX_TRACKED_SPACES);
      visitedDirty = true;
      stageStateDirty = true;
    }
  };
  for (const spaceKey of [...spaceOriginBySpace.keys()]) {
    reconcileIsolatedSpaceOrigin(spaceKey);
  }
  for (const [space, entry] of Object.entries(options.initialSpaceStagnation ?? {})) {
    const key = space.trim().toLowerCase();
    if (key) setBoundedRecent(spaceStagnation, key, entry, MAX_TRACKED_SPACES);
  }
  for (const { workspaceId, needs } of options.initialRecentStageNeeds ?? []) {
    setBoundedRecent(recentStageNeeds, workspaceId, needs, MAX_RECENT_STAGE_NEEDS);
  }
  for (const entry of options.initialRecentClosedStages ?? []) {
    setBoundedRecent(recentClosedStages, entry.workspaceId, entry, MAX_RECENT_CLOSED_STAGES);
  }
  let sessionSpace: string | undefined;
  let lastSpaceAt: number | undefined;
  if (options.initialActiveStage && options.initialActiveStage.horizon !== "project") {
    const s = options.initialActiveStage;
    visitWorkspaceId = s.workspaceId;
    visitHorizon = s.horizon ?? "stage";
    stageStartedAt = s.startedAt;
    stageSpaceStartedAt = s.spaceStartedAt;
    stageRuns = s.runs;
    stageMovementExecutions = s.movementExecutions;
    stageMovementOnlineMs = s.movementOnlineMs;
    latestSpace = s.latestSpace;
    if (s.latestSpace) {
      seenNamedSpace = true;
      sessionSpace = s.latestSpace;
      visitedSectorsBySpace.delete("");
      visitedHorizontalSectorsBySpace.delete("");
    }
    explored = s.explored === true;
    for (const [rawKey, r] of Object.entries(s.routes).slice(0, MAX_STAGE_ROUTE_SPACES)) {
      const key = rawKey.trim().toLowerCase();
      if (key) seenNamedSpace = true;
      routesBySpace.set(key, {
        origin: [r.origin[0], r.origin[1], r.origin[2]],
        last: [r.last[0], r.last[1], r.last[2]],
        cumulativePathM: r.cumulativePathM,
        horizontalPathM: r.horizontalPathM ?? r.cumulativePathM,
        knownCommuteM: r.knownCommuteM,
        unvisitedPathM: r.unvisitedPathM,
        ...(r.firstUnvisitedOrigin && { firstUnvisitedOrigin: [r.firstUnvisitedOrigin[0], r.firstUnvisitedOrigin[1], r.firstUnvisitedOrigin[2]] }),
        unvisitedSpanM: r.unvisitedSpanM,
        ...(r.furthestUnvisitedPosition && { furthestUnvisitedPosition: [r.furthestUnvisitedPosition[0], r.furthestUnvisitedPosition[1], r.furthestUnvisitedPosition[2]] }),
        netDisplacementM: r.netDisplacementM,
        maxFrontierRadiusM: r.maxFrontierRadiusM,
        furthestPosition: [r.furthestPosition[0], r.furthestPosition[1], r.furthestPosition[2]],
        lastSector: r.lastSector,
        sectorEntries: new Map(r.sectorEntries),
        revisitedSectors: r.revisitedSectors,
        unvisitedSectors: new Set(r.unvisitedSectors),
        priorVisitedSectors: new Set(r.priorVisitedSectors),
        unvisitedHorizontalSectors: new Set(r.unvisitedHorizontalSectors ?? r.unvisitedSectors.map(horizontalSectorFromKey)),
        priorHorizontalSectors: new Set(r.priorHorizontalSectors ?? r.priorVisitedSectors.map(horizontalSectorFromKey)),
        lastSubcell: r.lastSubcell ?? subcellKey(...r.last),
        currentSubcellPathM: 0,
        exitedSubcells: new Set(r.exitedSubcells ?? []),
        pendingDiscontinuity: "offline",
      });
      if (r.recentVisitedPositions?.length) {
        restoreVisitedPositions(key, r.recentVisitedPositions.slice(-MAX_PERSISTED_VISITED_POSITIONS));
      }
    }
    const activeKey = s.latestSpace?.trim().toLowerCase() ?? (seenNamedSpace ? undefined : "");
    route = activeKey === undefined ? undefined : routesBySpace.get(activeKey);
  }
  if (seenNamedSpace) recentVisitedPositionsBySpace.delete("");
  const spaceSetIn = (map: Map<string, Set<string>>, key: string): Set<string> | undefined => {
    if (key) {
      let set = map.get(key);
      if (!set) {
        if (map.size >= MAX_TRACKED_SPACES) {
          map.delete(map.keys().next().value!);
        }
        set = new Set();
        map.set(key, set);
      }
      return set;
    }
    if (seenNamedSpace) return undefined;
    let fallback = map.get("");
    if (!fallback) {
      fallback = new Set();
      map.set("", fallback);
    }
    return fallback;
  };
  const spaceVisitedSet = (key: string): Set<string> | undefined => spaceSetIn(visitedSectorsBySpace, key);
  const spaceHorizontalVisitedSet = (key: string): Set<string> | undefined => spaceSetIn(visitedHorizontalSectorsBySpace, key);

  const clearState = (): void => {
    clearStagnation();
    setbackSinceLastRetrospective = false;
    approach = undefined;
    approachVisit = undefined;
    affectCoveredThroughRun = -1;
    observedOffline = undefined;
    observedPauses = undefined;
    visitedSectorsBySpace.clear();
    visitedHorizontalSectorsBySpace.clear();
    spaceOriginBySpace.clear();
    recentVisitedPositionsBySpace.clear();
    lastTrailSample = undefined;
    seenNamedSpace = false;
    visitedDirty = true;
    stageStateDirty = false;
    lastFlushAt = undefined;
    sessionSpace = undefined;
    lastSpaceAt = undefined;
    prevLedger = undefined;
    sessionLedgerStartedAt = undefined;
    onlineSegmentLedgerStartedAt = undefined;
    sessionBurnEntries.length = 0;
    durableChanges.clear();
    hadPrunedBurnEntry = false;
    recentStageNeeds.clear();
    recentClosedStages.clear();
    reworkStages.clear();
    reworkSince = undefined;
    spaceStagnation.clear();
    totalRuns = 0;
    unfinishedSwitchRuns = [];
    survivalUrgentExemptionRuns = [];
    lastUnfinishedStageId = null;
    projectWorkspaceId = undefined;
    milestoneDone = undefined;
    pendingProjectMilestones = 0;
    stagesCompletedSinceMilestoneProgress = 0;
    lastProjectSignalAtRun = -Infinity;
    lastThrashingSignalAtRun = -Infinity;
    lastThrashingEscalationAtRun = -Infinity;
    pendingPlanningEscalation = false;
    pendingSetbackEscalation = false;
    hasSeenOpenWorkspace = false;
    escalatedEmptyWorkspace = false;
    escalatedProjectWorkspaceId = null;
  };

  const isTimeStagnated = (now: number, gaps?: readonly OfflineTimeInterval[]): boolean =>
    runsSinceLastProgress >= stagnationTimeMinRuns &&
    lastProgressAt !== undefined &&
    computeOnlineElapsedMs(lastProgressAt, now, gaps) >= stagnationOnlineMs;

  const isActivelyExpandingFrontier = (now: number, gaps?: readonly OfflineTimeInterval[]): boolean => {
    if (visitWorkspaceId === null || visitHorizon === "project") return false;
    if (setbackSinceLastExpansion || lastFrontierExpansionAt === undefined) return false;
    if (computeOnlineElapsedMs(lastFrontierExpansionAt, now, gaps) > ACTIVE_FRONTIER_EXPANSION_WINDOW_MS) {
      return false;
    }
    if (
      lastFrontierExpansionRun !== undefined &&
      totalRuns - lastFrontierExpansionRun > ACTIVE_FRONTIER_EXPANSION_MAX_RUNS
    ) {
      return false;
    }
    return true;
  };

  const meetsStagnationCondition = (now: number, offlineIntervals?: readonly OfflineTimeInterval[]): boolean => {
    if (trackedChecklistComplete) return false;
    const allBlocked = pendingCount === 0 && blockedCount > 0;
    const gaps = unobservedIntervals(offlineIntervals ?? observedOffline, observedPauses);
    return (
      runsSinceLastProgress >= stagnationThreshold ||
      isTimeStagnated(now, gaps) ||
      runsInDetour >= detourThreshold ||
      (allBlocked && runsSinceLastProgress >= allBlockedThreshold)
    );
  };

  const projectFacts = () => stagesCompletedSinceMilestoneProgress > 0 && pendingProjectMilestones > 0
    ? { stagesCompletedSinceMilestoneProgress, pendingProjectMilestones } : undefined;

  const inferGoalKind = (): WorkingContext["goalKind"] => {
    const needs = activeWorkspace?.needs?.length ?? 0;
    const enteredUnvisited = route !== undefined &&
      (route.unvisitedSectors.size > 0 || route.priorVisitedSectors.size === 0);
    const travelledOutward = route && route.cumulativePathM >= 64 && route.maxFrontierRadiusM >= 32 && enteredUnvisited;
    if (explored || (needs === 0 && !crafted && buildingActions === 0 && travelledOutward)) return "exploration";
    if (needs > 0 || gatheringActions > buildingActions) return "gathering";
  };

  const isObservedGeneralUpkeep = (): boolean => {
    if (visitWorkspaceId === null || visitHorizon === "project") return false;
    const hasUpkeepSignal =
      (activeWorkspace?.needs?.length ?? 0) > 0 || crafted || gatheringActions > 0;
    if (!hasUpkeepSignal) return false;
    if (buildingActions > 0 || explored) return false;
    if (
      route !== undefined &&
      (route.unvisitedHorizontalSectors.size > 0 || isVerticalShaftProgress(route))
    ) {
      return false;
    }
    return true;
  };

  const readApproachLedger: GoalProgressTracker["readApproachLedger"] = (now, offline, paused) => {
    if (!approach) return undefined;
    const gaps = unobservedIntervals(offline ?? observedOffline, paused ?? observedPauses);
    const byGoalKind: Partial<Record<WorkingContextGoalKind, { stages: number; onlineMs: number; knownCommuteM: number }>> = {};
    let closedStagesWithoutMilestone = 0;
    let totalOnlineMs = 0;
    let reworkAndUpkeepOnlineMs = 0;
    let totalMovementOnlineMs = 0;
    let totalKnownCommuteM = 0;
    let detourCount = 0;
    const stageEvidence: NonNullable<ApproachExpenditureLedgerFact["recentStages"]>[number][] = [];
    for (const stage of approach.stages.values()) {
      const live = approachVisit?.stage === stage ? approachVisit : undefined;
      const time = live ? visitDurations(live, now, gaps) : stage;
      const kind = live ? activeWorkspace?.goalKind ?? inferGoalKind() ?? stage.goalKind : stage.goalKind;
      const observedUpkeep = live && kind === "general" ? isObservedGeneralUpkeep() : stage.observedUpkeep === true;
      stageEvidence.push({
        workspaceId: stage.workspaceId, goalKind: kind,
        ...(stage.goal !== undefined && { goal: stage.goal }),
        onlineMs: time.onlineMs, closed: stage.closed,
      });
      totalOnlineMs += time.onlineMs;
      reworkAndUpkeepOnlineMs += isReworkStage(stage, kind, approach.targetMilestoneId, observedUpkeep)
        ? time.onlineMs : time.detourOnlineMs;
      totalMovementOnlineMs += time.movementOnlineMs;
      totalKnownCommuteM += stage.knownCommuteM;
      detourCount += stage.detourStarts.length;
      if (stage.closed) {
        closedStagesWithoutMilestone++;
        const entry = byGoalKind[kind] ??= { stages: 0, onlineMs: 0, knownCommuteM: 0 };
        entry.stages++;
        entry.onlineMs += time.onlineMs;
        entry.knownCommuteM += stage.knownCommuteM;
      }
    }
    const { projectWorkspaceId, targetMilestoneId, approachId, expectedStages, setbackCount } = approach;
    const reaffirmsWithoutMilestone = approach.reaffirmsWithoutMilestone ?? 0;
    const recentStages = stageEvidence.slice(-5);
    const projectOnlineMs = (approach.priorApproachesOnlineMs ?? 0) + totalOnlineMs;
    const projectClosedStages = (approach.priorApproachesClosedStages ?? 0) + closedStagesWithoutMilestone;
    const projectReworkOnlineMs = (approach.priorApproachesReworkOnlineMs ?? 0) + reworkAndUpkeepOnlineMs;
    const approachIdleWaitMs = approach.idleWaitMs ?? 0;
    const projectIdleWaitMs = (approach.priorApproachesIdleWaitMs ?? 0) + approachIdleWaitMs;
    const projectApproachSwitches = approach.projectApproachSwitches ?? 0;
    const projectSetbacks = approach.projectSetbackCount ?? setbackCount;
    const projectInterruptedStages = approach.projectInterruptedStageIds?.length ?? 0;
    const includeProjectContinuity =
      projectApproachSwitches > 0 ||
      projectSetbacks > setbackCount ||
      (approach.priorApproachesOnlineMs ?? 0) > 0 ||
      (approach.priorApproachesClosedStages ?? 0) > 0 ||
      (approach.priorApproachesReworkOnlineMs ?? 0) > 0 ||
      (approach.priorApproachesIdleWaitMs ?? 0) > 0;
    return {
      projectWorkspaceId, ...(targetMilestoneId !== undefined && { targetMilestoneId }),
      ...(approachId !== undefined && { approachId }), ...(expectedStages !== undefined && { expectedStages }),
      closedStagesWithoutMilestone, stagesSinceLastRetrospective: Math.max(0, closedStagesWithoutMilestone - approach.lastRetrospectiveAtStageCount),
      totalOnlineMs,
      reworkAndUpkeepOnlineMs,
      ...(approachIdleWaitMs > 0 && { idleWaitMs: approachIdleWaitMs }),
      totalMovementOnlineMs, totalKnownCommuteM, detourCount, setbackCount,
      ...(approach.setbacksBySpace !== undefined && Object.keys(approach.setbacksBySpace).length > 0 && {
        setbacksBySpace: { ...approach.setbacksBySpace },
      }),
      ...(approach.recentSetbacks !== undefined && approach.recentSetbacks.length > 0 && {
        recentSetbacks: [...approach.recentSetbacks],
      }),
      ...(includeProjectContinuity && {
        projectSinceLastMilestone: {
          onlineMs: projectOnlineMs,
          approachSwitches: projectApproachSwitches,
          setbacks: projectSetbacks,
          stagesInterruptedBySetback: projectInterruptedStages,
          closedStages: projectClosedStages,
          reworkOnlineMs: projectReworkOnlineMs,
          ...(projectIdleWaitMs > 0 && { idleWaitMs: projectIdleWaitMs }),
        },
      }),
      ...(reaffirmsWithoutMilestone > 0 && { reaffirmsWithoutMilestone }),
      ...(recentStages.length > 0 && { recentStages }),
      byGoalKind: Object.fromEntries(Object.entries(byGoalKind).map(([goalKind, entry]) => [goalKind, {
        stages: entry.stages, onlineMs: entry.onlineMs,
        ...(entry.knownCommuteM > 0 && { knownCommuteM: entry.knownCommuteM }),
      }])) as ApproachExpenditureLedgerFact["byGoalKind"],
      topLosses: approachTopLosses(approach.losses, closedStagesWithoutMilestone,
        currentWorldLedger(now ?? prevLedger?.at ?? 0, gaps), options.resourceMetrics),
    };
  };

  const addReviewReason = (ledger: ApproachExpenditureLedger, reason: MacroRetrospectiveReason) => {
    if (options.isMacroRetrospectiveReasonEnabled?.(reason) === false) return;
    if (ledger.pendingMacroRetrospectiveReasons.includes(reason)) return;
    ledger.pendingMacroRetrospectiveReasons = [...ledger.pendingMacroRetrospectiveReasons, reason];
    stageStateDirty = true;
  };
  const evaluateMacroRetrospective = (at: number) => {
    if (!approach) return;
    const fact = readApproachLedger(at)!;
    const stageCountGate = approach.stages.size >= approach.lastRetrospectiveAtStageCount + 3 &&
      fact.stagesSinceLastRetrospective >= 3;
    // A single long open stage also warrants a retrospective, independent of closed-stage count.
    const durationGate = fact.totalOnlineMs >= macroRetroMinOnlineMs &&
      fact.totalOnlineMs - (approach.lastRetrospectiveAtOnlineMs ?? 0) >= macroRetroCooldownOnlineMs;
    const projectSince = fact.projectSinceLastMilestone;
    // Renaming approaches repeatedly without completing a milestone must not silence duration-channel reviews,
    // while still respecting the project-wide cooldown after a consumed or reaffirmed retrospective.
    const projectSwitchGate =
      projectSince !== undefined &&
      projectSince.approachSwitches >= 2 &&
      projectSince.onlineMs >= macroRetroMinOnlineMs &&
      (approach.lastRetrospectiveAtProjectOnlineMs === undefined ||
        projectSince.onlineMs - approach.lastRetrospectiveAtProjectOnlineMs >=
          macroRetroCooldownOnlineMs) &&
      approach.lastRetrospectiveAtOnlineMs === undefined;
    if (!stageCountGate && !durationGate && !projectSwitchGate) return;
    const gaps = unobservedIntervals(observedOffline, observedPauses);
    const projectSetbacks = projectSince?.setbacks ?? fact.setbackCount;
    const newSetbacksSinceRetro =
      approach.setbacksAtLastRetrospective === undefined
        ? projectSetbacks
        : Math.max(0, projectSetbacks - approach.setbacksAtLastRetrospective);
    const hasFreshRepeatedSetbacks =
      approach.setbacksAtLastRetrospective === undefined
        ? fact.setbackCount >= 2 || (projectSince !== undefined && projectSince.setbacks >= 3)
        : newSetbacksSinceRetro >= 2;
    const hasOpenStage =
      visitWorkspaceId !== null &&
      visitHorizon !== "project" &&
      activeWorkspace?.lifecycle === "open";
    const currentStageOnlineMs = hasOpenStage
      ? computeOnlineElapsedMs(stageStartedAt, at, gaps)
      : 0;
    const freshOpenStage =
      hasOpenStage &&
      macroRetroStageCommitmentMs > 0 &&
      currentStageOnlineMs < macroRetroStageCommitmentMs &&
      !setbackSinceLastRetrospective;
    const recentChecklistProgress =
      hasOpenStage &&
      lastChecklistProgressAt !== undefined &&
      macroRetroRecentProgressMs > 0 &&
      computeOnlineElapsedMs(lastChecklistProgressAt, at, gaps) < macroRetroRecentProgressMs;
    const verticalShaftActive =
      hasOpenStage &&
      route !== undefined &&
      isVerticalShaftProgress(route) &&
      !setbackSinceLastExpansion;
    const expandingNow = isActivelyExpandingFrontier(at, gaps) || verticalShaftActive;
    const suppressStalledForExpansion = expandingNow && !setbackSinceLastRetrospective;
    // Commitment shield: protect freshly opened stages, stages with recent checklist
    // progress, and stages actively expanding horizontal or vertical frontier from
    // mid-stage duration/switch interruptions unless fresh repeated setbacks occurred.
    if (
      hasOpenStage &&
      !stageCountGate &&
      !hasFreshRepeatedSetbacks &&
      (freshOpenStage || recentChecklistProgress || suppressStalledForExpansion)
    ) {
      return;
    }
    const { expectedStages, closedStagesWithoutMilestone } = fact;
    if (expectedStages !== undefined) {
      const limit = approach.reaffirmedAtStageCount === undefined ? expectedStages : approach.reaffirmedAtStageCount + Math.max(2, expectedStages);
      if (closedStagesWithoutMilestone > limit) addReviewReason(approach, "expected_stages_exceeded");
    }
    if (hasFreshRepeatedSetbacks) {
      addReviewReason(approach, "repeated_setbacks");
    }
    if (projectSwitchGate) addReviewReason(approach, "milestone_stalled");
    if (!suppressStalledForExpansion && trackedWorkspaceId !== null && trackedHorizon !== "project" && !trackedChecklistComplete &&
      lastProgressAt !== undefined && runsSinceLastProgress >= stagnationTimeMinRuns &&
      computeOnlineElapsedMs(lastProgressAt, at, gaps) >= macroRetroStageStalledMs) {
      addReviewReason(approach, "stage_stalled");
    }
    if (stageCountGate || durationGate) {
      options.onMacroRetrospectiveCheckpoint?.({
        at,
        stageCountGate,
        durationGate,
        approachLedger: fact,
      });
    }
  };
  const hasPendingMacroRetrospective = (): boolean =>
    (approach?.pendingMacroRetrospectiveReasons.length ?? 0) > 0 ||
    options.hasPendingExternalMacroRetrospective?.() === true;

  const peekMacroRetrospective: GoalProgressTracker["peekMacroRetrospective"] = (now, offline, paused) => {
    if (!approach?.pendingMacroRetrospectiveReasons.length) return undefined;
    return { triggerReasons: [...approach.pendingMacroRetrospectiveReasons], approachLedger: readApproachLedger(now, offline, paused)! };
  };

  const observeApproach = (observation: GoalProgressWorldObservation, project: WorkingContext | undefined,
    final: WorkingContext | undefined, completedStageId: string | null, gaps?: readonly OfflineTimeInterval[]) => {
    const { at, workspace: ws, previousWorkspace: previous } = observation;
    const previousScope = approach;
    const childParentId = (ws ?? previous)?.parentWorkspaceId;
    const isStandaloneOpenStage =
      ws?.lifecycle === "open" && ws.horizon !== "project" && ws.parentWorkspaceId === undefined;
    if (project && project.lifecycle !== "closed") {
      const targetMilestoneId = project.approach?.targetMilestoneId ?? project.milestones?.find(m => m.status === "active")?.id;
      const approachId = project.approach?.id;
      const scopeKey = approachScopeKey(project.workspaceId, targetMilestoneId, approachId);
      const doneMilestoneIds = project.milestones?.filter(m => m.status === "done").map(m => m.id) ?? [];
      const milestoneAdvanced =
        previousScope !== undefined &&
        (doneMilestoneIds.length > previousScope.doneMilestoneIds.length ||
          doneMilestoneIds.some(id => !previousScope.doneMilestoneIds.includes(id)));
      if (previousScope?.scopeKey !== scopeKey || milestoneAdvanced) {
        const carryProjectContinuity =
          previousScope !== undefined &&
          previousScope.projectWorkspaceId === project.workspaceId &&
          !milestoneAdvanced;
        let priorApproachesOnlineMs = 0;
        let priorApproachesClosedStages = 0;
        let priorApproachesReworkOnlineMs = 0;
        let priorApproachesIdleWaitMs = 0;
        let carriedLastRetroProjectOnlineMs: number | undefined;
        let carriedSetbacksAtLastRetro: number | undefined;
        if (carryProjectContinuity) {
          let outgoingOnlineMs = 0;
          let outgoingClosedStages = 0;
          let outgoingReworkOnlineMs = 0;
          for (const stage of previousScope.stages.values()) {
            const live = approachVisit?.stage === stage ? approachVisit : undefined;
            const time = live ? visitDurations(live, at, gaps) : stage;
            const kind = live ? activeWorkspace?.goalKind ?? inferGoalKind() ?? stage.goalKind : stage.goalKind;
            const upkeep = live && kind === "general" ? isObservedGeneralUpkeep() : stage.observedUpkeep === true;
            outgoingOnlineMs += time.onlineMs;
            if (stage.closed || (final?.lifecycle === "closed" && final.workspaceId === stage.workspaceId)) {
              outgoingClosedStages += 1;
            }
            outgoingReworkOnlineMs += isReworkStage(stage, kind, previousScope.targetMilestoneId, upkeep)
              ? time.onlineMs
              : time.detourOnlineMs;
          }
          priorApproachesOnlineMs = (previousScope.priorApproachesOnlineMs ?? 0) + outgoingOnlineMs;
          priorApproachesClosedStages = (previousScope.priorApproachesClosedStages ?? 0) + outgoingClosedStages;
          priorApproachesReworkOnlineMs = (previousScope.priorApproachesReworkOnlineMs ?? 0) + outgoingReworkOnlineMs;
          priorApproachesIdleWaitMs = (previousScope.priorApproachesIdleWaitMs ?? 0) + (previousScope.idleWaitMs ?? 0);
          carriedLastRetroProjectOnlineMs =
            previousScope.lastRetrospectiveAtProjectOnlineMs ??
            (previousScope.lastRetrospectiveAtOnlineMs !== undefined
              ? (previousScope.priorApproachesOnlineMs ?? 0) +
                previousScope.lastRetrospectiveAtOnlineMs
              : undefined);
          carriedSetbacksAtLastRetro = previousScope.setbacksAtLastRetrospective;
        }
        approach = { scopeKey, resetAt: previousScope ? at : undefined, projectWorkspaceId: project.workspaceId, targetMilestoneId, approachId,
          expectedStages: project.approach?.expectedStages, doneMilestoneIds, stages: new Map(), losses: new Map(), setbackCount: 0,
          reaffirmsWithoutMilestone: 0, lastReaffirmedAt: project.approach?.reaffirmedAt,
          lastRetrospectiveAtStageCount: 0,
          ...(carryProjectContinuity && {
            priorApproachesOnlineMs,
            ...(priorApproachesClosedStages > 0 && { priorApproachesClosedStages }),
            ...(priorApproachesReworkOnlineMs > 0 && { priorApproachesReworkOnlineMs }),
            ...(priorApproachesIdleWaitMs > 0 && { priorApproachesIdleWaitMs }),
            ...(carriedLastRetroProjectOnlineMs !== undefined && {
              lastRetrospectiveAtProjectOnlineMs: carriedLastRetroProjectOnlineMs,
            }),
            ...(carriedSetbacksAtLastRetro !== undefined && {
              setbacksAtLastRetrospective: carriedSetbacksAtLastRetro,
            }),
            projectApproachSwitches: (previousScope.projectApproachSwitches ?? 0) + 1,
            projectSetbackCount: previousScope.projectSetbackCount ?? previousScope.setbackCount,
            ...(previousScope.setbacksBySpace !== undefined && Object.keys(previousScope.setbacksBySpace).length > 0 && {
              setbacksBySpace: { ...previousScope.setbacksBySpace },
            }),
            ...(previousScope.recentSetbacks !== undefined && previousScope.recentSetbacks.length > 0 && {
              recentSetbacks: [...previousScope.recentSetbacks],
            }),
            ...(previousScope.projectInterruptedStageIds !== undefined && previousScope.projectInterruptedStageIds.length > 0 && {
              projectInterruptedStageIds: [...previousScope.projectInterruptedStageIds],
            }),
          }),
          pendingMacroRetrospectiveReasons: [] };
        affectCoveredThroughRun = -1;
        approachVisit = undefined;
        stageStateDirty = true;
        options.onMacroRetrospectiveApproachReset?.();
      } else if (previousScope.doneMilestoneIds.length !== doneMilestoneIds.length) {
        previousScope.doneMilestoneIds = doneMilestoneIds;
        stageStateDirty = true;
      }
    } else {
      const keepRealProjectForMissingSample =
        approach !== undefined &&
        approach.projectWorkspaceId !== STANDALONE_APPROACH_SCOPE_ID &&
        !project &&
        observation.parentProject === undefined &&
        isStandaloneOpenStage &&
        approach.stages.has(ws.workspaceId);
      const shouldClearApproach =
        approach !== undefined &&
        !keepRealProjectForMissingSample &&
        (project !== undefined ||
          (final?.horizon === "project" &&
            (approach.projectWorkspaceId === STANDALONE_APPROACH_SCOPE_ID ||
              final.workspaceId === approach.projectWorkspaceId)) ||
          (childParentId !== undefined && childParentId !== approach.projectWorkspaceId) ||
          (observation.parentProject === null &&
            approach.projectWorkspaceId !== STANDALONE_APPROACH_SCOPE_ID));
      if (shouldClearApproach) {
        approach = undefined;
        approachVisit = undefined;
        stageStateDirty = true;
        options.onMacroRetrospectiveApproachReset?.();
      }
      if (!approach && !project && isStandaloneOpenStage) {
        approach = {
          scopeKey: approachScopeKey(STANDALONE_APPROACH_SCOPE_ID),
          resetAt: previousScope ? at : undefined,
          projectWorkspaceId: STANDALONE_APPROACH_SCOPE_ID,
          doneMilestoneIds: [],
          stages: new Map(),
          losses: new Map(),
          setbackCount: 0,
          reaffirmsWithoutMilestone: 0,
          lastRetrospectiveAtStageCount: 0,
          pendingMacroRetrospectiveReasons: [],
        };
        affectCoveredThroughRun = -1;
        approachVisit = undefined;
        stageStateDirty = true;
      }
    }
    const ledger = approach;
    if (!ledger) return;
    const belongs = (stage: WorkingContext) => {
      if (stage.horizon === "project") return false;
      if (ledger.projectWorkspaceId === STANDALONE_APPROACH_SCOPE_ID) {
        return stage.parentWorkspaceId === undefined;
      }
      const parent = stage.parentWorkspaceId ?? project?.workspaceId;
      return parent === undefined ? ledger.stages.has(stage.workspaceId) : parent === ledger.projectWorkspaceId;
    };
    const outgoingVisit = approachVisit;
    const childHere = ws?.lifecycle === "open" && belongs(ws);
    if (outgoingVisit) {
      let visitChanged = false;
      if (gaps?.length) {
        outgoingVisit.gaps = mergedIntervals([...outgoingVisit.gaps, ...gaps], outgoingVisit.from, at);
        visitChanged = true;
      }
      const id = outgoingVisit.stage.workspaceId;
      const sample = ws?.workspaceId === id ? ws : previous?.workspaceId === id ? previous : undefined;
      if (sample) {
        const beforeDetours = outgoingVisit.detours.length;
        const beforeOpenTo = outgoingVisit.detours[outgoingVisit.detours.length - 1]?.to;
        observeDetour(outgoingVisit, sample.detour?.startedAt, at);
        if (
          outgoingVisit.detours.length !== beforeDetours ||
          outgoingVisit.detours[outgoingVisit.detours.length - 1]?.to !== beforeOpenTo
        ) {
          visitChanged = true;
        }
      }
      const nextGoalKind = sample?.goalKind ?? activeWorkspace?.goalKind ?? inferGoalKind() ?? outgoingVisit.stage.goalKind;
      if (nextGoalKind !== outgoingVisit.stage.goalKind) {
        outgoingVisit.stage.goalKind = nextGoalKind;
        visitChanged = true;
      }
      const nextObservedUpkeep =
        nextGoalKind === "general" &&
        !isPrerequisiteMilestoneStage(outgoingVisit.stage, ledger.targetMilestoneId) &&
        isObservedGeneralUpkeep()
          ? true
          : undefined;
      if (nextObservedUpkeep !== outgoingVisit.stage.observedUpkeep) {
        outgoingVisit.stage.observedUpkeep = nextObservedUpkeep;
        visitChanged = true;
      }
      outgoingVisit.at = Math.max(outgoingVisit.at, at);
      if (!childHere || ws.workspaceId !== id) {
        Object.assign(outgoingVisit.stage, visitDurations(outgoingVisit, at));
        approachVisit = undefined;
        visitChanged = true;
      }
      if (visitChanged) stageStateDirty = true;
    }
    let closed = completedStageId ? ledger.stages.get(completedStageId) : undefined;
    if (final && belongs(final) && (!previousScope || previousScope === ledger)) {
      // A terminal snapshot alone proves closure, but provides no observed visit duration.
      closed = ledger.stages.get(final.workspaceId);
      if (!closed && (ledger.resetAt === undefined || (final.updatedAt > ledger.resetAt && final.updatedAt <= at))) {
        closed = approachStage(ledger, final);
      }
    }
    if (closed && !closed.closed) {
      closed.closed = true;
      closed.goalKind = final?.goalKind ?? closed.goalKind;
      const finalGoal = final === undefined ? undefined : stageGoalLabel(final);
      if (finalGoal !== undefined && closed.goal !== finalGoal) closed.goal = finalGoal;
      if (final?.detour && !closed.detourStarts.includes(final.detour.startedAt)) {
        closed.detourStarts = [...closed.detourStarts, final.detour.startedAt];
      }
      stageStateDirty = true;
    }
    const reaffirmedAt = project?.approach?.reaffirmedAt;
    if (reaffirmedAt !== undefined && (ledger.lastReaffirmedAt === undefined || reaffirmedAt > ledger.lastReaffirmedAt)) {
      ledger.lastReaffirmedAt = reaffirmedAt;
      ledger.reaffirmsWithoutMilestone = (ledger.reaffirmsWithoutMilestone ?? 0) + 1;
      ledger.reaffirmedAtStageCount = [...ledger.stages.values()].filter(stage => stage.closed).length;
      // Reaffirming also restarts the duration and project-switch channels so reviews cannot re-fire immediately.
      const currentFact = readApproachLedger(at, gaps);
      ledger.lastRetrospectiveAtOnlineMs = Math.max(
        ledger.lastRetrospectiveAtOnlineMs ?? 0,
        currentFact?.totalOnlineMs ?? 0
      );
      ledger.lastRetrospectiveAtProjectOnlineMs = Math.max(
        ledger.lastRetrospectiveAtProjectOnlineMs ?? 0,
        currentFact?.projectSinceLastMilestone?.onlineMs ??
          currentFact?.totalOnlineMs ??
          0
      );
      ledger.setbacksAtLastRetrospective =
        currentFact?.projectSinceLastMilestone?.setbacks ??
        currentFact?.setbackCount ??
        0;
      setbackSinceLastRetrospective = false;
      ledger.pendingMacroRetrospectiveReasons = ledger.pendingMacroRetrospectiveReasons
        .filter(reason => reason !== "expected_stages_exceeded" && reason !== "stage_stalled" && reason !== "repeated_setbacks");
      stageStateDirty = true;
      options.onMacroRetrospectiveApproachReset?.();
    }
    if (childHere) {
      // Refresh the linkage even during an ongoing visit so an updated
      // prerequisite milestone is reflected without restarting the stay.
      const hadStage = ledger.stages.has(ws.workspaceId);
      const stage = approachStage(ledger, ws);
      if (
        !hadStage &&
        ledger.projectWorkspaceId === STANDALONE_APPROACH_SCOPE_ID &&
        visitWorkspaceId === ws.workspaceId &&
        visitHorizon !== "project" &&
        stageStartedAt < at
      ) {
        // Seed already-observed online expenditure from a persisted standalone stage
        // so upgrading an active session does not discard hours of observed stage time.
        const seededOnlineMs = computeOnlineElapsedMs(stageStartedAt, at, gaps);
        if (seededOnlineMs > 0) {
          stage.onlineMs = seededOnlineMs;
          stage.movementOnlineMs = Math.min(stageMovementOnlineMs, seededOnlineMs);
          let seededCommuteM = 0;
          for (const spaceRoute of routesBySpace.values()) {
            seededCommuteM += spaceRoute.knownCommuteM;
          }
          stage.knownCommuteM = seededCommuteM;
          stageStateDirty = true;
        }
      }
      if (!stage.closed && !approachVisit) {
        approachVisit = { stage, from: at, at, detours: [], movements: [], gaps: [] };
        observeDetour(approachVisit, ws.detour?.startedAt, at);
        stageStateDirty = true;
      }
    }
    return outgoingVisit;
  };

  const ingestWorldSample = (observation: GoalProgressWorldObservation, completedStage = false): void => {
    const ws = observation.workspace;
    const activeId = ws?.lifecycle === "open" ? ws.workspaceId : null;
    const ledger = observation.worldLedger;
    const { at } = observation;
    const latestGaps = unobservedIntervals(observation.offlineIntervals ?? observedOffline, observation.pausedIntervals ?? observedPauses);
    observedOffline = observation.offlineIntervals;
    observedPauses = observation.pausedIntervals;
    const offlineIntervals = unobservedIntervals(observedOffline, observedPauses);
    const stageId = ws?.horizon === "project" ? null : activeId;
    const previous = observation.previousWorkspace;
    const final = previous?.lifecycle === "closed" ? previous : ws?.lifecycle === "closed" ? ws : undefined;
    const project = ws?.horizon === "project" ? ws :
      observation.parentProject?.horizon === "project" ? observation.parentProject : undefined;
    // A stage explicitly tied to a different milestone is a prerequisite detour,
    // not resupply for the parent's active/approach target milestone.
    const targetMilestoneId = project?.approach?.targetMilestoneId ?? project?.milestones?.find(item => item.status === "active")?.id;
    const outgoingVisit = observeApproach(observation, project, final, completedStage ? trackedWorkspaceId : null, latestGaps);
    if (visitWorkspaceId !== null && visitHorizon !== "project" && visitWorkspaceId !== stageId) {
      const onlineMs = computeOnlineElapsedMs(stageStartedAt, at, offlineIntervals);
      const prior = recentClosedStages.get(visitWorkspaceId);
      const goalKind = activeWorkspace?.goalKind ?? inferGoalKind() ?? prior?.goalKind;
      const outgoing = final?.workspaceId === visitWorkspaceId ? final : activeWorkspace;
      if (!outgoing?.parentWorkspaceId || (outgoing.parentWorkspaceId === projectWorkspaceId && milestoneDone !== undefined)) {
        const elapsed = reworkSince === undefined || reworkSince <= stageStartedAt ? onlineMs :
          computeOnlineElapsedMs(reworkSince, at, offlineIntervals);
        setBoundedRecent(reworkStages, visitWorkspaceId, {
          onlineMs: (reworkStages.get(visitWorkspaceId)?.onlineMs ?? 0) + elapsed,
          status: outgoing !== undefined && isPrerequisiteMilestoneStage(outgoing, targetMilestoneId) ? "visited"
            : goalKind === "gathering" || goalKind === "production" ? "resupply" : "visited",
        }, MAX_RECENT_CLOSED_STAGES);
        stageStateDirty = true;
      }
      if (stageRuns >= 1 || onlineMs >= MIN_CLOSED_STAGE_ONLINE_MS) {
        setBoundedRecent(recentClosedStages, visitWorkspaceId, {
          workspaceId: visitWorkspaceId,
          ...(goalKind && { goalKind }),
          onlineMs: (prior?.onlineMs ?? 0) + onlineMs,
        }, MAX_RECENT_CLOSED_STAGES);
        stageStateDirty = true;
      }
      for (const [spaceKey, r] of routesBySpace) {
        if (!spaceKey) continue;
        if (r.unvisitedHorizontalSectors.size > 0 || isVerticalShaftProgress(r)) {
          if (spaceStagnation.delete(spaceKey)) stageStateDirty = true;
        } else if (qualifiesKnownRoute(r)) {
          const prior = spaceStagnation.get(spaceKey);
          setBoundedRecent(spaceStagnation, spaceKey, {
            zeroNewSectorStages: (prior?.zeroNewSectorStages ?? 0) + 1,
            cumulativeKnownPathM: (prior?.cumulativeKnownPathM ?? 0) + r.cumulativePathM,
          }, MAX_TRACKED_SPACES);
          stageStateDirty = true;
        }
      }
    }
    // A visit ending can also mean suspension or selection of another workspace.
    // Only a terminal workspace snapshot can confirm that the stage closed with no unfinished steps.
    if (final && final.horizon !== "project" && !final.checklist?.some(item => item.status !== "done" && item.status !== "dropped") &&
      (!final.parentWorkspaceId || final.parentWorkspaceId === projectWorkspaceId)) {
      const visit = reworkStages.get(final.workspaceId);
      if (visit && visit.status !== "completed") {
        if (final !== undefined && isPrerequisiteMilestoneStage(final, targetMilestoneId)) {
          // Explicit prerequisite milestones are not rework for the current target.
          visit.status = "visited";
        } else if (final.goalKind === "gathering" || final.goalKind === "production" || (!final.goalKind && visit.status === "resupply")) {
          visit.status = "completed";
        } else {
          reworkStages.clear();
          reworkSince = at;
        }
        stageStateDirty = true;
      }
    }
    const parentId = project?.workspaceId ?? (ws ?? previous)?.parentWorkspaceId;
    if (parentId !== undefined || observation.parentProject === null) {
      const milestones = project?.milestones ?? [];
      const done = project ? milestones.filter(item => item.status === "done").length : undefined;
      const pending = milestones.filter(item => item.status !== "done" && item.status !== "dropped").length;
      const scopeChanged = parentId !== projectWorkspaceId;
      if (scopeChanged || (done !== undefined && (milestoneDone === undefined || done > milestoneDone))) {
        reworkStages.clear();
        reworkSince = at;
        stagesCompletedSinceMilestoneProgress = 0;
        lastProjectSignalAtRun = -Infinity;
        stageStateDirty = true;
      } else if (completedStage && pending > 0) {
        stagesCompletedSinceMilestoneProgress += 1;
      }
      if (project || scopeChanged) {
        if (done !== milestoneDone) stageStateDirty = true;
        projectWorkspaceId = parentId;
        milestoneDone = done;
        pendingProjectMilestones = pending;
      }
    }
    const overlapsOffline = (since: number) => offlineIntervals?.some(interval => (interval.to ?? Infinity) > since && interval.from <= at);
    const rawSpace = observation.currentSpace?.trim();
    const observedSpace = rawSpace && rawSpace.toLowerCase() !== "unknown" ? rawSpace : undefined;
    if (observedSpace !== undefined) {
      if (!seenNamedSpace) {
        seenNamedSpace = true;
        visitedSectorsBySpace.delete("");
        visitedHorizontalSectorsBySpace.delete("");
        if (recentVisitedPositionsBySpace.delete("")) markStageStateDirty();
      }
      sessionSpace = observedSpace;
      lastSpaceAt = at;
    } else if (lastSpaceAt !== undefined && overlapsOffline(lastSpaceAt)) {
      sessionSpace = undefined;
      latestSpace = undefined;
      lastSpaceAt = undefined;
    }
    const space = observedSpace ?? (visitWorkspaceId === stageId ? latestSpace : undefined) ?? sessionSpace;
    const spaceKey = space?.trim().toLowerCase() ?? "";
    const position = observation.currentPosition?.every(Number.isFinite) ? observation.currentPosition : undefined;
    if (lastTrailSample && (lastTrailSample.spaceKey !== spaceKey || overlapsOffline(lastTrailSample.at))) {
      lastTrailSample = undefined;
    }
    if (position && (spaceKey || !seenNamedSpace) &&
      !offlineIntervals?.some(interval => interval.from <= at && at < (interval.to ?? Infinity))) {
      if (spaceKey && !spaceOriginBySpace.has(spaceKey)) {
        setBoundedRecent(spaceOriginBySpace, spaceKey, [Math.floor(position[0]), Math.floor(position[1]), Math.floor(position[2])], MAX_TRACKED_SPACES);
        markStageStateDirty();
      }
      const cells = recentVisitedPositionsBySpace.get(spaceKey) ?? new Map<string, Position>();
      let mostRecentCell = lastTrailSample?.position.map(Math.floor).join(",");
      const remember = (x: number, y: number, z: number) => {
        const cell = [Math.floor(x), Math.floor(y), Math.floor(z)] as const;
        const key = cell.join(",");
        if (key === mostRecentCell) return;
        setBoundedRecent(cells, key, cell, MAX_PERSISTED_SPACE_VISITED_POSITIONS);
        mostRecentCell = key;
        markStageStateDirty();
      };
      if (lastTrailSample) {
        const [x, y, z] = lastTrailSample.position;
        const dx = position[0] - x;
        const dy = position[1] - y;
        const dz = position[2] - z;
        const step = Math.hypot(dx, dy, dz);
        if (step >= 0.5 && step <= 32) {
          const samples = Math.min(MAX_MIDPOINT_SUBCELL_SAMPLES, Math.ceil(step));
          for (let i = 1; i < samples; i += 1) {
            remember(x + dx * i / samples, y + dy * i / samples, z + dz * i / samples);
          }
        }
      }
      remember(...position);
      setBoundedRecent(recentVisitedPositionsBySpace, spaceKey, cells, MAX_TRACKED_SPACES);
      lastTrailSample = { at, spaceKey, position };
    }
    const recordStandaloneVisit = () => {
      if (!position) return;
      const visited = spaceVisitedSet(spaceKey);
      const horizVisited = spaceHorizontalVisitedSet(spaceKey);
      const addedHoriz = horizVisited ? recordVisitedSector(horizVisited, `${Math.floor(position[0] / 16)},${Math.floor(position[2] / 16)}`) : false;
      if ((visited && recordVisitedSector(visited, sectorKey(...position))) || addedHoriz) {
        markSectorAdded(spaceKey, addedHoriz);
      }
    };
    const hasCarriedHoldings = (value: WorldLedger | undefined): value is WorldLedger =>
      value !== undefined && (value.carriedCounts !== undefined || value.carriedDurability !== undefined);
    if (hasCarriedHoldings(ledger)) {
      sessionLedgerStartedAt ??= at;
      const baseline = prevLedger;
      if (
        !baseline ||
        !hasCarriedHoldings(baseline.value) ||
        onlineSegmentLedgerStartedAt === undefined ||
        overlapsOffline(baseline.at)
      ) {
        onlineSegmentLedgerStartedAt = at;
      } else if (
        at >= baseline.at &&
        computeOnlineElapsedMs(onlineSegmentLedgerStartedAt, at, offlineIntervals) > 0
      ) {
        const { losses, durable } = ledgerChanges(baseline.value, ledger, {
          disposedCounts: observation.disposedCounts,
          suppressCountLosses: observation.suppressCountLosses,
        });
        if (durable.length) {
          const identify = resourceIdentity([...durableChanges.keys(), ...resourceKeys(baseline.value), ...resourceKeys(ledger)]);
          for (const { resource: name, ...change } of durable) {
            const resource = identify(name, true);
            if (!resource) continue;
            const local = resource.slice(resource.lastIndexOf(":") + 1);
            const priorKey = !durableChanges.has(resource) && identify(local) === resource ? local : resource;
            const prior = durableChanges.get(priorKey);
            if (!prior && change.delta > 0) continue;
            const changes = prior ?? [];
            if (priorKey !== resource) durableChanges.delete(priorKey);
            changes.push({ ...change, from: baseline.at, at });
            if (changes.length > MAX_DURABLE_CHANGES_PER_RESOURCE) changes.shift();
            setBoundedRecent(durableChanges, resource, changes, MAX_TRACKED_DURABLE_DEPLETIONS);
            stageStateDirty = true;
          }
        }
        if (losses.length) {
          let entry = sessionBurnEntries.at(-1);
          if (entry?.at !== at) {
            entry = { at, totals: new Map() };
            sessionBurnEntries.push(entry);
          }
          const stageElapsed = stageId !== null && baseline.workspaceId === stageId && baseline.space === space &&
            computeOnlineElapsedMs(stageSpaceStartedAt, at, offlineIntervals) > 0;
          for (const loss of losses) {
            addConsumption(entry.totals, loss);
            if (stageElapsed) addConsumption(stageDrainTotals, loss);
            if (approach && outgoingVisit?.stage.workspaceId === baseline.workspaceId &&
              (approachVisit || final?.workspaceId === baseline.workspaceId)) {
              addConsumption(approach.losses, loss);
              stageStateDirty = true;
            }
          }
        }
      }
    }
    if (!hasCarriedHoldings(ledger)) {
      onlineSegmentLedgerStartedAt = undefined;
    }
    prevLedger = ledger && { at, value: ledger, workspaceId: stageId, space };
    pruneConsumption(at, offlineIntervals);
    if (ws === null || ws.lifecycle !== "open") {
      recordStandaloneVisit();
      clearStageVisit();
      return;
    }
    if (ws.horizon === "project") {
      recordStandaloneVisit();
      if (visitWorkspaceId !== ws.workspaceId || visitHorizon !== "project") {
        clearStageVisit();
        visitWorkspaceId = ws.workspaceId;
        visitHorizon = "project";
        stageSpaceStartedAt = at;
        stageStartedAt = at;
      }
      activeWorkspace = ws;
      return;
    }
    if (visitWorkspaceId !== ws.workspaceId || visitHorizon === "project") {
      clearStageVisit();
      visitWorkspaceId = ws.workspaceId;
      visitHorizon = ws.horizon;
      stageSpaceStartedAt = at;
      stageStartedAt = at;
    }
    activeWorkspace = ws;
    visitHorizon = ws.horizon;
    const needs = ws.needs ?? [];
    const priorNeeds = recentStageNeeds.get(ws.workspaceId);
    if ([...recentStageNeeds.keys()].at(-1) !== ws.workspaceId || priorNeeds?.length !== needs.length ||
      needs.some((need, i) => need.resource !== priorNeeds[i].resource ||
        need.quantity !== priorNeeds[i].quantity || need.note !== priorNeeds[i].note)) {
      setBoundedRecent(recentStageNeeds, ws.workspaceId, needs, MAX_RECENT_STAGE_NEEDS);
      stageStateDirty = true;
    }
    let spaceChanged = false;
    if (observedSpace !== undefined && observedSpace !== latestSpace) {
      spaceChanged = latestSpace !== undefined;
      latestSpace = observedSpace;
      stageSpaceStartedAt = at;
      stageDrainTotals.clear();
      stageStateDirty = true;
    }
    if (seenNamedSpace && space === undefined) {
      for (const r of routesBySpace.values()) r.pendingDiscontinuity = "offline";
      route = undefined;
      lastPositionAt = undefined;
      stageDrainTotals.clear();
    } else if (position) {
      if (spaceKey) routesBySpace.delete("");
      const existingRoute = routesBySpace.get(spaceKey);
      const priorCommuteM = existingRoute?.knownCommuteM ?? 0;
      const priorUnvisitedHoriz = existingRoute?.unvisitedHorizontalSectors.size ?? 0;
      const priorUnvisited3D = existingRoute?.unvisitedSectors.size ?? 0;
      const priorFrontierRadiusM = existingRoute?.maxFrontierRadiusM ?? 0;
      const offlineGap = lastPositionAt !== undefined && overlapsOffline(lastPositionAt);
      const discontinuity: DiscontinuityKind | undefined = offlineGap
        ? "offline"
        : spaceChanged && existingRoute !== undefined
          ? "space_return"
          : undefined;
      const hadGap = discontinuity !== undefined || existingRoute?.pendingDiscontinuity !== undefined;
      const elapsedMs = !hadGap && lastPositionAt !== undefined ? at - lastPositionAt : undefined;
      const updated = observePosition(
        existingRoute,
        position,
        spaceVisitedSet(spaceKey),
        spaceHorizontalVisitedSet(spaceKey),
        (addedHorizontal) => markSectorAdded(spaceKey, addedHorizontal),
        discontinuity,
        markStageStateDirty,
        elapsedMs
      );
      if (!hadGap && existingRoute !== undefined) {
        const horizKeyAfter = `${Math.floor(position[0] / 16)},${Math.floor(position[2] / 16)}`;
        const expandedHorizSectors = updated.unvisitedHorizontalSectors.size > priorUnvisitedHoriz;
        const expandedRadiusInUnvisited =
          updated.unvisitedHorizontalSectors.has(horizKeyAfter) &&
          updated.maxFrontierRadiusM - priorFrontierRadiusM >= 16;
        const expandedVerticalSectors =
          updated.unvisitedSectors.size > priorUnvisited3D;
        if (expandedHorizSectors || expandedRadiusInUnvisited || expandedVerticalSectors) {
          lastFrontierExpansionAt = at;
          lastFrontierExpansionRun = totalRuns;
          setbackSinceLastExpansion = false;
        }
      }
      if (approachVisit && approachVisit === outgoingVisit) {
        approachVisit.stage.knownCommuteM += updated.knownCommuteM - priorCommuteM;
      }
      if (!routesBySpace.has(spaceKey) && routesBySpace.size >= MAX_STAGE_ROUTE_SPACES) {
        routesBySpace.delete(routesBySpace.keys().next().value!);
      }
      routesBySpace.set(spaceKey, updated);
      route = updated;
      lastPositionAt = at;
    } else if (space !== undefined) {
      route = routesBySpace.get(spaceKey);
    }
  };

  return {
    observeWorld(observation) {
      ingestWorldSample(observation);
      if (observation.workspace?.lifecycle === "closed" || observation.previousWorkspace?.lifecycle === "closed") {
        evaluateMacroRetrospective(observation.at);
      }
    },

    recordRun(observation) {
      observedRuns++;
      if (observation.hasToolCalls) {
        totalRuns += 1;
        const cutoff = totalRuns - switchWindowRuns;
        unfinishedSwitchRuns = unfinishedSwitchRuns.filter(run => run > cutoff);
        survivalUrgentExemptionRuns = survivalUrgentExemptionRuns.filter(run => run > cutoff);
      }
      const ws = observation.workspace;
      const activeId = ws?.lifecycle === "open" ? ws.workspaceId : null;
      let completedStage = false;
      if (trackedWorkspaceId !== null && trackedHorizon !== "project" && trackedWorkspaceId !== activeId) {
        const final = observation.previousWorkspace?.workspaceId === trackedWorkspaceId
          ? observation.previousWorkspace : ws?.workspaceId === trackedWorkspaceId ? ws : undefined;
        const outgoing = final ? progressSignature(final) : { pendingCount, blockedCount };
        lastUnfinishedStageId = outgoing.pendingCount > 0 ? trackedWorkspaceId : null;
        completedStage = outgoing.pendingCount === 0 && outgoing.blockedCount === 0 &&
          (final ? final.lifecycle === "closed" : trackedChecklistComplete);
      }
      ingestWorldSample(observation, completedStage);
      if (ws === null || ws.lifecycle !== "open") {
        clearStagnation();
        // Evaluated after clearing so a just-ended stage is not reported as still stalled.
        evaluateMacroRetrospective(observation.at);
        escalatedProjectWorkspaceId = null;
        if (hasSeenOpenWorkspace && !escalatedEmptyWorkspace) {
          pendingPlanningEscalation = true;
          escalatedEmptyWorkspace = true;
        }
        return;
      }
      hasSeenOpenWorkspace = true;
      escalatedEmptyWorkspace = false;
      if (ws.horizon === "project") {
        if (escalatedProjectWorkspaceId !== ws.workspaceId) {
          pendingPlanningEscalation = true;
          escalatedProjectWorkspaceId = ws.workspaceId;
        }
      } else {
        escalatedProjectWorkspaceId = null;
      }
      const sig = progressSignature(ws);
      const switchedWorkspace = trackedWorkspaceId !== ws.workspaceId;
      const checklistComplete = ws.horizon !== "project" && (ws.checklist?.length ?? 0) > 0 &&
        sig.pendingCount === 0 && sig.blockedCount === 0;
      const checklistStateChanged = trackedChecklistComplete !== checklistComplete;
      trackedChecklistComplete = checklistComplete;
      if (ws.horizon !== "project" && lastUnfinishedStageId !== null && lastUnfinishedStageId !== ws.workspaceId) {
        const switchRunMark = totalRuns === 0 ? 1 : totalRuns;
        if (ws.switchKind === "survival_urgent" && survivalUrgentExemptionRuns.length === 0) {
          survivalUrgentExemptionRuns.push(switchRunMark);
        } else {
          unfinishedSwitchRuns.push(switchRunMark);
        }
      }
      lastUnfinishedStageId = null;
      const progressed =
        !switchedWorkspace &&
        (sig.doneCount > lastDoneCount ||
          (sig.lastProgressAt !== undefined &&
            (lastProgressAt === undefined || sig.lastProgressAt > lastProgressAt)));

      if (observation.hasToolCalls) {
        stageRuns += 1;
        if (ws.horizon !== "project") stageStateDirty = true;
      }
      trackedHorizon = ws.horizon;
      if (switchedWorkspace || progressed || checklistStateChanged) {
        trackedWorkspaceId = ws.workspaceId;
        lastDoneCount = sig.doneCount;
        lastProgressAt = sig.lastProgressAt ?? ws.createdAt;
        if (progressed) {
          lastChecklistProgressAt = observation.at;
        } else if (switchedWorkspace) {
          lastChecklistProgressAt = undefined;
        }
        runsSinceLastProgress =
          (switchedWorkspace || checklistStateChanged) && !checklistComplete && !progressed && observation.hasToolCalls ? 1 : 0;
        lastMethodRevision = ws.currentMethodRevision;
        methodRevisionsSinceProgress = 0;
        if (
          switchedWorkspace
            ? setbackWorkspaceId !== ws.workspaceId || checklistComplete
            : progressed || checklistStateChanged
        ) {
          setbackWorkspaceId = ws.horizon === "project" ? null : ws.workspaceId;
          setbacksSinceProgress = 0;
          lastSetbackSummarySinceProgress = undefined;
        }
        actionCountsSinceProgress.clear();
        lastSignalAtRuns = -Infinity;
        lastEscalationAtRuns = -Infinity;
        pendingEscalation = false;
      } else {
        if (
          ws.currentMethodRevision !== undefined &&
          lastMethodRevision !== undefined &&
          ws.currentMethodRevision > lastMethodRevision
        ) {
          methodRevisionsSinceProgress += 1;
        }
        if (ws.currentMethodRevision !== undefined) {
          lastMethodRevision = ws.currentMethodRevision;
        }
        if (observation.hasToolCalls) {
          runsSinceLastProgress += 1;
        }
      }

      if (ws.detour === undefined) {
        trackedDetourStartedAt = undefined;
        trackedDetourReason = undefined;
        runsInDetour = 0;
      } else if (
        switchedWorkspace ||
        checklistStateChanged ||
        trackedDetourStartedAt !== ws.detour.startedAt
      ) {
        trackedDetourStartedAt = ws.detour.startedAt;
        trackedDetourReason = ws.detour.reason;
        runsInDetour = observation.hasToolCalls ? 1 : 0;
      } else if (observation.hasToolCalls) {
        runsInDetour += 1;
      }

      blockedCount = sig.blockedCount;
      pendingCount = sig.pendingCount;
      staleSummaryLag =
        ws.summary.length === 0
          ? 0
          : Math.max(0, ws.revision - (ws.summaryRevision ?? 1));

      // Evaluated after progress counters update so `stage_stalled` sees this run's values.
      evaluateMacroRetrospective(observation.at);

      const allBlocked = pendingCount === 0 && blockedCount > 0;
      const gaps = unobservedIntervals(observation.offlineIntervals ?? observedOffline,
        observation.pausedIntervals ?? observedPauses);
      const timeStagnation = isTimeStagnated(observation.at, gaps);
      const thrashingDue =
        unfinishedSwitchRuns.length >= thrashingThreshold &&
        totalRuns - lastThrashingEscalationAtRun >= escalationCooldown;
      const stagnationDue =
        ((runsSinceLastProgress >= stagnationThreshold || timeStagnation) &&
          runsSinceLastProgress - lastEscalationAtRuns >= escalationCooldown) ||
        (allBlocked &&
          runsSinceLastProgress >= allBlockedThreshold &&
          lastEscalationAtRuns < 0);
      if ((!checklistComplete && stagnationDue) || thrashingDue) {
        pendingEscalation = true;
        if (thrashingDue) {
          lastThrashingEscalationAtRun = totalRuns;
        }
      }
    },

    recordExecution(event) {
      if (visitWorkspaceId === null || visitHorizon === "project" ||
        !event.actions.some(action => MOVEMENT_ACTION_RE.test(action))) return;
      stageMovementExecutions++;
      stageStateDirty = true;
      if (event.startedAt !== undefined && event.endedAt !== undefined && event.endedAt > event.startedAt) {
        const gaps = unobservedIntervals(event.offlineIntervals ?? observedOffline, event.pausedIntervals ?? observedPauses);
        stageMovementOnlineMs += computeOnlineElapsedMs(event.startedAt, event.endedAt, gaps);
        if (approachVisit) {
          if (gaps?.length) approachVisit.gaps = mergedIntervals([...approachVisit.gaps, ...gaps], approachVisit.from, Math.max(approachVisit.at, event.endedAt));
          approachVisit.movements.push({ from: event.startedAt, to: event.endedAt });
        }
      }
    },

    recordAction(action) {
      const normalized = action.trim();
      if (normalized.length === 0) return;
      if (visitWorkspaceId !== null && visitHorizon !== "project") {
        if (/(?:^|[._/-])explore_toward$/i.test(normalized)) {
          explored = true;
          stageStateDirty = true;
        }
        if (/(?:^|[._/-])craft(?:$|[._/-])/i.test(normalized)) crafted = true;
        if (/(?:^|[._/-])(?:build|place)(?:$|[._/-])/i.test(normalized)) buildingActions++;
        if (/(?:^|[._/-])(?:gather|mine|excavate|harvest|chop|collect)(?:$|[._/-])/i.test(normalized)) gatheringActions++;
      }
      const existing = actionCountsSinceProgress.get(normalized);
      if (existing !== undefined) {
        actionCountsSinceProgress.set(normalized, existing + 1);
      } else if (actionCountsSinceProgress.size < 64) {
        actionCountsSinceProgress.set(normalized, 1);
      }
    },

    snapshot(now, offlineIntervals) {
      if (trackedWorkspaceId === null) {
        return undefined;
      }
      const onlineMsSinceLastProgress =
        lastProgressAt === undefined
          ? undefined
          : computeOnlineElapsedMs(lastProgressAt, now, offlineIntervals);
      const detourOnlineMs =
        trackedDetourStartedAt === undefined
          ? undefined
          : computeOnlineElapsedMs(trackedDetourStartedAt, now, offlineIntervals);
      const recentActionCounts =
        actionCountsSinceProgress.size === 0
          ? undefined
          : [...actionCountsSinceProgress.entries()]
              .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
              .slice(0, 3)
              .map(([action, count]) => ({ action, count }));
      const hasStageSetbacks =
        trackedHorizon !== "project" &&
        setbackWorkspaceId === trackedWorkspaceId &&
        setbacksSinceProgress > 0;
      return {
        workspaceId: trackedWorkspaceId,
        runsSinceLastProgress,
        ...(methodRevisionsSinceProgress > 0
          ? { methodRevisionsSinceProgress }
          : {}),
        ...(hasStageSetbacks ? { setbacksSinceProgress } : {}),
        ...(hasStageSetbacks && lastSetbackSummarySinceProgress !== undefined
          ? { lastSetbackSummary: lastSetbackSummarySinceProgress }
          : {}),
        ...(recentActionCounts === undefined ? {} : { recentActionCounts }),
        ...(onlineMsSinceLastProgress === undefined
          ? {}
          : { onlineMsSinceLastProgress }),
        blockedCount,
        pendingCount,
        ...(detourOnlineMs === undefined ? {} : { detourOnlineMs }),
        runsInDetour,
        staleSummaryLag,
        activeStageRuns: trackedHorizon === "project" ? 0 : stageRuns,
        recentUnfinishedSwitches: unfinishedSwitchRuns.length,
        switchWindowRuns,
        ...(isActivelyExpandingFrontier(now, offlineIntervals)
          ? { activelyExpandingFrontier: true }
          : {}),
        ...(route !== undefined
          ? { unvisitedHorizontalSectors: route.unvisitedHorizontalSectors.size }
          : {}),
        ...projectFacts(),
      };
    },

    readApproachLedger,
    peekMacroRetrospective,
    noteAffectMilestoneStalled() {
      if (!approach) return false;
      if (options.isMacroRetrospectiveReasonEnabled?.("milestone_stalled") === false) {
        return false;
      }
      if (observedRuns > affectCoveredThroughRun || hasPendingMacroRetrospective()) {
        addReviewReason(approach, "milestone_stalled");
      }
      return true;
    },
    consumeMacroRetrospective(now, offline, paused) {
      const review = peekMacroRetrospective(now, offline, paused);
      if (!review || !approach) return undefined;
      const ledger = approach;
      const {
        pendingMacroRetrospectiveReasons,
        lastRetrospectiveAtStageCount,
        lastRetrospectiveAtOnlineMs: previousLastRetrospectiveAtOnlineMs,
        lastRetrospectiveAtProjectOnlineMs:
          previousLastRetrospectiveAtProjectOnlineMs,
        setbacksAtLastRetrospective: previousSetbacksAtLastRetrospective,
      } = ledger;
      const previousAffectCoverage = affectCoveredThroughRun;
      const previousSetbackSinceLastRetrospective = setbackSinceLastRetrospective;
      ledger.pendingMacroRetrospectiveReasons = [];
      ledger.lastRetrospectiveAtStageCount = review.approachLedger.closedStagesWithoutMilestone;
      ledger.lastRetrospectiveAtOnlineMs = review.approachLedger.totalOnlineMs;
      ledger.lastRetrospectiveAtProjectOnlineMs =
        review.approachLedger.projectSinceLastMilestone?.onlineMs ??
        review.approachLedger.totalOnlineMs;
      ledger.setbacksAtLastRetrospective =
        review.approachLedger.projectSinceLastMilestone?.setbacks ??
        review.approachLedger.setbackCount;
      setbackSinceLastRetrospective = false;
      // Affect is reported after recordRun for the turn about to start.
      affectCoveredThroughRun = observedRuns + 1;
      stageStateDirty = true;
      let restored = false;
      return { ...review, restore() {
        if (restored || approach !== ledger) return;
        restored = true;
        ledger.pendingMacroRetrospectiveReasons = pendingMacroRetrospectiveReasons;
        ledger.lastRetrospectiveAtStageCount = lastRetrospectiveAtStageCount;
        ledger.lastRetrospectiveAtOnlineMs = previousLastRetrospectiveAtOnlineMs;
        ledger.lastRetrospectiveAtProjectOnlineMs =
          previousLastRetrospectiveAtProjectOnlineMs;
        ledger.setbacksAtLastRetrospective = previousSetbacksAtLastRetrospective;
        affectCoveredThroughRun = previousAffectCoverage;
        setbackSinceLastRetrospective = previousSetbackSinceLastRetrospective;
        stageStateDirty = true;
      } };
    },
    markMacroRetrospectiveConsumed(now, offline, paused) {
      if (!approach) return undefined;
      const fact = readApproachLedger(now, offline, paused);
      if (!fact) return undefined;
      const ledger = approach;
      const {
        lastRetrospectiveAtStageCount,
        lastRetrospectiveAtOnlineMs: previousLastRetrospectiveAtOnlineMs,
        lastRetrospectiveAtProjectOnlineMs:
          previousLastRetrospectiveAtProjectOnlineMs,
        setbacksAtLastRetrospective: previousSetbacksAtLastRetrospective,
      } = ledger;
      const previousAffectCoverage = affectCoveredThroughRun;
      const previousSetbackSinceLastRetrospective = setbackSinceLastRetrospective;
      ledger.lastRetrospectiveAtStageCount = fact.closedStagesWithoutMilestone;
      ledger.lastRetrospectiveAtOnlineMs = fact.totalOnlineMs;
      ledger.lastRetrospectiveAtProjectOnlineMs =
        fact.projectSinceLastMilestone?.onlineMs ?? fact.totalOnlineMs;
      ledger.setbacksAtLastRetrospective =
        fact.projectSinceLastMilestone?.setbacks ?? fact.setbackCount;
      setbackSinceLastRetrospective = false;
      affectCoveredThroughRun = observedRuns + 1;
      stageStateDirty = true;
      let restored = false;
      return {
        restore() {
          if (restored || approach !== ledger) return;
          restored = true;
          ledger.lastRetrospectiveAtStageCount = lastRetrospectiveAtStageCount;
          ledger.lastRetrospectiveAtOnlineMs = previousLastRetrospectiveAtOnlineMs;
          ledger.lastRetrospectiveAtProjectOnlineMs =
            previousLastRetrospectiveAtProjectOnlineMs;
          ledger.setbacksAtLastRetrospective = previousSetbacksAtLastRetrospective;
          affectCoveredThroughRun = previousAffectCoverage;
          setbackSinceLastRetrospective = previousSetbackSinceLastRetrospective;
          stageStateDirty = true;
        },
      };
    },
    recordIdleWait(deltaMs) {
      if (!approach || !Number.isFinite(deltaMs) || deltaMs === 0) return;
      const next = Math.max(0, (approach.idleWaitMs ?? 0) + Math.round(deltaMs));
      if (next === 0) delete approach.idleWaitMs;
      else approach.idleWaitMs = next;
      stageStateDirty = true;
    },
    recordSetback(detail) {
      setbackSinceLastExpansion = true;
      setbackSinceLastRetrospective = true;
      pendingSetbackEscalation = true;
      const rawSpace = detail?.space?.trim() || latestSpace || sessionSpace;
      const space = rawSpace && rawSpace.toLowerCase() !== "unknown"
        ? rawSpace.toLowerCase().slice(0, 32)
        : undefined;
      const summary = detail?.summary?.replace(/\s+/g, " ").trim();
      const entry = summary
        ? (space !== undefined ? `[${space}] ${summary}` : summary).slice(0, 120)
        : undefined;
      const targetWsId =
        visitWorkspaceId !== null && visitHorizon !== "project"
          ? visitWorkspaceId
          : trackedWorkspaceId !== null && trackedHorizon !== "project"
            ? trackedWorkspaceId
            : null;
      if (targetWsId !== null) {
        if (setbackWorkspaceId !== targetWsId) {
          setbackWorkspaceId = targetWsId;
          setbacksSinceProgress = 0;
          lastSetbackSummarySinceProgress = undefined;
        }
        setbacksSinceProgress += 1;
        if (entry !== undefined) {
          lastSetbackSummarySinceProgress = entry;
        }
      }
      if (approach) {
        approach.setbackCount++;
        approach.projectSetbackCount = (approach.projectSetbackCount ?? approach.setbackCount - 1) + 1;
        if (space !== undefined) {
          const bySpace = { ...(approach.setbacksBySpace ?? {}) };
          if (bySpace[space] !== undefined || Object.keys(bySpace).length < 8) {
            bySpace[space] = (bySpace[space] ?? 0) + 1;
            approach.setbacksBySpace = bySpace;
          }
        }
        if (entry !== undefined) {
          approach.recentSetbacks = [...(approach.recentSetbacks ?? []), entry].slice(-5);
        }
        const stageId = activeWorkspace && activeWorkspace.horizon !== "project"
          ? activeWorkspace.workspaceId
          : undefined;
        if (stageId !== undefined) {
          const existing = approach.projectInterruptedStageIds ?? [];
          if (!existing.includes(stageId)) {
            approach.projectInterruptedStageIds = [...existing, stageId].slice(-MAX_RECENT_CLOSED_STAGES);
          }
        }
        stageStateDirty = true;
      }
    },

    runtimeFacts(now, offline, paused) {
      const offlineIntervals = unobservedIntervals(offline, paused);
      pruneConsumption(now, offlineIntervals);
      const currentLedger = currentWorldLedger(now, offlineIntervals);
      const sessionRates = sessionLedgerStartedAt === undefined ? undefined : consumptionRates(
        sessionBurnEntries.flatMap(entry => [...entry.totals.values()]), currentLedger,
        hadPrunedBurnEntry ? BURN_WINDOW_MS : Math.max(1, Math.min(BURN_WINDOW_MS, computeOnlineElapsedMs(sessionLedgerStartedAt, now, offlineIntervals))),
        activeWorkspace?.needs ?? [], options.resourceMetrics);
      const durableDepletionFacts = [...durableChanges].flatMap(([resource, changes]) => {
        let depletedCount = 0;
        let replacedCount = 0;
        let unitMaxDurability: number | undefined;
        for (const change of changes) {
          if (change.delta < 0) depletedCount -= change.delta;
          else replacedCount += change.delta;
          unitMaxDurability = change.unitMaxDurability ?? unitMaxDurability;
        }
        if (depletedCount < 2) {
          // A lone recent loss-and-replacement is live evidence; an older single event is a stale zombie.
          const latestAt = changes.at(-1)?.at;
          const recent = latestAt !== undefined &&
            computeOnlineElapsedMs(latestAt, now, offlineIntervals) <= 2 * 60 * 60_000;
          if (!(depletedCount >= 1 && replacedCount >= 1 && recent)) return [];
        }
        return [{ resource, depletedCount, replacedCount, ...(unitMaxDurability !== undefined && { unitMaxDurability }),
          onlineWindowMs: computeOnlineElapsedMs(changes[0].from, now, offlineIntervals) }];
      }).sort((a, b) => b.depletedCount - a.depletedCount || b.replacedCount - a.replacedCount || a.resource.localeCompare(b.resource));
      // Game-agnostic prefix rollup: multi-slot gear families split by item name
      // stay visible when their combined depletion is substantial.
      const durableFamilies = new Map<string, { depletedCount: number; replacedCount: number;
        resources: Set<string>; onlineWindowMs: number }>();
      for (const entry of durableDepletionFacts) {
        const colon = entry.resource.lastIndexOf(":");
        const ns = colon >= 0 ? entry.resource.slice(0, colon + 1) : "";
        const local = colon >= 0 ? entry.resource.slice(colon + 1) : entry.resource;
        const underscore = local.indexOf("_");
        if (underscore <= 0) continue;
        const prefix = ns + local.slice(0, underscore);
        const family = durableFamilies.get(prefix) ??
          { depletedCount: 0, replacedCount: 0, resources: new Set<string>(), onlineWindowMs: 0 };
        family.depletedCount += entry.depletedCount;
        family.replacedCount += entry.replacedCount;
        family.resources.add(entry.resource);
        family.onlineWindowMs = Math.max(family.onlineWindowMs, entry.onlineWindowMs);
        durableFamilies.set(prefix, family);
      }
      const durableFamilyFacts = [...durableFamilies]
        .filter(([, family]) => family.resources.size >= 2 && family.depletedCount >= 4)
        .sort((a, b) => b[1].depletedCount - a[1].depletedCount || a[0].localeCompare(b[0]))
        .slice(0, 1)
        .map(([prefix, family]) => ({ resource: `${prefix}_*`, depletedCount: family.depletedCount,
          replacedCount: family.replacedCount, itemCount: family.resources.size, onlineWindowMs: family.onlineWindowMs }));
      const durableFacts = [...durableDepletionFacts, ...durableFamilyFacts];
      const sessionFacts = sessionRates || durableFacts.length ? {
        ...(sessionRates && { sessionBurnRates: sessionRates }),
        ...(durableFacts.length > 0 && { durableDepletionFacts: durableFacts }),
      } : undefined;
      const snap = this.snapshot(now, offlineIntervals);
      const hasMidRunStageVisit = visitWorkspaceId !== null && visitHorizon !== "project" && snap?.workspaceId !== visitWorkspaceId;
      const effectiveHorizon = hasMidRunStageVisit ? visitHorizon : trackedHorizon;
      const spaceSampleAt = lastSpaceAt;
      const activeSpaceKey = spaceSampleAt !== undefined &&
        offlineIntervals?.some(interval => (interval.to ?? Infinity) > spaceSampleAt && interval.from <= now)
        ? undefined : (latestSpace ?? sessionSpace)?.trim().toLowerCase();
      let spaceFrontierStagnation: WorkspaceRuntimeFacts["spaceFrontierStagnation"];
      let spaceFrontierEnvelope: WorkspaceRuntimeFacts["spaceFrontierEnvelope"];
      if (activeSpaceKey) {
        reconcileIsolatedSpaceOrigin(activeSpaceKey);
        const prior = spaceStagnation.get(activeSpaceKey);
        const current = visitWorkspaceId !== null && effectiveHorizon !== "project" ? routesBySpace.get(activeSpaceKey) : undefined;
        const knownRoute = current && qualifiesKnownRoute(current) ? current : undefined;
        const zeroNewSectorStages = (prior?.zeroNewSectorStages ?? 0) + (knownRoute ? 1 : 0);
        if (zeroNewSectorStages >= 2 && !current?.unvisitedHorizontalSectors.size && !(current && isVerticalShaftProgress(current))) {
          spaceFrontierStagnation = { space: activeSpaceKey, zeroNewSectorStages,
            cumulativeKnownPathM: (prior?.cumulativeKnownPathM ?? 0) + (knownRoute?.cumulativePathM ?? 0),
            totalVisitedSectors: visitedHorizontalSectorsBySpace.get(activeSpaceKey)?.size ?? visitedSectorsBySpace.get(activeSpaceKey)?.size ?? 0 };
        }
        spaceFrontierEnvelope = computeSpaceFrontierEnvelope(
          activeSpaceKey,
          visitedSectorsBySpace.get(activeSpaceKey),
          visitedHorizontalSectorsBySpace.get(activeSpaceKey),
          recentVisitedPositionsBySpace.get(activeSpaceKey),
          spaceOriginBySpace.get(activeSpaceKey),
          current,
        );
      }
      const quantities = new Map<string, number[]>();
      for (const needs of [...recentStageNeeds.values()].reverse()) {
        const seen = new Set<string>();
        for (const need of needs) {
          // Interchangeable consumables normalize to their metric key so alias
          // variants across stages accumulate into one recurrence.
          const metric = resolveResourceMetric(need.resource, options.resourceMetrics);
          const key = metric?.key ?? resolveContributorMetric(need.resource, options.resourceMetrics) ?? normalizeResourceKey(need.resource);
          if (seen.has(key)) continue;
          seen.add(key);
          const prior = quantities.get(key);
          if (prior) prior.push(need.quantity);
          else quantities.set(key, [need.quantity]);
        }
      }
      const recurringResupplyFacts = [...quantities].filter(([, targets]) => targets.length >= 3)
        .map(([resource, targets]) => ({ resource, stageCount: targets.length, quantities: targets.slice(0, 4) }));
      let resupplyStages = 0;
      let resupplyOnlineMs = 0;
      let explorationStages = 0;
      let explorationOnlineMs = 0;
      for (const { goalKind, onlineMs } of recentClosedStages.values()) {
        if (goalKind === "gathering" || goalKind === "production") {
          resupplyStages += 1;
          resupplyOnlineMs += onlineMs;
        } else if (goalKind === "exploration") {
          explorationStages += 1;
          explorationOnlineMs += onlineMs;
        }
      }
      const recentStageMixFact = resupplyStages >= 2 && resupplyOnlineMs >= 120_000
        ? { resupplyStages, resupplyOnlineMs, explorationStages, explorationOnlineMs, windowStages: recentClosedStages.size }
        : undefined;
      const completedResupply = [...reworkStages.values()].filter(stage => stage.status === "completed");
      const reworkOnlineMs = completedResupply.reduce((sum, stage) => sum + stage.onlineMs, 0);
      const projectReworkFact = completedResupply.length >= 2 && reworkOnlineMs >= 120_000
        ? { resupplyStagesSinceParentMilestone: completedResupply.length, resupplyOnlineMs: reworkOnlineMs,
          ...(projectWorkspaceId !== undefined && milestoneDone !== undefined &&
            { parent: { workspaceId: projectWorkspaceId, completedMilestones: milestoneDone } }) } : undefined;
      const rawApproachLedgerFact = readApproachLedger(now, offline, paused);
      const approachLedgerFact =
        rawApproachLedgerFact?.projectWorkspaceId === STANDALONE_APPROACH_SCOPE_ID
          ? undefined
          : rawApproachLedgerFact;
      const storageSummaryFact = (() => {
        const ledger = currentLedger;
        if (!ledger || ledger.storageComplete === false) return undefined;
        const verifiedCount = ledger.verifiedContainers?.size ?? 0;
        const rememberedCount = ledger.rememberedContainerKeys?.size ?? 0;
        if (verifiedCount === 0 && rememberedCount === 0) return undefined;
        const strategicBoundary = activeWorkspace === undefined || activeWorkspace.lifecycle !== "open" ||
          activeWorkspace.horizon === "project";
        if (!strategicBoundary && !hasPendingMacroRetrospective()) return undefined;
        const base = `Storage distribution fact: ${verifiedCount} verified container(s), ` +
          `${rememberedCount} unverified remembered container(s)`;
        const declared = [...new Set([
          ...(activeWorkspace?.needs ?? []).map(need => need.resource),
          ...(rawApproachLedgerFact?.topLosses.map(loss => loss.resource) ?? []),
        ].map(normalizeResourceKey))];
        if (declared.length === 0) return base;
        const storedStock = (resource: string) => {
          const metric = resolveResourceMetric(resource, options.resourceMetrics);
          if (metric) {
            return computeResourceMetricTotal(ledger.verifiedStorageCounts ?? new Map(), metric.definition).total;
          }
          const id = normalizeResourceKey(resource);
          const local = id.slice(id.lastIndexOf(":") + 1);
          let total = 0;
          for (const [name, count] of ledger.verifiedStorageCounts ?? []) {
            const key = normalizeResourceKey(name);
            if (key === id || key.slice(key.lastIndexOf(":") + 1) === local) total += count;
          }
          return total;
        };
        const zero = declared.filter(resource => storedStock(resource) <= 0).length;
        const detail = zero > 0
          ? `; ${zero} of ${declared.length} declared/tracked resources have 0 verified stored stock, ` +
            `${declared.length - zero} with verified stock`
          : `; all ${declared.length} declared/tracked resources have verified stored stock`;
        const fact = `${base}${detail}`;
        return fact.length <= 220 ? fact : `${fact.slice(0, 219)}…`;
      })();
      const historyFacts = recurringResupplyFacts.length > 0 || recentStageMixFact || spaceFrontierStagnation || spaceFrontierEnvelope || projectReworkFact || approachLedgerFact ? {
        ...(approachLedgerFact && { approachLedgerFact }),
        ...(recurringResupplyFacts.length > 0 && { recurringResupplyFacts }),
        ...(recentStageMixFact && { recentStageMixFact }),
        ...(projectReworkFact && { projectReworkFact }),
        ...(spaceFrontierStagnation && { spaceFrontierStagnation }),
        ...(spaceFrontierEnvelope && { spaceFrontierEnvelope }),
      } : undefined;
      const storageFact = storageSummaryFact ? { storageSummaryFact } : undefined;
      if (snap === undefined && !hasMidRunStageVisit) {
        const project = projectFacts();
        if (!unfinishedSwitchRuns.length && !sessionFacts && !project && !historyFacts && !storageFact) return undefined;
        return {
          ...(unfinishedSwitchRuns.length > 0 && { recentUnfinishedSwitches: unfinishedSwitchRuns.length, switchWindowRuns }),
          ...project, ...sessionFacts, ...historyFacts, ...storageFact,
        };
      }
      const priorStageSpaceRoutes = effectiveHorizon !== "project" && activeSpaceKey
        ? [...routesBySpace]
            .filter(([space, r]) => space && space !== activeSpaceKey && r !== route && r.cumulativePathM >= MIN_SPACE_ROUTE_M)
            .sort(([a, first], [b, second]) => second.cumulativePathM - first.cumulativePathM || a.localeCompare(b))
            .map(([space, r]) => ({ ...toRouteLedgerFacts(r), space }))
        : undefined;
      const effectiveStageWorkspaceId = hasMidRunStageVisit ? visitWorkspaceId! : snap!.workspaceId;
      const drain = effectiveHorizon === "project" ? undefined : consumptionRates([...stageDrainTotals.values()],
        currentLedger, Math.max(1, computeOnlineElapsedMs(stageSpaceStartedAt, now, offlineIntervals)),
        undefined, options.resourceMetrics);
      const inferredGoalKind = effectiveHorizon !== "project" && activeWorkspace?.goalKind === undefined
        ? inferGoalKind() : undefined;
      const hasStageSetbacks =
        effectiveHorizon !== "project" &&
        setbackWorkspaceId === effectiveStageWorkspaceId &&
        setbacksSinceProgress > 0;
      return {
        ...sessionFacts,
        ...historyFacts,
        ...storageFact,
        ...(drain && { explorationDrainRates: drain }),
        ...(inferredGoalKind && { inferredGoalKind }),
        onlineNowMs:
          hasMidRunStageVisit ||
          lastProgressAt === undefined ||
          snap?.onlineMsSinceLastProgress === undefined
            ? now
            : lastProgressAt + snap.onlineMsSinceLastProgress,
        runsSinceLastProgress: hasMidRunStageVisit ? 0 : snap!.runsSinceLastProgress,
        ...(!hasMidRunStageVisit && snap?.methodRevisionsSinceProgress !== undefined
          ? { methodRevisionsSinceProgress: snap.methodRevisionsSinceProgress }
          : {}),
        ...(hasStageSetbacks ? { setbacksSinceProgress } : {}),
        ...(hasStageSetbacks && lastSetbackSummarySinceProgress !== undefined
          ? { lastSetbackSummary: lastSetbackSummarySinceProgress }
          : {}),
        ...(!hasMidRunStageVisit && snap?.recentActionCounts !== undefined
          ? { recentActionCounts: snap.recentActionCounts }
          : {}),
        activeStageRuns: hasMidRunStageVisit ? 0 : snap!.activeStageRuns,
        stageWorkspaceId: effectiveStageWorkspaceId,
        ...(effectiveHorizon !== "project" && { stageMovementExecutions, stageMovementOnlineMs }),
        ...(effectiveHorizon !== "project" && route && { stageRouteFacts: toRouteLedgerFacts(route) }),
        ...(priorStageSpaceRoutes?.length && { priorStageSpaceRoutes }),
        stageRuns,
        stageOnlineMs: computeOnlineElapsedMs(stageStartedAt, now, offlineIntervals),
        ...(effectiveHorizon !== "project" && activeSpaceKey !== undefined
          ? { stageSpaceOnlineMs: computeOnlineElapsedMs(stageSpaceStartedAt, now, offlineIntervals) }
          : {}),
        recentUnfinishedSwitches: unfinishedSwitchRuns.length,
        switchWindowRuns,
        ...projectFacts(),
        ...(!hasMidRunStageVisit && snap?.detourOnlineMs !== undefined
          ? { detourOnlineMs: snap.detourOnlineMs }
          : {}),
      };
    },

    signal(now, offlineIntervals) {
      if (
        trackedWorkspaceId !== null &&
        unfinishedSwitchRuns.length >= thrashingThreshold &&
        totalRuns - lastThrashingSignalAtRun >= signalCooldown
      ) {
        lastThrashingSignalAtRun = totalRuns;
        signalSeq += 1;
        const facts: Record<string, unknown> = {
          fact: "goal_switching_thrashing",
          workspaceId: trackedWorkspaceId,
          recentUnfinishedSwitches: unfinishedSwitchRuns.length,
          switchWindowRuns,
          activeStageRuns: trackedHorizon === "project" ? 0 : stageRuns,
          note: "Factual switching report only; brief side-trips can use setDetour/anchors.",
        };
        return {
          id: `session:${options.sessionKey}:goal-progress-facts:${signalSeq}`,
          kind: "event",
          source: "goal_progress_facts",
          summary: JSON.stringify(facts),
          createdAt: now,
        };
      }
      if (pendingProjectMilestones > 0 && stagesCompletedSinceMilestoneProgress >= 3 && totalRuns - lastProjectSignalAtRun >= signalCooldown) {
        lastProjectSignalAtRun = totalRuns;
        const fact = "project_milestone_stagnation";
        return {
          id: `session:${options.sessionKey}:goal-progress-facts:${++signalSeq}`,
          kind: "event",
          source: "goal_progress_facts",
          summary: JSON.stringify({ fact, kind: fact, projectWorkspaceId, stagesCompletedSinceMilestoneProgress, pendingProjectMilestones }),
          createdAt: now,
        };
      }
      if (trackedWorkspaceId === null || !meetsStagnationCondition(now, offlineIntervals)) {
        return undefined;
      }
      const currentProgressCount = Math.max(runsSinceLastProgress, runsInDetour);
      if (currentProgressCount - lastSignalAtRuns < signalCooldown) {
        return undefined;
      }
      lastSignalAtRuns = currentProgressCount;
      signalSeq += 1;
      const snap = this.snapshot(
        now,
        unobservedIntervals(offlineIntervals ?? observedOffline, observedPauses)
      );
      const facts: Record<string, unknown> = {
        fact: "goal_progress_stagnation",
        workspaceId: trackedWorkspaceId,
        runsSinceLastProgress,
        ...(snap?.onlineMsSinceLastProgress === undefined
          ? {}
          : {
              onlineMinutesSinceProgress: Math.round(
                snap.onlineMsSinceLastProgress / 60_000
              ),
            }),
        pendingChecklistItems: pendingCount,
        blockedChecklistItems: blockedCount,
        ...(trackedDetourReason === undefined
          ? {}
          : {
              activeDetour: trackedDetourReason,
              runsInDetour,
              ...(snap?.detourOnlineMs === undefined
                ? {}
                : {
                    detourOnlineMinutes: Math.round(
                      snap.detourOnlineMs / 60_000
                    ),
                  }),
            }),
        ...(staleSummaryLag >= STALE_SUMMARY_REVISION_LAG
          ? { staleSummaryRevisionLag: staleSummaryLag }
          : {}),
        note: "Factual progress report only.",
      };
      return {
        id: `session:${options.sessionKey}:goal-progress-facts:${signalSeq}`,
        kind: "event",
        source: "goal_progress_facts",
        summary: JSON.stringify(facts),
        createdAt: now,
      };
    },

    consumeEscalation() {
      if (pendingEscalation) {
        pendingEscalation = false;
        pendingPlanningEscalation = false;
        pendingSetbackEscalation = false;
        lastEscalationAtRuns = runsSinceLastProgress;
        return true;
      }
      if (pendingPlanningEscalation) {
        pendingPlanningEscalation = false;
        pendingSetbackEscalation = false;
        return true;
      }
      if (pendingSetbackEscalation) {
        pendingSetbackEscalation = false;
        return true;
      }
      return false;
    },

    consumePlanningEscalation() {
      if (pendingPlanningEscalation) {
        pendingPlanningEscalation = false;
        return true;
      }
      return false;
    },

    readVisitedPositions(space = latestSpace ?? sessionSpace) {
      const key = space?.trim().toLowerCase() ?? "";
      return [...(recentVisitedPositionsBySpace.get(key)?.values() ?? [])].map(([x, y, z]) => [x, y, z]);
    },

    exportVisitedSectors() {
      const out: Record<string, string[]> = {};
      for (const [space, set] of visitedSectorsBySpace) {
        if (set.size > 0) out[space] = [...set];
      }
      return out;
    },

    exportExplorationLedger(updatedAt) {
      const visitedPositions = [...recentVisitedPositionsBySpace.keys()]
        .map(space => [space, this.readVisitedPositions(space)] as const);
      const history: ExplorationLedgerFile = {
        formatVersion: 1, updatedAt, spaces: this.exportVisitedSectors(),
        ...(approach && { approachLedger: {
          ...approach, doneMilestoneIds: [...approach.doneMilestoneIds],
          ...(approach.projectInterruptedStageIds !== undefined && {
            projectInterruptedStageIds: [...approach.projectInterruptedStageIds],
          }),
          pendingMacroRetrospective: approach.pendingMacroRetrospectiveReasons.length > 0,
          pendingMacroRetrospectiveReasons: [...approach.pendingMacroRetrospectiveReasons],
          losses: Array.from(approach.losses.values(), loss => ({ ...loss })),
          // Checkpoint through the last observation. A new visit starts after reconnecting.
          stages: Array.from(approach.stages.values(), stage => {
            if (approachVisit?.stage !== stage) {
              return { ...stage, detourStarts: [...stage.detourStarts] };
            }
            const effectiveKind = activeWorkspace?.goalKind ?? inferGoalKind() ?? stage.goalKind;
            const liveUpkeep =
              effectiveKind === "general" &&
              !isPrerequisiteMilestoneStage(stage, approach!.targetMilestoneId) &&
              isObservedGeneralUpkeep();
            const { observedUpkeep: _prevUpkeep, ...restStage } = stage;
            return {
              ...restStage,
              detourStarts: [...stage.detourStarts],
              goalKind: effectiveKind,
              ...(liveUpkeep && { observedUpkeep: true }),
              ...visitDurations(approachVisit, undefined, unobservedIntervals(observedOffline, observedPauses)),
            };
          }),
        } }),
        ...(spaceOriginBySpace.size > 0 && { spaceOrigins: Object.fromEntries(spaceOriginBySpace) }),
        ...(visitedPositions.length > 0 && { visitedPositions: Object.fromEntries(visitedPositions) }),
        ...(spaceStagnation.size > 0 && { spaceStagnation: Object.fromEntries(spaceStagnation) }),
        ...(recentStageNeeds.size > 0 && { recentStageNeeds: [...recentStageNeeds].map(([workspaceId, needs]) => ({ workspaceId, needs })) }),
        ...(recentClosedStages.size > 0 && { recentClosedStages: [...recentClosedStages.values()] }),
        ...(durableChanges.size > 0 && { durableDepletions: [...durableChanges].map(([resource, changes]) => ({ resource, changes: [...changes] })) }),
        ...((projectWorkspaceId || reworkStages.size || (visitWorkspaceId && reworkSince !== undefined)) && {
          projectRework: { parentWorkspaceId: projectWorkspaceId, completedMilestones: milestoneDone, since: reworkSince,
            stages: [...reworkStages].map(([workspaceId, stage]) => ({ workspaceId, ...stage })) },
        }),
      };
      if (visitWorkspaceId === null || visitHorizon === "project") return history;
      const routes: Record<string, PersistedStageRoute> = {};
      for (const [spaceKey, r] of routesBySpace) {
        const recentVisitedPositions = this.readVisitedPositions(spaceKey).slice(-MAX_PERSISTED_VISITED_POSITIONS);
        const distinctHorizontal = hasDistinctHorizontalSets(r);
        routes[spaceKey] = {
          origin: [r.origin[0], r.origin[1], r.origin[2]],
          last: [r.last[0], r.last[1], r.last[2]],
          cumulativePathM: r.cumulativePathM,
          ...(r.horizontalPathM !== r.cumulativePathM && { horizontalPathM: r.horizontalPathM }),
          knownCommuteM: r.knownCommuteM,
          unvisitedPathM: r.unvisitedPathM,
          ...(r.firstUnvisitedOrigin && { firstUnvisitedOrigin: [r.firstUnvisitedOrigin[0], r.firstUnvisitedOrigin[1], r.firstUnvisitedOrigin[2]] }),
          unvisitedSpanM: r.unvisitedSpanM,
          ...(r.furthestUnvisitedPosition && { furthestUnvisitedPosition: [r.furthestUnvisitedPosition[0], r.furthestUnvisitedPosition[1], r.furthestUnvisitedPosition[2]] }),
          netDisplacementM: r.netDisplacementM,
          maxFrontierRadiusM: r.maxFrontierRadiusM,
          furthestPosition: [r.furthestPosition[0], r.furthestPosition[1], r.furthestPosition[2]],
          lastSector: r.lastSector,
          revisitedSectors: r.revisitedSectors,
          sectorEntries: [...r.sectorEntries.entries()].slice(-MAX_PERSISTED_STAGE_SECTORS),
          unvisitedSectors: [...r.unvisitedSectors].slice(-MAX_PERSISTED_STAGE_SECTORS),
          priorVisitedSectors: [...r.priorVisitedSectors].slice(-MAX_PERSISTED_STAGE_SECTORS),
          ...(distinctHorizontal && {
            unvisitedHorizontalSectors: [...r.unvisitedHorizontalSectors].slice(-MAX_PERSISTED_STAGE_SECTORS),
            priorHorizontalSectors: [...r.priorHorizontalSectors].slice(-MAX_PERSISTED_STAGE_SECTORS),
          }),
          ...(r.exitedSubcells.size > 0 && { exitedSubcells: [...r.exitedSubcells].slice(-MAX_PERSISTED_SUBCELLS) }),
          lastSubcell: r.lastSubcell,
          ...(recentVisitedPositions.length && { recentVisitedPositions }),
        };
      }
      return {
        ...history,
        activeStage: {
          workspaceId: visitWorkspaceId,
          ...(visitHorizon !== undefined && { horizon: visitHorizon }),
          startedAt: stageStartedAt,
          spaceStartedAt: stageSpaceStartedAt,
          runs: stageRuns,
          movementExecutions: stageMovementExecutions,
          movementOnlineMs: stageMovementOnlineMs,
          ...(latestSpace !== undefined && { latestSpace }),
          ...(explored && { explored: true }),
          routes,
        },
      };
    },

    consumeVisitedDirty(flushOptions) {
      const minInterval = flushOptions?.minStageIntervalMs ?? DEFAULT_STAGE_FLUSH_INTERVAL_MS;
      const stageDue = stageStateDirty && (
        flushOptions?.force === true ||
        (flushOptions?.now !== undefined && (lastFlushAt === undefined || flushOptions.now - lastFlushAt >= minInterval))
      );
      if (!visitedDirty && !stageDue) {
        return false;
      }
      visitedDirty = false;
      stageStateDirty = false;
      if (flushOptions?.now !== undefined) {
        lastFlushAt = flushOptions.now;
      }
      return true;
    },

    markStagesClosed(workspaceIds, closeOptions) {
      if (!approach || workspaceIds.length === 0) return 0;
      if (closeOptions?.offlineIntervals !== undefined) {
        observedOffline = closeOptions.offlineIntervals;
      }
      if (closeOptions?.pausedIntervals !== undefined) {
        observedPauses = closeOptions.pausedIntervals;
      }
      const gaps = unobservedIntervals(observedOffline, observedPauses);
      let closedCount = 0;
      for (const workspaceId of workspaceIds) {
        const stage = approach.stages.get(workspaceId);
        if (!stage || stage.closed) continue;
        if (approachVisit?.stage === stage) {
          Object.assign(
            stage,
            visitDurations(approachVisit, closeOptions?.at, gaps),
          );
          approachVisit = undefined;
        }
        stage.closed = true;
        stageStateDirty = true;
        closedCount += 1;
      }
      if (closedCount > 0 && closeOptions?.at !== undefined) {
        evaluateMacroRetrospective(closeOptions.at);
      }
      return closedCount;
    },

    reset() {
      clearState();
      options.onMacroRetrospectiveApproachReset?.();
    },
  };
}
