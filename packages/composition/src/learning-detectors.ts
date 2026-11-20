/**
 * Generic learning detectors (F3a-T2).
 *
 * Each detector is a read-only state machine over facts. It never executes a
 * Skill, writes the Registry, creates a Run, or chooses a goal. Windows use
 * the Hub's monotonic online time; evidence is traceable to execution ids,
 * world revisions, or event ids.
 */

import { createHash } from "node:crypto";

import type { SkillRef } from "@ludens/capabilities/contracts";
import { canonicalizeJson } from "@ludens/capabilities/registry/content-hash";
import type { LearningSignalDeclaration } from "@ludens/composition/adapter-module";
import type {
  EvidenceRef,
  LearningDetector,
  LearningDetectorContext,
  LearningDetectorRegistration,
  LearningFact,
  LearningFacts,
  LearningSignal,
} from "@ludens/composition/learning-signals";

export const LEARNING_WINDOW_MS = 30 * 60_000;
export const REPEATED_SEQUENCE_MIN = 2;
export const REPEATED_SEQUENCE_MAX = 6;
export const REPEATED_SEQUENCE_REPEATS = 3;
export const RECURRING_FAILURE_THRESHOLD = 3;
export const EFFECT_REVERT_THRESHOLD = 2;
export const SKILL_THRASH_TRANSITIONS = 3;
export const SETBACK_EMA_ALPHA = 0.2;
export const SETBACK_MIN_SAMPLES = 5;
export const FACT_FIELD_MAX_CHARS = 200;
export const FACT_FIELD_MAX_KEYS = 16;
export const MAX_TRACKED_KEYS = 256;
export const MAX_REPEATED_WINDOW = 64;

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

/** One accepted World change, optionally correlated to an execution. */
export interface WorldChangeFactData {
  readonly subjectKey: string;
  readonly propertyKey: string;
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
  max = MAX_TRACKED_KEYS
): void {
  for (const [key, value] of map) {
    if (now - latestAt(value) >= LEARNING_WINDOW_MS) {
      map.delete(key);
    }
  }
  while (map.size > max) {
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
}

/**
 * A Run that performed the same 2–6 step Agent sequence (every step completed
 * with World change evidence) at least three times in 30 online minutes.
 */
export function createRepeatedSuccessSequenceDetector(): LearningDetector {
  const state: RepeatedSequenceState = {
    runId: null,
    steps: [],
    broken: false,
    window: [],
  };

  const closeRun = (
    context: LearningDetectorContext
  ): readonly LearningSignal[] => {
    const { runId, steps, broken } = state;
    state.runId = null;
    state.steps = [];
    state.broken = false;
    if (runId === null || broken || steps.length < REPEATED_SEQUENCE_MIN) {
      return [];
    }
    const signature = steps
      .map((step) => `${skillKeyOf(step.skillRef)}|${step.inputSignature}`)
      .join(">");
    state.window = state.window
      .filter((entry) => context.onlineAt - entry.at < LEARNING_WINDOW_MS)
      .slice(-MAX_REPEATED_WINDOW);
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
          sequenceLength: steps.length,
          repetitions: matching.length,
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
      if (state.runId !== null && state.runId !== data.runId) {
        const signals = closeRun(context);
        // Start the new Run after closing the previous one.
        state.runId = data.runId;
        state.steps = [];
        state.broken = false;
        if (
          data.status !== "completed" ||
          !data.worldChanged
        ) {
          state.broken = true;
          return signals;
        }
        state.steps.push({
          skillRef: data.skillRef,
          inputSignature: data.inputSignature,
          executionId: data.executionId,
        });
        return signals;
      }
      if (state.runId === null) {
        state.runId = data.runId;
        state.steps = [];
        state.broken = false;
      }
      if (
        state.broken ||
        state.steps.length >= REPEATED_SEQUENCE_MAX ||
        data.status !== "completed" ||
        !data.worldChanged
      ) {
        state.broken = true;
        return [];
      }
      state.steps.push({
        skillRef: data.skillRef,
        inputSignature: data.inputSignature,
        executionId: data.executionId,
      });
      return [];
    },
    snapshot() {
      return {
        runId: state.runId,
        steps: state.steps,
        broken: state.broken,
        window: state.window,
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
      state.steps = value.steps.map((step, index) => {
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
      });
      state.window = value.window.map((entry, index) => {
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
          ),
          skills: entry.skills.map((skill, skillIndex) =>
            readSkillRef(skill, `window ${index} skill ${skillIndex}`)
          ),
        };
      });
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
      ].filter((at) => context.onlineAt - at < LEARNING_WINDOW_MS);
      const executionIds = [
        ...(existing?.executionIds ?? []),
        data.executionId,
      ].slice(-10);
      entries.set(key, {
        skillRef: data.skillRef,
        errorCode: data.errorCode,
        ats,
        executionIds,
      });
      pruneBoundedKeys(entries, context.onlineAt, (entry) =>
        Math.max(...entry.ats)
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
      for (const entry of value.entries) {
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
          ats: readNumberArray(entry.ats, "recurring failure ats"),
          executionIds: readStringArray(
            entry.executionIds,
            "recurring failure executionIds"
          ),
        });
      }
    },
  };
}

