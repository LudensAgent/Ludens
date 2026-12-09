import assert from "node:assert/strict";
import test from "node:test";

import {
  ExecutionError,
  invalidExecutionInput,
  isExecutionError,
} from "@ludensagent/core/execution/errors.ts";
import {
  isExecutionStatus,
  isExecutionTerminalStatus,
} from "@ludensagent/core/execution/types.ts";
import type {
  ExecutionOrigin,
  ExecutionStartRequest,
  ExecutionSnapshot,
} from "@ludensagent/core/execution/types.ts";
import {
  EXECUTION_LIMITS,
  validateExecutionAccessContext,
  validateExecutionArguments,
  validateExecutionBinding,
  validateExecutionCancelRequest,
  validateExecutionOrigin,
  validateExecutionSnapshot,
  validateExecutionStartRequest,
  validateExternalCancelReply,
  validateExternalExecutionEvent,
  validateExternalExecutionRequest,
  validateExternalStartReply,
  validateExternalStatusReply,
} from "@ludensagent/core/execution/validation.ts";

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

function startRequest(
  overrides: Partial<ExecutionStartRequest> = {}
): ExecutionStartRequest {
  return {
    ...origin(),
    capability: "example.long_task",
    arguments: { target: "north" },
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<ExecutionSnapshot> = {}
): ExecutionSnapshot {
  return {
    executionId: "exec_1",
    status: "running",
    revision: 2,
    observedAt: 1_000,
    summary: "Execution is running.",
    ...overrides,
  };
}

function expectInvalid(fn: () => unknown): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof ExecutionError);
    assert.equal(error.code, "invalid_input");
    return true;
  });
}

test("execution status helpers keep unknown non-terminal", () => {
  for (const status of [
    "queued",
    "running",
    "completed",
    "failed",
    "cancelled",
    "unknown",
  ]) {
    assert.equal(isExecutionStatus(status), true);
  }
  assert.equal(isExecutionStatus("pending"), false);
  for (const status of ["completed", "failed", "cancelled"]) {
    assert.equal(isExecutionTerminalStatus(status), true);
  }
  for (const status of ["queued", "running", "unknown"]) {
    assert.equal(isExecutionTerminalStatus(status), false);
  }
});

