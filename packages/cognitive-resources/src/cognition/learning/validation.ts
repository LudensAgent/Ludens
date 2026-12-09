/**
 * Strict parsers for learning control records.
 *
 * Unknown fields are rejected so a newer writer cannot silently drop meaning
 * on an older reader. The parser verifies proposal digests, revision chains,
 * review/application transitions and owner-scope invariants; it never accepts
 * an unanchored evidence ref as approved evidence.
 */

import {
  EVIDENCE_RELATIONS,
  parseConfidence,
  parseEvidenceRef,
  parseFreshness,
  parseProvenance,
  parseResourceRef,
  parseResourceScope,
  type EvidenceRelation,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  MEMORY_RECORD_KINDS,
  type MemoryApplicability,
  type MemoryExactRef,
  type MemoryRecordKind,
  type MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory/contracts";
import {
  parseBehavioralTraitRevision,
  parseStockPolicyRevision,
} from "@ludensagent/cognitive-resources/cognition/economics/validation";
import {
  invalid,
  assertKnownKeys,
  readBoundedArray,
  readBoundedString,
  readBoolean,
  readNonNegativeInteger,
  readOneOf,
  readOptionalString,
  readRecord,
  deepFreeze,
} from "@ludensagent/cognitive-resources/cognition/validation-support";
import {
  LEARNING_APPLICATION_STATUSES,
  LEARNING_CLAIM_KINDS,
  LEARNING_CLAIM_ORIGINS,
  LEARNING_EVIDENCE_COMPLETENESS,
  LEARNING_EVIDENCE_RESOLUTIONS,
  LEARNING_REVIEW_STATUSES,
  LEARNING_SOURCE_KINDS,
  type LearningApplication,
  type LearningAssociations,
  type LearningBehavioralTraitTargetDraft,
  type LearningBehavioralTraitWriteIntent,
  type LearningClaim,
  type LearningClaimKind,
  type LearningEvidenceDescriptor,
  type LearningMemoryTargetDraft,
  type LearningMemoryWriteIntent,
  type LearningProposal,
  type LearningProposalInput,
  type LearningRecord,
  type LearningRecordRevision,
  type LearningReview,
  type LearningSourceKind,
  type LearningStockPolicyTargetDraft,
  type LearningStockPolicyWriteIntent,
  type LearningTargetDraft,
  type LearningWriteIntent,
} from "@ludensagent/cognitive-resources/cognition/learning/types";
import {
  canonicalJson,
  learningScopeKey,
  memoryPayloadDigest,
  sha256Digest,
} from "@ludensagent/cognitive-resources/cognition/learning/canonical";

const MAX_ID_CHARS = 200;
const MAX_SUMMARY_CHARS = 2_000;
const MAX_STATEMENT_CHARS = 4_000;
const MAX_REASON_CHARS = 1_000;
const MAX_CONTENT_CHARS = 8_000;
const MAX_CATEGORY_CHARS = 200;
const MAX_UNRESOLVED = 16;
const MAX_UNRESOLVED_CHARS = 500;
const MAX_EVIDENCE = 32;
const MAX_EVIDENCE_TOTAL = 64;
const MAX_REVISIONS = 64;
const MAX_PROPOSAL_BYTES = 16 * 1_024;
const MAX_RELATED_IDS = 32;
const MAX_DIAGNOSTIC_CHARS = 1_000;

const EVIDENCE_KEYS = [
  "sourceKind",
  "ref",
  "relation",
  "occurredAt",
  "recordedAt",
  "resolution",
  "claimOrigin",
  "completeness",
] as const;

const CLAIM_KEYS = [
  "kind",
  "statement",
  "confidence",
] as const;

const MEMORY_TARGET_KEYS = [
  "kind",
  "memoryKind",
  "category",
  "content",
  "contentMediaType",
  "occurredAt",
  "confidence",
  "freshness",
  "applicability",
  "relatedEntityIds",
  "relatedGoalIds",
  "supersedes",
  "derivedFrom",
] as const;

const STOCK_POLICY_TARGET_KEYS = [
  "kind",
  "policyRef",
  "expectedCurrentRevisionId",
  "revision",
] as const;

const TRAIT_TARGET_KEYS = [
  "kind",
  "traitRef",
  "expectedCurrentRevisionId",
  "revision",
] as const;

const PROPOSAL_INPUT_KEYS = [
  "summary",
  "claim",
  "applicability",
  "hypothesis",
  "unresolved",
  "associations",
  "target",
] as const;

const PROPOSAL_KEYS = [
  "revisionId",
  "revision",
  "input",
  "evidence",
  "counterEvidence",
  "recordedAt",
  "digest",
] as const;

const APPLICABILITY_KEYS = [
  "gameVersion",
  "environmentRevision",
  "worldId",
] as const;

function parseApplicability(
  value: unknown,
  path: string,
): MemoryApplicability {
  const object = readRecord(value, path);
  assertKnownKeys(object, APPLICABILITY_KEYS, path);
  const gameVersion = readOptionalString(object, "gameVersion", path, MAX_ID_CHARS);
  const environmentRevision = readOptionalString(
    object,
    "environmentRevision",
    path,
    MAX_ID_CHARS,
  );
  const worldId = readOptionalString(object, "worldId", path, MAX_ID_CHARS);
  return deepFreeze({
    ...(gameVersion === undefined ? {} : { gameVersion }),
    ...(environmentRevision === undefined ? {} : { environmentRevision }),
    ...(worldId === undefined ? {} : { worldId }),
  });
}

function parseExactMemoryRef(value: unknown, path: string): MemoryExactRef {
  const ref = parseResourceRef(value, path);
  if (ref.revision === undefined && ref.contentHash === undefined) {
    throw invalid(
      `${path}.revision`,
      "must anchor an exact memory revision or content hash",
    );
  }
  return ref as MemoryExactRef;
}

function parseRelatedIds(
  value: unknown,
  path: string,
): readonly string[] {
  const entries = readBoundedArray(value, path, MAX_RELATED_IDS);
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const id = readBoundedString(entry, `${path}[${index}]`, MAX_ID_CHARS);
    if (seen.has(id)) {
      throw invalid(`${path}[${index}]`, "must not repeat another id");
    }
    seen.add(id);
    return id;
  });
}

