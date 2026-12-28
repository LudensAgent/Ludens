import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createSkillLockedClosureValidator } from "@ludensagent/capabilities/resolution";
import type { RegistryContext } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import { createSessionRuntime } from "@ludensagent/composition/session-runtime";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_MANIFEST,
  GridworldHost,
  gridworldBaseDefinition,
} from "@ludensagent/gridworld-adapter";
import type { BaseImplementationIdentity } from "@ludensagent/execution";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelResponse } from "@ludensagent/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";

const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };
const BINDING = { portId: "gridworld-port", scopeId: "world-1" };
const PROVIDER: RegistryContext = {
  actorId: "installer",
  source: "debug",
  providerId: "gridworld-package",
  permissions: ["registry.read", "registry.base.register"],
};
const AGENT: RegistryContext = {
  actorId: "debug-agent",
  source: "debug",
  permissions: ["registry.read", "registry.candidate.read"],
};

function stopModel(
  moveRef: { namespace: string; skillId: string; version: string; contentHash: string },
  tails: string[]
): ModelProvider {
  const responses: ModelResponse[] = [
    {
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c1",
          name: "capability__list",
          arguments: { query: "grid" },
        },
      ],
      metadata: { providerId: "fake", model: "fast-model" },
    },
    {
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: "c2",
          name: "skill__execute",
          arguments: {
            skill: {
              namespace: moveRef.namespace,
              skillId: moveRef.skillId,
              version: moveRef.version,
              contentHash: moveRef.contentHash,
            },
            inputs: { target: "east" },
          },
        },
      ],
      metadata: { providerId: "fake", model: "fast-model" },
    },
    { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: "fast-model" } },
    { finishReason: "stop", content: "done", metadata: { providerId: "fake", model: "fast-model" } },
  ];
  let index = 0;
  return {
    id: "fake",
    async generate(request) {
      tails.push(request.messages
        .filter((message) => message.content?.includes("<runtime_context>"))
        .map((message) => message.content).join("\n"));
      const response = responses[index] ?? responses[responses.length - 1]!;
      index += 1;
      return response;
    },
  };
}

