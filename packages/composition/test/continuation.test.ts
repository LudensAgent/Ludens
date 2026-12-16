import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createToolHandleStore } from "@ludensagent/core/extensions";
import { validateToolArguments } from "@ludensagent/core/tools";
import {
  SKILL_QUEUE_NEXT_TOOL_NAME,
  createContinuationQueue,
  createQueueNextTool,
} from "@ludensagent/composition/continuation";

const SAMPLE_SKILL = {
  namespace: "game.sample",
  skillId: "action.step",
  version: "1.0.0",
  contentHash: "sha256:abc",
};

const TOOL_CTX = {
  sessionId: "ses_test",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "tc_1",
  signal: new AbortController().signal,
};

describe("continuation queue and skill__queue_next", () => {
  it("stages, reads, replaces, and clears while an execution is active", async () => {
    const queue = createContinuationQueue();
    const handles = createToolHandleStore();
    handles.projectSkillRef(SAMPLE_SKILL);
    let active = true;
    const tool = createQueueNextTool({
      queue,
      sessionKey: "s1",
      resolveHandle: (h) => handles.resolveSkillRef(h),
      validateSkill: async (_skill, inputs) =>
        "bad" in inputs
          ? { ok: false, message: "contract_mismatch at inputs.bad: is not a contract field (allowed fields: dir)" }
          : { ok: true },
      currentScopeEpoch: () => "epoch-1",
      hasActiveExecution: async () => active,
      clock: () => 1_000,
      generateId: (p) => `${p}_1`,
    });

    assert.equal(tool.name, SKILL_QUEUE_NEXT_TOOL_NAME);

    // Unknown readable name, tool name, and skill__sequence fail closed with targeted guidance.
    for (const row of [
      {
        label: "unknown skill name",
        skill: "unknown.action",
        inputs: { dir: "N" },
        expected:
          'unknown or ambiguous skill identifier "unknown.action"; discover a skill via capability__list or pass a full SkillRef',
      },
      {
        label: "skill__sequence passed as skill",
        skill: "skill__sequence",
        inputs: { steps: [{ id: "s1", skill: "action.step", inputs: { dir: "N" } }] },
        expected:
          '"skill__sequence" is a tool, not a Skill; skill__queue_next stages at most one single discovered Skill (e.g. domain.action or sk_... handle). To run a multi-step sequence, wait for the active execution to finish and call skill__sequence directly (or stage only the first single Skill now).',
      },
      {
        label: "other tool name containing double underscore",
        skill: "skill__execute",
        inputs: { skill: "action.step", inputs: { dir: "N" } },
        expected:
          '"skill__execute" looks like a tool name, not a Skill identifier; skill__queue_next stages at most one single discovered Skill from capability__list (or sk_... handle / full SkillRef). Call "skill__execute" directly instead of passing it to skill__queue_next.',
      },
    ] as const) {
      const res = await tool.handler(
        { skill: row.skill, inputs: row.inputs },
        TOOL_CTX
      );
      assert.equal(res.status, "failed", row.label);
      assert.equal(res.metadata?.errorCode, "invalid_input", row.label);
      assert.equal(res.content, row.expected, row.label);
      assert.equal(queue.peek("s1"), null, row.label);
    }

    // Invalid contract input fails fast before staging.
    const rejected = await tool.handler({ skill: "sk_1", inputs: { bad: 1 } }, TOOL_CTX);
    assert.equal(rejected.status, "failed");
    assert.match(rejected.content, /allowed fields: dir/);
    assert.equal(queue.peek("s1"), null);

    // Valid input stages via discovered readable Skill name with scopeEpoch.
    const staged = await tool.handler(
      { skill: "action.step", inputs: { dir: "N" }, note: "continue north" },
      TOOL_CTX
    );
    assert.equal(staged.status, "completed");
    assert.match(
      staged.content,
      /Mutating skill__execute and skill__sequence calls are busy while the active execution is still running \(read-only Skills remain available\)/
    );
    assert.equal(queue.peek("s1")?.scopeEpoch, "epoch-1");
    assert.equal(queue.peek("s1")?.note, "continue north");

    // Read returns staged item.
    const read = await tool.handler({ operation: "read" }, TOOL_CTX);
    assert.equal(read.status, "completed");
    assert.match(read.content, /continue north/);

    // Clear removes staged item.
    const cleared = await tool.handler({ operation: "clear" }, TOOL_CTX);
    assert.equal(cleared.status, "completed");
    assert.equal(queue.peek("s1"), null);

    active = false;
    const idle = await tool.handler({ skill: "sk_1", inputs: { dir: "S" } }, TOOL_CTX);
    assert.equal(idle.status, "completed");
    assert.equal(queue.peek("s1")?.id, "next_1");
    for (const [operation, result, expected] of [
      ["set while active", staged, true],
      ["read", read, undefined],
      ["clear", cleared, undefined],
      ["invalid input", rejected, undefined],
      ["set while idle without a dispatcher", idle, undefined],
    ] as const) {
      assert.equal(result.metadata?.yieldTurn, expected, operation);
    }
  });

  it("accepts either input property without guessing when both are supplied", async () => {
    const cases = [
      {
        label: "stages alias inputs while an execution is active",
        active: true,
        args: { input: { dir: "N" } },
        expected: { status: "completed", queued: { dir: "N" }, dispatched: [] },
      },
      {
        label: "dispatches alias inputs immediately while idle",
        active: false,
        args: { input: { dir: "E" } },
        expected: { status: "completed", queued: null, dispatched: [{ dir: "E" }] },
      },
      {
        label: "omitting inputs defaults to {} for zero-argument skills",
        active: true,
        args: {},
        expected: { status: "completed", queued: {}, dispatched: [] },
      },
      {
        label: "omitting inputs still fails contract validation when required fields are missing",
        active: true,
        args: {},
        requireDir: true,
        expected: {
          status: "failed",
          message: "contract_mismatch at inputs.dir: required",
          errorCode: "invalid_input",
          queued: null,
          dispatched: [],
        },
      },
      {
        label: "rejects explicit null inputs",
        active: true,
        args: { inputs: null },
        expected: {
          status: "failed",
          message: "skill__queue_next 'set' requires an inputs object",
          errorCode: "invalid_input",
          queued: null,
          dispatched: [],
        },
      },
      {
        label: "rejects a non-object input alias",
        active: true,
        args: { input: ["N"] },
        expected: {
          status: "failed",
          message: "skill__queue_next 'set' requires an inputs object",
          errorCode: "invalid_input",
          queued: null,
          dispatched: [],
        },
      },
      {
        label: "rejects simultaneous inputs and input without dispatching",
        active: false,
        args: { inputs: { dir: "N" }, input: { dir: "E" } },
        expected: {
          status: "failed",
          message: "skill__queue_next 'set' accepts either 'inputs' or 'input', not both",
          errorCode: "invalid_input",
          queued: null,
          dispatched: [],
        },
      },
    ];
    for (const row of cases) {
      const queue = createContinuationQueue();
      const dispatched: unknown[] = [];
      const tool = createQueueNextTool({
        queue,
        sessionKey: "s1",
        resolveHandle: (handle) => (handle === "sk_1" ? SAMPLE_SKILL : undefined),
        validateSkill: async (_skill, inputs) =>
          "requireDir" in row && row.requireDir === true && typeof inputs.dir !== "string"
            ? { ok: false, message: "contract_mismatch at inputs.dir: required" }
            : { ok: true },
        currentScopeEpoch: () => "epoch-1",
        hasActiveExecution: async () => row.active,
        dispatchImmediately: async (item) => {
          dispatched.push(item.inputs);
          return { ok: true, executionId: "execution_1", summary: "running" };
        },
      });
      const args = { skill: "sk_1", ...row.args };
      if (row.expected.status === "completed") {
        assert.deepEqual(validateToolArguments(tool.parameters, args), [], row.label);
      }
      const result = await tool.handler(args, TOOL_CTX);
      assert.deepEqual(
        {
          status: result.status,
          ...(result.status === "failed"
            ? { message: result.content, errorCode: result.metadata?.errorCode }
            : {}),
          queued: queue.peek("s1")?.inputs ?? null,
          dispatched,
        },
        row.expected,
        row.label,
      );
    }
  });

  it("dispatches immediately when no execution is active to avoid handoff races", async () => {
    const queue = createContinuationQueue();
    const dispatched: unknown[] = [];
    const tool = createQueueNextTool({
      queue,
      sessionKey: "s1",
      resolveHandle: (h) => (h === "sk_1" ? SAMPLE_SKILL : undefined),
      validateSkill: async () => ({ ok: true }),
      currentScopeEpoch: () => "epoch-2",
      hasActiveExecution: async () => false,
      dispatchImmediately: async (item) => {
        dispatched.push(item);
        return { ok: true, executionId: "queued_ses_1_next_1", summary: "running" };
      },
      clock: () => 2_000,
      generateId: (p) => `${p}_1`,
    });

    const result = await tool.handler({ skill: "sk_1", inputs: { dir: "E" } }, TOOL_CTX);
    assert.equal(result.status, "completed");
    assert.equal(result.externalExecutionId, undefined);
    assert.equal(result.metadata?.dispatchedImmediately, true);
    assert.equal(result.metadata?.yieldTurn, true);
    assert.match(result.content, /queued_ses_1_next_1/);
    assert.match(
      result.content,
      /Mutating skill__execute and skill__sequence calls are now busy while queued_ses_1_next_1 runs \(read-only Skills remain available\)/
    );
    assert.equal(dispatched.length, 1);
    assert.equal(queue.peek("s1"), null);

    // Repeating skill__queue_next in the same turn when still idle must not
    // fire a second immediate continuation.
    const repeatSameTurn = await tool.handler({ skill: "sk_1", inputs: { dir: "W" } }, TOOL_CTX);
    assert.equal(repeatSameTurn.status, "failed");
    assert.equal(repeatSameTurn.metadata?.errorCode, "no_active_execution");
    assert.equal(dispatched.length, 1);

    // A new turn can dispatch immediately again if a real handoff race occurs.
    const nextTurn = await tool.handler(
      { skill: "sk_1", inputs: { dir: "S" } },
      { ...TOOL_CTX, turnId: "turn_2" }
    );
    assert.equal(nextTurn.status, "completed");
    assert.equal(nextTurn.metadata?.yieldTurn, true);
    assert.equal(dispatched.length, 2);
  });
});
