import assert from "node:assert/strict";
import test from "node:test";

import {
  createDelegationLedger,
  createSharedAdmissionWindow,
} from "@ludensagent/core/subagents/admission.ts";
import {
  SubagentError,
  type AdmissionBlocker,
  type DelegationAdmissionPolicy,
  type ResearchBudget,
} from "@ludensagent/core/subagents/types.ts";

function budget(
  overrides: Partial<ResearchBudget> = {}
): ResearchBudget {
  return {
    maxModelCalls: 2,
    maxToolCalls: 1,
    maxDurationMs: 10_000,
    maxInputTokensPerCall: 1_000,
    maxOutputTokensPerCall: 500,
    maxTotalInputTokens: 5_000,
    maxTotalOutputTokens: 2_000,
    maxResultBytes: 8_000,
    maxEvidenceItems: 4,
    ...overrides,
  };
}

function policy(
  overrides: Partial<DelegationAdmissionPolicy> = {}
): DelegationAdmissionPolicy {
  return {
    maxActivePerOwner: 1,
    maxActiveGlobal: 2,
    maxStartsPerParentRun: 2,
    budgetWindowMs: 60_000,
    maxModelCallsPerOwnerWindow: 5,
    maxToolCallsPerOwnerWindow: 5,
    ...overrides,
  };
}

function input(
  taskId: string,
  overrides: Partial<{
    ownerSessionId: string;
    parentRunId: string;
    fingerprint: string;
    budget: ResearchBudget;
  }> = {}
) {
  return {
    taskId,
    ownerSessionId: "ses_owner_1",
    parentRunId: "run_1",
    fingerprint: `fp_${taskId}`,
    budget: budget(),
    ...overrides,
  };
}

test("admission is idempotent, conflicts on fingerprint, and enforces limits", () => {
  const ledger = createDelegationLedger({
    policy: policy({ maxStartsPerParentRun: 5 }),
    clock: () => 1_000,
    generateReservationId: (() => {
      let count = 0;
      return () => `res_${++count}`;
    })(),
  });

  const first = ledger.admit(input("task_a"));
  assert.equal(first.kind, "admitted");
  if (first.kind !== "admitted") {
    return;
  }
  assert.equal(first.reused, false);
  const reused = ledger.admit(input("task_a"));
  assert.equal(reused.kind, "admitted");
  if (reused.kind === "admitted") {
    assert.equal(reused.reused, true);
    assert.equal(reused.reservation.reservationId, first.reservation.reservationId);
  }
  assert.deepEqual(
    ledger.admit(input("task_a", { fingerprint: "other" })),
    {
      kind: "conflict",
      reason: "the same taskId is already admitted with another fingerprint",
    }
  );

  const ownerBusy = ledger.admit(
    input("task_b", { ownerSessionId: "ses_owner_1" })
  );
  assert.deepEqual(ownerBusy, {
    kind: "rejected",
    code: "admission_busy",
    reason: "owner active delegation limit reached",
  });

  assert.equal(
    ledger.admit(input("task_c", { ownerSessionId: "ses_owner_2" })).kind,
    "admitted"
  );
  assert.deepEqual(
    ledger.admit(input("task_d", { ownerSessionId: "ses_owner_3" })),
    {
      kind: "rejected",
      code: "admission_busy",
      reason: "global active delegation limit reached",
    }
  );

  assert.equal(
    ledger.release("task_a", "wrong"),
    "not_found"
  );
  assert.equal(
    ledger.release("task_a", first.reservation.reservationId),
    "released"
  );
  assert.equal(
    ledger.release("task_a", first.reservation.reservationId),
    "not_found"
  );
  assert.equal(ledger.get("task_a"), undefined);

  assert.equal(
    ledger.admit(input("task_e", { ownerSessionId: "ses_owner_1" })).kind,
    "admitted"
  );
});

