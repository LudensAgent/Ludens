import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createToolAccessPolicy, DEFAULT_ALLOWED_TOOLS } from "@ludensagent/composition/access-policy";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { defaultModeForTrigger, resolveModeDefaults } from "@ludensagent/composition/mode-defaults";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import { createReflexStore, createReflexTools, REFLEX_TOOL_NAMES } from "@ludensagent/composition/reflex";
import { createSessionRuntime, type CreateSessionRuntimeInput } from "@ludensagent/composition/session-runtime";
import { createDeploymentLockedClosureValidator, DERIVED_SKILL_CONTRACT_REF } from "@ludensagent/composition/skills";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { createScheduleWakeupTool, createWakeupStore } from "@ludensagent/composition/wakeups";
import {
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state";
import type { ToolCall } from "@ludensagent/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";

async function withRuntimeFixture(
  run: (input: CreateSessionRuntimeInput) => Promise<void>,
  options?: { readonly baseImplementations?: CreateSessionRuntimeInput["baseImplementations"] }
) {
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
  const baseImplementations = options?.baseImplementations ?? { entries: [] };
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
          ...input.profiles.fast.context, maxDynamicEntries: 16, budget: { maxInputTokens: 64_000, maxOutputTokens: 2_048 },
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

it("suppresses promote_after_trial hint when a derived trial returns ok=false", async () => {
  await withRuntimeFixture(async (input) => {
    const { registry, sessionStorage } = input.stores;
    const context = {
      actorId: "composition-agent", source: "test", readableNamespaces: ["gridworld"],
      permissions: ["registry.read", "registry.candidate.read", "registry.candidate.write", "registry.evidence.validation"] as const,
    };
    const move = GRIDWORLD_BASE_SKILLS[0];
    const base = gridworldBaseDefinitionFor(move.skillId);
    const { ref: source } = await registry.registerBase({
      definition: base, contract: base.execution.contract,
      implementation: { bindingKey: move.bindingKey, implementationId: move.implementationId, implementationVersion: move.implementationVersion },
      providerRegistrationRevision: "1", mutationId: "register-not-ok", expectedRevision: 0,
    }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });
    const { ref } = await registry.createCandidate({
      definition: {
        kind: "derived", namespace: "gridworld", skillId: "grid.trial_not_ok", version: "1.0.0",
        description: "Return ok=false when precondition fails.",
        gameVersionRequirement: { type: "exact", scheme: "gridworld.semver", value: "1.0.0" },
        inputContract: DERIVED_SKILL_CONTRACT_REF, outputContract: DERIVED_SKILL_CONTRACT_REF,
        dependencyRefs: [], lineage: { relation: "derived-from", sources: [source] },
        execution: { type: "derived", artifact: { id: "grid.trial_not_ok", version: "1", content: JSON.stringify({
          format: "ludens.skill-js", schemaVersion: 1,
          inputSchema: { type: "object", fields: {} },
          outputSchema: { type: "object", fields: { ok: { type: "boolean" }, stopReason: { type: "string" } } },
          dependencies: {},
          code: "return { ok: false, stopReason: 'health_below_min' };",
          verify: "return { ok: true, reason: 'Checked.' };",
        }) } },
      },
      mutationId: "derive-not-ok", expectedRevision: 0, changeSummary: "Create ok=false candidate.",
    }, context);
    await registry.recordValidation({
      ref, validatorId: "fixture", validatorVersion: "1", status: "passed", mutationId: "validate-not-ok", expectedRevision: 1,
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
      nextCall = { id: "Trial not-ok", name: "skill__execute", arguments: { skill: ref, inputs: {} } };
      await handle.runtime.run({ trigger: { type: "user_input", content: "Run candidate" } });
      const transcript = await sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
      const result = transcript.filter(({ message }) => message.metadata?.toolName === "skill__execute").at(-1)?.message;
      assert.ok(result);
      const summary = result.content ?? "";
      assert.doesNotMatch(summary, /promote_after_trial/, summary);
      assert.match(summary, /returned ok=false; inspect output\/stopReason before promoting or revise via skill__author/, summary);
    } finally {
      await handle.close();
    }
  });
});

it("surfaces cache-stable standing reflexes and idle-wait streak facts in runtime context", async () => {
  const baseImplementations = {
    entries: createGridworldImplementations((bindingKey) => {
      const entry = GRIDWORLD_BASE_SKILLS.find((skill) => skill.bindingKey === bindingKey);
      assert.ok(entry !== undefined);
      return {
        bindingKey,
        implementationId: entry.implementationId,
        implementationVersion: entry.implementationVersion,
        registrationId: `reg-${entry.skillId}`,
        providerRegistrationRevision: "1",
      };
    }),
  };
  await withRuntimeFixture(async (input) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-reflex-idle-"));
    try {
      const { registry } = input.stores;
      const move = GRIDWORLD_BASE_SKILLS[0];
      const moveBase = gridworldBaseDefinitionFor(move.skillId);
      const statusBase = { ...moveBase, skillId: "grid.status", description: "Read-only status probe." };
      let moveRef!: Awaited<ReturnType<typeof registry.registerBase>>["ref"];
      for (const [index, base] of [moveBase, statusBase].entries()) {
        const registered = await registry.registerBase({
          definition: base, contract: base.execution.contract,
          implementation: { bindingKey: move.bindingKey, implementationId: move.implementationId, implementationVersion: move.implementationVersion },
          providerRegistrationRevision: "1", mutationId: `register-${index}`, expectedRevision: 0,
        }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });
        if (index === 0) moveRef = registered.ref;
      }
      let now = Date.now();
      const clock = () => now;
      const reflexStore = createReflexStore({ dataDir });
      const wakeupStore = createWakeupStore({ dataDir });
      const reflexTools = createReflexTools({
        sessionKey: "session-test",
        store: reflexStore,
      });
      const wakeupTool = createScheduleWakeupTool({
        sessionKey: "session-test",
        store: wakeupStore,
        clock,
      });
      const tails: string[] = [];
      let nextCall: ToolCall | undefined;
      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        async start(startInput) {
          return {
            kind: "accepted",
            executionId: startInput.executionId,
            status: "completed",
            summary: "moved",
            revision: 1,
          };
        },
      };
      const handle = await createSessionRuntime({
        ...input,
        stores: { ...input.stores, l4: wrappedL4 },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              maxDynamicEntries: 16,
              budget: { maxInputTokens: 64_000, maxOutputTokens: 2_048 },
            },
          },
        },
        clock,
        shortActionWaitMs: 3_000,
        additionalTools: [...reflexTools, wakeupTool],
        additionalToolPackages: [
          {
            manifest: {
              id: "test-reflex-wakeup",
              version: "1.0.0",
              title: "Test reflex and wakeup",
              description: "Reflex and wakeup tools for lifecycle test.",
              tags: ["reflex", "wakeup"],
              toolNames: [...reflexTools.map((tool) => tool.name), wakeupTool.name],
              quickGuide: "Test reflex and wakeup tools.",
              documents: [],
            },
            documents: [],
          },
        ],
        additionalPreloadedPackageIds: ["test-reflex-wakeup"],
        accessPolicy: createToolAccessPolicy({
          allowedTools: [...DEFAULT_ALLOWED_TOOLS, ...Object.values(REFLEX_TOOL_NAMES)],
        }),
        model: { id: "fake", async generate(request) {
          tails.push(request.messages.filter((m) => m.content?.includes("<runtime_context>")).map((m) => m.content).join("\n"));
          const metadata = { providerId: "fake", model: request.model };
          const call = nextCall;
          nextCall = undefined;
          return call === undefined
            ? { finishReason: "stop", content: "Done.", metadata }
            : { finishReason: "tool_calls", toolCalls: [call], metadata };
        } },
      });
      try {
        await handle.runtime.run({ trigger: { type: "user_input", content: "check-init" } });
        assert.match(tails.at(-1)!, /Standing reflexes: none active/);
        assert.doesNotMatch(tails.at(-1)!, /Idle wait fact/);

        await reflexStore.create(
          "session-test",
          {
            id: "ord_lifecycle_1",
            eventType: "entity.hostile_nearby",
            conditions: [],
            skill: moveRef,
            inputs: { direction: "north" },
            createdAt: now,
            expiresAt: now + 5_000,
            maxTriggers: 2,
            triggerCount: 0,
            cooldownSeconds: 5,
          },
          "agent_tool"
        );
        await handle.refreshReflexCache?.();
        now += 1_000;
        await handle.runtime.run({ trigger: { type: "user_input", content: "verify-reflex-1" } });
        const afterSet = tails.at(-1)!;
        assert.match(afterSet, /Standing reflexes \(1 active\): entity\.hostile_nearby->/);

        // Expire reflex: effective prompt context returns to none active (anchored prefix reused)
        now += 6_000;
        await handle.runtime.run({ trigger: { type: "user_input", content: "verify-reflex-expired" } });
        assert.match(tails.at(-1)!, /Standing reflexes: none active/);
        assert.doesNotMatch(tails.at(-1)!, /Standing reflexes \(1 active\)/);

        // Idle wait streak: short wakeup (<60s) does not trigger; non-read-only skill resets;
        // single wakeup >=60s triggers immediately; read-only probe does not reset; 2nd wakeup accumulates plural streak.
        nextCall = { id: "w0", name: "session__schedule_wakeup", arguments: { afterSeconds: 30, note: "short wait" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "wait-short" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-w0" } });
        assert.doesNotMatch(tails.at(-1)!, /Idle wait fact/);

        // Reset before testing single >=60s wakeup
        nextCall = { id: "act-reset", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "act-reset" } });
        const actTranscript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const actResult = actTranscript.filter(({ message }) => message.metadata?.toolName === "skill__execute").at(-1)?.message;
        assert.equal(actResult?.metadata?.toolResultStatus, "completed", actResult?.content ?? "missing skill__execute result");

        nextCall = { id: "w1", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, note: "wait 1" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "wait-1" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-w1" } });
        const afterW1Context = tails.at(-1)!.slice(tails.at(-1)!.indexOf("<runtime_context>"));
        assert.match(afterW1Context, /Idle wait fact: 1 consecutive scheduled wakeup \(~1m scheduled\)/);
        assert.match(afterW1Context, /context__agenda\(checkAfterSeconds\)/);
        assert.doesNotMatch(afterW1Context, /Continuing to wait.*is your choice/);

        nextCall = { id: "probe", name: "skill__execute", arguments: { skill: "grid.status", inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "probe" } });
        const probeTranscript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const probeResult = probeTranscript.filter(({ message }) => message.metadata?.toolName === "skill__execute").at(-1)?.message;
        assert.equal(probeResult?.metadata?.toolResultStatus, "completed", probeResult?.content ?? "missing probe result");
        nextCall = { id: "w2", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, note: "wait 2" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "wait-2" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-w2" } });
        assert.match(tails.at(-1)!, /Idle wait fact: 2 consecutive scheduled wakeups \(~2m scheduled\)/);
        assert.match(tails.at(-1)!, /context__agenda\(checkAfterSeconds\)/);

        // Non-read-only skill clears the idle wait streak
        nextCall = { id: "act", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "act" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-act" } });
        const afterActTail = tails.at(-1)!.split("<runtime_context>").at(-1)!;
        assert.doesNotMatch(afterActTail, /Idle wait fact:/);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, { baseImplementations });
});

it("escalates repeated fast idle wakeups to deliberate mode across a rolling 15m window without blocking wakeup scheduling", async () => {
  const baseImplementations = {
    entries: createGridworldImplementations((bindingKey) => {
      const entry = GRIDWORLD_BASE_SKILLS.find((skill) => skill.bindingKey === bindingKey);
      assert.ok(entry !== undefined);
      return {
        bindingKey,
        implementationId: entry.implementationId,
        implementationVersion: entry.implementationVersion,
        registrationId: `reg-${entry.skillId}`,
        providerRegistrationRevision: "1",
      };
    }),
  };

  await withRuntimeFixture(async (input) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-idle-escalate-"));
    try {
      const { registry } = input.stores;
      const move = GRIDWORLD_BASE_SKILLS[0];
      const moveBase = gridworldBaseDefinitionFor(move.skillId);
      await registry.registerBase({
        definition: moveBase,
        contract: moveBase.execution.contract,
        implementation: {
          bindingKey: move.bindingKey,
          implementationId: move.implementationId,
          implementationVersion: move.implementationVersion,
        },
        providerRegistrationRevision: "1",
        mutationId: "register-move-idle",
        expectedRevision: 0,
      }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });
      let now = Date.now();
      const wakeups = createWakeupStore({ dataDir });
      const wakeupTool = createScheduleWakeupTool({
        store: wakeups,
        sessionKey: "s-idle",
        clock: () => now,
      });
      const modeDefaults = resolveModeDefaults();
      const recordedModes: Array<{ readonly mode: string; readonly reason: string }> = [];
      let currentMode = "fast";
      const tails: string[] = [];
      let nextCall: ToolCall | undefined;

      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        async start(startInput) {
          return {
            kind: "accepted",
            executionId: startInput.executionId,
            status: "completed",
            summary: "moved",
            revision: 1,
          };
        },
      };
      const handle = await createSessionRuntime({
        ...input,
        stores: { ...input.stores, l4: wrappedL4 },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              maxDynamicEntries: 16,
              budget: { maxInputTokens: 64_000, maxOutputTokens: 2_000 },
            },
          },
          deliberate: {
            ...input.profiles.deliberate,
            context: {
              ...input.profiles.deliberate.context,
              maxDynamicEntries: 16,
              budget: {
                maxInputTokens: 64_000,
                maxOutputTokens: input.profiles.deliberate.maxOutputTokens,
              },
            },
          },
        },
        clock: () => now,
        lease: { ttlMs: 3_600_000 },
        shortActionWaitMs: 3_000,
        additionalTools: [wakeupTool],
        additionalToolPackages: [
          {
            manifest: {
              id: "test-idle-wakeup",
              version: "1.0.0",
              title: "Test wakeup",
              description: "Wakeup tool for idle escalation test.",
              tags: ["wakeup"],
              toolNames: [wakeupTool.name],
              quickGuide: "Test wakeup tool.",
              documents: [],
            },
            documents: [],
          },
        ],
        additionalPreloadedPackageIds: ["test-idle-wakeup"],
        accessPolicy: createToolAccessPolicy({ allowedTools: [...DEFAULT_ALLOWED_TOOLS] }),
        reasoning: {
          modeDefaults: (trigger) => defaultModeForTrigger(trigger, modeDefaults),
          onModeChange: (record) => {
            currentMode = record.nextMode;
            recordedModes.push({ mode: record.nextMode, reason: record.reason });
          },
        },
        model: {
          id: "fake",
          async generate(request) {
            tails.push(
              request.messages
                .filter((m) => m.content?.includes("<runtime_context>"))
                .map((m) => m.content)
                .join("\n")
            );
            const metadata = { providerId: "fake", model: request.model };
            const call = nextCall;
            nextCall = undefined;
            return call === undefined
              ? { finishReason: "stop", content: "Done.", metadata }
              : { finishReason: "tool_calls", toolCalls: [call], metadata };
          },
        },
      });
      try {
        const runWakeup = async () => {
          const beforeLen = recordedModes.length;
          await handle.runtime.run({
            trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" },
          });
          return {
            runMode: currentMode,
            changes: recordedModes.slice(beforeLen),
            tail: tails.at(-1)!.split("<runtime_context>").at(-1)!,
          };
        };

        // 1st short fast wakeup (<180s window): stays fast.
        nextCall = { id: "w1", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, mode: "fast", note: "wait 1" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-1" } });
        const wake1 = await runWakeup();
        assert.equal(wake1.runMode, "fast", JSON.stringify(wake1));

        // 2nd consecutive fast wakeup: escalates to deliberate + surfaces review reminder; scheduling still succeeds.
        nextCall = { id: "w2", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, mode: "fast", note: "wait 2" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-2" } });
        const wake2 = await runWakeup();
        assert.equal(wake2.runMode, "deliberate", JSON.stringify(wake2));
        assert.match(wake2.tail, /Idle wait fact: 2 consecutive scheduled wakeups/);
        assert.match(wake2.tail, /Review current state/);

        // A single non-read-only move resets consecutive streak, but a 3rd wait within 15m (total 210s >= 180s)
        // still escalates agent_wakeup to deliberate and reports cumulative 15m wait total.
        nextCall = { id: "act", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "reposition" } });
        now += 60_000;
        nextCall = { id: "w3", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, mode: "fast", note: "wait 3" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-3" } });
        const wake3 = await runWakeup();
        assert.equal(wake3.runMode, "deliberate", JSON.stringify(wake3));
        assert.match(wake3.tail, /total scheduled wait in the last 15m/);

        // After the 15m rolling window expires and an action runs, a fresh single short fast wakeup stays fast.
        nextCall = { id: "act2", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "west" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "act-later" } });
        now += 16 * 60_000;
        nextCall = { id: "w4", name: "session__schedule_wakeup", arguments: { afterSeconds: 60, mode: "fast", note: "fresh wait" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-4" } });
        const wake4 = await runWakeup();
        assert.equal(wake4.runMode, "fast", JSON.stringify(wake4));
        assert.doesNotMatch(wake4.tail, /total scheduled wait in the last 15m/);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, { baseImplementations });
});

