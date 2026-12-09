import assert from "node:assert/strict";
import { test } from "node:test";

import {
  COGNITIVE_ASSET_TYPES,
  createBlueprint,
  createConstructionPlan,
  createInMemoryCognitiveAssetStore,
  createPlan,
  revisePlan,
  type CognitiveAssetStore,
} from "@ludensagent/cognitive-resources/cognition";
import {
  allAssets,
  assessment,
  attempt,
  blueprint,
  design,
  plan,
  project,
} from "./cognition-asset-helpers.ts";
import {
  evidence,
  expectInvalid,
} from "./cognition-test-helpers.ts";

function store(
  options: {
    readonly maxSnapshots?: number;
    readonly snapshot?: ReturnType<CognitiveAssetStore["snapshot"]>;
    readonly clock?: () => number;
  } = {},
): CognitiveAssetStore {
  let tick = 1;
  return createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => tick++,
    ...options,
  });
}

test("exact snapshot reads and forward project references scale with the restored entries", () => {
  const planValue = plan();
  const assessmentValue = assessment("project-1");
  const plans = Array.from({ length: 512 }, (_, i) => ({
    ref: { providerId: "cognitive", resourceType: "plan", resourceId: `plan-${i}`, revision: "rev-1" },
    asset: { type: "plan" as const, value: { ...planValue, id: `plan-${i}` } },
    storedAt: i,
  }));
  const assessments = plans.map((entry, i) => ({
    ref: { providerId: "cognitive", resourceType: "assessment", resourceId: `check-${i}`, revision: "a1" },
    asset: { type: "assessment" as const, value: { ...assessmentValue, id: `check-${i}`, target: entry.ref } },
    storedAt: i,
  }));
  const snapshots = [...assessments, ...plans];
  const restored = store({ snapshot: { version: 2, providerId: "cognitive", snapshots } });
  assert.deepEqual(restored.query({ projectId: "project-1", limit: 2 }).items.map(x => x.ref.resourceId),
    ["plan-511", "check-511"]);
  let idReads = 0;
  const ref = { ...plans[511]!.ref, get resourceId() { idReads++; return "plan-511"; } };
  const read = restored.get(ref)!;
  assert.ok(idReads < 10, "exact lookup compared the ref against unrelated assets");
  assert.equal(read.storedAt, 511);
  assert.equal(read.projectId, "project-1");
  assert.equal(read.asset.value.id, "plan-511");
  assert.notEqual(read.asset, restored.get(ref)!.asset, "a single snapshot read is detached");
});

test("latest reads select the last visible revision while queries scope the last revision", () => {
  const assets = store();
  const first = plan();
  const ref = assets.put({ type: "plan", value: first });
  const second = revisePlan(first, {
    id: "rev-2", revision: "v2", status: "active", activities: [], createdAt: 2,
  }, { expectedCurrentRevisionId: "rev-1" });
  assets.put({ type: "plan", value: { ...second, projectId: "project-2" } });
  const scope = { type: "project", projectId: "project-1" } as const;
  assert.equal(assets.get(ref, "latest", scope)?.ref.revision, "rev-1");
  assert.deepEqual(assets.query({ scope }).items, []);
});

test("an exact read inherits a late owner through a deep chain of assessments", () => {
  const assets = store();
  const value = { ...assessment(), kind: "resource" as const };
  const ref = (id: number) => ({
    providerId: "cognitive", resourceType: "assessment", resourceId: String(id), revision: "a1",
  });
  for (let i = 0; i < 4_000; i++) {
    assets.put({ type: "assessment", value: { ...value, id: String(i), target: ref(i + 1) } });
  }
  assert.equal(assets.get(ref(0), "exact")?.projectId, undefined);
  assets.put({ type: "assessment", value: { ...value, id: "4000", projectId: "workshop" } });
  assert.equal(assets.get(ref(0))?.projectId, "workshop");
});

test("cyclic ownership cannot supply a project on a read or query", () => {
  const assets = store();
  const value = { ...assessment(), kind: "resource" as const };
  const ref = (id: string) => ({
    providerId: "cognitive", resourceType: "assessment", resourceId: id,
  });
  const first = assets.put({ type: "assessment", value: { ...value, id: "a", target: ref("b") } });
  assets.put({ type: "assessment", value: { ...value, id: "b", target: ref("a") } });
  assert.throws(() => assets.get(first, "exact"), RangeError);
  assert.throws(() => assets.query({}), RangeError);
});

