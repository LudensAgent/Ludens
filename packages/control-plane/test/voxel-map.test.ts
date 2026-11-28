import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import type { AgentProfileDraft } from "@ludens/composition/profiles";
import {
  readSessionVoxelRegion,
  readSessionVoxelSummary,
  resolveSessionVoxelDbPath,
  VoxelMapReaderError,
} from "@ludens/control-plane/voxel-map-reader";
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
        scopes: { worldId: string; dimension: string; observedCells: number }[];
      };
      assert.equal(summary.schemaVersion, 2);
      assert.equal(summary.scopes[0]?.worldId, "world-1");
      assert.equal(summary.scopes[0]?.observedCells, 3);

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
