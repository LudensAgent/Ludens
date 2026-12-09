import assert from "node:assert/strict";
import test from "node:test";

import type { ResourceView } from "@ludensagent/core/extensions/resources.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import type {
  ModelRequest,
  ModelResponse,
} from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import { createDelegatedResearchResources } from "@ludensagent/core/subagents/delegation.ts";
import { createIsolatedResearchRunner } from "@ludensagent/core/subagents/runner.ts";
import {
  REPORT_TOOL_NAME,
} from "@ludensagent/core/subagents/report-tool.ts";
import type {
  DelegatedResearchResources,
  ResearchBudget,
  ResearchGrant,
  ResearchRunConfig,
  ResearchRunOutcome,
  ResearchTaskInput,
} from "@ludensagent/core/subagents/types.ts";
import {
  completeResult,
  documentReference,
  knowledgeEntry,
  knowledgeProvider,
} from "../extensions/helpers.ts";

const binding = {
  adapterId: "game",
  worldKey: "world_1",
  executionBindingKey: "exec_1",
};

function resourceView(): ResourceView {
  return {
    generation: 3,
    providers: [
      knowledgeProvider({
        id: "knowledge_1",
        async search() {
          return completeResult({
            entries: [
              knowledgeEntry({
                id: "entry_1",
                sourceId: "intro",
                content: "A furnace needs eight cobblestone.",
              }),
            ],
            references: [documentReference({ id: "ref_1" })],
          });
        },
        async read() {
          return {
            ref: {
              providerId: "knowledge_1",
              documentId: "doc_1",
              version: "1",
            },
            entry: knowledgeEntry({
              id: "doc_1",
              content: "A furnace needs eight cobblestone.",
            }),
            references: [],
            truncated: false,
          };
        },
      }),
    ],
    info: {
      generation: 3,
      sessionId: "ses_parent",
      adapterId: "game",
      worldKey: "world_1",
      providerIds: ["knowledge_1"],
      toolNames: ["resource__query", "resource__read"],
      catalogRevision: "3",
    },
  };
}

function parentTool(name: string): RegisteredTool {
  return {
    name,
    description: name,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1",
    permissions: [],
    handler: async () => ({ status: "completed", content: "parent" }),
  };
}

function grant(): ResearchGrant {
  return {
    delegationId: "delegation_1",
    ownerSessionId: "ses_parent",
    principalKey: "principal_1",
    binding,
    providerIds: ["knowledge_1"],
    toolNames: ["resource__query", "resource__read"],
    expiresAt: 1_000_000,
    authorizationVersion: "auth_v1",
  };
}

function budget(overrides: Partial<ResearchBudget> = {}): ResearchBudget {
  return {
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxInputTokensPerCall: 4_000,
    maxOutputTokensPerCall: 100,
    maxTotalInputTokens: 10_000,
    maxTotalOutputTokens: 1_000,
    maxResultBytes: 20_000,
    maxEvidenceItems: 8,
    ...overrides,
  };
}

function resources(
  view: ResourceView = resourceView()
): DelegatedResearchResources {
  const parentTools = createToolRegistry();
  parentTools.register(parentTool("resource__query"));
  parentTools.register(parentTool("resource__read"));
  return createDelegatedResearchResources({
    childSessionId: "ses_child",
    grant: grant(),
    view,
    parentTools,
    approvedToolNames: ["resource__query", "resource__read"],
    clock: () => 1_000,
  });
}

function profile() {
  return {
    mode: "fast" as const,
    provider: "fake",
    model: "model-a",
    maxModelCalls: 4,
    maxToolCalls: 4,
    maxDurationMs: 5_000,
    maxOutputTokens: 100,
    context: {
      mode: "fast" as const,
      budget: { maxInputTokens: 4_000, maxOutputTokens: 100 },
      maxHistoryMessages: 20,
      maxDynamicEntries: 8,
      retrieval: "minimal" as const,
    },
  };
}