test("immutable snapshots share their frozen history while ordinary snapshots stay detached", () => {
  const assets = store();
  const ref = assets.put({ type: "project", value: project() });
  const first = assets.snapshot({ immutable: true });
  assert.equal(assets.snapshot({ immutable: true }), first);
  assets.put({ type: "plan", value: plan() });
  const second = assets.snapshot({ immutable: true });
  assert.equal(first.snapshots.length, 1);
  assert.equal(second.snapshots[0], first.snapshots[0]);
  assert.ok(Object.isFrozen(second.snapshots[0]!.asset.value));
  const detached = assets.snapshot();
  Object.assign(detached.snapshots[0]!.asset.value, { title: "edited" });
  assert.deepEqual(assets.get(ref)?.asset.value, project());
});

test("asset store assigns exact refs and resolves every asset type", () => {
  const assetStore = store();
  const assets = allAssets();
  const expectedRevisions = [
    "p1",
    "rev-1",
    "study-r1",
    "rev-1",
    "rev-1",
    "a1",
    "t2",
    "policy-r1",
    "trait-r1",
    "r1",
  ] as const;
  const refs = assets.map((asset, index) => {
    const ref = assetStore.put(asset);
    assert.equal(ref.providerId, "cognitive");
    assert.equal(ref.resourceType, asset.type);
    assert.equal(ref.resourceId, asset.value.id);
    assert.equal(ref.revision, expectedRevisions[index]);
    assert.deepEqual(assetStore.get(ref, "exact")?.asset, asset);
    assert.deepEqual(assetStore.get(ref, "latest")?.asset, asset);
    assert.ok(Object.isFrozen(assetStore.get(ref, "exact")?.asset));
    return ref;
  });

  assert.deepEqual(
    refs.map((ref) => ref.resourceType),
    COGNITIVE_ASSET_TYPES,
  );
  assert.ok(refs.every((ref) => Object.isFrozen(ref)));

  assert.equal(
    assetStore.get({ ...refs[1]!, revision: "missing" }, "exact"),
    undefined,
  );
  assert.equal(
    assetStore.get({ ...refs[1]!, revision: undefined }, "exact"),
    undefined,
  );
  assert.equal(
    assetStore.get({ ...refs[1]!, providerId: "other" }, "exact"),
    undefined,
  );
  assert.equal(
    assetStore.get({ ...refs[1]!, resourceId: "missing" }, "exact"),
    undefined,
  );
  assert.equal(
    assetStore.get({ ...refs[1]!, contentHash: "hash" }, "exact"),
    undefined,
  );
});

