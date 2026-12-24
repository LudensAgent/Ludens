import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  EVALUATION_CAPABILITY,
  type AdapterEvaluationInput,
  type AdapterEvaluationReport,
  type AdapterEvaluationSpec,
  type GameAdapterHost,
  type GameAdapterModule,
} from "@ludensagent/composition/adapter-module";
import type { AdapterCatalog, CatalogAdapterPackage } from "@ludensagent/composition/packages";
import type { SessionStateRecord } from "@ludensagent/composition/session-state";
import { createEventHub } from "@ludensagent/control-plane/event-hub";
import { HttpError } from "@ludensagent/control-plane/http";
import {
  createSessionEvaluationManager,
  MAX_EVALUATION_HISTORY_POINTS,
  MAX_EVALUATION_UPLOAD_BYTES,
} from "@ludensagent/control-plane/session-evaluation";
import { createGridworldAdapterModule } from "@ludensagent/gridworld-adapter";
import {
  AUTH,
  deleteJson,
  errorCodeOf,
  postJson,
  profileDraft,
  providerDraft,
  startApp,
  stopApp,
} from "./app-harness.ts";

function makeReport(overrides: Partial<AdapterEvaluationReport> = {}): AdapterEvaluationReport {
  return {
    schemaVersion: 1,
    evaluatorId: "test.eval.v1",
    evaluatorName: "Test Evaluator",
    evaluatedAt: 1_700_000_001_000,
    gameTimeLabel: "2210.01.01",
    gameTimeNumeric: 10,
    sourceKind: "save_file",
    sourceRef: "autosave_2210.sav",
    provenance: "omniscient_save",
    overall: {
      score: 64.2,
      maxScore: 100,
      grade: "B",
      tier: "competent",
      label: "SPI",
      summary: "Balanced growth",
    },
    dimensions: [
      {
        id: "l1",
        label: "Execution Health",
        score: 90,
        maxScore: 100,
        metrics: [
          {
            id: "success_rate",
            label: "Success Rate",
            value: 90,
            formattedValue: "90%",
            status: "ok",
          },
        ],
      },
    ],
    diagnostics: [],
    ...overrides,
  };
}

function makeFakeCatalog(evaluation?: AdapterEvaluationSpec): AdapterCatalog {
  const mod = {
    capabilities: {
      supported: evaluation === undefined ? ["skill"] : ["skill", "evaluation"],
      unsupported: [],
    },
    ...(evaluation === undefined ? {} : { evaluation }),
  } as unknown as GameAdapterModule;
  const pkg = {
    packageId: "test.game",
    packageVersion: "1.0.0",
    slotKey: "test.game@1.0.0",
    adapterId: "test-adapter",
    gameId: "test",
    moduleId: "@test/adapter",
    runtimeVersion: "1.0.0",
    module: mod,
  } as unknown as CatalogAdapterPackage;

  return {
    get: (packageId: string) => (packageId === "test.game" ? pkg : undefined),
    list: () => [pkg],
    listVersions: () => [pkg],
    register: async () => pkg,
    unregister: () => true,
  } as unknown as AdapterCatalog;
}

function makeSessionState(sessionKey: string, coreSessionId = "ses-core-1"): SessionStateRecord {
  return {
    sessionKey,
    phase: "running",
    coreSessionId,
    profileId: "prof-1",
    profileRevision: 1,
    packageId: "test.game",
    adapterVersion: "1.0.0",
    worldKey: sessionKey,
    memoryPartition: { kind: "session", sessionKey },
    world: { worldKey: sessionKey, worldId: sessionKey, generation: "default" },
    createdAt: 100,
    updatedAt: 100,
    pausedIntervals: [],
    offlineIntervals: [],
    briefDelivered: true,
  };
}

