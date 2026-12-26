import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillDiscovery,
  decodeSkillDocumentId,
  encodeSkillDocumentId,
  SkillDiscoveryError,
  type SkillDiscovery,
  type SkillDiscoveryErrorCode,
  type SkillDiscoveryItem,
} from "@ludensagent/capabilities/discovery";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludensagent/capabilities/storage/memory-store";
import {
  validateDataValue,
  type ContractDefinition,
  type ContractResolver,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import { SkillValidationFailure } from "@ludensagent/capabilities/validation/diagnostics";
import { createCapabilityResolver } from "@ludensagent/core/extensions/capabilities.ts";
import { createSkillCapabilityProvider } from "@ludensagent/core/extensions/capability-provider.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import type {
  CapabilityDescriptor,
  CapabilityProvider,
  ResourceCallContext,
} from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  encodeDocumentIdentity,
  parseCapabilityDescriptor,
} from "@ludensagent/core/extensions/validation.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";

import { TEST_ACCESS } from "./helpers.ts";
import { resourceView, TEST_LIMITS } from "./resource-helpers.ts";

const PROVIDER_ID = "fixture.skills";
const TOOL_NAME = "fixture.skill.execute";
const MOVE_BINDING = {
  implementationId: "fixture.move.impl",
  implementationVersion: "1",
  bindingKey: "binding:fixture.move",
};
const CRAFT_BINDING = {
  implementationId: "fixture.craft.impl",
  implementationVersion: "1",
  bindingKey: "binding:fixture.craft",
};

const MOVE_INPUT_CONTRACT: ContractDefinition = {
  ref: { id: "fixture.move.input", version: "1" },
  input: {
    type: "object",
    fields: {
      direction: { type: "string" },
      distance: { type: "number" },
      position: {
        type: "object",
        fields: {
          x: { type: "number" },
          y: { type: "number" },
          z: { type: "number" },
        },
      },
      waypoints: {
        type: "array",
        items: {
          type: "object",
          fields: {
            x: { type: "number" },
            y: { type: "number" },
            z: { type: "number" },
          },
        },
        maxItems: 16,
      },
    },
    optional: ["waypoints"],
  },
  output: { type: "null" },
  inputConstraints: {
    direction: "one of the eight compass directions",
    distance: "blocks, 0 < distance <= 8",
  },
};

function resolverFor(
  contracts: readonly ContractDefinition[],
): ContractResolver {
  const byKey = new Map(
    contracts.map((contract) => [
      `${contract.ref.id}@${contract.ref.version}`,
      contract,
    ]),
  );
  return {
    async resolve(ref) {
      return byKey.get(`${ref.id}@${ref.version}`) ?? null;
    },
  };
}

const MOVE_INPUT_SCHEMA: SkillDataSchema = MOVE_INPUT_CONTRACT.input;

const providerContext: RegistryContext = {
  actorId: "provider-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.base.register",
    "registry.evidence.validation",
  ],
  providerId: "provider-1",
};

const publisherContext: RegistryContext = {
  actorId: "publisher-1",
  source: "fixture",
  permissions: ["registry.read", "registry.publish"],
};

const agentContext: RegistryContext = {
  actorId: "agent-1",
  source: "fixture",
  permissions: [
    "registry.read",
    "registry.candidate.read",
    "registry.candidate.write",
    "registry.evidence.trial",
  ],
};

const readerContext: RegistryContext = {
  actorId: "reader-1",
  source: "fixture",
  permissions: ["registry.read"],
};

interface Fixture {
  readonly registry: SkillRegistry;
  readonly refs: {
    readonly base: SkillRef;
    readonly derived: SkillRef;
    readonly candidate: SkillRef;
  };
}

