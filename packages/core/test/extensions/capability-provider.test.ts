import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludens/capabilities/contracts";
import {
  createSkillDiscovery,
  decodeSkillDocumentId,
  encodeSkillDocumentId,
  SkillDiscoveryError,
  type SkillDiscovery,
  type SkillDiscoveryErrorCode,
  type SkillDiscoveryItem,
} from "@ludens/capabilities/discovery";
import {
  createSkillRegistry,
  type RegistryContext,
  type SkillDefinitionInput,
  type SkillRegistry,
} from "@ludens/capabilities/registry";
import { withContentHash } from "@ludens/capabilities/registry/content-hash";
import { createMemoryRegistryStore } from "@ludens/capabilities/storage/memory-store";
import { createCapabilityResolver } from "@ludens/core/extensions/capabilities.ts";
import { createSkillCapabilityProvider } from "@ludens/core/extensions/capability-provider.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludens/core/extensions/errors.ts";
import { createResourceService } from "@ludens/core/extensions/resources.ts";
import type {
  CapabilityDescriptor,
  CapabilityProvider,
  ResourceCallContext,
} from "@ludens/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  encodeDocumentIdentity,
} from "@ludens/core/extensions/validation.ts";
import type { ToolRegistry } from "@ludens/core/tools/registry.ts";

import { TEST_ACCESS } from "./helpers.ts";
import { resourceView, TEST_LIMITS } from "./resource-helpers.ts";

const PROVIDER_ID = "fixture.skills";
const TOOL_NAME = "fixture.skill.execute";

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
      implementation: {
        implementationId: "fixture.move.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.move",
      },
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

  const privateCandidate = derivedDefinition(baseRef);
  await registry.createCandidate(
    {
      definition: {
        ...privateCandidate,
        skillId: "build",
        version: "0.1.0",
      } as SkillDefinitionInput,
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
        implementation: {
          implementationId: "fixture.craft.impl",
          implementationVersion: "1",
          bindingKey: "binding:fixture.craft",
        },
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

test("P7 read refuses latest and mismatched anchors instead of falling back", async (t) => {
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

  await expectExtensionCode(
    () =>
      service.read(
        { ref: harvest.documentRef!, mode: "latest" },
        call,
      ),
    "unsupported_operation",
    "latest read",
  );
  assert.equal(
    await service.read(
      {
        ref: { ...harvest.documentRef!, version: "9.9.9" },
        mode: "exact",
      },
      call,
    ),
    null,
    "version anchor mismatch",
  );
  assert.equal(
    await service.read(
      {
        ref: {
          ...harvest.documentRef!,
          contentHash: `sha256:${"f".repeat(64)}`,
        },
        mode: "exact",
      },
      call,
    ),
    null,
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

test("P7 availability reflects compatibility and registered tool state", async (t) => {
  const fixture = await createFixture();
  t.after(() => fixture.registry.close());

  const compatible = serviceFor(
    providerFor(
      discoveryFor(fixture.registry, readerContext, {
        scheme: "fixture-build",
        value: "r1",
      }),
    ),
  );
  const compatiblePage = await compatible.listCapabilities(
    {},
    compatible.createCallContext(),
  );
  assert.deepEqual(
    compatiblePage.items.map((item) => item.availability),
    ["unknown", "unknown"],
    "compatible does not become executable",
  );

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
        item.unavailableReason?.includes("game-version") === true,
    ),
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
      (item) => item.availability === "unknown",
    ),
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
    registeredPage.items.every((item) => item.availability === "unknown"),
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
        item.unavailableReason?.includes("not available") === true,
    ),
  );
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
