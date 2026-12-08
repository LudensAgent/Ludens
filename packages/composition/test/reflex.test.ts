import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { GameSignal } from "@ludens/core/events";

import {
  REFLEX_TOOL_NAMES,
  ReflexError,
  createReflexEngine,
  createReflexStore,
  createReflexTools,
  isAllowedSignalField,
  matchesOrder,
  resolveOrderInputs,
  validateConditions,
  validateOrderInputs,
  type StandingOrder,
  type StandingOrderTriggerNotice,
} from "@ludens/composition/reflex";

const SKILL = {
  namespace: "gridworld",
  skillId: "grid.move_step",
  version: "1.0.0",
  contentHash: "sha256:abc",
};

function order(overrides: Partial<StandingOrder> = {}): StandingOrder {
  return {
    id: "order-1",
    eventType: "entity_entered",
    conditions: [{ field: "urgency", op: "eq", value: "high" }],
    skill: SKILL,
    inputs: { target: "east" },
    createdAt: 1_000,
    expiresAt: 100_000,
    maxTriggers: 2,
    cooldownSeconds: 5,
    triggerCount: 0,
    ...overrides,
  };
}

function signal(overrides: Partial<GameSignal> = {}): GameSignal {
  return {
    id: "event-1",
    sessionId: "session-1",
    gameId: "gridworld",
    source: "gridworld-events",
    category: "movement",
    type: "entity_entered",
    urgency: "high",
    summary: "an entity entered a cell",
    timestamp: 1_500,
    payload: { ignored: true },
    ...overrides,
  } as GameSignal;
}

async function withDir(run: (dataDir: string) => Promise<void>): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-reflex-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("reflex store", () => {
  it("reuses unchanged orders and sees store writes, external replacements and deletions", async (t) => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const session = "session-1";
      const path = join(dataDir, "sessions", session, "reflex.json");
      await store.create(session, order(), "agent_tool");
      const [first] = await store.list(session);
      assert.ok(first);
      Reflect.set(first.inputs, "target", "mutated by reader");
      const read = t.mock.method(fs, "readFile");
      syncBuiltinESMExports();
      try {
        assert.deepEqual(await store.list(session), [order()]);
        assert.equal(read.mock.callCount(), 0, "unchanged orders must not be read again");
        await store.recordTrigger(session, first.id, 2_000);
        assert.equal((await store.list(session))[0]?.triggerCount, 1);
        await store.markExpired(session, first.id, 100_000);
        assert.equal((await store.list(session))[0]?.expiryNotifiedAt, 100_000);
        await store.update(session, order({ eventType: "changed" }));
        assert.equal((await store.list(session))[0]?.eventType, "changed");

        const replacement = order({ id: "order-2" });
        await writeFile(path + ".replacement", JSON.stringify([replacement]));
        await rename(path + ".replacement", path);
        assert.deepEqual(await store.list(session), [replacement]);
        await writeFile(path, "{");
        await assert.rejects(store.list(session), { code: "corrupt" });
        await rm(path);
        assert.deepEqual(await store.list(session), []);
        await store.create(session, replacement, "agent_tool");
        assert.deepEqual(await store.list(session), [replacement]);
        assert.equal(await store.remove(session, replacement.id), true);
        assert.deepEqual(await store.list(session), []);
      } finally {
        read.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });

  it("creates only from the Agent tool and lists, updates and removes", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await assert.rejects(
        store.create("session-1", order(), "operator" as never),
        (error: unknown) => {
          assert.ok(error instanceof ReflexError);
          assert.equal(error.code, "non_agent_source");
          return true;
        }
      );
      const created = await store.create("session-1", order(), "agent_tool");
      assert.deepEqual(created, order());
      assert.deepEqual(await store.list("session-1"), [order()]);
      await assert.rejects(
        store.create("session-1", order(), "agent_tool"),
        ReflexError
      );
      const updated = await store.update(
        "session-1",
        order({ triggerCount: 1 })
      );
      assert.equal(updated.triggerCount, 1);
      await assert.rejects(
        store.update("session-1", order({ id: "missing" })),
        (error: unknown) => {
          assert.ok(error instanceof ReflexError);
          assert.equal(error.code, "not_found");
          return true;
        }
      );
      assert.equal(await store.remove("session-1", "missing"), false);
      assert.equal(await store.remove("session-1", "order-1"), true);
      assert.deepEqual(await store.list("session-1"), []);
    });
  });

  it("fails closed on corrupt files and invalid orders", async () => {
    assert.throws(() => createReflexStore({ dataDir: "" }), ReflexError);
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      assert.deepEqual(await store.list("absent"), []);
      await mkdir(join(dataDir, "sessions", "session-1"), {
        recursive: true,
      });
      await writeFile(
        join(dataDir, "sessions", "session-1", "reflex.json"),
        "{",
        "utf8"
      );
      await assert.rejects(store.list("session-1"), (error: unknown) => {
        assert.ok(error instanceof ReflexError);
        assert.equal(error.code, "corrupt");
        return true;
      });
      const bad = [
        1,
        { ...order(), skill: null },
        { ...order(), inputs: [] },
        { ...order(), id: "" },
        { ...order(), eventType: "" },
        { ...order(), triggerCount: -1 },
        { ...order(), preemptedCount: -1 },
        { ...order(), preemptedCount: 0.5 },
        { ...order(), preemptedCount: Number.MAX_SAFE_INTEGER + 1 },
        { ...order(), preemptedCount: "1" },
        { ...order(), lastPreemptedAt: "now" },
        { ...order(), rejectedCount: -1 },
        { ...order(), expiryNotifiedAt: "now" },
        { ...order(), createdAt: "now" },
        { ...order(), lastTriggeredAt: "now" },
        { ...order(), interruptActive: "yes" },
      ];
      for (const [index, value] of bad.entries()) {
        await writeFile(
          join(dataDir, "sessions", "session-1", "reflex.json"),
          JSON.stringify([value]),
          "utf8"
        );
        await assert.rejects(
          store.list("session-1"),
          ReflexError,
          `bad order[${index}]`
        );
      }
      await writeFile(
        join(dataDir, "sessions", "session-1", "reflex.json"),
        JSON.stringify({ not: "array" }),
        "utf8"
      );
      await assert.rejects(store.list("session-1"), ReflexError);
    });
  });
});

