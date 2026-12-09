import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTRACT_VERSION,
  isDomainProviderError,
  type DomainCallContext,
  type DomainProviderErrorCode,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  createCognitiveAssetProvider,
  createInMemoryCognitiveAssetStore,
  createPlan,
  createProject,
  revisePlan,
  type CognitiveAsset,
  type CognitiveAssetStore,
} from "@ludensagent/cognitive-resources/cognition";
import {
  allAssets,
  attempt,
  plan,
  project,
} from "./cognition-asset-helpers.ts";
import { expectInvalid } from "./cognition-test-helpers.ts";

const GLOBAL: DomainCallContext = { scope: { type: "global" } };
const PROJECT: DomainCallContext = {
  scope: { type: "project", projectId: "project-1" },
};

function store(
  assets: readonly CognitiveAsset[] = allAssets(),
  providerId = "cognitive",
): CognitiveAssetStore {
  let tick = 1;
  const value = createInMemoryCognitiveAssetStore({
    providerId,
    clock: () => tick++,
  });
  for (const asset of assets) {
    value.put(asset);
  }
  return value;
}

async function expectCode(
  action: () => Promise<unknown>,
  code: DomainProviderErrorCode,
  caseId: string,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    assert.ok(
      isDomainProviderError(error),
      `${caseId}: expected DomainProviderError`,
    );
    assert.equal(error.code, code, caseId);
    return;
  }
  assert.fail(`${caseId}: expected ${code}`);
}

test("cognitive provider queries bounded summaries and diagnostics", async () => {
  const provider = createCognitiveAssetProvider({ store: store() });
  assert.deepEqual(provider.identity, {
    providerId: "cognitive",
    implementationVersion: "1.0.0",
    contractVersion: CONTRACT_VERSION,
  });

  const all = await provider.query({}, GLOBAL);
  assert.equal(all.summaries.length, allAssets().length);
  assert.equal(all.diagnostics.completeness, "complete");
  assert.equal(all.diagnostics.truncated, false);
  assert.deepEqual(all.diagnostics.failedProviderIds, []);
  assert.deepEqual(all.diagnostics.notQueriedProviderIds, []);
  assert.deepEqual(all.diagnostics.issues, []);
  assert.equal(all.diagnostics.nextCursor, undefined);

  const longText = await provider.query(
    { text: "x".repeat(600) },
    GLOBAL,
  );
  assert.deepEqual(longText.summaries, []);

  const planOnly = await provider.query({ types: ["plan"] }, GLOBAL);
  assert.deepEqual(
    planOnly.summaries.map((summary) => summary.type),
    ["plan"],
  );

  const text = await provider.query({ text: "workshop" }, GLOBAL);
  assert.deepEqual(
    text.summaries.map((summary) => summary.type),
    ["blueprint", "project"],
  );

  const scoped = await provider.query({}, PROJECT);
  assert.equal(scoped.summaries.length, 7);
  assert.ok(
    scoped.summaries.every((summary) => summary.projectId === "project-1"),
  );

  const first = await provider.query({ limit: 2 }, GLOBAL);
  assert.equal(first.summaries.length, 2);
  assert.equal(first.diagnostics.completeness, "partial");
  assert.equal(first.diagnostics.truncated, true);
  assert.equal(first.diagnostics.nextCursor, "2");
  const second = await provider.query(
    { limit: 2, cursor: first.diagnostics.nextCursor },
    GLOBAL,
  );
  assert.equal(second.summaries.length, 2);
  assert.equal(second.diagnostics.nextCursor, "4");
});

test("cognitive provider caps requested items at its own limit", async () => {
  const provider = createCognitiveAssetProvider({
    store: store(),
    maxItems: 2,
  });
  const result = await provider.query({ limit: 100 }, GLOBAL);
  assert.equal(result.summaries.length, 2);
  assert.equal(result.diagnostics.truncated, true);
  assert.equal(result.diagnostics.nextCursor, "2");
});

