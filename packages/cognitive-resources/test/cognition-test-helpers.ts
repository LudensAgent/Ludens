/**
 * Shared fixtures for L5.5 cognition tests. Keeping them here avoids
 * redefining the same evidence, module and project shapes in every test file.
 */

import assert from "node:assert/strict";

import {
  DomainProviderError,
  type EvidenceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  DEFAULT_COGNITIVE_BUDGET,
  createProject,
  type CognitiveBudget,
  type CognitiveContextContribution,
  type CognitiveContextRequest,
  type CognitiveEvaluationResult,
  type CognitiveEventResult,
  type CognitiveFinding,
  type CognitiveModule,
  type CognitiveReflectionResult,
  type CognitiveRegistry,
  type CognitiveProject,
  type Milestone,
  type ProgressMetric,
  type ProjectBlocker,
  type ProjectProgress,
} from "@ludensagent/cognitive-resources/cognition";

export const SCOPE: ResourceScope = {
  type: "project",
  projectId: "project-1",
};

export function evidence(id: string, excerpt = `evidence ${id}`): EvidenceRef {
  return {
    id,
    source: {
      providerId: "world:test",
      resourceType: "observation",
      resourceId: `obs-${id}`,
    },
    relation: "supports",
    excerpt,
  };
}

export function expectInvalid(
  action: () => unknown,
  path: string,
  caseId: string,
): void {
  try {
    action();
  } catch (error) {
    assert.ok(
      error instanceof DomainProviderError,
      `${caseId}: expected DomainProviderError`,
    );
    assert.equal(error.code, "invalid_input", `${caseId}: error code`);
    assert.equal(
      String(error.details?.field ?? "").startsWith(path),
      true,
      `${caseId}: field path ${String(error.details?.field)} should start with ${path}`,
    );
    return;
  }
  assert.fail(`${caseId}: expected invalid_input`);
}

export function expectNotFound(
  action: () => unknown,
  caseId: string,
): void {
  try {
    action();
  } catch (error) {
    assert.ok(
      error instanceof DomainProviderError,
      `${caseId}: expected DomainProviderError`,
    );
    assert.equal(error.code, "not_found", `${caseId}: error code`);
    return;
  }
  assert.fail(`${caseId}: expected not_found`);
}

export function budget(
  overrides: Partial<CognitiveBudget> = {},
): CognitiveBudget {
  return { ...DEFAULT_COGNITIVE_BUDGET, ...overrides };
}

export const FINDING: CognitiveFinding = {
  id: "f1",
  kind: "observation",
  summary: "a finding",
  references: [evidence("e1")],
  confidence: { kind: "qualitative", level: "medium" },
  freshness: { status: "recent", verifiedAt: 1 },
};

export const CONTRIBUTION: CognitiveContextContribution = {
  summary: "summary",
  findings: [FINDING],
  references: [evidence("e2")],
  state: {
    headline: "project active",
    projectId: "project-1",
    status: "active",
  },
  followUp: [
    {
      id: "q1",
      purpose: "read project",
      resource: {
        providerId: "cognitive",
        resourceType: "project",
        resourceId: "project-1",
      },
    },
  ],
};

export const EVALUATION_RESULT: CognitiveEvaluationResult = {
  status: "complete",
  summary: "done",
  findings: [FINDING],
  references: [evidence("e3")],
  confidence: { kind: "numeric", value: 0.5 },
};

export interface TestModuleOptions {
  readonly id?: string;
  readonly contribution?: (
    request: CognitiveContextRequest,
  ) => Promise<CognitiveContextContribution>;
  readonly evaluation?: () => Promise<CognitiveEvaluationResult>;
  readonly event?: () => Promise<CognitiveEventResult | void>;
  readonly reflect?: () => Promise<CognitiveReflectionResult>;
  readonly initialize?: () => Promise<void>;
  readonly dispose?: () => Promise<void>;
}

export function createTestModule(
  options: TestModuleOptions = {},
): CognitiveModule {
  const module: CognitiveModule = {
    descriptor: {
      id: options.id ?? "m1",
      version: "1.0.0",
      purposes: ["project"],
    },
    async initialize() {
      await options.initialize?.();
    },
    async contributeContext(request) {
      return options.contribution === undefined
        ? CONTRIBUTION
        : options.contribution(request);
    },
    async evaluate() {
      return options.evaluation === undefined
        ? EVALUATION_RESULT
        : options.evaluation();
    },
    async dispose() {
      await options.dispose?.();
    },
  };
  if (options.event !== undefined) {
    module.handleEvent = options.event;
  }
  if (options.reflect !== undefined) {
    module.reflect = options.reflect;
  }
  return module;
}

export async function activateModule(
  registry: CognitiveRegistry,
  module: CognitiveModule,
): Promise<void> {
  registry.register(module);
  await registry.initialize(module.descriptor.id);
  registry.activate(module.descriptor.id);
}

export function knownMetric(
  asOf = 1,
  value = 0,
  total = value,
  evidenceRefs: readonly EvidenceRef[] = value > 0 ? [evidence(`m-${asOf}`)] : [],
  unit?: string,
): ProgressMetric {
  return {
    status: "known",
    value,
    total,
    ...(unit === undefined ? {} : { unit }),
    asOf,
    evidence: evidenceRefs,
  };
}

export function unknownMetric(asOf = 1): ProgressMetric {
  return { status: "unknown", asOf, evidence: [] };
}

export function progress(
  asOf = 1,
  overrides: Partial<ProjectProgress> = {},
): ProjectProgress {
  return {
    activity: unknownMetric(asOf),
    coverage: unknownMetric(asOf),
    outcome: unknownMetric(asOf),
    ...overrides,
  };
}

export function milestone(
  id: string,
  status: Milestone["status"] = "pending",
  evidenceRefs: readonly EvidenceRef[] = [],
  reachedAt?: number,
): Milestone {
  return {
    id,
    title: id,
    status,
    evidence: evidenceRefs,
    ...(reachedAt === undefined ? {} : { reachedAt }),
  };
}

export function baseProject(): CognitiveProject {
  return createProject({
    id: "project-1",
    title: "Workshop",
    scope: { resourceScope: SCOPE },
    at: 1,
  });
}

export function openBlocker(
  id = "b1",
  openedAt = 1,
): ProjectBlocker {
  return {
    id,
    kind: "resource",
    status: "open",
    description: "missing",
    evidence: [],
    openedAt,
  };
}
