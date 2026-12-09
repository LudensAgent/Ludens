/**
 * L6.5 conflict analysis.
 *
 * Static analysis compares exact definition facts and caller-declared hints.
 * Observed analysis only accepts execution-level observations that carry
 * goal/scenario identity, evidence refs and sequence facts. Overlap in
 * declared applicability is never promoted to an observed conflict.
 */

import { createHash } from "node:crypto";

import type {
  GameVersion,
  SkillRef,
} from "@ludensagent/capabilities/contracts";
import type {
  SkillBehaviorProfile,
  SkillConflictAnalysis,
  SkillConflictAnalysisInput,
  SkillConflictFinding,
  SkillConflictReport,
  SkillConflictFinding as Finding,
  SkillInteractionContext,
  SkillInteractionObservation,
  SkillInteractionSignal,
  SkillResolutionSuggestion,
  ConflictRegressionScenario,
  ConflictResolutionKind,
  ConflictType,
} from "@ludensagent/capabilities/evolution/types";
import {
  type SkillBehaviorReader,
  readSkillBehaviorProfiles,
} from "@ludensagent/capabilities/evolution/profile";
import { resolveEvolutionLimits } from "@ludensagent/capabilities/evolution/limits";
import {
  assertSingleNamespace,
  missingSubjectKey,
  readExactRefs,
} from "@ludensagent/capabilities/evolution/subjects";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import { invalidInput } from "@ludensagent/capabilities/registry/errors";
import {
  assertKnownKeys,
  deepFreeze,
  isPlainObject,
  readArray,
  readNonEmptyString,
  readPlainObject,
  skillRefKey,
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";

const CONFLICT_SIGNALS: readonly SkillInteractionSignal[] = [
  "selection_overlap",
  "execution_oscillation",
  "effect_undo",
  "no_effect_invocation",
  "precondition_interference",
  "resource_contention",
  "goal_interruption",
  "verify_disagreement",
  "version_regression",
];

const OBSERVED_SIGNAL_TYPES: Partial<Record<SkillInteractionSignal, ConflictType>> = {
  execution_oscillation: "procedure_conflict",
  effect_undo: "procedure_conflict",
  precondition_interference: "procedure_conflict",
  resource_contention: "constraint_conflict",
  goal_interruption: "priority_conflict",
  verify_disagreement: "evidence_conflict",
};

const SUGGESTION_ORDER: readonly ConflictResolutionKind[] = [
  "keep_separate",
  "clarify_scope",
  "adjust_trigger",
  "clarify_preconditions",
  "clarify_constraints",
  "clarify_verify",
  "compose",
  "split",
  "merge",
  "deprecate",
  "no_change",
];

const RESOLUTION_FACTS: Readonly<
  Record<ConflictType, readonly ConflictResolutionKind[]>
> = {
  duplicate_capability: ["merge", "clarify_scope", "keep_separate"],
  trigger_overlap: ["adjust_trigger", "clarify_scope", "keep_separate"],
  procedure_conflict: ["clarify_preconditions", "compose", "merge"],
  constraint_conflict: ["clarify_constraints", "compose", "merge"],
  action_family_conflict: ["clarify_scope", "split", "merge"],
  priority_conflict: ["clarify_scope", "keep_separate"],
  scope_conflict: ["clarify_scope", "split", "keep_separate"],
  dependency_conflict: ["clarify_scope", "no_change", "merge"],
  evidence_conflict: ["clarify_verify", "no_change", "merge"],
  recovery_conflict: ["clarify_preconditions", "compose", "merge"],
};

interface ObservationSequenceEntry {
  readonly ref: SkillRef;
  readonly executionId: string;
  readonly observedAt: number;
}

interface NormalizedObservation {
  readonly signal: SkillInteractionSignal;
  readonly subjects: readonly SkillRef[];
  readonly executionIds: readonly string[];
  readonly evidenceRefs: readonly string[];
  readonly goalRef: string | undefined;
  readonly scenarioRef: string | undefined;
  readonly environmentRevision: string | undefined;
  readonly gameVersion: GameVersion | undefined;
  readonly sequence: readonly ObservationSequenceEntry[];
  readonly description: string;
}

function readStringList(
  value: unknown,
  path: string,
  maxEntries: number,
  maxLength: number,
): readonly string[] {
  const entries = readArray(value, path);
  if (entries.length > maxEntries) {
    throw invalidInput(path, "has too many entries");
  }
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const text = readNonEmptyString(entry, `${path}[${index}]`);
    if (text.length > maxLength) {
      throw invalidInput(`${path}[${index}]`, "exceeds the text limit");
    }
    if (text.trim().length === 0) {
      throw invalidInput(`${path}[${index}]`, "must not be blank");
    }
    if (seen.has(text)) {
      throw invalidInput(`${path}[${index}]`, "duplicates an earlier entry");
    }
    seen.add(text);
    return text;
  });
}

