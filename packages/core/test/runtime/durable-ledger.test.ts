import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type {
  AdapterOperationRequest,
  BaseImplementationIdentity,
} from "@ludensagent/execution";
import {
  OperationLedgerError,
  createFileOperationLedger,
  operationFingerprint,
  type DurableOperationEntry,
} from "../fixtures/durable-operation-ledger.ts";
import { createDurableControlledAdapter } from "../fixtures/durable-controlled-adapter.ts";
import {
  controlledEnvironment,
  LIVE_IMPLEMENTATION,
} from "../fixtures/live-skill-composition.ts";

const IDENTITY: BaseImplementationIdentity = {
  ...LIVE_IMPLEMENTATION,
  registrationId: "reg-live",
  providerRegistrationRevision: "1",
};

function request(
  operationId: string,
  target: string,
  identity: BaseImplementationIdentity = IDENTITY,
): AdapterOperationRequest {
  return {
    operationId,
    implementation: identity,
    inputs: { target },
    reservedEffects: [],
  };
}

async function withLedger(
  callback: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "ludens-ledger-"));
  try {
    await callback(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the durable Adapter never re-executes an operationId", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      clock: () => 1_000,
    });
    const first = await adapter.port.getBaseImplementation(IDENTITY);
    assert.ok(first);
    const result = await first.invoke(request("op-1", "oak"));
    assert.equal(result.status, "completed");
    assert.equal(await adapter.invokeCount(), 1);

    const repeated = await first.invoke(request("op-1", "oak"));
    assert.deepEqual(repeated, result);
    assert.equal(await adapter.invokeCount(), 1);

    await assert.rejects(
      () => first.invoke(request("op-1", "birch")),
      /identity or request mismatch/,
    );
    assert.equal(await adapter.invokeCount(), 1);
  });
});

test("the durable Adapter rejects a different implementation identity", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      clock: () => 1_000,
    });
    const first = await adapter.port.getBaseImplementation(IDENTITY);
    assert.ok(first);
    await first.invoke(request("op-1", "oak"));
    await assert.rejects(
      () =>
        first.invoke(
          request("op-1", "oak", {
            ...IDENTITY,
            implementationId: "live.observe.other",
          }),
        ),
      /identity or request mismatch/,
    );
    assert.equal(await adapter.invokeCount(), 1);
  });
});

test("operation status moves from unknown to confirmed without dispatch", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      clock: () => 1_000,
    });
    const dispatching: DurableOperationEntry = {
      format: "ludens.test.operation-ledger",
      version: 1,
      operationId: "op-2",
      requestFingerprint: operationFingerprint({
        identity: IDENTITY,
        inputs: { target: "oak" },
      }),
      identity: IDENTITY,
      environmentAdapterId: "live-adapter",
      environmentRevision: "env-live-r1",
      status: "dispatching",
      invocations: 1,
      executions: 1,
      executed: true,
      updatedAt: 1_000,
    };
    await ledger.write(dispatching);
    const pending = await adapter.port.getOperationStatus?.("op-2");
    assert.equal(pending?.status, "unknown");
    await ledger.write({
      ...dispatching,
      status: "completed",
      result: {
        operationId: "op-2",
        status: "completed",
        summary: "recorded",
        observedAt: 1_000,
        evidence: [],
        consumedEffects: [],
        effectsKnown: true,
        output: { result: "oak" },
      },
      updatedAt: 1_001,
    });
    const confirmed = await adapter.port.getOperationStatus?.("op-2");
    assert.equal(confirmed?.status, "known");
    assert.equal(confirmed?.result?.status, "completed");
    assert.equal(await adapter.invokeCount(), 1);
  });
});

test("a corrupt or unsupported ledger fail closes on read", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    await writeFile(join(dir, "op-corrupt.json"), "{not-json", "utf8");
    await assert.rejects(
      () => ledger.read("op-corrupt"),
      (error: unknown) =>
        error instanceof OperationLedgerError && error.code === "corrupt",
    );
    await writeFile(
      join(dir, "op-schema.json"),
      JSON.stringify({ format: "other", version: 1, operationId: "op-schema" }),
      "utf8",
    );
    await assert.rejects(
      () => ledger.read("op-schema"),
      (error: unknown) =>
        error instanceof OperationLedgerError &&
        error.code === "unsupported_schema",
    );
  });
});

test("a durable Adapter without status support reports unknown", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      supportsStatusQuery: false,
      clock: () => 1_000,
    });
    assert.equal(adapter.port.getOperationStatus, undefined);
  });
});