test("start requests validate bounded, domain-neutral input", () => {
  const valid = validateExecutionStartRequest(
    startRequest({
      validity: {
        decisionVersion: "d1",
        worldRevision: "w1",
        observedAt: 10,
        notAfter: 20,
      },
      idempotencyKey: "key_1",
      resourceKeys: ["actor:1", "actor:1", "move"],
    })
  );
  assert.deepEqual(valid, {
    ...origin(),
    capability: "example.long_task",
    arguments: { target: "north" },
    validity: {
      decisionVersion: "d1",
      worldRevision: "w1",
      observedAt: 10,
      notAfter: 20,
    },
    idempotencyKey: "key_1",
    resourceKeys: ["actor:1", "move"],
  });

  assert.deepEqual(
    validateExecutionStartRequest(startRequest()),
    startRequest()
  );
  assert.deepEqual(
    validateExecutionStartRequest(
      startRequest({ validity: { observedAt: 10 } })
    ),
    startRequest({ validity: { observedAt: 10 } })
  );
  assert.deepEqual(
    validateExecutionStartRequest(
      startRequest({
        validity: { observedAt: 10.5, notAfter: 20.25 },
      })
    ),
    startRequest({
      validity: { observedAt: 10.5, notAfter: 20.25 },
    })
  );

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  const throwingAccessor = {};
  Object.defineProperty(throwingAccessor, "value", {
    enumerable: true,
    get() {
      throw new Error("accessor failed");
    },
  });
  const stringThrowingAccessor = {};
  Object.defineProperty(stringThrowingAccessor, "value", {
    enumerable: true,
    get() {
      throw "accessor failed";
    },
  });
  let tooDeep: unknown = 1;
  for (
    let depth = 0;
    depth <= EXECUTION_LIMITS.maxArgumentsDepth;
    depth += 1
  ) {
    tooDeep = [tooDeep];
  }

  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object", input: null },
    {
      name: "empty session",
      input: startRequest({ sessionId: "" }),
    },
    {
      name: "empty turn",
      input: startRequest({ turnId: "" }),
    },
    {
      name: "empty run",
      input: startRequest({ runId: "" }),
    },
    {
      name: "empty tool call",
      input: startRequest({ toolCallId: "" }),
    },
    {
      name: "empty capability",
      input: startRequest({ capability: "" }),
    },
    {
      name: "over-long capability",
      input: startRequest({
        capability: "x".repeat(
          EXECUTION_LIMITS.maxCapabilityLength + 1
        ),
      }),
    },
    {
      name: "array arguments",
      input: startRequest({ arguments: [] as never }),
    },
    {
      name: "function argument",
      input: startRequest({
        arguments: { fn: () => 1 } as never,
      }),
    },
    {
      name: "non-finite argument",
      input: startRequest({ arguments: { n: Number.NaN } }),
    },
    {
      name: "cyclic arguments",
      input: startRequest({ arguments: cycle }),
    },
    {
      name: "throwing argument accessor",
      input: startRequest({ arguments: throwingAccessor }),
    },
    {
      name: "non-Error argument accessor",
      input: startRequest({ arguments: stringThrowingAccessor }),
    },
    {
      name: "over-deep arguments",
      input: startRequest({ arguments: { deep: tooDeep } }),
    },
    {
      name: "over-large argument node count",
      input: startRequest({
        arguments: {
          items: Array.from(
            { length: EXECUTION_LIMITS.maxArgumentsNodes },
            () => 1
          ),
        },
      }),
    },
    {
      name: "over-large serialized arguments",
      input: startRequest({
        arguments: {
          value: "x".repeat(EXECUTION_LIMITS.maxArgumentsBytes),
        },
      }),
    },
    {
      name: "non-object validity",
      input: startRequest({ validity: null as never }),
    },
    {
      name: "empty decision version",
      input: startRequest({ validity: { decisionVersion: "" } }),
    },
    {
      name: "negative observedAt",
      input: startRequest({ validity: { observedAt: -1 } }),
    },
    {
      name: "negative notAfter",
      input: startRequest({ validity: { notAfter: -1 } }),
    },
    {
      name: "empty idempotency key",
      input: startRequest({ idempotencyKey: "" }),
    },
    {
      name: "non-array resource keys",
      input: startRequest({ resourceKeys: "actor:1" as never }),
    },
    {
      name: "empty resource key",
      input: startRequest({ resourceKeys: [""] }),
    },
    {
      name: "too many resource keys",
      input: startRequest({
        resourceKeys: Array.from(
          { length: EXECUTION_LIMITS.maxResourceKeys + 1 },
          (_, index) => `resource:${index}`
        ),
      }),
    },
    {
      name: "too many duplicate resource keys",
      input: startRequest({
        resourceKeys: Array.from(
          { length: EXECUTION_LIMITS.maxResourceKeys + 1 },
          () => "actor:1"
        ),
      }),
    },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => validateExecutionStartRequest(input),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError);
        assert.equal(error.code, "invalid_input", name);
        return true;
      }
    );
  }
});

test("origin, binding, access, and cancel requests validate", () => {
  assert.deepEqual(validateExecutionOrigin(origin()), origin());
  assert.deepEqual(
    validateExecutionBinding({ portId: "port", scopeId: "scope" }),
    { portId: "port", scopeId: "scope" }
  );
  assert.deepEqual(
    validateExecutionAccessContext({
      sessionId: "ses_1",
      actor: "agent",
      authorizationRef: "auth_1",
    }),
    {
      sessionId: "ses_1",
      actor: "agent",
      authorizationRef: "auth_1",
    }
  );
  assert.deepEqual(
    validateExecutionAccessContext({
      sessionId: "ses_1",
      actor: "runtime",
    }),
    { sessionId: "ses_1", actor: "runtime" }
  );
  assert.deepEqual(
    validateExecutionCancelRequest({
      requestId: "cancel_1",
      reason: "user request",
    }),
    { requestId: "cancel_1", reason: "user request" }
  );

  assert.deepEqual(
    validateExecutionArguments({
      list: [1, "x", null, true],
      nested: { ok: true },
    }),
    { list: [1, "x", null, true], nested: { ok: true } }
  );
  expectInvalid(() => validateExecutionOrigin(null));
  expectInvalid(() => validateExecutionOrigin(origin({ runId: "" })));
  expectInvalid(() => validateExecutionBinding({ portId: "" }));
  expectInvalid(() => validateExecutionBinding(null));
  expectInvalid(() =>
    validateExecutionAccessContext({
      sessionId: "ses_1",
      actor: "model",
    })
  );
  expectInvalid(() => validateExecutionAccessContext(null));
  expectInvalid(() =>
    validateExecutionCancelRequest({ requestId: "", reason: "x" })
  );
  expectInvalid(() => validateExecutionCancelRequest(null));
});

