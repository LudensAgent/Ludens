import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  BLUEPRINT_TOOL_NAMES,
  DEFAULT_DESIGN_ATTEMPT_TIMEOUT_MS,
  DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE,
  DEFAULT_DESIGN_SUBAGENT_TIMEOUT_MS,
  DEFAULT_DESIGN_THINKING_GUIDANCE,
  DEFAULT_GENERIC_BLUEPRINT_CODEC,
  DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS,
  MAX_DESIGN_SUBAGENT_ATTEMPTS,
  MAX_LARGE_BLUEPRINT_CELLS,
  MAX_REPAIR_DRAFT_CHARS,
  auditBlueprintIntegrity,
  augmentDesignWithObservedSubgrade,
  createBlueprintDesignSubagent,
  createBlueprintDesignTool,
  createBlueprintTools,
  createInMemoryBlueprintDesignJobStore,
  createInMemorySpatialBlueprintStore,
  formatActiveBlueprintsTail,
  formatBlueprintDesignJobsTail,
  parseBlueprintDesignJobRecord,
  parseSpatialBlueprintRecord,
  type BlueprintDesignDomainSpec,
  type BlueprintDesignJobRecord,
  type BlueprintDesignToolOptions,
  type SpatialBlueprintObservedCell,
  type SpatialBlueprintRecord,
} from "@ludensagent/core/extensions";
import { createOpenAiCompatibleProvider, type ModelProvider } from "@ludensagent/core/providers";
import { ProviderError, validateModelRequest, type ModelRequest, type ModelResponse } from "@ludensagent/core/protocol";
import type { RegisteredTool } from "@ludensagent/core/tools";
import { createFetch, jsonResponse } from "../helpers.ts";

function makeContext(sessionId = "ses_design") {
  const controller = new AbortController();
  return {
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "tc_1",
    signal: controller.signal,
  };
}

const panelRequest = {
  blueprintId: "panel",
  intent: "Design one panel",
  siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
};
const panelDesign = JSON.stringify({
  title: "Panel",
  cells: [[0, 0, 0, "panel", "assembly"]],
  route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function makeDesigner(options: BlueprintDesignToolOptions) {
  const completed = deferred<{ job: BlueprintDesignJobRecord; blueprint?: SpatialBlueprintRecord }>();
  const handle = createBlueprintDesignSubagent({
    ...options,
    onJobCompleted(job, blueprint) {
      completed.resolve({ job, blueprint });
      options.onJobCompleted?.(job, blueprint);
    },
  });
  return { ...handle, completed: completed.promise };
}

async function startDesign(tool: RegisteredTool, args: Record<string, unknown>, context = makeContext()) {
  const result = await tool.handler(args, context);
  assert.equal(result.status, "completed", result.content);
  const launch = JSON.parse(result.content) as Record<string, unknown>;
  assert.equal(launch.accepted, true);
  assert.equal(launch.designed, false);
  assert.equal(launch.blueprintId, args.blueprintId);
  assert.equal(launch.status, "running");
  assert.equal(launch.stage, "reading_site");
  assert.ok(typeof launch.jobId === "string" && launch.jobId.length > 0);
  return launch.jobId;
}

function fakeModel(responses: readonly (string | Omit<ModelResponse, "metadata">)[]): {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  let index = 0;
  const provider: ModelProvider = {
    id: "fake-architect",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      validateModelRequest(request);
      const response = responses[Math.min(index, responses.length - 1)] ?? "";
      index += 1;
      return {
        ...(typeof response === "string" ? { content: response, finishReason: "stop" as const } : response),
        metadata: { providerId: "fake-architect", model: request.model },
      };
    },
  };
  return { provider, requests };
}

test("exposes all operations and inputs within the prefix budget", () => {
  const store = createInMemorySpatialBlueprintStore();
  const tool = createBlueprintDesignTool({
    store, model: fakeModel([]).provider, modelName: "test",
  });
  const properties = tool.parameters.properties as Record<string, { enum?: string[]; description?: string }>;
  assert.deepEqual(properties.operation?.enum, ["design", "status", "list_jobs", "cancel"]);
  assert.deepEqual(Object.keys(properties).sort(), [
    "operation", "jobId", "blueprintId", "intent", "siteBounds", "availableMaterials",
    "constraints", "actorPosition",
  ].sort());
  assert.match(tool.description, /quick background spatial layout helper/i);
  assert.match(tool.description, /for any multi-cell layout/);
  assert.doesNotMatch(tool.description, /small or large/i);
  for (const [name, description] of [
    ["intent", "Brief goal and functional scale of the layout (for cultivated plots or production facilities, size to target yield rather than starter input/seed stock; substrate can be populated gradually)."],
    ["siteBounds", "Integer world bounds (volume <=32768) with 1–2 cell margin, observed pit depth, and headroom; prefer well-observed open, low-relief terrain over heavily occluded areas."],
    ["availableMaterials", "Optional list of currently available material/tool labels to guide palette selection."],
    ["constraints", "Optional hard environmental, material, or layout constraints (avoid capping reusable plot or facility size to current starter input/seed stock)."],
  ] as const) {
    assert.equal(properties[name]?.description, description, name);
  }
  assert.match(tool.description, /while you keep playing/i);
  assert.equal(tool.timeoutMs, 30_000);
  assert.equal(DEFAULT_DESIGN_SUBAGENT_TIMEOUT_MS, 600_000);
  assert.equal(DEFAULT_DESIGN_ATTEMPT_TIMEOUT_MS, 300_000);
  assert.equal(DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS, 65_536);
  assert.equal(MAX_DESIGN_SUBAGENT_ATTEMPTS, 4);
  assert.equal(MAX_REPAIR_DRAFT_CHARS, 32_000);
  assert.match(tool.description, /16384 cells/);
  assert.match(tool.description, /blueprint__plan/);
  assert.match(tool.description, /auto-notifies on completion or failure/i);
  const chars = JSON.stringify(tool).length;
  // Four serialized descriptions add 656 characters and the shorter tool summary saves 15.
  assert.ok(chars <= 1800 + 656 - 15, `tool definition is ${chars} characters`);

  const [planWithoutDefine] = createBlueprintTools({ store, allowManualDefine: false });
  assert.match(
    planWithoutDefine!.description,
    /^Step-by-step execution helper for spatial plans from blueprint__design\./
  );
  assert.match(planWithoutDefine!.description, /next_batch.*reachable support\/vantage/);
});

test("design saves the resolved space and retains it when the resolver is unknown", async () => {
  const store = createInMemorySpatialBlueprintStore();
  for (const [liveSpace, expectedSpace] of [["  room-a ", "room-a"], ["unknown", "room-a"], ["room-b", "room-b"]]) {
    const designer = makeDesigner({
      store, model: fakeModel([panelDesign]).provider, modelName: "test",
      resolveSpaceId: async () => liveSpace,
    });
    try {
      await startDesign(designer.tool, panelRequest);
      const { blueprint } = await designer.completed;
      assert.equal(blueprint?.spaceId, expectedSpace, liveSpace);
      assert.equal((await store.get("panel"))?.spaceId, expectedSpace, liveSpace);
    } finally {
      await designer.dispose();
    }
  }
});

test("invalid or unauthorized requests never start a background job", async () => {
  const jobStore = createInMemoryBlueprintDesignJobStore();
  const { provider, requests } = fakeModel([panelDesign]);
  const options = { store: createInMemorySpatialBlueprintStore(), jobStore, model: provider, modelName: "test", sessionId: "ses_design" };
  const tool = createBlueprintDesignTool(options);
  const { min, max } = panelRequest.siteBounds;
  for (const [label, invalid] of [
    ["missing id", { blueprintId: undefined }],
    ["blank intent", { intent: " " }],
    ["missing bounds", { siteBounds: null }],
    ["missing minimum", { siteBounds: { max } }],
    ["fractional coordinate", { siteBounds: { min, max: { ...max, x: 1.1 } } }],
    ["reversed bounds", { siteBounds: { min, max: { ...max, z: -1 } } }],
    ["oversize site", { siteBounds: { min, max: { ...max, z: 32_768 } } }],
    ["materials as text", { availableMaterials: "panel" }],
    ["too many constraints", { constraints: Array(17).fill("constraint") }],
    ["absent position components", { actorPosition: {} }],
    ["position as text", { actorPosition: "here" }],
    ["unsupported operation", { operation: "stop" }],
    ["blank cancel target", { operation: "cancel", jobId: "" }],
  ] as const) {
    const result = await tool.handler({ ...panelRequest, ...invalid }, makeContext());
    assert.equal(result.metadata?.errorCode, "invalid_arguments", label);
  }
  const aborted = await tool.handler(panelRequest, { ...makeContext(), signal: AbortSignal.abort() });
  assert.equal(aborted.status, "cancelled");
  const denied = await tool.handler(panelRequest, makeContext("other"));
  assert.equal(denied.metadata?.errorCode, "blueprint_access_denied");
  const tooSmall = createBlueprintDesignTool({ ...options, maxResponseBytes: 10 });
  assert.equal((await tooSmall.handler(panelRequest, makeContext())).metadata?.errorCode, "response_budget_exceeded");
  for (const lookup of [{ operation: "status" }, { operation: "cancel", blueprintId: "missing" }]) {
    const missing = await tool.handler(lookup, makeContext());
    assert.equal(missing.metadata?.errorCode, "not_found", JSON.stringify(lookup));
  }
  assert.equal((await jobStore.list()).length, 0);
  assert.equal(requests.length, 0);
});

test("the architect continues observing and saves its blueprint after the caller's turn aborts", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const jobStore = createInMemoryBlueprintDesignJobStore();
  const turn = new AbortController();
  const site = deferred<readonly SpatialBlueprintObservedCell[]>();
  let siteSignal: AbortSignal | undefined;
  const designer = makeDesigner({
    store, jobStore, modelName: "test",
    readObservedRegion: (_bounds, signal) => {
      siteSignal = signal;
      return site.promise;
    },
    model: {
      id: "observing-architect",
      async generate(request, signal) {
        assert.equal(signal, siteSignal);
        assert.equal(signal?.aborted, false);
        return { content: panelDesign, finishReason: "stop", metadata: { providerId: "test", model: request.model } };
      },
    },
  });
  const jobId = await startDesign(designer.tool, panelRequest, { ...makeContext(), signal: turn.signal });
  turn.abort();
  assert.equal(designer.readActiveCount(), 1);
  assert.ok(siteSignal && !siteSignal.aborted);
  const initial = await jobStore.get(jobId);
  assert.equal(initial?.stage, "reading_site");
  assert.equal(initial?.attemptsUsed, 0);
  assert.equal(initial?.startedAt, initial?.updatedAt);
  assert.equal(await store.get("panel"), null);
  site.resolve([]);
  const { job, blueprint } = await designer.completed;
  assert.equal(job.status, "completed");
  assert.equal(job.stage, "finished");
  assert.equal(job.blueprintRevision, 1);
  assert.equal(blueprint?.title, "Panel");
  assert.deepEqual(await store.get("panel"), blueprint);
  assert.deepEqual(await jobStore.get(jobId), job);
  const status = await designer.tool.handler({ operation: "status", jobId }, makeContext());
  assert.equal(JSON.parse(status.content).job.status, "completed");
  const cancel = await designer.tool.handler({ operation: "cancel", jobId }, makeContext());
  assert.equal(JSON.parse(cancel.content).cancelled, false);
  assert.equal(JSON.parse(cancel.content).job.status, "completed");
  assert.equal(designer.readActiveCount(), 0);
});

test("a failed launch can be retried and observers cannot block or undo its durable updates", async () => {
  const jobs = createInMemoryBlueprintDesignJobStore();
  const store = createInMemorySpatialBlueprintStore();
  const { provider, requests } = fakeModel([panelDesign]);
  const stages: string[] = [];
  const observer = deferred<void>();
  let failAdmission = true;
  const { tool, completed } = makeDesigner({
    store, model: provider, modelName: "test",
    jobStore: {
      ...jobs,
      async save(record) {
        if (failAdmission) {
          failAdmission = false;
          throw new Error("initial write failed");
        }
        await jobs.save(parseBlueprintDesignJobRecord(record));
      },
    },
    async onJobChanged(records) {
      stages.push(records[0]!.stage);
      await observer.promise;
      throw new Error("observer rejected");
    },
  });
  const failed = await tool.handler(panelRequest, makeContext());
  assert.equal(failed.status, "failed");
  assert.match(failed.content, /initial write failed/);
  assert.equal((await jobs.list()).length, 0);
  assert.equal(requests.length, 0);
  const id = await startDesign(tool, panelRequest);
  const { job } = await completed;
  observer.resolve();
  assert.equal(job.status, "completed");
  assert.deepEqual(stages, ["reading_site", "generating", "validating", "persisting", "finished"]);
  assert.deepEqual(await jobs.get(id), job);
  const byBlueprint = await tool.handler({ operation: "status", blueprintId: "panel" }, makeContext());
  assert.equal(JSON.parse(byBlueprint.content).job.blueprintRevision, 1);
});

test("unavailable observer snapshots preserve the saved blueprint and its completion notice", async () => {
  const jobs = createInMemoryBlueprintDesignJobStore();
  const blueprints = createInMemorySpatialBlueprintStore();
  let jobJustSaved = false;
  let blueprintSaved = false;
  let snapshotNotifications = 0;
  const designer = makeDesigner({
    store: {
      ...blueprints,
      async save(record) { await blueprints.save(record); blueprintSaved = true; },
      async list() {
        if (blueprintSaved) throw new Error("blueprint snapshot unavailable");
        return blueprints.list();
      },
    },
    jobStore: {
      ...jobs,
      async save(record) { await jobs.save(record); jobJustSaved = true; },
      async list() {
        if (!jobJustSaved) return jobs.list();
        jobJustSaved = false;
        throw new Error("job snapshot unavailable");
      },
    },
    model: fakeModel([panelDesign]).provider, modelName: "test",
    onChanged: () => { snapshotNotifications++; },
    onJobChanged: () => { snapshotNotifications++; },
  });
  const id = await startDesign(designer.tool, panelRequest);
  const { job, blueprint } = await designer.completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.deepEqual(await jobs.get(id), job);
  assert.deepEqual(await blueprints.get("panel"), blueprint);
  assert.equal(snapshotNotifications, 0);
});

test("cancel waits for a durable cancellation and only affects its selected job", async (t) => {
  for (const selector of ["jobId", "blueprintId", "only live job"]) {
    await t.test(selector, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const jobStore = createInMemoryBlueprintDesignJobStore();
      const generated = deferred<ModelResponse>();
      const entered = deferred<AbortSignal | undefined>();
      const notifications: BlueprintDesignJobRecord[] = [];
      const designer = makeDesigner({
        store, jobStore, modelName: "test",
        model: {
          id: "stalled",
          generate(_request, signal) { entered.resolve(signal); return generated.promise; },
        },
        onJobCompleted(job) {
          notifications.push(job);
          throw new Error("observer failed");
        },
      });
      const jobId = await startDesign(designer.tool, panelRequest);
      const signal = await entered.promise;
      const cancel = (target: Record<string, string>) =>
        designer.tool.handler({ operation: "cancel", ...target }, makeContext());
      const unknown = await cancel({ jobId: "unknown" });
      assert.equal(unknown.metadata?.errorCode, "not_found");
      assert.equal(signal?.aborted, false);
      const result = await cancel(selector === "jobId" ? { jobId } : selector === "blueprintId" ? { blueprintId: "panel" } : {});
      assert.equal(result.status, "completed", result.content);
      const payload = JSON.parse(result.content);
      assert.equal(payload.cancelled, true);
      assert.equal(payload.job.jobId, jobId);
      assert.equal(payload.job.status, "cancelled");
      assert.equal(payload.job.errorCode, "cancelled");
      assert.equal(payload.job.errorMessage, "Blueprint design job cancelled by agent");
      assert.equal(signal?.aborted, true);
      const { job, blueprint } = await designer.completed;
      assert.deepEqual(await jobStore.get(jobId), job);
      assert.equal(job.status, "cancelled");
      assert.equal(blueprint, undefined);
      assert.equal(JSON.parse((await cancel({ jobId })).content).cancelled, false);
      assert.equal((await cancel({})).metadata?.errorCode, "not_found");
      generated.resolve({ content: panelDesign, finishReason: "stop", metadata: { providerId: "test", model: "test" } });
      await designer.dispose();
      assert.deepEqual(notifications, [job]);
      assert.equal(await store.get("panel"), null);
    });
  }
});

test("a stalled model times out or disconnects on shutdown even if it ignores its signal", async (t) => {
  for (const [operation, expectedStatus, errorCode] of [
    ["timeout", "failed", "design_timeout"],
    ["dispose", "disconnected", "runtime_disconnected"],
  ] as const) {
    await t.test(operation, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const jobStore = createInMemoryBlueprintDesignJobStore();
      const entered = deferred<AbortSignal | undefined>();
      const stalled = deferred<ModelResponse>();
      const notifications: BlueprintDesignJobRecord[] = [];
      const designer = makeDesigner({
        store, jobStore, modelName: "test", maxDurationMs: operation === "timeout" ? 1 : undefined,
        model: {
          id: "stalled",
          generate(_request, signal) { entered.resolve(signal); return stalled.promise; },
        },
        onJobCompleted: (job) => notifications.push(job),
      });
      const jobId = await startDesign(designer.tool, panelRequest);
      const signal = await entered.promise;
      if (operation === "timeout") {
        const { job, blueprint } = await designer.completed;
        assert.match(job.errorMessage ?? "", /100ms/);
        assert.equal(blueprint, undefined);
      } else {
        await designer.dispose();
        const closed = await designer.tool.handler(panelRequest, makeContext());
        assert.equal(closed.metadata?.errorCode, "unavailable");
      }
      assert.equal(signal?.aborted, true);
      const persisted = await jobStore.get(jobId);
      assert.equal(persisted?.status, expectedStatus);
      assert.equal(persisted.errorCode, errorCode);
      assert.equal(persisted.stage, "generating");
      assert.equal(persisted.disconnected, operation === "dispose");
      stalled.resolve({ content: panelDesign, finishReason: "stop", metadata: { providerId: "test", model: "test" } });
      await designer.dispose();
      assert.equal(designer.readActiveCount(), 0);
      assert.deepEqual(notifications, operation === "dispose" ? [] : [persisted]);
      assert.equal(await store.get("panel"), null);
    });
  }
});