function refOf(definition: SkillDefinitionInput): SkillRef {
  const hashed = withContentHash(definition);
  return {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
}

function baseDefinition(): SkillDefinitionInput {
  return {
    kind: "base",
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    description: "Move to a nearby block.",
    inputContract: { id: "fixture.move.input", version: "1" },
    outputContract: { id: "fixture.move.output", version: "1" },
    execution: {
      type: "base",
      contract: { id: "fixture.move.exec", version: "1" },
    },
    dependencyRefs: [],
    lineage: null,
  };
}

function derivedDefinition(source: SkillRef): SkillDefinitionInput {
  return {
    kind: "derived",
    namespace: "fixture.game",
    skillId: "harvest",
    version: "1.0.0",
    gameVersionRequirement: {
      type: "one_of",
      scheme: "fixture-build",
      values: ["r1", "r2"],
    },
    description: "Harvest a mature crop near the base.",
    inputContract: { id: "fixture.harvest.input", version: "1" },
    outputContract: { id: "fixture.harvest.output", version: "1" },
    execution: {
      type: "derived",
      artifact: {
        id: "fixture.harvest.ir",
        version: "1",
        content: '{"sequence":[]}',
      },
    },
    dependencyRefs: [source],
    lineage: { relation: "derived-from", sources: [source] },
  };
}

async function createFixture(
  options: { readonly undatedBase?: boolean } = {},
): Promise<Fixture> {
  const registry = createSkillRegistry({
    store: createMemoryRegistryStore(),
    clock: () => "2026-11-17T00:00:00.000Z",
    lockedClosureValidator: {
      validate: () => ({ status: "valid" }),
    },
  });
  await registry.open();

  const base = baseDefinition();
  const baseRef = refOf(base);
  await registry.registerBase(
    {
      definition: base,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: MOVE_BINDING,
      mutationId: "p7-base-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await registry.recordValidation(
    {
      ref: baseRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "p7-base-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.publish(
    {
      target: { type: "base", ref: baseRef },
      mutationId: "p7-base-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );

  const derived = derivedDefinition(baseRef);
  const derivedRef = refOf(derived);
  await registry.createCandidate(
    {
      definition: derived,
      changeSummary: "initial harvest",
      mutationId: "p7-derived-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );
  await registry.recordValidation(
    {
      ref: derivedRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "p7-derived-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await registry.recordTrial(
    {
      ref: derivedRef,
      outcome: "observed",
      environment: {
        gameVersion: { scheme: "fixture-build", value: "r1" },
      },
      mutationId: "p7-derived-trial",
      expectedRevision: 2,
    },
    agentContext,
  );
  await registry.publish(
    {
      target: {
        type: "candidate",
        namespace: derivedRef.namespace,
        skillId: derivedRef.skillId,
        candidateRevision: 1,
      },
      mutationId: "p7-derived-publish",
      expectedRevision: 3,
    },
    publisherContext,
  );

  const privateCandidate = {
    ...derivedDefinition(baseRef),
    skillId: "build",
    version: "0.1.0",
  };
  await registry.createCandidate(
    {
      definition: privateCandidate,
      changeSummary: "private build draft",
      mutationId: "p7-private-candidate",
      expectedRevision: 0,
    },
    agentContext,
  );

  if (options.undatedBase === true) {
    const craft = {
      ...baseDefinition(),
      skillId: "craft",
      description: "Craft a simple tool.",
    } as SkillDefinitionInput;
    await registry.registerBase(
      {
        definition: craft,
        providerRegistrationRevision: "1",
        contract: { id: "fixture.craft.exec", version: "1" },
        implementation: CRAFT_BINDING,
        mutationId: "p7-craft-register",
        expectedRevision: 0,
      },
      providerContext,
    );
  }

  return {
    registry,
    refs: {
      base: baseRef,
      derived: derivedRef,
      candidate: refOf(privateCandidate),
    },
  };
}

function discoveryFor(
  registry: SkillRegistry,
  context: RegistryContext,
  actualGameVersion?: { scheme: string; value: string },
): SkillDiscovery {
  return createSkillDiscovery({
    registry,
    context: {
      registryContext: context,
      ...(actualGameVersion === undefined ? {} : { actualGameVersion }),
    },
  });
}

function providerFor(
  discovery: SkillDiscovery,
  overrides: Partial<Parameters<typeof createSkillCapabilityProvider>[0]> = {},
): CapabilityProvider {
  return createSkillCapabilityProvider({
    id: PROVIDER_ID,
    discovery,
    executionToolName: TOOL_NAME,
    ...overrides,
  });
}

function serviceFor(
  provider: CapabilityProvider,
  resolveCapability?: (
    descriptor: CapabilityDescriptor,
  ) => CapabilityDescriptor,
) {
  const view = resourceView([provider]);
  return createResourceService({
    access: TEST_ACCESS,
    view: () => view,
    limits: TEST_LIMITS,
    clock: () => 1_000,
    generateRequestId: () => "req_1",
    ...(resolveCapability === undefined ? {} : { resolveCapability }),
  });
}

function descriptorNamed(
  items: readonly CapabilityDescriptor[],
  name: string,
): CapabilityDescriptor {
  const found = items.find((item) => item.name === name);
  assert.ok(found, `expected descriptor ${name}`);
  return found;
}

async function expectExtensionCode(
  action: () => Promise<unknown>,
  code: ExtensionError["code"],
  label: string,
): Promise<void> {
  await assert.rejects(
    action,
    (error: unknown) => {
      assert.ok(isExtensionError(error), `${label}: type`);
      assert.equal(error.code, code, `${label}: code`);
      return true;
    },
  );
}

test("P7 list projects exact Skill facts without conflating identities", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const page = await service.listCapabilities(
    {},
    service.createCallContext(),
  );

  assert.equal(page.completeness, "complete");
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((item) => item.kind === "skill"));
  assert.equal(
    page.items.some((item) => item.name === "build"),
    false,
    "private candidate is not disclosed",
  );

  const harvest = descriptorNamed(page.items, "harvest");
  assert.equal(harvest.ownerId, PROVIDER_ID);
  assert.equal(harvest.providerId, PROVIDER_ID);
  assert.notEqual(harvest.ownerId, "provider-1");
  assert.equal(harvest.kind, "skill");
  assert.equal(harvest.availability, "unknown");
  assert.equal(harvest.version, "1.0.0");
  assert.equal(harvest.usage.type, "tool");
  if (harvest.usage.type === "tool") {
    assert.equal(harvest.usage.executionToolName, TOOL_NAME);
  }
  assert.equal(harvest.documentRef?.providerId, PROVIDER_ID);
  assert.equal(harvest.documentRef?.version, "1.0.0");
  assert.equal(
    harvest.documentRef?.contentHash,
    fixture.refs.derived.contentHash,
  );
  assert.deepEqual(
    decodeSkillDocumentId(harvest.documentRef!.documentId),
    fixture.refs.derived,
  );
  assert.equal(harvest.tags, undefined);

  const move = descriptorNamed(page.items, "move");
  assert.equal(move.kind, "skill");
  assert.equal(
    move.signature,
    undefined,
    "no signature without a trusted contract source",
  );
  assert.deepEqual(
    decodeSkillDocumentId(move.documentRef!.documentId),
    fixture.refs.base,
  );
});

test("P7 search returns skill entries, namespaced identities, and references", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, agentContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const call = service.createCallContext();
  const result = await service.query(
    { source: "capability", query: "harvest" },
    call,
  );

  assert.equal(result.completeness, "complete");
  assert.equal(result.entries.length, 1);
  const entry = result.entries[0];
  assert.equal(entry.type, "skill");
  assert.equal(entry.source, "skill");
  assert.match(entry.content, /fixture\.game\/harvest/);
  assert.deepEqual(entry.metadata?.skillRef, fixture.refs.derived);
  assert.equal(entry.metadata?.skillKind, "derived");
  assert.deepEqual(entry.metadata?.compatibility, { status: "compatible" });
  assert.deepEqual(entry.metadata?.dependencyRefs, [fixture.refs.base]);
  assert.deepEqual(entry.metadata?.lineageSources, [fixture.refs.base]);
  assert.ok(entry.metadata);
  assert.equal(Object.hasOwn(entry.metadata, "candidateValidationStatus"), false);
  assert.equal(entry.metadata?.createdAtProjected, false);
  assert.ok(entry.sourceId !== undefined);
  assert.match(entry.sourceId!, /^res_/);
  const sourceIdentity = decodeResourceIdentity(entry.sourceId);
  assert.equal(sourceIdentity?.kind, "document");
  assert.deepEqual(
    decodeSkillDocumentId(sourceIdentity!.key),
    fixture.refs.derived,
  );

  const reference = result.references.find(
    (item) => item.contentHash === fixture.refs.derived.contentHash,
  );
  assert.ok(reference, "the skill document reference is retained");
  assert.equal(reference.source, "skill");
  assert.equal(reference.version, "1.0.0");
});

test("P7 exact read returns the document, evidence, and dependency references", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, agentContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const call = service.createCallContext();
  const page = await service.listCapabilities({}, call);
  const harvest = descriptorNamed(page.items, "harvest");

  const read = await service.read(
    { ref: harvest.documentRef!, mode: "exact" },
    call,
  );
  assert.ok(read !== null);
  assert.equal(read.ref.providerId, PROVIDER_ID);
  assert.equal(read.ref.documentId, harvest.documentRef!.documentId);
  assert.equal(read.ref.version, fixture.refs.derived.version);
  assert.equal(read.ref.contentHash, fixture.refs.derived.contentHash);
  assert.match(read.entry.content, /Skill fixture\.game\/harvest@1\.0\.0/);
  assert.deepEqual(read.entry.metadata?.skillRef, fixture.refs.derived);
  assert.equal(read.entry.metadata?.skillKind, "derived");
  assert.equal(read.entry.metadata?.candidate !== null, true);
  assert.equal(read.entry.metadata?.owner !== undefined, true);
  assert.equal(
    (read.entry.metadata?.execution as { type: string }).type,
    "derived",
  );
  assert.equal(
    (
      read.entry.metadata?.execution as {
        artifact: { id: string; content: string };
      }
    ).artifact.id,
    "fixture.harvest.ir",
  );
  assert.equal(
    (
      read.entry.metadata?.execution as {
        artifact: { content: string };
      }
    ).artifact.content,
    '{"sequence":[]}',
  );
  assert.equal(read.truncated, false);

  const dependency = read.references.find(
    (item) => item.contentHash === fixture.refs.base.contentHash,
  );
  assert.ok(dependency, "dependency reference is present");
  const dependencyIdentity = decodeResourceIdentity(dependency.documentId);
  assert.equal(dependencyIdentity?.kind, "document");
  assert.deepEqual(
    decodeSkillDocumentId(dependencyIdentity!.key),
    fixture.refs.base,
  );

  const basePage = await service.listCapabilities({}, call);
  const move = descriptorNamed(basePage.items, "move");
  const baseRead = await service.read(
    { ref: move.documentRef!, mode: "exact" },
    call,
  );
  assert.equal(
    (baseRead?.entry.metadata?.execution as { type: string }).type,
    "base",
  );
  assert.equal(
    (
      baseRead?.entry.metadata?.owner as {
        registration: { providerId: string };
      }
    ).registration.providerId,
    "provider-1",
  );

  const search = await service.query(
    { source: "capability", query: "harvest" },
    call,
  );
  const namespaced = await service.read(
    {
      ref: {
        providerId: PROVIDER_ID,
        documentId: search.entries[0].sourceId!,
        contentHash: fixture.refs.derived.contentHash,
      },
      mode: "exact",
    },
    call,
  );
  assert.equal(namespaced?.ref.contentHash, fixture.refs.derived.contentHash);
});

test("P7 read resolves an encoded document id and rejects mismatched anchors", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const call = service.createCallContext();
  const page = await service.listCapabilities({}, call);
  const harvest = descriptorNamed(page.items, "harvest");

  // The opaque document id already encodes the exact version and hash, so a
  // latest-mode read of that id names the same exact document.
  const latest = await service.read(
    { ref: harvest.documentRef!, mode: "latest" },
    call,
  );
  assert.equal(latest?.ref.version, fixture.refs.derived.version);
  assert.equal(
    latest?.ref.contentHash,
    fixture.refs.derived.contentHash,
  );
  await assert.rejects(
    () =>
      service.read(
        {
          ref: { ...harvest.documentRef!, version: "9.9.9" },
          mode: "exact",
        },
        call,
      ),
    (error: unknown) => {
      assert.ok(isExtensionError(error), "version anchor mismatch: type");
      assert.equal(error.code, "resource_version_changed");
      assert.match(
        error.message,
        /documentRef \{providerId, documentId, version, contentHash\}/,
        "the error states the usable call shape",
      );
      return true;
    },
  );
  await expectExtensionCode(
    () =>
      service.read(
        {
          ref: {
            ...harvest.documentRef!,
            contentHash: `sha256:${"f".repeat(64)}`,
          },
          mode: "exact",
        },
        call,
      ),
    "resource_version_changed",
    "content hash mismatch",
  );
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: PROVIDER_ID,
          documentId: "unknown",
          version: "1.0.0",
        },
        mode: "exact",
      },
      call,
    ),
    null,
    "unknown document identity",
  );
  assert.equal(
    await service.read(
      {
        ref: {
          providerId: PROVIDER_ID,
          documentId: harvest.id,
          version: "1.0.0",
        },
        mode: "exact",
      },
      call,
    ),
    null,
    "entry identity is not a document identity",
  );
});

function contractServiceFor(
  discovery: SkillDiscovery,
  options: {
    readonly contractResolver?: ContractResolver;
    readonly maxSummaryChars?: number;
  } = {},
) {
  const provider = providerFor(discovery, {
    ...(options.contractResolver === undefined
      ? {}
      : { contractResolver: options.contractResolver }),
    ...(options.maxSummaryChars === undefined
      ? {}
      : { maxSummaryChars: options.maxSummaryChars }),
  });
  const service = serviceFor(provider);
  return { provider, service, call: service.createCallContext() };
}

