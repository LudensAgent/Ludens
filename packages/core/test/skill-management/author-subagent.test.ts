import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { encodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import type { CapabilityProvider } from "@ludensagent/core/extensions";
import {
  validateModelRequest,
  type ModelRequest,
  type ModelResponse,
} from "@ludensagent/core/protocol";
import type { ModelProvider } from "@ludensagent/core/providers";
import { toOpenAiChatRequest } from "@ludensagent/core/providers/openai-chat-mapper.ts";
import {
  createMemorySkillAuthorJobStore,
  createSkillAuthorSubagent,
  DEFAULT_AUTHOR_REPAIR_THINKING_GUIDANCE,
  DEFAULT_AUTHOR_THINKING_GUIDANCE,
  formatSkillAuthorJobsTail,
  type SkillAuthorContractDetail,
  type SkillAuthorJobRecord,
} from "@ludensagent/core/skill-management";
import type { RegisteredTool, ToolCallContext } from "@ludensagent/core/tools";

const BASE_REF: SkillRef = {
  namespace: "minecraft",
  skillId: "inventory.batch_drop",
  version: "1.0.0",
  contentHash: "sha256:" + "a".repeat(64),
};

const REVISED_REF: SkillRef = {
  namespace: "minecraft",
  skillId: "inventory.batch_drop",
  version: "1.0.1",
  contentHash: "sha256:" + "b".repeat(64),
};

const CONTEXT: ToolCallContext = {
  sessionId: "ses_test_1",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "tc_1",
  signal: new AbortController().signal,
};

function makeCapabilityProvider(): CapabilityProvider {
  return {
    id: "skills",
    kind: "capability",
    scope: "general",
    async search() {
      return {
        entries: [],
        references: [],
        truncated: false,
        completeness: "complete",
        issues: [],
      };
    },
    async list() {
      return {
        items: [
          {
            id: "minecraft/inventory.drop@1.0.0",
            ownerId: "skills",
            name: "inventory.drop",
            description: "Drop one item stack",
            kind: "skill",
            availability: "available",
            usage: { type: "tool", executionToolName: "skill__execute" },
          },
        ],
        truncated: false,
      };
    },
    async read(request) {
      return {
        ref: {
          providerId: "skills",
          documentId: request.ref.documentId,
        },
        entry: {
          id: "doc_1",
          type: "skill",
          source: "skill",
          title: request.ref.documentId,
          content: JSON.stringify({ inputContract: { item: "string" } }),
          createdAt: 1,
          provenance: "source",
          freshness: "current",
        },
        references: [],
        truncated: false,
      };
    },
  };
}

function makeModel(
  handler: (
    request: ModelRequest,
    signal: AbortSignal | undefined,
    callIndex: number,
  ) => Promise<Omit<ModelResponse, "metadata">>,
): ModelProvider {
  let calls = 0;
  return {
    id: "test-model-provider",
    async generate(request, signal) {
      calls += 1;
      const result = await handler(request, signal, calls);
      return {
        ...result,
        metadata: {
          model: request.model,
          providerId: "test-model-provider",
          latencyMs: 1,
        },
      };
    },
  };
}

function makeManageTool(
  onCall?: (op: string, payload: Record<string, unknown>) => {
    status: "completed" | "failed";
    content: string;
  },
): RegisteredTool {
  return {
    name: "skill__manage",
    description: "Manage skills",
    parameters: { type: "object" },
    category: "capability",
    executionMode: "immediate",
    sideEffect: "external",
    availability: "available",
    version: "1.0.0",
    permissions: [],
    async handler(args) {
      const op = String(args.op ?? "");
      const payload = (args.payload as Record<string, unknown>) ?? {};
      if (onCall !== undefined) {
        return onCall(op, payload);
      }
      if (op === "derive") {
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: BASE_REF } }),
        };
      }
      if (op === "revise") {
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: REVISED_REF } }),
        };
      }
      if (op === "validate") {
        // Real recordCandidateValidation returns status: "passed" | "failed".
        return {
          status: "completed",
          content: JSON.stringify({
            validation: { status: "passed", recorded: true },
          }),
        };
      }
      return { status: "completed", content: JSON.stringify({ ok: true }) };
    },
  };
}