test("worker deadlines default for non-finite values and clamp oversized durations", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [maxDurationMs, expectedTimeoutMs] of [
    [NaN, 600_000],
    [Infinity, 600_000],
    [-Infinity, 600_000],
    [2_147_483_648, 2_147_483_647],
  ] as const) {
    const entered = deferred<AbortSignal | undefined>();
    const designer = makeDesigner({
      store: createInMemorySpatialBlueprintStore(), modelName: "test", maxDurationMs,
      model: {
        id: "stalled",
        generate(_request, signal) { entered.resolve(signal); return new Promise<ModelResponse>(() => {}); },
      },
    });
    try {
      await startDesign(designer.tool, panelRequest);
      const signal = await entered.promise;
      t.mock.timers.tick(expectedTimeoutMs - 1);
      assert.equal(signal?.aborted, false, String(maxDurationMs));
      t.mock.timers.tick(1);
      assert.equal(signal?.aborted, true, String(maxDurationMs));
      const { job } = await designer.completed;
      assert.equal(job.errorCode, "design_timeout");
      assert.equal(job.errorMessage, `Blueprint design exceeded its ${expectedTimeoutMs}ms timeout`);
    } finally {
      await designer.dispose();
    }
  }
});

test("shutdown drains in-flight admission and its terminal write without starting generation", async () => {
  const jobs = createInMemoryBlueprintDesignJobStore();
  const writingInitial = deferred<void>();
  const releaseInitial = deferred<void>();
  const writingTerminal = deferred<void>();
  const releaseTerminal = deferred<void>();
  const { requests, provider } = fakeModel([panelDesign]);
  const notifications: BlueprintDesignJobRecord[] = [];
  const designer = createBlueprintDesignSubagent({
    store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
    jobStore: {
      ...jobs,
      async save(record) {
        if (record.stage === "reading_site" && record.status === "running") {
          writingInitial.resolve();
          await releaseInitial.promise;
        } else if (record.status === "disconnected") {
          writingTerminal.resolve();
          await releaseTerminal.promise;
        }
        await jobs.save(record);
      },
    },
    onJobCompleted: (job) => notifications.push(job),
  });
  const launching = startDesign(designer.tool, panelRequest);
  await writingInitial.promise;
  const reconciliation = designer.reconcileDisconnected();
  let disposed = false;
  const stopping = designer.dispose().then(() => { disposed = true; });
  releaseInitial.resolve();
  const jobId = await launching;
  assert.equal((await reconciliation)[0]?.status, "running");
  await writingTerminal.promise;
  assert.equal(disposed, false);
  assert.equal((await jobs.get(jobId))?.status, "running");
  releaseTerminal.resolve();
  await stopping;
  assert.equal((await jobs.get(jobId))?.status, "disconnected");
  assert.equal(designer.readActiveCount(), 0);
  assert.equal(requests.length, 0);
  assert.equal(notifications.length, 0);
});

test("a terminal write failure surfaces to cancel and the durable running record can be reconciled", async () => {
  const jobs = createInMemoryBlueprintDesignJobStore();
  const notices: BlueprintDesignJobRecord[] = [];
  const designer = createBlueprintDesignSubagent({
    store: createInMemorySpatialBlueprintStore(), modelName: "test", model: fakeModel([]).provider,
    readObservedRegion: () => new Promise(() => {}),
    jobStore: {
      ...jobs,
      async save(record) {
        if (record.status === "cancelled") throw new Error("terminal write unavailable");
        await jobs.save(record);
      },
    },
    onJobCompleted: (job) => notices.push(job),
  });
  const id = await startDesign(designer.tool, panelRequest);
  const result = await designer.tool.handler({ operation: "cancel", jobId: id }, makeContext());
  assert.equal(result.status, "failed");
  assert.match(result.content, /terminal write unavailable/);
  assert.equal(designer.readActiveCount(), 0);
  assert.equal((await jobs.get(id))?.status, "running");
  assert.equal(notices.length, 0);
  const [recovered] = await designer.reconcileDisconnected();
  assert.equal(recovered?.status, "disconnected");
  assert.deepEqual(notices, [recovered]);
});

test("empty architect responses produce a valid repair request and a saved blueprint", async (t) => {
  for (const [label, response] of [
    ["reasoning exhausted the budget", { content: "", reasoningContent: "r".repeat(44 * 1024), finishReason: "length" }],
    ["blank final answer", { content: "   ", finishReason: "stop" }],
  ] as const) {
    await t.test(label, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const { provider, requests } = fakeModel([response, panelDesign]);
      const { tool, completed } = makeDesigner({ store, model: provider, modelName: "test" });
      await startDesign(tool, panelRequest);
      const { job } = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      assert.equal(job.attemptsUsed, 2);
      assert.equal(requests.length, 2);
      const repair = requests[1]!.messages;
      const assistant = repair.filter((message) => message.role === "assistant");
      assert.equal(assistant.length, 1);
      assert.ok(assistant.every((message) => message.content?.trim()));
      if (response.finishReason === "length") {
        assert.match(repair.at(-1)!.content!, /internal reasoning before emitting JSON/i);
        assert.match(repair.at(-1)!.content!, /only.*JSON.*regions\[\]/i);
      }
      assert.equal((await store.get("panel"))?.title, "Panel");
    });
  }
});

test("the architect uses the current blueprint revision and available capacity at save time", async (t) => {
  for (const change of ["blueprint revised", "store filled"]) {
    await t.test(change, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const site = deferred<readonly SpatialBlueprintObservedCell[]>();
      const { provider, requests } = fakeModel([panelDesign]);
      const { tool, completed } = makeDesigner({
        store, model: provider, modelName: "test", readObservedRegion: () => site.promise,
      });
      const [plan] = createBlueprintTools({ store });
      const define = async (blueprintId: string) => {
        const result = await plan!.handler({
          operation: "define", blueprintId, title: "Manual design",
          cells: [{ x: 0, y: 0, z: 0, expect: "frame" }],
        }, makeContext());
        assert.equal(result.status, "completed", result.content);
      };
      if (change === "blueprint revised") await define("panel");
      await startDesign(tool, panelRequest);
      if (change === "blueprint revised") {
        await define("panel");
      } else {
        for (let index = 0; index < 32; index++) await define(`manual_${index}`);
      }
      site.resolve([]);
      const { job, blueprint } = await completed;
      if (change === "blueprint revised") {
        assert.equal(job.status, "completed", job.errorMessage);
        assert.equal(job.blueprintRevision, 3);
        assert.equal(blueprint?.revision, 3);
        assert.equal((await store.get("panel"))?.title, "Panel");
      } else {
        assert.equal(job.status, "failed");
        assert.equal(job.errorCode, "limit_reached");
        assert.equal(job.stage, "persisting");
        assert.equal(await store.get("panel"), null);
        assert.equal(blueprint, undefined);
        const rejected = await tool.handler(panelRequest, makeContext());
        assert.equal(rejected.metadata?.errorCode, "limit_reached");
        assert.equal(requests.length, 1);
      }
    });
  }
});

test("a stop during the final revision read prevents the blueprint write", async (t) => {
  for (const [operation, expectedStatus] of [["dispose", "disconnected"], ["cancel", "cancelled"]] as const) {
    await t.test(operation, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const jobStore = createInMemoryBlueprintDesignJobStore();
      const readingRevision = deferred<void>();
      const releaseRead = deferred<void>();
      let reads = 0;
      const notifications: BlueprintDesignJobRecord[] = [];
      const designer = createBlueprintDesignSubagent({
        store: {
          ...store,
          async get(id) {
            if (++reads === 2) {
              readingRevision.resolve();
              await releaseRead.promise;
            }
            return store.get(id);
          },
        },
        jobStore, model: fakeModel([panelDesign]).provider, modelName: "test",
        onJobCompleted: (job) => notifications.push(job),
      });
      const jobId = await startDesign(designer.tool, panelRequest);
      await readingRevision.promise;
      const stopped = operation === "dispose" ? designer.dispose() : designer.tool.handler({ operation, jobId }, makeContext());
      releaseRead.resolve();
      await stopped;
      assert.equal((await jobStore.get(jobId))?.status, expectedStatus);
      assert.equal(await store.get("panel"), null);
      assert.equal(notifications.length, operation === "dispose" ? 0 : 1);
    });
  }
});

test("blueprint__design gives slow HTTP generation the worker's time budget", async () => {
  const { fetchImpl } = createFetch(async (_url, { signal }) => {
    await delay(60, undefined, { signal: signal ?? undefined });
    return jsonResponse({ choices: [{ message: { content: panelDesign }, finish_reason: "stop" }] });
  });
  const model = createOpenAiCompatibleProvider({
    id: "test", baseUrl: "https://model.example", timeoutMs: 20, fetch: fetchImpl,
  });
  const store = createInMemorySpatialBlueprintStore();
  const { tool, completed } = makeDesigner({ store, model, modelName: "test", maxDurationMs: 500 });

  await startDesign(tool, panelRequest);
  const { job } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal((await store.get("panel"))?.title, "Panel");
});

test("blueprint__design shares its 600-second deadline with repair requests and caps each attempt at 300 seconds", async (t) => {
  for (const [label, elapsedMs, requestTimeouts, status] of [
    ["remaining time exceeds the repair cap", 200_000, [300_000, 300_000], "completed"],
    ["remaining time is below the repair cap", 400_000, [300_000, 200_000], "completed"],
    ["fractional elapsed time", 400_000.4, [300_000, 200_000], "completed"],
    ["deadline expired before repair", 600_001, [300_000], "failed"],
  ] as const) {
    await t.test(label, async () => {
      let now = 1_000;
      const { provider, requests } = fakeModel(["{}", panelDesign]);
      const model: ModelProvider = {
        id: provider.id,
        async generate(request) {
          const response = await provider.generate(request);
          if (requests.length === 1) now += elapsedMs;
          return response;
        },
      };
      const store = createInMemorySpatialBlueprintStore();
      const { tool, completed } = makeDesigner({ store, model, modelName: "test", clock: () => now });

      await startDesign(tool, panelRequest);
      const { job } = await completed;
      assert.deepEqual(requests.map((request) => request.timeoutMs), requestTimeouts);
      assert.equal(job.status, status, job.errorMessage);
      if (status === "failed") {
        assert.equal(job.errorCode, "design_timeout");
        assert.equal(job.attemptsUsed, 1);
        assert.equal(job.stage, "validating");
        assert.equal(job.disconnected, false);
        assert.equal(await store.get("panel"), null);
      } else {
        assert.equal((await store.get("panel"))?.title, "Panel");
      }
    });
  }
});

test("blueprint__design classifies request timeouts and transport disconnects by provider error", async (t) => {
  for (const [code, message, status, errorCode] of [
    ["timeout", "Model request timed out after 60000 ms", "failed", "design_timeout"],
    ["network", "ETIMEDOUT: upstream socket timed out", "disconnected", "provider_disconnected"],
    ["server", "Provider request failed with HTTP 504", "disconnected", "provider_disconnected"],
  ] as const) {
    await t.test(code, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const jobStore = createInMemoryBlueprintDesignJobStore();
      const model: ModelProvider = {
        id: "failing-architect",
        async generate() { throw new ProviderError({ code, message }); },
      };
      const { tool, completed } = makeDesigner({ store, jobStore, model, modelName: "test" });

      const jobId = await startDesign(tool, panelRequest);
      await completed;
      const job = await jobStore.get(jobId);
      assert.ok(job);
      assert.equal(job.status, status);
      assert.equal(job.errorCode, errorCode);
      assert.equal(job.disconnected, status === "disconnected");
      assert.equal(job.errorMessage, message);
      assert.equal(await store.get("panel"), null);
    });
  }
});

test("blueprint__design preserves reasoning and the output budget on initial and repair requests", async () => {
  for (const [label, reasoning] of [
    ["explicit effort", { enabled: true, effort: "high" }],
    ["disabled", { enabled: false }],
    ["provider default", undefined],
  ] as const) {
    const { provider, requests } = fakeModel(["{}", panelDesign]);
    const { tool, completed } = makeDesigner({
      store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test", reasoning,
    });
    await startDesign(tool, panelRequest);
    assert.equal((await completed).job.status, "completed", label);
    assert.equal(requests.length, 2, label);
    requests.forEach((request, index) => {
      const attempt = `${label}, attempt ${index + 1}`;
      if (reasoning === undefined) {
        assert.equal(Object.hasOwn(request, "reasoning"), false, attempt);
      } else {
        assert.deepEqual(request.reasoning, reasoning, attempt);
      }
      assert.equal(request.maxOutputTokens, DESIGN_SUBAGENT_MAX_OUTPUT_TOKENS, attempt);
      assert.match(request.messages[0]!.content!, /keep internal reasoning brief/i, attempt);
    });
  }
});

test("blueprint__design applies initialReasoning only to a fresh draft, including across jobs", async (t) => {
  const outOfBounds = panelDesign.replace("[0,0,0,", "[1,0,0,");
  const disabled = { enabled: false } as const;
  const low = { enabled: true, effort: "low" } as const;
  for (const [label, initialReasoning, reasoning, showDraftGuidance, showRepairGuidance] of [
    ["disabled draft, low-effort repairs", disabled, low, false, true],
    ["low-effort draft, disabled repairs", low, disabled, true, false],
    ["disabled draft, provider-default repairs", disabled, undefined, false, true],
  ] as const) {
    await t.test(label, async (t) => {
      const { provider, requests } = fakeModel([outOfBounds, outOfBounds, outOfBounds, outOfBounds, panelDesign]);
      let completed = deferred<BlueprintDesignJobRecord>();
      const designer = createBlueprintDesignSubagent({
        store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
        initialReasoning, reasoning, onJobCompleted: (job) => completed.resolve(job),
      });
      t.after(() => designer.dispose());

      await startDesign(designer.tool, panelRequest);
      assert.equal((await completed.promise).errorCode, "design_validation_failed");
      const draft = requests[0]!;
      assert.deepEqual(draft.reasoning, initialReasoning);
      const brief = draft.messages[1]!.content!;
      assert.equal(brief.includes("Thinking budget"), showDraftGuidance);
      assert.equal(brief.includes(DEFAULT_DESIGN_THINKING_GUIDANCE), showDraftGuidance);
      assert.equal(requests[1]!.messages[1]!.content, brief, "repair preserves the original brief");

      completed = deferred();
      await startDesign(designer.tool, panelRequest);
      const followUp = await completed.promise;
      assert.equal(followUp.status, "completed", followUp.errorMessage);
      assert.equal(followUp.attemptsUsed, 1);
      for (const [step, repair] of [
        ["attempt 2", requests[1]!],
        ["reused draft", requests.at(-1)!],
      ] as const) {
        assert.equal(repair.messages[2]!.content, outOfBounds, step);
        if (reasoning === undefined) {
          assert.equal(Object.hasOwn(repair, "reasoning"), false, step);
        } else {
          assert.deepEqual(repair.reasoning, reasoning, step);
        }
        const instruction = repair.messages[3]!.content!;
        assert.equal(instruction.includes(DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE), showRepairGuidance, step);
      }
    });
  }
});