describe("reflex conditions", () => {
  it("accepts whitelisted top-level and bounded payload.* fields and operators", () => {
    const conditions = validateConditions([
      { field: "type", op: "eq", value: "hit" },
      { field: "source", op: "in", value: ["a", "b"] },
      { field: "urgency", op: "exists", value: true },
      { field: "category", op: "ne", value: "x" },
      { field: "coalesceKey", op: "eq", value: "k" },
      { field: "summary", op: "exists", value: true },
      { field: "payload.sourceEntityId", op: "exists", value: true },
      { field: "payload.nested.depth_3.value", op: "gt", value: 0 },
    ]);
    assert.equal(conditions.length, 8);
    assert.equal(isAllowedSignalField("payload.a.b.c.d"), true);
    assert.equal(isAllowedSignalField("payload.a.b.c.d.e"), false);
  });

  it("rejects bare payload, prototype paths, and malformed conditions", () => {
    const cases: unknown[] = [
      "no",
      Array.from({ length: 9 }, () => ({ field: "type", op: "eq", value: 1 })),
      [{ field: "payload", op: "eq", value: 1 }],
      [{ field: "payload.", op: "eq", value: 1 }],
      [{ field: "payload.__proto__", op: "exists", value: true }],
      [{ field: "payload.constructor.name", op: "eq", value: "Object" }],
      [{ field: "payload.a.b.c.d.e", op: "eq", value: 1 }],
      [{ field: "type", op: "contains", value: 1 }],
      [{ field: "type", op: "in", value: "x" }],
      [{ field: "type", op: "exists", value: "yes" }],
      [{ field: "type", op: "eq", value: { a: 1 } }],
      [{ field: "type", op: "eq", value: "x" }, 1],
    ];
    for (const [index, value] of cases.entries()) {
      assert.throws(
        () => validateConditions(value),
        ReflexError,
        `invalid conditions[${index}]`
      );
    }
  });

  it("matches nested payload.* conditions and rejects missing/prototype paths", () => {
    const withPayload = signal({
      payload: {
        sourceEntityId: "ent_9",
        damage: 4,
        meta: { hostile: true },
      },
    });
    assert.equal(
      matchesOrder(
        order({
          conditions: [
            { field: "payload.sourceEntityId", op: "exists", value: true },
            { field: "payload.damage", op: "gt", value: 2 },
            { field: "payload.meta.hostile", op: "eq", value: true },
          ],
        }),
        withPayload,
        2_000
      ),
      true
    );
    assert.equal(
      matchesOrder(
        order({
          conditions: [
            { field: "payload.sourceEntityId", op: "exists", value: true },
          ],
        }),
        signal({ payload: {} }),
        2_000
      ),
      false
    );
    assert.equal(
      matchesOrder(
        order({
          conditions: [{ field: "payload.toString", op: "exists", value: true }],
        }),
        withPayload,
        2_000
      ),
      false
    );
  });

  it("matches expiry, trigger cap, cooldown, type and conditions", () => {
    assert.equal(matchesOrder(order(), signal(), 2_000), true);
    assert.equal(
      matchesOrder(order(), signal({ urgency: "low" }), 2_000),
      false
    );
    assert.equal(matchesOrder(order(), signal({ type: "other" }), 2_000), false);
    assert.equal(matchesOrder(order(), signal(), 100_000), false);
    assert.equal(
      matchesOrder(order({ triggerCount: 2 }), signal(), 2_000),
      false
    );
    assert.equal(
      matchesOrder(
        order({ lastTriggeredAt: 1_000 }),
        signal(),
        3_000
      ),
      false
    );
    assert.equal(
      matchesOrder(
        order({ lastTriggeredAt: 1_000 }),
        signal(),
        6_000
      ),
      true
    );
    const ops: StandingOrder["conditions"] = [
      { field: "type", op: "eq", value: "entity_entered" },
      { field: "urgency", op: "ne", value: "low" },
      { field: "source", op: "in", value: ["gridworld-events"] },
    ];
    assert.equal(matchesOrder(order({ conditions: ops }), signal(), 2_000), true);
    assert.equal(
      matchesOrder(
        order({ conditions: [{ field: "urgency", op: "exists", value: false }] }),
        signal(),
        2_000
      ),
      false
    );
    assert.equal(
      matchesOrder(
        order({ conditions: [{ field: "timestamp", op: "gt", value: 1_000 }] }),
        signal(),
        2_000
      ),
      true
    );
    assert.equal(
      matchesOrder(
        order({ conditions: [{ field: "timestamp", op: "lt", value: 1_000 }] }),
        signal(),
        2_000
      ),
      false
    );
  });
});

