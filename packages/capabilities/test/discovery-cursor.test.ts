import assert from "node:assert/strict";
import { test } from "node:test";

import {
  SkillDiscoveryError,
  type SkillDiscoveryContext,
  type SkillDiscoveryListInput,
} from "@ludensagent/capabilities/discovery";
import {
  decodeDiscoveryCursor,
  encodeDiscoveryCursor,
} from "@ludensagent/capabilities/discovery/cursor";
import { withContentHash } from "@ludensagent/capabilities/registry/content-hash";

import {
  agentContext,
  baseDefinition,
  createDiscoveryFixture,
  discoveryWith,
  expectDiscoveryCode,
  itemKeys,
  providerContext,
  publisherContext,
  readerContext,
} from "./discovery-helpers.ts";

const CURSOR_LIMIT = 16_384;

test("list pagination returns stable pages without duplicates or gaps", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });

  const collected: string[] = [];
  let cursor: string | undefined;
  const pageCursors: Array<string | undefined> = [];
  for (let page = 0; page < 5; page += 1) {
    const result = await discovery.list({
      limit: 1,
      ...(cursor === undefined ? {} : { cursor }),
    });
    collected.push(...itemKeys(result));
    pageCursors.push(result.nextCursor);
    if (result.nextCursor === undefined) {
      assert.equal(result.truncated, false, "last page is not truncated");
      assert.equal(result.completeness, "complete", "last page is complete");
      break;
    }
    assert.equal(result.truncated, true, "continuation page is truncated");
    cursor = result.nextCursor;
  }

  assert.equal(collected.length, 3, "all default-visible Skills are paged");
  assert.equal(new Set(collected).size, collected.length, "no duplicates");
  const expected = [
    "fixture.game/harvest@1.0.0",
    "fixture.game/move@1.0.0",
    "other.game/farm@1.0.0",
  ];
  expected.forEach((prefix, index) => {
    assert.ok(
      collected[index].startsWith(prefix),
      `stable order at ${index}: expected ${prefix}, received ${collected[index]}`,
    );
  });
  assert.equal(pageCursors.length, 3, "two continuation pages and the last page");
  assert.ok(pageCursors[0] !== undefined);
  assert.ok(pageCursors[1] !== undefined);
  assert.equal(pageCursors[2], undefined);
});

test("search pagination uses the same stable ordering semantics", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });

  const first = await discovery.search({ query: "", limit: 1 });
  assert.equal(first.items.length, 1);
  const second = await discovery.search({
    query: "",
    limit: 1,
    cursor: first.nextCursor,
  });
  assert.equal(second.items.length, 1);
  assert.notEqual(itemKeys(first)[0], itemKeys(second)[0]);

  const firstAgain = await discovery.search({ query: "", limit: 1 });
  assert.deepEqual(itemKeys(first), itemKeys(firstAgain), "same query, same order");
});

test("cursors are bound to filters, access scope, catalog, and version", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const context: SkillDiscoveryContext = {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
  };
  const discovery = discoveryWith(fixture.registry, context);
  const first = await discovery.list({ limit: 1 });
  const firstCursor = first.nextCursor;
  assert.ok(firstCursor !== undefined, "first page has a cursor");

  await expectDiscoveryCode(
    () => discovery.list({ limit: 1, includeCandidates: true, cursor: firstCursor }),
    "invalid_input",
    "different includeCandidates filter",
  );
  await expectDiscoveryCode(
    () => discovery.list({ limit: 1, namespaces: ["other.game"], cursor: firstCursor }),
    "invalid_input",
    "different namespace filter",
  );
  await expectDiscoveryCode(
    () => discovery.search({ query: "", limit: 1, cursor: firstCursor }),
    "invalid_input",
    "cursor from list used for search",
  );
  await expectDiscoveryCode(
    () =>
      discoveryWith(fixture.registry, {
        registryContext: agentContext,
        actualGameVersion: { scheme: "fixture-build", value: "r1" },
      }).list({ limit: 1, cursor: firstCursor }),
    "invalid_input",
    "different trusted access context",
  );
  await expectDiscoveryCode(
    () =>
      discoveryWith(fixture.registry, {
        registryContext: readerContext,
        actualGameVersion: { scheme: "fixture-build", value: "r2" },
      }).list({ limit: 1, cursor: firstCursor }),
    "stale_cursor",
    "trusted game version changed",
  );

  const payload = decodeDiscoveryCursor(firstCursor, CURSOR_LIMIT);
  await expectDiscoveryCode(
    () =>
      discovery.list({
        limit: 1,
        cursor: encodeDiscoveryCursor({ ...payload, offset: 999 }),
      }),
    "stale_cursor",
    "offset no longer exists",
  );

  const tampered = encodeDiscoveryCursor({
    ...payload,
    catalogFingerprint: `sha256:${"a".repeat(64)}`,
  });
  await expectDiscoveryCode(
    () => discovery.list({ limit: 1, cursor: tampered }),
    "stale_cursor",
    "catalog fingerprint changed",
  );
});

