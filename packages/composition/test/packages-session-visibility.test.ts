import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
  ActivationOutcome,
  OperatorRef,
} from "@ludensagent/composition/packages";
import {
  createAdapterCatalog,
  createPackageLifecycle,
  createPackageStateStore,
  type PackageLifecycle,
} from "@ludensagent/composition/packages";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import {
  createSessionRuntime,
  SessionPackageActivationError,
  type CreateSessionRuntimeInput,
  type PackageActivationPort,
} from "@ludensagent/composition/session-runtime";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import type { BaseImplementationIdentity } from "@ludensagent/execution";
import { createGridworldAdapterModule, createGridworldImplementations, GRIDWORLD_BASE_SKILLS, GRIDWORLD_CONTRACTS, GRIDWORLD_MANIFEST, gridworldBaseDefinitionFor } from "@ludensagent/gridworld-adapter";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { ModelRequest, ModelResponse } from "@ludensagent/core/protocol";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import { REFERENCE } from "./packages-fixtures.ts";

const PACKAGE_ID = "ludens.gridworld";
const OPERATOR: OperatorRef = { actorId: "operator", source: "test" };
const WORLD = { worldKey: "world-1", worldId: "world-1", generation: "gen-1" };
const BINDING = { portId: "gridworld-port", scopeId: WORLD.worldKey };
const READER = {
  actorId: "test",
  source: "test",
  permissions: ["registry.read"] as const,
  readableNamespaces: ["gridworld"],
};

function environment() {
  return {
    packageId: PACKAGE_ID,
    adapterId: "gridworld",
    gameId: "gridworld",
    worldKey: WORLD.worldKey,
    worldId: WORLD.worldId,
    generation: WORLD.generation,
    environmentBindingId: deriveEnvironmentBindingId({
      packageId: PACKAGE_ID,
      adapterId: "gridworld",
      gameId: "gridworld",
      world: WORLD,
    }),
    sourceId: "gridworld-events",
    sourceEpoch: "epoch-gridworld-1",
  };
}

function fakeIdentities(): Map<string, BaseImplementationIdentity> {
  return new Map(
    GRIDWORLD_BASE_SKILLS.map((skill, index) => [
      skill.bindingKey,
      {
        registrationId: `registration:${index + 1}`,
        providerRegistrationRevision: "r1",
        bindingKey: skill.bindingKey,
        implementationId: skill.implementationId,
        implementationVersion: skill.implementationVersion,
      },
    ])
  );
}

function stopModel(): ModelProvider {
  return {
    id: "fake",
    async generate(): Promise<ModelResponse> {
      return {
        finishReason: "stop",
        content: "done",
        metadata: { providerId: "fake", model: "fast-model" },
      };
    },
  };
}

function baseInput(
  overrides: Partial<CreateSessionRuntimeInput> = {}
): CreateSessionRuntimeInput {
  const module = createGridworldAdapterModule();
  const identities = fakeIdentities();
  return {
    module,
    manifest: {
      packageId: PACKAGE_ID,
      packageVersion: "1.0.0",
      adapter: {
        adapterId: "gridworld",
        runtimeVersion: GRIDWORLD_MANIFEST.adapter.runtimeVersion,
        runtime: GRIDWORLD_MANIFEST.adapter.runtime,
      },
      game: { gameId: "gridworld" },
    },
    host: undefined as never,
    leaseManager: undefined as never,
    stores: undefined as never,
    world: WORLD,
    environment: environment(),
    binding: BINDING,
    baseImplementations: {
      entries: createGridworldImplementations(
        (bindingKey) => identities.get(bindingKey)!
      ),
    },
    contracts: GRIDWORLD_CONTRACTS,
    resourceScope: { type: "agent", agentId: "agent-1" },
    memoryScope: { kind: "shared", profileId: "visibility" },
    profileId: "visibility",
    partition: "shared",
    grants: [{ grantRef: "grant", allowedNamespaces: ["gridworld"] }],
    primaryGrantRef: "grant",
    model: stopModel(),
    prompts: createCompositionPrompts(),
    profiles: buildReasoningProfiles({
      provider: "fake",
      models: { fast: "fast-model", deliberate: "fast-model" },
      fast: { ...DEFAULT_FAST_REASONING_TEMPLATE, maxModelCalls: 4 },
      deliberate: {
        ...DEFAULT_DELIBERATE_REASONING_TEMPLATE,
        maxModelCalls: 4,
      },
    }),
    session: { worldSessionId: WORLD.worldKey },
    ...overrides,
  };
}

