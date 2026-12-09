import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseContextEntry } from "@ludensagent/core/context/validation.ts";
import {
  createMemoryContextPort,
} from "@ludensagent/core/extensions/memory-context-adapter.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type { MemoryWriteInput } from "@ludensagent/cognitive-resources/memory";
import {
  createSqliteMemoryProvider,
} from "@ludensagent/cognitive-resources/memory-sqlite";

const SCOPE: ResourceScope = { type: "agent", agentId: "agent:fixture" };
const CONTEXT = { scope: SCOPE };

const EXPERIENCE: MemoryWriteInput = {
  kind: "experience",
  claim: "fact",
  category: "episodic",
  content: "A torch stopped hostile mobs at the shaft entrance.",
  scope: SCOPE,
  provenance: {
    kind: "agent_experience",
    recordedAt: 1_000,
    actorId: "agent:fixture",
  },
  evidenceRefs: [
    {
      id: "obs-1",
      source: {
        providerId: "world:observation",
        resourceType: "observation",
        resourceId: "obs-1",
      },
      relation: "observed_at",
    },
  ],
  occurredAt: 900,
  recordedAt: 1_000,
};

const HYPOTHESIS: MemoryWriteInput = {
  ...EXPERIENCE,
  kind: "semantic",
  claim: "hypothesis",
  category: "lesson",
  content: "Torches may always stop hostile mobs.",
  provenance: { kind: "model_inference", recordedAt: 1_100 },
  evidenceRefs: [],
  recordedAt: 1_100,
};

test("real SQLite memory projects bounded summaries through P3", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ludens-p3-memory-"));
  const provider = await createSqliteMemoryProvider({
    filePath: join(directory, "memory.db"),
  });
  try {
    const experience = await provider.store(EXPERIENCE, CONTEXT);
    await provider.store(HYPOTHESIS, CONTEXT);

    const port = createMemoryContextPort({
      provider,
      scope: SCOPE,
      actorId: "agent:fixture",
    });
    const result = await port.search({ query: "torch", limit: 10 });
    assert.equal(result.entries.length, 2);
    const entries = result.entries.map((raw) =>
      parseContextEntry(raw, "memory entry"),
    );

    const experienceEntry = entries.find(
      (entry) => entry.content === EXPERIENCE.content,
    );
    const hypothesisEntry = entries.find(
      (entry) => entry.content === HYPOTHESIS.content,
    );
    assert.notEqual(experienceEntry, undefined);
    assert.notEqual(hypothesisEntry, undefined);
    assert.equal(experienceEntry?.sourceId, provider.identity.providerId);
    assert.equal(experienceEntry?.provenance, "source");
    assert.equal(experienceEntry?.metadata?.kind, "experience");
    assert.equal(experienceEntry?.metadata?.claim, "fact");
    assert.deepEqual(experienceEntry?.metadata?.resourceRef, experience.ref);
    assert.equal(experienceEntry?.references?.length, 1);
    assert.equal(hypothesisEntry?.provenance, "inferred");
    assert.equal(hypothesisEntry?.metadata?.kind, "semantic");
    assert.equal(hypothesisEntry?.metadata?.claim, "hypothesis");

    const read = await provider.read({ ref: experience.ref }, CONTEXT);
    assert.equal(read?.record.content, EXPERIENCE.content);
    assert.equal(read?.record.claim, "fact");

    const before = await provider.retrieve(
      { query: "", scope: SCOPE },
      CONTEXT,
    );
    await port.search({ query: "torch" });
    const after = await provider.retrieve(
      { query: "", scope: SCOPE },
      CONTEXT,
    );
    assert.equal(after.items.length, before.items.length);
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
});
