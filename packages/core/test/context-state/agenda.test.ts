import assert from "node:assert/strict";
import test from "node:test";
import { testContext } from "../tools/helpers.ts";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgendaStore, createAgendaTools, createFileAgendaPersistence, createInMemoryAgendaPersistence,
  type AgendaItem, type AgendaItemHorizon, type AgendaItemStatus, type AgendaLimits, type AgendaRecord,
} from "@ludensagent/core/context-state";

test("agenda deduplicates matching open and active items across languages", async () => {
  for (const [original, similar] of [
    ["Study the northern ridge", "study the northern ridge route"],
    ["调查北部山脊", "调查北部山脊路线"],
    ["A", "a"],
  ]) {
    let now = 1;
    const store = createAgendaStore({ clock: () => now++ });
    const [first] = await store.add([{ text: original, note: "first" }]);
    await store.activateForWorkspace(first.id, "ws_1");
    const [duplicate] = await store.add([{ text: similar, note: "second" }]);
    assert.equal(duplicate.id, "ag_1", original);
    assert.equal(duplicate.deduplicated, true, original);
    assert.equal(duplicate.note, "first", original);
    assert.ok(duplicate.updatedAt > first.updatedAt, original);
    assert.deepEqual(await store.listOpen(), [], original);
  }
});

test("agenda tool accepts explicit edits and returns structured failures", async () => {
  const [tool] = createAgendaTools({ store: createAgendaStore() });
  const call = (args: Record<string, unknown>) => tool.handler(args, { ...testContext(), toolCallId: "call_agenda" });
  assert.equal(tool.name, "context__agenda");
  for (const args of [
    { operation: "add", text: "one" },
    { operation: "add", items: [{ text: "two", kind: "idea", horizon: "soon" }] },
    { operation: "update", id: "ag_1", text: "edited", kind: "question", horizon: "later", note: "review" },
    { operation: "done", id: "ag_1", note: "observed" },
    { operation: "drop", id: "ag_2" },
  ]) assert.equal((await call(args)).status, "completed", JSON.stringify(args));
  const list = await call({ operation: "list", status: "all" });
  assert.deepEqual(JSON.parse(list.content).items.map((item: { status: string }) => item.status), ["dropped", "done"]);
  for (const args of [
    { operation: "add" }, { operation: "add", items: [] }, { operation: "add", items: ["invalid"] },
    { operation: "add", kind: "alien", text: "one" }, { operation: "add", horizon: "never", text: "one" },
    { operation: "update", id: "ag_1" }, { operation: "done" }, { operation: "drop", id: "unknown" },
    { operation: "list", status: "wrong" }, { operation: "list", limit: 0 }, { operation: "unknown" },
  ]) assert.equal((await call(args)).metadata?.errorCode, "invalid_request", JSON.stringify(args));
});

test("default agenda limits accept 200 text and 180 note characters without truncation", async () => {
  const store = createAgendaStore();
  const [tool] = createAgendaTools({ store });
  const context = { ...testContext(), toolCallId: "call_limits" };
  for (const [field, limit] of [["text", 200], ["note", 180]] as const) {
    assert.partialDeepStrictEqual(tool.parameters, { properties: { [field]: { maxLength: limit } } }, field);
    const value = "X".repeat(limit);
    const args = { operation: "add", text: "with note", [field]: value };
    const result = await tool.handler(args, context);
    assert.equal(result.status, "completed", `${field} at ${limit}`);
    assert.ok((await store.listOpen()).some(item => item[field] === value), field);
    const rejected = await tool.handler({ ...args, [field]: value + "X" }, context);
    assert.equal(rejected.metadata?.errorCode, "invalid_request", `${field} at ${limit + 1}`);
  }
});

