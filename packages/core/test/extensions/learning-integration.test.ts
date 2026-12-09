import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  createEconomicCognitionModule,
  createCognitiveLearningService,
  createInMemoryCognitiveAssetStorage,
  createJsonFileCognitiveAssetStorage,
  openCognitiveAssetStore,
  type CognitiveLearningService,
  type EconomicCognitionState,
  type EconomicExperience,
} from "@ludensagent/cognitive-resources/cognition";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import { createSqliteMemoryProvider } from "@ludensagent/cognitive-resources/memory-sqlite";
import {
  createCognitiveAnalysisPort,
} from "@ludensagent/core/extensions/cognitive-analysis.ts";
import {
  createLearningEvidenceBridge,
  type LearningEvidenceReader,
} from "@ludensagent/core/extensions/learning-evidence.ts";
import {
  createLearningTools,
  LEARNING_TOOL_NAMES,
} from "@ludensagent/core/extensions/learning-tools.ts";
import type {
  RegisteredTool,
  ToolCallContext,
} from "@ludensagent/core/tools/types.ts";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };
const PROVIDER_ID = "cognitive:assets";
const EVIDENCE_REF = {
  providerId: "execution:test",
  resourceType: "execution-report",
  resourceId: "exec-1",
  revision: "report-1",
} as const;

