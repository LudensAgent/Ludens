import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { deriveEnvironmentBindingId } from "@ludensagent/composition/events";
import { createLeaseManager } from "@ludensagent/composition/lease";
import { createCompositionPrompts } from "@ludensagent/composition/prompts";
import {
  createSessionRuntime,
  formatDerivedSkillIndex,
  type CreateSessionRuntimeInput,
  type DerivedSkillIndexEntry,
} from "@ludensagent/composition/session-runtime";
import {
  DERIVED_SKILL_CONTRACT_REF,
  createDeploymentLockedClosureValidator,
} from "@ludensagent/composition/skills";
import { createDeploymentStores } from "@ludensagent/composition/stores";
import {
  buildReasoningProfiles,
  DEFAULT_DELIBERATE_REASONING_TEMPLATE,
  DEFAULT_FAST_REASONING_TEMPLATE,
} from "@ludensagent/core/reasoning";
import {
  GRIDWORLD_BASE_SKILLS,
  GRIDWORLD_CONTRACTS,
  GRIDWORLD_MANIFEST,
  createGridworldAdapterModule,
  gridworldBaseDefinitionFor,
} from "@ludensagent/gridworld-adapter";

const LEARNED_INDEX_SIGNAL = "skill:learned_index";

function entry(
  overrides: Partial<DerivedSkillIndexEntry> & Pick<DerivedSkillIndexEntry, "skillId">
): DerivedSkillIndexEntry {
  return {
    description: "Does one bounded thing.",
    status: "active",
    ...overrides,
  };
}

describe("formatDerivedSkillIndex", () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly entries: readonly DerivedSkillIndexEntry[];
    readonly options?: { readonly maxActive?: number; readonly maxCandidates?: number };
    readonly expected: string | undefined;
  }> = [
    {
      label: "empty list has zero token overhead",
      entries: [],
      expected: undefined,
    },
    {
      label: "renders active derived skills sorted by skillId with compact params",
      entries: [
        entry({ skillId: "grid.beta", params: "count?", description: "Beta action." }),
        entry({ skillId: "grid.alpha", params: "target", description: "Alpha action." }),
        // A candidate shadowed by an active id must not be repeated.
        entry({ skillId: "grid.alpha", status: "candidate", refString: "gridworld/grid.alpha@1.0.0#h" }),
      ],
      expected: [
        "Learned skills (active derived; call via skill__execute by skillId or reference via reflex__design):",
        "- grid.alpha(target): Alpha action.",
        "- grid.beta(count?): Beta action.",
      ].join("\n"),
    },
    {
      label: "omits missing params cleanly",
      entries: [entry({ skillId: "grid.bare", description: "" })],
      expected: [
        "Learned skills (active derived; call via skill__execute by skillId or reference via reflex__design):",
        "- grid.bare",
      ].join("\n"),
    },
    {
      label: "caps active entries and reports the remainder",
      entries: [
        entry({ skillId: "grid.c" }),
        entry({ skillId: "grid.a" }),
        entry({ skillId: "grid.b" }),
      ],
      options: { maxActive: 2 },
      expected: [
        "Learned skills (active derived; call via skill__execute by skillId or reference via reflex__design):",
        "- grid.a: Does one bounded thing.",
        "- grid.b: Does one bounded thing.",
        "(+1 more active derived skills; use capability__list to inspect all)",
      ].join("\n"),
    },
    {
      label: "renders bounded unpromoted candidates with their exact ref",
      entries: [
        entry({ skillId: "grid.delta", status: "candidate", refString: "gridworld/grid.delta@1.0.0#abc" }),
        entry({ skillId: "grid.charlie", status: "candidate", params: "x", refString: "gridworld/grid.charlie@1.0.0#def" }),
        entry({ skillId: "grid.echo", status: "candidate", refString: "gridworld/grid.echo@1.0.0#ghi" }),
        entry({ skillId: "grid.foxtrot", status: "candidate", refString: "gridworld/grid.foxtrot@1.0.0#jkl" }),
      ],
      options: { maxCandidates: 2 },
      expected: [
        "Pending derived candidates (trial via skill__execute with exact ref, then skill__manage promote_after_trial):",
        "- grid.charlie(x) [ref=gridworld/grid.charlie@1.0.0#def]: Does one bounded thing.",
        "- grid.delta [ref=gridworld/grid.delta@1.0.0#abc]: Does one bounded thing.",
        "(+2 more candidates)",
      ].join("\n"),
    },
    {
      label: "ignores candidates without an exact ref and blank skill ids",
      entries: [
        entry({ skillId: "   ", description: "Blank ignored." }),
        entry({ skillId: "grid.noref", status: "candidate" }),
        entry({ skillId: "grid.kept", status: "candidate", refString: "gridworld/grid.kept@1.0.0#h" }),
      ],
      expected: [
        "Pending derived candidates (trial via skill__execute with exact ref, then skill__manage promote_after_trial):",
        "- grid.kept [ref=gridworld/grid.kept@1.0.0#h]: Does one bounded thing.",
      ].join("\n"),
    },
  ];

  for (const testCase of cases) {
    it(testCase.label, () => {
      assert.equal(
        formatDerivedSkillIndex(testCase.entries, testCase.options),
        testCase.expected,
        testCase.label,
      );
    });
  }

  it("truncates a description to its first sentence within 95 characters", () => {
    const longTail =
      "This trailing clause must never reach the learned-skill index because it is long.";
    const block = formatDerivedSkillIndex([
      entry({
        skillId: "grid.long",
        description: `Short first sentence. ${longTail}`,
      }),
    ]);
    assert.ok(block !== undefined);
    assert.ok(block.includes("- grid.long: Short first sentence."), block);
    assert.doesNotMatch(block, /trailing clause/);
    for (const line of block.split("\n").slice(1)) {
      assert.ok(line.length <= 95 + "- grid.long: ".length, line);
    }
  });

  it("bounds a description with no sentence terminator", () => {
    const block = formatDerivedSkillIndex([
      entry({ skillId: "grid.wall", description: "x".repeat(200) }),
    ]);
    assert.ok(block !== undefined);
    const line = block.split("\n")[1]!;
    assert.ok(line.startsWith("- grid.wall: "), line);
    assert.ok(line.endsWith("..."), line);
    assert.ok(line.length <= 95 + "- grid.wall: ".length, line);
  });
});

