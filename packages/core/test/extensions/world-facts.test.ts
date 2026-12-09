import assert from "node:assert/strict";
import test from "node:test";

import type { ContextEntry } from "@ludensagent/core/context/types.ts";
import {
  metadataField,
  worldObservedAt,
  worldProperty,
  worldSubject,
  worldSubjectIdentity,
  worldValue,
} from "@ludensagent/core/extensions/world-facts.ts";

function entry(overrides: Partial<ContextEntry> = {}): ContextEntry {
  return {
    id: "fact",
    type: "state",
    source: "world",
    content: "content",
    createdAt: 1_000,
    provenance: "source",
    freshness: "recent",
    ...overrides,
  };
}

test("worldSubject prefers the metadata identity and falls back to the title", () => {
  const cases: Array<[ContextEntry, string | undefined]> = [
    [
      entry({
        metadata: { subject: { kind: "entity", entityId: "7" } },
      }),
      "entity 7",
    ],
    [
      entry({
        metadata: { subject: { kind: "object", objectId: "minecraft:player" } },
      }),
      "object minecraft:player",
    ],
    [entry({ metadata: { subject: { objectId: "bare" } } }), "bare"],
    [entry({ title: "object x · p" }), "object x"],
    [entry({ title: "" }), undefined],
    [entry(), undefined],
  ];
  for (const [value, expected] of cases) {
    assert.equal(worldSubject(value), expected);
  }
});

test("worldProperty renders a namespaced or bare property and a title fallback", () => {
  const cases: Array<[ContextEntry, string | undefined]> = [
    [
      entry({
        metadata: { property: { namespace: "minecraft", name: "self.health" } },
      }),
      "minecraft:self.health",
    ],
    [entry({ metadata: { property: { name: "bare" } } }), "bare"],
    [entry({ title: "object x · self.position" }), "self.position"],
    [entry(), undefined],
  ];
  for (const [value, expected] of cases) {
    assert.equal(worldProperty(value), expected);
  }
});

test("worldValue strips the title prefix when it is present", () => {
  assert.equal(
    worldValue(entry({ title: "object x · p", content: "object x · p: 3" })),
    "3",
  );
  assert.equal(worldValue(entry({ content: "plain" })), "plain");
});

test("worldObservedAt reads every supported freshness location", () => {
  const cases: Array<[Record<string, unknown> | undefined, number | undefined]> = [
    [{ freshness: { verifiedAt: 10 } }, 10],
    [{ freshness: { recordedAt: 20 } }, 20],
    [{ freshness: { lastVerifiedAt: 30 } }, 30],
    [{ lastVerifiedAt: 40 }, 40],
    [{ freshness: { verifiedAt: "10" } }, undefined],
    [{}, undefined],
    [undefined, undefined],
  ];
  for (const [metadata, expected] of cases) {
    assert.equal(worldObservedAt(metadata), expected);
  }
});

test("worldSubjectIdentity requires both kind and id", () => {
  assert.deepEqual(
    worldSubjectIdentity(
      entry({ metadata: { subject: { kind: "entity", entityId: "7" } } })
    ),
    { kind: "entity", id: "7" }
  );
  assert.deepEqual(
    worldSubjectIdentity(
      entry({ metadata: { subject: { kind: "object", objectId: "o" } } })
    ),
    { kind: "object", id: "o" }
  );
  assert.equal(
    worldSubjectIdentity(entry({ metadata: { subject: { kind: "object" } } })),
    undefined
  );
  assert.equal(worldSubjectIdentity(entry()), undefined);
});

test("metadataField ignores empty and non-string values", () => {
  assert.equal(metadataField({ value: "x" }, "value"), "x");
  assert.equal(metadataField({ value: "" }, "value"), undefined);
  assert.equal(metadataField({ value: 1 }, "value"), undefined);
  assert.equal(metadataField(undefined, "value"), undefined);
});
