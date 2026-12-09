import assert from "node:assert/strict";
import test from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { encodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import {
  createToolHandleStore,
  DEFAULT_MAX_HANDLES_PER_KIND,
  projectCapabilityPage,
  projectQueryResult,
  projectReadResult,
  projectWorldStatus,
  resolveCursorInput,
} from "@ludensagent/core/extensions/tool-projection.ts";
import { encodeResourceIdentity } from "@ludensagent/core/extensions/validation.ts";

const SAMPLE_SKILL_REF: SkillRef = {
  namespace: "minecraft.java",
  skillId: "block.mine",
  version: "1.0.0",
  contentHash: `sha256:${"a".repeat(64)}`,
};
const SAMPLE_DEP_REF: SkillRef = {
  namespace: "minecraft.java",
  skillId: "move.step",
  version: "1.0.0",
  contentHash: `sha256:${"b".repeat(64)}`,
};
const SAMPLE_SKILL_DOC_ID = encodeSkillDocumentId(SAMPLE_SKILL_REF);
const DOC_IDENTITY = encodeResourceIdentity({
  kind: "document",
  providerId: "l6-skills",
  key: SAMPLE_SKILL_DOC_ID,
});
const ENTRY_IDENTITY = encodeResourceIdentity({
  kind: "entry",
  providerId: "l6-skills",
  key: "entry_1",
});
const REF_IDENTITY = encodeResourceIdentity({
  kind: "reference",
  providerId: "l6-skills",
  key: "ref_1",
});
const SPATIAL_SOURCE_IDENTITY = encodeResourceIdentity({
  kind: "document",
  providerId: "mc-spatial",
  key: "mc-spatial",
});
const COGNITIVE_SOURCE_IDENTITY = encodeResourceIdentity({
  kind: "document",
  providerId: "cog",
  key: "cog",
});
const WORLD_SOURCE_IDENTITY = encodeResourceIdentity({
  kind: "document",
  providerId: "mc-world",
  key: "mc-world",
});

test("ToolHandleStore deduplicates, isolates versions, evicts LRU, and fails closed on unknown or cross-kind handles", () => {
  assert.equal(DEFAULT_MAX_HANDLES_PER_KIND, 512);
  assert.throws(
    () => createToolHandleStore({ maxEntriesPerKind: 0 }),
    RangeError,
  );
  assert.throws(
    () => createToolHandleStore({ maxEntriesPerKind: 1.5 }),
    RangeError,
  );

  const store = createToolHandleStore({ maxEntriesPerKind: 2 });
  const refA = {
    providerId: "l6-skills",
    documentId: SAMPLE_SKILL_DOC_ID,
    version: "1.0.0",
    contentHash: SAMPLE_SKILL_REF.contentHash,
  };
  const refAOtherVersion = { ...refA, version: "2.0.0" };
  const refB = { providerId: "knowledge", documentId: "mining", section: "top" };
  const refC = { providerId: "knowledge", documentId: "crafting" };

  const hA = store.projectDocumentRef(refA);
  assert.equal(hA, "doc_1");
  assert.equal(store.projectDocumentRef({ ...refA }), "doc_1");
  const hA2 = store.projectDocumentRef(refAOtherVersion);
  assert.equal(hA2, "doc_2");

  // Mutating caller input or resolved output must not corrupt the store.
  const resolvedA = store.resolveDocumentRef("doc_1");
  assert.deepEqual(resolvedA, refA);
  if (resolvedA !== undefined) {
    (resolvedA as { providerId: string }).providerId = "mutated";
  }
  assert.equal(store.resolveDocumentRef("doc_1")?.providerId, "l6-skills");

  // Resolve refreshed doc_1, so inserting refB evicts doc_2 (LRU) rather than doc_1.
  const hB = store.projectDocumentRef(refB);
  assert.equal(hB, "doc_3");
  assert.equal(store.resolveDocumentRef("doc_2"), undefined);
  assert.deepEqual(store.resolveDocumentRef("doc_1"), refA);
  assert.deepEqual(store.resolveDocumentRef("doc_3"), refB);

  // Inserting refC evicts doc_1 now that doc_3 was most recently touched.
  const hC = store.projectDocumentRef(refC);
  assert.equal(hC, "doc_4");
  assert.equal(store.resolveDocumentRef("doc_1"), undefined);
  assert.deepEqual(store.resolveDocumentRef("doc_4"), refC);

  // Unknown, malformed, and cross-kind handles fail closed.
  const invalidDocHandles = ["doc_0", "doc_99", "cur_1", "sk_1", "", "doc_1x"];
  for (const bad of invalidDocHandles) {
    assert.equal(store.resolveDocumentRef(bad), undefined, bad);
  }

  // Cursors and skills have independent bounded maps and fail closed on cross-kind lookups.
  const cur1 = store.projectCursor("ccur_long_base64_cursor_1");
  const cur2 = store.projectCursor("ccur_long_base64_cursor_2");
  assert.equal(cur1, "cur_1");
  assert.equal(store.projectCursor("ccur_long_base64_cursor_1"), "cur_1");
  assert.equal(store.resolveCursor("cur_1"), "ccur_long_base64_cursor_1");
  assert.equal(store.resolveCursor("cur_99"), undefined);
  const cur3 = store.projectCursor("qcur_long_base64_cursor_3");
  assert.equal(cur3, "cur_3");
  assert.equal(store.resolveCursor(cur2), undefined);

  const sk1 = store.projectSkillRef(SAMPLE_SKILL_REF);
  assert.equal(sk1, "sk_1");
  assert.deepEqual(store.resolveSkillRef("sk_1"), SAMPLE_SKILL_REF);
  assert.equal(store.resolveSkillRef("sk_99"), undefined);
  assert.equal(store.resolveSkillRef("doc_4"), undefined);
  assert.equal(store.resolveSkillRef("cur_1"), undefined);
  assert.equal(store.resolveSkillRef(""), undefined);

  // Readable identifiers resolve unambiguously for discovered Skills and fail closed otherwise.
  const readableStore = createToolHandleStore({ maxEntriesPerKind: 4 });
  const craftV1: SkillRef = {
    namespace: "game.alpha",
    skillId: "craft.recipe",
    version: "1.0.0",
    contentHash: "sha256:craft1",
  };
  const moveV1: SkillRef = {
    namespace: "game.alpha",
    skillId: "move.step",
    version: "1.0.0",
    contentHash: "sha256:move1",
  };
  readableStore.projectSkillRef(craftV1);
  readableStore.projectSkillRef(moveV1);
  for (const [label, query, expected] of [
    ["bare skillId", "craft.recipe", craftV1],
    ["namespace/skillId", "game.alpha/craft.recipe", craftV1],
    ["namespace/skillId@version", "game.alpha/craft.recipe@1.0.0", craftV1],
    ["undiscovered skillId", "block.mine", undefined],
  ] as const) {
    assert.deepEqual(readableStore.resolveSkillRef(query), expected, label);
  }
  // Ambiguous across two versions: bare and namespace/skillId fail closed; exact version resolves.
  const craftV2: SkillRef = {
    ...craftV1,
    version: "2.0.0",
    contentHash: "sha256:craft2",
  };
  readableStore.projectSkillRef(craftV2);
  assert.equal(readableStore.resolveSkillRef("craft.recipe"), undefined);
  assert.equal(readableStore.resolveSkillRef("game.alpha/craft.recipe"), undefined);
  assert.deepEqual(
    readableStore.resolveSkillRef("game.alpha/craft.recipe@1.0.0"),
    craftV1,
  );
  assert.deepEqual(
    readableStore.resolveSkillRef("game.alpha/craft.recipe@2.0.0"),
    craftV2,
  );
  // Ambiguous across two hashes of the same version: fails closed; numeric sk_ handle still resolves.
  const craftV2Alt: SkillRef = {
    ...craftV2,
    contentHash: "sha256:craft2b",
  };
  const altHandle = readableStore.projectSkillRef(craftV2Alt);
  assert.equal(
    readableStore.resolveSkillRef("game.alpha/craft.recipe@2.0.0"),
    undefined,
  );
  assert.deepEqual(readableStore.resolveSkillRef(altHandle), craftV2Alt);

  // Cross-namespace ambiguity fails closed on bare skillId and resolves when namespace-qualified.
  const nsStore = createToolHandleStore({ maxEntriesPerKind: 2 });
  const ns1Move: SkillRef = {
    namespace: "ns1",
    skillId: "move.step",
    version: "1.0.0",
    contentHash: "sha256:m1",
  };
  const ns2Move: SkillRef = {
    namespace: "ns2",
    skillId: "move.step",
    version: "1.0.0",
    contentHash: "sha256:m2",
  };
  nsStore.projectSkillRef(ns1Move);
  nsStore.projectSkillRef(ns2Move);
  assert.equal(nsStore.resolveSkillRef("move.step"), undefined);
  // Resolving ns1/move.step promotes it in LRU order so ns2/move.step is evicted next.
  assert.deepEqual(nsStore.resolveSkillRef("ns1/move.step"), ns1Move);
  const ns3Other: SkillRef = {
    namespace: "ns3",
    skillId: "other.op",
    version: "1.0.0",
    contentHash: "sha256:o1",
  };
  nsStore.projectSkillRef(ns3Other);
  assert.equal(nsStore.resolveSkillRef("ns2/move.step"), undefined);
  assert.deepEqual(nsStore.resolveSkillRef("move.step"), ns1Move);

  // resolveCursorInput resolves valid cur_N, rejects cross-kind/unknown handles, and passes raw cursors.
  assert.deepEqual(resolveCursorInput(undefined, store), { ok: true });
  assert.deepEqual(resolveCursorInput("cur_1", store), {
    ok: true,
    cursor: "ccur_long_base64_cursor_1",
  });
  assert.deepEqual(resolveCursorInput("ccur_legacy_raw", store), {
    ok: true,
    cursor: "ccur_legacy_raw",
  });
  for (const rejected of ["cur_99", "doc_4", "sk_1"]) {
    const result = resolveCursorInput(rejected, store);
    assert.equal(result.ok, false, rejected);
  }
});

test("L5/L6 projections strip opaque Base64/hash plumbing while preserving facts, L5 citation refs, and readable handles", () => {
  const store = createToolHandleStore();
  interface EntryCase {
    readonly name: string;
    readonly entry: ContextEntry;
    readonly expectedRef?: {
      readonly providerId: string;
      readonly documentId: string;
      readonly version?: string;
      readonly section?: string;
      readonly contentHash?: string;
    };
    readonly expectedSkill?: SkillRef;
    readonly expectedMetadata?: Record<string, unknown>;
    readonly expectedReferences?: readonly string[];
  }

  const cases: readonly EntryCase[] = [
    {
      name: "knowledge entry projects document sourceId, keeps human skill.* label, and strips opaque tokens",
      entry: {
        id: ENTRY_IDENTITY,
        type: "knowledge",
        source: "knowledge",
        sourceId: DOC_IDENTITY,
        sourceVersion: "1.0.0",
        title: "Mining mechanics",
        content: "Stone requires a pickaxe.",
        createdAt: 1_000,
        contentHash: SAMPLE_SKILL_REF.contentHash,
        provenance: "source",
        freshness: "recent",
        references: [DOC_IDENTITY, "observation:1"],
        metadata: {
          provenance: { kind: "authoritative", recordedAt: 1_000 },
          category: "mechanics",
          topicLabel: "skill.combat",
          noteTag: "res_human_note",
          opaqueNoise: ENTRY_IDENTITY,
          opaqueCursor: "qcur_opaque_token",
          opaqueSkillDoc: SAMPLE_SKILL_DOC_ID,
          opaqueList: [ENTRY_IDENTITY, REF_IDENTITY],
        },
      },
      expectedRef: {
        providerId: "l6-skills",
        documentId: SAMPLE_SKILL_DOC_ID,
        version: "1.0.0",
        contentHash: SAMPLE_SKILL_REF.contentHash,
      },
      expectedMetadata: {
        category: "mechanics",
        topicLabel: "skill.combat",
        noteTag: "res_human_note",
      },
      expectedReferences: ["observation:1"],
    },
    {
      name: "skill entry projects metadata.skillRef to sk_N and strips raw skillRef/dependencyRefs hashes",
      entry: {
        id: ENTRY_IDENTITY,
        type: "skill",
        source: "skill",
        sourceId: DOC_IDENTITY,
        sourceVersion: "1.0.0",
        title: "block.mine",
        content: "Mine one block.",
        createdAt: 1_500,
        contentHash: SAMPLE_SKILL_REF.contentHash,
        provenance: "source",
        freshness: "current",
        metadata: {
          resourceProviderId: "l6-skills",
          documentId: SAMPLE_SKILL_DOC_ID,
          skillRef: SAMPLE_SKILL_REF,
          dependencyRefs: [SAMPLE_DEP_REF],
          lineage: { relation: "derived_from", sources: [SAMPLE_DEP_REF] },
          availability: "available",
        },
      },
      expectedRef: {
        providerId: "l6-skills",
        documentId: SAMPLE_SKILL_DOC_ID,
        version: "1.0.0",
        contentHash: SAMPLE_SKILL_REF.contentHash,
      },
      expectedSkill: SAMPLE_SKILL_REF,
      expectedMetadata: {
        resourceProviderId: "l6-skills",
        availability: "available",
      },
    },
    {
      name: "spatial overview prefers metadata.spatialReadRef over namespaced sourceId and keeps spatialRef",
      entry: {
        id: ENTRY_IDENTITY,
        type: "state",
        source: "spatial",
        sourceId: SPATIAL_SOURCE_IDENTITY,
        title: "Spatial overview: overworld",
        content: "freeRegions=2\nobjects=3",
        createdAt: 2_000,
        provenance: "summary",
        freshness: "current",
        synthetic: true,
        metadata: {
          spatialRef: {
            providerId: "mc-spatial",
            resourceType: "spatial_projection",
            resourceId: "proj_1",
            revision: "rev-3",
          },
          spatialReadRef: {
            providerId: "mc-spatial",
            documentId: "spatial:proj_1",
            version: "rev-3",
            section: "overview",
            contentHash: "sha256:spatial",
          },
          validity: "current",
          coverageComplete: false,
        },
      },
      expectedRef: {
        providerId: "mc-spatial",
        documentId: "spatial:proj_1",
        version: "rev-3",
        section: "overview",
        contentHash: "sha256:spatial",
      },
      expectedMetadata: {
        spatialRef: {
          providerId: "mc-spatial",
          resourceType: "spatial_projection",
          resourceId: "proj_1",
          revision: "rev-3",
        },
        validity: "current",
        coverageComplete: false,
      },
    },
    {
      name: "cognitive summary prefers metadata.cognitiveReadRef over namespaced sourceId, keeps cognitiveRef, and strips evidenceReferences",
      entry: {
        id: ENTRY_IDENTITY,
        type: "state",
        source: "cognitive",
        sourceId: COGNITIVE_SOURCE_IDENTITY,
        sourceVersion: "1",
        title: "Gather wood",
        content: "asset=goal\nstatus=active",
        createdAt: 3_000,
        provenance: "summary",
        freshness: "unknown",
        metadata: {
          cognitiveRef: {
            providerId: "cog",
            resourceType: "goal",
            resourceId: "g1",
            revision: "1",
          },
          cognitiveReadRef: {
            providerId: "cog",
            documentId: "cognitive:goal:g1",
            version: "1",
          },
          evidenceReferences: [
            { providerId: "cog", resourceType: "memory", resourceId: "m1" },
          ],
          assetType: "goal",
          status: "active",
        },
      },
      expectedRef: {
        providerId: "cog",
        documentId: "cognitive:goal:g1",
        version: "1",
      },
      expectedMetadata: {
        cognitiveRef: {
          providerId: "cog",
          resourceType: "goal",
          resourceId: "g1",
          revision: "1",
        },
        assetType: "goal",
        status: "active",
      },
    },
    {
      name: "memory entry omits ref when not document-backed and keeps resourceRef for learning__propose",
      entry: {
        id: ENTRY_IDENTITY,
        type: "memory",
        source: "memory",
        sourceId: encodeResourceIdentity({
          kind: "document",
          providerId: "memory_1",
          key: "memory_1",
        }),
        title: "episodic",
        content: "Found oak trees north of spawn.",
        createdAt: 4_000,
        expiresAt: 9_000,
        provenance: "source",
        freshness: "recent",
        references: [REF_IDENTITY],
        metadata: {
          resourceRef: {
            providerId: "memory_1",
            resourceType: "memory",
            resourceId: "m1",
            revision: "1",
          },
          confidence: 0.9,
          claim: "oak trees north",
        },
      },
      expectedMetadata: {
        resourceRef: {
          providerId: "memory_1",
          resourceType: "memory",
          resourceId: "m1",
          revision: "1",
        },
        confidence: 0.9,
        claim: "oak trees north",
      },
    },
    {
      name: "domain memory entry projects metadata.memoryReadRef to doc_N and keeps resourceRef",
      entry: {
        id: ENTRY_IDENTITY,
        type: "memory",
        source: "memory",
        title: "route",
        content: "Ruined portal at (194, 63, -538).",
        createdAt: 4_200,
        provenance: "source",
        freshness: "recent",
        metadata: {
          resourceRef: {
            providerId: "memory:hindsight",
            resourceType: "memory",
            resourceId: "mem_1",
            revision: "1",
          },
          memoryReadRef: {
            providerId: "memory:hindsight",
            documentId: "memory:mem_1",
            version: "1",
            contentHash: "sha256:mem1",
          },
          category: "route",
        },
      },
      expectedRef: {
        providerId: "memory:hindsight",
        documentId: "memory:mem_1",
        version: "1",
        contentHash: "sha256:mem1",
      },
      expectedMetadata: {
        resourceRef: {
          providerId: "memory:hindsight",
          resourceType: "memory",
          resourceId: "mem_1",
          revision: "1",
        },
        category: "route",
      },
    },
    {
      name: "worldState entry with namespaced sourceId emits no bogus ref",
      entry: {
        id: ENTRY_IDENTITY,
        type: "state",
        source: "world",
        sourceId: WORLD_SOURCE_IDENTITY,
        content: "self.health = 20",
        createdAt: 4_500,
        provenance: "source",
        freshness: "current",
      },
    },
    {
      name: "malformed spatialReadRef and malformed skillRef omit handles and strip empty metadata",
      entry: {
        id: "spatial:mc-spatial:bad",
        type: "state",
        source: "spatial",
        sourceId: SPATIAL_SOURCE_IDENTITY,
        content: "partial",
        createdAt: 5_000,
        provenance: "summary",
        freshness: "unknown",
        metadata: {
          spatialReadRef: { providerId: "mc-spatial", documentId: "" },
          skillRef: { namespace: "mc", skillId: "" },
          evidenceRefs: [ENTRY_IDENTITY],
          emptySlot: undefined,
        },
      },
    },
  ];

  for (const item of cases) {
    const queryProjected = projectQueryResult(
      {
        entries: [item.entry],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      },
      store,
    );
    const projected = (
      queryProjected.entries as Array<Record<string, unknown>>
    )[0]!;
    const json = JSON.stringify(projected);
    assert.equal(
      json.includes("res_Wy"),
      false,
      `${item.name}: leaked encoded res_`,
    );
    assert.equal(
      json.includes("skill.Wy"),
      false,
      `${item.name}: leaked encoded skill.`,
    );
    assert.equal(
      json.includes("sha256:"),
      false,
      `${item.name}: leaked sha256:`,
    );
    assert.equal("id" in projected, false, item.name);
    assert.equal("sourceId" in projected, false, item.name);
    assert.equal("contentHash" in projected, false, item.name);
    assert.deepEqual(projected.metadata, item.expectedMetadata, item.name);
    assert.deepEqual(projected.references, item.expectedReferences, item.name);
    if (item.expectedRef === undefined) {
      assert.equal(projected.ref, undefined, item.name);
    } else {
      assert.match(String(projected.ref), /^doc_[1-9]\d*$/, item.name);
      assert.deepEqual(
        store.resolveDocumentRef(String(projected.ref)),
        item.expectedRef,
        item.name,
      );
    }
    if (item.expectedSkill === undefined) {
      assert.equal(projected.skill, undefined, item.name);
    } else {
      assert.equal(projected.skill, item.expectedSkill.skillId, item.name);
      assert.deepEqual(
        store.resolveSkillRef(String(projected.skill)),
        item.expectedSkill,
        item.name,
      );
    }
  }
});

test("query, read, capability, and world status projections emit only short handles", () => {
  const store = createToolHandleStore();
  const canonicalRef: DocumentReference = {
    id: DOC_IDENTITY,
    source: "skill",
    documentId: DOC_IDENTITY,
    version: "1.0.0",
    section: "inputContract",
    contentHash: SAMPLE_SKILL_REF.contentHash,
    summary: "Mine a target block",
  };
  const nonCanonicalRef: DocumentReference = {
    id: "plain_ref",
    source: "knowledge",
    documentId: "plain_doc",
    contentHash: "",
    summary: "Plain guide",
  };

  const queryProjected = projectQueryResult(
    {
      entries: [
        {
          id: ENTRY_IDENTITY,
          type: "skill",
          source: "skill",
          sourceId: DOC_IDENTITY,
          sourceVersion: "1.0.0",
          title: "block.mine",
          content: "Mine one block.",
          createdAt: 1_000,
          contentHash: SAMPLE_SKILL_REF.contentHash,
          provenance: "source",
          freshness: "current",
        },
      ],
      references: [canonicalRef, nonCanonicalRef],
      completeness: "complete",
      issues: [],
      truncated: true,
      nextCursor: "qcur_opaque_base64_cursor",
    },
    store,
  );
  const queryJson = JSON.stringify(queryProjected);
  assert.equal(queryJson.includes("res_Wy"), false);
  assert.equal(queryJson.includes("qcur_"), false);
  assert.equal(queryJson.includes("sha256:"), false);
  assert.equal(queryProjected.nextCursor, "cur_1");
  assert.equal(store.resolveCursor("cur_1"), "qcur_opaque_base64_cursor");
  const refs = queryProjected.references as Array<Record<string, unknown>>;
  assert.match(String(refs[0]?.ref), /^doc_[1-9]\d*$/);
  assert.equal(refs[1]?.documentId, "plain_doc");

  const readProjected = projectReadResult(
    {
      ref: {
        providerId: "l6-skills",
        documentId: SAMPLE_SKILL_DOC_ID,
        version: "1.0.0",
        contentHash: SAMPLE_SKILL_REF.contentHash,
      },
      entry: {
        id: ENTRY_IDENTITY,
        type: "skill",
        source: "skill",
        sourceId: DOC_IDENTITY,
        sourceVersion: "1.0.0",
        content: "Input schema: { x, y, z }",
        createdAt: 1_000,
        contentHash: SAMPLE_SKILL_REF.contentHash,
        provenance: "source",
        freshness: "current",
      },
      references: [canonicalRef],
      truncated: true,
      nextCursor: "rcur_opaque_base64_cursor",
    },
    store,
  );
  const readJson = JSON.stringify(readProjected);
  assert.equal("requestedRef" in readProjected, false);
  assert.equal(readJson.includes("sha256:"), false);
  assert.equal(readJson.includes("rcur_"), false);
  assert.equal(readProjected.version, "1.0.0");
  assert.match(String(readProjected.ref), /^doc_[1-9]\d*$/);
  assert.equal(readProjected.nextCursor, "cur_2");
  assert.equal(store.resolveCursor("cur_2"), "rcur_opaque_base64_cursor");

  const capProjected = projectCapabilityPage(
    {
      items: [
        {
          id: ENTRY_IDENTITY,
          ownerId: "l6-skills",
          providerId: "l6-skills",
          name: "block.mine",
          description: "Mine one block.",
          signature: "block.mine(x: number, y: number, z: number)",
          kind: "skill",
          availability: "available",
          version: "1.0.0",
          tags: ["gathering"],
          documentRef: {
            providerId: "l6-skills",
            documentId: SAMPLE_SKILL_DOC_ID,
            version: "1.0.0",
            contentHash: SAMPLE_SKILL_REF.contentHash,
          },
          skillRef: SAMPLE_SKILL_REF,
          usage: { type: "tool", executionToolName: "skill__execute" },
        },
        {
          id: "guide_1",
          ownerId: "l6-skills",
          name: "survival_guide",
          description: "General notes.",
          kind: "tool",
          availability: "unavailable",
          tags: [],
          usage: { type: "guide", relatedTools: ["resource__read"] },
          unavailableReason: "not_bound",
          availabilityReason: "missing adapter binding",
        },
      ],
      completeness: "complete",
      issues: [],
      truncated: true,
      nextCursor: "ccur_opaque_base64_cursor",
    },
    store,
  );
  const capJson = JSON.stringify(capProjected);
  assert.equal(capJson.includes("skill.Wy"), false);
  assert.equal(capJson.includes("sha256:"), false);
  assert.equal(capJson.includes("ccur_"), false);
  assert.equal(capJson.includes("res_Wy"), false);
  const items = capProjected.items as Array<Record<string, unknown>>;
  assert.equal(items[0]?.ref, readProjected.ref);
  assert.equal("doc" in (items[0] ?? {}), false);
  assert.equal(items[0]?.skill, "block.mine");
  assert.deepEqual(store.resolveSkillRef("block.mine"), SAMPLE_SKILL_REF);
  assert.deepEqual(store.resolveSkillRef("sk_1"), SAMPLE_SKILL_REF);
  assert.equal(items[1]?.tags, undefined);
  assert.equal(items[1]?.unavailableReason, "not_bound");
  assert.equal(items[1]?.availabilityReason, "missing adapter binding");
  assert.equal(capProjected.nextCursor, "cur_3");
  assert.equal(store.resolveCursor("cur_3"), "ccur_opaque_base64_cursor");

  const worldProjected = projectWorldStatus(
    {
      entries: [
        {
          id: ENTRY_IDENTITY,
          type: "state",
          source: "world",
          title: "self · health",
          content: "self · health: 20",
          createdAt: 5_000,
          provenance: "source",
          freshness: "current",
          metadata: {
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "health" },
            stateStatus: "known",
            freshness: { status: "current", verifiedAt: 4_900 },
          },
        },
      ],
      references: [],
      completeness: "complete",
      issues: [],
      truncated: true,
      nextCursor: "qcur_world_next",
    },
    store,
  );
  const worldJson = JSON.stringify(worldProjected);
  assert.equal(worldJson.includes("qcur_"), false);
  assert.equal(worldProjected.nextCursor, "cur_4");
  assert.equal(store.resolveCursor("cur_4"), "qcur_world_next");
  assert.deepEqual(worldProjected.facts, [
    {
      subject: "self",
      property: "minecraft:health",
      value: "20",
      status: "known",
      freshness: "current",
      provenance: "source",
      observedAt: 4_900,
    },
  ]);
});