async function waitForTerminal(
  subagent: ReturnType<typeof createSkillAuthorSubagent>,
  sessionId: string,
  jobId: string,
): Promise<SkillAuthorJobRecord> {
  const deadline = Date.now() + 2_500;
  while (Date.now() < deadline) {
    const found = subagent
      .readJobs(sessionId)
      .find((item) => item.jobId === jobId);
    if (found !== undefined && found.status !== "running") {
      return found;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for job ${jobId}`);
}

describe("createSkillAuthorSubagent", () => {
  it("runs derive + validate ('passed') asynchronously, serializes concurrent starts, and formats tail", async () => {
    const completed: SkillAuthorJobRecord[] = [];
    let releaseFirstCall!: () => void;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });

    const model = makeModel(async (_request, _signal, callIndex) => {
      if (callIndex === 1) {
        await firstCallGate;
        return {
          content: "",
          toolCalls: [
            { id: "c1", name: "capability__list", arguments: { query: "drop" } },
            {
              id: "c2",
              name: "resource__read",
              arguments: { documentId: "doc_drop", section: "inputContract" },
            },
          ],
          finishReason: "tool_calls",
        };
      }
      if (callIndex === 2) {
        return {
          content: "",
          toolCalls: [
            {
              id: "c3",
              name: "skill__manage",
              arguments: { op: "derive", payload: { definition: {} } },
            },
            {
              id: "c4",
              name: "skill__manage",
              arguments: { op: "validate", payload: { ref: BASE_REF } },
            },
          ],
          finishReason: "tool_calls",
        };
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "c5",
            name: "author__finish",
            arguments: {
              status: "completed",
              summary: "Derived and validated inventory.batch_drop.",
              inputHint: "{ items: string[] }",
              trialSuggestion: "Try one sample input.",
            },
          },
        ],
        finishReason: "tool_calls",
      };
    });

    let now = 10_000;
    const subagent = createSkillAuthorSubagent({
      model,
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      clock: () => {
        now += 100;
        return now;
      },
      generateId: () => "skauth_job_1",
      onJobCompleted: (job) => completed.push(job),
    });

    // Two concurrent starts must be serialized so only one worker spawns.
    const request = {
      mode: "derive",
      intent: "Batch drop a list of item names",
      targetSkills: ["inventory.drop"],
      desiredSkillId: "inventory.batch_drop",
    };
    const [first, second] = await Promise.all([
      subagent.tool.handler(request, CONTEXT),
      subagent.tool.handler(request, CONTEXT),
    ]);
    assert.equal(first.status, "completed");
    assert.equal(second.status, "completed");
    const firstBody = JSON.parse(first.content) as Record<string, unknown>;
    const secondBody = JSON.parse(second.content) as Record<string, unknown>;
    assert.equal(firstBody.status, "running");
    assert.equal(firstBody.jobId, "skauth_job_1");
    assert.equal(secondBody.status, "already_running");
    assert.equal(secondBody.jobId, "skauth_job_1");

    releaseFirstCall();
    const terminal = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      "skauth_job_1",
    );
    assert.equal(terminal.status, "completed");
    assert.deepEqual(terminal.candidateRef, BASE_REF);
    assert.equal(terminal.validationStatus, "passed");
    const expectedKey = `${BASE_REF.namespace}/${BASE_REF.skillId}@1.0.0#sha256:${"a".repeat(64)}`;
    assert.ok(terminal.trialSuggestion && terminal.trialSuggestion.includes(`skill__execute({ skill: "${expectedKey}", inputs:`));
    assert.match(terminal.trialSuggestion, /skill__execute\(.*skill__manage\(\{ op: "promote_after_trial", payload: \{ executionId \} \}\)/s);
    assert.ok(terminal.trialSuggestion.endsWith("Try one sample input."));
    assert.equal(completed.length, 1);

    const listRes = await subagent.tool.handler({ operation: "list" }, CONTEXT);
    assert.equal(listRes.status, "completed");
    const listed = JSON.parse(listRes.content) as { jobs: SkillAuthorJobRecord[] };
    assert.equal(listed.jobs.length, 1);

    const statusRes = await subagent.tool.handler(
      { operation: "status", jobId: "skauth_job_1" },
      CONTEXT,
    );
    assert.equal(statusRes.status, "completed");
    const statusBody = JSON.parse(statusRes.content) as {
      job: SkillAuthorJobRecord;
    };
    assert.equal(statusBody.job.candidateRef?.skillId, "inventory.batch_drop");

    const tail = formatSkillAuthorJobsTail(
      subagent.readJobs(CONTEXT.sessionId),
      now + 1_000,
    );
    assert.ok(tail !== undefined);
    assert.match(tail, /skauth_job_1/);
    assert.match(tail, /validation=passed/);
    for (const signal of [firstBody.message, secondBody.message, tail]) {
      assert.match(String(signal), /automatically notified on completion or failure/);
      assert.match(String(signal), /Do not poll skill__author\(operation:"status"\)/);
    }
    assert.equal(
      formatSkillAuthorJobsTail(
        subagent.readJobs(CONTEXT.sessionId),
        now + 30 * 60_000 + 1,
      ),
      undefined,
    );
    await subagent.dispose();
  });

  it("hands off the revised JS signature after a failed validation is corrected", async () => {
    const calls: string[] = [];
    const subagent = createSkillAuthorSubagent({
      modelName: "test", principalKey: "owner", capabilityProvider: makeCapabilityProvider(),
      model: makeModel(async (request, _signal, round) => {
        if (round === 2) assert.match(JSON.stringify(request.messages), /line 2/);
        const op = round === 1 ? "derive" : "revise";
        return { content: "", finishReason: "tool_calls", toolCalls: round < 3 ? [
          { id: op, name: "skill__manage", arguments: { op, payload: {} } },
          { id: `validate${round}`, name: "skill__manage", arguments: { op: "validate", payload: {} } },
        ] : [{ id: "finish", name: "author__finish", arguments: {
          status: "completed", summary: "Validated", inputHint: "fabricated", hasVerify: false,
          trialSuggestion: "Check the reported count. ".repeat(80),
        } }] };
      }),
      managementTool: makeManageTool((op) => {
        calls.push(op);
        const revised = calls.includes("revise");
        return { status: "completed", content: JSON.stringify(op === "validate" ? {
          status: revised ? "passed" : "failed", diagnostics: revised ? [] : ["line 2: invalid call input"],
        } : {
          outcome: { ref: revised ? REVISED_REF : BASE_REF }, format: "ludens.skill-js",
          hasVerify: revised, inputSignature: revised ? "count: number" : "n: number",
        }) };
      }),
      generateId: () => "js-revise",
    });
    await subagent.tool.handler({ mode: "derive", intent: "Count observed entries" }, CONTEXT);
    const job = await waitForTerminal(subagent, CONTEXT.sessionId, "js-revise");
    assert.deepEqual(calls, ["derive", "validate", "revise", "validate"]);
    assert.equal(job.status, "completed", job.errorMessage);
    assert.deepEqual(job.candidateRef, REVISED_REF);
    assert.equal(job.artifactFormat, "ludens.skill-js");
    assert.equal(job.hasVerify, true);
    assert.equal(job.inputHint, `${REVISED_REF.skillId}(count: number)`);
    const expectedKey = `${REVISED_REF.namespace}/${REVISED_REF.skillId}@1.0.1#sha256:${"b".repeat(64)}`;
    assert.ok(job.trialSuggestion && job.trialSuggestion.includes(`skill__execute({ skill: "${expectedKey}", inputs:`));
    assert.match(job.trialSuggestion, /skill__execute\(.*skill__manage\(\{ op: "promote_after_trial", payload: \{ executionId \} \}\)/s);
    assert.ok(job.trialSuggestion.length <= 800);
    await subagent.dispose();
  });

  it("keeps both trial calls intact when a validated candidate has a long identifier", async (t) => {
    const hash = `sha256:${"c".repeat(64)}`;
    for (const [label, size, fits] of [["literal fits", 598, true], ["literal exceeds suggestion", 825, false]] as const) {
      const skillId = "x".repeat(size);
      const ref = { namespace: "lab", skillId, version: "2", contentHash: hash };
      const subagent = createSkillAuthorSubagent({
        modelName: "test", principalKey: "owner", capabilityProvider: makeCapabilityProvider(),
        model: makeModel(async (_request, _signal, round) => round === 1
          ? { content: "", finishReason: "tool_calls", toolCalls: [
            { id: "derive", name: "skill__manage", arguments: { op: "derive" } },
            { id: "validate", name: "skill__manage", arguments: { op: "validate" } },
          ] }
          : { content: "Candidate validated.", finishReason: "stop" }),
        managementTool: makeManageTool(op => ({
          status: "completed", content: JSON.stringify(op === "derive" ? { ref } : { validation: { status: "passed", root: ref } }),
        })),
        generateId: () => "long-ref",
      });
      t.after(() => subagent.dispose());
      await subagent.tool.handler({ mode: "derive", intent: "Count entries" }, CONTEXT);
      const job = await waitForTerminal(subagent, CONTEXT.sessionId, "long-ref");
      assert.equal(job.status, "completed", label);
      assert.deepEqual(job.candidateRef, ref, label);
      const hint = job.trialSuggestion ?? "";
      const skill = fits ? `"lab/${skillId}@2#${hash}"` : "candidateRef";
      assert.ok(hint.includes(`skill__execute({ skill: ${skill}, inputs:`), label);
      assert.ok(hint.includes('skill__manage({ op: "promote_after_trial", payload: { executionId } })'), label);
      assert.ok(hint.length <= 800, label);
    }
  });

  it("clears stale validationStatus after revise and rejects unvalidated author__finish completed claims", async () => {
    const model = makeModel(async (_request, _signal, callIndex) => {
      if (callIndex === 1) {
        return {
          content: "",
          toolCalls: [
            {
              id: "c1",
              name: "skill__manage",
              arguments: { op: "derive", payload: {} },
            },
            {
              id: "c2",
              name: "skill__manage",
              arguments: { op: "validate", payload: { ref: BASE_REF } },
            },
            {
              id: "c3",
              name: "skill__manage",
              arguments: { op: "revise", payload: { ref: BASE_REF } },
            },
          ],
          finishReason: "tool_calls",
        };
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "c4",
            name: "author__finish",
            arguments: {
              status: "completed",
              summary: "Claiming completed without re-validating revised ref.",
            },
          },
        ],
        finishReason: "tool_calls",
      };
    });

    const subagent = createSkillAuthorSubagent({
      model,
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      generateId: () => "skauth_stale_val",
    });

    await subagent.tool.handler(
      { mode: "revise", intent: "Revise without re-validating" },
      CONTEXT,
    );
    const terminal = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      "skauth_stale_val",
    );
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.errorCode, "validation_required");
    assert.deepEqual(terminal.candidateRef, REVISED_REF);
    assert.equal(terminal.validationStatus, undefined);
    assert.equal(terminal.trialSuggestion, undefined);
    await subagent.dispose();
  });

  it("blocks all forbidden skill__manage ops and unknown tools fail-closed, and reconciles disconnected jobs", async () => {
    const forbiddenOps = [
      "promote_after_trial",
      "publish",
      "record_trial",
      "record_usage",
      "deprecate",
      "disable",
      "revoke",
    ];
    const observedToolResults: string[] = [];
    const executedOps: string[] = [];
    const model = makeModel(async (request, _signal, callIndex) => {
      if (callIndex === 1) {
        return {
          content: "",
          toolCalls: [
            ...forbiddenOps.map((op, index) => ({
              id: `f_${index}`,
              name: "skill__manage",
              arguments: { op, payload: { ref: BASE_REF } },
            })),
            { id: "u_1", name: "skill__execute", arguments: {} },
          ],
          finishReason: "tool_calls",
        };
      }
      for (const message of request.messages) {
        if (message.role === "tool") {
          observedToolResults.push(String(message.content));
        }
      }
      return {
        content: "",
        toolCalls: [
          {
            id: "done",
            name: "author__finish",
            arguments: {
              status: "cannot_complete",
              summary: "Blocked by permissions.",
              limitations: "Publishing requires permissions unavailable to the author.",
            },
          },
        ],
        finishReason: "tool_calls",
      };
    });

    const store = createMemorySkillAuthorJobStore();
    await store.save("session-key-1", [
      {
        jobId: "skauth_orphaned",
        sessionId: "ses_old",
        mode: "derive",
        intent: "Old interrupted job",
        targetSkills: [],
        status: "running",
        stage: "authoring",
        createdAt: 1_000,
        updatedAt: 1_000,
        modelCalls: 1,
        toolCalls: 1,
      },
    ]);

    let jobCount = 0;
    const subagent = createSkillAuthorSubagent({
      model,
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool((op) => {
        executedOps.push(op);
        return { status: "completed", content: "{}" };
      }),
      principalKey: "agent-1",
      store,
      storeScopeKey: "session-key-1",
      generateId: () => `skauth_perm_${++jobCount}`,
    });

    const reconciled = await subagent.reconcileDisconnected(CONTEXT.sessionId);
    assert.equal(reconciled[0]?.status, "disconnected");

    await subagent.tool.handler(
      { mode: "derive", intent: "Test permission denials" },
      CONTEXT,
    );
    const terminal = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      "skauth_perm_1",
    );
    assert.equal(terminal.status, "failed");
    assert.equal(terminal.errorCode, "cannot_complete");
    assert.deepEqual(executedOps, []);
    assert.equal(observedToolResults.length, forbiddenOps.length + 1);
    assert.ok(
      observedToolResults
        .slice(0, forbiddenOps.length)
        .every((text) => text.includes("permission_denied")),
    );
    assert.ok(observedToolResults[forbiddenOps.length]?.includes("unknown_tool"));
    const tail = formatSkillAuthorJobsTail([terminal], terminal.updatedAt) ?? "";
    assert.match(tail, /stage=finished.*errorCode=cannot_complete.*errorMessage=Publishing requires permissions unavailable to the author\./);
    const retry = await subagent.tool.handler(
      { mode: "derive", intent: "Test permission denials" },
      CONTEXT,
    );
    assert.equal(retry.status, "completed");
    const retryBody = JSON.parse(retry.content);
    assert.equal(retryBody.status, "running");
    assert.deepEqual(retryBody.previousFailure, {
      jobId: "skauth_perm_1",
      stage: "finished",
      errorCode: "cannot_complete",
      errorMessage: "Publishing requires permissions unavailable to the author.",
    });
    await subagent.dispose();
  });

  it("handles retire_review, timeout, budget exhaustion, cancel, dispose, and input validation errors", async () => {
    // 1. Input validation table
    const idleSubagent = createSkillAuthorSubagent({
      model: makeModel(async () => ({ content: "ok", finishReason: "stop" })),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
    });
    const invalidCases: Array<{
      readonly label: string;
      readonly args: Record<string, unknown>;
      readonly code: string;
    }> = [
      { label: "bad operation", args: { operation: "bogus" }, code: "invalid_input" },
      { label: "missing mode", args: { intent: "x" }, code: "invalid_input" },
      { label: "empty intent", args: { mode: "derive", intent: "  " }, code: "invalid_input" },
      {
        label: "bad targetSkills",
        args: { mode: "derive", intent: "x", targetSkills: [""] },
        code: "invalid_input",
      },
      { label: "status empty", args: { operation: "status" }, code: "not_found" },
      { label: "cancel empty", args: { operation: "cancel" }, code: "not_found" },
    ];
    for (const tc of invalidCases) {
      const res = await idleSubagent.tool.handler(tc.args, CONTEXT);
      assert.equal(res.status, "failed", tc.label);
      assert.ok(res.content.includes(tc.code), `${tc.label}: ${res.content}`);
    }
    await idleSubagent.dispose();
    const afterDispose = await idleSubagent.tool.handler(
      { operation: "list" },
      CONTEXT,
    );
    assert.equal(afterDispose.status, "failed");
    assert.ok(afterDispose.content.includes("unavailable"));

    // 2. retire_review succeeds without candidateRef
    const retireSubagent = createSkillAuthorSubagent({
      model: makeModel(async () => ({
        content: "",
        toolCalls: [
          {
            id: "r1",
            name: "author__finish",
            arguments: { status: "completed", summary: "Safe to deprecate v1." },
          },
        ],
        finishReason: "tool_calls",
      })),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      generateId: () => "skauth_retire",
    });
    await retireSubagent.tool.handler(
      { mode: "retire_review", intent: "Check retirement of v1" },
      CONTEXT,
    );
    const retireDone = await waitForTerminal(
      retireSubagent,
      CONTEXT.sessionId,
      "skauth_retire",
    );
    assert.equal(retireDone.status, "completed");
    assert.equal(retireDone.trialSuggestion, undefined);
    await retireSubagent.dispose();

    // 3. Budget exhaustion (maxModelCalls & maxToolCalls) + incomplete_handoff
    const budgetSubagent = createSkillAuthorSubagent({
      model: makeModel(async (_req, _sig, idx) => ({
        content: "",
        toolCalls: [
          { id: `b_${idx}`, name: "capability__list", arguments: {} },
          { id: `b2_${idx}`, name: "capability__list", arguments: {} },
        ],
        finishReason: "tool_calls",
      })),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      limits: { maxModelCalls: 1, maxToolCalls: 1 },
      generateId: () => "skauth_budget",
    });
    await budgetSubagent.tool.handler(
      { mode: "derive", intent: "Exhaust budget" },
      CONTEXT,
    );
    const budgetDone = await waitForTerminal(
      budgetSubagent,
      CONTEXT.sessionId,
      "skauth_budget",
    );
    assert.equal(budgetDone.status, "failed");
    assert.equal(budgetDone.errorCode, "budget_exceeded");
    await budgetSubagent.dispose();

    // 4. Timeout (`maxDurationMs`)
    const timeoutSubagent = createSkillAuthorSubagent({
      model: makeModel(
        (_req, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      ),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      limits: { maxDurationMs: 1_000 },
      generateId: () => "skauth_timeout",
    });
    await timeoutSubagent.tool.handler(
      { mode: "derive", intent: "Trigger timeout" },
      CONTEXT,
    );
    const timeoutDone = await waitForTerminal(
      timeoutSubagent,
      CONTEXT.sessionId,
      "skauth_timeout",
    );
    assert.equal(timeoutDone.status, "failed");
    assert.equal(timeoutDone.errorCode, "timeout");
    await timeoutSubagent.dispose();

    // 5. Explicit cancel + invalid_state cancel on finished job
    const cancelSubagent = createSkillAuthorSubagent({
      model: makeModel(
        (_req, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      ),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      generateId: () => "skauth_cancel",
    });
    await cancelSubagent.tool.handler(
      { mode: "merge", intent: "Long merge" },
      CONTEXT,
    );
    const cancelRes = await cancelSubagent.tool.handler(
      { operation: "cancel", jobId: "skauth_cancel" },
      CONTEXT,
    );
    assert.equal(cancelRes.status, "completed");
    const cancelDone = await waitForTerminal(
      cancelSubagent,
      CONTEXT.sessionId,
      "skauth_cancel",
    );
    assert.equal(cancelDone.status, "cancelled");
    const cancelAgain = await cancelSubagent.tool.handler(
      { operation: "cancel", jobId: "skauth_cancel" },
      CONTEXT,
    );
    assert.equal(cancelAgain.status, "failed");
    assert.ok(cancelAgain.content.includes("invalid_state"));
    await cancelSubagent.dispose();
  });

  it("uses relaxed authoring defaults and recovers from finishReason='length' truncation up to 2 retries", async () => {
    // 1. Truncated turn recovers on retry, preserves >6000-char tool output, and uses 12288 maxOutputTokens.
    const seenMaxOutputTokens: number[] = [];
    let largeResultDelivered = false;
    const largePayload = JSON.stringify({
      artifact: "x".repeat(9_500),
      outcome: { ref: BASE_REF },
    });
    const recoverModel = makeModel(async (request, _signal, callIndex) => {
      if (request.maxOutputTokens !== undefined) {
        seenMaxOutputTokens.push(request.maxOutputTokens);
      }
      if (callIndex === 1) {
        return {
          content: "partial truncated output...",
          finishReason: "length",
        };
      }
      if (callIndex === 2) {
        return {
          content: "",
          toolCalls: [
            { id: "d1", name: "skill__manage", arguments: { op: "derive", payload: {} } },
            { id: "v1", name: "skill__manage", arguments: { op: "validate", payload: { ref: BASE_REF } } },
          ],
          finishReason: "tool_calls",
        };
      }
      largeResultDelivered = request.messages.some(
        (m) => m.role === "tool" && String(m.content).length > 8_000,
      );
      return {
        content: "",
        toolCalls: [
          {
            id: "f1",
            name: "author__finish",
            arguments: {
              status: "completed",
              summary: "Recovered after length truncation.",
              inputHint: "i".repeat(800),
            },
          },
        ],
        finishReason: "tool_calls",
      };
    });

    const subagent = createSkillAuthorSubagent({
      model: recoverModel,
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool((op) =>
        op === "derive"
          ? { status: "completed", content: largePayload }
          : {
              status: "completed",
              content: JSON.stringify({ validation: { status: "passed" } }),
            },
      ),
      principalKey: "agent-1",
      generateId: () => "skauth_len_ok",
    });

    // 17 targetSkills rejected, 16 accepted
    const tooMany = await subagent.tool.handler(
      {
        mode: "merge",
        intent: "Merge many skills",
        targetSkills: Array.from({ length: 17 }, (_, i) => `s.${i}`),
      },
      CONTEXT,
    );
    assert.equal(tooMany.status, "failed");
    assert.ok(tooMany.content.includes("invalid_input"));

    const started = await subagent.tool.handler(
      {
        mode: "merge",
        intent: "a".repeat(3_500),
        targetSkills: Array.from({ length: 16 }, (_, i) => `s.${i}`),
      },
      CONTEXT,
    );
    assert.equal(started.status, "completed");
    const done = await waitForTerminal(subagent, CONTEXT.sessionId, "skauth_len_ok");
    assert.equal(done.status, "completed");
    assert.equal(done.modelCalls, 3);
    assert.equal(done.intent.length, 3_500);
    assert.equal(done.inputHint?.length, 800);
    assert.equal(seenMaxOutputTokens[0], 12_288);
    assert.equal(largeResultDelivered, true);
    await subagent.dispose();

    // 2. Repeated length truncation past MAX_LENGTH_RECOVERY_RETRIES fails with output_truncated.
    const truncSubagent = createSkillAuthorSubagent({
      model: makeModel(async () => ({
        content: "cut off...",
        finishReason: "length",
      })),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      generateId: () => "skauth_len_fail",
    });
    await truncSubagent.tool.handler(
      { mode: "derive", intent: "Repeatedly truncated" },
      CONTEXT,
    );
    const failed = await waitForTerminal(
      truncSubagent,
      CONTEXT.sessionId,
      "skauth_len_fail",
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "output_truncated");
    assert.equal(failed.modelCalls, 3); // 1 initial + 2 recovery retries
    await truncSubagent.dispose();
  });

  for (const [label, response] of [
    ["empty", { content: "" }],
    ["whitespace-only", { content: " \n" }],
    ["omitted", {}],
  ] as const) {
    it(`recovers a reasoning-only length truncation with ${label} assistant content`, async (t) => {
      const subagent = createSkillAuthorSubagent({
        model: makeModel(async (request, _signal, round) => {
          validateModelRequest(request);
          if (round === 1) {
            return {
              ...response,
              reasoningContent: "Drafting the candidate.",
              toolCalls: [],
              finishReason: "length",
            };
          }
          assert.deepEqual(request.messages.map(message => message.role), ["system", "user"]);
          return {
            content: "",
            finishReason: "tool_calls",
            toolCalls: [
              { id: "derive", name: "skill__manage", arguments: { op: "derive", payload: {} } },
              { id: "validate", name: "skill__manage", arguments: { op: "validate", payload: { ref: BASE_REF } } },
              { id: "finish", name: "author__finish", arguments: { status: "completed", summary: "Validated the candidate." } },
            ],
          };
        }),
        modelName: "test-model",
        capabilityProvider: makeCapabilityProvider(),
        managementTool: makeManageTool(),
        principalKey: "agent-1",
        limits: { maxModelCalls: 2 },
        generateId: () => "skauth_reasoning",
      });
      t.after(() => subagent.dispose());
      await subagent.tool.handler({ mode: "derive", intent: "Derive a candidate" }, CONTEXT);
      const job = await waitForTerminal(subagent, CONTEXT.sessionId, "skauth_reasoning");
      assert.equal(job.status, "completed", job.errorMessage);
      assert.equal(job.modelCalls, 2);
      assert.deepEqual(job.candidateRef, BASE_REF);
      assert.equal(job.validationStatus, "passed");
    });
  }

  for (const [finishReason, errorCode, modelCalls] of [
    ["stop", "incomplete_handoff", 1],
    ["length", "output_truncated", 3],
  ] as const) {
    it(`reports a clean handoff summary for an empty terminal ${finishReason} response`, async (t) => {
      const jobId = `skauth_empty_${finishReason}`;
      const subagent = createSkillAuthorSubagent({
        model: makeModel(async (request) => {
          validateModelRequest(request);
          return { content: "", toolCalls: [], finishReason };
        }),
        modelName: "test-model",
        capabilityProvider: makeCapabilityProvider(),
        managementTool: makeManageTool(),
        principalKey: "agent-1",
        generateId: () => jobId,
      });
      t.after(() => subagent.dispose());
      await subagent.tool.handler({ mode: "derive", intent: "Derive a candidate" }, CONTEXT);
      const job = await waitForTerminal(subagent, CONTEXT.sessionId, jobId);
      assert.equal(job.status, "failed");
      assert.equal(job.errorCode, errorCode, job.errorMessage);
      assert.equal(job.modelCalls, modelCalls);
      assert.equal(job.summary, "Skill authoring worker stopped without calling author__finish.");
    });
  }

  for (const [label, reasoning, expected] of [
    ["enabled without effort", { enabled: true }, { enabled: true, effort: "low" }],
    ["explicit low", { enabled: true, effort: "low" }, { enabled: true, effort: "low" }],
    ["explicit medium", { enabled: true, effort: "medium" }, { enabled: true, effort: "medium" }],
    ["explicit high", { enabled: true, effort: "high" }, { enabled: true, effort: "high" }],
    ["disabled", { enabled: false }, { enabled: false }],
    ["unspecified", undefined, undefined],
  ] as const) {
    it(`sends the expected authoring model reasoning for ${label}`, async () => {
      const seenReasoning: Array<ModelRequest["reasoning"]> = [];
      const subagent = createSkillAuthorSubagent({
        model: makeModel(async (req) => {
          seenReasoning.push(req.reasoning);
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_fin",
                name: "author__finish",
                arguments: { status: "completed", summary: "done" },
              },
            ],
            finishReason: "tool_calls",
          };
        }),
        modelName: "test-model",
        ...(reasoning === undefined ? {} : { reasoning }),
        capabilityProvider: makeCapabilityProvider(),
        managementTool: makeManageTool(),
        principalKey: "agent-1",
        generateId: () => "skauth_reasoning",
      });

      await subagent.tool.handler(
        { mode: "retire_review", intent: "Review candidate" },
        CONTEXT,
      );
      const done = await waitForTerminal(
        subagent,
        CONTEXT.sessionId,
        "skauth_reasoning",
      );
      assert.equal(done.status, "completed");
      assert.deepEqual(seenReasoning, [expected]);
      await subagent.dispose();
    });
  }

  it("reports invalid_arguments on malformed tool JSON, surfaces allowedNamespaces, and nudges author__finish on the final model turn", async () => {
    const turns: ModelRequest["messages"][] = [];
    const subagent = createSkillAuthorSubagent({
      model: makeModel(async (req, _sig, callIndex) => {
        turns.push([...req.messages]);
        if (callIndex === 1) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_bad_json",
                name: "skill__manage",
                arguments: {},
                rawArguments: '{"op": "derive", "payload": {}} extra',
                argumentsError: "Unexpected non-whitespace character after JSON",
              },
              { id: "tc_wrapped", name: "skill__manage", arguments: { arguments: '{"op":"derive"}' } },
              { id: "tc_no_op", name: "skill__manage", arguments: { payload: {} } },
              { id: "tc_incomplete_finish", name: "author__finish", arguments: { status: "completed" } },
            ],
            finishReason: "length",
          };
        }
        if (callIndex === 2) {
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_derive",
                name: "skill__manage",
                arguments: { op: "derive", payload: {} },
              },
              {
                id: "tc_val",
                name: "skill__manage",
                arguments: { op: "validate", payload: { ref: BASE_REF } },
              },
              {
                id: "tc_wrapped_finish",
                name: "author__finish",
                arguments: { arguments: '{"status":"completed","summary":"wrapped"}' },
              },
            ],
            finishReason: "tool_calls",
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "tc_fin",
              name: "author__finish",
              arguments: {
                status: "completed",
                summary: "Recovered from JSON error and finished on budget notice.",
              },
            },
          ],
          finishReason: "tool_calls",
        };
      }),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool((op) =>
        op === "derive"
          ? {
              status: "completed",
              content: JSON.stringify({ outcome: { ref: BASE_REF } }),
            }
          : {
              status: "completed",
              content: JSON.stringify({ validation: { status: "passed" } }),
            },
      ),
      principalKey: "agent-1",
      allowedNamespaces: ["minecraft.java"],
      limits: { maxModelCalls: 3 },
      generateId: () => "skauth_json_recover",
    });

    await subagent.tool.handler(
      { mode: "derive", intent: "Recover from malformed JSON" },
      CONTEXT,
    );
    const done = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      "skauth_json_recover",
    );
    assert.equal(done.status, "completed", done.errorMessage);
    const [initial, retryTurn, finalTurn] = turns;
    const systemPrompt = initial.find((message) => message.role === "system")?.content ?? "";
    assert.match(systemPrompt, /Authorized Skill namespaces for this session: minecraft\.java/);
    for (const [rule, pattern] of [
      ["missing state getter", /no read-only Base Skill[^\n]*typed caller inputs[^\n]*inputContract/],
      ["recoverable authoring errors", /If `derive` or `revise` fails with a JSON, syntax, schema, or limit error[^\n]*retry immediately[^\n]*budget/],
      ["optional integer JS limits", /`js\.limits` fields are optional integers/],
      ["caller-optional controls", /preserve caller-relevant optional controls from target base skills.*concise Schema-1 fields.*pass them through/i],
      ["call and duration limits", /maxCalls 1\.\.64\b.*maxDurationMs 100\.\.180000\b/],
      ["per-call sleep limit", /maxSleepMsPerCall 1\.\.10000 \(default 5000\)/],
      ["total and verification sleep limits", /maxTotalSleepMs 1\.\.60000 \(default 30000\).*`verify`.*10000 ms total/],
      ["immutable base skills", /`kind: "base"`.*adapter-backed.*immutable/],
      ["derived wrappers", /`revise` a matching open derived wrapper or `derive` a workflow composing multiple capabilities with a new `skillId`/],
      ["inspection budget", /<= 450 tokens.*inspection.*validation.*finish/i],
      ["authoring budget", /<= 900 tokens.*derive.*revise/i],
      ["redundant reasoning", /skip.*contract summaries.*context.*line-by-line dry-runs/i],
      ["compact JS payload", /Keep `ludens\.skill-js` `code` and `verify` compact.*< 80 lines.*`maxOutputTokens`/],
      ["validation round trip", /When `derive` or `revise` returns a candidate `ref`[^\n]*op: 'validate', payload: \{ ref \}[^\n]*before calling `author__finish`/],
    ] as const) {
      assert.match(systemPrompt, pattern, rule);
    }
    const retry = retryTurn.at(-1);
    assert.equal(retry?.role, "tool");
    assert.equal(retry.toolCallId, "tc_incomplete_finish");
    assert.match(retry.content ?? "", /\n\nThe output token limit was reached\..*reasoning target for this step.*compact code/i);
    const seenToolErrors = retryTurn.filter((m) => m.role === "tool").map((m) => m.content ?? "");
    assert.match(seenToolErrors[0] ?? "", /"error":"invalid_arguments"/);
    assert.doesNotMatch(seenToolErrors[0] ?? "", /permission_denied/);
    assert.match(seenToolErrors[0] ?? "", /Unexpected non-whitespace character after JSON/);
    for (const error of seenToolErrors.slice(1, 3)) {
      assert.match(error, /invalid_input/);
      assert.match(error, /top-level.*op.*arguments/i);
    }
    assert.match(seenToolErrors[3], /invalid_input.*Missing required author__finish argument: summary/);
    assert.equal(finalTurn.slice(2).some((message) => message.role === "user"), false);
    const budget = finalTurn.at(-1);
    assert.equal(budget?.role, "tool");
    assert.equal(budget.toolCallId, "tc_wrapped_finish");
    assert.match(
      budget.content ?? "",
      /\n\nBudget notice: 1 model call remaining.*minecraft\/inventory\.batch_drop@1\.0\.0/,
    );
    await subagent.dispose();
  });

  it("preserves the DeepSeek request prefix when a tool result carries both retry and final budget notices", async (t) => {
    const turns: ReturnType<typeof toOpenAiChatRequest>["messages"][] = [];
    const subagent = createSkillAuthorSubagent({
      model: makeModel(async (request, _signal, round) => {
        validateModelRequest(request);
        turns.push(toOpenAiChatRequest(request, undefined, "deepseek").messages);
        if (round === 1) {
          return {
            reasoningContent: "Inspect the available skills.",
            toolCalls: [{ id: "list", name: "capability__list", arguments: {} }],
            finishReason: "tool_calls",
          };
        }
        if (round === 2) {
          return {
            reasoningContent: "Report the missing candidate.",
            toolCalls: [{ id: "partial", name: "author__finish", arguments: { status: "cannot_complete" } }],
            finishReason: "length",
          };
        }
        return {
          toolCalls: [{
            id: "finish",
            name: "author__finish",
            arguments: { status: "cannot_complete", summary: "No validated candidate." },
          }],
          finishReason: "tool_calls",
        };
      }),
      modelName: "test-model",
      reasoning: { enabled: true },
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      limits: { maxModelCalls: 3 },
      generateId: () => "skauth_cache",
    });
    t.after(() => subagent.dispose());
    await subagent.tool.handler({ mode: "derive", intent: "Inspect available skills" }, CONTEXT);
    const job = await waitForTerminal(subagent, CONTEXT.sessionId, "skauth_cache");
    assert.equal(job.errorCode, "cannot_complete", job.errorMessage);

    const [, previous, final] = turns;
    assert.deepEqual(final.filter((m) => m.role === "assistant").map((m) => m.reasoning_content), [
      "Inspect the available skills.",
      "Report the missing candidate.",
    ]);
    assert.deepEqual(final.slice(0, previous.length), previous);
    assert.deepEqual(final.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "tool"]);
    const last = final.at(-1);
    assert.equal(last?.role, "tool");
    assert.equal(last.tool_call_id, "partial");
    const [result, ...notices] = last.content.split("\n\n");
    assert.match(result, /Missing required author__finish argument: summary/);
    assert.deepEqual(notices, [
      "The output token limit was reached. Use the reasoning target for this step and emit compact code in a complete tool call. Retry only the incomplete call.",
      "Budget notice: 1 model call remaining. Call author__finish now (status: 'completed' only if you have a validated candidate, otherwise 'cannot_complete' with factual blockers).",
    ]);
  });

  it("injects open candidate summaries into prompt, enriches authoritative signature on completion, and degrades safely on lookup failure", async () => {
    const seenUserPrompts: string[] = [];
    const subagent = createSkillAuthorSubagent({
      model: makeModel(async (req, _signal, callIndex) => {
        if (callIndex === 1) {
          const usr = req.messages.find((m) => m.role === "user");
          seenUserPrompts.push(String(usr?.content ?? ""));
          return {
            content: "",
            toolCalls: [
              {
                id: "tc_d",
                name: "skill__manage",
                arguments: { op: "derive", payload: {} },
              },
              {
                id: "tc_v",
                name: "skill__manage",
                arguments: { op: "validate", payload: { ref: BASE_REF } },
              },
            ],
            finishReason: "tool_calls",
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "tc_f",
              name: "author__finish",
              arguments: {
                status: "completed",
                summary: "Validated concise candidate.",
              },
            },
          ],
          finishReason: "tool_calls",
        };
      }),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool((op) =>
        op === "derive"
          ? {
              status: "completed",
              content: JSON.stringify({ outcome: { ref: BASE_REF } }),
            }
          : {
              status: "completed",
              content: JSON.stringify({ validation: { status: "passed" } }),
            },
      ),
      principalKey: "agent-1",
      listOpenCandidates: async () => [
        {
          ref: {
            namespace: "minecraft.java",
            skillId: "move.water_escape",
            version: "1.0.2",
            contentHash: "sha256:" + "b".repeat(64),
          },
          candidateRevision: 3,
          description: "Escape flooded shaft.",
          signature: "target: {x: int, y: int, z: int}",
          validationStatus: "passed",
        },
      ],
      readCandidateSignature: async () => "items: array<string>, count?: int",
      generateId: () => "skauth_cand_ctx",
    });

    await subagent.tool.handler(
      { mode: "derive", intent: "Improve water escape" },
      CONTEXT,
    );
    const done = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      "skauth_cand_ctx",
    );
    assert.equal(done.status, "completed");
    assert.match(
      seenUserPrompts[0] ?? "",
      /Existing open derived candidates.*move\.water_escape@1\.0\.2 \(rev 3, validation=passed, inputs: target: \{x: int, y: int, z: int\}\)/s,
    );
    assert.equal(
      done.inputHint,
      "inventory.batch_drop(items: array<string>, count?: int)",
    );
    const tail = formatSkillAuthorJobsTail([done], done.updatedAt + 1_000);
    assert.ok(tail !== undefined);
    assert.match(
      tail,
      /inputs: inventory\.batch_drop\(items: array<string>, count\?: int\)/,
    );
    await subagent.dispose();

    // Lookup errors from listOpenCandidates / readCandidateSignature never crash authoring.
    const resilient = createSkillAuthorSubagent({
      model: makeModel(async (_req, _signal, callIndex) => {
        if (callIndex === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "d1", name: "skill__manage", arguments: { op: "derive", payload: {} } },
              { id: "v1", name: "skill__manage", arguments: { op: "validate", payload: { ref: BASE_REF } } },
            ],
            finishReason: "tool_calls",
          };
        }
        return {
          content: "",
          toolCalls: [
            {
              id: "f1",
              name: "author__finish",
              arguments: { status: "completed", summary: "ok", inputHint: "manual hint" },
            },
          ],
          finishReason: "tool_calls",
        };
      }),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool((op) =>
        op === "derive"
          ? { status: "completed", content: JSON.stringify({ outcome: { ref: BASE_REF } }) }
          : { status: "completed", content: JSON.stringify({ validation: { status: "passed" } }) },
      ),
      principalKey: "agent-1",
      listOpenCandidates: async () => {
        throw new Error("discovery unavailable");
      },
      readCandidateSignature: async () => {
        throw new Error("signature unavailable");
      },
      generateId: () => "skauth_resilient",
    });
    await resilient.tool.handler({ mode: "derive", intent: "Resilient test" }, CONTEXT);
    const resDone = await waitForTerminal(resilient, CONTEXT.sessionId, "skauth_resilient");
    assert.equal(resDone.status, "completed");
    assert.equal(resDone.inputHint, "manual hint");
    await resilient.dispose();

    // Verify inputHint merge vs already-includes-signature branches.
    for (const tc of [
      {
        id: "skauth_merge_hint",
        modelHint: "pass array of item names",
        expected: "inventory.batch_drop(items: array<string>) | pass array of item names",
      },
      {
        id: "skauth_dedup_hint",
        modelHint: "Call with items: array<string>",
        expected: "Call with items: array<string>",
      },
    ]) {
      const sub = createSkillAuthorSubagent({
        model: makeModel(async (_req, _signal, callIndex) => {
          if (callIndex === 1) {
            return {
              content: "",
              toolCalls: [
                { id: "d1", name: "skill__manage", arguments: { op: "derive", payload: {} } },
                { id: "v1", name: "skill__manage", arguments: { op: "validate", payload: { ref: BASE_REF } } },
              ],
              finishReason: "tool_calls",
            };
          }
          return {
            content: "",
            toolCalls: [
              {
                id: "f1",
                name: "author__finish",
                arguments: { status: "completed", summary: "ok", inputHint: tc.modelHint },
              },
            ],
            finishReason: "tool_calls",
          };
        }),
        modelName: "test-model",
        capabilityProvider: makeCapabilityProvider(),
        managementTool: makeManageTool((op) =>
          op === "derive"
            ? { status: "completed", content: JSON.stringify({ outcome: { ref: BASE_REF } }) }
            : { status: "completed", content: JSON.stringify({ validation: { status: "passed" } }) },
        ),
        principalKey: "agent-1",
        readCandidateSignature: async () => "items: array<string>",
        generateId: () => tc.id,
      });
      await sub.tool.handler({ mode: "derive", intent: tc.id }, CONTEXT);
      const finished = await waitForTerminal(sub, CONTEXT.sessionId, tc.id);
      assert.equal(finished.status, "completed", tc.id);
      assert.equal(finished.inputHint, tc.expected, tc.id);
      await sub.dispose();
    }
  });

  it("projects capability__list pages into compact valid JSON with pagination, overflow shrinking, and search fallback", async () => {
    interface ListCase {
      readonly label: string;
      readonly provider: CapabilityProvider;
      readonly verify: (raw: string, parsed: Record<string, unknown>) => void;
    }

    const baseProvider = makeCapabilityProvider();
    const cases: readonly ListCase[] = [
      {
        label: "50-item full catalog (hasMore: false)",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: Array.from({ length: 50 }, (_, index) => {
                const suffix = String(index).padStart(2, "0");
                if (index === 0) {
                  return {
                    id: `skill:hash_${suffix}`,
                    ownerId: "skills",
                    providerId: "skills",
                    name: `cat.skill_${suffix}`,
                    kind: "skill" as const,
                    description: `Long description ${"d".repeat(200)}`,
                    signature: `cat.skill_${suffix}(${"param: string, ".repeat(20)})`,
                    availability: "available" as const,
                    version: "1.0.0",
                    skillRef: BASE_REF,
                    documentRef: {
                      providerId: "skills",
                      documentId: `doc_skill_${suffix}`,
                    },
                    usage: { type: "tool" as const, executionToolName: "skill__execute" },
                    availabilityReason: "redundant availability explanation",
                  };
                }
                if (index === 1) {
                  return {
                    id: `skill:hash_${suffix}`,
                    ownerId: "skills",
                    providerId: "skills",
                    name: `cat.skill_${suffix}`,
                    kind: "skill" as const,
                    description: "   ",
                    signature: "",
                    availability: "available" as const,
                    usage: { type: "tool" as const, executionToolName: "skill__execute" },
                  };
                }
                return {
                  id: `skill:hash_${suffix}`,
                  ownerId: "skills",
                  providerId: "skills",
                  name: `cat.skill_${suffix}`,
                  kind: "skill" as const,
                  description: `Perform action ${suffix} reliably`,
                  signature: `cat.skill_${suffix}(target: string, count?: int)`,
                  availability: "available" as const,
                  skillRef: BASE_REF,
                  documentRef: {
                    providerId: "skills",
                    documentId: `doc_skill_${suffix}`,
                  },
                  usage: { type: "tool" as const, executionToolName: "skill__execute" },
                };
              }),
              truncated: false,
            };
          },
        },
        verify(raw, parsed) {
          assert.ok(
            raw.length < 16_000,
            `expected 50-item compact list < 16000 chars, got ${raw.length}`,
          );
          assert.equal(parsed.totalReturned, 50);
          assert.equal(parsed.hasMore, false);
          assert.equal(parsed.nextCursor, undefined);
          assert.equal(parsed.truncated, undefined);
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.equal(items.length, 50);
          const first = items[0]!;
          assert.equal(first.name, "cat.skill_00");
          assert.equal(first.documentId, "doc_skill_00");
          assert.equal(first.kind, "skill");
          assert.equal(typeof first.description, "string");
          assert.ok((first.description as string).length <= 120);
          assert.ok((first.description as string).endsWith("..."));
          assert.equal(typeof first.signature, "string");
          assert.ok((first.signature as string).length <= 160);
          assert.ok((first.signature as string).endsWith("..."));
          assert.equal("id" in first, false);
          assert.equal("ownerId" in first, false);
          assert.equal("providerId" in first, false);
          assert.equal("skillRef" in first, false);
          assert.equal("usage" in first, false);
          const second = items[1]!;
          assert.equal(second.name, "cat.skill_01");
          assert.equal("documentId" in second, false);
          assert.equal("description" in second, false);
          assert.equal("signature" in second, false);
        },
      },
      {
        label: "paginated list preserves hasMore and nextCursor",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: [
                {
                  id: "skill:p1",
                  ownerId: "skills",
                  name: "move.step",
                  kind: "skill" as const,
                  description: "Move one block",
                  documentRef: { providerId: "skills", documentId: "doc_move_step" },
                  availability: "available" as const,
                  usage: { type: "tool" as const, executionToolName: "skill__execute" },
                },
                {
                  id: "skill:p2",
                  ownerId: "skills",
                  name: "move.jump",
                  kind: "skill" as const,
                  description: "Jump once",
                  documentRef: { providerId: "skills", documentId: "doc_move_jump" },
                  availability: "available" as const,
                  usage: { type: "tool" as const, executionToolName: "skill__execute" },
                },
              ],
              nextCursor: "cur_page_2",
              truncated: true,
            };
          },
        },
        verify(_raw, parsed) {
          assert.equal(parsed.totalReturned, 2);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.nextCursor, "cur_page_2");
          assert.equal(parsed.truncated, undefined);
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.equal(items[0]?.documentId, "doc_move_step");
        },
      },
      {
        label: "oversized list cleanly shrinks items to valid JSON with truncated: true and hasMore: true",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: Array.from({ length: 50 }, (_, index) => ({
                id: `skill:big_${index}`,
                ownerId: "skills",
                name: `big.skill_${String(index).padStart(2, "0")}`,
                kind: "skill" as const,
                description: "d".repeat(200),
                signature: "s".repeat(240),
                documentRef: {
                  providerId: "skills",
                  documentId: `doc_${"x".repeat(140)}_${index}`,
                },
                availability: "available" as const,
                usage: { type: "tool" as const, executionToolName: "skill__execute" },
              })),
              truncated: false,
            };
          },
        },
        verify(raw, parsed) {
          assert.ok(raw.length <= 16_000, `expected <= 16000 chars, got ${raw.length}`);
          assert.equal(parsed.truncated, true);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.nextCursor, undefined);
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.ok(items.length > 0 && items.length < 50);
          assert.equal(parsed.totalReturned, items.length);
        },
      },
      {
        label: "empty page returns totalReturned: 0 and hasMore: false",
        provider: {
          ...baseProvider,
          async list() {
            return { items: [], truncated: false };
          },
        },
        verify(_raw, parsed) {
          assert.deepEqual(parsed.items, []);
          assert.equal(parsed.totalReturned, 0);
          assert.equal(parsed.hasMore, false);
          assert.equal(parsed.truncated, undefined);
        },
      },
      {
        label: "single oversized item exceeding 16000 chars emits empty items with truncated: true and hasMore: true",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: [
                {
                  id: "skill:huge",
                  ownerId: "skills",
                  name: "huge.skill",
                  kind: "skill" as const,
                  description: "",
                  documentRef: {
                    providerId: "skills",
                    documentId: `doc_${"z".repeat(16_100)}`,
                  },
                  availability: "available" as const,
                  usage: { type: "tool" as const, executionToolName: "skill__execute" },
                },
              ],
              truncated: false,
            };
          },
        },
        verify(raw, parsed) {
          assert.ok(raw.length <= 16_000, `expected <= 16000 chars, got ${raw.length}`);
          assert.deepEqual(parsed.items, []);
          assert.equal(parsed.totalReturned, 0);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.truncated, true);
          assert.equal(parsed.nextCursor, undefined);
        },
      },
      {
        label: "provider truncated: true without nextCursor preserves truncated: true and hasMore: true plus non-available state",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: [
                {
                  id: "skill:unavail",
                  ownerId: "skills",
                  name: "combat.shield",
                  kind: "skill" as const,
                  description: "Raise shield",
                  documentRef: { providerId: "skills", documentId: "doc_shield" },
                  availability: "unavailable" as const,
                  usage: { type: "tool" as const, executionToolName: "skill__execute" },
                },
              ],
              truncated: true,
            };
          },
        },
        verify(_raw, parsed) {
          assert.equal(parsed.totalReturned, 1);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.truncated, true);
          assert.equal(parsed.nextCursor, undefined);
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.equal(items[0]?.availability, "unavailable");
        },
      },
      {
        label: "local truncation drops provider nextCursor so dropped tail items are never silently skipped",
        provider: {
          ...baseProvider,
          async list() {
            return {
              items: Array.from({ length: 50 }, (_, index) => ({
                id: `skill:paged_${index}`,
                ownerId: "skills",
                name: `paged.skill_${String(index).padStart(2, "0")}`,
                kind: "skill" as const,
                description: "d".repeat(200),
                signature: "s".repeat(240),
                documentRef: {
                  providerId: "skills",
                  documentId: `doc_${"y".repeat(140)}_${index}`,
                },
                availability: "available" as const,
                usage: { type: "tool" as const, executionToolName: "skill__execute" },
              })),
              nextCursor: "cur_page_2",
              truncated: true,
            };
          },
        },
        verify(raw, parsed) {
          assert.ok(raw.length <= 16_000, `expected <= 16000 chars, got ${raw.length}`);
          assert.equal(parsed.truncated, true);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.nextCursor, undefined);
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.ok(items.length > 0 && items.length < 50);
          assert.equal(parsed.totalReturned, items.length);
        },
      },
      {
        label: "search fallback without list() returns compact valid JSON",
        provider: {
          id: "skills",
          kind: "capability",
          scope: "general",
          async search() {
            return {
              entries: [
                {
                  id: "entry_1",
                  type: "skill",
                  source: "skill",
                  title: "craft.planks",
                  sourceId: "doc_craft_planks",
                  content: `Craft planks ${"c".repeat(180)}`,
                  createdAt: 1,
                  provenance: "source",
                  freshness: "current",
                },
                {
                  id: "entry_2",
                  type: "skill",
                  source: "skill",
                  title: "   ",
                  content: "",
                  createdAt: 1,
                  provenance: "source",
                  freshness: "current",
                },
              ],
              references: [],
              completeness: "complete",
              issues: [],
              truncated: true,
              nextCursor: "search_cur_2",
            };
          },
        },
        verify(_raw, parsed) {
          assert.equal(parsed.totalReturned, 2);
          assert.equal(parsed.hasMore, true);
          assert.equal(parsed.nextCursor, "search_cur_2");
          const items = parsed.items as Array<Record<string, unknown>>;
          assert.equal(items[0]?.name, "craft.planks");
          assert.equal(items[0]?.documentId, "doc_craft_planks");
          assert.equal(items[0]?.kind, "skill");
          assert.ok((items[0]?.description as string).length <= 120);
          assert.equal(items[1]?.name, "entry_2");
          assert.equal("documentId" in (items[1] ?? {}), false);
          assert.equal("description" in (items[1] ?? {}), false);
        },
      },
    ];

    for (const [caseIndex, tc] of cases.entries()) {
      let observedContent = "";
      const subagent = createSkillAuthorSubagent({
        model: makeModel(async (req, _sig, callIndex) => {
          if (callIndex === 1) {
            return {
              content: "",
              toolCalls: [
                { id: "cl_1", name: "capability__list", arguments: { limit: 50 } },
              ],
              finishReason: "tool_calls",
            };
          }
          const toolMsg = req.messages.find((m) => m.role === "tool");
          observedContent = String(toolMsg?.content ?? "");
          return {
            content: "",
            toolCalls: [
              {
                id: "fin_1",
                name: "author__finish",
                arguments: { status: "completed", summary: "Checked list projection." },
              },
            ],
            finishReason: "tool_calls",
          };
        }),
        modelName: "test-model",
        capabilityProvider: tc.provider,
        managementTool: makeManageTool(),
        principalKey: "agent-1",
        generateId: () => `skauth_list_${caseIndex}`,
      });

      await subagent.tool.handler(
        { mode: "retire_review", intent: tc.label },
        CONTEXT,
      );
      const done = await waitForTerminal(
        subagent,
        CONTEXT.sessionId,
        `skauth_list_${caseIndex}`,
      );
      assert.equal(done.status, "completed", tc.label);
      const parsed = JSON.parse(observedContent) as Record<string, unknown>;
      tc.verify(observedContent, parsed);
      await subagent.dispose();
    }
  });

  it("documents single-pass discovery and SkillDataSchema syntax, and defaults budgets to 20 model calls / 44 tool calls", async () => {
    let capturedSystemPrompt = "";
    const budgetCases: ReadonlyArray<{
      readonly label: string;
      readonly limits?: { readonly maxModelCalls?: number };
      readonly expectedModelCalls: number;
      readonly expectedErrorPattern: RegExp;
    }> = [
      {
        label: "default maxModelCalls is 20",
        expectedModelCalls: 20,
        expectedErrorPattern: /maxModelCalls \(20\)/,
      },
      {
        label: "explicit limits.maxModelCalls override still applies",
        limits: { maxModelCalls: 2 },
        expectedModelCalls: 2,
        expectedErrorPattern: /maxModelCalls \(2\)/,
      },
    ];

    for (const [index, tc] of budgetCases.entries()) {
      const subagent = createSkillAuthorSubagent({
        model: makeModel(async (req, _sig, callIndex) => {
          if (index === 0 && callIndex === 1) {
            const sys = req.messages.find((m) => m.role === "system");
            capturedSystemPrompt = String(sys?.content ?? "");
          }
          return {
            content: "",
            toolCalls: [
              { id: `c_${callIndex}`, name: "capability__list", arguments: { limit: 50 } },
            ],
            finishReason: "tool_calls",
          };
        }),
        modelName: "test-model",
        capabilityProvider: makeCapabilityProvider(),
        managementTool: makeManageTool(),
        principalKey: "agent-1",
        ...(tc.limits === undefined ? {} : { limits: tc.limits }),
        generateId: () => `skauth_budget_case_${index}`,
      });

      await subagent.tool.handler(
        { mode: "retire_review", intent: tc.label },
        CONTEXT,
      );
      const done = await waitForTerminal(
        subagent,
        CONTEXT.sessionId,
        `skauth_budget_case_${index}`,
      );
      assert.equal(done.status, "failed", tc.label);
      assert.equal(done.errorCode, "budget_exceeded", tc.label);
      assert.equal(done.modelCalls, tc.expectedModelCalls, tc.label);
      assert.match(done.errorMessage ?? "", tc.expectedErrorPattern, tc.label);
      await subagent.dispose();
    }

    assert.match(
      capturedSystemPrompt,
      /capability__list\(\{ limit: 50 \}\).*hasMore: false.*COMPLETE authorized Skill catalog/s,
    );
    assert.match(
      capturedSystemPrompt,
      /do NOT repeat keyword searches/i,
    );
    assert.match(
      capturedSystemPrompt,
      /\{ type: "object", fields: \{ \.\.\. \}, optional\?: \["fieldName"\] \}/,
    );
    assert.match(
      capturedSystemPrompt,
      /never per-field `"required": true\/false`/i,
    );

    // Verify default maxToolCalls is 44 when no explicit maxToolCalls override is set.
    let overflowToolResult = "";
    const toolBudgetSubagent = createSkillAuthorSubagent({
      model: makeModel(async (req, _sig, callIndex) => {
        if (callIndex === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 45 }, (_, i) => ({
              id: `tc_${i}`,
              name: "capability__list",
              arguments: { limit: 1 },
            })),
            finishReason: "tool_calls",
          };
        }
        const toolMsgs = req.messages.filter((m) => m.role === "tool");
        overflowToolResult = String(toolMsgs[44]?.content ?? "");
        return {
          content: "",
          toolCalls: [
            {
              id: "fin",
              name: "author__finish",
              arguments: { status: "completed", summary: "Observed tool budget." },
            },
          ],
          finishReason: "tool_calls",
        };
      }),
      modelName: "test-model",
      capabilityProvider: makeCapabilityProvider(),
      managementTool: makeManageTool(),
      principalKey: "agent-1",
      limits: { maxModelCalls: 2 },
      generateId: () => "skauth_tool_budget_44",
    });

    await toolBudgetSubagent.tool.handler(
      { mode: "retire_review", intent: "Verify default maxToolCalls" },
      CONTEXT,
    );
    const toolBudgetDone = await waitForTerminal(
      toolBudgetSubagent,
      CONTEXT.sessionId,
      "skauth_tool_budget_44",
    );
    assert.equal(toolBudgetDone.status, "completed");
    assert.equal(toolBudgetDone.toolCalls, 44);
    assert.match(overflowToolResult, /tool call budget \(44\) exhausted/);
    await toolBudgetSubagent.dispose();
  });
});

