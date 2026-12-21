import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import {
  computeRequestFingerprint,
  createFileExecutionJournal,
  createInMemoryExecutionJournal,
  deriveIdempotencyKey,
} from "@ludensagent/core/execution/journal.ts";
import { createExecutionRegistry } from "@ludensagent/core/execution/registry.ts";
import { validateExecutionStartRequest } from "@ludensagent/core/execution/validation.ts";
import type {
  ExecutionControlRecord,
  ExecutionOrigin,
  NoticeDeliveryRecord,
} from "@ludensagent/core/execution/types.ts";

function origin(
  overrides: Partial<ExecutionOrigin> = {}
): ExecutionOrigin {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    ...overrides,
  };
}

function control(
  overrides: Partial<ExecutionControlRecord> = {}
): ExecutionControlRecord {
  return {
    executionId: "exec_1",
    origin: origin(),
    binding: { portId: "port", scopeId: "scope" },
    capability: "example.long_task",
    idempotencyKey: "key_1",
    requestFingerprint: "fp_1",
    resourceKeys: [],
    version: 0,
    phase: "prepared",
    createdAt: 1_000,
    updatedAt: 1_000,
    knowledge: "known",
    refSync: "none",
    notifications: [],
    ...overrides,
  };
}

function notice(
  id = "notice_1",
  executionId = "exec_1"
): NoticeDeliveryRecord {
  return {
    notice: {
      id,
      executionId,
      origin: origin(),
      revision: 2,
      type: "completed",
      occurredAt: 1_500,
      summary: "Execution completed.",
      resultRefs: ["artifact:1"],
    },
    stage: "pending_observation",
    attempts: 0,
  };
}

function expectCode(
  promise: Promise<unknown>,
  code: ExecutionError["code"]
): Promise<void> {
  return assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ExecutionError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test("reservations, retries and pending pages only inspect relevant executions", async (t) => {
  const journal = createInMemoryExecutionJournal();
  const history = Array.from({ length: 64 }, (_, i) => control({
    executionId: `old-${i}`, origin: origin({ toolCallId: `old-${i}` }),
    idempotencyKey: `old-${i}`, resourceKeys: ["actor"],
  }));
  for (const record of history) {
    await journal.reserve(record);
    await journal.compareAndSet({ ...record, version: 1, phase: "rejected" }, 0);
  }
  const values = Map.prototype.values;
  let largestEnumeration = 0;
  t.mock.method(Map.prototype, "values", function (this: Map<unknown, unknown>) {
    largestEnumeration = Math.max(largestEnumeration, this.size);
    return values.call(this);
  });
  const current = control({ resourceKeys: ["actor"] });
  const other = control({
    executionId: "rival", origin: origin({ toolCallId: "rival" }),
    idempotencyKey: "rival", resourceKeys: ["actor"],
  });
  const [first, second] = await Promise.all([journal.reserve(current), journal.reserve(other)]);
  assert.equal(first.kind, "created");
  assert.deepEqual(second, { kind: "conflict", code: "resource_busy", executionIds: ["exec_1"] });
  assert.equal((await journal.reserve({ ...current, executionId: "replay" })).kind, "existing");
  assert.equal((await journal.findByKey(current.binding, "ses_1", "old-63"))?.phase, "rejected");
  assert.deepEqual((await journal.listPending({ limit: 1 })).records.map((r) => r.executionId), ["exec_1"]);
  assert.ok(largestEnumeration < history.length, "enumerated the entire journal history");
});

test("restored duplicate keys retain the first match and every active resource holder", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-journal-holders-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  for (const executionId of ["z", "a"]) {
    const record = control({ executionId, resourceKeys: ["actor"] });
    await writeFile(join(dataDir, `${executionId}.json`), JSON.stringify({ formatVersion: 1, record }));
  }
  const [firstFile] = await readdir(dataDir);
  const firstId = firstFile!.slice(0, -5);
  const journal = createFileExecutionJournal({ dataDir });
  const first = await journal.findByKey(control().binding, "ses_1", "key_1");
  assert.equal(first?.executionId, firstId);
  const contender = control({
    executionId: "new", origin: origin({ toolCallId: "new" }), idempotencyKey: "new", resourceKeys: ["actor"],
  });
  assert.deepEqual(await journal.reserve(contender), {
    kind: "conflict", code: "resource_busy", executionIds: ["a", "z"],
  });
  await journal.compareAndSet({ ...first!, version: 1, phase: "rejected" }, 0);
  assert.deepEqual(await journal.reserve(contender), {
    kind: "conflict", code: "resource_busy", executionIds: [firstId === "a" ? "z" : "a"],
  });
  const replay = await journal.reserve(control({ executionId: "replay", resourceKeys: ["actor"] }));
  assert.equal(replay.kind === "existing" && replay.record.executionId, firstId);
});