function config(
  overrides: Partial<ResearchRunConfig> = {}
): ResearchRunConfig {
  return {
    taskId: "task_1",
    parent: {
      sessionId: "ses_parent",
      turnId: "turn_parent",
      runId: "run_parent",
      toolCallId: "call_parent",
    },
    profile: profile(),
    budget: budget(),
    grant: grant(),
    generation: 3,
    ...overrides,
  };
}

function ids(): (prefix: string) => string {
  let count = 0;
  return (prefix) => `${prefix}_${++count}`;
}

function toolCall(name: string, args: Record<string, unknown>): ModelResponse {
  return {
    finishReason: "tool_calls",
    toolCalls: [{ id: `tc_${name}_${Math.random()}`, name, arguments: args }],
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    metadata: { providerId: "fake", model: "model-a" },
  };
}

function text(content: string): ModelResponse {
  return {
    content,
    finishReason: "stop",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    metadata: { providerId: "fake", model: "model-a" },
  };
}

function evidenceFromMessages(request: ModelRequest): string | undefined {
  const toolMessages = request.messages.filter(
    (message) => message.role === "tool"
  );
  const last = toolMessages.at(-1)?.content;
  if (last === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(last);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "evidenceIds" in parsed &&
      Array.isArray((parsed as { evidenceIds?: unknown }).evidenceIds)
    ) {
      const first = (parsed as { evidenceIds: unknown[] }).evidenceIds[0];
      return typeof first === "string" ? first : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function reportResponse(evidenceId: string): ModelResponse {
  return toolCall(REPORT_TOOL_NAME, {
    summary: "Furnaces need eight cobblestone.",
    conclusions: [
      {
        statement: "A furnace needs eight cobblestone.",
        kind: "supported",
        evidenceIds: [evidenceId],
      },
    ],
    limitations: ["Only one knowledge source was queried."],
  });
}

function scriptedProvider(
  script: (
    request: ModelRequest,
    calls: number
  ) => ModelResponse | Promise<ModelResponse>,
  onCall?: () => void
): ModelProvider & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    id: "fake",
    requests,
    async generate(request) {
      requests.push(request);
      onCall?.();
      return script(request, requests.length);
    },
  };
}

async function runWith(
  provider: ModelProvider,
  options: {
    task?: ResearchTaskInput;
    budget?: ResearchBudget;
    signal?: AbortSignal;
    config?: Partial<ResearchRunConfig>;
    resources?: DelegatedResearchResources;
    expectReleased?: boolean;
  } = {}
): Promise<ResearchRunOutcome> {
  let monotonic = 0;
  const runner = createIsolatedResearchRunner({
    provider,
    clock: () => 1_000,
    monotonicNow: () => monotonic,
    generateId: ids(),
  });
  const delegated = options.resources ?? resources();
  const outcome = await runner.run({
    task: options.task ?? { task: "How many cobblestone does a furnace need?" },
    config: config({
      budget: options.budget ?? budget(),
      ...options.config,
    }),
    resources: delegated,
    signal: options.signal ?? new AbortController().signal,
  });
  if (options.expectReleased !== false) {
    assert.equal(delegated.isActive(), false);
  }
  return outcome;
}