function readOptionalText(
  value: unknown,
  path: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const text = readNonEmptyString(value, path);
  if (text.length > maxLength) {
    throw invalidInput(path, "exceeds the text limit");
  }
  return text;
}

function readGameVersion(
  value: unknown,
  path: string,
): GameVersion | undefined {
  if (value === undefined) {
    return undefined;
  }
  const object = readPlainObject(value, path);
  assertKnownKeys(object, ["scheme", "value"], path);
  return {
    scheme: readNonEmptyString(object.scheme, `${path}.scheme`),
    value: readNonEmptyString(object.value, `${path}.value`),
  };
}

function readSequence(
  value: unknown,
  maxInteractions: number,
): readonly ObservationSequenceEntry[] {
  const entries = readArray(value, "interactions[].sequence");
  if (entries.length > maxInteractions) {
    throw invalidInput(
      "interactions[].sequence",
      "exceeds the interaction limit",
    );
  }
  const executionIds = new Set<string>();
  let previous = -Infinity;
  return entries.map((entry, index) => {
    const path = `interactions[].sequence[${index}]`;
    const object = readPlainObject(entry, path);
    assertKnownKeys(object, ["ref", "executionId", "observedAt"], path);
    const ref = validateSkillRef(object.ref, `${path}.ref`);
    const executionId = readNonEmptyString(
      object.executionId,
      `${path}.executionId`,
    );
    if (executionIds.has(executionId)) {
      throw invalidInput(
        `${path}.executionId`,
        "duplicates an earlier execution",
      );
    }
    executionIds.add(executionId);
    const observedAt = object.observedAt;
    if (
      typeof observedAt !== "number" ||
      !Number.isFinite(observedAt) ||
      observedAt < 0
    ) {
      throw invalidInput(`${path}.observedAt`, "must be a non-negative number");
    }
    if (observedAt < previous) {
      throw invalidInput(
        `${path}.observedAt`,
        "must be in non-decreasing order",
      );
    }
    previous = observedAt;
    return { ref, executionId, observedAt };
  });
}

