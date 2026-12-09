import assert from "node:assert/strict";
import test from "node:test";
import { testContext } from "../tools/helpers.ts";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgendaStore, createAgendaTools, createFileAgendaPersistence, createInMemoryAgendaPersistence, type AgendaItem } from "@ludensagent/core/context-state";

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
    () => store.add([{ text: " " }]), () => store.add([{ text: "X".repeat(121) }]),
    () => store.setStatus(first.id, "done", { note: "X".repeat(101) }),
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