test("the architect's compact example saves a multi-material layout with clear standing space in every phase", async () => {
  const store = createInMemorySpatialBlueprintStore();
  let capturedPrompt = "";
  let capturedExample = "";
  const { tool, completed } = makeDesigner({
    store,
    modelName: "test",
    model: {
      id: "example-reader",
      async generate(request) {
        const prompt = request.messages.find((message) => message.role === "system")?.content ?? "";
        const example = prompt.split("\n").find((line) => line.startsWith("{"));
        assert.ok(example, "expected a compact JSON example in the system prompt");
        capturedPrompt = prompt;
        capturedExample = example;
        return {
          content: example,
          finishReason: "stop",
          metadata: { providerId: "example-reader", model: request.model },
        };
      },
    },
  });
  await startDesign(tool, {
    blueprintId: "example",
    intent: "Verify the illustrated construction route",
    siteBounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 20, y: 76, z: 30 } },
  });
  assert.equal((await completed).job.status, "completed");
  assert.match(capturedPrompt, /four explicit perimeter wall regions.*hollow:true.*six faces/i);
  assert.match(capturedPrompt, /interior "empty" headroom.*AFTER all wall regions/i);
  assert.match(capturedPrompt, /doorway\/opening cutouts.*1x2.*AFTER walls/i);
  assert.match(capturedPrompt, /base\/plinth.*corner\/beam frame.*recessed openings.*overhanging roof silhouette/i);
  assert.match(capturedPrompt, /welcoming transition.*functional zones/i);
  assert.match(capturedPrompt, /one-way without self-debate or cell-by-cell checking/i);
  assert.match(DEFAULT_DESIGN_THINKING_GUIDANCE, /architectural hierarchy & lived-in details/i);
  assert.match(DEFAULT_DESIGN_THINKING_GUIDANCE, /Thinking budget STRICT <=120 words.*NEVER self-debate, second-guess, or verify cell-by-cell/);
  const parsedExample = JSON.parse(capturedExample) as { regions: readonly { hollow?: boolean }[] };
  assert.ok(parsedExample.regions.every((region) => !region.hollow), "example should use explicit perimeter walls instead of hollow:true");
  const saved = await store.get("example");
  assert.ok(saved?.route);
  const byCoord = new Map(saved.cells.map((cell) => [`${cell.x},${cell.y},${cell.z}`, cell]));
  assert.equal(byCoord.get("10,72,20")?.expect, "<pillar_id>", "example corner pillar");
  assert.equal(byCoord.get("12,72,20")?.expect, "<window_id>", "example window opening");
  assert.equal(byCoord.get("13,72,19")?.expect, "<light_id>", "example doorway accent light");
  for (let x = 10; x <= 18; x += 1) {
    for (let z = 20; z <= 28; z += 1) {
      assert.equal(byCoord.get(`${x},70,${z}`)?.expect, "<foundation_id>", `continuous floor at (${x},70,${z})`);
    }
  }
  for (let y = 71; y <= 73; y += 1) {
    for (let x = 11; x <= 17; x += 1) {
      for (let z = 21; z <= 27; z += 1) {
        const expected = x === 12 && y === 71 && z === 22 ? "<feature_id>" : "empty";
        assert.equal(byCoord.get(`${x},${y},${z}`)?.expect, expected, `hollow interior at (${x},${y},${z})`);
      }
    }
  }
  assert.equal(byCoord.get("14,71,20")?.expect, "empty", "doorway lower opening");
  assert.equal(byCoord.get("14,72,20")?.expect, "empty", "doorway upper opening");
  const solids = saved.cells.filter((cell) => cell.expect !== "empty");
  assert.ok(new Set(solids.map((cell) => cell.y)).size >= 3, "the example should span multiple structural levels");
  const materials = new Set(solids.map((cell) => cell.expect));
  assert.ok(materials.size >= 3, "the example should distinguish structural materials and details");
  for (const material of materials) assert.match(material, /^<.+>$/);
  for (const phase of saved.route.phases) {
    assert.ok(phase.suggestedVantage, phase.phaseId);
    const { x, y, z } = phase.suggestedVantage;
    assert.ok(
      !phase.cells.some((cell) => cell.x === x && cell.y === y && cell.z === z),
      `${phase.phaseId} needs standing space outside its targets`
    );
    assert.ok(
      !solids.some((cell) => cell.x === x && cell.z === z && (cell.y === y || cell.y === y + 1)),
      `${phase.phaseId} needs clear standing space and headroom`
    );
  }
  const roof = saved.route.phases.find(phase => phase.cells.some(cell => cell.x === 14 && cell.y === 74 && cell.z === 24));
  const cleanup = saved.route.phases.at(-1)!;
  assert.ok(roof && cleanup.dependsOn?.includes(roof.phaseId), "final cleanup must depend on the roof");
  const supportSites = [
    { x: 9, y: 72, z: 24 }, { x: 19, y: 72, z: 24 }, // Exterior west and east.
    { x: 14, y: 72, z: 19 }, { x: 14, y: 72, z: 29 }, // Exterior north and south.
    { x: 17, y: 72, z: 24 }, // Interior access beside the upper-layer vantage.
  ];
  for (const { x, y, z } of supportSites) {
    assert.ok(cleanup.cells.some(cell => cell.x === x && cell.y === y && cell.z === z), `cleanup at (${x},${y},${z})`);
  }
  const [plan] = createBlueprintTools({ store });
  for (const [material, expected] of [["temporary_support", 5], ["empty", 0]] as const) {
    const result = await plan!.handler({
      operation: "reconcile", blueprintId: "example",
      observed: supportSites.map(site => ({ ...site, actual: material })),
      maxItems: 5,
    }, makeContext());
    assert.equal(result.status, "completed", result.content);
    assert.equal(JSON.parse(result.content).counts.misplaced, expected, material);
    assert.equal((await store.get("example"))?.progress?.misplacedCells, expected, material);
  }
});

test("blueprint__design saves initial matches for equivalent materials", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const targets = [
    ["turf", "soil"],
    ["soil", "turf"],
    ["tilled_soil", "soil"],
  ] as const;
  const { provider } = fakeModel([JSON.stringify({
    title: "Garden",
    cells: targets.map(([expect], x) => [x, 0, 0, expect, "surface"]),
    route: { phases: [{ phaseId: "surface", title: "Prepare the surface" }] },
  })]);
  const domainSpec = {
    domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Surface types can change in place.",
    inPlaceTransformations: [{ from: ["soil", "turf"], to: "tilled_soil" }],
    equivalentMaterialGroups: [{ members: ["soil", "turf"], placeWith: "soil" }],
  };
  const { tool, completed } = makeDesigner({
    store, model: provider, modelName: "test", domainSpec,
    readObservedRegion: async () => targets.map(([, actual], x) =>
      ({ x, y: 0, z: 0, actual, status: "observed" as const, empty: false })),
  });
  await startDesign(tool, {
    blueprintId: "garden", intent: "Design a garden surface",
    siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } },
  });
  const { job } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.deepEqual((await store.get("garden"))?.countsByExpect, { soil: 2, tilled_soil: 1 });
  assert.partialDeepStrictEqual((await store.get("garden"))?.progress, {
    matchedCells: 2,
    misplacedCells: 1,
    phases: [{ phaseId: "surface", matched: 2, misplaced: 1 }],
  });
});

