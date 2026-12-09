/**
 * L6.5 evidence mapping.
 *
 * Trial outcomes are derived from trusted execution facts, never from an Agent
 * statement. Validation evidence is recorded only for one exact content hash;
 * unavailable or unknown results are returned as diagnostics and never stored
 * as passed/failed.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { canonicalizeJson } from "@ludensagent/capabilities/registry/content-hash";
import type {
  TrialEvidence,
  TrialExecutionFact,
  TrialVerification,
  ValidationEvidenceResult,
} from "@ludensagent/capabilities/evolution/types";
import type { SkillDataSchema } from "@ludensagent/capabilities/validation/contracts";
import {
  readContractDefinition,
  validateDataValue,
} from "@ludensagent/capabilities/validation/contracts";
import type {
  RegistryContext,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";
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
  validateSkillRef,
} from "@ludensagent/capabilities/registry/identity";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";
import type { SkillValidationDiagnostic } from "@ludensagent/capabilities/validation/diagnostics";
import type { SkillValidationOutcome } from "@ludensagent/capabilities/validation/validator";

const EXECUTION_STATUSES = [
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;

const COMPLETENESS = ["complete", "partial", "unknown"] as const;
const MAX_EVIDENCE_REFS = 32;
const MAX_DIAGNOSTICS = 32;
const MAX_DIAGNOSTIC_CHARS = 240;

export interface SkillValidationSeam {
  validate(ref: SkillRef): Promise<SkillValidationOutcome>;
}

export interface ValidateCandidateRequest {
  readonly ref: SkillRef;
  readonly mutationId: string;
  readonly expectedRevision: number;
}

function readFact(value: unknown): TrialExecutionFact {
  const object = readPlainObject(value, "fact");
  assertKnownKeys(
    object,
    [
      "executionId",
      "root",
      "status",
      "completeness",
      "output",
      "evidenceRefs",
      "gameVersion",
      "environmentRevision",
      "errorCode",
      "callStatuses",
      "verifyPassed",
    ],
    "fact",
  );
  if (
    typeof object.status !== "string" ||
    !EXECUTION_STATUSES.includes(object.status as (typeof EXECUTION_STATUSES)[number])
  ) {
    throw invalidInput("fact.status", "is not a supported execution status");
  }
  if (
    typeof object.completeness !== "string" ||
    !COMPLETENESS.includes(
      object.completeness as (typeof COMPLETENESS)[number],
    )
  ) {
    throw invalidInput("fact.completeness", "is not a supported completeness");
  }
  if (
    object.verifyPassed !== undefined &&
    typeof object.verifyPassed !== "boolean"
  ) {
    throw invalidInput("fact.verifyPassed", "must be a boolean");
  }
  const gameVersion = readPlainObject(object.gameVersion, "fact.gameVersion");
  assertKnownKeys(gameVersion, ["scheme", "value"], "fact.gameVersion");
  const evidenceRefs = readArray(object.evidenceRefs, "fact.evidenceRefs");
  if (evidenceRefs.length > MAX_EVIDENCE_REFS) {
    throw invalidInput("fact.evidenceRefs", "has too many entries");
  }
  const callStatuses = readArray(object.callStatuses, "fact.callStatuses").map(
    (entry, index) =>
      readNonEmptyString(entry, `fact.callStatuses[${index}]`),
  );
  return {
    ...(object.verifyPassed === undefined
      ? {}
      : { verifyPassed: object.verifyPassed }),
    executionId: readNonEmptyString(object.executionId, "fact.executionId"),
    root: validateSkillRef(object.root, "fact.root"),
    status: object.status as TrialExecutionFact["status"],
    completeness: object.completeness as TrialExecutionFact["completeness"],
    ...(object.output === undefined ? {} : { output: object.output }),
    evidenceRefs: evidenceRefs.map((entry, index) =>
      readNonEmptyString(entry, `fact.evidenceRefs[${index}]`),
    ),
    gameVersion: {
      scheme: readNonEmptyString(gameVersion.scheme, "fact.gameVersion.scheme"),
      value: readNonEmptyString(gameVersion.value, "fact.gameVersion.value"),
    },
    environmentRevision:
      object.environmentRevision === null
        ? null
        : readNonEmptyString(
            object.environmentRevision,
            "fact.environmentRevision",
          ),
    ...(object.errorCode === undefined
      ? {}
      : {
          errorCode: readNonEmptyString(object.errorCode, "fact.errorCode"),
        }),
    callStatuses,
  };
}

function readVerification(
  value: unknown,
): TrialVerification | null {
  if (value === null || value === undefined) {
    return null;
  }
  const object = readPlainObject(value, "verification");
  assertKnownKeys(
    object,
    ["outputSchema", "requiredOutputKeys", "expectedLiterals"],
    "verification",
  );
  const expectedLiteralsObject = readPlainObject(
    object.expectedLiterals,
    "verification.expectedLiterals",
  );
  const requiredOutputKeys = readArray(
    object.requiredOutputKeys,
    "verification.requiredOutputKeys",
  );
  if (requiredOutputKeys.length > 64) {
    throw invalidInput(
      "verification.requiredOutputKeys",
      "has too many entries",
    );
  }
  const seen = new Set<string>();
  const keys = requiredOutputKeys.map((entry, index) => {
    const key = readNonEmptyString(
      entry,
      `verification.requiredOutputKeys[${index}]`,
    );
    if (seen.has(key)) {
      throw invalidInput(
        `verification.requiredOutputKeys[${index}]`,
        "duplicates an earlier key",
      );
    }
    seen.add(key);
    return key;
  });
  let outputSchema: SkillDataSchema;
  try {
    outputSchema = readContractDefinition(
      {
        ref: { id: "ludens.trial.verify", version: "1" },
        input: { type: "object", fields: {}, additional: true },
        output: object.outputSchema,
      },
      { id: "ludens.trial.verify", version: "1" },
    ).output;
  } catch (error) {
    if (error instanceof SkillValidationFailure) {
      throw invalidInput(
        "verification.outputSchema",
        "is not a supported contract schema",
      );
    }
    throw error;
  }
  for (const [key, value] of Object.entries(expectedLiteralsObject)) {
    try {
      canonicalizeJson(value, `verification.expectedLiterals.${key}`);
    } catch {
      throw invalidInput(
        `verification.expectedLiterals.${key}`,
        "must be canonical JSON data",
      );
    }
  }
  return {
    outputSchema,
    requiredOutputKeys: keys,
    expectedLiterals: expectedLiteralsObject,
  };
}

function evidence(
  outcome: TrialEvidence["outcome"],
  fact: TrialExecutionFact,
  blockers: readonly string[],
): TrialEvidence {
  return deepFreeze({
    outcome,
    environment: {
      gameVersion: fact.gameVersion,
      environmentRevision: fact.environmentRevision,
    },
    evidenceRefs: [...fact.evidenceRefs],
    blockers,
    completeness:
      fact.completeness === "complete" && blockers.length === 0
        ? "complete"
        : "partial",
  });
}

export function mapTrialEvidence(
  factValue: unknown,
  verificationValue: unknown,
): TrialEvidence {
  const fact = readFact(factValue);
  const verification = readVerification(verificationValue);

  if (fact.status === "queued" || fact.status === "running") {
    return evidence("inconclusive", fact, ["execution_not_terminal"]);
  }
  if (fact.completeness !== "complete") {
    return evidence("inconclusive", fact, ["report_incomplete"]);
  }
  if (fact.status === "cancelled") {
    return evidence("inconclusive", fact, ["execution_cancelled"]);
  }
  if (fact.status === "unknown") {
    return evidence("inconclusive", fact, ["execution_unknown"]);
  }
  if (fact.evidenceRefs.length === 0) {
    return evidence("inconclusive", fact, ["evidence_missing"]);
  }
  if (fact.callStatuses.some((status) => status === "unknown")) {
    return evidence("inconclusive", fact, ["call_status_unknown"]);
  }
  if (fact.callStatuses.some((status) => status === "cancelled")) {
    return evidence("inconclusive", fact, ["call_cancelled"]);
  }
  if (
    fact.callStatuses.some(
      (status) => status === "rejected" || status === "failed",
    )
  ) {
    return evidence("failed", fact, ["call_rejected"]);
  }
  if (fact.status === "failed") {
    return evidence("failed", fact, ["execution_failed"]);
  }
  if (verification === null) {
    return evidence("inconclusive", fact, ["verify_contract_unavailable"]);
  }
  if (fact.output === undefined) {
    return evidence("failed", fact, ["output_missing"]);
  }
  try {
    validateDataValue(verification.outputSchema, fact.output, "output");
  } catch (error) {
    if (error instanceof SkillValidationFailure) {
      return evidence("failed", fact, ["output_contract_mismatch"]);
    }
    return evidence("inconclusive", fact, ["verify_contract_unavailable"]);
  }
  if (fact.verifyPassed === false)
    return evidence("failed", fact, ["verification_failed"]);
  if (
    fact.verifyPassed &&
    verification.requiredOutputKeys.length === 0 &&
    Object.keys(verification.expectedLiterals).length === 0
  ) {
    return evidence("observed", fact, []);
  }
  if (!isPlainObject(fact.output)) {
    return evidence("failed", fact, ["output_contract_mismatch"]);
  }
  const output = fact.output as Record<string, unknown>;
  if (verification.requiredOutputKeys.length > 0) {
    const missing = verification.requiredOutputKeys.find(
      (key) => !Object.hasOwn(output, key),
    );
    if (missing !== undefined) {
      return evidence("failed", fact, [`output_key_missing:${missing}`]);
    }
  }
  const expectedEntries = Object.entries(verification.expectedLiterals);
  if (expectedEntries.length === 0 && !fact.verifyPassed) {
    return evidence("inconclusive", fact, [
      "identity_bound_expectation_missing",
    ]);
  }
  for (const [key, expected] of expectedEntries) {
    if (
      !Object.hasOwn(output, key) ||
      canonicalizeJson(output[key], `output.${key}`) !==
        canonicalizeJson(expected, `expected.${key}`)
    ) {
      return evidence("failed", fact, [`output_value_mismatch:${key}`]);
    }
  }
  return evidence("observed", fact, []);
}

function diagnosticText(diagnostic: SkillValidationDiagnostic): string {
  return `${diagnostic.code}:${diagnostic.path}:${diagnostic.message}`.slice(
    0,
    MAX_DIAGNOSTIC_CHARS,
  );
}

function diagnosticsOf(
  diagnostics: readonly SkillValidationDiagnostic[],
): readonly string[] {
  return diagnostics.slice(0, MAX_DIAGNOSTICS).map(diagnosticText);
}

function assertOutcomeMatchesRef(
  outcome: SkillValidationOutcome,
  ref: SkillRef,
): void {
  const hash = outcome.contentHash;
  const conclusive =
    outcome.status === "valid" || outcome.status === "invalid";
  if (
    (conclusive && hash !== ref.contentHash) ||
    (!conclusive && hash !== undefined && hash !== ref.contentHash)
  ) {
    throw new RegistryError(
      "evidence_mismatch",
      "validation evidence is bound to a different content hash",
      { objectType: "definition", objectId: `${ref.namespace}/${ref.skillId}@${ref.version}` },
    );
  }
  const root = outcome.root;
  if (
    root !== null &&
    (root.namespace !== ref.namespace ||
      root.skillId !== ref.skillId ||
      root.version !== ref.version)
  ) {
    throw new RegistryError(
      "evidence_mismatch",
      "validation evidence is bound to a different exact SkillRef",
      { objectType: "definition", objectId: `${ref.namespace}/${ref.skillId}@${ref.version}` },
    );
  }
}

export async function recordCandidateValidation(
  registry: SkillRegistry,
  validator: SkillValidationSeam,
  request: ValidateCandidateRequest,
  context: RegistryContext,
): Promise<ValidationEvidenceResult> {
  if (!isPlainObject(request)) {
    throw invalidInput("request", "must be a plain object");
  }
  const ref = validateSkillRef(request.ref, "request.ref");
  const outcome = await validator.validate(ref);
  assertOutcomeMatchesRef(outcome, ref);
  const diagnostics = diagnosticsOf(outcome.diagnostics);

  if (outcome.status === "valid" || outcome.status === "invalid") {
    const status = outcome.status === "valid" ? "passed" : "failed";
    const recorded = await registry.recordValidation(
      {
        ref,
        validatorId: outcome.validatorId,
        validatorVersion: outcome.validatorVersion,
        status,
        diagnostics,
        mutationId: request.mutationId,
        expectedRevision: request.expectedRevision,
      },
      context,
    );
    return deepFreeze({
      recorded: true,
      status,
      recordId: recorded.recordIds[0] ?? null,
      validatorId: outcome.validatorId,
      validatorVersion: outcome.validatorVersion,
      contentHash: ref.contentHash,
      diagnostics,
    });
  }

  return deepFreeze({
    recorded: false,
    status: outcome.status,
    recordId: null,
    validatorId: outcome.validatorId,
    validatorVersion: outcome.validatorVersion,
    contentHash: outcome.contentHash ?? null,
    diagnostics,
  });
}