describe("reflex tools and engine", () => {
  const entityBinding = { $event: "payload.entityId" };
  for (const [label, inputs, checks, status] of [
    ["missing a static target", { distance: 8 }, 1, "failed"],
    ["valid static target", { target: "entity-1", tags: [null, "$event"] }, 1, "completed"],
    ["event-bound target", { target: entityBinding }, 0, "completed"],
    ["nested object binding", { options: { target: entityBinding } }, 0, "completed"],
    ["nested array binding", { targets: ["entity-1", [entityBinding]] }, 0, "completed"],
    ["binding at the nesting limit", { path: [[[[[entityBinding]]]]] }, 0, "completed"],
    ["static object at the nesting limit", { target: "entity-1", path: [[[[[{}]]]]] }, 1, "completed"],
    ["whole input record binding", { $event: "payload.inputs" }, 0, "completed"],
  ] as const) {
    it(`checks standing-order inputs before storing them: ${label}`, async () => {
      await withDir(async (dataDir) => {
        const store = createReflexStore({ dataDir });
        let validationCalls = 0;
        const [set] = createReflexTools({
          store,
          sessionKey: "session-1",
          resolveSkill: () => SKILL,
          async validateStaticInputs(skill, values) {
            validationCalls++;
            assert.deepEqual(skill, SKILL);
            assert.deepEqual(values, inputs);
            return typeof values.target === "string"
              ? { ok: true }
              : { ok: false, message: "target is required" };
          },
        });
        const result = await set.handler(
          { eventType: "entity.approached", conditions: [], skill: SKILL.skillId, inputs },
          { signal: new AbortController().signal } as never
        );
        assert.equal(result.status, status);
        assert.equal(validationCalls, checks);
        const orders = await store.list("session-1");
        assert.deepEqual(orders.map((entry) => entry.inputs), status === "completed" ? [inputs] : []);
        if (status === "failed") {
          assert.equal(result.metadata?.errorCode, "invalid_arguments");
          assert.equal(
            result.content,
            `invalid static inputs for ${SKILL.skillId}: target is required (if a required input comes from the triggering event, bind it with { "$event": "payload.<field>" })`
          );
        }
      });
    });
  }

  it("reports a validator exception before storing the order", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const [set] = createReflexTools({
        store,
        sessionKey: "session-1",
        validateStaticInputs() { throw new Error("validation interrupted"); },
      });
      const result = await set.handler(
        { eventType: "entity.approached", conditions: [], skill: SKILL, inputs: {} },
        { signal: new AbortController().signal } as never
      );
      assert.equal(result.status, "failed");
      assert.equal(result.metadata?.errorCode, "handler_error");
      assert.match(result.content, /validation interrupted/);
      assert.deepEqual(await store.list("session-1"), []);
    });
  });

  it("publishes the event source, condition schema and input bindings for standing orders", async () => {
    await withDir(async (dataDir) => {
      const [set] = createReflexTools({
        store: createReflexStore({ dataDir }),
        sessionKey: "session-1",
      });
      assert.match(set.description, /event ingress without waiting for a model turn/);
      assert.match(set.description, /expiry, cooldown, and maxTriggers.*never chains/);
      assert.match(JSON.stringify(set.parameters.properties), /interruptActive[^]*preempt/i);
      const wrongField = await set.handler({ eventType: "sample", conditions: [{ field: "payload.summary", op: "eq", value: "changed" }], skill: SKILL, inputs: {} }, { signal: new AbortController().signal } as never);
      assert.equal(wrongField.status, "failed");
      assert.match(wrongField.content, /top-level.*summary/i);
      assert.partialDeepStrictEqual(set.parameters, {
        properties: {
          eventType: {
            type: "string",
            description:
              "Exact game event type string observed in event signals (for example from trigger=game_event:<type>).",
          },
          conditions: {
            type: "array",
            maxItems: 8,
            items: {
              type: "object",
              properties: {
                field: { type: "string" },
                op: { type: "string", enum: ["eq", "ne", "lt", "gt", "in", "exists"] },
                value: {
                  oneOf: [
                    { type: "string" },
                    { type: "number" },
                    { type: "boolean" },
                    { type: "array", items: { type: "string" } },
                  ],
                },
              },
              required: ["field", "op", "value"],
            },
          },
            inputs: {
            type: "object",
            description:
              'Skill inputs with static values or { "$event": "payload.<field>" } bindings resolved from the triggering event (skipped if the bound field is absent).',
          },
          expiresInSeconds: {
            type: "integer",
            minimum: 1,
            maximum: 86_400,
          },
          maxTriggers: {
            type: "integer",
            minimum: 1,
            maximum: 100,
          },
          cooldownSeconds: {
            type: "integer",
            minimum: 0,
            maximum: 3_600,
          },
        },
      });
      const props = set.parameters.properties as Record<string, { description?: string }>;
      assert.match(props.expiresInSeconds?.description ?? "", /wall-clock.*1[–-]86400.*default 3600.*86400s/i);
      assert.match(props.maxTriggers?.description ?? "", /1[–-]100.*default 5.*rejected attempts do not spend.*100/i);
      assert.match(props.cooldownSeconds?.description ?? "", /0[–-]3600.*default 5/i);
    });
  });

  it("creates, lists and clears orders through the Agent tools", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      let now = 10_000;
      const tools = createReflexTools({
        store,
        sessionKey: "session-1",
        clock: () => now,
        generateId: () => "order-x",
      });
      const [set, clear, list] = tools;
      assert.equal(set.name, REFLEX_TOOL_NAMES.set);
      const created = await set.handler(
        {
          eventType: "entity_entered",
          conditions: [{ field: "urgency", op: "eq", value: "high" }],
          skill: SKILL,
          inputs: { target: "east" },
          expiresInSeconds: 60,
          maxTriggers: 3,
          cooldownSeconds: 0,
        },
        { signal: new AbortController().signal } as never
      );
      assert.equal(created.status, "completed");
      const orders = await store.list("session-1");
      assert.equal(orders.length, 1);
      assert.equal(orders[0].id, "order-x");
      const listed = await list.handler({}, {
        signal: new AbortController().signal,
      } as never);
      assert.match(String(listed.content), /order-x/);
      const removed = await clear.handler(
        { orderId: "order-x" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(removed.status, "completed");
      const missing = await clear.handler(
        { orderId: "order-x" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(missing.status, "failed");
      const invalidClear = await clear.handler(
        { orderId: "" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(invalidClear.status, "failed");
    });
  });

  it("rejects invalid tool arguments", async () => {
    await withDir(async (dataDir) => {
      const [set] = createReflexTools({
        store: createReflexStore({ dataDir }),
        sessionKey: "session-1",
      });
      const cases: readonly Record<string, unknown>[] = [
        { eventType: "", conditions: [], skill: SKILL, inputs: {} },
        { eventType: "x", conditions: "no", skill: SKILL, inputs: {} },
        { eventType: "x", conditions: [], skill: null, inputs: {} },
        {
          eventType: "x",
          conditions: [],
          skill: { ...SKILL, contentHash: "" },
          inputs: {},
        },
        { eventType: "x", conditions: [], skill: SKILL, inputs: [] },
        {
          eventType: "x",
          conditions: [],
          skill: SKILL,
          inputs: {},
          expiresInSeconds: 0,
        },
        {
          eventType: "x",
          conditions: [],
          skill: SKILL,
          inputs: {},
          maxTriggers: 0,
        },
        {
          eventType: "x",
          conditions: [],
          skill: SKILL,
          inputs: {},
          cooldownSeconds: -1,
        },
        {
          eventType: "x",
          conditions: [],
          skill: SKILL,
          inputs: {},
          interruptActive: "yes",
        },
      ];
      for (const [index, args] of cases.entries()) {
        const result = await set.handler(args as never, {
          signal: new AbortController().signal,
        } as never);
        assert.equal(result.status, "failed", `invalid args[${index}]`);
      }
    });
  });

  it("executes a matching order, records the notice and stops at limits", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ cooldownSeconds: 0, maxTriggers: 1 }),
        "agent_tool"
      );
      const calls: number[] = [];
      const notices: string[] = [];
      let now = 2_000;
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => now,
        async execute(_order, triggerIndex) {
          calls.push(triggerIndex);
          return {
            kind: "accepted",
            executionId: "exec-1",
            status: "completed",
          };
        },
        onNotice: (notice) => notices.push(notice.summary),
      });
      await engine.handleSignal(signal());
      assert.equal(notices.length, 2, "the last accepted start also reports expiry");
      await engine.handleSignal(signal({ id: "event-2" }));
      assert.deepEqual(calls, [1]);
      assert.equal(notices.length, 2);
      assert.match(notices[0], /standing_order_started/);
      assert.match(notices[0], /agent_standing_order/);
      assert.match(notices[1], /ludens\.reflex\.expired.*maxTriggers/);
      const stored = (await store.list("session-1"))[0];
      assert.equal(stored.triggerCount, 1);
      assert.equal(stored.lastTriggeredAt, now);
      assert.equal(await store.list("session-1").then((x) => x.length), 1);
    });
  });

  it("lists confirmed preemptions per order and reports their cumulative count on each preempting start", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const sessionDir = join(dataDir, "sessions", "s");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(join(sessionDir, "reflex.json"), JSON.stringify([
        order({ interruptActive: true, cooldownSeconds: 0, maxTriggers: 10 }),
        order({ id: "other", eventType: "other-event", triggerCount: 2, maxTriggers: 4 }),
      ]));
      const [, , list] = createReflexTools({ store: createReflexStore({ dataDir }), sessionKey: "s" });
      const notices: StandingOrderTriggerNotice[] = [];
      const cases = [
        { label: "idle start", at: 2_000, result: { kind: "accepted" }, triggers: 1, preemptions: 0, lastPreemptedAt: undefined, confirmed: false },
        { label: "confirmed interruption", at: 3_000, result: { kind: "accepted", preempted: true }, triggers: 2, preemptions: 1, lastPreemptedAt: 3_000, confirmed: true },
        { label: "rejected start", at: 4_000, result: { kind: "accepted", status: "rejected", preempted: true }, triggers: 2, preemptions: 1, lastPreemptedAt: 3_000, confirmed: false },
        { label: "uninterrupted start", at: 5_000, result: { kind: "accepted", preempted: false }, triggers: 3, preemptions: 1, lastPreemptedAt: 3_000, confirmed: false },
        { label: "second interruption", at: 6_000, result: { kind: "accepted", preempted: true }, triggers: 4, preemptions: 2, lastPreemptedAt: 6_000, confirmed: true },
      ] as const;
      let now = 2_000;
      const engine = createReflexEngine({
        sessionKey: "s", store, clock: () => now,
        execute: async (_order, index, _inputs, sig) => {
          assert.equal(sig.id, cases[index - 1]!.label);
          return cases[index - 1]!.result;
        },
        onNotice: notice => notices.push(notice),
      });
      for (const { label, at, triggers, preemptions, lastPreemptedAt, confirmed } of cases) {
        now = at;
        await engine.handleSignal(signal({ id: label }));
        const [listed, other] = JSON.parse((await list.handler({}, {} as never)).content).orders as StandingOrder[];
        assert.equal(listed.triggerCount, triggers, label);
        assert.equal(listed.preemptedCount, preemptions, label);
        assert.equal(listed.lastPreemptedAt, lastPreemptedAt, label);
        assert.equal(other.preemptedCount, 0, label);
        assert.equal(other.lastPreemptedAt, undefined, label);
        const notice = notices.at(-1)!;
        const summary = JSON.parse(notice.summary);
        if (confirmed) {
          assert.equal(notice.outcome, "started", label);
          assert.deepEqual([notice.preempted, notice.preemptedCount], [true, preemptions], label);
          assert.deepEqual([summary.preempted, summary.preemptedCount], [true, preemptions], label);
        } else {
          assert.notEqual(notice.preempted, true, label);
          assert.notEqual(summary.preempted, true, label);
        }
      }
    });
  });

  it("reports a confirmed interruption if the Agent clears the order during dispatch", async () => {
    await withDir(async dataDir => {
      const store = createReflexStore({ dataDir });
      const [, clear] = createReflexTools({ store, sessionKey: "s" });
      const notices: StandingOrderTriggerNotice[] = [];
      const engine = createReflexEngine({
        sessionKey: "s", store, clock: () => 2_000,
        async execute(current) {
          await clear.handler({ orderId: current.id }, {} as never);
          return { kind: "accepted", preempted: true };
        },
        onNotice: notice => notices.push(notice),
      });
      for (const [id, prior, expected] of [["legacy", undefined, 1], ["counted", 2, 3]] as const) {
        await store.create("s", order({ id, interruptActive: true, triggerCount: prior ?? 0, maxTriggers: 5, preemptedCount: prior }), "agent_tool");
        await engine.handleSignal(signal({ id }));
        const notice = notices.at(-1)!;
        assert.equal(notice.preemptedCount, expected, id);
        assert.equal(JSON.parse(notice.summary).preemptedCount, expected, id);
        assert.deepEqual(await store.list("s"), [], id);
      }
    });
  });

  it("does not cascade into another order from its own execution", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ id: "order-a", cooldownSeconds: 0 }),
        "agent_tool"
      );
      await store.create(
        "session-1",
        order({ id: "order-b", cooldownSeconds: 0 }),
        "agent_tool"
      );
      const executed: string[] = [];
      let engine: ReturnType<typeof createReflexEngine> | undefined;
      engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => 2_000,
        async execute(current) {
          executed.push(current.id);
          await engine!.handleSignal(signal({ id: "nested" }));
          return { kind: "accepted", executionId: `exec-${current.id}` };
        },
        onNotice: () => undefined,
      });
      await engine.handleSignal(signal());
      assert.deepEqual(executed, ["order-a", "order-b"]);
    });
  });

  it("reports an unexpected execution error as a factual notice", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ cooldownSeconds: 0 }),
        "agent_tool"
      );
      const notices: string[] = [];
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => 2_000,
        async execute() {
          throw new Error("adapter exploded");
        },
        onNotice: (notice) => notices.push(notice.summary),
      });
      await engine.handleSignal(signal());
      assert.equal(notices.length, 1);
      assert.match(notices[0], /execution_error/);
      assert.match(notices[0], /adapter exploded/);
      assert.equal((await store.list("session-1"))[0].triggerCount, 0);
    });
  });

  it("reports a rejected execution and respects expiry/cooldown", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ expiresAt: 1_000, cooldownSeconds: 0 }),
        "agent_tool"
      );
      const notices: string[] = [];
      let calls = 0;
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => 2_000,
        isExecutionInFlight: () => true,
        async execute() {
          calls += 1;
          return { kind: "rejected", code: "grant_revoked", reason: "denied" };
        },
        onNotice: (notice) => notices.push(notice.summary),
      });
      await engine.handleSignal(signal({ type: "unrelated" }));
      await engine.handleSignal(signal({ id: "later" }));
      assert.equal(calls, 0);
      assert.equal(notices.length, 1);
      assert.match(notices[0], /ludens\.reflex\.expired.*expiresAt/);
      const reopened = createReflexEngine({
        sessionKey: "session-1",
        store: createReflexStore({ dataDir }),
        clock: () => 3_000,
        execute: async () => assert.fail("Expired rule executed"),
        onNotice: (notice) => notices.push(notice.summary),
      });
      await reopened.handleSignal(signal({ id: "after-reopen" }));
      assert.equal(notices.length, 1, "expiry notification survives a restart");
    });
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ cooldownSeconds: 60, maxTriggers: 1 }),
        "agent_tool"
      );
      const summaries: string[] = [];
      const attempts: number[] = [];
      let now = 2_000;
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => now,
        async execute(_order, attempt) {
          attempts.push(attempt);
          if (attempt === 1) return { kind: "rejected", code: "busy", reason: "An action was in flight" };
          if (attempt === 2) return { kind: "accepted", status: "rejected", summary: "Input mismatch", executionId: "attempt-2" };
          return { kind: "accepted", status: "running" };
        },
        onNotice: (notice) => summaries.push(notice.summary),
      });
      await engine.handleSignal(signal());
      await engine.handleSignal(signal());
      assert.equal(summaries.length, 1);
      assert.match(summaries[0], /busy/);
      const [rejected] = await store.list("session-1");
      assert.equal(rejected.triggerCount, 0);
      assert.equal(rejected.lastTriggeredAt, undefined);
      assert.equal(rejected.rejectedCount, 1);
      now += 1_000;
      await engine.handleSignal(signal({ id: "event-3" }));
      assert.match(summaries[1], /standing_order_not_started.*attempt-2.*Input mismatch/);
      assert.equal((await store.list("session-1"))[0].triggerCount, 0);
      await engine.handleSignal(signal({ id: "event-4" }));
      assert.deepEqual(attempts, [1, 2, 3]);
      assert.equal(summaries.length, 4);
      assert.equal((await store.list("session-1"))[0].triggerCount, 1);
    });
  });

  it("resolves readable skill identifiers, dynamic $event input bindings, and interruptActive", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const [set] = createReflexTools({
        store,
        sessionKey: "session-1",
        clock: () => 10_000,
        generateId: () => "order-dyn",
        resolveSkill: (id) =>
          id === "grid.move_step" || id === "sk_grid_move" ? SKILL : undefined,
      });

      // Rejects unknown skill identifier and malformed $event bindings.
      const unknownSkill = await set.handler(
        {
          eventType: "entity_entered",
          conditions: [],
          skill: "grid.nonexistent",
          inputs: {},
        },
        { signal: new AbortController().signal } as never
      );
      assert.equal(unknownSkill.status, "failed");

      assert.throws(
        () => validateOrderInputs({ target: { $event: "payload.__proto__" } }),
        ReflexError
      );
      assert.throws(
        () =>
          validateOrderInputs({
            target: { $event: "payload.id", extra: true },
          }),
        ReflexError
      );

      // Creates order via readable skillId with dynamic $event binding & interruptActive.
      const created = await set.handler(
        {
          eventType: "entity_entered",
          conditions: [
            { field: "payload.actorId", op: "exists", value: true },
          ],
          skill: "grid.move_step",
          inputs: {
            targetId: { $event: "payload.actorId" },
            nested: [{ source: { $event: "source" } }],
            mode: "direct",
          },
          interruptActive: true,
          cooldownSeconds: 0,
        },
        { signal: new AbortController().signal } as never
      );
      assert.equal(created.status, "completed");
      const [stored] = await store.list("session-1");
      assert.deepEqual(stored.skill, SKILL);
      assert.equal(stored.interruptActive, true);

      // Also accepts { skillId } object shorthand.
      const [set2] = createReflexTools({
        store,
        sessionKey: "session-1",
        clock: () => 10_000,
        generateId: () => "order-shorthand",
        resolveSkill: (id) => (id === "grid.move_step" ? SKILL : undefined),
      });
      const created2 = await set2.handler(
        {
          eventType: "other_event",
          conditions: [],
          skill: { skillId: "grid.move_step" },
          inputs: { targetId: { $event: "payload.missingField" } },
          cooldownSeconds: 0,
        },
        { signal: new AbortController().signal } as never
      );
      assert.equal(created2.status, "completed");

      const receivedInputs: Readonly<Record<string, unknown>>[] = [];
      const notices: { outcome: string; summary: string }[] = [];
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => 11_000,
        async execute(_order, _triggerIndex, resolvedInputs) {
          receivedInputs.push(resolvedInputs);
          return { kind: "accepted", executionId: "exec-dyn", status: "completed" };
        },
        onNotice: (notice) =>
          notices.push({ outcome: notice.outcome, summary: notice.summary }),
      });

      // Bound payload field resolves cleanly into execute's resolvedInputs.
      await engine.handleSignal(
        signal({
          id: "evt-dyn-1",
          type: "entity_entered",
          payload: { actorId: "ent_77" },
        })
      );
      assert.deepEqual(receivedInputs, [
        {
          targetId: "ent_77",
          nested: [{ source: "gridworld-events" }],
          mode: "direct",
        },
      ]);
      assert.equal(notices[0]?.outcome, "started");

      // Missing or null $event field fails closed without executing or fabricating a value.
      const directMissing = resolveOrderInputs(
        { targetId: { $event: "payload.missingField" } },
        signal({ payload: {} })
      );
      assert.deepEqual(directMissing, {
        ok: false,
        missingPath: "payload.missingField",
      });
      const directNull = resolveOrderInputs(
        { targetId: { $event: "payload.nullField" } },
        signal({ payload: { nullField: null } })
      );
      assert.deepEqual(directNull, {
        ok: false,
        missingPath: "payload.nullField",
      });
      await engine.handleSignal(
        signal({
          id: "evt-dyn-2",
          type: "other_event",
          payload: {},
        })
      );
      assert.equal(receivedInputs.length, 1);
      assert.equal(notices[1]?.outcome, "not_started");
      assert.match(notices[1]?.summary ?? "", /missing_event_field/);
      assert.match(notices[1]?.summary ?? "", /payload\.missingField/);
    });
  });

  it("accepts optional note or description alias on reflex__set and persists note", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      const tools = createReflexTools({
        store,
        sessionKey: "session-1",
        resolveSkill: async () => SKILL,
        clock: () => 1_000,
      });
      const setTool = tools.find((tool) => tool.name === REFLEX_TOOL_NAMES.set);
      assert.ok(setTool);

      const viaDescription = await setTool.handler(
        {
          eventType: "entity_entered",
          conditions: [{ field: "urgency", op: "eq", value: "high" }],
          skill: "grid.move_step",
          inputs: { target: "east" },
          description: "Retreat from nearby hostile",
        },
        {} as never
      );
      assert.equal(viaDescription.status, "completed");

      const viaNote = await setTool.handler(
        {
          eventType: "entity_entered",
          conditions: [],
          skill: "grid.move_step",
          inputs: { target: "west" },
          note: "Second standing rule",
        },
        {} as never
      );
      assert.equal(viaNote.status, "completed");

      const tooLong = await setTool.handler(
        {
          eventType: "entity_entered",
          conditions: [],
          skill: "grid.move_step",
          inputs: { target: "west" },
          description: "x".repeat(201),
        },
        {} as never
      );
      assert.equal(tooLong.status, "failed");

      // Reload from disk using a fresh store instance to verify persistence validation.
      const reloaded = await createReflexStore({ dataDir }).list("session-1");
      assert.deepEqual(
        reloaded.map((entry) => entry.note),
        ["Retreat from nearby hostile", "Second standing rule"]
      );
    });
  });
});
