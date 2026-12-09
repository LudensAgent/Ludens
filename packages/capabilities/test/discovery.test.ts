import assert from "node:assert/strict";
import { test } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import {
  createSkillDiscovery,
  SkillDiscoveryError,
} from "@ludensagent/capabilities/discovery";
import {
  compareCodePoints,
  compareSkillRefs,
  searchRank,
} from "@ludensagent/capabilities/discovery/matching";
import {
  decodeSkillDocumentId,
  readCatalogEntry,
  toDiscoveryItem,
} from "@ludensagent/capabilities/discovery/projection";
import {
  RegistryError,
  type RegistryContext,
  type SkillRegistry,
} from "@ludensagent/capabilities/registry";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";

import {
  agentContext,
  baseDefinition,
  createDiscoveryFixture,
  creatorContext,
  derivedDefinition,
  discoveryWith,
  expectDiscoveryCode,
  findSummary,
  itemKeys,
  lifecycleContext,
  providerContext,
  readerContext,
  refKey,
  refOf,
} from "./discovery-helpers.ts";

function withOverrides(
  registry: SkillRegistry,
  overrides: Partial<SkillRegistry>,
): SkillRegistry {
  return { ...registry, ...overrides };
}

test("default list shows active base and published derived with exact facts", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });

  const page = await discovery.list({});
  assert.equal(page.completeness, "complete");
  assert.equal(page.truncated, false);
  assert.deepEqual(page.issues, []);
  assert.deepEqual(itemKeys(page), [
    refKey(fixture.refs.derived),
    refKey(fixture.refs.base),
    refKey(fixture.refs.otherNamespaceBase),
  ]);

  const derived = page.items[0];
  assert.equal(derived.kind, "derived");
  assert.equal(derived.release?.status, "active");
  assert.equal(derived.release?.isDefault, true);
  assert.equal(derived.candidate, null, "reader cannot see candidates");
  assert.equal(derived.owner.registration, null);
  assert.equal(derived.owner.candidateOwnerId, null);
  assert.deepEqual(derived.dependencyRefs, [fixture.refs.base]);
  assert.deepEqual(derived.lineageSources, [fixture.refs.base]);
  assert.equal(derived.candidateValidationStatus, undefined);
  assert.equal(derived.requiredImplementations, undefined);
  assert.deepEqual(
    derived.compatibility,
    { status: "unknown", reason: "actual_version_unavailable" },
  );
  assert.equal(
    refKey(decodeSkillDocumentId(derived.documentId) ?? derived.ref),
    refKey(derived.ref),
  );
  assert.equal(derived.ref.contentHash.length, 71);

  const base = page.items[1];
  assert.equal(base.kind, "base");
  assert.equal(base.owner.registration?.providerId, "provider-1");
  assert.equal(base.owner.registration?.registeredBy, "provider-1");
  assert.equal(base.owner.registration?.source, "fixture");
  assert.equal(
    base.owner.registration?.implementation.bindingKey,
    "binding:fixture.move",
  );
  assert.equal(base.release?.status, "active");
  assert.deepEqual(base.dependencyRefs, []);
  assert.equal(base.lineageSources, undefined);
});

