/**
 * Minimal valid L5.5 assets shared by store, provider and integration tests.
 */

import type { ResourceRef } from "@ludensagent/cognitive-resources/contracts";
import {
  createAssessment,
  createBehavioralTrait,
  createBlueprint,
  createConstructionPlan,
  createDesignStudy,
  createPlan,
  createPlanAttempt,
  createProject,
  createStockPolicy,
  type Blueprint,
  type CognitiveAsset,
} from "@ludensagent/cognitive-resources/cognition";
import {
  computeProposalDigest,
  parseLearningProposalInput,
  parseLearningRecord,
} from "@ludensagent/cognitive-resources/cognition/learning/validation";
import type {
  LearningEvidenceDescriptor,
} from "@ludensagent/cognitive-resources/cognition/learning/types";
import { evidence } from "./cognition-test-helpers.ts";

export const PLAN_REF: ResourceRef = {
  providerId: "cognitive",
  resourceType: "plan",
  resourceId: "plan-1",
  revision: "rev-1",
};

export function project(
  id = "project-1",
  title = "Workshop",
  at = 1,
) {
  return createProject({
    id,
    title,
    scope: { resourceScope: { type: "project", projectId: id } },
    at,
  });
}

export function plan() {
  return createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [],
      createdAt: 1,
    },
  });
}

export function design() {
  return createDesignStudy({
    id: "study-1",
    revision: "study-r1",
    projectId: "project-1",
    requirements: [
      {
        id: "req-1",
        statement: "workshop fits",
        kind: "functional",
        priority: "required",
      },
    ],
    alternatives: [
      {
        id: "alt-1",
        title: "alt-1",
        summary: "alternative",
        coverage: [
          {
            requirementId: "req-1",
            status: "covered",
            evidence: [evidence("coverage")],
          },
        ],
        constraints: [],
        tradeoffs: [],
        risks: [],
        resourceEstimates: [],
        spatialRefs: [],
        evidence: [],
      },
    ],
    at: 1,
  });
}

export function blueprint(): Blueprint {
  return createBlueprint({
    id: "blueprint-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      intent: { statement: "build a workshop" },
      components: [],
      relations: [],
      representation: { kind: "topological", nodes: [] },
      provenance: {
        recordedAt: 1,
        requirementIds: [],
        spatialRefs: [],
        knowledgeRefs: [],
        evidence: [],
      },
      createdAt: 1,
    },
  });
}

export function construction(blueprintValue: Blueprint = blueprint()) {
  return createConstructionPlan({
    id: "construction-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      blueprint: blueprintValue,
      blueprintRef: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: blueprintValue.id,
        revision: "rev-1",
      },
      phases: [{ id: "phase-1", title: "build", order: 0 }],
      tasks: [{ id: "t1", phaseId: "phase-1", objective: "do it" }],
      resourceFacts: [],
      createdAt: 1,
    },
  });
}

export function stockPolicy() {
  return createStockPolicy({
    id: "policy-1",
    revision: {
      id: "policy-r1",
      revision: "v1",
      status: "active",
      targets: [],
      evidence: [evidence("policy")],
      createdAt: 1,
    },
  });
}

export function behavioralTrait() {
  return createBehavioralTrait({
    id: "trait-1",
    revision: {
      id: "trait-r1",
      revision: "v1",
      name: "careful",
      statement: "checks twice",
      status: "active",
      supporting: [
        {
          id: "s1",
          kind: "supports",
          observation: "checked twice at the mine",
          context: "mine",
          evidence: [evidence("mine")],
          at: 1,
        },
        {
          id: "s2",
          kind: "supports",
          observation: "checked twice at the base",
          context: "base",
          evidence: [evidence("base")],
          at: 2,
        },
      ],
      counter: [],
      contexts: ["mine", "base"],
      confidence: { kind: "qualitative", level: "medium" },
      lastReviewedAt: 2,
      sourceRefs: [],
      evidence: [evidence("review")],
      createdAt: 2,
    },
  });
}

export function assessment(projectId?: string) {
  return createAssessment({
    id: "assessment-1",
    kind: "plan",
    ...(projectId === undefined ? {} : { projectId }),
    target: PLAN_REF,
    summary: "compare plan to observed state",
    checks: [
      {
        id: "c1",
        statement: "plan matches",
        expected: "wall",
        observed: "wall",
        difference: "none",
        status: "verified",
        evidence: [evidence("check")],
        confidence: { kind: "unknown" },
      },
    ],
    confidence: { kind: "unknown" },
    at: 1,
  });
}

export function attempt(projectId?: string, id = "attempt-1") {
  return createPlanAttempt({
    id,
    ...(projectId === undefined ? {} : { projectId }),
    planRef: PLAN_REF,
    status: "completed",
    evidence: [evidence("execution")],
    outcome: [evidence("wall")],
    blockers: [],
    startedAt: 1,
    completedAt: 2,
  });
}

export function learningRecord() {
  const recordedAt = 1;
  const input = parseLearningProposalInput({
    summary: "one bounded action reported a cost",
    claim: {
      kind: "interpretation",
      statement: "the action consumed one unit in this environment",
    },
    unresolved: ["inventory delta was not observed"],
    target: {
      kind: "memory-write",
      memoryKind: "experience",
      category: "economic:action",
      content: "a bounded action reported one unit of cost",
      occurredAt: 1,
    },
  });
  const source: LearningEvidenceDescriptor = {
    sourceKind: "execution-report",
    ref: {
      providerId: "execution",
      resourceType: "execution-report",
      resourceId: "exec-1",
      revision: "report-1",
    },
    relation: "supports",
    recordedAt,
    resolution: "resolved",
    claimOrigin: "reported",
    completeness: "complete",
  };
  return parseLearningRecord({
    id: "learning-1",
    ownerScope: { type: "global" },
    createdAt: recordedAt,
    revisions: [
      {
        id: "r1",
        revision: 1,
        createdAt: recordedAt,
        proposal: {
          revisionId: "p1",
          revision: 1,
          input,
          evidence: [source],
          counterEvidence: [],
          recordedAt,
          digest: computeProposalDigest({
            input,
            evidence: [source],
            counterEvidence: [],
            recordedAt,
          }),
        },
        review: { status: "pending" },
        application: { status: "not_applied" },
      },
    ],
    currentRevisionId: "r1",
  });
}

export function allAssets(): readonly CognitiveAsset[] {
  const blueprintValue = blueprint();
  return [
    { type: "project", value: project() },
    { type: "plan", value: plan() },
    { type: "design", value: design() },
    { type: "blueprint", value: blueprintValue },
    { type: "construction-plan", value: construction(blueprintValue) },
    { type: "assessment", value: assessment("project-1") },
    { type: "plan-attempt", value: attempt() },
    { type: "stock-policy", value: stockPolicy() },
    { type: "behavioral-trait", value: behavioralTrait() },
    { type: "learning-record", value: learningRecord() },
  ];
}