test("asset store keeps earlier revisions and requires explicit latest", () => {
  const assetStore = store();
  const v1 = plan();
  const v2 = revisePlan(
    v1,
    {
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const ref1 = assetStore.put({ type: "plan", value: v1 });
  const ref2 = assetStore.put({ type: "plan", value: v2 });

  assert.deepEqual(assetStore.get(ref1, "exact")?.asset, {
    type: "plan",
    value: v1,
  });
  assert.deepEqual(assetStore.get(ref2, "exact")?.asset, {
    type: "plan",
    value: v2,
  });
  assert.deepEqual(assetStore.get(ref1, "latest")?.asset, {
    type: "plan",
    value: v2,
  });
  assert.equal(assetStore.get(ref1, "exact")?.projectId, "project-1");
  assert.equal(assetStore.get(ref1, "exact")?.ref.revision, "rev-1");
  assert.equal(
    assetStore.get({ ...ref1, revision: "rev-3" }, "exact"),
    undefined,
  );
  const summaries = assetStore.query({ types: ["plan"] });
  assert.equal(summaries.items.length, 1);
  assert.equal(summaries.items[0]?.ref.revision, "rev-2");
});

test("asset store rejects conflicting refs and is idempotent for identical puts", () => {
  const assetStore = store({ clock: () => 1 });
  const snapshotProject = project();
  const ref = assetStore.put({
    type: "project",
    value: snapshotProject,
  });
  assert.deepEqual(
    assetStore.put({ type: "project", value: snapshotProject }),
    ref,
  );
  assert.equal(assetStore.query({}).items.length, 1);
  expectInvalid(
    () =>
      assetStore.put({
        type: "project",
        value: project("project-1", "Renamed", 1),
      }),
    "asset.revision",
    "conflicting project revision",
  );

  const snapshot = assetStore.snapshot();
  expectInvalid(
    () =>
      store({
        snapshot: {
          ...snapshot,
          snapshots: [
            snapshot.snapshots[0]!,
            snapshot.snapshots[0]!,
          ],
        },
      }),
    "snapshot",
    "duplicate snapshot refs",
  );
});

test("asset queries return bounded summaries and paginate deterministically", () => {
  const assetStore = store();
  const assets = allAssets();
  const refs = assets.map((asset) => assetStore.put(asset));

  const all = assetStore.query({});
  assert.equal(all.items.length, assets.length);
  assert.equal(all.truncated, false);
  assert.equal(all.nextCursor, undefined);
  assert.deepEqual(
    all.items.map((item) => item.type),
    [...COGNITIVE_ASSET_TYPES].reverse(),
  );
  for (const item of all.items) {
    assert.ok(item.title.length > 0);
    assert.ok(item.summary.length > 0);
    assert.ok(item.references.length <= 8);
    assert.ok(
      assetStore.get(item.ref, "exact") !== undefined,
      `${item.type} summary ref resolves`,
    );
  }

  assert.deepEqual(
    all.items.map((item) => item.updatedAt),
    [1, 2, 1, 2, 1, 1, 1, 1, 1, 1],
  );
  const byType = new Map(all.items.map((item) => [item.type, item]));
  assert.deepEqual(byType.get("project")?.status, {
    kind: "project",
    value: project().status,
  });
  assert.equal(byType.get("project")?.projectId, "project-1");
  assert.deepEqual(byType.get("plan")?.status, {
    kind: "plan",
    value: "draft",
  });
  assert.equal(byType.get("construction-plan")?.status, undefined);
  assert.equal(
    byType.get("construction-plan")?.summary.includes(
      "completeness complete",
    ),
    true,
  );
  assert.deepEqual(byType.get("assessment")?.status, {
    kind: "assessment",
    value: "complete",
  });
  assert.equal(byType.get("assessment")?.projectId, "project-1");
  assert.deepEqual(byType.get("plan-attempt")?.status, {
    kind: "plan-attempt",
    value: "completed",
  });
  assert.equal(byType.get("plan-attempt")?.projectId, "project-1");
  assert.equal(byType.get("design")?.status, undefined);
  assert.equal(byType.get("blueprint")?.status, undefined);

  assert.deepEqual(
    assetStore.query({ types: ["plan", "assessment"] }).items.map(
      (item) => item.type,
    ),
    ["assessment", "plan"],
  );
  assert.equal(
    assetStore.query({ projectId: "project-1" }).items.length,
    7,
  );
  assert.equal(
    assetStore.query({ projectId: "missing" }).items.length,
    0,
  );
  assert.deepEqual(
    assetStore.query({ text: "WORKSHOP" }).items.map((item) => item.type),
    ["blueprint", "project"],
  );
  assert.deepEqual(
    assetStore.query({ text: "assessment plan" }).items.map(
      (item) => item.type,
    ),
    ["assessment"],
  );

  const first = assetStore.query({ limit: 2 });
  assert.equal(first.items.length, 2);
  assert.equal(first.nextCursor, "2");
  assert.equal(first.truncated, true);
  const second = assetStore.query({ limit: 2, cursor: first.nextCursor });
  assert.equal(second.items.length, 2);
  assert.equal(second.nextCursor, "4");
  assert.equal(second.truncated, true);
  const third = assetStore.query({ limit: 2, cursor: second.nextCursor });
  assert.equal(third.items.length, 2);
  assert.equal(third.nextCursor, "6");
  assert.equal(third.truncated, true);
  const fourth = assetStore.query({ limit: 2, cursor: third.nextCursor });
  assert.equal(fourth.items.length, 2);
  assert.equal(fourth.nextCursor, "8");
  assert.equal(fourth.truncated, true);
  const fifth = assetStore.query({ limit: 2, cursor: fourth.nextCursor });
  assert.equal(fifth.items.length, 2);
  assert.equal(fifth.nextCursor, undefined);
  assert.equal(fifth.truncated, false);
  assert.deepEqual(
    [
      ...first.items,
      ...second.items,
      ...third.items,
      ...fourth.items,
      ...fifth.items,
    ].map((item) => item.ref),
    all.items.map((item) => item.ref),
  );

  assert.deepEqual(
    refs.map((ref) => ref.providerId),
    Array(assets.length).fill("cognitive"),
  );
});

test("asset queries break timestamp ties by insertion order", () => {
  const assetStore = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => 1,
  });
  assetStore.put({ type: "project", value: project() });
  assetStore.put({ type: "plan", value: plan() });
  assert.deepEqual(
    assetStore.query({}).items.map((item) => item.type),
    ["plan", "project"],
  );
});

