import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createContextArtifactAccess,
  type ContextArtifactAccess,
  type ContextArtifactAdmissionInput,
  type ContextArtifactLimits,
} from "@ludensagent/core/context-state/index.ts";
import {
  contentHashOf,
  encodeArtifactId,
} from "@ludensagent/core/context-state/artifact-access.ts";
import {
  ContextArtifactError,
  isContextArtifactError,
} from "@ludensagent/core/context-state/errors.ts";
import { createContextStateTools } from "@ludensagent/core/context-state/tools.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import {
  assistantToolCall,
  createClock,
  createIds,
  createInMemoryHarness,
  toolResultMessage,
  userMessage,
} from "../session/helpers.ts";
import { testContext, toolCall } from "../tools/helpers.ts";

const DEFAULT_LIMITS = {
  minArtifactChars: 0,
  maxPageChars: 8_000,
  maxResponseChars: 12_000,
};

/** Independent expected value: SHA-256 over UTF-8, not the implementation. */
function expectedContentHash(content: string): string {
  const digest = createHash("sha256")
    .update(content, "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

test("uses the documented SHA-256 content hash", () => {
  assert.equal(
    contentHashOf("hello"),
    "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
  );
});

let worldCounter = 0;

interface SeededResult {
  sessionId: string;
  toolMessageId: string;
  toolCallId: string;
  firstSequence: number;
  content: string;
  message: MindMessage;
}

async function seedResult(
  manager: SessionManager,
  content: string,
  options: {
    metadata?: Record<string, unknown>;
    status?: "completed" | "running" | "failed" | "cancelled";
    messageId?: string;
  } = {}
): Promise<SeededResult> {
  worldCounter += 1;
  const session = await manager.create(`world_${worldCounter}`);
  const callId = "call_1";
  await manager.appendMessages(session.id, [
    userMessage("msg_user", session.id),
    assistantToolCall("msg_assistant", callId, session.id),
  ]);
  const toolMessageId = options.messageId ?? "msg_tool";
  const message = toolResultMessage(toolMessageId, callId, session.id, {
    content,
    metadata: {
      sessionId: session.id,
      toolResultStatus: options.status ?? "completed",
      ...(options.metadata ?? {}),
    },
  });
  const appended = await manager.appendMessages(session.id, [message]);
  return {
    sessionId: session.id,
    toolMessageId,
    toolCallId: callId,
    firstSequence: appended.firstSequence,
    content,
    message,
  };
}

async function seedAdditionalResult(
  manager: SessionManager,
  sessionId: string,
  content: string,
  callId: string,
  messageId: string
): Promise<SeededResult> {
  const message = toolResultMessage(messageId, callId, sessionId, {
    content,
    metadata: { sessionId, toolResultStatus: "completed" },
  });
  const appended = await manager.appendMessages(sessionId, [
    assistantToolCall(`${callId}_assistant`, callId, sessionId),
    message,
  ]);
  return {
    sessionId,
    toolMessageId: messageId,
    toolCallId: callId,
    firstSequence: appended.firstSequence + 1,
    content,
    message,
  };
}

function admissionOf(
  seeded: SeededResult,
  override?: {
    id: string;
    content: string;
    metadata?: Record<string, unknown>;
  }
): ContextArtifactAdmissionInput {
  const message: MindMessage =
    override === undefined
      ? seeded.message
      : {
          ...seeded.message,
          id: override.id,
          content: override.content,
          metadata: {
            ...(seeded.message.metadata ?? {}),
            ...(override.metadata ?? {}),
          },
        };
  return {
    sessionId: seeded.sessionId,
    turnId: "turn_1",
    runId: "run_1",
    firstSequence: seeded.firstSequence,
    calls: [toolCall(seeded.toolCallId, "test__big")],
    results: [
      {
        callId: seeded.toolCallId,
        status:
          (message.metadata?.toolResultStatus as
            | "completed"
            | "running"
            | "failed"
            | "cancelled") ?? "completed",
        content: message.content ?? "",
      },
    ],
    messages: [message],
    deferred: 0,
  };
}

async function expectArtifactError(
  promise: Promise<unknown>,
  code: string,
  label?: string
): Promise<void> {
  const message = label ?? `expected ${code}`;
  await assert.rejects(promise, (error: unknown) => {
    assert.equal(isContextArtifactError(error), true, message);
    assert.equal(
      (error as { code: string }).code,
      code,
      message
    );
    return true;
  });
}

function accessFor(
  manager: SessionManager,
  limits: Partial<ContextArtifactLimits> = {}
): ContextArtifactAccess {
  return createContextArtifactAccess({
    sessions: manager,
    clock: createClock(),
    limits: { ...DEFAULT_LIMITS, ...limits },
  });
}

async function refOf(
  access: ContextArtifactAccess,
  seeded: SeededResult
): Promise<string> {
  const descriptor = await access.describe(
    {
      artifactRef: encodeArtifactId(
        seeded.sessionId,
        seeded.toolMessageId,
        expectedContentHash(seeded.content)
      ),
    },
    { sessionId: seeded.sessionId }
  );
  return descriptor.id;
}

test("admits a persisted result and reads the exact body", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = Array.from(
    { length: 200 },
    (_, index) => `record-${index}:${"x".repeat(8)}`
  ).join("\n");
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager);

  assert.deepEqual(await access.admit(admissionOf(seeded)), {
    accepted: 1,
    skipped: 0,
    issues: [],
  });

  const artifactRef = await refOf(access, seeded);
  const descriptor = await access.describe(
    { artifactRef },
    { sessionId: seeded.sessionId }
  );
  assert.equal(descriptor.contentHash, expectedContentHash(content));
  assert.equal(descriptor.source.messageId, seeded.toolMessageId);
  assert.equal(descriptor.source.status, "completed");
  assert.equal(descriptor.completeness, "complete");
  // The fixture is ASCII, so its UTF-8 byte length equals its code-unit length.
  assert.equal(descriptor.byteLength, content.length);

  const page = await access.read(
    { artifactRef },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.contentHash, expectedContentHash(content));
  assert.equal(page.source.messageId, seeded.toolMessageId);
  assert.equal(page.object.complete, true);
  assert.equal(page.page.content, content);
  assert.equal(page.coverage.complete, true);
  assert.equal(page.nextCursor, undefined);
  assert.ok(JSON.stringify(page).length <= 12_000);
});

