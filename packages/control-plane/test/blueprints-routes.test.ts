import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { createDirectorySpatialBlueprintStore } from "@ludens/composition/blueprint-directory-store";
import { createFileBlueprintDesignJobStore } from "@ludens/composition/cognition";
import type { SessionStateRecord } from "@ludens/composition/session-state";
import type { SessionBlueprintDetailView, SessionBlueprintsListView } from "@ludens/control-plane/api-types";
import { readSessionBlueprintDetail, readSessionBlueprintsList } from "@ludens/control-plane/blueprint-reader";
import {
  DEFAULT_GENERIC_BLUEPRINT_CODEC,
  type BlueprintDesignJobRecord,
  type BlueprintFormatCodec,
  type SpatialBlueprintProgress,
  type SpatialBlueprintRecord,
} from "@ludens/core/extensions";
import { createGridworldAdapterModule } from "@ludens/gridworld-adapter";
import { AUTH, errorCodeOf, startApp, stopApp } from "./app-harness.ts";

const session = {
  sessionKey: "session-a",
  profileId: "observer",
  memoryPartition: { kind: "world", profileId: "observer", worldKey: "world-a" },
} as const;

const stoppedSession: SessionStateRecord = {
  ...session, phase: "stopped", profileRevision: 1, packageId: "ludens.gridworld",
  worldKey: "world-a", world: { worldKey: "world-a", worldId: "world-a", generation: "v1" },
  createdAt: 1, updatedAt: 2, pausedIntervals: [], offlineIntervals: [], briefDelivered: false,
};
const listPath = "/api/v1/sessions/session-a/blueprints";

const first = { x: -2, y: 4, z: 7 };
const last = { x: -1, y: 5, z: 8 };
const bounds = { min: first, max: last };
const cells = [
  { ...first, expect: "panel", properties: { axis: "y", level: 2, attached: true } },
  { x: -1, y: 4, z: 7, expect: "panel" },
  { x: -2, y: 5, z: 8, expect: "brace" },
  { ...last, expect: "empty" },
];
const route = {
  phases: [
    { phaseId: "base", title: "Base", cells: [first, { x: -1, y: 4, z: 7 }] },
    {
      phaseId: "top", title: "Top", goal: "Keep the opening clear",
      dependsOn: ["base"], cells: [{ x: -2, y: 5, z: 8 }, last],
      suggestedVantage: { x: 0, y: 5, z: 8 }, note: "Upper level",
    },
  ],
  prerequisites: ["Surveyed site"], warnings: ["Limited access"], designedBy: "designer",
};

const arch = {
  blueprintId: "arch 50%", revision: 3, title: "North arch", note: "Keep the opening",
  status: "in_progress", statusReason: "Work started", updatedAt: 40,
  bounds, cells, solidCount: 3, emptyCount: 1, countsByExpect: { panel: 2, brace: 1, empty: 1 }, route,
} satisfies SpatialBlueprintRecord;

async function snapshotTree(root: string) {
  const entries = await readdir(root, { withFileTypes: true, recursive: true });
  return Object.fromEntries(await Promise.all(entries.map(async (entry) => {
    const path = join(entry.parentPath, entry.name);
    const { mtimeNs } = await stat(path, { bigint: true });
    const contents = entry.isFile() ? await readFile(path) : null;
    return [relative(root, path), { mtimeNs, contents }] as const;
  })));
}

it("reads an empty world partition without creating cognitive storage", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-blueprint-reader-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  assert.deepEqual(await readSessionBlueprintsList({ dataDir, ...session }), {
    sessionKey: "session-a",
    profileId: "observer",
    partition: "world-a",
    blueprints: [],
    designJobs: [],
  });
  assert.deepEqual(await readdir(dataDir), []);
});

