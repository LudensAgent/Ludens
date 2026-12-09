/**
 * Typed intake for L4 execution evidence.
 *
 * An execution result can report that an action completed, failed or was
 * cancelled, but it is not itself a world fact. The caller must supply the
 * observed value; a completed status never fabricates success, and an Action
 * Request / plan is not accepted by this contract at all.
 */

import type {
  Confidence,
  EvidenceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldIdentity,
  WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldApplicability,
  WorldAssertionObservation,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldPropertyKey,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";

export const WORLD_EXECUTION_RESULT_STATUSES = [
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;

export type WorldExecutionResultStatus =
  (typeof WORLD_EXECUTION_RESULT_STATUSES)[number];

export const WORLD_EXECUTION_EFFECTS = [
  "occurred",
  "did_not_occur",
] as const;

export type WorldExecutionEffect =
  (typeof WORLD_EXECUTION_EFFECTS)[number];

export interface WorldExecutionResultEvidence {
  readonly executionId: string;
  readonly status: WorldExecutionResultStatus;

  /**
   * What the caller claims the execution proves. A failed or cancelled
   * execution cannot claim that the intended effect occurred.
   */
  readonly effect: WorldExecutionEffect;

  readonly capability?: string;
  readonly observedAt?: number;
  readonly assertedAt?: number;
  readonly evidenceRefs?: readonly EvidenceRef[];
}

export interface WorldExecutionObservationInput {
  readonly observationId: string;
  readonly world: WorldIdentity;
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;

  /** Value asserted by the caller from the execution evidence. */
  readonly value: WorldPropertyValue;

  readonly evidence: WorldExecutionResultEvidence;
  readonly recordedAt: number;
  readonly idempotencyKey?: string;
  readonly sourceSequence?: number;
  readonly sourceRevision?: string;
  readonly confidence?: Confidence;
  readonly applicability?: WorldApplicability;
  readonly supersedesObservationId?: string;
}

export function worldObservationFromExecutionResult(
  input: WorldExecutionObservationInput,
): WorldAssertionObservation {
  if (input.evidence.executionId.length === 0) {
    throw new Error("execution id must be non-empty");
  }
  if (
    !(WORLD_EXECUTION_RESULT_STATUSES as readonly string[]).includes(
      input.evidence.status,
    )
  ) {
    throw new Error("execution result status is not supported");
  }
  if (
    !(WORLD_EXECUTION_EFFECTS as readonly string[]).includes(
      input.evidence.effect,
    )
  ) {
    throw new Error("execution effect is not supported");
  }
  if (
    input.evidence.effect === "occurred" &&
    input.evidence.status !== "completed"
  ) {
    throw new Error(
      "a failed or cancelled execution cannot assert that the effect occurred",
    );
  }

  return {
    kind: "assertion",
    observationId: input.observationId,
    world: input.world,
    subject: input.subject,
    property: input.property,
    value: input.value,
    origin: "reported",
    ...(input.evidence.observedAt === undefined
      ? {}
      : { observedAt: input.evidence.observedAt }),
    ...(input.evidence.assertedAt === undefined
      ? {}
      : { assertedAt: input.evidence.assertedAt }),
    recordedAt: input.recordedAt,
    source: {
      kind: "execution_result",
      recordedAt: input.recordedAt,
      sourceId: `execution:${input.evidence.executionId}`,
      ...(input.evidence.capability === undefined
        ? {}
        : { method: input.evidence.capability }),
    },
    evidenceRefs: input.evidence.evidenceRefs ?? [],
    ...(input.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.idempotencyKey }),
    ...(input.sourceSequence === undefined
      ? {}
      : { sourceSequence: input.sourceSequence }),
    ...(input.sourceRevision === undefined
      ? {}
      : { sourceRevision: input.sourceRevision }),
    ...(input.confidence === undefined
      ? {}
      : { confidence: input.confidence }),
    ...(input.applicability === undefined
      ? {}
      : { applicability: input.applicability }),
    ...(input.supersedesObservationId === undefined
      ? {}
      : {
          supersedesObservationId: input.supersedesObservationId,
        }),
  };
}
