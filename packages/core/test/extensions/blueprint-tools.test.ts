import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BLUEPRINT_TOOL_NAMES,
  MAX_SPATIAL_BLUEPRINTS,
  createBlueprintTools,
  createInMemorySpatialBlueprintStore,
  parseSpatialBlueprintRecord,
} from "@ludens/core/extensions/blueprint-tools.ts";
import type { ToolCallContext, ToolHandlerResult } from "@ludens/core/tools/types.ts";

const CTX: ToolCallContext = {
  sessionId: "ses_bp" as ToolCallContext["sessionId"],
  turnId: "turn_1" as ToolCallContext["turnId"],
  runId: "run_1" as ToolCallContext["runId"],
  toolCallId: "call_1",
  signal: new AbortController().signal,
};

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

describe("blueprint__plan", () => {
  it("declares session sideEffect, enforces session binding, abort signal, and invalid_arguments errorCode", async () => {
    const { tool } = toolWithClock();
    assert.equal(tool.name, BLUEPRINT_TOOL_NAMES.plan);
    assert.equal(tool.sideEffect, "session");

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
});
