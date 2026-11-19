import type {
  ContextEntry,
  DocumentReference,
} from "@ludens/core/context/types.ts";
import { isExtensionError } from "@ludens/core/extensions/errors.ts";
import type { ResourceService } from "@ludens/core/extensions/resources.ts";
import type { CapabilityPage } from "@ludens/core/extensions/types.ts";
import {
  RESOURCE_KINDS,
  type ResourceKind,
  type ResourceQueryResult,
  type ResourceReadResult,
  type ResourceRef,
} from "@ludens/core/extensions/types.ts";
import { decodeResourceIdentity } from "@ludens/core/extensions/validation.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

export interface ResourceToolsOptions {
  service: ResourceService;
}

const MAX_TOOL_MESSAGE_CHARS = 400;

function bounded(message: string): string {
  return message.length <= MAX_TOOL_MESSAGE_CHARS
    ? message
    : `${message.slice(0, MAX_TOOL_MESSAGE_CHARS - 3)}...`;
}

function documentRefOf(documentId: string): ResourceRef | undefined {
  const decoded = decodeResourceIdentity(documentId);
  if (decoded === null || decoded.kind !== "document") {
    return undefined;
  }
  return {
    providerId: decoded.providerId,
    documentId: decoded.key,
  };
}

function serializedEntry(entry: ContextEntry): Record<string, unknown> {
  const documentRef =
    entry.sourceId === undefined
      ? undefined
      : documentRefOf(entry.sourceId);
  return {
    id: entry.id,
    type: entry.type,
    source: entry.source,
    ...(entry.title === undefined ? {} : { title: entry.title }),
    content: entry.content,
    createdAt: entry.createdAt,
    freshness: entry.freshness,
    provenance: entry.provenance,
    ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    ...(entry.references === undefined
      ? {}
      : { references: [...entry.references] }),
    ...(entry.synthetic === undefined ? {} : { synthetic: entry.synthetic }),
    ...(entry.metadata === undefined ? {} : { metadata: entry.metadata }),
    ...(entry.sourceId === undefined
      ? {}
      : { sourceId: entry.sourceId }),
    ...(entry.sourceVersion === undefined
      ? {}
      : { sourceVersion: entry.sourceVersion }),
    ...(entry.contentHash === undefined
      ? {}
      : { contentHash: entry.contentHash }),
    ...(documentRef === undefined
      ? {}
      : {
          ref: {
            ...documentRef,
            ...(entry.sourceVersion === undefined
              ? {}
              : { version: entry.sourceVersion }),
            ...(entry.contentHash === undefined
              ? {}
              : { contentHash: entry.contentHash }),
          },
        }),
  };
}

function serializedReference(
  reference: DocumentReference
): Record<string, unknown> {
  const documentRef = documentRefOf(reference.documentId);
  return {
    ...reference,
    ...(documentRef === undefined
      ? {}
      : {
          ref: {
            ...documentRef,
            ...(reference.version === undefined
              ? {}
              : { version: reference.version }),
            ...(reference.section === undefined
              ? {}
              : { section: reference.section }),
            contentHash: reference.contentHash,
          },
        }),
  };
}

function serializedQueryResult(
  result: ResourceQueryResult
): Record<string, unknown> {
  return {
    entries: result.entries.map(serializedEntry),
    references: result.references.map(serializedReference),
    completeness: result.completeness,
    issues: result.issues,
    truncated: result.truncated,
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: result.nextCursor }),
  };
}

const RESPONSE_BUDGET_ERROR = "response_budget_exceeded";

function finalBudgetFailure(
  content: string,
  limit: number,
  toolName: string
): ToolHandlerResult | undefined {
  const actualBytes = Buffer.byteLength(content, "utf8");
  if (actualBytes <= limit) {
    return undefined;
  }
  return {
    status: "failed",
    content:
      `Resource response exceeded the response byte budget ` +
      `(${actualBytes} > ${limit}); narrow the query or request a smaller page.`,
    metadata: {
      toolName,
      errorCode: RESPONSE_BUDGET_ERROR,
      maxBytes: limit,
      actualBytes,
    },
  };
}

