import assert from "node:assert/strict";
import test from "node:test";

import type { SkillRef } from "@ludens/capabilities/contracts";
import type { ContextEntry } from "@ludens/core/context/types.ts";
import {
  createSkillUsageLedger,
  SKILL_USAGE_LIMIT,
} from "@ludens/core/extensions/skill-usage.ts";
import { createToolHandleStore } from "@ludens/core/extensions/tool-projection.ts";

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

test("keeps at most eight entries, dropping the least recently used", () => {
  const ledger = createSkillUsageLedger();
  for (let index = 1; index <= SKILL_USAGE_LIMIT + 1; index += 1) {
    ledger.record("ses_1", skillEntry(ref(`skill${index}`, `sha256:${index}`)));
  }
  const snapshot = ledger.snapshot("ses_1");
  assert.equal(snapshot.length, SKILL_USAGE_LIMIT);
  assert.deepEqual(
    snapshot.map((entry) => entry.ref.skillId),
    ["skill9", "skill8", "skill7", "skill6", "skill5", "skill4", "skill3", "skill2"],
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
      signature: "x".repeat(301),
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

test("projects skill contracts onto Session sk_N handles without sha256 noise", () => {
  const ledger = createSkillUsageLedger();
  const handles = createToolHandleStore();
  const ayeV1 = ref("aye", "sha256:a1");
  const ayeV2 = ref("aye", "sha256:a2");
  const bee = ref("bee", "sha256:b", "2.0.0");
  // Pre-register ayeV1 as sk_1 to verify the ledger reuses existing handles.
  const preProjected = handles.projectSkillRef(ayeV1);
  assert.equal(preProjected, "sk_1");

  ledger.record("ses_1", skillEntry(ayeV1, "aye(x: int)"));
  ledger.record("ses_1", skillEntry(bee));
  ledger.record("ses_1", skillEntry(ayeV2));

  const signal = ledger.signal("ses_1", 2_345, handles);
  assert.deepEqual(signal, {
    id: "session.skill-contracts-read",
    kind: "observation",
    summary: [
      "Skill contracts read in this Session (use sk_N in skill__execute; most recent first):",
      "- sk_2 (game/aye@1.0.0)",
      "- sk_3 (game/bee@2.0.0)",
      "- sk_1 (game/aye@1.0.0)",
      "  aye(x: int)",
    ].join("\n"),
    source: "skill",
    createdAt: 2_345,
  });
  assert.equal(signal?.summary.includes("sha256:"), false);
  assert.deepEqual(handles.resolveSkillRef("sk_1"), ayeV1);
  assert.deepEqual(handles.resolveSkillRef("sk_2"), ayeV2);
  assert.deepEqual(handles.resolveSkillRef("sk_3"), bee);
});
