import assert from "node:assert/strict";
import { test } from "node:test";

import {
  KnowledgeParseError,
  knowledgeChunkId,
  knowledgeChunkRef,
  knowledgeDocumentKey,
  knowledgeDocumentRef,
  knowledgeDocumentRevision,
  knowledgeSectionId,
  knowledgeSectionRef,
  parseMarkdownDocument,
} from "@ludensagent/cognitive-resources/knowledge";

const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;

const FIXTURE = `# Ludens Knowledge

Intro paragraph.

| Item | Value |
|---|---|
| torch | light |

## Rules

- A torch prevents mobs.
- A furnace needs eight cobblestone.

### Example

\`\`\`text
# this is code, not a heading
\`\`\`

## Long

Paragraph one.

Paragraph two.
`;

test("Markdown headings, tables, lists and code preserve hierarchy and order", () => {
  const document = parseMarkdownDocument(FIXTURE);

  assert.equal(document.title, "Ludens Knowledge");
  assert.equal(HASH_PATTERN.test(document.contentHash), true);
  assert.equal(document.parserVersion, 1);
  assert.deepEqual(
    document.sections.map((section) => section.headingPath),
    [
      ["Ludens Knowledge"],
      ["Ludens Knowledge", "Rules"],
      ["Ludens Knowledge", "Rules", "Example"],
      ["Ludens Knowledge", "Long"],
    ],
  );
  assert.deepEqual(
    document.sections.map((section) => section.orderIndex),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    document.sections.map((section) => section.parentOrderIndex),
    [undefined, 0, 1, 0],
  );

  const intro = document.sections[0];
  assert.equal(intro?.content.includes("| torch | light |"), true);
  const rules = document.sections[1];
  assert.equal(rules?.content.includes("- A torch prevents mobs."), true);
  const example = document.sections[2];
  assert.equal(
    example?.content.includes("# this is code, not a heading"),
    true,
  );
  assert.equal(example?.chunks.length, 1);
  assert.equal(
    example?.chunks[0]?.content,
    "```text\n# this is code, not a heading\n```",
  );
  assert.equal(document.sections[3]?.headingPath.at(-1), "Long");
});

test("preamble and trailing hashes are handled without inventing headings", () => {
  const document = parseMarkdownDocument(
    "Preamble line.\n\n# Title ##\n\nBody line.",
  );
  assert.deepEqual(
    document.sections.map((section) => section.headingPath),
    [[], ["Title"]],
  );
  assert.deepEqual(
    document.sections.map((section) => section.parentOrderIndex),
    [undefined, undefined],
  );
  assert.equal(document.sections[0]?.content, "Preamble line.");
  assert.equal(document.title, "Title");
});

test("content hashes are deterministic and line-ending normalized", () => {
  const first = parseMarkdownDocument(FIXTURE);
  const second = parseMarkdownDocument(FIXTURE);
  const crlf = parseMarkdownDocument(FIXTURE.replace(/\n/g, "\r\n"));
  assert.deepEqual(second, first);
  assert.equal(crlf.contentHash, first.contentHash);
  assert.deepEqual(
    crlf.sections.map((section) => section.contentHash),
    first.sections.map((section) => section.contentHash),
  );
  assert.equal(
    parseMarkdownDocument(`${FIXTURE}\nExtra paragraph.`).contentHash ===
      first.contentHash,
    false,
  );
});

test("empty or whitespace-only documents fail parsing", () => {
  for (const content of ["", "   ", "\r\n\t"]) {
    assert.throws(
      () => parseMarkdownDocument(content),
      (error: unknown) => error instanceof KnowledgeParseError,
      JSON.stringify(content),
    );
  }
});

test("long blocks are chunked and oversized code stays whole", () => {
  const long = parseMarkdownDocument(
    `# Long\n\n${"a".repeat(700)}\n\n${"b".repeat(700)}\n\n${"c".repeat(700)}`,
  );
  assert.equal(long.sections[0]?.chunks.length, 3);
  assert.deepEqual(
    long.sections[0]?.chunks.map((chunk) => chunk.charCount),
    [700, 700, 700],
  );

  const code = `\`\`\`text\n${"x".repeat(1_500)}\n\`\`\``;
  const oversized = parseMarkdownDocument(`# Code\n\n${code}`);
  assert.equal(oversized.sections[0]?.chunks.length, 1);
  assert.equal(oversized.sections[0]?.chunks[0]?.content, code);
});

test("parser options, title fallbacks and heading-only sections are explicit", () => {
  const untitled = parseMarkdownDocument("Plain body.");
  assert.equal(untitled.title, "Untitled document");
  assert.deepEqual(untitled.sections[0]?.headingPath, []);

  const explicit = parseMarkdownDocument("# Real title", {
    title: "Explicit title",
    parserVersion: 7,
  });
  assert.equal(explicit.title, "Explicit title");
  assert.equal(explicit.parserVersion, 7);

  const headingOnly = parseMarkdownDocument("# A\n## B\n");
  assert.deepEqual(
    headingOnly.sections.map((section) => section.headingPath),
    [["A"], ["A", "B"]],
  );
  assert.deepEqual(
    headingOnly.sections.map((section) => section.chunks.length),
    [0, 0],
  );
  assert.deepEqual(
    headingOnly.sections.map((section) => section.parentOrderIndex),
    [undefined, 0],
  );
});

