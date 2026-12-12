/**
 * Generic learning detectors (F3a-T2).
 *
 * Each detector is a read-only state machine over facts. It never executes a
 * Skill, writes the Registry, creates a Run, or chooses a goal. Windows use
 * the Hub's monotonic online time; evidence is traceable to execution ids,
 * world revisions, or event ids.
 */

import { createHash } from "node:crypto";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type { LearningSignalDeclaration } from "@ludensagent/composition/adapter-module";
import type {
  EvidenceRef,
  LearningDetector,
  LearningDetectorContext,
  LearningDetectorRegistration,
  LearningFact,
  LearningFacts,
  LearningSignal,
} from "@ludensagent/composition/learning-signals";

export const LEARNING_WINDOW_MS = 30 * 60_000;
export const REPEATED_SEQUENCE_MIN = 2;
export const REPEATED_SEQUENCE_MAX = 6;
export const REPEATED_SEQUENCE_REPEATS = 3;
export const RECURRING_FAILURE_THRESHOLD = 3;
export const EFFECT_REVERT_THRESHOLD = 3;
export const SKILL_THRASH_TRANSITIONS = 3;
export const SETBACK_EMA_ALPHA = 0.2;
export const SETBACK_MIN_SAMPLES = 5;
export const FACT_FIELD_MAX_CHARS = 200;
export const FACT_FIELD_MAX_KEYS = 16;
export const MAX_TRACKED_KEYS = 256;
export const MAX_REPEATED_WINDOW = 64;
const MAX_TIMESTAMPS_PER_ENTRY = 64;
const MAX_EVIDENCE_PER_ENTRY = 10;
const MAX_THRASH_EMITTED = 16;
const MAX_REVERT_VALUES = 4;

function latestTimestamp(values: readonly number[]): number {
  let max = -Infinity;
  for (const value of values) {
    if (value > max) max = value;
  }
  return max;
}

export type ExecutionStatus = "completed" | "failed" | "cancelled";
export type ExecutionPerformer = "agent_tool" | "agent_standing_order";

/** One Agent-authorized execution terminal fact. */
export interface ExecutionFactData {
  readonly executionId: string;
  readonly skillRef: SkillRef;
  readonly runId: string;
  readonly inputSignature: string;
  readonly status: ExecutionStatus;
  readonly performedBy: ExecutionPerformer;
  readonly errorCode?: string;
  /** Evidence that the World Model accepted a change after this execution. */
  readonly worldChanged: boolean;
}

export interface RunFinishedFactData {
  readonly kind: "run_finished";
  readonly runId: string;
}

/** Session evidence of active executions cancelled by one standing-order trigger. */
export interface ReflexPreemptionFactData {
  readonly kind: "reflex_preemption";
  readonly orderId: string;
  readonly eventType: string;
  readonly skill: SkillRef;
  readonly triggeredEventId?: string;
  readonly cancelledExecutionIds: readonly string[];
}

/** One accepted World change, optionally correlated to an execution. */
export interface WorldChangeFactData {
  readonly subjectKey: string;
  readonly propertyKey: string;
  readonly skillRef?: SkillRef;
  readonly previousValue: unknown;
  readonly value: unknown;
  readonly executionId?: string;
  readonly revision?: string;
}

/** One normalized adapter event. */
export interface GameEventFactData {
  readonly eventId: string;
  readonly type: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly summary?: string;
}

/** Data-only adapter mapping used by the setback pain meter. */
export type SetbackDeclaration = LearningSignalDeclaration;