async function withHost(
  run: (input: CreateSessionRuntimeInput) => Promise<void>
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-visibility-"));
  const dataDir = join(dir, "data");
  const stores = await createDeploymentStores({ dataDir });
  const module = createGridworldAdapterModule();
  const identities = fakeIdentities();
  const host = await module.createHost({
    connection: { seed: 0, tokenCount: 2 },
    dataDir: join(dir, "adapter"),
    worldIdentity: WORLD,
    baseImplementations: {
      entries: createGridworldImplementations(
        (bindingKey) => identities.get(bindingKey)!
      ),
    },
  });
  const leaseManager = createLeaseManager(host);
  try {
    await run(baseInput({ module, host, leaseManager, stores }));
  } finally {
    await stores.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function fakePort(outcome: ActivationOutcome): PackageActivationPort {
  return { resolveActivation: async () => outcome };
}

describe("package visibility in the session runtime", () => {
  it("derives namespaces and knowledge domains from the activation port", async () => {
    await withHost(async (input) => {
      const handle = await createSessionRuntime({
        ...input,
        packages: fakePort({
          ok: true,
          activation: {
            packageId: PACKAGE_ID,
            allowedNamespaces: ["gridworld"],
            knowledgeDomains: ["gridworld.mechanics"],
          },
        }),
      });
      try {
        assert.equal(typeof handle.sessionId, "string");
      } finally {
        await handle.close();
      }
    });
  });

  it("accepts an explicit scope that is a subset of the enabled set", async () => {
    await withHost(async (input) => {
      const handle = await createSessionRuntime({
        ...input,
        allowedNamespaces: ["gridworld"],
        knowledgeDomains: ["gridworld.mechanics"],
        packages: fakePort({
          ok: true,
          activation: {
            packageId: PACKAGE_ID,
            allowedNamespaces: ["gridworld"],
            knowledgeDomains: ["gridworld.mechanics"],
          },
        }),
      });
      await handle.close();
    });
  });

  it("rejects scopes outside the enabled set", async (t) => {
    await withHost(async (input) => {
      const port = fakePort({
        ok: true,
        activation: {
          packageId: PACKAGE_ID,
          allowedNamespaces: ["gridworld"],
          knowledgeDomains: ["gridworld.mechanics"],
        },
      });
      await t.test("namespace", async () => {
        await assert.rejects(
          createSessionRuntime({
            ...input,
            allowedNamespaces: ["other"],
            packages: port,
          }),
          (error: unknown) =>
            error instanceof SessionPackageActivationError &&
            error.code === "allowlist_denied"
        );
        assert.equal(input.leaseManager.activeCount(), 0);
      });
      await t.test("knowledge domain", async () => {
        await assert.rejects(
          createSessionRuntime({
            ...input,
            knowledgeDomains: ["other.domain"],
            packages: port,
          }),
          (error: unknown) =>
            error instanceof SessionPackageActivationError &&
            error.code === "allowlist_denied"
        );
        assert.equal(input.leaseManager.activeCount(), 0);
      });
    });
  });

  it("accepts deployment-level knowledge domains", async () => {
    await withHost(async (input) => {
      const handle = await createSessionRuntime({
        ...input,
        deploymentKnowledgeDomains: ["shared.facts"],
        knowledgeDomains: ["shared.facts"],
        packages: fakePort({
          ok: true,
          activation: {
            packageId: PACKAGE_ID,
            allowedNamespaces: ["gridworld"],
            knowledgeDomains: ["gridworld.mechanics"],
          },
        }),
      });
      await handle.close();
    });
  });

  it("rejects a package that is not enabled", async () => {
    await withHost(async (input) => {
      await assert.rejects(
        createSessionRuntime({
          ...input,
          packages: fakePort({
            ok: false,
            code: "invalid_state",
            reason: "package is available, not enabled",
          }),
        }),
        (error: unknown) =>
          error instanceof SessionPackageActivationError &&
          error.code === "invalid_state"
      );
      assert.equal(input.leaseManager.activeCount(), 0);
    });
  });

  it("requires an explicit scope without an activation port", async () => {
    await withHost(async (input) => {
      await assert.rejects(
        createSessionRuntime({ ...input }),
        (error: unknown) =>
          error instanceof SessionPackageActivationError &&
          error.code === "invalid_state"
      );
      assert.equal(input.leaseManager.activeCount(), 0);
    });
    await withHost(async (input) => {
      await assert.rejects(
        createSessionRuntime({
          ...input,
          packages: fakePort({
            ok: true,
            activation: {
              packageId: PACKAGE_ID,
              allowedNamespaces: [],
              knowledgeDomains: [],
            },
          }),
        }),
        (error: unknown) =>
          error instanceof SessionPackageActivationError &&
          error.code === "invalid_state"
      );
      assert.equal(input.leaseManager.activeCount(), 0);
    });
  });

  it("applies deployment knowledge domains without an activation port", async () => {
    await withHost(async (input) => {
      const handle = await createSessionRuntime({
        ...input,
        allowedNamespaces: ["gridworld"],
        deploymentKnowledgeDomains: ["shared.facts"],
        knowledgeDomains: ["shared.facts"],
      });
      await handle.close();
    });
    await withHost(async (input) => {
      await assert.rejects(
        createSessionRuntime({
          ...input,
          allowedNamespaces: ["gridworld"],
          deploymentKnowledgeDomains: ["shared.facts"],
          knowledgeDomains: ["other.domain"],
        }),
        (error: unknown) =>
          error instanceof SessionPackageActivationError &&
          error.code === "allowlist_denied"
      );
      assert.equal(input.leaseManager.activeCount(), 0);
    });
  });
});

async function lifecycleFixture(): Promise<{
  readonly dir: string;
  readonly dataDir: string;
  readonly stores: Awaited<ReturnType<typeof createDeploymentStores>>;
  readonly lifecycle: PackageLifecycle;
  readonly stateStore: ReturnType<typeof createPackageStateStore>;
  readonly cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-lifecycle-visibility-"));
  const dataDir = join(dir, "data");
  const stores = await createDeploymentStores({ dataDir });
  const catalog = await createAdapterCatalog([REFERENCE]);
  const stateStore = createPackageStateStore({
    path: join(dataDir, "deployment", "packages.json"),
  });
  await stateStore.open();
  const lifecycle = createPackageLifecycle({
    catalog,
    stateStore,
    stores,
    providerIdFor: () => PACKAGE_ID,
  });
  return {
    dir,
    dataDir,
    stores,
    lifecycle,
    stateStore,
    cleanup: async () => {
      await stores.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function scriptedModel(): ModelProvider {
  let calls = 0;
  let pending: string | undefined;
  const stop = (): ModelResponse => ({
    finishReason: "stop",
    content: "done",
    metadata: { providerId: "fake", model: "fast-model" },
  });
  return {
    id: "fake",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (
        pending !== undefined &&
        request.messages.some((message) => message.toolCallId === pending)
      ) {
        pending = undefined;
        return stop();
      }
      calls += 1;
      pending = `call-list-${calls}`;
      return {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: pending,
            name: "capability__list",
            arguments: { query: "grid" },
          },
        ],
        metadata: { providerId: "fake", model: "fast-model" },
      };
    },
  };
}

describe("enabled package drives the Session scope", () => {
  it("exposes enabled base Skills and rejects a disabled package", async () => {
    const fx = await lifecycleFixture();
    const dir = fx.dir;
    const module = createGridworldAdapterModule();
    const install = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
    assert.equal(install.ok, true, JSON.stringify(install));
    const enable = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
    assert.equal(enable.ok, true);
    const identities = new Map<string, BaseImplementationIdentity>();
    for (const skill of GRIDWORLD_BASE_SKILLS) {
      const hashed = withContentHash(
        gridworldBaseDefinitionFor(skill.skillId)
      );
      const view = await fx.stores.registry.getExact(
        {
          namespace: "gridworld",
          skillId: hashed.skillId,
          version: hashed.version,
          contentHash: hashed.contentHash,
        },
        { ...READER, permissions: [...READER.permissions] }
      );
      const registration = view.baseRegistration;
      assert.ok(registration !== null);
      identities.set(skill.bindingKey, {
        registrationId: registration.registrationId,
        providerRegistrationRevision:
          registration.providerRegistrationRevision,
        bindingKey: skill.bindingKey,
        implementationId: skill.implementationId,
        implementationVersion: skill.implementationVersion,
      });
    }
    const host = await module.createHost({
      connection: { seed: 0, tokenCount: 2 },
      dataDir: join(dir, "adapter"),
      worldIdentity: WORLD,
      baseImplementations: {
        entries: createGridworldImplementations(
          (bindingKey) => identities.get(bindingKey)!
        ),
      },
    });
    const leaseManager = createLeaseManager(host);
    try {
      const input = baseInput({
        module,
        host,
        leaseManager,
        stores: fx.stores,
        model: scriptedModel(),
        packages: fx.lifecycle,
      });
      const handle = await createSessionRuntime(input);
      try {
        await handle.runtime.run({
          trigger: {
            type: "user_input",
            content: "List the available capabilities.",
          },
        });
        const disabled = await fx.lifecycle.disable(PACKAGE_ID, OPERATOR);
        assert.equal(disabled.ok, true);
        // v1 keeps the running Session's construction-time discovery.
        const second = await handle.runtime.run({
          trigger: {
            type: "user_input",
            content: "List the available capabilities again.",
          },
        });
        assert.equal(second.status, "completed", JSON.stringify(second));
        const transcript = await fx.stores.sessionStorage.read((session) =>
          session.transcript.read(handle.sessionId)
        );
        const discovery = transcript.filter(
          (entry) =>
            entry.message.role === "tool" &&
            entry.message.metadata?.toolName === "capability__list"
        );
        assert.ok(
          discovery.length >= 2,
          JSON.stringify(
            transcript.map((entry) => ({
              role: entry.message.role,
              tool: entry.message.metadata?.toolName,
            }))
          )
        );
        assert.ok(
          /grid\.move_step/.test(discovery.at(-1)?.message.content ?? ""),
          "an already running Session keeps its enabled base Skills"
        );
      } finally {
        await handle.close();
      }

      await assert.rejects(
        createSessionRuntime({
          ...baseInput({ module, host, leaseManager, stores: fx.stores }),
          packages: fx.lifecycle,
        }),
        (error: unknown) =>
          error instanceof SessionPackageActivationError &&
          error.code === "invalid_state"
      );
      assert.equal(leaseManager.activeCount(), 0);

      // F2 §1.6: the same flow continues through uninstall and reinstall.
      const uninstall = await fx.lifecycle.uninstall(PACKAGE_ID, OPERATOR);
      assert.equal(uninstall.ok, true, JSON.stringify(uninstall));
      if (uninstall.ok) {
        assert.equal(uninstall.record.state, "available");
      }
      const reinstall = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(reinstall.ok, true, JSON.stringify(reinstall));
      if (reinstall.ok) {
        assert.ok(
          reinstall.record.baseRegistrations.every(
            (entry) => entry.releaseStatus === "active"
          ),
          "reinstall reactivates previously disabled base releases"
        );
      }
      const reenabled = await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      assert.equal(reenabled.ok, true, JSON.stringify(reenabled));
      const retained = await fx.stores.knowledge.search(
        { query: "token" },
        { scope: { type: "global" } }
      );
      assert.ok(
        retained.items.length > 0,
        "uninstall and reinstall retain the ingested knowledge"
      );
      const second = await createSessionRuntime({
        ...baseInput({
          module,
          host,
          leaseManager,
          stores: fx.stores,
          session: { worldSessionId: `${WORLD.worldKey}-reinstalled` },
        }),
        packages: fx.lifecycle,
      });
      try {
        assert.equal(typeof second.sessionId, "string");
      } finally {
        await second.close();
      }
    } finally {
      await fx.cleanup();
    }
  });

  it("rejects activation when the approved digest changes", async () => {
    const fx = await lifecycleFixture();
    try {
      const install = await fx.lifecycle.install(PACKAGE_ID, OPERATOR);
      assert.equal(install.ok, true);
      await fx.lifecycle.enable(PACKAGE_ID, OPERATOR);
      const current = fx.stateStore.read().packages[PACKAGE_ID]!;
      const bogus = `sha256:${"0".repeat(64)}`;
      await fx.stateStore.mutate((state) => ({
        next: {
          revision: state.revision + 1,
          packages: {
            ...state.packages,
            [PACKAGE_ID]: {
              ...current,
              moduleDigest: bogus,
              allowlist: { ...current.allowlist!, digest: bogus },
            },
          },
        },
        value: undefined,
      }));
      const module = createGridworldAdapterModule();
      const identities = fakeIdentities();
      const host = await module.createHost({
        connection: { seed: 0, tokenCount: 2 },
        dataDir: join(fx.dir, "adapter"),
        worldIdentity: WORLD,
        baseImplementations: {
          entries: createGridworldImplementations(
            (bindingKey) => identities.get(bindingKey)!
          ),
        },
      });
      const leaseManager = createLeaseManager(host);
      try {
        await assert.rejects(
          createSessionRuntime({
            ...baseInput({
              module,
              host,
              leaseManager,
              stores: fx.stores,
            }),
            packages: fx.lifecycle,
          }),
          (error: unknown) =>
            error instanceof SessionPackageActivationError &&
            error.code === "digest_mismatch"
        );
      } finally {
        await leaseManager.close();
      }
    } finally {
      await fx.cleanup();
    }
  });
});