test("discovery projects bindings only for compatible and validated dependency closures", async (t) => {
  const { registry, refs } = await createDiscoveryFixture();
  t.after(() => registry.close());

  const binding = {
    bindingKey: "binding:fixture.move",
    implementationId: "fixture.move.impl",
    implementationVersion: "1",
  };
  const otherBinding = {
    bindingKey: "binding:other.farm",
    implementationId: "other.farm.impl",
    implementationVersion: "1",
  };
  const actualGameVersion = { scheme: "fixture-build", value: "r1" };
  const discovery = discoveryWith(registry, { registryContext: agentContext, actualGameVersion });
  const create = async (
    skillId: string,
    dependencyRefs: readonly SkillRef[],
    statuses: readonly ("passed" | "failed")[],
    namespace = "fixture.game",
  ) => {
    const definition = derivedDefinition({
      namespace,
      skillId,
      dependencyRefs,
      lineage: { relation: "derived-from", sources: [refs.base] },
    });
    await registry.createCandidate({
      definition,
      changeSummary: "discovery dependency fixture",
      mutationId: `create-${skillId}`,
      expectedRevision: 0,
    }, agentContext);
    const ref = refOf(definition);
    for (const [index, status] of statuses.entries()) {
      await registry.recordValidation({
        ref,
        validatorId: "validator-1",
        validatorVersion: "1",
        status,
        mutationId: `validation-${skillId}-${index}`,
        expectedRevision: index + 1,
      }, providerContext);
    }
    return ref;
  };

  const middle = await create(
    "middle",
    [refs.derived, refs.otherNamespaceBase],
    ["passed"],
    "other.game",
  );
  const rootDependencies = [middle, refs.base];
  const root = await create("root", rootDependencies, ["failed", "passed"]);
  const pure = await create("pure", [], ["passed"]);
  const failed = await create("failed", [], ["passed", "failed"]);
  const blocked = await create("blocked", [failed], ["passed"]);
  const revoked = await create("revoked", [refs.revokedBase], ["passed"]);
  const unvalidated = await create("unvalidated", [refs.travelHead], ["passed"]);

  const query = { kind: "derived", namespaces: ["fixture.game"], includeCandidates: true } as const;
  const page = await discovery.list(query);
  for (const [ref, status, implementations] of [
    [root, "passed", [binding, otherBinding]],
    [pure, "passed", []],
    [failed, "failed", undefined],
    [blocked, "passed", undefined],
    [revoked, "passed", undefined],
    [unvalidated, "passed", undefined],
    [refs.travelHead, "none", undefined],
    [refs.derived, "passed", [binding]],
  ] as const) {
    const item = page.items.find((item) => refKey(item.ref) === refKey(ref));
    assert.ok(item, ref.skillId);
    assert.equal(item.candidateValidationStatus, status, ref.skillId);
    assert.deepEqual(item.requiredImplementations, implementations, ref.skillId);
  }

  const scopedPage = await discoveryWith(registry, {
    registryContext: { ...agentContext, readableNamespaces: ["fixture.game"] },
    actualGameVersion,
  }).list(query);
  const scopedRoot = scopedPage.items.find((item) => refKey(item.ref) === refKey(root));
  assert.ok(scopedRoot);
  assert.equal(scopedRoot.requiredImplementations, undefined, "the middle dependency is unreadable");

  const hydrated = await readCatalogEntry(registry, agentContext, root);
  assert.ok(hydrated);
  const item = toDiscoveryItem(hydrated, actualGameVersion);
  assert.deepEqual(item.dependencyRefs, rootDependencies);
  assert.deepEqual(item.lineageSources, [refs.base]);
  assert.deepEqual(item.requiredImplementations, [binding, otherBinding]);
  assert.ok(Object.isFrozen(item.requiredImplementations));
  assert.ok(Object.isFrozen(item.requiredImplementations?.[0]));
  const incompatible = toDiscoveryItem(hydrated, { ...actualGameVersion, value: "r2" });
  assert.equal(incompatible.compatibility.status, "compatible", "the root supports r2");
  assert.equal(incompatible.requiredImplementations, undefined, "the base requires r1");

  const published = await registry.getExact(refs.derived, agentContext);
  const trial = await registry.getEvidenceRecord(published.releases[0].trialRecordIds[0], agentContext);
  assert.ok(trial && "trialId" in trial);
  for (const [label, getEvidenceRecord] of [
    ["missing", async () => null],
    ["wrong type", async () => trial],
    ["unreadable", async () => { throw new Error("evidence store unavailable"); }],
  ] as const) {
    const evidenceRegistry = withOverrides(registry, { getEvidenceRecord });
    const page = await discoveryWith(evidenceRegistry, {
      registryContext: agentContext,
      actualGameVersion,
    }).list(query);
    const item = page.items.find((item) => refKey(item.ref) === refKey(root));
    assert.ok(item?.candidate, label);
    assert.equal(item.candidateValidationStatus, undefined, label);
    assert.equal(item.requiredImplementations, undefined, label);
    const released = page.items.find((item) => refKey(item.ref) === refKey(refs.derived));
    assert.deepEqual(released?.requiredImplementations, [binding], label);
  }

  await registry.disable({
    ref: refs.base,
    reason: "fixture unavailable",
    mutationId: "disable-base",
    expectedRevision: 7,
  }, lifecycleContext);
  const disabledPage = await discovery.list(query);
  const disabledRoot = disabledPage.items.find((item) => refKey(item.ref) === refKey(root));
  assert.ok(disabledRoot);
  assert.equal(disabledRoot.requiredImplementations, undefined);
});

test("discovery bounds dependency depth and node count and rejects cycles", async (t) => {
  const { registry, refs } = await createDiscoveryFixture();
  t.after(() => registry.close());
  const derived = await registry.getExact(refs.derived, readerContext);
  const base = await registry.getExact(refs.base, readerContext);
  const nodes = Array.from({ length: 65 }, (_, index) => ({
    ...refs.base,
    skillId: `node-${index}`,
  }));
  const chain = new Map(nodes.slice(0, 16).map(
    (node, index) => [node.skillId, [nodes[index + 1]]] as const,
  ));
  const actualGameVersion = { scheme: "fixture-build", value: "r1" };
  const cases = [
    { label: "64 nodes", roots: nodes.slice(0, 64), edges: new Map(), reads: 64, bindings: 1 },
    { label: "65 nodes", roots: nodes, edges: new Map(), reads: 64 },
    { label: "16 edges", roots: [nodes[1]], edges: chain, reads: 16, bindings: 1 },
    { label: "17 edges", roots: [nodes[0]], edges: chain, reads: 16 },
    { label: "shared subtree beyond depth limit", roots: [nodes[15], nodes[0]], edges: chain, reads: 17 },
    { label: "cycle", roots: [nodes[0]], edges: new Map([[nodes[0].skillId, [nodes[0]]]]), reads: 1 },
  ];
  for (const { label, roots, edges, reads, bindings } of cases) {
    let dependencyReads = 0;
    const projected = withOverrides(registry, {
      async getExact(ref) {
        if (refKey(ref) === refKey(refs.derived)) {
          return { ...derived, definition: { ...derived.definition, dependencyRefs: roots } };
        }
        dependencyReads += 1;
        const children = edges.get(ref.skillId);
        return children === undefined
          ? {
              ...base,
              definition: { ...base.definition, ...ref },
              releases: [],
            }
          : {
              ...derived,
              definition: { ...derived.definition, ...ref, dependencyRefs: children },
            };
      },
    });
    const entry = await readCatalogEntry(projected, readerContext, refs.derived);
    assert.ok(entry, label);
    assert.equal(toDiscoveryItem(entry, actualGameVersion).requiredImplementations?.length, bindings, label);
    assert.equal(dependencyReads, reads, label);
  }
});