for (const op of ["explore", "truncated", "derive", "revise"] as const) {
  it(`ends prolonged exploration unless a candidate is attempted: ${op}`, async (t) => {
    const worker = createSkillAuthorSubagent({
      model: makeModel(async (request, _signal, turn) => {
        assert.equal(request.messages.filter(message => message.role === "user").length, 1);
        const tail = request.messages.at(-1)!;
        if (turn === 12 && op === "truncated") return { content: "", finishReason: "length" };
        if (turn === 13) {
          assert.equal(tail.role, "tool");
          assert.equal(tail.toolCallId, op === "truncated" ? "lookup-11" : "lookup-12");
          assert.match(tail.content!, /exploration budget.*exhausted/i);
        }
        if (turn === 14 && (op === "derive" || op === "revise")) return {
          finishReason: "tool_calls",
          toolCalls: [{ id: "attempt", name: "skill__manage", arguments: { op, payload: {} } }],
        };
        if (turn === 15) return {
          finishReason: "tool_calls",
          toolCalls: [{ id: "finish", name: "author__finish", arguments: { status: "cannot_complete", summary: "Missing field X." } }],
        };
        return { finishReason: "tool_calls", toolCalls: [{ id: `lookup-${turn}`, name: "capability__list", arguments: {} }] };
      }),
      modelName: "test", principalKey: "agent", managementTool: makeManageTool(() => ({ status: "failed", content: "Missing field X." })),
      capabilityProvider: makeCapabilityProvider(), generateId: () => "phase",
    });
    t.after(() => worker.dispose());
    await worker.tool.handler({ mode: "derive", intent: "Draft a procedure." }, CONTEXT);
    const job = await waitForTerminal(worker, CONTEXT.sessionId, "phase");
    assert.equal(job.status, "failed");
    assert.equal(job.modelCalls, op === "explore" || op === "truncated" ? 14 : 15, job.errorMessage);
    assert.match(job.summary!, op === "explore" || op === "truncated" ? /no derive or revise attempt/i : /Missing field X/);
  });
}

