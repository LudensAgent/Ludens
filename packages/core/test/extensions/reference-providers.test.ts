import assert from "node:assert/strict";
import test from "node:test";

import { resolveCapabilityAvailability } from "@ludensagent/core/extensions/capabilities.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import {
  deriveExecutionBindingKey,
} from "@ludensagent/core/extensions/validation.ts";
import type {
  CapabilityDescriptor,
  CapabilityPage,
  ResourceAccessContext,
  ResourceProvider,
} from "@ludensagent/core/extensions/types.ts";
import {
  createCurrentObservationProvider,
  createEconomicEstimateProvider,
  createExperienceMemoryProvider,
  createSkillCatalogProvider,
  createSpatialMemoryProvider,
  createWikiProvider,
} from "./fixtures/reference-providers.ts";
import { resourceView, TEST_LIMITS } from "./resource-helpers.ts";
import { TEST_ACCESS } from "./helpers.ts";

function serviceWith(providers: ResourceProvider[]) {
  const viewRef: { current: ResourceView } = {
    current: resourceView(providers),
  };
  return createResourceService({
    access: TEST_ACCESS,
    view: () => viewRef.current,
    limits: TEST_LIMITS,
    clock: () => 5_000,
    generateRequestId: () => "req_reference",
  });
}

function boundAccess(worldKey: string): ResourceAccessContext {
  return {
    sessionId: "ses_1",
    principalKey: "user_1",
    binding: {
      adapterId: "adapter_a",
      worldKey,
      executionBindingKey: deriveExecutionBindingKey({
        portId: "port_1",
        scopeId: "scope_1",
      }),
    },
  };
}

function descriptorNamed(
  page: CapabilityPage,
  name: string
): CapabilityDescriptor {
  const descriptor = page.items.find((item) => item.name === name);
  assert.notEqual(descriptor, undefined, name);
  return descriptor!;
}

test("reference providers expose sourced history, knowledge, world, cognition, and skills", async () => {
  const service = serviceWith([
    createExperienceMemoryProvider(),
    createWikiProvider(),
    createCurrentObservationProvider(),
    createEconomicEstimateProvider(),
    createSkillCatalogProvider(),
  ]);
  const call = service.createCallContext();

  const memory = await service.query(
    { source: "memory", query: "night mining" },
    call
  );
  assert.equal(memory.entries[0].source, "memory");
  assert.equal(memory.entries[0].freshness, "historical");
  assert.equal(memory.entries[0].provenance, "source");
  assert.equal(
    memory.entries[0].metadata?.observedAt,
    1_900
  );

  const knowledge = await service.query(
    { source: "knowledge", query: "furnace" },
    call
  );
  assert.deepEqual(
    new Set(knowledge.entries.map((entry) => entry.sourceVersion)),
    new Set(["1.0", "2.0"])
  );

  for (const entry of knowledge.entries) {
    const read = await service.read(
      {
        ref: {
          providerId: "wiki",
          documentId: "rules",
          version: entry.sourceVersion,
          contentHash: entry.contentHash,
        },
        mode: "exact",
      },
      call
    );
    assert.equal(read?.entry.content, entry.content, entry.sourceVersion);
    assert.equal(read?.ref.contentHash, entry.contentHash);
  }
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: "wiki",
          documentId: "rules",
          version: "3.0",
        },
        mode: "exact",
      },
      call
    ),
    null
  );
  const latest = await service.read(
    {
      ref: { providerId: "wiki", documentId: "rules" },
      mode: "latest",
    },
    call
  );
  assert.equal(latest?.ref.version, "2.0");

  const world = await service.query(
    { source: "worldState", query: "nearby" },
    call
  );
  assert.equal(world.entries[0].freshness, "current");
  assert.equal(world.entries[0].source, "world");

  const cognitive = await service.query(
    { source: "cognitive", query: "gather time" },
    call
  );
  assert.equal(cognitive.entries[0].provenance, "inferred");
  assert.equal(
    Array.isArray(cognitive.entries[0].metadata?.assumptions),
    true
  );

  const capability = await service.query(
    { source: "capability", query: "explore" },
    call
  );
  assert.equal(capability.entries[0].source, "skill");

  const page = await service.listCapabilities({}, call);
  const guide = descriptorNamed(page, "Explore Guide");
  const mine = descriptorNamed(page, "Mine Stone");
  assert.equal(guide.usage.type, "guide");
  assert.equal("executionToolName" in guide.usage, false);
  assert.equal(mine.usage.type, "tool");
  assert.equal(
    mine.usage.type === "tool"
      ? mine.usage.executionToolName
      : undefined,
    "game__mine"
  );

  const guideBody = await service.read(
    {
      ref: {
        providerId: "skill_catalog",
        documentId: "guide",
        version: "1.0.0",
      },
      mode: "exact",
    },
    call
  );
  assert.match(
    guideBody?.entry.content ?? "",
    /mark the return path/
  );
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: "skill_catalog",
          documentId: "missing",
          version: "1.0.0",
        },
        mode: "exact",
      },
      call
    ),
    null
  );

  const disabled = resolveCapabilityAvailability(mine, {
    isToolAvailable: () => false,
  });
  assert.equal(disabled.availability, "unavailable");
  const guideUntouched = resolveCapabilityAvailability(guide, {
    isToolAvailable: () => false,
  });
  assert.equal(guideUntouched.availability, "available");
});

