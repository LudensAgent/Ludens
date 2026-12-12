/**
 * Skill lifecycle observation and registry detectors (F3a-T3).
 *
 * The reader only calls Registry read methods. It projects lifecycle records
 * and bounded catalog facts; detectors turn them into learning opportunities.
 * Nothing here writes the Registry, publishes, retires, or selects a Skill.
 */

import { createHash } from "node:crypto";

import type { GameVersion, SkillRef } from "@ludensagent/capabilities/contracts";
import {
  analyzeSkillConflicts,
  assessSourceRetirement,
  compareSkills,
  type SkillComparison,
} from "@ludensagent/capabilities/evolution";
import type {
  CandidateView,
  ExactSkillView,
  RegistryContext,
  RegistryEvidenceRecord,
  RegistryReadScope,
  RegistrySkillSummary,
  TrialOutcome,
  TrialRecord,
  ValidationRecord,
} from "@ludensagent/capabilities/registry";
import type { SkillRegistry } from "@ludensagent/capabilities/registry";
import type { SkillExecutionLifecycleEvent } from "@ludensagent/execution";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type {
  LearningDetector,
  LearningDetectorContext,
  LearningDetectorRegistration,
  LearningFact,
  LearningSignal,
  EvidenceRef,
} from "@ludensagent/composition/learning-signals";

type LifecycleRecord = ExactSkillView["lifecycle"][number];
type LifecycleOperation = LifecycleRecord["operation"];
type SkillRelease = ExactSkillView["releases"][number];
type ReleaseStatus = SkillRelease["status"];

export type SkillLifecycleOperation =
  | "create"
  | "revise"
  | "validate"
  | "trial"
  | "usage"
  | "publish"
  | "deprecate"
  | "disable"
  | "enable"
  | "revoke"
  | "execution_completed"
  | "execution_failed"
  | "execution_cancelled";

/** Unified `skill.lifecycle` observation for F4 and host observers. */
export interface SkillLifecycleObservation {
  readonly observationId: string;
  readonly source: "registry" | "l4";
  readonly operation: SkillLifecycleOperation;
  readonly ref: SkillRef;
  readonly objectId: string;
  readonly recordedAt: string;
  readonly status: string;
  readonly mutationId?: string;
  readonly executionId?: string;
}

export const UNTRIED_CANDIDATE_RUNS = 10;
const UNTRIED_CANDIDATE_THRESHOLDS: readonly number[] = [
  UNTRIED_CANDIDATE_RUNS,
  UNTRIED_CANDIDATE_RUNS * 4,
  UNTRIED_CANDIDATE_RUNS * 10,
];
export const UNDERPERFORMING_TRIALS = 4;
export const UNDERPERFORMING_SUCCESS_RATE = 0.25;
export const CATALOG_CANDIDATE_THRESHOLD = 8;
export const CATALOG_CONFLICT_THRESHOLD = 3;
export const CATALOG_INTERVAL_MS = 30 * 60_000;
export const MAX_CATALOG_REFS = 32;
export const MAX_CATALOG_PAIRS = 16;

/** Only the read surface; a reader cannot acquire a Registry writer. */
export type SkillLifecycleRegistryPort = Pick<
  SkillRegistry,
  | "getCatalogRevision"
  | "listAuthorized"
  | "getExact"
  | "getCandidate"
  | "getEvidenceRecord"
>;

export type RegistryFact =
  | {
      readonly kind: "candidate";
      readonly ref: SkillRef;
      readonly candidateRevision: number;
      readonly createdAt: string;
      readonly hasTrial: boolean;
      readonly hasValidation: boolean;
      readonly readyForTrial: boolean;
      readonly mutationId?: string;
    }
  | {
      readonly kind: "trial";
      readonly ref: SkillRef;
      readonly trialId: string;
      readonly releaseId?: string;
      readonly outcome: TrialOutcome;
      readonly recordedAt: string;
      readonly mutationId: string;
    }
  | {
      readonly kind: "release";
      readonly ref: SkillRef;
      readonly releaseId: string;
      readonly status: ReleaseStatus;
      readonly publishedAt: string;
      readonly mutationId: string;
      /**
       * Skill definition kind for this release. Omitted in older snapshots.
       * Base Skills are adapter-backed and never Agent-authored, so their
       * failures are environment facts rather than Skill-maintenance targets.
       */
      readonly skillKind?: "base" | "derived";
    }
  | {
      readonly kind: "catalog";
      readonly candidateCount: number;
      readonly conflictCount: number;
      readonly comparisonDifferenceCount: number;
      readonly retirableCount: number;
      readonly retirementBlockerCount?: number;
      readonly signature: string;
    };

export interface SkillLifecyclePollResult {
  /** New unified `skill.lifecycle` observations for the host/F4 stream. */
  readonly observations: readonly SkillLifecycleObservation[];
  /** Registry facts wrapped for the Learning Signal Hub. */
  readonly facts: readonly LearningFact[];
}

export interface SkillLifecycleReaderOptions {
  readonly registry: SkillLifecycleRegistryPort;
  readonly context: RegistryContext;
  readonly namespaces: readonly string[];
  readonly clock?: () => number;
  readonly maxRefs?: number;
  readonly gameVersion?: GameVersion;
  readonly environmentRevision?: string;
}

export interface SkillLifecycleReader {
  poll(): Promise<SkillLifecyclePollResult>;
}

function refKey(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
}

function candidateKey(ref: SkillRef, revision: number): string {
  return `${refKey(ref)}:${revision}`;
}

