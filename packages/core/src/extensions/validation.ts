import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import {
  parseContextEntry,
  parseDocumentReference,
} from "@ludensagent/core/context/validation.ts";
import type { ExecutionBinding } from "@ludensagent/core/execution/types.ts";
import {
  isAbortSignal,
  isNonEmptyString,
  isNonNegativeInteger,
  isPlainObject,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import {
  TOOL_AVAILABILITIES,
  type ToolAvailability,
} from "@ludensagent/core/tools/types.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
import {
  DEFAULT_RESOURCE_QUERY_LIMITS,
  RESOURCE_DOCUMENT_SOURCES,
  RESOURCE_ENTRY_SOURCES,
  RESOURCE_KINDS,
  type CapabilityDescriptor,
  type CapabilityListInput,
  type CapabilityPage,
  type CapabilityProvider,
  type ResourceAccessContext,
  type ResourceBinding,
  type ResourceCallContext,
  type ResourceIssue,
  type ResourceKind,
  type ResourceProvider,
  type ResourceProviderIdentity,
  type ResourceQueryInput,
  type ResourceQueryLimits,
  type ResourceReadRequest,
  type ResourceReadResult,
  type ResourceRef,
  type ResourceSearchRequest,
} from "@ludensagent/core/extensions/types.ts";

const RESOURCE_KIND_SET: ReadonlySet<string> = new Set(RESOURCE_KINDS);
const PROVIDER_SCOPE_SET: ReadonlySet<string> = new Set([
  "general",
  "adapter",
]);
const COMPLETENESS_SET: ReadonlySet<string> = new Set([
  "complete",
  "partial",
]);
const DESCRIPTOR_KINDS: ReadonlySet<string> = new Set([
  "skill",
  "tool",
  "api",
]);
const AVAILABILITY_SET: ReadonlySet<string> = new Set(TOOL_AVAILABILITIES);

const MAX_QUERY_LENGTH = 2_000;
const MAX_PROVIDER_IDS = 32;
const MAX_TAGS = 32;
const MAX_PROVIDER_ENTRIES = 256;
const MAX_PROVIDER_REFERENCES = 256;
const MAX_ENTRY_CONTENT_CHARS = 100_000;
const MAX_ENTRY_TITLE_CHARS = 1_000;
const MAX_ENTRY_REFERENCES = 64;
const MAX_ISSUE_MESSAGE_CHARS = 2_000;
const MAX_CURSOR_CHARS = 2_000;
const MAX_CAPABILITY_ITEMS = 256;
const MAX_DESCRIPTOR_NAME_CHARS = 200;
const MAX_DESCRIPTOR_DESCRIPTION_CHARS = 2_000;
export const MAX_DESCRIPTOR_SIGNATURE_CHARS = 800;
const MAX_ISSUES_PER_RESULT = 16;
const MAX_IDENTITY_FIELD_CHARS = 2_000;
const MAX_ISSUE_CODE_CHARS = 200;
const MAX_DESCRIPTOR_ID_CHARS = 200;
const MAX_TAG_CHARS = 100;
const MAX_RELATED_TOOLS = 32;
const IDENTITY_PREFIX = "res_";
const BINDING_PREFIX = "bind_";

export function invalidExtensionInput(message: string): ExtensionError {
  return new ExtensionError("invalid_input", message);
}

function invalidResult(label: string, message: string): ExtensionError {
  return new ExtensionError(
    "provider_invalid_result",
    `${label} ${message}`
  );
}

function assertEntryBounds(
  entry: ContextEntry,
  provider: ResourceProviderIdentity<ResourceKind>,
  label: string
): void {
  const expected = resourceSourceForKind(provider.kind);
  if (entry.source !== expected) {
    throw invalidResult(
      label,
      `must declare source ${expected} for kind ${provider.kind}`
    );
  }
  if (provider.kind !== "worldState" && entry.freshness === "current") {
    throw invalidResult(
      label,
      `must not claim current freshness for kind ${provider.kind}`
    );
  }
  if (entry.content.length > MAX_ENTRY_CONTENT_CHARS) {
    throw invalidResult(
      label,
      `content must be at most ${MAX_ENTRY_CONTENT_CHARS} characters`
    );
  }
  if ((entry.title?.length ?? 0) > MAX_ENTRY_TITLE_CHARS) {
    throw invalidResult(label, "title is too long");
  }
  if ((entry.references?.length ?? 0) > MAX_ENTRY_REFERENCES) {
    throw invalidResult(label, "contains too many entry references");
  }
}

function parseEntryValue(
  value: unknown,
  label: string,
  provider: ResourceProviderIdentity<ResourceKind>
): ContextEntry {
  try {
    const entry = parseContextEntry(value, label);
    assertEntryBounds(entry, provider, label);
    return entry;
  } catch (error) {
    if (isExtensionError(error) && error.code === "provider_invalid_result") {
      throw error;
    }
    throw invalidResult(label, errorMessage(error));
  }
}

function parseReferenceValue(
  value: unknown,
  label: string
): DocumentReference {
  try {
    const reference = parseDocumentReference(value, label);
    if (
      reference.id.length > MAX_CURSOR_CHARS ||
      reference.documentId.length > MAX_CURSOR_CHARS
    ) {
      throw new ExtensionError(
        "provider_invalid_result",
        "reference identity is too long"
      );
    }
    return reference;
  } catch (error) {
    if (isExtensionError(error) && error.code === "provider_invalid_result") {
      throw error;
    }
    throw invalidResult(label, errorMessage(error));
  }
}

function withProviderDetail<T>(providerId: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (isExtensionError(error) && error.code === "provider_invalid_result") {
      throw new ExtensionError(error.code, error.message, {
        cause: error,
        details: { providerId, ...(error.details ?? {}) },
      });
    }
    throw error;
  }
}

