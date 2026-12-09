/**
 * Strict parsers for economic cognition inputs. Unknown fields and unknown
 * semantic states are rejected rather than normalized into a default.
 */

import {
  parseConfidence,
  parseProvenance,
  parseResourceRef,
  parseResourceScope,
} from "@ludensagent/cognitive-resources/contracts/validation";
import {
  assertKnownKeys,
  deepFreeze,
  invalid,
  readBoundedArray,
  readBoundedString,
  readNonNegativeInteger,
  readNonNegativeNumber,
  readOneOf,
  readOptionalString,
  readRecord,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  parseEvidenceArray,
  parseResourceRefArray,
} from "@ludensagent/cognitive-resources/cognition/record-validation";
import { assertLinearRevisionChain } from "@ludensagent/cognitive-resources/cognition/revision-chain";
import { resourceKey } from "@ludensagent/cognitive-resources/cognition/record-validation";
import {
  BEHAVIORAL_TRAIT_STATUSES,
  ECONOMIC_EXPERIENCE_KINDS,
  PERSONAL_PROJECT_CANDIDATE_STATUSES,
  RESOURCE_AMOUNT_SOURCES,
  RESOURCE_COST_FACTOR_KINDS,
  STOCK_POLICY_STATUSES,
  TRAIT_EVIDENCE_KINDS,
  type BehavioralTrait,
  type BehavioralTraitRevision,
  type EconomicCandidate,
  type EconomicExperience,
  type EconomicResourceCost,
  type EconomicTimeCost,
  type PersonalProjectCandidate,
  type ProjectCommitment,
  type ResourceAmount,
  type ResourceAssetSnapshot,
  type ResourceCostFactor,
  type ResourceUseFact,
  type StockPolicy,
  type StockPolicyRevision,
  type StockTarget,
  type TraitEvidence,
} from "@ludensagent/cognitive-resources/cognition/economics/types";

const MAX_ID_CHARS = 200;
const MAX_TEXT_CHARS = 2_000;
const MAX_ARRAY_ENTRIES = 256;

export const RESOURCE_AMOUNT_KEYS = [
  "status",
  "value",
  "unit",
  "source",
  "reason",
  "evidence",
] as const;

export function parseResourceAmount(
  value: unknown,
  path = "amount",
): ResourceAmount {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_AMOUNT_KEYS, path);
  const status = readOneOf(object.status, ["known", "unknown"] as const, `${path}.status`);
  const evidence = parseEvidenceArray(object.evidence, `${path}.evidence`);
  if (status === "unknown") {
    if (object.value !== undefined || object.source !== undefined) {
      throw invalid(`${path}.value`, "must be absent when status is unknown");
    }
    const unit = readOptionalString(object, "unit", path, MAX_ID_CHARS);
    const reason = readOptionalString(object, "reason", path, MAX_TEXT_CHARS);
    return deepFreeze({
      status: "unknown" as const,
      ...(unit === undefined ? {} : { unit }),
      ...(reason === undefined ? {} : { reason }),
      evidence,
    });
  }
  if (object.reason !== undefined) {
    throw invalid(`${path}.reason`, "must be absent when status is known");
  }
  return deepFreeze({
    status: "known" as const,
    value: readNonNegativeNumber(object.value, `${path}.value`),
    unit: readBoundedString(object.unit, `${path}.unit`, MAX_ID_CHARS),
    source: readOneOf(
      object.source,
      RESOURCE_AMOUNT_SOURCES,
      `${path}.source`,
    ),
    evidence,
  });
}

function parseSourceAmount(
  value: unknown,
  source: string,
  path: string,
): ResourceAmount {
  const amount = parseResourceAmount(value, path);
  if (amount.status === "known" && amount.source !== source) {
    throw invalid(
      `${path}.source`,
      `must be ${source} for this snapshot field`,
    );
  }
  return amount;
}

export const RESOURCE_ASSET_SNAPSHOT_KEYS = [
  "id",
  "resource",
  "observed",
  "accessible",
  "reserved",
  "committed",
  "estimated",
  "unknownReason",
  "evidence",
  "asOf",
  "sourceRefs",
] as const;

