import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ProvenanceKind } from "@ludensagent/cognitive-resources/contracts";
import {
  createSqliteMemoryProvider,
} from "@ludensagent/cognitive-resources/memory-sqlite";
import type {
  MemoryClaimKind,
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
  MemoryRecordKind,
  MemoryRecordSummary,
  MemoryWriteInput,
} from "@ludensagent/cognitive-resources/memory";

const SCOPE = { type: "agent", agentId: "formation-agent" } as const;
const CONTEXT = { scope: SCOPE };

const EXPERIENCE: MemoryWriteInput = {
  kind: "experience",
  claim: "fact",
  category: "episodic",
  content: "A torch prevented hostile mobs from spawning at the shaft entrance.",
  scope: SCOPE,
  provenance: {
    kind: "agent_experience",
    recordedAt: 1_000,
    actorId: "formation-agent",
  },
  evidenceRefs: [
    {
      id: "observation-1",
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

function memoryRecord(
  overrides: Partial<MemoryWriteInput> = {},
): MemoryWriteInput {
  return { ...EXPERIENCE, ...overrides };
}

function resourceIds(
  items: readonly MemoryRecordSummary[],
): readonly string[] {
  return items.map((item) => item.ref.resourceId).sort();
}

function listAll(provider: MemoryProvider): Promise<MemoryQueryResult> {
  return provider.retrieve({ query: "", scope: SCOPE }, CONTEXT);
}

async function withProvider(
  run: (provider: MemoryProvider) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ludens-formation-"));
  const provider = await createSqliteMemoryProvider({
    filePath: join(directory, "memory.db"),
  });
  try {
    await run(provider);
  } finally {
    await provider.close?.();
    await rm(directory, { recursive: true, force: true });
  }
}

test("only explicit store forms memories", async () => {
  await withProvider(async (provider) => {
    const empty = await listAll(provider);
    assert.deepEqual(empty.items, []);

    const missing = await provider.read(
      {
        ref: {
          providerId: "memory:sqlite",
          resourceType: "memory",
          resourceId: "missing",
          contentHash: "sha256:missing",
        },
      },
      CONTEXT,
    );
    assert.equal(missing, null);
    await provider.health();
    await provider.retrieve({ query: "torch", scope: SCOPE }, CONTEXT);
    const stillEmpty = await listAll(provider);
    assert.deepEqual(stillEmpty.items, []);

    const written = await provider.store(EXPERIENCE, CONTEXT);
    await provider.read({ ref: written.ref }, CONTEXT);
    await provider.retrieve({ query: "torch", scope: SCOPE }, CONTEXT);
    const afterReads = await listAll(provider);
    assert.deepEqual(resourceIds(afterReads.items), [
      written.ref.resourceId,
    ]);

    const summary = afterReads.items[0];
    assert.notEqual(summary, undefined);
    const summaryText = summary?.summary ?? "";
    assert.equal(summaryText.length > 0, true);
    assert.equal(
      EXPERIENCE.content.startsWith(summaryText.replace(/…$/, "")),
      true,
    );
    assert.equal("content" in (summary ?? {}), false);
    assert.deepEqual(summary?.evidenceRefs, EXPERIENCE.evidenceRefs);
  });
});

test("declared claims stay declared and filter independently", async () => {
  await withProvider(async (provider) => {
    const cases = [
      {
        name: "fact",
        kind: "experience",
        claim: "fact",
        provenance: "agent_experience",
        content: "A torch prevented hostile mobs.",
      },
      {
        name: "interpretation",
        kind: "semantic",
        claim: "interpretation",
        provenance: "model_inference",
        content: "Torches may deter hostile mobs.",
      },
      {
        name: "hypothesis",
        kind: "semantic",
        claim: "hypothesis",
        provenance: "model_inference",
        content: "Torches always deter hostile mobs.",
      },
      {
        name: "system-generated",
        kind: "semantic",
        claim: "summary",
        provenance: "system_generated",
        content: "A system-assisted summary of torch use.",
      },
      {
        name: "user-supplied",
        kind: "experience",
        claim: "fact",
        provenance: "user_supplied",
        content: "The user reported a new shaft.",
      },
    ] as const satisfies readonly {
      readonly name: string;
      readonly kind: MemoryRecordKind;
      readonly claim: MemoryClaimKind;
      readonly provenance: ProvenanceKind;
      readonly content: string;
    }[];

    const storedCases: {
      readonly name: string;
      readonly kind: MemoryRecordKind;
      readonly claim: MemoryClaimKind;
      readonly provenance: ProvenanceKind;
      readonly ref: MemoryExactRef;
    }[] = [];

    for (const testCase of cases) {
      const stored = await provider.store(
        memoryRecord({
          kind: testCase.kind,
          claim: testCase.claim,
          category: "lesson",
          content: testCase.content,
          provenance: {
            kind: testCase.provenance,
            recordedAt: 1_100,
          },
          evidenceRefs: [],
        }),
        CONTEXT,
      );
      storedCases.push({
        name: testCase.name,
        kind: testCase.kind,
        claim: testCase.claim,
        provenance: testCase.provenance,
        ref: stored.ref,
      });
    }

    for (const testCase of storedCases) {
      const read = await provider.read({ ref: testCase.ref }, CONTEXT);
      assert.equal(read?.record.kind, testCase.kind, testCase.name);
      assert.equal(read?.record.claim, testCase.claim, testCase.name);
      assert.equal(
        read?.record.provenance.kind,
        testCase.provenance,
        testCase.name,
      );

      const filtered = await provider.retrieve(
        {
          query: "",
          scope: SCOPE,
          claims: [testCase.claim],
        },
        CONTEXT,
      );
      assert.deepEqual(
        resourceIds(filtered.items),
        storedCases
          .filter((candidate) => candidate.claim === testCase.claim)
          .map((candidate) => candidate.ref.resourceId)
          .sort(),
        testCase.name,
      );
    }
  });
});

test("explicit supersede keeps the original experience and its relations", async () => {
  await withProvider(async (provider) => {
    const original = await provider.store(EXPERIENCE, CONTEXT);
    const summary = await provider.store(
      memoryRecord({
        kind: "semantic",
        claim: "summary",
        category: "lesson",
        content:
          "Lighting the shaft entrance prevented hostile mobs in two observed cases.",
        provenance: { kind: "agent_experience", recordedAt: 1_200 },
        evidenceRefs: [],
        supersedes: original.ref,
        derivedFrom: [original.ref],
      }),
      CONTEXT,
    );

    const originalRead = await provider.read({ ref: original.ref }, CONTEXT);
    const summaryRead = await provider.read({ ref: summary.ref }, CONTEXT);
    assert.equal(originalRead?.record.claim, "fact");
    assert.equal(originalRead?.record.content, EXPERIENCE.content);
    assert.deepEqual(summaryRead?.record.supersedes, original.ref);
    assert.deepEqual(summaryRead?.record.derivedFrom, [original.ref]);

    const active = await listAll(provider);
    assert.deepEqual(resourceIds(active.items), [summary.ref.resourceId]);

    const all = await provider.retrieve(
      { query: "", scope: SCOPE, includeSuperseded: true },
      CONTEXT,
    );
    assert.deepEqual(
      resourceIds(all.items),
      [original.ref.resourceId, summary.ref.resourceId].sort(),
    );
  });
});