test("snapshots validate state, progress, and evidence", () => {
  assert.deepEqual(
    validateExecutionSnapshot(
      snapshot({
        resultRefs: ["artifact:1"],
        progress: { stage: "moving", fraction: 0.5, summary: "halfway" },
        error: undefined,
      })
    ),
    snapshot({
      resultRefs: ["artifact:1"],
      progress: { stage: "moving", fraction: 0.5, summary: "halfway" },
    })
  );

  const withoutRevision = {
    executionId: "exec_1",
    status: "running" as const,
    observedAt: 1_000.5,
    summary: "Execution is running.",
  };
  assert.deepEqual(
    validateExecutionSnapshot(withoutRevision),
    withoutRevision
  );
  const progressOnly = snapshot({
    progress: { summary: "halfway" },
  });
  assert.deepEqual(
    validateExecutionSnapshot(progressOnly),
    progressOnly
  );

  const cases: Array<{ name: string; input: unknown }> = [
    { name: "non-object", input: null },
    { name: "empty execution id", input: snapshot({ executionId: "" }) },
    { name: "invalid status", input: snapshot({ status: "pending" as never }) },
    { name: "negative revision", input: snapshot({ revision: -1 }) },
    { name: "negative observedAt", input: snapshot({ observedAt: -1 }) },
    { name: "empty summary", input: snapshot({ summary: "" }) },
    {
      name: "fraction below zero",
      input: snapshot({
        progress: { fraction: -0.1, summary: "x" },
      }),
    },
    {
      name: "fraction above one",
      input: snapshot({
        progress: { fraction: 1.1, summary: "x" },
      }),
    },
    {
      name: "non-finite fraction",
      input: snapshot({
        progress: { fraction: Number.NaN, summary: "x" },
      }),
    },
    {
      name: "non-object progress",
      input: snapshot({ progress: null as never }),
    },
    {
      name: "non-object error",
      input: snapshot({ error: null as never }),
    },
    {
      name: "invalid error",
      input: snapshot({ error: { code: "", message: "x" } }),
    },
    {
      name: "too many result refs",
      input: snapshot({
        resultRefs: Array.from(
          { length: EXECUTION_LIMITS.maxResultRefs + 1 },
          (_, index) => `ref:${index}`
        ),
      }),
    },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => validateExecutionSnapshot(input),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError);
        assert.equal(error.code, "invalid_input", name);
        return true;
      }
    );
  }
});

test("external events enforce terminal and progress consistency", () => {
  assert.deepEqual(
    validateExternalExecutionEvent({
      eventId: "evt_1",
      executionId: "exec_1",
      revision: 3,
      occurredAt: 1_000,
      type: "completed",
      summary: "Execution completed.",
      snapshot: snapshot({ status: "completed" }),
      resultRefs: ["artifact:1"],
    }),
    {
      eventId: "evt_1",
      executionId: "exec_1",
      revision: 3,
      occurredAt: 1_000,
      type: "completed",
      summary: "Execution completed.",
      snapshot: snapshot({ status: "completed" }),
      resultRefs: ["artifact:1"],
    }
  );

  const progressOnly = {
    eventId: "evt_2",
    executionId: "exec_1",
    revision: 4.5,
    occurredAt: 1_001.25,
    type: "progress" as const,
    summary: "still running",
  };
  assert.deepEqual(
    validateExternalExecutionEvent(progressOnly),
    progressOnly
  );

  const cases: Array<{ name: string; input: unknown }> = [
    {
      name: "non-object",
      input: null,
    },
    {
      name: "invalid type",
      input: {
        eventId: "evt_1",
        executionId: "exec_1",
        revision: 1,
        occurredAt: 1,
        type: "done",
        summary: "x",
      },
    },
    {
      name: "snapshot id mismatch",
      input: {
        eventId: "evt_1",
        executionId: "exec_1",
        revision: 1,
        occurredAt: 1,
        type: "completed",
        summary: "x",
        snapshot: snapshot({ executionId: "exec_2", status: "completed" }),
      },
    },
    {
      name: "terminal type mismatch",
      input: {
        eventId: "evt_1",
        executionId: "exec_1",
        revision: 1,
        occurredAt: 1,
        type: "completed",
        summary: "x",
        snapshot: snapshot({ status: "failed" }),
      },
    },
    {
      name: "progress with terminal snapshot",
      input: {
        eventId: "evt_1",
        executionId: "exec_1",
        revision: 1,
        occurredAt: 1,
        type: "progress",
        summary: "x",
        snapshot: snapshot({ status: "completed" }),
      },
    },
  ];

  for (const { name, input } of cases) {
    assert.throws(
      () => validateExternalExecutionEvent(input),
      (error: unknown) => {
        assert.ok(error instanceof ExecutionError);
        assert.equal(error.code, "invalid_input", name);
        return true;
      }
    );
  }
});