test("catalog changes between pages make the cursor stale", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  const first = await discovery.list({ limit: 1 });
  const firstCursor = first.nextCursor;
  assert.ok(firstCursor !== undefined);

  const added = baseDefinition({
    skillId: "patch",
    description: "Patch a nearby structure.",
  });
  const hashed = withContentHash(added);
  const addedRef = {
    namespace: hashed.namespace,
    skillId: hashed.skillId,
    version: hashed.version,
    contentHash: hashed.contentHash,
  };
  await fixture.registry.registerBase(
    {
      definition: added,
      providerRegistrationRevision: "1",
      contract: { id: "fixture.patch.exec", version: "1" },
      implementation: {
        implementationId: "fixture.patch.impl",
        implementationVersion: "1",
        bindingKey: "binding:fixture.patch",
      },
      mutationId: "m-patch-register",
      expectedRevision: 0,
    },
    providerContext,
  );
  await fixture.registry.recordValidation(
    {
      ref: addedRef,
      validatorId: "validator-1",
      validatorVersion: "1",
      status: "passed",
      mutationId: "m-patch-validation",
      expectedRevision: 1,
    },
    providerContext,
  );
  await fixture.registry.publish(
    {
      target: { type: "base", ref: addedRef },
      mutationId: "m-patch-publish",
      expectedRevision: 2,
    },
    publisherContext,
  );

  await expectDiscoveryCode(
    () => discovery.list({ limit: 1, cursor: firstCursor }),
    "stale_cursor",
    "catalog changed between pages",
  );
});

test("limits are bounded and malformed inputs are rejected", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(
    fixture.registry,
    { registryContext: readerContext },
    { maxPageSize: 2 },
  );

  const bounded = await discovery.list({ limit: 100 });
  assert.equal(bounded.items.length, 2, "page size is clamped");
  assert.equal(bounded.truncated, true);

  await expectDiscoveryCode(
    () => discovery.list({ limit: 0 }),
    "invalid_input",
    "zero limit",
  );
  await expectDiscoveryCode(
    () => discovery.list({ limit: -1 }),
    "invalid_input",
    "negative limit",
  );
  await expectDiscoveryCode(
    () => discovery.list({ limit: 1.5 }),
    "invalid_input",
    "fractional limit",
  );
  await expectDiscoveryCode(
    () => discovery.list({ namespaces: ["fixture.game", 7 as unknown as string] }),
    "invalid_input",
    "non-string namespace",
  );
  await expectDiscoveryCode(
    () => discovery.list({ namespaces: [""] }),
    "invalid_input",
    "empty namespace",
  );
  await expectDiscoveryCode(
    () => discovery.list({ namespaces: "fixture.game" as unknown as string[] }),
    "invalid_input",
    "non-array namespaces",
  );
  await expectDiscoveryCode(
    () =>
      discovery.list({
        namespaces: Array.from({ length: 33 }, (_, index) => `ns${index}`),
      }),
    "invalid_input",
    "too many namespaces",
  );
  await expectDiscoveryCode(
    () => discovery.list({ namespaces: ["n".repeat(201)] }),
    "invalid_input",
    "oversized namespace",
  );
  await expectDiscoveryCode(
    () => discovery.list({ kind: "guide" as unknown as "base" }),
    "invalid_input",
    "unsupported kind",
  );
  await expectDiscoveryCode(
    () => discovery.list({ includeCandidates: "yes" as unknown as boolean }),
    "invalid_input",
    "non-boolean visibility",
  );
  await expectDiscoveryCode(
    () => discovery.search({ query: 42 as unknown as string }),
    "invalid_input",
    "non-string query",
  );
  await expectDiscoveryCode(
    () => discovery.search({ query: "x".repeat(2_001) }),
    "invalid_input",
    "oversized query",
  );
  await expectDiscoveryCode(
    () => discovery.list({ cursor: "not-a-discovery-cursor" }),
    "invalid_input",
    "wrong cursor prefix",
  );
  await expectDiscoveryCode(
    () => discovery.list({ cursor: 5 as unknown as string }),
    "invalid_input",
    "non-string cursor",
  );
  await expectDiscoveryCode(
    () => discovery.list({ cursor: "" }),
    "invalid_input",
    "empty cursor",
  );
  await expectDiscoveryCode(
    () => discovery.list({ cursor: "sdcur_bm90LWpzb24" }),
    "invalid_input",
    "invalid cursor JSON",
  );
  await expectDiscoveryCode(
    () => discovery.list({ cursor: "sdcur_" + "x".repeat(20_000) }),
    "invalid_input",
    "oversized cursor",
  );
  await expectDiscoveryCode(
    () =>
      discovery.search({
        query: "harvest",
        includeCandidate: true,
      } as never),
    "invalid_input",
    "unknown search input key",
  );
  await expectDiscoveryCode(
    () => discovery.list({ query: "harvest" } as never),
    "invalid_input",
    "query is not a list filter",
  );
  await expectDiscoveryCode(
    () => discovery.list(undefined as unknown as SkillDiscoveryListInput),
    "invalid_input",
    "missing input",
  );
});

