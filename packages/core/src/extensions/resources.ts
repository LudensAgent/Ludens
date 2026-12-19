import { createHash } from "node:crypto";

import { isCancelled } from "@ludensagent/core/context/abort.ts";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import { ExtensionError, isExtensionError } from "@ludensagent/core/extensions/errors.ts";
import type {
  CapabilityDescriptor,
  CapabilityListInput,
  CapabilityPage,
  CapabilityProvider,
  ResourceAccessContext,
  ResourceCallContext,
  ResourceIssue,
  ResourceKind,
  ResourceProvider,
  ResourceProviderIdentity,
  ResourceQueryInput,
  ResourceQueryLimits,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
  WorldStateSnapshotFieldQuery,
} from "@ludensagent/core/extensions/types.ts";
import {
  invalidExtensionInput,
  parseCapabilityListInput,
  parseCapabilityPage,
  parseProviderQueryResult,
  parseProviderReadResult,
  parseResourceCallContext,
  parseResourceQueryInput,
  parseResourceReadRequest,
  providerMatchesAccess,
  resolveResourceQueryLimits,
  sameAccess,
} from "@ludensagent/core/extensions/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import type { SessionId } from "@ludensagent/core/protocol/ids.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";

const MAX_ISSUES = 32;
const MAX_ISSUE_MESSAGE = 300;
const QUERY_CURSOR_PREFIX = "qcur_";
const CAPABILITY_CURSOR_PREFIX = "ccur_";
const READ_CURSOR_PREFIX = "rcur_";
const DEFAULT_PAGE_SIZE = 4;
const MAX_INPUT_CURSOR_CHARS = 256_000;

export interface ExtensionViewInfo {
  generation: number;
  sessionId: SessionId;
  adapterId?: string;
  worldKey?: string;
  providerIds: readonly string[];
  toolNames: readonly string[];
  catalogRevision: string;
}

/** A committed, immutable provider view captured for one call. */
export interface ResourceView {
  generation: number;
  providers: readonly ResourceProvider[];
  info: ExtensionViewInfo;
}

export interface ResourceService {
  readonly access: ResourceAccessContext;

  /** Trusted wiring helper; the model cannot supply these values. */
  createCallContext(signal?: AbortSignal): ResourceCallContext;

  query(
    input: ResourceQueryInput,
    call: ResourceCallContext,
    /** Trusted first-page snapshot fields supplied by Core. */
    snapshotFields?: readonly WorldStateSnapshotFieldQuery[],
  ): Promise<ResourceQueryResult>;

  read(
    request: ResourceReadRequest,
    call: ResourceCallContext
  ): Promise<ResourceReadResult | null>;

  listCapabilities(
    input: CapabilityListInput,
    call: ResourceCallContext
  ): Promise<CapabilityPage>;
}

export interface ResourceServiceOptions {
  access: ResourceAccessContext;

  /** Committed view getter owned by the extension registry. */
  view: () => ResourceView;

  limits?: Partial<ResourceQueryLimits>;
  clock?: () => number;
  generateRequestId?: () => string;

  /** Runtime availability check for tool-backed capability descriptors. */
  resolveCapability?: (descriptor: CapabilityDescriptor) => CapabilityDescriptor;
}

interface Deadline {
  signal: AbortSignal;
  aborted: Promise<never>;
  cleanup(): void;
}

type ProviderOutcome =
  | {
      kind: "ok";
      provider: ResourceProvider;
      parsed: ReturnType<typeof parseProviderQueryResult>;
    }
  | { kind: "skipped"; provider: ResourceProvider }
  | { kind: "failed"; provider: ResourceProvider; issue: ResourceIssue };

type ListingCapabilityProvider = CapabilityProvider & {
  list: NonNullable<CapabilityProvider["list"]>;
};

type CapabilityOutcome =
  | {
      kind: "ok";
      provider: ListingCapabilityProvider;
      page: CapabilityPage;
    }
  | { kind: "skipped"; provider: ListingCapabilityProvider }
  | { kind: "failed"; provider: ListingCapabilityProvider; issue: ResourceIssue };

function sanitize(value: string): string {
  return value
    .replace(
      /"(password|passwd|token|secret|api[-_]?key|authorization)"\s*:\s*"[^"]*"/gi,
      '"$1":"[redacted]"'
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(
      /(password|passwd|token|secret|api[-_]?key|authorization)\s*[=:]\s*\S+/gi,
      "$1=[redacted]"
    )
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, "//[redacted]@");
}

function bounded(value: string, max = MAX_ISSUE_MESSAGE): string {
  const safe = sanitize(value);
  return safe.length <= max ? safe : `${safe.slice(0, max - 3)}...`;
}

function digest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex")
    .slice(0, 32);
}

function accessDigest(access: ResourceAccessContext): string {
  return digest({
    sessionId: access.sessionId,
    principalKey: access.principalKey,
    binding:
      access.binding === undefined
        ? null
        : {
            adapterId: access.binding.adapterId,
            worldKey: access.binding.worldKey,
            executionBindingKey: access.binding.executionBindingKey,
          },
  });
}

function issue(
  providerId: string,
  code: string,
  retryable: boolean,
  message: string
): ResourceIssue {
  return {
    providerId,
    code,
    retryable,
    message: bounded(message),
  };
}

function failureIssue(
  provider: ResourceProviderIdentity<ResourceKind>,
  error: unknown
): ResourceIssue {
  if (isExtensionError(error)) {
    return issue(
      provider.id,
      error.code,
      error.code === "provider_timeout" ||
        error.code === "provider_unavailable",
      error.message
    );
  }
  return issue(
    provider.id,
    "provider_unavailable",
    true,
    errorMessage(error)
  );
}

