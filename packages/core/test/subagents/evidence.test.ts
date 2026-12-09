import assert from "node:assert/strict";
import test from "node:test";

import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import {
  attachEvidence,
  createEvidenceLedger,
} from "@ludensagent/core/subagents/evidence.ts";
import {
  createReportBatchGuard,
  createReportTool,
  REPORT_TOOL_NAME,
  type ReportToolState,
  validateReportArguments,
} from "@ludensagent/core/subagents/report-tool.ts";
import type { ResearchBudget } from "@ludensagent/core/subagents/types.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolCall } from "@ludensagent/core/protocol/message.ts";

function budget(overrides: Partial<ResearchBudget> = {}): ResearchBudget {
  return {
    maxModelCalls: 4,
    maxToolCalls: 8,
    maxDurationMs: 10_000,
    maxInputTokensPerCall: 4_000,
    maxOutputTokensPerCall: 1_000,
    maxTotalInputTokens: 16_000,
    maxTotalOutputTokens: 4_000,
    maxResultBytes: 16_000,
    maxEvidenceItems: 8,
    ...overrides,
  };
}

function ids(): () => string {
  let count = 0;
  return () => `ev_${++count}`;
}

test("evidence ids cover only completed tool results and supplied context", async () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 2,
    clock: () => 1_000,
    generateId: ids(),
  });
  const tool: RegisteredTool = {
    name: "resource__query",
    description: "query",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1",
    permissions: [],
    handler: async () => ({
      status: "completed",
      content: JSON.stringify({
        entries: [{ id: "entry_1", content: "rule text" }],
        references: [
          {
            id: "ref_1",
            source: "knowledge",
            documentId: "doc_1",
            contentHash: "hash_1",
          },
        ],
      }),
    }),
  };
  const failed: RegisteredTool = {
    ...tool,
    name: "resource__read",
    handler: async () => ({ status: "failed", content: "no" }),
  };
  const [wrapped, wrappedFailed] = attachEvidence(
    [tool, failed],
    ledger,
    (name) => name === REPORT_TOOL_NAME
  );
  const context = {
    sessionId: "ses_child",
    turnId: "turn",
    runId: "run",
    toolCallId: "call_1",
    signal: new AbortController().signal,
  };
  const result = await wrapped.handler({}, context);
  assert.equal(result.status, "completed");
  const parsed = JSON.parse(result.content) as Record<string, unknown>;
  assert.deepEqual(parsed.evidenceIds, ["ev_1"]);
  assert.equal(ledger.list().length, 0);
  assert.equal(ledger.commitToolCalls(["call_1"]), 1);
  assert.equal(ledger.list().length, 1);
  assert.equal(ledger.list()[0].source, "tool_result");
  assert.equal(ledger.list()[0].exposure, "snippet");
  assert.equal(ledger.list()[0].toolCallId, "call_1");
  assert.equal(ledger.list()[0].contentHash?.length, 64);
  assert.equal(ledger.list()[0].excerpt.includes("rule text"), true);
  assert.equal(ledger.references().length, 1);
  assert.equal(ledger.references()[0].id, "ref_1");

  const failedResult = await wrappedFailed.handler({}, {
    ...context,
    toolCallId: "call_2",
  });
  assert.equal(failedResult.status, "failed");
  assert.equal(ledger.list().length, 1);

  const supplied = ledger.recordSuppliedContext("supplied fact");
  assert.equal(supplied?.source, "supplied_context");
  assert.equal(supplied?.exposure, "supplied_excerpt");
  assert.equal(ledger.get(supplied!.id)?.excerpt, "supplied fact");

  ledger.commitToolCalls(["call_2"]);
  const capped = await wrapped.handler({}, {
    ...context,
    toolCallId: "call_3",
  });
  assert.equal(capped.content.includes("Evidence budget reached"), true);
  assert.equal(capped.content.includes("evidenceIds"), false);
  assert.equal(ledger.recordSuppliedContext("more"), undefined);
  assert.equal(ledger.list().length, 2);
});

