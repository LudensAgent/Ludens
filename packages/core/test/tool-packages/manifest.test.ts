import assert from "node:assert/strict";
import test from "node:test";

import {
  ToolPackageError,
  createReferenceToolPackages,
  defineToolPackage,
  isToolPackageError,
} from "@ludensagent/core/tool-packages/index.ts";

// Deliberately mutable so negative cases can corrupt a valid fixture.
function validInput() {
  return {
    manifest: {
      id: "resource-access",
      version: "1.0.0",
      title: "Resource access",
      description:
        "Query and read authorized resource sources through registered tools.",
      tags: ["resource", "knowledge"],
      toolNames: ["resource__query", "resource__read"],
      quickGuide:
        "Call resource__query with a source and query, then resource__read with the returned providerId and documentId.",
      guideOnly: false,
      documents: [{ id: "overview", title: "Overview" }],
    },
    documents: [
      {
        id: "overview",
        title: "Overview",
        sections: [
          {
            id: "usage",
            title: "Usage",
            content:
              "resource__query searches one authorized source. resource__read reads a returned reference.",
          },
        ],
      },
    ],
  };
}

type TestInput = ReturnType<typeof validInput>;
type MutableRecord = Record<string, unknown>;

const invalidCases: Array<{
  name: string;
  mutate: (input: TestInput) => void;
}> = [
  {
    name: "package id must be a lowercase slug",
    mutate: (input) => {
      (input.manifest as MutableRecord).id = "Resource Access";
    },
  },
  {
    name: "version must be non-empty",
    mutate: (input) => {
      input.manifest.version = "";
    },
  },
  {
    name: "version must not have edge whitespace",
    mutate: (input) => {
      input.manifest.version = " 1.0.0";
    },
  },
  {
    name: "title must be non-empty",
    mutate: (input) => {
      input.manifest.title = " ";
    },
  },
  {
    name: "description must be non-empty",
    mutate: (input) => {
      input.manifest.description = "";
    },
  },
  {
    name: "description must stay bounded by characters",
    mutate: (input) => {
      input.manifest.description = "x".repeat(601);
    },
  },
  {
    name: "description must stay bounded by tokens",
    mutate: (input) => {
      input.manifest.description = "测".repeat(250);
    },
  },
  {
    name: "tool names must not repeat",
    mutate: (input) => {
      input.manifest.toolNames = [
        "resource__query",
        "resource__query",
      ];
    },
  },
  {
    name: "tool names must be an array",
    mutate: (input) => {
      (input.manifest as MutableRecord).toolNames = "resource__query";
    },
  },
  {
    name: "tool names must stay bounded",
    mutate: (input) => {
      input.manifest.toolNames = Array.from(
        { length: 65 },
        (_, index) => `tool_${index}`
      );
    },
  },
  {
    name: "tool names must match the provider rule",
    mutate: (input) => {
      input.manifest.toolNames = ["invalid tool"];
    },
  },
  {
    name: "empty tool list requires guideOnly",
    mutate: (input) => {
      input.manifest.toolNames = [];
    },
  },
  {
    name: "guideOnly must not declare tools",
    mutate: (input) => {
      input.manifest.guideOnly = true;
    },
  },
  {
    name: "guideOnly must be a boolean",
    mutate: (input) => {
      (input.manifest as MutableRecord).guideOnly = "yes";
    },
  },
  {
    name: "quickGuide must be non-empty",
    mutate: (input) => {
      input.manifest.quickGuide = "";
    },
  },
  {
    name: "quickGuide must stay bounded by characters",
    mutate: (input) => {
      input.manifest.quickGuide = "x".repeat(4_001);
    },
  },
  {
    name: "quickGuide must stay bounded by tokens",
    mutate: (input) => {
      input.manifest.quickGuide = "测".repeat(1_300);
    },
  },
  {
    name: "tags must be an array",
    mutate: (input) => {
      (input.manifest as MutableRecord).tags = "resource";
    },
  },
  {
    name: "tags must not repeat",
    mutate: (input) => {
      input.manifest.tags = ["resource", "resource"];
    },
  },
  {
    name: "tags must stay bounded",
    mutate: (input) => {
      input.manifest.tags = Array.from(
        { length: 17 },
        (_, index) => `tag_${index}`
      );
    },
  },
  {
    name: "tags must not be empty",
    mutate: (input) => {
      input.manifest.tags = [" "];
    },
  },
  {
    name: "tags must stay short",
    mutate: (input) => {
      input.manifest.tags = ["x".repeat(41)];
    },
  },
  {
    name: "manifest must be an object",
    mutate: (input) => {
      (input as MutableRecord).manifest = "manifest";
    },
  },
  {
    name: "document descriptors must be an array",
    mutate: (input) => {
      (input.manifest as MutableRecord).documents = "overview";
    },
  },
  {
    name: "document descriptor count is bounded",
    mutate: (input) => {
      input.manifest.documents = Array.from(
        { length: 33 },
        (_, index) => ({ id: `doc_${index}`, title: `Doc ${index}` })
      );
    },
  },
  {
    name: "document descriptors must match documents",
    mutate: (input) => {
      input.manifest.documents = [{ id: "missing", title: "Missing" }];
    },
  },
  {
    name: "document descriptor count must match documents",
    mutate: (input) => {
      input.manifest.documents.push({ id: "extra", title: "Extra" });
    },
  },
  {
    name: "document descriptor titles must match",
    mutate: (input) => {
      input.manifest.documents[0]!.title = "Different";
    },
  },
  {
    name: "document descriptor must be an object",
    mutate: (input) => {
      (input.manifest.documents as unknown[]).push(1);
    },
  },
  {
    name: "documents must be an array",
    mutate: (input) => {
      (input as MutableRecord).documents = "overview";
    },
  },
  {
    name: "document count is bounded",
    mutate: (input) => {
      input.manifest.documents = [];
      (input as MutableRecord).documents = Array.from(
        { length: 33 },
        (_, index) => ({
          id: `doc_${index}`,
          title: `Doc ${index}`,
          sections: [{ id: "s", title: "S", content: "x" }],
        })
      );
    },
  },
  {
    name: "document ids must not repeat",
    mutate: (input) => {
      input.documents.push({
        id: "overview",
        title: "Overview",
        sections: [{ id: "other", title: "Other", content: "x" }],
      });
      input.manifest.documents.push({ id: "second", title: "Second" });
    },
  },
  {
    name: "document must be an object",
    mutate: (input) => {
      (input.documents as unknown[]).push(null);
    },
  },
  {
    name: "document sections must be an array",
    mutate: (input) => {
      (input.documents[0] as unknown as MutableRecord).sections = "usage";
    },
  },
  {
    name: "document must have a section",
    mutate: (input) => {
      input.documents[0]!.sections = [];
    },
  },
  {
    name: "document section count is bounded",
    mutate: (input) => {
      input.documents[0]!.sections = Array.from(
        { length: 65 },
        (_, index) => ({
          id: `s${index}`,
          title: `S${index}`,
          content: "x",
        })
      );
    },
  },
  {
    name: "section must be an object",
    mutate: (input) => {
      (input.documents[0]!.sections as unknown[]).push(1);
    },
  },
  {
    name: "section ids must not repeat within a document",
    mutate: (input) => {
      input.documents[0]?.sections.push({
        id: "usage",
        title: "Usage again",
        content: "duplicate",
      });
    },
  },
  {
    name: "section content must be non-empty",
    mutate: (input) => {
      input.documents[0]!.sections[0]!.content = " ";
    },
  },
  {
    name: "document content must stay bounded",
    mutate: (input) => {
      input.documents[0]!.sections = [
        { id: "a", title: "A", content: "x".repeat(110_000) },
        { id: "b", title: "B", content: "x".repeat(110_000) },
      ];
    },
  },
];

