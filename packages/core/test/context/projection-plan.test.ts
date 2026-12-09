import assert from "node:assert/strict";
import test from "node:test";

import {
  projectedContentHashOf,
  renderProjectedToolContent,
  validateProjectionPlan,
  validateProjectionReceipt,
} from "@ludensagent/core/context/projection.ts";
import type { ContextProjectionPlan } from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import {
  assistantToolCall,
  toolResultMessage,
} from "../session/helpers.ts";
import {
  LARGE_CONTENT,
  LARGE_HASH,
  ZERO_HASH,
  buildInput,
  createHarness,
  expectContextError,
  plan,
  profile,
} from "./projection-helpers.ts";

test("projection plan validation rejects every malformed shape", () => {
  const valid = {
    sourceMessageId: "msg_tool",
    sourceSequence: 3,
    sourceContentHash: LARGE_HASH,
    presentation: "reference",
    artifactRef: "ctx-artifact:test",
    readTool: "context__read",
  };
  const finding = {
    id: "finding_1",
    statement: "x",
    kind: "extracted",
    evidenceRefs: [],
  };
  const distilled = {
    ...valid,
    presentation: "distilled",
    workspaceId: "wsp_1",
    workspaceRevision: 1,
    findings: [finding],
  };
  const cases: Array<{ label: string; value: unknown }> = [
    { label: "not an object", value: null },
    { label: "bad version", value: { version: 2, entries: [] } },
    {
      label: "bad plan workspace id",
      value: { version: 1, workspaceId: "", entries: [] },
    },
    {
      label: "bad plan revision",
      value: { version: 1, workspaceRevision: 0, entries: [] },
    },
    { label: "entries not array", value: { version: 1, entries: {} } },
    {
      label: "too many entries",
      value: { version: 1, entries: new Array(17).fill(valid) },
    },
    { label: "entry not object", value: { version: 1, entries: [null] } },
    {
      label: "missing source id",
      value: { version: 1, entries: [{ ...valid, sourceMessageId: "" }] },
    },
    {
      label: "bad source sequence",
      value: { version: 1, entries: [{ ...valid, sourceSequence: 0 }] },
    },
    {
      label: "bad source hash",
      value: { version: 1, entries: [{ ...valid, sourceContentHash: "x" }] },
    },
    {
      label: "bad presentation",
      value: { version: 1, entries: [{ ...valid, presentation: "other" }] },
    },
    {
      label: "bad artifact ref",
      value: { version: 1, entries: [{ ...valid, artifactRef: "" }] },
    },
    {
      label: "bad reader tool",
      value: { version: 1, entries: [{ ...valid, readTool: "Bad Tool" }] },
    },
    {
      label: "bad entry workspace id",
      value: { version: 1, entries: [{ ...valid, workspaceId: "" }] },
    },
    {
      label: "bad entry revision",
      value: { version: 1, entries: [{ ...valid, workspaceRevision: 0 }] },
    },
    {
      label: "distilled without workspace",
      value: {
        version: 1,
        entries: [{ ...distilled, workspaceId: undefined }],
      },
    },
    {
      label: "findings not array",
      value: { version: 1, entries: [{ ...distilled, findings: "x" }] },
    },
    {
      label: "finding not object",
      value: { version: 1, entries: [{ ...distilled, findings: [null] }] },
    },
    {
      label: "finding id",
      value: {
        version: 1,
        entries: [{ ...distilled, findings: [{ ...finding, id: "" }] }],
      },
    },
    {
      label: "finding statement",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, statement: "" }] },
        ],
      },
    },
    {
      label: "finding kind",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, kind: "other" }] },
        ],
      },
    },
    {
      label: "finding evidence",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, evidenceRefs: [1] }] },
        ],
      },
    },
    {
      label: "finding evidence not array",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, evidence: "x" }] },
        ],
      },
    },
    {
      label: "finding evidence ref",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              { ...finding, evidence: [{ ref: "" }] },
            ],
          },
        ],
      },
    },
    {
      label: "finding evidence hash",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              {
                ...finding,
                evidence: [{ ref: "r", contentHash: "x" }],
              },
            ],
          },
        ],
      },
    },
    {
      label: "finding evidence freshness",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              {
                ...finding,
                evidence: [{ ref: "r", freshness: "bad" }],
              },
            ],
          },
        ],
      },
    },
    {
      label: "finding evidence ranges not array",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              { ...finding, evidence: [{ ref: "r", ranges: "x" }] },
            ],
          },
        ],
      },
    },
    {
      label: "finding evidence range invalid",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              {
                ...finding,
                evidence: [
                  {
                    ref: "r",
                    ranges: [{ offset: 5, endOffset: 1 }],
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      label: "finding evidence too many",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            findings: [
              {
                ...finding,
                evidence: new Array(33).fill({ ref: "r" }),
              },
            ],
          },
        ],
      },
    },
    {
      label: "constraint evidence invalid",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            constraints: [
              {
                id: "c1",
                text: "x",
                evidenceRefs: [],
                evidence: [{ ref: "" }],
              },
            ],
          },
        ],
      },
    },
    {
      label: "finding assumptions",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, assumptions: [1] }] },
        ],
      },
    },
    {
      label: "finding applicability",
      value: {
        version: 1,
        entries: [
          { ...distilled, findings: [{ ...finding, applicability: [1] }] },
        ],
      },
    },
    {
      label: "constraints not array",
      value: { version: 1, entries: [{ ...distilled, constraints: "x" }] },
    },
    {
      label: "constraint not object",
      value: {
        version: 1,
        entries: [{ ...distilled, constraints: [null] }],
      },
    },
    {
      label: "constraint id",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            constraints: [{ id: "", text: "x", evidenceRefs: [] }],
          },
        ],
      },
    },
    {
      label: "constraint text",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            constraints: [{ id: "c1", text: "", evidenceRefs: [] }],
          },
        ],
      },
    },
    {
      label: "constraint evidence",
      value: {
        version: 1,
        entries: [
          {
            ...distilled,
            constraints: [{ id: "c1", text: "x", evidenceRefs: [1] }],
          },
        ],
      },
    },
    {
      label: "uncertainties invalid",
      value: {
        version: 1,
        entries: [{ ...distilled, uncertainties: [1] }],
      },
    },
    {
      label: "uncertainties too many",
      value: {
        version: 1,
        entries: [
          { ...distilled, uncertainties: ["a", "b", "c", "d", "e"] },
        ],
      },
    },
    {
      label: "distilled plan workspace mismatch",
      value: {
        version: 1,
        workspaceId: "other",
        entries: [distilled],
      },
    },
    {
      label: "distilled plan revision mismatch",
      value: {
        version: 1,
        workspaceRevision: 2,
        entries: [distilled],
      },
    },
    {
      label: "invalid page artifact hash",
      value: {
        version: 1,
        entries: [
          {
            ...valid,
            artifactContentHash: "not-a-hash",
            pageRange: { offset: 0, endOffset: 10 },
          },
        ],
      },
    },
    {
      label: "page hash without range",
      value: {
        version: 1,
        entries: [
          {
            ...valid,
            artifactContentHash: `sha256:${"d".repeat(64)}`,
            consumedAfterSequence: 4,
          },
        ],
      },
    },
    {
      label: "invalid page range",
      value: {
        version: 1,
        entries: [
          {
            ...valid,
            artifactContentHash: `sha256:${"d".repeat(64)}`,
            pageRange: { offset: 10, endOffset: 5 },
            consumedAfterSequence: 4,
          },
        ],
      },
    },
    {
      label: "page without later commit",
      value: {
        version: 1,
        entries: [
          {
            ...valid,
            artifactContentHash: `sha256:${"d".repeat(64)}`,
            pageRange: { offset: 0, endOffset: 10 },
            consumedAfterSequence: 3,
          },
        ],
      },
    },
    {
      label: "distilled no conclusions",
      value: {
        version: 1,
        entries: [{ ...distilled, findings: [], constraints: [] }],
      },
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => validateProjectionPlan(item.value),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "invalid_request",
      item.label
    );
  }
});