it("sorts legacy blueprints in the shared partition and summarizes unreconciled cells", async (t) => {
  const harness = await startApp();
  t.after(() => stopApp(harness));
  const { dataDir } = harness;
  const input = { ...session, dataDir, memoryPartition: { kind: "shared", profileId: "observer" } } as const;
  await harness.app.states.create({ ...stoppedSession, memoryPartition: input.memoryPartition });
  const cognitiveDir = join(dataDir, "profiles", "observer", "cognitive", "shared");
  await mkdir(cognitiveDir, { recursive: true });
  const records = [
    { blueprintId: "gone", status: "abandoned", updatedAt: 100 },
    { blueprintId: "done", status: "completed", updatedAt: 90 },
    { blueprintId: "hold", status: "paused", updatedAt: 80 },
    { blueprintId: "old", status: "planned", updatedAt: 50 },
    { blueprintId: "beta", status: "planned", updatedAt: 60 },
    { blueprintId: "alpha", updatedAt: 60, route },
    { blueprintId: "working", status: "in_progress", updatedAt: 1 },
  ].map((record) => ({ title: "Arch", revision: 2, cells, ...record }));
  await writeFile(join(cognitiveDir, "spatial-blueprints.json"), JSON.stringify({ records }));
  const list = await readSessionBlueprintsList(input);
  assert.equal(list.partition, "shared");
  assert.deepEqual(list.blueprints.map((item) => item.blueprintId), [
    "working", "alpha", "beta", "old", "hold", "done", "gone",
  ]);
  assert.deepEqual(list.blueprints[1], {
    blueprintId: "alpha", revision: 2, title: "Arch", status: "planned", updatedAt: 60,
    bounds, totalCells: 4, solidCount: 3, emptyCount: 1,
    countsByExpect: { panel: 2, brace: 1, empty: 1 }, hasRoute: true, phaseCount: 2,
    designedBy: "designer", currentPhaseId: "base",
    matchedCells: 0, missingCells: 0, misplacedCells: 0, unobservedCells: 4,
  });
  assert.deepEqual((await readSessionBlueprintsList({ ...session, dataDir })).blueprints, []);
  const detail = await readSessionBlueprintDetail({ ...input, blueprintId: "alpha" });
  assert.deepEqual(detail.blueprint, { ...list.blueprints[1], cells, route });
  for (const [suffix, expected] of [["", list], ["/alpha", detail]] as const) {
    const response = await fetch(harness.url + listPath + suffix, { headers: AUTH });
    assert.equal(response.status, 200, suffix);
    assert.deepEqual(await response.json(), expected, suffix);
  }
  assert.deepEqual(await readdir(cognitiveDir), ["spatial-blueprints.json"]);
});

it("serves an empty Session and enforces authentication and Session/package lookup on both routes", async (t) => {
  const harness = await startApp();
  t.after(() => stopApp(harness));
  await harness.app.states.create(stoppedSession);
  await harness.app.states.create({ ...stoppedSession, sessionKey: "orphan", packageId: "removed" });
  await harness.app.states.create({
    ...stoppedSession, sessionKey: "bad-profile", profileId: "..",
    memoryPartition: { kind: "shared", profileId: ".." },
  });
  await harness.app.states.create({
    ...stoppedSession, sessionKey: "bad-partition", worldKey: "../other",
    world: { ...stoppedSession.world, worldKey: "../other" },
    memoryPartition: { ...session.memoryPartition, worldKey: "../other" },
  });

  const list = await fetch(harness.url + listPath, { headers: AUTH });
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), {
    sessionKey: "session-a", profileId: "observer", partition: "world-a", blueprints: [], designJobs: [],
  });
  for (const [key, suffix, headers, status, code] of [
    ["session-a", "", {}, 401, "unauthorized"],
    ["session-a", "/missing", {}, 401, "unauthorized"],
    ["unknown", "", AUTH, 404, "session_not_found"],
    ["unknown", "/missing", AUTH, 404, "session_not_found"],
    ["orphan", "", AUTH, 404, "package_not_found"],
    ["orphan", "/missing", AUTH, 404, "package_not_found"],
    ["bad-profile", "", AUTH, 400, "invalid_input"],
    ["bad-partition", "/missing", AUTH, 400, "invalid_input"],
    ["session-a", "/missing", AUTH, 404, "blueprint_not_found"],
    ["session-a", "/..%2Fprivate", AUTH, 400, "invalid_input"],
    ["session-a", "/..%5Cprivate", AUTH, 400, "invalid_input"],
    ["session-a", "/%00", AUTH, 400, "invalid_input"],
  ] as const) {
    const path = `/api/v1/sessions/${key}/blueprints${suffix}`;
    const response = await fetch(harness.url + path, { headers });
    assert.equal(response.status, status, path);
    assert.equal(errorCodeOf(await response.json()), code, path);
  }
});