it("prefetches only explicitly named authorized contracts in the initial brief", async (t) => {
  let brief = "";
  const fixture = makeCapabilityProvider();
  const worker = createSkillAuthorSubagent({
    model: makeModel(async (request) => {
      brief = request.messages.find(message => message.role === "user")!.content!;
      return { content: "Observed contracts.", finishReason: "stop" };
    }),
    modelName: "test", principalKey: "agent-1", managementTool: makeManageTool(),
    reasoning: { enabled: true },
    capabilityProvider: {
      ...fixture,
      async list(request, context) {
        const base = (await fixture.list!(request, context)).items[0]!;
        return {
          items: ["scan", "scan.fast", "inspect", "measure", "report", "record", "extra"].map(name => ({
            ...base, name, documentRef: { providerId: "skills", documentId: name },
          })), truncated: false,
        };
      },
      async read(request, context) {
        assert.equal(context.access.principalKey, "agent-1");
        const read = (await fixture.read!(request, context))!;
        if (!request.ref.section) return {
          ...read, entry: { ...read.entry, metadata: { outputContract: { id: "sample.result", version: "1" } } },
        };
        assert.equal(request.ref.section, "inputContract");
        return { ...read, entry: { ...read.entry, content: request.ref.documentId + "_fields " + (request.ref.documentId === "scan.fast" ? "" : "x".repeat(3000)) } };
      },
    },
    generateId: () => "prefetch",
  });
  t.after(() => worker.dispose());
  await worker.tool.handler({ mode: "derive", intent: "Combine scan.fast, inspect, measure, report, record and extra." }, CONTEXT);
  await waitForTerminal(worker, CONTEXT.sessionId, "prefetch");
  const block = brief.split("Pre-fetched authoritative input contracts")[1]?.split("\n\n")[0] ?? "";
  assert.ok(block.length > 0 && block.length <= 3000);
  for (const id of ["scan.fast", "inspect", "measure", "report", "record"]) assert.ok(block.includes(id + "_fields"), id);
  assert.match(block, /outputContract ref: sample\.result@1/);
  assert.doesNotMatch(block, /scan_fields|extra_fields/);
  assert.match(brief, /reasoning.*contract compliance.*validation errors/i);
});
it("shows at most 64 candidate heads and warns about an immutable desired ID in authoring jobs", async (t) => {
  for (const [mode, desiredSkillId, skillKind, warns] of [
    ["derive", "inventory.batch_drop", "base", true],
    ["revise", "minecraft/inventory.batch_drop", "base", true],
    ["merge", "inventory.batch_drop", "base", true],
    ["retire_review", "inventory.batch_drop", "base", false],
    ["derive", "inventory.batch_drop", "derived", false],
    ["derive", "another/inventory.batch_drop", "base", false],
  ] as const) {
    let system = "";
    let brief = "";
    const fixture = makeCapabilityProvider();
    const worker = createSkillAuthorSubagent({
      model: makeModel(async (request) => {
        system = request.messages.find(message => message.role === "system")?.content ?? "";
        brief = request.messages.find(message => message.role === "user")?.content ?? "";
        return { content: "Observed catalog.", finishReason: "stop" };
      }),
      modelName: "test",
      principalKey: "agent",
      managementTool: makeManageTool(),
      capabilityProvider: {
        ...fixture,
        async search(_, context) {
          const doc = await fixture.read!({ ref: { providerId: "skills", documentId: "batch_drop" }, mode: "latest" }, context);
          assert.ok(doc);
          return {
            entries: [{ ...doc.entry, title: BASE_REF.skillId, metadata: { skillKind, skillRef: BASE_REF } }],
            references: [], truncated: false, completeness: "complete", issues: [],
          };
        },
      },
      listOpenCandidates: async () => Array.from({ length: 65 }, (_, index) => ({
        ref: { ...REVISED_REF, skillId: `wrapper_${index + 1}` },
        candidateRevision: 1,
        description: "Wrap this action.",
      })),
      generateId: () => "catalog-brief",
    });
    t.after(() => worker.dispose());
    const started = await worker.tool.handler({ mode, desiredSkillId, intent: "Wrap item dropping." }, CONTEXT);
    assert.equal(started.status, "completed", started.content);
    await waitForTerminal(worker, CONTEXT.sessionId, "catalog-brief");
    assert.match(system, /skill__manage\(derive\/revise\) rejects.*kind: "base"/);
    assert.match(system, /Do NOT author thin single-base-skill wrappers/);
    assert.match(system, /cannot_complete.*single-base reliability belongs in Agent experience\/strategy or the Adapter/);
    assert.doesNotMatch(system, /Use a distinct wrapper skillId/);
    assert.match(system, /optional inputs.*conditional spread.*Object\.assign/);
    assert.equal(brief.split("\n").filter(line => line.startsWith("- minecraft/wrapper_")).length, 64);
    assert.match(brief, /wrapper_64@/);
    assert.doesNotMatch(brief, /wrapper_65@/);
    assert.match(brief, /Desired skillId:/);
    assert.equal(/collides with an immutable base Skill.*do NOT author a thin single-base-skill wrapper.*cannot_complete/.test(brief), warns, `${mode}: ${desiredSkillId} (${skillKind})`);
    assert.doesNotMatch(brief, /distinct wrapper skillId/);
  }
});