test("bounded agenda protects active items, sheds later work first and trims terminal history", async () => {
  let now = 100;
  const store = createAgendaStore({ clock: () => ++now, limits: { maxOpenItems: 3, maxHistoryItems: 1 } });
  await store.add([{ text: "first", horizon: "soon" }, { text: "second" }, { text: "third" }]);
  await store.activateForWorkspace("ag_2", "ws_a");
  await store.add([{ text: "fourth", horizon: "soon" }]);
  assert.equal((await store.get("ag_3"))?.status, "dropped");
  assert.equal((await store.get("ag_2"))?.status, "active");
  const [fifth] = await store.add([{ text: "fifth", horizon: "soon" }]);
  assert.equal(fifth.id, "ag_5");
  assert.equal((await store.get("ag_1"))?.status, "dropped");
  assert.equal(await store.get("ag_3"), null);
  assert.deepEqual((await store.listOpen(2)).map(item => item.id), ["ag_5", "ag_4"]);
  const active = await store.activateForWorkspace("ag_5", "ws_b");
  assert.equal(active.attempts, 1);
  const demoted = await store.get("ag_2");
  assert.equal(demoted?.status, "open");
  assert.equal(demoted?.workspaceId, undefined);
  await store.releaseWorkspace("ws_a");
  assert.equal((await store.get("ag_5"))?.status, "active");
  await store.releaseWorkspace("ws_b");
  assert.equal((await store.get("ag_5"))?.status, "open");
  assert.equal((await store.activateForWorkspace("ag_5", "ws_c")).attempts, 2);
  await store.setStatus("ag_5", "done", { note: "resolved" });
  const [again] = await store.add([{ text: "fifth" }]);
  assert.equal(again.deduplicated, false);
  assert.equal(again.id, "ag_6");
  assert.equal(again.status, "open");
  assert.equal((await store.get("ag_2"))?.status, "open", "completing an item freed a slot");
  await store.add([{ text: "seventh", horizon: "soon" }]);
  assert.equal((await store.get("ag_2"))?.status, "dropped", "oldest later item loses its slot");
});

test("file agenda atomically replaces records, recovers after failed write and resumes stable ids", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agenda-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "session", "agenda.json");
  const persistence = createFileAgendaPersistence({ filePath });
  assert.equal(await persistence.load(), null);
  const store = createAgendaStore({ persistence });
  await Promise.all(["north", "south", "west"].map(text => store.add([{ text }])));
  const before = await readFile(filePath, "utf8");
  await mkdir(filePath + ".tmp");
  await assert.rejects(store.add([{ text: "east" }]));
  assert.equal(await readFile(filePath, "utf8"), before);
  await rm(filePath + ".tmp", { recursive: true });
  const reopened = createAgendaStore({ persistence: createFileAgendaPersistence({ filePath }) });
  assert.equal((await reopened.add([{ text: "east" }]))[0].id, "ag_4");
  assert.deepEqual(await readdir(join(dir, "session")), ["agenda.json"]);
  assert.equal((await reopened.get("ag_2"))?.text, "south");
  const item = (await reopened.get("ag_1"))!;
  for (const record of [
    {}, { lastId: 0, items: null }, { lastId: 9, items: [item, item] },
    ...[{ id: "invalid" }, { text: "" }, { kind: "bad" }, { horizon: "bad" }, { status: "bad" },
      { attempts: -1 }, { createdAt: -1 }, { updatedAt: -1 }, { workspaceId: 1 }, { note: false }].map(
      fields => ({ lastId: 9, items: [{ ...item, ...fields }] })),
  ]) {
    await writeFile(filePath, JSON.stringify(record));
    await assert.rejects(persistence.load(), /Invalid persisted agenda/, JSON.stringify(record));
  }
  await rm(filePath);
  await mkdir(filePath);
  await assert.rejects(persistence.load());
});