it("requires the resolved cognitive directory to be strictly inside profiles", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-blueprint-reader-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const profilesDir = join(dataDir, "profiles");
  const cognitiveDir = join(profilesDir, "observer", "cognitive");
  const outside = join(dataDir, "profiles-sibling");
  await mkdir(cognitiveDir, { recursive: true });
  await mkdir(outside);
  for (const [worldKey, target] of [["sibling", outside], ["root", profilesDir]]) {
    await symlink(target, join(cognitiveDir, worldKey), "junction");
    await assert.rejects(readSessionBlueprintsList({
      ...session, dataDir, memoryPartition: { ...session.memoryPartition, worldKey },
    }), { name: "BlueprintReaderError", status: 400, code: "invalid_input" }, worldKey);
  }
});

it("rejects unsafe profile, partition and blueprint path segments at the reader", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-blueprint-reader-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const input = { ...session, dataDir };
  const invalid = { name: "BlueprintReaderError", status: 400, code: "invalid_input" };
  for (const segment of ["", ".", "..", "a/b", "a\\b", "a\0b", "../../../../outside"]) {
    const label = JSON.stringify(segment);
    await assert.rejects(readSessionBlueprintDetail({ ...input, blueprintId: segment }), invalid, "blueprintId " + label);
    await assert.rejects(readSessionBlueprintsList({
      ...input, profileId: segment, memoryPartition: { kind: "shared", profileId: segment },
    }), invalid, "profileId " + label);
    await assert.rejects(readSessionBlueprintsList({
      ...input, memoryPartition: { ...session.memoryPartition, worldKey: segment },
    }), invalid, "partition " + label);
  }
});

