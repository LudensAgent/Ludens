import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MindTrigger } from "@ludensagent/core/session";

import {
  defaultModeForTrigger,
  resolveModeDefaults,
} from "@ludensagent/composition/mode-defaults";

const DEFAULTS = resolveModeDefaults();

describe("mode defaults", () => {
  it("merges per-Session overrides over the table", () => {
    const merged = resolveModeDefaults({
      modeDefaults: { idle_heartbeat: "deliberate", first_run: "fast" },
    });
    assert.equal(merged.idle_heartbeat, "deliberate");
    assert.equal(merged.first_run, "fast");
    assert.equal(merged.execution_completed, "fast");
  });

  const cases: ReadonlyArray<{
    readonly label: string;
    readonly trigger: MindTrigger;
    readonly mode?: string;
    readonly reason?: string;
    readonly defaults?: Record<string, string>;
    readonly source?: string;
    readonly suppressFailureEscalation?: boolean;
  }> = [
    {
      label: "operator message",
      trigger: { type: "user_input", content: "hi" },
      mode: "deliberate",
    },
    {
      label: "opening turn",
      trigger: { type: "user_input", content: "hi", opening: true },
      mode: "deliberate",
    },
    {
      label: "operator message override",
      trigger: { type: "user_input", content: "hi" },
      mode: "fast",
      defaults: { operator_message: "fast" },
    },
    {
      label: "opening override",
      trigger: { type: "user_input", content: "hi", opening: true },
      mode: "fast",
      defaults: { first_run: "fast" },
    },
    {
      label: "execution completed",
      trigger: {
        type: "execution_completed",
        externalExecutionId: "e1",
        result: {},
      },
      mode: "fast",
      source: "event",
    },
    {
      label: "execution failed",
      trigger: {
        type: "execution_failed",
        externalExecutionId: "e1",
        error: {},
      },
      mode: "fast",
      source: "event",
    },
    {
      label: "game event uses adapter handling",
      trigger: { type: "game_event", event: "x", payload: {} },
    },
    {
      label: "game event execution_completed uses execution_completed default",
      trigger: { type: "game_event", event: "execution_completed", payload: {} },
      mode: "fast",
      source: "event",
    },
    {
      label: "game event execution_failed uses execution_failed default",
      trigger: { type: "game_event", event: "execution_failed", payload: {} },
      mode: "fast",
      source: "event",
    },
    {
      label: "game event execution_important_event uses execution_completed default",
      trigger: { type: "game_event", event: "execution_important_event", payload: {} },
      mode: "fast",
      source: "event",
    },
    {
      label: "game event ludens.learning.opportunity uses execution_completed default",
      trigger: { type: "game_event", event: "ludens.learning.opportunity", payload: {} },
      mode: "fast",
      source: "event",
    },
    {
      label: "agent wakeup without mode",
      trigger: { type: "scheduled", reason: "agent_wakeup" },
      mode: "fast",
    },
    {
      label: "agent wakeup with mode",
      trigger: {
        type: "scheduled",
        reason: "agent_wakeup",
        mode: "deliberate",
      },
      mode: "deliberate",
      source: "agent",
    },
    {
      label: "idle heartbeat",
      trigger: { type: "scheduled", reason: "idle_heartbeat" },
      mode: "fast",
    },
    {
      label: "idle heartbeat escalation",
      trigger: { type: "scheduled", reason: "idle_heartbeat", mode: "deliberate" },
      mode: "deliberate",
      source: "runtime",
    },
    {
      label: "cross-stage retrospective",
      trigger: { type: "scheduled", reason: "macro_retrospective" },
      mode: "deliberate",
      reason: "runtime escalation: cross-stage expenditure retrospective",
      source: "runtime",
    },
    {
      label: "pre-plan suppresses failure escalation",
      trigger: { type: "scheduled", reason: "pre_plan" },
      mode: "fast",
      suppressFailureEscalation: true,
    },
    {
      label: "standing order result",
      trigger: { type: "scheduled", reason: "reflex_result" },
      mode: "fast",
    },
    {
      label: "first run",
      trigger: { type: "scheduled", reason: "session_start" },
      mode: "deliberate",
    },
    {
      label: "queued continuation result",
      trigger: { type: "scheduled", reason: "continuation_result" },
      mode: "fast",
    },
    {
      label: "peer chat",
      trigger: { type: "scheduled", reason: "peer_chat" },
      mode: "fast",
      reason: "trigger default: peer chat activity",
    },
    {
      label: "unknown scheduled reason",
      trigger: { type: "scheduled", reason: "other" },
    },
  ];

  for (const testCase of cases) {
    it(testCase.label, () => {
      const defaults =
        testCase.defaults === undefined
          ? DEFAULTS
          : resolveModeDefaults({
              modeDefaults: testCase.defaults as never,
            });
      const decision = defaultModeForTrigger(testCase.trigger, defaults);
      assert.equal(decision?.mode, testCase.mode);
      if (testCase.reason !== undefined) {
        assert.equal(decision?.reason, testCase.reason);
      }
      if (testCase.source !== undefined) {
        assert.equal(decision?.source, testCase.source);
      }
      assert.equal(
        decision?.suppressFailureEscalation,
        testCase.suppressFailureEscalation
      );
    });
  }
});