test("asset summaries derive project association from a stored target", () => {
  const assetStore = store();
  assetStore.put({ type: "plan", value: plan() });
  assetStore.put({
    type: "assessment",
    value: assessment(),
  });
  const summary = assetStore.query({ types: ["assessment"] }).items[0];
  assert.equal(summary?.projectId, "project-1");
  const read = assetStore.get(summary!.ref, "exact");
  assert.equal(read?.projectId, "project-1");
});

test("asset summaries deduplicate and bound evidence references", () => {
  const assetStore = store();
  const references = Array.from({ length: 10 }, (_, index) =>
    evidence(`e${index}`),
  );
  references.push(evidence("e0"));
  const planWithEvidence = createPlan({
    id: "plan-1",
    projectId: "project-1",
    revision: {
      id: "rev-1",
      revision: "v1",
      status: "draft",
      activities: [],
      evidence: references,
      createdAt: 1,
    },
  });
  assetStore.put({ type: "plan", value: planWithEvidence });
  const summary = assetStore.query({ types: ["plan"] }).items[0];
  assert.equal(summary?.references.length, 8);

  const deduplicatedStore = store();
  const duplicated = [
    evidence("same"),
    evidence("same"),
    evidence("other"),
  ];
  deduplicatedStore.put({
    type: "plan",
    value: createPlan({
      id: "plan-1",
      projectId: "project-1",
      revision: {
        id: "rev-1",
        revision: "v1",
        status: "draft",
        activities: [],
        evidence: duplicated,
        createdAt: 1,
      },
    }),
  });
  assert.equal(
    deduplicatedStore.query({}).items[0]?.references.length,
    2,
  );
});

test("asset store keeps latest-by-insertion under a non-monotonic clock", () => {
  const times = [10, 5];
  let index = 0;
  const assetStore = createInMemoryCognitiveAssetStore({
    providerId: "cognitive",
    clock: () => times[index++] ?? 0,
  });
  const v1 = plan();
  const v2 = revisePlan(
    v1,
    {
      id: "rev-2",
      revision: "v2",
      status: "active",
      activities: [],
      createdAt: 2,
    },
    { expectedCurrentRevisionId: "rev-1" },
  );
  const ref1 = assetStore.put({ type: "plan", value: v1 });
  assetStore.put({ type: "plan", value: v2 });
  assert.equal(
    assetStore.query({ types: ["plan"] }).items[0]?.ref.revision,
    "rev-2",
  );
  assert.equal(
    assetStore.get(ref1, "latest")?.ref.revision,
    "rev-2",
  );
});

test("asset store ignores foreign-provider targets for project scope", () => {
  const assetStore = store();
  assetStore.put({ type: "plan", value: plan() });
  assetStore.put({
    type: "assessment",
    value: {
      ...assessment("project-2"),
      id: "assessment-3",
      createdAt: 10,
      target: {
        providerId: "world",
        resourceType: "plan",
        resourceId: "plan-1",
        revision: "rev-1",
      },
    },
  });
  assetStore.put({
    type: "plan-attempt",
    value: {
      ...attempt("project-2"),
      id: "attempt-8",
      planRef: {
        providerId: "world",
        resourceType: "plan",
        resourceId: "plan-1",
        revision: "rev-1",
      },
    },
  });
  assetStore.put({
    type: "assessment",
    value: {
      ...assessment("project-2"),
      id: "assessment-4",
      createdAt: 11,
      target: {
        providerId: "cognitive",
        resourceType: "plan",
        resourceId: "plan-1",
        revision: "rev-1",
        contentHash: "forged",
      },
    },
  });
  const summaries = assetStore
    .query({ types: ["assessment", "plan-attempt"] })
    .items;
  assert.ok(
    summaries.every((summary) => summary.projectId === "project-2"),
  );
});