test("receipt validation binds the verifier to the exact plan", () => {
  const planValue = plan({
    presentation: "distilled",
    workspaceId: "wsp_1",
    workspaceRevision: 2,
    findings: [
      {
        id: "f1",
        statement: "x",
        kind: "extracted",
        evidenceRefs: [],
      },
    ],
  });
  const receipt = (revision = 2) => ({
    workspaces: [{ workspaceId: "wsp_1", revision }],
    entries: planValue.entries.map((entry) => ({
      sourceMessageId: entry.sourceMessageId,
      artifactRef: entry.artifactRef,
      contentHash: entry.sourceContentHash,
      sourceSequence: entry.sourceSequence,
    })),
  });
  validateProjectionReceipt(receipt(), planValue);
  const cases: Array<{ label: string; value: unknown }> = [
    {
      label: "missing entry",
      value: { workspaces: receipt().workspaces, entries: [] },
    },
    {
      label: "wrong source",
      value: {
        workspaces: receipt().workspaces,
        entries: [{ ...receipt().entries[0], sourceMessageId: "other" }],
      },
    },
    {
      label: "wrong hash",
      value: {
        workspaces: receipt().workspaces,
        entries: [
          {
            ...receipt().entries[0],
            contentHash: `sha256:${"b".repeat(64)}`,
          },
        ],
      },
    },
    {
      label: "wrong sequence",
      value: {
        workspaces: receipt().workspaces,
        entries: [{ ...receipt().entries[0], sourceSequence: 99 }],
      },
    },
    {
      label: "stale workspace",
      value: receipt(3),
    },
    {
      label: "missing workspace",
      value: { workspaces: [], entries: receipt().entries },
    },
  ];
  for (const item of cases) {
    assert.throws(
      () =>
        validateProjectionReceipt(
          item.value as never,
          planValue
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "invalid_context",
      item.label
    );
  }
});

test("renders a consumed Reader page without its body", () => {
  const artifactHash = `sha256:${"d".repeat(64)}`;
  const pageContent = JSON.stringify({
    artifactRef: "ctx-artifact:page",
    contentHash: artifactHash,
    page: { offset: 0, endOffset: 10, content: "x".repeat(500) },
  });
  const source: MindMessage = {
    id: "msg_page",
    role: "tool",
    toolCallId: "call_read",
    content: pageContent,
    createdAt: 1,
    metadata: {
      toolResultStatus: "completed",
      toolName: "context__read",
      contextArtifactPage: true,
      artifactId: "ctx-artifact:page",
      contentHash: artifactHash,
      pageOffset: 0,
      pageEndOffset: 10,
    },
  };
  const entry = {
    sourceMessageId: "msg_page",
    sourceSequence: 1,
    sourceContentHash: projectedContentHashOf(pageContent),
    presentation: "reference" as const,
    artifactRef: "ctx-artifact:page",
    artifactContentHash: artifactHash,
    pageRange: { offset: 0, endOffset: 10 },
    consumedAfterSequence: 2,
    readTool: "context__read",
  };
  const parsed = JSON.parse(
    renderProjectedToolContent(entry, source)
  ) as Record<string, unknown>;
  assert.equal(parsed.consumed, true);
  assert.deepEqual(parsed.pageRange, { offset: 0, endOffset: 10 });
  assert.equal(parsed.contentHash, artifactHash);
  assert.equal(parsed.preview, undefined);
  const distilled = JSON.parse(
    renderProjectedToolContent(
      {
        ...entry,
        presentation: "distilled",
        workspaceId: "wsp_1",
        workspaceRevision: 1,
        findings: [
          {
            id: "f1",
            statement: "Consumed conclusion",
            kind: "extracted",
            evidenceRefs: ["ctx-artifact:page"],
          },
        ],
        constraints: [],
      },
      source
    )
  ) as Record<string, unknown>;
  assert.equal(distilled.consumed, true);
  assert.deepEqual(distilled.findings, [
    {
      id: "f1",
      statement: "Consumed conclusion",
      kind: "extracted",
      evidenceRefs: ["ctx-artifact:page"],
    },
  ]);
  for (const changed of [
    { pageRange: { offset: 1, endOffset: 10 } },
    { artifactRef: "ctx-artifact:other" },
    { artifactContentHash: `sha256:${"f".repeat(64)}` },
  ]) {
    assert.throws(
      () => renderProjectedToolContent({ ...entry, ...changed }, source),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "invalid_context"
    );
  }
  assert.throws(
    () =>
      renderProjectedToolContent(entry, {
        ...source,
        metadata: { toolResultStatus: "completed" },
      }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "invalid_context"
  );
});

test("receipt binds the consumed page sequence", () => {
  const pageHash = `sha256:${"d".repeat(64)}`;
  const pagePlan: ContextProjectionPlan = {
    version: 1,
    entries: [
      {
        sourceMessageId: "msg_page",
        sourceSequence: 1,
        sourceContentHash: LARGE_HASH,
        presentation: "reference",
        artifactRef: "ctx-artifact:page",
        artifactContentHash: pageHash,
        pageRange: { offset: 0, endOffset: 10 },
        consumedAfterSequence: 5,
        readTool: "context__read",
        workspaceId: "wsp_1",
        workspaceRevision: 1,
      },
    ],
  };
  const receipt = {
    workspaces: [{ workspaceId: "wsp_1", revision: 1 }],
    entries: [
      {
        sourceMessageId: "msg_page",
        artifactRef: "ctx-artifact:page",
        contentHash: LARGE_HASH,
        sourceSequence: 1,
        artifactContentHash: pageHash,
        pageRange: { offset: 0, endOffset: 10 },
        consumedAfterSequence: 5,
      },
    ],
  };
  validateProjectionReceipt(receipt, pagePlan);
  assert.throws(
    () =>
      validateProjectionReceipt(
        {
          ...receipt,
          entries: [
            {
              ...receipt.entries[0],
              consumedAfterSequence: 6,
            },
          ],
        },
        pagePlan
      ),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "invalid_context"
  );
});

test("renders original and full-preview views deterministically", () => {
  const source: MindMessage = {
    id: "msg_tool",
    role: "tool",
    toolCallId: "call_1",
    content: "hello",
    createdAt: 1002,
    metadata: { toolResultStatus: "completed" },
  };
  const helloHash =
    "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
  const original = {
    sourceMessageId: "msg_tool",
    sourceSequence: 3,
    sourceContentHash: helloHash,
    presentation: "original" as const,
    artifactRef: "ctx-artifact:test",
  };
  assert.equal(renderProjectedToolContent(original, source), "hello");
  const reference = {
    ...original,
    presentation: "reference" as const,
    readTool: "context__read",
  };
  const parsed = JSON.parse(
    renderProjectedToolContent(reference, source)
  ) as Record<string, unknown>;
  assert.equal(parsed.preview, "hello");
  assert.equal(parsed.previewTruncated, false);
  assert.equal(parsed.externalExecutionId, undefined);
  assert.throws(
    () =>
      renderProjectedToolContent(
        { ...reference, sourceContentHash: ZERO_HASH },
        source
      ),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "invalid_context"
  );
});

test("empty, original, and out-of-range plans are handled", async () => {
  const harness = await createHarness();
  try {
    const empty = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        projection: { version: 1, entries: [] },
      })
    );
    assert.deepEqual(empty.trace.projection, {
      entries: 0,
      applied: 0,
      referenceViews: 0,
      distilledViews: 0,
      sourceTokens: 0,
      projectedTokens: 0,
      savedTokens: 0,
      receipt: { workspaces: [], entries: [] },
    });
    const absent = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        projection: plan({
          sourceMessageId: "msg_compacted",
          sourceSequence: 4,
        }),
      })
    );
    assert.equal(absent.trace.projection?.applied, 0);
    const original = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        projection: plan({ presentation: "original" }),
      })
    );
    assert.equal(
      original.request.messages.find((message) => message.id === "msg_tool")
        ?.content,
      LARGE_CONTENT
    );
    assert.equal(original.trace.projection?.applied, 0);
    await expectContextError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          projection: plan({ sourceSequence: 99 }),
        })
      ),
      "invalid_context",
      "sequence outside group"
    );
    await expectContextError(
      harness.engine.buildRequest(
        buildInput(harness.session.id, {
          projection: plan({
            presentation: "distilled",
            workspaceId: "wsp_1",
            workspaceRevision: 1,
            findings: Array.from({ length: 6 }, (_, index) => ({
              id: `f${index}`,
              statement: "x".repeat(2_000),
              kind: "extracted" as const,
              evidenceRefs: [],
            })),
            constraints: Array.from({ length: 6 }, (_, index) => ({
              id: `c${index}`,
              text: "y".repeat(2_000),
              evidenceRefs: [],
            })),
          }),
        })
      ),
      "invalid_context",
      "oversized view"
    );
  } finally {
    await harness.cleanup();
  }
});

