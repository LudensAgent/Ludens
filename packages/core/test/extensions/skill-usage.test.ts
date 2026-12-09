import assert from "node:assert/strict";
import test from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import { createResourceTools } from "@ludensagent/core/extensions/resource-tools.ts";
import { createResourceService } from "@ludensagent/core/extensions/resources.ts";
import {
  activeSkillHandlesSignal,
  createSkillUsageLedger,
  SKILL_USAGE_LIMIT,
} from "@ludensagent/core/extensions/skill-usage.ts";
import {
  createToolHandleStore,
  projectCapabilityPage,
} from "@ludensagent/core/extensions/tool-projection.ts";
import { testContext } from "../tools/helpers.ts";
import { capabilityDescriptor, capabilityEntry, capabilityProvider, TEST_ACCESS } from "./helpers.ts";
import { resourceView } from "./resource-helpers.ts";

function ref(
  skillId: string,
  contentHash: string,
  version = "1.0.0",
): SkillRef {
  return { namespace: "game", skillId, version, contentHash };
}

function skillEntry(
  skillRef: SkillRef,
  signature?: string,
): ContextEntry {
  return {
    id: `skill:${skillRef.skillId}`,
    type: "skill",
    source: "skill",
    content: "Skill body",
    createdAt: 1_000,
    provenance: "source",
    freshness: "unknown",
    metadata: {
      skillRef,
      ...(signature === undefined ? {} : { signature }),
    },
  };
}

test("the ledger ignores entries that are not exact Skill documents", () => {
  const ledger = createSkillUsageLedger();
  const cases: ContextEntry[] = [
    { ...skillEntry(ref("observe", "sha256:a")), type: "knowledge" },
    { ...skillEntry(ref("observe", "sha256:a")), metadata: undefined },
    {
      ...skillEntry(ref("observe", "sha256:a")),
      metadata: {
        skillRef: { namespace: "game", skillId: "observe", version: "1.0.0" },
      },
    },
    {
      ...skillEntry(ref("observe", "sha256:a")),
      metadata: { skillRef: { ...ref("observe", "sha256:a"), skillId: "" } },
    },
  ];
  for (const entry of cases) {
    ledger.record("ses_1", entry);
  }
  assert.deepEqual(ledger.snapshot("ses_1"), []);
  assert.equal(ledger.signal("ses_1", 1_000), undefined);
});

test("records exact refs once, most recently used first", () => {
  const ledger = createSkillUsageLedger();
  const observe = ref("observe", "sha256:a");
  const survey = ref("survey", "sha256:b", "2.0.0");
  ledger.record("ses_1", skillEntry(observe, "observe(target: string)"));
  ledger.record("ses_1", skillEntry(survey));
  // A repeated read of the same exact contract moves it to the front without
  // adding a second entry.
  ledger.record("ses_1", skillEntry(observe, "observe(target: string)"));
  // A new content hash is a different read contract.
  ledger.record("ses_1", skillEntry(ref("observe", "sha256:c")));
  assert.deepEqual(ledger.snapshot("ses_1"), [
    { ref: ref("observe", "sha256:c") },
    { ref: observe, signature: "observe(target: string)" },
    { ref: survey },
  ]);
});

test("keeps at most SKILL_USAGE_LIMIT entries, dropping the least recently used", () => {
  const ledger = createSkillUsageLedger();
  for (let index = 1; index <= SKILL_USAGE_LIMIT + 1; index += 1) {
    ledger.record("ses_1", skillEntry(ref(`skill${index}`, `sha256:${index}`)));
  }
  const snapshot = ledger.snapshot("ses_1");
  assert.equal(snapshot.length, SKILL_USAGE_LIMIT);
  assert.deepEqual(
    snapshot.map((entry) => entry.ref.skillId),
    ["skill6", "skill5", "skill4", "skill3", "skill2"],
  );
});