test("the architect validates roles on regions, objects and six-element tuples", async (t) => {
  for (const [name, field, entry, expectedRole, errorPattern] of [
    ["region subgrade", "regions", { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly", role: "subgrade" }, "subgrade", null],
    ["object subgrade", "cells", { x: 0, y: 0, z: 0, expect: "panel", phaseId: "assembly", role: "subgrade" }, "subgrade", null],
    ["tuple subgrade", "cells", [0, 0, 0, "panel", "assembly", "subgrade"], "subgrade", null],
    ["case-insensitive trimmed subgrade", "regions", { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly", role: " SubGrade " }, "subgrade", null],
    ["region null role", "regions", { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly", role: null }, undefined, null],
    ["decorative region role", "regions", { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly", role: "wall" }, undefined, null],
    ["decorative object role", "cells", { x: 0, y: 0, z: 0, expect: "panel", phaseId: "assembly", role: "retained" }, undefined, null],
    ["decorative tuple role", "cells", [0, 0, 0, "panel", "assembly", "frame"], undefined, null],
    ["subgrade on empty object", "cells", { x: 0, y: 0, z: 0, expect: "empty", phaseId: "assembly", role: "subgrade" }, undefined, /role.*empty/],
    ["non-string region role", "regions", { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly", role: 42 }, undefined, /role.*must be a string/],
    ["non-string object role", "cells", { x: 0, y: 0, z: 0, expect: "panel", phaseId: "assembly", role: true }, undefined, /role.*must be a string/],
    ["non-string tuple role", "cells", [0, 0, 0, "panel", "assembly", { kind: "subgrade" }], undefined, /role.*must be a string/],
  ] as const) {
    await t.test(name, async () => {
      const { provider } = fakeModel([JSON.stringify({
        title: "Panel", [field]: [entry], route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
      })]);
      const { tool, completed } = makeDesigner({
        store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
      });
      await startDesign(tool, panelRequest);
      const { job, blueprint } = await completed;
      if (errorPattern === null) {
        assert.equal(job.status, "completed", job.errorMessage);
        assert.equal(blueprint?.cells[0]?.role, expectedRole);
      } else {
        assert.equal(job.status, "failed", job.errorMessage);
        assert.match(job.errorMessage ?? "", errorPattern);
      }
    });
  }
});

test("RLE distinguishes subgrade and structural cells with the same material and properties", () => {
  const blueprint = parseSpatialBlueprintRecord({
    blueprintId: "pair", title: "Pair", revision: 1, updatedAt: 1,
    cells: [
      { x: 0, y: 0, z: 0, expect: "panel", properties: { axis: "x" } },
      { x: 1, y: 0, z: 0, expect: "panel", properties: { axis: "x" }, role: "subgrade" },
    ],
  });
  const bytes = DEFAULT_GENERIC_BLUEPRINT_CODEC.encode(blueprint);
  assert.deepEqual(DEFAULT_GENERIC_BLUEPRINT_CODEC.decode(bytes).cells, blueprint.cells);
  for (const [expect, role] of [["panel", "other"], ["empty", "subgrade"]] as const) {
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    payload.palette[1] = { expect, role };
    assert.throws(() => DEFAULT_GENERIC_BLUEPRINT_CODEC.decode(new TextEncoder().encode(JSON.stringify(payload))), /role/);
  }
});

test("subgrade capture stays inside the observed footing, depth, and cell limits", () => {
  const siteBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 5, z: 0 } };
  const column = (x: number, y: number, expect: string) => ({ x, y, z: 0, expect });
  const observe = (x: number, y: number, actual: string | null, status = "observed"): SpatialBlueprintObservedCell =>
    ({ x, y, z: 0, actual, empty: actual === "empty", status });
  const cells = [
    column(0, 5, "panel"), column(1, 5, "empty"), column(2, 5, "panel"), column(2, 4, "cover"),
    column(3, 5, "panel"), column(4, 5, "cover"), column(5, 5, "panel"), column(6, 5, "panel"),
  ];
  const route = { phases: [
    { phaseId: "finish", title: "Finish", dependsOn: ["base"], cells: [cells[0]!] },
    { phaseId: "base", title: "Base", cells: cells.slice(1) },
  ] };
  const observedCells = [
    ...[0, 1, 2, 3, 4].map((y) => observe(0, y, "crust")), observe(1, 4, "grit"), observe(1, 3, null),
    observe(1, 2, "crust"), observe(2, 3, "crust"), observe(3, 4, "crust", "stale"),
    observe(4, 4, "crust"), observe(5, 4, "cover"), observe(5, 3, "grit"), observe(6, 4, "crust"),
  ];
  for (const [name, limits, expected] of [
    ["canonical observed family", {
      subgradeMaterials: new Set(["crust", "grit"]), equivalentPlaceWithByTarget: new Map([["crust", "fill"]]),
      defaultSubgradePlaceWith: "grit",
    }, ["fill", "fill", "fill", "fill", "grit"]],
    ["domain default without a material filter", { defaultSubgradePlaceWith: "fill" }, Array(5).fill("fill")],
  ] as const) {
    const augmented = augmentDesignWithObservedSubgrade({
      cells, route, siteBounds, observedCells, nonSupportingLabels: new Set(["cover"]), ...limits,
    });
    const expectedCoords = [
      { x: 0, y: 4, z: 0 }, { x: 0, y: 3, z: 0 }, { x: 0, y: 2, z: 0 },
      { x: 0, y: 1, z: 0 }, { x: 1, y: 4, z: 0 },
    ];
    assert.deepEqual(augmented.cells.slice(cells.length), expectedCoords.map((coord, i) =>
      ({ ...coord, expect: expected[i], role: "subgrade" })), name);
    assert.deepEqual(augmented.route.phases[0], route.phases[0], name);
    assert.deepEqual(augmented.route.phases[1]?.cells.slice(cells.length - 1), expectedCoords, name);
  }
  const nearLimit = Array.from({ length: MAX_LARGE_BLUEPRINT_CELLS - 1 }, (_, x) => column(x, 5, "panel"));
  const capped = augmentDesignWithObservedSubgrade({
    route, cells: nearLimit, siteBounds: { ...siteBounds, max: { ...siteBounds.max, x: nearLimit.length - 1 } },
    observedCells,
  });
  assert.equal(capped.cells.length, MAX_LARGE_BLUEPRINT_CELLS);
  assert.deepEqual(capped.cells.at(-1), { x: 0, y: 4, z: 0, expect: "crust", role: "subgrade" });
});

test("a spot check can complete the step using the architect's saved footing evidence", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const { provider } = fakeModel([panelDesign]);
  const { tool, completed } = makeDesigner({
    store, model: provider, modelName: "test",
    readObservedRegion: async () => [
      { x: 0, y: 0, z: 0, status: "observed", actual: "empty", empty: true },
      { x: 0, y: -1, z: 0, status: "observed", actual: "fill", empty: false },
    ],
  });
  await startDesign(tool, panelRequest);
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.partialDeepStrictEqual(blueprint, { status: "planned", progress: {
    matchedCells: 1, missingCells: 1, materialProgress: { fill: { total: 1, matched: 1, remaining: 0 } },
  } });
  const [plan] = createBlueprintTools({ store });
  const spotCheck = await plan!.handler({
    operation: "reconcile", blueprintId: panelRequest.blueprintId, observed: [
      { x: 0, y: 0, z: 0, actual: "panel" },
    ],
  }, makeContext());
  assert.equal(spotCheck.status, "completed", spotCheck.content);
  assert.partialDeepStrictEqual(await store.get(panelRequest.blueprintId), {
    status: "completed", progress: { completionBaseline: { intactSolidKeys: ["0,-1,0", "0,0,0"] } },
  });
});

test("observed subgrade adds no initial work and repairs below an access step after damage", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const { provider, requests } = fakeModel([JSON.stringify({
    title: "Access step",
    cells: [[0, 1, 0, "step", "access"], [1, 1, 0, "empty", "access"]],
    route: { phases: [{ phaseId: "access", title: "Finish access" }] },
  })]);
  const equivalentMaterialGroups = [{ members: ["crust", "fill"], placeWith: "fill" }];
  const subgradeMaterialGroup = { members: ["crust", "fill", "grit"], placeWith: "grit" };
  const observe = (x: number, y: number, actual: string): SpatialBlueprintObservedCell =>
    ({ x, y, z: 0, actual, empty: actual === "empty", status: "observed" });
  const ground = observe(0, -1, "machine");
  const intact = [observe(0, 1, "step"), observe(0, 0, "crust"), ground,
    observe(1, 1, "empty"), observe(1, 0, "grit")];
  const { tool, completed } = makeDesigner({
    store, model: provider, modelName: "test", readObservedRegion: async () => intact,
    domainSpec: {
      domainId: "test.geometry", representation: "voxel-3d", designPrompt: "",
      equivalentMaterialGroups, subgradeMaterialGroup,
    },
  });
  await startDesign(tool, { ...panelRequest, intent: "Preserve walkable access",
    siteBounds: { min: { x: 0, y: -1, z: 0 }, max: { x: 1, y: 1, z: 0 } } });
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.match(requests[0]!.messages[0]!.content ?? "", /completionBaseline/);
  assert.deepEqual(blueprint?.cells.filter(({ role }) => role === "subgrade"), [
    { x: 0, y: 0, z: 0, expect: "fill", role: "subgrade" },
    { x: 1, y: 0, z: 0, expect: "grit", role: "subgrade" },
  ]);
  assert.partialDeepStrictEqual(blueprint?.progress, { matchedCells: 4, missingCells: 0, misplacedCells: 0,
    phases: [{ phaseId: "access", status: "completed", matched: 4 }] });
  assert.equal(blueprint?.status, "completed");
  assert.deepEqual(blueprint?.progress?.completionBaseline?.intactSolidKeys, ["0,0,0", "0,1,0", "1,0,0"]);
  const [plan] = createBlueprintTools({ store, equivalentMaterialGroups, subgradeMaterialGroup });
  const call = async (operation: string, observed: readonly SpatialBlueprintObservedCell[]) => {
    const result = await plan!.handler({ operation, blueprintId: panelRequest.blueprintId, observed }, makeContext());
    assert.equal(result.status, "completed", result.content);
    return JSON.parse(result.content);
  };
  assert.deepEqual((await call("next_batch", intact)).batch, []);
  await call("complete", intact);
  const finished = await store.get(panelRequest.blueprintId);
  assert.ok(finished);
  assert.deepEqual(finished.progress?.completionBaseline?.intactSolidKeys, ["0,0,0", "0,1,0", "1,0,0"]);
  const damaged = [observe(0, 0, "empty"), observe(0, 1, "empty"), ...intact.slice(2)];
  const audit = auditBlueprintIntegrity(finished, damaged, { subgradeMaterials: new Set(subgradeMaterialGroup.members) });
  assert.partialDeepStrictEqual(audit, { degraded: true, breachedSolidCount: 2, missingByMaterial: { fill: 1, step: 1 } });
  const repair = await call("next_batch", damaged);
  assert.partialDeepStrictEqual(repair.batch, [
    { x: 0, y: 0, z: 0, expect: "fill", role: "subgrade", action: "place_or_set" },
    { x: 0, y: 1, z: 0, expect: "step", action: "place_or_set", chainedFromBatch: true },
  ]);
  const restored = [observe(0, 1, "step"), observe(0, 0, "grit"), ...intact.slice(2)];
  await call("complete", restored);
  assert.equal((await store.get(panelRequest.blueprintId))?.status, "completed");
  assert.equal(auditBlueprintIntegrity(finished, restored, { subgradeMaterials: new Set(subgradeMaterialGroup.members) })
    .breachedSolidCount, 0);
});

test("blueprint__design rejects equivalent groups containing a transformation target", () => {
  const { provider } = fakeModel([]);
  assert.throws(() => createBlueprintDesignSubagent({
    store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
    domainSpec: {
      domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Surface types can change in place.",
      inPlaceTransformations: [{ from: ["soil"], to: "tilled_soil" }],
      equivalentMaterialGroups: [{ members: ["soil", "tilled_soil"] }],
    },
  }), { name: "BlueprintInputError", message: /inPlaceTransformations target "tilled_soil"/ });
});

test("blueprint__design keeps fluid and occlusion guidance separate from observed site facts across repairs", async (t) => {
  const { provider, requests } = fakeModel(["{}", panelDesign]);
  const designer = makeDesigner({
    store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
    domainSpec: {
      domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Panels are solid.",
      nonSupportingLabels: ["coolant"], fluidLabels: ["coolant"],
    },
    readObservedRegion: async () => [
      { x: 0, y: 0, z: 0, status: "observed", actual: "stone", empty: false },
      { x: 0, y: -1, z: 0, status: "occluded", actual: null, empty: false },
      { x: 1, y: -1, z: 0, status: "observed", actual: "coolant", empty: false },
      { x: 1, y: -2, z: 0, status: "observed", actual: "slate", empty: false },
    ],
  });
  t.after(() => designer.dispose());
  await startDesign(designer.tool, {
    ...panelRequest, siteBounds: { min: { x: 0, y: -2, z: 0 }, max: { x: 1, y: 0, z: 0 } },
  });
  const { job } = await designer.completed;
  assert.equal(job.status, "completed", job.errorMessage);
  const [system, brief] = requests[0]!.messages;
  assert.equal(brief!.role, "user");
  assert.match(brief!.content!, /Observed fluid surfaces: coolant .*\(1,-1,0\)/);
  assert.match(brief!.content!, /^  z=0: 0:ston -1~cool$/m);
  assert.doesNotMatch(brief!.content!, /Clearable cover|Depressions \/ pits/);
  assert.equal(system!.role, "system");
  assert.match(system!.content!, /observed solid ground.*intact.*below.*\(\?\).*occluded/i);
  assert.match(system!.content!, /y~fluid.*fluid surface.*dry pit/i);
  assert.doesNotMatch(system!.content!, /coolant/);
  assert.deepEqual(requests[1]!.messages.slice(0, 2), [system, brief], "repair preserves the prompt prefix");
});

test("blueprint__design invokes isolated subagent with domainPrompt, repairs domain errors once, and saves resumable route", async () => {
  const store = createInMemorySpatialBlueprintStore();
  let changedCalls = 0;
  const domainSpec: BlueprintDesignDomainSpec = {
    domainId: "test.voxel-3d",
    representation: "voxel-3d",
    designPrompt: "RULE: Every plot cell must include at least one water source cell.",
    nonSupportingLabels: ["leaves", "grass"],
    validateDesign: ({ cells }) => {
      const hasWater = cells.some((c) => c.expect === "water");
      if (!hasWater) {
        return [
          {
            code: "missing_water",
            severity: "error",
            message: "Design must contain at least one water cell.",
          },
        ];
      }
      return [
        {
          code: "rim_advisory",
          severity: "warning",
          message: "Consider enclosing perimeter.",
        },
      ];
    },
  };

  const firstBadDesign = JSON.stringify({
    title: "Dry 2x1 plot",
    cells: [
      { x: 0, y: 70, z: 0, expect: "farmland" },
      { x: 1, y: 70, z: 0, expect: "farmland" },
    ],
    route: {
      phases: [
        {
          phaseId: "p1_till",
          title: "Till soil",
          cells: [
            { x: 0, y: 70, z: 0 },
            { x: 1, y: 70, z: 0 },
          ],
        },
      ],
    },
  });
  const secondValidDesign = JSON.stringify({
    title: "Hydrated 2x1 plot",
    note: "Center water + adjacent farmland",
    cells: [
      { x: 0, y: 70, z: 0, expect: "water" },
      { x: 1, y: 70, z: 0, expect: "farmland" },
      { x: 1, y: 71, z: 0, expect: "empty" },
    ],
    route: {
      phases: [
        {
          phaseId: "p1_clear_water",
          title: "Place water and clear above",
          goal: "Establish water source and clearance",
          dependsOn: [],
          cells: [
            { x: 0, y: 70, z: 0 },
            { x: 1, y: 71, z: 0 },
          ],
          suggestedVantage: { x: 2, y: 71, z: 0 },
        },
        {
          phaseId: "p2_till",
          title: "Till hydrated soil",
          dependsOn: ["p1_clear_water"],
          cells: [{ x: 1, y: 70, z: 0 }],
          suggestedVantage: { x: 2, y: 71, z: 0 },
        },
      ],
      prerequisites: ["water_bucket", "hoe"],
    },
  });

  const observedCells: SpatialBlueprintObservedCell[] = [
    { x: 0, y: 70, z: 0, status: "observed", actual: "dirt", empty: false },
    { x: 1, y: 70, z: 0, status: "observed", actual: "dirt", empty: false },
    { x: 0, y: 71, z: 0, status: "observed", actual: "empty", empty: true },
    { x: 1, y: 71, z: 0, status: "observed", actual: "leaves", empty: false },
    { x: 2, y: 71, z: 0, status: "observed", actual: "leaves", empty: false },
    { x: 2, y: 69, z: 0, status: "observed", actual: "grass", empty: false },
    { x: 2, y: 68, z: 0, status: "observed", actual: "clay", empty: false },
    { x: 20, y: 67, z: 0, status: "observed", actual: "rock", empty: false },
  ];
  const { provider, requests } = fakeModel([firstBadDesign, secondValidDesign]);

  const { tool, completed } = makeDesigner({
    store,
    model: provider,
    modelName: "test-deliberate",
    domainSpec,
    readObservedRegion: async () => observedCells,
    onChanged: () => {
      changedCalls += 1;
    },
    clock: () => 10_000,
  });

  const jobId = await startDesign(tool,
    {
      blueprintId: "farm_1",
      intent: "Design a tiny hydrated plot",
      siteBounds: { min: { x: 0, y: 70, z: 0 }, max: { x: 18, y: 71, z: 20 } },
      availableMaterials: ["water_bucket", "hoe"],
      constraints: ["compact"],
      actorPosition: { x: 0.5, y: 71, z: 1 },
    },
    makeContext()
  );

  const { job, blueprint } = await completed;
  assert.equal(job.jobId, jobId);
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(requests.length, 2, "expected 1 initial attempt + 1 repair attempt");
  assert.match(requests[0]!.messages[0]!.content ?? "", /RULE: Every plot cell/);
  const system = requests[0]!.messages[0]!.content ?? "";
  assert.match(system, /perimeter.*route\.warnings/i);
  assert.match(system, /p1_clear_level.*backfill.*foundation.*floor.*threshold.*observed solid ground/i);
  assert.match(system, /upper layers or roofs.*temporary step-up supports.*final cleanup phase.*dependsOn/i);
  assert.match(system, /expect: "empty".*1-cell exterior perimeter collar.*siteBounds.*interior.*access.*misplaced/i);
  const terrain = requests[0]!.messages[1]!.content ?? "";
  assert.match(terrain, /Observed materials: dirt:2/);
  assert.match(terrain, /Depressions \/ pits below ground y=70 .*\(2,68,0:clay\)/);
  assert.match(terrain, /Clearable cover \/ non-supporting cells: .*leaves/);
  assert.match(terrain, /Observed perimeter apron .*\(20,67,0:rock\)/);
  assert.match(terrain, /z=20: \?(?: \?){18}$/m);
  assert.match(terrain, /Actor position: \(0.5,71.0,1.0\) \(standing surface block y=70\)/);
  assert.match(requests[1]!.messages.at(-1)!.content ?? "", /missing_water/);
  assert.equal(changedCalls, 1);

  assert.equal(job.attemptsUsed, 2);
  assert.ok(job.warnings?.some((warning) => warning.includes("rim_advisory")));
  assert.equal(blueprint?.status, "planned");
  assert.equal(blueprint.route?.phases.length, 2);
  assert.deepEqual(blueprint.route.prerequisites, ["water_bucket", "hoe"]);
  assert.deepEqual(blueprint.route.warnings, job.warnings);
  assert.equal(blueprint.progress?.currentPhaseId, "p1_clear_water");
  assert.equal(blueprint.progress?.phases?.[0]?.misplaced, 2, "non-supporting leaves still occupy required clearance");

  // Stored record round-trips strictly through parseSpatialBlueprintRecord.
  const saved = await store.get("farm_1");
  assert.ok(saved !== null);
  const reparsed = parseSpatialBlueprintRecord(saved);
  assert.equal(reparsed.status, "planned");
  assert.equal(reparsed.route?.phases.length, 2);
});

test("design can use observed footing within four cells below the site's horizontal footprint", async () => {
  for (const [label, max, expectExpansion] of [
    ["room to expand", { x: 1, y: 8, z: 1 }, true],
    ["volume limit", { x: 127, y: 8, z: 127 }, false],
  ] as const) {
    const siteBounds = { min: { x: 0, y: 7, z: 0 }, max };
    const expectedBounds = { min: { x: 0, y: expectExpansion ? 3 : 7, z: 0 }, max };
    const footing = { x: 0, y: 3, z: 0, expect: "footing" };
    const observed = { ...footing, actual: "soil", status: "observed", empty: false };
    const { provider, requests } = fakeModel([JSON.stringify({
      title: "Footing",
      cells: [[0, expectExpansion ? 3 : 7, 0, "footing", "base"]],
      route: { phases: [{ phaseId: "base", title: "Place footing" }] },
    })]);
    const { tool, completed } = makeDesigner({
      store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test",
      readObservedRegion: async () => [
        observed,
        { ...observed, x: -1, y: 4 },
        { ...observed, y: 2 },
        { ...observed, y: 5, status: "stale" },
      ],
      domainSpec: {
        domainId: "test.geometry", representation: "voxel-3d", designPrompt: "Footing needs a site.",
        validateDesign: ({ siteBounds: validatedBounds }) => {
          assert.deepEqual(validatedBounds, expectedBounds, label);
          return [];
        },
      },
    });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", `${label}: ${job.errorMessage}`);
    assert.equal(requests.length, 1, label);
    assert.match(requests[0]!.messages[1]!.content ?? "",
      expectExpansion ? /Site bounds: min=\(0,3,0\) max=\(1,8,1\)/ : /Site bounds: min=\(0,7,0\) max=\(127,8,127\)/,
      label);
    assert.deepEqual(blueprint?.cells, [{ ...footing, y: expectExpansion ? 3 : 7 }], label);
  }
});

test("design prunes overwritten phases and normalizes optional text in one attempt", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const { provider, requests } = fakeModel([JSON.stringify({
    title: "Panel and fixture",
    note: `  ${"n".repeat(502)}  `,
    regions: [
      { min: [0, 0, 0], max: [1, 0, 0], expect: "soil", phaseId: " grading " },
      { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly" },
    ],
    cells: [[1, 0, 0, "fixture", "finish"]],
    route: { phases: [
      { phaseId: "grading", title: "Grade the site" },
      { phaseId: "assembly", title: "Place panel", goal: "  ", dependsOn: ["grading"] },
      { phaseId: "finish", title: "Place fixture", goal: ` ${"g".repeat(301)} `,
        note: ` ${"p".repeat(501)} `, dependsOn: [" grading ", "assembly"] },
    ] },
  })]);
  const { tool, completed } = makeDesigner({ store, model: provider, modelName: "test" });
  await startDesign(tool, {
    ...panelRequest, siteBounds: { ...panelRequest.siteBounds, max: { x: 1, y: 0, z: 0 } },
  });
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(requests.length, 1);
  const saved = parseSpatialBlueprintRecord(blueprint);
  assert.equal(saved.note, "n".repeat(500));
  assert.deepEqual(saved.route?.phases, [
    { phaseId: "assembly", title: "Place panel", cells: [{ x: 0, y: 0, z: 0 }] },
    { phaseId: "finish", title: "Place fixture", goal: "g".repeat(300), note: "p".repeat(500),
      dependsOn: ["assembly"], cells: [{ x: 1, y: 0, z: 0 }] },
  ]);
});

test("failed repairs report the last validation error and leave the blueprint store untouched", async () => {
  const cell = [0, 0, 0, "panel", "assembly"];
  const region = { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: "assembly" };
  const route = { phases: [{ phaseId: "assembly", title: "Place panel" }] };
  const valid = { title: "Panel", cells: [cell], route };
  const siteBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 255, y: 0, z: 127 } };
  for (const [label, invalid, expected] of [
    ["out of bounds", { cells: [[-1, 0, 0, "panel"]] }, /outside siteBounds/],
    ["malformed cells", { cells: {} }, /cells must be an array/],
    ["too many points", { cells: Array(16_385).fill(cell) }, /cells length 16385/],
    ["invalid point", { cells: [true] }, /cells\[0\] must be/],
    ["fractional point", { cells: [[0, 0, 0.5, "panel"]] }, /must contain integers/],
    ["malformed regions", { regions: {} }, /regions must be an array/],
    ["too many regions", { regions: Array(161).fill(region) }, /at most 160 box regions/],
    ["missing region bounds", { regions: [null] }, /regions\[0\] must be an object/],
    ["oversize box", { regions: [{ ...region, max: [128, 0, 127] }] }, /volume .* exceeds max/],
    ["oversize layout", { regions: [{ ...region, max: [127, 0, 127] },
      { ...region, min: [128, 0, 0], max: [128, 0, 0] }] }, /16385 unique cells/],
    ["empty layout", { cells: [] }, /at least one cell/],
    ["missing route", { route: undefined }, /route.phases .* required/],
    ["unassigned phase", { route: { phases: [{ phaseId: "unused", title: "Unused" }] } }, /0 assigned cells/],
    ["unreferenced phase alongside assigned phase", {
      route: { phases: [...route.phases, { phaseId: "unused", title: "Unused" }] },
    }, /0 assigned cells/],
    ["all assigned phases overwritten", {
      regions: [region], cells: [[0, 0, 0, "fixture"]],
    }, /0 assigned cells/],
  ] as const) {
    const store = createInMemorySpatialBlueprintStore();
    const { provider, requests } = fakeModel(["{}", JSON.stringify({ ...valid, ...invalid })]);
    const { tool, completed } = makeDesigner({ store, model: provider, modelName: "test" });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(requests.length, MAX_DESIGN_SUBAGENT_ATTEMPTS, label);
    assert.equal(job.status, "failed", label);
    assert.equal(job.errorCode, "design_validation_failed", label);
    assert.match(job.errors?.[0] ?? "", expected, label);
    assert.deepEqual(parseBlueprintDesignJobRecord(job), job, label);
    assert.equal(blueprint, undefined, label);
    assert.equal(await store.get("panel"), null, label);
  }
});

test("blueprint__plan supports resumable phased routes with pause, live-truth resume, and abandon", async () => {
  const store = createInMemorySpatialBlueprintStore();
  let worldObserved: SpatialBlueprintObservedCell[] = [
    { x: 0, y: 70, z: 0, status: "observed", actual: "dirt", empty: false },
    { x: 1, y: 70, z: 0, status: "observed", actual: "dirt", empty: false },
  ];
  const [planTool] = createBlueprintTools({
    store,
    readObservedRegion: async () => worldObserved,
    clock: () => 20_000,
  });

  const def = await planTool!.handler(
    {
      operation: "define",
      blueprintId: "route_bp",
      title: "Two-phase terrace",
      cells: [
        { x: 0, y: 70, z: 0, expect: "water" },
        { x: 1, y: 70, z: 0, expect: "farmland" },
      ],
      route: {
        phases: [
          { phaseId: "p1_water", title: "Place water", cells: [{ x: 0, y: 70, z: 0 }] },
          {
            phaseId: "p2_till",
            title: "Till soil",
            dependsOn: ["p1_water"],
            cells: [{ x: 1, y: 70, z: 0 }],
          },
        ],
      },
    },
    makeContext()
  );
  assert.equal(def.status, "completed", def.content);

  // A paused build keeps its reason in the record and leaves the active tail.
  const paused = await planTool!.handler(
    { operation: "pause", blueprintId: "route_bp", reason: "need bucket" },
    makeContext()
  );
  assert.equal(paused.status, "completed");
  assert.equal((await store.get("route_bp"))?.statusReason, "need bucket");
  assert.equal(formatActiveBlueprintsTail(await store.list()), undefined);

  // World advances: phase 1 water is now observed in place. Resuming auto-reconciles to p2_till!
  worldObserved = [
    { x: 0, y: 70, z: 0, status: "observed", actual: "water", empty: false },
    { x: 1, y: 70, z: 0, status: "observed", actual: "dirt", empty: false },
  ];
  const resumed = await planTool!.handler(
    { operation: "resume", blueprintId: "route_bp" },
    makeContext()
  );
  assert.equal(resumed.status, "completed", resumed.content);
  const resumeBody = JSON.parse(resumed.content);
  assert.equal(resumeBody.blueprint.status, "in_progress");
  assert.equal(resumeBody.reconciliation.resumePhase.phaseId, "p2_till");
  assert.equal(resumeBody.reconciliation.phaseProgress[0].status, "completed");
  assert.equal(resumeBody.reconciliation.phaseProgress[1].status, "pending");
  assert.match(formatActiveBlueprintsTail(await store.list()) ?? "", /route: p1_water\(1\) -> p2_till\(1\)/);

  // Agent chooses to abandon: record persists for audit, but vanishes from active tail.
  const abandoned = await planTool!.handler(
    { operation: "abandon", blueprintId: "route_bp", reason: "relocating site" },
    makeContext()
  );
  assert.equal(abandoned.status, "completed");
  assert.equal(formatActiveBlueprintsTail(await store.list()), undefined);
  const stored = await store.get("route_bp");
  assert.equal(stored?.status, "abandoned");
  assert.equal(stored?.statusReason, "relocating site");
  assert.equal(BLUEPRINT_TOOL_NAMES.design, "blueprint__design");
});

test("blueprint__design tracks job status, blocks duplicate concurrent requests, and records disconnect/exception/crash recovery accurately", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const jobStore = createInMemoryBlueprintDesignJobStore();

  // 1. Concurrent duplicate launch is rejected with design_already_running while in flight.
  const firstEntered = deferred<void>();
  const firstGate = deferred<void>();
  let callCount = 0;
  const gatingModel: ModelProvider = {
    id: "gating-architect",
    async generate() {
      callCount += 1;
      if (callCount === 1) {
        firstEntered.resolve();
        await firstGate.promise;
        throw new Error("ECONNRESET: upstream provider socket closed");
      }
      if (callCount === 2) {
        throw new Error("internal parser crash");
      }
      throw new DOMException("provider aborted the request", "AbortError");
    },
  };

  let terminal = deferred<BlueprintDesignJobRecord>();
  const { tool } = createBlueprintDesignSubagent({
    store,
    jobStore,
    model: gatingModel,
    modelName: "test-model",
    clock: () => 50_000,
    onJobCompleted: (job) => terminal.resolve(job),
  });

  const bounds = { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 71, z: 2 } };
  const request = { blueprintId: "farm_live", intent: "Build farm", siteBounds: bounds };
  const [first, dup] = await Promise.all([
    tool.handler(request, makeContext()),
    tool.handler(request, makeContext()),
  ]);
  assert.equal(first.status, "completed");
  const { jobId: firstId, note } = JSON.parse(first.content);
  assert.match(note, /automatically notified on completion or failure/);
  assert.match(note, /Do not poll blueprint__design\(operation:"status"\)/);
  await firstEntered.promise;

  // Query status while running — must show status:"running" without starting a second call.
  const midStatus = await tool.handler(
    { operation: "status", blueprintId: "farm_live" },
    makeContext()
  );
  assert.equal(midStatus.status, "completed");
  const midBody = JSON.parse(midStatus.content);
  assert.equal(midBody.job.status, "running");
  assert.equal(midBody.job.stage, "generating");
  const runningTail = formatBlueprintDesignJobsTail(await jobStore.list()) ?? "";
  assert.match(runningTail, /status=running \(stage=generating/);
  assert.match(runningTail, /Do not poll blueprint__design\(operation:"status"\)/);

  assert.equal(dup.status, "failed");
  assert.equal(dup.metadata?.errorCode, "design_already_running");
  assert.equal(dup.metadata?.jobId, firstId);
  assert.match(JSON.parse(dup.content).note, /Do not poll blueprint__design\(operation:"status"\)/);
  assert.equal(callCount, 1);

  // Release first call -> disconnects with ECONNRESET.
  firstGate.resolve();
  const disconnected = await terminal.promise;
  assert.equal(disconnected.errorCode, "provider_disconnected");
  assert.equal(disconnected.disconnected, true);
  assert.equal(disconnected.status, "disconnected");
  assert.equal(disconnected.stage, "generating");

  // Status query returns exact disconnect record; tail surfaces disconnected=true.
  const afterDiscStatus = await tool.handler(
    { operation: "status", jobId: firstId },
    makeContext()
  );
  assert.equal(afterDiscStatus.status, "completed");
  assert.equal(JSON.parse(afterDiscStatus.content).job.status, "disconnected");
  const discTail = formatBlueprintDesignJobsTail(await jobStore.list()) ?? "";
  assert.match(discTail, /status=disconnected/);
  assert.match(discTail, /disconnected=true/);

  // 2. Non-network exception is recorded cleanly as failed/subagent_exception.
  terminal = deferred<BlueprintDesignJobRecord>();
  const retryId = await startDesign(tool, { ...request, intent: "Retry" });
  const failure = await terminal.promise;
  assert.equal(failure.jobId, retryId);
  assert.equal(failure.status, "failed");
  assert.equal(failure.errorCode, "subagent_exception");
  assert.equal(failure.stage, "generating");
  assert.match(failure.errorMessage ?? "", /internal parser crash/);
  terminal = deferred<BlueprintDesignJobRecord>();
  const identicalRetry = await tool.handler({ ...request, intent: "Retry" }, makeContext());
  assert.equal(identicalRetry.status, "completed");
  const retryBody = JSON.parse(identicalRetry.content);
  assert.equal(retryBody.status, "running");
  assert.deepEqual(retryBody.previousFailure, {
    jobId: retryId,
    stage: "generating",
    errorCode: "subagent_exception",
    errorMessage: "internal parser crash",
  });
  await terminal.promise;
  terminal = deferred<BlueprintDesignJobRecord>();
  const differentRequest = await tool.handler(request, makeContext());
  assert.equal(differentRequest.status, "completed");
  assert.equal(JSON.parse(differentRequest.content).previousFailure, undefined);
  const providerAbort = await terminal.promise;
  assert.equal(providerAbort.status, "cancelled");
  assert.equal(providerAbort.errorMessage, "provider aborted the request");

  // 3. Simulated crash/restart: a persisted "running" job is reconciled honestly to "disconnected".
  await jobStore.save(
    parseBlueprintDesignJobRecord({
      jobId: "bpd_orphaned_1",
      blueprintId: "orphaned_bp",
      intent: "Build bridge",
      siteBounds: bounds,
      status: "running",
      stage: "generating",
      attemptsUsed: 1,
      startedAt: 40_000,
      updatedAt: 40_100,
    })
  );
  const recovered: BlueprintDesignJobRecord[] = [];
  const restarted = createBlueprintDesignSubagent({
    store,
    jobStore,
    model: gatingModel,
    modelName: "test-model",
    clock: () => 60_000,
    onJobCompleted: (job) => recovered.push(job),
  });
  const reconciled = await restarted.reconcileDisconnected();
  assert.equal(reconciled.find((job) => job.jobId === "bpd_orphaned_1")?.status, "disconnected");
  const orphanStatus = await restarted.tool.handler(
    { operation: "status", jobId: "bpd_orphaned_1" },
    makeContext()
  );
  assert.equal(orphanStatus.status, "completed");
  const orphanJob = JSON.parse(orphanStatus.content).job;
  assert.equal(orphanJob.status, "disconnected");
  assert.equal(orphanJob.errorCode, "runtime_disconnected");
  assert.equal(orphanJob.disconnected, true);

  // list_jobs surfaces all tracked jobs cleanly.
  const listed = await restarted.tool.handler(
    { operation: "list_jobs" },
    makeContext()
  );
  assert.equal(listed.status, "completed");
  const listBody = JSON.parse(listed.content);
  assert.ok(listBody.jobs.length >= 3);
  assert.deepEqual(recovered.map((job) => job.jobId), ["bpd_orphaned_1"]);
  assert.match(formatBlueprintDesignJobsTail(reconciled) ?? "", /orphaned_bp/);
});

test("the blueprint design tail expires terminal notices after 30 minutes", () => {
  const updatedAt = 1_000;
  for (const [status, now, visible] of [
    ["failed", undefined, true],
    ["failed", updatedAt - 1, true],
    ["failed", updatedAt, true],
    ["failed", updatedAt + 1_800_000, true],
    ["failed", updatedAt + 1_800_001, false],
    ["cancelled", updatedAt + 1_800_000, true],
    ["cancelled", updatedAt + 1_800_001, false],
    ["disconnected", updatedAt + 1_800_000, true],
    ["disconnected", updatedAt + 1_800_001, false],
    ["running", updatedAt + 1_800_001, true],
    ["completed", updatedAt, false],
  ] as const) {
    const job: BlueprintDesignJobRecord = {
      ...panelRequest, jobId: "architect-job", status, stage: "generating",
      startedAt: 500, updatedAt, attemptsUsed: 1,
    };
    const tail = formatBlueprintDesignJobsTail([job], now);
    const label = `${status} at ${now}`;
    if (visible) {
      assert.ok(tail?.includes(`job=architect-job blueprint=panel status=${status}`), label);
    } else {
      assert.equal(tail, undefined, label);
    }
  }
});

test("persisted terminal evidence round-trips and corrupt job fields are rejected on load", () => {
  const terminal = {
    ...panelRequest, jobId: "archived", status: "disconnected", stage: "persisting",
    startedAt: 10, updatedAt: 12, endedAt: 12, attemptsUsed: 1, disconnected: true,
    errorCode: "runtime_disconnected", errorMessage: "worker disconnected", recoveryNote: "Inspect stored revision",
  };
  assert.deepEqual(parseBlueprintDesignJobRecord(terminal), terminal);
  assert.throws(() => parseBlueprintDesignJobRecord(null), /designJob must be an object/);
  for (const [field, value] of [
    ["jobId", " "], ["status", "done"], ["stage", "saved"], ["attemptsUsed", -1],
    ["siteBounds", null], ["siteBounds", { min: null }], ["siteBounds", { min: { x: 0.5, y: 0, z: 0 } }],
    ["startedAt", null], ["updatedAt", NaN], ["endedAt", "now"], ["blueprintRevision", 0],
    ["disconnected", "yes"], ["errors", "unknown"], ["warnings", [" "]],
  ] as const) {
    assert.throws(() => parseBlueprintDesignJobRecord({ ...terminal, [field]: value }), new RegExp(field), field);
  }
});

test("status and list_jobs can inspect a full job history without restarting the architect", async () => {
  const jobs = createInMemoryBlueprintDesignJobStore();
  for (let index = 0; index < 34; index++) {
    await jobs.save({
      ...panelRequest, jobId: `archived_${index}`, status: "completed", stage: "finished",
      attemptsUsed: 1, startedAt: index, updatedAt: index, endedAt: index, blueprintRevision: index + 1,
    });
  }
  const { provider, requests } = fakeModel([]);
  const tool = createBlueprintDesignTool({ store: createInMemorySpatialBlueprintStore(), jobStore: jobs, model: provider, modelName: "test" });
  const list = await tool.handler({ operation: "list_jobs" }, makeContext());
  assert.equal(list.metadata?.jobCount, 32);
  const payload = JSON.parse(list.content);
  assert.equal(payload.jobs.length, 16);
  assert.equal(payload.activeCount, 0);
  assert.equal(payload.jobs[0].jobId, "archived_33");
  const latest = await tool.handler({ operation: "status" }, makeContext());
  assert.equal(JSON.parse(latest.content).job.blueprintRevision, 34);
  const pruned = await tool.handler({ operation: "status", jobId: "archived_0" }, makeContext());
  assert.equal(pruned.metadata?.errorCode, "not_found");
  assert.equal(formatBlueprintDesignJobsTail(await jobs.list()), undefined);
  assert.equal(requests.length, 0);
});

test("blueprint__design expands compact regions[] + point overrides with phaseId auto-binding and recovers from length truncation", async () => {
  const store = createInMemorySpatialBlueprintStore();
  let attempt = 0;
  const model: ModelProvider = {
    id: "compact-architect",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      attempt += 1;
      if (attempt === 1) {
        return {
          content: '{"title":"truncated',
          finishReason: "length",
          metadata: { providerId: "compact-architect", model: request.model },
        };
      }
      return {
        content: JSON.stringify({
          title: "Compact 3x3 hydrated farm",
          regions: [
            { min: [0, 71, 0], max: [2, 71, 2], expect: "farmland", phaseId: "p2_till" },
            { min: [0, 72, 0], max: [2, 72, 2], expect: "empty", phaseId: "p1_clear" },
          ],
          cells: [[1, 71, 1, "water", "p1_water"]],
          route: {
            phases: [
              { phaseId: "p1_clear", title: "Clear headroom", suggestedVantage: [-1, 72, 1] },
              { phaseId: "p1_water", title: "Center water", dependsOn: ["p1_clear"] },
              { phaseId: "p2_till", title: "Till 8 surrounding cells", dependsOn: ["p1_water"] },
            ],
            prerequisites: ["water_bucket", "wooden_hoe"],
          },
        }),
        finishReason: "stop",
        metadata: { providerId: "compact-architect", model: request.model },
      };
    },
  };
  const { tool, completed } = makeDesigner({
    store,
    model,
    modelName: "test-model",
    clock: () => 70_000,
  });
  await startDesign(tool,
    {
      blueprintId: "compact_farm",
      intent: "3x3 hydrated farm",
      siteBounds: { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 72, z: 2 } },
    },
    makeContext()
  );
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(job.attemptsUsed, 2);
  assert.equal(blueprint?.cells.length, 18); // 9 y=71 (8 farmland + 1 water) + 9 y=72 empty
  assert.deepEqual(blueprint.countsByExpect, { farmland: 8, water: 1, empty: 9 });
  assert.deepEqual(blueprint.route?.phases.map((phase) => phase.cells.length), [9, 1, 8]);
});

test("blueprint__design preserves region properties and replaces them at an explicit point override", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const design = {
    title: "Panel with a fixture",
    regions: [{
      min: [0, 0, 0], max: [1, 0, 0], expect: "panel", phaseId: "assembly",
      properties: { facing: "west", sealed: false },
    }],
    cells: [{
      x: 1, y: 0, z: 0, expect: "fixture", phaseId: "assembly",
      properties: { facing: "north", slots: 2 },
    }],
    route: { phases: [{ phaseId: "assembly", title: "Fit panels" }] },
  };
  const { tool, completed } = makeDesigner({
    store, model: fakeModel([JSON.stringify(design)]).provider, modelName: "test",
  });
  await startDesign(tool, {
    blueprintId: "panels",
    intent: "Design a panel and fixture",
    siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
  });
  assert.equal((await completed).job.status, "completed");
  const saved = await store.get("panels");
  assert.ok(saved);
  assert.deepEqual([...saved.cells].sort((a, b) => a.x - b.x), [
    { x: 0, y: 0, z: 0, expect: "panel", properties: { facing: "west", sealed: false } },
    { x: 1, y: 0, z: 0, expect: "fixture", properties: { facing: "north", slots: 2 } },
  ]);
});