test("heading levels pop correctly and tilde fences keep blank lines", () => {
  const headings = parseMarkdownDocument(
    "# A\n\n## B\n\n### C\n\n## D\n\nText",
  );
  assert.deepEqual(
    headings.sections.map((section) => section.headingPath),
    [["A"], ["A", "B"], ["A", "B", "C"], ["A", "D"]],
  );

  const fenced = parseMarkdownDocument(
    "# F\n\n~~~text\n# not a heading\n\n~~~\n\nAfter",
  );
  assert.equal(fenced.sections.length, 1);
  assert.equal(fenced.sections[0]?.chunks.length, 1);
  const chunk = fenced.sections[0]?.chunks[0]?.content ?? "";
  assert.equal(chunk.includes("# not a heading"), true);
  assert.equal(chunk.includes("~~~"), true);
  assert.equal(chunk.includes("After"), true);
});

test("non-string content fails parsing", () => {
  assert.throws(
    () => parseMarkdownDocument(null as unknown as string),
    (error: unknown) => error instanceof KnowledgeParseError,
  );
});

test("anchored ref helpers preserve provider, type and anchors", () => {
  const cases = [
    {
      name: "document",
      actual: knowledgeDocumentRef({
        providerId: "knowledge:sqlite",
        documentKey: "doc",
        revision: "r1",
        contentHash: "sha256:doc",
      }),
      expected: {
        providerId: "knowledge:sqlite",
        resourceType: "document",
        resourceId: "doc",
        revision: "r1",
        contentHash: "sha256:doc",
      },
    },
    {
      name: "section",
      actual: knowledgeSectionRef({
        providerId: "knowledge:sqlite",
        sectionId: "section",
        revision: "r1",
        contentHash: "sha256:section",
      }),
      expected: {
        providerId: "knowledge:sqlite",
        resourceType: "section",
        resourceId: "section",
        revision: "r1",
        contentHash: "sha256:section",
      },
    },
    {
      name: "chunk",
      actual: knowledgeChunkRef({
        providerId: "knowledge:sqlite",
        chunkId: "chunk",
        revision: "r1",
        contentHash: "sha256:chunk",
      }),
      expected: {
        providerId: "knowledge:sqlite",
        resourceType: "chunk",
        resourceId: "chunk",
        revision: "r1",
        contentHash: "sha256:chunk",
      },
    },
  ] as const;

  for (const testCase of cases) {
    assert.deepEqual(testCase.actual, testCase.expected, testCase.name);
  }
});

test("document, section and chunk identities are stable and input-sensitive", () => {
  const key = knowledgeDocumentKey("repo:doc.md");
  const contentHash = "sha256:content";
  const metadata = {
    title: "Title",
    source: {
      canonicalId: "repo:doc.md",
      fetchedAt: 0,
      authority: "official",
    },
  } as const;
  const revision = knowledgeDocumentRevision(contentHash, 1, metadata);
  const section = knowledgeSectionId(
    key,
    ["Title", "Child"],
    "sha256:section",
    1,
  );
  const chunk = knowledgeChunkId(section, "sha256:chunk", 0);
  assert.equal(HASH_PATTERN.test(key), true);

  const stable = [
    {
      name: "document key",
      left: key,
      right: knowledgeDocumentKey("repo:doc.md"),
    },
    {
      name: "document revision",
      left: revision,
      right: knowledgeDocumentRevision(contentHash, 1, metadata),
    },
    {
      name: "section",
      left: section,
      right: knowledgeSectionId(
        key,
        ["Title", "Child"],
        "sha256:section",
        1,
      ),
    },
    {
      name: "chunk",
      left: chunk,
      right: knowledgeChunkId(section, "sha256:chunk", 0),
    },
  ] as const;
  for (const testCase of stable) {
    assert.equal(testCase.left, testCase.right, testCase.name);
  }

  // Content-addressed identity: no revision input, so a parser or document
  // revision change alone does not rename an unchanged section/chunk.
  const different = [
    {
      name: "source",
      left: key,
      right: knowledgeDocumentKey("repo:other.md"),
    },
    {
      name: "parser version",
      left: revision,
      right: knowledgeDocumentRevision(contentHash, 2, metadata),
    },
    {
      name: "section path",
      left: section,
      right: knowledgeSectionId(key, ["Title"], "sha256:section", 1),
    },
    {
      name: "section content",
      left: section,
      right: knowledgeSectionId(
        key,
        ["Title", "Child"],
        "sha256:other",
        1,
      ),
    },
    {
      name: "section occurrence",
      left: section,
      right: knowledgeSectionId(
        key,
        ["Title", "Child"],
        "sha256:section",
        2,
      ),
    },
    {
      name: "chunk occurrence",
      left: chunk,
      right: knowledgeChunkId(section, "sha256:chunk", 1),
    },
    {
      name: "chunk content",
      left: chunk,
      right: knowledgeChunkId(section, "sha256:other", 0),
    },
  ] as const;
  for (const testCase of different) {
    assert.notEqual(testCase.left, testCase.right, testCase.name);
  }
});

test("an info string inside a fence does not close it", () => {
  const document = parseMarkdownDocument(
    "# F\n\n```text\n```js\ncode\n```\n\n## After\n\nbody",
  );
  assert.deepEqual(
    document.sections.map((section) => section.headingPath),
    [["F"], ["F", "After"]],
  );
  assert.equal(document.sections[0]?.content.includes("```js"), true);
  assert.equal(document.sections[0]?.content.includes("## After"), false);
  assert.equal(document.sections[1]?.content.includes("body"), true);
});
