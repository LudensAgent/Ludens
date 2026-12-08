import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { createToolAccessPolicy, DEFAULT_ALLOWED_TOOLS } from "@ludens/composition/access-policy";
import { deriveEnvironmentBindingId } from "@ludens/composition/events";
import { createLeaseManager } from "@ludens/composition/lease";
import { defaultModeForTrigger, resolveModeDefaults } from "@ludens/composition/mode-defaults";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import { createReflexStore, createReflexTools, REFLEX_TOOL_NAMES } from "@ludens/composition/reflex";
import { createSessionRuntime, type CreateSessionRuntimeInput } from "@ludens/composition/session-runtime";
import { createDeploymentLockedClosureValidator, DERIVED_SKILL_CONTRACT_REF } from "@ludens/composition/skills";
import { createDeploymentStores } from "@ludens/composition/stores";
import { createScheduleWakeupTool, createWakeupStore } from "@ludens/composition/wakeups";
import type { ToolCall } from "@ludens/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludens/core/reasoning";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  gridworldBaseDefinitionFor,
} from "@ludens/gridworld-adapter";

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
        clock,
        resolveSkill: async (skill) => (skill === moveRef.skillId ? moveRef : undefined),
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
              budget: { maxInputTokens: 64_000, maxOutputTokens: 2_000 },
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
              toolNames: [...Object.values(REFLEX_TOOL_NAMES), wakeupTool.name],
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

        nextCall = {
          id: "set-reflex",
          name: "reflex__set",
          arguments: {
            eventType: "entity.hostile_nearby",
            conditions: [],
            skill: moveRef.skillId,
            inputs: { direction: "north" },
            expiresInSeconds: 5,
            maxTriggers: 2,
            cooldownSeconds: 5,
          },
        };
        await handle.runtime.run({ trigger: { type: "user_input", content: "set-reflex" } });
        const setTranscript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const setResult = setTranscript.filter(({ message }) => message.metadata?.toolName === "reflex__set").at(-1)?.message;
        assert.equal(setResult?.metadata?.toolResultStatus, "completed", setResult?.content ?? "missing reflex__set result");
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
        assert.match(afterW1Context, /setDetour \/ focusRef:"detour"/);
        assert.match(afterW1Context, /suspending the stage for another context__agenda item/);

        nextCall = { id: "probe", name: "skill__execute", arguments: { skill: "grid.status", inputs: { target: "east" } } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "probe" } });
        const probeTranscript = await input.stores.sessionStorage.read((stores) => stores.transcript.read(handle.sessionId));
        const probeResult = probeTranscript.filter(({ message }) => message.metadata?.toolName === "skill__execute").at(-1)?.message;
        assert.equal(probeResult?.metadata?.toolResultStatus, "completed", probeResult?.content ?? "missing probe result");
        nextCall = { id: "w2", name: "session__schedule_wakeup", arguments: { afterSeconds: 70, note: "wait 2" } };
        await handle.runtime.run({ trigger: { type: "user_input", content: "wait-2" } });
        await handle.runtime.run({ trigger: { type: "user_input", content: "after-w2" } });
        assert.match(tails.at(-1)!, /Idle wait fact: 2 consecutive scheduled wakeups \(~2m scheduled\)/);
        assert.match(tails.at(-1)!, /setDetour \/ focusRef:"detour"/);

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
