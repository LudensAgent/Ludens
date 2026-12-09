import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createSkillLockedClosureValidator } from "@ludensagent/capabilities/resolution";
import type { RegistryContext } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import type { SkillDefinitionInput } from "@ludensagent/capabilities/registry";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import type { GameAdapterHost } from "@ludensagent/composition/adapter-module";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";
import { createSqliteKnowledgeProvider } from "@ludensagent/cognitive-resources/knowledge-sqlite";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import { createSessionRuntime } from "@ludensagent/composition/session-runtime";
import {
  createDeploymentStores,
  type KnowledgeStore,
} from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import {
  createGridworldAdapterModule,
  createGridworldImplementations,
  GRIDWORLD_BASE_BINDINGS,
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_EVENT_SOURCE_ID,
  GRIDWORLD_KNOWLEDGE_DOMAIN,
  GRIDWORLD_MANIFEST,
  GRIDWORLD_SPATIAL_FRAME,
  GRIDWORLD_SPATIAL_SPACE,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";
import type { BaseImplementationIdentity } from "@ludensagent/execution";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelResponse } from "@ludensagent/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import type { L3SpatialEnvironmentIdentity } from "@ludensagent/core/extensions";
import type { TranscriptEntry } from "@ludensagent/core/session";

const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };
const BINDING = { portId: "gridworld-port", scopeId: "world-1" };
const SURVEY_CONTRACT: ContractDefinition = {
  ref: { id: "ludens.gridworld.contract.survey.output", version: "1" },
  input: { type: "object", fields: { target: { type: "string" } } },
  output: {
    type: "object",
    fields: {
      first: { type: "string" },
      second: { type: "string" },
    },
  },
};
const CONTRACTS = [...GRIDWORLD_CONTRACTS, SURVEY_CONTRACT];

const PROVIDER: RegistryContext = {
  actorId: "installer",
  source: "e2e",
  providerId: "gridworld-package",
  permissions: ["registry.read", "registry.base.register"],
};
const COMPOSITION_EVIDENCE: RegistryContext = {
  actorId: "e2e-composition",
  source: "e2e",
  permissions: ["registry.read", "registry.evidence.trial"],
};
const AGENT: RegistryContext = {
  actorId: "e2e-agent",
  source: "e2e",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.evidence.usage",
    "registry.publish",
    "registry.lifecycle",
  ],
};

function refOf(definition: {
  namespace: string;
  skillId: string;
  version: string;
  contentHash: string;
}) {
  return {
    namespace: definition.namespace,
    skillId: definition.skillId,
    version: definition.version,
    contentHash: definition.contentHash,
  };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>
): ModelResponse {
  return {
    finishReason: "tool_calls",
    toolCalls: [{ id, name, arguments: args }],
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

function stop(): ModelResponse {
  return {
    finishReason: "stop",
    content: "done",
    metadata: { providerId: "fake", model: "fast-model" },
  };
}

function manage(op: string, payload: Record<string, unknown>): ModelResponse {
  return toolCall(`manage-${op}`, "skill__manage", { op, payload });
}

function derivedDefinition(baseRef: {
  namespace: string;
  skillId: string;
  version: string;
  contentHash: string;
}): SkillDefinitionInput {
  const ir = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        {
          type: "call",
          callId: "first",
          target: baseRef,
          inputs: { target: { type: "literal", value: "east" } },
        },
        {
          type: "call",
          callId: "second",
          target: baseRef,
          inputs: { target: { type: "literal", value: "east" } },
        },
      ],
    },
    outputs: {
      first: {
        type: "ref",
        source: "call",
        callId: "first",
        path: ["result"],
      },
      second: {
        type: "ref",
        source: "call",
        callId: "second",
        path: ["result"],
      },
    },
  };
  return {
    kind: "derived",
    namespace: "gridworld",
    skillId: "survey_east",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "gridworld.semver",
      value: "1.0.0",
    },
    description: "Move east twice through the base movement Skill.",
    inputContract: {
      id: "ludens.gridworld.contract.target.input",
      version: "1",
    },
    outputContract: {
      id: SURVEY_CONTRACT.ref.id,
      version: SURVEY_CONTRACT.ref.version,
    },
    execution: {
      type: "derived",
      artifact: {
        id: "gridworld.survey-east.ir",
        version: "1",
        content: JSON.stringify(ir),
      },
    },
    dependencyRefs: [baseRef],
    lineage: { relation: "derived-from", sources: [baseRef] },
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("timed out waiting for the expected runtime event");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function toolEntries(transcript: readonly TranscriptEntry[]): TranscriptEntry[] {
  return transcript.filter(
    (entry) => entry.message.role === "tool" && entry.message.metadata?.toolName
  );
}