test("SessionEvaluationManager evaluates, persists JSONL history, reads skill-metrics invocations, and broadcasts SSE", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-mgr-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const metricsDir = join(dataDir, "sessions", "alpha", "skill-metrics");
  await mkdir(metricsDir, { recursive: true });
  await writeFile(
    join(metricsDir, "invocations.jsonl"),
    [
      JSON.stringify({ skillId: "planet.queue_construction", kind: "base", status: "completed", summary: "built lab" }),
      JSON.stringify({ skillId: "planet.colonize", status: "rejected", errorCode: "no_colony_ship" }),
      "not-valid-json",
    ].join("\n") + "\n",
    "utf8"
  );

  const calls: AdapterEvaluationInput[] = [];
  let seq = 0;
  const spec: AdapterEvaluationSpec = {
    evaluatorId: "test.eval.v1",
    displayName: "Test Evaluator",
    supportedSources: ["save_file", "live_memory"],
    saveFileExtensions: [".sav"],
    evaluate: async (input) => {
      calls.push(input);
      seq += 1;
      return makeReport({
        evaluatedAt: 1_700_000_000_000 + seq * 1_000,
        gameTimeLabel: seq === 1 ? "2210.01.01" : "2215.01.01",
        gameTimeNumeric: seq === 1 ? 10 : 15,
        sourceKind: input.mode === "live_memory" ? "live_memory" : "save_file",
        sourceRef: input.uploadedSave?.filename ?? (input.mode === "live_memory" ? "live" : `save-${seq}.sav`),
        provenance: input.mode === "live_memory" ? "viewer_scoped" : "omniscient_save",
        overall: {
          score: 50 + seq * 10,
          maxScore: 100,
          grade: "B",
          label: "SPI",
        },
      });
    },
  };

  const hub = createEventHub();
  const fakeHost = {} as GameAdapterHost;
  const manager = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(spec),
    events: hub,
    service: {
      get: async (key) => (key === "alpha" ? makeSessionState("alpha") : null),
      spec: async (key) =>
        key === "alpha"
          ? ({ connection: { dir: "/saves" } } as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>)
          : null,
      adapterHost: (key) => (key === "alpha" ? fakeHost : undefined),
    },
    stores: {
      sessionStorage: {
        read: async () => [],
      } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
      journal: {
        get: async () => null,
      } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
    },
  });
  t.after(() => manager.close());

  // 1. Initial read returns empty supported view.
  const initial = await manager.read("alpha");
  assert.equal(initial.supported, true);
  assert.equal(initial.latest, null);
  assert.deepEqual(initial.history, []);
  assert.equal(initial.evaluator?.evaluatorId, "test.eval.v1");

  // 2. Manual evaluation receives parsed skill-metrics invocations, liveHost, and persists + publishes SSE.
  const first = await manager.evaluateNow("alpha", { mode: "live_memory" });
  assert.equal(first.latest?.overall.score, 60);
  assert.equal(first.latest?.provenance, "viewer_scoped");
  assert.equal(first.history.length, 1);
  assert.equal(calls[0]?.invocations.length, 2);
  assert.equal(calls[0]?.invocations[1]?.errorCode, "no_colony_ship");
  assert.equal(calls[0]?.liveHost, fakeHost);

  const sse = hub.history({ sessionKey: "alpha" });
  assert.equal(sse.length, 1);
  assert.equal(sse[0]?.type, "evaluation.updated");

  // 3. Uploaded save triggers save_file evaluation and appends second history point.
  const second = await manager.evaluateNow("alpha", {
    upload: { filename: "../custom.sav", bytes: new Uint8Array([1, 2, 3, 4]) },
  });
  assert.equal(second.latest?.sourceKind, "save_file");
  assert.equal(second.latest?.sourceRef, "custom.sav");
  assert.equal(second.history.length, 2);
  assert.equal(calls[1]?.uploadedSave?.filename, "custom.sav");

  // 4. Persisted read returns latest report + full history from disk.
  const persisted = await manager.read("alpha");
  assert.equal(persisted.latest?.overall.score, 70);
  assert.equal(persisted.history.length, 2);

  // 5. Validation errors: unsupported extension, empty upload, oversized upload, missing session.
  await assert.rejects(
    manager.evaluateNow("alpha", { upload: { filename: "bad.txt", bytes: new Uint8Array([1]) } }),
    (err: unknown) => err instanceof HttpError && err.status === 400 && err.code === "invalid_input"
  );
  await assert.rejects(
    manager.evaluateNow("alpha", { upload: { filename: "empty.sav", bytes: new Uint8Array([]) } }),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );
  await assert.rejects(
    manager.evaluateNow("alpha", {
      upload: { filename: "huge.sav", bytes: new Uint8Array(MAX_EVALUATION_UPLOAD_BYTES + 1) },
    }),
    (err: unknown) => err instanceof HttpError && err.status === 413
  );
  await assert.rejects(
    manager.read("missing"),
    (err: unknown) => err instanceof HttpError && err.status === 404
  );

  // 6. Clear wipes disk state cleanly.
  await manager.clear("alpha");
  const cleared = await manager.read("alpha");
  assert.equal(cleared.latest, null);
  assert.deepEqual(cleared.history, []);
});