test("read results carry a resource ref and excerpts are bounded", () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 2,
    maxExcerptChars: 10,
    clock: () => 5,
    generateId: ids(),
  });
  const idsResult = ledger.recordToolResult({
    toolName: "resource__read",
    toolCallId: "call_1",
    content: JSON.stringify({
      ref: {
        providerId: "knowledge_1",
        documentId: "doc_1",
        version: "1",
        contentHash: "hash_1",
      },
      entry: { createdAt: 7 },
    }),
    args: { providerId: "model_supplied", documentId: "wrong" },
  });
  assert.deepEqual(idsResult, ["ev_1"]);
  assert.equal(ledger.commitToolCalls(["call_1"]), 1);
  const receipt = ledger.get("ev_1")!;
  assert.equal(receipt.excerpt.endsWith("..."), true);
  assert.equal(receipt.exposure, "section");
  assert.equal(receipt.observedAt, 7);
  assert.deepEqual(receipt.ref, {
    providerId: "knowledge_1",
    documentId: "doc_1",
    version: "1",
    contentHash: "hash_1",
  });
});

test("the private report tool validates evidence and submits once", async () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 4,
    clock: () => 1,
    generateId: ids(),
  });
  ledger.recordToolResult({
    toolName: "resource__query",
    toolCallId: "call_1",
    content: "fact",
    args: {},
  });
  ledger.commitToolCalls(["call_1"]);
  const state: ReportToolState = { submitted: false };
  const tool = createReportTool({
    ledger,
    budget: budget(),
    childSessionId: "ses_child",
    state,
  });
  const context = {
    sessionId: "ses_child",
    turnId: "turn",
    runId: "run",
    toolCallId: "call_report",
    signal: new AbortController().signal,
  };

  const missingEvidence = validateReportArguments(
    {
      summary: "s",
      conclusions: [
        { statement: "x", kind: "supported", evidenceIds: [] },
      ],
      limitations: [],
    },
    ledger,
    budget()
  );
  assert.equal(
    missingEvidence.some((item) =>
      item.message.includes("need evidence")
    ),
    true
  );

  const unknownEvidence = validateReportArguments(
    {
      summary: "s",
      conclusions: [
        { statement: "x", kind: "supported", evidenceIds: ["ev_missing"] },
      ],
      limitations: [],
    },
    ledger,
    budget()
  );
  assert.equal(
    unknownEvidence.some((item) => item.message.includes("unknown evidence")),
    true
  );

  const accepted = await tool.handler(
    {
      summary: "summary",
      conclusions: [
        { statement: "fact", kind: "supported", evidenceIds: ["ev_1"] },
        { statement: "inference", kind: "inference", evidenceIds: [] },
      ],
      limitations: ["only one source"],
    },
    context
  );
  assert.equal(accepted.status, "completed");
  assert.equal(state.submitted, true);
  assert.equal(state.report?.conclusions.length, 2);

  const again = await tool.handler(
    {
      summary: "other",
      conclusions: [],
      limitations: [],
    },
    context
  );
  assert.equal(again.status, "failed");
  assert.equal(again.metadata?.errorCode, "report_already_submitted");

  const wrongSession = createReportTool({
    ledger,
    budget: budget(),
    childSessionId: "ses_child",
    state: { submitted: false },
  });
  assert.equal(
    (await wrongSession.handler(
      { summary: "s", conclusions: [], limitations: [] },
      { ...context, sessionId: "ses_parent" }
    )).metadata?.errorCode,
    "resource_access_denied"
  );
});

test("the report tool enforces the result byte budget", () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 1,
    generateId: ids(),
  });
  const issues = validateReportArguments(
    {
      summary: "x".repeat(200),
      conclusions: [],
      limitations: [],
    },
    ledger,
    budget({ maxResultBytes: 100 })
  );
  assert.equal(
    issues.some((item) => item.message.includes("byte budget")),
    true
  );
});

