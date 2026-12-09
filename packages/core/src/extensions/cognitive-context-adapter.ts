/**
 * P3 `CognitivePort` adapter over an authorized L5.5 cognitive provider.
 *
 * Composition binds the `ResourceScope` and budget; the model supplies only a
 * lexical query and limit. The port returns bounded summaries with exact
 * cognitive refs and read identities. Full projects, blueprints, plans and
 * evidence stay behind P7 `read` or an explicit domain read.
 */

import type {
  ContextPortResult,
  ContextPortSearchRequest,
  CognitivePort,
} from "@ludensagent/core/context/types.ts";
import {
  mapDomainProviderError,
} from "@ludensagent/core/extensions/cognitive-resource-mapping.ts";
import {
  cognitiveSummaryEntry,
} from "@ludensagent/core/extensions/cognitive-entry.ts";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type {
  CognitiveAssetProvider,
} from "@ludensagent/cognitive-resources/cognition";

export interface CognitiveContextAdapterOptions {
  /** Already-selected, authorized L5.5 provider. */
  readonly provider: CognitiveAssetProvider;

  /** Trusted resource scope; never derived from model/tool payloads. */
  readonly resourceScope: ResourceScope;

  readonly clock?: () => number;
  readonly maxContentChars?: number;
}

export function createCognitiveContextPort(
  options: CognitiveContextAdapterOptions,
): CognitivePort {
  const clock = options.clock ?? Date.now;

  return {
    async query(
      request: ContextPortSearchRequest,
    ): Promise<ContextPortResult> {
      const text = request.query.trim();
      let result: Awaited<ReturnType<CognitiveAssetProvider["query"]>>;
      try {
        result = await options.provider.query(
          {
            ...(text.length === 0 ? {} : { text }),
            ...(request.limit === undefined
              ? {}
              : { limit: request.limit }),
          },
          {
            scope: options.resourceScope,
            ...(request.signal === undefined
              ? {}
              : { signal: request.signal }),
          },
        );
      } catch (error) {
        throw mapDomainProviderError(
          error,
          options.provider.identity.providerId,
        );
      }
      return {
        entries: result.summaries.map((summary) =>
          cognitiveSummaryEntry(
            summary,
            options.provider.identity.providerId,
            clock(),
            options.maxContentChars,
          ),
        ),
        references: [],
        diagnostics: {
          completeness: result.diagnostics.completeness,
          failedProviderIds: [...result.diagnostics.failedProviderIds],
          notQueriedProviderIds: [
            ...result.diagnostics.notQueriedProviderIds,
          ],
          truncated: result.diagnostics.truncated,
          issues: result.diagnostics.issues.map((issue) => ({
            providerId: issue.providerId,
            code: issue.code,
            retryable: issue.retryable,
            message: issue.message,
          })),
          ...(result.diagnostics.nextCursor === undefined
            ? {}
            : { nextCursor: result.diagnostics.nextCursor }),
        },
      };
    },
  };
}
