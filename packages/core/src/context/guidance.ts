import type { TokenEstimator } from "@ludens/core/context/types.ts";

/**
 * Upper bound for caller-derived tool guidance enforced by the Context
 * Engine. Tool-package admission has its own, stricter limits
 * (`maxQuickGuideChars` and `maxGuidanceTokens`) and does not use this value.
 */
export const MAX_RUNTIME_GUIDANCE_CHARS = 16_000;

export const RUNTIME_GUIDANCE_HEADER =
  "Tool guidance (caller-provided usage notes for the currently visible tools)";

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