test("SessionEvaluationManager hybrid watcher probes saves first, falls back to live_memory, and gates unsupported adapters", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-watch-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // Unsupported adapter returns supported=false and rejects evaluateNow with 422.
  const unsupportedMgr = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(undefined),
    service: {
      get: async () => makeSessionState("beta"),
      spec: async () => null,
      adapterHost: () => undefined,
    },
    stores: {
      sessionStorage: { read: async () => [] } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
      journal: { get: async () => null } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
    },
  });
  t.after(() => unsupportedMgr.close());
  assert.equal((await unsupportedMgr.read("beta")).supported, false);
  await assert.rejects(
    unsupportedMgr.evaluateNow("beta"),
    (err: unknown) => err instanceof HttpError && err.status === 422 && err.code === "not_supported"
  );

  // Hybrid watcher: starts with no save -> samples live_memory; then new save stamp appears -> samples save_file.
  let probeStamp: string | undefined;
  let now = 100_000;
  const observedModes: string[] = [];
  const hybridSpec: AdapterEvaluationSpec = {
    evaluatorId: "hybrid.v1",
    displayName: "Hybrid Eval",
    supportedSources: ["save_file", "live_memory"],
    probeLatestSave: async () =>
      probeStamp === undefined
        ? undefined
        : { sourceRef: `${probeStamp}.sav`, stamp: probeStamp },
    evaluate: async (input) => {
      observedModes.push(input.mode);
      return makeReport({
        evaluatedAt: now,
        gameTimeLabel: input.mode === "save_file" ? "2220.01.01" : "2218.06.01",
        gameTimeNumeric: input.mode === "save_file" ? 20 : 18.5,
        sourceKind: input.mode === "save_file" ? "save_file" : "live_memory",
        sourceRef: input.mode === "save_file" ? `${probeStamp ?? "save"}.sav` : "live",
        provenance: input.mode === "save_file" ? "omniscient_save" : "viewer_scoped",
        overall: {
          score: input.mode === "save_file" ? 78 : 71,
          maxScore: 100,
          label: "SPI",
        },
      });
    },
  };

  const hybridMgr = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(hybridSpec),
    clock: () => now,
    pollIntervalMs: 15,
    liveIntervalMs: 500,
    service: {
      get: async () => makeSessionState("gamma"),
      spec: async () => ({ connection: {} }) as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>,
      adapterHost: () => ({}) as GameAdapterHost,
    },
    stores: {
      sessionStorage: {
        read: async (fn: (session: unknown) => Promise<unknown>) =>
          fn({
            sessions: {
              listExecutions: async () => [
                { externalExecutionId: "ex-1", capability: "research.select_tech", status: "completed", startedAt: 1 },
                { externalExecutionId: "ex-2", startedAt: 2 },
              ],
            },
          }),
      } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
      journal: {
        get: async (id: string) =>
          id === "ex-1"
            ? { phase: "completed", capability: "research.select_tech", lastIssue: { code: "minor_warn" } }
            : Promise.reject(new Error("journal unavailable")),
      } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
    },
  });
  t.after(() => hybridMgr.close());

  hybridMgr.startWatching("gamma");
  await t.waitFor(() => assert.ok(observedModes.includes("live_memory")), { timeout: 1_500 });
  probeStamp = "autosave_2220";
  now += 50;
  await t.waitFor(() => assert.ok(observedModes.includes("save_file")), { timeout: 1_500 });
  hybridMgr.stopWatching("gamma");

  const finalView = await hybridMgr.read("gamma");
  assert.equal(finalView.latest?.sourceKind, "save_file");
  assert.equal(finalView.history.length, 2);
});

test("SessionEvaluationManager rejects invalid adapter reports and surfaces sanitized evaluator errors", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-err-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  let mode: "bad_report" | "throw" = "bad_report";
  const badSpec: AdapterEvaluationSpec = {
    evaluatorId: "bad.v1",
    displayName: "Bad Eval",
    supportedSources: ["live_memory"],
    evaluate: async () => {
      if (mode === "throw") {
        throw new Error("corrupt save header");
      }
      return { schemaVersion: 99 } as unknown as AdapterEvaluationReport;
    },
  };
  const mgr = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(badSpec),
    service: {
      get: async () => makeSessionState("delta"),
      spec: async () => null,
      adapterHost: () => undefined,
    },
    stores: {
      sessionStorage: {
        read: async () => Promise.reject(new Error("storage unavailable")),
      } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
      journal: { get: async () => null } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
    },
  });
  t.after(() => mgr.close());

  await assert.rejects(
    mgr.evaluateNow("delta"),
    (err: unknown) => err instanceof HttpError && err.status === 500 && err.code === "evaluation_invalid"
  );

  mode = "throw";
  await assert.rejects(
    mgr.evaluateNow("delta"),
    (err: unknown) => err instanceof HttpError && err.status === 422 && err.code === "evaluation_failed"
  );
});

