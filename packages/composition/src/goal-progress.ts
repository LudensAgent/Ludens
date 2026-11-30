/**
 * Game-agnostic goal-level progress and stagnation fact tracker.
 *
 * Tracks checklist progress, observed stage routes, terminal movement, and
 * online inventory losses. The active workspace scopes its facts and the
 * bounded deliberate-mode escalation hint.
 */

import type { ContextSignal } from "@ludens/core/context";
import {
  STALE_SUMMARY_REVISION_LAG,
  type AssetDurabilityReading,
  type WorkingContext,
  type WorkspaceResourceRateEntry,
  type WorkspaceRuntimeFacts,
} from "@ludens/core/context-state";

export interface OfflineTimeInterval {
  readonly from: number;
  readonly to?: number;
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
  /** Sliding window in runs used to detect repeated unfinished stage switching. */
  readonly switchWindowRuns?: number;
  /** Unfinished stage switches within `switchWindowRuns` before emitting thrashing facts & escalating. */
  readonly thrashingSwitchesThreshold?: number;
  readonly sessionKey: string;
  /** Previously persisted visited coarse sectors keyed by normalized space id. */
  readonly initialVisitedSectors?: Readonly<Record<string, readonly string[]>>;
}

export interface GoalProgressWorldObservation {
  readonly workspace: WorkingContext | null;
  readonly at: number;
  readonly offlineIntervals?: readonly OfflineTimeInterval[];
  readonly currentPosition?: Position;
  readonly currentSpace?: string;
  readonly worldLedger?: WorldLedger;
}

export interface GoalProgressRunObservation extends GoalProgressWorldObservation {
  readonly previousWorkspace?: WorkingContext | null;
  readonly parentProject?: WorkingContext | null;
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
  readonly carriedDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly carriedDurabilityCoveredCounts?: ReadonlyMap<string, number>;
  readonly verifiedStorageCounts?: ReadonlyMap<string, number>;
  readonly verifiedStorageDurability?: ReadonlyMap<string, AssetDurabilityReading>;
  readonly rememberedStorageCounts?: ReadonlyMap<string, number>;
  readonly storageComplete?: boolean;
}

interface ConsumptionTotal {
  resource: string;
  kind: WorkspaceResourceRateEntry["kind"];
  consumed: number;
}

const BURN_WINDOW_MS = 30 * 60_000;

function addConsumption(totals: Map<string, ConsumptionTotal>, loss: ConsumptionTotal) {
  const key = `${loss.kind}:${loss.resource}`;
  const prior = totals.get(key);
  if (prior) prior.consumed += loss.consumed;
  else totals.set(key, { ...loss });
}

export function normalizeResourceKey(resource: string) {
  return resource.trim().toLowerCase().replace(/[\s-]+/g, "_");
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
  const addWear = (a: AssetDurabilityReading, b: AssetDurabilityReading) => ({
    remaining: a.remaining + b.remaining, maximum: a.maximum + b.maximum, stacks: a.stacks + b.stacks,
  });
  return {
    carriedCounts: index(ledger.carriedCounts, add), verifiedStorageCounts: index(ledger.verifiedStorageCounts, add),
    carriedDurability: index(ledger.carriedDurability, addWear), verifiedStorageDurability: index(ledger.verifiedStorageDurability, addWear),
    rememberedStorageCounts: index(ledger.rememberedStorageCounts, add),
  };
}