test("shared owner window budgets include active and recent tasks", () => {
  const ledger = createDelegationLedger({
    policy: policy({
      maxActivePerOwner: 5,
      maxActiveGlobal: 5,
      maxStartsPerParentRun: 5,
    }),
    clock: () => 1_000,
  });
  assert.equal(
    ledger.admit(input("task_a", { budget: budget({ maxModelCalls: 2 }) })).kind,
    "admitted"
  );
  assert.equal(ledger.release("task_a", ledger.get("task_a")!.reservationId), "released");
  assert.equal(
    ledger.admit(input("task_b", { budget: budget({ maxModelCalls: 2 }) })).kind,
    "admitted"
  );
  assert.equal(ledger.release("task_b", ledger.get("task_b")!.reservationId), "released");
  assert.deepEqual(
    ledger.admit(input("task_c", { budget: budget({ maxModelCalls: 2 }) })),
    {
      kind: "rejected",
      code: "budget_exhausted",
      reason: "shared owner window budget would be exceeded",
    }
  );
  assert.deepEqual(
    ledger.admit(
      input("task_d", {
        ownerSessionId: "ses_owner_2",
        parentRunId: "run_2",
        budget: budget({ maxModelCalls: 6 }),
      })
    ),
    {
      kind: "rejected",
      code: "budget_exhausted",
      reason: "shared owner window budget would be exceeded",
    }
  );
});

test("an active task older than the window still reserves its budget", () => {
  let now = 1_000;
  const ledger = createDelegationLedger({
    policy: policy({
      maxActivePerOwner: 5,
      maxActiveGlobal: 5,
      budgetWindowMs: 1_000,
      maxModelCallsPerOwnerWindow: 2,
      maxToolCallsPerOwnerWindow: 5,
    }),
    clock: () => now,
  });
  assert.equal(
    ledger.admit(input("task_a", { budget: budget({ maxModelCalls: 2 }) })).kind,
    "admitted"
  );
  now = 10_000;
  const second = ledger.admit(
    input("task_b", { budget: budget({ maxModelCalls: 2 }) })
  );
  assert.equal(second.kind, "rejected");
  if (second.kind === "rejected") {
    assert.equal(second.code, "budget_exhausted");
  }
});

test("window expiry releases shared accounting after a release", () => {
  let now = 1_000;
  const ledger = createDelegationLedger({
    policy: policy({
      maxActivePerOwner: 5,
      maxActiveGlobal: 5,
      budgetWindowMs: 1_000,
      maxModelCallsPerOwnerWindow: 2,
      maxToolCallsPerOwnerWindow: 5,
    }),
    clock: () => now,
  });
  assert.equal(
    ledger.admit(input("task_a", { budget: budget({ maxModelCalls: 2 }) })).kind,
    "admitted"
  );
  assert.equal(ledger.release("task_a", ledger.get("task_a")!.reservationId), "released");
  now = 3_000;
  assert.equal(
    ledger.admit(input("task_b", { budget: budget({ maxModelCalls: 2 }) })).kind,
    "admitted"
  );
});

test("per-parent-run starts are bounded within the window", () => {
  let now = 1_000;
  const ledger = createDelegationLedger({
    policy: policy({
      maxActivePerOwner: 5,
      maxActiveGlobal: 5,
      maxStartsPerParentRun: 2,
      budgetWindowMs: 1_000,
      maxModelCallsPerOwnerWindow: 100,
      maxToolCallsPerOwnerWindow: 100,
    }),
    clock: () => now,
  });
  assert.equal(ledger.admit(input("task_a")).kind, "admitted");
  assert.equal(ledger.admit(input("task_b")).kind, "admitted");
  const third = ledger.admit(input("task_c"));
  assert.equal(third.kind, "rejected");
  if (third.kind === "rejected") {
    assert.equal(third.reason, "parent run start limit reached");
  }
  assert.equal(
    ledger.admit(input("task_d", { parentRunId: "run_2" })).kind,
    "admitted"
  );

  now = 5_000;
  for (const id of ["task_a", "task_b", "task_d"]) {
    const reservation = ledger.get(id);
    if (reservation !== undefined) {
      ledger.release(id, reservation.reservationId);
    }
  }
  assert.equal(ledger.admit(input("task_e", { parentRunId: "run_1" })).kind, "admitted");
});