function sameSkillRef(left: SkillRef, right: SkillRef): boolean {
  return (
    left.namespace === right.namespace &&
    left.skillId === right.skillId &&
    left.version === right.version &&
    left.contentHash === right.contentHash
  );
}

function isTrialRecord(
  record: RegistryEvidenceRecord | null
): record is TrialRecord {
  if (record === null || !("trialId" in record)) {
    return false;
  }
  const outcome = (record as { readonly outcome?: unknown }).outcome;
  return (
    outcome === "observed" ||
    outcome === "inconclusive" ||
    outcome === "failed"
  );
}

const MAX_SEEN_IDS = 4_096;
const MAX_READER_KEYS = 256;

function capSet(set: Set<string>, max = MAX_SEEN_IDS): void {
  while (set.size > max) {
    set.delete(set.values().next().value as string);
  }
}

function capMap<K, V>(map: Map<K, V>, max = MAX_READER_KEYS): void {
  while (map.size > max) {
    map.delete(map.keys().next().value as K);
  }
}

function orderCatalog(
  summaries: readonly RegistrySkillSummary[],
  deadSupersededRefKeys: ReadonlySet<string>
) {
  const heads = new Map<string, number>();
  for (const { namespace, skillId, candidateRevision } of summaries) {
    if (candidateRevision !== undefined) {
      const identity = `${namespace}/${skillId}`;
      heads.set(identity, Math.max(heads.get(identity) ?? 0, candidateRevision));
    }
  }
  return summaries
    .map((summary) => {
      const { namespace, skillId, candidateRevision } = summary;
      const superseded =
        candidateRevision !== undefined &&
        candidateRevision < heads.get(`${namespace}/${skillId}`)!;
      return {
        summary,
        key: refKey(summary),
        superseded,
        priority: superseded ? 2 : summary.kind === "derived" ? 0 : 1,
      };
    })
    .filter((entry) => !entry.superseded || !deadSupersededRefKeys.has(entry.key))
    .sort((left, right) => {
      if (left.priority !== right.priority) {
        return left.priority - right.priority;
      }
      return left.key < right.key ? -1 : left.key > right.key ? 1 : 0;
    });
}

interface CandidateState {
  readonly ref: SkillRef;
  readonly candidateRevision: number;
  readonly createdAt: string;
  readonly validationRecordIds: Set<string>;
  readonly trialRecordIds: Set<string>;
  readonly emittedTrialIds: Set<string>;
  mutationId?: string;
}

interface LifecycleReaderState {
  lastRevision: number | null;
  scanOffset: number;
  fullyScannedRevision: number | null;
  scan: {
    readonly ordered: ReturnType<typeof orderCatalog>;
    readonly candidates: readonly {
      readonly ref: SkillRef;
      readonly view: CandidateView;
    }[];
    readonly releases: readonly SkillRelease[];
  } | null;
  readonly deadSupersededRefKeys: Set<string>;
  readonly seenLifecycle: Set<string>;
  readonly candidates: Map<string, CandidateState>;
  readonly releases: Map<string, ReleaseStatus>;
  readonly emittedTrials: Set<string>;
  readonly seenObservations: Set<string>;
}

function cloneReaderState(state: LifecycleReaderState): LifecycleReaderState {
  return {
    lastRevision: state.lastRevision,
    scanOffset: state.scanOffset,
    fullyScannedRevision: state.fullyScannedRevision,
    scan: state.scan,
    deadSupersededRefKeys: new Set(state.deadSupersededRefKeys),
    seenLifecycle: new Set(state.seenLifecycle),
    candidates: new Map(
      [...state.candidates.entries()].map(([key, value]) => [
        key,
        {
          ...value,
          validationRecordIds: new Set(value.validationRecordIds),
          trialRecordIds: new Set(value.trialRecordIds),
          emittedTrialIds: new Set(value.emittedTrialIds),
        },
      ])
    ),
    releases: new Map(state.releases),
    emittedTrials: new Set(state.emittedTrials),
    seenObservations: new Set(state.seenObservations),
  };
}

function restoreReaderState(
  state: LifecycleReaderState,
  backup: LifecycleReaderState
): void {
  state.lastRevision = backup.lastRevision;
  state.scanOffset = backup.scanOffset;
  state.fullyScannedRevision = backup.fullyScannedRevision;
  state.scan = backup.scan;
  state.deadSupersededRefKeys.clear();
  for (const key of backup.deadSupersededRefKeys) {
    state.deadSupersededRefKeys.add(key);
  }
  state.seenLifecycle.clear();
  for (const id of backup.seenLifecycle) {
    state.seenLifecycle.add(id);
  }
  state.candidates.clear();
  for (const [key, value] of backup.candidates) {
    state.candidates.set(key, value);
  }
  state.releases.clear();
  for (const [key, value] of backup.releases) {
    state.releases.set(key, value);
  }
  state.emittedTrials.clear();
  for (const id of backup.emittedTrials) {
    state.emittedTrials.add(id);
  }
  state.seenObservations.clear();
  for (const id of backup.seenObservations) {
    state.seenObservations.add(id);
  }
}