describe("Session survives an execution-completion wakeup", () => {
  for (const readOnly of [false, true]) it(`drains routine events and keeps the Session loaded (readOnly=${readOnly})`, { timeout: 15_000 }, async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-debug-"));
    const validatorHolder: {
      validator?: ReturnType<typeof createSkillLockedClosureValidator>;
    } = {};
    const stores = await createDeploymentStores({
      dataDir,
      lockedClosureValidator: {
        validate: (input) =>
          validatorHolder.validator === undefined
            ? Promise.resolve({ status: "unavailable", reason: "not ready" })
            : validatorHolder.validator.validate(input),
      },
    });
    const contractResolver = {
      async resolve(ref: { id: string; version: string }) {
        return (
          GRIDWORLD_CONTRACTS.find(
            (contract) =>
              contract.ref.id === ref.id && contract.ref.version === ref.version
          ) ?? null
        );
      },
    };
    validatorHolder.validator = createSkillLockedClosureValidator({
      registry: () => stores.registry,
      context: AGENT,
      contractResolver,
    });

    const moveDefinition = gridworldBaseDefinition("move_step");
    const moveHashed = withContentHash(moveDefinition);
    const moveRef = {
      namespace: moveHashed.namespace,
      skillId: moveHashed.skillId,
      version: moveHashed.version,
      contentHash: moveHashed.contentHash,
    };
    const identities = new Map<string, BaseImplementationIdentity>();
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const definition = gridworldBaseDefinition(
        skill.skillId === "grid.move_step"
          ? "move_step"
          : skill.skillId === "grid.pick"
            ? "pick"
            : "drop"
      );
      await stores.registry.registerBase(
        {
          definition,
          providerRegistrationRevision: "1",
          contract: definition.execution.contract,
          implementation: {
            bindingKey: skill.bindingKey,
            implementationId: skill.implementationId,
            implementationVersion: skill.implementationVersion,
          },
          mutationId: `m-${skill.skillId}`,
          expectedRevision: 0,
        },
        PROVIDER
      );
      const hashed = withContentHash(definition);
      const ref = {
        namespace: hashed.namespace,
        skillId: hashed.skillId,
        version: hashed.version,
        contentHash: hashed.contentHash,
      };
      const view = await stores.registry.getExact(ref, AGENT);
      assert.ok(view.baseRegistration !== null);
      identities.set(skill.bindingKey, {
        registrationId: view.baseRegistration.registrationId,
        providerRegistrationRevision:
          view.baseRegistration.providerRegistrationRevision,
        bindingKey: skill.bindingKey,
        implementationId: skill.implementationId,
        implementationVersion: skill.implementationVersion,
      });
    }

    const module = createGridworldAdapterModule();
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 2 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: {
        entries: createGridworldImplementations(
          (bindingKey) => identities.get(bindingKey)!
        ),
      },
    });
    const leaseManager = createLeaseManager(host);
    assert.ok(host instanceof GridworldHost);
    let markStarted!: () => void;
    const startedOperation = new Promise<void>(resolve => { markStarted = resolve; });
    let finishOperation!: () => void;
    const operation = new Promise<void>((resolve) => { finishOperation = resolve; });
    const invoke = host.invoke.bind(host);
    host.invoke = async (...args) => {
      markStarted();
      await operation;
      return invoke(...args);
    };
    const tails: string[] = [];
    const environment = {
      packageId: GRIDWORLD_MANIFEST.packageId,
      adapterId: "gridworld",
      gameId: "gridworld",
      worldKey: WORLD.worldKey,
      worldId: WORLD.worldId,
      generation: WORLD.generation,
      environmentBindingId: deriveEnvironmentBindingId({
        packageId: GRIDWORLD_MANIFEST.packageId,
        adapterId: "gridworld",
        gameId: "gridworld",
        world: WORLD,
      }),
      sourceId: GRIDWORLD_EVENT_SOURCE_ID,
      sourceEpoch: "epoch-gridworld-1",
    };
    let handle: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
    try {
      handle = await createSessionRuntime({
        module,
        manifest: {
          packageId: GRIDWORLD_MANIFEST.packageId,
          packageVersion: GRIDWORLD_MANIFEST.packageVersion,
          adapter: {
            adapterId: "gridworld",
            runtimeVersion: GRIDWORLD_MANIFEST.adapter.runtimeVersion,
            runtime: GRIDWORLD_MANIFEST.adapter.runtime,
          },
          game: { gameId: "gridworld" },
        },
        host,
        leaseManager,
        stores,
        world: WORLD,
        environment,
        binding: BINDING,
        baseImplementations: {
          entries: createGridworldImplementations(
            (bindingKey) => identities.get(bindingKey)!
          ).map(entry => ({ ...entry, readOnly })),
        },
        contracts: GRIDWORLD_CONTRACTS,
        resourceScope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-1" },
        profileId: "profile-1",
        partition: "shared",
        allowedNamespaces: ["gridworld"],
        grants: [{ grantRef: "grant-1", allowedNamespaces: ["gridworld"] }],
        primaryGrantRef: "grant-1",
        model: stopModel(moveRef, tails),
        getActiveExecution: async () => {
          if (handle === undefined) return null;
          const status = await handle.runtime.getSessionStatus(handle.sessionId);
          const executionId = status.runningExecutionIds?.at(-1);
          return executionId === undefined ? null : { executionId };
        },
        prompts: createCompositionPrompts(),
        profiles: buildReasoningProfiles({
          provider: "fake",
          models: { fast: "fast-model", deliberate: "deliberate-model" },
          fast: {
            ...DEFAULT_FAST_REASONING_TEMPLATE,
            // Leave room for both the world snapshot and the optional live
            // execution signal regardless of generated id lengths.
            context: {
              ...DEFAULT_FAST_REASONING_TEMPLATE.context,
              budget: { ...DEFAULT_FAST_REASONING_TEMPLATE.context.budget, maxInputTokens: 32_000 },
            },
            maxModelCalls: 4,
            maxToolCalls: 8,
          },
          deliberate: {
            ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
            maxModelCalls: 4,
            maxToolCalls: 8,
          },
        }),
        session: { worldSessionId: "world-1" },
      });
      const status = await handle.runtime.getSessionStatus(handle.sessionId);
      assert.equal(status.runtimeState, "active", JSON.stringify(status));
      const run = await handle.runtime.run({
        sessionId: handle.sessionId,
        trigger: { type: "user_input", content: "hello" },
      });
      assert.equal(run.status, "completed", JSON.stringify(run));
      await startedOperation;
      const probe = await handle.runtime.run({ trigger: { type: "user_input", content: "observe current execution" } });
      assert.equal(probe.status, "completed", JSON.stringify(probe));
      const active = await handle.runtime.getSessionStatus(handle.sessionId);
      const executionId = active.runningExecutionIds?.at(-1);
      assert.ok(executionId);
      assert.ok(tails.at(-1)?.includes(`Execution ${executionId} (${moveRef.skillId}) is running`), executionId);
      const routine = await handle.runtime.publishEvent({ signal: {
        id: "routine", sessionId: handle.sessionId, gameId: environment.gameId, source: "samples",
        type: "sample_changed", category: "world", urgency: "normal", handlingHint: "fast_wakeup",
        timestamp: Date.now(), summary: "Routine sample arrived", payload: {},
      } });
      assert.equal(routine.decision?.deferred, !readOnly);
      assert.equal(routine.wakeup?.started, readOnly ? true : undefined);
      assert.equal(await handle.runtime.getPendingEventCount(handle.sessionId), readOnly ? 0 : 1);
      const waitForWakeups = async (count: number) => {
        const deadline = Date.now() + 5_000;
        while (handle!.observer.history().filter(event => event.kind === "wakeup_run_finished").length < count) {
          if (Date.now() > deadline) assert.fail(`timed out waiting for wakeup ${count}`);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
      if (readOnly) await waitForWakeups(1);
      finishOperation();
      await waitForWakeups(readOnly ? 2 : 1);
      const second = await handle.runtime.run({
        sessionId: handle.sessionId,
        trigger: { type: "user_input", content: "again" },
      });
      assert.equal(second.status, "completed", JSON.stringify(second));
      assert.doesNotMatch(tails.at(-1)!, /session\.in-flight-execution/);
      // A concurrent progress commit must not pause execution admission after
      // the wakeup Run; the second execution must reach the Adapter.
      const transcript = await stores.sessionStorage.read((sessionStores) =>
        sessionStores.transcript.read(handle!.sessionId)
      );
      assert.equal(await handle.runtime.getPendingEventCount(handle.sessionId), 0);
      assert.equal(transcript.filter(entry => entry.message.content?.includes("Routine sample arrived")).length, 1);
      const rejected = transcript.find(
        (entry) =>
          entry.message.metadata?.toolName === "skill__execute" &&
          (entry.message.metadata as Record<string, unknown> | undefined)
            ?.errorCode === "journal_write_failed"
      );
      assert.equal(rejected, undefined, rejected?.message.content);
    } finally {
      finishOperation();
      await handle?.close();
      await stores.close();
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });
});
