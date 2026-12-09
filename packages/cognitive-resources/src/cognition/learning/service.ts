/**
 * Serialized L5.6 learning writer.
 *
 * The service owns candidate creation, explicit review and the bounded
 * application of one approved target. It is a storage coordination function,
 * not a scheduler: it never retries in the background, never selects goals and
 * never spends additional resources. A provider/Memory write happens only
 * after the approval intent has been durably saved.
 */

import {
  DomainProviderError,
  isDomainProviderError,
} from "@ludensagent/cognitive-resources/contracts/errors";
import type {
  EvidenceRef,
  ProvenanceKind,
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts/types";
import type { MemoryProvider } from "@ludensagent/cognitive-resources/memory/contracts";
import {
  createInMemoryCognitiveAssetStore,
  type CognitiveAssetEntry,
  type CognitiveAssetSnapshot,
  type CognitiveAssetStore,
} from "@ludensagent/cognitive-resources/cognition/store";
import type {
  CognitiveAssetStorage,
} from "@ludensagent/cognitive-resources/cognition/storage";
import {
  reviseBehavioralTrait,
  reviseStockPolicy,
} from "@ludensagent/cognitive-resources/cognition/economics";
import {
  learningScopeKey,
  memoryPayloadDigest,
  sha256Digest,
} from "@ludensagent/cognitive-resources/cognition/learning/canonical";
import {
  computeProposalDigest,
  evidenceAnchorKey,
  parseLearningEvidenceDescriptor,
  parseLearningProposalInput,
  parseLearningRecord,
  parseLearningReviewRequest,
  parseMemoryWriteInput,
  type LearningReviewRequest,
} from "@ludensagent/cognitive-resources/cognition/learning/validation";
import type {
  LearningApplication,
  LearningEvidenceDescriptor,
  LearningMemoryWriteIntent,
  LearningProposal,
  LearningProposalResult,
  LearningRecord,
  LearningRecordRevision,
  LearningReview,
  LearningReviewResult,
  LearningReviewStatus,
  LearningWriteIntent,
} from "@ludensagent/cognitive-resources/cognition/learning/types";

export interface ProposeLearningInput {
  /** Candidate body; parsed strictly by the service. */
  readonly input: unknown;
  /** Trusted, already-resolved evidence descriptors. */
  readonly evidence: readonly unknown[];
  readonly counterEvidence: readonly unknown[];
}

export interface CognitiveLearningServiceOptions {
  /** Live store shared with the cognitive provider. */
  readonly store: CognitiveAssetStore;
  /** Durable snapshot storage; application ordering requires it. */
  readonly storage: CognitiveAssetStorage;
  /** Trusted owner scope; never derived from a model argument. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly memory?: MemoryProvider;
  readonly clock?: () => number;
  readonly generateId?: (prefix: string) => string;
  /** Bounded internal CAS retries for unrelated storage generation changes. */
  readonly maxCasRetries?: number;
}

export interface LearningOperationOptions {
  readonly signal?: AbortSignal;
}

export interface CognitiveLearningService {
  readonly store: CognitiveAssetStore;
  readonly scope: ResourceScope;
  propose(
    input: ProposeLearningInput,
    options?: LearningOperationOptions,
  ): Promise<LearningProposalResult>;
  review(
    input: unknown,
    options?: LearningOperationOptions,
  ): Promise<LearningReviewResult>;
}

function assertNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new DomainProviderError(
      "cancelled",
      "learning operation was cancelled",
    );
  }
}

function notFound(message: string): DomainProviderError {
  return new DomainProviderError("not_found", message);
}

function conflict(message: string): DomainProviderError {
  return new DomainProviderError("storage_error", message, {
    retryable: true,
  });
}

function invalidTransition(message: string): DomainProviderError {
  return new DomainProviderError("invalid_input", message);
}

function unsupported(message: string): DomainProviderError {
  return new DomainProviderError("unsupported_operation", message);
}

function anchorOf(ref: ResourceRef): string | undefined {
  return ref.revision ?? ref.contentHash;
}

function approvalIssues(
  proposal: LearningProposal,
  ownerScope: ResourceScope,
  memoryAvailable: boolean,
): string[] {
  const issues: string[] = [];
  if (proposal.evidence.length === 0) {
    issues.push("no supporting evidence is attached");
  }
  const all = [...proposal.evidence, ...proposal.counterEvidence];
  for (const entry of all) {
    if (anchorOf(entry.ref) === undefined) {
      issues.push(
        `evidence ${entry.ref.resourceId} has no revision/contentHash anchor`,
      );
    }
    if (entry.resolution !== "resolved" && entry.resolution !== "partial") {
      issues.push(
        `evidence ${entry.ref.resourceId} resolution is ${entry.resolution}`,
      );
    }
  }
  if (proposal.input.target.kind === "memory-write" && !memoryAvailable) {
    issues.push("no Memory provider is configured for this composition");
  }
  if (
    proposal.input.target.kind !== "memory-write" &&
    ownerScope.type !== "global"
  ) {
    issues.push(
      `${proposal.input.target.kind} currently requires a global owner scope`,
    );
  }
  return issues;
}

