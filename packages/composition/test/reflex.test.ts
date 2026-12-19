import assert from "node:assert/strict";
import fs, { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { SkillIrDocument } from "@ludensagent/capabilities/ir/types";
import { validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import type { GameSignal } from "@ludensagent/core/events";

import {
  MAX_ACTIVE_STANDING_ORDERS,
  MAX_RETAINED_EXPIRED_STANDING_ORDERS,
  REFLEX_TOOL_NAMES,
  ReflexError,
  createReflexEngine,
  createReflexStore,
  createReflexTools,
  isAllowedSignalField,
  isStandingOrderActive,
  matchesOrder,
  resolveOrderInputs,
  signalToIrInputs,
  standingOrderRemainingMs,
  standingOrderSkillLabel,
  validateConditions,
  validateOrderInputs,
  type StandingOrder,
  type StandingOrderTriggerNotice,
} from "@ludensagent/composition/reflex";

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
      assert.ok(first.inputs);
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
  const IR_SKILL = {
    ...SKILL,
    contentHash:
      "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  };
  const sampleIrProgram: SkillIrDocument = {
    format: "ludens.skill-ir",
    schemaVersion: 1,
    root: {
      type: "call",
      callId: "step_1",
      target: IR_SKILL,
      inputs: {
        target: { type: "ref", source: "input", path: ["payload", "direction"] },
      },
    },
    outputs: {
      ok: { type: "literal", value: true },
    },
  };

  const sampleEventInputSchema = {
    type: "object" as const,
    fields: {
      eventType: { type: "string" as const },
      urgency: { type: "string" as const },
      payload: {
        type: "object" as const,
        fields: {
          direction: { type: "string" as const },
        },
        optional: [] as readonly string[],
      },
    },
    optional: [] as readonly string[],
  };

  function irOrder(overrides: Partial<StandingOrder> = {}): StandingOrder {
    return {
      id: "order-ir-1",
      eventType: "entity_entered",
      conditions: [{ field: "urgency", op: "eq", value: "high" }],
      program: sampleIrProgram,
      eventInputSchema: sampleEventInputSchema,
      summarySkills: ["grid.move_step"],
      createdAt: 1_000,
      expiresAt: 100_000,
      maxTriggers: 5,
      triggerCount: 0,
      cooldownSeconds: 5,
      note: "Step away when threat approaches",
      ...overrides,
    };
  }

  it("exposes only reflex__clear and reflex__list (no reflex__set) and renders compact IR and legacy summaries", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir, clock: () => 2_000 });
      const tools = createReflexTools({
        store,
        sessionKey: "session-1",
        clock: () => 2_000,
      });
      assert.deepEqual(
        tools.map((tool) => tool.name),
        [REFLEX_TOOL_NAMES.clear, REFLEX_TOOL_NAMES.list]
      );
      const [clear, list] = tools;
      await store.create("session-1", order({ id: "order-legacy" }), "agent_tool");
      await store.create("session-1", irOrder({ id: "order-ir" }), "agent_tool");

      const listed = await list.handler({}, {
        signal: new AbortController().signal,
      } as never);
      assert.equal(listed.status, "completed");
      const parsed = JSON.parse(listed.content) as {
        activeCount: number;
        expiredCount: number;
        orders: Array<Record<string, unknown>>;
      };
      assert.equal(parsed.activeCount, 2);
      assert.equal(parsed.expiredCount, 0);
      assert.equal(parsed.orders.length, 2);
      assert.equal(parsed.orders[0]?.id, "order-legacy");
      assert.equal(parsed.orders[0]?.status, "active");
      assert.equal(parsed.orders[0]?.skillLabel, "grid.move_step");
      assert.equal(parsed.orders[0]?.format, "legacy");
      assert.equal("inputs" in (parsed.orders[0] ?? {}), false);
      assert.equal("skill" in (parsed.orders[0] ?? {}), false);
      assert.equal(parsed.orders[1]?.id, "order-ir");
      assert.equal(parsed.orders[1]?.status, "active");
      assert.equal(parsed.orders[1]?.skillLabel, "grid.move_step");
      assert.deepEqual(parsed.orders[1]?.summarySkills, ["grid.move_step"]);
      assert.equal(parsed.orders[1]?.note, "Step away when threat approaches");
      assert.equal(parsed.orders[1]?.format, "ir");
      assert.equal("program" in (parsed.orders[1] ?? {}), false);
      assert.equal("eventInputSchema" in (parsed.orders[1] ?? {}), false);
      assert.equal(standingOrderSkillLabel(irOrder({ summarySkills: ["a", "b"] })), "a+b");

      const removed = await clear.handler(
        { orderId: "order-legacy" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(removed.status, "completed");
      assert.deepEqual((await store.list("session-1")).map((entry) => entry.id), ["order-ir"]);

      const missing = await clear.handler(
        { orderId: "order-legacy" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(missing.status, "failed");
      const invalidClear = await clear.handler(
        { orderId: "" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(invalidClear.status, "failed");

      const clearedSecond = await clear.handler(
        { orderId: "order-ir" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(clearedSecond.status, "completed");
      assert.deepEqual(await store.list("session-1"), []);
    });
  });

  it("bounds retained expired orders on create, replaceOrders, and markExpired while preserving active orders", async () => {
    assert.equal(MAX_RETAINED_EXPIRED_STANDING_ORDERS, 20);
    for (const invalidCap of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => createReflexStore({ dataDir: "x", maxRetainedExpiredOrders: invalidCap }),
        (error: unknown) => error instanceof ReflexError && error.code === "invalid_input",
        `invalid maxRetainedExpiredOrders=${String(invalidCap)}`
      );
    }

    await withDir(async (dataDir) => {
      let now = 50_000;
      const store = createReflexStore({
        dataDir,
        clock: () => now,
        maxRetainedExpiredOrders: 2,
      });
      assert.equal(isStandingOrderActive(order({ expiresAt: 60_000, triggerCount: 0, maxTriggers: 2 }), now), true);
      assert.equal(isStandingOrderActive(order({ expiresAt: 50_000, triggerCount: 0, maxTriggers: 2 }), now), false);
      assert.equal(isStandingOrderActive(order({ expiresAt: 60_000, triggerCount: 2, maxTriggers: 2 }), now), false);

      // Seed 3 expired orders (trigger-exhausted at 12_000, time-expired at 20_000, time-expired at 35_000)
      // plus 1 active order; creating another active order prunes only the oldest expired order.
      const sessionDir = join(dataDir, "sessions", "prune-s");
      await mkdir(sessionDir, { recursive: true });
      await writeFile(
        join(sessionDir, "reflex.json"),
        JSON.stringify([
          order({ id: "exp-exhausted-old", createdAt: 1_000, expiresAt: 999_000, triggerCount: 2, maxTriggers: 2, lastTriggeredAt: 12_000 }),
          order({ id: "exp-time-mid", createdAt: 2_000, expiresAt: 20_000, triggerCount: 0, maxTriggers: 5 }),
          order({ id: "active-1", createdAt: 3_000, expiresAt: 90_000, triggerCount: 0, maxTriggers: 5 }),
          order({ id: "exp-time-new", createdAt: 4_000, expiresAt: 35_000, triggerCount: 0, maxTriggers: 5 }),
        ]),
        "utf8"
      );

      await store.create(
        "prune-s",
        order({ id: "active-2", createdAt: 50_000, expiresAt: 95_000 }),
        "agent_tool"
      );
      assert.deepEqual(
        (await store.list("prune-s")).map((entry) => entry.id),
        ["exp-time-mid", "active-1", "exp-time-new", "active-2"]
      );

      // Marking an active or missing order does nothing; marking an expired order prunes oldest expired.
      assert.equal(await store.markExpired("prune-s", "active-1", now), null);
      assert.equal(await store.markExpired("prune-s", "missing-id", now), null);

      // Advance clock so active-1 expires and markExpired transitions it -> oldest expired (exp-time-mid) is pruned.
      now = 91_000;
      const marked = await store.markExpired("prune-s", "active-1", now);
      assert.equal(marked?.expiryNotifiedAt, 91_000);
      assert.equal(await store.markExpired("prune-s", "active-1", now), null);
      assert.deepEqual(
        (await store.list("prune-s")).map((entry) => entry.id),
        ["active-1", "exp-time-new", "active-2"]
      );

      // Advance clock so active-2 also expires; replaceOrders installs active-3 and caps expired to 2 most recent.
      now = 96_000;
      await store.replaceOrders(
        "prune-s",
        {
          removeIds: [],
          createOrders: [irOrder({ id: "active-3", createdAt: 96_000, expiresAt: 200_000 })],
        },
        "agent_tool"
      );
      assert.deepEqual(
        (await store.list("prune-s")).map((entry) => entry.id),
        ["active-1", "active-2", "active-3"]
      );
    });
  });

  it("supports atomic removeMany and clearActive on ReflexStore without erasing expired history", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir, clock: () => 10_000 });
      await store.create("batch-s", order({ id: "a1", expiresAt: 50_000 }), "agent_tool");
      await store.create("batch-s", order({ id: "a2", expiresAt: 60_000 }), "agent_tool");
      await store.create("batch-s", order({ id: "exp1", expiresAt: 5_000 }), "agent_tool");

      const partial = await store.removeMany("batch-s", ["a1", "missing", "a1"]);
      assert.deepEqual(partial, { removedIds: ["a1"], missingIds: ["missing"] });
      assert.deepEqual((await store.list("batch-s")).map((entry) => entry.id), ["a2", "exp1"]);

      const noneFound = await store.removeMany("batch-s", ["missing-2"]);
      assert.deepEqual(noneFound, { removedIds: [], missingIds: ["missing-2"] });

      const cleared = await store.clearActive("batch-s");
      assert.deepEqual(cleared, ["a2"]);
      assert.deepEqual((await store.list("batch-s")).map((entry) => entry.id), ["exp1"]);

      const clearedAgain = await store.clearActive("batch-s", 10_000);
      assert.deepEqual(clearedAgain, []);
    });
  });

  it("layers reflex__list across compact active-only, includeExpired, and single-order full IR detail", async () => {
    await withDir(async (dataDir) => {
      const now = 20_000;
      const store = createReflexStore({ dataDir, clock: () => now });
      const [, list] = createReflexTools({ store, sessionKey: "layered", clock: () => now });

      await store.create(
        "layered",
        irOrder({ id: "exp-old", createdAt: 1_000, expiresAt: 5_000, note: "Old expired" }),
        "agent_tool"
      );
      await store.create(
        "layered",
        order({ id: "act-legacy", createdAt: 2_000, expiresAt: 80_000, triggerCount: 1, maxTriggers: 4 }),
        "agent_tool"
      );
      await store.create(
        "layered",
        irOrder({ id: "exp-new", createdAt: 3_000, expiresAt: 15_000, note: "Recent expired" }),
        "agent_tool"
      );
      await store.create(
        "layered",
        irOrder({ id: "act-ir", createdAt: 4_000, expiresAt: 90_000, triggerCount: 0, maxTriggers: 5 }),
        "agent_tool"
      );

      const cases = [
        {
          label: "default active-only compact list omits IR program and expired orders",
          args: {},
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "completed");
            const body = JSON.parse(res.content) as {
              activeCount: number;
              expiredCount: number;
              orders: Array<Record<string, unknown>>;
            };
            assert.equal(body.activeCount, 2);
            assert.equal(body.expiredCount, 2);
            assert.deepEqual(body.orders.map((entry) => entry.id), ["act-legacy", "act-ir"]);
            assert.deepEqual(body.orders.map((entry) => entry.status), ["active", "active"]);
            assert.equal(body.orders[0]?.remainingTriggers, 3);
            assert.equal(body.orders[1]?.remainingTriggers, 5);
            for (const entry of body.orders) {
              assert.equal("program" in entry, false);
              assert.equal("eventInputSchema" in entry, false);
              assert.equal("inputs" in entry, false);
              assert.equal("skill" in entry, false);
            }
          },
        },
        {
          label: "includeExpired places active orders before newest-first expired summaries without IR AST",
          args: { includeExpired: true },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "completed");
            const body = JSON.parse(res.content) as {
              activeCount: number;
              expiredCount: number;
              orders: Array<Record<string, unknown>>;
            };
            assert.equal(body.activeCount, 2);
            assert.equal(body.expiredCount, 2);
            assert.deepEqual(body.orders.map((entry) => entry.id), [
              "act-legacy",
              "act-ir",
              "exp-new",
              "exp-old",
            ]);
            assert.deepEqual(body.orders.map((entry) => entry.status), [
              "active",
              "active",
              "expired",
              "expired",
            ]);
            for (const entry of body.orders) {
              assert.equal("program" in entry, false);
            }
          },
        },
        {
          label: "orderId returns full single-order detail including compiled IR program",
          args: { orderId: "act-ir" },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "completed");
            const body = JSON.parse(res.content) as {
              orders?: unknown;
              order: Record<string, unknown>;
            };
            assert.equal(body.orders, undefined);
            assert.equal(body.order.id, "act-ir");
            assert.equal(body.order.status, "active");
            assert.deepEqual(body.order.program, sampleIrProgram);
            assert.ok(body.order.eventInputSchema);
          },
        },
        {
          label: "orderId can also inspect an expired order in full detail",
          args: { orderId: "exp-old", includeExpired: true },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "completed");
            const body = JSON.parse(res.content) as { order: Record<string, unknown> };
            assert.equal(body.order.id, "exp-old");
            assert.equal(body.order.status, "expired");
            assert.deepEqual(body.order.program, sampleIrProgram);
          },
        },
        {
          label: "unknown orderId fails with not_found",
          args: { orderId: "does-not-exist" },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "failed");
            assert.equal(res.metadata?.errorCode, "not_found");
          },
        },
        {
          label: "empty orderId fails with invalid_arguments",
          args: { orderId: "   " },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "failed");
            assert.equal(res.metadata?.errorCode, "invalid_arguments");
          },
        },
        {
          label: "non-boolean includeExpired fails with invalid_arguments",
          args: { includeExpired: "yes" },
          check: (res: Awaited<ReturnType<typeof list.handler>>) => {
            assert.equal(res.status, "failed");
            assert.equal(res.metadata?.errorCode, "invalid_arguments");
          },
        },
      ];

      for (const tc of cases) {
        const res = await list.handler(tc.args as Record<string, unknown>, {} as never);
        tc.check(res);
      }
    });
  });

  it("supports single orderId, batch orderIds, and all: true in reflex__clear with strict validation", async () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly args: Record<string, unknown>;
      readonly seedActive?: boolean;
      readonly expectedStatus: "completed" | "failed";
      readonly expectedErrorCode?: string;
      readonly expectedBody?: Record<string, unknown>;
      readonly expectedRemaining: readonly string[];
    }> = [
      {
        label: "single orderId removes one active order",
        args: { orderId: "a1" },
        expectedStatus: "completed",
        expectedBody: { removed: true, removedCount: 1, removedIds: ["a1"] },
        expectedRemaining: ["a2", "e1"],
      },
      {
        label: "single orderId with all: false still removes target order",
        args: { orderId: "a1", all: false },
        expectedStatus: "completed",
        expectedBody: { removed: true, removedCount: 1, removedIds: ["a1"] },
        expectedRemaining: ["a2", "e1"],
      },
      {
        label: "single missing orderId returns not_found",
        args: { orderId: "ghost" },
        expectedStatus: "failed",
        expectedErrorCode: "not_found",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "batch orderIds removes multiple orders and deduplicates repeats",
        args: { orderIds: ["a1", "a2", "a1"] },
        expectedStatus: "completed",
        expectedBody: { removed: true, removedCount: 2, removedIds: ["a1", "a2"] },
        expectedRemaining: ["e1"],
      },
      {
        label: "batch orderIds partial hit reports removedIds and missingIds honestly",
        args: { orderIds: ["a1", "ghost"] },
        expectedStatus: "completed",
        expectedBody: {
          removed: true,
          removedCount: 1,
          removedIds: ["a1"],
          missingIds: ["ghost"],
        },
        expectedRemaining: ["a2", "e1"],
      },
      {
        label: "batch orderIds with zero hits fails with not_found",
        args: { orderIds: ["ghost-1", "ghost-2"] },
        expectedStatus: "failed",
        expectedErrorCode: "not_found",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "all: true clears all active orders while preserving expired history",
        args: { all: true },
        expectedStatus: "completed",
        expectedBody: { removed: true, removedCount: 2, removedIds: ["a1", "a2"] },
        expectedRemaining: ["e1"],
      },
      {
        label: "all: true when no active orders exist succeeds idempotently with removed: false",
        args: { all: true },
        seedActive: false,
        expectedStatus: "completed",
        expectedBody: { removed: false, removedCount: 0, removedIds: [] },
        expectedRemaining: ["e1"],
      },
      {
        label: "empty arguments rejected",
        args: {},
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "all: false alone rejected",
        args: { all: false },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "non-boolean all rejected",
        args: { all: "true" },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "whitespace orderId rejected",
        args: { orderId: "   " },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "empty orderIds array rejected",
        args: { orderIds: [] },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "orderIds containing blank string rejected",
        args: { orderIds: ["a1", ""] },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "combining orderId and orderIds rejected",
        args: { orderId: "a1", orderIds: ["a2"] },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "combining orderId and all: true rejected",
        args: { orderId: "a1", all: true },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
      {
        label: "combining orderIds and all: true rejected",
        args: { orderIds: ["a1"], all: true },
        expectedStatus: "failed",
        expectedErrorCode: "invalid_arguments",
        expectedRemaining: ["a1", "a2", "e1"],
      },
    ];

    for (const tc of cases) {
      await withDir(async (dataDir) => {
        const now = 10_000;
        const store = createReflexStore({ dataDir, clock: () => now });
        const [clear] = createReflexTools({ store, sessionKey: "clear-s", clock: () => now });
        if (tc.seedActive !== false) {
          await store.create("clear-s", order({ id: "a1", expiresAt: 50_000 }), "agent_tool");
          await store.create("clear-s", irOrder({ id: "a2", expiresAt: 60_000 }), "agent_tool");
        }
        await store.create("clear-s", order({ id: "e1", expiresAt: 5_000 }), "agent_tool");

        const res = await clear.handler(tc.args, {} as never);
        assert.equal(res.status, tc.expectedStatus, tc.label);
        if (tc.expectedErrorCode !== undefined) {
          assert.equal(res.metadata?.errorCode, tc.expectedErrorCode, tc.label);
        }
        if (tc.expectedBody !== undefined) {
          assert.deepEqual(JSON.parse(res.content), tc.expectedBody, tc.label);
        }
        assert.deepEqual(
          (await store.list("clear-s")).map((entry) => entry.id),
          tc.expectedRemaining,
          tc.label
        );
      });
    }
  });

  it("atomically replaces orders and enforces origin and active standing-order cap", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir, clock: () => 2_000 });
      await assert.rejects(
        store.replaceOrders(
          "session-1",
          { removeIds: [], createOrders: [irOrder()] },
          "operator" as never
        ),
        (error: unknown) => error instanceof ReflexError && error.code === "non_agent_source"
      );

      await store.create("session-1", order({ id: "keep-1" }), "agent_tool");
      await store.create("session-1", order({ id: "old-1" }), "agent_tool");
      const replaced = await store.replaceOrders(
        "session-1",
        {
          removeIds: ["old-1", "nonexistent"],
          createOrders: [irOrder({ id: "new-ir-1" })],
        },
        "agent_tool"
      );
      assert.deepEqual(replaced.removedIds, ["old-1"]);
      assert.deepEqual(replaced.createdOrders.map((entry) => entry.id), ["new-ir-1"]);
      assert.deepEqual(
        (await store.list("session-1")).map((entry) => entry.id),
        ["keep-1", "new-ir-1"]
      );

      // Fill up to MAX_ACTIVE_STANDING_ORDERS and verify overflow fails atomically.
      const fill: StandingOrder[] = [];
      for (let i = 0; i < MAX_ACTIVE_STANDING_ORDERS - 2; i += 1) {
        fill.push(irOrder({ id: `fill-${i}` }));
      }
      await store.replaceOrders("session-1", { removeIds: [], createOrders: fill }, "agent_tool");
      assert.equal((await store.list("session-1")).length, MAX_ACTIVE_STANDING_ORDERS);

      await assert.rejects(
        store.replaceOrders(
          "session-1",
          { removeIds: [], createOrders: [irOrder({ id: "overflow" })] },
          "agent_tool"
        ),
        (error: unknown) => error instanceof ReflexError && error.code === "limit"
      );
      assert.equal((await store.list("session-1")).length, MAX_ACTIVE_STANDING_ORDERS);
    });
  });

  it("executes an IR standing order with signalToIrInputs and records trigger evidence", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        irOrder({ id: "ir-exec-1", cooldownSeconds: 0, maxTriggers: 2 }),
        "agent_tool"
      );
      const received: { order: StandingOrder; inputs: Readonly<Record<string, unknown>> }[] = [];
      const notices: StandingOrderTriggerNotice[] = [];
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => 2_000,
        async execute(matchedOrder, _triggerIndex, resolvedInputs) {
          received.push({ order: matchedOrder, inputs: resolvedInputs });
          return { kind: "accepted", executionId: "exec-ir-1", status: "completed" };
        },
        onNotice: (notice) => notices.push(notice),
      });
      const sig = signal({
        id: "evt-ir-1",
        type: "entity_entered",
        urgency: "high",
        payload: { direction: "north", distance: 4 },
      });
      assert.deepEqual(signalToIrInputs(sig), {
        type: "entity_entered",
        source: "gridworld-events",
        category: "movement",
        urgency: "high",
        summary: "an entity entered a cell",
        timestamp: 1_500,
        payload: { direction: "north", distance: 4 },
      });
      await engine.handleSignal(sig);
      assert.equal(received.length, 1);
      assert.deepEqual(received[0]?.order.program, sampleIrProgram);
      assert.deepEqual(received[0]?.inputs, signalToIrInputs(sig));
      assert.equal(notices[0]?.outcome, "started");
      assert.match(notices[0]?.summary ?? "", /"orderId":"ir-exec-1"/);
      assert.equal((await store.list("session-1"))[0]?.triggerCount, 1);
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
      let now = 2_000;
      const [, list] = createReflexTools({
        store: createReflexStore({ dataDir, clock: () => now }),
        sessionKey: "s",
        clock: () => now,
      });
      const notices: StandingOrderTriggerNotice[] = [];
      const cases = [
        { label: "idle start", at: 2_000, result: { kind: "accepted" }, triggers: 1, preemptions: 0, lastPreemptedAt: undefined, confirmed: false },
        { label: "confirmed interruption", at: 3_000, result: { kind: "accepted", preempted: true }, triggers: 2, preemptions: 1, lastPreemptedAt: 3_000, confirmed: true },
        { label: "rejected start", at: 4_000, result: { kind: "accepted", status: "rejected", preempted: true }, triggers: 2, preemptions: 1, lastPreemptedAt: 3_000, confirmed: false },
        { label: "uninterrupted start", at: 5_000, result: { kind: "accepted", preempted: false }, triggers: 3, preemptions: 1, lastPreemptedAt: 3_000, confirmed: false },
        { label: "second interruption", at: 6_000, result: { kind: "accepted", preempted: true }, triggers: 4, preemptions: 2, lastPreemptedAt: 6_000, confirmed: true },
      ] as const;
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
      const [clear] = createReflexTools({ store, sessionKey: "s" });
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

  it("resolves dynamic $event input bindings, persists note on disk reload, and fails closed on missing or null event fields", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });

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

      await store.create(
        "session-1",
        order({
          id: "order-dyn",
          eventType: "entity_entered",
          conditions: [
            { field: "payload.actorId", op: "exists", value: true },
          ],
          inputs: {
            targetId: { $event: "payload.actorId" },
            nested: [{ source: { $event: "source" } }],
            mode: "direct",
          },
          interruptActive: true,
          cooldownSeconds: 0,
          note: "Retreat from nearby hostile",
        }),
        "agent_tool"
      );

      await store.create(
        "session-1",
        order({
          id: "order-missing-binding",
          eventType: "other_event",
          conditions: [],
          inputs: { targetId: { $event: "payload.missingField" } },
          cooldownSeconds: 0,
          note: "Second standing rule",
        }),
        "agent_tool"
      );

      // Reload from disk using a fresh store instance to verify persistence validation.
      const reloaded = await createReflexStore({ dataDir }).list("session-1");
      assert.deepEqual(
        reloaded.map((entry) => entry.note),
        ["Retreat from nearby hostile", "Second standing rule"]
      );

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

  it("emits rate-limited factual coverage notices for unhandled urgent declared events without acting autonomously", async () => {
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      let now = 1_000_000;
      let executions = 0;
      const notices: Array<{ id: string; outcome: string; summary: string }> = [];

      const engine = createReflexEngine({
        sessionKey: "session-cov",
        store,
        clock: () => now,
        observableEventTypes: new Set(["entity.fuse", "world.hazard_exposed"]),
        unhandledEventNoticeCooldownMs: 60_000,
        async execute() {
          executions += 1;
          return { kind: "accepted", executionId: "exec-cov", status: "completed" };
        },
        onNotice: (notice) =>
          notices.push({
            id: notice.id,
            outcome: notice.outcome,
            summary: notice.summary,
          }),
      });

      const cases: readonly {
        readonly label: string;
        readonly advanceMs: number;
        readonly signal: Partial<GameSignal>;
        readonly expectOutcome?: string;
        readonly expectCountDelta: number;
      }[] = [
        {
          label: "normal urgency declared event is ignored",
          advanceMs: 0,
          signal: { id: "cov-1", type: "entity.fuse", urgency: "normal" },
          expectCountDelta: 0,
        },
        {
          label: "high urgency undeclared event is ignored",
          advanceMs: 1_000,
          signal: { id: "cov-2", type: "chat.received", urgency: "high" },
          expectCountDelta: 0,
        },
        {
          label: "high urgency declared event emits unhandled_urgent fact",
          advanceMs: 1_000,
          signal: { id: "cov-3", type: "entity.fuse", urgency: "high" },
          expectOutcome: "unhandled_urgent",
          expectCountDelta: 1,
        },
        {
          label: "repeat within cooldown for same eventType is suppressed",
          advanceMs: 10_000,
          signal: { id: "cov-4", type: "entity.fuse", urgency: "critical" },
          expectCountDelta: 0,
        },
        {
          label: "different declared eventType fires independently during cooldown",
          advanceMs: 1_000,
          signal: { id: "cov-5", type: "world.hazard_exposed", urgency: "critical" },
          expectOutcome: "unhandled_urgent",
          expectCountDelta: 1,
        },
        {
          label: "same eventType fires again once cooldown elapses",
          advanceMs: 60_000,
          signal: { id: "cov-6", type: "entity.fuse", urgency: "high" },
          expectOutcome: "unhandled_urgent",
          expectCountDelta: 1,
        },
      ];

      for (const testCase of cases) {
        now += testCase.advanceMs;
        const before = notices.length;
        await engine.handleSignal(signal(testCase.signal));
        assert.equal(
          notices.length - before,
          testCase.expectCountDelta,
          `${testCase.label}: unexpected notice count delta`,
        );
        if (testCase.expectOutcome !== undefined) {
          const latest = notices.at(-1);
          assert.equal(latest?.outcome, testCase.expectOutcome, testCase.label);
          assert.equal(latest?.id, `reflex:coverage:${testCase.signal.type}:${now}`, testCase.label);
          assert.match(latest?.summary ?? "", /ludens\.reflex\.unhandled_urgent_event/, testCase.label);
          assert.match(latest?.summary ?? "", /reflex__design/, testCase.label);
        }
      }

      // Autonomy check: coverage notices never execute skills or auto-mount standing orders.
      assert.equal(executions, 0);
      assert.equal((await store.list("session-cov")).length, 0);

      // Active standing order for the eventType suppresses unhandled_urgent even if conditions don't match.
      await store.create(
        "session-cov",
        order({
          id: "order-active-fuse",
          eventType: "entity.fuse",
          conditions: [{ field: "payload.source", op: "eq", value: "visual" }],
          createdAt: now,
          expiresAt: now + 30_000,
          note: "guard creeper",
        }),
        "agent_tool",
      );
      now += 70_000; // past both cooldown and order expiry -> expiry notice fires, no duplicate unhandled_urgent on same signal
      const beforeExpiry = notices.length;
      await engine.handleSignal(
        signal({ id: "cov-7", type: "entity.fuse", urgency: "high", payload: { source: "sound" } }),
      );
      assert.equal(notices.length - beforeExpiry, 1, "expiry notice suppresses duplicate unhandled_urgent on same signal");
      assert.equal(notices.at(-1)?.outcome, "expired");
      assert.match(notices.at(-1)?.summary ?? "", /renewalHint.*reflex__design/);
      assert.match(notices.at(-1)?.summary ?? "", /"note":"guard creeper"/);

      // Mounting an active order suppresses unhandled_urgent completely.
      await store.create(
        "session-cov",
        order({
          id: "order-still-active",
          eventType: "world.hazard_exposed",
          conditions: [{ field: "payload.blockName", op: "eq", value: "lava" }],
          createdAt: now,
          expiresAt: now + 120_000,
        }),
        "agent_tool",
      );
      now += 70_000;
      const beforeActive = notices.length;
      await engine.handleSignal(
        signal({
          id: "cov-8",
          type: "world.hazard_exposed",
          urgency: "high",
          payload: { blockName: "water" },
        }),
      );
      assert.equal(notices.length - beforeActive, 0, "active order for eventType suppresses coverage notice");
      assert.equal(executions, 0);
    });
  });

  it("normalizes IEEE-754 -0 numbers to +0 in signalToIrInputs and resolveOrderInputs for strict L6.3 contract validation", () => {
    const negZeroSignal = signal({
      id: "evt-neg-zero",
      timestamp: -0,
      payload: {
        incomingVerticalDelta: -0,
        sourceDistance: 3.5,
        nested: { dy: -0, ok: -1 },
        items: [-0, 1, -1],
        omitted: null,
      },
    });
    const irInputs = signalToIrInputs(negZeroSignal);
    assert.equal(Object.is(irInputs.timestamp, 0), true, "timestamp -0 normalized");
    const payload = irInputs.payload as {
      incomingVerticalDelta: number;
      sourceDistance: number;
      nested: { dy: number; ok: number };
      items: number[];
      omitted?: unknown;
    };
    assert.equal(Object.is(payload.incomingVerticalDelta, 0), true, "top payload -0 normalized");
    assert.equal(payload.sourceDistance, 3.5);
    assert.equal(Object.is(payload.nested.dy, 0), true, "nested object -0 normalized");
    assert.equal(payload.nested.ok, -1);
    assert.equal(Object.is(payload.items[0], 0), true, "array element -0 normalized");
    assert.deepEqual(payload.items.slice(1), [1, -1]);
    assert.equal("omitted" in payload, false);

    // Must pass strict L6.3 contract validation without throwing "must not be -0".
    assert.doesNotThrow(() =>
      validateDataValue(
        {
          type: "object",
          fields: {
            timestamp: { type: "number" },
            payload: {
              type: "object",
              fields: {
                incomingVerticalDelta: { type: "number" },
                sourceDistance: { type: "number" },
                nested: {
                  type: "object",
                  fields: { dy: { type: "number" }, ok: { type: "number" } },
                  optional: [],
                },
                items: { type: "array", items: { type: "number" } },
              },
              optional: [],
              additional: true,
            },
          },
          optional: [],
          additional: true,
        },
        irInputs,
        "inputs"
      )
    );

    // Legacy $event input resolution also normalizes -0 values.
    const resolved = resolveOrderInputs(
      {
        dy: { $event: "payload.incomingVerticalDelta" },
        nested: { $event: "payload.nested" },
        literalZero: -0,
      },
      negZeroSignal
    );
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      assert.equal(Object.is(resolved.inputs.dy, 0), true, "bound scalar -0 normalized");
      assert.equal(Object.is(resolved.inputs.literalZero, 0), true, "literal -0 normalized");
      const boundNested = resolved.inputs.nested as { dy: number; ok: number };
      assert.equal(Object.is(boundNested.dy, 0), true, "bound nested object -0 normalized");
      assert.doesNotThrow(() =>
        validateDataValue(
          {
            type: "object",
            fields: {
              dy: { type: "number" },
              literalZero: { type: "number" },
              nested: {
                type: "object",
                fields: { dy: { type: "number" }, ok: { type: "number" } },
                optional: [],
              },
            },
            optional: [],
          },
          resolved.inputs,
          "inputs"
        )
      );
    }
  });

  it("measures standing-order TTL in online elapsed time across offline and paused gaps", async () => {
    const HOUR = 3_600_000;
    const MIN = 60_000;
    const base = order({
      id: "ord-overnight",
      createdAt: 10_000,
      expiresAt: 10_000 + HOUR,
      maxTriggers: 3,
      triggerCount: 0,
      cooldownSeconds: 5,
    });
    const cases = [
      {
        label: "no unobserved intervals expires at wall-clock expiresAt",
        target: base,
        now: 10_000 + HOUR,
        intervals: undefined,
        expectedRemainingMs: 0,
        expectedActive: false,
      },
      {
        label: "survives 10h offline gap after 30m online with 30m remaining",
        target: base,
        now: 10_000 + 30 * MIN + 10 * HOUR,
        intervals: [{ from: 10_000 + 30 * MIN, to: 10_000 + 30 * MIN + 10 * HOUR }],
        expectedRemainingMs: 30 * MIN,
        expectedActive: true,
      },
      {
        label: "merges overlapping offline and paused intervals without double-counting",
        target: base,
        now: 10_000 + 45 * MIN + 6 * HOUR,
        intervals: [
          { from: 10_000 + 20 * MIN, to: 10_000 + 20 * MIN + 4 * HOUR },
          { from: 10_000 + 20 * MIN + 2 * HOUR, to: 10_000 + 20 * MIN + 6 * HOUR },
        ],
        expectedRemainingMs: 15 * MIN,
        expectedActive: true,
      },
      {
        label: "expires once cumulative online time reaches TTL after offline gap",
        target: base,
        now: 10_000 + HOUR + 10 * HOUR,
        intervals: [{ from: 10_000 + 30 * MIN, to: 10_000 + 30 * MIN + 10 * HOUR }],
        expectedRemainingMs: 0,
        expectedActive: false,
      },
      {
        label: "open offline interval freezes online elapsed time",
        target: base,
        now: 10_000 + 24 * HOUR,
        intervals: [{ from: 10_000 + 15 * MIN }],
        expectedRemainingMs: 45 * MIN,
        expectedActive: true,
      },
      {
        label: "exhausted maxTriggers stays inactive even with offline gap",
        target: { ...base, triggerCount: 3 },
        now: 10_000 + 30 * MIN + 10 * HOUR,
        intervals: [{ from: 10_000 + 30 * MIN, to: 10_000 + 30 * MIN + 10 * HOUR }],
        expectedRemainingMs: 30 * MIN,
        expectedActive: false,
      },
      {
        label: "order without createdAt falls back to wall-clock expiresAt",
        target: { expiresAt: 10_000 + HOUR, triggerCount: 0, maxTriggers: 3 },
        now: 10_000 + HOUR + 1,
        intervals: [{ from: 10_000 + 30 * MIN, to: 10_000 + 30 * MIN + 10 * HOUR }],
        expectedRemainingMs: 0,
        expectedActive: false,
      },
    ];
    for (const entry of cases) {
      assert.equal(
        standingOrderRemainingMs(entry.target, entry.now, entry.intervals),
        entry.expectedRemainingMs,
        `${entry.label}: remainingMs`
      );
      assert.equal(
        isStandingOrderActive(entry.target, entry.now, entry.intervals),
        entry.expectedActive,
        `${entry.label}: active`
      );
    }

    const overnightIntervals = [
      { from: 10_000 + 30 * MIN, to: 10_000 + 30 * MIN + 10 * HOUR },
    ];
    const afterWake = 10_000 + 35 * MIN + 10 * HOUR;
    assert.equal(matchesOrder(base, signal(), afterWake, overnightIntervals), true);
    assert.equal(matchesOrder(base, signal(), afterWake), false);

    await withDir(async (dataDir) => {
      let now = afterWake;
      const store = createReflexStore({
        dataDir,
        clock: () => now,
        maxRetainedExpiredOrders: 0,
        readUnobservedIntervals: () => overnightIntervals,
      });
      await store.create("s1", base, "agent_tool");

      // Store must NOT treat the surviving order as expired during markExpired or pruning.
      assert.equal(await store.markExpired("s1", base.id, now, overnightIntervals), null);
      await store.create(
        "s1",
        order({ id: "ord-second", eventType: "other_event", createdAt: now, expiresAt: now + HOUR }),
        "agent_tool"
      );
      assert.deepEqual(
        (await store.list("s1")).map((entry) => entry.id),
        ["ord-overnight", "ord-second"]
      );

      // Tools report the overnight order as active with online remaining seconds.
      const [clear, list] = createReflexTools({
        store,
        sessionKey: "s1",
        clock: () => now,
        readUnobservedIntervals: () => overnightIntervals,
      });
      const listed = JSON.parse(
        (await list.handler({}, { signal: new AbortController().signal } as never)).content
      ) as { activeCount: number; orders: Array<{ id: string; status: string; remainingOnlineSeconds?: number }> };
      assert.equal(listed.activeCount, 2);
      const overnightSummary = listed.orders.find((entry) => entry.id === "ord-overnight");
      assert.equal(overnightSummary?.status, "active");
      assert.equal(overnightSummary?.remainingOnlineSeconds, 25 * 60);

      // Engine triggers the surviving order instead of emitting an expiry notice.
      const notices: StandingOrderTriggerNotice[] = [];
      let executed = 0;
      const engine = createReflexEngine({
        sessionKey: "s1",
        store,
        clock: () => now,
        readUnobservedIntervals: () => overnightIntervals,
        execute: async () => {
          executed += 1;
          return { kind: "accepted", executionId: "exec-wake", status: "completed" };
        },
        onNotice: (notice) => notices.push(notice),
      });
      await engine.handleSignal(signal({ id: "ev-wake-1" }));
      assert.equal(executed, 1);
      assert.equal(notices.some((notice) => notice.outcome === "expired"), false);

      // Once cumulative online time crosses 60m, engine expires the overnight order.
      now = 10_000 + HOUR + 10 * HOUR;
      await engine.handleSignal(signal({ id: "ev-wake-2" }));
      assert.equal(executed, 1);
      assert.equal(
        notices.some((notice) => notice.id === "reflex:ord-overnight:expired" && notice.outcome === "expired"),
        true
      );

      // clearActive removes only still-active orders (ord-second).
      const cleared = JSON.parse(
        (await clear.handler({ all: true }, { signal: new AbortController().signal } as never)).content
      ) as { removedIds: string[] };
      assert.deepEqual(cleared.removedIds, ["ord-second"]);
    });
  });
});
