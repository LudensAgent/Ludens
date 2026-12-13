import assert from "node:assert/strict";
import test from "node:test";

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";

import { ExecutionError } from "@ludensagent/core/execution/errors.ts";
import { createExecutionReceiptBarrier } from "@ludensagent/core/execution/receipt-barrier.ts";
import { createLongRunningToolHandler } from "@ludensagent/core/execution/tool-handler.ts";
import { createInMemoryExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import type {
  ExecutionAccessContext,
  ExecutionPort,
  ExecutionRuntime,
  ExecutionSnapshot,
  ExecutionStartRequest,
  ExecutionStartResult,
  ExecutionStatus,
  ExternalExecutionEvent,
  ExternalExecutionRequest,
} from "@ludensagent/core/execution/types.ts";
import type { ToolCallContext } from "@ludensagent/core/tools/types.ts";
import {
  createAgentHarness,
  runInputOf,
  textResponse,
  toolResponse,
} from "../agent/helpers.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  toolResultMessage,
} from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";

function snapshot(
  status: ExecutionStatus,
  extra: Partial<ExecutionSnapshot> = {}
): ExecutionSnapshot {
  return {
    executionId: "exec_1",
    status,
    revision: 1,
    observedAt: 1000,
    summary: "observed state",
    ...extra,
  };
}

interface StartCall {
  request: ExecutionStartRequest;
  access: ExecutionAccessContext;
  signal?: AbortSignal;
}

function fakeRuntime(
  start: (request: ExecutionStartRequest) => Promise<ExecutionStartResult>,
  getStatus?: () => Promise<ExecutionSnapshot>
): { runtime: ExecutionRuntime; calls: StartCall[] } {
  const calls: StartCall[] = [];
  return {
    calls,
    runtime: {
      async start(request, access, signal) {
        calls.push({ request, access, signal });
        return start(request);
      },
      async getStatus() {
        if (getStatus !== undefined) {
          return getStatus();
        }
        throw new ExecutionError("unsupported", "not used");
      },
      async getProgress() {
        throw new ExecutionError("unsupported", "not used");
      },
      async cancel() {
        throw new ExecutionError("unsupported", "not used");
      },
      getProgressIngressShutdown() {
        return null;
      },
      async list() {
        throw new ExecutionError("unsupported", "not used");
      },
      async recover() {
        throw new ExecutionError("unsupported", "not used");
      },
      async shutdown() {
        // no-op
      },
    },
  };
}

function handlerContext(
  overrides: Partial<ToolCallContext> = {}
): ToolCallContext {
  return {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_1",
    signal: new AbortController().signal,
    ...overrides,
  };
}

const acceptedResult = (
  value: ExecutionSnapshot
): ExecutionStartResult => ({
  kind: "accepted",
  executionId: value.executionId,
  snapshot: value,
  deduplicated: false,
  refSync: "synced",
});

test("long-running handler reports accepted states as observed facts", async () => {
  const cases: Array<{
    name: string;
    snapshot: ExecutionSnapshot;
    status: string;
    externalExecutionId?: string;
    errorCode?: string;
  }> = [
    {
      name: "queued",
      snapshot: snapshot("queued"),
      status: "running",
      externalExecutionId: "exec_1",
    },
    {
      name: "running",
      snapshot: snapshot("running"),
      status: "running",
      externalExecutionId: "exec_1",
    },
    {
      name: "completed inside the handshake",
      snapshot: snapshot("completed"),
      status: "completed",
      externalExecutionId: "exec_1",
    },
    {
      name: "failed inside the handshake",
      snapshot: snapshot("failed", {
        error: { code: "adapter_failed", message: "bad state" },
      }),
      status: "failed",
      externalExecutionId: "exec_1",
      errorCode: "adapter_failed",
    },
    {
      name: "failed without an error code",
      snapshot: snapshot("failed"),
      status: "failed",
      externalExecutionId: "exec_1",
      errorCode: "execution_failed",
    },
    {
      name: "cancelled inside the handshake",
      snapshot: snapshot("cancelled"),
      status: "cancelled",
      externalExecutionId: "exec_1",
    },
    {
      name: "accepted with unknown state",
      snapshot: snapshot("unknown"),
      status: "failed",
      externalExecutionId: "exec_1",
      errorCode: "execution_start_unknown",
    },
  ];

  for (const testCase of cases) {
    const { runtime } = fakeRuntime(async () =>
      acceptedResult(testCase.snapshot)
    );
    const handler = createLongRunningToolHandler({
      runtime,
      toolName: "test__long",
    });
    const result = await handler({}, handlerContext());
    assert.equal(result.status, testCase.status, testCase.name);
    assert.equal(
      result.externalExecutionId,
      testCase.externalExecutionId,
      testCase.name
    );
    assert.equal(
      result.metadata?.errorCode,
      testCase.errorCode,
      testCase.name
    );
    assert.equal(
      result.metadata?.executionStatus,
      testCase.snapshot.status,
      testCase.name
    );
  }
});