export function parseLearningEvidenceDescriptor(
  value: unknown,
  path = "evidence",
): LearningEvidenceDescriptor {
  const object = readRecord(value, path);
  assertKnownKeys(object, EVIDENCE_KEYS, path);
  const sourceKind = readOneOf<LearningSourceKind>(
    object.sourceKind,
    LEARNING_SOURCE_KINDS,
    `${path}.sourceKind`,
  );
  const ref = parseResourceRef(object.ref, `${path}.ref`);
  const relation = readOneOf<EvidenceRelation>(
    object.relation,
    EVIDENCE_RELATIONS,
    `${path}.relation`,
  );
  const resolution = readOneOf(
    object.resolution,
    LEARNING_EVIDENCE_RESOLUTIONS,
    `${path}.resolution`,
  );
  const claimOrigin = readOneOf(
    object.claimOrigin,
    LEARNING_CLAIM_ORIGINS,
    `${path}.claimOrigin`,
  );
  const completeness = readOneOf(
    object.completeness,
    LEARNING_EVIDENCE_COMPLETENESS,
    `${path}.completeness`,
  );
  if (claimOrigin === "observed" && sourceKind !== "observation") {
    throw invalid(
      `${path}.claimOrigin`,
      "observed is only valid for an observation source",
    );
  }
  if (
    sourceKind === "observation" &&
    claimOrigin !== "observed" &&
    claimOrigin !== "unknown"
  ) {
    throw invalid(
      `${path}.claimOrigin`,
      "an observation source must be marked observed or unknown",
    );
  }
  if (
    sourceKind === "observation" &&
    claimOrigin === "unknown" &&
    resolution !== "unavailable" &&
    resolution !== "stale"
  ) {
    throw invalid(
      `${path}.claimOrigin`,
      "an unresolvable observation must be unavailable or stale",
    );
  }
  if (
    resolution === "resolved" &&
    ref.revision === undefined &&
    ref.contentHash === undefined
  ) {
    throw invalid(
      `${path}.ref`,
      "a resolved descriptor requires a revision or contentHash anchor",
    );
  }
  const occurredAt =
    object.occurredAt === undefined
      ? undefined
      : readNonNegativeInteger(object.occurredAt, `${path}.occurredAt`);
  return deepFreeze({
    sourceKind,
    ref,
    relation,
    ...(occurredAt === undefined ? {} : { occurredAt }),
    recordedAt: readNonNegativeInteger(
      object.recordedAt,
      `${path}.recordedAt`,
    ),
    resolution,
    claimOrigin,
    completeness,
  });
}

function parseLearningClaim(value: unknown, path: string): LearningClaim {
  const object = readRecord(value, path);
  assertKnownKeys(object, CLAIM_KEYS, path);
  return deepFreeze({
    kind: readOneOf<LearningClaimKind>(
      object.kind,
      LEARNING_CLAIM_KINDS,
      `${path}.kind`,
    ),
    statement: readBoundedString(
      object.statement,
      `${path}.statement`,
      MAX_STATEMENT_CHARS,
    ),
    ...(object.confidence === undefined
      ? {}
      : {
          confidence: parseConfidence(
            object.confidence,
            `${path}.confidence`,
          ),
        }),
  });
}

function parseMemoryTarget(
  object: Record<string, unknown>,
  path: string,
): LearningMemoryTargetDraft {
  const contentMediaType =
    object.contentMediaType === undefined
      ? undefined
      : readOneOf(
          object.contentMediaType,
          ["text/plain", "application/json"] as const,
          `${path}.contentMediaType`,
        );
  return deepFreeze({
    kind: "memory-write",
    memoryKind: readOneOf<MemoryRecordKind>(
      object.memoryKind,
      MEMORY_RECORD_KINDS,
      `${path}.memoryKind`,
    ),
    category: readBoundedString(
      object.category,
      `${path}.category`,
      MAX_CATEGORY_CHARS,
    ),
    content: readBoundedString(
      object.content,
      `${path}.content`,
      MAX_CONTENT_CHARS,
    ),
    ...(contentMediaType === undefined ? {} : { contentMediaType }),
    occurredAt: readNonNegativeInteger(
      object.occurredAt,
      `${path}.occurredAt`,
    ),
    ...(object.confidence === undefined
      ? {}
      : {
          confidence: parseConfidence(
            object.confidence,
            `${path}.confidence`,
          ),
        }),
    ...(object.freshness === undefined
      ? {}
      : {
          freshness: parseFreshness(
            object.freshness,
            `${path}.freshness`,
          ),
        }),
    ...(object.applicability === undefined
      ? {}
      : {
          applicability: parseApplicability(
            object.applicability,
            `${path}.applicability`,
          ),
        }),
    ...(object.relatedEntityIds === undefined
      ? {}
      : {
          relatedEntityIds: parseRelatedIds(
            object.relatedEntityIds,
            `${path}.relatedEntityIds`,
          ),
        }),
    ...(object.relatedGoalIds === undefined
      ? {}
      : {
          relatedGoalIds: parseRelatedIds(
            object.relatedGoalIds,
            `${path}.relatedGoalIds`,
          ),
        }),
    ...(object.supersedes === undefined
      ? {}
      : {
          supersedes: parseExactMemoryRef(
            object.supersedes,
            `${path}.supersedes`,
          ),
        }),
    ...(object.derivedFrom === undefined
      ? {}
      : {
          derivedFrom: readBoundedArray(
            object.derivedFrom,
            `${path}.derivedFrom`,
            MAX_RELATED_IDS,
          ).map((entry, index) =>
            parseExactMemoryRef(
              entry,
              `${path}.derivedFrom[${index}]`,
            ),
          ),
        }),
  });
}