test("asset store snapshots restore exact and latest reads", () => {
  const assetStore = store();
  const assets = allAssets();
  const refs = assets.map((asset) => assetStore.put(asset));
  const snapshot = JSON.parse(
    JSON.stringify(assetStore.snapshot()),
  ) as ReturnType<CognitiveAssetStore["snapshot"]>;
  const restored = store({ snapshot });

  for (const [index, ref] of refs.entries()) {
    assert.deepEqual(restored.get(ref, "exact")?.asset, assets[index]);
  }
  assert.deepEqual(
    restored.query({ limit: 100 }),
    assetStore.query({ limit: 100 }),
  );
  const newRef = restored.put({
    type: "project",
    value: project("project-2", "Shed", 2),
  });
  assert.equal(restored.get(newRef, "latest")?.asset.value.id, "project-2");
  assert.equal(restored.snapshot().snapshots.length, refs.length + 1);
});

test("project ownership scope is immutable across revisions and restore", () => {
  const assetStore = store();
  const initial = project();
  assetStore.put({ type: "project", value: initial });
  assetStore.put({
    type: "project",
    value: { ...initial, updatedAt: 2 },
  });
  assert.equal(assetStore.query({}).items.length, 1);

  const changedScopes = [
    { type: "world", worldId: "world-1" },
    { type: "session", sessionId: "session-1" },
    { type: "agent", agentId: "agent-1" },
    { type: "adapter", adapterId: "adapter-1" },
    { type: "project", projectId: "project-2" },
  ] as const;
  for (const resourceScope of changedScopes) {
    expectInvalid(
      () =>
        assetStore.put({
          type: "project",
          value: {
            ...initial,
            updatedAt: 3,
            scope: { resourceScope },
          },
        }),
      "asset.project.scope.resourceScope",
      `scope change ${resourceScope.type}`,
    );
  }

  const snapshot = assetStore.snapshot();
  const first = snapshot.snapshots[0]!;
  expectInvalid(
    () =>
      store({
        snapshot: {
          ...snapshot,
          snapshots: [
            first,
            {
              ...first,
              ref: { ...first.ref, revision: "p9" },
              asset: {
                ...first.asset,
                value: {
                  ...first.asset.value,
                  updatedAt: 9,
                  scope: { resourceScope: { type: "world", worldId: "world-1" } },
                },
              },
            } as never,
          ],
        },
      }),
    "snapshot.projectScope",
    "restored project scope change",
  );
});

