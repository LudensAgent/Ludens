import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { encodeSkillDocumentId } from "@ludens/capabilities/discovery";
import type { SkillDefinitionInput } from "@ludens/capabilities/registry";
import { createSkillRegistry } from "@ludens/capabilities/registry";
import { withContentHash } from "@ludens/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludens/capabilities/storage/memory-store";
import type { ContractDefinition } from "@ludens/capabilities/validation/contracts";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import { createSkillLayer, createSkillToolPackage } from "@ludens/composition/skills";
import { createInMemoryExecutionMaterialStore } from "@ludens/execution";
import { createResourceService } from "@ludens/core/extensions";
import { SKILL_MANAGE_TOOL_NAME } from "@ludens/core/skill-management/tools.ts";

const CONTRACTS: readonly ContractDefinition[] = [
  {
    ref: { id: "test.input", version: "1" },
    input: { type: "object", fields: { value: { type: "string" } } },
    output: { type: "object", fields: { value: { type: "string" } } },
  },
  {
    ref: { id: "test.output", version: "1" },
    input: { type: "object", fields: { value: { type: "string" } } },
    output: { type: "object", fields: { value: { type: "string" } } },
  },
  {
    ref: { id: "test.exec", version: "1" },
    input: { type: "object", fields: { value: { type: "string" } } },
    output: { type: "object", fields: { value: { type: "string" } } },
  },
];

function definition(): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "test",
    skillId: "work",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "test.semver",
      value: "1.0.0",
    },
    description: "Perform one bounded test action.",
    inputContract: { id: "test.input", version: "1" },
    outputContract: { id: "test.output", version: "1" },
    execution: { type: "base", contract: { id: "test.exec", version: "1" } },
    dependencyRefs: [],
    lineage: null,
  };
}

const PROVIDER = {
  actorId: "provider",
  source: "test",
  providerId: "test-provider",
  permissions: ["registry.read", "registry.base.register"] as const,
};

async function createLayer() {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
  });
  await registry.open();
  const base = definition();
  const hashed = withContentHash(base);
  const ref = {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: { id: "test.exec", version: "1" },
      implementation: {
        implementationId: "test.work.impl",
        implementationVersion: "1",
        bindingKey: "test/base/work",
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    PROVIDER
  );
  const layer = createSkillLayer({
    registry,
    namespaces: ["test"],
    contracts: CONTRACTS,
    materialStore: createInMemoryExecutionMaterialStore(),
    gameVersion: { scheme: "test.semver", value: "1.0.0" },
    clock: () => 1_000,
  });
  return { registry, layer, ref };
}

describe("createSkillLayer", () => {
  it("discovers, reads and resolves only the configured namespace", async () => {
    const { registry, layer, ref } = await createLayer();
    const page = await layer.discovery.list({ limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.ref.skillId, "work");
    const document = await layer.discovery.read(ref);
    assert.equal(document?.ref.skillId, "work");
    const resolved = await layer.resolver.resolve(ref, { value: "x" }, {
      actualGameVersion: { scheme: "test.semver", value: "1.0.0" },
      environmentRevision: "env-1",
      allowedNamespaces: ["test"],
      bindings: [
        {
          implementationId: "test.work.impl",
          implementationVersion: "1",
          bindingKey: "test/base/work",
          available: true,
        },
      ],
      authorization: {
        grantRef: "grant-1",
        allowedNamespaces: ["test"],
      },
      budget: {
        budgetRef: "b",
        maxClosureNodes: 8,
        maxDepth: 4,
        maxCalls: 8,
        maxLoopIterations: 4,
      },
    });
    assert.equal(resolved.status, "resolved");
    assert.equal(layer.managementTools[0]?.name, SKILL_MANAGE_TOOL_NAME);
    await registry.close();
  });

  it("serves the exact input contract through the configured contract source", async () => {
    const { registry, layer, ref } = await createLayer();
    try {
      const service = createResourceService({
        access: { sessionId: "session-1", principalKey: "agent-1" },
        view: () => ({
          generation: 1,
          providers: [layer.capabilityProvider],
          info: {
            generation: 1,
            sessionId: "session-1",
            providerIds: [layer.capabilityProvider.id],
            toolNames: [],
            catalogRevision: "1",
          },
        }),
        clock: () => 1_000,
      });
      const call = service.createCallContext();
      const read = await service.read(
        {
          ref: {
            providerId: layer.capabilityProvider.id,
            documentId: encodeSkillDocumentId(ref),
            version: ref.version,
            contentHash: ref.contentHash,
            section: "inputContract",
          },
          mode: "exact",
        },
        call,
      );
      assert.ok(read !== null);
      assert.equal(read.ref.section, "inputContract");
      assert.match(read.entry.content, /Input contract test\.input@1/);
      assert.match(read.entry.content, /- value: string \(required\)/);
      assert.match(read.entry.content, /additional fields: rejected/);
    } finally {
      await registry.close();
    }
  });

  it("requires an explicit namespace scope", () => {
    assert.throws(
      () =>
        createSkillLayer({
          registry: {} as never,
          namespaces: [],
          contracts: [],
          materialStore: createInMemoryExecutionMaterialStore(),
        }),
      /explicit/
    );
  });

  it("guides readable skill names and forbids parallel action execution calls", () => {
    const pkg = createSkillToolPackage();
    const guide = pkg.manifest.quickGuide ?? "";
    assert.match(guide, /readable skill name from capability__list/);
    assert.match(guide, /Issue at most one skill__execute or skill__sequence per turn/);

    const prompt = createCompositionPrompts().systemPrompt({
      sessionId: "ses_1",
      mode: "fast",
    } as never);
    assert.match(prompt, /at most one action execution tool call per turn/);
    assert.match(prompt, /independent read-only\/lookup tools in parallel/);
  });
});
