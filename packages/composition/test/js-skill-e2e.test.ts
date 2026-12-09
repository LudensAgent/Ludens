import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import type { SkillDefinitionInput } from "@ludensagent/capabilities/registry";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import { DEFAULT_RESUME_BUDGET } from "@ludensagent/composition/session-runtime";
import {
  createDeploymentLockedClosureValidator,
  createSkillLayer,
} from "@ludensagent/composition/skills";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
  type SkillAdapterPort,
} from "@ludensagent/execution";

const GAME_VERSION = { scheme: "test.semver", value: "1.0.0" } as const;
const BINDING = { portId: "port-e2e", scopeId: "scope-e2e" } as const;

const CONTRACTS: readonly ContractDefinition[] = [
  {
    ref: { id: "e2e.observe", version: "1" },
    input: { type: "object", fields: {} },
    output: {
      type: "object",
      fields: {
        count: { type: "number", integer: true },
        yaw: { type: "number" },
      },
    },
  },
  {
    ref: { id: "e2e.drop", version: "1" },
    input: {
      type: "object",
      fields: {
        amount: { type: "number", integer: true, minimum: 1 },
        yaw: { type: "number" },
      },
    },
    output: {
      type: "object",
      fields: { dropped: { type: "number", integer: true } },
    },
  },
];

const PROVIDER = {
  actorId: "provider",
  source: "e2e",
  providerId: "e2e-provider",
  permissions: ["registry.read", "registry.base.register"] as const,
};

function baseDefinition(
  skillId: string,
  contractId: string,
  description: string,
): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "test",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: { type: "exact", ...GAME_VERSION },
    description,
    inputContract: { id: contractId, version: "1" },
    outputContract: { id: contractId, version: "1" },
    execution: { type: "base", contract: { id: contractId, version: "1" } },
    dependencyRefs: [],
    lineage: null,
  };
}

