import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  matchesOrder,
  validateConditions,
  type StandingOrder,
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
        { ...order(), createdAt: "now" },
        { ...order(), lastTriggeredAt: "now" },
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
  it("accepts the whitelisted fields and operators", () => {
    const conditions = validateConditions([
      { field: "type", op: "eq", value: "hit" },
      { field: "source", op: "in", value: ["a", "b"] },
      { field: "urgency", op: "exists", value: true },
      { field: "category", op: "ne", value: "x" },
    ]);
    assert.equal(conditions.length, 4);
  });

  it("rejects payload fields and malformed conditions", () => {
    const cases: unknown[] = [
      "no",
      Array.from({ length: 9 }, () => ({ field: "type", op: "eq", value: 1 })),
      [{ field: "payload", op: "eq", value: 1 }],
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
      await engine.handleSignal(signal({ id: "event-2" }));
      assert.deepEqual(calls, [1]);
      assert.equal(notices.length, 1);
      assert.match(notices[0], /standing_order_started/);
      assert.match(notices[0], /agent_standing_order/);
      const stored = (await store.list("session-1"))[0];
      assert.equal(stored.triggerCount, 1);
      assert.equal(stored.lastTriggeredAt, now);
      assert.equal(await store.list("session-1").then((x) => x.length), 1);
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
      assert.equal((await store.list("session-1"))[0].triggerCount, 1);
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
        async execute() {
          calls += 1;
          return { kind: "rejected", code: "grant_revoked", reason: "denied" };
        },
        onNotice: (notice) => notices.push(notice.summary),
      });
      await engine.handleSignal(signal());
      assert.equal(calls, 0);
      assert.equal(notices.length, 0);
    });
    await withDir(async (dataDir) => {
      const store = createReflexStore({ dataDir });
      await store.create(
        "session-1",
        order({ cooldownSeconds: 5 }),
        "agent_tool"
      );
      const summaries: string[] = [];
      let now = 2_000;
      const engine = createReflexEngine({
        sessionKey: "session-1",
        store,
        clock: () => now,
        async execute() {
          return { kind: "rejected", code: "grant_revoked", reason: "denied" };
        },
        onNotice: (notice) => summaries.push(notice.summary),
      });
      await engine.handleSignal(signal());
      await engine.handleSignal(signal({ id: "event-2" }));
      assert.equal(summaries.length, 1);
      assert.match(summaries[0], /grant_revoked/);
      now += 6_000;
      await engine.handleSignal(signal({ id: "event-3" }));
      assert.equal(summaries.length, 2);
    });
  });
});