test("pages reconstruct the whole object and bind cursors", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "0123456789".repeat(10);
  const first = await seedResult(harness.manager, content);
  const second = await seedAdditionalResult(
    harness.manager,
    first.sessionId,
    `${content}extra`,
    "call_2",
    "msg_tool_2"
  );
  const access = accessFor(harness.manager, {
    maxPageChars: 12,
    maxResponseChars: 4_096,
  });
  await access.admit(admissionOf(first));
  await access.admit(admissionOf(second));
  const firstRef = await refOf(access, first);
  const secondRef = await refOf(access, second);

  const pieces: string[] = [];
  let cursor: string | undefined;
  let guard = 0;
  do {
    const page = await access.read(
      {
        artifactRef: firstRef,
        ...(cursor === undefined ? { maxChars: 12 } : { cursor }),
      },
      { sessionId: first.sessionId }
    );
    pieces.push(page.page.content);
    assert.ok(page.page.length <= 12);
    assert.ok(page.page.endOffset > page.page.offset);
    cursor = page.nextCursor;
    guard += 1;
  } while (cursor !== undefined && guard < 20);
  assert.equal(guard, 9);
  assert.equal(pieces.join(""), content);

  const firstPage = await access.read(
    { artifactRef: firstRef, maxChars: 12 },
    { sessionId: first.sessionId }
  );
  await expectArtifactError(
    access.read(
      { artifactRef: secondRef, cursor: firstPage.nextCursor },
      { sessionId: first.sessionId }
    ),
    "invalid_cursor"
  );
});

test("keeps Unicode and escaped JSON boundaries stable", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = '["quoted\\n", "emoji 😀🚀", {"k":"v"}]'.repeat(8);
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager, {
    maxPageChars: 5,
    maxResponseChars: 4_096,
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);

  const expected = Array.from(content);
  const pieces: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await access.read(
      {
        artifactRef,
        ...(cursor === undefined ? { maxChars: 5 } : { cursor }),
      },
      { sessionId: seeded.sessionId }
    );
    pieces.push(page.page.content);
    assert.equal(page.contentHash, expectedContentHash(content));
    assert.equal(Array.from(page.page.content).length, page.page.length);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.equal(pieces.join(""), expected.join(""));
});

test("shrinks a page for the response budget and still progresses", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = '"'.repeat(400);
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager, {
    maxPageChars: 400,
    maxResponseChars: 1_200,
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);

  const page = await access.read(
    { artifactRef, maxChars: 400 },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.page.truncatedByBudget, true);
  assert.ok(page.page.length < 400);
  assert.ok(JSON.stringify(page).length <= 1_200);
  assert.equal(page.coverage.reason, "response_budget");
  assert.ok(page.nextCursor !== undefined);

  const next = await access.read(
    { artifactRef, cursor: page.nextCursor },
    { sessionId: seeded.sessionId }
  );
  assert.equal(next.page.offset, page.page.endOffset);
  assert.ok(next.page.endOffset > page.page.endOffset);
});