test("candidate and inactive visibility follow trusted authorization", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const reader = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  assert.equal(
    itemKeys(await reader.list({ includeCandidates: true })).includes(
      refKey(fixture.refs.privateCandidate),
    ),
    false,
    "reader must not see another actor's private candidate",
  );

  const creator = discoveryWith(fixture.registry, {
    registryContext: creatorContext,
  });
  const creatorPage = await creator.list({ includeCandidates: true });
  assert.ok(
    itemKeys(creatorPage).includes(refKey(fixture.refs.privateCandidate)),
    "creator sees their own candidate",
  );
  assert.equal(
    itemKeys(creatorPage).includes(refKey(fixture.refs.travelHead)),
    false,
    "creator does not see another actor's candidate",
  );

  const agent = discoveryWith(fixture.registry, {
    registryContext: agentContext,
  });
  const agentPage = await agent.list({ includeCandidates: true });
  assert.ok(itemKeys(agentPage).includes(refKey(fixture.refs.privateCandidate)));
  assert.ok(itemKeys(agentPage).includes(refKey(fixture.refs.travelHead)));
  assert.equal(
    itemKeys(agentPage).includes(refKey(fixture.refs.travelSuperseded)),
    false,
    "superseded candidate is not projected as the open head by default",
  );

  const inactive = await reader.list({ includeInactive: true });
  const inactiveKeys = itemKeys(inactive);
  assert.ok(inactiveKeys.includes(refKey(fixture.refs.deprecatedBase)));
  assert.ok(inactiveKeys.includes(refKey(fixture.refs.revokedBase)));
  assert.equal(
    inactive.items.find(
      (item) => refKey(item.ref) === refKey(fixture.refs.deprecatedBase),
    )?.release?.status,
    "deprecated",
  );
  assert.equal(
    inactive.items.find(
      (item) => refKey(item.ref) === refKey(fixture.refs.revokedBase),
    )?.release?.status,
    "revoked",
  );

  const full = await agent.list({
    includeCandidates: true,
    includeInactive: true,
  });
  const superseded = full.items.find(
    (item) => refKey(item.ref) === refKey(fixture.refs.travelSuperseded),
  );
  assert.equal(superseded?.candidate?.status, "superseded");
  assert.equal(
    full.items.find(
      (item) => refKey(item.ref) === refKey(fixture.refs.travelHead),
    )?.candidate?.status,
    "open",
  );
});

test("namespace scope, namespace filters, and kind filters are enforced", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const scoped = discoveryWith(fixture.registry, {
    registryContext: readerContext,
    namespaceScope: ["fixture.game"],
  });
  const scopedPage = await scoped.list({});
  assert.deepEqual(itemKeys(scopedPage), [
    refKey(fixture.refs.derived),
    refKey(fixture.refs.base),
  ]);
  assert.equal(
    await scoped.read(fixture.refs.otherNamespaceBase),
    null,
    "exact read honors the trusted namespace scope",
  );
  assert.ok(await scoped.read(fixture.refs.base) !== null);
  assert.deepEqual(
    itemKeys(await scoped.search({ query: "", namespaces: ["other.game"] })),
    [],
    "query cannot widen the trusted namespace scope",
  );

  const unscoped = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  assert.deepEqual(
    itemKeys(await unscoped.search({ query: "", namespaces: ["other.game"] })),
    [refKey(fixture.refs.otherNamespaceBase)],
  );
  assert.deepEqual(
    itemKeys(await unscoped.list({ kind: "derived" })),
    [refKey(fixture.refs.derived)],
  );
  assert.deepEqual(
    itemKeys(await unscoped.list({ kind: "base" })),
    [refKey(fixture.refs.base), refKey(fixture.refs.otherNamespaceBase)],
  );
});

test("search is deterministic and ranks exact identity before description", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });

  assert.deepEqual(itemKeys(await discovery.search({ query: "harvest" })), [
    refKey(fixture.refs.derived),
  ]);
  assert.deepEqual(itemKeys(await discovery.search({ query: "fixture.game" })), [
    refKey(fixture.refs.derived),
    refKey(fixture.refs.base),
  ]);
  assert.deepEqual(itemKeys(await discovery.search({ query: "near" })), [
    refKey(fixture.refs.derived),
    refKey(fixture.refs.base),
  ]);
  assert.deepEqual(itemKeys(await discovery.search({ query: "block" })), [
    refKey(fixture.refs.base),
  ]);
  assert.deepEqual(itemKeys(await discovery.search({ query: "unknown-term" })), []);
  assert.deepEqual(itemKeys(await discovery.search({ query: "!!!" })), []);

  assert.deepEqual(
    itemKeys(await discovery.search({ query: "harvest fixture" })),
    [refKey(fixture.refs.derived)],
    "a partial multi-term match still returns candidates",
  );
  assert.deepEqual(itemKeys(await discovery.search({})), itemKeys(await discovery.list({})));

  const first = await discovery.search({ query: "" });
  const second = await discovery.search({ query: "" });
  assert.deepEqual(itemKeys(first), itemKeys(second));
  assert.deepEqual(itemKeys(first), itemKeys(await discovery.list({})));
});

test("trusted game version produces compatible, incompatible, and unknown facts", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const compatible = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
  }).list({});
  assert.ok(
    compatible.items.every((item) => item.compatibility.status === "compatible"),
  );

  const incompatible = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r9" },
  }).list({ compatibility: "all" });
  assert.ok(
    incompatible.items.every(
      (item) =>
        item.compatibility.status === "incompatible" &&
        item.compatibility.reason === "version_mismatch",
    ),
  );

  const schemeMismatch = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "other-scheme", value: "r1" },
  }).list({});
  assert.ok(
    schemeMismatch.items.every(
      (item) =>
        item.compatibility.status === "unknown" &&
        item.compatibility.reason === "version_scheme_mismatch",
    ),
  );
});

