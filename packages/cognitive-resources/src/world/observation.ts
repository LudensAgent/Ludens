/**
 * Observation and fact-assertion contracts.
 *
 * An observation is one source assertion at one time. It is not the current
 * state, not an Adapter snapshot mirror, and not proof that the source is
 * correct. Acceptance and projection happen in the World Model provider.
 */

import type {
  Confidence,
  EvidenceRef,
  Provenance,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldIdentity,
  WorldSubjectRef,
} from "@ludensagent/cognitive-resources/world/identity";
import type {
  WorldPropertyKey,
  WorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";

export const WORLD_FACT_ORIGINS = [
  "observed",
  "reported",
  "derived",
  "inferred",
] as const;

export type WorldFactOrigin = (typeof WORLD_FACT_ORIGINS)[number];

/**
 * Deterministic derivation metadata. A derived assertion without a rule id,
 * rule version and input evidence refs is rejected at the boundary.
 */
export interface WorldDerivation {
  readonly ruleId: string;
  readonly ruleVersion: string;
  readonly inputRefs: readonly ResourceRef[];
}

/**
 * Optional applicability window supplied by the source. `validFrom` and
 * `validUntil` are source claims, never invented by the World Model.
 */
export interface WorldApplicability {
  readonly validFrom?: number;
  readonly validUntil?: number;
  readonly conditions?: readonly string[];
}

export const WORLD_OBSERVATION_KINDS = ["assertion", "retraction"] as const;

export type WorldObservationKind =
  (typeof WORLD_OBSERVATION_KINDS)[number];

interface WorldObservationBase {
  readonly observationId: string;
  readonly world: WorldIdentity;
  readonly subject: WorldSubjectRef;
  readonly property: WorldPropertyKey;

  readonly origin: WorldFactOrigin;

  /** Environment time at which the fact was observed, when the source knows it. */
  readonly observedAt?: number;

  /** Time at which the source produced this assertion, when known. */
  readonly assertedAt?: number;

  /** Time at which the World Model accepted/recorded the assertion. */
  readonly recordedAt: number;

  readonly source: Provenance;
  readonly evidenceRefs: readonly EvidenceRef[];

  /** Opaque source revision/cursor; never compared as a number. */
  readonly sourceRevision?: string;

  /** Optional numeric source sequence used for same-source ordering. */
  readonly sourceSequence?: number;

  readonly confidence?: Confidence;
  readonly applicability?: WorldApplicability;
  readonly idempotencyKey?: string;

  /** Explicit correction target; the target is retained as history. */
  readonly supersedesObservationId?: string;

  /** Required for `derived`, forbidden otherwise. */
  readonly derivation?: WorldDerivation;
}

export interface WorldAssertionObservation extends WorldObservationBase {
  readonly kind: "assertion";
  readonly value: WorldPropertyValue;
}

/**
 * A source retraction. It changes only the active status of the named
 * assertion; it never deletes the assertion or rewrites history.
 */
export interface WorldRetractionObservation extends WorldObservationBase {
  readonly kind: "retraction";
  readonly targetObservationId: string;
}

export type WorldObservationInput =
  | WorldAssertionObservation
  | WorldRetractionObservation;

export interface WorldObservationBatch {
  /** Batch-level identity; every observation must match it. */
  readonly world: WorldIdentity;

  readonly observations: readonly WorldObservationInput[];

  /** Optional persistent source cursor for the batch. */
  readonly cursor?: string;
}

export const WORLD_BATCH_LIMITS = {
  maxObservations: 256,
  maxSerializedBytes: 1_048_576,
  maxEvidenceRefs: 16,
  maxConditions: 16,
  maxSourceRevisionChars: 512,
  maxIdempotencyKeyChars: 256,
  maxObservationIdChars: 256,
  maxSubjectIdChars: 256,
  maxRuleIdChars: 128,
  maxRuleVersionChars: 64,
} as const;
