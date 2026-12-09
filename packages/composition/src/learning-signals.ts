/**
 * Learning Signal Hub (F3a-T1).
 *
 * Converts read-only facts into bounded learning opportunities. The Hub never
 * writes the Skill Registry, never executes a Skill, never creates a Run, and
 * never chooses a goal or a method. Detectors are pure state machines; the Hub
 * owns dedupe, cooldown, backoff, batching, quota, online-time accounting, and
 * persistence.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { readJsonFile, writeJsonAtomic } from "@ludensagent/composition/json-store";
import { assertSafePathSegment } from "@ludensagent/composition/path-segments";

export const LEARNING_SIGNAL_KINDS = [
  "repeated_success_sequence",
  "recurring_failure",
  "repeated_preemption",
  "effect_reverted",
  "setback",
  "skill_thrash",
  "untried_candidate",
  "skill_underperforming",
  "catalog_hygiene",
  "agent_flagged",
] as const;

export type LearningSignalKind = (typeof LEARNING_SIGNAL_KINDS)[number];

export const LEARNING_SEVERITIES = ["info", "notable", "severe"] as const;

export type LearningSeverity = (typeof LEARNING_SEVERITIES)[number];

export type LearningSignalSource =
  | "generic_detector"
  | "adapter_declared"
  | "registry"
  | "agent";

/** Traceable evidence. It never carries advice or a next step. */
export type EvidenceRef =
  | { readonly type: "execution"; readonly executionId: string }
  | { readonly type: "event"; readonly eventId: string }
  | { readonly type: "world_revision"; readonly revision: string }
  | { readonly type: "registry_mutation"; readonly mutationId: string }
  | { readonly type: "memory_record"; readonly recordId: string };

export type LearningFacts = Readonly<
  Record<string, string | number | boolean>
>;

/** A fact-only signal; it never contains advice or a next step. */
export interface LearningSignal {
  readonly kind: LearningSignalKind;
  /** Dedupe key, for example `recurring:<skillRef>:<errorCode>`. */
  readonly key: string;
  readonly severity: LearningSeverity;
  readonly facts: LearningFacts;
  readonly evidenceRefs: readonly EvidenceRef[];
  /** Wall clock; online observation only. */
  readonly observedAt: string;
  readonly source: LearningSignalSource;
  readonly relatedSkills?: readonly SkillRef[];
}

export const LEARNING_OPPORTUNITY_STATUSES = [
  "open",
  "delivered",
  "snoozed",
  "dismissed",
  "addressed",
] as const;

export type LearningOpportunityStatus =
  (typeof LEARNING_OPPORTUNITY_STATUSES)[number];

export interface LearningOpportunity {
  readonly opportunityId: string;
  readonly kind: LearningSignalKind;
  readonly key: string;
  readonly severity: LearningSeverity;
  readonly occurrences: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly facts: LearningFacts;
  /** Newest first, capped. */
  readonly evidenceRefs: readonly EvidenceRef[];
  /** At most three exact SkillRefs. */
  readonly relatedSkills: readonly SkillRef[];
  readonly status: LearningOpportunityStatus;
  /** Successful deliveries of this key. */
  readonly deliveryCount: number;
  /** Occurrences accumulated since the last delivery (or first seeing). */
  readonly occurrencesSinceDelivery: number;
  /** Online milliseconds of the first occurrence in the current batch. */
  readonly pendingSinceOnlineMs: number;
  /** Suppresses delivery/dismissal until this online time. */
  readonly cooldownUntilOnlineMs?: number;
  /** Present when the Agent snoozed the opportunity (wall clock). */
  readonly snoozedUntil?: string;
  /** The Agent-provided dismissal reason, retained for audit. */
  readonly dismissedReason?: string;
}

export interface LearningDeliverable {
  readonly opportunity: LearningOpportunity;
  readonly delivery: "passive" | "deliberate_wakeup";
}

export const LEARNING_FACT_SOURCES = [
  "execution",
  "event",
  "world_ingest",
  "registry",
  "session",
] as const;

export type LearningFactSource = (typeof LEARNING_FACT_SOURCES)[number];

/**
 * Detector input. `data` is detector-specific and is validated by the
 * detector's own pure guard; the Hub never interprets it.
 */
export interface LearningFact {
  readonly source: LearningFactSource;
  /** Wall clock at which the fact was observed. */
  readonly at: number;
  readonly data: unknown;
}

export interface LearningDetectorContext {
  readonly sessionKey: string;
  /** Monotonic online milliseconds; paused/offline spans are excluded. */
  readonly onlineAt: number;
  readonly wallAt: number;
}

/**
 * A read-only state machine. `onFact` and `tick` must not perform I/O or
 * mutate external state; they return fact-only signals.
 */
export interface LearningDetector {
  readonly id: string;
  readonly subscribes: readonly LearningFactSource[];
  onFact(
    fact: LearningFact,
    context: LearningDetectorContext
  ): readonly LearningSignal[];
  tick?(context: LearningDetectorContext): readonly LearningSignal[];
  /** Small bounded state for restart recovery. */
  snapshot?(): unknown;
  restore?(snapshot: unknown): void;
}

/**
 * Stateful detectors must be created per Session so their windows and
 * snapshots cannot leak across Sessions. Stateless detectors may be passed
 * directly to `registerDetector`.
 */
export interface LearningDetectorRegistration {
  readonly id: string;
  create(sessionKey: string): LearningDetector;
}

const NOISY_ALARM_TIER = 2;

const KIND_PRIORITY: Readonly<Record<LearningSignalKind, number>> = {
  untried_candidate: 0,
  repeated_success_sequence: 0,
  agent_flagged: 0,
  effect_reverted: NOISY_ALARM_TIER,
  catalog_hygiene: 1,
  setback: 1,
  repeated_preemption: 1,
  skill_underperforming: NOISY_ALARM_TIER,
  skill_thrash: NOISY_ALARM_TIER,
  recurring_failure: NOISY_ALARM_TIER,
};

function primarySkillKey(opportunity: LearningOpportunity): string | null {
  const first = opportunity.relatedSkills[0];
  return first === undefined ? null : `${first.namespace}/${first.skillId}`;
}

function compareReadyOpportunities(
  left: LearningOpportunity,
  right: LearningOpportunity,
  withinSuccessSequences = false
): number {
  const tierDiff = KIND_PRIORITY[left.kind] - KIND_PRIORITY[right.kind];
  if (tierDiff !== 0) {
    return tierDiff;
  }
  if (withinSuccessSequences) {
    const batchDiff = Number(left.facts.pattern === "single_skill_batch") -
      Number(right.facts.pattern === "single_skill_batch");
    if (batchDiff !== 0) return batchDiff;
  }
  const freshDiff =
    (left.deliveryCount > 0 ? 1 : 0) - (right.deliveryCount > 0 ? 1 : 0);
  if (freshDiff !== 0) {
    return freshDiff;
  }
  const recencyDiff =
    Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt);
  if (Number.isFinite(recencyDiff) && recencyDiff !== 0) {
    return recencyDiff;
  }
  return left.opportunityId.localeCompare(right.opportunityId);
}