test("defineToolPackage normalizes a valid package deterministically", () => {
  const first = defineToolPackage(validInput());
  const second = defineToolPackage(validInput());

  assert.equal(first.manifest.id, "resource-access");
  assert.equal(first.manifest.version, "1.0.0");
  assert.deepEqual(first.manifest.toolNames, [
    "resource__query",
    "resource__read",
  ]);
  assert.match(first.contentHash, /^[0-9a-f]{64}$/);
  assert.match(first.documents[0]!.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(first.contentHash, second.contentHash);
  assert.equal(
    first.documents[0]!.contentHash,
    second.documents[0]!.contentHash
  );
});

test("defineToolPackage omits tags when the manifest omits them", () => {
  const input = validInput();
  delete (input.manifest as Partial<TestInput["manifest"]>).tags;

  const defined = defineToolPackage(input);

  assert.deepEqual(defined.manifest.tags, []);
});

test("defineToolPackage hash changes with model-visible content", () => {
  const original = defineToolPackage(validInput());
  const changed = validInput();
  changed.manifest.quickGuide = "Different guidance.";
  const updated = defineToolPackage(changed);

  assert.notEqual(original.contentHash, updated.contentHash);
});

test("reference resource-access package documents both knowledge and spatial lookup boundaries", () => {
  const pkg = createReferenceToolPackages().find((entry) => entry.manifest.id === "resource-access");
  assert.ok(pkg);
  const guide = pkg.manifest.quickGuide;
  assert.match(guide, /source "knowledge" to verify exact-version game mechanics/i);
  assert.match(guide, /source "spatial" for observed spatial facts/i);
  assert.match(guide, /Discovery does not authorize execution\./);
  assert.doesNotMatch(guide, /\b(?:minecraft|lava|ore|pickaxe|crafting)\b/i);
});

test("guideOnly packages may declare no tools", () => {
  const input = validInput();
  input.manifest.toolNames = [];
  input.manifest.guideOnly = true;

  const defined = defineToolPackage(input);

  assert.equal(defined.manifest.guideOnly, true);
  assert.deepEqual(defined.manifest.toolNames, []);
});

test("defineToolPackage rejects invalid manifests with invalid_package", () => {
  for (const { name, mutate } of invalidCases) {
    const input = validInput();
    mutate(input);
    assert.throws(
      () => defineToolPackage(input),
      (error: unknown) => {
        assert.ok(isToolPackageError(error), `${name}: expected ToolPackageError`);
        assert.equal(error.code, "invalid_package", name);
        return true;
      },
      name
    );
  }
});

test("defineToolPackage rejects a non-object package", () => {
  for (const [index, value] of [null, "package", 1, []].entries()) {
    const label = `case ${index}: ${String(value)}`;
    assert.throws(
      () => defineToolPackage(value),
      (error: unknown) => {
        assert.ok(isToolPackageError(error), label);
        assert.equal(error.code, "invalid_package", label);
        return true;
      },
      label
    );
  }
});

test("isToolPackageError rejects non-package errors", () => {
  assert.equal(isToolPackageError(new Error("other")), false);
  assert.equal(isToolPackageError(undefined), false);
});

test("ToolPackageError preserves code and cause", () => {
  const cause = new Error("cause");
  const error = new ToolPackageError("invalid_package", "bad", { cause });

  assert.equal(error.code, "invalid_package");
  assert.equal(error.cause, cause);
  assert.equal(isToolPackageError(error), true);

  const bare = new ToolPackageError("invalid_package", "bare");
  assert.equal(bare.cause, undefined);
});
