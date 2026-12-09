import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { SessionError } from "@ludensagent/core/session/errors.ts";
import { createFileSessionStorage } from "@ludensagent/core/session/file-storage.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { IdPrefix } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";

export interface Harness {
  storage: SessionStorage;
  manager: SessionManager;
  cleanup(): Promise<void>;
}

export function createClock(start = 1000): () => number {
  let value = start;
  return () => {
    value += 1;
    return value;
  };
}

export function createIds(): (prefix: IdPrefix) => string {
  const counts = new Map<string, number>();
  return (prefix) => {
    const next = (counts.get(prefix) ?? 0) + 1;
    counts.set(prefix, next);
    return `${prefix}_${next}`;
  };
}

export async function createInMemoryHarness(): Promise<Harness> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  return {
    storage,
    manager: createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    }),
    cleanup: () => storage.close(),
  };
}

export async function createFileHarness(): Promise<Harness> {
  const dataDir = await mkdtemp(join(tmpdir(), "ludens-session-"));
  const storage = createFileSessionStorage({ dataDir });
  await storage.init();
  return {
    storage,
    manager: createSessionManager({
      storage,
      clock: createClock(),
      generateId: createIds(),
    }),
    cleanup: async () => {
      await storage.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export const harnesses: Array<{
  name: string;
  create: () => Promise<Harness>;
}> = [
  { name: "in-memory", create: createInMemoryHarness },
  { name: "file", create: createFileHarness },
];

export function userMessage(
  id = "msg_user",
  sessionId?: string,
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id,
    role: "user",
    content: "hello",
    createdAt: 1000,
    ...(sessionId === undefined
      ? {}
      : { metadata: { sessionId } }),
    ...overrides,
  };
}

export function assistantToolCall(
  id: string,
  toolCallId: string,
  sessionId?: string,
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id,
    role: "assistant",
    createdAt: 1001,
    toolCalls: [
      {
        id: toolCallId,
        name: "query_state",
        arguments: {},
      },
    ],
    ...(sessionId === undefined ? {} : { metadata: { sessionId } }),
    ...overrides,
  };
}

export function toolResultMessage(
  id: string,
  toolCallId: string,
  sessionId?: string,
  overrides: Partial<MindMessage> = {}
): MindMessage {
  return {
    id,
    role: "tool",
    toolCallId,
    content: "ok",
    createdAt: 1002,
    ...(sessionId === undefined
      ? {}
      : { metadata: { sessionId, toolResultStatus: "completed" } }),
    ...overrides,
  };
}

export function summaryMessage(
  id = "sum_1",
  content = "summary"
): MindMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: 1003,
    metadata: {
      synthetic: true,
      kind: "summary",
    },
  };
}

export async function expectSessionError(
  promise: Promise<unknown>,
  code: SessionError["code"]
): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}

export function assertSessionErrorSync(
  fn: () => unknown,
  code: SessionError["code"]
): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof SessionError);
    assert.equal(error.code, code);
    return true;
  });
}
