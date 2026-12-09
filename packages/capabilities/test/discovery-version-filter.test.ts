import assert from "node:assert/strict";
import { test } from "node:test";

import type { GameVersion } from "@ludensagent/capabilities/contracts";
import type { SkillCompatibilityMode } from "@ludensagent/capabilities/discovery";

import {
  createDiscoveryFixture,
  discoveryWith,
  expectDiscoveryCode,
  readerContext,
} from "./discovery-helpers.ts";

function names(items: readonly { ref: { namespace: string; skillId: string } }[]): string[] {
  return items.map((item) => `${item.ref.namespace}/${item.ref.skillId}`);
}

interface Row {
  readonly label: string;
  readonly actual?: GameVersion;
  readonly mode?: SkillCompatibilityMode;
  readonly expected: readonly string[];
}

test("compatibility modes filter by the trusted actual game version", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());

  const allVisible = [
    "fixture.game/harvest",
    "fixture.game/move",
    "other.game/farm",
  ];
  const rows: readonly Row[] = [
    {
      label: "r1 default keeps all compatible candidates",
      actual: { scheme: "fixture-build", value: "r1" },
      expected: allVisible,
    },
    {
      label: "r2 default keeps the one_of match and drops exact mismatches",
      actual: { scheme: "fixture-build", value: "r2" },
      expected: ["fixture.game/harvest"],
    },
    {
      label: "r2 compatible_only keeps only the one_of match",
      actual: { scheme: "fixture-build", value: "r2" },
      mode: "compatible_only",
      expected: ["fixture.game/harvest"],
    },
    {
      label: "r2 all exposes incompatible candidates for diagnosis",
      actual: { scheme: "fixture-build", value: "r2" },
      mode: "all",
      expected: allVisible,
    },
    {
      label: "r9 default drops every incompatible candidate",
      actual: { scheme: "fixture-build", value: "r9" },
      expected: [],
    },
    {
      label: "r9 compatible_only drops every incompatible candidate",
      actual: { scheme: "fixture-build", value: "r9" },
      mode: "compatible_only",
      expected: [],
    },
    {
      label: "r9 all exposes every incompatible candidate",
      actual: { scheme: "fixture-build", value: "r9" },
      mode: "all",
      expected: allVisible,
    },
    {
      label: "missing actual keeps unknown candidates by default",
      expected: allVisible,
    },
    {
      label: "missing actual is unknown, never compatible",
      mode: "compatible_only",
      expected: [],
    },
    {
      label: "missing actual with all keeps unknown candidates",
      mode: "all",
      expected: allVisible,
    },
    {
      label: "scheme mismatch is unknown and retained by default",
      actual: { scheme: "other-scheme", value: "r1" },
      expected: allVisible,
    },
    {
      label: "scheme mismatch is not compatible",
      actual: { scheme: "other-scheme", value: "r1" },
      mode: "compatible_only",
      expected: [],
    },
    {
      label: "explicit compatible_or_unknown matches the default",
      actual: { scheme: "fixture-build", value: "r2" },
      mode: "compatible_or_unknown",
      expected: ["fixture.game/harvest"],
    },
  ];

  for (const row of rows) {
    const discovery = discoveryWith(fixture.registry, {
      registryContext: readerContext,
      ...(row.actual === undefined ? {} : { actualGameVersion: row.actual }),
    });
    const page = await discovery.list({
      ...(row.mode === undefined ? {} : { compatibility: row.mode }),
    });
    assert.deepEqual(names(page.items), row.expected, row.label);
    assert.equal(page.completeness, "complete", `${row.label}: completeness`);
    assert.equal(page.truncated, false, `${row.label}: truncated`);
  }

  const unknownPage = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
  }).list({ compatibility: "all" });
  assert.ok(
    unknownPage.items.every(
      (item) =>
        item.compatibility.status === "unknown" &&
        item.compatibility.reason === "actual_version_unavailable",
    ),
    "missing actual version is unknown, not compatible",
  );

  const incompatiblePage = await discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r2" },
  }).list({ compatibility: "all" });
  assert.deepEqual(
    incompatiblePage.items.map((item) => item.compatibility.status),
    ["compatible", "incompatible", "incompatible"],
  );
});

test("compatibility filtering composes with search, kind, namespace, and pagination", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const r2 = discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r2" },
  });
  const r1 = discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
  });

  assert.deepEqual(names((await r2.search({ query: "move" })).items), []);
  assert.deepEqual(
    names((await r2.search({ query: "move", compatibility: "all" })).items),
    ["fixture.game/move"],
  );
  assert.deepEqual(names((await r2.search({ query: "harvest" })).items), [
    "fixture.game/harvest",
  ]);
  assert.deepEqual(names((await r2.list({ kind: "base" })).items), []);
  assert.deepEqual(
    names((await r2.list({ kind: "base", compatibility: "all" })).items),
    ["fixture.game/move", "other.game/farm"],
  );
  assert.deepEqual(
    names((await r2.list({ namespaces: ["other.game"] })).items),
    [],
  );
  assert.deepEqual(
    names(
      (await r2.list({
        namespaces: ["other.game"],
        compatibility: "all",
      })).items,
    ),
    ["other.game/farm"],
  );

  const first = await r1.list({ limit: 1 });
  assert.ok(first.nextCursor !== undefined, "r1 page has a cursor");
  await expectDiscoveryCode(
    () =>
      r1.list({
        limit: 1,
        compatibility: "all",
        cursor: first.nextCursor,
      }),
    "invalid_input",
    "compatibility mode is bound to the cursor",
  );
  await expectDiscoveryCode(
    () => r2.list({ limit: 1, cursor: first.nextCursor }),
    "stale_cursor",
    "trusted version change invalidates the cursor",
  );
});

test("invalid compatibility input and model-supplied versions are rejected", async (t) => {
  const fixture = await createDiscoveryFixture();
  t.after(() => fixture.registry.close());
  const discovery = discoveryWith(fixture.registry, {
    registryContext: readerContext,
    actualGameVersion: { scheme: "fixture-build", value: "r1" },
  });

  await expectDiscoveryCode(
    () => discovery.list({ compatibility: "strict" as never }),
    "invalid_input",
    "unsupported compatibility mode",
  );
  await expectDiscoveryCode(
    () =>
      discovery.list({
        compatibility: 3 as never,
      }),
    "invalid_input",
    "non-string compatibility mode",
  );
  await expectDiscoveryCode(
    () =>
      discovery.search({
        query: "",
        actualGameVersion: { scheme: "fixture-build", value: "r9" },
      } as never),
    "invalid_input",
    "the model cannot supply the actual game version",
  );

  const page = await discovery.list({ limit: 1 });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.ref.skillId, "harvest");
  assert.equal(page.items[0]?.compatibility.status, "compatible");
});
