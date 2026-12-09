import assert from "node:assert/strict";
import test from "node:test";

import {
  createCognitiveLearningService,
  createInMemoryCognitiveAssetStorage,
  openCognitiveAssetStore,
  type LearningEvidenceDescriptor,
} from "@ludensagent/cognitive-resources/cognition";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import { DomainProviderError } from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
  MemoryReadResult,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory";
import {
  DEFAULT_FAST_REASONING_TEMPLATE,
  buildReasoningProfiles,
} from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import { createCognitiveLearningToolPackages } from "@ludensagent/core/tool-packages/index.ts";
import {
  createCognitiveAnalysisPort,
} from "@ludensagent/core/extensions/cognitive-analysis.ts";
import { createCognitiveTools } from "@ludensagent/core/extensions/cognitive-tools.ts";
import {
  createLearningEvidenceBridge,
  type LearningEvidenceReader,
} from "@ludensagent/core/extensions/learning-evidence.ts";
import { createLearningTools } from "@ludensagent/core/extensions/learning-tools.ts";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

const profiles = buildReasoningProfiles({
  provider: "fake",
  models: { fast: "fast-model", deliberate: "deliberate-model" },
  fast: {
    ...DEFAULT_FAST_REASONING_TEMPLATE,
    maxModelCalls: 8,
  },
});

const SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };
const EVIDENCE_REF = {
  providerId: "execution:test",
  resourceType: "execution-report",
  resourceId: "exec-1",
  revision: "report-1",
} as const;

