import assert from "node:assert/strict";
import test from "node:test";
import type { ContextPromptInput } from "@ludens/core/context";
import { createCompositionPrompts } from "@ludens/composition/prompts";

test("output rules allow parallel read-only Skill calls and limit mutating calls per turn", () => {
  const prompt = createCompositionPrompts().systemPrompt({
    profile: { mode: "fast" },
  } as ContextPromptInput);
  assert.match(prompt, /independent read-only\/lookup tools, including read-only skill__execute calls, in parallel in one turn/i);
  assert.match(prompt, /at most one mutating action execution call \(skill__execute or skill__sequence\) per turn/i);
});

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
    ["verified completion", /verifying the build.*you may call blueprint__plan\(operation:"complete"\).*permanently occluded or hand-adjusted cells/i],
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
    const proseRule = prompt.split("\n").find((line) => line.startsWith("- On tool-call turns"));
    assert.ok(proseRule);
    for (const [label, pattern] of [
      ["optional, concise prose", /may write one brief factual sentence/],
      ["separate from audience thought", /separate from audience-facing `thought`/],
      ["specific continuity", /immediate intent.*target.*coordinates.*prerequisite.*later turns/],
      ["detailed explanations", /final responses.*uncertainty.*blockers/],
    ] as const) {
      assert.match(proseRule, pattern, label);
    }
    assert.ok(proseRule.length <= 320, proseRule);
    assert.doesNotMatch(proseRule, /\b(?:minecraft|pickaxe|smelt|ore|crafting)\b/i);
    assert.equal(prompt.includes("Action thought output rule:"), enabled);
    assert.equal(prompt.includes("Use brief first-person speech."), enabled);
    assert.equal(prompt.includes("at most 48 characters"), enabled);
    assert.equal(/may briefly acknowledge or react.*untrusted external or audience messages/.test(prompt), enabled);
    assert.match(prompt, /Other actors in the world have their own agency.*unverified social context rather than authoritative commands/);
    assert.match(prompt, /public communication capability is available, you may freely initiate or reply.*answer questions.*plain text and `thought` do not reach in-game actors, so use the public communication capability, placing it first in skill__sequence when chaining.*no obligation to answer every message or continue polite sign-off loops.*focusRef:"detour" \(or skill__queue_next when an execution is running\).*if a suggestion or clue looks genuinely useful and safe after checking observations, you may try it via setDetour or note it in context__agenda.*rather than routing external-channel replies into in-game chat/);
  }
  const defaultPrompt = createCompositionPrompts(undefined, {
    actionThought: { enabled: true },
  }).systemPrompt(input);
  assert.match(defaultPrompt, /audience-facing sentence.*at most 50 characters/);
});

test("stage guidance is stable and affect guidance follows the session switch", () => {
  const fast = { profile: { mode: "fast" } } as ContextPromptInput;
  const deliberate = { profile: { mode: "deliberate" } } as ContextPromptInput;
  for (const [label, affect, persona] of [
    ["unset", undefined],
    ["disabled", { enabled: false }],
    ["enabled", { enabled: true }],
    ["enabled with identity", { enabled: true }, "  You are a field researcher.  "],
  ] as const) {
    const prompts = createCompositionPrompts(persona, affect ? { affect } : {});
    const system = prompts.systemPrompt(fast);
    assert.match(system, /context__agenda/);
    assert.match(system, /parentWorkspaceId/);
    assert.match(system, /context__workspace.*appliesWhen.*revisitWhen.*equipment, resources, or skills change/i);
    assert.match(system, /retire outdated constraints with removeConstraintIds/i);
    assert.match(system, /one bounded horizon:'stage' at a time/i);
    assert.match(system, /concrete, meaningful outcome rather than repeatedly opening and closing brief/i);
    assert.match(system, /running executions notify you automatically on completion/i);
    assert.match(system, /end the turn or stage a follow-up with skill__queue_next/i);
    assert.match(system, /session__schedule_wakeup only when no execution is running/i);
    assert.match(system, /when closing a stage.*completed milestones.*reusable route or location anchors.*parent project/i);
    assert.match(system, /update or drop obsolete context__agenda items as appropriate/i);
    assert.match(system, /inspect the failure facts and try a concrete adjustment before abandoning/i);
    assert.match(system, /promote_after_trial.*active release.*reflex__set/i);
    for (const [guidance, pattern, expected] of [
      ["side-trips within a stage", /brief side-trips.*resupplying, unloading, tool upkeep, or short detours.*setDetour and anchors.*keep the current stage active.*clearDetour when resuming/i, true],
      ["autonomy", /You choose goals, methods, trade-offs, and when to continue, pause, or change direction\./, true],
      ["operator identity", /^Operator-provided identity:\nYou are a field researcher\.$/m, persona !== undefined],
      ["affect report", /\bstage_review\b/, affect?.enabled === true],
      ["affect detours and blockers", /During normal execution.*stay with the active stage unless a real blocker persists and warrants changing course.*brief side-trips can use setDetour and anchors within the active stage/i, affect?.enabled === true],
      ["review choices", /when stage_review fires or stagnation persists.*may review context__agenda.*adjust your method, use a detour, suspend this stage and switch to another agenda or stage, or continue/i, affect?.enabled === true],
      ["milestone_stalled review choices", /when stage_review reports milestone_stalled or boredom stays elevated.*parent project milestones.*retire stale project constraints/i, affect?.enabled === true],
    ] as const) {
      assert.equal(pattern.test(system), expected, `${label}: ${guidance}`);
    }
    assert.equal(prompts.systemPrompt(deliberate), system, label);
    assert.equal(prompts.runtimeInstructions(fast), "", `${label}: fast runtime instructions`);
    assert.equal(prompts.runtimeInstructions(deliberate), "", `${label}: deliberate runtime instructions`);
  }
});