test("scoped ToolHandleStore isolates handles across restarts and retains recent skill-to-doc mappings", () => {
  assert.throws(
    () => createToolHandleStore({ scopeTag: "BAD!" }),
    RangeError,
  );
  const boot1 = createToolHandleStore({ scopeTag: "a1b2" });
  const boot2 = createToolHandleStore({ scopeTag: "c3d4" });

  const sk1 = boot1.projectSkillRef(SAMPLE_SKILL_REF);
  const doc1 = boot1.projectDocumentRef({
    providerId: "l6-skills",
    documentId: SAMPLE_SKILL_DOC_ID,
    version: "1.0.0",
    contentHash: SAMPLE_SKILL_REF.contentHash,
  });
  const cur1 = boot1.projectCursor("ccur_page_2");
  assert.equal(sk1, "sk_a1b2_1");
  assert.equal(doc1, "doc_a1b2_1");
  assert.equal(cur1, "cur_a1b2_1");

  // Handles from boot 1 fail closed in boot 2 even though both start at index 1.
  const sk2 = boot2.projectSkillRef({
    ...SAMPLE_SKILL_REF,
    skillId: "item.pickup",
  });
  assert.equal(sk2, "sk_c3d4_1");
  assert.equal(boot2.resolveSkillRef(sk1), undefined);
  assert.equal(boot2.resolveDocumentRef(doc1), undefined);
  assert.equal(boot2.resolveCursor(cur1), undefined);

  boot1.rememberSkillDocument(SAMPLE_SKILL_REF, {
    providerId: "l6-skills",
    documentId: SAMPLE_SKILL_DOC_ID,
    version: "1.0.0",
    contentHash: SAMPLE_SKILL_REF.contentHash,
    section: "inputContract",
  });
  assert.deepEqual(boot1.recentSkillMappings(4), [
    {
      skillHandle: "sk_a1b2_1",
      documentHandle: "doc_a1b2_1",
      skillRef: SAMPLE_SKILL_REF,
    },
  ]);
  assert.deepEqual(boot1.recentSkillMappings(0), []);
});

