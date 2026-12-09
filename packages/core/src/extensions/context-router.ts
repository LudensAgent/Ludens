import type {
  ContextEntry,
  ContextPortResult,
  ContextPortSearchRequest,
  ContextPorts,
  ContextRetrievalDiagnostics,
} from "@ludensagent/core/context/types.ts";
import type { ResourceService } from "@ludensagent/core/extensions/resources.ts";
import type {
  ResourceKind,
  ResourceQueryResult,
} from "@ludensagent/core/extensions/types.ts";
import { decodeResourceIdentity } from "@ludensagent/core/extensions/validation.ts";

export interface ContextPortsOptions {
  service: ResourceService;

  /**
   * Reports whether the current committed view has an authorized provider for
   * a source. Production composition should pass it so absent sources stay
   * explicitly undefined instead of becoming fake empty-success ports.
   */
  isAvailable?: (source: ResourceKind) => boolean;

  /**
   * Restricts automatic-retrieval queries to the providers of a source. Used
   * to keep resource-only views out of P3 while explicit queries still see
   * them. Omitting it queries every authorized provider of the source.
   */
  providerIds?: (source: ResourceKind) => readonly string[] | undefined;
}

function toDiagnostics(
  result: ResourceQueryResult
): ContextRetrievalDiagnostics {
  const failedProviderIds = new Set<string>();
  const notQueriedProviderIds = new Set<string>();
  for (const issue of result.issues) {
    if (issue.code === "provider_not_queried") {
      notQueriedProviderIds.add(issue.providerId);
      continue;
    }
    if (
      issue.code === "provider_unavailable" ||
      issue.code === "provider_timeout" ||
      issue.code === "provider_invalid_result"
    ) {
      failedProviderIds.add(issue.providerId);
    }
  }
  return {
    completeness: result.completeness,
    failedProviderIds: [...failedProviderIds],
    notQueriedProviderIds: [...notQueriedProviderIds],
    truncated: result.truncated,
    issues: result.issues.map((issue) => ({
      providerId: issue.providerId,
      code: issue.code,
      retryable: issue.retryable,
      message: issue.message,
    })),
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: result.nextCursor }),
  };
}

/**
 * Adapts the P7 resource service to the P3 ContextPorts seam. Each port call
 * captures the committed view at its entry and never re-reads a live registry
 * after an await. It only routes read-only queries; it does not select goals,
 * tools, or retrieval plans.
 */
export function createContextPorts(
  options: ContextPortsOptions
): ContextPorts {
  const { service, isAvailable, providerIds } = options;
  const available = (source: ResourceKind): boolean =>
    isAvailable === undefined ? true : isAvailable(source);

  const query = async (
    source: ResourceKind,
    request: ContextPortSearchRequest
  ): Promise<ContextPortResult> => {
    const call = service.createCallContext(request.signal);
    const sourceProviderIds = providerIds?.(source);
    const result = await service.query(
      {
        source,
        query: request.query,
        ...(request.limit === undefined ? {} : { limit: request.limit }),
        ...(sourceProviderIds === undefined
          ? {}
          : { providerIds: [...sourceProviderIds] }),
      },
      call
    );
    const needsDiagnostics =
      result.completeness === "partial" ||
      result.truncated ||
      result.issues.length > 0 ||
      result.nextCursor !== undefined;
    return {
      entries: result.entries,
      references: result.references,
      ...(needsDiagnostics ? { diagnostics: toDiagnostics(result) } : {}),
    };
  };

  const read = async (documentId: string): Promise<ContextEntry | null> => {
    const decoded = decodeResourceIdentity(documentId);
    if (decoded === null || decoded.kind !== "document") {
      return null;
    }
    const call = service.createCallContext();
    const result = await service.read(
      {
        ref: {
          providerId: decoded.providerId,
          documentId: decoded.key,
        },
        mode: "latest",
      },
      call
    );
    return result === null ? null : result.entry;
  };

  const ports: ContextPorts = {};
  const definePort = (
    source: ResourceKind,
    create: () => NonNullable<ContextPorts[keyof ContextPorts]>
  ): void => {
    Object.defineProperty(ports, source, {
      enumerable: true,
      configurable: false,
      get: () => (available(source) ? create() : undefined),
    });
  };
  definePort("memory", () => ({
    search: (request) => query("memory", request),
  }));
  definePort("knowledge", () => ({
    search: (request) => query("knowledge", request),
    read,
  }));
  definePort("worldState", () => ({
    getCurrentState: (request) => query("worldState", request),
  }));
  definePort("spatial", () => ({
    overview: (request) => query("spatial", request),
  }));
  definePort("cognitive", () => ({
    query: (request) => query("cognitive", request),
  }));
  definePort("capability", () => ({
    search: (request) => query("capability", request),
    read,
  }));
  return ports;
}