function allProvidersFailedError(
  failed: readonly { readonly issue: ResourceIssue }[],
  fallbackMessage: string
): ExtensionError {
  const issues = boundedIssueList(failed.map((item) => item.issue));
  const codes = new Set(failed.map((item) => item.issue.code));
  if (codes.size === 1) {
    const [onlyCode] = codes;
    if (
      onlyCode === "invalid_input" ||
      onlyCode === "stale_resource_view"
    ) {
      const message =
        failed.length === 1
          ? failed[0].issue.message
          : onlyCode === "invalid_input"
            ? "request input or cursor is invalid"
            : "request cursor belongs to a stale view; query again";
      return new ExtensionError(onlyCode, message, { details: { issues } });
    }
  } else if (
    codes.size > 1 &&
    [...codes].every(
      (code) => code === "invalid_input" || code === "stale_resource_view"
    )
  ) {
    return new ExtensionError(
      "invalid_input",
      "request cursor is invalid or stale",
      { details: { issues } }
    );
  }
  return new ExtensionError("provider_unavailable", fallbackMessage, {
    details: { issues },
  });
}

function createDeadline(call: ResourceCallContext): Deadline {
  const controller = new AbortController();
  let callerAborted = false;
  const onCallerAbort = (): void => {
    callerAborted = true;
    controller.abort(call.signal.reason);
  };
  call.signal.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error("resource timeout"));
  }, call.limits.timeoutMs);

  const aborted = new Promise<never>((_resolve, reject) => {
    const fail = (): void => {
      reject(
        callerAborted
          ? new ExtensionError("cancelled", "resource call was cancelled")
          : new ExtensionError(
              "provider_timeout",
              "resource call timed out"
            )
      );
    };
    if (controller.signal.aborted) {
      fail();
      return;
    }
    controller.signal.addEventListener("abort", fail, { once: true });
  });
  // The deadline may fire after every provider already resolved. Attaching a
  // handler keeps that late rejection from becoming an unhandled rejection.
  void aborted.catch(() => undefined);

  return {
    signal: controller.signal,
    aborted,
    cleanup() {
      clearTimeout(timer);
      call.signal.removeEventListener("abort", onCallerAbort);
    },
  };
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (true) {
        const index = next;
        next += 1;
        if (index >= items.length) {
          return;
        }
        results[index] = await run(items[index]);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

function interleave<T>(groups: readonly T[][]): T[] {
  const result: T[] = [];
  const longest = groups.reduce(
    (max, group) => Math.max(max, group.length),
    0
  );
  for (let index = 0; index < longest; index += 1) {
    for (const group of groups) {
      if (index < group.length) {
        result.push(group[index]);
      }
    }
  }
  return result;
}

function dedupeById<T extends { id: string }>(
  items: readonly T[]
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    result.push(item);
  }
  return result;
}

function sameLimits(
  left: Readonly<ResourceQueryLimits>,
  right: Readonly<ResourceQueryLimits>
): boolean {
  return (
    left.maxProviders === right.maxProviders &&
    left.maxConcurrent === right.maxConcurrent &&
    left.maxItems === right.maxItems &&
    left.maxContentChars === right.maxContentChars &&
    left.maxResponseBytes === right.maxResponseBytes &&
    left.maxReadChars === right.maxReadChars &&
    left.timeoutMs === right.timeoutMs
  );
}

function requireCall(
  call: ResourceCallContext,
  access: ResourceAccessContext,
  view: ResourceView,
  limits: Readonly<ResourceQueryLimits>
): ResourceCallContext {
  const parsed = parseResourceCallContext(call);
  if (!sameAccess(parsed.access, access)) {
    throw new ExtensionError(
      "resource_access_denied",
      "resource call access does not match the bound access scope"
    );
  }
  if (!sameLimits(parsed.limits, limits)) {
    throw new ExtensionError(
      "resource_access_denied",
      "resource call limits do not match the bound limits"
    );
  }
  if (parsed.generation !== view.generation) {
    throw new ExtensionError(
      "stale_resource_view",
      "resource call generation is not the committed view"
    );
  }
  if (isCancelled(parsed.signal)) {
    throw new ExtensionError("cancelled", "resource call was cancelled");
  }
  return parsed;
}

function selectProviders(
  view: ResourceView,
  access: ResourceAccessContext,
  source: ResourceKind,
  providerIds: readonly string[] | undefined,
  maxProviders: number
): { selected: ResourceProvider[]; skipped: ResourceProvider[] } {
  const candidates = view.providers.filter(
    (provider) => provider.kind === source
  );
  if (providerIds !== undefined) {
    const byId = new Map(candidates.map((provider) => [provider.id, provider]));
    const selected: ResourceProvider[] = [];
    for (const id of providerIds) {
      const provider = byId.get(id);
      if (provider === undefined) {
        const available = candidates
          .filter((candidate) => providerMatchesAccess(access, candidate))
          .map((candidate) => candidate.id);
        const hint =
          available.length > 0
            ? ` (available ${source} providers: ${available.join(", ")})`
            : ` (no ${source} providers are available in this view)`;
        throw new ExtensionError(
          "provider_not_found",
          `provider ${id} is not a ${source} provider in this view${hint}`
        );
      }
      if (!providerMatchesAccess(access, provider)) {
        throw new ExtensionError(
          "resource_access_denied",
          `provider ${id} is not authorized for this access scope`
        );
      }
      selected.push(provider);
    }
    return {
      selected: selected.slice(0, maxProviders),
      skipped: selected.slice(maxProviders),
    };
  }

  const authorized = candidates.filter((provider) =>
    providerMatchesAccess(access, provider)
  );
  return {
    selected: authorized.slice(0, maxProviders),
    skipped: authorized.slice(maxProviders),
  };
}

function searchProvider(
  provider: ResourceProvider,
  request: ResourceSearchRequest,
  call: ResourceCallContext,
  snapshotFields?: readonly WorldStateSnapshotFieldQuery[],
): Promise<unknown> {
  switch (provider.kind) {
    case "memory":
      return provider.search(request, call);
    case "knowledge":
      return provider.search(request, call);
    case "cognitive":
      return provider.query(request, call);
    case "worldState":
      return provider.getCurrentState(request, call, snapshotFields);
    case "spatial":
      return provider.query(request, call);
    case "capability":
      return provider.search(request, call);
  }
}

