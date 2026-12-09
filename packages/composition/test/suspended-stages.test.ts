import assert from "node:assert/strict";
import { test } from "node:test";

import { archiveStaleSuspendedStages } from "@ludensagent/composition/suspended-stages";
import {
  createAgendaStore,
  createInMemoryWorkingContextPersistence,
  createWorkingContextStore,
  type SetWorkingContextLifecycleInput,
  type WorkingContextStore,
} from "@ludensagent/core/context-state";

const sessionId = "session-1";
const minute = 60_000;

async function stageFixture() {
  let now = minute;
  const store = createWorkingContextStore({
    persistence: createInMemoryWorkingContextPersistence(),
    clock: () => now,
  });
  const agenda = createAgendaStore({ clock: () => now });
  const [item] = await agenda.add([{ text: "Survey the area" }]);
  const closed = await store.create({ sessionId, summary: "Earlier stage", select: false });
  const active = await store.create({ sessionId, summary: "Continue exploring" });
  now = 10 * minute;
  const stage = await store.create({
    sessionId, horizon: "stage", summary: "Survey", select: false, agendaItemId: item.id,
  });
  await agenda.activateForWorkspace(item.id, stage.workspaceId);
  const suspended = await store.setLifecycle({
    sessionId, workspaceId: stage.workspaceId, expectedRevision: stage.revision,
    operationId: "suspend", lifecycle: "suspended", switchKind: "prerequisite",
    switchReason: "Check the trail first",
  });
  return { store, agenda, active, closed, suspended, setTime: (at: number) => { now = at; } };
}

test("archives only eligible suspended stages and preserves agenda and selection", async t => {
  for (const example of [
    { name: "no eligible suspended stages requires no body reads", activeIsSuspended: true, newer: 0, age: 90 },
    { name: "a stage remains resumable after one detour", newer: 1, age: 89 },
    { name: "two newer stages including one closed detour", newer: 2, age: 3, reason: /2 newer stages/ },
    { name: "90 online minutes", newer: 0, age: 90, reason: /90 online minutes/ },
    { name: "ten hours offline and paused leave only one online minute", newer: 0, age: 601, excluded: true },
  ] as const) {
    await t.test(example.name, async () => {
      const { store, agenda, active, closed, suspended, setTime } = await stageFixture();
      const project = await store.create({ sessionId, horizon: "project", summary: "Map", select: false });
      await store.setLifecycle({
        sessionId, workspaceId: project.workspaceId, expectedRevision: project.revision,
        operationId: "suspend-project", lifecycle: "suspended",
      });
      for (let index = 0; index < example.newer; index++) {
        setTime(suspended.updatedAt + index * minute);
        const detour = await store.create({ sessionId, summary: `Detour ${index + 1}`, select: false });
        if (index === 0) {
          await store.setLifecycle({
            sessionId, workspaceId: detour.workspaceId, expectedRevision: detour.revision,
            operationId: "close-detour", lifecycle: "closed",
          });
        }
      }
      setTime(suspended.updatedAt + 2 * minute);
      const alreadyClosed = await store.setLifecycle({
        sessionId, workspaceId: closed.workspaceId, expectedRevision: closed.revision,
        operationId: "close-earlier-stage", lifecycle: "closed",
      });
      const now = suspended.updatedAt + example.age * minute;
      setTime(now);
      const agendaBefore = await agenda.list();
      const workspaceIds = (await store.list(sessionId)).map(ws => ws.workspaceId).sort();
      const writes: SetWorkingContextLifecycleInput[] = [];
      const get = t.mock.fn(store.get);
      const storePort: WorkingContextStore = {
        ...store,
        get,
        async setLifecycle(input) {
          writes.push(input);
          return store.setLifecycle(input);
        },
        create: () => assert.fail("archive must never create a replacement workspace"),
        select: () => assert.fail("archive must never select a replacement workspace"),
      };
      const excluded = "excluded" in example;
      const fastPath = "activeIsSuspended" in example;
      const archived = await archiveStaleSuspendedStages({
        store: storePort, sessionId, now,
        activeWorkspaceId: fastPath ? suspended.workspaceId : active.workspaceId,
        offlineIntervals: excluded ? [{ from: suspended.updatedAt, to: now - 301 * minute }] : [],
        pausedIntervals: excluded ? [{ from: now - 301 * minute, to: now - minute }] : [],
      });

      if (example.reason !== undefined) {
        assert.deepEqual(archived, [suspended.workspaceId]);
        assert.equal(writes.length, 1);
        const { revisionReason, ...write } = writes[0];
        assert.match(revisionReason ?? "", example.reason);
        assert.deepEqual(write, {
          sessionId, workspaceId: suspended.workspaceId, expectedRevision: 2,
          operationId: `auto-archive-suspended:${suspended.workspaceId}:r2`, lifecycle: "closed",
        });
        const result = await store.get(sessionId, suspended.workspaceId);
        assert.equal(result?.lifecycle, "closed");
        assert.equal(result.switchKind, "prerequisite");
        assert.equal(result.switchReason, "Check the trail first");
      } else {
        assert.deepEqual(archived, []);
        assert.deepEqual(writes, []);
        assert.deepEqual(await store.get(sessionId, suspended.workspaceId), suspended);
      }
      if (fastPath) assert.equal(get.mock.callCount(), 0);
      assert.deepEqual(await agenda.list(), agendaBefore);
      assert.deepEqual(await store.getActive(sessionId), active);
      assert.deepEqual((await store.list(sessionId)).map(ws => ws.workspaceId).sort(), workspaceIds);
      assert.equal((await store.get(sessionId, project.workspaceId))?.lifecycle, "suspended");
      assert.deepEqual(await store.get(sessionId, closed.workspaceId), alreadyClosed);
      if (example.newer === 1) {
        const resumed = await store.select(sessionId, suspended.workspaceId, { reopen: true });
        assert.equal(resumed.lifecycle, "open");
      }
    });
  }
});

