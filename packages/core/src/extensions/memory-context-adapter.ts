/**
 * P3 MemoryPort adapter over an authorized L5 MemoryProvider.
 *
 * The composition supplies the trusted scope and actor. This adapter forwards
 * query/limit/signal only, projects bounded summaries into ContextEntry, and
 * does not choose retrieval plans, write memory, consolidate, or select Active
 * Context.
 */

import type {
  ContextPortResult,
  ContextPortSearchRequest,
  MemoryPort,
} from "@ludens/core/context/types.ts";
import { ExtensionError } from "@ludens/core/extensions/errors.ts";
import {
  assertProviderResourceRef,
  contextResultFromDomain,
  mapDomainProviderError,
  memoryEntryFromDomain,
} from "@ludens/core/extensions/cognitive-resource-mapping.ts";
import type {
  ResourceRef,
  ResourceScope,
} from "@ludens/cognitive-resources/contracts";
import type {
  MemoryCallContext,
  MemoryExactRef,
  MemoryProvider,
  MemoryQueryResult,
} from "@ludens/cognitive-resources/memory";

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

export interface MemoryContextAdapterOptions {
  /** Already-selected, authorized provider. The adapter never registers one. */
  readonly provider: MemoryProvider;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
}

export function createMemoryContextPort(
  options: MemoryContextAdapterOptions,
): MemoryPort {
  const { provider, scope, actorId } = options;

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
        return memoryEntryFromDomain({ ...item, ref });
      });
      return contextResultFromDomain({
        entries,
        references: [],
        diagnostics: result.diagnostics,
      });
    },
  };
}
