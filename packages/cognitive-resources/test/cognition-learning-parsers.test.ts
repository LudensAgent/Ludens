import assert from "node:assert/strict";
import { test } from "node:test";

import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import {
  computeProposalDigest,
  parseLearningApplication,
  parseLearningEvidenceDescriptor,
  parseLearningProposal,
  parseLearningProposalInput,
  parseLearningRecord,
  parseLearningReview,
  parseLearningReviewRequest,
  parseLearningWriteIntent,
  parseMemoryWriteInput,
} from "@ludensagent/cognitive-resources/cognition/learning/validation";
import {
  memoryPayloadDigest,
} from "@ludensagent/cognitive-resources/cognition/learning/canonical";

const SOURCE = {
  providerId: "execution:test",
  resourceType: "execution-report",
  resourceId: "exec-1",
  revision: "report-1",
};

const EVIDENCE = {
  sourceKind: "execution-report",
  ref: SOURCE,
  relation: "supports",
  occurredAt: 900,
  recordedAt: 1_000,
  resolution: "resolved",
  claimOrigin: "reported",
  completeness: "complete",
};

const MEMORY_INPUT = {
  summary: "summary",
  claim: {
    kind: "interpretation",
    statement: "statement",
    confidence: { kind: "qualitative", level: "low" },
  },
  applicability: { gameVersion: "1.0", worldId: "world-1" },
  hypothesis: "hypothesis",
  unresolved: ["unknown item"],
  associations: {
    projectRef: {
      providerId: "cognitive",
      resourceType: "project",
      resourceId: "project-1",
      revision: "p1",
    },
    planRef: {
      providerId: "cognitive",
      resourceType: "plan",
      resourceId: "plan-1",
      revision: "rev-1",
    },
    skillRef: {
      providerId: "skills",
      resourceType: "skill",
      resourceId: "skill-1",
      contentHash: "sha256:abc",
    },
  },
  target: {
    kind: "memory-write",
    memoryKind: "experience",
    category: "episodic",
    content: "content",
    contentMediaType: "text/plain",
    occurredAt: 900,
    confidence: { kind: "qualitative", level: "low" },
    freshness: { status: "historical", recordedAt: 900 },
    applicability: { gameVersion: "1.0" },
    relatedEntityIds: ["entity-1"],
    relatedGoalIds: ["goal-1"],
    supersedes: {
      providerId: "memory:fake",
      resourceType: "memory",
      resourceId: "mem-1",
      revision: "rev-1",
    },
    derivedFrom: [
      {
        providerId: "memory:fake",
        resourceType: "memory",
        resourceId: "mem-2",
        contentHash: "sha256:def",
      },
    ],
  },
};

const POLICY_TARGET = {
  kind: "stock-policy-revision",
  policyRef: {
    providerId: "cognitive",
    resourceType: "stock-policy",
    resourceId: "policy-1",
    revision: "rev-1",
  },
  expectedCurrentRevisionId: "rev-1",
  revision: {
    id: "rev-2",
    revision: "2",
    status: "paused",
    targets: [],
    evidence: [],
    createdAt: 2,
  },
};

const TRAIT_TARGET = {
  kind: "behavioral-trait-revision",
  traitRef: {
    providerId: "cognitive",
    resourceType: "behavioral-trait",
    resourceId: "trait-1",
    revision: "rev-1",
  },
  expectedCurrentRevisionId: "rev-1",
  revision: {
    id: "rev-2",
    revision: "2",
    name: "cautious",
    statement: "keeps reserve",
    status: "active",
    supporting: [
      {
        id: "o1",
        kind: "supports",
        observation: "a",
        context: "building",
        evidence: [{ id: "e1", source: SOURCE, relation: "observed_at" }],
        at: 1,
      },
      {
        id: "o2",
        kind: "supports",
        observation: "b",
        context: "mining",
        evidence: [{ id: "e2", source: SOURCE, relation: "observed_at" }],
        at: 2,
      },
    ],
    counter: [],
    contexts: ["building", "mining"],
    confidence: { kind: "qualitative", level: "low" },
    lastReviewedAt: 2,
    sourceRefs: [],
    evidence: [],
    createdAt: 2,
  },
};