test("supports 16x16 large blueprints with captured footing, codec round-trip, phase pagination, and compact batches", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const model: ModelProvider = {
    id: "large-architect",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return {
        content: JSON.stringify({
          title: "16x16 Two-Layer Building",
          regions: [
            { min: [0, 64, 0], max: [15, 64, 15], expect: "stone_bricks", phaseId: "p1_floor" },
            { min: [0, 65, 0], max: [15, 65, 15], expect: "empty", phaseId: "p2_walls" },
            { min: [0, 65, 0], max: [15, 65, 0], expect: "oak_planks", phaseId: "p2_walls" },
          ],
          cells: [
            {
              x: 7,
              y: 65,
              z: 0,
              expect: "oak_door",
              properties: { facing: "north", half: "lower" },
              phaseId: "p2_walls",
            },
          ],
          route: {
            phases: [
              { phaseId: "p1_floor", title: "Foundation 16x16", suggestedVantage: [0, 65, -1] },
              { phaseId: "p2_walls", title: "North wall + clearance", dependsOn: ["p1_floor"] },
            ],
            prerequisites: ["stone_bricks", "oak_planks", "oak_door"],
          },
        }),
        finishReason: "stop",
        metadata: { providerId: "large-architect", model: request.model },
      };
    },
  };

  // Site ground at y=63 solid, y=64 air so phase 1 cells are readyNow.
  const observed: SpatialBlueprintObservedCell[] = [];
  for (let x = 0; x < 16; x += 1) {
    for (let z = 0; z < 16; z += 1) {
      observed.push({ x, y: 63, z, status: "observed", actual: "dirt", empty: false });
      observed.push({ x, y: 64, z, status: "observed", actual: "empty", empty: true });
      observed.push({ x, y: 65, z, status: "observed", actual: "empty", empty: true });
    }
  }

  const { tool: designTool, completed } = makeDesigner({
    store,
    model,
    modelName: "test-model",
    readObservedRegion: async () => observed,
    clock: () => 80_000,
  });
  const [planTool] = createBlueprintTools({
    store,
    readObservedRegion: async () => observed,
    clock: () => 81_000,
  });

  await startDesign(designTool,
    {
      blueprintId: "hall_16x16",
      intent: "Build 16x16 hall",
      siteBounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 15, y: 65, z: 15 } },
    },
    makeContext()
  );
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(blueprint?.cells.length, 768);
  assert.equal(blueprint?.cells.filter(({ role }) => role === "subgrade").length, 256);

  // The ephemeral tail summarizes the full cell count.
  const tail = formatActiveBlueprintsTail(await store.list()) ?? "";
  assert.match(tail, /large blueprint: 768 cells persisted on disk/);
  assert.ok(tail.length < 600, `expected compact tail, got ${tail.length} chars`);

  // Codec round-trip preserves the door properties and captured footing.
  const saved = await store.get("hall_16x16");
  assert.ok(saved !== null);
  const encoded = DEFAULT_GENERIC_BLUEPRINT_CODEC.encode({
    blueprintId: saved.blueprintId,
    title: saved.title,
    bounds: saved.bounds,
    cells: saved.cells,
  });
  const decoded = DEFAULT_GENERIC_BLUEPRINT_CODEC.decode(encoded);
  assert.equal(decoded.cells.length, 768);
  assert.equal(decoded.cells.find(({ x, y, z }) => x === 0 && y === 63 && z === 0)?.role, "subgrade");
  const decodedDoor = decoded.cells.find((c) => c.x === 7 && c.y === 65 && c.z === 0);
  assert.deepEqual(decodedDoor?.properties, { facing: "north", half: "lower" });

  // operation:"get" truncates raw cells[] for >64 cells.
  const got = await planTool!.handler(
    { operation: "get", blueprintId: "hall_16x16" },
    makeContext()
  );
  assert.equal(got.status, "completed");
  const gotBody = JSON.parse(got.content);
  assert.equal(gotBody.blueprint.cellsTruncated, true);
  assert.equal(gotBody.blueprint.cells, undefined);

  // operation:"get_phase" paginates phase cells.
  const phasePage = await planTool!.handler(
    { operation: "get_phase", blueprintId: "hall_16x16", phaseId: "p1_floor", offset: 10, limit: 12 },
    makeContext()
  );
  assert.equal(phasePage.status, "completed");
  const pageBody = JSON.parse(phasePage.content);
  assert.equal(pageBody.phase.returned, 12);
  assert.equal(pageBody.phase.hasMore, true);

  // operation:"next_batch" returns a bounded batch of 6 reachable cells without context bloat.
  const nextBatch = await planTool!.handler(
    {
      operation: "next_batch",
      blueprintId: "hall_16x16",
      actorPosition: { x: 0.5, y: 65, z: -0.5 },
      maxCells: 6,
    },
    makeContext()
  );
  assert.equal(nextBatch.status, "completed", nextBatch.content);
  const batchBody = JSON.parse(nextBatch.content);
  assert.equal(batchBody.phase.phaseId, "p1_floor");
  assert.equal(batchBody.batch.length, 6);
  assert.equal(batchBody.phaseComplete, false);
});

