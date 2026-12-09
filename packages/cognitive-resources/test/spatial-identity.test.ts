import test from "node:test";
import assert from "node:assert/strict";

import {
  isDomainProviderError,
} from "@ludensagent/cognitive-resources/contracts";
import {
  type SpatialEntityAnchor,
} from "@ludensagent/cognitive-resources/spatial";
import { createSpatialEntityRegistry } from "@ludensagent/cognitive-resources/spatial/identity/registry";
import {
  makeScope,
  resourceRef,
} from "./spatial-fake-providers.ts";

function scope() {
  return makeScope({
    providerId: "spatial:identity",
    spaceId: "space-1",
    representation: "grid-2d",
    frameRef: resourceRef(
      "spatial:identity",
      "spatial-frame",
      "frame-1",
      "f1",
    ),
  });
}

function anchor(id: string): SpatialEntityAnchor {
  return { kind: "native", id, spaceId: "space-1" };
}

function registry(overrides: {
  maxEntries?: number;
  maxAliasesPerEntity?: number;
} = {}) {
  return createSpatialEntityRegistry({
    providerId: "spatial:identity",
    clock: () => 100,
    ...overrides,
  });
}

function create(
  registryInstance: ReturnType<typeof registry>,
  name: string,
  anchorId = name,
) {
  return registryInstance.create({
    kind: "structure",
    name,
    scope: scope(),
    anchors: [anchor(anchorId)],
  });
}