test("exact read returns definition facts, status, lineage, evidence, and identity", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: agentContext,
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
  });

  const document = await discovery.read(fixture.refs.derived);
  assert.ok(document !== null);
  assert.equal(refKey(document.ref), refKey(fixture.refs.derived));
  assert.equal(document.kind, "derived");
  assert.deepEqual(document.compatibility, { status: "compatible" });
  assert.equal(document.release?.status, "active");
  assert.equal(document.candidate?.status, "open");
  assert.equal(document.candidate?.candidateRevision, 1);
  assert.equal(document.owner.candidateOwnerId, "agent-1");
  assert.deepEqual(document.lineage?.sources, [fixture.refs.base]);
  assert.equal(document.lineage?.relation, "derived-from");
  assert.deepEqual(document.dependencyRefs, [fixture.refs.base]);
  assert.ok(document.evidence.releaseValidationRecordIds.length > 0);
  assert.ok(document.evidence.releaseTrialRecordIds.length > 0);
  assert.ok(document.evidence.candidateValidationRecordIds.length > 0);
  assert.ok(document.evidence.candidateTrialRecordIds.length > 0);
  assert.equal(document.execution.type, "derived");
  assert.match(document.content, /fixture\.game\/harvest@1\.0\.0/);
  assert.match(document.content, /Compatibility: compatible/);
  assert.equal(document.truncated, false);
  assert.equal(
    refKey(decodeSkillDocumentId(document.documentId) ?? document.ref),
    refKey(document.ref),
  );

  const readerDocument = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
  }).read(fixture.refs.derived);
  assert.equal(readerDocument?.release?.status, "active");
  assert.equal(readerDocument?.candidate, null);
  assert.equal(
    readerDocument?.evidence.candidateValidationRecordIds.length,
    0,
    "candidate evidence stays hidden from an unauthorized reader",
  );

  const baseDocument = await discovery.read(fixture.refs.base);
  assert.equal(baseDocument?.kind, "base");
  assert.equal(baseDocument?.lineage, null);
  assert.equal(baseDocument?.execution.type, "base");
});

test("exact read preserves inactive history and never falls back to latest", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });

  const deprecated = await discovery.read(fixture.refs.deprecatedBase);
  assert.equal(deprecated?.release?.status, "deprecated");
  const revoked = await discovery.read(fixture.refs.revokedBase);
  assert.equal(revoked?.release?.status, "revoked");
  const oldBase = await discovery.read(fixture.refs.base);
  assert.ok(oldBase !== null, "old exact version remains readable");

  assert.equal(
    await discovery.read({
      ...fixture.refs.base,
      contentHash: `sha256:${"f".repeat(64)}`,
    }),
    null,
    "unknown content identity is not found",
  );
  await expectDiscoveryCode(
    () =>
      discovery.read({
        ...fixture.refs.base,
        version: "latest",
      } as unknown as SkillRef),
    "invalid_input",
    "latest is rejected",
  );
  await expectDiscoveryCode(
    () =>
      discovery.read({
        namespace: "fixture.game",
        skillId: "move",
      } as unknown as SkillRef),
    "invalid_input",
    "incomplete ref is rejected",
  );
  await expectDiscoveryCode(
    () =>
      discovery.read({
        ...fixture.refs.base,
        contentHash: "not-a-hash",
      }),
    "invalid_input",
    "malformed content hash is rejected",
  );
});

test("private candidates are readable only by authorized actors", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const creator = await discoveryWith(fixture.registry, {
    registryContext: creatorContext,
  }).read(fixture.refs.privateCandidate);
  assert.equal(creator?.release, null);
  assert.equal(creator?.candidate?.status, "open");
  assert.equal(creator?.owner.candidateOwnerId, "creator-1");

  const reader = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
  }).read(fixture.refs.privateCandidate);
  assert.equal(reader, null);
});

test("document content is bounded while identity and evidence stay complete", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(
    fixture.registry,
    { registryContext: agentContext },
    { maxDocumentChars: 40, maxArtifactChars: 4 },
  );

  const document = await discovery.read(fixture.refs.derived);
  assert.ok(document !== null);
  assert.equal(document.truncated, true);
  assert.match(document.content, /\[truncated\]$/);
  assert.equal(refKey(document.ref), refKey(fixture.refs.derived));
  assert.ok(document.evidence.releaseValidationRecordIds.length > 0);
  assert.equal(document.execution.type, "derived");
  if (document.execution.type === "derived") {
    assert.equal(document.execution.artifact.contentTruncated, true);
    assert.equal(document.execution.artifact.content, '{"se');
  }
});

test("catalog size limits fail closed instead of silently dropping entries", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(
    fixture.registry,
    { registryContext: readerContext },
    { maxCatalogEntries: 1 },
  );

  await expectDiscoveryCode(
    () => discovery.list({}),
    "catalog_limit_exceeded",
    "authorized catalog exceeds the bound",
  );
});

test("registry read failures do not become an empty successful catalog", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const derivedSummary = findSummary(summaries, "harvest");

  const failingCatalog = withOverrides(fixture.registry, {
    async listAuthorized() {
      throw new RegistryError("storage_io_error", "catalog unavailable", {
        retryable: true,
      });
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(failingCatalog, {
        registryContext: readerContext,
      }).list({}),
    "read_unavailable",
    "catalog read failure",
  );

  const failingHydration = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getExact() {
      throw new RegistryError("storage_io_error", "read unavailable", {
        retryable: true,
      });
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(failingHydration, {
        registryContext: readerContext,
      }).list({}),
    "read_unavailable",
    "all hydration failures",
  );

  const baseView = await fixture.registry.getExact(
    fixture.refs.base,
    readerContext,
  );
  const partial = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getExact(ref: SkillRef) {
      if (refKey(ref) === refKey(fixture.refs.base)) {
        return baseView;
      }
      throw new RegistryError("storage_io_error", "read unavailable", {
        retryable: true,
      });
    },
  });
  const partialPage = await discoveryWith(partial, {
    registryContext: readerContext,
  }).list({});
  assert.equal(partialPage.completeness, "partial");
  assert.equal(partialPage.truncated, true);
  assert.equal(partialPage.nextCursor, undefined);
  assert.deepEqual(itemKeys(partialPage), [refKey(fixture.refs.base)]);
  assert.equal(partialPage.issues[0]?.code, "read_unavailable");
});

test("catalog changes during projection are reported as partial", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const derivedSummary = findSummary(summaries, "harvest");
  let revisionCalls = 0;
  const changed = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getCatalogRevision() {
      revisionCalls += 1;
      return revisionCalls;
    },
  });

  const page = await discoveryWith(changed, {
    registryContext: readerContext,
  }).list({});
  assert.equal(page.completeness, "partial");
  assert.equal(page.truncated, true);
  assert.equal(page.nextCursor, undefined);
  assert.ok(page.issues.some((issue) => issue.code === "catalog_changed"));
});

