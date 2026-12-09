import assert from "node:assert/strict";
import test from "node:test";

import {
  ToolPackageError,
  createToolPackageCatalog,
  isToolPackageError,
} from "@ludensagent/core/tool-packages/index.ts";
import type {
  ToolPackageDiscoveryResult,
  ToolPackageReadResult,
} from "@ludensagent/core/tool-packages/types.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { testTool } from "../tools/helpers.ts";

interface PackageOverrides {
  title?: string;
  description?: string;
  tags?: string[];
  toolNames?: string[];
  guideOnly?: boolean;
  sections?: Array<{ id: string; title: string; content: string }>;
}

function packageInput(id: string, overrides: PackageOverrides = {}) {
  const sections = overrides.sections ?? [
    { id: "usage", title: "Usage", content: `Usage for ${id}.` },
  ];
  return {
    manifest: {
      id,
      version: "1.0.0",
      title: overrides.title ?? `${id} tools`,
      description: overrides.description ?? `Use ${id} tools.`,
      tags: overrides.tags ?? [id],
      toolNames:
        overrides.toolNames ?? (overrides.guideOnly === true ? [] : [`${id}__tool`]),
      quickGuide: `Guide for ${id}.`,
      ...(overrides.guideOnly === true ? { guideOnly: true } : {}),
      documents: [{ id: "overview", title: "Overview" }],
    },
    documents: [{ id: "overview", title: "Overview", sections }],
  };
}

function registryWith(...tools: ReturnType<typeof testTool>[]): ToolRegistry {
  const registry = createToolRegistry();
  for (const tool of tools) {
    registry.register(tool);
  }
  return registry;
}

function expectPackageError(
  fn: () => unknown,
  code: string,
  label: string
): void {
  assert.throws(
    fn,
    (error: unknown) => {
      assert.ok(isToolPackageError(error), label);
      assert.equal(error.code, code, label);
      return true;
    },
    label
  );
}