test("the same coordinates in two worlds do not cross", async () => {
  const worldA = createSpatialMemoryProvider({
    worldKey: "world_a",
    adapterId: "adapter_a",
  });
  const worldB = createSpatialMemoryProvider({
    worldKey: "world_b",
    adapterId: "adapter_a",
  });

  const serviceA = createResourceService({
    access: boundAccess("world_a"),
    view: () => resourceView([worldA]),
    limits: TEST_LIMITS,
    clock: () => 5_000,
    generateRequestId: () => "req_a",
  });
  const resultA = await serviceA.query(
    { source: "memory", query: "route" },
    serviceA.createCallContext()
  );
  assert.match(resultA.entries[0].content, /world_a/);
  assert.deepEqual(resultA.entries[0].metadata?.coordinates, {
    x: 10,
    y: 64,
    z: 10,
  });

  const serviceB = createResourceService({
    access: boundAccess("world_b"),
    view: () => resourceView([worldB]),
    limits: TEST_LIMITS,
    clock: () => 5_000,
    generateRequestId: () => "req_b",
  });
  const resultB = await serviceB.query(
    { source: "memory", query: "route" },
    serviceB.createCallContext()
  );
  assert.match(resultB.entries[0].content, /world_b/);
  assert.deepEqual(resultB.entries[0].metadata?.coordinates, {
    x: 10,
    y: 64,
    z: 10,
  });

  const crossed = createResourceService({
    access: boundAccess("world_b"),
    view: () => resourceView([worldA]),
    limits: TEST_LIMITS,
    clock: () => 5_000,
    generateRequestId: () => "req_crossed",
  });
  await assert.rejects(
    crossed.query(
      { source: "memory", query: "route" },
      crossed.createCallContext()
    ),
    (error: unknown) => {
      assert.equal(
        (error as { code?: string }).code,
        "provider_unavailable"
      );
      return true;
    }
  );
});

test("two document versions remain distinct through references and reads", async () => {
  const service = serviceWith([createWikiProvider()]);
  const call = service.createCallContext();
  const search = await service.query(
    { source: "knowledge", query: "furnace" },
    call
  );
  assert.equal(search.entries.length, 2);
  const byVersion = new Map(
    search.entries.map((entry) => [
      entry.sourceVersion,
      entry.content,
    ])
  );
  assert.notEqual(
    byVersion.get("1.0"),
    byVersion.get("2.0")
  );
  const referenceVersions = new Set(
    search.references.map((reference) => reference.version)
  );
  assert.deepEqual(referenceVersions, new Set(["1.0", "2.0"]));
  for (const reference of search.references) {
    assert.notEqual(reference.contentHash.length, 0);
    assert.equal(reference.source, "knowledge");
    const read = await service.read(
      {
        ref: {
          providerId: "wiki",
          documentId: "rules",
          version: reference.version,
          contentHash: reference.contentHash,
        },
        mode: "exact",
      },
      call
    );
    assert.equal(read?.ref.version, reference.version, reference.version);
    assert.equal(
      read?.ref.contentHash,
      reference.contentHash,
      reference.version
    );
  }
  assert.equal(
    new Set(search.references.map((reference) => reference.contentHash)).size,
    2
  );
  const byHashOnly = await service.read(
    {
      ref: {
        providerId: "wiki",
        documentId: "rules",
        contentHash: "hash_v1.0",
      },
      mode: "exact",
    },
    call
  );
  assert.equal(byHashOnly?.ref.version, "1.0");
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: "wiki",
          documentId: "rules",
          version: "1.0",
          contentHash: "hash_v2.0",
        },
        mode: "exact",
      },
      call
    ),
    null
  );
});
