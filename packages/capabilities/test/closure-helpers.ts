import assert from "node:assert/strict";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillRegistry,
  RegistryError,
  type DerivedSkillDefinitionInput,
  type ExactSkillView,
  type RegistryContext,
  type SkillDefinition,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import {
  createSkillLockedClosureValidator,
  type ResolveFailure,
  type ResolveResult,
  type SkillResolutionErrorCode,
  type TrustedResolveEnvironment,
} from "@ludensagent/capabilities/resolution";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { skillRefKey } from "@ludensagent/capabilities/registry/identity";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import type {
  ContractDefinition,
  ContractResolver,
  SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import type { SkillExactReader } from "@ludensagent/capabilities/validation/validator";

export function trustedBudget(
  overrides: Partial<TrustedResolveEnvironment["budget"]> = {},
): TrustedResolveEnvironment["budget"] {
  return {
    budgetRef: "budget-1",
    maxClosureNodes: 256,
    maxDepth: 32,
    maxCalls: 128,
    maxLoopIterations: 100,
    ...overrides,
  };
}

export function trustedEnv(
  overrides: Partial<TrustedResolveEnvironment> = {},
): TrustedResolveEnvironment {
  return {
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
    environmentRevision: "env-1",
    allowedNamespaces: ["fixture.game"],
    bindings: [
      {
        bindingKey: "binding:fixture.base",
        implementationId: "fixture.base.impl",
        implementationVersion: "1",
        available: true,
      },
    ],
    authorization: {
      grantRef: "grant-1",
      allowedNamespaces: ["fixture.game"],
    },
    budget: trustedBudget(),
    ...overrides,
  };
}

export function expectFailure(
  result: ResolveResult,
  status: ResolveFailure["status"],
  code: SkillResolutionErrorCode,
  label: string,
): void {
  if (result.status === "resolved") {
    assert.fail(`${label}: unexpectedly resolved`);
  }
  assert.equal(result.status, status, `${label}: status`);
  assert.equal(result.code, code, `${label}: code`);
  assert.ok(
    (result.diagnostics[0]?.message.length ?? 0) > 0,
    `${label}: message`,
  );
}

export function assertResolved(
  result: ResolveResult,
  label: string,
): asserts result is Extract<ResolveResult, { status: "resolved" }> {
  if (result.status !== "resolved") {
    assert.fail(
      `${label}: expected resolved, got ${result.status}/${result.code}`,
    );
  }
}

export const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
  ],
  providerId: "provider-1",
};

export const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.trial",
  ],
};

export const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

export const lifecycleContext: RegistryContext = {
  actorId: "admin-1",
  source: "fixture",
  permissions: ["registry.read", "registry.lifecycle"],
};

const stringSchema: SkillDataSchema = { type: "string" };
const booleanSchema: SkillDataSchema = { type: "boolean" };
const baseInput: SkillDataSchema = {
  type: "object",
  fields: { target: stringSchema },
};
const baseOutput: SkillDataSchema = {
  type: "object",
  fields: { result: stringSchema },
};
const loopInput: SkillDataSchema = {
  type: "object",
  fields: {
    target: stringSchema,
    items: { type: "array", items: stringSchema, maxItems: 4 },
    flag: booleanSchema,
  },
};
const loopOutput: SkillDataSchema = baseOutput;

export function contractRef(id: string): { id: string; version: string } {
  return { id, version: "1" };
}

export function contractMap(): Map<string, ContractDefinition> {
  const map = new Map<string, ContractDefinition>();
  for (const id of [
    "fixture.base.input",
    "fixture.base.output",
    "fixture.derived.input",
    "fixture.derived.output",
  ]) {
    map.set(`${id}@1`, {
      ref: contractRef(id),
      input: baseInput,
      output: baseOutput,
    });
  }
  map.set("fixture.loop.input@1", {
    ref: contractRef("fixture.loop.input"),
    input: loopInput,
    output: loopOutput,
  });
  map.set("fixture.loop.output@1", {
    ref: contractRef("fixture.loop.output"),
    input: loopInput,
    output: loopOutput,
  });
  return map;
}

export function contractResolverFor(
  map: Map<string, ContractDefinition>,
): ContractResolver {
  return {
    async resolve(ref) {
      return map.get(`${ref.id}@${ref.version}`) ?? null;
    },
  };
}

