import type {
  ContextEntry,
  DocumentReference,
} from "@ludens/core/context/types.ts";
import { isExtensionError } from "@ludens/core/extensions/errors.ts";
import type { ResourceService } from "@ludens/core/extensions/resources.ts";
import type { SkillUsageLedger } from "@ludens/core/extensions/skill-usage.ts";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  RESOURCE_KINDS,
  type CapabilityPage,
  type ResourceCallContext,
  type ResourceKind,
  type ResourceQueryInput,
  type ResourceQueryResult,
  type ResourceReadResult,
  type ResourceRef,
} from "@ludens/core/extensions/types.ts";
import { decodeResourceIdentity } from "@ludens/core/extensions/validation.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import { isRecord } from "@ludens/core/protocol/guards.ts";
import type {
  RegisteredTool,
  ToolCallContext,
  ToolHandlerResult,
} from "@ludens/core/tools/types.ts";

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

function metadataField(
  metadata: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function worldSubject(entry: ContextEntry): string | undefined {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const subject = metadata?.subject;
  if (isRecord(subject)) {
    const id =
      metadataField(subject, "entityId") ??
      metadataField(subject, "objectId");
    if (id !== undefined) {
      const kind = metadataField(subject, "kind");
      return kind === undefined ? id : `${kind} ${id}`;
    }
  }
  const title = entry.title;
  if (title === undefined) {
    return undefined;
  }
  const [subjectText] = title.split(" · ");
  return subjectText === undefined || subjectText.length === 0
    ? undefined
    : subjectText;
}

function worldProperty(entry: ContextEntry): string | undefined {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const property = metadata?.property;
  if (isRecord(property)) {
    const namespace = metadataField(property, "namespace");
    const name = metadataField(property, "name");
    if (namespace !== undefined && name !== undefined) {
      return `${namespace}:${name}`;
    }
    if (name !== undefined) {
      return name;
    }
  }
  const title = entry.title;
  if (title === undefined) {
    return undefined;
  }
  const [, propertyText] = title.split(" · ");
  return propertyText;
}

function worldValue(entry: ContextEntry): string {
  const prefix = entry.title === undefined ? undefined : `${entry.title}: `;
  return prefix !== undefined && entry.content.startsWith(prefix)
    ? entry.content.slice(prefix.length)
    : entry.content;
}

function worldObservedAt(
  metadata: Record<string, unknown> | undefined
): number | undefined {
  const freshness = metadata?.freshness;
  if (isRecord(freshness)) {
    for (const key of ["verifiedAt", "recordedAt", "lastVerifiedAt"]) {
      const value = freshness[key];
      if (typeof value === "number") {
        return value;
      }
    }
  }
  // Stale world facts keep their last verification time at the metadata top
  // level instead of a freshness object.
  const lastVerifiedAt = metadata?.lastVerifiedAt;
  return typeof lastVerifiedAt === "number" ? lastVerifiedAt : undefined;
}

/**
 * Compact world-status projection. World facts carry a large identity and
 * evidence surface; a status overview only needs the fact, its state, and
 * when it was observed. The full ResourceEntry remains available through a
 * resource query for a specific world-state document.
 */
function compactWorldFact(entry: ContextEntry): Record<string, unknown> {
  const metadata = isRecord(entry.metadata) ? entry.metadata : undefined;
  const subject = worldSubject(entry);
  const property = worldProperty(entry);
  const status = metadataField(metadata, "stateStatus");
  const observedAt = worldObservedAt(metadata);
  return {
    ...(subject === undefined ? {} : { subject }),
    ...(property === undefined ? {} : { property }),
    value: worldValue(entry),
    ...(status === undefined ? {} : { status }),
    freshness: entry.freshness,
    provenance: entry.provenance,
    ...(observedAt === undefined ? {} : { observedAt }),
  };
}

function serializedWorldStatus(
  result: ResourceQueryResult
): Record<string, unknown> {
  return {
    source: "worldState",
    facts: result.entries.map(compactWorldFact),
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

function refFromArgs(args: Record<string, unknown>): ResourceRef | undefined {
  const nested = isRecord(args.documentRef) ? args.documentRef : undefined;
  const providerId = stringField(args, nested, "providerId");
  const documentId = stringField(args, nested, "documentId");
  if (providerId === undefined || documentId === undefined) {
    return undefined;
  }
  const version = stringField(args, nested, "version");
  const contentHash = stringField(args, nested, "contentHash");
  return {
    providerId,
    documentId,
    ...(version === undefined ? {} : { version }),
    ...(typeof args.section === "string" ? { section: args.section } : {}),
    ...(contentHash === undefined ? {} : { contentHash }),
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
  serialize: (
    result: ResourceQueryResult
  ) => Record<string, unknown> = serializedQueryResult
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
      },
    };
  } catch (error) {
    return failureResult(error, toolName);
  }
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
  return completeQuery(
    queryArgs(args),
    "resource__query",
    service,
    service.createCallContext(context.signal)
  );
}

async function handleRead(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService,
  skillUsage: SkillUsageLedger | undefined
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, "resource__read");
  if (mismatch !== undefined) {
    return mismatch;
  }
  const call = service.createCallContext(context.signal);
  const ref = refFromArgs(args);
  if (ref === undefined) {
    return {
      status: "failed",
      content:
        "resource__read requires either documentRef {providerId, documentId, version?, contentHash?} from capability__list or providerId plus documentId",
      metadata: {
        toolName: "resource__read",
        errorCode: "invalid_input",
      },
    };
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
    skillUsage?.record(context.sessionId, result.entry);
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
        limit:
          typeof args.limit === "number"
            ? args.limit
            : CAPABILITY_DEFAULT_PAGE_SIZE,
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

async function handleWorldStatus(
  args: Record<string, unknown>,
  context: ToolCallContext,
  service: ResourceService
): Promise<ToolHandlerResult> {
  const mismatch = wrongSession(context, service, WORLD_STATUS_TOOL_NAME);
  if (mismatch !== undefined) {
    return mismatch;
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
      ...(typeof args.cursor === "string"
        ? { cursor: args.cursor }
        : {}),
    },
    WORLD_STATUS_TOOL_NAME,
    service,
    service.createCallContext(context.signal),
    serializedWorldStatus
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
    providerId: { type: "string", maxLength: 2_000 },
    documentId: { type: "string", maxLength: 2_000 },
    // Accepted as-is from capability__list; the flat fields stay for explicit
    // reads. The object is intentionally open so its schema costs no budget.
    documentRef: { type: "object" },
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
        "Read one discovered document or Skill section. Pass documentRef from capability__list unchanged, or providerId plus documentId. A capability documentId encodes its exact anchor. Add section: \"inputContract\" for a Skill's input fields.",
      parameters: READ_PARAMETERS,
      category: "knowledge",
      executionMode: "immediate",
      sideEffect: "none",
      availability: "available",
      version: "1.0.0",
      permissions: [],
      handler: (args, context) =>
        handleRead(args, context, service, options.skillUsage),
    },
    {
      name: "capability__list",
      description:
        "List capability metadata (guides and executables) from the current capability catalog. Each Skill item carries the exact skillRef accepted by skill__execute and an availability fact. Returns one bounded page; request a small limit (8 or fewer) and follow nextCursor exactly as returned when truncated:true — never shorten or rebuild a cursor. A query matches skill id, namespace and description; a Skill sharing any query term is a candidate, and entries matching every term rank first. Bodies remain available through resource__read, including the input contract through section `inputContract`.",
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
    createWorldStatusTool({
      service,
      worldStateAvailable: options.worldStateAvailable,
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
}): RegisteredTool {
  const service = options.service;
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
    handler: (args, context) => handleWorldStatus(args, context, service),
  };
}