/**
 * Namespaces provider-local identities at the receive boundary. Providers may
 * reuse the same document id; only the encoded form enters P2/P3.
 */
function namespaceProviderResult(
  provider: ResourceProviderIdentity<ResourceKind>,
  entries: readonly ContextEntry[],
  references: readonly DocumentReference[]
): { entries: ContextEntry[]; references: DocumentReference[] } {
  const documentIds = new Set<string>();
  for (const reference of references) {
    documentIds.add(reference.documentId);
  }
  for (const entry of entries) {
    if (entry.sourceId !== undefined) {
      documentIds.add(entry.sourceId);
    }
  }
  const canonicalDocuments = new Map<string, string>();
  for (const documentId of documentIds) {
    canonicalDocuments.set(
      documentId,
      encodeDocumentIdentity(provider.id, documentId)
    );
  }
  const canonicalDocument = (documentId: string): string =>
    canonicalDocuments.get(documentId) ?? documentId;
  return {
    entries: entries.map((entry) => ({
      ...entry,
      id: encodeResourceIdentity({
        kind: "entry",
        providerId: provider.id,
        key: entry.id,
      }),
      ...(entry.sourceId === undefined
        ? {}
        : { sourceId: canonicalDocument(entry.sourceId) }),
      ...(entry.references === undefined
        ? {}
        : {
            references: entry.references.map(canonicalDocument),
          }),
      metadata: {
        ...(entry.metadata ?? {}),
        resourceProviderId: provider.id,
        resourceKind: provider.kind,
      },
    })),
    references: references.map((reference) => ({
      ...reference,
      id: encodeReferenceIdentity(
        provider.id,
        reference.documentId,
        reference.version,
        reference.section
      ),
      documentId: canonicalDocument(reference.documentId),
    })),
  };
}

function parseRefValue(value: unknown, label: string): ResourceRef {
  try {
    return parseResourceRef(value);
  } catch (error) {
    throw invalidResult(label, errorMessage(error));
  }
}

export function resourceSourceForKind(
  kind: ResourceKind
): ContextEntry["source"] {
  return RESOURCE_ENTRY_SOURCES[kind];
}

export function parseResourceKind(value: unknown): ResourceKind {
  if (typeof value !== "string" || !RESOURCE_KIND_SET.has(value)) {
    throw invalidExtensionInput("resource kind is invalid");
  }
  return value as ResourceKind;
}

function parseBinding(value: unknown): ResourceBinding {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource binding must be an object");
  }
  for (const field of [
    "adapterId",
    "worldKey",
    "executionBindingKey",
  ] as const) {
    if (!isNonEmptyString(value[field])) {
      throw invalidExtensionInput(
        `resource binding.${field} must be a non-empty string`
      );
    }
  }
  return {
    adapterId: value.adapterId as string,
    worldKey: value.worldKey as string,
    executionBindingKey: value.executionBindingKey as string,
  };
}

/**
 * Validates trusted access scope. Unknown fields are discarded so a provider
 * payload cannot smuggle extra authority into later calls.
 */
export function parseResourceAccessContext(
  value: unknown
): ResourceAccessContext {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource access must be an object");
  }
  if (!isNonEmptyString(value.sessionId)) {
    throw invalidExtensionInput(
      "resource access.sessionId must be a non-empty string"
    );
  }
  if (!isNonEmptyString(value.principalKey)) {
    throw invalidExtensionInput(
      "resource access.principalKey must be a non-empty string"
    );
  }
  return {
    sessionId: value.sessionId,
    principalKey: value.principalKey,
    ...(value.binding === undefined
      ? {}
      : { binding: parseBinding(value.binding) }),
  };
}

export function sameAccess(
  left: ResourceAccessContext,
  right: ResourceAccessContext
): boolean {
  if (
    left.sessionId !== right.sessionId ||
    left.principalKey !== right.principalKey
  ) {
    return false;
  }
  if (left.binding === undefined || right.binding === undefined) {
    return left.binding === right.binding;
  }
  return (
    left.binding.adapterId === right.binding.adapterId &&
    left.binding.worldKey === right.binding.worldKey &&
    left.binding.executionBindingKey ===
      right.binding.executionBindingKey
  );
}

