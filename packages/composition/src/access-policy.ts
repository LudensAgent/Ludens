/**
 * Explicit composition-owned tool allowlist. Unknown tools and tools outside
 * the list fail closed; the policy never changes a tool or its arguments.
 */

import {
  BLUEPRINT_TOOL_NAMES,
  COGNITIVE_TOOL_NAMES,
  MEMORY_TOOL_NAMES,
  WORLD_STATUS_TOOL_NAME,
} from "@ludensagent/core/extensions";
import { CONTEXT_STATE_TOOL_NAMES } from "@ludensagent/core/context-state";
import { LEARNING_TOOL_NAMES } from "@ludensagent/core/extensions";
import {
  SKILL_AUTHOR_TOOL_NAME,
  SKILL_MANAGE_TOOL_NAME,
} from "@ludensagent/core/skill-management";
import {
  SKILL_CANCEL_TOOL_NAME,
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
} from "@ludensagent/core/skill-execution";
import { TOOL_PACKAGE_TOOL_NAMES } from "@ludensagent/core/tool-packages";
import { LEARNING_OPPORTUNITY_TOOL_NAMES } from "@ludensagent/composition/learning-tools";
import type {
  ToolAccessPolicy,
  ToolAccessRequest,
} from "@ludensagent/core/tools";
import { SCHEDULE_WAKEUP_TOOL_NAME } from "@ludensagent/composition/wakeups";
import { SKILL_QUEUE_NEXT_TOOL_NAME } from "@ludensagent/composition/continuation";

export const SKILL_DERIVATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  SKILL_MANAGE_TOOL_NAME,
  SKILL_AUTHOR_TOOL_NAME,
  LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities,
  LEARNING_OPPORTUNITY_TOOL_NAMES.flag,
]);

export const BLUEPRINT_TOOL_NAME_SET: ReadonlySet<string> = new Set([
  BLUEPRINT_TOOL_NAMES.plan,
  BLUEPRINT_TOOL_NAMES.design,
]);

export interface DefaultAllowedToolsOptions {
  readonly skillDerivationEnabled?: boolean;
  readonly blueprintsEnabled?: boolean;
}

/**
 * Resolves the default composition tool allowlist with optional capability
 * gates applied (`skillDerivationEnabled` and `blueprintsEnabled` default to
 * `true`).
 */
export function resolveDefaultAllowedTools(
  options: DefaultAllowedToolsOptions = {}
): readonly string[] {
  const skillDerivationEnabled = options.skillDerivationEnabled !== false;
  const blueprintsEnabled = options.blueprintsEnabled !== false;
  if (skillDerivationEnabled && blueprintsEnabled) {
    return DEFAULT_ALLOWED_TOOLS;
  }
  return DEFAULT_ALLOWED_TOOLS.filter(
    (toolName) =>
      (skillDerivationEnabled || !SKILL_DERIVATION_TOOL_NAMES.has(toolName)) &&
      (blueprintsEnabled || !BLUEPRINT_TOOL_NAME_SET.has(toolName))
  );
}

export const DEFAULT_ALLOWED_TOOLS: readonly string[] = Object.freeze([
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_QUEUE_NEXT_TOOL_NAME,
  SKILL_STATUS_TOOL_NAME,
  SKILL_CANCEL_TOOL_NAME,
  SKILL_RESULT_TOOL_NAME,
  SKILL_MANAGE_TOOL_NAME,
  SKILL_AUTHOR_TOOL_NAME,
  BLUEPRINT_TOOL_NAMES.plan,
  BLUEPRINT_TOOL_NAMES.design,
  COGNITIVE_TOOL_NAMES.analyze,
  MEMORY_TOOL_NAMES.record,
  MEMORY_TOOL_NAMES.retire,
  LEARNING_TOOL_NAMES.propose,
  LEARNING_TOOL_NAMES.review,
  LEARNING_OPPORTUNITY_TOOL_NAMES.opportunities,
  LEARNING_OPPORTUNITY_TOOL_NAMES.flag,
  "reasoning__request_mode",
  SCHEDULE_WAKEUP_TOOL_NAME,
  "resource__query",
  "resource__read",
  "capability__list",
  WORLD_STATUS_TOOL_NAME,
  CONTEXT_STATE_TOOL_NAMES.read,
  CONTEXT_STATE_TOOL_NAMES.workspace,
  CONTEXT_STATE_TOOL_NAMES.agenda,
  CONTEXT_STATE_TOOL_NAMES.commit,
  TOOL_PACKAGE_TOOL_NAMES.discover,
  TOOL_PACKAGE_TOOL_NAMES.read,
  TOOL_PACKAGE_TOOL_NAMES.load,
  TOOL_PACKAGE_TOOL_NAMES.unload,
]);

export const RETROSPECTIVE_GATED_ACTION_TOOLS: ReadonlySet<string> = new Set([
  SKILL_EXECUTE_TOOL_NAME,
  SKILL_SEQUENCE_TOOL_NAME,
  SKILL_QUEUE_NEXT_TOOL_NAME,
]);

export interface ToolAccessPolicyOptions {
  readonly allowedTools?: readonly string[];
  readonly isMacroRetrospectiveActive?: (request: ToolAccessRequest) => boolean;
}

export function createToolAccessPolicy(
  options: ToolAccessPolicyOptions = {}
): ToolAccessPolicy {
  const allowed = new Set(
    options.allowedTools ?? DEFAULT_ALLOWED_TOOLS
  );
  return {
    async check(request: ToolAccessRequest) {
      if (!allowed.has(request.tool.name)) {
        return {
          allowed: false as const,
          code: "permission_denied" as const,
          reason: `tool ${request.tool.name} is not in the composition allowlist`,
        };
      }
      if (options.isMacroRetrospectiveActive?.(request) === true && RETROSPECTIVE_GATED_ACTION_TOOLS.has(request.tool.name)) {
        return {
          allowed: false as const,
          code: "unavailable" as const,
          reason: "macro_retrospective turn: external action dispatch (skill__execute, skill__sequence, skill__queue_next) is paused for this single review turn. Inspect world/knowledge/economic facts and record your workspace decision (pass the open horizon:\"project\" workspaceId for approach/milestone/reaffirmApproach edits, update or suspend the stage, or switch agenda), then stop calling tools and reply with a brief text summary to end this review turn so full action tools resume immediately on the next turn.",
        };
      }
      return { allowed: true as const };
    },
  };
}