function selectDiversePassiveBatch(
  sorted: readonly LearningOpportunity[],
  batchMax: number,
  noisyAllowanceRemaining: number,
  requestedLimit = batchMax
): LearningOpportunity[] {
  const limit = Math.min(requestedLimit, batchMax);
  if (sorted.length <= limit) {
    return [...sorted];
  }
  const diversifyNoisySkills = sorted.length > batchMax;
  const selected: LearningOpportunity[] = [];
  const deferred: LearningOpportunity[] = [];
  const noisySkillSeen = new Set<string>();
  for (const opportunity of sorted) {
    if (selected.length >= limit) {
      break;
    }
    if (diversifyNoisySkills && KIND_PRIORITY[opportunity.kind] === NOISY_ALARM_TIER) {
      const skillKey = primarySkillKey(opportunity);
      if (skillKey !== null && noisySkillSeen.has(skillKey)) {
        deferred.push(opportunity);
        continue;
      }
      if (skillKey !== null) {
        noisySkillSeen.add(skillKey);
      }
    }
    selected.push(opportunity);
  }
  for (const opportunity of deferred) {
    if (selected.length >= limit) {
      break;
    }
    selected.push(opportunity);
  }
  // A long backlog of success sequences can otherwise hide chronic failures indefinitely.
  if (
    limit < 4 ||
    noisyAllowanceRemaining <= 0 ||
    selected.some(({ kind }) => KIND_PRIORITY[kind] === NOISY_ALARM_TIER)
  ) {
    return selected;
  }
  const sequences = selected.filter(({ kind }) => kind === "repeated_success_sequence");
  if (sequences.length >= 3) {
    const [chronicFailure] = sorted
      .filter(({ kind, occurrences, deliveryCount, occurrencesSinceDelivery }) =>
        (kind === "skill_underperforming" || (kind === "recurring_failure" && occurrences >= 3)) &&
        // A lifetime-inflated count must not hold the slot after delivery: only
        // failures with fresh activity (or never delivered) stay chronic.
        (occurrencesSinceDelivery > 0 || deliveryCount === 0)
      )
      .sort((left, right) =>
        Number(left.deliveryCount > 0) - Number(right.deliveryCount > 0) ||
        Number(left.kind === "recurring_failure") - Number(right.kind === "recurring_failure") ||
        right.occurrencesSinceDelivery - left.occurrencesSinceDelivery ||
        Date.parse(right.lastSeenAt) - Date.parse(left.lastSeenAt) ||
        left.opportunityId.localeCompare(right.opportunityId)
      );
    if (chronicFailure !== undefined) {
      const lastSequence = sequences.at(-1)!;
      selected[selected.indexOf(lastSequence)] = chronicFailure;
    }
  }
  return selected;
}

export interface LearningHubLimits {
  readonly keyCooldownMs: number;
  readonly severeKeyCooldownMs: number;
  readonly batchMax: number;
  readonly batchWindowMs: number;
  readonly quotaPerHour: number;
  /** Deliveries per key: 10, 20, 40, 80, 120 minutes. */
  readonly recurringBackoffMs: readonly number[];
  readonly evidenceRefsMax: number;
  readonly relatedSkillsMax: number;
  readonly factKeysMax: number;
  readonly factStringMaxChars: number;
  /** Upper bound for stored opportunities; oldest terminal ones go first. */
  readonly maxOpportunities: number;
}

export const DEFAULT_LEARNING_HUB_LIMITS: LearningHubLimits = Object.freeze({
  keyCooldownMs: 20 * 60_000,
  severeKeyCooldownMs: 2 * 60_000,
  batchMax: 4,
  batchWindowMs: 180_000,
  quotaPerHour: 24,
  recurringBackoffMs: Object.freeze([
    10 * 60_000,
    20 * 60_000,
    40 * 60_000,
    80 * 60_000,
    120 * 60_000,
  ]),
  evidenceRefsMax: 10,
  relatedSkillsMax: 3,
  factKeysMax: 16,
  factStringMaxChars: 200,
  maxOpportunities: 512,
});

export interface LearningHubSnapshot {
  readonly version: 1;
  readonly online: boolean;
  readonly onlineMs: number;
  readonly opportunities: readonly LearningOpportunity[];
  readonly detectors: Readonly<Record<string, unknown>>;
  /** Online milliseconds of non-severe deliveries within the last hour. */
  readonly deliveries: readonly number[];
  readonly noisyDeliveries?: readonly number[];
}

export interface LearningOpportunityStore {
  load(sessionKey: string): Promise<LearningHubSnapshot | null>;
  save(sessionKey: string, snapshot: LearningHubSnapshot): Promise<void>;
}

export class LearningHubError extends Error {
  readonly code: "invalid_input" | "corrupt" | "not_found";

  constructor(code: LearningHubError["code"], message: string) {
    super(message);
    this.name = "LearningHubError";
    this.code = code;
  }
}

const HOUR_MS = 3_600_000;
/** The third delivery of the same recurring failure escalates to a wakeup. */
const RECURRING_ESCALATION_DELIVERY = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new LearningHubError("invalid_input", message);
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    return invalid(`${field} must be a non-empty string`);
  }
  return value;
}

function assertFiniteInteger(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    return invalid(`${field} must be a non-negative safe integer`);
  }
  return value;
}

/** ECMAScript Date range; keeps `toISOString` from throwing later. */
const MAX_TIMESTAMP = 8_640_000_000_000_000;

function assertTimestamp(value: unknown, field: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_TIMESTAMP
  ) {
    return invalid(`${field} must be a timestamp within the Date range`);
  }
  return value;
}

const SEVERITY_RANK: Readonly<Record<LearningSeverity, number>> = {
  info: 0,
  notable: 1,
  severe: 2,
};

function maxSeverity(
  left: LearningSeverity,
  right: LearningSeverity
): LearningSeverity {
  return SEVERITY_RANK[right] > SEVERITY_RANK[left] ? right : left;
}

const KIND_SET: ReadonlySet<string> = new Set(LEARNING_SIGNAL_KINDS);

function assertKind(value: unknown, field: string): LearningSignalKind {
  if (typeof value !== "string" || !KIND_SET.has(value)) {
    return invalid(`${field} must be a known learning signal kind`);
  }
  return value as LearningSignalKind;
}

function assertSeverity(value: unknown, field: string): LearningSeverity {
  if (
    typeof value !== "string" ||
    !(LEARNING_SEVERITIES as readonly string[]).includes(value)
  ) {
    return invalid(`${field} must be info, notable, or severe`);
  }
  return value as LearningSeverity;
}

function assertSource(value: unknown, field: string): LearningSignalSource {
  if (
    value !== "generic_detector" &&
    value !== "adapter_declared" &&
    value !== "registry" &&
    value !== "agent"
  ) {
    return invalid(`${field} must be a known learning signal source`);
  }
  return value;
}

function assertFacts(value: unknown, limits: LearningHubLimits): LearningFacts {
  if (!isRecord(value)) {
    return invalid("facts must be an object");
  }
  const keys = Object.keys(value);
  if (keys.length > limits.factKeysMax) {
    return invalid(`facts may contain at most ${limits.factKeysMax} keys`);
  }
  const facts: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    if (key.length === 0 || key.length > 64) {
      invalid("fact keys must be 1 to 64 characters");
    }
    const entry = value[key];
    if (typeof entry === "string") {
      if (entry.length > limits.factStringMaxChars) {
        invalid(
          `fact ${key} must be at most ${limits.factStringMaxChars} characters`
        );
      }
      facts[key] = entry;
    } else if (typeof entry === "number") {
      if (!Number.isFinite(entry)) {
        invalid(`fact ${key} must be finite`);
      }
      facts[key] = entry;
    } else if (typeof entry === "boolean") {
      facts[key] = entry;
    } else {
      invalid(`fact ${key} must be a string, number, or boolean`);
    }
  }
  return facts;
}

