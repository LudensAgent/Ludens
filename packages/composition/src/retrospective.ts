/**
 * Unified macro-retrospective item catalog, adapter trigger handle, and
 * coordinator.
 *
 * Keeps Ludens Composition 100% game-agnostic: both built-in ledger triggers
 * (setbacks, commute, runway, stage/milestone stagnation, rework) and
 * adapter-contributed factual phase hooks register through the same
 * descriptor/handle contract and obey per-item optional switches, cooldowns,
 * phase deduplication, and rollback on deferred runs.
 */

import type { ApproachExpenditureLedgerFact } from "@ludens/core/context-state";

export interface RetrospectiveTimeInterval {
  readonly from: number;
  readonly to?: number;
}

export type RetrospectivePreferredMode = "deliberate" | "retrospective";

/**
 * Declarative metadata for one optional retrospective trigger item.
 * Exposed statically by Composition (built-ins) and by `GameAdapterModule`
 * so consoles and Session Spec validation can inspect/toggle items before a
 * Session starts.
 */
export interface RetrospectiveItemDescriptor {
  /** Stable item identifier, e.g. "builtin.repeated_setbacks" or "stellaris.periodic_era_review". */
  readonly id: string;
  /** Human-readable label for configuration UIs. */
  readonly label: string;
  /** Factual description of when this retrospective item fires. */
  readonly description: string;
  /** Whether this item is enabled when neither adapter nor Session Spec overrides it. */
  readonly defaultEnabled: boolean;
  /** Default minimum cooldown in ms before this specific item may fire again. */
  readonly defaultCooldownMs?: number;
  /**
   * Optional reasoning tier hint when this item triggers a retrospective turn.
   * Defaults to `"retrospective"` (`retrospectiveTemplate`).
   */
  readonly preferredMode?: RetrospectivePreferredMode;
}

/**
 * One factual retrospective checkpoint proposed by an adapter hook or built-in
 * trigger. Proposals carry only bounded factual observations, never goals or
 * strategy prescriptions.
 */
export interface RetrospectiveTriggerProposal {
  readonly itemId: string;
  readonly reason: string;
  /** Optional deduplication key for a specific game phase (e.g. "year_2210", "war_42_end"). */
  readonly phase?: string;
  /** Bounded factual telemetry snapshot attached to the retrospective signal. */
  readonly facts?: Readonly<Record<string, unknown>>;
  /** Optional per-proposal cooldown override in ms. */
  readonly cooldownMs?: number;
  /** Optional preferred reasoning tier override. */
  readonly preferredMode?: RetrospectivePreferredMode;
}

/**
 * Session-scoped handle handed by Composition to a `GameAdapterHost` via
 * `bindRetrospectiveHook`. Calling `trigger` proposes a factual retrospective
 * checkpoint; Composition owns filtering, cooldowns, quiescence, hazard
 * safety, action-pause gating, and persistence.
 */
export interface RetrospectiveTriggerHandle {
  /**
   * Proposes a retrospective checkpoint. Returns true when accepted into the
   * pending queue, or false when disabled, cooled down, or deduplicated.
   */
  trigger(proposal: RetrospectiveTriggerProposal): boolean;
  /** Clears any still-pending proposal from `itemId` if the condition resolved. */
  clear(itemId: string): void;
}

export interface SessionRetrospectiveBuiltInThresholds {
  /** Minimum total approach online time (ms) before duration-channel reviews fire. */
  readonly minOnlineMs?: number;
  /** Minimum online time (ms) between repeated duration-channel reviews. */
  readonly cooldownOnlineMs?: number;
  /** Online time (ms) without checklist progress in an active stage before `stage_stalled`. */
  readonly stageStalledMs?: number;
}

export interface SessionRetrospectiveConfig {
  /** Master switch for `macro_retrospective` turns. Defaults to true. */
  readonly enabled?: boolean;
  /**
   * Optional per-item switches keyed by `RetrospectiveItemDescriptor.id`.
   * Omitted items inherit from `module.defaultRetrospective`, then the item's
   * own `defaultEnabled`.
   */
  readonly items?: Readonly<Record<string, boolean>>;
  /** Global minimum interval (ms) between any two consumed retrospective turns. */
  readonly minIntervalMs?: number;
  /** Optional timing overrides for built-in ledger retrospective checks. */
  readonly builtInThresholds?: SessionRetrospectiveBuiltInThresholds;
}

