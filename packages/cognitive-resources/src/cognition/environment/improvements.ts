/**
 * Improvement candidates only. Referenced designs/projects are never modified
 * and no candidate is selected or executed.
 */

import type {
  ImprovementCandidate,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import { parseImprovementCandidate } from "@ludensagent/cognitive-resources/cognition/environment/validation";

export function createImprovementCandidate(
  value: unknown,
): ImprovementCandidate {
  return parseImprovementCandidate(value);
}
