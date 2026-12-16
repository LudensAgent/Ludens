import { isContextArtifactHandle } from "@ludensagent/core/context-state/artifact-access.ts";
import { CONTEXT_ARTIFACT_PREFIX } from "@ludensagent/core/context-state/types.ts";
import { isExtensionError } from "@ludensagent/core/extensions/errors.ts";
import type { ResourceService } from "@ludensagent/core/extensions/resources.ts";
import type { SkillUsageLedger } from "@ludensagent/core/extensions/skill-usage.ts";
import {
  createToolHandleStore,
  isCursorHandle,
  isSkillHandle,
  projectCapabilityPage,
  projectQueryResult,
  projectReadResult,
  projectWorldStatus,
  resolveCursorInput,
  type ToolHandleStore,
} from "@ludensagent/core/extensions/tool-projection.ts";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  RESOURCE_KINDS,
  type CapabilityPage,
  type ResourceCallContext,
  type ResourceKind,
  type ResourceQueryInput,
  type ResourceQueryResult,
  type ResourceRef,
  type ResourceToolResultMetadata,
} from "@ludensagent/core/extensions/types.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludensagent/core/tools/types.ts";

export interface ResourceToolsOptions {
  service: ResourceService;

  /**
   * Whether the current committed view contains a worldState provider. The
   * world-status tool is registered but unavailable when it does not.
   */
  worldStateAvailable?: boolean;

  /**
   * Session-scoped record of exact Skill contracts the Agent read. It feeds
   * the bounded runtime fact that saves a repeated contract read; it never
   * changes what the tool returns.
   */
  skillUsage?: SkillUsageLedger;

  /**
   * Session-scoped short handle store shared with `skill__execute` /
   * `skill__sequence`. When omitted, a local store is created for this toolset.
   */
  handles?: ToolHandleStore;

  /** Trusted clock used to format relative age on retrieved memory entries. */
  clock?: () => number;
}

const MAX_TOOL_MESSAGE_CHARS = 400;

/**
 * Capability catalogs are paginated. A larger first page makes the catalog
 * less likely to be mistaken for its first few entries while staying within
 * the default resource `maxItems`.
 */
const CAPABILITY_DEFAULT_PAGE_SIZE = DEFAULT_RESOURCE_QUERY_LIMITS.maxItems;

export const WORLD_STATUS_TOOL_NAME = "world__status";
const WORLD_STATUS_LIMIT = DEFAULT_RESOURCE_QUERY_LIMITS.maxItems;

function bounded(message: string): string {
  return message.length <= MAX_TOOL_MESSAGE_CHARS
    ? message
    : `${message.slice(0, MAX_TOOL_MESSAGE_CHARS - 3)}...`;
}

const RESPONSE_BUDGET_ERROR = "response_budget_exceeded";

function invalidInputResult(
  message: string,
  toolName: string,
): ToolHandlerResult {
  return {
    status: "failed",
    content: bounded(message),
    metadata: {
      toolName,
      errorCode: "invalid_input",
    },
  };
}