test("enforces the response token budget", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "a".repeat(8_000);
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager, {
    maxPageChars: 8_000,
    maxResponseChars: 12_000,
    maxResponseTokens: 500,
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);

  const page = await access.read(
    { artifactRef, maxChars: 8_000 },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.page.truncatedByBudget, true);
  assert.ok(page.page.length < 8_000);
  assert.ok(page.page.length > 0);
  assert.ok(page.page.estimatedTokens > 0);
  assert.ok(JSON.stringify(page).length <= 12_000);
  assert.ok(page.nextCursor !== undefined);
});

test("reports structural facts for partial, running, and failed sources", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const cases = [
    {
      name: "completed",
      status: "completed" as const,
      metadata: {},
      completeness: "complete",
      sourceStatus: "completed",
    },
    {
      name: "truncated",
      status: "completed" as const,
      metadata: { truncated: true },
      completeness: "partial",
      sourceStatus: "completed",
    },
    {
      name: "running",
      status: "running" as const,
      metadata: { externalExecutionId: "exec_9" },
      completeness: "unknown",
      sourceStatus: "running",
    },
    {
      name: "failed",
      status: "failed" as const,
      metadata: { errorCode: "tool_failed" },
      completeness: "complete",
      sourceStatus: "failed",
    },
  ];
  for (const item of cases) {
    const content = `payload:${item.name}`.repeat(80);
    const seeded = await seedResult(harness.manager, content, {
      status: item.status,
      metadata: item.metadata,
      messageId: `msg_${item.name}`,
    });
    const access = accessFor(harness.manager);
    await access.admit(admissionOf(seeded));
    const descriptor = await access.describe(
      {
        artifactRef: encodeArtifactId(
          seeded.sessionId,
          seeded.toolMessageId,
          expectedContentHash(content)
        ),
      },
      { sessionId: seeded.sessionId }
    );
    assert.equal(descriptor.completeness, item.completeness, item.name);
    assert.equal(descriptor.source.status, item.sourceStatus, item.name);
    if (item.name === "running") {
      assert.equal(descriptor.source.externalExecutionId, "exec_9");
    }
  }
});

test("rejects cross-session, hash, range, and malformed references", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "secret-payload".repeat(80);
  const seeded = await seedResult(harness.manager, content);
  const other = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager);
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);

  await expectArtifactError(
    access.read({ artifactRef }, { sessionId: other.sessionId }),
    "access_denied"
  );
  await expectArtifactError(
    access.read(
      { artifactRef, contentHash: `sha256:${"0".repeat(64)}` },
      { sessionId: seeded.sessionId }
    ),
    "hash_mismatch"
  );
  await expectArtifactError(
    access.read(
      {
        artifactRef: encodeArtifactId(
          seeded.sessionId,
          seeded.toolMessageId,
          `sha256:${"1".repeat(64)}`
        ),
      },
      { sessionId: seeded.sessionId }
    ),
    "hash_mismatch"
  );
  await expectArtifactError(
    access.read(
      { artifactRef, offset: content.length + 1 },
      { sessionId: seeded.sessionId }
    ),
    "range_invalid"
  );
  await expectArtifactError(
    access.read(
      { artifactRef, offset: 0, cursor: "abc" },
      { sessionId: seeded.sessionId }
    ),
    "invalid_request"
  );
  await expectArtifactError(
    access.read(
      { artifactRef, cursor: "not-a-cursor" },
      { sessionId: seeded.sessionId }
    ),
    "invalid_cursor"
  );
  await expectArtifactError(
    access.read(
      { artifactRef: "ctx-artifact:not-json" },
      { sessionId: seeded.sessionId }
    ),
    "invalid_request"
  );
  await expectArtifactError(
    access.read(
      {
        artifactRef: encodeArtifactId(
          seeded.sessionId,
          "msg_missing",
          expectedContentHash("missing")
        ),
      },
      { sessionId: seeded.sessionId }
    ),
    "artifact_not_found"
  );
  await expectArtifactError(
    access.read(
      {
        artifactRef: encodeArtifactId(
          seeded.sessionId,
          "msg_user",
          expectedContentHash("hello")
        ),
      },
      { sessionId: seeded.sessionId }
    ),
    "artifact_unavailable"
  );
});