test("a mixed report batch is rejected without executing any call", async () => {
  const calls: ToolCall[] = [
    { id: "c1", name: "resource__query", arguments: {} },
    { id: "c2", name: REPORT_TOOL_NAME, arguments: {} },
  ];
  let executed = 0;
  const registry = createToolRegistry();
  registry.register({
    name: "resource__query",
    description: "query",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1",
    permissions: [],
    handler: async () => {
      executed += 1;
      return { status: "completed", content: "ok" };
    },
  });
  const dispatcher = createReportBatchGuard(
    createToolDispatcher({ registry })
  );
  const results = await dispatcher.dispatch(calls, {
    sessionId: "ses_child",
    turnId: "turn",
    runId: "run",
    signal: new AbortController().signal,
  });
  assert.equal(executed, 0);
  assert.deepEqual(
    results.map((result) => result.callId),
    ["c1", "c2"]
  );
  assert.equal(
    results.every(
      (result) => result.metadata?.errorCode === "report_must_be_alone"
    ),
    true
  );
});

test("ledger options and malformed inputs are validated", () => {
  assert.throws(() => createEvidenceLedger(null as never), TypeError);
  assert.throws(
    () => createEvidenceLedger({ maxEvidenceItems: 0 }),
    RangeError
  );
  assert.throws(
    () =>
      createEvidenceLedger({
        maxEvidenceItems: 1,
        maxExcerptChars: -1,
      }),
    RangeError
  );
  assert.throws(
    () => createEvidenceLedger({ maxEvidenceItems: 1, maxReferences: 0 }),
    RangeError
  );
  assert.throws(
    () => createEvidenceLedger({ maxEvidenceItems: 1, clock: 1 as never }),
    TypeError
  );
  assert.throws(
    () =>
      createEvidenceLedger({
        maxEvidenceItems: 1,
        generateId: 1 as never,
      }),
    TypeError
  );

  const ledger = createEvidenceLedger({
    maxEvidenceItems: 1,
    generateId: ids(),
  });
  assert.deepEqual(ledger.recordToolResult(null as never), []);
  assert.deepEqual(
    ledger.recordToolResult({
      toolName: "resource__query",
      toolCallId: "c1",
      content: "",
      args: {},
    }),
    []
  );
  assert.equal(ledger.recordSuppliedContext(""), undefined);
});

test("references are filtered, deduped, capped, and copied", () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 2,
    maxReferences: 2,
    generateId: ids(),
  });
  const valid = {
    id: "ref_1",
    source: "knowledge",
    documentId: "doc_1",
    contentHash: "hash_1",
    section: "intro",
    version: "1",
    summary: "summary",
    relevance: "high",
  };
  const content = JSON.stringify({
    references: [
      valid,
      valid,
      { id: "", source: "knowledge", documentId: "x", contentHash: "h" },
      { id: "ref_unknown", source: "unknown", documentId: "x", contentHash: "h" },
      { id: "ref_2", source: "skill", documentId: "doc_2", contentHash: "h2" },
      { id: "ref_3", source: "file", documentId: "doc_3", contentHash: "h3" },
      "not-an-object",
    ],
  });
  ledger.recordToolResult({
    toolName: "resource__query",
    toolCallId: "c1",
    content,
    args: {},
  });
  ledger.commitToolCalls(["c1"]);
  const references = ledger.references();
  assert.equal(references.length, 2);
  assert.deepEqual(references[0], valid);
  assert.equal(references[1].id, "ref_2");
  references[0].section = "mutated";
  assert.equal(ledger.references()[0].section, "intro");

  const receipt = ledger.get("ev_1")!;
  if (receipt.ref !== undefined) {
    receipt.ref.documentId = "mutated";
  }
  assert.equal(ledger.get("ev_1")?.ref, undefined);
});

