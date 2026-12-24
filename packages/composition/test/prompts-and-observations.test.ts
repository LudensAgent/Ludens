import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { MAX_THINKING_GUIDANCE_CHARS, type ContextPromptInput } from "@ludensagent/core/context";
import { validateAgentProfileDraft } from "@ludensagent/composition/profiles";
import {
  createCompositionPrompts,
  DEFAULT_DELIBERATE_THINKING_GUIDANCE,
  DEFAULT_FAST_THINKING_GUIDANCE,
  DEFAULT_RETROSPECTIVE_THINKING_GUIDANCE,
} from "@ludensagent/composition/prompts";
import {
  buildSessionReasoningProfiles,
  buildSessionRetrospectiveProfile,
  inspectSameModelCacheCompatibility,
} from "@ludensagent/composition/session-service";

test("output rules allow parallel read-only Skill calls and limit mutating calls per turn", () => {
  const prompt = createCompositionPrompts().systemPrompt({
    profile: { mode: "fast" },
  } as ContextPromptInput);
  assert.match(prompt, /independent read-only\/lookup tools, including read-only skill__execute calls, in parallel in one turn/i);
  assert.match(prompt, /at most one mutating action execution call \(skill__execute or skill__sequence\) per turn/i);
});

test("spatial blueprint guidance delegates layout design while preserving agent choice", () => {
  const prompts = createCompositionPrompts();
  const fast = prompts.systemPrompt({ profile: { mode: "fast" } } as ContextPromptInput);
  const deliberate = prompts.systemPrompt({ profile: { mode: "deliberate" } } as ContextPromptInput);
  assert.equal(fast, deliberate);
  assert.equal(fast.match(/blueprint__\w+/)?.[0], "blueprint__design", "lead with delegated design");
  for (const [label, pattern] of [
    ["delegated layouts", /delegate layout geometry and phased build planning to blueprint__design for multi-block structures, enclosures, farms, portals, access stairs\/ramps\/bridges\/landing pads, and site grading/i],
    ["temporary and half-built structures", /compact temporary shelters, walls, roofs, or half-built structures.*reconciles already-placed cells in siteBounds/i],
    ["manual placement limits", /manual batch placement executes raw coordinates without solving clearance, body-overlap, visible support faces, or roof vantages/i],
    ["validated design", /validated 3D blueprint.*resumable route\.phases/i],
    ["background handoff", /saves a validated 3D blueprint.*in the background and notifies you/i],
    ["site grading", /siteBounds.*1[–-]2 cell horizontal margin.*pit depth below ground \(Math\.floor\(feet\.y\) - 1\).*headroom/i],
    ["reachable work", /blueprint__plan\(operation:"next_batch"\).*observations and actorEyePosition.*reachable steps.*visible \{support, face\}/i],
    ["vantage and temporary supports", /needsVantage.*temporarySupportCandidates/],
    ["verify cleanup", /Verify temporary support removal with operation:"reconcile"/i],
    ["optional isolated cells", /reconcile or next_batch reports canComplete: true.*operation:"complete".*isolated sealed or minor unreachable cells/],
    ["optional repair", /use next_batch to plan optional repairs/i],
    ["farm layout limits", /farm irrigation alignment, fluid containment, and phase dependencies/i],
    ["durable upkeep baseline", /durable spatial baselines for later upkeep.*damage patrol, repair.*harvest\/replant tracking.*ad-hoc manual plots/i],
    ["substrate-only cultivated plots", /Cultivated-plot blueprints may declare only irrigated substrate and overhead clearance.*decoupled from current seed stock.*tracks bare, growing, and mature cells/i],
    ["yield and scale lookup", /conversion\/interaction rules, yield\/scale, or numeric parameters/i],
    ["verify blueprint doubts via knowledge", /already passed static domain validation.*verify exact mechanics via resource__query\(source:"knowledge"\) before recording an inferred finding against it/i],
    ["handle material gaps without ad-hoc abandonment", /exceeds your carried materials, gather the gap or redesign with tighter material constraints rather than abandoning blueprint__plan for ad-hoc manual placement/i],
    ["agent autonomy", /You choose goals, methods, trade-offs, and when to continue, pause, or change direction\./],
  ] as const) {
    assert.match(fast, pattern, label);
  }
  const designGuidance = fast.split("\n").filter((line) => line.includes("blueprint__design"));
  assert.doesNotMatch(designGuidance.join("\n"), /synchronous call/i);
  assert.doesNotMatch(fast, /blueprint__plan\(operation:"define"\)/);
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
    assert.match(system, /addFindings in context__workspace.*rather than imposing blanket bans on general capabilities or base Skills/i);
    assert.match(system, /dedicated bounded prerequisite stage/i);
    assert.match(system, /retire outdated constraints with removeConstraintIds/i);
    assert.match(system, /one bounded horizon:'stage' at a time/i);
    assert.match(system, /concrete, meaningful outcome rather than repeatedly opening and closing brief/i);
    assert.match(system, /distinct new goal or an explicit operator-requested task.*create a fresh bounded stage.*constraints.*rather than overwriting an older stalled stage/i);
    assert.match(system, /running executions notify you automatically on completion/i);
    assert.match(system, /end the turn or stage a follow-up with skill__queue_next/i);
    assert.match(system, /session__schedule_wakeup only when no execution is running/i);
    assert.match(system, /when closing a stage.*completed milestones.*reusable route or location anchors.*parent project/i);
    assert.match(system, /update or drop obsolete context__agenda items as appropriate/i);
    assert.match(system, /inspect the failure facts and try a concrete adjustment before abandoning/i);
    assert.match(system, /Distinguish a local execution or capability blocker.*from a disproven goal.*returning to a previously blocked item.*oscillate between unfinished plans/i);
    assert.doesNotMatch(system, /\b(?:minecraft|lava|obsidian|nether|pickaxe)\b/i);
    assert.match(system, /promote_after_trial.*active release.*reflex__design/i);
    assert.doesNotMatch(system, /bounded event-triggered standing orders/i);
    for (const [guidance, pattern, expected] of [
      ["reflex horizon neutrality and autonomy", /standing-response \(reflex\) tools are visible.*reflex__design.*compiles an IR standing order.*whether to design, renew, or clear reflexes is always your choice/i, true],
      ["side-trips within a stage", /brief side-trips.*resupplying, unloading, tool upkeep, or short detours.*setDetour and anchors.*keep the current stage active.*clearDetour when resuming/i, true],
      ["autonomy", /You choose goals, methods, trade-offs, and when to continue, pause, or change direction\./, true],
      ["optional stage ledger", /horizon:'stage'.*optional goalKind.*exploration.*gathering.*construction.*production.*combat.*general.*<runtime_context>/i, true],
      ["mutually exclusive exploration vs gathering", /goalKind.*mutually exclusive.*exploration.*unknown.*gathering.*raw materials/i, true],
      ["carried supplies and commute tradeoff", /Carried supplies & gear fact.*Exploration drain fact.*revisited sectors.*duplicate.*circling/i, true],
      ["batch choice", /you can weigh round-trip travel time and distance.*Gathering burn-rate fact.*carry and stack headroom.*tool wear.*batch/i, true],
      ["exact-version knowledge lookup", /version-sensitive mechanics.*you can verify exact-version facts via resource__query\(source:"knowledge"\).*rather than assuming cross-version memory/i, true],
      ["route choice", /you can record portals, junctions, bridges, tunnels, shafts, and frontier endpoints as anchors.*promoteToParent.*reuse.*frontier/i, true],
      ["sampling hygiene against stationary rescans", /do not treat repeated stationary or line-of-sight-occluded scans of an already-visited or depleted patch as independent regional samples/i, true],
      ["counterfactual causal check", /Before recording an inferred causal conclusion or revising a checklist tactic\/method after a setback.*background condition.*direct failure mechanism.*revisable hypotheses/i, true],
      ["exploration evidence", /Exploration drain fact.*revisited sectors.*duplicate.*circling/i, true],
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

test("internal thinking protocol and default mode caps are game-agnostic and guard against label leakage", () => {
  const prompt = createCompositionPrompts().systemPrompt({
    profile: { mode: "fast" },
  } as ContextPromptInput);
  for (const [label, pattern] of [
    ["protocol heading", /Internal thinking protocol \(applies ONLY to your hidden reasoning\/thinking block, NEVER to visible assistant content\):/],
    ["directive and anti-leakage", /Follow the turn-end internal thinking guidance\. Keep internal thinking strictly single-pass plain prose inside the hidden reasoning block; never echo scratchpad headings, bullet templates, raw tool syntax, or draft notes into visible assistant content\./],
    ["urgent preemption override", /except when an urgent survival threat or worsening hazard requires preempting the active execution immediately with replaceActive: true/],
    ["blueprint observed terrain scope", /Use blueprint__design for bounded structures or access geometry on observed terrain, not blind excavation through unobserved underground or interior solid volumes/],
    ["pre-build quantitative facility sizing", /Before sizing a production facility, farm, or storage layout with blueprint__design, check exact-version per-unit yield, cycle\/growth time, and capacity limits.*size the footprint to your target demand rather than anchoring it to current starter input stock/],
    ["neutral list/geometry anti-debate and arithmetic allowance", /never recount large lists\/grids or simulate multi-step spatial geometry\/pathing in thinking.*never self-debate.*Brief quantitative arithmetic on observed rates, yields, durability, or time budgets is allowed/],
    ["abort offload rule", /unresolved at the mode word cap, STOP thinking immediately and offload to 1 read-only lookup\/planner tool or emit your first viable bounded action/],
  ] as const) {
    assert.match(prompt, pattern, label);
  }
  assert.doesNotMatch(prompt, /block\/item\/cell lists|block\/cell lists|cell\/item lists|3D geometry/i);

  const modes: ReadonlyArray<{
    readonly name: string;
    readonly guidance: string;
    readonly header: RegExp;
    readonly required: readonly RegExp[];
  }> = [
    {
      name: "fast",
      guidance: DEFAULT_FAST_THINKING_GUIDANCE,
      header: /^Hidden reasoning ONLY \(<=150 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, tool names, IDs, or coordinates into visible reply\)\./,
      required: [/verified per-unit yield and capacity before sizing a facility/, /never self-debate with wait\/actually\/hmm\/maybe/, /preempt immediately with replaceActive:true/, /STOP thinking after sentence 4 \(<=150 words\)/],
    },
    {
      name: "deliberate",
      guidance: DEFAULT_DELIBERATE_THINKING_GUIDANCE,
      header: /^Hidden reasoning ONLY \(<=240 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, or pre-drafted reply\/JSON into visible reply\)\./,
      required: [/quantitative bottleneck/, /brief arithmetic allowed/, /NEVER self-debate with wait\/actually\/hmm\/maybe/, /persist.*context__workspace or context__agenda/, /STOP thinking after sentence 4 \(<=240 words\)/],
    },
    {
      name: "retrospective",
      guidance: DEFAULT_RETROSPECTIVE_THINKING_GUIDANCE,
      header: /^Hidden reasoning ONLY \(<=320 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, or pre-drafted replies into visible reply\)\./,
      required: [/Mutating actions are paused/, /quantitative expenditure/, /never self-debate with wait\/actually\/hmm\/maybe/, /STOP thinking after sentence 4 \(<=320 words\)/],
    },
  ];
  for (const mode of modes) {
    assert.ok(
      mode.guidance.length <= MAX_THINKING_GUIDANCE_CHARS,
      `${mode.name}: length ${mode.guidance.length} exceeds ${MAX_THINKING_GUIDANCE_CHARS}`
    );
    assert.match(mode.guidance, mode.header, `${mode.name}: header`);
    for (const pattern of mode.required) {
      assert.match(mode.guidance, pattern, `${mode.name}: missing ${pattern}`);
    }
    assert.doesNotMatch(
      mode.guidance,
      /(?:^|\n)\s*-\s*(?:State|Action|Next|Call|Cause|Options|Commit|Audit|Shift|Prune|Emit):/i,
      `${mode.name}: must not prescribe bullet-label scratchpad templates that leak into visible content`
    );
    assert.doesNotMatch(
      mode.guidance,
      /3D geometry|block\/cell|cell\/item|block\/item|\b(?:minecraft|stellaris|pickaxe|spatial\.query|world\.inspect_box)\b/i,
      `${mode.name}: must stay game-agnostic`
    );
  }
});

test("examples/games persona and profile templates validate with game-specific guidance", () => {
  const examplesRoot = resolve(import.meta.dirname, "../../../examples/games");
  for (const [game, expectedProfileId] of [
    ["minecraft", "minecraft-curio"],
    ["stellaris", "stellaris-archon"],
  ] as const) {
    const rawProfile = JSON.parse(
      readFileSync(resolve(examplesRoot, game, "profile.json"), "utf8")
    );
    const draft = validateAgentProfileDraft(rawProfile);
    assert.equal(draft.profileId, expectedProfileId, game);
    assert.ok(draft.persona.length > 100, `${game}: persona must be non-trivial`);

    const personaDoc = readFileSync(
      resolve(examplesRoot, game, "persona.md"),
      "utf8"
    ).replace(/\r\n/g, "\n");
    const separator = "\n---\n";
    const bodyIndex = personaDoc.indexOf(separator);
    assert.ok(bodyIndex >= 0, `${game}: persona.md must include --- separator`);
    const personaBody = personaDoc.slice(bodyIndex + separator.length).trim();
    assert.equal(draft.persona, personaBody, `${game}: profile.json persona must match persona.md`);

    const built = buildSessionReasoningProfiles(draft.models);
    const retro = buildSessionRetrospectiveProfile(draft.models);
    if (game === "minecraft") {
      assert.equal(built.fast.thinkingGuidance, DEFAULT_FAST_THINKING_GUIDANCE, `${game}: fast thinkingGuidance`);
      assert.equal(built.deliberate.thinkingGuidance, DEFAULT_DELIBERATE_THINKING_GUIDANCE, `${game}: deliberate thinkingGuidance`);
      assert.equal(retro?.thinkingGuidance, DEFAULT_RETROSPECTIVE_THINKING_GUIDANCE, `${game}: retrospective thinkingGuidance`);
      continue;
    }
    assert.deepEqual(
      inspectSameModelCacheCompatibility(draft.models).map(({ code }) => code),
      ["reasoning_cache_split"],
      `${game}: only retrospective effort should split the cache, with aligned history windows`
    );
    assert.deepEqual(
      inspectSameModelCacheCompatibility({ ...draft.models, retrospectiveTemplate: undefined }),
      [],
      `${game}: fast and deliberate must remain cache-compatible`
    );
    for (const [mode, profile, effort, words, focus] of [
      ["fast", built.fast, "high", 150, /blocker.*resource, slot, cap, and prior-failure prerequisites.*persist any new failure or constraint fact to context__workspace\/context__agenda.*schedule wakeup/s],
      ["deliberate", built.deliberate, "high", 240, /monthly balance gap.*research\/fleet shortfall.*colony slots.*<=2 distinct macro paths.*context__workspace or context__agenda/s],
      ["retrospective", retro, "max", 320, /Mutating actions are paused for macro review.*macro empire progress.*memories to retire.*workspace, agenda, or memory calls.*1-2 concise sentences/s],
    ] as const) {
      const label: string = `${game} ${mode}`;
      const reasoning = { enabled: true, effort };
      const key = `${mode}Template` as const;
      assert.deepEqual(draft.models[key]?.reasoning, reasoning, `${label}: configured reasoning`);
      assert.deepEqual(profile?.reasoning, reasoning, `${label}: resolved reasoning`);
      assert.equal(profile?.context.maxHistoryMessages, 160, `${label}: history window`);
      assert.equal(profile?.context.historyRetainMessages, 48, `${label}: retained history`);
      const guidance = profile?.thinkingGuidance;
      assert.equal(guidance, draft.models[key]?.thinkingGuidance, `${label}: configured guidance`);
      assert.ok(guidance, `${label}: missing thinking guidance`);
      assert.ok(
        guidance.length <= MAX_THINKING_GUIDANCE_CHARS,
        `${label}: length ${guidance.length} exceeds ${MAX_THINKING_GUIDANCE_CHARS}`
      );
      const limits = `<=${words} words, max 4 short sentences, plain prose`;
      assert.ok(guidance.includes(limits), `${label}: missing ${limits}`);
      assert.deepEqual(
        guidance.match(/^Sentence \d+:/gm),
        ["Sentence 1:", "Sentence 2:", "Sentence 3:", "Sentence 4:"],
        `${label}: numbered sentences`
      );
      const stopAction = mode === "fast" ? "emit" : "call tools";
      assert.equal(
        guidance.split("\n").at(-1),
        `STOP thinking after sentence 4 (<=${words} words) and ${stopAction} immediately.`,
        `${label}: closing stop rule`
      );
      if (mode === "fast") {
        assert.match(guidance, /never guess hidden rules or retry a rejected order with the same parameters/, `${label}: rejected orders`);
        assert.doesNotMatch(guidance, /ABORT RULE/i, `${label}: premature abort`);
      }
      assert.match(guidance, focus, `${label}: Stellaris focus`);
      assert.doesNotMatch(guidance, /tool tier|wear|spatial geometry|pathing|survival|vitals|replaceActive/i, label);
      assert.doesNotMatch(
        guidance,
        /(?:^|\n)\s*-\s*(?:State|Action|Next|Call|Cause|Options|Commit|Audit|Shift|Prune|Emit):/i,
        `${label}: must not prescribe bullet-label scratchpad templates`
      );
    }
  }
});

test("omits spatial blueprint guidance from the system prompt when blueprintsEnabled is false", () => {
  const withoutBlueprints = createCompositionPrompts("Archon", {
    blueprintsEnabled: false,
  });
  const fast = withoutBlueprints.systemPrompt({
    profile: { mode: "fast" },
  } as ContextPromptInput);
  const deliberate = withoutBlueprints.systemPrompt({
    profile: { mode: "deliberate" },
  } as ContextPromptInput);
  assert.equal(fast, deliberate, "system prompt must remain mode-invariant");
  assert.doesNotMatch(fast, /blueprint__design|blueprint__plan|siteBounds/);
  assert.match(fast, /Evidence rules:/);
  assert.match(fast, /You choose goals, methods, trade-offs/);

  const withBlueprints = createCompositionPrompts("Archon", {
    blueprintsEnabled: true,
  }).systemPrompt({ profile: { mode: "fast" } } as ContextPromptInput);
  assert.match(withBlueprints, /blueprint__design/);
  assert.ok(withBlueprints.length > fast.length);
});
