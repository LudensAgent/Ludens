import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BLUEPRINT_TOOL_NAMES,
  DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES,
  MAX_SPATIAL_BLUEPRINTS,
  aggregatePlacedBlueprintMaterials,
  auditBlueprintIntegrity,
  buildBlueprintMetadata,
  compileBlueprintCultivationRules,
  compileBlueprintEquivalentMaterialRules,
  compileBlueprintEquivalentMaterials,
  compileBlueprintInPlaceTransformations,
  compileBlueprintSubgradeMaterialRules,
  createBlueprintTools,
  createInMemorySpatialBlueprintStore,
  formatActiveBlueprintsTail,
  isFacilityApronEligible,
  matchesBlueprintSpaceEvidence,
  parseSpatialBlueprintRecord,
  reconcileBlueprintData,
  reconcileBlueprintInitialProgress,
  summarizeAnchorApronTerrain,
  summarizeBlueprintCultivation,
  summarizeFacilityApronTerrain,
  summarizeObservedSiteForDesign,
  withBlueprintProgress,
  type BlueprintCultivationRules,
  type BlueprintEquivalentMaterialGroup,
  type BlueprintInPlaceTransformation,
  type SpatialBlueprintProgress,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintRecord,
} from "@ludensagent/core/extensions/blueprint-tools.ts";
import type { ToolCallContext, ToolHandlerResult } from "@ludensagent/core/tools/types.ts";
import { createToolDispatcher, createToolRegistry } from "@ludensagent/core/tools";
import { toolCall } from "../tools/helpers.ts";

const CTX: ToolCallContext = {
  sessionId: "ses_bp" as ToolCallContext["sessionId"],
  turnId: "turn_1" as ToolCallContext["turnId"],
  runId: "run_1" as ToolCallContext["runId"],
  toolCallId: "call_1",
  signal: new AbortController().signal,
};

describe("blueprint cultivation", () => {
  const rules = {
    substrateLabels: ["bed"],
    crops: [
      { crop: "grain", property: "stage", matureValue: 3, plantWith: "kernel" },
      { crop: "shoot", property: "ripe", matureValue: true, plantWith: "bud" },
      { crop: "herb", plantWith: "kernel" },
      { crop: "__proto__", property: "stage", matureValue: "ready" },
    ],
  };

  it("preserves declared planting items in crop order and rejects invalid labels", () => {
    const compiled = compileBlueprintCultivationRules(rules)!;
    assert.deepEqual([...compiled.crops.values()], rules.crops);
    assert.deepEqual(compiled.plantableItems, ["kernel", "bud"]);
    assert.ok(Object.isFrozen(compiled.plantableItems));

    for (const [label, plantWith] of [
      ["blank", ""], ["reserved", "empty"], ["leading space", " bud"],
      ["trailing space", "bud "], ["non-string", 1],
    ] as const) {
      const input = { ...rules, crops: [rules.crops[0]!, { crop: "sprig", plantWith }] };
      assert.throws(() => compileBlueprintCultivationRules(input as BlueprintCultivationRules), {
        name: "BlueprintInputError",
        message: 'cultivationRules.crops[1].plantWith must be a non-empty trimmed label other than "empty"',
      }, label);
    }
  });

  it("fails closed on malformed cultivation rules", () => {
    for (const [name, invalid] of [
      ["not an object", null],
      ["not a substrate array", { substrateLabels: "bed" }],
      ["no substrates", { substrateLabels: [] }],
      ["duplicate substrates", { substrateLabels: ["bed", "bed"] }],
      ["empty substrate", { substrateLabels: ["empty"] }],
      ["untrimmed substrate", { substrateLabels: [" bed"] }],
      ["non-string substrate", { substrateLabels: [1] }],
      ["not a crop array", { crops: null }],
      ["non-object crop rule", { crops: [null] }],
      ["duplicate crops", { crops: [{ crop: "herb" }, { crop: "herb" }] }],
      ["blank crop", { crops: [{ crop: "" }] }],
      ["empty crop", { crops: [{ crop: "empty" }] }],
      ["untrimmed crop", { crops: [{ crop: " grain" }] }],
      ["value without property", { crops: [{ crop: "grain", matureValue: 3 }] }],
      ["property without value", { crops: [{ crop: "grain", property: "stage" }] }],
      ["invalid property", { crops: [{ crop: "grain", property: 3, matureValue: 3 }] }],
      ["blank property", { crops: [{ crop: "grain", property: "", matureValue: 3 }] }],
      ["untrimmed property", { crops: [{ crop: "grain", property: "stage ", matureValue: 3 }] }],
      ["nonfinite mature value", { crops: [{ crop: "grain", property: "stage", matureValue: Infinity }] }],
      ["blank mature value", { crops: [{ crop: "grain", property: "stage", matureValue: "" }] }],
      ["untrimmed mature value", { crops: [{ crop: "grain", property: "stage", matureValue: " 3" }] }],
    ] as const) {
      const input = invalid === null ? invalid : { ...rules, ...invalid };
      assert.throws(() => compileBlueprintCultivationRules(input as BlueprintCultivationRules), /cultivationRules/, name);
    }
    assert.equal(compileBlueprintCultivationRules(), undefined);
    assert.deepEqual(compileBlueprintCultivationRules({ substrateLabels: ["bed"], crops: [] })?.plantableItems, []);
  });

  it("counts only observed plot states and reports a sub-threshold breach", () => {
    const cases: readonly (Pick<SpatialBlueprintObservedCell, "actual"> &
      Partial<SpatialBlueprintObservedCell> | undefined)[] = [
      { actual: null, empty: true },
      { actual: "empty" },
      { actual: "grain", properties: { stage: 3 } },
      { actual: "grain", properties: { stage: "3" } },
      { actual: "shoot", properties: { ripe: true } },
      { actual: "herb" },
      { actual: "__proto__", properties: { stage: "ready" } },
      { actual: "grain", properties: { stage: 2 } },
      { actual: "grain" },
      { actual: "grain", properties: { unrelated: 3 } },
      { actual: "empty", status: "occluded" },
      { actual: "cover" },
      undefined,
      { actual: "empty" },
      { actual: "empty" },
      { actual: "empty" },
    ];
    const cells = Array.from({ length: 195 }, (_, i) => ({
      x: i % 15, y: 0, z: Math.floor(i / 15), expect: i < cases.length ? "bed" : "post",
    }));
    const record = parseSpatialBlueprintRecord({
      blueprintId: "plot", revision: 1, title: "Plot", status: "completed", updatedAt: 1, cells,
    });
    const observations = cells.flatMap(({ x, y, z, expect }, i): SpatialBlueprintObservedCell[] => {
      const above = cases[i];
      return [
        { x, y, z, status: i === 14 ? "stale" : "observed",
          actual: i === 13 ? "loam" : i === 15 ? null : i === 194 ? "empty" : expect, empty: i === 194 },
        ...(above === undefined ? [] : [{ x, y: y + 1, z, status: "observed", empty: false, ...above }]),
      ];
    });
    const options = {
      cultivationRules: compileBlueprintCultivationRules(rules),
      equivalentPlaceWithByTarget: new Map([["post", "upright"]]),
    };
    const summary = summarizeBlueprintCultivation(record, observations, options);
    assert.deepEqual(summary, {
      substrateTotal: 16, observedSubstrateCount: 13,
      bareCount: 2, bareCoords: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }], bareSubstrateLabel: "bed", plantableItems: ["kernel", "bud"],
      matureCount: 5, matureByCrop: { grain: 2, shoot: 1, herb: 1, ["__proto__"]: 1 },
      growingCount: 1, unverifiedStageCount: 2,
      minorMissingCount: 1, minorMissingCells: [{ x: 14, y: 0, z: 12, expect: "upright" }],
    });
    assert.deepEqual(summarizeBlueprintCultivation(record, observations, {
      ...options, audit: auditBlueprintIntegrity(record, observations, options),
      get nonSupportingLabels(): undefined { return assert.fail("integrity was evaluated twice"); },
    }), summary);
    assert.partialDeepStrictEqual(summarizeBlueprintCultivation(record, observations), {
      substrateTotal: 0, plantableItems: [], minorMissingCount: 1, minorMissingCells: [{ x: 14, y: 0, z: 12, expect: "post" }],
    });
    for (const [label, readings, expected] of [
      ["observed bare substrate", observations, ["kernel", "bud"]],
      ["unobserved crop layer", observations.filter(({ y }) => y === 0), []],
    ] as const) {
      const { plantableItems } = summarizeBlueprintCultivation(record, readings, options);
      assert.deepEqual(plantableItems, expected, label);
      assert.ok(Object.isFrozen(plantableItems), label);
    }
    const degraded = observations.map((cell) => cell.z === 12 ? { ...cell, actual: "empty", empty: true } : cell);
    assert.partialDeepStrictEqual(summarizeBlueprintCultivation(record, degraded, options), {
      minorMissingCount: 0, minorMissingCells: [],
    });
    const bare = observations.map((cell) => cell.y === 1 ? { ...cell, status: "observed", actual: "empty" } : cell);
    const strip = parseSpatialBlueprintRecord({
      ...record, cells: cells.map((cell) => ({ ...cell, expect: "bed" })),
    });
    const fullStrip = cells.flatMap(({ x, y, z }) => [
      { x, y, z, status: "observed", actual: "bed", empty: false },
      { x, y: y + 1, z, status: "observed", actual: "empty", empty: true },
    ]);
    assert.equal(summarizeBlueprintCultivation(record, bare, options).bareCount, 12);
    const bounded = summarizeBlueprintCultivation(strip, fullStrip, options);
    assert.equal(bounded.bareCount, 195);
    assert.equal(bounded.bareCoords.length, 32);
  });

  it("excludes harvest and rotation from structural damage while retaining the plot infrastructure", () => {
    const crop = { x: 0, y: 1, z: 0, expect: "grain" };
    const substrate = { x: 0, y: 0, z: 0, expect: "seedbed" };
    const fluid = { x: 1, y: 0, z: 0, expect: "liquid" };
    const panel = { x: 2, y: 0, z: 0, expect: "panel" };
    const record = parseSpatialBlueprintRecord({
      blueprintId: "plot", revision: 1, title: "Plot", status: "completed", updatedAt: 1,
      cells: [crop, substrate, fluid, panel],
    });
    const options = {
      cultivationRules: compileBlueprintCultivationRules({ ...rules, substrateLabels: ["seedbed"] }),
      inPlaceTransformations: compileBlueprintInPlaceTransformations([{ from: ["loam"], to: "seedbed" }]),
      fluidLabels: new Set(["liquid"]),
    };
    for (const [label, target, actual, breaches, status] of [
      ["harvest", crop, "empty", 0, undefined],
      ["rotation", crop, "shoot", 0, undefined],
      ["reverted substrate", substrate, "loam", 1, "in_progress"],
      ["lost fluid", fluid, "empty", 1, "in_progress"],
      ["missing panel", panel, "empty", 1, "in_progress"],
    ] as const) {
      const observed = [{ ...target, status: "observed", actual, empty: actual === "empty" }];
      const audit = auditBlueprintIntegrity(record, observed, options);
      assert.equal(audit.breachedSolidCount, breaches, label);
      assert.equal(audit.baselineSolidCount, 3, label);
      assert.equal(audit.degraded, status !== undefined, label);
      assert.equal(audit.progress?.status, status, label);
    }
  });

  it("preserves completion after harvest only for configured crop targets", async () => {
    const blueprintId = "plot";
    const cells = [
      { x: 0, y: 0, z: 0, expect: "seedbed" },
      { x: 0, y: 1, z: 0, expect: "grain" },
    ];
    for (const [label, cultivationRules, status] of [
      ["declared crop", { ...rules, substrateLabels: ["seedbed"] }, "completed"],
      ["no domain rules", undefined, "in_progress"],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      const [plan] = createBlueprintTools({ store, cultivationRules });
      const observed = cells.map((cell) => ({ ...cell, actual: cell.expect }));
      parseBody(await plan!.handler({ operation: "define", blueprintId, title: "Plot", cells, observed }, CTX));
      assert.equal((await store.get(blueprintId))?.status, "completed", label);
      const result = parseBody<{ status: string }>(await plan!.handler({
        operation: "reconcile", blueprintId, observed: [{ ...cells[1], actual: "empty" }],
      }, CTX));
      assert.equal(result.status, status, label);
      assert.equal((await store.get(blueprintId))?.status, status, label);
    }
  });

  it("reports a bounded sample of minor clearance defects until patrol reopens the facility", () => {
    const cells = Array.from({ length: 60 }, (_, x) => ({ x, y: 0, z: 0, expect: "empty" }));
    const record = parseSpatialBlueprintRecord({ blueprintId: "court", title: "Court", revision: 1, status: "completed", updatedAt: 1, cells });
    for (const [blocked, expected] of [[0, undefined], [6, 6], [8, undefined]] as const) {
      const observed = cells.slice(0, blocked).map((cell) => ({ ...cell, status: "observed", empty: false, actual: "rubble" }));
      const summary = summarizeBlueprintCultivation(record, observed);
      assert.equal(summary.minorObstructedCount, expected, String(blocked));
      assert.deepEqual(summary.minorObstructedCells, expected === undefined ? undefined :
        [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, actual: "rubble" })), String(blocked));
    }
  });

  it("accepts scalar state properties on explicit observations", () => {
    const cell = { x: 0, y: 0, z: 0, expect: "bed" };
    const record = parseSpatialBlueprintRecord({
      blueprintId: "plot", revision: 1, title: "Plot", status: "planned", updatedAt: 1, cells: [cell],
    });
    const observed = { ...cell, actual: "bed", properties: { stage: 3, damp: true, texture: "fine" } };
    for (const args of [
      { observed: [observed] },
      { observedRegion: { min: cell, max: cell, solidCells: [observed] } },
    ]) {
      assert.partialDeepStrictEqual(reconcileBlueprintData(record, args), {
        counts: { matched: 1, missing: 0 },
      });
    }
    for (const [properties, error] of [
      [[], /properties must be an object/],
      [{ stage: { value: 3 } }, /properties.stage must be a string, finite number, or boolean/],
    ] as const) {
      assert.throws(() => reconcileBlueprintData(record, { observed: [{ ...observed, properties }] }), error);
    }
  });
});

function toolWithClock(now = 1_000) {
  let tick = now;
  const store = createInMemorySpatialBlueprintStore();
  const [tool] = createBlueprintTools({
    store,
    sessionId: "ses_bp",
    clock: () => {
      tick += 10;
      return tick;
    },
  });
  return { tool: tool!, store };
}

function parseBody<T>(result: ToolHandlerResult): T {
  assert.equal(
    result.status,
    "completed",
    `expected completed, got ${result.status}: ${result.content}`
  );
  return JSON.parse(result.content) as T;
}

describe("subgrade material rules", () => {
  it("validates distinct solid labels and compiles ordered placeable alternatives", () => {
    const transforms = compileBlueprintInPlaceTransformations([{ from: ["fill"], to: "finished" }]);
    const { equivalentPlaceWithByTarget } = compileBlueprintEquivalentMaterialRules(
      [{ members: ["crust", "fill"], placeWith: "fill" }], transforms,
    );
    for (const [name, group] of [
      ["null group", null], ["missing members", {}], ["one member", { members: ["fill"] }],
      ["duplicates", { members: ["fill", "fill"] }],
      ["non-string", { members: ["fill", 2] }], ["untrimmed", { members: ["fill", " grit"] }],
      ["empty", { members: ["fill", "empty"] }], ["blank", { members: ["fill", ""] }],
      ["transformation target", { members: ["fill", "finished"] }],
      ["foreign default", { members: ["fill", "grit"], placeWith: "other" }],
    ] as const) {
      assert.throws(() => compileBlueprintSubgradeMaterialRules(
        group as BlueprintEquivalentMaterialGroup, transforms,
      ), /subgradeMaterialGroup/, name);
    }
    assert.deepEqual(compileBlueprintSubgradeMaterialRules({
      members: ["crust", "fill", "grit", "loam", "sand", "silt", "rubble", "pebbles", "clay", "ash"],
      placeWith: "crust",
    }, transforms, equivalentPlaceWithByTarget)?.acceptedPlaceableMaterials,
    ["fill", "grit", "loam", "sand", "silt", "rubble", "pebbles", "clay"]);
  });

  it("rejects invalid roles in definitions and stored records", async () => {
    const { tool } = toolWithClock();
    for (const [expect, role] of [["fill", "foundation"], ["fill", null], ["empty", "subgrade"]] as const) {
      const cells = [{ x: 0, y: 0, z: 0, expect, role }];
      const input = { blueprintId: "footing", title: "Footing", cells };
      const result = await tool.handler({ operation: "define", ...input }, CTX);
      assert.equal(result.metadata?.errorCode, "invalid_arguments", JSON.stringify(cells));
      assert.throws(() => parseSpatialBlueprintRecord({ ...input, revision: 1, updatedAt: 1 }),
        { name: "BlueprintInputError", message: /role/ });
    }
  });

  it("places and reconciles subgrade with alternatives while structural cells stay strict", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const group = { members: ["crust", "fill", "grit", "loam"], placeWith: "fill" };
    const equivalentMaterialGroups = [{ members: ["crust", "fill"], placeWith: "fill" }];
    const [plan] = createBlueprintTools({ store, subgradeMaterialGroup: group, equivalentMaterialGroups });
    const call = async <T>(operation: string, args: Record<string, unknown>) =>
      parseBody<T>(await plan!.handler({ operation, blueprintId: "steps", ...args }, CTX));
    await call("define", { title: "Steps", cells: [
      { x: 0, y: 1, z: 0, expect: "loam", role: "subgrade" },
      { x: 1, y: 1, z: 0, expect: "crust" },
    ] });
    for (const [actual, matched, misplaced, action] of [
      ["grit", 1, 1, undefined], ["empty", 0, 1, "place_or_set"], ["panel", 0, 2, "clear"],
    ] as const) {
      const observed = [
        { x: 0, y: 0, z: 0, actual: "footing" },
        { x: 0, y: 1, z: 0, actual }, { x: 1, y: 1, z: 0, actual: "grit" },
      ];
      const report = await call<ReturnType<typeof reconcileBlueprintData>>("reconcile", { observed });
      assert.partialDeepStrictEqual(report, { counts: { matched, misplaced },
        misplaced: [{ x: action === "clear" ? 0 : 1 }] }, actual);
      const batchObserved = actual === "empty"
        ? [{ x: 0, y: 0, z: 0, actual: "footing" }, { x: 0, y: 1, z: 0, actual }, { x: 1, y: 1, z: 0, actual: "fill" }]
        : observed;
      const { batch } = await call<{ batch: Array<Record<string, unknown>> }>("next_batch", { observed: batchObserved });
      const step = batch.find(({ x }) => x === 0);
      if (action === undefined) assert.equal(step, undefined, actual);
      else assert.partialDeepStrictEqual(step, { expect: "loam", role: "subgrade", action,
        acceptedMaterials: ["loam", "fill", "grit"] }, actual);
      assert.equal(batch.find(({ x }) => x === 1)?.role, undefined, actual);
    }
    const record = await store.get("steps");
    assert.deepEqual(record?.countsByExpect, { loam: 1, fill: 1 });
    const evidence = [{ x: 0, y: 1, z: 0, actual: "grit", status: "observed", empty: false }];
    assert.ok(record);
    assert.equal(matchesBlueprintSpaceEvidence(record, evidence, { subgradeMaterials: new Set(group.members) }), true);
    assert.equal(matchesBlueprintSpaceEvidence(record, [{ ...evidence[0]!, x: 1 }],
      { subgradeMaterials: new Set(group.members) }), false);
  });

  it("reports canonical material labels for legacy reconcile and patrol", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const equivalentMaterialGroups = [{ members: ["crust", "fill"], placeWith: "fill" }];
    const [plan] = createBlueprintTools({ store, equivalentMaterialGroups });
    const record = parseSpatialBlueprintRecord({
      blueprintId: "legacy", title: "Legacy", status: "completed", revision: 1, updatedAt: 1,
      cells: [{ x: 0, y: 1, z: 0, expect: "crust", role: "subgrade" }],
    });
    await store.save(record);
    const rules = compileBlueprintEquivalentMaterialRules(equivalentMaterialGroups);
    const subgradeMaterials = new Set(["fill", "grit"]);
    const alternative = { x: 0, y: 1, z: 0, status: "observed", actual: "grit", empty: false };
    assert.deepEqual(reconcileBlueprintData(record, {}, [alternative], undefined, undefined, undefined,
      rules.equivalentMaterials, subgradeMaterials, rules.equivalentPlaceWithByTarget).materialProgress,
    { fill: { total: 1, matched: 1, remaining: 0 } });
    for (const [actual, field] of [["empty", "missing"], ["panel", "misplaced"]] as const) {
      const observed = [{ x: 0, y: 1, z: 0, status: "observed", actual, empty: actual === "empty" }];
      const report = parseBody<ReturnType<typeof reconcileBlueprintData>>(await plan!.handler({
        operation: "reconcile", blueprintId: "legacy", observed,
      }, CTX));
      assert.partialDeepStrictEqual(report, { [field]: [{ expect: "fill" }],
        materialProgress: { fill: { total: 1, matched: 0, remaining: 1 } } }, actual);
      const audit = auditBlueprintIntegrity(record, observed, { ...rules, subgradeMaterials });
      assert.deepEqual(audit.missingByMaterial, actual === "empty" ? { fill: 1 } : {}, actual);
    }
  });

  it("excludes buried unobserved subgrade from materialProgress and completion blockers without fabricating matches", async (t) => {
    const group = { members: ["fill", "grit", "stone"], placeWith: "fill" };
    const buriedCases = [
      {
        label: "buried under observed solid floor",
        cells: [
          { x: 0, y: 0, z: 0, expect: "stone", role: "subgrade" as const },
          { x: 1, y: 0, z: 0, expect: "stone", role: "subgrade" as const },
          { x: 0, y: 1, z: 0, expect: "plank" },
          { x: 1, y: 1, z: 0, expect: "plank" },
        ],
        observed: [
          { x: 0, y: 1, z: 0, actual: "plank" },
          { x: 1, y: 1, z: 0, actual: "plank" },
        ],
        expectedMaterials: { plank: { total: 2, matched: 2, remaining: 0 } },
        expectedCanComplete: true,
        expectedSubgradeStatus: undefined,
      },
      {
        label: "buried under observed solid terrain before floor replacement",
        cells: [
          { x: 0, y: 0, z: 0, expect: "stone", role: "subgrade" as const },
          { x: 0, y: 1, z: 0, expect: "plank" },
        ],
        observed: [{ x: 0, y: 1, z: 0, actual: "fill" }],
        expectedMaterials: { plank: { total: 1, matched: 0, remaining: 1 } },
        expectedCanComplete: false,
        expectedSubgradeStatus: undefined,
      },
      {
        label: "planned excavation above subgrade stays tracked",
        cells: [
          { x: 0, y: 0, z: 0, expect: "stone", role: "subgrade" as const },
          { x: 0, y: 1, z: 0, expect: "empty" },
        ],
        observed: [{ x: 0, y: 1, z: 0, actual: "fill" }],
        expectedMaterials: { stone: { total: 1, matched: 0, remaining: 1 } },
        expectedCanComplete: false,
        expectedSubgradeStatus: undefined,
      },
      {
        label: "observed cavity in subgrade stays tracked as missing",
        cells: [
          { x: 0, y: 0, z: 0, expect: "stone", role: "subgrade" as const },
          { x: 0, y: 1, z: 0, expect: "plank" },
        ],
        observed: [
          { x: 0, y: 0, z: 0, actual: "empty" },
          { x: 0, y: 1, z: 0, actual: "plank" },
        ],
        expectedMaterials: {
          stone: { total: 1, matched: 0, remaining: 1 },
          plank: { total: 1, matched: 1, remaining: 0 },
        },
        expectedCanComplete: false,
        expectedSubgradeStatus: "missing",
      },
      {
        label: "structural unobserved cell beneath solid stays tracked",
        cells: [
          { x: 0, y: 0, z: 0, expect: "stone" },
          { x: 0, y: 1, z: 0, expect: "plank" },
        ],
        observed: [{ x: 0, y: 1, z: 0, actual: "plank" }],
        expectedMaterials: {
          stone: { total: 1, matched: 0, remaining: 1 },
          plank: { total: 1, matched: 1, remaining: 0 },
        },
        expectedCanComplete: false,
        expectedSubgradeStatus: undefined,
      },
    ] as const;

    for (const tc of buriedCases) {
      await t.test(tc.label, async () => {
        const store = createInMemorySpatialBlueprintStore();
        const [plan] = createBlueprintTools({ store, subgradeMaterialGroup: group });
        parseBody(await plan!.handler({
          operation: "define", blueprintId: "subgrade-buried", title: tc.label, cells: tc.cells,
        }, CTX));
        const report = parseBody<ReturnType<typeof reconcileBlueprintData>>(await plan!.handler({
          operation: "reconcile", blueprintId: "subgrade-buried", observed: tc.observed,
        }, CTX));
        assert.deepEqual(report.materialProgress, tc.expectedMaterials);
        assert.equal(report.canComplete, tc.expectedCanComplete);
        const progress = await store.getProgress?.("subgrade-buried");
        assert.equal(progress?.observedCellStatuses?.["0,0,0"], tc.expectedSubgradeStatus);
      });
    }
  });
});

describe("facility apron terrain and planning", () => {
  const record = parseSpatialBlueprintRecord({
    blueprintId: "facility", revision: 1, title: "Facility", status: "completed", updatedAt: 1,
    spaceId: "space-a",
    cells: Array.from({ length: 25 }, (_, i) => ({ x: i % 5, y: 0, z: Math.floor(i / 5), expect: "support" })),
  });
  const observed = (x: number, y: number, z: number, actual: string): SpatialBlueprintObservedCell =>
    ({ x, y, z, status: "observed", actual, empty: actual === "empty" });

  it("includes compact completed frames and deduplicates nearby point anchors in the same space", () => {
    const frame = parseSpatialBlueprintRecord({
      blueprintId: "frame", title: "4 by 5 frame", revision: 1, updatedAt: 1,
      status: "completed", spaceId: "space-a",
      cells: Array.from({ length: 20 }, (_, i) => ({ x: 2 + i % 4, y: Math.floor(i / 4), z: 0, expect: "frame" }))
        .filter(({ x, y }) => x === 2 || x === 5 || y === 0 || y === 4),
    });
    assert.equal(frame.solidCount, 14);
    for (const [name, facility, eligible] of [
      ["completed compact frame", frame, true],
      ["planned frame", { ...frame, status: "planned" }, false],
      ["tiny vertical structure", { ...frame, solidCount: 3 }, false],
      ["flat walkway", { ...frame, bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 1 } } }, true],
    ] as const) {
      assert.equal(isFacilityApronEligible(facility), eligible, name);
    }
    const anchor = { anchorId: "threshold", label: "Threshold", spaceId: "space-a", coord: { x: 0, y: 1, z: 0 } };
    const terrain = Array.from({ length: 7 }, (_, i) => i - 3).flatMap((x) =>
      Array.from({ length: 7 }, (_, i) => i - 3).flatMap((z) => {
        if (x === 0 && z === 0) return [];
        if (x === -1 && z === 0) return [
          observed(x, 0, z, "terrain"), observed(x, 1, z, "terrain"),
          observed(x, 2, z, "pillar"), observed(x, 3, z, "empty"),
        ];
        const y = x === 1 && z === 0 ? -3 : 0;
        return [observed(x, y, z, "terrain"), observed(x, y + 1, z, "empty")];
      }),
    );
    const options = { apronWidth: 2 };
    const summary = summarizeAnchorApronTerrain(anchor, [], terrain, options);
    assert.partialDeepStrictEqual(summary, {
      eligible: true, pitCount: 1, pillarCount: 1,
      pitSampleCoords: [{ x: 1, y: -3, z: 0 }],
      pillarSampleCoords: [{ x: -1, y: 2, z: 0, material: "pillar" }],
      priorityPatch: {
        bounds: { min: { x: 1, y: -3, z: -1 }, max: { x: 2, y: 1, z: 1 } },
        rimY: 0, pitColumns: 1, fillCellsEstimate: 3,
      },
    });
    for (const [name, facility, eligible] of [
      ["within two cells", frame, false],
      ["different space", { ...frame, spaceId: "space-b" }, true],
      ["abandoned", { ...frame, status: "abandoned" }, true],
      ["beyond two cells", { ...frame, bounds: { ...frame.bounds, min: { x: 3, y: 0, z: 0 } } }, true],
    ] as const) {
      assert.equal(summarizeAnchorApronTerrain(anchor, [facility], terrain, options).eligible, eligible, name);
    }
  });

  it("distinguishes enclosed, abrupt depressions from ledges and smooth slopes", () => {
    const terrain = (height: (x: number, z: number) => number) =>
      Array.from({ length: 7 }, (_, x) => x + 4).flatMap(x =>
        Array.from({ length: 9 }, (_, z) => z - 2).flatMap(z => {
          const y = height(x, z);
          return [observed(x, y, z, "support"), observed(x, y + 1, z, "empty")];
        }),
      );
    const cases = [
      { name: "2x2 pit against the facility sill", height: (x: number, z: number) =>
        x <= 6 && z >= 1 && z <= 2 ? -3 : 0,
        pits: [{ x: 5, y: -3, z: 1 }, { x: 5, y: -3, z: 2 }, { x: 6, y: -3, z: 1 }, { x: 6, y: -3, z: 2 }] },
      { name: "one-sided cliff", height: (x: number) => x >= 6 ? -3 : 0, pits: [] },
      { name: "two-sided ledge", height: (_x: number, z: number) => z === -1 ? -3 : 0, pits: [] },
      { name: "smooth bowl", height: (x: number, z: number) =>
        Math.min(0, Math.max(Math.abs(x - 7), Math.abs(z - 2)) - 3), pits: [] },
    ];
    for (const { name, height, pits } of cases) {
      const summary = summarizeFacilityApronTerrain(record, [record], terrain(height));
      assert.equal(summary.eligible, true, name);
      assert.equal(summary.pitCount, pits.length, name);
      assert.deepEqual(summary.pitSampleCoords, pits, name);
    }
  });

  it("uses only surface evidence in the collar and excludes occupied same-space footprints", () => {
    const terrain = [
      observed(5, -8, 2, "support"), observed(5, -7, 2, "empty"),
      observed(5, 0, 2, "support"), observed(5, 1, 2, "empty"), observed(5, 6, 2, "support"),
      observed(6, 2, 2, "support"), observed(6, 3, 2, "cover"),
      { x: 6, y: 1, z: 2, status: "observed" as const, actual: null, empty: false },
      observed(7, 0, 2, "support"), observed(7, 1, 2, "empty"),
      observed(6, 0, 1, "support"), observed(6, 1, 1, "empty"),
      observed(6, 0, 3, "support"), observed(6, 1, 3, "empty"),
    ];
    const overlap = parseSpatialBlueprintRecord({
      blueprintId: "other", title: "Overlap", revision: 1, status: "planned", updatedAt: 1,
      spaceId: "space-a", cells: [{ x: 6, y: 2, z: 2, expect: "support" }],
    });
    for (const { name, others, pillars } of [
      { name: "pillar with redacted solid support and passable cover", others: [], pillars: 1 },
      { name: "planned footprint", others: [overlap], pillars: 0 },
      { name: "abandoned footprint", others: [{ ...overlap, status: "abandoned" as const }], pillars: 1 },
      { name: "different space", others: [{ ...overlap, spaceId: "space-b" }], pillars: 1 },
    ]) {
      const summary = summarizeFacilityApronTerrain(record, [record, ...others], terrain, {
        nonSupportingLabels: new Set(["cover"]),
      });
      assert.equal(summary.pitCount, 0, name);
      assert.equal(summary.observedApronColumns, pillars + 4, name);
      assert.equal(summary.pillarCount, pillars, name);
      assert.deepEqual(summary.pillarSampleCoords, pillars ? [{ x: 6, y: 2, z: 2, material: "support" }] : [], name);
    }
  });

  it("excludes exposed fluid surfaces while retaining exposed solid surfaces above fluid", () => {
    const terrain = [5, 6, 7].flatMap(x => [1, 2, 3].flatMap(z => {
      if (x !== 6 || z !== 2) return [observed(x, 0, z, "support"), observed(x, 1, z, "empty")];
      return [observed(x, -4, z, "support"), observed(x, -3, z, "fluid-a"),
        observed(x, -2, z, "fluid-a"), observed(x, -1, z, "empty")];
    }));
    const nonSupportingLabels = new Set(["fluid-a"]);
    for (const [label, fluidLabels, extra, pitY] of [
      ["undeclared fluid retains previous classification", undefined, [], -4],
      ["exposed fluid", new Set(["fluid-a"]), [], undefined],
      ["fluid at the unobserved upper edge", new Set(["fluid-a"]), [observed(6, 2, 2, "fluid-a")], undefined],
      ["exposed solid above fluid", new Set(["fluid-a"]),
        [5, 6, 7].map(x => observed(x, -2, 2, "support")), -2],
      ["fluid at the scan floor", new Set(["fluid-a"]),
        [-5, -4, -3].map(y => observed(6, y, 2, "fluid-a")), undefined],
    ] as const) {
      const summary = summarizeFacilityApronTerrain(record, [], [...terrain, ...extra], { nonSupportingLabels, fluidLabels });
      assert.equal(summary.pitCount, pitY === undefined ? 0 : 1, label);
      assert.deepEqual(summary.pitSampleCoords, pitY === undefined ? [] : [{ x: 6, y: pitY, z: 2 }], label);
      assert.equal(summary.pillarCount, 0, label);
    }
  });

  it("keeps sill-adjacent damage when a large depression opens across the scan horizon", () => {
    for (const [label, openColumns, expectedPits] of [
      ["enclosing rim", 0, 30], ["narrow opening", 3, 30], ["four open columns", 4, 5], ["open valley", 5, 5],
    ] as const) {
      const terrain = Array.from({ length: 7 }, (_, i) => i + 5).flatMap(x =>
        Array.from({ length: 7 }, (_, i) => i - 1).flatMap(z => {
          const y = z >= 0 && z < 5 && (x < 11 || z < openColumns) ? -3 : 0;
          return [observed(x, y, z, "support"), observed(x, y + 1, z, "empty")];
        }),
      );
      const summary = summarizeFacilityApronTerrain(record, [], terrain, { apronWidth: 6 });
      assert.equal(summary.pitCount, expectedPits, label);
      if (openColumns >= 4) assert.deepEqual(summary.pitSampleCoords.map(({ x }) => x), [5, 5, 5, 5, 5], label);
    }
  });

  it("distinguishes short floating runs with observed ground from grounded pillars and roof eaves", () => {
    const facility = { ...record, bounds: { ...record.bounds, max: { x: 4, y: 3, z: 4 } } };
    const ground = [5, 6, 7].flatMap(x => [1, 2, 3].flatMap(z =>
      [observed(x, 0, z, "surface"), observed(x, 1, z, "empty")]));
    const center = (y: number, actual: string) => observed(6, y, 2, actual);
    for (const [label, floor, overhead, expected] of [
      ["two-cell floating run", ground, [center(2, "frame"), center(3, "cap"), center(4, "empty")],
        [{ x: 6, y: 3, z: 2, material: "cap" }]],
      ["band-top remnant with redacted material", ground,
        [{ x: 6, y: 4, z: 2, status: "observed", actual: null, empty: false }, center(3, "empty")],
        [{ x: 6, y: 4, z: 2 }]],
      ["unknown gap", ground, [center(3, "cap"), center(4, "empty")], []],
      ["unobserved ground", ground.filter(({ x, z }) => x !== 6 || z !== 2),
        [center(1, "empty"), center(2, "frame"), center(3, "empty")], []],
      ["wide eave", ground, [5, 6, 7].flatMap(x => [1, 2, 3].map(z => observed(x, 2, z, "cap"))), []],
      ["four-cell run", ground, [center(1, "frame"), center(2, "frame"), center(3, "frame"), center(4, "cap")], []],
      ["run continues above the band", ground, [center(4, "frame"), center(5, "cap"), center(3, "empty")], []],
    ] as const) {
      const summary = summarizeFacilityApronTerrain(facility, [], [...floor, ...overhead]);
      assert.deepEqual(summary.floatingSampleCoords, expected, label);
      assert.equal(summary.floatingRemnantCount, expected.length, label);
      if (expected.length > 0) {
        assert.equal(summary.pillarCount, 0, label);
        assert.equal(summary.observedApronColumns, 9, label);
      }
    }
  });

  it("resolves a depression under a floating remnant at its observed ground height", () => {
    const terrain = [5, 6, 7].flatMap(x => [1, 2, 3].flatMap(z => {
      if (x === 6 && z === 2) return [
        observed(x, -3, z, "surface"), observed(x, -2, z, "empty"),
        observed(x, 1, z, "empty"), observed(x, 2, z, "frame"),
      ];
      const rimY = x === 7 || z === 3 ? 1 : 0;
      return [observed(x, rimY, z, "surface"), observed(x, rimY + 1, z, "empty")];
    }));
    const summary = summarizeFacilityApronTerrain(record, [], terrain);
    assert.deepEqual(summary.pitSampleCoords, [{ x: 6, y: -3, z: 2 }]);
    assert.deepEqual(summary.floatingSampleCoords, [{ x: 6, y: 2, z: 2, material: "frame" }]);
    assert.deepEqual(summary.priorityPatch, {
      bounds: { min: { x: 6, y: -3, z: 1 }, max: { x: 7, y: 1, z: 3 } },
      pitColumns: 1, rimY: 0, fillCellsEstimate: 3,
    });
  });

  it("counts all columns of a broad deep pit and bounds its samples to the observed band", () => {
    const terrain = Array.from({ length: 5 }, (_, i) => i + 5).flatMap(x =>
      Array.from({ length: 6 }, (_, i) => i - 1).flatMap(z =>
        x <= 8 && z >= 0 && z <= 3
          ? [-8, -5, -4, -3].map(y => observed(x, y, z, y === -8 ? "support" : "empty"))
          : [observed(x, 0, z, "support"), observed(x, 1, z, "empty")],
      ),
    );
    const summary = summarizeFacilityApronTerrain(record, [], terrain);
    assert.equal(summary.observedApronColumns, 30);
    assert.equal(summary.pitCount, 16);
    assert.deepEqual(summary.priorityPatch, {
      bounds: { min: { x: 5, y: -5, z: -1 }, max: { x: 9, y: 1, z: 4 } },
      pitColumns: 16, rimY: 0, fillCellsEstimate: 80,
    });
    assert.deepEqual(summary.pitSampleCoords, [
      { x: 5, y: -5, z: 0 }, { x: 5, y: -5, z: 1 }, { x: 5, y: -5, z: 2 },
      { x: 5, y: -5, z: 3 }, { x: 6, y: -5, z: 0 }, { x: 6, y: -5, z: 1 },
    ]);
    const partial = terrain.filter(({ x, y, z }) => x !== 5 || y !== -4 || z !== 0);
    assert.equal(summarizeFacilityApronTerrain(record, [], partial).pitCount, 15);
  });

  it("keeps a 100-column depression in the count while bounding the nearest patch to 8 by 8 pit columns", () => {
    const terrain = Array.from({ length: 12 }, (_, i) => i + 4).flatMap(x =>
      Array.from({ length: 12 }, (_, i) => i - 1).flatMap(z => {
        const y = x >= 5 && x <= 14 && z >= 0 && z <= 9 ? -3 : 1;
        return [
          { x, y, z, status: "observed" as const, actual: null, empty: false },
          observed(x, y + 1, z, "empty"),
        ];
      }));
    const summary = summarizeFacilityApronTerrain(record, [], terrain, { apronWidth: 12 });
    assert.equal(summary.pitCount, 100);
    assert.deepEqual(summary.priorityPatch, {
      bounds: { min: { x: 5, y: -3, z: -1 }, max: { x: 13, y: 2, z: 8 } },
      pitColumns: 64, rimY: 1, fillCellsEstimate: 256,
    });
    assert.ok(summary.patches && summary.patches.length > 1);
    for (const [i, { bounds }] of summary.patches.entries()) {
      for (const other of summary.patches.slice(i + 1)) {
        assert.ok(bounds.max.x < other.bounds.min.x || other.bounds.max.x < bounds.min.x ||
          bounds.max.z < other.bounds.min.z || other.bounds.max.z < bounds.min.z, "rectangles do not overlap");
      }
    }
  });

  it("retains four disjoint observed pit patches in stable facility-distance order", () => {
    const pad = parseSpatialBlueprintRecord({ ...record, cells: Array.from({ length: 41 }, (_, x) =>
      ({ x, y: 0, z: 0, expect: "panel" })) });
    const pits = [0, 10, 20, 30, 40];
    const terrain = pits.flatMap((center) => [-1, 0, 1].flatMap((dx) => [-2, -1, 0].flatMap((z) => {
      const y = dx === 0 && z === -1 ? -2 : 0;
      return [observed(center + dx, y, z, "panel"), observed(center + dx, y + 1, z, "empty")];
    })));
    const summary = summarizeFacilityApronTerrain(pad, [], terrain);
    assert.equal(summary.pitCount, 5);
    assert.deepEqual(summary.patches?.map(({ bounds, pitColumns, fillCellsEstimate }) =>
      [bounds.min.x, bounds.max.x, bounds.max.z, pitColumns, fillCellsEstimate]), [
      [-1, 1, -1, 1, 2], [9, 11, -1, 1, 2], [19, 21, -1, 1, 2], [29, 31, -1, 1, 2],
    ]);
    assert.equal(summary.priorityPatch, summary.patches?.[0]);
  });

  it("grows local patches without cutting across a facility corner", () => {
    for (const [label, low, bounds, pitColumns, fillCellsEstimate] of [
      ["connected pits wrap around a corner", ["-1,-1", "-1,0", "-1,1", "0,-1", "1,-1"],
        { min: { x: -2, y: -3, z: -2 }, max: { x: 2, y: 1, z: -1 } }, 3, 9],
      ["separate pits supplement the nearest component", ["5,0", "5,2", "6,4", "9,1", "9,3"],
        { min: { x: 5, y: -3, z: -1 }, max: { x: 10, y: 1, z: 5 } }, 4, 12],
    ] as const) {
      const depressions = new Set<string>(low);
      const terrain = Array.from({ length: 13 }, (_, i) => i - 2).flatMap(x =>
        Array.from({ length: 8 }, (_, i) => i - 2).flatMap(z => {
          const y = depressions.has(`${x},${z}`) ? -3 : 0;
          return [observed(x, y, z, "surface"), observed(x, y + 1, z, "empty")];
        }));
      const summary = summarizeFacilityApronTerrain(record, [], terrain);
      assert.equal(summary.pitCount, 5, label);
      assert.deepEqual(summary.priorityPatch, { bounds, pitColumns, rimY: 0, fillCellsEstimate }, label);
    }
  });

  it("filters by completion, footprint, and solid scale and validates collar width", () => {
    for (const candidate of [
      { ...record, status: "planned" as const },
      { ...record, solidCount: 3 },
      { ...record, bounds: { ...record.bounds, max: { x: 3, y: 0, z: 0 } }, solidCount: 4 },
    ]) {
      assert.deepEqual(summarizeFacilityApronTerrain(candidate, [], [], { apronWidth: 1 }), {
        eligible: false, apronWidth: 1, observedApronColumns: 0,
        pitCount: 0, pillarCount: 0, floatingRemnantCount: 0,
        pitSampleCoords: [], pillarSampleCoords: [], floatingSampleCoords: [],
      });
    }
    for (const apronWidth of [0, 1.5, 13]) {
      assert.throws(() => summarizeFacilityApronTerrain(record, [record], [], { apronWidth }), /1\.\.12/);
    }
  });

  it("plans apron_batch clears and supported subgrade fills without changing any blueprint", async () => {
    const terrain = [5, 6, 7, 8].flatMap(x => [-1, 0, 1, 2, 3, 4, 5].flatMap(z => {
      if (x === 5 && z === 0) return [
        observed(x, -2, z, "support"), observed(x, -1, z, "empty"), observed(x, 0, z, "empty"),
      ];
      if (x === 6 && z === 2) return [0, 1, 2].map(y => observed(x, y, z, "panel"));
      if (x === 7 && z === 4) return [
        observed(x, -1, z, "support"), observed(x, 0, z, "empty"),
        observed(x, 1, z, "panel"), observed(x, 2, z, "cover"),
      ];
      return [observed(x, 0, z, "support"), observed(x, 1, z, "empty")];
    }));
    terrain.push(observed(4, -1, 4, "empty"), observed(4, -2, 4, "empty"), observed(4, -3, 4, "support"),
      observed(2, -1, 2, "empty"), observed(3, -1, 0, "liquid"), observed(3, -2, 0, "empty"));
    for (const status of ["planned", "in_progress", "paused", "completed"] as const) {
      const store = createInMemorySpatialBlueprintStore();
      await store.save({ ...record, status });
      const before = structuredClone(await store.list());
      const [plan] = createBlueprintTools({
        store: { ...store, save: () => assert.fail("definition write"), saveProgress: () => assert.fail("progress write"),
          delete: () => assert.fail("definition deletion") },
        onChanged: () => assert.fail("change notification"),
        fluidLabels: ["liquid"], subgradeMaterialGroup: { members: ["grit", "subfill"], placeWith: "subfill" },
        readObservedRegion: async (bounds) => {
          assert.deepEqual(bounds, { min: { x: -4, y: -5, z: -4 }, max: { x: 8, y: 2, z: 8 } }, status);
          return terrain;
        },
      });
      const result = parseBody<{ complete: boolean; counts: Record<string, number>; batch: Array<Record<string, unknown>> }>(
        await plan!.handler({ operation: "apron_batch", blueprintId: record.blueprintId }, CTX),
      );
      assert.equal(result.complete, false, status);
      assert.deepEqual(result.counts, { total: 8, clearTargets: 4, fillTargets: 4,
        pitColumns: 1, pillarColumns: 1, floatingRemnants: 1, undercutColumns: 1, reachableNow: 8 }, status);
      assert.deepEqual(result.batch.filter(step => step.action === "clear").map(({ x, y, z }) => [x, y, z]),
        [[6, 2, 2], [7, 2, 4], [6, 1, 2], [7, 1, 4]], status);
      const fills = result.batch.filter(step => step.action === "place_or_set");
      assert.deepEqual(fills.map(({ x, y, z }) => [x, y, z]).sort(), [[4, -1, 4], [4, -2, 4], [5, -1, 0], [5, 0, 0]], status);
      for (const step of fills) assert.partialDeepStrictEqual(step,
        { role: "subgrade", expect: "subfill", acceptedMaterials: ["subfill", "grit"] }, status);
      assert.partialDeepStrictEqual(fills.find(step => step.x === 4 && step.y === -1),
        { chainedFromBatch: true, support: { x: 4, y: -2, z: 4 }, face: "up" }, status);
      assert.deepEqual(await store.list(), before, status);
    }
  });

  it("adds optional apron evidence to successful live completion within the response budget", async () => {
    const intact = record.cells.map(({ x, y, z, expect }) => observed(x, y, z, expect));
    const beds = [5, 6].flatMap(x => [-1, 0, 1, 2].flatMap(z => {
      const y = x === 5 && (z === 0 || z === 1) ? -2 : 0;
      return [observed(x, y, z, "support"), observed(x, y + 1, z, "empty")];
    }));
    const onePit = [...beds, observed(5, -1, 0, "liquid"), observed(5, 0, 0, "empty")];
    const level = [...onePit, observed(5, -1, 1, "liquid"), observed(5, 0, 1, "empty")];
    const pillar = [...level, observed(5, 1, 2, "panel"), observed(5, 2, 2, "panel"),
      observed(5, 0, 3, "support"), observed(5, 1, 3, "empty")];
    const remnant = [...level, observed(7, 0, 2, "support"), observed(7, 1, 2, "empty"), observed(7, 2, 2, "panel")];
    const collar = { min: { x: -4, y: -5, z: -4 }, max: { x: 8, y: 2, z: 8 } };
    const region = { ...record.bounds, solidCells: intact };
    for (const [label, terrain, args, budget, reads, expected] of [
      ["two dry pits", beds, {}, undefined, [record.bounds, collar], [2, 0, 0]],
      ["one dry pit", onePit, {}, undefined, [record.bounds, collar], undefined],
      ["pillar", pillar, {}, undefined, [record.bounds, collar], [0, 1, 0]],
      ["floating remnant", remnant, {}, undefined, [record.bounds, collar], [0, 0, 1]],
      ["filled with fluid", level, {}, undefined, [record.bounds, collar], undefined],
      ["collar read failed", undefined, {}, undefined, [record.bounds, collar], undefined],
      ["explicit cells", beds, { observed: intact }, undefined, [], undefined],
      ["explicit region", beds, { observedRegion: region }, undefined, [], undefined],
      ["limited budget", beds, {}, 750, [record.bounds, collar], undefined],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      await store.save({ ...record, status: "planned" });
      const observedBounds: Array<typeof record.bounds> = [];
      const [plan] = createBlueprintTools({ store, clock: () => 100, maxResponseBytes: budget, fluidLabels: ["liquid"],
        readObservedRegion: async (bounds) => {
          observedBounds.push(bounds);
          if (bounds.min.x === record.bounds.min.x) return intact;
          if (terrain === undefined) throw new Error("collar unavailable");
          return terrain;
        },
      });
      const response = parseBody<{ apronSummary?: {
        pitCount: number; pillarCount: number; floatingRemnantCount: number; priorityPatch?: unknown; hint: string;
      } }>(await plan!.handler({ operation: "complete", blueprintId: record.blueprintId, ...args }, CTX));
      assert.deepEqual(observedBounds, reads, label);
      const apron = response.apronSummary;
      assert.deepEqual(apron && [apron.pitCount, apron.pillarCount, apron.floatingRemnantCount], expected, label);
      if (apron) {
        assert.match(apron.hint, /optional blueprint__plan\(operation:"apron_batch", blueprintId\)/, label);
        assert.equal(apron.priorityPatch !== undefined, apron.pitCount > 0, label);
      }
      assert.equal((await store.get(record.blueprintId))?.status, "completed", label);
    }
  });

  it("limits collar reads to eligible completions and preserves the definition on cancellation", async () => {
    const small = parseSpatialBlueprintRecord({ ...record, cells: [record.cells[0]!] });
    for (const [label, facility, intact, expectedReads, outcome] of [
      ["small completed blueprint", small, true, 1, "completed"],
      ["unverified facility", record, false, 1, "failed"],
      ["cancelled collar read", record, true, 2, "cancelled"],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      await store.save({ ...facility, status: "planned" });
      const before = structuredClone(await store.get(facility.blueprintId));
      const controller = new AbortController();
      let reads = 0;
      const [plan] = createBlueprintTools({
        store, readObservedRegion: async () => {
          if (++reads === 2) controller.abort();
          return intact ? facility.cells.map(({ x, y, z, expect }) => observed(x, y, z, expect)) : [];
        },
      });
      const result = await plan!.handler({ operation: "complete", blueprintId: facility.blueprintId }, { ...CTX, signal: controller.signal });
      assert.equal(result.status, outcome, label);
      assert.equal(reads, expectedReads, label);
      if (outcome === "cancelled") assert.deepEqual(await store.get(facility.blueprintId), before, label);
    }
  });

  it("keeps blocked apron fills out of the reachable batch and reports observed vantages", async () => {
    const store = createInMemorySpatialBlueprintStore();
    await store.save(record);
    const [plan] = createBlueprintTools({ store, fluidLabels: ["liquid"] });
    const terrain = [observed(4, -1, 2, "empty"), observed(4, -2, 2, "support"),
      observed(6, -2, 2, "support"), observed(6, -1, 2, "empty"), observed(6, 0, 2, "empty")];
    const stance = { x: 6, y: -1, z: 2 };
    const eye = { x: 6.5, y: 0.62, z: 2.5 };
    for (const [label, args, reachableNow, diagnostics] of [
      ["visible support face", { actorEyePosition: eye }, 1, {}],
      ["actor overlaps the cavity", { actorPosition: { x: 4.5, y: -1, z: 2.5 } }, 0,
        { actorOverlapSkipped: 1, needsVantageSample: [{ x: 4, y: -1, z: 2, overlapsActor: true }], candidateVantages: [stance] }],
      ["default reach exceeded", { actorPosition: { x: 10.5, y: -1, z: 2.5 } }, 0,
        { needsVantageSample: [{ outOfReach: true, reachLimit: 4.2 }], candidateVantages: [stance] }],
      ["support face hidden from below", { actorEyePosition: { x: 4.5, y: -2.5, z: 2.5 } }, 0,
        { needsVantageCount: 1, candidateVantages: [stance] }],
      ["fluid cannot support a placement", { observed: [terrain[0], observed(4, -2, 2, "liquid")], actorEyePosition: eye },
        0, { needsSupportCount: 1 }],
    ] as const) {
      const result = parseBody<{ batch: unknown[] }>(await plan!.handler({
        operation: "apron_batch", blueprintId: record.blueprintId, observed: terrain, ...args,
      }, CTX));
      assert.partialDeepStrictEqual(result, { complete: false, counts: { total: 1, reachableNow }, ...diagnostics }, label);
      assert.equal(result.batch.length, reachableNow, label);
      if (reachableNow) assert.partialDeepStrictEqual(result.batch[0], {
        x: 4, y: -1, z: 2, action: "place_or_set", expect: "support", role: "subgrade", acceptedMaterials: ["support"],
        support: { x: 4, y: -2, z: 2 }, face: "up",
      }, label);
    }
    const distantRemnant = await plan!.handler({ operation: "apron_batch", blueprintId: record.blueprintId,
      actorPosition: { x: 15.5, y: 0, z: 2.5 },
      observed: [observed(6, 0, 2, "support"), observed(6, 1, 2, "empty"), observed(6, 2, 2, "panel")],
    }, CTX);
    assert.partialDeepStrictEqual(parseBody(distantRemnant), { batch: [], counts: { clearTargets: 1, reachableNow: 0 },
      needsVantageSample: [{ x: 6, y: 2, z: 2, action: "clear", withinReach: false }] });
  });

  it("honors apron_batch input limits, cancellation, and explicit empty evidence", async () => {
    const store = createInMemorySpatialBlueprintStore();
    await store.save(record);
    await store.save({ ...record, blueprintId: "retired", status: "abandoned" });
    const [plan] = createBlueprintTools({ store, allowManualDefine: false, readObservedRegion: () => assert.fail("unexpected read") });
    const args = { operation: "apron_batch", blueprintId: record.blueprintId };
    assert.deepEqual(plan!.validateArguments?.(args, plan!), []);
    for (const [label, input, code] of [
      ["missing ID", { operation: "apron_batch" }, "invalid_arguments"],
      ["unknown ID", { ...args, blueprintId: "absent" }, "not_found"],
      ["abandoned blueprint", { ...args, blueprintId: "retired" }, "abandoned_blueprint"],
      ["zero limit", { ...args, maxCells: 0 }, "invalid_arguments"],
      ["fractional limit", { ...args, maxCells: 1.5 }, "invalid_arguments"],
      ["oversized limit", { ...args, maxCells: 17 }, "invalid_arguments"],
    ] as const) {
      assert.partialDeepStrictEqual(await plan!.handler(input, CTX), { status: "failed", metadata: { errorCode: code } }, label);
    }
    const empty = parseBody(await plan!.handler({ ...args, observed: [] }, CTX));
    assert.deepEqual(empty, { ...args, complete: true, counts: { total: 0, clearTargets: 0, fillTargets: 0,
      pitColumns: 0, pillarColumns: 0, floatingRemnants: 0, undercutColumns: 0, reachableNow: 0 }, batch: [],
      hint: "No rough perimeter pits, pillars, or sill undercuts observed within 4 cells of bounds." });
    const before = structuredClone(await store.list());
    for (const stage of ["before call", "during observation", "during list"] as const) {
      const controller = new AbortController();
      if (stage === "before call") controller.abort();
      const [cancellable] = createBlueprintTools({
        store: { ...store, list: async () => { if (stage === "during list") controller.abort(); return before; } },
        readObservedRegion: async () => { if (stage === "during observation") controller.abort(); return []; },
      });
      assert.partialDeepStrictEqual(await cancellable!.handler(args, { ...CTX, signal: controller.signal }),
        { status: "cancelled", metadata: { errorCode: "cancelled" } }, stage);
      assert.deepEqual(await store.list(), before, stage);
    }
  });

  it("grades each pit to its local rim capped at the facility base and respects other footprints", async () => {
    const terrain = [6, -2].flatMap(x => {
      const rim = x === 6 ? 2 : -1;
      return [
        observed(x, -4, 2, "support"), ...[-3, -2, -1, 0, 1, 2].map(y => observed(x, y, 2, "empty")),
        ...([[x - 1, 2], [x + 1, 2], [x, 1], [x, 3]] as const).flatMap(([nx, nz]) =>
          [observed(nx, rim, nz, "support"), observed(nx, rim + 1, nz, "empty")]),
      ];
    });
    const neighbor = parseSpatialBlueprintRecord({
      blueprintId: "neighbor", revision: 1, updatedAt: 1, title: "Neighbor", spaceId: record.spaceId, status: "paused",
      cells: [{ x: 6, y: 7, z: 2, expect: "panel" }],
    });
    for (const [label, other, expectedHeights] of [
      ["same-space footprint", neighbor, []],
      ["abandoned footprint", { ...neighbor, status: "abandoned" }, [-3, -2, -1, 0]],
      ["different space", { ...neighbor, spaceId: "space-b" }, [-3, -2, -1, 0]],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      await store.save(record);
      await store.save(other);
      const [plan] = createBlueprintTools({ store, subgradeMaterialGroup: { members: ["subfill", "grit"] } });
      const result = parseBody<{ batch: Array<{ x: number; y: number; expect: string }> }>(await plan!.handler({
        operation: "apron_batch", blueprintId: record.blueprintId, observed: terrain, maxCells: 16,
      }, CTX));
      assert.deepEqual(result.batch.filter(({ x }) => x === 6).map(({ y }) => y).sort((a, b) => a - b), expectedHeights, label);
      assert.deepEqual(result.batch.filter(({ x }) => x === -2).map(({ y }) => y).sort((a, b) => a - b), [-3, -2, -1], label);
      assert.ok(result.batch.every(({ expect }) => expect === "subfill"), label);
    }
  });

  it("bounds sill grading by maxCells, evidence depth and protected footprints", async () => {
    const store = createInMemorySpatialBlueprintStore();
    await store.save(record);
    await store.save(parseSpatialBlueprintRecord({ blueprintId: "overlap", title: "Overlap", revision: 1, updatedAt: 1,
      spaceId: record.spaceId, status: "in_progress", cells: [{ x: 4, y: 8, z: 0, expect: "panel" }] }));
    const [plan] = createBlueprintTools({ store, fluidLabels: ["liquid"], readObservedRegion: () => assert.fail("explicit region") });
    const observedRegion = {
      min: { x: 0, y: -5, z: 0 }, max: { x: 4, y: -1, z: 0 },
      solidCells: [observed(0, -5, 0, "support"), observed(1, -5, 0, "support"), observed(2, -3, 0, "liquid")],
      occludedCells: [{ x: 3, y: -1, z: 0 }],
    };
    for (const [maxCells, size] of [[undefined, 8], [1, 1], [16, 10]] as const) {
      const label = `maxCells=${maxCells}`;
      const result = parseBody<{ batch: Array<{ x: number; y: number }> }>(await plan!.handler({
        operation: "apron_batch", blueprintId: record.blueprintId, observedRegion, maxCells,
      }, CTX));
      assert.partialDeepStrictEqual(result, { counts: { total: 10, fillTargets: 10, undercutColumns: 3, reachableNow: size } }, label);
      assert.equal(result.batch.length, size, label);
      if (maxCells === 16) assert.deepEqual(result.batch.map(({ x, y }) => [x, y]).sort(),
        [[0, -1], [0, -2], [0, -3], [0, -4], [1, -1], [1, -2], [1, -3], [1, -4], [2, -1], [2, -2]], label);
    }
  });

  it("requires a placement face when apron fill replaces observed passable cover", async () => {
    const store = createInMemorySpatialBlueprintStore();
    await store.save(record);
    const [plan] = createBlueprintTools({ store, nonSupportingLabels: ["cover"] });
    const cavity = [observed(4, -1, 2, "cover"), observed(4, -2, 2, "empty")];
    for (const [label, floor, reachable] of [
      ["unknown floor", [], 0], ["observed floor", [observed(4, -3, 2, "support")], 2],
    ] as const) {
      const result = parseBody<{ batch: unknown[] }>(await plan!.handler({ operation: "apron_batch",
        blueprintId: record.blueprintId, observed: [...cavity, ...floor] }, CTX));
      assert.partialDeepStrictEqual(result, { counts: { total: 2, fillTargets: 2, reachableNow: reachable } }, label);
      if (reachable === 2) assert.partialDeepStrictEqual(result.batch, [
        { y: -2, action: "place_or_set", support: { x: 4, y: -3, z: 2 }, face: "up" },
        { y: -1, action: "clear_then_place", actual: "cover", role: "subgrade", chainedFromBatch: true,
          support: { x: 4, y: -2, z: 2 }, face: "up" },
      ], label);
    }
  });

  it("uses the generic fill label and the base-relative pillar rim when no alternatives are known", async () => {
    const emptyPlan = parseSpatialBlueprintRecord({ ...record, cells: [{ x: 0, y: 0, z: 0, expect: "empty" }] });
    const store = createInMemorySpatialBlueprintStore();
    await store.save(emptyPlan);
    const [plan] = createBlueprintTools({ store });
    const rim = [[1, 0], [3, 0], [2, -1], [2, 1]] as const;
    const pit = [observed(2, -2, 0, "support"), observed(2, -1, 0, "empty"), observed(2, 0, 0, "empty"),
      ...rim.flatMap(([x, z]) => [observed(x, 0, z, "support"), observed(x, 1, z, "empty")])];
    const pillar = [...[-1, 0, 1, 2].map(y => observed(2, y, 0, "support")),
      ...rim.flatMap(([x, z]) => [-5, -4, -3].map(y => observed(x, y, z, "empty")))];
    for (const [label, terrain, action, expect, heights] of [
      ["no declared solids", pit, "place_or_set", "solid", [-1, 0]],
      ["all neighboring columns open", pillar, "clear", "empty", [2, 1, 0]],
    ] as const) {
      const result = parseBody<{ batch: Array<{ y: number; action: string; expect: string }> }>(await plan!.handler({
        operation: "apron_batch", blueprintId: emptyPlan.blueprintId, observed: terrain,
      }, CTX));
      assert.deepEqual(result.batch.map(({ y }) => y), heights, label);
      assert.ok(result.batch.every(step => step.action === action && step.expect === expect), label);
    }
  });
});

it("stamps blueprint definitions and legacy completions with the resolved space", async () => {
  let spaceId: string | undefined;
  const store = createInMemorySpatialBlueprintStore();
  const [tool] = createBlueprintTools({ store, resolveSpaceId: async () => spaceId });
  const cell = { x: 1, y: 2, z: 3, expect: "support" };
  const define = { operation: "define", blueprintId: "panel", title: "Panel", cells: [cell] };
  parseBody(await tool!.handler(define, CTX));
  assert.equal((await store.get("panel"))?.spaceId, undefined);

  spaceId = "  space-a ";
  parseBody(await tool!.handler({
    operation: "complete", blueprintId: "panel",
    observed: [{ ...cell, status: "observed", actual: "support", empty: false }],
  }, CTX));
  assert.equal((await store.get("panel"))?.spaceId, "space-a");
  spaceId = "space-b";
  parseBody(await tool!.handler({
    operation: "complete", blueprintId: "panel",
    observed: [{ ...cell, status: "observed", actual: "support", empty: false }],
  }, CTX));
  assert.equal((await store.get("panel"))?.spaceId, "space-a");

  spaceId = undefined;
  parseBody(await tool!.handler({ ...define, blueprintId: "unobserved-panel" }, CTX));
  spaceId = "space-a";
  parseBody(await tool!.handler({ operation: "complete", blueprintId: "unobserved-panel" }, CTX));
  assert.equal((await store.get("unobserved-panel"))?.spaceId, "space-a");

  for (const [live, expected] of [[" Unknown ", "space-a"], ["space-b", "space-b"]] as const) {
    spaceId = live;
    parseBody(await tool!.handler(define, CTX));
    assert.equal((await store.get("panel"))?.spaceId, expected);
  }
  const stored = await store.get("panel");
  assert.ok(stored);
  for (const [raw, expected] of [["  space-c ", "space-c"], ["   ", undefined], ["UNKNOWN", undefined]] as const) {
    assert.equal(parseSpatialBlueprintRecord({ ...stored, spaceId: raw }).spaceId, expected);
  }
  assert.throws(() => parseSpatialBlueprintRecord({ ...stored, spaceId: 1 }), /blueprint.spaceId must be a string/);
  assert.throws(() => parseSpatialBlueprintRecord({ ...stored, spaceId: "a".repeat(121) }), /spaceId exceeds max length 120/);
});

it("verifies legacy blueprint spaces from observed solid targets", () => {
  const solids = Array.from({ length: 8 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
  const observed = (actuals: readonly (string | null)[]): SpatialBlueprintObservedCell[] =>
    actuals.map((actual, x) => ({ x, y: 0, z: 0, status: "observed", actual, empty: actual === "empty" }));
  const options = {
    equivalentMaterials: new Map([["panel", new Set(["equivalent"])]]),
    inPlaceTransformations: new Map([["panel", new Set(["unfinished"])]]),
  };
  for (const [label, cells, observations, expected] of [
    ["empty-only blueprint", [{ ...solids[0]!, expect: "empty" }], observed(["panel"]), false],
    ["unobserved or out of bounds", solids, [
      { ...observed(["panel"])[0]!, status: "stale" },
      { ...observed(["panel"])[0]!, x: 8 },
    ], false],
    ["empty, redacted and unrelated terrain", solids, observed(["empty", null, "terrain"]), false],
    ["one out of five needs another match", solids, observed(["panel", "empty", "empty", "empty", "empty"]), false],
    ["only observed solid targets count toward the threshold", solids, observed(["panel", "empty", "terrain", null]), true],
    ["equivalent and in-place source reach the threshold", solids,
      observed(["equivalent", "unfinished", "empty", "empty", "empty", "empty", "empty", "empty"]), true],
  ] as const) {
    assert.equal(matchesBlueprintSpaceEvidence({ cells }, observations, options), expected, label);
  }
});

it("backfills legacy in-progress blueprints only with matching reconciliation evidence", async (t) => {
  const cells = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
  for (const [operation, actual, liveSpaceId, expectedSpaceId] of [
    ["reconcile", "panel", "  space-a ", "space-a"],
    ["reconcile", "terrain", "space-b", undefined],
    ["reconcile", "panel", "unknown", undefined],
    ["next_batch", "panel", "space-a", "space-a"],
    ["next_batch", "terrain", "space-b", undefined],
  ] as const) {
    await t.test(`${operation} with ${actual} in ${liveSpaceId.trim()}`, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const record = parseSpatialBlueprintRecord({
        blueprintId: "legacy-panel", title: "Panel", revision: 1, status: "in_progress", updatedAt: 100,
        cells,
      });
      await store.save(record);
      const [tool] = createBlueprintTools({ store, resolveSpaceId: async () => liveSpaceId });
      const observed = cells.map((cell, index) => ({
        ...cell, status: "observed", actual: index === 0 ? actual : "empty", empty: index > 0,
      }));
      parseBody(await tool!.handler({ operation, blueprintId: record.blueprintId, observed }, CTX));
      const saved = await store.get(record.blueprintId);
      assert.ok(saved?.progress);
      assert.equal(saved.spaceId, expectedSpaceId);
      assert.equal(saved.revision, 1);
    });
  }
});

it("leaves legacy blueprint metadata and progress untouched when reconciliation is cancelled during space resolution", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const cell = { x: 0, y: 0, z: 0, expect: "panel" };
  const record = parseSpatialBlueprintRecord({
    blueprintId: "legacy-panel", title: "Panel", revision: 1, status: "in_progress", updatedAt: 100,
    cells: [cell],
  });
  await store.save(record);
  const controller = new AbortController();
  const [tool] = createBlueprintTools({
    store,
    async resolveSpaceId() {
      controller.abort();
      return "space-a";
    },
  });
  const result = await tool!.handler({
    operation: "reconcile", blueprintId: record.blueprintId,
    observed: [{ ...cell, status: "observed", actual: "panel", empty: false }],
  }, { ...CTX, signal: controller.signal });
  assert.equal(result.status, "cancelled");
  assert.deepEqual(await store.get(record.blueprintId), record);
});

describe("summarizeObservedSiteForDesign", () => {
  const observed = (x: number, y: number, z: number, actual: string | null): SpatialBlueprintObservedCell =>
    ({ x, y, z, status: "observed", actual, empty: actual === "empty" });

  it("distinguishes exposed fluid, cover and solid decks while preserving unconfigured surface scans", () => {
    const bounds = { min: { x: 0, y: 61, z: 0 }, max: { x: 2, y: 64, z: 0 } };
    const cells = [
      observed(0, 63, 0, "stone"), observed(1, 63, 0, "stone"),
      observed(2, 61, 0, "slate"), observed(2, 62, 0, "liquid"),
    ];
    for (const [label, fluidLabels, above, top, cover] of [
      ["open fluid", ["liquid"], "empty", "62~liqu", undefined],
      ["clearable cover", ["liquid"], "film", "62~liqu", "film:1@(2,63,0)"],
      ["solid deck", ["liquid"], "deck", "63:deck", undefined],
      ["omitted labels", undefined, "empty", "61:slat", "liquid:1@(2,62,0)"],
      ["empty labels", [], "empty", "61:slat", "liquid:1@(2,62,0)"],
    ] as const) {
      const summary = summarizeObservedSiteForDesign(bounds, [...cells, observed(2, 63, 0, above)], {
        nonSupportingLabels: ["liquid", "film"], fluidLabels,
      });
      const lines = summary.split("\n");
      assert.equal(lines.at(-1), `  z=0: 63:ston 63:ston ${top}`, label);
      assert.equal(lines.find(line => line.startsWith("Clearable cover")),
        cover && `Clearable cover / non-supporting cells: ${cover}`, label);
      assert.equal(summary.includes("Observed fluid surfaces:"), top === "62~liqu", label);
      assert.equal(summary.includes("Depressions / pits"), top === "61:slat", label);
      assert.equal(summary.includes("y~fluid"), Boolean(fluidLabels?.length), label);
    }
  });

  it("groups only exposed site fluids by count, elevation and label with eight coordinate samples", () => {
    const summary = summarizeObservedSiteForDesign(
      { min: { x: 0, y: 61, z: 0 }, max: { x: 4, y: 64, z: 2 } },
      [
        observed(3, 63, 0, "brine"), observed(3, 64, 1, "coolant"), observed(3, 64, 2, "brine"),
        ...[2, 1, 0].flatMap(z => [2, 1, 0].map(x => observed(x, 62, z, "liquid"))),
        observed(0, 61, 0, "brine"), observed(5, 62, 2, "liquid"),
        observed(4, 63, 0, "stone"), observed(4, 63, 1, "stone"), observed(4, 61, 2, "slate"),
      ],
      { fluidLabels: ["liquid", "coolant", "brine"] },
    );
    const lines = summary.split("\n");
    assert.equal(lines.find(line => line.startsWith("Observed fluid surfaces:")),
      "Observed fluid surfaces: liquid y=62: 9 cols spanning x=0..2 z=0..2 at " +
      "(0,62,0), (1,62,0), (2,62,0), (0,62,1), (1,62,1), (2,62,1), (0,62,2), (1,62,2),+1 more" +
      " | brine y=64: 1 col spanning x=3..3 z=2..2 at (3,64,2)" +
      " | coolant y=64: 1 col spanning x=3..3 z=1..1 at (3,64,1)" +
      " | brine y=63: 1 col spanning x=3..3 z=0..0 at (3,63,0)");
    assert.equal(lines.find(line => line.startsWith("Depressions / pits")),
      "Depressions / pits below ground y=63 (1 col(s)): (4,61,2:slate)");
    assert.doesNotMatch(summary, /Elevated mounds|Clearable cover/);
  });

  it("measures adjacent drops at the apron fluid surface even when the bed is deeper", () => {
    const bounds = { min: { x: 0, y: 61, z: 0 }, max: { x: 0, y: 63, z: 0 } };
    for (const [label, y, expected] of [
      ["level", 63, "1 cols at y=63..63"],
      ["one step", 62, "1 cols at y=62..62"],
      ["drop", 61, "1 adjacent pit/drop col(s) below y=62 at (-1,61,0:brine)"],
    ] as const) {
      const summary = summarizeObservedSiteForDesign(bounds, [
        observed(0, 63, 0, "stone"), observed(-1, 60, 0, "slate"), observed(-1, y, 0, "brine"),
      ], { nonSupportingLabels: ["brine"], fluidLabels: ["brine"] });
      assert.equal(summary.split("\n").find(line => line.startsWith("Observed perimeter apron")),
        `Observed perimeter apron (1..2 cells outside siteBounds): ${expected}`, label);
      assert.doesNotMatch(summary, /Observed fluid surfaces:/, label);
    }
  });

  it("maps all 399 compound-site columns and distinguishes solid bottoms, open pits, cover and apron drops", () => {
    const summary = summarizeObservedSiteForDesign(
      { min: { x: 0, y: 65, z: 0 }, max: { x: 18, y: 68, z: 20 } },
      [
        ...[0, 1, 2].map(x => observed(x, 66, 0, "granite")),
        observed(3, 64, 0, "clay"), observed(3, 65, 0, "grass"), observed(3, 67, 0, "leaves"),
        observed(4, 65, 0, "empty"), observed(4, 63, 0, "empty"),
        { ...observed(5, 66, 0, "clay"), status: "stale" },
        observed(6, 67, 0, "leaves"), observed(18, 68, 20, "pillar"),
        observed(-1, 64, 0, "slate"), observed(-1, 67, 0, "leaves"),
        observed(20, 66, 20, "empty"), observed(20, 65, 20, "empty"), observed(20, 62, 20, "empty"),
        observed(0, 65, -2, "slate"), observed(0, 63, 22, "empty"),
        observed(-3, 63, 0, "outside"), observed(4, 61, 0, "too_deep"),
      ],
      { nonSupportingLabels: ["leaves", "grass"] },
    );
    assert.match(summary, /Observed 8\/1596 cells \(7 non-empty, 1 empty, 1 stale\)/);
    assert.match(summary, /Clearable cover \/ non-supporting cells: .*leaves.*\(3,67,0\)/);
    assert.match(summary, /Clearable cover \/ non-supporting cells: .*grass.*\(3,65,0\)/);
    assert.match(summary, /Depressions \/ pits below ground y=66 \(2 col\(s\)\): .*\(3,64,0:clay\).*\(4,<63,0:open_pit\)/);
    assert.match(summary, /Elevated mounds \/ structures above y=66 \(1 col\(s\)\): \(18,68,20:pillar\)/);
    assert.match(summary, /Observed perimeter apron \(1\.\.2 cells outside siteBounds\): 2 adjacent pit\/drop col\(s\) below y=65 at .*\(-1,64,0:slate\).*\(20,<62,20:open_pit\)/);
    assert.doesNotMatch(summary, /outside@|too_deep|slate@/);
    const rows = summary.split("\n").filter(line => line.startsWith("  z="));
    assert.equal(rows.length, 21);
    assert.ok(rows.every(row => row.split(": ")[1]!.split(" ").length === 19));
    assert.match(rows[0]!, /^  z=0: 66:gran 66:gran 66:gran 64:clay pit<63 \? [^? ]+ \?/);
    assert.match(rows[20]!, /68:pill$/);
  });

  it("reports high-altitude air as unresolved when ground-level observations are missing or stale", () => {
    const summary = summarizeObservedSiteForDesign(
      { min: { x: 0, y: 64, z: 0 }, max: { x: 5, y: 68, z: 0 } },
      [
        { x: 0, y: 65, z: 0, status: "observed", actual: "rock", empty: false },
        { x: 1, y: 68, z: 0, status: "observed", actual: "empty", empty: true },
        { x: 2, y: 65, z: 0, status: "observed", actual: "empty", empty: true },
        { x: 3, y: 64, z: 0, status: "observed", actual: "empty", empty: true },
        { x: 4, y: 68, z: 0, status: "observed", actual: "empty", empty: true },
        { x: 4, y: 65, z: 0, status: "stale", actual: "empty", empty: true },
      ],
    );
    const lines = summary.split("\n");
    assert.ok(lines.includes("  z=0: 65:rock ~ pit<65 pit<64 ~ ?"), summary);
    assert.equal(lines.find(line => line.startsWith("Depressions / pits")),
      "Depressions / pits below ground y=65 (2 col(s)): (2,<65,0:open_pit), (3,<64,0:open_pit)");
  });

  it("reports the lower tied ground level and distinguishes measured apron elevations from unresolved support", () => {
    const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 66, z: 0 } };
    const cells = [
      { x: 0, y: 66, z: 0, status: "observed", actual: "slate", empty: false },
      { x: 1, y: 64, z: 0, status: "observed", actual: "clay", empty: false },
      { x: 1, y: 65, z: 0, status: "stale", actual: "pillar", empty: false },
      { x: -1, y: 63, z: 0, status: "observed", actual: "shale", empty: false },
      { x: 2, y: 67, z: 0, status: "observed", actual: "shale", empty: false },
      { x: 3, y: 64, z: 0, status: "observed", actual: "empty", empty: true },
    ];
    const summary = summarizeObservedSiteForDesign(bounds, cells);
    assert.match(summary, /Elevated mounds \/ structures above y=64 .*\(0,66,0:slate\)/);
    assert.doesNotMatch(summary, /Depressions \/ pits|adjacent pit\/drop/);
    assert.match(summary, /Observed perimeter apron .*3 cols.*y=63\.\.67.*1.*unresolved/);

    const noGround = summarizeObservedSiteForDesign(bounds, cells.slice(-1));
    assert.match(noGround, /1 cols? with no observed supporting surface/);
    assert.match(noGround, /z=0: \? \?/);
    assert.doesNotMatch(noGround, /below ground|adjacent pit\/drop|Infinity|NaN/);
    for (const [width, hasMap] of [[1024, true], [1025, false]] as const) {
      const line = summarizeObservedSiteForDesign({ min: bounds.min, max: { ...bounds.max, x: width - 1 } }, cells);
      assert.equal(line.includes("Top-surface heightmap"), hasMap, `${width} columns`);
    }
  });

  it("caps coordinate lists while retaining the full counts of pits, mounds and adjacent drops", () => {
    const row = (startX: number, count: number, y: number, z: number) =>
      Array.from({ length: count }, (_, i) => ({ x: startX + i, y, z, actual: "slate", status: "observed", empty: false }));
    const summary = summarizeObservedSiteForDesign(
      { min: { x: 0, y: 5, z: 0 }, max: { x: 69, y: 6, z: 0 } },
      [...row(0, 27, 5, 0), ...row(27, 25, 4, 0), ...row(52, 18, 6, 0), ...row(0, 17, 3, -1)],
    );
    for (const [label, pattern] of [
      ["25 pits", /Depressions \/ pits .*25 col\(s\).*\(50,4,0:slate\),\+1 more$/m],
      ["18 mounds", /Elevated mounds .*18 col\(s\).*\(67,6,0:slate\),\+2 more$/m],
      ["17 apron drops", /Observed perimeter apron .*17 adjacent pit\/drop col\(s\).*\(15,3,-1:slate\),\+1 more$/m],
    ] as const) assert.match(summary, pattern, label);
  });
});

describe("blueprint__plan", () => {
  it("overlays spot checks on automatic observations and preserves omitted checkpoint entries", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const observedPanels = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, actual: "panel" }));
    const cells = observedPanels.map(({ x, y, z, actual }) => ({ x, y, z, expect: actual }));
    let reads = 0;
    const [tool] = createBlueprintTools({
      store,
      readObservedRegion: async () => {
        reads++;
        return observedPanels.slice(0, 3).map((cell) => ({ ...cell, empty: false, status: "observed" }));
      },
    });
    const blueprintId = "spot-check";
    parseBody(await tool!.handler({
      operation: "define", blueprintId, title: "Panels", cells, observed: observedPanels.slice(3),
    }, CTX));
    for (const [label, observed, expected, expectedReads] of [
      ["partial overlay", [{ ...observedPanels[0]!, actual: "empty" }, { ...observedPanels[1]!, status: "occluded" }],
        { "0,0,0": "missing", "2,0,0": "matched", "3,0,0": "matched" }, 1],
      ["empty reset", [], {}, 1],
    ] as const) {
      const body = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await tool!.handler({ operation: "reconcile", blueprintId, observed }, CTX)
      );
      assert.deepEqual((await store.getProgress?.(blueprintId))?.observedCellStatuses, expected, label);
      assert.equal(reads, expectedReads, label);
      if (label === "partial overlay") {
        assert.deepEqual(body.counts, { total: 4, matched: 2, missing: 1, misplaced: 0, unobserved: 1 });
        assert.equal(body.unobserved[0]?.status, "occluded");
      }
    }
  });

  it("reconciles only the requested phase and slice while synchronizing every phase checkpoint", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "scope";
    const cells = [{ x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 2, z: 0 }, { x: 1, y: 0, z: 0 }]
      .map((point) => ({ ...point, expect: "panel" }));
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Panels", cells,
      route: { phases: [
        { phaseId: "p2", title: "Second", dependsOn: ["p1"], cells: cells.slice(3) },
        { phaseId: "p1", title: "First", cells: cells.slice(0, 3) },
      ] },
      observed: cells.slice(0, 2).map((cell) => ({ ...cell, actual: "panel" })),
    }, CTX));
    const observed = cells.map((cell) => ({ ...cell, actual: "empty" }));
    const scoped = parseBody<ReturnType<typeof reconcileBlueprintData>>(await tool.handler({
      operation: "reconcile", blueprintId, phaseId: "p1", sliceY: 0, observed,
    }, CTX));
    assert.deepEqual(scoped.counts, { total: 1, matched: 0, missing: 1, misplaced: 0, unobserved: 0 });
    const progress = await store.getProgress?.(blueprintId);
    assert.deepEqual(progress?.observedCellStatuses, { "0,0,0": "missing", "0,1,0": "matched" });
    assert.equal(progress?.totalCells, 4);
    assert.equal(progress?.matchedCells, 1);
    assert.equal(progress?.currentPhaseId, "p1");
    assert.deepEqual(scoped.phaseProgress?.map(({ phaseId, matched, missing, unobserved, status }) => (
      { phaseId, matched, missing, unobserved, status }
    )), [
      { phaseId: "p2", matched: 0, missing: 0, unobserved: 1, status: "blocked_unobserved" },
      { phaseId: "p1", matched: 1, missing: 1, unobserved: 1, status: "in_progress" },
    ]);
    assert.deepEqual(progress?.phases, scoped.phaseProgress);
    for (const [scope, errorCode] of [
      [{ phaseId: "absent" }, "not_found"],
      [{ sliceY: 0.5 }, "invalid_arguments"],
      [{ sliceY: 9 }, undefined],
    ] as const) {
      const result = await tool.handler({ operation: "reconcile", blueprintId, observed, ...scope }, CTX);
      assert.equal(result.metadata?.errorCode, errorCode);
      if (errorCode === undefined) {
        assert.deepEqual(parseBody<ReturnType<typeof reconcileBlueprintData>>(result).counts,
          { total: 0, matched: 0, missing: 0, misplaced: 0, unobserved: 0 });
      }
      assert.deepEqual(await store.getProgress?.(blueprintId), progress);
    }
  });

  it("preserves fixtures through clearance reconciliation, cleanup, and completion", async (t) => {
    const fixtures = ["container", "bed", "heater"];
    const cells = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, expect: "empty" }));
    const clearance = cells[3]!;
    const blueprintId = "furnished-clearance";
    for (const [label, actual, empty, obstruction] of [
      ["scaffolding left in place", "pillar", false, "pillar"],
      ["redacted occupied cell", null, false, "unknown"],
      ["scaffolding removed", null, true, undefined],
    ] as const) {
      await t.test(label, async () => {
        const store = createInMemorySpatialBlueprintStore();
        const [tool] = createBlueprintTools({ store, toleratedEmptyLabels: fixtures });
        assert.ok(tool);
        const observed = [
          ...fixtures.map((actual, index) => ({ ...cells[index]!, actual, empty: false, status: "observed" })),
          { ...clearance, actual, empty, status: "observed" },
        ];
        const matched = obstruction === undefined ? 4 : 3;
        const misplaced = obstruction === undefined ? [] : [
          { ...clearance, actual: obstruction, reason: "occupied_required_empty" },
        ];
        const callPlan = (operation: string, args = {}) =>
          tool.handler({ operation, blueprintId, observed, ...args }, CTX);

        const defined = parseBody(await callPlan("define", {
          title: "Furnished clearance", cells,
          route: { phases: [{ phaseId: "cleanup", title: "Cleanup", cells }] },
        }));
        assert.partialDeepStrictEqual(defined, { reconciliation: { counts: { matched } } });
        const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(await callPlan("reconcile"));
        assert.deepEqual(reconciled.counts, { total: 4, matched, missing: 0, misplaced: misplaced.length, unobserved: 0 });
        assert.deepEqual(reconciled.misplaced, misplaced);
        assert.deepEqual((await store.get(blueprintId))?.progress?.observedCellStatuses, {
          "0,0,0": "matched", "1,0,0": "matched", "2,0,0": "matched",
          "3,0,0": obstruction === undefined ? "matched" : "misplaced",
        });

        const planned = parseBody<{ phaseComplete: boolean; batch: unknown[] }>(
          await callPlan("next_batch", { phaseId: "cleanup" }),
        );
        assert.equal(planned.phaseComplete, misplaced.length === 0);
        assert.deepEqual(planned.batch, obstruction === undefined ? [] : [
          { ...clearance, actual: obstruction, action: "clear" },
        ]);
        const completed = parseBody(await callPlan("complete"));
        assert.partialDeepStrictEqual(completed, {
          blueprint: { status: "completed" },
          completionBaseline: { toleratedOccupiedEmptyCount: misplaced.length },
          reconciliation: { counts: reconciled.counts, misplaced },
        });
      });
    }
  });

  it("uses observed occupancy with redacted material only to identify blocked openings", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "redacted";
    const cells = [{ x: 0, y: 0, z: 0, expect: "empty" }, { x: 1, y: 0, z: 0, expect: "panel" }];
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Opening and panel", cells }, CTX));
    const body = parseBody<ReturnType<typeof reconcileBlueprintData>>(await tool.handler({
      operation: "reconcile", blueprintId,
      observed: cells.map((cell) => ({ ...cell, status: "observed", actual: null, empty: false })),
    }, CTX));
    assert.deepEqual(body.misplaced, [
      { ...cells[0], actual: "unknown", reason: "occupied_required_empty" },
    ]);
    assert.deepEqual(body.unobserved, [{ ...cells[1], status: "observed" }]);
    const missingRoute = await tool.handler({ operation: "reconcile", blueprintId, phaseId: "p1" }, CTX);
    assert.equal(missingRoute.metadata?.errorCode, "no_route");
  });

  it("keeps tolerated fixtures solid for support, material matching, and integrity audits", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const [tool] = createBlueprintTools({ store, toleratedEmptyLabels: ["container"] });
    assert.ok(tool);
    const blueprintId = "fixture-and-wall";
    const container = { x: 0, y: 0, z: 0, expect: "container" };
    const clearance = { x: 2, y: 0, z: 0, expect: "empty" };
    const wall = { x: 2, y: 1, z: 0, expect: "wall" };
    const fixture = { actual: "container", empty: false, status: "observed" };
    const intact = [{ ...container, ...fixture }, { ...clearance, ...fixture }];
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Fixture and wall", cells: [container, clearance, wall],
    }, CTX));

    for (const [actual, matched, missing, misplaced] of [
      ["container", 2, [], [{ ...wall, actual: "container", reason: "wrong_material" }]],
      ["empty", 2, [{
        ...wall, actual: "empty", buildWave: 1, observedSupports: [{ support: { x: 2, y: 0, z: 0 }, face: "up" }],
      }], []],
      ["wall", 3, [], []],
    ] as const) {
      const result = parseBody<ReturnType<typeof reconcileBlueprintData>>(await tool.handler({
        operation: "reconcile", blueprintId, observed: [...intact, { ...wall, actual }],
      }, CTX));
      assert.equal(result.counts.matched, matched, actual);
      assert.deepEqual(result.missing, missing, actual);
      assert.deepEqual(result.misplaced, misplaced, actual);
    }

    const intactWall = { ...wall, actual: "wall", empty: false, status: "observed" };
    parseBody(await tool.handler({
      operation: "complete", blueprintId, observed: [...intact, intactWall],
    }, CTX));
    const completed = await store.get(blueprintId);
    assert.ok(completed);
    assert.deepEqual(completed.progress?.completionBaseline?.intactSolidKeys, ["0,0,0", "2,1,0"]);
    const damage = [{ ...container, actual: null, empty: true, status: "observed" }, intact[1]!, intactWall];
    const audit = auditBlueprintIntegrity(completed, damage, { toleratedEmptyLabels: new Set(["container"]) });
    const expectedProgress = {
      status: "in_progress",
      missingCells: 1,
      misplacedCells: 0,
      observedCellStatuses: { "0,0,0": "missing", "2,0,0": "matched", "2,1,0": "matched" },
    };
    assert.partialDeepStrictEqual(audit, {
      degraded: true, breachedSolidCount: 1, breachedCells: [container],
      missingByMaterial: { container: 1 }, progress: expectedProgress,
    });
    const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(await tool.handler({
      operation: "reconcile", blueprintId, observed: damage,
    }, CTX));
    assert.partialDeepStrictEqual(reconciled, { missing: [{ ...container, actual: "empty" }] });
    assert.partialDeepStrictEqual((await store.get(blueprintId))?.progress, expectedProgress);
  });

  it("serves an actionable dependent phase while persisting all observations and deferred blockers", async () => {
    const cells = [0, 1, 8, 9, 16].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
    for (const [label, scope, actionable, served, deferred, matched, windows] of [
      ["implicit phase", {}, "p2", "p2", ["p1"], 3, [0, 8]],
      ["implicit phase after two blockers", {}, "p3", "p3", ["p1", "p2"], 2, [0, 8, 16]],
      ["explicit phase", { phaseId: "p1" }, "p2", "p1", undefined, 2, [0]],
      ["explicit slice", { sliceY: 0 }, "p2", "p1", undefined, 2, [0]],
      ["later phases have no actionable work", {}, undefined, "p1", undefined, 3, [0, 8]],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      const reads: number[] = [];
      let firstWindowReads = 0;
      const [tool] = createBlueprintTools({
        store,
        readObservedRegion: async ({ min }) => {
          reads.push(min.x);
          const observations = min.x === 0 ? [{ ...cells[0]!, actual: "panel" }]
            : min.x === 8
              ? [{ ...cells[2]!, actual: "panel" }, ...(actionable === "p2" ? [{ ...cells[3]!, actual: "empty" }] : [])]
              : [{ ...cells[4]!, actual: "fixture" }];
          return [
            ...observations.map((cell) => ({ ...cell, status: "observed", empty: cell.actual === "empty" })),
            ...(min.x === 0 ? [{
              x: -1, y: 0, z: 0, actual: "empty", status: "observed", empty: true,
              get properties() { firstWindowReads++; return {}; },
            }] : [{ ...cells[0]!, actual: null, status: "occluded", empty: false }]),
          ];
        },
      });
      const blueprintId = "route";
      parseBody(await tool!.handler({
        operation: "define", blueprintId, title: "Panels", cells, observed: [],
        route: { phases: [
          { phaseId: "p1", title: "First", cells: cells.slice(0, 2) },
          { phaseId: "p2", title: "Second", dependsOn: ["p1"], cells: cells.slice(2, 4) },
          { phaseId: "p3", title: "Last", dependsOn: ["p2"], cells: cells.slice(4) },
        ] },
      }, CTX));
      const result = parseBody<{
        phase: { phaseId: string }; batch: Array<{ action: string; x: number }>;
        deferredUnobservedPhases?: readonly string[];
      }>(await tool!.handler({
        operation: "next_batch", blueprintId, ...scope,
        observed: [{ x: actionable === "p3" ? 0 : 16, y: 0, z: 0, actual: "panel" }],
      }, CTX));
      assert.deepEqual(reads, windows, label);
      assert.equal(firstWindowReads, 1, `${label}: normalize prior observations only once`);
      assert.equal(result.phase.phaseId, served, label);
      assert.deepEqual(result.deferredUnobservedPhases, deferred, label);
      assert.deepEqual(result.batch.map(({ action, x }) => ({ action, x })),
        served === "p2" ? [{ action: "place_or_set", x: 9 }]
          : served === "p3" ? [{ action: "clear", x: 16 }] : [], label);
      const progress = await store.getProgress?.(blueprintId);
      assert.equal(progress?.currentPhaseId, served, label);
      assert.equal(progress?.matchedCells, matched, label);
      assert.deepEqual(progress?.phases?.map(({ phaseId, matched, unobserved, status }) => (
        { phaseId, matched, unobserved, status }
      )), [
        { phaseId: "p1", matched: 1, unobserved: 1, status: "blocked_unobserved" },
        {
          phaseId: "p2", matched: windows.length > 1 ? 1 : 0,
          unobserved: served === "p2" ? 0 : windows.length > 1 ? 1 : 2,
          status: served === "p2" ? "in_progress" : "blocked_unobserved",
        },
        { phaseId: "p3", matched: served === "p3" ? 0 : 1, unobserved: 0, status: served === "p3" ? "pending" : "completed" },
      ], label);
    }
  });

  it("probes a dependent phase when the current cleanup is sealed", async (t) => {
    const target = { x: 0, y: 2, z: 0, expect: "empty" };
    const matched = { x: 2, y: 0, z: 0, expect: "empty" };
    const buried = { ...target, x: 6 };
    const shell = [
      { x: 0, y: 3, z: 0 }, { x: 0, y: 1, z: 0 },
      { x: 0, y: 2, z: -1 }, { x: 0, y: 2, z: 1 },
      { x: 1, y: 2, z: 0 }, { x: -1, y: 2, z: 0 },
    ].map((cell) => ({ ...cell, expect: "solid" }));
    const placement = { x: 2, y: 2, z: 0, expect: "solid" };
    const vantage = { x: -2, y: 1, z: 0, reachableTargets: 1 };

    for (const [label, sealed, unobserved, scope, phaseId, batch, blockers, vantages, deferred] of [
      ["sealed", true, undefined, {}, "p2", [{ x: 2, action: "place_or_set" }], undefined, undefined, ["p1"]],
      ["sealed with buried evidence gap", true, "p1", {}, "p2", [{ x: 2, action: "place_or_set" }], undefined, undefined, ["p1"]],
      ["sealed after an unobserved dependency", true, "p0", {}, "p2", [{ x: 2, action: "place_or_set" }], undefined, undefined, ["p1"]],
      ["explicit phase", true, undefined, { phaseId: "p1" }, "p1", [], [{ reason: "sealed" }], undefined, undefined],
      ["repositionable cleanup", false, undefined, {}, "p1", [], [{ reason: "occluded" }], [vantage], undefined],
    ] as const) {
      await t.test(label, async () => {
        const { tool, store } = toolWithClock();
        const blueprintId = "sealed-route";
        const earlierMatch = { ...matched, x: 8 };
        const earlier = unobserved === "p0" ? [buried, earlierMatch] : [];
        const cleanup = [target, matched, ...(unobserved === "p1" ? [buried] : [])];
        const walls = [...shell, ...(unobserved ? shell.map((cell) => ({ ...cell, x: cell.x + 6 })) : [])];
        const construction = [...walls, placement];
        parseBody(await tool.handler({
          operation: "define", blueprintId, title: "Enclosed cleanup", cells: [...earlier, ...cleanup, ...construction],
          route: { phases: [
            ...(earlier.length > 0 ? [{ phaseId: "p0", title: "Earlier cleanup", cells: earlier }] : []),
            { phaseId: "p1", title: "Cleanup", cells: cleanup, dependsOn: earlier.length > 0 ? ["p0"] : [] },
            { phaseId: "p2", title: "Walls", dependsOn: ["p1"], cells: construction },
          ] },
        }, CTX));
        const result = parseBody<{
          phase: { phaseId: string };
          batch: Array<{ action: string; x: number }>;
          needsVantageSample?: Array<{ reason: string }>;
          candidateVantages?: unknown[];
          deferredBlockedPhases?: string[];
          deferredUnobservedPhases?: string[];
        }>(await tool.handler({
          operation: "next_batch", blueprintId, ...scope,
          actorEyePosition: { x: 3.5, y: 2.62, z: 0.5 },
          observed: [
            { ...target, actual: "temporary" },
            { ...matched, actual: "empty" },
            ...(earlier.length > 0 ? [{ ...earlierMatch, actual: "empty" }] : []),
            { ...placement, actual: "empty" },
            ...walls.map((cell) => ({ ...cell, actual: !sealed && cell.x === -1 ? "empty" : "solid" })),
            { x: -2, y: 0, z: 0, actual: "solid" },
            { x: -2, y: 1, z: 0, actual: "empty" },
            { x: -2, y: 2, z: 0, actual: "empty" },
          ],
        }, CTX));
        assert.equal(result.phase.phaseId, phaseId);
        assert.deepEqual(result.batch.map(({ x, action }) => ({ x, action })), batch);
        assert.deepEqual(result.needsVantageSample?.map(({ reason }) => ({ reason })), blockers);
        assert.deepEqual(result.candidateVantages, vantages);
        assert.deepEqual(result.deferredBlockedPhases, deferred);
        assert.deepEqual(result.deferredUnobservedPhases, unobserved === "p0" ? ["p0"] : undefined);
        const progress = await store.getProgress?.(blueprintId);
        assert.partialDeepStrictEqual(progress?.phases?.find((phase) => phase.phaseId === "p1"), {
          status: "in_progress", matched: 1, missing: 0, misplaced: 1, unobserved: unobserved === "p1" ? 1 : 0,
        });
      });
    }
  });

  it("advances past blocked near-complete phases and reports whole-blueprint readiness", async (t) => {
    const footing = Array.from({ length: 74 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const apron = footing.slice(0, 10).map((cell) => ({ ...cell, x: cell.x + 80 }));
    const wall = { x: 101, y: 0, z: 0, expect: "panel" };
    for (const [label, scope, actorEyePosition, unfinished, phaseId, canComplete] of [
      ["two blocked dependencies", {}, { x: 102.5, y: 1.62, z: 0.5 }, [], "wall", true],
      ["unfinished work outside the phase", { phaseId: "footing" }, { x: 102.5, y: 1.62, z: 0.5 },
        Array.from({ length: 12 }, (_, index) => ({ ...wall, x: index + 103 })), "footing", false],
      ["explicit slice", { sliceY: 0 }, { x: 102.5, y: 1.62, z: 0.5 }, [], "footing", true],
      ["reachable footing", {}, { x: 1.5, y: 1.62, z: 0.5 }, [], "footing", true],
    ] as const) {
      await t.test(label, async () => {
        const { tool } = toolWithClock();
        const blueprintId = "footing";
        const cells = [...footing, ...apron, wall, ...unfinished];
        parseBody(await tool.handler({
          operation: "define", blueprintId, title: "Footing and wall", cells,
          route: { phases: [
            { phaseId: "footing", title: "Footing", cells: footing },
            { phaseId: "apron", title: "Apron", cells: apron, dependsOn: ["footing"] },
            { phaseId: "wall", title: "Wall", cells: [wall, ...unfinished], dependsOn: ["apron"] },
          ] },
        }, CTX));
        const observed = [
          ...cells.map((cell) => ({
            ...cell, actual: [0, 1, 80].includes(cell.x) || cell.x >= wall.x ? "empty" : "panel",
          })),
          { x: 100, y: 0, z: 0, actual: "panel" },
        ];
        const result = parseBody<{ phase: { phaseId: string }; batch: unknown[]; canComplete: boolean; hint: string; deferredBlockedPhases?: string[] }>(
          await tool.handler({ operation: "next_batch", blueprintId, observed, actorEyePosition, ...scope }, CTX)
        );
        assert.equal(result.phase.phaseId, phaseId);
        assert.equal(result.canComplete, canComplete);
        assert.equal(result.hint.includes("canComplete: true"), canComplete);
        if (phaseId === "wall") {
          assert.partialDeepStrictEqual(result.batch[0], { x: 101, action: "place_or_set" });
          assert.deepEqual(result.deferredBlockedPhases, ["footing", "apron"]);
        } else if (label === "reachable footing") {
          assert.partialDeepStrictEqual(result.batch[0], { x: 1, action: "place_or_set" });
        } else {
          assert.deepEqual(result.batch, []);
        }
      });
    }
  });

  it("keeps repositionable near-complete phases active and updates currentPhaseId when deferring blocked phases", async (t) => {
    const floor = Array.from({ length: 10 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const wall = { x: 9, y: 1, z: 0, expect: "panel" };
    const cases = [
      {
        label: "repositionable out-of-reach floor corner stays on floor phase",
        sealed: false,
        expectedPhase: "floor",
        expectedDeferred: undefined,
        expectedCurrentPhaseId: "floor",
        expectedTailPhase: "@floor",
      },
      {
        label: "sealed floor corner defers to wall and persists wall as currentPhaseId",
        sealed: true,
        expectedPhase: "wall",
        expectedDeferred: ["floor"],
        expectedCurrentPhaseId: "wall",
        expectedTailPhase: "@wall",
      },
    ] as const;

    for (const tc of cases) {
      await t.test(tc.label, async () => {
        const { tool, store } = toolWithClock();
        const blueprintId = "floor-corner";
        parseBody(await tool.handler({
          operation: "define", blueprintId, title: "Floor and wall", cells: [...floor, wall],
          route: { phases: [
            { phaseId: "floor", title: "Floor", cells: floor },
            { phaseId: "wall", title: "Wall", cells: [wall], dependsOn: ["floor"] },
          ] },
        }, CTX));
        const observed = [
          // Floor x=1..9 matched, x=0 still dirt (misplaced)
          { x: 0, y: 0, z: 0, actual: "dirt" },
          ...floor.slice(1).map((cell) => ({ ...cell, actual: "panel" })),
          // Wall at x=9 is open and reachable from actor eye at x=9.5
          { ...wall, actual: "empty" },
          // Walkable stance at (1, 1, 0) overlooking floor x=0, or sealed enclosure around (0, 0, 0)
          ...(tc.sealed
            ? [
                { x: 0, y: 1, z: 0, actual: "pillar" },
                { x: 0, y: -1, z: 0, actual: "solid" },
                { x: -1, y: 0, z: 0, actual: "solid" },
                { x: 0, y: 0, z: -1, actual: "solid" },
                { x: 0, y: 0, z: 1, actual: "solid" },
              ]
            : [
                { x: 1, y: 1, z: 0, actual: "empty" },
                { x: 1, y: 2, z: 0, actual: "empty" },
              ]),
        ];
        const result = parseBody<{
          phase: { phaseId: string };
          deferredBlockedPhases?: string[];
          candidateVantages?: unknown[];
        }>(await tool.handler({
          operation: "next_batch", blueprintId, observed,
          actorPosition: { x: 9.5, y: 1, z: 0.5 },
          actorEyePosition: { x: 9.5, y: 2.62, z: 0.5 },
        }, CTX));
        assert.equal(result.phase.phaseId, tc.expectedPhase);
        assert.deepEqual(result.deferredBlockedPhases, tc.expectedDeferred);
        if (!tc.sealed) {
          assert.ok((result.candidateVantages?.length ?? 0) > 0);
        }
        const saved = await store.get(blueprintId);
        assert.equal(saved?.progress?.currentPhaseId, tc.expectedCurrentPhaseId);
        assert.ok(formatActiveBlueprintsTail([saved!])?.includes(tc.expectedTailPhase));
      });
    }
  });

  it("pages solids before required-empty cells within the selected phase slice", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "phase-pages";
    const cells = [
      { x: 0, y: 1, z: 0, expect: "empty" }, { x: 1, y: 0, z: 0, expect: "empty" },
      { x: 2, y: 0, z: 0, expect: "panel" }, { x: 3, y: 0, z: 0, expect: "panel" },
      { x: 4, y: 0, z: 0, expect: "empty" },
    ];
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Panels", cells,
      route: { phases: [{ phaseId: "p1", title: "Panels", cells }] },
    }, CTX));
    for (const [label, args, expected] of [
      ["full page", { limit: 128 }, [2, 3, 0, 1, 4]],
      ["sliced page", { sliceY: 0, limit: 2, offset: 1 }, [3, 1]],
      ["empty slice", { sliceY: 9 }, []],
    ] as const) {
      const { phase } = parseBody<{
        phase: { cells: typeof cells; totalCells: number; solidCount: number; emptyCount: number; returned: number; hasMore: boolean };
      }>(await tool.handler({ operation: "get_phase", blueprintId, phaseId: "p1", ...args }, CTX));
      assert.deepEqual(phase.cells.map((cell) => cell.x), expected, label);
      assert.deepEqual(
        [phase.totalCells, phase.solidCount, phase.emptyCount, phase.returned, phase.hasMore],
        label === "full page" ? [5, 2, 3, 5, false] : label === "sliced page" ? [4, 2, 2, 2, true] : [0, 0, 0, 0, false],
        label
      );
    }
    for (const args of [{ limit: 129 }, { sliceY: 1.5 }]) {
      const result = await tool.handler({ operation: "get_phase", blueprintId, phaseId: "p1", ...args }, CTX);
      assert.equal(result.metadata?.errorCode, "invalid_arguments", JSON.stringify(args));
    }
  });

  it("promotes whole-blueprint matches and removes them from the active tail", async () => {
    const cell = { x: 0, y: 0, z: 0, expect: "panel" };
    const observed = [{ ...cell, actual: "panel" }];
    for (const operation of ["define", "reconcile", "resume", "next_batch"] as const) {
      const { tool, store } = toolWithClock();
      const blueprintId = "completed-panel";
      const definition = { operation: "define", blueprintId, title: "Panel", cells: [cell] };
      parseBody(await tool.handler(operation === "define" ? { ...definition, observed } : definition, CTX));
      if (operation !== "define") {
        parseBody(await tool.handler({ operation, blueprintId, observed }, CTX));
      }
      const records = await store.list();
      const [finished] = records;
      assert.ok(finished?.progress, operation);
      assert.equal(finished.status, "completed", operation);
      assert.equal(finished.progress.status, "completed", operation);
      assert.equal(finished.updatedAt, finished.progress.updatedAt, operation);
      assert.equal(formatActiveBlueprintsTail(records), undefined, operation);
      assert.equal(formatActiveBlueprintsTail([{ ...finished, status: "planned" }]), undefined, "legacy progress-only completion");
    }
  });

  it("gates explicit completion on full-blueprint evidence and records tolerated occupancy", async (t) => {
    for (const { label, solids, empties, wrong, holes, unseen, occupied, expected } of [
      { label: "furniture, substitutions, and occlusion", solids: 50, empties: 50, wrong: 5, holes: 0, unseen: 2, occupied: 4, expected: "completed" },
      { label: "unfinished shell", solids: 50, empties: 50, wrong: 0, holes: 11, unseen: 0, occupied: 0, expected: "failed" },
      { label: "three open holes", solids: 50, empties: 50, wrong: 0, holes: 3, unseen: 0, occupied: 0, expected: "completed" },
      { label: "excess open holes despite high match", solids: 50, empties: 50, wrong: 0, holes: 4, unseen: 0, occupied: 0, expected: "failed" },
      { label: "excess substitutions", solids: 50, empties: 50, wrong: 6, holes: 0, unseen: 0, occupied: 0, expected: "failed" },
      { label: "excess occlusion", solids: 50, empties: 50, wrong: 0, holes: 0, unseen: 11, occupied: 0, expected: "failed" },
      { label: "exterior scaffolding", solids: 50, empties: 50, wrong: 0, holes: 0, unseen: 0, occupied: 5, expected: "failed" },
      { label: "eight solids tolerate two isolated holes", solids: 8, empties: 0, wrong: 0, holes: 2, unseen: 0, occupied: 0, expected: "completed" },
      { label: "seven solids keep the stricter minimum", solids: 7, empties: 0, wrong: 0, holes: 2, unseen: 0, occupied: 0, expected: "failed" },
      { label: "clearing with two occupied cells", solids: 0, empties: 10, wrong: 0, holes: 0, unseen: 2, occupied: 2, expected: "completed" },
      { label: "clearing with three occupied cells", solids: 0, empties: 10, wrong: 0, holes: 0, unseen: 0, occupied: 3, expected: "failed" },
      { label: "clearing with three occluded cells", solids: 0, empties: 10, wrong: 0, holes: 0, unseen: 3, occupied: 0, expected: "failed" },
    ]) {
      await t.test(label, async () => {
        const cells = Array.from({ length: solids + empties }, (_, x) => ({
          x, y: 0, z: 0, expect: x < solids ? "panel" : "empty",
        }));
        const observed = cells.flatMap((cell) => {
          const { x } = cell;
          if (solids > 0 ? x >= solids - unseen && x < solids : x >= empties - unseen) return [];
          return [{ ...cell, actual: x < wrong || (x >= solids && x < solids + occupied) ? "trim"
            : x < wrong + holes ? "empty" : cell.expect }];
        });
        const { store, tool } = toolWithClock();
        const blueprintId = "panels";
        parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells }, CTX));
        const result = await tool.handler({ operation: "complete", blueprintId, observed, maxItems: 1 }, CTX);
        assert.equal(result.status, expected, result.content);
        const record = await store.get(blueprintId);
        if (expected === "failed") {
          assert.equal(result.metadata?.errorCode, "incomplete_blueprint");
          assert.match(result.content, /next_batch.*define.*design.*abandon/);
          assert.partialDeepStrictEqual(record, {
            status: "planned", progress: { missingCells: holes, misplacedCells: wrong + occupied, unobservedCells: unseen },
          });
        } else if (label === "furniture, substitutions, and occlusion") {
          assert.partialDeepStrictEqual(record, {
            status: "completed",
            progress: { completionBaseline: { matchedSolidCount: 43, toleratedWrongMaterialCount: 5, toleratedOccupiedEmptyCount: 4 } },
          });
          assert.equal(record?.progress?.completionBaseline?.intactSolidKeys.length, 48);
          assert.ok(record?.progress?.completionBaseline?.intactSolidKeys.includes("0,0,0"));
          assert.ok(!record?.progress?.completionBaseline?.intactSolidKeys.includes("49,0,0"));
          assert.partialDeepStrictEqual(JSON.parse(result.content), {
            completionBaseline: { matchedSolidCount: 43 },
            reconciliation: { counts: { matched: 89, unobserved: 2 } },
          });
        } else if (label === "three open holes") {
          assert.partialDeepStrictEqual(JSON.parse(result.content), {
            completionBaseline: { matchedSolidCount: 47, intactSolidCount: 47 },
            reconciliation: { counts: { missing: 3 } },
          });
        }
      });
    }
  });

  it("uses fresh or explicit completion evidence and preserves the unwired caller fallback", async () => {
    const cell = { x: 0, y: 0, z: 0, expect: "panel" };
    const intact = { ...cell, actual: "panel", status: "observed", empty: false };
    for (const [label, source, prior, explicit, expected, reads] of [
      ["unwired", undefined, undefined, undefined, "completed", 0],
      ["prior progress without new evidence", undefined, [], undefined, "failed", 0],
      ["reader with no evidence", [], [], undefined, "failed", 1],
      ["reader with fresh evidence", [intact], [], undefined, "completed", 1],
      ["explicit observation bypasses reader", [], [], [intact], "completed", 0],
    ] as const) {
      const store = createInMemorySpatialBlueprintStore();
      const blueprintId = "panel";
      let observedReads = 0;
      let published: readonly SpatialBlueprintRecord[] = [];
      let now = 100;
      const [tool] = createBlueprintTools({
        store, clock: () => now, onChanged: (records) => { published = records; },
        ...(source === undefined ? {} : {
          async readObservedRegion(_bounds, signal) {
            observedReads++;
            assert.equal(signal?.aborted, false);
            return source;
          },
        }),
      });
      assert.ok(tool);
      parseBody(await tool.handler({
        operation: "define", blueprintId, title: "Panel", cells: [cell], observed: prior,
      }, CTX));
      now = 200;
      const registry = createToolRegistry();
      registry.register(tool);
      const dispatcher = createToolDispatcher({ registry, accessPolicy: { check: async () => ({ allowed: true }) } });
      const [result] = await dispatcher.dispatch([toolCall("close", tool.name, {
        operation: "complete", blueprintId, observed: explicit, reason: "  verified on site  ",
      })], CTX);
      assert.equal(result?.status, expected, `${label}: ${result?.content}`);
      assert.equal(observedReads, reads, label);
      const finished = await store.get(blueprintId);
      assert.deepEqual(published, [finished], label);
      if (expected === "failed") {
        assert.equal(result.metadata?.errorCode, "incomplete_blueprint", label);
      } else {
        assert.partialDeepStrictEqual(finished, { status: "completed", revision: 2, updatedAt: 200, statusReason: "verified on site" }, label);
        assert.equal(finished?.progress?.completionBaseline?.completedAt, label === "unwired" ? undefined : 200, label);
        assert.equal(formatActiveBlueprintsTail(published), undefined, label);
      }
    }
  });

  it("excludes enclosed occupied clearances from the completion tolerance", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "enclosed";
    const cells = [
      ...[[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].map(([x, y, z]) =>
        ({ x, y, z, expect: "panel" })),
      ...[0, 3, 4, 5, 6].map((x) => ({ x, y: 0, z: 0, expect: "empty" })),
    ];
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Enclosure", cells }, CTX));
    const closed = parseBody(await tool.handler({
      operation: "complete", blueprintId,
      observed: cells.map((cell) => ({ ...cell, actual: cell.expect === "empty" ? "fill" : cell.expect })),
    }, CTX));
    assert.partialDeepStrictEqual(closed, {
      completionBaseline: { intactSolidCount: 6, toleratedOccupiedEmptyCount: 4 },
      reconciliation: { counts: { misplaced: 5 } },
    });
  });

  it("applies headroom limits to initial completion and legacy repair baselines", () => {
    for (const [label, solids, columns, raised, blocked, canComplete] of [
      ["compact ramp with both tread heights choked", 37, 7, true, [[0, 1], [0, 2], [1, 2], [1, 3]], false],
      ["compact flat landing with overhead blockage", 12, 12, false, [[0, 2]], false],
      ["flat landing below the first allowance", 13, 13, false, [[0, 1]], false],
      ["large flat landing with one obstruction", 25, 25, false, [[0, 2]], true],
      ["large landing exceeds its allowance", 25, 25, false, [[0, 1], [2, 2]], false],
      ["large landing with a blocked upper tread", 25, 25, true, [[1, 3]], false],
      ["large landing with a blocked lower tread", 25, 25, true, [[0, 1]], false],
      ["one-cell level change without clearance above its neighbor", 26, 25, false, [[24, 1]], true],
      ["flat headroom allowance is capped at two", 75, 75, false, [[0, 1], [2, 2], [4, 2]], false],
    ] as const) {
      const treads = Array.from({ length: solids }, (_, x) => ({
        x, y: (raised && x === 1) || x === columns ? 1 : 0, z: 0, expect: "panel",
      }));
      const cells = [...treads, ...treads.slice(0, columns).flatMap((cell) =>
        [1, 2].map((dy) => ({ ...cell, y: cell.y + dy, expect: "empty" })))];
      const record = parseSpatialBlueprintRecord({ blueprintId: "walk", title: "Walk", revision: 1, updatedAt: 1, cells });
      const intact = cells.map((cell) => ({ ...cell, status: "observed", actual: cell.expect, empty: cell.expect === "empty" }));
      const progress = reconcileBlueprintInitialProgress(record, {}, intact, {});
      const repaired = { ...record, status: "in_progress" as const, progress: {
        ...progress, status: "in_progress" as const,
        completionBaseline: { ...progress.completionBaseline!, toleratedOccupiedEmptyCount: 4 },
      } };
      const observed = intact.map((cell) => blocked.some(([x, y]) => x === cell.x && y === cell.y)
        ? { ...cell, actual: "rubble", empty: false } : cell);
      for (const candidate of [record, repaired]) {
        assert.equal(reconcileBlueprintData(candidate, {}, observed).canComplete, canComplete, label);
      }
    }

    const cells = [
      { x: 0, y: 0, z: 0, expect: "mesh" }, { x: 0, y: 1, z: 0, expect: "empty" },
      { x: 1, y: 0, z: 0, expect: "panel" }, { x: 1, y: 2, z: 0, expect: "empty" },
    ];
    const record = parseSpatialBlueprintRecord({ blueprintId: "screen", title: "Screen", revision: 1, updatedAt: 1, cells });
    const observed = cells.map((cell) => ({ ...cell, actual: cell.expect === "empty" ? "rubble" : cell.expect }));
    assert.equal(reconcileBlueprintData(record, { observed }, undefined, new Set(["mesh"])).canComplete, true,
      "non-supporting targets and gaps below upper cells do not establish headroom");
  });

  it("reports sealed missing pockets and excludes them from the open-hole limit", async (t) => {
    const pocket = { x: 0, y: 2, z: 0, expect: "panel" };
    const panels = Array.from({ length: 39 }, (_, index) => ({ ...pocket, x: index + 10 }));
    const shell = [
      { x: -1, y: 2, z: 0 }, { x: 1, y: 2, z: 0 },
      { x: 0, y: 1, z: 0 }, { x: 0, y: 3, z: 0 },
      { x: 0, y: 2, z: -1 }, { x: 0, y: 2, z: 1 },
    ].map((cell) => ({ ...cell, actual: "panel" }));
    for (const [label, walls, canComplete] of [
      ["six solid neighbors", shell, true],
      ["one open side", shell.slice(0, -1), false],
    ] as const) {
      await t.test(label, async () => {
        const { tool } = toolWithClock();
        const blueprintId = "buried-panels";
        const cells = [pocket, ...panels];
        const observed = [
          ...cells.map((cell, index) => ({ ...cell, actual: index < 4 ? "empty" : "panel" })),
          ...walls,
        ];
        const actorEyePosition = { x: 0.5, y: 2.5, z: 9.5 };
        parseBody(await tool.handler({ operation: "define", blueprintId, title: "Buried panels", cells }, CTX));
        const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(
          await tool.handler({ operation: "reconcile", blueprintId, observed, actorEyePosition, reachLimit: 4.2 }, CTX)
        );
        assert.equal(reconciled.constructionAnalysis.needsVantage.some((cell) => cell.x === pocket.x), !canComplete);
        assert.equal(reconciled.canComplete, canComplete);
        const batch = parseBody<{ canComplete: boolean; hint: string; needsVantageSample?: Array<{ x: number; reason?: string }> }>(
          await tool.handler({ operation: "next_batch", blueprintId, observed, actorEyePosition }, CTX)
        );
        assert.equal(batch.canComplete, canComplete);
        assert.equal(batch.needsVantageSample?.find((cell) => cell.x === pocket.x)?.reason, canComplete ? "sealed" : undefined);
        if (canComplete) {
          assert.match(batch.hint, /canComplete: true.*operation:"complete"/);
          assert.doesNotMatch(batch.hint, /reposition before placing/);
          const reachable = parseBody<typeof batch & { batch: unknown[] }>(await tool.handler({
            operation: "next_batch", blueprintId, observed, actorEyePosition: { x: 12.5, y: 2.62, z: 0.5 },
          }, CTX));
          assert.partialDeepStrictEqual(reachable.batch[0], { x: 12, action: "place_or_set" });
          assert.equal(reachable.needsVantageSample?.some((cell) => cell.reason === "sealed") ?? false, false);
        }
        const completed = await tool.handler({ operation: "complete", blueprintId, observed }, CTX);
        assert.equal(completed.status, canComplete ? "completed" : "failed", completed.content);
      });
    }
  });

  it("preserves explicit completion during observation and clears it on resume", async (t) => {
    const cells = Array.from({ length: 20 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const observed = cells.map((cell) => cell.x === 19 ? { ...cell, status: "occluded" }
      : { ...cell, actual: cell.x === 18 ? "empty" : "panel" });
    const reason = "Verified the occluded tail on site";
    for (const [operation, resumeArgs] of [["reconcile", {}], ["next_batch", { observed }]] as const) {
      await t.test(operation, async () => {
        const { tool, store } = toolWithClock();
        const blueprintId = "completed-partial";
        parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells, observed }, CTX));
        parseBody(await tool.handler({ operation: "complete", blueprintId, observed, reason }, CTX));

        const result = parseBody<Pick<SpatialBlueprintRecord, "status" | "statusReason">>(
          await tool.handler({ operation, blueprintId, observed }, CTX)
        );
        const [finished] = await store.list();
        assert.partialDeepStrictEqual(finished, {
          status: "completed", statusReason: reason,
          progress: { status: "completed", statusReason: reason, matchedCells: 18, missingCells: 1, unobservedCells: 1 },
        });
        assert.partialDeepStrictEqual(result, { status: "completed", statusReason: reason });
        assert.equal(formatActiveBlueprintsTail([finished!]), undefined);

        parseBody(await tool.handler({ operation: "resume", blueprintId, ...resumeArgs }, CTX));
        const resumed = await store.get(blueprintId);
        assert.partialDeepStrictEqual(resumed, { status: "in_progress", progress: { status: "in_progress" } });
        assert.equal(resumed?.statusReason, undefined);
        assert.equal(resumed?.progress?.statusReason, undefined);
        assert.equal(resumed?.progress?.completionBaseline, undefined);
      });
    }
  });

  it("audits fresh holes against baseline solids, with a legacy ledger fallback", () => {
    for (const [label, size, baseline, freshEmpty, expectedBreaches, degraded] of [
      ["pure clearing", 0, "all", 1, 0, false],
      ["occlusion, confirmed occupied substitution, and an unfinished target", 20, "partial", 1, 0, false],
      ["one fresh hole in a tiny structure", 3, "all", 1, 1, true],
      ["three of four solids breached", 4, "all", 3, 3, false],
      ["four of four solids breached", 4, "all", 4, 4, true],
      ["three fresh holes in 66 solids", 66, "all", 3, 3, false],
      ["four fresh holes in 66 solids", 66, "all", 4, 4, true],
      ["four fresh holes in 78 solids", 78, "all", 4, 4, false],
      ["five fresh holes in 78 solids", 78, "all", 5, 5, true],
      ["five fresh holes in 100 solids", 100, "all", 5, 5, false],
      ["six fresh holes in 100 solids", 100, "all", 6, 6, true],
      ["eleven fresh holes in 200 solids", 200, "all", 11, 11, false],
      ["twelve fresh holes in 200 solids", 200, "all", 12, 12, true],
      ["twelve fresh holes in 500 solids", 500, "all", 12, 12, true],
      ["legacy checkpoint ignores an unfinished target", 20, "legacy", 1, 0, false],
      ["legacy checkpoint reopens for damage to a matched cell", 4, "legacy", 2, 1, true],
      ["missing legacy checkpoint falls back to full geometry", 12, "none", 4, 4, true],
    ] as const) {
      const cells = Array.from({ length: size || 1 }, (_, x) => ({ x, y: 0, z: 0, expect: size === 0 ? "empty" : "panel" }));
      const priorKeys = cells.slice(baseline === "legacy" || baseline === "partial" ? 1 : 0)
        .filter((cell) => cell.expect !== "empty").map(({ x }) => `${x},0,0`);
      const completionBaseline = baseline === "legacy" || baseline === "none" ? undefined : {
        completedAt: 100, intactSolidKeys: priorKeys, matchedSolidCount: priorKeys.length,
        toleratedWrongMaterialCount: 0, toleratedOccupiedEmptyCount: 0,
      };
      const record: SpatialBlueprintRecord = {
        blueprintId: "wall", revision: 1, title: "Wall", status: "completed", cells,
        ...buildBlueprintMetadata(cells), updatedAt: 100,
        progress: baseline === "none" ? undefined : {
          blueprintId: "wall", revision: 1, status: "completed", totalCells: cells.length,
          matchedCells: priorKeys.length, missingCells: 0, misplacedCells: 0, unobservedCells: 0, updatedAt: 100,
          observedCellStatuses: Object.fromEntries(priorKeys.map((key) => [key, "matched"])),
          completionBaseline,
        },
      };
      const observations = [
        ...cells.slice(0, freshEmpty).map((cell) => ({ ...cell, status: "observed", actual: null, empty: true })),
        { x: 13, y: 0, z: 0, status: "occluded", actual: null, empty: true },
        { x: 14, y: 0, z: 0, status: "observed", actual: "trim", empty: false },
      ];
      const audit = auditBlueprintIntegrity(record, observations, { clock: () => 200 });
      assert.equal(audit.degraded, degraded, label);
      assert.equal(audit.breachedSolidCount, expectedBreaches, label);
      assert.equal(audit.baselineSolidCount, priorKeys.length, label);
      assert.deepEqual(audit.missingByMaterial, expectedBreaches ? { panel: expectedBreaches } : {}, label);
      if (degraded) {
        assert.partialDeepStrictEqual(audit.progress, {
          status: "in_progress", updatedAt: 200, missingCells: freshEmpty,
        }, label);
        if (completionBaseline !== undefined) {
          assert.equal(audit.progress?.completionBaseline, completionBaseline, label);
        } else {
          assert.deepEqual(audit.progress?.completionBaseline?.intactSolidKeys, [...priorKeys].sort(), label);
        }
        assert.match(audit.progress?.statusReason ?? "", /Observed structural damage/);
        if (record.progress !== undefined && size > 13) {
          assert.equal(audit.progress?.observedCellStatuses?.["13,0,0"], "matched", label);
        }
      } else {
        assert.equal(audit.progress, undefined, label);
      }
    }
  });

  it("reopens on fresh holes and immediately plans the observed repair", async () => {
    for (const operation of ["reconcile", "next_batch"] as const) {
      const { tool, store } = toolWithClock();
      const blueprintId = "repair";
      const cells = [0, 1].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
      const intact = cells.map((cell) => ({ ...cell, actual: "panel" }));
      parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells, observed: intact }, CTX));
      parseBody(await tool.handler({ operation: "complete", blueprintId, observed: intact }, CTX));
      const observed = [{ ...intact[0], actual: "empty" }, intact[1]];
      const result = parseBody<{ status: string; batch?: readonly unknown[] }>(
        await tool.handler({ operation, blueprintId, observed }, CTX)
      );
      assert.equal(result.status, "in_progress", operation);
      const record = await store.get(blueprintId);
      assert.partialDeepStrictEqual(record, {
        status: "in_progress",
        progress: { status: "in_progress", missingCells: 1, completionBaseline: { intactSolidKeys: ["0,0,0", "1,0,0"] } },
      }, operation);
      assert.match(record?.statusReason ?? "", /1\/2 intact solid cells breached/);
      const repair = operation === "next_batch" ? result : parseBody<typeof result>(
        await tool.handler({ operation: "next_batch", blueprintId, observed }, CTX)
      );
      assert.partialDeepStrictEqual(repair.batch?.[0], { x: 0, y: 0, z: 0, action: "place_or_set" }, operation);
      const restored = parseBody<Pick<SpatialBlueprintProgress, "status" | "statusReason">>(
        await tool.handler({ operation, blueprintId, observed: intact }, CTX)
      );
      assert.equal(restored.status, "completed", operation);
      assert.equal(restored.statusReason, undefined, operation);
      const persisted = await store.get(blueprintId);
      assert.equal(persisted?.status, "completed", operation);
      assert.equal(persisted?.statusReason, undefined, operation);
      assert.equal(persisted?.progress?.statusReason, undefined, operation);
    }
  });

  it("audits fresh, exposed clearance obstructions against the tread and footprint thresholds", () => {
    for (const [label, mode, width, blocked, solidBreach, degraded] of [
      ["one obstruction in a small clearing", "empty", 6, 1, false, false],
      ["two obstructions in a small clearing", "empty", 6, 2, false, true],
      ["two obstructions in a larger clearing", "empty", 7, 2, false, false],
      ["three obstructions in a larger clearing", "empty", 7, 3, false, true],
      ["large clearing uses a proportional threshold", "empty", 30, 4, false, false],
      ["large clearing caps its threshold", "empty", 60, 8, false, true],
      ["one obstruction above eight flat supports", "flat", 8, 1, false, true],
      ["one obstruction above nine flat supports", "flat", 9, 1, false, false],
      ["two obstructions above nine flat supports", "flat", 9, 2, false, true],
      ["one stepped tread obstruction", "step", 9, 1, false, true],
      ["simultaneous structural and clearance degradation", "step", 3, 1, true, true],
    ] as const) {
      const targets = Array.from({ length: width }, (_, x) => ({ x, y: mode === "step" && x === 1 ? 2 : 1, z: 0, expect: "empty" }));
      const supports = mode === "empty" ? [] : targets.map((c) => ({ ...c, y: c.y - 1, expect: "panel" }));
      const cells = [...supports, ...targets];
      const record = parseSpatialBlueprintRecord({ blueprintId: "landing", title: "Landing", status: "completed", revision: 1, updatedAt: 1, cells });
      const observations = cells.map((c) => {
        const actual = c.expect === "empty" && c.x < blocked ? "rubble" : solidBreach && c.x === 2 ? "empty" : c.expect;
        return { ...c, status: "observed", actual, empty: actual === "empty" };
      });
      const audit = auditBlueprintIntegrity(record, observations);
      assert.equal(audit.degraded, degraded, label);
      assert.equal(audit.integrityRatio, solidBreach ? 2 / 3 : 1, label);
      assert.equal(audit.obstructedEmptyCount, blocked, label);
      assert.deepEqual(audit.obstructedByMaterial, { rubble: blocked }, label);
      assert.deepEqual(audit.obstructedEmptyCells, targets.slice(0, blocked).map((c) => ({ ...c, actual: "rubble" })), label);
      const reason = solidBreach
        ? "Observed structural damage: 1/3 intact solid cells breached (missing panel x1); 1 required empty cell(s) blocked (rubble x1)"
        : `Observed clearance obstruction: ${blocked} required empty cell(s) blocked (rubble x${blocked})`;
      assert.equal(audit.progress?.statusReason, degraded ? reason : undefined, label);
    }
  });

  it("distinguishes legacy headroom, tolerated fixtures, sealed pockets and unknown material", () => {
    const targets = [0, 1, 2, 3, 4, 5, 6, 9].map((x) => ({ x, y: 1, z: 0, expect: "empty" }));
    const cells = [{ x: 0, y: 0, z: 0, expect: "panel" }, { x: 1, y: 0, z: 0, expect: "mesh" }, ...targets];
    const record = parseSpatialBlueprintRecord({ blueprintId: "gallery", title: "Gallery", status: "completed", revision: 1, updatedAt: 1, cells });
    const intact = cells.map((cell) => ({ ...cell, status: "observed", actual: cell.expect, empty: cell.expect === "empty" }));
    const options = { nonSupportingLabels: new Set(["mesh"]), toleratedEmptyLabels: new Set(["fixture"]) };
    const progress = reconcileBlueprintInitialProgress(record, {}, intact, options);
    const legacy = { ...record, progress: { ...progress, observedCellStatuses: {
      ...progress.observedCellStatuses, "0,1,0": "misplaced" as const, "1,1,0": "misplaced" as const,
    } } };
    const readings = ["rubble", "rubble", "fixture", "mesh", "empty", null, "rubble", "rubble"];
    const observations = targets.map((cell, i) => ({
      ...cell, actual: readings[i]!, status: i === 6 ? "occluded" : "observed", empty: false,
    }));
    const shell = [[8, 1, 0], [10, 1, 0], [9, 0, 0], [9, 2, 0], [9, 1, -1], [9, 1, 1]].map(([x, y, z]) =>
      ({ x, y, z, actual: null, empty: false, status: "observed" }));
    const audit = auditBlueprintIntegrity(legacy, [...observations, ...shell], options);
    assert.deepEqual(audit.obstructedByMaterial, { rubble: 1, unknown: 1 });
    assert.deepEqual(audit.obstructedEmptyCells?.map(({ x }) => x), [0, 5]);
    assert.equal(audit.degraded, true);
  });

  it("keeps both damage counts in bounded reasons with long material labels", () => {
    const supports = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, expect: `panel-${"x".repeat(70)}-${x}` }));
    const cells = [...supports, { x: 0, y: 1, z: 0, expect: "empty" }];
    const record = parseSpatialBlueprintRecord({ blueprintId: "walk", title: "Walk", revision: 1, status: "completed", updatedAt: 1, cells });
    const observations = cells.map((c) => ({ ...c, actual: c.y ? "rubble" : "empty", empty: c.y === 0, status: "observed" }));
    const reason = auditBlueprintIntegrity(record, observations).progress?.statusReason;
    assert.ok(reason && reason.length <= 300);
    assert.match(reason, /^Observed structural damage: 4\/4.*1 required empty cell\(s\) blocked \(rubble x1\)$/);
  });

  it("requires enough observed repairs before completing a reopened blueprint", async (t) => {
    for (const [label, size, breaches, remaining] of [
      ["small blueprint with one breach", 2, 1, 0],
      ["four to reopen and two to complete", 20, 4, 2],
      ["six to reopen and three to complete", 100, 6, 3],
      ["twelve to reopen and six to complete", 200, 12, 6],
    ] as const) {
      await t.test(label, async () => {
        const { tool, store } = toolWithClock();
        const blueprintId = "reopened-panels";
        const cells = Array.from({ length: size }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
        const observe = (holes: number) => cells.map((cell) => ({ ...cell, actual: cell.x < holes ? "empty" : "panel" }));
        await store.save({
          blueprintId, title: "Panels", cells, revision: 1, status: "in_progress",
          ...buildBlueprintMetadata(cells), updatedAt: 100,
        });
        parseBody(await tool.handler({ operation: "complete", blueprintId, observed: observe(0) }, CTX));
        parseBody(await tool.handler({ operation: "reconcile", blueprintId, observed: observe(breaches) }, CTX));
        const reopened = await store.get(blueprintId);
        assert.equal(reopened?.status, "in_progress");
        assert.equal(reopened?.progress?.completionBaseline?.intactSolidKeys.length, size);

        const insufficient = parseBody(await tool.handler({
          operation: "reconcile", blueprintId, observed: observe(remaining + 1),
        }, CTX));
        assert.partialDeepStrictEqual(insufficient, { canComplete: false });
        const refused = await tool.handler({ operation: "complete", blueprintId, observed: observe(remaining + 1) }, CTX);
        assert.equal(refused.status, "failed", refused.content);
        assert.equal(refused.metadata?.errorCode, "incomplete_blueprint");
        assert.partialDeepStrictEqual(JSON.parse(refused.content), {
          repair: { breachedBaselineSolids: remaining + 1, maxBreachedBaselineSolids: remaining },
        });
        const stillReopened = await store.get(blueprintId);
        assert.equal(stillReopened?.status, "in_progress");
        assert.deepEqual(stillReopened?.progress?.completionBaseline, reopened?.progress?.completionBaseline);

        const ready = parseBody(await tool.handler({
          operation: "next_batch", blueprintId, observed: observe(remaining),
        }, CTX));
        assert.partialDeepStrictEqual(ready, { canComplete: true });
        const completed = parseBody(await tool.handler({
          operation: "complete", blueprintId, observed: observe(remaining),
        }, CTX));
        assert.partialDeepStrictEqual(completed, { blueprint: { status: "completed" } });
        const rechecked = parseBody(await tool.handler({
          operation: "reconcile", blueprintId, observed: observe(remaining),
        }, CTX));
        assert.partialDeepStrictEqual(rechecked, { status: "completed" });
      });
    }
  });

  it("plans clearance repairs in the breached phase and retains distant vantage evidence", async () => {
    for (const mode of ["headroom", "horizontal", "combined"] as const) {
      const { tool, store } = toolWithClock();
      const blueprintId = "walk";
      const panels = Array.from({ length: 8 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
      const clearance = (mode === "headroom" ? [6] : [16, 17]).map((x) => ({ x, y: 1, z: 0, expect: "empty" }));
      const cells = [...panels, ...clearance];
      const call = (operation: string, args: Record<string, unknown>) => tool.handler({ operation, blueprintId, ...args }, CTX);
      parseBody(await call("define", { title: "Walk", cells, route: { phases: [
        { phaseId: "trim", title: "Trim", cells: panels.slice(0, 2) },
        { phaseId: "passage", title: "Passage", cells: cells.slice(2) },
      ] } }));
      const intact = cells.map((cell) => ({ ...cell, actual: cell.x === 0 ? "trim" : cell.expect }));
      parseBody(await call("complete", { observed: intact }));
      const blocked = intact.map((cell) => ({ ...cell, actual: cell.expect === "empty" ? "rubble"
        : mode === "combined" && cell.x >= 2 && cell.x <= 5 ? "empty" : cell.actual }));
      const repair = parseBody<{ batch: { action: string; x: number }[] }>(await call("next_batch", { observed: blocked }));
      assert.partialDeepStrictEqual(repair, { status: "in_progress", phase: { phaseId: "passage" } }, mode);
      assert.deepEqual(repair.batch.filter(({ action }) => action === "clear").map(({ x }) => x), clearance.map(({ x }) => x), mode);
      assert.ok(!repair.batch.some(({ x }) => x === 0), mode);
      const sampleX = clearance[0]!.x;
      const distant = parseBody(await call("next_batch", { actorPosition: { x: -10, y: 1, z: 0 },
        observed: [...blocked, ...[0, 1, 2].map((y) => ({ x: sampleX, y, z: 2, actual: y === 0 ? "panel" : "empty" }))],
      }));
      assert.partialDeepStrictEqual(distant, { candidateVantages: [{ x: sampleX, y: 1, z: 2 }] }, mode);
      const unseen = parseBody<{ batch: unknown[]; hint: string }>(await call("next_batch", { observed: [] }));
      assert.deepEqual(unseen.batch, [], mode);
      assert.match(unseen.hint, /[Rr]e-observe/, mode);
      const repaired = intact.map((cell) => ({ ...cell, actual: cell.expect }));
      parseBody(await call("reconcile", { observed: repaired }));
      const restored = await store.get(blueprintId);
      assert.equal(restored?.status, "completed", mode);
      assert.equal(restored?.statusReason, undefined, mode);
      assert.equal(restored?.progress?.statusReason, undefined, mode);
    }
  });

  it("uses the reopened record's reason for horizontal clearance repair", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "passage";
    const clearance = { x: 0, y: 0, z: 0, expect: "empty" };
    const panel = { x: 3, y: 0, z: 0, expect: "panel" };
    const call = (operation: string, args: Record<string, unknown>) => tool.handler({ operation, blueprintId, ...args }, CTX);
    parseBody(await call("define", { title: "Passage", cells: [clearance, panel], route: { phases: [
      { phaseId: "passage", title: "Passage", cells: [clearance] }, { phaseId: "frame", title: "Frame", cells: [panel] },
    ] } }));
    const occupied = { ...clearance, actual: "trim" };
    parseBody(await call("complete", { observed: [occupied, { ...panel, actual: "panel" }] }));
    const observed = [occupied, { ...panel, actual: "empty" }, { ...panel, y: -1, actual: "base" }];
    parseBody(await call("reconcile", { observed }));
    const record = await store.get(blueprintId);
    assert.ok(record?.progress && record.statusReason?.startsWith("Observed structural damage:"));
    await store.save({ ...record, progress: { ...record.progress, statusReason: "Observed clearance obstruction: prior inspection" } });
    const reads: number[] = [];
    const [planner] = createBlueprintTools({ store, readObservedRegion: async ({ min, max }) => {
      reads.push(min.x);
      return observed.filter(({ x }) => x >= min.x && x <= max.x)
        .map((cell) => ({ ...cell, status: "observed", empty: cell.actual === "empty" }));
    } });
    assert.partialDeepStrictEqual(parseBody(await planner!.handler({ operation: "next_batch", blueprintId }, CTX)), {
      phase: { phaseId: "frame" }, batch: [{ x: 3, action: "place_or_set" }],
    });
    assert.deepEqual(reads, [3], "inspect the breached frame on the first read");
  });

  it("requires whole-build integrity even after baseline breaches fall within repair tolerance", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "repair-integrity-floor";
    const cells = Array.from({ length: 20 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const observe = (holes: number) => cells.map((cell) => ({ ...cell, actual: cell.x < holes ? "empty" : "panel" }));
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells }, CTX));
    parseBody(await tool.handler({ operation: "complete", blueprintId, observed: observe(2) }, CTX));
    const damaged = parseBody(await tool.handler({ operation: "reconcile", blueprintId, observed: observe(6) }, CTX));
    assert.partialDeepStrictEqual(damaged, { status: "in_progress" });
    const refused = await tool.handler({ operation: "complete", blueprintId, observed: observe(3) }, CTX);
    assert.equal(refused.metadata?.errorCode, "incomplete_blueprint", refused.content);
    assert.partialDeepStrictEqual(JSON.parse(refused.content), {
      counts: { intactSolids: 17 }, limits: { minIntactSolids: 18 },
      repair: { breachedBaselineSolids: 1, maxBreachedBaselineSolids: 2, repairEvidence: true },
    });
  });

  it("repairs a regressed transformation before tolerated work in earlier phases", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const [plan] = createBlueprintTools({
      store,
      inPlaceTransformations: [{ from: ["soil"], to: "tilled_soil" }],
    });
    const blueprintId = "terrace";
    const surface = { x: 20, y: 0, z: 0, expect: "tilled_soil" };
    const otherSurfaces = [40, 60, 80].map((x) => ({ ...surface, x }));
    const panels = Array.from({ length: 7 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const clearance = { x: 20, y: 0, z: 2, expect: "empty" };
    const intact = [
      ...panels.map((cell) => ({ ...cell, actual: cell.x === 0 ? "trim" : "panel" })),
      ...[surface, ...otherSurfaces].map((cell) => ({ ...cell, actual: "tilled_soil" })),
      { ...clearance, actual: "fixture" },
    ];
    const callPlan = (operation: string, args: Record<string, unknown>) =>
      plan!.handler({ operation, blueprintId, ...args }, CTX);
    parseBody(await callPlan("define", {
      title: "Terrace", cells: [...panels, surface, clearance, ...otherSurfaces],
      route: { phases: [
        { phaseId: "panels", title: "Fit panels", cells: panels },
        { phaseId: "surface", title: "Finish surface", cells: [surface, clearance, panels[0]] },
        { phaseId: "other-surfaces", title: "Finish remaining surfaces", cells: otherSurfaces },
      ] },
    }));
    parseBody(await callPlan("complete", { observed: intact }));
    const regressed = { ...surface, actual: "soil" };
    const damaged = intact.map((cell) => cell.expect === "tilled_soil" ? { ...cell, actual: "soil" } : cell);
    const repair = parseBody<{ batch: readonly unknown[] }>(await callPlan("next_batch", { observed: damaged }));
    assert.partialDeepStrictEqual(repair, { status: "in_progress", phase: { phaseId: "surface" } });
    assert.deepEqual(repair.batch, [{ ...regressed, action: "transform_in_place" }]);
    const distant = parseBody(await callPlan("next_batch", {
      actorPosition: { x: 0.5, y: 1, z: 0.5 },
      observed: [...damaged, ...[-1, 0, 1].map((y) => ({ x: 22, y, z: 0, actual: y === -1 ? "panel" : "empty" }))],
    }));
    assert.partialDeepStrictEqual(distant, {
      batch: [],
      needsVantageCount: 1,
      needsVantageSample: [{ ...regressed, action: "transform_in_place", withinReach: false, reason: "out_of_reach" }],
      candidateVantages: [{ x: 22, y: 0, z: 0, reachableTargets: 1 }],
    });
    const sealed = [
      { x: 19, y: 0, z: 0 }, { x: 21, y: 0, z: 0 },
      { x: 20, y: -1, z: 0 }, { x: 20, y: 1, z: 0 },
      { x: 20, y: 0, z: -1 }, { x: 20, y: 0, z: 1 },
    ].map((cell) => ({ ...cell, actual: "panel" }));
    const blocked = parseBody<{ hint: string }>(await callPlan("next_batch", { observed: [...damaged, ...sealed] }));
    assert.partialDeepStrictEqual(blocked, {
      batch: [], needsVantageSample: [{ ...regressed, action: "transform_in_place", reason: "sealed" }],
    });
    assert.match(blocked.hint, /completely enclosed/);
    const unobserved = parseBody<{ hint: string }>(await callPlan("next_batch", { observed: [intact[0]] }));
    assert.partialDeepStrictEqual(unobserved, { phase: { phaseId: "surface" }, batch: [] });
    assert.match(unobserved.hint, /Re-observe the known breaches/);

    for (const [observed, repairEvidence] of [[[regressed], false], [damaged, true], [[intact[0]], true]] as const) {
      const refused = await callPlan("complete", { observed });
      assert.equal(refused.metadata?.errorCode, "incomplete_blueprint", refused.content);
      assert.partialDeepStrictEqual(JSON.parse(refused.content), { repair: { repairEvidence, breachedBaselineSolids: 4 } });
    }
    const restored = parseBody(await callPlan("complete", { observed: intact }));
    assert.partialDeepStrictEqual(restored, { blueprint: { status: "completed" } });
  });

  it("excludes unfinished transformations from a completion baseline", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const [plan] = createBlueprintTools({
      store,
      inPlaceTransformations: [{ from: ["soil"], to: "tilled_soil" }],
    });
    const blueprintId = "terrace";
    const cells = Array.from({ length: 14 }, (_, x) => ({ x, y: 0, z: 0, expect: x === 0 ? "tilled_soil" : "panel" }));
    parseBody(await plan!.handler({ operation: "define", blueprintId, title: "Terrace", cells }, CTX));
    const observed = cells.map((cell) => ({ ...cell, actual: cell.x === 0 ? "soil" : cell.x === 1 ? "trim" : "panel" }));
    parseBody(await plan!.handler({ operation: "complete", blueprintId, observed }, CTX));
    const baseline = (await store.get(blueprintId))?.progress?.completionBaseline;
    assert.equal(baseline?.intactSolidKeys.length, 13);
    assert.ok(baseline?.intactSolidKeys.includes("1,0,0"), "keep tolerated structural substitution");
    assert.ok(!baseline.intactSolidKeys.includes("0,0,0"), "exclude unfinished transformation");
  });

  it("repairs a legacy completion before revisiting earlier wrong-material roof cells", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "legacy-repair";
    const wall = { x: 0, y: 0, z: 0, expect: "wall" };
    const roof = { x: 1, y: 0, z: 0, expect: "roof" };
    const cells = [wall, roof];
    await store.save({
      blueprintId, revision: 1, title: "Legacy building", status: "completed",
      cells, ...buildBlueprintMetadata(cells), updatedAt: 500,
      route: { phases: [
        { phaseId: "roof", title: "Roof", cells: [roof] },
        { phaseId: "wall", title: "Wall", cells: [wall] },
      ] },
      progress: {
        blueprintId, revision: 1, status: "completed", totalCells: 2,
        matchedCells: 1, missingCells: 0, misplacedCells: 1, unobservedCells: 0,
        observedCellStatuses: { "0,0,0": "matched", "1,0,0": "misplaced" }, updatedAt: 500,
      },
    });
    const damaged = [{ ...wall, actual: "empty" }, { ...roof, actual: "trim" }];
    const batch = parseBody<{ batch: readonly unknown[] }>(
      await tool.handler({ operation: "next_batch", blueprintId, observed: damaged }, CTX)
    );
    assert.partialDeepStrictEqual(batch, {
      status: "in_progress", phase: { phaseId: "wall" }, batch: [{ ...wall, action: "place_or_set" }],
    });
    assert.partialDeepStrictEqual((await store.get(blueprintId))?.progress?.completionBaseline, {
      intactSolidKeys: ["0,0,0"], toleratedWrongMaterialCount: 1,
    });
    const occluded = parseBody(await tool.handler({
      operation: "next_batch", blueprintId, observed: [{ ...wall, status: "occluded" }, damaged[1]],
    }, CTX));
    assert.partialDeepStrictEqual(occluded, { phase: { phaseId: "wall" }, batch: [] });
    const repaired = [{ ...wall, actual: "wall" }, damaged[1]];
    const refused = await tool.handler({ operation: "complete", blueprintId, observed: repaired }, CTX);
    assert.equal(refused.metadata?.errorCode, "incomplete_blueprint", refused.content);
    assert.partialDeepStrictEqual(JSON.parse(refused.content), {
      counts: { matchedSolids: 1 }, limits: { minMatchedSolids: 2 }, repair: { breachedBaselineSolids: 0 },
    });
    const closed = parseBody(await tool.handler({
      operation: "complete", blueprintId, observed: [repaired[0], { ...roof, actual: "roof" }],
    }, CTX));
    assert.partialDeepStrictEqual(closed, {
      blueprint: { status: "completed" },
      completionBaseline: { intactSolidCount: 2, matchedSolidCount: 2, toleratedWrongMaterialCount: 0 },
    });
  });

  it("asks to re-observe unavailable breaches until the agent resumes full construction", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "partially-finished";
    const cells = Array.from({ length: 13 }, (_, x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const observed = cells.map((cell) => ({ ...cell, actual: cell.x === 12 ? "empty" : "panel" }));
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells, observed }, CTX));
    parseBody(await tool.handler({ operation: "complete", blueprintId, observed }, CTX));
    const damage = cells.slice(0, 4).map((cell) => ({ ...cell, actual: "empty" }));
    parseBody(await tool.handler({ operation: "reconcile", blueprintId, observed: damage }, CTX));

    const obscured = [...damage.map((cell) => ({ ...cell, status: "occluded" })), ...observed.slice(4)];
    const batch = parseBody(await tool.handler({ operation: "next_batch", blueprintId, observed: obscured }, CTX));
    assert.partialDeepStrictEqual(batch, {
      status: "in_progress", batch: [], hint: "Re-observe the known breaches before planning placements.",
    });
    parseBody(await tool.handler({ operation: "resume", blueprintId }, CTX));
    assert.equal((await store.get(blueprintId))?.progress?.completionBaseline, undefined);
    const resumed = parseBody(await tool.handler({ operation: "next_batch", blueprintId, observed: obscured }, CTX));
    assert.partialDeepStrictEqual(resumed, {
      status: "in_progress", batch: [{ x: 12, y: 0, z: 0, action: "place_or_set" }],
    });
  });

  it("rejects unknown blueprints and invalid completion reasons without changing the record", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "panels";
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Panels", cells: [{ x: 0, y: 0, z: 0, expect: "panel" }],
    }, CTX));
    const original = await store.list();
    for (const [label, args, errorCode] of [
      ["unknown blueprint", { blueprintId: "absent" }, "not_found"],
      ["blank reason", { blueprintId, reason: " " }, "invalid_arguments"],
      ["overlong reason", { blueprintId, reason: "x".repeat(301) }, "invalid_arguments"],
    ] as const) {
      const result = await tool.handler({ operation: "complete", ...args }, CTX);
      assert.equal(result.status, "failed", label);
      assert.equal(result.metadata?.errorCode, errorCode, label);
      assert.deepEqual(await store.list(), original, label);
    }
  });

  it("keeps fully matched abandoned blueprints abandoned", async (t) => {
    for (const operation of ["reconcile", "next_batch"] as const) {
      await t.test(operation, async () => {
        const { tool, store } = toolWithClock();
        const blueprintId = "abandoned-panel";
        const cell = { x: 0, y: 0, z: 0, expect: "panel" };
        parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panel", cells: [cell] }, CTX));
        parseBody(await tool.handler({ operation: "abandon", blueprintId }, CTX));
        parseBody(await tool.handler({ operation, blueprintId, observed: [{ ...cell, actual: "panel" }] }, CTX));
        assert.partialDeepStrictEqual(await store.get(blueprintId), {
          status: "abandoned",
          progress: { status: "abandoned", matchedCells: 1 },
        });
      });
    }
  });

  it("uses the fractional actor hitbox for clearance", async () => {
    const cells = [67, 68, 69].map((y) => ({ x: 72, y, z: 0, expect: "panel" }));
    for (const [label, radius, x, expected, skipped] of [
      ["centered in adjacent cell", undefined, 71.5, [67, 68, 69], 0],
      ["hitbox crosses cell boundary", undefined, 71.84, [69], 2],
      ["hitbox touches boundary", undefined, 71.7, [67, 68, 69], 0],
      ["configured narrower hitbox", 0.1, 71.84, [67, 68, 69], 0],
    ] as const) {
      const [tool] = createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(),
        ...(radius === undefined ? {} : { actorHorizontalRadius: radius }),
      });
      const blueprintId = "hitbox";
      parseBody(await tool!.handler({ operation: "define", blueprintId, title: "Hitbox", cells }, CTX));
      const result = parseBody<{ batch: Array<{ y: number }>; actorOverlapSkipped?: number }>(
        await tool!.handler({
          operation: "next_batch", blueprintId, actorPosition: { x, y: 67, z: 0.5 },
          observed: [
            ...cells.map((cell) => ({ ...cell, actual: "empty" })),
            ...cells.map((cell) => ({ ...cell, x: 73, actual: "beam" })),
          ],
        }, CTX)
      );
      assert.deepEqual(result.batch.map((cell) => cell.y), expected, label);
      assert.equal(result.actorOverlapSkipped ?? 0, skipped, label);
    }
    for (const actorHorizontalRadius of [-0.01, 2.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(), actorHorizontalRadius,
      }), /actorHorizontalRadius/, String(actorHorizontalRadius));
    }
  });

  it("chains three waves from a far anchor toward the eye within the requested batch size", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "suspended-row";
    const cells = [1, 2, 3].map((x) => ({ x, y: 3, z: 0, expect: "panel" }));
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Suspended row", cells,
    }, CTX));
    for (const [label, maxCells, eye, expected] of [
      ["three visible waves", 3, { actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 } }, [3, 2, 1]],
      ["capped batch", 2, { actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 } }, [3, 2]],
      ["connectivity alone", 3, {}, [3, 2, 1]],
      ["chained faces face away", 3, { actorEyePosition: { x: 4.5, y: 2.62, z: 0.5 } }, []],
    ] as const) {
      const result = parseBody<{
        batch: Array<{ x: number; support: { x: number }; face: string; chainedFromBatch?: boolean }>;
        hint: string;
      }>(await tool.handler({
        operation: "next_batch", blueprintId, maxCells, ...eye,
        observed: [{ x: 4, y: 3, z: 0, actual: "beam" }, ...cells.map((cell) => ({ ...cell, actual: "empty" }))],
      }, CTX));
      assert.deepEqual(result.batch.map((cell) => cell.x), expected, label);
      assert.deepEqual(result.batch.map((cell) => cell.support.x), [4, 3, 2].slice(0, expected.length), label);
      assert.deepEqual(result.batch.map((cell) => cell.chainedFromBatch), [undefined, true, true].slice(0, expected.length), label);
      assert.ok(result.batch.every((cell) => cell.face === "west"), label);
      if (expected.length > 0) {
        assert.match(result.hint, /capability__list.*in order in one batch call.*may omit support and face hints/, label);
      }
    }
  });

  it("places farther cells first when a nearer placement in the same chained wave would block them", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "chained-sightlines";
    const cells = ([[4, 1], [2, 2], [3, 1], [2, 1]] as const)
      .map(([x, z]) => ({ x, y: 3, z, expect: "panel" }));
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Chained sightlines", cells,
    }, CTX));
    const result = parseBody<{ batch: Array<{ x: number; z: number; chainedFromBatch?: boolean }> }>(
      await tool.handler({
        operation: "next_batch", blueprintId, reachLimit: 7,
        actorEyePosition: { x: 0.5, y: 3.5, z: 0.5 },
        observed: [
          { x: 5, y: 3, z: 1, actual: "beam" },
          { x: 2, y: 3, z: 3, actual: "beam" },
          ...cells.map((cell) => ({ ...cell, actual: "empty" })),
        ],
      }, CTX)
    );
    assert.deepEqual(result.batch.map(({ x, z, chainedFromBatch }) => [x, z, chainedFromBatch]), [
      [4, 1, undefined], [2, 2, undefined], [3, 1, true], [2, 1, true],
    ]);
  });

  it("rechecks ordered Wave-1 sightlines and uses an alternate visible face if available", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "stepped-row";
    const cells = [{ x: 0, y: 1, z: 0, expect: "panel" }, { x: 0, y: 2, z: 1, expect: "panel" }];
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Stepped row", cells }, CTX));
    for (const [label, alternative, faces, needsVantageCount] of [
      ["first placement blocks the only support", [], ["up"], 1],
      ["upper face is still visible", [{ x: 0, y: 3, z: 1, actual: "beam" }], ["up", "down"], undefined],
    ] as const) {
      const result = parseBody<{ batch: Array<{ face: string }>; needsVantageCount?: number }>(
        await tool.handler({
          operation: "next_batch", blueprintId, reachLimit: 5, actorEyePosition: { x: 0.5, y: 1.2, z: -2.5 },
          observed: [
            ...cells.map((cell) => ({ ...cell, actual: "empty" })),
            { x: 0, y: 0, z: 0, actual: "beam" },
            { x: 0, y: 2, z: 2, actual: "beam" },
            ...alternative,
          ],
        }, CTX)
      );
      assert.deepEqual(result.batch.map((cell) => cell.face), faces, label);
      assert.equal(result.needsVantageCount, needsVantageCount, label);
    }
  });

  it("clears wrong-material cells in Stage 1 and chains Stage 2 placements only from supporting labels", async () => {
    for (const [expect, placeActions] of [
      ["panel", ["place_or_set", "place_or_set"]],
      ["cover", ["place_or_set"]],
    ] as const) {
      const [tool] = createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(), nonSupportingLabels: ["cover", "fixture"],
      });
      const blueprintId = "replacement";
      const replacement = { x: 3, y: 3, z: 0, expect };
      const missing = { x: 2, y: 3, z: 0, expect: "panel" };
      parseBody(await tool!.handler({
        operation: "define", blueprintId, title: "Replacement", cells: [replacement, missing],
      }, CTX));
      const clearStage = parseBody<{ batchMode?: string; batch: Array<{ action: string }> }>(
        await tool!.handler({
          operation: "next_batch", blueprintId,
          actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 },
          observed: [
            { ...replacement, actual: "fixture" }, { ...missing, actual: "empty" },
            { x: 4, y: 3, z: 0, actual: "beam" },
          ],
        }, CTX)
      );
      assert.equal(clearStage.batchMode, "clear", expect);
      assert.deepEqual(clearStage.batch.map(({ action }) => action), ["clear"], expect);
      const placeStage = parseBody<{ batchMode?: string; batch: Array<{ action: string; chainedFromBatch?: boolean; support?: unknown }> }>(
        await tool!.handler({
          operation: "next_batch", blueprintId,
          actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 },
          observed: [
            { ...replacement, actual: "empty" }, { ...missing, actual: "empty" },
            { x: 4, y: 3, z: 0, actual: "beam" },
          ],
        }, CTX)
      );
      assert.equal(placeStage.batchMode, "place", expect);
      assert.deepEqual(placeStage.batch.map(({ action }) => action), placeActions, expect);
      if (expect === "panel") {
        assert.partialDeepStrictEqual(placeStage.batch[1], { chainedFromBatch: true, support: { x: 3, y: 3, z: 0 } });
      }
    }
  });

  it("rejects malformed in-place transformation declarations", () => {
    const cases: Array<[string, unknown]> = [
      ["invalid list", null],
      ["invalid entry", [null]],
      ["target is not a string", [{ from: ["soil"], to: 5 }]],
      ["blank target", [{ from: ["soil"], to: " " }]],
      ["empty target", [{ from: ["soil"], to: " empty " }]],
      ["source is not an array", [{ from: "soil", to: "tilled_soil" }]],
      ["empty source list", [{ from: [], to: "tilled_soil" }]],
      ["source is not a string", [{ from: ["soil", 5], to: "tilled_soil" }]],
      ["blank source", [{ from: [" "], to: "tilled_soil" }]],
      ["empty source", [{ from: [" empty "], to: "tilled_soil" }]],
      ["source equals target", [{ from: ["soil", " tilled_soil "], to: "tilled_soil" }]],
    ];
    for (const [label, inPlaceTransformations] of cases) {
      assert.throws(() => createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(),
        inPlaceTransformations: inPlaceTransformations as readonly BlueprintInPlaceTransformation[],
      }), { name: "BlueprintInputError" }, label);
    }
    for (const placeWhenEmpty of [null, "", " soil ", "turf"]) {
      assert.throws(() => createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(),
        inPlaceTransformations: [
          { from: ["turf"], to: "tilled_soil" },
          { from: ["soil"], to: "tilled_soil", placeWhenEmpty: placeWhenEmpty as string },
        ],
      }), { name: "BlueprintInputError", message: /^inPlaceTransformations\[1\]\.placeWhenEmpty\b/ },
      String(placeWhenEmpty));
    }
  });

  it("rejects invalid equivalent material groups at tool creation", () => {
    const store = createInMemorySpatialBlueprintStore();
    const inPlaceTransformations = [{ from: ["soil", "turf"], to: "tilled_soil" }];
    for (const [label, groups, message] of [
      ["non-array groups", null, /^equivalentMaterialGroups must be an array/],
      ["non-record group", [null], /\[0\] must be an object/],
      ["non-array members", [{ members: "soil" }], /members must be an array/],
      ["one member", [{ members: ["soil"] }], /members must be an array of at least two/],
      ...[42, "", " ", " turf ", "empty"].map(member =>
        [`invalid member ${JSON.stringify(member)}`, [{ members: ["soil", member] }], /members\[1\] must be a non-empty trimmed label/] as const),
      ["duplicate in group", [{ members: ["soil", "soil"] }], /\[0\]\.members\[1\] duplicates/],
      ["overlapping groups", [{ members: ["soil", "turf"] }, { members: ["peat", "turf"] }], /\[1\]\.members\[1\] duplicates/],
      ...[null, " soil ", "peat"].map(placeWith =>
        [`invalid placeWith ${JSON.stringify(placeWith)}`, [{ members: ["soil", "turf"], placeWith }], /placeWith must be a non-empty trimmed label in members/] as const),
      ["transformation target", [{ members: ["soil", "tilled_soil"] }], /inPlaceTransformations target "tilled_soil"/],
    ] as const) {
      assert.throws(() => createBlueprintTools({
        store, inPlaceTransformations,
        equivalentMaterialGroups: groups as readonly BlueprintEquivalentMaterialGroup[],
      }), { name: "BlueprintInputError", message }, label);
    }
  });

  it("reconciles equivalent materials as matched through completion and integrity audits", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const equivalentMaterialGroups = [{ members: ["soil", "turf"], placeWith: "soil" }];
    const inPlaceTransformations = [{ from: ["soil", "turf"], to: "tilled_soil", placeWhenEmpty: "soil" }];
    const [plan] = createBlueprintTools({ store, equivalentMaterialGroups, inPlaceTransformations });
    const blueprintId = "garden";
    const cells = ["turf", "soil", "tilled_soil"].map((expect, x) => ({ x, y: 0, z: 0, expect }));
    const callPlan = async <T>(operation: string, args: Record<string, unknown>) =>
      parseBody<T>(await plan!.handler({ operation, blueprintId, ...args }, CTX));
    await callPlan("define", { title: "Garden", cells, route: {
      phases: [{ phaseId: "ground", title: "Prepare the ground", cells }],
    } });
    const observed = ["soil", "turf", "tilled_soil"].map((actual, x) =>
      ({ ...cells[x]!, actual, empty: false, status: "observed" as const }));
    const reconciled = await callPlan<ReturnType<typeof reconcileBlueprintData>>("reconcile", { observed });
    assert.partialDeepStrictEqual(reconciled, {
      complete: true,
      counts: { total: 3, matched: 3, missing: 0, misplaced: 0, unobserved: 0 },
      materialProgress: {
        soil: { total: 2, matched: 2, remaining: 0 },
        tilled_soil: { total: 1, matched: 1, remaining: 0 },
      },
      phaseProgress: [{ phaseId: "ground", status: "completed", matched: 3 }],
    });
    await callPlan("complete", { observed });
    const completed = await store.get(blueprintId);
    assert.ok(completed);
    assert.partialDeepStrictEqual(completed, { status: "completed", progress: {
      observedCellStatuses: { "0,0,0": "matched", "1,0,0": "matched", "2,0,0": "matched" },
      completionBaseline: { matchedSolidCount: 3, intactSolidKeys: ["0,0,0", "1,0,0", "2,0,0"] },
    } });

    const transformations = compileBlueprintInPlaceTransformations(inPlaceTransformations);
    const auditOptions = {
      inPlaceTransformations: transformations,
      equivalentMaterials: compileBlueprintEquivalentMaterials(equivalentMaterialGroups, transformations),
    };
    for (const [actual, degraded, breachedSolidCount] of [
      ["tilled_soil", false, 0],
      ["soil", true, 1],
      ["turf", true, 1],
    ] as const) {
      const audit = auditBlueprintIntegrity(
        completed, [...observed.slice(0, 2), { ...observed[2]!, actual }], auditOptions,
      );
      assert.partialDeepStrictEqual(audit, { degraded, baselineSolidCount: 3, breachedSolidCount }, actual);
      if (degraded) {
        assert.deepEqual(audit.breachedCells, [cells[2]], actual);
        assert.partialDeepStrictEqual(audit.progress, {
          observedCellStatuses: { "0,0,0": "matched", "1,0,0": "matched", "2,0,0": "misplaced" },
          observedInPlaceTransforms: { "2,0,0": true },
        }, actual);
      }
    }
  });

  it("uses equivalent material placement labels while keeping transformations directional", async () => {
    const [plan] = createBlueprintTools({
      store: createInMemorySpatialBlueprintStore(),
      equivalentMaterialGroups: [{ members: ["soil", "turf"], placeWith: "soil" }, { members: ["ore", "nodule"] }],
      inPlaceTransformations: [{ from: ["soil", "turf"], to: "tilled_soil", placeWhenEmpty: "soil" }],
    });
    const blueprintId = "surface";
    for (const [expect, actual, action, placement, targetExpect, inPlaceTransform] of [
      ["turf", "empty", "place_or_set", "soil", undefined, undefined],
      ["turf", "gravel", "clear", "soil", undefined, undefined],
      ["turf", "tilled_soil", "clear", "soil", undefined, undefined],
      ["soil", "tilled_soil", "clear", "soil", undefined, undefined],
      ["ore", "empty", "place_or_set", "ore", undefined, undefined],
      ["tilled_soil", "empty", "place_or_set", "soil", "tilled_soil", undefined],
      ["tilled_soil", "soil", "transform_in_place", "tilled_soil", undefined, true],
      ["tilled_soil", "turf", "transform_in_place", "tilled_soil", undefined, true],
    ] as const) {
      const label = `${actual} to ${expect}`;
      const cell = { x: 0, y: 1, z: 0, expect };
      parseBody(await plan!.handler({ operation: "define", blueprintId, title: "Surface", cells: [cell] }, CTX));
      const observed = [{ ...cell, actual }, { x: 0, y: 0, z: 0, actual: "footing" }];
      const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await plan!.handler({ operation: "reconcile", blueprintId, observed }, CTX),
      );
      if (actual !== "empty") {
        assert.partialDeepStrictEqual(reconciled.misplaced, [{ ...cell, expect: expect === "turf" ? "soil" : expect,
          actual, reason: "wrong_material" }], label);
        assert.equal(reconciled.misplaced[0]?.inPlaceTransform, inPlaceTransform, label);
      }
      const { batch } = parseBody<{ batch: Array<Record<string, unknown>> }>(
        await plan!.handler({ operation: "next_batch", blueprintId, observed }, CTX),
      );
      assert.partialDeepStrictEqual(batch, [{ ...cell, action, actual, expect: placement }], label);
      assert.equal(batch[0]?.targetExpect, targetExpect, label);
    }
  });

  it("places a configured base before transforming, using the base's actual support", async () => {
    for (const [label, first, nonSupportingLabels, expectedMaterials] of [
      ["supported base in both waves", "tilled_soil", [], ["soil", "soil", "soil"]],
      ["unsupported ready base", "tilled_soil", ["soil"], ["soil"]],
      ["unsupported chained base", "panel", ["soil"], ["panel", "soil"]],
    ] as const) {
      const [plan] = createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(), nonSupportingLabels,
        inPlaceTransformations: [{ from: ["soil"], to: "tilled_soil", placeWhenEmpty: "soil" }],
      });
      const blueprintId = "surface";
      const cells = [first, "tilled_soil", "tilled_soil"].map((expect, x) => ({ x, y: 1, z: 0, expect }));
      const callPlan = async (operation: string, args: Record<string, unknown>) =>
        parseBody<{ batch: Array<{ expect: string; targetExpect?: string; chainedFromBatch?: boolean }> }>(
          await plan!.handler({ operation, blueprintId, ...args }, CTX)
        );
      await callPlan("define", { title: "Surface", cells });
      const support = { x: 0, y: 0, z: 0, actual: "footing" };
      const observed = cells.map((cell) => ({ ...cell, actual: "empty" }));
      const { batch } = await callPlan("next_batch", { observed: [support, ...observed] });
      assert.deepEqual(batch.map(({ expect }) => expect), expectedMaterials, label);
      assert.deepEqual(batch.map(({ targetExpect }) => targetExpect),
        expectedMaterials.map((material) => material === "soil" ? "tilled_soil" : undefined), label);
      assert.deepEqual(batch.map(({ chainedFromBatch }) => chainedFromBatch),
        [undefined, true, true].slice(0, expectedMaterials.length), label);
      const placed = observed.map((cell, i) => ({ ...cell, actual: expectedMaterials[i] ?? "empty" }));
      const followUp = await callPlan("next_batch", { observed: [support, ...placed] });
      const soilIndex = first === "panel" ? 1 : 0;
      assert.partialDeepStrictEqual(followUp.batch[0], {
        ...cells[soilIndex], actual: "soil", action: "transform_in_place",
      }, label);
      const wrongNonSource = await callPlan("next_batch", {
        observed: [support, ...cells.map((cell, i) => ({ ...cell, actual: i === soilIndex ? "gravel" : expectedMaterials[i] ?? "empty" }))],
      });
      assert.partialDeepStrictEqual(wrongNonSource.batch[0], {
        ...cells[soilIndex], expect: "soil", targetExpect: "tilled_soil", actual: "gravel", action: "clear",
      }, `${label}: wrong non-source block clears in Stage 1 with placeWhenEmpty target`);
    }
  });

  it("rejects malformed clearance and fluid labels with the invalid option path", () => {
    for (const option of ["toleratedEmptyLabels", "fluidLabels"] as const) {
      for (const [label, value, index] of [
        ["non-array", "fixture", undefined], ["non-string", ["fixture", 5], 1],
        ["empty string", [""], 0], ["blank string", [" "], 0],
        ["untrimmed string", [" fixture "], 0], ["reserved label", ["empty"], 0],
      ] as const) {
        const message = index === undefined ? `${option} must be an array` :
          `${option}[${index}] must be a non-empty trimmed label other than "empty"`;
        assert.throws(() => createBlueprintTools({ store: createInMemorySpatialBlueprintStore(), [option]: value }),
          { name: "BlueprintInputError", message }, `${option}: ${label}`);
      }
    }
  });

  it("classifies direct transformations and uses the resulting material for placement support", async () => {
    const [tool] = createBlueprintTools({
      store: createInMemorySpatialBlueprintStore(),
      nonSupportingLabels: ["cover", "fixture", "fluid"],
      inPlaceTransformations: [
        { from: [" soil ", "turf"], to: " tilled_soil " },
        { from: ["fixture"], to: "tilled_soil" },
        { from: ["soil"], to: "cover" },
      ],
    });
    for (const [actual, expect, inPlace, actions] of [
      ["soil", "tilled_soil", true, ["transform_in_place", "place_or_set"]],
      ["turf", "tilled_soil", true, ["transform_in_place", "place_or_set"]],
      ["fixture", "tilled_soil", true, ["transform_in_place", "place_or_set"]],
      ["soil", "cover", true, ["transform_in_place"]],
      ["soil", "fluid", false, ["clear"]],
      ["coarse_soil", "tilled_soil", false, ["clear"]],
    ] as const) {
      const label = `${actual} to ${expect}`;
      const blueprintId = "conversion";
      const target = { x: 3, y: 3, z: 0, expect };
      const missing = { x: 2, y: 3, z: 0, expect: "panel" };
      parseBody(await tool!.handler({
        operation: "define", blueprintId, title: "Conversion", cells: [target, missing],
      }, CTX));
      const args = {
        blueprintId,
        actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 },
        observed: [{ ...target, actual }, { ...missing, actual: "empty" }],
      };
      const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await tool!.handler({ operation: "reconcile", ...args }, CTX)
      );
      assert.partialDeepStrictEqual(reconciled.misplaced, [{ ...target, actual, reason: "wrong_material" }], label);
      assert.equal(reconciled.misplaced[0]?.inPlaceTransform, inPlace ? true : undefined, label);
      const { batch, hint } = parseBody<{ batch: Array<{ action: string; support?: unknown }>; hint: string }>(
        await tool!.handler({ operation: "next_batch", ...args }, CTX)
      );
      assert.deepEqual(batch.map(({ action }) => action), actions, label);
      if (actions.length === 2) {
        assert.partialDeepStrictEqual(batch[1], { ...missing, support: { x: 3, y: 3, z: 0 } }, label);
      }
      if (inPlace) {
        assert.match(hint, /transform_in_place.*without raw block placement or clearing to empty first/, label);
      } else {
        assert.match(hint, /Clear stage:/, label);
      }
    }
  });

  it("describes only the interactions in the current next_batch placement steps", async () => {
    const [plan] = createBlueprintTools({
      store: createInMemorySpatialBlueprintStore(), fluidLabels: ["liquid"],
      inPlaceTransformations: [{ from: ["loam"], to: "seedbed" }],
    });
    const blueprintId = "interaction-hints";
    const cells = ["seedbed", "liquid", "panel"].map((expect, x) => ({ x, y: 1, z: 0, expect }));
    parseBody(await plan!.handler({ operation: "define", blueprintId, title: "Plot", cells }, CTX));
    for (const [label, surface, fluid, maxCells, targets, transformHint, fluidHint] of [
      ["plain solid", "seedbed", "liquid", 3, ["panel"], false, false],
      ["in-place conversion", "loam", "liquid", 3, ["seedbed", "panel"], true, false],
      ["fluid placement", "seedbed", "empty", 3, ["liquid", "panel"], false, true],
      ["both interactions", "loam", "empty", 3, ["seedbed", "liquid", "panel"], true, true],
      ["fluid beyond batch limit", "loam", "empty", 1, ["seedbed"], true, false],
      ["clearing a fluid site", "loam", "debris", 3, ["liquid"], false, false],
    ] as const) {
      const observed = [surface, fluid, "empty"].flatMap((actual, x) => [
        { x, y: 1, z: 0, actual }, { x, y: 0, z: 0, actual: "support" },
      ]);
      const { batch, hint } = parseBody<{ batch: Array<{ expect: string }>; hint: string }>(
        await plan!.handler({ operation: "next_batch", blueprintId, observed, maxCells }, CTX),
      );
      assert.deepEqual(batch.map(({ expect }) => expect), targets, label);
      if (transformHint) assert.match(hint, /transform_in_place.*tool or item in place/, label);
      else assert.doesNotMatch(hint, /transform_in_place|tool or item/, label);
      if (fluidHint) assert.match(hint, /fluid targets.*fluid item or container.*solid block placement/i, label);
      else assert.doesNotMatch(hint, /fluid|container/i, label);
    }
  });

  it("waits for required overhead clearance before transforming a cell", async () => {
    const overhead = { x: 0, y: 71, z: 0, expect: "empty" };
    const surface = { x: 0, y: 70, z: 0, expect: "tilled_soil" };
    const above = { x: 0.5, y: 73.5, z: 0.5 };
    const beside = { x: -1.5, y: 70.5, z: 0.5 };
    for (const nonSupportingLabels of [[], ["cover"]]) {
      const [tool] = createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(), nonSupportingLabels,
        inPlaceTransformations: [{ from: ["turf"], to: "tilled_soil" }],
      });
      const blueprintId = "covered-surface";
      parseBody(await tool!.handler({
        operation: "define", blueprintId, title: "Covered surface", cells: [overhead, surface],
      }, CTX));
      for (const [label, actorEyePosition, reachLimit, actual, expectedBatch, expectedDeferred] of [
        ["both reachable", above, 4.2, "cover", [[71, "clear", true]], []],
        ["only surface reachable", beside, 2.1, "cover", [], [[71, "clear", false, "out_of_reach"]]],
        ["both out of reach", beside, 1, "cover", [], [[71, "clear", false, "out_of_reach"]]],
        ["overhead already empty", above, 4.2, "empty", [[70, "transform_in_place", true]], []],
      ] as const) {
        const { batch, needsVantageSample = [] } = parseBody<{
          batch: Array<{ y: number; action: string; withinReach?: boolean }>;
          needsVantageSample?: Array<{ y: number; action: string; withinReach?: boolean; reason?: string }>;
        }>(
          await tool!.handler({
            operation: "next_batch", blueprintId, actorEyePosition, reachLimit,
            observed: [{ ...overhead, actual }, { ...surface, actual: "turf" }],
          }, CTX)
        );
        assert.deepEqual(
          batch.map(({ y, action, withinReach }) => [y, action, withinReach]),
          expectedBatch,
          `${nonSupportingLabels.length === 0 ? "solid" : "non-supporting"} cover, ${label}`
        );
        assert.deepEqual(
          needsVantageSample.map(({ y, action, withinReach, reason }) => [y, action, withinReach, reason]),
          expectedDeferred,
          `${nonSupportingLabels.length === 0 ? "solid" : "non-supporting"} cover deferred, ${label}`
        );
      }
    }
  });

  it("keeps non-supporting labels in reconciliation without using them as supports or occluders", async () => {
    for (const [label, labels, expected, hint] of [
      ["default solids", [], [1], 1],
      ["injected cover", ["cover"], [4], 0],
    ] as const) {
      const [tool] = createBlueprintTools({
        store: createInMemorySpatialBlueprintStore(), nonSupportingLabels: labels,
      });
      const blueprintId = "cover";
      parseBody(await tool!.handler({
        operation: "define", blueprintId, title: "Cover",
        cells: [
          { x: 0, y: 0, z: 3, expect: "empty" },
          { x: 1, y: 1, z: 0, expect: "panel" },
          { x: 4, y: 1, z: 0, expect: "panel" },
        ],
      }, CTX));
      const args = {
        blueprintId, actorEyePosition: { x: 4.5, y: 3.5, z: 0.5 }, reachLimit: 6,
        observed: [
          { x: 0, y: 0, z: 3, actual: "cover" },
          { x: 1, y: 1, z: 0, actual: "empty" },
          { x: 1, y: 0, z: 0, actual: "cover" },
          { x: 4, y: 1, z: 0, actual: "empty" },
          { x: 4, y: 0, z: 0, actual: "base" },
          { x: 4, y: 2, z: 0, actual: "cover" },
        ],
      };
      const result = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await tool!.handler({ operation: "reconcile", ...args }, CTX)
      );
      assert.equal(result.misplaced[0]?.actual, "cover", label);
      assert.deepEqual(result.constructionAnalysis.readyNow.map((cell) => cell.x), expected, label);
      const clearBatch = parseBody<{ batchMode?: string; batch: Array<{ x: number; action: string }> }>(
        await tool!.handler({ operation: "next_batch", ...args }, CTX)
      );
      assert.equal(clearBatch.batchMode, "clear", label);
      assert.deepEqual(clearBatch.batch.map(({ x, action }) => [x, action]), [[0, "clear"]], label);
      const clearedArgs = {
        ...args,
        observed: args.observed.map((obs) => obs.x === 0 ? { ...obs, actual: "empty" } : obs),
      };
      const batch = parseBody<{ batchMode?: string; batch: Array<{ x: number; action: string }>; needsVantageCount?: number }>(
        await tool!.handler({ operation: "next_batch", ...clearedArgs }, CTX)
      );
      assert.equal(batch.batchMode, "place", label);
      assert.deepEqual(batch.batch.filter((cell) => cell.action === "place_or_set").map((cell) => cell.x), expected, label);
      assert.equal(batch.needsVantageCount ?? 0, hint, label);
    }
  });

  it("lists cleanup from the top down and defers the overlapping standing support", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "scaffolding";
    const footing = { x: 72, y: 66, z: 0, expect: "empty" };
    const pillar = [66, 67, 68, 69, 70, 71].map((y) => ({ x: 74, y, z: 0, expect: "empty" }));
    const cells = [footing, ...pillar];
    const observed = cells.map((cell) => ({ ...cell, actual: "temporary" }));
    parseBody(await tool.handler({ operation: "define", blueprintId, title: "Scaffolding", cells }, CTX));
    const reconciled = parseBody<ReturnType<typeof reconcileBlueprintData>>(
      await tool.handler({ operation: "reconcile", blueprintId, observed }, CTX)
    );
    assert.deepEqual(reconciled.misplaced.map(({ x, y }) => [x, y]), [
      [72, 66], [74, 66], [74, 67], [74, 68], [74, 69], [74, 70], [74, 71],
    ]);
    for (const [label, snapshot, reachLimit, expectedBatch, expectedDeferred] of [
      ["pillar stands", observed, 8, [[74, 71], [74, 70], [74, 69], [74, 68], [74, 67], [74, 66]], []],
      ["top outside reach", observed.slice(1), 4, [], [[74, 71], [74, 70]]],
      ["footing only", [{ ...footing, actual: "temporary" }], 8, [[72, 66]], []],
    ] as const) {
      const result = parseBody<{
        batch: Array<{ x: number; y: number; action: string; withinReach?: boolean }>;
        needsVantageSample?: Array<{ x: number; y: number; action: string; withinReach?: boolean; reason?: string }>;
      }>(
        await tool.handler({
          operation: "next_batch", blueprintId, observed: snapshot,
          actorPosition: { x: 71.84, y: 67, z: 0.5 }, reachLimit,
        }, CTX)
      );
      assert.deepEqual(result.batch.map(({ x, y }) => [x, y]), expectedBatch, label);
      assert.ok(result.batch.every(({ action }) => action === "clear"), label);
      if (label === "top outside reach") {
        assert.deepEqual(
          (result.needsVantageSample ?? []).map(({ x, y }) => [x, y]),
          expectedDeferred,
          label
        );
        assert.ok(
          (result.needsVantageSample ?? []).every((cell) => cell.action === "clear" && cell.withinReach === false && cell.reason === "out_of_reach"),
          label
        );
      }
    }
  });

  it("uses the sightlines left by earlier cleanup steps", async (t) => {
    for (const [label, frontExpected, frontActual, actions, occluded] of [
      ["clearing the front exposes the rear", "empty", "temporary", ["clear", "clear"], false],
      ["clearing a wrong-material fixture also exposes the rear", "panel", "fixture", ["clear", "clear"], false],
    ] as const) {
      await t.test(label, async () => {
        const [tool] = createBlueprintTools({
          store: createInMemorySpatialBlueprintStore(),
          nonSupportingLabels: ["fixture"],
        });
        const blueprintId = "layered-cleanup";
        const front = { x: 1, y: 70, z: 0, expect: frontExpected };
        const rear = { x: 2, y: 70, z: 0, expect: "empty" };
        parseBody(await tool!.handler({
          operation: "define", blueprintId, title: "Layered cleanup", cells: [front, rear],
        }, CTX));
        const result = parseBody<{
          batch: Array<{ x: number; action: string }>;
          needsVantageSample?: Array<{ x: number; reason: string }>;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId,
          actorEyePosition: { x: 0.5, y: 70.5, z: 0.5 },
          observed: [{ ...front, actual: frontActual }, { ...rear, actual: "temporary" }],
        }, CTX));
        assert.deepEqual(result.batch.map(({ x, action }) => [x, action]),
          actions.map((action, index) => [index + 1, action]));
        assert.deepEqual(result.needsVantageSample?.map(({ x, reason }) => [x, reason]),
          occluded ? [[2, "occluded"]] : undefined);
      });
    }
  });

  it("routes hidden cleanup to needsVantage and ranks only confirmed standing cells", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "behind-wall";
    const target = { x: 0, y: 2, z: 0, expect: "empty" };
    const unknown = { x: 0, y: 3, z: 0, expect: "empty" };
    const missing = { x: 0, y: 2, z: -1, expect: "panel" };
    const wall = { x: 1, y: 2, z: 0, actual: "wall" };
    const stances = [-1, -2, -3, -4].flatMap((x) => [
      { x, y: 0, z: 0, actual: "floor" },
      { x, y: 1, z: 0, actual: "empty" },
      { x, y: 2, z: 0, actual: "empty" },
    ]);
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Behind wall",
      cells: [target, unknown, missing, { x: -2, y: 2, z: 0, expect: "panel" }],
      route: { phases: [{ phaseId: "cleanup", title: "Cleanup", cells: [target, unknown, missing] }] },
    }, CTX));
    for (const [label, actorX, batch, vantages] of [
      ["adjacent wall blocks the only front face", 3.5, [], [
        { x: -1, y: 1, z: 0, reachableTargets: 1, distanceFromActor: 4 },
        { x: -3, y: 1, z: 0, reachableTargets: 1, distanceFromActor: 6 },
        { x: -4, y: 1, z: 0, reachableTargets: 1, distanceFromActor: 7 },
      ]],
      ["opposite side has visible faces", -2.5, ["clear"], undefined],
    ] as const) {
      const result = parseBody<{
        batch: Array<{ action: string }>;
        needsVantageSample?: Array<{ reason: string }>;
        needsVantageCount?: number;
        candidateVantages?: unknown[];
      }>(await tool.handler({
        operation: "next_batch", blueprintId,
        observed: [
          { ...target, actual: "temporary" }, wall,
          { ...missing, actual: "empty" }, { x: 1, y: 2, z: -1, actual: "beam" }, ...stances,
        ],
        actorPosition: { x: actorX, y: 1, z: 0.5 },
        actorEyePosition: { x: actorX, y: 2.62, z: 0.5 },
      }, CTX));
      assert.deepEqual(result.batch.map(({ action }) => action), batch, label);
      assert.equal(result.needsVantageCount, batch.length === 0 ? 1 : undefined, label);
      assert.equal(result.needsVantageSample?.[0]?.reason, batch.length === 0 ? "occluded" : undefined, label);
      assert.deepEqual(result.candidateVantages, vantages, label);
    }
    const stage2 = parseBody<{ batchMode?: string; batch: Array<{ action: string }> }>(await tool.handler({
      operation: "next_batch", blueprintId,
      observed: [
        { ...target, actual: "empty" }, wall,
        { ...missing, actual: "empty" }, { x: 1, y: 2, z: -1, actual: "beam" }, ...stances,
      ],
      actorPosition: { x: -2.5, y: 1, z: 0.5 },
      actorEyePosition: { x: -2.5, y: 2.62, z: 0.5 },
    }, CTX));
    assert.equal(stage2.batchMode, "place");
    assert.deepEqual(stage2.batch.map(({ action }) => action), ["place_or_set"]);
  });

  it("distinguishes sealed cleanup cells from cleanup cells visible from another vantage", async (t) => {
    const target = { x: 0, y: 2, z: 0, expect: "empty" };
    const observations = [
      { ...target, actual: "temporary" },
      { x: 0, y: 3, z: 0, actual: "solid" },
      { x: 0, y: 1, z: 0, actual: "solid" },
      { x: 0, y: 2, z: -1, actual: "solid" },
      { x: 0, y: 2, z: 1, actual: "solid" },
      { x: 1, y: 2, z: 0, actual: "solid" },
      { x: -2, y: 0, z: 0, actual: "solid" },
      { x: -2, y: 1, z: 0, actual: "empty" },
      { x: -2, y: 2, z: 0, actual: "empty" },
    ];
    const closingCell = { x: -1, y: 2, z: 0, actual: "solid" };
    const eye = { x: 2.5, y: 2.62, z: 0.5 };
    const sealedObservations = [...observations, closingCell];
    const sealedHint = /1 cleanup cell\(s\) are completely enclosed.*no exposed face from any vantage/;
    const occludedHint = /1 cleanup cell\(s\) have no face visible from your current eye position/;
    const vantage = [{ x: -2, y: 1, z: 0, reachableTargets: 1 }];
    for (const [label, cells, observed, actorEyePosition, blockers, expectedVantages, hints] of [
      ["sealed", [target], sealedObservations, eye,
        [{ reason: "sealed", occludedBy: { x: 0, y: 3, z: 0 } }], undefined, [sealedHint]],
      ["sealed without an eye position", [target], sealedObservations, undefined,
        [{ reason: "sealed", occludedBy: { x: 0, y: 3, z: 0 } }], undefined, [sealedHint]],
      ["occluded", [target], observations, eye, [{ reason: "occluded", occludedBy: undefined }], vantage, [occludedHint]],
      ["mixed", [target, { ...target, x: 6 }], [
        ...observations, ...sealedObservations.map((cell) => ({ ...cell, x: cell.x + 6 })),
      ], eye, [{ reason: "occluded", occludedBy: undefined }, { reason: "sealed", occludedBy: { x: 6, y: 3, z: 0 } }],
        vantage, [sealedHint, occludedHint]],
    ] as const) {
      await t.test(label, async () => {
        const { tool } = toolWithClock();
        const blueprintId = "enclosed-cleanup";
        parseBody(await tool.handler({
          operation: "define", blueprintId, title: "Enclosed cleanup", cells,
        }, CTX));
        const result = parseBody<{
          batch: unknown[];
          needsVantageSample?: Array<{ reason: string; occludedBy?: unknown }>;
          candidateVantages?: unknown[];
          hint: string;
        }>(await tool.handler({
          operation: "next_batch", blueprintId, observed, actorEyePosition,
        }, CTX));
        assert.deepEqual(result.batch, []);
        assert.deepEqual(result.needsVantageSample?.map(({ reason, occludedBy }) => ({ reason, occludedBy })), blockers);
        assert.deepEqual(result.candidateVantages, expectedVantages);
        for (const hint of hints) assert.match(result.hint, hint);
      });
    }
  });

  it("suggests standing positions for overhead and farther targets within reach", async (t) => {
    const stance = [
      { x: 0, y: 67, z: 0, actual: "floor" },
      { x: 0, y: 68, z: 0, actual: "empty" },
      { x: 0, y: 69, z: 0, actual: "empty" },
    ];
    const overhead = { x: 0, y: 72, z: 0 };
    const enclosure = [
      { x: 0, y: 73, z: 0, actual: "solid" },
      { x: -1, y: 72, z: 0, actual: "solid" },
      { x: 1, y: 72, z: 0, actual: "solid" },
      { x: 0, y: 72, z: -1, actual: "solid" },
      { x: 0, y: 72, z: 1, actual: "solid" },
    ];
    for (const [label, target, observations, reachLimit, reachable] of [
      ["overhead cleanup", { x: 0, y: 72, z: 0 }, [
        { x: 0, y: 72, z: 0, actual: "temporary" },
        { x: 0, y: 73, z: 0, actual: "ceiling" },
      ], undefined, true],
      ["sealed unobserved target", overhead, [...enclosure, { x: 0, y: 71, z: 0, actual: "solid" }], undefined, false],
      ["unobserved target with a visible underside", overhead, enclosure, undefined, true],
      ["far unobserved target at default reach", { x: 5, y: 68, z: 0 }, [], undefined, false],
      ["far unobserved target at custom reach", { x: 5, y: 68, z: 0 }, [], 6, true],
    ] as const) {
      await t.test(label, async () => {
        const { tool } = toolWithClock();
        const blueprintId = "vantage-reach";
        parseBody(await tool.handler({
          operation: "define", blueprintId, title: "Vantage reach", cells: [{ ...target, expect: "empty" }],
        }, CTX));
        const result = parseBody<{ batch: unknown[]; candidateVantages?: unknown[]; unobservedCount: number }>(
          await tool.handler({
            operation: "next_batch", blueprintId, reachLimit,
            actorEyePosition: { x: 0.5, y: 75.62, z: 0.5 },
            observed: [...stance, ...observations],
          }, CTX)
        );
        assert.deepEqual(result.batch, []);
        assert.deepEqual(result.candidateVantages, reachable ? [{ x: 0, y: 68, z: 0, reachableTargets: 1 }] : undefined);
        assert.equal(result.unobservedCount, label === "overhead cleanup" ? 0 : 1);
      });
    }
  });

  it("prefers comfortable reach on ties but retains borderline placement and cleanup vantages", async () => {
    const borderline = { x: -4, y: 1, z: 0, reachableTargets: 1, distanceFromActor: 4 };
    const comfortable = { x: -3, y: 1, z: 0, reachableTargets: 1, distanceFromActor: 5 };
    // At x = -4 the visible faces are about 4.05 and 3.97 units away, both inside 4.2 but beyond 3.7.
    for (const [label, y, expect, actual, stances, expected, reachLimit] of [
      ["placement tie", 2, "panel", "empty", [-4, -3], [comfortable, borderline]],
      ["cleanup tie", 4, "empty", "debris", [-4, -3], [comfortable, borderline]],
      ["both comfortable at longer reach", 2, "panel", "empty", [-4, -3], [borderline, comfortable], 4.6],
      ["only borderline placement", 2, "panel", "empty", [-4], [borderline]],
      ["only borderline cleanup", 4, "empty", "debris", [-4], [borderline]],
    ] as const) {
      const { tool } = toolWithClock();
      const blueprintId = "reach-margin";
      const target = { x: 0, y, z: 0, expect };
      parseBody(await tool.handler({ operation: "define", blueprintId, title: label, cells: [target] }, CTX));
      const result = parseBody<{ candidateVantages: unknown[] }>(await tool.handler({
        operation: "next_batch", blueprintId, reachLimit,
        actorPosition: { x: -7.5, y: 1, z: 0.5 }, actorEyePosition: { x: -7.5, y: 2.62, z: 0.5 },
        observed: [
          { ...target, actual }, { x: 0, y: 1, z: 0, actual: "support" },
          ...stances.flatMap((x) => [0, 1, 2].map((y) => ({ x, y, z: 0, actual: y === 0 ? "floor" : "empty" }))),
        ],
      }, CTX));
      assert.deepEqual(result.candidateVantages, expected, label);
    }
  });

  it("matches brute-force vantage counts and ordering for dense, sparse and boundary geometry", async (t) => {
    for (const [label, width, offset, reach, hasActor, fringe, withObstructions] of [
      ["dense occluded faces (Stage 1 removals)", 31, 0, 4.2, true, false, true],
      ["dense occluded faces (Stage 2 placements)", 31, 0, 4.2, true, false, false],
      ["sparse negative coordinates and tied stances", 3, -301, 4.2, false, false, true],
      ["large coordinates and short reach", 5, 30_000_000, 1.75, true, false, true],
      ["custom reach across distant columns", 7, -30_000_000, 12.75, false, false, true],
      ["face just inside a fractional reach boundary", 1, 0, 13.4999, false, true, true],
    ] as const) await t.test(label, async () => {
      const targets = fringe ? [
        { x: 1, y: 2, z: 0, expect: "empty" }, { x: 14, y: 2, z: 0, expect: "empty" },
      ] : Array.from({ length: width * width }, (_, i) => ({
        x: offset + i % width, y: i % 4 === 0 ? 1 : 3, z: offset + Math.floor(i / width),
        expect: i % 4 === 0 ? "panel" : "empty",
      }));
      const stand = (x: number, z: number) => [0, 1, 2].map((y) => ({
        x, y, z, status: "observed", empty: y > 0, actual: y === 0 ? "floor" : "empty",
      }));
      const observations = fringe ? stand(0, 0) : [
        ...Array.from({ length: 25 }, (_, i) => stand(offset + i % 5 - 1, offset + Math.floor(i / 5) - 1)).flat(),
        ...stand(offset - 2, offset), ...stand(offset - 500, offset + 1000),
        ...(width === 3 ? Array.from({ length: 2_400 }, (_, x) => (
          { x: x + 5_000, y: 0, z: offset, status: "observed", actual: "floor", empty: false }
        )) : []),
        { x: offset + 1, y: 2, z: offset, status: "observed", actual: "barrier", empty: false },
        ...(withObstructions
          ? targets.filter((cell, i) => cell.expect === "empty" && i % 3 === 0)
              .map((cell) => ({ ...cell, status: "observed", actual: "obstruction", empty: false }))
          : []),
      ];
      const key = (x: number, y: number, z: number) => [x, y, z].join(",");
      const observed = new Map(observations.map((cell) => [key(cell.x, cell.y, cell.z), cell]));
      const designed = new Map(targets.map((cell) => [key(cell.x, cell.y, cell.z), cell.expect]));
      const solid = (x: number, y: number, z: number) => observed.get(key(x, y, z))?.empty === false;
      const clear = (x: number, y: number, z: number) =>
        observed.get(key(x, y, z))?.empty && (designed.get(key(x, y, z)) ?? "empty") === "empty";
      const directions = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
      const actor = { x: offset - 100.5, y: 1, z: offset - 100.5 };
      const hasRemovals = targets.some(({ x, y, z, expect }) => {
        const obs = observed.get(key(x, y, z));
        return obs?.status === "observed" && !obs.empty && obs.actual !== expect;
      });
      // Stage 1B scopes vantages strictly to known removals; Stage 2 (no removals) considers all remaining targets.
      const remaining = hasRemovals
        ? targets.filter(({ x, y, z, expect }) => {
            const obs = observed.get(key(x, y, z));
            return obs?.status === "observed" && !obs.empty && obs.actual !== expect;
          })
        : targets.filter(({ x, y, z, expect }) => observed.get(key(x, y, z))?.actual !== expect);
      const extent = Math.max(4.2, reach);
      const h = Math.floor(extent + 0.5), low = Math.min(-3, Math.ceil(0.62 - extent)), high = Math.floor(1.62 + extent);
      const expected = [...observed.values()].flatMap(({ x, y, z }) => {
        if (!clear(x, y, z) || !clear(x, y + 1, z) || !solid(x, y - 1, z)) return [];
        const inWindow = (cell: typeof targets[number]) => Math.abs(x - cell.x) <= h &&
          Math.abs(z - cell.z) <= h && cell.y - y >= low && cell.y - y <= high;
        if (!remaining.some(inWindow)) return [];
        const eye = [x + 0.5, y + 1.62, z + 0.5];
        const nearby = remaining.length > (2 * h + 1) ** 2 * (high - low + 1) ? remaining.filter(inWindow) : remaining;
        const reachableTargets = nearby.filter((target) => {
          const missing = target.expect !== "empty" && observed.get(key(target.x, target.y, target.z))?.empty;
          return directions.some(([dx, dy, dz]) => {
            const support = missing ? [target.x - dx, target.y - dy, target.z - dz] : [target.x, target.y, target.z];
            const adjacent = [support[0] + dx, support[1] + dy, support[2] + dz];
            if (missing ? !solid(support[0], support[1], support[2]) : solid(adjacent[0], adjacent[1], adjacent[2])) return false;
            const normal = [dx, dy, dz];
            const plane = support.map((coord, axis) => coord + (normal[axis] + 1) / 2);
            if (normal.reduce((dot, n, axis) => dot + n * (eye[axis] - plane[axis]), 0) <= 1e-4) return false;
            const ray = plane.map((coord, axis) => coord + normal[axis] * 0.001 - eye[axis]);
            if (Math.hypot(...ray) > reach) return false;
            // Enumerate all crossed grid planes, ordering simultaneous crossings X, Y, Z.
            const crossings = ray.flatMap((delta, axis) => {
              const events = [];
              const start = Math.floor(eye[axis]), end = Math.floor(eye[axis] + delta), step = Math.sign(delta);
              for (let voxel = start; voxel !== end; voxel += step) {
                events.push({ axis, step, at: (voxel + (step > 0 ? 1 : 0) - eye[axis]) / delta });
              }
              return events;
            }).sort((a, b) => a.at - b.at || a.axis - b.axis);
            const voxel = eye.map(Math.floor);
            return crossings.every(({ axis, step }) => {
              voxel[axis] += step;
              return !solid(voxel[0], voxel[1], voxel[2]) ||
                [support, adjacent].some((endpoint) => endpoint.every((coord, i) => coord === voxel[i]));
            });
          });
        }).length;
        return reachableTargets ? [{ x, y, z, reachableTargets, ...(hasActor ? {
          distanceFromActor: Math.hypot(x + 0.5 - actor.x, y - actor.y, z + 0.5 - actor.z),
        } : {}) }] : [];
      }).sort((a, b) => b.reachableTargets - a.reachableTargets ||
        (a.distanceFromActor ?? 0) - (b.distanceFromActor ?? 0) || a.y - b.y || a.x - b.x || a.z - b.z).slice(0, 3);
      assert.ok(expected.length > 0);
      if (fringe) assert.equal(expected[0]!.reachableTargets, 2);

      const store = createInMemorySpatialBlueprintStore();
      await store.save({ blueprintId: "fixture", revision: 1, title: "Fixture", cells: targets,
        ...buildBlueprintMetadata(targets), updatedAt: 1 });
      const [tool] = createBlueprintTools({ store, readObservedRegion: async () => observations });
      const result = parseBody<{ candidateVantages?: typeof expected }>(await tool!.handler({
        operation: "next_batch", blueprintId: "fixture", reachLimit: reach,
        actorEyePosition: actor, ...(hasActor ? { actorPosition: actor } : {}),
      }, CTX));
      assert.deepEqual(result.candidateVantages, expected);
    });
  });

  it("finds a confirmed nearby vantage even when most phase cells are far away", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "large-cleanup";
    const cells = [
      { x: 0, y: 2, z: 0, expect: "empty" },
      ...Array.from({ length: 800 }, (_, index) => ({ x: 20 + index, y: 2, z: 0, expect: "empty" })),
    ];
    await store.save({
      blueprintId, revision: 1, title: "Large cleanup", cells, ...buildBlueprintMetadata(cells), updatedAt: 1_000,
    });
    const result = parseBody<{ batch: unknown[]; candidateVantages: unknown[] }>(
      await tool.handler({
        operation: "next_batch", blueprintId,
        observed: [
          { x: -1, y: 0, z: 0, actual: "ground" },
          { x: -1, y: 1, z: 0, actual: "empty" },
          { x: -1, y: 2, z: 0, actual: "empty" },
        ],
      }, CTX)
    );
    assert.deepEqual(result.batch, []);
    assert.deepEqual(result.candidateVantages, [{ x: -1, y: 1, z: 0, reachableTargets: 1 }]);
  });

  it("preserves counts when neighboring numeric offsets round to the same world coordinate", async () => {
    for (const x of [2 ** 53 + 4, -(2 ** 53 + 4)]) {
      const { tool, store } = toolWithClock();
      const cells = Array.from({ length: 800 }, (_, i) => ({ x, y: 3, z: i === 0 ? 0 : 500 + i, expect: "empty" }));
      await store.save({ blueprintId: "large-coordinates", revision: 1, title: "Large coordinates",
        cells, ...buildBlueprintMetadata(cells), updatedAt: 1 });
      const result = parseBody<{ candidateVantages: unknown[] }>(await tool.handler({
        operation: "next_batch", blueprintId: "large-coordinates",
        observed: [0, 1, 2].map((y) => ({ x, y, z: 0, actual: y === 0 ? "floor" : "empty" })),
      }, CTX));
      // The original integer neighborhood visits this target at dx = -1, 0, and +1.
      assert.deepEqual(result.candidateVantages, [{ x, y: 1, z: 0, reachableTargets: 3 }], String(x));
    }
  });

  it("defaults to phases with completed dependencies and honors an explicit phase request", async () => {
    const { tool } = toolWithClock();
    const blueprintId = "phase-dependencies";
    const roof = { x: 0, y: 3, z: 0, expect: "panel" };
    const temporary = { x: 0, y: 2, z: 0, expect: "empty" };
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Dependent phases", cells: [roof, temporary],
      route: { phases: [
        { phaseId: "cleanup", title: "Cleanup", dependsOn: ["roof"], cells: [temporary] },
        { phaseId: "roof", title: "Roof", cells: [roof] },
      ] },
    }, CTX));
    for (const [label, extra, actual, phaseId, expected] of [
      ["default before roof", {}, "empty", "roof", ["place_or_set"]],
      ["explicit cleanup", { phaseId: "cleanup" }, "empty", "cleanup", ["clear"]],
      ["explicit roof complete", { phaseId: "roof" }, "panel", "roof", []],
      ["default auto-advances after roof", {}, "panel", "cleanup", ["clear"]],
    ] as const) {
      const result = parseBody<{ phase: { phaseId: string }; batch: Array<{ action: string }> }>(
        await tool.handler({
          operation: "next_batch", blueprintId, ...extra,
          observed: [{ ...roof, actual }, { ...temporary, actual: "temporary" }],
        }, CTX)
      );
      assert.equal(result.phase.phaseId, phaseId, label);
      assert.deepEqual(result.batch.map(({ action }) => action), expected, label);
    }
  });

  it("selects actionable phases past occluded dependencies for reconciliation and default batches", async () => {
    const blueprintId = "phased-panels";
    const cells = [0, 1, 2, 3].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const route = { phases: [
      { phaseId: "roof", title: "Roof", dependsOn: ["foundation", "walls"], cells: cells.slice(3) },
      { phaseId: "foundation", title: "Foundation", cells: cells.slice(0, 1) },
      { phaseId: "walls", title: "Walls", dependsOn: ["foundation"], cells: cells.slice(1, 3) },
    ] };
    for (const [label, wallA, wallB, roof, expectedId, expectedStatus] of [
      ["pending walls before their dependent roof", "empty", "empty", "trim", "walls", "pending"],
      ["partly matched walls", "panel", "empty", "trim", "walls", "in_progress"],
      ["roof with completed and occluded dependencies", "panel", "panel", "trim", "roof", "pending"],
      ["only occluded phases remain", "panel", "panel", undefined, "foundation", "blocked_unobserved"],
    ] as const) {
      const { tool, store } = toolWithClock();
      parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells, route }, CTX));
      const observed = [wallA, wallB, roof].flatMap((actual, i) =>
        actual === undefined ? [] : [{ x: i + 1, y: 0, z: 0, actual }]
      );
      const fresh = parseBody<{ phase: { phaseId: string } }>(
        await tool.handler({ operation: "next_batch", blueprintId, observed }, CTX)
      );
      assert.equal(fresh.phase.phaseId, expectedId, `${label}, first observations`);
      const reconciliation = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await tool.handler({ operation: "reconcile", blueprintId, observed }, CTX)
      );
      assert.equal(reconciliation.resumePhase?.phaseId, expectedId, label);
      assert.equal(reconciliation.resumePhase?.status, expectedStatus, label);
      const batch = parseBody<{ phase: { phaseId: string } }>(
        await tool.handler({ operation: "next_batch", blueprintId, observed }, CTX)
      );
      assert.equal(batch.phase.phaseId, expectedId, label);
      assert.equal((await store.get(blueprintId))?.progress?.currentPhaseId, expectedId, label);
      const explicit = parseBody<{ phase: { phaseId: string } }>(
        await tool.handler({ operation: "next_batch", blueprintId, phaseId: "foundation", observed }, CTX)
      );
      assert.equal(explicit.phase.phaseId, "foundation", label);
    }
  });
  it("measures elevated placement reach from the eye when supplied", async () => {
    const { tool } = toolWithClock();
    const target = { x: 3, y: 70, z: 0, expect: "panel" };
    const blueprintId = "elevated-panel";
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Elevated panel", cells: [target],
    }, CTX));
    const observed = [
      { ...target, actual: "empty" },
      { x: 3, y: 71, z: 0, actual: "beam" },
    ];
    for (const [label, eye, expected] of [
      ["feet are too far", {}, false],
      ["eye reaches the underside", { actorEyePosition: { x: 0.5, y: 68.62, z: 0.5 } }, true],
    ] as const) {
      const args = { blueprintId, observed, actorPosition: { x: 0.5, y: 67, z: 0.5 }, reachLimit: 4.2, ...eye };
      const result = parseBody<ReturnType<typeof reconcileBlueprintData>>(
        await tool.handler({ operation: "reconcile", ...args }, CTX)
      );
      assert.equal(result.missing[0]?.withinReach, expected, label);
      const batch = parseBody<{ batch: unknown[] }>(await tool.handler({ operation: "next_batch", ...args }, CTX));
      assert.equal(batch.batch.length, Number(expected), label);
    }
  });
  it("exposes all operations and inputs within the prefix budget", () => {
    const { tool } = toolWithClock();
    const properties = tool.parameters.properties as Record<string, { enum?: string[] }>;
    assert.deepEqual(properties.operation?.enum, [
      "define", "reconcile", "next_batch", "apron_batch", "get_phase", "get", "list", "delete", "pause", "resume", "abandon", "complete",
    ]);
    assert.deepEqual(tool.parameters.required, ["operation"]);
    assert.deepEqual(Object.keys(properties).sort(), [
      "operation", "blueprintId", "phaseId", "sliceY", "offset", "limit", "maxCells", "title",
      "note", "reason", "route", "shape", "cells", "observed", "observedRegion", "emptyLabels",
      "actorPosition", "actorEyePosition", "reachLimit", "maxItems",
    ].sort());
    assert.match(tool.description, /define.*<=128 cells/);
    assert.match(tool.description, /single-material shape/);
    assert.match(tool.description, /blueprint__design/);
    assert.match(tool.description, /complete.*verif/i);
    const chars = JSON.stringify(tool).length;
    assert.ok(chars <= 3200, `tool definition is ${chars} characters`);
  });

  it("dispatches compact geometry and reports invalid nested parameters even on read operations", async () => {
    const { tool } = toolWithClock();
    const registry = createToolRegistry();
    registry.register(tool);
    const dispatcher = createToolDispatcher({ registry, accessPolicy: { check: async () => ({ allowed: true }) } });
    const origin = { x: 2, y: 3, z: 4 };
    const [defined] = await dispatcher.dispatch([toolCall("define", tool.name, {
      operation: "define", blueprintId: "sample", title: "single cell",
      shape: { kind: "box", material: "panel", min: origin, max: origin },
      route: { phases: [{ phaseId: "p", title: "target", cells: [origin] }] },
      observedRegion: { min: origin, max: origin, solidCells: [], occludedCells: [] },
      actorEyePosition: { x: 1.5, y: 4, z: 4 },
    })], CTX);
    assert.equal(defined?.status, "completed", defined?.content);
    for (const [extra, path] of [
      [{ shape: { kind: "box", material: "panel", hollow: 1 } }, "/shape/hollow"],
      [{ shape: { kind: "box", material: "panel", extra: true } }, "/shape/extra"],
      [{ actorEyePosition: { x: 1, y: 2 } }, "/actorEyePosition/z"],
      [{ actorPosition: { ...origin, x: "2" } }, "/actorPosition/x"],
      [{ route: { phases: [], warnings: "unknown" } }, "/route/warnings"],
      [{ observed: [0] }, "/observed/0"],
      [{ observedRegion: { min: origin } }, "/observedRegion/max"],
    ] as const) {
      const [result] = await dispatcher.dispatch([toolCall("invalid", tool.name, { operation: "list", ...extra })], CTX);
      assert.equal(result?.metadata?.errorCode, "invalid_arguments", path);
      assert.ok(result?.content.includes(path), `${path}: ${result?.content}`);
    }
  });

  it("declares session sideEffect, enforces session binding, abort signal, and invalid_arguments errorCode", async () => {
    const { tool } = toolWithClock();
    assert.equal(tool.name, BLUEPRINT_TOOL_NAMES.plan);
    assert.equal(tool.sideEffect, "session");
    assert.match(tool.description, /^Fast, single-call local 3D placement.*no subagent/i);

    const aborted = new AbortController();
    aborted.abort();
    const cancelled = await tool.handler(
      { operation: "list" },
      { ...CTX, signal: aborted.signal }
    );
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.metadata?.errorCode, "cancelled");

    const foreign = await tool.handler(
      { operation: "list" },
      { ...CTX, sessionId: "ses_other" as ToolCallContext["sessionId"] }
    );
    assert.equal(foreign.status, "failed");
    assert.equal(foreign.metadata?.errorCode, "blueprint_access_denied");

    const invalidCases: ReadonlyArray<{
      readonly label: string;
      readonly args: Record<string, unknown>;
      readonly expectedCode: string;
    }> = [
      {
        label: "unsupported operation",
        args: { operation: "bogus", blueprintId: "p1" },
        expectedCode: "invalid_arguments",
      },
      {
        label: "missing blueprintId",
        args: { operation: "define", title: "frame", cells: [{ x: 0, y: 0, z: 0, expect: "stone" }] },
        expectedCode: "invalid_arguments",
      },
      {
        label: "non-integer coordinate",
        args: { operation: "define", blueprintId: "p1", title: "frame", cells: [{ x: 0.5, y: 0, z: 0, expect: "stone" }] },
        expectedCode: "invalid_arguments",
      },
      {
        label: "duplicate coordinate",
        args: {
          operation: "define",
          blueprintId: "p1",
          title: "frame",
          cells: [
            { x: 1, y: 2, z: 3, expect: "frame_block" },
            { x: 1, y: 2, z: 3, expect: "empty" },
          ],
        },
        expectedCode: "invalid_arguments",
      },
      {
        label: "empty cells array",
        args: { operation: "define", blueprintId: "p1", title: "frame", cells: [] },
        expectedCode: "invalid_arguments",
      },
      {
        label: "oversized >128 cells array",
        args: {
          operation: "define",
          blueprintId: "p1",
          title: "too-big",
          cells: Array.from({ length: 129 }, (_, idx) => ({
            x: idx,
            y: 0,
            z: 0,
            expect: "mat",
          })),
        },
        expectedCode: "invalid_arguments",
      },
      {
        label: "reconcile missing blueprint returns not_found",
        args: { operation: "reconcile", blueprintId: "missing-id", observed: [] },
        expectedCode: "not_found",
      },
    ];
    for (const entry of invalidCases) {
      const result = await tool.handler(entry.args, CTX);
      assert.equal(result.status, "failed", entry.label);
      assert.equal(result.metadata?.errorCode, entry.expectedCode, entry.label);
    }
  });

  it("validates reconcile options, enforces MAX_SPATIAL_BLUEPRINTS cap, and truncates with maxItems", async () => {
    const { tool } = toolWithClock();
    for (let i = 0; i < MAX_SPATIAL_BLUEPRINTS; i += 1) {
      const defined = await tool.handler(
        {
          operation: "define",
          blueprintId: `bp-${i}`,
          title: `Blueprint ${i}`,
          note: "test note",
          cells: [
            { x: 0, y: 0, z: 0, expect: "mat_a" },
            { x: 1, y: 0, z: 0, expect: "mat_a" },
            { x: 2, y: 0, z: 0, expect: "empty" },
          ],
        },
        CTX
      );
      assert.equal(defined.status, "completed");
    }

    const overflow = await tool.handler(
      {
        operation: "define",
        blueprintId: "bp-overflow",
        title: "Overflow",
        cells: [{ x: 0, y: 0, z: 0, expect: "mat_a" }],
      },
      CTX
    );
    assert.equal(overflow.status, "failed");
    assert.equal(overflow.metadata?.errorCode, "limit_reached");

    // Updating an existing blueprint still succeeds at the cap and bumps revision.
    const revised = parseBody<{ blueprint: { revision: number } }>(
      await tool.handler(
        {
          operation: "define",
          blueprintId: "bp-0",
          title: "Blueprint 0 revised",
          cells: [
            { x: 0, y: 0, z: 0, expect: "mat_a" },
            { x: 1, y: 0, z: 0, expect: "mat_a" },
            { x: 2, y: 0, z: 0, expect: "empty" },
          ],
        },
        CTX
      )
    );
    assert.equal(revised.blueprint.revision, 2);

    // Invalid reconcile arguments return invalid_arguments.
    for (const bad of [
      { label: "non-array observed", args: { operation: "reconcile", blueprintId: "bp-0", observed: "bad" } },
      { label: "bad reachLimit", args: { operation: "reconcile", blueprintId: "bp-0", observed: [], reachLimit: 0 } },
      { label: "bad maxItems", args: { operation: "reconcile", blueprintId: "bp-0", observed: [], maxItems: 0 } },
      { label: "bad emptyLabels", args: { operation: "reconcile", blueprintId: "bp-0", observed: [], emptyLabels: "air" } },
      { label: "bad actorPosition", args: { operation: "reconcile", blueprintId: "bp-0", observed: [], actorPosition: { x: Number.NaN, y: 0, z: 0 } } },
    ]) {
      const res = await tool.handler(bad.args, CTX);
      assert.equal(res.status, "failed", bad.label);
      assert.equal(res.metadata?.errorCode, "invalid_arguments", bad.label);
    }

    // emptyLabels + maxItems truncation.
    const truncated = parseBody<{
      counts: { matched: number; missing: number };
      missing: unknown[];
      truncated: boolean;
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "bp-0",
          emptyLabels: ["open_space"],
          maxItems: 1,
          observed: [
            { x: 0, y: 0, z: 0, actual: "open_space" },
            { x: 1, y: 0, z: 0, actual: "open_space" },
            { x: 2, y: 0, z: 0, actual: "open_space" },
          ],
        },
        CTX
      )
    );
    assert.equal(truncated.counts.matched, 1);
    assert.equal(truncated.counts.missing, 2);
    assert.equal(truncated.missing.length, 1);
    assert.equal(truncated.truncated, true);

    // Same-Y nearest ordering, overlapping observed vs later occluded merge,
    // and not_loaded / omitted unobserved honesty.
    const merged = parseBody<{
      counts: { matched: number; missing: number; unobserved: number };
      missing: Array<{ x: number; y: number; z: number }>;
      unobserved: Array<{ x: number; status: string }>;
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "bp-0",
          actorPosition: { x: 1.5, y: 0.5, z: 0.5 },
          observed: [
            { x: 0, y: 0, z: 0, actual: "empty", status: "observed" },
            { x: 0, y: 0, z: 0, actual: null, status: "occluded" },
            { x: 1, y: 0, z: 0, actual: "empty", status: "observed" },
            { x: 2, y: 0, z: 0, actual: null, status: "not_loaded" },
          ],
        },
        CTX
      )
    );
    assert.equal(merged.counts.missing, 2);
    assert.equal(merged.counts.unobserved, 1);
    // x=1 is closer to actorPosition x=1.5 than x=0 at the same Y=0.
    assert.deepEqual(
      merged.missing.map((entry) => entry.x),
      [1, 0]
    );
    assert.deepEqual(merged.unobserved, [{ x: 2, y: 0, z: 0, expect: "empty", status: "not_loaded" }]);
  });

  it("reconciles solid targets vs required-empty openings, sorts missing bottom-up, and preserves unobserved honesty", async () => {
    const { tool } = toolWithClock();

    // 4x3 hollow arch: bottom solid row (y=66), side pillars (y=67..68), empty 2x2 opening (x=1..2, y=67..68).
    const cells = [
      { x: 0, y: 66, z: 0, expect: "frame_mat" },
      { x: 1, y: 66, z: 0, expect: "frame_mat" },
      { x: 2, y: 66, z: 0, expect: "frame_mat" },
      { x: 3, y: 66, z: 0, expect: "frame_mat" },
      { x: 0, y: 67, z: 0, expect: "frame_mat" },
      { x: 1, y: 67, z: 0, expect: "empty" },
      { x: 2, y: 67, z: 0, expect: "empty" },
      { x: 3, y: 67, z: 0, expect: "frame_mat" },
      { x: 0, y: 68, z: 0, expect: "frame_mat" },
      { x: 1, y: 68, z: 0, expect: "empty" },
      { x: 2, y: 68, z: 0, expect: "empty" },
      { x: 3, y: 68, z: 0, expect: "frame_mat" },
    ];

    const defined = await tool.handler(
      {
        operation: "define",
        blueprintId: "arch-1",
        title: "Hollow frame arch",
        cells,
      },
      CTX
    );
    const defData = parseBody<{
      blueprint: {
        revision: number;
        solidCount: number;
        emptyCount: number;
        countsByExpect: Record<string, number>;
      };
    }>(defined);
    assert.equal(defData.blueprint.revision, 1);
    assert.equal(defData.blueprint.solidCount, 8);
    assert.equal(defData.blueprint.emptyCount, 4);
    assert.deepEqual(defData.blueprint.countsByExpect, {
      frame_mat: 8,
      empty: 4,
    });

    // Partially built with an accidental block in required-empty (1,67,0),
    // wrong material at (3,66,0), missing higher pillar (3,68,0) & lower pillar (3,67,0),
    // and one occluded cell (0,68,0).
    const reconciled = await tool.handler(
      {
        operation: "reconcile",
        blueprintId: "arch-1",
        actorPosition: { x: 1.5, y: 66, z: 2.5 },
        reachLimit: 3.5,
        observed: [
          { position: { x: 0, y: 66, z: 0 }, block: "frame_mat", empty: false, status: "observed" },
          { position: { x: 1, y: 66, z: 0 }, block: "frame_mat", empty: false, status: "observed" },
          { position: { x: 2, y: 66, z: 0 }, block: "frame_mat", empty: false, status: "observed" },
          { position: { x: 3, y: 66, z: 0 }, block: "filler_mat", empty: false, status: "observed" },
          { position: { x: 0, y: 67, z: 0 }, block: "frame_mat", empty: false, status: "observed" },
          { position: { x: 1, y: 67, z: 0 }, block: "frame_mat", empty: false, status: "observed" },
          { position: { x: 2, y: 67, z: 0 }, block: "void_space", empty: true, status: "observed" },
          { position: { x: 3, y: 67, z: 0 }, block: "void_space", empty: true, status: "observed" },
          { position: { x: 0, y: 68, z: 0 }, block: null, status: "occluded" },
          { position: { x: 1, y: 68, z: 0 }, block: "empty", status: "observed" },
          { position: { x: 2, y: 68, z: 0 }, block: "empty", status: "observed" },
          { position: { x: 3, y: 68, z: 0 }, block: "void_space", empty: true, status: "observed" },
        ],
      },
      CTX
    );
    const data = parseBody<{
      complete: boolean;
      counts: Record<string, number>;
      missing: Array<{ x: number; y: number; z: number; distance: number; withinReach: boolean }>;
      misplaced: Array<{ x: number; y: number; z: number; reason: string; actual: string }>;
      unobserved: Array<{ x: number; y: number; z: number; status: string }>;
    }>(reconciled);
    assert.equal(data.complete, false);
    assert.deepEqual(data.counts, {
      total: 12,
      matched: 7,
      missing: 2,
      misplaced: 2,
      unobserved: 1,
    });
    // Bottom-up Y order: y=67 before y=68.
    assert.equal(data.missing[0]!.y, 67);
    assert.equal(data.missing[1]!.y, 68);
    assert.equal(typeof data.missing[0]!.distance, "number");
    assert.equal(typeof data.missing[0]!.withinReach, "boolean");
    assert.deepEqual(
      data.misplaced.map((m) => [m.x, m.y, m.reason, m.actual]),
      [
        [3, 66, "wrong_material", "filler_mat"],
        [1, 67, "occupied_required_empty", "frame_mat"],
      ]
    );
    assert.deepEqual(data.unobserved, [
      { x: 0, y: 68, z: 0, expect: "frame_mat", status: "occluded" },
    ]);

    // Full match completes cleanly.
    const completeData = parseBody<{ complete: boolean }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "arch-1",
          observed: cells.map((cell) => ({
            x: cell.x,
            y: cell.y,
            z: cell.z,
            actual: cell.expect,
            empty: cell.expect === "empty",
          })),
        },
        CTX
      )
    );
    assert.equal(completeData.complete, true);

    // Get, list, delete round-trip.
    const listed = parseBody<{ blueprints: unknown[] }>(
      await tool.handler({ operation: "list" }, CTX)
    );
    assert.equal(listed.blueprints.length, 1);

    const fetched = parseBody<{ blueprint: { cells: unknown[] } }>(
      await tool.handler({ operation: "get", blueprintId: "arch-1" }, CTX)
    );
    assert.equal(fetched.blueprint.cells.length, 12);

    const removed = parseBody<{ deleted: boolean }>(
      await tool.handler({ operation: "delete", blueprintId: "arch-1" }, CTX)
    );
    assert.equal(removed.deleted, true);

    const missingAfterDelete = await tool.handler({ operation: "get", blueprintId: "arch-1" }, CTX);
    assert.equal(missingAfterDelete.status, "failed");
    assert.equal(missingAfterDelete.metadata?.errorCode, "not_found");

    // Storage corruption from parseSpatialBlueprintRecord must not be misclassified as invalid_arguments.
    const [corruptTool] = createBlueprintTools({
      store: {
        async get() {
          parseSpatialBlueprintRecord({ blueprintId: "bad" });
          return null;
        },
        async list() {
          parseSpatialBlueprintRecord({ blueprintId: "bad" });
          return [];
        },
        async save() {},
        async delete() {
          return false;
        },
      },
      sessionId: "ses_bp",
    });
    const corruptRes = await corruptTool!.handler({ operation: "list" }, CTX);
    assert.equal(corruptRes.status, "failed");
    assert.notEqual(corruptRes.metadata?.errorCode, "invalid_arguments");
  });

  it("computes corner temporary-support candidates and eye-elevation vantage requirements for a 10-cell cornerless hollow frame", async () => {
    const { tool } = toolWithClock();
    // 10-cell cornerless 4x5 hollow frame in z=0 (x=0..3, y=10..14) with 2x3 required-empty opening.
    const cells = [
      // bottom bar (no bottom corners)
      { x: 1, y: 10, z: 0, expect: "frame_mat" },
      { x: 2, y: 10, z: 0, expect: "frame_mat" },
      // left & right pillars (y=11..13)
      { x: 0, y: 11, z: 0, expect: "frame_mat" },
      { x: 0, y: 12, z: 0, expect: "frame_mat" },
      { x: 0, y: 13, z: 0, expect: "frame_mat" },
      { x: 3, y: 11, z: 0, expect: "frame_mat" },
      { x: 3, y: 12, z: 0, expect: "frame_mat" },
      { x: 3, y: 13, z: 0, expect: "frame_mat" },
      // top bar (no top corners)
      { x: 1, y: 14, z: 0, expect: "frame_mat" },
      { x: 2, y: 14, z: 0, expect: "frame_mat" },
      // 2x3 required-empty interior
      { x: 1, y: 11, z: 0, expect: "empty" },
      { x: 2, y: 11, z: 0, expect: "empty" },
      { x: 1, y: 12, z: 0, expect: "empty" },
      { x: 2, y: 12, z: 0, expect: "empty" },
      { x: 1, y: 13, z: 0, expect: "empty" },
      { x: 2, y: 13, z: 0, expect: "empty" },
    ];
    await tool.handler(
      {
        operation: "define",
        blueprintId: "cornerless-frame",
        title: "Cornerless 4x5 hollow frame",
        cells,
      },
      CTX
    );

    const floorObserved = [0, 1, 2, 3].map((x) => ({
      x,
      y: 9,
      z: 0,
      actual: "ground",
      empty: false,
      status: "observed",
    }));
    const emptyFrameObserved = cells.map(({ x, y, z }) => ({
      x,
      y,
      z,
      actual: "empty",
      empty: true,
      status: "observed",
    }));

    const initial = parseBody<{
      constructionAnalysis: {
        counts: {
          readyNow: number;
          needsTemporarySupport: number;
        };
        readyNow: Array<{ x: number; y: number; z: number; face: string }>;
        needsTemporarySupport: Array<{ x: number; y: number; z: number }>;
        temporarySupportCandidates?: Array<{
          x: number;
          y: number;
          z: number;
          bridgesToObservedSolid: boolean;
        }>;
      };
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "cornerless-frame",
          actorEyePosition: { x: 1.5, y: 11.62, z: 2.5 },
          reachLimit: 4.5,
          observed: [...floorObserved, ...emptyFrameObserved],
        },
        CTX
      )
    );

    assert.equal(initial.constructionAnalysis.counts.readyNow, 2);
    assert.deepEqual(
      initial.constructionAnalysis.readyNow.map((c) => `${c.x},${c.y},${c.face}`),
      ["1,10,up", "2,10,up"]
    );
    assert.equal(initial.constructionAnalysis.counts.needsTemporarySupport, 8);
    const candidateCoords = new Set(
      (initial.constructionAnalysis.temporarySupportCandidates ?? []).map(
        (c) => `${c.x},${c.y},${c.z}`
      )
    );
    assert.equal(candidateCoords.has("0,10,0"), true, "must surface bottom-left corner bridge");
    assert.equal(candidateCoords.has("3,10,0"), true, "must surface bottom-right corner bridge");
    assert.equal(candidateCoords.has("0,14,0"), true, "must surface top-left corner bridge");
    assert.equal(candidateCoords.has("3,14,0"), true, "must surface top-right corner bridge");
    assert.equal(candidateCoords.has("1,11,0"), false, "must never suggest required-empty opening");

    // Once bottom-left corner (0,10,0) and first left-pillar cell (0,11,0) are placed,
    // (0,12,0) has support (0,11,0) face="up" at y=12.00 — above eye.y=11.62 -> needsVantage!
    const withPillarBase = [
      ...floorObserved,
      ...emptyFrameObserved.filter((c) => !(c.x === 0 && c.y === 11 && c.z === 0)),
      { x: 0, y: 10, z: 0, actual: "temp_block", empty: false, status: "observed" },
      { x: 0, y: 11, z: 0, actual: "frame_mat", empty: false, status: "observed" },
    ];
    const lowEye = parseBody<{
      constructionAnalysis: {
        readyNow: Array<{ x: number; y: number; z: number }>;
        needsVantage: Array<{
          x: number;
          y: number;
          z: number;
          requiredEyeConditions?: string[];
        }>;
        waitingOnBlueprint: Array<{ x: number; y: number; z: number; buildWave: number }>;
      };
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "cornerless-frame",
          actorEyePosition: { x: 1.5, y: 11.62, z: 2.5 },
          reachLimit: 4.5,
          observed: withPillarBase,
        },
        CTX
      )
    );
    const cell012Low = lowEye.constructionAnalysis.needsVantage.find(
      (c) => c.x === 0 && c.y === 12 && c.z === 0
    );
    assert.ok(cell012Low, "(0,12,0) should require higher eye elevation from y=11.62");
    assert.match(cell012Low.requiredEyeConditions?.[0] ?? "", /eye\.y > 12\.00/);
    const cell013Wave = lowEye.constructionAnalysis.waitingOnBlueprint.find(
      (c) => c.x === 0 && c.y === 13 && c.z === 0
    );
    assert.equal(cell013Wave?.buildWave, 2);

    // Raising eye position to y=12.62 (standing 1 block higher) moves (0,12,0) into readyNow.
    const highEye = parseBody<{
      constructionAnalysis: {
        readyNow: Array<{ x: number; y: number; z: number; face: string }>;
      };
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "cornerless-frame",
          actorEyePosition: { x: 1.5, y: 12.62, z: 2.5 },
          reachLimit: 4.5,
          observed: withPillarBase,
        },
        CTX
      )
    );
    assert.ok(
      highEye.constructionAnalysis.readyNow.some(
        (c) => c.x === 0 && c.y === 12 && c.z === 0 && c.face === "up"
      ),
      "(0,12,0) should become readyNow once eye.y > 12.00"
    );
  });

  it("publishes and saves only observed solid matches for a partially built cornerless frame", async () => {
    const blueprintId = "partial-frame";
    const observed = [
      { x: 1, y: 0, z: 0, status: "observed", actual: "frame_stock", empty: false },
      { x: 2, y: 0, z: 0, status: "observed", actual: "frame_stock", empty: false },
      { x: 0, y: 1, z: 0, status: "observed", actual: "frame_stock", empty: false },
      { x: 3, y: 1, z: 0, status: "observed", actual: "frame_stock", empty: false },
      { x: 1, y: 1, z: 0, status: "observed", actual: null, empty: true },
      { x: 0, y: 2, z: 0, status: "observed", actual: null, empty: true },
      { x: 3, y: 2, z: 0, status: "observed", actual: "wood", empty: false },
      { x: 1, y: 4, z: 0, status: "occluded", actual: "frame_stock", empty: false },
    ];
    const expected = { frame_stock: { total: 10, matched: 4, remaining: 6 } };
    for (const operation of ["reconcile", "resume", "next_batch"]) {
      const store = createInMemorySpatialBlueprintStore();
      let published: readonly SpatialBlueprintRecord[] = [];
      const [tool] = createBlueprintTools({
        store, readObservedRegion: async () => observed, onChanged: (records) => { published = records; },
      });
      assert.ok(tool);
      parseBody(await tool.handler({
        operation: "define", blueprintId, title: "Partial frame", observed: [],
        shape: {
          kind: "hollow_frame", origin: { x: 0, y: 0, z: 0 }, plane: "xy",
          interiorWidth: 2, interiorHeight: 3, material: "frame_stock", omitCorners: true,
        },
      }, CTX));
      type Result = Pick<SpatialBlueprintProgress, "materialProgress">;
      const body = parseBody<Result & { reconciliation?: Result }>(await tool.handler({ operation, blueprintId }, CTX));
      assert.deepEqual((body.reconciliation ?? body).materialProgress, expected, `${operation} result`);
      assert.deepEqual((await store.getProgress?.(blueprintId))?.materialProgress, expected, `${operation} checkpoint`);
      assert.deepEqual(published[0]?.progress?.materialProgress, expected, `${operation} runtime snapshot`);
      assert.match(formatActiveBlueprintsTail(published) ?? "", /^  materials: frame_stock 4\/10 placed \(6 remaining\)$/m, operation);
      assert.deepEqual(aggregatePlacedBlueprintMaterials(published), new Map([["frame_stock", 4]]), operation);
    }
  });

  it("returns the observed build route and publishes the checkpoint in one define call", async () => {
    const observed = ([
      [2, 0, "panel"], [0, 1, "panel"], [3, 1, "panel"], [3, 2, "panel"],
      [1, 0, "empty"], [0, 2, "empty"], [0, 3, "empty"], [1, 4, "empty"],
      [3, 3, "stone"],
    ] as const).map(([x, y, actual]) => ({ x, y, z: 0, actual, empty: actual === "empty", status: "observed" }));
    const origin = { x: 0, y: 0, z: 0 };
    const materials = { panel: { total: 10, matched: 4, remaining: 6 } };
    for (const source of ["spatial memory", "explicit cells"]) {
      const store = createInMemorySpatialBlueprintStore();
      const tails: (string | undefined)[] = [];
      const [tool] = createBlueprintTools({
        store,
        readObservedRegion: async (bounds, signal) => {
          assert.equal(source, "spatial memory", "explicit observations take precedence");
          assert.deepEqual(bounds, { min: origin, max: { x: 3, y: 4, z: 0 } });
          assert.equal(signal, CTX.signal);
          return observed;
        },
        onChanged: (records) => { tails.push(formatActiveBlueprintsTail(records)); },
      });
      assert.ok(tool);
      const { reconciliation } = parseBody<{ reconciliation?: Pick<ReturnType<typeof reconcileBlueprintData>,
        "complete" | "counts" | "materialProgress" | "constructionAnalysis" | "missing" | "misplaced" | "unobserved"
      > }>(await tool.handler({
        operation: "define", blueprintId: "frame", title: "Cornerless frame",
        shape: {
          kind: "hollow_frame", origin, plane: "xy", interiorWidth: 2, interiorHeight: 3,
          material: "panel", omitCorners: true, includeInteriorEmpty: false,
        },
        ...(source === "explicit cells" ? { observed } : {}),
        actorPosition: { x: 1.5, y: 0.5, z: 1.5 },
        actorEyePosition: { x: 1.5, y: 1.62, z: 1.5 },
        reachLimit: 2, maxItems: 1,
      }, CTX));
      assert.ok(reconciliation, `${source}: define must include the initial reconciliation`);
      assert.deepEqual(Object.keys(reconciliation).sort(), [
        "complete", "constructionAnalysis", "counts", "materialProgress", "misplaced", "missing", "unobserved",
      ], source);
      assert.equal(reconciliation.complete, false, source);
      assert.deepEqual(reconciliation.counts, { total: 10, matched: 4, missing: 4, misplaced: 1, unobserved: 1 }, source);
      assert.deepEqual(reconciliation.materialProgress, materials, source);
      assert.equal(reconciliation.missing.length, 1, source);
      assert.equal(reconciliation.misplaced[0]?.actual, "stone", source);
      assert.deepEqual(reconciliation.unobserved, [{ x: 2, y: 4, z: 0, expect: "panel", status: "not_provided" }], source);
      const route = reconciliation.constructionAnalysis;
      assert.deepEqual(route.readyNow, [{
        x: 1, y: 0, z: 0, expect: "panel", support: { x: 2, y: 0, z: 0 }, face: "west", distance: 1.5,
      }], source);
      assert.deepEqual(route.needsVantage, [{
        x: 0, y: 2, z: 0, expect: "panel", distance: 1.67,
        requiredEyeConditions: ["eye.y > 2.00 (current 1.62)"],
      }], source);
      assert.deepEqual(route.waitingOnBlueprint, [{ x: 0, y: 3, z: 0, expect: "panel", buildWave: 2 }], source);
      assert.ok(route.temporarySupportCandidates?.some(({ x, y, z }) => x === 0 && y === 4 && z === 0), source);
      const checkpoint = (await store.get("frame"))?.progress;
      assert.deepEqual(checkpoint?.materialProgress, materials, source);
      assert.equal(checkpoint?.unobservedCells, 1, source);
      assert.equal(tails.length, 1, source);
      assert.match(tails[0] ?? "", /progress=4\/10/, source);
      assert.match(tails[0] ?? "", /^  materials: panel 4\/10 placed \(6 remaining\)$/m, source);
    }
  });

  it("bounds material lines and sums confirmed placements across active blueprints only", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "materials";
    const materials = ["zinc", "tin", "sand", "quartz", "iron", "clay", "ash"];
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Materials",
      cells: materials.map((expect, x) => ({ x, y: 0, z: 0, expect })),
    }, CTX));
    parseBody(await tool.handler({
      operation: "reconcile", blueprintId,
      observed: [{ x: 6, y: 0, z: 0, actual: "ash" }, { x: 5, y: 0, z: 0, actual: "clay" }],
    }, CTX));
    const record = await store.get(blueprintId);
    assert.ok(record?.progress);
    const { materialProgress: _omit, ...legacyProgress } = record.progress;
    const { status: _status, ...legacy } = { ...record, progress: legacyProgress };
    const paused = { ...record, blueprintId: "paused", status: "paused" } as const;
    const finished = { ...record, progress: { ...record.progress, status: "completed" } } as const;
    for (const [label, records, expected] of [
      ["active and paused", [record, paused, legacy], new Map([["ash", 2], ["clay", 2]])],
      ["completed checkpoint", [finished], new Map()],
      ["closed records", [{ ...record, status: "abandoned" }, { ...record, status: "completed" }], new Map()],
      ["legacy or empty", [legacy, { ...record, progress: { ...legacyProgress, materialProgress: {} } }], new Map()],
      ["no blueprints", [], new Map()],
    ] as const) {
      assert.deepEqual(aggregatePlacedBlueprintMaterials(records), expected, label);
    }
    const tail = formatActiveBlueprintsTail([record, paused])!;
    assert.doesNotMatch(tail, /^paused /m);
    const line = tail.split("\n").find((entry) => entry.startsWith("  materials:"));
    assert.equal(line, "  materials: ash 1/1 placed (0 remaining), clay 1/1 placed (0 remaining), iron 0/1 placed (1 remaining), quartz 0/1 placed (1 remaining), sand 0/1 placed (1 remaining), tin 0/1 placed (1 remaining), +1 more");
    assert.ok(tail.length <= 1_400);
    const legacyTail = formatActiveBlueprintsTail([legacy]);
    assert.match(legacyTail ?? "", /^materials "Materials"/m);
    assert.doesNotMatch(legacyTail ?? "", /materials:/);
    assert.equal(formatActiveBlueprintsTail([{ ...record, progress: { ...legacyProgress, materialProgress: {} } }]), legacyTail);
  });

  it("marks active blueprints only when every remaining phase is blocked by unobserved cells", async () => {
    const blueprintId = "panels";
    const cells = [0, 1, 2].map((x) => ({ x, y: 0, z: 0, expect: "panel" }));
    const route = { phases: cells.slice(0, 2).map((cell) => ({
      phaseId: `p${cell.x}`, title: `Panel ${cell.x}`, cells: [cell],
    })) };
    const matched = cells.map((cell) => ({ ...cell, actual: "panel" }));
    const note = "[all remaining cells occluded/unobserved — verify and complete or abandon]";
    for (const [label, args, operation, expectedNote] of [
      ["no checkpoint", { route }, undefined, false],
      ["unphased blueprint", { observed: [] }, undefined, false],
      ["all phases occluded", { route, observed: [] }, undefined, true],
      ["completed and occluded phases", { route, observed: matched.slice(0, 1) }, "resume", true],
      ["actionable phase remains", { route, observed: [{ ...cells[1], actual: "trim" }] }, undefined, false],
      ["every routed phase completed", { route, observed: matched.slice(0, 2) }, undefined, false],
      ["paused blueprint", { route, observed: [] }, "pause", undefined],
    ] as const) {
      const { tool, store } = toolWithClock();
      parseBody(await tool.handler({ operation: "define", blueprintId, title: "Panels", cells, ...args }, CTX));
      if (operation !== undefined) parseBody(await tool.handler({ operation, blueprintId }, CTX));
      const tail = formatActiveBlueprintsTail(await store.list());
      if (expectedNote === undefined) {
        assert.equal(tail, undefined, label);
      } else {
        const header = tail?.split("\n").find((line) => line.startsWith(`${blueprintId} "`));
        assert.ok(header, label);
        assert.equal(header.includes(note), expectedNote, label);
      }
    }
  });

  it("keeps blueprint-wide material totals across scoped batches and replaces observations in the revisited scope", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "levels";
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Two levels",
      cells: [
        { x: 0, y: 0, z: 0, expect: "panel" }, { x: 1, y: 0, z: 0, expect: "panel" },
        { x: 0, y: 1, z: 0, expect: "panel" }, { x: 1, y: 1, z: 0, expect: "post" },
        { x: 2, y: 1, z: 0, expect: "empty" },
      ],
    }, CTX));
    const panel = { x: 0, y: 0, z: 0, actual: "panel" };
    const upper = [{ ...panel, y: 1 }, { x: 1, y: 1, z: 0, actual: "post" }, { x: 2, y: 1, z: 0, actual: "empty" }];
    for (const [label, args, overallMatched, completed, expected] of [
      ["lower", { sliceY: 0, observed: [panel] }, 1, false,
        { panel: { total: 3, matched: 1, remaining: 2 }, post: { total: 1, matched: 0, remaining: 1 } }],
      ["upper", { sliceY: 1, observed: upper }, 4, false,
        { panel: { total: 3, matched: 2, remaining: 1 }, post: { total: 1, matched: 1, remaining: 0 } }],
      ["repeated upper", { sliceY: 1, observed: upper }, 4, false,
        { panel: { total: 3, matched: 2, remaining: 1 }, post: { total: 1, matched: 1, remaining: 0 } }],
      ["revisited lower is occluded", { sliceY: 0, observed: [{ ...panel, status: "occluded" }] }, 3, false,
        { panel: { total: 3, matched: 1, remaining: 2 }, post: { total: 1, matched: 1, remaining: 0 } }],
      ["empty slice", { sliceY: 3 }, 3, false,
        { panel: { total: 3, matched: 1, remaining: 2 }, post: { total: 1, matched: 1, remaining: 0 } }],
      ["completed from both layers", { sliceY: 0, observed: [panel, { ...panel, x: 1 }] }, 5, true,
        { panel: { total: 3, matched: 3, remaining: 0 }, post: { total: 1, matched: 1, remaining: 0 } }],
      ["fresh full observation after completion", { observed: [] }, 0, true,
        { panel: { total: 3, matched: 0, remaining: 3 }, post: { total: 1, matched: 0, remaining: 1 } }],
    ] as const) {
      const body = parseBody<Pick<SpatialBlueprintProgress, "materialProgress">>(
        await tool.handler({ operation: "next_batch", blueprintId, ...args }, CTX)
      );
      assert.deepEqual(body.materialProgress, expected, `${label} result`);
      const progress = await store.getProgress?.(blueprintId);
      assert.deepEqual(progress?.materialProgress, expected, `${label} checkpoint`);
      assert.equal(progress?.matchedCells, overallMatched, `${label} overall progress`);
      assert.equal(progress?.status === "completed", completed, `${label} completion`);
    }
  });

  it("resumes from the last checkpoint or fresh observations and resets placements on redefinition", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "editable";
    const define = (material: string) => tool.handler({
      operation: "define", blueprintId, title: "Two panels",
      cells: [0, 1].map((x) => ({ x, y: 0, z: 0, expect: material })),
    }, CTX);
    assert.equal("reconciliation" in parseBody<object>(await define("slate")), false);
    assert.equal((await store.get(blueprintId))?.progress, undefined);
    const observed = [{ x: 0, y: 0, z: 0, actual: "slate" }];
    parseBody(await tool.handler({ operation: "reconcile", blueprintId, observed }, CTX));
    parseBody(await tool.handler({ operation: "pause", blueprintId }, CTX));
    const paused = await store.get(blueprintId);
    const invalid = await tool.handler({ operation: "resume", blueprintId, observed: "unavailable" }, CTX);
    assert.equal(invalid.metadata?.errorCode, "invalid_arguments");
    assert.deepEqual(await store.get(blueprintId), paused);
    type Result = Pick<SpatialBlueprintProgress, "materialProgress">;
    for (const [label, args, fresh, matched, remaining] of [
      ["no fresh observations", {}, false, 1, 1],
      ["fresh empty observation", { observed: [] }, true, 0, 2],
      ["fresh solid observation", { observed }, true, 1, 1],
    ] as const) {
      const body = parseBody<Result & { reconciliation?: Result }>(
        await tool.handler({ operation: "resume", blueprintId, ...args }, CTX)
      );
      assert.equal(body.reconciliation !== undefined, fresh, label);
      assert.deepEqual((body.reconciliation ?? body).materialProgress, { slate: { total: 2, matched, remaining } }, label);
    }
    assert.equal("reconciliation" in parseBody<object>(await define("glass")), false);
    const reset = (await store.get(blueprintId))?.progress;
    assert.equal(reset?.matchedCells, 0);
    assert.equal(reset?.unobservedCells, 2);
    assert.deepEqual(aggregatePlacedBlueprintMaterials(await store.list()), new Map());
    const untouched = parseBody<Result>(
      await tool.handler({ operation: "next_batch", blueprintId, sliceY: 5 }, CTX)
    );
    assert.deepEqual(untouched.materialProgress, { glass: { total: 2, matched: 0, remaining: 2 } });
  });

  it("refreshes a record-only store and its live tail from fresh observations on redefinition", async () => {
    const { saveProgress: _incremental, ...store } = createInMemorySpatialBlueprintStore();
    const base = { x: 0, y: 0, z: 0, expect: "panel" };
    const added = { ...base, x: 3 };
    const definition = { operation: "define", blueprintId: "revised", title: "Panels" };
    let tail: string | undefined;
    const [tool] = createBlueprintTools({
      store,
      readObservedRegion: async (bounds) => {
        assert.deepEqual(bounds, { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } });
        return [{ ...added, actual: "panel", empty: false, status: "observed" }];
      },
      onChanged: (records) => { tail = formatActiveBlueprintsTail(records); },
    });
    assert.ok(tool);
    const initial = parseBody(await tool.handler({
      ...definition, cells: [base, { ...base, x: 1 }, { ...base, x: 2 }],
      observedRegion: {
        min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 },
        solidCells: [0, 1].map((x) => ({ x, y: 0, z: 0, actual: "panel" })),
      },
    }, CTX));
    assert.partialDeepStrictEqual(initial, { reconciliation: { materialProgress: { panel: { total: 3, matched: 2, remaining: 1 } } } });
    assert.match(tail ?? "", /panel 2\/3 placed \(1 remaining\)/);

    const revised = parseBody(await tool.handler({
      ...definition, cells: [base, added],
      route: { phases: [
        { phaseId: "extension", title: "Extension", cells: [added] },
        { phaseId: "base", title: "Base", dependsOn: ["extension"], cells: [base] },
      ] },
    }, CTX));
    assert.partialDeepStrictEqual(revised, { blueprint: { revision: 2 }, reconciliation: {
      counts: { total: 2, matched: 1, missing: 0, misplaced: 0, unobserved: 1 },
      phaseProgress: [{ phaseId: "extension", status: "completed" }, { phaseId: "base", status: "blocked_unobserved" }],
      resumePhase: { phaseId: "base", remainingCount: 1 },
    } });
    const stored = await store.get(definition.blueprintId);
    assert.deepEqual(stored?.progress?.observedCellStatuses, { "3,0,0": "matched" });
    assert.match(tail ?? "", /progress=1\/2 @base/);
    assert.match(tail ?? "", /panel 1\/2 placed \(1 remaining\)/);

    const invalid = await tool.handler({ ...definition, cells: [added], observed: [], reachLimit: 0 }, CTX);
    assert.equal(invalid.metadata?.errorCode, "invalid_arguments");
    assert.deepEqual(await store.get(definition.blueprintId), stored);
  });

  it("keeps a partially observed phase active when a single layer is complete", async () => {
    const { tool, store } = toolWithClock();
    const blueprintId = "phased";
    const targets = [0, 1, 2].map((y) => ({ x: 0, y, z: 0, expect: "panel" }));
    parseBody(await tool.handler({
      operation: "define", blueprintId, title: "Phased panels", cells: targets,
      route: { phases: [
        { phaseId: "first", title: "First two panels", cells: targets.slice(0, 2) },
        { phaseId: "last", title: "Final panel", cells: targets.slice(2) },
      ] },
    }, CTX));
    parseBody(await tool.handler({
      operation: "next_batch", blueprintId, sliceY: 0, observed: [{ x: 0, y: 0, z: 0, actual: "panel" }],
    }, CTX));
    const progress = await store.getProgress?.(blueprintId);
    assert.equal(progress?.currentPhaseId, "first");
    assert.deepEqual(progress?.materialProgress, { panel: { total: 3, matched: 1, remaining: 2 } });
  });

  it("expands declarative hollow_frame shape (omitCorners:true) and reconciles compact observedRegion with per-Y layerGuide", async () => {
    const { tool, store } = toolWithClock();
    const defRes = parseBody<{
      blueprint: {
        solidCount: number;
        emptyCount: number;
        countsByExpect: Record<string, number>;
        bounds: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } };
        cells: Array<{ x: number; y: number; z: number; expect: string }>;
      };
    }>(
      await tool.handler(
        {
          operation: "define",
          blueprintId: "shape-frame-1",
          title: "Declarative 2x3 hollow frame without corners",
          shape: {
            kind: "hollow_frame",
            origin: { x: 10, y: 64, z: 20 },
            plane: "xy",
            interiorWidth: 2,
            interiorHeight: 3,
            material: "frame_mat",
            omitCorners: true,
          },
        },
        CTX
      )
    );
    assert.equal(defRes.blueprint.solidCount, 10);
    assert.equal(defRes.blueprint.emptyCount, 6);
    assert.deepEqual(defRes.blueprint.bounds, {
      min: { x: 10, y: 64, z: 20 },
      max: { x: 13, y: 68, z: 20 },
    });

    const rec = parseBody<{
      counts: { matched: number; missing: number; unobserved: number };
      constructionAnalysis: {
        readyNow: Array<{ x: number; y: number; z: number }>;
        temporarySupportCandidates: Array<{ x: number; y: number; z: number }>;
        layerGuide: Array<{
          y: number;
          minEyeYForUpFace: number;
          upFaceVisibleFromCurrentEye?: boolean;
          targets: Array<{ x: number; y: number; z: number }>;
          temporarySupportCells?: Array<{ x: number; y: number; z: number }>;
        }>;
      };
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "shape-frame-1",
          actorEyePosition: { x: 11.5, y: 65.62, z: 22.5 },
          reachLimit: 4.5,
          observedRegion: {
            min: { x: 10, y: 63, z: 20 },
            max: { x: 13, y: 68, z: 20 },
            solidCells: [10, 11, 12, 13].map((x) => ({
              x,
              y: 63,
              z: 20,
              actual: "ground",
            })),
          },
        },
        CTX
      )
    );
    assert.equal(rec.counts.matched, 6);
    assert.equal(rec.counts.missing, 10);
    assert.equal(rec.counts.unobserved, 0);
    assert.deepEqual(
      rec.constructionAnalysis.readyNow.map((c) => `${c.x},${c.y}`),
      ["11,64", "12,64"]
    );
    const layer64 = rec.constructionAnalysis.layerGuide.find((l) => l.y === 64);
    const layer65 = rec.constructionAnalysis.layerGuide.find((l) => l.y === 65) as
      | { requiredEmptyCells?: Array<{ x: number; y: number; z: number }> }
      | undefined;
    const layer66 = rec.constructionAnalysis.layerGuide.find((l) => l.y === 66);
    const layer68 = rec.constructionAnalysis.layerGuide.find((l) => l.y === 68);
    assert.equal(layer64?.upFaceVisibleFromCurrentEye, true);
    assert.deepEqual(
      layer64?.temporarySupportCells?.map((c) => `${c.x},${c.y}`),
      ["10,64", "13,64"]
    );
    assert.deepEqual(
      layer65?.requiredEmptyCells?.map((c) => `${c.x},${c.y}`),
      ["11,65", "12,65"]
    );
    assert.equal(layer66?.upFaceVisibleFromCurrentEye, false);
    assert.equal(layer66?.minEyeYForUpFace, 66);
    assert.deepEqual(
      layer68?.temporarySupportCells?.map((c) => `${c.x},${c.y}`),
      ["10,68", "13,68"]
    );

    // Ephemeral runtime tail projection surfaces solid, temp-bridge corners, and EMPTY interior per Y layer.
    const stored = await store.list();
    const tail = formatActiveBlueprintsTail(stored);
    assert.ok(tail !== undefined);
    assert.match(tail, /y=64.*frame_mat@\(11,64,20\),\(12,64,20\).*temp-bridge@\(10,64,20\),\(13,64,20\)/);
    assert.match(tail, /y=65.*frame_mat@\(10,65,20\),\(13,65,20\).*EMPTY@\(11,65,20\),\(12,65,20\)/);
    assert.match(tail, /y=68.*frame_mat@\(11,68,20\),\(12,68,20\).*temp-bridge@\(10,68,20\),\(13,68,20\)/);
  });

  it("shape box mode, validation guards, unobserved actual=null, completion note, and onChanged", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const changeLog: number[] = [];
    const [tool] = createBlueprintTools({
      store,
      sessionId: "ses_bp",
      clock: () => 50_000,
      onChanged: (records) => {
        changeLog.push(records.length);
      },
    });
    assert.ok(tool);

    // 1. Declarative hollow box shape with interior empty cells.
    const def = parseBody<{
      operation: string;
      blueprint: {
        solidCount: number;
        emptyCount: number;
        cells: Array<{ x: number; y: number; z: number; expect: string }>;
      };
    }>(
      await tool.handler(
        {
          operation: "define",
          blueprintId: "box-1",
          title: "3x3x3 hollow shell",
          shape: {
            kind: "box",
            min: { x: 0, y: 10, z: 0 },
            max: { x: 2, y: 12, z: 2 },
            material: "stone_wall",
            hollow: true,
            includeInteriorEmpty: true,
          },
        },
        CTX
      )
    );
    assert.equal(def.operation, "define");
    assert.equal(def.blueprint.solidCount, 26);
    assert.equal(def.blueprint.emptyCount, 1);
    assert.equal(def.blueprint.cells.length, 27);
    assert.deepEqual(changeLog, [1]);

    // 2. Mutual exclusivity of shape and cells, plus material:"empty" rejection.
    const bothErr = await tool.handler(
      {
        operation: "define",
        blueprintId: "bad-both",
        title: "Both shape and cells",
        shape: {
          kind: "box",
          min: { x: 0, y: 0, z: 0 },
          max: { x: 0, y: 0, z: 0 },
          material: "mat",
        },
        cells: [{ x: 0, y: 0, z: 0, expect: "mat" }],
      },
      CTX
    );
    assert.equal(bothErr.status, "failed");
    assert.equal(bothErr.metadata?.errorCode, "invalid_arguments");

    const emptyMatErr = await tool.handler(
      {
        operation: "define",
        blueprintId: "bad-mat",
        title: "Empty material",
        shape: {
          kind: "box",
          min: { x: 0, y: 0, z: 0 },
          max: { x: 0, y: 0, z: 0 },
          material: "empty",
        },
      },
      CTX
    );
    assert.equal(emptyMatErr.status, "failed");
    assert.equal(emptyMatErr.metadata?.errorCode, "invalid_arguments");

    // 3. observedRegion.occludedCells marks occluded targets as unobserved and enforces MAX_OBSERVED_CELLS.
    const occRec = parseBody<{
      counts: { matched: number; unobserved: number; missing: number };
      complete: boolean;
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "box-1",
          observedRegion: {
            min: { x: 0, y: 10, z: 0 },
            max: { x: 2, y: 12, z: 2 },
            occludedCells: [{ x: 1, y: 11, z: 1 }],
          },
        },
        CTX
      )
    );
    assert.equal(occRec.counts.unobserved, 1);
    assert.equal(occRec.complete, false);

    const tooManyOccluded = await tool.handler(
      {
        operation: "reconcile",
        blueprintId: "box-1",
        observedRegion: {
          min: { x: 0, y: 10, z: 0 },
          max: { x: 0, y: 10, z: 0 },
          occludedCells: Array.from({ length: 1_025 }, (_, i) => ({
            x: i,
            y: 0,
            z: 0,
          })),
        },
      },
      CTX
    );
    assert.equal(tooManyOccluded.status, "failed");
    assert.equal(tooManyOccluded.metadata?.errorCode, "invalid_arguments");

    // 4. An observed cell with actual:null and empty:false is unobserved and must NOT act as solid support.
    await tool.handler(
      {
        operation: "define",
        blueprintId: "null-actual-1",
        title: "Single cell above null-actual neighbor",
        cells: [{ x: 5, y: 20, z: 5, expect: "stone_wall" }],
      },
      CTX
    );
    const nullObsRec = parseBody<{
      counts: { missing: number };
      constructionAnalysis: {
        readyNow: unknown[];
        needsTemporarySupport: Array<{ x: number; y: number; z: number }>;
      };
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "null-actual-1",
          observed: [
            { x: 5, y: 20, z: 5, status: "observed", actual: "empty", empty: true },
            { x: 5, y: 19, z: 5, status: "observed", actual: null, empty: false },
          ],
        },
        CTX
      )
    );
    assert.equal(nullObsRec.counts.missing, 1);
    assert.equal(nullObsRec.constructionAnalysis.readyNow.length, 0);
    assert.equal(nullObsRec.constructionAnalysis.needsTemporarySupport.length, 1);

    // 5. Reconcile complete === true includes completion note; delete fires onChanged.
    const completeRec = parseBody<{
      complete: boolean;
      note?: string;
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "null-actual-1",
          observed: [
            { x: 5, y: 20, z: 5, status: "observed", actual: "stone_wall" },
          ],
        },
        CTX
      )
    );
    assert.equal(completeRec.complete, true);
    assert.match(completeRec.note ?? "", /All blueprint cells matched/);

    await tool.handler(
      { operation: "delete", blueprintId: "null-actual-1" },
      CTX
    );
    assert.deepEqual(changeLog, [1, 1, 2, 2, 2, 1]);
  });

  it("reconcile auto-reads observed spatial memory via readObservedRegion when observed/observedRegion are omitted", async () => {
    const store = createInMemorySpatialBlueprintStore();
    let queriedBounds: { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } } | undefined;
    const [tool] = createBlueprintTools({
      store,
      clock: () => 500,
      readObservedRegion: async (bounds) => {
        queriedBounds = bounds;
        return [
          { x: 0, y: 10, z: 0, status: "observed", actual: "seedbed", empty: false },
          { x: 1, y: 10, z: 0, status: "observed", actual: "loam", empty: false },
          { x: 0, y: 11, z: 0, status: "observed", actual: "empty", empty: true },
          // (1, 11, 0) omitted => unobserved
        ];
      },
    });
    assert.ok(tool !== undefined);

    await tool.handler(
      {
        operation: "define",
        blueprintId: "plot-1",
        title: "Irrigated 2-cell test plot",
        observed: [],
        cells: [
          { x: 0, y: 10, z: 0, expect: "seedbed" },
          { x: 1, y: 10, z: 0, expect: "seedbed" },
          { x: 0, y: 11, z: 0, expect: "grain" },
          { x: 1, y: 11, z: 0, expect: "empty" },
        ],
      },
      CTX
    );

    const rec = parseBody<{
      complete: boolean;
      counts: { total: number; matched: number; missing: number; misplaced: number; unobserved: number };
      missing: Array<{ x: number; y: number; z: number; expect: string }>;
      misplaced: Array<{ x: number; y: number; z: number; expect: string; actual: string }>;
      unobserved: Array<{ x: number; y: number; z: number; expect: string }>;
    }>(
      await tool.handler(
        {
          operation: "reconcile",
          blueprintId: "plot-1",
        },
        CTX
      )
    );
    assert.deepEqual(queriedBounds, {
      min: { x: 0, y: 10, z: 0 },
      max: { x: 1, y: 11, z: 0 },
    });
    assert.equal(rec.complete, false);
    assert.deepEqual(rec.counts, {
      total: 4,
      matched: 1,
      missing: 1,
      misplaced: 1,
      unobserved: 1,
    });
    assert.equal(rec.missing[0]?.expect, "grain");
    assert.equal(rec.misplaced[0]?.actual, "loam");
    assert.equal(rec.unobserved[0]?.x, 1);
  });

  it("forwards support and face in next_batch and routes occluded support faces to needsVantage", async () => {
    const store = createInMemorySpatialBlueprintStore();
    let queriedBounds:
      | { min: { x: number; y: number; z: number }; max: { x: number; y: number; z: number } }
      | undefined;
    const worldCells = [
      // Target wall cells at z=-54 (empty)
      { x: -103, y: 72, z: -54, status: "observed" as const, actual: "empty", empty: true },
      { x: -101, y: 72, z: -54, status: "observed" as const, actual: "empty", empty: true },
      // Solid floor supports at y=71
      { x: -103, y: 71, z: -54, status: "observed" as const, actual: "masonry", empty: false },
      { x: -101, y: 71, z: -54, status: "observed" as const, actual: "masonry", empty: false },
      // Masonry lintel at y=73, z=-53 between outside eye (-101.5,73.6,-51.4) and floor supports
      { x: -102, y: 73, z: -53, status: "observed" as const, actual: "masonry", empty: false },
    ];
    const [tool] = createBlueprintTools({
      store,
      readObservedRegion: async (bounds) => {
        queriedBounds = bounds;
        return worldCells.filter(
          (cell) =>
            cell.x >= bounds.min.x - 1 &&
            cell.x <= bounds.max.x + 1 &&
            cell.y >= bounds.min.y - 1 &&
            cell.y <= bounds.max.y + 1 &&
            cell.z >= bounds.min.z - 1 &&
            cell.z <= bounds.max.z + 1
        );
      },
    });
    assert.ok(tool !== undefined);

    await tool.handler(
      {
        operation: "define",
        blueprintId: "hut-wall-occluded",
        title: "South wall behind lintel",
        observed: [],
        cells: [
          { x: -103, y: 72, z: -54, expect: "masonry" },
          { x: -101, y: 72, z: -54, expect: "masonry" },
        ],
      },
      CTX
    );

    // From outside the hut behind the y=73 masonry lintel: both supports are occluded.
    const blocked = parseBody<{
      batch: Array<{ x: number; y: number; z: number; support?: unknown; face?: string }>;
      needsVantageCount?: number;
      needsVantageSample?: Array<{ x: number; y: number; z: number; requiredEyeConditions?: string[] }>;
      needsSupportCount?: number;
      hint: string;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "hut-wall-occluded",
          actorPosition: { x: -101.5, y: 72, z: -51.4 },
          actorEyePosition: { x: -101.5, y: 73.6, z: -51.4 },
          reachLimit: 4.5,
        },
        CTX
      )
    );
    assert.ok(queriedBounds && queriedBounds.max.z >= -53, "bounds must expand to cover intervening cells toward actorEyePosition");
    assert.equal(blocked.batch.length, 0);
    assert.equal(blocked.needsVantageCount, 2);
    assert.equal(blocked.needsSupportCount, undefined);
    assert.match(
      blocked.needsVantageSample?.[0]?.requiredEyeConditions?.[0] ?? "",
      /blocked by observed solid at \(-102,73,-53\)/
    );
    assert.match(blocked.hint, /not visible from your current eye position/);

    // From inside the hut (z=-55.5) with unobstructed sightline: both are ready with explicit support + face.
    const clear = parseBody<{
      batch: Array<{
        x: number;
        y: number;
        z: number;
        support?: { x: number; y: number; z: number };
        face?: string;
      }>;
      needsVantageCount?: number;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "hut-wall-occluded",
          actorPosition: { x: -101.5, y: 72, z: -55.5 },
          actorEyePosition: { x: -101.5, y: 73.6, z: -55.5 },
          reachLimit: 4.5,
        },
        CTX
      )
    );
    assert.equal(clear.needsVantageCount, undefined);
    assert.equal(clear.batch.length, 2);
    assert.deepEqual(
      clear.batch.map((item) => ({ x: item.x, y: item.y, z: item.z, support: item.support, face: item.face })),
      [
        { x: -103, y: 72, z: -54, support: { x: -103, y: 71, z: -54 }, face: "up" },
        { x: -101, y: 72, z: -54, support: { x: -101, y: 71, z: -54 }, face: "up" },
      ]
    );

    // Exact counts when missing cells exceed maxItems truncation (>32): 35 needsVantage + 5 needsSupport.
    const largeCells = [
      ...Array.from({ length: 35 }, (_, i) => ({ x: i, y: 2, z: 0, expect: "stone" })),
      ...Array.from({ length: 5 }, (_, i) => ({ x: i, y: 4, z: 0, expect: "stone" })),
    ];
    const largeObserved = [
      ...Array.from({ length: 35 }, (_, i) => ({ x: i, y: 1, z: 0, actual: "stone" })),
      ...largeCells.map((c) => ({ x: c.x, y: c.y, z: c.z, actual: "empty" })),
    ];
    await tool.handler(
      {
        operation: "define",
        blueprintId: "large-counts",
        title: "Large truncation count check",
        observed: [],
        cells: largeCells,
      },
      CTX
    );
    const largeBatch = parseBody<{
      batch: unknown[];
      needsVantageCount?: number;
      needsVantageSample?: unknown[];
      needsSupportCount?: number;
      hint: string;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "large-counts",
          observed: largeObserved,
          // Eye below y=2 plane so all 35 "up" faces on y=1 supports need vantage.
          actorPosition: { x: 0.5, y: 0, z: 2.5 },
          actorEyePosition: { x: 0.5, y: 1.5, z: 2.5 },
          reachLimit: 4.5,
        },
        CTX
      )
    );
    assert.equal(largeBatch.batch.length, 0);
    assert.equal(largeBatch.needsVantageCount, 35);
    assert.equal(largeBatch.needsVantageSample?.length, 6);
    assert.equal(largeBatch.needsSupportCount, 5);
    assert.match(largeBatch.hint, /^35 missing cell\(s\) have solid supports/);
  });

  it("orders next_batch placements bottom-up and back-to-front to prevent intra-batch self-occlusion", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const [tool] = createBlueprintTools({ store, clock: () => 1_700_000_000_000 });
    await tool.handler(
      {
        operation: "define",
        blueprintId: "wall-row",
        title: "East wall row with lower layer and misplaced cell",
        observed: [],
        cells: [
          // Misplaced cell off to the side (must clear before placements without occluding x=82)
          { x: 84, y: 67, z: -236, expect: "empty" },
          // Lower layer (y=66) off to the side with clear sightline — must precede y=67
          { x: 83, y: 66, z: -237, expect: "masonry" },
          { x: 83, y: 66, z: -238, expect: "masonry" },
          // Upper wall row (y=67) along -z from actor at (82.6, 67, -234.5)
          { x: 82, y: 67, z: -237, expect: "masonry" },
          { x: 82, y: 67, z: -238, expect: "masonry" },
          { x: 82, y: 67, z: -239, expect: "masonry" },
          { x: 82, y: 67, z: -240, expect: "masonry" },
        ],
      },
      CTX
    );
    const observed = [
      { x: 84, y: 67, z: -236, actual: "loam" },
      // Solid supports underneath all targets
      { x: 83, y: 65, z: -237, actual: "stone" },
      { x: 83, y: 65, z: -238, actual: "stone" },
      { x: 82, y: 66, z: -237, actual: "masonry" },
      { x: 82, y: 66, z: -238, actual: "masonry" },
      { x: 82, y: 66, z: -239, actual: "masonry" },
      { x: 82, y: 66, z: -240, actual: "masonry" },
      // Empty target cells
      { x: 83, y: 66, z: -237, actual: "empty" },
      { x: 83, y: 66, z: -238, actual: "empty" },
      { x: 82, y: 67, z: -237, actual: "empty" },
      { x: 82, y: 67, z: -238, actual: "empty" },
      { x: 82, y: 67, z: -239, actual: "empty" },
      { x: 82, y: 67, z: -240, actual: "empty" },
    ];
    const clearRes = parseBody<{
      batchMode?: string;
      batch: Array<{ x: number; y: number; z: number; action: string }>;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "wall-row",
          observed,
          actorPosition: { x: 82.6, y: 67, z: -234.5 },
          actorEyePosition: { x: 82.6, y: 68.62, z: -234.5 },
          reachLimit: 7,
          maxCells: 10,
        },
        CTX
      )
    );
    assert.equal(clearRes.batchMode, "clear");
    assert.deepEqual(
      clearRes.batch.map((c) => `${c.action}@${c.x},${c.y},${c.z}`),
      ["clear@84,67,-236"],
      "Stage 1 clears misplaced cells without mixing placements"
    );

    const clearedObserved = observed.map((c) =>
      c.x === 84 && c.y === 67 && c.z === -236 ? { ...c, actual: "empty" } : c
    );
    const res = parseBody<{
      batchMode?: string;
      batch: Array<{ x: number; y: number; z: number; action: string }>;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "wall-row",
          observed: clearedObserved,
          actorPosition: { x: 82.6, y: 67, z: -234.5 },
          actorEyePosition: { x: 82.6, y: 68.62, z: -234.5 },
          reachLimit: 7,
          maxCells: 10,
        },
        CTX
      )
    );
    assert.equal(res.batchMode, "place");
    assert.deepEqual(
      res.batch.map((c) => `${c.action}@${c.x},${c.y},${c.z}`),
      [
        "place_or_set@83,66,-238",
        "place_or_set@83,66,-237",
        "place_or_set@82,67,-240",
        "place_or_set@82,67,-239",
        "place_or_set@82,67,-238",
        "place_or_set@82,67,-237",
      ],
      "Stage 2 placements run y-ascending and farthest-to-nearest per layer"
    );

    // When maxCells caps the batch, select the nearest reachable cells first, then order them back-to-front.
    const wallOnlyObserved = observed.filter(
      (o) => !(o.x === 84 && o.y === 67 && o.z === -236) && o.y !== 65 && !(o.x === 83 && o.y === 66)
    );
    const capped = parseBody<{
      batch: Array<{ x: number; y: number; z: number; action: string }>;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "wall-row",
          observed: wallOnlyObserved,
          sliceY: 67,
          actorPosition: { x: 82.6, y: 67, z: -234.5 },
          actorEyePosition: { x: 82.6, y: 68.62, z: -234.5 },
          reachLimit: 7,
          maxCells: 2,
        },
        CTX
      )
    );
    assert.deepEqual(
      capped.batch.map((c) => `${c.x},${c.y},${c.z}`),
      ["82,67,-238", "82,67,-237"],
      "maxCells selects the 2 nearest cells (-237, -238) and orders them back-to-front"
    );

    // When all cells are out of reach, needsVantageSample stays nearest-first so the actor walks to the closest cell.
    const far = parseBody<{
      batch: Array<{ x: number; y: number; z: number }>;
      needsVantageCount?: number;
      needsVantageSample?: Array<{ x: number; y: number; z: number }>;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "wall-row",
          observed: wallOnlyObserved,
          sliceY: 67,
          actorPosition: { x: 82.6, y: 67, z: -220 },
          actorEyePosition: { x: 82.6, y: 68.62, z: -220 },
          reachLimit: 4.5,
          maxCells: 2,
        },
        CTX
      )
    );
    assert.equal(far.batch.length, 0);
    assert.equal(far.needsVantageCount, 4);
    assert.deepEqual(
      far.needsVantageSample?.slice(0, 2).map((c) => `${c.x},${c.y},${c.z}`),
      ["82,67,-237", "82,67,-238"],
      "out-of-reach needsVantageSample remains nearest-first"
    );

    // Without actor coordinates (no distance), placement order remains deterministic coordinate order.
    const noActor = parseBody<{
      batch: Array<{ x: number; y: number; z: number }>;
    }>(
      await tool.handler(
        {
          operation: "next_batch",
          blueprintId: "wall-row",
          observed: wallOnlyObserved,
          sliceY: 67,
          maxCells: 4,
        },
        CTX
      )
    );
    assert.deepEqual(
      noActor.batch.map((c) => `${c.x},${c.y},${c.z}`),
      ["82,67,-240", "82,67,-239", "82,67,-238", "82,67,-237"],
      "deterministic coordinate order when actor position is omitted"
    );
  });

  it("bounds layerGuide on large multi-layer blueprints and keeps reconcile under the 32KB budget", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const cells: Array<{ x: number; y: number; z: number; expect: string }> = [];
    // 10x10 footprint across 7 layers (700 cells total):
    // y=64: 100 stone floor (40 matched, 60 missing)
    // y=65..67: 300 cells — 36x3=108 timber perimeter wall + 64x3=192 interior empty
    // y=68: 100 plank roof (all missing)
    // y=69: 100 shingle upper tier (all missing)
    // y=71: 100 shingle floating canopy (disconnected across empty y=70 -> temporarySupportCandidates at y=70)
    for (let x = 0; x < 10; x += 1) {
      for (let z = 0; z < 10; z += 1) {
        cells.push({ x, y: 64, z, expect: "stone" });
        const perimeter = x === 0 || x === 9 || z === 0 || z === 9;
        for (const y of [65, 66, 67]) {
          cells.push({ x, y, z, expect: perimeter ? "timber" : "empty" });
        }
        cells.push({ x, y: 68, z, expect: "plank" });
        cells.push({ x, y: 69, z, expect: "shingle" });
        cells.push({ x, y: 71, z, expect: "shingle" });
      }
    }
    const foundationCells = cells.filter((c) => c.y === 64);
    const wallCells = cells.filter((c) => c.y >= 65 && c.y <= 67);
    const roofCells = cells.filter((c) => c.y >= 68);
    const record: SpatialBlueprintRecord = {
      blueprintId: "hall_700",
      revision: 1,
      status: "in_progress",
      title: "Large 700-cell Hall",
      ...buildBlueprintMetadata(cells),
      cells,
      route: {
        phases: [
          { phaseId: "p1_floor", title: "Floor", cells: foundationCells },
          { phaseId: "p2_walls", title: "Walls", dependsOn: ["p1_floor"], cells: wallCells },
          { phaseId: "p3_roof", title: "Roof", dependsOn: ["p2_walls"], cells: roofCells },
        ],
      },
      updatedAt: 100,
    };
    await store.save(record);

    // Observe ground at y=63 (solid), partial floor matched at y=64 (x < 4), rest empty
    const observedCells: SpatialBlueprintObservedCell[] = [];
    for (let x = 0; x < 10; x += 1) {
      for (let z = 0; z < 10; z += 1) {
        observedCells.push({ x, y: 63, z, status: "observed", actual: "dirt", empty: false });
        observedCells.push({
          x, y: 64, z, status: "observed",
          actual: x < 4 ? "stone" : "empty",
          empty: x >= 4,
        });
        for (let y = 65; y <= 71; y += 1) {
          observedCells.push({ x, y, z, status: "observed", actual: "empty", empty: true });
        }
      }
    }

    const [tool] = createBlueprintTools({
      store,
      clock: () => 200,
      readObservedRegion: async () => observedCells,
    });
    const result = await tool!.handler({
      operation: "reconcile",
      blueprintId: "hall_700",
      actorPosition: { x: 0.5, y: 65, z: 0.5 },
      actorEyePosition: { x: 0.5, y: 66.62, z: 0.5 },
    }, CTX);

    assert.equal(result.status, "completed", result.content);
    const responseBytes = Buffer.byteLength(result.content, "utf8");
    assert.ok(
      responseBytes <= DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES,
      `expected reconcile response <= 32768 bytes, got ${responseBytes}`
    );

    const body = parseBody<{
      counts: { total: number; matched: number; missing: number; misplaced: number; unobserved: number };
      materialProgress: Record<string, { total: number; matched: number; remaining: number }>;
      phaseProgress: Array<{ phaseId: string; total: number; matched: number; missing: number }>;
      truncated: boolean;
      constructionAnalysis: {
        layerGuide: Array<{
          y: number;
          targets?: unknown[];
          totalTargets?: number;
          requiredEmptyCells?: unknown[];
          totalRequiredEmptyCells?: number;
          temporarySupportCells?: unknown[];
          totalTemporarySupportCells?: number;
        }>;
      };
    }>(result);

    assert.deepEqual(body.counts, {
      total: 700,
      matched: 40 + 192,
      missing: 60 + 108 + 100 + 200,
      misplaced: 0,
      unobserved: 0,
    });
    assert.deepEqual(body.materialProgress, {
      stone: { total: 100, matched: 40, remaining: 60 },
      timber: { total: 108, matched: 0, remaining: 108 },
      plank: { total: 100, matched: 0, remaining: 100 },
      shingle: { total: 200, matched: 0, remaining: 200 },
    });
    assert.equal(body.phaseProgress.length, 3);
    assert.equal(body.truncated, true);
    const layer65 = body.constructionAnalysis.layerGuide.find((l) => l.y === 65);
    assert.ok(layer65?.targets && layer65.targets.length === 24);
    assert.equal(layer65.totalTargets, 36);
    assert.ok(layer65.requiredEmptyCells && layer65.requiredEmptyCells.length === 24);
    assert.equal(layer65.totalRequiredEmptyCells, 64);

    // Small maxItems caps temporarySupportCells and records totalTemporarySupportCells.
    const smallCap = parseBody<typeof body>(await tool!.handler({
      operation: "reconcile",
      blueprintId: "hall_700",
      maxItems: 2,
      actorEyePosition: { x: 0.5, y: 66.62, z: 0.5 },
    }, CTX));
    const layerWithTemp = smallCap.constructionAnalysis.layerGuide.find(
      (l) => l.totalTemporarySupportCells !== undefined
    );
    assert.ok(layerWithTemp, "expected a layer with truncated temporarySupportCells");
    assert.equal(layerWithTemp.temporarySupportCells?.length, 2);
    assert.ok((layerWithTemp.totalTemporarySupportCells ?? 0) > 2);

    // layerGuideTruncated alone flips truncated=true when all cells are matched required-empty.
    const emptyCells = Array.from({ length: 10 }, (_, x) => ({ x, y: 0, z: 0, expect: "empty" }));
    const emptyObserved = emptyCells.map((c) => ({ ...c, status: "observed", actual: "empty", empty: true }));
    await store.save({
      blueprintId: "empty_layer",
      revision: 1,
      status: "in_progress",
      title: "Empty Layer",
      ...buildBlueprintMetadata(emptyCells),
      cells: emptyCells,
      updatedAt: 100,
    });
    const [emptyTool] = createBlueprintTools({
      store,
      readObservedRegion: async () => emptyObserved,
    });
    const emptyReconcile = parseBody<typeof body>(await emptyTool!.handler({
      operation: "reconcile",
      blueprintId: "empty_layer",
      maxItems: 4,
    }, CTX));
    assert.equal(emptyReconcile.counts.missing, 0);
    assert.equal(emptyReconcile.counts.misplaced, 0);
    assert.equal(emptyReconcile.counts.unobserved, 0);
    assert.equal(emptyReconcile.truncated, true);
    assert.equal(emptyReconcile.constructionAnalysis.layerGuide[0]?.requiredEmptyCells?.length, 4);
    assert.equal(emptyReconcile.constructionAnalysis.layerGuide[0]?.totalRequiredEmptyCells, 10);
  });

  it("progressively compacts reconcile responses to fit maxResponseBytes while preserving summaries", async (t) => {
    const store = createInMemorySpatialBlueprintStore();
    const cells: Array<{ x: number; y: number; z: number; expect: string }> = [];
    // Multi-layer blueprint with missing, misplaced, unobserved, requiredEmpty, and disconnected targets
    for (let x = 0; x < 8; x += 1) {
      for (let z = 0; z < 4; z += 1) {
        cells.push({ x, y: 10, z, expect: "stone" });
        cells.push({ x, y: 11, z, expect: z === 0 ? "timber" : "empty" });
        cells.push({ x, y: 12, z, expect: "plank" });
        cells.push({ x, y: 14, z, expect: "shingle" }); // disconnected -> temporarySupportCandidates
      }
    }
    const record: SpatialBlueprintRecord = {
      blueprintId: "budget_bp",
      revision: 1,
      status: "in_progress",
      title: "Budget Structure",
      ...buildBlueprintMetadata(cells),
      cells,
      route: {
        phases: [
          { phaseId: "p1", title: "Base", cells: cells.filter((c) => c.y <= 11) },
          { phaseId: "p2", title: "Upper", dependsOn: ["p1"], cells: cells.filter((c) => c.y > 11) },
        ],
      },
      updatedAt: 100,
    };
    await store.save(record);

    const observedCells: SpatialBlueprintObservedCell[] = [];
    for (let x = 0; x < 8; x += 1) {
      for (let z = 0; z < 4; z += 1) {
        observedCells.push({ x, y: 9, z, status: "observed", actual: "dirt", empty: false });
        // Leave x=7 at y=10 unobserved, x=6 misplaced, x=0..5 missing
        if (x < 7) {
          observedCells.push({
            x, y: 10, z, status: "observed",
            actual: x === 6 ? "dirt" : "empty",
            empty: x !== 6,
          });
        }
        observedCells.push({ x, y: 11, z, status: "observed", actual: "empty", empty: true });
        observedCells.push({ x, y: 12, z, status: "observed", actual: "empty", empty: true });
        observedCells.push({ x, y: 13, z, status: "observed", actual: "empty", empty: true });
        observedCells.push({ x, y: 14, z, status: "observed", actual: "empty", empty: true });
      }
    }

    const reconcileWithBudget = async (maxResponseBytes: number) => {
      const [tool] = createBlueprintTools({
        store,
        maxResponseBytes,
        clock: () => 200,
        readObservedRegion: async () => observedCells,
      });
      return tool!.handler({
        operation: "reconcile",
        blueprintId: "budget_bp",
        maxItems: 64,
        actorPosition: { x: 0.5, y: 10, z: 0.5 },
        actorEyePosition: { x: 0.5, y: 11.62, z: 0.5 },
      }, CTX);
    };

    const fullResult = await reconcileWithBudget(DEFAULT_BLUEPRINT_TOOL_MAX_RESPONSE_BYTES);
    assert.equal(fullResult.status, "completed", fullResult.content);
    const fullBytes = Buffer.byteLength(fullResult.content, "utf8");
    const fullBody = JSON.parse(fullResult.content) as {
      counts: Record<string, number>;
      materialProgress: Record<string, unknown>;
      phaseProgress: unknown[];
      complete: boolean;
      canComplete: boolean;
      status: string;
      bounds: unknown;
      truncated: boolean;
      missing: unknown[];
      resumePhase: { remainingCells: unknown[] };
      constructionAnalysis: {
        readyNow: unknown[];
        needsVantage: unknown[];
        waitingOnBlueprint: unknown[];
        needsTemporarySupport: unknown[];
        temporarySupportCandidates?: unknown[];
        layerGuide: Array<Record<string, unknown>>;
      };
    };
    assert.ok(Array.isArray(fullBody.constructionAnalysis.layerGuide[0]?.targets));
    assert.ok(fullBody.missing.length > 24);

    // Step 1 budget: just below fullBytes so compacting layerGuide alone fits.
    const step1Budget = fullBytes - 200;
    // Step 2 intermediate budget: small enough to shrink samples after compacting layerGuide.
    const step2MidBudget = 4_200;
    // Step 2 zero-sample budget: fits only when all coordinate samples shrink to 0.
    const step2ZeroBudget = 1_800;
    // Step 3 budget: impossibly tiny, must still fail cleanly with response_budget_exceeded.
    const impossibleBudget = 200;

    const cases = [
      { label: "step 1 compacts layerGuide to count-only summaries", budget: step1Budget, mode: "step1" },
      { label: "step 2 shrinks verbose coordinate arrays to mid limit", budget: step2MidBudget, mode: "step2_mid" },
      { label: "step 2 shrinks verbose coordinate arrays to 0", budget: step2ZeroBudget, mode: "step2_zero" },
      { label: "step 3 fails cleanly when even 0-sample summary exceeds budget", budget: impossibleBudget, mode: "fail" },
    ] as const;

    for (const row of cases) {
      await t.test(row.label, async () => {
        const res = await reconcileWithBudget(row.budget);
        if (row.mode === "fail") {
          assert.equal(res.status, "failed");
          assert.equal(res.metadata?.errorCode, "response_budget_exceeded");
          return;
        }
        assert.equal(res.status, "completed", res.content);
        assert.ok(Buffer.byteLength(res.content, "utf8") <= row.budget);
        const body = JSON.parse(res.content) as typeof fullBody;
        // Summary fields are always preserved identically
        assert.deepEqual(body.counts, fullBody.counts);
        assert.deepEqual(body.materialProgress, fullBody.materialProgress);
        assert.deepEqual(body.phaseProgress, fullBody.phaseProgress);
        assert.equal(body.complete, fullBody.complete);
        assert.equal(body.canComplete, fullBody.canComplete);
        assert.equal(body.status, fullBody.status);
        assert.deepEqual(body.bounds, fullBody.bounds);
        assert.equal(body.truncated, true);

        // layerGuide entries are count-only summaries with no coordinate arrays
        const layer11 = body.constructionAnalysis.layerGuide.find((l) => l.y === 11);
        assert.ok(layer11);
        assert.equal("targets" in layer11, false);
        assert.equal("requiredEmptyCells" in layer11, false);
        assert.equal(layer11.targetCount, 8);
        assert.equal(layer11.requiredEmptyCount, 24);
        assert.equal(layer11.upFaceVisibleFromCurrentEye, true);
        const layerWithTemp = body.constructionAnalysis.layerGuide.find(
          (l) => typeof l.temporarySupportCount === "number"
        );
        assert.ok(layerWithTemp && (layerWithTemp.temporarySupportCount as number) > 0);
        assert.equal("temporarySupportCells" in layerWithTemp, false);

        if (row.mode === "step1") {
          assert.equal(body.missing.length, fullBody.missing.length);
        } else if (row.mode === "step2_mid") {
          assert.ok(body.missing.length <= 12 && body.missing.length > 0);
          assert.ok(body.resumePhase.remainingCells.length <= 12);
        } else {
          assert.equal(body.missing.length, 0);
          assert.equal(body.constructionAnalysis.readyNow.length, 0);
          assert.equal(body.constructionAnalysis.needsTemporarySupport.length, 0);
          assert.equal(body.constructionAnalysis.temporarySupportCandidates?.length, 0);
          assert.equal(body.resumePhase.remainingCells.length, 0);
        }
      });
    }

    // Blueprint with no layerGuide (all unobserved solids, no empty cells) compacts directly via Step 2.
    await t.test("blueprint without layerGuide compacts unobserved samples via step 2", async () => {
      const unseenCells = Array.from({ length: 40 }, (_, x) => ({ x, y: 0, z: 0, expect: "stone" }));
      await store.save({
        blueprintId: "unseen_only",
        revision: 1,
        status: "planned",
        title: "Unseen Wall",
        ...buildBlueprintMetadata(unseenCells),
        cells: unseenCells,
        updatedAt: 100,
      });
      const [unseenTool] = createBlueprintTools({
        store,
        maxResponseBytes: 900,
        readObservedRegion: async () => [],
      });
      const res = await unseenTool!.handler({
        operation: "reconcile",
        blueprintId: "unseen_only",
        maxItems: 40,
      }, CTX);
      assert.equal(res.status, "completed", res.content);
      assert.ok(Buffer.byteLength(res.content, "utf8") <= 900);
      const body = JSON.parse(res.content) as {
        counts: { total: number; unobserved: number };
        unobserved: unknown[];
        truncated: boolean;
        constructionAnalysis: { layerGuide?: unknown };
      };
      assert.equal(body.constructionAnalysis.layerGuide, undefined);
      assert.equal(body.counts.total, 40);
      assert.equal(body.counts.unobserved, 40);
      assert.ok(body.unobserved.length <= 12);
      assert.equal(body.truncated, true);
    });
  });

  it("auto-resolves live actor pose when omitted, honors next_batch maxCells/limit up to 24, and surfaces nextVantages and stepReachableVantage", async (t) => {
    await t.test("resolveActorPose supplies live pose when omitted and yields to explicit pose", async () => {
      let calls = 0;
      const store = createInMemorySpatialBlueprintStore();
      const cells = [
        { x: 2, y: 1, z: 0, expect: "panel" },
        { x: 10, y: 1, z: 0, expect: "panel" },
      ];
      await store.save({
        blueprintId: "live_pose", revision: 1, status: "planned", title: "Live pose",
        ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
      });
      const [tool] = createBlueprintTools({
        store,
        resolveActorPose: () => {
          calls += 1;
          return { actorPosition: { x: 0.5, y: 1, z: 0.5 }, actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 } };
        },
      });
      const observed = [
        { x: 2, y: 0, z: 0, actual: "stone" }, { x: 2, y: 1, z: 0, actual: "empty" },
        { x: 10, y: 0, z: 0, actual: "stone" }, { x: 10, y: 1, z: 0, actual: "empty" },
        // Walkable stance at (9, 1, 0) for the far cell at x=10
        { x: 9, y: 0, z: 0, actual: "stone" }, { x: 9, y: 1, z: 0, actual: "empty" }, { x: 9, y: 2, z: 0, actual: "empty" },
      ];
      const auto = parseBody<{
        batch: Array<{ x: number }>;
        nextVantages?: Array<{ x: number; y: number; z: number }>;
        hint: string;
      }>(await tool!.handler({ operation: "next_batch", blueprintId: "live_pose", observed }, CTX));
      assert.equal(calls, 1);
      assert.deepEqual(auto.batch.map((c) => c.x), [2]);
      assert.deepEqual(auto.nextVantages?.map(({ x, y, z }) => [x, y, z]), [[9, 1, 0]]);
      assert.match(auto.hint, /nextVantages\[0\]/);

      // Explicit pose bypasses resolveActorPose
      const explicit = parseBody<{ batch: Array<{ x: number }> }>(await tool!.handler({
        operation: "next_batch", blueprintId: "live_pose", observed,
        actorPosition: { x: 9.5, y: 1, z: 0.5 }, actorEyePosition: { x: 9.5, y: 2.62, z: 0.5 },
      }, CTX));
      assert.equal(calls, 1);
      assert.deepEqual(explicit.batch.map((c) => c.x), [10]);
    });

    await t.test("next_batch defaults to 12, honors limit alias up to 24, and rejects 25", async () => {
      const store = createInMemorySpatialBlueprintStore();
      const cells = Array.from({ length: 24 }, (_, i) => ({ x: i % 6, y: 1, z: Math.floor(i / 6), expect: "panel" }));
      await store.save({
        blueprintId: "wide_batch", revision: 1, status: "planned", title: "Wide batch",
        ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
      });
      const [tool] = createBlueprintTools({ store });
      const observed = cells.flatMap(({ x, z }) => [
        { x, y: 0, z, actual: "stone" },
        { x, y: 1, z, actual: "empty" },
      ]);
      for (const [label, extra, expectedLen] of [
        ["default 12", {}, 12],
        ["limit alias 18", { limit: 18 }, 18],
        ["maxCells 24", { maxCells: 24 }, 24],
      ] as const) {
        const res = parseBody<{ batch: unknown[] }>(await tool!.handler({
          operation: "next_batch", blueprintId: "wide_batch", observed, ...extra,
        }, CTX));
        assert.equal(res.batch.length, expectedLen, label);
      }
      const tooMany = await tool!.handler({
        operation: "next_batch", blueprintId: "wide_batch", observed, maxCells: 25,
      }, CTX);
      assert.equal(tooMany.status, "failed");
      assert.equal(tooMany.metadata?.errorCode, "invalid_arguments");
    });

    await t.test("stepReachableVantage surfaces a same-level stance when elevated vantages fill candidateVantages", async () => {
      const store = createInMemorySpatialBlueprintStore();
      // 4 elevated targets at y=75 reachable from 3 rooftop stances at y=74, plus 1 ground target at y=70 reachable from y=70
      const cells = [
        { x: 10, y: 75, z: 10, expect: "panel" },
        { x: 11, y: 75, z: 10, expect: "panel" },
        { x: 12, y: 75, z: 10, expect: "panel" },
        { x: 10, y: 70, z: 10, expect: "panel" },
      ];
      await store.save({
        blueprintId: "elevated_vantages", revision: 1, status: "planned", title: "Elevated vantages",
        ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
      });
      const [tool] = createBlueprintTools({ store });
      const observed = [
        // Support & empty targets
        { x: 10, y: 74, z: 10, actual: "stone" }, { x: 11, y: 74, z: 10, actual: "stone" }, { x: 12, y: 74, z: 10, actual: "stone" },
        { x: 10, y: 75, z: 10, actual: "empty" }, { x: 11, y: 75, z: 10, actual: "empty" }, { x: 12, y: 75, z: 10, actual: "empty" },
        { x: 10, y: 69, z: 10, actual: "stone" }, { x: 10, y: 70, z: 10, actual: "empty" },
        // 3 rooftop stances at y=74 (each reaches all 3 rooftop targets)
        ...[9, 10, 11].flatMap((x) => [
          { x, y: 73, z: 11, actual: "stone" },
          { x, y: 74, z: 11, actual: "empty" },
          { x, y: 75, z: 11, actual: "empty" },
        ]),
        // 1 ground stance at y=70 (reaches only 1 ground target)
        { x: 9, y: 69, z: 10, actual: "stone" },
        { x: 9, y: 70, z: 10, actual: "empty" },
        { x: 9, y: 71, z: 10, actual: "empty" },
      ];
      const res = parseBody<{
        candidateVantages?: Array<{ y: number; reachableTargets: number }>;
        stepReachableVantage?: { x: number; y: number; z: number; reachableTargets: number; distanceFromActor: number };
        hint: string;
      }>(await tool!.handler({
        operation: "next_batch", blueprintId: "elevated_vantages", observed,
        actorPosition: { x: 0.5, y: 70, z: 10.5 }, actorEyePosition: { x: 0.5, y: 71.62, z: 10.5 },
      }, CTX));
      assert.equal(res.candidateVantages?.length, 3);
      assert.ok(res.candidateVantages!.every((v) => v.y === 74));
      assert.deepEqual(res.stepReachableVantage, { x: 9, y: 70, z: 10, reachableTargets: 1, distanceFromActor: 9 });
      assert.match(res.hint, /stepReachableVantage/);
    });

    await t.test("does not cap a horizontally enclosed lower-layer floor solid in the same phase", async () => {
      const store = createInMemorySpatialBlueprintStore();
      // 3x3 subfloor at y=70 with center (1,70,1) missing and 4 cardinal neighbors solid, plus floor at y=71
      const subfloor = [0, 1, 2].flatMap((x) => [0, 1, 2].map((z) => ({ x, y: 70, z, expect: "cobble" })));
      const floor = [
        { x: 0, y: 71, z: 1, expect: "plank" },
        { x: 1, y: 71, z: 1, expect: "plank" },
      ];
      const cells = [...subfloor, ...floor];
      await store.save({
        blueprintId: "stacked_slab", revision: 1, status: "planned", title: "Stacked slab",
        ...buildBlueprintMetadata(cells), cells,
        route: { phases: [{ phaseId: "p2_floor", title: "Floor", cells }] },
        updatedAt: 1,
      });
      const [tool] = createBlueprintTools({ store });
      // (1,70,1) is missing with no visible support from eye, while (0,71,1) is matched and adjacent to (1,71,1)
      const observed = [
        ...subfloor.map((c) => ({ ...c, actual: c.x === 1 && c.z === 1 ? "empty" : "cobble" })),
        { x: 0, y: 71, z: 1, actual: "plank" },
        { x: 1, y: 71, z: 1, actual: "empty" },
      ];
      const res = parseBody<{ batch: Array<{ x: number; y: number; z: number }> }>(await tool!.handler({
        operation: "next_batch", blueprintId: "stacked_slab", observed,
        actorPosition: { x: 0.5, y: 72, z: 1.5 }, actorEyePosition: { x: 0.5, y: 73.62, z: 1.5 },
      }, CTX));
      // (1,70,1) has visible side supports so it must be placed BEFORE (1,71,1); if (1,70,1) is unobserved, (1,71,1) must NOT cap over it.
      const idx70 = res.batch.findIndex((c) => c.x === 1 && c.y === 70 && c.z === 1);
      const idx71 = res.batch.findIndex((c) => c.x === 1 && c.y === 71 && c.z === 1);
      assert.ok(idx70 !== -1, "lower subfloor cell scheduled");
      assert.ok(idx71 === -1 || idx70 < idx71, "lower cell placed before upper cap");

      // Now hide (1,70,1) as unobserved -> (1,71,1) must NOT be scheduled on top of it
      const observedHidden = observed.filter((c) => !(c.x === 1 && c.y === 70 && c.z === 1));
      const blocked = parseBody<{ batch: Array<{ x: number; y: number; z: number }> }>(await tool!.handler({
        operation: "next_batch", blueprintId: "stacked_slab", observed: observedHidden,
        actorPosition: { x: 0.5, y: 72, z: 1.5 }, actorEyePosition: { x: 0.5, y: 73.62, z: 1.5 },
      }, CTX));
      assert.equal(blocked.batch.some((c) => c.x === 1 && c.y === 71 && c.z === 1), false);
    });

    await t.test("reconciles flowing non-source fluid targets as missing rather than matched", async () => {
      const cases = [
        {
          label: "fluid source level=0 matches",
          expect: "water",
          actual: "water",
          properties: { level: 0 } as Record<string, string | number | boolean> | undefined,
          expectedCounts: { matched: 1, missing: 0, misplaced: 0 },
        },
        {
          label: "falling fluid level=8 is missing (not matched or misplaced)",
          expect: "water",
          actual: "water",
          properties: { level: 8 },
          expectedCounts: { matched: 0, missing: 1, misplaced: 0 },
        },
        {
          label: "flowing fluid string level='3' is missing",
          expect: "water",
          actual: "water",
          properties: { level: "3" },
          expectedCounts: { matched: 0, missing: 1, misplaced: 0 },
        },
        {
          label: "fluid without level property still matches for legacy observations",
          expect: "water",
          actual: "water",
          properties: undefined,
          expectedCounts: { matched: 1, missing: 0, misplaced: 0 },
        },
        {
          label: "non-fluid target ignores level property",
          expect: "stone",
          actual: "stone",
          properties: { level: 8 },
          expectedCounts: { matched: 1, missing: 0, misplaced: 0 },
        },
      ] as const;

      for (const row of cases) {
        const store = createInMemorySpatialBlueprintStore();
        const cells = [{ x: 1, y: 70, z: 1, expect: row.expect }];
        await store.save({
          blueprintId: "fluid_check", revision: 1, status: "in_progress", title: "Fluid check",
          ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
        });
        const [tool] = createBlueprintTools({ store, fluidLabels: ["water", "lava"] });
        const obs = {
          x: 1, y: 70, z: 1, actual: row.actual,
          ...(row.properties === undefined ? {} : { properties: row.properties }),
        };
        const res = parseBody<{ counts: { matched: number; missing: number; misplaced: number } }>(
          await tool!.handler({ operation: "reconcile", blueprintId: "fluid_check", observed: [obs] }, CTX)
        );
        assert.partialDeepStrictEqual(res.counts, row.expectedCounts, row.label);
      }

      // Integrity audit also flags a fluid source degraded to flowing water (level=8).
      const waterCells = [{ x: 1, y: 70, z: 1, expect: "water" }];
      const completedRecord = {
        blueprintId: "farm_water", revision: 1, status: "completed" as const, title: "Farm water",
        ...buildBlueprintMetadata(waterCells), cells: waterCells, updatedAt: 1,
        progress: {
          blueprintId: "farm_water", revision: 1, status: "completed" as const, updatedAt: 1,
          totalCells: 1, matchedCells: 1, missingCells: 0, misplacedCells: 0, unobservedCells: 0,
          observedCellStatuses: { "1,70,1": "matched" as const },
        },
      };
      const audit = auditBlueprintIntegrity(
        completedRecord,
        [{ x: 1, y: 70, z: 1, status: "observed", actual: "water", empty: false, properties: { level: 8 } }],
        { fluidLabels: new Set(["water"]) },
      );
      assert.equal(audit.degraded, true);
      assert.equal(audit.breachedSolidCount, 1);
    });

    await t.test("two-stage homogeneous next_batch separates Stage 1 pure clearing from Stage 2 strict layer-by-layer DAG placement", async (st) => {
      await st.test("Stage 1 emits pure top-down near-to-far clear batches (mixing empty & wrong_material) without placements, unlocks occluded removals, and preserves maxCells truncation", async () => {
        const store = createInMemorySpatialBlueprintStore();
        const cells = [
          { x: 0, y: 81, z: 1, expect: "empty" },
          { x: 0, y: 80, z: 1, expect: "cobble" },
          { x: 0, y: 80, z: 2, expect: "cobble" },
          { x: 1, y: 80, z: 1, expect: "cobble" }, // missing placement ready right beside actor
        ];
        await store.save({
          blueprintId: "stage1_pure_clear", revision: 1, status: "planned", title: "Stage 1 clear",
          ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
        });
        const [tool] = createBlueprintTools({ store });
        // (0,81,1) is required-empty obstruction above (0,80,1); (0,80,1) & (0,80,2) are wrong_material soil;
        // (1,80,1) is already empty and ready to place -> MUST NOT be mixed into Stage 1!
        const observed = [
          { x: 0, y: 79, z: 1, actual: "soil" },
          { x: 0, y: 79, z: 2, actual: "soil" },
          { x: 1, y: 79, z: 1, actual: "soil" },
          { x: 0, y: 81, z: 1, actual: "temp_block" },
          { x: 0, y: 80, z: 1, actual: "soil" },
          { x: 0, y: 80, z: 2, actual: "soil" },
          { x: 1, y: 80, z: 1, actual: "empty" },
        ];
        const stage1 = parseBody<{
          batchMode?: string;
          batch: Array<{ x: number; y: number; z: number; action: string }>;
          clearFirst?: unknown;
          hint: string;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId: "stage1_pure_clear", observed,
          actorPosition: { x: 0.5, y: 81, z: -0.5 }, actorEyePosition: { x: 0.5, y: 82.62, z: -0.5 },
        }, CTX));
        assert.equal(stage1.batchMode, "clear");
        assert.equal(stage1.clearFirst, undefined);
        assert.deepEqual(
          stage1.batch.map(({ x, y, z, action }) => [x, y, z, action]),
          [
            [0, 81, 1, "clear"],
            [0, 80, 1, "clear"],
            [0, 80, 2, "clear"],
          ],
          "Stage 1 clears top-down, near-to-far and excludes ready placement (1,80,1)"
        );
        assert.match(stage1.hint, /Clear stage:.*Placements begin automatically once clearing finishes/);

        // maxCells=1 truncation must NOT mark remaining reachable removals as occluded.
        const truncated = parseBody<{
          batchMode?: string;
          batch: Array<{ y: number; z: number; action: string }>;
          needsVantageCount?: number;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId: "stage1_pure_clear", observed, maxCells: 1,
          actorPosition: { x: 0.5, y: 81, z: -0.5 }, actorEyePosition: { x: 0.5, y: 82.62, z: -0.5 },
        }, CTX));
        assert.equal(truncated.batchMode, "clear");
        assert.deepEqual(truncated.batch.map(({ y, z, action }) => [y, z, action]), [[81, 1, "clear"]]);
        assert.equal(truncated.needsVantageCount, undefined);

        // Once all removals are cleared, Stage 2 emits pure bottom-up, far-to-near placements.
        const stage2Obs = observed.map((c) =>
          c.y >= 80 ? { ...c, actual: "empty" } : c
        );
        const stage2 = parseBody<{
          batchMode?: string;
          batch: Array<{ x: number; y: number; z: number; action: string; face?: string }>;
          hint: string;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId: "stage1_pure_clear", observed: stage2Obs,
          actorPosition: { x: 0.5, y: 81, z: -0.5 }, actorEyePosition: { x: 0.5, y: 82.62, z: -0.5 },
        }, CTX));
        assert.equal(stage2.batchMode, "place");
        assert.deepEqual(
          stage2.batch.map(({ x, y, z, action, face }) => [x, y, z, action, face]),
          [
            [0, 80, 2, "place_or_set", "up"],
            [1, 80, 1, "place_or_set", "up"],
            [0, 80, 1, "place_or_set", "up"],
          ],
          "Stage 2 places farthest-to-nearest with verified supports"
        );
        assert.match(stage2.hint, /Place stage:.*bottom-up, far-to-near/);
      });

      await st.test("Stage 1 hard gate keeps removal-only vantages when removals exist elsewhere and falls through to Stage 2 when all removals are sealed", async () => {
        const cases = [
          {
            label: "unsealed distant removal keeps batchMode clear with removal-only vantage",
            sealRemoval: false,
            expectedMode: "clear",
            expectedBatchActions: [] as readonly string[],
            expectedVantages: [[10, 81, 12]],
          },
          {
            label: "sealed removal falls through to Stage 2 placement immediately",
            sealRemoval: true,
            expectedMode: "place",
            expectedBatchActions: ["place_or_set"],
            expectedVantages: undefined,
          },
        ] as const;

        for (const row of cases) {
          const store = createInMemorySpatialBlueprintStore();
          const cells = [
            { x: 10, y: 80, z: 10, expect: "empty" }, // distant removal
            { x: 0, y: 80, z: 2, expect: "cobble" }, // ready placement right in front of actor
          ];
          await store.save({
            blueprintId: `stage1_gate_${row.sealRemoval}`, revision: 1, status: "planned", title: "Stage 1 gate",
            ...buildBlueprintMetadata(cells), cells, updatedAt: 1,
          });
          const [tool] = createBlueprintTools({ store });
          const observed = [
            // Ready placement near actor at (0.5, 81, 0.5)
            { x: 0, y: 79, z: 2, actual: "soil" },
            { x: 0, y: 80, z: 2, actual: "empty" },
            // Distant removal at (10,80,10) behind a wall from actor, with a valid stance at (10,81,12)
            { x: 10, y: 80, z: 10, actual: "rubbish" },
            { x: 9, y: 80, z: 10, actual: "stone" },
            { x: 10, y: 79, z: 10, actual: "stone" },
            { x: 10, y: 81, z: 10, actual: "stone" },
            { x: 11, y: 80, z: 10, actual: "stone" },
            { x: 10, y: 80, z: 9, actual: "stone" },
            ...(row.sealRemoval ? [{ x: 10, y: 80, z: 11, actual: "stone" }] : [{ x: 10, y: 80, z: 11, actual: "empty" }]),
            // Stance near distant removal (cannot reach (0,80,2))
            { x: 10, y: 80, z: 12, actual: "stone" },
            { x: 10, y: 81, z: 12, actual: "empty" },
            { x: 10, y: 82, z: 12, actual: "empty" },
          ];
          const res = parseBody<{
            batchMode?: string;
            batch: Array<{ action: string }>;
            candidateVantages?: Array<{ x: number; y: number; z: number }>;
          }>(await tool!.handler({
            operation: "next_batch", blueprintId: `stage1_gate_${row.sealRemoval}`, observed,
            actorPosition: { x: 0.5, y: 81, z: 0.5 }, actorEyePosition: { x: 0.5, y: 82.62, z: 0.5 },
          }, CTX));
          assert.equal(res.batchMode, row.expectedMode, row.label);
          assert.deepEqual(res.batch.map(({ action }) => action), row.expectedBatchActions, row.label);
          assert.deepEqual(
            res.candidateVantages?.map(({ x, y, z }) => [x, y, z]),
            row.expectedVantages,
            row.label,
          );
        }
      });

      await st.test("Stage 2 strict phase-wide layer barrier defers y+1 even across >2 blocks, unlocks in same batch, releases on deadlock, and excludes below-eye pit vantage", async () => {
        const cases = [
          {
            label: "defers nearby y=81 when lower y=80 has a vantage",
            upperX: 1,
            includeLowerVantage: true,
            expectUpperScheduled: false,
            expectCandidateVantages: true,
          },
          {
            label: "strict phase-wide barrier also defers distant y=81 (>2 blocks away) until y=80 finishes",
            upperX: 10,
            includeLowerVantage: true,
            expectUpperScheduled: false,
            expectCandidateVantages: true,
          },
          {
            label: "deadlock fail-safe releases y=81 when lower y=80 has no reachable vantage",
            upperX: 1,
            includeLowerVantage: false,
            expectUpperScheduled: true,
            expectCandidateVantages: false,
          },
        ] as const;

        for (const row of cases) {
          const store = createInMemorySpatialBlueprintStore();
          const cells = [
            { x: 1, y: 80, z: 2, expect: "cobble" },
            { x: row.upperX, y: 81, z: 1, expect: "cobble" },
          ];
          await store.save({
            blueprintId: `barrier_${row.upperX}_${row.includeLowerVantage}`, revision: 1, status: "planned", title: "Strict layer barrier",
            ...buildBlueprintMetadata(cells), cells,
            route: { phases: [{ phaseId: "p1", title: "Site", cells }] },
            updatedAt: 1,
          });
          const [tool] = createBlueprintTools({ store });
          const observed = [
            { x: row.upperX, y: 80, z: 1, actual: "cobble" },
            { x: row.upperX, y: 81, z: 1, actual: "empty" },
            { x: 1, y: 79, z: 2, actual: "soil" },
            { x: 1, y: 80, z: 2, actual: "empty" },
            { x: 1, y: 81, z: 2, actual: "stone" },
            ...(row.includeLowerVantage
              ? [
                  { x: 1, y: 80, z: 4, actual: "stone" },
                  { x: 1, y: 81, z: 4, actual: "empty" },
                  { x: 1, y: 82, z: 4, actual: "empty" },
                  { x: 1, y: 80, z: 3, actual: "empty" },
                ]
              : []),
          ];
          const res = parseBody<{
            batchMode?: string;
            batch: Array<{ x: number; y: number; z: number }>;
            candidateVantages?: Array<{ x: number; y: number; z: number }>;
          }>(await tool!.handler({
            operation: "next_batch", blueprintId: `barrier_${row.upperX}_${row.includeLowerVantage}`, observed,
            actorPosition: { x: row.upperX + 0.5, y: 81, z: -0.5 },
            actorEyePosition: { x: row.upperX + 0.5, y: 82.62, z: -0.5 },
          }, CTX));
          assert.equal(res.batchMode, "place", row.label);
          assert.equal(
            res.batch.some((c) => c.x === row.upperX && c.y === 81 && c.z === 1),
            row.expectUpperScheduled,
            row.label,
          );
          if (row.expectCandidateVantages) {
            assert.ok((res.candidateVantages?.length ?? 0) > 0, `${row.label}: surfaces lower vantage`);
          }
        }

        // Stage 2 placement vantage search excludes below-eye pit stance (eye.y < support top y).
        const pitStore = createInMemorySpatialBlueprintStore();
        const pitCells = [{ x: 10, y: 80, z: 10, expect: "cobble" }];
        await pitStore.save({
          blueprintId: "pit_vantage_stage2", revision: 1, status: "planned", title: "Stage 2 pit vantage",
          ...buildBlueprintMetadata(pitCells), cells: pitCells, updatedAt: 1,
        });
        const [pitTool] = createBlueprintTools({ store: pitStore });
        const pitObs = [
          { x: 10, y: 79, z: 10, actual: "soil" },
          { x: 10, y: 80, z: 10, actual: "empty" },
          { x: 10, y: 77, z: 12, actual: "stone" },
          { x: 10, y: 78, z: 12, actual: "empty" },
          { x: 10, y: 79, z: 12, actual: "empty" },
          { x: 10, y: 80, z: 12, actual: "stone" },
          { x: 10, y: 81, z: 12, actual: "empty" },
          { x: 10, y: 82, z: 12, actual: "empty" },
        ];
        const pitRes = parseBody<{ candidateVantages?: Array<{ x: number; y: number; z: number }> }>(
          await pitTool!.handler({
            operation: "next_batch", blueprintId: "pit_vantage_stage2", observed: pitObs,
            actorPosition: { x: 0.5, y: 81, z: 10.5 }, actorEyePosition: { x: 0.5, y: 82.62, z: 10.5 },
          }, CTX)
        );
        assert.deepEqual(pitRes.candidateVantages?.map(({ x, y, z }) => [x, y, z]), [[10, 81, 12]]);
      });

      await st.test("barrier-deferred upper cell unlocks in the same batch after its lower neighbor is placed, and stepReachableVantage hint is surfaced", async () => {
        const store = createInMemorySpatialBlueprintStore();
        const cells = [
          { x: 2, y: 80, z: 1, expect: "cobble" },
          { x: 1, y: 81, z: 1, expect: "cobble" },
        ];
        await store.save({
          blueprintId: "barrier_same_batch_unlock", revision: 1, status: "planned", title: "Same-batch unlock",
          ...buildBlueprintMetadata(cells), cells,
          route: { phases: [{ phaseId: "p1", title: "Site", cells }] },
          updatedAt: 1,
        });
        const [tool] = createBlueprintTools({ store });
        const observed = [
          { x: 2, y: 79, z: 1, actual: "soil" },
          { x: 2, y: 80, z: 1, actual: "empty" },
          { x: 1, y: 80, z: 1, actual: "cobble" },
          { x: 1, y: 81, z: 1, actual: "empty" },
        ];
        const unlocked = parseBody<{ batchMode?: string; batch: Array<{ x: number; y: number }> }>(await tool!.handler({
          operation: "next_batch", blueprintId: "barrier_same_batch_unlock", observed,
          actorPosition: { x: 1.5, y: 81, z: 0.3 }, actorEyePosition: { x: 1.5, y: 82.62, z: 0.3 },
        }, CTX));
        assert.equal(unlocked.batchMode, "place");
        assert.deepEqual(unlocked.batch.map(({ x, y }) => [x, y]), [[2, 80], [1, 81]]);

        // Verify stepReachableVantage hint on occluded cleanup case (cleanupHint branch).
        const clearCells = [
          { x: 10, y: 77, z: 10, expect: "empty" },
          { x: 11, y: 77, z: 10, expect: "empty" },
          { x: 12, y: 77, z: 10, expect: "empty" },
          { x: 10, y: 70, z: 10, expect: "empty" },
        ];
        await store.save({
          blueprintId: "step_vantage_cleanup_hint", revision: 1, status: "planned", title: "Step vantage hint",
          ...buildBlueprintMetadata(clearCells), cells: clearCells, updatedAt: 1,
        });
        const cleanupObs = [
          ...[70, 71, 72, 73, 74, 75, 76, 77, 78].flatMap((y) =>
            [9, 10, 11].map((z) => ({ x: 8, y, z, actual: "stone" }))
          ),
          { x: 10, y: 77, z: 10, actual: "rubbish" }, { x: 11, y: 77, z: 10, actual: "rubbish" },
          { x: 12, y: 77, z: 10, actual: "rubbish" }, { x: 10, y: 70, z: 10, actual: "rubbish" },
          ...[9, 10, 11].flatMap((x) => [
            { x, y: 75, z: 11, actual: "stone" },
            { x, y: 76, z: 11, actual: "empty" },
            { x, y: 77, z: 11, actual: "empty" },
          ]),
          { x: 9, y: 69, z: 10, actual: "stone" },
          { x: 9, y: 70, z: 10, actual: "empty" },
          { x: 9, y: 71, z: 10, actual: "empty" },
        ];
        const hinted = parseBody<{
          batchMode?: string;
          batch: unknown[];
          stepReachableVantage?: { y: number };
          hint: string;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId: "step_vantage_cleanup_hint", observed: cleanupObs,
          actorPosition: { x: 7.5, y: 70, z: 10.5 }, actorEyePosition: { x: 7.5, y: 71.62, z: 10.5 },
        }, CTX));
        assert.equal(hinted.batchMode, "clear");
        assert.equal(hinted.batch.length, 0);
        assert.equal(hinted.stepReachableVantage?.y, 70);
        assert.match(hinted.hint, /cleanup cell\(s\).*stepReachableVantage/);
      });

      await st.test("terrain-damage repair never clears intact matched blocks and jumps directly to Stage 2 fill for crater holes", async () => {
        const store = createInMemorySpatialBlueprintStore();
        const [tool] = createBlueprintTools({ store, clock: () => 1_000 });
        const floor = [0, 1, 2, 3, 4].map((x) => ({ x, y: 70, z: 2, expect: "cobble" }));
        const wall = [0, 1, 2, 3, 4].map((x) => ({ x, y: 71, z: 2, expect: "cobble" }));
        const clearance = [{ x: 1, y: 71, z: 1, expect: "empty" }];
        const cells = [...floor, ...wall, ...clearance];
        parseBody(await tool!.handler({
          operation: "define", blueprintId: "repair_safety", title: "Repair safety wall", cells,
          route: { phases: [{ phaseId: "structure", title: "Structure", cells }] },
        }, CTX));
        const intactObs = [
          ...[0, 1, 2, 3, 4].map((x) => ({ x, y: 69, z: 2, actual: "soil" })),
          ...floor.map((c) => ({ ...c, actual: "cobble" })),
          ...wall.map((c) => ({ ...c, actual: "cobble" })),
          { x: 1, y: 71, z: 1, actual: "empty" },
        ];
        parseBody(await tool!.handler({ operation: "complete", blueprintId: "repair_safety", observed: intactObs }, CTX));

        // Explosion blows 4 wall cells (1..4,71,2) into empty holes while 6 other solid blocks stay intact.
        const damagedObs = intactObs.map((c) =>
          c.y === 71 && c.z === 2 && c.x >= 1 ? { ...c, actual: "empty" } : c
        );
        const completedRecord = await store.get("repair_safety");
        assert.ok(completedRecord);
        const audit = auditBlueprintIntegrity(completedRecord, damagedObs.map((c) => ({
          ...c, status: "observed" as const, empty: c.actual === "empty",
        })), { clock: () => 2_000 });
        assert.equal(audit.degraded, true);
        assert.ok(audit.progress);
        await store.save({ ...completedRecord, status: "in_progress", progress: { ...audit.progress, status: "in_progress" } });

        const repair = parseBody<{
          batchMode?: string;
          batch: Array<{ x: number; y: number; z: number; action: string }>;
        }>(await tool!.handler({
          operation: "next_batch", blueprintId: "repair_safety", observed: damagedObs,
          actorPosition: { x: 2.5, y: 71, z: 0.5 }, actorEyePosition: { x: 2.5, y: 72.62, z: 0.5 },
        }, CTX));
        assert.equal(repair.batchMode, "place", "crater holes skip Stage 1 and go straight to Stage 2 fill");
        assert.deepEqual(
          repair.batch.map(({ x, y, z, action }) => [x, y, z, action]),
          [[4, 71, 2, "place_or_set"], [1, 71, 2, "place_or_set"], [3, 71, 2, "place_or_set"], [2, 71, 2, "place_or_set"]],
          "only the 4 damaged holes are filled; none of the 6 intact blocks are ever cleared or touched"
        );
      });

      await st.test("Stage 2 orders transform_in_place bottom-up far-to-near, deduplicates occluded barrier unlocks without maxCells starvation, and keeps clear batchMode on sealed-only removals", async () => {
        // 1. Stage 2 transform_in_place ordering: bottom-up (y ASC), farthest-to-nearest (distance DESC).
        const tStore = createInMemorySpatialBlueprintStore();
        const [tTool] = createBlueprintTools({
          store: tStore,
          inPlaceTransformations: [{ from: ["soil"], to: "tilled_soil" }],
        });
        const tCells = [
          { x: 0, y: 80, z: 1, expect: "tilled_soil" },
          { x: 0, y: 80, z: 2, expect: "tilled_soil" },
          { x: 1, y: 81, z: 1, expect: "tilled_soil" },
        ];
        parseBody(await tTool!.handler({ operation: "define", blueprintId: "transform_order", title: "Transform order", cells: tCells }, CTX));
        const tRes = parseBody<{ batchMode?: string; batch: Array<{ y: number; z: number; action: string }> }>(
          await tTool!.handler({
            operation: "next_batch", blueprintId: "transform_order",
            observed: tCells.map((c) => ({ ...c, actual: "soil" })),
            actorPosition: { x: 0.5, y: 80, z: 0.3 }, actorEyePosition: { x: 0.5, y: 81.62, z: 0.3 },
          }, CTX)
        );
        assert.equal(tRes.batchMode, "place");
        assert.deepEqual(
          tRes.batch.map(({ y, z, action }) => [y, z, action]),
          [[80, 2, "transform_in_place"], [80, 1, "transform_in_place"], [81, 1, "transform_in_place"]],
          "Stage 2 transform_in_place runs bottom-up and farthest-to-nearest"
        );

        // 2. Occluded barrier-unlocked cell under maxCells=3 must not duplicate needsVantageCount or starve later placeable cells.
        const uStore = createInMemorySpatialBlueprintStore();
        const uCells = [
          { x: 0, y: 80, z: 2, expect: "cobble" }, // lower layer; placing it occludes (0,81,3)'s north-face support at (0,81,4)
          { x: 0, y: 81, z: 3, expect: "cobble" }, // A: nearest y=81, becomes occluded after (0,80,2) is placed
          { x: 2, y: 81, z: 3, expect: "cobble" }, // B: placeable y=81
          { x: -2, y: 81, z: 3, expect: "cobble" }, // C: placeable y=81 (would be starved if A were retried)
        ];
        await uStore.save({
          blueprintId: "unlock_no_dup_starve", revision: 1, status: "planned", title: "Unlock dedupe",
          ...buildBlueprintMetadata(uCells), cells: uCells,
          route: { phases: [{ phaseId: "p1", title: "Site", cells: uCells }] },
          updatedAt: 1,
        });
        const [uTool] = createBlueprintTools({ store: uStore });
        const uObs = [
          { x: 0, y: 79, z: 2, actual: "soil" },
          { x: 0, y: 80, z: 2, actual: "empty" },
          { x: 0, y: 81, z: 3, actual: "empty" },
          { x: 0, y: 81, z: 4, actual: "stone" },
          { x: 2, y: 81, z: 3, actual: "empty" },
          { x: 2, y: 81, z: 4, actual: "stone" },
          { x: -2, y: 81, z: 3, actual: "empty" },
          { x: -2, y: 81, z: 4, actual: "stone" },
        ];
        const uRes = parseBody<{
          batchMode?: string;
          batch: Array<{ x: number; y: number; z: number }>;
          needsVantageCount?: number;
        }>(await uTool!.handler({
          operation: "next_batch", blueprintId: "unlock_no_dup_starve", observed: uObs,
          actorPosition: { x: 0.5, y: 79, z: 0.5 }, actorEyePosition: { x: 0.5, y: 80.62, z: 0.5 },
          reachLimit: 6, maxCells: 3,
        }, CTX));
        assert.equal(uRes.batchMode, "place");
        assert.deepEqual(
          uRes.batch.map(({ x, y, z }) => [x, y, z]),
          [[0, 80, 2], [-2, 81, 3], [2, 81, 3]],
          "all 3 placeable cells fill maxCells without starving C"
        );
        assert.equal(uRes.needsVantageCount, 1, "occluded unlocked cell A is recorded once, never duplicated");

        // 3. Sealed-only removal with no Stage 2 targets keeps batchMode: "clear".
        const sStore = createInMemorySpatialBlueprintStore();
        const sCells = [{ x: 0, y: 80, z: 0, expect: "empty" }];
        await sStore.save({
          blueprintId: "sealed_clear_only", revision: 1, status: "planned", title: "Sealed clear",
          ...buildBlueprintMetadata(sCells), cells: sCells, updatedAt: 1,
        });
        const [sTool] = createBlueprintTools({ store: sStore });
        const sObs = [
          { x: 0, y: 80, z: 0, actual: "rubbish" },
          { x: 1, y: 80, z: 0, actual: "stone" }, { x: -1, y: 80, z: 0, actual: "stone" },
          { x: 0, y: 81, z: 0, actual: "stone" }, { x: 0, y: 79, z: 0, actual: "stone" },
          { x: 0, y: 80, z: 1, actual: "stone" }, { x: 0, y: 80, z: -1, actual: "stone" },
        ];
        const sRes = parseBody<{ batchMode?: string; batch: unknown[]; needsVantageCount?: number }>(
          await sTool!.handler({ operation: "next_batch", blueprintId: "sealed_clear_only", observed: sObs }, CTX)
        );
        assert.equal(sRes.batchMode, "clear");
        assert.equal(sRes.batch.length, 0);
        assert.equal(sRes.needsVantageCount, 1);
      });
    });
  });

  it("never places out-of-reach or actor-overlapping cells into executable next_batch", async () => {
    const cases = [
      {
        label: "Stage 1 clear out-of-reach",
        cells: [{ x: 10, y: 70, z: 0, expect: "panel" }],
        observed: [
          { x: 10, y: 70, z: 0, actual: "rubbish" },
          { x: 10, y: 69, z: 0, actual: "stone" },
          { x: 8, y: 69, z: 0, actual: "stone" },
          { x: 8, y: 70, z: 0, actual: "empty" },
          { x: 8, y: 71, z: 0, actual: "empty" },
        ],
        actorPosition: { x: 0.5, y: 70, z: 0.5 },
        expectedBatchMode: "clear",
        expectedReason: "out_of_reach",
        expectedHint: /outside the 4\.2 block reach limit/,
      },
      {
        label: "Stage 1 clear actor-overlap",
        cells: [{ x: 0, y: 70, z: 0, expect: "panel" }],
        observed: [
          { x: 0, y: 70, z: 0, actual: "rubbish" },
          { x: 0, y: 69, z: 0, actual: "stone" },
          { x: 2, y: 69, z: 0, actual: "stone" },
          { x: 2, y: 70, z: 0, actual: "empty" },
          { x: 2, y: 71, z: 0, actual: "empty" },
        ],
        actorPosition: { x: 0.5, y: 70, z: 0.5 },
        expectedBatchMode: "clear",
        expectedReason: "actor_overlap",
        expectedHint: /overlap your current standing position/,
      },
      {
        label: "Stage 2 placement actor-overlap",
        cells: [{ x: 0, y: 70, z: 0, expect: "panel" }],
        observed: [
          { x: 0, y: 70, z: 0, actual: "empty" },
          { x: 0, y: 69, z: 0, actual: "stone" },
          { x: 2, y: 69, z: 0, actual: "stone" },
          { x: 2, y: 70, z: 0, actual: "empty" },
          { x: 2, y: 71, z: 0, actual: "empty" },
        ],
        actorPosition: { x: 0.5, y: 70, z: 0.5 },
        expectedBatchMode: "place",
        expectedReason: "actor_overlap",
        expectedHint: /overlap your current standing position/,
      },
    ] as const;
    for (const c of cases) {
      const store = createInMemorySpatialBlueprintStore();
      const [tool] = createBlueprintTools({ store });
      parseBody(await tool!.handler({ operation: "define", blueprintId: "strict_batch", title: c.label, cells: c.cells }, CTX));
      const res = parseBody<{
        batchMode?: string;
        batch: unknown[];
        needsVantageCount?: number;
        needsVantageSample?: Array<{ reason?: string; withinReach?: boolean; overlapsActor?: boolean }>;
        candidateVantages?: unknown[];
        hint: string;
      }>(await tool!.handler({
        operation: "next_batch",
        blueprintId: "strict_batch",
        observed: c.observed,
        actorPosition: c.actorPosition,
      }, CTX));
      assert.equal(res.batchMode, c.expectedBatchMode, c.label);
      assert.deepEqual(res.batch, [], `${c.label}: executable batch must remain empty`);
      assert.equal(res.needsVantageCount, 1, c.label);
      assert.equal(res.needsVantageSample?.[0]?.reason, c.expectedReason, c.label);
      assert.ok((res.candidateVantages?.length ?? 0) >= 1, c.label);
      assert.match(res.hint, c.expectedHint, c.label);
    }
  });

  it("audits substantially-built uncompleted blueprints for solid breaches without clearance false alarms or completion bypass", async () => {
    const solids = [0, 1, 2, 3, 4, 5, 6, 7].map((x) => ({ x, y: 70, z: 0, expect: x === 7 ? "oak_door" : "cobble" }));
    const clearances = [0, 1, 2, 3].map((x) => ({ x, y: 71, z: 0, expect: "empty" }));
    const cells = [...solids, ...clearances];
    const baseRecord: SpatialBlueprintRecord = {
      blueprintId: "uncompleted_shelter",
      revision: 1,
      title: "Hillside Shelter",
      status: "planned",
      ...buildBlueprintMetadata(cells),
      cells,
      progress: {
        blueprintId: "uncompleted_shelter",
        revision: 1,
        status: "planned",
        totalCells: cells.length,
        matchedCells: 7,
        missingCells: 0,
        misplacedCells: 5,
        unobservedCells: 0,
        observedCellStatuses: {
          "0,70,0": "matched",
          "1,70,0": "matched",
          "2,70,0": "matched",
          "3,70,0": "matched",
          "4,70,0": "matched",
          "5,70,0": "matched",
          "6,70,0": "matched",
          // Substituted intact solid (e.g. birch_door for oak_door) without inPlaceTransform:
          "7,70,0": "misplaced",
          // Un-excavated empty headroom cells:
          "0,71,0": "misplaced",
          "1,71,0": "misplaced",
          "2,71,0": "misplaced",
          "3,71,0": "misplaced",
        },
        updatedAt: 1_000,
      },
      updatedAt: 1_000,
    };

    // 1. withBlueprintProgress transition table: only integrity statusReason promotes planned -> in_progress; paused/abandoned stay untouched.
    const progressCases = [
      {
        label: "planned + normal in_progress keeps planned",
        record: baseRecord,
        progress: { ...baseRecord.progress!, status: "in_progress" as const, updatedAt: 2_000 },
        expectStatus: "planned",
        expectReason: undefined,
      },
      {
        label: "planned + integrity damage promotes to in_progress with statusReason",
        record: baseRecord,
        progress: {
          ...baseRecord.progress!,
          status: "in_progress" as const,
          statusReason: "Observed structural damage: 4/8 intact solid cells breached",
          updatedAt: 2_500,
        },
        expectStatus: "in_progress",
        expectReason: "Observed structural damage: 4/8 intact solid cells breached",
      },
      {
        label: "in_progress + integrity damage refreshes statusReason",
        record: { ...baseRecord, status: "in_progress" as const, statusReason: "old note" },
        progress: {
          ...baseRecord.progress!,
          status: "in_progress" as const,
          statusReason: "Observed structural damage: 5/8 intact solid cells breached",
          updatedAt: 3_000,
        },
        expectStatus: "in_progress",
        expectReason: "Observed structural damage: 5/8 intact solid cells breached",
      },
      {
        label: "paused + integrity damage preserves paused status",
        record: { ...baseRecord, status: "paused" as const, statusReason: "agent paused" },
        progress: {
          ...baseRecord.progress!,
          status: "in_progress" as const,
          statusReason: "Observed structural damage: 4/8 intact solid cells breached",
          updatedAt: 3_500,
        },
        expectStatus: "paused",
        expectReason: "agent paused",
      },
      {
        label: "abandoned + integrity damage preserves abandoned status",
        record: { ...baseRecord, status: "abandoned" as const, statusReason: "retired" },
        progress: {
          ...baseRecord.progress!,
          status: "in_progress" as const,
          statusReason: "Observed structural damage: 4/8 intact solid cells breached",
          updatedAt: 4_000,
        },
        expectStatus: "abandoned",
        expectReason: "retired",
      },
    ] as const;
    for (const row of progressCases) {
      const next = withBlueprintProgress(row.record, row.progress);
      assert.equal(next.status, row.expectStatus, row.label);
      assert.equal(next.statusReason, row.expectReason, row.label);
    }

    // 2. auditBlueprintIntegrity with ignoreClearance: true ignores un-excavated headroom when solids are intact.
    const intactWithOccupiedClearance: SpatialBlueprintObservedCell[] = [
      ...[0, 1, 2, 3, 4, 5, 6].map((x) => ({ x, y: 70, z: 0, status: "observed" as const, actual: "cobble", empty: false })),
      { x: 7, y: 70, z: 0, status: "observed" as const, actual: "birch_door", empty: false },
      ...[0, 1, 2, 3].map((x) => ({ x, y: 71, z: 0, status: "observed" as const, actual: "dirt", empty: false })),
    ];
    const cleanAudit = auditBlueprintIntegrity(baseRecord, intactWithOccupiedClearance, {
      clock: () => 2_000,
      ignoreClearance: true,
    });
    assert.equal(cleanAudit.degraded, false);
    assert.equal(cleanAudit.baselineSolidCount, 8);
    assert.equal(cleanAudit.breachedSolidCount, 0);
    assert.equal(cleanAudit.obstructedEmptyCount, undefined);

    // 3. When 4 solids (including the previously substituted door) are blown open, ignoreClearance flags only solid breaches and tags uncompletedBaseline.
    const breachedObs = intactWithOccupiedClearance.map((cell) =>
      cell.y === 70 && cell.x >= 4 ? { ...cell, actual: "empty", empty: true } : cell
    );
    const breachAudit = auditBlueprintIntegrity(baseRecord, breachedObs, {
      clock: () => 2_500,
      ignoreClearance: true,
    });
    assert.equal(breachAudit.degraded, true);
    assert.equal(breachAudit.baselineSolidCount, 8);
    assert.equal(breachAudit.breachedSolidCount, 4);
    assert.equal(breachAudit.obstructedEmptyCount, undefined);
    assert.equal(breachAudit.progress?.completionBaseline?.uncompletedBaseline, true);
    assert.equal(breachAudit.progress?.completionBaseline?.intactSolidKeys.length, 8);
    const damagedRecord = withBlueprintProgress(baseRecord, breachAudit.progress!);
    assert.deepEqual(
      parseSpatialBlueprintRecord(damagedRecord).progress,
      breachAudit.progress,
      "uncompletedBaseline: true round-trips through parseSpatialBlueprintRecord"
    );
    assert.throws(
      () =>
        parseSpatialBlueprintRecord({
          ...damagedRecord,
          progress: {
            ...breachAudit.progress!,
            completionBaseline: { ...breachAudit.progress!.completionBaseline!, uncompletedBaseline: false },
          },
        }),
      /completionBaseline is invalid/
    );

    // 4. Negative check: uncompletedBaseline does NOT let blueprint__plan(complete) bypass exposed occupied empty clearance limits.
    const store = createInMemorySpatialBlueprintStore();
    await store.save(damagedRecord);
    const [tool] = createBlueprintTools({ store, clock: () => 3_000 });
    const completeAttempt = await tool!.handler({
      operation: "complete",
      blueprintId: "uncompleted_shelter",
      observed: intactWithOccupiedClearance.map(({ x, y, z, actual }) => ({ x, y, z, actual })),
    }, CTX);
    assert.equal(completeAttempt.status, "failed", "uncompletedBaseline must not tolerate unfinished occupied clearances during complete");
    assert.equal(completeAttempt.metadata?.errorCode, "incomplete_blueprint");
  });

  it("classifies domain fluids occupying non-fluid solid targets as missing rather than intact misplaced", async (t) => {
    const cells = [
      { x: 0, y: 1, z: 0, expect: "soil" },
      { x: 1, y: 1, z: 0, expect: "tilled_soil" },
      { x: 2, y: 1, z: 0, expect: "soil" },
      { x: 3, y: 1, z: 0, expect: "tilled_soil" },
      { x: 4, y: 1, z: 0, expect: "water" },
      { x: 5, y: 1, z: 0, expect: "soil" },
    ];
    const baseRecord = parseSpatialBlueprintRecord({
      blueprintId: "flooded_plot",
      revision: 1,
      status: "completed",
      title: "Flooded plot",
      cells,
      updatedAt: 100,
      progress: {
        blueprintId: "flooded_plot",
        revision: 1,
        status: "completed",
        updatedAt: 100,
        totalCells: 6,
        matchedCells: 6,
        missingCells: 0,
        misplacedCells: 0,
        unobservedCells: 0,
        completionBaseline: {
          completedAt: 100,
          intactSolidKeys: cells.map(({ x, y, z }) => `${x},${y},${z}`),
          matchedSolidCount: 6,
          toleratedWrongMaterialCount: 0,
          toleratedOccupiedEmptyCount: 0,
        },
      },
    });
    const inPlaceTransformations = [{ from: ["soil"], to: "tilled_soil", placeWhenEmpty: "soil" }];
    const fluidLabels = ["water"];
    const nonSupportingLabels = ["fixture"];
    const supportObs = [0, 1, 2, 3, 4, 5].map((x) => ({ x, y: 0, z: 0, status: "observed" as const, actual: "stone", empty: false }));
    const cases = [
      {
        label: "fluid occupying solid and tilled_soil targets becomes missing and breached while fluid target matches and non-fluid fixture stays misplaced",
        observed: [
          ...supportObs,
          { x: 0, y: 1, z: 0, status: "observed" as const, actual: "water", empty: false },
          { x: 1, y: 1, z: 0, status: "observed" as const, actual: "water", empty: false },
          { x: 2, y: 1, z: 0, status: "observed" as const, actual: "water", empty: false },
          { x: 3, y: 1, z: 0, status: "observed" as const, actual: "water", empty: false },
          { x: 4, y: 1, z: 0, status: "observed" as const, actual: "water", empty: false, properties: { level: 0 } },
          { x: 5, y: 1, z: 0, status: "observed" as const, actual: "fixture", empty: false },
        ],
        expectedBreachedCoords: ["0,1,0", "1,1,0", "2,1,0", "3,1,0"],
        expectedMissing: 4,
        expectedMisplaced: 1,
        expectedMatched: 1,
      },
    ] as const;

    for (const row of cases) {
      await t.test(row.label, async () => {
        const audit = auditBlueprintIntegrity(baseRecord, row.observed, {
          fluidLabels: new Set(fluidLabels),
          nonSupportingLabels: new Set(nonSupportingLabels),
          inPlaceTransformations: new Map([["tilled_soil", new Set(["soil"])]]),
          clock: () => 200,
        });
        assert.equal(audit.degraded, true);
        assert.deepEqual(
          audit.breachedCells.map(({ x, y, z }) => `${x},${y},${z}`).sort(),
          row.expectedBreachedCoords
        );
        const store = createInMemorySpatialBlueprintStore();
        await store.save(withBlueprintProgress(baseRecord, audit.progress!));
        const [tool] = createBlueprintTools({
          store,
          fluidLabels,
          nonSupportingLabels,
          inPlaceTransformations,
          clock: () => 300,
        });
        const rec = parseBody<{ counts: { matched: number; missing: number; misplaced: number }; canComplete: boolean }>(
          await tool!.handler({ operation: "reconcile", blueprintId: "flooded_plot", observed: row.observed }, CTX)
        );
        assert.equal(rec.counts.matched, row.expectedMatched);
        assert.equal(rec.counts.missing, row.expectedMissing);
        assert.equal(rec.counts.misplaced, row.expectedMisplaced);
        assert.equal(rec.canComplete, false);
        const batch = parseBody<{ batch: Array<{ x: number; action: string; expect: string }> }>(
          await tool!.handler({
            operation: "next_batch",
            blueprintId: "flooded_plot",
            observed: row.observed,
            actorPosition: { x: 1.5, y: 2, z: 2 },
            actorEyePosition: { x: 1.5, y: 3.62, z: 2 },
          }, CTX)
        );
        assert.deepEqual(
          batch.batch.map(({ x, action, expect }) => ({ x, action, expect })).sort((a, b) => a.x - b.x),
          [
            { x: 0, action: "place_or_set", expect: "soil" },
            { x: 1, action: "place_or_set", expect: "soil" },
            { x: 2, action: "place_or_set", expect: "soil" },
            { x: 3, action: "place_or_set", expect: "soil" },
          ],
          "repair next_batch emits place_or_set (not clear) for water-flooded baseline solid/farmland cells"
        );
      });
    }
  });

  it("refreshes stale integrity statusReason during reconcile and next_batch on reopened blueprints", async (t) => {
    const cells = [
      ...Array.from({ length: 6 }, (_, x) => ({ x, y: 1, z: 0, expect: "soil" })),
      { x: 6, y: 1, z: 0, expect: "empty" },
      { x: 7, y: 1, z: 0, expect: "cap" },
    ];
    const baseline = {
      completedAt: 100,
      intactSolidKeys: Array.from({ length: 6 }, (_, x) => `${x},1,0`),
      matchedSolidCount: 6,
      toleratedWrongMaterialCount: 0,
      toleratedOccupiedEmptyCount: 0,
    };
    const cases = [
      {
        label: "worsening damage updates breached count from stale 2/6 to 4/6",
        initialReason: "Observed structural damage: 2/6 intact solid cells breached (66.7% intact; missing soil x2)",
        observed: [
          { x: 0, y: 1, z: 0, actual: "soil" },
          { x: 1, y: 1, z: 0, actual: "soil" },
          { x: 2, y: 1, z: 0, actual: "empty" },
          { x: 3, y: 1, z: 0, actual: "empty" },
          { x: 4, y: 1, z: 0, actual: "empty" },
          { x: 5, y: 1, z: 0, actual: "empty" },
          { x: 6, y: 1, z: 0, actual: "empty" },
          { x: 7, y: 1, z: 0, actual: "empty" },
        ],
        expectedReason: "Observed structural damage: 4/6 intact solid cells breached (33.3% intact; missing soil x4)",
      },
      {
        label: "partial repair updates breached count down to 1/6",
        initialReason: "Observed structural damage: 4/6 intact solid cells breached (33.3% intact; missing soil x4)",
        observed: [
          ...Array.from({ length: 5 }, (_, x) => ({ x, y: 1, z: 0, actual: "soil" })),
          { x: 5, y: 1, z: 0, actual: "empty" },
          { x: 6, y: 1, z: 0, actual: "empty" },
          { x: 7, y: 1, z: 0, actual: "empty" },
        ],
        expectedReason: "Observed structural damage: 1/6 intact solid cells breached (83.3% intact; missing soil x1)",
      },
      {
        label: "all baseline solids repaired while non-baseline cell remains reports 0/6 intact",
        initialReason: "Observed structural damage: 2/6 intact solid cells breached (66.7% intact; missing soil x2)",
        observed: [
          ...Array.from({ length: 6 }, (_, x) => ({ x, y: 1, z: 0, actual: "soil" })),
          { x: 6, y: 1, z: 0, actual: "empty" },
          { x: 7, y: 1, z: 0, actual: "empty" },
        ],
        expectedReason: "Observed structural damage: 0/6 intact solid cells breached (100.0% intact)",
      },
      {
        label: "combined structural + clearance transitions to clearance-only once solids are restored",
        initialReason: "Observed structural damage: 2/6 intact solid cells breached (missing soil x2); 1 required empty cell(s) blocked (stone x1)",
        observed: [
          ...Array.from({ length: 6 }, (_, x) => ({ x, y: 1, z: 0, actual: "soil" })),
          { x: 6, y: 1, z: 0, actual: "stone" },
          { x: 7, y: 1, z: 0, actual: "empty" },
        ],
        expectedReason: "Observed clearance obstruction: 1 required empty cell(s) blocked",
      },
    ] as const;

    for (const row of cases) {
      await t.test(row.label, async () => {
        const store = createInMemorySpatialBlueprintStore();
        await store.save(parseSpatialBlueprintRecord({
          blueprintId: "reopened_reason",
          revision: 1,
          status: "in_progress",
          statusReason: row.initialReason,
          title: "Reopened reason",
          cells,
          updatedAt: 150,
          progress: {
            blueprintId: "reopened_reason",
            revision: 1,
            status: "in_progress",
            statusReason: row.initialReason,
            updatedAt: 150,
            totalCells: 8,
            matchedCells: 4,
            missingCells: 4,
            misplacedCells: 0,
            unobservedCells: 0,
            completionBaseline: baseline,
          },
        }));
        const [tool] = createBlueprintTools({ store, clock: () => 250 });
        await tool!.handler({ operation: "reconcile", blueprintId: "reopened_reason", observed: row.observed }, CTX);
        const saved = await store.get("reopened_reason");
        assert.equal(saved?.statusReason, row.expectedReason);
        assert.equal(saved?.progress?.statusReason, row.expectedReason);
      });
    }
  });

  it("fills missing actorPosition via resolveActorPose when only actorEyePosition is passed and advances blocked repairScope phases", async (t) => {
    await t.test("actorEyePosition-only populates actorPosition from nearby live pose or derives feet when explicit eye is far", async () => {
      const store = createInMemorySpatialBlueprintStore();
      const cells = [
        { x: 2, y: 1, z: 0, expect: "panel" },
        { x: 10, y: 1, z: 0, expect: "panel" },
      ];
      await store.save({
        blueprintId: "eye_only_pose",
        revision: 1,
        status: "planned",
        title: "Eye only pose",
        ...buildBlueprintMetadata(cells),
        cells,
        updatedAt: 1,
      });
      let poseCalls = 0;
      const [tool] = createBlueprintTools({
        store,
        resolveActorPose: () => {
          poseCalls += 1;
          return { actorPosition: { x: 0.5, y: 1, z: 0.5 }, actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 } };
        },
      });
      const observed = [
        { x: 0, y: 0, z: 0, actual: "stone" }, { x: 0, y: 1, z: 0, actual: "empty" }, { x: 0, y: 2, z: 0, actual: "empty" },
        { x: 2, y: 0, z: 0, actual: "stone" }, { x: 2, y: 1, z: 0, actual: "empty" },
        { x: 9, y: 0, z: 0, actual: "stone" }, { x: 9, y: 1, z: 0, actual: "empty" }, { x: 9, y: 2, z: 0, actual: "empty" },
        { x: 10, y: 0, z: 0, actual: "stone" }, { x: 10, y: 1, z: 0, actual: "empty" },
      ];
      const nearby = parseBody<{ batch: Array<{ x: number; distance?: number }>; nextVantages?: Array<{ x: number }> }>(
        await tool!.handler({
          operation: "next_batch",
          blueprintId: "eye_only_pose",
          observed,
          actorEyePosition: { x: 0.5, y: 2.62, z: 0.5 },
        }, CTX)
      );
      assert.equal(poseCalls, 1);
      assert.deepEqual(nearby.batch.map((c) => c.x), [2]);
      assert.equal(typeof nearby.batch[0]?.distance, "number");
      assert.deepEqual(nearby.nextVantages?.map((v) => v.x), [9]);

      // Far explicit actorEyePosition derives feet from eye instead of using mismatched live feet.
      const far = parseBody<{ batch: Array<{ x: number }> }>(
        await tool!.handler({
          operation: "next_batch",
          blueprintId: "eye_only_pose",
          observed,
          actorEyePosition: { x: 9.5, y: 2.62, z: 0.5 },
        }, CTX)
      );
      assert.equal(poseCalls, 2);
      assert.deepEqual(far.batch.map((c) => c.x), [10]);
    });

    await t.test("repairScope defers sealed or deep-remote phases while keeping same-level, unreachable-tail, and pinned phases", async () => {
      const makeObs = (sealedP1: boolean) => {
        const map = new Map<string, { x: number; y: number; z: number; actual: string }>();
        const put = (x: number, y: number, z: number, actual: string) => map.set(`${x},${y},${z}`, { x, y, z, actual });
        // Phase 1 breach at (0, 10, 0) (deep below)
        put(0, 10, 0, "empty");
        if (sealedP1) {
          for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const) {
            put(dx, 10 + dy, dz, "stone");
          }
        } else {
          put(0, 9, 0, "stone");
          put(1, 9, 0, "stone");
          put(1, 10, 0, "empty");
          put(1, 11, 0, "empty");
        }
        // Phase 2 breach at (0, 20, 0) (upper level)
        put(0, 19, 0, "stone");
        put(0, 20, 0, "empty");
        put(1, 19, 0, "stone");
        put(1, 20, 0, "empty");
        put(1, 21, 0, "empty");
        return [...map.values()];
      };
      const cases = [
        {
          label: "sealed repair p1 defers to upper breached p2",
          sealedP1: true,
          actorPosition: { x: 1.5, y: 20, z: 0.5 },
          actorEyePosition: { x: 1.5, y: 21.62, z: 0.5 },
          phaseId: undefined,
          expectedPhase: "p2_upper",
          expectedBatchLen: 1,
          expectedDeferred: ["p1_lower"],
        },
        {
          label: "remote-elevation repair p1 (>=4 blocks below) defers to immediately reachable p2",
          sealedP1: false,
          actorPosition: { x: 1.5, y: 20, z: 0.5 },
          actorEyePosition: { x: 1.5, y: 21.62, z: 0.5 },
          phaseId: undefined,
          expectedPhase: "p2_upper",
          expectedBatchLen: 1,
          expectedDeferred: ["p1_lower"],
        },
        {
          label: "remote-elevation repair p1 stays active when p2 is also not immediately reachable",
          sealedP1: false,
          actorPosition: { x: 20.5, y: 20, z: 0.5 },
          actorEyePosition: { x: 20.5, y: 21.62, z: 0.5 },
          phaseId: undefined,
          expectedPhase: "p1_lower",
          expectedBatchLen: 0,
          expectedDeferred: undefined,
        },
        {
          label: "same-level repositionable repair p1 stays active (does not defer)",
          sealedP1: false,
          actorPosition: { x: 8.5, y: 10, z: 0.5 },
          actorEyePosition: { x: 8.5, y: 11.62, z: 0.5 },
          phaseId: undefined,
          expectedPhase: "p1_lower",
          expectedBatchLen: 0,
          expectedDeferred: undefined,
        },
        {
          label: "explicit phaseId pins p1 even when sealed or remote",
          sealedP1: false,
          actorPosition: { x: 1.5, y: 20, z: 0.5 },
          actorEyePosition: { x: 1.5, y: 21.62, z: 0.5 },
          phaseId: "p1_lower",
          expectedPhase: "p1_lower",
          expectedBatchLen: 0,
          expectedDeferred: undefined,
        },
      ] as const;

      for (const row of cases) {
        const store = createInMemorySpatialBlueprintStore();
        const cells = [
          { x: 0, y: 10, z: 0, expect: "cobble" },
          { x: 0, y: 20, z: 0, expect: "cobble" },
        ];
        await store.save(parseSpatialBlueprintRecord({
          blueprintId: "stair_repair",
          revision: 1,
          status: "in_progress",
          statusReason: "Observed structural damage: 2/2 intact solid cells breached (0.0% intact; missing cobble x2)",
          title: "Stair repair",
          cells,
          route: {
            phases: [
              { phaseId: "p1_lower", title: "Lower shaft", cells: [{ x: 0, y: 10, z: 0 }] },
              { phaseId: "p2_upper", title: "Upper exit", dependsOn: ["p1_lower"], cells: [{ x: 0, y: 20, z: 0 }] },
            ],
          },
          updatedAt: 100,
          progress: {
            blueprintId: "stair_repair",
            revision: 1,
            status: "in_progress",
            statusReason: "Observed structural damage: 2/2 intact solid cells breached (0.0% intact; missing cobble x2)",
            updatedAt: 100,
            totalCells: 2,
            matchedCells: 0,
            missingCells: 2,
            misplacedCells: 0,
            unobservedCells: 0,
            observedCellStatuses: { "0,10,0": "missing", "0,20,0": "missing" },
            completionBaseline: {
              completedAt: 50,
              intactSolidKeys: ["0,10,0", "0,20,0"],
              matchedSolidCount: 2,
              toleratedWrongMaterialCount: 0,
              toleratedOccupiedEmptyCount: 0,
            },
          },
        }));
        const [tool] = createBlueprintTools({ store, clock: () => 200 });
        const body = parseBody<{
          phase?: { phaseId: string };
          batch: Array<{ x: number; y: number; z: number }>;
          deferredBlockedPhases?: string[];
        }>(await tool!.handler({
          operation: "next_batch",
          blueprintId: "stair_repair",
          ...(row.phaseId === undefined ? {} : { phaseId: row.phaseId }),
          actorPosition: row.actorPosition,
          actorEyePosition: row.actorEyePosition,
          observed: makeObs(row.sealedP1),
        }, CTX));
        assert.equal(body.phase?.phaseId, row.expectedPhase, row.label);
        assert.equal(body.batch.length, row.expectedBatchLen, row.label);
        assert.deepEqual(body.deferredBlockedPhases, row.expectedDeferred, row.label);
      }
    });
  });

  it("surfaces accepted subgrade substitute materials in list, get, and active blueprint tail only when subgrade cells exist", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const withSubgrade = parseSpatialBlueprintRecord({
      blueprintId: "with_subgrade",
      revision: 1,
      status: "in_progress",
      title: "Crater fill",
      cells: [
        { x: 0, y: 1, z: 0, expect: "soil", role: "subgrade" },
        { x: 1, y: 1, z: 0, expect: "soil", role: "subgrade" },
        { x: 0, y: 2, z: 0, expect: "stone" },
      ],
      updatedAt: 20,
      progress: {
        blueprintId: "with_subgrade",
        revision: 1,
        status: "in_progress",
        updatedAt: 20,
        totalCells: 3,
        matchedCells: 0,
        missingCells: 3,
        misplacedCells: 0,
        unobservedCells: 0,
        materialProgress: {
          soil: { total: 2, matched: 0, remaining: 2 },
          stone: { total: 1, matched: 0, remaining: 1 },
        },
      },
    });
    const withoutSubgrade = parseSpatialBlueprintRecord({
      blueprintId: "no_subgrade",
      revision: 1,
      status: "in_progress",
      title: "Stone wall",
      cells: [{ x: 5, y: 1, z: 0, expect: "stone" }],
      updatedAt: 10,
      progress: {
        blueprintId: "no_subgrade",
        revision: 1,
        status: "in_progress",
        updatedAt: 10,
        totalCells: 1,
        matchedCells: 0,
        missingCells: 1,
        misplacedCells: 0,
        unobservedCells: 0,
        materialProgress: { stone: { total: 1, matched: 0, remaining: 1 } },
      },
    });
    await store.save(withSubgrade);
    await store.save(withoutSubgrade);
    const [tool] = createBlueprintTools({
      store,
      subgradeMaterialGroup: { members: ["soil", "cobble", "gravel"], placeWith: "soil" },
    });
    const listed = parseBody<{ blueprints: Array<Record<string, unknown>> }>(
      await tool!.handler({ operation: "list" }, CTX)
    );
    const sg = listed.blueprints.find((b) => b.blueprintId === "with_subgrade");
    const plain = listed.blueprints.find((b) => b.blueprintId === "no_subgrade");
    assert.equal(sg?.subgradeCells, 2);
    assert.deepEqual(sg?.subgradeAcceptedMaterials, ["soil", "cobble", "gravel"]);
    assert.equal(plain?.subgradeCells, undefined);
    assert.equal(plain?.subgradeAcceptedMaterials, undefined);

    const got = parseBody<{ blueprint: Record<string, unknown> }>(
      await tool!.handler({ operation: "get", blueprintId: "with_subgrade" }, CTX)
    );
    assert.equal(got.blueprint.subgradeCells, 2);
    assert.deepEqual(got.blueprint.subgradeAcceptedMaterials, ["soil", "cobble", "gravel"]);

    const tail = formatActiveBlueprintsTail([withSubgrade, withoutSubgrade], undefined, ["soil", "cobble", "gravel"]) ?? "";
    assert.match(tail, /with_subgrade[\s\S]*subgrade \(2 cells\) accepts: soil\/cobble\/gravel/);
    assert.doesNotMatch(tail, /no_subgrade[\s\S]*subgrade \(/);

    const { progress: _omitProgress, ...plannedSubgrade } = withSubgrade;
    const plannedTail = formatActiveBlueprintsTail([plannedSubgrade], undefined, ["soil", "cobble", "gravel"]) ?? "";
    assert.match(plannedTail, /subgrade \(2 cells\) accepts: soil\/cobble\/gravel/);
  });

  it("filters plantable items by bare substrate, exempts tolerated fixtures from apron terrain, and disambiguates active tail & next_batch scopes", async () => {
    // 1. Cultivation substrates validation & cross-substrate plantable filtering
    assert.throws(
      () => compileBlueprintCultivationRules({
        substrateLabels: ["bed", "sand"],
        crops: [{ crop: "wart", plantWith: "wart_seed", substrates: ["undeclared"] }],
      }),
      /must be a unique label declared in cultivationRules\.substrateLabels/,
    );
    assert.throws(
      () => compileBlueprintCultivationRules({
        substrateLabels: ["bed"],
        crops: [{ crop: "wart", plantWith: "wart_seed", substrates: [] }],
      }),
      /must be a non-empty array/,
    );
    const multiSubRules = compileBlueprintCultivationRules({
      substrateLabels: ["bed", "sand"],
      crops: [
        { crop: "grain", plantWith: "kernel", substrates: ["bed"] },
        { crop: "wart", plantWith: "wart_seed", substrates: ["sand"] },
        { crop: "universal", plantWith: "any_seed" },
      ],
    })!;
    const substrateCases = [
      {
        label: "bed-only bare plot omits sand-only crop",
        cells: [{ x: 0, y: 0, z: 0, expect: "bed" }],
        expectedLabel: "bed",
        expectedPlantables: ["kernel", "any_seed"],
      },
      {
        label: "sand-only bare plot omits bed-only crop",
        cells: [{ x: 0, y: 0, z: 0, expect: "sand" }],
        expectedLabel: "sand",
        expectedPlantables: ["wart_seed", "any_seed"],
      },
      {
        label: "mixed bare substrates omit single bareSubstrateLabel and merge compatible plantables",
        cells: [
          { x: 0, y: 0, z: 0, expect: "bed" },
          { x: 1, y: 0, z: 0, expect: "sand" },
        ],
        expectedLabel: undefined,
        expectedPlantables: ["kernel", "any_seed", "wart_seed"],
      },
    ] as const;
    for (const tc of substrateCases) {
      const rec = parseSpatialBlueprintRecord({
        blueprintId: "sub_plot", revision: 1, title: "Plot", status: "completed", updatedAt: 1, cells: [...tc.cells],
      });
      const obs: SpatialBlueprintObservedCell[] = tc.cells.flatMap(({ x, y, z, expect }) => [
        { x, y, z, status: "observed", actual: expect, empty: false },
        { x, y: y + 1, z, status: "observed", actual: "empty", empty: true },
      ]);
      const summary = summarizeBlueprintCultivation(rec, obs, { cultivationRules: multiSubRules });
      assert.equal(summary.bareSubstrateLabel, tc.expectedLabel, tc.label);
      assert.deepEqual(summary.plantableItems, tc.expectedPlantables, tc.label);
    }

    // 2. Apron terrain exempts toleratedEmptyLabels fixtures from 1x1 pillar & floating remnant alerts
    const cabinCells = [
      { x: 0, y: 0, z: 0, expect: "wall" },
      { x: 1, y: 0, z: 0, expect: "wall" },
      { x: 0, y: 0, z: 1, expect: "wall" },
      { x: 1, y: 0, z: 1, expect: "wall" },
      { x: 0, y: 1, z: 0, expect: "wall" },
      { x: 0, y: 2, z: 0, expect: "wall" },
    ];
    const facility = parseSpatialBlueprintRecord({
      blueprintId: "cabin", revision: 1, title: "Cabin", status: "completed", updatedAt: 1,
      cells: cabinCells,
    });
    const apronTerrain: SpatialBlueprintObservedCell[] = [];
    for (let x = -3; x <= 4; x += 1) {
      for (let z = -3; z <= 4; z += 1) {
        if (x >= 0 && x <= 1 && z >= 0 && z <= 1) continue;
        apronTerrain.push(
          { x, y: 0, z, status: "observed", actual: "soil", empty: false },
          { x, y: 1, z, status: "observed", actual: "empty", empty: true },
        );
      }
    }
    // Add a 2-high fixture pillar (crate) at (3, 1..2, 0) and a floating fixture (lantern) at (-2, 3, 0).
    const withFixtures: SpatialBlueprintObservedCell[] = [
      ...apronTerrain.filter((c) => !(c.x === 3 && c.z === 0 && c.y === 1)),
      { x: 3, y: 1, z: 0, status: "observed", actual: "crate", empty: false },
      { x: 3, y: 2, z: 0, status: "observed", actual: "crate", empty: false },
      { x: 3, y: 3, z: 0, status: "observed", actual: "empty", empty: true },
      { x: -2, y: 2, z: 0, status: "observed", actual: "empty", empty: true },
      { x: -2, y: 3, z: 0, status: "observed", actual: "lantern", empty: false },
      { x: -2, y: 4, z: 0, status: "observed", actual: "empty", empty: true },
    ];
    const withoutExemption = summarizeFacilityApronTerrain(facility, [facility], withFixtures, { apronWidth: 3 });
    assert.equal(withoutExemption.pillarCount, 1);
    assert.equal(withoutExemption.floatingRemnantCount, 1);
    const withExemption = summarizeFacilityApronTerrain(facility, [facility], withFixtures, {
      apronWidth: 3,
      toleratedEmptyLabels: new Set(["crate", "lantern"]),
    });
    assert.equal(withExemption.pillarCount, 0);
    assert.equal(withExemption.floatingRemnantCount, 0);

    // 3. formatActiveBlueprintsTail disambiguates progress, layer up-face, overflow count, and newline truncation
    const makeRec = (id: string, updatedAt: number, extraCells = 0) =>
      parseSpatialBlueprintRecord({
        blueprintId: id,
        revision: 1,
        title: `Structure ${id}`,
        status: "in_progress",
        updatedAt,
        cells: [
          { x: 0, y: 10, z: 0, expect: "stone" },
          { x: 0, y: 11, z: 0, expect: "empty" },
          ...Array.from({ length: extraCells }, (_, i) => ({ x: i + 1, y: 10 + (i % 10), z: i % 3, expect: "stone" })),
        ],
        progress: {
          blueprintId: id,
          revision: 1,
          status: "in_progress",
          updatedAt,
          totalCells: 2 + extraCells,
          matchedCells: 1,
          missingCells: 1 + extraCells,
          misplacedCells: 0,
          unobservedCells: 0,
          materialProgress: { stone: { total: 1 + extraCells, matched: 0, remaining: 1 + extraCells } },
        },
      });
    const tail3 = formatActiveBlueprintsTail([makeRec("bp_1", 1), makeRec("bp_2", 2), makeRec("bp_3", 3)])!;
    assert.match(tail3, /progress=1\/2 \(incl\. empty, 1 missing\)/);
    assert.match(tail3, /y=10 \(up-face of y=9 needs eye\.y>10\):/);
    assert.match(tail3, /\(\+1 more active blueprint; call blueprint__plan\(operation:"list"\)\)/);

    const hugeTail = formatActiveBlueprintsTail([makeRec("bp_big_1", 10, 60), makeRec("bp_big_2", 11, 60)])!;
    assert.ok(hugeTail.length <= 1_400);
    if (hugeTail.endsWith("...")) {
      assert.ok(hugeTail.endsWith("\n..."), `expected newline-aligned truncation, got:\n${hugeTail.slice(-40)}`);
    }

    // 4. next_batch reports explicit countsScope and materialProgressScope
    const store = createInMemorySpatialBlueprintStore();
    const phased = parseSpatialBlueprintRecord({
      blueprintId: "phased_wall",
      revision: 1,
      title: "Phased wall",
      status: "planned",
      updatedAt: 1,
      route: {
        phases: [
          { phaseId: "base", title: "Base", cells: [{ x: 0, y: 0, z: 0 }] },
          { phaseId: "top", title: "Top", cells: [{ x: 0, y: 1, z: 0 }] },
        ],
      },
      cells: [
        { x: 0, y: 0, z: 0, expect: "stone" },
        { x: 0, y: 1, z: 0, expect: "stone" },
      ],
    });
    await store.save(phased);
    const [tool] = createBlueprintTools({ store });
    const nextBatchRes = parseBody<Record<string, unknown>>(
      await tool!.handler(
        {
          operation: "next_batch",
          blueprintId: "phased_wall",
          observed: [
            { x: 0, y: 0, z: 0, status: "observed", actual: "empty", empty: true },
            { x: 0, y: 1, z: 0, status: "observed", actual: "empty", empty: true },
          ],
        },
        CTX,
      ),
    );
    assert.equal(nextBatchRes.countsScope, "phase");
    assert.equal(nextBatchRes.materialProgressScope, "blueprint");

    const unphased = parseSpatialBlueprintRecord({
      blueprintId: "plain_wall",
      revision: 1,
      title: "Plain wall",
      status: "planned",
      updatedAt: 1,
      cells: [{ x: 0, y: 0, z: 0, expect: "stone" }],
    });
    await store.save(unphased);
    const unphasedRes = parseBody<Record<string, unknown>>(
      await tool!.handler(
        {
          operation: "next_batch",
          blueprintId: "plain_wall",
          observed: [{ x: 0, y: 0, z: 0, status: "observed", actual: "empty", empty: true }],
        },
        CTX,
      ),
    );
    assert.equal(unphasedRes.countsScope, "blueprint");
    assert.equal(unphasedRes.materialProgressScope, "blueprint");
  });

  it("syncs progress status and clears stale baselines on pause and abandon, and blocks saveProgress on abandoned records", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const initial = parseSpatialBlueprintRecord({
      blueprintId: "crater_fill_sync",
      revision: 1,
      title: "Crater fill",
      status: "in_progress",
      statusReason: "Observed structural damage: 1/2 intact solid cells breached",
      updatedAt: 100,
      cells: [
        { x: 0, y: 0, z: 0, expect: "dirt" },
        { x: 1, y: 0, z: 0, expect: "dirt" },
      ],
      progress: {
        blueprintId: "crater_fill_sync",
        revision: 1,
        status: "in_progress",
        statusReason: "Observed structural damage: 1/2 intact solid cells breached",
        updatedAt: 100,
        totalCells: 2,
        matchedCells: 1,
        missingCells: 1,
        misplacedCells: 0,
        unobservedCells: 0,
        completionBaseline: {
          completedAt: 50,
          intactSolidKeys: ["0,0,0", "1,0,0"],
          matchedSolidCount: 2,
          toleratedWrongMaterialCount: 0,
          toleratedOccupiedEmptyCount: 0,
        },
      },
    });
    await store.save(initial);
    let now = 200;
    const [tool] = createBlueprintTools({ store, clock: () => now });

    // Pause updates progress status/revision/reason while keeping completionBaseline intact.
    const paused = parseBody<Record<string, unknown>>(
      await tool!.handler({ operation: "pause", blueprintId: "crater_fill_sync", reason: "gathering dirt" }, CTX),
    );
    assert.equal(paused.operation, "pause");
    const afterPause = await store.get("crater_fill_sync");
    assert.equal(afterPause?.status, "paused");
    assert.equal(afterPause?.progress?.status, "paused");
    assert.equal(afterPause?.progress?.revision, 2);
    assert.equal(afterPause?.progress?.statusReason, "gathering dirt");
    assert.ok(afterPause?.progress?.completionBaseline !== undefined);

    // Abandon updates progress status/revision/reason and clears completionBaseline.
    now = 300;
    await tool!.handler({ operation: "abandon", blueprintId: "crater_fill_sync", reason: "backfilled externally" }, CTX);
    const afterAbandon = await store.get("crater_fill_sync");
    assert.equal(afterAbandon?.status, "abandoned");
    assert.equal(afterAbandon?.progress?.status, "abandoned");
    assert.equal(afterAbandon?.progress?.revision, 3);
    assert.equal(afterAbandon?.progress?.statusReason, "backfilled externally");
    assert.equal(afterAbandon?.progress?.completionBaseline, undefined);

    // A stale or delayed saveProgress on an abandoned blueprint is ignored.
    await store.saveProgress!({
      blueprintId: "crater_fill_sync",
      revision: 3,
      status: "in_progress",
      statusReason: "Observed structural damage: 1/2 intact solid cells breached",
      updatedAt: 500,
      totalCells: 2,
      matchedCells: 1,
      missingCells: 1,
      misplacedCells: 0,
      unobservedCells: 0,
    });
    const finalRecord = await store.get("crater_fill_sync");
    assert.equal(finalRecord?.status, "abandoned");
    assert.equal(finalRecord?.progress?.status, "abandoned");
    assert.equal(finalRecord?.progress?.updatedAt, 300);
  });

  it("reconciles controlled placement properties, constrains support faces and vantages, and skips auto-spawned partners", async (t) => {
    const makeRecord = (input: {
      readonly blueprintId: string;
      readonly cells: SpatialBlueprintRecord["cells"];
      readonly status?: "planned" | "in_progress" | "completed";
    }) =>
      parseSpatialBlueprintRecord({
        blueprintId: input.blueprintId,
        revision: 1,
        title: input.blueprintId,
        status: input.status ?? "in_progress",
        updatedAt: 100,
        cells: input.cells,
      });
    const placementStateRules = {
      filterPlacementProperties: (
        expect: string,
        properties?: Readonly<Record<string, string | number | boolean>>,
      ) => {
        if (properties === undefined) return undefined;
        const allowedKeys =
          expect === "oak_stairs"
            ? ["facing", "half"]
            : expect === "oak_log"
              ? ["axis"]
              : expect === "oak_slab"
                ? ["type"]
                : expect === "oak_door"
                  ? ["facing", "half"]
                  : expect === "lantern"
                    ? ["hanging"]
                    : [];
        const out: Record<string, string | number | boolean> = {};
        for (const key of allowedKeys) {
          if (properties[key] !== undefined) out[key] = properties[key]!;
        }
        return Object.keys(out).length === 0 ? undefined : out;
      },
      allowedSupportFaces: (cell: {
        readonly expect: string;
        readonly properties?: Readonly<Record<string, string | number | boolean>>;
      }) => {
        if (cell.expect === "oak_log" && cell.properties?.axis === "x") {
          return ["east", "west"] as const;
        }
        if (cell.expect === "oak_slab" && cell.properties?.type === "top") {
          return ["north", "south", "east", "west", "down"] as const;
        }
        if (cell.expect === "lantern" && cell.properties?.hanging === true) {
          return ["down"] as const;
        }
        return undefined;
      },
      autoSpawnAnchorOf: (
        cell: {
          readonly x: number;
          readonly y: number;
          readonly z: number;
          readonly expect: string;
          readonly properties?: Readonly<Record<string, string | number | boolean>>;
        },
        plannedByKey: ReadonlyMap<
          string,
          { readonly x: number; readonly y: number; readonly z: number; readonly expect: string; readonly properties?: Readonly<Record<string, string | number | boolean>> }
        >,
      ) => {
        if (cell.expect === "oak_door" && cell.properties?.half === "upper") {
          const lower = plannedByKey.get(`${cell.x},${cell.y - 1},${cell.z}`);
          if (lower !== undefined && lower.expect === "oak_door" && lower.properties?.half !== "upper") {
            return { x: cell.x, y: cell.y - 1, z: cell.z };
          }
        }
        return undefined;
      },
    };

    await t.test("reconcile detects wrong_state, ignores derived/runtime properties, and tolerates propertyless history", async () => {
      const cases = [
        {
          label: "matching controlled props with differing derived shape/waterlogged matches",
          observedProps: { facing: "east", half: "bottom", shape: "outer_left", waterlogged: true } as Record<string, string | number | boolean> | undefined,
          expectedMatched: 1,
          expectedMisplaced: 0,
          expectedReason: undefined,
        },
        {
          label: "mismatched facing is misplaced with reason=wrong_state",
          observedProps: { facing: "west", half: "bottom", shape: "straight" },
          expectedMatched: 0,
          expectedMisplaced: 1,
          expectedReason: "wrong_state",
        },
        {
          label: "mismatched half is misplaced with reason=wrong_state",
          observedProps: { facing: "east", half: "top" },
          expectedMatched: 0,
          expectedMisplaced: 1,
          expectedReason: "wrong_state",
        },
        {
          label: "propertyless historical memory cell does not trigger false wrong_state",
          observedProps: undefined,
          expectedMatched: 1,
          expectedMisplaced: 0,
          expectedReason: undefined,
        },
      ] as const;

      const record = makeRecord({
        blueprintId: "stair_state_check",
        cells: [
          {
            x: 1,
            y: 1,
            z: 0,
            expect: "oak_stairs",
            properties: { facing: "east", half: "bottom", shape: "straight", waterlogged: false },
          },
        ],
      });

      for (const row of cases) {
        const obs = [
          { x: 1, y: 0, z: 0, status: "observed" as const, actual: "stone", empty: false },
          {
            x: 1,
            y: 1,
            z: 0,
            status: "observed" as const,
            actual: "oak_stairs",
            empty: false,
            ...(row.observedProps === undefined ? {} : { properties: row.observedProps }),
          },
        ];
        const rec = reconcileBlueprintData(
          record,
          {},
          obs,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          placementStateRules,
        );
        assert.equal(rec.counts.matched, row.expectedMatched, row.label);
        assert.equal(rec.counts.misplaced, row.expectedMisplaced, row.label);
        if (row.expectedReason !== undefined) {
          assert.equal(rec.misplaced[0]?.reason, row.expectedReason, row.label);
          assert.deepEqual(rec.misplaced[0]?.expectedProperties, { facing: "east", half: "bottom" }, row.label);
        }
      }

      // Stage 1 next_batch schedules clear with wrong_state details, and auditBlueprintIntegrity ignores state-only change.
      const store = createInMemorySpatialBlueprintStore();
      await store.save(record);
      const [tool] = createBlueprintTools({ store, placementStateRules, clock: () => 500 });
      const wrongObs = [
        { x: 1, y: 0, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 1, y: 1, z: 0, status: "observed" as const, actual: "oak_stairs", empty: false, properties: { facing: "west", half: "bottom" } },
      ];
      const batch = parseBody<{
        batchMode: string;
        batch: Array<{ action: string; reason?: string; expectedProperties?: Record<string, unknown>; actualProperties?: Record<string, unknown> }>;
      }>(
        await tool!.handler(
          {
            operation: "next_batch",
            blueprintId: "stair_state_check",
            observed: wrongObs,
            actorPosition: { x: 2.5, y: 1, z: 2.5 },
            actorEyePosition: { x: 2.5, y: 2.62, z: 2.5 },
          },
          CTX,
        ),
      );
      assert.equal(batch.batchMode, "clear");
      assert.equal(batch.batch[0]?.action, "clear");
      assert.equal(batch.batch[0]?.reason, "wrong_state");
      assert.deepEqual(batch.batch[0]?.expectedProperties, { facing: "east", half: "bottom" });
      assert.deepEqual(batch.batch[0]?.actualProperties, { facing: "west", half: "bottom" });

      const integrity = auditBlueprintIntegrity(
        makeRecord({ ...record, status: "completed" }),
        wrongObs,
        { placementStateRules, clock: () => 600 },
      );
      assert.equal(integrity.degraded, false);

      // Boolean/string scalar normalization matches hanging: true against "true" and rejects "false".
      const lanternRecord = makeRecord({
        blueprintId: "lantern_bool_norm",
        cells: [{ x: 0, y: 2, z: 0, expect: "lantern", properties: { hanging: true } }],
      });
      assert.equal(
        reconcileBlueprintData(
          lanternRecord,
          {},
          [{ x: 0, y: 2, z: 0, status: "observed", actual: "lantern", empty: false, properties: { hanging: "true" } }],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          placementStateRules,
        ).counts.matched,
        1,
      );
      assert.equal(
        reconcileBlueprintData(
          lanternRecord,
          {},
          [{ x: 0, y: 2, z: 0, status: "observed", actual: "lantern", empty: false, properties: { hanging: "false" } }],
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          placementStateRules,
        ).misplaced[0]?.reason,
        "wrong_state",
      );
    });

    await t.test("chains axis=x logs along east face instead of forbidden floor up face, and suggests east/west temporary support when isolated", async () => {
      const store = createInMemorySpatialBlueprintStore();
      const beamRecord = makeRecord({
        blueprintId: "beam_row",
        cells: [
          { x: 1, y: 2, z: 0, expect: "oak_log", properties: { axis: "x" } },
          { x: 2, y: 2, z: 0, expect: "oak_log", properties: { axis: "x" } },
          { x: 3, y: 2, z: 0, expect: "oak_log", properties: { axis: "x" } },
        ],
      });
      await store.save(beamRecord);
      const [tool] = createBlueprintTools({ store, placementStateRules, clock: () => 500 });
      // Floor exists below all 3 cells (face "up" — forbidden for axis=x), plus a pillar at (0,2,0) providing east face for (1,2,0).
      const observed = [
        { x: 0, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 0, y: 2, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 1, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 2, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 3, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 1, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
        { x: 2, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
        { x: 3, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
      ];
      const next = parseBody<{
        batch: Array<{ x: number; y: number; z: number; face: string; support: { x: number; y: number; z: number }; properties?: Record<string, unknown> }>;
      }>(
        await tool!.handler(
          {
            operation: "next_batch",
            blueprintId: "beam_row",
            observed,
            actorPosition: { x: 3.5, y: 1, z: 2.5 },
            actorEyePosition: { x: 3.5, y: 2.62, z: 2.5 },
          },
          CTX,
        ),
      );
      assert.deepEqual(
        next.batch.map(({ x, face, support, properties }) => ({ x, face, supportX: support.x, properties })),
        [
          { x: 1, face: "east", supportX: 0, properties: { axis: "x" } },
          { x: 2, face: "east", supportX: 1, properties: { axis: "x" } },
          { x: 3, face: "east", supportX: 2, properties: { axis: "x" } },
        ],
      );

      // Isolated axis=x log with ONLY a floor below reports needsTemporarySupport + allowedFaces + east/west bridge candidates.
      const isolated = makeRecord({
        blueprintId: "isolated_beam",
        cells: [{ x: 1, y: 2, z: 0, expect: "oak_log", properties: { axis: "x" } }],
      });
      const recIsolated = reconcileBlueprintData(
        isolated,
        {},
        [
          { x: 0, y: 1, z: 0, status: "observed", actual: "stone", empty: false },
          { x: 1, y: 1, z: 0, status: "observed", actual: "stone", empty: false },
          { x: 2, y: 1, z: 0, status: "observed", actual: "stone", empty: false },
          { x: 1, y: 2, z: 0, status: "observed", actual: "empty", empty: true },
        ],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        placementStateRules,
      );
      assert.equal(recIsolated.constructionAnalysis.counts.readyNow, 0);
      assert.equal(recIsolated.constructionAnalysis.counts.needsTemporarySupport, 1);
      assert.deepEqual(recIsolated.missing[0]?.allowedFaces, ["east", "west"]);
      assert.deepEqual(
        recIsolated.constructionAnalysis.temporarySupportCandidates?.map(({ x, y, z }) => `${x},${y},${z}`).sort(),
        ["0,2,0", "2,2,0"],
      );
    });

    await t.test("filters candidate vantages by allowed faces, releases ceiling-only layer barrier, and skips auto-spawned door upper half", async () => {
      const store = createInMemorySpatialBlueprintStore();
      // Top slab at (0,2,0) has a floor at (0,1,0) [forbidden "up"] and a side wall at (-1,2,0) [allowed "east"].
      const topSlabRecord = makeRecord({
        blueprintId: "top_slab_vantage",
        cells: [{ x: 0, y: 2, z: 0, expect: "oak_slab", properties: { type: "top", waterlogged: false } }],
      });
      await store.save(topSlabRecord);
      const [tool] = createBlueprintTools({ store, placementStateRules, clock: () => 500 });
      const slabObs = [
        // Solid floor & west wall
        { x: 0, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: -1, y: 2, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 0, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
        // Candidate stance A at (-3,2,0): can see top of (0,1,0) if unoccluded, CANNOT see east face of (-1,2,0) (faces away!).
        { x: -3, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: -3, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
        { x: -3, y: 3, z: 0, status: "observed" as const, actual: "empty", empty: true },
        // Candidate stance B at (2,2,0): CAN see east face of (-1,2,0)!
        { x: 2, y: 1, z: 0, status: "observed" as const, actual: "stone", empty: false },
        { x: 2, y: 2, z: 0, status: "observed" as const, actual: "empty", empty: true },
        { x: 2, y: 3, z: 0, status: "observed" as const, actual: "empty", empty: true },
      ];
      const vantageRes = parseBody<{
        batch: unknown[];
        candidateVantages?: Array<{ x: number; y: number; z: number }>;
      }>(
        await tool!.handler(
          {
            operation: "next_batch",
            blueprintId: "top_slab_vantage",
            observed: slabObs,
            actorPosition: { x: -3.5, y: 2, z: 0.5 },
            actorEyePosition: { x: -3.5, y: 3.62, z: 0.5 },
          },
          CTX,
        ),
      );
      assert.equal(vantageRes.batch.length, 0);
      assert.deepEqual(
        vantageRes.candidateVantages?.map(({ x, y, z }) => `${x},${y},${z}`),
        ["2,2,0"],
      );

      // Door with lower + upper half + ceiling-hanging lantern at y=2 beneath ceiling block at y=3:
      const doorAndLantern = makeRecord({
        blueprintId: "door_and_lantern",
        cells: [
          { x: 0, y: 1, z: 0, expect: "oak_door", properties: { facing: "north", half: "lower", open: false, hinge: "left" } },
          { x: 0, y: 2, z: 0, expect: "oak_door", properties: { facing: "north", half: "upper", open: false, hinge: "left" } },
          { x: 2, y: 2, z: 0, expect: "lantern", properties: { hanging: true, waterlogged: false } },
          { x: 2, y: 3, z: 0, expect: "stone" },
        ],
      });
      await store.save(doorAndLantern);
      const batchDoor = parseBody<{
        batch: Array<{ x: number; y: number; z: number; expect: string; properties?: Record<string, unknown> }>;
      }>(
        await tool!.handler(
          {
            operation: "next_batch",
            blueprintId: "door_and_lantern",
            observed: [
              { x: 0, y: 0, z: 0, status: "observed", actual: "stone", empty: false },
              { x: 1, y: 3, z: 0, status: "observed", actual: "stone", empty: false },
              { x: 0, y: 1, z: 0, status: "observed", actual: "empty", empty: true },
              { x: 0, y: 2, z: 0, status: "observed", actual: "empty", empty: true },
              { x: 2, y: 2, z: 0, status: "observed", actual: "empty", empty: true },
              { x: 2, y: 3, z: 0, status: "observed", actual: "empty", empty: true },
            ],
            actorPosition: { x: 2.5, y: 1, z: 2.5 },
            actorEyePosition: { x: 2.5, y: 2.62, z: 2.5 },
          },
          CTX,
        ),
      );
      // Lower door emits clean filtered properties (no open/hinge), upper door is NOT emitted, and ceiling stone at y=3 is NOT blocked by hanging lantern at y=2!
      assert.deepEqual(
        batchDoor.batch.map(({ x, y, z, expect, properties }) => ({ coord: `${x},${y},${z}`, expect, properties })),
        [
          { coord: "0,1,0", expect: "oak_door", properties: { facing: "north", half: "lower" } },
          { coord: "2,3,0", expect: "stone", properties: undefined },
          { coord: "2,2,0", expect: "lantern", properties: { hanging: true } },
        ],
      );
    });
  });
});