test("long-running handler surfaces optional queueNextToolName on running results", async () => {
  const { runtime } = fakeRuntime(async () =>
    acceptedResult(snapshot("running"))
  );
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "skill__execute",
    statusToolName: "skill__status",
    queueNextToolName: "skill__queue_next",
  });
  const result = await handler({}, handlerContext());
  assert.equal(result.status, "running");
  assert.match(result.content, /skill__queue_next/);
  assert.match(result.content, /skill__status/);
});

test("bounded wait returns a terminal snapshot and skips unknown", async () => {
  const statuses = [snapshot("unknown"), snapshot("completed")];
  const { runtime } = fakeRuntime(
    async () => acceptedResult(snapshot("running")),
    async () => statuses.shift() ?? snapshot("completed")
  );
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "test__long",
    terminalWaitMs: 500,
  });
  const result = await handler({}, handlerContext());
  assert.equal(result.status, "completed");
  assert.equal(result.metadata?.executionStatus, "completed");

  const persistentUnknown = snapshot("unknown", {
    summary: "outcome could not be confirmed at frontier",
  });
  let unknownPolls = 0;
  const { runtime: unknownRuntime } = fakeRuntime(
    async () => acceptedResult(snapshot("running")),
    async () => {
      unknownPolls += 1;
      return persistentUnknown;
    }
  );
  const unknownHandler = createLongRunningToolHandler({
    runtime: unknownRuntime,
    toolName: "test__long",
    terminalWaitMs: 2_000,
  });
  const startedAt = Date.now();
  const unknownOut = await unknownHandler({}, handlerContext());
  const elapsedMs = Date.now() - startedAt;
  assert.equal(unknownOut.status, "failed");
  assert.equal(unknownOut.metadata?.executionStatus, "unknown");
  assert.equal(unknownOut.metadata?.errorCode, "execution_start_unknown");
  assert.match(unknownOut.content, /outcome could not be confirmed at frontier/);
  assert.equal(
    unknownPolls,
    2,
    "persistent unknown should exit after two consecutive unknown polls instead of tight-polling"
  );
  assert.ok(
    elapsedMs < 1_000,
    `persistent unknown should not block for the full terminalWaitMs (elapsed ${elapsedMs}ms)`
  );

  const earlyExitCases: ReadonlyArray<{
    readonly name: string;
    readonly secondPoll: () => Promise<ExecutionSnapshot>;
    readonly abortAfterFirst?: boolean;
  }> = [
    {
      name: "abort after unknown",
      secondPoll: async () => persistentUnknown,
      abortAfterFirst: true,
    },
    {
      name: "status throw after unknown",
      secondPoll: async () => {
        throw new ExecutionError("unsupported", "transient failure");
      },
    },
    {
      name: "poll timeout after unknown",
      secondPoll: () => new Promise<ExecutionSnapshot>(() => undefined),
    },
  ];
  for (const entry of earlyExitCases) {
    const controller = new AbortController();
    let polls = 0;
    const { runtime: caseRuntime } = fakeRuntime(
      async () => acceptedResult(snapshot("running")),
      async () => {
        polls += 1;
        if (polls === 1) {
          if (entry.abortAfterFirst === true) {
            controller.abort();
          }
          return persistentUnknown;
        }
        return entry.secondPoll();
      }
    );
    const out = await createLongRunningToolHandler({
      runtime: caseRuntime,
      toolName: "test__long",
      terminalWaitMs: 90,
    })({}, handlerContext({ signal: controller.signal }));
    assert.equal(out.status, "failed", entry.name);
    assert.equal(out.metadata?.executionStatus, "unknown", entry.name);
    assert.match(
      out.content,
      /outcome could not be confirmed at frontier/,
      entry.name
    );
  }
});

