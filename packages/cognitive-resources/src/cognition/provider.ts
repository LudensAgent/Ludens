/**
 * Read-only L5.5 cognitive asset provider.
 *
 * The provider projects an asset store into bounded summaries and resolves one
 * exact or explicitly latest asset on request. It never creates, revises,
 * schedules or executes work; creation belongs to the cognitive modules and
 * `revise*` helpers. Composition supplies the trusted `ResourceScope`; a query
 * cannot widen it.
 *
 * This seam is consumed by the Core P3/P7 adapters and can be tested without
 * Core, L4, L6 or a game backend.
 */

import {
  DomainProviderError,
} from "@ludensagent/cognitive-resources/contracts/errors";
import {
  CONTRACT_VERSION,
  type DomainCallContext,
  type ResourceDiagnostics,
  type ResourceRef,
} from "@ludensagent/cognitive-resources/contracts";
import { parseResourceRef } from "@ludensagent/cognitive-resources/contracts/validation";
import {
  COGNITIVE_ASSET_TYPES,
  type CognitiveAsset,
  type CognitiveAssetStore,
  type CognitiveAssetSummary,
  type CognitiveAssetType,
} from "@ludensagent/cognitive-resources/cognition/store";
import {
  assertKnownKeys,
  readBoundedArray,
  readNonNegativeInteger,
  readOneOf,
  readOptionalString,
  readRecord,
  invalid,
} from "@ludensagent/cognitive-resources/cognition/validation-support";

const DEFAULT_MAX_ITEMS = 12;
const MAX_QUERY_TEXT_CHARS = 2_000;
const MAX_CURSOR_CHARS = 1_024;

export const COGNITIVE_QUERY_REQUEST_KEYS = [
  "text",
  "types",
  "limit",
  "cursor",
] as const;

export interface CognitiveAssetQueryRequest {
  readonly text?: string;
  readonly types?: readonly CognitiveAssetType[];
  readonly limit?: number;
  readonly cursor?: string;
}

export interface CognitiveAssetQueryResult {
  readonly summaries: readonly CognitiveAssetSummary[];
  readonly diagnostics: ResourceDiagnostics;
}

export const COGNITIVE_READ_REQUEST_KEYS = ["ref", "mode"] as const;

export interface CognitiveAssetReadRequest {
  readonly ref: ResourceRef;
  readonly mode: "exact" | "latest";
}

export type CognitiveAssetReadResult =
  | { readonly asset: CognitiveAsset; readonly ref: ResourceRef }
  | { readonly asset: null };

export interface CognitiveAssetProviderIdentity {
  readonly providerId: string;
  readonly implementationVersion: string;
  readonly contractVersion: string;
}

export interface CognitiveAssetProvider {
  readonly identity: CognitiveAssetProviderIdentity;
  query(
    request: CognitiveAssetQueryRequest,
    call: DomainCallContext,
  ): Promise<CognitiveAssetQueryResult>;
  read(
    request: CognitiveAssetReadRequest,
    call: DomainCallContext,
  ): Promise<CognitiveAssetReadResult>;
}

export interface CognitiveAssetProviderOptions {
  readonly store: CognitiveAssetStore;
  readonly implementationVersion?: string;
  readonly maxItems?: number;
}