test("preferredSkillIdentifier chooses shortest unambiguous readable identifier, disambiguates intra-page collisions, and preserves LRU order", () => {
  const store = createToolHandleStore();
  const mine = SAMPLE_SKILL_REF;
  const moveA = { ...SAMPLE_SKILL_REF, namespace: "ns_a", skillId: "move.step", contentHash: `sha256:${"2".repeat(64)}` };
  const moveB = { ...SAMPLE_SKILL_REF, namespace: "ns_b", skillId: "move.step", contentHash: `sha256:${"3".repeat(64)}` };
  const craftV1 = { ...SAMPLE_SKILL_REF, skillId: "craft.item", version: "1.0.0", contentHash: `sha256:${"4".repeat(64)}` };
  const craftV2 = { ...SAMPLE_SKILL_REF, skillId: "craft.item", version: "2.0.0", contentHash: `sha256:${"5".repeat(64)}` };
  const hashA = { ...SAMPLE_SKILL_REF, skillId: "build.batch", version: "1.0.0", contentHash: `sha256:${"6".repeat(64)}` };
  const hashB = { ...SAMPLE_SKILL_REF, skillId: "build.batch", version: "1.0.0", contentHash: `sha256:${"7".repeat(64)}` };

  // Projecting an intra-page collision disambiguates both items symmetrically.
  const page = projectCapabilityPage(
    {
      items: [mine, moveA, moveB, craftV1, craftV2, hashA, hashB].map(
        (skillRef, index) => ({
          id: `cap_${index}`,
          ownerId: "l6-skills",
          providerId: "l6-skills",
          name: skillRef.skillId,
          description: "desc",
          kind: "skill" as const,
          availability: "available" as const,
          version: skillRef.version,
          skillRef,
          usage: { type: "tool" as const, executionToolName: "skill__execute" },
        }),
      ),
      completeness: "complete",
      issues: [],
      truncated: false,
    },
    store,
  );
  const projected = (page.items as Array<Record<string, unknown>>).map(
    (item) => String(item.skill),
  );
  assert.deepEqual(projected, [
    "block.mine",
    "ns_a/move.step",
    "ns_b/move.step",
    "minecraft.java/craft.item@1.0.0",
    "minecraft.java/craft.item@2.0.0",
    "sk_6",
    "sk_7",
  ]);
  // Every emitted identifier resolves losslessly back to its exact SkillRef.
  const refs = [mine, moveA, moveB, craftV1, craftV2, hashA, hashB];
  for (let i = 0; i < refs.length; i += 1) {
    assert.deepEqual(store.resolveSkillRef(projected[i]!), refs[i], projected[i]);
  }
  // Calling preferredSkillIdentifier on an older item must not reorder recency.
  const beforeOrder = store.recentSkillMappings(10).map((m) => m.skillHandle);
  assert.equal(store.preferredSkillIdentifier(mine), "block.mine");
  const afterOrder = store.recentSkillMappings(10).map((m) => m.skillHandle);
  assert.deepEqual(afterOrder, beforeOrder);
});