interface RevertedEntry {
  readonly values: {
    readonly value: unknown;
    readonly at: number;
    readonly executionId?: string;
  }[];
  readonly reverts: number[];
  readonly executionIds: string[];
  readonly revisions: string[];
}

interface RevertedState {
  readonly entries: Map<string, RevertedEntry>;
}

/**
 * One subject/property returned to an earlier value twice in 30 online
 * minutes, with the forward change correlated to an execution.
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
        previous.executionId !== undefined;
      if (reverted) {
        reverts.push(context.onlineAt);
      }
      const executionIds = [
        ...existing.executionIds,
        ...(data.executionId === undefined ? [] : [data.executionId]),
      ].slice(-10);
      const revisions = [
        ...existing.revisions,
        ...(data.revision === undefined ? [] : [data.revision]),
      ].slice(-10);
      entries.set(key, { values, reverts, executionIds, revisions });
      pruneBoundedKeys(entries, context.onlineAt, (entry) =>
        Math.max(...entry.values.map((value) => value.at))
      );
      if (!reverted || reverts.length < EFFECT_REVERT_THRESHOLD) {
        return [];
      }
      return [
        {
          kind: "effect_reverted",
          key: `reverted:${data.subjectKey}:${data.propertyKey}`,
          severity: "notable",
          facts: {
            reverts: reverts.length,
            subject: factText(data.subjectKey),
            property: factText(data.propertyKey),
          },
          evidenceRefs: executionIds
            .map(evidenceForExecution)
            .concat(
              revisions.map((revision) => ({
                type: "world_revision" as const,
                revision,
              }))
            )
            .slice(-10),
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
      for (const entry of value.entries) {
        if (!isRecord(entry) || typeof entry.key !== "string") {
          throw new Error("effect reverted entry is invalid");
        }
        if (!Array.isArray(entry.values)) {
          throw new Error("effect reverted values are invalid");
        }
        entries.set(entry.key, {
          values: entry.values.map((value, index) => {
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
              at: value.at,
              ...(value.executionId === undefined
                ? {}
                : { executionId: value.executionId }),
            };
          }),
          reverts: readNumberArray(
            entry.reverts,
            "effect reverted reverts"
          ),
          executionIds: readStringArray(
            entry.executionIds,
            "effect reverted executionIds"
          ),
          revisions: readStringArray(
            entry.revisions,
            "effect reverted revisions"
          ),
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
      for (const entry of value.runs) {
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
          steps: entry.steps.map((step, index) => {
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
          }),
          emitted: readStringArray(
            entry.emitted,
            "skill thrash emitted"
          ),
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
      const base: LearningFacts = { eventType: factText(data.type) };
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
      for (const entry of value.entries) {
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