test("admits idempotently, reports conflicts, and skips non-artifacts", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "artifact-body".repeat(100);
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager);

  assert.deepEqual(await access.admit(admissionOf(seeded)), {
    accepted: 1,
    skipped: 0,
    issues: [],
  });
  assert.deepEqual(await access.admit(admissionOf(seeded)), {
    accepted: 1,
    skipped: 0,
    issues: [],
  });

  const conflicting = await access.admit(
    admissionOf(seeded, {
      id: seeded.toolMessageId,
      content: `${content}-different`,
    })
  );
  assert.equal(conflicting.issues.length, 1);
  assert.equal(conflicting.issues[0].code, "artifact_conflict");

  const below = await seedResult(harness.manager, "short", {
    messageId: "msg_short",
  });
  const thresholdAccess = accessFor(harness.manager, {
    minArtifactChars: 10,
  });
  assert.deepEqual(await thresholdAccess.admit(admissionOf(below)), {
    accepted: 0,
    skipped: 1,
    issues: [],
  });

  const pageResult = await access.admit(
    admissionOf(seeded, {
      id: "msg_page",
      content: "read-page".repeat(100),
      metadata: { contextArtifactPage: true },
    })
  );
  assert.deepEqual(pageResult, { accepted: 0, skipped: 1, issues: [] });
});

test("an evicted descriptor cache does not invalidate a reference", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const first = await seedResult(harness.manager, "first-body".repeat(100), {
    messageId: "msg_first",
  });
  const second = await seedResult(harness.manager, "second-body".repeat(100), {
    messageId: "msg_second",
  });
  const access = accessFor(harness.manager, { maxArtifacts: 1 });
  await access.admit(admissionOf(first));
  const firstRef = await refOf(access, first);
  await access.admit(admissionOf(second));
  const page = await access.read(
    { artifactRef: firstRef },
    { sessionId: first.sessionId }
  );
  assert.equal(page.page.content, first.content);
});

test("re-derives a reference after the access instance is recreated", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "restart-body".repeat(120);
  const seeded = await seedResult(harness.manager, content);
  const first = accessFor(harness.manager);
  await first.admit(admissionOf(seeded));
  const artifactRef = await refOf(first, seeded);

  const recreated = accessFor(harness.manager);
  const page = await recreated.read(
    { artifactRef },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.page.content, content);
});

test("reads a reference from reopened persistent storage", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-artifact-"));
  const ids = createIds();
  const clock = createClock();

  const firstStorage = createFileSessionStorage({ dataDir });
  await firstStorage.init();
  const firstManager = createSessionManager({
    storage: firstStorage,
    clock,
    generateId: ids,
  });
  const seeded = await seedResult(firstManager, "persisted-body".repeat(100));
  const firstAccess = accessFor(firstManager);
  await firstAccess.admit(admissionOf(seeded));
  const artifactRef = await refOf(firstAccess, seeded);
  await firstStorage.close();

  const secondStorage = createFileSessionStorage({ dataDir });
  await secondStorage.init();
  t.after(async () => {
    await secondStorage.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const secondManager = createSessionManager({
    storage: secondStorage,
    clock,
    generateId: ids,
  });
  const secondAccess = accessFor(secondManager);
  const page = await secondAccess.read(
    { artifactRef },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.page.content, seeded.content);
  assert.equal(page.source.messageId, seeded.toolMessageId);
});

test("the reader tool returns a bounded inline page and denies foreign sessions", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "tool-page-body".repeat(100);
  const seeded = await seedResult(harness.manager, content);
  const other = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager, {
    maxPageChars: 40,
    maxResponseChars: 2_048,
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);
  const [tool] = createContextStateTools({ access });
  assert.equal(tool.name, "context__read");
  assert.equal(tool.sideEffect, "none");
  assert.deepEqual(tool.permissions, []);

  const result = await tool.handler(
    { artifactRef, maxChars: 40 },
    {
      ...testContext(),
      sessionId: seeded.sessionId,
      toolCallId: "call_read",
    }
  );
  assert.equal(result.status, "completed");
  assert.equal(result.metadata?.contextArtifactPage, true);
  const page = JSON.parse(result.content) as {
    page: { content: string; offset: number; endOffset: number };
    coverage: { complete: boolean; reason?: string };
    nextCursor?: string;
  };
  assert.equal(page.page.offset, 0);
  assert.ok(page.page.content.length > 0);
  assert.equal(page.coverage.complete, false);
  assert.equal(page.coverage.reason, "page_limit");
  assert.ok(page.nextCursor !== undefined);

  const hashed = await tool.handler(
    {
      artifactRef,
      contentHash: expectedContentHash(content),
      offset: 0,
      maxChars: 20,
    },
    {
      ...testContext(),
      sessionId: seeded.sessionId,
      toolCallId: "call_hashed",
    }
  );
  assert.equal(hashed.status, "completed");

  const continued = await tool.handler(
    { artifactRef, cursor: page.nextCursor },
    {
      ...testContext(),
      sessionId: seeded.sessionId,
      toolCallId: "call_continued",
    }
  );
  assert.equal(continued.status, "completed");

  const denied = await tool.handler(
    { artifactRef },
    {
      ...testContext(),
      sessionId: other.sessionId,
      toolCallId: "call_denied",
    }
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "access_denied");
});