test("asset store rejects cross-project references when targets are stored", () => {
  const assetStore = store();
  assetStore.put({ type: "design", value: design() });
  expectInvalid(
    () =>
      assetStore.put({
        type: "plan",
        value: createPlan({
          id: "plan-b",
          projectId: "project-2",
          revision: {
            id: "rev-1",
            revision: "v1",
            status: "draft",
            activities: [],
            designRef: {
              providerId: "cognitive",
              resourceType: "design",
              resourceId: "study-1",
              revision: "study-r1",
            },
            createdAt: 1,
          },
        }),
      }),
    "asset.plan.designRef",
    "plan referencing another project's design",
  );

  const blueprintValue = blueprint();
  assetStore.put({ type: "blueprint", value: blueprintValue });
  expectInvalid(
    () =>
      assetStore.put({
        type: "construction-plan",
        value: createConstructionPlan({
          id: "construction-2",
          projectId: "project-2",
          revision: {
            id: "rev-1",
            revision: "v1",
            blueprint: blueprintValue,
            blueprintRef: {
              providerId: "cognitive",
              resourceType: "blueprint",
              resourceId: "blueprint-1",
              revision: "rev-1",
            },
            phases: [{ id: "phase-1", title: "build", order: 0 }],
            tasks: [{ id: "t1", phaseId: "phase-1", objective: "do it" }],
            resourceFacts: [],
            createdAt: 1,
          },
        }),
      }),
    "asset.constructionPlan.blueprintRef",
    "construction referencing another project's blueprint",
  );

  expectInvalid(
    () =>
      assetStore.put({
        type: "blueprint",
        value: createBlueprint({
          id: "blueprint-2",
          projectId: "project-2",
          revision: {
            id: "rev-1",
            revision: "v1",
            intent: { statement: "second" },
            components: [],
            relations: [],
            representation: { kind: "topological", nodes: [] },
            provenance: {
              recordedAt: 1,
              designRef: {
                providerId: "cognitive",
                resourceType: "design",
                resourceId: "study-1",
                revision: "study-r1",
              },
              designAlternativeId: "alt-1",
              requirementIds: [],
              spatialRefs: [],
              knowledgeRefs: [],
              evidence: [],
            },
            createdAt: 1,
          },
        }),
      }),
    "asset.blueprint.designRef",
    "blueprint referencing another project's design",
  );

  const reverse = store();
  reverse.put({
    type: "plan",
    value: createPlan({
      id: "plan-b",
      projectId: "project-2",
      revision: {
        id: "rev-1",
        revision: "v1",
        status: "draft",
        activities: [],
        designRef: {
          providerId: "cognitive",
          resourceType: "design",
          resourceId: "study-1",
          revision: "study-r1",
        },
        createdAt: 1,
      },
    }),
  });
  expectInvalid(
    () => reverse.put({ type: "design", value: design() }),
    "asset.projectId",
    "late target conflicting with a stored cross-project reference",
  );

  const blueprintReverse = store();
  blueprintReverse.put({
    type: "blueprint",
    value: createBlueprint({
      id: "blueprint-b",
      projectId: "project-2",
      revision: {
        id: "rev-1",
        revision: "v1",
        intent: { statement: "second" },
        components: [],
        relations: [],
        representation: { kind: "topological", nodes: [] },
        provenance: {
          recordedAt: 1,
          designRef: {
            providerId: "cognitive",
            resourceType: "design",
            resourceId: "study-1",
            revision: "study-r1",
          },
          designAlternativeId: "alt-1",
          requirementIds: [],
          spatialRefs: [],
          knowledgeRefs: [],
          evidence: [],
        },
        createdAt: 1,
      },
    }),
  });
  expectInvalid(
    () => blueprintReverse.put({ type: "design", value: design() }),
    "asset.projectId",
    "late design conflicting with a stored blueprint reference",
  );

  const foreignTarget = store();
  foreignTarget.put({
    type: "assessment",
    value: {
      ...assessment("project-1"),
      id: "assessment-foreign",
      kind: "resource",
      createdAt: 10,
      target: {
        providerId: "world",
        resourceType: "design",
        resourceId: "study-1",
        revision: "study-r1",
      },
    },
  });
  foreignTarget.put({
    type: "design",
    value: { ...design(), projectId: "project-2" },
  });
  assert.equal(
    foreignTarget.query({ types: ["design"] }).items[0]?.projectId,
    "project-2",
  );

  const lateProject = store();
  lateProject.put({
    type: "assessment",
    value: {
      ...assessment("project-1"),
      id: "assessment-project",
      kind: "resource",
      createdAt: 10,
      target: {
        providerId: "cognitive",
        resourceType: "project",
        resourceId: "project-9",
      },
    },
  });
  expectInvalid(
    () =>
      lateProject.put({
        type: "project",
        value: project("project-9", "Nine", 2),
      }),
    "asset.projectId",
    "late project conflicting with an assessment target",
  );

  const assessmentReverse = store();
  assessmentReverse.put({
    type: "assessment",
    value: {
      ...assessment("project-2"),
      id: "assessment-a",
      kind: "resource",
      createdAt: 10,
      target: {
        providerId: "cognitive",
        resourceType: "assessment",
        resourceId: "assessment-b",
      },
    },
  });
  expectInvalid(
    () =>
      assessmentReverse.put({
        type: "assessment",
        value: {
          ...assessment("project-1"),
          id: "assessment-b",
          createdAt: 11,
        },
      }),
    "asset.projectId",
    "late assessment conflicting with a stored assessment target",
  );

  const sameProject = store();
  sameProject.put({
    type: "assessment",
    value: {
      ...assessment("project-9"),
      id: "assessment-project-9",
      kind: "resource",
      createdAt: 10,
      target: {
        providerId: "cognitive",
        resourceType: "project",
        resourceId: "project-9",
      },
    },
  });
  sameProject.put({
    type: "project",
    value: project("project-9", "Nine", 2),
  });
  const restored = store({ snapshot: sameProject.snapshot() });
  assert.equal(restored.query({}).items.length, 2);

  expectInvalid(
    () =>
      assetStore.put({
        type: "project",
        value: {
          ...project("project-2", "Second", 1),
          currentBlueprintRef: {
            providerId: "cognitive",
            resourceType: "blueprint",
            resourceId: "blueprint-1",
            revision: "rev-1",
          },
        },
      }),
    "asset.currentBlueprintRef",
    "project referencing another project's blueprint",
  );

  assetStore.put({ type: "plan", value: plan() });
  expectInvalid(
    () =>
      assetStore.put({
        type: "project",
        value: {
          ...project("project-2", "Second", 1),
          currentPlanRef: {
            providerId: "cognitive",
            resourceType: "plan",
            resourceId: "plan-1",
            revision: "rev-1",
          },
        },
      }),
    "asset.currentPlanRef",
    "project referencing another project's plan",
  );
});