function proposalValue(input: unknown = MEMORY_INPUT, counterEvidence: readonly unknown[] = []) {
  const parsedInput = parseLearningProposalInput(input);
  const evidence = [parseLearningEvidenceDescriptor(EVIDENCE)];
  const counter = counterEvidence.map((entry, index) =>
    parseLearningEvidenceDescriptor(entry, `counterEvidence[${index}]`),
  );
  return {
    revisionId: "p1",
    revision: 1,
    input: parsedInput,
    evidence,
    counterEvidence: counter,
    recordedAt: 1_000,
    digest: computeProposalDigest({
      input: parsedInput,
      evidence,
      counterEvidence: counter,
      recordedAt: 1_000,
    }),
  };
}

function recordValue(overrides: Record<string, unknown> = {}) {
  const proposal = proposalValue();
  return {
    id: "learning-1",
    ownerScope: { type: "global" },
    createdAt: 1_000,
    revisions: [
      {
        id: "r1",
        revision: 1,
        createdAt: 1_000,
        proposal,
        review: { status: "pending" },
        application: { status: "not_applied" },
      },
    ],
    currentRevisionId: "r1",
    ...overrides,
  };
}

function memoryPayload() {
  return parseMemoryWriteInput({
    kind: "experience",
    claim: "fact",
    category: "episodic",
    content: "content",
    scope: { type: "global" },
    provenance: { kind: "agent_experience", recordedAt: 2 },
    evidenceRefs: [],
    occurredAt: 900,
    recordedAt: 2,
  });
}

function validIntent(proposal: ReturnType<typeof proposalValue>) {
  const payload = memoryPayload();
  return {
    kind: "memory-write",
    providerId: "memory:fake",
    scope: { type: "global" },
    payload,
    approvedRecordId: "learning-1",
    approvedRecordRevisionId: "r1",
    approvedProposalRevisionId: proposal.revisionId,
    approvedProposalDigest: proposal.digest,
    payloadDigest: memoryPayloadDigest(payload),
    idempotencyKey: "key",
  };
}

function expectInvalid(run: () => unknown, field: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof DomainProviderError);
    assert.equal(error.code, "invalid_input");
    assert.match(
      JSON.stringify(error.details),
      new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    return true;
  });
}

test("all three closed targets and optional proposal fields parse", () => {
  for (const input of [
    MEMORY_INPUT,
    { ...MEMORY_INPUT, target: POLICY_TARGET },
    { ...MEMORY_INPUT, target: TRAIT_TARGET },
  ]) {
    assert.ok(parseLearningProposalInput(input).target.kind);
  }
  const parsed = parseLearningProposalInput({
    ...MEMORY_INPUT,
    associations: {
      ...MEMORY_INPUT.associations,
      derivedFromCandidate: {
        providerId: "cognitive",
        resourceType: "learning-record",
        resourceId: "learning-0",
        revision: "r1",
      },
    },
  });
  assert.equal(parsed.associations?.projectRef?.revision, "p1");
  assert.equal(
    parsed.associations?.derivedFromCandidate?.resourceId,
    "learning-0",
  );
  assert.equal(parsed.unresolved.length, 1);
  assert.equal(
    parseLearningProposalInput({
      summary: "minimal",
      claim: { kind: "fact", statement: "statement" },
      unresolved: [],
      target: MEMORY_INPUT.target,
    }).hypothesis,
    undefined,
  );
});

test("invalid target and association shapes fail closed", () => {
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        target: { ...MEMORY_INPUT.target, kind: "shell" },
      }),
    "target.kind",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        target: {
          ...POLICY_TARGET,
          policyRef: { ...POLICY_TARGET.policyRef, resourceType: "plan" },
        },
      }),
    "policyRef.resourceType",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        target: {
          ...POLICY_TARGET,
          policyRef: { ...POLICY_TARGET.policyRef, revision: undefined },
        },
      }),
    "policyRef.revision",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        target: {
          ...TRAIT_TARGET,
          traitRef: { ...TRAIT_TARGET.traitRef, resourceType: "plan" },
        },
      }),
    "traitRef.resourceType",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        associations: {
          projectRef: {
            providerId: "cognitive",
            resourceType: "project",
            resourceId: "project-1",
          },
        },
      }),
    "associations.projectRef",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        associations: {
          derivedFromCandidate: {
            providerId: "cognitive",
            resourceType: "plan",
            resourceId: "plan-1",
            revision: "rev-1",
          },
        },
      }),
    "associations.derivedFromCandidate.resourceType",
  );
  expectInvalid(
    () =>
      parseLearningProposalInput({
        ...MEMORY_INPUT,
        associations: { extra: SOURCE },
      }),
    "associations.extra",
  );
});

