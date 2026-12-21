import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import type { ModelProvider } from "@ludensagent/core/providers";
import type {
  ModelRequest,
  ModelResponse,
  RunId,
  SessionId,
  ToolCallId,
  TurnId,
} from "@ludensagent/core/protocol";

import type { ReflexDesignDomainSpec } from "@ludensagent/composition/adapter-module";
import { createReflexStore, type StandingOrder } from "@ludensagent/composition/reflex";
import {
  REFLEX_DESIGN_EVENT_SOURCE_ID,
  REFLEX_DESIGN_TOOL_NAME,
  createFileReflexDesignJobStore,
  createReflexDesignEventSource,
  createReflexDesignSubagent,
  formatReflexDesignJobsTail,
  type ReflexDesignJobRecord,
  type ReflexDesignSkillContract,
} from "@ludensagent/composition/reflex-design";

const TEST_HASH =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function makeContract(
  id: string,
  input: ContractDefinition["input"],
  output: ContractDefinition["output"] = { type: "object", fields: { ok: { type: "boolean" } } }
): ContractDefinition {
  return { ref: { id, version: "1.0.0" }, input, output };
}

const TEST_SKILLS: readonly ReflexDesignSkillContract[] = [
  {
    ref: {
      namespace: "demo",
      skillId: "combat.guard",
      version: "1.0.0",
      contentHash: TEST_HASH,
    },
    description: "Raise defensive guard for bounded milliseconds.",
    readOnly: false,
    inputContract: makeContract("demo/combat.guard", {
      type: "object",
      fields: {
        durationMs: { type: "number", integer: true, minimum: 100, maximum: 5_000 },
      },
      optional: [],
    }),
    outputContract: makeContract("demo/combat.guard", {
      type: "object",
      fields: {},
    }),
  },
  {
    ref: {
      namespace: "demo",
      skillId: "combat.engage",
      version: "1.0.0",
      contentHash: TEST_HASH,
    },
    description: "Engage a nearby entity by id.",
    readOnly: false,
    inputContract: makeContract("demo/combat.engage", {
      type: "object",
      fields: {
        entityId: { type: "string" },
        expectedName: { type: "string" },
        maxDurationMs: { type: "number", integer: true, minimum: 200, maximum: 10_000 },
      },
      optional: ["expectedName", "maxDurationMs"],
    }),
    outputContract: makeContract("demo/combat.engage", {
      type: "object",
      fields: {},
    }),
  },
  {
    ref: {
      namespace: "demo",
      skillId: "hazard.plug",
      version: "1.0.0",
      contentHash: TEST_HASH,
    },
    description: "Place a filler block at a target 3D coordinate.",
    readOnly: false,
    inputContract: makeContract("demo/hazard.plug", {
      type: "object",
      fields: {
        x: { type: "number", integer: true },
        y: { type: "number", integer: true },
        z: { type: "number", integer: true },
      },
      optional: [],
    }),
    outputContract: makeContract("demo/hazard.plug", {
      type: "object",
      fields: {},
    }),
  },
];

const TEST_DOMAIN: ReflexDesignDomainSpec = {
  eventSchemas: [
    {
      eventType: "entity.approached",
      description: "An entity entered close proximity.",
      payloadSchema: {
        type: "object",
        fields: {
          entityId: { type: "string" },
          entityName: { type: "string" },
          entityType: { type: "string", enum: ["hostile", "passive"] },
          distance: { type: "number" },
        },
        optional: [],
      },
    },
    {
      eventType: "world.hazard_exposed",
      description: "A fluid hazard became newly exposed by a breach.",
      payloadSchema: {
        type: "object",
        fields: {
          blockName: { type: "string", enum: ["lava", "water"] },
          isSource: { type: "boolean" },
          canFlowTowardPlayer: { type: "boolean" },
          adjacentSameFluidCount: { type: "number", integer: true },
          position: {
            type: "object",
            fields: {
              x: { type: "number", integer: true },
              y: { type: "number", integer: true },
              z: { type: "number", integer: true },
            },
            optional: [],
          },
          breachPosition: {
            type: "object",
            fields: {
              x: { type: "number", integer: true },
              y: { type: "number", integer: true },
              z: { type: "number", integer: true },
            },
            optional: [],
          },
        },
        optional: [],
      },
    },
  ],
  domainNotes: [
    "combat.guard requires a shield in inventory.",
    "world.hazard_exposed only fires on freshly exposed fluids.",
  ].join("\n"),
};