function ledgerLosses(before: WorldLedger, after: WorldLedger) {
  const losses: ConsumptionTotal[] = [];
  if (before.storageComplete === false || after.storageComplete === false) return losses;
  const identify = resourceIdentity([...resourceKeys(before), ...resourceKeys(after)]);
  const forTransfer = (name: string) => identify(name, true);
  const prev = indexLedger(before, forTransfer);
  const curr = indexLedger(after, forTransfer);
  const changingCoverage = new Set<string>();
  const incompleteWear = new Set<string>();
  // Legacy aggregate samples represent one container for the duration of their coverage.
  const containers = (ledger: WorldLedger) => ledger.verifiedContainers ?? new Map<string, VerifiedContainer>(
    ledger.verifiedStorageCounts ? [["", { counts: ledger.verifiedStorageCounts, durability: ledger.verifiedStorageDurability }]] : []);
  const priorContainers = containers(before);
  const nextContainers = containers(after);
  if ([...priorContainers.keys()].some(key => !nextContainers.has(key))) return losses;
  for (const sample of [priorContainers, nextContainers]) {
    for (const [key, container] of sample) {
      for (const [name, count] of container.counts) {
        const id = forTransfer(name);
        if (!id || count <= 0) continue;
        if (!priorContainers.has(key)) changingCoverage.add(id);
        // Without explicit copy coverage a stack reading proves at least one measured copy.
        const covered = container.durabilityCoveredCounts?.get(name) ?? container.durability?.get(name)?.stacks ?? 0;
        if (covered < count) incompleteWear.add(id);
      }
    }
  }
  for (const ledger of [before, after]) {
    for (const [name, count] of ledger.carriedCounts ?? []) {
      const id = forTransfer(name);
      const covered = ledger.carriedDurabilityCoveredCounts?.get(name) ?? ledger.carriedDurability?.get(name)?.stacks ?? 0;
      if (id && covered < count) incompleteWear.add(id);
    }
  }
  if (prev.carriedCounts && curr.carriedCounts) {
    for (const id of new Set([...prev.carriedCounts.keys(), ...(prev.verifiedStorageCounts?.keys() ?? [])])) {
      if (changingCoverage.has(id)) continue;
      const totalBefore = (prev.carriedCounts.get(id) ?? 0) + (prev.verifiedStorageCounts?.get(id) ?? 0);
      const totalAfter = (curr.carriedCounts.get(id) ?? 0) + (curr.verifiedStorageCounts?.get(id) ?? 0);
      if (totalBefore > totalAfter) losses.push({ resource: id, kind: "count", consumed: totalBefore - totalAfter });
    }
  }
  if (prev.carriedDurability && curr.carriedDurability) {
    for (const id of new Set([...prev.carriedDurability.keys(), ...(prev.verifiedStorageDurability?.keys() ?? [])])) {
      if (changingCoverage.has(id) || incompleteWear.has(id)) continue;
      const totalBefore = (prev.carriedDurability.get(id)?.remaining ?? 0) + (prev.verifiedStorageDurability?.get(id)?.remaining ?? 0);
      const totalAfter = (curr.carriedDurability.get(id)?.remaining ?? 0) + (curr.verifiedStorageDurability?.get(id)?.remaining ?? 0);
      if (totalBefore > totalAfter) losses.push({ resource: id, kind: "durability", consumed: totalBefore - totalAfter });
    }
  }
  return losses;
}