it("keeps Idle wait fact visible across failed probes, look actions, and interleaved 15m waits while clamping early replacements and clearing on checklist progress", async () => {
  const baseImplementations = {
    entries: createGridworldImplementations((bindingKey) => {
      const entry = GRIDWORLD_BASE_SKILLS.find((skill) => skill.bindingKey === bindingKey);
      assert.ok(entry !== undefined);
      return {
        bindingKey,
        implementationId: entry.implementationId,
        implementationVersion: entry.implementationVersion,
        registrationId: `reg-${entry.skillId}`,
        providerRegistrationRevision: "1",
      };
    }),
  };

  await withRuntimeFixture(async (input) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-idle-resilience-"));
    try {
      const { registry } = input.stores;
      const move = GRIDWORLD_BASE_SKILLS[0];
      const moveBase = gridworldBaseDefinitionFor(move.skillId);
      await registry.registerBase({
        definition: moveBase,
        contract: moveBase.execution.contract,
        implementation: {
          bindingKey: move.bindingKey,
          implementationId: move.implementationId,
          implementationVersion: move.implementationVersion,
        },
        providerRegistrationRevision: "1",
        mutationId: "register-move-idle-resilience",
        expectedRevision: 0,
      }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });
      const lookBase = {
        ...moveBase,
        skillId: "grid.look",
        description: "Orient gaze without world mutation.",
      };
      await registry.registerBase({
        definition: lookBase,
        contract: lookBase.execution.contract,
        implementation: {
          bindingKey: move.bindingKey,
          implementationId: move.implementationId,
          implementationVersion: move.implementationVersion,
        },
        providerRegistrationRevision: "1",
        mutationId: "register-look-idle-resilience",
        expectedRevision: 0,
      }, { actorId: "installer", source: "test", providerId: "gridworld", permissions: ["registry.base.register"] });

      let now = Date.now();
      const wakeups = createWakeupStore({ dataDir });
      const wakeupTool = createScheduleWakeupTool({
        store: wakeups,
        sessionKey: "s-idle-resilience",
        clock: () => now,
      });
      const modeDefaults = resolveModeDefaults();
      let currentMode = "fast";
      const tails: string[] = [];
      let nextCall: ToolCall | undefined;
      let nextExecStatus: "completed" | "failed" = "completed";
      const workspaceStore = createWorkingContextStore({
        persistence: createInMemoryWorkingContextPersistence(),
        clock: () => now,
      });

      const wrappedL4: typeof input.stores.l4 = {
        ...input.stores.l4,
        async start(startInput) {
          const status = nextExecStatus;
          nextExecStatus = "completed";
          return {
            kind: "accepted",
            executionId: startInput.executionId,
            status,
            summary: status === "failed" ? "no_observed_target: nothing mature" : "ok",
            revision: 1,
          };
        },
      };
      const idleWaitDeltas: number[] = [];
      const handle = await createSessionRuntime({
        ...input,
        stores: { ...input.stores, l4: wrappedL4 },
        onIdleWaitRecorded: (deltaMs) => { idleWaitDeltas.push(deltaMs); },
        contextState: { enabled: true, workspace: { store: workspaceStore } },
        profiles: {
          ...input.profiles,
          fast: {
            ...input.profiles.fast,
            context: {
              ...input.profiles.fast.context,
              maxDynamicEntries: 16,
              budget: {
                maxInputTokens: 64_000,
                maxOutputTokens: input.profiles.fast.maxOutputTokens,
              },
            },
          },
          deliberate: {
            ...input.profiles.deliberate,
            context: {
              ...input.profiles.deliberate.context,
              maxDynamicEntries: 16,
              budget: {
                maxInputTokens: 64_000,
                maxOutputTokens: input.profiles.deliberate.maxOutputTokens,
              },
            },
          },
        },
        clock: () => now,
        lease: { ttlMs: 3_600_000 },
        shortActionWaitMs: 3_000,
        additionalTools: [wakeupTool],
        additionalToolPackages: [
          {
            manifest: {
              id: "test-idle-wakeup-resilience",
              version: "1.0.0",
              title: "Test wakeup",
              description: "Wakeup tool for idle resilience test.",
              tags: ["wakeup"],
              toolNames: [wakeupTool.name],
              quickGuide: "Test wakeup tool.",
              documents: [],
            },
            documents: [],
          },
        ],
        additionalPreloadedPackageIds: ["test-idle-wakeup-resilience"],
        accessPolicy: createToolAccessPolicy({ allowedTools: [...DEFAULT_ALLOWED_TOOLS] }),
        reasoning: {
          modeDefaults: (trigger) => defaultModeForTrigger(trigger, modeDefaults),
          onModeChange: (record) => {
            currentMode = record.nextMode;
          },
        },
        model: {
          id: "fake",
          async generate(request) {
            tails.push(
              request.messages
                .filter((m) => m.content?.includes("<runtime_context>"))
                .map((m) => m.content)
                .join("\n")
            );
            const metadata = { providerId: "fake", model: request.model };
            const call = nextCall;
            nextCall = undefined;
            return call === undefined
              ? { finishReason: "stop", content: "Done.", metadata }
              : { finishReason: "tool_calls", toolCalls: [call], metadata };
          },
        },
      });
      try {
        const lastTail = () => tails.at(-1)!.split("<runtime_context>").at(-1)!;
        const ws = await workspaceStore.create({
          sessionId: handle.sessionId,
          goal: "Finish harvest",
          checklist: ["Gather crop"],
          select: true,
        });

        // 1. Early-replaced wakeup clamps unfired prior wait to actual elapsed seconds (10s + 110s = 120s < 180s).
        nextCall = { id: "w-early-1", name: "session__schedule_wakeup", arguments: { afterSeconds: 110, mode: "fast", note: "wait A" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-early-1" } });
        now += 10_000;
        nextCall = { id: "w-early-2", name: "session__schedule_wakeup", arguments: { afterSeconds: 110, mode: "fast", note: "wait B" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-early-2" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "inspect-clamped" } });
        assert.match(lastTail(), /Idle wait fact: 2 consecutive scheduled wakeups \(~2m scheduled\)/, lastTail());
        assert.doesNotMatch(lastTail(), /~4m/, lastTail());

        // Clear via completed non-read-only move; rolling window is only 120s (< 180s) so Idle wait fact clears.
        nextCall = { id: "act-clear", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "act-clear" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-act-clear" } });
        assert.doesNotMatch(lastTail(), /Idle wait fact:/, lastTail());

        // Advance past 15m window to start a fresh sequence.
        now += 16 * 60_000;

        // 2. Failed non-read-only skill and read-only `grid.look` must NOT reset consecutiveIdleWakeups.
        nextCall = { id: "w-fail-1", name: "session__schedule_wakeup", arguments: { afterSeconds: 110, mode: "fast", note: "wait 1" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-fail-1" } });
        now += 110_000;
        await handle.runtime.run({ trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" } });
        assert.equal(currentMode, "fast");
        nextExecStatus = "failed";
        nextCall = { id: "act-fail", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "failed-probe" } });
        nextCall = { id: "act-look", name: "skill__execute", arguments: { skill: "grid.look", inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "look-probe" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "check-after-failed-and-look" } });
        assert.match(lastTail(), /Idle wait fact: 1 consecutive scheduled wakeup \(~2m scheduled\)/, lastTail());

        // 3. Second 110s wakeup pushes rolling 15m total to 220s (>= 180s); even after a completed minor move
        // resets consecutiveIdleWakeups to 0, the rolling 15m Idle wait fact stays visible and agent_wakeup escalates.
        nextCall = { id: "w-fail-2", name: "session__schedule_wakeup", arguments: { afterSeconds: 110, mode: "fast", note: "wait 2" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-fail-2" } });
        now += 110_000;
        await handle.runtime.run({ trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" } });
        assert.equal(currentMode, "deliberate");
        nextCall = { id: "act-minor", name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "west" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "minor-interleaved-action" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "check-rolling-after-minor-action" } });
        assert.match(lastTail(), /Idle wait fact: ~4m total scheduled wait across 2 wakeups in the last 15m/, lastTail());
        assert.match(lastTail(), /context__agenda\(checkAfterSeconds\)/, lastTail());

        // Even with consecutiveIdleWakeups === 0, an agent_wakeup under high rolling wait still escalates to deliberate.
        await handle.runtime.run({ trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" } });
        assert.equal(currentMode, "deliberate");

        // 4. Completing a workspace checklist item clears the rolling idle-wait history.
        await workspaceStore.update({
          sessionId: handle.sessionId,
          operationId: "op-done-chk-1",
          workspaceId: ws.workspaceId,
          expectedRevision: ws.revision,
          checklistOps: [{ op: "mark_done", id: "chk_1" }],
        });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-checklist-done" } });
        assert.doesNotMatch(lastTail(), /Idle wait fact:/, lastTail());

        // 5. Replacing an unfired wakeup with afterSeconds=0 clamps its recorded wait without adding a new streak entry.
        nextCall = { id: "w-cancel-1", name: "session__schedule_wakeup", arguments: { afterSeconds: 110, mode: "fast", note: "will cancel" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "schedule-then-cancel" } });
        now += 5_000;
        nextCall = { id: "w-cancel-0", name: "session__schedule_wakeup", arguments: { afterSeconds: 0, mode: "fast", note: "continue now" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "cancel-with-zero" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "inspect-after-zero-cancel" } });
        assert.doesNotMatch(lastTail(), /Idle wait fact:/, lastTail());

        // 6. Four interleaved short wakeups (each 30s, total 120s < 180s, separated by completed moves)
        // surface cumulative recentIdleWait in the tool response, keep Idle wait fact visible, and escalate agent_wakeup.
        now += 16 * 60_000;
        const readLastWakeupPayload = async (): Promise<Record<string, unknown>> => {
          const transcript = await input.stores.sessionStorage.read((stores) =>
            stores.transcript.read(handle.sessionId)
          );
          const msg = transcript
            .filter(({ message }) => message.metadata?.toolName === "session__schedule_wakeup")
            .at(-1)?.message;
          assert.ok(msg?.content, "missing schedule_wakeup tool result");
          return JSON.parse(msg.content) as Record<string, unknown>;
        };
        for (let i = 1; i <= 4; i += 1) {
          nextCall = {
            id: `w-short-${i}`,
            name: "session__schedule_wakeup",
            arguments: { afterSeconds: 30, mode: "fast", note: `short interleaved ${i}` },
          };
          await handle.runtime.run({ trigger: { type: "user_input", content: `short-wait-${i}` } });
          const payload = await readLastWakeupPayload();
          if (i === 1) {
            assert.equal(payload.recentIdleWait, undefined, "1st wakeup omits recentIdleWait");
          } else {
            assert.deepEqual(payload.recentIdleWait, {
              windowMinutes: 15,
              wakeups: i,
              totalScheduledSeconds: i * 30,
              consecutiveWakeups: 1,
            });
          }
          now += 30_000;
          await handle.runtime.run({ trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" } });
          assert.equal(currentMode, i < 4 ? "fast" : "deliberate", `wakeup #${i} mode`);
          // Interleave a completed non-read-only move after each short wait to reset consecutiveIdleWakeups.
          nextCall = { id: `act-short-${i}`, name: "skill__execute", arguments: { skill: move.skillId, inputs: { target: "east" } } };
          await handle.runtime.run({ trigger: { type: "user_input", content: `interleave-move-${i}` } });
        }
        await handle.runtime.run({ trigger: { type: "user_input", content: "check-interleaved-short-rolling" } });
        assert.match(lastTail(), /Idle wait fact: ~2m total scheduled wait across 4 wakeups in the last 15m/, lastTail());
        assert.match(lastTail(), /context__agenda\(checkAfterSeconds\)/, lastTail());
        assert.ok(idleWaitDeltas.some((d) => d < 0), "early wakeup replacement must emit negative idle wait clamp delta");
        assert.ok(idleWaitDeltas.reduce((sum, d) => sum + d, 0) > 0, "net recorded idle wait must be positive");
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }, { baseImplementations });
});

it("surfaces focus-drift facts and escalates fast event runs to deliberate when an action targets a blocked checklist item", async () => {
  const baseImplementations = {
    entries: createGridworldImplementations((bindingKey) => {
      const entry = GRIDWORLD_BASE_SKILLS.find((skill) => skill.bindingKey === bindingKey);
      assert.ok(entry !== undefined);
      return {
        bindingKey,
        implementationId: entry.implementationId,
        implementationVersion: entry.implementationVersion,
        registrationId: `reg-${entry.skillId}`,
        providerRegistrationRevision: "1",
      };
    }),
  };

  await withRuntimeFixture(async (input) => {
    const { registry } = input.stores;
    const move = GRIDWORLD_BASE_SKILLS[0];
    const moveBase = gridworldBaseDefinitionFor(move.skillId);
    await registry.registerBase(
      {
        definition: moveBase,
        contract: moveBase.execution.contract,
        implementation: {
          bindingKey: move.bindingKey,
          implementationId: move.implementationId,
          implementationVersion: move.implementationVersion,
        },
        providerRegistrationRevision: "1",
        mutationId: "register-move-drift",
        expectedRevision: 0,
      },
      {
        actorId: "installer",
        source: "test",
        providerId: "gridworld",
        permissions: ["registry.base.register"],
      }
    );
    let now = Date.now();
    const workspaceStore = createWorkingContextStore({
      persistence: createInMemoryWorkingContextPersistence(),
      clock: () => now,
    });
    const modeDefaults = resolveModeDefaults();
    let currentMode = "fast";
    const recordedModes: Array<{ readonly mode: string; readonly reason: string }> = [];
    const tails: string[] = [];
    let nextCall: ToolCall | undefined;
    let l4Starts = 0;
    const wrappedL4: typeof input.stores.l4 = {
      ...input.stores.l4,
      async start(startInput) {
        l4Starts += 1;
        return {
          kind: "accepted",
          executionId: startInput.executionId,
          status: "completed",
          summary: "moved",
          revision: 1,
        };
      },
    };
    const handle = await createSessionRuntime({
      ...input,
      stores: { ...input.stores, l4: wrappedL4 },
      contextState: { enabled: true, workspace: { store: workspaceStore } },
      profiles: {
        ...input.profiles,
        fast: {
          ...input.profiles.fast,
          context: {
            ...input.profiles.fast.context,
            maxDynamicEntries: 16,
            budget: { maxInputTokens: 64_000, maxOutputTokens: 2_000 },
          },
        },
        deliberate: {
          ...input.profiles.deliberate,
          context: {
            ...input.profiles.deliberate.context,
            maxDynamicEntries: 16,
            budget: {
              maxInputTokens: 64_000,
              maxOutputTokens: input.profiles.deliberate.maxOutputTokens,
            },
          },
        },
      },
      clock: () => now,
      lease: { ttlMs: 3_600_000 },
      shortActionWaitMs: 3_000,
      accessPolicy: createToolAccessPolicy({ allowedTools: [...DEFAULT_ALLOWED_TOOLS] }),
      reasoning: {
        modeDefaults: (trigger) => defaultModeForTrigger(trigger, modeDefaults),
        onModeChange: (record) => {
          currentMode = record.nextMode;
          recordedModes.push({ mode: record.nextMode, reason: record.reason });
        },
      },
      model: {
        id: "fake",
        async generate(request) {
          tails.push(
            request.messages
              .filter((m) => m.content?.includes("<runtime_context>"))
              .map((m) => m.content)
              .join("\n")
          );
          const metadata = { providerId: "fake", model: request.model };
          const call = nextCall;
          nextCall = undefined;
          return call === undefined
            ? { finishReason: "stop", content: "Done.", metadata }
            : { finishReason: "tool_calls", toolCalls: [call], metadata };
        },
      },
    });
    try {
      const runWithStep = async (trigger: Parameters<typeof handle.runtime.run>[0]["trigger"]) => {
        now += 1_000;
        return handle.runtime.run({ trigger });
      };

      // Seed an open stage with active chk_1 and blocked chk_2.
      nextCall = {
        id: "ws1",
        name: "context__workspace",
        arguments: {
          operation: "create",
          horizon: "stage",
          goal: "Survey eastern region",
          checklist: ["Explore east", "Probe lower tunnel"],
          activateFirst: true,
        },
      };
      await runWithStep({ type: "user_input", content: "setup-stage" });
      const activeWs = await workspaceStore.getActive(handle.sessionId);
      assert.ok(activeWs !== null, "expected active stage workspace");
      const activeId = activeWs.checklist?.[0]?.id;
      const blockedId = activeWs.checklist?.[1]?.id;
      assert.ok(activeId !== undefined && blockedId !== undefined);
      nextCall = {
        id: "ws2",
        name: "context__workspace",
        arguments: {
          operation: "update",
          workspaceId: activeWs.workspaceId,
          expectedRevision: activeWs.revision,
          checklistOps: [{ op: "mark_blocked", id: blockedId, note: "solid rock observed" }],
        },
      };
      await runWithStep({ type: "user_input", content: "block-second" });

      // Settle into fast mode first, then target the blocked item during a fast run.
      // Runtime must NOT block execution (autonomy preserved), records focus drift,
      // and escalates the next fast completion run from fast -> deliberate.
      nextCall = {
        id: "act_blocked",
        name: "skill__execute",
        arguments: { skill: move.skillId, focusRef: blockedId, inputs: { target: "down" } },
      };
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-drift-trigger",
        result: { summary: "ready" },
      });
      assert.equal(currentMode, "fast", "initial completion settles into fast mode");
      assert.equal(l4Starts, 1, "runtime must not block execution targeting a blocked item");

      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-drift-1",
        result: { summary: "moved" },
      });
      assert.equal(currentMode, "deliberate");
      assert.equal(
        recordedModes.at(-1)?.reason,
        "runtime escalation: action targeted blocked checklist item"
      );
      assert.match(
        tails.at(-1)!,
        new RegExp(
          `Focus drift fact: a recent action targeted blocked checklist item ${blockedId} \\(solid rock observed\\) while active item ${activeId} remains open`
        )
      );

      // Cooldown prevents spamming deliberate on immediate subsequent completions.
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-drift-2",
        result: { summary: "moved again" },
      });
      assert.equal(currentMode, "fast");

      // Returning to the active item clears Focus drift fact.
      nextCall = {
        id: "act_active",
        name: "skill__execute",
        arguments: { skill: move.skillId, focusRef: activeId, inputs: { target: "east" } },
      };
      await runWithStep({ type: "user_input", content: "return-to-active" });
      now += 200_000;
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-drift-3",
        result: { summary: "moved east" },
      });
      assert.equal(currentMode, "fast");
      assert.doesNotMatch(tails.at(-1)!.split("<runtime_context>").at(-1)!, /Focus drift fact:/);

      // Switching directly to a different open stage clears pendingFocusDrift even when
      // the new stage also has a blocked item with the same sequential checklist ID (chk_2).
      const secondStage = await workspaceStore.create({
        sessionId: handle.sessionId,
        horizon: "stage",
        goal: "Survey western ridge",
        checklist: ["Scout west", "Check cliff edge"],
        activateFirst: true,
        select: false,
      });
      const newSecondId = secondStage.checklist?.[1]?.id;
      assert.equal(newSecondId, blockedId, "new stage reuses sequential checklist id");
      await workspaceStore.update({
        sessionId: handle.sessionId,
        workspaceId: secondStage.workspaceId,
        expectedRevision: secondStage.revision,
        operationId: "op-block-second",
        checklistOps: [{ op: "mark_blocked", id: newSecondId!, note: "steep drop" }],
      });
      nextCall = {
        id: "act_blocked_again",
        name: "skill__execute",
        arguments: { skill: move.skillId, focusRef: blockedId, inputs: { target: "down" } },
      };
      await runWithStep({ type: "user_input", content: "drift-again" });
      nextCall = {
        id: "ws_select_new",
        name: "context__workspace",
        arguments: {
          operation: "select",
          workspaceId: secondStage.workspaceId,
          switchKind: "reprioritize",
          switchReason: "shift to western ridge",
        },
      };
      await runWithStep({ type: "user_input", content: "switch-stage" });
      const newWs = await workspaceStore.getActive(handle.sessionId);
      assert.ok(newWs !== null && newWs.workspaceId === secondStage.workspaceId);
      now += 200_000;
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-after-switch",
        result: { summary: "moved west" },
      });
      assert.equal(currentMode, "fast", "switching workspace must clear prior workspace focus drift");
      assert.doesNotMatch(tails.at(-1)!.split("<runtime_context>").at(-1)!, /Focus drift fact:/);

      // High unfinished plan revisions (>=3) + recent execution failure within 60s
      // escalates the next fast completion/event run to deliberate (with cooldown).
      let rev = (await workspaceStore.getActive(handle.sessionId))!.revision;
      for (const goal of ["Revise goal 1", "Revise goal 2", "Revise goal 3"]) {
        nextCall = {
          id: `ws_rev_${rev}`,
          name: "context__workspace",
          arguments: {
            operation: "update",
            workspaceId: newWs.workspaceId,
            expectedRevision: rev,
            goal,
            revisionReason: "testing plan churn escalation",
          },
        };
        await runWithStep({ type: "user_input", content: goal });
        rev += 1;
      }
      const churnWs = await workspaceStore.getActive(handle.sessionId);
      assert.ok((churnWs?.unfinishedRevisions ?? 0) >= 3);

      // Settle to fast mode, then trigger a failed execution via L4 to record recentExecutionFailureAt.
      const prevStart = wrappedL4.start;
      wrappedL4.start = async (startInput) => ({
        kind: "accepted",
        executionId: startInput.executionId,
        status: "failed",
        summary: "blocked_by_wall",
        revision: 1,
      });
      nextCall = {
        id: "act_fail",
        name: "skill__execute",
        arguments: { skill: move.skillId, inputs: { target: "west" } },
      };
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-pre-fail",
        result: { summary: "settled" },
      });
      assert.equal(currentMode, "fast");
      wrappedL4.start = prevStart;

      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-churn-escalate",
        result: { summary: "follow-up" },
      });
      assert.equal(currentMode, "deliberate", "high plan churn after recent failure should escalate");
      assert.equal(
        recordedModes.at(-1)?.reason,
        "runtime escalation: high plan churn after failure"
      );

      // Immediate second completion stays fast due to 180s cooldown.
      await runWithStep({
        type: "execution_completed",
        externalExecutionId: "exec-churn-cooldown",
        result: { summary: "follow-up-2" },
      });
      assert.equal(currentMode, "fast");
    } finally {
      await handle.close();
    }
  }, { baseImplementations });
});

