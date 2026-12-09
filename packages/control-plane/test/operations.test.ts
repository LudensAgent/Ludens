import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createOperationRegistry } from "@ludensagent/control-plane/operations";

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe("operation registry", () => {
  it("times out waiting for an unfinished operation", async () => {
    const registry = createOperationRegistry();
    let release!: () => void;
    registry.start({
      kind: "package.install",
      packageId: "pkg",
      actor: "operator",
      run: () =>
        new Promise<void>((resolveRun) => {
          release = resolveRun;
        }),
    });
    assert.equal(await registry.waitForIdle(20), false);
    release();
    assert.equal(await registry.waitForIdle(1_000), true);
    registry.close();
  });

  it("records completion, failure and subscriptions", async () => {
    let now = 1_000;
    let counter = 0;
    const registry = createOperationRegistry({
      clock: () => now,
      generateId: () => `op-${++counter}`,
      maxRecords: 2,
    });
    const events: string[] = [];
    registry.subscribe(() => {
      throw new Error("observer failure");
    });
    const unsubscribe = registry.subscribe((record) => {
      events.push(`${record.operationId}:${record.status}`);
    });
    const completed = registry.start({
      kind: "package.install",
      packageId: "pkg",
      actor: "operator",
      run: async () => ({ ok: true }),
    });
    now += 10;
    const failed = registry.start({
      kind: "package.enable",
      packageId: "pkg",
      actor: "operator",
      run: async () => {
        throw new Error("synthetic failure");
      },
    });
    await settle();
    assert.equal(registry.get(completed.operationId)?.status, "completed");
    assert.deepEqual(registry.get(completed.operationId)?.result, { ok: true });
    assert.equal(registry.get(failed.operationId)?.status, "failed");
    assert.equal(registry.get(failed.operationId)?.error, "synthetic failure");
    assert.equal(registry.get("missing"), null);
    assert.deepEqual(
      events,
      [
        "op-1:running",
        "op-2:running",
        "op-1:completed",
        "op-2:failed",
      ]
    );
    unsubscribe();
    registry.start({
      kind: "package.retry",
      packageId: "pkg",
      actor: "operator",
      run: async () => {
        throw "not an Error";
      },
    });
    await settle();
    const records = registry.list();
    assert.equal(records.length, 2);
    assert.equal(
      records.find((record) => record.operationId === "op-3")?.error,
      "not an Error"
    );
    registry.close();
    assert.throws(
      () =>
        registry.start({
          kind: "package.retry",
          packageId: "pkg",
          actor: "operator",
          run: async () => undefined,
        }),
      /closed/
    );
  });
});
