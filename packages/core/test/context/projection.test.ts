import assert from "node:assert/strict";
import test from "node:test";

import type { ContextError } from "@ludensagent/core/context/errors.ts";
import type { ContextProjectionPlan } from "@ludensagent/core/context/types.ts";
import { createContextValidator } from "@ludensagent/core/context/validator.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import { sameMessageCopy } from "@ludensagent/core/session/checkpoint-manager.ts";
import {
  assistantToolCall,
  toolResultMessage,
} from "../session/helpers.ts";
import {
  ASSISTANT_HASH,
  LARGE_CONTENT,
  LARGE_HASH,
  ZERO_HASH,
  buildInput,
  createHarness,
  defaultMessages,
  estimator,
  expectContextError,
  plan,
  profile,
} from "./projection-helpers.ts";

test("reference projection replaces only the tool body and stays bounded", async () => {
  const harness = await createHarness();
  try {
    const baseline = await harness.engine.buildRequest(
      buildInput(harness.session.id)
    );
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, { projection: plan() })
    );
    const source = {
      id: "msg_tool",
      role: "tool" as const,
      toolCallId: "call_1",
      createdAt: 1002,
      content: LARGE_CONTENT,
      metadata: {
        toolResultStatus: "completed" as const,
        externalExecutionId: "exec_1",
      },
    };
    const projected = result.request.messages.find(
      (message) => message.id === "msg_tool"
    );
    assert.ok(projected !== undefined);
    assert.notEqual(projected.content, LARGE_CONTENT);
    const parsed = JSON.parse(projected.content ?? "") as Record<string, unknown>;
    assert.equal(parsed.presentation, "reference");
    assert.equal(parsed.contentHash, LARGE_HASH);
    assert.equal(parsed.artifactRef, "ctx-artifact:test");
    assert.equal(parsed.status, "completed");
    assert.equal(parsed.externalExecutionId, "exec_1");
    assert.equal(parsed.readWith, "context__read");
    assert.equal(parsed.preview, LARGE_CONTENT.slice(0, 400) + "...");
    assert.equal(parsed.previewTruncated, true);
    assert.deepEqual(parsed.coverage, {
      complete: false,
      reason: "body_not_presented",
    });
    assert.ok(
      sameMessageCopy(projected, {
        ...source,
        content: projected.content,
      })
    );
    assert.equal(
      result.trace.projection?.applied,
      1,
      "one tool body is projected"
    );
    assert.ok((result.trace.projection?.savedTokens ?? 0) > 0);
    assert.ok(
      result.breakdown.history < baseline.breakdown.history,
      "selection budget uses the projected body"
    );
    const cost = result.trace.cost;
    assert.ok(cost !== undefined);
    assert.equal(cost.total, result.breakdown.total);
    assert.equal(
      cost.fixed,
      result.breakdown.system +
        result.breakdown.runtime +
        result.breakdown.tools
    );
    assert.equal(
      cost.fixed +
        cost.protocol +
        cost.workspace +
        cost.readBodies +
        cost.recent +
        cost.otherDynamic,
      cost.total
    );
    assert.ok(cost.protocol > 0);
    assert.ok(cost.readBodies > 0);
    assert.equal(
      cost.workspace + cost.otherDynamic,
      result.breakdown.dynamic
    );
    assert.equal(cost.projection.referenceViews, 1);
    assert.equal(cost.projection.distilledViews, 0);
    assert.equal(
      cost.projection.savedTokens,
      result.trace.projection?.savedTokens
    );
    assert.equal(
      cost.projection.sourceTokens - cost.projection.projectedTokens,
      cost.projection.savedTokens
    );

    const transcript = await harness.manager.getTranscriptEntries(
      harness.session.id
    );
    assert.equal(
      transcript.find((entry) => entry.message.id === "msg_tool")?.message
        .content,
      LARGE_CONTENT,
      "the original transcript body is never rewritten"
    );
  } finally {
    await harness.cleanup();
  }
});