function parsePolicyTarget(
  object: Record<string, unknown>,
  path: string,
): LearningStockPolicyTargetDraft {
  const policyRef = parseResourceRef(object.policyRef, `${path}.policyRef`);
  if (policyRef.resourceType !== "stock-policy") {
    throw invalid(`${path}.policyRef.resourceType`, 'must be "stock-policy"');
  }
  if (policyRef.revision === undefined) {
    throw invalid(
      `${path}.policyRef.revision`,
      "must anchor the exact policy revision",
    );
  }
  return deepFreeze({
    kind: "stock-policy-revision",
    policyRef,
    expectedCurrentRevisionId: readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    ),
    revision: parseStockPolicyRevision(
      object.revision,
      `${path}.revision`,
    ),
  });
}

function parseTraitTarget(
  object: Record<string, unknown>,
  path: string,
): LearningBehavioralTraitTargetDraft {
  const traitRef = parseResourceRef(object.traitRef, `${path}.traitRef`);
  if (traitRef.resourceType !== "behavioral-trait") {
    throw invalid(
      `${path}.traitRef.resourceType`,
      'must be "behavioral-trait"',
    );
  }
  if (traitRef.revision === undefined) {
    throw invalid(
      `${path}.traitRef.revision`,
      "must anchor the exact trait revision",
    );
  }
  return deepFreeze({
    kind: "behavioral-trait-revision",
    traitRef,
    expectedCurrentRevisionId: readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    ),
    revision: parseBehavioralTraitRevision(
      object.revision,
      `${path}.revision`,
    ),
  });
}

export function parseLearningTargetDraft(
  value: unknown,
  path = "target",
): LearningTargetDraft {
  const object = readRecord(value, path);
  if (object.kind === "memory-write") {
    assertKnownKeys(object, MEMORY_TARGET_KEYS, path);
    return parseMemoryTarget(object, path);
  }
  if (object.kind === "stock-policy-revision") {
    assertKnownKeys(object, STOCK_POLICY_TARGET_KEYS, path);
    return parsePolicyTarget(object, path);
  }
  if (object.kind === "behavioral-trait-revision") {
    assertKnownKeys(object, TRAIT_TARGET_KEYS, path);
    return parseTraitTarget(object, path);
  }
  throw invalid(
    `${path}.kind`,
    'must be memory-write, stock-policy-revision or behavioral-trait-revision',
  );
}

const ASSOCIATION_KEYS = [
  "projectRef",
  "planRef",
  "skillRef",
  "derivedFromCandidate",
] as const;

function parseAssociations(
  value: unknown,
  path: string,
): LearningAssociations {
  const object = readRecord(value, path);
  assertKnownKeys(object, ASSOCIATION_KEYS, path);
  const parseExact = (key: (typeof ASSOCIATION_KEYS)[number]) => {
    if (object[key] === undefined) {
      return undefined;
    }
    const ref = parseResourceRef(object[key], `${path}.${key}`);
    if (ref.revision === undefined && ref.contentHash === undefined) {
      throw invalid(
        `${path}.${key}`,
        "must anchor an exact revision or content hash",
      );
    }
    return ref;
  };
  const projectRef = parseExact("projectRef");
  const planRef = parseExact("planRef");
  const skillRef = parseExact("skillRef");
  const derivedFromCandidate = parseExact("derivedFromCandidate");
  if (
    derivedFromCandidate !== undefined &&
    derivedFromCandidate.resourceType !== "learning-record"
  ) {
    throw invalid(
      `${path}.derivedFromCandidate.resourceType`,
      'must be "learning-record"',
    );
  }
  return deepFreeze({
    ...(projectRef === undefined ? {} : { projectRef }),
    ...(planRef === undefined ? {} : { planRef }),
    ...(skillRef === undefined ? {} : { skillRef }),
    ...(derivedFromCandidate === undefined
      ? {}
      : { derivedFromCandidate }),
  });
}

