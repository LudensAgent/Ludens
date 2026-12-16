import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { encodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import type { ContextSignal } from "@ludensagent/core/context";
import { createSkillAuthorSubagent } from "@ludensagent/core/skill-management";
import type { ModelProvider } from "@ludensagent/core/providers";
import { validateGameSignal } from "@ludensagent/core/events";
import { createGenericLearningDetectorRegistrations } from "@ludensagent/composition/learning-detectors";

import {
  createInMemoryLearningOpportunityStore,
  createLearningSignalHub,
  type LearningOpportunity,
  type LearningSignal,
} from "@ludensagent/composition/learning-signals";
import type { RegisteredTool } from "@ludensagent/core/tools";
import {
  createLearningEventSource,
  createLearningToolPackage,
  createLearningTools,
  createLearningTriageSubagent,
  LEARNING_EVENT_SOURCE_ID,
  LEARNING_OPPORTUNITY_TOOL_NAMES,
  learningContextSignals,
} from "@ludensagent/composition/learning-tools";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const TOOL_CONTEXT = {
  sessionId: "ses_1",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "call_1",
  signal: new AbortController().signal,
};

it("triages in the background with only learning tools and one author start", { timeout: 5_000 }, async () => {
  const hub = createHub();
  const opportunity = await hub.flag("session-1", {
    note: "Repeated procedure",
    evidenceRefs: [{ type: "event", eventId: "observed" }],
  });
  const { opportunities } = toolsFor(hub);
  let starts = 0;
  let now = START;
  let authorActive = true;
  let modelCalls = 0;
  const finished: unknown[] = [];
  let reportFinished!: () => void;
  const firstFinished = new Promise<void>((resolve) => { reportFinished = resolve; });
  let reportSecondCall!: (signal: AbortSignal) => void;
  const secondCall = new Promise<AbortSignal>((resolve) => { reportSecondCall = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const errors: unknown[] = [];
  const mainSignals: string[] = [];
  const triage = createLearningTriageSubagent({
    model: {
      id: "fake",
      async generate(request, signal) {
        modelCalls += 1;
        assert.deepEqual(request.tools.map((tool) => tool.name), [
          "learning__opportunities", "capability__list", "skill__author",
        ]);
        assert.match(request.messages[1]!.content ?? "", /Repeated procedure/);
         assert.doesNotMatch(request.messages[1]!.content ?? "", /trial-only/);
        const metadata = { providerId: "fake", model: request.model };
        if (modelCalls === 1) {
          await gate;
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [
              { id: "unknown", name: "skill__execute", arguments: {} },
              { id: "discover", name: "capability__list", arguments: {} },
              { id: "start", name: "skill__author", arguments: { mode: "derive", intent: "Reusable procedure" } },
              { id: "again", name: "skill__author", arguments: { operation: "start", mode: "derive", intent: "Another procedure" } },
              { id: "cancel", name: "skill__author", arguments: { operation: "cancel" } },
              { id: "address", name: "learning__opportunities", arguments: { op: "mark_addressed", opportunityId: opportunity.opportunityId } },
            ],
          };
        }
        if (modelCalls === 2) {
          const result = (id: string) =>
            request.messages.find((message) => message.toolCallId === id)?.content ?? "";
          assert.match(result("unknown"), /unknown tool: skill__execute/i);
          assert.match(result("again"), /one authoring job/i);
          assert.match(result("cancel"), /only start/i);
          assert.match(result("address"), /read, snooze, or dismiss/i);
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [{
              id: "snooze",
              name: "learning__opportunities",
              arguments: {
                op: "snooze",
                opportunityId: opportunity.opportunityId,
                until: "2026-11-20T00:10:00.000Z",
              },
            }],
          };
        }
        assert.ok(signal);
        reportSecondCall(signal);
        return new Promise(() => {});
      },
    } satisfies ModelProvider,
    modelName: "fake",
    sessionId: TOOL_CONTEXT.sessionId,
    learningOpportunitiesTool: opportunities,
    capabilityListTool: {
      ...opportunities,
      name: "capability__list",
      parameters: { type: "object" },
      async handler() {
        return { status: "completed", content: '{"items":[]}' };
      },
    },
    skillAuthorTool: {
      ...opportunities,
      name: "skill__author",
      parameters: { type: "object" },
      async handler() {
        starts += 1;
        return { status: "completed", content: '{"status":"started"}' };
      },
    },
    clock: () => now,
    maxModelCalls: 2,
    hasActiveAuthorJob: () => authorActive,
    onMainAgentSignal: (signal) => mainSignals.push(signal.summary),
    onError: (error) => errors.push(error),
    onRunFinished: (result) => {
      finished.push(result);
      reportFinished();
    },
  });
  try {
    assert.equal(triage.canTrigger(), false);
    assert.equal(triage.trigger([]), false);
    assert.equal(triage.trigger([opportunity]), false);
    authorActive = false;
    assert.equal(triage.canTrigger(), true);
    const trial = { ...opportunity, kind: "untried_candidate" as const, opportunityId: "trial-only" };
    assert.equal(triage.trigger([trial]), false);
    assert.equal(triage.isRunning(), false);
    assert.equal(triage.trigger([opportunity, { ...trial, opportunityId: "trial-only-2" }]), true);
    assert.equal(mainSignals.length, 2);
    assert.match(mainSignals[0], /trial-only.*skill__execute.*promote_after_trial/);
    assert.equal(modelCalls, 0);
    assert.equal(triage.isRunning(), true);
    assert.equal(triage.canTrigger(), false);
    assert.equal(triage.trigger([opportunity]), false);
    release();
    await firstFinished;
    assert.deepEqual(finished[0], {
      status: "completed", modelCalls: 2, toolCalls: 7,
      opportunityIds: [opportunity.opportunityId],
    });
    assert.equal((await hub.get("session-1", opportunity.opportunityId))?.status, "snoozed");
    assert.equal(starts, 1);
    assert.equal(triage.isRunning(), false);
    now += 20 * 60_000 - 1;
    assert.equal(triage.canTrigger(), false);
    assert.equal(triage.trigger([opportunity]), false);
    now += 1;
    assert.equal(triage.canTrigger(), true);
    assert.equal(triage.trigger([opportunity]), true);
    const signal = await secondCall;
    await triage.dispose();
    assert.equal(signal.aborted, true);
    assert.deepEqual(finished[1], {
      status: "aborted", modelCalls: 1, toolCalls: 0,
      opportunityIds: [opportunity.opportunityId],
    });
    assert.equal(triage.isRunning(), false);
    assert.equal(triage.canTrigger(), false);
    assert.equal(triage.trigger([opportunity]), false);
    assert.deepEqual(errors, []);
  } finally {
    release();
    await triage.dispose();
  }
});

it("enriches untried reminders by exact candidate ref and retains the base signal when coverage is unavailable", async (t) => {
  const hub = createHub();
  const { opportunities } = toolsFor(hub);
  const flagged = await hub.flag("session-1", { note: "Candidate ready", evidenceRefs: [{ type: "event", eventId: "e" }] });
  const ref = { namespace: "fixture", skillId: "scan", version: "1", contentHash: "sha256:" + "a".repeat(64) };
  const candidate = { ref, status: "validated" as const, dependencies: [] };
  const trial = { ...flagged, kind: "untried_candidate" as const, relatedSkills: [ref] };
  const trialOption = "Trial option: skill__execute with the exact candidateRef, then skill__manage(promote_after_trial) with executionId.";
  for (const mode of ["both", "summary", "input", "no details", "no match", "empty", "reject", "disposed", "observer throws"] as const) {
    await t.test(mode, async (t) => {
      const signals: ContextSignal[] = [];
      const errors: unknown[] = [];
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const triage = createLearningTriageSubagent({
        sessionId: "ses_1", modelName: "test", hasActiveAuthorJob: () => true,
        model: { id: "unused", generate: () => assert.fail("Reminder started a model run") },
        learningOpportunitiesTool: opportunities, capabilityListTool: opportunities,
        skillAuthorTool: { ...opportunities, async listDerivedSkillCoverage() {
          await gate;
          if (mode === "reject") throw new Error("Catalog unavailable");
          if (mode === "empty") return [];
          const mismatches = [{ ...candidate, status: "active" as const, summary: "Wrong release" },
            ...[{ namespace: "elsewhere" }, { skillId: "other" }, { version: "2" }, { contentHash: "sha256:" + "b".repeat(64) }]
              .map(change => ({ ...candidate, ref: { ...ref, ...change }, summary: "Wrong candidate" }))];
          if (mode === "no match") return mismatches;
          return [...mismatches, { ...candidate,
            ...(mode !== "input" && mode !== "no details" && { summary: "Inspect a target." }),
            ...(mode !== "summary" && mode !== "no details" && { inputHint: "scan(target: string)" }),
          }];
        } },
        onMainAgentSignal(signal) {
          signals.push(signal);
          if (mode === "observer throws" && signals.length === 2) throw new Error("Reminder observer closed");
        },
        onError: error => errors.push(error),
      });
      t.after(() => triage.dispose());
      assert.equal(triage.trigger([trial]), false);
      assert.equal(triage.isRunning(), false);
      assert.equal(signals.length, 1);
      await setImmediate();
      if (mode === "disposed") await triage.dispose();
      release();
      await setImmediate();

      const expectSummary = mode === "both" || mode === "summary" || mode === "observer throws";
      const expectInput = mode === "both" || mode === "input" || mode === "observer throws";
      assert.equal(signals.length, expectSummary || expectInput ? 2 : 1);
      for (const signal of signals) {
        assert.equal(signal.id, `learning:${trial.opportunityId}`);
        assert.ok(signal.summary.includes(`fixture/scan@1#${ref.contentHash}`));
        assert.ok(signal.summary.includes(trialOption));
        assert.doesNotMatch(signal.summary, /Wrong/);
      }
      const summary = signals.at(-1)!.summary;
      assert.equal(summary.includes("Inspect a target."), expectSummary);
      assert.equal(summary.includes("Input: scan(target: string)"), expectInput);
      assert.deepEqual(errors.map(String), mode === "reject" ? ["Error: Catalog unavailable"] : []);
    });
  }
});

it("rejects invalid background author cooldowns during setup", () => {
  const { opportunities } = toolsFor(createHub());
  for (const authorJobCooldownMs of [-1, Infinity, NaN]) {
    assert.throws(() => createLearningTriageSubagent({
      authorJobCooldownMs, modelName: "unused", sessionId: TOOL_CONTEXT.sessionId,
      model: { id: "unused", async generate() { throw new Error("unexpected model call"); } },
      learningOpportunitiesTool: opportunities, skillAuthorTool: opportunities,
      capabilityListTool: opportunities, hasActiveAuthorJob: () => false,
    }), /authorJobCooldownMs/, String(authorJobCooldownMs));
  }
});

for (const { label, settings, interval, review } of [
  { label: "default", settings: {}, interval: 1_800_000, review: "snooze" },
  { label: "custom", settings: { authorJobCooldownMs: 90 }, interval: 90, review: "dismiss" },
  { label: "disabled", settings: { authorJobCooldownMs: 0 }, interval: 0, review: "snooze" },
] as const) {
  it(`paces successful background author starts with the ${label} author cooldown`, async (t) => {
    const hub = createHub();
    const { opportunities } = toolsFor(hub);
    const opportunity = await hub.flag("session-1", {
      note: "Repeated procedure", evidenceRefs: [{ type: "event", eventId: "observed" }],
    });
    let now = START;
    let attempts = 0;
    const author = {
      ...opportunities, name: "skill__author", parameters: { type: "object" },
      async handler() {
        attempts++;
        return attempts === 1
          ? { status: "failed" as const, content: "Start failed" }
          : { status: "completed" as const, content: "Job started" };
      },
    };
    let prompt = "";
    let reply = "";
    let reviewing = false;
    let finished!: (status: string) => void;
    const triage = createLearningTriageSubagent({
      ...settings, cooldownMs: 0, clock: () => now,
      sessionId: TOOL_CONTEXT.sessionId, modelName: "fake", hasActiveAuthorJob: () => false,
      learningOpportunitiesTool: opportunities, skillAuthorTool: author,
      capabilityListTool: { ...opportunities, name: "capability__list", parameters: { type: "object" },
        async handler() { return { status: "completed", content: "{}" }; } },
      model: { id: "fake", async generate(request) {
        const metadata = { providerId: "fake", model: "fake" };
        const result = request.messages.find(message => message.toolCallId === "start");
        if (result) {
          reply = result.content ?? "";
          return { metadata, finishReason: "stop" };
        }
        prompt = request.messages.find(message => message.role === "user")!.content!;
        return { metadata, finishReason: "tool_calls", toolCalls: [
          { id: "list", name: "capability__list", arguments: {} },
          { id: "start", name: "skill__author", arguments: { mode: "derive", intent: "Measure" } },
          ...(reviewing ? [{ id: "review", name: "learning__opportunities",
            arguments: { opportunityId: opportunity.opportunityId, ...(review === "snooze"
              ? { op: review, until: new Date(now + 60_000).toISOString() }
              : { op: review, reason: "Obsolete" }) } }] : []),
        ] };
      } },
      onRunFinished: result => finished(result.status),
    });
    t.after(() => triage.dispose());
    const run = async () => {
      const done = new Promise<string>(resolve => { finished = resolve; });
      assert.ok(triage.trigger([opportunity]));
      assert.equal(await done, "completed");
    };
    await run();
    assert.equal(reply, "Start failed");
    await run();
    assert.equal(reply, "Job started", "failed start permits immediate retry by the next run");
    if (interval > 0) {
      now += interval - 1;
      reviewing = true;
      await run();
      for (const message of [prompt, reply]) assert.match(message, /cooldown.*1 ms remaining/i);
      assert.equal(attempts, 2, "cooldown blocks dispatch to the underlying author");
      assert.equal((await hub.get("session-1", opportunity.opportunityId))?.status,
        review === "snooze" ? "snoozed" : "dismissed");
      assert.equal((await call(author, { mode: "derive", intent: "Explicit request" })).status, "completed");
      now++;
    }
    reviewing = false;
    await run();
    assert.equal(reply, "Job started");
    assert.doesNotMatch(prompt, /cooldown/i);
  });
}

it("enforces triage permission, guard, and model failure paths", { timeout: 5_000 }, async () => {
  const hub = createHub();
  const opportunity = await hub.flag("session-1", {
    note: "Guard check",
    evidenceRefs: [{ type: "event", eventId: "observed-guard" }],
  });
  const { opportunities } = toolsFor(hub);
  let now = START;
  let authorActive = false;
  let callIndex = 0;
  let starts = 0;
  const errors: unknown[] = [];
  const finished: Array<{ status: string; modelCalls: number; toolCalls: number }> = [];
  let onDone!: () => void;
  const waitDone = () => new Promise<void>((resolve) => { onDone = resolve; });
  const observedToolContents: Record<string, string> = {};

  const triage = createLearningTriageSubagent({
    model: {
      id: "fake",
      async generate(request) {
        callIndex += 1;
        for (const msg of request.messages) {
          if (msg.toolCallId) observedToolContents[msg.toolCallId] = msg.content ?? "";
        }
        const metadata = { providerId: "fake", model: request.model };
        if (callIndex === 1) {
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [
              { id: "foreign-opp", name: "learning__opportunities", arguments: { op: "read", opportunityId: "opp_other" } },
              { id: "bad-mode", name: "skill__author", arguments: { mode: "delete", intent: "invalid" } },
              { id: "before-list", name: "skill__author", arguments: { mode: "derive", intent: "too early" } },
              { id: "perm-denied", name: "capability__list", arguments: {} },
            ],
          };
        }
        if (callIndex === 2) {
          return { finishReason: "error", metadata };
        }
        throw new Error("provider unavailable");
      },
    } satisfies ModelProvider,
    modelName: "fake",
    sessionId: TOOL_CONTEXT.sessionId,
    learningOpportunitiesTool: opportunities,
    capabilityListTool: {
      ...opportunities,
      name: "capability__list",
      permissions: ["write"],
      parameters: { type: "object" },
      async handler() {
        return { status: "completed", content: '{"items":[]}' };
      },
    },
    skillAuthorTool: {
      ...opportunities,
      name: "skill__author",
      parameters: { type: "object" },
      async handler() {
        starts += 1;
        return { status: "completed", content: '{"status":"started"}' };
      },
    },
    clock: () => now,
    cooldownMs: 10,
    maxModelCalls: 3,
    hasActiveAuthorJob: () => authorActive,
    onError: (error) => errors.push(error),
    onRunFinished: (result) => {
      finished.push({ status: result.status, modelCalls: result.modelCalls, toolCalls: result.toolCalls });
      onDone();
    },
  });

  // Also test hasActiveAuthorJob becoming true mid-run (after capability__list).
  let midRunCall = 0;
  let midRunActive = false;
  const midRunContents: Record<string, string> = {};
  let onMidDone!: () => void;
  const midDone = new Promise<void>((resolve) => { onMidDone = resolve; });
  const midTriage = createLearningTriageSubagent({
    model: {
      id: "fake",
      async generate(request) {
        midRunCall += 1;
        for (const msg of request.messages) {
          if (msg.toolCallId) midRunContents[msg.toolCallId] = msg.content ?? "";
        }
        const metadata = { providerId: "fake", model: request.model };
        if (midRunCall === 1) {
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [{ id: "list", name: "capability__list", arguments: {} }],
          };
        }
        if (midRunCall === 2) {
          midRunActive = true;
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [{ id: "active-author", name: "skill__author", arguments: { mode: "derive", intent: "blocked" } }],
          };
        }
        return { finishReason: "stop", content: "done", metadata };
      },
    } satisfies ModelProvider,
    modelName: "fake",
    sessionId: TOOL_CONTEXT.sessionId,
    learningOpportunitiesTool: opportunities,
    capabilityListTool: {
      ...opportunities,
      name: "capability__list",
      parameters: { type: "object" },
      async handler() {
        return { status: "completed", content: '{"items":[]}' };
      },
    },
    skillAuthorTool: {
      ...opportunities,
      name: "skill__author",
      parameters: { type: "object" },
      async handler() {
        starts += 1;
        return { status: "completed", content: '{"status":"started"}' };
      },
    },
    clock: () => now,
    cooldownMs: 10,
    maxModelCalls: 3,
    hasActiveAuthorJob: () => midRunActive,
    onRunFinished: () => onMidDone(),
  });

  try {
    const firstDone = waitDone();
    assert.equal(triage.trigger([opportunity]), true);
    await firstDone;
    assert.equal(finished[0]?.status, "failed");
    assert.equal(errors.length, 1);
    assert.match(observedToolContents["foreign-opp"] ?? "", /provided in this run/i);
    assert.match(observedToolContents["bad-mode"] ?? "", /derive, revise, or merge/i);
    assert.match(observedToolContents["before-list"] ?? "", /capability__list/i);
    assert.match(observedToolContents["perm-denied"] ?? "", /permission_denied|no additional tool permissions/i);

    now += 9;
    assert.equal(triage.canTrigger(), false);
    now++;
    const secondDone = waitDone();
    assert.equal(triage.trigger([opportunity]), true);
    await secondDone;
    assert.equal(finished[1]?.status, "failed");
    assert.equal(errors.length, 2);

    assert.equal(midTriage.trigger([opportunity]), true);
    await midDone;
    assert.match(midRunContents["active-author"] ?? "", /already active/i);
    assert.equal(starts, 0);
  } finally {
    await triage.dispose();
    await midTriage.dispose();
  }
});