test("blueprint__design recovers JSON emitted in reasoningContent and preserves validation repair after length truncation", async (t) => {
  const domainRejectingDesign = JSON.stringify({
    title: "Panel",
    cells: [[0, 0, 0, "bad_material", "assembly"]],
    route: { phases: [{ phaseId: "assembly", title: "Assemble" }] },
  });
  const cases = [
    {
      label: "valid JSON in reasoningContent with empty content completes on attempt 1",
      responses: [{ content: "", reasoningContent: panelDesign, finishReason: "stop" as const }],
      domainCheck: false,
      expectedStatus: "completed" as const,
      expectedAttempts: 1,
      expectedRepairMatch: null as RegExp | null,
      expectedErrorMatch: null as RegExp | null,
    },
    {
      label: "invalid JSON in reasoningContent with empty content triggers repair with empty-content guidance",
      responses: [
        { content: "", reasoningContent: '{"title":"Panel","cells":[[0,0,0,"panel","assembly"]],"route":{"phases":[]}}', finishReason: "stop" as const },
        panelDesign,
      ],
      domainCheck: false,
      expectedStatus: "completed" as const,
      expectedAttempts: 2,
      expectedRepairMatch: /left final content empty.*internal reasoning/i,
      expectedErrorMatch: null as RegExp | null,
    },
    {
      label: "length truncation on attempt 1 still grants a validation repair pass on attempt 3",
      responses: [
        { content: '{"title":"truncated', finishReason: "length" as const },
        domainRejectingDesign,
        panelDesign,
      ],
      domainCheck: true,
      expectedStatus: "completed" as const,
      expectedAttempts: 3,
      expectedRepairMatch: /forbidden_material/,
      expectedErrorMatch: null as RegExp | null,
    },
    {
      label: "domain error from reasoningContent with empty content asks for JSON in final content",
      responses: [
        { content: "", reasoningContent: domainRejectingDesign, finishReason: "stop" as const },
        panelDesign,
      ],
      domainCheck: true,
      expectedStatus: "completed" as const,
      expectedAttempts: 2,
      expectedRepairMatch: /forbidden_material[\s\S]*final response content/i,
      expectedErrorMatch: null as RegExp | null,
    },
    {
      label: "repeated length truncation stops cleanly at 5 bounded attempts",
      responses: [
        { content: "", reasoningContent: "thinking...", finishReason: "length" as const },
        { content: '{"title":"still truncated', finishReason: "length" as const },
        { content: '{"title":"truncated again', finishReason: "length" as const },
      ],
      domainCheck: false,
      expectedStatus: "failed" as const,
      expectedAttempts: 5,
      expectedRepairMatch: null as RegExp | null,
      expectedErrorMatch: /output_truncated/,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const { provider, requests } = fakeModel(row.responses);
      const { tool, completed } = makeDesigner({
        store,
        model: provider,
        modelName: "test",
        ...(row.domainCheck
          ? {
              domainSpec: {
                domainId: "test.voxel-3d",
                representation: "voxel-3d",
                designPrompt: "Avoid bad_material.",
                validateDesign: ({ cells }) =>
                  cells
                    .filter((cell) => cell.expect === "bad_material")
                    .map((cell) => ({
                      severity: "error" as const,
                      code: "forbidden_material",
                      message: "bad_material is not allowed",
                      cell: { x: cell.x, y: cell.y, z: cell.z },
                    })),
              },
            }
          : {}),
      });
      await startDesign(tool, panelRequest);
      const { job } = await completed;
      assert.equal(job.status, row.expectedStatus, job.errorMessage);
      assert.equal(job.attemptsUsed, row.expectedAttempts);
      assert.equal(requests.length, row.expectedAttempts);
      if (row.expectedRepairMatch !== null) {
        assert.match(requests.at(-1)!.messages.at(-1)!.content ?? "", row.expectedRepairMatch);
      }
      if (row.expectedErrorMatch !== null) {
        assert.equal(job.errorCode, "design_validation_failed");
        assert.match(job.errors?.[0] ?? "", row.expectedErrorMatch);
      } else {
        assert.equal((await store.get("panel"))?.title, "Panel");
      }
    });
  }
});

test("blueprint__design appends user-tail thinkingGuidance and repairThinkingGuidance with override and opt-out support", async (t) => {
  const cases = [
    {
      label: "default guidance appended at user tail",
      thinkingGuidance: undefined,
      repairThinkingGuidance: undefined,
      expectedInitialTail: DEFAULT_DESIGN_THINKING_GUIDANCE,
      expectedRepairTail:
        "Hidden reasoning ONLY (STRICT <=50 words, max 2 short sentences; NEVER self-debate or redesign).\n" +
        "Sentence 1: exact region/cell/phase change fixing each listed error.\n" +
        "Sentence 2: STOP thinking and emit the repaired JSON object immediately.",
    },
    {
      label: "custom guidance overrides defaults",
      thinkingGuidance: "Custom initial budget: 60 words max.",
      repairThinkingGuidance: "Custom repair budget: patch only broken lines.",
      expectedInitialTail: "Custom initial budget: 60 words max.",
      expectedRepairTail: "Custom repair budget: patch only broken lines.",
    },
    {
      label: "empty string opts out of guidance",
      thinkingGuidance: "",
      repairThinkingGuidance: "   ",
      expectedInitialTail: null,
      expectedRepairTail: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const store = createInMemorySpatialBlueprintStore();
      const { provider, requests } = fakeModel(["{}", panelDesign]);
      const { tool, completed } = makeDesigner({
        store,
        model: provider,
        modelName: "test",
        ...(row.thinkingGuidance === undefined ? {} : { thinkingGuidance: row.thinkingGuidance }),
        ...(row.repairThinkingGuidance === undefined ? {} : { repairThinkingGuidance: row.repairThinkingGuidance }),
      });
      await startDesign(tool, panelRequest);
      const { job } = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      assert.equal(requests.length, 2);

      const systemContent = requests[0]!.messages[0]!.content ?? "";
      const briefContent = requests[0]!.messages[1]!.content ?? "";
      const repairUserContent = requests[1]!.messages[3]!.content ?? "";

      assert.equal(systemContent.includes(DEFAULT_DESIGN_THINKING_GUIDANCE), false);
      assert.equal(systemContent.includes(DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE), false);

      if (row.expectedInitialTail === null) {
        assert.equal(briefContent.includes(DEFAULT_DESIGN_THINKING_GUIDANCE), false);
        assert.equal(briefContent.includes("Thinking budget"), false);
      } else {
        assert.ok(briefContent.endsWith(`\n\n${row.expectedInitialTail}`));
      }

      if (row.expectedRepairTail === null) {
        assert.equal(repairUserContent.includes(DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE), false);
        assert.equal(repairUserContent.includes("Thinking budget"), false);
      } else {
        assert.ok(repairUserContent.endsWith(`\n\n${row.expectedRepairTail}`));
      }
    });
  }
});

test("blueprint__design performs up to 4-attempt surgical repair in a cache-friendly 4-message window with 32KB draft preservation", async (t) => {
  const makePaddedDraft = (tag: string, expect: string, padLen: number) =>
    JSON.stringify({
      title: `Draft ${tag}`,
      note: `${tag}_${"x".repeat(padLen)}`,
      cells: [[0, 0, 0, expect, "assembly"]],
      route: { phases: [{ phaseId: "assembly", title: "Assemble" }] },
    });

  await t.test("preserves >6KB drafts across 4 attempts without growing past 4 messages", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const draft1 = makePaddedDraft("d1", "bad_1", 9_000);
    const draft2 = makePaddedDraft("d2", "bad_2", 10_000);
    const draft3 = makePaddedDraft("d3", "bad_3", 11_000);
    assert.ok(draft1.length > 9_000 && draft1.length < MAX_REPAIR_DRAFT_CHARS);

    const { provider, requests } = fakeModel([draft1, draft2, draft3, panelDesign]);
    const { tool, completed } = makeDesigner({
      store,
      model: provider,
      modelName: "test",
      domainSpec: {
        domainId: "test.repair",
        representation: "voxel-3d",
        designPrompt: "Use panel only.",
        validateDesign: ({ cells }) =>
          cells
            .filter((cell) => cell.expect !== "panel")
            .map((cell) => ({
              severity: "error" as const,
              code: `err_${cell.expect}`,
              message: `replace ${cell.expect} with panel`,
            })),
      },
    });

    await startDesign(tool, panelRequest);
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    assert.equal(job.attemptsUsed, 4);
    assert.equal(blueprint?.title, "Panel");
    assert.equal(requests.length, 4);

    // Attempt 1 is [sys, brief]; attempts 2..4 keep a fixed 4-message window.
    assert.equal(requests[0]!.messages.length, 2);
    for (const attemptIdx of [1, 2, 3]) {
      const msgs = requests[attemptIdx]!.messages;
      assert.equal(msgs.length, 4, `attempt ${attemptIdx + 1} must stay at 4 messages`);
      assert.equal(msgs[0]!.id, requests[0]!.messages[0]!.id);
      assert.equal(msgs[0]!.content, requests[0]!.messages[0]!.content);
      assert.equal(msgs[1]!.id, requests[0]!.messages[1]!.id);
      assert.equal(msgs[1]!.content, requests[0]!.messages[1]!.content);
      assert.equal(msgs[2]!.role, "assistant");
      assert.equal(msgs[3]!.role, "user");
    }

    // Each repair turn carries the full latest draft (>6KB) and replaces earlier drafts/errors.
    assert.equal(requests[1]!.messages[2]!.content, draft1);
    assert.match(requests[1]!.messages[3]!.content ?? "", /err_bad_1/);

    assert.equal(requests[2]!.messages[2]!.content, draft2);
    assert.match(requests[2]!.messages[3]!.content ?? "", /err_bad_2/);
    assert.equal((requests[2]!.messages[3]!.content ?? "").includes("err_bad_1"), false);

    assert.equal(requests[3]!.messages[2]!.content, draft3);
    assert.match(requests[3]!.messages[3]!.content ?? "", /err_bad_3/);
    assert.equal((requests[3]!.messages[3]!.content ?? "").includes("err_bad_2"), false);
  });

  await t.test("bounds oversized drafts at MAX_REPAIR_DRAFT_CHARS (32,000)", async () => {
    const store = createInMemorySpatialBlueprintStore();
    const hugeDraft = makePaddedDraft("huge", "bad_huge", 35_000);
    assert.ok(hugeDraft.length > MAX_REPAIR_DRAFT_CHARS);

    const { provider, requests } = fakeModel([hugeDraft, panelDesign]);
    const { tool, completed } = makeDesigner({
      store,
      model: provider,
      modelName: "test",
      domainSpec: {
        domainId: "test.repair",
        representation: "voxel-3d",
        designPrompt: "Use panel only.",
        validateDesign: ({ cells }) =>
          cells.some((c) => c.expect !== "panel")
            ? [{ severity: "error", code: "err_huge", message: "fix huge" }]
            : [],
      },
    });
    await startDesign(tool, panelRequest);
    const { job } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    assert.equal(requests[1]!.messages[2]!.content?.length, MAX_REPAIR_DRAFT_CHARS);
    assert.equal(requests[1]!.messages[2]!.content, hugeDraft.slice(0, MAX_REPAIR_DRAFT_CHARS));
  });
});

