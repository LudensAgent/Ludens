/**
 * Append-only facility history. Events reference evidence and prior resources
 * (including L5.1 Memory records); history never proves current facility state.
 *
 * The array order is append order, not a sorted timeline: a later append may
 * describe an earlier observation, and timestamps are preserved rather than
 * rewritten. The caller owns the history value and writes important events to
 * Memory; this module does not persist them.
 */

import type {
  FacilityHistory,
  FacilityHistoryEvent,
} from "@ludensagent/cognitive-resources/cognition/environment/types";
import {
  parseFacilityHistory,
  parseFacilityHistoryEvent,
} from "@ludensagent/cognitive-resources/cognition/environment/validation";
import {
  deepFreeze,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

export function appendFacilityHistory(
  historyValue: unknown,
  eventValue: unknown,
): FacilityHistory {
  const history = parseFacilityHistory(historyValue);
  const event: FacilityHistoryEvent = parseFacilityHistoryEvent(
    eventValue,
    "history.event",
  );
  if (event.facilityId !== history.facilityId) {
    throw invalid(
      "history.event.facilityId",
      "must match the owning facility",
    );
  }
  if (history.events.some((entry) => entry.id === event.id)) {
    throw invalid("history.event.id", "must be unique");
  }
  return deepFreeze({
    ...history,
    events: [...history.events, event],
  });
}