test("edits, dedup thresholds, ordering and validation survive failed requests", async () => {
  let now = 100;
  const persistence = createInMemoryAgendaPersistence();
  const store = createAgendaStore({ clock: () => ++now, persistence });
  const [first] = await store.add([{ text: "alpha beta gamma delta epsilon zeta" }]);
  const [different] = await store.add([{ text: "alpha beta gamma delta iota kappa" }]);
  assert.equal(different.deduplicated, false, "four of six is below 80 percent");
  const [duplicate] = await store.add([{ text: "alpha beta gamma delta epsilon eta", note: "new" }]);
  assert.equal(duplicate.id, first.id, "five of six exceeds 80 percent");
  assert.equal(duplicate.note, "new");
  await store.update({ id: different.id, kind: "idea" });
  await store.setStatus(different.id, "active");
  await store.setStatus(first.id, "active");
  assert.deepEqual((await store.list({ status: "active", limit: 1 })).map(item => item.id), [first.id]);
  const entries = await store.list();
  assert.equal(entries.length, 2);
  for (const run of [
    () => store.add([]), () => store.add(Array(9).fill({ text: "many" })),
    () => store.add([{ text: " " }]), () => store.add([{ text: "X".repeat(201) }]),
    () => store.setStatus(first.id, "done", { note: "X".repeat(181) }),
    () => store.activateForWorkspace(first.id, " "), () => store.list({ limit: -1 }),
    () => store.setStatus(first.id, "invalid" as AgendaItem["status"]),
    () => store.list({ status: "invalid" as AgendaItem["status"] }),
    () => store.add([{ text: "valid" }, { text: "" }]),
  ]) await assert.rejects(run(), { code: "invalid_request" });
  assert.deepEqual(await store.list(), entries);
  assert.throws(() => createAgendaStore({ limits: { maxTextChars: 0 } }), /positive integer/);
});

test("agenda tool cancellation and filters leave explicit item state intact", async () => {
  const store = createAgendaStore();
  const [tool] = createAgendaTools({ store, limits: { maxBatchAdd: 2 } });
  const context = { ...testContext(), toolCallId: "agu" };
  const call = (args: Record<string, unknown>) => tool.handler(args, context);
  const abort = AbortSignal.abort();
  assert.equal((await tool.handler({ operation: "add", text: "ignored" }, { ...context, signal: abort })).status, "cancelled");
  for (const [args, status] of [
    [{ operation: "add", text: "original" }, "completed"],
    [{ operation: "update", id: "ag_1", text: "replacement" }, "completed"],
    [{ operation: "update", id: "ag_1", note: "note" }, "completed"],
    [{ operation: "list", limit: 1 }, "completed"],
    [{ operation: "list", status: "active" }, "completed"],
    [{ operation: "unknown", id: "ag_1" }, "failed"],
    [{ operation: "add", items: [null] }, "failed"],
    [{ operation: "add", items: {} }, "failed"],
    [{ operation: "add", items: [{ text: "1" }, { text: "2" }, { text: "3" }] }, "failed"],
  ] as const) assert.equal((await call(args)).status, status, JSON.stringify(args));
  assert.equal((await store.get("ag_1"))?.text, "replacement");
});