test("blueprint__design reuses recent failed drafts across jobs with bounds, TTL, eviction, and cleanup guards", async (t) => {
  const makeFailedDraft = (label: string) =>
    JSON.stringify({
      title: `Failed ${label}`,
      note: `prior draft for ${label} with enough length to exceed 100 characters cleanly`,
      cells: [[0, 0, 0, "bad_mat", "assembly"]],
      route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
    });
  const rejectBadMat: BlueprintDesignDomainSpec = {
    domainId: "test.reuse",
    representation: "voxel-3d",
    designPrompt: "Use panel.",
    validateDesign: ({ cells }) =>
      cells.some((c) => c.expect === "bad_mat")
        ? [{ severity: "error", code: "bad_material", message: "replace bad_mat with panel" }]
        : [],
  };

  function createSequencedDesigner(options: {
    store?: ReturnType<typeof createInMemorySpatialBlueprintStore>;
    responses: () => ModelResponse;
    clock: () => number;
    domainSpec?: BlueprintDesignDomainSpec;
    maxDurationMs?: number;
  }) {
    const requests: ModelRequest[] = [];
    let nextCompleted = deferred<{ job: BlueprintDesignJobRecord; blueprint?: SpatialBlueprintRecord }>();
    const store = options.store ?? createInMemorySpatialBlueprintStore();
    const handle = createBlueprintDesignSubagent({
      store,
      modelName: "test",
      clock: options.clock,
      ...(options.domainSpec === undefined ? {} : { domainSpec: options.domainSpec }),
      ...(options.maxDurationMs === undefined ? {} : { maxDurationMs: options.maxDurationMs }),
      model: {
        id: "sequenced",
        async generate(request) {
          requests.push(request);
          validateModelRequest(request);
          return options.responses();
        },
      },
      onJobCompleted(job, blueprint) {
        nextCompleted.resolve({ job, blueprint });
      },
    });
    return {
      ...handle,
      store,
      requests,
      async runJob(args: Record<string, unknown>) {
        nextCompleted = deferred();
        const jobId = await startDesign(handle.tool, args);
        const done = await nextCompleted.promise;
        return { jobId, ...done };
      },
    };
  }

  await t.test("reuses failed draft on matching blueprintId + siteBounds and clears after completion", async () => {
    let now = 10_000;
    const failedDraft = makeFailedDraft("reuse");
    assert.ok(failedDraft.length >= 100);
    const queue = [
      // Job 1 fails all 4 attempts with failedDraft.
      failedDraft, failedDraft, failedDraft, failedDraft,
      // Job 2 succeeds on attempt 1 (seeded from Job 1's draft).
      panelDesign,
      // Job 3 starts fresh after completion cleared the cache.
      panelDesign,
    ];
    let idx = 0;
    const d = createSequencedDesigner({
      clock: () => now,
      domainSpec: rejectBadMat,
      responses: () => ({
        content: queue[idx++] ?? panelDesign,
        finishReason: "stop",
        metadata: { providerId: "sequenced", model: "test" },
      }),
    });

    const job1 = await d.runJob(panelRequest);
    assert.equal(job1.job.status, "failed");
    assert.equal(d.requests.length, 4);

    now += 60_000;
    const job2 = await d.runJob(panelRequest);
    assert.equal(job2.job.status, "completed", job2.job.errorMessage);
    assert.equal(job2.job.attemptsUsed, 1);
    const seededRequest = d.requests[4]!;
    assert.equal(seededRequest.messages.length, 4);
    assert.equal(seededRequest.messages[2]!.content, failedDraft);
    assert.match(seededRequest.messages[3]!.content ?? "", /bad_material/);
    assert.ok((seededRequest.messages[3]!.content ?? "").endsWith(DEFAULT_DESIGN_REPAIR_THINKING_GUIDANCE));

    // Completion cleared the cached draft, so Job 3 starts fresh with 2 messages.
    const job3 = await d.runJob(panelRequest);
    assert.equal(job3.job.status, "completed");
    assert.equal(d.requests[5]!.messages.length, 2);
    await d.dispose();
  });

  await t.test("does not reuse on mismatched siteBounds, short drafts, or expired TTL", async () => {
    let now = 50_000;
    const failedDraft = makeFailedDraft("guards");
    const queue = [
      // Job 1: short draft (<100 chars) -> not cached.
      "{}", "{}", "{}", "{}",
      // Job 2: starts fresh (2 msgs), fails with full reusable draft -> cached.
      failedDraft, failedDraft, failedDraft, failedDraft,
      // Job 3: different siteBounds -> ignores cached draft (2 msgs), fails with short draft so cache for bp stays.
      "{}", "{}", "{}", "{}",
      // Job 4: original siteBounds after 15m+1ms -> expired, starts fresh (2 msgs) and succeeds.
      panelDesign,
    ];
    let idx = 0;
    const d = createSequencedDesigner({
      clock: () => now,
      domainSpec: rejectBadMat,
      responses: () => ({
        content: queue[idx++] ?? panelDesign,
        finishReason: "stop",
        metadata: { providerId: "sequenced", model: "test" },
      }),
    });

    await d.runJob(panelRequest);
    await d.runJob(panelRequest);
    assert.equal(d.requests[4]!.messages.length, 2, "short draft must not be cached");

    const altBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 0, z: 2 } };
    await d.runJob({ ...panelRequest, siteBounds: altBounds });
    assert.equal(d.requests[8]!.messages.length, 2, "mismatched siteBounds must not reuse");

    now += 15 * 60_000 + 1;
    const afterTtl = await d.runJob(panelRequest);
    assert.equal(afterTtl.job.status, "completed");
    assert.equal(d.requests[12]!.messages.length, 2, "expired cached draft must not reuse");
    await d.dispose();
  });

  await t.test("evicts oldest cached failed draft beyond 8 entries", async () => {
    let now = 100_000;
    let mode: "fail" | "succeed" = "fail";
    let currentLabel = "";
    const d = createSequencedDesigner({
      clock: () => now,
      domainSpec: rejectBadMat,
      responses: () => ({
        content: mode === "fail" ? makeFailedDraft(currentLabel) : panelDesign,
        finishReason: "stop",
        metadata: { providerId: "sequenced", model: "test" },
      }),
    });

    for (let i = 0; i < 9; i += 1) {
      currentLabel = `bp_${i}`;
      now += 1_000;
      const res = await d.runJob({ ...panelRequest, blueprintId: currentLabel });
      assert.equal(res.job.status, "failed");
    }

    mode = "succeed";
    const beforeBp0 = d.requests.length;
    await d.runJob({ ...panelRequest, blueprintId: "bp_0" });
    assert.equal(d.requests[beforeBp0]!.messages.length, 2, "bp_0 should have been evicted");

    const beforeBp1 = d.requests.length;
    await d.runJob({ ...panelRequest, blueprintId: "bp_1" });
    assert.equal(d.requests[beforeBp1]!.messages.length, 4, "bp_1 should still be cached");

    const beforeBp8 = d.requests.length;
    await d.runJob({ ...panelRequest, blueprintId: "bp_8" });
    assert.equal(d.requests[beforeBp8]!.messages.length, 4, "bp_8 should still be cached");
    await d.dispose();
  });

  await t.test("clears cached draft on cancel and on external store delete, and caches draft on repair timeout", async () => {
    let now = 200_000;
    const failedDraft = makeFailedDraft("cleanup");
    const store = createInMemorySpatialBlueprintStore();
    let call = 0;
    const d = createSequencedDesigner({
      store,
      clock: () => now,
      domainSpec: rejectBadMat,
      responses: () => {
        call += 1;
        // Calls 1..4: Job 1 fails with failedDraft.
        if (call <= 4) {
          return { content: failedDraft, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
        }
        // Call 5: Job 2 after cancel succeeds (must start fresh).
        if (call === 5) {
          return { content: panelDesign, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
        }
        // Calls 6..9: Job 3 revising saved rev 1 fails with failedDraft (cached with baseRevision=1).
        if (call <= 9) {
          return { content: failedDraft, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
        }
        // Call 10: Job 4 after store.delete succeeds (must start fresh).
        if (call === 10) {
          return { content: panelDesign, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
        }
        // Call 11: Job 5 attempt 1 produces failedDraft, then advances clock past deadline -> times out before attempt 2.
        if (call === 11) {
          now += 600_001;
          return { content: failedDraft, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
        }
        // Call 12: Job 6 reuses the draft captured before timeout and succeeds.
        return { content: panelDesign, finishReason: "stop", metadata: { providerId: "sequenced", model: "test" } };
      },
    });

    // 1. Fail, then cancel by blueprintId -> clears cached draft.
    const j1 = await d.runJob(panelRequest);
    assert.equal(j1.job.status, "failed");
    const cancelled = await d.tool.handler({ operation: "cancel", blueprintId: "panel" }, makeContext());
    assert.equal(cancelled.status, "completed");

    const j2 = await d.runJob(panelRequest);
    assert.equal(j2.job.status, "completed");
    assert.equal(d.requests[4]!.messages.length, 2, "cancel must clear cached draft");

    // 2. Fail a revision of existing blueprint, delete from store -> clears cached draft on next run.
    const j3 = await d.runJob(panelRequest);
    assert.equal(j3.job.status, "failed");
    assert.equal(await store.delete("panel"), true);
    const j4 = await d.runJob(panelRequest);
    assert.equal(j4.job.status, "completed");
    assert.equal(d.requests[9]!.messages.length, 2, "external delete must invalidate cached draft");

    // 3. Timeout after attempt 1 produced a reusable draft -> caches draft for Job 6.
    const j5 = await d.runJob(panelRequest);
    assert.equal(j5.job.status, "failed");
    assert.equal(j5.job.errorCode, "design_timeout");
    const j6 = await d.runJob(panelRequest);
    assert.equal(j6.job.status, "completed");
    assert.equal(d.requests[11]!.messages.length, 4, "timeout after draft must cache draft for reuse");
    await d.dispose();
  });
});

test("blueprint__design safely relaxes subagent JSON syntax, region bounds, duplicate cells, and null optionals while keeping strict checks", async (t) => {
  const siteBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 99, y: 5, z: 5 } };

  await t.test("accepts >64 regions (80 regions) up to MAX_DESIGN_REGIONS (160)", async () => {
    const regions = Array.from({ length: 80 }, (_, x) => ({
      min: [x, 0, 0],
      max: [x, 0, 0],
      expect: "panel",
      phaseId: "assembly",
    }));
    const { provider } = fakeModel([JSON.stringify({
      title: "80-region wall",
      regions,
      route: { phases: [{ phaseId: "assembly", title: "Assemble" }] },
    })]);
    const store = createInMemorySpatialBlueprintStore();
    const { tool, completed } = makeDesigner({ store, model: provider, modelName: "test" });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    assert.equal(blueprint?.cells.length, 80);
  });

  await t.test("strips trailing commas outside JSON strings while preserving string literals with escapes", async () => {
    const rawWithTrailingCommas = `{
      "title": "Quoted ,} and ,] with \\"escaped,}\\" and slash \\\\",
      "regions": [
        { "min": [0, 0, 0,], "max": [0, 0, 0], "expect": "panel", "phaseId": "assembly", },
      ],
      "route": {
        "phases": [
          { "phaseId": "assembly", "title": "Assemble", },
        ],
      },
    }`;
    const { provider } = fakeModel([rawWithTrailingCommas]);
    const store = createInMemorySpatialBlueprintStore();
    const { tool, completed } = makeDesigner({ store, model: provider, modelName: "test" });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    assert.equal(blueprint?.title, 'Quoted ,} and ,] with "escaped,}" and slash \\');
  });

  await t.test("auto-swaps reversed region min/max axes and still rejects out-of-bounds coordinates", async () => {
    const reversedValid = JSON.stringify({
      title: "Reversed box",
      regions: [{ min: [2, 3, 1], max: [0, 1, 2], expect: "panel", phaseId: "assembly" }],
      route: { phases: [{ phaseId: "assembly", title: "Assemble" }] },
    });
    const store = createInMemorySpatialBlueprintStore();
    const { tool, completed } = makeDesigner({
      store, model: fakeModel([reversedValid]).provider, modelName: "test",
    });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    // 3 * 3 * 2 = 18 cells across [0..2, 1..3, 1..2].
    assert.equal(blueprint?.cells.length, 18);
    assert.deepEqual(blueprint?.bounds, { min: { x: 0, y: 1, z: 1 }, max: { x: 2, y: 3, z: 2 } });

    const reversedOutOfBounds = JSON.stringify({
      title: "OOB reversed",
      regions: [{ min: [2, 0, 0], max: [-1, 0, 0], expect: "panel", phaseId: "assembly" }],
      route: { phases: [{ phaseId: "assembly", title: "Assemble" }] },
    });
    const oob = makeDesigner({
      store: createInMemorySpatialBlueprintStore(),
      model: fakeModel([reversedOutOfBounds]).provider,
      modelName: "test",
    });
    await startDesign(oob.tool, { ...panelRequest, siteBounds });
    const oobDone = await oob.completed;
    assert.equal(oobDone.job.status, "failed");
    assert.match(oobDone.job.errors?.[0] ?? "", /outside siteBounds/);
  });

  await t.test("resolves duplicate cells[] with last-write-wins semantics", async () => {
    const dupDesign = JSON.stringify({
      title: "Duplicate cells override",
      cells: [
        { x: 0, y: 0, z: 0, expect: "old_mat", properties: { facing: "south" }, phaseId: "p1_old" },
        { x: 0, y: 0, z: 0, expect: "new_mat", properties: { facing: "north" }, phaseId: "p2_new" },
        [1, 0, 0, "first_tuple", "p2_new"],
        [1, 0, 0, "second_tuple", "p2_new"],
      ],
      route: {
        phases: [
          { phaseId: "p1_old", title: "Overwritten phase" },
          { phaseId: "p2_new", title: "Final phase", dependsOn: ["p1_old"] },
        ],
      },
    });
    const store = createInMemorySpatialBlueprintStore();
    const { tool, completed } = makeDesigner({
      store, model: fakeModel([dupDesign]).provider, modelName: "test",
    });
    await startDesign(tool, { ...panelRequest, siteBounds });
    const { job, blueprint } = await completed;
    assert.equal(job.status, "completed", job.errorMessage);
    assert.deepEqual(
      [...(blueprint?.cells ?? [])].sort((a, b) => a.x - b.x),
      [
        { x: 0, y: 0, z: 0, expect: "new_mat", properties: { facing: "north" } },
        { x: 1, y: 0, z: 0, expect: "second_tuple" },
      ]
    );
    assert.deepEqual(blueprint?.route?.phases.map((p) => p.phaseId), ["p2_new"]);
  });

  await t.test("tolerates null for optional subagent JSON fields", async () => {
    const cases = [
      {
        label: "null note, cells, phaseId, properties, suggestedVantage, dependsOn, goal, prerequisites, warnings",
        payload: {
          title: "Nullable regions",
          note: null,
          regions: [
            { min: [0, 0, 0], max: [0, 0, 0], expect: "panel", phaseId: null, properties: null, role: null },
          ],
          cells: null,
          route: {
            phases: [{
              phaseId: "assembly",
              title: "Assemble",
              goal: null,
              note: null,
              dependsOn: null,
              suggestedVantage: null,
              cells: [{ x: 0, y: 0, z: 0 }],
            }],
            prerequisites: null,
            warnings: null,
          },
        },
      },
      {
        label: "null regions with null phaseId/properties on object and tuple cells",
        payload: {
          title: "Nullable cells",
          note: null,
          regions: null,
          cells: [
            { x: 0, y: 0, z: 0, expect: "panel", phaseId: null, properties: null, role: null },
            [1, 0, 0, "panel", null, null],
          ],
          route: {
            phases: [{
              phaseId: "assembly",
              title: "Assemble",
              dependsOn: null,
              suggestedVantage: null,
              cells: [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }],
            }],
          },
        },
      },
    ] as const;

    for (const row of cases) {
      const store = createInMemorySpatialBlueprintStore();
      const { tool, completed } = makeDesigner({
        store, model: fakeModel([JSON.stringify(row.payload)]).provider, modelName: "test",
      });
      await startDesign(tool, { ...panelRequest, siteBounds });
      const { job, blueprint } = await completed;
      assert.equal(job.status, "completed", `${row.label}: ${job.errorMessage}`);
      assert.equal(blueprint?.note, undefined, row.label);
      assert.equal(blueprint?.route?.phases[0]?.suggestedVantage, undefined, row.label);
      assert.equal(blueprint?.route?.phases[0]?.dependsOn, undefined, row.label);
    }
  });

  await t.test("still rejects genuinely broken JSON syntax with or without trailing commas", async () => {
    for (const [label, broken] of [
      ["syntax error without trailing comma", '{"title": invalid}'],
      ["syntax error remaining after trailing comma strip", '{"title": invalid, }'],
    ] as const) {
      const { tool, completed } = makeDesigner({
        store: createInMemorySpatialBlueprintStore(),
        model: fakeModel([broken]).provider,
        modelName: "test",
      });
      await startDesign(tool, panelRequest);
      const { job } = await completed;
      assert.equal(job.status, "failed", label);
      assert.match(job.errors?.[0] ?? "", /schema_error/, label);
    }
  });
});

test("effectiveSiteBounds guards downward expansion against hollow space below siteBounds.min.y", async (t) => {
  const siteBounds = { min: { x: 0, y: 68, z: 0 }, max: { x: 3, y: 70, z: 3 } };
  const obs = (
    x: number,
    y: number,
    z: number,
    actual: string | null,
    empty = actual === "empty" || actual === null,
    status = "observed"
  ): SpatialBlueprintObservedCell => ({ x, y, z, status, actual, empty });

  const cases = [
    {
      label: "hollow room (>=4 columns >=2 cells deep) blocks downward expansion and adds open-space note",
      observed: [
        // 4 columns open at both min.y - 1 (67) and min.y - 2 (66) via empty, null, "empty", and non-supporting
        obs(0, 67, 0, "empty", true), obs(0, 66, 0, "empty", true),
        obs(1, 67, 0, null, false), obs(1, 66, 0, "empty", false),
        obs(0, 67, 1, "leaves", false), obs(0, 66, 1, "leaves", false),
        obs(1, 67, 1, "empty", true), obs(1, 66, 1, null, true),
        // solid floor at y=65 (within min.y - 4) that would have pulled effectiveSiteBounds down
        obs(0, 65, 0, "stone", false),
        // stale and out-of-footprint observations are ignored
        obs(2, 67, 2, "empty", true, "stale"), obs(2, 66, 2, "empty", true, "stale"),
        obs(-1, 67, 0, "empty", true), obs(-1, 66, 0, "empty", true),
      ],
      expectedMinY: 68,
      expectedNote:
        "Observed open space (4 columns >= 2 cells deep) exists directly below siteBounds.min.y (68); keep all planned cells at y >= 68 and do not backfill the open space below.",
    },
    {
      label: "fewer than 4 hollow columns still expands downward to observed solid footing",
      observed: [
        // 3 columns 2-deep open
        obs(0, 67, 0, "empty", true), obs(0, 66, 0, "empty", true),
        obs(1, 67, 0, "empty", true), obs(1, 66, 0, "empty", true),
        obs(0, 67, 1, "leaves", false), obs(0, 66, 1, "empty", true),
        // 4th column only 1 cell deep (solid at y=66), so does not count as hollow
        obs(1, 67, 1, "empty", true), obs(1, 66, 1, "stone", false),
        // solid footing at y=65
        obs(2, 65, 2, "stone", false),
      ],
      expectedMinY: 65,
      expectedNote: null,
    },
    {
      label: "observed air and non-supporting cells only (no solid below min.y) do not lower footingY",
      observed: [
        obs(0, 67, 0, "empty", true), obs(0, 66, 0, "empty", true), obs(0, 65, 0, "empty", true),
        obs(1, 67, 0, "leaves", false), obs(1, 65, 0, "leaves", false),
      ],
      expectedMinY: 68,
      expectedNote: null,
    },
    {
      label: "shallow 1-cell air gap above solid ground still expands cleanly",
      observed: [
        ...[0, 1, 2, 3].flatMap((x) => [
          obs(x, 67, 0, "empty", true),
          obs(x, 66, 0, "stone", false),
        ]),
        obs(0, 67, 1, "empty", true),
        obs(0, 66, 1, "stone", false),
      ],
      expectedMinY: 66,
      expectedNote: null,
    },
    {
      label: "ground site with 2x2 solid ground quad and 4-col crater with observed floor expands downward",
      observed: [
        // 2x2 crater at (0..1, 0..1) open at y=67,66 with solid pit floor at y=65
        ...[0, 1].flatMap((x) => [0, 1].flatMap((z) => [
          obs(x, 67, z, "empty", true),
          obs(x, 66, z, "empty", true),
          obs(x, 65, z, "dirt", false),
        ])),
        // Solid ground mass across x=2..3, z=0..3 (contains multiple 2x2 quads, 8 solid cols >= 4 hollow cols)
        ...[2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => [
          obs(x, 68, z, "grass", false),
          obs(x, 67, z, "dirt", false),
        ])),
      ],
      expectedMinY: 65,
      expectedNote:
        "Observed ground pit (4 columns >= 2 cells deep) with solid floor down to y=65; siteBounds.min.y expanded from 68 to 65 so observed pit cells can be backfilled from the floor up.",
    },
    {
      label: "ground site next to a 4-col cliff drop-off without observed pit floor stays guarded",
      observed: [
        // 4 hollow cols without solid floor at y=65..64
        ...[0, 1].flatMap((x) => [0, 1].flatMap((z) => [
          obs(x, 67, z, "empty", true),
          obs(x, 66, z, "empty", true),
          obs(x, 65, z, "empty", true),
          obs(x, 64, z, "empty", true),
        ])),
        // Solid ground quad beside the cliff plus an unrelated solid footing at y=65 under solid ground
        ...[2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => [
          obs(x, 68, z, "grass", false),
          obs(x, 67, z, "dirt", false),
          obs(x, 65, z, "stone", false),
        ])),
      ],
      expectedMinY: 68,
      expectedNote:
        "Observed open space (4 columns >= 2 cells deep) exists directly below siteBounds.min.y (68); keep all planned cells at y >= 68 and do not backfill the open space below.",
    },
    {
      label: "elevated roof over a 1-wide walled hollow room with observed floor stays guarded (no 2x2 solid quad)",
      observed: [
        // Perimeter 1-wide walls at x=0|3 or z=0|3 (12 cols, no 2x2 solid quad)
        ...[0, 1, 2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => {
          const isWall = x === 0 || x === 3 || z === 0 || z === 3;
          return isWall
            ? [obs(x, 68, z, "wall", false), obs(x, 67, z, "wall", false), obs(x, 66, z, "wall", false)]
            : [obs(x, 67, z, "empty", true), obs(x, 66, z, "empty", true), obs(x, 65, z, "floor", false)];
        })),
      ],
      expectedMinY: 68,
      expectedNote:
        "Observed open space (4 columns >= 2 cells deep) exists directly below siteBounds.min.y (68); keep all planned cells at y >= 68 and do not backfill the open space below.",
    },
    {
      label: "ground site with 4-col crater and deeper buried stone stops footingY at exposed pit floor (65), not buried stone (64)",
      observed: [
        ...[0, 1].flatMap((x) => [0, 1].flatMap((z) => [
          obs(x, 67, z, "empty", true),
          obs(x, 66, z, "empty", true),
          obs(x, 65, z, "dirt", false),
          obs(x, 64, z, "stone", false),
        ])),
        ...[2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => [
          obs(x, 68, z, "grass", false),
          obs(x, 67, z, "dirt", false),
          obs(x, 66, z, "stone", false),
          obs(x, 64, z, "stone", false),
        ])),
      ],
      expectedMinY: 65,
      expectedNote:
        "Observed ground pit (4 columns >= 2 cells deep) with solid floor down to y=65; siteBounds.min.y expanded from 68 to 65 so observed pit cells can be backfilled from the floor up.",
    },
    {
      label: "solid flat ground with buried deeper strata expands at most to min.y - 1 (67), ignoring y=66..64",
      observed: [0, 1, 2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => [
        obs(x, 68, z, "grass", false),
        obs(x, 67, z, "dirt", false),
        obs(x, 66, z, "stone", false),
        obs(x, 64, z, "stone", false),
      ])),
      expectedMinY: 67,
      expectedNote: null,
      expectedCellCount: 2,
    },
    {
      label: "solid min.y surface with unobserved min.y - 1 ignores deeper buried stone at y=65",
      observed: [0, 1, 2, 3].flatMap((x) => [0, 1, 2, 3].flatMap((z) => [
        obs(x, 68, z, "grass", false),
        obs(x, 65, z, "stone", false),
      ])),
      expectedMinY: 68,
      expectedNote: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const expectedBounds = { min: { x: 0, y: row.expectedMinY, z: 0 }, max: siteBounds.max };
      const design = JSON.stringify({
        title: "Roof span",
        cells: [[0, 68, 0, "slab", "roof"]],
        route: { phases: [{ phaseId: "roof", title: "Place roof" }] },
      });
      const { provider, requests } = fakeModel([design]);
      const { tool, completed } = makeDesigner({
        store: createInMemorySpatialBlueprintStore(),
        model: provider,
        modelName: "test",
        readObservedRegion: async () => row.observed,
        domainSpec: {
          domainId: "test.geometry",
          representation: "voxel-3d",
          designPrompt: "Place roof cleanly.",
          nonSupportingLabels: ["leaves"],
          validateDesign: ({ siteBounds: validatedBounds }) => {
            assert.deepEqual(validatedBounds, expectedBounds);
            return [];
          },
        },
      });
      await startDesign(tool, {
        blueprintId: "roof_span",
        intent: "Build an elevated roof span",
        siteBounds,
      });
      const { job, blueprint } = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      assert.equal(blueprint?.cells.length, "expectedCellCount" in row ? row.expectedCellCount : 1);
      const brief = requests[0]!.messages[1]!.content ?? "";
      assert.ok(
        brief.includes(`Site bounds: min=(0,${row.expectedMinY},0) max=(3,70,3)`),
        `expected effective min.y=${row.expectedMinY} in brief`
      );
      if (row.expectedNote !== null) {
        assert.ok(brief.includes(row.expectedNote), `expected open-space note in brief:\n${brief}`);
      } else {
        assert.ok(!brief.includes("Observed open space"), `unexpected open-space note in brief:\n${brief}`);
      }
    });
  }
});