test("cognitive provider resolves exact and explicit latest assets", async () => {
  const assetStore = store();
  const v1 = plan();
  const v2 = revisePlan(
    v1,
    {
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  assetStore.put({ type: "plan", value: v2 });
  const provider = createCognitiveAssetProvider({ store: assetStore });
  const exactRef: ResourceRef = {
    providerId: "cognitive",
    resourceType: "plan",
    resourceId: "plan-1",
    revision: "rev-1",
  };

  const exact = await provider.read(
    { ref: exactRef, mode: "exact" },
    GLOBAL,
  );
  assert.equal(exact.asset?.value.id, "plan-1");
  assert.equal(exact.asset?.type, "plan");
  assert.equal("ref" in exact ? exact.ref.revision : undefined, "rev-1");

  const latest = await provider.read(
    { ref: exactRef, mode: "latest" },
    GLOBAL,
  );
  assert.equal(latest.asset?.value.id, "plan-1");
  assert.equal("ref" in latest ? latest.ref.revision : undefined, "rev-2");

  const missing = await provider.read(
    {
      ref: { ...exactRef, revision: "missing" },
      mode: "exact",
    },
    GLOBAL,
  );
  assert.equal(missing.asset, null);
  assert.equal("ref" in missing, false);
});

test("cognitive provider enforces the trusted project scope on reads", async () => {
  const assets = [
    ...allAssets(),
    { type: "project", value: project("project-2", "Shed", 2) },
    { type: "plan-attempt", value: attempt("project-1", "attempt-2") },
  ] as const satisfies readonly CognitiveAsset[];
  const assetStore = store(assets);
  const provider = createCognitiveAssetProvider({ store: assetStore });

  const ownProject = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "project",
        resourceId: "project-1",
        revision: "p1",
      },
      mode: "exact",
    },
    PROJECT,
  );
  assert.equal(ownProject.asset?.value.id, "project-1");

  const otherProject = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "project",
        resourceId: "project-2",
        revision: "p2",
      },
      mode: "exact",
    },
    PROJECT,
  );
  assert.equal(otherProject.asset, null);

  const unscopedAttempt = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "plan-attempt",
        resourceId: "attempt-1",
        revision: "t2",
      },
      mode: "exact",
    },
    PROJECT,
  );
  assert.equal(unscopedAttempt.asset?.type, "plan-attempt");

  const scopedAttempt = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "plan-attempt",
        resourceId: "attempt-2",
        revision: "t2",
      },
      mode: "exact",
    },
    PROJECT,
  );
  assert.equal(scopedAttempt.asset?.type, "plan-attempt");

  const globalAttempt = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "plan-attempt",
        resourceId: "attempt-1",
        revision: "t2",
      },
      mode: "exact",
    },
    GLOBAL,
  );
  assert.equal(globalAttempt.asset?.type, "plan-attempt");
});

test("cognitive provider isolates assets by project ownership scope", async () => {
  let tick = 1;
  const assetStore = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => tick++,
  });
  const scopes = [
    { id: "world-a", scope: { type: "world", worldId: "world-a" } },
    { id: "world-b", scope: { type: "world", worldId: "world-b" } },
    { id: "session-a", scope: { type: "session", sessionId: "session-a" } },
    { id: "session-b", scope: { type: "session", sessionId: "session-b" } },
    { id: "agent-a", scope: { type: "agent", agentId: "agent-a" } },
    { id: "agent-b", scope: { type: "agent", agentId: "agent-b" } },
    { id: "adapter-a", scope: { type: "adapter", adapterId: "adapter-a" } },
    { id: "adapter-b", scope: { type: "adapter", adapterId: "adapter-b" } },
  ] as const;
  for (const entry of scopes) {
    assetStore.put({
      type: "project",
      value: createProject({
        id: entry.id,
        title: entry.id,
        scope: { resourceScope: entry.scope },
        at: 1,
      }),
    });
    assetStore.put({
      type: "plan",
      value: createPlan({
        id: `plan-${entry.id}`,
        projectId: entry.id,
        revision: {
          id: "rev-1",
          revision: "v1",
          status: "draft",
          activities: [],
          createdAt: 1,
        },
      }),
    });
  }
  assetStore.put({
    type: "plan-attempt",
    value: attempt("ghost", "attempt-ghost"),
  });
  assetStore.put({
    type: "plan-attempt",
    value: attempt(undefined, "attempt-unowned"),
  });
  const provider = createCognitiveAssetProvider({ store: assetStore });

  const scopeCases = [
    { scope: { type: "world", worldId: "world-a" }, projectId: "world-a" },
    { scope: { type: "session", sessionId: "session-b" }, projectId: "session-b" },
    { scope: { type: "agent", agentId: "agent-a" }, projectId: "agent-a" },
    { scope: { type: "adapter", adapterId: "adapter-b" }, projectId: "adapter-b" },
  ] as const;
  for (const entry of scopeCases) {
    const result = await provider.query(
      {},
      { scope: entry.scope },
    );
    assert.equal(result.summaries.length, 2, JSON.stringify(entry.scope));
    assert.ok(
      result.summaries.every(
        (summary) => summary.projectId === entry.projectId,
      ),
      JSON.stringify(entry.scope),
    );
    const foreign = result.summaries.find(
      (summary) => summary.projectId !== entry.projectId,
    );
    assert.equal(foreign, undefined);
  }

  const readCases = [
    {
      scope: { type: "world", worldId: "world-a" },
      ownPlan: "plan-world-a",
      foreignPlan: "plan-world-b",
    },
    {
      scope: { type: "session", sessionId: "session-b" },
      ownPlan: "plan-session-b",
      foreignPlan: "plan-session-a",
    },
    {
      scope: { type: "agent", agentId: "agent-a" },
      ownPlan: "plan-agent-a",
      foreignPlan: "plan-agent-b",
    },
    {
      scope: { type: "adapter", adapterId: "adapter-b" },
      ownPlan: "plan-adapter-b",
      foreignPlan: "plan-adapter-a",
    },
  ] as const;
  for (const entry of readCases) {
    const foreignRead = await provider.read(
      {
        ref: {
          providerId: "cognitive",
          resourceType: "plan",
          resourceId: entry.foreignPlan,
          revision: "rev-1",
        },
        mode: "exact",
      },
      { scope: entry.scope },
    );
    assert.equal(foreignRead.asset, null, JSON.stringify(entry.scope));
    const ownRead = await provider.read(
      {
        ref: {
          providerId: "cognitive",
          resourceType: "plan",
          resourceId: entry.ownPlan,
          revision: "rev-1",
        },
        mode: "exact",
      },
      { scope: entry.scope },
    );
    assert.equal(ownRead.asset?.type, "plan", JSON.stringify(entry.scope));
  }

  const projectScoped = await provider.query(
    {},
    { scope: { type: "project", projectId: "world-b" } },
  );
  assert.equal(projectScoped.summaries.length, 2);
  assert.ok(
    projectScoped.summaries.every(
      (summary) => summary.projectId === "world-b",
    ),
  );

  const global = await provider.query({}, GLOBAL);
  assert.equal(
    global.summaries.some(
      (summary) => summary.type === "plan-attempt",
    ),
    true,
  );
  const worldA = await provider.query(
    {},
    { scope: { type: "world", worldId: "world-a" } },
  );
  assert.equal(
    worldA.summaries.some(
      (summary) => summary.type === "plan-attempt",
    ),
    false,
    "assets without a stored owner project fail closed",
  );
});