test("non-JSON tool content gets a textual evidence suffix", async () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 1,
    generateId: ids(),
  });
  const tool: RegisteredTool = {
    name: "plain__tool",
    description: "plain",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability: "available",
    version: "1",
    permissions: [],
    handler: async () => ({ status: "completed", content: "plain text" }),
  };
  const [wrapped] = attachEvidence([tool], ledger, (name) => name === REPORT_TOOL_NAME);
  const result = await wrapped.handler({}, {
    sessionId: "ses_child",
    turnId: "turn",
    runId: "run",
    toolCallId: "c1",
    signal: new AbortController().signal,
  });
  assert.equal(result.content, "plain text\nEvidence IDs: ev_1");

  const reportTool: RegisteredTool = { ...tool, name: REPORT_TOOL_NAME };
  const [passed] = attachEvidence([reportTool], ledger, (name) => name === REPORT_TOOL_NAME);
  assert.equal(passed.handler, reportTool.handler);
});

test("report validation rejects every malformed shape", () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 12,
    generateId: ids(),
  });
  ledger.recordToolResult({
    toolName: "resource__query",
    toolCallId: "c1",
    content: "fact",
    args: {},
  });
  ledger.commitToolCalls(["c1"]);
  const valid = {
    summary: "s",
    conclusions: [
      { statement: "x", kind: "supported", evidenceIds: ["ev_1"] },
    ],
    limitations: [],
  };
  const cases: Array<{
    name: string;
    args: Record<string, unknown>;
    contains: string;
  }> = [
    {
      name: "empty summary",
      args: { ...valid, summary: "" },
      contains: "summary must be",
    },
    {
      name: "long summary",
      args: { ...valid, summary: "x".repeat(4_001) },
      contains: "summary is too long",
    },
    {
      name: "conclusions not array",
      args: { ...valid, conclusions: "x" },
      contains: "conclusions must be an array",
    },
    {
      name: "too many conclusions",
      args: {
        ...valid,
        conclusions: Array.from({ length: 33 }, () => ({
          statement: "x",
          kind: "inference",
          evidenceIds: [],
        })),
      },
      contains: "too many conclusions",
    },
    {
      name: "conclusion not object",
      args: { ...valid, conclusions: [1] },
      contains: "conclusion must be an object",
    },
    {
      name: "empty statement",
      args: {
        ...valid,
        conclusions: [
          { statement: "", kind: "inference", evidenceIds: [] },
        ],
      },
      contains: "invalid statement",
    },
    {
      name: "invalid kind",
      args: {
        ...valid,
        conclusions: [
          { statement: "x", kind: "guess", evidenceIds: [] },
        ],
      },
      contains: "invalid conclusion kind",
    },
    {
      name: "evidence not strings",
      args: {
        ...valid,
        conclusions: [
          { statement: "x", kind: "supported", evidenceIds: [1] },
        ],
      },
      contains: "evidenceIds must be strings",
    },
    {
      name: "too many evidence ids",
      args: {
        ...valid,
        conclusions: [
          {
            statement: "x",
            kind: "supported",
            evidenceIds: Array.from({ length: 9 }, () => "ev_1"),
          },
        ],
      },
      contains: "too many evidence ids",
    },
    {
      name: "duplicate evidence",
      args: {
        ...valid,
        conclusions: [
          {
            statement: "x",
            kind: "supported",
            evidenceIds: ["ev_1", "ev_1"],
          },
        ],
      },
      contains: "duplicate evidence id",
    },
    {
      name: "limitations not strings",
      args: { ...valid, limitations: [1] },
      contains: "limitations must be strings",
    },
    {
      name: "too many limitations",
      args: {
        ...valid,
        limitations: Array.from({ length: 17 }, () => "x"),
      },
      contains: "too many limitations",
    },
    {
      name: "long limitation",
      args: { ...valid, limitations: ["x".repeat(1_001)] },
      contains: "limitation is too long",
    },
  ];
  for (const item of cases) {
    const issues = validateReportArguments(item.args, ledger, budget());
    assert.equal(
      issues.some((issue) => issue.message.includes(item.contains)),
      true,
      item.name
    );
  }
});

