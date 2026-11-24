import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { encodeSkillDocumentId } from "@ludens/capabilities/discovery";
import type { SkillDefinitionInput } from "@ludens/capabilities/registry";
import { createSkillRegistry } from "@ludens/capabilities/registry";
import { withContentHash } from "@ludens/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludens/capabilities/storage/memory-store";
import type { ContractDefinition } from "@ludens/capabilities/validation/contracts";
import { createCompositionPrompts } from "@ludens/composition/prompts";
import {
  createDeploymentLockedClosureValidator,
  createSkillLayer,
  createSkillToolPackage,
} from "@ludens/composition/skills";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
} from "@ludens/execution";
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
    assert.ok(
      pkg.documents.some((doc) => doc.id === "skill-authoring-guide"),
      "skill-access must expose on-demand skill-authoring-guide document"
    );
  });

  it("supports end-to-end derived skill derive -> validate -> trial -> publish using readable names and locked-closure validation", async () => {
    let registryRef: ReturnType<typeof createSkillRegistry> | undefined;
    const lockedClosureValidator = createDeploymentLockedClosureValidator({
      registry: () => registryRef!,
      contracts: CONTRACTS,
      namespaces: ["test"],
    });
    const registry = createSkillRegistry({
      store: createMemoryRegistryStore(),
      lockedClosureValidator,
    });
    registryRef = registry;
    await registry.open();
    try {
      const base = definition();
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
      const materialStore = createInMemoryExecutionMaterialStore();
      const mutatedRefs: { readonly skillId: string; readonly contentHash: string }[] = [];
      const layer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore,
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        onSkillRefMutated: (ref) => mutatedRefs.push(ref),
        clock: () => 1_000,
      });
      const manage = layer.managementTools.find(
        (tool) => tool.name === SKILL_MANAGE_TOOL_NAME
      )!;
      const toolCtx = {
        sessionId: "ses_derived_e2e",
        runId: "run_1",
        turnId: "turn_1",
        toolCallId: "tc_1",
        signal: new AbortController().signal,
      };

      // Unknown readable name fails closed.
      const badInspect = await manage.handler(
        { op: "inspect", payload: { ref: "nonexistent.skill" } },
        toolCtx
      );
      assert.equal(badInspect.status, "failed");

      // 1. Derive self-contained candidate using readable base skill name "work"
      // and built-in derived contract defaults (omitting inputContract, outputContract,
      // gameVersionRequirement, dependencyRefs, and lineage).
      const derivedRes = await manage.handler(
        {
          op: "derive",
          payload: {
            mutationId: "m-derive-1",
            expectedRevision: 0,
            changeSummary: "Compose two work calls",
            definition: {
              kind: "derived",
              namespace: "test",
              skillId: "work_twice",
              version: "1.0.0",
              description: "Run work twice in sequence.",
              execution: {
                type: "derived",
                artifact: {
                  id: "work_twice",
                  version: "1.0.0",
                  content: {
                    format: "ludens.skill-ir",
                    schemaVersion: 1,
                    root: {
                      type: "sequence",
                      steps: [
                        {
                          type: "call",
                          callId: "s1",
                          target: "work",
                          inputs: {
                            value: { type: "literal", value: "hi" },
                          },
                        },
                        {
                          type: "call",
                          callId: "s2",
                          target: "work",
                          inputs: {
                            value: { type: "ref", source: "call", callId: "s1", path: ["value"] },
                          },
                        },
                      ],
                    },
                    outputs: {
                      skill: { type: "literal", value: "work_twice" },
                      finalValue: { type: "ref", source: "call", callId: "s2", path: ["value"] },
                    },
                  },
                },
              },
            },
          },
        },
        toolCtx
      );
      assert.equal(derivedRes.status, "completed", derivedRes.content);
      assert.equal(mutatedRefs.length, 1);
      assert.equal(mutatedRefs[0]?.skillId, "work_twice");
      const derivedParsed = JSON.parse(derivedRes.content) as {
        readonly outcome: { readonly ref: { readonly namespace: string; readonly skillId: string; readonly version: string; readonly contentHash: string }; readonly revision: number };
      };
      const candidateRef = derivedParsed.outcome.ref;

      // 2. Validate candidate by readable name.
      const valRes = await manage.handler(
        {
          op: "validate",
          payload: {
            ref: "work_twice",
            mutationId: "m-val-1",
            expectedRevision: 1,
          },
        },
        toolCtx
      );
      assert.equal(valRes.status, "completed", valRes.content);
      const valParsed = JSON.parse(valRes.content) as {
        readonly recorded: boolean;
        readonly status: string;
      };
      assert.equal(valParsed.recorded, true, valRes.content);
      assert.equal(valParsed.status, "passed", valRes.content);

      // 3. Execute live trial of the validated candidate via L4.
      const resolved = await layer.resolver.resolve(
        candidateRef,
        { value: "hi" },
        {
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
        }
      );
      assert.equal(resolved.status, "resolved");
      const l4 = createSkillExecutionRuntime({ store: materialStore, clock: () => 2_000 });
      const execId = "exec_trial_work_twice";
      const terminal = new Promise<void>((resolve) => {
        const unsub = l4.subscribe((event) => {
          if (
            event.executionId === execId &&
            (event.type === "completed" ||
              event.type === "failed" ||
              event.type === "cancelled")
          ) {
            unsub();
            resolve();
          }
        });
      });
      const material = createExecutionMaterial({
        materialRef: "mat_trial_work_twice",
        sessionId: "ses_derived_e2e",
        origin: {
          sessionId: "ses_derived_e2e",
          turnId: "turn_1",
          runId: "run_1",
          toolCallId: "tc_trial",
        },
        binding: { portId: "p1", scopeId: "s1" },
        description: resolved.description,
        environment: {
          adapterId: "test-adapter",
          gameVersion: { scheme: "test.semver", value: "1.0.0" },
          environmentRevision: "env-1",
        },
        clock: () => 2_000,
      });
      await materialStore.create(material);
      await l4.start({
        executionId: execId,
        materialRef: material.materialRef,
        adapter: {
          binding: { portId: "p1", scopeId: "s1" },
          async getEnvironment() {
            return {
              adapterId: "test-adapter",
              gameVersion: { scheme: "test.semver", value: "1.0.0" },
              environmentRevision: "env-1",
            };
          },
          async getBaseImplementation(identity) {
            let opSeq = 0;
            return {
              identity,
              async invoke(request) {
                opSeq += 1;
                return {
                  operationId: `op_${opSeq}`,
                  status: "completed",
                  output: { value: `${String((request.inputs as { value?: string }).value)}!` },
                  observedAt: 2_000,
                  evidence: [{ ref: `ev:work:${opSeq}`, kind: "test", summary: "worked", observedAt: 2_000 }],
                  consumedEffects: [],
                  effectsKnown: true,
                  summary: "worked",
                };
              },
            };
          },
        },
        grantAuthority: {
          async check() {
            return {
              allowed: true as const,
              grantRef: "grant-1",
              allowedNamespaces: ["test"],
            };
          },
        },
      });
      await terminal;
      await l4.shutdown();

      // 4. Record observed trial evidence by readable name.
      const trialRes = await manage.handler(
        {
          op: "record_trial",
          payload: {
            ref: "work_twice",
            executionId: execId,
            mutationId: "m-trial-1",
            expectedRevision: 2,
          },
        },
        toolCtx
      );
      assert.equal(trialRes.status, "completed", trialRes.content);
      const trialParsed = JSON.parse(trialRes.content) as {
        readonly recorded: boolean;
        readonly outcome: string;
      };
      assert.equal(trialParsed.recorded, true);
      assert.equal(trialParsed.outcome, "observed");

      // 5. Publish active release — proves lockedClosureValidator passes for derived closure!
      const pubRes = await manage.handler(
        {
          op: "publish",
          payload: {
            ref: "work_twice",
            mutationId: "m-pub-1",
            expectedRevision: 3,
          },
        },
        toolCtx
      );
      assert.equal(pubRes.status, "completed", pubRes.content);

      // 6. Verify published derived skill is now discoverable as an active release.
      const page = await layer.discovery.list({ limit: 10 });
      assert.ok(
        page.items.some(
          (item) =>
            item.ref.skillId === "work_twice" && item.release?.status === "active"
        ),
        "published derived skill must be discoverable as active release"
      );

      // 7. Revising an active Skill creates an open candidate alongside the active
      // release, notifies onSkillRefMutated, and causes readable-name resolution
      // to fail closed as ambiguous while exact SkillRef still succeeds.
      const countBeforeRevise = mutatedRefs.length;
      const v2Revise = await manage.handler(
        {
          op: "revise",
          payload: {
            namespace: "test",
            skillId: "work_twice",
            candidateRevision: 1,
            mutationId: "m-revise-2",
            expectedRevision: 4,
            changeSummary: "Revise to v1.1.0 alongside active v1.0.0",
            definition: {
              kind: "derived",
              namespace: "test",
              skillId: "work_twice",
              version: "1.1.0",
              description: "Run work once with updated literal.",
              execution: {
                type: "derived",
                artifact: {
                  id: "work_twice",
                  version: "1.1.0",
                  content: {
                    format: "ludens.skill-ir",
                    schemaVersion: 1,
                    root: {
                      type: "sequence",
                      steps: [
                        {
                          type: "call",
                          callId: "s1",
                          target: "work",
                          inputs: { value: { type: "literal", value: "v2" } },
                        },
                      ],
                    },
                    outputs: {
                      skill: { type: "literal", value: "work_twice" },
                      finalValue: { type: "ref", source: "call", callId: "s1", path: ["value"] },
                    },
                  },
                },
              },
            },
          },
        },
        toolCtx
      );
      assert.equal(v2Revise.status, "completed", v2Revise.content);
      assert.equal(mutatedRefs.length, countBeforeRevise + 1);
      const v2Ref = (
        JSON.parse(v2Revise.content) as {
          readonly outcome: {
            readonly ref: {
              readonly namespace: string;
              readonly skillId: string;
              readonly version: string;
              readonly contentHash: string;
            };
          };
        }
      ).outcome.ref;

      const ambiguousValidate = await manage.handler(
        {
          op: "validate",
          payload: {
            ref: "work_twice",
            mutationId: "m-val-ambig",
            expectedRevision: 5,
          },
        },
        toolCtx
      );
      assert.equal(ambiguousValidate.status, "failed");
      assert.match(ambiguousValidate.content, /ambiguous/i);

      const exactValidate = await manage.handler(
        {
          op: "validate",
          payload: {
            ref: v2Ref,
            mutationId: "m-val-v2",
            expectedRevision: 5,
          },
        },
        toolCtx
      );
      assert.equal(exactValidate.status, "completed", exactValidate.content);
      const exactValParsed = JSON.parse(exactValidate.content) as {
        readonly status: string;
      };
      assert.equal(exactValParsed.status, "passed", exactValidate.content);
    } finally {
      await registry.close();
    }
  });
});