export function baseDefinition(skillId = "base"): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: `Base ${skillId}.`,
    inputContract: contractRef("fixture.base.input"),
    outputContract: contractRef("fixture.base.output"),
    execution: {
      type: "base",
      contract: contractRef("fixture.base.exec"),
    },
    dependencyRefs: [],
    lineage: null,
  };
}

function irCalling(target: SkillRef): unknown {
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: [
        {
          type: "call",
          callId: "call",
          target,
          inputs: {
            target: { type: "ref", source: "input", path: ["target"] },
          },
        },
      ],
    },
    outputs: {
      result: { type: "ref", source: "call", callId: "call", path: ["result"] },
    },
  };
}

export function derivedDefinition(
  skillId: string,
  target: SkillRef,
  lineageSources: readonly SkillRef[] = [target],
): DerivedSkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: `Derived ${skillId}.`,
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: `fixture.${skillId}.ir`,
        version: "1",
        content: JSON.stringify(irCalling(target)),
      },
    },
    dependencyRefs: [target],
    lineage: { relation: "derived-from", sources: lineageSources },
  };
}

export function loopDefinition(
  skillId: string,
  target: SkillRef,
): DerivedSkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId,
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: `Loop ${skillId}.`,
    inputContract: contractRef("fixture.loop.input"),
    outputContract: contractRef("fixture.loop.output"),
    execution: {
      type: "derived",
      artifact: {
        id: `fixture.${skillId}.ir`,
        version: "1",
        content: JSON.stringify({
          format: "ludens.skill-ir",
          schemaVersion: 1,
          root: {
            type: "sequence",
            steps: [
              {
                type: "if",
                condition: {
                  op: "compare",
                  cmp: "eq",
                  left: { type: "ref", source: "input", path: ["flag"] },
                  right: { type: "literal", value: true },
                },
                then: {
                  type: "call",
                  callId: "ifcall",
                  target,
                  inputs: {
                    target: { type: "ref", source: "input", path: ["target"] },
                  },
                },
                else: {
                  type: "call",
                  callId: "elsecall",
                  target,
                  inputs: {
                    target: { type: "ref", source: "input", path: ["target"] },
                  },
                },
                unknown: {
                  type: "call",
                  callId: "unknowncall",
                  target,
                  inputs: {
                    target: { type: "ref", source: "input", path: ["target"] },
                  },
                },
              },
              {
                type: "if",
                condition: {
                  op: "exists",
                  value: { type: "ref", source: "input", path: ["target"] },
                },
                then: {
                  type: "call",
                  callId: "bareifcall",
                  target,
                  inputs: {
                    target: { type: "ref", source: "input", path: ["target"] },
                  },
                },
              },
              {
                type: "foreach",
                over: { type: "ref", source: "input", path: ["items"] },
                itemAs: "item",
                maxItems: 3,
                body: {
                  type: "call",
                  callId: "each",
                  target,
                  inputs: { target: { type: "ref", source: "item", path: [] } },
                },
              },
              {
                type: "repeat",
                maxIterations: 2,
                body: {
                  type: "call",
                  callId: "repeat",
                  target,
                  inputs: {
                    target: { type: "ref", source: "input", path: ["target"] },
                  },
                },
              },
            ],
          },
          outputs: {
            result: { type: "ref", source: "input", path: ["target"] },
          },
        }),
      },
    },
    dependencyRefs: [target],
    lineage: { relation: "derived-from", sources: [target] },
  };
}

export function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

export interface ClosureFixture {
  readonly registry: SkillRegistry;
  readonly reader: SkillExactReader;
  readonly contractResolver: ContractResolver;
  readonly refs: {
    readonly base: SkillRef;
    readonly dep: SkillRef;
    readonly root: SkillRef;
  };
}

export interface ClosureFixtureOptions {
  /** Install a real locked-closure validator so derived releases can publish. */
  readonly lockedClosure?: boolean;
}