export function parseResourceAssetSnapshot(
  value: unknown,
  path = "snapshot",
): ResourceAssetSnapshot {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_ASSET_SNAPSHOT_KEYS, path);
  const observed =
    object.observed === undefined
      ? undefined
      : parseSourceAmount(object.observed, "observed", `${path}.observed`);
  const accessible =
    object.accessible === undefined
      ? undefined
      : parseSourceAmount(object.accessible, "accessible", `${path}.accessible`);
  const reserved =
    object.reserved === undefined
      ? undefined
      : parseSourceAmount(object.reserved, "reserved", `${path}.reserved`);
  const committed =
    object.committed === undefined
      ? undefined
      : parseSourceAmount(object.committed, "committed", `${path}.committed`);
  const estimated =
    object.estimated === undefined
      ? undefined
      : parseSourceAmount(object.estimated, "estimated", `${path}.estimated`);
  const unknownReason = readOptionalString(
    object,
    "unknownReason",
    path,
    MAX_TEXT_CHARS,
  );
  if (
    observed === undefined &&
    accessible === undefined &&
    reserved === undefined &&
    committed === undefined &&
    estimated === undefined &&
    unknownReason === undefined
  ) {
    throw invalid(`${path}.unknownReason`, "must describe an empty snapshot");
  }
  const sourceRefs =
    object.sourceRefs === undefined
      ? undefined
      : parseResourceRefArray(object.sourceRefs, `${path}.sourceRefs`);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    ...(observed === undefined ? {} : { observed }),
    ...(accessible === undefined ? {} : { accessible }),
    ...(reserved === undefined ? {} : { reserved }),
    ...(committed === undefined ? {} : { committed }),
    ...(estimated === undefined ? {} : { estimated }),
    ...(unknownReason === undefined ? {} : { unknownReason }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    asOf: readNonNegativeInteger(object.asOf, `${path}.asOf`),
    ...(sourceRefs === undefined ? {} : { sourceRefs }),
  });
}

export const RESOURCE_USE_FACT_KEYS = [
  "id",
  "resource",
  "purpose",
  "transformation",
  "evidence",
] as const;

export function parseResourceUseFact(
  value: unknown,
  path = "use",
): ResourceUseFact {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_USE_FACT_KEYS, path);
  let transformation: ResourceUseFact["transformation"];
  if (object.transformation !== undefined) {
    const record = readRecord(object.transformation, `${path}.transformation`);
    assertKnownKeys(record, ["inputs", "outputs"], `${path}.transformation`);
    transformation = deepFreeze({
      inputs: readBoundedArray(
        record.inputs,
        `${path}.transformation.inputs`,
        MAX_ARRAY_ENTRIES,
      ).map((entry, index) =>
        parseResourceAmount(entry, `${path}.transformation.inputs[${index}]`),
      ),
      outputs: readBoundedArray(
        record.outputs,
        `${path}.transformation.outputs`,
        MAX_ARRAY_ENTRIES,
      ).map((entry, index) =>
        parseResourceAmount(entry, `${path}.transformation.outputs[${index}]`),
      ),
    });
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    purpose: readBoundedString(object.purpose, `${path}.purpose`, MAX_TEXT_CHARS),
    ...(transformation === undefined ? {} : { transformation }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

export const RESOURCE_COST_FACTOR_KEYS = [
  "id",
  "resource",
  "kind",
  "amount",
  "description",
  "confidence",
  "evidence",
] as const;

export function parseResourceCostFactor(
  value: unknown,
  path = "costFactor",
): ResourceCostFactor {
  const object = readRecord(value, path);
  assertKnownKeys(object, RESOURCE_COST_FACTOR_KEYS, path);
  const description = readOptionalString(
    object,
    "description",
    path,
    MAX_TEXT_CHARS,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    kind: readOneOf(
      object.kind,
      RESOURCE_COST_FACTOR_KINDS,
      `${path}.kind`,
    ),
    ...(object.amount === undefined
      ? {}
      : { amount: parseResourceAmount(object.amount, `${path}.amount`) }),
    ...(description === undefined ? {} : { description }),
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

function parseEconomicResourceCost(
  value: unknown,
  path: string,
): EconomicResourceCost {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["resource", "amount", "note"], path);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    resource: parseResourceRef(object.resource, `${path}.resource`),
    ...(object.amount === undefined
      ? {}
      : { amount: parseResourceAmount(object.amount, `${path}.amount`) }),
    ...(note === undefined ? {} : { note }),
  });
}

function parseResourceCosts(value: unknown, path: string) {
  const seen = new Set<string>();
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map((entry, index) => {
    const costPath = `${path}[${index}]`;
    const cost = parseEconomicResourceCost(entry, costPath);
    const key = resourceKey(cost.resource);
    if (seen.has(key)) {
      throw invalid(`${costPath}.resource`, "must not repeat another resource");
    }
    seen.add(key);
    return cost;
  });
}

function parseTimeCost(
  value: unknown,
  path: string,
): EconomicTimeCost {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["status", "value", "unit", "reason"], path);
  const status = readOneOf(object.status, ["known", "unknown"] as const, `${path}.status`);
  if (status === "unknown") {
    if (object.value !== undefined || object.unit !== undefined) {
      throw invalid(`${path}.value`, "must be absent when status is unknown");
    }
    const reason = readOptionalString(object, "reason", path, MAX_TEXT_CHARS);
    return deepFreeze({
      status: "unknown" as const,
      ...(reason === undefined ? {} : { reason }),
    });
  }
  if (object.reason !== undefined) {
    throw invalid(`${path}.reason`, "must be absent when status is known");
  }
  return deepFreeze({
    status: "known" as const,
    value: readNonNegativeNumber(object.value, `${path}.value`),
    unit: readBoundedString(object.unit, `${path}.unit`, MAX_ID_CHARS),
  });
}

