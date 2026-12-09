import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { RegistryContext, SkillDefinitionInput } from "@ludensagent/capabilities/registry";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";
import { createCognitionLayer } from "@ludensagent/composition/cognition";
import {
  createProfileStore,
  createSessionSpecStore,
  resolveMemoryPartition,
} from "@ludensagent/composition/profiles";
import {
  createSkillLayer,
  DERIVED_SKILL_CONTRACT_REF,
} from "@ludensagent/composition/skills";
import {
  createDeploymentStores,
  hindsightBankIdForScope,
} from "@ludensagent/composition/stores";
import {
  createExecutionMaterial,
  deriveMaterialRef,
} from "@ludensagent/execution";
import {
  createGridworldAdapterModule,
  GRIDWORLD_PACKAGE_ID,
} from "@ludensagent/gridworld-adapter";
import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
} from "@ludensagent/composition/packages";
import { createSessionService } from "@ludensagent/composition/session-service";
import { createSessionStateStore } from "@ludensagent/composition/session-state";
import type { ModelProvider } from "@ludensagent/core/providers";

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const SESSION_CTX: RegistryContext = {
  actorId: "composition-agent",
  source: "composition",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.publish",
  ],
  readableNamespaces: ["gridworld"],
};

const DUMMY_MODEL: ModelProvider = {
  id: "dummy-model",
  async generate() {
    return {
      text: "ok",
      finishReason: "stop",
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      metadata: { model: "dummy-model", providerId: "local" },
    };
  },
};