test("bounded wait returns the accepted snapshot on deadline, abort, or read failure", async () => {
  const running = snapshot("running");
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly getStatus: () => Promise<ExecutionSnapshot>;
    readonly signal?: AbortSignal;
    readonly waitMs: number;
  }> = [
    {
      name: "deadline",
      getStatus: async () => running,
      waitMs: 30,
    },
    {
      name: "status failure",
      getStatus: async () => {
        throw new ExecutionError("unsupported", "status unavailable");
      },
      waitMs: 500,
    },
    {
      name: "abort",
      getStatus: async () => running,
      signal: (() => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 10);
        return controller.signal;
      })(),
      waitMs: 500,
    },
  ];
  for (const entry of cases) {
    const { runtime } = fakeRuntime(
      async () => acceptedResult(running),
      entry.getStatus
    );
    const handler = createLongRunningToolHandler({
      runtime,
      toolName: "test__long",
      terminalWaitMs: entry.waitMs,
    });
    const result = await handler(
      {},
      handlerContext(
        entry.signal === undefined ? {} : { signal: entry.signal }
      )
    );
    assert.equal(result.status, "running", entry.name);
    assert.equal(
      result.metadata?.executionStatus,
      "running",
      entry.name
    );
  }
});

test("long-running handler bounds the reported summary at 2000 chars while preserving multi-line reports", async () => {
  const cases = [
    {
      label: "multi-line report under 2000 chars passes through intact",
      status: "completed" as const,
      summary: `coverage header\n${Array.from({ length: 60 }, () => "Z=0: ..o##..").join("\n")}`,
      expectedContent: `Execution exec_1 completed. coverage header\n${Array.from({ length: 60 }, () => "Z=0: ..o##..").join("\n")}`,
    },
    {
      label: "oversized summary truncates cleanly at 2000 chars",
      status: "running" as const,
      summary: "x".repeat(2_100),
      expectedContent: `Execution exec_1 is running. ${"x".repeat(2_000)}...`,
    },
  ] as const;

  for (const tc of cases) {
    const { runtime } = fakeRuntime(async () =>
      acceptedResult(snapshot(tc.status, { summary: tc.summary }))
    );
    const handler = createLongRunningToolHandler({
      runtime,
      toolName: "test__long",
    });
    const result = await handler({}, handlerContext());

    assert.equal(result.status, tc.status, tc.label);
    assert.equal(result.content, tc.expectedContent, tc.label);
  }
});

test("long-running handler never hides an unconfirmed start", async () => {
  const { runtime } = fakeRuntime(async () => ({
    kind: "uncertain",
    executionId: "exec_1",
    reason: "port reply was lost",
  }));
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "test__long",
  });
  const result = await handler({}, handlerContext());

  assert.equal(result.status, "failed");
  assert.equal(result.externalExecutionId, "exec_1");
  assert.equal(result.metadata?.errorCode, "execution_start_unknown");
  assert.match(result.content, /unknown/);
  assert.doesNotMatch(result.content, /was cancelled/);
});