export interface PersistedRetrospectiveProposal {
  readonly itemId: string;
  readonly reason: string;
  readonly phase?: string;
  readonly facts?: Readonly<Record<string, unknown>>;
  readonly proposedAt: number;
  readonly preferredMode?: RetrospectivePreferredMode;
}

export interface PersistedRetrospectiveFiredEntry {
  readonly at: number;
  readonly phase?: string;
}

export interface PersistedRetrospectiveCoordinatorState {
  readonly pendingProposals: readonly PersistedRetrospectiveProposal[];
  readonly lastFiredByItemId: Readonly<Record<string, PersistedRetrospectiveFiredEntry>>;
  readonly lastFiredAt?: number;
}

export interface PendingMacroRetrospective {
  readonly triggerReasons: readonly string[];
  readonly approachLedger?: ApproachExpenditureLedgerFact;
  readonly triggerProposals?: readonly PersistedRetrospectiveProposal[];
  readonly preferredMode?: RetrospectivePreferredMode;
}

export interface ConsumedMacroRetrospective extends PendingMacroRetrospective {
  restore(): void;
}

export const BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID = Object.freeze({
  expected_stages_exceeded: "builtin.expected_stages_exceeded",
  high_rework_ratio: "builtin.high_rework_ratio",
  high_commute_ratio: "builtin.high_commute_ratio",
  repeated_setbacks: "builtin.repeated_setbacks",
  low_verified_runway: "builtin.low_verified_runway",
  milestone_stalled: "builtin.milestone_stalled",
  stage_stalled: "builtin.stage_stalled",
} as const);

export type BuiltInRetrospectiveReason =
  keyof typeof BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID;

export const BUILTIN_RETROSPECTIVE_ITEMS: readonly RetrospectiveItemDescriptor[] =
  Object.freeze([
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.expected_stages_exceeded,
      label: "Stage budget exceeded",
      description:
        "Closed stages since the last milestone exceed the current approach's expected stage count.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.high_rework_ratio,
      label: "High rework ratio",
      description:
        "Rework and upkeep online time reached at least 45% of total approach online time.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.high_commute_ratio,
      label: "High commute ratio",
      description:
        "Spatial movement accounted for at least 50% of approach time with >= 1000m travelled.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.repeated_setbacks,
      label: "Repeated setbacks",
      description:
        "Severe setbacks accumulated repeatedly without completing the active milestone.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.low_verified_runway,
      label: "Low verified consumable/durability runway",
      description:
        "Observed item or durability consumption leaves fewer than 1.5 stages of verified runway.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.milestone_stalled,
      label: "Milestone stalled",
      description:
        "Approach switched repeatedly or affect reported prolonged milestone stagnation.",
      defaultEnabled: true,
    }),
    Object.freeze({
      id: BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID.stage_stalled,
      label: "Active stage stalled",
      description:
        "Current non-project stage made no checklist progress across the configured stall window.",
      defaultEnabled: true,
    }),
  ]);