it("lists lineage-only replacements, direct dependencies, and compact input signatures for derived coverage", async (t) => {
  const validatedRef = { ...REVISED_REF, skillId: "replacement_candidate" };
  const contractRef = { ...REVISED_REF, skillId: "contract_candidate" };
  const activeRef = { ...REVISED_REF, skillId: "replacement_active" };
  const dependencyOnlyRef = { ...REVISED_REF, skillId: "direct_dependency" };
  const noCoverageRef = { ...REVISED_REF, skillId: "unrelated" };
  const dependency = { ...BASE_REF, skillId: "inventory.drop" };
  const metadataByDocument = new Map<string, Record<string, unknown>>([
    [activeRef.skillId, { skillRef: activeRef, release: { status: "active" }, lineage: { sources: [BASE_REF, null] },
      signature: `replacement_active(target: string, ${"option?: number, ".repeat(12)}limit: number)` }],
    [dependencyOnlyRef.skillId, { skillRef: dependencyOnlyRef, release: { status: "active" }, dependencyRefs: [dependency] }],
    [noCoverageRef.skillId, { skillRef: noCoverageRef, release: { status: "active" }, dependencyRefs: [], lineage: null }],
    [encodeSkillDocumentId(validatedRef), {
      skillRef: validatedRef, release: null, candidate: { status: "open", candidateRevision: 1 },
      dependencyRefs: [dependency], lineage: { sources: [BASE_REF] },
    }],
    [encodeSkillDocumentId(contractRef), {
      skillRef: contractRef, release: null, candidate: { status: "open", candidateRevision: 1 }, dependencyRefs: [dependency],
    }],
  ]);
  const fixture = makeCapabilityProvider();
  const worker = createSkillAuthorSubagent({
    model: makeModel(async () => { throw new Error("unexpected model call"); }),
    modelName: "test",
    principalKey: "agent",
    managementTool: makeManageTool(),
    listOpenCandidates: async () => [
      { ref: validatedRef, description: "Candidate replacement.", candidateRevision: 1, validationStatus: "passed", signature: "target: string, count?: number" },
      { ref: contractRef, description: "Resolved contract.", candidateRevision: 1, validationStatus: "passed" },
    ],
    readCandidateSignature: async ref => {
      if (ref.skillId === contractRef.skillId) return { signature: "radius: number", requiredInputKeys: ["radius"] };
      if (ref.skillId === dependencyOnlyRef.skillId) return "scope?: string";
    },
    capabilityProvider: {
      ...fixture,
      async search(_, context) {
        const doc = await fixture.read!({ ref: { providerId: "skills", documentId: "any" }, mode: "latest" }, context);
        assert.ok(doc);
        return {
          entries: [activeRef, dependencyOnlyRef, noCoverageRef].map(ref => ({
            ...doc.entry, sourceId: ref.skillId, metadata: { skillKind: "derived", release: { status: "active" } },
          })),
          references: [], truncated: false, completeness: "complete", issues: [],
        };
      },
      async read(request, context) {
        const doc = await fixture.read!(request, context);
        assert.ok(doc);
        const metadata = metadataByDocument.get(request.ref.documentId);
        assert.ok(metadata);
        return { ...doc, entry: { ...doc.entry, metadata: { skillKind: "derived", ...metadata } } };
      },
    },
  });
  t.after(() => worker.dispose());
  const coverage = await worker.tool.listDerivedSkillCoverage?.(CONTEXT.sessionId, CONTEXT.signal);
  assert.ok(coverage);
  assert.deepEqual(coverage.map(({ inputHint, ...skill }) => skill), [
    { ref: validatedRef, status: "validated", dependencies: [dependency], lineageSources: [BASE_REF], summary: "Candidate replacement." },
    { ref: contractRef, status: "validated", dependencies: [dependency], summary: "Resolved contract." },
    { ref: activeRef, status: "active", dependencies: [], lineageSources: [BASE_REF] },
    { ref: dependencyOnlyRef, status: "active", dependencies: [dependency] },
  ]);
  const [candidateHint, contractHint, activeHint, releaseContractHint] = coverage.map(skill => skill.inputHint);
  assert.equal(candidateHint, "replacement_candidate(target: string, count?: number)");
  assert.equal(contractHint, "contract_candidate(radius: number)");
  assert.ok(activeHint && activeHint.length <= 140);
  assert.match(activeHint, /^replacement_active\(target: string, option\?: number/);
  assert.equal(releaseContractHint, "direct_dependency(scope?: string)");
});

it("excludes unavailable releases and candidates from derived coverage using paged descriptors and read metadata", async (t) => {
  const unbound = { availability: "unknown", availabilityReason: "no trusted execution binding proof for a dependency" } as const;
  const failed = { availability: "unknown", availabilityReason: "the candidate's latest validation failed" } as const;
  const cases = [
    { status: "validated", listed: { availability: "available" }, read: undefined, included: true },
    { status: "validated", listed: { availability: "unavailable" }, read: undefined, included: false },
    { status: "active", listed: { availability: "unavailable" }, read: undefined, included: false },
    { status: "active", listed: { availability: "unknown" }, read: undefined, included: true },
    { status: "validated", listed: { availability: "unknown" }, read: { availability: "unsupported" }, included: false },
    { status: "active", listed: { availability: "limited" }, read: { availability: "unavailable" }, included: false },
    { status: "active", listed: undefined, read: undefined, search: { availability: "unsupported" }, included: false },
    { status: "validated", listed: undefined, read: undefined, compatibility: "incompatible", included: false },
    { status: "active", listed: unbound, read: undefined, included: false },
    { status: "validated", listed: failed, read: undefined, included: false },
    { status: "active", listed: undefined, read: undefined, search: unbound, included: false },
    { status: "validated", listed: undefined, read: failed, included: false },
  ] as const;
  // Different versions of one name must keep their own binding evidence.
  const skills = cases.map((row, i) => {
    const ref = { ...REVISED_REF, version: `1.0.${i}` };
    return { ...row, ref, documentId: encodeSkillDocumentId(ref) };
  });
  const fixture = makeCapabilityProvider();
  const worker = createSkillAuthorSubagent({
    model: makeModel(async () => { throw new Error("unexpected model call"); }),
    modelName: "test", principalKey: "agent", managementTool: makeManageTool(),
    listOpenCandidates: async () => skills.filter(skill => skill.status === "validated").map(({ ref }) => ({
      ref, candidateRevision: 1, validationStatus: "passed", description: "Candidate",
    })),
    capabilityProvider: {
      ...fixture,
      async search(_, context) {
        const doc = await fixture.read!({ ref: { providerId: "skills", documentId: "example" }, mode: "latest" }, context);
        assert.ok(doc);
        return {
          entries: skills.filter(skill => skill.status === "active").map(skill => ({
            ...doc.entry, sourceId: skill.documentId, metadata: {
              skillKind: "derived", release: { status: "active" }, ...("search" in skill && skill.search),
            },
          })),
          references: [], truncated: false, completeness: "complete", issues: [],
        };
      },
      async list(request, context) {
        const [base] = (await fixture.list!(request, context)).items;
        const page = request.cursor === undefined ? skills.slice(0, 1) : skills.slice(1);
        return {
          items: page.flatMap(({ ref, documentId, listed, status }) => listed === undefined ? [] : [{
            ...base!, ...(status === "validated" ? { skillRef: ref } : { documentRef: { providerId: "skills", documentId } }),
            ...listed,
          }]),
          truncated: request.cursor === undefined,
          ...(request.cursor === undefined ? { nextCursor: "more" } : {}),
        };
      },
      async read(request, context) {
        const doc = await fixture.read!(request, context);
        const skill = skills.find(item => item.documentId === request.ref.documentId);
        assert.ok(doc && skill);
        return { ...doc, entry: { ...doc.entry, metadata: {
          skillKind: "derived", skillRef: skill.ref, dependencyRefs: [BASE_REF], ...skill.read,
          compatibility: { status: "compatibility" in skill ? skill.compatibility : "unknown" },
          release: skill.status === "active" ? { status: "active" } : null,
          candidate: { status: "open", candidateRevision: 1 },
        } } };
      },
    },
  });
  t.after(() => worker.dispose());
  const coverage = await worker.tool.listDerivedSkillCoverage!(CONTEXT.sessionId, CONTEXT.signal);
  for (const [index, skill] of skills.entries()) {
    assert.equal(coverage.some(entry => entry.ref.version === skill.ref.version && entry.status === skill.status),
      skill.included, JSON.stringify(cases[index]));
  }
});

it("keeps validated completed jobs visible for thirty minutes and other terminal jobs for two", () => {
  const completed = {
    jobId: "completed-passed", sessionId: CONTEXT.sessionId, status: "completed", stage: "finished",
    mode: "derive", intent: "Wrap drop", targetSkills: [], modelCalls: 1, toolCalls: 1,
    createdAt: 0, updatedAt: 1_000, completedAt: 1_000, candidateRef: REVISED_REF, validationStatus: "passed",
  } satisfies SkillAuthorJobRecord;
  const jobs = [
    completed,
    { ...completed, jobId: "completed-valid", validationStatus: "valid", completedAt: undefined },
    { ...completed, jobId: "failed", status: "failed" },
    { ...completed, jobId: "cancelled", status: "cancelled" },
    { ...completed, jobId: "unvalidated", validationStatus: "failed" },
    { ...completed, jobId: "no-candidate", candidateRef: undefined },
  ] satisfies readonly SkillAuthorJobRecord[];
  for (const job of jobs.slice(2)) {
    assert.match(formatSkillAuthorJobsTail([job], 121_000) ?? "", new RegExp(job.jobId));
  }
  for (const now of [121_001, 1_801_000]) {
    const tail = formatSkillAuthorJobsTail(jobs, now);
    assert.match(tail ?? "", /completed-passed.*completed-valid/s);
    assert.doesNotMatch(tail ?? "", /failed|cancelled|unvalidated|no-candidate/);
  }
  assert.equal(formatSkillAuthorJobsTail(jobs, 1_801_001), undefined);

  const capped = formatSkillAuthorJobsTail(
    [completed, ...["two", "three", "four"].map(jobId => ({ ...completed, jobId }))],
    1_201_000,
  );
  assert.match(capped ?? "", /two.*three.*four/s);
  assert.doesNotMatch(capped ?? "", /completed-passed/);
});

it("cancels an author job while optional capability discovery is stalled", { timeout: 2_000 }, async (t) => {
  let searching!: () => void;
  const started = new Promise<void>(resolve => { searching = resolve; });
  const worker = createSkillAuthorSubagent({
    modelName: "test", principalKey: "agent", generateId: () => "stalled",
    model: makeModel(async () => { throw new Error("unexpected model call"); }),
    managementTool: makeManageTool(),
    capabilityProvider: {
      ...makeCapabilityProvider(),
      async list() { searching(); return new Promise(() => {}); },
    },
  });
  t.after(() => worker.dispose());
  await worker.tool.handler({ mode: "derive", intent: "Check contracts" }, CONTEXT);
  await started;
  await worker.tool.handler({ operation: "cancel", jobId: "stalled" }, CONTEXT);
  const job = await waitForTerminal(worker, CONTEXT.sessionId, "stalled");
  assert.equal(job.status, "cancelled");
  assert.equal(job.modelCalls, 0);
});

/* ------------------------- Conversational authoring ------------------------ */

function conversationalDraft(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    skillId: "craft.loop",
    description: "Loop craft actions until the output matches.",
    changeSummary: "Compose sense and craft into one verified loop.",
    inputSchema: {
      type: "object",
      fields: { item: { type: "string" }, count: { type: "number" } },
      optional: ["count"],
    },
    outputSchema: {
      type: "object",
      fields: { crafted: { type: "number" } },
    },
    dependencies: { sense: "sense", craft: "craft.item" },
    code: [
      "const res = api.call('sense', { item: inputs.item });",
      "if (res.ok === false) {",
      "  return { crafted: 0 };",
      "}",
      "return { crafted: inputs.count ?? 1 };",
    ].join("\n"),
    verify: [
      "const res = api.call('sense', { item: inputs.item });",
      "return { ok: res.ok === true };",
    ].join("\n"),
    limits: {
      maxCalls: 6,
      maxDurationMs: 180000,
      maxSleepMsPerCall: 5000,
      maxTotalSleepMs: 30000,
    },
    ...overrides,
  };
}

