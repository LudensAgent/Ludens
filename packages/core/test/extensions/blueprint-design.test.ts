import assert from "node:assert/strict";
import test from "node:test";

import {
  BLUEPRINT_TOOL_NAMES,
  DEFAULT_GENERIC_BLUEPRINT_CODEC,
  createBlueprintDesignTool,
  createBlueprintTools,
  createInMemoryBlueprintDesignJobStore,
  createInMemorySpatialBlueprintStore,
  formatActiveBlueprintsTail,
  formatBlueprintDesignJobsTail,
  parseBlueprintDesignJobRecord,
  parseSpatialBlueprintRecord,
  type BlueprintDesignDomainSpec,
  type SpatialBlueprintObservedCell,
} from "@ludens/core/extensions";
import type { ModelProvider } from "@ludens/core/providers";
import type { ModelRequest, ModelResponse } from "@ludens/core/protocol";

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

function fakeModel(responses: readonly string[]): {
  readonly provider: ModelProvider;
  readonly requests: ModelRequest[];
} {
  const requests: ModelRequest[] = [];
  let index = 0;
  const provider: ModelProvider = {
    id: "fake-architect",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      const content = responses[Math.min(index, responses.length - 1)] ?? "";
      index += 1;
      return {
        content,
        finishReason: "stop",
        metadata: { providerId: "fake-architect", model: request.model },
      };
    },
  };
  return { provider, requests };
}

test("exposes all operations and inputs within the prefix budget", () => {
  const tool = createBlueprintDesignTool({
    store: createInMemorySpatialBlueprintStore(), model: fakeModel([]).provider, modelName: "test",
  });
  const properties = tool.parameters.properties as Record<string, { enum?: string[] }>;
  assert.deepEqual(properties.operation?.enum, ["design", "status", "list_jobs"]);
  assert.deepEqual(Object.keys(properties).sort(), [
    "operation", "jobId", "blueprintId", "intent", "siteBounds", "availableMaterials",
    "constraints", "actorPosition",
  ].sort());
  assert.match(tool.description, /one synchronous call/i);
  assert.match(tool.description, /16384 cells/);
  assert.match(tool.description, /route\.phases/);
  const chars = JSON.stringify(tool).length;
  assert.ok(chars <= 1800, `tool definition is ${chars} characters`);
});

test("blueprint__design preserves reasoning and the output budget on initial and repair requests", async () => {
  const validDesign = JSON.stringify({
    title: "Panel",
    cells: [[0, 0, 0, "panel", "assembly"]],
    route: { phases: [{ phaseId: "assembly", title: "Place panel" }] },
  });
  for (const [label, reasoning] of [
    ["explicit effort", { enabled: true, effort: "high" }],
    ["disabled", { enabled: false }],
    ["provider default", undefined],
  ] as const) {
    const { provider, requests } = fakeModel(["{}", validDesign]);
    const tool = createBlueprintDesignTool({
      store: createInMemorySpatialBlueprintStore(), model: provider, modelName: "test", reasoning,
    });
    const result = await tool.handler({
      blueprintId: "panel",
      intent: "Design one panel",
      siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } },
    }, makeContext());
    assert.equal(result.status, "completed", `${label}: ${result.content}`);
    assert.equal(requests.length, 2, label);
    requests.forEach((request, index) => {
      const attempt = `${label}, attempt ${index + 1}`;
      if (reasoning === undefined) {
        assert.equal(Object.hasOwn(request, "reasoning"), false, attempt);
      } else {
        assert.deepEqual(request.reasoning, reasoning, attempt);
      }
      assert.equal(request.maxOutputTokens, 12_288, attempt);
    });
  }
});