test("revising an existing blueprintId injects a compact revision summary while brand-new designs omit it", async (t) => {
  const siteBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 15, y: 2, z: 1 } };
  const makeDesign = JSON.stringify({
    title: "Revised panel",
    cells: [[0, 0, 0, "panel", "assembly"]],
    route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
  });

  // 14 distinct solid materials (with tie between mat_b and mat_c) plus empty cells
  const richCells = [
    ...Array.from({ length: 14 }, (_, idx) => {
      const label = `mat_${String.fromCharCode(97 + idx)}`;
      const count = idx === 0 ? 5 : idx <= 2 ? 3 : 1;
      return Array.from({ length: count }, (__, offset) => ({
        x: idx,
        y: 0,
        z: offset,
        expect: label,
      }));
    }).flat(),
    { x: 0, y: 1, z: 0, expect: "empty" },
    { x: 1, y: 1, z: 0, expect: "empty" },
  ];
  const richCountsByExpect: Record<string, number> = { empty: 2 };
  for (const c of richCells) {
    if (c.expect !== "empty") {
      richCountsByExpect[c.expect] = (richCountsByExpect[c.expect] ?? 0) + 1;
    }
  }
  const richRecord: SpatialBlueprintRecord = {
    blueprintId: "workshop",
    revision: 2,
    status: "in_progress",
    title: "Cedar Workshop",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 13, y: 1, z: 4 } },
    cells: richCells,
    solidCount: richCells.length - 2,
    emptyCount: 2,
    countsByExpect: richCountsByExpect,
    progress: {
      blueprintId: "workshop",
      revision: 2,
      status: "in_progress",
      totalCells: richCells.length,
      matchedCells: 15,
      missingCells: 5,
      misplacedCells: 2,
      unobservedCells: 2,
      phases: Array.from({ length: 10 }, (_, idx) => ({
        phaseId: `p${idx + 1}`,
        title: `Phase ${idx + 1}`,
        status: idx < 5 ? ("completed" as const) : ("pending" as const),
        total: 4,
        matched: idx < 5 ? 4 : 1,
        missing: idx < 5 ? 0 : 3,
        misplaced: 0,
        unobserved: 0,
      })),
      updatedAt: 1000,
    },
    updatedAt: 1000,
  };

  const emptyOnlyRecord: SpatialBlueprintRecord = {
    blueprintId: "clearing_pad",
    revision: 1,
    title: "Clearing Pad",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
    cells: [
      { x: 0, y: 0, z: 0, expect: "empty" },
      { x: 1, y: 0, z: 0, expect: "empty" },
    ],
    solidCount: 0,
    emptyCount: 2,
    countsByExpect: { empty: 2 },
    updatedAt: 1000,
  };

  const noPhasesRecord: SpatialBlueprintRecord = {
    blueprintId: "small_pad",
    revision: 1,
    status: "planned",
    title: "Small Pad",
    bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
    cells: [
      { x: 0, y: 0, z: 0, expect: "timber" },
      { x: 1, y: 0, z: 0, expect: "stone" },
    ],
    solidCount: 2,
    emptyCount: 0,
    countsByExpect: { timber: 1, stone: 1 },
    progress: {
      blueprintId: "small_pad",
      revision: 1,
      status: "planned",
      totalCells: 2,
      matchedCells: 1,
      missingCells: 1,
      misplacedCells: 0,
      unobservedCells: 0,
      phases: [],
      updatedAt: 1000,
    },
    updatedAt: 1000,
  };

  const cases = [
    {
      label: "brand-new blueprintId omits existing summary",
      blueprintId: "brand_new",
      seed: null as SpatialBlueprintRecord | null,
      mustInclude: [] as readonly string[],
      mustExclude: ["Existing blueprint being revised", "Revision scope:"],
    },
    {
      label: "existing blueprint with >12 materials, progress, and >8 phases injects compact summary",
      blueprintId: "workshop",
      seed: richRecord,
      mustInclude: [
        'Existing blueprint being revised (revision 2, status=in_progress): "Cedar Workshop"',
        `Existing bounds: min=(0,0,0) max=(13,1,4) | cells=${richCells.length} (solid=${richCells.length - 2}, empty=2)`,
        "Existing material totals: mat_a x5, mat_b x3, mat_c x3, mat_d x1, mat_e x1, mat_f x1, mat_g x1, mat_h x1, mat_i x1, mat_j x1, mat_k x1, mat_l x1 (+2 more)",
        `Existing progress: matched=15/${richCells.length} (missing=5, misplaced=2, unobserved=2)`,
        "Existing phases: p1: 4/4, p2: 4/4, p3: 4/4, p4: 4/4, p5: 4/4, p6: 1/4, p7: 1/4, p8: 1/4 (+2 more)",
        "Revision scope: preserve the existing footprint, elevation, material scale, and already-matched structure unless Design intent explicitly requests changing them; apply only the requested revision.",
      ],
      mustExclude: ["empty x2", "mat_m", "p9:"],
    },
    {
      label: "existing empty-only blueprint without status or progress defaults status=planned and omits empty lines",
      blueprintId: "clearing_pad",
      seed: emptyOnlyRecord,
      mustInclude: [
        'Existing blueprint being revised (revision 1, status=planned): "Clearing Pad"',
        "Existing bounds: min=(0,0,0) max=(1,0,0) | cells=2 (solid=0, empty=2)",
        "Revision scope: preserve the existing footprint, elevation, material scale, and already-matched structure unless Design intent explicitly requests changing them; apply only the requested revision.",
      ],
      mustExclude: ["Existing material totals:", "Existing progress:", "Existing phases:"],
    },
    {
      label: "existing blueprint with <=12 materials and empty phases omits overflow and phases line",
      blueprintId: "small_pad",
      seed: noPhasesRecord,
      mustInclude: [
        'Existing blueprint being revised (revision 1, status=planned): "Small Pad"',
        "Existing material totals: stone x1, timber x1",
        "Existing progress: matched=1/2 (missing=1, misplaced=0, unobserved=0)",
      ],
      mustExclude: ["(+", "Existing phases:"],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const store = createInMemorySpatialBlueprintStore();
      if (row.seed !== null) {
        await store.save(row.seed);
      }
      const { provider, requests } = fakeModel([makeDesign]);
      const { tool, completed } = makeDesigner({
        store,
        model: provider,
        modelName: "test",
      });
      await startDesign(tool, {
        blueprintId: row.blueprintId,
        intent: "Swap the entrance door",
        siteBounds,
      });
      const { job } = await completed;
      assert.equal(job.status, "completed", job.errorMessage);
      const brief = requests[0]!.messages[1]!.content ?? "";
      for (const expected of row.mustInclude) {
        assert.ok(brief.includes(expected), `expected "${expected}" in brief:\n${brief}`);
      }
      for (const forbidden of row.mustExclude) {
        assert.ok(!brief.includes(forbidden), `did not expect "${forbidden}" in brief:\n${brief}`);
      }
    });
  }
});

test("blueprint__design prunes buried unobserved subgrade before validation while keeping observed pits and excavated basins", async () => {
  const siteBounds = { min: { x: 0, y: 76, z: 0 }, max: { x: 2, y: 81, z: 0 } };
  // Column x=0: intact solid grass at y=80 (y=76..79 unobserved) -> subgrade at y=76..79 must be pruned
  // Column x=1: observed pit at y=79..78 with observed dirt floor at y=77 (y=76 unobserved) -> y=79..77 kept, y=76 pruned
  // Column x=2: observed grass at y=80, planned fluid "water" at y=80 -> excavated basin floor y=79 kept
  const observed: readonly SpatialBlueprintObservedCell[] = [
    { x: 0, y: 80, z: 0, status: "observed", actual: "grass", empty: false },
    { x: 1, y: 80, z: 0, status: "observed", actual: "empty", empty: true },
    { x: 1, y: 79, z: 0, status: "observed", actual: "empty", empty: true },
    { x: 1, y: 78, z: 0, status: "observed", actual: "empty", empty: true },
    { x: 1, y: 77, z: 0, status: "observed", actual: "dirt", empty: false },
    { x: 2, y: 80, z: 0, status: "observed", actual: "grass", empty: false },
  ];
  const draft = JSON.stringify({
    title: "Pit-backfilled farm strip",
    regions: [
      { min: [0, 76, 0], max: [2, 79, 0], expect: "dirt", role: "subgrade", phaseId: "p1_fill" },
      { min: [0, 80, 0], max: [1, 80, 0], expect: "farmland", phaseId: "p3_till" },
    ],
    cells: [
      [2, 80, 0, "water", "p2_water"],
    ],
    route: {
      phases: [
        { phaseId: "p1_fill", title: "Fill pits" },
        { phaseId: "p2_water", title: "Pour water", dependsOn: ["p1_fill"] },
        { phaseId: "p3_till", title: "Till soil", dependsOn: ["p2_water"] },
      ],
    },
  });
  let validatedKeys: string[] = [];
  const { provider } = fakeModel([draft]);
  const { tool, completed } = makeDesigner({
    store: createInMemorySpatialBlueprintStore(),
    model: provider,
    modelName: "test",
    readObservedRegion: async () => observed,
    domainSpec: {
      domainId: "test.geometry",
      representation: "voxel-3d",
      designPrompt: "Keep ground solid.",
      fluidLabels: ["water"],
      nonSupportingLabels: ["water"],
      validateDesign: ({ cells }) => {
        validatedKeys = cells.map(({ x, y, z, expect }) => `${x},${y},${z}:${expect}`).sort();
        return [];
      },
    },
  });
  await startDesign(tool, { blueprintId: "farm_strip", intent: "Backfill pits and build farm", siteBounds });
  const { job } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  // Buried unobserved x=0 y=76..79 and x=1 y=76 were pruned before validateDesign;
  // observed pit x=1 y=77..79 and excavated basin support x=2 y=76..79 remain.
  assert.ok(!validatedKeys.some((k) => k.startsWith("0,7")), `expected buried x=0 subgrade pruned: ${validatedKeys}`);
  assert.ok(!validatedKeys.includes("1,76,0:dirt"), `expected buried x=1 y=76 pruned: ${validatedKeys}`);
  assert.ok(validatedKeys.includes("1,79,0:dirt") && validatedKeys.includes("1,78,0:dirt") && validatedKeys.includes("1,77,0:dirt"));
  assert.ok(validatedKeys.includes("2,79,0:dirt") && validatedKeys.includes("2,80,0:water"));

  // Empty phase caused by pruning all its buried subgrade cells is dropped and downstream dependsOn remapped.
  const draftAllBuriedPhase = JSON.stringify({
    title: "All-buried phase remap",
    regions: [
      { min: [0, 76, 0], max: [0, 79, 0], expect: "dirt", role: "subgrade", phaseId: "p1_buried" },
    ],
    cells: [[0, 80, 0, "cobble", "p2_top"]],
    route: {
      phases: [
        { phaseId: "p1_buried", title: "Buried" },
        { phaseId: "p2_top", title: "Top", dependsOn: ["p1_buried"] },
      ],
    },
  });
  const { provider: p2 } = fakeModel([draftAllBuriedPhase]);
  const { tool: tool2, completed: completed2 } = makeDesigner({
    store: createInMemorySpatialBlueprintStore(),
    model: p2,
    modelName: "test",
    readObservedRegion: async () => [{ x: 0, y: 80, z: 0, status: "observed", actual: "grass", empty: false }],
  });
  await startDesign(tool2, { blueprintId: "remap_strip", intent: "Place top slab", siteBounds });
  const res2 = await completed2;
  assert.equal(res2.job.status, "completed", res2.job.errorMessage);
  assert.deepEqual(res2.blueprint?.route?.phases.map((p) => p.phaseId), ["p2_top"]);
  assert.equal(res2.blueprint?.route?.phases[0]?.dependsOn, undefined);
});

test("blueprint__design runs optional domainSpec.normalizeDesign before validateDesign", async () => {
  const siteBounds = { min: { x: 0, y: 78, z: 0 }, max: { x: 1, y: 80, z: 0 } };
  const observed: SpatialBlueprintObservedCell[] = [
    { x: 0, y: 78, z: 0, status: "observed", actual: "stone", empty: false },
    { x: 0, y: 79, z: 0, status: "observed", actual: "empty", empty: true },
    { x: 0, y: 80, z: 0, status: "observed", actual: "empty", empty: true },
  ];
  const draft = JSON.stringify({
    title: "Normalized footing",
    cells: [[0, 80, 0, "cobble", "p1_base"]],
    route: { phases: [{ phaseId: "p1_base", title: "Base" }] },
  });
  let sawNormalizedBeforeValidate = false;
  const { provider } = fakeModel([draft]);
  const { tool, completed } = makeDesigner({
    store: createInMemorySpatialBlueprintStore(),
    model: provider,
    modelName: "test",
    readObservedRegion: async () => observed,
    domainSpec: {
      domainId: "test.normalize",
      representation: "voxel-3d",
      designPrompt: "Fill pits.",
      normalizeDesign: ({ cells, route }) => {
        const fill = { x: 0, y: 79, z: 0, expect: "dirt", role: "subgrade" as const };
        return {
          cells: [fill, ...cells],
          route: {
            ...route,
            phases: route.phases.map((phase, index) =>
              index === 0 ? { ...phase, cells: [{ x: 0, y: 79, z: 0 }, ...phase.cells] } : phase
            ),
          },
        };
      },
      validateDesign: ({ cells, phases }) => {
        sawNormalizedBeforeValidate =
          cells.some((c) => c.x === 0 && c.y === 79 && c.z === 0 && c.role === "subgrade") &&
          (phases?.[0]?.cells.some((c) => c.x === 0 && c.y === 79 && c.z === 0) ?? false);
        return sawNormalizedBeforeValidate
          ? []
          : [{ code: "missing_fill", severity: "error", message: "missing normalized subgrade" }];
      },
    },
  });
  await startDesign(tool, { blueprintId: "norm_test", intent: "Build base", siteBounds });
  const { job, blueprint } = await completed;
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(sawNormalizedBeforeValidate, true);
  assert.equal(blueprint?.cells.some((c) => c.x === 0 && c.y === 79 && c.z === 0 && c.role === "subgrade"), true);
});