async function withRuntimeFixture(
  run: (input: CreateSessionRuntimeInput) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-learned-index-"));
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
  const baseImplementations = { entries: [] };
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
        ...world,
        packageId,
        adapterId: "gridworld",
        gameId: "gridworld",
        environmentBindingId: deriveEnvironmentBindingId({
          packageId,
          adapterId: "gridworld",
          gameId: "gridworld",
          world,
        }),
        sourceId: "gridworld-events",
        sourceEpoch: "epoch-1",
      },
      binding: { portId: "gridworld-port", scopeId: "world-1" },
      baseImplementations,
      contracts: GRIDWORLD_CONTRACTS,
      resourceScope: { type: "agent", agentId: "agent-1" },
      memoryScope: { kind: "shared", profileId: "profile-1" },
      profileId: "profile-1",
      partition: "shared",
      allowedNamespaces: ["gridworld"],
      grants: [
        {
          sessionId: "session-1",
          grantRef: "grant-1",
          allowedNamespaces: ["gridworld"],
        },
      ],
      primaryGrantRef: "grant-1",
      model: {
        id: "fake",
        async generate(request) {
          return {
            finishReason: "stop",
            content: "Done.",
            metadata: { providerId: "fake", model: request.model },
          };
        },
      },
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

const REGISTRY_CONTEXT = {
  actorId: "composition-agent",
  source: "test",
  readableNamespaces: ["gridworld"],
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.validation",
    "registry.evidence.trial",
    "registry.publish",
  ] as const,
};

