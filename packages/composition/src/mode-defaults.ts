/**
 * Fact-derived default reasoning mode per Run trigger (F3 §3.3, F3-T4).
 *
 * This module only maps trigger facts (and an Agent's own wakeup mode) to the
 * default profile. The Agent can override it with `reasoning__request_mode`;
 * an explicit operator override suppresses it for the next Run. It never
 * chooses goals or strategy.
 */

import type { MindTrigger, ReasoningMode } from "@ludensagent/core/session";

import {
  DEFAULT_MODE_DEFAULTS,
  type DriverConfig,
  type ModeDefaultTrigger,
} from "@ludensagent/composition/profiles";

export type ModeDefaults = Readonly<Record<ModeDefaultTrigger, ReasoningMode>>;

export function resolveModeDefaults(config?: DriverConfig): ModeDefaults {
  return {
    ...DEFAULT_MODE_DEFAULTS,
    ...(config?.modeDefaults ?? {}),
  };
}

/**
 * Returns the default for a trigger, or undefined when the trigger is owned
 * by another fact source (game events come from the adapter's event handling).
 */
export function defaultModeForTrigger(
  trigger: MindTrigger,
  defaults: ModeDefaults
): {
  readonly mode: ReasoningMode;
  readonly reason: string;
  readonly source?: "runtime" | "event" | "agent";
  readonly suppressFailureEscalation?: boolean;
} | undefined {
  switch (trigger.type) {
    case "user_input":
      return trigger.opening === true
        ? {
            mode: defaults.first_run,
            reason: "trigger default: first run",
          }
        : {
            mode: defaults.operator_message,
            reason: "trigger default: operator message",
          };
    case "execution_completed":
      return {
        mode: defaults.execution_completed,
        reason: "trigger default: execution completed",
        source: "event",
      };
    case "execution_failed":
      return {
        mode: defaults.execution_failed,
        reason: "trigger default: execution failed",
        source: "event",
      };
    case "game_event":
      if (trigger.event === "execution_completed") {
        return {
          mode: defaults.execution_completed,
          reason: "trigger default: execution completed",
          source: "event",
        };
      }
      if (trigger.event === "execution_failed") {
        return {
          mode: defaults.execution_failed,
          reason: "trigger default: execution failed",
          source: "event",
        };
      }
      if (
        trigger.event === "execution_important_event" ||
        trigger.event === "ludens.learning.opportunity"
      ) {
        return {
          mode: defaults.execution_completed,
          reason: `trigger default: ${trigger.event}`,
          source: "event",
        };
      }
      // Adapter-owned game events use the adapter's EventHandling suggestion.
      return undefined;
    case "scheduled":
      if (trigger.reason === "macro_retrospective") {
        return {
          mode: "deliberate",
          reason: "runtime escalation: cross-stage expenditure retrospective",
          source: "runtime",
        };
      }
      if (trigger.reason === "peer_chat") {
        return {
          mode: "fast",
          reason: "trigger default: peer chat activity",
        };
      }
      if (trigger.reason === "agent_wakeup") {
        return trigger.mode === undefined
          ? {
              mode: defaults.agent_wakeup,
              reason: "trigger default: agent wakeup",
            }
          : {
              mode: trigger.mode,
              reason: "agent wakeup preference",
              source: "agent",
            };
      }
      if (trigger.reason === "idle_heartbeat") {
        return trigger.mode === undefined
          ? {
              mode: defaults.idle_heartbeat,
              reason: "trigger default: idle heartbeat",
            }
          : {
              mode: trigger.mode,
              reason: "idle heartbeat escalation",
              source: "runtime",
            };
      }
      if (trigger.reason === "reflex_result") {
        return {
          mode: defaults.idle_heartbeat,
          reason: "trigger default: standing order result",
        };
      }
      if (trigger.reason === "pre_plan") {
        return {
          mode: "fast",
          reason: "trigger default: in-flight execution pre-plan",
          suppressFailureEscalation: true,
        };
      }
      if (trigger.reason === "continuation_result") {
        return {
          mode: "fast",
          reason: "trigger default: queued continuation result",
        };
      }
      if (trigger.reason === "session_start") {
        return {
          mode: defaults.first_run,
          reason: "trigger default: first run",
        };
      }
      return undefined;
  }
}