test("P7 reads the exact Skill input contract on demand", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryFor(fixture.registry, agentContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const { service, call } = contractServiceFor(discovery, {
    contractResolver: resolverFor([MOVE_INPUT_CONTRACT]),
  });
  const page = await service.listCapabilities({}, call);
  const move = descriptorNamed(page.items, "move");

  const whole = await service.read(
    { ref: move.documentRef!, mode: "exact" },
    call,
  );
  assert.ok(whole !== null);
  assert.equal(whole.entry.metadata?.inputContractSection, "inputContract");
  assert.equal(whole.entry.metadata?.signature, move.signature);

  const read = await service.read(
    {
      ref: { ...move.documentRef!, section: "inputContract" },
      mode: "exact",
    },
    call,
  );
  assert.ok(read !== null);
  assert.equal(read.ref.section, "inputContract");
  assert.equal(read.ref.version, fixture.refs.base.version);
  assert.equal(read.ref.contentHash, fixture.refs.base.contentHash);
  assert.equal(read.truncated, false);
  assert.deepEqual(read.entry.metadata?.contractRef, {
    id: "fixture.move.input",
    version: "1",
  });
  assert.equal(read.entry.metadata?.section, "inputContract");
  assert.equal(read.entry.metadata?.signature, move.signature);
  assert.equal(read.references.length, 1);

  const lines = read.entry.content.split("\n");
  assert.deepEqual(lines.slice(0, 4), [
    "Input contract fixture.move.input@1",
    "Constraint source: trusted skill input contract",
    "Root type: object",
    "- direction: string (required)",
  ]);
  assert.ok(lines.includes("- distance: number (required)"));
  assert.ok(lines.includes("- position: object (required)"));
  assert.ok(lines.includes("  - x: number (required)"));
  assert.ok(lines.includes("  - z: number (required)"));
  assert.ok(
    lines.includes("- waypoints: array<object> (optional, maxItems 16)"),
  );
  assert.ok(lines.includes("  - item: object"));
  assert.ok(lines.includes("    - y: number (required)"));
  assert.ok(lines.includes("    additional fields: rejected"));
  assert.ok(lines.includes("additional fields: rejected"));
  // Adapter semantic constraints are projected next to the structure they
  // constrain, in a stable field order.
  assert.ok(
    lines.includes("Constraint source: adapter semantic constraint"),
  );
  assert.ok(
    lines.includes("- direction: one of the eight compass directions"),
  );
  assert.ok(lines.includes("- distance: blocks, 0 < distance <= 8"));
  assert.deepEqual(
    move.signature,
    "move(direction: string, distance: number, position: {x: number, y: number, z: number}, waypoints?: array<{x: number, y: number, z: number}>[max 16])",
  );
  assert.ok(move.signature.length <= 300);

  // Without a trusted contract source the read stays valid and omits only
  // the signature; it never fabricates one.
  const withoutContracts = contractServiceFor(discovery);
  const barePage = await withoutContracts.service.listCapabilities(
    {},
    withoutContracts.call,
  );
  const bareMove = descriptorNamed(barePage.items, "move");
  const bare = await withoutContracts.service.read(
    { ref: bareMove.documentRef!, mode: "exact" },
    withoutContracts.call,
  );
  assert.ok(bare !== null);
  assert.equal(bare.entry.metadata?.signature, undefined);

  // A missing or failing trusted resolution omits the signature; the exact
  // read itself still succeeds.
  for (const noSignature of [
    resolverFor([]),
    {
      async resolve(): Promise<never> {
        throw new Error("trusted contract source unavailable");
      },
    },
  ]) {
    const unresolved = contractServiceFor(discovery, {
      contractResolver: noSignature,
    });
    const unresolvedPage = await unresolved.service.listCapabilities(
      {},
      unresolved.call,
    );
    const unresolvedMove = descriptorNamed(unresolvedPage.items, "move");
    const unresolvedRead = await unresolved.service.read(
      { ref: unresolvedMove.documentRef!, mode: "exact" },
      unresolved.call,
    );
    assert.ok(unresolvedRead !== null);
    assert.equal(unresolvedRead.entry.metadata?.signature, undefined);
  }

  // The projection describes the same contract the resolver validates.
  assert.doesNotThrow(() =>
    validateDataValue(
      MOVE_INPUT_SCHEMA,
      {
        direction: "north",
        distance: 4,
        position: { x: 1, y: 2, z: 3 },
      },
      "inputs",
    ),
  );
  assert.throws(
    () => validateDataValue(MOVE_INPUT_SCHEMA, { bearing: 0 }, "inputs"),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.diagnostic().path === "inputs.bearing",
  );
  assert.throws(
    () => validateDataValue(MOVE_INPUT_SCHEMA, { direction: "north" }, "inputs"),
    (error: unknown) =>
      error instanceof SkillValidationFailure &&
      error.diagnostic().path === "inputs.distance",
  );
});

test("P7 listing and the exact contract share scalar constraints", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryFor(fixture.registry, agentContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const constrained: ContractDefinition = {
    ref: MOVE_INPUT_CONTRACT.ref,
    input: {
      type: "object",
      fields: {
        direction: { type: "string", enum: ["N", "S"] },
        distance: {
          type: "number",
          integer: true,
          minimum: 1,
          maximum: 8,
          unit: "block",
          description: "one step",
        },
      },
    },
    output: { type: "null" },
  };
  const { service, call } = contractServiceFor(discovery, {
    contractResolver: resolverFor([constrained]),
  });
  const page = await service.listCapabilities({}, call);
  const move = descriptorNamed(page.items, "move");
  assert.equal(
    move.signature,
    'move(direction: string {"N"|"S"}, distance: int block [1,8])',
  );

  const read = await service.read(
    {
      ref: { ...move.documentRef!, section: "inputContract" },
      mode: "exact",
    },
    call,
  );
  assert.ok(read !== null);
  const lines = read.entry.content.split("\n");
  assert.ok(lines.includes('- direction: string (required; one of: "N", "S")'));
  assert.ok(
    lines.includes(
      "- distance: number (required; integer; unit block; range [1, 8]; one step)",
    ),
  );
});

test("P7 listing retries a failed contract resolution and bounds a long signature", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryFor(fixture.registry, readerContext, {
    scheme: "fixture-build",
    value: "r1",
  });

  let failMoveOnce = true;
  const flaky: ContractResolver = {
    async resolve(ref) {
      if (ref.id !== MOVE_INPUT_CONTRACT.ref.id) {
        return null;
      }
      if (failMoveOnce) {
        failMoveOnce = false;
        throw new Error("transient contract read");
      }
      return MOVE_INPUT_CONTRACT;
    },
  };
  const retried = contractServiceFor(discovery, { contractResolver: flaky });
  const first = await retried.service.listCapabilities({}, retried.call);
  assert.equal(
    descriptorNamed(first.items, "move").signature,
    undefined,
    "a failed resolution is not cached or reported as a signature",
  );
  const second = await retried.service.listCapabilities({}, retried.call);
  assert.equal(
    descriptorNamed(second.items, "move").signature,
    "move(direction: string, distance: number, position: {x: number, y: number, z: number}, waypoints?: array<{x: number, y: number, z: number}>[max 16])",
  );

  const catalog: ContractDefinition = {
    ref: MOVE_INPUT_CONTRACT.ref,
    output: { type: "null" },
    input: { type: "object", fields: {
      section: { type: "string", enum: [
        ...Array.from({ length: 32 }, (_, i) => `section_${i}_alpha`), "last_choice",
      ] },
      offset: { type: "number" },
    } },
  };
  const listed = contractServiceFor(discovery, { contractResolver: resolverFor([catalog]) });
  const choices = await listed.service.listCapabilities({}, listed.call);
  assert.match(descriptorNamed(choices.items, "move").signature ?? "", /"last_choice"\}, offset: number\)$/);

  const longFields: Record<string, SkillDataSchema> = Object.fromEntries(
    Array.from({ length: 40 }, (_, index) => [
      `field_${String(index).padStart(2, "0")}_with_a_long_name`,
      { type: "string" as const },
    ]),
  );
  const longContract: ContractDefinition = {
    ref: MOVE_INPUT_CONTRACT.ref,
    input: { type: "object", fields: longFields },
    output: { type: "null" },
  };
  const truncated = contractServiceFor(discovery, {
    contractResolver: resolverFor([longContract]),
  });
  const page = await truncated.service.listCapabilities({}, truncated.call);
  const move = descriptorNamed(page.items, "move");
  assert.ok(move.signature !== undefined);
  assert.ok(move.signature.length <= 800);
  assert.match(move.signature, /\(truncated; read inputContract\)$/);
  assert.doesNotMatch(
    move.signature.replace(/ \.\.\.\(truncated; read inputContract\)$/, ""),
    /: str(?:i(?:n)?)?$/,
    "truncation snaps to a top-level field boundary rather than mid-type",
  );
});