test("long-running handler maps start errors without claiming a start", async () => {
  const { runtime } = fakeRuntime(async () => {
    throw new ExecutionError("port_rejected", "adapter refused the command");
  });
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "test__long",
  });
  const rejected = await handler({}, handlerContext());

  assert.equal(rejected.status, "failed");
  assert.equal(rejected.externalExecutionId, undefined);
  assert.equal(rejected.metadata?.errorCode, "port_rejected");
  assert.match(rejected.content, /adapter refused/);

  const { runtime: knownRuntime } = fakeRuntime(async () => {
    throw new ExecutionError("port_rejected", "adapter refused the command", {
      details: { executionId: "exec_rejected" },
    });
  });
  const known = await createLongRunningToolHandler({
    runtime: knownRuntime,
    toolName: "test__long",
  })({}, handlerContext());
  assert.equal(known.status, "failed");
  assert.equal(known.externalExecutionId, "exec_rejected");
  assert.equal(known.metadata?.errorCode, "port_rejected");

  const controller = new AbortController();
  controller.abort();
  const { runtime: abortedRuntime } = fakeRuntime(async () => {
    throw new ExecutionError("cancelled", "start was cancelled");
  });
  const aborted = await createLongRunningToolHandler({
    runtime: abortedRuntime,
    toolName: "test__long",
  })({}, handlerContext({ signal: controller.signal }));

  assert.equal(aborted.status, "cancelled");
  assert.equal(aborted.externalExecutionId, undefined);

  const { runtime: failingRuntime } = fakeRuntime(async () => {
    throw new Error("boom");
  });
  await assert.rejects(
    createLongRunningToolHandler({
      runtime: failingRuntime,
      toolName: "test__long",
    })({}, handlerContext()),
    /boom/
  );
});

test("long-running handler passes trusted origin and declarations", async () => {
  const { runtime, calls } = fakeRuntime(async () =>
    acceptedResult(snapshot("running"))
  );
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "test__long",
    resourceKeys: ["world:alpha"],
    validity: () => ({ decisionVersion: "dec_2", notAfter: 5000 }),
    actor: "operator",
    authorizationRef: "auth_1",
  });

  await handler(
    { value: "argument" },
    handlerContext({ toolCallId: "call_9" })
  );

  assert.deepEqual(calls[0].request, {
    sessionId: "ses_1",
    turnId: "turn_1",
    runId: "run_1",
    toolCallId: "call_9",
    capability: "test__long",
    arguments: { value: "argument" },
    validity: { decisionVersion: "dec_2", notAfter: 5000 },
    resourceKeys: ["world:alpha"],
  });
  assert.deepEqual(calls[0].access, {
    sessionId: "ses_1",
    actor: "operator",
    authorizationRef: "auth_1",
  });
  const signal = new AbortController().signal;
  await handler({}, handlerContext({ signal }));
  assert.equal(calls[1].signal, signal);
});