/**
 * An adapter-scoped provider is visible only inside the matching binding.
 * General scope never implies access to private world data.
 */
export function providerMatchesAccess(
  access: ResourceAccessContext,
  provider: Pick<ResourceProviderIdentity<ResourceKind>, "scope" | "adapterId">
): boolean {
  if (provider.scope === "general") {
    return true;
  }
  return (
    access.binding !== undefined &&
    provider.adapterId === access.binding.adapterId
  );
}

const PROVIDER_METHODS: Record<
  ResourceKind,
  { required: string[]; optional: string[] }
> = {
  memory: { required: ["search"], optional: [] },
  knowledge: { required: ["search"], optional: ["read"] },
  cognitive: { required: ["query"], optional: [] },
  worldState: { required: ["getCurrentState"], optional: [] },
  spatial: { required: ["query"], optional: ["read"] },
  capability: {
    required: ["search"],
    optional: ["read", "list"],
  },
};

export function parseResourceProviderIdentity(
  value: unknown
): ResourceProviderIdentity<ResourceKind> {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource provider must be an object");
  }
  if (!isNonEmptyString(value.id)) {
    throw invalidExtensionInput(
      "resource provider.id must be a non-empty string"
    );
  }
  const kind = parseResourceKind(value.kind);
  if (
    typeof value.scope !== "string" ||
    !PROVIDER_SCOPE_SET.has(value.scope)
  ) {
    throw invalidExtensionInput(
      `resource provider ${value.id} has an invalid scope`
    );
  }
  const adapterId = value.adapterId;
  if (value.scope === "adapter") {
    if (!isNonEmptyString(adapterId)) {
      throw invalidExtensionInput(
        `adapter-scoped provider ${value.id} must declare adapterId`
      );
    }
  } else if (adapterId !== undefined) {
    throw invalidExtensionInput(
      `general provider ${value.id} must not declare adapterId`
    );
  }
  if (value.version !== undefined && !isNonEmptyString(value.version)) {
    throw invalidExtensionInput(
      `resource provider ${value.id} version must be a non-empty string`
    );
  }
  return {
    id: value.id,
    kind,
    scope: value.scope as "general" | "adapter",
    ...(adapterId === undefined ? {} : { adapterId: adapterId as string }),
    ...(value.version === undefined
      ? {}
      : { version: value.version as string }),
  };
}

/**
 * Validates a provider by its declared `kind`, never by the shape of its
 * methods. A provider missing the method its kind requires is invalid.
 */
export function parseResourceProvider(
  value: unknown
): ResourceProvider {
  const identity = parseResourceProviderIdentity(value);
  const provider = value as Record<string, unknown>;
  const methods = PROVIDER_METHODS[identity.kind];
  for (const method of methods.required) {
    if (typeof provider[method] !== "function") {
      throw invalidExtensionInput(
        `${identity.kind} provider ${identity.id} must provide ${method}()`
      );
    }
  }
  for (const method of methods.optional) {
    if (provider[method] !== undefined && typeof provider[method] !== "function") {
      throw invalidExtensionInput(
        `${identity.kind} provider ${identity.id} ${method} must be a function`
      );
    }
  }
  return value as unknown as ResourceProvider;
}

export function parseResourceQueryLimits(
  value: unknown
): ResourceQueryLimits {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource limits must be an object");
  }
  const fields = [
    "maxProviders",
    "maxConcurrent",
    "maxItems",
    "maxContentChars",
    "maxResponseBytes",
    "maxReadChars",
    "timeoutMs",
  ] as const;
  const limits: Record<string, number> = {};
  for (const field of fields) {
    if (!isPositiveInteger(value[field])) {
      throw invalidExtensionInput(
        `resource limits.${field} must be a positive integer`
      );
    }
    limits[field] = value[field];
  }
  return limits as unknown as ResourceQueryLimits;
}

export function resolveResourceQueryLimits(
  value: Partial<ResourceQueryLimits> | undefined
): Readonly<ResourceQueryLimits> {
  if (value === undefined) {
    return DEFAULT_RESOURCE_QUERY_LIMITS;
  }
  return parseResourceQueryLimits({
    ...DEFAULT_RESOURCE_QUERY_LIMITS,
    ...value,
  });
}

export function parseResourceCallContext(
  value: unknown
): ResourceCallContext {
  if (!isRecord(value)) {
    throw invalidExtensionInput(
      "resource call context must be an object"
    );
  }
  if (!isNonNegativeInteger(value.generation)) {
    throw invalidExtensionInput(
      "resource call context.generation must be a non-negative integer"
    );
  }
  if (!isNonEmptyString(value.requestId)) {
    throw invalidExtensionInput(
      "resource call context.requestId must be a non-empty string"
    );
  }
  if (!isAbortSignal(value.signal)) {
    throw invalidExtensionInput(
      "resource call context.signal must be an AbortSignal"
    );
  }
  return {
    access: parseResourceAccessContext(value.access),
    generation: value.generation,
    requestId: value.requestId,
    signal: value.signal,
    limits: parseResourceQueryLimits(value.limits),
  };
}