function assertEvidenceRef(value: unknown, field: string): EvidenceRef {
  if (!isRecord(value)) {
    return invalid(`${field} must be an object`);
  }
  switch (value.type) {
    case "execution":
      return {
        type: "execution",
        executionId: assertNonEmptyString(value.executionId, `${field}.executionId`),
      };
    case "event":
      return {
        type: "event",
        eventId: assertNonEmptyString(value.eventId, `${field}.eventId`),
      };
    case "world_revision":
      return {
        type: "world_revision",
        revision: assertNonEmptyString(value.revision, `${field}.revision`),
      };
    case "registry_mutation":
      return {
        type: "registry_mutation",
        mutationId: assertNonEmptyString(value.mutationId, `${field}.mutationId`),
      };
    case "memory_record":
      return {
        type: "memory_record",
        recordId: assertNonEmptyString(value.recordId, `${field}.recordId`),
      };
    default:
      return invalid(`${field}.type is not a known evidence reference`);
  }
}

function assertSkillRef(value: unknown, field: string): SkillRef {
  if (!isRecord(value)) {
    return invalid(`${field} must be an object`);
  }
  return {
    namespace: assertNonEmptyString(value.namespace, `${field}.namespace`),
    skillId: assertNonEmptyString(value.skillId, `${field}.skillId`),
    version: assertNonEmptyString(value.version, `${field}.version`),
    contentHash: assertNonEmptyString(value.contentHash, `${field}.contentHash`),
  };
}

function sameSkillRef(left: SkillRef, right: SkillRef): boolean {
  return (
    left.namespace === right.namespace &&
    left.skillId === right.skillId &&
    left.version === right.version &&
    left.contentHash === right.contentHash
  );
}

function addUnique<T>(
  existing: readonly T[],
  incoming: readonly T[],
  equals: (left: T, right: T) => boolean,
  max: number
): readonly T[] {
  const merged: T[] = [];
  for (const entry of [...incoming, ...existing]) {
    if (merged.some((candidate) => equals(candidate, entry))) {
      continue;
    }
    merged.push(entry);
    if (merged.length === max) {
      break;
    }
  }
  return merged;
}

function addUniqueRefs(
  existing: readonly EvidenceRef[],
  incoming: readonly EvidenceRef[],
  max: number
): readonly EvidenceRef[] {
  return addUnique(
    existing,
    incoming,
    (left, right) => JSON.stringify(left) === JSON.stringify(right),
    max
  );
}

function learningSkillRefKey(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
}

export function coveredLearningSkillRefs(
  dependencies: readonly SkillRef[],
  lineageSources?: readonly SkillRef[],
): ReadonlySet<string> {
  return new Set([...dependencies, ...(lineageSources ?? [])].map(learningSkillRefKey));
}

export function supportsLearningDependencyMatching(kind: LearningSignalKind): boolean {
  return kind === "repeated_success_sequence" || kind === "recurring_failure" || kind === "repeated_preemption";
}

/** Match opportunities whose exact refs are all covered by dependencies or lineage. */
export function matchesLearningDependencies(
  opportunity: LearningOpportunity,
  dependencies: readonly SkillRef[],
  lineageSources?: readonly SkillRef[],
): boolean {
  if (!supportsLearningDependencyMatching(opportunity.kind) || opportunity.relatedSkills.length === 0) return false;
  const covered = coveredLearningSkillRefs(dependencies, lineageSources);
  return covered.size > 0 &&
    opportunity.relatedSkills.every((ref) => covered.has(learningSkillRefKey(ref)));
}

function addUniqueSkills(
  existing: readonly SkillRef[],
  incoming: readonly SkillRef[],
  max: number
): readonly SkillRef[] {
  return addUnique(existing, incoming, sameSkillRef, max);
}