test("evidence descriptors enforce origin and anchor invariants", () => {
  expectInvalid(
    () =>
      parseLearningEvidenceDescriptor({
        ...EVIDENCE,
        sourceKind: "execution-report",
        claimOrigin: "observed",
      }),
    "claimOrigin",
  );
  expectInvalid(
    () =>
      parseLearningEvidenceDescriptor({
        ...EVIDENCE,
        sourceKind: "observation",
        claimOrigin: "reported",
      }),
    "claimOrigin",
  );
  expectInvalid(
    () =>
      parseLearningEvidenceDescriptor({
        ...EVIDENCE,
        ref: {
          providerId: "execution:test",
          resourceType: "execution-report",
          resourceId: "exec-1",
        },
      }),
    "ref",
  );
  const unavailable = parseLearningEvidenceDescriptor({
    ...EVIDENCE,
    sourceKind: "observation",
    claimOrigin: "unknown",
    resolution: "unavailable",
    ref: {
      providerId: "world:test",
      resourceType: "observation",
      resourceId: "obs-1",
    },
  });
  assert.equal(unavailable.resolution, "unavailable");
});

test("proposal digest and duplicate-anchor rules fail closed", () => {
  const proposal = proposalValue();
  expectInvalid(
    () => parseLearningProposal({ ...proposal, digest: "sha256:wrong" }),
    "digest",
  );
  expectInvalid(
    () =>
      parseLearningProposal({
        ...proposal,
        counterEvidence: proposal.evidence,
      }),
    "evidence",
  );
  expectInvalid(
    () =>
      parseLearningProposal({
        ...proposal,
        evidence: Array.from({ length: 33 }, (_, index) => ({
          ...EVIDENCE,
          ref: { ...SOURCE, resourceId: `exec-${index}` },
        })),
      }),
    "evidence",
  );
  assert.equal(parseLearningProposal(proposal).digest, proposal.digest);
});

test("review and application parsers cover every state", () => {
  assert.equal(parseLearningReview({ status: "pending" }).status, "pending");
  assert.equal(
    parseLearningReview({
      status: "rejected",
      decidedAt: 2,
      actorId: "agent-1",
      reason: "insufficient evidence",
    }).status,
    "rejected",
  );
  assert.equal(
    parseLearningReview({
      status: "accepted",
      decidedAt: 2,
      approvedRecordRevisionId: "r1",
      proposalDigest: "sha256:x",
    }).status,
    "accepted",
  );
  expectInvalid(
    () => parseLearningReview({ status: "pending", decidedAt: 1 }),
    "status",
  );
  expectInvalid(
    () => parseLearningReview({ status: "accepted", decidedAt: 1 }),
    "approvedRecordRevisionId",
  );
  expectInvalid(
    () =>
      parseLearningReview({
        status: "rejected",
        decidedAt: 1,
        proposalDigest: "x",
      }),
    "status",
  );

  const proposal = proposalValue();
  const intent = validIntent(proposal);
  assert.equal(parseLearningWriteIntent(intent).kind, "memory-write");
  expectInvalid(
    () => parseLearningWriteIntent({ ...intent, payloadDigest: "sha256:no" }),
    "payloadDigest",
  );
  expectInvalid(
    () => parseLearningWriteIntent({ ...intent, kind: "shell" }),
    "kind",
  );

  const targetRef = {
    providerId: "memory:fake",
    resourceType: "memory",
    resourceId: "mem-1",
    revision: "rev-1",
  };
  for (const application of [
    { status: "not_applied" },
    { status: "applying", intent },
    { status: "applied", intent, targetRef, appliedAt: 3 },
    { status: "unknown", intent, diagnostic: "lost response" },
    {
      status: "failed",
      intent,
      errorCode: "invalid_input",
      message: "no effect",
      retryable: false,
      noEffectProven: true,
    },
  ]) {
    assert.equal(
      parseLearningApplication(application).status,
      application.status,
    );
  }
  expectInvalid(
    () => parseLearningApplication({ status: "not_applied", intent }),
    "status",
  );
  expectInvalid(
    () => parseLearningApplication({ status: "applying" }),
    "intent",
  );
});

