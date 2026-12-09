/**
 * Shared helpers for the L6.6-C live composition tests. They only drive the
 * public Runtime entry (`run`, `createSession`, `closeSession`, `getStatus`)
 * and read the caller-owned stores; no tool handler is invoked directly.
 */

import assert from "node:assert/strict";

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ModelResponse,
} from "@ludensagent/core/protocol/model.ts";
import type { FakeProvider, FakeResponse } from "../agent/helpers.ts";
import { textResponse } from "../agent/helpers.ts";
import type { LiveComposition } from "./live-skill-composition.ts";

export function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown> = {},
) {
  return { id, name, arguments: args };
}

export function executeArgs(
  ref: SkillRef,
  inputs: Record<string, unknown> = { target: "oak" },
): Record<string, unknown> {
  return { skill: { ...ref }, inputs };
}

/**
 * Provider whose response queue can be re-scripted before each Run. Terminal
 * execution notices start a P5 wakeup Run; those runtime-generated
 * observations get a deterministic idle answer and never consume a scripted
 * Agent-selected turn.
 */
export function createQueuedProvider(): FakeProvider & {
  push(...responses: FakeResponse[]): void;
} {
  const queue: FakeResponse[] = [];
  const requests: ModelRequest[] = [];
  return {
    id: "queued-fake",
    requests,
    push(...responses) {
      // Every push scripts exactly one Agent-selected Run. A deferred
      // external handoff ends its Run without consuming the trailing text
      // response, so a new script must not inherit that leftover.
      queue.length = 0;
      queue.push(...responses);
    },
    async generate(
      request: ModelRequest,
      signal?: AbortSignal,
    ): Promise<ModelResponse> {
      requests.push(request);
      const lastUser = [...request.messages]
        .reverse()
        .find((message) => message.role === "user");
      if (lastUser?.content?.startsWith("[Event observation]") === true) {
        return textResponse("idle");
      }
      const response = queue.shift();
      if (response === undefined) {
        return textResponse("idle");
      }
      return typeof response === "function"
        ? response(request, signal ?? new AbortController().signal)
        : response;
    },
  };
}

export async function toolResult(
  composition: LiveComposition,
  sessionId: string,
  toolCallId: string,
): Promise<MindMessage> {
  const entries = await composition.storage.read(async (stores) =>
    stores.transcript.read(sessionId),
  );
  const found = entries
    .map((entry) => entry.message)
    .find(
      (message) =>
        message.role === "tool" && message.toolCallId === toolCallId,
    );
  assert.ok(found, `tool result ${toolCallId} is missing`);
  return found;
}

export function metadataValue(message: MindMessage, key: string): unknown {
  return (message.metadata as Record<string, unknown> | undefined)?.[key];
}

export async function waitForTerminal(
  composition: LiveComposition,
  executionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const material = await composition.materialStore.findByExecutionId(
      executionId,
    );
    if (
      material !== null &&
      ["completed", "failed", "cancelled", "unknown"].includes(
        material.report.status,
      )
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`execution ${executionId} did not reach a terminal state`);
}

export async function waitForInvocation(
  composition: LiveComposition,
  count: number,
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (composition.adapter.invocations.length >= count) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.fail(`adapter invocation ${count} did not start`);
}

/**
 * A Run, Session creation, or Session close can be refused while the runtime
 * is finishing the wakeup Run for a terminal execution notice. Retry only
 * that documented busy condition.
 */
async function retrySessionBusy<T>(
  label: string,
  task: () => Promise<T>,
): Promise<T> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (error as { code?: unknown }).code !== "session_busy"
      ) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }
  assert.fail(`${label} stayed busy`);
}

export async function runWhenIdle(
  composition: LiveComposition,
  input: {
    sessionId?: string;
    trigger: { type: "user_input"; content: string };
  },
): Promise<void> {
  await retrySessionBusy("the runtime", () =>
    composition.runtime.run({
      ...input,
      trigger: input.trigger,
    }),
  );
}

export async function createSessionWhenIdle(
  composition: LiveComposition,
  worldSessionId: string,
): Promise<string> {
  const session = await retrySessionBusy("the runtime", () =>
    composition.runtime.createSession({ worldSessionId }),
  );
  return session.id;
}

export async function closeSessionWhenIdle(
  composition: LiveComposition,
  sessionId: string,
): Promise<void> {
  await retrySessionBusy("the session", () =>
    composition.runtime.closeSession(sessionId),
  );
}