test("the architect's compact example saves a multi-material layout with clear standing space in every phase", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const tool = createBlueprintDesignTool({
    store,
    modelName: "test",
    model: {
      id: "example-reader",
      async generate(request) {
        const prompt = request.messages.find((message) => message.role === "system")?.content;
        const example = prompt?.split("\n").find((line) => line.startsWith("{"));
        assert.ok(example, "expected a compact JSON example in the system prompt");
        return {
          content: example,
          finishReason: "stop",
          metadata: { providerId: "example-reader", model: request.model },
        };
      },
    },
  });
  const result = await tool.handler({
    blueprintId: "example",
    intent: "Verify the illustrated construction route",
    siteBounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 20, y: 76, z: 30 } },
  }, makeContext());
  assert.equal(result.status, "completed", result.content);
  const saved = await store.get("example");
  assert.ok(saved?.route);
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
});

test("blueprint__design invokes isolated subagent with domainPrompt, repairs domain errors once, and saves resumable route", async () => {
  const store = createInMemorySpatialBlueprintStore();
  let changedCalls = 0;
  const domainSpec: BlueprintDesignDomainSpec = {
    domainId: "test.voxel-3d",
    representation: "voxel-3d",
    designPrompt: "RULE: Every plot cell must include at least one water source cell.",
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
    { x: 1, y: 71, z: 0, status: "observed", actual: "empty", empty: true },
  ];
  const { provider, requests } = fakeModel([firstBadDesign, secondValidDesign]);

  const designTool = createBlueprintDesignTool({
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

  const result = await designTool.handler(
    {
      blueprintId: "farm_1",
      intent: "Design a tiny hydrated plot",
      siteBounds: { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 71, z: 1 } },
      availableMaterials: ["water_bucket", "hoe"],
      constraints: ["compact"],
    },
    makeContext()
  );

  assert.equal(result.status, "completed", result.content);
  assert.equal(requests.length, 2, "expected 1 initial attempt + 1 repair attempt");
  assert.match(requests[0]!.messages[0]!.content ?? "", /RULE: Every plot cell/);
  assert.match(requests[0]!.messages[1]!.content ?? "", /Observed materials: dirt:2/);
  assert.match(requests[1]!.messages.at(-1)!.content ?? "", /missing_water/);
  assert.equal(changedCalls, 1);

  const payload = JSON.parse(result.content);
  assert.equal(payload.designed, true);
  assert.equal(payload.attemptsUsed, 2);
  assert.equal(payload.status, "planned");
  assert.equal(payload.route.phases.length, 2);
  assert.deepEqual(payload.route.prerequisites, ["water_bucket", "hoe"]);
  assert.ok(payload.route.warnings.some((w: string) => w.includes("rim_advisory")));
  assert.equal(payload.initialReconciliation.resumePhase.phaseId, "p1_clear_water");

  // Stored record round-trips strictly through parseSpatialBlueprintRecord.
  const saved = await store.get("farm_1");
  assert.ok(saved !== null);
  const reparsed = parseSpatialBlueprintRecord(saved);
  assert.equal(reparsed.status, "planned");
  assert.equal(reparsed.route?.phases.length, 2);
});

test("blueprint__design fails cleanly without saving if subagent still violates domain rules after repair", async () => {
  const store = createInMemorySpatialBlueprintStore();
  const badJson = JSON.stringify({
    title: "Out of bounds",
    cells: [{ x: 99, y: 70, z: 0, expect: "stone" }],
    route: {
      phases: [{ phaseId: "p1", title: "Place", cells: [{ x: 99, y: 70, z: 0 }] }],
    },
  });
  const { provider } = fakeModel([badJson, badJson]);
  const tool = createBlueprintDesignTool({
    store,
    model: provider,
    modelName: "test-model",
  });
  const result = await tool.handler(
    {
      blueprintId: "bad_bp",
      intent: "Build stone",
      siteBounds: { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 72, z: 2 } },
    },
    makeContext()
  );
  assert.equal(result.status, "failed");
  assert.equal(await store.get("bad_bp"), null);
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

  // Pause mid-build (e.g. nightfall detour) and verify tail reflects PAUSED + route.
  const paused = await planTool!.handler(
    { operation: "pause", blueprintId: "route_bp", reason: "need bucket" },
    makeContext()
  );
  assert.equal(paused.status, "completed");
  const pausedTail = formatActiveBlueprintsTail(await store.list()) ?? "";
  assert.match(pausedTail, /\[PAUSED: need bucket\]/);
  assert.match(pausedTail, /route: p1_water\(1\) -> p2_till\(1\)/);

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
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let callCount = 0;
  const gatingModel: ModelProvider = {
    id: "gating-architect",
    async generate(request: ModelRequest): Promise<ModelResponse> {
      callCount += 1;
      if (callCount === 1) {
        await firstGate;
        throw new Error("ECONNRESET: upstream provider socket closed");
      }
      if (callCount === 2) {
        throw new Error("internal parser crash");
      }
      return {
        content: JSON.stringify({
          title: "Recovered pad",
          cells: [{ x: 0, y: 70, z: 0, expect: "stone" }],
          route: { phases: [{ phaseId: "p1", title: "Place", cells: [{ x: 0, y: 70, z: 0 }] }] },
        }),
        finishReason: "stop",
        metadata: { providerId: "gating-architect", model: request.model },
      };
    },
  };

  const tool = createBlueprintDesignTool({
    store,
    jobStore,
    model: gatingModel,
    modelName: "test-model",
    clock: () => 50_000,
  });

  const bounds = { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 71, z: 2 } };
  const pendingFirst = tool.handler(
    { blueprintId: "farm_live", intent: "Build farm", siteBounds: bounds },
    makeContext()
  );
  // Allow first call to enter generating stage.
  await new Promise((r) => setTimeout(r, 10));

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

  // Duplicate design request while in flight is blocked immediately.
  const dup = await tool.handler(
    { blueprintId: "farm_live", intent: "Build farm again", siteBounds: bounds },
    makeContext()
  );
  assert.equal(dup.status, "failed");
  assert.equal(dup.metadata?.errorCode, "design_already_running");
  assert.equal(callCount, 1);

  // Release first call -> disconnects with ECONNRESET.
  releaseFirst();
  const disconnectedRes = await pendingFirst;
  assert.equal(disconnectedRes.status, "failed");
  assert.equal(disconnectedRes.metadata?.errorCode, "provider_disconnected");
  assert.equal(disconnectedRes.metadata?.disconnected, true);
  const discBody = JSON.parse(disconnectedRes.content);
  assert.equal(discBody.status, "disconnected");
  assert.equal(discBody.stage, "generating");

  // Status query returns exact disconnect record; tail surfaces disconnected=true.
  const afterDiscStatus = await tool.handler(
    { operation: "status", jobId: discBody.jobId },
    makeContext()
  );
  assert.equal(afterDiscStatus.status, "completed");
  assert.equal(JSON.parse(afterDiscStatus.content).job.status, "disconnected");
  const discTail = formatBlueprintDesignJobsTail(await jobStore.list()) ?? "";
  assert.match(discTail, /status=disconnected/);
  assert.match(discTail, /disconnected=true/);

  // 2. Non-network exception is recorded cleanly as failed/subagent_exception.
  const exRes = await tool.handler(
    { blueprintId: "farm_live", intent: "Retry", siteBounds: bounds },
    makeContext()
  );
  assert.equal(exRes.status, "failed");
  assert.equal(exRes.metadata?.errorCode, "subagent_exception");
  const exBody = JSON.parse(exRes.content);
  assert.equal(exBody.status, "failed");
  assert.equal(exBody.stage, "generating");
  assert.match(exBody.errorMessage, /internal parser crash/);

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
  const freshToolAfterRestart = createBlueprintDesignTool({
    store,
    jobStore,
    model: gatingModel,
    modelName: "test-model",
    clock: () => 60_000,
  });
  const orphanStatus = await freshToolAfterRestart.handler(
    { operation: "status", jobId: "bpd_orphaned_1" },
    makeContext()
  );
  assert.equal(orphanStatus.status, "completed");
  const orphanJob = JSON.parse(orphanStatus.content).job;
  assert.equal(orphanJob.status, "disconnected");
  assert.equal(orphanJob.errorCode, "runtime_disconnected");
  assert.equal(orphanJob.disconnected, true);

  // list_jobs surfaces all tracked jobs cleanly.
  const listed = await freshToolAfterRestart.handler(
    { operation: "list_jobs" },
    makeContext()
  );
  assert.equal(listed.status, "completed");
  const listBody = JSON.parse(listed.content);
  assert.ok(listBody.jobs.length >= 3);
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
  const tool = createBlueprintDesignTool({
    store,
    model,
    modelName: "test-model",
    clock: () => 70_000,
  });
  const res = await tool.handler(
    {
      blueprintId: "compact_farm",
      intent: "3x3 hydrated farm",
      siteBounds: { min: { x: 0, y: 70, z: 0 }, max: { x: 2, y: 72, z: 2 } },
    },
    makeContext()
  );
  assert.equal(res.status, "completed", res.content);
  const body = JSON.parse(res.content);
  assert.equal(body.attemptsUsed, 2);
  assert.equal(body.totalCells, 18); // 9 y=71 (8 farmland + 1 water) + 9 y=72 empty
  assert.deepEqual(body.countsByExpect, { farmland: 8, water: 1, empty: 9 });
  assert.equal(body.route.phases[0].cellCount, 9);
  assert.equal(body.route.phases[1].cellCount, 1);
  assert.equal(body.route.phases[2].cellCount, 8);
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
  const tool = createBlueprintDesignTool({
    store, model: fakeModel([JSON.stringify(design)]).provider, modelName: "test",
  });
  const result = await tool.handler({
    blueprintId: "panels",
    intent: "Design a panel and fixture",
    siteBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 0, z: 0 } },
  }, makeContext());
  assert.equal(result.status, "completed", result.content);
  const saved = await store.get("panels");
  assert.ok(saved);
  assert.deepEqual([...saved.cells].sort((a, b) => a.x - b.x), [
    { x: 0, y: 0, z: 0, expect: "panel", properties: { facing: "west", sealed: false } },
    { x: 1, y: 0, z: 0, expect: "fixture", properties: { facing: "north", slots: 2 } },
  ]);
});