test("P7 input contract pages continue and reject bad cursors", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryFor(fixture.registry, agentContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const longFields: Record<string, SkillDataSchema> = Object.fromEntries(
    Array.from({ length: 128 }, (_, index) => [
      `field${String(index).padStart(3, "0")}`,
      { type: "string" as const },
    ]),
  );
  const longContract: ContractDefinition = {
    ref: MOVE_INPUT_CONTRACT.ref,
    input: { type: "object", fields: longFields },
    output: { type: "null" },
  };
  const emojiField = "😀".repeat(20);
  const emojiContract: ContractDefinition = {
    ref: MOVE_INPUT_CONTRACT.ref,
    input: { type: "object", fields: { [emojiField]: { type: "string" } } },
    output: { type: "null" },
  };
  const paginationCases: ReadonlyArray<{
    readonly label: string;
    readonly contract: ContractDefinition;
    readonly summaryChars: number;
    readonly maxPage: number;
    readonly expected: string;
  }> = [
    {
      label: "small pages",
      contract: MOVE_INPUT_CONTRACT,
      summaryChars: 30,
      maxPage: 30,
      expected: "- direction: string (required)",
    },
    {
      label: "long contract stays under the read bound",
      contract: longContract,
      summaryChars: 100_000,
      maxPage: 3_000,
      expected: "- field127: string (required)",
    },
    {
      label: "surrogate-safe page boundaries",
      contract: emojiContract,
      summaryChars: 5,
      maxPage: 5,
      expected: emojiField,
    },
    {
      label: "single-unit page carries a surrogate pair",
      contract: emojiContract,
      summaryChars: 1,
      maxPage: 2,
      expected: emojiField,
    },
  ];
  const loneSurrogate =
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  for (const entry of paginationCases) {
    const { service, call } = contractServiceFor(discovery, {
      contractResolver: resolverFor([entry.contract]),
      maxSummaryChars: entry.summaryChars,
    });
    const page = await service.listCapabilities({}, call);
    const move = descriptorNamed(page.items, "move");
    const pages: string[] = [];
    let cursor: string | undefined;
    let terminated = false;
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const read = await service.read(
        {
          ref: { ...move.documentRef!, section: "inputContract" },
          mode: "exact",
          ...(cursor === undefined ? {} : { cursor }),
        },
        call,
      );
      assert.ok(read !== null, `${entry.label}: read`);
      assert.equal(read.ref.section, "inputContract", `${entry.label}: section`);
      assert.ok(
        read.entry.content.length <= entry.maxPage,
        `${entry.label}: page size`,
      );
      assert.doesNotMatch(
        read.entry.content,
        loneSurrogate,
        `${entry.label}: surrogate`,
      );
      pages.push(read.entry.content);
      if (read.nextCursor === undefined) {
        assert.equal(read.truncated, false, `${entry.label}: final page`);
        terminated = true;
        break;
      }
      assert.equal(read.truncated, true, `${entry.label}: truncated page`);
      cursor = read.nextCursor;
    }
    assert.ok(terminated, `${entry.label}: pagination terminated`);
    assert.ok(pages.length >= 2, `${entry.label}: pagination`);
    assert.ok(
      pages.join("").includes(entry.expected),
      `${entry.label}: content`,
    );
  }

  const lowLimitProvider = providerFor(discovery, {
    contractResolver: resolverFor([MOVE_INPUT_CONTRACT]),
  });
  const lowLimitService = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([lowLimitProvider]),
    limits: { ...TEST_LIMITS, maxReadChars: 20 },
    clock: () => 1_000,
    generateRequestId: () => "req-low-limit",
  });
  const lowLimitCall = lowLimitService.createCallContext();
  const lowLimitPage = await lowLimitService.listCapabilities(
    {},
    lowLimitCall,
  );
  const lowLimitMove = descriptorNamed(lowLimitPage.items, "move");
  const lowLimitPages: string[] = [];
  let lowLimitCursor: string | undefined;
  let lowLimitTerminated = false;
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const read = await lowLimitService.read(
      {
        ref: { ...lowLimitMove.documentRef!, section: "inputContract" },
        mode: "exact",
        ...(lowLimitCursor === undefined
          ? {}
          : { cursor: lowLimitCursor }),
      },
      lowLimitCall,
    );
    assert.ok(read !== null);
    assert.ok(read.entry.content.length <= 20);
    lowLimitPages.push(read.entry.content);
    if (read.nextCursor === undefined) {
      assert.equal(read.truncated, false);
      lowLimitTerminated = true;
      break;
    }
    assert.equal(read.truncated, true);
    lowLimitCursor = read.nextCursor;
  }
  assert.ok(lowLimitTerminated, "low-limit pagination terminated");
  assert.ok(lowLimitPages.length >= 2);
  assert.ok(
    lowLimitPages.join("").includes("- direction: string (required)"),
  );

  const tooSmallProvider = providerFor(discovery, {
    contractResolver: resolverFor([MOVE_INPUT_CONTRACT]),
  });
  const tooSmallService = createResourceService({
    access: TEST_ACCESS,
    view: () => resourceView([tooSmallProvider]),
    limits: { ...TEST_LIMITS, maxReadChars: 1 },
    clock: () => 1_000,
    generateRequestId: () => "req-too-small",
  });
  await expectExtensionCode(
    () =>
      tooSmallService.read(
        {
          ref: { ...lowLimitMove.documentRef!, section: "inputContract" },
          mode: "exact",
        },
        tooSmallService.createCallContext(),
      ),
    "invalid_input",
    "read limit too small for contract paging",
  );

  const cursorService = contractServiceFor(discovery, {
    contractResolver: resolverFor([MOVE_INPUT_CONTRACT]),
  });
  const cursorPage = await cursorService.service.listCapabilities(
    {},
    cursorService.call,
  );
  const cursorMove = descriptorNamed(cursorPage.items, "move");
  const cursorRef = { ...cursorMove.documentRef!, section: "inputContract" };
  const providerRead = cursorService.provider.read;
  assert.ok(providerRead !== undefined);
  const callContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req-cursor",
    signal: new AbortController().signal,
    limits: TEST_LIMITS,
  };
  const skillContentHash = cursorMove.documentRef!.contentHash;
  const cursorFor = (
    fields: Partial<{
      readonly contractId: string;
      readonly contractVersion: string;
      readonly skillContentHash: string;
      readonly offset: number;
    }> = {},
  ): string =>
    JSON.stringify({
      v: 1,
      contractId: "fixture.move.input",
      contractVersion: "1",
      skillContentHash,
      offset: 0,
      ...fields,
    });
  const cursorCases: ReadonlyArray<{
    readonly label: string;
    readonly cursor: string;
  }> = [
    { label: "malformed cursor", cursor: "not-json" },
    {
      label: "cursor for another contract",
      cursor: cursorFor({ contractId: "other" }),
    },
    {
      label: "cursor for another Skill",
      cursor: cursorFor({ skillContentHash: "sha256:other" }),
    },
    {
      label: "unsafe cursor offset",
      cursor: cursorFor({ offset: 9_007_199_254_740_993 }),
    },
    {
      label: "negative cursor offset",
      cursor: cursorFor({ offset: -1 }),
    },
    {
      label: "out-of-range cursor offset",
      cursor: cursorFor({ offset: 99_999 }),
    },
  ];
  for (const entry of cursorCases) {
    await expectExtensionCode(
      () =>
        providerRead(
          { ref: cursorRef, mode: "exact", cursor: entry.cursor },
          callContext,
        ),
      "invalid_input",
      entry.label,
    );
  }
  await expectExtensionCode(
    () =>
      providerRead(
        {
          ref: cursorMove.documentRef!,
          mode: "exact",
          cursor: cursorFor(),
        },
        callContext,
      ),
    "invalid_input",
    "cursor without the inputContract section",
  );

  const emojiService = contractServiceFor(discovery, {
    contractResolver: resolverFor([emojiContract]),
    maxSummaryChars: 5,
  });
  const emojiPage = await emojiService.service.listCapabilities(
    {},
    emojiService.call,
  );
  const emojiMove = descriptorNamed(emojiPage.items, "move");
  const emojiRead = emojiService.provider.read;
  assert.ok(emojiRead !== undefined);
  const emojiPrefix =
    "Input contract fixture.move.input@1\n" +
    "Constraint source: trusted skill input contract\n" +
    "Root type: object\n- ";
  await expectExtensionCode(
    () =>
      emojiRead(
        {
          ref: { ...emojiMove.documentRef!, section: "inputContract" },
          mode: "exact",
          cursor: cursorFor({ offset: emojiPrefix.length + 1 }),
        },
        callContext,
      ),
    "invalid_input",
    "cursor inside a surrogate pair",
  );
});

