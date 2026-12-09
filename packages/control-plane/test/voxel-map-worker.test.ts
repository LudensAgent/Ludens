import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { execFile } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { promisify } from "node:util";

import type { AdapterCatalog } from "@ludensagent/composition/packages";
import type { SessionDriver } from "@ludensagent/composition/driver";
import type { SessionService } from "@ludensagent/composition/session-service";
import { readPersistedSkillAuthorJobs } from "@ludensagent/composition/skill-author-store";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import { createSessionRoutes } from "@ludensagent/control-plane/session-routes";
import {
  readSessionVoxelRegion,
  readSessionVoxelSummary,
  VoxelMapReaderError,
} from "@ludensagent/control-plane/voxel-map-reader";

it("shares a worker across concurrent voxel reads and preserves reader errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = await mkdtemp(join(tmpdir(), "ludens-voxel-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "spatial.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE spatial_sections (
      world_id TEXT, dimension TEXT, cx INTEGER, cz INTEGER, sy INTEGER,
      payload TEXT, observed_cells INTEGER
    );
  `);
  db.close();

  let workers = 0;
  const hook = createHook({
    init(_id, type) {
      if (type === "WORKER") workers += 1;
    },
  }).enable();
  t.after(() => hook.disable());
  const query = {
    worldId: "world",
    dimension: "overworld",
    bounds: { minX: 0, maxX: 15, minY: 0, maxY: 15, minZ: 0, maxZ: 15 },
  };
  const [summary, region] = await Promise.all([
    readSessionVoxelSummary(dbPath, "spatial.sqlite"),
    readSessionVoxelRegion(dbPath, query),
    assert.rejects(readSessionVoxelSummary(join(dir, "missing.sqlite"), "missing.sqlite"), {
      name: "VoxelMapReaderError",
      status: 404,
      code: "voxel_map_not_found",
      message: "this session has no spatial voxel map database yet",
    }),
    assert.rejects(readSessionVoxelRegion(dbPath, { ...query, worldId: "" }), (error) => {
      assert.ok(error instanceof VoxelMapReaderError);
      assert.equal(error.status, 400);
      assert.equal(error.code, "invalid_input");
      assert.equal(error.message, "worldId must be a non-empty string");
      return true;
    }),
  ]);
  assert.equal(workers, 1);
  assert.equal(summary.fileName, "spatial.sqlite");
  assert.deepEqual(summary.scopes, []);
  assert.equal(region.stats.observedCells, 0);
  assert.deepEqual(region.cells, []);

  t.mock.timers.tick(10_000);
  await readSessionVoxelSummary(dbPath, "spatial.sqlite");
  assert.equal(workers, 2, "a request after the idle deadline starts a new worker");

  const getterBackedQuery = {
    ...query,
    get bounds() { return { ...query.bounds, toJSON() { return query.bounds; } }; },
  };
  assert.deepEqual(await readSessionVoxelRegion(dbPath, getterBackedQuery), region);
});

it("finishes an active voxel read and exits with the idle worker", async () => {
  const run = promisify(execFile);
  const { stdout } = await run(process.execPath, ["--input-type=module", "-e", `
    import { readSessionVoxelSummary } from "@ludensagent/control-plane/voxel-map-reader";
    const missing = new URL(
      "./missing-voxel-" + process.pid + ".sqlite", import.meta.url
    );
    import { fileURLToPath } from "node:url";
    try {
      await readSessionVoxelSummary(fileURLToPath(missing), "spatial.sqlite");
    } catch (error) {
      console.log(error.code);
    }
  `], { timeout: 5_000 });
  assert.equal(stdout.trim(), "voxel_map_not_found");
});

it("reuses unchanged skill views and invalidates them on file, query, and job changes", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-skill-view-cache-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionDir = join(dataDir, "sessions", "s1");
  const metricsDir = join(sessionDir, "skill-metrics");
  const coreDir = join(dataDir, "sessions", "core1");
  await Promise.all([mkdir(metricsDir, { recursive: true }), mkdir(coreDir, { recursive: true })]);

  const invocations = join(metricsDir, "invocations.jsonl");
  const invocation = (id: string, runId: string) => JSON.stringify({
    id, runId, atMs: 1000, coreSessionId: "core1", namespace: "gw",
    skillId: "move.step", version: "1.0.0", kind: "base", source: "execute", status: "completed",
  }) + "\n";
  await writeFile(invocations, invocation("one", "run1"));
  const transcript = join(coreDir, "transcript.jsonl");
  const transcriptEntry = {
    message: {
      id: "msg", role: "assistant", createdAt: 1000,
      toolCalls: [{ id: "call", name: "skill__manage", arguments: { op: "publish" } }],
    },
  };
  await writeFile(transcript, JSON.stringify(transcriptEntry));
  const jobs = join(sessionDir, "skill-author-jobs.json");
  const job = {
    jobId: "job", sessionId: "core1", mode: "derive", intent: "derive a skill",
    targetSkills: [], status: "running", stage: "authoring",
    createdAt: 1, updatedAt: 1, modelCalls: 1, toolCalls: 0,
  };
  await writeFile(jobs, JSON.stringify([job]));

  let transcriptReads = 0;
  let liveStage: string | undefined;
  const routes = createSessionRoutes({
    dataDir,
    service: {
      async get() { return { coreSessionId: "core1" }; },
      async spec() { return { debug: { skillMetrics: true } }; },
      async skillAuthorJobs(sessionKey: string) {
        const records = await readPersistedSkillAuthorJobs(dataDir, sessionKey);
        const stage = liveStage;
        return stage === undefined ? records : records.map((record) => ({ ...record, stage }));
      },
    } as unknown as SessionService,
    stores: {
      dataDir,
      sessionStorage: {
        async read(project: (stores: unknown) => unknown) {
          return project({
            sessions: { async listRuns() { return []; }, async listTurns() { return []; } },
            transcript: {
              async read() {
                transcriptReads += 1;
                const content = await readFile(transcript, "utf8").catch(() => "");
                return content === "" ? [] : [JSON.parse(content)];
              },
            },
          });
        },
      },
    } as unknown as DeploymentStores,
    driver: {} as SessionDriver,
    catalog: {} as AdapterCatalog,
  });
  const get = async (view: string, search = "") => {
    const path = `/api/v1/sessions/:sessionKey/${view}`;
    const route = routes.find((route) => route.method === "GET" && route.path === path);
    assert.ok(route);
    const url = new URL(`http://localhost${path.replace(":sessionKey", "s1")}${search}`);
    const response = await route.handler({
      url, pathname: url.pathname, method: "GET", params: { sessionKey: "s1" },
      headers: {}, rawBody: "", body: undefined, requestId: "request", actor: "operator",
    });
    assert.equal(response.status, 200);
    return response.body;
  };

  const metric = await get("skill-metrics");
  assert.strictEqual(await get("skill-metrics"), metric);
  const otherRun = await get("skill-metrics", "?runId=run2");
  assert.notDeepEqual(otherRun, metric);
  assert.strictEqual(await get("skill-metrics", "?runId=run2"), otherRun);
  await appendFile(invocations, invocation("two", "run2"));
  assert.notDeepEqual(await get("skill-metrics", "?runId=run2"), otherRun);
  await rm(invocations);
  assert.notDeepEqual(await get("skill-metrics"), metric);

  const activity = await get("skill-activity");
  assert.deepEqual(await get("skill-activity"), activity);
  assert.equal(transcriptReads, 1);
  await writeFile(jobs, JSON.stringify([{ ...job, stage: "validating" }]));
  assert.notDeepEqual(await get("skill-activity"), activity);
  assert.equal(transcriptReads, 2);
  liveStage = "publishing";
  assert.equal((await get("skill-activity") as { authorJobs: { stage: string }[] }).authorJobs[0]?.stage, "publishing");
  assert.equal(transcriptReads, 3);
  await utimes(transcript, 1, 1);
  await get("skill-activity");
  assert.equal(transcriptReads, 4);
  await rm(transcript);
  assert.deepEqual((await get("skill-activity") as { manageCalls: unknown }).manageCalls, []);
  assert.equal(transcriptReads, 5);
});