test("ignores missing or ineligible bodies returned after listing", async () => {
  const { store, suspended } = await stageFixture();
  for (const body of [null, { ...suspended, horizon: "project" }] as const) {
    const archived = await archiveStaleSuspendedStages({
      store: {
        ...store,
        get: async (sid, id) => id === suspended.workspaceId ? body : store.get(sid, id),
        setLifecycle: () => assert.fail("archive requires an eligible stage body"),
      },
      sessionId, now: 100 * minute, offlineIntervals: [], pausedIntervals: [],
    });
    assert.deepEqual(archived, []);
  }
});

test("skips a concurrent workspace resume or close", async t => {
  for (const change of ["resume", "close"] as const) {
    await t.test(change, async () => {
      const { store, suspended } = await stageFixture();
      const archived = await archiveStaleSuspendedStages({
        store: {
          ...store,
          async setLifecycle(input) {
            if (change === "resume") {
              await store.select(sessionId, suspended.workspaceId, { reopen: true });
            } else {
              await store.setLifecycle({ ...input, operationId: "agent-close" });
            }
            return store.setLifecycle(input);
          },
        },
        sessionId, now: 11 * minute, offlineIntervals: [], pausedIntervals: [],
        maxNewerStages: 3, maxOnlineAgeMs: minute,
      });
      assert.deepEqual(archived, []);
      assert.equal((await store.get(sessionId, suspended.workspaceId))?.lifecycle, change === "resume" ? "open" : "closed");
    });
  }
});

test("propagates unrelated lifecycle failures", async t => {
  const { store } = await stageFixture();
  for (const [label, failure] of [
    ["uncoded error", new Error("unexpected failure")],
    ["coded storage error", Object.assign(new Error("disk failure"), { code: "storage_unavailable" })],
    ["non-Error rejection", "storage failure"],
  ] as const) {
    await t.test(label, async () => {
      await assert.rejects(archiveStaleSuspendedStages({
        store: { ...store, setLifecycle: () => Promise.reject(failure) },
        sessionId, now: 100 * minute, offlineIntervals: [], pausedIntervals: [],
      }), (error: unknown) => error === failure);
    });
  }
});