test("record parser enforces chains and review transitions", () => {
  const record = parseLearningRecord(recordValue());
  assert.equal(record.currentRevisionId, "r1");

  const proposal = proposalValue();
  const acceptedReview = {
    status: "accepted",
    decidedAt: 2,
    approvedRecordRevisionId: "r1",
    proposalDigest: proposal.digest,
  };
  const pendingRecord = recordValue();
  const acceptedRecord = recordValue({
    revisions: [
      ...(pendingRecord.revisions as unknown[]),
      {
        id: "r2",
        revision: 2,
        supersedes: "r1",
        createdAt: 2,
        proposal,
        review: acceptedReview,
        application: { status: "applying", intent: validIntent(proposal) },
      },
    ],
    currentRevisionId: "r2",
  });
  assert.equal(parseLearningRecord(acceptedRecord).revisions.length, 2);

  const deferredRecord = recordValue({
    revisions: [
      ...(pendingRecord.revisions as unknown[]),
      {
        id: "r2",
        revision: 2,
        supersedes: "r1",
        createdAt: 2,
        proposal,
        review: { status: "deferred", decidedAt: 2 },
        application: { status: "not_applied" },
      },
    ],
    currentRevisionId: "r2",
  });
  const acceptedAfterDefer = recordValue({
    revisions: [
      ...(deferredRecord.revisions as unknown[]),
      {
        id: "r3",
        revision: 3,
        supersedes: "r2",
        createdAt: 3,
        proposal,
        review: { ...acceptedReview, approvedRecordRevisionId: "r2" },
        application: { status: "applying", intent: validIntent(proposal) },
      },
    ],
    currentRevisionId: "r3",
  });
  assert.equal(parseLearningRecord(acceptedAfterDefer).revisions.length, 3);

  expectInvalid(
    () =>
      parseLearningRecord(
        recordValue({ currentRevisionId: "r9" }),
      ),
    "currentRevisionId",
  );
  expectInvalid(
    () =>
      parseLearningRecord(
        recordValue({
          revisions: [
            {
              ...(recordValue().revisions[0] as Record<string, unknown>),
              id: "r2",
            },
          ],
        }),
      ),
    "revisions[0].id",
  );
  const deferredThenRejected = parseLearningRecord(
    recordValue({
      revisions: [
        ...(pendingRecord.revisions as unknown[]),
        {
          id: "r2",
          revision: 2,
          supersedes: "r1",
          createdAt: 2,
          proposal,
          review: { status: "deferred", decidedAt: 2 },
          application: { status: "not_applied" },
        },
        {
          id: "r3",
          revision: 3,
          supersedes: "r2",
          createdAt: 3,
          proposal,
          review: { status: "rejected", decidedAt: 3 },
          application: { status: "not_applied" },
        },
      ],
      currentRevisionId: "r3",
    }),
  );
  assert.equal(deferredThenRejected.revisions.at(-1)?.review.status, "rejected");
});

test("review request parser requires an exact candidate ref", () => {
  const request = parseLearningReviewRequest({
    ref: {
      providerId: "cognitive",
      resourceType: "learning-record",
      resourceId: "learning-1",
      revision: "r1",
    },
    expectedProposalHash: "sha256:x",
    action: "accept",
  });
  assert.equal(request.action, "accept");
  expectInvalid(
    () =>
      parseLearningReviewRequest({
        ref: {
          providerId: "cognitive",
          resourceType: "learning-record",
          resourceId: "learning-1",
        },
        expectedProposalHash: "sha256:x",
        action: "accept",
      }),
    "ref.revision",
  );
});