test("agenda list projects human-readable createdAge and updatedAge from the injected clock", async () => {
  const base = 1_700_000_000_000;
  let now = base;
  const store = createAgendaStore({ clock: () => now });
  const [tool] = createAgendaTools({ store, clock: () => now });
  const call = (args: Record<string, unknown>) => tool.handler(args, { ...testContext(), toolCallId: "call_age" });

  await store.add([{ text: "Explore eastern corridor", horizon: "soon", note: "prior note" }]);
  // Check each relative age bucket using independent literals.
  const cases = [
    ["same instant", 0, "0sec ago"],
    ["sub-minute", 45_000, "45sec ago"],
    ["minutes (not bare m)", 12 * 60_000, "12min ago"],
    ["hours", 8 * 3_600_000, "8h ago"],
    ["below 48h stays hours", 47 * 3_600_000, "47h ago"],
    ["48h switches to days", 48 * 3_600_000, "2d ago"],
    ["multi-day", 5 * 86_400_000, "5d ago"],
  ] as const;
  for (const [label, elapsedMs, expected] of cases) {
    now = base + elapsedMs;
    const listed = await call({ operation: "list", status: "open" });
    assert.equal(listed.status, "completed", label);
    const [item] = JSON.parse(listed.content).items as Array<{ createdAge?: string; updatedAge?: string }>;
    assert.equal(item.createdAge, expected, `${label}: createdAge`);
    assert.equal(item.updatedAge, expected, `${label}: updatedAge`);
    assert.doesNotMatch(item.createdAge ?? "", /^\d+m ago$/, `${label}: avoids bare m unit`);
  }

  // Divergent createdAge vs updatedAge after an edit.
  now = base + 8 * 3_600_000;
  await store.update({ id: "ag_1", note: "refreshed" });
  now = base + 8 * 3_600_000 + 5 * 60_000;
  const diverged = JSON.parse((await call({ operation: "list", status: "open" })).content).items[0] as {
    createdAge?: string;
    updatedAge?: string;
  };
  assert.equal(diverged.createdAge, "8h ago");
  assert.equal(diverged.updatedAge, "5min ago");

  // Clock skew (now < timestamp) clamps to 0sec ago; non-positive timestamps omit relative ages.
  now = base - 5_000;
  const skewed = JSON.parse((await call({ operation: "list", status: "open" })).content).items[0] as {
    createdAge?: string;
    updatedAge?: string;
  };
  assert.equal(skewed.createdAge, "0sec ago");
  assert.equal(skewed.updatedAge, "0sec ago");

  const zeroStore = createAgendaStore({ clock: () => 0 });
  await zeroStore.add([{ text: "Zero epoch entry" }]);
  const [zeroTool] = createAgendaTools({ store: zeroStore, clock: () => 60_000 });
  const zeroItem = JSON.parse((await zeroTool.handler({ operation: "list" }, { ...testContext(), toolCallId: "call_zero" })).content).items[0] as {
    createdAge?: string;
    updatedAge?: string;
  };
  assert.equal(zeroItem.createdAge, undefined);
  assert.equal(zeroItem.updatedAge, undefined);
});