test("Port requests and replies validate identity and binding", () => {
  const request = {
    ...startRequest({
      idempotencyKey: "key_1",
      resourceKeys: ["actor:1"],
    }),
    executionId: "exec_1",
    binding: { portId: "port", scopeId: "scope" },
    idempotencyKey: "key_1",
    requestFingerprint: "fingerprint_1",
  };
  assert.deepEqual(
    validateExternalExecutionRequest(request),
    request
  );
  expectInvalid(() =>
    validateExternalExecutionRequest(null)
  );
  assert.deepEqual(
    validateExternalExecutionRequest(request, {
      portId: "port",
      scopeId: "scope",
    }),
    request
  );
  expectInvalid(() =>
    validateExternalExecutionRequest(request, {
      portId: "other",
      scopeId: "scope",
    })
  );
  expectInvalid(() =>
    validateExternalExecutionRequest({ ...request, executionId: "" })
  );
  expectInvalid(() =>
    validateExternalExecutionRequest({
      ...request,
      requestFingerprint: "",
    })
  );

  assert.deepEqual(
    validateExternalStartReply(
      { kind: "accepted", snapshot: snapshot() },
      "exec_1"
    ),
    { kind: "accepted", snapshot: snapshot() }
  );
  assert.deepEqual(
    validateExternalStartReply(
      { kind: "rejected", code: "busy", reason: "nope" },
      "exec_1"
    ),
    { kind: "rejected", code: "busy", reason: "nope" }
  );
  assert.deepEqual(
    validateExternalStatusReply(
      { kind: "known", snapshot: snapshot() },
      "exec_1"
    ),
    { kind: "known", snapshot: snapshot() }
  );
  assert.deepEqual(
    validateExternalStatusReply(
      { kind: "unknown", reason: "unreachable" },
      "exec_1"
    ),
    { kind: "unknown", reason: "unreachable" }
  );
  assert.deepEqual(
    validateExternalCancelReply({ kind: "requested" }, "exec_1"),
    { kind: "requested" }
  );
  assert.deepEqual(
    validateExternalCancelReply(
      {
        kind: "terminal",
        snapshot: snapshot({ status: "cancelled" }),
      },
      "exec_1"
    ),
    {
      kind: "terminal",
      snapshot: snapshot({ status: "cancelled" }),
    }
  );
  assert.deepEqual(
    validateExternalCancelReply(
      { kind: "unsupported", reason: "not supported" },
      "exec_1"
    ),
    { kind: "unsupported", reason: "not supported" }
  );

  expectInvalid(() =>
    validateExternalStartReply(null, "exec_1")
  );
  expectInvalid(() =>
    validateExternalStartReply({ kind: "maybe" }, "exec_1")
  );
  expectInvalid(() =>
    validateExternalStartReply(
      { kind: "accepted", snapshot: snapshot({ executionId: "exec_2" }) },
      "exec_1"
    )
  );
  expectInvalid(() =>
    validateExternalStartReply(
      { kind: "accepted", snapshot: snapshot({ status: "unknown" }) },
      "exec_1"
    )
  );
  expectInvalid(() =>
    validateExternalStatusReply({ kind: "known", snapshot: snapshot({ executionId: "exec_2" }) }, "exec_1")
  );
  expectInvalid(() =>
    validateExternalStatusReply({ kind: "other" }, "exec_1")
  );
  expectInvalid(() => validateExternalStatusReply(null, "exec_1"));
  expectInvalid(() =>
    validateExternalCancelReply(
      { kind: "terminal", snapshot: snapshot({ status: "running" }) },
      "exec_1"
    )
  );
  expectInvalid(() =>
    validateExternalCancelReply({ kind: "unsupported", reason: "" }, "exec_1")
  );
  expectInvalid(() =>
    validateExternalCancelReply({ kind: "other" }, "exec_1")
  );
  expectInvalid(() => validateExternalCancelReply(null, "exec_1"));
});

test("execution errors expose stable codes and details", () => {
  const error = new ExecutionError("stale_decision", "stale", {
    details: { decisionVersion: "d1" },
  });
  assert.equal(error.name, "ExecutionError");
  assert.equal(error.code, "stale_decision");
  assert.deepEqual(error.details, { decisionVersion: "d1" });
  assert.equal(isExecutionError(error), true);
  assert.equal(isExecutionError(new Error("other")), false);
  assert.equal(
    invalidExecutionInput("bad").code,
    "invalid_input"
  );
});

test("argument validation rejects arrays and accepts empty objects", () => {
  assert.deepEqual(validateExecutionArguments({}), {});
  expectInvalid(() => validateExecutionArguments([]));
  expectInvalid(() => validateExecutionArguments("x"));
});