function boundedIssueList(issues: readonly ResourceIssue[]): ResourceIssue[] {
  return issues.slice(0, MAX_ISSUES).map((item) => ({
    ...item,
    message: bounded(item.message),
  }));
}

interface QueryCursorPayload {
  v: 1;
  kind: "query";
  source: ResourceKind;
  query: string;
  accessHash: string;
  generation: number;
  catalogRevision: string;
  providerIds: string[];
  providerCursors: Record<string, string>;
}

function encodeQueryCursor(payload: QueryCursorPayload): string {
  return `${QUERY_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

function decodeQueryCursor(value: string): QueryCursorPayload {
  if (!value.startsWith(QUERY_CURSOR_PREFIX)) {
    throw invalidExtensionInput("resource query cursor is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(
        value.slice(QUERY_CURSOR_PREFIX.length),
        "base64url"
      ).toString("utf8")
    );
  } catch {
    throw invalidExtensionInput("resource query cursor is invalid");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    parsed.kind !== "query" ||
    typeof parsed.source !== "string" ||
    typeof parsed.query !== "string" ||
    typeof parsed.accessHash !== "string" ||
    typeof parsed.generation !== "number" ||
    typeof parsed.catalogRevision !== "string" ||
    !Array.isArray(parsed.providerIds) ||
    !parsed.providerIds.every((id) => isNonEmptyString(id)) ||
    !isRecord(parsed.providerCursors)
  ) {
    throw invalidExtensionInput("resource query cursor is invalid");
  }
  const providerCursors: Record<string, string> = {};
  for (const [providerId, cursor] of Object.entries(
    parsed.providerCursors
  )) {
    if (typeof cursor !== "string") {
      throw invalidExtensionInput("resource query cursor is invalid");
    }
    providerCursors[providerId] = cursor;
  }
  return {
    v: 1,
    kind: "query",
    source: parsed.source as ResourceKind,
    query: parsed.query,
    accessHash: parsed.accessHash,
    generation: parsed.generation,
    catalogRevision: parsed.catalogRevision,
    providerIds: [...(parsed.providerIds as string[])],
    providerCursors,
  };
}

interface CapabilityCursorPayload {
  v: 1;
  kind: "capability";
  query?: string;
  tags?: string[];
  accessHash: string;
  generation: number;
  catalogRevision: string;
  providerIds: string[];
  providerCursors: Record<string, string>;
}

function encodeCapabilityCursor(payload: CapabilityCursorPayload): string {
  return `${CAPABILITY_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

function decodeCapabilityCursor(value: string): CapabilityCursorPayload {
  if (!value.startsWith(CAPABILITY_CURSOR_PREFIX)) {
    throw invalidExtensionInput("capability cursor is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(
        value.slice(CAPABILITY_CURSOR_PREFIX.length),
        "base64url"
      ).toString("utf8")
    );
  } catch {
    throw invalidExtensionInput("capability cursor is invalid");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    parsed.kind !== "capability" ||
    typeof parsed.accessHash !== "string" ||
    typeof parsed.generation !== "number" ||
    typeof parsed.catalogRevision !== "string" ||
    !Array.isArray(parsed.providerIds) ||
    !parsed.providerIds.every((id) => isNonEmptyString(id)) ||
    !isRecord(parsed.providerCursors) ||
    (parsed.query !== undefined && typeof parsed.query !== "string") ||
    (parsed.tags !== undefined &&
      (!Array.isArray(parsed.tags) ||
        !parsed.tags.every((tag) => isNonEmptyString(tag))))
  ) {
    throw invalidExtensionInput("capability cursor is invalid");
  }
  const providerCursors: Record<string, string> = {};
  for (const [providerId, cursor] of Object.entries(
    parsed.providerCursors
  )) {
    if (typeof cursor !== "string") {
      throw invalidExtensionInput("capability cursor is invalid");
    }
    providerCursors[providerId] = cursor;
  }
  return {
    v: 1,
    kind: "capability",
    ...(parsed.query === undefined
      ? {}
      : { query: parsed.query as string }),
    ...(parsed.tags === undefined
      ? {}
      : { tags: [...(parsed.tags as string[])] }),
    accessHash: parsed.accessHash,
    generation: parsed.generation,
    catalogRevision: parsed.catalogRevision,
    providerIds: [...(parsed.providerIds as string[])],
    providerCursors,
  };
}

interface ReadCursorPayload {
  v: 1;
  kind: "read";
  providerId: string;
  documentId: string;
  version?: string;
  section?: string;
  contentHash?: string;
  accessHash: string;
  generation: number;
  catalogRevision: string;
  providerCursor: string;
}

function encodeReadCursor(payload: ReadCursorPayload): string {
  return `${READ_CURSOR_PREFIX}${Buffer.from(
    JSON.stringify(payload),
    "utf8"
  ).toString("base64url")}`;
}

function decodeReadCursor(value: string): ReadCursorPayload {
  if (!value.startsWith(READ_CURSOR_PREFIX)) {
    throw invalidExtensionInput("resource read cursor is invalid");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      Buffer.from(
        value.slice(READ_CURSOR_PREFIX.length),
        "base64url"
      ).toString("utf8")
    );
  } catch {
    throw invalidExtensionInput("resource read cursor is invalid");
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    parsed.kind !== "read" ||
    typeof parsed.providerId !== "string" ||
    typeof parsed.documentId !== "string" ||
    typeof parsed.accessHash !== "string" ||
    typeof parsed.generation !== "number" ||
    typeof parsed.catalogRevision !== "string" ||
    typeof parsed.providerCursor !== "string" ||
    (parsed.version !== undefined && typeof parsed.version !== "string") ||
    (parsed.section !== undefined && typeof parsed.section !== "string") ||
    (parsed.contentHash !== undefined &&
      typeof parsed.contentHash !== "string")
  ) {
    throw invalidExtensionInput("resource read cursor is invalid");
  }
  return {
    v: 1,
    kind: "read",
    providerId: parsed.providerId,
    documentId: parsed.documentId,
    accessHash: parsed.accessHash,
    generation: parsed.generation,
    catalogRevision: parsed.catalogRevision,
    providerCursor: parsed.providerCursor,
    ...(parsed.version === undefined
      ? {}
      : { version: parsed.version as string }),
    ...(parsed.section === undefined
      ? {}
      : { section: parsed.section as string }),
    ...(parsed.contentHash === undefined
      ? {}
      : { contentHash: parsed.contentHash as string }),
  };
}