async function publishDerivedRelease(
  stores: CreateSessionRuntimeInput["stores"],
): Promise<{ readonly baseSkillId: string; readonly derivedSkillId: string }> {
  const { registry } = stores;
  const move = GRIDWORLD_BASE_SKILLS[0]!;
  const base = gridworldBaseDefinitionFor(move.skillId);
  const { ref: baseRef } = await registry.registerBase(
    {
      definition: base,
      contract: base.execution.contract,
      implementation: {
        bindingKey: move.bindingKey,
        implementationId: move.implementationId,
        implementationVersion: move.implementationVersion,
      },
      providerRegistrationRevision: "1",
      mutationId: "register-base",
      expectedRevision: 0,
    },
    {
      actorId: "installer",
      source: "test",
      providerId: "gridworld",
      permissions: ["registry.base.register"],
    },
  );
  const derivedSkillId = "grid.step_east_twice";
  const { ref } = await registry.createCandidate(
    {
      definition: {
        kind: "derived",
        namespace: "gridworld",
        skillId: derivedSkillId,
        version: "1.0.0",
        description: "Step east twice. Extra detail stays out of the index.",
        gameVersionRequirement: {
          type: "exact",
          scheme: "gridworld.semver",
          value: "1.0.0",
        },
        inputContract: DERIVED_SKILL_CONTRACT_REF,
        outputContract: DERIVED_SKILL_CONTRACT_REF,
        dependencyRefs: [],
        lineage: { relation: "derived-from", sources: [baseRef] },
        execution: {
          type: "derived",
          artifact: {
            id: derivedSkillId,
            version: "1",
            content: JSON.stringify({
              format: "ludens.skill-js",
              schemaVersion: 1,
              inputSchema: {
                type: "object",
                fields: { count: { type: "number" } },
                optional: ["count"],
              },
              outputSchema: {
                type: "object",
                fields: { skill: { type: "string" } },
              },
              dependencies: {},
              code: "return { skill: 'grid.step_east_twice' };",
              verify: "return { ok: true, reason: 'ok' };",
            }),
          },
        },
      },
      mutationId: "derive",
      expectedRevision: 0,
      changeSummary: "Create a step candidate.",
    },
    REGISTRY_CONTEXT,
  );
  await registry.recordValidation(
    {
      ref,
      validatorId: "fixture",
      validatorVersion: "1",
      status: "passed",
      mutationId: "validate",
      expectedRevision: 1,
    },
    REGISTRY_CONTEXT,
  );
  await registry.recordTrial(
    {
      ref,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "gridworld.semver", value: "1.0.0" },
      },
      mutationId: "trial",
      expectedRevision: 2,
    },
    REGISTRY_CONTEXT,
  );
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: ref.namespace,
        skillId: ref.skillId,
        candidateRevision: 1,
      },
      mutationId: "publish",
      expectedRevision: 3,
    },
    REGISTRY_CONTEXT,
  );
  return { baseSkillId: move.skillId, derivedSkillId };
}

function captureMessages(): {
  readonly requests: Array<{
    readonly system: string;
    readonly runtimeContext: string;
  }>;
  readonly model: CreateSessionRuntimeInput["model"];
} {
  const requests: Array<{ system: string; runtimeContext: string }> = [];
  return {
    requests,
    model: {
      id: "fake",
      async generate(request) {
        const system = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content ?? "")
          .join("\n");
        const runtimeContext = request.messages
          .filter((message) => message.content?.includes("<runtime_context>"))
          .map((message) => message.content ?? "")
          .join("\n");
        requests.push({ system, runtimeContext });
        return {
          finishReason: "stop",
          content: "Done.",
          metadata: { providerId: "fake", model: request.model },
        };
      },
    },
  };
}

