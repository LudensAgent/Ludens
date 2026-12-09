import assert from "node:assert/strict";

import { createContextEngine } from "@ludensagent/core/context/context-engine.ts";
import type { ContextError } from "@ludensagent/core/context/errors.ts";
import { createTokenEstimator } from "@ludensagent/core/context/token-estimator.ts";
import type {
  ContextBuildRequest,
  ContextEngine,
  ContextProfile,
  ContextProjectionPlan,
  ContextProjectionVerifier,
} from "@ludensagent/core/context/types.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { MindSession } from "@ludensagent/core/session/types.ts";
import {
  assistantToolCall,
  createInMemoryHarness,
  toolResultMessage,
} from "../session/helpers.ts";

export const estimator = createTokenEstimator({
  asciiCharsPerToken: 4,
  cjkCharsPerToken: 1,
  digitCharsPerToken: 1,
  punctuationCharsPerToken: 1,
  jsonCharsPerToken: 1,
  otherCharsPerToken: 1,
  messageOverhead: 0,
  toolOverhead: 0,
  safetyRatio: 1,
});

export const profile = (): ContextProfile => ({
  mode: "fast",
  budget: { maxInputTokens: 20_000, maxOutputTokens: 100 },
  maxHistoryMessages: 10,
  maxDynamicEntries: 10,
  retrieval: "minimal",
});

export const LARGE_CONTENT = "0123456789".repeat(100);
export const LARGE_HASH =
  "sha256:ab6c5f3237f551d208fc2ca5225a4cca20b3fd638794a804f0ed5549d5041734";
export const ASSISTANT_HASH =
  "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
export const ZERO_HASH =
  "sha256:0000000000000000000000000000000000000000000000000000000000000000";

/**
 * Test double for the L7 verifier seam. The real verifier is exercised by
 * context-state/runtime tests; P3 tests need a receipt that matches the plan.
 */
export const acceptingVerifier: ContextProjectionVerifier = {
  async verify({ plan }) {
    const workspaces = new Map<string, number>();
    for (const entry of plan.entries) {
      if (
        entry.presentation === "distilled" &&
        entry.workspaceId !== undefined &&
        entry.workspaceRevision !== undefined
      ) {
        workspaces.set(entry.workspaceId, entry.workspaceRevision);
      }
    }
    return {
      workspaces: [...workspaces].map(([workspaceId, revision]) => ({
        workspaceId,
        revision,
      })),
      entries: plan.entries.map((entry) => ({
        sourceMessageId: entry.sourceMessageId,
        artifactRef: entry.artifactRef,
        contentHash: entry.sourceContentHash,
        sourceSequence: entry.sourceSequence,
      })),
    };
  },
};

export interface Harness {
  manager: SessionManager;
  session: MindSession;
  engine: ContextEngine;
  cleanup(): Promise<void>;
}

export const defaultMessages = (): MindMessage[] => [
  { id: "msg_user", role: "user", content: "go", createdAt: 1000 },
  assistantToolCall("msg_assistant", "call_1", undefined, {
    content: "hello",
  }),
  toolResultMessage("msg_tool", "call_1", undefined, {
    content: LARGE_CONTENT,
    metadata: {
      toolResultStatus: "completed",
      externalExecutionId: "exec_1",
    },
  }),
];

export async function createHarness(
  messages: MindMessage[] = defaultMessages(),
  options: {
    projectionVerifier?: ContextProjectionVerifier;
  } = {}
): Promise<Harness> {
  const base = await createInMemoryHarness();
  const session = await base.manager.create("world_1");
  await base.manager.appendMessages(session.id, messages);
  const engine = createContextEngine({
    sessions: base.manager,
    prompts: {
      systemPrompt: () => "SYSTEM PROMPT",
      runtimeInstructions: () => "RUNTIME INSTRUCTIONS",
    },
    tokenEstimator: estimator,
    validateModelRequest,
    projectionVerifier:
      options.projectionVerifier ?? acceptingVerifier,
  });
  return {
    manager: base.manager,
    session,
    engine,
    cleanup: base.cleanup,
  };
}

export function buildInput(
  sessionId: string,
  overrides: Partial<ContextBuildRequest> = {}
): ContextBuildRequest {
  return {
    sessionId,
    turnId: "turn_1",
    runId: "run_1",
    modelCallId: "mcall_1",
    model: "fake-model",
    profile: profile(),
    trigger: { type: "user_input", content: "go" },
    focus: {},
    signals: [],
    tools: [],
    ...overrides,
  };
}

export function plan(
  entry: Partial<ContextProjectionPlan["entries"][number]> = {}
): ContextProjectionPlan {
  return {
    version: 1,
    entries: [
      {
        sourceMessageId: "msg_tool",
        sourceSequence: 3,
        sourceContentHash: LARGE_HASH,
        presentation: "reference",
        artifactRef: "ctx-artifact:test",
        readTool: "context__read",
        ...entry,
      },
    ],
  };
}

export function expectContextError(
  promise: Promise<unknown>,
  code: ContextError["code"],
  label: string
): Promise<void> {
  return assert.rejects(
    promise,
    (error: unknown) => {
      assert.ok(error instanceof Error, label);
      assert.equal((error as { code?: unknown }).code, code, label);
      return true;
    },
    label
  );
}