test("the isolated runner completes one research task and returns evidence", async () => {
  let readAttempted = false;
  const provider = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    if (evidenceId === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    if (!readAttempted) {
      readAttempted = true;
      return toolCall("resource__read", {
        providerId: "knowledge_1",
        documentId: "doc_1",
      });
    }
    return reportResponse(evidenceId);
  });
  const outcome = await runWith(provider, {
    task: {
      task: "How many cobblestone does a furnace need?",
      instructions: "Be brief and cite the rule.",
      inputRefs: [{ providerId: "knowledge_1", documentId: "doc_1" }],
    },
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.report?.summary, "Furnaces need eight cobblestone.");
  assert.equal(outcome.evidence.length, 2);
  assert.equal(outcome.evidence[0].source, "tool_result");
  assert.equal(outcome.evidence[0].exposure, "snippet");
  assert.equal(outcome.evidence[1].exposure, "section");
  assert.equal(outcome.evidence[1].ref?.documentId, "doc_1");
  assert.equal(outcome.references.length, 1);
  assert.equal(outcome.modelCalls, 3);
  assert.equal(outcome.toolCalls, 3);
  assert.equal(outcome.usage.reportedInputTokens, 30);
  assert.equal(outcome.usage.reportedOutputTokens, 15);
  assert.equal(outcome.completeness, "complete");
  assert.equal(outcome.truncated, false);

  assert.equal(provider.requests.length, 3);
  const first = provider.requests[0];
  assert.equal(
    first.messages[0].content?.includes("isolated research worker"),
    true
  );
  assert.equal(
    first.messages.some((message) => message.role === "tool"),
    false
  );
  const userMessage = first.messages.find(
    (message) => message.role === "user"
  );
  assert.equal(userMessage?.content?.includes("Instructions:"), true);
  assert.equal(
    userMessage?.content?.includes("knowledge_1/doc_1"),
    true
  );
  const toolMessage = provider.requests[1].messages.find(
    (message) => message.role === "tool"
  );
  assert.equal(
    toolMessage?.content?.includes("evidenceIds"),
    true
  );
  assert.equal(
    outcome.report?.conclusions[0].evidenceIds[0],
    outcome.evidence[1].id
  );
});

test("missing reports fail instead of becoming a successful result", async () => {
  const provider = scriptedProvider(() => text("I think eight."));
  const outcome = await runWith(provider);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failure?.code, "missing_report");
  assert.equal(outcome.report, undefined);
});

test("unknown evidence is rejected and cannot be submitted", async () => {
  let reportAttempted = false;
  const provider = scriptedProvider((request) => {
    if (reportAttempted) {
      return text("I cannot cite that evidence.");
    }
    const evidenceId = evidenceFromMessages(request);
    if (evidenceId === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    reportAttempted = true;
    return reportResponse("ev_missing");
  });
  const outcome = await runWith(provider);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failure?.code, "missing_report");
  assert.equal(outcome.report, undefined);
  assert.equal(outcome.evidence.length, 1);
  assert.equal(provider.requests.length >= 2, true);
});

test("budget exhaustion and cancellation are explicit outcomes", async () => {
  const provider = scriptedProvider(() =>
    toolCall("resource__query", { source: "knowledge", query: "furnace" })
  );
  const exhausted = await runWith(provider, {
    budget: budget({ maxModelCalls: 1, maxToolCalls: 1 }),
  });
  assert.equal(exhausted.status, "budget_exhausted");
  assert.equal(exhausted.failure?.code, "budget_exhausted");

  const controller = new AbortController();
  controller.abort();
  let called = 0;
  const cancelled = await runWith(
    scriptedProvider(() => {
      called += 1;
      return text("unused");
    }),
    { signal: controller.signal }
  );
  assert.equal(cancelled.status, "cancelled");
  assert.equal(called, 0);
});

test("timeout uses the run duration budget", async () => {
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      await new Promise(() => undefined);
      return text("never");
    },
  };
  const outcome = await runWith(provider, {
    budget: budget({ maxDurationMs: 20 }),
  });
  assert.equal(outcome.status, "timeout");
  assert.equal(outcome.failure?.code, "timeout");
});

test("supplied context becomes evidence and result bytes are bounded", async () => {
  const provider = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    if (evidenceId !== undefined) {
      const supplied =
        request.messages
          .find((message) => message.role === "user")
          ?.content?.match(/\[evidence (ev_[^\]]+)\]/)?.[1] ?? evidenceId;
      return reportResponse(supplied);
    }
    return toolCall("resource__query", {
      source: "knowledge",
      query: "furnace",
    });
  });
  const outcome = await runWith(provider, {
    task: {
      task: "Use the supplied fact",
      contextExcerpt: "A furnace needs eight cobblestone.",
    },
    budget: budget({ maxResultBytes: 900 }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(
    outcome.evidence.some((item) => item.source === "supplied_context"),
    true
  );
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.completeness, "complete");
});