type LearningAssetEntry = CognitiveAssetEntry & {
  readonly asset: { readonly type: "learning-record"; readonly value: LearningRecord };
};

function isLearningEntry(
  entry: CognitiveAssetEntry | undefined,
): entry is LearningAssetEntry {
  return entry !== undefined && entry.asset.type === "learning-record";
}

function recordRef(
  providerId: string,
  record: LearningRecord,
): ResourceRef {
  return {
    providerId,
    resourceType: "learning-record",
    resourceId: record.id,
    revision: record.currentRevisionId,
  };
}

function currentRevision(record: LearningRecord): LearningRecordRevision {
  const current = record.revisions.find(
    (revision) => revision.id === record.currentRevisionId,
  );
  if (current === undefined) {
    throw new DomainProviderError(
      "storage_error",
      "learning record revision chain is inconsistent",
    );
  }
  return current;
}

function applicationIntent(
  application: LearningApplication,
): LearningWriteIntent | undefined {
  return application.status === "not_applied"
    ? undefined
    : application.intent;
}

function evidenceRefs(
  proposal: LearningProposal,
): readonly EvidenceRef[] {
  return [...proposal.evidence, ...proposal.counterEvidence].map(
    (entry, index) => ({
      id: `learning-evidence-${index}`,
      source: entry.ref,
      relation: entry.relation,
    }),
  );
}

/**
 * Provenance describes where the material came from, never that a conclusion
 * is true. Only a `fact` claim can inherit an observed/reported origin; an
 * interpretation or hypothesis stays a model inference and is never promoted
 * to `direct_observation`.
 */
function memoryProvenanceKind(proposal: LearningProposal): ProvenanceKind {
  const kind = proposal.input.claim.kind;
  if (kind === "hypothesis" || kind === "interpretation") {
    return "model_inference";
  }
  if (kind === "summary") {
    return "agent_experience";
  }
  const supporting = proposal.evidence;
  if (supporting.some((entry) => entry.claimOrigin === "observed")) {
    return "direct_observation";
  }
  if (supporting.some((entry) => entry.sourceKind === "execution-report")) {
    return "execution_result";
  }
  if (supporting.some((entry) => entry.sourceKind === "knowledge")) {
    return "external_source";
  }
  return "agent_experience";
}

function memoryIntent(
  providerId: string,
  record: LearningRecord,
  revision: LearningRecordRevision,
  ownerScope: ResourceScope,
  actorId: string | undefined,
  decidedAt: number,
): LearningMemoryWriteIntent {
  const target = revision.proposal.input.target;
  if (target.kind !== "memory-write") {
    throw unsupported("the approved target is not a Memory write");
  }
  const payload = parseMemoryWriteInput({
    kind: target.memoryKind,
    claim: revision.proposal.input.claim.kind,
    category: target.category,
    content: target.content,
    ...(target.contentMediaType === undefined
      ? {}
      : { contentMediaType: target.contentMediaType }),
    scope: ownerScope,
    provenance: {
      kind: memoryProvenanceKind(revision.proposal),
      recordedAt: decidedAt,
      ...(actorId === undefined ? {} : { actorId }),
    },
    evidenceRefs: evidenceRefs(revision.proposal),
    occurredAt: target.occurredAt,
    recordedAt: decidedAt,
    ...(target.applicability === undefined &&
    revision.proposal.input.applicability === undefined
      ? {}
      : {
          applicability:
            target.applicability ?? revision.proposal.input.applicability,
        }),
    ...(target.relatedEntityIds === undefined
      ? {}
      : { relatedEntityIds: target.relatedEntityIds }),
    ...(target.relatedGoalIds === undefined
      ? {}
      : { relatedGoalIds: target.relatedGoalIds }),
    ...(target.confidence === undefined &&
    revision.proposal.input.claim.confidence === undefined
      ? {}
      : {
          confidence:
            target.confidence ??
            revision.proposal.input.claim.confidence,
        }),
    ...(target.freshness === undefined
      ? {}
      : { freshness: target.freshness }),
    ...(target.supersedes === undefined
      ? {}
      : { supersedes: target.supersedes }),
    ...(target.derivedFrom === undefined
      ? {}
      : { derivedFrom: target.derivedFrom }),
  });
  const payloadDigest = memoryPayloadDigest(payload);
  const idempotencyKey = sha256Digest({
    purpose: "learning-memory-write",
    recordId: record.id,
    proposalRevisionId: revision.proposal.revisionId,
    proposalDigest: revision.proposal.digest,
    providerId,
    scope: learningScopeKey(ownerScope),
    payloadDigest,
  });
  return {
    kind: "memory-write",
    approvedRecordId: record.id,
    approvedRecordRevisionId: record.currentRevisionId,
    approvedProposalRevisionId: revision.proposal.revisionId,
    approvedProposalDigest: revision.proposal.digest,
    payloadDigest,
    idempotencyKey,
    providerId,
    scope: ownerScope,
    payload: { ...payload, idempotencyKey },
  };
}