test("P7 input contract reads fail closed and keep the exact anchor", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryFor(fixture.registry, agentContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const normal = contractServiceFor(discovery, {
    contractResolver: resolverFor([MOVE_INPUT_CONTRACT]),
  });
  const page = await normal.service.listCapabilities({}, normal.call);
  const move = descriptorNamed(page.items, "move");
  const harvest = descriptorNamed(page.items, "harvest");
  const sectionRef = { ...move.documentRef!, section: "inputContract" };

  const mismatched = contractServiceFor(discovery, {
    contractResolver: {
      async resolve(ref) {
        return {
          ref: { id: ref.id, version: "2" },
          input: MOVE_INPUT_SCHEMA,
          output: { type: "null" },
        };
      },
    },
  });
  const noResolver = contractServiceFor(discovery);
  const throwing = contractServiceFor(discovery, {
    contractResolver: {
      async resolve() {
        throw new Error("contract source down");
      },
    },
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly action: () => Promise<unknown>;
    readonly expected: ExtensionError["code"];
  }> = [
    {
      label: "unsupported section",
      action: () =>
        normal.service.read(
          {
            ref: { ...move.documentRef!, section: "outputContract" },
            mode: "exact",
          },
          normal.call,
        ),
      expected: "unsupported_operation",
    },
    {
      label: "unavailable contract",
      action: () =>
        normal.service.read(
          {
            ref: { ...harvest.documentRef!, section: "inputContract" },
            mode: "exact",
          },
          normal.call,
        ),
      expected: "provider_unavailable",
    },
    {
      label: "mismatched contract identity",
      action: () =>
        mismatched.service.read(
          { ref: sectionRef, mode: "exact" },
          mismatched.call,
        ),
      expected: "provider_unavailable",
    },
    {
      label: "no contract source",
      action: () =>
        noResolver.service.read(
          { ref: sectionRef, mode: "exact" },
          noResolver.call,
        ),
      expected: "provider_unavailable",
    },
    {
      label: "resolver failure",
      action: () =>
        throwing.service.read(
          { ref: sectionRef, mode: "exact" },
          throwing.call,
        ),
      expected: "provider_unavailable",
    },
  ];
  for (const entry of cases) {
    await expectExtensionCode(entry.action, entry.expected, entry.label);
  }

  await expectExtensionCode(
    () =>
      normal.service.read(
        {
          ref: {
            ...move.documentRef!,
            version: "9.9.9",
            section: "inputContract",
          },
          mode: "exact",
        },
        normal.call,
      ),
    "resource_version_changed",
    "section read still requires the exact Skill anchor",
  );

  const noResolverRead = await noResolver.service.read(
    { ref: move.documentRef!, mode: "exact" },
    noResolver.call,
  );
  assert.equal(
    noResolverRead?.entry.metadata?.inputContractSection,
    undefined,
    "the section is not advertised without a contract source",
  );

  const controller = new AbortController();
  const cancelling = contractServiceFor(discovery, {
    contractResolver: {
      async resolve(ref) {
        controller.abort();
        return ref.id === MOVE_INPUT_CONTRACT.ref.id &&
          ref.version === MOVE_INPUT_CONTRACT.ref.version
          ? MOVE_INPUT_CONTRACT
          : null;
      },
    },
  });
  await expectExtensionCode(
    () =>
      cancelling.service.read(
        { ref: sectionRef, mode: "exact" },
        cancelling.service.createCallContext(controller.signal),
      ),
    "cancelled",
    "post-resolve cancellation",
  );

  const abortController = new AbortController();
  const aborting = contractServiceFor(discovery, {
    contractResolver: {
      async resolve() {
        abortController.abort();
        throw new Error("resolver rejected after cancellation");
      },
    },
  });
  await expectExtensionCode(
    () =>
      aborting.service.read(
        { ref: sectionRef, mode: "exact" },
        aborting.service.createCallContext(abortController.signal),
      ),
    "cancelled",
    "resolver rejection after cancellation",
  );
});

test("P7 availability reflects compatibility and registered tool state", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const discovery = discoveryFor(fixture.registry, readerContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const bound = serviceFor(
    providerFor(discovery, { executionBindings: [MOVE_BINDING] }),
  );
  const boundPage = await bound.listCapabilities(
    {},
    bound.createCallContext(),
  );
  for (const name of ["move", "harvest"]) {
    const item = descriptorNamed(boundPage.items, name);
    assert.equal(
      item.availability,
      "available",
      `${name}: matching live binding`,
    );
    assert.equal(item.availabilityReason, undefined, name);
  }

  const unprovenBindings = [
    { label: "omitted bindings", binding: undefined },
    {
      label: "stale version",
      binding: { ...MOVE_BINDING, implementationVersion: "2" },
    },
    {
      label: "different implementation",
      binding: { ...MOVE_BINDING, implementationId: "other.impl" },
    },
    { label: "different key", binding: { ...MOVE_BINDING, bindingKey: "binding:other" } },
  ];
  for (const { label, binding } of unprovenBindings) {
    const service = serviceFor(
      providerFor(
        discovery,
        binding === undefined ? {} : { executionBindings: [binding] },
      ),
    );
    const page = await service.listCapabilities({}, service.createCallContext());
    for (const name of ["move", "harvest"]) {
      const item = descriptorNamed(page.items, name);
      const context = `${name}: ${label}`;
      assert.equal(item.availability, "unknown", context);
      assert.match(
        item.availabilityReason ?? "",
        /no trusted execution binding proof/,
        context,
      );
      assert.equal(item.unavailableReason, undefined, context);
    }
  }

  const mismatchedProvider = providerFor(
    discoveryFor(fixture.registry, readerContext, {
      scheme: "fixture-build",
      value: "r9",
    }),
    { compatibility: "all" },
  );
  const mismatched = serviceFor(mismatchedProvider);
  const mismatchedCall = mismatched.createCallContext();
  const mismatchedPage = await mismatched.listCapabilities({}, mismatchedCall);
  const mismatchedSearch = await mismatchedProvider.search(
    { query: "harvest" },
    mismatchedCall,
  );
  assert.match(
    mismatchedSearch.entries[0].content,
    /incompatible \(version_mismatch\)/,
  );
  assert.equal(mismatchedPage.items.length, 2);
  assert.ok(
    mismatchedPage.items.every(
      (item) =>
        item.availability === "unavailable" &&
        item.unavailableReason?.includes("game-version") === true &&
        item.availabilityReason === undefined,
    ),
    "incompatible descriptors keep unavailableReason and claim no availability reason",
  );

  const defaultMismatched = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r9",
      }),
    ),
  );
  const defaultPage = await defaultMismatched.listCapabilities(
    {},
    defaultMismatched.createCallContext(),
  );
  assert.equal(defaultPage.items.length, 0);
  assert.equal(defaultPage.completeness, "complete");

  const unknown = serviceFor(
    providerFor(discoveryFor(fixture.registry, readerContext)),
  );
  const unknownPage = await unknown.listCapabilities(
    {},
    unknown.createCallContext(),
  );
  assert.ok(
    unknownPage.items.every(
      (item) =>
        item.availability === "unknown" &&
        item.availabilityReason?.includes(
          "actual game version is unavailable",
        ) === true,
    ),
    "unknown compatibility states the missing evidence",
  );

  const filtered = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const filteredPage = await filtered.listCapabilities(
    { query: "harvest", limit: 8 },
    filtered.createCallContext(),
  );
  assert.ok(
    filteredPage.items.length > 0 &&
      filteredPage.items.some((item) => item.name === "harvest"),
    "a listing query filters before paging",
  );

  const schemeMismatch = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "other-build",
        value: "r1",
      }),
    ),
  );
  const schemeMismatchPage = await schemeMismatch.listCapabilities(
    {},
    schemeMismatch.createCallContext(),
  );
  assert.ok(
    schemeMismatchPage.items.every(
      (item) =>
        item.availability === "unknown" &&
        item.availabilityReason?.includes(
          "game-version schemes do not match",
        ) === true,
    ),
    "a scheme mismatch states the fact without upgrading availability",
  );

  const tools = {
    get: (name: string) =>
      name === TOOL_NAME
        ? ({ availability: "available" } as never)
        : undefined,
  } as unknown as Pick<ToolRegistry, "get">;
  const registered = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
    createCapabilityResolver(tools),
  );
  const registeredPage = await registered.listCapabilities(
    {},
    registered.createCallContext(),
  );
  assert.ok(
    registeredPage.items.every(
      (item) =>
        item.availability === "unknown" &&
        item.availabilityReason?.includes(
          "no trusted execution binding proof",
        ) === true,
    ),
    "a registered tool alone does not prove binding availability",
  );

  const missingTool = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
    createCapabilityResolver({ get: () => undefined }),
  );
  const missingPage = await missingTool.listCapabilities(
    {},
    missingTool.createCallContext(),
  );
  assert.ok(
    missingPage.items.every(
      (item) =>
        item.availability === "unavailable" &&
        item.unavailableReason?.includes("not available") === true &&
        item.availabilityReason === undefined,
    ),
    "a resolver downgrade replaces the unknown-availability reason",
  );
});

test("P7 availability reports the latest validation of open candidates", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, agentContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
      {
        executionBindings: [MOVE_BINDING],
        candidateTrialStatus: async () => "untried",
      },
    ),
  );
  const call = service.createCallContext();
  const cases = [
    {
      status: "none",
      availability: "unknown",
      reason: "the game-version requirement matches, but the candidate has not been validated yet",
    },
    { status: "passed", availability: "available", reason: undefined },
    {
      status: "failed",
      availability: "unknown",
      reason: "the game-version requirement matches, but the candidate's latest validation failed",
    },
  ] as const;
  for (const [index, { status, availability, reason }] of cases.entries()) {
    if (status !== "none") {
      await fixture.registry.recordValidation(
        {
          ref: fixture.refs.candidate,
          validatorId: "validator-1",
          validatorVersion: "1",
          status,
          mutationId: `p7-build-validation-${status}`,
          expectedRevision: index,
        },
        providerContext,
      );
    }
    const page = await service.listCapabilities({ query: "build" }, call);
    const candidate = descriptorNamed(page.items, "build");
    assert.equal(candidate.availability, availability, status);
    assert.equal(candidate.availabilityReason, reason, status);
    assert.equal(candidate.description.startsWith("[candidate / untried"), availability === "available", status);
  }
});

