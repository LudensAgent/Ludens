import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { describeSignature } from "@ludensagent/capabilities/validation/schema-description";
import { validateJsDocument } from "@ludensagent/capabilities/js/validator";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import { encodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import type { SkillDefinitionInput } from "@ludensagent/capabilities/registry";
import { createSkillRegistry } from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import {
  createDeploymentLockedClosureValidator,
  createSkillLayer,
  createSkillToolPackage,
} from "@ludensagent/composition/skills";
import {
  createExecutionMaterial,
  createInMemoryExecutionMaterialStore,
  createSkillExecutionRuntime,
} from "@ludensagent/execution";
import {
  createResourceService,
  DEFAULT_RESOURCE_QUERY_LIMITS,
} from "@ludensagent/core/extensions";
import { SKILL_MANAGE_TOOL_NAME } from "@ludensagent/core/skill-management/tools.ts";
import { DEFAULT_AUTHOR_THINKING_GUIDANCE } from "@ludensagent/core/skill-management";
import type { ModelRequest } from "@ludensagent/core/protocol";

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

  it("guides readable Skill names, parallel reads, and ordered sequences", () => {
    const pkg = createSkillToolPackage();
    const guide = pkg.manifest.quickGuide ?? "";
    assert.match(guide, /readable skill name from capability__list/);
    assert.match(guide, /at most one mutating skill__execute or skill__sequence call per turn/i);
    assert.match(guide, /independent read-only skill__execute calls in parallel in one turn/i);
    assert.match(guide, /skill__sequence runs 1 to 16 ordered steps/i);
    assert.ok(
      pkg.documents.some((doc) => doc.id === "skill-authoring-guide"),
      "skill-access must expose on-demand skill-authoring-guide document"
    );
    const guideText = pkg.documents.find((doc) => doc.id === "skill-authoring-guide")!.sections[0].content;
    const example = JSON.parse(guideText.split("\n").find((line) => line.startsWith('{"format":"ludens.skill-js"'))!);
    const { namespace, skillId, version, contentHash } = withContentHash(definition());
    const read = { namespace, skillId, version, contentHash };
    const contract = { ref: CONTRACTS[0].ref, input: { type: "object", fields: {} },
      output: { type: "object", fields: { values: { type: "array", items: { type: "number" } } } } } as const;
    validateJsDocument({
      document: { ...example, dependencies: { read } }, input: example.inputSchema, output: example.outputSchema,
      dependencyRefs: [read], callContracts: new Map([[skillRefKey(read), { input: contract, output: contract }]]),
    });

    const disabledPkg = createSkillToolPackage({ skillDerivationEnabled: false });
    assert.ok(!disabledPkg.manifest.toolNames.includes("skill__manage"));
    assert.ok(!disabledPkg.manifest.toolNames.includes("skill__author"));
    assert.ok(disabledPkg.manifest.toolNames.includes("skill__execute"));
    assert.ok(disabledPkg.manifest.toolNames.includes("skill__sequence"));
    assert.ok(!disabledPkg.documents.some((doc) => doc.id === "skill-authoring-guide"));
    assert.doesNotMatch(disabledPkg.manifest.quickGuide ?? "", /skill__manage|skill__author|skill-authoring-guide/);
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
      const workBinding = {
        implementationId: "test.work.impl",
        implementationVersion: "1",
        bindingKey: "test/base/work",
      };
      await registry.registerBase(
        {
          definition: base,
          providerRegistrationRevision: "1",
          contract: { id: "test.exec", version: "1" },
          implementation: workBinding,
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
        executionBindings: [workBinding],
        onSkillRefMutated: (ref) => mutatedRefs.push(ref),
        allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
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
      const baseInspect = await manage.handler({ op: "inspect", payload: { ref: "work" } }, toolCtx);
      assert.deepEqual(JSON.parse(baseInspect.content).verify.outputKeys, ["value"]);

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
      const service = createResourceService({
        access: { sessionId: toolCtx.sessionId, principalKey: "agent" },
        view: () => ({
          generation: 1, providers: [layer.capabilityProvider],
          info: { generation: 1, sessionId: toolCtx.sessionId, providerIds: [layer.capabilityProvider.id], toolNames: [], catalogRevision: "1" },
        }),
      });
      const list = (query?: string) => service.listCapabilities({ limit: 10, query }, service.createCallContext());
      assert.ok(!(await list()).items.some((item) => item.name === "work_twice"));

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
      for (const query of [undefined, "work_twice"]) {
        const item = (await list(query)).items.find((entry) => entry.name === "work_twice");
        assert.deepEqual(item?.skillRef, candidateRef, String(query));
        assert.equal(item.availability, "available", String(query));
        assert.match(item.description, /candidate.*untried.*skill__execute.*promote_after_trial/i);
      }

      // 3. Execute live trial of the validated candidate via L4.
      const resolved = await layer.resolver.resolve(
        candidateRef,
        { value: "hi" },
        {
          actualGameVersion: { scheme: "test.semver", value: "1.0.0" },
          environmentRevision: "env-1",
          allowedNamespaces: ["test"],
          bindings: [{ ...workBinding, available: true }],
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
      assert.match((await list("work_twice")).items[0].description, /candidate \/ trial recorded/);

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
      assert.doesNotMatch((await list("work_twice")).items[0].description, /\[candidate/);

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

      // Versioned and content-hashed readable names disambiguate active release vs open candidate.
      for (const [label, versionedRef, expectedVersion, expectedHash] of [
        ["qualified@version candidate", `test/work_twice@1.1.0`, "1.1.0", v2Ref.contentHash],
        ["short@version candidate", `work_twice@1.1.0`, "1.1.0", v2Ref.contentHash],
        ["qualified@version#hash candidate", `test/work_twice@1.1.0#${v2Ref.contentHash}`, "1.1.0", v2Ref.contentHash],
        ["qualified@version active release", `test/work_twice@1.0.0`, "1.0.0", undefined],
      ] as const) {
        const inspectRes = await manage.handler(
          { op: "inspect", payload: { ref: versionedRef } },
          toolCtx
        );
        assert.equal(inspectRes.status, "completed", `${label}: ${inspectRes.content}`);
        const inspected = JSON.parse(inspectRes.content) as {
          readonly ref: { readonly version: string; readonly contentHash: string };
        };
        assert.equal(inspected.ref.version, expectedVersion, label);
        if (expectedHash !== undefined) {
          assert.equal(inspected.ref.contentHash, expectedHash, label);
        }
      }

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

  it("supports parameterized foreach derived skills with inline inputSchema and omitted mutationId/expectedRevision", async () => {
    const materialStore = createInMemoryExecutionMaterialStore();
    let registryRef: ReturnType<typeof createSkillRegistry> | null = null;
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
          mutationId: "m-base-param",
          expectedRevision: 0,
        },
        PROVIDER
      );
      const layer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore,
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        allowedDerivedFormats: ["ludens.skill-js", "ludens.skill-ir"],
        clock: () => 2_000,
      });
      const manage = layer.managementTools[0]!;
      const toolCtx = {
        sessionId: "ses_param_e2e",
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "tc_1",
        signal: new AbortController().signal,
      };

      const js = {
        format: "ludens.skill-js", schemaVersion: 1,
        dependencies: { work: "work", duplicate: "work" },
        limits: { maxCalls: 2 },
        code: "await api.call('work', {value:inputs.value}); return {value:inputs.value};",
        outputSchema: { type: "object", fields: { value: { type: "string" }, note: { type: "string" } }, optional: ["note"] },
        verify: "return {ok:output.value === inputs.value};",
      };
      for (const [op, version, content] of [
        ["derive", "1.0.0", js], ["revise", "1.0.1", JSON.stringify(js)],
      ] as const) {
        const response = await manage.handler({ op, payload: {
          changeSummary: op,
          definition: {
            kind: "derived", skillId: "parameterized_js", version, description: "Return the requested value.",
            inputSchema: { type: "object", fields: { value: { type: "string" } } },
            execution: { type: "derived", artifact: { id: "parameterized_js", version, content } },
          },
        } }, toolCtx);
        assert.equal(response.status, "completed", response.content);
        const { ref } = JSON.parse(response.content).outcome;
        const inspect = await manage.handler({ op: "inspect", payload: { ref } }, toolCtx);
        const details = JSON.parse(inspect.content);
        assert.equal(details.format, "ludens.skill-js", op);
        assert.equal(details.hasVerify, true, op);
        assert.match(details.inputSignature, /value: string/, op);
        const view = await registry.getExact(ref, layer.readerContext);
        assert.equal(view.definition.dependencyRefs.length, 1, op);
        assert.deepEqual(view.definition.lineage, { relation: "derived-from", sources: view.definition.dependencyRefs });
        const validated = await manage.handler({ op: "validate", payload: { ref } }, toolCtx);
        assert.equal(JSON.parse(validated.content).status, "passed", validated.content);
      }

      // 1) Derive parameterized foreach skill omitting mutationId & expectedRevision.
      const deriveRes = await manage.handler(
        {
          op: "derive",
          payload: {
            changeSummary: "Batch work over caller-supplied entries",
            definition: {
              kind: "derived",
              namespace: "test",
              skillId: "work_batch",
              version: "1.0.0",
              description: "Run work once per entry in entries.",
              inputSchema: {
                type: "object",
                fields: {
                  entries: {
                    type: "array",
                    maxItems: 8,
                    items: {
                      type: "object",
                      fields: { value: { type: "string" } },
                    },
                  },
                },
              },
              execution: {
                type: "derived",
                artifact: {
                  id: "work_batch",
                  version: "1.0.0",
                  content: {
                    format: "ludens.skill-ir",
                    schemaVersion: 1,
                    root: {
                      type: "foreach",
                      over: { type: "ref", source: "input", path: ["entries"] },
                      itemAs: "entry",
                      maxItems: 8,
                      body: {
                        type: "call",
                        callId: "step_work",
                        target: "work",
                        inputs: {
                          value: { type: "ref", source: "item", path: ["value"] },
                        },
                      },
                    },
                    outputs: {
                      skill: { type: "literal", value: "work_batch" },
                    },
                  },
                },
              },
            },
          },
        },
        toolCtx
      );
      assert.equal(deriveRes.status, "completed", deriveRes.content);
      const derivedRef = (
        JSON.parse(deriveRes.content) as {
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

      // 2) Validate omitting mutationId & expectedRevision.
      const valRes = await manage.handler(
        { op: "validate", payload: { ref: "work_batch" } },
        toolCtx
      );
      assert.equal(valRes.status, "completed", valRes.content);
      assert.equal(
        (JSON.parse(valRes.content) as { readonly status: string }).status,
        "passed",
        valRes.content
      );

      // 3) Invalid caller input is rejected against inline inputSchema.
      const env = {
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
        authorization: { grantRef: "grant-1", allowedNamespaces: ["test"] },
        budget: {
          budgetRef: "b",
          maxClosureNodes: 8,
          maxDepth: 4,
          maxCalls: 8,
          maxLoopIterations: 8,
        },
      };
      const badResolved = await layer.resolver.resolve(
        derivedRef,
        { entries: [{ value: 123 }] },
        env
      );
      assert.equal(badResolved.status, "invalid");
      assert.equal(badResolved.code, "contract_mismatch");

      // 4) Valid caller input resolves and executes foreach body twice.
      const resolved = await layer.resolver.resolve(
        derivedRef,
        { entries: [{ value: "alpha" }, { value: "beta" }] },
        env
      );
      assert.equal(resolved.status, "resolved");
      const seenValues: string[] = [];
      const l4 = createSkillExecutionRuntime({ store: materialStore, clock: () => 2_000 });
      const execId = "exec_trial_work_batch";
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
        materialRef: "mat_trial_work_batch",
        sessionId: "ses_param_e2e",
        origin: {
          sessionId: "ses_param_e2e",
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
                const val = String((request.inputs as { value?: string }).value);
                seenValues.push(val);
                return {
                  operationId: `op_batch_${opSeq}`,
                  status: "completed",
                  output: { value: `${val}!` },
                  observedAt: 2_000,
                  evidence: [
                    {
                      ref: `ev:batch:${opSeq}`,
                      kind: "test",
                      summary: "worked",
                      observedAt: 2_000,
                    },
                  ],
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
      assert.deepEqual(seenValues, ["alpha", "beta"]);

      // 5) Record trial & publish omitting mutationId & expectedRevision.
      const trialRes = await manage.handler(
        { op: "record_trial", payload: { ref: "work_batch", executionId: execId } },
        toolCtx
      );
      assert.equal(trialRes.status, "completed", trialRes.content);
      const trialParsed = JSON.parse(trialRes.content) as {
        readonly recorded: boolean;
        readonly outcome: string;
      };
      assert.equal(trialParsed.recorded, true);
      assert.equal(trialParsed.outcome, "observed");

      const jsCandidate = await manage.handler({ op: "inspect", payload: { ref: "parameterized_js" } }, toolCtx);
      const jsRef = JSON.parse(jsCandidate.content).ref;
      const discovered = await layer.discovery.read(jsRef);
      assert.ok(discovered?.inlineInputSchema);
      assert.equal(describeSignature(discovered.inlineInputSchema), "value: string");
      const jsResolution = await layer.resolver.resolve(jsRef, { value: "alpha" }, {
        ...env, budget: { ...env.budget, maxDepth: 24 },
      });
      assert.equal(jsResolution.status, "resolved", JSON.stringify(jsResolution));
      const settled = await materialStore.findByExecutionId(execId);
      assert.ok(settled);
      for (const [label, checks, output, expected] of [
        ["passed", [true], { value: "alpha" }, "observed"],
        ["failed", [true, false], { value: "alpha" }, "failed"],
        ["absent", [], { value: "alpha" }, "inconclusive"],
        ["invalid_output", [true], { value: 42 }, "failed"],
      ] as const) {
        const executionId = `exec_js_${label}`;
        const materialRef = `material_js_${label}`;
        const description = jsResolution.description;
        const report = {
          ...settled.report, executionId, materialRef, output, root: jsRef,
          descriptionFingerprint: description.fingerprint,
          domainValidations: checks.map((valid) => ({ valid, summary: label, evidence: [
            { kind: "skill_js_verify", ref: `js-verify:${executionId}:root`, observedAt: 2000 },
          ] })),
        };
        await materialStore.create({ ...settled, executionId, materialRef, version: 0,
          description, descriptionFingerprint: description.fingerprint, report });
        const result = await manage.handler({ op: "record_trial", payload: { ref: jsRef, executionId } }, toolCtx);
        assert.equal(result.status, "completed", result.content);
        assert.equal(JSON.parse(result.content).outcome, expected, label);
      }
      for (const [status, outcome] of [["failed", "failed"], ["unknown", "inconclusive"]] as const) {
        const executionId = `exec_${status}`;
        const materialRef = `material_${status}`;
        const copy = { ...settled, executionId, materialRef, version: 0,
          report: { ...settled.report, executionId, materialRef, status } };
        await materialStore.create(copy);
        const refused = await manage.handler({ op: "promote_after_trial", payload: { ref: derivedRef, executionId } }, toolCtx);
        assert.equal(refused.status, "completed", refused.content);
        const result = JSON.parse(refused.content);
        assert.deepEqual([result.promoted, result.reason, result.trial.outcome], [false, "trial_not_observed", outcome]);
      }
      const promoted = await manage.handler({ op: "promote_after_trial", payload: { ref: derivedRef, executionId: execId } }, toolCtx);
      assert.equal(promoted.status, "completed", promoted.content);
      const promotion = JSON.parse(promoted.content);
      assert.equal(promotion.promoted, true);
      const released = await registry.getExact(derivedRef, layer.readerContext);
      const release = released.releases.find((item) => item.releaseId === promotion.publish.recordIds[0]);
      assert.ok(release);
      assert.ok(release.trialRecordIds.includes(promotion.trial.recordId));
      assert.ok(release.validationRecordIds.length > 0);

      // 6) Discovery & capabilityProvider project the inline inputSchema signature & inputContract section.
      const service = createResourceService({
        access: { sessionId: "ses_param_e2e", principalKey: "agent-1" },
        view: () => ({
          generation: 1,
          providers: [layer.capabilityProvider],
          info: {
            generation: 1,
            sessionId: "ses_param_e2e",
            providerIds: [layer.capabilityProvider.id],
            toolNames: [],
            catalogRevision: "2",
          },
        }),
      });
      const call = service.createCallContext();
      const listed = await service.listCapabilities({ limit: 10 }, call);
      const batchItem = listed.items.find((entry) => entry.name === "work_batch");
      assert.ok(batchItem !== undefined);
      assert.match(batchItem.signature ?? "", /work_batch\(entries:/);
      const read = await service.read(
        {
          ref: {
            providerId: layer.capabilityProvider.id,
            documentId: encodeSkillDocumentId(derivedRef),
            version: derivedRef.version,
            contentHash: derivedRef.contentHash,
            section: "inputContract",
          },
          mode: "exact",
        },
        call
      );
      assert.ok(read !== null);
      assert.match(read.entry.content, /entries/);

      // 7) Negative: non-object inline inputSchema is rejected fail-closed at derive time.
      const badDerive = await manage.handler(
        {
          op: "derive",
          payload: {
            changeSummary: "Bad non-object input schema",
            definition: {
              kind: "derived",
              namespace: "test",
              skillId: "work_bad_schema",
              version: "1.0.0",
              description: "Invalid schema test.",
              inputSchema: { type: "string" },
              execution: {
                type: "derived",
                artifact: {
                  id: "work_bad_schema",
                  version: "1.0.0",
                  content: {
                    format: "ludens.skill-ir",
                    schemaVersion: 1,
                    root: {
                      type: "call",
                      callId: "s1",
                      target: "work",
                      inputs: { value: { type: "literal", value: "ok" } },
                    },
                    outputs: { skill: { type: "literal", value: "work_bad_schema" } },
                  },
                },
              },
            },
          },
        },
        toolCtx
      );
      assert.equal(badDerive.status, "failed", badDerive.content);
      assert.match(badDerive.content, /schema-1 Skill IR/i);
      assert.match(badDerive.content, /ir\.inputSchema\.type/);

      // 8) Authoring guide documents schema-1 JS authoring and directs reflexes to reflex__design.
      const pkg = createSkillToolPackage();
      const guideDoc = pkg.documents.find((doc) => doc.id === "skill-authoring-guide");
      const guideText = guideDoc?.sections.map((s) => s.content).join("\n") ?? "";
      for (const token of ["ludens.skill-js", "api.call", "inputSchema", "outputSchema", "verify", "reflex__design"]) {
        assert.ok(guideText.includes(token), `skill-authoring-guide must document ${token}`);
      }
    } finally {
      await registry.close();
    }
  });

  it("conversationally authors a revision from deduplicated open candidate heads and authoritative contracts", async () => {
    const { registry } = await createLayer();
    const materialStore = createInMemoryExecutionMaterialStore();
    try {
      const seenUserPrompts: string[] = [];
      const seenRequests: ModelRequest[] = [];
      const layer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore,
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        authoringSubagent: {
          model: {
            id: "fake-author",
            async generate(request) {
              seenRequests.push(request);
              const usr = request.messages.find((m) => m.role === "user");
              seenUserPrompts.push(String(usr?.content ?? ""));
              return {
                finishReason: "stop",
                content: JSON.stringify({
                  skillId: "work_revised",
                  description: "Compose work for the revised candidate.",
                  changeSummary: "Compose work for the revised candidate",
                  inputSchema: {
                    type: "object",
                    fields: { label: { type: "string" }, note: { type: "string" } },
                    optional: ["note"],
                  },
                  outputSchema: {
                    type: "object",
                    fields: { skill: { type: "string" } },
                  },
                  dependencies: { work: "work" },
                  code: "await api.call('work', {value:inputs.label}); return {skill:'work_revised'};",
                }),
                metadata: { providerId: "fake-author", model: request.model },
              };
            },
          },
          modelName: "fake-author",
          principalKey: "agent-1",
        },
      });
      const manage = layer.managementTools.find((t) => t.name === "skill__manage")!;
      const authorTool = layer.skillAuthor!.tool;
      const toolCtx = {
        sessionId: "ses_author_dedup",
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "tc_1",
        signal: new AbortController().signal,
      };
      const candidateDef = (version: string, literal: string) => ({
        kind: "derived",
        namespace: "test",
        skillId: "work_revised",
        version,
        description: `Work revised ${version}.`,
        execution: {
          type: "derived",
          artifact: {
            id: "work_revised",
            version,
            content: version === "1.0.1" ? {
              format: "ludens.skill-js", schemaVersion: 1,
              inputSchema: { type: "object", fields: { label: { type: "string" }, note: { type: "string" } }, optional: ["note"] },
              dependencies: { work: "work" },
              code: "await api.call('work', {value:inputs.label}); return {skill:'work_revised'};",
            } : {
              format: "ludens.skill-js",
              schemaVersion: 1,
              inputSchema: {
                type: "object",
                fields: { label: { type: "string" } },
              },
              dependencies: { work: "work" },
              code: `await api.call('work', {value:${JSON.stringify(literal)}}); return {skill:'work_revised'};`,
            },
          },
        },
      });
      // Derive rev 1 (1.0.0), then revise to rev 2 (1.0.1) and validate rev 2.
      const d1 = await manage.handler(
        { op: "derive", payload: { changeSummary: "v1", definition: candidateDef("1.0.0", "a") } },
        toolCtx
      );
      assert.equal(d1.status, "completed", d1.content);
      const r2 = await manage.handler(
        { op: "revise", payload: { changeSummary: "v2", definition: candidateDef("1.0.1", "b") } },
        toolCtx
      );
      assert.equal(r2.status, "completed", r2.content);
      const v2 = await manage.handler(
        { op: "validate", payload: { ref: "work_revised" } },
        toolCtx
      );
      assert.equal(v2.status, "completed", v2.content);

      const startRes = await authorTool.handler(
        {
          mode: "revise",
          intent: "Compose work into the existing work_revised candidate",
          targetSkills: ["work", "work_revised"],
          desiredSkillId: "work_revised",
        },
        toolCtx
      );
      assert.equal(startRes.status, "completed", startRes.content);
      const { jobId } = JSON.parse(startRes.content) as { jobId: string };
      for (let i = 0; i < 40; i += 1) {
        const job = layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
        if (job !== undefined && job.status !== "running") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const completed = layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
      assert.equal(completed?.status, "completed", completed?.errorMessage);
      assert.equal(completed?.validationStatus, "passed");
      assert.equal(completed?.candidateRef?.version, "1.0.2");
      assert.equal(completed?.inputHint, "work_revised(label: string, note?: string)");
      assert.deepEqual(completed?.requiredInputKeys, ["label"]);
      assert.match(
        completed?.trialSuggestion ?? "",
        /^skill__execute\(\{ skill: "test\/work_revised@1\.0\.2#sha256:[0-9a-f]+", inputs: trialInputs \}\) → skill__manage\(\{ op: "promote_after_trial", payload: \{ executionId \} \}\) Supply trialInputs/
      );
      await layer.skillAuthor!.dispose();

      // Conversational mode: one flat JSON answer, no tool schema.
      assert.equal(seenRequests.length, 1, "a passing first draft needs exactly one model call");
      assert.deepEqual(seenRequests[0]?.tools, []);
      assert.deepEqual(
        seenRequests[0]?.messages.map((message) => message.role),
        ["system", "user"]
      );
      const prompt = seenUserPrompts[0] ?? "";
      assert.ok(prompt.includes(DEFAULT_AUTHOR_THINKING_GUIDANCE));
      // Pre-fetched authoritative contracts for the active base Skill.
      assert.match(prompt, /test\/work@1\.0\.0 \(readOnly: false\)/);
      assert.match(prompt, /inputContractRef: test\.input@1/);
      assert.match(prompt, /outputContractRef: test\.output@1/);
      assert.match(
        prompt,
        /inputSchema: \{"type":"object","fields":\{"value":\{"type":"string"\}\}\}/
      );
      assert.match(
        prompt,
        /outputSchema: \{"type":"object","fields":\{"value":\{"type":"string"\}\}\}/
      );
      // The open candidate head is pre-fetched with its existing derived code.
      assert.match(prompt, /test\/work_revised@1\.0\.1 \(readOnly: false\)/);
      assert.match(prompt, /existingCode \(line-numbered\):/);
      assert.match(prompt, /api\.call\('work', \{value:inputs\.label\}\)/);
      // The deduplicated open-candidate list keeps only the current head.
      assert.match(
        prompt,
        /test\/work_revised@1\.0\.1 \(rev 2, validation=passed, inputs: label: string, note\?: string\)/
      );
      assert.doesNotMatch(prompt, /work_revised@1\.0\.0/, "superseded rev 1 must be excluded from prompt");
    } finally {
      await registry.close();
    }
  });

  it("conversationally derives from pre-fetched contracts, catalog read-only facts, and a clean refusal", async () => {
    const { registry } = await createLayer();
    const materialStore = createInMemoryExecutionMaterialStore();
    try {
      const observeDefinition = {
        ...definition(),
        skillId: "observe",
        description: "Observe the current test world.",
      };
      await registry.registerBase(
        {
          definition: observeDefinition,
          providerRegistrationRevision: "1",
          contract: { id: "test.exec", version: "1" },
          implementation: {
            implementationId: "test.observe.impl",
            implementationVersion: "1",
            bindingKey: "test/base/observe",
          },
          mutationId: "m-observe",
          expectedRevision: 0,
        },
        PROVIDER
      );
      const seenRequests: ModelRequest[] = [];
      let refusal = false;
      const layer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore,
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        executionBindings: [
          {
            implementationId: "test.work.impl",
            implementationVersion: "1",
            bindingKey: "test/base/work",
            readOnly: false,
          },
          {
            implementationId: "test.observe.impl",
            implementationVersion: "1",
            bindingKey: "test/base/observe",
            readOnly: true,
          },
        ],
        authoringSubagent: {
          model: {
            id: "fake-author",
            async generate(request) {
              seenRequests.push(request);
              return {
                finishReason: "stop",
                content: JSON.stringify(
                  refusal
                    ? {
                        status: "cannot_complete",
                        summary: "A thin wrapper adds no reliability.",
                        limitations: "Single-base wrapper only.",
                      }
                    : {
                        skillId: "composed_observe",
                        description: "Compose work into one reusable step.",
                        changeSummary: "Compose work",
                        inputSchema: {
                          type: "object",
                          fields: { value: { type: "string" } },
                        },
                        outputSchema: {
                          type: "object",
                          fields: { skill: { type: "string" } },
                        },
                        dependencies: { work: "work" },
                        code: "await api.call('work', {value:inputs.value}); return {skill:'composed_observe'};",
                      }
                ),
                metadata: { providerId: "fake-author", model: request.model },
              };
            },
          },
          modelName: "fake-author",
          principalKey: "agent-1",
        },
      });
      const authorTool = layer.skillAuthor!.tool;
      const toolCtx = {
        sessionId: "ses_author_fresh",
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "tc_1",
        signal: new AbortController().signal,
      };
      const runJob = async (args: Record<string, unknown>) => {
        const startRes = await authorTool.handler(args, toolCtx);
        assert.equal(startRes.status, "completed", startRes.content);
        const { jobId } = JSON.parse(startRes.content) as { jobId: string };
        for (let i = 0; i < 40; i += 1) {
          const job = layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
          if (job !== undefined && job.status !== "running") return job;
          await new Promise((r) => setTimeout(r, 15));
        }
        return layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
      };

      const derived = await runJob({
        mode: "derive",
        intent: "Compose work into one reusable step",
        targetSkills: ["work"],
        desiredSkillId: "composed_observe",
      });
      assert.equal(derived?.status, "completed", derived?.errorMessage);
      assert.equal(derived?.validationStatus, "passed");
      assert.equal(derived?.candidateRef?.version, "1.0.0");
      assert.equal(derived?.inputHint, "composed_observe(value: string)");

      assert.equal(seenRequests.length, 1);
      assert.deepEqual(seenRequests[0]?.tools, []);
      const prompt = String(
        seenRequests[0]?.messages.find((message) => message.role === "user")?.content ?? ""
      );
      // Authoritative base contract schemas from CONTRACTS, not model text.
      assert.match(prompt, /inputContractRef: test\.input@1/);
      assert.match(prompt, /outputContractRef: test\.output@1/);
      assert.match(
        prompt,
        /inputSchema: \{"type":"object","fields":\{"value":\{"type":"string"\}\}\}/
      );
      assert.match(
        prompt,
        /outputSchema: \{"type":"object","fields":\{"value":\{"type":"string"\}\}\}/
      );
      // Catalog summary carries the adapter-declared read-only fact.
      assert.match(prompt, /- observe \(read-only\): Observe the current test world\./);

      refusal = true;
      const refused = await runJob({
        mode: "derive",
        intent: "Author a thin single-base wrapper",
        targetSkills: ["work"],
        desiredSkillId: "thin_wrapper",
      });
      assert.equal(refused?.status, "failed");
      assert.equal(refused?.errorCode, "cannot_complete");
      assert.equal(refused?.errorMessage, "Single-base wrapper only.");
      assert.equal(refused?.candidateRef, undefined);
      assert.deepEqual(seenRequests[1]?.tools, []);
      await layer.skillAuthor!.dispose();
    } finally {
      await registry.close();
    }
  });

  it("honors conversational thinking and repair guidance overrides", async () => {
    const { registry } = await createLayer();
    const materialStore = createInMemoryExecutionMaterialStore();
    try {
      const seenRequests: ModelRequest[] = [];
      const layer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore,
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        authoringSubagent: {
          model: {
            id: "fake-author",
            async generate(request) {
              seenRequests.push(request);
              const valid = {
                skillId: "composed_after_repair",
                description: "Compose work after a repaired draft.",
                changeSummary: "Compose work after repair",
                inputSchema: {
                  type: "object",
                  fields: { value: { type: "string" } },
                },
                outputSchema: {
                  type: "object",
                  fields: { skill: { type: "string" } },
                },
                dependencies: { work: "work" },
                code: "await api.call('work', {value:inputs.value}); return {skill:'composed_after_repair'};",
              };
              return {
                finishReason: "stop",
                content: seenRequests.length === 1 ? "not json" : JSON.stringify(valid),
                metadata: { providerId: "fake-author", model: request.model },
              };
            },
          },
          modelName: "fake-author",
          principalKey: "agent-1",
          thinkingGuidance: "",
          repairThinkingGuidance: "CUSTOM REPAIR THINKING",
          maxConversationalAttempts: 2,
        },
      });
      const toolCtx = {
        sessionId: "ses_author_guidance",
        turnId: "turn_1",
        runId: "run_1",
        toolCallId: "tc_1",
        signal: new AbortController().signal,
      };
      const startRes = await layer.skillAuthor!.tool.handler(
        {
          mode: "derive",
          intent: "Compose work into a repaired step",
          targetSkills: ["work"],
          desiredSkillId: "composed_after_repair",
        },
        toolCtx
      );
      assert.equal(startRes.status, "completed", startRes.content);
      const { jobId } = JSON.parse(startRes.content) as { jobId: string };
      for (let i = 0; i < 40; i += 1) {
        const job = layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
        if (job !== undefined && job.status !== "running") break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const completed = layer.skillAuthor!.readJobs(toolCtx.sessionId).find((j) => j.jobId === jobId);
      assert.equal(completed?.status, "completed", completed?.errorMessage);
      assert.equal(seenRequests.length, 2);
      const brief = String(
        seenRequests[0]?.messages.find((message) => message.role === "user")?.content ?? ""
      );
      assert.ok(!brief.includes(DEFAULT_AUTHOR_THINKING_GUIDANCE));
      assert.ok(!brief.includes("Thinking budget"));
      const repair = seenRequests[1]?.messages
        .filter((message) => message.role === "user")
        .at(-1);
      assert.match(String(repair?.content ?? ""), /CUSTOM REPAIR THINKING/);
      await layer.skillAuthor!.dispose();
    } finally {
      await registry.close();
    }
  });

  it("enforces session closure static budget during validation and hides stale over-budget candidates from discovery (INC-047)", async () => {
    const registry = createSkillRegistry({
      store: createMemoryRegistryStore(),
    });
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
          mutationId: "m-base-budget",
          expectedRevision: 0,
        },
        PROVIDER,
      );
      const sessionBudget = {
        budgetRef: "test-session",
        maxClosureNodes: 32,
        maxDepth: 32,
        maxCalls: 64,
        maxLoopIterations: 16,
      } as const;
      const toolCtx = {
        sessionId: "ses_budget",
        runId: "run_budget",
        turnId: "turn_budget",
        toolCallId: "tc_budget",
        signal: new AbortController().signal,
      };
      const capCtx = {
        access: { sessionId: "ses_budget", principalKey: "agent" },
        signal: new AbortController().signal,
        requestId: "req_budget",
        generation: 0,
        limits: DEFAULT_RESOURCE_QUERY_LIMITS,
      };

      const makeJsDef = (
        skillId: string,
        version: string,
        dependencies: Record<string, string>,
        maxCalls: number,
        code: string,
      ) => ({
        kind: "derived" as const,
        namespace: "test",
        skillId,
        version,
        description: `Derived ${skillId}`,
        execution: {
          type: "derived" as const,
          artifact: {
            id: `test.${skillId}`,
            version,
            content: {
              format: "ludens.skill-js",
              schemaVersion: 1,
              inputSchema: { type: "object", fields: { value: { type: "string" } } },
              outputSchema: { type: "object", fields: { skill: { type: "string" } } },
              dependencies,
              limits: { maxCalls },
              code,
            },
          },
        },
      });

      // Layer WITH session budget wired (matches live SessionRuntime).
      const budgetedLayer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore: createInMemoryExecutionMaterialStore(),
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        budget: sessionBudget,
        clock: () => 2_000,
      });
      const manage = budgetedLayer.managementTools.find((t) => t.name === SKILL_MANAGE_TOOL_NAME)!;

      // Derive two child derived helpers, each requesting maxCalls=24 (24 <= 64 individually).
      for (const childId of ["helper_a", "helper_b"]) {
        const d = await manage.handler(
          {
            op: "derive",
            payload: {
              changeSummary: `create ${childId}`,
              definition: makeJsDef(
                childId,
                "1.0.0",
                { work: "work" },
                24,
                `await api.call('work', { value: inputs.value }); return { skill: '${childId}' };`,
              ),
            },
          },
          toolCtx,
        );
        assert.equal(d.status, "completed", d.content);
        const v = await manage.handler({ op: "validate", payload: { ref: childId } }, toolCtx);
        assert.equal(v.status, "completed", v.content);
        assert.equal((JSON.parse(v.content) as { status: string }).status, "passed");
      }

      // Compound router requesting 24 + 24 + 24 = 72 > 64 must fail validation with budget_exceeded.
      const overDerive = await manage.handler(
        {
          op: "derive",
          payload: {
            changeSummary: "create over-budget router",
            definition: makeJsDef(
              "router_over",
              "1.0.0",
              { a: "helper_a", b: "helper_b" },
              24,
              "await api.call('a', { value: inputs.value }); await api.call('b', { value: inputs.value }); return { skill: 'router_over' };",
            ),
          },
        },
        toolCtx,
      );
      assert.equal(overDerive.status, "completed", overDerive.content);
      const overVal = await manage.handler(
        { op: "validate", payload: { ref: "router_over" } },
        toolCtx,
      );
      assert.equal(overVal.status, "completed", overVal.content);
      const overParsed = JSON.parse(overVal.content) as {
        status: string;
        diagnostics: readonly string[];
      };
      assert.equal(overParsed.status, "failed");
      assert.ok(
        overParsed.diagnostics.some(
          (line) => /budget_exceeded/.test(line) && /maxCalls requested=72, granted=64/.test(line),
        ),
        `expected budget_exceeded diagnostic, got: ${JSON.stringify(overParsed.diagnostics)}`,
      );

      // Revising router_over to maxCalls=16 (16 + 24 + 24 = 64 <= 64) passes validation and becomes discoverable.
      const fitRevise = await manage.handler(
        {
          op: "revise",
          payload: {
            changeSummary: "tighten router maxCalls to 16",
            definition: makeJsDef(
              "router_over",
              "1.0.1",
              { a: "helper_a", b: "helper_b" },
              16,
              "await api.call('a', { value: inputs.value }); await api.call('b', { value: inputs.value }); return { skill: 'router_over' };",
            ),
          },
        },
        toolCtx,
      );
      assert.equal(fitRevise.status, "completed", fitRevise.content);
      const fitVal = await manage.handler(
        { op: "validate", payload: { ref: "router_over" } },
        toolCtx,
      );
      assert.equal(fitVal.status, "completed", fitVal.content);
      assert.equal((JSON.parse(fitVal.content) as { status: string }).status, "passed");

      // Simulate a pre-existing stale "passed" over-budget candidate (validated before budget check existed)
      // via an unbudgeted layer, then verify budgetedLayer hides it from capabilityProvider and listDerivedSkillCoverage.
      const legacyLayer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore: createInMemoryExecutionMaterialStore(),
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        clock: () => 2_500,
      });
      const legacyManage = legacyLayer.managementTools.find((t) => t.name === SKILL_MANAGE_TOOL_NAME)!;
      const staleDerive = await legacyManage.handler(
        {
          op: "derive",
          payload: {
            changeSummary: "stale pre-fix over-budget router",
            definition: makeJsDef(
              "router_stale",
              "2.0.0",
              { a: "helper_a", b: "helper_b" },
              32,
              "await api.call('a', { value: inputs.value }); await api.call('b', { value: inputs.value }); return { skill: 'router_stale' };",
            ),
          },
        },
        toolCtx,
      );
      assert.equal(staleDerive.status, "completed", staleDerive.content);
      const staleVal = await legacyManage.handler(
        { op: "validate", payload: { ref: "router_stale" } },
        toolCtx,
      );
      assert.equal(staleVal.status, "completed", staleVal.content);
      assert.equal((JSON.parse(staleVal.content) as { status: string }).status, "passed");

      // Create a fresh budgeted layer with authoringSubagent enabled to verify BOTH capabilityProvider.list
      // AND listDerivedSkillCoverage exclude router_stale while keeping router_over@1.0.1.
      const baseHashed = withContentHash(base);
      const baseView = await registry.getExact(
        {
          namespace: baseHashed.namespace,
          skillId: baseHashed.skillId,
          version: baseHashed.version,
          contentHash: baseHashed.contentHash,
        },
        PROVIDER,
      );
      const verifyLayer = createSkillLayer({
        registry,
        namespaces: ["test"],
        contracts: CONTRACTS,
        materialStore: createInMemoryExecutionMaterialStore(),
        gameVersion: { scheme: "test.semver", value: "1.0.0" },
        executionBindings: [
          {
            registrationId: baseView.baseRegistration!.registrationId,
            providerRegistrationRevision: "1",
            implementationId: "test.work.impl",
            implementationVersion: "1",
            bindingKey: "test/base/work",
          },
        ],
        budget: sessionBudget,
        authoringSubagent: {
          model: {
            id: "test-model",
            async generate(request) {
              return {
                finishReason: "stop" as const,
                text: "",
                toolCalls: [],
                metadata: { providerId: "test-model", model: request.model },
              };
            },
          },
          modelName: "test-model",
          principalKey: "agent",
        },
        clock: () => 3_000,
      });
      const listed = await verifyLayer.capabilityProvider.list!({ limit: 50 }, capCtx);
      const listedIds = listed.items.map((item) => item.skillRef?.skillId);
      assert.ok(listedIds.includes("router_over"), `expected router_over in ${JSON.stringify(listedIds)}`);
      assert.ok(!listedIds.includes("router_stale"), `stale over-budget router_stale must be hidden from discovery: ${JSON.stringify(listedIds)}`);

      const coverage = await verifyLayer.skillAuthor!.tool.listDerivedSkillCoverage!(
        "ses_budget",
        new AbortController().signal,
      );
      const coveredIds = coverage.map((entry) => entry.ref.skillId);
      assert.ok(coveredIds.includes("router_over"), `expected router_over in coverage ${JSON.stringify(coveredIds)}`);
      assert.ok(!coveredIds.includes("router_stale"), `stale over-budget router_stale must be excluded from matchingDerivedSkill coverage: ${JSON.stringify(coveredIds)}`);
      await verifyLayer.skillAuthor!.dispose();
    } finally {
      await registry.close();
    }
  });
});