export const ECONOMIC_CANDIDATE_KEYS = [
  "id",
  "label",
  "resources",
  "time",
  "perAttemptResources",
  "perAttemptTime",
  "risks",
  "durability",
  "space",
  "displaces",
  "benefits",
  "assumptions",
  "unknowns",
  "evidence",
] as const;

export function parseEconomicCandidate(
  value: unknown,
  path = "candidate",
): EconomicCandidate {
  const object = readRecord(value, path);
  assertKnownKeys(object, ECONOMIC_CANDIDATE_KEYS, path);
  const durability = readOptionalString(
    object,
    "durability",
    path,
    MAX_TEXT_CHARS,
  );
  const displaces =
    object.displaces === undefined
      ? undefined
      : readBoundedArray(object.displaces, `${path}.displaces`, MAX_ARRAY_ENTRIES)
          .map((entry, index) =>
            readBoundedString(entry, `${path}.displaces[${index}]`, MAX_ID_CHARS),
          );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    label: readBoundedString(object.label, `${path}.label`, MAX_TEXT_CHARS),
    resources: parseResourceCosts(object.resources, `${path}.resources`),
    ...(object.time === undefined
      ? {}
      : { time: parseTimeCost(object.time, `${path}.time`) }),
    ...(object.perAttemptResources === undefined
      ? {}
      : { perAttemptResources: parseResourceCosts(object.perAttemptResources, `${path}.perAttemptResources`) }),
    ...(object.perAttemptTime === undefined
      ? {}
      : { perAttemptTime: parseTimeCost(object.perAttemptTime, `${path}.perAttemptTime`) }),
    risks: readStringArray(object.risks, `${path}.risks`),
    ...(durability === undefined ? {} : { durability }),
    ...(object.space === undefined
      ? {}
      : { space: parseResourceAmount(object.space, `${path}.space`) }),
    ...(displaces === undefined ? {} : { displaces }),
    benefits: readStringArray(object.benefits, `${path}.benefits`),
    assumptions: readStringArray(object.assumptions, `${path}.assumptions`),
    unknowns: readStringArray(object.unknowns, `${path}.unknowns`),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}

function readStringArray(value: unknown, path: string): readonly string[] {
  return readBoundedArray(value, path, MAX_ARRAY_ENTRIES).map(
    (entry, index) =>
      readBoundedString(entry, `${path}[${index}]`, MAX_TEXT_CHARS),
  );
}

export const STOCK_TARGET_KEYS = [
  "id",
  "resource",
  "reserve",
  "protected",
  "note",
] as const;

