import assert from "node:assert/strict";
import test from "node:test";

import {
  computeContentHash,
  createSkillRegistry,
  type RegistryContext,
} from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import { createInMemoryExecutionMaterialStore } from "@ludensagent/execution";
import { createDefaultEventPolicy } from "@ludensagent/core/events/policy.ts";
import type { MindEvent } from "@ludensagent/core/events/types.ts";
import {
  createBlueprintDesignSubagent,
  createInMemoryBlueprintDesignJobStore,
  createInMemorySpatialBlueprintStore,
} from "@ludensagent/core/extensions";
import type { ModelProvider } from "@ludensagent/core/providers";
import { buildReasoningProfiles } from "@ludensagent/core/reasoning/profiles.ts";
import { createMindRuntimeInst } from "@ludensagent/core/runtime/index.ts";
import {
  createSkillAuthorSubagent,
  createSkillManagementTools,
} from "@ludensagent/core/skill-management";
import {
  createFakeProvider,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import { testTool } from "../tools/helpers.ts";
import { createRuntimeHarness } from "./helpers.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeToolContext(turnId = "turn_1", sessionId = "ses_1") {
  return {
    sessionId,
    turnId,
    runId: "run_1",
    toolCallId: "tc_1",
    signal: new AbortController().signal,
  };
}