test("invalid tasks and mismatched providers fail before any model call", async () => {
  let calls = 0;
  const provider = scriptedProvider(() => {
    calls += 1;
    return text("unused");
  });
  const invalidTask = await runWith(provider, {
    task: { task: "" },
  });
  assert.equal(invalidTask.status, "failed");
  assert.equal(invalidTask.failure?.code, "invalid_task");

  const mismatched = await runWith(provider, {
    config: {
      profile: { ...profile(), provider: "other" },
    },
  });
  assert.equal(mismatched.status, "failed");
  assert.equal(mismatched.failure?.code, "invalid_profile");
  assert.equal(calls, 0);
});

test("runner input validation rejects malformed tasks and configs", async () => {
  let calls = 0;
  const provider = scriptedProvider(() => {
    calls += 1;
    return text("unused");
  });
  const runner = createIsolatedResearchRunner({
    provider,
    clock: () => 1_000,
    monotonicNow: () => 0,
    generateId: ids(),
  });
  const base = {
    task: { task: "x" },
    config: config(),
    resources: resources(),
    signal: new AbortController().signal,
  };
  const tooManyRefs = Array.from({ length: 33 }, () => ({
    providerId: "knowledge_1",
    documentId: "doc",
  }));
  const cases: Array<{
    name: string;
    input: Record<string, unknown>;
    code: string;
  }> = [
    { name: "null input", input: {}, code: "invalid_task" },
    {
      name: "missing task",
      input: { ...base, task: { task: "" } },
      code: "invalid_task",
    },
    {
      name: "long task",
      input: { ...base, task: { task: "x".repeat(20_001) } },
      code: "invalid_task",
    },
    {
      name: "bad instructions",
      input: { ...base, task: { task: "x", instructions: 1 } },
      code: "invalid_task",
    },
    {
      name: "long context",
      input: {
        ...base,
        task: { task: "x", contextExcerpt: "x".repeat(16_001) },
      },
      code: "invalid_task",
    },
    {
      name: "bad input refs",
      input: { ...base, task: { task: "x", inputRefs: "refs" } },
      code: "invalid_task",
    },
    {
      name: "too many input refs",
      input: { ...base, task: { task: "x", inputRefs: tooManyRefs } },
      code: "invalid_task",
    },
    {
      name: "bad input ref item",
      input: {
        ...base,
        task: { task: "x", inputRefs: [{ providerId: "p" }] },
      },
      code: "invalid_task",
    },
    {
      name: "bad input ref version",
      input: {
        ...base,
        task: {
          task: "x",
          inputRefs: [{ providerId: "p", documentId: "d", version: 1 }],
        },
      },
      code: "invalid_task",
    },
    {
      name: "bad input ref section",
      input: {
        ...base,
        task: {
          task: "x",
          inputRefs: [{ providerId: "p", documentId: "d", section: 1 }],
        },
      },
      code: "invalid_task",
    },
    {
      name: "bad input ref hash",
      input: {
        ...base,
        task: {
          task: "x",
          inputRefs: [{ providerId: "p", documentId: "d", contentHash: 1 }],
        },
      },
      code: "invalid_task",
    },
    {
      name: "bad requested tools",
      input: {
        ...base,
        task: { task: "x", requestedToolNames: [1] },
      },
      code: "invalid_task",
    },
    {
      name: "too many requested tools",
      input: {
        ...base,
        task: {
          task: "x",
          requestedToolNames: Array.from({ length: 33 }, (_, index) => `t${index}`),
        },
      },
      code: "invalid_task",
    },
    {
      name: "empty task id",
      input: { ...base, config: { ...config(), taskId: "" } },
      code: "invalid_task",
    },
    {
      name: "bad parent",
      input: {
        ...base,
        config: {
          ...config(),
          parent: { ...config().parent, turnId: "" },
        },
      },
      code: "invalid_task",
    },
    {
      name: "bad generation",
      input: { ...base, config: { ...config(), generation: -1 } },
      code: "invalid_task",
    },
    {
      name: "bad resources",
      input: { ...base, resources: { childSessionId: "ses_child" } },
      code: "invalid_task",
    },
    {
      name: "bad signal",
      input: { ...base, signal: {} },
      code: "invalid_task",
    },
    {
      name: "bad budget",
      input: {
        ...base,
        config: {
          ...config(),
          budget: { ...budget(), maxModelCalls: 0 },
        },
      },
      code: "invalid_profile",
    },
    {
      name: "bad grant",
      input: {
        ...base,
        config: {
          ...config(),
          grant: { ...grant(), delegationId: "" },
        },
      },
      code: "invalid_profile",
    },
    {
      name: "bad profile",
      input: {
        ...base,
        config: {
          ...config(),
          profile: { ...profile(), mode: "slow" },
        },
      },
      code: "invalid_profile",
    },
    {
      name: "generation mismatch",
      input: { ...base, config: { ...config(), generation: 4 } },
      code: "invalid_task",
    },
    {
      name: "child equals parent",
      input: {
        ...base,
        config: {
          ...config(),
          parent: { ...config().parent, sessionId: "ses_child" },
        },
      },
      code: "invalid_task",
    },
    {
      name: "grant delegation mismatch",
      input: {
        ...base,
        config: {
          ...config(),
          grant: { ...grant(), delegationId: "other" },
        },
      },
      code: "invalid_task",
    },
    {
      name: "grant owner mismatch",
      input: {
        ...base,
        config: {
          ...config(),
          grant: { ...grant(), ownerSessionId: "ses_other" },
        },
      },
      code: "invalid_task",
    },
  ];
  for (const item of cases) {
    const outcome = await runner.run(item.input as never);
    assert.equal(outcome.status, "failed", item.name);
    assert.equal(outcome.failure?.code, item.code, item.name);
  }
  assert.equal(calls, 0);
});