function consumptionRates(events: readonly ConsumptionTotal[], latest: WorldLedger | undefined, onlineWindowMs: number,
  needs?: WorkingContext["needs"]): WorkspaceResourceRateEntry[] | undefined {
  if (!events.length) return undefined;
  const identify = resourceIdentity([...resourceKeys(latest ?? {}, true), ...events.map(event => event.resource)]);
  const stock = indexLedger(latest ?? {}, identify);
  const targets = new Set(needs?.map(need => identify(need.resource)));
  const totals = new Map<string, WorkspaceResourceRateEntry>();
  for (const event of events) {
    const id = identify(event.resource);
    const resource = id ?? event.resource;
    const { kind } = event;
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
  return [...totals.values()].sort((a, b) => Number(targets.has(b.resource)) - Number(targets.has(a.resource)) ||
    b.consumed - a.consumed || a.resource.localeCompare(b.resource));
}

const MAX_TRACKED_SPACES = 32;
const MAX_VISITED_SECTORS_PER_SPACE = 16_384;
const SECTOR_KEY_RE = /^-?\d+,-?\d+$/;

function recordVisitedSector(spaceVisited: Set<string>, sector: string): boolean {
  if (spaceVisited.has(sector)) return false;
  if (spaceVisited.size >= MAX_VISITED_SECTORS_PER_SPACE) {
    spaceVisited.delete(spaceVisited.values().next().value!);
  }
  spaceVisited.add(sector);
  return true;
}

interface StageTrajectory {
  origin: Position;
  last: Position;
  cumulativePathM: number;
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
}

function observePosition(
  route: StageTrajectory | undefined,
  position: Position,
  spaceVisited?: Set<string>,
  onSectorAdded?: () => void
): StageTrajectory {
  const [x, y, z] = position;
  const sector = `${Math.floor(x / 16)},${Math.floor(z / 16)}`;
  const classifySector = (unvisited: Set<string>, priorVisited: Set<string>): boolean => {
    if (!spaceVisited) return true;
    if (unvisited.has(sector)) return true;
    if (priorVisited.has(sector)) return false;
    if (spaceVisited.has(sector)) {
      priorVisited.add(sector);
      return false;
    }
    unvisited.add(sector);
    if (recordVisitedSector(spaceVisited, sector)) onSectorAdded?.();
    return true;
  };
  if (!route) {
    const unvisitedSectors = new Set<string>();
    const priorVisitedSectors = new Set<string>();
    const inUnvisited = classifySector(unvisitedSectors, priorVisitedSectors);
    return {
      origin: position,
      last: position,
      cumulativePathM: 0,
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
    };
  }
  const prevLast = route.last;
  const inUnvisited = classifySector(route.unvisitedSectors, route.priorVisitedSectors);
  const step = Math.hypot(x - prevLast[0], y - prevLast[1], z - prevLast[2]);
  if (step >= 0.5) {
    route.cumulativePathM += step;
    if (inUnvisited) route.unvisitedPathM += step;
    else route.knownCommuteM += step;
    route.last = position;
  }
  if (inUnvisited) {
    if (!route.firstUnvisitedOrigin) {
      route.firstUnvisitedOrigin = prevLast;
      route.furthestUnvisitedPosition = position;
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
  }
  route.netDisplacementM = Math.hypot(x - route.origin[0], y - route.origin[1], z - route.origin[2]);
  if (route.netDisplacementM > route.maxFrontierRadiusM) {
    route.maxFrontierRadiusM = route.netDisplacementM;
    route.furthestPosition = position;
  }
  if (sector !== route.lastSector) {
    const entries = route.sectorEntries.get(sector) ?? 0;
    route.sectorEntries.set(sector, entries + 1);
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
}

export interface GoalProgressTracker {
  observeWorld(observation: GoalProgressWorldObservation): void;
  recordRun(observation: GoalProgressRunObservation): void;
  recordAction(action: string): void;
  recordExecution(event: {
    readonly actions: readonly string[];
    readonly startedAt?: number;
    readonly endedAt?: number;
    readonly status: "completed" | "failed" | "cancelled";
    readonly offlineIntervals?: readonly OfflineTimeInterval[];
  }): void;
  snapshot(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): GoalProgressSnapshot | undefined;
  runtimeFacts(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): (Partial<WorkspaceRuntimeFacts> & ProjectMilestoneFacts) | undefined;
  signal(
    now: number,
    offlineIntervals?: readonly OfflineTimeInterval[]
  ): ContextSignal | undefined;
  consumeEscalation(): boolean;
  exportVisitedSectors(): Record<string, string[]>;
  consumeVisitedDirty(): boolean;
  reset(): void;
}

const DEFAULT_STAGNATION_RUNS = 30;
const DEFAULT_DETOUR_RUNS = 10;
const DEFAULT_ALL_BLOCKED_RUNS = 4;
const DEFAULT_SIGNAL_COOLDOWN_RUNS = 10;
const DEFAULT_ESCALATION_COOLDOWN_RUNS = 12;
const DEFAULT_SWITCH_WINDOW_RUNS = 30;
const DEFAULT_THRASHING_SWITCHES = 3;
const MOVEMENT_ACTION_RE = /(?:^|[._/-])(?:travel_to|walk_waypoints|move(?:[._-]?step|[._-]?to)?|approach|explore_toward|descend|ascend|swim|pillar|navigate)$/i;

/**
 * Computes online elapsed milliseconds between `from` and `to`, subtracting
 * any overlapping offline intervals. Never counts offline time as gameplay.
 */
export function computeOnlineElapsedMs(
  from: number,
  to: number,
  offlineIntervals?: readonly OfflineTimeInterval[]
): number {
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
    return 0;
  }
  let offlineMs = 0;
  if (offlineIntervals !== undefined && offlineIntervals.length > 0) {
    const merged: Array<{ start: number; end: number }> = [];
    const sorted = offlineIntervals
      .map((interval) => ({
        start: Math.max(from, interval.from),
        end: Math.min(to, interval.to ?? to),
      }))
      .filter((interval) => interval.end > interval.start)
      .sort((a, b) => a.start - b.start);
    for (const current of sorted) {
      const prev = merged[merged.length - 1];
      if (prev !== undefined && current.start <= prev.end) {
        prev.end = Math.max(prev.end, current.end);
      } else {
        merged.push({ ...current });
      }
    }
    for (const interval of merged) {
      offlineMs += interval.end - interval.start;
    }
  }
  return Math.max(0, to - from - offlineMs);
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

  let trackedWorkspaceId: string | null = null;
  let trackedHorizon: WorkingContext["horizon"];
  let trackedChecklistComplete = false;
  let lastUnfinishedStageId: string | null = null;
  let lastDoneCount = 0;
  let lastProgressAt: number | undefined;
  let runsSinceLastProgress = 0;
  let lastMethodRevision: number | undefined;
  let methodRevisionsSinceProgress = 0;
  const actionCountsSinceProgress = new Map<string, number>();
  let stageStartedAt = 0;
  let stageMovementExecutions = 0;
  let stageMovementOnlineMs = 0;
  let latestSpace: string | undefined;
  let route: StageTrajectory | undefined;
  let stageSpaceStartedAt = 0;
  let lastPositionAt: number | undefined;
  const stageDrainTotals = new Map<string, ConsumptionTotal>();
  let activeWorkspace: WorkingContext | undefined;
  const recentStageNeeds = new Map<string, NonNullable<WorkingContext["needs"]>>();
  let explored = false;
  let crafted = false;
  let gatheringActions = 0;
  let buildingActions = 0;
  let prevLedger: { at: number; value: WorldLedger; workspaceId: string | null; space?: string } | undefined;
  let sessionLedgerStartedAt: number | undefined;
  let onlineSegmentLedgerStartedAt: number | undefined;
  const sessionBurnEntries: { at: number; totals: Map<string, ConsumptionTotal> }[] = [];
  let hadPrunedBurnEntry = false;
  const pruneConsumption = (now: number, offline?: readonly OfflineTimeInterval[]) => {
    while (sessionBurnEntries.length && computeOnlineElapsedMs(sessionBurnEntries[0].at, now, offline) >= BURN_WINDOW_MS) {
      sessionBurnEntries.shift();
      hadPrunedBurnEntry = true;
    }
  };
  let stageRuns = 0;
  let totalRuns = 0;
  let unfinishedSwitchRuns: number[] = [];
  let survivalUrgentExemptionRuns: number[] = [];
  let projectWorkspaceId: string | undefined;
  let milestoneDone = 0;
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
  let hasSeenOpenWorkspace = false;
  let escalatedEmptyWorkspace = false;
  let escalatedProjectWorkspaceId: string | null = null;
  let signalSeq = 0;

  let visitWorkspaceId: string | null = null;
  let visitHorizon: WorkingContext["horizon"];
  const clearStageVisit = () => {
    visitWorkspaceId = null;
    visitHorizon = undefined;
    stageMovementExecutions = 0;
    stageMovementOnlineMs = 0;
    latestSpace = undefined;
    activeWorkspace = undefined;
    explored = false;
    crafted = false;
    gatheringActions = 0;
    buildingActions = 0;
    route = undefined;
    lastPositionAt = undefined;
    stageDrainTotals.clear();
  };
  const clearStagnation = (): void => {
    clearStageVisit();
    trackedWorkspaceId = null;
    trackedHorizon = undefined;
    trackedChecklistComplete = false;
    lastDoneCount = 0;
    lastProgressAt = undefined;
    runsSinceLastProgress = 0;
    lastMethodRevision = undefined;
    methodRevisionsSinceProgress = 0;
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

  const visitedSectorsBySpace = new Map<string, Set<string>>();
  let seenNamedSpace = false;
  let visitedDirty = false;
  if (options.initialVisitedSectors) {
    for (const [rawSpace, sectors] of Object.entries(options.initialVisitedSectors)) {
      if (!Array.isArray(sectors) || sectors.length === 0) continue;
      const key = rawSpace.trim().toLowerCase();
      if (key) seenNamedSpace = true;
      if (visitedSectorsBySpace.size >= MAX_TRACKED_SPACES && !visitedSectorsBySpace.has(key)) continue;
      const set = visitedSectorsBySpace.get(key) ?? new Set<string>();
      for (const s of sectors) {
        if (typeof s === "string" && SECTOR_KEY_RE.test(s)) recordVisitedSector(set, s);
      }
      if (set.size > 0) visitedSectorsBySpace.set(key, set);
    }
    if (seenNamedSpace) visitedSectorsBySpace.delete("");
  }
  const markVisitedDirty = () => {
    visitedDirty = true;
  };
  let sessionSpace: string | undefined;
  let lastSpaceAt: number | undefined;
  const spaceVisitedSet = (rawSpace: string | undefined): Set<string> | undefined => {
    const key = rawSpace?.trim().toLowerCase();
    if (key) {
      let set = visitedSectorsBySpace.get(key);
      if (!set) {
        if (visitedSectorsBySpace.size >= MAX_TRACKED_SPACES) {
          visitedSectorsBySpace.delete(visitedSectorsBySpace.keys().next().value!);
        }
        set = new Set();
        visitedSectorsBySpace.set(key, set);
      }
      return set;
    }
    if (seenNamedSpace) return undefined;
    let fallback = visitedSectorsBySpace.get("");
    if (!fallback) {
      fallback = new Set();
      visitedSectorsBySpace.set("", fallback);
    }
    return fallback;
  };

  const clearState = (): void => {
    clearStagnation();
    visitedSectorsBySpace.clear();
    seenNamedSpace = false;
    visitedDirty = false;
    sessionSpace = undefined;
    lastSpaceAt = undefined;
    prevLedger = undefined;
    sessionLedgerStartedAt = undefined;
    onlineSegmentLedgerStartedAt = undefined;
    sessionBurnEntries.length = 0;
    hadPrunedBurnEntry = false;
    recentStageNeeds.clear();
    totalRuns = 0;
    unfinishedSwitchRuns = [];
    survivalUrgentExemptionRuns = [];
    lastUnfinishedStageId = null;
    projectWorkspaceId = undefined;
    milestoneDone = 0;
    pendingProjectMilestones = 0;
    stagesCompletedSinceMilestoneProgress = 0;
    lastProjectSignalAtRun = -Infinity;
    lastThrashingSignalAtRun = -Infinity;
    lastThrashingEscalationAtRun = -Infinity;
    pendingPlanningEscalation = false;
    hasSeenOpenWorkspace = false;
    escalatedEmptyWorkspace = false;
    escalatedProjectWorkspaceId = null;
  };

  const meetsStagnationCondition = (): boolean => {
    if (trackedChecklistComplete) return false;
    const allBlocked = pendingCount === 0 && blockedCount > 0;
    return (
      runsSinceLastProgress >= stagnationThreshold ||
      runsInDetour >= detourThreshold ||
      (allBlocked && runsSinceLastProgress >= allBlockedThreshold)
    );
  };

  const projectFacts = () => stagesCompletedSinceMilestoneProgress > 0 && pendingProjectMilestones > 0
    ? { stagesCompletedSinceMilestoneProgress, pendingProjectMilestones } : undefined;

  const ingestWorldSample = (observation: GoalProgressWorldObservation): void => {
    const ws = observation.workspace;
    const activeId = ws?.lifecycle === "open" ? ws.workspaceId : null;
    const ledger = observation.worldLedger;
    const { at, offlineIntervals } = observation;
    const stageId = ws?.horizon === "project" ? null : activeId;
    const overlapsOffline = (since: number) => offlineIntervals?.some(interval => (interval.to ?? Infinity) > since && interval.from <= at);
    const rawSpace = observation.currentSpace?.trim();
    const observedSpace = rawSpace && rawSpace.toLowerCase() !== "unknown" ? rawSpace : undefined;
    if (observedSpace !== undefined) {
      if (!seenNamedSpace) {
        seenNamedSpace = true;
        visitedSectorsBySpace.delete("");
      }
      sessionSpace = observedSpace;
      lastSpaceAt = at;
    } else if (lastSpaceAt !== undefined && overlapsOffline(lastSpaceAt)) {
      sessionSpace = undefined;
      latestSpace = undefined;
      lastSpaceAt = undefined;
    }
    const space = observedSpace ?? (visitWorkspaceId === stageId ? latestSpace : undefined) ?? sessionSpace;
    const recordStandaloneVisit = () => {
      if (!observation.currentPosition?.every(Number.isFinite)) return;
      const visited = spaceVisitedSet(space);
      if (visited) {
        const [x, , z] = observation.currentPosition;
        if (recordVisitedSector(visited, `${Math.floor(x / 16)},${Math.floor(z / 16)}`)) markVisitedDirty();
      }
    };
    if (ledger && (ledger.carriedCounts || ledger.carriedDurability)) {
      sessionLedgerStartedAt ??= at;
      const baseline = prevLedger;
      if (!baseline || overlapsOffline(baseline.at)) {
        onlineSegmentLedgerStartedAt = at;
      } else if (
        at >= baseline.at &&
        onlineSegmentLedgerStartedAt !== undefined &&
        computeOnlineElapsedMs(onlineSegmentLedgerStartedAt, at, offlineIntervals) > 0
      ) {
        const losses = ledgerLosses(baseline.value, ledger);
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
          }
        }
      }
    }
    if (!ledger) {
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
      if (visitWorkspaceId !== ws.workspaceId) {
        clearStageVisit();
        visitWorkspaceId = ws.workspaceId;
        visitHorizon = "project";
        stageSpaceStartedAt = at;
        stageStartedAt = at;
      }
      activeWorkspace = ws;
      return;
    }
    if (visitWorkspaceId !== ws.workspaceId) {
      clearStageVisit();
      visitWorkspaceId = ws.workspaceId;
      visitHorizon = ws.horizon;
      stageSpaceStartedAt = at;
      stageStartedAt = at;
    }
    activeWorkspace = ws;
    visitHorizon = ws.horizon;
    recentStageNeeds.delete(ws.workspaceId);
    recentStageNeeds.set(ws.workspaceId, ws.needs ?? []);
    if (recentStageNeeds.size > 12) recentStageNeeds.delete(recentStageNeeds.keys().next().value!);
    if (observedSpace !== undefined && observedSpace !== latestSpace) {
      latestSpace = observedSpace;
      stageSpaceStartedAt = at;
      route = undefined;
      lastPositionAt = undefined;
      stageDrainTotals.clear();
    }
    if (seenNamedSpace && space === undefined) {
      route = undefined;
      lastPositionAt = undefined;
      stageDrainTotals.clear();
    } else if (observation.currentPosition?.every(Number.isFinite)) {
      if (lastPositionAt !== undefined && overlapsOffline(lastPositionAt)) route = undefined;
      route = observePosition(route, observation.currentPosition, spaceVisitedSet(space), markVisitedDirty);
      lastPositionAt = at;
    }
  };

  return {
    observeWorld(observation) {
      ingestWorldSample(observation);
    },

    recordRun(observation) {
      if (observation.hasToolCalls) {
        totalRuns += 1;
        const cutoff = totalRuns - switchWindowRuns;
        unfinishedSwitchRuns = unfinishedSwitchRuns.filter(run => run > cutoff);
        survivalUrgentExemptionRuns = survivalUrgentExemptionRuns.filter(run => run > cutoff);
      }
      ingestWorldSample(observation);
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
      const project = observation.parentProject ?? (ws?.horizon === "project" ? ws : undefined);
      if (project || activeId !== null) {
        const milestones = project?.milestones ?? [];
        const done = milestones.filter(item => item.status === "done").length;
        pendingProjectMilestones = milestones.filter(item => item.status !== "done" && item.status !== "dropped").length;
        if (project?.workspaceId !== projectWorkspaceId || done > milestoneDone) {
          stagesCompletedSinceMilestoneProgress = 0;
          lastProjectSignalAtRun = -Infinity;
        } else if (completedStage && pendingProjectMilestones > 0) {
          stagesCompletedSinceMilestoneProgress += 1;
        }
        projectWorkspaceId = project?.workspaceId;
        milestoneDone = done;
      }
      if (ws === null || ws.lifecycle !== "open") {
        clearStagnation();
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

      if (switchedWorkspace) {
        stageRuns = 0;
      }
      if (observation.hasToolCalls) stageRuns += 1;
      trackedHorizon = ws.horizon;
      if (switchedWorkspace || progressed || checklistStateChanged) {
        trackedWorkspaceId = ws.workspaceId;
        lastDoneCount = sig.doneCount;
        lastProgressAt = sig.lastProgressAt ?? ws.createdAt;
        runsSinceLastProgress =
          (switchedWorkspace || checklistStateChanged) && !checklistComplete && !progressed && observation.hasToolCalls ? 1 : 0;
        lastMethodRevision = ws.currentMethodRevision;
        methodRevisionsSinceProgress = 0;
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

      const allBlocked = pendingCount === 0 && blockedCount > 0;
      const thrashingDue =
        unfinishedSwitchRuns.length >= thrashingThreshold &&
        totalRuns - lastThrashingEscalationAtRun >= escalationCooldown;
      const stagnationDue =
        (runsSinceLastProgress >= stagnationThreshold &&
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
      if (event.startedAt !== undefined && event.endedAt !== undefined && event.endedAt > event.startedAt) {
        stageMovementOnlineMs += computeOnlineElapsedMs(event.startedAt, event.endedAt, event.offlineIntervals);
      }
    },

    recordAction(action) {
      const normalized = action.trim();
      if (normalized.length === 0) return;
      if (visitWorkspaceId !== null && visitHorizon !== "project") {
        if (/(?:^|[._/-])explore_toward$/i.test(normalized)) explored = true;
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
      return {
        workspaceId: trackedWorkspaceId,
        runsSinceLastProgress,
        ...(methodRevisionsSinceProgress > 0
          ? { methodRevisionsSinceProgress }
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
        ...projectFacts(),
      };
    },

    runtimeFacts(now, offlineIntervals) {
      pruneConsumption(now, offlineIntervals);
      const latest = prevLedger;
      const currentLedger = latest && !offlineIntervals?.some(interval => (interval.to ?? Infinity) > latest.at && interval.from <= now)
        ? latest.value : undefined;
      const sessionRates = sessionLedgerStartedAt === undefined ? undefined : consumptionRates(
        sessionBurnEntries.flatMap(entry => [...entry.totals.values()]), currentLedger,
        hadPrunedBurnEntry ? BURN_WINDOW_MS : Math.max(1, Math.min(BURN_WINDOW_MS, computeOnlineElapsedMs(sessionLedgerStartedAt, now, offlineIntervals))),
        activeWorkspace?.needs ?? []);
      const sessionFacts = sessionRates && { sessionBurnRates: sessionRates };
      const snap = this.snapshot(now, offlineIntervals);
      const hasMidRunStageVisit = visitWorkspaceId !== null && visitHorizon !== "project" && snap?.workspaceId !== visitWorkspaceId;
      if (snap === undefined && !hasMidRunStageVisit) {
        const project = projectFacts();
        return unfinishedSwitchRuns.length > 0
          ? { recentUnfinishedSwitches: unfinishedSwitchRuns.length, switchWindowRuns, ...project, ...sessionFacts }
          : sessionFacts || project ? { ...sessionFacts, ...project } : undefined;
      }
      const effectiveHorizon = hasMidRunStageVisit ? visitHorizon : trackedHorizon;
      const effectiveStageWorkspaceId = hasMidRunStageVisit ? visitWorkspaceId! : snap!.workspaceId;
      const effectiveStageRuns = hasMidRunStageVisit ? 0 : stageRuns;
      const drain = effectiveHorizon === "project" ? undefined : consumptionRates([...stageDrainTotals.values()],
        currentLedger, Math.max(1, computeOnlineElapsedMs(stageSpaceStartedAt, now, offlineIntervals)));
      let inferredGoalKind: WorkingContext["goalKind"];
      if (effectiveHorizon !== "project" && activeWorkspace?.goalKind === undefined) {
        const needs = activeWorkspace?.needs?.length ?? 0;
        const enteredUnvisited = route !== undefined &&
          (route.unvisitedSectors.size > 0 || route.priorVisitedSectors.size === 0);
        const travelledOutward = route && route.cumulativePathM >= 64 &&
          route.maxFrontierRadiusM >= 32 && enteredUnvisited;
        if (explored || (needs === 0 && !crafted && buildingActions === 0 && travelledOutward)) inferredGoalKind = "exploration";
        else if (needs > 0 || gatheringActions > buildingActions) inferredGoalKind = "gathering";
      }
      const quantities = new Map<string, number[]>();
      for (const needs of [...recentStageNeeds.values()].reverse()) {
        const seen = new Set<string>();
        for (const need of needs) {
          const key = normalizeResourceKey(need.resource);
          if (seen.has(key)) continue;
          seen.add(key);
          const prior = quantities.get(key);
          if (prior) prior.push(need.quantity);
          else quantities.set(key, [need.quantity]);
        }
      }
      const recurringResupplyFacts = [...quantities].filter(([, targets]) => targets.length >= 3)
        .map(([resource, targets]) => ({ resource, stageCount: targets.length, quantities: targets.slice(0, 4) }));
      return {
        ...sessionFacts,
        ...(drain && { explorationDrainRates: drain }),
        ...(inferredGoalKind && { inferredGoalKind }),
        ...(recurringResupplyFacts.length > 0 && { recurringResupplyFacts }),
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
        ...(!hasMidRunStageVisit && snap?.recentActionCounts !== undefined
          ? { recentActionCounts: snap.recentActionCounts }
          : {}),
        activeStageRuns: hasMidRunStageVisit ? 0 : snap!.activeStageRuns,
        stageWorkspaceId: effectiveStageWorkspaceId,
        ...(effectiveHorizon !== "project" && { stageMovementExecutions, stageMovementOnlineMs }),
        ...(effectiveHorizon !== "project" && route && { stageRouteFacts: {
          cumulativePathM: route.cumulativePathM, netDisplacementM: route.netDisplacementM,
          maxFrontierRadiusM: route.maxFrontierRadiusM, furthestPosition: route.furthestPosition,
          revisitedSectors: route.revisitedSectors,
          ...(route.unvisitedSectors.size + route.priorVisitedSectors.size > 0 && {
            unvisitedSectors: route.unvisitedSectors.size,
            priorVisitedSectors: route.priorVisitedSectors.size,
            knownCommuteM: route.knownCommuteM,
            unvisitedPathM: route.unvisitedPathM,
            unvisitedSpanM: route.unvisitedSpanM,
            ...(route.furthestUnvisitedPosition && { furthestUnvisitedPosition: route.furthestUnvisitedPosition }),
          }),
        } }),
        stageRuns: effectiveStageRuns,
        stageOnlineMs: computeOnlineElapsedMs(stageStartedAt, now, offlineIntervals),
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
          note: "Factual switching report only. The runtime never changes your goal or strategy. Brief side-trips (such as resupplying, clearing inventory, or short detours) can be tracked with setDetour and anchors while keeping the unfinished stage active.",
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
      if (trackedWorkspaceId === null || !meetsStagnationCondition()) {
        return undefined;
      }
      const currentProgressCount = Math.max(runsSinceLastProgress, runsInDetour);
      if (currentProgressCount - lastSignalAtRuns < signalCooldown) {
        return undefined;
      }
      lastSignalAtRuns = currentProgressCount;
      signalSeq += 1;
      const snap = this.snapshot(now, offlineIntervals);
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
        note: "Factual progress report only; the runtime never changes your goal or strategy. Long-range exploration or multi-stage work can legitimately span many runs before a checklist item completes.",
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
        lastEscalationAtRuns = runsSinceLastProgress;
        return true;
      }
      if (pendingPlanningEscalation) {
        pendingPlanningEscalation = false;
        return true;
      }
      return false;
    },

    exportVisitedSectors() {
      const out: Record<string, string[]> = {};
      for (const [space, set] of visitedSectorsBySpace) {
        if (set.size > 0) out[space] = [...set];
      }
      return out;
    },

    consumeVisitedDirty() {
      const wasDirty = visitedDirty;
      visitedDirty = false;
      return wasDirty;
    },

    reset() {
      clearState();
    },
  };
}
