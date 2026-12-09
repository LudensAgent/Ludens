/**
 * Public L5.3 World Model contracts.
 *
 * This entry contains contracts, runtime parsers and the provider surface. It
 * does not import SQLite, Core, an Adapter SDK, L4 execution or L6.
 *
 * Internal storage ports are exposed through the wildcard subpath
 * `@ludensagent/cognitive-resources/world/ports` for backend implementers; they are
 * not part of the stable consumption surface.
 */

export * from "@ludensagent/cognitive-resources/world/identity";
export * from "@ludensagent/cognitive-resources/world/property";
export * from "@ludensagent/cognitive-resources/world/observation";
export * from "@ludensagent/cognitive-resources/world/state";
export * from "@ludensagent/cognitive-resources/world/freshness";
export * from "@ludensagent/cognitive-resources/world/query";
export * from "@ludensagent/cognitive-resources/world/provider";
export * from "@ludensagent/cognitive-resources/world/execution-evidence";
// Public input parsers only. Persistence-integrity parsers
// (`parseStoredWorld*`) stay behind the internal `world/validation` subpath and
// are consumed by the SQLite adapter, not by API consumers.
export {
  parseWorldCallContext,
  parseWorldChangeQuery,
  parseWorldEntityReadInput,
  parseWorldEntityRef,
  parseWorldFreshnessPolicy,
  parseWorldIdentity,
  parseWorldObjectRef,
  parseWorldObservation,
  parseWorldObservationBatch,
  parseWorldPropertyKey,
  parseWorldPropertyValue,
  parseWorldProviderIdentity,
  parseWorldRevisionQuery,
  parseWorldStateQuery,
  parseWorldSubjectRef,
  parseWorldUnknownQuery,
} from "@ludensagent/cognitive-resources/world/validation";
