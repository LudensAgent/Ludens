import assert from "node:assert/strict";
import test from "node:test";
import type { ContextPromptInput } from "@ludens/core/context";
import { createCompositionPrompts } from "@ludens/composition/prompts";

test("spatial blueprint guidance offers direct and delegated planning while preserving agent choice", () => {
  const prompts = createCompositionPrompts();
  const fast = prompts.systemPrompt({ profile: { mode: "fast" } } as ContextPromptInput);
  const deliberate = prompts.systemPrompt({ profile: { mode: "deliberate" } } as ContextPromptInput);
  assert.equal(fast, deliberate);
  assert.equal(fast.match(/blueprint__\w+/)?.[0], "blueprint__design", "lead with delegated design");
  for (const [label, pattern] of [
    ["optional architect", /you may delegate layout geometry and phased build planning to blueprint__design.*architect subagent/i],
    ["validated design", /validates and saves a multi-material 3D blueprint.*16,384 cells.*properties.*ordered resumable route\.phases/i],
    ["background handoff", /background without blocking ongoing actions.*notif\w*.*automatically.*completion/i],
    ["site grading", /1[–-]2 cell margin.*pit depth.*siteBounds.*foundations.*doorways/i],
    ["reachable work", /blueprint__plan\(operation:"next_batch"\) slices reachable steps/i],
    ["small optional build", /small single-material frame or patch.*<=128 cells.*you may .*blueprint__plan\(operation:"define"\)/i],
    ["local calculation", /blueprint__plan\(operation:"define"\).*single-call local placement calculator \(no subagent\)/],
    ["compact geometry", /hollow_frame.*box.*cells/],
    ["observed build steps", /observations.*ordered build steps.*visible \{support, face\}.*actorEyePosition/i],
    ["vantage and temporary supports", /needsVantage.*eye heights.*temporarySupportCandidates/],
    ["post-build cleanup", /if you place temporary step-up supports or pillars.*upper layers.*remove them all in a final cleanup pass/i],
    ["verify cleanup", /re-observe their cells.*blueprint__plan\(operation:"reconcile"\).*counts\.misplaced.*misplacedCells: 0.*before finishing/i],
    ["resumable targets", /target coordinates.*placed.*remaining.*interrupt/i],
    ["agent autonomy", /You choose goals, methods, trade-offs, and when to continue, pause, or change direction\./],
  ] as const) {
    assert.match(fast, pattern, label);
  }
  const designGuidance = fast.split("\n").filter((line) => line.includes("blueprint__design"));
  assert.doesNotMatch(designGuidance.join("\n"), /synchronous call/i);
});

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

test("stage guidance is stable and affect guidance follows the session switch", () => {
  for (const affect of [undefined, { enabled: false }, { enabled: true }]) {
    const prompts = createCompositionPrompts(undefined, affect ? { affect } : {});
    const system = prompts.systemPrompt({ profile: { mode: "fast" } } as ContextPromptInput);
    assert.match(system, /context__agenda/);
    assert.match(system, /parentWorkspaceId/);
    assert.match(system, /context__workspace.*appliesWhen.*revisitWhen.*equipment, resources, or skills change/i);
    assert.match(system, /one bounded horizon:'stage' at a time/i);
    assert.match(system, /running executions notify you automatically on completion/i);
    assert.match(system, /end the turn or stage a follow-up with skill__queue_next/i);
    assert.match(system, /session__schedule_wakeup only when no execution is running/i);
    assert.match(system, /when closing a stage.*completed milestones.*reusable route or location anchors.*parent project/i);
    assert.match(system, /update or drop obsolete context__agenda items as appropriate/i);
    assert.match(system, /inspect the failure facts and try a concrete adjustment before abandoning/i);
    assert.match(system, /promote_after_trial.*active release.*reflex__set/i);
    assert.equal(system.includes("stage_review"), affect?.enabled === true);
    assert.equal(system.includes("stay with the active stage unless a real blocker"), affect?.enabled === true);
    assert.equal(prompts.systemPrompt({ profile: { mode: "deliberate" } } as ContextPromptInput), system);
  }
});