export function parseStockTarget(
  value: unknown,
  path = "target",
): StockTarget {
  const object = readRecord(value, path);
  assertKnownKeys(object, STOCK_TARGET_KEYS, path);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    reserve: parseResourceAmount(object.reserve, `${path}.reserve`),
    ...(object.protected === undefined
      ? {}
      : { protected: parseResourceAmount(object.protected, `${path}.protected`) }),
    ...(note === undefined ? {} : { note }),
  });
}

export const STOCK_POLICY_REVISION_KEYS = [
  "id",
  "revision",
  "status",
  "targets",
  "evidence",
  "createdAt",
  "supersedes",
] as const;

export function parseStockPolicyRevision(
  value: unknown,
  path = "stockPolicyRevision",
): StockPolicyRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, STOCK_POLICY_REVISION_KEYS, path);
  const supersedes = readOptionalString(
    object,
    "supersedes",
    path,
    MAX_ID_CHARS,
  );
  const targets = readBoundedArray(
    object.targets,
    `${path}.targets`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseStockTarget(entry, `${path}.targets[${index}]`),
  );
  const seen = new Set<string>();
  const seenResources = new Set<string>();
  for (const [index, target] of targets.entries()) {
    if (seen.has(target.id)) {
      throw invalid(`${path}.targets[${index}].id`, "must not repeat another target id");
    }
    const key = resourceKey(target.resource);
    if (seenResources.has(key)) {
      throw invalid(
        `${path}.targets[${index}].resource`,
        "must not repeat another target resource",
      );
    }
    seen.add(target.id);
    seenResources.add(key);
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(object.revision, `${path}.revision`, MAX_ID_CHARS),
    status: readOneOf(object.status, STOCK_POLICY_STATUSES, `${path}.status`),
    targets,
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    createdAt: readNonNegativeInteger(object.createdAt, `${path}.createdAt`),
    ...(supersedes === undefined ? {} : { supersedes }),
  });
}

export function parseStockPolicy(
  value: unknown,
  path = "stockPolicy",
): StockPolicy {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["id", "revisions", "currentRevisionId"], path);
  const revisions = readBoundedArray(
    object.revisions,
    `${path}.revisions`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseStockPolicyRevision(entry, `${path}.revisions[${index}]`),
  );
  const currentRevisionId = readBoundedString(
    object.currentRevisionId,
    `${path}.currentRevisionId`,
    MAX_ID_CHARS,
  );
  assertLinearRevisionChain(revisions, currentRevisionId, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revisions,
    currentRevisionId,
  });
}

export const ECONOMIC_EXPERIENCE_KEYS = [
  "id",
  "kind",
  "summary",
  "facts",
  "rationale",
  "hypothesis",
  "claim",
  "provenance",
  "occurredAt",
  "scope",
  "confidence",
  "relatedEntityIds",
  "relatedGoalIds",
] as const;

export function parseEconomicExperience(
  value: unknown,
  path = "experience",
): EconomicExperience {
  const object = readRecord(value, path);
  assertKnownKeys(object, ECONOMIC_EXPERIENCE_KEYS, path);
  const rationale = readOptionalString(object, "rationale", path, MAX_TEXT_CHARS);
  const hypothesis = readOptionalString(object, "hypothesis", path, MAX_TEXT_CHARS);
  const claim = readOneOf(
    object.claim,
    ["fact", "interpretation", "summary", "hypothesis"] as const,
    `${path}.claim`,
  );
  if (claim === "fact" && hypothesis !== undefined) {
    throw invalid(`${path}.hypothesis`, "must be absent for a fact claim");
  }
  if (claim === "fact" && rationale !== undefined) {
    throw invalid(`${path}.rationale`, "must be absent for a fact claim");
  }
  const facts = parseEvidenceArray(object.facts, `${path}.facts`);
  if (facts.length === 0) {
    throw invalid(`${path}.facts`, "must contain observed evidence");
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(object.kind, ECONOMIC_EXPERIENCE_KINDS, `${path}.kind`),
    summary: readBoundedString(object.summary, `${path}.summary`, MAX_TEXT_CHARS),
    facts,
    ...(rationale === undefined ? {} : { rationale }),
    ...(hypothesis === undefined ? {} : { hypothesis }),
    claim,
    provenance: parseProvenance(object.provenance, `${path}.provenance`),
    occurredAt: readNonNegativeInteger(object.occurredAt, `${path}.occurredAt`),
    scope: parseResourceScope(object.scope, `${path}.scope`),
    ...(object.confidence === undefined
      ? {}
      : { confidence: parseConfidence(object.confidence, `${path}.confidence`) }),
    ...(object.relatedEntityIds === undefined
      ? {}
      : {
          relatedEntityIds: readStringArray(
            object.relatedEntityIds,
            `${path}.relatedEntityIds`,
          ),
        }),
    ...(object.relatedGoalIds === undefined
      ? {}
      : {
          relatedGoalIds: readStringArray(
            object.relatedGoalIds,
            `${path}.relatedGoalIds`,
          ),
        }),
  });
}

