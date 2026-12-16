import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { ContractDefinition } from "@ludensagent/capabilities/validation/contracts";
import type { ModelProvider } from "@ludensagent/core/providers";
import type { RunId, SessionId, ToolCallId, TurnId } from "@ludensagent/core/protocol";
import { createLearningEventSource } from "@ludensagent/composition/learning-tools";
import { createReflexStore } from "@ludensagent/composition/reflex";
import {
  createReflexDesignSubagent,
  type ReflexDesignSkillContract,
} from "@ludensagent/composition/reflex-design";
import { inspectSameModelCacheCompatibility } from "@ludensagent/composition/session-service";
import { createSkillToolPackage } from "@ludensagent/composition/skills";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("Batch 2 composition improvements", () => {
  it("Seam 1: inspectSameModelCacheCompatibility flags window and reasoning mismatches on same-model profiles only", () => {
    const base = {
      provider: { providerId: "deepseek" },
      fast: "deepseek-flash",
      deliberate: "deepseek-flash",
    } as const;

    const cases = [
      {
        name: "heterogeneous two-model profile reports no same-model issues",
        models: {
          provider: { providerId: "multi" },
          fast: "fast-model",
          deliberate: "deep-model",
          fastTemplate: { reasoning: { enabled: false } },
          deliberateTemplate: { reasoning: { enabled: true, effort: "high" as const } },
        },
        expectedCodes: [] as string[],
      },
      {
        name: "aligned same-model profile (unified effort + shared watermarks) reports no issues",
        models: {
          ...base,
          fastTemplate: { reasoning: { enabled: true, effort: "low" as const } },
          deliberateTemplate: { reasoning: { enabled: true, effort: "low" as const } },
          retrospectiveTemplate: { reasoning: { enabled: true, effort: "low" as const } },
        },
        expectedCodes: [] as string[],
      },
      {
        name: "same-model with mismatched fast/deliberate watermarks and efforts reports both issues",
        models: {
          ...base,
          fastTemplate: {
            reasoning: { enabled: true, effort: "low" as const },
            context: {
              mode: "fast" as const,
              budget: { maxInputTokens: 40_000, maxOutputTokens: 2_048 },
              maxHistoryMessages: 115,
              historyRetainMessages: 32,
              maxDynamicEntries: 14,
              retrieval: "minimal" as const,
            },
          },
          deliberateTemplate: {
            reasoning: { enabled: true, effort: "high" as const },
            context: {
              mode: "deliberate" as const,
              budget: { maxInputTokens: 64_000, maxOutputTokens: 4_000 },
              maxHistoryMessages: 84,
              historyRetainMessages: 28,
              maxDynamicEntries: 20,
              retrieval: "full" as const,
            },
          },
          retrospectiveTemplate: {
            reasoning: { enabled: true, effort: "max" as const },
          },
        },
        expectedCodes: ["window_geometry_mismatch", "reasoning_cache_split"],
      },
      {
        name: "same-model with only retrospective effort elevated flags reasoning_cache_split",
        models: {
          ...base,
          fastTemplate: { reasoning: { enabled: true, effort: "low" as const } },
          deliberateTemplate: { reasoning: { enabled: true, effort: "low" as const } },
          retrospectiveTemplate: { reasoning: { enabled: true, effort: "max" as const } },
        },
        expectedCodes: ["reasoning_cache_split"],
      },
      {
        name: "same-model without retrospectiveTemplate and differing enabled flags reports reasoning_cache_split",
        models: {
          ...base,
          fastTemplate: { reasoning: { enabled: false } },
          deliberateTemplate: { reasoning: { enabled: true } },
        },
        expectedCodes: ["reasoning_cache_split"],
      },
    ];

    for (const tc of cases) {
      const issues = inspectSameModelCacheCompatibility(tc.models);
      assert.deepEqual(
        issues.map((issue) => issue.code),
        tc.expectedCodes,
        tc.name
      );
    }
  });

  it("Seam 2: skill-authoring-guide removes ludens.skill-ir authoring docs while directing reflexes to reflex__design", () => {
    const pkg = createSkillToolPackage();
    const guide = pkg.documents
      .flatMap((doc) => doc.sections)
      .map((section) => section.content)
      .join("\n");
    assert.match(guide, /ludens\.skill-js/);
    assert.match(guide, /reflex__design/);
    assert.doesNotMatch(guide, /"format":\s*"ludens\.skill-ir"/);
    assert.doesNotMatch(guide, /Schema-1 Skill IR Quick Reference/);
  });

  it("Seam 2: createLearningEventSource emits ludens.learning.opportunity at normal urgency without preemptive critical/high escalation", async () => {
    const source = createLearningEventSource({ gameId: "minecraft", clock: () => 5_000 });
    const raw: unknown[] = [];
    await source.source.subscribe((value) => {
      raw.push(value);
    });
    const normalizer = source.normalizerFor("ses_1");
    const cases = [
      { severity: "severe" as const, occurrences: 1, expectedHint: "deliberate_wakeup" },
      { severity: "severe" as const, occurrences: 3, expectedHint: "fast_wakeup" },
      { severity: "notable" as const, occurrences: 1, expectedHint: "fast_wakeup" },
    ];
    for (const [idx, tc] of cases.entries()) {
      source.emit({
        delivery: "deliberate_wakeup",
        opportunity: {
          opportunityId: `opp_${idx}`,
          kind: "setback",
          key: `key_${idx}`,
          severity: tc.severity,
          occurrences: tc.occurrences,
          firstSeenAt: "2026-12-16T00:00:01.000Z",
          lastSeenAt: "2026-12-16T00:00:05.000Z",
          facts: { eventType: "player.died" },
          evidenceRefs: [{ type: "event", eventId: "e-1" }],
          relatedSkills: [],
          status: "open",
          deliveryCount: 0,
          occurrencesSinceDelivery: tc.occurrences,
          pendingSinceOnlineMs: 0,
        },
      });
      const signal = normalizer.normalize(raw[idx]);
      assert.ok(signal !== null && !Array.isArray(signal));
      assert.equal(signal.type, "ludens.learning.opportunity");
      assert.equal(signal.urgency, "normal", `${tc.severity}#${tc.occurrences}`);
      assert.equal(signal.handlingHint, tc.expectedHint, `${tc.severity}#${tc.occurrences}`);
    }
  });

  it("Seam 2 & 3: reflex__design keeps Schema-1 IR compilation intact and enforces per-turn redundant_status_poll", async (t) => {
    const entered = deferred<void>();
    const gate = deferred<void>();
    t.after(() => gate.resolve());
    const hash = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const contract = (id: string, input: ContractDefinition["input"]): ContractDefinition => ({
      ref: { id, version: "1.0.0" },
      input,
      output: { type: "object", fields: { ok: { type: "boolean" } } },
    });
    const skills: readonly ReflexDesignSkillContract[] = [
      {
        ref: { namespace: "demo", skillId: "combat.guard", version: "1.0.0", contentHash: hash },
        description: "Raise defensive guard.",
        readOnly: false,
        inputContract: contract("demo/combat.guard", {
          type: "object",
          fields: { durationMs: { type: "number", integer: true, minimum: 100, maximum: 5_000 } },
        }),
        outputContract: contract("demo/combat.guard", { type: "object", fields: {} }),
      },
    ];
    const provider: ModelProvider = {
      id: "fake",
      async generate() {
        entered.resolve();
        await gate.promise;
        return {
          content: JSON.stringify({
            status: "ok",
            summary: "Guard on damage",
            orders: [
              {
                eventType: "player.hurt",
                conditions: [],
                interruptActive: true,
                expiresInSeconds: 300,
                maxTriggers: 5,
                cooldownSeconds: 3,
                note: "Guard on hurt",
                program: {
                  type: "call",
                  id: "g1",
                  skill: "combat.guard",
                  inputs: { durationMs: 1_000 },
                },
              },
            ],
          }),
          finishReason: "stop",
          metadata: { providerId: "fake", model: "fake" },
        };
      },
    };
    const dataDir = await mkdtemp(join(tmpdir(), "ludens-batch2-reflex-"));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const store = createReflexStore({ dataDir });
    const completedJobs: { status: string }[] = [];
    const subagent = createReflexDesignSubagent({
      model: provider,
      modelName: "fake",
      store,
      sessionKey: "ses_key",
      domain: {
        eventSchemas: [
          {
            eventType: "player.hurt",
            description: "Damaged",
            payloadSchema: { type: "object", fields: {}, optional: [] },
          },
        ],
        domainNotes: "combat.guard raises a temporary guard.",
      },
      listSkillContracts: async () => skills,
      clock: () => 1_000,
      onJobCompleted: (job) => {
        completedJobs.push(job);
      },
    });
    t.after(() => subagent.dispose());
    const ctx = (turnId: string) => ({
      sessionId: "ses_1" as SessionId,
      turnId: turnId as TurnId,
      runId: "run_1" as RunId,
      toolCallId: "tc_1" as ToolCallId,
      signal: new AbortController().signal,
    });

    const startRes = await subagent.tool.handler(
      { intent: "Guard when hurt" },
      ctx("turn_1")
    );
    assert.equal(startRes.status, "completed", startRes.content);
    const { jobId } = JSON.parse(startRes.content) as { jobId: string };
    await entered.promise;

    const status1 = await subagent.tool.handler(
      { operation: "status", jobId },
      ctx("turn_1")
    );
    assert.equal(status1.status, "completed");

    const status2 = await subagent.tool.handler(
      { operation: "status", jobId },
      ctx("turn_1")
    );
    assert.equal(status2.status, "failed");
    assert.equal(status2.metadata?.errorCode, "redundant_status_poll");

    const statusNextTurn = await subagent.tool.handler(
      { operation: "status", jobId },
      ctx("turn_2")
    );
    assert.equal(statusNextTurn.status, "completed");

    gate.resolve();
    for (let i = 0; i < 40; i += 1) {
      if (completedJobs.length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(completedJobs[0]?.status, "completed");
    const mounted = await store.list("ses_key");
    assert.equal(mounted.length, 1);
    assert.equal(mounted[0]?.program?.format, "ludens.skill-ir");
    // Once terminal, repeated status reads in the same turn are allowed.
    const doneStatus1 = await subagent.tool.handler(
      { operation: "status", jobId },
      ctx("turn_done")
    );
    const doneStatus2 = await subagent.tool.handler(
      { operation: "status", jobId },
      ctx("turn_done")
    );
    assert.equal(doneStatus1.status, "completed");
    assert.equal(doneStatus2.status, "completed");
    await subagent.dispose();
  });
});