export function parseResourceRef(value: unknown): ResourceRef {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource ref must be an object");
  }
  if (!isNonEmptyString(value.providerId)) {
    throw invalidExtensionInput(
      "resource ref.providerId must be a non-empty string"
    );
  }
  if (!isNonEmptyString(value.documentId)) {
    throw invalidExtensionInput(
      "resource ref.documentId must be a non-empty string"
    );
  }
  const optional = (field: string): string | undefined => {
    const item = value[field];
    if (item === undefined) {
      return undefined;
    }
    if (!isNonEmptyString(item)) {
      throw invalidExtensionInput(
        `resource ref.${field} must be a non-empty string`
      );
    }
    return item;
  };
  const version = optional("version");
  const section = optional("section");
  const contentHash = optional("contentHash");
  for (const field of [
    "providerId",
    "documentId",
    "version",
    "section",
    "contentHash",
  ] as const) {
    const item = value[field];
    if (
      typeof item === "string" &&
      item.length > MAX_IDENTITY_FIELD_CHARS
    ) {
      throw invalidExtensionInput(
        `resource ref.${field} is too long`
      );
    }
  }
  return {
    providerId: value.providerId,
    documentId: value.documentId,
    ...(version === undefined ? {} : { version }),
    ...(section === undefined ? {} : { section }),
    ...(contentHash === undefined ? {} : { contentHash }),
  };
}

export function parseResourceReadRequest(
  value: unknown
): ResourceReadRequest {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource read request must be an object");
  }
  const mode = value.mode;
  if (mode !== "exact" && mode !== "latest") {
    throw invalidExtensionInput(
      "resource read request.mode must be exact or latest"
    );
  }
  if (value.cursor !== undefined && !isNonEmptyString(value.cursor)) {
    throw invalidExtensionInput(
      "resource read request.cursor must be a non-empty string"
    );
  }
  return {
    ref: parseResourceRef(value.ref),
    mode,
    ...(value.cursor === undefined
      ? {}
      : { cursor: value.cursor as string }),
  };
}

function readQueryString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw invalidExtensionInput(`${label} must be a string`);
  }
  if (value.length > MAX_QUERY_LENGTH) {
    throw invalidExtensionInput(
      `${label} must be at most ${MAX_QUERY_LENGTH} characters`
    );
  }
  return value;
}

function readProviderIds(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > MAX_PROVIDER_IDS) {
    throw invalidExtensionInput(
      `providerIds must be an array of at most ${MAX_PROVIDER_IDS} ids`
    );
  }
  const ids: string[] = [];
  for (const item of value) {
    if (
      !isNonEmptyString(item) ||
      item.length > MAX_ISSUE_CODE_CHARS
    ) {
      throw invalidExtensionInput(
        "providerIds must contain bounded non-empty strings"
      );
    }
    if (!ids.includes(item)) {
      ids.push(item);
    }
  }
  if (ids.length === 0) {
    throw invalidExtensionInput(
      "providerIds must not be empty when provided"
    );
  }
  return ids;
}

export function parseResourceQueryInput(
  value: unknown
): ResourceQueryInput {
  if (!isRecord(value)) {
    throw invalidExtensionInput("resource query input must be an object");
  }
  if (value.limit !== undefined && !isPositiveInteger(value.limit)) {
    throw invalidExtensionInput(
      "resource query limit must be a positive integer"
    );
  }
  if (value.cursor !== undefined && !isNonEmptyString(value.cursor)) {
    throw invalidExtensionInput(
      "resource query cursor must be a non-empty string"
    );
  }
  const providerIds = readProviderIds(value.providerIds);
  return {
    source: parseResourceKind(value.source),
    query: readQueryString(value.query, "resource query"),
    ...(providerIds === undefined ? {} : { providerIds }),
    ...(value.limit === undefined
      ? {}
      : { limit: value.limit as number }),
    ...(value.cursor === undefined
      ? {}
      : { cursor: value.cursor as string }),
  };
}