function executionReader(): LearningEvidenceReader {
  return {
    sourceKind: "execution-report",
    providerIds: ["execution:test"],
    async read(ref) {
      return {
        ref,
        recordedAt: 1_000,
        occurredAt: 900,
        claimOrigin: "reported",
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
}

function fakeMemory(): MemoryProvider & { inputs: MemoryWriteInput[] } {
  const inputs: MemoryWriteInput[] = [];
  const byKey = new Map<string, MemoryExactRef>();
  let counter = 0;
  return {
    identity: {
      providerId: "memory:fake",
      domain: "memory",
      implementationVersion: "1.0.0",
      contractVersion: "0.2.0",
    },
    inputs,
    async health() {
      return { status: "healthy" };
    },
    async store(input): Promise<MemoryWriteResult> {
      const key = input.idempotencyKey;
      if (key !== undefined && byKey.has(key)) {
        return {
          ref: byKey.get(key)!,
          recordedAt: 2_000,
          deduplicated: true,
        };
      }
      counter += 1;
      const ref: MemoryExactRef = {
        providerId: "memory:fake",
        resourceType: "memory",
        resourceId: `mem-${counter}`,
        revision: `rev-${counter}`,
      };
      if (key !== undefined) {
        byKey.set(key, ref);
      }
      inputs.push(input);
      return { ref, recordedAt: 2_000 };
    },
    async read(): Promise<MemoryReadResult | null> {
      return null;
    },
    async retrieve(): Promise<MemoryQueryResult> {
      return {
        items: [],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      };
    },
  };
}

const PROPOSAL = {
  input: {
    summary: "the bounded action reported a cost of two units",
    claim: {
      kind: "interpretation",
      statement: "the action consumed two units in this environment",
    },
    unresolved: ["inventory delta was not observed"],
    target: {
      kind: "memory-write",
      memoryKind: "experience",
      category: "economic:action",
      content:
        "environment A: the bounded action reported a cost of two units",
      occurredAt: 900,
    },
  },
  evidence: [
    {
      ref: EVIDENCE_REF,
      sourceKind: "execution-report",
      relation: "supports",
    },
  ],
};

test("the runtime executes the progressive cognitive-learning package", async (t) => {
  const memory = fakeMemory();
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive:assets",
  });
  const opened = openCognitiveAssetStore(storage);
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: SCOPE,
    actorId: "agent-1",
    memory,
    clock: () => 3_000,
    generateId: () => "learning-1",
  });
  const evidence = createLearningEvidenceBridge({
    readers: [executionReader()],
    scope: SCOPE,
    clock: () => 1_000,
  });
  const analysisModule = {
    descriptor: { id: "economics", version: "1.0.0", purposes: ["project"] },
    async initialize() {},
    async contributeContext() {
      return {
        summary: "cost analysis summary",
        findings: [],
        references: [],
      };
    },
    async evaluate() {
      return {
        status: "complete" as const,
        summary: "cost evaluation",
        findings: [],
        references: [],
        confidence: { kind: "unknown" as const },
      };
    },
    async dispose() {},
  };
  const analysis = createCognitiveAnalysisPort({
    scope: SCOPE,
    moduleFactories: new Map([
      ["economics", () => analysisModule],
    ]),
    resolveInputs: async () => ({
      states: new Map([["economics", {}]]),
      retrievedRefs: [EVIDENCE_REF],
      diagnostics: {
        completeness: "complete",
        failedProviderIds: [],
        notQueriedProviderIds: [],
        truncated: false,
        issues: [],
      },
    }),
  });
  const tools = [
    ...createCognitiveTools({ port: analysis }),
    ...createLearningTools({ service, evidence }),
  ];

  const provider = createFakeProvider([
    toolResponse([
      {
        id: "call_load",
        name: "system_tools__load",
        arguments: { packageId: "cognitive-learning" },
      },
    ]),
    toolResponse([
      {
        id: "call_analyze",
        name: "cognitive__analyze",
        arguments: {
          operation: "context",
          moduleIds: ["economics"],
          inputRefs: [EVIDENCE_REF],
          topic: "cost of the bounded action",
        },
      },
    ]),
    toolResponse([
      {
        id: "call_propose",
        name: "learning__propose",
        arguments: PROPOSAL,
      },
    ]),
    (request) => {
      const toolMessage = [...request.messages]
        .reverse()
        .find((message) => message.role === "tool");
      assert.ok(toolMessage?.content !== undefined);
      const proposed: unknown = JSON.parse(toolMessage.content);
      assert.equal(typeof proposed, "object");
      const value = proposed as {
        recordRef: Record<string, unknown>;
        proposalDigest: string;
      };
      return toolResponse([
        {
          id: "call_review",
          name: "learning__review",
          arguments: {
            ref: value.recordRef,
            expectedProposalHash: value.proposalDigest,
            action: "accept",
          },
        },
      ]);
    },
    textResponse("done"),
  ]);
  const harness = await createRuntimeHarness(provider, profiles, {
    tools: {
      initial: tools,
      accessPolicy: {
        async check() {
          return { allowed: true };
        },
      },
    },
    toolPackages: {
      mode: "progressive",
      packages: createCognitiveLearningToolPackages(),
      residentToolNames: [],
    },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());
  await runtime.createSession({ worldSessionId: "world_l56" });
  const result = await runtime.run({
    trigger: { type: "user_input", content: "learn from the last action" },
    focus: {
      goal: { id: "goal_1", description: "Review the bounded action" },
      stateSummary: "Standing in the reference room",
      importantDecisions: [],
    },
  });
  assert.equal(result.status, "completed");
  assert.equal(provider.requests[0]?.tools.some(
    (tool) => tool.name === "cognitive__analyze",
  ), false);
  assert.ok(
    provider.requests[1]?.tools.some(
      (tool) => tool.name === "cognitive__analyze",
    ),
  );
  assert.ok(
    provider.requests[1]?.tools.some(
      (tool) => tool.name === "learning__propose",
    ),
  );
  assert.ok(
    provider.requests[2]?.tools.some(
      (tool) => tool.name === "cognitive__analyze",
    ),
  );
  const allRequestText = JSON.stringify(
    provider.requests.map((request) => request.messages),
  );
  assert.match(allRequestText, /cost analysis summary/);
  assert.equal(memory.inputs.length, 1);
  const lastRequestText = JSON.stringify(provider.requests.at(-1)?.messages);
  assert.match(lastRequestText, /"applicationStatus":"applied"/);
});

test("an aborted learning proposal is surfaced as cancelled", async () => {
  const memory = fakeMemory();
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: "cognitive:assets",
  });
  const opened = openCognitiveAssetStore(storage);
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: SCOPE,
    memory,
    clock: () => 3_000,
    generateId: () => "learning-cancel",
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    service.propose(
      {
        input: PROPOSAL.input,
        evidence: [
          {
            sourceKind: "execution-report",
            ref: EVIDENCE_REF,
            relation: "supports",
            recordedAt: 1_000,
            resolution: "resolved",
            claimOrigin: "reported",
            completeness: "complete",
          } satisfies LearningEvidenceDescriptor,
        ],
        counterEvidence: [],
      },
      { signal: controller.signal },
    ),
    (error: unknown) =>
      error instanceof DomainProviderError && error.code === "cancelled",
  );
  assert.equal(memory.inputs.length, 0);
});

