/**
 * P3 WorldStatePort adapter over an authorized L5.3 World Model provider.
 *
 * The composition binds the world identity, trusted fact scope and actor; the
 * model only supplies a bounded lexical query and limit. The adapter projects
 * short state summaries plus exact `ResourceRef`s, forwards diagnostics, and
 * never ingests observations, selects goals, or requests an action.
 */

import type {
  ContextPortResult,
  ContextPortSearchRequest,
  WorldStatePort,
} from "@ludensagent/core/context/types.ts";
import {
  assertProviderResourceRef,
  contextResultFromDomain,
  mapDomainProviderError,
  worldFactScopeForAdapter,
  worldStateEntryFromDomain,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type {
  WorldIdentity,
  WorldModelCallContext,
  WorldModelProvider,
  WorldStateQuery,
  WorldStateQueryResult,
} from "@ludensagent/cognitive-resources/world";

export interface WorldStateContextAdapterOptions {
  /** Already-selected, authorized provider. The adapter never registers one. */
  readonly provider: WorldModelProvider;

  /** Trusted world instance; never derived from a model/tool payload. */
  readonly world: WorldIdentity;

  /** Trusted scope from Core composition; never derived from model payload. */
  readonly scope: ResourceScope;
  readonly actorId?: string;
  readonly clock?: () => number;
}

export function createWorldStateContextPort(
  options: WorldStateContextAdapterOptions,
): WorldStatePort {
  const factScope = worldFactScopeForAdapter(options.scope, options.world);
  const clock = options.clock ?? Date.now;

  return {
    async getCurrentState(
      request: ContextPortSearchRequest,
    ): Promise<ContextPortResult> {
      const text = request.query.trim();
      const input: WorldStateQuery = {
        world: options.world,
        ...(text.length === 0 ? {} : { text }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      };
      const context: WorldModelCallContext = {
        scope: factScope,
        ...(options.actorId === undefined
          ? {}
          : { actorId: options.actorId }),
        ...(request.signal === undefined
          ? {}
          : { signal: request.signal }),
      };
      let result: WorldStateQueryResult;
      try {
        result = await options.provider.getCurrent(input, context);
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      const createdAt = clock();
      return contextResultFromDomain({
        entries: result.items.map((item) => {
          assertProviderResourceRef(
            item.ref,
            options.provider.identity.providerId,
          );
          return worldStateEntryFromDomain(item, createdAt);
        }),
        references: [],
        diagnostics: result.diagnostics,
      });
    },
  };
}