const MAX_PROPOSAL_FACTS_BYTES = 4_096;
const MAX_PENDING_PROPOSALS = 16;
const MAX_FIRED_HISTORY_ENTRIES = 64;
const MAX_ID_CHARS = 128;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyBoundedString(value: unknown, maxLen = MAX_ID_CHARS): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function sanitizeFacts(
  facts: Readonly<Record<string, unknown>> | undefined
): Readonly<Record<string, unknown>> | undefined {
  if (facts === undefined || !isPlainRecord(facts)) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(facts);
    if (
      serialized === undefined ||
      serialized === "{}" ||
      Buffer.byteLength(serialized, "utf8") > MAX_PROPOSAL_FACTS_BYTES
    ) {
      return undefined;
    }
    const parsed = JSON.parse(serialized) as unknown;
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Merges adapter-supplied `defaultRetrospective` with explicit Session Spec
 * `retrospective` overrides. Explicit fields and per-item switches always win.
 */
export function mergeRetrospectiveConfig(
  defaults?: SessionRetrospectiveConfig,
  override?: SessionRetrospectiveConfig
): SessionRetrospectiveConfig | undefined {
  if (defaults === undefined) {
    return override;
  }
  if (override === undefined) {
    return defaults;
  }
  const enabled = override.enabled ?? defaults.enabled;
  const minIntervalMs = override.minIntervalMs ?? defaults.minIntervalMs;
  const items =
    defaults.items !== undefined || override.items !== undefined
      ? { ...(defaults.items ?? {}), ...(override.items ?? {}) }
      : undefined;
  const builtInThresholds =
    defaults.builtInThresholds !== undefined ||
    override.builtInThresholds !== undefined
      ? {
          ...(defaults.builtInThresholds ?? {}),
          ...(override.builtInThresholds ?? {}),
        }
      : undefined;
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(items === undefined ? {} : { items }),
    ...(minIntervalMs === undefined ? {} : { minIntervalMs }),
    ...(builtInThresholds === undefined ? {} : { builtInThresholds }),
  };
}

export function isRetrospectiveItemEnabled(
  itemId: string,
  descriptors: ReadonlyMap<string, RetrospectiveItemDescriptor>,
  config?: SessionRetrospectiveConfig
): boolean {
  if (config?.enabled === false) {
    return false;
  }
  const explicit = config?.items?.[itemId];
  if (explicit !== undefined) {
    return explicit;
  }
  const descriptor = descriptors.get(itemId);
  if (descriptor !== undefined) {
    return descriptor.defaultEnabled;
  }
  return false;
}

export function parseRetrospectiveCoordinatorState(
  value: unknown
): PersistedRetrospectiveCoordinatorState | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const pendingProposals: PersistedRetrospectiveProposal[] = [];
  if (Array.isArray(value.pendingProposals)) {
    for (const raw of value.pendingProposals.slice(-MAX_PENDING_PROPOSALS)) {
      if (
        !isPlainRecord(raw) ||
        !isNonEmptyBoundedString(raw.itemId) ||
        !isNonEmptyBoundedString(raw.reason) ||
        !isNonNegativeFinite(raw.proposedAt)
      ) {
        continue;
      }
      const phase = isNonEmptyBoundedString(raw.phase) ? raw.phase : undefined;
      const facts = isPlainRecord(raw.facts) ? sanitizeFacts(raw.facts) : undefined;
      const preferredMode =
        raw.preferredMode === "deliberate" || raw.preferredMode === "retrospective"
          ? raw.preferredMode
          : undefined;
      pendingProposals.push({
        itemId: raw.itemId,
        reason: raw.reason,
        proposedAt: raw.proposedAt,
        ...(phase === undefined ? {} : { phase }),
        ...(facts === undefined ? {} : { facts }),
        ...(preferredMode === undefined ? {} : { preferredMode }),
      });
    }
  }
  const lastFiredByItemId: Record<string, PersistedRetrospectiveFiredEntry> = {};
  if (isPlainRecord(value.lastFiredByItemId)) {
    for (const [key, raw] of Object.entries(value.lastFiredByItemId).slice(
      -MAX_FIRED_HISTORY_ENTRIES
    )) {
      if (
        !isNonEmptyBoundedString(key) ||
        !isPlainRecord(raw) ||
        !isNonNegativeFinite(raw.at)
      ) {
        continue;
      }
      const phase = isNonEmptyBoundedString(raw.phase) ? raw.phase : undefined;
      lastFiredByItemId[key] = {
        at: raw.at,
        ...(phase === undefined ? {} : { phase }),
      };
    }
  }
  const lastFiredAt = isNonNegativeFinite(value.lastFiredAt)
    ? value.lastFiredAt
    : undefined;
  if (
    pendingProposals.length === 0 &&
    Object.keys(lastFiredByItemId).length === 0 &&
    lastFiredAt === undefined
  ) {
    return undefined;
  }
  return {
    pendingProposals,
    lastFiredByItemId,
    ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
  };
}

