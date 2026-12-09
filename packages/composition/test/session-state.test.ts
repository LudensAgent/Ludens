import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  SessionStateError,
  createSessionStateStore,
  validateSessionState,
  type SessionStateRecord,
} from "@ludensagent/composition/session-state";

function record(
  overrides: Partial<SessionStateRecord> = {}
): SessionStateRecord {
  return {
    sessionKey: "session-1",
    phase: "created",
    profileId: "alpha",
    profileRevision: 1,
    packageId: "ludens.gridworld",
    worldKey: "world-1",
    memoryPartition: {
      kind: "world",
      profileId: "alpha",
      worldKey: "world-1",
    },
    world: { worldKey: "world-1", worldId: "world-1", generation: "gen-1" },
    createdAt: 100,
    updatedAt: 100,
    pausedIntervals: [],
    offlineIntervals: [],
    briefDelivered: false,
    ...overrides,
  };
}

async function withDir(
  run: (dataDir: string) => Promise<void>
): Promise<void> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-state-"));
  try {
    await run(dataDir);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

describe("session state store", () => {
  it("creates, saves, reads and lists records", async () => {
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      const created = await store.create(record());
      assert.deepEqual(await store.get("session-1"), created);
      const saved = await store.save(
        record({
          phase: "running",
          coreSessionId: "core-1",
          lastObservedAt: 200,
          updatedAt: 200,
          pausedIntervals: [{ from: 150, to: 190 }],
          offlineIntervals: [{ from: 190 }],
          briefDelivered: true,
          lastError: "boom",
        })
      );
      assert.equal(saved.phase, "running");
      assert.deepEqual(await store.list(), [saved]);
      assert.equal((await store.get("missing")), null);
    });
  });

  it("rejects duplicate creates and unknown saves", async () => {
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      await store.create(record());
      await assert.rejects(store.create(record()), (error: unknown) => {
        assert.ok(error instanceof SessionStateError);
        assert.equal(error.code, "invalid_state");
        return true;
      });
      await assert.rejects(
        store.save(record({ sessionKey: "other" })),
        (error: unknown) => {
          assert.ok(error instanceof SessionStateError);
          assert.equal(error.code, "not_found");
          return true;
        }
      );
      await assert.rejects(
        store.save(
          record({
            memoryPartition: { kind: "shared", profileId: "beta" },
          })
        ),
        SessionStateError
      );
      await assert.rejects(
        store.save(
          record({
            worldKey: "world-2",
            world: {
              worldKey: "world-2",
              worldId: "world-2",
              generation: "gen-1",
            },
          })
        ),
        SessionStateError
      );
    });
  });

  it("validates every persisted field", () => {
    const invalid: unknown[] = [
      null,
      { ...record(), phase: "nope" },
      { ...record(), updatedAt: 99 },
      { ...record(), lastObservedAt: "now" },
      { ...record(), briefDelivered: "yes" },
      { ...record(), lastRunEndedAt: "now" },
      { ...record(), lastRunEndedAt: Number.NaN },
      { ...record(), coreSessionId: "" },
      { ...record(), lastError: 7 },
      { ...record(), memoryPartition: null },
      { ...record(), memoryPartition: { kind: "other", profileId: "alpha" } },
      {
        ...record(),
        memoryPartition: { kind: "world", profileId: "beta", worldKey: "world-1" },
      },
      {
        ...record(),
        memoryPartition: { kind: "world", profileId: "alpha", worldKey: "world-2" },
      },
      { ...record(), world: null },
      { ...record(), world: { worldKey: "world-2", worldId: "w", generation: "g" } },
      { ...record(), pausedIntervals: [{ from: 2, to: 1 }] },
      { ...record(), pausedIntervals: [1] },
      { ...record(), offlineIntervals: [{ from: "1" }] },
      { ...record(), sessionKey: "" },
      { ...record(), profileRevision: "1" },
      { ...record(), profileId: "beta" },
      { ...record(), packageId: 1 },
      { ...record(), worldKey: "other" },
      { ...record(), createdAt: 1, updatedAt: 2, pausedIntervals: "no" },
    ];
    for (const [index, value] of invalid.entries()) {
      assert.throws(
        () => validateSessionState(value),
        SessionStateError,
        `invalid state[${index}]`
      );
    }
  });

  it("fails closed on corrupt files, identity mismatch and bad dataDir", async () => {
    assert.throws(
      () => createSessionStateStore({ dataDir: "" }),
      SessionStateError
    );
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      await store.create(record());
      await writeFile(
        join(dataDir, "sessions", "session-1", "state.json"),
        "{",
        "utf8"
      );
      await assert.rejects(store.get("session-1"), (error: unknown) => {
        assert.ok(error instanceof SessionStateError);
        assert.equal(error.code, "corrupt");
        return true;
      });
      await writeFile(
        join(dataDir, "sessions", "session-1", "state.json"),
        JSON.stringify({ ...record(), sessionKey: "other" }),
        "utf8"
      );
      await assert.rejects(store.get("session-1"), SessionStateError);
    });
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      await mkdir(join(dataDir, "sessions", "session-1", "state.json"), {
        recursive: true,
      });
      await assert.rejects(store.get("session-1"), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "EISDIR");
        return true;
      });
    });
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      assert.deepEqual(await store.list(), []);
      await writeFile(join(dataDir, "sessions"), "x", "utf8");
      await assert.rejects(store.list(), (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "ENOTDIR");
        return true;
      });
    });
  });

  it("requires the brief-delivery marker", () => {
    const { briefDelivered, ...withoutMarker } = record();
    void briefDelivered;
    assert.throws(
      () => validateSessionState(withoutMarker),
      SessionStateError
    );
  });

  it("accepts a shared partition", () => {
    const parsed = validateSessionState(
      record({
        memoryPartition: { kind: "shared", profileId: "alpha" },
      })
    );
    assert.deepEqual(parsed.memoryPartition, {
      kind: "shared",
      profileId: "alpha",
    });
  });

  it("ignores non-directory entries when listing", async () => {
    await withDir(async (dataDir) => {
      const store = createSessionStateStore({ dataDir });
      await store.create(record());
      await mkdir(join(dataDir, "sessions", "empty"), { recursive: true });
      await writeFile(join(dataDir, "sessions", "note.txt"), "x", "utf8");
      assert.equal((await store.list()).length, 1);
    });
  });
});