test("cognitive provider rejects malformed queries and reads", async () => {
  const provider = createCognitiveAssetProvider({ store: store() });
  const queryCases: readonly {
    readonly id: string;
    readonly action: () => Promise<unknown>;
    readonly path: string;
  }[] = [
    {
      id: "unknown field",
      action: () => provider.query({ extra: true } as never, GLOBAL),
      path: "query.extra",
    },
    {
      id: "non-object",
      action: () => provider.query(null as never, GLOBAL),
      path: "query",
    },
    {
      id: "empty types",
      action: () => provider.query({ types: [] }, GLOBAL),
      path: "query.types",
    },
    {
      id: "duplicate types",
      action: () =>
        provider.query({ types: ["plan", "plan"] }, GLOBAL),
      path: "query.types",
    },
    {
      id: "unknown type",
      action: () => provider.query({ types: ["goal"] as never }, GLOBAL),
      path: "query.types[0]",
    },
    {
      id: "zero limit",
      action: () => provider.query({ limit: 0 }, GLOBAL),
      path: "query.limit",
    },
    {
      id: "fractional limit",
      action: () => provider.query({ limit: 1.5 }, GLOBAL),
      path: "query.limit",
    },
    {
      id: "oversized text",
      action: () => provider.query({ text: "x".repeat(2_001) }, GLOBAL),
      path: "query.text",
    },
    {
      id: "oversized cursor",
      action: () => provider.query({ cursor: "1".repeat(1_025) }, GLOBAL),
      path: "query.cursor",
    },
    {
      id: "malformed cursor",
      action: () => provider.query({ cursor: "abc" }, GLOBAL),
      path: "cursor",
    },
    {
      id: "empty text",
      action: () => provider.query({ text: "" }, GLOBAL),
      path: "query.text",
    },
  ];
  for (const entry of queryCases) {
    await assert.rejects(
      entry.action,
      (error: unknown) => {
        assert.ok(
          isDomainProviderError(error),
          `${entry.id}: expected DomainProviderError`,
        );
        assert.equal(error.code, "invalid_input", entry.id);
        assert.ok(
          String(error.details?.field ?? "").startsWith(entry.path),
          `${entry.id}: field ${String(error.details?.field)} should start with ${entry.path}`,
        );
        return true;
      },
    );
  }

  const readRef: ResourceRef = {
    providerId: "cognitive",
    resourceType: "plan",
    resourceId: "plan-1",
    revision: "rev-1",
  };
  const readCases: readonly {
    readonly id: string;
    readonly action: () => Promise<unknown>;
    readonly path: string;
  }[] = [
    {
      id: "unknown read field",
      action: () =>
        provider.read(
          { ref: readRef, mode: "exact", extra: true } as never,
          GLOBAL,
        ),
      path: "read.extra",
    },
    {
      id: "invalid asset type",
      action: () =>
        provider.read(
          {
            ref: { ...readRef, resourceType: "goal" },
            mode: "exact",
          },
          GLOBAL,
        ),
      path: "read.ref.resourceType",
    },
    {
      id: "exact without revision",
      action: () =>
        provider.read(
          {
            ref: { ...readRef, revision: undefined },
            mode: "exact",
          },
          GLOBAL,
        ),
      path: "read.ref.revision",
    },
    {
      id: "invalid mode",
      action: () =>
        provider.read(
          { ref: readRef, mode: "fuzzy" as never },
          GLOBAL,
        ),
      path: "read.mode",
    },
    {
      id: "unknown ref field",
      action: () =>
        provider.read(
          {
            ref: { ...readRef, extra: true } as never,
            mode: "exact",
          },
          GLOBAL,
        ),
      path: "read.ref.extra",
    },
  ];
  for (const entry of readCases) {
    await assert.rejects(
      entry.action,
      (error: unknown) => {
        assert.ok(
          isDomainProviderError(error),
          `${entry.id}: expected DomainProviderError`,
        );
        assert.equal(error.code, "invalid_input", entry.id);
        assert.ok(
          String(error.details?.field ?? "").startsWith(entry.path),
          `${entry.id}: field ${String(error.details?.field)} should start with ${entry.path}`,
        );
        return true;
      },
    );
  }

  await expectCode(
    () =>
      provider.read(
        {
          ref: { ...readRef, providerId: "other" },
          mode: "exact",
        },
        GLOBAL,
      ),
    "permission_denied",
    "foreign provider read",
  );
});