function resolveCursorArg(
  raw: unknown,
  handles: ToolHandleStore,
  toolName: string,
): { readonly cursor?: string } | { readonly error: ToolHandlerResult } {
  const resolved = resolveCursorInput(raw, handles);
  if (!resolved.ok) {
    return { error: invalidInputResult(resolved.message, toolName) };
  }
  return resolved.cursor === undefined ? {} : { cursor: resolved.cursor };
}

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
    const issues = error.details?.issues;
    const issue = Array.isArray(issues)
      ? issues.find(
          (item: unknown): item is { code: string; message: string } =>
            isRecord(item) && typeof item.code === "string" && typeof item.message === "string"
        )
      : undefined;
    let message = bounded(error.message);
    if (issue && issue.message !== error.message) {
      const detail = `${issue.code}: ${issue.message}`;
      if (detail !== error.message) message += ` (${bounded(detail)})`;
    }
    return {
      status: "failed",
      content: `Resource call failed: ${error.code}: ${message}`,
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

/**
 * Accept either the flat `providerId`/`documentId` form or the `documentRef`
 * object returned by `capability__list` as-is. Explicit flat fields win so a
 * caller can add a section or override an anchor without rebuilding the ref.
 */
function stringField(
  args: Record<string, unknown>,
  nested: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = args[key];
  if (typeof value === "string") {
    return value;
  }
  const nestedValue = nested?.[key];
  return typeof nestedValue === "string" ? nestedValue : undefined;
}

function refFromArgs(
  args: Record<string, unknown>,
  handles: ToolHandleStore,
): { readonly ref: ResourceRef } | { readonly error: ToolHandlerResult } {
  const handleArg =
    typeof args.ref === "string"
      ? args.ref
      : typeof args.documentRef === "string"
        ? args.documentRef
        : undefined;
  if (handleArg !== undefined) {
    const resolved = handles.resolveDocumentRef(handleArg);
    if (resolved === undefined) {
      const message =
        isContextArtifactHandle(handleArg) ||
        handleArg.startsWith(CONTEXT_ARTIFACT_PREFIX)
          ? `Handle ${bounded(handleArg)} is a context artifact reference for context__read, not a document handle for resource__read; use context__read({ artifactRef: "${bounded(handleArg)}" }) instead.`
          : isSkillHandle(handleArg)
            ? `Handle ${bounded(handleArg)} is a skill execution handle for skill__execute, not a document handle for resource__read; pass ref (doc_...) from capability__list or resource__query.`
            : isCursorHandle(handleArg)
              ? `Handle ${bounded(handleArg)} is a pagination cursor, not a document handle for resource__read; pass ref (doc_...) from capability__list or resource__query.`
              : `Unknown or expired document handle ${bounded(handleArg)} (handles reset across restarts); query or list resources again to obtain a current handle.`;
      return {
        error: invalidInputResult(message, "resource__read"),
      };
    }
    return {
      ref: {
        ...resolved,
        ...(typeof args.version === "string" ? { version: args.version } : {}),
        ...(typeof args.section === "string" ? { section: args.section } : {}),
        ...(typeof args.contentHash === "string"
          ? { contentHash: args.contentHash }
          : {}),
      },
    };
  }
  const nested = isRecord(args.documentRef) ? args.documentRef : undefined;
  const providerId = stringField(args, nested, "providerId");
  const documentId = stringField(args, nested, "documentId");
  if (providerId === undefined || documentId === undefined) {
    return {
      error: invalidInputResult(
        "resource__read requires ref (handle from capability__list or resource__query), documentRef {providerId, documentId, version?, contentHash?}, or providerId plus documentId",
        "resource__read",
      ),
    };
  }
  const version = stringField(args, nested, "version");
  const section = stringField(args, nested, "section");
  const contentHash = stringField(args, nested, "contentHash");
  return {
    ref: {
      providerId,
      documentId,
      ...(version === undefined ? {} : { version }),
      ...(section === undefined ? {} : { section }),
      ...(contentHash === undefined ? {} : { contentHash }),
    },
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

async function completeQuery(
  input: ResourceQueryInput,
  toolName: string,
  service: ResourceService,
  call: ResourceCallContext,
  serialize: (result: ResourceQueryResult) => Record<string, unknown>
): Promise<ToolHandlerResult> {
  try {
    const result = await service.query(input, call);
    const content = JSON.stringify(serialize(result));
    const overBudget = finalBudgetFailure(
      content,
      call.limits.maxResponseBytes,
      toolName
    );
    if (overBudget !== undefined) {
      return overBudget;
    }
    const runtimeMetadata: ResourceToolResultMetadata =
      result.references.length === 0 ? {} : { references: result.references };
    return {
      status: "completed",
      content,
      metadata: {
        toolName,
        generation: call.generation,
        completeness: result.completeness,
        entryCount: result.entries.length,
        referenceCount: result.references.length,
        issueCount: result.issues.length,
        truncated: result.truncated,
        ...runtimeMetadata,
      },
    };
  } catch (error) {
    return failureResult(error, toolName);
  }
}

async function handleQuery(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService,
  handles: ToolHandleStore,
  clock: () => number
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "resource__query");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const cursor = resolveCursorArg(args.cursor, handles, "resource__query");
  if ("error" in cursor) {
    return cursor.error;
  }
  return completeQuery(
    queryArgs({
      ...args,
      ...(cursor.cursor === undefined ? {} : { cursor: cursor.cursor }),
    }),
    "resource__query",
    service,
    service.createCallContext(context.signal),
    (result) => projectQueryResult(result, handles, clock())
  );
}

async function handleRead(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService,
  skillUsage: SkillUsageLedger | undefined,
  handles: ToolHandleStore,
  clock: () => number
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "resource__read");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const call = service.createCallContext(context.signal);
  const resolvedRef = refFromArgs(args, handles);
  if ("error" in resolvedRef) {
    return resolvedRef.error;
  }
  const ref = resolvedRef.ref;
  const cursor = resolveCursorArg(args.cursor, handles, "resource__read");
  if ("error" in cursor) {
    return cursor.error;
  }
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
        ...(cursor.cursor === undefined ? {} : { cursor: cursor.cursor }),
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
    const content = JSON.stringify(projectReadResult(result, handles, clock()));
    const overBudget = finalBudgetFailure(
      content,
      call.limits.maxResponseBytes,
      "resource__read"
    );
    if (overBudget !== undefined) {
      return overBudget;
    }
    skillUsage?.record(context.sessionId, result.entry, result.ref);
    const runtimeMetadata: ResourceToolResultMetadata = {
      resolvedRef: result.ref,
      ...(result.references.length === 0
        ? {}
        : { references: result.references }),
    };
    return {
      status: "completed",
      content,
      metadata: {
        toolName: "resource__read",
        generation: call.generation,
        truncated: result.truncated,
        ...runtimeMetadata,
      },
    };
  } catch (error) {
    return failureResult(error, "resource__read");
  }
}