test("receipt barrier waits for the whole assistant batch", async () => {
  const harness = await createInMemoryHarness();
  try {
    const session = await harness.manager.create("world_agent");
    const turn = await harness.manager.createTurn(session.id, {
      type: "user_input",
      content: "go",
    });
    await harness.manager.updateTurnStatus(session.id, turn.id, "running");
    const run = await harness.manager.createRun(session.id, turn.id, "fast");
    await harness.manager.updateRunStatus(session.id, run.id, "running");
    const metadata = {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
    };
    await harness.manager.appendMessages(session.id, [
      assistantToolCall("msg_a", "call_1", session.id, {
        metadata,
        toolCalls: [
          { id: "call_1", name: "test__a", arguments: {} },
          { id: "call_2", name: "test__b", arguments: {} },
        ],
      }),
    ]);
    await harness.manager.appendMessages(session.id, [
      toolResultMessage("msg_t1", "call_1", session.id, {
        metadata: {
          ...metadata,
          toolResultStatus: "completed",
          externalExecutionId: "exec_1",
        },
      }),
    ]);

    const barrier = createExecutionReceiptBarrier({
      sessions: harness.manager,
    });
    const origin = {
      sessionId: session.id,
      turnId: turn.id,
      runId: run.id,
      toolCallId: "call_2",
    };
    assert.deepEqual(await barrier.inspect(origin), { state: "pending" });

    await harness.manager.updateRunStatus(session.id, run.id, "completed");
    const closed = await harness.manager.closeUnresolvedToolCalls(
      session.id,
      run.id,
      "run ended"
    );
    assert.equal(closed.length, 1);
    assert.deepEqual(await barrier.inspect(origin), {
      state: "settled",
      receiptMessageId: closed[0].id,
    });
    assert.deepEqual(
      await barrier.inspect({ ...origin, toolCallId: "call_1" }),
      {
        state: "settled",
        receiptMessageId: "msg_t1",
        receiptStatus: "completed",
        externalExecutionId: "exec_1",
      }
    );

    await harness.manager.appendMessages(session.id, [
      assistantToolCall("msg_a2", "call_3", session.id, {
        metadata,
        toolCalls: [
          { id: "call_3", name: "test__c", arguments: {} },
          { id: "call_4", name: "test__d", arguments: {} },
        ],
      }),
      toolResultMessage("msg_t3", "call_3", session.id, {
        // Tool-result extras are preserved by P1 metadata validation.
        metadata: {
          ...metadata,
          toolResultStatus: "failed",
          executionStatus: "unknown",
          errorCode: "execution_start_unknown",
          externalExecutionId: "exec_uncertain",
        } as MindMessage["metadata"],
      }),
      toolResultMessage("msg_t4", "call_4", session.id, {
        metadata: {
          ...metadata,
          toolResultStatus: "failed",
          externalExecutionId: "exec_explicit",
        },
      }),
    ]);
    assert.deepEqual(
      await barrier.inspect({ ...origin, toolCallId: "call_3" }),
      {
        state: "settled",
        receiptMessageId: "msg_t3",
        receiptUnknownOutcome: true,
        externalExecutionId: "exec_uncertain",
      }
    );
    assert.deepEqual(
      await barrier.inspect({ ...origin, toolCallId: "call_4" }),
      {
        state: "settled",
        receiptMessageId: "msg_t4",
        receiptStatus: "failed",
        externalExecutionId: "exec_explicit",
      }
    );

    assert.deepEqual(
      await barrier.inspect({ ...origin, toolCallId: "call_absent" }),
      {
        state: "missing",
        reason: "tool call call_absent has no assistant message",
      }
    );
    assert.deepEqual(
      await barrier.inspect({ ...origin, runId: "run_other" }),
      {
        state: "missing",
        reason: "tool call call_2 belongs to another run or turn",
      }
    );
    assert.deepEqual(
      await barrier.inspect({ ...origin, turnId: "turn_other" }),
      {
        state: "missing",
        reason: "tool call call_2 belongs to another run or turn",
      }
    );
  } finally {
    await harness.cleanup();
  }
});