test("omits a non-string or oversized signature instead of trusting it", () => {
  const ledger = createSkillUsageLedger();
  ledger.record("ses_1", {
    ...skillEntry(ref("observe", "sha256:a")),
    metadata: {
      skillRef: ref("observe", "sha256:a"),
      signature: 42,
    },
  });
  ledger.record("ses_1", {
    ...skillEntry(ref("survey", "sha256:b")),
    metadata: {
      skillRef: ref("survey", "sha256:b"),
      signature: "x".repeat(481),
    },
  });
  assert.deepEqual(ledger.snapshot("ses_1"), [
    { ref: ref("survey", "sha256:b") },
    { ref: ref("observe", "sha256:a") },
  ]);
});

test("isolates sessions and renders one bounded runtime signal", () => {
  const ledger = createSkillUsageLedger();
  assert.equal(ledger.signal("ses_1", 1_234), undefined);
  ledger.record(
    "ses_1",
    skillEntry(ref("aye", "sha256:a"), "aye(x: int)"),
  );
  ledger.record(
    "ses_1",
    skillEntry(ref("bee", "sha256:b", "2.0.0")),
  );
  ledger.record("ses_2", skillEntry(ref("see", "sha256:c")));
  assert.deepEqual(ledger.snapshot("ses_2"), [
    { ref: ref("see", "sha256:c") },
  ]);
  assert.deepEqual(ledger.signal("ses_1", 1_234), {
    id: "session.skill-contracts-read",
    kind: "observation",
    summary: [
      "Skill contracts read in this Session (exact ref; most recent first):",
      "- game/bee@2.0.0 #sha256:b",
      "- game/aye@1.0.0 #sha256:a",
      "  aye(x: int)",
    ].join("\n"),
    source: "skill",
    createdAt: 1_234,
  });
});

test("projects skill contracts onto readable names and disambiguates hash collisions with sk_N handles", () => {
  const ledger = createSkillUsageLedger();
  const handles = createToolHandleStore();
  const ayeV1 = ref("aye", "sha256:a1");
  const ayeV2 = ref("aye", "sha256:a2");
  const bee = ref("bee", "sha256:b", "2.0.0");
  const cee = ref("grid.observe", "sha256:c");
  // Pre-register ayeV1 as sk_1 to verify the ledger reuses existing handles.
  const preProjected = handles.projectSkillRef(ayeV1);
  assert.equal(preProjected, "sk_1");

  ledger.record("ses_1", skillEntry(ayeV1, "aye(x: int)"), {
    providerId: "l6-skills",
    documentId: "doc:aye:1",
    version: "1.0.0",
    contentHash: "sha256:a1",
    section: "inputContract",
  });
  ledger.record("ses_1", skillEntry(bee));
  ledger.record("ses_1", skillEntry(ayeV2));
  ledger.record("ses_1", skillEntry(cee, "grid.observe(x: int)"), {
    providerId: "l6-skills",
    documentId: "doc:observe:1",
    version: "1.0.0",
    contentHash: "sha256:c",
  });

  const signal = ledger.signal("ses_1", 2_345, handles);
  assert.deepEqual(signal, {
    id: "session.skill-contracts-read",
    kind: "observation",
    summary: [
      "Skill contracts read in this Session (use skill name in skill__execute; most recent first):",
      "- grid.observe(x: int) [ref: doc_1]",
      "- sk_3 (game/aye@1.0.0)",
      "- bee",
      "- sk_1 (game/aye@1.0.0, ref: doc_2)",
      "  aye(x: int)",
    ].join("\n"),
    source: "skill",
    createdAt: 2_345,
  });
  assert.equal(signal?.summary.includes("sha256:"), false);
  assert.deepEqual(handles.resolveSkillRef("grid.observe"), cee);
  assert.deepEqual(handles.resolveSkillRef("bee"), bee);
  assert.deepEqual(handles.resolveSkillRef("sk_1"), ayeV1);
  assert.deepEqual(handles.resolveSkillRef("sk_3"), ayeV2);
  // Stripped section means doc_2 matches the base document ref.
  assert.deepEqual(handles.resolveDocumentRef("doc_2"), {
    providerId: "l6-skills",
    documentId: "doc:aye:1",
    version: "1.0.0",
    contentHash: "sha256:a1",
  });
});

