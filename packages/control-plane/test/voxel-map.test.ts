import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import type { AgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  createFileWorkingContextPersistence,
  createWorkingContextStore,
} from "@ludensagent/core/context-state";
import {
  readSessionVoxelRegion,
  readSessionVoxelSummary,
  resolveSessionVoxelDbPath,
  VoxelMapReaderError,
} from "@ludensagent/control-plane/voxel-map-reader";
import {
  AUTH,
  errorCodeOf,
  postJson,
  profileDraft,
  startApp,
  stopApp,
  type AppHarness,
} from "./app-harness.ts";

const PACKAGE_ID = "ludens.gridworld";

const MODEL_FETCH: typeof fetch = async () =>
  new Response(
    JSON.stringify({
      id: "resp-1",
      model: "fast",
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );

function setBit(bytes: Uint8Array, index: number): void {
  bytes[index >>> 3] = (bytes[index >>> 3] ?? 0) | (1 << (index & 7));
}

function writeCell(
  cells: Uint8Array,
  bits: number,
  index: number,
  value: number
): void {
  const bitOffset = index * bits;
  const byteOffset = bitOffset >>> 3;
  const shift = bitOffset & 7;
  const bytesNeeded = Math.ceil((shift + bits) / 8);
  const mask = (1 << bits) - 1;
  let combined = 0;
  for (let b = 0; b < bytesNeeded; b += 1) {
    combined |= (cells[byteOffset + b] ?? 0) << (b * 8);
  }
  combined = (combined & ~(mask << shift)) | ((value & mask) << shift);
  for (let b = 0; b < bytesNeeded; b += 1) {
    cells[byteOffset + b] = (combined >>> (b * 8)) & 0xff;
  }
}

function cellIndex(lx: number, ly: number, lz: number): number {
  return (ly << 8) | (lz << 4) | lx;
}

function buildModernV2SectionPayload(input: {
  readonly dim: string;
  readonly cx: number;
  readonly cz: number;
  readonly sy: number;
  readonly entries: readonly {
    readonly lx: number;
    readonly ly: number;
    readonly lz: number;
    readonly state: string;
    readonly freshness?: "FRESH" | "STALE";
    readonly traversed?: boolean;
    readonly modified?: boolean;
    readonly risk?: boolean;
    readonly observedAt: number;
  }[];
}): string {
  const palette = ["minecraft:air"];
  const lookup = new Map<string, number>([["minecraft:air", 0]]);
  for (const entry of input.entries) {
    if (!lookup.has(entry.state)) {
      lookup.set(entry.state, palette.length);
      palette.push(entry.state);
    }
  }
  const bits = palette.length <= 2 ? 1 : Math.ceil(Math.log2(palette.length));
  const cells = new Uint8Array(Math.ceil((4096 * bits) / 8));
  const explored = new Uint8Array(512);
  const traversed = new Uint8Array(512);
  const stale = new Uint8Array(512);
  const risk = new Uint8Array(512);
  const modified = new Uint8Array(512);

  const evidence = input.entries.map((entry, idx) => {
    const index = cellIndex(entry.lx, entry.ly, entry.lz);
    writeCell(cells, bits, index, lookup.get(entry.state)!);
    setBit(explored, index);
    if (entry.traversed) setBit(traversed, index);
    if (entry.modified) setBit(modified, index);
    if (entry.risk) setBit(risk, index);
    if (entry.freshness === "STALE") setBit(stale, index);
    return {
      i: index,
      sc: true,
      e: "seen",
      at: entry.observedAt,
      s: "vision",
      ses: "sess-1",
      seq: idx + 1,
      r: 1,
      f: entry.freshness ?? "FRESH",
      ...(entry.freshness === "STALE" ? { sr: "observation_gap" } : {}),
      vu: entry.observedAt + 60_000,
    };
  });

  return JSON.stringify({
    v: 2,
    gv: "1.20.1",
    dim: input.dim,
    cx: input.cx,
    cz: input.cz,
    sy: input.sy,
    palette,
    bits,
    cells: Buffer.from(cells).toString("base64"),
    explored: Buffer.from(explored).toString("base64"),
    traversed: Buffer.from(traversed).toString("base64"),
    stale: Buffer.from(stale).toString("base64"),
    risk: Buffer.from(risk).toString("base64"),
    modified: Buffer.from(modified).toString("base64"),
    evidence,
    revision: evidence.length,
  });
}

function buildV3SectionFixture() {
  const payload = JSON.parse(
    buildModernV2SectionPayload({
      dim: "overworld",
      cx: 6,
      cz: -13,
      sy: -4,
      entries: [
        { lx: 6, ly: 5, lz: 3, state: "minecraft:deepslate", observedAt: 10, traversed: true },
        { lx: 7, ly: 5, lz: 3, state: "minecraft:air", observedAt: 20, freshness: "STALE", modified: true, risk: true },
      ],
    })
  ) as Record<string, unknown>;
  const columns = Buffer.alloc(126);
  columns.writeUInt16LE(1334, 0);
  columns.writeUInt16LE(1335, 2);
  columns.set([1, 0], 4);
  [0, 1, 2, 3, 4, 4, -1, 5, 6, 7, -1, 8].forEach((value, index) =>
    columns.writeInt16LE(value, 6 + index * 2)
  );
  [
    1_700_000_020_250.5, 1_700_000_099_000,
    NaN, 110.5,
    NaN, 42,
    1, 2,
    11, 12,
    1_700_000_080_000, 1_700_000_159_000,
  ].forEach((value, index) => columns.writeDoubleLE(value, 30 + index * 8));
  return {
    ...payload,
    v: 3,
    evidence: {
      strings: [
        "seen", "confirmed_effect", "vision", "agent_action", "sess-1",
        "dig-1", "FRESH", "STALE", "observation_gap",
      ],
      columns: deflateRawSync(columns).toString("base64"),
    },
  };
}

function createSampleSpatialDb(dbPath: string, walMode = false): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  if (walMode) {
    db.exec("PRAGMA journal_mode = WAL");
  }
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE spatial_sections (
      world_id TEXT NOT NULL,
      dimension TEXT NOT NULL,
      cx INTEGER NOT NULL,
      cz INTEGER NOT NULL,
      sy INTEGER NOT NULL,
      payload TEXT NOT NULL,
      observed_cells INTEGER NOT NULL
    );
    CREATE TABLE fact_resources (
      world_id TEXT NOT NULL,
      dim TEXT NOT NULL,
      source_x INTEGER NOT NULL,
      source_y INTEGER NOT NULL,
      source_z INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE fact_containers (
      world_id TEXT NOT NULL,
      dim TEXT NOT NULL,
      x INTEGER NOT NULL,
      y INTEGER NOT NULL,
      z INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      gone INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE TABLE fact_places (
      world_id TEXT NOT NULL,
      dim TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      gone INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
  `);
  db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
    "schema_version",
    "2"
  );

  const payload = buildModernV2SectionPayload({
    dim: "overworld",
    cx: 0,
    cz: 0,
    sy: 4,
    entries: [
      {
        lx: 1,
        ly: 0,
        lz: 2,
        state: "minecraft:stone",
        traversed: true,
        observedAt: 1_700_000_000_000,
      },
      {
        lx: 1,
        ly: 1,
        lz: 2,
        state: "minecraft:air",
        freshness: "STALE",
        observedAt: 1_700_000_005_000,
      },
      {
        lx: 15,
        ly: 15,
        lz: 15,
        state: "minecraft:oak_log[axis=y]",
        modified: true,
        risk: true,
        observedAt: 1_700_000_010_000,
      },
    ],
  });

  db.prepare(
    "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
  ).run("world-1", "overworld", 0, 0, 4, payload, 3);

  db.prepare(
    "INSERT INTO fact_resources (world_id, dim, source_x, source_y, source_z, observed_at, revoked, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    "world-1",
    "overworld",
    2,
    64,
    3,
    1_700_000_002_000,
    0,
    JSON.stringify({
      id: "res-1",
      label: "iron_ore",
      resourceType: "ore",
      source: "scan",
    })
  );

  db.prepare(
    "INSERT INTO fact_containers (world_id, dim, x, y, z, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  ).run(
    "world-1",
    "overworld",
    3,
    65,
    4,
    1_700_000_003_000,
    0,
    JSON.stringify({
      id: "cnt-1",
      hostData: { label: "Base Chest" },
      externalRef: "chest-ref-1",
      source: { source: "interact" },
    })
  );

  db.prepare(
    "INSERT INTO fact_places (world_id, dim, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?)"
  ).run(
    "world-1",
    "overworld",
    1_700_000_004_000,
    0,
    JSON.stringify({
      id: "plc-1",
      label: "Nether Gate",
      kind: "portal",
      location: { kind: "exact", pos: { x: 4, y: 65, z: 5 } },
      source: "visual",
    })
  );

  db.prepare(
    "INSERT INTO fact_places (world_id, dim, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?)"
  ).run(
    "world-1",
    "overworld",
    1_700_000_005_000,
    1,
    JSON.stringify({
      id: "plc-far",
      label: "Far Camp",
      kind: "base",
      location: { kind: "area", center: { x: 200, y: 65, z: 200 }, radius: 12 },
      source: "agent",
    })
  );

  return db;
}

describe("voxel-map-reader", () => {
  it("resolves safe paths and rejects traversal segments", () => {
    const valid = resolveSessionVoxelDbPath("/data", "minecraft", "sess-1");
    assert.ok(valid.endsWith(join("adapters", "minecraft", "sess-1", "spatial.sqlite")));

    for (const [adapterId, sessionKey] of [
      ["../evil", "sess-1"],
      ["minecraft", "../escape"],
      ["minecraft", "a/b"],
      ["minecraft", "a\\b"],
      ["", "sess-1"],
      ["minecraft", "."],
    ] as const) {
      assert.throws(
        () => resolveSessionVoxelDbPath("/data", adapterId, sessionKey),
        (error: unknown) =>
          error instanceof VoxelMapReaderError && error.code === "invalid_input"
      );
    }
  });

  it("reads summary, bounded regions, facts, and live WAL writes without mutating the DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-reader-"));
    const dbPath = join(dir, "spatial.sqlite");
    const writerDb = createSampleSpatialDb(dbPath, true);
    try {
      // Keep writerDb open in WAL mode to prove read-only snapshots see WAL commits.
      const beforeStat = await stat(dbPath);
      const summary = await readSessionVoxelSummary(dbPath, "sess-1 · spatial.sqlite");
      assert.equal(summary.fileName, "sess-1 · spatial.sqlite");
      assert.equal(summary.schemaVersion, 2);
      assert.equal(summary.scopes.length, 1);
      const scope = summary.scopes[0]!;
      assert.equal(scope.worldId, "world-1");
      assert.equal(scope.dimension, "overworld");
      assert.equal(scope.sections, 1);
      assert.equal(scope.observedCells, 3);
      assert.deepEqual(scope.bounds, {
        minX: 0,
        maxX: 15,
        minY: 64,
        maxY: 79,
        minZ: 0,
        maxZ: 15,
      });
      assert.deepEqual(scope.suggestedCenter, { x: 8, y: 72, z: 8 });
      assert.deepEqual(scope.chunks, [
        { cx: 0, cz: 0, sections: 1, observedCells: 3 },
      ]);

      // Query a sub-box that includes (1,64,2) and (1,65,2) but excludes (15,79,15) and far place.
      const region = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 10, minY: 64, maxY: 70, minZ: 0, maxZ: 10 },
        limitPreset: "standard",
      });
      assert.equal(region.cells.length, 2);
      assert.equal(region.stats.observedCells, 2);
      assert.equal(region.stats.solidCells, 1);
      assert.equal(region.stats.airCells, 1);
      assert.equal(region.stats.staleCells, 1);
      assert.equal(region.stats.latestObservedAt, 1_700_000_005_000);
      assert.equal(region.cells[0]!.state, "minecraft:stone");
      assert.equal(region.cells[0]!.traversed, true);
      assert.equal(region.cells[1]!.state, "minecraft:air");
      assert.equal(region.cells[1]!.freshness, "STALE");
      assert.equal(region.cells[1]!.staleReason, "observation_gap");
      assert.equal(region.markers.length, 3);
      assert.deepEqual(
        region.markers.map((marker) => marker.type),
        ["resource", "container", "portal"]
      );

      const afterStat = await stat(dbPath);
      assert.equal(afterStat.size, beforeStat.size);
    } finally {
      writerDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("classifies tracked entity rows in fact_places as entity markers across summary and region queries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-entities-"));
    const dbPath = join(dir, "spatial.sqlite");
    const db = createSampleSpatialDb(dbPath);
    try {
      const insertPlace = db.prepare(
        "INSERT INTO fact_places (world_id, dim, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?)"
      );
      const cases = [
        {
          id: "mob:overworld:11111111-1111-1111-1111-111111111111",
          label: "villager",
          kind: "place",
          hostData: {
            kind: "tracked_mob",
            uuid: "11111111-1111-1111-1111-111111111111",
            note: "near bell",
          },
          pos: { x: 5, y: 65, z: 6 },
          gone: 0,
          expectedType: "entity",
          expectedKind: "tracked_mob",
        },
        {
          id: "ent-generic-1",
          label: "iron_golem",
          kind: "entity",
          hostData: { kind: "", uuid: "22222222-2222-2222-2222-222222222222" },
          pos: { x: 6, y: 65, z: 6 },
          gone: 0,
          expectedType: "entity",
          expectedKind: "entity",
        },
        {
          id: "mob:overworld:33333333-3333-3333-3333-333333333333",
          label: "sheep",
          kind: "place",
          hostData: { kind: "tracked_mob", uuid: "33333333-3333-3333-3333-333333333333" },
          pos: { x: 7, y: 65, z: 6 },
          gone: 1,
          expectedType: "entity",
          expectedKind: "tracked_mob",
        },
      ] as const;

      for (const item of cases) {
        insertPlace.run(
          "world-1",
          "overworld",
          1_700_000_006_000,
          item.gone,
          JSON.stringify({
            id: item.id,
            label: item.label,
            kind: item.kind,
            location: { kind: "exact", pos: item.pos },
            source: "vision",
            hostData: item.hostData,
          })
        );
      }

      const summary = await readSessionVoxelSummary(dbPath, "entities · spatial.sqlite");
      const scopeMarkers = summary.scopes[0]?.markers ?? [];
      // Summary includes only active (gone=0) entities and preserves type="entity" while keeping portal/place as "place".
      assert.deepEqual(
        scopeMarkers.map(({ id, type, kind }) => ({ id, type, kind })),
        [
          { id: "plc-1", type: "place", kind: "portal" },
          {
            id: "mob:overworld:11111111-1111-1111-1111-111111111111",
            type: "entity",
            kind: "tracked_mob",
          },
          { id: "ent-generic-1", type: "entity", kind: "entity" },
        ]
      );

      const region = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 10, minY: 64, maxY: 70, minZ: 0, maxZ: 10 },
        limitPreset: "standard",
      });
      for (const item of cases) {
        const marker = region.markers.find((m) => m.id === item.id);
        assert.ok(marker, `expected region marker for ${item.id}`);
        assert.equal(marker.type, item.expectedType, `type mismatch for ${item.id}`);
        assert.equal(marker.kind, item.expectedKind, `kind mismatch for ${item.id}`);
        assert.equal(marker.gone, item.gone === 1, `gone mismatch for ${item.id}`);
      }
      const portal = region.markers.find((m) => m.id === "plc-1");
      assert.equal(portal?.type, "portal");
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decodes corridor path heat within bounds, ordered by hits, and tolerates legacy databases", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-path-heat-"));
    const dbPath = join(dir, "spatial.sqlite");
    const db = createSampleSpatialDb(dbPath);
    try {
      // Legacy sample databases predate the corridor lattice: clean empty heat.
      const legacy = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 15, minY: 64, maxY: 79, minZ: 0, maxZ: 15 },
      });
      assert.deepEqual(legacy.pathHeatmap, []);

      db.exec(`
        CREATE TABLE corridor_lattice_cells (
          world_id TEXT NOT NULL,
          dim TEXT NOT NULL,
          bx INTEGER NOT NULL,
          by INTEGER NOT NULL,
          bz INTEGER NOT NULL,
          ax INTEGER NOT NULL,
          ay INTEGER NOT NULL,
          az INTEGER NOT NULL,
          out_mask INTEGER NOT NULL,
          hits INTEGER NOT NULL,
          last_visited_at INTEGER NOT NULL,
          flags INTEGER NOT NULL
        );
      `);
      const insert = db.prepare(
        "INSERT INTO corridor_lattice_cells (world_id, dim, bx, by, bz, ax, ay, az, out_mask, hits, last_visited_at, flags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      // Equal-hit rows resolve by bx, by, bz; the zero-hit row is skipped.
      insert.run("world-1", "overworld", 1, 0, 0, 2, 64, 3, 1 << 4, 9, 2000, 1);
      insert.run("world-1", "overworld", 0, 0, 5, 1, 64, 7, 1 << 22, 9, 1500, 0);
      insert.run("world-1", "overworld", 0, 0, 0, 1, 64, 2, 1 << 22, 3, 1000, 0);
      insert.run("world-1", "overworld", 2, 0, 0, 3, 64, 4, 0, 0, 500, 0);
      insert.run("world-1", "overworld", 9, 9, 9, 90, 90, 90, 0, 50, 3000, 0);
      insert.run("world-2", "overworld", 0, 0, 0, 1, 64, 2, 0, 99, 4000, 0);
      insert.run("world-1", "the_nether", 0, 0, 0, 1, 64, 2, 0, 98, 4000, 0);

      const heatRegion = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 10, minY: 64, maxY: 70, minZ: 0, maxZ: 10 },
      });
      assert.deepEqual(heatRegion.pathHeatmap, [
        {
          bx: 0,
          by: 0,
          bz: 5,
          x: 1,
          y: 64,
          z: 7,
          outMask: 1 << 22,
          hits: 9,
          lastVisitedAt: 1500,
          flags: 0,
        },
        {
          bx: 1,
          by: 0,
          bz: 0,
          x: 2,
          y: 64,
          z: 3,
          outMask: 1 << 4,
          hits: 9,
          lastVisitedAt: 2000,
          flags: 1,
        },
        {
          bx: 0,
          by: 0,
          bz: 0,
          x: 1,
          y: 64,
          z: 2,
          outMask: 1 << 22,
          hits: 3,
          lastVisitedAt: 1000,
          flags: 0,
        },
      ]);

      // Corrupt out_mask outside the 26-bit direction range fails closed.
      insert.run("world-1", "overworld", 3, 0, 0, 4, 64, 5, 1 << 26, 2, 2500, 0);
      await assert.rejects(
        () =>
          readSessionVoxelRegion(dbPath, {
            worldId: "world-1",
            dimension: "overworld",
            bounds: { minX: 0, maxX: 10, minY: 64, maxY: 70, minZ: 0, maxZ: 10 },
          }),
        (error: unknown) =>
          error instanceof VoxelMapReaderError &&
          error.code === "read_failed" &&
          /out_mask/.test(error.message)
      );
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("centers summary on the most recently observed section or committed footprint instead of older denser spawn chunks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-recent-center-"));
    const dbPath = join(dir, "spatial.sqlite");
    const writerDb = createSampleSpatialDb(dbPath, true);
    try {
      // Old spawn section (0, 0, 4) has 3 observed cells up to t = 1_700_000_010_000.
      // Add a newer underground section (6, -13, -4) with only 1 observed cell at a newer timestamp.
      const recentUndergroundPayload = buildModernV2SectionPayload({
        dim: "overworld",
        cx: 6,
        cz: -13,
        sy: -4,
        entries: [
          {
            lx: 6,
            ly: 5,
            lz: 3,
            state: "minecraft:deepslate",
            observedAt: 1_700_000_099_000,
          },
        ],
      });
      writerDb
        .prepare(
          "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
        .run("world-1", "overworld", 6, -13, -4, recentUndergroundPayload, 1);

      const summaryFromPayload = await readSessionVoxelSummary(dbPath, "sess-1 · spatial.sqlite");
      assert.deepEqual(summaryFromPayload.scopes[0]!.suggestedCenter, {
        x: 6 * 16 + 8,
        y: -4 * 16 + 8,
        z: -13 * 16 + 8,
      });

      // When visited-footprints.json exists alongside spatial.sqlite, pick the newest
      // footprint whose section is actually committed in spatial_sections (skipping uncommitted ones).
      await writeFile(
        join(dir, "visited-footprints.json"),
        JSON.stringify({
          version: 1,
          worldIdentity: "world-1",
          worldGeneration: "default",
          buckets: [
            { dimension: "overworld", x: 2, y: 64, z: 3, visitedAt: 1_700_000_050_000 },
            { dimension: "overworld", x: 102, y: -59, z: -205, visitedAt: 1_700_000_120_000 },
            { dimension: "overworld", x: 999, y: -59, z: 999, visitedAt: 1_700_000_200_000 },
          ],
        })
      );
      const summaryFromFootprint = await readSessionVoxelSummary(dbPath, "sess-1 · spatial.sqlite");
      assert.deepEqual(summaryFromFootprint.scopes[0]!.suggestedCenter, {
        x: 102,
        y: -59,
        z: -205,
      });
    } finally {
      writerDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("finds the most recent columnar section and projects its observations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-columnar-"));
    const dbPath = join(dir, "spatial.sqlite");
    const db = createSampleSpatialDb(dbPath);
    try {
      const section = buildV3SectionFixture();
      const payload = JSON.stringify({ ...section, evidence: { ...section.evidence, at: 1 } });
      db.prepare(
        "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("world-1", "overworld", 6, -13, -4, payload, 2);
      const summary = await readSessionVoxelSummary(dbPath, "spatial.sqlite");
      assert.deepEqual(summary.scopes[0]?.suggestedCenter, { x: 104, y: -56, z: -200 });

      const region = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 96, maxX: 111, minY: -64, maxY: -49, minZ: -208, maxZ: -193 },
      });
      assert.deepEqual(region.stats, {
        sections: 1,
        observedCells: 2,
        solidCells: 1,
        airCells: 1,
        staleCells: 1,
        latestObservedAt: 1_700_000_099_000,
      });
      const [stone, air] = region.cells;
      assert.deepEqual(
        region.cells.map(({ x, y, z, state, traversed, modified, risk }) =>
          ({ x, y, z, state, traversed, modified, risk })
        ),
        [
          { x: 102, y: -59, z: -205, state: "minecraft:deepslate", traversed: true, modified: false, risk: false },
          { x: 103, y: -59, z: -205, state: "minecraft:air", traversed: false, modified: true, risk: true },
        ]
      );
      assert.equal(stone?.observedAt, 1_700_000_020_250.5);
      assert.equal(air?.source, "agent_action");
      assert.equal(air?.freshness, "STALE");
      assert.equal(air?.staleReason, "observation_gap");
      assert.deepEqual(stone?.snapshotEvidence, {
        stateComplete: true,
        evidence: "seen",
        observedAt: 1_700_000_020_250.5,
        source: "vision",
        sessionId: "sess-1",
        sequence: 1,
        revision: 11,
        freshness: "FRESH",
        validUntil: 1_700_000_080_000,
      });
      assert.deepEqual(air?.snapshotEvidence, {
        stateComplete: false,
        evidence: "confirmed_effect",
        observedAt: 1_700_000_099_000,
        observedWorldTick: 110.5,
        source: "agent_action",
        sessionId: "sess-1",
        originObservationId: 42,
        sequence: 2,
        actionId: "dig-1",
        revision: 12,
        freshness: "STALE",
        staleReason: "observation_gap",
        validUntil: 1_700_000_159_000,
      });
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed columnar sections with read_failed and unknown versions with voxel_map_unsupported", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-malformed-columnar-"));
    const dbPath = join(dir, "spatial.sqlite");
    const db = createSampleSpatialDb(dbPath);
    try {
      const valid = buildV3SectionFixture();
      const { evidence } = valid;
      const insert = db.prepare(
        "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      insert.run("world-1", "overworld", 6, -13, -4, JSON.stringify(valid), 2);
      const update = db.prepare("UPDATE spatial_sections SET payload = ? WHERE cx = 6");
      const withColumns = (edit: (columns: Buffer) => void) => {
        const columns = inflateRawSync(Buffer.from(evidence.columns, "base64"));
        edit(columns);
        return { evidence: { ...evidence, columns: deflateRawSync(columns).toString("base64") } };
      };
      const corruptDeflate = { evidence: { ...evidence, columns: "/w==" } };
      const cases = [
        { name: "corrupt deflate", patch: corruptDeflate, message: /inflate|deflate/i },
        { name: "invalid evidence shape", patch: { evidence: [] }, message: /evidence/i },
        { name: "invalid column length", patch: { evidence: { ...evidence, columns: deflateRawSync(Buffer.alloc(62)).toString("base64") } }, message: /column length/i },
        { name: "oversized decompressed columns", patch: { evidence: { ...evidence, columns: deflateRawSync(Buffer.alloc(4096 * 63 + 1)).toString("base64") } }, message: /inflate/i },
        { name: "out-of-range string index", patch: { evidence: { ...evidence, strings: ["seen", "confirmed_effect"] } }, message: /string index/i },
        { name: "invalid observation source", patch: withColumns((columns) => columns.writeInt16LE(4, 10)), message: /\.s must be one of/i },
        { name: "invalid complete flag", patch: withColumns((columns) => columns.writeUInt8(2, 4)), message: /stateComplete/i },
        { name: "non-finite timestamp", patch: withColumns((columns) => columns.writeDoubleLE(Infinity, 30)), message: /\.at must be a finite number/i },
        { name: "out-of-range cell", patch: withColumns((columns) => columns.writeUInt16LE(4096, 0)), message: /evidence index.*out of range/i },
        { name: "duplicate cell", patch: withColumns((columns) => columns.writeUInt16LE(1334, 2)), message: /duplicate evidence index/i },
        { name: "missing explored bitmap", patch: { explored: undefined }, message: /explored/i },
        { name: "wrong risk bitmap length", patch: { risk: "AA==" }, message: /risk bitmap/i },
        { name: "mismatched explored bitmap", patch: { explored: Buffer.alloc(512).toString("base64") }, message: /explored bitmap/i },
        { name: "unknown version", patch: { v: 99 }, message: /version 99/i, unsupported: true },
      ];
      update.run(JSON.stringify({ ...valid, ...corruptDeflate }));
      const summary = await readSessionVoxelSummary(dbPath, "spatial.sqlite");
      assert.deepEqual(summary.scopes[0]?.suggestedCenter, { x: 8, y: 72, z: 8 });
      for (const { name, patch, message, unsupported } of cases) {
        update.run(JSON.stringify({ ...valid, ...patch }));
        await assert.rejects(
          () => readSessionVoxelRegion(dbPath, {
            worldId: "world-1",
            dimension: "overworld",
            bounds: { minX: 96, maxX: 111, minY: -64, maxY: -49, minZ: -208, maxZ: -193 },
          }),
          { status: unsupported ? 422 : 500, code: unsupported ? "voxel_map_unsupported" : "read_failed", message },
          name
        );
      }
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("projects positive resource patch radii and preserves exact resource points", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-resource-patches-"));
    const dbPath = join(dir, "spatial.sqlite");
    const db = createSampleSpatialDb(dbPath);
    try {
      const insert = db.prepare(
        "INSERT INTO fact_resources (world_id, dim, source_x, source_y, source_z, observed_at, revoked, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      );
      for (const radius of [6, 16]) {
        insert.run("world-1", "overworld", 3, 64, 3, 1_700_000_002_000, 0, JSON.stringify({
          id: `patch-${radius}`,
          label: "iron_ore",
          source: "scan",
          hostData: { patchVersion: 1, mergeRadius: radius, count: 42 },
        }));
      }
      const region = await readSessionVoxelRegion(dbPath, {
        worldId: "world-1",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 15, minY: 64, maxY: 79, minZ: 0, maxZ: 15 },
      });
      const resources = region.markers.filter((marker) => marker.type === "resource");
      assert.equal(resources.length, 3);
      for (const radius of [6, 16]) {
        const patch = resources.find((marker) => marker.id === `patch-${radius}`);
        assert.equal(patch?.locationKind, "area", `R=${radius}`);
        assert.equal(patch?.radius, radius);
        assert.deepEqual(patch?.data["hostData"], { patchVersion: 1, mergeRadius: radius, count: 42 });
      }
      const exact = resources.find((marker) => marker.id === "res-1");
      assert.equal(exact?.locationKind, "exact");
      assert.equal(exact?.radius, undefined);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing, empty, and unsupported schema databases with typed errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-errors-"));
    try {
      await assert.rejects(
        () => readSessionVoxelSummary(join(dir, "missing.sqlite"), "missing"),
        (error: unknown) =>
          error instanceof VoxelMapReaderError &&
          error.status === 404 &&
          error.code === "voxel_map_not_found"
      );

      const emptyPath = join(dir, "empty.sqlite");
      await writeFile(emptyPath, "");
      await assert.rejects(
        () => readSessionVoxelSummary(emptyPath, "empty"),
        (error: unknown) =>
          error instanceof VoxelMapReaderError &&
          error.status === 422 &&
          error.code === "voxel_map_unsupported"
      );

      const wrongSchemaPath = join(dir, "wrong.sqlite");
      const db = new DatabaseSync(wrongSchemaPath);
      db.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
      db.close();
      await assert.rejects(
        () => readSessionVoxelSummary(wrongSchemaPath, "wrong"),
        (error: unknown) =>
          error instanceof VoxelMapReaderError &&
          error.status === 422 &&
          error.code === "voxel_map_unsupported"
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decodes v1, compact-v1, and legacy v2 payloads and handles in-bounds area places", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-legacy-"));
    const dbPath = join(dir, "legacy.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE spatial_sections (
          world_id TEXT NOT NULL,
          dimension TEXT NOT NULL,
          cx INTEGER NOT NULL,
          cz INTEGER NOT NULL,
          sy INTEGER NOT NULL,
          payload TEXT NOT NULL,
          observed_cells INTEGER NOT NULL
        );
        CREATE TABLE fact_containers (
          world_id TEXT NOT NULL,
          dim TEXT NOT NULL,
          x INTEGER NOT NULL,
          y INTEGER NOT NULL,
          z INTEGER NOT NULL,
          observed_at INTEGER NOT NULL,
          gone INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
        CREATE TABLE fact_places (
          world_id TEXT NOT NULL,
          dim TEXT NOT NULL,
          observed_at INTEGER NOT NULL,
          gone INTEGER NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const cells = new Uint8Array(512);
      const idx = cellIndex(2, 3, 4);
      writeCell(cells, 1, idx, 1);
      const cellsB64 = Buffer.from(cells).toString("base64");

      const v1Payload = JSON.stringify({
        v: 1,
        dim: "overworld",
        cx: 0,
        cz: 0,
        sy: 0,
        palette: ["minecraft:air", "minecraft:oak_log[axis=y]"],
        bits: 1,
        cells: cellsB64,
        revision: 1,
        evidence: [
          {
            i: idx,
            e: {
              revision: 1,
              freshness: "FRESH",
              validUntil: 9999,
              observation: {
                state: { name: "minecraft:oak_log", properties: { axis: "y" } },
                stateComplete: true,
                evidence: "seen",
                observedAt: 1000,
                source: "vision",
                sessionId: "s-legacy",
                sequence: 1,
              },
            },
          },
        ],
      });

      const legacyV2Payload = JSON.stringify({
        v: 2,
        dim: "overworld",
        cx: 1,
        cz: 0,
        sy: 0,
        palette: ["minecraft:air", "minecraft:stone"],
        bits: 1,
        cells: cellsB64,
        revision: 1,
        evidence: [
          {
            i: idx,
            e: {
              revision: 1,
              freshness: "STALE",
              staleReason: "expired",
              validUntil: 9999,
              observation: {
                state: "minecraft:stone",
                stateComplete: true,
                evidence: "contact",
                observedAt: 2000,
                source: "agent_action",
                sessionId: "s-legacy-v2",
                sequence: 2,
              },
            },
          },
        ],
      });

      const insertSection = db.prepare(
        "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      insertSection.run("w", "overworld", 0, 0, 0, v1Payload, 1);
      insertSection.run("w", "overworld", 1, 0, 0, legacyV2Payload, 1);

      db.prepare(
        "INSERT INTO fact_containers (world_id, dim, x, y, z, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(
        "w",
        "overworld",
        2,
        3,
        4,
        1500,
        0,
        JSON.stringify({ id: "c-ext", externalRef: "barrel-42", source: "vision" })
      );

      db.prepare(
        "INSERT INTO fact_places (world_id, dim, observed_at, gone, payload) VALUES (?, ?, ?, ?, ?)"
      ).run(
        "w",
        "overworld",
        1600,
        0,
        JSON.stringify({
          id: "p-area",
          label: "Village Plaza",
          kind: "landmark",
          location: { kind: "area", center: { x: 5, y: 4, z: 5 }, radius: 8 },
          source: "vision",
        })
      );
      db.close();

      const summary = await readSessionVoxelSummary(dbPath, "legacy.sqlite");
      assert.equal(summary.schemaVersion, 0);
      assert.equal(summary.scopes[0]?.sections, 2);

      const region = await readSessionVoxelRegion(dbPath, {
        worldId: "w",
        dimension: "overworld",
        bounds: { minX: 0, maxX: 31, minY: 0, maxY: 15, minZ: 0, maxZ: 15 },
      });
      assert.equal(region.cells.length, 2);
      assert.equal(region.cells[0]?.state, "minecraft:oak_log[axis=y]");
      assert.equal(region.cells[1]?.state, "minecraft:stone");
      assert.equal(region.cells[1]?.freshness, "STALE");
      assert.equal(region.markers.length, 2);
      const container = region.markers.find((m) => m.id === "c-ext");
      assert.equal(container?.label, "barrel-42");
      const areaPlace = region.markers.find((m) => m.id === "p-area");
      assert.equal(areaPlace?.locationKind, "area");
      assert.equal(areaPlace?.radius, 8);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces section capacity limits and rejects corrupt payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-corrupt-"));
    try {
      // 513 sections exceeds standard maxSections (512) and returns 413 voxel_map_capacity.
      const capPath = join(dir, "cap.sqlite");
      const capDb = new DatabaseSync(capPath);
      capDb.exec(`
        CREATE TABLE spatial_sections (
          world_id TEXT NOT NULL, dimension TEXT NOT NULL,
          cx INTEGER NOT NULL, cz INTEGER NOT NULL, sy INTEGER NOT NULL,
          payload TEXT NOT NULL, observed_cells INTEGER NOT NULL
        );
      `);
      const ins = capDb.prepare(
        "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      for (let cx = 0; cx < 513; cx += 1) {
        ins.run("w", "overworld", cx, 0, 0, "{}", 0);
      }
      capDb.close();
      await assert.rejects(
        () =>
          readSessionVoxelRegion(capPath, {
            worldId: "w",
            dimension: "overworld",
            bounds: { minX: 0, maxX: 513 * 16, minY: 0, maxY: 15, minZ: 0, maxZ: 15 },
            limitPreset: "standard",
          }),
        (error: unknown) =>
          error instanceof VoxelMapReaderError &&
          error.status === 413 &&
          error.code === "voxel_map_capacity"
      );

      // Table-driven malformed section payloads.
      const validPayload = JSON.parse(
        buildModernV2SectionPayload({
          dim: "overworld",
          cx: 0,
          cz: 0,
          sy: 0,
          entries: [{ lx: 0, ly: 0, lz: 0, state: "minecraft:stone", observedAt: 1 }],
        })
      ) as Record<string, unknown>;

      const corruptCases: readonly {
        readonly name: string;
        readonly payload: string;
        readonly expectedCode: string;
      }[] = [
        { name: "empty payload", payload: "", expectedCode: "read_failed" },
        { name: "invalid json", payload: "{bad", expectedCode: "read_failed" },
        { name: "unsupported version", payload: JSON.stringify({ ...validPayload, v: 99 }), expectedCode: "voxel_map_unsupported" },
        { name: "coordinate mismatch", payload: JSON.stringify({ ...validPayload, cx: 9 }), expectedCode: "read_failed" },
        { name: "bits mismatch", payload: JSON.stringify({ ...validPayload, bits: 4 }), expectedCode: "read_failed" },
        { name: "cells length mismatch", payload: JSON.stringify({ ...validPayload, cells: Buffer.alloc(10).toString("base64") }), expectedCode: "read_failed" },
        { name: "invalid base64", payload: JSON.stringify({ ...validPayload, cells: "!!!" }), expectedCode: "read_failed" },
        { name: "explored bitmap mismatch", payload: JSON.stringify({ ...validPayload, explored: Buffer.alloc(512).toString("base64") }), expectedCode: "read_failed" },
      ];

      for (const testCase of corruptCases) {
        const badPath = join(dir, `bad-${testCase.name.replace(/\s+/g, "-")}.sqlite`);
        const badDb = new DatabaseSync(badPath);
        badDb.exec(`
          CREATE TABLE spatial_sections (
            world_id TEXT NOT NULL, dimension TEXT NOT NULL,
            cx INTEGER NOT NULL, cz INTEGER NOT NULL, sy INTEGER NOT NULL,
            payload TEXT NOT NULL, observed_cells INTEGER NOT NULL
          );
        `);
        badDb
          .prepare(
            "INSERT INTO spatial_sections (world_id, dimension, cx, cz, sy, payload, observed_cells) VALUES (?, ?, ?, ?, ?, ?, ?)"
          )
          .run("w", "overworld", 0, 0, 0, testCase.payload, 1);
        badDb.close();

        await assert.rejects(
          () =>
            readSessionVoxelRegion(badPath, {
              worldId: "w",
              dimension: "overworld",
              bounds: { minX: 0, maxX: 15, minY: 0, maxY: 15, minZ: 0, maxZ: 15 },
            }),
          (error: unknown) =>
            error instanceof VoxelMapReaderError &&
            error.code === testCase.expectedCode,
          `case failed: ${testCase.name}`
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function prepareSession(harness: AppHarness): Promise<void> {
  const installed = await harness.app.lifecycle.install(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(installed.ok, true);
  const enabled = await harness.app.lifecycle.enable(PACKAGE_ID, {
    actorId: "test",
    source: "test",
  });
  assert.equal(enabled.ok, true);
  await harness.app.providers.create(
    {
      providerId: "openai",
      kind: "openai-compatible",
      baseUrl: "https://example.test/v1",
    },
    { apiKey: "sk-test" }
  );
  await harness.app.profiles.create(profileDraft() as AgentProfileDraft);
  const created = await postJson(harness.url, "/api/v1/sessions", {
    session: {
      sessionKey: "s1",
      profileId: "alpha",
      profileRevision: 1,
      packageId: PACKAGE_ID,
      connection: { seed: 1 },
      worldKey: "world-1",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 0 },
    },
  });
  assert.equal(created.status, 201);
}

describe("session voxel-map HTTP routes", { timeout: 30_000 }, () => {
  it("returns 404 when a Session has no spatial DB and serves summary/region when present", async () => {
    const harness = await startApp();
    try {
      await prepareSession(harness);

      const missingSession = await fetch(
        `${harness.url}/api/v1/sessions/unknown/voxel-map/summary`,
        { headers: AUTH }
      );
      assert.equal(missingSession.status, 404);
      assert.equal(errorCodeOf(await missingSession.json()), "session_not_found");

      const missingDb = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/summary`,
        { headers: AUTH }
      );
      assert.equal(missingDb.status, 404);
      assert.equal(errorCodeOf(await missingDb.json()), "voxel_map_not_found");

      const entry = harness.app.catalog.get(PACKAGE_ID)!;
      const dbPath = resolveSessionVoxelDbPath(
        harness.dataDir,
        entry.adapterId,
        "s1"
      );
      await mkdir(join(harness.dataDir, "adapters", entry.adapterId, "s1"), {
        recursive: true,
      });
      const db = createSampleSpatialDb(dbPath, false);
      db.close();

      const summaryRes = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/summary`,
        { headers: AUTH }
      );
      assert.equal(summaryRes.status, 200);
      const summary = (await summaryRes.json()) as {
        schemaVersion: number;
        scopes: {
          worldId: string;
          dimension: string;
          observedCells: number;
          markers?: { id: string; type: string; gone: boolean }[];
        }[];
      };
      assert.equal(summary.schemaVersion, 2);
      assert.equal(summary.scopes[0]?.worldId, "world-1");
      assert.equal(summary.scopes[0]?.observedCells, 3);
      assert.deepEqual(
        summary.scopes[0]?.markers?.map(({ id, type, gone }) => ({ id, type, gone })),
        [{ id: "plc-1", type: "place", gone: false }]
      );

      const regionRes = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/region?worldId=world-1&dimension=overworld&minX=0&maxX=15&minY=64&maxY=79&minZ=0&maxZ=15&limitPreset=standard`,
        { headers: AUTH }
      );
      assert.equal(regionRes.status, 200);
      const region = (await regionRes.json()) as {
        cells: { state: string }[];
        markers: { id: string }[];
        stats: { observedCells: number };
      };
      assert.equal(region.stats.observedCells, 3);
      assert.equal(region.cells.length, 3);
      assert.equal(region.markers.length, 3);

      const badBounds = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/region?worldId=world-1&dimension=overworld&minX=10&maxX=5&minY=64&maxY=79&minZ=0&maxZ=15`,
        { headers: AUTH }
      );
      assert.equal(badBounds.status, 400);
      assert.equal(errorCodeOf(await badBounds.json()), "invalid_input");

      const badPreset = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/region?worldId=world-1&dimension=overworld&minX=0&maxX=5&minY=64&maxY=79&minZ=0&maxZ=15&limitPreset=huge`,
        { headers: AUTH }
      );
      assert.equal(badPreset.status, 400);
      assert.equal(errorCodeOf(await badPreset.json()), "invalid_input");

      const missingWorldId = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/region?dimension=overworld&minX=0&maxX=5&minY=64&maxY=79&minZ=0&maxZ=15`,
        { headers: AUTH }
      );
      assert.equal(missingWorldId.status, 400);
      assert.equal(errorCodeOf(await missingWorldId.json()), "invalid_input");

      const nonIntegerMinX = await fetch(
        `${harness.url}/api/v1/sessions/s1/voxel-map/region?worldId=world-1&dimension=overworld&minX=1.5&maxX=5&minY=64&maxY=79&minZ=0&maxZ=15`,
        { headers: AUTH }
      );
      assert.equal(nonIntegerMinX.status, 400);
      assert.equal(errorCodeOf(await nonIntegerMinX.json()), "invalid_input");
    } finally {
      await stopApp(harness);
    }
  });
});

describe("session voxel-map workspace anchors", { timeout: 30_000 }, () => {
  it("attaches dimension-filtered workspace anchors to summary and bounded regions, and stays available without workspaces", async (t) => {
    const harness = await startApp({ providerFetch: MODEL_FETCH });
    t.after(() => stopApp(harness));
    await prepareSession(harness);
    await harness.app.profiles.setSecret("alpha", { apiKey: "sk-test" });

    const entry = harness.app.catalog.get(PACKAGE_ID)!;
    const dbPath = resolveSessionVoxelDbPath(
      harness.dataDir,
      entry.adapterId,
      "s1"
    );
    await mkdir(join(harness.dataDir, "adapters", entry.adapterId, "s1"), {
      recursive: true,
    });
    createSampleSpatialDb(dbPath, false).close();

    const { coreSessionId } = await harness.app.sessions.start("s1");
    assert.ok(coreSessionId);

    // Without workspace records the summary still reports active SQLite places
    // and omits the gone ones, with no anchor markers attached.
    const noWorkspace = await fetch(
      `${harness.url}/api/v1/sessions/s1/voxel-map/summary`,
      { headers: AUTH }
    );
    assert.equal(noWorkspace.status, 200);
    const noAnchorScopes = (await noWorkspace.json()) as {
      scopes: {
        markers?: { id: string; type: string; label: string; gone: boolean }[];
      }[];
    };
    assert.deepEqual(
      (noAnchorScopes.scopes[0]?.markers ?? []).map(({ id, type, gone }) => ({
        id,
        type,
        gone,
      })),
      [{ id: "plc-1", type: "place", gone: false }]
    );

    const store = createWorkingContextStore({
      persistence: createFileWorkingContextPersistence({
        dataDir: join(harness.dataDir, "sessions", "s1", "workspace"),
      }),
      clock: () => 1_700_000_500_000,
    });
    const project = await store.create({
      sessionId: coreSessionId,
      horizon: "project",
      goal: "Survey",
      anchors: [
        { label: "Camp", location: "2, 64, 3", note: "base camp" },
        { label: "Village", location: "4, 65, 5", space: "overworld" },
        { label: "Far camp", location: "500, 64, 500", space: "overworld" },
        { label: "Nether hub", location: "7, 70, 8", space: "the_nether" },
      ],
    });

    const summaryRes = await fetch(
      `${harness.url}/api/v1/sessions/s1/voxel-map/summary`,
      { headers: AUTH }
    );
    assert.equal(summaryRes.status, 200);
    const summary = (await summaryRes.json()) as {
      scopes: {
        dimension: string;
        markers?: {
          id: string;
          type: string;
          label: string;
          source: string;
          gone: boolean;
          data: Record<string, unknown>;
        }[];
      }[];
    };
    const scope = summary.scopes.find(
      (item) => item.dimension === "overworld"
    )!;
    // Active SQLite places and workspace anchors share the same marker list.
    assert.deepEqual(
      scope.markers?.map((marker) => marker.label).sort(),
      ["Camp", "Far camp", "Nether Gate", "Village"]
    );
    const place = scope.markers!.find((marker) => marker.id === "plc-1")!;
    assert.equal(place.type, "place");
    assert.equal(place.gone, false);
    assert.equal(place.label, "Nether Gate");
    assert.equal(
      scope.markers!.some((marker) => marker.id === "plc-far"),
      false
    );
    const anchorTypes = scope.markers!
      .filter((marker) => marker.id.startsWith("workspace:"))
      .map((marker) => marker.type);
    assert.deepEqual(anchorTypes.sort(), ["anchor", "anchor", "anchor"]);
    const camp = scope.markers!.find((marker) => marker.label === "Camp")!;
    assert.equal(camp.type, "anchor");
    assert.equal(camp.source, "workspace");
    assert.equal(
      camp.id,
      `workspace:${project.workspaceId}:${String(camp.data["anchorId"])}`
    );
    assert.equal(camp.data["workspaceId"], project.workspaceId);
    assert.equal(camp.data["horizon"], "project");
    assert.equal(camp.data["note"], "base camp");

    const regionRes = await fetch(
      `${harness.url}/api/v1/sessions/s1/voxel-map/region?worldId=world-1&dimension=overworld&minX=0&maxX=10&minY=64&maxY=79&minZ=0&maxZ=10&limitPreset=standard`,
      { headers: AUTH }
    );
    assert.equal(regionRes.status, 200);
    const region = (await regionRes.json()) as {
      markers: {
        type: string;
        label: string;
        pos: { x: number; y: number; z: number };
      }[];
    };
    const anchorMarkers = region.markers.filter(
      (marker) => marker.type === "anchor"
    );
    assert.deepEqual(
      anchorMarkers.map(({ label, pos }) => [label, pos]),
      [
        ["Camp", { x: 2, y: 64, z: 3 }],
        ["Village", { x: 4, y: 65, z: 5 }],
      ]
    );
    assert.equal(
      region.markers.filter((marker) => marker.type !== "anchor").length,
      3
    );
  });
});