test("Seam 2: skill__manage rejects ludens.skill-ir derivation by default while allowing ludens.skill-js and legacy IR inspection", async () => {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    idFactory: (() => {
      let id = 0;
      return () => `id-${(id += 1)}`;
    })(),
    lockedClosureValidator: {
      validate: async () => ({ status: "valid" }),
    },
  });
  await registry.open();
  const providerCtx: RegistryContext = {
    actorId: "provider",
    source: "test",
    permissions: ["registry.read", "registry.base.register"],
    providerId: "provider",
  };
  const agentCtx: RegistryContext = {
    actorId: "agent",
    source: "test",
    permissions: [
      "registry.read",
      "registry.candidate.read",
      "registry.candidate.write",
      "registry.evidence.validation",
      "registry.evidence.trial",
      "registry.publish",
      "registry.lifecycle",
    ],
    readableNamespaces: ["fixture.game"],
  };

  const baseDef = {
    kind: "base" as const,
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    gameVersionRequirement: { type: "exact" as const, scheme: "s", value: "1" },
    description: "Move once.",
    inputContract: { id: "fixture.move.in", version: "1" },
    outputContract: { id: "fixture.move.out", version: "1" },
    execution: { type: "base" as const, contract: { id: "fixture.move.exec", version: "1" } },
    dependencyRefs: [] as const,
  };
  const baseRef = {
    namespace: baseDef.namespace,
    skillId: baseDef.skillId,
    version: baseDef.version,
    contentHash: computeContentHash(baseDef),
  };
  await registry.registerBase(
    {
      mutationId: "m-base",
      expectedRevision: 0,
      definition: baseDef,
      providerRegistrationRevision: "rev-1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: {
        bindingKey: "move",
        implementationId: "move.impl",
        implementationVersion: "1.0.0",
      },
    },
    providerCtx
  );

  // Seed one pre-existing legacy IR candidate directly in registry to ensure
  // inspection/retirement of legacy IR skills continues working.
  const legacyIrDef = {
    kind: "derived" as const,
    namespace: "fixture.game",
    skillId: "legacy_ir_skill",
    version: "1.0.0",
    gameVersionRequirement: { type: "exact" as const, scheme: "s", value: "1" },
    description: "Pre-existing IR skill.",
    inputContract: { id: "ludens.core/derived", version: "1.0.0" },
    outputContract: { id: "ludens.core/derived", version: "1.0.0" },
    execution: {
      type: "derived" as const,
      artifact: {
        id: "legacy_ir_skill",
        version: "1.0.0",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: { type: "call", callId: "c1", target: baseRef, inputs: {} },
          outputs: { ok: { type: "literal", value: true } },
        }),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from" as const, sources: [baseRef] },
  };
  const legacyCreated = await registry.createCandidate(
    {
      mutationId: "m-legacy",
      expectedRevision: 0,
      changeSummary: "legacy seed",
      definition: legacyIrDef,
    },
    agentCtx
  );

  const [manageTool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, agentCtx) },
    evidenceReader: { getEvidenceRecord: (id) => registry.getEvidenceRecord(id, agentCtx) },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "test",
        validatorVersion: "1",
        diagnostics: [],
        dependencyRefs: [],
        analysis: {} as never,
      }),
    },
    materialStore: createInMemoryExecutionMaterialStore(),
    resolveOutputContract: async () => ({ type: "object", fields: {} }),
    contexts: {
      candidate: agentCtx,
      evidence: agentCtx,
      publish: agentCtx,
      lifecycle: agentCtx,
    },
    defaultDerivedContract: { id: "ludens.core/derived", version: "1.0.0" },
    defaultGameVersion: { scheme: "s", value: "1" },
    resolveSkillName: async (id) => (id === "move" ? baseRef : null),
  });

  // 1. Default skill__manage rejects both explicit ludens.skill-ir and format-omitted IR root.
  const rejectedCases = [
    {
      name: "explicit ludens.skill-ir derive",
      op: "derive",
      content: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: { type: "call", callId: "s1", target: "move", inputs: {} },
        outputs: { ok: { type: "literal", value: true } },
      },
    },
    {
      name: "JSON-stringified ludens.skill-ir derive",
      op: "derive",
      content: JSON.stringify({
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: { type: "call", callId: "s1", target: "move", inputs: {} },
        outputs: { ok: { type: "literal", value: true } },
      }),
    },
    {
      name: "format-omitted IR root derive",
      op: "derive",
      content: {
        schemaVersion: 1,
        root: { type: "call", callId: "s1", target: "move", inputs: {} },
        outputs: { ok: { type: "literal", value: true } },
      },
    },
    {
      name: "ludens.skill-ir revise",
      op: "revise",
      content: {
        format: "ludens.skill-ir",
        schemaVersion: 1,
        root: { type: "call", callId: "s1", target: "move", inputs: {} },
        outputs: { ok: { type: "literal", value: true } },
      },
    },
  ];
  for (const tc of rejectedCases) {
    const res = await manageTool.handler(
      {
        op: tc.op,
        payload: {
          changeSummary: tc.name,
          definition: {
            kind: "derived",
            namespace: "fixture.game",
            skillId: tc.op === "revise" ? "legacy_ir_skill" : "new_ir_skill",
            version: "1.0.1",
            description: "IR attempt",
            execution: {
              type: "derived",
              artifact: {
                id: tc.op === "revise" ? "legacy_ir_skill" : "new_ir_skill",
                version: "1.0.1",
                content: tc.content,
              },
            },
          },
        },
      },
      makeToolContext()
    );
    assert.equal(res.status, "failed", tc.name);
    assert.equal(res.metadata?.errorCode, "invalid_input", tc.name);
    assert.match(res.content, /ludens\.skill-js/, tc.name);
    assert.match(res.content, /reflex__design/, tc.name);
  }

  // 2. ludens.skill-js derive succeeds cleanly.
  const jsRes = await manageTool.handler(
    {
      op: "derive",
      payload: {
        changeSummary: "JS derived skill",
        definition: {
          kind: "derived",
          namespace: "fixture.game",
          skillId: "move_js",
          version: "1.0.0",
          description: "JS move helper.",
          execution: {
            type: "derived",
            artifact: {
              id: "move_js",
              version: "1.0.0",
              content: {
                format: "ludens.skill-js",
                schemaVersion: 1,
                inputSchema: { type: "object", fields: {} },
                outputSchema: { type: "object", fields: { ok: { type: "boolean" } } },
                dependencies: { move: "move" },
                code: "const r = await api.call('move', {}); return { ok: r.ok };",
              },
            },
          },
        },
      },
    },
    makeToolContext()
  );
  assert.equal(jsRes.status, "completed", jsRes.content);

  // 3. Legacy IR skills remain inspectable.
  const inspectLegacy = await manageTool.handler(
    { op: "inspect", payload: { ref: legacyCreated.ref } },
    makeToolContext()
  );
  assert.equal(inspectLegacy.status, "completed", inspectLegacy.content);

  // 4. Explicit allowedDerivedFormats can also restrict ludens.skill-js if configured.
  const [irOnlyTool] = createSkillManagementTools({
    registry,
    reader: { getExact: (ref) => registry.getExact(ref, agentCtx) },
    evidenceReader: { getEvidenceRecord: (id) => registry.getEvidenceRecord(id, agentCtx) },
    validator: {
      validate: async (ref) => ({
        status: "valid",
        root: ref,
        contentHash: ref.contentHash,
        validatorId: "test",
        validatorVersion: "1",
        diagnostics: [],
        dependencyRefs: [],
        analysis: {} as never,
      }),
    },
    materialStore: createInMemoryExecutionMaterialStore(),
    resolveOutputContract: async () => ({ type: "object", fields: {} }),
    contexts: {
      candidate: agentCtx,
      evidence: agentCtx,
      publish: agentCtx,
      lifecycle: agentCtx,
    },
    defaultDerivedContract: { id: "ludens.core/derived", version: "1.0.0" },
    defaultGameVersion: { scheme: "s", value: "1" },
    resolveSkillName: async (id) => (id === "move" ? baseRef : null),
    allowedDerivedFormats: ["ludens.skill-ir"],
  });
  const jsBlocked = await irOnlyTool.handler(
    {
      op: "derive",
      payload: {
        changeSummary: "JS blocked",
        definition: {
          kind: "derived",
          namespace: "fixture.game",
          skillId: "move_js_blocked",
          version: "1.0.0",
          description: "JS move helper.",
          execution: {
            type: "derived",
            artifact: {
              id: "move_js_blocked",
              version: "1.0.0",
              content: {
                format: "ludens.skill-js",
                schemaVersion: 1,
                inputSchema: { type: "object", fields: {} },
                outputSchema: { type: "object", fields: { ok: { type: "boolean" } } },
                dependencies: { move: "move" },
                code: "return { ok: true };",
              },
            },
          },
        },
      },
    },
    makeToolContext()
  );
  assert.equal(jsBlocked.status, "failed");
  assert.equal(jsBlocked.metadata?.errorCode, "invalid_input");
  assert.match(jsBlocked.content, /ludens\.skill-js/);
});