test("activeSkillHandlesSignal renders readable names, skips read contracts, and falls back to sk_N on hash collision", () => {
  const handles = createToolHandleStore({ scopeTag: "f00d" });
  assert.equal(activeSkillHandlesSignal(handles, 1_000), undefined);

  const readSkill = ref("observe", "sha256:r1");
  const listedSkill = ref("move.step", "sha256:r2");
  const secondListed = ref("grid.observe", "sha256:r4");
  const listedDoc = {
    providerId: "l6-skills",
    documentId: "doc:move",
    version: "1.0.0",
    contentHash: "sha256:r2",
  };
  handles.projectSkillRef(readSkill);
  handles.projectSkillRef(listedSkill);
  handles.projectSkillRef(secondListed);
  handles.projectDocumentRef(listedDoc);
  handles.rememberSkillDocument(listedSkill, listedDoc);

  const signal = activeSkillHandlesSignal(handles, 2_000, [readSkill]);
  assert.deepEqual(signal, {
    id: "session.active-skill-handles",
    kind: "observation",
    summary: [
      "Discovered skills in this Session (skill__execute / resource__read):",
      "- grid.observe; move.step (ref: doc_f00d_1)",
    ].join("\n"),
    source: "skill",
    createdAt: 2_000,
  });
  assert.equal(
    activeSkillHandlesSignal(handles, 2_000, [
      readSkill,
      listedSkill,
      secondListed,
    ]),
    undefined,
  );
  assert.equal(
    activeSkillHandlesSignal(handles, 2_000, [readSkill], 0),
    undefined,
  );
  assert.equal(
    activeSkillHandlesSignal(handles, 2_000, [readSkill], -1),
    undefined,
  );

  // Hash collision on the same namespace/skillId@version falls back to sk_ handle.
  const altMove = ref("move.step", "sha256:r3");
  handles.projectSkillRef(altMove);
  const collided = activeSkillHandlesSignal(handles, 2_500, [
    readSkill,
    secondListed,
  ]);
  assert.deepEqual(collided, {
    id: "session.active-skill-handles",
    kind: "observation",
    summary: [
      "Discovered skills in this Session (skill__execute / resource__read):",
      "- game/move.step@1.0.0 -> skill: sk_f00d_4",
      "- game/move.step@1.0.0 -> skill: sk_f00d_2, ref: doc_f00d_1",
    ].join("\n"),
    source: "skill",
    createdAt: 2_500,
  });
});

test("active skill summaries stay stable across resolutions and retain recently used skills", () => {
  const cases = [
    {
      scopeTag: undefined,
      limit: undefined,
      expected:
        "- skill19; skill18; skill17; skill16; skill15; skill14; skill13; skill12; skill11; " +
        "skill10; skill9; skill8; skill7; skill6; skill5; skill4; skill3; skill1",
    },
    {
      scopeTag: "f00d",
      limit: 6,
      expected: "- skill7; skill6; skill5; skill4; skill3; skill1",
    },
  ];
  for (const { scopeTag, limit, expected } of cases) {
    const handles = createToolHandleStore({ scopeTag });
    const count = limit ?? 18;
    const projected = Array.from({ length: count }, (_, index) =>
      handles.projectSkillRef(ref(`skill${index + 1}`, `hash-${index + 1}`)),
    );
    const summary = () =>
      activeSkillHandlesSignal(handles, 1_000, [], limit)?.summary;
    const before = summary();
    assert.ok(before, `initial summary for ${count} skills`);
    for (const handle of [projected[2], projected[4], projected[0]]) {
      assert.ok(handles.resolveSkillRef(handle), `resolve ${handle}`);
      assert.equal(summary(), before, `summary after resolving ${handle}`);
    }

    handles.projectSkillRef(ref(`skill${count + 1}`, "hash-new"));
    assert.deepEqual(
      summary()?.split("\n").slice(1),
      [expected],
      `of ${count + 1} skills, keep the refreshed skill1 and drop skill2`,
    );
  }
});