test("identity and candidate changes during hydration are bounded issues", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const derivedSummary = findSummary(summaries, "harvest");
  const derivedView = await fixture.registry.getExact(
    fixture.refs.derived,
    readerContext,
  );

  const mismatched = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getExact(ref: SkillRef) {
      if (refKey(ref) === refKey(fixture.refs.base)) {
        return derivedView;
      }
      return derivedView;
    },
  });
  const mismatchPage = await discoveryWith(mismatched, {
    registryContext: readerContext,
  }).list({});
  assert.equal(mismatchPage.completeness, "partial");
  assert.ok(
    mismatchPage.issues.some(
      (issue) => issue.code === "record_changed_during_read",
    ),
  );

  const candidateFailure = withOverrides(fixture.registry, {
    async getCandidate() {
      throw new RegistryError("storage_io_error", "candidate unavailable", {
        retryable: true,
      });
    },
  });
  const candidatePage = await discoveryWith(candidateFailure, {
    registryContext: agentContext,
  }).list({ includeCandidates: true });
  const harvest = candidatePage.items.find(
    (item) => refKey(item.ref) === refKey(fixture.refs.derived),
  );
  assert.equal(harvest?.candidate, null);
  assert.equal(candidatePage.completeness, "partial");
  assert.ok(
    candidatePage.issues.some((issue) => issue.code === "read_unavailable"),
  );

  const travelCandidate = await fixture.registry.getCandidate(
    "fixture.game",
    "travel",
    2,
    agentContext,
  );
  const candidateMismatch = withOverrides(fixture.registry, {
    async getCandidate() {
      return travelCandidate;
    },
  });
  const mismatchCandidatePage = await discoveryWith(candidateMismatch, {
    registryContext: agentContext,
  }).list({ includeCandidates: true });
  assert.ok(
    mismatchCandidatePage.issues.some(
      (issue) => issue.code === "record_changed_during_read",
    ),
  );
});

test("exact read maps registry failures without inventing documents", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const failing = withOverrides(fixture.registry, {
    async getExact() {
      throw new RegistryError("storage_io_error", "read unavailable", {
        retryable: true,
      });
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(failing, { registryContext: readerContext }).read(
        fixture.refs.base,
      ),
    "read_unavailable",
    "exact read storage failure",
  );

  const denied = withOverrides(fixture.registry, {
    async getCandidate() {
      throw new RegistryError("permission_denied", "candidate denied");
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(denied, { registryContext: agentContext }).read(
        fixture.refs.derived,
      ),
    "permission_denied",
    "candidate read denial",
  );

  const catalogDenied = withOverrides(fixture.registry, {
    async listAuthorized() {
      throw new RegistryError("storage_io_error", "catalog denied", {
        retryable: true,
      });
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(catalogDenied, { registryContext: readerContext }).read(
        fixture.refs.base,
      ),
    "read_unavailable",
    "exact read candidate lookup failure",
  );

  const travelCandidate = await fixture.registry.getCandidate(
    "fixture.game",
    "travel",
    2,
    agentContext,
  );
  const mismatchedCandidate = withOverrides(fixture.registry, {
    async getCandidate() {
      return travelCandidate;
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(mismatchedCandidate, {
        registryContext: agentContext,
      }).read(fixture.refs.derived),
    "record_changed_during_read",
    "exact read candidate identity drift",
  );
});

test("discovery construction validates trusted context and limits once", () => {
  const cases: Array<[string, () => unknown]> = [
    ["missing options", () => createSkillDiscovery(undefined as never)],
    [
      "missing registry methods",
      () =>
        createSkillDiscovery({
          registry: {} as SkillRegistry,
          context: { registryContext: readerContext },
        }),
    ],
    [
      "null registry",
      () =>
        createSkillDiscovery({
          registry: null as never,
          context: { registryContext: readerContext },
        }),
    ],
    [
      "missing context",
      () =>
        createSkillDiscovery({
          registry: {} as SkillRegistry,
          context: undefined as never,
        }),
    ],
    [
      "array context",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: [] as never,
        }),
    ],
    [
      "non-object registry context",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: { registryContext: "trusted" as never },
        }),
    ],
    [
      "unknown registry context key",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              readableNamespace: ["fixture.game"],
            } as never,
          },
        }),
    ],
    [
      "unknown trusted context key",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            namespaceScopes: ["fixture.game"],
          } as never,
        }),
    ],
    [
      "unknown discovery option key",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: { registryContext: readerContext },
          limit: 1,
        } as never),
    ],
    [
      "unknown actual version key",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            actualGameVersion: {
              scheme: "fixture-build",
              value: "r1",
              extra: true,
            },
          } as never,
        }),
    ],
    [
      "sparse namespace scope",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            namespaceScope: new Array(2),
          } as never,
        }),
    ],
    [
      "unknown limit key",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: { registryContext: readerContext },
          limits: { maxCatalogEntires: 5 } as never,
        }),
    ],
    [
      "unsupported permission",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              permissions: ["registry.read", "registry.teleport"] as never,
            },
          },
        }),
    ],
    [
      "non-string permission",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              permissions: [7 as never],
            },
          },
        }),
    ],
    [
      "empty source",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: { ...readerContext, source: "" },
          },
        }),
    ],
    [
      "non-array readable namespaces",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              readableNamespaces: "fixture.game" as never,
            },
          },
        }),
    ],
    [
      "bad actor",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: { ...readerContext, actorId: "" },
          },
        }),
    ],
    [
      "non-array permissions",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              permissions: "registry.read" as never,
            },
          },
        }),
    ],
    [
      "empty provider id",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: { ...readerContext, providerId: "" },
          },
        }),
    ],
    [
      "bad readable namespaces",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: {
              ...readerContext,
              readableNamespaces: [1] as never,
            },
          },
        }),
    ],
    [
      "bad actual version",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            actualGameVersion: { scheme: "", value: "r1" },
          },
        }),
    ],
    [
      "non-object actual version",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            actualGameVersion: "r1" as never,
          },
        }),
    ],
    [
      "bad namespace scope",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            namespaceScope: [""],
          },
        }),
    ],
    [
      "non-array namespace scope",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: {
            registryContext: readerContext,
            namespaceScope: "fixture.game" as never,
          },
        }),
    ],
    [
      "non-object limits",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: { registryContext: readerContext },
          limits: [] as never,
        }),
    ],
    [
      "zero page size",
      () =>
        createSkillDiscovery({
          registry: fakeRegistryShape(),
          context: { registryContext: readerContext },
          limits: { maxPageSize: 0 },
        }),
    ],
  ];

  for (const [label, action] of cases) {
    assert.throws(
      () => action(),
      (error: unknown) =>
        error instanceof SkillDiscoveryError && error.code === "invalid_input",
      label,
    );
  }
});