test("SessionEvaluationManager handles dedup, upload serialization, history capping, corrupt files, and watcher resilience", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-edge-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  // Seed corrupt latest + history + non-existent catalog edge cases.
  const alphaDir = join(dataDir, "sessions", "alpha");
  await mkdir(join(alphaDir, "skill-metrics", "invocations.jsonl"), { recursive: true });
  await writeFile(join(alphaDir, "evaluation-latest.json"), "{broken", "utf8");
  const preseededLines = [
    "{corrupt-line",
    ...Array.from({ length: MAX_EVALUATION_HISTORY_POINTS }, (_, i) =>
      JSON.stringify({
        evaluatedAt: 1000 + i,
        gameTimeLabel: `2200.01.${String(i + 1)}`,
        gameTimeNumeric: i,
        sourceKind: "live_memory",
        sourceRef: "live",
        provenance: "viewer_scoped",
        score: 50,
        maxScore: 100,
        dimensionScores: { l1: 50 },
      })
    ),
  ];
  await writeFile(join(alphaDir, "evaluation-history.jsonl"), `${preseededLines.join("\n")}\n`, "utf8");

  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let evalCount = 0;
  let shouldProbeFail = true;
  let lastSeenSignal: AbortSignal | undefined;
  const order: string[] = [];
  const spec: AdapterEvaluationSpec = {
    evaluatorId: "edge.v1",
    displayName: "Edge Eval",
    supportedSources: ["save_file", "live_memory"],
    saveFileExtensions: [".sav"],
    probeLatestSave: async () => {
      if (shouldProbeFail) {
        shouldProbeFail = false;
        throw new Error("transient fs busy");
      }
      return undefined;
    },
    evaluate: async (input) => {
      lastSeenSignal = input.signal;
      evalCount += 1;
      if (evalCount === 1) {
        order.push("first-start");
        await gate;
        order.push("first-end");
      } else {
        order.push(input.uploadedSave ? `upload:${input.uploadedSave.filename}` : `run:${evalCount}`);
      }
      return makeReport({
        evaluatedAt: 2_000_000 + evalCount * 100,
        gameTimeLabel: input.uploadedSave ? "2250.01.01" : "2240.01.01",
        gameTimeNumeric: input.uploadedSave ? 50 : 40,
        sourceKind: input.uploadedSave ? "save_file" : "live_memory",
        sourceRef: input.uploadedSave?.filename ?? "live",
        provenance: input.uploadedSave ? "omniscient_save" : "viewer_scoped",
        overall: {
          score: input.uploadedSave ? 88 : 66,
          maxScore: 100,
          label: "SPI",
        },
      });
    },
  };

  // Catalog returns undefined for packageId "missing.pkg".
  const baseCatalog = makeFakeCatalog(spec);
  const catalog = {
    ...baseCatalog,
    get: (packageId: string) => (packageId === "test.game" ? baseCatalog.get(packageId) : undefined),
  } as AdapterCatalog;

  const manager = createSessionEvaluationManager({
    dataDir,
    catalog,
    pollIntervalMs: 15,
    liveIntervalMs: 50_000,
    service: {
      get: async (key) => {
        if (key === "alpha") {
          return { ...makeSessionState("alpha"), coreSessionId: undefined };
        }
        if (key === "unregistered") {
          return { ...makeSessionState("unregistered"), packageId: "missing.pkg" };
        }
        return null;
      },
      spec: async () => null,
      adapterHost: () => undefined,
    },
    stores: {
      sessionStorage: { read: async () => [] } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
      journal: { get: async () => null } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
    },
  });
  t.after(() => manager.close());

  // Missing catalog package degrades cleanly to supported=false.
  assert.equal((await manager.read("unregistered")).supported, false);

  // Corrupt latest JSON yields latest=null while valid history lines still load.
  const preRead = await manager.read("alpha");
  assert.equal(preRead.latest, null);
  assert.equal(preRead.history.length, MAX_EVALUATION_HISTORY_POINTS);

  // Blank filename rejected with 400.
  await assert.rejects(
    manager.evaluateNow("alpha", { upload: { filename: "   ", bytes: new Uint8Array([1]) } }),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );

  // Concurrent non-upload deduplicates; upload serializes after in-flight run.
  const p1 = manager.evaluateNow("alpha", { mode: "live_memory" });
  const p2 = manager.evaluateNow("alpha", { mode: "live_memory" });
  const p3 = manager.evaluateNow("alpha", {
    upload: { filename: "manual.sav", bytes: new Uint8Array([9, 8]) },
  });
  releaseFirst();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.latest?.overall.score, 66);
  assert.equal(r2.latest?.overall.score, 66);
  assert.equal(r3.latest?.overall.score, 88);
  assert.deepEqual(order, ["first-start", "first-end", "upload:manual.sav"]);
  // History capped at MAX_EVALUATION_HISTORY_POINTS after trimming.
  assert.equal(r3.history.length, MAX_EVALUATION_HISTORY_POINTS);

  // Identical consecutive point is deduplicated (does not change history length or duplicate tail).
  const dup = await manager.evaluateNow("alpha", {
    upload: { filename: "manual.sav", bytes: new Uint8Array([9, 8]) },
  });
  assert.equal(dup.history.length, MAX_EVALUATION_HISTORY_POINTS);

  // Watcher survives probe errors and is cleaned up cleanly on clear() + close().
  let observedSignal: AbortSignal | undefined;
  manager.stopWatching("never-watched");
  manager.startWatching("alpha");
  manager.startWatching("alpha");
  await new Promise((resolve) => setTimeout(resolve, 40));
  await manager.clear("alpha");
  await manager.clear("../bad");
  const sigResult = await manager.evaluateNow("alpha", { mode: "live_memory" });
  assert.equal(sigResult.supported, true);
  observedSignal = lastSeenSignal;
  assert.equal(observedSignal?.aborted, false);
  manager.startWatching("alpha");
  manager.close();
  assert.equal(observedSignal?.aborted, true, "close() must abort evaluation AbortSignal");
  manager.startWatching("alpha");
});