const EFFECT = [{ effectKey: "block_break", amount: 1 }];
const OTHER_EFFECT = [{ effectKey: "block_break", amount: 2 }];

test("FX-08: effect reservation and settlement are idempotent and conflict-safe", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      effects: EFFECT,
      consumedEffects: EFFECT,
      clock: () => 1_000,
    });
    const port = adapter.port;
    assert.ok(port.reserveEffect);
    assert.ok(port.settleEffect);
    await port.reserveEffect({
      operationId: "op-effect",
      implementation: IDENTITY,
      effects: EFFECT,
    });
    await port.reserveEffect({
      operationId: "op-effect",
      implementation: IDENTITY,
      effects: EFFECT,
    });
    await assert.rejects(
      () =>
        port.reserveEffect!({
          operationId: "op-effect",
          implementation: IDENTITY,
          effects: OTHER_EFFECT,
        }),
      /conflicts/,
    );
    await assert.rejects(
      () =>
        port.reserveEffect!({
          operationId: "op-effect",
          implementation: { ...IDENTITY, implementationId: "other" },
          effects: EFFECT,
        }),
      /conflicts/,
    );
    await assert.rejects(
      () =>
        port.settleEffect!({
          operationId: "op-no-reserve",
          reserved: EFFECT,
          consumed: EFFECT,
          outcome: "completed",
        }),
      /without a reservation/,
    );
    await assert.rejects(
      () =>
        port.settleEffect!({
          operationId: "op-effect",
          reserved: EFFECT,
          consumed: EFFECT,
          outcome: "unknown",
        }),
      /unknown outcome/,
    );
    await port.settleEffect({
      operationId: "op-effect",
      reserved: EFFECT,
      consumed: EFFECT,
      outcome: "completed",
    });
    await port.settleEffect({
      operationId: "op-effect",
      reserved: EFFECT,
      consumed: EFFECT,
      outcome: "completed",
    });
    await assert.rejects(
      () =>
        port.settleEffect!({
          operationId: "op-effect",
          reserved: EFFECT,
          consumed: OTHER_EFFECT,
          outcome: "completed",
        }),
      /conflicts/,
    );
    const records = await adapter.effectRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0]?.reserveCalls, 4);
    assert.equal(records[0]?.settleCalls, 4);
    assert.equal(records[0]?.appliedReservations, 1);
    assert.equal(records[0]?.appliedSettlements, 1);
    assert.equal(records[0]?.settled, true);
    assert.deepEqual(records[0]?.consumed, EFFECT);
  });
});

test("an unsupported effect schema fail closes on read", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    await writeFile(
      join(dir, "effect-op-schema.json"),
      JSON.stringify({
        format: "other",
        version: 1,
        operationId: "op-schema",
      }),
      "utf8",
    );
    await assert.rejects(
      () => ledger.readEffect("op-schema"),
      (error: unknown) =>
        error instanceof OperationLedgerError &&
        error.code === "unsupported_schema",
    );
  });
});

test("settlement rejects a different reservation with the same result", async () => {
  await withLedger(async (dir) => {
    const ledger = createFileOperationLedger(dir);
    const adapter = createDurableControlledAdapter({
      ledger,
      environment: controlledEnvironment(),
      identity: IDENTITY,
      effects: EFFECT,
      consumedEffects: EFFECT,
      clock: () => 1_000,
    });
    assert.ok(adapter.port.reserveEffect);
    assert.ok(adapter.port.settleEffect);
    await adapter.port.reserveEffect({
      operationId: "op-reserved-mismatch",
      implementation: IDENTITY,
      effects: EFFECT,
    });
    await assert.rejects(
      () =>
        adapter.port.settleEffect!({
          operationId: "op-reserved-mismatch",
          reserved: OTHER_EFFECT,
          consumed: EFFECT,
          outcome: "completed",
        }),
      /reservation mismatch/,
    );
    const before = await adapter.effectRecords();
    assert.equal(before[0]?.settled, false);
    assert.deepEqual(before[0]?.consumed, []);
    await adapter.port.settleEffect({
      operationId: "op-reserved-mismatch",
      reserved: EFFECT,
      consumed: EFFECT,
      outcome: "completed",
    });
    const after = await adapter.effectRecords();
    assert.equal(after[0]?.settled, true);
    assert.equal(after[0]?.appliedSettlements, 1);
    assert.equal(after[0]?.settleCalls, 2);
  });
});