function flushDelivery(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function createRecordingPort(): {
  port: ExecutionPort;
  emit(event: ExternalExecutionEvent): void;
} {
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  return {
    port: {
      binding: { portId: "fake_port", scopeId: "scope_1" },
      async start(request: ExternalExecutionRequest) {
        return {
          kind: "accepted" as const,
          snapshot: {
            executionId: request.executionId,
            status: "running" as const,
            revision: 1,
            observedAt: 1_000,
            summary: "accepted",
          },
        };
      },
      async getStatus(executionId) {
        return { kind: "unknown" as const, reason: `unknown ${executionId}` };
      },
      async cancel() {
        return { kind: "requested" as const };
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(event) {
      for (const listener of [...listeners]) {
        listener(event);
      }
    },
  };
}

test("a terminal execution does not rewrite the old decision Run", async () => {
  const allowAll = {
    async check() {
      return { allowed: true as const };
    },
  };
  const harness = await createAgentHarness({
    accessPolicy: allowAll,
    responses: [
      toolResponse([
        { id: "call_1", name: "test__external_a" },
        { id: "call_2", name: "test__external_b" },
      ]),
      textResponse("never"),
      textResponse("second decision"),
    ],
  });
  const { port, emit } = createRecordingPort();
  const runtime = createExecutionRuntime({
    port,
    journal: createInMemoryExecutionJournal(),
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: harness.manager,
    generateExecutionId: (() => {
      let next = 0;
      return () => `exec_int_${++next}`;
    })(),
  });

  for (const name of ["test__external_a", "test__external_b"]) {
    harness.registry.register(
      testTool({
        name,
        executionMode: "long_running",
        sideEffect: "external",
        externalExecutionOwner: "p6",
        handler: createLongRunningToolHandler({ runtime, toolName: name }),
      })
    );
  }

  try {
    const result = await harness.loop.run(
      runInputOf(harness),
      new AbortController().signal
    );
    assert.equal(result.endReason, "external_handoff");

    const started = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.deepEqual(
      started.map((ref) => ({
        capability: ref.capability,
        status: ref.status,
      })),
      [
        { capability: "test__external_a", status: "running" },
        { capability: "test__external_b", status: "running" },
      ]
    );

    // The released decision Run does not block a new Run in the session.
    const turn2 = await harness.manager.createTurn(harness.session.id, {
      type: "user_input",
      content: "next",
    });
    await harness.manager.updateTurnStatus(
      harness.session.id,
      turn2.id,
      "running"
    );
    const run2 = await harness.manager.createRun(
      harness.session.id,
      turn2.id,
      "fast"
    );
    const secondRun = await harness.loop.run(
      {
        sessionId: harness.session.id,
        turnId: turn2.id,
        runId: run2.id,
        reasoningMode: "fast",
        budget: harness.budget,
      },
      new AbortController().signal
    );
    assert.equal(secondRun.endReason, "final_response");
    assert.equal(harness.provider.requests.length, 2);

    const first = started[0];
    emit({
      eventId: "evt_1",
      executionId: first.externalExecutionId,
      revision: 2,
      occurredAt: 2_000,
      type: "completed",
      summary: "finished",
      snapshot: {
        executionId: first.externalExecutionId,
        status: "completed",
        revision: 2,
        observedAt: 2_000,
        summary: "finished",
      },
    });
    await flushDelivery();

    const storedFirst = await harness.storage.transaction(
      harness.session.id,
      (stores) => stores.sessions.getExecution(first.externalExecutionId)
    );
    assert.equal(storedFirst?.status, "completed");
    const storedRun = await harness.storage.transaction(
      harness.session.id,
      (stores) => stores.sessions.getRun(harness.run.id)
    );
    assert.equal(storedRun?.status, "completed");
    assert.deepEqual(
      harness.runUpdates.map((update) => update.status),
      ["running", "completed", "running", "completed"]
    );

    const remaining = await harness.manager.listOpenExecutionRefs(
      harness.session.id
    );
    assert.deepEqual(
      remaining.map((ref) => ref.capability),
      ["test__external_b"]
    );
  } finally {
    await runtime.shutdown();
    await harness.cleanup();
  }
});

test("long-running handler surfaces optional statusToolName and resultToolName hints", async () => {
  for (const testCase of [
    {
      name: "running with statusToolName",
      snap: snapshot("running"),
      expectMatch: /Auto-notified on completion.*skill__status/,
    },
    {
      name: "queued with statusToolName",
      snap: snapshot("queued"),
      expectMatch: /Auto-notified on completion.*skill__status/,
    },
    {
      name: "completed with resultRefs and resultToolName",
      snap: snapshot("completed", { resultRefs: ["res_1"] }),
      expectMatch: /Read full report with skill__result\(\{ executionId: "exec_1" \}\)\./,
    },
    {
      name: "failed with resultRefs and resultToolName",
      snap: snapshot("failed", {
        resultRefs: ["res_1"],
        error: { code: "blocked", message: "wall" },
      }),
      expectMatch: /Read full report with skill__result\(\{ executionId: "exec_1" \}\)\./,
    },
    {
      name: "cancelled with resultRefs and resultToolName",
      snap: snapshot("cancelled", { resultRefs: ["res_1"] }),
      expectMatch: /Read full report with skill__result\(\{ executionId: "exec_1" \}\)\./,
    },
  ]) {
    const { runtime } = fakeRuntime(async () => acceptedResult(testCase.snap));
    const handler = createLongRunningToolHandler({
      runtime,
      toolName: "skill__execute",
      statusToolName: "skill__status",
      resultToolName: "skill__result",
    });
    const result = await handler({}, handlerContext());
    assert.match(result.content, testCase.expectMatch, testCase.name);
  }

  // Without resultRefs, completed does not advertise skill__result.
  const { runtime } = fakeRuntime(async () =>
    acceptedResult(snapshot("completed", { resultRefs: [] }))
  );
  const handler = createLongRunningToolHandler({
    runtime,
    toolName: "skill__execute",
    resultToolName: "skill__result",
  });
  const noRefs = await handler({}, handlerContext());
  assert.doesNotMatch(noRefs.content, /skill__result/);

  // Redundant leading "Skill execution <id> <status>[.:]" prefixes are stripped without leaving echoed stubs.
  const dedupCases: ReadonlyArray<{
    readonly label: string;
    readonly snap: ExecutionSnapshot;
    readonly expected: string;
  }> = [
    {
      label: "completed with detail",
      snap: snapshot("completed", {
        summary: "Skill execution exec_1 completed. mined 3 iron_ore",
      }),
      expected: "Execution exec_1 completed. mined 3 iron_ore",
    },
    {
      label: "completed prefix-only",
      snap: snapshot("completed", {
        summary: "Skill execution exec_1 completed.",
      }),
      expected: "Execution exec_1 completed.",
    },
    {
      label: "running prefix-only",
      snap: snapshot("running", {
        summary: "Skill execution exec_1 is running.",
      }),
      expected: "Execution exec_1 is running.",
    },
    {
      label: "cancelled prefix-only",
      snap: snapshot("cancelled", {
        summary: "Skill execution exec_1 was cancelled.",
      }),
      expected: "Execution exec_1 was cancelled.",
    },
    {
      label: "failed with colon-separated error",
      snap: snapshot("failed", {
        summary:
          "Skill execution exec_1 failed: invalid_input: missing target.",
        error: { code: "invalid_input", message: "missing target" },
      }),
      expected: "Execution exec_1 failed. invalid_input: missing target.",
    },
  ];
  for (const testCase of dedupCases) {
    const { runtime: dupRuntime } = fakeRuntime(async () =>
      acceptedResult(testCase.snap)
    );
    const deduped = await createLongRunningToolHandler({
      runtime: dupRuntime,
      toolName: "skill__execute",
    })({}, handlerContext());
    assert.equal(deduped.content, testCase.expected, testCase.label);
  }
});

test("long-running handler yields terminalWaitMs early when shouldYieldWait reports a new urgent event", async () => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly toolName: string;
    readonly shouldYieldWait: (sessionId: string, sinceMs: number) => Promise<boolean> | boolean;
    readonly expectMaxElapsedMs: number;
    readonly expectStatus: "running" | "completed";
  }> = [
    {
      label: "skill__sequence yields immediately on urgent event",
      toolName: "skill__sequence",
      shouldYieldWait: (_sessionId, sinceMs) => {
        assert.ok(Number.isFinite(sinceMs) && sinceMs > 0);
        return true;
      },
      expectMaxElapsedMs: 500,
      expectStatus: "running",
    },
    {
      label: "skill__execute yields after poll when urgent event arrives mid-wait",
      toolName: "skill__execute",
      shouldYieldWait: (() => {
        let calls = 0;
        return async () => ++calls >= 2;
      })(),
      expectMaxElapsedMs: 600,
      expectStatus: "running",
    },
    {
      label: "throwing shouldYieldWait degrades safely and completes normally",
      toolName: "skill__sequence",
      shouldYieldWait: () => {
        throw new Error("peek unavailable");
      },
      expectMaxElapsedMs: 700,
      expectStatus: "completed",
    },
  ];

  for (const c of cases) {
    let statusPolls = 0;
    const { runtime } = fakeRuntime(async () => acceptedResult(snapshot("running")));
    const runtimeWithStatus = {
      ...runtime,
      async getStatus() {
        statusPolls += 1;
        if (c.expectStatus === "completed" && statusPolls >= 1) {
          return snapshot("completed", { summary: "done" });
        }
        return snapshot("running");
      },
    };
    const handler = createLongRunningToolHandler({
      runtime: runtimeWithStatus,
      toolName: c.toolName,
      terminalWaitMs: 2_000,
      shouldYieldWait: c.shouldYieldWait,
    });
    const started = Date.now();
    const result = await handler({}, handlerContext());
    const elapsed = Date.now() - started;
    assert.equal(result.status, c.expectStatus, c.label);
    assert.ok(
      elapsed < c.expectMaxElapsedMs,
      `${c.label}: expected elapsed < ${c.expectMaxElapsedMs}ms, got ${elapsed}ms`
    );
  }
});