test("P7 derived availability requires live proof for the entire dependency closure", async (t) => {
  const { registry, refs } = await createFixture({ undatedBase: true });
  t.after(() => registry.close());
  const discovery = discoveryFor(registry, agentContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const { items } = await discovery.list({});
  const craft = items.find((item) => item.ref.skillId === "craft");
  assert.ok(craft);

  const candidates = [
    { skillId: "workshop", dependencyRefs: [refs.derived, craft.ref] },
    { skillId: "pure", dependencyRefs: [] },
  ];
  for (const candidate of candidates) {
    const definition = { ...derivedDefinition(refs.base), ...candidate };
    await registry.createCandidate(
      {
        definition,
        changeSummary: "add a dependency closure fixture",
        mutationId: `p7-${candidate.skillId}-candidate`,
        expectedRevision: 0,
      },
      agentContext,
    );
    await registry.recordValidation(
      {
        ref: refOf(definition),
        validatorId: "validator-1",
        validatorVersion: "1",
        status: "passed",
        mutationId: `p7-${candidate.skillId}-validation`,
        expectedRevision: 1,
      },
      providerContext,
    );
  }

  const trialHint = `[candidate / untried — trial via ${TOOL_NAME} then promote_after_trial] `;
  const cases = [
    {
      label: "unbound craft",
      name: "workshop",
      bindings: [MOVE_BINDING],
      availability: "unknown",
    },
    {
      label: "unbound transitive move",
      name: "workshop",
      bindings: [CRAFT_BINDING],
      availability: "unknown",
    },
    {
      label: "complete closure",
      name: "workshop",
      bindings: [MOVE_BINDING, CRAFT_BINDING],
      availability: "available",
      prefix: trialHint,
    },
    {
      label: "empty live binding set",
      name: "pure",
      bindings: [],
      availability: "available",
      prefix: trialHint,
    },
    {
      label: "omitted live binding set",
      name: "pure",
      bindings: undefined,
      availability: "unknown",
    },
    {
      label: "incompatible game version",
      name: "workshop",
      bindings: [MOVE_BINDING, CRAFT_BINDING],
      availability: "unavailable",
      gameVersion: "r9",
    },
    {
      label: "recorded trial with a missing binding",
      name: "workshop",
      bindings: [],
      availability: "unknown",
      trialStatus: "tried",
      prefix: "[candidate / trial recorded — inspect trial evidence] ",
    },
  ] as const;
  for (const scenario of cases) {
    const { label, name, bindings, availability } = scenario;
    const catalog = "gameVersion" in scenario
      ? discoveryFor(registry, agentContext, { scheme: "fixture-build", value: scenario.gameVersion })
      : discovery;
    const service = serviceFor(
      providerFor(catalog, {
        compatibility: "all",
        candidateTrialStatus: async () => "trialStatus" in scenario ? scenario.trialStatus : "untried",
        ...(bindings === undefined ? {} : { executionBindings: bindings }),
      }),
    );
    const page = await service.listCapabilities(
      { query: name },
      service.createCallContext(),
    );
    const item = descriptorNamed(page.items, name);
    assert.equal(item.availability, availability, label);
    assert.equal(
      item.availabilityReason,
      availability === "unknown"
        ? "the game-version requirement matches, but no trusted execution binding proof is available in this session"
        : undefined,
      label,
    );
    const prefix = "prefix" in scenario ? scenario.prefix : "";
    assert.equal(item.description, `${prefix}Harvest a mature crop near the base.`, label);
  }
});

test("P7 availability requires an active base registration even with a matching live binding", async (t) => {
  const { registry } = await createFixture({ undatedBase: true });
  t.after(() => registry.close());
  const discovery = discoveryFor(registry, readerContext, {
    scheme: "fixture-build",
    value: "r1",
  });
  const { items } = await discovery.list({});
  const craft = items.find((item) => item.ref.skillId === "craft");
  assert.ok(craft);
  const service = serviceFor(
    providerFor(
      {
        ...discovery,
        list: (input) => discovery.list({ ...input, includeInactive: true }),
      },
      { executionBindings: [CRAFT_BINDING] },
    ),
  );
  const call = service.createCallContext();
  const lifecycleContext = {
    ...providerContext,
    permissions: ["registry.lifecycle"],
  } satisfies RegistryContext;

  const cases = [
    ["disabled", registry.disable],
    ["revoked", registry.revokeRegistration],
  ] as const;
  for (const [index, [status, operation]] of cases.entries()) {
    await operation(
      {
        ref: craft.ref,
        reason: "fixture maintenance",
        mutationId: `p7-craft-${status}`,
        expectedRevision: index + 1,
      },
      lifecycleContext,
    );
    const page = await service.listCapabilities({}, call);
    const descriptor = descriptorNamed(page.items, "craft");
    assert.equal(descriptor.availability, "unknown", status);
    assert.match(
      descriptor.availabilityReason ?? "",
      /no trusted execution binding proof/,
      status,
    );
  }
});

test("unmapped execution tools are bounded partial results, not invented names", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
      { executionToolName: () => undefined },
    ),
  );
  const page = await service.listCapabilities(
    {},
    service.createCallContext(),
  );
  assert.equal(page.items.length, 0);
  assert.equal(page.completeness, "partial");
  assert.equal(page.truncated, true);
  assert.equal(
    page.issues?.filter(
      (issue) => issue.code === "execution_tool_unmapped",
    ).length,
    1,
    "one bounded skip issue per page",
  );

  const mapped = createSkillCapabilityProvider({
    id: PROVIDER_ID,
    discovery: discoveryFor(fixture.registry, readerContext, {
      scheme: "fixture-build",
      value: "r1",
    }),
    executionToolName: (ref) => `${TOOL_NAME}.${ref.skillId}`,
  });
  const mappedService = serviceFor(mapped);
  const mappedPage = await mappedService.listCapabilities(
    {},
    mappedService.createCallContext(),
  );
  assert.ok(
    mappedPage.items.every(
      (item) =>
        item.usage.type === "tool" &&
        item.usage.executionToolName.startsWith(TOOL_NAME),
    ),
  );
});

test("descriptor descriptions are bounded without losing identity", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const service = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
      { maxDescriptionChars: 10, maxSummaryChars: 5 },
    ),
  );
  const call = service.createCallContext();
  const page = await service.listCapabilities({}, call);
  for (const item of page.items) {
    assert.ok(item.description.length <= 10, "description is bounded");
    assert.ok(item.documentRef !== undefined);
    assert.deepEqual(
      decodeSkillDocumentId(item.documentRef!.documentId)?.contentHash,
      item.documentRef!.contentHash,
    );
  }

  const harvest = descriptorNamed(page.items, "harvest");
  const read = await service.read(
    { ref: harvest.documentRef!, mode: "exact" },
    call,
  );
  assert.ok(read !== null);
  assert.ok(read.entry.content.length <= 5);
  assert.equal(read.truncated, true);
  assert.equal(read.ref.contentHash, fixture.refs.derived.contentHash);

  const markerService = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
      { maxSummaryChars: 50 },
    ),
  );
  const markerCall = markerService.createCallContext();
  const marker = await markerService.query(
    { source: "capability", query: "harvest" },
    markerCall,
  );
  assert.ok(marker.entries[0].content.length <= 50);
  assert.match(marker.entries[0].content, /\[truncated\]$/);
});