async function handleCapabilityList(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService,
  handles: ToolHandleStore
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "capability__list");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const cursor = resolveCursorArg(args.cursor, handles, "capability__list");
  if ("error" in cursor) {
    return cursor.error;
  }
  const call = service.createCallContext(context.signal);
  try {
    const page: CapabilityPage = await service.listCapabilities(
      {
        ...(typeof args.query === "string" ? { query: args.query } : {}),
        ...(Array.isArray(args.tags)
          ? { tags: args.tags as string[] }
          : {}),
        limit:
          typeof args.limit === "number"
            ? args.limit
            : CAPABILITY_DEFAULT_PAGE_SIZE,
        ...(cursor.cursor === undefined ? {} : { cursor: cursor.cursor }),
      },
      call
    );
    const content = JSON.stringify(projectCapabilityPage(page, handles));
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

async function handleWorldStatus(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService,
  handles: ToolHandleStore
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, WORLD_STATUS_TOOL_NAME);
  if (mismatch !== undefined) {
    return mismatch;
  }
  const cursor = resolveCursorArg(args.cursor, handles, WORLD_STATUS_TOOL_NAME);
  if ("error" in cursor) {
    return cursor.error;
  }
  const requested =
    typeof args.limit === "number" && Number.isInteger(args.limit)
      ? args.limit
      : WORLD_STATUS_LIMIT;
  const limit = Math.min(
    WORLD_STATUS_LIMIT,
    Math.max(1, requested)
  );
  return completeQuery(
    {
      source: "worldState",
      query: "",
      limit,
      ...(cursor.cursor === undefined ? {} : { cursor: cursor.cursor }),
    },
    WORLD_STATUS_TOOL_NAME,
    service,
    service.createCallContext(context.signal),
    (result) => projectWorldStatus(result, handles)
  );
}

const WORLD_STATUS_PARAMETERS: Record<string, unknown> = {
  type: "object",
  properties: {
    limit: {
      type: "integer",
      minimum: 1,
      maximum: WORLD_STATUS_LIMIT,
    },
    cursor: { type: "string", maxLength: 64_000 },
  },
  additionalProperties: false,
};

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
    ref: { type: "string", maxLength: 512 },
    providerId: { type: "string", maxLength: 2_000 },
    documentId: { type: "string", maxLength: 2_000 },
    documentRef: {
      oneOf: [{ type: "string" }, { type: "object" }],
    },
    version: { type: "string", maxLength: 2_000 },
    section: { type: "string", maxLength: 2_000 },
    contentHash: { type: "string", maxLength: 2_000 },
    mode: {
      type: "string",
      enum: ["exact", "latest"],
    },
    cursor: { type: "string", maxLength: 64_000 },
  },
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
  const handles = options.handles ?? createToolHandleStore();
  const clock = options.clock ?? Date.now;
  return [
    {
      name: "resource__query",
      description:
        "Query one authorized external source: knowledge (game mechanics, rules, values, and operation manuals), spatial (remembered map/landmarks/voxels), memory, cognitive, worldState, or capability. Returns compact entries with short ref handles (doc_N) and nextCursor (cur_N).",
      parameters: QUERY_PARAMETERS,
      category: "information",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) =>
        handleQuery(args, context, service, handles, clock),
    },
    {
      name: "resource__read",
      description:
        "Read one discovered document or Skill section. Pass ref (doc_N) or providerId+documentId. Add section: \"inputContract\" for Skill inputs.",
      parameters: READ_PARAMETERS,
      category: "knowledge",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) =>
        handleRead(args, context, service, options.skillUsage, handles, clock),
    },
    {
      name: "capability__list",
      description:
        "List guides and Skills. Invoke skills via skill__execute({ skill, inputs }), not as standalone tools. Items carry skill (sk_...) and ref (doc_... for resource__read; section \"inputContract\"). Page with limit (<=12) and nextCursor (cur_...). Query matches skill id, description, or exact namespace.",
      parameters: LIST_PARAMETERS,
      category: "capability",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) =>
        handleCapabilityList(args, context, service, handles),
    },
    createWorldStatusTool({
      service,
      worldStateAvailable: options.worldStateAvailable,
      handles,
    }),
  ];
}

/**
 * Build the read-only world-status tool separately so a runtime can register
 * it after adapter activation, when the committed provider view is known.
 */
export function createWorldStatusTool(options: {
  service: ResourceService;
  worldStateAvailable?: boolean;
  handles?: ToolHandleStore;
}): RegisteredTool {
  const service = options.service;
  const handles = options.handles ?? createToolHandleStore();
  return {
    name: WORLD_STATUS_TOOL_NAME,
    description:
      "Read the current bounded world-state facts for this session without a lexical query. Each fact is compact: subject, property, value, state status, freshness, provenance and observation time when available. When truncated, continue with the returned nextCursor. Use resource__query for full entry evidence. Returns completeness and truncation; it does not choose goals or actions. Available only when the session has a world-state provider.",
    parameters: WORLD_STATUS_PARAMETERS,
    category: "information",
    executionMode: "immediate",
    sideEffect: "none",
    availability:
      options.worldStateAvailable === true ? "available" : "unavailable",
    version: "1.1.0",
    permissions: [],
    handler: (args, context) =>
      handleWorldStatus(args, context, service, handles),
  };
}
