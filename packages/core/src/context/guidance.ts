import type { TokenEstimator } from "@ludensagent/core/context/types.ts";
import type { ReasoningRequest } from "@ludensagent/core/protocol/model.ts";

/**
 * Upper bound for caller-derived tool guidance enforced by the Context
 * Engine. Tool-package admission has its own, stricter limits
 * (`maxQuickGuideChars` and `maxGuidanceTokens`) and does not use this value.
 */
export const MAX_RUNTIME_GUIDANCE_CHARS = 16_000;

/** Upper bound for optional per-mode internal thinking guidance in the volatile tail. */
export const MAX_THINKING_GUIDANCE_CHARS = 1_000;

export const RUNTIME_GUIDANCE_HEADER =
  "Tool guidance (caller-provided usage notes for the currently visible tools)";

/**
 * Legacy header previously rendered inside `<runtime_context>` above thinking
 * guidance. `assembleContext` now appends `thinkingGuidance` directly after
 * `</runtime_context>` without this wrapper; kept exported for compatibility.
 */
export const THINKING_GUIDANCE_HEADER =
  "Thinking guidance (operator-configured reasoning scope for this Model Call)";

export function hasMalformedTextEncoding(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return true;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Returns trimmed thinking guidance only when internal reasoning is enabled
 * for this call and non-empty guidance text is configured.
 */
export function resolveActiveThinkingGuidance(
  reasoning: ReasoningRequest | undefined,
  thinkingGuidance: string | undefined
): string | undefined {
  if (reasoning?.enabled !== true || thinkingGuidance === undefined) {
    return undefined;
  }
  const trimmed = thinkingGuidance.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Composes stable runtime instructions (`system2`) with caller-provided tool
 * guidance. Tool guidance changes only when tool packages load or unload (at
 * which point the `tools` prefix already changes), so keeping it in `system2`
 * places it inside the cached prefix on steady-state calls.
 */
export function composeRuntimeInstructions(
  baseRuntimeInstructions: string,
  runtimeGuidance: string
): string {
  if (runtimeGuidance.length === 0) {
    return baseRuntimeInstructions;
  }
  const guidanceSection = `${RUNTIME_GUIDANCE_HEADER}\n\n${runtimeGuidance}`;
  if (baseRuntimeInstructions.length === 0) {
    return guidanceSection;
  }
  return `${baseRuntimeInstructions}\n\n${guidanceSection}`;
}

/**
 * Estimates the token cost of composed `system2` runtime instructions and tool
 * guidance as a single system message.
 *
 * The Context Engine and tool-package admission share this helper so their
 * fixed-token budgets describe the exact assembled `system2` message.
 */
export function estimateRuntimeMessageTokens(
  baseRuntimeInstructions: string,
  runtimeGuidance: string,
  estimator: TokenEstimator
): number {
  const composed = composeRuntimeInstructions(
    baseRuntimeInstructions,
    runtimeGuidance
  );
  if (composed.length === 0) {
    return 0;
  }
  return estimator.estimateMessage({
    id: "ctx_runtime",
    role: "system",
    content: composed,
    createdAt: 0,
  });
}