test("later reserve protects long-horizon items from open-item eviction", async () => {
  const cases: Array<{
    label: string;
    limits?: Partial<AgendaLimits>;
    steps: Array<{ text: string; horizon?: AgendaItemHorizon; activate?: boolean }>;
    expected: Array<[string, AgendaItemStatus]>;
    liveCount: number;
  }> = [
    {
      label: "default reserve keeps every later item while the oldest soon item is shed",
      steps: [
        { text: "later alpha" }, { text: "later beta" }, { text: "later gamma" },
        ...Array.from({ length: 10 }, (_, i) => ({ text: "soon " + (i + 1), horizon: "soon" as const })),
      ],
      expected: [
        ["later alpha", "open"], ["later beta", "open"], ["later gamma", "open"],
        ["soon 1", "dropped"], ["soon 2", "open"], ["soon 10", "open"],
      ],
      liveCount: 12,
    },
    {
      label: "later overflow above the reserve sheds only the excess later item, then soon items",
      limits: { maxOpenItems: 6, minLaterReserve: 4 },
      steps: [
        { text: "later 1" }, { text: "later 2" }, { text: "later 3" }, { text: "later 4" }, { text: "later 5" },
        { text: "soon 1", horizon: "soon" }, { text: "soon 2", horizon: "soon" }, { text: "soon 3", horizon: "soon" },
      ],
      expected: [
        ["later 1", "dropped"], ["later 2", "open"], ["later 3", "open"], ["later 4", "open"], ["later 5", "open"],
        ["soon 1", "dropped"], ["soon 2", "open"], ["soon 3", "open"],
      ],
      liveCount: 6,
    },
    {
      label: "zero reserve reproduces later-first eviction",
      limits: { maxOpenItems: 3, minLaterReserve: 0 },
      steps: [
        { text: "later 1" }, { text: "later 2" },
        { text: "soon 1", horizon: "soon" }, { text: "soon 2", horizon: "soon" },
      ],
      expected: [
        ["later 1", "dropped"], ["later 2", "open"], ["soon 1", "open"], ["soon 2", "open"],
      ],
      liveCount: 3,
    },
    {
      label: "no open soon items fall back to dropping the oldest open later item without touching active items",
      limits: { maxOpenItems: 2, minLaterReserve: 2 },
      steps: [
        { text: "soon anchor", horizon: "soon", activate: true }, { text: "later 1" }, { text: "later 2" },
      ],
      expected: [["soon anchor", "active"], ["later 1", "dropped"], ["later 2", "open"]],
      liveCount: 2,
    },
  ];

  for (const { label, limits, steps, expected, liveCount } of cases) {
    let now = 0;
    const store = createAgendaStore({ clock: () => ++now, ...(limits === undefined ? {} : { limits }) });
    for (const step of steps) {
      const [item] = await store.add([{
        text: step.text, ...(step.horizon === undefined ? {} : { horizon: step.horizon }),
      }]);
      assert.equal(item.deduplicated, false, `${label}: ${step.text} should be a new item`);
      if (step.activate) await store.activateForWorkspace(item.id, "ws_" + item.id);
    }
    const items = await store.list({ status: "all" });
    const byText = new Map(items.map(item => [item.text, item]));
    for (const [text, status] of expected) {
      assert.equal(byText.get(text)?.status, status, `${label}: ${text}`);
    }
    const live = items.filter(item => item.status === "open" || item.status === "active");
    assert.equal(live.length, liveCount, `${label}: live item count`);
  }

  // Persisted state can hold several active items; an over-capacity write must stop instead of evicting them.
  const persisted: AgendaRecord = {
    lastId: 3,
    items: [1, 2, 3].map(index => ({
      id: "ag_" + index, text: "active " + index, kind: "goal", horizon: "later", status: "active",
      attempts: 1, createdAt: index, updatedAt: index, workspaceId: "ws_" + index,
    })),
  };
  const store = createAgendaStore({
    persistence: {
      async load() { return structuredClone(persisted); },
      async save(record) { Object.assign(persisted, structuredClone(record)); },
    },
    limits: { maxOpenItems: 2, minLaterReserve: 2 },
  });
  const [overflowing] = await store.add([{ text: "new open item" }]);
  assert.equal(overflowing.deduplicated, false);
  assert.equal(overflowing.status, "dropped");
  for (const id of ["ag_1", "ag_2", "ag_3"]) {
    assert.equal((await store.get(id))?.status, "active", `${id} stays active`);
  }
});

test("minLaterReserve validation rejects invalid limits and derives a fitting default", () => {
  const invalid: Array<[string, Partial<AgendaLimits> & Record<string, unknown>, RegExp]> = [
    ["negative reserve", { minLaterReserve: -1 }, /minLaterReserve must be a non-negative integer within maxOpenItems/],
    ["fractional reserve", { minLaterReserve: 1.5 }, /minLaterReserve must be a non-negative integer within maxOpenItems/],
    ["reserve above maxOpenItems", { maxOpenItems: 3, minLaterReserve: 4 }, /minLaterReserve must be a non-negative integer within maxOpenItems/],
    ["unknown limit key", { unknownLimit: 1 }, /unknownLimit must be a positive integer agenda limit/],
  ];
  for (const [label, limits, pattern] of invalid) {
    assert.throws(() => createAgendaStore({ limits }), pattern, label);
  }
  // A custom maxOpenItems below the default reserve derives a fitting reserve instead of throwing.
  assert.doesNotThrow(() => createAgendaStore({ limits: { maxOpenItems: 3 } }));
  assert.doesNotThrow(() => createAgendaStore({ limits: { maxOpenItems: 2, minLaterReserve: 0 } }));
});