test("used and newly published skills survive catalog browsing and bounded handle eviction", () => {
  const handles = createToolHandleStore();
  const scanHandle = handles.projectSkillRef(ref("grid.scan", "h-scan"), "grid.scan(x: number)");
  handles.projectSkillRef(ref("grid.mark", "h-mark"), "grid.mark(label: string)");
  assert.ok(handles.resolveSkillRef(scanHandle));
  assert.ok(handles.resolveSkillRef("game/grid.mark"));
  handles.projectSkillRef(
    ref("grid.survey", "h-survey"),
    "grid.survey(radius: number)",
    { markUsed: true },
  );

  const catalog = Array.from({ length: 19 }, (_, index) =>
    ref(`catalog.unused_${index + 1}`, `h-cat-${index + 1}`),
  );
  for (const entry of catalog) {
    handles.projectSkillRef(entry);
  }

  assert.deepEqual(handles.recentSkillMappings(0), []);
  assert.deepEqual(
    handles.recentSkillMappings(2).map((entry) => entry.skillRef.skillId),
    ["grid.survey", "grid.mark"],
  );
  assert.deepEqual(
    handles.recentSkillMappings().map((entry) => entry.skillRef.skillId),
    [
      "grid.survey",
      "grid.mark",
      "grid.scan",
      ...catalog.slice(4).reverse().map(({ skillId }) => skillId),
    ],
  );

  const bounded = createToolHandleStore({ maxEntriesPerKind: 2 });
  bounded.projectSkillRef(ref("evicted.used", "h-1"), "evicted.used()", { markUsed: true });
  bounded.projectSkillRef(ref("kept.a", "h-2"));
  bounded.projectSkillRef(ref("kept.b", "h-3"));
  assert.deepEqual(
    bounded.recentSkillMappings().map((entry) => entry.skillRef.skillId),
    ["kept.b", "kept.a"],
  );
});

test("active skill summaries keep unnumbered handles in order after numbered handles", () => {
  const handles = {
    ...createToolHandleStore(),
    recentSkillMappings: () => [
      { skillHandle: "custom", skillRef: ref("survey", "hash-a") },
      { skillHandle: "sk_2", skillRef: ref("observe", "hash-b") },
      { skillHandle: "alias", skillRef: ref("map", "hash-c") },
    ],
  };
  const signal = activeSkillHandlesSignal(handles, 1_000);
  assert.deepEqual(signal?.summary.split("\n").slice(1), ["- observe; survey; map"]);
});

test("recall keeps a refreshed skill when its older document association expires", () => {
  const handles = createToolHandleStore({ maxEntriesPerKind: 2 });
  const first = ref("doc_1", "hash-a");
  const second = ref("grid.measure", "hash-b");
  const third = ref("grid.mark", "hash-c");
  const document = { providerId: "skills", documentId: "inspect" };
  const docHandle = handles.projectDocumentRef(document);
  const firstHandle = handles.projectSkillRef(first);
  handles.rememberSkillDocument(first, document);
  handles.rememberSkillDocument(first);
  assert.match(
    activeSkillHandlesSignal(handles, 1_000)?.summary ?? "",
    /game\/doc_1 \(ref: doc_1\)$/,
  );

  handles.projectSkillRef(second);
  handles.rememberSkillDocument(second, {
    providerId: "skills",
    documentId: "measure",
  });
  assert.deepEqual(handles.resolveSkillRef(firstHandle), first);
  handles.projectSkillRef(third);
  handles.rememberSkillDocument(third, {
    providerId: "skills",
    documentId: "mark",
  });
  assert.deepEqual(handles.resolveDocumentRef(docHandle), document);
  assert.equal(
    activeSkillHandlesSignal(handles, 1_001)?.summary.split("\n").at(-1),
    "- grid.mark; game/doc_1",
  );
});