function discoverPages(
  catalog: ReturnType<typeof createToolPackageCatalog>,
  query: string,
  limit: number
): ToolPackageDiscoveryResult[] {
  const pages: ToolPackageDiscoveryResult[] = [];
  let cursor: string | undefined;
  do {
    const page = catalog.discover({
      query,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return pages;
}

test("catalog rejects duplicate package ids", () => {
  expectPackageError(
    () =>
      createToolPackageCatalog([
        packageInput("alpha"),
        packageInput("alpha"),
      ]),
    "duplicate_package",
    "duplicate id"
  );
});

test("catalog exposes packages and accepts valid limits", () => {
  const catalog = createToolPackageCatalog(
    [packageInput("beta"), packageInput("alpha")],
    { limits: { pageSize: 1, maxPageSize: 1, maxReadChars: 5, maxQueryChars: 10 } }
  );

  assert.deepEqual(
    catalog.list().map((pkg) => pkg.manifest.id),
    ["alpha", "beta"]
  );
  assert.equal(catalog.get("alpha")?.manifest.version, "1.0.0");
  const page = catalog.discover({});
  assert.deepEqual(page.items.map((item) => item.id), ["alpha"]);
  assert.equal(page.nextCursor, "1");
});

test("catalog rejects invalid configuration", () => {
  expectPackageError(
    () => createToolPackageCatalog("packages"),
    "invalid_configuration",
    "non-array input"
  );
  expectPackageError(
    () => createToolPackageCatalog([], "options" as never),
    "invalid_configuration",
    "non-object options"
  );
  expectPackageError(
    () => createToolPackageCatalog([], { limits: "limits" } as never),
    "invalid_configuration",
    "non-object limits"
  );
  expectPackageError(
    () =>
      createToolPackageCatalog([packageInput("alpha")], {
        limits: { pageSize: 0 },
      }),
    "invalid_configuration",
    "zero page size"
  );
  expectPackageError(
    () =>
      createToolPackageCatalog([packageInput("alpha")], {
        limits: { pageSize: 10, maxPageSize: 5 },
      }),
    "invalid_configuration",
    "page size above maximum"
  );
  expectPackageError(
    () =>
      createToolPackageCatalog([packageInput("alpha")], {
        registry: {},
      } as never),
    "invalid_configuration",
    "registry without get"
  );
  expectPackageError(
    () =>
      createToolPackageCatalog([packageInput("alpha")], {
        limits: { maxDiscoveryResponseChars: 1_000 },
      }),
    "invalid_configuration",
    "discovery budget below the single-item floor"
  );
});

test("discover is deterministic, bounded, and paginates stably", () => {
  const catalog = createToolPackageCatalog([
    packageInput("gamma", {
      title: "Gamma tools",
      description: "Read gamma documents.",
      tags: ["gamma", "docs"],
    }),
    packageInput("alpha", {
      title: "Alpha tools",
      description: "Inspect alpha resources.",
      tags: ["alpha", "inspect"],
    }),
    packageInput("beta", {
      title: "Beta tools",
      description: "Manage beta state.",
      tags: ["beta", "state"],
    }),
  ]);

  const all = catalog.discover({});
  assert.deepEqual(
    all.items.map((item) => item.id),
    ["alpha", "beta", "gamma"]
  );
  assert.equal(all.total, 3);
  assert.equal(all.nextCursor, undefined);

  const pages = discoverPages(catalog, "", 2);
  assert.deepEqual(
    pages.map((page) => page.items.map((item) => item.id)),
    [["alpha", "beta"], ["gamma"]]
  );
  assert.deepEqual(
    pages.map((page) => page.nextCursor),
    ["2", undefined]
  );
});

test("discover ranks exact ids before names, tags, and descriptions", () => {
  const catalog = createToolPackageCatalog([
    packageInput("alpha", {
      title: "Inspect alpha",
      description: "Inspect alpha resources.",
      tags: ["inspect"],
    }),
    packageInput("beta", {
      title: "Beta tools",
      description: "Inspect beta resources.",
      tags: ["beta"],
    }),
    packageInput("inspect", {
      title: "Inspect tools",
      description: "Run inspections.",
      tags: ["inspection"],
    }),
    packageInput("gamma", {
      title: "Gamma tools",
      description: "Read gamma documents.",
      tags: ["gamma"],
    }),
    packageInput("titlematch", {
      title: "Unique phrase here",
      description: "nothing",
      tags: [],
    }),
    packageInput("descmatch", {
      title: "Other",
      description: "unique phrase here",
      tags: [],
    }),
  ]);

  const inspect = catalog.discover({ query: "inspect" });
  assert.deepEqual(
    inspect.items.map((item) => item.id),
    ["inspect", "alpha", "beta"]
  );
  assert.deepEqual(
    inspect.items.map((item) => item.matchedBy),
    ["id", "title", "description"]
  );
  assert.deepEqual(
    catalog.discover({ query: "gamma documents" }).items.map((item) => item.id),
    ["gamma"]
  );
  assert.deepEqual(
    catalog.discover({ query: "alp" }).items.map((item) => item.id),
    ["alpha"]
  );
  const titleFirst = catalog.discover({ query: "unique phrase" });
  assert.deepEqual(
    titleFirst.items.map((item) => item.id),
    ["titlematch", "descmatch"]
  );
  assert.deepEqual(
    titleFirst.items.map((item) => item.matchedBy),
    ["title", "description"]
  );

  const empty = catalog.discover({ query: "missing" });
  assert.deepEqual(empty.items, []);
  assert.match(empty.hint ?? "", /No matching tool packages/);
});

test("discover matches tokens that span different fields", () => {
  const catalog = createToolPackageCatalog([
    packageInput("span", {
      title: "Alpha surface",
      description: "Inspect things.",
      tags: [],
    }),
  ]);
  const result = catalog.discover({ query: "surface inspect" });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["span"]
  );
  assert.equal(result.items[0]?.matchedBy, "fields");
});

test("discover finds a package by its registered tool name", () => {
  const catalog = createToolPackageCatalog([
    packageInput("work-access", {
      title: "Work access",
      description: "Bounded work operations.",
      toolNames: ["fixture__perform_work"],
    }),
    packageInput("other-access", {
      title: "Other access",
      description: "Unrelated operations.",
      toolNames: ["other__tool"],
    }),
  ]);
  const result = catalog.discover({ query: "fixture__perform_work" });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["work-access"]
  );
  assert.equal(result.items[0]?.matchedBy, "fields");
});

test("discover rejects malformed requests", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  const cases: Array<{ name: string; request: unknown; code: string }> = [
    { name: "non-object", request: null, code: "invalid_reference" },
    {
      name: "non-string query",
      request: { query: 1 },
      code: "invalid_reference",
    },
    {
      name: "oversized query",
      request: { query: "x".repeat(201) },
      code: "invalid_reference",
    },
    { name: "zero limit", request: { limit: 0 }, code: "invalid_reference" },
    { name: "excess limit", request: { limit: 21 }, code: "invalid_reference" },
  ];
  for (const { name, request, code } of cases) {
    expectPackageError(
      () => catalog.discover(request as never),
      code,
      name
    );
  }
});