test("runner options are validated", () => {
  const provider = scriptedProvider(() => text("unused"));
  const invalid: Array<{ name: string; options: unknown }> = [
    { name: "null", options: null },
    { name: "bad provider", options: { provider: {} } },
    { name: "bad clock", options: { provider, clock: 1 } },
    { name: "bad monotonic", options: { provider, monotonicNow: 1 } },
    { name: "bad id", options: { provider, generateId: 1 } },
  ];
  for (const item of invalid) {
    assert.throws(
      () => createIsolatedResearchRunner(item.options as never),
      TypeError,
      item.name
    );
  }
});

test("token budgets, missing usage, and failed runs are explicit", async () => {
  const overBudget = scriptedProvider(() => ({
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "c1",
        name: "resource__query",
        arguments: { source: "knowledge", query: "furnace" },
      },
    ],
    usage: { inputTokens: 100, outputTokens: 100, totalTokens: 200 },
    metadata: { providerId: "fake", model: "model-a" },
  }));
  const exhausted = await runWith(overBudget, {
    budget: budget({ maxTotalInputTokens: 10, maxTotalOutputTokens: 10 }),
  });
  assert.equal(exhausted.status, "budget_exhausted");

  const noUsage = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    const response =
      evidenceId === undefined
        ? toolCall("resource__query", {
            source: "knowledge",
            query: "furnace",
          })
        : reportResponse(evidenceId);
    return { ...response, usage: undefined };
  });
  const missingUsage = await runWith(noUsage);
  assert.equal(missingUsage.status, "completed");
  assert.equal(missingUsage.usage.usageMissingCalls, 2);
  assert.equal("reportedInputTokens" in missingUsage.usage, false);

  const failedProvider = scriptedProvider(() => ({
    content: "",
    finishReason: "error",
    metadata: { providerId: "fake", model: "model-a" },
  }));
  const failed = await runWith(failedProvider);
  assert.equal(failed.status, "failed");
  assert.equal(failed.failure?.code, "provider_error");
});

