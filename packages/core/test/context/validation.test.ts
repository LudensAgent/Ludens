import assert from "node:assert/strict";
import test from "node:test";

import { ContextError } from "@ludensagent/core/context/errors.ts";
import {
  parseContextEntry,
  parseContextSignal,
  parseDocumentReference,
} from "@ludensagent/core/context/validation.ts";

const VALID_ENTRY = {
  id: "entry_1",
  type: "observation",
  source: "memory",
  content: "observed",
  createdAt: 1,
  provenance: "source",
  freshness: "recent",
} as const;

test("parseContextEntry rejects malformed provider entries", () => {
  const cases: Array<{ name: string; value: unknown }> = [
    { name: "non-object", value: null },
    { name: "missing id", value: { ...VALID_ENTRY, id: "" } },
    { name: "invalid type", value: { ...VALID_ENTRY, type: "unknown" } },
    { name: "invalid source", value: { ...VALID_ENTRY, source: "unknown" } },
    { name: "non-string content", value: { ...VALID_ENTRY, content: 1 } },
    { name: "invalid createdAt", value: { ...VALID_ENTRY, createdAt: -1 } },
    {
      name: "invalid provenance",
      value: { ...VALID_ENTRY, provenance: "unknown" },
    },
    {
      name: "invalid freshness",
      value: { ...VALID_ENTRY, freshness: "stale" },
    },
    {
      name: "invalid sequence",
      value: { ...VALID_ENTRY, transcriptSequence: 0 },
    },
    { name: "invalid token count", value: { ...VALID_ENTRY, tokenCount: -1 } },
    { name: "invalid expiry", value: { ...VALID_ENTRY, expiresAt: -1 } },
    { name: "invalid importance", value: { ...VALID_ENTRY, importance: NaN } },
    { name: "invalid synthetic", value: { ...VALID_ENTRY, synthetic: "yes" } },
    {
      name: "invalid references",
      value: { ...VALID_ENTRY, references: [1] },
    },
    { name: "invalid metadata", value: { ...VALID_ENTRY, metadata: [] } },
    {
      name: "extracted without references",
      value: { ...VALID_ENTRY, provenance: "extracted" },
    },
    {
      name: "summary without references",
      value: { ...VALID_ENTRY, provenance: "summary" },
    },
    { name: "invalid source id", value: { ...VALID_ENTRY, sourceId: 1 } },
    {
      name: "invalid source version",
      value: { ...VALID_ENTRY, sourceVersion: 1 },
    },
    { name: "invalid title", value: { ...VALID_ENTRY, title: 1 } },
    {
      name: "invalid content hash",
      value: { ...VALID_ENTRY, contentHash: 1 },
    },
  ];

  for (const { name, value } of cases) {
    assert.throws(
      () => parseContextEntry(value, "entry"),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_context", name);
        return true;
      },
      name
    );
  }
});

test("parseContextEntry keeps known fields and drops unknown ones", () => {
  const parsed = parseContextEntry(
    {
      ...VALID_ENTRY,
      sourceId: "source_1",
      sourceVersion: "v1",
      title: "Title",
      contentHash: "hash_1",
      transcriptSequence: 2,
      tokenCount: 3,
      expiresAt: 4,
      importance: 5,
      synthetic: true,
      references: ["ref_1"],
      metadata: { status: "ok" },
      unknown: "discard me",
    },
    "entry"
  );

  assert.deepEqual(parsed, {
    ...VALID_ENTRY,
    sourceId: "source_1",
    sourceVersion: "v1",
    title: "Title",
    contentHash: "hash_1",
    transcriptSequence: 2,
    tokenCount: 3,
    expiresAt: 4,
    importance: 5,
    synthetic: true,
    references: ["ref_1"],
    metadata: { status: "ok" },
  });
  assert.equal("unknown" in parsed, false);
  assert.deepEqual(parseContextEntry(VALID_ENTRY, "entry"), VALID_ENTRY);
  assert.deepEqual(
    parseContextEntry(
      {
        ...VALID_ENTRY,
        provenance: "extracted",
        references: ["source:memory:source_1"],
      },
      "entry"
    ).provenance,
    "extracted"
  );
  assert.deepEqual(
    parseContextEntry(
      { ...VALID_ENTRY, sourceId: "", sourceVersion: "", title: "" },
      "entry"
    ),
    { ...VALID_ENTRY, sourceId: "", sourceVersion: "", title: "" },
    "optional strings may be empty"
  );
});