test("ledger snapshots are defensive and validate input/policy", () => {
  const ledger = createDelegationLedger({
    policy: policy(),
    clock: () => 1_000,
  });
  const admitted = ledger.admit(input("task_a"));
  assert.equal(admitted.kind, "admitted");
  const snapshot = ledger.snapshot();
  assert.equal(snapshot.active, 1);
  assert.deepEqual(snapshot.byOwner, { ses_owner_1: 1 });
  snapshot.reservations[0].budget.maxModelCalls = 999;
  assert.equal(ledger.get("task_a")?.budget.maxModelCalls, 2);

  const invalidInputs: Array<{ name: string; value: unknown }> = [
    { name: "null", value: null },
    { name: "empty task", value: input("") },
    { name: "empty fingerprint", value: input("task_x", { fingerprint: "" }) },
    { name: "empty owner", value: input("task_x", { ownerSessionId: "" }) },
    { name: "empty parent run", value: input("task_x", { parentRunId: "" }) },
    {
      name: "bad budget",
      value: input("task_x", { budget: budget({ maxModelCalls: 0 }) }),
    },
  ];
  for (const item of invalidInputs) {
    assert.throws(
      () => ledger.admit(item.value as never),
      (error: unknown) =>
        error instanceof SubagentError &&
        (error.code === "invalid_admission" ||
          error.code === "invalid_budget"),
      item.name
    );
  }

  const badPolicies: Array<{ name: string; options: unknown }> = [
    { name: "null policy", options: null },
    {
      name: "zero active",
      options: { policy: policy({ maxActivePerOwner: 0 }) },
    },
    {
      name: "bad clock",
      options: { policy: policy(), clock: 1 },
    },
    {
      name: "bad id generator",
      options: { policy: policy(), generateReservationId: 1 },
    },
    {
      name: "zero history",
      options: { policy: policy(), maxHistory: 0 },
    },
  ];
  for (const item of badPolicies) {
    assert.throws(
      () => createDelegationLedger(item.options as never),
      (error: unknown) =>
        error instanceof SubagentError && error.code === "invalid_policy",
      item.name
    );
  }
});

test("read leases are bounded, nestable, and released explicitly", () => {
  const window = createSharedAdmissionWindow({
    generateLeaseId: (() => {
      let count = 0;
      return (prefix: string) => `${prefix}_${++count}`;
    })(),
  });
  const acquired = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "run",
  });
  assert.equal(acquired.kind, "acquired");
  if (acquired.kind !== "acquired") {
    return;
  }
  assert.equal(acquired.nested, false);
  const nested = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "query",
    lease: acquired.lease,
  });
  assert.equal(nested.kind, "acquired");
  if (nested.kind === "acquired") {
    assert.equal(nested.nested, true);
    assert.equal(nested.lease.id, acquired.lease.id);
  }
  assert.equal(window.snapshot().readLeases, 1);
  assert.deepEqual(window.snapshot().byOwner, { ses_main: 1 });

  assert.deepEqual(
    window.acquireReadLease({
      ownerSessionId: "ses_other",
      kind: "query",
      lease: acquired.lease,
    }),
    {
      kind: "blocked",
      blockers: [
        {
          kind: "read_lease",
          id: acquired.lease.id,
          reason: "inherited lease is not active for this call",
        },
      ],
    }
  );

  assert.equal(window.releaseReadLease(acquired.lease), true);
  assert.equal(window.releaseReadLease(acquired.lease), false);
  assert.equal(window.snapshot().readLeases, 0);
});

test("structural changes wait for no lease and no external blocker", async () => {
  const window = createSharedAdmissionWindow();
  const lease = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "subagent",
  });
  assert.equal(lease.kind, "acquired");
  if (lease.kind !== "acquired") {
    return;
  }
  let committed = 0;
  const blockedByLease = await window.submitStructuralChange({
    id: "update_1",
    commit: () => {
      committed += 1;
    },
  });
  assert.equal(blockedByLease.kind, "blocked");
  if (blockedByLease.kind === "blocked") {
    assert.equal(blockedByLease.blockers[0].kind, "read_lease");
  }
  assert.equal(committed, 0);
  window.releaseReadLease(lease.lease);

  const external: AdmissionBlocker[] = [
    {
      kind: "pending_delivery",
      id: "notice_1",
      reason: "notice is undelivered",
    },
  ];
  const blockedByExternal = await window.submitStructuralChange({
    id: "update_2",
    commit: () => {
      committed += 1;
    },
    blockers: () => external,
  });
  assert.deepEqual(blockedByExternal, {
    kind: "blocked",
    blockers: external,
  });

  const blockedByFailure = await window.submitStructuralChange({
    id: "update_3",
    commit: () => {
      committed += 1;
    },
    blockers: () => {
      throw new Error("blocker failure");
    },
  });
  assert.equal(blockedByFailure.kind, "blocked");
  if (blockedByFailure.kind === "blocked") {
    assert.equal(blockedByFailure.blockers[0].kind, "blocker_unavailable");
  }

  const committedResult = await window.submitStructuralChange({
    id: "update_4",
    commit: () => {
      committed += 1;
      return "done";
    },
  });
  assert.deepEqual(committedResult, { kind: "committed", value: "done" });
  assert.equal(committed, 1);
});

