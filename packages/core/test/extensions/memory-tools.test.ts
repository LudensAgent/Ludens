import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DomainProviderError,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryCallContext,
  MemoryProvider,
  MemoryWriteInput,
  MemoryWriteResult,
} from "@ludensagent/cognitive-resources/memory";
import {
  createMemoryTools,
  DEFAULT_VOLATILE_MEMORY_WINDOW_MS,
  MEMORY_TOOL_NAMES,
} from "@ludensagent/core/extensions/memory-tools.ts";
import { createMemoryContextPort } from "@ludensagent/core/extensions/memory-context-adapter.ts";
import { createToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import {
  createAgentHarness,
  metadataOf,
  runInputOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";

const AGENT_SCOPE: ResourceScope = { type: "agent", agentId: "agent-1" };
const SESSION_SCOPE: ResourceScope = { type: "session", sessionId: "ses_1" };

function context(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    signal: new AbortController().signal,
    ...overrides,
  };
}

function fakeMemoryProvider(
  onStore?: (
    input: MemoryWriteInput,
    callContext: MemoryCallContext,
  ) => Promise<MemoryWriteResult>,
): {
  readonly provider: MemoryProvider;
  readonly writes: MemoryWriteInput[];
  readonly contexts: MemoryCallContext[];
} {
  const writes: MemoryWriteInput[] = [];
  const contexts: MemoryCallContext[] = [];
  const provider: MemoryProvider = {
    identity: {
      providerId: "memory:test",
      domain: "memory",
      contractVersion: "0.2.0",
      implementationVersion: "1.0.0",
    },
    async health() {
      return { status: "healthy" };
    },
    async store(input, callContext) {
      writes.push(input);
      contexts.push(callContext);
      if (onStore !== undefined) {
        return onStore(input, callContext);
      }
      return {
        ref: {
          providerId: "memory:test",
          resourceType: "memory",
          resourceId: `mem_${writes.length}`,
          revision: `rev_${writes.length}`,
          contentHash: `sha256:hash_${writes.length}`,
        },
        recordedAt: input.occurredAt,
      };
    },
    async read() {
      return null;
    },
    async retrieve() {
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
  return { provider, writes, contexts };
}

describe("createMemoryTools (memory__record)", () => {
  it("persists durable memory records with honest provenance separation and forwards trusted call context", async () => {
    const { provider, writes, contexts } = fakeMemoryProvider();
    const [tool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      actorId: "profile-1",
      clock: () => 12_345,
    });
    assert.equal(tool?.name, MEMORY_TOOL_NAMES.record);
    assert.equal(tool?.sideEffect, "external");

    const cases = [
      {
        label: "fact claim uses agent_experience provenance",
        args: {
          kind: "experience",
          claim: "fact",
          category: "storage",
          content: "North depot holds 12 alloy bars and 2 containers.",
          confidence: "high",
          relatedEntityIds: ["depot-north"],
          relatedGoalIds: ["ws_1"],
          idempotencyKey: "k-storage-1",
        },
        expectedProvenance: "agent_experience",
        expectedConfidence: { kind: "qualitative", level: "high" },
      },
      {
        label: "interpretation claim uses model_inference provenance",
        args: {
          kind: "semantic",
          claim: "interpretation",
          category: "economics",
          content: "Deep shaft round trip costs ~2 tools and 16 torches per haul.",
          confidence: "medium",
        },
        expectedProvenance: "model_inference",
        expectedConfidence: { kind: "qualitative", level: "medium" },
      },
      {
        label: "hypothesis with unknown confidence preserves uncertainty and anchored supersedes ref",
        args: {
          kind: "procedural",
          claim: "hypothesis",
          category: "route",
          content: "South ridge may avoid water hazard.",
          confidence: "unknown",
          supersedes: {
            providerId: "memory:test",
            resourceType: "memory",
            resourceId: "mem_1",
            revision: "rev_1",
          },
        },
        expectedProvenance: "model_inference",
        expectedConfidence: { kind: "unknown" },
      },
    ] as const;

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i]!;
      const callCtx = context();
      const res = await tool!.handler(testCase.args as Record<string, unknown>, callCtx);
      assert.equal(res.status, "completed", `${testCase.label}: ${res.content}`);
      assert.equal(res.metadata?.memoryKind, testCase.args.kind, testCase.label);
      assert.equal(Object.hasOwn(res.metadata ?? {}, "kind"), false, testCase.label);
      const parsed = JSON.parse(res.content) as {
        ref: { resourceId: string; resourceType: string };
        recordedAt: number;
      };
      assert.equal(parsed.ref.resourceId, `mem_${i + 1}`, testCase.label);
      assert.equal(parsed.ref.resourceType, "memory", testCase.label);
      assert.equal(parsed.recordedAt, 12_345, testCase.label);
      const written = writes[i]!;
      assert.deepEqual(written.scope, AGENT_SCOPE, testCase.label);
      assert.equal(written.occurredAt, 12_345, testCase.label);
      assert.equal(written.provenance.kind, testCase.expectedProvenance, testCase.label);
      assert.equal(written.provenance.actorId, "profile-1", testCase.label);
      assert.deepEqual(written.confidence, testCase.expectedConfidence, testCase.label);
      assert.deepEqual(contexts[i]?.scope, AGENT_SCOPE, testCase.label);
      assert.equal(contexts[i]?.actorId, "profile-1", testCase.label);
      assert.equal(contexts[i]?.signal, callCtx.signal, testCase.label);
    }
    assert.equal(writes[2]?.supersedes?.resourceId, "mem_1");
    assert.equal(writes[2]?.supersedes?.resourceType, "memory");
    assert.equal(writes[0]?.idempotencyKey, "k-storage-1");
    assert.equal(writes[0]?.freshness, undefined);

    // Supports volatility ('durable' | 'volatile') and short doc_N handle supersedes
    const handleStore = createToolHandleStore();
    const memHandle = handleStore.projectDocumentRef({
      providerId: "memory:test",
      documentId: "memory:mem_1",
      version: "rev_1",
      contentHash: "sha256:hash_1",
    });
    const [handleAwareTool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      actorId: "profile-1",
      handles: handleStore,
      clock: () => 20_000,
    });
    const volatileRes = await handleAwareTool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "resource",
        content: "Observed 1 exposed gold block at ruined portal.",
        volatility: "volatile",
      },
      context(),
    );
    assert.equal(volatileRes.status, "completed", volatileRes.content);
    assert.deepEqual(writes.at(-1)?.freshness, {
      status: "recent",
      verifiedAt: 20_000,
      validUntil: 20_000 + DEFAULT_VOLATILE_MEMORY_WINDOW_MS,
    });

    const supersedeByHandleRes = await handleAwareTool!.handler(
      {
        kind: "semantic",
        claim: "fact",
        category: "route",
        content: "Ruined portal revisited: gold block already mined.",
        volatility: "durable",
        supersedes: memHandle,
      },
      context(),
    );
    assert.equal(supersedeByHandleRes.status, "completed", supersedeByHandleRes.content);
    assert.deepEqual(writes.at(-1)?.freshness, {
      status: "recent",
      verifiedAt: 20_000,
    });
    assert.deepEqual(writes.at(-1)?.supersedes, {
      providerId: "memory:test",
      resourceType: "memory",
      resourceId: "mem_1",
      revision: "rev_1",
      contentHash: "sha256:hash_1",
    });

    const foreignDocHandle = handleStore.projectDocumentRef({
      providerId: "knowledge:test",
      documentId: "document:iron",
      version: "1",
    });
    const nonMemoryDocHandle = handleStore.projectDocumentRef({
      providerId: "memory:test",
      documentId: "cognitive:goal:g1",
      version: "1",
    });
    const unanchoredMemHandle = handleStore.projectDocumentRef({
      providerId: "memory:test",
      documentId: "memory:mem_unanchored",
    });
    for (const [badLabel, badSupersedes] of [
      ["non-handle string", "mem_1"],
      ["skill handle", "sk_1"],
      ["unknown doc handle", "doc_999"],
      ["foreign provider doc handle", foreignDocHandle],
      ["non-memory doc handle", nonMemoryDocHandle],
      ["unanchored doc handle", unanchoredMemHandle],
    ] as const) {
      const badRes = await handleAwareTool!.handler(
        {
          kind: "semantic",
          claim: "fact",
          category: "route",
          content: "Should fail.",
          supersedes: badSupersedes,
        },
        context(),
      );
      assert.equal(badRes.status, "failed", badLabel);
      assert.equal(badRes.metadata?.errorCode, "invalid_arguments", badLabel);
    }
  });

  it("appends each memory kind to the session transcript as tool evidence", async (t) => {
    const kinds = ["experience", "semantic", "procedural"];
    const { provider } = fakeMemoryProvider();
    const harness = await createAgentHarness({
      tools: createMemoryTools({ provider, scope: AGENT_SCOPE }),
      accessPolicy: { check: async () => ({ allowed: true }) },
      responses: [
        toolResponse(
          kinds.map((kind) => ({
            id: `call_${kind}`,
            name: MEMORY_TOOL_NAMES.record,
            arguments: {
              kind,
              claim: "fact",
              category: "storage",
              content: "The depot is empty.",
            },
          })),
        ),
        textResponse("Recorded."),
      ],
    });
    t.after(harness.cleanup);

    const run = await harness.loop.run(runInputOf(harness), new AbortController().signal);
    assert.equal(run.status, "completed", harness.runUpdates.at(-1)?.failure?.message);
    const transcript = await harness.manager.getTranscript(harness.session.id);
    const receipts = transcript.filter((message) => message.role === "tool");
    assert.deepEqual(receipts.map((message) => metadataOf(message).memoryKind), kinds);
  });

  it("enforces session binding construction, rejects unknown/model-supplied trusted fields, invalid args, and cancellation", async () => {
    const { provider, writes } = fakeMemoryProvider();

    // Session-scoped provider must fail closed when sessionId is omitted or mismatched.
    assert.throws(
      () => createMemoryTools({ provider, scope: SESSION_SCOPE }),
      /session/i,
    );
    assert.throws(
      () =>
        createMemoryTools({
          provider,
          scope: SESSION_SCOPE,
          sessionId: "ses_wrong",
        }),
      /session/i,
    );

    const [sessionTool] = createMemoryTools({
      provider,
      scope: SESSION_SCOPE,
      sessionId: "ses_1",
      clock: () => 1_000,
    });

    const wrongSession = await sessionTool!.handler(
      {
        kind: "semantic",
        claim: "fact",
        category: "storage",
        content: "Denied cross-session write",
      },
      context({ sessionId: "ses_other" }),
    );
    assert.equal(wrongSession.status, "failed");
    assert.equal(wrongSession.metadata?.errorCode, "memory_access_denied");

    const controller = new AbortController();
    controller.abort();
    const aborted = await sessionTool!.handler(
      {
        kind: "semantic",
        claim: "fact",
        category: "storage",
        content: "Cancelled write",
      },
      context({ signal: controller.signal }),
    );
    assert.equal(aborted.status, "cancelled");

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["model-supplied scope rejected", { kind: "semantic", claim: "fact", category: "a", content: "b", scope: { type: "global" } }],
      ["model-supplied occurredAt rejected", { kind: "semantic", claim: "fact", category: "a", content: "b", occurredAt: 1 }],
      ["model-supplied provenance rejected", { kind: "semantic", claim: "fact", category: "a", content: "b", provenance: { kind: "direct_observation", recordedAt: 1 } }],
      ["invalid kind", { kind: "unknown", claim: "fact", category: "a", content: "b" }],
      ["invalid claim", { kind: "semantic", claim: "guess", category: "a", content: "b" }],
      ["non-string category", { kind: "semantic", claim: "fact", category: 123, content: "b" }],
      ["blank category", { kind: "semantic", claim: "fact", category: "   ", content: "b" }],
      ["non-string content", { kind: "semantic", claim: "fact", category: "a", content: null }],
      ["blank content", { kind: "semantic", claim: "fact", category: "a", content: "  " }],
      ["overlong content", { kind: "semantic", claim: "fact", category: "a", content: "x".repeat(1001) }],
      ["invalid confidence", { kind: "semantic", claim: "fact", category: "a", content: "b", confidence: "certain" }],
      ["invalid volatility", { kind: "semantic", claim: "fact", category: "a", content: "b", volatility: "forever" }],
      ["non-array relatedEntityIds", { kind: "semantic", claim: "fact", category: "a", content: "b", relatedEntityIds: "e1" }],
      ["too many relatedEntityIds", { kind: "semantic", claim: "fact", category: "a", content: "b", relatedEntityIds: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] }],
      [
        "unanchored supersedes",
        {
          kind: "semantic",
          claim: "fact",
          category: "a",
          content: "b",
          supersedes: {
            providerId: "memory:test",
            resourceType: "memory",
            resourceId: "mem_1",
          },
        },
      ],
      [
        "wrong supersedes resourceType",
        {
          kind: "semantic",
          claim: "fact",
          category: "a",
          content: "b",
          supersedes: {
            providerId: "memory:test",
            resourceType: "memory-record",
            resourceId: "mem_1",
            revision: "r1",
          },
        },
      ],
    ];

    for (const [label, args] of invalidCases) {
      const res = await sessionTool!.handler(args, context());
      assert.equal(res.status, "failed", label);
      assert.equal(res.metadata?.errorCode, "invalid_arguments", label);
    }
    assert.equal(writes.length, 0);
  });

  it("propagates provider errors, deduplicated receipts, and response byte budget enforcement", async () => {
    const { provider } = fakeMemoryProvider(async (input) => {
      if (input.category === "boom") {
        throw new DomainProviderError("storage_error", "sqlite busy", {
          retryable: true,
        });
      }
      return {
        ref: {
          providerId: "memory:test",
          resourceType: "memory",
          resourceId: "mem_dup",
          revision: "rev_1",
        },
        recordedAt: 500,
        deduplicated: true,
      };
    });
    const [tool] = createMemoryTools({ provider, scope: AGENT_SCOPE, clock: () => 500 });

    const dedup = await tool!.handler(
      {
        kind: "experience",
        claim: "summary",
        category: "economics",
        content: "Already saved.",
        idempotencyKey: "dup-1",
      },
      context(),
    );
    assert.equal(dedup.status, "completed");
    assert.equal(JSON.parse(dedup.content).deduplicated, true);

    const err = await tool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "boom",
        content: "Trigger storage error.",
      },
      context(),
    );
    assert.equal(err.status, "failed");
    assert.equal(err.metadata?.errorCode, "storage_error");
    assert.equal(err.metadata?.retryable, true);

    const [tinyTool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      clock: () => 500,
      maxResponseBytes: 32,
    });
    const overBudget = await tinyTool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "ok",
        content: "Small input whose JSON ref exceeds 32 bytes.",
      },
      context(),
    );
    assert.equal(overBudget.status, "failed");
    assert.equal(overBudget.metadata?.errorCode, "response_budget_exceeded");
  });

  it("supports stage volatility, defaults omitted hypothesis volatility, and retires outdated memories via memory__retire", async () => {
    const retires: Array<{ input: unknown; scope: ResourceScope }> = [];
    const { provider: baseProvider, writes } = fakeMemoryProvider();
    const provider: MemoryProvider = {
      ...baseProvider,
      async retire(input, callContext) {
        retires.push({ input, scope: callContext.scope });
        return {
          retiredCount: 1,
          retiredResourceIds: ["ref" in input ? input.ref.resourceId : "mem_stage_1"],
        };
      },
    };
    const handleStore = createToolHandleStore();
    const retireHandle = handleStore.projectDocumentRef({
      providerId: "memory:test",
      documentId: "memory:mem_old_1",
      version: "rev_1",
      contentHash: "sha256:old",
    });
    const [recordTool, retireTool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      clock: () => 1_000,
      stageWindowMs: 60_000,
      volatileWindowMs: 10_000,
      resolveActiveStageId: () => "ws_stage_42",
      handles: handleStore,
    });
    assert.equal(retireTool?.name, MEMORY_TOOL_NAMES.retire);

    const stageRes = await recordTool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "route",
        content: "Testing north wing corridor during current stage.",
        volatility: "stage",
      },
      context(),
    );
    assert.equal(stageRes.status, "completed");
    assert.deepEqual(writes[0]?.relatedGoalIds, ["ws_stage_42"]);
    assert.deepEqual(writes[0]?.freshness, {
      status: "recent",
      verifiedAt: 1_000,
      validUntil: 61_000,
    });

    const hypRes = await recordTool!.handler(
      {
        kind: "semantic",
        claim: "hypothesis",
        category: "mechanic",
        content: "Unverified guess about north wing.",
      },
      context(),
    );
    assert.equal(hypRes.status, "completed");
    assert.deepEqual(writes[1]?.relatedGoalIds, ["ws_stage_42"]);
    assert.equal(writes[1]?.freshness?.status, "recent");
    assert.equal(
      writes[1]?.freshness?.status === "recent" ? writes[1].freshness.validUntil : undefined,
      61_000,
    );

    const retireRes = await retireTool!.handler(
      { target: retireHandle, reason: "Disproved by live observation." },
      context(),
    );
    assert.equal(retireRes.status, "completed", retireRes.content);
    assert.deepEqual(JSON.parse(retireRes.content), {
      retiredCount: 1,
      retiredResourceIds: ["mem_old_1"],
    });
    assert.equal(retires.length, 1);

    const invalidRetire = await retireTool!.handler(
      { target: retireHandle, reason: "   " },
      context(),
    );
    assert.equal(invalidRetire.status, "failed");
    assert.equal(invalidRetire.metadata?.errorCode, "invalid_arguments");

    const [, unsupportedRetire] = createMemoryTools({
      provider: baseProvider,
      scope: AGENT_SCOPE,
      handles: handleStore,
    });
    const unsupported = await unsupportedRetire!.handler(
      { target: retireHandle, reason: "No retire support" },
      context(),
    );
    assert.equal(unsupported.status, "failed");
    assert.equal(unsupported.metadata?.errorCode, "unsupported_operation");

    // Full relatedGoalIds (8 entries) keeps activeStageId at index 0 instead of dropping it.
    const fullGoalsRes = await recordTool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "route",
        content: "Stage note with 8 existing goals.",
        volatility: "stage",
        relatedGoalIds: ["g1", "g2", "g3", "g4", "g5", "g6", "g7", "g8"],
      },
      context(),
    );
    assert.equal(fullGoalsRes.status, "completed");
    assert.equal(writes.at(-1)?.relatedGoalIds?.[0], "ws_stage_42");
    assert.equal(writes.at(-1)?.relatedGoalIds?.length, 8);

    // Stage resolution runtime failure is not misclassified as invalid_arguments.
    const [failingStageTool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      resolveActiveStageId: () => {
        throw new DomainProviderError("storage_error", "workspace store offline", { retryable: true });
      },
    });
    const stageErr = await failingStageTool!.handler(
      {
        kind: "experience",
        claim: "fact",
        category: "route",
        content: "Stage lookup fails.",
        volatility: "stage",
      },
      context(),
    );
    assert.equal(stageErr.status, "failed");
    assert.equal(stageErr.metadata?.errorCode, "storage_error");

    // Session mismatch and cancellation on memory__retire fail closed.
    const [, sessionRetire] = createMemoryTools({
      provider,
      scope: SESSION_SCOPE,
      sessionId: SESSION_SCOPE.sessionId,
      handles: handleStore,
    });
    const wrongSession = await sessionRetire!.handler(
      { target: retireHandle, reason: "cross-session" },
      context({ sessionId: "other-session" }),
    );
    assert.equal(wrongSession.status, "failed");
    assert.equal(wrongSession.metadata?.errorCode, "memory_access_denied");

    const abortController = new AbortController();
    abortController.abort();
    const cancelledRetire = await retireTool!.handler(
      { target: retireHandle, reason: "aborted" },
      context({ signal: abortController.signal }),
    );
    assert.equal(cancelledRetire.status, "cancelled");
    assert.equal(cancelledRetire.metadata?.errorCode, "cancelled");
  });

  it("attaches resolvable doc_... handles to auto-recalled memory entries for direct memory__retire and supersedes", async () => {
    const retiredRefs: Array<{ resourceId: string; reason: string }> = [];
    const writes: MemoryWriteInput[] = [];
    const memRef = {
      providerId: "memory:sqlite",
      resourceType: "memory" as const,
      resourceId: "mem_stale_portal",
      revision: "1",
      contentHash: "sha256:stale-portal",
    };
    const provider: MemoryProvider = {
      identity: {
        providerId: "memory:sqlite",
        domain: "memory",
        implementationVersion: "1.0.0",
        contractVersion: "1.0.0",
      },
      async health() {
        return { status: "healthy" as const };
      },
      async retrieve() {
        return {
          items: [
            {
              ref: memRef,
              scope: AGENT_SCOPE,
              kind: "semantic",
              claim: "fact",
              category: "route",
              summary: "Stale portal note at wrong coordinates",
              occurredAt: 1000,
              recordedAt: 1000,
              provenance: { kind: "direct_observation", recordedAt: 1000 },
              freshness: { status: "recent" },
              evidenceRefs: [],
            },
          ],
          diagnostics: {
            completeness: "complete",
            truncated: false,
            failedProviderIds: [],
            notQueriedProviderIds: [],
            issues: [],
          },
        };
      },
      async read() {
        return null;
      },
      async store(input) {
        writes.push(input);
        return {
          ref: { ...memRef, resourceId: "mem_corrected", revision: "2", contentHash: "sha256:corrected" },
          recordedAt: 2000,
        };
      },
      async retire(input) {
        if ("ref" in input) {
          retiredRefs.push({ resourceId: input.ref.resourceId, reason: input.reason ?? "" });
          return { retiredCount: 1, retiredResourceIds: [input.ref.resourceId] };
        }
        return { retiredCount: 0, retiredResourceIds: [] };
      },
    };

    const handleStore = createToolHandleStore();
    const portWithHandles = createMemoryContextPort({
      provider,
      scope: AGENT_SCOPE,
      handles: handleStore,
    });
    const recalled = await portWithHandles.search({ query: "portal", limit: 5 });
    assert.equal(recalled.entries.length, 1);
    const handle = recalled.entries[0]!.references?.[0];
    assert.ok(handle !== undefined && handle.startsWith("doc_"), `expected doc_ handle, got ${String(handle)}`);
    // Repeated search returns the same stable handle (prompt cache invariant).
    const recalledAgain = await portWithHandles.search({ query: "portal", limit: 5 });
    assert.equal(recalledAgain.entries[0]!.references?.[0], handle);

    const [recordTool, retireTool] = createMemoryTools({
      provider,
      scope: AGENT_SCOPE,
      handles: handleStore,
    });
    const supRes = await recordTool!.handler(
      {
        kind: "semantic",
        claim: "fact",
        category: "route",
        content: "Corrected portal coordinates in overworld",
        supersedes: handle,
      },
      context(),
    );
    assert.equal(supRes.status, "completed", supRes.content);
    assert.equal(writes[0]?.supersedes?.resourceId, "mem_stale_portal");

    const retRes = await retireTool!.handler(
      { target: handle, reason: "Disproved on re-observation" },
      context(),
    );
    assert.equal(retRes.status, "completed", retRes.content);
    assert.deepEqual(retiredRefs, [{ resourceId: "mem_stale_portal", reason: "Disproved on re-observation" }]);

    // Without handles (or when projector returns undefined), fail closed with no fabricated handle.
    const portNoHandles = createMemoryContextPort({ provider, scope: AGENT_SCOPE });
    const bare = await portNoHandles.search({ query: "portal", limit: 5 });
    assert.equal(bare.entries[0]!.references, undefined);

    const portUnbound = createMemoryContextPort({
      provider,
      scope: AGENT_SCOPE,
      handles: { projectDocumentRef: () => undefined },
    });
    const unbound = await portUnbound.search({ query: "portal", limit: 5 });
    assert.equal(unbound.entries[0]!.references, undefined);
  });
});