export interface RetrospectiveLedgerSource {
  peek(
    now?: number,
    offlineIntervals?: readonly RetrospectiveTimeInterval[],
    pausedIntervals?: readonly RetrospectiveTimeInterval[]
  ):
    | {
        readonly triggerReasons: readonly string[];
        readonly approachLedger: ApproachExpenditureLedgerFact;
      }
    | undefined;
  consume(
    now?: number,
    offlineIntervals?: readonly RetrospectiveTimeInterval[],
    pausedIntervals?: readonly RetrospectiveTimeInterval[]
  ):
    | {
        readonly triggerReasons: readonly string[];
        readonly approachLedger: ApproachExpenditureLedgerFact;
        restore(): void;
      }
    | undefined;
  readApproachLedger?(
    now?: number,
    offlineIntervals?: readonly RetrospectiveTimeInterval[],
    pausedIntervals?: readonly RetrospectiveTimeInterval[]
  ): ApproachExpenditureLedgerFact | undefined;
}

export interface CreateRetrospectiveCoordinatorOptions {
  readonly adapterItems?: readonly RetrospectiveItemDescriptor[];
  readonly config?: SessionRetrospectiveConfig;
  readonly clock?: () => number;
  readonly initialState?: PersistedRetrospectiveCoordinatorState;
  readonly ledgerSource?: RetrospectiveLedgerSource;
  readonly onDirty?: () => void;
}

export interface RetrospectiveCoordinator {
  readonly descriptors: readonly RetrospectiveItemDescriptor[];
  isEnabled(): boolean;
  isItemEnabled(itemId: string): boolean;
  isBuiltInReasonEnabled(reason: string): boolean;
  handle(): RetrospectiveTriggerHandle;
  peek(
    now?: number,
    offlineIntervals?: readonly RetrospectiveTimeInterval[],
    pausedIntervals?: readonly RetrospectiveTimeInterval[]
  ): PendingMacroRetrospective | undefined;
  consume(
    now?: number,
    offlineIntervals?: readonly RetrospectiveTimeInterval[],
    pausedIntervals?: readonly RetrospectiveTimeInterval[]
  ): ConsumedMacroRetrospective | undefined;
  exportState(): PersistedRetrospectiveCoordinatorState | undefined;
}