function reader(): LearningEvidenceReader {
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

function toolContext(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    sessionId: "ses_test",
    turnId: "turn_test",
    runId: "run_test",
    toolCallId: "call_test",
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function invoke(
  tools: readonly RegisteredTool[],
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const tool = tools.find((entry) => entry.name === name);
  assert.ok(tool !== undefined);
  const result = await tool.handler(args, toolContext());
  assert.equal(result.status, "completed", result.content);
  const parsed: unknown = JSON.parse(result.content);
  assert.equal(typeof parsed, "object");
  assert.notEqual(parsed, null);
  return parsed as Record<string, unknown>;
}

const PROPOSAL = {
  input: {
    summary: "the bounded action reported a cost of two units",
    claim: {
      kind: "interpretation",
      statement: "the action consumed two units in this environment",
      confidence: { kind: "qualitative", level: "low" },
    },
    unresolved: ["inventory delta was not observed"],
    target: {
      kind: "memory-write",
      memoryKind: "experience",
      category: "economic:action",
      content:
        "environment A: the bounded action reported a cost of two units; inventory delta unknown",
      occurredAt: 900,
      confidence: { kind: "qualitative", level: "low" },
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

async function withComposition(
  run: (context: {
    memory: MemoryProvider;
    tools: RegisteredTool[];
    evidence: ReturnType<typeof createLearningEvidenceBridge>;
    service: CognitiveLearningService;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-l56-"));
  const memory = await createSqliteMemoryProvider({
    filePath: join(directory, "memory.db"),
  });
  const storage = createJsonFileCognitiveAssetStorage({
    path: join(directory, "assets.json"),
    providerId: PROVIDER_ID,
  });
  const opened = openCognitiveAssetStore(storage);
  let tick = 1_000;
  let ids = 0;
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: SCOPE,
    actorId: "agent-1",
    memory,
    clock: () => {
      tick += 1;
      return tick;
    },
    generateId: () => `learning-${++ids}`,
  });
  const evidence = createLearningEvidenceBridge({
    readers: [reader()],
    scope: SCOPE,
    clock: () => 1_000,
  });
  const tools = createLearningTools({
    service,
    evidence,
    sessionId: "ses_test",
  });
  try {
    await run({ memory, tools, evidence, service });
  } finally {
    await memory.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

test("accepted learning is read by a later analysis", async () => {
  await withComposition(async ({ memory, tools }) => {
    const proposed = await invoke(
      tools,
      LEARNING_TOOL_NAMES.propose,
      PROPOSAL,
    );
    assert.equal(proposed.approvable, true);
    const recordRef = proposed.recordRef as {
      providerId: string;
      resourceType: string;
      resourceId: string;
      revision: string;
    };
    const accepted = await invoke(tools, LEARNING_TOOL_NAMES.review, {
      ref: recordRef,
      expectedProposalHash: proposed.proposalDigest,
      action: "accept",
    });
    assert.equal(accepted.applicationStatus, "applied");

    const retrieved = await memory.retrieve(
      { query: "bounded action", scope: SCOPE },
      { scope: SCOPE },
    );
    const summary = retrieved.items.find((item) =>
      item.summary.includes("environment A"),
    );
    assert.ok(summary !== undefined);
    const exact = await memory.read(
      { ref: summary.ref },
      { scope: SCOPE },
    );
    assert.ok(exact !== null);

    const experience: EconomicExperience = {
      id: exact.ref.resourceId,
      kind: "consumption",
      summary: exact.record.content,
      facts: exact.record.evidenceRefs,
      claim: exact.record.claim,
      provenance: {
        ...exact.record.provenance,
        sourceRef: {
          providerId: exact.ref.providerId,
          resourceType: exact.ref.resourceType,
          resourceId: exact.ref.resourceId,
          revision: exact.ref.revision,
        },
      },
      occurredAt: exact.record.occurredAt,
      scope: exact.record.scope,
      ...(exact.record.confidence === undefined
        ? {}
        : { confidence: exact.record.confidence }),
    };
    const state: EconomicCognitionState = {
      snapshots: [],
      experiences: [experience],
    };
    const analysis = createCognitiveAnalysisPort({
      scope: SCOPE,
      moduleFactories: new Map([
        [
          "economics",
          (resolvedState: unknown) =>
            createEconomicCognitionModule({
              readState: () => resolvedState as EconomicCognitionState,
            }),
        ],
      ]),
      resolveInputs: async () => ({
        states: new Map([["economics", state]]),
        retrievedRefs: [
          {
            providerId: exact.ref.providerId,
            resourceType: exact.ref.resourceType,
            resourceId: exact.ref.resourceId,
            ...(exact.ref.revision === undefined
              ? {}
              : { revision: exact.ref.revision }),
          },
        ],
        diagnostics: {
          completeness: "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: false,
          issues: [],
        },
      }),
      clock: () => 2_000,
    });
    const analyzed = await analysis.analyze({
      operation: "context",
      moduleIds: ["economics"],
      inputRefs: [
        {
          providerId: exact.ref.providerId,
          resourceType: exact.ref.resourceType,
          resourceId: exact.ref.resourceId,
          revision: exact.ref.revision,
        },
      ],
      topic: "cost of the bounded action",
    });
    assert.equal(analyzed.operation, "context");
    assert.equal(analyzed.status, "complete");
    assert.equal(analyzed.inputRefs.length, 1);
    assert.ok(
      analyzed.result.findings.some(
        (finding) =>
          finding.id.includes(exact.ref.resourceId) &&
          finding.summary.includes("environment A") &&
          finding.references.some(
            (reference) => reference.source.resourceId === "exec-1",
          ),
      ),
      JSON.stringify(analyzed.result.findings),
    );
  });
});

test("a missing evidence reader keeps the candidate unapprovable", async () => {
  await withComposition(async ({ tools, evidence }) => {
    const descriptor = await evidence.resolve({
      ref: {
        providerId: "world:test",
        resourceType: "world-fact",
        resourceId: "fact-1",
        revision: "rev-1",
      },
      sourceKind: "observation",
      relation: "observed_at",
    });
    assert.equal(descriptor.resolution, "unavailable");
    assert.equal(descriptor.claimOrigin, "unknown");

    const proposed = await invoke(tools, LEARNING_TOOL_NAMES.propose, {
      input: PROPOSAL.input,
      evidence: [
        {
          ref: descriptor.ref,
          sourceKind: "observation",
          relation: "observed_at",
        },
      ],
    });
    assert.equal(proposed.approvable, false);
    const tool = tools.find(
      (entry) => entry.name === LEARNING_TOOL_NAMES.review,
    );
    assert.ok(tool !== undefined);
    const result = await tool.handler(
      {
        ref: proposed.recordRef,
        expectedProposalHash: proposed.proposalDigest,
        action: "accept",
      },
      toolContext(),
    );
    assert.equal(result.status, "failed");
    assert.equal(result.metadata?.errorCode, "invalid_input");
  });
});

test("learning tools enforce session, argument, cancellation and response bounds", async () => {
  await withComposition(async ({ tools, service, evidence }) => {
    const proposeTool = tools.find(
      (entry) => entry.name === LEARNING_TOOL_NAMES.propose,
    );
    const reviewTool = tools.find(
      (entry) => entry.name === LEARNING_TOOL_NAMES.review,
    );
    assert.ok(proposeTool !== undefined);
    assert.ok(reviewTool !== undefined);

    const denied = await proposeTool.handler(
      PROPOSAL,
      toolContext({ sessionId: "ses_other" }),
    );
    assert.equal(denied.status, "failed");
    assert.equal(denied.metadata?.errorCode, "learning_access_denied");

    const invalid = await proposeTool.handler(
      { input: PROPOSAL.input, evidence: "not-an-array" },
      toolContext(),
    );
    assert.equal(invalid.status, "failed");
    assert.equal(invalid.metadata?.errorCode, "invalid_arguments");

    const controller = new AbortController();
    controller.abort();
    const cancelled = await proposeTool.handler(
      PROPOSAL,
      toolContext({ signal: controller.signal }),
    );
    assert.equal(cancelled.status, "cancelled");

    const missing = await reviewTool.handler(
      {
        ref: {
          providerId: PROVIDER_ID,
          resourceType: "learning-record",
          resourceId: "missing",
          revision: "r1",
        },
        expectedProposalHash: "sha256:missing",
        action: "reject",
      },
      toolContext(),
    );
    assert.equal(missing.status, "failed");
    assert.equal(missing.metadata?.errorCode, "not_found");

    const boundedTools = createLearningTools({
      service,
      evidence,
      sessionId: "ses_test",
      maxResponseBytes: 1,
    });
    const boundedPropose = boundedTools.find(
      (entry) => entry.name === LEARNING_TOOL_NAMES.propose,
    );
    assert.ok(boundedPropose !== undefined);
    const oversized = await boundedPropose.handler(PROPOSAL, toolContext());
    assert.equal(oversized.status, "failed", oversized.content);
    assert.equal(oversized.metadata?.errorCode, "response_budget_exceeded");
  });
});

test("a session-scoped learning service requires its own session binding", async () => {
  const storage = createInMemoryCognitiveAssetStorage({
    providerId: PROVIDER_ID,
  });
  const opened = openCognitiveAssetStore(storage);
  const service = createCognitiveLearningService({
    store: opened.store,
    storage,
    scope: { type: "session", sessionId: "ses_a" },
    clock: () => 1_000,
    generateId: () => "learning-session",
  });
  const evidence = createLearningEvidenceBridge({
    readers: [reader()],
    scope: { type: "session", sessionId: "ses_a" },
    clock: () => 1_000,
  });
  assert.throws(
    () => createLearningTools({ service, evidence }),
    /requires a bound sessionId/,
  );
  assert.throws(
    () => createLearningTools({ service, evidence, sessionId: "ses_b" }),
    /does not match the trusted session scope/,
  );
  const tools = createLearningTools({
    service,
    evidence,
    sessionId: "ses_a",
  });
  const proposeTool = tools.find(
    (entry) => entry.name === LEARNING_TOOL_NAMES.propose,
  );
  assert.ok(proposeTool !== undefined);
  const denied = await proposeTool.handler(
    PROPOSAL,
    toolContext({ sessionId: "ses_b" }),
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "learning_access_denied");
});
