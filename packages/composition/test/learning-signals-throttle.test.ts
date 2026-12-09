import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";

import {
  createFileLearningOpportunityStore,
  createLearningSignalHub,
  type LearningHubSnapshot,
  type LearningSignal,
} from "@ludensagent/composition/learning-signals";

const now = 1_800_000_000_000;
const countEvents = {
  id: "counter",
  create() {
    let count = 0;
    return {
      id: "counter",
      subscribes: ["event"] as const,
      onFact(fact: { readonly at: number; readonly data: unknown }): LearningSignal[] {
        count += 1;
        return fact.data === "opportunity" ? [{
          kind: "recurring_failure",
          key: "example",
          severity: "notable",
          facts: { count },
          evidenceRefs: [],
          observedAt: new Date(fact.at).toISOString(),
          source: "generic_detector",
        }] : [];
      },
      snapshot() {
        return { count };
      },
    };
  },
};

it("coalesces detector-only file writes and persists compact JSON", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-learning-throttle-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = createFileLearningOpportunityStore({ dataDir });
  const hub = createLearningSignalHub({ clock: () => now, store, persistDebounceMs: 2_000 });
  hub.registerDetector(countEvents);
  const fact = { source: "event" as const, at: now, data: null };

  await hub.observe("session", fact);
  t.mock.timers.tick(1_000);
  await hub.observe("session", fact);
  assert.equal(await store.load("session"), null);

  t.mock.timers.tick(1_000);
  await hub.flush("session");
  assert.deepEqual((await store.load("session"))?.detectors, { counter: { count: 2 } });
  const raw = await readFile(join(dataDir, "sessions", "session", "learning-opportunities.json"), "utf8");
  assert.equal(raw.trimEnd(), JSON.stringify(JSON.parse(raw)));
});

it("flushes detector bursts on time, and immediately on touches, offline, or flush", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes: { sessionKey: string; snapshot: LearningHubSnapshot }[] = [];
  const hub = createLearningSignalHub({
    clock: () => now,
    persistDebounceMs: 100,
    store: {
      async load() { return null; },
      async save(sessionKey, snapshot) { writes.push({ sessionKey, snapshot }); },
    },
  });
  hub.registerDetector(countEvents);
  const observe = (sessionKey: string, data: unknown = null) =>
    hub.observe(sessionKey, { source: "event", at: now, data });

  await observe("burst");
  t.mock.timers.tick(50);
  await observe("burst");
  assert.equal(writes.length, 0);
  t.mock.timers.tick(50);
  await setImmediate();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]?.snapshot.detectors, { counter: { count: 2 } });

  await observe("touch");
  assert.equal((await observe("touch", "opportunity")).length, 1);
  assert.equal(writes[1]?.sessionKey, "touch");
  assert.deepEqual(writes[1]?.snapshot.detectors, { counter: { count: 2 } });
  assert.equal(writes[1]?.snapshot.opportunities.length, 1);

  await observe("offline");
  await hub.setOnline("offline", false);
  assert.equal(writes[2]?.sessionKey, "offline");
  assert.equal(writes[2]?.snapshot.online, false);
  assert.deepEqual(writes[2]?.snapshot.detectors, { counter: { count: 1 } });

  await observe("explicit");
  await observe("all");
  await hub.flush("explicit");
  assert.equal(writes[3]?.sessionKey, "explicit");
  const queued = observe("queued");
  await hub.flush();
  await queued;
  assert.deepEqual(writes.slice(4).map((write) => write.sessionKey).sort(), ["all", "queued"]);
  assert.deepEqual(writes[3]?.snapshot.detectors, { counter: { count: 1 } });

  t.mock.timers.tick(100);
  await setImmediate();
  assert.equal(writes.length, 6);
});

it("reports a failed background save and retries the dirty snapshot on flush", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const saved: LearningHubSnapshot[] = [];
  const hub = createLearningSignalHub({
    clock: () => now,
    persistDebounceMs: 100,
    store: {
      async load() { return null; },
      async save(_sessionKey, snapshot) {
        attempts += 1;
        if (attempts === 1) throw new Error("disk unavailable");
        saved.push(snapshot);
      },
    },
  });
  hub.registerDetector(countEvents);
  await hub.observe("retry", { source: "event", at: now, data: null });

  const warning = once(process, "warning");
  t.mock.timers.tick(100);
  const [error] = await warning;
  assert.ok(error instanceof Error);
  assert.match(error.message, /Could not persist learning signals for retry: disk unavailable/);
  assert.equal(saved.length, 0);

  await hub.flush("retry");
  assert.deepEqual(saved[0]?.detectors, { counter: { count: 1 } });
  assert.equal(attempts, 2);
});

it("rejects debounce delays that Node cannot honor", () => {
  for (const persistDebounceMs of [-1, 0.5, 2_147_483_648]) {
    assert.throws(
      () => createLearningSignalHub({ persistDebounceMs }),
      { code: "invalid_input", message: "persistDebounceMs must be an integer between 0 and 2147483647" }
    );
  }
});
