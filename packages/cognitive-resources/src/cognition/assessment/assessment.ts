/**
 * Assessment and plan-attempt creation.
 *
 * The assessment status is derived from its checks; callers cannot persist a
 * `complete` result without verified evidence. Replanning remains an explicit
 * Agent action through the existing append-only plan/construction revision
 * APIs; `affectedTaskIds` only marks what deserves review.
 */

import {
  parseAssessmentDraft,
  parsePlanAttempt,
} from "@ludensagent/cognitive-resources/cognition/assessment/validation";
import type {
  Assessment,
  CreateAssessmentInput,
  CreatePlanAttemptInput,
  PlanAttempt,
} from "@ludensagent/cognitive-resources/cognition/assessment/types";

export function createAssessment(input: CreateAssessmentInput): Assessment {
  return parseAssessmentDraft(input);
}

export function createPlanAttempt(
  input: CreatePlanAttemptInput,
): PlanAttempt {
  return parsePlanAttempt(input);
}