function nextProviderCursors(
  outcomes: readonly ProviderOutcome[]
): Record<string, string> {
  const cursors: Record<string, string> = {};
  for (const outcome of outcomes) {
    if (outcome.kind === "ok") {
      cursors[outcome.provider.id] = outcome.parsed.nextCursor ?? "";
    } else if (outcome.kind === "skipped") {
      cursors[outcome.provider.id] = "";
    }
  }
  return cursors;
}

function hasMorePages(cursors: Record<string, string>): boolean {
  return Object.values(cursors).some((cursor) => cursor.length > 0);
}

function capabilityMatches(
  descriptor: CapabilityDescriptor,
  query: string | undefined,
  tags: readonly string[] | undefined
): boolean {
  if (tags !== undefined && tags.length > 0) {
    const descriptorTags = new Set(
      (descriptor.tags ?? []).map((tag) => tag.toLowerCase())
    );
    if (!tags.every((tag) => descriptorTags.has(tag.toLowerCase()))) {
      return false;
    }
  }
  if (query !== undefined && query.length > 0) {
    const normalized = query.trim().toLowerCase();
    if (normalized.length === 0) {
      return true;
    }
    if (
      descriptor.skillRef !== undefined &&
      descriptor.skillRef.namespace.toLowerCase() === normalized
    ) {
      return true;
    }
    const haystack = [
      descriptor.id,
      descriptor.name,
      descriptor.description,
      ...(descriptor.tags ?? []),
    ]
      .join(" ")
      .toLowerCase();
    if (haystack.includes(normalized)) {
      return true;
    }
    // A provider may already have filtered before paging. Re-applying the
    // whole query as a substring would drop every multi-term match, so the
    // aggregate filter uses the same any-token rule as discovery fallback.
    const terms =
      normalized.match(/[\p{L}\p{N}]+/gu)?.filter((term) => term.length >= 2) ??
      [];
    return terms.some((term) => haystack.includes(term));
  }
  return true;
}

/**
 * Read-only resource service. It only uses the committed view passed at the
 * call entry and never mutates a provider, tool, session, or execution.
 */