test("Seam 2: P5 event policy defers ludens.learning.opportunity while another game execution is running and wakes when idle", async () => {
  const policy = createDefaultEventPolicy();
  const learningEvent: MindEvent = {
    id: "learning:opp_1:1",
    sessionId: "ses_1",
    source: "ludens.learning",
    category: "learning",
    type: "ludens.learning.opportunity",
    urgency: "normal",
    summary: '{"opportunityId":"opp_1"}',
    payload: null,
    createdAt: 10_000,
    handlingHint: "fast_wakeup",
  };

  const whileRunning = await policy.evaluate([learningEvent], {
    sessionId: "ses_1",
    now: 10_000,
    sessionStatus: "active",
    runningExecutionIds: ["exec_live_1"],
  });
  assert.equal(whileRunning.wakeup, false);
  assert.equal(whileRunning.deferred, true);

  const whileIdle = await policy.evaluate([learningEvent], {
    sessionId: "ses_1",
    now: 10_000,
    sessionStatus: "active",
    runningExecutionIds: [],
  });
  assert.equal(whileIdle.wakeup, true);
  assert.equal(whileIdle.deferred, false);
  assert.equal(whileIdle.suggestedMode, "fast");
});

test("Seam 3: blueprint__design and skill__author enforce per-turn redundant_status_poll on running jobs while allowing terminal status and new turns", async (t) => {
  // --- A. blueprint__design ---
  const bpEntered = deferred<void>();
  const bpGate = deferred<void>();
  t.after(() => bpGate.resolve());
  const bpProvider: ModelProvider = {
    id: "fake",
    async generate() {
      bpEntered.resolve();
      await bpGate.promise;
      return {
        content: JSON.stringify({
          title: "Panel",
          cells: [[0, 0, 0, "stone", "assembly"]],
          route: { phases: [{ phaseId: "assembly", title: "Place" }] },
        }),
        finishReason: "stop",
        metadata: { providerId: "fake", model: "fake-model" },
      };
    },
  };
  const bpDesigner = createBlueprintDesignSubagent({
    store: createInMemorySpatialBlueprintStore(),
    jobStore: createInMemoryBlueprintDesignJobStore(),
    model: bpProvider,
    modelName: "fake-model",
    sessionId: "ses_1",
  });
  t.after(() => bpDesigner.dispose());

  const started = await bpDesigner.tool.handler(
    {
      blueprintId: "panel",
      intent: "Build panel",
      siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    },
    makeToolContext("turn_1")
  );
  assert.equal(started.status, "completed");
  const { jobId: bpJobId } = JSON.parse(started.content) as { jobId: string };
  await bpEntered.promise;

  const firstPoll = await bpDesigner.tool.handler(
    { operation: "status", jobId: bpJobId },
    makeToolContext("turn_1")
  );
  assert.equal(firstPoll.status, "completed");

  const secondPollSameTurn = await bpDesigner.tool.handler(
    { operation: "status", jobId: bpJobId },
    makeToolContext("turn_1")
  );
  assert.equal(secondPollSameTurn.status, "failed");
  assert.equal(secondPollSameTurn.metadata?.errorCode, "redundant_status_poll");

  const firstPollNextTurn = await bpDesigner.tool.handler(
    { operation: "status", jobId: bpJobId },
    makeToolContext("turn_2")
  );
  assert.equal(firstPollNextTurn.status, "completed");

  // Once terminal, repeated status reads in the same turn are allowed.
  bpGate.resolve();
  for (let i = 0; i < 40; i += 1) {
    const check = await bpDesigner.tool.handler(
      { operation: "status", jobId: bpJobId },
      makeToolContext(`turn_wait_${i}`)
    );
    if (check.status === "completed" && JSON.parse(check.content).job.status !== "running") {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const term1 = await bpDesigner.tool.handler(
    { operation: "status", jobId: bpJobId },
    makeToolContext("turn_done")
  );
  const term2 = await bpDesigner.tool.handler(
    { operation: "status", jobId: bpJobId },
    makeToolContext("turn_done")
  );
  assert.equal(term1.status, "completed");
  assert.equal(term2.status, "completed");
  await bpDesigner.dispose();

  // --- B. skill__author ---
  const authEntered = deferred<void>();
  const authGate = deferred<void>();
  t.after(() => authGate.resolve());
  const authProvider: ModelProvider = {
    id: "fake",
    async generate() {
      authEntered.resolve();
      await authGate.promise;
      return {
        content: "done",
        finishReason: "stop",
        metadata: { providerId: "fake", model: "fake-model" },
      };
    },
  };
  const author = createSkillAuthorSubagent({
    model: authProvider,
    modelName: "fake-model",
    capabilityProvider: {
      id: "cap",
      async list() {
        return { items: [], hasMore: false };
      },
      async search() {
        return { entries: [], hasMore: false };
      },
      async read() {
        return null;
      },
    } as never,
    managementTool: testTool({
      name: "skill__manage",
      handler: async () => ({ status: "completed", content: "{}" }),
    }),
    principalKey: "principal",
  });
  t.after(() => author.dispose());

  const authStart = await author.tool.handler(
    { mode: "derive", intent: "Combine two actions" },
    makeToolContext("turn_a1")
  );
  assert.equal(authStart.status, "completed");
  const { jobId: authJobId } = JSON.parse(authStart.content) as { jobId: string };
  await authEntered.promise;

  const authPoll1 = await author.tool.handler(
    { operation: "status", jobId: authJobId },
    makeToolContext("turn_a1")
  );
  assert.equal(authPoll1.status, "completed");

  const authPoll2 = await author.tool.handler(
    { operation: "status", jobId: authJobId },
    makeToolContext("turn_a1")
  );
  assert.equal(authPoll2.status, "failed");
  assert.equal(authPoll2.metadata?.errorCode, "redundant_status_poll");

  const authPollNextTurn = await author.tool.handler(
    { operation: "status", jobId: authJobId },
    makeToolContext("turn_a2")
  );
  assert.equal(authPollNextTurn.status, "completed");

  authGate.resolve();
  for (let i = 0; i < 40; i += 1) {
    const check = await author.tool.handler(
      { operation: "status", jobId: authJobId },
      makeToolContext(`turn_a_wait_${i}`)
    );
    if (check.status === "completed" && JSON.parse(check.content).job.status !== "running") {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  const authTerm1 = await author.tool.handler(
    { operation: "status", jobId: authJobId },
    makeToolContext("turn_a_done")
  );
  const authTerm2 = await author.tool.handler(
    { operation: "status", jobId: authJobId },
    makeToolContext("turn_a_done")
  );
  assert.equal(authTerm1.status, "completed");
  assert.equal(authTerm2.status, "completed");
  await author.dispose();
});

test("Seam 3: MindRuntime yields after 2 design_already_running guard batches or 3 consecutive all-failed tool batches while allowing 1-2 retries", async (t) => {
  const alreadyRunningTool = testTool({
    name: "blueprint__design",
    handler: async () => ({
      status: "failed" as const,
      content: "design already running",
      metadata: { errorCode: "design_already_running" },
    }),
  });
  const failingTool = testTool({
    name: "flaky__tool",
    handler: async () => ({
      status: "failed" as const,
      content: "invalid arguments",
      metadata: { errorCode: "invalid_arguments" },
    }),
  });
  const okTool = testTool({
    name: "ok__tool",
    handler: async () => ({
      status: "completed" as const,
      content: "ok",
    }),
  });

  const provider = createFakeProvider([
    // Run 1: 2 consecutive design_already_running batches -> yields cleanly after 2 model calls
    toolResponse([{ id: "d1", name: "blueprint__design", arguments: {} }]),
    toolResponse([{ id: "d2", name: "blueprint__design", arguments: {} }]),
    // Run 2: 2 failed batches followed by 1 ok batch -> resets streak and finishes normally (4 calls)
    toolResponse([{ id: "f1", name: "flaky__tool", arguments: {} }]),
    toolResponse([{ id: "f2", name: "flaky__tool", arguments: {} }]),
    toolResponse([{ id: "o1", name: "ok__tool", arguments: {} }]),
    textResponse("recovered after two retries"),
    // Run 3: 3 consecutive all-failed batches -> yields cleanly after 3 model calls (never burns 8)
    toolResponse([{ id: "s1", name: "flaky__tool", arguments: {} }]),
    toolResponse([{ id: "s2", name: "flaky__tool", arguments: {} }]),
    toolResponse([{ id: "s3", name: "flaky__tool", arguments: {} }]),
    textResponse("should not be reached"),
  ]);

  const baseProfiles = buildReasoningProfiles({
    provider: "fake",
    models: { fast: "fast-model", deliberate: "deliberate-model" },
  });
  const loopProfiles = {
    ...baseProfiles,
    fast: { ...baseProfiles.fast, maxModelCalls: 8, maxToolCalls: 16 },
  };
  const harness = await createRuntimeHarness(provider, loopProfiles, {
    tools: { initial: [alreadyRunningTool, failingTool, okTool] },
  });
  t.after(harness.cleanup);
  const runtime = createMindRuntimeInst(harness.options);
  t.after(() => runtime.shutdown());

  await runtime.createSession({ worldSessionId: "world_batch2_yield" });

  const run1 = await runtime.run({ trigger: { type: "user_input", content: "design dup" } });
  assert.equal(run1.status, "completed");
  assert.equal(run1.endReason, "task_report");
  assert.equal(provider.requests.length, 2);

  const run2 = await runtime.run({ trigger: { type: "user_input", content: "two retries then ok" } });
  assert.equal(run2.status, "completed");
  assert.equal(run2.endReason, "final_response");
  assert.equal(provider.requests.length, 6);

  const run3 = await runtime.run({ trigger: { type: "user_input", content: "three failed batches" } });
  assert.equal(run3.status, "completed");
  assert.equal(run3.endReason, "task_report");
  assert.equal(provider.requests.length, 9);
});