test("agenda tool supports atomic batch status updates, mixed batch ops, and actionable add guidance", async () => {
  let now = 1_000;
  const store = createAgendaStore({
    clock: () => ++now,
    limits: { maxOpenItems: 4, minLaterReserve: 1, maxBatchAdd: 4 },
  });
  const [tool] = createAgendaTools({ store, limits: { maxOpenItems: 4, minLaterReserve: 1, maxBatchAdd: 4 }, clock: () => now });
  const call = (args: Record<string, unknown>) => tool.handler(args, { ...testContext(), toolCallId: "call_batch" });

  // Seed 4 open items (at full maxOpenItems capacity).
  const seeded = await call({
    operation: "add",
    items: [
      { text: "Light base perimeter", horizon: "soon" },
      { text: "Craft iron shield", horizon: "soon" },
      { text: "Hunt spiders for bed wool", horizon: "soon" },
      { text: "Locate stronghold", horizon: "later" },
    ],
  });
  assert.equal(seeded.status, "completed");

  // Batch done via ids updates multiple items atomically with shared note.
  const doneBatch = await call({ operation: "done", ids: ["ag_1", "ag_2"], note: "verified complete" });
  assert.equal(doneBatch.status, "completed", doneBatch.content);
  const doneItems = JSON.parse(doneBatch.content).items as AgendaItem[];
  assert.deepEqual(doneItems.map((item) => [item.id, item.status, item.note]), [
    ["ag_1", "done", "verified complete"],
    ["ag_2", "done", "verified complete"],
  ]);

  // Refill to capacity (ag_3, ag_4, ag_5, ag_6 = 4 open).
  assert.equal((await call({
    operation: "add",
    items: [
      { text: "Mine iron at y=16", horizon: "soon" },
      { text: "Expand wheat farm", horizon: "soon" },
    ],
  })).status, "completed");

  // Mixed batch closes 2 items, updates 1, and adds 1 at capacity without evicting remaining open items.
  const mixed = await call({
    operation: "batch",
    ops: [
      { op: "drop", id: "ag_3", note: "bed already placed" },
      { op: "done", id: "ag_5", note: "smelted iron" },
      { op: "update", id: "ag_6", text: "Expand irrigated wheat farm", horizon: "soon", note: "8 plots" },
      { op: "add", text: "Enter Nether for blaze rods", kind: "goal", horizon: "soon" },
    ],
  });
  assert.equal(mixed.status, "completed", mixed.content);
  const mixedItems = JSON.parse(mixed.content).items as Array<AgendaItem & { deduplicated?: boolean }>;
  assert.deepEqual(mixedItems.map((item) => [item.id, item.status]), [
    ["ag_3", "dropped"],
    ["ag_5", "done"],
    ["ag_6", "open"],
    ["ag_7", "open"],
  ]);
  assert.equal(mixedItems[2]?.text, "Expand irrigated wheat farm");
  assert.equal(mixedItems[3]?.deduplicated, false);
  // ag_4 (later) must survive because ag_3 and ag_5 were closed inside the same atomic write.
  assert.equal((await store.get("ag_4"))?.status, "open");

  // Batch drop via ids works too.
  const dropBatch = await call({ operation: "drop", ids: ["ag_6", "ag_7"], note: "superseded" });
  assert.equal(dropBatch.status, "completed", dropBatch.content);
  assert.equal((await store.get("ag_6"))?.status, "dropped");
  assert.equal((await store.get("ag_7"))?.status, "dropped");

  // Atomicity: a failing later op must leave earlier ops untouched.
  const atomicFail = await call({
    operation: "batch",
    ops: [
      { op: "done", id: "ag_4", note: "should roll back" },
      { op: "drop", id: "ag_999" },
    ],
  });
  assert.equal(atomicFail.metadata?.errorCode, "invalid_request");
  assert.equal((await store.get("ag_4"))?.status, "open", "atomic rollback must keep ag_4 open");

  // Actionable error message when caller mistakes add items for batch done/drop ops.
  const mistakenAdd = await call({
    operation: "add",
    items: [{ id: "ag_4", op: "done", note: "finished" }],
  });
  assert.equal(mistakenAdd.metadata?.errorCode, "invalid_request");
  assert.match(mistakenAdd.content, /batch|done|drop/i);

  // Validation matrix for malformed batch / ids requests.
  const invalidCases: ReadonlyArray<Record<string, unknown>> = [
    { operation: "done", id: "ag_4", ids: ["ag_4"] },
    { operation: "done", ids: [] },
    { operation: "done", ids: ["ag_4", "ag_4"] },
    { operation: "done", ids: [" "] },
    { operation: "done", ids: ["ag_1", "ag_2", "ag_3", "ag_4", "ag_5"] },
    { operation: "batch" },
    { operation: "batch", ops: [] },
    { operation: "batch", ops: [{ op: "add" }] },
    { operation: "batch", ops: [{ op: "done" }] },
    { operation: "batch", ops: [{ op: "update", id: "ag_4" }] },
    { operation: "batch", ops: [{ op: "unknown", id: "ag_4" }] },
    { operation: "batch", ops: [null] },
  ];
  for (const args of invalidCases) {
    const res = await call(args);
    assert.equal(res.metadata?.errorCode, "invalid_request", JSON.stringify(args));
  }
  assert.equal((await store.get("ag_4"))?.status, "open", "invalid requests must leave ag_4 open");

  // Fallback path: a custom AgendaStore without optional batch() still supports done ids and mixed batch ops.
  const fallbackBase = createAgendaStore();
  await fallbackBase.add([{ text: "alpha" }, { text: "beta" }]);
  const { batch: _omitBatch, ...legacyStore } = fallbackBase;
  const [legacyTool] = createAgendaTools({ store: legacyStore });
  const legacyRes = await legacyTool.handler(
    {
      operation: "batch",
      ops: [
        { op: "done", id: "ag_1", note: "done via fallback" },
        { op: "update", id: "ag_2", note: "updated via fallback" },
        { op: "add", text: "gamma" },
      ],
    },
    { ...testContext(), toolCallId: "call_legacy" }
  );
  assert.equal(legacyRes.status, "completed", legacyRes.content);
  assert.equal((await fallbackBase.get("ag_1"))?.status, "done");
  assert.equal((await fallbackBase.get("ag_2"))?.note, "updated via fallback");
  assert.equal((await fallbackBase.get("ag_3"))?.text, "gamma");
});