function parseQueryRequest(
  value: unknown,
  maxItems: number,
): CognitiveAssetQueryRequest {
  const object = readRecord(value, "query");
  assertKnownKeys(object, COGNITIVE_QUERY_REQUEST_KEYS, "query");
  const text = readOptionalString(
    object,
    "text",
    "query",
    MAX_QUERY_TEXT_CHARS,
  );
  const types =
    object.types === undefined
      ? undefined
      : readBoundedArray(
          object.types,
          "query.types",
          COGNITIVE_ASSET_TYPES.length,
        ).map((entry, index) =>
          readOneOf(
            entry,
            COGNITIVE_ASSET_TYPES,
            `query.types[${index}]`,
          ),
        );
  if (types !== undefined && types.length === 0) {
    throw invalid("query.types", "must contain at least one asset type");
  }
  if (types !== undefined && new Set(types).size !== types.length) {
    throw invalid("query.types", "must not contain duplicate asset types");
  }
  const limit =
    object.limit === undefined
      ? undefined
      : readNonNegativeInteger(object.limit, "query.limit");
  if (limit !== undefined && limit < 1) {
    throw invalid("query.limit", "must be at least 1");
  }
  const cursor = readOptionalString(
    object,
    "cursor",
    "query",
    MAX_CURSOR_CHARS,
  );
  return {
    ...(text === undefined ? {} : { text }),
    ...(types === undefined ? {} : { types }),
    ...(limit === undefined ? {} : { limit: Math.min(limit, maxItems) }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

function parseReadRequest(
  value: unknown,
  identity: CognitiveAssetProviderIdentity,
): CognitiveAssetReadRequest {
  const object = readRecord(value, "read");
  assertKnownKeys(object, COGNITIVE_READ_REQUEST_KEYS, "read");
  const ref = parseResourceRef(object.ref, "read.ref");
  if (ref.providerId !== identity.providerId) {
    throw new DomainProviderError(
      "permission_denied",
      "read.ref.providerId is not owned by this provider",
      { details: { field: "read.ref.providerId" } },
    );
  }
  if (
    !COGNITIVE_ASSET_TYPES.includes(ref.resourceType as CognitiveAssetType)
  ) {
    throw invalid("read.ref.resourceType", "is not a cognitive asset type");
  }
  const mode = readOneOf(
    object.mode,
    ["exact", "latest"] as const,
    "read.mode",
  );
  if (mode === "exact" && ref.revision === undefined) {
    throw invalid(
      "read.ref.revision",
      "is required for an exact cognitive asset read",
    );
  }
  return { ref, mode };
}

function cancelled(providerId: string): DomainProviderError {
  return new DomainProviderError(
    "cancelled",
    `provider ${providerId} call was cancelled`,
    { details: { providerId } },
  );
}

function wasCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createCognitiveAssetProvider(
  options: CognitiveAssetProviderOptions,
): CognitiveAssetProvider {
  const store = options.store;
  const providerId = store.providerId;
  const identity: CognitiveAssetProviderIdentity = {
    providerId,
    implementationVersion: options.implementationVersion ?? "1.0.0",
    contractVersion: CONTRACT_VERSION,
  };
  const maxItems = options.maxItems ?? DEFAULT_MAX_ITEMS;
  if (!Number.isInteger(maxItems) || maxItems < 1) {
    throw invalid("maxItems", "must be a positive integer");
  }

  return {
    identity,

    async query(
      request: CognitiveAssetQueryRequest,
      call: DomainCallContext,
    ): Promise<CognitiveAssetQueryResult> {
      if (wasCancelled(call.signal)) {
        throw cancelled(identity.providerId);
      }
      const parsed = parseQueryRequest(request, maxItems);
      const page = store.query({
        ...(parsed.text === undefined ? {} : { text: parsed.text }),
        ...(parsed.types === undefined ? {} : { types: parsed.types }),
        scope: call.scope,
        ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
        ...(parsed.cursor === undefined ? {} : { cursor: parsed.cursor }),
      });
      return {
        summaries: page.items,
        diagnostics: {
          completeness: page.truncated ? "partial" : "complete",
          failedProviderIds: [],
          notQueriedProviderIds: [],
          truncated: page.truncated,
          issues: [],
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
        },
      };
    },

    async read(
      request: CognitiveAssetReadRequest,
      call: DomainCallContext,
    ): Promise<CognitiveAssetReadResult> {
      if (wasCancelled(call.signal)) {
        throw cancelled(identity.providerId);
      }
      const parsed = parseReadRequest(request, identity);
      const entry = store.get(parsed.ref, parsed.mode, call.scope);
      if (entry === undefined) {
        return { asset: null };
      }
      return {
        asset: entry.asset,
        ref: entry.ref,
      };
    },
  };
}