test("read references require ids and default ids/clocks are usable", () => {
  const ledger = createEvidenceLedger({ maxEvidenceItems: 5 });
  const supplied = ledger.recordSuppliedContext("fact");
  assert.equal(supplied?.source, "supplied_context");
  assert.equal(typeof supplied?.id, "string");

  const noRef = ledger.recordToolResult({
    toolName: "resource__read",
    toolCallId: "c1",
    content: "text",
    args: { providerId: "knowledge_1" },
  });
  assert.equal(noRef.length, 1);
  ledger.commitToolCalls(["c1"]);
  assert.equal(ledger.get(noRef[0])?.ref, undefined);

  ledger.recordToolResult({
    toolName: "resource__query",
    toolCallId: "c2",
    content: JSON.stringify({ entries: [] }),
    args: {},
  });
  ledger.commitToolCalls(["c2"]);
  ledger.recordToolResult({
    toolName: "resource__query",
    toolCallId: "c3",
    content: "123",
    args: {},
  });
  ledger.commitToolCalls(["c3"]);
  ledger.recordToolResult({
    toolName: "resource__read",
    toolCallId: "c4",
    content: JSON.stringify({
      ref: { providerId: "", documentId: "doc" },
    }),
    args: {},
  });
  ledger.commitToolCalls(["c4"]);
  assert.equal(ledger.references().length, 0);
});

test("evidence ledger reads resolvedRef and references from runtime metadata when tool content uses short handles", async () => {
  const ledger = createEvidenceLedger({
    maxEvidenceItems: 5,
    clock: () => 5_000,
    generateId: () => "ev_meta",
  });
  const projectedReadTool = {
    name: "resource__read",
    description: "read",
    parameters: { type: "object" },
    category: "knowledge" as const,
    executionMode: "immediate" as const,
    sideEffect: "none" as const,
    availability: "available" as const,
    version: "1.0.0",
    permissions: [],
    handler: async () => ({
      status: "completed" as const,
      content: JSON.stringify({
        ref: "doc_1",
        entry: { content: "Rule text", createdAt: 4_200 },
        references: [{ ref: "doc_2", version: "2" }],
        truncated: false,
      }),
      metadata: {
        toolName: "resource__read",
        resolvedRef: {
          providerId: "knowledge_1",
          documentId: "furnace",
          version: "2",
          section: "craft",
          contentHash: "sha256:abc",
        },
        references: [
          {
            id: "ref_doc_2",
            source: "knowledge",
            documentId: "res_furnace",
            version: "2",
            contentHash: "sha256:abc",
            summary: "Furnace rule",
          },
        ],
      },
    }),
  };
  const [wrapped] = attachEvidence([projectedReadTool], ledger, () => false);
  const result = await wrapped!.handler(
    { ref: "doc_1" },
    {
      sessionId: "ses_child",
      turnId: "turn",
      runId: "run",
      toolCallId: "call_projected_read",
      signal: new AbortController().signal,
    },
  );
  assert.equal(result.status, "completed");
  assert.equal(ledger.commitToolCalls(["call_projected_read"]), 1);
  const receipt = ledger.get("ev_meta");
  assert.deepEqual(receipt?.ref, {
    providerId: "knowledge_1",
    documentId: "furnace",
    version: "2",
    section: "craft",
    contentHash: "sha256:abc",
  });
  assert.equal(receipt?.observedAt, 4_200);
  assert.deepEqual(ledger.references(), [
    {
      id: "ref_doc_2",
      source: "knowledge",
      documentId: "res_furnace",
      version: "2",
      contentHash: "sha256:abc",
      summary: "Furnace rule",
    },
  ]);
});