test("discover reports availability and active state", () => {
  const registry = registryWith(
    testTool({ name: "alpha__tool" }),
    testTool({ name: "beta__tool", availability: "limited" }),
    testTool({ name: "unknown__tool", availability: "unknown" }),
    testTool({ name: "disabled__tool", availability: "unavailable" })
  );
  const catalog = createToolPackageCatalog([
    packageInput("alpha"),
    packageInput("beta"),
    packageInput("gamma"),
    packageInput("delta", { toolNames: ["delta__tool"], guideOnly: false }),
    packageInput("unknown", {
      toolNames: ["unknown__tool"],
      guideOnly: false,
    }),
    packageInput("disabled", {
      toolNames: ["disabled__tool"],
      guideOnly: false,
    }),
    packageInput("guide", { guideOnly: true }),
  ]);

  const result = catalog.discover(
    { limit: 20 },
    {
      registry,
      activePackageIds: ["beta"],
    }
  );
  const byId = new Map(result.items.map((item) => [item.id, item]));
  assert.equal(byId.get("alpha")?.availability, "available");
  assert.equal(byId.get("beta")?.availability, "limited");
  assert.equal(byId.get("beta")?.active, true);
  assert.equal(byId.get("gamma")?.availability, "unavailable");
  assert.equal(byId.get("guide")?.availability, "available");
  assert.equal(byId.get("delta")?.availability, "unavailable");
  assert.equal(byId.get("disabled")?.availability, "unavailable");
  assert.equal(byId.get("unknown")?.availability, "unknown");

  const bogus = catalog.discover(
    { query: "alpha" },
    { registry: { get: () => ({ availability: "bogus" }) } }
  );
  assert.equal(bogus.items[0]?.availability, "unavailable");
});

test("discover marks packages unknown without a registry", () => {
  const catalog = createToolPackageCatalog([
    packageInput("alpha"),
    packageInput("guide", { guideOnly: true }),
  ]);
  const result = catalog.discover({});
  assert.equal(result.items.find((item) => item.id === "alpha")?.availability, "unknown");
  assert.equal(result.items.find((item) => item.id === "guide")?.availability, "available");
});

test("discover rejects an invalid cursor", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  for (const cursor of ["x", "-1", "999"]) {
    expectPackageError(
      () => catalog.discover({ cursor }),
      "invalid_reference",
      `cursor ${cursor}`
    );
  }
});

test("read returns a bounded package index", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  const result = catalog.read(
    { packageId: "alpha" },
    { activePackageIds: ["alpha"] }
  ) as Extract<ToolPackageReadResult, { kind: "index" }>;

  assert.equal(result.kind, "index");
  assert.equal(result.version, "1.0.0");
  assert.equal(result.active, true);
  assert.equal(result.quickGuide, "Guide for alpha.");
  assert.deepEqual(result.toolNames, ["alpha__tool"]);
  assert.deepEqual(result.documents, [
    { id: "overview", title: "Overview" },
  ]);
  assert.match(result.contentHash, /^[0-9a-f]{64}$/);
});

test("read pages sections and reports truncation honestly", () => {
  const catalog = createToolPackageCatalog([
    packageInput("alpha", {
      sections: [
        { id: "first", title: "First", content: "abcdefghij" },
        { id: "second", title: "Second", content: "klmnopqrst" },
      ],
    }),
  ]);

  const first = catalog.read({
    packageId: "alpha",
    documentId: "overview",
    section: "first",
    maxChars: 4,
  }) as Extract<ToolPackageReadResult, { kind: "page" }>;
  assert.equal(first.kind, "page");
  assert.equal(first.content, "abcd");
  assert.equal(first.truncated, true);
  assert.equal(first.nextCursor, "4");

  const second = catalog.read({
    packageId: "alpha",
    documentId: "overview",
    section: "first",
    maxChars: 4,
    cursor: first.nextCursor,
  }) as Extract<ToolPackageReadResult, { kind: "page" }>;
  assert.equal(second.content, "efgh");
  assert.equal(second.nextCursor, "8");

  const last = catalog.read({
    packageId: "alpha",
    documentId: "overview",
    section: "first",
    maxChars: 4,
    cursor: "8",
  }) as Extract<ToolPackageReadResult, { kind: "page" }>;
  assert.equal(last.content, "ij");
  assert.equal(last.truncated, false);
  assert.equal(last.nextCursor, undefined);
});

