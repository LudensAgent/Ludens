import assert from "node:assert/strict";
import test from "node:test";
import type { ContextPromptInput } from "@ludens/core/context";
import { createCompositionPrompts } from "@ludens/composition/prompts";

test("parameter reasoning permits precise quantities independently of audience action thoughts", () => {
  const input = { profile: { mode: "fast" } } as ContextPromptInput;
  for (const enabled of [false, true]) {
    const prompt = createCompositionPrompts(undefined, {
      actionThought: { enabled, maxChars: 48, promptGuidance: "Use brief first-person speech." },
    }).systemPrompt(input);
    assert.match(prompt, /reasoning.*coordinates.*slot numbers.*counts.*arithmetic/i);
    assert.match(prompt, /tool-call turns, keep prose empty or to one brief sentence/);
    assert.equal(prompt.includes("audience-facing"), enabled);
    assert.equal(prompt.includes("Use brief first-person speech."), enabled);
    assert.equal(prompt.includes("at most 48 characters"), enabled);
  }
  const defaultPrompt = createCompositionPrompts(undefined, {
    actionThought: { enabled: true },
  }).systemPrompt(input);
  assert.match(defaultPrompt, /audience-facing sentence.*at most 50 characters/);
});