test("entities are created explicitly and paginate deterministically", () => {
  const entities = registry();
  const first = create(entities, "base");
  const second = create(entities, "cave");
  assert.equal(first.lifecycle, "active");
  assert.equal(
    entities.get(first.ref)?.name,
    "base",
  );
  assert.equal(entities.get({ ...first.ref, providerId: "other" }), undefined);
  const page = entities.list({ limit: 1 });
  assert.equal(page.entities.length, 1);
  assert.equal(page.nextCursor, "1");
  const next = entities.list({ cursor: page.nextCursor, limit: 1 });
  assert.deepEqual(
    new Set([
      page.entities[0]!.ref.resourceId,
      next.entities[0]!.ref.resourceId,
    ]),
    new Set([first.ref.resourceId, second.ref.resourceId]),
  );
  assert.equal(next.nextCursor, undefined);
  assert.throws(() => entities.list({ cursor: "-1" }), (error) =>
    isDomainProviderError(error) && error.code === "invalid_input",
  );
  assert.throws(
    () => entities.list({ limit: Number.NaN }),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
});

test("entity creation keeps optional fields absent and defaults are bounded", () => {
  const entities = createSpatialEntityRegistry({
    providerId: "spatial:identity",
  });
  const entity = entities.create({
    kind: "location",
    scope: scope(),
    anchors: [anchor("minimal")],
  });
  assert.equal(entity.name, undefined);
  assert.equal(entity.nativeRef, undefined);
  assert.deepEqual(entity.projectionRefs, []);
  assert.deepEqual(entity.evidence, []);
  assert.equal(entities.list().entities.length, 1);
});

test("anchors may carry native refs and projections may carry revisions", () => {
  const entities = registry();
  const entity = entities.create({
    kind: "structure",
    name: "native-structure",
    scope: scope(),
    anchors: [
      {
        ...anchor("native"),
        nativeRef: resourceRef(
          "spatial:identity",
          "spatial-object",
          "obj-1",
        ),
      },
    ],
    projectionRefs: [
      {
        providerId: "spatial:identity",
        resourceType: "spatial-projection",
        resourceId: "projection-1",
        revision: "r1",
      },
    ],
    nativeRef: resourceRef("spatial:identity", "spatial-object", "obj-1"),
    evidence: [
      {
        id: "evidence-1",
        source: resourceRef(
          "spatial:identity",
          "spatial-observation",
          "obs-1",
        ),
        relation: "observed_at",
      },
    ],
  });
  assert.equal(entity.anchors[0]?.nativeRef?.resourceId, "obj-1");
  assert.equal(entity.projectionRefs[0]?.revision, "r1");
  assert.equal(entity.nativeRef?.resourceId, "obj-1");
  assert.equal(entity.evidence.length, 1);
});

test("entity creation deduplicates anchors, projections and evidence", () => {
  const entities = registry();
  const projectionRef = {
    providerId: "spatial:identity",
    resourceType: "spatial-projection" as const,
    resourceId: "projection-1",
  };
  const evidence = {
    id: "evidence-1",
    source: resourceRef("spatial:identity", "spatial-observation", "obs-1"),
    relation: "observed_at" as const,
  };
  const entity = entities.create({
    kind: "structure",
    scope: scope(),
    anchors: [anchor("same"), anchor("same")],
    projectionRefs: [projectionRef, { ...projectionRef }],
    evidence: [evidence, { ...evidence }],
  });
  assert.equal(entity.anchors.length, 1);
  assert.equal(entity.projectionRefs.length, 1);
  assert.equal(entity.evidence.length, 1);

  const missing = {
    ...entity.ref,
    resourceId: "missing",
  };
  assert.equal(entities.get(missing), undefined);
  assert.throws(
    () => entities.archive(missing),
    (error) =>
      isDomainProviderError(error) && error.code === "not_found",
  );
  const next = create(entities, "next");
  assert.equal(
    entities.get({
      ...next.ref,
      providerId: "other",
    }),
    undefined,
  );
});

test("entity creation requires an anchor and respects the registry quota", () => {
  assert.throws(
    () =>
      registry().create({
        kind: "location",
        scope: scope(),
        anchors: [],
      }),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
  const one = registry({ maxEntries: 1 });
  create(one, "base");
  assert.throws(
    () => create(one, "cave"),
    (error) =>
      isDomainProviderError(error) && error.code === "provider_degraded",
  );
  assert.equal(one.stats().entries, 1);
});

test("merge keeps history, aliases and evidence on the surviving entity", () => {
  const entities = registry();
  const from = create(entities, "west-cave", "cave");
  const into = create(entities, "base", "base");
  const evidence = {
    id: "merge-evidence",
    source: resourceRef("spatial:identity", "spatial-observation", "obs-1"),
    relation: "observed_at" as const,
  };
  const merged = entities.merge(from.ref, into.ref, [evidence]);
  assert.equal(entities.get(from.ref)?.lifecycle, "merged");
  assert.equal(merged.ref.resourceId, into.ref.resourceId);
  assert.equal(merged.aliases[0]?.aliasId, from.ref.resourceId);
  assert.equal(merged.aliases[0]?.reason, "merge");
  assert.ok(
    merged.anchors.some((entry) => entry.id === "cave"),
  );
  assert.ok(merged.evidence.some((entry) => entry.id === "merge-evidence"));
  assert.throws(
    () => entities.merge(into.ref, into.ref),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
});

test("alias chains can be compacted and reclaimed", () => {
  const entities = registry({ maxAliasesPerEntity: 4 });
  const first = create(entities, "first");
  const second = create(entities, "second");
  const target = create(entities, "target");
  entities.merge(first.ref, target.ref);
  entities.merge(second.ref, target.ref);
  assert.equal(entities.get(target.ref)?.aliases.length, 2);
  const compacted = entities.compactAliases(target.ref, 1);
  assert.equal(compacted.aliases.length, 1);
  assert.equal(compacted.aliases[0]?.aliasId, second.ref.resourceId);
  const cleared = entities.compactAliases(target.ref, 0);
  assert.deepEqual(cleared.aliases, []);
  assert.throws(
    () => entities.compactAliases(target.ref, Number.NaN),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
});

test("alias quota is bounded", () => {
  const entities = registry({ maxAliasesPerEntity: 1 });
  const first = create(entities, "first");
  const second = create(entities, "second");
  const target = create(entities, "target");
  entities.merge(first.ref, target.ref);
  assert.throws(
    () => entities.merge(second.ref, target.ref),
    (error) =>
      isDomainProviderError(error) && error.code === "provider_degraded",
  );
});

test("merge rejects entities from another world or generation without mutation", () => {
  const entities = registry();
  const first = create(entities, "first");
  const otherScope = {
    ...scope(),
    worldId: "world-2",
    generation: "gen-2",
  };
  const second = entities.create({
    kind: "structure",
    name: "second",
    scope: otherScope,
    anchors: [{ kind: "native", id: "second", spaceId: "space-1" }],
  });
  assert.throws(
    () => entities.merge(first.ref, second.ref),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
  assert.equal(entities.get(first.ref)?.lifecycle, "active");
  assert.equal(entities.get(second.ref)?.lifecycle, "active");
  assert.deepEqual(entities.get(second.ref)?.aliases, []);
});

test("split validates every part before mutating the parent", () => {
  const entities = registry();
  const original = create(entities, "village");
  const before = entities.stats().entries;
  assert.throws(
    () =>
      entities.split(original.ref, [
        {
          kind: "structure",
          scope: scope(),
          anchors: [anchor("north")],
        },
        {
          kind: "structure",
          scope: scope(),
          anchors: [],
        },
      ]),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
  assert.equal(entities.get(original.ref)?.lifecycle, "active");
  assert.equal(entities.stats().entries, before);
});

test("split respects the registry quota", () => {
  const entities = registry({ maxEntries: 2 });
  const original = create(entities, "village");
  assert.throws(
    () =>
      entities.split(original.ref, [
        {
          kind: "structure",
          scope: scope(),
          anchors: [anchor("north")],
        },
        {
          kind: "structure",
          scope: scope(),
          anchors: [anchor("south")],
        },
      ]),
    (error) =>
      isDomainProviderError(error) && error.code === "provider_degraded",
  );
});

test("split leaves the old id on the split entity and never rebinds it to a child", () => {
  const entities = registry();
  const original = create(entities, "village");
  const children = entities.split(original.ref, [
    {
      kind: "structure",
      name: "village-north",
      scope: scope(),
      anchors: [anchor("north")],
    },
    {
      kind: "structure",
      name: "village-south",
      scope: scope(),
      anchors: [anchor("south")],
    },
  ]);
  assert.equal(entities.get(original.ref)?.lifecycle, "split");
  assert.equal(children.length, 2);
  for (const child of children) {
    assert.equal(child.aliases[0]?.aliasId, original.ref.resourceId);
    assert.equal(child.aliases[0]?.reason, "split");
    assert.notEqual(child.ref.resourceId, original.ref.resourceId);
  }
  assert.throws(
    () => entities.split(original.ref, []),
    (error) =>
      isDomainProviderError(error) && error.code === "invalid_input",
  );
});

test("archive and unobserved change lifecycle without deleting the entity", () => {
  const entities = registry();
  const entity = create(entities, "base");
  assert.equal(entities.unobserved(entity.ref).lifecycle, "unobserved");
  assert.equal(entities.archive(entity.ref).lifecycle, "archived");
  assert.ok(entities.get(entity.ref) !== undefined);
  assert.throws(
    () =>
      entities.archive({
        ...entity.ref,
        providerId: "spatial:other",
      }),
    (error) =>
      isDomainProviderError(error) && error.code === "permission_denied",
  );
});