function catalogSignature(input: {
  readonly candidates: readonly SkillRef[];
  readonly releases: readonly {
    readonly ref: SkillRef;
    readonly releaseId: string;
    readonly status: ReleaseStatus;
  }[];
  readonly conflictFindings: readonly string[];
}): string {
  return `sha256:${createHash("sha256")
    .update(
      canonicalizeJson({
        format: "ludens.catalog-signature",
        schemaVersion: 1,
        candidates: input.candidates.map(refKey).sort(),
        releases: input.releases
          .map((entry) => ({
            ref: refKey(entry.ref),
            releaseId: entry.releaseId,
            status: entry.status,
          }))
          .sort((left, right) =>
            `${left.ref}:${left.releaseId}`.localeCompare(
              `${right.ref}:${right.releaseId}`
            )
          ),
        conflictFindings: [...input.conflictFindings].sort(),
      }),
      "utf8"
    )
    .digest("hex")}`;
}

async function analyzeCatalog(input: {
  readonly port: SkillLifecycleRegistryPort;
  readonly context: RegistryContext;
  readonly candidates: readonly {
    readonly ref: SkillRef;
    readonly view: CandidateView;
  }[];
  readonly releases: readonly SkillRelease[];
  readonly gameVersion?: GameVersion;
  readonly environmentRevision?: string;
}): Promise<{
  readonly conflictCount: number;
  readonly comparisonDifferenceCount: number;
  readonly retirableCount: number;
  readonly retirementBlockerCount: number;
  readonly signature: string;
  readonly conflictFindings: readonly string[];
}> {
  const behaviorReader = {
    getExact: (ref: SkillRef) => input.port.getExact(ref, input.context),
  };
  const evidenceReader = {
    getEvidenceRecord: (recordId: string) =>
      input.port.getEvidenceRecord(recordId, input.context),
  };
  let conflictCount = 0;
  const conflictFindings: string[] = [];
  let comparisonDifferenceCount = 0;
  let compared = 0;
  for (
    let left = 0;
    left < input.candidates.length && compared < MAX_CATALOG_PAIRS;
    left += 1
  ) {
    for (
      let right = left + 1;
      right < input.candidates.length && compared < MAX_CATALOG_PAIRS;
      right += 1
    ) {
      const a = input.candidates[left]!;
      const b = input.candidates[right]!;
      if (a.ref.namespace !== b.ref.namespace) {
        continue;
      }
      compared += 1;
      try {
        const analysis = await analyzeSkillConflicts(behaviorReader, {
          subjects: [a.ref, b.ref],
          ...(input.gameVersion === undefined
            ? {}
            : { gameVersion: input.gameVersion }),
          ...(input.environmentRevision === undefined
            ? {}
            : { environmentRevision: input.environmentRevision }),
        });
        conflictCount += analysis.report.findings.length;
        for (const finding of analysis.report.findings) {
          conflictFindings.push(
            `${finding.type}:${finding.subjects.map(refKey).join("|")}`
          );
        }
      } catch {
        // A pair that cannot be projected contributes no verified fact.
      }
    }
  }

  let comparedSkills = 0;
  for (const candidate of input.candidates) {
    if (comparedSkills >= MAX_CATALOG_PAIRS) {
      break;
    }
    const source = candidate.view.lineage?.sources[0];
    if (source === undefined) {
      continue;
    }
    comparedSkills += 1;
    try {
      const comparison: SkillComparison = await compareSkills(
        behaviorReader,
        evidenceReader,
        {
          subjects: [
            { ref: source },
            {
              ref: candidate.ref,
              validationRecordIds: candidate.view.validationRecordIds,
              trialRecordIds: candidate.view.trialRecordIds,
            },
          ],
          ...(input.gameVersion === undefined
            ? {}
            : { gameVersion: input.gameVersion }),
          ...(input.environmentRevision === undefined
            ? {}
            : { environmentRevision: input.environmentRevision }),
        }
      );
      comparisonDifferenceCount += comparison.differences.length;
    } catch {
      // Missing definitions are not a verified difference.
    }
  }

  let retirableCount = 0;
  let retirementBlockerCount = 0;
  for (const candidate of input.candidates) {
    const source = candidate.view.lineage?.sources[0];
    if (source === undefined) {
      continue;
    }
    const replacementRelease = input.releases.find(
      (release) => release.ref.contentHash === candidate.ref.contentHash
    );
    try {
      const assessment = assessSourceRetirement({
        source,
        replacement: candidate.ref,
        explicitRequest: false,
        replacementPublished: replacementRelease !== undefined,
        replacementHasPassedValidation:
          candidate.view.validationRecordIds.length > 0,
        replacementHasObservedTrial: candidate.view.trialRecordIds.length > 0,
        dependentRefs: [],
        replacementLineageSources: candidate.view.lineage?.sources ?? [],
        sourceStillHasIndependentUse: true,
        sourceHasPublishedRelease: input.releases.some(
          (release) => release.ref.contentHash === source.contentHash
        ),
        historicalExecutionRefs: [],
      });
      retirementBlockerCount += assessment.blockers.length;
    } catch {
      // Invalid retirement inputs are not a factual retirement candidate.
    }
  }

  const signature = catalogSignature({
    candidates: input.candidates.map((entry) => entry.ref),
    releases: input.releases.map((release) => ({
      ref: release.ref,
      releaseId: release.releaseId,
      status: release.status,
    })),
    conflictFindings,
  });
  return {
    conflictCount,
    comparisonDifferenceCount,
    retirableCount,
    retirementBlockerCount,
    signature,
    conflictFindings,
  };
}

