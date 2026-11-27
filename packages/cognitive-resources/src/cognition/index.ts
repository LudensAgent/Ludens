/**
 * Public L5.5 General Cognitive Core entry.
 *
 * L5.5 organizes projects, designs, plans, construction work and assessments.
 * It does not own goals, memory, knowledge, world state, spatial maps, skills
 * or execution. This entry does not import Core, L4, L6, an Adapter SDK or a
 * concrete game backend.
 *
 * Only caller-input parsers are re-exported here. Module-output parsers stay
 * behind `@ludens/cognitive-resources/cognition/contracts/validation`, which is
 * the seam used by the registry and module authors, mirroring the spatial
 * entry's input/output split.
 */

export * from "@ludens/cognitive-resources/cognition/contracts";
export {
  parseCognitiveBudget,
  parseCognitiveCallContext,
  parseCognitiveContextRequest,
  parseCognitiveEvaluationRequest,
  parseCognitiveEvent,
  parseCognitiveModuleDescriptor,
  parseCognitiveReflectionRequest,
} from "@ludens/cognitive-resources/cognition/contracts/validation";
export * from "@ludens/cognitive-resources/cognition/core/module";
export * from "@ludens/cognitive-resources/cognition/core/registry";
export * from "@ludens/cognitive-resources/cognition/projects";
export * from "@ludens/cognitive-resources/cognition/planning";
export * from "@ludens/cognitive-resources/cognition/design";
export * from "@ludens/cognitive-resources/cognition/blueprint";
export * from "@ludens/cognitive-resources/cognition/construction";
export * from "@ludens/cognitive-resources/cognition/assessment";
export * from "@ludens/cognitive-resources/cognition/affect";
export * from "@ludens/cognitive-resources/cognition/economics";
export * from "@ludens/cognitive-resources/cognition/environment";
export * from "@ludens/cognitive-resources/cognition/learning";
export {
  COGNITIVE_ASSET_TYPES,
  createInMemoryCognitiveAssetStore,
  type CognitiveAsset,
  type CognitiveAssetEntry,
  type CognitiveAssetPage,
  type CognitiveAssetQuery,
  type CognitiveAssetSnapshot,
  type CognitiveAssetStatus,
  type CognitiveAssetStore,
  type CognitiveAssetStoreOptions,
  type CognitiveAssetSummary,
  type CognitiveAssetType,
} from "@ludens/cognitive-resources/cognition/store";
export * from "@ludens/cognitive-resources/cognition/storage";
export {
  createCognitiveAssetProvider,
  type CognitiveAssetProvider,
  type CognitiveAssetProviderIdentity,
  type CognitiveAssetProviderOptions,
  type CognitiveAssetQueryRequest,
  type CognitiveAssetQueryResult,
  type CognitiveAssetReadRequest,
  type CognitiveAssetReadResult,
} from "@ludens/cognitive-resources/cognition/provider";
