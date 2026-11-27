import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  MAX_SCHEDULE_WAKEUP_SECONDS,
  SCHEDULE_WAKEUP_TOOL_NAME,
  WakeupStoreError,
  createScheduleWakeupTool,
  createWakeupStore,
} from "@ludens/composition/wakeups";

async function withDir(
  run: (dataDir: string) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-wakeups-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("wakeup store and tool", () => {
  it("schedules, replaces, reads and clears one appointment", async () => {
    await withDir(async (dataDir) => {
      const store = createWakeupStore({ dataDir });
      const notifications: string[] = [];
      const unsubscribe = store.subscribe((key) => notifications.push(key));
      assert.equal(await store.read("session-1"), null);
      const first = {
        id: "w1",
        at: 2_000,
        scheduledAt: 1_000,
        mode: "fast" as const,
        note: "check the grid",
      };
      assert.equal(await store.schedule("session-1", first), null);
      assert.deepEqual(await store.read("session-1"), first);
      const second = { id: "w2", at: 5_000, scheduledAt: 2_000 };
      assert.deepEqual(await store.schedule("session-1", second), first);
      assert.deepEqual(await store.read("session-1"), second);
      await store.clear("session-1");
      assert.equal(await store.read("session-1"), null);
      unsubscribe();
      assert.deepEqual(notifications, [
        "session-1",
        "session-1",
        "session-1",
      ]);
    });
  });

  it("fails closed on corrupt records and invalid keys", async () => {
    assert.throws(() => createWakeupStore({ dataDir: "" }), WakeupStoreError);
    assert.throws(() => createWakeupStore(null as never), WakeupStoreError);
    await withDir(async (dataDir) => {
      const store = createWakeupStore({ dataDir });
      assert.throws(() => store.read("../escape"), Error);
      await mkdir(join(dataDir, "sessions", "session-1"), {
        recursive: true,
      });
      await writeFile(
        join(dataDir, "sessions", "session-1", "wakeup.json"),
        "{",
        "utf8"
      );
      await assert.rejects(store.read("session-1"), (error: unknown) => {
        assert.ok(error instanceof WakeupStoreError);
        assert.equal(error.code, "corrupt");
        return true;
      });
      await writeFile(
        join(dataDir, "sessions", "session-1", "wakeup.json"),
        JSON.stringify({ id: "", at: 1, scheduledAt: 1 }),
        "utf8"
      );
      await assert.rejects(store.read("session-1"), WakeupStoreError);
      const badRecords = [
        { id: "w", at: "now", scheduledAt: 1 },
        { id: "w", at: 1, scheduledAt: "now" },
        { id: "w", at: 1, scheduledAt: 1, mode: "deep" },
        { id: "w", at: 1, scheduledAt: 1, note: 7 },
        [],
      ];
      for (const [index, bad] of badRecords.entries()) {
        await writeFile(
          join(dataDir, "sessions", "session-1", "wakeup.json"),
          JSON.stringify(bad),
          "utf8"
        );
        await assert.rejects(
          store.read("session-1"),
          WakeupStoreError,
          `bad wakeup[${index}]`
        );
      }
      await writeFile(
        join(dataDir, "sessions", "session-1", "wakeup.json"),
        "null",
        "utf8"
      );
      assert.equal(await store.read("session-1"), null);
      await mkdir(join(dataDir, "sessions", "session-2", "wakeup.json"), {
        recursive: true,
      });
      await assert.rejects(store.read("session-2"), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "EISDIR");
        return true;
      });
    });
  });

  it("records an Agent wakeup through the tool", async () => {
    await withDir(async (dataDir) => {
      const store = createWakeupStore({ dataDir });
      let now = 10_000;
      const tool = createScheduleWakeupTool({
        store,
        sessionKey: "session-1",
        clock: () => now,
        generateId: () => "wakeup-1",
      });
      assert.equal(tool.name, SCHEDULE_WAKEUP_TOOL_NAME);
      const result = await tool.handler(
        { afterSeconds: 30, mode: "deliberate", note: "remember" },
        { signal: new AbortController().signal } as never
      );
      assert.equal(result.status, "completed");
      const scheduled = await store.read("session-1");
      assert.deepEqual(scheduled, {
        id: "wakeup-1",
        at: 40_000,
        scheduledAt: 10_000,
        mode: "deliberate",
        note: "remember",
      });
      now = 20_000;
      const replaced = await tool.handler(
        { afterSeconds: 5 },
        { signal: new AbortController().signal } as never
      );
      assert.equal(replaced.status, "completed");
      assert.match(String(replaced.content), /wakeup-1/);

      // Stored as soon as the Driver can take it, not a user-visible delay.
      const continued = await tool.handler(
        { afterSeconds: 0 },
        { signal: new AbortController().signal } as never
      );
      assert.equal(continued.status, "completed");
      assert.equal((await store.read("session-1"))?.at, 20_000);
    });
  });

  it("uses a generated id when none is injected", async () => {
    await withDir(async (dataDir) => {
      const store = createWakeupStore({ dataDir });
      const tool = createScheduleWakeupTool({
        store,
        sessionKey: "session-1",
        clock: () => 0,
      });
      const result = await tool.handler(
        { afterSeconds: 1 },
        { signal: new AbortController().signal } as never
      );
      assert.equal(result.status, "completed");
      const wakeup = await store.read("session-1");
      assert.equal(typeof wakeup?.id, "string");
      assert.equal((wakeup?.id.length ?? 0) > 0, true);
    });
  });

  it("rejects invalid tool arguments", async () => {
    await withDir(async (dataDir) => {
      const tool = createScheduleWakeupTool({
        store: createWakeupStore({ dataDir }),
        sessionKey: "session-1",
        clock: () => 0,
      });
      const cases: readonly Record<string, unknown>[] = [
        { afterSeconds: MAX_SCHEDULE_WAKEUP_SECONDS + 1 },
        { afterSeconds: 1.5 },
        { afterSeconds: "1" },
        { afterSeconds: 1, mode: "deep" },
        { afterSeconds: 1, note: 7 },
        { afterSeconds: 1, note: "x".repeat(2_001) },
      ];
      for (const [index, args] of cases.entries()) {
        const result = await tool.handler(args as never, {
          signal: new AbortController().signal,
        } as never);
        assert.equal(result.status, "failed", `case ${index}`);
      }
      const atBound = await tool.handler(
        { afterSeconds: MAX_SCHEDULE_WAKEUP_SECONDS },
        { signal: new AbortController().signal } as never
      );
      assert.equal(atBound.status, "completed");
    });
  });

  it("allows one revised same-turn wakeup replacement while rejecting identical or spinning repeats and zero-delay wakeups during active execution", async () => {
    await withDir(async (dataDir) => {
      const store = createWakeupStore({ dataDir });
      let active = true;
      let seq = 0;
      const tool = createScheduleWakeupTool({
        store,
        sessionKey: "session-1",
        clock: () => 50_000,
        generateId: (prefix) => `${prefix}-${(seq += 1)}`,
        hasActiveExecution: async () => active,
      });

      const zeroWhileActive = await tool.handler(
        { afterSeconds: 0, note: "spin" },
        { turnId: "turn-1", signal: new AbortController().signal } as never
      );
      assert.equal(zeroWhileActive.status, "failed");
      assert.equal(zeroWhileActive.metadata?.errorCode, "execution_in_progress");

      const delayedWhileActive = await tool.handler(
        { afterSeconds: 10, note: "check later" },
        { turnId: "turn-1", signal: new AbortController().signal } as never
      );
      assert.equal(delayedWhileActive.status, "completed");
      assert.match(String(delayedWhileActive.content), /auto-notifies on completion/);

      // Identical repeat in the same turn is rejected immediately.
      const identicalSameTurn = await tool.handler(
        { afterSeconds: 10, note: "check later" },
        { turnId: "turn-1", signal: new AbortController().signal } as never
      );
      assert.equal(identicalSameTurn.status, "failed");
      assert.equal(identicalSameTurn.metadata?.errorCode, "duplicate_wakeup_in_turn");

      // One genuine revision in the same turn replaces the appointment in place.
      const revisedSameTurn = await tool.handler(
        { afterSeconds: 20, note: "revised reminder" },
        { turnId: "turn-1", signal: new AbortController().signal } as never
      );
      assert.equal(revisedSameTurn.status, "completed");
      assert.equal(revisedSameTurn.metadata?.replacedId, "wakeup-1");
      assert.equal((await store.read("session-1"))?.at, 70_000);

      // A third call in the same turn is capped to prevent spin loops.
      const thirdSameTurn = await tool.handler(
        { afterSeconds: 30, note: "spin attempt" },
        { turnId: "turn-1", signal: new AbortController().signal } as never
      );
      assert.equal(thirdSameTurn.status, "failed");
      assert.equal(thirdSameTurn.metadata?.errorCode, "duplicate_wakeup_in_turn");

      active = false;
      const nextTurnZero = await tool.handler(
        { afterSeconds: 0, note: "continue now" },
        { turnId: "turn-2", signal: new AbortController().signal } as never
      );
      assert.equal(nextTurnZero.status, "completed");
    });
  });
});
