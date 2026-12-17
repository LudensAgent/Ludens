import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDirectorySpatialBlueprintStore } from "@ludensagent/composition/blueprint-directory-store";
import {
  DEFAULT_GENERIC_BLUEPRINT_CODEC,
  type BlueprintFormatCodec,
  type SpatialBlueprintCell,
  type SpatialBlueprintRecord,
} from "@ludensagent/core/extensions";

function makeLargeBuilding(width: number, depth: number, height: number): SpatialBlueprintRecord {
  const cells: SpatialBlueprintCell[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let z = 0; z < depth; z += 1) {
      for (let x = 0; x < width; x += 1) {
        const isWall = x === 0 || x === width - 1 || z === 0 || z === depth - 1;
        if (y === 0) {
          cells.push({ x, y, z, expect: "stone_bricks" });
        } else if (isWall) {
          cells.push(
            x === 1 && y === 1 && z === 0
              ? { x, y, z, expect: "oak_door", properties: { facing: "north", half: "lower" } }
              : { x, y, z, expect: "oak_planks" }
          );
        } else {
          cells.push({ x, y, z, expect: "empty" });
        }
      }
    }
  }
  const solidCount = cells.filter((c) => c.expect !== "empty").length;
  const emptyCount = cells.length - solidCount;
  const countsByExpect: Record<string, number> = {};
  for (const c of cells) {
    countsByExpect[c.expect] = (countsByExpect[c.expect] ?? 0) + 1;
  }
  return {
    blueprintId: "hall-16x16",
    revision: 1,
    title: "16x16 Great Hall",
    status: "planned",
    bounds: {
      min: { x: 0, y: 0, z: 0 },
      max: { x: width - 1, y: height - 1, z: depth - 1 },
    },
    cells,
    solidCount,
    emptyCount,
    countsByExpect,
    route: {
      phases: [
        {
          phaseId: "p1_floor",
          title: "Lay foundation floor",
          cells: cells.filter((c) => c.y === 0).map(({ x, y, z }) => ({ x, y, z })),
        },
        {
          phaseId: "p2_walls",
          title: "Build perimeter walls",
          dependsOn: ["p1_floor"],
          cells: cells.filter((c) => c.y > 0).map(({ x, y, z }) => ({ x, y, z })),
        },
      ],
      prerequisites: ["stone_bricks", "oak_planks", "oak_door"],
      designedBy: "subagent:blueprint__design",
    },
    progress: {
      blueprintId: "hall-16x16",
      revision: 1,
      status: "planned",
      currentPhaseId: "p1_floor",
      totalCells: cells.length,
      matchedCells: 0,
      missingCells: solidCount,
      misplacedCells: 0,
      unobservedCells: emptyCount,
      updatedAt: 1_000,
    },
    updatedAt: 1_000,
  };
}

