import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { deriveEnvironmentBindingId } from "@ludens/composition/events";
import { createLeaseManager } from "@ludens/composition/lease";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import { createSessionRuntime, type CreateSessionRuntimeInput } from "@ludens/composition/session-runtime";
import { createDeploymentLockedClosureValidator, DERIVED_SKILL_CONTRACT_REF } from "@ludens/composition/skills";
import { createDeploymentStores } from "@ludens/composition/stores";
import type { ToolCall } from "@ludens/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning";
import {
  createGridworldAdapterModule,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  gridworldBaseDefinitionFor,
} from "@ludens/gridworld-adapter";

async function withRuntimeFixture(run: (input: CreateSessionRuntimeInput) => Promise<void>) {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-trial-lifecycle-"));
  let stores: Awaited<ReturnType<typeof createDeploymentStores>>;
  stores = await createDeploymentStores({
    dataDir,
    lockedClosureValidator: createDeploymentLockedClosureValidator({
      registry: () => stores.registry,
      contracts: GRIDWORLD_CONTRACTS,
      namespaces: ["gridworld"],
    }),
  });
  const module = createGridworldAdapterModule();
  const world = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };
  const baseImplementations = { entries: [] };
  const host = await module.createHost({
    connection: { seed: 0, tokenCount: 2 },
    dataDir: join(dataDir, "adapter"),
    worldIdentity: world,
    baseImplementations,
  });
  const packageId = GRIDWORLD_MANIFEST.packageId;
  try {
    await run({
      module,
      manifest: { ...GRIDWORLD_MANIFEST, game: { gameId: "gridworld" } },
      host,
      leaseManager: createLeaseManager(host),
      stores,
      world,
      environment: {
        ...world, packageId, adapterId: "gridworld", gameId: "gridworld",
        environmentBindingId: deriveEnvironmentBindingId({ packageId, adapterId: "gridworld", gameId: "gridworld", world }),
        sourceId: "gridworld-events", sourceEpoch: "epoch-1",
      },
      binding: { portId: "gridworld-port", scopeId: "world-1" },
      baseImplementations,
      contracts: GRIDWORLD_CONTRACTS,
      resourceScope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      profileId: "profile-1",
      partition: "shared",
      allowedNamespaces: ["gridworld"],
      grants: [{ sessionId: "session-1", grantRef: "grant-1", allowedNamespaces: ["gridworld"] }],
      primaryGrantRef: "grant-1",
      model: { id: "fake", async generate(request) {
        return { finishReason: "stop", content: "Done.", metadata: { providerId: "fake", model: request.model } };
      } },
      prompts: createCompositionPrompts(),
      profiles: buildReasoningProfiles({
        provider: "fake",
        models: { fast: "fast-model", deliberate: "deliberate-model" },
        fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 2 },
        deliberate: { ...DEFAULT_DELIBERATE_REASONING_TEMPLATE, maxModelCalls: 2 },
      }),
      session: { worldSessionId: "world-1" },
    });
  } finally {
    await host.shutdown();
    await stores.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

it("keeps the latest candidate reminders through busy turns and consumes them on the first idle turn", async () => {
  await withRuntimeFixture(async (input) => {
    const tails: string[] = [];
    const now = Date.now();
    let busy = true;
    const handle = await createSessionRuntime({
      ...input,
      profiles: {
        ...input.profiles,
        fast: { ...input.profiles.fast, context: {
          ...input.profiles.fast.context, maxDynamicEntries: 16, budget: { maxInputTokens: 64_000, maxOutputTokens: 2_000 },
        } },
      },
      getActiveContinuation: () => busy ? { executionId: "exec-busy", skillLabel: "grid.observe" } : null,
      model: { id: "fake", async generate(request) {
        tails.push(request.messages.filter((message) => message.content?.includes("<runtime_context>"))
          .map((message) => message.content).join("\n"));
        return { finishReason: "stop", content: "Done.", metadata: { providerId: "fake", model: request.model } };
      } },
    });
    try {
      const remind = handle.learningTriageTools?.onMainAgentSignal;
      assert.ok(remind);
      for (let index = 0; index < 9; index += 1) {
        remind({
          id: `trial-${index}`, summary: `Candidate reminder ${index}.`,
          kind: "event", source: "learning_opportunity", createdAt: now + (index === 0 ? 20 : index),
        });
      }
      remind({
        id: "trial-8", summary: "Updated candidate reminder.",
        kind: "event", source: "learning_opportunity", createdAt: now + 9,
      });
      for (const inFlight of [true, true, false, false]) {
        busy = inFlight;
        await handle.runtime.run({ trigger: { type: "user_input", content: "Observe." } });
      }
      assert.equal(tails.length, 4);
      for (const [index, tail] of tails.slice(0, 3).entries()) {
        assert.equal(tail.match(/Updated candidate reminder\./g)?.length, 1, `turn ${index + 1}: ${tail.split("\n").filter(line => line.includes("Signal")).join("\n")}`);
        assert.doesNotMatch(tail, /Candidate reminder [08]\./);
        assert.match(tail, /Candidate reminder 1\./);
      }
      assert.match(tails[1]!, /skill__execute is busy/);
      assert.doesNotMatch(tails[2]!, /skill__execute is busy/);
      assert.doesNotMatch(tails[3]!, /candidate reminder/i);
    } finally {
      await handle.close();
    }
  });
});

it("records trial and release usage with metrics disabled and promotes only on the Agent's call", async () => {
  await withRuntimeFixture(async (input) => {
    const { registry, sessionStorage, materialStore } = input.stores;
    const context = {
      actorId: "composition-agent", source: "test", readableNamespaces: ["gridworld"],
      permissions: ["registry.read", "registry.candidate.read", "registry.candidate.write", "registry.evidence.validation"] as const,
    };
    const move = GRIDWORLD_BASE_SKILLS[0];
    const base = gridworldBaseDefinitionFor(move.skillId);
    const { ref: source } = await registry.registerBase({
      definition: base, contract: base.execution.contract,
      implementation: { bindingKey: move.bindingKey, implementationId: move.implementationId, implementationVersion: move.implementationVersion },
      providerRegistrationRevision: "1", mutationId: "register", expectedRevision: 0,
    }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });
    const { ref } = await registry.createCandidate({
      definition: {
        kind: "derived", namespace: "gridworld", skillId: "grid.trial_sample", version: "1.0.0",
        description: "Return a sample reading.",
        gameVersionRequirement: { type: "exact", scheme: "gridworld.semver", value: "1.0.0" },
        inputContract: DERIVED_SKILL_CONTRACT_REF, outputContract: DERIVED_SKILL_CONTRACT_REF,
        dependencyRefs: [], lineage: { relation: "derived-from", sources: [source] },
        execution: { type: "derived", artifact: { id: "grid.trial_sample", version: "1", content: JSON.stringify({
          format: "ludens.skill-js", schemaVersion: 1,
          inputSchema: { type: "object", fields: {} },
          outputSchema: { type: "object", fields: { skill: { type: "string" }, count: { type: "number" } } },
          dependencies: {},
          code: "return { skill: 'grid.trial_sample', count: 3 };",
          verify: "return { ok: output.count === 3, reason: 'Sample count checked.' };",
        }) } },
      },
      mutationId: "derive", expectedRevision: 0, changeSummary: "Create a sample candidate.",
    }, context);
    await registry.recordValidation({
      ref, validatorId: "fixture", validatorVersion: "1", status: "passed", mutationId: "validate", expectedRevision: 1,
    }, context);
    let nextCall: ToolCall | undefined;
    const handle = await createSessionRuntime({
      ...input,
      shortActionWaitMs: 3_000,
      model: { id: "fake", async generate(request) {
        const metadata = { providerId: "fake", model: request.model };
        const call = nextCall;
        nextCall = undefined;
        return call === undefined
          ? { finishReason: "stop", content: "Done.", metadata }
          : { finishReason: "tool_calls", toolCalls: [call], metadata };
      } },
    });
    try {
      const callTool = async (call: ToolCall) => {
        nextCall = call;
        await handle.runtime.run({ trigger: { type: "user_input", content: call.id } });
        const transcript = await sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const result = transcript.filter(({ message }) => message.metadata?.toolName === call.name).at(-1)?.message;
        assert.ok(result, call.id);
        assert.equal(result.metadata?.toolResultStatus, "completed", result.content ?? call.id);
        return result;
      };
      const trial = await callTool({ id: "Trial run", name: "skill__execute", arguments: { skill: ref, inputs: {} } });
      const executionId = trial.metadata?.externalExecutionId;
      assert.ok(typeof executionId === "string");
      await handle.flushSkillMetrics?.();

      const candidate = await registry.getCandidate(ref.namespace, ref.skillId, 1, context);
      assert.equal(candidate.status, "open");
      assert.equal((await registry.getExact(ref, context)).releases.length, 0);
      assert.equal(candidate.trialRecordIds.length, 1);
      const trialId = candidate.trialRecordIds[0]!;
      const evidence = await registry.getEvidenceRecord(trialId, context);
      assert.ok(evidence !== null && "trialId" in evidence);
      assert.equal(evidence.outcome, "observed");
      const material = await materialStore.findByExecutionId(executionId);
      assert.ok(material);
      assert.deepEqual(material.report.output, { skill: "grid.trial_sample", count: 3 });
      assert.ok(evidence.evidenceRefs.includes(`execution:${material.materialRef}`), evidence.evidenceRefs.join(", "));

      const summary = trial.content ?? "";
      assert.match(summary, /completed\. output=\{"skill":"grid\.trial_sample","count":3\}/);
      assert.match(summary, /Read full report with skill__result/);
      assert.ok(summary.includes(
        `Candidate trial completed for grid.trial_sample@1.0.0. To promote it to an active release, call skill__manage({ op: "promote_after_trial", payload: { executionId: "${executionId}" } }).`
      ), summary);
      assert.doesNotMatch(summary, /contentHash/);
      assert.equal(summary.match(/promote_after_trial/g)?.length, 1, summary);

      const promotion = await callTool({
        id: "Promote trial", name: "skill__manage", arguments: { op: "promote_after_trial", payload: { executionId } },
      });
      assert.match(promotion.content ?? "", /"promoted":true/);
      const published = await registry.getExact(ref, context);
      const [release] = published.releases;
      assert.equal(release?.status, "active");
      assert.deepEqual(release.trialRecordIds, [trialId]);
      assert.deepEqual((await registry.getCandidate(ref.namespace, ref.skillId, 1, context)).trialRecordIds, [trialId]);

      const usage = await callTool({ id: "Use release", name: "skill__execute", arguments: { skill: ref, inputs: {} } });
      assert.doesNotMatch(usage.content ?? "", /promote_after_trial/);
      const usageExecutionId = usage.metadata?.externalExecutionId;
      assert.ok(typeof usageExecutionId === "string");
      await handle.flushSkillMetrics?.();
      const receipt = await registry.getMutation(`auto_usage:${usageExecutionId}`, context);
      assert.equal(receipt?.recordIds.length, 1);
      const usageRecord = await registry.getEvidenceRecord(receipt.recordIds[0]!, context);
      assert.ok(usageRecord !== null && "usageId" in usageRecord);
      assert.equal(usageRecord.releaseId, release.releaseId);
      assert.equal(usageRecord.executionId, usageExecutionId);
      assert.match(usageRecord.summary, /completed, completeness complete/);
    } finally {
      await handle.close();
    }
  });
});