function contractDetail(
  skillId: string,
  overrides: Partial<SkillAuthorContractDetail> = {},
): SkillAuthorContractDetail {
  return {
    ref: {
      namespace: "lab",
      skillId,
      version: "1.0.0",
      contentHash: "sha256:" + "f".repeat(64),
    },
    description: `Authoritative ${skillId} contract.`,
    readOnly: true,
    inputSchema: {
      type: "object",
      fields: { item: { type: "string" } },
    },
    outputSchema: {
      type: "object",
      fields: { ok: { type: "boolean" } },
    },
    ...overrides,
  };
}

const LAB_V1: SkillRef = {
  namespace: "lab",
  skillId: "craft.loop",
  version: "1.0.0",
  contentHash: "sha256:" + "1".repeat(64),
};

const LAB_V2: SkillRef = {
  ...LAB_V1,
  version: "1.0.1",
  contentHash: "sha256:" + "2".repeat(64),
};

it("conversationally authors a flat JSON draft in one pass with both contracts and thinking guidance", async (t) => {
  const requests: ModelRequest[] = [];
  const ops: string[] = [];
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_pass",
    readSkillContracts: async (id) => {
      if (id === "sense" || id === "lab.sense") {
        return contractDetail("sense");
      }
      if (id === "craft.item") {
        return contractDetail("craft.item", {
          outputSchema: {
            type: "object",
            fields: { crafted: { type: "number" } },
          },
        });
      }
      return undefined;
    },
    listCatalogSummary: async () => [
      {
        skillId: "lab.observe",
        description: "Observe nearby state.",
        readOnly: true,
      },
    ],
    model: makeModel(async (request) => {
      requests.push(request);
      return {
        content: JSON.stringify(conversationalDraft()),
        finishReason: "stop",
      };
    }),
    managementTool: makeManageTool((op) => {
      ops.push(op);
      if (op === "derive") {
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({ validation: { status: "passed" } }),
      };
    }),
  });
  t.after(() => subagent.dispose());

  await subagent.tool.handler(
    {
      mode: "derive",
      intent: "Compose sense and craft into a verified loop.",
      targetSkills: ["sense", "craft.item"],
      desiredSkillId: "craft.loop",
    },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_pass");

  assert.equal(job.status, "completed", job.errorMessage);
  assert.deepEqual(ops, ["derive", "validate"]);
  assert.deepEqual(job.candidateRef, LAB_V1);
  assert.equal(job.validationStatus, "passed");
  assert.equal(job.inputHint, "craft.loop(item: string, count?: number)");
  assert.ok(
    job.trialSuggestion?.includes(
      `skill__execute({ skill: "lab/craft.loop@1.0.0#sha256:${"1".repeat(64)}", inputs:`,
    ),
  );

  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.deepEqual(request?.tools, []);
  assert.deepEqual(
    request?.messages.map((message) => message.role),
    ["system", "user"],
  );
  const brief = String(
    request?.messages.find((message) => message.role === "user")?.content ?? "",
  );
  assert.match(brief, /inputSchema/);
  assert.match(brief, /outputSchema/);
  assert.match(brief, /readOnly: true/);
  assert.match(brief, /lab\.observe/);
  assert.ok(brief.includes(DEFAULT_AUTHOR_THINKING_GUIDANCE));
  assert.match(DEFAULT_AUTHOR_THINKING_GUIDANCE, /Thinking protocol \(<=120 words, single pass, fill 4 lines then emit JSON\):/);
  assert.doesNotMatch(DEFAULT_AUTHOR_THINKING_GUIDANCE, /\b(wait|actually)\b/i);
});

