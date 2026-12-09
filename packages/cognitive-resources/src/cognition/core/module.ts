/**
 * The cognitive module contract.
 *
 * A module contributes bounded analysis. It does not own a goal, a plan
 * lifecycle, memory, knowledge, world state, a spatial map, a skill registry
 * or an execution queue. Modules are activated explicitly by a registry; there
 * is no implicit "run every module on every turn" entry point.
 */

import type {
  CognitiveContextContribution,
  CognitiveContextRequest,
  CognitiveEvaluationRequest,
  CognitiveEvaluationResult,
  CognitiveEvent,
  CognitiveEventResult,
  CognitiveInitContext,
  CognitiveModuleDescriptor,
  CognitiveReflectionRequest,
  CognitiveReflectionResult,
} from "@ludensagent/cognitive-resources/cognition/contracts/types";

export interface CognitiveModule {
  readonly descriptor: CognitiveModuleDescriptor;

  /** Called once per lifecycle when the module becomes available. */
  initialize(context: CognitiveInitContext): Promise<void>;

  /** Returns a disclosure-bounded contribution, never a full asset dump. */
  contributeContext(
    request: CognitiveContextRequest,
  ): Promise<CognitiveContextContribution>;

  /** Evaluates the requested subject and reports an evidence-backed status. */
  evaluate(
    request: CognitiveEvaluationRequest,
  ): Promise<CognitiveEvaluationResult>;

  /** Optional event notification. Returning void means "not handled". */
  handleEvent?(event: CognitiveEvent): Promise<CognitiveEventResult | void>;

  /** Optional reflection. It never records a plan as an experience. */
  reflect?(
    request: CognitiveReflectionRequest,
  ): Promise<CognitiveReflectionResult>;

  /** Called at most once by the registry. */
  dispose(): Promise<void>;
}