test("idempotency keys and request fingerprints are stable", () => {
  assert.equal(
    deriveIdempotencyKey(origin()),
    deriveIdempotencyKey(origin())
  );
  assert.deepEqual(
    validateExecutionStartRequest({
      ...origin(),
      capability: "example.long_task",
      arguments: {},
      validity: {},
    }),
    validateExecutionStartRequest({
      ...origin(),
      capability: "example.long_task",
      arguments: {},
    })
  );
  assert.notEqual(
    deriveIdempotencyKey(origin()),
    deriveIdempotencyKey(origin({ toolCallId: "call_2" }))
  );

  const base = {
    origin: origin(),
    binding: { portId: "port", scopeId: "scope" },
    capability: "example.long_task",
    arguments: { b: 2, a: 1 },
    resourceKeys: ["move", "actor:1"],
    validity: { decisionVersion: "d1", observedAt: 10 },
  };
  assert.equal(
    computeRequestFingerprint(base),
    computeRequestFingerprint({
      ...base,
      arguments: { a: 1, b: 2 },
      resourceKeys: ["actor:1", "move"],
    })
  );
  assert.notEqual(
    computeRequestFingerprint(base),
    computeRequestFingerprint({
      ...base,
      arguments: { a: 1, b: 3 },
    })
  );
  assert.notEqual(
    computeRequestFingerprint(base),
    computeRequestFingerprint({
      ...base,
      validity: { decisionVersion: "d2", observedAt: 10 },
    })
  );
  assert.notEqual(
    computeRequestFingerprint(base),
    computeRequestFingerprint({
      ...base,
      binding: { portId: "other", scopeId: "scope" },
    })
  );
  assert.equal(
    computeRequestFingerprint({
      origin: origin(),
      binding: { portId: "port", scopeId: "scope" },
      capability: "example.long_task",
      arguments: {},
    }),
    computeRequestFingerprint({
      origin: origin(),
      binding: { portId: "port", scopeId: "scope" },
      capability: "example.long_task",
      arguments: {},
      resourceKeys: [],
    })
  );
  assert.equal(
    computeRequestFingerprint({
      origin: origin(),
      binding: { portId: "port", scopeId: "scope" },
      capability: "example.long_task",
      arguments: {},
    }),
    computeRequestFingerprint({
      origin: origin(),
      binding: { portId: "port", scopeId: "scope" },
      capability: "example.long_task",
      arguments: {},
      validity: {},
    })
  );
});

test("reserve is identity- and resource-idempotent", async () => {
  const journal = createInMemoryExecutionJournal();

  const created = await journal.reserve(control());
  assert.equal(created.kind, "created");
  if (created.kind !== "created") {
    return;
  }
  created.record.capability = "mutated";
  assert.equal(
    (await journal.get("exec_1"))?.capability,
    "example.long_task"
  );

  assert.equal(
    (await journal.reserve(control())).kind,
    "existing"
  );
  assert.deepEqual(
    await journal.reserve(
      control({ capability: "other.capability" })
    ),
    {
      kind: "conflict",
      code: "key_mismatch",
      executionIds: ["exec_1"],
    }
  );

  assert.deepEqual(
    await journal.reserve(
      control({
        executionId: "exec_2",
        idempotencyKey: "key_2",
        requestFingerprint: "fp_2",
      })
    ),
    {
      kind: "conflict",
      code: "key_mismatch",
      executionIds: ["exec_1"],
    }
  );

  assert.deepEqual(
    await journal.reserve(
      control({
        executionId: "exec_3",
        origin: origin({ toolCallId: "call_3" }),
        idempotencyKey: "key_1",
        requestFingerprint: "fp_3",
      })
    ),
    {
      kind: "conflict",
      code: "key_mismatch",
      executionIds: ["exec_1"],
    }
  );

  await expectCode(
    journal.reserve(control({ phase: "accepted" })),
    "invalid_input"
  );
  await expectCode(journal.reserve(null as never), "invalid_input");

  const resourceJournal = createInMemoryExecutionJournal();
  await resourceJournal.reserve(
    control({
      executionId: "exec_r1",
      resourceKeys: ["actor:1"],
    })
  );
  const busy = await resourceJournal.reserve(
    control({
      executionId: "exec_r2",
      origin: origin({ toolCallId: "call_2" }),
      idempotencyKey: "key_2",
      requestFingerprint: "fp_2",
      resourceKeys: ["actor:1"],
    })
  );
  assert.deepEqual(busy, {
    kind: "conflict",
    code: "resource_busy",
    executionIds: ["exec_r1"],
  });

  await resourceJournal.compareAndSet(
    control({
      executionId: "exec_r1",
      resourceKeys: ["actor:1"],
      version: 1,
      phase: "accepted",
      knowledge: "known",
      lastKnown: {
        executionId: "exec_r1",
        status: "completed",
        observedAt: 2_000,
        summary: "done",
      },
      updatedAt: 2_000,
    }),
    0
  );
  assert.equal(
    (
      await resourceJournal.reserve(
        control({
          executionId: "exec_r3",
          origin: origin({ toolCallId: "call_3" }),
          idempotencyKey: "key_3",
          requestFingerprint: "fp_3",
          resourceKeys: ["actor:1"],
        })
      )
    ).kind,
    "created"
  );
});