test("tool failures and partial resource results degrade completeness", async () => {
  let triedFailingTool = false;
  const failing = scriptedProvider((request) => {
    if (!triedFailingTool) {
      triedFailingTool = true;
      return toolCall("unknown_tool", {});
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "No source was usable.",
      conclusions: [
        {
          statement: "Evidence is insufficient.",
          kind: "insufficient_evidence",
          evidenceIds: [],
        },
      ],
      limitations: ["The query tool failed."],
    });
  });
  const failedTool = await runWith(failing);
  assert.equal(failedTool.status, "completed");
  assert.equal(failedTool.completeness, "partial");
  assert.equal(failedTool.evidence.length, 0);

  const partialView: ResourceView = {
    ...resourceView(),
    providers: [
      knowledgeProvider({
        id: "knowledge_1",
        async search() {
          return completeResult({ completeness: "partial" });
        },
      }),
    ],
  };
  const partialProvider = scriptedProvider((request) => {
    if (evidenceFromMessages(request) === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "Only partial results were available.",
      conclusions: [
        {
          statement: "Insufficient evidence.",
          kind: "insufficient_evidence",
          evidenceIds: [],
        },
      ],
      limitations: ["The provider was partial."],
    });
  });
  const degraded = await runWith(partialProvider, {
    resources: resources(partialView),
  });
  assert.equal(degraded.status, "completed");
  assert.equal(degraded.completeness, "partial");
});

test("task tool narrowing and tiny result budgets are enforced", async () => {
  let triedQuery = false;
  const narrowing = scriptedProvider((request) => {
    if (!triedQuery) {
      triedQuery = true;
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "No query tool was allowed.",
      conclusions: [
        {
          statement: "Insufficient evidence.",
          kind: "insufficient_evidence",
          evidenceIds: [],
        },
      ],
      limitations: ["Only read was requested."],
    });
  });
  const narrowed = await runWith(narrowing, {
    task: {
      task: "Use only read",
      requestedToolNames: ["resource__read"],
    },
  });
  assert.equal(narrowed.status, "completed");
  assert.equal(narrowed.completeness, "partial");

  const tiny = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    return evidenceId === undefined
      ? toolCall("resource__query", {
          source: "knowledge",
          query: "furnace",
        })
      : reportResponse(evidenceId);
  });
  const cropped = await runWith(tiny, {
    budget: budget({ maxResultBytes: 500 }),
  });
  assert.equal(cropped.status, "completed");
  assert.equal(cropped.truncated, true);
  assert.equal(cropped.completeness, "complete");
});

test("cancellation during a call is reported as cancelled", async () => {
  const controller = new AbortController();
  const provider: ModelProvider = {
    id: "fake",
    async generate() {
      controller.abort();
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    },
  };
  const outcome = await runWith(provider, {
    signal: controller.signal,
  });
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.failure?.code, "cancelled");
});

test("deferred tool budget and release failures stay explicit", async () => {
  const provider = scriptedProvider(() => ({
    finishReason: "tool_calls",
    toolCalls: [
      {
        id: "c1",
        name: "resource__query",
        arguments: { source: "knowledge", query: "one" },
      },
      {
        id: "c2",
        name: "resource__query",
        arguments: { source: "knowledge", query: "two" },
      },
    ],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    metadata: { providerId: "fake", model: "model-a" },
  }));
  const deferred = await runWith(provider, {
    budget: budget({ maxToolCalls: 1 }),
  });
  assert.equal(deferred.status, "budget_exhausted");

  const throwingRelease = resources();
  const wrapped: DelegatedResearchResources = {
    ...throwingRelease,
    async release() {
      await throwingRelease.release();
      throw new Error("release failed");
    },
  };
  const normal = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    return evidenceId === undefined
      ? toolCall("resource__query", {
          source: "knowledge",
          query: "furnace",
        })
      : reportResponse(evidenceId);
  });
  const outcome = await runWith(normal, { resources: wrapped });
  assert.equal(outcome.status, "completed");
  assert.deepEqual(outcome.diagnostics, ["resource_release_failed"]);
});

test("a minimal report can still exercise reference and summary cropping", async () => {
  const provider = scriptedProvider((request) => {
    if (evidenceFromMessages(request) === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "s",
      conclusions: [
        { statement: "i", kind: "inference", evidenceIds: [] },
      ],
      limitations: [],
    });
  });
  const outcome = await runWith(provider, {
    budget: budget({ maxResultBytes: 200 }),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failure?.code, "result_too_large");
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.report, undefined);
  assert.equal(outcome.references.length, 0);

});