test("read includes every section when no section is selected", () => {
  const catalog = createToolPackageCatalog([
    packageInput("alpha", {
      sections: [
        { id: "first", title: "First", content: "AAAA" },
        { id: "second", title: "Second", content: "BBBB" },
      ],
    }),
  ]);
  const result = catalog.read({
    packageId: "alpha",
    documentId: "overview",
  }) as Extract<ToolPackageReadResult, { kind: "page" }>;

  assert.equal(result.content, "## First\n\nAAAA\n\n## Second\n\nBBBB");
  assert.equal(result.totalChars, result.content.length);
});

test("read rejects missing packages, versions, and references", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  const cases: Array<{
    name: string;
    request: Parameters<typeof catalog.read>[0];
    code: string;
  }> = [
    {
      name: "missing package",
      request: { packageId: "missing" },
      code: "not_found",
    },
    {
      name: "version mismatch",
      request: { packageId: "alpha", version: "2.0.0" },
      code: "version_mismatch",
    },
    {
      name: "missing document",
      request: { packageId: "alpha", documentId: "missing" },
      code: "invalid_reference",
    },
    {
      name: "missing section",
      request: {
        packageId: "alpha",
        documentId: "overview",
        section: "missing",
      },
      code: "invalid_reference",
    },
    {
      name: "cursor past content",
      request: {
        packageId: "alpha",
        documentId: "overview",
        section: "usage",
        cursor: "999",
      },
      code: "invalid_reference",
    },
    {
      name: "invalid cursor",
      request: {
        packageId: "alpha",
        documentId: "overview",
        cursor: "abc",
      },
      code: "invalid_reference",
    },
    {
      name: "non-object request",
      request: null as never,
      code: "invalid_reference",
    },
    {
      name: "empty package id",
      request: { packageId: "" },
      code: "invalid_reference",
    },
    {
      name: "empty version",
      request: { packageId: "alpha", version: "" },
      code: "invalid_reference",
    },
    {
      name: "empty document id",
      request: { packageId: "alpha", documentId: "" },
      code: "invalid_reference",
    },
    {
      name: "empty section",
      request: {
        packageId: "alpha",
        documentId: "overview",
        section: "",
      },
      code: "invalid_reference",
    },
    {
      name: "section without document",
      request: { packageId: "alpha", section: "usage" },
      code: "invalid_reference",
    },
    {
      name: "cursor without document",
      request: { packageId: "alpha", cursor: "0" },
      code: "invalid_reference",
    },
    {
      name: "maxChars without document",
      request: { packageId: "alpha", maxChars: 10 },
      code: "invalid_reference",
    },
    {
      name: "zero maxChars",
      request: {
        packageId: "alpha",
        documentId: "overview",
        maxChars: 0,
      },
      code: "invalid_reference",
    },
    {
      name: "excess maxChars",
      request: {
        packageId: "alpha",
        documentId: "overview",
        maxChars: 4_001,
      },
      code: "invalid_reference",
    },
    {
      name: "path traversal document id",
      request: {
        packageId: "alpha",
        documentId: "../../etc/passwd",
      },
      code: "invalid_reference",
    },
    {
      name: "url section reference",
      request: {
        packageId: "alpha",
        documentId: "overview",
        section: "file:///secret",
      },
      code: "invalid_reference",
    },
    {
      name: "url package id",
      request: { packageId: "https://example.com/package" },
      code: "not_found",
    },
  ];

  for (const { name, request, code } of cases) {
    expectPackageError(() => catalog.read(request), code, name);
  }
});

test("catalog surfaces original package errors", () => {
  assert.throws(
    () => createToolPackageCatalog([{ manifest: {}, documents: [] }]),
    (error: unknown) => {
      assert.ok(error instanceof ToolPackageError);
      assert.equal(error.code, "invalid_package");
      return true;
    }
  );
});