test("compareAndSet guards versions and immutable identity", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(control());

  await journal.compareAndSet(
    control({ version: 1, phase: "dispatching", updatedAt: 1_100 }),
    0
  );
  assert.equal((await journal.get("exec_1"))?.phase, "dispatching");

  await expectCode(
    journal.compareAndSet(control({ version: 2 }), 0),
    "stale_snapshot"
  );
  await expectCode(
    journal.compareAndSet(control({ version: 3 }), 1),
    "invalid_input"
  );
  await expectCode(
    journal.compareAndSet(
      control({
        version: 2,
        capability: "changed",
        updatedAt: 1_200,
      }),
      1
    ),
    "binding_mismatch"
  );
  await expectCode(
    journal.compareAndSet(
      control({ executionId: "exec_missing", version: 1 }),
      0
    ),
    "execution_not_found"
  );
  await expectCode(
    journal.compareAndSet(control({ version: 1 }) as never, -1),
    "invalid_input"
  );
});

test("terminal identity remains queryable and reusable", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(control());
  const terminal = control({
    version: 1,
    phase: "accepted",
    knowledge: "known",
    lastKnown: {
      executionId: "exec_1",
      status: "completed",
      observedAt: 2_000,
      summary: "done",
    },
    updatedAt: 2_000,
  });
  await journal.compareAndSet(terminal, 0);

  assert.deepEqual(
    await journal.findByKey(
      { portId: "port", scopeId: "scope" },
      "ses_1",
      "key_1"
    ),
    terminal
  );
  assert.equal(
    (await journal.reserve(control())).kind,
    "existing"
  );
});

test("listPending includes unresolved records with stable cursors", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(
    control({
      executionId: "exec_1",
      createdAt: 1_000,
      notifications: [notice()],
    })
  );
  await journal.reserve(
    control({
      executionId: "exec_2",
      origin: origin({ toolCallId: "call_2" }),
      idempotencyKey: "key_2",
      requestFingerprint: "fp_2",
      createdAt: 1_001,
      updatedAt: 1_001,
      knowledge: "unknown",
    })
  );
  await journal.reserve(
    control({
      executionId: "exec_3",
      origin: origin({ toolCallId: "call_3" }),
      idempotencyKey: "key_3",
      requestFingerprint: "fp_3",
      createdAt: 1_002,
      updatedAt: 1_002,
      refSync: "pending",
    })
  );
  await journal.reserve(
    control({
      executionId: "exec_4",
      origin: origin({
        sessionId: "ses_2",
        toolCallId: "call_4",
      }),
      idempotencyKey: "key_4",
      requestFingerprint: "fp_4",
      createdAt: 1_003,
      updatedAt: 1_003,
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_4",
      origin: origin({
        sessionId: "ses_2",
        toolCallId: "call_4",
      }),
      idempotencyKey: "key_4",
      requestFingerprint: "fp_4",
      createdAt: 1_003,
      updatedAt: 1_100,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId: "exec_4",
        status: "running",
        observedAt: 1_050,
        summary: "running",
      },
    }),
    0
  );
  await journal.reserve(
    control({
      executionId: "exec_5",
      origin: origin({ toolCallId: "call_5" }),
      idempotencyKey: "key_5",
      requestFingerprint: "fp_5",
      createdAt: 1_004,
      updatedAt: 1_004,
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_5",
      origin: origin({ toolCallId: "call_5" }),
      idempotencyKey: "key_5",
      requestFingerprint: "fp_5",
      createdAt: 1_004,
      updatedAt: 1_300,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId: "exec_5",
        status: "completed",
        observedAt: 1_300,
        summary: "done",
      },
    }),
    0
  );

  const first = await journal.listPending({ limit: 2 });
  assert.deepEqual(
    first.records.map((record) => record.executionId),
    ["exec_1", "exec_2"]
  );
  assert.equal(first.nextCursor !== undefined, true);

  const second = await journal.listPending({
    limit: 2,
    cursor: first.nextCursor,
  });
  assert.deepEqual(
    second.records.map((record) => record.executionId),
    ["exec_3", "exec_4"]
  );

  const sessionTwo = await journal.listPending({
    sessionId: "ses_2",
    limit: 10,
  });
  assert.deepEqual(
    sessionTwo.records.map((record) => record.executionId),
    ["exec_4"]
  );

  await expectCode(
    journal.listPending({ limit: 0 }),
    "invalid_input"
  );
  await expectCode(
    journal.listPending({ limit: 101 }),
    "invalid_input"
  );
  await expectCode(
    journal.listPending({ limit: 1, cursor: "bad" }),
    "invalid_input"
  );
});

test("a replay with a new execution id returns the existing record", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(control());
  const replay = await journal.reserve(
    control({ executionId: "exec_replay" })
  );
  assert.equal(replay.kind, "existing");
  if (replay.kind === "existing") {
    assert.equal(replay.record.executionId, "exec_1");
  }

  const sameId = await journal.reserve(
    control({ createdAt: 2_000, updatedAt: 2_000 })
  );
  assert.equal(sameId.kind, "existing");
  if (sameId.kind === "existing") {
    assert.equal(sameId.record.createdAt, 1_000);
  }

  assert.deepEqual(
    await journal.reserve(
      control({ requestFingerprint: "fp_other" })
    ),
    {
      kind: "conflict",
      code: "key_mismatch",
      executionIds: ["exec_1"],
    }
  );
});

test("concurrent reserves create exactly one record", async () => {
  const journal = createInMemoryExecutionJournal();
  const results = await Promise.all([
    journal.reserve(control()),
    journal.reserve(control()),
  ]);
  assert.deepEqual(
    results.map((result) => result.kind).sort(),
    ["created", "existing"]
  );
  const pending = await journal.listPending({ limit: 10 });
  assert.equal(pending.records.length, 1);
});

