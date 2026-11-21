/**
 * P7 `worldState` resource provider over an authorized L5.3 World Model.
 *
 * It reuses the existing ResourceService path: bounded entries, exact refs,
 * provider diagnostics and cursors. The composition binds the world and fact
 * scope; the model only supplies a lexical query, limit and cursor. It never
 * registers a second P3 source, ingests observations, or starts an action.
 */

import type {
  OfflineSinceResolver,
  ResourceCallContext,
  ResourceQueryResult,
  ResourceSearchRequest,
  WorldModelProvider as CoreWorldStateProvider,
} from "@ludens/core/extensions/types.ts";
import {
  assertProviderResourceRef,
  mapDomainProviderError,
  worldFactScopeForAdapter,
  worldStateEntryFromDomain,
  worldStateWithOfflineFreshness,
} from "@ludens/core/extensions/cognitive-resource-mapping.ts";
import type { ResourceScope } from "@ludens/cognitive-resources/contracts";
import type {
  WorldIdentity,
  WorldModelCallContext,
  WorldModelProvider as DomainWorldModelProvider,
  WorldStateQuery,
  WorldStateQueryResult,
} from "@ludens/cognitive-resources/world";

export interface WorldStateResourceProviderOptions {
  /** Already-selected, authorized L5.3 provider. */
  readonly provider: DomainWorldModelProvider;

  /** Trusted world instance; never derived from a model/tool payload. */
  readonly world: WorldIdentity;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly clock?: () => number;

  /**
   * Start of the most recent offline interval, resolved per read. A `known`
   * fact verified before that instant is projected as stale because it could
   * not be observed during the gap. Absent means no offline fact is known.
   */
  readonly offlineSince?: OfflineSinceResolver;
}

export function createWorldStateResourceProvider(
  options: WorldStateResourceProviderOptions,
): CoreWorldStateProvider {
  const factScope = worldFactScopeForAdapter(options.scope, options.world);
  const clock = options.clock ?? Date.now;

  return {
    id: options.provider.identity.providerId,
    kind: "worldState",
    scope: "general",
    version: options.provider.identity.implementationVersion,

    async getCurrentState(
      request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      const text = request.query.trim();
      const input: WorldStateQuery = {
        world: options.world,
        ...(text.length === 0 ? {} : { text }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      };
      const context: WorldModelCallContext = {
        scope: factScope,
        ...(options.actorId === undefined
          ? {}
          : { actorId: options.actorId }),
        signal: call.signal,
      };
      let result: WorldStateQueryResult;
      let diagnostics: WorldStateQueryResult["diagnostics"];
      let offlineSince: number | undefined;
      try {
        result = await options.provider.getCurrent(input, context);
        diagnostics = result.diagnostics;
        offlineSince =
          options.offlineSince === undefined
            ? undefined
            : await options.offlineSince();
        if (
          result.items.length === 0 &&
          text.length > 0 &&
          request.cursor === undefined &&
          result.nextCursor === undefined &&
          diagnostics.nextCursor === undefined
        ) {
          // Distinguish "the lexical filter matched nothing" from "the world
          // has no facts". The probe is bounded and returns no content; it is
          // skipped for continuation pages, where an empty page is not a
          // query mismatch.
          // A diagnostic probe must not turn a successful empty query into a
          // provider failure; the primary result remains authoritative.
          const probe = await options.provider
            .getCurrent({ world: options.world, limit: 1 }, context)
            .catch(() => null);
          if (probe !== null && probe.items.length > 0) {
            diagnostics = {
              ...diagnostics,
              issues: [
                ...diagnostics.issues,
                {
                  providerId: options.provider.identity.providerId,
                  code: "query_no_match",
                  retryable: false,
                  message:
                    "the query text matched no world-state fact; unfiltered current facts exist",
                },
              ],
            };
          }
        }
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      const createdAt = clock();
      const nextCursor = result.nextCursor ?? diagnostics.nextCursor;
      return {
        entries: result.items.map((item) => {
          assertProviderResourceRef(
            item.ref,
            options.provider.identity.providerId,
          );
          return worldStateEntryFromDomain(
            worldStateWithOfflineFreshness(item, offlineSince),
            createdAt,
          );
        }),
        references: [],
        completeness: diagnostics.completeness,
        issues: diagnostics.issues.map((issue) => ({
          providerId: issue.providerId,
          code: issue.code,
          retryable: issue.retryable,
          message: issue.message,
        })),
        truncated: diagnostics.truncated,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
  };
}