export function createSkillLifecycleReader(
  options: SkillLifecycleReaderOptions
): SkillLifecycleReader {
  if (
    typeof options !== "object" ||
    options === null ||
    typeof options.registry !== "object" ||
    options.registry === null ||
    typeof options.context !== "object" ||
    options.context === null ||
    !Array.isArray(options.namespaces) ||
    options.namespaces.length === 0
  ) {
    throw new Error("skill lifecycle reader requires a registry and namespaces");
  }
  if (options.clock !== undefined && typeof options.clock !== "function") {
    throw new Error("clock must be a function");
  }
  const clock = options.clock ?? Date.now;
  const maxRefs = options.maxRefs ?? MAX_CATALOG_REFS;
  if (!Number.isSafeInteger(maxRefs) || maxRefs < 1) {
    throw new Error("maxRefs must be a positive integer");
  }
  const state: LifecycleReaderState = {
    lastRevision: null,
    scanOffset: 0,
    fullyScannedRevision: null,
    scan: null,
    deadSupersededRefKeys: new Set(),
    seenLifecycle: new Set(),
    candidates: new Map(),
    releases: new Map(),
    emittedTrials: new Set(),
    seenObservations: new Set(),
  };

  const readTrial = async (
    trialId: string,
    ref: SkillRef,
    releaseId?: string
  ): Promise<{
    readonly fact: RegistryFact;
    readonly observation: SkillLifecycleObservation;
  } | null> => {
    const record = await options.registry.getEvidenceRecord(
      trialId,
      options.context
    );
    if (!isTrialRecord(record)) {
      return null;
    }
    return {
      fact: {
        kind: "trial",
        ref,
        trialId: record.trialId,
        ...(releaseId === undefined ? {} : { releaseId }),
        outcome: record.outcome,
        recordedAt: record.recordedAt,
        mutationId: record.mutationId,
      },
      observation: trialObservation(record),
    };
  };

  const readValidation = async (
    recordId: string
  ): Promise<SkillLifecycleObservation | null> => {
    const record = await options.registry.getEvidenceRecord(
      recordId,
      options.context
    );
    return record !== null && "validationId" in record
      ? validationObservation(record as ValidationRecord)
      : null;
  };

  return {
    async poll() {
      const before = await options.registry.getCatalogRevision(
        options.context
      );
      if (before === state.fullyScannedRevision) {
        return { observations: [], facts: [] };
      }
      const backup = cloneReaderState(state);
      try {
      const scope: RegistryReadScope = {
        namespaces: [...options.namespaces],
        includeCandidates: true,
      };
      const continuing = before === state.lastRevision;
      // Keep the order fixed across windows as newly inspected drafts are cached.
      const scan = (continuing ? state.scan : null) ?? {
        ordered: orderCatalog(
          await options.registry.listAuthorized(scope, options.context),
          state.deadSupersededRefKeys
        ),
        candidates: [],
        releases: [],
      };
      const offset = continuing ? state.scanOffset : 0;
      const batch = scan.ordered.slice(offset, offset + maxRefs);
      const nextOffset = offset + batch.length;
      const complete = nextOffset >= scan.ordered.length;
      const observations: SkillLifecycleObservation[] = [];
      const facts: RegistryFact[] = [];
      const pushObservation = (
        observation: SkillLifecycleObservation
      ): void => {
        if (state.seenObservations.has(observation.observationId)) {
          return;
        }
        state.seenObservations.add(observation.observationId);
        observations.push(observation);
      };
      const candidateEntries: {
        readonly ref: SkillRef;
        readonly view: CandidateView;
      }[] = [];
      const releases: SkillRelease[] = [];

      for (const { summary, key: exactKey, superseded } of batch) {
        const summaryRef: SkillRef = {
          namespace: summary.namespace,
          skillId: summary.skillId,
          version: summary.version,
          contentHash: summary.contentHash,
        };
        const view: ExactSkillView = await options.registry.getExact(
          summaryRef,
          options.context
        );
        for (const lifecycle of view.lifecycle) {
          if (!state.seenLifecycle.has(lifecycle.lifecycleId)) {
            state.seenLifecycle.add(lifecycle.lifecycleId);
            pushObservation(lifecycleObservation(lifecycle));
          }
        }
        for (const release of view.releases) {
          releases.push(release);
          const previous = state.releases.get(release.releaseId);
          state.releases.set(release.releaseId, release.status);
          if (previous !== release.status) {
            facts.push({
              kind: "release",
              ref: release.ref,
              releaseId: release.releaseId,
              status: release.status,
              publishedAt: release.publishedAt,
              mutationId: release.mutationId,
              skillKind: view.definition.kind,
            });
          }
          for (const recordId of release.validationRecordIds) {
            const observation = await readValidation(recordId);
            if (observation !== null) {
              pushObservation(observation);
            }
          }
          for (const trialId of release.trialRecordIds) {
            if (state.emittedTrials.has(trialId)) {
              continue;
            }
            const trial = await readTrial(trialId, release.ref, release.releaseId);
            if (trial !== null) {
              state.emittedTrials.add(trialId);
              facts.push(trial.fact);
              pushObservation(trial.observation);
            }
          }
        }
        if (summary.candidateRevision === undefined) {
          continue;
        }
        if (superseded && view.releases.length === 0) {
          // Only the current head can be published. Keep releases from older heads.
          state.deadSupersededRefKeys.add(exactKey);
        }
        const candidate = await options.registry.getCandidate(
          summary.namespace,
          summary.skillId,
          summary.candidateRevision,
          options.context
        );
        if (!superseded) {
          candidateEntries.push({ ref: summaryRef, view: candidate });
        }
        const key = candidateKey(summaryRef, summary.candidateRevision);
        const existing = state.candidates.get(key);
        const createMutation = view.lifecycle.find(
          (record) =>
            record.operation === "create_candidate" &&
            sameSkillRef(record.ref, summaryRef)
        );
        const mutationId = existing?.mutationId ?? createMutation?.mutationId;
        state.candidates.set(key, {
          ref: summaryRef,
          candidateRevision: summary.candidateRevision,
          createdAt: candidate.candidate.createdAt,
          validationRecordIds: new Set(candidate.validationRecordIds),
          trialRecordIds: new Set(candidate.trialRecordIds),
          emittedTrialIds: existing?.emittedTrialIds ?? new Set(),
          ...(mutationId === undefined ? {} : { mutationId }),
        });
        const emitted = state.candidates.get(key)!;
        let latestValidation: SkillLifecycleObservation | null = null;
        for (const recordId of candidate.validationRecordIds) {
          latestValidation = await readValidation(recordId);
          if (latestValidation !== null) pushObservation(latestValidation);
        }
        const candidateFact: RegistryFact = {
          kind: "candidate",
          ref: summaryRef,
          candidateRevision: summary.candidateRevision,
          createdAt: candidate.candidate.createdAt,
          hasTrial: candidate.trialRecordIds.length > 0,
          hasValidation: candidate.validationRecordIds.length > 0,
          readyForTrial:
            candidate.status === "open" &&
            view.releases.length === 0 &&
            latestValidation?.status === "passed",
          ...(emitted.mutationId === undefined
            ? {}
            : { mutationId: emitted.mutationId }),
        };
        facts.push(candidateFact);
        for (const trialId of candidate.trialRecordIds) {
          if (
            emitted.emittedTrialIds.has(trialId) ||
            state.emittedTrials.has(trialId)
          ) {
            continue;
          }
          const trial = await readTrial(trialId, summaryRef);
          if (trial !== null) {
            emitted.emittedTrialIds.add(trialId);
            state.emittedTrials.add(trialId);
            facts.push(trial.fact);
            pushObservation(trial.observation);
          }
        }
      }

      const candidates = [...scan.candidates, ...candidateEntries];
      const catalogReleases = [...scan.releases, ...releases];
      if (complete) {
        const catalog = await analyzeCatalog({
          port: options.registry,
          context: options.context,
          candidates,
          releases: catalogReleases,
          ...(options.gameVersion === undefined
            ? {}
            : { gameVersion: options.gameVersion }),
          ...(options.environmentRevision === undefined
            ? {}
            : { environmentRevision: options.environmentRevision }),
        });
        facts.push({
          kind: "catalog",
          candidateCount: candidates.length,
          conflictCount: catalog.conflictCount,
          comparisonDifferenceCount: catalog.comparisonDifferenceCount,
          retirableCount: catalog.retirableCount,
          retirementBlockerCount: catalog.retirementBlockerCount,
          signature: catalog.signature,
        });
      }

      const after = await options.registry.getCatalogRevision(
        options.context
      );
      if (after !== before) {
        // A mutation interleaved with the projection; discard this attempt and
        // retry on the next poll.
        restoreReaderState(state, backup);
        return { observations: [], facts: [] };
      }
      state.lastRevision = after;
      state.scanOffset = complete ? 0 : nextOffset;
      state.fullyScannedRevision = complete ? after : null;
      state.scan = complete
        ? null
        : { ordered: scan.ordered, candidates, releases: catalogReleases };
      capSet(state.deadSupersededRefKeys);
      capSet(state.seenLifecycle);
      capSet(state.emittedTrials);
      capMap(state.candidates);
      capMap(state.releases);
      capSet(state.seenObservations);
      const at = clock();
      return {
        observations,
        facts: facts.map((data) => ({
          source: "registry" as const,
          at,
          data,
        })),
      };
      } catch (error) {
        restoreReaderState(state, backup);
        throw error;
      }
    },
  };
}

