/**
 * Observation intake and fact acceptance.
 *
 * Raw observations are not current state. This module validates identity,
 * source and scope, enforces idempotency and source ordering, retains
 * conflicting assertions, applies explicit supersede/retraction, projects the
 * bounded current state, and reports per-item results under one atomic
 * transaction.
 *
 * Structural validation is performed by the boundary parsers; this module
 * handles semantic acceptance (duplicate, late, conflict, target resolution).
 *
 * Coverage note: `markInactive`'s draft-miss guard, `recomputeProjection`'s
 * null-to-unknown guard, `decideSourceOrder`'s non-assertion guard and the
 * missing-event-id guard are defensive branches unreachable through the
 * public provider API. They remain explicit so a mixed or corrupted store
 * fails closed instead of fabricating a state change.
 */

import { createHash } from "node:crypto";

import type {
  EvidenceRef,
  ResourceDiagnostics,
  ResourceIssue,
  ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import {
  normalizeGeneration,
  worldSubjectId,
  type WorldFactScope,
} from "@ludensagent/cognitive-resources/world/identity";
import {
  canonicalJson,
  canonicalWorldPropertyValue,
} from "@ludensagent/cognitive-resources/world/property";
import {
  WORLD_BATCH_LIMITS,
  type WorldAssertionObservation,
  type WorldObservationBatch,
  type WorldObservationInput,
  type WorldRetractionObservation,
} from "@ludensagent/cognitive-resources/world/observation";
import type {
  WorldChangeEvent,
  WorldStateRevision,
} from "@ludensagent/cognitive-resources/world/state";
import { worldRevisionToken } from "@ludensagent/cognitive-resources/world/state";
import type {
  WorldIngestionItemResult,
  WorldIngestionResult,
  WorldIngestionStatus,
} from "@ludensagent/cognitive-resources/world/query";
import {
  worldFactAddressKey,
  worldPartitionKey,
  worldStateResourceId,
  type WorldFactAddress,
  type WorldPartition,
  type WorldProjectionRecord,
  type WorldStoredObservation,
  type WorldStore,
  type WorldStoreTransaction,
} from "@ludensagent/cognitive-resources/world/ports";
import {
  compareWorldObservationOrder,
  latestAssertionPerSource,
  projectWorldState,
  projectionChangeKind,
  worldObservationSourceKey,
  worldStateSignature,
  type WorldProjectionCause,
} from "@ludensagent/cognitive-resources/world/projection";

const MAX_INGESTION_ISSUES = 32;

export interface WorldIngestContext {
  readonly factScope: WorldFactScope;
  readonly expectedAdapterId: string;
  readonly trustedSourceIds?: readonly string[];
  readonly signal?: AbortSignal;
}

interface PendingRecord {
  readonly observation: WorldObservationInput;
  readonly semanticHash: string;
  active: boolean;
  late: boolean;
  supersededBy?: string;
}

interface ExistingObservation {
  readonly observation: WorldObservationInput;
  readonly semanticHash: string;
  readonly active: boolean;
  readonly scope: WorldFactScope;
  readonly storage: "store" | "draft";
}

interface ChangeDraft {
  readonly address: WorldFactAddress;
  readonly before: WorldProjectionRecord | null;
  after: WorldProjectionRecord;
  cause: WorldProjectionCause;
  readonly evidenceRefs: Map<string, EvidenceRef>;
  recordedAt: number;
}

interface Overlay {
  readonly draftsById: Map<string, PendingRecord>;
  readonly draftsByKey: Map<string, PendingRecord>;
  readonly activeDraftsByAddress: Map<
    string,
    Map<string, PendingRecord>
  >;
  readonly projections: Map<string, WorldProjectionRecord>;
  readonly changes: Map<string, ChangeDraft>;
}

interface AcceptanceContext {
  readonly tx: WorldStoreTransaction;
  readonly providerId: string;
  readonly partition: WorldPartition;
  readonly overlay: Overlay;
}

interface Decision {
  readonly observationId: string;
  readonly status: WorldIngestionStatus;
  readonly reason?: string;
  readonly issue?: ResourceIssue;
  readonly appended: boolean;
  readonly changedAddressKeys: readonly string[];
}

type SourceOrderDecision =
  | { readonly kind: "newer" }
  | { readonly kind: "late" }
  | { readonly kind: "incomparable" }
  | { readonly kind: "duplicate"; readonly reason: string }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly reason: string;
    };

