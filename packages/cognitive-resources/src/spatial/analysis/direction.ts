/**
 * Normalised connection direction.
 *
 * Only the explicit `connectionDirection` field is accepted. The native
 * `direction` string is backend vocabulary (for example a compass direction
 * or an axis name); matching it against normalized tokens, or deriving a
 * direction from conditions, would invent semantics the backend did not
 * declare. When `connectionDirection` is absent the result is `unknown`.
 */

import type {
  SpatialConnectionDirection,
} from "@ludensagent/cognitive-resources/spatial/contracts/projection";
import type {
  SpatialObservedInterface,
} from "@ludensagent/cognitive-resources/spatial/contracts/facts";

export function resolveConnectionDirection(
  observed: Pick<SpatialObservedInterface, "connectionDirection">,
): SpatialConnectionDirection {
  return observed.connectionDirection ?? "unknown";
}
