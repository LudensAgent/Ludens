import assert from "node:assert/strict";
import test from "node:test";

import { ContextError, isContextError } from "@ludensagent/core/context/errors.ts";
import {
  DEFAULT_DELIBERATE_CONTEXT_PROFILE,
  DEFAULT_FAST_CONTEXT_PROFILE,
} from "@ludensagent/core/context/types.ts";

test("default context profiles match the documented starting budgets", () => {
  const cases = [
    {
      name: "fast",
      profile: DEFAULT_FAST_CONTEXT_PROFILE,
      expected: {
        mode: "fast",
        maxInputTokens: 16_000,
        maxOutputTokens: 2_000,
        maxHistoryMessages: 20,
        historyRetainMessages: 10,
        tailBudgetRatio: 0.35,
        maxDynamicEntries: 14,
        retrieval: "minimal",
      },
    },
    {
      name: "deliberate",
      profile: DEFAULT_DELIBERATE_CONTEXT_PROFILE,
      expected: {
        mode: "deliberate",
        maxInputTokens: 64_000,
        maxOutputTokens: 8_000,
        maxHistoryMessages: 80,
        historyRetainMessages: 40,
        tailBudgetRatio: 0.35,
        maxDynamicEntries: 24,
        retrieval: "full",
      },
    },
  ] as const;

  for (const { name, profile, expected } of cases) {
    assert.equal(profile.mode, expected.mode, name);
    assert.equal(profile.budget.maxInputTokens, expected.maxInputTokens, name);
    assert.equal(profile.budget.maxOutputTokens, expected.maxOutputTokens, name);
    assert.equal(profile.maxHistoryMessages, expected.maxHistoryMessages, name);
    assert.equal(
      profile.historyRetainMessages,
      expected.historyRetainMessages,
      name
    );
    assert.equal(profile.tailBudgetRatio, expected.tailBudgetRatio, name);
    assert.equal(profile.maxDynamicEntries, expected.maxDynamicEntries, name);
    assert.equal(profile.retrieval, expected.retrieval, name);
  }
});

test("ContextError preserves failure evidence for callers", () => {
  const cause = new Error("storage failed");
  const error = new ContextError("session_unavailable", "session is gone", {
    cause,
    details: { sessionId: "ses_1" },
  });

  assert.equal(error.name, "ContextError");
  assert.equal(error.code, "session_unavailable");
  assert.equal(error.message, "session is gone");
  assert.equal(error.cause, cause);
  assert.deepEqual(error.details, { sessionId: "ses_1" });
  assert.equal(isContextError(error), true);
  assert.equal(isContextError(new Error("plain")), false);
});

test("ContextError supports a bare code and message", () => {
  const error = new ContextError("cancelled", "request aborted");

  assert.equal(error.code, "cancelled");
  assert.equal(error.message, "request aborted");
  assert.equal(error.cause, undefined);
  assert.equal(error.details, undefined);
});