function failureResult(
  error: unknown,
  toolName: string
): ToolHandlerResult {
  if (isExtensionError(error)) {
    if (error.code === "cancelled") {
      return {
        status: "cancelled",
        content: "Resource call was cancelled",
        metadata: { toolName, errorCode: "cancelled" },
      };
    }
    return {
      status: "failed",
      content: `Resource call failed: ${error.code}: ${bounded(error.message)}`,
      metadata: {
        toolName,
        errorCode: error.code,
        retryable:
          error.code === "provider_timeout" ||
          error.code === "provider_unavailable",
      },
    };
  }
  return {
    status: "failed",
    content: `Resource call failed: ${bounded(errorMessage(error))}`,
    metadata: { toolName, errorCode: "handler_error" },
  };
}

function queryArgs(
  args: Record<string, unknown>
): Parameters<ResourceService["query"]>[0] {
  const providerIds = Array.isArray(args.providerIds)
    ? (args.providerIds as string[])
    : undefined;
  return {
    source: args.source as ResourceKind,
    query: args.query as string,
    ...(providerIds === undefined ? {} : { providerIds }),
    ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
    ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
  };
}

function refFromArgs(args: Record<string, unknown>): ResourceRef {
  return {
    providerId: args.providerId as string,
    documentId: args.documentId as string,
    ...(typeof args.version === "string" ? { version: args.version } : {}),
    ...(typeof args.section === "string" ? { section: args.section } : {}),
    ...(typeof args.contentHash === "string"
      ? { contentHash: args.contentHash }
      : {}),
  };
}

function wrongSession(
  context: ToolCallContext,
  service: ResourceService,
  toolName: string
): ToolHandlerResult | undefined {
  if (context.sessionId === service.access.sessionId) {
    return undefined;
  }
  return {
    status: "failed",
    content:
      "Resource tool is bound to another Session and cannot read its resources",
    metadata: {
      toolName,
      errorCode: "resource_access_denied",
    },
  };
}

async function handleQuery(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "resource__query");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const call = service.createCallContext(context.signal);
  try {
    const result = await service.query(queryArgs(args), call);
    const content = JSON.stringify(serializedQueryResult(result));
    const overBudget = finalBudgetFailure(
      content,
      call.limits.maxResponseBytes,
      "resource__query"
    );
    if (overBudget !== undefined) {
      return overBudget;
    }
    return {
      status: "completed",
      content,
      metadata: {
        toolName: "resource__query",
        generation: call.generation,
        completeness: result.completeness,
        entryCount: result.entries.length,
        referenceCount: result.references.length,
        issueCount: result.issues.length,
        truncated: result.truncated,
      },
    };
  } catch (error) {
    return failureResult(error, "resource__query");
  }
}

async function handleRead(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "resource__read");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const call = service.createCallContext(context.signal);
  const ref = refFromArgs(args);
  const anchored =
    ref.version !== undefined || ref.contentHash !== undefined;
  const mode =
    args.mode === "exact" || args.mode === "latest"
      ? args.mode
      : anchored
        ? "exact"
        : "latest";
  try {
    const result = await service.read(
      {
        ref,
        mode,
        ...(typeof args.cursor === "string"
          ? { cursor: args.cursor }
          : {}),
      },
      call
    );
    if (result === null) {
      return {
        status: "failed",
        content: `Resource ${bounded(ref.documentId)} was not found in provider ${bounded(ref.providerId)}`,
        metadata: {
          toolName: "resource__read",
          errorCode: "resource_not_found",
          providerId: ref.providerId,
        },
      };
    }
    const content = JSON.stringify(serializedReadResult(result, ref));
    const overBudget = finalBudgetFailure(
      content,
      call.limits.maxResponseBytes,
      "resource__read"
    );
    if (overBudget !== undefined) {
      return overBudget;
    }
    return {
      status: "completed",
      content,
      metadata: {
        toolName: "resource__read",
        generation: call.generation,
        truncated: result.truncated,
      },
    };
  } catch (error) {
    return failureResult(error, "resource__read");
  }
}