describe("createDirectorySpatialBlueprintStore", () => {
  it("round-trips explicit space metadata and reads records without it", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-space-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const store = createDirectorySpatialBlueprintStore(dir);
    const building = makeLargeBuilding(2, 2, 2);
    await store.save({ ...building, spaceId: "space-a" });
    await store.save({ ...building, blueprintId: "legacy" });
    const reopened = createDirectorySpatialBlueprintStore(dir);
    assert.equal((await reopened.get(building.blueprintId))?.spaceId, "space-a");
    const legacy = await reopened.get("legacy");
    assert.ok(legacy);
    assert.ok(!Object.hasOwn(legacy, "spaceId"));
  });

  it("synchronizes completed progress with the record, metadata and index", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-complete-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const store = createDirectorySpatialBlueprintStore(dir);
    const building = makeLargeBuilding(2, 2, 2);
    for (const [status, expectedStatus, updatedAt] of [
      ["planned", "completed", 2_000],
      ["completed", "completed", 1_000],
      ["abandoned", "abandoned", 1_000],
    ] as const) {
      const blueprintId = `building-${status}`;
      await store.save({ ...building, blueprintId, status });
      await store.saveProgress!({
        blueprintId, revision: 1, status: "completed", totalCells: 8,
        matchedCells: 8, missingCells: 0, misplacedCells: 0, unobservedCells: 0, updatedAt: 2_000,
      });
      const meta = JSON.parse(await readFile(join(dir, blueprintId, "meta.json"), "utf8"));
      assert.partialDeepStrictEqual(meta, { status: expectedStatus, updatedAt }, status);
      const { blueprints } = JSON.parse(await readFile(join(dir, "index.json"), "utf8")) as {
        blueprints: Array<{ blueprintId: string; status: string; updatedAt: number }>;
      };
      assert.partialDeepStrictEqual(blueprints.find((entry) => entry.blueprintId === blueprintId), {
        status: expectedStatus, updatedAt, matchedCells: 8,
      }, status);
      assert.partialDeepStrictEqual((await store.list()).find((entry) => entry.blueprintId === blueprintId), {
        status: expectedStatus, updatedAt,
      }, status);
      assert.partialDeepStrictEqual(await createDirectorySpatialBlueprintStore(dir).get(blueprintId), {
        status: expectedStatus, updatedAt, progress: { status: "completed" },
      }, status);
    }
  });
  it("persists reopened status, evidence and baseline across a directory store restart", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-reopen-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const store = createDirectorySpatialBlueprintStore(dir);
    const building = makeLargeBuilding(2, 2, 2);
    const { blueprintId } = building;
    await store.save({ ...building, status: "completed" });
    const progress = {
      blueprintId, revision: 1, status: "in_progress", statusReason: "Observed structural damage: 1/8 breached",
      totalCells: 8, matchedCells: 7, missingCells: 1, misplacedCells: 0, unobservedCells: 0, updatedAt: 2_000,
      completionBaseline: {
        completedAt: 1_000,
        intactSolidKeys: ["0,0,0", "0,0,1", "0,1,0", "0,1,1", "1,0,0", "1,0,1", "1,1,0", "1,1,1"],
        matchedSolidCount: 8, toleratedWrongMaterialCount: 0, toleratedOccupiedEmptyCount: 0,
      },
    } as const;
    await store.saveProgress!(progress);
    const expectedLifecycle = { status: "in_progress", statusReason: progress.statusReason, updatedAt: 2_000 };
    assert.partialDeepStrictEqual(JSON.parse(await readFile(join(dir, blueprintId, "meta.json"), "utf8")), expectedLifecycle);
    assert.deepEqual(JSON.parse(await readFile(join(dir, blueprintId, "progress.json"), "utf8")), progress);
    assert.partialDeepStrictEqual(JSON.parse(await readFile(join(dir, "index.json"), "utf8")), {
      blueprints: [{ blueprintId, ...expectedLifecycle, matchedCells: 7 }],
    });
    assert.partialDeepStrictEqual(await createDirectorySpatialBlueprintStore(dir).get(blueprintId), {
      ...expectedLifecycle, progress,
    });
    const { statusReason: _damageReason, ...checkpoint } = progress;
    await store.saveProgress!({
      ...checkpoint, status: "completed", matchedCells: 8, missingCells: 0, updatedAt: 3_000,
    });
    const restored = await createDirectorySpatialBlueprintStore(dir).get(blueprintId);
    assert.partialDeepStrictEqual(restored, {
      status: "completed", updatedAt: 3_000, progress: { status: "completed", matchedCells: 8 },
    });
    assert.equal(restored?.statusReason, undefined);
    assert.equal(JSON.parse(await readFile(join(dir, blueprintId, "meta.json"), "utf8")).statusReason, undefined);

    await writeFile(join(dir, blueprintId, "progress.json"), JSON.stringify({
      ...progress, completionBaseline: { ...progress.completionBaseline, intactSolidKeys: [false] },
    }));
    await assert.rejects(createDirectorySpatialBlueprintStore(dir).list(), /completionBaseline/);
  });

  it("persists large 16x16x4 (1,024-cell) blueprints across meta, schematic, route, progress, and index files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-dir-"));
    try {
      const blueprintsDir = join(dir, "blueprints");
      const store = createDirectorySpatialBlueprintStore(blueprintsDir);
      const large = makeLargeBuilding(16, 16, 4);
      assert.equal(large.cells.length, 1024);

      await store.save(large);

      // Verify dedicated per-blueprint folder layout.
      const bpFolder = join(blueprintsDir, "hall-16x16");
      await access(join(blueprintsDir, "index.json"));
      await access(join(bpFolder, "meta.json"));
      await access(join(bpFolder, `blueprint.${DEFAULT_GENERIC_BLUEPRINT_CODEC.fileExtension}`));
      for (const [name, expected] of [["route", large.route], ["progress", large.progress]] as const) {
        const bytes = await readFile(join(bpFolder, `${name}.json`), "utf8");
        assert.ok(bytes === JSON.stringify(expected), `${name}.json uses compact JSON`);
      }

      const schemBytes = await readFile(
        join(bpFolder, `blueprint.${DEFAULT_GENERIC_BLUEPRINT_CODEC.fileExtension}`)
      );
      // RLE encoding compresses 1,024 repetitive cells well below naive JSON (~45KB).
      assert.ok(schemBytes.byteLength < 8_000, `expected compact RLE < 8KB, got ${schemBytes.byteLength}`);

      // Independent progress checkpoint updates progress.json & index.json without rewriting schematic.
      const checkpoint = {
        blueprintId: "hall-16x16",
        revision: 1,
        status: "in_progress",
        currentPhaseId: "p2_walls",
        lastReconciledAt: 2_500,
        totalCells: 1024,
        matchedCells: 256,
        missingCells: 300,
        misplacedCells: 0,
        unobservedCells: 468,
        observedCellStatuses: { "0,0,0": "matched", "0,1,0": "missing" },
        updatedAt: 2_500,
      } as const;
      await store.saveProgress!(checkpoint);
      assert.equal(await readFile(join(bpFolder, "progress.json"), "utf8"), JSON.stringify(checkpoint));

      // Fresh store instance reloads every cell (including properties), route, and updated progress.
      const reloadedStore = createDirectorySpatialBlueprintStore(blueprintsDir);
      const reloaded = await reloadedStore.get("hall-16x16");
      assert.ok(reloaded !== null);
      assert.equal(reloaded.cells.length, 1024);
      const door = reloaded.cells.find((c) => c.x === 1 && c.y === 1 && c.z === 0);
      assert.deepEqual(door, {
        x: 1,
        y: 1,
        z: 0,
        expect: "oak_door",
        properties: { facing: "north", half: "lower" },
      });
      assert.equal(reloaded.route?.phases.length, 2);
      assert.deepEqual(reloaded.route, large.route);
      assert.deepEqual(reloaded.progress, checkpoint);
      assert.equal(reloaded.progress?.currentPhaseId, "p2_walls");
      assert.equal(reloaded.progress?.matchedCells, 256);

      // Delete removes directory and index entry.
      assert.equal(await reloadedStore.delete("hall-16x16"), true);
      assert.equal(await reloadedStore.get("hall-16x16"), null);
      assert.deepEqual(await reloadedStore.list(), []);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("preserves all legacy records when saving in-progress progress before migration", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-legacy-progress-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const blueprintsDir = join(dir, "blueprints");
    const legacyFilePath = join(dir, "spatial-blueprints.json");
    const hall = makeLargeBuilding(2, 2, 2);
    const annex = { ...hall, blueprintId: "annex", progress: undefined };
    await writeFile(legacyFilePath, JSON.stringify({ version: 1, records: [hall, annex] }));

    const store = createDirectorySpatialBlueprintStore(blueprintsDir, { legacyFilePath });
    assert.equal((await store.get(hall.blueprintId))?.title, hall.title);
    const progress = {
      blueprintId: hall.blueprintId, revision: 1, status: "in_progress",
      totalCells: 8, matchedCells: 4, missingCells: 4, misplacedCells: 0, unobservedCells: 0, updatedAt: 2_000,
    } as const;
    await store.saveProgress!(progress);

    const reloaded = createDirectorySpatialBlueprintStore(blueprintsDir);
    const records = await reloaded.list();
    assert.deepEqual(records.map(({ blueprintId }) => blueprintId), ["annex", hall.blueprintId]);
    assert.partialDeepStrictEqual(await reloaded.get(hall.blueprintId), { status: "planned", updatedAt: 1_000 });
    assert.deepEqual(await reloaded.getProgress!(hall.blueprintId), progress);
    assert.deepEqual((await reloaded.get("annex"))?.cells, annex.cells);
  });

  it("supports adapter-supplied custom codec and legacy single-file fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-codec-"));
    try {
      const customCodec: BlueprintFormatCodec = {
        formatId: "test.custom.v1",
        fileExtension: "custom.json",
        encode(bp) {
          return new TextEncoder().encode(JSON.stringify({ custom: true, ...bp }));
        },
        decode(bytes) {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as {
            blueprintId: string;
            title: string;
            bounds: SpatialBlueprintRecord["bounds"];
            cells: SpatialBlueprintCell[];
          };
          return {
            blueprintId: parsed.blueprintId,
            title: parsed.title,
            bounds: parsed.bounds,
            cells: parsed.cells,
          };
        },
      };

      const legacyPath = join(dir, "spatial-blueprints.json");
      await writeFile(
        legacyPath,
        JSON.stringify({
          version: 1,
          records: [
            {
              blueprintId: "legacy-pad",
              revision: 1,
              title: "Legacy Pad",
              bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
              cells: [
                { x: 0, y: 0, z: 0, expect: "dirt" },
                { x: 1, y: 0, z: 0, expect: "empty" },
              ],
              solidCount: 1,
              emptyCount: 1,
              countsByExpect: { dirt: 1, empty: 1 },
              updatedAt: 50,
            },
            { ...makeLargeBuilding(2, 2, 2), blueprintId: "legacy-hall" },
          ],
        }),
        "utf8"
      );

      const blueprintsDir = join(dir, "blueprints");
      const store = createDirectorySpatialBlueprintStore(blueprintsDir, {
        codec: customCodec,
        legacyFilePath: legacyPath,
      });

      const fromLegacy = await store.get("legacy-pad");
      assert.ok(fromLegacy !== null);
      assert.equal(fromLegacy.title, "Legacy Pad");
      await store.saveProgress!({
        blueprintId: "legacy-pad", revision: 1, status: "completed", totalCells: 2,
        matchedCells: 2, missingCells: 0, misplacedCells: 0, unobservedCells: 0, updatedAt: 75,
      });
      assert.partialDeepStrictEqual(
        await createDirectorySpatialBlueprintStore(blueprintsDir, { codec: customCodec }).get("legacy-pad"),
        { status: "completed", updatedAt: 75, progress: { status: "completed" } }
      );
      assert.deepEqual(
        (await createDirectorySpatialBlueprintStore(blueprintsDir, { codec: customCodec }).list()).map(({ blueprintId }) => blueprintId),
        ["legacy-hall", "legacy-pad"]
      );

      // Saving persists using the adapter-supplied custom codec file extension.
      await store.save({ ...fromLegacy, revision: 2, updatedAt: 99 });
      await access(join(blueprintsDir, "legacy-pad", "blueprint.custom.json"));

      const reloaded = createDirectorySpatialBlueprintStore(blueprintsDir, {
        codec: customCodec,
      });
      const again = await reloaded.get("legacy-pad");
      assert.equal(again?.revision, 2);
      assert.equal(again?.cells.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("persists integrity statusReason to meta.json across restarts for both planned and in_progress blueprints", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-integrity-meta-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const blueprintsDir = join(dir, "blueprints");
    const store = createDirectorySpatialBlueprintStore(blueprintsDir);
    const planned = makeLargeBuilding(2, 1, 2);
    const active: SpatialBlueprintRecord = {
      ...planned,
      blueprintId: "active-shelter",
      status: "in_progress",
      statusReason: "initial build",
    };
    await store.save(planned);
    await store.save(active);

    const plannedDamage = "Observed structural damage: 2/4 intact solid cells breached (50.0% intact; missing dirt x2)";
    const activeDamage = "Observed structural damage: 3/4 intact solid cells breached (25.0% intact; missing dirt x3)";
    await store.saveProgress!({
      blueprintId: planned.blueprintId,
      revision: 1,
      status: "in_progress",
      statusReason: plannedDamage,
      totalCells: 4,
      matchedCells: 2,
      missingCells: 2,
      misplacedCells: 0,
      unobservedCells: 0,
      updatedAt: 5_000,
    });
    await store.saveProgress!({
      blueprintId: active.blueprintId,
      revision: 1,
      status: "in_progress",
      statusReason: activeDamage,
      totalCells: 4,
      matchedCells: 1,
      missingCells: 3,
      misplacedCells: 0,
      unobservedCells: 0,
      updatedAt: 6_000,
    });

    const reloaded = createDirectorySpatialBlueprintStore(blueprintsDir);
    assert.partialDeepStrictEqual(await reloaded.get(planned.blueprintId), {
      status: "in_progress",
      statusReason: plannedDamage,
      updatedAt: 5_000,
    });
    assert.partialDeepStrictEqual(await reloaded.get(active.blueprintId), {
      status: "in_progress",
      statusReason: activeDamage,
      updatedAt: 6_000,
    });
  });

  it("ignores saveProgress writes once a blueprint is abandoned so progress.json never drifts back to in_progress", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-bp-abandoned-guard-"));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const blueprintsDir = join(dir, "blueprints");
    const store = createDirectorySpatialBlueprintStore(blueprintsDir);
    const base = makeLargeBuilding(2, 1, 2);
    const abandoned: SpatialBlueprintRecord = {
      ...base,
      blueprintId: "retired-crater",
      revision: 2,
      status: "abandoned",
      statusReason: "Backfilled externally",
      updatedAt: 10_000,
      progress: {
        blueprintId: "retired-crater",
        revision: 2,
        status: "abandoned",
        statusReason: "Backfilled externally",
        totalCells: 4,
        matchedCells: 4,
        missingCells: 0,
        misplacedCells: 0,
        unobservedCells: 0,
        updatedAt: 10_000,
      },
    };
    await store.save(abandoned);

    // Delayed integrity patrol attempts to write in_progress progress for the same revision.
    await store.saveProgress!({
      blueprintId: "retired-crater",
      revision: 2,
      status: "in_progress",
      statusReason: "Observed structural damage: 2/4 intact solid cells breached",
      totalCells: 4,
      matchedCells: 2,
      missingCells: 2,
      misplacedCells: 0,
      unobservedCells: 0,
      updatedAt: 32_000,
    });

    const metaOnDisk = JSON.parse(await readFile(join(blueprintsDir, "retired-crater", "meta.json"), "utf8"));
    const progressOnDisk = JSON.parse(await readFile(join(blueprintsDir, "retired-crater", "progress.json"), "utf8"));
    assert.equal(metaOnDisk.status, "abandoned");
    assert.equal(progressOnDisk.status, "abandoned");
    assert.equal(progressOnDisk.statusReason, "Backfilled externally");
    assert.equal(progressOnDisk.updatedAt, 10_000);
  });
});