function readObservation(
  value: unknown,
  index: number,
  limits: ReturnType<typeof resolveEvolutionLimits>,
): NormalizedObservation {
  const path = `interactions[${index}]`;
  const object = readPlainObject(value, path);
  assertKnownKeys(
    object,
    [
      "signal",
      "subjects",
      "executionIds",
      "evidenceRefs",
      "goalRef",
      "scenarioRef",
      "environmentRevision",
      "gameVersion",
      "sequence",
      "description",
    ],
    path,
  );
  if (
    typeof object.signal !== "string" ||
    !CONFLICT_SIGNALS.includes(object.signal as SkillInteractionSignal)
  ) {
    throw invalidInput(`${path}.signal`, "is not a supported signal");
  }
  return {
    signal: object.signal as SkillInteractionSignal,
    subjects: readExactRefs(
      object.subjects,
      `${path}.subjects`,
      limits.maxSubjects,
    ),
    executionIds: readStringList(
      object.executionIds,
      `${path}.executionIds`,
      limits.maxInteractions,
      limits.maxTextLength,
    ),
    evidenceRefs: readStringList(
      object.evidenceRefs,
      `${path}.evidenceRefs`,
      limits.maxEvidenceRefs,
      limits.maxTextLength,
    ),
    goalRef: readOptionalText(object.goalRef, `${path}.goalRef`, limits.maxTextLength),
    scenarioRef: readOptionalText(
      object.scenarioRef,
      `${path}.scenarioRef`,
      limits.maxTextLength,
    ),
    environmentRevision: readOptionalText(
      object.environmentRevision,
      `${path}.environmentRevision`,
      limits.maxTextLength,
    ),
    gameVersion: readGameVersion(object.gameVersion, `${path}.gameVersion`),
    sequence:
      object.sequence === undefined
        ? []
        : readSequence(object.sequence, limits.maxInteractions),
    description: (() => {
      const text = readNonEmptyString(object.description, `${path}.description`);
      if (text.trim().length === 0) {
        throw invalidInput(`${path}.description`, "must not be blank");
      }
      return text;
    })(),
  };
}

function contractKey(contract: {
  readonly id: string;
  readonly version: string;
}): string {
  return `${contract.id}@${contract.version}`;
}

function normalizedDescription(description: string): string {
  return description.trim().replace(/\s+/g, " ").toLowerCase();
}

function irShape(profile: SkillBehaviorProfile): string | null {
  if (profile.ir === null) {
    return null;
  }
  return JSON.stringify({
    nodeCount: profile.ir.nodeCount,
    maxDepth: profile.ir.maxDepth,
    callSites: profile.ir.callSites,
    callTargets: profile.ir.callTargets.map(skillRefKey).sort(),
    outputKeys: [...profile.verify.outputKeys].sort(),
  });
}

function pairSubjects(left: SkillRef, right: SkillRef): readonly SkillRef[] {
  return [left, right];
}

function staticFindings(
  profiles: readonly SkillBehaviorProfile[],
): readonly Finding[] {
  const findings: Finding[] = [];
  for (let left = 0; left < profiles.length; left += 1) {
    for (let right = left + 1; right < profiles.length; right += 1) {
      const first = profiles[left]!;
      const second = profiles[right]!;
      const subjects = pairSubjects(first.ref, second.ref);

      const sameContracts =
        contractKey(first.inputContract) === contractKey(second.inputContract) &&
        contractKey(first.outputContract) ===
          contractKey(second.outputContract);
      const firstShape = irShape(first);
      const secondShape = irShape(second);
      if (
        sameContracts &&
        firstShape !== null &&
        firstShape === secondShape &&
        normalizedDescription(first.description) ===
          normalizedDescription(second.description)
      ) {
        findings.push({
          type: "duplicate_capability",
          severity: "informational",
          subjects,
          description:
            "The subjects share input/output contracts, normalized purpose and procedure shape. This is static similarity evidence; it does not prove that either Skill is redundant.",
          evidenceRefs: [],
          confidence: "static",
        });
      }

      const firstTriggers = new Set([
        ...first.applicability.values,
        ...first.triggers.values,
      ]);
      const overlap = [
        ...new Set([
          ...second.applicability.values,
          ...second.triggers.values,
        ]),
      ].filter((value) => firstTriggers.has(value));
      if (overlap.length > 0) {
        findings.push({
          type: "trigger_overlap",
          severity: "informational",
          subjects,
          description: `Declared applicability/trigger hints overlap: ${overlap
            .slice(0, 3)
            .join(", ")}. These hints are caller-declared and were not observed in execution.`,
          evidenceRefs: [],
          confidence: "inferred",
        });
      }

      const secondConstraints = new Map(
        second.constraints.values.map((constraint) => [
          constraint.key,
          constraint,
        ]),
      );
      const conflictingConstraint = first.constraints.values.find(
        (constraint) => {
          const other = secondConstraints.get(constraint.key);
          return (
            other !== undefined &&
            other.value !== constraint.value &&
            (constraint.hardness === "hard" || other.hardness === "hard")
          );
        },
      );
      if (conflictingConstraint !== undefined) {
        findings.push({
          type: "constraint_conflict",
          severity: "material",
          subjects,
          description: `Declared constraints disagree on ${conflictingConstraint.key}: ${conflictingConstraint.value} versus ${secondConstraints.get(conflictingConstraint.key)!.value}. At least one side declares this constraint as hard.`,
          evidenceRefs: [],
          confidence: "inferred",
        });
      }

      const firstDependencies = new Map(
        first.dependencyRefs.map((dependency) => [
          `${dependency.namespace}/${dependency.skillId}`,
          dependency,
        ]),
      );
      const dependencyConflict = second.dependencyRefs.find((dependency) => {
        const other = firstDependencies.get(
          `${dependency.namespace}/${dependency.skillId}`,
        );
        return other !== undefined && other.contentHash !== dependency.contentHash;
      });
      if (dependencyConflict !== undefined) {
        const other = firstDependencies.get(
          `${dependencyConflict.namespace}/${dependencyConflict.skillId}`,
        )!;
        findings.push({
          type: "dependency_conflict",
          severity: "material",
          subjects,
          description: `The subjects depend on the same Skill id at different exact content (${other.contentHash} versus ${dependencyConflict.contentHash}).`,
          evidenceRefs: [],
          confidence: "static",
        });
      }
    }
  }
  return findings;
}