test("counts projection only for the final selected history", async () => {
  const second = "abcdefghij".repeat(100);
  const harness = await createHarness([
    { id: "msg_user_1", role: "user", content: "first", createdAt: 1 },
    assistantToolCall("msg_assistant_1", "call_1", undefined, {
      content: "hello",
    }),
    toolResultMessage("msg_tool_1", "call_1", undefined, {
      content: LARGE_CONTENT,
      metadata: { toolResultStatus: "completed" },
    }),
    { id: "msg_user_2", role: "user", content: "go", createdAt: 4 },
    assistantToolCall("msg_assistant_2", "call_2", undefined, {
      content: "hello",
    }),
    toolResultMessage("msg_tool_2", "call_2", undefined, {
      content: second,
      metadata: { toolResultStatus: "completed" },
    }),
  ]);
  try {
    const planValue: ContextProjectionPlan = {
      version: 1,
      entries: [
        {
          sourceMessageId: "msg_tool_1",
          sourceSequence: 3,
          sourceContentHash: LARGE_HASH,
          presentation: "reference",
          artifactRef: "ctx-artifact:first",
          readTool: "context__read",
        },
        {
          sourceMessageId: "msg_tool_2",
          sourceSequence: 6,
          sourceContentHash:
            "sha256:c49bba59ccc72847b869b364a909a52606e91412eccdc570032df23b181fdfa9",
          presentation: "reference",
          artifactRef: "ctx-artifact:second",
          readTool: "context__read",
        },
      ],
    };
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        profile: { ...profile(), maxHistoryMessages: 3 },
        projection: planValue,
      })
    );
    assert.equal(result.request.messages.some((message) => message.id === "msg_tool_1"), false);
    assert.equal(result.trace.projection?.applied, 1);
    assert.equal(result.trace.cost?.projection.referenceViews, 1);
    assert.equal(
      result.trace.cost?.projection.sourceTokens,
      result.trace.projection?.sourceTokens
    );
    assert.equal(
      result.trace.cost?.projection.projectedTokens,
      result.trace.projection?.projectedTokens
    );
  } finally {
    await harness.cleanup();
  }
});

test("projects one result without changing its sibling", async () => {
  const harness = await createHarness([
    { id: "msg_user", role: "user", content: "go", createdAt: 1000 },
    {
      ...assistantToolCall("msg_assistant", "call_1", undefined, {
        content: "hello",
      }),
      toolCalls: [
        { id: "call_1", name: "inspect", arguments: {} },
        { id: "call_2", name: "inspect", arguments: {} },
      ],
    },
    toolResultMessage("msg_tool", "call_1", undefined, {
      content: LARGE_CONTENT,
      metadata: { toolResultStatus: "completed" },
    }),
    toolResultMessage("msg_tool_2", "call_2", undefined, {
      content: "small body",
      metadata: { toolResultStatus: "completed" },
    }),
  ]);
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, { projection: plan() })
    );
    assert.equal(result.trace.projection?.applied, 1);
    assert.equal(
      result.request.messages.find(
        (message) => message.id === "msg_tool_2"
      )?.content,
      "small body"
    );
  } finally {
    await harness.cleanup();
  }
});
