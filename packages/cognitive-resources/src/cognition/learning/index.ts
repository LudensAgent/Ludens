/**
 * Public L5.6 learning-control entry.
 *
 * It exposes the candidate/review/application contracts and the serialized
 * writer. Validation internals stay reachable through the package wildcard but
 * are not re-exported here.
 */

export * from "@ludensagent/cognitive-resources/cognition/learning/types";
export {
  createCognitiveLearningService,
  type CognitiveLearningService,
  type CognitiveLearningServiceOptions,
  type ProposeLearningInput,
} from "@ludensagent/cognitive-resources/cognition/learning/service";