test("parseContextSignal validates and normalizes caller signals", () => {
  assert.deepEqual(
    parseContextSignal(
      {
        id: "signal_1",
        kind: "event",
        summary: "rain",
        source: "weather",
        createdAt: 5,
        references: ["ref_1"],
        tokenCount: 2,
        unknown: "discard",
      },
      "signal"
    ),
    {
      id: "signal_1",
      kind: "event",
      summary: "rain",
      source: "weather",
      createdAt: 5,
      references: ["ref_1"],
      tokenCount: 2,
    }
  );
  assert.deepEqual(
    parseContextSignal(
      { id: "signal_2", kind: "observation", summary: "seen", createdAt: 1 },
      "signal"
    ),
    {
      id: "signal_2",
      kind: "observation",
      summary: "seen",
      createdAt: 1,
    }
  );

  const cases: Array<{ name: string; value: unknown }> = [
    { name: "non-object", value: null },
    { name: "missing id", value: { id: "" } },
    {
      name: "invalid kind",
      value: { id: "s", kind: "other", summary: "x", createdAt: 1 },
    },
    {
      name: "empty summary",
      value: { id: "s", kind: "event", summary: "", createdAt: 1 },
    },
    {
      name: "invalid createdAt",
      value: { id: "s", kind: "event", summary: "x", createdAt: -1 },
    },
    {
      name: "invalid source",
      value: {
        id: "s",
        kind: "event",
        summary: "x",
        source: 1,
        createdAt: 1,
      },
    },
    {
      name: "invalid references",
      value: {
        id: "s",
        kind: "event",
        summary: "x",
        references: [1],
        createdAt: 1,
      },
    },
    {
      name: "invalid token count",
      value: {
        id: "s",
        kind: "event",
        summary: "x",
        tokenCount: -1,
        createdAt: 1,
      },
    },
  ];
  for (const { name, value } of cases) {
    assert.throws(
      () => parseContextSignal(value, "signal"),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_context", name);
        return true;
      },
      name
    );
  }
});

test("parseDocumentReference validates required fields and optionals", () => {
  const valid = {
    id: "ref_1",
    source: "knowledge",
    documentId: "doc_1",
    contentHash: "hash_1",
    section: "intro",
    version: "v1",
    summary: "summary",
    relevance: "relevant",
  };
  assert.deepEqual(parseDocumentReference(valid, "ref"), valid);
  assert.deepEqual(
    parseDocumentReference({ ...valid, section: "" }, "ref"),
    { ...valid, section: "" },
    "empty optional section is accepted like the session parser"
  );
  assert.deepEqual(
    parseDocumentReference(
      {
        id: "ref_2",
        source: "file",
        documentId: "doc_2",
        contentHash: "hash_2",
      },
      "ref"
    ),
    {
      id: "ref_2",
      source: "file",
      documentId: "doc_2",
      contentHash: "hash_2",
    }
  );

  const invalid: Array<{ name: string; value: unknown }> = [
    { name: "non-object", value: null },
    { name: "missing id", value: { ...valid, id: "" } },
    { name: "invalid source", value: { ...valid, source: "memory" } },
    { name: "missing document id", value: { ...valid, documentId: "" } },
    { name: "missing hash", value: { ...valid, contentHash: "" } },
    { name: "invalid section", value: { ...valid, section: 1 } },
  ];
  for (const { name, value } of invalid) {
    assert.throws(
      () => parseDocumentReference(value, "ref"),
      (error: unknown) => {
        assert.ok(error instanceof ContextError, name);
        assert.equal(error.code, "invalid_context", name);
        return true;
      },
      name
    );
  }
});