test("projecting a historical tool result preserves the discounted reasoning cost", async (t) => {
  const [previousUser, call, result] = defaultMessages();
  const harness = await createHarness([
    previousUser,
    { ...call, reasoningContent: "1".repeat(4_000) },
    result,
    { ...previousUser, id: "msg_current_user" },
  ]);
  t.after(harness.cleanup);
  const built = await harness.engine.buildRequest(buildInput(harness.session.id, {
    profile: { ...profile(), budget: { maxInputTokens: 1_000, maxOutputTokens: 100 } },
    projection: plan(),
  }));
  assert.deepEqual(built.request.messages.slice(2).map(({ id }) => id), [
    "msg_user", "msg_assistant", "msg_tool", "msg_current_user",
  ]);
  assert.equal(built.trace.projection?.applied, 1);
});

test("separates focus workspace tokens from observation tokens", async () => {
  const harness = await createHarness();
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        focus: {
          goal: { id: "goal_1", description: "reach safety" },
        },
        signals: [
          {
            id: "signal_1",
            kind: "observation",
            summary: "north is blocked",
            source: "adapter",
            createdAt: 1_000,
          },
        ],
      })
    );
    const cost = result.trace.cost;
    assert.ok(cost !== undefined);
    assert.ok(cost.workspace > 0);
    assert.ok(cost.otherDynamic > 0);
    assert.equal(
      cost.workspace + cost.otherDynamic,
      result.breakdown.dynamic
    );
  } finally {
    await harness.cleanup();
  }
});

test("distilled projection carries retained conclusions without the workspace revision", async () => {
  const harness = await createHarness();
  try {
    const result = await harness.engine.buildRequest(
      buildInput(harness.session.id, {
        projection: plan({
          presentation: "distilled",
          workspaceId: "wsp_1",
          workspaceRevision: 4,
          findings: [
            {
              id: "finding_1",
              statement: "the source lists ten digits",
              kind: "extracted",
              evidenceRefs: ["ctx-artifact:test"],
            },
          ],
          constraints: [
            {
              id: "constraint_1",
              text: "do not rescan",
              evidenceRefs: ["ctx-artifact:test"],
            },
          ],
          uncertainties: ["coverage is partial"],
        }),
      })
    );
    const projected = result.request.messages.find(
      (message) => message.id === "msg_tool"
    );
    assert.ok(projected !== undefined);
    const parsed = JSON.parse(projected.content ?? "") as Record<string, unknown>;
    assert.equal(parsed.presentation, "distilled");
    assert.equal(parsed.workspaceId, "wsp_1");
    // The revision stays in the plan entry for verification; rendering it
    // would rewrite the cached history on every workspace advance.
    assert.equal(parsed.workspaceRevision, undefined);
    assert.deepEqual(parsed.findings, [
      {
        id: "finding_1",
        statement: "the source lists ten digits",
        kind: "extracted",
        evidenceRefs: ["ctx-artifact:test"],
      },
    ]);
    assert.deepEqual(parsed.constraints, [
      {
        id: "constraint_1",
        text: "do not rescan",
        evidenceRefs: ["ctx-artifact:test"],
      },
    ]);
    assert.deepEqual(parsed.uncertainties, ["coverage is partial"]);
    assert.equal(parsed.readWith, "context__read");
    assert.equal(result.trace.projection?.applied, 1);
  } finally {
    await harness.cleanup();
  }
});