it("conversationally repairs a failed validation with diagnostics, line-numbered code, and bumped revise version", async (t) => {
  const requests: ModelRequest[] = [];
  const ops: string[] = [];
  const revisions: Array<Record<string, unknown>> = [];
  let validateCount = 0;

  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_repair",
    readSkillContracts: async (id) =>
      id === "sense" ? contractDetail("sense") : undefined,
    model: makeModel(async (request) => {
      requests.push(request);
      if (request.messages.length === 2) {
        return {
          content: JSON.stringify(conversationalDraft()),
          finishReason: "stop",
        };
      }
      return {
        content: JSON.stringify(
          conversationalDraft({ changeSummary: "Fixed the call." }),
        ),
        finishReason: "stop",
      };
    }),
    managementTool: makeManageTool((op, payload) => {
      ops.push(op);
      if (op === "derive") {
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
        };
      }
      if (op === "revise") {
        revisions.push(payload);
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: LAB_V2 } }),
        };
      }
      validateCount += 1;
      return {
        status: "completed",
        content: JSON.stringify({
          validation:
            validateCount === 1
              ? { status: "failed", diagnostics: ["line 2: invalid call input"] }
              : { status: "passed" },
        }),
      };
    }),
  });
  t.after(() => subagent.dispose());

  await subagent.tool.handler(
    { mode: "derive", intent: "Compose a loop.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_repair");

  assert.equal(job.status, "completed", job.errorMessage);
  assert.deepEqual(job.candidateRef, LAB_V2);
  assert.deepEqual(ops, ["derive", "validate", "revise", "validate"]);
  const revisionDefinition = revisions[0]?.definition as Record<string, unknown>;
  assert.equal(revisionDefinition.version, "1.0.1");

  assert.equal(requests.length, 2);
  const repair = requests[1]!;
  assert.deepEqual(repair.tools, []);
  assert.deepEqual(
    repair.messages.map((message) => message.role),
    ["system", "user", "assistant", "user"],
  );
  const assistant = String(repair.messages[2]?.content ?? "");
  const repairPrompt = String(repair.messages[3]?.content ?? "");
  assert.match(assistant, /craft\.loop/);
  assert.match(repairPrompt, /line 2: invalid call input/);
  assert.match(repairPrompt, /Current code \(line-numbered\):\n1: /);
  assert.ok(repairPrompt.includes(DEFAULT_AUTHOR_REPAIR_THINKING_GUIDANCE));
});

it("conversationally strips the authorized namespace prefix from skillId and dependencies", async (t) => {
  let derivePayload: Record<string, unknown> | undefined;
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_prefix",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify(
        conversationalDraft({
          skillId: "lab.craft.loop",
          dependencies: {
            sense: "lab.sense",
            craft: "lab.craft.item@1.0.0#sha256:" + "a".repeat(64),
            plain: "plain.skill",
          },
        }),
      ),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op, payload) => {
      if (op === "derive") {
        derivePayload = payload;
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({ validation: { status: "passed" } }),
      };
    }),
  });
  t.after(() => subagent.dispose());

  await subagent.tool.handler(
    {
      mode: "derive",
      intent: "Compose a loop.",
      targetSkills: ["sense"],
      desiredSkillId: "craft.loop",
    },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_prefix");
  assert.equal(job.status, "completed", job.errorMessage);

  const definition = derivePayload?.definition as Record<string, unknown>;
  assert.equal(definition.namespace, "lab");
  assert.equal(definition.skillId, "craft.loop");
  const execution = definition.execution as Record<string, unknown>;
  const artifact = execution.artifact as Record<string, unknown>;
  const content = artifact.content as Record<string, unknown>;
  assert.deepEqual(content.dependencies, {
    sense: "sense",
    craft: "craft.item",
    plain: "plain.skill",
  });
});

it("conversationally recovers safe JSON wrappers but repairs concatenated objects", async (t) => {
  const json = JSON.stringify(conversationalDraft());
  const recoveries: ReadonlyArray<{
    readonly label: string;
    readonly content: string;
  }> = [
    { label: "markdown fences", content: "```json\n" + json + "\n```" },
    { label: "trailing comma", content: json.replace(/\}$/, ",}") },
    { label: "extra trailing braces", content: json + "}}}}}" },
    {
      label: "braces inside a string value",
      content:
        JSON.stringify(
          conversationalDraft({ changeSummary: "Uses } and }} inside text." }),
        ) + "}}",
    },
  ];

  for (const [index, recovery] of recoveries.entries()) {
    let calls = 0;
    const subagent = createSkillAuthorSubagent({
      modelName: "test",
      principalKey: "agent",
      capabilityProvider: makeCapabilityProvider(),
      allowedNamespaces: ["lab"],
      generateId: () => `conv_recover_${index}`,
      readSkillContracts: async () => contractDetail("sense"),
      model: makeModel(async () => {
        calls += 1;
        return { content: recovery.content, finishReason: "stop" };
      }),
      managementTool: makeManageTool((op) =>
        op === "derive"
          ? {
              status: "completed",
              content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
            }
          : {
              status: "completed",
              content: JSON.stringify({ validation: { status: "passed" } }),
            },
      ),
    });
    t.after(() => subagent.dispose());
    await subagent.tool.handler(
      {
        mode: "derive",
        intent: "Recover safe JSON.",
        targetSkills: ["sense"],
      },
      CONTEXT,
    );
    const job = await waitForTerminal(
      subagent,
      CONTEXT.sessionId,
      `conv_recover_${index}`,
    );
    assert.equal(
      job.status,
      "completed",
      `${recovery.label}: ${job.errorMessage}`,
    );
    assert.equal(calls, 1, recovery.label);
  }

  // Concatenated objects are rejected and fed back into a repair attempt.
  let calls = 0;
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_concat",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => {
      calls += 1;
      return {
        content:
          calls === 1
            ? JSON.stringify(conversationalDraft()) + '{"extra":1}'
            : JSON.stringify(conversationalDraft()),
        finishReason: "stop",
      };
    }),
    managementTool: makeManageTool((op) =>
      op === "derive"
        ? {
            status: "completed",
            content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
          }
        : {
            status: "completed",
            content: JSON.stringify({ validation: { status: "passed" } }),
          },
    ),
  });
  t.after(() => subagent.dispose());
  await subagent.tool.handler(
    {
      mode: "derive",
      intent: "Reject concatenated JSON.",
      targetSkills: ["sense"],
    },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_concat");
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(calls, 2);
});

it("conversationally finishes a cannot_complete refusal without calling skill__manage", async (t) => {
  const ops: string[] = [];
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_refuse",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify({
        status: "cannot_complete",
        summary: "Only wraps one immutable base Skill.",
        limitations: "Single-base reliability belongs to Agent strategy.",
      }),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op) => {
      ops.push(op);
      return { status: "completed", content: "{}" };
    }),
  });
  t.after(() => subagent.dispose());

  await subagent.tool.handler(
    {
      mode: "derive",
      intent: "Wrap a single base skill.",
      targetSkills: ["sense"],
    },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_refuse");
  assert.equal(job.status, "failed");
  assert.equal(job.stage, "finished");
  assert.equal(job.errorCode, "cannot_complete");
  assert.equal(job.summary, "Only wraps one immutable base Skill.");
  assert.equal(
    job.errorMessage,
    "Single-base reliability belongs to Agent strategy.",
  );
  assert.deepEqual(ops, []);
  assert.equal(job.toolCalls, 0);
});