test("namespace filters survive a cursor continuation unchanged", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
  });
  const first = await discovery.list({
    limit: 1,
    namespaces: ["fixture.game"],
  });
  assert.ok(first.nextCursor !== undefined);
  const second = await discovery.list({
    limit: 1,
    namespaces: ["fixture.game"],
    cursor: first.nextCursor,
  });
  assert.equal(second.items.length, 1);
  assert.notEqual(itemKeys(first)[0], itemKeys(second)[0]);
});

test("cursors that exceed the configured bound are withheld", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(
    fixture.registry,
    { registryContext: readerContext },
    { maxCursorChars: 10 },
  );
  const page = await discovery.list({ limit: 1 });
  assert.equal(page.nextCursor, undefined);
  assert.equal(page.truncated, true);
});

test("cursor decoding enforces the configured byte bound", () => {
  assert.throws(
    () => decodeDiscoveryCursor("sdcur_abcd", 2),
    (error: unknown) =>
      error instanceof SkillDiscoveryError && error.code === "invalid_input",
  );
});

test("cursor payloads reject unsupported versions and shapes", () => {
  const valid = {
    v: 2,
    kind: "list",
    filters: {
      query: "",
      namespaces: [],
      skillKind: null,
      includeCandidates: false,
      includeInactive: false,
      compatibility: "compatible_or_unknown",
    },
    accessDigest: `sha256:${"1".repeat(64)}`,
    versionDigest: `sha256:${"2".repeat(64)}`,
    catalogFingerprint: `sha256:${"3".repeat(64)}`,
    sortVersion: 1,
    offset: 0,
  } as const;
  const encodeRaw = (value: unknown): string =>
    `sdcur_${Buffer.from(JSON.stringify(value), "utf8").toString("base64url")}`;

  const cases: Array<[string, unknown]> = [
    ["not an object", []],
    ["unsupported version", { ...valid, v: 3 }],
    ["unsupported kind", { ...valid, kind: "read" }],
    ["bad access digest", { ...valid, accessDigest: "nope" }],
    ["bad version digest", { ...valid, versionDigest: "nope" }],
    ["bad fingerprint", { ...valid, catalogFingerprint: "nope" }],
    ["unsupported sort", { ...valid, sortVersion: 2 }],
    ["bad offset", { ...valid, offset: -1 }],
    ["non-integer offset", { ...valid, offset: 1.5 }],
    ["unknown top-level key", { ...valid, extra: true }],
    ["unknown filter key", { ...valid, filters: { ...valid.filters, extra: true } }],
    ["non-object filters", { ...valid, filters: [] }],
    [
      "bad filters",
      {
        ...valid,
        filters: { ...valid.filters, query: 3 },
      },
    ],
    [
      "bad namespaces",
      {
        ...valid,
        filters: { ...valid.filters, namespaces: [1] },
      },
    ],
    [
      "bad skill kind",
      {
        ...valid,
        filters: { ...valid.filters, skillKind: "guide" },
      },
    ],
    [
      "bad booleans",
      {
        ...valid,
        filters: { ...valid.filters, includeCandidates: "yes" },
      },
    ],
    [
      "bad compatibility mode",
      {
        ...valid,
        filters: { ...valid.filters, compatibility: "strict" },
      },
    ],
  ];

  for (const [label, value] of cases) {
    assert.throws(
      () => decodeDiscoveryCursor(encodeRaw(value), CURSOR_LIMIT),
      (error: unknown) =>
        error instanceof SkillDiscoveryError &&
        error.code === "invalid_input",
      label,
    );
  }
});
