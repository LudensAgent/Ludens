/**
 * P3 MemoryPort adapter over an authorized L5 MemoryProvider.
 *
 * The composition supplies the trusted scope and actor. This adapter forwards
 * query/limit/signal only, projects bounded summaries into ContextEntry, and
 * does not choose retrieval plans, write memory, consolidate, or select Active
 * Context.
 */

import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  MemoryPort,
} from "@ludensagent/core/context/types.ts";
import { ExtensionError } from "@ludensagent/core/extensions/errors.ts";
import {
  assertProviderResourceRef,
  contextResultFromDomain,
  mapDomainProviderError,
  memoryDocumentId,
  memoryEntryFromDomain,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ToolHandleStore } from "@ludensagent/core/extensions/tool-projection.ts";
import { decodeResourceIdentity } from "@ludensagent/core/extensions/validation.ts";
import type {
  ResourceRef,
  ResourceScope,
} from "@ludensagent/cognitive-resources/contracts";
import type {
  MemoryCallContext,
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
} from "@ludensagent/cognitive-resources/memory";

/**
 * A retrieval summary must carry an exact ref so the agent can read the same
 * record. An unanchored provider result is a provider failure, not a caller
 * input problem and not a discovery-only entry.
 */
function hasMemoryAnchor(
  ref: ResourceRef,
): ref is MemoryExactRef {
  return ref.revision !== undefined || ref.contentHash !== undefined;
}

function assertAnchoredMemoryRef(
  ref: unknown,
  providerId: string,
): MemoryExactRef {
  const parsed = assertProviderResourceRef(ref, providerId);
  if (!hasMemoryAnchor(parsed)) {
    throw new ExtensionError(
      "provider_invalid_result",
      "provider returned an unanchored memory reference",
    );
  }
  return parsed;
}

export interface MemoryContextHandleProjector {
  projectDocumentRef?(ref: Parameters<ToolHandleStore["projectDocumentRef"]>[0]): string | undefined;
}

export interface MemoryContextAdapterOptions {
  /** Already-selected, authorized provider. The adapter never registers one. */
  readonly provider: MemoryProvider;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  /**
   * Optional Session handle projector shared with `memory__record`/`memory__retire`.
   * When present, auto-recalled memory entries include their `doc_...` handle in
   * `references` so the agent can retire or supersede stale memories directly.
   */
  readonly handles?: MemoryContextHandleProjector;
}

function attachMemoryHandle(
  entry: ContextEntry,
  ref: MemoryExactRef,
  handles: MemoryContextHandleProjector | undefined,
): ContextEntry {
  const handle = handles?.projectDocumentRef?.({
    providerId: ref.providerId,
    documentId: memoryDocumentId(ref.resourceId),
    ...(ref.revision === undefined ? {} : { version: ref.revision }),
    ...(ref.contentHash === undefined ? {} : { contentHash: ref.contentHash }),
  });
  if (handle === undefined) {
    return entry;
  }
  const existing = entry.references ?? [];
  if (existing.includes(handle)) {
    return entry;
  }
  return {
    ...entry,
    references: [handle, ...existing],
  };
}

export function createMemoryContextPort(
  options: MemoryContextAdapterOptions,
): MemoryPort {
  const { provider, scope, actorId, handles } = options;

  return {
    async search(
      request: ContextPortSearchRequest,
    ): Promise<ContextPortResult> {
      const context: MemoryCallContext = {
        scope,
        ...(actorId === undefined ? {} : { actorId }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      };
      let result: MemoryQueryResult;
      try {
        result = await provider.retrieve(
          {
            query: request.query,
            scope,
            ...(request.limit === undefined ? {} : { limit: request.limit }),
          },
          context,
        );
      } catch (error) {
        throw mapDomainProviderError(
          error,
          provider.identity.providerId,
        );
      }
      const entries = result.items.map((item) => {
        const ref = assertAnchoredMemoryRef(
          item.ref,
          provider.identity.providerId,
        );
        return attachMemoryHandle(
          memoryEntryFromDomain({ ...item, ref }),
          ref,
          handles,
        );
      });
      return contextResultFromDomain({
        entries,
        references: [],
        diagnostics: result.diagnostics,
      });
    },

    async read(
      documentId: string,
      signal?: AbortSignal,
    ): Promise<ContextEntry | null> {
      const decoded = decodeResourceIdentity(documentId);
      if (
        decoded === null ||
        decoded.providerId !== provider.identity.providerId ||
        decoded.kind !== "document" ||
        (decoded.resourceType !== undefined &&
          decoded.resourceType !== "memory")
      ) {
        throw new ExtensionError(
          "invalid_input",
          "memory read requires an encoded memory document identity",
        );
      }
      if (decoded.version === undefined && decoded.contentHash === undefined) {
        throw new ExtensionError(
          "invalid_input",
          "exact memory read requires a version or contentHash anchor",
        );
      }
      const ref: MemoryExactRef = {
        providerId: decoded.providerId,
        resourceType: "memory",
        resourceId: decoded.key,
        ...(decoded.version === undefined ? {} : { revision: decoded.version }),
        ...(decoded.contentHash === undefined
          ? {}
          : { contentHash: decoded.contentHash }),
      } as MemoryExactRef;
      const context: MemoryCallContext = {
        scope,
        ...(actorId === undefined ? {} : { actorId }),
        ...(signal === undefined ? {} : { signal }),
      };
      let found: Awaited<ReturnType<MemoryProvider["read"]>>;
      try {
        found = await provider.read({ ref }, context);
      } catch (error) {
        throw mapDomainProviderError(error, provider.identity.providerId);
      }
      if (found === null) {
        return null;
      }
      const servedRef = assertAnchoredMemoryRef(
        found.ref,
        provider.identity.providerId,
      );
      return memoryEntryFromDomain({
        ...found.record,
        ref: servedRef,
        summary: found.record.content,
      });
    },
  };
}