test("cognitive provider rejects invalid bounds and uses store identity", () => {
  expectInvalid(
    () => createCognitiveAssetProvider({ store: store(), maxItems: 0 }),
    "maxItems",
    "invalid max items",
  );

  const customStore = store(allAssets(), "agent-cognition");
  const provider = createCognitiveAssetProvider({ store: customStore });
  assert.equal(provider.identity.providerId, "agent-cognition");
});

test("cognitive provider honors cancellation before work starts", async () => {
  const provider = createCognitiveAssetProvider({ store: store() });
  const controller = new AbortController();
  controller.abort();
  const call: DomainCallContext = {
    scope: { type: "global" },
    signal: controller.signal,
  };
  await expectCode(
    () => provider.query({}, call),
    "cancelled",
    "cancelled query",
  );
  await expectCode(
    () =>
      provider.read(
        {
          ref: {
            providerId: "cognitive",
            resourceType: "plan",
            resourceId: "plan-1",
            revision: "rev-1",
          },
          mode: "exact",
        },
        call,
      ),
    "cancelled",
    "cancelled read",
  );
});

test("cognitive provider does not invent assets or create work", async () => {
  const provider = createCognitiveAssetProvider({ store: store() });
  const before = await provider.query({}, GLOBAL);
  assert.equal(before.summaries.length, allAssets().length);
  const missing = await provider.read(
    {
      ref: {
        providerId: "cognitive",
        resourceType: "blueprint",
        resourceId: "missing",
        revision: "rev-1",
      },
      mode: "exact",
    },
    GLOBAL,
  );
  assert.equal(missing.asset, null);
  const after = await provider.query({}, GLOBAL);
  assert.deepEqual(after.summaries, before.summaries);
  assert.equal(
    Object.hasOwn(provider, "put"),
    false,
    "provider has no write surface",
  );
});

test("cognitive provider stays bounded for a large asset store", async () => {
  let tick = 1;
  const largeStore = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => tick++,
  });
  for (let index = 0; index < 2_000; index += 1) {
    largeStore.put({
      type: "project",
      value: project(`project-${index}`, `Project ${index}`, index + 1),
    });
  }
  const boundedProvider = createCognitiveAssetProvider({
    store: largeStore,
    maxItems: 10,
  });
  const started = performance.now();
  const result = await boundedProvider.query({ limit: 10 }, GLOBAL);
  const elapsed = performance.now() - started;
  assert.equal(result.summaries.length, 10);
  assert.equal(result.diagnostics.truncated, true);
  assert.ok(result.diagnostics.nextCursor !== undefined);
  assert.ok(elapsed < 2_000, `query took ${elapsed}ms`);
  const read = await boundedProvider.read(
    { ref: result.summaries[0]!.ref, mode: "exact" },
    GLOBAL,
  );
  assert.notEqual(read.asset, null);
});

test("cognitive provider summary refs resolve through the store", async () => {
  const assetStore = store();
  const provider = createCognitiveAssetProvider({ store: assetStore });
  const result = await provider.query({}, GLOBAL);
  for (const summary of result.summaries) {
    assert.ok(
      assetStore.get(summary.ref, "exact") !== undefined,
      `${summary.type} summary ref resolves`,
    );
    const read = await provider.read(
      { ref: summary.ref, mode: "exact" },
      GLOBAL,
    );
    assert.equal(read.asset?.type, summary.type);
  }
});