export function parseLearningProposalInput(
  value: unknown,
  path = "proposal",
): LearningProposalInput {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROPOSAL_INPUT_KEYS, path);
  const hypothesis = readOptionalString(
    object,
    "hypothesis",
    path,
    MAX_STATEMENT_CHARS,
  );
  const unresolved = readBoundedArray(
    object.unresolved,
    `${path}.unresolved`,
    MAX_UNRESOLVED,
  ).map((entry, index) =>
    readBoundedString(
      entry,
      `${path}.unresolved[${index}]`,
      MAX_UNRESOLVED_CHARS,
    ),
  );
  const parsed = deepFreeze({
    summary: readBoundedString(
      object.summary,
      `${path}.summary`,
      MAX_SUMMARY_CHARS,
    ),
    claim: parseLearningClaim(object.claim, `${path}.claim`),
    ...(object.applicability === undefined
      ? {}
      : {
          applicability: parseApplicability(
            object.applicability,
            `${path}.applicability`,
          ),
        }),
    ...(hypothesis === undefined ? {} : { hypothesis }),
    unresolved,
    ...(object.associations === undefined
      ? {}
      : {
          associations: parseAssociations(
            object.associations,
            `${path}.associations`,
          ),
        }),
    target: parseLearningTargetDraft(object.target, `${path}.target`),
  });
  if (Buffer.byteLength(canonicalJson(parsed), "utf8") > MAX_PROPOSAL_BYTES) {
    throw invalid(
      path,
      `must not exceed ${MAX_PROPOSAL_BYTES} canonical bytes`,
    );
  }
  return parsed;
}

export interface ProposalDigestInput {
  readonly input: LearningProposalInput;
  readonly evidence: readonly LearningEvidenceDescriptor[];
  readonly counterEvidence: readonly LearningEvidenceDescriptor[];
  readonly recordedAt: number;
}

export function computeProposalDigest(value: ProposalDigestInput): string {
  return sha256Digest({
    input: value.input,
    evidence: value.evidence,
    counterEvidence: value.counterEvidence,
    recordedAt: value.recordedAt,
  });
}

function parseEvidenceList(
  value: unknown,
  path: string,
): readonly LearningEvidenceDescriptor[] {
  return readBoundedArray(value, path, MAX_EVIDENCE).map((entry, index) =>
    parseLearningEvidenceDescriptor(entry, `${path}[${index}]`),
  );
}

/** Identity of one exact evidence anchor; used to reject double counting. */
export function evidenceAnchorKey(ref: ResourceRef): string {
  return JSON.stringify([
    ref.providerId,
    ref.resourceType,
    ref.resourceId,
    ref.revision ?? "",
    ref.contentHash ?? "",
  ]);
}

export function parseLearningProposal(
  value: unknown,
  path = "proposal",
): LearningProposal {
  const object = readRecord(value, path);
  assertKnownKeys(object, PROPOSAL_KEYS, path);
  const input = parseLearningProposalInput(object.input, `${path}.input`);
  const evidence = parseEvidenceList(object.evidence, `${path}.evidence`);
  const counterEvidence = parseEvidenceList(
    object.counterEvidence,
    `${path}.counterEvidence`,
  );
  if (evidence.length + counterEvidence.length > MAX_EVIDENCE_TOTAL) {
    throw invalid(
      `${path}.evidence`,
      `supports and counter-evidence together must not exceed ${MAX_EVIDENCE_TOTAL} entries`,
    );
  }
  const anchors = new Set<string>();
  for (const entry of [...evidence, ...counterEvidence]) {
    const key = evidenceAnchorKey(entry.ref);
    if (anchors.has(key)) {
      throw invalid(
        `${path}.evidence`,
        "must not count the same exact evidence anchor twice",
      );
    }
    anchors.add(key);
  }
  const recordedAt = readNonNegativeInteger(
    object.recordedAt,
    `${path}.recordedAt`,
  );
  const digest = readBoundedString(object.digest, `${path}.digest`, 200);
  const expected = computeProposalDigest({
    input,
    evidence,
    counterEvidence,
    recordedAt,
  });
  if (digest !== expected) {
    throw invalid(`${path}.digest`, "does not match the proposal content");
  }
  if (
    Buffer.byteLength(
      canonicalJson({ input, evidence, counterEvidence, recordedAt }),
      "utf8",
    ) > MAX_PROPOSAL_BYTES
  ) {
    throw invalid(
      path,
      `must not exceed ${MAX_PROPOSAL_BYTES} canonical bytes`,
    );
  }
  return deepFreeze({
    revisionId: readBoundedString(
      object.revisionId,
      `${path}.revisionId`,
      MAX_ID_CHARS,
    ),
    revision: readNonNegativeInteger(object.revision, `${path}.revision`),
    input,
    evidence,
    counterEvidence,
    recordedAt,
    digest,
  });
}

function parseIntentBase(
  object: Record<string, unknown>,
  path: string,
): {
  approvedRecordId: string;
  approvedRecordRevisionId: string;
  approvedProposalRevisionId: string;
  approvedProposalDigest: string;
  payloadDigest: string;
  idempotencyKey: string;
} {
  return {
    approvedRecordId: readBoundedString(
      object.approvedRecordId,
      `${path}.approvedRecordId`,
      MAX_ID_CHARS,
    ),
    approvedRecordRevisionId: readBoundedString(
      object.approvedRecordRevisionId,
      `${path}.approvedRecordRevisionId`,
      MAX_ID_CHARS,
    ),
    approvedProposalRevisionId: readBoundedString(
      object.approvedProposalRevisionId,
      `${path}.approvedProposalRevisionId`,
      MAX_ID_CHARS,
    ),
    approvedProposalDigest: readBoundedString(
      object.approvedProposalDigest,
      `${path}.approvedProposalDigest`,
      200,
    ),
    payloadDigest: readBoundedString(
      object.payloadDigest,
      `${path}.payloadDigest`,
      200,
    ),
    idempotencyKey: readBoundedString(
      object.idempotencyKey,
      `${path}.idempotencyKey`,
      512,
    ),
  };
}