it("triages a preemption opportunity with the observed costs and matching skill references", async (t) => {
  const hub = createHub();
  createGenericLearningDetectorRegistrations().forEach(registration => hub.registerDetector(registration));
  const skill = { namespace: "test", skillId: "respond", version: "1", contentHash: "response-v1" };
  for (const id of ["a", "b", "c"]) {
    await hub.observe("session-1", { source: "session", at: START, data: {
      kind: "reflex_preemption", eventType: "state.changed", orderId: "standing", skill, cancelledExecutionIds: [id],
    } });
  }
  const [deliverable] = await hub.drainPassive("session-1", START);
  const { opportunities } = toolsFor(hub);
  let finish!: (status: string) => void;
  let fail!: (error: unknown) => void;
  const finished = new Promise<string>((resolve, reject) => { finish = resolve; fail = reject; });
  const triage = createLearningTriageSubagent({
    sessionId: "ses_1", modelName: "test", hasActiveAuthorJob: () => false,
    learningOpportunitiesTool: opportunities, capabilityListTool: { ...opportunities, name: "capability__list" },
    skillAuthorTool: {
      ...opportunities, name: "skill__author",
      listDerivedSkillCoverage: async () => [{ ref: { ...skill, skillId: "record" }, status: "active", dependencies: [skill] }],
      handler: async () => assert.fail("A preemption report started an authoring job"),
    },
    model: { id: "test", async generate(request) {
      assert.deepEqual(request.tools.map(tool => tool.name), ["learning__opportunities", "capability__list", "skill__author"]);
      assert.match(request.messages[0]!.content!, /repeated_preemption/);
      const [opportunity] = JSON.parse(request.messages[1]!.content!).opportunities;
      assert.equal(opportunity.kind, "repeated_preemption");
      assert.equal(opportunity.facts.cancelledExecutions, 3);
      assert.match(opportunity.matchingDerivedSkill, /active derived skill test\/record@1/);
      return { finishReason: "stop", metadata: { providerId: "test", model: "test" } };
    } },
    onRunFinished: ({ status }) => finish(status), onError: fail,
  });
  t.after(() => triage.dispose());
  assert.ok(triage.trigger([deliverable.opportunity]));
  assert.equal(await finished, "completed");
  assert.equal((await hub.get("session-1", deliverable.opportunity.opportunityId))?.status, "delivered");
});