it("conversationally recovers truncation, exhausts attempts, and cancels cleanly", async (t) => {
  // 1. finishReason=length allows one extra attempt.
  let truncatedCalls = 0;
  const truncating = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_truncate",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => {
      truncatedCalls += 1;
      return truncatedCalls === 1
        ? { content: '{"skillId":"craft.loop"', finishReason: "length" }
        : {
            content: JSON.stringify(conversationalDraft()),
            finishReason: "stop",
          };
    }),
    managementTool: makeManageTool((op) =>
      op === "derive"
        ? {
            status: "completed",
            content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
          }
        : {
            status: "completed",
            content: JSON.stringify({ validation: { status: "passed" } }),
          },
    ),
  });
  t.after(() => truncating.dispose());
  await truncating.tool.handler(
    {
      mode: "derive",
      intent: "Recover truncation.",
      targetSkills: ["sense"],
    },
    CONTEXT,
  );
  const truncatedJob = await waitForTerminal(
    truncating,
    CONTEXT.sessionId,
    "conv_truncate",
  );
  assert.equal(truncatedJob.status, "completed", truncatedJob.errorMessage);
  assert.equal(truncatedCalls, 2);

  // 2. Exhausted conversational attempts fail with validation_failed.
  let exhaustedCalls = 0;
  const exhausted = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    maxConversationalAttempts: 2,
    generateId: () => "conv_exhaust",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => {
      exhaustedCalls += 1;
      return { content: "not a json object", finishReason: "stop" };
    }),
    managementTool: makeManageTool(() => ({
      status: "completed",
      content: "{}",
    })),
  });
  t.after(() => exhausted.dispose());
  await exhausted.tool.handler(
    { mode: "derive", intent: "Exhaust attempts.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const exhaustedJob = await waitForTerminal(
    exhausted,
    CONTEXT.sessionId,
    "conv_exhaust",
  );
  assert.equal(exhaustedJob.status, "failed");
  assert.equal(exhaustedJob.errorCode, "validation_failed");
  assert.equal(exhaustedCalls, 2);

  // 3. Cancellation while a conversational model call is pending.
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  const cancel = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_cancel",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(
      (_request, signal) =>
        new Promise((_resolve, reject) => {
          release();
          signal?.addEventListener("abort", () =>
            reject(new Error("aborted")),
          );
        }),
    ),
    managementTool: makeManageTool(() => ({
      status: "completed",
      content: "{}",
    })),
  });
  t.after(() => cancel.dispose());
  await cancel.tool.handler(
    {
      mode: "derive",
      intent: "Cancel conversational mode.",
      targetSkills: ["sense"],
    },
    CONTEXT,
  );
  await started;
  await cancel.tool.handler(
    { operation: "cancel", jobId: "conv_cancel" },
    CONTEXT,
  );
  const cancelledJob = await waitForTerminal(
    cancel,
    CONTEXT.sessionId,
    "conv_cancel",
  );
  assert.equal(cancelledJob.status, "cancelled");
});

it("keeps retire_review on the tool loop and falls back when no conversational facts exist", async (t) => {
  // 1. retire_review never enters conversational mode.
  let contractsRead = 0;
  const retireRequests: ModelRequest[] = [];
  const retire = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_retire",
    readSkillContracts: async () => {
      contractsRead += 1;
      return contractDetail("sense");
    },
    model: makeModel(async (request) => {
      retireRequests.push(request);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "finish",
            name: "author__finish",
            arguments: { status: "completed", summary: "Safe to retire." },
          },
        ],
      };
    }),
    managementTool: makeManageTool(),
  });
  t.after(() => retire.dispose());
  await retire.tool.handler(
    { mode: "retire_review", intent: "Review retirement." },
    CONTEXT,
  );
  const retireJob = await waitForTerminal(
    retire,
    CONTEXT.sessionId,
    "conv_retire",
  );
  assert.equal(retireJob.status, "completed", retireJob.errorMessage);
  assert.equal(contractsRead, 0);
  assert.ok((retireRequests[0]?.tools?.length ?? 0) > 0);

  // 2. Zero contracts and an empty catalog fall back to the tool loop.
  const fallbackRequests: ModelRequest[] = [];
  const fallback = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_fallback",
    readSkillContracts: async () => undefined,
    listCatalogSummary: async () => [],
    model: makeModel(async (request, _signal, callIndex) => {
      fallbackRequests.push(request);
      if (callIndex === 1) {
        return {
          content: "",
          finishReason: "tool_calls",
          toolCalls: [
            { id: "derive", name: "skill__manage", arguments: { op: "derive", payload: {} } },
            { id: "validate", name: "skill__manage", arguments: { op: "validate", payload: { ref: BASE_REF } } },
          ],
        };
      }
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "finish",
            name: "author__finish",
            arguments: { status: "completed", summary: "Fallback completed." },
          },
        ],
      };
    }),
    managementTool: makeManageTool(),
  });
  t.after(() => fallback.dispose());
  await fallback.tool.handler(
    { mode: "derive", intent: "Fallback to tool loop." },
    CONTEXT,
  );
  const fallbackJob = await waitForTerminal(
    fallback,
    CONTEXT.sessionId,
    "conv_fallback",
  );
  assert.equal(fallbackJob.status, "completed", fallbackJob.errorMessage);
  assert.ok((fallbackRequests[0]?.tools?.length ?? 0) > 0);
});

it("conversationally retries a rejected manage operation and accepts passed_with_warnings", async (t) => {
  const ops: string[] = [];
  let deriveAttempts = 0;
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_retry_manage",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op) => {
      ops.push(op);
      if (op === "derive") {
        deriveAttempts += 1;
        return deriveAttempts === 1
          ? { status: "failed", content: JSON.stringify({ error: "skillId collides with a base Skill" }) }
          : {
              status: "completed",
              content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
            };
      }
      return {
        status: "completed",
        content: JSON.stringify({
          validation: {
            status: "passed_with_warnings",
            diagnostics: ["warning: optional field is unused"],
          },
        }),
      };
    }),
  });
  t.after(() => subagent.dispose());

  await subagent.tool.handler(
    { mode: "derive", intent: "Compose a loop.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const job = await waitForTerminal(
    subagent,
    CONTEXT.sessionId,
    "conv_retry_manage",
  );
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(job.validationStatus, "passed_with_warnings");
  assert.deepEqual(ops, ["derive", "derive", "validate"]);
  assert.equal(job.modelCalls, 2);
});

it("conversationally attaches merge lineage and revises an existing open candidate", async (t) => {
  // Merge lineage is derived from the pre-fetched target contracts.
  let mergePayload: Record<string, unknown> | undefined;
  const senseDetail = contractDetail("sense");
  const craftDetail = contractDetail("craft.item");
  const mergeWorker = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_merge",
    readSkillContracts: async (id) =>
      id === "sense"
        ? senseDetail
        : id === "craft.item"
          ? craftDetail
          : undefined,
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op, payload) => {
      if (op === "derive") {
        mergePayload = payload;
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: LAB_V1 } }),
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({ validation: { status: "passed" } }),
      };
    }),
  });
  t.after(() => mergeWorker.dispose());
  await mergeWorker.tool.handler(
    {
      mode: "merge",
      intent: "Merge sense and craft.",
      targetSkills: ["sense", "craft.item"],
    },
    CONTEXT,
  );
  const mergeJob = await waitForTerminal(
    mergeWorker,
    CONTEXT.sessionId,
    "conv_merge",
  );
  assert.equal(mergeJob.status, "completed", mergeJob.errorMessage);
  const mergeDefinition = mergePayload?.definition as Record<string, unknown>;
  assert.deepEqual(mergeDefinition.lineage, {
    relation: "combined-from",
    sources: [senseDetail.ref, craftDetail.ref],
  });

  // An existing open candidate with the same skillId forces a revise bump.
  const revisionPayloads: Array<Record<string, unknown>> = [];
  const revisingWorker = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_revise_existing",
    readSkillContracts: async () => contractDetail("sense"),
    listOpenCandidates: async () => [
      {
        ref: { ...LAB_V1, version: "1.0.4" },
        candidateRevision: 2,
        description: "Existing loop candidate.",
      },
    ],
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op, payload) => {
      if (op === "revise") {
        revisionPayloads.push(payload);
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: { ...LAB_V2, version: "1.0.5" } } }),
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({ validation: { status: "passed" } }),
      };
    }),
  });
  t.after(() => revisingWorker.dispose());
  await revisingWorker.tool.handler(
    {
      mode: "derive",
      intent: "Improve the existing loop.",
      targetSkills: ["sense"],
    },
    CONTEXT,
  );
  const reviseJob = await waitForTerminal(
    revisingWorker,
    CONTEXT.sessionId,
    "conv_revise_existing",
  );
  assert.equal(reviseJob.status, "completed", reviseJob.errorMessage);
  assert.equal(
    (revisionPayloads[0]?.definition as Record<string, unknown>).version,
    "1.0.5",
  );
});

it("conversationally enforces the model-call budget", async (t) => {
  const subagent = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    maxConversationalAttempts: 4,
    limits: { maxModelCalls: 1 },
    generateId: () => "conv_budget",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: "not a json object",
      finishReason: "stop",
    })),
    managementTool: makeManageTool(() => ({
      status: "completed",
      content: "{}",
    })),
  });
  t.after(() => subagent.dispose());
  await subagent.tool.handler(
    { mode: "derive", intent: "Budget.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const job = await waitForTerminal(subagent, CONTEXT.sessionId, "conv_budget");
  assert.equal(job.status, "failed");
  assert.equal(job.errorCode, "budget_exceeded");
  assert.equal(job.modelCalls, 1);
});

it("conversationally bumps published skill version on revise, rejects non-completed validate tool status, and enforces maxToolCalls", async (t) => {
  // 1. Revising a pre-fetched published Skill (not in open candidates) bumps from its published version (2.1.3 -> 2.1.4).
  let revisedVersion: unknown;
  const publishedWorker = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    generateId: () => "conv_revise_published",
    readSkillContracts: async (id) =>
      id === "craft.loop"
        ? contractDetail("craft.loop", {
            ref: { ...LAB_V1, skillId: "craft.loop", version: "2.1.3" },
          })
        : contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op, payload) => {
      if (op === "revise") {
        revisedVersion = (payload.definition as Record<string, unknown>).version;
        return {
          status: "completed",
          content: JSON.stringify({ outcome: { ref: { ...LAB_V2, version: "2.1.4" } } }),
        };
      }
      return {
        status: "completed",
        content: JSON.stringify({ validation: { status: "passed" } }),
      };
    }),
  });
  t.after(() => publishedWorker.dispose());
  await publishedWorker.tool.handler(
    {
      mode: "revise",
      intent: "Revise published craft.loop.",
      desiredSkillId: "craft.loop",
      targetSkills: ["craft.loop", "sense"],
    },
    CONTEXT,
  );
  const pubJob = await waitForTerminal(
    publishedWorker,
    CONTEXT.sessionId,
    "conv_revise_published",
  );
  assert.equal(pubJob.status, "completed", pubJob.errorMessage);
  assert.equal(revisedVersion, "2.1.4");

  // 2. Non-completed validate tool status with {"status":"passed"} payload must NOT mark validation passed.
  const badValWorker = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    maxConversationalAttempts: 1,
    generateId: () => "conv_bad_val_status",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op) =>
      op === "derive"
        ? { status: "completed", content: JSON.stringify({ outcome: { ref: LAB_V1 } }) }
        : { status: "failed", content: JSON.stringify({ status: "passed" }) },
    ),
  });
  t.after(() => badValWorker.dispose());
  await badValWorker.tool.handler(
    { mode: "derive", intent: "Validate tool error guard.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const badValJob = await waitForTerminal(
    badValWorker,
    CONTEXT.sessionId,
    "conv_bad_val_status",
  );
  assert.equal(badValJob.status, "failed");
  assert.equal(badValJob.errorCode, "validation_failed");
  assert.equal(badValJob.validationStatus, undefined);

  // 3. Enforces maxToolCalls inside conversational mode.
  const toolBudgetWorker = createSkillAuthorSubagent({
    modelName: "test",
    principalKey: "agent",
    capabilityProvider: makeCapabilityProvider(),
    allowedNamespaces: ["lab"],
    limits: { maxToolCalls: 1 },
    generateId: () => "conv_tool_budget",
    readSkillContracts: async () => contractDetail("sense"),
    model: makeModel(async () => ({
      content: JSON.stringify(conversationalDraft()),
      finishReason: "stop",
    })),
    managementTool: makeManageTool((op) =>
      op === "derive"
        ? { status: "completed", content: JSON.stringify({ outcome: { ref: LAB_V1 } }) }
        : { status: "completed", content: JSON.stringify({ validation: { status: "passed" } }) },
    ),
  });
  t.after(() => toolBudgetWorker.dispose());
  await toolBudgetWorker.tool.handler(
    { mode: "derive", intent: "Tool budget guard.", targetSkills: ["sense"] },
    CONTEXT,
  );
  const toolBudgetJob = await waitForTerminal(
    toolBudgetWorker,
    CONTEXT.sessionId,
    "conv_tool_budget",
  );
  assert.equal(toolBudgetJob.status, "failed");
  assert.equal(toolBudgetJob.errorCode, "budget_exceeded");
  assert.equal(toolBudgetJob.toolCalls, 1);
});