export function parseCapabilityListInput(
  value: unknown
): CapabilityListInput {
  if (!isRecord(value)) {
    throw invalidExtensionInput(
      "capability list input must be an object"
    );
  }
  if (value.query !== undefined) {
    readQueryString(value.query, "capability list query");
  }
  if (value.limit !== undefined && !isPositiveInteger(value.limit)) {
    throw invalidExtensionInput(
      "capability list limit must be a positive integer"
    );
  }
  if (value.cursor !== undefined && !isNonEmptyString(value.cursor)) {
    throw invalidExtensionInput(
      "capability list cursor must be a non-empty string"
    );
  }
  if (value.tags !== undefined) {
    if (!Array.isArray(value.tags) || value.tags.length > MAX_TAGS) {
      throw invalidExtensionInput(
        `capability list tags must be an array of at most ${MAX_TAGS} tags`
      );
    }
    if (
      value.tags.some(
        (tag) => !isNonEmptyString(tag) || tag.length > MAX_TAG_CHARS
      )
    ) {
      throw invalidExtensionInput(
        "capability list tags must be bounded non-empty strings"
      );
    }
  }
  return {
    ...(value.query === undefined
      ? {}
      : { query: value.query as string }),
    ...(value.tags === undefined
      ? {}
      : { tags: [...(value.tags as string[])] }),
    ...(value.limit === undefined
      ? {}
      : { limit: value.limit as number }),
    ...(value.cursor === undefined
      ? {}
      : { cursor: value.cursor as string }),
  };
}

function parseIssues(
  providerId: string,
  value: unknown,
  label: string
): ResourceIssue[] {
  if (!Array.isArray(value)) {
    throw invalidResult(label, "issues must be an array");
  }
  if (value.length > MAX_ISSUES_PER_RESULT) {
    throw invalidResult(
      label,
      `must return at most ${MAX_ISSUES_PER_RESULT} issues`
    );
  }
  return value.map((item, index) => {
    const itemLabel = `${label}.issues[${index}]`;
    if (!isRecord(item)) {
      throw invalidResult(itemLabel, "must be an object");
    }
    if (item.providerId !== providerId) {
      throw invalidResult(
        itemLabel,
        "must not attribute an issue to another provider"
      );
    }
    if (
      !isNonEmptyString(item.code) ||
      item.code.length > MAX_ISSUE_CODE_CHARS
    ) {
      throw invalidResult(itemLabel, "must have a bounded non-empty code");
    }
    if (typeof item.retryable !== "boolean") {
      throw invalidResult(itemLabel, "must have a boolean retryable");
    }
    if (typeof item.message !== "string") {
      throw invalidResult(itemLabel, "must have a string message");
    }
    return {
      providerId,
      code: item.code,
      retryable: item.retryable,
      message:
        item.message.length <= MAX_ISSUE_MESSAGE_CHARS
          ? item.message
          : `${item.message.slice(0, MAX_ISSUE_MESSAGE_CHARS - 3)}...`,
    };
  });
}

function parseCompleteness(
  value: unknown,
  label: string
): "complete" | "partial" {
  if (
    typeof value !== "string" ||
    !COMPLETENESS_SET.has(value)
  ) {
    throw invalidResult(label, "has an invalid completeness");
  }
  return value as "complete" | "partial";
}

function parseNextCursor(
  value: unknown,
  label: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isNonEmptyString(value)) {
    throw invalidResult(label, "nextCursor must be a non-empty string");
  }
  if (value.length > MAX_CURSOR_CHARS) {
    throw invalidResult(label, "nextCursor is too long");
  }
  return value;
}

function parseReferencesForKind(
  provider: ResourceProviderIdentity<ResourceKind>,
  references: DocumentReference[],
  label: string
): void {
  const expected = RESOURCE_DOCUMENT_SOURCES[provider.kind];
  if (references.length > 0 && expected === undefined) {
    throw invalidResult(
      label,
      "must not return document references for this resource kind"
    );
  }
  for (const reference of references) {
    if (reference.source !== expected) {
      throw invalidResult(
        label,
        `document references must declare source ${String(expected)}`
      );
    }
  }
}

export interface ParsedProviderQueryResult {
  entries: ContextEntry[];
  references: DocumentReference[];
  completeness: "complete" | "partial";
  issues: ResourceIssue[];
  truncated: boolean;
  nextCursor?: string;
}

/**
 * Validates one provider query result before namespacing or merging. Any
 * invalid entry fails the whole provider result; filtering it into an empty
 * success would hide a contract violation.
 */