it("surfaces matching validated and active skills without scheduling or executing a skill; explicit intent still starts", async (t) => {
  const hub = createHub();
  const { opportunities } = toolsFor(hub);
  const base = { namespace: "fixture", skillId: "measure", version: "1", contentHash: "sha256:" + "a".repeat(64) };
  const workflow = { ...base, skillId: "batch", contentHash: "sha256:" + "b".repeat(64) };
  const released = { ...base, skillId: "process", contentHash: "sha256:" + "c".repeat(64) };
  const wrapper = { ...base, skillId: "wrapper", contentHash: "sha256:" + "d".repeat(64) };
  const original = { ...base, skillId: "original", contentHash: "sha256:" + "e".repeat(64) };
  hub.registerDetector({
    id: "observed-error", subscribes: ["execution"],
    onFact: fact => [{ kind: "recurring_failure", key: String(fact.data), severity: "notable",
      facts: { errorCode: String(fact.data) }, relatedSkills: [base], evidenceRefs: [],
      source: "generic_detector", observedAt: new Date(fact.at).toISOString() }],
  });
  const [repeated] = await hub.observe("session-1", { source: "execution", at: START, data: "missing-output" });
  const jobCalls: string[] = [];
  let catalogReads = 0;
  const author = createSkillAuthorSubagent({
    modelName: "fake", principalKey: "owner",
    model: { id: "author", async generate(request) {
      jobCalls.push(request.messages[1]!.content!);
      return { finishReason: "stop", content: "Observed.", metadata: { providerId: "author", model: "fake" } };
    } },
    managementTool: { ...opportunities, async handler() { throw new Error("unexpected management call"); } },
    listOpenCandidates: async () => [
      { ref: workflow, candidateRevision: 1, validationStatus: "passed", description: "Batch measurement" },
      { ref: wrapper, candidateRevision: 1, validationStatus: "passed", description: "Wrap batch" },
    ],
    capabilityProvider: {
      id: "skills", kind: "capability", scope: "general",
      async search() {
        catalogReads++;
        return { truncated: false, completeness: "complete", issues: [], references: [], entries: [{
          id: "release", sourceId: "release", type: "skill", source: "skill", content: "Status: active\nDescription: Process a batch.", createdAt: 0,
          provenance: "source", freshness: "current", metadata: { skillRef: released, skillKind: "derived", release: { status: "active" } },
        }] };
      },
      async read(request) {
        const active = request.ref.documentId === "release";
        const isWrapper = request.ref.documentId === encodeSkillDocumentId(wrapper);
        return { ref: request.ref, references: [], truncated: false, entry: {
          id: "entry", type: "skill", source: "skill", content: "", createdAt: 0, freshness: "current", provenance: "source",
          metadata: { skillKind: "derived", skillRef: active ? released : isWrapper ? wrapper : workflow,
            signature: active ? "process(limit: number)" : isWrapper ? undefined : "batch(target: string)",
            dependencyRefs: active ? [base, workflow] : isWrapper ? [workflow] : [base],
            lineage: { sources: active ? [] : isWrapper ? [original] : [base] },
            release: active ? { status: "active" } : null,
            candidate: active ? null : { status: "open", candidateRevision: 1 } },
        } };
      },
    },
    generateId: () => "explicit",
  });
  t.after(() => author.dispose());
  const signals: ContextSignal[] = [];
  const briefs: string[] = [];
  let finish!: () => void;
  const finished = new Promise<void>(resolve => { finish = resolve; });
  const triage = createLearningTriageSubagent({
    sessionId: "ses_1", clock: () => START, hasActiveAuthorJob: () => false,
    learningOpportunitiesTool: opportunities, skillAuthorTool: author.tool, capabilityListTool: { ...opportunities, name: "capability__list" },
    modelName: "fake", model: { id: "triage", async generate(request) {
      const metadata = { providerId: "triage", model: "fake" };
      if (request.messages.length === 2) {
        const brief = request.messages[1]!.content!;
        briefs.push(brief);
        const { coveredPatternSnoozeUntil } = JSON.parse(brief);
        return { metadata, finishReason: "tool_calls", toolCalls: [{ id: "snooze", name: "learning__opportunities",
          arguments: { op: "snooze", opportunityId: repeated!.opportunityId, until: coveredPatternSnoozeUntil } }] };
      }
      return { finishReason: "stop", metadata };
    } },
    onMainAgentSignal: signal => signals.push(signal), onRunFinished: finish,
  });
  t.after(() => triage.dispose());
  assert.ok(triage.trigger([repeated!, { ...repeated!, kind: "repeated_success_sequence", opportunityId: "workflow-pattern",
    facts: { sequenceLength: 2, steps: "measure -> batch" }, relatedSkills: [base, workflow] },
    { ...repeated!, opportunityId: "superset", relatedSkills: [workflow] },
    { ...repeated!, opportunityId: "lineage", relatedSkills: [original] },
    { ...repeated!, opportunityId: "changed-ref", relatedSkills: [{ ...base, version: "2" }] },
    { ...repeated!, kind: "untried_candidate", opportunityId: "untried", relatedSkills: [workflow] }]));
  await finished;
  assert.deepEqual(jobCalls, []);
  assert.equal(catalogReads, 1, "background matches and untried reminders share one catalog read");
  const reminder = signals.filter(signal => signal.id === "learning:untried").at(-1);
  assert.match(reminder?.summary ?? "", /Batch measurement.*Input: batch\(target: string\).*Trial option:/);
  const notes = signals.filter(signal => signal.id !== "learning:untried").map(signal => signal.summary);
  assert.equal(notes.length, 4);
  const trialOption = "Trial option: skill__execute with exact candidateRef, then skill__manage(promote_after_trial) with executionId.";
  assert.ok(notes[0]!.includes(`fixture/batch@1#${workflow.contentHash}`));
  assert.match(notes[0]!, /validated.*Batch measurement.*Input: batch\(target: string\)/);
  assert.ok(notes[0]!.includes(trialOption));
  assert.match(notes[1]!, /active.*fixture\/process@1 .*Process a batch\..*Input: process\(limit: number\)/);
  assert.doesNotMatch(notes[1]!, /process@1#|Trial option:/);
  assert.match(notes[2]!, /active.*process/);
  assert.match(notes[3]!, /validated.*wrapper/);
  assert.ok(notes[3]!.includes(trialOption));
  assert.doesNotMatch(notes[3]!, /Input:/);
  assert.match(briefs[0]!, /changed-ref/);
  assert.equal((await hub.get("session-1", repeated!.opportunityId))?.snoozedUntil, "2026-11-20T06:00:00.000Z");
  await hub.observe("session-1", { source: "execution", at: START + 1, data: "missing-output" });
  assert.deepEqual(await hub.drainPassive("session-1", START + 2), []);
  const [different] = await hub.observe("session-1", { source: "execution", at: START + 3, data: "different-error" });
  assert.deepEqual((await hub.drainPassive("session-1", START + 4)).map(item => item.opportunity.key), [different!.key]);
  assert.deepEqual((await hub.drainPassive("session-1", START + 6 * 60 * 60_000)).map(item => item.opportunity.key), [repeated!.key]);
  assert.equal((await call(author.tool, { mode: "derive", intent: "Measure with a new requirement", targetSkills: ["measure"] })).status, "completed");
  assert.ok(author.readJobs("ses_1").some(job => job.intent === "Measure with a new requirement"));
});

it("enforces Curator discipline for base and derived skill coverage", async () => {
  const base = { namespace: "fixture", skillId: "measure", version: "1", contentHash: "sha256:" + "a".repeat(64) };
  const derived = { namespace: "fixture", skillId: "batch", version: "1", contentHash: "sha256:" + "b".repeat(64) };
  const opportunity = (overrides: Partial<LearningOpportunity> = {}): LearningOpportunity => ({
    opportunityId: "opp-1",
    kind: "recurring_failure",
    key: "recurring:fixture/measure@1:missing-output",
    severity: "notable",
    occurrences: 3,
    firstSeenAt: new Date(START).toISOString(),
    lastSeenAt: new Date(START).toISOString(),
    facts: {},
    evidenceRefs: [{ type: "event", eventId: "observed" }],
    relatedSkills: [base],
    status: "delivered",
    deliveryCount: 1,
    occurrencesSinceDelivery: 1,
    pendingSinceOnlineMs: 0,
    ...overrides,
  });
  type CuratorScenario = {
    label: string;
    opportunities: LearningOpportunity[];
    opportunityId?: string | null;
    arguments: Record<string, unknown>;
    expected: { started: true } | { started: false; message: RegExp };
  };
  const scenarios: CuratorScenario[] = [
    {
      label: "revise base skill",
      opportunities: [opportunity()],
      arguments: { mode: "revise", intent: "Fix measure", targetSkills: [`fixture/measure@1#${base.contentHash}`] },
      expected: { started: false, message: /can only revise existing derived skills/i },
    },
    {
      label: "revise derived skill",
      opportunities: [opportunity({ kind: "agent_flagged", relatedSkills: [] })],
      arguments: { mode: "revise", intent: "Fix workflow", targetSkills: [`fixture:batch@1#${derived.contentHash}`] },
      expected: { started: true },
    },
    {
      label: "revise derived skill with hash suffix only",
      opportunities: [opportunity({ kind: "agent_flagged", relatedSkills: [] })],
      arguments: { mode: "revise", intent: "Fix workflow", targetSkills: [`fixture/batch#${derived.contentHash}`] },
      expected: { started: true },
    },
    {
      label: "merge derived skills",
      opportunities: [opportunity({ kind: "agent_flagged", relatedSkills: [] })],
      arguments: { mode: "merge", intent: "Merge workflows", targetSkills: ["fixture/batch"] },
      expected: { started: true },
    },
    {
      label: "derive multi-step workflow",
      opportunities: [opportunity({
        kind: "repeated_success_sequence",
        facts: { pattern: "multi_step_workflow", sequenceLength: 3 },
      })],
      arguments: { mode: "derive", intent: "Compose a reusable workflow" },
      expected: { started: true },
    },
    {
      label: "single base-skill recurring failure",
      opportunities: [opportunity({ kind: "recurring_failure" })],
      arguments: { mode: "derive", intent: "Make measure reliable" },
      expected: { started: false, message: /cannot start skill__author to wrap a single base-skill failure/i },
    },
    {
      label: "single base-skill thrash",
      opportunities: [opportunity({ kind: "skill_thrash" })],
      arguments: { mode: "derive", intent: "Make measure robust" },
      expected: { started: false, message: /cannot start skill__author to wrap a single base-skill failure/i },
    },
    {
      label: "base skill underperforming",
      opportunities: [opportunity({ kind: "skill_underperforming" })],
      arguments: { mode: "derive", intent: "Make measure reliable" },
      expected: { started: false, message: /cannot start skill__author to wrap a single base-skill failure/i },
    },
    {
      label: "base skill effect reverted",
      opportunities: [opportunity({ kind: "effect_reverted" })],
      arguments: { mode: "derive", intent: "Make measure reliable" },
      expected: { started: false, message: /cannot start skill__author to wrap a single base-skill failure/i },
    },
    {
      label: "single base-skill batch repetition",
      opportunities: [opportunity({
        kind: "repeated_success_sequence",
        facts: { pattern: "single_skill_batch", repetitions: 5 },
      })],
      arguments: { mode: "derive", intent: "Wrap one repeated skill" },
      expected: { started: false, message: /Single base-skill batch repetition/i },
    },
    {
      label: "fabricated opportunityId cannot bypass base-skill guardrail",
      opportunities: [opportunity({ kind: "recurring_failure" })],
      opportunityId: "fabricated-opp-id",
      arguments: { mode: "derive", intent: "Make measure reliable" },
      expected: { started: false, message: /Identify one of the supplied opportunityIds/i },
    },
    {
      label: "omitted opportunityId in multi-opportunity batch with base-skill failure is rejected",
      opportunities: [
        opportunity({ opportunityId: "opp-base", kind: "recurring_failure" }),
        opportunity({
          opportunityId: "opp-workflow",
          kind: "repeated_success_sequence",
          facts: { pattern: "multi_step_workflow", sequenceLength: 3 },
        }),
      ],
      opportunityId: null,
      arguments: { mode: "derive", intent: "Compose a workflow" },
      expected: { started: false, message: /Identify the supplied opportunityId/i },
    },
    {
      label: "explicit workflow opportunityId in multi-opportunity batch with base-skill failure succeeds",
      opportunities: [
        opportunity({ opportunityId: "opp-base", kind: "recurring_failure" }),
        opportunity({
          opportunityId: "opp-workflow",
          kind: "repeated_success_sequence",
          facts: { pattern: "multi_step_workflow", sequenceLength: 3 },
        }),
      ],
      opportunityId: "opp-workflow",
      arguments: { mode: "derive", intent: "Compose a reusable workflow" },
      expected: { started: true },
    },
    {
      label: "recurring failure already covered by a derived skill",
      opportunities: [opportunity({ kind: "recurring_failure", relatedSkills: [derived] })],
      arguments: { mode: "derive", intent: "Extend the derived workflow" },
      expected: { started: true },
    },
  ];

  for (const scenario of scenarios) {
    const { opportunities } = toolsFor(createHub());
    let starts = 0;
    let toolResult = "";
    let systemPrompt = "";
    let finish!: () => void;
    const finished = new Promise<void>(resolve => { finish = resolve; });
    const triage = createLearningTriageSubagent({
      sessionId: TOOL_CONTEXT.sessionId,
      modelName: "fake",
      hasActiveAuthorJob: () => false,
      learningOpportunitiesTool: opportunities,
      capabilityListTool: {
        ...opportunities,
        name: "capability__list",
        parameters: { type: "object" },
        async handler() {
          return { status: "completed", content: '{"items":[]}' };
        },
      },
      skillAuthorTool: {
        ...opportunities,
        name: "skill__author",
        parameters: { type: "object" },
        listDerivedSkillCoverage: async () => [{ ref: derived, status: "active", dependencies: [] }],
        async handler() {
          starts += 1;
          return { status: "completed", content: "Job started" };
        },
      },
      model: {
        id: "fake",
        async generate(request) {
          const metadata = { providerId: "fake", model: request.model };
          systemPrompt ||= request.messages.find(message => message.role === "system")?.content ?? "";
          const started = request.messages.find(message => message.toolCallId === "start");
          if (started) {
            toolResult = started.content ?? "";
            return { finishReason: "stop", metadata };
          }
          const listed = request.messages.find(message => message.toolCallId === "list");
          if (listed) {
            const opportunityId =
              scenario.opportunityId === null
                ? undefined
                : (scenario.opportunityId ?? scenario.opportunities[0]!.opportunityId);
            return {
              finishReason: "tool_calls",
              metadata,
              toolCalls: [{
                id: "start",
                name: "skill__author",
                arguments: opportunityId === undefined
                  ? { ...scenario.arguments }
                  : { ...scenario.arguments, opportunityId },
              }],
            };
          }
          return {
            finishReason: "tool_calls",
            metadata,
            toolCalls: [{ id: "list", name: "capability__list", arguments: {} }],
          };
        },
      },
      onRunFinished: () => finish(),
    });
    try {
      assert.equal(triage.trigger(scenario.opportunities), true, scenario.label);
      await finished;
      assert.equal(starts, scenario.expected.started ? 1 : 0, scenario.label);
      if (scenario.expected.started) {
        assert.equal(toolResult, "Job started", scenario.label);
      } else {
        assert.match(toolResult, scenario.expected.message, scenario.label);
      }
      assert.match(systemPrompt, /Curator discipline/i, scenario.label);
      assert.match(
        systemPrompt,
        /Never author a thin wrapper around a single base Skill/i,
        scenario.label
      );
      assert.match(
        systemPrompt,
        /single_skill_batch repetition of one base Skill is equally forbidden/i,
        scenario.label
      );
      assert.match(
        systemPrompt,
        /repeated_success_sequence that combines multiple distinct capabilities \(distinctSkills >= 2/i,
        scenario.label
      );
      assert.match(
        systemPrompt,
        /NOT a thin wrapper merely because it has only two steps/i,
        scenario.label
      );
      assert.doesNotMatch(systemPrompt, /recurring failure with a clear workaround/i, scenario.label);
    } finally {
      await triage.dispose();
    }
  }
});

function call(
  tool: RegisteredTool,
  args: Record<string, unknown>
): ReturnType<RegisteredTool["handler"]> {
  return tool.handler(args, TOOL_CONTEXT as never);
}

function createHub(): ReturnType<typeof createLearningSignalHub> {
  return createLearningSignalHub({
    clock: () => START,
    store: createInMemoryLearningOpportunityStore(),
    limits: { batchMax: 4, batchWindowMs: 0 },
  });
}

function toolsFor(hub: ReturnType<typeof createLearningSignalHub>) {
  const tools = createLearningTools({
    hub,
    sessionKey: "session-1",
    clock: () => START,
  });
  const opportunities = tools.find(
    (tool) => tool.name === LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities
  )!;
  const flag = tools.find(
    (tool) => tool.name === LEARNING_OPPORTUNITY_TOOL_NAMES.flag
  )!;
  return { tools, opportunities, flag };
}

function parseContent(result: { content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

function assertFactOnly(text: string): void {
  const lower = text.toLowerCase();
  for (const word of [
    "should",
    "recommend",
    "next step",
    "you must",
    "try to",
    "consider",
  ]) {
    assert.ok(!lower.includes(word), `${word} in ${text}`);
  }
}

describe("learning tools and delivery", () => {
  it("flags a fact and lists/reads/updates the opportunity", async () => {
    const hub = createHub();
    const { opportunities, flag } = toolsFor(hub);
    const flagged = await call(flag, {
      note: "target_unreachable repeated",
      evidenceRefs: [{ type: "event", eventId: "event-1" }],
      remindInSeconds: 60,
    });
    assert.equal(flagged.status, "completed");
    const created = parseContent(flagged);
    assert.equal(created.kind, "agent_flagged");
    assert.equal(created.status, "snoozed");

    const listed = await call(opportunities, { op: "list" });
    assert.equal(listed.status, "completed");
    const listContent = parseContent(listed);
    assert.equal((listContent.opportunities as unknown[]).length, 1);

    const id = created.opportunityId as string;
    const read = await call(opportunities, {
      op: "read",
      opportunityId: id,
    });
    assert.equal(read.status, "completed");
    assert.equal(parseContent(read).opportunityId, id);

    const snoozed = await call(opportunities, {
      op: "snooze",
      opportunityId: id,
      until: new Date(START + 120_000).toISOString(),
    });
    assert.equal(snoozed.status, "completed");
    assert.equal(parseContent(snoozed).status, "snoozed");

    const dismissed = await call(opportunities, {
      op: "dismiss",
      opportunityId: id,
      reason: "not relevant",
    });
    assert.equal(dismissed.status, "completed");
    assert.equal(parseContent(dismissed).status, "dismissed");

    const addressed = await call(opportunities, {
      op: "mark_addressed",
      opportunityId: id,
      evidenceRef: { type: "memory_record", recordId: "lesson-1" },
    });
    assert.equal(addressed.status, "completed");
    assert.equal(parseContent(addressed).status, "addressed");
  });

  it("accepts every evidence reference shape", async () => {
    const hub = createHub();
    const { opportunities } = toolsFor(hub);
    const refs = [
      { type: "execution", executionId: "e" },
      { type: "event", eventId: "e" },
      { type: "world_revision", revision: "r" },
      { type: "registry_mutation", mutationId: "m" },
      { type: "memory_record", recordId: "m" },
    ];
    for (const [index, evidenceRef] of refs.entries()) {
      const created = await hub.flag("session-1", {
        note: `fact ${index}`,
        evidenceRefs: [{ type: "event", eventId: `e${index}` }],
      });
      const result = await call(opportunities, {
        op: "mark_addressed",
        opportunityId: created.opportunityId,
        evidenceRef,
      });
      assert.equal(result.status, "completed", evidenceRef.type);
    }
    const created = await hub.flag("session-1", {
      note: "invalid ref",
      evidenceRefs: [{ type: "event", eventId: "e" }],
    });
    const invalid = await call(opportunities, {
      op: "mark_addressed",
      opportunityId: created.opportunityId,
      evidenceRef: { type: "unknown", id: "x" },
    });
    assert.equal(invalid.status, "failed");
    for (const evidenceRef of [
      { type: "execution", executionId: "" },
      { type: "event", eventId: "" },
      { type: "world_revision", revision: "" },
      { type: "registry_mutation", mutationId: "" },
      { type: "memory_record", recordId: "" },
    ]) {
      assert.equal(
        (await call(opportunities, {
          op: "mark_addressed",
          opportunityId: created.opportunityId,
          evidenceRef,
        })).status,
        "failed"
      );
    }
  });

  it("rejects invalid tool arguments without changing state", async () => {
    const hub = createHub();
    const { opportunities, flag } = toolsFor(hub);
    const cases: Record<string, unknown>[] = [
      { op: "other" },
      { op: "read" },
      { op: "list", status: "bogus" },
      { op: "list", limit: 1.5 },
      { op: "read", opportunityId: "missing" },
      { op: "snooze", opportunityId: "x", until: "not-a-date" },
      { op: "snooze", opportunityId: "x" },
      { op: "dismiss", opportunityId: "x", reason: "" },
      { op: "mark_addressed", opportunityId: "x", evidenceRef: {} },
    ];
    for (const args of cases) {
      const result = await call(opportunities, args);
      assert.equal(result.status, "failed");
    }
    for (const args of [
      { note: "", evidenceRefs: [{ type: "event", eventId: "e" }] },
      { note: "x", evidenceRefs: [] },
      { note: "x", evidenceRefs: [{}] },
      { note: "x", evidenceRefs: [{ type: "event", eventId: "e" }], remindInSeconds: 0 },
      { note: "x".repeat(201), evidenceRefs: [{ type: "event", eventId: "e" }] },
      { note: "x", evidenceRefs: [{ type: "event", eventId: "e" }], remindInSeconds: 3_601 },
    ]) {
      const result = await call(flag, args);
      assert.equal(result.status, "failed");
    }
    assert.deepEqual(await hub.list("session-1"), []);
  });

  it("delivers at most three fact-only tail signals plus a count", async () => {

    const hub = createHub();
    for (let index = 0; index < 4; index += 1) {
      await hub.flag("session-1", {
        note: `fact ${index}`,
        evidenceRefs: ["e0", "e1", "e2", "e3", "e4"].map((eventId) => ({ type: "event", eventId })),
      });
    }
    const delivered = await hub.drainPassive("session-1", START, 4);
    assert.equal(delivered.length, 4);
    const signals = learningContextSignals(delivered, () => START);
    assert.equal(signals.length, 4);
    for (const [index, signal] of signals.slice(0, 3).entries()) {
      assert.deepEqual(signal.opportunity, delivered[index]!.opportunity);
      assert.match(signal.summary, /^\[agent_flagged\] \(.+?\)/);
      assert.match(signal.summary, /fact \d/);
      assert.doesNotMatch(signal.summary, /event:e\d/);
      assert.deepEqual(signal.references, ["event:e0", "event:e1", "event:e2"]);
      assert.match(signal.summary, /inspect/);
      assertFactOnly(signal.summary);
      assert.equal(signal.source, "learning_opportunity");
      assert.ok(signal.id.startsWith("learning:"));
    }
    assert.equal(signals[3]!.summary, "Additional learning opportunities: 1");
    assertFactOnly(signals[3]!.summary);
    const candidate = {
      ...delivered[3]!,
      opportunity: {
        ...delivered[3]!.opportunity,
        kind: "untried_candidate" as const,
        relatedSkills: [{ namespace: "test", skillId: "trial", version: "1", contentHash: "sha256:example" }],
      },
    };
    const withTrial = learningContextSignals([...delivered, candidate], () => START);
    assert.match(withTrial[3]!.summary, /test\/trial@1#sha256:example.*skill__execute.*promote_after_trial/);
    assert.equal(withTrial[4]!.summary, "Additional learning opportunities: 1");

    const seqHub = createHub();
    seqHub.registerDetector({
      id: "seq-detector",
      subscribes: ["session"],
      onFact(fact): readonly LearningSignal[] {
        return Array.from({ length: 4 }, (_, idx) => ({
          kind: "repeated_success_sequence" as const,
          key: `rep-seq-${idx}`,
          severity: "notable" as const,
          facts: { pattern: "single_skill_batch", repetitions: 5 },
          evidenceRefs: [{ type: "execution" as const, executionId: `ex-${idx}` }],
          observedAt: new Date(fact.at).toISOString(),
          source: "generic_detector" as const,
        }));
      },
    });
    await seqHub.observe("session-seq", { source: "session", at: START, data: null });
    const seqDelivered = await seqHub.drainPassive("session-seq", START, 1);
    const [seqSignal] = learningContextSignals(seqDelivered, () => START);
    assert.equal(
      seqSignal!.summary.split(" | ").at(-1),
      "Options: inspect (learning__opportunities read) / skill__sequence / skill__author / skill__manage"
    );
    assertFactOnly(seqSignal!.summary);

    const [example] = delivered;
    for (const matchingDerivedSkill of [undefined, "active derived skill"]) {
      const [notice] = learningContextSignals([{
        ...example!, opportunity: { ...example!.opportunity, kind: "repeated_preemption" }, matchingDerivedSkill,
      }], () => START);
      assert.equal(notice.summary.split(" | ").at(-1),
        "Options: inspect (learning__opportunities read) / reflex__list / reflex__clear / skill__author / skill__manage");
      assertFactOnly(notice.summary);
    }
    for (const [kind, expectedGuidance] of [
      ["setback", "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__design"],
      ["recurring_failure", "Diagnose preconditions, inputs, or local terrain/state before treating a base Skill failure as a blanket ban; inspect (learning__opportunities read) / resource__query / adjust method or dismiss"],
      ["skill_thrash", "Break oscillation by diagnosing the shared blocker or changing preconditions/method rather than banning a general capability; inspect (learning__opportunities read) / dismiss"],
      ["skill_underperforming", "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__design"],
      ["effect_reverted", "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__design"],
      ["agent_flagged", "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__design"],
    ] as const) {
      const [signal] = learningContextSignals([
        { ...example!, opportunity: { ...example!.opportunity, kind } },
      ], () => START);
      assert.equal(signal!.summary.split(" | ").at(-1), expectedGuidance, kind);
      assertFactOnly(signal!.summary);
    }
  });

  it("shows a detector's windowed occurrence count instead of the lifetime total", async () => {
    const hub = createHub();
    const base = await hub.flag("session-1", {
      note: "boundary rejection",
      evidenceRefs: [{ type: "event", eventId: "event-1" }],
    });
    const cases = [
      {
        label: "positive windowed count",
        facts: { occurrences: 3, errorCode: "insufficient_evidence" },
        matches: /notable, recent=3/,
        absent: ["173", "occurrences="],
      },
      {
        label: "no windowed count",
        facts: { errorCode: "insufficient_evidence" },
        matches: /notable, occurrences=173/,
        absent: ["recent="],
      },
      {
        label: "zero is not a windowed count",
        facts: { occurrences: 0 },
        matches: /notable, occurrences=173/,
        absent: ["recent="],
      },
      {
        label: "non-numeric fact",
        facts: { occurrences: "unknown" },
        matches: /notable, occurrences=173/,
        absent: ["recent="],
      },
    ] as const;
    for (const { label, facts, matches, absent } of cases) {
      const [signal] = learningContextSignals([{
        delivery: "passive",
        opportunity: {
          ...base, kind: "recurring_failure", severity: "notable", occurrences: 173, facts,
        },
      }], () => START);
      assert.match(signal!.summary, matches, label);
      for (const text of absent) {
        assert.equal(signal!.summary.includes(text), false, `${label}: ${signal!.summary}`);
      }
      assertFactOnly(signal!.summary);
    }
  });

  it("keeps the lifetime occurrence total in detailed opportunity reads", async () => {
    const hub = createHub();
    hub.registerDetector({
      id: "windowed-recurring",
      subscribes: ["session"],
      onFact(fact): readonly LearningSignal[] {
        return [{
          kind: "recurring_failure",
          key: "recurring:boundary:insufficient_evidence",
          severity: "notable",
          facts: { occurrences: 3, errorCode: "insufficient_evidence" },
          evidenceRefs: [{ type: "event", eventId: "event-1" }],
          observedAt: new Date(fact.at).toISOString(),
          source: "generic_detector",
        }];
      },
    });
    for (let index = 0; index < 173; index += 1) {
      await hub.observe("session-1", { source: "session", at: START, data: null });
    }
    const { opportunities } = toolsFor(hub);
    const listed = parseContent(await call(opportunities, { op: "list" }));
    const opportunityId = (listed.opportunities as Record<string, unknown>[])[0]!.opportunityId;
    const read = parseContent(await call(opportunities, { op: "read", opportunityId }));
    assert.equal(read.occurrences, 173);
    assert.deepEqual(read.facts, { occurrences: 3, errorCode: "insufficient_evidence" });
  });

  it("limits one passive drain without consuming the remainder", async () => {
    const hub = createHub();
    for (let index = 0; index < 4; index += 1) {
      await hub.flag("session-1", {
        note: `fact ${index}`,
        evidenceRefs: [{ type: "event", eventId: `e${index}` }],
      });
    }
    assert.equal(
      (await hub.drainPassive("session-1", START, 3)).length,
      3
    );
    assert.equal(
      (await hub.list("session-1", { status: "open" })).length,
      1
    );
  });

  it("routes learning wakeups by severity and occurrence and delivers their facts", async () => {
    const hub = createHub();
    hub.registerDetector({
      id: "severe",
      subscribes: ["session"],
      onFact(fact): readonly LearningSignal[] {
        return [
          {
            kind: "setback",
            key: "severe-key",
            severity: "severe",
            facts: { eventType: "player.died" },
            evidenceRefs: [{ type: "event", eventId: "e-1" }],
            observedAt: new Date(fact.at).toISOString(),
            source: "adapter_declared",
          },
        ];
      },
    });
    await hub.observe("session-1", {
      source: "session",
      at: START,
      data: null,
    });
    const wakeups = await hub.drainWakeups("session-1", START);
    assert.equal(wakeups.length, 1);
    const first = wakeups[0]!;
    assert.equal(first.opportunity.occurrences, 1);

    const source = createLearningEventSource({
      gameId: "gridworld",
      clock: () => START,
      availableToolPackages: ["cognitive-learning", "skill-access", "reflex"],
    });
    const raw: unknown[] = [];
    const unsubscribe = await source.source.subscribe((value) => {
      raw.push(value);
    });
    const normalizer = source.normalizerFor("ses_1");
    const cases = [
      { severity: "severe", occurrences: 1, urgency: "critical", hint: "deliberate_wakeup" },
      { severity: "severe", occurrences: 2, urgency: "critical", hint: "fast_wakeup" },
      { severity: "severe", occurrences: 24, urgency: "critical", hint: "fast_wakeup" },
      { severity: "notable", occurrences: 1, urgency: "high", hint: "fast_wakeup" },
    ] as const;
    for (const [index, { severity, occurrences, urgency, hint }] of cases.entries()) {
      const label = `${severity} occurrence ${occurrences}`;
      const opportunity = { ...first.opportunity, severity, occurrences };
      assert.equal(source.emit({ ...first, opportunity }), true, label);
      const signal = normalizer.normalize(raw[index]);
      assert.ok(signal !== null && !Array.isArray(signal), label);
      assert.equal(signal.source, LEARNING_EVENT_SOURCE_ID, label);
      assert.equal(signal.sessionId, "ses_1", label);
      assert.equal(signal.category, "learning", label);
      assert.equal(signal.type, "ludens.learning.opportunity", label);
      assert.equal(signal.urgency, urgency, label);
      assert.equal(signal.handlingHint, hint, label);
      assert.equal(signal.sequence, index + 1, label);
      assertFactOnly(signal.summary);
      assert.deepEqual(JSON.parse(signal.summary), {
        opportunityId: first.opportunity.opportunityId,
        kind: "setback",
        key: "severe-key",
        severity,
        occurrences,
        facts: { eventType: "player.died" },
        evidenceRefs: [{ type: "event", eventId: "e-1" }],
        relatedSkills: [],
        availableToolPackages: ["cognitive-learning", "skill-access", "reflex"],
      }, label);
    }

    unsubscribe();
    assert.equal(source.emit(first), false);
    await source.source.subscribe(() => undefined);
    assert.equal(source.emit(first), true);
    for (const envelope of [{ deliverable: first }, { deliverable: first, sequence: "not-a-number" }]) {
      const signal = normalizer.normalize(envelope);
      assert.ok(signal !== null && !Array.isArray(signal));
      assert.equal(signal.sequence, 0);
    }
    const noListener = createLearningEventSource({ gameId: "gridworld" });
    assert.equal(noListener.emit(first), false);
    assert.equal(
      noListener.normalizerFor("ses_1" as never).normalize(null),
      null
    );
    assert.equal(
      noListener.normalizerFor("ses_1" as never).normalize({
        deliverable: null,
      }),
      null
    );
    assert.equal(
      noListener.normalizerFor("ses_1" as never).normalize({
        deliverable: {},
      }),
      null
    );
  });

  it("disambiguates bounded-window recentOccurrences from lifetimeOccurrences in wakeup event summaries", async () => {
    const hub = createHub();
    const base = await hub.flag("session-1", {
      note: "excavate support missing",
      evidenceRefs: [{ type: "event", eventId: "e-1" }],
    });
    const source = createLearningEventSource({
      gameId: "minecraft",
      clock: () => START,
      availableToolPackages: ["learning"],
    });
    const raw: unknown[] = [];
    await source.source.subscribe((value) => {
      raw.push(value);
    });
    const normalizer = source.normalizerFor("ses_1");

    const cases = [
      {
        label: "positive windowed occurrences splits recentOccurrences and lifetimeOccurrences",
        facts: { occurrences: 3, errorCode: "support_missing" },
        lifetime: 121,
        expectedPayload: {
          opportunityId: base.opportunityId,
          kind: "recurring_failure",
          key: base.key,
          severity: "notable",
          recentOccurrences: 3,
          lifetimeOccurrences: 121,
          facts: { errorCode: "support_missing" },
          evidenceRefs: base.evidenceRefs,
          relatedSkills: [],
          availableToolPackages: ["learning"],
        },
      },
      {
        label: "non-windowed detector keeps occurrences field unchanged",
        facts: { eventType: "player.died" },
        lifetime: 15,
        expectedPayload: {
          opportunityId: base.opportunityId,
          kind: "recurring_failure",
          key: base.key,
          severity: "notable",
          occurrences: 15,
          facts: { eventType: "player.died" },
          evidenceRefs: base.evidenceRefs,
          relatedSkills: [],
          availableToolPackages: ["learning"],
        },
      },
      {
        label: "zero facts.occurrences falls back to occurrences",
        facts: { occurrences: 0, errorCode: "none" },
        lifetime: 7,
        expectedPayload: {
          opportunityId: base.opportunityId,
          kind: "recurring_failure",
          key: base.key,
          severity: "notable",
          occurrences: 7,
          facts: { occurrences: 0, errorCode: "none" },
          evidenceRefs: base.evidenceRefs,
          relatedSkills: [],
          availableToolPackages: ["learning"],
        },
      },
    ] as const;

    for (const [index, row] of cases.entries()) {
      const opportunity = {
        ...base,
        kind: "recurring_failure" as const,
        severity: "notable" as const,
        occurrences: row.lifetime,
        facts: row.facts,
      };
      assert.equal(source.emit({ delivery: "deliberate_wakeup", opportunity }), true, row.label);
      const signal = normalizer.normalize(raw[index]);
      assert.ok(signal !== null && !Array.isArray(signal), row.label);
      assert.deepEqual(JSON.parse(signal.summary), row.expectedPayload, row.label);
    }
  });

  it("uses the wall clock when none is injected", async () => {
    const hub = createHub();
    const tools = createLearningTools({ hub, sessionKey: "session-1" });
    const flag = tools.find(
      (tool) => tool.name === LEARNING_OPPORTUNITY_TOOL_NAMES.flag
    )!;
    const result = await call(flag, {
      note: "clock",
      evidenceRefs: [{ type: "event", eventId: "e" }],
    });
    assert.equal(result.status, "completed");
  });

  it("reports incomplete authoring outcomes and preserves the job evidence", async () => {
    const source = createLearningEventSource({ gameId: "gridworld", clock: () => START });
    const raw: unknown[] = [];
    const unsubscribe = await source.source.subscribe((value) => { raw.push(value); });
    const normalizer = source.normalizerFor("ses_1");
    const validated = {
      candidateRef: {
        namespace: "gridworld", skillId: "navigation.batch", version: "1.0.0",
        contentHash: "sha256:candidate",
      },
      validationStatus: "passed",
      inputHint: "navigation.batch(metadata?: string, destination: object)",
      requiredInputKeys: ["destination"],
    };
    const cases = [
      { status: "failed", errorCode: "cannot_complete", errorMessage: "Invalid syntax" },
      { status: "cancelled", errorCode: "cancelled", errorMessage: "Cancelled by agent" },
      { status: "failed", ...validated, errorCode: "timeout", errorMessage: "Handoff timed out" },
      { status: "completed", ...validated, trialSuggestion: "Trial the candidate" },
    ] as const;
    for (const [index, fields] of cases.entries()) {
      const summary = { jobId: `job-${index}`, mode: "derive" as const, summary: "Authoring result ".repeat(150), ...fields };
      assert.equal(source.emitSkillAuthorResult({
        ...summary,
        sessionId: "ses_1",
        intent: "Compose navigation actions",
        targetSkills: [],
        stage: "finished",
        createdAt: START,
        updatedAt: START,
        modelCalls: 1,
        toolCalls: 1,
      }), true, summary.jobId);
      const signal = normalizer.normalize(raw[index]);
      assert.ok(signal !== null && !Array.isArray(signal), summary.jobId);
      assert.doesNotThrow(() => validateGameSignal(signal), summary.jobId);
      assert.ok(signal.summary.length <= 600, summary.jobId);
      const payload = signal.payload as Record<string, unknown>;
      assert.equal(payload.jobId, summary.jobId);
      assert.equal(payload.summary, summary.summary);
      assert.equal(payload.status, fields.status);
      if ("candidateRef" in fields) {
        assert.deepEqual(payload.candidateRef, validated.candidateRef);
        assert.equal(payload.skillId, "navigation.batch");
        assert.equal(payload.version, "1.0.0");
        assert.equal(payload.validation, "passed");
        assert.equal(payload.inputHint, validated.inputHint);
      }
      if (fields.status === "completed") {
        assert.equal(payload.trialSuggestion, fields.trialSuggestion);
        for (const fragment of ["navigation.batch@1.0.0", "sha256:candidate", "passed", "destination", "skill__execute", "promote_after_trial"]) {
          assert.ok(signal.summary.includes(fragment), fragment);
        }
        assert.doesNotMatch(signal.summary, /metadata/);
      } else {
        assert.equal(payload.errorMessage, fields.errorMessage);
        assert.ok(signal.summary.includes(fields.errorCode), fields.errorCode);
        assert.match(signal.summary, /insufficient evidence to mark a related learning opportunity addressed/i);
      }
    }
    const oversized = {
      ...validated, status: "completed", mode: "derive", jobId: "job-large",
      summary: "结果".repeat(1_000), inputHint: "🌱".repeat(2_000), trialSuggestion: "证据".repeat(1_000),
    };
    const largeSignal = normalizer.normalize({ sequence: 5, skillAuthorResult: oversized });
    assert.ok(largeSignal !== null && !Array.isArray(largeSignal));
    assert.doesNotThrow(() => validateGameSignal(largeSignal));
    assert.ok(Buffer.byteLength(JSON.stringify(largeSignal.payload), "utf8") <= 12_000);
    const largePayload = largeSignal.payload as Record<string, unknown>;
    assert.deepEqual(largePayload.candidateRef, validated.candidateRef);
    assert.equal(largePayload.detailsTruncated, true);
    assert.match(String(largePayload.trialSuggestion), /^证据/);
    const oversizedRef = normalizer.normalize({
      sequence: 6, skillAuthorResult: {
        ...oversized, candidateRef: { ...validated.candidateRef, version: "long-version".repeat(1_200) },
      },
    });
    assert.ok(oversizedRef !== null && !Array.isArray(oversizedRef));
    assert.doesNotThrow(() => validateGameSignal(oversizedRef));
    const fallback = oversizedRef.payload as Record<string, unknown>;
    assert.equal(fallback.jobId, "job-large");
    assert.equal(fallback.validation, "passed");
    assert.equal(fallback.candidateRef, undefined, "a partial reference cannot identify an executable revision");
    assert.match(String(fallback.refLookup), /skill__author/);
    unsubscribe();
  });

  it("publishes a learning tool package", () => {
    const pkg = createLearningToolPackage();
    assert.equal(pkg.manifest.id, "learning");
    assert.deepEqual(
      [...pkg.manifest.toolNames].sort(),
      Object.values(LEARNING_OPPORTUNITY_TOOL_NAMES).sort()
    );
  });

  it("keeps a dismissed key silent during its cooldown", async () => {
    const hub = createHub();
    const { opportunities } = toolsFor(hub);
    await hub.flag("session-1", {
      note: "dismiss me",
      evidenceRefs: [{ type: "event", eventId: "e" }],
    });
    const [created] = await hub.list("session-1");
    await call(opportunities, {
      op: "dismiss",
      opportunityId: created!.opportunityId,
      reason: "not useful",
    });
    assert.deepEqual(
      await hub.drainPassive("session-1", START + 60_000, 4),
      []
    );
  });
});
it("disposes triage while the read-only derived catalog is stalled", { timeout: 2_000 }, async () => {
  const hub = createHub();
  const flagged = await hub.flag("session-1", { note: "Observed failure", evidenceRefs: [{ type: "event", eventId: "e" }] });
  const { opportunities } = toolsFor(hub);
  let reading!: () => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const results: string[] = [];
  const triage = createLearningTriageSubagent({
    sessionId: "ses_1", modelName: "fake", hasActiveAuthorJob: () => false,
    model: { id: "unused", async generate() { throw new Error("unexpected model call"); } },
    learningOpportunitiesTool: opportunities, capabilityListTool: opportunities,
    skillAuthorTool: { ...opportunities, async listDerivedSkillCoverage() { reading(); return new Promise(() => {}); } },
    onRunFinished: result => results.push(result.status),
  });
  assert.ok(triage.trigger([{ ...flagged, kind: "recurring_failure" }]));
  await started;
  await triage.dispose();
  assert.deepEqual(results, ["aborted"]);
});
it("blocks redundant background starts in mixed batches and forwards an explicit coverage gap", async (t) => {
  const hub = createHub();
  const { opportunities } = toolsFor(hub);
  const flagged = await hub.flag("session-1", { note: "failure", evidenceRefs: [{ type: "event", eventId: "failure" }] });
  const base = { namespace: "fixture", skillId: "inspect", version: "1", contentHash: "hash-1" };
  const summary = { ...base, skillId: "summary" };
  const observed = { ...flagged, kind: "recurring_failure" as const, relatedSkills: [base, summary] };
  let complete!: () => void;
  const finished = new Promise<void>(resolve => { complete = resolve; });
  const author = createSkillAuthorSubagent({
    modelName: "author", principalKey: "owner", managementTool: opportunities,
    model: { id: "author", async generate() { return { finishReason: "stop", content: "Done.", metadata: { providerId: "author", model: "author" } }; } },
    capabilityProvider: { id: "catalog", kind: "capability", scope: "general", async search() {
      return { entries: [], references: [], issues: [], truncated: false, completeness: "complete" };
    } },
  });
  t.after(() => author.dispose());
  const replies: string[] = [];
  let turn = 0;
  const triage = createLearningTriageSubagent({
    sessionId: "ses_1", modelName: "test", hasActiveAuthorJob: () => false,
    learningOpportunitiesTool: opportunities,
    capabilityListTool: { ...opportunities, name: "capability__list", parameters: { type: "object" },
      async handler() { return { status: "completed", content: "{}" }; } },
    skillAuthorTool: {
      ...author.tool,
      async listDerivedSkillCoverage() { return [{ ref: summary, status: "validated", dependencies: [base, summary] }]; },
    },
    model: { id: "test", async generate(request) {
      const metadata = { providerId: "test", model: "test" };
      turn++;
      if (turn === 1) return { metadata, finishReason: "tool_calls", toolCalls: [
        { id: "discover", name: "capability__list", arguments: {} },
      ] };
      const args = { mode: "derive", intent: "Measure again" };
      const distinct = { ...args, opportunityId: observed.opportunityId, coverageGap: "Include timestamps." };
      if (turn === 2) return { metadata, finishReason: "tool_calls", toolCalls: [
        { id: "unspecified", name: "skill__author", arguments: args },
        { id: "duplicate", name: "skill__author", arguments: { ...args, opportunityId: observed.opportunityId } },
        { id: "blank", name: "skill__author", arguments: { ...distinct, intent: "   " } },
        { id: "too-long", name: "skill__author", arguments: { ...distinct, intent: "x".repeat(6000) } },
      ] };
      if (turn === 3) {
        replies.push(...request.messages.slice(-4).map(message => message.content!));
        return { metadata, finishReason: "tool_calls", toolCalls: [
          { id: "distinct", name: "skill__author", arguments: { ...args, opportunityId: observed.opportunityId, coverageGap: "Include timestamps." } },
        ] };
      }
      return { metadata, finishReason: "stop" };
    } },
    onRunFinished: complete,
  });
  t.after(() => triage.dispose());
  assert.ok(triage.trigger([observed, { ...flagged, opportunityId: "unrelated" }]));
  await finished;
  assert.match(replies[0]!, /opportunityId/);
  assert.match(replies[1]!, /validated.*summary.*coverageGap/);
  assert.match(replies[2]!, /intent must be a non-empty string/);
  assert.match(replies[3]!, /6000-character author brief/);
  assert.deepEqual(author.readJobs("ses_1").map(job => job.intent), ["Measure again\nRequested difference: Include timestamps."]);
});