test("CAS freezes provenance and visibility constraints", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(control({ updatedAt: 1_200 }));

  await expectCode(
    journal.compareAndSet(
      control({
        version: 1,
        createdAt: 999,
        updatedAt: 1_300,
      }),
      0
    ),
    "binding_mismatch"
  );
  await expectCode(
    journal.compareAndSet(
      control({
        version: 1,
        validity: { decisionVersion: "changed" },
        updatedAt: 1_300,
      }),
      0
    ),
    "binding_mismatch"
  );
  await expectCode(
    journal.compareAndSet(
      control({ version: 1, updatedAt: 1_100 }),
      0
    ),
    "invalid_input"
  );
  await expectCode(
    journal.reserve(control({ version: 1 })),
    "invalid_input"
  );
});

test("unknown and dispatching executions keep their resources", async () => {
  const journal = createInMemoryExecutionJournal();
  const first = control({
    executionId: "exec_1",
    resourceKeys: ["actor:1"],
    updatedAt: 1_200,
  });
  await journal.reserve(first);

  await journal.compareAndSet(
    {
      ...first,
      version: 1,
      phase: "accepted",
      knowledge: "unknown",
      updatedAt: 1_300,
    },
    0
  );
  const second = control({
    executionId: "exec_2",
    origin: origin({ toolCallId: "call_2" }),
    idempotencyKey: "key_2",
    requestFingerprint: "fp_2",
    resourceKeys: ["actor:1"],
  });
  assert.deepEqual(await journal.reserve(second), {
    kind: "conflict",
    code: "resource_busy",
    executionIds: ["exec_1"],
  });

  await journal.compareAndSet(
    {
      ...first,
      version: 2,
      phase: "dispatching",
      knowledge: "unknown",
      updatedAt: 1_400,
    },
    1
  );
  assert.deepEqual(await journal.reserve(second), {
    kind: "conflict",
    code: "resource_busy",
    executionIds: ["exec_1"],
  });
});