test("provider maps discovery failures, issues, and candidate summaries", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const call: ResourceCallContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_mapping",
    signal: new AbortController().signal,
    limits: TEST_LIMITS,
  };
  const emptyPage = {
    items: [],
    truncated: false,
    completeness: "complete" as const,
    issues: [],
  };
  const fake = (
    overrides: Partial<SkillDiscovery>,
  ): SkillDiscovery =>
    ({
      async search() {
        return emptyPage;
      },
      async list() {
        return emptyPage;
      },
      async read() {
        return null;
      },
      ...overrides,
    }) as SkillDiscovery;

  const mappings: Record<
    SkillDiscoveryErrorCode,
    ExtensionError["code"]
  > = {
    invalid_input: "invalid_input",
    permission_denied: "resource_access_denied",
    not_found: "resource_not_found",
    stale_cursor: "stale_resource_view",
    catalog_changed: "stale_resource_view",
    catalog_limit_exceeded: "provider_unavailable",
    record_changed_during_read: "provider_unavailable",
    read_unavailable: "provider_unavailable",
  };
  for (const [discoveryCode, extensionCode] of Object.entries(mappings)) {
    const provider = providerFor(
      fake({
        async search() {
          throw new SkillDiscoveryError(
            discoveryCode as SkillDiscoveryErrorCode,
            "discovery failure",
          );
        },
      }),
    );
    await expectExtensionCode(
      () => provider.search({ query: "" }, call),
      extensionCode,
      `mapping ${discoveryCode}`,
    );
  }

  const existing = providerFor(
    fake({
      async search() {
        throw new ExtensionError("provider_timeout", "already mapped");
      },
    }),
  );
  await expectExtensionCode(
    () => existing.search({ query: "" }, call),
    "provider_timeout",
    "existing ExtensionError is preserved",
  );
  const plain = providerFor(
    fake({
      async search() {
        throw new Error("plain failure");
      },
    }),
  );
  await expectExtensionCode(
    () => plain.search({ query: "" }, call),
    "provider_unavailable",
    "plain failure",
  );

  const listFailure = providerFor(
    fake({
      async list() {
        throw new SkillDiscoveryError("read_unavailable", "list failure");
      },
    }),
  );
  await expectExtensionCode(
    () => listFailure.list!({ limit: 1 }, call),
    "provider_unavailable",
    "list mapping",
  );
  const readFailure = providerFor(
    fake({
      async read() {
        throw new SkillDiscoveryError("not_found", "read failure");
      },
    }),
  );
  await expectExtensionCode(
    () =>
      readFailure.read!(
        {
          ref: {
            providerId: PROVIDER_ID,
            documentId: encodeSkillDocumentId(fixture.refs.base),
            contentHash: fixture.refs.base.contentHash,
          },
          mode: "exact",
        },
        call,
      ),
    "resource_not_found",
    "read mapping",
  );

  const issueProvider = providerFor(
    fake({
      async search() {
        return {
          items: [],
          truncated: true,
          completeness: "partial",
          issues: [
            {
              code: "read_unavailable",
              retryable: true,
              message: "catalog partial",
            },
          ],
        };
      },
    }),
  );
  const issueResult = await issueProvider.search({ query: "" }, call);
  assert.equal(issueResult.completeness, "partial");
  assert.deepEqual(issueResult.issues[0], {
    providerId: PROVIDER_ID,
    code: "read_unavailable",
    retryable: true,
    message: "catalog partial",
  });

  const draftRef: SkillRef = {
    namespace: "fixture.game",
    skillId: "draft",
    version: "1.0.0",
    contentHash: `sha256:${"0".repeat(64)}`,
  };
  const draft: SkillDiscoveryItem = {
    ref: draftRef,
    kind: "derived",
    gameVersionRequirement: {
      type: "exact",
      scheme: "fixture-build",
      value: "r1",
    },
    compatibility: { status: "compatible" },
    description: "Draft only.",
    release: null,
    candidate: {
      candidateRevision: 1,
      status: "open",
      createdBy: "agent-1",
      source: "fixture",
      createdAt: "2026-11-17T00:00:00.000Z",
    },
    candidateValidationStatus: "none",
    owner: {
      registration: null,
      candidateOwnerId: "agent-1",
      candidateSource: "fixture",
    },
    documentId: encodeSkillDocumentId(draftRef),
    createdAt: 1,
  };
  const draftProvider = providerFor(
    fake({
      async search() {
        return {
          items: [draft],
          truncated: false,
          completeness: "complete",
          issues: [],
        };
      },
    }),
  );
  const draftResult = await draftProvider.search({ query: "draft" }, call);
  assert.match(draftResult.entries[0].content, /candidate revision 1 \(open\)/);
  const metadata = draftResult.entries[0].metadata;
  assert.ok(metadata);
  assert.equal(metadata.candidateValidationStatus, "none");
  assert.equal(Object.hasOwn(metadata, "dependencyRefs"), false);
  assert.equal(Object.hasOwn(metadata, "lineageSources"), false);

  const undatedProvider = providerFor(
    fake({
      async search() {
        return {
          items: [{ ...draft, createdAt: undefined }],
          truncated: false,
          completeness: "complete",
          issues: [],
        };
      },
    }),
  );
  const undatedResult = await undatedProvider.search({ query: "draft" }, call);
  assert.ok(undatedResult.entries[0].createdAt > 0);

  const listIssueProvider = providerFor(
    fake({
      async list() {
        return {
          items: [],
          truncated: true,
          completeness: "partial",
          issues: [
            {
              code: "read_unavailable",
              retryable: true,
              message: "list partial",
            },
          ],
        };
      },
    }),
  );
  const listIssuePage = await listIssueProvider.list!({ limit: 1 }, call);
  assert.equal(listIssuePage.issues?.[0].code, "read_unavailable");

  assert.equal(
    await providerFor(fake({})).read!(
      {
        ref: {
          providerId: PROVIDER_ID,
          documentId: encodeDocumentIdentity("other.provider", "opaque"),
          version: "1.0.0",
        },
        mode: "exact",
      },
      call,
    ),
    null,
    "another provider's namespaced identity is rejected",
  );
  assert.equal(
    await providerFor(fake({})).read!(
      {
        ref: {
          providerId: PROVIDER_ID,
          documentId: encodeSkillDocumentId(fixture.refs.base),
          contentHash: fixture.refs.base.contentHash,
        },
        mode: "exact",
      },
      call,
    ),
    null,
    "discovery null is preserved",
  );

  const longVersionRef: SkillRef = {
    ...draftRef,
    version: "v".repeat(101),
  };
  const longVersionItem: SkillDiscoveryItem = {
    ...draft,
    ref: longVersionRef,
    documentId: encodeSkillDocumentId(longVersionRef),
  };
  const longVersionProvider = providerFor(
    fake({
      async list() {
        return {
          items: [longVersionItem],
          truncated: false,
          completeness: "complete",
          issues: [],
        };
      },
    }),
  );
  const longVersionPage = await longVersionProvider.list!({ limit: 1 }, call);
  assert.equal(longVersionPage.items[0].version, undefined);

  const realDocument = await discoveryFor(
    fixture.registry,
    readerContext,
  ).read(fixture.refs.derived);
  assert.ok(realDocument !== null);
  const echoMismatch = providerFor(
    fake({
      async read() {
        return { ...realDocument!, ref: fixture.refs.base };
      },
    }),
  );
  await expectExtensionCode(
    () =>
      echoMismatch.read!(
        {
          ref: {
            providerId: PROVIDER_ID,
            documentId: encodeSkillDocumentId(fixture.refs.derived),
            contentHash: fixture.refs.derived.contentHash,
          },
          mode: "exact",
        },
        call,
      ),
    "provider_unavailable",
    "identity echo mismatch",
  );

  const adapter = createSkillCapabilityProvider({
    id: PROVIDER_ID,
    discovery: fake({}),
    executionToolName: TOOL_NAME,
    scope: "adapter",
    adapterId: "fixture",
    version: "1.2.3",
  });
  assert.equal(adapter.scope, "adapter");
  assert.equal(adapter.adapterId, "fixture");
  assert.equal(adapter.version, "1.2.3");
});

test("registered but unpublished bases project an unknown status and a projection time", async (t) => {
  const fixture = await createFixture({ undatedBase: true });
  t.after(() => fixture.registry.close());
  const provider = providerFor(
    discoveryFor(fixture.registry, readerContext),
    { clock: () => 42 },
  );
  const call: ResourceCallContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_undated",
    signal: new AbortController().signal,
    limits: TEST_LIMITS,
  };

  const page = await provider.list!({ limit: 10 }, call);
  const craft = descriptorNamed(page.items, "craft");
  assert.equal(craft.version, "1.0.0");
  const read = await provider.read!(
    { ref: craft.documentRef!, mode: "exact" },
    call,
  );
  assert.equal(read?.entry.createdAt, 42);
  assert.equal(read?.entry.metadata?.createdAtProjected, true);

  const search = await provider.search({ query: "craft" }, call);
  assert.match(search.entries[0].content, /no release or candidate/);
  assert.match(
    search.entries[0].content,
    /unknown \(actual_version_unavailable\)/,
  );
});

test("provider forwards discovery cursors without inventing pages", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const provider = providerFor(
    discoveryFor(fixture.registry, readerContext, {
      scheme: "fixture-build",
      value: "r1",
    }),
  );
  const call: ResourceCallContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_cursor",
    signal: new AbortController().signal,
    limits: TEST_LIMITS,
  };

  const firstSearch = await provider.search({ query: "", limit: 1 }, call);
  assert.ok(firstSearch.nextCursor !== undefined);
  const secondSearch = await provider.search(
    { query: "", limit: 1, cursor: firstSearch.nextCursor },
    call,
  );
  assert.notEqual(secondSearch.entries[0].id, firstSearch.entries[0].id);

  const firstList = await provider.list!({ limit: 1 }, call);
  assert.ok(firstList.nextCursor !== undefined);
  const secondList = await provider.list!(
    { limit: 1, cursor: firstList.nextCursor },
    call,
  );
  assert.notEqual(secondList.items[0].id, firstList.items[0].id);
});