test("Control plane HTTP evaluation routes validate uploads, redact base64 from audit log, expose supportsEvaluation, and stay isolated from agent world", async (t) => {
  const baseGridworld = createGridworldAdapterModule();
  const evalSpec: AdapterEvaluationSpec = {
    evaluatorId: "gridworld.eval.v1",
    displayName: "Gridworld Score",
    supportedSources: ["save_file", "live_memory"],
    saveFileExtensions: [".sav"],
    evaluate: async (input) =>
      makeReport({
        evaluatorId: "gridworld.eval.v1",
        evaluatorName: "Gridworld Score",
        evaluatedAt: 1_700_000_123_000,
        gameTimeLabel: input.uploadedSave ? "2230.01.01" : "2205.01.01",
        gameTimeNumeric: input.uploadedSave ? 30 : 5,
        sourceKind: input.uploadedSave ? "save_file" : "live_memory",
        sourceRef: input.uploadedSave
          ? `${input.uploadedSave.filename}:${input.uploadedSave.bytes.byteLength}`
          : "live",
        provenance: input.uploadedSave ? "omniscient_save" : "viewer_scoped",
        overall: {
          score: input.uploadedSave ? 91.5 : 52.0,
          maxScore: 100,
          grade: input.uploadedSave ? "S" : "C",
          label: "GW-Score",
        },
        locales: {
          zh: {
            evaluatorName: "网格世界评分",
            overallLabel: "网格总分",
            metadataLabels: { mode: "模式" },
          },
        },
      }),
  };
  const evalModule: GameAdapterModule = {
    ...baseGridworld,
    capabilities: {
      ...baseGridworld.capabilities,
      supported: [...baseGridworld.capabilities.supported, EVALUATION_CAPABILITY],
    },
    evaluation: evalSpec,
  };

  const harness = await startApp({ modules: [evalModule] });
  t.after(() => stopApp(harness));

  const installed = await harness.app.lifecycle.install("ludens.gridworld", {
    actorId: "test",
    source: "test",
  });
  assert.equal(installed.ok, true);
  const enabled = await harness.app.lifecycle.enable("ludens.gridworld", {
    actorId: "test",
    source: "test",
  });
  assert.equal(enabled.ok, true);

  // Create provider, profile, and session.
  const provRes = await postJson(harness.url, "/api/v1/providers", {
    provider: providerDraft(),
    secret: { apiKey: "sk-test" },
  });
  assert.equal(provRes.status, 201);
  const profRes = await postJson(harness.url, "/api/v1/profiles", {
    profile: profileDraft(),
  });
  assert.equal(profRes.status, 201);
  const createRes = await postJson(harness.url, "/api/v1/sessions", {
    session: {
      sessionKey: "eval-sess",
      profileId: "alpha",
      profileRevision: 1,
      packageId: "ludens.gridworld",
      connection: { seed: 1 },
      worldKey: "world-eval",
      limits: {},
      grants: { allowedNamespaces: ["gridworld"] },
      driver: { idleHeartbeatSeconds: 0 },
    },
  });
  assert.equal(createRes.status, 201);
  const createdState = (await createRes.json()) as { supportsEvaluation?: boolean };
  assert.equal(createdState.supportsEvaluation, true);

  // Adapter catalog advertises supportsEvaluation=true.
  const adaptersRes = await fetch(`${harness.url}/api/v1/adapters`, { headers: AUTH });
  assert.equal(adaptersRes.status, 200);
  const adaptersBody = (await adaptersRes.json()) as { items: { packageId: string; supportsEvaluation?: boolean }[] };
  assert.equal(adaptersBody.items.find((a) => a.packageId === "ludens.gridworld")?.supportsEvaluation, true);

  // Initial GET /evaluation returns supported=true with empty latest/history.
  const getInitial = await fetch(`${harness.url}/api/v1/sessions/eval-sess/evaluation`, { headers: AUTH });
  assert.equal(getInitial.status, 200);
  const initialJson = (await getInitial.json()) as { supported: boolean; latest: unknown; history: unknown[] };
  assert.equal(initialJson.supported, true);
  assert.equal(initialJson.latest, null);
  assert.deepEqual(initialJson.history, []);

  // Validation cases for POST /evaluation/run.
  const badCases: readonly { readonly name: string; readonly body: unknown; readonly status: number; readonly code: string }[] = [
    { name: "invalid mode", body: { mode: "magic" }, status: 400, code: "invalid_input" },
    { name: "bad base64 characters", body: { upload: { filename: "a.sav", contentBase64: "not$base64!" } }, status: 400, code: "invalid_input" },
    { name: "misaligned base64 length", body: { upload: { filename: "a.sav", contentBase64: "ABC" } }, status: 400, code: "invalid_input" },
    { name: "wrong extension", body: { upload: { filename: "a.bin", contentBase64: "AQID" } }, status: 400, code: "invalid_input" },
  ];
  for (const tc of badCases) {
    const res = await postJson(harness.url, "/api/v1/sessions/eval-sess/evaluation/run", tc.body);
    assert.equal(res.status, tc.status, tc.name);
    assert.equal(errorCodeOf(await res.json()), tc.code, tc.name);
  }

  // Valid upload evaluation decodes base64, persists report, and redacts base64 from audit log.
  const secretSaveBytes = Buffer.from("SENSITIVE_SAVE_PAYLOAD_1234567890", "utf8");
  const contentBase64 = secretSaveBytes.toString("base64");
  const runRes = await postJson(harness.url, "/api/v1/sessions/eval-sess/evaluation/run", {
    mode: "save_file",
    upload: { filename: "empire_2230.sav", contentBase64 },
  });
  assert.equal(runRes.status, 200);
  const runBody = (await runRes.json()) as {
    latest: {
      overall: { score: number; grade: string };
      sourceRef: string;
      provenance: string;
      locales?: Record<string, { evaluatorName?: string; overallLabel?: string }>;
    };
    history: unknown[];
  };
  assert.equal(runBody.latest.overall.score, 91.5);
  assert.equal(runBody.latest.overall.grade, "S");
  assert.equal(runBody.latest.sourceRef, `empire_2230.sav:${secretSaveBytes.byteLength}`);
  assert.equal(runBody.latest.provenance, "omniscient_save");
  assert.equal(runBody.latest.locales?.["zh"]?.evaluatorName, "网格世界评分");
  assert.equal(runBody.latest.locales?.["zh"]?.overallLabel, "网格总分");
  assert.equal(runBody.history.length, 1);

  // Persisted report reloads locales intact on subsequent GET /evaluation.
  const getAfterRun = await fetch(`${harness.url}/api/v1/sessions/eval-sess/evaluation`, { headers: AUTH });
  assert.equal(getAfterRun.status, 200);
  const reloadedBody = (await getAfterRun.json()) as {
    latest: { locales?: Record<string, { overallLabel?: string }> } | null;
  };
  assert.equal(reloadedBody.latest?.locales?.["zh"]?.overallLabel, "网格总分");

  // Verify audit log recorded redacted metadata and did NOT leak contentBase64.
  const auditRes = await fetch(`${harness.url}/api/v1/audit`, { headers: AUTH });
  assert.equal(auditRes.status, 200);
  const auditApiText = await auditRes.text();
  assert.equal(auditApiText.includes(contentBase64), false, "base64 save payload must never appear in audit API");
  assert.equal(auditApiText.includes("empire_2230.sav"), true, "upload filename should be recorded in audit params");
  const auditRaw = await readFile(join(harness.dataDir, "deployment", "audit.jsonl"), "utf8");
  assert.equal(auditRaw.includes(contentBase64), false, "base64 save payload must never be written to audit.jsonl");
  assert.equal(auditRaw.includes("empire_2230.sav"), true, "upload filename should be recorded in audit.jsonl");

  // Also verify auto/live run without upload works and updates latest.
  const liveRunRes = await postJson(harness.url, "/api/v1/sessions/eval-sess/evaluation/run", {});
  assert.equal(liveRunRes.status, 200);
  const liveBody = (await liveRunRes.json()) as {
    latest: { sourceKind: string; overall: { score: number } };
    history: unknown[];
  };
  assert.equal(liveBody.latest.sourceKind, "live_memory");
  assert.equal(liveBody.latest.overall.score, 52.0);
  assert.equal(liveBody.history.length, 2);

  // Negative autonomy check: evaluation report does NOT leak into agent workspace or agenda.
  const workspaceRes = await fetch(`${harness.url}/api/v1/sessions/eval-sess/workspace`, { headers: AUTH });
  assert.equal(workspaceRes.status, 200);
  assert.equal((await workspaceRes.text()).includes("empire_2230"), false);

  // Deleting session wipes persisted evaluation files.
  const delRes = await deleteJson(harness.url, "/api/v1/sessions/eval-sess");
  assert.equal(delRes.status, 200);
  const afterDel = await fetch(`${harness.url}/api/v1/sessions/eval-sess/evaluation`, { headers: AUTH });
  assert.equal(afterDel.status, 404);
});