const MEMORY_INTENT_KEYS = [
  "kind",
  "providerId",
  "scope",
  "payload",
  "approvedRecordId",
  "approvedRecordRevisionId",
  "approvedProposalRevisionId",
  "approvedProposalDigest",
  "payloadDigest",
  "idempotencyKey",
] as const;

const POLICY_INTENT_KEYS = [
  "kind",
  "policyRef",
  "expectedCurrentRevisionId",
  "revision",
  "approvedRecordId",
  "approvedRecordRevisionId",
  "approvedProposalRevisionId",
  "approvedProposalDigest",
  "payloadDigest",
  "idempotencyKey",
] as const;

const TRAIT_INTENT_KEYS = [
  "kind",
  "traitRef",
  "expectedCurrentRevisionId",
  "revision",
  "approvedRecordId",
  "approvedRecordRevisionId",
  "approvedProposalRevisionId",
  "approvedProposalDigest",
  "payloadDigest",
  "idempotencyKey",
] as const;

export function parseMemoryWriteInput(
  value: unknown,
  path = "payload",
): MemoryWriteInput {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    [
      "kind",
      "claim",
      "category",
      "content",
      "scope",
      "provenance",
      "evidenceRefs",
      "occurredAt",
      "recordedAt",
      "applicability",
      "contentMediaType",
      "relatedEntityIds",
      "relatedGoalIds",
      "confidence",
      "freshness",
      "supersedes",
      "derivedFrom",
      "idempotencyKey",
    ],
    path,
  );
  // Reuse the learning parsers for shared fields and let the Memory provider
  // own the full canonical validation at write time.
  return deepFreeze({
    kind: readOneOf<MemoryRecordKind>(
      object.kind,
      MEMORY_RECORD_KINDS,
      `${path}.kind`,
    ),
    claim: readOneOf(
      object.claim,
      LEARNING_CLAIM_KINDS,
      `${path}.claim`,
    ),
    category: readBoundedString(
      object.category,
      `${path}.category`,
      MAX_CATEGORY_CHARS,
    ),
    content: readBoundedString(
      object.content,
      `${path}.content`,
      MAX_CONTENT_CHARS,
    ),
    scope: parseResourceScope(object.scope, `${path}.scope`),
    provenance: parseProvenance(object.provenance, `${path}.provenance`),
    evidenceRefs: readBoundedArray(
      object.evidenceRefs ?? [],
      `${path}.evidenceRefs`,
      MAX_EVIDENCE_TOTAL,
    ).map((entry, index) =>
      parseEvidenceRef(entry, `${path}.evidenceRefs[${index}]`),
    ),
    occurredAt: readNonNegativeInteger(
      object.occurredAt,
      `${path}.occurredAt`,
    ),
    ...(object.recordedAt === undefined
      ? {}
      : {
          recordedAt: readNonNegativeInteger(
            object.recordedAt,
            `${path}.recordedAt`,
          ),
        }),
    ...(object.applicability === undefined
      ? {}
      : {
          applicability: parseApplicability(
            object.applicability,
            `${path}.applicability`,
          ),
        }),
    ...(object.contentMediaType === undefined
      ? {}
      : {
          contentMediaType: readOneOf(
            object.contentMediaType,
            ["text/plain", "application/json"] as const,
            `${path}.contentMediaType`,
          ),
        }),
    ...(object.relatedEntityIds === undefined
      ? {}
      : {
          relatedEntityIds: parseRelatedIds(
            object.relatedEntityIds,
            `${path}.relatedEntityIds`,
          ),
        }),
    ...(object.relatedGoalIds === undefined
      ? {}
      : {
          relatedGoalIds: parseRelatedIds(
            object.relatedGoalIds,
            `${path}.relatedGoalIds`,
          ),
        }),
    ...(object.confidence === undefined
      ? {}
      : {
          confidence: parseConfidence(
            object.confidence,
            `${path}.confidence`,
          ),
        }),
    ...(object.freshness === undefined
      ? {}
      : {
          freshness: parseFreshness(
            object.freshness,
            `${path}.freshness`,
          ),
        }),
    ...(object.supersedes === undefined
      ? {}
      : {
          supersedes: parseExactMemoryRef(
            object.supersedes,
            `${path}.supersedes`,
          ),
        }),
    ...(object.derivedFrom === undefined
      ? {}
      : {
          derivedFrom: readBoundedArray(
            object.derivedFrom,
            `${path}.derivedFrom`,
            MAX_RELATED_IDS,
          ).map((entry, index) =>
            parseExactMemoryRef(
              entry,
              `${path}.derivedFrom[${index}]`,
            ),
          ),
        }),
    ...(object.idempotencyKey === undefined
      ? {}
      : {
          idempotencyKey: readBoundedString(
            object.idempotencyKey,
            `${path}.idempotencyKey`,
            512,
          ),
        }),
  });
}