function domainIntent(
  record: LearningRecord,
  revision: LearningRecordRevision,
): LearningWriteIntent {
  const target = revision.proposal.input.target;
  const base = {
    approvedRecordId: record.id,
    approvedRecordRevisionId: record.currentRevisionId,
    approvedProposalRevisionId: revision.proposal.revisionId,
    approvedProposalDigest: revision.proposal.digest,
    idempotencyKey: sha256Digest({
      purpose: `learning-${target.kind}`,
      recordId: record.id,
      proposalRevisionId: revision.proposal.revisionId,
      proposalDigest: revision.proposal.digest,
      target,
    }),
  };
  if (target.kind === "stock-policy-revision") {
    const payloadDigest = sha256Digest({
      policyRef: target.policyRef,
      expectedCurrentRevisionId: target.expectedCurrentRevisionId,
      revision: target.revision,
    });
    return {
      ...base,
      kind: "stock-policy-revision",
      policyRef: target.policyRef,
      expectedCurrentRevisionId: target.expectedCurrentRevisionId,
      revision: target.revision,
      payloadDigest,
    };
  }
  if (target.kind === "behavioral-trait-revision") {
    const payloadDigest = sha256Digest({
      traitRef: target.traitRef,
      expectedCurrentRevisionId: target.expectedCurrentRevisionId,
      revision: target.revision,
    });
    return {
      ...base,
      kind: "behavioral-trait-revision",
      traitRef: target.traitRef,
      expectedCurrentRevisionId: target.expectedCurrentRevisionId,
      revision: target.revision,
      payloadDigest,
    };
  }
  throw unsupported("the approved target is not a domain revision");
}

function decisionReview(
  status: "accepted" | "rejected" | "deferred",
  decidedAt: number,
  actorId: string | undefined,
  reason: string | undefined,
  recordRevision: LearningRecordRevision,
): LearningReview {
  return {
    status,
    decidedAt,
    ...(actorId === undefined ? {} : { actorId }),
    ...(reason === undefined ? {} : { reason }),
    ...(status === "accepted"
      ? {
          approvedRecordRevisionId: recordRevision.id,
          proposalDigest: recordRevision.proposal.digest,
        }
      : {}),
  };
}

function appendRevision(
  record: LearningRecord,
  expectedCurrentRevisionId: string,
  proposal: LearningProposal,
  review: LearningReview,
  application: LearningApplication,
  createdAt: number,
): LearningRecord {
  if (record.currentRevisionId !== expectedCurrentRevisionId) {
    throw conflict(
      `learning record ${record.id} changed from ${expectedCurrentRevisionId} to ${record.currentRevisionId}`,
    );
  }
  const revision = record.revisions.length + 1;
  return parseLearningRecord({
    id: record.id,
    ownerScope: record.ownerScope,
    createdAt: record.createdAt,
    revisions: [
      ...record.revisions,
      {
        id: `r${revision}`,
        revision,
        supersedes: record.currentRevisionId,
        createdAt,
        proposal,
        review,
        application,
      },
    ],
    currentRevisionId: `r${revision}`,
  });
}