test("large catalogs stay bounded on the default page", () => {
  const inputs = Array.from({ length: 100 }, (_, index) =>
    packageInput(`pkg${String(index).padStart(3, "0")}`)
  );
  const catalog = createToolPackageCatalog(inputs);

  const page = catalog.discover({});
  assert.equal(page.total, 100);
  assert.equal(page.items.length, 5);
  assert.equal(page.nextCursor, "5");
  for (const item of page.items) {
    assert.equal("quickGuide" in item, false);
    assert.equal("documents" in item, false);
    assert.equal("toolNames" in item, false);
    assert.equal(item.toolCount, 1);
  }

  const exact = catalog.discover({ query: "pkg099" });
  assert.deepEqual(
    exact.items.map((item) => item.id),
    ["pkg099"]
  );
});

test("catalog applies a registration-time registry view", () => {
  const registry = registryWith(testTool({ name: "alpha__tool" }));
  const catalog = createToolPackageCatalog(
    [packageInput("alpha"), packageInput("beta")],
    { registry }
  );

  const result = catalog.discover({});
  const byId = new Map(result.items.map((item) => [item.id, item]));
  assert.equal(byId.get("alpha")?.availability, "available");
  assert.equal(byId.get("beta")?.availability, "unavailable");
  assert.equal(byId.get("alpha")?.matchedBy, "all");
});

test("catalog rejects malformed views", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  const cases: Array<{ name: string; view: unknown }> = [
    { name: "non-object view", view: "view" },
    {
      name: "non-array active ids",
      view: { activePackageIds: "alpha" },
    },
    { name: "registry without get", view: { registry: {} } },
  ];
  for (const { name, view } of cases) {
    expectPackageError(
      () => catalog.discover({}, view as never),
      "invalid_reference",
      name
    );
  }
});

test("discover reports tag-only matches", () => {
  const catalog = createToolPackageCatalog([
    packageInput("tagmatch", {
      title: "Surface",
      description: "Nothing relevant.",
      tags: ["unique-tag"],
    }),
  ]);
  const result = catalog.discover({ query: "unique-tag" });
  assert.equal(result.items[0]?.matchedBy, "tags");
});

test("read rejects oversized identifiers", () => {
  const catalog = createToolPackageCatalog([packageInput("alpha")]);
  expectPackageError(
    () => catalog.read({ packageId: "x".repeat(65) }),
    "invalid_reference",
    "oversized package id"
  );
});

test("catalog limits accept partial overrides", () => {
  const catalog = createToolPackageCatalog(
    [packageInput("alpha")],
    { limits: { maxReadChars: 10 } }
  );
  const page = catalog.read({
    packageId: "alpha",
    documentId: "overview",
  }) as Extract<ToolPackageReadResult, { kind: "page" }>;
  assert.equal(page.content.length, 10);
  assert.equal(page.truncated, true);
});

test("wide catalogs respect the serialized discovery budget", () => {
  const toolNames = Array.from({ length: 64 }, (_, index) =>
    `t${index}_`.padEnd(64, "x")
  );
  const tags = Array.from({ length: 16 }, (_, index) =>
    `tag_${index}`.padEnd(40, "y")
  );
  const inputs = Array.from({ length: 20 }, (_, index) =>
    packageInput(`wide${String(index).padStart(2, "0")}`, {
      title: `Wide ${index}`.padEnd(120, "t"),
      description: `Description ${index}: `.padEnd(600, "d"),
      tags,
      toolNames,
    })
  );
  const catalog = createToolPackageCatalog(inputs, {
    limits: { maxDiscoveryResponseChars: 8_000 },
  });

  const pages = discoverPages(catalog, "", 20);
  const items = pages.flatMap((page) => page.items);
  assert.equal(items.length, 20);
  assert.equal(new Set(items.map((item) => item.id)).size, 20);
  for (const page of pages) {
    assert.ok(
      JSON.stringify(page).length <= 8_000,
      "serialized page stays within budget"
    );
  }
  assert.ok(pages.length > 1);
  assert.equal(pages[0]?.truncatedByBudget, true);
  for (const item of items) {
    assert.equal(item.toolCount, 64);
    assert.equal("toolNames" in item, false);
  }
});

