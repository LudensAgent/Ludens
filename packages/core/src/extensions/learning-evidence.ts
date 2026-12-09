/**
 * Trusted, read-only learning evidence bridge.
 *
 * The bridge maps exact resource refs to L5.6 evidence descriptors. It does not
 * scan stores: composition supplies one reader per source kind, and each
 * reader owns the provider's authorization check. A missing reader produces
 * `unavailable`, never a fabricated `resolved` descriptor.
 *
 * Execution reports and world observations have no generic exact-read shape in
 * this package, so the consuming composition supplies their readers. The two
 * adapters here cover the already-generic Memory and cognitive-asset paths.
 */

import {
  isDomainProviderError,
  parseResourceRef,
  type ResourceRef,
  type ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import {
  LEARNING_SOURCE_KINDS,
  type LearningClaimOrigin,
  type LearningEvidenceCompleteness,
  type LearningEvidenceDescriptor,
  type LearningEvidenceResolution,
  type LearningSourceKind,
} from "@ludensagent/cognitive-resources/cognition/learning";
import type { MemoryExactRef, MemoryProvider } from "@ludensagent/cognitive-resources/memory";
import type {
  CognitiveAsset,
  CognitiveAssetProvider,
} from "@ludensagent/cognitive-resources/cognition";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";

export interface LearningEvidenceReaderResult {
  /** Exact ref actually read. Identity must match the requested ref. */
  readonly ref: ResourceRef;
  readonly recordedAt: number;
  readonly occurredAt?: number;
  readonly claimOrigin: LearningClaimOrigin;
  readonly completeness: LearningEvidenceCompleteness;
  readonly resolution: Exclude<LearningEvidenceResolution, "unavailable">;
}

export interface LearningEvidenceReader {
  readonly sourceKind: LearningSourceKind;
  /** Provider ids this reader is authorized to resolve. */
  readonly providerIds: readonly string[];
  read(
    ref: ResourceRef,
    context: { readonly scope: ResourceScope; readonly signal?: AbortSignal },
  ): Promise<LearningEvidenceReaderResult | null>;
}

export interface LearningEvidenceBridgeOptions {
  readonly readers: readonly LearningEvidenceReader[];
  readonly scope: ResourceScope;
  readonly clock?: () => number;
}

export interface ResolveLearningEvidenceRequest {
  readonly ref: ResourceRef;
  readonly sourceKind: LearningSourceKind;
  readonly relation: LearningEvidenceDescriptor["relation"];
  readonly signal?: AbortSignal;
}

export interface LearningEvidenceBridge {
  readonly scope: ResourceScope;
  resolve(
    request: ResolveLearningEvidenceRequest,
  ): Promise<LearningEvidenceDescriptor>;
}

function hasAnchor(ref: ResourceRef): boolean {
  return ref.revision !== undefined || ref.contentHash !== undefined;
}

function sameIdentity(left: ResourceRef, right: ResourceRef): boolean {
  return (
    left.providerId === right.providerId &&
    left.resourceType === right.resourceType &&
    left.resourceId === right.resourceId
  );
}

function sameAnchor(left: ResourceRef, right: ResourceRef): boolean {
  return (
    (left.revision === undefined || left.revision === right.revision) &&
    (left.contentHash === undefined || left.contentHash === right.contentHash)
  );
}

function unavailable(
  ref: ResourceRef,
  sourceKind: LearningSourceKind,
  relation: LearningEvidenceDescriptor["relation"],
  recordedAt: number,
): LearningEvidenceDescriptor {
  return {
    sourceKind,
    ref,
    relation,
    recordedAt,
    resolution: "unavailable",
    claimOrigin: "unknown",
    completeness: "unknown",
  };
}

export function createLearningEvidenceBridge(
  options: LearningEvidenceBridgeOptions,
): LearningEvidenceBridge {
  const clock = options.clock ?? Date.now;
  for (const reader of options.readers) {
    if (!LEARNING_SOURCE_KINDS.includes(reader.sourceKind)) {
      throw new ExtensionError(
        "invalid_input",
        `learning evidence reader has an unsupported source kind: ${String(reader.sourceKind)}`,
      );
    }
  }

  return {
    scope: options.scope,

    async resolve(
      request: ResolveLearningEvidenceRequest,
    ): Promise<LearningEvidenceDescriptor> {
      const ref = parseResourceRef(request.ref, "evidence.ref");
      if (!LEARNING_SOURCE_KINDS.includes(request.sourceKind)) {
        throw new ExtensionError(
          "invalid_input",
          `unsupported learning evidence source kind: ${String(request.sourceKind)}`,
          { details: { field: "sourceKind" } },
        );
      }
      if (request.signal?.aborted === true) {
        throw new ExtensionError("cancelled", "evidence resolution was cancelled");
      }
      const reader = options.readers.find(
        (candidate) =>
          candidate.sourceKind === request.sourceKind &&
          candidate.providerIds.includes(ref.providerId),
      );
      if (reader === undefined) {
        return unavailable(
          ref,
          request.sourceKind,
          request.relation,
          clock(),
        );
      }
      let result: LearningEvidenceReaderResult | null;
      try {
        result = await reader.read(ref, {
          scope: options.scope,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      } catch (error) {
        if (isDomainProviderError(error) && error.code === "cancelled") {
          throw new ExtensionError(
            "cancelled",
            "evidence resolution was cancelled",
          );
        }
        if (isDomainProviderError(error) && error.code === "stale_reference") {
          return {
            sourceKind: request.sourceKind,
            ref,
            relation: request.relation,
            recordedAt: clock(),
            resolution: "stale",
            claimOrigin: "unknown",
            completeness: "unknown",
          };
        }
        return unavailable(
          ref,
          request.sourceKind,
          request.relation,
          clock(),
        );
      }
      if (result === null) {
        return unavailable(
          ref,
          request.sourceKind,
          request.relation,
          clock(),
        );
      }
      if (!sameIdentity(result.ref, ref)) {
        throw new ExtensionError(
          "provider_invalid_result",
          "evidence reader returned a different resource identity",
          { details: { field: "evidence.ref" } },
        );
      }
      if (
        hasAnchor(ref) &&
        (!sameAnchor(ref, result.ref) || !hasAnchor(result.ref))
      ) {
        return {
          sourceKind: request.sourceKind,
          ref,
          relation: request.relation,
          recordedAt: clock(),
          resolution: "stale",
          claimOrigin: "unknown",
          completeness: "unknown",
        };
      }
      if (request.sourceKind === "observation") {
        if (result.claimOrigin !== "observed") {
          throw new ExtensionError(
            "provider_invalid_result",
            "an observation reader must report claimOrigin observed",
          );
        }
      } else if (result.claimOrigin === "observed") {
        throw new ExtensionError(
          "provider_invalid_result",
          "only an observation source may report claimOrigin observed",
        );
      }
      const resolution =
        !hasAnchor(result.ref) && result.resolution === "resolved"
          ? "partial"
          : result.resolution;
      return {
        sourceKind: request.sourceKind,
        ref: {
          ...ref,
          ...(result.ref.revision === undefined
            ? {}
            : { revision: result.ref.revision }),
          ...(result.ref.contentHash === undefined
            ? {}
            : { contentHash: result.ref.contentHash }),
        },
        relation: request.relation,
        ...(result.occurredAt === undefined
          ? {}
          : { occurredAt: result.occurredAt }),
        recordedAt: result.recordedAt,
        resolution,
        claimOrigin: result.claimOrigin,
        completeness: result.completeness,
      };
    },
  };
}

/**
 * Exact Memory evidence reader. A missing record is `not_found`, a changed
 * anchor is `stale`; neither is silently retargeted to the latest record.
 */
function memoryClaimOrigin(
  claim: string,
  provenanceKind: string,
): LearningClaimOrigin {
  if (
    claim === "hypothesis" ||
    claim === "interpretation" ||
    provenanceKind === "model_inference"
  ) {
    return "inferred";
  }
  // A stored Memory record is a past assertion, not a direct observation made
  // by this reader. "reported" keeps that distinction intact.
  return "reported";
}

function cognitiveClaimOrigin(assetType: string): LearningClaimOrigin {
  return assetType === "assessment" || assetType === "learning-record"
    ? "inferred"
    : "reported";
}

function cognitiveCompleteness(
  asset: CognitiveAsset,
): LearningEvidenceCompleteness {
  if (asset.type !== "assessment") {
    return "complete";
  }
  if (asset.value.status === "complete") {
    return "complete";
  }
  return asset.value.status === "unknown" ? "unknown" : "partial";
}

function cognitiveRecordedAt(
  asset: CognitiveAsset,
  fallback: number,
): number {
  if (asset.type === "assessment") {
    return asset.value.createdAt;
  }
  if (asset.type === "project") {
    return asset.value.updatedAt;
  }
  // Other assets expose no single generic record timestamp; the descriptor
  // formation time is used instead of inventing a source time.
  return fallback;
}

export function createMemoryLearningEvidenceReader(
  provider: MemoryProvider,
): LearningEvidenceReader {
  return {
    sourceKind: "memory",
    providerIds: [provider.identity.providerId],
    async read(ref, context) {
      if (ref.revision === undefined && ref.contentHash === undefined) {
        return null;
      }
      const result = await provider.read(
        { ref: ref as MemoryExactRef },
        {
          scope: context.scope,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      );
      if (result === null) {
        return null;
      }
      return {
        ref: result.ref,
        recordedAt: result.record.recordedAt,
        occurredAt: result.record.occurredAt,
        claimOrigin: memoryClaimOrigin(
          result.record.claim,
          result.record.provenance.kind,
        ),
        completeness: "complete",
        resolution: "resolved",
      };
    },
  };
}

/** Exact cognitive-asset evidence reader over the frozen L5.5 provider. */
export function createCognitiveLearningEvidenceReader(
  provider: CognitiveAssetProvider,
  clock: () => number = Date.now,
): LearningEvidenceReader {
  return {
    sourceKind: "cognitive-asset",
    providerIds: [provider.identity.providerId],
    async read(ref, context) {
      if (ref.revision === undefined && ref.contentHash === undefined) {
        return null;
      }
      const result = await provider.read(
        { ref, mode: "exact" },
        {
          scope: context.scope,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      );
      if (result.asset === null) {
        return null;
      }
      const now = clock();
      return {
        ref: result.ref,
        recordedAt: cognitiveRecordedAt(result.asset, now),
        claimOrigin: cognitiveClaimOrigin(result.asset.type),
        completeness: cognitiveCompleteness(result.asset),
        resolution: "resolved",
      };
    },
  };
}