describe("gridworld end-to-end composition", () => {
  it("discovers, executes, observes, manages and restores a Skill", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-e2e-"));
    // The registry factory needs a validator, and the validator needs the
    // registry. A late-bound slot breaks that construction cycle without
    // weakening the validator's trusted inputs.
    const validatorSlot: {
      validator?: ReturnType<typeof createSkillLockedClosureValidator>;
    } = {};
    const knowledgeSearches: {
      query: string;
      count: number;
      matched: boolean;
    }[] = [];
    const sqliteKnowledge = await createSqliteKnowledgeProvider({
      filePath: join(dataDir, "deployment", "knowledge.sqlite"),
    });
    const knowledgeProvider: KnowledgeStore = {
      ...sqliteKnowledge,
      async search(input, context) {
        const result = await sqliteKnowledge.search(input, context);
        knowledgeSearches.push({
          query: input.query,
          count: result.items.length,
          matched: result.items.some(
            (item) =>
              item.provenance.sourceId ===
              "gridworld:knowledge/items/token.md"
          ),
        });
        return result;
      },
    };
    const stores = await createDeploymentStores({
      dataDir,
      knowledgeProvider: () => knowledgeProvider,
      lockedClosureValidator: {
        validate: (input) =>
          validatorSlot.validator === undefined
            ? Promise.resolve({ status: "unavailable", reason: "not ready" })
            : validatorSlot.validator.validate(input),
      },
    });
    const contractResolver = {
      async resolve(ref: { id: string; version: string }) {
        return (
          CONTRACTS.find(
            (contract) =>
              contract.ref.id === ref.id && contract.ref.version === ref.version
          ) ?? null
        );
      },
    };
    validatorSlot.validator = createSkillLockedClosureValidator({
      registry: () => stores.registry,
      context: AGENT,
      contractResolver,
    });

    const baseRefs = new Map<string, ReturnType<typeof refOf>>();
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const definition = gridworldBaseDefinitionFor(skill.skillId);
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
      baseRefs.set(skill.bindingKey, refOf(withContentHash(definition)));
    }
    const moveRef = baseRefs.get(GRIDWORLD_BASE_BINDINGS.move)!;
    const derived = derivedDefinition(moveRef);
    const derivedRef = refOf(withContentHash(derived));

    const identities = new Map<string, BaseImplementationIdentity>();
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const ref = baseRefs.get(skill.bindingKey)!;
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
    // F1 has no install saga; this trusted test step simulates the F2 ingest
    // of the packaged factual document so context retrieval can be asserted.
    const tokenDocument = await readFile(
      new URL("knowledge/items/token.md", module.packageRoot),
      "utf8"
    );
    const ingested = await stores.knowledge.ingest(
      {
        domain: {
          domainId: GRIDWORLD_KNOWLEDGE_DOMAIN.domainId,
          title: GRIDWORLD_KNOWLEDGE_DOMAIN.title,
          authority: GRIDWORLD_KNOWLEDGE_DOMAIN.authority,
          sourceProviderIds: ["gridworld"],
        },
        source: {
          canonicalId: "gridworld:knowledge/items/token.md",
          sourceProviderId: "gridworld",
          fetchedAt: 1_000,
          authority: "official",
        },
        title: "Token items",
        content: tokenDocument,
      },
      { scope: { type: "agent", agentId: "agent-1" } }
    );
    assert.equal(ingested.accepted, true);

    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 2, operationDelayMs: 20 },
      dataDir: join(dataDir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: {
        entries: createGridworldImplementations(
          (bindingKey) => identities.get(bindingKey)!
        ),
      },
    });
    const leaseManager = createLeaseManager(host);
    let observationListener:
      | ((batch: WorldObservationBatch) => void)
      | undefined;
    const observableHost: GameAdapterHost = new Proxy(host, {
      get(target, property, receiver) {
        if (property === "subscribeObservations") {
          return (listener: (batch: WorldObservationBatch) => void) => {
            observationListener = listener;
            return target.subscribeObservations!(listener);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const responses: ModelResponse[] = [
      toolCall("discover", "capability__list", { query: "grid" }),
      toolCall("execute-base", "skill__execute", {
        skill: moveRef,
        inputs: { target: "east" },
      }),
      toolCall("query-world", "resource__query", {
        source: "worldState",
        query: "agent",
      }),
      toolCall("query-spatial", "resource__query", {
        source: "spatial",
        query: "overview",
      }),
      stop(),
    ];
    let responseIndex = 0;
    const model: ModelProvider = {
      id: "fake",
      async generate() {
        const response = responses[responseIndex] ?? stop();
        responseIndex += 1;
        return response;
      },
    };

    const environment: L3SpatialEnvironmentIdentity = {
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
    const profiles = buildReasoningProfiles({
      provider: "fake",
      models: { fast: "fast-model", deliberate: "deliberate-model" },
      fast: {
        ...DEFAULT_FAST_REASONING_TEMPLATE,
        maxModelCalls: 8,
        maxToolCalls: 16,
        retrievalPlan: {
          sources: ["memory", "knowledge"],
          query: "token",
          limit: 5,
        },
      },
      deliberate: {
        ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
        maxModelCalls: 8,
        maxToolCalls: 16,
      },
    });
    let handle: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
    let handleClosed = false;
    let restored: Awaited<ReturnType<typeof createSessionRuntime>> | undefined;
    let restoredClosed = false;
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
        host: observableHost,
        leaseManager,
        stores,
        world: WORLD,
        environment,
        binding: BINDING,
        baseImplementations: {
          entries: createGridworldImplementations(
            (bindingKey) => identities.get(bindingKey)!
          ),
        },
        contracts: CONTRACTS,
        resourceScope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-1" },
        profileId: "profile-1",
        partition: "shared",
        allowedNamespaces: ["gridworld"],
        grants: [{ grantRef: "grant-1", allowedNamespaces: ["gridworld"] }],
        primaryGrantRef: "grant-1",
        knowledgeDomains: [GRIDWORLD_KNOWLEDGE_DOMAIN.domainId],
        model,
        prompts: createCompositionPrompts(),
        profiles,
        spatial: {
          space: GRIDWORLD_SPATIAL_SPACE,
          target: {
            kind: "metric-window",
            bounds: {
              kind: "bounds-3d",
              frameRef: GRIDWORLD_SPATIAL_FRAME,
              min: [0, 0, 0],
              max: [7, 0, 7],
            },
          },
          sourceProviderId: "gridworld.spatial",
        },
        session: { worldSessionId: "world-1" },
        clock: () => 1_000,
      });

      const run = await handle.runtime.run({
        trigger: { type: "user_input", content: "Inspect and try one movement." },
      });
      assert.equal(run.status, "completed");
      assert.equal(run.toolCallCount, 2);
      await waitFor(() =>
        handle!.observer
          .history()
          .some((event) => event.kind === "execution:completed")
      );
      const baseCompleted = handle.observer.history().find(
        (event) => event.kind === "execution:completed"
      );
      const baseExecutionId = (
        baseCompleted?.payload as { executionId?: string } | undefined
      )?.executionId;
      assert.ok(baseExecutionId !== undefined);
      await waitFor(() =>
        handle!.observer
          .history()
          .some((event) => event.kind === "wakeup_run_finished")
      );
      const wakeup = handle.observer
        .history()
        .find((event) => event.kind === "wakeup_run_finished");
      assert.match(
        JSON.stringify(wakeup?.payload),
        new RegExp(baseExecutionId)
      );

      assert.ok(observationListener !== undefined);
      observationListener({
        world: {
          worldId: WORLD.worldId,
          generation: WORLD.generation,
          adapterId: "intruder-adapter",
        },
        observations: [],
        cursor: "foreign-batch",
      } as WorldObservationBatch);
      assert.ok(
        handle.observer
          .history()
          .some((event) => event.kind === "observation_rejected")
      );

      // Knowledge is an L5 context port (F1-T5), not a resource provider.
      // The equivalent evidence for §1 item 4 is the Session's knowledge port
      // being queried and returning the ingested packaged document.
      assert.ok(
        knowledgeSearches.some(
          (search) =>
            search.query === "token" && search.count > 0 && search.matched
        ),
        JSON.stringify(knowledgeSearches)
      );

      const transcript = await stores.sessionStorage.read((sessionStores) =>
        sessionStores.transcript.read(handle!.sessionId)
      );
      const tools = toolEntries(transcript);
      const discovery = tools.find(
        (entry) => entry.message.metadata?.toolName === "capability__list"
      );
      assert.ok(discovery !== undefined);
      assert.match(discovery.message.content ?? "", /grid\.move_step/);

      const queries = tools.filter(
        (entry) => entry.message.metadata?.toolName === "resource__query"
      );
      assert.equal(queries.length, 2);
      for (const query of queries) {
        const metadata = query.message.metadata as Record<string, unknown>;
        assert.equal(metadata.toolResultStatus, "completed");
        assert.ok(
          typeof metadata.entryCount === "number" &&
            metadata.entryCount > 0,
          String(metadata.entryCount)
        );
      }
      assert.match(queries[0]!.message.content ?? "", /"source":"world"/);
      assert.match(queries[0]!.message.content ?? "", /agent/);
      assert.match(queries[1]!.message.content ?? "", /"source":"spatial"/);
      assert.match(queries[1]!.message.content ?? "", /voxel-3d/);
      const worldProvider = stores.openWorldProvider(WORLD.worldKey, {
        trustedSourceIds: [GRIDWORLD_EVENT_SOURCE_ID],
      });
      const agent = await worldProvider.getEntity(
        {
          world: {
            worldId: WORLD.worldId,
            generation: WORLD.generation,
            adapterId: "gridworld",
            gameId: "gridworld",
          },
          entity: {
            kind: "entity",
            entityId: "agent",
            worldId: WORLD.worldId,
            generation: WORLD.generation,
          },
        },
        { scope: { type: "agent", agentId: "agent-1" } }
      );
      assert.ok(agent !== null);
      const position = agent.items.find(
        (item) =>
          item.property.namespace === "gridworld" &&
          item.property.name === "position"
      );
      assert.ok(position !== undefined);
      assert.equal(position.state.status, "known");
      if (position.state.status === "known") {
        assert.equal(position.state.value.type, "json");
        assert.deepEqual(position.state.value.value, { x: 2, y: 1 });
      }

      const executes = tools.filter(
        (entry) => entry.message.metadata?.toolName === "skill__execute"
      );
      assert.equal(executes.length, 1);
      assert.equal(
        (executes[0]!.message.metadata as Record<string, unknown>)
          .externalExecutionId,
        baseExecutionId
      );
      assert.equal(
        (executes[0]!.message.metadata as Record<string, unknown>)
          .toolResultStatus,
        "running"
      );
      const baseStatus = await stores.l4.getStatus(baseExecutionId);
      assert.equal(baseStatus?.status, "completed");
      const baseResult = await stores.l4.readResult({
        sessionId: handle.sessionId,
        executionId: baseExecutionId,
      });
      assert.match(baseResult.content, /moved:east/);

      // The Agent drives management through the composed `skill__manage`
      // tool. The derived trial is trusted composition evidence (the derived
      // Skill has not executed yet), per the batch-5 decision.
      responses.push(
        toolCall("load-skill-access", "system_tools__load", {
          packageId: "skill-access",
        }),
        manage("record_trial", {
          executionId: baseExecutionId,
          ref: moveRef,
          mutationId: "trial-base",
          expectedRevision: 1,
        }),
        manage("derive", {
          definition: derived,
          changeSummary: "two east moves",
          mutationId: "derive-1",
          expectedRevision: 0,
        }),
        manage("validate", {
          ref: derivedRef,
          mutationId: "validate-1",
          expectedRevision: 1,
        }),
        stop(),
        manage("publish", {
          target: {
            type: "candidate",
            namespace: "gridworld",
            skillId: "survey_east",
            candidateRevision: 1,
          },
          mutationId: "publish-1",
          expectedRevision: 3,
        }),
        stop(),
        toolCall("execute-derived", "skill__execute", {
          skill: derivedRef,
          inputs: { target: "east" },
        }),
        stop()
      );

      const learned = await handle.runtime.run({
        trigger: { type: "user_input", content: "Learn the two-step survey." },
      });
      assert.equal(learned.status, "completed");
      assert.equal(learned.toolCallCount, 4);
      const afterLearning = await stores.sessionStorage.read(
        (sessionStores) =>
          sessionStores.transcript.read(handle!.sessionId)
      );
      const management = toolEntries(afterLearning).filter(
        (entry) => entry.message.metadata?.toolName === "skill__manage"
      );
      assert.equal(management.length, 3);
      for (const entry of management) {
        assert.equal(
          (entry.message.metadata as Record<string, unknown>).toolResultStatus,
          "completed",
          entry.message.content ?? ""
        );
      }

      await stores.registry.recordTrial(
        {
          ref: derivedRef,
          outcome: "observed",
          environment: {
            gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
            environmentRevision: "env-gridworld-r1",
          },
          evidenceRefs: ["test:derived-trial"],
          mutationId: "trial-derived",
          expectedRevision: 2,
        },
        COMPOSITION_EVIDENCE
      );

      const published = await handle.runtime.run({
        trigger: { type: "user_input", content: "Publish the survey Skill." },
      });
      assert.equal(published.status, "completed");
      assert.equal(published.toolCallCount, 1);
      const publishedView = await stores.registry.getExact(derivedRef, AGENT);
      assert.equal(publishedView.releases.length, 1);
      assert.equal(publishedView.releases[0]?.status, "active");

      const wakeupsBefore = handle.observer
        .history()
        .filter((event) => event.kind === "wakeup_run_finished").length;
      const executed = await handle.runtime.run({
        trigger: { type: "user_input", content: "Execute the learned Skill." },
      });
      assert.equal(executed.status, "completed");
      assert.equal(executed.toolCallCount, 1);
      const finalTranscript = await stores.sessionStorage.read(
        (sessionStores) =>
          sessionStores.transcript.read(handle!.sessionId)
      );
      const finalExecutes = toolEntries(finalTranscript).filter(
        (entry) => entry.message.metadata?.toolName === "skill__execute"
      );
      assert.equal(finalExecutes.length, 2);
      const derivedExecutionId = (
        finalExecutes[1]!.message.metadata as Record<string, unknown>
      ).externalExecutionId as string;
      await waitFor(() =>
        handle!.observer
          .history()
          .some(
            (event) =>
              event.kind === "execution:completed" &&
              (event.payload as { executionId?: string }).executionId ===
                derivedExecutionId
          )
      );
      await waitFor(
        () =>
          handle!.observer
            .history()
            .filter((event) => event.kind === "wakeup_run_finished").length >
          wakeupsBefore
      );
      const derivedStatus = await stores.l4.getStatus(derivedExecutionId);
      assert.equal(derivedStatus?.status, "completed");
      const derivedResult = await stores.l4.readResult({
        sessionId: handle.sessionId,
        executionId: derivedExecutionId,
      });
      assert.equal(
        derivedResult.content.match(/moved:east/g)?.length,
        2,
        derivedResult.content
      );

      // Negative autonomy: a composed Run with no Agent tool call performs no
      // Skill execution or Adapter action.
      const executionsBefore = handle.observer
        .history()
        .filter((event) => event.kind.startsWith("execution:"))
        .length;
      const idle = await handle.runtime.run({
        trigger: { type: "user_input", content: "Think quietly." },
      });
      assert.equal(idle.status, "completed");
      assert.equal(idle.toolCallCount, 0);
      assert.equal(
        handle.observer
          .history()
          .filter((event) => event.kind.startsWith("execution:"))
          .length,
        executionsBefore
      );

      await handle.close();
      handleClosed = true;
      restored = await createSessionRuntime({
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
          ),
        },
        contracts: CONTRACTS,
        resourceScope: { type: "agent", agentId: "agent-1" },
        memoryScope: { kind: "shared", profileId: "profile-1" },
        profileId: "profile-1",
        partition: "shared",
        allowedNamespaces: ["gridworld"],
        grants: [{ grantRef: "grant-1", allowedNamespaces: ["gridworld"] }],
        primaryGrantRef: "grant-1",
        knowledgeDomains: [GRIDWORLD_KNOWLEDGE_DOMAIN.domainId],
        model: {
          id: "fake",
          async generate() {
            return stop();
          },
        },
        prompts: createCompositionPrompts(),
        profiles: buildReasoningProfiles({
          provider: "fake",
          models: { fast: "fast-model", deliberate: "deliberate-model" },
          fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 2 },
          deliberate: {
            ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
            maxModelCalls: 2,
          },
        }),
        session: { sessionId: handle.sessionId },
        clock: () => 1_000,
      });
      assert.equal(restored.sessionId, handle.sessionId);
      assert.ok(restored.restore !== undefined);
      assert.equal(restored.restore.ready, true);
      assert.deepEqual(restored.restore.issues, []);
      const restoredStatus = await restored.runtime.getSessionStatus(
        restored.sessionId
      );
      assert.equal(restoredStatus.runtimeState, "active");
      await restored.close();
      restoredClosed = true;
    } finally {
      if (!restoredClosed) {
        await restored?.close().catch(() => undefined);
      }
      if (!handleClosed) {
        await handle?.close().catch(() => undefined);
      }
      await stores.close();
      await sqliteKnowledge.close?.();
      await rm(dataDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  });
});
