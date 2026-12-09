/**
 * Exact Skill behavior projection for L6.5 analysis.
 *
 * The projection is derived from one exact Skill definition and its IR. Any
 * caller-declared applicability/trigger/constraint text is copied verbatim
 * with source `declared`; it is never treated as an observed fact and never
 * participates in content identity.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  type DeclaredConstraint,
  type DeclaredSkillBehavior,
  type DeclaredBehaviorEntry,
  type SkillBehaviorProfile,
  type SkillEvolutionLimits,
  type SkillIrSummary,
} from "@ludensagent/capabilities/evolution/types";
import {
  resolveEvolutionLimits,
  type ResolvedEvolutionLimits,
} from "@ludensagent/capabilities/evolution/limits";
import { readExactRefs } from "@ludensagent/capabilities/evolution/subjects";
import { irFactsOfDefinition } from "@ludensagent/capabilities/evolution/ir-facts";
import {
  detectDerivedArtifactFormat,
  parseSkillJs,
} from "@ludensagent/capabilities/js/parser";
import { SKILL_JS_FORMAT } from "@ludensagent/capabilities/js/types";
import type { ExactSkillView } from "@ludensagent/capabilities/registry";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import {
  RegistryError,
  invalidInput,
} from "@ludensagent/capabilities/registry/errors";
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

const DECLARED_FIELDS = [
  "applicability",
  "exclusions",
  "triggers",
  "preconditions",
  "constraints",
  "verifyNotes",
  "failureSemantics",
  "recoveryBoundary",
] as const;

const CONSTRAINT_FIELDS = ["key", "value", "hardness"] as const;

type SkillBehaviorView = ExactSkillView & { readonly outputSchema?: SkillDataSchema };

export interface SkillBehaviorReader {
  getExact(ref: SkillRef): Promise<SkillBehaviorView>;
}

export interface CandidateProfileEvidence {
  readonly candidateRevision: number;
  readonly validationRecordIds?: readonly string[];
  readonly trialRecordIds?: readonly string[];
}

export interface BuildSkillBehaviorProfileInput {
  readonly view: SkillBehaviorView;
  readonly ref: SkillRef;
  readonly declared?: DeclaredSkillBehavior;
  readonly candidateEvidence?: CandidateProfileEvidence;
  readonly limits?: SkillEvolutionLimits;
}

export interface CandidateEvidenceEntry {
  readonly ref: SkillRef;
  readonly evidence: CandidateProfileEvidence;
}

export interface ReadSkillBehaviorProfilesInput {
  readonly refs: readonly SkillRef[];
  readonly declared?: readonly DeclaredBehaviorEntry[];
  readonly candidateEvidence?: readonly CandidateEvidenceEntry[];
  readonly limits?: SkillEvolutionLimits;
}

function readTextList(
  value: unknown,
  path: string,
  limits: ResolvedEvolutionLimits,
): readonly string[] {
  const entries = readArray(value, path);
  if (entries.length > limits.maxDeclaredEntries) {
    throw invalidInput(path, "has too many entries");
  }
  const seen = new Set<string>();
  const result = entries.map((entry, index) => {
    const text = readNonEmptyString(entry, `${path}[${index}]`);
    if (text.trim().length === 0) {
      throw invalidInput(`${path}[${index}]`, "must not be blank");
    }
    if (text.length > limits.maxTextLength) {
      throw invalidInput(
        `${path}[${index}]`,
        "exceeds the declared text length limit",
      );
    }
    if (seen.has(text)) {
      throw invalidInput(`${path}[${index}]`, "duplicates an earlier entry");
    }
    seen.add(text);
    return text;
  });
  return result;
}

function readConstraints(
  value: unknown,
  path: string,
  limits: ResolvedEvolutionLimits,
): readonly DeclaredConstraint[] {
  const entries = readArray(value, path);
  if (entries.length > limits.maxDeclaredEntries) {
    throw invalidInput(path, "has too many entries");
  }
  const keys = new Set<string>();
  return entries.map((entry, index) => {
    const object = readPlainObject(entry, `${path}[${index}]`);
    assertKnownKeys(object, CONSTRAINT_FIELDS, `${path}[${index}]`);
    const key = readNonEmptyString(object.key, `${path}[${index}].key`);
    if (key.length > limits.maxTextLength) {
      throw invalidInput(
        `${path}[${index}].key`,
        "exceeds the declared text length limit",
      );
    }
    if (keys.has(key)) {
      throw invalidInput(`${path}[${index}].key`, "duplicates an earlier key");
    }
    keys.add(key);
    const constraintValue = readNonEmptyString(
      object.value,
      `${path}[${index}].value`,
    );
    if (constraintValue.length > limits.maxTextLength) {
      throw invalidInput(
        `${path}[${index}].value`,
        "exceeds the declared text length limit",
      );
    }
    if (object.hardness !== "hard" && object.hardness !== "preference") {
      throw invalidInput(
        `${path}[${index}].hardness`,
        'must be "hard" or "preference"',
      );
    }
    return {
      key,
      value: constraintValue,
      hardness: object.hardness,
    };
  });
}

function normalizeDeclared(
  value: DeclaredSkillBehavior | undefined,
  limits: ResolvedEvolutionLimits,
): DeclaredSkillBehavior {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw invalidInput("declared", "must be a plain object");
  }
  assertKnownKeys(value, DECLARED_FIELDS, "declared");
  return {
    ...(value.applicability === undefined
      ? {}
      : {
          applicability: readTextList(
            value.applicability,
            "declared.applicability",
            limits,
          ),
        }),
    ...(value.exclusions === undefined
      ? {}
      : {
          exclusions: readTextList(
            value.exclusions,
            "declared.exclusions",
            limits,
          ),
        }),
    ...(value.triggers === undefined
      ? {}
      : {
          triggers: readTextList(
            value.triggers,
            "declared.triggers",
            limits,
          ),
        }),
    ...(value.preconditions === undefined
      ? {}
      : {
          preconditions: readTextList(
            value.preconditions,
            "declared.preconditions",
            limits,
          ),
        }),
    ...(value.constraints === undefined
      ? {}
      : {
          constraints: readConstraints(
            value.constraints,
            "declared.constraints",
            limits,
          ),
        }),
    ...(value.verifyNotes === undefined
      ? {}
      : {
          verifyNotes: readTextList(
            value.verifyNotes,
            "declared.verifyNotes",
            limits,
          ),
        }),
    ...(value.failureSemantics === undefined
      ? {}
      : {
          failureSemantics: readTextList(
            value.failureSemantics,
            "declared.failureSemantics",
            limits,
          ),
        }),
    ...(value.recoveryBoundary === undefined
      ? {}
      : {
          recoveryBoundary: readTextList(
            value.recoveryBoundary,
            "declared.recoveryBoundary",
            limits,
          ),
        }),
  };
}

function readCandidateEvidence(
  value: unknown,
  path: string,
  limits: ResolvedEvolutionLimits,
): CandidateProfileEvidence {
  const object = readPlainObject(value, path);
  assertKnownKeys(
    object,
    ["candidateRevision", "validationRecordIds", "trialRecordIds"],
    path,
  );
  if (
    typeof object.candidateRevision !== "number" ||
    !Number.isInteger(object.candidateRevision) ||
    object.candidateRevision < 1
  ) {
    throw invalidInput(
      `${path}.candidateRevision`,
      "must be a positive integer",
    );
  }
  return {
    candidateRevision: object.candidateRevision,
    validationRecordIds: readTextList(
      object.validationRecordIds ?? [],
      `${path}.validationRecordIds`,
      limits,
    ),
    trialRecordIds: readTextList(
      object.trialRecordIds ?? [],
      `${path}.trialRecordIds`,
      limits,
    ),
  };
}

function textFact(
  values: readonly string[] | undefined,
): SkillBehaviorProfile["applicability"] {
  return values === undefined
    ? { values: [], source: "unknown" }
    : { values: [...values], source: "declared" };
}

function constraintFact(
  values: readonly DeclaredConstraint[] | undefined,
): SkillBehaviorProfile["constraints"] {
  return values === undefined
    ? { values: [], source: "unknown" }
    : { values: values.map((entry) => ({ ...entry })), source: "declared" };
}

function assertExactProfileRef(view: ExactSkillView, ref: SkillRef): void {
  const definition = view.definition;
  if (
    definition.namespace !== ref.namespace ||
    definition.skillId !== ref.skillId ||
    definition.version !== ref.version ||
    definition.contentHash !== ref.contentHash
  ) {
    throw new RegistryError(
      "evidence_mismatch",
      "the exact SkillRef does not match the definition content",
      { objectType: "definition", objectId: skillRefKey(ref), field: "ref" },
    );
  }
}

export function buildSkillBehaviorProfile(
  input: BuildSkillBehaviorProfileInput,
): SkillBehaviorProfile {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  const limits = resolveEvolutionLimits(input.limits);
  const ref = validateSkillRef(input.ref, "ref");
  assertExactProfileRef(input.view, ref);
  const declared = normalizeDeclared(input.declared, limits);
  const definition = input.view.definition;
  const irFacts = irFactsOfDefinition(definition);
  const ir = irFacts?.summary ?? null;
  const jsParsed =
    definition.execution.type === "derived" &&
    detectDerivedArtifactFormat(definition.execution.artifact.content) ===
      SKILL_JS_FORMAT
      ? parseSkillJs(definition.execution.artifact.content)
      : null;
  const isDefaultDerivedContract =
    definition.outputContract.id === "ludens.core/derived";
  const contractOutputSchema = isDefaultDerivedContract
    ? undefined
    : input.view.outputSchema;
  const effectiveOutputSchema =
    definition.kind === "base"
      ? input.view.outputSchema
      : jsParsed?.ok
        ? (jsParsed.document.outputSchema ?? contractOutputSchema)
        : irFacts !== null
          ? contractOutputSchema
          : undefined;
  const outputKeys =
    irFacts !== null
      ? irFacts.outputKeys
      : effectiveOutputSchema?.type === "object"
        ? Object.keys(effectiveOutputSchema.fields).sort()
        : [];
  const candidate =
    input.candidateEvidence === undefined
      ? undefined
      : readCandidateEvidence(
          input.candidateEvidence,
          "candidateEvidence",
          limits,
        );
  const releaseIds = input.view.releases.map((release) => release.releaseId);
  const releaseValidationIds = input.view.releases.flatMap(
    (release) => release.validationRecordIds,
  );
  const releaseTrialIds = input.view.releases.flatMap(
    (release) => release.trialRecordIds,
  );

  return deepFreeze({
    ref,
    contentHash: definition.contentHash,
    kind: definition.kind,
    description: definition.description,
    gameVersionRequirement: definition.gameVersionRequirement,
    inputContract: definition.inputContract,
    outputContract: definition.outputContract,
    dependencyRefs: [...definition.dependencyRefs],
    lineage:
      definition.lineage === null
        ? null
        : {
            relation: definition.lineage.relation,
            sources: [...definition.lineage.sources],
          },
    ir,
    applicability: textFact(declared.applicability),
    exclusions: textFact(declared.exclusions),
    triggers: textFact(declared.triggers),
    preconditions: textFact(declared.preconditions),
    constraints: constraintFact(declared.constraints),
    verify: {
      kind:
        definition.kind === "base"
          ? "base-contract"
          : ir === null
            ? "unavailable"
            : "ir-outputs",
      outputContract: definition.outputContract,
      outputKeys,
      ...(effectiveOutputSchema === undefined
        ? {}
        : { outputSchema: effectiveOutputSchema }),
      hasInterpretableIr: ir !== null && definition.kind === "derived",
      notes: [...(declared.verifyNotes ?? [])],
    },
    failureSemantics: textFact(declared.failureSemantics),
    recoveryBoundary: textFact(declared.recoveryBoundary),
    evidence: {
      candidateRevision: candidate?.candidateRevision ?? null,
      releaseIds,
      defaultReleaseId: input.view.defaultReleaseId,
      validationRecordIds: [
        ...new Set([
          ...releaseValidationIds,
          ...(candidate?.validationRecordIds ?? []),
        ]),
      ],
      trialRecordIds: [
        ...new Set([
          ...releaseTrialIds,
          ...(candidate?.trialRecordIds ?? []),
        ]),
      ],
    },
    completeness:
      definition.kind === "derived" && ir === null ? "partial" : "complete",
  });
}

function declaredByRef(
  entries: readonly DeclaredBehaviorEntry[] | undefined,
  limits: ResolvedEvolutionLimits,
): ReadonlyMap<string, DeclaredSkillBehavior> {
  const result = new Map<string, DeclaredSkillBehavior>();
  for (const [index, entry] of (entries ?? []).entries()) {
    if (!isPlainObject(entry)) {
      throw invalidInput(`declared[${index}]`, "must be a plain object");
    }
    const ref = validateSkillRef(entry.ref, `declared[${index}].ref`);
    const key = skillRefKey(ref);
    if (result.has(key)) {
      throw invalidInput(
        `declared[${index}].ref`,
        "duplicates an earlier declared entry",
      );
    }
    result.set(key, normalizeDeclared(entry.behavior, limits));
  }
  return result;
}

export async function readSkillBehaviorProfiles(
  reader: SkillBehaviorReader,
  input: ReadSkillBehaviorProfilesInput,
): Promise<readonly SkillBehaviorProfile[]> {
  if (!isPlainObject(input)) {
    throw invalidInput("input", "must be a plain object");
  }
  const limits = resolveEvolutionLimits(input.limits);
  const refs = readExactRefs(input.refs, "refs", limits.maxSubjects);
  const declared = declaredByRef(input.declared, limits);
  const subjectKeys = new Set(refs.map(skillRefKey));
  for (const key of declared.keys()) {
    if (!subjectKeys.has(key)) {
      throw invalidInput(
        "declared",
        "contains a ref that is not one of the selected subjects",
      );
    }
  }
  const candidateEvidence = input.candidateEvidence;
  if (candidateEvidence !== undefined && !Array.isArray(candidateEvidence)) {
    throw invalidInput("candidateEvidence", "must be an array");
  }
  const validatedCandidateEvidence = new Map<string, CandidateProfileEvidence>();
  for (const [index, entry] of (candidateEvidence ?? []).entries()) {
    if (!isPlainObject(entry)) {
      throw invalidInput(
        `candidateEvidence[${index}]`,
        "must be a plain object",
      );
    }
    const ref = validateSkillRef(
      entry.ref,
      `candidateEvidence[${index}].ref`,
    );
    const key = skillRefKey(ref);
    if (!subjectKeys.has(key)) {
      throw invalidInput(
        `candidateEvidence[${index}].ref`,
        "is not one of the selected subjects",
      );
    }
    if (validatedCandidateEvidence.has(key)) {
      throw invalidInput(
        `candidateEvidence[${index}].ref`,
        "duplicates an earlier entry",
      );
    }
    validatedCandidateEvidence.set(
      key,
      readCandidateEvidence(
        entry.evidence,
        `candidateEvidence[${index}].evidence`,
        limits,
      ),
    );
  }

  const profiles: SkillBehaviorProfile[] = [];
  for (const ref of refs) {
    const view = await reader.getExact(ref);
    const key = skillRefKey(ref);
    profiles.push(
      buildSkillBehaviorProfile({
        view,
        ref,
        ...(declared.get(key) === undefined
          ? {}
          : { declared: declared.get(key)! }),
        ...(validatedCandidateEvidence.get(key) === undefined
          ? {}
          : { candidateEvidence: validatedCandidateEvidence.get(key)! }),
        limits,
      }),
    );
  }
  return deepFreeze(profiles);
}