test("SessionEvaluationManager skips pre-session and already-evaluated saves on startup and falls back to live_memory on rejected saves", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-stale-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const sessionCreatedAt = 1_750_000_100_000;
  const savesDir = join(dataDir, "saves");
  await mkdir(savesDir, { recursive: true });

  const oldSavePath = join(savesDir, "autosave_2410.04.26.sav");
  const freshSavePath = join(savesDir, "autosave_2200.07.01.sav");
  const foreignSavePath = join(savesDir, "foreign_2410.sav");
  await writeFile(oldSavePath, "old-campaign");
  await writeFile(freshSavePath, "new-campaign");
  await writeFile(foreignSavePath, "foreign-campaign");
  await utimes(oldSavePath, new Date(sessionCreatedAt - 60_000), new Date(sessionCreatedAt - 60_000));
  await utimes(freshSavePath, new Date(sessionCreatedAt + 10_000), new Date(sessionCreatedAt + 10_000));
  await utimes(foreignSavePath, new Date(sessionCreatedAt + 5_000), new Date(sessionCreatedAt + 5_000));

  const emptyStores = {
    sessionStorage: { read: async () => [] } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["sessionStorage"],
    journal: { get: async () => null } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"]["journal"],
  };

  // Case 1: Pre-session save is skipped without invoking save_file; live_memory runs,
  // and a later post-session save is evaluated normally.
  let currentProbe: { sourceRef: string; stamp: string; path: string } = {
    sourceRef: "autosave_2410.04.26.sav",
    stamp: "old:12",
    path: oldSavePath,
  };
  let now = sessionCreatedAt + 15_000;
  const calls1: string[] = [];
  const spec1: AdapterEvaluationSpec = {
    evaluatorId: "stale.v1",
    displayName: "Stale Guard Eval",
    supportedSources: ["save_file", "live_memory"],
    probeLatestSave: async () => currentProbe,
    evaluate: async (input) => {
      calls1.push(`${input.mode}:${currentProbe.sourceRef}`);
      return makeReport({
        evaluatedAt: now,
        gameTimeLabel: input.mode === "save_file" ? "2200.07.01" : "2200.01.29",
        gameTimeNumeric: input.mode === "save_file" ? 0.5 : 0.1,
        sourceKind: input.mode === "save_file" ? "save_file" : "live_memory",
        sourceRef: input.mode === "save_file" ? currentProbe.sourceRef : "live:country:0",
        provenance: input.mode === "save_file" ? "omniscient_save" : "viewer_scoped",
        overall: { score: input.mode === "save_file" ? 68 : 61, maxScore: 100, label: "SPI" },
      });
    },
  };

  const mgr1 = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(spec1),
    clock: () => now,
    pollIntervalMs: 15,
    liveIntervalMs: 500,
    service: {
      get: async () => ({ ...makeSessionState("fresh"), createdAt: sessionCreatedAt }),
      spec: async () => ({ connection: {} }) as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>,
      adapterHost: () => ({}) as GameAdapterHost,
    },
    stores: emptyStores,
  });
  t.after(() => mgr1.close());

  mgr1.startWatching("fresh");
  await t.waitFor(() => assert.ok(calls1.includes("live_memory:autosave_2410.04.26.sav")), { timeout: 1_500 });
  assert.equal(
    calls1.some((entry) => entry.startsWith("save_file:")),
    false,
    "pre-session save must not trigger save_file evaluation"
  );

  // Post-session save arrives -> evaluated cleanly.
  currentProbe = {
    sourceRef: "autosave_2200.07.01.sav",
    stamp: "fresh:12",
    path: freshSavePath,
  };
  now += 2_000;
  await t.waitFor(() => assert.ok(calls1.includes("save_file:autosave_2200.07.01.sav")), { timeout: 1_500 });
  mgr1.stopWatching("fresh");

  // Append a later live_memory evaluation so history tail is live_memory, not save_file.
  now += 5_000;
  await mgr1.evaluateNow("fresh", { mode: "live_memory" });
  const beforeRestart = await mgr1.read("fresh");
  assert.deepEqual(
    beforeRestart.history.map((p) => `${p.sourceKind}:${p.sourceRef}`),
    [
      "live_memory:live:country:0",
      "save_file:autosave_2200.07.01.sav",
      "live_memory:live:country:0",
    ]
  );

  // Case 2: Restarting the manager with the same post-session save still on disk must not
  // re-evaluate that already-evaluated save out of order.
  const calls2: string[] = [];
  now += 10_000;
  const spec2: AdapterEvaluationSpec = {
    ...spec1,
    evaluate: async (input) => {
      calls2.push(input.mode);
      return makeReport({
        evaluatedAt: now,
        gameTimeLabel: input.mode === "save_file" ? "2200.07.01" : "2200.10.01",
        gameTimeNumeric: input.mode === "save_file" ? 0.5 : 0.8,
        sourceKind: input.mode === "save_file" ? "save_file" : "live_memory",
        sourceRef: input.mode === "save_file" ? currentProbe.sourceRef : "live:country:0",
        provenance: input.mode === "save_file" ? "omniscient_save" : "viewer_scoped",
        overall: { score: input.mode === "save_file" ? 68 : 63, maxScore: 100, label: "SPI" },
      });
    },
  };
  const mgr2 = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(spec2),
    clock: () => now,
    pollIntervalMs: 15,
    liveIntervalMs: 500,
    service: {
      get: async () => ({ ...makeSessionState("fresh"), createdAt: sessionCreatedAt }),
      spec: async () => ({ connection: {} }) as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>,
      adapterHost: () => ({}) as GameAdapterHost,
    },
    stores: emptyStores,
  });
  t.after(() => mgr2.close());

  mgr2.startWatching("fresh");
  await t.waitFor(() => assert.ok(calls2.includes("live_memory")), { timeout: 1_500 });
  mgr2.stopWatching("fresh");
  assert.equal(
    calls2.includes("save_file"),
    false,
    "already-evaluated save on restart must not be re-evaluated"
  );

  // Case 3: When a post-session save fails validation (e.g., campaign date mismatch),
  // pollSession suppresses repeat retries of the same stamp and falls through to live_memory.
  let probe3: { sourceRef: string; stamp: string; path: string } = {
    sourceRef: "foreign_2410.sav",
    stamp: "foreign:16",
    path: foreignSavePath,
  };
  let saveAttempts3 = 0;
  let liveAttempts3 = 0;
  let clock3 = sessionCreatedAt + 20_000;
  const spec3: AdapterEvaluationSpec = {
    evaluatorId: "fallback.v1",
    displayName: "Fallback Eval",
    supportedSources: ["save_file", "live_memory"],
    probeLatestSave: async () => probe3,
    evaluate: async (input) => {
      if (input.mode === "save_file") {
        saveAttempts3 += 1;
        if (probe3.sourceRef === "foreign_2410.sav") {
          throw new Error("Discovered save does not match live game date");
        }
      } else {
        liveAttempts3 += 1;
      }
      return makeReport({
        evaluatedAt: clock3,
        gameTimeLabel: input.mode === "save_file" ? "2200.07.01" : "2200.02.01",
        gameTimeNumeric: input.mode === "save_file" ? 0.5 : 0.1,
        sourceKind: input.mode === "save_file" ? "save_file" : "live_memory",
        sourceRef: input.mode === "save_file" ? probe3.sourceRef : "live:country:0",
        provenance: input.mode === "save_file" ? "omniscient_save" : "viewer_scoped",
        overall: { score: input.mode === "save_file" ? 72 : 60, maxScore: 100, label: "SPI" },
      });
    },
  };
  const mgr3 = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(spec3),
    clock: () => clock3,
    pollIntervalMs: 15,
    liveIntervalMs: 500,
    service: {
      get: async () => ({ ...makeSessionState("mismatch"), createdAt: sessionCreatedAt }),
      spec: async () => ({ connection: {} }) as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>,
      adapterHost: () => ({}) as GameAdapterHost,
    },
    stores: emptyStores,
  });
  t.after(() => mgr3.close());

  mgr3.startWatching("mismatch");
  await t.waitFor(() => assert.ok(liveAttempts3 >= 1), { timeout: 1_500 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(saveAttempts3, 1, "rejected save stamp must not spin on every poll");

  // Once a genuinely new save stamp arrives (even if probe.path vanished between probe and stat),
  // save_file runs again and succeeds.
  probe3 = {
    sourceRef: "autosave_2200.07.01.sav",
    stamp: "valid:12",
    path: join(savesDir, "vanished_2200.07.01.sav"),
  };
  clock3 += 5_000;
  await t.waitFor(() => assert.equal(saveAttempts3, 2), { timeout: 1_500 });
  mgr3.stopWatching("mismatch");

  const mismatchView = await mgr3.read("mismatch");
  assert.deepEqual(
    mismatchView.history.map((p) => `${p.sourceKind}:${p.sourceRef}`),
    ["live_memory:live:country:0", "save_file:autosave_2200.07.01.sav"]
  );
});