export async function createClosureFixture(
  options: ClosureFixtureOptions = {},
): Promise<ClosureFixture> {
  const contractResolver = contractResolverFor(contractMap());
  let registry: SkillRegistry;
  const lockedClosureValidator = options.lockedClosure
    ? createSkillLockedClosureValidator({
        registry: () => registry,
        context: agentContext,
        contractResolver,
      })
    : undefined;
  registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    ...(lockedClosureValidator === undefined ? {} : { lockedClosureValidator }),
  });
  await registry.open();
  const base = baseDefinition();
  const baseRef = refOf(base);
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.base.exec"),
      implementation: {
        implementationId: "fixture.base.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.base",
      },
      mutationId: "m-base",
      expectedRevision: 0,
    },
    providerContext,
  );

  const dep = derivedDefinition("dep", baseRef);
  const depRef = refOf(dep);
  await registry.createCandidate(
    {
      definition: dep,
      changeSummary: "dep candidate",
      mutationId: "m-dep",
      expectedRevision: 0,
    },
    agentContext,
  );

  const root = derivedDefinition("root", depRef);
  const rootRef = refOf(root);
  await registry.createCandidate(
    {
      definition: root,
      changeSummary: "root candidate",
      mutationId: "m-root",
      expectedRevision: 0,
    },
    agentContext,
  );

  return {
    registry,
    reader: {
      getExact: (ref) => registry.getExact(ref, agentContext),
    },
    contractResolver,
    refs: { base: baseRef, dep: depRef, root: rootRef },
  };
}

/**
 * Build a fake exact view with an arbitrary contentHash. This lets tests model
 * otherwise-constructible-only-with-stale-content graphs (cycles, limits)
 * without writing inconsistent state into a real Registry.
 */
function irCallingAll(targets: readonly SkillRef[]): unknown {
  return {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "sequence",
      steps: targets.map((target, index) => ({
        type: "call",
        callId: `call${index}`,
        target,
        inputs: {
          target: { type: "ref", source: "input", path: ["target"] },
        },
      })),
    },
    outputs: {
      result: { type: "ref", source: "input", path: ["target"] },
    },
  };
}

export function fakeDerivedView(
  ref: SkillRef,
  targets: SkillRef | readonly SkillRef[],
): ExactSkillView {
  const list = Array.isArray(targets) ? targets : [targets];
  const definition: SkillDefinition = {
    kind: "derived",
    namespace: ref.namespace,
    skillId: ref.skillId,
    version: ref.version,
    contentHash: ref.contentHash,
    contentSchemaVersion: 1,
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "fake derived",
    inputContract: contractRef("fixture.derived.input"),
    outputContract: contractRef("fixture.derived.output"),
    execution: {
      type: "derived",
      artifact: {
        id: `fixture.${ref.skillId}.ir`,
        version: "1",
        content: JSON.stringify(irCallingAll(list)),
      },
    },
    dependencyRefs: [...list],
    lineage: { relation: "derived-from", sources: [...list] },
  };
  return {
    definition,
    baseRegistration: null,
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 1,
  };
}

export function fakeBaseView(
  ref: SkillRef,
  dependencies: readonly SkillRef[] = [],
): ExactSkillView {
  const definition: SkillDefinition = {
    kind: "base",
    namespace: ref.namespace,
    skillId: ref.skillId,
    version: ref.version,
    contentHash: ref.contentHash,
    contentSchemaVersion: 1,
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "fake base",
    inputContract: contractRef("fixture.base.input"),
    outputContract: contractRef("fixture.base.output"),
    execution: {
      type: "base",
      contract: contractRef("fixture.base.exec"),
    },
    dependencyRefs: [...dependencies],
    lineage: null,
  };
  return {
    definition,
    baseRegistration: {
      registrationId: `base:${ref.skillId}`,
      ref,
      providerId: "provider-1",
      providerRegistrationRevision: "1",
      contract: contractRef("fixture.base.exec"),
      implementation: {
        implementationId: "fixture.base.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.base",
      },
      status: "registered",
      registeredBy: "provider-1",
      source: "fixture",
      registeredAt: "2026-11-17T00:00:00.000Z",
      aggregateRevision: 1,
    },
    releases: [],
    lifecycle: [],
    defaultReleaseId: null,
    aggregateRevision: 1,
  };
}

export function fakeRef(
  skillId: string,
  hashCharacter: string,
  version = "1.0.0",
): SkillRef {
  return {
    namespace: "fixture.game",
    skillId,
    version,
    contentHash: `sha256:${hashCharacter.repeat(64)}`,
  };
}

export function fakeReader(
  views: readonly ExactSkillView[],
): SkillExactReader {
  const byKey = new Map(
    views.map((view) => [skillRefKey(view.definition), view]),
  );
  return {
    async getExact(ref) {
      const found = byKey.get(skillRefKey(ref));
      if (found === undefined) {
        throw new RegistryError("not_found", "fake view does not exist");
      }
      return found;
    },
  };
}