test("provider calls preserve cancellation and validate trusted options", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());
  const provider = providerFor(
    discoveryFor(fixture.registry, readerContext),
  );
  const abortedCall: ResourceCallContext = {
    access: TEST_ACCESS,
    generation: 1,
    requestId: "req_aborted",
    signal: AbortSignal.abort(),
    limits: TEST_LIMITS,
  };
  await expectExtensionCode(
    () => provider.search({ query: "" }, abortedCall),
    "cancelled",
    "search cancellation",
  );
  await expectExtensionCode(
    () => provider.list!({ limit: 1 }, abortedCall),
    "cancelled",
    "list cancellation",
  );
  await expectExtensionCode(
    () =>
      provider.read!(
        {
          ref: { providerId: PROVIDER_ID, documentId: "unknown" },
          mode: "exact",
        },
        abortedCall,
      ),
    "cancelled",
    "read cancellation",
  );

  const cases: Array<[string, () => unknown]> = [
    ["null options", () => createSkillCapabilityProvider(null as never)],
    ["invalid candidate evidence reader", () => createSkillCapabilityProvider({
      id: PROVIDER_ID,
      discovery: discoveryFor(fixture.registry, readerContext),
      executionToolName: TOOL_NAME,
      candidateTrialStatus: "passed" as never,
    })],
    [
      "missing id",
      () =>
        createSkillCapabilityProvider({
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
        } as never),
    ],
    [
      "bad discovery",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: {} as never,
          executionToolName: TOOL_NAME,
        }),
    ],
    [
      "bad contract resolver",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          contractResolver: { resolve: 7 } as never,
        }),
    ],
    [
      "unknown option key",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          scopes: "adapter",
        } as never),
    ],
    [
      "bad tool resolver",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: 7 as never,
        }),
    ],
    [
      "empty tool name",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: "",
        }),
    ],
    [
      "oversized tool name",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: "x".repeat(201),
        }),
    ],
    [
      "bad compatibility",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          compatibility: "strict" as never,
        }),
    ],
    [
      "bad scope",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          scope: "remote" as never,
        }),
    ],
    [
      "adapter scope without adapter id",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          scope: "adapter",
        }),
    ],
    [
      "general scope with adapter id",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          adapterId: "fixture",
        }),
    ],
    [
      "empty version",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          version: "",
        }),
    ],
    [
      "bad clock",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          clock: 7 as never,
        }),
    ],
    [
      "zero description bound",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          maxDescriptionChars: 0,
        }),
    ],
    [
      "oversized description bound",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          maxDescriptionChars: 2_001,
        }),
    ],
    [
      "zero summary bound",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          maxSummaryChars: 0,
        }),
    ],
    [
      "oversized summary bound",
      () =>
        createSkillCapabilityProvider({
          id: PROVIDER_ID,
          discovery: discoveryFor(fixture.registry, readerContext),
          executionToolName: TOOL_NAME,
          maxSummaryChars: 100_001,
        }),
    ],
  ];
  for (const [label, action] of cases) {
    assert.throws(
      () => action(),
      (error: unknown) =>
        isExtensionError(error) && error.code === "invalid_input",
      label,
    );
  }
});

test("availabilityReason is optional, bounded, and preserved by validation", () => {
  const provider = {
    id: PROVIDER_ID,
    kind: "capability",
    scope: "general",
    async search() {
      return {
        entries: [],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      };
    },
  } as CapabilityProvider;
  const descriptor: Record<string, unknown> = {
    id: "descriptor-1",
    ownerId: PROVIDER_ID,
    name: "move",
    description: "Move.",
    kind: "skill",
    availability: "unknown",
    usage: { type: "guide" },
  };
  const reason =
    "the game-version requirement matches, but no trusted execution binding proof is available in this session";

  const parsed = parseCapabilityDescriptor(provider, {
    ...descriptor,
    availabilityReason: reason,
  });
  assert.equal(parsed.availability, "unknown");
  assert.equal(parsed.availabilityReason, reason);
  assert.equal(parsed.unavailableReason, undefined);

  const boundary = parseCapabilityDescriptor(provider, {
    ...descriptor,
    availabilityReason: "x".repeat(2_000),
  });
  assert.equal(boundary.availabilityReason?.length, 2_000);

  const invalid: ReadonlyArray<{ label: string; value: unknown }> = [
    { label: "non-string availability reason", value: 1 },
    {
      label: "oversized availability reason",
      value: "x".repeat(2_001),
    },
  ];
  for (const entry of invalid) {
    assert.throws(
      () =>
        parseCapabilityDescriptor(provider, {
          ...descriptor,
          availabilityReason: entry.value,
        }),
      (error: unknown) =>
        isExtensionError(error) &&
        error.code === "provider_invalid_result" &&
        error.message.includes("availabilityReason"),
      entry.label,
    );
  }

  const wrongAvailability: ReadonlyArray<{
    readonly label: string;
    readonly value: Record<string, unknown>;
  }> = [
    {
      label: "availability reason on an available descriptor",
      value: {
        ...descriptor,
        availability: "available",
        availabilityReason: reason,
      },
    },
    {
      label: "availability reason alongside an unavailable reason",
      value: {
        ...descriptor,
        availability: "unavailable",
        unavailableReason: "tool missing",
        availabilityReason: reason,
      },
    },
  ];
  for (const entry of wrongAvailability) {
    assert.throws(
      () => parseCapabilityDescriptor(provider, entry.value),
      (error: unknown) =>
        isExtensionError(error) &&
        error.code === "provider_invalid_result" &&
        error.message.includes("availabilityReason"),
      entry.label,
    );
  }
});

test("INC-044: exact Base registrationId and providerRegistrationRevision distinguish upgraded active Base releases from superseded unbound ones", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const upgradedDef: SkillDefinitionInput = {
    ...baseDefinition(),
    version: "1.0.2",
    description: "Move to a nearby block (upgraded base release).",
  };
  const upgradedRef = refOf(upgradedDef);
  const v1View = await fixture.registry.getExact(fixture.refs.base, readerContext);
  await fixture.registry.registerBase(
    {
      definition: upgradedDef,
      providerRegistrationRevision: "rev-2",
      contract: { id: "fixture.move.exec", version: "1" },
      implementation: MOVE_BINDING,
      mutationId: "p7-base-upgrade-register",
      expectedRevision: v1View.aggregateRevision,
    },
    providerContext,
  );
  await fixture.registry.recordValidation(
    {
      ref: upgradedRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "p7-base-upgrade-validation",
      expectedRevision: v1View.aggregateRevision + 1,
    },
    providerContext,
  );
  await fixture.registry.publish(
    {
      target: { type: "base", ref: upgradedRef },
      mutationId: "p7-base-upgrade-publish",
      expectedRevision: v1View.aggregateRevision + 2,
    },
    publisherContext,
  );
  const v2View = await fixture.registry.getExact(upgradedRef, readerContext);
  const v2Reg = v2View.baseRegistration!;
  assert.notEqual(v2Reg.registrationId, v1View.baseRegistration!.registrationId);

  const discovery = discoveryFor(fixture.registry, readerContext, {
    scheme: "fixture-build",
    value: "r1",
  });

  const cases = [
    {
      label: "5-field live binding marks upgraded 1.0.2 available and superseded 1.0.0 unknown",
      binding: {
        ...MOVE_BINDING,
        registrationId: v2Reg.registrationId,
        providerRegistrationRevision: v2Reg.providerRegistrationRevision,
      },
      expectV1: "unknown",
      expectV2: "available",
      expectDerived: "available",
    },
    {
      label: "stale providerRegistrationRevision alone prevents false available",
      binding: {
        ...MOVE_BINDING,
        registrationId: v2Reg.registrationId,
        providerRegistrationRevision: "rev-stale",
      },
      expectV1: "unknown",
      expectV2: "unknown",
      expectDerived: "available",
    },
    {
      label: "legacy 3-field binding remains backward compatible for base and derived",
      binding: MOVE_BINDING,
      expectV1: "available",
      expectV2: "available",
      expectDerived: "available",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const service = serviceFor(
        providerFor(discovery, { executionBindings: [row.binding] }),
      );
      const page = await service.listCapabilities({}, service.createCallContext());
      const v1 = page.items.find(
        (item) => item.name === "move" && item.version === "1.0.0",
      );
      const v2 = page.items.find(
        (item) => item.name === "move" && item.version === "1.0.2",
      );
      const derived = page.items.find((item) => item.name === "harvest");
      assert.ok(v1 && v2 && derived, "expected both base versions and derived skill");
      assert.equal(v1.availability, row.expectV1, `${row.label}: v1`);
      if (row.expectV1 === "unknown") {
        assert.match(v1.availabilityReason ?? "", /no trusted execution binding proof/);
      }
      assert.equal(v2.availability, row.expectV2, `${row.label}: v2`);
      assert.equal(derived.availability, row.expectDerived, `${row.label}: derived`);
    });
  }

  for (const [label, badBinding] of [
    ["empty registrationId", { ...MOVE_BINDING, registrationId: "" }],
    ["non-string registrationId", { ...MOVE_BINDING, registrationId: 42 }],
    ["empty providerRegistrationRevision", { ...MOVE_BINDING, providerRegistrationRevision: "" }],
    ["non-string providerRegistrationRevision", { ...MOVE_BINDING, providerRegistrationRevision: null }],
  ] as const) {
    assert.throws(
      () =>
        providerFor(discovery, {
          executionBindings: [badBinding as never],
        }),
      (error: unknown) =>
        isExtensionError(error) && error.code === "invalid_input",
      label,
    );
  }
});