function boundedFacts(
  existing: LearningFacts,
  incoming: LearningFacts,
  max: number
): LearningFacts {
  const entries = Object.entries({ ...existing, ...incoming });
  return Object.fromEntries(
    entries.slice(Math.max(0, entries.length - max))
  );
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

function parseIso(value: unknown, field: string): number {
  if (typeof value !== "string") {
    return invalid(`${field} must be an ISO timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    return invalid(`${field} must be a valid ISO timestamp`);
  }
  return parsed;
}

interface SessionState {
  online: boolean;
  onlineMs: number;
  lastWallAt: number;
  opportunities: Map<string, LearningOpportunity>;
  deliveries: number[];
  noisyDeliveries: number[];
  detectors: LearningDetector[];
  loading: Promise<void> | undefined;
  dirty: boolean;
  persistTimer?: NodeJS.Timeout;
}

export interface LearningSignalHubOptions {
  readonly clock?: () => number;
  readonly store?: LearningOpportunityStore;
  /** Detector-only observe write delay, default 0. Flush pending saves before closing. */
  readonly persistDebounceMs?: number;
  readonly limits?: Partial<LearningHubLimits>;
  readonly generateId?: (prefix: string) => string;
  /** Reports a detector failure without stopping other detectors. */
  readonly onDetectorError?: (detectorId: string, error: unknown) => void;
  /**
   * Trusted release usage lookup used by the young-Skill guard. When absent,
   * the guard does not suppress anything and the caller must record that.
   */
  readonly skillUsage?: (ref: SkillRef) => number | Promise<number>;
  /** Related Skills with fewer uses only accumulate; defaults to 3. */
  readonly youngSkillUsageThreshold?: number;
}

export interface LearningOpportunityFilter {
  readonly status?: LearningOpportunityStatus;
  readonly limit?: number;
}

export interface AgentFlagInput {
  readonly note: string;
  readonly evidenceRefs: readonly EvidenceRef[];
  /** Wall-clock time at which the Agent wants to see it again. */
  readonly remindAt?: number;
}

export interface LearningSignalHub {
  /**
   * Registers a detector before any Session is opened. A stateful detector
   * must be supplied as a per-Session registration; a stateless detector may
   * be supplied directly.
   */
  registerDetector(
    detector: LearningDetector | LearningDetectorRegistration
  ): void;
  observe(
    sessionKey: string,
    fact: LearningFact
  ): Promise<readonly LearningOpportunity[]>;
  tick(sessionKey: string): Promise<readonly LearningOpportunity[]>;
  /** Persists pending changes for one Session or all Sessions known to this hub. */
  flush(sessionKey?: string): Promise<void>;
  /** Marks the Session online/offline; offline spans are not counted. */
  setOnline(sessionKey: string, online: boolean, at?: number): Promise<void>;
  /** Passive opportunities ready for the next Run tail. */
  drainPassive(
    sessionKey: string,
    at?: number,
    limit?: number
  ): Promise<readonly LearningDeliverable[]>;
  /** Severe/escalated opportunities that should wake the Agent. */
  drainWakeups(
    sessionKey: string,
    at?: number
  ): Promise<readonly LearningDeliverable[]>;
  list(
    sessionKey: string,
    filter?: LearningOpportunityFilter
  ): Promise<readonly LearningOpportunity[]>;
  get(
    sessionKey: string,
    opportunityId: string
  ): Promise<LearningOpportunity | null>;
  snooze(
    sessionKey: string,
    opportunityId: string,
    until: number,
    at?: number
  ): Promise<LearningOpportunity>;
  dismiss(
    sessionKey: string,
    opportunityId: string,
    reason: string,
    at?: number
  ): Promise<LearningOpportunity>;
  markAddressed(
    sessionKey: string,
    opportunityId: string,
    evidenceRef: EvidenceRef,
    at?: number
  ): Promise<LearningOpportunity>;
  flag(
    sessionKey: string,
    input: AgentFlagInput,
    at?: number
  ): Promise<LearningOpportunity>;
}

/** In-memory default used by tests and by callers without persistence. */
export function createInMemoryLearningOpportunityStore(): LearningOpportunityStore {
  const snapshots = new Map<string, LearningHubSnapshot>();
  return {
    async load(sessionKey) {
      return snapshots.get(sessionKey) ?? null;
    },
    async save(sessionKey, snapshot) {
      snapshots.set(sessionKey, snapshot);
    },
  };
}

export interface FileLearningOpportunityStoreOptions {
  readonly dataDir: string;
}

export function createFileLearningOpportunityStore(
  options: FileLearningOpportunityStoreOptions
): LearningOpportunityStore {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.dataDir !== "string" ||
    options.dataDir.length === 0
  ) {
    invalid("learning opportunity store requires a non-empty dataDir");
  }
  const pathFor = (sessionKey: string): string => {
    const key = assertSafePathSegment(sessionKey, "sessionKey");
    return join(options.dataDir, "sessions", key, "learning-opportunities.json");
  };
  return {
    async load(sessionKey) {
      let raw: unknown;
      try {
        raw = await readJsonFile(pathFor(sessionKey));
      } catch (error) {
        if (error instanceof SyntaxError) {
          throw new LearningHubError(
            "corrupt",
            `learning opportunities for ${sessionKey} are not valid JSON`
          );
        }
        throw error;
      }
      if (raw === undefined || raw === null) {
        return null;
      }
      try {
        return parseSnapshot(raw, PERMISSIVE_PARSE_LIMITS);
      } catch (error) {
        if (error instanceof LearningHubError && error.code === "invalid_input") {
          throw new LearningHubError(
            "corrupt",
            `learning opportunities for ${sessionKey} are invalid`
          );
        }
        throw error;
      }
    },
    async save(sessionKey, snapshot) {
      await writeJsonAtomic(pathFor(sessionKey), snapshot, { compact: true });
    },
  };
}

/**
 * The file store validates structure but must not truncate a snapshot saved
 * with a larger configured limit. The owning hub re-validates with its own
 * limits after loading.
 */
const PERMISSIVE_PARSE_LIMITS: LearningHubLimits = Object.freeze({
  ...DEFAULT_LEARNING_HUB_LIMITS,
  evidenceRefsMax: 1_000_000,
  relatedSkillsMax: 1_000_000,
  factKeysMax: 4_096,
  factStringMaxChars: 1_000_000,
});

const STATUS_SET: ReadonlySet<string> = new Set(LEARNING_OPPORTUNITY_STATUSES);

function parseOpportunity(
  value: unknown,
  limits: LearningHubLimits
): LearningOpportunity {
  if (!isRecord(value)) {
    return invalid("opportunity is not an object");
  }
  if (
    typeof value.status !== "string" ||
    !STATUS_SET.has(value.status)
  ) {
    return invalid("opportunity status is invalid");
  }
  if (!Array.isArray(value.evidenceRefs) || !Array.isArray(value.relatedSkills)) {
    return invalid("opportunity evidence or related Skills are invalid");
  }
  return {
    opportunityId: assertNonEmptyString(value.opportunityId, "opportunityId"),
    kind: assertKind(value.kind, "kind"),
    key: assertNonEmptyString(value.key, "key"),
    severity: assertSeverity(value.severity, "severity"),
    occurrences: assertFiniteInteger(value.occurrences, "occurrences"),
    firstSeenAt: iso(parseIso(value.firstSeenAt, "firstSeenAt")),
    lastSeenAt: iso(parseIso(value.lastSeenAt, "lastSeenAt")),
    facts: assertFacts(value.facts, limits),
    evidenceRefs: value.evidenceRefs.map((entry, index) =>
      assertEvidenceRef(entry, `evidenceRefs[${index}]`)
    ),
    relatedSkills: value.relatedSkills.map((entry, index) =>
      assertSkillRef(entry, `relatedSkills[${index}]`)
    ),
    status: value.status as LearningOpportunityStatus,
    deliveryCount: assertFiniteInteger(value.deliveryCount, "deliveryCount"),
    occurrencesSinceDelivery: assertFiniteInteger(
      value.occurrencesSinceDelivery,
      "occurrencesSinceDelivery"
    ),
    pendingSinceOnlineMs: assertFiniteInteger(
      value.pendingSinceOnlineMs,
      "pendingSinceOnlineMs"
    ),
    ...(value.cooldownUntilOnlineMs === undefined
      ? {}
      : {
          cooldownUntilOnlineMs: assertFiniteInteger(
            value.cooldownUntilOnlineMs,
            "cooldownUntilOnlineMs"
          ),
        }),
    ...(value.snoozedUntil === undefined
      ? {}
      : { snoozedUntil: iso(parseIso(value.snoozedUntil, "snoozedUntil")) }),
    ...(value.dismissedReason === undefined
      ? {}
      : {
          dismissedReason: assertNonEmptyString(
            value.dismissedReason,
            "dismissedReason"
          ),
        }),
  };
}

function parseSnapshot(
  value: unknown,
  limits: LearningHubLimits = DEFAULT_LEARNING_HUB_LIMITS
): LearningHubSnapshot {
  if (!isRecord(value) || value.version !== 1) {
    return invalid("snapshot version is invalid");
  }
  if (
    !Array.isArray(value.opportunities) ||
    !Array.isArray(value.deliveries) ||
    (value.noisyDeliveries !== undefined && !Array.isArray(value.noisyDeliveries)) ||
    !isRecord(value.detectors)
  ) {
    return invalid("snapshot is incomplete");
  }
  return {
    version: 1,
    online: value.online === true,
    onlineMs: assertFiniteInteger(value.onlineMs, "onlineMs"),
    opportunities: value.opportunities.map((entry) =>
      parseOpportunity(entry, limits)
    ),
    detectors: value.detectors,
    // Older snapshots only recorded totals. Charge unknown deliveries to the
    // diagnostic allowance until they age out of this online hour.
    noisyDeliveries: (value.noisyDeliveries ?? value.deliveries).map((entry: unknown, index: number) =>
      assertFiniteInteger(entry, `noisyDeliveries[${index}]`)
    ),
    deliveries: value.deliveries.map((entry, index) =>
      assertFiniteInteger(entry, `deliveries[${index}]`)
    ),
  };
}

function cloneOpportunity(
  opportunity: LearningOpportunity
): LearningOpportunity {
  return {
    ...opportunity,
    facts: { ...opportunity.facts },
    evidenceRefs: opportunity.evidenceRefs.map((entry) => ({ ...entry })),
    relatedSkills: opportunity.relatedSkills.map((entry) => ({ ...entry })),
  };
}

function cooldownFor(
  opportunity: LearningOpportunity,
  limits: LearningHubLimits
): number {
  if (opportunity.severity === "severe") {
    return limits.severeKeyCooldownMs;
  }
  if (opportunity.kind === "recurring_failure") {
    // `deliveryCount` is the count before this delivery: 0 -> 10, 1 -> 20 …
    const index = Math.min(
      opportunity.deliveryCount,
      limits.recurringBackoffMs.length - 1
    );
    return limits.recurringBackoffMs[index]!;
  }
  return limits.keyCooldownMs;
}

function escalates(opportunity: LearningOpportunity): boolean {
  return (
    opportunity.kind === "recurring_failure" &&
    opportunity.deliveryCount >= RECURRING_ESCALATION_DELIVERY - 1
  );
}

function validateOptions(options: LearningSignalHubOptions): void {
  if (typeof options !== "object" || options === null) {
    invalid("learning hub options must be an object");
  }
  if (options.clock !== undefined && typeof options.clock !== "function") {
    invalid("clock must be a function");
  }
  if (options.generateId !== undefined && typeof options.generateId !== "function") {
    invalid("generateId must be a function");
  }
  if (options.onDetectorError !== undefined && typeof options.onDetectorError !== "function") {
    invalid("onDetectorError must be a function");
  }
  if (
    options.persistDebounceMs !== undefined &&
    (!Number.isInteger(options.persistDebounceMs) ||
      options.persistDebounceMs < 0 ||
      options.persistDebounceMs > 2_147_483_647)
  ) {
    invalid("persistDebounceMs must be an integer between 0 and 2147483647");
  }
  if (options.skillUsage !== undefined && typeof options.skillUsage !== "function") {
    invalid("skillUsage must be a function");
  }
  if (
    options.youngSkillUsageThreshold !== undefined &&
    (!Number.isSafeInteger(options.youngSkillUsageThreshold) ||
      options.youngSkillUsageThreshold < 0)
  ) {
    invalid("youngSkillUsageThreshold must be a non-negative safe integer");
  }
  if (options.limits !== undefined) {
    const integerLimits = new Set<keyof LearningHubLimits>([
      "keyCooldownMs",
      "severeKeyCooldownMs",
      "batchMax",
      "batchWindowMs",
      "quotaPerHour",
      "evidenceRefsMax",
      "relatedSkillsMax",
      "factKeysMax",
      "factStringMaxChars",
      "maxOpportunities",
    ]);
    for (const [key, value] of Object.entries(options.limits)) {
      if (key === "recurringBackoffMs") {
        if (
          !Array.isArray(value) ||
          value.length === 0 ||
          !value.every(
            (entry) =>
              typeof entry === "number" &&
              Number.isSafeInteger(entry) &&
              entry > 0
          )
        ) {
          invalid(
            "limits.recurringBackoffMs must be a non-empty positive safe-integer array"
          );
        }
        continue;
      }
      if (
        !integerLimits.has(key as keyof LearningHubLimits) ||
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      ) {
        invalid(`limits.${key} must be a non-negative safe integer`);
      }
      if ((key === "batchMax" || key === "maxOpportunities") && value < 1) {
        invalid(`limits.${key} must be at least 1`);
      }
    }
  }
}

export function createLearningSignalHub(
  options: LearningSignalHubOptions = {}
): LearningSignalHub {
  validateOptions(options);
  const clock = options.clock ?? Date.now;
  const store = options.store ?? createInMemoryLearningOpportunityStore();
  const persistDebounceMs = options.persistDebounceMs ?? 0;
  const limits: LearningHubLimits = {
    ...DEFAULT_LEARNING_HUB_LIMITS,
    ...(options.limits ?? {}),
  };
  const maxNoisyPerHour = Math.min(6, Math.floor(limits.quotaPerHour / 2));
  const detectorRegistrations: {
    readonly id: string;
    readonly create: (sessionKey: string) => LearningDetector;
  }[] = [];
  const sessions = new Map<string, SessionState>();
  const youngSkillUsageThreshold = options.youngSkillUsageThreshold ?? 3;

  const evict = (state: SessionState): void => {
    const excess = state.opportunities.size - limits.maxOpportunities;
    if (excess <= 0) {
      return;
    }
    const rank = (opportunity: LearningOpportunity): number =>
      opportunity.status === "addressed" ||
      opportunity.status === "dismissed"
        ? 0
        : opportunity.status === "delivered"
          ? 1
          : 2;
    const ordered = [...state.opportunities.values()].sort(
      (left, right) =>
        rank(left) - rank(right) ||
        left.lastSeenAt.localeCompare(right.lastSeenAt) ||
        left.opportunityId.localeCompare(right.opportunityId)
    );
    for (const victim of ordered.slice(0, excess)) {
      state.opportunities.delete(victim.opportunityId);
    }
    state.dirty = true;
  };

  const createDetectors = (sessionKey: string): LearningDetector[] =>
    detectorRegistrations.map((registration) => {
      const detector = registration.create(sessionKey);
      if (
        typeof detector !== "object" ||
        detector === null ||
        detector.id !== registration.id ||
        typeof detector.onFact !== "function" ||
        !Array.isArray(detector.subscribes)
      ) {
        invalid(
          `detector ${registration.id} did not create a valid per-Session instance`
        );
      }
      return detector;
    });

  const stateFor = async (sessionKey: string): Promise<SessionState> => {
    assertSafePathSegment(sessionKey, "sessionKey");
    const existing = sessions.get(sessionKey);
    if (existing !== undefined) {
      if (existing.loading !== undefined) {
        try {
          await existing.loading;
        } catch (error) {
          // A failed load must not poison the Session forever; a later call
          // retries from disk.
          sessions.delete(sessionKey);
          throw error;
        }
      }
      return existing;
    }
    const state: SessionState = {
      online: true,
      onlineMs: 0,
      lastWallAt: clock(),
      opportunities: new Map(),
      deliveries: [],
      noisyDeliveries: [],
      detectors: createDetectors(sessionKey),
      loading: undefined,
      dirty: false,
    };
    sessions.set(sessionKey, state);
    state.loading = (async () => {
      const loaded = await store.load(sessionKey);
      if (loaded !== null) {
        let snapshot: LearningHubSnapshot;
        try {
          snapshot = parseSnapshot(loaded, limits);
        } catch (error) {
          if (
            error instanceof LearningHubError &&
            error.code === "invalid_input"
          ) {
            throw new LearningHubError(
              "corrupt",
              `learning opportunities for ${sessionKey} are invalid`
            );
          }
          throw error;
        }
        state.online = snapshot.online;
        state.onlineMs = snapshot.onlineMs;
        // Never count the wall-clock gap since the last save as online time.
        state.lastWallAt = clock();
        state.deliveries = [...snapshot.deliveries];
        state.noisyDeliveries = [...(snapshot.noisyDeliveries ?? [])];
        for (const opportunity of snapshot.opportunities) {
          state.opportunities.set(opportunity.opportunityId, {
            ...cloneOpportunity(opportunity),
            evidenceRefs: opportunity.evidenceRefs.slice(
              0,
              limits.evidenceRefsMax
            ),
            relatedSkills: opportunity.relatedSkills.slice(
              0,
              limits.relatedSkillsMax
            ),
          });
        }
        for (const detector of state.detectors) {
          const saved = snapshot.detectors[detector.id];
          if (saved !== undefined && detector.restore !== undefined) {
            try {
              detector.restore(saved);
            } catch {
              throw new LearningHubError(
                "corrupt",
                `detector ${detector.id} state is invalid`
              );
            }
          }
        }
        evict(state);
      }
    })().catch((error: unknown) => {
      sessions.delete(sessionKey);
      throw error;
    });
    await state.loading;
    return state;
  };

  const queues = new Map<string, Promise<unknown>>();
  const pendingCounts = new Map<string, number>();
  const hasQueuedFollowup = (sessionKey: string): boolean =>
    (pendingCounts.get(sessionKey) ?? 0) > 1;
  const serialize = <T>(
    sessionKey: string,
    task: () => Promise<T>
  ): Promise<T> => {
    pendingCounts.set(sessionKey, (pendingCounts.get(sessionKey) ?? 0) + 1);
    const previous = queues.get(sessionKey) ?? Promise.resolve();
    const run = async (): Promise<T> => {
      try {
        return await task();
      } finally {
        const remaining = (pendingCounts.get(sessionKey) ?? 1) - 1;
        if (remaining <= 0) {
          pendingCounts.delete(sessionKey);
        } else {
          pendingCounts.set(sessionKey, remaining);
        }
      }
    };
    const next = previous.then(run, run);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    queues.set(sessionKey, tail);
    void tail.finally(() => {
      if (queues.get(sessionKey) === tail) {
        queues.delete(sessionKey);
      }
    });
    return next;
  };

  const wallAtOr = (at?: number): number =>
    assertTimestamp(at ?? clock(), "at");

  const advanceOnline = (state: SessionState, wallAt: number): number => {
    if (wallAt > state.lastWallAt) {
      if (state.online) {
        state.onlineMs += wallAt - state.lastWallAt;
      }
      state.lastWallAt = wallAt;
    }
    return state.onlineMs;
  };

  const save = async (
    sessionKey: string,
    state: SessionState
  ): Promise<void> => {
    clearTimeout(state.persistTimer);
    state.persistTimer = undefined;
    evict(state);
    const detectorState: Record<string, unknown> = {};
    for (const detector of state.detectors) {
      if (detector.snapshot !== undefined) {
        detectorState[detector.id] = detector.snapshot();
      }
    }
    await store.save(sessionKey, {
      version: 1,
      online: state.online,
      onlineMs: state.onlineMs,
      opportunities: [...state.opportunities.values()].map(cloneOpportunity),
      detectors: detectorState,
      deliveries: [...state.deliveries],
      noisyDeliveries: [...state.noisyDeliveries],
    });
    state.dirty = false;
  };

  const nextId = (): string =>
    options.generateId === undefined
      ? `opp_${randomUUID()}`
      : options.generateId("opp");

  const validateSignal = (signal: LearningSignal): LearningSignal => {
    if (!isRecord(signal)) {
      return invalid("learning signal must be an object");
    }
    if (!Array.isArray(signal.evidenceRefs)) {
      return invalid("signal.evidenceRefs must be an array");
    }
    const evidenceRefs = signal.evidenceRefs.map((entry, index) =>
      assertEvidenceRef(entry, `evidenceRefs[${index}]`)
    );
    if (evidenceRefs.length > limits.evidenceRefsMax) {
      invalid(`signal may carry at most ${limits.evidenceRefsMax} evidence refs`);
    }
    const relatedSkills = Array.isArray(signal.relatedSkills)
      ? signal.relatedSkills.map((entry, index) =>
          assertSkillRef(entry, `relatedSkills[${index}]`)
        )
      : [];
    if (relatedSkills.length > limits.relatedSkillsMax) {
      invalid(`signal may reference at most ${limits.relatedSkillsMax} Skills`);
    }
    const observedAt = parseIso(signal.observedAt, "signal.observedAt");
    return {
      kind: assertKind(signal.kind, "signal.kind"),
      key: assertNonEmptyString(signal.key, "signal.key"),
      severity: assertSeverity(signal.severity, "signal.severity"),
      facts: assertFacts(signal.facts, limits),
      evidenceRefs,
      observedAt: iso(observedAt),
      source: assertSource(signal.source, "signal.source"),
      ...(relatedSkills.length === 0 ? {} : { relatedSkills }),
    };
  };

  const mergeSignal = (
    state: SessionState,
    signal: LearningSignal,
    onlineAt: number,
    wallAt: number
  ): LearningOpportunity => {
    const existing = [...state.opportunities.values()].find(
      (opportunity) => opportunity.key === signal.key
    );
    if (existing === undefined) {
      const created: LearningOpportunity = {
        opportunityId: nextId(),
        kind: signal.kind,
        key: signal.key,
        severity: signal.severity,
        occurrences: 1,
        firstSeenAt: iso(wallAt),
        lastSeenAt: iso(wallAt),
        facts: signal.facts,
        evidenceRefs: signal.evidenceRefs,
        relatedSkills: signal.relatedSkills ?? [],
        status: "open",
        deliveryCount: 0,
        occurrencesSinceDelivery: 1,
        pendingSinceOnlineMs: onlineAt,
      };
      state.opportunities.set(created.opportunityId, created);
      state.dirty = true;
      return cloneOpportunity(created);
    }

    const cooldown = existing.cooldownUntilOnlineMs ?? 0;
    const suppressed =
      (existing.status === "dismissed" || existing.status === "delivered") &&
      onlineAt < cooldown;
    const reopened =
      !suppressed &&
      (existing.status === "dismissed" || existing.status === "addressed");
    const severeUpgrade =
      existing.severity !== "severe" && signal.severity === "severe";
    const updated: LearningOpportunity = {
      ...existing,
      severity: maxSeverity(existing.severity, signal.severity),
      occurrences: existing.occurrences + 1,
      lastSeenAt: iso(wallAt),
      facts: boundedFacts(existing.facts, signal.facts, limits.factKeysMax),
      evidenceRefs: addUniqueRefs(
        existing.evidenceRefs,
        signal.evidenceRefs,
        limits.evidenceRefsMax
      ),
      relatedSkills: addUniqueSkills(
        existing.relatedSkills,
        signal.relatedSkills ?? [],
        limits.relatedSkillsMax
      ),
      occurrencesSinceDelivery: existing.occurrencesSinceDelivery + 1,
      // A severe fact must not inherit a long notable cooldown. The same-key
      // severe cooldown is two minutes from this observation.
      ...(severeUpgrade &&
      (existing.status === "delivered" || existing.status === "dismissed")
        ? {
            cooldownUntilOnlineMs: onlineAt + limits.severeKeyCooldownMs,
          }
        : {}),
      ...(reopened
        ? {
            status: "open" as const,
            occurrencesSinceDelivery: 1,
            pendingSinceOnlineMs: onlineAt,
            cooldownUntilOnlineMs: undefined,
            snoozedUntil: undefined,
          }
        : {}),
    };
    state.opportunities.set(updated.opportunityId, updated);
    state.dirty = true;
    return cloneOpportunity(updated);
  };

  const markDelivered = (
    state: SessionState,
    opportunity: LearningOpportunity,
    onlineAt: number
  ): LearningOpportunity => {
    const updated: LearningOpportunity = {
      ...opportunity,
      status: "delivered",
      deliveryCount: opportunity.deliveryCount + 1,
      occurrencesSinceDelivery: 0,
      cooldownUntilOnlineMs: onlineAt + cooldownFor(opportunity, limits),
      snoozedUntil: undefined,
    };
    state.opportunities.set(updated.opportunityId, updated);
    if (opportunity.severity !== "severe") {
      state.deliveries.push(onlineAt);
      if (KIND_PRIORITY[opportunity.kind] === NOISY_ALARM_TIER) {
        state.noisyDeliveries.push(onlineAt);
      }
    }
    state.dirty = true;
    return cloneOpportunity(updated);
  };

  const pruneDeliveries = (
    state: SessionState,
    onlineAt: number
  ): number => {
    state.deliveries = state.deliveries.filter(
      (value) => onlineAt - value < HOUR_MS
    );
    state.noisyDeliveries = state.noisyDeliveries.filter(value => onlineAt - value < HOUR_MS);
    return state.deliveries.length;
  };

  const isReady = (
    opportunity: LearningOpportunity,
    onlineAt: number,
    wallAt: number
  ): boolean => {
    if (opportunity.status === "addressed") {
      return false;
    }
    if (opportunity.status === "snoozed") {
      const until =
        opportunity.snoozedUntil === undefined
          ? 0
          : Date.parse(opportunity.snoozedUntil);
      return wallAt >= until;
    }
    if (opportunity.status === "dismissed") {
      return (
        onlineAt >= (opportunity.cooldownUntilOnlineMs ?? 0) &&
        opportunity.occurrencesSinceDelivery > 0
      );
    }
    if (opportunity.status === "delivered") {
      return (
        onlineAt >= (opportunity.cooldownUntilOnlineMs ?? 0) &&
        opportunity.occurrencesSinceDelivery > 0
      );
    }
    return true;
  };

  const collectReady = (
    state: SessionState,
    onlineAt: number,
    wallAt: number,
    mode: "passive" | "wakeup"
  ): LearningOpportunity[] => {
    const targets = (opportunity: LearningOpportunity): boolean =>
      mode === "wakeup"
        ? opportunity.severity === "severe" || escalates(opportunity)
        : opportunity.severity !== "severe" && !escalates(opportunity);
    const byDelivery = [...state.opportunities.values()]
      .filter((opportunity) => isReady(opportunity, onlineAt, wallAt))
      .filter(targets)
      .sort(compareReadyOpportunities);
    // Reorder only the slots held by success sequences so other kinds retain their delivery order.
    const sequences = byDelivery.filter(entry => entry.kind === "repeated_success_sequence")
      .sort((left, right) => compareReadyOpportunities(left, right, true));
    let sequenceIndex = 0;
    return byDelivery.map(entry =>
      entry.kind === "repeated_success_sequence" ? sequences[sequenceIndex++]! : entry
    );
  };

  const passiveWindowClosed = (
    opportunities: readonly LearningOpportunity[],
    onlineAt: number
  ): boolean =>
    opportunities.length < limits.batchMax &&
    !opportunities.some(opportunity => onlineAt - opportunity.pendingSinceOnlineMs >= limits.batchWindowMs);

  const youngSkillGuard = async (
    opportunity: LearningOpportunity
  ): Promise<boolean> => {
    if (
      opportunity.severity === "severe" ||
      options.skillUsage === undefined ||
      (opportunity.kind !== "recurring_failure" &&
        opportunity.kind !== "skill_underperforming")
    ) {
      return true;
    }
    const ref = opportunity.relatedSkills[0];
    if (ref === undefined) {
      return true;
    }
    const usage = await options.skillUsage(ref);
    if (!Number.isFinite(usage) || usage < 0) {
      invalid("skillUsage must return a non-negative finite number");
    }
    return usage >= youngSkillUsageThreshold;
  };

  const deliver = async (
    state: SessionState,
    onlineAt: number,
    wallAt: number,
    mode: "passive" | "wakeup",
    limit?: number
  ): Promise<readonly LearningDeliverable[]> => {
    const ready = collectReady(state, onlineAt, wallAt, mode);
    if (ready.length === 0 || (mode === "passive" && passiveWindowClosed(ready, onlineAt))) {
      return [];
    }
    // Evaluate every guard before mutating state or selecting reserved batch slots,
    // so young skills neither starve mature chronic failures nor shrink batch size,
    // and a failing injected lookup cannot lose an earlier deliverable.
    const guardedReady: LearningOpportunity[] = [];
    for (const candidate of ready) {
      if (await youngSkillGuard(candidate)) {
        guardedReady.push(candidate);
      }
    }
    if (guardedReady.length === 0 || (mode === "passive" && passiveWindowClosed(guardedReady, onlineAt))) {
      return [];
    }
    let remaining = limits.quotaPerHour - pruneDeliveries(state, onlineAt);
    const noisyAllowanceRemaining = Math.max(0, maxNoisyPerHour - state.noisyDeliveries.length);
    const candidates = mode === "wakeup"
      ? (limit === undefined ? guardedReady : guardedReady.slice(0, limit))
      : selectDiversePassiveBatch(guardedReady, limits.batchMax, noisyAllowanceRemaining, limit);
    const deliverable: LearningDeliverable[] = [];
    for (const candidate of candidates) {
      const quotaExempt = candidate.severity === "severe";
      const noisyBudgetSpent = KIND_PRIORITY[candidate.kind] === NOISY_ALARM_TIER &&
        state.noisyDeliveries.length >= maxNoisyPerHour;
      if (!quotaExempt && (remaining <= 0 || noisyBudgetSpent)) {
        continue;
      }
      if (!quotaExempt) {
        remaining -= 1;
      }
      const wakeup =
        mode === "wakeup" ||
        candidate.severity === "severe" ||
        escalates(candidate);
      deliverable.push({
        opportunity: markDelivered(state, candidate, onlineAt),
        delivery: wakeup ? "deliberate_wakeup" : "passive",
      });
    }
    return deliverable;
  };

  const runDetectors = (
    state: SessionState,
    sessionKey: string,
    wallAt: number,
    fact?: LearningFact
  ): LearningSignal[] => {
    const context: LearningDetectorContext = {
      sessionKey,
      onlineAt: state.onlineMs,
      wallAt,
    };
    const validated: LearningSignal[] = [];
    for (const detector of state.detectors) {
      if (fact !== undefined) {
        if (!detector.subscribes.includes(fact.source)) {
          continue;
        }
      } else if (detector.tick === undefined) {
        continue;
      }
      let signals: readonly LearningSignal[];
      try {
        signals =
          fact !== undefined
            ? detector.onFact(fact, context)
            : detector.tick!(context);
      } catch (error) {
        options.onDetectorError?.(detector.id, error);
        continue;
      }
      for (const signal of signals) {
        // Validate every signal before merging any of them, so a malformed
        // detector output cannot leave a partially applied batch.
        validated.push(validateSignal(signal));
      }
    }
    return validated;
  };

  const hub: LearningSignalHub = {
    registerDetector(input) {
      if (typeof input !== "object" || input === null) {
        invalid("detector is invalid");
      }
      const id = assertNonEmptyString(
        (input as { readonly id?: unknown }).id,
        "detector.id"
      );
      let create: (sessionKey: string) => LearningDetector;
      if (typeof (input as { create?: unknown }).create === "function") {
        const registration = input as LearningDetectorRegistration;
        create = (sessionKey) => registration.create(sessionKey);
      } else {
        const detector = input as LearningDetector;
        if (
          typeof detector.onFact !== "function" ||
          !Array.isArray(detector.subscribes)
        ) {
          invalid("detector is invalid");
        }
        if (
          detector.snapshot !== undefined ||
          detector.restore !== undefined
        ) {
          invalid(
            "stateful detectors must be registered with a per-Session factory"
          );
        }
        create = () => detector;
      }
      if (sessions.size > 0) {
        invalid("detectors must be registered before opening a Session");
      }
      if (detectorRegistrations.some((entry) => entry.id === id)) {
        invalid(`detector ${id} is already registered`);
      }
      detectorRegistrations.push({ id, create });
    },

    async observe(sessionKey, fact) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        if (
          typeof fact !== "object" ||
          fact === null ||
          !(LEARNING_FACT_SOURCES as readonly string[]).includes(fact.source)
        ) {
          invalid("fact.source is invalid");
        }
        const wallAt = assertTimestamp(fact.at, "fact.at");
        advanceOnline(state, wallAt);
        if (!state.online) {
          // Offline observations are not Agent experience and produce no
          // learning signals.
          return [];
        }
        const validated = runDetectors(state, sessionKey, wallAt, fact);
        const touched = validated.map((signal) =>
          mergeSignal(state, signal, state.onlineMs, wallAt)
        );
        if (
          state.detectors.some(
            (detector) =>
              detector.snapshot !== undefined &&
              detector.subscribes.includes(fact.source)
          )
        ) {
          state.dirty = true;
        }
        if (touched.length > 0) {
          await save(sessionKey, state);
        } else if (state.dirty && persistDebounceMs > 0) {
          if (state.persistTimer === undefined) {
            // Keep the first deadline so a steady stream of observations still saves.
            const timer = setTimeout(() => {
              void serialize(sessionKey, async () => {
                if (state.persistTimer === timer) await save(sessionKey, state);
              }).catch((error: unknown) => {
                // A failed save leaves the Session dirty for the next save or flush.
                const message = error instanceof Error ? error.message : String(error);
                process.emitWarning(`Could not persist learning signals for ${sessionKey}: ${message}`);
              });
            }, persistDebounceMs).unref();
            state.persistTimer = timer;
          }
        } else if (state.dirty && !hasQueuedFollowup(sessionKey)) {
          await save(sessionKey, state);
        }
        return touched;
      });
    },

    async flush(sessionKey) {
      const keys = sessionKey === undefined
        ? new Set([...sessions.keys(), ...queues.keys()])
        : [assertSafePathSegment(sessionKey, "sessionKey")];
      await Promise.all(Array.from(keys, (key) => serialize(key, async () => {
        const state = sessions.get(key);
        if (state?.dirty) await save(key, state);
      })));
    },

    async tick(sessionKey) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr();
        advanceOnline(state, wallAt);
        if (!state.online) {
          return [];
        }
        const validated = runDetectors(state, sessionKey, wallAt);
        const touched = validated.map((signal) =>
          mergeSignal(state, signal, state.onlineMs, wallAt)
        );
        if (
          state.detectors.some(
            (detector) =>
              detector.snapshot !== undefined && detector.tick !== undefined
          )
        ) {
          state.dirty = true;
        }
        if (
          state.dirty &&
          (touched.length > 0 || !hasQueuedFollowup(sessionKey))
        ) {
          await save(sessionKey, state);
        }
        return touched;
      });
    },

    async setOnline(sessionKey, online, at) {
      await serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const requested = wallAtOr(at);
        // A caller cannot rewind the monotonic online clock.
        const wallAt = Math.max(requested, state.lastWallAt);
        advanceOnline(state, wallAt);
        state.online = online;
        state.lastWallAt = wallAt;
        state.dirty = true;
        await save(sessionKey, state);
      });
    },

    async drainPassive(sessionKey, at, limit) {
      if (
        limit !== undefined &&
        (!Number.isSafeInteger(limit) || limit < 1)
      ) {
        invalid("limit must be a positive integer");
      }
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        const onlineAt = advanceOnline(state, wallAt);
        if (!state.online) {
          // Delivering while offline would consume the at-most-once slot for
          // an observation the Agent never made.
          return [];
        }
        const delivered = await deliver(state, onlineAt, wallAt, "passive", limit);
        if (state.dirty) {
          await save(sessionKey, state);
        }
        return delivered;
      });
    },

    async drainWakeups(sessionKey, at) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        const onlineAt = advanceOnline(state, wallAt);
        if (!state.online) {
          return [];
        }
        const delivered = await deliver(state, onlineAt, wallAt, "wakeup");
        if (state.dirty) {
          await save(sessionKey, state);
        }
        return delivered;
      });
    },

    async list(sessionKey, filter) {
      const state = await stateFor(sessionKey);
      const status = filter?.status;
      if (status !== undefined && !STATUS_SET.has(status)) {
        invalid("filter.status is invalid");
      }
      const limit = filter?.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1) {
        invalid("filter.limit must be a positive integer");
      }
      return [...state.opportunities.values()]
        .filter((opportunity) =>
          status === undefined ? true : opportunity.status === status
        )
        .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt))
        .slice(0, limit)
        .map(cloneOpportunity);
    },

    async get(sessionKey, opportunityId) {
      const state = await stateFor(sessionKey);
      assertNonEmptyString(opportunityId, "opportunityId");
      const found = state.opportunities.get(opportunityId);
      return found === undefined ? null : cloneOpportunity(found);
    },

    async snooze(sessionKey, opportunityId, until, at) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        advanceOnline(state, wallAt);
        const opportunity = requireOpportunity(state, opportunityId);
        const untilWall = assertTimestamp(until, "until");
        if (untilWall <= wallAt) {
          invalid("until must be in the future");
        }
        const updated: LearningOpportunity = {
          ...opportunity,
          status: "snoozed",
          snoozedUntil: iso(untilWall),
        };
        state.opportunities.set(opportunityId, updated);
        state.dirty = true;
        await save(sessionKey, state);
        return cloneOpportunity(updated);
      });
    },

    async dismiss(sessionKey, opportunityId, reason, at) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        advanceOnline(state, wallAt);
        assertNonEmptyString(reason, "reason");
        const opportunity = requireOpportunity(state, opportunityId);
        const updated: LearningOpportunity = {
          ...opportunity,
          status: "dismissed",
          occurrencesSinceDelivery: 0,
          cooldownUntilOnlineMs: state.onlineMs + limits.keyCooldownMs,
          dismissedReason: reason,
        };
        state.opportunities.set(opportunityId, updated);
        state.dirty = true;
        await save(sessionKey, state);
        return cloneOpportunity(updated);
      });
    },

    async markAddressed(sessionKey, opportunityId, evidenceRef, at) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        advanceOnline(state, wallAt);
        const opportunity = requireOpportunity(state, opportunityId);
        const ref = assertEvidenceRef(evidenceRef, "evidenceRef");
        const updated: LearningOpportunity = {
          ...opportunity,
          status: "addressed",
          evidenceRefs: addUniqueRefs(
            opportunity.evidenceRefs,
            [ref],
            limits.evidenceRefsMax
          ),
        };
        state.opportunities.set(opportunityId, updated);
        state.dirty = true;
        await save(sessionKey, state);
        return cloneOpportunity(updated);
      });
    },

    async flag(sessionKey, input, at) {
      return serialize(sessionKey, async () => {
        const state = await stateFor(sessionKey);
        const wallAt = wallAtOr(at);
        advanceOnline(state, wallAt);
        if (!isRecord(input) || typeof input.note !== "string") {
          invalid("flag input requires a note");
        }
        const note = input.note;
        if (note.length === 0 || note.length > limits.factStringMaxChars) {
          invalid(
            `note must be 1 to ${limits.factStringMaxChars} characters`
          );
        }
        if (!Array.isArray(input.evidenceRefs)) {
          invalid("evidenceRefs must be an array");
        }
        const evidenceRefs = input.evidenceRefs.map((entry, index) =>
          assertEvidenceRef(entry, `evidenceRefs[${index}]`)
        );
        if (
          evidenceRefs.length === 0 ||
          evidenceRefs.length > limits.evidenceRefsMax
        ) {
          invalid(
            `evidenceRefs must contain 1 to ${limits.evidenceRefsMax} refs`
          );
        }
        const remindAt = input.remindAt;
        if (remindAt !== undefined) {
          assertTimestamp(remindAt, "remindAt");
        }
        const opportunityId = nextId();
        const created: LearningOpportunity = {
          opportunityId,
          kind: "agent_flagged",
          key: `agent:${opportunityId}`,
          severity: "info",
          occurrences: 1,
          firstSeenAt: iso(wallAt),
          lastSeenAt: iso(wallAt),
          facts: { note },
          evidenceRefs,
          relatedSkills: [],
          status: remindAt === undefined ? "open" : "snoozed",
          deliveryCount: 0,
          occurrencesSinceDelivery: 1,
          pendingSinceOnlineMs: state.onlineMs,
          ...(remindAt === undefined ? {} : { snoozedUntil: iso(remindAt) }),
        };
        state.opportunities.set(created.opportunityId, created);
        state.dirty = true;
        await save(sessionKey, state);
        return cloneOpportunity(created);
      });
    },
  };

  function requireOpportunity(
    state: SessionState,
    opportunityId: string
  ): LearningOpportunity {
    assertNonEmptyString(opportunityId, "opportunityId");
    const found = state.opportunities.get(opportunityId);
    if (found === undefined) {
      throw new LearningHubError(
        "not_found",
        `learning opportunity ${opportunityId} does not exist`
      );
    }
    return found;
  }

  return hub;
}