test("agenda checkAfterSeconds supports non-blocking reminders, due-first ordering, clearing, persistence, and validation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agenda-check-after-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "agenda.json");
  const base = 1_700_000_000_000;
  let now = base;
  const persistence = createFileAgendaPersistence({ filePath });
  const store = createAgendaStore({ persistence, clock: () => now });
  const [tool] = createAgendaTools({ store, clock: () => now });
  const call = (args: Record<string, unknown>) =>
    tool.handler(args, { ...testContext(), toolCallId: "call_reminder" });

  // Add item with non-blocking checkAfterSeconds alongside a regular soon item.
  const addLater = await call({
    operation: "add",
    text: "Check irrigated plot maturity",
    horizon: "later",
    checkAfterSeconds: 600,
  });
  assert.equal(addLater.status, "completed", addLater.content);
  const [addedReminder] = JSON.parse(addLater.content).items as Array<AgendaItem>;
  assert.equal(addedReminder.id, "ag_1");
  assert.equal(addedReminder.checkAfterAt, base + 600_000);

  now = base + 1_000;
  const addSoon = await call({ operation: "add", text: "Smelt iron batch", horizon: "soon" });
  assert.equal(addSoon.status, "completed", addSoon.content);

  // Deduplicating a live item with checkAfterSeconds refreshes its reminder timestamp.
  now = base + 5_000;
  const dedup = await call({
    operation: "add",
    text: "check irrigated plot maturity",
    checkAfterSeconds: 300,
  });
  assert.equal(dedup.status, "completed", dedup.content);
  assert.equal(JSON.parse(dedup.content).items[0].checkAfterAt, base + 305_000);

  // Before due: soon item sorts ahead of later reminder; list reports due=false and checkInSeconds.
  now = base + 105_000;
  const beforeList = JSON.parse((await call({ operation: "list", status: "open" })).content).items as Array<
    AgendaItem & { due?: boolean; checkInSeconds?: number }
  >;
  assert.deepEqual(beforeList.map((i) => i.id), ["ag_2", "ag_1"]);
  const beforeRem = beforeList.find((i) => i.id === "ag_1")!;
  assert.equal(beforeRem.due, false);
  assert.equal(beforeRem.checkInSeconds, 200);
  assert.equal(beforeList.find((i) => i.id === "ag_2")?.due, undefined);

  // Once due: due item sorts FIRST even though horizon is "later"; list reports due=true and omits checkInSeconds.
  now = base + 305_000;
  const afterList = JSON.parse((await call({ operation: "list", status: "open" })).content).items as Array<
    AgendaItem & { due?: boolean; checkInSeconds?: number }
  >;
  assert.deepEqual(afterList.map((i) => i.id), ["ag_1", "ag_2"]);
  assert.equal(afterList[0].due, true);
  assert.equal(afterList[0].checkInSeconds, undefined);
  const openSummaries = await store.listOpen(1);
  assert.deepEqual(openSummaries.map((i) => i.id), ["ag_1"]);
  assert.equal(openSummaries[0].checkAfterAt, base + 305_000);

  // Reload from disk preserves checkAfterAt; corrupted checkAfterAt fails load.
  const reopened = createAgendaStore({ persistence: createFileAgendaPersistence({ filePath }), clock: () => now });
  assert.equal((await reopened.get("ag_1"))?.checkAfterAt, base + 305_000);

  // Batch add + update (snooze and clear via 0).
  now = base + 400_000;
  const batchRes = await call({
    operation: "batch",
    ops: [
      { op: "update", id: "ag_1", checkAfterSeconds: 0 },
      { op: "add", text: "Check smelter output", horizon: "soon", checkAfterSeconds: 90 },
    ],
  });
  assert.equal(batchRes.status, "completed", batchRes.content);
  assert.equal((await store.get("ag_1"))?.checkAfterAt, undefined);
  assert.equal((await store.get("ag_3"))?.checkAfterAt, base + 490_000);

  // Standalone update sets reminder, and activating/closing clears it.
  const setRes = await call({ operation: "update", id: "ag_2", checkAfterSeconds: 120 });
  assert.equal(setRes.status, "completed", setRes.content);
  assert.equal((await store.get("ag_2"))?.checkAfterAt, base + 520_000);
  await store.activateForWorkspace("ag_2", "ws_smelt");
  assert.equal((await store.get("ag_2"))?.checkAfterAt, undefined);
  await store.setStatus("ag_3", "done");
  assert.equal((await store.get("ag_3"))?.checkAfterAt, undefined);

  // Invalid checkAfterSeconds inputs.
  for (const args of [
    { operation: "add", text: "Zero delay on add", checkAfterSeconds: 0 },
    { operation: "add", text: "Negative delay", checkAfterSeconds: -10 },
    { operation: "add", text: "Float delay", checkAfterSeconds: 12.5 },
    { operation: "add", text: "Over max delay", checkAfterSeconds: 86_401 },
    { operation: "update", id: "ag_1", checkAfterSeconds: -1 },
    { operation: "update", id: "ag_1", checkAfterSeconds: 86_401 },
    { operation: "batch", ops: [{ op: "add", text: "Bad batch add", checkAfterSeconds: 0 }] },
  ]) {
    const res = await call(args);
    assert.equal(res.metadata?.errorCode, "invalid_request", JSON.stringify(args));
  }

  // Corrupted persisted checkAfterAt is rejected.
  const raw = JSON.parse(await readFile(filePath, "utf8")) as AgendaRecord;
  for (const bad of [0, -1, 1.5, "100", null]) {
    await writeFile(filePath, JSON.stringify({ ...raw, items: [{ ...raw.items[0], checkAfterAt: bad }] }));
    await assert.rejects(persistence.load(), /Invalid persisted agenda/, String(bad));
  }
});