test("skill listings bound readable previews and preserve candidate discovery and pagination", () => {
  const handles = createToolHandleStore();
  const items = Array.from({ length: 7 }, (_, index) => {
    const name = `scan.${index}`;
    return {
      id: name, name, ownerId: "skills",
      description: (index === 0 ? "[candidate / untried — trial via skill__execute then promote_after_trial] " : "") +
        "Inspect the selected area. " + "More details about this capability. ".repeat(10),
      kind: "skill" as const, availability: "unknown" as const,
      version: "2", tags: index === 0 ? ["derived"] : [],
      signature: `${name}(area: string)`,
      usage: { type: "tool" as const, executionToolName: "skill__execute" },
      skillRef: { ...SAMPLE_SKILL_REF, skillId: name, version: "2" },
      documentRef: { providerId: "skills", documentId: name, version: "2" },
    };
  });
  const page = projectCapabilityPage({ items, truncated: true, nextCursor: "ccur_page2" }, handles);
  const chars = JSON.stringify(page).length;
  assert.ok(chars <= 2000, `seven-skill projection is ${chars} characters`);
  assert.equal(page.truncated, true);
  assert.equal(handles.resolveCursor(String(page.nextCursor)), "ccur_page2");
  assert.deepEqual(page.usage, { type: "tool", executionToolName: "skill__execute" });
  const rows = page.items as Array<Record<string, unknown>>;
  assert.equal(rows.length, items.length);
  rows.forEach((row, index) => {
    assert.deepEqual(handles.resolveSkillRef(String(row.skill)), items[index]!.skillRef);
    assert.deepEqual(handles.resolveDocumentRef(String(row.ref)), items[index]!.documentRef);
    assert.equal(row.signature, items[index]!.signature);
    assert.match(String(row.description), /Inspect the selected area/);
  });
  assert.match(String(rows[0]?.description), /candidate \/ untried.*promote_after_trial/);
  assert.deepEqual(rows[0]?.tags, ["derived"]);
});