export function createResourceService(
  options: ResourceServiceOptions
): ResourceService {
  const access = options.access;
  const limits = resolveResourceQueryLimits(options.limits);
  const clock = options.clock ?? (() => Date.now());
  const generateRequestId =
    options.generateRequestId ?? (() => `res_${clock()}_${Math.random()}`);

  return {
    access,

    createCallContext(signal?: AbortSignal) {
      const view = options.view();
      return {
        access,
        generation: view.generation,
        requestId: generateRequestId(),
        signal: signal ?? new AbortController().signal,
        limits,
      };
    },

    async query(
      input: ResourceQueryInput,
      call: ResourceCallContext,
      snapshotFields?: readonly WorldStateSnapshotFieldQuery[],
    ): Promise<ResourceQueryResult> {
      const parsedInput = parseResourceQueryInput(input);
      const view = options.view();
      const parsedCall = requireCall(call, access, view, limits);
      if (
        parsedInput.cursor !== undefined &&
        parsedInput.cursor.length > MAX_INPUT_CURSOR_CHARS
      ) {
        throw invalidExtensionInput("resource query cursor is too long");
      }
      const cursor =
        parsedInput.cursor === undefined
          ? undefined
          : decodeQueryCursor(parsedInput.cursor);
      if (cursor !== undefined) {
        if (
          cursor.source !== parsedInput.source ||
          cursor.query !== parsedInput.query ||
          cursor.accessHash !== accessDigest(parsedCall.access)
        ) {
          const mismatch =
            cursor.source !== parsedInput.source
              ? "source changed"
              : cursor.query !== parsedInput.query
                ? "query changed"
                : "access scope changed";
          throw invalidExtensionInput(
            `resource query cursor does not match this query (${mismatch}; keep the exact same source and query to paginate, or omit cursor to start a new query)`
          );
        }
        if (
          cursor.generation !== view.generation ||
          cursor.catalogRevision !== view.info.catalogRevision
        ) {
          throw new ExtensionError(
            "stale_resource_view",
            "resource query cursor belongs to another view generation"
          );
        }
        if (
          parsedInput.providerIds !== undefined &&
          !sameStringArray(parsedInput.providerIds, cursor.providerIds)
        ) {
          throw invalidExtensionInput(
            "resource query cursor does not match the provider selection"
          );
        }
      }

      const providerIds = cursor?.providerIds ?? parsedInput.providerIds;
      const { selected, skipped } = selectProviders(
        view,
        parsedCall.access,
        parsedInput.source,
        providerIds,
        parsedCall.limits.maxProviders
      );
      if (selected.length === 0) {
        throw new ExtensionError(
          "provider_not_found",
          `no authorized ${parsedInput.source} provider is available`
        );
      }

      const perProvider = Math.max(
        1,
        Math.floor(parsedCall.limits.maxItems / selected.length)
      );
      const pageLimit = Math.min(
        parsedInput.limit ?? DEFAULT_PAGE_SIZE,
        perProvider
      );
      const deadline = createDeadline(parsedCall);
      let outcomes: ProviderOutcome[];
      try {
        outcomes = await mapConcurrent(
          selected,
          parsedCall.limits.maxConcurrent,
          async (provider) => {
            const previousCursor = cursor?.providerCursors[provider.id];
            if (previousCursor === "") {
              return { kind: "skipped", provider } as const;
            }
            const request: ResourceSearchRequest = {
              query: parsedInput.query,
              limit: pageLimit,
              signal: deadline.signal,
              ...(previousCursor === undefined
                ? {}
                : { cursor: previousCursor }),
            };
            try {
              const raw = await Promise.race([
                searchProvider(provider, request, {
                  ...parsedCall,
                  signal: deadline.signal,
                }, cursor === undefined ? snapshotFields : undefined),
                deadline.aborted,
              ]);
              return {
                kind: "ok",
                provider,
                parsed: parseProviderQueryResult(provider, raw),
              } as const;
            } catch (error) {
              if (isExtensionError(error) && error.code === "cancelled") {
                throw error;
              }
              return {
                kind: "failed",
                provider,
                issue: failureIssue(provider, error),
              } as const;
            }
          }
        );
      } finally {
        deadline.cleanup();
      }

      if (isCancelled(parsedCall.signal)) {
        throw new ExtensionError("cancelled", "resource query was cancelled");
      }

      const ok = outcomes.filter(
        (outcome): outcome is Extract<ProviderOutcome, { kind: "ok" }> =>
          outcome.kind === "ok"
      );
      const failed = outcomes.filter(
        (outcome): outcome is Extract<ProviderOutcome, { kind: "failed" }> =>
          outcome.kind === "failed"
      );
      const skippedByCursor = outcomes.filter(
        (outcome) => outcome.kind === "skipped"
      ).length;

      if (ok.length === 0 && skippedByCursor < selected.length) {
        throw allProvidersFailedError(
          failed,
          `all ${parsedInput.source} providers failed`
        );
      }

      const canonical = ok.map((outcome) => ({
        provider: outcome.provider,
        entries: outcome.parsed.entries,
        references: outcome.parsed.references,
      }));
      const entryProviders = new Map<string, string>();
      for (const group of canonical) {
        for (const entry of group.entries) {
          entryProviders.set(entry.id, group.provider.id);
        }
      }
      const merged = dedupeById(
        interleave(canonical.map((group) => group.entries))
      );

      const accepted: ContextEntry[] = [];
      let acceptedChars = 0;
      let cut = false;
      for (const entry of merged) {
        if (accepted.length >= parsedCall.limits.maxItems) {
          cut = true;
          break;
        }
        if (
          acceptedChars + entry.content.length >
          parsedCall.limits.maxContentChars
        ) {
          cut = true;
          break;
        }
        accepted.push(entry);
        acceptedChars += entry.content.length;
      }

      // References are only evidence for accepted entries. The linkage rule
      // mirrors P3/P7: a reference is retained when an accepted entry names
      // the same document (source + sourceId) or explicitly lists the
      // document identity in its references (associated documents).
      const recomputeReferences = (): void => {
        const retainedProviderIds = new Set(
          accepted
            .map((entry) => entryProviders.get(entry.id))
            .filter((id): id is string => id !== undefined)
        );
        references = dedupeById(
          canonical
            .filter((group) => retainedProviderIds.has(group.provider.id))
            .flatMap((group) => group.references)
            .filter((reference) =>
              accepted.some(
                (entry) =>
                  (entry.source === reference.source &&
                    entry.sourceId === reference.documentId) ||
                  entry.references?.includes(reference.documentId) === true
              )
            )
        );
      };
      let references: DocumentReference[] = [];
      recomputeReferences();

      const issues: ResourceIssue[] = [
        ...failed.map((item) => item.issue),
        ...skipped.map((provider) =>
          issue(
            provider.id,
            "provider_not_queried",
            false,
            "provider was not queried because the provider limit was reached"
          )
        ),
        ...ok.flatMap((outcome) => outcome.parsed.issues),
      ];
      for (const outcome of ok) {
        if (outcome.parsed.completeness === "partial") {
          issues.push(
            issue(
              outcome.provider.id,
              "provider_partial",
              true,
              "provider returned a partial result"
            )
          );
          break;
        }
      }

      let truncated =
        cut ||
        skipped.length > 0 ||
        ok.some(
          (outcome) =>
            outcome.parsed.truncated ||
            outcome.parsed.nextCursor !== undefined
        );

      const partial =
        failed.length > 0 ||
        skipped.length > 0 ||
        ok.some((outcome) => outcome.parsed.completeness === "partial");

      let nextCursor: string | undefined;
      if (!cut && skipped.length === 0) {
        const providerCursors = nextProviderCursors(outcomes);
        if (hasMorePages(providerCursors)) {
          nextCursor = encodeQueryCursor({
            v: 1,
            kind: "query",
            source: parsedInput.source,
            query: parsedInput.query,
            accessHash: accessDigest(parsedCall.access),
            generation: view.generation,
            catalogRevision: view.info.catalogRevision,
            providerIds: selected.map((provider) => provider.id),
            providerCursors,
          });
        }
      }

      // Validated provider cursors keep the emitted cursor below the input
      // cap; this guard protects future cap changes and is intentionally
      // defensive.
      if (
        nextCursor !== undefined &&
        nextCursor.length > MAX_INPUT_CURSOR_CHARS
      ) {
        nextCursor = undefined;
        truncated = true;
      }

      const responseBudget = (): number =>
        Buffer.byteLength(
          JSON.stringify({
            entries: accepted,
            references,
            completeness: partial ? "partial" : "complete",
            issues: boundedIssueList(issues),
            truncated,
            ...(nextCursor === undefined ? {} : { nextCursor }),
          }),
          "utf8"
        );
      let budgetTrimmed = false;
      if (responseBudget() > parsedCall.limits.maxResponseBytes) {
        truncated = true;
        issues.push(
          issue(
            "resource_service",
            "query_budget_exceeded",
            false,
            "aggregated response exceeded the response byte budget"
          )
        );
        while (
          responseBudget() > parsedCall.limits.maxResponseBytes &&
          accepted.length > 0
        ) {
          accepted.pop();
          budgetTrimmed = true;
          recomputeReferences();
        }
      }
      if (
        (budgetTrimmed ||
          responseBudget() > parsedCall.limits.maxResponseBytes) &&
        nextCursor !== undefined
      ) {
        nextCursor = undefined;
        truncated = true;
      }

      return {
        entries: accepted,
        references,
        completeness: partial ? "partial" : "complete",
        issues: boundedIssueList(issues),
        truncated,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },

    async read(
      request: ResourceReadRequest,
      call: ResourceCallContext
    ): Promise<ResourceReadResult | null> {
      const parsedRequest = parseResourceReadRequest(request);
      const view = options.view();
      const parsedCall = requireCall(call, access, view, limits);
      const provider = view.providers.find(
        (candidate) => candidate.id === parsedRequest.ref.providerId
      );
      if (provider === undefined) {
        const available = view.providers
          .filter((candidate) => providerMatchesAccess(parsedCall.access, candidate))
          .map((candidate) => candidate.id);
        const hint =
          available.length > 0
            ? ` (available providers: ${available.join(", ")})`
            : "";
        throw new ExtensionError(
          "provider_not_found",
          `provider ${parsedRequest.ref.providerId} is not in this view${hint}`
        );
      }
      if (!providerMatchesAccess(parsedCall.access, provider)) {
        throw new ExtensionError(
          "resource_access_denied",
          `provider ${provider.id} is not authorized for this access scope`
        );
      }
      if (
        (provider.kind !== "knowledge" &&
          provider.kind !== "memory" &&
          provider.kind !== "capability" &&
          provider.kind !== "spatial" &&
          provider.kind !== "cognitive") ||
        typeof provider.read !== "function"
      ) {
        throw new ExtensionError(
          "unsupported_operation",
          `provider ${provider.id} does not support exact reads`
        );
      }

      if (
        parsedRequest.cursor !== undefined &&
        parsedRequest.cursor.length > MAX_INPUT_CURSOR_CHARS
      ) {
        throw invalidExtensionInput("resource read cursor is too long");
      }
      let providerCursor: string | undefined;
      let cursorVersion: string | undefined;
      let cursorSection: string | undefined;
      let cursorContentHash: string | undefined;
      if (parsedRequest.cursor !== undefined) {
        const cursor = decodeReadCursor(parsedRequest.cursor);
        if (
          cursor.providerId !== parsedRequest.ref.providerId ||
          cursor.documentId !== parsedRequest.ref.documentId ||
          cursor.accessHash !== accessDigest(parsedCall.access) ||
          (cursor.version !== undefined &&
            parsedRequest.ref.version !== undefined &&
            cursor.version !== parsedRequest.ref.version) ||
          (cursor.section !== undefined &&
            parsedRequest.ref.section !== undefined &&
            cursor.section !== parsedRequest.ref.section) ||
          (cursor.contentHash !== undefined &&
            parsedRequest.ref.contentHash !== undefined &&
            cursor.contentHash !== parsedRequest.ref.contentHash)
        ) {
          throw invalidExtensionInput(
            "resource read cursor does not match this read"
          );
        }
        if (
          cursor.generation !== view.generation ||
          cursor.catalogRevision !== view.info.catalogRevision
        ) {
          throw new ExtensionError(
            "stale_resource_view",
            "resource read cursor belongs to another view"
          );
        }
        providerCursor = cursor.providerCursor;
        cursorVersion = cursor.version;
        cursorSection = cursor.section;
        cursorContentHash = cursor.contentHash;
      }
      if (
        parsedRequest.mode === "exact" &&
        parsedRequest.ref.version === undefined &&
        parsedRequest.ref.contentHash === undefined
      ) {
        throw invalidExtensionInput(
          "exact read requires a version or contentHash anchor"
        );
      }

      const deadline = createDeadline(parsedCall);
      let raw: unknown;
      try {
        raw = await Promise.race([
          provider.read(
            {
              ref: parsedRequest.ref,
              mode: parsedRequest.mode,
              ...(providerCursor === undefined
                ? {}
                : { cursor: providerCursor }),
            },
            {
              ...parsedCall,
              signal: deadline.signal,
            }
          ),
          deadline.aborted,
        ]);
      } catch (error) {
        if (isExtensionError(error) && error.code === "cancelled") {
          throw error;
        }
        if (isExtensionError(error)) {
          throw new ExtensionError(error.code, bounded(error.message), {
            cause: error,
          });
        }
        throw new ExtensionError(
          "provider_unavailable",
          bounded(errorMessage(error)),
          { cause: error }
        );
      } finally {
        deadline.cleanup();
      }
      if (isCancelled(parsedCall.signal)) {
        throw new ExtensionError("cancelled", "resource read was cancelled");
      }
      if (raw === null) {
        return null;
      }
      if (raw === undefined) {
        throw new ExtensionError(
          "provider_invalid_result",
          `provider ${provider.id} returned no read result`,
          { details: { providerId: provider.id } }
        );
      }
      const parsed = parseProviderReadResult(provider, raw);
      if (parsed.ref.documentId !== parsedRequest.ref.documentId) {
        throw new ExtensionError(
          "provider_invalid_result",
          `provider ${provider.id} returned a different document`
        );
      }
      if (
        (cursorVersion !== undefined &&
          parsed.ref.version !== undefined &&
          parsed.ref.version !== cursorVersion) ||
        (cursorSection !== undefined &&
          parsed.ref.section !== undefined &&
          parsed.ref.section !== cursorSection) ||
        (cursorContentHash !== undefined &&
          parsed.ref.contentHash !== undefined &&
          parsed.ref.contentHash !== cursorContentHash)
      ) {
        throw new ExtensionError(
          "resource_version_changed",
          "read cursor page belongs to a different document version",
          { details: { providerId: provider.id } }
        );
      }
      if (parsedRequest.mode === "exact") {
        const changed =
          (parsedRequest.ref.version !== undefined &&
            parsed.ref.version !== parsedRequest.ref.version) ||
          (parsedRequest.ref.section !== undefined &&
            parsed.ref.section !== parsedRequest.ref.section) ||
          (parsedRequest.ref.contentHash !== undefined &&
            parsed.ref.contentHash !== parsedRequest.ref.contentHash);
        if (changed) {
          throw new ExtensionError(
            "resource_version_changed",
            `document ${parsedRequest.ref.documentId} is no longer available at the requested version`,
            { details: { providerId: provider.id } }
          );
        }
      }

      const entry = parsed.entry;
      let content = entry.content;
      let truncated = parsed.truncated;
      let references = parsed.references;
      let nextCursor: string | undefined;
      if (parsed.nextCursor !== undefined) {
        nextCursor = encodeReadCursor({
          v: 1,
          kind: "read",
          providerId: provider.id,
          documentId: parsed.ref.documentId,
          ...(parsed.ref.version === undefined
            ? {}
            : { version: parsed.ref.version }),
          ...(parsed.ref.section === undefined
            ? {}
            : { section: parsed.ref.section }),
          ...(parsed.ref.contentHash === undefined
            ? {}
            : { contentHash: parsed.ref.contentHash }),
          accessHash: accessDigest(parsedCall.access),
          generation: view.generation,
          catalogRevision: view.info.catalogRevision,
          providerCursor: parsed.nextCursor,
        });
      }
      if (content.length > parsedCall.limits.maxReadChars) {
        const marker = "\n[truncated]";
        content =
          parsedCall.limits.maxReadChars > marker.length
            ? `${content.slice(
                0,
                parsedCall.limits.maxReadChars - marker.length
              )}${marker}`
            : content.slice(0, parsedCall.limits.maxReadChars);
        truncated = true;
        // The provider cursor would resume at a provider page boundary, not at
        // the truncation point, so it cannot be used honestly.
        nextCursor = undefined;
      }

      const buildEntry = () => ({
        ...entry,
        content,
        ...(content === entry.content
          ? {}
          : {
              metadata: {
                ...(entry.metadata ?? {}),
                resourceExcerpt: true,
              },
            }),
      });
      const readSize = (): number =>
        Buffer.byteLength(
          JSON.stringify({
            ref: parsed.ref,
            entry: buildEntry(),
            references,
            truncated,
            ...(nextCursor === undefined ? {} : { nextCursor }),
          }),
          "utf8"
        );
      while (
        readSize() > parsedCall.limits.maxResponseBytes &&
        references.length > 0
      ) {
        references = references.slice(0, -1);
        truncated = true;
      }
      while (
        readSize() > parsedCall.limits.maxResponseBytes &&
        content.length > 0
      ) {
        content = content.slice(0, Math.max(0, content.length - 64));
        truncated = true;
        nextCursor = undefined;
      }
      if (
        readSize() > parsedCall.limits.maxResponseBytes &&
        nextCursor !== undefined
      ) {
        nextCursor = undefined;
        truncated = true;
      }

      return {
        ref: parsed.ref,
        entry: buildEntry(),
        references,
        truncated,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },

    async listCapabilities(
      input: CapabilityListInput,
      call: ResourceCallContext
    ): Promise<CapabilityPage> {
      const parsedInput = parseCapabilityListInput(input);
      const view = options.view();
      const parsedCall = requireCall(call, access, view, limits);
      if (
        parsedInput.cursor !== undefined &&
        parsedInput.cursor.length > MAX_INPUT_CURSOR_CHARS
      ) {
        throw invalidExtensionInput("capability cursor is too long");
      }
      const cursor =
        parsedInput.cursor === undefined
          ? undefined
          : decodeCapabilityCursor(parsedInput.cursor);
      if (cursor !== undefined) {
        if (
          cursor.accessHash !== accessDigest(parsedCall.access) ||
          (parsedInput.query !== undefined &&
            cursor.query !== parsedInput.query) ||
          (parsedInput.tags !== undefined &&
            !sameStringArray(parsedInput.tags, cursor.tags ?? []))
        ) {
          throw invalidExtensionInput(
            "capability cursor does not match this listing"
          );
        }
        if (
          cursor.generation !== view.generation ||
          cursor.catalogRevision !== view.info.catalogRevision
        ) {
          throw new ExtensionError(
            "stale_resource_view",
            "capability cursor belongs to another view generation"
          );
        }
      }

      const providerIds = cursor?.providerIds;
      const candidates = view.providers.filter(
        (provider): provider is ListingCapabilityProvider =>
          provider.kind === "capability" &&
          typeof provider.list === "function" &&
          providerMatchesAccess(parsedCall.access, provider)
      );
      let selected = candidates;
      if (providerIds !== undefined) {
        const byId = new Map(
          candidates.map((provider) => [provider.id, provider])
        );
        selected = [];
        for (const id of providerIds) {
          const provider = byId.get(id);
          if (provider === undefined) {
            throw new ExtensionError(
              "provider_not_found",
              `capability provider ${id} is not available`
            );
          }
          selected.push(provider);
        }
      }
      const skipped = selected.slice(parsedCall.limits.maxProviders);
      selected = selected.slice(0, parsedCall.limits.maxProviders);
      if (selected.length === 0) {
        throw new ExtensionError(
          "unsupported_operation",
          "no capability provider supports a bounded catalog listing"
        );
      }

      const perProvider = Math.max(
        1,
        Math.floor(parsedCall.limits.maxItems / selected.length)
      );
      const pageLimit = Math.min(
        parsedInput.limit ?? DEFAULT_PAGE_SIZE,
        perProvider
      );
      // The provider filters before paging when it understands the query; the
      // aggregate still applies the same filter so providers that do not are
      // never widened by it.
      const listingQuery = parsedInput.query ?? cursor?.query;
      const deadline = createDeadline(parsedCall);
      let outcomes: CapabilityOutcome[];
      try {
        outcomes = await mapConcurrent(
          selected,
          parsedCall.limits.maxConcurrent,
          async (provider) => {
            const previousCursor = cursor?.providerCursors[provider.id];
            if (previousCursor === "") {
              return { kind: "skipped", provider } as const;
            }
            try {
              const raw = await Promise.race([
                provider.list(
                  {
                    limit: pageLimit,
                    ...(previousCursor === undefined
                      ? {}
                      : { cursor: previousCursor }),
                    ...(listingQuery === undefined
                      ? {}
                      : { query: listingQuery }),
                  },
                  { ...parsedCall, signal: deadline.signal }
                ),
                deadline.aborted,
              ]);
              const page = parseCapabilityPage(provider, raw);
              const resolve = options.resolveCapability;
              return {
                kind: "ok",
                provider,
                page:
                  resolve === undefined
                    ? page
                    : {
                        ...page,
                        items: page.items.map(resolve),
                      },
              } as const;
            } catch (error) {
              if (isExtensionError(error) && error.code === "cancelled") {
                throw error;
              }
              return {
                kind: "failed",
                provider,
                issue: failureIssue(provider, error),
              } as const;
            }
          }
        );
      } finally {
        deadline.cleanup();
      }

      if (isCancelled(parsedCall.signal)) {
        throw new ExtensionError(
          "cancelled",
          "capability listing was cancelled"
        );
      }

      const ok = outcomes.filter(
        (outcome): outcome is Extract<CapabilityOutcome, { kind: "ok" }> =>
          outcome.kind === "ok"
      );
      const failed = outcomes.filter(
        (outcome): outcome is Extract<CapabilityOutcome, { kind: "failed" }> =>
          outcome.kind === "failed"
      );
      if (ok.length === 0 && failed.length > 0) {
        throw allProvidersFailedError(failed, "all capability providers failed");
      }

      const effectiveQuery = parsedInput.query ?? cursor?.query;
      const effectiveTags = parsedInput.tags ?? cursor?.tags;
      const merged = dedupeById(
        interleave(
          ok.map((outcome) =>
            outcome.page.items.filter((descriptor) =>
              capabilityMatches(descriptor, effectiveQuery, effectiveTags)
            )
          )
        )
      );
      const accepted = merged.slice(0, parsedCall.limits.maxItems);
      const cut = merged.length > accepted.length;
      const issues: ResourceIssue[] = [
        ...failed.map((item) => item.issue),
        ...skipped.map((provider) =>
          issue(
            provider.id,
            "provider_not_queried",
            false,
            "provider was not queried because the provider limit was reached"
          )
        ),
        ...ok.flatMap((outcome) => outcome.page.issues ?? []),
      ];
      for (const outcome of ok) {
        if (outcome.page.completeness === "partial") {
          issues.push(
            issue(
              outcome.provider.id,
              "provider_partial",
              true,
              "provider returned a partial catalog"
            )
          );
          break;
        }
      }
      let truncated =
        cut ||
        skipped.length > 0 ||
        ok.some(
          (outcome) =>
            outcome.page.truncated || outcome.page.nextCursor !== undefined
        );

      let nextCursor: string | undefined;
      if (!cut && skipped.length === 0) {
        const providerCursors: Record<string, string> = {};
        for (const outcome of outcomes) {
          if (outcome.kind === "ok") {
            providerCursors[outcome.provider.id] =
              outcome.page.nextCursor ?? "";
          } else if (outcome.kind === "skipped") {
            providerCursors[outcome.provider.id] = "";
          }
        }
        if (hasMorePages(providerCursors)) {
          nextCursor = encodeCapabilityCursor({
            v: 1,
            kind: "capability",
            ...(effectiveQuery === undefined
              ? {}
              : { query: effectiveQuery }),
            ...(effectiveTags === undefined
              ? {}
              : { tags: [...effectiveTags] }),
            accessHash: accessDigest(parsedCall.access),
            generation: view.generation,
            catalogRevision: view.info.catalogRevision,
            providerIds: selected.map((provider) => provider.id),
            providerCursors,
          });
        }
      }

      // See the query path: the emitted capability cursor is bounded by
      // validated provider cursors; this is a defensive future-proof guard.
      if (
        nextCursor !== undefined &&
        nextCursor.length > MAX_INPUT_CURSOR_CHARS
      ) {
        nextCursor = undefined;
        truncated = true;
      }

      const pageCompleteness =
        failed.length > 0 ||
        skipped.length > 0 ||
        ok.some((outcome) => outcome.page.completeness === "partial")
          ? "partial"
          : "complete";
      let pageTruncated = truncated;
      let budgetTrimmed = false;
      const pageSize = (): number =>
        Buffer.byteLength(
          JSON.stringify({
            items: accepted,
            completeness: pageCompleteness,
            truncated: pageTruncated,
            issues: boundedIssueList(issues),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          }),
          "utf8"
        );
      while (
        pageSize() > parsedCall.limits.maxResponseBytes &&
        accepted.length > 0
      ) {
        accepted.pop();
        pageTruncated = true;
        budgetTrimmed = true;
      }
      if (
        (budgetTrimmed ||
          pageSize() > parsedCall.limits.maxResponseBytes) &&
        nextCursor !== undefined
      ) {
        nextCursor = undefined;
        pageTruncated = true;
      }

      return {
        items: accepted,
        completeness: pageCompleteness,
        issues: boundedIssueList(issues),
        truncated: pageTruncated,
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
  };
}

function sameStringArray(
  left: readonly string[],
  right: readonly string[]
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}