test("runner defaults work without injected clocks or ids", async () => {
  const provider = scriptedProvider((request) => {
    const evidenceId = evidenceFromMessages(request);
    return evidenceId === undefined
      ? toolCall("resource__query", {
          source: "knowledge",
          query: "furnace",
        })
      : reportResponse(evidenceId);
  });
  const delegated = resources();
  const runner = createIsolatedResearchRunner({ provider });
  const outcome = await runner.run({
    task: { task: "How many cobblestone does a furnace need?" },
    config: config(),
    resources: delegated,
    signal: new AbortController().signal,
  });
  assert.equal(outcome.status, "completed");
  assert.equal(delegated.isActive(), false);
});

test("missing-report evidence is cropped as whole units", async () => {
  const provider = scriptedProvider((request) => {
    if (evidenceFromMessages(request) === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return text("I will not submit a report.");
  });
  const outcome = await runWith(provider, {
    budget: budget({ maxResultBytes: 500 }),
  });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.failure?.code, "missing_report");
  assert.equal(outcome.evidence.length, 0);
  assert.equal(outcome.truncated, true);
  assert.equal(
    outcome.omitted !== undefined,
    true
  );
});

function allEvidenceIds(request: ModelRequest): string[] {
  const ids: string[] = [];
  for (const message of request.messages) {
    if (message.role !== "tool" || message.content === undefined) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(message.content);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "evidenceIds" in parsed &&
        Array.isArray((parsed as { evidenceIds?: unknown }).evidenceIds)
      ) {
        for (const id of (parsed as { evidenceIds: unknown[] }).evidenceIds) {
          if (typeof id === "string") {
            ids.push(id);
          }
        }
      }
    } catch {
      // Ignore non-JSON tool messages.
    }
  }
  return ids;
}