function serializedReadResult(
  result: ResourceReadResult,
  requestedRef: ResourceRef
): Record<string, unknown> {
  return {
    requestedRef,
    ref: result.ref,
    entry: serializedEntry(result.entry),
    references: result.references.map(serializedReference),
    truncated: result.truncated,
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: result.nextCursor }),
  };
}

async function handleCapabilityList(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "capability__list");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const call = service.createCallContext(context.signal);
  try {
    const page: CapabilityPage = await service.listCapabilities(
      {
        ...(typeof args.query === "string" ? { query: args.query } : {}),
        ...(Array.isArray(args.tags)
          ? { tags: args.tags as string[] }
          : {}),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        ...(typeof args.cursor === "string"
          ? { cursor: args.cursor }
          : {}),
      },
      call
    );
    const content = JSON.stringify(page);
    const overBudget = finalBudgetFailure(
      content,
      call.limits.maxResponseBytes,
      "capability__list"
    );
    if (overBudget !== undefined) {
      return overBudget;
    }
    return {
      status: "completed",
      content,
      metadata: {
        toolName: "capability__list",
        generation: call.generation,
        itemCount: page.items.length,
        truncated: page.truncated,
      },
    };
  } catch (error) {
    return failureResult(error, "capability__list");
  }
}

const QUERY_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    source: {
      type: "string",
      enum: [...RESOURCE_KINDS],
    },
    query: { type: "string", maxLength: 2_000 },
    providerIds: {
      type: "array",
      items: { type: "string", maxLength: 200 },
      maxItems: 32,
    },
    limit: { type: "integer", minimum: 1, maximum: 32 },
    cursor: { type: "string", maxLength: 64_000 },
  },
  required: ["source", "query"],
  additionalProperties: false,
};

const READ_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    providerId: { type: "string", maxLength: 2_000 },
    documentId: { type: "string", maxLength: 2_000 },
    version: { type: "string", maxLength: 2_000 },
    section: { type: "string", maxLength: 2_000 },
    contentHash: { type: "string", maxLength: 2_000 },
    mode: {
      type: "string",
      enum: ["exact", "latest"],
    },
    cursor: { type: "string", maxLength: 64_000 },
  },
  required: ["providerId", "documentId"],
  additionalProperties: false,
};

const LIST_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    query: { type: "string", maxLength: 2_000 },
    tags: {
      type: "array",
      items: { type: "string", maxLength: 100 },
      maxItems: 32,
    },
    limit: { type: "integer", minimum: 1, maximum: 32 },
    cursor: { type: "string", maxLength: 64_000 },
  },
  additionalProperties: false,
};

/**
 * Read-only P2 tools for Agent-initiated resource discovery. They only route
 * an already-bound ResourceService; they never select goals, tools, or
 * additional resource spending.
 */
export function createResourceTools(
  options: ResourceToolsOptions
): RegisteredTool[] {
  const service = options.service;
  return [
    {
      name: "resource__query",
      description:
        "Query one authorized external source (memory, knowledge, cognitive, worldState, spatial, capability). Returns bounded entries, references, completeness, and a cursor only when a provider supplied one.",
      parameters: QUERY_PARAMETERS,
      category: "information",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => handleQuery(args, context, service),
    },
    {
      name: "resource__read",
      description:
        "Read one previously discovered document or skill section by providerId and documentId. Defaults to exact when version or contentHash is provided, otherwise latest; an explicit mode always wins.",
      parameters: READ_PARAMETERS,
      category: "knowledge",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) => handleRead(args, context, service),
    },
    {
      name: "capability__list",
      description:
        "List bounded capability metadata (guides and executables) from the current capability catalog. Bodies remain available through resource__read.",
      parameters: LIST_PARAMETERS,
      category: "capability",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) =>
        handleCapabilityList(args, context, service),
    },
  ];
}