export function parseLearningWriteIntent(
  value: unknown,
  path = "intent",
): LearningWriteIntent {
  const object = readRecord(value, path);
  const base = parseIntentBase(object, path);
  if (object.kind === "memory-write") {
    assertKnownKeys(object, MEMORY_INTENT_KEYS, path);
    const payload = parseMemoryWriteInput(object.payload, `${path}.payload`);
    const digest = memoryPayloadDigest(payload);
    if (digest !== base.payloadDigest) {
      throw invalid(`${path}.payloadDigest`, "does not match the payload");
    }
    return deepFreeze({
      ...base,
      kind: "memory-write",
      providerId: readBoundedString(
        object.providerId,
        `${path}.providerId`,
        MAX_ID_CHARS,
      ),
      scope: parseResourceScope(object.scope, `${path}.scope`),
      payload,
    }) as LearningMemoryWriteIntent;
  }
  if (object.kind === "stock-policy-revision") {
    assertKnownKeys(object, POLICY_INTENT_KEYS, path);
    const policyRef = parseResourceRef(object.policyRef, `${path}.policyRef`);
    if (policyRef.resourceType !== "stock-policy") {
      throw invalid(
        `${path}.policyRef.resourceType`,
        'must be "stock-policy"',
      );
    }
    const expectedCurrentRevisionId = readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    );
    const revision = parseStockPolicyRevision(
      object.revision,
      `${path}.revision`,
    );
    if (
      sha256Digest({ policyRef, expectedCurrentRevisionId, revision }) !==
      base.payloadDigest
    ) {
      throw invalid(`${path}.payloadDigest`, "does not match the payload");
    }
    return deepFreeze({
      ...base,
      kind: "stock-policy-revision",
      policyRef,
      expectedCurrentRevisionId,
      revision,
    }) as LearningStockPolicyWriteIntent;
  }
  if (object.kind === "behavioral-trait-revision") {
    assertKnownKeys(object, TRAIT_INTENT_KEYS, path);
    const traitRef = parseResourceRef(object.traitRef, `${path}.traitRef`);
    if (traitRef.resourceType !== "behavioral-trait") {
      throw invalid(
        `${path}.traitRef.resourceType`,
        'must be "behavioral-trait"',
      );
    }
    const expectedCurrentRevisionId = readBoundedString(
      object.expectedCurrentRevisionId,
      `${path}.expectedCurrentRevisionId`,
      MAX_ID_CHARS,
    );
    const revision = parseBehavioralTraitRevision(
      object.revision,
      `${path}.revision`,
    );
    if (
      sha256Digest({ traitRef, expectedCurrentRevisionId, revision }) !==
      base.payloadDigest
    ) {
      throw invalid(`${path}.payloadDigest`, "does not match the payload");
    }
    return deepFreeze({
      ...base,
      kind: "behavioral-trait-revision",
      traitRef,
      expectedCurrentRevisionId,
      revision,
    }) as LearningBehavioralTraitWriteIntent;
  }
  throw invalid(
    `${path}.kind`,
    "must be memory-write, stock-policy-revision or behavioral-trait-revision",
  );
}

const REVIEW_KEYS = [
  "status",
  "decidedAt",
  "actorId",
  "reason",
  "approvedRecordRevisionId",
  "proposalDigest",
] as const;

export function parseLearningReview(
  value: unknown,
  path = "review",
): LearningReview {
  const object = readRecord(value, path);
  assertKnownKeys(object, REVIEW_KEYS, path);
  const status = readOneOf(
    object.status,
    LEARNING_REVIEW_STATUSES,
    `${path}.status`,
  );
  const decidedAt =
    object.decidedAt === undefined
      ? undefined
      : readNonNegativeInteger(object.decidedAt, `${path}.decidedAt`);
  const actorId = readOptionalString(object, "actorId", path, MAX_ID_CHARS);
  const reason = readOptionalString(
    object,
    "reason",
    path,
    MAX_REASON_CHARS,
  );
  const approvedRecordRevisionId = readOptionalString(
    object,
    "approvedRecordRevisionId",
    path,
    MAX_ID_CHARS,
  );
  const proposalDigest = readOptionalString(
    object,
    "proposalDigest",
    path,
    200,
  );
  if (status === "pending") {
    if (
      decidedAt !== undefined ||
      reason !== undefined ||
      approvedRecordRevisionId !== undefined ||
      proposalDigest !== undefined
    ) {
      throw invalid(
        `${path}.status`,
        "pending must not carry decision fields",
      );
    }
  } else if (decidedAt === undefined) {
    throw invalid(`${path}.decidedAt`, "is required for a decision");
  }
  if (status === "accepted") {
    if (approvedRecordRevisionId === undefined) {
      throw invalid(
        `${path}.approvedRecordRevisionId`,
        "is required for an accepted review",
      );
    }
    if (proposalDigest === undefined) {
      throw invalid(
        `${path}.proposalDigest`,
        "is required for an accepted review",
      );
    }
  } else if (
    approvedRecordRevisionId !== undefined ||
    proposalDigest !== undefined
  ) {
    throw invalid(
      `${path}.status`,
      "only an accepted review carries approval identity",
    );
  }
  return deepFreeze({
    status,
    ...(decidedAt === undefined ? {} : { decidedAt }),
    ...(actorId === undefined ? {} : { actorId }),
    ...(reason === undefined ? {} : { reason }),
    ...(approvedRecordRevisionId === undefined
      ? {}
      : { approvedRecordRevisionId }),
    ...(proposalDigest === undefined ? {} : { proposalDigest }),
  });
}

const APPLICATION_KEYS = [
  "status",
  "intent",
  "targetRef",
  "appliedAt",
  "diagnostic",
  "errorCode",
  "message",
  "retryable",
  "noEffectProven",
] as const;