test("readSessionInvocations deduplicates reconciled skill-metrics records by id (last-write-wins)", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-eval-dedup-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const metricsDir = join(dataDir, "sessions", "dedup", "skill-metrics");
  await mkdir(metricsDir, { recursive: true });
  await writeFile(
    join(metricsDir, "invocations.jsonl"),
    [
      JSON.stringify({ id: "exec_1:call:root/steps[0]", skillId: "gov.pick", kind: "base", status: "completed", summary: "ok" }),
      JSON.stringify({ id: "exec_1:call:root/steps[1]", skillId: "clock.advance", kind: "base", status: "unknown", summary: "pending" }),
      JSON.stringify({ id: "exec_1:call:root/steps[0]", skillId: "gov.pick", kind: "base", status: "completed", summary: "ok" }),
      JSON.stringify({ id: "exec_1:call:root/steps[1]", skillId: "clock.advance", kind: "base", status: "completed", summary: "done" }),
      JSON.stringify({ skillId: "legacy.unkeyed", kind: "base", status: "completed" }),
    ].join("\n") + "\n",
    "utf8"
  );

  let seenInvocations: readonly { skillId: string; status: string; summary?: string }[] = [];
  const spec: AdapterEvaluationSpec = {
    evaluatorId: "test.eval.v1",
    displayName: "Test Eval",
    supportedSources: ["live_memory"],
    async evaluate(input) {
      seenInvocations = input.invocations;
      return makeReport({
        evaluatedAt: 1000,
        gameTimeLabel: "T1",
        gameTimeNumeric: 1,
        sourceKind: "live_memory",
        sourceRef: "live",
        provenance: "viewer_scoped",
        overall: { score: 80, maxScore: 100, label: "Score" },
      });
    },
  };
  const mgr = createSessionEvaluationManager({
    dataDir,
    catalog: makeFakeCatalog(spec),
    service: {
      get: async () => makeSessionState("dedup"),
      spec: async () => ({ connection: {} }) as Awaited<ReturnType<Parameters<typeof createSessionEvaluationManager>[0]["service"]["spec"]>>,
      adapterHost: () => ({}) as GameAdapterHost,
    },
    stores: {
      sessionStorage: { read: async () => [] },
      journal: { get: async () => null },
    } as unknown as Parameters<typeof createSessionEvaluationManager>[0]["stores"],
  });
  t.after(() => mgr.close());

  await mgr.evaluateNow("dedup", { mode: "live_memory" });
  assert.deepEqual(
    seenInvocations.map((row) => `${row.skillId}:${row.status}:${row.summary ?? ""}`),
    [
      "gov.pick:completed:ok",
      "clock.advance:completed:done",
      "legacy.unkeyed:completed:",
    ]
  );
});