test("discovered skill availability applies before the recall limit and follows the exact ref", () => {
  const handles = createToolHandleStore();
  const older = ref("survey", "old");
  const newer = ref("survey", "new", "2.0.0");
  const blocked = ref("inspect", "blocked");
  for (const [skill, availability] of [
    [older, "available"], [newer, "unavailable"], [blocked, "unavailable"],
  ] as const) {
    projectCapabilityPage({ items: [capabilityDescriptor({
      skillRef: skill, availability, documentRef: { providerId: "skills", documentId: skill.contentHash },
    })], truncated: false }, handles);
  }
  // Resolving a used skill and projecting it again without an availability observation preserve its status.
  assert.deepEqual(handles.resolveSkillRef("inspect"), blocked);
  handles.projectSkillRef(blocked);
  assert.deepEqual(handles.recentSkillMappings(1).map(mapping => mapping.skillRef), [older]);
  assert.equal(handles.recentSkillMappings(1, { includeUnavailable: true })[0]?.availability, "unavailable");
  const recall = () => activeSkillHandlesSignal(handles, 1000, [], 1)?.summary.split("\n").at(-1);
  assert.equal(recall(), "- game/survey@1.0.0 (ref: doc_1)");
  assert.equal(activeSkillHandlesSignal(handles, 1000, [older], 1), undefined);
  assert.equal(activeSkillHandlesSignal(handles, 1000, [ref("undiscovered", "other")], 0.5), undefined);
  for (const [availability, expected] of [
    ["unknown", "- inspect (ref: doc_3)"],
    ["unavailable", "- game/survey@1.0.0 (ref: doc_1)"],
    ["available", "- inspect (ref: doc_3)"],
    ["unavailable", "- game/survey@1.0.0 (ref: doc_1)"],
    ["limited", "- inspect (ref: doc_3)"],
  ] as const) {
    projectCapabilityPage({ items: [capabilityDescriptor({ skillRef: blocked, availability })], truncated: false }, handles);
    assert.equal(recall(), expected, availability);
  }
  handles.projectSkillRef(blocked, undefined, { availability: "unsupported" });
  assert.equal(handles.recentSkillMappings(1, { includeUnavailable: true })[0]?.availability, "unsupported");
  assert.equal(recall(), "- game/survey@1.0.0 (ref: doc_1)");
  assert.deepEqual(handles.resolveDocumentRef("doc_3"), { providerId: "skills", documentId: "blocked" });

  const bounded = createToolHandleStore({ maxEntriesPerKind: 1 });
  projectCapabilityPage({
    items: [newer, blocked].map(skill => capabilityDescriptor({
      skillRef: skill, availability: "unavailable", documentRef: { providerId: "skills", documentId: skill.contentHash },
    })),
    truncated: false,
  }, bounded);
  assert.deepEqual(bounded.recentSkillMappings(2, { includeUnavailable: true }).map(mapping => [mapping.skillRef, mapping.availability]),
    [[blocked, "unavailable"]], "last live handle on an oversized page");
  assert.equal(activeSkillHandlesSignal(bounded, 1000), undefined);
  assert.deepEqual(bounded.resolveDocumentRef("doc_2"), { providerId: "skills", documentId: "blocked" });
});

test("unknown binding and validation blockers leave documents readable and eligible skills in recall", async () => {
  const handles = createToolHandleStore();
  const provider = capabilityProvider({
    async read({ ref }) {
      return { ref, entry: capabilityEntry({ content: `Contract for ${ref.documentId}` }), references: [], truncated: false };
    },
  });
  const cases = [
    ["undetermined", undefined],
    ["pending", "the candidate has not been validated yet"],
    ["unbound", "the game-version requirement matches, but no trusted execution binding proof is available in this session"],
    ["invalid", "the candidate's LATEST VALIDATION FAILED"],
  ] as const;
  const page = projectCapabilityPage({
    items: cases.map(([skillId, availabilityReason]) => capabilityDescriptor({
      skillRef: ref(skillId, skillId),
      documentRef: { providerId: provider.id, documentId: skillId },
      availability: "unknown", availabilityReason,
    })),
    truncated: false,
  }, handles);

  const summary = activeSkillHandlesSignal(handles, 1_000, [], 2)?.summary;
  assert.equal(summary?.split("\n").at(-1), "- pending (ref: doc_2); undetermined (ref: doc_1)");

  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([provider]) });
  const read = createResourceTools({ service, handles }).find(tool => tool.name === "resource__read");
  assert.ok(read);
  const context = { ...testContext(), sessionId: TEST_ACCESS.sessionId, toolCallId: "read" };
  const items = page.items as Array<{ skill: string; ref: string; availability: string }>;
  for (const skill of ["unbound", "invalid"]) {
    const item = items.find(item => item.skill === skill);
    assert.ok(item, skill);
    assert.equal(item.availability, "unknown", skill);
    assert.match(item.ref, /^doc_/, skill);
    const result = await read.handler({ ref: item.ref }, context);
    assert.equal(result.status, "completed", skill);
    assert.ok(result.content.includes(`Contract for ${skill}`), skill);
  }
});