test("a commit blocks new read leases until it finishes", async () => {
  const window = createSharedAdmissionWindow();
  let releaseCommit!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseCommit = resolve;
  });
  const committing = window.submitStructuralChange({
    id: "update_1",
    async commit() {
      await gate;
      return "done";
    },
  });
  await Promise.resolve();
  const during = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "query",
  });
  assert.deepEqual(during, {
    kind: "blocked",
    blockers: [
      {
        kind: "structural_update",
        id: "commit",
        reason: "a structural update is committing",
      },
    ],
  });
  assert.equal(window.snapshot().committing, true);
  releaseCommit();
  assert.deepEqual(await committing, {
    kind: "committed",
    value: "done",
  });
  const afterCommit = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "query",
  });
  assert.equal(afterCommit.kind, "acquired");
  if (afterCommit.kind === "acquired") {
    window.releaseReadLease(afterCommit.lease);
  }

  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  const second = window.submitStructuralChange({
    id: "update_2",
    async commit() {
      await secondGate;
      return "done";
    },
  });
  for (
    let attempt = 0;
    attempt < 10 && !window.snapshot().committing;
    attempt += 1
  ) {
    await Promise.resolve();
  }
  assert.equal(window.snapshot().committing, true);
  const overlapping = window.submitStructuralChange({
    id: "update_3",
    commit: () => "blocked",
  });
  assert.equal((await overlapping).kind, "blocked");
  releaseSecond();
  await second;
});

test("capacity and invalid admission inputs are reported", async () => {
  const window = createSharedAdmissionWindow({ maxReadLeases: 1 });
  const first = window.acquireReadLease({
    ownerSessionId: "ses_main",
    kind: "run",
  });
  assert.equal(first.kind, "acquired");
  assert.deepEqual(
    window.acquireReadLease({
      ownerSessionId: "ses_other",
      kind: "subagent",
    }),
    {
      kind: "blocked",
      blockers: [
        {
          kind: "lease_capacity",
          id: "read_leases",
          reason: "at most 1 read leases are supported",
        },
      ],
    }
  );
  assert.throws(
    () =>
      window.acquireReadLease({
        ownerSessionId: "",
        kind: "run",
      }),
    SubagentError
  );
  assert.throws(
    () =>
      window.acquireReadLease({
        ownerSessionId: "ses_main",
        kind: "other" as never,
      }),
    SubagentError
  );
  await assert.rejects(
    window.submitStructuralChange({
      id: "",
      commit: () => undefined,
    }),
    SubagentError
  );
  assert.throws(
    () => createSharedAdmissionWindow(null as never),
    SubagentError
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      window.submitStructuralChange(null as never)
    ),
    SubagentError
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      window.submitStructuralChange({
        id: "update",
        commit: undefined as never,
      })
    ),
    SubagentError
  );
  assert.throws(
    () => window.acquireReadLease(null as never),
    SubagentError
  );
  assert.throws(
    () => createSharedAdmissionWindow({ maxReadLeases: 0 }),
    (error: unknown) =>
      error instanceof SubagentError && error.code === "invalid_policy"
  );
  assert.throws(
    () => createSharedAdmissionWindow({ generateLeaseId: 1 as never }),
    SubagentError
  );
});