interface UntriedCandidateState {
  runs: number;
  readonly candidates: Map<
    string,
    {
      readonly ref: SkillRef;
      readonly candidateRevision: number;
      readonly atRun: number;
      hasTrial: boolean;
      readyForTrial: boolean;
      reportCount: number;
      mutationId?: string;
    }
  >;
}

/** Remind at bounded Run intervals while a candidate is ready and untried. */
export function createUntriedCandidateDetector(): LearningDetector {
  const state: UntriedCandidateState = { runs: 0, candidates: new Map() };
  const evaluate = (context: LearningDetectorContext): LearningSignal[] => {
    const signals: LearningSignal[] = [];
    for (const entry of state.candidates.values()) {
      const threshold = UNTRIED_CANDIDATE_THRESHOLDS[entry.reportCount];
      const runsSinceCandidate = state.runs - entry.atRun;
      if (
        !entry.readyForTrial ||
        entry.hasTrial ||
        threshold === undefined ||
        runsSinceCandidate < threshold
      ) {
        continue;
      }
      entry.reportCount += 1;
      signals.push({
        kind: "untried_candidate",
        key: `untried:${refKey(entry.ref)}:${entry.candidateRevision}`,
        severity: "info",
        facts: {
          runsSinceCandidate,
          candidateRevision: entry.candidateRevision,
        },
        evidenceRefs:
          entry.mutationId === undefined
            ? []
            : [
                {
                  type: "registry_mutation",
                  mutationId: entry.mutationId,
                },
              ],
        observedAt: new Date(context.wallAt).toISOString(),
        source: "registry",
        relatedSkills: [entry.ref],
      });
    }
    return signals;
  };
  return {
    id: "untried-candidate",
    subscribes: ["registry", "session"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source === "session") {
        const data = fact.data;
        if (isRecord(data) && data.kind === "run_finished") {
          state.runs += 1;
          return evaluate(context);
        }
        return [];
      }
      if (fact.source !== "registry" || !isRecord(fact.data)) {
        return [];
      }
      const data = fact.data as RegistryFact;
      if (data.kind === "candidate") {
        const key = candidateKey(data.ref, data.candidateRevision);
        const existing = state.candidates.get(key);
        if (!data.readyForTrial && existing === undefined) {
          return [];
        }
        state.candidates.set(key, {
          ref: data.ref,
          candidateRevision: data.candidateRevision,
          atRun: existing?.atRun ?? state.runs,
          hasTrial: data.hasTrial || existing?.hasTrial === true,
          readyForTrial: data.readyForTrial,
          reportCount: existing?.reportCount ?? 0,
          ...(data.mutationId === undefined
            ? {}
            : { mutationId: data.mutationId }),
        });
        if (state.candidates.size > 256) {
          let oldestKey: string | undefined;
          let oldest = Number.POSITIVE_INFINITY;
          for (const [candidateId, entry] of state.candidates) {
            if (entry.atRun < oldest) {
              oldest = entry.atRun;
              oldestKey = candidateId;
            }
          }
          if (oldestKey !== undefined) {
            state.candidates.delete(oldestKey);
          }
        }
        return data.readyForTrial ? evaluate(context) : [];
      }
      if (data.kind === "trial") {
        for (const entry of state.candidates.values()) {
          if (refKey(entry.ref) === refKey(data.ref)) {
            entry.hasTrial = true;
          }
        }
      }
      return [];
    },
    snapshot() {
      return {
        runs: state.runs,
        candidates: [...state.candidates.entries()].map(([key, value]) => ({
          key,
          ...value,
          reported: value.reportCount > 0,
        })),
      };
    },
    restore(value: unknown) {
      if (!isRecord(value) || !Array.isArray(value.candidates)) {
        throw new Error("untried candidate state is invalid");
      }
      state.runs =
        typeof value.runs === "number" && Number.isSafeInteger(value.runs)
          ? value.runs
          : (() => {
              throw new Error("untried candidate runs are invalid");
            })();
      state.candidates.clear();
      for (const entry of value.candidates) {
        if (
          !isRecord(entry) ||
          typeof entry.key !== "string" ||
          !isSkillRef(entry.ref) ||
          typeof entry.candidateRevision !== "number" ||
          !Number.isSafeInteger(entry.candidateRevision) ||
          entry.candidateRevision < 0 ||
          typeof entry.atRun !== "number" ||
          !Number.isSafeInteger(entry.atRun) ||
          entry.atRun < 0 ||
          entry.key !== candidateKey(entry.ref, entry.candidateRevision)
        ) {
          throw new Error("untried candidate entry is invalid");
        }
        const reportCount = typeof entry.reportCount === "number"
          ? entry.reportCount
          : entry.reported === true ? 1 : 0;
        if (
          !Number.isInteger(reportCount) ||
          reportCount < 0 ||
          reportCount > UNTRIED_CANDIDATE_THRESHOLDS.length
        ) {
          throw new Error("untried candidate report count is invalid");
        }
        state.candidates.set(entry.key, {
          ref: entry.ref,
          candidateRevision: entry.candidateRevision,
          atRun: entry.atRun,
          hasTrial: entry.hasTrial === true,
          // Older snapshots may need a catalog poll to confirm eligibility.
          readyForTrial: entry.readyForTrial === true,
          reportCount,
          ...(typeof entry.mutationId === "string"
            ? { mutationId: entry.mutationId }
            : {}),
        });
      }
    },
  };
}