test("a ten-skill discovery page retains eight previous handles in compact session recall", () => {
  const handles = createToolHandleStore();
  const items = Array.from({ length: 19 }, (_, index) => {
    const name = `grid.inspect.${index + 1}`;
    return {
      id: name,
      name,
      ownerId: "skills",
      description: "Inspect the selected area.",
      kind: "skill" as const,
      availability: "available" as const,
      usage: { type: "tool" as const, executionToolName: "skill__execute" },
      skillRef: ref(name, `sha256:${index + 1}`),
      documentRef: { providerId: "skills", documentId: name },
      signature: `${name}(area: string)`,
    };
  });
  projectCapabilityPage({ items: items.slice(0, 8), truncated: false }, handles);
  projectCapabilityPage({ items: items.slice(8, 18), truncated: false }, handles);

  const mappings = handles.recentSkillMappings();
  assert.deepEqual(
    mappings.map(({ skillRef }) => skillRef),
    items.slice(0, 18).reverse().map(({ skillRef }) => skillRef),
  );
  const signal = activeSkillHandlesSignal(handles, 1_000);
  assert.ok(signal);
  for (const { skillRef, documentHandle } of mappings) {
    assert.ok(documentHandle, skillRef.skillId);
    assert.ok(
      signal.summary.includes(`${skillRef.skillId} (ref: ${documentHandle})`),
      skillRef.skillId,
    );
  }
  assert.match(signal.summary, /grid\.inspect\.1 \(ref: doc_1\)$/);
  assert.equal([...signal.summary.matchAll(/ inputs\(area: string\)/g)].length, 6);

  projectCapabilityPage({ items: items.slice(18), truncated: false }, handles);
  assert.deepEqual(
    handles.recentSkillMappings().map(({ skillRef }) => skillRef),
    items.slice(1).reverse().map(({ skillRef }) => skillRef),
  );
});

test("disclosed signatures stay with their exact live handles", () => {
  const handles = createToolHandleStore({ maxEntriesPerKind: 2 });
  const first = ref("sample", "hash-a");
  const second = ref("sample", "hash-b");
  const limitSignature = "x".repeat(240);
  handles.projectSkillRef(first, "sample(target: string)");
  handles.projectSkillRef(second, limitSignature);
  handles.projectSkillRef(second, "x".repeat(241));
  const signal = activeSkillHandlesSignal(handles, 1000);
  assert.ok(signal);
  assert.ok(signal.summary.includes("skill: sk_1 inputs(target: string)"));
  assert.ok(signal.summary.includes(`skill: sk_2 ${limitSignature}\n`));
  assert.deepEqual(handles.resolveSkillRef("sk_1", false), first);
  assert.equal(handles.recentSkillMappings(1)[0]?.skillHandle, "sk_2");
  handles.projectSkillRef(ref("other", "hash-c"));
  handles.projectSkillRef(first);
  assert.ok(!activeSkillHandlesSignal(handles, 1001)?.summary.includes("target: string"));
});

test("using discovered skills leaves the six newest signatures and the full recall summary unchanged", () => {
  const handles = createToolHandleStore();
  const skills = Array.from({ length: 8 }, (_, i) => ref(`skill${i + 1}`, `hash-${i + 1}`));
  for (const skill of skills) {
    handles.projectSkillRef(skill, `${skill.skillId}(slot: number)`);
  }
  const summary = () => activeSkillHandlesSignal(handles, 1_000)?.summary;
  const before = summary();
  assert.equal(before?.split("\n").at(-1),
    "- skill8 inputs(slot: number); skill7 inputs(slot: number); skill6 inputs(slot: number); " +
    "skill5 inputs(slot: number); skill4 inputs(slot: number); skill3 inputs(slot: number); skill2; skill1");

  handles.projectSkillRef(skills[1], undefined, { markUsed: true });
  assert.equal(summary(), before, "marking skill2 used");
  for (const skill of skills) {
    assert.deepEqual(handles.resolveSkillRef(skill.skillId), skill);
    assert.equal(summary(), before, `resolving ${skill.skillId}`);
  }
});