async function waitForTerminal(
  runtime: ReturnType<typeof createSkillExecutionRuntime>,
  executionId: string,
) {
  for (let i = 0; i < 200; i += 1) {
    const status = await runtime.getStatus(executionId);
    if (
      status !== null &&
      (status.status === "completed" ||
        status.status === "failed" ||
        status.status === "cancelled" ||
        status.status === "unknown")
    ) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${executionId}`);
}

describe("ludens.skill-js end-to-end across L6, L4, Core, and Composition", () => {
  it("derives, validates, executes in Worker+VM with read-only verify, promotes after trial, and projects inputSignature", async (t) => {
    const store = createMemoryRegistryStore();
    let registryRef!: ReturnType<typeof createSkillRegistry>;
    const lockedClosureValidator = createDeploymentLockedClosureValidator({
      registry: () => registryRef,
      contracts: CONTRACTS,
      namespaces: ["test"],
    });
    const registry = createSkillRegistry({ store, lockedClosureValidator });
    registryRef = registry;
    await registry.open();
    await registry.registerBase(
      {
        definition: baseDefinition("self.observe", "e2e.observe", "Read state."),
        providerRegistrationRevision: "1",
        contract: { id: "e2e.observe", version: "1" },
        implementation: {
          implementationId: "e2e.observe.impl",
          implementationVersion: "1",
          bindingKey: "test/base/self.observe",
        },
        mutationId: "m-obs",
        expectedRevision: 0,
      },
      PROVIDER,
    );
    await registry.registerBase(
      {
        definition: baseDefinition("item.drop", "e2e.drop", "Drop items."),
        providerRegistrationRevision: "1",
        contract: { id: "e2e.drop", version: "1" },
        implementation: {
          implementationId: "e2e.drop.impl",
          implementationVersion: "1",
          bindingKey: "test/base/item.drop",
        },
        mutationId: "m-drop",
        expectedRevision: 0,
      },
      PROVIDER,
    );

    const materialStore = createInMemoryExecutionMaterialStore();
    const layer = createSkillLayer({
      registry,
      namespaces: ["test"],
      contracts: CONTRACTS,
      materialStore,
      gameVersion: GAME_VERSION,
      clock: () => 10_000,
    });

    const toolContext = {
      sessionId: "ses-e2e",
      turnId: "turn-1",
      runId: "run-1",
      toolCallId: "tc-1",
      signal: new AbortController().signal,
    };

    const manageTool = layer.managementTools[0]!;

    // 1. Derive a ludens.skill-js candidate using readable dependency names + verify
    const deriveRes = await manageTool.handler(
      {
        op: "derive",
        payload: {
          changeSummary: "Turn away, drop items, wait, and verify non-recollection",
          definition: {
            kind: "derived",
            namespace: "test",
            skillId: "inventory.discard_away",
            version: "1.0.0",
            description: "Drop items facing away and verify count decreased.",
            execution: {
              type: "derived",
              artifact: {
                id: "inventory.discard_away",
                version: "1.0.0",
                content: {
                  format: "ludens.skill-js",
                  schemaVersion: 1,
                  inputSchema: {
                    type: "object",
                    fields: {
                      amount: { type: "number", integer: true, minimum: 1 },
                    },
                  },
                  outputSchema: {
                    type: "object",
                    fields: {
                      before: { type: "number", integer: true },
                      dropped: { type: "number", integer: true },
                    },
                  },
                  dependencies: {
                    observe: "self.observe",
                    drop: "item.drop",
                  },
                  limits: { maxCalls: 64, maxDurationMs: 10_000 },
                  code: [
                    "const obs = await api.call('observe', {});",
                    "if (!obs.ok) return { before: 0, dropped: 0 };",
                    "const awayYaw = obs.output.yaw + Math.PI;",
                    "const res = await api.call('drop', { amount: inputs.amount, yaw: awayYaw });",
                    "await api.sleep(10);",
                    "return { before: obs.output.count, dropped: res.ok ? res.output.dropped : 0 };",
                  ].join("\n"),
                  verify: [
                    "const after = await api.call('observe', {});",
                    "if (!after.ok) return { ok: false, reason: 'post-observe failed' };",
                    "const delta = output.before - after.output.count;",
                    "return { ok: delta >= inputs.amount, reason: `observed delta=${delta}` };",
                  ].join("\n"),
                },
              },
            },
          },
        },
      },
      toolContext,
    );
    assert.equal(deriveRes.status, "completed", deriveRes.content);
    const derivedPayload = JSON.parse(deriveRes.content) as {
      readonly outcome: {
        readonly ref: {
          readonly namespace: string;
          readonly skillId: string;
          readonly version: string;
          readonly contentHash: string;
        };
      };
      readonly format?: string;
      readonly hasVerify?: boolean;
      readonly inputSignature?: string;
    };
    assert.equal(derivedPayload.format, "ludens.skill-js");
    assert.equal(derivedPayload.hasVerify, true);
    assert.ok(derivedPayload.inputSignature?.includes("amount"));
    const candidateRef = derivedPayload.outcome.ref;

    // 2. Statically validate (AST + V8 + TS contract check)
    const validateRes = await manageTool.handler(
      { op: "validate", payload: { ref: candidateRef } },
      toolContext,
    );
    assert.equal(validateRes.status, "completed", validateRes.content);
    const validatePayload = JSON.parse(validateRes.content) as {
      readonly status: string;
    };
    assert.equal(validatePayload.status, "passed", validateRes.content);

    const inspectRes = await manageTool.handler(
      { op: "inspect", payload: { ref: candidateRef } },
      toolContext,
    );
    assert.equal(inspectRes.status, "completed", inspectRes.content);
    const inspectPayload = JSON.parse(inspectRes.content) as {
      readonly verify: {
        readonly outputKeys: readonly string[];
        readonly outputSchema?: { readonly type: string; readonly fields?: Record<string, unknown> };
      };
    };
    assert.deepEqual(inspectPayload.verify.outputKeys, ["before", "dropped"]);
    assert.equal(inspectPayload.verify.outputSchema?.type, "object");
    assert.deepEqual(Object.keys(inspectPayload.verify.outputSchema?.fields ?? {}).sort(), ["before", "dropped"]);

    // 3. Discovery projects the JS skill's inline inputSchema
    const catalog = await layer.discovery.list({
      includeCandidates: true,
      limit: 10,
    });
    const jsItem = catalog.items.find(
      (item) => item.ref.skillId === "inventory.discard_away",
    );
    assert.ok(jsItem !== undefined, "JS candidate should appear in discovery");
    assert.equal(jsItem.inlineInputSchema?.type, "object");
    assert.equal(jsItem.artifactFormat, "ludens.skill-js");
    assert.equal(jsItem.hasVerify, true);

    // 4. Resolve and execute live in L4 Worker+VM (first with bounce-back -> verify fails; then clean drop -> verify passes)
    let worldCount = 10;
    let bounceBack = true;
    const adapter: SkillAdapterPort = {
      binding: BINDING,
      async getEnvironment() {
        return {
          adapterId: "e2e-adapter",
          gameVersion: GAME_VERSION,
          environmentRevision: "env-1",
        };
      },
      async getBaseImplementation(identity) {
        if (identity.bindingKey === "test/base/self.observe") {
          return {
            identity,
            readOnly: true,
            invoke: async (req) => ({
              operationId: req.operationId,
              status: "completed",
              summary: "observed",
              observedAt: 10_000,
              evidence: [],
              consumedEffects: [],
              effectsKnown: true,
              output: { count: worldCount, yaw: 0.5 },
            }),
          };
        }
        return {
          identity,
          readOnly: false,
          declareEffects: () => [{ effectKey: "inventory.drop", amount: 1 }],
          invoke: async (req) => {
            const amount = Number(req.inputs.amount);
            if (!bounceBack) worldCount -= amount;
            return {
              operationId: req.operationId,
              status: "completed",
              summary: `dropped ${amount}`,
              observedAt: 10_000,
              evidence: [],
              consumedEffects: [{ effectKey: "inventory.drop", amount: 1 }],
              effectsKnown: true,
              output: { dropped: amount },
            };
          },
        };
      },
      async getOperationStatus() {
        return { status: "unknown" };
      },
      async reserveEffect() {
        return { kind: "reserved" };
      },
      async settleEffect() {},
    };

    const resolveEnv = {
      actualGameVersion: GAME_VERSION,
      environmentRevision: "env-1",
      allowedNamespaces: ["test"],
      bindings: [
        {
          implementationId: "e2e.observe.impl",
          implementationVersion: "1",
          bindingKey: "test/base/self.observe",
          available: true,
          readOnly: true,
        },
        {
          implementationId: "e2e.drop.impl",
          implementationVersion: "1",
          bindingKey: "test/base/item.drop",
          available: true,
          readOnly: false,
        },
      ],
      authorization: { grantRef: "grant-e2e", allowedNamespaces: ["test"] },
      budget: DEFAULT_RESUME_BUDGET,
    };

    const denied = await layer.resolver.resolve(candidateRef, { amount: 2 }, {
      ...resolveEnv, budget: { ...DEFAULT_RESUME_BUDGET, maxCalls: 32 },
    });
    assert.equal(denied.status, "denied");
    assert.equal(denied.code, "budget_exceeded");
    assert.match(denied.diagnostics[0].message, /maxCalls.*requested.?[ =:]64.*granted.?[ =:]32/i);
    const resolved = await layer.resolver.resolve(
      candidateRef,
      { amount: 2 },
      resolveEnv,
    );
    assert.equal(resolved.status, "resolved", JSON.stringify(resolved));

    const runtime = createSkillExecutionRuntime({
      store: materialStore,
      clock: () => 10_000,
    });
    const grantAuthority = {
      check: async () => ({
        allowed: true as const,
        grantRef: "grant-e2e",
        allowedNamespaces: ["test"],
      }),
    };
    const sessionId = toolContext.sessionId;
    const candidateTrials = () =>
      registry.getCandidate(candidateRef.namespace, candidateRef.skillId, 1, layer.readerContext);
    const runTrial = async (label: string) => {
      const executionId = `exec-e2e-${label}`;
      const materialRef = `mat-e2e-${label}`;
      await materialStore.create(createExecutionMaterial({
        materialRef,
        sessionId,
        origin: { sessionId, turnId: `turn-${label}`, runId: `run-${label}`, toolCallId: `tc-${label}` },
        description: resolved.description,
        binding: BINDING,
        environment: await adapter.getEnvironment(),
        clock: () => 10_000,
      }));
      const started = await runtime.start({ executionId, materialRef, adapter, grantAuthority });
      assert.equal(started.kind, "accepted");
      return { executionId, materialRef, status: await waitForTerminal(runtime, executionId) };
    };

    // Run 1: bounceBack = true -> verify rejects, promote_after_trial refuses to publish!
    const { status: statusFail } = await runTrial("fail");
    assert.equal(statusFail.status, "failed");
    assert.equal(statusFail.error?.code, "verify_failed");

    const promoteFailRes = await manageTool.handler(
      {
        op: "promote_after_trial",
        payload: { ref: candidateRef, executionId: "exec-e2e-fail" },
      },
      toolContext,
    );
    assert.equal(promoteFailRes.status, "completed", promoteFailRes.content);
    const promoteFailPayload = JSON.parse(promoteFailRes.content) as {
      readonly promoted: boolean;
      readonly trial: { readonly outcome: string };
    };
    assert.equal(promoteFailPayload.promoted, false);
    assert.equal(promoteFailPayload.trial.outcome, "failed");

    // Run 2: bounceBack = false -> verify passes, promote_after_trial publishes!
    bounceBack = false;
    const succeeded = await runTrial("ok");
    assert.equal(succeeded.status.status, "completed");

    bounceBack = true;
    const failed = await runTrial("auto-fail");
    assert.equal(failed.status.status, "failed");
    const previousTrials = (await candidateTrials()).trialRecordIds;
    await layer.recordExecutionEvidence(succeeded.executionId, "other-session");
    await layer.recordExecutionEvidence("missing-execution", sessionId);
    assert.deepEqual((await candidateTrials()).trialRecordIds, previousTrials);

    const recordTrial = registry.recordTrial;
    let observedTrialAttempts = 0;
    t.mock.method(registry, "recordTrial", async (...args: Parameters<typeof recordTrial>) => {
      const [trial, context] = args;
      if (trial.mutationId === `auto_trial:${succeeded.executionId}` && ++observedTrialAttempts === 1) {
        await registry.recordValidation({
          ref: candidateRef,
          validatorId: "e2e-concurrent-validator",
          validatorVersion: "1",
          status: "passed",
          mutationId: "m-concurrent-validation",
          expectedRevision: trial.expectedRevision,
        }, context);
      }
      return recordTrial(...args);
    });
    await Promise.all([
      layer.recordExecutionEvidence(succeeded.executionId, sessionId),
      layer.recordExecutionEvidence(failed.executionId, sessionId),
      layer.recordExecutionEvidence(succeeded.executionId, sessionId),
    ]);
    const candidate = await candidateTrials();
    assert.equal(observedTrialAttempts, 2, "a validation mutation made the first trial write stale");
    assert.equal(candidate.status, "open");
    const trialRecords = await Promise.all(candidate.trialRecordIds
      .filter((id) => !previousTrials.includes(id))
      .map((id) => registry.getEvidenceRecord(id, layer.readerContext)));
    const trials = trialRecords.filter((record) => record !== null && "trialId" in record);
    assert.equal(trials.length, 2);
    for (const [execution, outcome] of [[succeeded, "observed"], [failed, "failed"]] as const) {
      const ref = `execution:${execution.materialRef}`;
      const matching = trials.filter((record) => record.evidenceRefs.includes(ref));
      assert.deepEqual(matching.map((record) => record.outcome), [outcome], execution.executionId);
    }

    const promoteOkRes = await manageTool.handler(
      {
        op: "promote_after_trial",
        payload: { executionId: succeeded.executionId },
      },
      toolContext,
    );
    assert.equal(promoteOkRes.status, "completed", promoteOkRes.content);
    const promoteOkPayload = JSON.parse(promoteOkRes.content) as {
      readonly promoted: boolean;
      readonly trial: { readonly outcome: string };
    };
    assert.equal(promoteOkPayload.promoted, true);
    assert.equal(promoteOkPayload.trial.outcome, "observed");
    assert.deepEqual((await candidateTrials()).trialRecordIds, candidate.trialRecordIds);

    await runtime.shutdown();
  });
});
