/**
 * Public L5.4 Spatial Cognition entry.
 *
 * This entry exposes cross-game spatial contracts, the read-only fact port,
 * public input parsers and the bounded facts bridge. Provider-output parsers
 * stay behind `@ludens/cognitive-resources/spatial/validation` for Adapters
 * and bridge implementations; they are not part of the stable consumption
 * surface. This module does not import Core, L4, L6, an Adapter SDK or a
 * concrete game backend.
 */

export * from "@ludens/cognitive-resources/spatial/contracts";

export {
  parseSpatialAxis,
  parseSpatialBounds,
  parseSpatialBounds2,
  parseSpatialBounds3,
  parseSpatialCallContext,
  parseSpatialDependencyRef,
  parseSpatialDescribeQuery,
  parseSpatialEntityRef,
  parseSpatialFactsContext,
  parseSpatialFrame,
  parseSpatialFrameTransformRef,
  parseSpatialProjectionRef,
  parseSpatialQuery,
  parseSpatialReadLimits,
  parseSpatialReadTarget,
  parseSpatialReadWindowQuery,
  parseSpatialScope,
  parseSpatialValidateRefsQuery,
  parseSpatialWorkLimits,
  parseSpatialWorldBinding,
} from "@ludens/cognitive-resources/spatial/validation";

export {
  createSpatialFactsBridge,
  deriveSpatialReadLimits,
  emptySpatialDiagnostics,
  type SpatialFactsBridge,
  type SpatialFactsBridgeOptions,
  type SpatialFactsBridgeStats,
} from "@ludens/cognitive-resources/spatial/facts/bridge";

export {
  createSpatialCognitionProvider,
  type SpatialCognitionProviderOptions,
} from "@ludens/cognitive-resources/spatial/provider";

export {
  SpatialProjectionCache,
  type SpatialProjectionCacheOptions,
  type SpatialProjectionCacheStats,
} from "@ludens/cognitive-resources/spatial/cache/projection-cache";

export {
  buildOrganization,
  type SpatialOrganizationInput,
  type SpatialOrganizationResult,
} from "@ludens/cognitive-resources/spatial/organization/build";

export {
  compareProjections,
} from "@ludens/cognitive-resources/spatial/projection/compare";

export {
  createSpatialEntityRegistry,
  type SpatialEntityPage,
  type SpatialEntityRegistration,
  type SpatialEntityRegistry,
  type SpatialEntityRegistryOptions,
  type SpatialEntityRegistryStats,
} from "@ludens/cognitive-resources/spatial/identity/registry";

export {
  interpretSpatialStructure,
  type InterpretSpatialInput,
  type InterpretSpatialResult,
} from "@ludens/cognitive-resources/spatial/interpretation/analyze";

export {
  SPATIAL_ARCHETYPE_FEATURE_KINDS,
  SPATIAL_ARCHETYPE_FEATURE_ROLES,
  type SpatialArchetype,
  type SpatialArchetypeApplicability,
  type SpatialArchetypeContext,
  type SpatialArchetypeFeature,
  type SpatialArchetypeFeatureKind,
  type SpatialArchetypeFeatureRole,
  type SpatialArchetypeFindQuery,
  type SpatialArchetypeFindResult,
  type SpatialArchetypeSource,
  type SpatialVisualCandidate,
  type SpatialVisualEvidencePort,
  type SpatialVisualEvidenceRequest,
  type SpatialVisualEvidenceResult,
} from "@ludens/cognitive-resources/spatial/interpretation/types";

export {
  createSpatialInvalidationTracker,
  type SpatialDirtyTicket,
  type SpatialInvalidationConsumption,
  type SpatialInvalidationTracker,
  type SpatialInvalidationTrackerOptions,
  type SpatialInvalidationTrackerStats,
} from "@ludens/cognitive-resources/spatial/invalidation/tracker";