test("file journal restores identities and pending records", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    await journal.reserve(
      control({
        executionId: "exec/1",
        notifications: [notice("notice_1", "exec/1")],
      })
    );
    await journal.compareAndSet(
      control({
        executionId: "exec/1",
        version: 1,
        phase: "accepted",
        knowledge: "unknown",
        refSync: "pending",
        notifications: [notice("notice_1", "exec/1")],
        updatedAt: 1_200,
      }),
      0
    );

    const files = await readdir(dataDir);
    assert.equal(files.length, 1);

    const reopened = createFileExecutionJournal({ dataDir });
    const restored = await reopened.get("exec/1");
    assert.equal(restored?.phase, "accepted");
    assert.equal(restored?.version, 1);
    const pending = await reopened.listPending({ limit: 10 });
    assert.deepEqual(
      pending.records.map((record) => record.executionId),
      ["exec/1"]
    );
    assert.equal(
      (
        await reopened.findByKey(
          { portId: "port", scopeId: "scope" },
          "ses_1",
          "key_1"
        )
      )?.executionId,
      "exec/1"
    );
    assert.equal(
      (await reopened.reserve(control({ executionId: "exec/1" })))
        .kind,
      "existing"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("file journal reports unreadable or unwritable records", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  try {
    await writeFile(
      join(dataDir, "broken.json"),
      "{not-json",
      "utf8"
    );
    const journal = createFileExecutionJournal({ dataDir });
    await expectCode(
      journal.get("anything"),
      "journal_write_failed"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }

  const parent = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  const filePath = join(parent, "not-a-directory");
  try {
    await writeFile(filePath, "x", "utf8");
    const journal = createFileExecutionJournal({
      dataDir: filePath,
    });
    await expectCode(
      journal.reserve(control()),
      "journal_write_failed"
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("file journal recovers many pending records in order and rejects corrupt records", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    const executionIds = Array.from({ length: 80 }, (_, index) =>
      `exec_${String(index).padStart(2, "0")}`
    );
    for (const executionId of [...executionIds].reverse()) {
      await journal.reserve(
        control({
          executionId,
          origin: origin({ toolCallId: executionId }),
          idempotencyKey: executionId,
        })
      );
    }

    const reopened = createFileExecutionJournal({ dataDir });
    const pending = await reopened.listPending({ limit: 100 });
    assert.deepEqual(
      pending.records.map((record) => record.executionId),
      executionIds
    );

    const corruptFile = "exec_40.json";
    await writeFile(join(dataDir, corruptFile), "{not-json", "utf8");
    const corruptJournal = createFileExecutionJournal({ dataDir });
    await assert.rejects(
      corruptJournal.listPending({ limit: 100 }),
      {
        name: "ExecutionError",
        code: "journal_write_failed",
        message: `journal record ${corruptFile} is unreadable`,
        details: { file: corruptFile },
      }
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("registry is a rebuildable index over the journal", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(
    control({
      executionId: "exec_1",
      resourceKeys: ["actor:1"],
      notifications: [notice()],
    })
  );
  await journal.reserve(
    control({
      executionId: "exec_2",
      origin: origin({ sessionId: "ses_2", toolCallId: "call_2" }),
      idempotencyKey: "key_2",
      requestFingerprint: "fp_2",
      updatedAt: 1_001,
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_2",
      origin: origin({ sessionId: "ses_2", toolCallId: "call_2" }),
      idempotencyKey: "key_2",
      requestFingerprint: "fp_2",
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId: "exec_2",
        status: "running",
        observedAt: 1_100,
        summary: "running",
      },
      updatedAt: 1_100,
    }),
    0
  );

  const registry = createExecutionRegistry(journal);
  await registry.rebuild();
  assert.deepEqual(
    (await registry.findByOrigin(origin()))?.executionId,
    "exec_1"
  );
  assert.deepEqual(
    (
      await registry.findByResource(
        { portId: "port", scopeId: "scope" },
        "actor:1"
      )
    ).map((record) => record.executionId),
    ["exec_1"]
  );
  assert.deepEqual(
    (
      await registry.listBySession("ses_2")
    ).map((record) => record.executionId),
    ["exec_2"]
  );

  const found = await registry.findByIdempotencyKey(
    { portId: "port", scopeId: "scope" },
    "ses_1",
    "key_1"
  );
  assert.equal(found?.executionId, "exec_1");

  const fetched = await registry.get("exec_1");
  assert.ok(fetched);
  fetched.capability = "mutated";
  assert.equal(
    (await registry.findByOrigin(origin()))?.capability,
    "example.long_task"
  );

  registry.clear();
  assert.equal(await registry.findByOrigin(origin()), null);
  assert.equal(
    (await registry.get("exec_1"))?.executionId,
    "exec_1"
  );

  await expectCode(
    registry.listBySession("ses_1", 0),
    "invalid_input"
  );
  await expectCode(
    registry.listBySession("ses_1", 101),
    "invalid_input"
  );
});

test("rejected reservations release resources and freeze identity", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(
    control({
      executionId: "exec_r1",
      resourceKeys: ["actor:1"],
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_r1",
      resourceKeys: ["actor:1"],
      version: 1,
      phase: "rejected",
      updatedAt: 1_100,
    }),
    0
  );
  assert.deepEqual(
    await journal.listPending({ limit: 10 }),
    { records: [] },
    "an explicitly rejected record is terminal and not pending"
  );

  assert.equal(
    (
      await journal.reserve(
        control({
          executionId: "exec_r2",
          origin: origin({ toolCallId: "call_2" }),
          idempotencyKey: "key_2",
          requestFingerprint: "fp_2",
          resourceKeys: ["actor:1"],
        })
      )
    ).kind,
    "created"
  );
  await expectCode(
    journal.compareAndSet(
      control({
        executionId: "exec_r1",
        resourceKeys: ["actor:1", "extra"],
        version: 2,
        phase: "rejected",
        updatedAt: 1_200,
      }),
      1
    ),
    "binding_mismatch"
  );
});

test("pending excludes rejected and reconciled terminal records", async () => {
  const journal = createInMemoryExecutionJournal();
  await journal.reserve(control({ executionId: "exec_rejected" }));
  await journal.compareAndSet(
    control({
      executionId: "exec_rejected",
      version: 1,
      phase: "rejected",
      knowledge: "unknown",
      updatedAt: 1_100,
    }),
    0
  );

  const uncertainOrigin = origin({ toolCallId: "call_uncertain" });
  await journal.reserve(
    control({
      executionId: "exec_uncertain",
      origin: uncertainOrigin,
      idempotencyKey: "key_uncertain",
      requestFingerprint: "fp_uncertain",
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_uncertain",
      origin: uncertainOrigin,
      idempotencyKey: "key_uncertain",
      requestFingerprint: "fp_uncertain",
      version: 1,
      phase: "uncertain",
      updatedAt: 1_100,
      lastKnown: {
        executionId: "exec_uncertain",
        status: "completed",
        observedAt: 1_100,
        summary: "done",
      },
    }),
    0
  );

  assert.deepEqual(
    await journal.listPending({ limit: 10 }),
    { records: [] },
    "rejected and reconciled terminal records are not pending"
  );

  const noticeOrigin = origin({ toolCallId: "call_notice" });
  const rejectedNotice = notice(
    "notice_rej",
    "exec_rejected_notice"
  );
  rejectedNotice.notice.origin = noticeOrigin;
  await journal.reserve(
    control({
      executionId: "exec_rejected_notice",
      origin: noticeOrigin,
      idempotencyKey: "key_notice",
      requestFingerprint: "fp_notice",
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_rejected_notice",
      origin: noticeOrigin,
      idempotencyKey: "key_notice",
      requestFingerprint: "fp_notice",
      phase: "rejected",
      version: 1,
      updatedAt: 1_100,
      notifications: [rejectedNotice],
    }),
    0
  );
  assert.deepEqual(
    (await journal.listPending({ limit: 10 })).records.map(
      (record) => record.executionId
    ),
    ["exec_rejected_notice"],
    "an unsettled notice on a rejected record stays pending"
  );
});

test("pending records include unknown, ref-sync, and cancel intents", async () => {
  const journal = createInMemoryExecutionJournal();
  const acceptedTerminal = (
    executionId: string,
    overrides: Partial<ExecutionControlRecord>
  ): ExecutionControlRecord =>
    control({
      executionId,
      origin: origin({ toolCallId: `call_${executionId}` }),
      idempotencyKey: `key_${executionId}`,
      requestFingerprint: `fp_${executionId}`,
      version: 1,
      phase: "accepted",
      lastKnown: {
        executionId,
        status: "completed",
        observedAt: 1_500,
        summary: "done",
      },
      createdAt: 1_000,
      updatedAt: 1_500,
      ...overrides,
    });

  const baseFor = (
    executionId: string
  ): ExecutionControlRecord =>
    control({
      executionId,
      origin: origin({ toolCallId: `call_${executionId}` }),
      idempotencyKey: `key_${executionId}`,
      requestFingerprint: `fp_${executionId}`,
    });

  await journal.reserve(baseFor("exec_u"));
  await journal.compareAndSet(
    acceptedTerminal("exec_u", { knowledge: "unknown" }),
    0
  );
  await journal.reserve(baseFor("exec_r"));
  await journal.compareAndSet(
    acceptedTerminal("exec_r", { refSync: "pending" }),
    0
  );
  await journal.reserve(baseFor("exec_c"));
  await journal.compareAndSet(
    acceptedTerminal("exec_c", {
      cancelIntent: {
        requestId: "cancel_1",
        reason: "operator request",
        actor: "operator",
        state: "requested",
      },
    }),
    0
  );
  const noticeX = notice("notice_x", "exec_x");
  noticeX.notice = {
    ...noticeX.notice,
    origin: origin({ toolCallId: "call_exec_x" }),
  };
  await journal.reserve(baseFor("exec_x"));
  await journal.compareAndSet(
    acceptedTerminal("exec_x", {
      notifications: [noticeX],
    }),
    0
  );

  const pending = await journal.listPending({ limit: 10 });
  assert.deepEqual(
    pending.records.map((record) => record.executionId),
    ["exec_c", "exec_r", "exec_u", "exec_x"]
  );
  await expectCode(
    journal.listPending({ limit: 1, cursor: "-1|x" }),
    "invalid_input"
  );
  await expectCode(
    journal.listPending({ limit: 1, cursor: "x|x" }),
    "invalid_input"
  );
  await expectCode(
    journal.listPending({ limit: 1, cursor: "1|" }),
    "invalid_input"
  );
});

test("file journal skips unrelated and undecodable files", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  try {
    await writeFile(join(dataDir, "notes.txt"), "x", "utf8");
    await writeFile(
      join(dataDir, "%E0%A4%A.json"),
      "{}",
      "utf8"
    );
    const journal = createFileExecutionJournal({ dataDir });
    assert.equal(await journal.get("missing"), null);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("file journal rejects unsupported envelopes and mismatched ids", async () => {
  const unsupported = await mkdtemp(
    join(tmpdir(), "ludens-execution-")
  );
  try {
    await writeFile(
      join(unsupported, "exec_bad.json"),
      JSON.stringify({ formatVersion: 2, record: {} }),
      "utf8"
    );
    await expectCode(
      createFileExecutionJournal({
        dataDir: unsupported,
      }).get("exec_bad"),
      "journal_write_failed"
    );
  } finally {
    await rm(unsupported, { recursive: true, force: true });
  }

  const mismatch = await mkdtemp(
    join(tmpdir(), "ludens-execution-")
  );
  try {
    await writeFile(
      join(mismatch, "mismatch.json"),
      JSON.stringify({
        formatVersion: 1,
        record: control(),
      }),
      "utf8"
    );
    await expectCode(
      createFileExecutionJournal({
        dataDir: mismatch,
      }).get("missing"),
      "journal_write_failed"
    );
  } finally {
    await rm(mismatch, { recursive: true, force: true });
  }
});

test("file journal validates options and reports save failures", async () => {
  assert.throws(
    () => createFileExecutionJournal({ dataDir: "" }),
    (error: unknown) =>
      error instanceof ExecutionError &&
      error.code === "invalid_input"
  );
  assert.throws(
    () => createFileExecutionJournal(null as never),
    (error: unknown) =>
      error instanceof ExecutionError &&
      error.code === "invalid_input"
  );

  const dataDir = await mkdtemp(join(tmpdir(), "ludens-execution-"));
  try {
    const journal = createFileExecutionJournal({ dataDir });
    const longId = "a".repeat(256);
    await expectCode(
      journal.reserve(control({ executionId: longId })),
      "journal_write_failed"
    );
    assert.equal(await journal.get(longId), null);
    assert.equal(
      (await journal.reserve(control({ executionId: "exec_ok" })))
        .kind,
      "created"
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("registry excludes released resources and orders ties", async () => {
  const journal = createInMemoryExecutionJournal();
  const registry = createExecutionRegistry(journal);
  const base = (
    executionId: string,
    createdAt: number
  ): ExecutionControlRecord =>
    control({
      executionId,
      origin: origin({ toolCallId: `call_${executionId}` }),
      idempotencyKey: `key_${executionId}`,
      requestFingerprint: `fp_${executionId}`,
      resourceKeys: ["actor:1"],
      createdAt,
      updatedAt: createdAt,
    });

  const rejected: ExecutionControlRecord = {
    ...base("exec_rejected", 1_000),
    version: 1,
    phase: "rejected",
    updatedAt: 1_100,
  };
  await journal.reserve(base("exec_rejected", 1_000));
  await journal.compareAndSet(rejected, 0);

  const done: ExecutionControlRecord = {
    ...base("exec_done", 1_000),
    version: 1,
    phase: "accepted",
    lastKnown: {
      executionId: "exec_done",
      status: "completed",
      observedAt: 2_000,
      summary: "done",
    },
    updatedAt: 2_000,
  };
  await journal.reserve(base("exec_done", 1_000));
  await journal.compareAndSet(done, 0);

  await journal.reserve(base("exec_c", 900));
  await journal.reserve({
    ...base("exec_a", 1_000),
    resourceKeys: ["actor:a"],
  });
  await journal.reserve({
    ...base("exec_b", 1_000),
    resourceKeys: ["actor:b"],
  });

  await registry.rebuild();
  await registry.remember(rejected);
  await registry.remember(done);
  assert.deepEqual(
    (
      await registry.findByResource(
        { portId: "port", scopeId: "scope" },
        "actor:1"
      )
    ).map((record) => record.executionId),
    ["exec_c"]
  );
  assert.deepEqual(
    (
      await registry.listBySession("ses_1", 10)
    ).map((record) => record.executionId),
    [
      "exec_c",
      "exec_a",
      "exec_b",
      "exec_done",
      "exec_rejected",
    ]
  );
  assert.equal(
    (await registry.get("exec_done"))?.executionId,
    "exec_done"
  );
});

test("registry remembers only committed current versions", async () => {
  const journal = createInMemoryExecutionJournal();
  const registry = createExecutionRegistry(journal);
  await expectCode(
    registry.remember(control({ executionId: "exec_missing" })),
    "execution_not_found"
  );

  await journal.reserve(control());
  await expectCode(
    registry.remember(control({ version: 3 })),
    "stale_snapshot"
  );
  await registry.remember(control());
  assert.equal(
    (await registry.get("exec_1"))?.executionId,
    "exec_1"
  );
});

test("remember owns the journal's detached record and keeps caller reads isolated", async (t) => {
  const journal = createInMemoryExecutionJournal();
  const registry = createExecutionRegistry(journal);
  const requested = control();
  await journal.reserve(requested);
  const clone = t.mock.method(globalThis, "structuredClone");
  await registry.remember(requested);
  assert.equal(clone.mock.callCount(), 1, "remember copied an already detached journal read");
  requested.binding.portId = "caller";
  const read = await registry.findByIdempotencyKey({ portId: "port", scopeId: "scope" }, "ses_1", "key_1");
  assert.ok(read);
  read.binding.portId = "reader";
  assert.equal((await registry.findByOrigin(origin()))?.binding.portId, "port");
});

test("registry rebuild pages through more than one pending batch", async () => {
  const journal = createInMemoryExecutionJournal();
  for (let index = 0; index < 101; index += 1) {
    await journal.reserve(
      control({
        executionId: `exec_${String(index).padStart(3, "0")}`,
        origin: origin({ toolCallId: `call_${index}` }),
        idempotencyKey: `key_${index}`,
        requestFingerprint: `fp_${index}`,
        createdAt: 1_000 + index,
        updatedAt: 1_000 + index,
      })
    );
  }
  const registry = createExecutionRegistry(journal);
  await registry.rebuild();
  assert.equal(
    (await registry.get("exec_100"))?.executionId,
    "exec_100"
  );
});

test("file journal prunes expired closed records while preserving pending, unknown, and unsettled records", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-journal-retain-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.throws(
    () => createFileExecutionJournal({ dataDir: dir, retentionMs: -1 }),
    (error: unknown) =>
      error instanceof ExecutionError && error.code === "invalid_input"
  );
  assert.throws(
    () => createFileExecutionJournal({ dataDir: dir, pruneIntervalMs: -1 }),
    (error: unknown) =>
      error instanceof ExecutionError && error.code === "invalid_input"
  );

  const day = 24 * 60 * 60 * 1_000;
  const retentionMs = 7 * day;
  let now = 1_700_000_000_000;
  const journal = createFileExecutionJournal({
    dataDir: dir,
    retentionMs,
    pruneIntervalMs: 0,
    clock: () => now,
  });

  // 1. Old completed + settled record -> eligible for pruning after 7d.
  await journal.reserve(
    control({
      executionId: "exec_old_closed",
      origin: origin({ toolCallId: "call_old_closed" }),
      idempotencyKey: "key_old_closed",
      requestFingerprint: "fp_old_closed",
      createdAt: now,
      updatedAt: now,
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_old_closed",
      origin: origin({ toolCallId: "call_old_closed" }),
      idempotencyKey: "key_old_closed",
      requestFingerprint: "fp_old_closed",
      version: 1,
      phase: "accepted",
      knowledge: "known",
      lastKnown: {
        executionId: "exec_old_closed",
        status: "completed",
        observedAt: now,
        summary: "done",
      },
      createdAt: now,
      updatedAt: now,
    }),
    0
  );

  // 2. Old record with unsettled notification -> MUST stay!
  const unsettledOrigin = origin({ toolCallId: "call_old_unsettled" });
  const unsettledNotice = {
    ...notice("notice_1", "exec_old_unsettled"),
    notice: {
      ...notice("notice_1", "exec_old_unsettled").notice,
      origin: unsettledOrigin,
    },
  };
  await journal.reserve(
    control({
      executionId: "exec_old_unsettled",
      origin: unsettledOrigin,
      idempotencyKey: "key_old_unsettled",
      requestFingerprint: "fp_old_unsettled",
      createdAt: now,
      updatedAt: now,
      notifications: [unsettledNotice],
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_old_unsettled",
      origin: unsettledOrigin,
      idempotencyKey: "key_old_unsettled",
      requestFingerprint: "fp_old_unsettled",
      version: 1,
      phase: "accepted",
      knowledge: "known",
      lastKnown: {
        executionId: "exec_old_unsettled",
        status: "completed",
        observedAt: now,
        summary: "done",
      },
      notifications: [unsettledNotice],
      createdAt: now,
      updatedAt: now,
    }),
    0
  );

  // 3. Old running/unknown record -> MUST stay!
  await journal.reserve(
    control({
      executionId: "exec_old_unknown",
      origin: origin({ toolCallId: "call_old_unknown" }),
      idempotencyKey: "key_old_unknown",
      requestFingerprint: "fp_old_unknown",
      knowledge: "unknown",
      createdAt: now,
      updatedAt: now,
    })
  );

  // Advance past 7 days and close a fresh record -> sweeps exec_old_closed only.
  now += retentionMs + 1_000;
  await journal.reserve(
    control({
      executionId: "exec_fresh_closed",
      origin: origin({ toolCallId: "call_fresh_closed" }),
      idempotencyKey: "key_fresh_closed",
      requestFingerprint: "fp_fresh_closed",
      createdAt: now,
      updatedAt: now,
    })
  );
  await journal.compareAndSet(
    control({
      executionId: "exec_fresh_closed",
      origin: origin({ toolCallId: "call_fresh_closed" }),
      idempotencyKey: "key_fresh_closed",
      requestFingerprint: "fp_fresh_closed",
      version: 1,
      phase: "accepted",
      knowledge: "known",
      lastKnown: {
        executionId: "exec_fresh_closed",
        status: "completed",
        observedAt: now,
        summary: "done",
      },
      createdAt: now,
      updatedAt: now,
    }),
    0
  );

  assert.equal(await journal.get("exec_old_closed"), null);
  assert.ok(await journal.get("exec_old_unsettled"));
  assert.ok(await journal.get("exec_old_unknown"));
  assert.ok(await journal.get("exec_fresh_closed"));
  assert.deepEqual(
    (await readdir(dir)).sort(),
    ["exec_fresh_closed.json", "exec_old_unknown.json", "exec_old_unsettled.json"]
  );

  // Reopening after another 8 days prunes exec_fresh_closed on startup load.
  now += retentionMs + day;
  const reopened = createFileExecutionJournal({
    dataDir: dir,
    retentionMs,
    clock: () => now,
  });
  assert.equal(await reopened.get("exec_fresh_closed"), null);
  assert.ok(await reopened.get("exec_old_unsettled"));
  assert.ok(await reopened.get("exec_old_unknown"));
});

test("file journal enforces maxTerminalRecords oldest-first while preserving pending and resource-holding records", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ludens-journal-cap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(
      () => createFileExecutionJournal({ dataDir: dir, maxTerminalRecords: bad }),
      { code: "invalid_input" }
    );
  }

  let now = 1_700_000_000_000;
  const journal = createFileExecutionJournal({
    dataDir: dir,
    retentionMs: 0,
    maxTerminalRecords: 2,
    pruneIntervalMs: 0,
    clock: () => now,
  });

  // Pending record must never be pruned even when terminal count exceeds cap.
  await journal.reserve(
    control({
      executionId: "exec_pending",
      origin: origin({ toolCallId: "call_pending" }),
      idempotencyKey: "key_pending",
      requestFingerprint: "fp_pending",
      createdAt: now,
      updatedAt: now,
    })
  );

  for (const index of [1, 2, 3, 4]) {
    now += 1_000;
    const id = `exec_done_${index}`;
    const ord = origin({ toolCallId: `call_done_${index}` });
    await journal.reserve(
      control({
        executionId: id,
        origin: ord,
        idempotencyKey: `key_done_${index}`,
        requestFingerprint: `fp_done_${index}`,
        createdAt: now,
        updatedAt: now,
      })
    );
    await journal.compareAndSet(
      control({
        executionId: id,
        origin: ord,
        idempotencyKey: `key_done_${index}`,
        requestFingerprint: `fp_done_${index}`,
        version: 1,
        phase: "accepted",
        knowledge: "known",
        lastKnown: {
          executionId: id,
          status: "completed",
          observedAt: now,
          summary: "done",
        },
        createdAt: now,
        updatedAt: now,
      }),
      0
    );
  }

  assert.equal(await journal.get("exec_done_1"), null);
  assert.equal(await journal.get("exec_done_2"), null);
  assert.ok(await journal.get("exec_done_3"));
  assert.ok(await journal.get("exec_done_4"));
  assert.ok(await journal.get("exec_pending"));
  assert.deepEqual((await readdir(dir)).sort(), [
    "exec_done_3.json",
    "exec_done_4.json",
    "exec_pending.json",
  ]);
});
