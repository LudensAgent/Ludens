import assert from "node:assert/strict";

import type { ContextPromptSource } from "@ludensagent/core/context/types.ts";
import {
  isMindRuntimeError,
} from "@ludensagent/core/runtime/index.ts";
import type { MindRuntimeErrorCode } from "@ludensagent/core/runtime/errors.ts";
import type { MindRuntimeInstOptions } from "@ludensagent/core/runtime/types.ts";
import type { ReasoningProfiles } from "@ludensagent/core/reasoning/types.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import type { FakeProvider } from "../agent/helpers.ts";
import { createClock } from "../session/helpers.ts";

export const runtimePrompts: ContextPromptSource = {
  systemPrompt: () => "SYSTEM",
  runtimeInstructions: () => "",
};

export interface RuntimeHarness {
  storage: SessionStorage;
  options: MindRuntimeInstOptions;
  cleanup(): Promise<void>;
}

export async function createRuntimeHarness(
  provider: FakeProvider,
  profiles: ReasoningProfiles,
  overrides: Partial<MindRuntimeInstOptions> = {}
): Promise<RuntimeHarness> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  return {
    storage,
    options: {
      ...overrides,
      model: provider,
      storage,
      prompts: overrides.prompts ?? runtimePrompts,
      profiles: overrides.profiles ?? profiles,
      clock: overrides.clock ?? createClock(),
    },
    cleanup: () => storage.close(),
  };
}

export function expectRuntimeError(
  code: MindRuntimeErrorCode,
  label: string
): (error: unknown) => true {
  return (error: unknown) => {
    assert.ok(isMindRuntimeError(error), label);
    assert.equal(error.code, code, label);
    return true;
  };
}

export async function readSessionRecords(
  storage: SessionStorage,
  sessionId: string
) {
  return storage.read(async (stores) => ({
    runs: await stores.sessions.listRuns(sessionId),
    turns: await stores.sessions.listTurns(sessionId),
  }));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string
): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}