function alternatingPair(
  observation: NormalizedObservation,
): { readonly first: SkillRef; readonly second: SkillRef } | null {
  if (observation.sequence.length < 4 || observation.subjects.length !== 2) {
    return null;
  }
  const first = observation.sequence[0]!.ref;
  const second = observation.sequence[1]!.ref;
  if (skillRefKey(first) === skillRefKey(second)) {
    return null;
  }
  for (const [index, entry] of observation.sequence.entries()) {
    const expected = index % 2 === 0 ? first : second;
    if (skillRefKey(entry.ref) !== skillRefKey(expected)) {
      return null;
    }
  }
  const subjectKeys = new Set(observation.subjects.map(skillRefKey));
  return subjectKeys.has(skillRefKey(first)) &&
    subjectKeys.has(skillRefKey(second))
    ? { first, second }
    : null;
}

function observationIsEligible(observation: NormalizedObservation): boolean {
  const hasIdentity =
    observation.goalRef !== undefined || observation.scenarioRef !== undefined;
  const hasEnvironment = observation.environmentRevision !== undefined;
  const hasGameVersion = observation.gameVersion !== undefined;
  const hasEvidence = observation.evidenceRefs.length > 0;
  return hasIdentity && hasEnvironment && hasGameVersion && hasEvidence;
}

function observationFindings(
  observation: NormalizedObservation,
): {
  readonly findings: readonly Finding[];
  readonly incomplete: boolean;
} {
  const type = OBSERVED_SIGNAL_TYPES[observation.signal];
  if (type === undefined) {
    // Selection overlap, no-effect invocation and version regression are
    // evidence facts, not conflict findings on their own.
    return { findings: [], incomplete: false };
  }
  const subjects = [...observation.subjects];
  const baseEligible = observation.subjects.length >= 2 && observationIsEligible(observation);
  const signalEligible =
    observation.signal !== "execution_oscillation" ||
    alternatingPair(observation) !== null;
  if (baseEligible && signalEligible) {
    return {
      findings: [
        {
          type,
          severity: "material",
          subjects,
          description: observation.description,
          evidenceRefs: [...observation.evidenceRefs],
          confidence: "observed",
        },
      ],
      incomplete: false,
    };
  }
  return {
    findings: [
      {
        type,
        severity: "informational",
        subjects,
        description: `${observation.description} (insufficient provenance for an observed conflict finding)`,
        evidenceRefs: [...observation.evidenceRefs],
        confidence: "unknown",
      },
    ],
    incomplete: true,
  };
}