export function skillKeyOf(ref: SkillRef): string {
  return `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}`;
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

function readExecution(data: unknown): ExecutionFactData | null {
  if (!isRecord(data)) {
    return null;
  }
  const executionId = data.executionId;
  const runId = data.runId;
  const inputSignature = data.inputSignature;
  const status = data.status;
  const performedBy = data.performedBy;
  if (
    typeof executionId !== "string" ||
    executionId.length === 0 ||
    typeof runId !== "string" ||
    runId.length === 0 ||
    typeof inputSignature !== "string" ||
    inputSignature.length === 0 ||
    typeof data.worldChanged !== "boolean" ||
    !isSkillRef(data.skillRef) ||
    (status !== "completed" && status !== "failed" && status !== "cancelled") ||
    (performedBy !== "agent_tool" &&
      performedBy !== "agent_standing_order")
  ) {
    return null;
  }
  const errorCode = data.errorCode;
  if (errorCode !== undefined && typeof errorCode !== "string") {
    return null;
  }
  return {
    executionId,
    skillRef: data.skillRef,
    runId,
    inputSignature,
    status,
    performedBy,
    worldChanged: data.worldChanged,
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

function observedAt(context: LearningDetectorContext): string {
  return new Date(context.wallAt).toISOString();
}

function evidenceForExecution(executionId: string): EvidenceRef {
  return { type: "execution", executionId };
}

function signatureHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function uniqueSkills(refs: readonly SkillRef[], max = 3): SkillRef[] {
  const result: SkillRef[] = [];
  for (const ref of refs) {
    if (
      result.some(
        (entry) =>
          entry.namespace === ref.namespace &&
          entry.skillId === ref.skillId &&
          entry.version === ref.version &&
          entry.contentHash === ref.contentHash
      )
    ) {
      continue;
    }
    result.push(ref);
    if (result.length === max) {
      break;
    }
  }
  return result;
}

function pruneBoundedKeys<V>(
  map: Map<string, V>,
  now: number,
  latestAt: (value: V) => number,
  windowMs = LEARNING_WINDOW_MS
): void {
  for (const [key, value] of map) {
    if (now - latestAt(value) >= windowMs) {
      map.delete(key);
    }
  }
  while (map.size > MAX_TRACKED_KEYS) {
    let oldestKey: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, value] of map) {
      const at = latestAt(value);
      if (at < oldest) {
        oldest = at;
        oldestKey = key;
      }
    }
    map.delete(oldestKey as string);
  }
}

function readSkillRef(value: unknown, field: string): SkillRef {
  if (!isSkillRef(value)) {
    throw new Error(`${field} is invalid`);
  }
  return value;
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

function readNumberArray(value: unknown, field: string): number[] {
  if (
    !Array.isArray(value) ||
    !value.every(
      (entry) => typeof entry === "number" && Number.isFinite(entry)
    )
  ) {
    throw new Error(`${field} is invalid`);
  }
  return value as number[];
}

function factText(value: string): string {
  return value.slice(0, FACT_FIELD_MAX_CHARS);
}

function sequenceStepText(steps: readonly { readonly skillRef: SkillRef }[]): string {
  return factText(steps.map((step) => step.skillRef.skillId).join(" -> "));
}

/** Structural equality for JSON world values; primitives use Object.is. */
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (
    typeof left !== "object" ||
    left === null ||
    typeof right !== "object" ||
    right === null
  ) {
    return false;
  }
  try {
    return canonicalizeJson(left) === canonicalizeJson(right);
  } catch {
    return false;
  }
}

function boundedFields(
  fields: Readonly<Record<string, unknown>>,
  names: readonly string[] | undefined,
  base: LearningFacts,
  maxKeys = FACT_FIELD_MAX_KEYS
): LearningFacts {
  const facts: Record<string, string | number | boolean> = { ...base };
  for (const name of names ?? []) {
    if (Object.keys(facts).length >= maxKeys) {
      break;
    }
    const value = fields[name];
    if (typeof value === "string") {
      facts[name] = value.slice(0, FACT_FIELD_MAX_CHARS);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      facts[name] = value;
    } else if (typeof value === "boolean") {
      facts[name] = value;
    }
  }
  return facts;
}

interface RepeatedStep {
  readonly skillRef: SkillRef;
  readonly inputSignature: string;
  readonly executionId: string;
}

interface CrossRunExecutionEntry {
  readonly skillRef: SkillRef;
  readonly skillKey: string;
  readonly executionId: string;
  readonly runId: string;
  readonly at: number;
}

const CROSS_RUN_BATCH_REPEATS = 4;
const CROSS_RUN_BATCH_WINDOW_MS = 5 * 60_000;
const MAX_CROSS_RUN_HISTORY = 24;

interface RepeatedSequenceState {
  runId: string | null;
  steps: RepeatedStep[];
  broken: boolean;
  window: {
    readonly signature: string;
    readonly at: number;
    readonly executionIds: string[];
    readonly skills: SkillRef[];
  }[];
  recentExecutions: CrossRunExecutionEntry[];
  workflowHistory: CrossRunExecutionEntry[];
  runStepCount: number;
  /** Skill key of the last execution processed in the active Run, changed or not. */
  lastRunSkillKey: string | null;
}

/**
 * Bounded workflow history; large enough for `REPEATED_SEQUENCE_REPEATS`
 * occurrences of the longest workflow (4 steps) plus interstitial gaps.
 */
const MAX_WORKFLOW_HISTORY = 32;

/**
 * Detects repeated successful Agent skill patterns with World change evidence:
 * 1. Within-run 2–6 step exact sequences repeated >=3 times in 30 online min.
 * 2. Cross-run single-skill batching (>=4 consecutive distinct runs of the
 *    same skill within 5 online min, even with varying slot/target inputs).
 * 3. Cross-run 2–4 step multi-skill structural routines (>=2 distinct skills
 *    repeated 3 times across distinct runs within 30 online min, tolerating
 *    interstitial gaps and transient failures).
 */
export function createRepeatedSuccessSequenceDetector(): LearningDetector {
  const state: RepeatedSequenceState = {
    runId: null,
    steps: [],
    broken: false,
    window: [],
    recentExecutions: [],
    workflowHistory: [],
    runStepCount: 0,
    lastRunSkillKey: null,
  };

  const evaluateCrossRun = (
    context: LearningDetectorContext
  ): LearningSignal[] => {
    const history = state.recentExecutions;
    const signals: LearningSignal[] = [];

    // Pattern 1: >=4 consecutive completed world-changing calls of the same
    // skill within 5 min (across distinct runs or within one multi-step run,
    // e.g., fragmented single-slot inventory tossing or repeated one-off edits).
    if (history.length >= CROSS_RUN_BATCH_REPEATS) {
      const last = history[history.length - 1]!;
      let count = 0;
      const matched: CrossRunExecutionEntry[] = [];
      for (let idx = history.length - 1; idx >= 0; idx -= 1) {
        const entry = history[idx]!;
        if (entry.skillKey !== last.skillKey) break;
        if (last.at - entry.at > CROSS_RUN_BATCH_WINDOW_MS) break;
        matched.unshift(entry);
        count += 1;
      }
      if (count >= CROSS_RUN_BATCH_REPEATS) {
        signals.push({
          kind: "repeated_success_sequence",
          key: `repeated-batch:${signatureHash(last.skillKey)}`,
          severity: "notable",
          facts: {
            pattern: "single_skill_batch",
            skillId: factText(last.skillRef.skillId),
            sequenceLength: 1,
            repetitions: count,
            distinctSkills: 1,
          },
          evidenceRefs: matched
            .map((entry) => evidenceForExecution(entry.executionId))
            .slice(-10),
          observedAt: observedAt(context),
          source: "generic_detector",
          relatedSkills: [last.skillRef],
        });
      }
    }

    // Pattern 2: 2–3 step multi-skill structural cycle repeated 3 times
    // consecutively across distinct single-step runs (e.g. r1:A, r2:B, ..., r6:B),
    // or repeated 4 times consecutively across mixed/within-run multi-step calls
    // (ignoring varying target/slot inputs).
    for (const cycleLen of [2, 3]) {
      const checkCycle = (
        repeats: number,
        requireDistinctRuns: boolean,
        pattern: "cross_run_cycle" | "structural_cycle"
      ): boolean => {
        const needed = cycleLen * repeats;
        if (history.length < needed) return false;
        const tail = history.slice(-needed);
        if (tail[tail.length - 1]!.at - tail[0]!.at >= LEARNING_WINDOW_MS) {
          return false;
        }
        if (
          requireDistinctRuns &&
          new Set(tail.map((entry) => entry.runId)).size !== needed
        ) {
          return false;
        }
        const cycle = tail.slice(0, cycleLen);
        const baseKeys = cycle.map((entry) => entry.skillKey);
        if (new Set(baseKeys).size < 2) {
          return false;
        }
        for (let i = cycleLen; i < needed; i += 1) {
          if (tail[i]!.skillKey !== baseKeys[i % cycleLen]) {
            return false;
          }
        }
        const structuralSig = baseKeys.join(">");
        signals.push({
          kind: "repeated_success_sequence",
          key: `repeated-cycle:${signatureHash(structuralSig)}`,
          severity: "notable",
          facts: {
            pattern,
            steps: sequenceStepText(cycle),
            sequenceLength: cycleLen,
            repetitions: repeats,
            distinctSkills: new Set(baseKeys).size,
            distinctRuns: new Set(tail.map((entry) => entry.runId)).size,
          },
          evidenceRefs: tail
            .map((entry) => evidenceForExecution(entry.executionId))
            .slice(-10),
          observedAt: observedAt(context),
          source: "generic_detector",
          relatedSkills: uniqueSkills(tail.map((entry) => entry.skillRef)),
        });
        return true;
      };
      if (checkCycle(REPEATED_SEQUENCE_REPEATS, true, "cross_run_cycle")) {
        break;
      }
      if (checkCycle(REPEATED_SEQUENCE_REPEATS + 1, false, "structural_cycle")) {
        break;
      }
    }

    // Pattern 3: Non-adjacent or failure-interrupted 2–4 step multi-skill
    // workflow recurring >=3 times across distinct runs within LEARNING_WINDOW_MS.
    // Longest sequence first so a real 4-step workflow is not truncated into a
    // shorter snippet. Skipped when Pattern 1/2 already emitted or when all
    // occurrences are strictly contiguous in `recentExecutions` (handled by
    // within-run/Pattern 2).
    const workflowHistory = state.workflowHistory;
    if (signals.length === 0 && workflowHistory.length >= 2 * REPEATED_SEQUENCE_REPEATS) {
      const latestAt = workflowHistory[workflowHistory.length - 1]!.at;
      const inWindow = workflowHistory.filter(
        (entry) => latestAt - entry.at < LEARNING_WINDOW_MS
      );
      const recentIds = new Set(history.map((entry) => entry.executionId));
      for (const seqLen of [4, 3, 2]) {
        if (inWindow.length < seqLen * REPEATED_SEQUENCE_REPEATS) continue;
        const targetSlice = inWindow.slice(-seqLen);
        const targetKeys = targetSlice.map((entry) => entry.skillKey);
        if (new Set(targetKeys).size < 2) continue;
        const structuralSig = targetKeys.join(">");
        const occurrences: { readonly start: number; readonly entries: CrossRunExecutionEntry[] }[] = [];
        for (let idx = 0; idx <= inWindow.length - seqLen; ) {
          let match = true;
          for (let offset = 0; offset < seqLen; offset += 1) {
            if (inWindow[idx + offset]!.skillKey !== targetKeys[offset]) {
              match = false;
              break;
            }
          }
          if (match) {
            occurrences.push({ start: idx, entries: inWindow.slice(idx, idx + seqLen) });
            idx += seqLen;
          } else {
            idx += 1;
          }
        }
        const distinctStartRuns = new Set(
          occurrences.map((occ) => occ.entries[0]!.runId)
        );
        if (
          occurrences.length < REPEATED_SEQUENCE_REPEATS ||
          distinctStartRuns.size < REPEATED_SEQUENCE_REPEATS
        ) {
          continue;
        }
        const allEntries = occurrences.flatMap((occ) => occ.entries);
        const firstStart = occurrences[0]!.start;
        const lastEnd = occurrences[occurrences.length - 1]!.start + seqLen;
        const hasInterstitialGap = lastEnd - firstStart > allEntries.length;
        const survivedFailureReset = allEntries.some(
          (entry) => !recentIds.has(entry.executionId)
        );
        if (!hasInterstitialGap && !survivedFailureReset) {
          continue;
        }
        signals.push({
          kind: "repeated_success_sequence",
          key: `repeated-workflow:${signatureHash(structuralSig)}`,
          severity: "notable",
          facts: {
            pattern: "recurring_workflow",
            steps: sequenceStepText(targetSlice),
            sequenceLength: seqLen,
            repetitions: occurrences.length,
            distinctSkills: new Set(targetKeys).size,
            distinctRuns: distinctStartRuns.size,
          },
          evidenceRefs: allEntries
            .map((entry) => evidenceForExecution(entry.executionId))
            .slice(-10),
          observedAt: observedAt(context),
          source: "generic_detector",
          relatedSkills: uniqueSkills(allEntries.map((entry) => entry.skillRef)),
        });
        break;
      }
    }
    return signals;
  };

  const closeRun = (
    context: LearningDetectorContext
  ): readonly LearningSignal[] => {
    const { runId, steps, broken } = state;
    state.runId = null;
    state.steps = [];
    state.broken = false;
    state.lastRunSkillKey = null;
    if (runId === null || broken || steps.length < REPEATED_SEQUENCE_MIN) {
      return [];
    }
    const signature = steps
      .map((step) => `${skillKeyOf(step.skillRef)}|${step.inputSignature}`)
      .join(">");
    state.window = state.window
      .filter((entry) => context.onlineAt - entry.at < LEARNING_WINDOW_MS)
      .slice(-(MAX_REPEATED_WINDOW - 1));
    state.window.push({
      signature,
      at: context.onlineAt,
      executionIds: steps.map((step) => step.executionId),
      skills: steps.map((step) => step.skillRef),
    });
    const matching = state.window.filter(
      (entry) => entry.signature === signature
    );
    if (matching.length < REPEATED_SEQUENCE_REPEATS) {
      return [];
    }
    return [
      {
        kind: "repeated_success_sequence",
        key: `repeated:${signatureHash(signature)}`,
        severity: "notable",
        facts: {
          steps: sequenceStepText(steps),
          sequenceLength: steps.length,
          repetitions: matching.length,
          distinctSkills: new Set(
            steps.map((step) => skillKeyOf(step.skillRef))
          ).size,
        },
        evidenceRefs: matching
          .flatMap((entry) =>
            entry.executionIds.map(evidenceForExecution)
          )
          .slice(-10),
        observedAt: observedAt(context),
        source: "generic_detector",
        relatedSkills: uniqueSkills(
          matching.flatMap((entry) => entry.skills)
        ),
      },
    ];
  };

  return {
    id: "repeated-success-sequence",
    subscribes: ["execution", "session"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source === "session") {
        const data = fact.data;
        if (
          isRecord(data) &&
          data.kind === "run_finished" &&
          typeof data.runId === "string" &&
          data.runId === state.runId
        ) {
          return closeRun(context);
        }
        return [];
      }
      if (fact.source !== "execution") {
        return [];
      }
      const data = readExecution(fact.data);
      if (data === null || data.performedBy !== "agent_tool") {
        return [];
      }
      const recordCrossRun = (): LearningSignal[] => {
        if (data.status !== "completed") {
          state.recentExecutions = [];
          return [];
        }
        const key = skillKeyOf(data.skillRef);
        if (!data.worldChanged) {
          // A no-op execution of the same skill breaks its repetition streak,
          // while an unrelated read-only/inspection skill (e.g. look or inspect)
          // is skipped without discarding the active workflow history.
          const last = state.recentExecutions[state.recentExecutions.length - 1];
          if (last !== undefined && last.skillKey === key) {
            state.recentExecutions = [];
          }
          return [];
        }
        const entry: CrossRunExecutionEntry = {
          skillRef: data.skillRef,
          skillKey: key,
          executionId: data.executionId,
          runId: data.runId,
          at: context.onlineAt,
        };
        state.recentExecutions = state.recentExecutions
          .filter((item) => context.onlineAt - item.at < LEARNING_WINDOW_MS)
          .slice(-(MAX_CROSS_RUN_HISTORY - 1));
        state.recentExecutions.push(entry);
        state.runStepCount += 1;
        if (state.runStepCount <= REPEATED_SEQUENCE_MAX) {
          state.workflowHistory = state.workflowHistory
            .filter((item) => context.onlineAt - item.at < LEARNING_WINDOW_MS)
            .slice(-(MAX_WORKFLOW_HISTORY - 1));
          state.workflowHistory.push(entry);
        } else {
          state.workflowHistory = state.workflowHistory.filter(
            (item) => item.runId !== data.runId
          );
        }
        return evaluateCrossRun(context);
      };
      const recordWithinRun = (): void => {
        const key = skillKeyOf(data.skillRef);
        if (
          state.broken ||
          state.steps.length >= REPEATED_SEQUENCE_MAX ||
          data.status !== "completed"
        ) {
          state.broken = true;
        } else if (!data.worldChanged) {
          // A read-only inspection between mutating steps is skipped so it
          // does not discard the Run's workflow; only a back-to-back no-op of
          // the same skill shows that the sequence stalled.
          if (state.lastRunSkillKey === key) {
            state.broken = true;
          }
        } else {
          state.steps.push({
            skillRef: data.skillRef,
            inputSignature: data.inputSignature,
            executionId: data.executionId,
          });
        }
        state.lastRunSkillKey = key;
      };
      if (state.runId !== null && state.runId !== data.runId) {
        const signals = [...closeRun(context)];
        // Start the new Run after closing the previous one.
        state.runId = data.runId;
        state.steps = [];
        state.broken = false;
        state.runStepCount = 0;
        state.lastRunSkillKey = null;
        signals.push(...recordCrossRun());
        recordWithinRun();
        return signals;
      }
      if (state.runId === null) {
        state.runId = data.runId;
        state.steps = [];
        state.broken = false;
        state.runStepCount = 0;
        state.lastRunSkillKey = null;
      }
      const crossRunSignals = recordCrossRun();
      recordWithinRun();
      return crossRunSignals;
    },
    snapshot() {
      return {
        runId: state.runId,
        steps: state.steps,
        broken: state.broken,
        window: state.window,
        recentExecutions: state.recentExecutions,
        workflowHistory: state.workflowHistory,
        runStepCount: state.runStepCount,
        lastRunSkillKey: state.lastRunSkillKey,
      };
    },
    restore(value: unknown) {
      if (
        !isRecord(value) ||
        !Array.isArray(value.steps) ||
        !Array.isArray(value.window)
      ) {
        throw new Error("repeated sequence state is invalid");
      }
      state.runId =
        value.runId === null || typeof value.runId === "string"
          ? value.runId
          : (() => {
              throw new Error("repeated sequence runId is invalid");
            })();
      state.broken = value.broken === true;
      state.steps = value.steps
        .map((step, index) => {
          if (
            !isRecord(step) ||
            typeof step.inputSignature !== "string" ||
            typeof step.executionId !== "string"
          ) {
            throw new Error(`repeated sequence step ${index} is invalid`);
          }
          return {
            skillRef: readSkillRef(step.skillRef, `step ${index} skillRef`),
            inputSignature: step.inputSignature,
            executionId: step.executionId,
          };
        })
        .slice(-REPEATED_SEQUENCE_MAX);
      state.window = value.window
        .map((entry, index) => {
          if (
            !isRecord(entry) ||
            typeof entry.signature !== "string" ||
            typeof entry.at !== "number" ||
            !Number.isFinite(entry.at) ||
            !Array.isArray(entry.skills)
          ) {
            throw new Error(`repeated sequence window ${index} is invalid`);
          }
          return {
            signature: entry.signature,
            at: entry.at,
            executionIds: readStringArray(
              entry.executionIds,
              `window ${index} executionIds`
            ).slice(-MAX_EVIDENCE_PER_ENTRY),
            skills: entry.skills
              .map((skill, skillIndex) =>
                readSkillRef(skill, `window ${index} skill ${skillIndex}`)
              )
              .slice(-REPEATED_SEQUENCE_MAX),
          };
        })
        .slice(-MAX_REPEATED_WINDOW);
      const parseCrossRunEntries = (
        raw: unknown,
        field: string,
        maxLength: number
      ): CrossRunExecutionEntry[] => {
        if (raw === undefined) {
          return [];
        }
        if (!Array.isArray(raw)) {
          throw new Error(`repeated sequence ${field} is invalid`);
        }
        return raw
          .map((entry, index) => {
            if (
              !isRecord(entry) ||
              typeof entry.skillKey !== "string" ||
              entry.skillKey.length === 0 ||
              typeof entry.executionId !== "string" ||
              entry.executionId.length === 0 ||
              typeof entry.runId !== "string" ||
              entry.runId.length === 0 ||
              typeof entry.at !== "number" ||
              !Number.isFinite(entry.at)
            ) {
              throw new Error(`repeated sequence ${field} ${index} is invalid`);
            }
            return {
              skillRef: readSkillRef(
                entry.skillRef,
                `${field} ${index} skillRef`
              ),
              skillKey: entry.skillKey,
              executionId: entry.executionId,
              runId: entry.runId,
              at: entry.at,
            };
          })
          .slice(-maxLength);
      };
      state.recentExecutions = parseCrossRunEntries(
        value.recentExecutions,
        "recentExecutions",
        MAX_CROSS_RUN_HISTORY
      );
      state.workflowHistory = parseCrossRunEntries(
        value.workflowHistory,
        "workflowHistory",
        MAX_WORKFLOW_HISTORY
      );
      if (value.runStepCount === undefined) {
        state.runStepCount = state.steps.length;
      } else if (
        typeof value.runStepCount === "number" &&
        Number.isInteger(value.runStepCount) &&
        value.runStepCount >= 0
      ) {
        state.runStepCount = value.runStepCount;
      } else {
        throw new Error("repeated sequence runStepCount is invalid");
      }
      state.lastRunSkillKey =
        value.lastRunSkillKey === undefined || value.lastRunSkillKey === null
          ? null
          : typeof value.lastRunSkillKey === "string" &&
              value.lastRunSkillKey.length > 0
            ? value.lastRunSkillKey
            : (() => {
                throw new Error("repeated sequence lastRunSkillKey is invalid");
              })();
    },
  };
}