interface UnderperformingState {
  readonly released: Map<string, { readonly ref: SkillRef; readonly releaseId: string }>;
  readonly outcomes: Map<string, TrialOutcome[]>;
  readonly seenTrials: Set<string>;
}

/** An active release's last four trials succeeded less than 25% of the time. */
export function createSkillUnderperformingDetector(): LearningDetector {
  const state: UnderperformingState = {
    released: new Map(),
    outcomes: new Map(),
    seenTrials: new Set(),
  };
  return {
    id: "skill-underperforming",
    subscribes: ["registry", "execution"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (!isRecord(fact.data)) {
        return [];
      }
      let release: { readonly ref: SkillRef; readonly releaseId: string } | undefined;
      let outcome: TrialOutcome;
      let evidence: EvidenceRef;
      let origin: "registry" | "l4";
      let dedupeKey: string;
      if (fact.source === "registry") {
        const data = fact.data as RegistryFact;
        if (data.kind === "release") {
          if (data.skillKind === "base") {
            // Base Skills are immutable adapter capabilities. Their failures
            // are environment/strategy facts, not Skill-maintenance targets.
            state.released.delete(data.releaseId);
            return [];
          }
          if (data.status === "active") {
            state.released.set(data.releaseId, {
              ref: data.ref,
              releaseId: data.releaseId,
            });
            capMap(state.released);
          } else {
            state.released.delete(data.releaseId);
          }
          return [];
        }
        if (data.kind !== "trial" || data.releaseId === undefined) {
          return [];
        }
        release = state.released.get(data.releaseId);
        if (release === undefined) {
          return [];
        }
        outcome = data.outcome;
        evidence = {
          type: "registry_mutation",
          mutationId: data.mutationId,
        };
        origin = "registry";
        dedupeKey = data.trialId;
      } else if (fact.source === "execution") {
        const data = fact.data as {
          readonly executionId?: unknown;
          readonly skillRef?: unknown;
          readonly status?: unknown;
        };
        if (
          typeof data.executionId !== "string" ||
          data.executionId.length === 0 ||
          !isSkillRef(data.skillRef) ||
          (data.status !== "completed" && data.status !== "failed")
        ) {
          return [];
        }
        const key = refKey(data.skillRef);
        release = [...state.released.values()].find(
          (entry) => refKey(entry.ref) === key
        );
        if (release === undefined) {
          return [];
        }
        outcome = data.status === "completed" ? "observed" : "failed";
        evidence = { type: "execution", executionId: data.executionId };
        origin = "l4";
        dedupeKey = `exec:${data.executionId}`;
      } else {
        return [];
      }
      if (state.seenTrials.has(dedupeKey)) {
        return [];
      }
      state.seenTrials.add(dedupeKey);
      capSet(state.seenTrials);
      const outcomes = [
        ...(state.outcomes.get(release.releaseId) ?? []),
        outcome,
      ].slice(-UNDERPERFORMING_TRIALS);
      state.outcomes.set(release.releaseId, outcomes);
      capMap(state.outcomes);
      if (outcomes.length < UNDERPERFORMING_TRIALS) {
        return [];
      }
      const successes = outcomes.filter(
        (entry) => entry === "observed"
      ).length;
      const successRate = successes / outcomes.length;
      if (successRate >= UNDERPERFORMING_SUCCESS_RATE) {
        return [];
      }
      return [
        {
          kind: "skill_underperforming",
          key: `underperforming:${release.releaseId}`,
          severity: "notable",
          facts: {
            trials: outcomes.length,
            successes,
            successRate,
            origin,
          },
          evidenceRefs: [evidence],
          observedAt: new Date(context.wallAt).toISOString(),
          source: origin === "l4" ? "generic_detector" : "registry",
          relatedSkills: [release.ref],
        },
      ];
    },
    snapshot() {
      return {
        released: [...state.released.entries()].map(([key, value]) => ({
          key,
          ...value,
        })),
        outcomes: [...state.outcomes.entries()],
        seenTrials: [...state.seenTrials],
      };
    },
    restore(value: unknown) {
      if (
        !isRecord(value) ||
        !Array.isArray(value.released) ||
        !Array.isArray(value.outcomes) ||
        !Array.isArray(value.seenTrials)
      ) {
        throw new Error("underperforming state is invalid");
      }
      state.released.clear();
      for (const entry of value.released) {
        if (
          !isRecord(entry) ||
          typeof entry.key !== "string" ||
          typeof entry.releaseId !== "string" ||
          !isSkillRef(entry.ref)
        ) {
          throw new Error("underperforming release entry is invalid");
        }
        state.released.set(entry.key, {
          ref: entry.ref,
          releaseId: entry.releaseId,
        });
      }
      state.outcomes.clear();
      for (const entry of value.outcomes) {
        if (
          !Array.isArray(entry) ||
          typeof entry[0] !== "string" ||
          !Array.isArray(entry[1]) ||
          !entry[1].every(
            (outcome) =>
              outcome === "observed" ||
              outcome === "inconclusive" ||
              outcome === "failed"
          )
        ) {
          throw new Error("underperforming outcomes are invalid");
        }
        state.outcomes.set(entry[0], entry[1]);
      }
      state.seenTrials.clear();
      for (const trialId of readStringArray(
        value.seenTrials,
        "underperforming seenTrials"
      )) {
        state.seenTrials.add(trialId);
      }
      capMap(state.released);
      capMap(state.outcomes);
      capSet(state.seenTrials);
    },
  };
}