describe("learned skill index in the dynamic runtime context", () => {
  it("lists an active derived skill in runtime_context while the system prompt stays base-only", async () => {
    await withRuntimeFixture(async (input) => {
      const { baseSkillId, derivedSkillId } = await publishDerivedRelease(input.stores);
      const captured = captureMessages();
      const handle = await createSessionRuntime({
        ...input,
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
        model: captured.model,
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "Look around." },
        });
      } finally {
        await handle.close();
      }

      const first = captured.requests[0];
      assert.ok(first !== undefined);
      // System prompt (the cacheable prefix) never gains learned skills.
      assert.match(first.system, /Base skills \(call by skillId/);
      assert.ok(first.system.includes(baseSkillId), first.system);
      assert.ok(!first.system.includes(derivedSkillId), first.system);

      assert.match(
        first.runtimeContext,
        new RegExp(`\\[signal:${LEARNED_INDEX_SIGNAL}\\]`),
      );
      assert.match(
        first.runtimeContext,
        /Learned skills \(active derived;/,
      );
      assert.ok(
        first.runtimeContext.includes(`${derivedSkillId}(count?:num)`),
        first.runtimeContext,
      );
      assert.ok(
        first.runtimeContext.includes("Step east twice."),
        first.runtimeContext,
      );
    });
  });

  it("refreshes the learned index after a live derive without re-reading on every turn", async () => {
    await withRuntimeFixture(async (input) => {
      const move = GRIDWORLD_BASE_SKILLS[0]!;
      const base = gridworldBaseDefinitionFor(move.skillId);
      await input.stores.registry.registerBase(
        {
          definition: base,
          contract: base.execution.contract,
          implementation: {
            bindingKey: move.bindingKey,
            implementationId: move.implementationId,
            implementationVersion: move.implementationVersion,
          },
          providerRegistrationRevision: "1",
          mutationId: "register-base-live",
          expectedRevision: 0,
        },
        {
          actorId: "installer",
          source: "test",
          providerId: "gridworld",
          permissions: ["registry.base.register"],
        },
      );

      const captured = captureMessages();
      let derivePending = true;
      const handle = await createSessionRuntime({
        ...input,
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
        model: {
          id: "fake",
          async generate(request) {
            if (derivePending) {
              derivePending = false;
              return {
                finishReason: "tool_calls",
                toolCalls: [
                  {
                    id: "tc_derive_index",
                    name: "skill__manage",
                    arguments: {
                      op: "derive",
                      payload: {
                        mutationId: "m-live-derive-index",
                        expectedRevision: 0,
                        changeSummary: "Step east once",
                        definition: {
                          kind: "derived",
                          namespace: "gridworld",
                          skillId: "grid.step_east_twice",
                          version: "1.0.0",
                          gameVersionRequirement: {
                            type: "exact",
                            scheme: "gridworld.semver",
                            value: "1.0.0",
                          },
                          description: "Move east twice.",
                          execution: {
                            type: "derived",
                            artifact: {
                              id: "grid.step_east_twice",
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
                                      target: "grid.move_step",
                                      inputs: {
                                        target: {
                                          type: "literal",
                                          value: "east",
                                        },
                                      },
                                    },
                                  ],
                                },
                                outputs: {
                                  skill: {
                                    type: "literal",
                                    value: "grid.step_east_twice",
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
                metadata: { providerId: "fake", model: request.model },
              };
            }
            captured.requests.push({
              system: request.messages
                .filter((message) => message.role === "system")
                .map((message) => message.content ?? "")
                .join("\n"),
              runtimeContext: request.messages
                .filter((message) => message.content?.includes("<runtime_context>"))
                .map((message) => message.content ?? "")
                .join("\n"),
            });
            return {
              finishReason: "stop",
              content: "Done.",
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "derive a step skill" },
        });
        // The mutation hook starts an async discovery refresh; let it settle
        // before the next turn builds its runtime context.
        for (let index = 0; index < 4; index += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await handle.runtime.run({
          trigger: { type: "user_input", content: "continue" },
        });
      } finally {
        await handle.close();
      }

      const nextTurn = captured.requests.at(-1);
      assert.ok(nextTurn !== undefined);
      assert.match(
        nextTurn.runtimeContext,
        new RegExp(`\\[signal:${LEARNED_INDEX_SIGNAL}\\]`),
      );
      assert.match(
        nextTurn.runtimeContext,
        /Pending derived candidates .*promote_after_trial\):/,
      );
      assert.ok(
        nextTurn.runtimeContext.includes("- grid.step_east_twice [ref=gridworld/grid.step_east_twice@1.0.0#"),
        nextTurn.runtimeContext,
      );
      assert.ok(
        nextTurn.runtimeContext.includes("Move east twice."),
        nextTurn.runtimeContext,
      );
    });
  });

  it("omits the learned-index signal when no derived skill exists", async () => {
    await withRuntimeFixture(async (input) => {
      const captured = captureMessages();
      const handle = await createSessionRuntime({
        ...input,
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
        model: captured.model,
      });
      try {
        await handle.runtime.run({
          trigger: { type: "user_input", content: "Look around." },
        });
      } finally {
        await handle.close();
      }

      const first = captured.requests[0];
      assert.ok(first !== undefined);
      assert.doesNotMatch(
        first.runtimeContext,
        new RegExp(`\\[signal:${LEARNED_INDEX_SIGNAL}\\]`),
      );
    });
  });
});