test("validates access construction and bounded limits", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const sessions = harness.manager;
  const cases: Array<{ label: string; deps: unknown }> = [
    { label: "missing sessions", deps: {} },
    { label: "invalid clock", deps: { sessions, clock: 1 } },
    {
      label: "negative min chars",
      deps: { sessions, limits: { minArtifactChars: -1 } },
    },
    {
      label: "zero page chars",
      deps: { sessions, limits: { maxPageChars: 0 } },
    },
    {
      label: "page chars too large",
      deps: { sessions, limits: { maxPageChars: 32_001 } },
    },
    {
      label: "response budget too small",
      deps: {
        sessions,
        limits: { maxPageChars: 100, maxResponseChars: 200 },
      },
    },
    {
      label: "zero artifacts",
      deps: { sessions, limits: { maxArtifacts: 0 } },
    },
    {
      label: "ref chars too small",
      deps: { sessions, limits: { maxRefChars: 100 } },
    },
    {
      label: "zero response tokens",
      deps: { sessions, limits: { maxResponseTokens: 0 } },
    },
  ];
  for (const item of cases) {
    assert.throws(
      () => createContextArtifactAccess(item.deps as never),
      (error: unknown) => {
        assert.equal(isContextArtifactError(error), true, item.label);
        assert.equal(
          (error as { code: string }).code,
          "invalid_request",
          item.label
        );
        return true;
      },
      item.label
    );
  }
});

test("uses the default clock and token estimator", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(
    harness.manager,
    "defaults-body".repeat(100)
  );
  const access = createContextArtifactAccess({
    sessions: harness.manager,
    limits: DEFAULT_LIMITS,
  });
  await access.admit(admissionOf(seeded));
  const descriptor = await access.describe(
    { artifactRef: await refOf(access, seeded) },
    { sessionId: seeded.sessionId }
  );
  assert.ok(descriptor.createdAt > 0);
  assert.ok(descriptor.estimatedTokens > 0);
});

test("records and enforces the trusted world binding", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "binding-body".repeat(100);
  const seeded = await seedResult(harness.manager, content);
  const access = createContextArtifactAccess({
    sessions: harness.manager,
    clock: createClock(),
    limits: DEFAULT_LIMITS,
    worldBindingKey: "world:overworld",
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);
  const descriptor = await access.describe(
    { artifactRef },
    { sessionId: seeded.sessionId, worldBindingKey: "world:overworld" }
  );
  assert.equal(descriptor.worldBindingKey, "world:overworld");
  await expectArtifactError(
    access.read(
      { artifactRef },
      { sessionId: seeded.sessionId, worldBindingKey: "world:nether" }
    ),
    "access_denied"
  );
  const [tool] = createContextStateTools({
    access,
    worldBindingKey: "world:nether",
  });
  const denied = await tool.handler(
    { artifactRef },
    {
      ...testContext(),
      sessionId: seeded.sessionId,
      toolCallId: "call_world",
    }
  );
  assert.equal(denied.status, "failed");
  assert.equal(denied.metadata?.errorCode, "access_denied");
});