export function createCognitiveLearningService(
  options: CognitiveLearningServiceOptions,
): CognitiveLearningService {
  const store = options.store;
  const storage = options.storage;
  const providerId = store.providerId;
  const scope = options.scope;
  const actorId = options.actorId;
  const clock = options.clock ?? Date.now;
  const maxCasRetries = options.maxCasRetries ?? 2;
  const memory = options.memory;
  const generateId =
    options.generateId ??
    (() => `learning_${clock()}_${Math.random().toString(36).slice(2)}`);
  let tail: Promise<unknown> = Promise.resolve();

  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  let cached: {
    working: CognitiveAssetStore;
    generation: number;
    snapshot: CognitiveAssetSnapshot | undefined;
    published: number;
  } | undefined;

  function publish(snapshot: CognitiveAssetSnapshot, start: number): void {
    if (start >= snapshot.snapshots.length) return;
    // Older store implementations expose trusted membership only through snapshot().
    const liveKeys = store.hasStoredRef === undefined
      ? new Set(store.snapshot().snapshots.map(({ ref }) => evidenceAnchorKey(ref)))
      : undefined;
    for (let i = start; i < snapshot.snapshots.length; i++) {
      const { ref, asset } = snapshot.snapshots[i]!;
      const present = liveKeys === undefined ? store.hasStoredRef!(ref) : liveKeys.has(evidenceAnchorKey(ref));
      if (!present) store.put(asset);
    }
  }

  async function workingStore() {
    const stored = storage.loadAsync === undefined ? storage.load() : await storage.loadAsync();
    const generation = stored?.generation ?? 0;
    if (cached === undefined || cached.generation !== generation || cached.snapshot !== stored?.snapshot) {
      cached = {
        working: createInMemoryCognitiveAssetStore({
          providerId,
          ...(stored === undefined ? {} : { snapshot: stored.snapshot }),
        }),
        generation,
        snapshot: stored?.snapshot,
        published: 0,
      };
    }
    return cached;
  }

  async function persist<T>(
    mutate: (working: CognitiveAssetStore) => T,
    signal?: AbortSignal,
  ): Promise<T> {
    for (let attempt = 0; attempt <= maxCasRetries; attempt += 1) {
      const base = await workingStore();
      assertNotCancelled(signal);
      // Until CAS succeeds, a failed mutation or write must discard this working copy.
      cached = undefined;
      const result = mutate(base.working);
      try {
        const snapshot = base.working.snapshot({ immutable: true });
        const options = { expectedGeneration: base.generation };
        const generation = storage.saveAsync === undefined
          ? storage.save(snapshot, options)
          : await storage.saveAsync(snapshot, options);
        publish(snapshot, base.published);
        cached = { working: base.working, generation, snapshot, published: snapshot.snapshots.length };
        return result;
      } catch (error) {
        if (
          attempt < maxCasRetries &&
          isDomainProviderError(error) &&
          error.code === "storage_error" &&
          error.retryable
        ) {
          continue;
        }
        throw error;
      }
    }
    throw conflict("learning storage did not settle after retries");
  }

  function latestInWorking(
    working: CognitiveAssetStore,
    recordId: string,
    message: string,
  ): LearningRecord {
    const entry = working.get(
      {
        providerId,
        resourceType: "learning-record",
        resourceId: recordId,
      },
      "latest",
      scope,
    );
    if (!isLearningEntry(entry)) {
      throw conflict(message);
    }
    return entry.asset.value;
  }

  async function syncFromStorage(signal: AbortSignal | undefined): Promise<void> {
    const base = await workingStore();
    assertNotCancelled(signal);
    if (base.snapshot !== undefined) {
      publish(base.snapshot, base.published);
      base.published = base.snapshot.snapshots.length;
    }
  }

  function requireRecord(ref: ResourceRef): LearningAssetEntry {
    const entry = store.get(ref, "exact", scope);
    if (!isLearningEntry(entry)) {
      throw notFound(
        `learning record ${ref.resourceId} at ${ref.revision ?? "latest"} was not found in this scope`,
      );
    }
    return entry;
  }

  function latestRecord(recordId: string): LearningAssetEntry {
    const entry = store.get(
      {
        providerId,
        resourceType: "learning-record",
        resourceId: recordId,
      },
      "latest",
      scope,
    );
    if (!isLearningEntry(entry)) {
      throw notFound(`learning record ${recordId} was not found in this scope`);
    }
    return entry;
  }

  async function classifyMemoryFailure(
    record: LearningRecord,
    revision: LearningRecordRevision,
    intent: LearningMemoryWriteIntent,
    error: unknown,
    resumed: boolean,
  ): Promise<LearningReviewResult> {
    const code = isDomainProviderError(error) ? error.code : "unknown";
    const message = error instanceof Error ? error.message : String(error);
    const prior = revision.application.status;
    const definite =
      isDomainProviderError(error) &&
      (code === "invalid_input" ||
        code === "permission_denied" ||
        code === "stale_reference");
    const blocked =
      (code === "permission_denied" || code === "stale_reference") &&
      prior !== "not_applied";

    const saveApplication = async (
      application: LearningApplication,
    ): Promise<LearningRecord> =>
      persist((working) => {
        const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared while saving its outcome",
        );
        const reconciled = appendRevision(
          stored,
          stored.currentRevisionId,
          revision.proposal,
          revision.review,
          application,
          clock(),
        );
        working.put({ type: "learning-record", value: reconciled });
        return reconciled;
      });

    try {
      // A proven no-effect failure can only stay failed or move forward. A
      // second definite rejection is still failed; an uncertain retry first
      // records applying, then unknown, so the transition stays valid.
      if (prior === "failed") {
        if (definite) {
          const updated = await saveApplication({
            status: "failed",
            intent,
            errorCode: code,
            message,
            retryable: false,
            noEffectProven: true,
          });
          return {
            recordRef: recordRef(providerId, updated),
            record: updated,
            reviewStatus: "accepted",
            applicationStatus: "failed",
            diagnostics: [
              `Memory write failed before creating a record: ${message}`,
            ],
          };
        }
        await saveApplication({ status: "applying", intent });
        const diagnostic =
          `not confirmed: a retry after a proven no-effect outcome ` +
          `is not confirmed (${code}): ${message}`;
        const updated = await saveApplication({
          status: "unknown",
          intent,
          diagnostic,
        });
        return {
          recordRef: recordRef(providerId, updated),
          record: updated,
          reviewStatus: "accepted",
          applicationStatus: "unknown",
          diagnostics: [diagnostic],
        };
      }

      const application: LearningApplication =
        definite && !resumed
          ? {
              status: "failed",
              intent,
              errorCode: code,
              message,
              retryable: false,
              noEffectProven: true,
            }
          : {
              status: "unknown",
              intent,
              diagnostic:
                `${blocked ? "blocked" : "not confirmed"}: ` +
                `a resumed Memory write outcome is not confirmed (${code}): ${message}`,
            };
      const updated = await saveApplication(application);
      return {
        recordRef: recordRef(providerId, updated),
        record: updated,
        reviewStatus: "accepted",
        applicationStatus: application.status,
        diagnostics: [
          application.status === "unknown"
            ? application.diagnostic
            : `Memory write failed before creating a record: ${message}`,
        ],
      };
    } catch (persistError) {
      if (isDomainProviderError(persistError)) {
        throw new DomainProviderError(
          "storage_error",
          "the Memory write may have happened but its outcome could not be persisted; retry the same approval to reconcile",
          {
            retryable: true,
            details: {
              applicationStatus: prior === "failed" ? "failed" : "unknown",
              memoryProviderId: intent.providerId,
            },
          },
        );
      }
      throw persistError;
    }
  }

  async function persistBlockedOutcome(
    record: LearningRecord,
    revision: LearningRecordRevision,
    intent: LearningMemoryWriteIntent,
    diagnostic: string,
  ): Promise<LearningReviewResult> {
    // A prior failed/no-effect outcome is preserved as failed: a provider or
    // permission change is a blocked retry, not an uncertain earlier write.
    const application: LearningApplication =
      revision.application.status === "failed"
        ? {
            status: "failed",
            intent,
            errorCode: "provider_blocked",
            message: diagnostic,
            retryable: true,
            noEffectProven: true,
          }
        : {
            status: "unknown",
            intent,
            diagnostic,
          };
    const blockedAt = clock();
    const updated = await persist((working) => {
      const stored = latestInWorking(
        working,
        record.id,
        "learning record disappeared while recording a block",
      );
      const reconciled = appendRevision(
        stored,
        stored.currentRevisionId,
        revision.proposal,
        revision.review,
        application,
        blockedAt,
      );
      working.put({ type: "learning-record", value: reconciled });
      return reconciled;
    });
    return {
      recordRef: recordRef(providerId, updated),
      record: updated,
      reviewStatus: "accepted",
      applicationStatus: application.status,
      diagnostics: [diagnostic],
    };
  }

  async function applyMemory(
    record: LearningRecord,
    revision: LearningRecordRevision,
    intent: LearningMemoryWriteIntent,
    signal: AbortSignal | undefined,
    resumed: boolean,
  ): Promise<LearningReviewResult> {
    if (memory === undefined) {
      return persistBlockedOutcome(
        record,
        revision,
        intent,
        "blocked: no Memory provider is configured for this composition",
      );
    }
    if (memory.identity.providerId !== intent.providerId) {
      return persistBlockedOutcome(
        record,
        revision,
        intent,
        `blocked: the approved Memory provider ${intent.providerId} is no longer the configured provider ${memory.identity.providerId}`,
      );
    }
    assertNotCancelled(signal);
    let result: Awaited<ReturnType<MemoryProvider["store"]>>;
    try {
      result = await memory.store(intent.payload, {
        scope,
        ...(actorId === undefined ? {} : { actorId }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      return classifyMemoryFailure(
        record,
        revision,
        intent,
        error,
        resumed,
      );
    }
    const appliedAt = clock();
    const targetRef: ResourceRef = {
      providerId: result.ref.providerId,
      resourceType: result.ref.resourceType,
      resourceId: result.ref.resourceId,
      ...(result.ref.revision === undefined
        ? {}
        : { revision: result.ref.revision }),
      ...(result.ref.contentHash === undefined
        ? {}
        : { contentHash: result.ref.contentHash }),
    };
    const application: LearningApplication = {
      status: "applied",
      intent,
      targetRef,
      appliedAt,
    };
    const updated = await persist((working) => {
      const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared while saving its receipt",
        );
      const reconciled = appendRevision(
        stored,
        stored.currentRevisionId,
        revision.proposal,
        revision.review,
        application,
        appliedAt,
      );
      working.put({ type: "learning-record", value: reconciled });
      return reconciled;
    }).catch((error: unknown) => {
      throw new DomainProviderError(
        "storage_error",
        "the Memory write succeeded but its applied receipt could not be saved; retry the same approval to reconcile",
        {
          retryable: true,
          cause: error,
          details: {
            applicationStatus: "unknown",
            memoryRef: targetRef,
          },
        },
      );
    });
    return {
      recordRef: recordRef(providerId, updated),
      record: updated,
      reviewStatus: "accepted",
      applicationStatus: "applied",
      targetRef,
      diagnostics: result.deduplicated === true
        ? ["Memory provider recognized an idempotent replay"]
        : [],
    };
  }

  async function applyDomain(
    record: LearningRecord,
    revision: LearningRecordRevision,
    intent: LearningWriteIntent,
  ): Promise<LearningReviewResult> {
    const target = revision.proposal.input.target;
    const appliedAt = clock();
    let updated: { record: LearningRecord; targetRef: ResourceRef };
    try {
      updated = await persist((working) => {
        const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared while applying its target",
        );
        let targetRef: ResourceRef;
        if (intent.kind === "stock-policy-revision") {
          if (target.kind !== "stock-policy-revision") {
            throw invalidTransition(
              "the frozen intent does not match the target",
            );
          }
          const found = working.get(
            {
              providerId,
              resourceType: "stock-policy",
              resourceId: intent.policyRef.resourceId,
              ...(intent.policyRef.revision === undefined
                ? {}
                : { revision: intent.policyRef.revision }),
            },
            "exact",
            scope,
          );
          if (found === undefined || found.asset.type !== "stock-policy") {
            throw notFound(
              `stock policy ${intent.policyRef.resourceId} is unavailable in this scope`,
            );
          }
          if (
            found.asset.value.currentRevisionId !==
            intent.expectedCurrentRevisionId
          ) {
            throw new DomainProviderError(
              "stale_reference",
              `stock policy target revision changed to ${found.asset.value.currentRevisionId}`,
            );
          }
          const revised = reviseStockPolicy(
            found.asset.value,
            intent.revision,
            {
              expectedCurrentRevisionId: intent.expectedCurrentRevisionId,
            },
          );
          targetRef = working.put({ type: "stock-policy", value: revised });
        } else if (intent.kind === "behavioral-trait-revision") {
          if (target.kind !== "behavioral-trait-revision") {
            throw invalidTransition(
              "the frozen intent does not match the target",
            );
          }
          const found = working.get(
            {
              providerId,
              resourceType: "behavioral-trait",
              resourceId: intent.traitRef.resourceId,
              ...(intent.traitRef.revision === undefined
                ? {}
                : { revision: intent.traitRef.revision }),
            },
            "exact",
            scope,
          );
          if (found === undefined || found.asset.type !== "behavioral-trait") {
            throw notFound(
              `behavioral trait ${intent.traitRef.resourceId} is unavailable in this scope`,
            );
          }
          if (
            found.asset.value.currentRevisionId !==
            intent.expectedCurrentRevisionId
          ) {
            throw new DomainProviderError(
              "stale_reference",
              `behavioral trait target revision changed to ${found.asset.value.currentRevisionId}`,
            );
          }
          const revised = reviseBehavioralTrait(
            found.asset.value,
            intent.revision,
            {
              expectedCurrentRevisionId: intent.expectedCurrentRevisionId,
            },
          );
          targetRef = working.put({
            type: "behavioral-trait",
            value: revised,
          });
        } else {
          throw unsupported("the frozen intent is not a domain revision");
        }
        const application: LearningApplication = {
          status: "applied",
          intent,
          targetRef,
          appliedAt,
        };
        const reconciled = appendRevision(
          stored,
          stored.currentRevisionId,
          revision.proposal,
          revision.review,
          application,
          appliedAt,
        );
        working.put({ type: "learning-record", value: reconciled });
        return { record: reconciled, targetRef };
      });
    } catch (error) {
      const definite =
        isDomainProviderError(error) &&
        (error.code === "stale_reference" ||
          error.code === "not_found" ||
          error.code === "invalid_input" ||
          error.code === "unsupported_operation");
      if (!definite) {
        throw error;
      }
      const failureAt = clock();
      const application: LearningApplication = {
        status: "failed",
        intent,
        errorCode: (error as DomainProviderError).code,
        message: (error as DomainProviderError).message,
        retryable: false,
        noEffectProven: true,
      };
      const failed = await persist((working) => {
        const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared while saving its failure",
        );
        const reconciled = appendRevision(
          stored,
          stored.currentRevisionId,
          revision.proposal,
          revision.review,
          application,
          failureAt,
        );
        working.put({ type: "learning-record", value: reconciled });
        return reconciled;
      });
      return {
        recordRef: recordRef(providerId, failed),
        record: failed,
        reviewStatus: "accepted",
        applicationStatus: "failed",
        diagnostics: [
          `target revision was not applied: ${
            (error as DomainProviderError).message
          }`,
        ],
      };
    }
    return {
      recordRef: recordRef(providerId, updated.record),
      record: updated.record,
      reviewStatus: "accepted",
      applicationStatus: "applied",
      targetRef: updated.targetRef,
      diagnostics: [],
    };
  }

  async function reviewAccepted(
    entry: LearningAssetEntry,
    latest: LearningAssetEntry,
    request: LearningReviewRequest,
    record: LearningRecord,
    signal: AbortSignal | undefined,
  ): Promise<LearningReviewResult> {
    const latestRecordValue = latest.asset.value;
    const current = currentRevision(latestRecordValue);
    if (current.review.status === "rejected") {
      throw invalidTransition("a rejected candidate cannot be accepted");
    }
    if (
      current.review.status === "pending" ||
      current.review.status === "deferred"
    ) {
      if (entry.ref.revision !== latest.ref.revision) {
        throw invalidTransition(
          "accept must name the current pending candidate revision",
        );
      }
      const issues = approvalIssues(
        current.proposal,
        latestRecordValue.ownerScope,
        memory !== undefined,
      );
      if (issues.length > 0) {
        throw new DomainProviderError(
          "invalid_input",
          `candidate cannot be approved: ${issues.join("; ")}`,
          { details: { issues } },
        );
      }
      if (
        current.proposal.input.target.kind !== "memory-write" &&
        request.expectedCurrentRevisionId !== undefined &&
        current.proposal.input.target.expectedCurrentRevisionId !==
          request.expectedCurrentRevisionId
      ) {
        throw new DomainProviderError(
          "stale_reference",
          "expectedCurrentRevisionId does not match the approved target",
        );
      }
      const decidedAt = clock();
      const review = decisionReview(
        "accepted",
        decidedAt,
        actorId,
        request.reason,
        current,
      );
      let intent: LearningWriteIntent;
      if (current.proposal.input.target.kind === "memory-write") {
        if (memory === undefined) {
          throw unsupported(
            "no Memory provider is configured for this composition",
          );
        }
        intent = memoryIntent(
          memory.identity.providerId,
          latestRecordValue,
          current,
          latestRecordValue.ownerScope,
          actorId,
          decidedAt,
        );
      } else {
        intent = domainIntent(latestRecordValue, current);
      }
      const accepted = appendRevision(
        latestRecordValue,
        latestRecordValue.currentRevisionId,
        current.proposal,
        review,
        { status: "applying", intent },
        decidedAt,
      );
      const persisted = await persist((working) => {
        const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared during review",
        );
        if (stored.currentRevisionId !== latestRecordValue.currentRevisionId) {
          throw conflict(
            `learning record ${record.id} changed during review`,
          );
        }
        working.put({ type: "learning-record", value: accepted });
        return accepted;
      }, signal);
      if (intent.kind === "memory-write") {
        return applyMemory(persisted, currentRevision(persisted), intent, signal, false);
      }
      return applyDomain(persisted, currentRevision(persisted), intent);
    }

    // Already accepted: retry/reconcile the frozen approval only.
    const intent = applicationIntent(current.application);
    if (intent === undefined) {
      throw invalidTransition(
        "accepted learning record has no frozen application intent",
      );
    }
    if (
      intent.approvedProposalDigest !== request.expectedProposalHash ||
      intent.approvedRecordId !== latestRecordValue.id
    ) {
      throw new DomainProviderError(
        "invalid_input",
        "the retry does not match the frozen approval",
      );
    }
    if (current.application.status === "applied") {
      return {
        recordRef: recordRef(providerId, latestRecordValue),
        record: latestRecordValue,
        reviewStatus: "accepted",
        applicationStatus: "applied",
        targetRef: current.application.targetRef,
        diagnostics: ["the approved target was already applied"],
      };
    }
    if (intent.kind === "memory-write") {
      return applyMemory(latestRecordValue, current, intent, signal, true);
    }
    return applyDomain(latestRecordValue, current, intent);
  }

  return {
    store,
    scope,

    propose(
      input: ProposeLearningInput,
      operation?: LearningOperationOptions,
    ): Promise<LearningProposalResult> {
      return exclusive(async () => {
        assertNotCancelled(operation?.signal);
        await syncFromStorage(operation?.signal);
        const body = parseLearningProposalInput(input.input, "proposal");
        const evidence = input.evidence.map((entry, index) =>
          parseLearningEvidenceDescriptor(entry, `evidence[${index}]`),
        );
        const counterEvidence = input.counterEvidence.map((entry, index) =>
          parseLearningEvidenceDescriptor(
            entry,
            `counterEvidence[${index}]`,
          ),
        );
        const anchors = new Set<string>();
        for (const entry of [...evidence, ...counterEvidence]) {
          const key = evidenceAnchorKey(entry.ref);
          if (anchors.has(key)) {
            throw new DomainProviderError(
              "invalid_input",
              "the same exact evidence anchor cannot be counted twice",
            );
          }
          anchors.add(key);
        }
        const recordedAt = clock();
        const revisionId = "p1";
        const digest = computeProposalDigest({
          input: body,
          evidence,
          counterEvidence,
          recordedAt,
        });
        const proposal: LearningProposal = {
          revisionId,
          revision: 1,
          input: body,
          evidence,
          counterEvidence,
          recordedAt,
          digest,
        };
        const recordId = generateId("learning");
        const record = parseLearningRecord({
          id: recordId,
          ownerScope: scope,
          createdAt: recordedAt,
          revisions: [
            {
              id: "r1",
              revision: 1,
              createdAt: recordedAt,
              proposal,
              review: { status: "pending" },
              application: { status: "not_applied" },
            },
          ],
          currentRevisionId: "r1",
        });
        const persisted = await persist((working) => {
          working.put({ type: "learning-record", value: record });
          return record;
        }, operation?.signal);
        const issues = approvalIssues(
          persisted.revisions[0]!.proposal,
          persisted.ownerScope,
          memory !== undefined,
        );
        const ref = recordRef(providerId, persisted);
        const exact = store.get(ref, "exact", scope);
        return {
          recordRef:
            exact === undefined ? ref : exact.ref,
          record: persisted,
          proposalDigest: digest,
          approvable: issues.length === 0,
          diagnostics: issues,
        };
      });
    },

    review(
      input: unknown,
      operation?: LearningOperationOptions,
    ): Promise<LearningReviewResult> {
      return exclusive(async () => {
        assertNotCancelled(operation?.signal);
        await syncFromStorage(operation?.signal);
        const request = parseLearningReviewRequest(input);
        const entry = requireRecord(request.ref);
        const record = entry.asset.value;
        if (record.id !== request.ref.resourceId) {
          throw notFound("learning record identity changed during review");
        }
        const latest = latestRecord(record.id);
        const latestValue = latest.asset.value;
        const current = currentRevision(latestValue);
        if (
          current.proposal.digest !== request.expectedProposalHash ||
          record.revisions[0]!.proposal.digest !==
            request.expectedProposalHash
        ) {
          throw new DomainProviderError(
            "stale_reference",
            "expectedProposalHash does not match the reviewed candidate",
          );
        }
        if (request.action === "accept") {
          return reviewAccepted(entry, latest, request, record, operation?.signal);
        }
        if (
          current.review.status !== "pending" &&
          current.review.status !== "deferred"
        ) {
          throw invalidTransition(
            `cannot ${request.action} a candidate whose review is ${current.review.status}`,
          );
        }
        if (current.application.status !== "not_applied") {
          throw invalidTransition(
            "cannot reject or defer a candidate with a persisted application intent",
          );
        }
        if (entry.ref.revision !== latest.ref.revision) {
          throw invalidTransition(
            `${request.action} must name the current pending candidate revision`,
          );
        }
        const decidedAt = clock();
        const status: LearningReviewStatus =
          request.action === "reject" ? "rejected" : "deferred";
        const next = appendRevision(
          latestValue,
          latestValue.currentRevisionId,
          current.proposal,
          decisionReview(status, decidedAt, actorId, request.reason, current),
          { status: "not_applied" },
          decidedAt,
        );
        const updated = await persist((working) => {
          const stored = latestInWorking(
          working,
          record.id,
          "learning record disappeared during review",
        );
          if (stored.currentRevisionId !== latestValue.currentRevisionId) {
            throw conflict(`learning record ${record.id} changed during review`);
          }
          working.put({ type: "learning-record", value: next });
          return next;
        }, operation?.signal);
        return {
          recordRef: recordRef(providerId, updated),
          record: updated,
          reviewStatus: status,
          applicationStatus: "not_applied",
          diagnostics: [],
        };
      });
    },
  };
}
