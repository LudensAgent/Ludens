/**
 * L6.5 exact candidate comparison.
 *
 * Comparison reports transparent structural and evidence differences. It never
 * ranks, scores, or selects a candidate, and it refuses to mark subjects
 * quantitatively comparable when game version, environment or evidence
 * conditions differ.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { matchGameVersion } from "@ludensagent/capabilities/contracts";
import { resolveEvolutionLimits } from "@ludensagent/capabilities/evolution/limits";
import {
  readSkillBehaviorProfiles,
  type SkillBehaviorReader,
} from "@ludensagent/capabilities/evolution/profile";
import {
  assertSingleNamespace,
  readExactRefs,
} from "@ludensagent/capabilities/evolution/subjects";
import type {
  CompareSubjectInput,
  SkillComparison,
  SkillComparisonInput,
  SkillComparisonSubject,
  SkillEvidenceReader,
} from "@ludensagent/capabilities/evolution/types";
import type {
  RegistryEvidenceRecord,
  TrialRecord,
  ValidationRecord,
} from "@ludensagent/capabilities/registry";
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

interface LoadedEvidence {
  readonly validations: readonly ValidationRecord[];
  readonly trials: readonly TrialRecord[];
  readonly unverified: readonly string[];
}

function readIdList(
  value: unknown,
  path: string,
  maxEntries: number,
): readonly string[] {
  if (value === undefined) {
    return [];
  }
  const entries = readArray(value, path);
  if (entries.length > maxEntries) {
    throw invalidInput(path, "has too many entries");
  }
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const id = readNonEmptyString(entry, `${path}[${index}]`);
    if (seen.has(id)) {
      throw invalidInput(`${path}[${index}]`, "duplicates an earlier id");
    }
    seen.add(id);
    return id;
  });
}

function readSubjects(
  value: unknown,
  maxSubjects: number,
  maxEvidenceRefs: number,
): readonly CompareSubjectInput[] {
  if (!Array.isArray(value)) {
    throw invalidInput("subjects", "must be an array");
  }
  if (value.length < 2) {
    throw invalidInput("subjects", "must contain at least two exact SkillRefs");
  }
  if (value.length > maxSubjects) {
    throw invalidInput("subjects", "exceeds the subject limit");
  }
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const path = `subjects[${index}]`;
    const object = readPlainObject(entry, path);
    assertKnownKeys(
      object,
      ["ref", "validationRecordIds", "trialRecordIds"],
      path,
    );
    const ref = validateSkillRef(object.ref, `${path}.ref`);
    const key = skillRefKey(ref);
    if (seen.has(key)) {
      throw invalidInput("subjects", "must not contain duplicate exact SkillRefs");
    }
    seen.add(key);
    return {
      ref,
      validationRecordIds: readIdList(
        object.validationRecordIds,
        `${path}.validationRecordIds`,
        maxEvidenceRefs,
      ),
      trialRecordIds: readIdList(
        object.trialRecordIds,
        `${path}.trialRecordIds`,
        maxEvidenceRefs,
      ),
    };
  });
}

async function loadEvidence(
  reader: SkillEvidenceReader,
  subject: SkillRef,
  input: CompareSubjectInput,
): Promise<LoadedEvidence> {
  const validations: ValidationRecord[] = [];
  const trials: TrialRecord[] = [];
  const unverified: string[] = [];

  for (const id of input.validationRecordIds ?? []) {
    const record = await reader.getEvidenceRecord(id);
    if (record === null) {
      unverified.push(`validation_record_missing:${id}`);
      continue;
    }
    if (!("validationId" in record)) {
      unverified.push(`validation_record_kind_mismatch:${id}`);
      continue;
    }
    if (skillRefKey(record.ref) !== skillRefKey(subject)) {
      unverified.push(`validation_record_ref_mismatch:${id}`);
      continue;
    }
    validations.push(record);
  }
  for (const id of input.trialRecordIds ?? []) {
    const record: RegistryEvidenceRecord | null =
      await reader.getEvidenceRecord(id);
    if (record === null) {
      unverified.push(`trial_record_missing:${id}`);
      continue;
    }
    if (!("trialId" in record)) {
      unverified.push(`trial_record_kind_mismatch:${id}`);
      continue;
    }
    if (skillRefKey(record.ref) !== skillRefKey(subject)) {
      unverified.push(`trial_record_ref_mismatch:${id}`);
      continue;
    }
    trials.push(record);
  }
  if (validations.length === 0) {
    unverified.push(`validation_evidence_missing:${subject.contentHash}`);
  }
  if (trials.length === 0) {
    unverified.push(`trial_evidence_missing:${subject.contentHash}`);
  }
  return { validations, trials, unverified };
}

function contractKey(contract: {
  readonly id: string;
  readonly version: string;
}): string {
  return `${contract.id}@${contract.version}`;
}

function validationsFor(loaded: LoadedEvidence): readonly string[] {
  return loaded.validations.map((record) => record.validationId);
}

function trialsFor(loaded: LoadedEvidence): readonly string[] {
  return loaded.trials.map((record) => record.trialId);
}

function refKeys(refs: readonly SkillRef[]): readonly string[] {
  return refs.map(skillRefKey).sort();
}

function evidenceSummary(
  loaded: readonly LoadedEvidence[],
): {
  readonly validations: readonly string[];
  readonly trials: readonly string[];
  readonly environments: readonly string[];
} {
  return {
    validations: loaded.map((entry) =>
      entry.validations
        .map((record) => record.status)
        .sort()
        .join(","),
    ),
    trials: loaded.map((entry) =>
      entry.trials
        .map((record) => record.outcome)
        .sort()
        .join(","),
    ),
    environments: loaded.map((entry) =>
      [
        ...new Set(
          entry.trials.map((record) =>
            JSON.stringify([
              record.environment.gameVersion.scheme,
              record.environment.gameVersion.value,
              record.environment.environmentRevision,
            ]),
          ),
        ),
      ]
        .sort()
        .join("|"),
    ),
  };
}

export async function compareSkills(
  reader: SkillBehaviorReader,
  evidenceReader: SkillEvidenceReader,
  input: SkillComparisonInput,
): Promise<SkillComparison> {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  assertKnownKeys(
    input as unknown as Record<string, unknown>,
    [
      "subjects",
      "declared",
      "gameVersion",
      "environmentRevision",
      "limits",
    ],
    "input",
  );
  const limits = resolveEvolutionLimits(input.limits);
  const gameVersion =
    input.gameVersion === undefined
      ? undefined
      : (() => {
          const object = readPlainObject(input.gameVersion, "input.gameVersion");
          assertKnownKeys(object, ["scheme", "value"], "input.gameVersion");
          return {
            scheme: readNonEmptyString(
              object.scheme,
              "input.gameVersion.scheme",
            ),
            value: readNonEmptyString(object.value, "input.gameVersion.value"),
          };
        })();
  const environmentRevision =
    input.environmentRevision === undefined
      ? undefined
      : readNonEmptyString(
          input.environmentRevision,
          "input.environmentRevision",
        );
  const subjectsInput = readSubjects(
    input.subjects,
    limits.maxSubjects,
    limits.maxEvidenceRefs,
  );
  const refs = subjectsInput.map((entry) => entry.ref);
  assertSingleNamespace(refs);
  const profiles = await readSkillBehaviorProfiles(reader, {
    refs,
    ...(input.declared === undefined ? {} : { declared: input.declared }),
    limits,
  });
  const loaded = await Promise.all(
    subjectsInput.map((entry) => loadEvidence(evidenceReader, entry.ref, entry)),
  );

  const reasons: string[] = [];
  const unverified = [
    ...new Set([
      ...loaded.flatMap((entry) => entry.unverified),
      "usage_comparison_unavailable",
      "trial_goal_comparability_unavailable",
      "trial_input_budget_comparability_unavailable",
      "trial_sample_window_unavailable",
    ]),
  ];
  const schemes = new Set(
    profiles.map((profile) => profile.gameVersionRequirement.scheme),
  );
  if (schemes.size !== 1) {
    reasons.push("subject_game_version_schemes_differ");
  }
  if (gameVersion !== undefined) {
    for (const profile of profiles) {
      const match = matchGameVersion(
        profile.gameVersionRequirement,
        gameVersion,
      );
      if (match.status !== "compatible") {
        reasons.push(
          `subject_not_compatible:${profile.contentHash}:${match.status}`,
        );
      }
    }
  }
  const evidence = evidenceSummary(loaded);
  const trialEnvironments = new Set(evidence.environments);
  if (trialEnvironments.size > 1) {
    reasons.push("trial_environments_differ");
  }
  if (environmentRevision !== undefined) {
    for (const entry of loaded) {
      for (const record of entry.trials) {
        if (
          record.environment.environmentRevision !== null &&
          record.environment.environmentRevision !== environmentRevision
        ) {
          reasons.push(
            `trial_environment_revision_mismatch:${record.trialId}`,
          );
        }
      }
    }
  }
  if (reasons.length === 0 && loaded.some((entry) => entry.trials.length === 0)) {
    reasons.push("trial_evidence_incomplete");
  }

  const differences: {
    dimension: SkillComparison["differences"][number]["dimension"];
    description: string;
  }[] = [];
  const differs = (values: readonly string[]): boolean =>
    new Set(values).size > 1;
  const describe = (label: string, values: readonly string[]): string =>
    `${label}: ${profiles
      .map((profile, index) => `${profile.contentHash}=${values[index]}`)
      .join("; ")}`;

  const identities = profiles.map((profile) => profile.contentHash);
  if (differs(identities)) {
    differences.push({
      dimension: "identity",
      description: describe(
        "exact content hashes differ",
        identities,
      ),
    });
  }
  const scope = profiles.map(
    (profile) => JSON.stringify(profile.gameVersionRequirement),
  );
  if (differs(scope)) {
    differences.push({
      dimension: "scope",
      description: describe("game version requirements differ", scope),
    });
  }
  const contracts = profiles.map(
    (profile) =>
      `${contractKey(profile.inputContract)}->${contractKey(profile.outputContract)}`,
  );
  if (differs(contracts)) {
    differences.push({
      dimension: "contracts",
      description: describe("input/output contracts differ", contracts),
    });
  }
  const procedures = profiles.map((profile) =>
    profile.ir === null
      ? "base-contract"
      : JSON.stringify({
          nodeCount: profile.ir.nodeCount,
          maxDepth: profile.ir.maxDepth,
          callSites: profile.ir.callSites,
          callTargets: profile.ir.callTargets.map(skillRefKey).sort(),
        }),
  );
  if (differs(procedures)) {
    differences.push({
      dimension: "procedure",
      description: describe("IR shape or call targets differ", procedures),
    });
  }
  const dependencies = profiles.map((profile) =>
    refKeys(profile.dependencyRefs).join(","),
  );
  if (differs(dependencies)) {
    differences.push({
      dimension: "dependencies",
      description: describe("runtime dependency sets differ", dependencies),
    });
  }
  const lineages = profiles.map((profile) =>
    profile.lineage === null
      ? "base"
      : `${profile.lineage.relation}:${refKeys(profile.lineage.sources).join(",")}`,
  );
  if (differs(lineages)) {
    differences.push({
      dimension: "lineage",
      description: describe("lineage relations/sources differ", lineages),
    });
  }
  const verifies = profiles.map((profile) =>
    profile.verify.outputKeys.join(","),
  );
  if (differs(verifies)) {
    differences.push({
      dimension: "verify",
      description: describe("root output keys differ", verifies),
    });
  }
  if (differs(evidence.validations)) {
    differences.push({
      dimension: "validation",
      description: describe(
        "validation statuses differ",
        evidence.validations,
      ),
    });
  }
  if (differs(evidence.trials)) {
    differences.push({
      dimension: "trial",
      description: describe("trial outcomes differ", evidence.trials),
    });
  }
  if (differs(evidence.environments)) {
    differences.push({
      dimension: "trial",
      description: describe(
        "trial environment identities differ",
        evidence.environments,
      ),
    });
  }
  const comparisonSubjects: SkillComparisonSubject[] = profiles.map(
    (profile, index) => ({
      ref: profile.ref,
      profile,
      validationRecordIds: validationsFor(loaded[index]!),
      trialRecordIds: trialsFor(loaded[index]!),
    }),
  );

  return deepFreeze({
    subjects: comparisonSubjects,
    comparable: reasons.length === 0,
    reasons,
    differences,
    unverified,
  });
}