test("rejects malformed request shapes and corrupted references", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "shape-body".repeat(100));
  const access = accessFor(harness.manager);
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);
  const longRef = `ctx-artifact:${"a".repeat(600)}`;
  const versionTwoRef = `ctx-artifact:${Buffer.from(
    JSON.stringify({
      v: 2,
      s: seeded.sessionId,
      m: seeded.toolMessageId,
      h: expectedContentHash(seeded.content),
    })
  ).toString("base64url")}`;

  const cases: Array<{
    label: string;
    promise: Promise<unknown>;
    code: string;
  }> = [
    {
      label: "describe without a ref",
      promise: access.describe(
        {} as never,
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "describe with a bad hash",
      promise: access.describe(
        { artifactRef, contentHash: "bad" },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "read without a ref",
      promise: access.read({} as never, { sessionId: seeded.sessionId }),
      code: "invalid_request",
    },
    {
      label: "read with a bad hash",
      promise: access.read(
        { artifactRef, contentHash: "bad" },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "negative offset",
      promise: access.read(
        { artifactRef, offset: -1 },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "zero max chars",
      promise: access.read(
        { artifactRef, maxChars: 0 },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "empty cursor",
      promise: access.read(
        { artifactRef, cursor: "" },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_cursor",
    },
    {
      label: "overlong ref",
      promise: access.read(
        { artifactRef: longRef },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "ref without the prefix",
      promise: access.read(
        { artifactRef: "not-a-ref" },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "unsupported ref version",
      promise: access.read(
        { artifactRef: versionTwoRef },
        { sessionId: seeded.sessionId }
      ),
      code: "invalid_request",
    },
    {
      label: "describe with an invalid context",
      promise: access.describe(
        { artifactRef },
        { sessionId: 1 as never }
      ),
      code: "invalid_request",
    },
    {
      label: "read with an invalid world binding",
      promise: access.read(
        { artifactRef },
        {
          sessionId: seeded.sessionId,
          worldBindingKey: 1 as never,
        }
      ),
      code: "invalid_request",
    },
  ];
  for (const item of cases) {
    await expectArtifactError(item.promise, item.code, item.label);
  }
});

test("admits nothing after cancellation", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "cancelled-body".repeat(100));
  const access = accessFor(harness.manager);
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(
    await access.admit({
      ...admissionOf(seeded),
      signal: controller.signal,
    }),
    { accepted: 0, skipped: 1, issues: [] }
  );
});

test("reports malformed persisted pairs without admitting them", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "pair-body".repeat(100));
  const access = accessFor(harness.manager);
  const base = admissionOf(seeded);

  await expectArtifactError(access.admit(null as never), "invalid_request");
  await expectArtifactError(
    access.admit({ ...base, messages: [] } as never),
    "invalid_request"
  );

  const wrongCall = await access.admit({
    ...base,
    messages: [{ ...seeded.message, toolCallId: "call_other" }],
  });
  assert.equal(wrongCall.issues[0].code, "invalid_result");

  const wrongRole = await access.admit({
    ...base,
    messages: [
      {
        ...seeded.message,
        role: "user",
      },
    ],
  });
  assert.equal(wrongRole.issues[0].code, "invalid_result");

  const wrongContent = await access.admit({
    ...base,
    results: [{ ...base.results[0], content: "different" }],
  });
  assert.equal(wrongContent.issues[0].code, "invalid_result");

  const resultPageMarker = await access.admit({
    ...base,
    results: [
      {
        ...base.results[0],
        metadata: { contextArtifactPage: true },
      },
    ],
  });
  assert.deepEqual(resultPageMarker, {
    accepted: 0,
    skipped: 1,
    issues: [],
  });
});

test("rejects a mismatched persisted range and still resolves by message id", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "fallback-body".repeat(100);
  const first = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager);
  const mismatched = await access.admit({
    ...admissionOf(first),
    firstSequence: 1,
  });
  assert.equal(mismatched.issues[0].code, "invalid_result");
  assert.equal(mismatched.accepted, 0);

  const descriptor = await access.describe(
    { artifactRef: await refOf(access, first) },
    { sessionId: first.sessionId }
  );
  assert.equal(descriptor.source.sequence, 3);

  // A later admission with the correct sequence is accepted.
  const second = await seedAdditionalResult(
    harness.manager,
    first.sessionId,
    "second-fallback".repeat(100),
    "call_2",
    "msg_tool_2"
  );
  assert.deepEqual(await access.admit(admissionOf(second)), {
    accepted: 1,
    skipped: 0,
    issues: [],
  });
});

test("reports a budget failure when no page can make progress", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "budget-body".repeat(100));
  const access = accessFor(harness.manager, {
    maxPageChars: 1,
    maxResponseChars: 513,
  });
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);

  await expectArtifactError(
    access.read(
      { artifactRef, maxChars: 1 },
      { sessionId: seeded.sessionId }
    ),
    "budget_exceeded"
  );
  await expectArtifactError(
    access.read(
      {
        artifactRef,
        offset: Array.from(seeded.content).length,
      },
      { sessionId: seeded.sessionId }
    ),
    "budget_exceeded"
  );
});