export interface CatalogHygieneOptions {
  readonly intervalMs?: number;
  readonly candidateThreshold?: number;
  readonly conflictThreshold?: number;
}

interface CatalogHygieneState {
  lastSignaledAt: number | null;
  lastSignature: string | null;
}

/** Reports catalog growth/conflicts; never retires or rewrites anything. */
export function createCatalogHygieneDetector(
  options: CatalogHygieneOptions = {}
): LearningDetector {
  const intervalMs = options.intervalMs ?? CATALOG_INTERVAL_MS;
  const candidateThreshold =
    options.candidateThreshold ?? CATALOG_CANDIDATE_THRESHOLD;
  const conflictThreshold =
    options.conflictThreshold ?? CATALOG_CONFLICT_THRESHOLD;
  for (const [name, value] of [
    ["intervalMs", intervalMs],
    ["candidateThreshold", candidateThreshold],
    ["conflictThreshold", conflictThreshold],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative safe integer`);
    }
  }
  const state: CatalogHygieneState = {
    lastSignaledAt: null,
    lastSignature: null,
  };
  return {
    id: "catalog-hygiene",
    subscribes: ["registry"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source !== "registry" || !isRecord(fact.data)) {
        return [];
      }
      const data = fact.data as RegistryFact;
      if (data.kind !== "catalog") {
        return [];
      }
      const triggered =
        data.candidateCount >= candidateThreshold ||
        data.conflictCount >= conflictThreshold ||
        data.retirableCount > 0;
      if (!triggered) {
        return [];
      }
      if (
        state.lastSignaledAt !== null &&
        context.onlineAt - state.lastSignaledAt < intervalMs
      ) {
        return [];
      }
      if (state.lastSignature === data.signature) {
        return [];
      }
      state.lastSignaledAt = context.onlineAt;
      state.lastSignature = data.signature;
      return [
        {
          kind: "catalog_hygiene",
          key: "catalog-hygiene",
          severity: "info",
          facts: {
            candidateCount: data.candidateCount,
            conflictCount: data.conflictCount,
            comparisonDifferenceCount: data.comparisonDifferenceCount,
            retirableCount: data.retirableCount,
            retirementBlockerCount: data.retirementBlockerCount ?? 0,
          },
          evidenceRefs: [],
          observedAt: new Date(context.wallAt).toISOString(),
          source: "registry",
        },
      ];
    },
    snapshot() {
      return {
        lastSignaledAt: state.lastSignaledAt,
        lastSignature: state.lastSignature,
      };
    },
    restore(value: unknown) {
      if (!isRecord(value)) {
        throw new Error("catalog hygiene state is invalid");
      }
      const nextSignaledAt =
        value.lastSignaledAt === null
          ? null
          : typeof value.lastSignaledAt === "number" &&
              Number.isSafeInteger(value.lastSignaledAt) &&
              value.lastSignaledAt >= 0
            ? value.lastSignaledAt
            : (() => {
                throw new Error("catalog hygiene lastSignaledAt is invalid");
              })();
      const nextSignature =
        value.lastSignature === null
          ? null
          : typeof value.lastSignature === "string" &&
              value.lastSignature.length > 0
            ? value.lastSignature
            : (() => {
                throw new Error("catalog hygiene lastSignature is invalid");
              })();
      state.lastSignaledAt = nextSignaledAt;
      state.lastSignature = nextSignature;
    },
  };
}

export function createRegistryLearningDetectorRegistrations(): LearningDetectorRegistration[] {
  return [
    { id: "untried-candidate", create: () => createUntriedCandidateDetector() },
    {
      id: "skill-underperforming",
      create: () => createSkillUnderperformingDetector(),
    },
    {
      id: "catalog-hygiene",
      create: () => createCatalogHygieneDetector(),
    },
  ];
}

const REGISTRY_OPERATION: Readonly<
  Record<LifecycleOperation, SkillLifecycleOperation>
> = {
  register: "create",
  create_candidate: "create",
  revise_candidate: "revise",
  publish: "publish",
  deprecate: "deprecate",
  disable: "disable",
  enable: "enable",
  revoke: "revoke",
};

function lifecycleObservation(record: LifecycleRecord): SkillLifecycleObservation {
  return {
    observationId: `registry:${record.lifecycleId}`,
    source: "registry",
    operation: REGISTRY_OPERATION[record.operation],
    ref: record.ref,
    objectId: record.objectId,
    recordedAt: record.recordedAt,
    status: record.toStatus,
    mutationId: record.mutationId,
  };
}

function validationObservation(record: ValidationRecord): SkillLifecycleObservation {
  return {
    observationId: `evidence:${record.validationId}`,
    source: "registry",
    operation: "validate",
    ref: record.ref,
    objectId: record.validationId,
    recordedAt: record.recordedAt,
    status: record.status,
    mutationId: record.mutationId,
  };
}

function trialObservation(record: TrialRecord): SkillLifecycleObservation {
  return {
    observationId: `evidence:${record.trialId}`,
    source: "registry",
    operation: "trial",
    ref: record.ref,
    objectId: record.trialId,
    recordedAt: record.recordedAt,
    status: record.outcome,
    mutationId: record.mutationId,
  };
}

/**
 * Maps an L4 terminal lifecycle event to a `skill.lifecycle` observation.
 * Progress and important_event are not execution ends and return null.
 */
export function createExecutionLifecycleObservation(input: {
  readonly event: SkillExecutionLifecycleEvent;
  readonly skillRef: SkillRef;
}): SkillLifecycleObservation | null {
  const operation =
    input.event.type === "completed"
      ? "execution_completed"
      : input.event.type === "failed"
        ? "execution_failed"
        : input.event.type === "cancelled"
          ? "execution_cancelled"
          : null;
  if (operation === null) {
    return null;
  }
  if (
    typeof input.event.occurredAt !== "number" ||
    !Number.isSafeInteger(input.event.occurredAt) ||
    input.event.occurredAt < 0 ||
    input.event.occurredAt > 8_640_000_000_000_000
  ) {
    throw new Error("execution event occurredAt is invalid");
  }
  return {
    observationId: `l4:${input.event.executionId}:${input.event.revision}`,
    source: "l4",
    operation,
    ref: input.skillRef,
    objectId: input.event.executionId,
    recordedAt: new Date(input.event.occurredAt).toISOString(),
    status: input.event.status,
    executionId: input.event.executionId,
  };
}

function readStringArray(value: unknown, field: string): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new Error(`${field} is invalid`);
  }
  return value as string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSkillRef(value: unknown): value is SkillRef {
  return (
    isRecord(value) &&
    typeof value.namespace === "string" &&
    value.namespace.length > 0 &&
    typeof value.skillId === "string" &&
    value.skillId.length > 0 &&
    typeof value.version === "string" &&
    value.version.length > 0 &&
    typeof value.contentHash === "string" &&
    value.contentHash.length > 0
  );
}