test("projection rejects untrusted sources and malformed plans", async () => {
  const harness = await createHarness();
  try {
    const cases: Array<{
      label: string;
      input: ContextProjectionPlan;
      code: ContextError["code"];
    }> = [
      {
        label: "wrong source hash",
        input: plan({ sourceContentHash: ZERO_HASH }),
        code: "invalid_context",
      },
      {
        label: "assistant source",
        input: plan({
          sourceMessageId: "msg_assistant",
          sourceSequence: 2,
          sourceContentHash: ASSISTANT_HASH,
        }),
        code: "invalid_context",
      },
      {
        label: "duplicate source",
        input: { ...plan(), entries: [...plan().entries, ...plan().entries] },
        code: "invalid_request",
      },
      {
        label: "distilled without workspace",
        input: plan({
          presentation: "distilled",
          findings: [
            {
              id: "finding_1",
              statement: "x",
              kind: "extracted",
              evidenceRefs: [],
            },
          ],
        }),
        code: "invalid_request",
      },
      {
        label: "invalid reader tool",
        input: plan({ readTool: "Bad Tool" }),
        code: "invalid_request",
      },
      {
        label: "unknown version",
        input: { ...plan(), version: 2 } as unknown as ContextProjectionPlan,
        code: "invalid_request",
      },
    ];
    for (const item of cases) {
      await expectContextError(
        harness.engine.buildRequest(
          buildInput(harness.session.id, { projection: item.input })
        ),
        item.code,
        item.label
      );
    }

    const failedHarness = await createHarness([
      { id: "msg_user", role: "user", content: "go", createdAt: 1000 },
      assistantToolCall("msg_assistant", "call_1", undefined, {
        content: "hello",
      }),
      toolResultMessage("msg_tool", "call_1", undefined, {
        content: LARGE_CONTENT,
        metadata: { toolResultStatus: "failed" },
      }),
    ]);
    try {
      await expectContextError(
        failedHarness.engine.buildRequest(
          buildInput(failedHarness.session.id, { projection: plan() })
        ),
        "invalid_context",
        "failed source"
      );
    } finally {
      await failedHarness.cleanup();
    }

    const incompleteHarness = await createHarness([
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
    ]);
    try {
      await expectContextError(
        incompleteHarness.engine.buildRequest(
          buildInput(incompleteHarness.session.id, { projection: plan() })
        ),
        "invalid_context",
        "incomplete group"
      );
    } finally {
      await incompleteHarness.cleanup();
    }
  } finally {
    await harness.cleanup();
  }
});

test("validator accepts only the deterministic projection content", async () => {
  const harness = await createHarness();
  try {
    const planValue = plan();
    const built = await harness.engine.buildRequest(
      buildInput(harness.session.id, { projection: planValue })
    );
    const validationInput = {
      sessionId: harness.session.id,
      request: built.request,
      turnId: "turn_1",
      trigger: { type: "user_input" as const, content: "go" },
      focus: {},
      profile: profile(),
      dynamicEntries: [],
      documentRefs: [],
      projection: planValue,
    };
    const valid = await harness.engine.validate(validationInput);
    assert.equal(valid.valid, true, valid.issues.join("; "));

    const forged = {
      ...built.request,
      messages: built.request.messages.map((message) =>
        message.id === "msg_tool"
          ? { ...message, content: "forged body" }
          : message
      ),
    };
    const invalid = await harness.engine.validate({
      ...validationInput,
      request: forged,
    });
    assert.equal(invalid.valid, false);
    assert.ok(
      invalid.issues.some((issue) =>
        issue.includes("does not match its deterministic projection")
      ),
      invalid.issues.join("; ")
    );

    const changedMetadata = {
      ...built.request,
      messages: built.request.messages.map((message) =>
        message.id === "msg_tool"
          ? {
              ...message,
              metadata: {
                ...message.metadata,
                contextArtifactPage: true,
              },
            }
          : message
      ),
    };
    const metadataResult = await harness.engine.validate({
      ...validationInput,
      request: changedMetadata,
    });
    assert.equal(metadataResult.valid, false);
    assert.ok(
      metadataResult.issues.some((issue) =>
        issue.includes("does not match its deterministic projection")
      )
    );

    const changedOrdinary = {
      ...built.request,
      messages: built.request.messages.map((message) =>
        message.id === "msg_user"
          ? { ...message, content: "changed" }
          : message
      ),
    };
    const ordinary = await harness.engine.validate({
      ...validationInput,
      request: changedOrdinary,
    });
    assert.equal(ordinary.valid, false);
    assert.ok(
      ordinary.issues.some((issue) =>
        issue.includes("content does not match the transcript")
      )
    );

    const rejecting = createContextValidator({
      sessions: harness.manager,
      tokenEstimator: estimator,
      validateModelRequest,
      projectionVerifier: {
        async verify() {
          throw new Error("stale workspace revision");
        },
      },
    });
    const rejected = await rejecting.validate(validationInput);
    assert.equal(rejected.valid, false);
    assert.ok(
      rejected.issues.some((issue) =>
        issue.includes("projection verification failed")
      )
    );

    const unavailable = createContextValidator({
      sessions: harness.manager,
      tokenEstimator: estimator,
      validateModelRequest,
    });
    const unavailableResult = await unavailable.validate(validationInput);
    assert.equal(unavailableResult.valid, false);
    assert.ok(
      unavailableResult.issues.some((issue) =>
        issue.includes("projection verification is unavailable")
      )
    );
  } finally {
    await harness.cleanup();
  }
});