it("reads adapter geometry, design jobs and reconciliation checkpoints over HTTP without writing files", async (t) => {
  const codec: BlueprintFormatCodec = {
    formatId: "test.gzip.v1", fileExtension: "gz",
    encode: (value) => gzipSync(DEFAULT_GENERIC_BLUEPRINT_CODEC.encode(value)),
    decode: (bytes) => DEFAULT_GENERIC_BLUEPRINT_CODEC.decode(gunzipSync(bytes)),
  };
  const harness = await startApp({ modules: [{
    ...createGridworldAdapterModule(),
    blueprintDesign: { domainId: "test", representation: "cells", designPrompt: "Test cells", codec },
  }] });
  t.after(() => stopApp(harness));
  await harness.app.states.create(stoppedSession);
  const cognitiveDir = join(harness.dataDir, "profiles", "observer", "cognitive", "world-a");
  const store = createDirectorySpatialBlueprintStore(join(cognitiveDir, "blueprints"), { codec });
  const progress = {
    blueprintId: arch.blueprintId, revision: 3, status: "in_progress", currentPhaseId: "top",
    lastReconciledAt: 41, updatedAt: 42,
    totalCells: 4, matchedCells: 2, missingCells: 1, misplacedCells: 1, unobservedCells: 0,
    phases: [
      { phaseId: "base", title: "Base", status: "completed", total: 2, matched: 2, missing: 0, misplaced: 0, unobserved: 0 },
      { phaseId: "top", title: "Top", status: "pending", total: 2, matched: 0, missing: 1, misplaced: 1, unobserved: 0 },
    ],
    observedCellStatuses: { "-2,4,7": "matched", "-1,4,7": "matched", "-2,5,8": "missing", "-1,5,8": "misplaced" },
    materialProgress: { panel: { total: 2, matched: 2, remaining: 0 }, brace: { total: 1, matched: 0, remaining: 1 } },
  } as const satisfies SpatialBlueprintProgress;
  await store.save({ ...arch, progress: { ...progress, statusReason: "Work started" } });
  await store.save({ ...arch, blueprintId: "later", status: "planned", updatedAt: 100 });
  const jobs = createFileBlueprintDesignJobStore(join(cognitiveDir, "blueprint-design-jobs.json"));
  const running = {
    jobId: "running", blueprintId: "later", intent: "Design the roof", siteBounds: bounds,
    status: "running", stage: "generating", attemptsUsed: 1, startedAt: 40, updatedAt: 45,
  } as const;
  const failed = {
    ...running, jobId: "failed", status: "failed", stage: "finished", updatedAt: 43, endedAt: 43,
    errorCode: "invalid_design", errorMessage: "No support", errors: ["No support"], warnings: ["Check opening"],
  } as const;
  const done = {
    ...running, jobId: "done", blueprintId: arch.blueprintId, status: "completed", stage: "finished",
    updatedAt: 42, endedAt: 42, blueprintRevision: 3,
  } as const;
  await Promise.all([done, failed, running].map((job) => jobs.save(job)));
  const url = harness.url + listPath;
  const detailUrl = url + "/" + encodeURIComponent(arch.blueprintId);
  const before = await snapshotTree(harness.dataDir);
  const listResponse = await fetch(url, { headers: AUTH });
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json() as SessionBlueprintsListView;
  assert.deepEqual(list.blueprints.map((item) => item.blueprintId), [arch.blueprintId, "later"]);
  assert.deepEqual(list.designJobs, [running, failed, done]);
  const summary = {
    blueprintId: arch.blueprintId, revision: 3, title: "North arch", note: "Keep the opening",
    status: "in_progress", statusReason: "Work started", bounds, updatedAt: 40,
    totalCells: 4, solidCount: 3, emptyCount: 1, countsByExpect: { panel: 2, brace: 1, empty: 1 },
    hasRoute: true, phaseCount: 2, currentPhaseId: "top", designedBy: "designer",
    matchedCells: 2, missingCells: 1, misplacedCells: 1, unobservedCells: 0,
  };
  assert.deepEqual(list.blueprints[0], summary);
  const detailResponse = await fetch(detailUrl, { headers: AUTH });
  assert.equal(detailResponse.status, 200);
  assert.deepEqual(await detailResponse.json(), {
    sessionKey: "session-a", profileId: "observer", partition: "world-a",
    blueprint: { ...summary, cells, route, progress },
  });
  assert.deepEqual(await snapshotTree(harness.dataDir), before);

  const revised = {
    blueprintId: arch.blueprintId, revision: 4, status: "planned", updatedAt: 60,
    totalCells: 4, matchedCells: 1, missingCells: 0, misplacedCells: 0, unobservedCells: 3,
    phases: [
      { phaseId: "base", title: "Base", status: "blocked_unobserved", total: 2, matched: 1, missing: 0, misplaced: 0, unobserved: 1 },
      { phaseId: "top", title: "Top", status: "blocked_unobserved", total: 2, matched: 0, missing: 0, misplaced: 0, unobserved: 2 },
    ],
  } as const satisfies SpatialBlueprintProgress;
  await store.save({ ...arch, revision: 4, status: "planned", updatedAt: 60, progress: revised });
  const finished: BlueprintDesignJobRecord = { ...running, status: "completed", stage: "finished", endedAt: 60, updatedAt: 60 };
  await jobs.save(finished);
  const afterUpdate = await snapshotTree(harness.dataDir);
  const updated = await (await fetch(detailUrl, { headers: AUTH })).json() as SessionBlueprintDetailView;
  assert.equal(updated.blueprint.revision, 4);
  assert.deepEqual(updated.blueprint.progress, {
    ...revised, phases: [
      { ...revised.phases[0], status: "in_progress" }, { ...revised.phases[1], status: "pending" },
    ],
  });
  const latest = await (await fetch(url, { headers: AUTH })).json() as SessionBlueprintsListView;
  assert.deepEqual(latest.designJobs[0], finished);
  assert.deepEqual(latest.blueprints.map((item) => item.blueprintId), ["later", arch.blueprintId]);
  assert.equal(latest.blueprints[1]?.currentPhaseId, "base");
  assert.deepEqual(await snapshotTree(harness.dataDir), afterUpdate);
});