test("asset store rejects invalid assets, queries and restored snapshots", () => {
  const assetStore = store();
  expectInvalid(
    () => assetStore.put({ type: "goal", value: {} } as never),
    "asset.type",
    "unknown asset type",
  );
  expectInvalid(
    () => assetStore.put(null as never),
    "asset.type",
    "null asset",
  );
  expectInvalid(
    () =>
      assetStore.put({
        type: "project",
        value: { ...project(), extra: true },
      } as never),
    "asset.project.extra",
    "unknown project field",
  );
  expectInvalid(
    () =>
      assetStore.put({
        type: "plan",
        value: { ...plan(), currentRevisionId: "missing" },
      }),
    "asset.plan.currentRevisionId",
    "inconsistent revision chain",
  );
  expectInvalid(
    () => assetStore.query({ cursor: "abc" }),
    "cursor",
    "invalid cursor",
  );
  expectInvalid(
    () => assetStore.query({ limit: 0 }),
    "limit",
    "invalid limit",
  );
  expectInvalid(
    () => assetStore.query({ text: "x".repeat(2_001) }),
    "text",
    "oversized query",
  );

  const scopedStore = store();
  scopedStore.put({ type: "plan", value: plan() });
  expectInvalid(
    () =>
      scopedStore.put({
        type: "assessment",
        value: {
          ...assessment("project-2"),
          id: "assessment-2",
          createdAt: 9,
        },
      }),
    "asset.assessment.target",
    "assessment project mismatch",
  );
  expectInvalid(
    () =>
      scopedStore.put({
        type: "plan-attempt",
        value: {
          ...attempt("project-2"),
          id: "attempt-9",
        },
      }),
    "asset.planAttempt.planRef",
    "attempt project mismatch",
  );

  const valid = assetStore.put({ type: "project", value: project() });
  assert.ok(valid);
  assetStore.put({ type: "plan", value: plan() });
  const snapshot = assetStore.snapshot();
  const tampered = {
    ...snapshot,
    snapshots: snapshot.snapshots.map((entry) => ({
      ...entry,
      ref: { ...entry.ref, revision: "bogus" },
    })),
  };
  expectInvalid(
    () => store({ snapshot: tampered }),
    "snapshot",
    "mismatched snapshot ref",
  );
  expectInvalid(
    () =>
      store({
        snapshot: {
          ...snapshot,
          snapshots: snapshot.snapshots.map((entry) => ({
            ...entry,
            ref: { ...entry.ref, extra: true },
          })),
        },
      }),
    "snapshot.ref.extra",
    "snapshot ref with unknown field",
  );
  expectInvalid(
    () =>
      store({
        snapshot: {
          ...snapshot,
          snapshots: snapshot.snapshots.map((entry) => ({
            ...entry,
            ref: { ...entry.ref, contentHash: "forged" },
          })),
        },
      }),
    "snapshot.ref.contentHash",
    "snapshot ref with content hash",
  );
  expectInvalid(
    () => store({ snapshot: { ...snapshot, providerId: "other" } }),
    "snapshot",
    "snapshot provider mismatch",
  );
  expectInvalid(
    () =>
      store({
        snapshot: { ...snapshot, version: 3 } as never,
      }),
    "snapshot",
    "unsupported snapshot version",
  );
  expectInvalid(
    () => store({ maxSnapshots: 0 }),
    "maxSnapshots",
    "invalid max snapshots",
  );
  expectInvalid(
    () => store({ snapshot, maxSnapshots: 1 }),
    "snapshot",
    "restored snapshots exceed bound",
  );

  const bounded = store({ maxSnapshots: 1 });
  bounded.put({ type: "project", value: project() });
  expectInvalid(
    () => bounded.put({ type: "plan", value: plan() }),
    "store",
    "snapshot limit",
  );
});