test("escaped queries still respect the discovery response budget", () => {
  const marker = "\u0001".repeat(100);
  const inputs = Array.from({ length: 10 }, (_, index) =>
    packageInput(`escaped${index}`, {
      title: `Escaped ${index}`,
      description: `${marker}${"d".repeat(150)}`,
      tags: [],
    })
  );
  const catalog = createToolPackageCatalog(inputs, {
    limits: { maxDiscoveryResponseChars: 4_096 },
  });

  const pages = discoverPages(catalog, marker, 20);
  const items = pages.flatMap((page) => page.items);
  assert.equal(items.length, 10);
  assert.ok(pages.length > 1);
  for (const page of pages) {
    assert.ok(
      JSON.stringify(page).length <= 4_096,
      "escaped envelope stays within budget"
    );
  }
});

test("read index reports bounded tool names", () => {
  const toolNames = Array.from({ length: 40 }, (_, index) =>
    `tool_${index}_`.padEnd(64, "x")
  );
  const catalog = createToolPackageCatalog(
    [
      {
        manifest: {
          id: "indexed",
          version: "1.0.0",
          title: "Indexed",
          description: "Index budget fixture.",
          tags: ["index"],
          toolNames,
          quickGuide: "G".repeat(100),
          documents: [],
        },
        documents: [],
      },
    ],
    { limits: { maxReadChars: 600 } }
  );

  const index = catalog.read({ packageId: "indexed" }) as Extract<
    ToolPackageReadResult,
    { kind: "index" }
  >;
  assert.ok(index.toolNames.length > 0);
  assert.ok(index.toolNames.length < toolNames.length);
  assert.equal(index.toolNamesTruncated, true);
});

test("a single oversized entry fails honestly instead of overrunning", () => {
  const control = "\u0001";
  const catalog = createToolPackageCatalog(
    [
      packageInput("oversized", {
        title: control.repeat(120),
        description: control.repeat(150),
        tags: Array.from(
          { length: 16 },
          (_, index) => `${control.repeat(39)}${index.toString(16)}`
        ),
        toolNames: ["tool_oversized"],
      }),
    ],
    { limits: { maxDiscoveryResponseChars: 4_096 } }
  );

  assert.throws(
    () => catalog.discover({}),
    (error: unknown) => {
      assert.ok(isToolPackageError(error));
      assert.equal(error.code, "budget_exceeded");
      assert.equal(error.details?.packageId, "oversized");
      assert.ok(
        typeof error.details?.requiredChars === "number" &&
          (error.details.requiredChars as number) > 4_096
      );
      return true;
    }
  );
});

test("discovery configuration bounds the escaped query envelope", () => {
  expectPackageError(
    () =>
      createToolPackageCatalog([packageInput("alpha")], {
        limits: {
          maxQueryChars: 5_000,
          maxDiscoveryResponseChars: 4_096,
        },
      }),
    "invalid_configuration",
    "query cannot fit discovery budget"
  );
});

test("empty discovery results stay within the response budget", () => {
  const query = "\u0001".repeat(500);
  const catalog = createToolPackageCatalog([packageInput("alpha")], {
    limits: {
      maxQueryChars: 500,
      maxDiscoveryResponseChars: 4_096,
    },
  });

  const result = catalog.discover({ query });
  assert.deepEqual(result.items, []);
  assert.equal(result.total, 0);
  assert.ok(JSON.stringify(result).length <= 4_096);
});

test("a tool name that cannot fit leaves an explicit truncation flag", () => {
  const toolNames = Array.from({ length: 40 }, (_, index) =>
    `tool_${index}_`.padEnd(64, "x")
  );
  const catalog = createToolPackageCatalog(
    [
      {
        manifest: {
          id: "indexed",
          version: "1.0.0",
          title: "Indexed",
          description: "Index budget fixture.",
          tags: ["index"],
          toolNames,
          quickGuide: "G".repeat(100),
          documents: [],
        },
        documents: [],
      },
    ],
    { limits: { maxReadChars: 364 } }
  );

  const index = catalog.read({ packageId: "indexed" }) as Extract<
    ToolPackageReadResult,
    { kind: "index" }
  >;
  assert.deepEqual(index.toolNames, []);
  assert.equal(index.toolNamesTruncated, true);
  assert.ok(JSON.stringify(index).length <= 364);
});