export function parseLearningApplication(
  value: unknown,
  path = "application",
): LearningApplication {
  const object = readRecord(value, path);
  assertKnownKeys(object, APPLICATION_KEYS, path);
  const status = readOneOf(
    object.status,
    LEARNING_APPLICATION_STATUSES,
    `${path}.status`,
  );
  if (status === "not_applied") {
    if (object.intent !== undefined || object.targetRef !== undefined) {
      throw invalid(`${path}.status`, "not_applied must not carry a target");
    }
    return deepFreeze({ status: "not_applied" });
  }
  if (object.intent === undefined) {
    throw invalid(`${path}.intent`, `is required for ${status}`);
  }
  const intent = parseLearningWriteIntent(object.intent, `${path}.intent`);
  if (status === "applying") {
    return deepFreeze({ status: "applying", intent });
  }
  if (status === "applied") {
    return deepFreeze({
      status: "applied",
      intent,
      targetRef: parseResourceRef(object.targetRef, `${path}.targetRef`),
      appliedAt: readNonNegativeInteger(
        object.appliedAt,
        `${path}.appliedAt`,
      ),
    });
  }
  if (status === "unknown") {
    return deepFreeze({
      status: "unknown",
      intent,
      diagnostic: readBoundedString(
        object.diagnostic,
        `${path}.diagnostic`,
        MAX_DIAGNOSTIC_CHARS,
      ),
    });
  }
  return deepFreeze({
    status: "failed",
    intent,
    errorCode: readBoundedString(
      object.errorCode,
      `${path}.errorCode`,
      MAX_ID_CHARS,
    ),
    message: readBoundedString(
      object.message,
      `${path}.message`,
      MAX_DIAGNOSTIC_CHARS,
    ),
    retryable: readBoolean(object.retryable, `${path}.retryable`),
    noEffectProven: readBoolean(
      object.noEffectProven,
      `${path}.noEffectProven`,
    ),
  });
}

function parseRevision(
  value: unknown,
  path: string,
): LearningRecordRevision {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    ["id", "revision", "supersedes", "createdAt", "proposal", "review", "application"],
    path,
  );
  const revision = readNonNegativeInteger(object.revision, `${path}.revision`);
  const id = readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS);
  if (id !== `r${revision}`) {
    throw invalid(`${path}.id`, "must equal r<revision>");
  }
  const supersedes = readOptionalString(
    object,
    "supersedes",
    path,
    MAX_ID_CHARS,
  );
  return deepFreeze({
    id,
    revision,
    ...(supersedes === undefined ? {} : { supersedes }),
    createdAt: readNonNegativeInteger(object.createdAt, `${path}.createdAt`),
    proposal: parseLearningProposal(object.proposal, `${path}.proposal`),
    review: parseLearningReview(object.review, `${path}.review`),
    application: parseLearningApplication(
      object.application,
      `${path}.application`,
    ),
  });
}

function assertIntentInvariants(
  recordId: string,
  revision: LearningRecordRevision,
  ownerScope: ResourceScope,
): void {
  const application = revision.application;
  if (application.status === "not_applied") {
    return;
  }
  if (revision.review.status !== "accepted") {
    throw invalid(
      "application.status",
      "a target application requires an accepted review",
    );
  }
  const intent = application.intent;
  if (
    intent.approvedRecordId !== recordId ||
    intent.approvedProposalRevisionId !== revision.proposal.revisionId ||
    intent.approvedProposalDigest !== revision.proposal.digest
  ) {
    throw invalid(
      "application.intent",
      "approval identity does not match this record proposal",
    );
  }
  if (intent.kind === "memory-write") {
    if (
      learningScopeKey(intent.scope) !== learningScopeKey(ownerScope)
    ) {
      throw invalid(
        "application.intent.scope",
        "must exactly match the learning owner scope",
      );
    }
    if (
      learningScopeKey(intent.payload.scope) !== learningScopeKey(ownerScope)
    ) {
      throw invalid(
        "application.intent.payload.scope",
        "must exactly match the learning owner scope",
      );
    }
  }
}

function assertProposalStable(
  revisions: readonly LearningRecordRevision[],
): void {
  const first = revisions[0]!;
  const proposalJson = canonicalJson(first.proposal);
  for (const revision of revisions) {
    if (canonicalJson(revision.proposal) !== proposalJson) {
      throw invalid(
        `revisions[${revision.revision - 1}].proposal`,
        "must stay identical across record revisions",
      );
    }
  }
}

function assertTransition(
  previous: LearningRecordRevision,
  next: LearningRecordRevision,
): void {
  if (previous.review.status === "rejected") {
    throw invalid(
      `revisions[${next.revision - 1}].review.status`,
      "a rejected candidate cannot be revised",
    );
  }
  if (
    previous.review.status === "pending" &&
    next.review.status === "pending"
  ) {
    // possible only when adding an application-less revision; disallow to keep
    // the lifecycle single-purpose.
    throw invalid(
      `revisions[${next.revision - 1}].review.status`,
      "must record a review decision",
    );
  }
  if (
    previous.review.status === "accepted" &&
    next.review.status !== "accepted"
  ) {
    throw invalid(
      `revisions[${next.revision - 1}].review.status`,
      "an accepted review cannot change",
    );
  }
  if (
    next.review.status === "accepted" &&
    previous.review.status !== "accepted" &&
    next.review.approvedRecordRevisionId !== previous.id
  ) {
    throw invalid(
      `revisions[${next.revision - 1}].review.approvedRecordRevisionId`,
      "must name the reviewed candidate revision",
    );
  }
  if (
    next.review.status === "accepted" &&
    next.review.proposalDigest !== next.proposal.digest
  ) {
    throw invalid(
      `revisions[${next.revision - 1}].review.proposalDigest`,
      "does not match the proposal digest",
    );
  }

  const before = previous.application.status;
  const after = next.application.status;
  const allowed: Record<typeof before, readonly (typeof after)[]> = {
    not_applied: ["not_applied", "applying", "applied", "unknown", "failed"],
    applying: ["applying", "applied", "unknown", "failed"],
    applied: ["applied"],
    unknown: ["unknown", "applying", "applied", "failed"],
    failed: ["failed", "applying", "applied"],
  };
  if (!allowed[before].includes(after)) {
    throw invalid(
      `revisions[${next.revision - 1}].application.status`,
      `cannot transition from ${before} to ${after}`,
    );
  }
  if (
    previous.application.status !== "not_applied" &&
    next.application.status !== "not_applied" &&
    canonicalJson(previous.application.intent) !==
      canonicalJson(next.application.intent)
  ) {
    throw invalid(
      `revisions[${next.revision - 1}].application.intent`,
      "must stay frozen across a retry",
    );
  }
}