test("records a read-back failure but still admits the in-memory batch", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "degraded-body".repeat(100));
  let failRangeReads = true;
  const flaky: SessionManager = {
    ...harness.manager,
    getTranscriptEntries: async (sessionId, range) => {
      if (range !== undefined && failRangeReads) {
        throw new Error("transcript unavailable");
      }
      return harness.manager.getTranscriptEntries(sessionId, range);
    },
  };
  const access = accessFor(flaky);
  const admitted = await access.admit(admissionOf(seeded));
  assert.equal(admitted.accepted, 1);
  assert.equal(admitted.issues[0].code, "index_failed");

  failRangeReads = false;
  const page = await access.read(
    { artifactRef: await refOf(access, seeded) },
    { sessionId: seeded.sessionId }
  );
  assert.equal(page.page.content, seeded.content);
});

test("reports a conflict when read-back is unavailable", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "conflict-body".repeat(100);
  const seeded = await seedResult(harness.manager, content);
  const flaky: SessionManager = {
    ...harness.manager,
    getTranscriptEntries: async (sessionId, range) => {
      if (range !== undefined) {
        throw new Error("transcript unavailable");
      }
      return harness.manager.getTranscriptEntries(sessionId, range);
    },
  };
  const access = accessFor(flaky);
  await access.admit(admissionOf(seeded));
  const conflict = await access.admit(
    admissionOf(seeded, {
      id: seeded.toolMessageId,
      content: `${content}-different`,
    })
  );
  assert.equal(
    conflict.issues.some((issue) => issue.code === "artifact_conflict"),
    true
  );
});

test("detects inconsistent transcript responses", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const seeded = await seedResult(harness.manager, "tampered-body".repeat(100));

  const wrapped = (
    mode: "hash" | "role" | "id"
  ): SessionManager => ({
    ...harness.manager,
    getTranscriptEntries: async (sessionId, range) => {
      const entries = await harness.manager.getTranscriptEntries(
        sessionId,
        range
      );
      if (range === undefined) {
        return entries;
      }
      return entries.map((entry) => {
        if (mode === "hash") {
          return {
            ...entry,
            message: { ...entry.message, content: "tampered" },
          };
        }
        if (mode === "role") {
          return {
            ...entry,
            message: { ...entry.message, role: "user" as const },
          };
        }
        return {
          ...entry,
          message: { ...entry.message, id: "msg_other" },
        };
      });
    },
  });

  const hashAccess = accessFor(wrapped("hash"));
  const hashRef = await refOf(accessFor(harness.manager), seeded);
  await hashAccess.admit(admissionOf(seeded));
  await expectArtifactError(
    hashAccess.read({ artifactRef: hashRef }, { sessionId: seeded.sessionId }),
    "hash_mismatch"
  );

  const roleAccess = accessFor(wrapped("role"));
  await roleAccess.admit(admissionOf(seeded));
  await expectArtifactError(
    roleAccess.read({ artifactRef: hashRef }, { sessionId: seeded.sessionId }),
    "artifact_unavailable"
  );

  const idAccess = accessFor(wrapped("id"));
  await expectArtifactError(
    idAccess.read({ artifactRef: hashRef }, { sessionId: seeded.sessionId }),
    "artifact_not_found"
  );
});

test("the reader maps cancellation, oversized details, and handler errors", async () => {
  let mode: "abort" | "detail" | "medium" | "circular" | "generic" =
    "abort";
  const access: ContextArtifactAccess = {
    async admit() {
      return { accepted: 0, skipped: 0, issues: [] };
    },
    async describe() {
      throw new Error("describe is not used in this test");
    },
    async read() {
      if (mode === "abort") {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      }
      if (mode === "detail") {
        throw new ContextArtifactError("range_invalid", "x".repeat(500), {
          details: { blob: "y".repeat(2_000) },
        });
      }
      if (mode === "medium") {
        throw new ContextArtifactError("range_invalid", "m".repeat(500), {
          details: { blob: "z".repeat(1_000) },
        });
      }
      if (mode === "circular") {
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        throw new ContextArtifactError("range_invalid", "circular", {
          details: circular,
        });
      }
      throw new Error("unexpected failure");
    },
  };
  const [tool] = createContextStateTools({ access });
  const context = {
    ...testContext(),
    sessionId: "ses_reader",
    toolCallId: "call_read",
  };

  const cancelled = await tool.handler({ artifactRef: "ref" }, context);
  assert.equal(cancelled.status, "cancelled");

  mode = "detail";
  const detailed = await tool.handler({ artifactRef: "ref" }, context);
  assert.equal(detailed.status, "failed");
  assert.equal(detailed.metadata?.errorCode, "range_invalid");
  assert.ok(detailed.content.length <= 1_200);
  assert.ok(JSON.stringify(detailed.metadata).length <= 1_200);

  mode = "medium";
  const medium = await tool.handler({ artifactRef: "ref" }, context);
  assert.equal(medium.status, "failed");
  assert.ok(medium.content.length <= 1_200);
  assert.equal(medium.metadata?.details !== undefined, true);

  mode = "circular";
  const circular = await tool.handler({ artifactRef: "ref" }, context);
  assert.equal(circular.status, "failed");
  assert.equal(circular.metadata?.details, undefined);
  assert.ok(circular.content.length <= 1_200);

  mode = "generic";
  const generic = await tool.handler({ artifactRef: "ref" }, context);
  assert.equal(generic.status, "failed");
  assert.equal(generic.metadata?.errorCode, "handler_error");
});