function createOverlay(): Overlay {
  return {
    draftsById: new Map(),
    draftsByKey: new Map(),
    activeDraftsByAddress: new Map(),
    projections: new Map(),
    changes: new Map(),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  signal?.throwIfAborted();
}

/**
 * Semantic form used for idempotency. Receive times and transport ids are
 * excluded: a retry may arrive later or with a new observation id but must
 * still be recognized as the same assertion.
 */
export function worldObservationSemanticHash(
  observation: WorldObservationInput,
): string {
  const source = observation.source;
  const payload = {
    kind: observation.kind,
    world: observation.world,
    subject: observation.subject,
    property: observation.property,
    origin: observation.origin,
    observedAt: observation.observedAt ?? null,
    assertedAt: observation.assertedAt ?? null,
    source: {
      kind: source.kind,
      sourceId: source.sourceId ?? null,
      sourceRef: source.sourceRef ?? null,
      method: source.method ?? null,
      actorId: source.actorId ?? null,
    },
    evidenceRefs: observation.evidenceRefs,
    sourceRevision: observation.sourceRevision ?? null,
    sourceSequence: observation.sourceSequence ?? null,
    confidence: observation.confidence ?? null,
    applicability: observation.applicability ?? null,
    supersedesObservationId: observation.supersedesObservationId ?? null,
    derivation: observation.derivation ?? null,
    ...(observation.kind === "assertion"
      ? { value: observation.value }
      : { targetObservationId: observation.targetObservationId }),
  };
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function addressFor(
  observation: WorldObservationInput,
  partition: WorldPartition,
): WorldFactAddress {
  return {
    ...partition,
    subject: observation.subject,
    property: observation.property,
  };
}

function observationMatchesAddress(
  observation: WorldObservationInput,
  address: WorldFactAddress,
): boolean {
  return (
    observation.world.worldId === address.worldId &&
    normalizeGeneration(observation.world.generation) ===
      address.generation &&
    observation.subject.kind === address.subject.kind &&
    worldSubjectId(observation.subject) ===
      worldSubjectId(address.subject) &&
    observation.property.namespace === address.property.namespace &&
    observation.property.name === address.property.name
  );
}

function partitionOfExisting(
  existing: ExistingObservation,
): WorldPartition {
  return {
    scope: existing.scope,
    worldId: existing.observation.world.worldId,
    generation: normalizeGeneration(
      existing.observation.world.generation,
    ),
  };
}

function samePartition(
  existing: ExistingObservation,
  partition: WorldPartition,
): boolean {
  return (
    worldPartitionKey(partitionOfExisting(existing)) ===
    worldPartitionKey(partition)
  );
}

function sameObservationFact(
  left: WorldObservationInput,
  right: WorldObservationInput,
): boolean {
  return (
    left.world.worldId === right.world.worldId &&
    normalizeGeneration(left.world.generation) ===
      normalizeGeneration(right.world.generation) &&
    left.subject.kind === right.subject.kind &&
    worldSubjectId(left.subject) === worldSubjectId(right.subject) &&
    left.property.namespace === right.property.namespace &&
    left.property.name === right.property.name
  );
}

function storedFromDraft(
  draft: PendingRecord,
  partition: WorldPartition,
  providerId: string,
  revision: string,
): WorldStoredObservation {
  return {
    observation: draft.observation,
    scope: partition.scope,
    semanticHash: draft.semanticHash,
    active: draft.active,
    late: draft.late,
    ...(draft.supersededBy === undefined
      ? {}
      : { supersededBy: draft.supersededBy }),
    acceptedRevision: revision,
    observationRef: {
      providerId,
      resourceType: "world-assertion",
      resourceId: draft.observation.observationId,
      contentHash: draft.semanticHash,
    },
  };
}

function draftAsStored(
  draft: PendingRecord,
  address: WorldFactAddress,
  providerId: string,
): WorldStoredObservation {
  return storedFromDraft(draft, address, providerId, "pending");
}

function existingFromDraft(
  draft: PendingRecord,
  scope: WorldFactScope,
): ExistingObservation {
  return {
    observation: draft.observation,
    semanticHash: draft.semanticHash,
    active: draft.active,
    scope,
    storage: "draft",
  };
}

function existingFromStored(
  stored: WorldStoredObservation,
): ExistingObservation {
  return {
    observation: stored.observation,
    semanticHash: stored.semanticHash,
    active: stored.active,
    scope: stored.scope,
    storage: "store",
  };
}

function combinedActiveRecords(
  context: AcceptanceContext,
  address: WorldFactAddress,
): readonly WorldStoredObservation[] {
  const drafts = context.overlay.activeDraftsByAddress.get(
    worldFactAddressKey(address),
  );
  return [
    ...context.tx.listActiveAssertions(address),
    ...(drafts === undefined
      ? []
      : [...drafts.values()].map((draft) =>
          draftAsStored(draft, address, context.providerId),
        )),
  ];
}

/**
 * Latest accepted assertion for one source, including inactive history.
 * A late observation is compared against accepted history, not only the
 * currently active projection.
 */
function latestAcceptedSource(
  context: AcceptanceContext,
  address: WorldFactAddress,
  sourceId: string,
): WorldObservationInput | null {
  let latest =
    context.tx.latestSourceAssertion(address, sourceId)?.observation ??
    null;
  for (const draft of context.overlay.draftsById.values()) {
    if (
      draft.observation.kind !== "assertion" ||
      worldObservationSourceKey(draft.observation) !== sourceId ||
      !observationMatchesAddress(draft.observation, address)
    ) {
      continue;
    }
    if (
      latest === null ||
      compareWorldObservationOrder(draft.observation, latest) > 0
    ) {
      latest = draft.observation;
    }
  }
  return latest;
}

function findById(
  context: AcceptanceContext,
  observationId: string,
): ExistingObservation | null {
  const draft = context.overlay.draftsById.get(observationId);
  if (draft !== undefined) {
    return existingFromDraft(draft, context.partition.scope);
  }
  const stored = context.tx.findObservation(observationId);
  return stored === null ? null : existingFromStored(stored);
}

function findByKey(
  context: AcceptanceContext,
  idempotencyKey: string,
): ExistingObservation | null {
  const draft = context.overlay.draftsByKey.get(idempotencyKey);
  if (draft !== undefined) {
    return existingFromDraft(draft, context.partition.scope);
  }
  const stored = context.tx.findObservationByIdempotencyKey(
    context.partition,
    idempotencyKey,
  );
  return stored === null ? null : existingFromStored(stored);
}

function removeActiveDraft(
  draft: PendingRecord,
  overlay: Overlay,
): void {
  for (const drafts of overlay.activeDraftsByAddress.values()) {
    drafts.delete(draft.observation.observationId);
  }
}

function markInactive(
  context: AcceptanceContext,
  existing: ExistingObservation,
  supersededBy: string,
): boolean {
  if (!existing.active) {
    return false;
  }
  if (existing.storage === "store") {
    context.tx.setObservationActive(
      existing.observation.observationId,
      false,
      supersededBy,
    );
    return true;
  }
  const draft = context.overlay.draftsById.get(
    existing.observation.observationId,
  );
  // Defensive: an existing draft always carries its own active flag.
  if (draft === undefined || !draft.active) {
    return false;
  }
  draft.active = false;
  draft.supersededBy = supersededBy;
  removeActiveDraft(draft, context.overlay);
  return true;
}

function recomputeProjection(
  context: AcceptanceContext,
  address: WorldFactAddress,
  cause: WorldProjectionCause,
  evidenceRefs: readonly EvidenceRef[],
  recordedAt: number,
): boolean {
  const addressKey = worldFactAddressKey(address);
  const previous =
    context.overlay.projections.get(addressKey) ??
    context.tx.getProjection(address);
  const assertions = combinedActiveRecords(context, address);
  const next = projectWorldState({
    address,
    assertions,
    previous,
  });
  context.overlay.projections.set(addressKey, next);

  // Defensive: a retraction target always has a stored projection, and an
  // implicit discovery is never retracted before its first projection.
  if (previous === null && next.state.status === "unknown") {
    return false;
  }
  if (
    previous !== null &&
    worldStateSignature(previous.state) ===
      worldStateSignature(next.state)
  ) {
    return false;
  }

  const existing = context.overlay.changes.get(addressKey);
  if (existing === undefined) {
    const evidence = new Map<string, EvidenceRef>();
    for (const reference of evidenceRefs) {
      evidence.set(reference.id, reference);
    }
    context.overlay.changes.set(addressKey, {
      address,
      before: previous,
      after: next,
      cause,
      evidenceRefs: evidence,
      recordedAt,
    });
    return true;
  }
  existing.after = next;
  existing.cause = cause;
  existing.recordedAt = Math.max(existing.recordedAt, recordedAt);
  for (const reference of evidenceRefs) {
    existing.evidenceRefs.set(reference.id, reference);
  }
  return true;
}

function rejected(
  observationId: string,
  providerId: string,
  code: string,
  message: string,
): Decision {
  return {
    observationId,
    status: "rejected",
    reason: message,
    issue: {
      providerId,
      code,
      retryable: false,
      message,
    },
    appended: false,
    changedAddressKeys: [],
  };
}

function duplicate(observationId: string, reason: string): Decision {
  return {
    observationId,
    status: "duplicate",
    reason,
    appended: false,
    changedAddressKeys: [],
  };
}

function existingDecision(
  context: AcceptanceContext,
  existing: ExistingObservation,
  incomingHash: string,
  observationId: string,
  conflictCode: string,
): Decision {
  if (!samePartition(existing, context.partition)) {
    return rejected(
      observationId,
      context.providerId,
      "observation_id_conflict",
      "observation id belongs to another world or scope",
    );
  }
  if (existing.semanticHash === incomingHash) {
    return duplicate(observationId, "observation already accepted");
  }
  return rejected(
    observationId,
    context.providerId,
    conflictCode,
    "observation id or idempotency key was reused with a different payload",
  );
}

function sourceIdentityIssue(
  observation: WorldObservationInput,
  expectedAdapterId: string,
  trustedSourceIds: readonly string[] | undefined,
): { readonly code: string; readonly message: string } | null {
  const sourceId = observation.source.sourceId;
  if (sourceId === undefined) {
    return {
      code: "source_identity_missing",
      message: "observation source id is required",
    };
  }
  if (
    observation.origin === "observed" &&
    sourceId !== expectedAdapterId
  ) {
    return {
      code: "source_identity_mismatch",
      message:
        "a direct observation source must match the world adapter",
    };
  }
  if (
    trustedSourceIds !== undefined &&
    !trustedSourceIds.includes(sourceId)
  ) {
    return {
      code: "source_not_trusted",
      message: "observation source is not in the trusted source set",
    };
  }
  return null;
}

function acceptRetraction(
  context: AcceptanceContext,
  observation: WorldRetractionObservation,
  semanticHash: string,
): Decision {
  const target = findById(context, observation.targetObservationId);
  if (target === null) {
    return rejected(
      observation.observationId,
      context.providerId,
      "target_not_found",
      "retraction target was not accepted",
    );
  }
  if (
    !samePartition(target, context.partition) ||
    !sameObservationFact(target.observation, observation)
  ) {
    return rejected(
      observation.observationId,
      context.providerId,
      "target_mismatch",
      "retraction target belongs to a different world, scope or fact",
    );
  }
  if (target.observation.kind !== "assertion") {
    return rejected(
      observation.observationId,
      context.providerId,
      "target_not_assertion",
      "retraction target is not an assertion",
    );
  }

  const retractionDraft: PendingRecord = {
    observation,
    semanticHash,
    active: false,
    late: false,
  };
  context.overlay.draftsById.set(
    observation.observationId,
    retractionDraft,
  );
  if (observation.idempotencyKey !== undefined) {
    context.overlay.draftsByKey.set(
      observation.idempotencyKey,
      retractionDraft,
    );
  }

  const changedAddressKeys: string[] = [];
  if (markInactive(context, target, observation.observationId)) {
    const address = addressFor(observation, context.partition);
    if (
      recomputeProjection(
        context,
        address,
        "retraction",
        observation.evidenceRefs,
        observation.recordedAt,
      )
    ) {
      changedAddressKeys.push(worldFactAddressKey(address));
    }
  }
  return {
    observationId: observation.observationId,
    status: "accepted",
    appended: true,
    changedAddressKeys,
  };
}

function valuesEqual(
  left: WorldAssertionObservation,
  right: WorldAssertionObservation,
): boolean {
  return (
    canonicalWorldPropertyValue(left.value) ===
    canonicalWorldPropertyValue(right.value)
  );
}

function sourceTime(
  observation: WorldObservationInput,
): { readonly dimension: "observed" | "asserted"; readonly value: number } | undefined {
  if (observation.observedAt !== undefined) {
    return { dimension: "observed", value: observation.observedAt };
  }
  if (observation.assertedAt !== undefined) {
    return { dimension: "asserted", value: observation.assertedAt };
  }
  return undefined;
}

function decideSourceOrder(
  incoming: WorldAssertionObservation,
  latest: WorldObservationInput,
): SourceOrderDecision {
  if (latest.kind !== "assertion") {
    return { kind: "incomparable" };
  }
  const incomingSequence = incoming.sourceSequence;
  const latestSequence = latest.sourceSequence;
  if (
    incomingSequence !== undefined &&
    latestSequence !== undefined
  ) {
    if (incomingSequence < latestSequence) {
      return { kind: "late" };
    }
    if (incomingSequence === latestSequence) {
      return valuesEqual(incoming, latest)
        ? {
            kind: "duplicate",
            reason: "source sequence already carries the same value",
          }
        : {
            kind: "conflict",
            code: "source_sequence_conflict",
            reason:
              "source sequence was reused with a different value",
          };
    }
    return { kind: "newer" };
  }

  const incomingTime = sourceTime(incoming);
  const latestTime = sourceTime(latest);
  if (
    incomingTime !== undefined &&
    latestTime !== undefined &&
    incomingTime.dimension === latestTime.dimension
  ) {
    if (incomingTime.value < latestTime.value) {
      return { kind: "late" };
    }
    if (incomingTime.value === latestTime.value) {
      return valuesEqual(incoming, latest)
        ? {
            kind: "duplicate",
            reason: "same source time already carries the same value",
          }
        : {
            kind: "conflict",
            code: "source_time_conflict",
            reason:
              "same source time was reused with a different value",
          };
    }
    return { kind: "newer" };
  }
  return { kind: "incomparable" };
}

function acceptAssertion(
  context: AcceptanceContext,
  observation: WorldAssertionObservation,
  semanticHash: string,
): Decision {
  const address = addressFor(observation, context.partition);
  const addressKey = worldFactAddressKey(address);
  const sourceKey = worldObservationSourceKey(observation);
  const latestAccepted = latestAcceptedSource(
    context,
    address,
    sourceKey,
  );
  const order =
    latestAccepted === null
      ? ({ kind: "incomparable" } as const)
      : decideSourceOrder(observation, latestAccepted);

  if (order.kind === "duplicate") {
    return duplicate(observation.observationId, order.reason);
  }
  if (order.kind === "conflict") {
    return rejected(
      observation.observationId,
      context.providerId,
      order.code,
      order.reason,
    );
  }

  if (order.kind === "late") {
    if (observation.supersedesObservationId !== undefined) {
      return rejected(
        observation.observationId,
        context.providerId,
        "late_supersede_conflict",
        "a late observation cannot supersede a newer assertion",
      );
    }
    const lateDraft: PendingRecord = {
      observation,
      semanticHash,
      active: false,
      late: true,
    };
    context.overlay.draftsById.set(
      observation.observationId,
      lateDraft,
    );
    if (observation.idempotencyKey !== undefined) {
      context.overlay.draftsByKey.set(
        observation.idempotencyKey,
        lateDraft,
      );
    }
    return {
      observationId: observation.observationId,
      status: "late",
      reason: "source ordering is older than the current assertion",
      appended: true,
      changedAddressKeys: [],
    };
  }

  let superseded = false;
  if (observation.supersedesObservationId !== undefined) {
    const target = findById(
      context,
      observation.supersedesObservationId,
    );
    if (target === null) {
      return rejected(
        observation.observationId,
        context.providerId,
        "supersede_target_not_found",
        "supersede target was not accepted",
      );
    }
    if (
      !samePartition(target, context.partition) ||
      !sameObservationFact(target.observation, observation)
    ) {
      return rejected(
        observation.observationId,
        context.providerId,
        "supersede_target_mismatch",
        "supersede target belongs to a different world, scope or fact",
      );
    }
    if (target.observation.kind !== "assertion") {
      return rejected(
        observation.observationId,
        context.providerId,
        "supersede_target_not_assertion",
        "supersede target is not an assertion",
      );
    }
    superseded =
      markInactive(context, target, observation.observationId) ||
      superseded;
  }

  if (order.kind === "newer") {
    const latestActive = latestAssertionPerSource(
      combinedActiveRecords(context, address),
    ).find(
      (record) =>
        worldObservationSourceKey(record.observation) === sourceKey,
    );
    if (latestActive !== undefined) {
      const latestDraft = context.overlay.draftsById.get(
        latestActive.observation.observationId,
      );
      superseded =
        markInactive(
          context,
          {
            observation: latestActive.observation,
            semanticHash: latestActive.semanticHash,
            active: latestDraft?.active ?? latestActive.active,
            scope: context.partition.scope,
            storage:
              latestDraft === undefined ? "store" : "draft",
          },
          observation.observationId,
        ) || superseded;
    }
  }

  const draft: PendingRecord = {
    observation,
    semanticHash,
    active: true,
    late: false,
  };
  context.overlay.draftsById.set(observation.observationId, draft);
  if (observation.idempotencyKey !== undefined) {
    context.overlay.draftsByKey.set(
      observation.idempotencyKey,
      draft,
    );
  }
  const active =
    context.overlay.activeDraftsByAddress.get(addressKey) ??
    new Map<string, PendingRecord>();
  active.set(observation.observationId, draft);
  context.overlay.activeDraftsByAddress.set(addressKey, active);

  const changed = recomputeProjection(
    context,
    address,
    superseded ? "supersede" : "assertion",
    observation.evidenceRefs,
    observation.recordedAt,
  );
  return {
    observationId: observation.observationId,
    status: "accepted",
    appended: true,
    changedAddressKeys: changed ? [addressKey] : [],
  };
}

function acceptOne(
  context: AcceptanceContext,
  observation: WorldObservationInput,
  expectedAdapterId: string,
  trustedSourceIds: readonly string[] | undefined,
): Decision {
  const sourceIssue = sourceIdentityIssue(
    observation,
    expectedAdapterId,
    trustedSourceIds,
  );
  if (sourceIssue !== null) {
    return rejected(
      observation.observationId,
      context.providerId,
      sourceIssue.code,
      sourceIssue.message,
    );
  }

  const semanticHash = worldObservationSemanticHash(observation);
  const observationId = observation.observationId;
  const existingById = findById(context, observationId);
  const existingByKey =
    observation.idempotencyKey === undefined
      ? null
      : findByKey(context, observation.idempotencyKey);

  if (
    existingById !== null &&
    existingByKey !== null &&
    existingById.observation.observationId !==
      existingByKey.observation.observationId
  ) {
    return rejected(
      observationId,
      context.providerId,
      "observation_conflict",
      "observation id and idempotency key refer to different assertions",
    );
  }
  if (existingById !== null) {
    return existingDecision(
      context,
      existingById,
      semanticHash,
      observationId,
      "observation_id_conflict",
    );
  }
  if (existingByKey !== null) {
    return existingDecision(
      context,
      existingByKey,
      semanticHash,
      observationId,
      "idempotency_key_conflict",
    );
  }

  if (observation.kind === "retraction") {
    return acceptRetraction(context, observation, semanticHash);
  }
  return acceptAssertion(context, observation, semanticHash);
}

function changeEventId(revision: string, addressKey: string): string {
  const digest = createHash("sha256")
    .update(addressKey)
    .digest("hex")
    .slice(0, 16);
  return `change:${revision}:${digest}`;
}

function diagnosticsFor(
  results: readonly WorldIngestionItemResult[],
  nextCursor: string | undefined,
): ResourceDiagnostics {
  const rejectedResults = results.filter(
    (result) => result.status === "rejected",
  );
  return {
    completeness:
      rejectedResults.length === 0 ? "complete" : "partial",
    failedProviderIds: [],
    notQueriedProviderIds: [],
    truncated: rejectedResults.length > MAX_INGESTION_ISSUES,
    issues: rejectedResults
      .flatMap((result) =>
        result.issue === undefined ? [] : [result.issue],
      )
      .slice(0, MAX_INGESTION_ISSUES),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  };
}

/**
 * Accepts a parsed, bounded batch under the trusted fact scope. Writes are
 * atomic: a storage failure or cancellation discards the whole batch.
 */
export async function ingestWorldObservationBatch(
  store: WorldStore,
  providerId: string,
  batch: WorldObservationBatch,
  context: WorldIngestContext,
): Promise<WorldIngestionResult> {
  const partition: WorldPartition = {
    scope: context.factScope,
    worldId: batch.world.worldId,
    generation: normalizeGeneration(batch.world.generation),
  };

  throwIfAborted(context.signal);

  return store.transaction(async (tx) => {
    const overlay = createOverlay();
    const acceptance: AcceptanceContext = {
      tx,
      providerId,
      partition,
      overlay,
    };
    const decisions: Decision[] = [];

    for (const observation of batch.observations) {
      throwIfAborted(context.signal);
      decisions.push(
        acceptOne(
          acceptance,
          observation,
          context.expectedAdapterId,
          context.trustedSourceIds,
        ),
      );
    }

    throwIfAborted(context.signal);

    const hasRejected = decisions.some(
      (decision) => decision.status === "rejected",
    );
    const current = tx.getCurrentRevision(partition);
    const effectiveChanges = [...overlay.changes.entries()].filter(
      ([, change]) =>
        !(
          change.before === null &&
          change.after.state.status === "unknown"
        ),
    );
    const changed = effectiveChanges.length > 0;
    const revision = changed
      ? worldRevisionToken(current.number + 1)
      : current.revision;

    for (const draft of overlay.draftsById.values()) {
      tx.appendObservation(
        storedFromDraft(draft, partition, providerId, revision),
      );
    }
    for (const record of overlay.projections.values()) {
      tx.putProjection(record);
    }

    const eventIdsByAddress = new Map<string, string>();
    if (changed) {
      const changeRecordedAt = Math.max(
        ...effectiveChanges.map(([, change]) => change.recordedAt),
      );
      const changedRefs: ResourceRef[] = [];
      for (const [addressKey, change] of effectiveChanges) {
        changedRefs.push({
          providerId,
          resourceType: "world-state",
          resourceId: worldStateResourceId(change.address),
          revision,
        });
        eventIdsByAddress.set(
          addressKey,
          changeEventId(revision, addressKey),
        );
      }

      const revisionRecord: WorldStateRevision = {
        worldId: partition.worldId,
        generation: partition.generation,
        scope: partition.scope,
        revision,
        recordedAt: changeRecordedAt,
        ...(batch.cursor === undefined
          ? {}
          : { sourceCursor: batch.cursor }),
        changedRefs,
      };
      tx.appendRevision(revisionRecord);

      for (const [addressKey, change] of effectiveChanges) {
        const eventId = eventIdsByAddress.get(addressKey);
        // Defensive: every effective change gets an event id above.
        if (eventId === undefined) {
          continue;
        }
        const event: WorldChangeEvent = {
          eventId,
          worldId: partition.worldId,
          generation: partition.generation,
          scope: partition.scope,
          revision,
          kind: projectionChangeKind(
            change.before,
            change.after,
            change.cause,
          ),
          subject: change.address.subject,
          property: change.address.property,
          before: change.before?.state ?? null,
          after: change.after.state,
          evidenceRefs: [...change.evidenceRefs.values()].slice(
            0,
            WORLD_BATCH_LIMITS.maxEvidenceRefs,
          ),
          recordedAt: change.recordedAt,
        };
        tx.appendChange(event);
      }
    }

    if (
      batch.cursor !== undefined &&
      batch.observations.length > 0 &&
      !hasRejected
    ) {
      tx.setSourceCursor(
        partition,
        batch.world.adapterId,
        batch.cursor,
      );
    }

    const effectiveKeys = new Set(
      effectiveChanges.map(([addressKey]) => addressKey),
    );
    const results: WorldIngestionItemResult[] = decisions.map(
      (decision) => {
        const changedKeys = decision.changedAddressKeys.filter((key) =>
          effectiveKeys.has(key),
        );
        const changeIds = changedKeys
          .map((key) => eventIdsByAddress.get(key))
          .filter((id): id is string => id !== undefined);
        return {
          observationId: decision.observationId,
          status: decision.status,
          ...(decision.reason === undefined
            ? {}
            : { reason: decision.reason }),
          ...(decision.issue === undefined
            ? {}
            : { issue: decision.issue }),
          ...(changedKeys.length === 0 ? {} : { revision }),
          ...(changeIds.length === 0 ? {} : { changeIds }),
        };
      },
    );

    const nextCursor =
      !hasRejected &&
      batch.cursor !== undefined &&
      batch.observations.length > 0
        ? batch.cursor
        : undefined;

    return {
      revision,
      results,
      diagnostics: diagnosticsFor(results, nextCursor),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  }, { signal: context.signal });
}