test("supports 16x16 large blueprints (512 cells) with properties, codec round-trip, get_phase pagination, next_batch slicing, and compact tail", async () => {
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

  const designTool = createBlueprintDesignTool({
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

  const designed = await designTool.handler(
    {
      blueprintId: "hall_16x16",
      intent: "Build 16x16 hall",
      siteBounds: { min: { x: 0, y: 64, z: 0 }, max: { x: 15, y: 65, z: 15 } },
    },
    makeContext()
  );
  assert.equal(designed.status, "completed", designed.content);
  const designBody = JSON.parse(designed.content);
  assert.equal(designBody.totalCells, 512);

  // Ephemeral tail stays ultra-compact (does not dump 512 coordinates).
  const tail = formatActiveBlueprintsTail(await store.list()) ?? "";
  assert.match(tail, /large blueprint: 512 cells persisted on disk/);
  assert.ok(tail.length < 600, `expected compact tail, got ${tail.length} chars`);

  // Codec round-trip preserves all 512 cells including door properties.
  const saved = await store.get("hall_16x16");
  assert.ok(saved !== null);
  const encoded = DEFAULT_GENERIC_BLUEPRINT_CODEC.encode({
    blueprintId: saved.blueprintId,
    title: saved.title,
    bounds: saved.bounds,
    cells: saved.cells,
  });
  const decoded = DEFAULT_GENERIC_BLUEPRINT_CODEC.decode(encoded);
  assert.equal(decoded.cells.length, 512);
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