function fakeRegistryShape(): SkillRegistry {
  return {
    getExact: async () => {
      throw new Error("unused");
    },
    getCandidate: async () => {
      throw new Error("unused");
    },
    listAuthorized: async () => [],
    getCatalogRevision: async () => 0,
  } as unknown as SkillRegistry;
}

test("document identity decoding rejects non-Skill values", () => {
  assert.equal(decodeSkillDocumentId("not-a-skill-document"), null);
  assert.equal(decodeSkillDocumentId("skill.bm90LWpzb24"), null);
  const encode = (value: unknown): string =>
    `skill.${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;
  assert.equal(decodeSkillDocumentId(encode([1, 2, 3, 4])), null);
  assert.equal(
    decodeSkillDocumentId(
      encode([
        "fixture.game",
        "move",
        "latest",
        `sha256:${"0".repeat(64)}`,
      ]),
    ),
    null,
  );
});

test("code point ordering is stable for prefixes and non-BMP characters", () => {
  assert.equal(compareCodePoints("a", "b"), -1);
  assert.equal(compareCodePoints("b", "a"), 1);
  assert.equal(compareCodePoints("a", "a"), 0);
  assert.equal(compareCodePoints("a", "ab"), -1);
  assert.equal(compareCodePoints("\u{1F600}", "￿"), 1);

  const base = {
    namespace: "fixture.game",
    skillId: "move",
    version: "1.0.0",
    contentHash: `sha256:${"0".repeat(64)}`,
  };
  assert.equal(compareSkillRefs(base, base), 0);
  assert.equal(
    compareSkillRefs(base, { ...base, contentHash: `sha256:${"1".repeat(64)}` }),
    -1,
  );
  assert.equal(
    compareSkillRefs({ ...base, version: "2.0.0" }, base),
    1,
  );
});

test("a registered but unpublished base is discoverable with no record time", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const definition = baseDefinition({
    skillId: "craft",
    description: "Craft a simple tool.",
  });
  const hashed = withContentHash(definition);
  const ref = {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
  await fixture.registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.craft.exec", version: "1" },
      implementation: {
        implementationId: "fixture.craft.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.craft",
      },
      mutationId: "m-craft-register",
      expectedRevision: 0,
    },
    providerContext,
  );

  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  const page = await discovery.list({ kind: "base" });
  const item = page.items.find((entry) => refKey(entry.ref) === refKey(ref));
  assert.ok(item !== undefined, "registered base is visible");
  assert.equal(item.release, null);
  assert.equal(item.candidate, null);
  assert.equal(item.createdAt, undefined, "no record time is not 1970");

  const document = await discovery.read(ref);
  assert.equal(document?.createdAt, undefined);
  assert.match(document?.content ?? "", /Release: none/);
});

test("invalid record timestamps are omitted instead of failing the page", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const baseView = await fixture.registry.getExact(
    fixture.refs.base,
    readerContext,
  );
  const invalidTime = {
    ...baseView,
    releases: baseView.releases.map((release) => ({
      ...release,
      publishedAt: "not-a-date",
    })),
  };
  const fake = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary];
    },
    async getExact() {
      return invalidTime;
    },
  });
  const page = await discoveryWith(fake, {
    registryContext: readerContext,
  }).list({});
  assert.equal(page.items[0]?.createdAt, undefined);
});

test("not-found summaries, revision failures, and identity drift are bounded", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const derivedSummary = findSummary(summaries, "harvest");
  const baseView = await fixture.registry.getExact(
    fixture.refs.base,
    readerContext,
  );

  const missing = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getExact(ref: SkillRef) {
      if (refKey(ref) === refKey(fixture.refs.base)) {
        return baseView;
      }
      throw new RegistryError("not_found", "summary disappeared");
    },
  });
  const missingPage = await discoveryWith(missing, {
    registryContext: readerContext,
  }).list({});
  assert.equal(missingPage.completeness, "partial");
  assert.ok(
    missingPage.issues.some(
      (issue) => issue.code === "record_changed_during_read",
    ),
  );

  let revisionCalls = 0;
  const revisionFails = withOverrides(fixture.registry, {
    async getCatalogRevision() {
      revisionCalls += 1;
      if (revisionCalls > 1) {
        throw new Error("catalog revision read failed");
      }
      return 1;
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(revisionFails, { registryContext: readerContext }).list({}),
    "read_unavailable",
    "catalog revision read failure",
  );

  const identityDrift = withOverrides(fixture.registry, {
    async getExact() {
      return baseView;
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(identityDrift, { registryContext: readerContext }).read({
        ...fixture.refs.derived,
        contentHash: fixture.refs.base.contentHash,
      }),
    "record_changed_during_read",
    "read identity drift",
  );
});

test("an authorized candidate that disappears fails closed instead of reading as absent", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const missingCandidate = withOverrides(fixture.registry, {
    async getCandidate() {
      throw new RegistryError("not_found", "candidate vanished");
    },
  });
  await expectDiscoveryCode(
    () =>
      discoveryWith(missingCandidate, {
        registryContext: agentContext,
      }).read(fixture.refs.derived),
    "record_changed_during_read",
    "exact read of a vanished candidate",
  );

  const page = await discoveryWith(missingCandidate, {
    registryContext: agentContext,
  }).list({ includeCandidates: true });
  assert.equal(page.completeness, "partial");
  const derived = page.items.find(
    (item) => refKey(item.ref) === refKey(fixture.refs.derived),
  );
  assert.equal(derived?.candidate, null);
  assert.ok(
    page.issues.some(
      (issue) => issue.code === "record_changed_during_read",
    ),
  );
});

test("non-registry failures map to read_unavailable", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const fake = withOverrides(fixture.registry, {
    async getExact() {
      throw new Error("unexpected failure");
    },
  });
  await expectDiscoveryCode(
    () => discoveryWith(fake, { registryContext: readerContext }).list({}),
    "read_unavailable",
    "plain error from hydration",
  );

  const summaries = await fixture.registry.listAuthorized({}, readerContext);
  const baseSummary = findSummary(summaries, "move", "1.0.0");
  const derivedSummary = findSummary(summaries, "harvest");
  const baseView = await fixture.registry.getExact(
    fixture.refs.base,
    readerContext,
  );
  const thrownString = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [baseSummary, derivedSummary];
    },
    async getExact(ref: SkillRef) {
      if (refKey(ref) === refKey(fixture.refs.base)) {
        return baseView;
      }
      throw "unexpected string failure";
    },
  });
  const partial = await discoveryWith(thrownString, {
    registryContext: readerContext,
  }).list({});
  assert.equal(partial.completeness, "partial");
  assert.ok(
    partial.issues.some((issue) =>
      issue.message.includes("unexpected string failure"),
    ),
    "non-Error throws keep a bounded diagnostic",
  );
});

test("disabled base registrations expose their status while inactive", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const definition = baseDefinition({
    skillId: "craft",
    description: "Craft a simple tool.",
  });
  const hashed = withContentHash(definition);
  const ref = {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
  await fixture.registry.registerBase(
    {
      definition,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.craft.exec", version: "1" },
      implementation: {
        implementationId: "fixture.craft.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.craft",
      },
      mutationId: "m-disabled-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await fixture.registry.disable(
    {
      ref,
      reason: "maintenance",
      mutationId: "m-disabled",
      expectedRevision: 1,
    },
    lifecycleContext,
  );

  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  assert.equal(
    itemKeys(await discovery.list({})).includes(refKey(ref)),
    false,
    "disabled registration is hidden by default",
  );
  const inactive = await discovery.list({ includeInactive: true });
  const item = inactive.items.find((entry) => refKey(entry.ref) === refKey(ref));
  assert.equal(item?.release, null);
  assert.equal(item?.owner.registration?.status, "disabled");

  const document = await discovery.read(ref);
  assert.equal(document?.owner.registration?.status, "disabled");
  assert.match(document?.content ?? "", /disabled/);
});

test("discovery reads never mutate the registry", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const before = await fixture.registry.getCatalogRevision(agentContext);
  const discovery = discoveryWith(fixture.registry, {
    registryContext: agentContext,
  });

  await discovery.search({ query: "harvest" });
  await discovery.list({ includeCandidates: true, includeInactive: true });
  await discovery.read(fixture.refs.base);
  await discovery.read(fixture.refs.privateCandidate);

  assert.equal(
    await fixture.registry.getCatalogRevision(agentContext),
    before,
    "search/list/read do not publish, revise, trial, or execute",
  );
});

test("hydration concurrency is bounded by the configured limit", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  let inFlight = 0;
  let maxInFlight = 0;
  const wrapped = withOverrides(fixture.registry, {
    async getExact(ref: SkillRef, context: RegistryContext) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return await fixture.registry.getExact(ref, context);
      } finally {
        inFlight -= 1;
      }
    },
  });

  const page = await discoveryWith(
    wrapped,
    { registryContext: readerContext },
    { maxHydrationConcurrency: 1 },
  ).list({});
  assert.ok(page.items.length > 0);
  assert.equal(maxInFlight, 1);
});

test("an empty catalog with a concurrent mutation is partial, not a failure", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  let revisionCalls = 0;
  const empty = withOverrides(fixture.registry, {
    async listAuthorized() {
      return [];
    },
    async getCatalogRevision() {
      revisionCalls += 1;
      return revisionCalls;
    },
  });

  const page = await discoveryWith(empty, {
    registryContext: readerContext,
  }).list({});
  assert.deepEqual(page.items, []);
  assert.equal(page.completeness, "partial");
  assert.equal(page.truncated, true);
  assert.equal(page.nextCursor, undefined);
  assert.equal(page.issues[0]?.code, "catalog_changed");
});

test("searchRank excludes non-exact namespace substrings and ranks multi-term queries by skillId and coverage", () => {
  const hash = `sha256:${"a".repeat(64)}`;
  const catalog = [
    {
      ref: { namespace: "minecraft.java", skillId: "anvil.operate", version: "0.1.0", contentHash: hash },
      description: "Operate an anvil block to rename or combine items.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "block.mine", version: "0.1.0", contentHash: hash },
      description: "Break a target block in reach.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "block.place", version: "0.1.0", contentHash: hash },
      description: "Place a held block at a target face.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "move.step", version: "0.1.0", contentHash: hash },
      description: "Walk one step forward.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "x", version: "0.1.0", contentHash: hash },
      description: "Harvest crops with short id guard.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "wood.harvest", version: "0.1.0", contentHash: hash },
      description: "Gather lumber.",
    },
    {
      ref: { namespace: "minecraft.java", skillId: "item.use_hold", version: "0.1.0", contentHash: hash },
      description: "Continuously hold to eat food, drink potion, or draw a bow.",
    },
  ] as const;

  const ranked = (query: string): string[] =>
    catalog
      .map((skill) => ({ skill, rank: searchRank(skill, query.toLowerCase()) }))
      .filter((entry): entry is { skill: (typeof catalog)[number]; rank: number } => entry.rank !== null)
      .sort((left, right) => left.rank - right.rank || compareSkillRefs(left.skill.ref, right.skill.ref))
      .map((entry) => entry.skill.ref.skillId);

  const cases: readonly { readonly name: string; readonly query: string; readonly expected: readonly string[] }[] = [
    {
      name: "namespace substring does not match unrelated skills",
      query: "mine",
      expected: ["block.mine"],
    },
    {
      name: "exact namespace still matches the full namespace at rank 2",
      query: "minecraft.java",
      expected: ["anvil.operate", "block.mine", "block.place", "item.use_hold", "move.step", "wood.harvest", "x"],
    },
    {
      name: "multi-term query ranks full skillId match first",
      query: "block.mine mine block",
      expected: ["block.mine", "block.place", "anvil.operate"],
    },
    {
      name: "partial multi-term query ranks by skillId coverage ahead of description-only",
      query: "block.mine harvest wood",
      expected: ["block.mine", "wood.harvest", "block.place", "anvil.operate", "x"],
    },
    {
      name: "substring match in skillId ranks in tier 4 without namespace leakage",
      query: "oper",
      expected: ["anvil.operate"],
    },
    {
      name: "single-character fallback tokens are ignored in partial queries",
      query: "x zzz",
      expected: [],
    },
    {
      name: "single-character skillId does not earn fullSkillIdMatch bonus in tier 5 fallback",
      query: "x harvest zzz",
      expected: ["wood.harvest", "x"],
    },
    {
      name: "3-4 char meaningful description tokens match in mixed multi-term queries",
      query: "eat 进食 吃东西 consume",
      expected: ["item.use_hold"],
    },
    {
      name: "3-4 char description stopwords are ignored in tier 5 fallback",
      query: "with for zzz",
      expected: [],
    },
  ];

  for (const entry of cases) {
    assert.deepEqual(ranked(entry.query), entry.expected, entry.name);
  }
});

test("unpromoted derived candidates rank after base skills so recovery candidates do not crowd base skills out", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const reg = fixture.registry;
  const baseDef = baseDefinition({
    namespace: "fixture.game",
    skillId: "block.excavate",
    description: "Excavate a straight tunnel or staircase shaft while mining blocks",
  });
  await reg.registerBase(
    {
      definition: baseDef,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.excavate.exec", version: "1" },
      implementation: {
        implementationId: "fixture.excavate.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.excavate",
      },
      mutationId: "base-excavate-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  const excavateRef = refOf(baseDef);
  await reg.recordValidation(
    {
      ref: excavateRef,
      status: "passed",
      validatorId: "fixture.validator",
      validatorVersion: "1.0.0",
      diagnostics: [],
      mutationId: "base-excavate-validate",
      expectedRevision: 1,
    },
    providerContext,
  );
  await reg.publish(
    {
      target: { type: "base", ref: excavateRef },
      mutationId: "base-excavate-publish",
      expectedRevision: 2,
    },
    {
      actorId: "publisher-1",
      source: "test",
      permissions: ["registry.read", "registry.publish"],
    },
  );

  // Add several unpromoted derived recovery candidates that sort alphabetically
  // ahead of or match the same keywords as `block.excavate`.
  const recoveryIds = [
    "aaa.mine_occlusion_recovery",
    "aab.mine_verified",
    "aac.pillar_headroom_recovery",
  ];
  for (const skillId of recoveryIds) {
    const def = derivedDefinition({
      namespace: "fixture.game",
      skillId,
      description: "Mine recovery wrapper for occluded blocks in tunnel",
      dependencyRefs: [excavateRef],
      lineage: { relation: "derived-from", sources: [excavateRef] },
    });
    await reg.createCandidate(
      {
        definition: def,
        changeSummary: `Add recovery candidate ${skillId}`,
        mutationId: `cand-${skillId}`,
        expectedRevision: 0,
      },
      agentContext,
    );
  }

  const discovery = discoveryWith(reg, { registryContext: agentContext });

  // 1. Keyword search: base skill `block.excavate` must rank ahead of all unpromoted candidates.
  const searchPage = await discovery.search({
    query: "mine tunnel 挖掘",
    includeCandidates: true,
    limit: 2,
  });
  assert.equal(
    searchPage.items[0]?.ref.skillId,
    "block.excavate",
    "base skill must rank ahead of unpromoted derived recovery candidates in bounded search",
  );

  // 2. Exact skillId search for a candidate still returns that candidate first.
  const exactPage = await discovery.search({
    query: "aaa.mine_occlusion_recovery",
    includeCandidates: true,
    limit: 2,
  });
  assert.equal(
    exactPage.items[0]?.ref.skillId,
    "aaa.mine_occlusion_recovery",
    "exact skillId search must still return the requested candidate first",
  );

  // 3. Unfiltered list puts base and published releases ahead of unpromoted candidates.
  const listPage = await discovery.list({ includeCandidates: true, limit: 10 });
  const firstCandidateIdx = listPage.items.findIndex(
    (item) => item.kind === "derived" && item.release === null,
  );
  const lastBaseIdx = listPage.items.reduce(
    (acc, item, idx) => (item.kind === "base" ? idx : acc),
    -1,
  );
  assert.ok(
    firstCandidateIdx > lastBaseIdx,
    `unpromoted candidates (${firstCandidateIdx}) must appear after base skills (${lastBaseIdx})`,
  );
});
