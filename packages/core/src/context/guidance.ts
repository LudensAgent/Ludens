import type { TokenEstimator } from "@ludens/core/context/types.ts";

/**
 * Upper bound for caller-derived tool guidance enforced by the Context
 * Engine. Tool-package admission has its own, stricter limits
 * (`maxQuickGuideChars` and `maxGuidanceTokens`) and does not use this value.
 */
export const MAX_RUNTIME_GUIDANCE_CHARS = 16_000;

/**
 * Estimates the token cost of guidance rendered in the ephemeral tail.
 *
 * The Context Engine and tool-package admission use this same rule so their
 * budgets describe the same content. The exact tail wrapper is checked at
 * final assembly; this reserve covers the guidance body.
 */
export function estimateGuidanceTokens(
  guidance: string,
  estimator: TokenEstimator
): number {
  if (guidance.length === 0) {
    return 0;
  }
  return estimator.estimateMessage({
    id: "ctx_guidance",
    role: "user",
    content: guidance,
    createdAt: 0,
  });
}