export const PERSONAL_PROJECT_CANDIDATE_KEYS = [
  "id",
  "title",
  "interest",
  "rationale",
  "expectedBenefits",
  "traitRefs",
  "context",
  "status",
  "evidence",
  "createdAt",
  "decidedAt",
  "note",
] as const;

export function parsePersonalProjectCandidate(
  value: unknown,
  path = "candidate",
): PersonalProjectCandidate {
  const object = readRecord(value, path);
  assertKnownKeys(object, PERSONAL_PROJECT_CANDIDATE_KEYS, path);
  const context = readOptionalString(object, "context", path, MAX_TEXT_CHARS);
  const note = readOptionalString(object, "note", path, MAX_TEXT_CHARS);
  const traitRefs =
    object.traitRefs === undefined
      ? undefined
      : readStringArray(object.traitRefs, `${path}.traitRefs`);
  const status = readOneOf(
    object.status,
    PERSONAL_PROJECT_CANDIDATE_STATUSES,
    `${path}.status`,
  );
  const decidedAt =
    object.decidedAt === undefined
      ? undefined
      : readNonNegativeInteger(object.decidedAt, `${path}.decidedAt`);
  if (status === "candidate" && decidedAt !== undefined) {
    throw invalid(`${path}.decidedAt`, "must be absent for a candidate");
  }
  if (status !== "candidate" && decidedAt === undefined) {
    throw invalid(`${path}.decidedAt`, "is required after a decision");
  }
  const createdAt = readNonNegativeInteger(object.createdAt, `${path}.createdAt`);
  if (decidedAt !== undefined && decidedAt < createdAt) {
    throw invalid(`${path}.decidedAt`, "must not precede createdAt");
  }
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    title: readBoundedString(object.title, `${path}.title`, MAX_TEXT_CHARS),
    interest: readBoundedString(object.interest, `${path}.interest`, MAX_TEXT_CHARS),
    rationale: readBoundedString(object.rationale, `${path}.rationale`, MAX_TEXT_CHARS),
    expectedBenefits: readStringArray(
      object.expectedBenefits,
      `${path}.expectedBenefits`,
    ),
    ...(traitRefs === undefined ? {} : { traitRefs }),
    ...(context === undefined ? {} : { context }),
    status,
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    createdAt,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(note === undefined ? {} : { note }),
  });
}

export const TRAIT_EVIDENCE_KEYS = [
  "id",
  "kind",
  "observation",
  "context",
  "externalConstraint",
  "evidence",
  "at",
] as const;

export function parseTraitEvidence(
  value: unknown,
  path = "traitEvidence",
): TraitEvidence {
  const object = readRecord(value, path);
  assertKnownKeys(object, TRAIT_EVIDENCE_KEYS, path);
  const externalConstraint = readOptionalString(
    object,
    "externalConstraint",
    path,
    MAX_TEXT_CHARS,
  );
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    kind: readOneOf(object.kind, TRAIT_EVIDENCE_KINDS, `${path}.kind`),
    observation: readBoundedString(
      object.observation,
      `${path}.observation`,
      MAX_TEXT_CHARS,
    ),
    context: readBoundedString(object.context, `${path}.context`, MAX_TEXT_CHARS),
    ...(externalConstraint === undefined ? {} : { externalConstraint }),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    at: readNonNegativeInteger(object.at, `${path}.at`),
  });
}

export const BEHAVIORAL_TRAIT_REVISION_KEYS = [
  "id",
  "revision",
  "name",
  "statement",
  "status",
  "supporting",
  "counter",
  "contexts",
  "confidence",
  "strength",
  "lastReviewedAt",
  "sourceRefs",
  "evidence",
  "createdAt",
  "supersedes",
] as const;

