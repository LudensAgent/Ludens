import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createInMemoryLearningOpportunityStore,
  createLearningSignalHub,
  type LearningSignal,
} from "@ludens/composition/learning-signals";
import type { RegisteredTool } from "@ludens/core/tools";
import {
  createLearningEventSource,
  createLearningToolPackage,
  createLearningTools,
  LEARNING_EVENT_SOURCE_ID,
  LEARNING_OPPORTUNITY_TOOL_NAMES,
  learningContextSignals,
} from "@ludens/composition/learning-tools";

const START = Date.parse("2026-11-20T00:00:00.000Z");
const TOOL_CONTEXT = {
  sessionId: "ses_1",
  turnId: "turn_1",
  runId: "run_1",
  toolCallId: "call_1",
  signal: new AbortController().signal,
};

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
        evidenceRefs: [{ type: "event", eventId: `e${index}` }],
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
      assert.match(signal.summary, /event:e\d/);
      assert.match(signal.summary, /inspect/);
      assertFactOnly(signal.summary);
      assert.equal(signal.source, "learning_opportunity");
      assert.ok(signal.id.startsWith("learning:"));
    }
    assert.equal(signals[3]!.summary, "Additional learning opportunities: 1");
    assertFactOnly(signals[3]!.summary);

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
    for (const kind of [
      "setback", "recurring_failure", "skill_thrash", "skill_underperforming",
      "effect_reverted", "agent_flagged",
    ] as const) {
      const [signal] = learningContextSignals([
        { ...example!, opportunity: { ...example!.opportunity, kind } },
      ], () => START);
      assert.equal(
        signal!.summary.split(" | ").at(-1),
        "Options: inspect (learning__opportunities read) / skill__author / skill__manage / reflex__set",
        kind
      );
    }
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
      inputHint: "navigation.batch(destination)",
    };
    const cases = [
      { status: "failed", errorCode: "cannot_complete", errorMessage: "Invalid syntax" },
      { status: "cancelled", errorCode: "cancelled", errorMessage: "Cancelled by agent" },
      { status: "failed", ...validated, errorCode: "timeout", errorMessage: "Handoff timed out" },
      { status: "completed", ...validated, trialSuggestion: "Trial the candidate" },
    ] as const;
    for (const [index, fields] of cases.entries()) {
      const summary = { jobId: `job-${index}`, mode: "derive" as const, summary: "Authoring result", ...fields };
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
      const { outcomeFact, ...jobFields } = JSON.parse(signal.summary);
      assert.deepEqual(jobFields, summary, summary.jobId);
      if (fields.status === "completed") {
        assert.equal(outcomeFact, undefined);
      } else {
        assert.match(outcomeFact ?? "", /No validated candidate was delivered as a completed result/, summary.jobId);
        assert.match(outcomeFact, /insufficient evidence to mark a related learning opportunity addressed/, summary.jobId);
        assert.match(outcomeFact, /retry skill__author/, summary.jobId);
      }
    }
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