test("INC-044: bare skill identifier resolves to the sole runnable version when a superseded version is unrunnable, while failing closed on two runnable versions", async (t) => {
  const v1Ref: SkillRef = {
    namespace: "minecraft.java",
    skillId: "spatial.query",
    version: "1.0.1",
    contentHash: `sha256:${"1".repeat(64)}`,
  };
  const v2Ref: SkillRef = {
    namespace: "minecraft.java",
    skillId: "spatial.query",
    version: "1.0.2",
    contentHash: `sha256:${"2".repeat(64)}`,
  };
  const makeItem = (
    ref: SkillRef,
    availability: "available" | "unknown",
    availabilityReason?: string,
  ) => ({
    id: `${ref.skillId}@${ref.version}`,
    name: ref.skillId,
    ownerId: "skills",
    description: `Spatial query ${ref.version}.`,
    kind: "skill" as const,
    availability,
    ...(availabilityReason === undefined ? {} : { availabilityReason }),
    version: ref.version,
    tags: ["base"],
    signature: "spatial.query(mode?: string)",
    usage: { type: "tool" as const, executionToolName: "skill__execute" },
    skillRef: ref,
    documentRef: {
      providerId: "skills",
      documentId: `doc-${ref.version}`,
      version: ref.version,
    },
  });

  const cases = [
    {
      label: "superseded 1.0.1 listed before live 1.0.2",
      items: [
        makeItem(
          v1Ref,
          "unknown",
          "the game-version requirement matches, but no trusted execution binding proof is available in this session",
        ),
        makeItem(v2Ref, "available"),
      ],
      expectBare: v2Ref,
      expectV1Identifier: "minecraft.java/spatial.query@1.0.1",
      expectV2Identifier: "spatial.query",
    },
    {
      label: "live 1.0.2 listed before superseded 1.0.1 (order independent)",
      items: [
        makeItem(v2Ref, "available"),
        makeItem(
          v1Ref,
          "unknown",
          "the game-version requirement matches, but no trusted execution binding proof is available in this session",
        ),
      ],
      expectBare: v2Ref,
      expectV1Identifier: "minecraft.java/spatial.query@1.0.1",
      expectV2Identifier: "spatial.query",
    },
    {
      label: "negative: two runnable versions remain ambiguous on bare skillId",
      items: [makeItem(v1Ref, "available"), makeItem(v2Ref, "available")],
      expectBare: undefined,
      expectV1Identifier: "minecraft.java/spatial.query@1.0.1",
      expectV2Identifier: "minecraft.java/spatial.query@1.0.2",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, () => {
      const handles = createToolHandleStore();
      const page = projectCapabilityPage(
        { items: [...row.items], truncated: false },
        handles,
      );
      const projected = page.items as Array<Record<string, unknown>>;
      const v1Row = projected.find((item) => item.version === "1.0.1");
      const v2Row = projected.find((item) => item.version === "1.0.2");
      assert.equal(v1Row?.skill, row.expectV1Identifier, `${row.label}: v1 id`);
      assert.equal(v2Row?.skill, row.expectV2Identifier, `${row.label}: v2 id`);
      assert.deepEqual(
        handles.resolveSkillRef("spatial.query"),
        row.expectBare,
        `${row.label}: bare resolve`,
      );
      assert.deepEqual(
        handles.resolveSkillRef("minecraft.java/spatial.query"),
        row.expectBare,
        `${row.label}: namespaced resolve`,
      );
      assert.deepEqual(
        handles.resolveSkillRef("minecraft.java/spatial.query@1.0.1"),
        v1Ref,
        `${row.label}: exact v1 resolve`,
      );
      assert.deepEqual(
        handles.resolveSkillRef("minecraft.java/spatial.query@1.0.2"),
        v2Ref,
        `${row.label}: exact v2 resolve`,
      );
      if (row.expectBare !== undefined) {
        const runnable = handles.recentSkillMappings(10, {
          includeUnavailable: false,
        });
        assert.deepEqual(
          runnable.map((entry) => entry.skillRef.version),
          ["1.0.2"],
          `${row.label}: active mappings exclude superseded 1.0.1`,
        );
      }
    });
  }
});