test("the admission history is bounded and can be configured", () => {
  let now = 1_000;
  const ledger = createDelegationLedger({
    policy: policy({
      maxActivePerOwner: 5,
      maxActiveGlobal: 5,
      budgetWindowMs: 1_000,
    }),
    clock: () => now,
    maxHistory: 1,
  });
  const first = ledger.admit(input("task_a"));
  assert.equal(first.kind, "admitted");
  const retry = ledger.admit(input("task_a"));
  assert.equal(retry.kind, "admitted");
  if (retry.kind === "admitted") {
    assert.equal(retry.reused, true);
  }
  assert.equal(
    ledger.admit(input("task_a", { fingerprint: "other" })).kind,
    "conflict"
  );
  assert.deepEqual(ledger.admit(input("task_b")), {
    kind: "rejected",
    code: "admission_busy",
    reason: "delegation ledger capacity reached",
  });
  if (first.kind === "admitted") {
    assert.equal(
      ledger.release("task_a", first.reservation.reservationId),
      "released"
    );
  }
  assert.equal(ledger.admit(input("task_b")).kind, "rejected");
  now = 5_000;
  assert.equal(ledger.admit(input("task_b")).kind, "admitted");

  const defaultClock = createDelegationLedger({
    policy: policy(),
    maxHistory: 1,
  });
  assert.equal(defaultClock.admit(input("task_default")).kind, "admitted");
});

test("fingerprint reuse cannot alias another owner or budget", () => {
  const ledger = createDelegationLedger({
    policy: policy({ maxActivePerOwner: 5, maxActiveGlobal: 5, maxStartsPerParentRun: 5 }),
    clock: () => 1_000,
  });
  assert.equal(ledger.admit(input("task_a")).kind, "admitted");
  assert.equal(
    ledger.admit(input("task_a", { ownerSessionId: "ses_owner_2" })).kind,
    "conflict"
  );
  assert.equal(
    ledger.admit(input("task_a", { parentRunId: "run_2" })).kind,
    "conflict"
  );
  assert.equal(
    ledger.admit(input("task_a", { budget: budget({ maxModelCalls: 1 }) })).kind,
    "conflict"
  );
});

test("prototype-named owners and cross-owner releases are safe", () => {
  const ledger = createDelegationLedger({
    policy: policy({ maxActivePerOwner: 5, maxActiveGlobal: 5, maxStartsPerParentRun: 5 }),
    clock: () => 1_000,
  });
  const admitted = ledger.admit(
    input("task_a", { ownerSessionId: "__proto__" })
  );
  assert.equal(admitted.kind, "admitted");
  const snapshot = ledger.snapshot();
  assert.equal(Object.hasOwn(snapshot.byOwner, "__proto__"), true);
  assert.equal(snapshot.byOwner["__proto__"], 1);
  if (admitted.kind === "admitted") {
    assert.equal(
      ledger.release("task_a", admitted.reservation.reservationId),
      "released"
    );
  }

  const window = createSharedAdmissionWindow();
  const lease = window.acquireReadLease({
    ownerSessionId: "__proto__",
    kind: "run",
  });
  assert.equal(lease.kind, "acquired");
  assert.equal(window.snapshot().byOwner["__proto__"], 1);
  if (lease.kind === "acquired") {
    assert.equal(
      window.releaseReadLease({ ...lease.lease, ownerSessionId: "other" }),
      false
    );
    assert.equal(window.releaseReadLease(lease.lease), true);
  }
  assert.throws(
    () => window.releaseReadLease(null as never),
    SubagentError
  );
  assert.throws(
    () =>
      window.acquireReadLease({
        ownerSessionId: "ses_main",
        kind: "run",
        lease: null as never,
      }),
    SubagentError
  );
  assert.throws(
    () =>
      window.acquireReadLease({
        ownerSessionId: "ses_main",
        kind: "run",
        lease: { id: "x", ownerSessionId: "ses_main", kind: "other" as never },
      }),
    SubagentError
  );
});

test("a commit blocks leases and overlapping commits during blocker checks", async () => {
  const window = createSharedAdmissionWindow();
  let releaseBlockers!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseBlockers = resolve;
  });
  const submitting = window.submitStructuralChange({
    id: "update_1",
    commit: () => "done",
    async blockers() {
      await gate;
      return [];
    },
  });
  for (
    let attempt = 0;
    attempt < 10 && !window.snapshot().committing;
    attempt += 1
  ) {
    await Promise.resolve();
  }
  assert.equal(window.snapshot().committing, true);
  assert.equal(
    window.acquireReadLease({
      ownerSessionId: "ses_main",
      kind: "run",
    }).kind,
    "blocked"
  );
  const overlapping = await window.submitStructuralChange({
    id: "update_2",
    commit: () => "other",
  });
  assert.equal(overlapping.kind, "blocked");
  releaseBlockers();
  assert.deepEqual(await submitting, {
    kind: "committed",
    value: "done",
  });
});