it("reads generic geometry without a design codec and reports corrupt storage through both routes", async (t) => {
  const harness = await startApp();
  t.after(() => stopApp(harness));
  await harness.app.states.create(stoppedSession);
  const input = { ...session, dataDir: harness.dataDir, blueprintId: arch.blueprintId };
  const cognitiveDir = join(harness.dataDir, "profiles", "observer", "cognitive", "world-a");
  const blueprintsDir = join(cognitiveDir, "blueprints");
  const store = createDirectorySpatialBlueprintStore(blueprintsDir);
  const { route: _route, ...geometry } = arch;
  const progress = {
    blueprintId: arch.blueprintId, revision: 3, status: "paused", totalCells: 4,
    matchedCells: 1, missingCells: 2, misplacedCells: 0, unobservedCells: 1, updatedAt: 45,
  } as const;
  await store.save({ ...geometry, progress });
  const url = harness.url + listPath;
  const detailUrl = url + "/" + encodeURIComponent(arch.blueprintId);
  const detailResponse = await fetch(detailUrl, { headers: AUTH });
  assert.equal(detailResponse.status, 200);
  const { blueprint } = await detailResponse.json() as SessionBlueprintDetailView;
  assert.deepEqual(blueprint.cells, cells);
  assert.equal(blueprint.hasRoute, false);
  assert.equal(blueprint.phaseCount, 0);
  assert.equal(blueprint.currentPhaseId, undefined);
  assert.deepEqual(blueprint.progress, progress);

  const readFailed = { name: "BlueprintReaderError", status: 500, code: "read_failed" };
  for (const [failure, message] of [
    [new Error("cannot decode /private/operator/geometry\ninvalid header"), "cannot decode [path] invalid header"],
    [{ privatePath: "/private/operator/geometry" }, "failed to read blueprint data"],
  ] as const) {
    await assert.rejects(readSessionBlueprintDetail({
      ...input,
      codec: { ...DEFAULT_GENERIC_BLUEPRINT_CODEC, decode() { throw failure; } },
    }), { ...readFailed, message });
  }
  await writeFile(join(cognitiveDir, "blueprint-design-jobs.json"), "{");
  await assert.rejects(readSessionBlueprintsList(input), readFailed);
  assert.equal((await fetch(detailUrl, { headers: AUTH })).status, 200, "detail reads its blueprint independently of jobs");
  await writeFile(join(cognitiveDir, "blueprint-design-jobs.json"), '{"jobs":[]}');
  const progressPath = join(blueprintsDir, arch.blueprintId, "progress.json");
  await writeFile(progressPath, JSON.stringify({ ...progress, phases: null }));
  await assert.rejects(readSessionBlueprintDetail(input), readFailed);
  await writeFile(join(blueprintsDir, arch.blueprintId, "meta.json"), "{}");
  const before = await snapshotTree(harness.dataDir);
  for (const endpoint of [url, detailUrl]) {
    const response = await fetch(endpoint, { headers: AUTH });
    assert.equal(response.status, 500, endpoint);
    assert.deepEqual((await response.json() as { error: unknown }).error, {
      code: "read_failed", message: "corrupt blueprint meta.json for arch 50%",
    });
  }
  assert.deepEqual(await snapshotTree(harness.dataDir), before);
});