test("projectQueryResult formats relative age on dated memory entries and omits it on undated or non-memory entries", () => {
  const handles = createToolHandleStore();
  const now = 500_000_000;
  const rows: ReadonlyArray<{
    readonly label: string;
    readonly source: ContextEntry["source"];
    readonly createdAt: number;
    readonly expectedAge: string | undefined;
  }> = [
    { label: "seconds", source: "memory", createdAt: now - 45_000, expectedAge: "45s ago" },
    { label: "minutes", source: "memory", createdAt: now - 12 * 60_000, expectedAge: "12m ago" },
    { label: "hours (<48h)", source: "memory", createdAt: now - 31 * 3_600_000, expectedAge: "31h ago" },
    { label: "days (>=48h)", source: "memory", createdAt: now - 3 * 86_400_000, expectedAge: "3d ago" },
    { label: "undated epoch 0", source: "memory", createdAt: 0, expectedAge: undefined },
    { label: "knowledge entry", source: "knowledge", createdAt: now - 3_600_000, expectedAge: undefined },
  ];
  for (const row of rows) {
    const projected = projectQueryResult(
      {
        entries: [
          {
            id: ENTRY_IDENTITY,
            type: row.source === "memory" ? "memory" : "knowledge",
            source: row.source,
            content: "sample",
            createdAt: row.createdAt,
            provenance: "source",
            freshness: "recent",
          },
        ],
        references: [],
        completeness: "complete",
        issues: [],
        truncated: false,
      },
      handles,
      now,
    );
    const entry = (projected.entries as Array<Record<string, unknown>>)[0]!;
    assert.equal(entry.age, row.expectedAge, row.label);
  }
});