export function parseBehavioralTraitRevision(
  value: unknown,
  path = "traitRevision",
): BehavioralTraitRevision {
  const object = readRecord(value, path);
  assertKnownKeys(object, BEHAVIORAL_TRAIT_REVISION_KEYS, path);
  const supporting = readBoundedArray(
    object.supporting,
    `${path}.supporting`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseTraitEvidence(entry, `${path}.supporting[${index}]`),
  );
  const counter = readBoundedArray(
    object.counter,
    `${path}.counter`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseTraitEvidence(entry, `${path}.counter[${index}]`),
  );
  if (supporting.length < 2) {
    throw invalid(`${path}.supporting`, "must contain at least two observations");
  }
  if (
    supporting.some(
      (entry) => entry.externalConstraint !== undefined,
    )
  ) {
    throw invalid(
      `${path}.supporting`,
      "must not cite externally constrained behavior as trait support",
    );
  }
  const supportEvidence = new Set(
    supporting.flatMap((entry) => entry.evidence.map((ref) => ref.id)),
  );
  const supportContexts = new Set(supporting.map((entry) => entry.context));
  if (supportEvidence.size < 2 || supportContexts.size < 2) {
    throw invalid(
      `${path}.supporting`,
      "must contain independent evidence from at least two contexts",
    );
  }
  const declaredContexts = readStringArray(
    object.contexts,
    `${path}.contexts`,
  );
  for (const context of supportContexts) {
    if (!declaredContexts.includes(context)) {
      throw invalid(
        `${path}.contexts`,
        `must include supporting context ${context}`,
      );
    }
  }
  const supersedes = readOptionalString(object, "supersedes", path, MAX_ID_CHARS);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revision: readBoundedString(object.revision, `${path}.revision`, MAX_ID_CHARS),
    name: readBoundedString(object.name, `${path}.name`, MAX_ID_CHARS),
    statement: readBoundedString(object.statement, `${path}.statement`, MAX_TEXT_CHARS),
    status: readOneOf(object.status, BEHAVIORAL_TRAIT_STATUSES, `${path}.status`),
    supporting,
    counter,
    contexts: declaredContexts,
    confidence: parseConfidence(object.confidence, `${path}.confidence`),
    ...(object.strength === undefined
      ? {}
      : { strength: readNonNegativeNumber(object.strength, `${path}.strength`) }),
    lastReviewedAt: readNonNegativeInteger(
      object.lastReviewedAt,
      `${path}.lastReviewedAt`,
    ),
    sourceRefs: parseResourceRefArray(object.sourceRefs, `${path}.sourceRefs`),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
    createdAt: readNonNegativeInteger(object.createdAt, `${path}.createdAt`),
    ...(supersedes === undefined ? {} : { supersedes }),
  });
}

export function parseBehavioralTrait(
  value: unknown,
  path = "trait",
): BehavioralTrait {
  const object = readRecord(value, path);
  assertKnownKeys(object, ["id", "revisions", "currentRevisionId"], path);
  const revisions = readBoundedArray(
    object.revisions,
    `${path}.revisions`,
    MAX_ARRAY_ENTRIES,
  ).map((entry, index) =>
    parseBehavioralTraitRevision(entry, `${path}.revisions[${index}]`),
  );
  const currentRevisionId = readBoundedString(
    object.currentRevisionId,
    `${path}.currentRevisionId`,
    MAX_ID_CHARS,
  );
  assertLinearRevisionChain(revisions, currentRevisionId, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    revisions,
    currentRevisionId,
  });
}

export const PROJECT_COMMITMENT_KEYS = [
  "id",
  "resource",
  "amount",
  "evidence",
] as const;

export function parseProjectCommitment(
  value: unknown,
  path = "commitment",
): ProjectCommitment {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROJECT_COMMITMENT_KEYS, path);
  return deepFreeze({
    id: readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS),
    resource: parseResourceRef(object.resource, `${path}.resource`),
    amount: parseResourceAmount(object.amount, `${path}.amount`),
    evidence: parseEvidenceArray(object.evidence, `${path}.evidence`),
  });
}