function toolContext(sessionId = "sess-1") {
  return {
    sessionId: sessionId as SessionId,
    runId: "run-1" as RunId,
    turnId: "turn-1" as TurnId,
    toolCallId: "tc-1" as ToolCallId,
    signal: new AbortController().signal,
  };
}

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-reflex-design-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function waitForCompletion(
  completed: ReflexDesignJobRecord[],
  expectedCount = 1
): Promise<ReflexDesignJobRecord> {
  const deadline = Date.now() + 3_000;
  while (completed.length < expectedCount && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const latest = completed[expectedCount - 1];
  assert.ok(latest, `expected at least ${expectedCount} completed reflex design job(s)`);
  return latest;
}

function modelFromResponses(
  responses: readonly (string | ((req: ModelRequest, signal?: AbortSignal) => Promise<ModelResponse>))[],
  capturedRequests: ModelRequest[] = []
): ModelProvider {
  let index = 0;
  return {
    id: "fake",
    async generate(request: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
      capturedRequests.push({ ...request, messages: [...request.messages] });
      const next = responses[index++];
      if (typeof next === "function") {
        return next(request, signal);
      }
      return {
        finishReason: "stop",
        content: next ?? "{}",
        metadata: { providerId: "fake", model: request.model },
      };
    },
  };
}

describe("reflex__design IR compiler subagent", () => {
  it("compiles a branched Sugar IR program, mounts atomically, replaces old orders, and keeps system prefix stable across calls", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const oldOrder: StandingOrder = {
        id: "old_ord_1",
        eventType: "entity.approached",
        conditions: [],
        skill: TEST_SKILLS[0]!.ref,
        inputs: { durationMs: 500 },
        createdAt: 100,
        expiresAt: 1_000_000,
        maxTriggers: 5,
        triggerCount: 0,
        cooldownSeconds: 5,
      };
      await store.create("sess-1", oldOrder, "agent_tool");

      const firstResponse = JSON.stringify({
        status: "ok",
        summary: "Guard then engage hostile close approaches, replacing old_ord_1.",
        replacesOrderIds: ["old_ord_1"],
        orders: [
          {
            eventType: "entity.approached",
            conditions: [
              { field: "payload.entityType", op: "eq", value: "hostile" },
              { field: "payload.distance", op: "lt", value: 6 },
            ],
            interruptActive: true,
            note: "Guard creeper or engage nearby hostile",
            program: {
              type: "if",
              condition: {
                op: "compare",
                cmp: "eq",
                left: { $event: "payload.entityName" },
                right: "creeper",
              },
              then: {
                type: "sequence",
                steps: [
                  {
                    type: "call",
                    id: "guard_1",
                    skill: "combat.guard",
                    inputs: { durationMs: 1200 },
                  },
                  {
                    type: "call",
                    id: "engage_creeper",
                    skill: "combat.engage",
                    inputs: {
                      entityId: { $event: "payload.entityId" },
                      expectedName: "creeper",
                      maxDurationMs: 2500,
                    },
                  },
                ],
              },
              else: {
                type: "call",
                id: "engage_other",
                skill: "combat.engage",
                inputs: {
                  entityId: { $event: "payload.entityId" },
                },
              },
            },
          },
        ],
      });

      const secondResponse = JSON.stringify({
        status: "ok",
        summary: "Plug newly exposed flowing lava breaches.",
        orders: [
          {
            eventType: "world.hazard_exposed",
            conditions: [
              { field: "payload.blockName", op: "eq", value: "lava" },
              { field: "payload.canFlowTowardPlayer", op: "eq", value: true },
            ],
            interruptActive: true,
            note: "Plug exposed lava breach",
            program: {
              type: "if",
              condition: {
                op: "compare",
                cmp: "gte",
                left: { $event: "payload.adjacentSameFluidCount" },
                right: 2,
              },
              then: {
                type: "call",
                id: "plug_breach",
                skill: "hazard.plug",
                inputs: {
                  x: { $event: "payload.breachPosition.x" },
                  y: { $event: "payload.breachPosition.y" },
                  z: { $event: "payload.breachPosition.z" },
                },
              },
              else: {
                type: "call",
                id: "plug_source",
                skill: "hazard.plug",
                inputs: {
                  x: { $event: "payload.position.x" },
                  y: { $event: "payload.position.y" },
                  z: { $event: "payload.position.z" },
                },
              },
            },
          },
        ],
      });

      const requests: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      let mountedCalls = 0;
      let equipment = "shield=1, cobblestone=32";
      let now = 10_000;
      const subagent = createReflexDesignSubagent({
        model: modelFromResponses([firstResponse, secondResponse], requests),
        modelName: "fast-model",
        store,
        sessionKey: "sess-1",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        readEquipmentSummary: () => equipment,
        defaultCooldownSeconds: 3,
        clock: () => now,
        onOrdersMounted: () => {
          mountedCalls += 1;
        },
        onJobCompleted: (job) => completed.push(job),
      });

      assert.equal(subagent.tool.name, REFLEX_DESIGN_TOOL_NAME);
      const started1 = await subagent.tool.handler(
        {
          intent: "Guard and attack creepers or engage nearby hostiles; replace old_ord_1",
          expiresInSeconds: 1_800,
          maxTriggers: 10,
        },
        toolContext()
      );
      assert.equal(started1.status, "completed");
      const job1 = await waitForCompletion(completed, 1);
      assert.equal(job1.status, "completed");
      assert.equal(job1.attempts, 1);
      assert.deepEqual(job1.replacedOrderIds, ["old_ord_1"]);
      assert.equal(job1.mountedOrderIds?.length, 1);
      assert.equal(mountedCalls, 1);

      const storedAfter1 = await store.list("sess-1");
      assert.equal(storedAfter1.length, 1);
      assert.equal(storedAfter1[0]?.eventType, "entity.approached");
      assert.equal(storedAfter1[0]?.expiresAt, now + 1_800_000);
      assert.equal(storedAfter1[0]?.maxTriggers, 10);
      assert.equal(storedAfter1[0]?.cooldownSeconds, 3);
      assert.equal(storedAfter1[0]?.program?.format, "ludens.skill-ir");
      assert.deepEqual(storedAfter1[0]?.summarySkills, ["combat.guard", "combat.engage"]);

      // Second call with different intent and dynamic equipment must preserve byte-identical system prompt for KV-cache hit.
      now += 5_000;
      equipment = "shield=0, cobblestone=12";
      const started2 = await subagent.tool.handler(
        { intent: "Plug newly exposed flowing lava breaches" },
        toolContext()
      );
      assert.equal(started2.status, "completed");
      const job2 = await waitForCompletion(completed, 2);
      assert.equal(job2.status, "completed");
      assert.equal(requests.length, 2);
      assert.equal(
        requests[0]!.messages[0]!.content,
        requests[1]!.messages[0]!.content,
        "static system prompt must stay byte-identical across reflex__design calls"
      );
      assert.notEqual(
        requests[0]!.messages[1]!.content,
        requests[1]!.messages[1]!.content
      );

      // Verify status/list/tail formatting.
      const statusRes = await subagent.tool.handler(
        { operation: "status", jobId: job2.jobId },
        toolContext()
      );
      assert.equal(statusRes.status, "completed");
      assert.match(statusRes.content, new RegExp(job2.jobId));

      const listRes = await subagent.tool.handler({ operation: "list" }, toolContext());
      assert.equal(listRes.status, "completed");
      assert.equal(subagent.readJobs("sess-1").length, 2);
      const tail = formatReflexDesignJobsTail(subagent.readJobs("sess-1"), now + 1_000);
      assert.ok(tail);
      assert.match(tail, /completed/);

      await subagent.dispose();
    });
  });

  it("repairs static guardrail failures conversationally and enforces all 5 guardrails", async () => {
    const guardrailCases: readonly {
      readonly label: string;
      readonly badJson: string;
      readonly expectedDiagPattern: RegExp;
    }[] = [
      {
        label: "duplicate eventType in one compile",
        badJson: JSON.stringify({
          status: "ok",
          summary: "dup",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "call", id: "g1", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "call", id: "g2", skill: "combat.guard", inputs: { durationMs: 600 } },
            },
          ],
        }),
        expectedDiagPattern: /duplicated/i,
      },
      {
        label: "undeclared condition field on event schema",
        badJson: JSON.stringify({
          status: "ok",
          summary: "bad field",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [{ field: "payload.nonexistent", op: "eq", value: "x" }],
              program: { type: "call", id: "g1", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        expectedDiagPattern: /does not exist on event/i,
      },
      {
        label: "L6.3 static contract type mismatch on call input",
        badJson: JSON.stringify({
          status: "ok",
          summary: "bad input type",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "call", id: "g1", skill: "combat.guard", inputs: { durationMs: "not-a-number" } },
            },
          ],
        }),
        expectedDiagPattern: /failed L6\.3 static contract\/dataflow validation/i,
      },
      {
        label: "static expectedName without payload.entityName guard",
        badJson: JSON.stringify({
          status: "ok",
          summary: "unguarded expectedName",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
              program: {
                type: "call",
                id: "e1",
                skill: "combat.engage",
                inputs: {
                  entityId: { $event: "payload.entityId" },
                  expectedName: "creeper",
                },
              },
            },
          ],
        }),
        expectedDiagPattern: /expectedName/i,
      },
      {
        label: "static expectedName in if.else branch without enclosing entityName guard",
        badJson: JSON.stringify({
          status: "ok",
          summary: "unguarded else expectedName",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
              program: {
                type: "if",
                condition: {
                  op: "compare",
                  cmp: "eq",
                  left: { $event: "payload.entityName" },
                  right: "creeper",
                },
                then: { type: "call", id: "g1", skill: "combat.guard", inputs: { durationMs: 500 } },
                else: {
                  type: "call",
                  id: "e2",
                  skill: "combat.engage",
                  inputs: {
                    entityId: { $event: "payload.entityId" },
                    expectedName: "zombie",
                  },
                },
              },
            },
          ],
        }),
        expectedDiagPattern: /expectedName/i,
      },
      {
        label: "unknown replacesOrderIds rejected",
        badJson: JSON.stringify({
          status: "ok",
          summary: "bad replace",
          replacesOrderIds: ["does_not_exist"],
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "call", id: "g1", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        expectedDiagPattern: /replacesOrderIds references unknown order/i,
      },
    ];

    const validRepair = JSON.stringify({
      status: "ok",
      summary: "Repaired guard reflex.",
      orders: [
        {
          eventType: "entity.approached",
          conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
          program: { type: "call", id: "g_ok", skill: "combat.guard", inputs: { durationMs: 500 } },
        },
      ],
    });

    for (const tc of guardrailCases) {
      await withTempDir(async (dataDir) => {
        const store = createReflexStore({ dataDir });
        const requests: ModelRequest[] = [];
        const completed: ReflexDesignJobRecord[] = [];
        const subagent = createReflexDesignSubagent({
          model: modelFromResponses([tc.badJson, validRepair], requests),
          modelName: "fast-model",
          store,
          sessionKey: "sess-1",
          domain: TEST_DOMAIN,
          listSkillContracts: () => TEST_SKILLS,
          maxAttempts: 2,
          onJobCompleted: (job) => completed.push(job),
        });
        await subagent.tool.handler({ intent: `test ${tc.label}` }, toolContext());
        const job = await waitForCompletion(completed, 1);
        assert.equal(job.status, "completed", `${tc.label}: should succeed on repair attempt 2`);
        assert.equal(job.attempts, 2, `${tc.label}: expected 2 attempts`);
        assert.equal(requests.length, 2, tc.label);
        const repairPrompt = requests[1]!.messages.at(-1)?.content ?? "";
        assert.match(repairPrompt, tc.expectedDiagPattern, `${tc.label}: missing diagnostic`);
        assert.equal((await store.list("sess-1")).length, 1, tc.label);
        await subagent.dispose();
      });
    }
  });

  it("fails honestly with cannot_fulfill without mutating store (autonomy negative test)", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const existing: StandingOrder = {
        id: "existing_ord",
        eventType: "entity.approached",
        conditions: [],
        skill: TEST_SKILLS[0]!.ref,
        inputs: { durationMs: 500 },
        createdAt: 100,
        expiresAt: 1_000_000,
        maxTriggers: 5,
        triggerCount: 0,
        cooldownSeconds: 5,
      };
      await store.create("sess-1", existing, "agent_tool");

      const cannotFulfillJson = JSON.stringify({
        status: "cannot_fulfill",
        reason: "No shield is present in current equipment; combat.guard cannot be used.",
        missingFacts: ["equipment:shield"],
      });
      const completed: ReflexDesignJobRecord[] = [];
      let mountedCalls = 0;
      const subagent = createReflexDesignSubagent({
        model: modelFromResponses([cannotFulfillJson]),
        modelName: "fast-model",
        store,
        sessionKey: "sess-1",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        readEquipmentSummary: () => "shield=0",
        onOrdersMounted: () => {
          mountedCalls += 1;
        },
        onJobCompleted: (job) => completed.push(job),
      });

      await subagent.tool.handler(
        { intent: "Raise shield whenever a creeper approaches" },
        toolContext()
      );
      const job = await waitForCompletion(completed, 1);
      assert.equal(job.status, "cannot_fulfill");
      assert.match(job.summary ?? "", /No shield/);
      assert.deepEqual(job.missingFacts, ["equipment:shield"]);
      assert.equal(mountedCalls, 0);
      assert.deepEqual(
        (await store.list("sess-1")).map((entry) => entry.id),
        ["existing_ord"]
      );
      await subagent.dispose();
    });
  });

  it("rejects invalid arguments, busy concurrency, missing domain schemas, and supports cancel and dispose", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });

      // Missing domain event schemas fails cleanly without calling the model.
      let modelCalls = 0;
      const completedEmpty: ReflexDesignJobRecord[] = [];
      const noDomain = createReflexDesignSubagent({
        model: modelFromResponses([
          async () => {
            modelCalls += 1;
            return { finishReason: "stop", content: "{}", metadata: { providerId: "fake", model: "m" } };
          },
        ]),
        modelName: "m",
        store,
        sessionKey: "sess-1",
        listSkillContracts: () => TEST_SKILLS,
        onJobCompleted: (job) => completedEmpty.push(job),
      });
      const badOp = await noDomain.tool.handler({ operation: "unknown" }, toolContext());
      assert.equal(badOp.status, "failed");
      const badIntent = await noDomain.tool.handler({ intent: "   " }, toolContext());
      assert.equal(badIntent.status, "failed");
      const badTtl = await noDomain.tool.handler(
        { intent: "guard", expiresInSeconds: 0 },
        toolContext()
      );
      assert.equal(badTtl.status, "failed");

      await noDomain.tool.handler({ intent: "guard nearby hostile" }, toolContext());
      const emptyJob = await waitForCompletion(completedEmpty, 1);
      assert.equal(emptyJob.status, "cannot_fulfill");
      assert.equal(modelCalls, 0);
      await noDomain.dispose();

      // Busy rejection + cancel aborts in-flight model call without mounting orders.
      let releaseModel!: () => void;
      const modelStarted = new Promise<void>((resolve) => {
        releaseModel = resolve;
      });
      const completedCancel: ReflexDesignJobRecord[] = [];
      const cancellable = createReflexDesignSubagent({
        model: modelFromResponses([
          async (_req, signal) => {
            releaseModel();
            await new Promise<void>((_resolve, reject) => {
              if (signal?.aborted) reject(new Error("aborted"));
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
            return { finishReason: "stop", content: "{}", metadata: { providerId: "fake", model: "m" } };
          },
        ]),
        modelName: "m",
        store,
        sessionKey: "sess-1",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        onJobCompleted: (job) => completedCancel.push(job),
      });

      const run1 = await cancellable.tool.handler({ intent: "guard creepers" }, toolContext());
      assert.equal(run1.status, "completed");
      await modelStarted;

      const busy = await cancellable.tool.handler({ intent: "second concurrent" }, toolContext());
      assert.equal(busy.status, "failed");
      assert.equal(busy.metadata?.errorCode, "busy");

      const cancelled = await cancellable.tool.handler({ operation: "cancel" }, toolContext());
      assert.equal(cancelled.status, "completed");
      const cancelledJob = await waitForCompletion(completedCancel, 1);
      assert.equal(cancelledJob.status, "cancelled");
      assert.deepEqual(await store.list("sess-1"), []);

      await cancellable.dispose();
      const afterDispose = await cancellable.tool.handler({ intent: "after dispose" }, toolContext());
      assert.equal(afterDispose.status, "failed");
      assert.equal(afterDispose.metadata?.errorCode, "unavailable");
    });
  });

  it("handles fenced JSON, trailing commas, compound conditions, $from refs, exhausted retries, overrides, and tail states", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const derivedSkill: ReflexDesignSkillContract = {
        ref: {
          namespace: "demo",
          skillId: "combat.derived_combo",
          version: "1.0.0",
          contentHash: TEST_HASH,
        },
        description: "Derived combo skill.",
        readOnly: false,
        inputContract: makeContract("demo/combat.derived_combo", {
          type: "object",
          fields: {
            tags: { type: "array", items: { type: "string" } },
            meta: {
              type: "object",
              fields: { flag: { type: "boolean" } },
              optional: [],
            },
          },
          optional: ["tags", "meta"],
        }),
        outputContract: makeContract("demo/combat.derived_combo", {
          type: "object",
          fields: { ok: { type: "boolean" } },
        }),
      };
      const allSkills = [...TEST_SKILLS, derivedSkill];

      // Fenced JSON with trailing commas + compound condition (and/or/not/exists) + array/object/$from expressions.
      const fencedWithTrailingComma = [
        "```json",
        "{",
        '  "status": "ok",',
        '  "summary": "Compound guard and combo",',
        '  "orders": [',
        "    {",
        '      "eventType": "entity.approached",',
        '      "conditions": [{"field": "payload.entityName", "op": "eq", "value": "creeper"}],',
        '      "program": {',
        '        "type": "if",',
        '        "condition": {',
        '          "op": "and",',
        '          "values": [',
        '            {"op": "exists", "value": {"$event": "payload.entityId"}},',
        '            {"op": "not", "value": {"op": "compare", "cmp": "gt", "left": {"$event": "payload.distance"}, "right": 8}},',
        '            {"op": "or", "values": [',
        '              {"op": "compare", "cmp": "eq", "left": {"$event": "payload.entityName"}, "right": "creeper"},',
        '              {"op": "compare", "cmp": "neq", "left": {"$event": "payload.entityType"}, "right": "passive"}',
        "            ]}",
        "          ]",
        "        },",
        '        "then": {',
        '          "type": "sequence",',
        '          "steps": [',
        '            {"type": "call", "id": "g1", "skill": "combat.guard", "inputs": {"durationMs": 500}},',
        '            {"type": "call", "id": "c1", "skill": "combat.derived_combo", "inputs": {"tags": ["a"], "meta": {"flag": {"$from": {"step": "g1", "path": "ok"}}}}},',
        "          ]",
        "        },",
        "      },",
        "    },",
        "  ],",
        "}",
        "```",
      ].join("\n");

      const completed: ReflexDesignJobRecord[] = [];
      const subagent = createReflexDesignSubagent({
        model: modelFromResponses([fencedWithTrailingComma]),
        modelName: "m",
        store,
        sessionKey: "sess-1",
        domain: TEST_DOMAIN,
        listSkillContracts: () => allSkills,
        onJobCompleted: (job) => completed.push(job),
      });

      // Invalid tool overrides & missing status/cancel targets.
      for (const badArgs of [
        { operation: "status", jobId: "missing" },
        { operation: "cancel", jobId: "missing" },
        { intent: "x", maxTriggers: 0 },
        { intent: "x", cooldownSeconds: -1 },
      ]) {
        const res = await subagent.tool.handler(badArgs, toolContext());
        assert.equal(res.status, "failed", JSON.stringify(badArgs));
      }

      const okStart = await subagent.tool.handler(
        {
          intent: "Compound guard and combo on creeper",
          cooldownSeconds: 2,
        },
        toolContext()
      );
      assert.equal(okStart.status, "completed");
      const job = await waitForCompletion(completed, 1);
      assert.equal(job.status, "completed", job.errorMessage);
      await subagent.dispose();

      // Exhausted retries on validation errors -> terminal failed state.
      const invalidCases = [
        "not json at all",
        JSON.stringify({ status: "ok", summary: "x", orders: [] }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "unknown.event",
              conditions: [],
              program: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [{ field: "payload.entityName", op: "lt", value: 5 }],
              program: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              expiresInSeconds: 999_999,
              program: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              maxTriggers: 999,
              program: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              cooldownSeconds: 99_999,
              program: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "call", id: "a", skill: "unknown.skill", inputs: {} },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "sequence", steps: [] },
            },
          ],
        }),
        JSON.stringify({
          status: "ok",
          summary: "x",
          orders: [
            {
              eventType: "entity.approached",
              conditions: [],
              program: { type: "if", condition: { op: "bogus" }, then: { type: "call", id: "a", skill: "combat.guard", inputs: { durationMs: 500 } } },
            },
          ],
        }),
      ];

      for (const badPayload of invalidCases) {
        const failedJobs: ReflexDesignJobRecord[] = [];
        const failing = createReflexDesignSubagent({
          model: modelFromResponses([badPayload]),
          modelName: "m",
          store,
          sessionKey: "sess-1",
          domain: TEST_DOMAIN,
          listSkillContracts: () => allSkills,
          maxAttempts: 1,
          onJobCompleted: (j) => failedJobs.push(j),
        });
        await failing.tool.handler({ intent: "bad case" }, toolContext());
        const failedJob = await waitForCompletion(failedJobs, 1);
        assert.equal(failedJob.status, "failed");
        assert.ok(failedJob.errorMessage && failedJob.errorMessage.length > 0);
        await failing.dispose();
      }

      // Tail formatting across running / failed / cannot_fulfill / expired.
      const tailJobs: ReflexDesignJobRecord[] = [
        {
          jobId: "j_run",
          sessionId: "sess-1",
          intent: "active job",
          status: "running",
          attempts: 1,
          createdAt: 100_000,
          updatedAt: 100_000,
        },
        {
          jobId: "j_fail",
          sessionId: "sess-1",
          intent: "failed job",
          status: "failed",
          attempts: 3,
          createdAt: 100_000,
          updatedAt: 100_100,
          completedAt: 100_100,
          errorMessage: "invalid schema",
        },
        {
          jobId: "j_cf",
          sessionId: "sess-1",
          intent: "missing shield",
          status: "cannot_fulfill",
          attempts: 1,
          createdAt: 100_000,
          updatedAt: 100_200,
          completedAt: 100_200,
          summary: "no shield",
          missingFacts: ["equipment:shield"],
        },
      ];
      const renderedTail = formatReflexDesignJobsTail(tailJobs, 101_000);
      assert.ok(renderedTail);
      assert.match(renderedTail, /\[running\] j_run/);
      assert.match(renderedTail, /\[failed\] j_fail/);
      assert.match(renderedTail, /\[cannot_fulfill\] j_cf/);
      assert.equal(
        formatReflexDesignJobsTail([tailJobs[1]!], 100_100 + 10 * 60_000),
        undefined
      );
    });
  });

  it("reports timeouts as status:'failed' (not cancelled) and persists/reconciles jobs via file jobStore", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const jobStore = createFileReflexDesignJobStore({ dataDir });
      const completed: ReflexDesignJobRecord[] = [];
      const timedOutSubagent = createReflexDesignSubagent({
        model: modelFromResponses([
          async (_req, signal) => {
            await new Promise<void>((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
            return { finishReason: "stop", content: "{}", metadata: { providerId: "fake", model: "m" } };
          },
        ]),
        modelName: "m",
        store,
        jobStore,
        sessionKey: "sess-persist",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        maxDurationMs: 25,
        onJobCompleted: (job) => completed.push(job),
      });

      await timedOutSubagent.tool.handler({ intent: "slow compile" }, toolContext("sess-persist"));
      const timedOutJob = await waitForCompletion(completed, 1);
      assert.equal(timedOutJob.status, "failed");
      assert.match(timedOutJob.errorMessage ?? "", /timed out/i);
      await timedOutSubagent.dispose();

      // Seed an interrupted "running" job on disk and verify reconcileDisconnected marks it failed while keeping history.
      await jobStore.save("sess-persist", [
        timedOutJob,
        {
          jobId: "j_interrupted",
          sessionId: "sess-persist",
          intent: "in flight across crash",
          status: "running",
          attempts: 1,
          createdAt: 100,
          updatedAt: 100,
        },
      ]);
      const reloaded = createReflexDesignSubagent({
        model: modelFromResponses([]),
        modelName: "m",
        store,
        jobStore,
        sessionKey: "sess-persist",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
      });
      await reloaded.reconcileDisconnected();
      const jobs = reloaded.readJobs("sess-persist");
      assert.equal(jobs.length, 2);
      assert.equal(jobs[0]?.jobId, timedOutJob.jobId);
      assert.equal(jobs[1]?.jobId, "j_interrupted");
      assert.equal(jobs[1]?.status, "failed");
      assert.match(jobs[1]?.errorMessage ?? "", /restarted|restart/i);
      await reloaded.dispose();

      // Tool description exposes declared trigger event types when domain is supplied and stays generic otherwise.
      assert.match(
        reloaded.tool.description,
        /Supported trigger events for this game: entity\.approached, world\.hazard_exposed\./,
      );
      const genericSubagent = createReflexDesignSubagent({
        model: modelFromResponses([]),
        modelName: "m",
        store,
        sessionKey: "sess-generic",
        listSkillContracts: () => TEST_SKILLS,
      });
      assert.doesNotMatch(
        genericSubagent.tool.description,
        /Supported trigger events for this game:/,
      );
      await genericSubagent.dispose();
    });
  });

  it("supports single-session fast-path reuse of verified IR orders with target rebinding, strict session isolation, and guardrails", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      let now = 1_000_000;

      // Seed a verified expired IR order in a DIFFERENT session to verify strict session isolation.
      const otherCompleted: ReflexDesignJobRecord[] = [];
      const compileOther = createReflexDesignSubagent({
        model: modelFromResponses([
          JSON.stringify({
            status: "ok",
            summary: "Other session seal",
            orders: [
              {
                eventType: "world.hazard_exposed",
                conditions: [{ field: "payload.blockName", op: "eq", value: "lava" }],
                expiresInSeconds: 60,
                maxTriggers: 5,
                note: "other-session-seal",
                program: {
                  type: "call",
                  id: "seal",
                  skill: "hazard.plug",
                  inputs: {
                    x: { $event: "payload.breachPosition.x" },
                    y: { $event: "payload.breachPosition.y" },
                    z: { $event: "payload.breachPosition.z" },
                  },
                },
              },
            ],
          }),
        ]),
        modelName: "m",
        store,
        sessionKey: "sess-other",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        clock: () => now,
        onJobCompleted: (job) => otherCompleted.push(job),
      });
      await compileOther.tool.handler({ intent: "seal lava" }, toolContext("sess-other"));
      await waitForCompletion(otherCompleted, 1);
      await compileOther.dispose();
      const [otherOrder] = await store.list("sess-other");
      assert.ok(otherOrder);

      // Seed three historical orders in sess-reuse:
      // 1) A verified expired IR order (triggerCount=3, rejectedCount=0) -> eligible for reuse.
      // 2) A rejected expired IR order (rejectedCount=2) -> MUST NOT be offered or reusable.
      // 3) A legacy non-IR expired order -> MUST NOT be offered or reusable.
      const seedCompleted: ReflexDesignJobRecord[] = [];
      const seeder = createReflexDesignSubagent({
        model: modelFromResponses([
          JSON.stringify({
            status: "ok",
            summary: "Guard creeper",
            orders: [
              {
                eventType: "entity.approached",
                conditions: [{ field: "payload.entityName", op: "eq", value: "creeper" }],
                interruptActive: true,
                expiresInSeconds: 120,
                maxTriggers: 10,
                cooldownSeconds: 4,
                note: "guard creeper 700ms",
                program: {
                  type: "if",
                  condition: { op: "exists", value: { $event: "payload.entityId" } },
                  then: {
                    type: "sequence",
                    steps: [
                      {
                        type: "call",
                        id: "g1",
                        skill: "combat.guard",
                        inputs: { durationMs: 700 },
                      },
                      {
                        type: "call",
                        id: "a1",
                        skill: "combat.engage",
                        inputs: {
                          entityId: { $event: "payload.entityId" },
                          expectedName: "creeper",
                          maxDurationMs: 4_000,
                        },
                      },
                    ],
                  },
                  else: {
                    type: "call",
                    id: "g_fallback",
                    skill: "combat.guard",
                    inputs: { durationMs: 500 },
                  },
                },
              },
              {
                eventType: "world.hazard_exposed",
                conditions: [{ field: "payload.blockName", op: "eq", value: "lava" }],
                expiresInSeconds: 120,
                maxTriggers: 5,
                note: "flaky seal",
                program: {
                  type: "call",
                  id: "s1",
                  skill: "hazard.plug",
                  inputs: {
                    x: { $event: "payload.breachPosition.x" },
                    y: { $event: "payload.breachPosition.y" },
                    z: { $event: "payload.breachPosition.z" },
                  },
                },
              },
            ],
          }),
        ]),
        modelName: "m",
        store,
        sessionKey: "sess-reuse",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        clock: () => now,
        onJobCompleted: (job) => seedCompleted.push(job),
      });
      await seeder.tool.handler({ intent: "seed two orders" }, toolContext("sess-reuse"));
      await waitForCompletion(seedCompleted, 1);
      await seeder.dispose();

      const seededOrders = await store.list("sess-reuse");
      const verifiedSource = seededOrders.find((o) => o.eventType === "entity.approached")!;
      const rejectedSource = seededOrders.find((o) => o.eventType === "world.hazard_exposed")!;
      await store.recordTrigger("sess-reuse", verifiedSource.id, now + 10_000, "accepted", true);
      await store.recordTrigger("sess-reuse", verifiedSource.id, now + 20_000, "accepted", false);
      await store.recordTrigger("sess-reuse", rejectedSource.id, now + 10_000, "rejected", false);
      await store.create(
        "sess-reuse",
        {
          id: "ord_legacy_expired",
          eventType: "entity.approached",
          conditions: [],
          skill: TEST_SKILLS[0]!.ref,
          inputs: { durationMs: 500 },
          createdAt: now,
          expiresAt: now + 60_000,
          maxTriggers: 5,
          cooldownSeconds: 5,
          triggerCount: 1,
        },
        "agent_tool",
      );

      // Advance past expiry of all seeded orders and upgrade combat.guard's version/hash to verify rebinding.
      now += 300_000;
      const upgradedGuardHash = "sha256:9999999999999999999999999999999999999999999999999999999999999999";
      const upgradedSkills: readonly ReflexDesignSkillContract[] = TEST_SKILLS.map((s) =>
        s.ref.skillId === "combat.guard"
          ? { ...s, ref: { ...s.ref, version: "2.0.0", contentHash: upgradedGuardHash } }
          : s,
      );

      const capturedRequests: ModelRequest[] = [];
      const reuseCompleted: ReflexDesignJobRecord[] = [];
      const reuseSubagent = createReflexDesignSubagent({
        model: modelFromResponses(
          [
            // Attempt 1: tries cross-session ID -> rejected by guardrail
            JSON.stringify({
              status: "ok",
              summary: "bad cross-session",
              reuse: [{ sourceId: otherOrder.id }],
            }),
            // Attempt 2: tries rejected order ID -> rejected by guardrail
            JSON.stringify({
              status: "ok",
              summary: "bad rejected order",
              reuse: [{ sourceId: rejectedSource.id }],
            }),
            // Attempt 3: tries legacy non-IR order ID -> rejected by guardrail
            JSON.stringify({
              status: "ok",
              summary: "bad legacy order",
              reuse: [{ sourceId: "ord_legacy_expired" }],
            }),
            // Attempt 4: tries duplicate eventType across reuse + orders -> rejected by guardrail
            JSON.stringify({
              status: "ok",
              summary: "duplicate eventType",
              reuse: [{ sourceId: verifiedSource.id }],
              orders: [
                {
                  eventType: "entity.approached",
                  conditions: [],
                  program: {
                    type: "call",
                    id: "g2",
                    skill: "combat.guard",
                    inputs: { durationMs: 400 },
                  },
                },
              ],
            }),
            // Attempt 5: valid mixed fast-path reuse (verifiedSource) + fresh order (world.hazard_exposed)
            JSON.stringify({
              status: "ok",
              summary: "Reused guard creeper and added fresh lava seal",
              reuse: [{ sourceId: verifiedSource.id, expiresInSeconds: 7_200 }],
              orders: [
                {
                  eventType: "world.hazard_exposed",
                  conditions: [{ field: "payload.blockName", op: "eq", value: "lava" }],
                  expiresInSeconds: 3_600,
                  maxTriggers: 8,
                  note: "fresh lava seal",
                  program: {
                    type: "call",
                    id: "seal_new",
                    skill: "hazard.plug",
                    inputs: {
                      x: { $event: "payload.breachPosition.x" },
                      y: { $event: "payload.breachPosition.y" },
                      z: { $event: "payload.breachPosition.z" },
                    },
                  },
                },
              ],
            }),
          ],
          capturedRequests,
        ),
        modelName: "m",
        store,
        sessionKey: "sess-reuse",
        domain: TEST_DOMAIN,
        listSkillContracts: () => upgradedSkills,
        readEquipmentSummary: () => "off-hand: shield; blocks: cobblestone x32",
        maxAttempts: 5,
        clock: () => now,
        onJobCompleted: (job) => reuseCompleted.push(job),
      });

      await reuseSubagent.tool.handler(
        { intent: "renew my creeper guard and seal lava breaches" },
        toolContext("sess-reuse"),
      );
      const job = await waitForCompletion(reuseCompleted, 1);
      assert.equal(job.status, "completed");
      assert.equal(job.attempts, 5);
      assert.deepEqual(job.reusedOrderIds, [verifiedSource.id]);
      assert.equal(job.mountedOrderIds?.length, 2);
      assert.ok(job.replacedOrderIds?.includes(verifiedSource.id));

      // Verify user brief showed ONLY the verified session order with its literal summary, never cross-session/rejected/legacy.
      const userBrief = String(capturedRequests[0]?.messages[1]?.content ?? "");
      assert.match(userBrief, /Previously Verified Session Reflexes/);
      assert.ok(userBrief.includes(verifiedSource.id));
      assert.match(userBrief, /literals=.*"durationMs":700/);
      assert.equal(userBrief.includes(otherOrder.id), false, "cross-session order must not leak");
      assert.equal(userBrief.includes(rejectedSource.id), false, "rejected order must not be offered");
      assert.equal(userBrief.includes("ord_legacy_expired"), false, "legacy non-IR order must not be offered");

      // Verify renewed order rebound target to upgraded skill version/hash and reset counters.
      const finalOrders = await store.list("sess-reuse");
      assert.equal(
        finalOrders.some((o) => o.id === verifiedSource.id),
        false,
        "old expired source order should be replaced atomically",
      );
      const renewedGuard = finalOrders.find(
        (o) => o.eventType === "entity.approached" && o.program !== undefined,
      )!;
      assert.ok(renewedGuard);
      assert.equal(renewedGuard.triggerCount, 0);
      assert.equal(renewedGuard.expiresAt, now + 7_200_000);
      assert.equal(renewedGuard.interruptActive, true);
      assert.equal(renewedGuard.note, "guard creeper 700ms");
      assert.equal(renewedGuard.program?.root.type, "if");
      if (renewedGuard.program?.root.type === "if") {
        assert.equal(renewedGuard.program.root.then.type, "sequence");
        if (renewedGuard.program.root.then.type === "sequence") {
          const firstStep = renewedGuard.program.root.then.steps[0];
          assert.equal(
            firstStep?.type === "call" && firstStep.target.contentHash,
            upgradedGuardHash,
            "reused sequence call target must rebind to current authoritative skill ref",
          );
        }
        assert.equal(
          renewedGuard.program.root.else?.type === "call" &&
            renewedGuard.program.root.else.target.contentHash,
          upgradedGuardHash,
          "reused else-branch call target must rebind to current authoritative skill ref",
        );
      }

      // Verify tail includes reused=[...] metadata.
      const tail = formatReflexDesignJobsTail([job], now);
      assert.match(tail ?? "", new RegExp(`reused=\\[${verifiedSource.id}\\]`));

      await reuseSubagent.dispose();

      // Verify reuse fails cleanly if a skill referenced by the reused order is later removed/retired.
      now += 8_000_000;
      const missingSkillCompleted: ReflexDesignJobRecord[] = [];
      const retiredSkillSubagent = createReflexDesignSubagent({
        model: modelFromResponses([
          JSON.stringify({
            status: "ok",
            summary: "try reuse with retired skill",
            reuse: [{ sourceId: renewedGuard.id }],
          }),
        ]),
        modelName: "m",
        store,
        sessionKey: "sess-reuse",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS.filter((s) => s.ref.skillId !== "combat.guard"),
        maxAttempts: 1,
        clock: () => now,
        onJobCompleted: (j) => missingSkillCompleted.push(j),
      });
      await retiredSkillSubagent.tool.handler(
        { intent: "renew guard" },
        toolContext("sess-reuse"),
      );
      const failedJob = await waitForCompletion(missingSkillCompleted, 1);
      assert.equal(failedJob.status, "failed");
      assert.match(failedJob.errorMessage ?? "", /unavailable skill "combat\.guard"/);
      await retiredSkillSubagent.dispose();
    });
  });

  it("includes game-agnostic compiler guidance for multi-event phase coverage, optional volatile slot omission, and barrier/status schema filters", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const captured: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      const subagent = createReflexDesignSubagent({
        model: modelFromResponses(
          [
            JSON.stringify({
              status: "cannot_fulfill",
              summary: "missing test prerequisite",
              missingFacts: ["no gear"],
            }),
          ],
          captured
        ),
        modelName: "m",
        store,
        sessionKey: "sess-prompt",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        maxAttempts: 1,
        onJobCompleted: (job) => completed.push(job),
      });

      await subagent.tool.handler(
        { intent: "react to multi-phase approach and hazard triggers" },
        toolContext("sess-prompt")
      );
      await waitForCompletion(completed, 1);
      await subagent.dispose();

      const systemPrompt = String(captured[0]?.messages[0]?.content ?? "");
      assert.match(systemPrompt, /complementary orders/i);
      assert.match(systemPrompt, /volatile slot\/index/i);
      assert.match(systemPrompt, /obstacle\/barrier\/status/i);
      assert.match(systemPrompt, /2-space multi-line indentation/i);
      // Core prompt must remain strictly game-agnostic (no Minecraft leakage).
      assert.doesNotMatch(systemPrompt, /creeper|inventorySlot|entity\.fuse|iron_sword|cobblestone/i);
    });
  });

  it("diagnoses JSON syntax/bracing errors with exact snippets and bracket direction instead of misleading field-error wording", async () => {
    const validPrettyJson = JSON.stringify(
      {
        status: "ok",
        summary: "repaired multi-line guard",
        orders: [
          {
            eventType: "entity.approached",
            conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
            program: {
              type: "sequence",
              steps: [
                {
                  type: "call",
                  id: "guard",
                  skill: "combat.guard",
                  inputs: { durationMs: 1_500 },
                },
              ],
            },
          },
        ],
      },
      null,
      2,
    );

    const syntaxCases: readonly {
      readonly label: string;
      readonly badJson: string;
      readonly expectedPatterns: readonly RegExp[];
    }[] = [
      {
        label: "extra closing brace inside nested steps array (rflxdes_01c97c07 regression)",
        badJson:
          '{"status":"ok","summary":"extra brace","orders":[{"eventType":"entity.approached","conditions":[],"program":{"type":"sequence","steps":[{"type":"call","id":"g1","skill":"combat.guard","inputs":{"durationMs":1000}}}}]}}]}',
        expectedPatterns: [
          /JSON syntax error/i,
          /extra '\}'/i,
          /<<< HERE/,
          /2-space multi-line indentation/i,
        ],
      },
      {
        label: "missing closing brace before array close",
        badJson:
          '{"status":"ok","summary":"missing brace","orders":[{"eventType":"entity.approached","conditions":[],"program":{"type":"sequence","steps":[{"type":"call","id":"g1","skill":"combat.guard","inputs":{"durationMs":1000}]}}]}',
        expectedPatterns: [
          /JSON syntax error/i,
          /missing '\}'|unexpected '\]'/i,
          /<<< HERE/,
        ],
      },
      {
        label: "unclosed trailing object at EOF",
        badJson:
          '{"status":"ok","summary":"truncated","orders":[{"eventType":"entity.approached","conditions":[],"program":{"type":"call","id":"g1","skill":"combat.guard","inputs":{"durationMs":1000}}',
        expectedPatterns: [
          /JSON syntax error/i,
          /unclosed/i,
        ],
      },
      {
        label: "missing comma between properties on multi-line JSON",
        badJson: '{\n  "status": "ok"\n  "summary": "no comma",\n  "orders": []\n}',
        expectedPatterns: [
          /JSON syntax error/i,
          /line 3 column 3/i,
          /<<< HERE/,
        ],
      },
    ];

    for (const tc of syntaxCases) {
      await withTempDir(async (dataDir) => {
        const store = createReflexStore({ dataDir });
        const captured: ModelRequest[] = [];
        const completed: ReflexDesignJobRecord[] = [];
        const subagent = createReflexDesignSubagent({
          model: modelFromResponses([tc.badJson, validPrettyJson], captured),
          modelName: "m",
          store,
          sessionKey: "sess-syntax",
          domain: TEST_DOMAIN,
          listSkillContracts: () => TEST_SKILLS,
          maxAttempts: 2,
          onJobCompleted: (job) => completed.push(job),
        });

        await subagent.tool.handler(
          { intent: `syntax repair: ${tc.label}` },
          toolContext("sess-syntax"),
        );
        const job = await waitForCompletion(completed, 1);
        await subagent.dispose();

        assert.equal(job.status, "completed", `${tc.label}: should recover on attempt 2`);
        assert.equal(job.attempts, 2, `${tc.label}: should take 2 attempts`);
        const retryMsg = String(captured[1]?.messages.at(-1)?.content ?? "");
        assert.doesNotMatch(
          retryMsg,
          /Fix ONLY the exact invalid field or type/i,
          `${tc.label}: JSON syntax retry must not mislead model into field/type error hunting`,
        );
        for (const pattern of tc.expectedPatterns) {
          assert.match(retryMsg, pattern, `${tc.label}: retry message missing ${pattern}`);
        }
      });
    }
  });

  it("emits durable P5 GameSignals via createReflexDesignEventSource for terminal job states only", async () => {
    let now = 1_700_000_000_000;
    const source = createReflexDesignEventSource({
      gameId: "demo-game",
      clock: () => now,
    });
    assert.equal(source.source.id, REFLEX_DESIGN_EVENT_SOURCE_ID);

    // No subscriber -> returns false.
    const baseJob: ReflexDesignJobRecord = {
      jobId: "rflxdes_abc123",
      sessionId: "ses-1",
      intent: "guard on hostile",
      status: "failed",
      attempts: 3,
      createdAt: now - 5_000,
      updatedAt: now,
      completedAt: now,
      errorMessage: "JSON syntax mismatch",
    };
    assert.equal(source.emitResult(baseJob), false);

    const rawEvents: unknown[] = [];
    const unsubscribe = await source.source.subscribe((raw) => {
      rawEvents.push(raw);
    });
    const normalizer = source.normalizerFor("ses-1" as SessionId);

    const cases: readonly {
      readonly label: string;
      readonly job: ReflexDesignJobRecord;
      readonly expectEmitted: boolean;
      readonly expectedType?: string;
      readonly expectedSummaryPattern?: RegExp;
    }[] = [
      {
        label: "running job is ignored",
        job: { ...baseJob, status: "running", errorMessage: undefined, completedAt: undefined },
        expectEmitted: false,
      },
      {
        label: "cancelled job is ignored",
        job: { ...baseJob, status: "cancelled", errorMessage: "cancelled" },
        expectEmitted: false,
      },
      {
        label: "completed job emits ludens.reflex_design.completed",
        job: {
          ...baseJob,
          status: "completed",
          attempts: 1,
          errorMessage: undefined,
          summary: "Mounted hostile guard",
          mountedOrderIds: ["ord_new1"],
          reusedOrderIds: ["ord_old0"],
          replacedOrderIds: ["ord_prev"],
        },
        expectEmitted: true,
        expectedType: "ludens.reflex_design.completed",
        expectedSummaryPattern: /rflxdes_abc123 completed.*mounted=\[ord_new1\].*reused=\[ord_old0\].*replaced=\[ord_prev\]/,
      },
      {
        label: "cannot_fulfill job emits ludens.reflex_design.cannot_fulfill",
        job: {
          ...baseJob,
          status: "cannot_fulfill",
          attempts: 1,
          errorMessage: undefined,
          summary: "No shield in inventory",
          missingFacts: ["shield missing"],
        },
        expectEmitted: true,
        expectedType: "ludens.reflex_design.cannot_fulfill",
        expectedSummaryPattern: /rflxdes_abc123 cannot_fulfill.*No shield in inventory.*shield missing.*No standing orders were mounted/,
      },
      {
        label: "failed job emits ludens.reflex_design.failed",
        job: baseJob,
        expectEmitted: true,
        expectedType: "ludens.reflex_design.failed",
        expectedSummaryPattern: /rflxdes_abc123 failed \(attempts=3\): JSON syntax mismatch.*No standing orders were mounted/,
      },
    ];

    for (const tc of cases) {
      now += 1_000;
      const before = rawEvents.length;
      const emitted = source.emitResult(tc.job);
      assert.equal(emitted, tc.expectEmitted, tc.label);
      if (!tc.expectEmitted) {
        assert.equal(rawEvents.length, before, tc.label);
        continue;
      }
      const signal = normalizer.normalize(rawEvents.at(-1));
      assert.ok(signal !== null && !Array.isArray(signal), tc.label);
      assert.equal(signal.category, "cognition", tc.label);
      assert.equal(signal.source, REFLEX_DESIGN_EVENT_SOURCE_ID, tc.label);
      assert.equal(signal.type, tc.expectedType, tc.label);
      assert.equal(signal.handlingHint, "fast_wakeup", tc.label);
      assert.equal(signal.urgency, "normal", tc.label);
      assert.match(signal.summary, tc.expectedSummaryPattern!, tc.label);
    }

    assert.equal(normalizer.normalize({ invalid: true }), null);
    assert.equal(
      normalizer.normalize({ reflexDesignResult: { jobId: "r1", status: "running" } }),
      null,
    );
    await unsubscribe();
  });

  it("statically rejects a branched Sugar IR program whose else branch omits a requiredAnyOf field group and repairs cleanly", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const retreatSkill: ReflexDesignSkillContract = {
        ref: {
          namespace: "demo",
          skillId: "move.retreat",
          version: "1.0.2",
          contentHash: TEST_HASH,
        },
        description: "Retreat horizontally away from a caller-supplied entity id or position.",
        readOnly: false,
        inputContract: makeContract("demo/move.retreat", {
          type: "object",
          fields: {
            fromEntityId: { type: "string" },
            fromPosition: {
              type: "object",
              fields: {
                x: { type: "number" },
                y: { type: "number" },
                z: { type: "number" },
              },
              optional: [],
            },
            distance: { type: "number", minimum: 2, maximum: 24 },
          },
          optional: ["fromEntityId", "fromPosition", "distance"],
          requiredAnyOf: [["fromEntityId", "fromPosition"]],
        }),
        outputContract: makeContract("demo/move.retreat", {
          type: "object",
          fields: {},
        }),
      };
      const domainWithPosition: ReflexDesignDomainSpec = {
        ...TEST_DOMAIN,
        eventSchemas: [
          ...TEST_DOMAIN.eventSchemas,
          {
            eventType: "player.health_changed",
            description: "Player health changed.",
            payloadSchema: {
              type: "object",
              fields: {
                delta: { type: "number" },
                sourceEntityId: { type: "string" },
                sourcePosition: {
                  type: "object",
                  fields: {
                    x: { type: "number" },
                    y: { type: "number" },
                    z: { type: "number" },
                  },
                  optional: [],
                },
              },
              optional: ["sourceEntityId", "sourcePosition"],
            },
          },
        ],
      };

      // Attempt 1 has an origin-less else branch (no fromEntityId and no fromPosition).
      const invalidDraft = JSON.stringify({
        status: "ok",
        summary: "Retreat on damage.",
        orders: [
          {
            eventType: "player.health_changed",
            conditions: [{ field: "payload.delta", op: "lt", value: 0 }],
            interruptActive: true,
            note: "Retreat when damaged",
            program: {
              type: "if",
              condition: { op: "exists", value: { $event: "payload.sourceEntityId" } },
              then: {
                type: "call",
                id: "retreat_entity",
                skill: "move.retreat",
                inputs: {
                  fromEntityId: { $event: "payload.sourceEntityId" },
                  distance: 8,
                },
              },
              else: {
                type: "call",
                id: "retreat_blind",
                skill: "move.retreat",
                inputs: {
                  distance: 8,
                },
              },
            },
          },
        ],
      });

      // Attempt 2 fixes the else branch to supply fromPosition.
      const repairedDraft = JSON.stringify({
        status: "ok",
        summary: "Retreat on damage using sourceEntityId or sourcePosition.",
        orders: [
          {
            eventType: "player.health_changed",
            conditions: [{ field: "payload.delta", op: "lt", value: 0 }],
            interruptActive: true,
            note: "Retreat when damaged",
            program: {
              type: "if",
              condition: { op: "exists", value: { $event: "payload.sourceEntityId" } },
              then: {
                type: "call",
                id: "retreat_entity",
                skill: "move.retreat",
                inputs: {
                  fromEntityId: { $event: "payload.sourceEntityId" },
                  distance: 8,
                },
              },
              else: {
                type: "call",
                id: "retreat_pos",
                skill: "move.retreat",
                inputs: {
                  fromPosition: { $event: "payload.sourcePosition" },
                  distance: 8,
                },
              },
            },
          },
        ],
      });

      const captured: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      const subagent = createReflexDesignSubagent({
        sessionKey: "sess-1",
        store,
        model: modelFromResponses([invalidDraft, repairedDraft], captured),
        modelName: "test-model",
        domain: domainWithPosition,
        listSkillContracts: () => [...TEST_SKILLS, retreatSkill],
        onJobCompleted: (job) => {
          completed.push(job);
        },
      });
      try {
        const res = await subagent.tool.handler(
          { intent: "Retreat 8 blocks on damage" },
          toolContext("sess-1"),
        );
        assert.equal(res.status, "completed");
        const job = await waitForCompletion(completed, 1);
        assert.equal(job.status, "completed", `expected repair to succeed: ${job.errorMessage}`);
        assert.equal(job.attempts, 2);
        const retryMsg = String(captured[1]?.messages.at(-1)?.content ?? "");
        assert.match(retryMsg, /must provide at least one of: fromEntityId, fromPosition/);
        const mounted = await store.list("sess-1");
        assert.equal(mounted.length, 1);
      } finally {
        subagent.dispose();
      }
    });
  });

  it("defaults maxOutputTokens to 8000 and escalates with compact JSON guidance on finishReason=length", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const captured: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      let call = 0;
      const validCompact = JSON.stringify({
        status: "ok",
        summary: "Compact guard on approach",
        orders: [
          {
            eventType: "entity.approached",
            conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
            program: {
              type: "call",
              id: "guard",
              skill: "combat.guard",
              inputs: { durationMs: 1_500 },
            },
          },
        ],
      });
      const subagent = createReflexDesignSubagent({
        sessionKey: "sess-len",
        store,
        model: {
          id: "len-fake",
          async generate(request) {
            captured.push(request);
            call += 1;
            if (call === 1) {
              return {
                finishReason: "length",
                content: '{"status":"ok","summary":"cut off',
                metadata: { providerId: "fake", model: request.model },
              };
            }
            return {
              finishReason: "stop",
              content: validCompact,
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
        modelName: "test-model",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        onJobCompleted: (job) => completed.push(job),
      });
      try {
        const res = await subagent.tool.handler(
          { intent: "Guard when hostile approaches" },
          toolContext("sess-len"),
        );
        assert.equal(res.status, "completed");
        const job = await waitForCompletion(completed, 1);
        assert.equal(job.status, "completed", job.errorMessage);
        assert.equal(captured[0]?.maxOutputTokens, 8_000);
        assert.equal(captured[1]?.maxOutputTokens, 16_000);
        const retryMsg = String(captured[1]?.messages.at(-1)?.content ?? "");
        assert.match(retryMsg, /finishReason=length/);
        assert.match(retryMsg, /compact JSON/i);
      } finally {
        await subagent.dispose();
      }
    });
  });

  it("appends the concise 3-line thinking protocol to the user brief unless reasoning is explicitly disabled", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly reasoning: ModelRequest["reasoning"] | undefined;
      readonly expectProtocol: boolean;
    }> = [
      { label: "reasoning omitted", reasoning: undefined, expectProtocol: true },
      { label: "reasoning enabled", reasoning: { enabled: true }, expectProtocol: true },
      { label: "reasoning disabled", reasoning: { enabled: false }, expectProtocol: false },
    ];

    for (const tc of cases) {
      await withTempDir(async (dataDir) => {
        const store = createReflexStore({ dataDir });
        const captured: ModelRequest[] = [];
        const completed: ReflexDesignJobRecord[] = [];
        const subagent = createReflexDesignSubagent({
          sessionKey: `sess-tp-${tc.label}`,
          store,
          model: {
            id: "tp-fake",
            async generate(request) {
              captured.push(request);
              return {
                finishReason: "stop",
                content: JSON.stringify({
                  status: "ok",
                  summary: "Guard on approach",
                  orders: [
                    {
                      eventType: "entity.approached",
                      conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
                      program: {
                        type: "call",
                        id: "guard",
                        skill: "combat.guard",
                        inputs: { durationMs: 1_500 },
                      },
                    },
                  ],
                }),
                metadata: { providerId: "fake", model: request.model },
              };
            },
          },
          modelName: "test-model",
          domain: TEST_DOMAIN,
          listSkillContracts: () => TEST_SKILLS,
          ...(tc.reasoning === undefined ? {} : { reasoning: tc.reasoning }),
          onJobCompleted: (job) => completed.push(job),
        });
        try {
          const res = await subagent.tool.handler(
            { intent: "Guard when hostile approaches" },
            toolContext(`sess-tp-${tc.label}`),
          );
          assert.equal(res.status, "completed", tc.label);
          const job = await waitForCompletion(completed, 1);
          assert.equal(job.status, "completed", `${tc.label}: ${job.errorMessage ?? ""}`);
          const userBrief = String(captured[0]?.messages.find((m) => m.role === "user")?.content ?? "");
          const systemPrompt = String(captured[0]?.messages.find((m) => m.role === "system")?.content ?? "");
          assert.doesNotMatch(systemPrompt, /Thinking protocol \(<=90 words/, `${tc.label}: keep static system prefix stable`);
          if (tc.expectProtocol) {
            assert.match(userBrief, /Thinking protocol \(<=90 words, single pass, fill 3 lines then emit JSON\):/, tc.label);
            assert.match(userBrief, /- Prereqs & Reuse:/, tc.label);
            assert.match(userBrief, /- Plan:/, tc.label);
            assert.match(userBrief, /- Emit:/, tc.label);
            assert.doesNotMatch(userBrief, /\b(wait|actually)\b/i, `${tc.label}: avoid pink-elephant trigger words`);
          } else {
            assert.doesNotMatch(userBrief, /Thinking protocol \(<=90 words/, tc.label);
          }
        } finally {
          await subagent.dispose();
        }
      });
    }
  });

  it("excludes offline intervals when listing existing active orders and persisting replacements", async () => {
    await withTempDir(async (dataDir) => {
      const HOUR = 3_600_000;
      const MIN = 60_000;
      const createdAt = 10_000;
      const offline = [{ from: createdAt + 20 * MIN, to: createdAt + 20 * MIN + 10 * HOUR }];
      const now = createdAt + 25 * MIN + 10 * HOUR;
      const store = createReflexStore({
        dataDir,
        clock: () => now,
        maxRetainedExpiredOrders: 0,
      });
      await store.create(
        "sess-offline-design",
        {
          id: "ord_kept_overnight",
          eventType: "entity.approached",
          conditions: [{ field: "payload.entityType", op: "eq", value: "hostile" }],
          skill: TEST_SKILLS[0]!.ref,
          inputs: { durationMs: 800 },
          createdAt,
          expiresAt: createdAt + HOUR,
          maxTriggers: 5,
          cooldownSeconds: 5,
          triggerCount: 0,
          note: "Survives overnight offline gap",
        },
        "agent_tool",
        offline,
      );

      const captured: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      const subagent = createReflexDesignSubagent({
        store,
        sessionKey: "sess-offline-design",
        clock: () => now,
        readUnobservedIntervals: () => offline,
        model: {
          id: "fake",
          async generate(request: ModelRequest) {
            captured.push(request);
            return {
              finishReason: "stop",
              content: JSON.stringify({
                status: "ok",
                summary: "Add second standing guard",
                replacesOrderIds: [],
                orders: [
                  {
                    eventType: "world.hazard_exposed",
                    conditions: [{ field: "payload.blockName", op: "eq", value: "lava" }],
                    program: {
                      type: "call",
                      id: "seal",
                      skill: "hazard.plug",
                      inputs: { x: 1, y: 2, z: 3 },
                    },
                  },
                ],
              }),
              metadata: { providerId: "fake", model: request.model },
            };
          },
        },
        modelName: "test-model",
        domain: TEST_DOMAIN,
        listSkillContracts: () => TEST_SKILLS,
        onJobCompleted: (job) => completed.push(job),
      });
      try {
        const res = await subagent.tool.handler(
          { intent: "Seal lava hazards when detected" },
          toolContext("sess-offline-design"),
        );
        assert.equal(res.status, "completed");
        const job = await waitForCompletion(completed, 1);
        assert.equal(job.status, "completed", job.errorMessage ?? "");
        const userBrief = String(captured[0]?.messages.find((m) => m.role === "user")?.content ?? "");
        assert.match(
          userBrief,
          /Currently Active Standing Orders:[\s\S]*ord_kept_overnight/,
          "overnight order must appear as active, not expired, in compiler brief"
        );
        const persisted = await store.list("sess-offline-design");
        assert.equal(
          persisted.some((entry) => entry.id === "ord_kept_overnight"),
          true,
          "replaceOrders must preserve the overnight active order when maxRetainedExpiredOrders=0"
        );
      } finally {
        await subagent.dispose();
      }
    });
  });

  it("instructs binding both target identifier and fallback origin/position coordinates when both schemas provide them", async () => {
    await withTempDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const skills: readonly ReflexDesignSkillContract[] = [
        ...TEST_SKILLS,
        {
          ref: {
            namespace: "demo",
            skillId: "move.evade",
            version: "1.0.0",
            contentHash: TEST_HASH,
          },
          description: "Move away from an approaching entity or fallback origin.",
          readOnly: false,
          inputContract: makeContract("demo/move.evade", {
            type: "object",
            fields: {
              fromEntityId: { type: "number", integer: true },
              fromPosition: {
                type: "object",
                fields: {
                  x: { type: "number" },
                  y: { type: "number" },
                  z: { type: "number" },
                },
                optional: [],
              },
              distance: { type: "number", minimum: 2, maximum: 24 },
            },
            optional: ["fromEntityId", "fromPosition", "distance"],
          }),
          outputContract: makeContract("demo/move.evade", { type: "object", fields: {} }),
        },
      ];
      const domain: ReflexDesignDomainSpec = {
        eventSchemas: [
          {
            eventType: "entity.approached",
            description: "An entity entered close proximity.",
            payloadSchema: {
              type: "object",
              fields: {
                entityId: { type: "number", integer: true },
                entityName: { type: "string" },
                entityType: { type: "string", enum: ["hostile", "passive"] },
                distance: { type: "number" },
                position: {
                  type: "object",
                  fields: {
                    x: { type: "number" },
                    y: { type: "number" },
                    z: { type: "number" },
                  },
                  optional: [],
                },
              },
              optional: [],
            },
          },
        ],
      };

      const captured: ModelRequest[] = [];
      const completed: ReflexDesignJobRecord[] = [];
      const subagent = createReflexDesignSubagent({
        model: modelFromResponses([
          JSON.stringify({
            status: "ok",
            summary: "Evade close hostiles using both entity id and fallback position.",
            orders: [
              {
                eventType: "entity.approached",
                conditions: [
                  { field: "payload.entityType", op: "eq", value: "hostile" },
                  { field: "payload.distance", op: "lt", value: 6 },
                ],
                interruptActive: true,
                note: "Evade close hostile",
                program: {
                  type: "call",
                  id: "evade_1",
                  skill: "move.evade",
                  inputs: {
                    fromEntityId: { $event: "payload.entityId" },
                    fromPosition: { $event: "payload.position" },
                    distance: 8,
                  },
                },
              },
            ],
          }),
        ], captured),
        modelName: "fast-model",
        store,
        sessionKey: "sess-fallback-pos",
        domain,
        listSkillContracts: () => skills,
        onJobCompleted: (job) => completed.push(job),
      });
      try {
        const started = await subagent.tool.handler(
          { intent: "Evade nearby hostile entities" },
          toolContext("sess-fallback-pos")
        );
        assert.equal(started.status, "completed");
        const job = await waitForCompletion(completed, 1);
        assert.equal(job.status, "completed", job.errorMessage ?? "");
        const systemPrompt = String(captured[0]?.messages[0]?.content ?? "");
        assert.match(
          systemPrompt,
          /fallback position\/origin coordinate/i,
          "Rule 7 must explicitly instruct binding fallback position/origin alongside entity/target identifier"
        );
        assert.doesNotMatch(
          systemPrompt,
          /Omit optional volatile slot\/index\/position parameters/i,
          "Rule 7 must not tell the compiler to drop fallback position parameters"
        );
      } finally {
        await subagent.dispose();
      }
    });
  });
});