export function createRetrospectiveCoordinator(
  options: CreateRetrospectiveCoordinatorOptions = {}
): RetrospectiveCoordinator {
  const clock = options.clock ?? Date.now;
  const descriptorMap = new Map<string, RetrospectiveItemDescriptor>();
  for (const item of BUILTIN_RETROSPECTIVE_ITEMS) {
    descriptorMap.set(item.id, item);
  }
  for (const item of options.adapterItems ?? []) {
    descriptorMap.set(item.id, item);
  }
  const descriptors = Object.freeze([...descriptorMap.values()]);
  const config = options.config;
  const minIntervalMs = config?.minIntervalMs ?? 0;

  let pendingProposals: PersistedRetrospectiveProposal[] = [
    ...(options.initialState?.pendingProposals ?? []),
  ];
  const lastFiredByItemId = new Map<string, PersistedRetrospectiveFiredEntry>(
    Object.entries(options.initialState?.lastFiredByItemId ?? {})
  );
  let lastFiredAt: number | undefined = options.initialState?.lastFiredAt;

  const isEnabled = (): boolean => config?.enabled !== false;
  const isItemEnabled = (itemId: string): boolean =>
    isRetrospectiveItemEnabled(itemId, descriptorMap, config);
  const isBuiltInReasonEnabled = (reason: string): boolean => {
    const itemId =
      BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID[
        reason as BuiltInRetrospectiveReason
      ];
    if (itemId === undefined) {
      return isEnabled();
    }
    return isItemEnabled(itemId);
  };

  const resolvePreferredMode = (
    builtInReasons: readonly string[],
    proposals: readonly PersistedRetrospectiveProposal[]
  ): RetrospectivePreferredMode | undefined => {
    const modes: RetrospectivePreferredMode[] = [];
    for (const reason of builtInReasons) {
      const itemId =
        BUILTIN_RETROSPECTIVE_REASON_TO_ITEM_ID[
          reason as BuiltInRetrospectiveReason
        ];
      const mode =
        (itemId === undefined ? undefined : descriptorMap.get(itemId)?.preferredMode) ??
        "retrospective";
      modes.push(mode);
    }
    for (const proposal of proposals) {
      const mode =
        proposal.preferredMode ??
        descriptorMap.get(proposal.itemId)?.preferredMode ??
        "retrospective";
      modes.push(mode);
    }
    if (modes.length === 0) {
      return undefined;
    }
    return modes.every((mode) => mode === "deliberate")
      ? "deliberate"
      : "retrospective";
  };

  const activeProposals = (): readonly PersistedRetrospectiveProposal[] =>
    pendingProposals.filter((proposal) => isItemEnabled(proposal.itemId));

  const isIntervalBlocked = (now: number): boolean =>
    minIntervalMs > 0 &&
    lastFiredAt !== undefined &&
    now >= lastFiredAt &&
    now - lastFiredAt < minIntervalMs;

  const triggerHandle: RetrospectiveTriggerHandle = {
    trigger(proposal) {
      if (!isEnabled()) {
        return false;
      }
      if (
        !isNonEmptyBoundedString(proposal.itemId) ||
        !isNonEmptyBoundedString(proposal.reason)
      ) {
        return false;
      }
      if (!isItemEnabled(proposal.itemId)) {
        return false;
      }
      const phase = isNonEmptyBoundedString(proposal.phase)
        ? proposal.phase.trim()
        : undefined;
      if (
        pendingProposals.some(
          (existing) =>
            existing.itemId === proposal.itemId && existing.phase === phase
        )
      ) {
        return false;
      }
      const now = clock();
      const lastFired = lastFiredByItemId.get(proposal.itemId);
      if (lastFired !== undefined) {
        if (phase !== undefined && lastFired.phase === phase) {
          return false;
        }
        const descriptor = descriptorMap.get(proposal.itemId);
        const cooldownMs =
          proposal.cooldownMs !== undefined && isNonNegativeFinite(proposal.cooldownMs)
            ? proposal.cooldownMs
            : descriptor?.defaultCooldownMs ?? 0;
        if (cooldownMs > 0 && now >= lastFired.at && now - lastFired.at < cooldownMs) {
          return false;
        }
      }
      const facts = sanitizeFacts(proposal.facts);
      const preferredMode =
        proposal.preferredMode === "deliberate" ||
        proposal.preferredMode === "retrospective"
          ? proposal.preferredMode
          : undefined;
      const entry: PersistedRetrospectiveProposal = {
        itemId: proposal.itemId,
        reason: proposal.reason,
        proposedAt: now,
        ...(phase === undefined ? {} : { phase }),
        ...(facts === undefined ? {} : { facts }),
        ...(preferredMode === undefined ? {} : { preferredMode }),
      };
      pendingProposals = [...pendingProposals, entry].slice(-MAX_PENDING_PROPOSALS);
      options.onDirty?.();
      return true;
    },
    clear(itemId) {
      const next = pendingProposals.filter((entry) => entry.itemId !== itemId);
      if (next.length !== pendingProposals.length) {
        pendingProposals = next;
        options.onDirty?.();
      }
    },
  };

  const peek: RetrospectiveCoordinator["peek"] = (now, offline, paused) => {
    if (!isEnabled()) {
      return undefined;
    }
    const at = now ?? clock();
    if (isIntervalBlocked(at)) {
      return undefined;
    }
    const ledgerReview = options.ledgerSource?.peek(at, offline, paused);
    const builtInReasons = (ledgerReview?.triggerReasons ?? []).filter(
      isBuiltInReasonEnabled
    );
    const proposals = activeProposals();
    if (builtInReasons.length === 0 && proposals.length === 0) {
      return undefined;
    }
    const triggerReasons: string[] = [];
    for (const reason of builtInReasons) {
      if (!triggerReasons.includes(reason)) {
        triggerReasons.push(reason);
      }
    }
    for (const proposal of proposals) {
      if (!triggerReasons.includes(proposal.reason)) {
        triggerReasons.push(proposal.reason);
      }
    }
    const approachLedger =
      ledgerReview?.approachLedger ??
      options.ledgerSource?.readApproachLedger?.(at, offline, paused);
    const preferredMode = resolvePreferredMode(builtInReasons, proposals);
    return {
      triggerReasons,
      ...(approachLedger === undefined ? {} : { approachLedger }),
      ...(proposals.length === 0 ? {} : { triggerProposals: [...proposals] }),
      ...(preferredMode === undefined ? {} : { preferredMode }),
    };
  };

  const consume: RetrospectiveCoordinator["consume"] = (now, offline, paused) => {
    if (!isEnabled()) {
      return undefined;
    }
    const at = now ?? clock();
    if (isIntervalBlocked(at)) {
      return undefined;
    }
    const ledgerPeek = options.ledgerSource?.peek(at, offline, paused);
    const builtInReasons = (ledgerPeek?.triggerReasons ?? []).filter(
      isBuiltInReasonEnabled
    );
    const proposals = activeProposals();
    if (builtInReasons.length === 0 && proposals.length === 0) {
      return undefined;
    }

    const consumedLedger =
      builtInReasons.length > 0
        ? options.ledgerSource?.consume(at, offline, paused)
        : undefined;
    const previousPending = pendingProposals;
    const previousLastFiredAt = lastFiredAt;
    const previousFiredEntries = new Map<
      string,
      PersistedRetrospectiveFiredEntry | undefined
    >();
    const consumedSet = new Set(proposals);
    if (proposals.length > 0) {
      pendingProposals = pendingProposals.filter((entry) => !consumedSet.has(entry));
      for (const proposal of proposals) {
        if (!previousFiredEntries.has(proposal.itemId)) {
          previousFiredEntries.set(
            proposal.itemId,
            lastFiredByItemId.get(proposal.itemId)
          );
        }
        lastFiredByItemId.set(proposal.itemId, {
          at,
          ...(proposal.phase === undefined ? {} : { phase: proposal.phase }),
        });
      }
      while (lastFiredByItemId.size > MAX_FIRED_HISTORY_ENTRIES) {
        const oldestKey = lastFiredByItemId.keys().next().value;
        if (oldestKey === undefined) break;
        lastFiredByItemId.delete(oldestKey);
      }
    }
    lastFiredAt = at;
    options.onDirty?.();

    const triggerReasons: string[] = [];
    for (const reason of builtInReasons) {
      if (!triggerReasons.includes(reason)) {
        triggerReasons.push(reason);
      }
    }
    for (const proposal of proposals) {
      if (!triggerReasons.includes(proposal.reason)) {
        triggerReasons.push(proposal.reason);
      }
    }
    const approachLedger =
      consumedLedger?.approachLedger ??
      options.ledgerSource?.readApproachLedger?.(at, offline, paused);
    const preferredMode = resolvePreferredMode(builtInReasons, proposals);

    let restored = false;
    return {
      triggerReasons,
      ...(approachLedger === undefined ? {} : { approachLedger }),
      ...(proposals.length === 0 ? {} : { triggerProposals: [...proposals] }),
      ...(preferredMode === undefined ? {} : { preferredMode }),
      restore() {
        if (restored) {
          return;
        }
        restored = true;
        consumedLedger?.restore();
        if (proposals.length > 0) {
          pendingProposals = previousPending;
          for (const [itemId, prior] of previousFiredEntries.entries()) {
            if (prior === undefined) {
              lastFiredByItemId.delete(itemId);
            } else {
              lastFiredByItemId.set(itemId, prior);
            }
          }
        }
        lastFiredAt = previousLastFiredAt;
        options.onDirty?.();
      },
    };
  };

  const exportState = (): PersistedRetrospectiveCoordinatorState | undefined => {
    if (
      pendingProposals.length === 0 &&
      lastFiredByItemId.size === 0 &&
      lastFiredAt === undefined
    ) {
      return undefined;
    }
    return {
      pendingProposals: [...pendingProposals],
      lastFiredByItemId: Object.fromEntries(lastFiredByItemId.entries()),
      ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
    };
  };

  return {
    descriptors,
    isEnabled,
    isItemEnabled,
    isBuiltInReasonEnabled,
    handle: () => triggerHandle,
    peek,
    consume,
    exportState,
  };
}