test("repeated exact reads reuse a verified page and never share mutation", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "abcdefghij".repeat(20);
  const seeded = await seedResult(harness.manager, content);
  const access = accessFor(harness.manager);
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);
  const context = { sessionId: seeded.sessionId };

  const first = await access.read(
    { artifactRef, offset: 0, maxChars: 50 },
    context
  );
  assert.equal(first.page.content, content.slice(0, 50));
  assert.equal(first.cacheHit, false);
  first.page.content = "mutated";

  const second = await access.read(
    { artifactRef, offset: 0, maxChars: 50 },
    context
  );
  assert.equal(second.page.content, content.slice(0, 50));
  assert.equal(second.page.offset, 0);
  assert.equal(second.cacheHit, true);

  const wider = await access.read(
    { artifactRef, offset: 0, maxChars: 60 },
    context
  );
  assert.equal(wider.page.content, content.slice(0, 60));

  const hashed = await access.read(
    {
      artifactRef,
      contentHash: expectedContentHash(content),
      offset: 0,
      maxChars: 50,
    },
    context
  );
  assert.equal(hashed.page.content, content.slice(0, 50));

  for (let offset = 0; offset < 33; offset += 1) {
    const page = await access.read(
      { artifactRef, offset, maxChars: 1 },
      context
    );
    assert.equal(page.page.content, content[offset]);
  }
  const afterEviction = await access.read(
    { artifactRef, offset: 0, maxChars: 1 },
    context
  );
  assert.equal(afterEviction.page.content, content[0]);
  assert.equal(afterEviction.cacheHit, false);
});

test("calibrates page budgets across result sizes", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  for (const size of [100, 8_000, 20_000]) {
    const content = "x".repeat(size);
    const seeded = await seedResult(harness.manager, content);
    const access = accessFor(harness.manager, {
      maxPageChars: 8_000,
      maxResponseChars: 12_000,
    });
    await access.admit(admissionOf(seeded));
    const artifactRef = await refOf(access, seeded);
    const pieces: string[] = [];
    let cursor: string | undefined;
    let guard = 0;
    do {
      const page = await access.read(
        {
          artifactRef,
          ...(cursor === undefined ? {} : { cursor }),
        },
        { sessionId: seeded.sessionId }
      );
      assert.ok(page.page.length <= 8_000, `size ${size} page bound`);
      assert.ok(
        JSON.stringify(page).length <= 12_000,
        `size ${size} response bound`
      );
      pieces.push(page.page.content);
      cursor = page.nextCursor;
      guard += 1;
    } while (cursor !== undefined && guard <= Math.ceil(size / 1) + 1);
    assert.equal(pieces.join(""), content, `size ${size} reconstruction`);
  }
});

test("a rewritten source invalidates a cached page", async (t) => {
  const harness = await createInMemoryHarness();
  t.after(harness.cleanup);
  const content = "cache-source".repeat(20);
  const seeded = await seedResult(harness.manager, content);
  let rewrite = false;
  const manager: SessionManager = {
    ...harness.manager,
    async getTranscriptEntries(sessionId, range) {
      const entries = await harness.manager.getTranscriptEntries(
        sessionId,
        range
      );
      return rewrite
        ? entries.map((entry) =>
            entry.message.id === seeded.toolMessageId
              ? {
                  ...entry,
                  message: {
                    ...entry.message,
                    content: "rewritten",
                  },
                }
              : entry
          )
        : entries;
    },
  };
  const access = accessFor(manager);
  await access.admit(admissionOf(seeded));
  const artifactRef = await refOf(access, seeded);
  const context = { sessionId: seeded.sessionId };
  const first = await access.read({ artifactRef }, context);
  assert.equal(first.cacheHit, false);
  rewrite = true;
  await expectArtifactError(
    access.read({ artifactRef }, context),
    "hash_mismatch"
  );
});
