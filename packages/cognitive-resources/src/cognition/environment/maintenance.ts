/**
 * Maintenance suggestions only. A candidate is never selected, scheduled or
 * executed; maintenance requires L7 authorization and L6/L4 resolution.
 */

import type {
  MaintenanceCandidate,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import { parseMaintenanceCandidate } from "@ludensagent/cognitive-resources/cognition/environment/validation";

export function createMaintenanceCandidate(
  value: unknown,
): MaintenanceCandidate {
  return parseMaintenanceCandidate(value);
}