test("cropping removes a conclusion together with its evidence", async () => {
  let queries = 0;
  const provider = scriptedProvider((request) => {
    if (queries < 2) {
      queries += 1;
      return toolCall("resource__query", {
        source: "knowledge",
        query: `furnace_${queries}`,
      });
    }
    const ids = allEvidenceIds(request);
    return toolCall(REPORT_TOOL_NAME, {
      summary: "Summary",
      conclusions: [
        {
          statement: "First supported fact.",
          kind: "supported",
          evidenceIds: [ids[0]],
        },
        {
          statement: "Second supported fact.",
          kind: "supported",
          evidenceIds: [ids[1]],
        },
      ],
      limitations: ["One limitation only."],
    });
  });
  const outcome = await runWith(provider, {
    budget: budget({ maxResultBytes: 1600 }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.report?.conclusions.length, 1);
  assert.equal(outcome.evidence.length, 1);
  assert.equal(outcome.omitted?.conclusions, 1);
  assert.equal(outcome.omitted?.evidence, 1);
});

test("missing usage is conservatively settled against the total budget", async () => {
  const provider = scriptedProvider(() => {
    const response = toolCall("resource__query", {
      source: "knowledge",
      query: "furnace",
    });
    return { ...response, usage: undefined };
  });
  const outcome = await runWith(provider, {
    budget: budget({
      maxTotalInputTokens: 8_500,
      maxTotalOutputTokens: 30,
      maxInputTokensPerCall: 8_000,
      maxOutputTokensPerCall: 20,
    }),
  });
  assert.equal(outcome.status, "budget_exhausted");
  assert.equal(outcome.usage.usageMissingCalls, 1);
  assert.equal(outcome.usage.reportedInputTokens, undefined);
  assert.equal(outcome.usage.unsettledCalls, 1);
});

test("limitations and references are cropped as counted units", async () => {
  const provider = scriptedProvider((request) => {
    if (evidenceFromMessages(request) === undefined) {
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "s",
      conclusions: [
        { statement: "i", kind: "inference", evidenceIds: [] },
      ],
      limitations: ["one limitation"],
    });
  });
  const outcome = await runWith(provider, {
    budget: budget({ maxResultBytes: 450 }),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.truncated, true);
  assert.equal((outcome.omitted?.limitations ?? 0) >= 1, true);
  assert.equal((outcome.omitted?.references ?? 0) >= 1, true);
});

test("reported usage beyond the total budget is settled as exhaustion", async () => {
  const provider = scriptedProvider(() => ({
    content: "done",
    finishReason: "stop",
    usage: { inputTokens: 9_000, outputTokens: 100, totalTokens: 9_100 },
    metadata: { providerId: "fake", model: "model-a" },
  }));
  const outcome = await runWith(provider, {
    budget: budget({
      maxTotalInputTokens: 8_500,
      maxTotalOutputTokens: 1_000,
      maxInputTokensPerCall: 8_000,
      maxOutputTokensPerCall: 100,
    }),
  });
  assert.equal(outcome.status, "budget_exhausted");
  assert.equal(outcome.usage.reportedInputTokens, 9_000);
});

test("versioned completeness requires an exact resolved version", async () => {
  const makeProvider = () => {
    let readAttempted = false;
    return scriptedProvider((request) => {
      const evidenceId = evidenceFromMessages(request);
      if (evidenceId === undefined) {
        return toolCall("resource__query", {
          source: "knowledge",
          query: "furnace",
        });
      }
      if (!readAttempted) {
        readAttempted = true;
        return toolCall("resource__read", {
          providerId: "knowledge_1",
          documentId: "doc_1",
        });
      }
      return reportResponse(evidenceId);
    });
  };
  const matching = await runWith(makeProvider(), {
    task: {
      task: "Read version one",
      inputRefs: [
        { providerId: "knowledge_1", documentId: "doc_1", version: "1" },
      ],
    },
  });
  assert.equal(matching.status, "completed");
  assert.equal(matching.completeness, "complete");

  const mismatched = await runWith(makeProvider(), {
    task: {
      task: "Read version nine",
      inputRefs: [
        { providerId: "knowledge_1", documentId: "doc_1", version: "9" },
      ],
    },
  });
  assert.equal(mismatched.status, "completed");
  assert.equal(mismatched.completeness, "partial");
});

test("source truncation sets truncated without degrading completeness", async () => {
  const truncatedView: ResourceView = {
    ...resourceView(),
    providers: [
      knowledgeProvider({
        id: "knowledge_1",
        async search() {
          return completeResult({ truncated: true });
        },
      }),
    ],
  };
  let queried = false;
  const provider = scriptedProvider(() => {
    if (!queried) {
      queried = true;
      return toolCall("resource__query", {
        source: "knowledge",
        query: "furnace",
      });
    }
    return toolCall(REPORT_TOOL_NAME, {
      summary: "Truncated source.",
      conclusions: [
        {
          statement: "Insufficient evidence.",
          kind: "insufficient_evidence",
          evidenceIds: [],
        },
      ],
      limitations: ["Result page was truncated."],
    });
  });
  const outcome = await runWith(provider, {
    resources: resources(truncatedView),
  });
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.truncated, true);
  assert.equal(outcome.completeness, "complete");
});

test("a late resource result after cancellation stays out of evidence and report", async () => {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const view = resourceView();
  view.providers = [
    knowledgeProvider({
      id: "knowledge_1",
      async search() {
        enter();
        await gate;
        return completeResult({
          entries: [
            knowledgeEntry({
              id: "late_entry",
              content: "LATE CANCELLED FACT",
            }),
          ],
          references: [],
        });
      },
    }),
  ];
  const controller = new AbortController();
  const provider = scriptedProvider(() =>
    toolCall("resource__query", {
      source: "knowledge",
      query: "slow",
    })
  );
  const pending = runWith(provider, {
    resources: resources(view),
    signal: controller.signal,
  });
  await entered;
  controller.abort();
  release();
  const outcome = await pending;
  assert.equal(outcome.status, "cancelled");
  assert.equal(outcome.report, undefined);
  assert.equal(
    outcome.evidence.some((receipt) =>
      receipt.excerpt.includes("LATE CANCELLED FACT")
    ),
    false
  );
});
