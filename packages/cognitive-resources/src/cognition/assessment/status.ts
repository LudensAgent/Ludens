/**
 * Deterministic assessment status aggregation.
 *
 * Precedence keeps incomplete knowledge distinct: a truncated, unavailable,
 * unsupported or stale check wins over a verified one. A completed action or a
 * missing observation never becomes `complete`.
 */

import type { CognitiveAssessmentStatus } from "@ludensagent/cognitive-resources/cognition/contracts/types";
import type {
  AssessmentCheck,
  AssessmentCheckStatus,
} from "@ludensagent/cognitive-resources/cognition/assessment/types";

/**
 * Incomplete or obstructed evidence outranks a verified check: a truncated,
 * unavailable, unsupported or stale check must not be reported as complete.
 * `blocked` and `failed` also outrank success. When nothing is verified, a mix
 * of negative and unknown checks stays `unknown` rather than a partial success.
 */
const PRECEDENCE: readonly {
  readonly check: AssessmentCheckStatus;
  readonly status: CognitiveAssessmentStatus;
}[] = [
  { check: "budget-truncated", status: "budget-truncated" },
  { check: "unavailable", status: "unavailable" },
  { check: "unsupported", status: "unsupported" },
  { check: "stale", status: "stale" },
  { check: "blocked", status: "blocked" },
  { check: "failed", status: "failed" },
];

export function aggregateAssessmentStatus(
  checks: readonly AssessmentCheck[],
): CognitiveAssessmentStatus {
  if (checks.length === 0) {
    return "unknown";
  }
  const statuses = checks.map((check) => check.status);
  for (const rule of PRECEDENCE) {
    if (statuses.includes(rule.check)) {
      return rule.status;
    }
  }
  if (statuses.every((status) => status === "verified")) {
    return "complete";
  }
  // With at least one verified check, remaining unknowns/negatives make the
  // assessment partial. Without any verified check, incomplete knowledge stays
  // unknown rather than being labelled a partial success.
  if (statuses.some((status) => status === "verified")) {
    return "partial";
  }
  if (statuses.every((status) => status === "not-verified")) {
    return "failed";
  }
  return "unknown";
}