export function parseProviderQueryResult(
  provider: ResourceProviderIdentity<ResourceKind>,
  value: unknown,
  label = `provider ${provider.id}`
): ParsedProviderQueryResult {
  return withProviderDetail(provider.id, () => {
    if (!isRecord(value)) {
      throw invalidResult(label, "result must be an object");
    }
    if (!Array.isArray(value.entries)) {
      throw invalidResult(label, "entries must be an array");
    }
    if (!Array.isArray(value.references)) {
      throw invalidResult(label, "references must be an array");
    }
    if (value.entries.length > MAX_PROVIDER_ENTRIES) {
      throw invalidResult(label, "returned too many entries");
    }
    if (value.references.length > MAX_PROVIDER_REFERENCES) {
      throw invalidResult(label, "returned too many references");
    }
    if (typeof value.truncated !== "boolean") {
      throw invalidResult(label, "truncated must be a boolean");
    }
    const entries = value.entries.map((entry, index) =>
      parseEntryValue(entry, `${label}.entries[${index}]`, provider)
    );
    const references = value.references.map((reference, index) =>
      parseReferenceValue(
        reference,
        `${label}.references[${index}]`
      )
    );
    parseReferencesForKind(provider, references, label);
    const issues = parseIssues(provider.id, value.issues, label);
    const nextCursor = parseNextCursor(value.nextCursor, label);
    const canonical = namespaceProviderResult(
      provider,
      entries,
      references
    );
    return {
      entries: canonical.entries,
      references: canonical.references,
      completeness: parseCompleteness(value.completeness, label),
      issues,
      truncated: value.truncated,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}

export function parseProviderReadResult(
  provider: ResourceProviderIdentity<ResourceKind>,
  value: unknown,
  label = `provider ${provider.id}`
): ResourceReadResult {
  return withProviderDetail(provider.id, () => {
    if (!isRecord(value)) {
      throw invalidResult(label, "read result must be an object");
    }
    const ref = parseRefValue(value.ref, `${label}.ref`);
    if (ref.providerId !== provider.id) {
      throw invalidResult(
        label,
        "read result ref must belong to the called provider"
      );
    }
    const entry = parseEntryValue(
      value.entry,
      `${label}.entry`,
      provider
    );
    if (!Array.isArray(value.references)) {
      throw invalidResult(label, "references must be an array");
    }
    if (value.references.length > MAX_PROVIDER_REFERENCES) {
      throw invalidResult(label, "returned too many references");
    }
    const references = value.references.map((reference, index) =>
      parseReferenceValue(
        reference,
        `${label}.references[${index}]`
      )
    );
    parseReferencesForKind(provider, references, label);
    if (typeof value.truncated !== "boolean") {
      throw invalidResult(label, "truncated must be a boolean");
    }
    const nextCursor = parseNextCursor(value.nextCursor, label);
    const canonical = namespaceProviderResult(
      provider,
      [entry],
      references
    );
    return {
      ref,
      entry: canonical.entries[0],
      references: canonical.references,
      truncated: value.truncated,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });
}

function parseUsage(
  value: unknown,
  label: string
): CapabilityDescriptor["usage"] {
  if (!isRecord(value)) {
    throw invalidResult(label, "usage must be an object");
  }
  if (value.type === "guide") {
    if (
      value.relatedTools !== undefined &&
      (!isStringArray(value.relatedTools) ||
        value.relatedTools.length > MAX_RELATED_TOOLS ||
        value.relatedTools.some(
          (tool) => !isNonEmptyString(tool) || tool.length > MAX_TAG_CHARS
        ))
    ) {
      throw invalidResult(
        label,
        "usage.relatedTools must be a bounded string array"
      );
    }
    return {
      type: "guide",
      ...(value.relatedTools === undefined
        ? {}
        : { relatedTools: [...value.relatedTools] }),
    };
  }
  if (value.type === "tool") {
    if (
      !isNonEmptyString(value.executionToolName) ||
      value.executionToolName.length > MAX_DESCRIPTOR_ID_CHARS
    ) {
      throw invalidResult(
        label,
        "usage.executionToolName must be a bounded non-empty string"
      );
    }
    return {
      type: "tool",
      executionToolName: value.executionToolName,
    };
  }
  throw invalidResult(label, "usage.type must be guide or tool");
}

function parseCapabilitySkillRef(
  value: unknown,
  label: string
): NonNullable<CapabilityDescriptor["skillRef"]> {
  if (!isRecord(value)) {
    throw invalidResult(label, "capability descriptor.skillRef must be an object");
  }
  const fields = ["namespace", "skillId", "version", "contentHash"] as const;
  for (const field of fields) {
    if (
      !isNonEmptyString(value[field]) ||
      (value[field] as string).length > MAX_TAG_CHARS
    ) {
      throw invalidResult(
        label,
        `capability descriptor.skillRef.${field} must be a bounded non-empty string`
      );
    }
  }
  return {
    namespace: value["namespace"] as string,
    skillId: value["skillId"] as string,
    version: value["version"] as string,
    contentHash: value["contentHash"] as string,
  };
}

export function parseCapabilityDescriptor(
  provider: CapabilityProvider,
  value: unknown,
  label = `provider ${provider.id}`
): CapabilityDescriptor {
  return withProviderDetail(provider.id, () => {
    if (!isRecord(value)) {
      throw invalidResult(label, "capability descriptor must be an object");
    }
    for (const field of ["id", "ownerId", "name", "description"] as const) {
      if (!isNonEmptyString(value[field])) {
        throw invalidResult(
          label,
          `capability descriptor.${field} must be a non-empty string`
        );
      }
    }
    if (value.ownerId !== provider.id) {
      throw invalidResult(
        label,
        "capability descriptor must not claim another owner"
      );
    }
    if (value.providerId !== undefined && value.providerId !== provider.id) {
      throw invalidResult(
        label,
        "capability descriptor must not claim another provider"
      );
    }
    if (
      typeof value.kind !== "string" ||
      !DESCRIPTOR_KINDS.has(value.kind)
    ) {
      throw invalidResult(label, "capability descriptor has an invalid kind");
    }
    if (
      typeof value.availability !== "string" ||
      !AVAILABILITY_SET.has(value.availability)
    ) {
      throw invalidResult(
        label,
        "capability descriptor has invalid availability"
      );
    }
    if (
      (value.id as string).length > MAX_DESCRIPTOR_ID_CHARS
    ) {
      throw invalidResult(label, "capability descriptor.id is too long");
    }
    if (
      value.version !== undefined &&
      (!isNonEmptyString(value.version) ||
        value.version.length > MAX_TAG_CHARS)
    ) {
      throw invalidResult(
        label,
        "capability descriptor.version must be a bounded non-empty string"
      );
    }
    if ((value.name as string).length > MAX_DESCRIPTOR_NAME_CHARS) {
      throw invalidResult(label, "capability descriptor.name is too long");
    }
    if (
      (value.description as string).length >
      MAX_DESCRIPTOR_DESCRIPTION_CHARS
    ) {
      throw invalidResult(
        label,
        "capability descriptor.description is too long"
      );
    }
    if (
      value.signature !== undefined &&
      (!isNonEmptyString(value.signature) ||
        value.signature.length > MAX_DESCRIPTOR_SIGNATURE_CHARS)
    ) {
      throw invalidResult(
        label,
        "capability descriptor.signature must be a bounded non-empty string"
      );
    }
    if (value.tags !== undefined) {
      if (
        !Array.isArray(value.tags) ||
        value.tags.length > MAX_TAGS ||
        value.tags.some(
          (tag) => !isNonEmptyString(tag) || tag.length > MAX_TAG_CHARS
        )
      ) {
        throw invalidResult(
          label,
          "capability descriptor.tags must be bounded non-empty strings"
        );
      }
    }
    if (
      value.unavailableReason !== undefined &&
      (typeof value.unavailableReason !== "string" ||
        value.unavailableReason.length > MAX_ISSUE_MESSAGE_CHARS)
    ) {
      throw invalidResult(
        label,
        "capability descriptor.unavailableReason is invalid"
      );
    }
    if (
      value.availabilityReason !== undefined &&
      (typeof value.availabilityReason !== "string" ||
        value.availabilityReason.length > MAX_ISSUE_MESSAGE_CHARS ||
        value.availability !== "unknown")
    ) {
      throw invalidResult(
        label,
        "capability descriptor.availabilityReason is invalid"
      );
    }
    const documentRef =
      value.documentRef === undefined
        ? undefined
        : parseRefValue(value.documentRef, `${label}.documentRef`);
    if (documentRef !== undefined && documentRef.providerId !== provider.id) {
      throw invalidResult(
        label,
        "capability descriptor.documentRef must belong to the provider"
      );
    }
    const skillRef =
      value.skillRef === undefined
        ? undefined
        : parseCapabilitySkillRef(value.skillRef, `${label}.skillRef`);
    if (
      skillRef !== undefined &&
      value.version !== undefined &&
      skillRef.version !== value.version
    ) {
      throw invalidResult(
        label,
        "capability descriptor.skillRef.version must match the descriptor"
      );
    }
    if (
      skillRef !== undefined &&
      documentRef !== undefined &&
      skillRef.contentHash !== documentRef.contentHash
    ) {
      throw invalidResult(
        label,
        "capability descriptor.skillRef.contentHash must match documentRef"
      );
    }
    return {
      id: encodeResourceIdentity({
        kind: "entry",
        providerId: provider.id,
        key: value.id as string,
      }),
      ownerId: provider.id,
      providerId: provider.id,
      name: value.name as string,
      description: value.description as string,
      ...(value.signature === undefined
        ? {}
        : { signature: value.signature as string }),
      kind: value.kind as CapabilityDescriptor["kind"],
      availability: value.availability as ToolAvailability,
      ...(value.version === undefined
        ? {}
        : { version: value.version as string }),
      ...(value.tags === undefined
        ? {}
        : { tags: [...(value.tags as string[])] }),
      ...(documentRef === undefined ? {} : { documentRef }),
      ...(skillRef === undefined ? {} : { skillRef }),
      usage: parseUsage(value.usage, label),
      ...(value.unavailableReason === undefined
        ? {}
        : { unavailableReason: value.unavailableReason as string }),
      ...(value.availabilityReason === undefined
        ? {}
        : { availabilityReason: value.availabilityReason as string }),
    };
  });
}

export function parseCapabilityPage(
  provider: CapabilityProvider,
  value: unknown,
  label = `provider ${provider.id}`
): CapabilityPage {
  return withProviderDetail(provider.id, () => {
    if (!isRecord(value)) {
      throw invalidResult(label, "capability page must be an object");
    }
    if (!Array.isArray(value.items)) {
      throw invalidResult(label, "capability page.items must be an array");
    }
    if (value.items.length > MAX_CAPABILITY_ITEMS) {
      throw invalidResult(label, "capability page returns too many items");
    }
    if (typeof value.truncated !== "boolean") {
      throw invalidResult(
        label,
        "capability page.truncated must be a boolean"
      );
    }
    const nextCursor = parseNextCursor(value.nextCursor, label);
    const completeness =
      value.completeness === undefined
        ? undefined
        : parseCompleteness(value.completeness, label);
    const issues =
      value.issues === undefined
        ? undefined
        : parseIssues(provider.id, value.issues, label);
    return {
      items: value.items.map((item, index) =>
        parseCapabilityDescriptor(
          provider,
          item,
          `${label}.items[${index}]`
        )
      ),
      truncated: value.truncated,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      ...(completeness === undefined ? {} : { completeness }),
      ...(issues === undefined ? {} : { issues }),
    };
  });
}

export type ResourceIdentityKind = "entry" | "document" | "reference";

export interface ResourceIdentity {
  kind: ResourceIdentityKind;
  providerId: string;
  key: string;
  version?: string;
  section?: string;

  /** Optional exact content anchor; omitted for identities that cannot supply one. */
  contentHash?: string;

  /** Optional domain resource type encoded with the identity. */
  resourceType?: string;
}

/**
 * Deterministic, reversible encoding. Structured JSON avoids the collision
 * and escaping problems of joining provider ids with separators.
 */
export function encodeResourceIdentity(identity: ResourceIdentity): string {
  if (
    !isNonEmptyString(identity.providerId) ||
    typeof identity.key !== "string" ||
    identity.key.length === 0
  ) {
    throw invalidExtensionInput(
      "resource identity requires a providerId and a non-empty key"
    );
  }
  if (
    identity.contentHash !== undefined &&
    !isNonEmptyString(identity.contentHash)
  ) {
    throw invalidExtensionInput(
      "resource identity contentHash must be a non-empty string"
    );
  }
  if (
    identity.resourceType !== undefined &&
    !isNonEmptyString(identity.resourceType)
  ) {
    throw invalidExtensionInput(
      "resource identity resourceType must be a non-empty string"
    );
  }
  // Emit the legacy 5-element form unless an optional anchor is present, so
  // existing identities stay byte-identical; 6/7-element forms are additive.
  const payload: string[] = [
    identity.kind,
    identity.providerId,
    identity.key,
    identity.version ?? "",
    identity.section ?? "",
  ];
  if (
    identity.contentHash !== undefined ||
    identity.resourceType !== undefined
  ) {
    payload.push(identity.contentHash ?? "");
  }
  if (identity.resourceType !== undefined) {
    payload.push(identity.resourceType);
  }
  return `${IDENTITY_PREFIX}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

export function decodeResourceIdentity(
  value: unknown
): ResourceIdentity | null {
  if (
    typeof value !== "string" ||
    !value.startsWith(IDENTITY_PREFIX)
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(
        value.slice(IDENTITY_PREFIX.length),
        "base64url"
      ).toString("utf8")
    );
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    (parsed.length !== 5 && parsed.length !== 6 && parsed.length !== 7) ||
    !parsed.every((item) => typeof item === "string")
  ) {
    return null;
  }
  const [
    kind,
    providerId,
    key,
    version,
    section,
    contentHash = "",
    resourceType = "",
  ] = parsed as string[];
  if (
    (kind !== "entry" && kind !== "document" && kind !== "reference") ||
    providerId.length === 0 ||
    key.length === 0
  ) {
    return null;
  }
  return {
    kind,
    providerId,
    key,
    ...(version.length === 0 ? {} : { version }),
    ...(section.length === 0 ? {} : { section }),
    ...(contentHash.length === 0 ? {} : { contentHash }),
    ...(resourceType.length === 0 ? {} : { resourceType }),
  };
}

export function encodeDocumentIdentity(
  providerId: string,
  documentId: string
): string {
  return encodeResourceIdentity({
    kind: "document",
    providerId,
    key: documentId,
  });
}

export function encodeReferenceIdentity(
  providerId: string,
  documentId: string,
  version?: string,
  section?: string
): string {
  return encodeResourceIdentity({
    kind: "reference",
    providerId,
    key: documentId,
    ...(version === undefined ? {} : { version }),
    ...(section === undefined ? {} : { section }),
  });
}

export function deriveExecutionBindingKey(
  binding: ExecutionBinding
): string {
  if (!isPlainObject(binding)) {
    throw invalidExtensionInput("execution binding must be an object");
  }
  if (
    !isNonEmptyString(binding.portId) ||
    !isNonEmptyString(binding.scopeId)
  ) {
    throw invalidExtensionInput(
      "execution binding requires portId and scopeId"
    );
  }
  const payload = JSON.stringify([binding.portId, binding.scopeId]);
  return `${BINDING_PREFIX}${Buffer.from(payload, "utf8").toString("base64url")}`;
}