test("unrunnable skills stay excluded after LRU eviction and resource__read re-projection", async () => {
  const handles = createToolHandleStore({ maxEntriesPerKind: 2 });
  const dead = ref("move.travel_to_evidence_fallback", "sha256:dead", "1.0.11");
  const readOnlyDead = ref("entity.dead_direct", "sha256:read-dead", "1.0.2");
  const liveA = ref("move.travel_to", "sha256:live-a");
  const liveB = ref("block.mine", "sha256:live-b");
  const provider = capabilityProvider({
    async read({ ref: docRef }) {
      if (docRef.documentId === "read-dead-doc") {
        return {
          ref: docRef,
          entry: capabilityEntry({
            content: "Contract for direct dead skill",
            metadata: {
              skillRef: readOnlyDead,
              availability: "unknown",
              availabilityReason: "the game-version requirement matches, but no trusted execution binding proof is available in this session",
            },
          }),
          references: [],
          truncated: false,
        };
      }
      return {
        ref: docRef,
        entry: capabilityEntry({
          content: "Input contract for dead fallback",
          metadata: { skillRef: dead, section: "inputContract" },
        }),
        references: [],
        truncated: false,
      };
    },
  });

  // Discover dead skill via capability__list (unproven binding -> marked unavailable).
  projectCapabilityPage({
    items: [
      capabilityDescriptor({
        skillRef: dead,
        documentRef: { providerId: provider.id, documentId: "dead-doc" },
        availability: "unknown",
        availabilityReason: "the game-version requirement matches, but no trusted execution binding proof is available in this session",
      }),
    ],
    truncated: false,
  }, handles);
  assert.equal(activeSkillHandlesSignal(handles, 1_000), undefined);

  // Evict dead skill's sk_ handle from the 2-entry LRU store.
  handles.projectSkillRef(liveA);
  handles.projectSkillRef(liveB);
  assert.equal(
    activeSkillHandlesSignal(handles, 1_001)?.summary.split("\n").at(-1),
    "- block.mine; move.travel_to",
  );

  // Reading the evicted skill's document via resource__read (which calls preferredSkillIdentifier)
  // must NOT resurrect it into session.active-skill-handles.
  const service = createResourceService({ access: TEST_ACCESS, view: () => resourceView([provider]) });
  const read = createResourceTools({ service, handles }).find(tool => tool.name === "resource__read");
  assert.ok(read);
  const readRes = await read.handler(
    { documentRef: { providerId: provider.id, documentId: "dead-doc" } },
    { ...testContext(), sessionId: TEST_ACCESS.sessionId, toolCallId: "read-evicted" },
  );
  assert.equal(readRes.status, "completed");
  assert.ok(!activeSkillHandlesSignal(handles, 1_002)?.summary.includes("travel_to_evidence_fallback"));
  assert.equal(handles.recentSkillMappings(5, { includeUnavailable: true })[0]?.availability, "unavailable");

  // First-time discovery through resource__read carrying unrunnable metadata also stays excluded.
  const directRes = await read.handler(
    { documentRef: { providerId: provider.id, documentId: "read-dead-doc" } },
    { ...testContext(), sessionId: TEST_ACCESS.sessionId, toolCallId: "read-direct-dead" },
  );
  assert.equal(directRes.status, "completed");
  assert.ok(!activeSkillHandlesSignal(handles, 1_003)?.summary.includes("dead_direct"));

  // An explicit later available observation still restores recall cleanly.
  projectCapabilityPage({
    items: [capabilityDescriptor({ skillRef: dead, availability: "available" })],
    truncated: false,
  }, handles);
  assert.ok(activeSkillHandlesSignal(handles, 1_004)?.summary.includes("travel_to_evidence_fallback"));
});