interface RecurringFailureState {
  readonly entries: Map<
    string,
    {
      readonly skillRef: SkillRef;
      readonly errorCode: string;
      readonly ats: number[];
      readonly executionIds: string[];
    }
  >;
}

/** Same SkillRef and error code failed three times in 30 online minutes. */
export function createRecurringFailureDetector(): LearningDetector {
  const entries: RecurringFailureState["entries"] = new Map();
  return {
    id: "recurring-failure",
    subscribes: ["execution"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source !== "execution") {
        return [];
      }
      const data = readExecution(fact.data);
      if (
        data === null ||
        data.status !== "failed" ||
        data.errorCode === undefined ||
        data.errorCode.length === 0 ||
        data.errorCode === "invalid_arguments"
      ) {
        return [];
      }
      const key = `recurring:${skillKeyOf(data.skillRef)}:${data.errorCode}`;
      const existing = entries.get(key);
      const ats = [
        ...(existing?.ats ?? []),
        context.onlineAt,
      ]
        .filter((at) => context.onlineAt - at < LEARNING_WINDOW_MS)
        .slice(-MAX_TIMESTAMPS_PER_ENTRY);
      const executionIds = [
        ...(existing?.executionIds ?? []),
        data.executionId,
      ].slice(-MAX_EVIDENCE_PER_ENTRY);
      entries.set(key, {
        skillRef: data.skillRef,
        errorCode: data.errorCode,
        ats,
        executionIds,
      });
      pruneBoundedKeys(entries, context.onlineAt, (entry) =>
        latestTimestamp(entry.ats)
      );
      if (ats.length < RECURRING_FAILURE_THRESHOLD) {
        return [];
      }
      return [
        {
          kind: "recurring_failure",
          key,
          severity: "notable",
          facts: {
            occurrences: ats.length,
            errorCode: factText(data.errorCode),
            skill: factText(skillKeyOf(data.skillRef)),
          },
          evidenceRefs: executionIds.map(evidenceForExecution),
          observedAt: observedAt(context),
          source: "generic_detector",
          relatedSkills: [data.skillRef],
        },
      ];
    },
    snapshot() {
      return {
        entries: [...entries.entries()].map(([key, value]) => ({
          key,
          ...value,
        })),
      };
    },
    restore(value: unknown) {
      if (!isRecord(value) || !Array.isArray(value.entries)) {
        throw new Error("recurring failure state is invalid");
      }
      entries.clear();
      for (const entry of value.entries.slice(-MAX_TRACKED_KEYS)) {
        if (!isRecord(entry) || typeof entry.key !== "string") {
          throw new Error("recurring failure entry is invalid");
        }
        if (
          typeof entry.errorCode !== "string" ||
          entry.errorCode.length === 0
        ) {
          throw new Error("recurring failure errorCode is invalid");
        }
        entries.set(entry.key, {
          skillRef: readSkillRef(
            entry.skillRef,
            "recurring failure skillRef"
          ),
          errorCode: entry.errorCode,
          ats: readNumberArray(entry.ats, "recurring failure ats").slice(
            -MAX_TIMESTAMPS_PER_ENTRY
          ),
          executionIds: readStringArray(
            entry.executionIds,
            "recurring failure executionIds"
          ).slice(-MAX_EVIDENCE_PER_ENTRY),
        });
      }
    },
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isReflexPreemption(data: unknown): data is ReflexPreemptionFactData {
  return (
    isRecord(data) && data.kind === "reflex_preemption" &&
    isNonEmptyString(data.orderId) && isNonEmptyString(data.eventType) &&
    isSkillRef(data.skill) &&
    (data.triggeredEventId === undefined || isNonEmptyString(data.triggeredEventId)) &&
    Array.isArray(data.cancelledExecutionIds) && data.cancelledExecutionIds.length > 0 &&
    Array.from(data.cancelledExecutionIds).every(isNonEmptyString)
  );
}

type PreemptionEvidence = Extract<EvidenceRef, { type: "execution" | "event" }>;
interface PreemptionWindow {
  readonly eventType: string;
  readonly skill: SkillRef;
  readonly counts: readonly { readonly at: number; readonly starts: number; readonly cancelled: number }[];
  readonly evidenceRefs: readonly PreemptionEvidence[];
}

function isIntegerAtLeast(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

/** Counts confirmed preemptions for each event type and pinned skill in online time. */
export function createRepeatedPreemptionDetector(
  { windowMs = 15 * 60_000 }: { readonly windowMs?: number } = {}
): LearningDetector {
  if (!isIntegerAtLeast(windowMs, 1)) {
    throw new RangeError("preemption windowMs must be a positive safe integer");
  }
  let entries = new Map<string, PreemptionWindow>();
  const keyOf = (eventType: string, skill: SkillRef) => `preemption:${eventType}:${skillKeyOf(skill)}`;
  return {
    id: "repeated-preemption",
    subscribes: ["session"],
    onFact({ source, data }, context) {
      if (source !== "session" || !isReflexPreemption(data)) return [];
      const { onlineAt } = context;
      const key = keyOf(data.eventType, data.skill);
      const existing = entries.get(key);
      const cancelled = [...new Set(data.cancelledExecutionIds)];
      const counts = existing?.counts.filter(sample => onlineAt - sample.at < windowMs) ?? [];
      // One counter per observed millisecond keeps burst totals exact within the bounded window.
      const sameTime = counts.at(-1)?.at === onlineAt ? counts.pop() : undefined;
      counts.push({
        at: onlineAt,
        starts: (sameTime?.starts ?? 0) + 1,
        cancelled: (sameTime?.cancelled ?? 0) + cancelled.length,
      });
      const evidenceRefs: PreemptionEvidence[] = [
        ...(data.triggeredEventId === undefined ? [] : [{ type: "event" as const, eventId: data.triggeredEventId }]),
        ...cancelled.slice(-3).reverse().map(executionId => ({ type: "execution" as const, executionId })),
        ...(existing?.evidenceRefs ?? []),
      ].slice(0, 3);
      entries.set(key, { eventType: data.eventType, skill: data.skill, counts, evidenceRefs });
      pruneBoundedKeys(entries, onlineAt, entry => entry.counts.at(-1)!.at, windowMs);
      const preemptions = counts.reduce((sum, sample) => sum + sample.starts, 0);
      if (preemptions < 3) return [];
      return [{
        kind: "repeated_preemption",
        key,
        severity: "notable",
        facts: {
          eventType: factText(data.eventType),
          reflexSkillId: factText(data.skill.skillId),
          preemptions,
          cancelledExecutions: counts.reduce((sum, sample) => sum + sample.cancelled, 0),
          lastOrderId: factText(data.orderId),
        },
        evidenceRefs,
        relatedSkills: [data.skill],
        observedAt: observedAt(context),
        source: "generic_detector",
      }];
    },
    snapshot() {
      return { entries: structuredClone([...entries.values()]) };
    },
    restore(value) {
      if (!isRecord(value) || !Array.isArray(value.entries)) throw new Error("preemption state is invalid");
      const restored = new Map<string, PreemptionWindow>();
      for (const entry of value.entries.slice(-MAX_TRACKED_KEYS)) {
        if (
          !isRecord(entry) || !isNonEmptyString(entry.eventType) || !isSkillRef(entry.skill) ||
          !Array.isArray(entry.counts) || entry.counts.length === 0 ||
          !Array.isArray(entry.evidenceRefs) || entry.evidenceRefs.length === 0 || entry.evidenceRefs.length > 3
        ) {
          throw new Error("preemption entry is invalid");
        }
        let lastAt = -1;
        const counts = Array.from(entry.counts.slice(-windowMs), (sample: unknown) => {
          if (
            !isRecord(sample) || !isIntegerAtLeast(sample.at, lastAt + 1) ||
            !isIntegerAtLeast(sample.starts, 1) || !isIntegerAtLeast(sample.cancelled, sample.starts)
          ) {
            throw new Error("preemption counts are invalid");
          }
          lastAt = sample.at;
          return { at: sample.at, starts: sample.starts, cancelled: sample.cancelled };
        });
        const evidenceRefs = Array.from(entry.evidenceRefs, (ref: unknown): PreemptionEvidence => {
          if (isRecord(ref)) {
            if (ref.type === "execution" && isNonEmptyString(ref.executionId)) {
              return { type: "execution", executionId: ref.executionId };
            }
            if (ref.type === "event" && isNonEmptyString(ref.eventId)) {
              return { type: "event", eventId: ref.eventId };
            }
          }
          throw new Error("preemption evidence is invalid");
        });
        const key = keyOf(entry.eventType, entry.skill);
        if (restored.has(key)) throw new Error("duplicate preemption entry");
        restored.set(key, {
          eventType: entry.eventType,
          skill: entry.skill,
          counts: counts.filter(sample => lastAt - sample.at < windowMs),
          evidenceRefs,
        });
      }
      entries = restored;
    },
  };
}

interface RevertedEntry {
  readonly values: {
    readonly value: unknown;
    readonly at: number;
    readonly executionId?: string;
    readonly skillRef?: SkillRef;
  }[];
  readonly reverts: number[];
  readonly executionIds: string[];
  readonly revisions: string[];
}

interface RevertedState {
  readonly entries: Map<string, RevertedEntry>;
}

/**
 * One subject/property repeatedly returned to an earlier value within
 * 30 online minutes, with each forward change correlated to an execution.
 */
export function createEffectRevertedDetector(): LearningDetector {
  const entries: RevertedState["entries"] = new Map();
  return {
    id: "effect-reverted",
    subscribes: ["world_ingest"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source !== "world_ingest" || !isRecord(fact.data)) {
        return [];
      }
      const data = fact.data as unknown as WorldChangeFactData;
      if (
        (data.skillRef !== undefined && !isSkillRef(data.skillRef)) ||
        typeof data.subjectKey !== "string" ||
        typeof data.propertyKey !== "string" ||
        (data.executionId !== undefined &&
          typeof data.executionId !== "string") ||
        (data.revision !== undefined && typeof data.revision !== "string")
      ) {
        return [];
      }
      const key = `${data.subjectKey}|${data.propertyKey}`;
      const existing = entries.get(key) ?? {
        values: [],
        reverts: [],
        executionIds: [],
        revisions: [],
      };
      const history =
        existing.values.length === 0
          ? [
              {
                value: data.previousValue,
                at: context.onlineAt,
              },
            ]
          : existing.values;
      const values = [
        ...history,
        {
          value: data.value,
          ...(data.skillRef === undefined ? {} : { skillRef: data.skillRef }),
          at: context.onlineAt,
          ...(data.executionId === undefined
            ? {}
            : { executionId: data.executionId }),
        },
      ].slice(-4);
      const reverts = existing.reverts.filter(
        (at) => context.onlineAt - at < LEARNING_WINDOW_MS
      );
      const previous = history[history.length - 1];
      const beforePrevious = history[history.length - 2];
      const reverted =
        previous !== undefined &&
        beforePrevious !== undefined &&
        sameValue(previous.value, data.previousValue) &&
        sameValue(beforePrevious.value, data.value) &&
        !sameValue(previous.value, data.value) &&
        context.onlineAt - previous.at < LEARNING_WINDOW_MS &&
        previous.executionId !== undefined;
      if (reverted) {
        reverts.push(context.onlineAt);
      }
      const boundedReverts = reverts.slice(-MAX_TIMESTAMPS_PER_ENTRY);
      const executionIds = [
        ...existing.executionIds,
        ...(data.executionId === undefined ? [] : [data.executionId]),
      ].slice(-MAX_EVIDENCE_PER_ENTRY);
      const revisions = [
        ...existing.revisions,
        ...(data.revision === undefined ? [] : [data.revision]),
      ].slice(-MAX_EVIDENCE_PER_ENTRY);
      entries.set(key, {
        values,
        reverts: boundedReverts,
        executionIds,
        revisions,
      });
      pruneBoundedKeys(entries, context.onlineAt, (entry) =>
        latestTimestamp(entry.values.map((value) => value.at))
      );
      if (!reverted || boundedReverts.length < EFFECT_REVERT_THRESHOLD) {
        return [];
      }
      return [
        {
          kind: "effect_reverted",
          ...(previous.skillRef === undefined ? {} : { relatedSkills: [previous.skillRef] }),
          key: `reverted:${data.subjectKey}:${data.propertyKey}`,
          severity: "notable",
          facts: {
            reverts: boundedReverts.length,
            subject: factText(data.subjectKey),
            property: factText(data.propertyKey),
          },
          evidenceRefs: [...new Set([...executionIds].reverse())].slice(0, 5)
            .map(evidenceForExecution)
            .concat(
              [...new Set([...revisions].reverse())].slice(0, 5).map((revision) => ({
                type: "world_revision" as const,
                revision,
              }))
            ),
          observedAt: observedAt(context),
          source: "generic_detector",
        },
      ];
    },
    snapshot() {
      return {
        entries: [...entries.entries()].map(([key, value]) => ({
          key,
          ...value,
        })),
      };
    },
    restore(value: unknown) {
      if (!isRecord(value) || !Array.isArray(value.entries)) {
        throw new Error("effect reverted state is invalid");
      }
      entries.clear();
      for (const entry of value.entries.slice(-MAX_TRACKED_KEYS)) {
        if (!isRecord(entry) || typeof entry.key !== "string") {
          throw new Error("effect reverted entry is invalid");
        }
        if (!Array.isArray(entry.values)) {
          throw new Error("effect reverted values are invalid");
        }
        entries.set(entry.key, {
          values: entry.values
            .map((value, index) => {
              if (
                !isRecord(value) ||
                typeof value.at !== "number" ||
                !Number.isFinite(value.at) ||
                (value.executionId !== undefined &&
                  typeof value.executionId !== "string")
              ) {
                throw new Error(`effect reverted value ${index} is invalid`);
              }
              return {
                value: value.value,
                ...(value.skillRef === undefined ? {} : { skillRef: readSkillRef(value.skillRef, "effect skillRef") }),
                at: value.at,
                ...(value.executionId === undefined
                  ? {}
                  : { executionId: value.executionId }),
              };
            })
            .slice(-MAX_REVERT_VALUES),
          reverts: readNumberArray(
            entry.reverts,
            "effect reverted reverts"
          ).slice(-MAX_TIMESTAMPS_PER_ENTRY),
          executionIds: readStringArray(
            entry.executionIds,
            "effect reverted executionIds"
          ).slice(-MAX_EVIDENCE_PER_ENTRY),
          revisions: readStringArray(
            entry.revisions,
            "effect reverted revisions"
          ).slice(-MAX_EVIDENCE_PER_ENTRY),
        });
      }
    },
  };
}

interface ThrashEntry {
  readonly steps: {
    readonly skillRef: SkillRef;
    readonly executionId: string;
  }[];
  readonly emitted: string[];
  lastAt: number;
}

interface ThrashState {
  readonly runs: Map<string, ThrashEntry>;
}

/** An alternating A/B/A/B pattern of at least three transitions in one Run. */
export function createSkillThrashDetector(): LearningDetector {
  const runs: ThrashState["runs"] = new Map();
  return {
    id: "skill-thrash",
    subscribes: ["execution"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source !== "execution") {
        return [];
      }
      const data = readExecution(fact.data);
      if (
        data === null ||
        data.performedBy !== "agent_tool" ||
        data.status === "cancelled"
      ) {
        return [];
      }
      const run = runs.get(data.runId) ?? {
        steps: [],
        emitted: [],
        lastAt: context.onlineAt,
      };
      run.lastAt = context.onlineAt;
      run.steps.push({
        skillRef: data.skillRef,
        executionId: data.executionId,
      });
      if (run.steps.length > SKILL_THRASH_TRANSITIONS + 1) {
        run.steps.shift();
      }
      runs.set(data.runId, run);
      pruneBoundedKeys(runs, context.onlineAt, (entry) => entry.lastAt);
      if (run.steps.length < SKILL_THRASH_TRANSITIONS + 1) {
        return [];
      }
      const tail = run.steps.slice(
        -(SKILL_THRASH_TRANSITIONS + 1)
      );
      const first = tail[0]!.skillRef;
      const second = tail[1]!.skillRef;
      const alternating = tail.every((step, index) => {
        const expected = index % 2 === 0 ? first : second;
        return skillKeyOf(step.skillRef) === skillKeyOf(expected);
      });
      if (!alternating || skillKeyOf(first) === skillKeyOf(second)) {
        return [];
      }
      const key = `thrash:${[skillKeyOf(first), skillKeyOf(second)]
        .sort()
        .join("+")}`;
      if (run.emitted.includes(key)) {
        return [];
      }
      run.emitted.push(key);
      if (run.emitted.length > 16) {
        run.emitted.shift();
      }
      return [
        {
          kind: "skill_thrash",
          key,
          severity: "notable",
          facts: {
            transitions: SKILL_THRASH_TRANSITIONS,
            run: factText(data.runId),
          },
          evidenceRefs: tail.map((step) =>
            evidenceForExecution(step.executionId)
          ),
          observedAt: observedAt(context),
          source: "generic_detector",
          relatedSkills: uniqueSkills([first, second]),
        },
      ];
    },
    snapshot() {
      return {
        runs: [...runs.entries()].map(([key, value]) => ({ key, ...value })),
      };
    },
    restore(value: unknown) {
      if (!isRecord(value) || !Array.isArray(value.runs)) {
        throw new Error("skill thrash state is invalid");
      }
      runs.clear();
      for (const entry of value.runs.slice(-MAX_TRACKED_KEYS)) {
        if (!isRecord(entry) || typeof entry.key !== "string") {
          throw new Error("skill thrash entry is invalid");
        }
        if (
          !Array.isArray(entry.steps) ||
          typeof entry.lastAt !== "number" ||
          !Number.isFinite(entry.lastAt)
        ) {
          throw new Error("skill thrash state entry is invalid");
        }
        runs.set(entry.key, {
          steps: entry.steps
            .map((step, index) => {
              if (
                !isRecord(step) ||
                typeof step.executionId !== "string"
              ) {
                throw new Error(`skill thrash step ${index} is invalid`);
              }
              return {
                skillRef: readSkillRef(
                  step.skillRef,
                  `skill thrash step ${index} skillRef`
                ),
                executionId: step.executionId,
              };
            })
            .slice(-(SKILL_THRASH_TRANSITIONS + 1)),
          emitted: readStringArray(
            entry.emitted,
            "skill thrash emitted"
          ).slice(-MAX_THRASH_EMITTED),
          lastAt: entry.lastAt,
        });
      }
    },
  };
}