function suggestionFacts(
  findings: readonly Finding[],
): readonly SkillResolutionSuggestion[] {
  const kinds = new Map<
    ConflictResolutionKind,
    { readonly types: Set<ConflictType> }
  >();
  for (const finding of findings) {
    if (finding.confidence === "unknown") {
      continue;
    }
    for (const kind of RESOLUTION_FACTS[finding.type]) {
      const current = kinds.get(kind) ?? { types: new Set<ConflictType>() };
      current.types.add(finding.type);
      kinds.set(kind, current);
    }
  }
  if (kinds.size === 0) {
    return [
      {
        kind: "no_change",
        rationale:
          "No material conflict fact was established; no change is forced.",
        findingTypes: [],
      },
    ];
  }
  return SUGGESTION_ORDER.filter((kind) => kinds.has(kind)).map((kind) => {
    const types = [...(kinds.get(kind)?.types ?? [])].sort();
    return {
      kind,
      rationale: `Suggested by ${types.join(", ")} findings; L7 must choose the resolution.`,
      findingTypes: types,
    };
  });
}

function reportIdOf(
  subjects: readonly SkillRef[],
  scope: SkillConflictReport["scope"],
  findings: readonly Finding[],
  signals: readonly SkillInteractionSignal[],
  contexts: readonly SkillInteractionContext[],
  evidenceRefs: readonly string[],
  completeness: SkillConflictReport["completeness"],
): string {
  const canonical = canonicalizeJson(
    {
      subjects,
      scope,
      findings,
      signals,
      contexts,
      evidenceRefs,
      completeness,
    },
    "conflictReport",
  );
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

export async function analyzeSkillConflicts(
  reader: SkillBehaviorReader,
  input: SkillConflictAnalysisInput,
): Promise<SkillConflictAnalysis> {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  assertKnownKeys(
    input as unknown as Record<string, unknown>,
    [
      "subjects",
      "declared",
      "interactions",
      "scenarioRef",
      "environmentRevision",
      "gameVersion",
      "limits",
    ],
    "input",
  );
  const limits = resolveEvolutionLimits(input.limits);
  const subjects = readExactRefs(input.subjects, "subjects", limits.maxSubjects);
  if (subjects.length < 2) {
    throw invalidInput(
      "subjects",
      "conflict analysis requires at least two exact SkillRefs",
    );
  }
  const namespace = assertSingleNamespace(subjects);
  const gameVersion = readGameVersion(input.gameVersion, "input.gameVersion");
  const scenarioRef = readOptionalText(
    input.scenarioRef,
    "input.scenarioRef",
    limits.maxTextLength,
  );
  const environmentRevision = readOptionalText(
    input.environmentRevision,
    "input.environmentRevision",
    limits.maxTextLength,
  );
  const profiles = await readSkillBehaviorProfiles(reader, {
    refs: subjects,
    ...(input.declared === undefined ? {} : { declared: input.declared }),
    limits,
  });

  const observations = readArray(input.interactions ?? [], "interactions").map(
    (entry, index) => readObservation(entry, index, limits),
  );
  if (observations.length > limits.maxInteractions) {
    throw invalidInput("interactions", "exceeds the interaction limit");
  }
  const subjectKeys = new Set(subjects.map(skillRefKey));
  for (const observation of observations) {
    if (missingSubjectKey(observation.subjects, subjectKeys) !== null) {
      throw invalidInput(
        "interactions",
        "references a SkillRef that is not one of the selected subjects",
      );
    }
    if (observation.executionIds.length === 0) {
      throw invalidInput(
        "interactions",
        "must carry at least one execution identity",
      );
    }
    if (
      gameVersion !== undefined &&
      observation.gameVersion !== undefined &&
      (observation.gameVersion.scheme !== gameVersion.scheme ||
        observation.gameVersion.value !== gameVersion.value)
    ) {
      throw invalidInput(
        "interactions",
        "observation gameVersion does not match the analysis scope",
      );
    }
    if (
      environmentRevision !== undefined &&
      observation.environmentRevision !== undefined &&
      observation.environmentRevision !== environmentRevision
    ) {
      throw invalidInput(
        "interactions",
        "observation environmentRevision does not match the analysis scope",
      );
    }
    if (
      scenarioRef !== undefined &&
      observation.scenarioRef !== undefined &&
      observation.scenarioRef !== scenarioRef
    ) {
      throw invalidInput(
        "interactions",
        "observation scenarioRef does not match the analysis scope",
      );
    }
    const executionIds = new Set(observation.executionIds);
    const observationSubjectKeys = new Set(
      observation.subjects.map(skillRefKey),
    );
    for (const entry of observation.sequence) {
      if (!executionIds.has(entry.executionId)) {
        throw invalidInput(
          "interactions",
          "sequence references an execution id outside observation.executionIds",
        );
      }
      if (!observationSubjectKeys.has(skillRefKey(entry.ref))) {
        throw invalidInput(
          "interactions",
          "sequence references a SkillRef outside observation.subjects",
        );
      }
    }
  }

  const distinct = <T>(
    values: readonly (T | undefined)[],
    keyOf: (value: T) => string,
  ): readonly T[] => {
    const seen = new Set<string>();
    const result: T[] = [];
    for (const value of values) {
      if (value === undefined) {
        continue;
      }
      const key = keyOf(value);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(value);
      }
    }
    return result;
  };
  const rawGoalRefs = observations.map((observation) => observation.goalRef);
  const rawScenarioRefs = observations.map(
    (observation) => observation.scenarioRef,
  );
  const rawGameVersions = observations.map(
    (observation) => observation.gameVersion,
  );
  const rawEnvironmentRevisions = observations.map(
    (observation) => observation.environmentRevision,
  );
  const goalRefs = distinct(rawGoalRefs, (value) => value);
  const scenarioRefs = distinct(rawScenarioRefs, (value) => value);
  const gameVersions = distinct(rawGameVersions, (value) =>
    JSON.stringify([value.scheme, value.value]),
  );
  const environmentRevisions = distinct(
    rawEnvironmentRevisions,
    (value) => value,
  );
  if (
    goalRefs.length > 1 ||
    scenarioRefs.length > 1 ||
    gameVersions.length > 1 ||
    environmentRevisions.length > 1
  ) {
    throw invalidInput(
      "interactions",
      "observations span different goals or environments; analyze each context separately",
    );
  }
  const assertNoPartialContext = (
    name: string,
    values: readonly unknown[],
    globalValue: unknown,
  ): void => {
    if (
      values.length > 0 &&
      values.some((value) => value === undefined) &&
      values.some((value) => value !== undefined) &&
      globalValue === undefined
    ) {
      throw invalidInput(
        "interactions",
        `observations mix known and unknown ${name}; provide an explicit analysis scope or complete context`,
      );
    }
  };
  assertNoPartialContext("goalRef", rawGoalRefs, undefined);
  assertNoPartialContext("scenarioRef", rawScenarioRefs, scenarioRef);
  assertNoPartialContext("gameVersion", rawGameVersions, gameVersion);
  assertNoPartialContext(
    "environmentRevision",
    rawEnvironmentRevisions,
    environmentRevision,
  );
  const derivedGameVersion = gameVersions[0] ?? gameVersion;
  const derivedEnvironmentRevision =
    environmentRevisions[0] ?? environmentRevision;
  const derivedScenarioRef = scenarioRefs[0] ?? scenarioRef;
  const contexts: SkillInteractionContext[] = observations.map(
    (observation) => ({
      signal: observation.signal,
      subjects: [...observation.subjects],
      ...(observation.goalRef === undefined
        ? {}
        : { goalRef: observation.goalRef }),
      ...(observation.scenarioRef === undefined
        ? {}
        : { scenarioRef: observation.scenarioRef }),
      ...(observation.environmentRevision === undefined
        ? {}
        : { environmentRevision: observation.environmentRevision }),
      ...(observation.gameVersion === undefined
        ? {}
        : { gameVersion: observation.gameVersion }),
      executionIds: [...observation.executionIds],
      sequence: observation.sequence.map((entry) => ({ ...entry })),
      evidenceRefs: [...observation.evidenceRefs],
    }),
  );

  const findings: Finding[] = [...staticFindings(profiles)];
  let incomplete = profiles.some((profile) => profile.completeness === "partial");
  for (const observation of observations) {
    const analyzed = observationFindings(observation);
    findings.push(...analyzed.findings);
    incomplete = incomplete || analyzed.incomplete;
  }
  if (findings.length > limits.maxFindings) {
    throw invalidInput("findings", "exceed the finding limit");
  }

  const scope = {
    namespace,
    ...(derivedGameVersion === undefined
      ? {}
      : { gameVersion: derivedGameVersion }),
    ...(derivedEnvironmentRevision === undefined
      ? {}
      : { environmentRevision: derivedEnvironmentRevision }),
    ...(derivedScenarioRef === undefined
      ? {}
      : { scenarioRef: derivedScenarioRef }),
  };
  const evidenceRefs = [
    ...new Set(observations.flatMap((observation) => observation.evidenceRefs)),
  ];
  if (evidenceRefs.length > limits.maxEvidenceRefs) {
    throw invalidInput("evidenceRefs", "exceed the evidence limit");
  }
  const completeness: SkillConflictReport["completeness"] = incomplete
    ? "partial"
    : "complete";
  const signals = [
    ...new Set(observations.map((observation) => observation.signal)),
  ];
  const report: SkillConflictReport = {
    reportId: reportIdOf(
      subjects,
      scope,
      findings,
      signals,
      contexts,
      evidenceRefs,
      completeness,
    ),
    subjects,
    scope,
    findings,
    evidenceRefs,
    completeness,
    signals,
    contexts,
  };

  return deepFreeze({
    report,
    profiles,
    suggestions: suggestionFacts(findings),
  });
}