describe("Session isolation across Memory, Derived Skills, World, Cognitive Assets, Blueprints & Materials", () => {
  it("isolates every mutable store between two sessions sharing the exact same profileId and worldKey, and cleans up on deleteSession", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-session-isolation-"));
    const catalog = await createAdapterCatalog([createGridworldAdapterModule()]);
    const stores = await createDeploymentStores({
      dataDir,
      lockedClosureValidator: { validate: () => ({ status: "valid" }) },
    });
    const stateStore = createPackageStateStore({
      path: join(dataDir, "deployment", "packages.json"),
    });
    await stateStore.open();
    const lifecycle = createPackageLifecycle({
      stateStore,
      catalog,
      stores: { registry: stores.registry, knowledge: stores.knowledge },
      providerIdFor: (packageId) => `provider:${packageId}`,
    });
    const profiles = createProfileStore({ dataDir });
    const specs = createSessionSpecStore({ dataDir });
    const states = createSessionStateStore({ dataDir });

    try {
      await lifecycle.install(GRIDWORLD_PACKAGE_ID, {
        actorId: "operator",
        source: "test",
      });
      await lifecycle.enable(GRIDWORLD_PACKAGE_ID, {
        actorId: "operator",
        source: "test",
      });

      // Even if a profile uses legacy "shared_across_worlds", new sessions are strictly session-isolated.
      const profile = await profiles.create({
        profileId: "shared-profile",
        displayName: "Shared Profile",
        persona: "Curious explorer.",
        models: {
          provider: { providerId: "local" },
          fast: "fast-model",
          deliberate: "deep-model",
        },
        memoryScope: "shared_across_worlds",
      });

      const service = createSessionService({
        dataDir,
        catalog,
        lifecycle,
        stores,
        profiles,
        specs,
        states,
        modelFor: () => DUMMY_MODEL,
        worldIdentityFor: ({ worldKey }) => ({
          worldKey,
          worldId: `world:${worldKey}`,
          generation: "gen-1",
        }),
      });

      const sessionA = await service.createSession({
        sessionKey: "session-alpha",
        profileId: profile.profileId,
        profileRevision: profile.revision,
        packageId: GRIDWORLD_PACKAGE_ID,
        connection: { seed: 1 },
        worldKey: "same-world",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: {},
      });
      const sessionB = await service.createSession({
        sessionKey: "session-beta",
        profileId: profile.profileId,
        profileRevision: profile.revision,
        packageId: GRIDWORLD_PACKAGE_ID,
        connection: { seed: 1 },
        worldKey: "same-world",
        limits: {},
        grants: { allowedNamespaces: ["gridworld"] },
        driver: {},
      });

      // 1. Both sessions resolve to distinct session partitions (and distinct Hindsight bank IDs).
      assert.deepEqual(sessionA.memoryPartition, {
        kind: "session",
        sessionKey: "session-alpha",
      });
      assert.deepEqual(sessionB.memoryPartition, {
        kind: "session",
        sessionKey: "session-beta",
      });
      assert.notEqual(
        hindsightBankIdForScope(sessionA.memoryPartition),
        hindsightBankIdForScope(sessionB.memoryPartition)
      );

      // 2. Memory isolation: store in Session A, verify invisible in Session B.
      const memA = await stores.getMemoryProvider(sessionA.memoryPartition);
      const memB = await stores.getMemoryProvider(sessionB.memoryPartition);
      const scopeA = { type: "agent", agentId: "session-alpha" } as const;
      const scopeB = { type: "agent", agentId: "session-beta" } as const;
      await memA.store(
        {
          kind: "experience",
          claim: "fact",
          category: "exploration",
          content: "Alpha found secret diamond cave at 10,20,30",
          scope: scopeA,
          provenance: { kind: "agent_experience", recordedAt: 1_000 },
          evidenceRefs: [],
          occurredAt: 1_000,
        },
        { scope: scopeA }
      );
      const queryA = await memA.retrieve(
        { query: "secret diamond cave", scope: scopeA },
        { scope: scopeA }
      );
      const queryB = await memB.retrieve(
        { query: "secret diamond cave", scope: scopeB },
        { scope: scopeB }
      );
      assert.equal(queryA.items.length, 1);
      assert.equal(queryB.items.length, 0);
      assert.equal(await pathExists(join(dataDir, "sessions", "session-alpha", "memory.sqlite")), true);
      assert.equal(await pathExists(join(dataDir, "sessions", "session-beta", "memory.sqlite")), true);

      // 3. Derived Skill isolation: create derived skill in Session A, verify invisible in Session B.
      const regA = await stores.getSessionRegistry("session-alpha");
      const regB = await stores.getSessionRegistry("session-beta");
      const baseList = await regA.listAuthorized(
        { namespaces: ["gridworld"], includeCandidates: false },
        SESSION_CTX
      );
      assert.ok(baseList.length > 0, "expected gridworld base skills");
      const baseEntry = baseList.find((s) => s.skillId === "grid.move_step") ?? baseList[0]!;
      const baseRef = {
        namespace: baseEntry.namespace,
        skillId: baseEntry.skillId,
        version: baseEntry.version,
        contentHash: baseEntry.contentHash,
      };
      const derivedInput: SkillDefinitionInput = {
        kind: "derived",
        namespace: "gridworld",
        skillId: "alpha.private_skill",
        version: "1.0.0",
        gameVersionRequirement: { type: "exact", scheme: "gridworld.semver", value: "1.0.0" },
        description: "Session alpha private derived skill.",
        inputContract: DERIVED_SKILL_CONTRACT_REF,
        outputContract: DERIVED_SKILL_CONTRACT_REF,
        execution: {
          type: "derived",
          artifact: {
            id: "alpha.private_skill",
            version: "1.0.0",
            content: JSON.stringify({
              format: "ludens.skill-ir",
              schemaVersion: 1,
              root: { type: "call", callId: "s1", target: baseRef.skillId, inputs: {} },
              outputs: { skill: { type: "literal", value: "alpha.private_skill" } },
            }),
          },
        },
        dependencyRefs: [baseRef],
        lineage: { relation: "derived-from", sources: [baseRef] },
      };
      await regA.createCandidate(
        {
          definition: derivedInput,
          changeSummary: "session alpha candidate",
          mutationId: "mut-alpha-1",
          expectedRevision: 0,
        },
        SESSION_CTX
      );
      const skillsA = await regA.listAuthorized(
        { namespaces: ["gridworld"], includeCandidates: true },
        SESSION_CTX
      );
      const skillsB = await regB.listAuthorized(
        { namespaces: ["gridworld"], includeCandidates: true },
        SESSION_CTX
      );
      assert.ok(skillsA.some((s) => s.skillId === "alpha.private_skill"));
      assert.ok(!skillsB.some((s) => s.skillId === "alpha.private_skill"));
      assert.ok(skillsB.some((s) => s.kind === "base"));
      assert.equal(
        await pathExists(join(dataDir, "sessions", "session-alpha", "skills", "registry.json")),
        true
      );

      // 4. World Model isolation: ingest in Session A, verify invisible in Session B.
      const worldA = stores.openWorldProvider("same-world", {
        sessionKey: "session-alpha",
        trustedSourceIds: ["gridworld"],
      });
      const worldB = stores.openWorldProvider("same-world", {
        sessionKey: "session-beta",
        trustedSourceIds: ["gridworld"],
      });
      const worldId = {
        adapterId: "gridworld",
        worldId: "world:same-world",
        generation: "gen-1",
      };
      const batch: WorldObservationBatch = {
        world: worldId,
        observations: [
          {
            kind: "assertion",
            observationId: "obs-alpha-1",
            world: worldId,
            subject: { kind: "object", worldId: worldId.worldId, objectId: "camp-alpha" },
            property: { namespace: "gridworld", name: "label" },
            origin: "observed",
            observedAt: 1_000,
            recordedAt: 1_000,
            source: { kind: "direct_observation", sourceId: "gridworld", recordedAt: 1_000 },
            evidenceRefs: [],
            value: { type: "string", value: "Alpha Base" },
          },
        ],
      };
      await worldA.ingest(batch, { scope: scopeA });
      const currentA = await worldA.getCurrent(
        { world: worldId },
        { scope: scopeA }
      );
      const currentB = await worldB.getCurrent(
        { world: worldId },
        { scope: scopeB }
      );
      assert.equal(currentA.items.length, 1);
      assert.equal(currentB.items.length, 0);
      assert.equal(await pathExists(join(dataDir, "sessions", "session-alpha", "world.sqlite")), true);
      assert.equal(await pathExists(join(dataDir, "sessions", "session-beta", "world.sqlite")), true);

      // 5. Cognitive Assets & Blueprints isolation under sessions/<sessionKey>/cognitive/
      const minimalHost = {
        environmentFacts: () => ({
          adapterId: "gridworld",
          gameId: "gridworld",
          worldKey: "same-world",
          worldId: "world:same-world",
          generation: "gen-1",
        }),
        adapterPort: () => ({
          async execute() {
            return { status: "completed" as const, output: {} };
          },
          async cancel() {},
        }),
        close: async () => {},
      };
      const sharedEnv = {
        packageId: GRIDWORLD_PACKAGE_ID,
        packageVersion: "0.1.0",
        adapterId: "gridworld",
        gameId: "gridworld",
        worldKey: "same-world",
        worldId: "world:same-world",
        generation: "gen-1",
        environmentBindingId: "env-1",
        sourceId: "gridworld",
        sourceEpoch: "epoch-1",
      };
      const cogA = await createCognitionLayer({
        dataDir,
        sessionKey: "session-alpha",
        profileId: profile.profileId,
        partition: "session-alpha",
        stores,
        host: minimalHost as never,
        scope: scopeA,
        memoryScope: sessionA.memoryPartition,
        world: sessionA.world,
        environment: sharedEnv,
      });
      const cogB = await createCognitionLayer({
        dataDir,
        sessionKey: "session-beta",
        profileId: profile.profileId,
        partition: "session-beta",
        stores,
        host: minimalHost as never,
        scope: scopeB,
        memoryScope: sessionB.memoryPartition,
        world: sessionB.world,
        environment: sharedEnv,
      });
      const planToolA = cogA.tools.find((t) => t.name === "blueprint__plan");
      assert.ok(planToolA, "expected blueprint__plan tool");
      const planResult = await planToolA.handler(
        {
          operation: "define",
          blueprintId: "alpha-hut",
          title: "Alpha Hut",
          cells: [{ x: 0, y: 0, z: 0, expect: "oak_planks" }],
          observed: [],
        },
        {
          signal: new AbortController().signal,
          sessionId: "session-alpha",
          runId: "run-1",
          turnId: "turn-1",
          toolCallId: "call-1",
        } as never
      );
      assert.equal(planResult.status, "completed", planResult.content);
      assert.equal(cogA.readActiveBlueprints().length, 1);
      assert.equal(cogB.readActiveBlueprints().length, 0);
      assert.equal(
        await pathExists(join(dataDir, "sessions", "session-alpha", "cognitive", "blueprints")),
        true
      );
      await cogA.disposeBlueprintDesigner();
      await cogB.disposeBlueprintDesigner();

      // 6. Execution materials route per session under sessions/<sessionId>/materials/.
      const baseView = await regA.getExact(baseRef, SESSION_CTX);
      assert.ok(baseView.baseRegistration !== null, "expected base registration");
      const pkgEntry = catalog.get(GRIDWORLD_PACKAGE_ID)!;
      const baseGameVersion =
        baseView.definition.gameVersionRequirement.type === "exact"
          ? {
              scheme: baseView.definition.gameVersionRequirement.scheme,
              value: baseView.definition.gameVersionRequirement.value,
            }
          : {
              scheme: baseView.definition.gameVersionRequirement.scheme,
              value: baseView.definition.gameVersionRequirement.values[0]!,
            };
      const skillLayerA = createSkillLayer({
        registry: regA,
        namespaces: ["gridworld"],
        contracts: pkgEntry.contracts,
        materialStore: stores.materialStore,
        gameVersion: baseGameVersion,
      });
      const resolvedSkill = await skillLayerA.resolver.resolve(
        baseRef,
        { target: "north" },
        {
          actualGameVersion: baseGameVersion,
          environmentRevision: "rev-1",
          allowedNamespaces: ["gridworld"],
          bindings: [
            {
              implementationId: baseView.baseRegistration.implementation.implementationId,
              implementationVersion: baseView.baseRegistration.implementation.implementationVersion,
              bindingKey: baseView.baseRegistration.implementation.bindingKey,
              available: true,
            },
          ],
          authorization: {
            grantRef: "grant-alpha",
            allowedNamespaces: ["gridworld"],
          },
          budget: {
            budgetRef: "budget-alpha",
            maxClosureNodes: 8,
            maxDepth: 4,
            maxCalls: 8,
            maxLoopIterations: 4,
          },
        }
      );
      assert.equal(resolvedSkill.status, "resolved", JSON.stringify(resolvedSkill));
      const matRef = deriveMaterialRef({
        sessionId: "session-alpha",
        idempotencyKey: "idem-1",
      });
      const createdMaterial = createExecutionMaterial({
        materialRef: matRef,
        sessionId: "session-alpha",
        origin: {
          sessionId: "session-alpha",
          runId: "run-1",
          turnId: "turn-1",
          toolCallId: "call-1",
        },
        binding: { portId: "gridworld-port", scopeId: "same-world" },
        environment: {
          adapterId: "gridworld",
          gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
          environmentRevision: "rev-1",
        },
        description: resolvedSkill.description,
      });
      await stores.materialStore.create({
        ...createdMaterial,
        executionId: "exec-alpha-1",
      });
      assert.equal(
        await pathExists(
          join(dataDir, "sessions", "session-alpha", "materials", `${encodeURIComponent(matRef)}.json`)
        ),
        true
      );
      assert.equal((await stores.materialStore.findByExecutionId("exec-alpha-1"))?.sessionId, "session-alpha");

      // 7. Deleting Session A releases SQLite & Registry handles (no Windows EBUSY),
      // removes sessions/session-alpha completely, and leaves Session B intact.
      await service.deleteSession("session-alpha");
      assert.equal(await pathExists(join(dataDir, "sessions", "session-alpha")), false);

      // Session B remains completely intact and readable.
      assert.equal(await pathExists(join(dataDir, "sessions", "session-beta", "memory.sqlite")), true);
      assert.equal(await pathExists(join(dataDir, "sessions", "session-beta", "world.sqlite")), true);
      const memBAfter = await stores.getMemoryProvider(sessionB.memoryPartition);
      assert.equal(
        (await memBAfter.retrieve({ query: "secret", scope: scopeB }, { scope: scopeB })).items.length,
        0
      );
      const regBAfter = await stores.getSessionRegistry("session-beta");
      assert.ok(
        (await regBAfter.listAuthorized({ namespaces: ["gridworld"], includeCandidates: true }, SESSION_CTX))
          .some((s) => s.kind === "base")
      );
      // Session A's material is gone after deletion.
      assert.equal(await stores.materialStore.findByExecutionId("exec-alpha-1"), null);

      // Profile adoption for session-isolated sessions succeeds even if profile.memoryScope changes.
      const resolved = resolveMemoryPartition(profile, "same-world", "session-beta");
      assert.deepEqual(resolved, { kind: "session", sessionKey: "session-beta" });
    } finally {
      await stores.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