interface PainState {
  readonly entries: Map<
    string,
    { count: number; mean: number; variance: number }
  >;
}

export interface SetbackDetectorOptions {
  readonly declarations: readonly SetbackDeclaration[];
}

/**
 * Adapter-declared setbacks. Severe declarations are reported immediately;
 * notable ones with a magnitude feed an EMA baseline and spike detector.
 */
export function createSetbackDetector(
  options: SetbackDetectorOptions
): LearningDetector {
  const entries: PainState["entries"] = new Map();
  return {
    id: "setback",
    subscribes: ["event"],
    onFact(fact: LearningFact, context: LearningDetectorContext) {
      if (fact.source !== "event" || !isRecord(fact.data)) {
        return [];
      }
      const data = fact.data as unknown as GameEventFactData;
      if (
        typeof data.eventId !== "string" ||
        typeof data.type !== "string" ||
        !isRecord(data.fields)
      ) {
        return [];
      }
      const declaration = options.declarations.find(
        (entry) => entry.eventType === data.type
      );
      if (declaration === undefined) {
        return [];
      }
      const eventSummary =
        typeof data.summary === "string" && data.summary.trim().length > 0
          ? factText(data.summary.trim())
          : undefined;
      const base: LearningFacts = {
        eventType: factText(data.type),
        ...(eventSummary === undefined ? {} : { summary: eventSummary }),
      };
      const reservedDerived =
        declaration.severity === "notable" &&
        declaration.magnitudeField !== undefined
          ? 3
          : 0;
      const facts = boundedFields(
        data.fields,
        declaration.factFields,
        base,
        FACT_FIELD_MAX_KEYS - reservedDerived
      );
      const signal = (
        magnitude?: number,
        baseline?: number,
        threshold?: number
      ): LearningSignal => ({
        kind: "setback",
        key: `setback:${data.type}`,
        severity: declaration.severity,
        facts: {
          ...facts,
          ...(magnitude === undefined ? {} : { magnitude }),
          ...(baseline === undefined ? {} : { baseline }),
          ...(threshold === undefined ? {} : { threshold }),
        },
        evidenceRefs: [{ type: "event", eventId: data.eventId }],
        observedAt: observedAt(context),
        source: "adapter_declared",
      });
      if (declaration.severity === "severe") {
        return [signal()];
      }
      if (declaration.magnitudeField === undefined) {
        // A notable setback without a magnitude cannot feed the pain meter.
        // F3a-T5 rejects this declaration at install time; the detector
        // reports nothing rather than fabricating a magnitude.
        return [];
      }
      const magnitude = data.fields[declaration.magnitudeField];
      if (typeof magnitude !== "number" || !Number.isFinite(magnitude)) {
        return [];
      }
      const existing = entries.get(data.type) ?? {
        count: 0,
        mean: 0,
        variance: 0,
      };
      const previousMean = existing.mean;
      const previousVariance = existing.variance;
      const count = existing.count + 1;
      const delta = magnitude - existing.mean;
      const mean = existing.mean + SETBACK_EMA_ALPHA * delta;
      const variance =
        (1 - SETBACK_EMA_ALPHA) *
        (existing.variance + SETBACK_EMA_ALPHA * delta * delta);
      entries.set(data.type, { count, mean, variance });
      if (count < SETBACK_MIN_SAMPLES) {
        return [];
      }
      const threshold =
        previousMean + 3 * Math.sqrt(Math.max(previousVariance, 0));
      const spike =
        magnitude > threshold && magnitude > previousMean * 1.5;
      return spike
        ? [signal(magnitude, previousMean, threshold)]
        : [];
    },
    snapshot() {
      return {
        entries: [...entries.entries()].map(([key, value]) => ({
          key,
          ...value,
        })),
      };
    },
    restore(value: unknown) {
      if (!isRecord(value) || !Array.isArray(value.entries)) {
        throw new Error("setback state is invalid");
      }
      entries.clear();
      const declaredTypes = new Set(
        options.declarations.map((declaration) => declaration.eventType)
      );
      for (const entry of value.entries.slice(-MAX_TRACKED_KEYS)) {
        if (!isRecord(entry) || typeof entry.key !== "string") {
          throw new Error("setback entry is invalid");
        }
        if (
          typeof entry.count !== "number" ||
          !Number.isSafeInteger(entry.count) ||
          entry.count < 0 ||
          typeof entry.mean !== "number" ||
          !Number.isFinite(entry.mean) ||
          typeof entry.variance !== "number" ||
          !Number.isFinite(entry.variance) ||
          entry.variance < 0
        ) {
          throw new Error("setback state entry is invalid");
        }
        if (!declaredTypes.has(entry.key)) {
          continue;
        }
        entries.set(entry.key, {
          count: entry.count,
          mean: entry.mean,
          variance: entry.variance,
        });
      }
    },
  };
}

export interface GenericLearningDetectorOptions {
  readonly setbacks?: readonly SetbackDeclaration[];
  /** Effect reversion is registered only when World ingestion exists. */
  readonly worldCapable?: boolean;
}

/** Registrations for the built-in detectors, in a stable order. */
export function createGenericLearningDetectorRegistrations(
  options: GenericLearningDetectorOptions = {}
): LearningDetectorRegistration[] {
  const setbacks = options.setbacks;
  return [
    {
      id: "repeated-success-sequence",
      create: () => createRepeatedSuccessSequenceDetector(),
    },
    {
      id: "recurring-failure",
      create: () => createRecurringFailureDetector(),
    },
    {
      id: "repeated-preemption",
      create: () => createRepeatedPreemptionDetector(),
    },
    ...(options.worldCapable === true
      ? [
          {
            id: "effect-reverted",
            create: () => createEffectRevertedDetector(),
          },
        ]
      : []),
    {
      id: "skill-thrash",
      create: () => createSkillThrashDetector(),
    },
    ...(setbacks === undefined
      ? []
      : [
          {
            id: "setback",
            create: () =>
              createSetbackDetector({ declarations: setbacks }),
          },
        ]),
  ];
}