/**
 * Derive the regression scenarios a merged candidate must cover. This is a
 * plan, not evidence: real trials must still be explicitly requested and
 * recorded against the merged exact content.
 */
export function buildConflictRegressionScenarios(
  report: SkillConflictReport,
): readonly ConflictRegressionScenario[] {
  const scenarios: ConflictRegressionScenario[] = [];
  const seen = new Set<string>();
  const push = (scenario: ConflictRegressionScenario): void => {
    if (scenarios.length >= 64 || seen.has(scenario.id)) {
      return;
    }
    seen.add(scenario.id);
    scenarios.push(scenario);
  };
  for (const [index, finding] of report.findings.entries()) {
    if (finding.subjects.length < 2) {
      continue;
    }
    const first = finding.subjects[0]!;
    const second = finding.subjects[1]!;
    const prefix = `${report.reportId}:${index}`;
    push({
      id: `${prefix}:first-only`,
      subjects: [first],
      description: `${finding.type}: only the first subject's original scenario applies`,
      expectation: "should_apply",
    });
    push({
      id: `${prefix}:second-only`,
      subjects: [second],
      description: `${finding.type}: only the second subject's original scenario applies`,
      expectation: "should_apply",
    });
    push({
      id: `${prefix}:overlap`,
      subjects: [first, second],
      description: `${finding.type}: both original subjects apply and previously conflicted`,
      expectation: "should_defer_to_agent",
    });
    push({
      id: `${prefix}:neither`,
      subjects: [],
      description: `${finding.type}: neither original subject applies`,
      expectation: "should_not_apply",
    });
    push({
      id: `${prefix}:permission-denied`,
      subjects: [first, second],
      description: `${finding.type}: required grant or budget is denied`,
      expectation: "should_defer_to_agent",
    });
    push({
      id: `${prefix}:unknown`,
      subjects: [first, second],
      description: `${finding.type}: preconditions or evidence are unknown`,
      expectation: "unknown",
    });
  }
  return deepFreeze(scenarios);
}