it("disables consecutive and rolling idle wakeup escalation when thresholds are 0", async () => {
  await withRuntimeFixture(async (input) => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-idle-disabled-"));
    try {
      let now = Date.now();
      const wakeups = createWakeupStore({ dataDir });
      const wakeupTool = createScheduleWakeupTool({
        store: wakeups,
        sessionKey: "s-idle-disabled",
        clock: () => now,
      });
      const modeDefaults = resolveModeDefaults();
      let currentMode = "fast";
      const wakeupModes: string[] = [];
      let nextCall: ToolCall | undefined;
      const handle = await createSessionRuntime({
        ...input,
        clock: () => now,
        lease: { ttlMs: 3_600_000 },
        idleWakeupEscalateConsecutive: 0,
        idleWakeupEscalateWindowSeconds: 0,
        additionalTools: [wakeupTool],
        additionalToolPackages: [
          {
            manifest: {
              id: "test-idle-wakeup-disabled",
              version: "1.0.0",
              title: "Test wakeup",
              description: "Wakeup tool for disabled idle escalation test.",
              tags: ["wakeup"],
              toolNames: [wakeupTool.name],
              quickGuide: "Test wakeup tool.",
              documents: [],
            },
            documents: [],
          },
        ],
        additionalPreloadedPackageIds: ["test-idle-wakeup-disabled"],
        reasoning: {
          modeDefaults: (trigger) => defaultModeForTrigger(trigger, modeDefaults),
          onModeChange: (record) => {
            currentMode = record.nextMode;
          },
        },
        model: {
          id: "fake",
          async generate(request) {
            if (nextCall !== undefined) {
              const call = nextCall;
              nextCall = undefined;
              return {
                finishReason: "tool_calls",
                content: "",
                toolCalls: [call],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: "ok",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        // Schedule 5 consecutive 60s wakeups (300s total, 5 wakeups): must NEVER escalate to deliberate.
        for (let i = 1; i <= 5; i += 1) {
          nextCall = {
            id: `w-dis-${i}`,
            name: "session__schedule_wakeup",
            arguments: { afterSeconds: 60, mode: "fast", note: `wait ${i}` },
          };
          await handle.runtime.run({ trigger: { type: "user_input", content: `wait-${i}` } });
          now += 60_000;
          await handle.runtime.run({ trigger: { type: "scheduled", reason: "agent_wakeup", mode: "fast" } });
          wakeupModes.push(currentMode);
        }
        assert.deepEqual(
          wakeupModes,
          ["fast", "fast", "fast", "fast", "fast"],
          `expected all agent_wakeup runs to stay fast when thresholds are 0, got ${JSON.stringify(wakeupModes)}`
        );
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