export function parseLearningRecord(
  value: unknown,
  path = "learningRecord",
): LearningRecord {
  const object = readRecord(value, path);
  assertKnownKeys(
    object,
    ["id", "ownerScope", "createdAt", "revisions", "currentRevisionId"],
    path,
  );
  const id = readBoundedString(object.id, `${path}.id`, MAX_ID_CHARS);
  const ownerScope = parseResourceScope(object.ownerScope, `${path}.ownerScope`);
  const revisions = readBoundedArray(
    object.revisions,
    `${path}.revisions`,
    MAX_REVISIONS,
  ).map((entry, index) =>
    parseRevision(entry, `${path}.revisions[${index}]`),
  );
  if (revisions.length === 0) {
    throw invalid(`${path}.revisions`, "must contain at least one revision");
  }
  const currentRevisionId = readBoundedString(
    object.currentRevisionId,
    `${path}.currentRevisionId`,
    MAX_ID_CHARS,
  );
  revisions.forEach((revision, index) => {
    const expectedRevision = index + 1;
    if (revision.revision !== expectedRevision) {
      throw invalid(
        `${path}.revisions[${index}].revision`,
        `must be ${expectedRevision}`,
      );
    }
    if (index > 0 && revision.supersedes !== revisions[index - 1]!.id) {
      throw invalid(
        `${path}.revisions[${index}].supersedes`,
        "must name the previous revision",
      );
    }
    if (index === 0 && revision.supersedes !== undefined) {
      throw invalid(
        `${path}.revisions[0].supersedes`,
        "must be absent from the first revision",
      );
    }
  });
  assertProposalStable(revisions);
  const first = revisions[0]!;
  if (
    first.review.status !== "pending" ||
    first.application.status !== "not_applied"
  ) {
    throw invalid(
      `${path}.revisions[0]`,
      "must start pending with no applied target",
    );
  }
  for (let index = 1; index < revisions.length; index += 1) {
    assertTransition(revisions[index - 1]!, revisions[index]!);
  }
  for (const revision of revisions) {
    assertIntentInvariants(id, revision, ownerScope);
  }
  const current = revisions.find(
    (revision) => revision.id === currentRevisionId,
  );
  if (current === undefined) {
    throw invalid(`${path}.currentRevisionId`, "does not name a revision");
  }
  if (current !== revisions[revisions.length - 1]) {
    throw invalid(
      `${path}.currentRevisionId`,
      "must name the latest revision",
    );
  }
  return deepFreeze({
    id,
    ownerScope,
    createdAt: readNonNegativeInteger(
      object.createdAt,
      `${path}.createdAt`,
    ),
    revisions,
    currentRevisionId,
  });
}

export const LEARNING_REVIEW_ACTIONS = ["accept", "reject", "defer"] as const;

export type LearningReviewAction =
  (typeof LEARNING_REVIEW_ACTIONS)[number];

export const LEARNING_REVIEW_REQUEST_KEYS = [
  "ref",
  "expectedProposalHash",
  "action",
  "reason",
  "expectedCurrentRevisionId",
] as const;

export interface LearningReviewRequest {
  readonly ref: ResourceRef;
  readonly expectedProposalHash: string;
  readonly action: LearningReviewAction;
  readonly reason?: string;
  readonly expectedCurrentRevisionId?: string;
}

export function parseLearningReviewRequest(
  value: unknown,
  path = "review",
): LearningReviewRequest {
  const object = readRecord(value, path);
  assertKnownKeys(object, LEARNING_REVIEW_REQUEST_KEYS, path);
  const ref = parseResourceRef(object.ref, `${path}.ref`);
  if (ref.resourceType !== "learning-record") {
    throw invalid(`${path}.ref.resourceType`, 'must be "learning-record"');
  }
  if (ref.revision === undefined) {
    throw invalid(
      `${path}.ref.revision`,
      "must anchor the exact candidate revision",
    );
  }
  return deepFreeze({
    ref,
    expectedProposalHash: readBoundedString(
      object.expectedProposalHash,
      `${path}.expectedProposalHash`,
      200,
    ),
    action: readOneOf(
      object.action,
      LEARNING_REVIEW_ACTIONS,
      `${path}.action`,
    ),
    reason: readOptionalString(
      object,
      "reason",
      path,
      MAX_REASON_CHARS,
    ),
    expectedCurrentRevisionId: readOptionalString(
      object,
      "expectedCurrentRevisionId",
      path,
      MAX_ID_CHARS,
    ),
  });
}

