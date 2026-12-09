/**
 * Cohesive L6.2 Skill discovery facade.
 *
 * Discovery answers what Skills are authorized, what their exact identities
 * and source/status facts are, and whether their declared game-version
 * condition matches the trusted observed version. It never selects a goal or
 * method, resolves dependencies, grants execution, or publishes anything.
 */

import {
  matchGameVersion,
  type GameVersion,
  type SkillRef,
} from "@ludensagent/capabilities/contracts";
import {
  CURSOR_VERSION,
  SORT_VERSION,
  accessDigest,
  catalogFingerprint,
  decodeDiscoveryCursor,
  encodeDiscoveryCursor,
  sameFilters,
  versionDigest,
} from "@ludensagent/capabilities/discovery/cursor";
import type {
  CatalogFingerprintEntry,
  DiscoveryCursorPayload,
  NormalizedDiscoveryFilters,
} from "@ludensagent/capabilities/discovery/cursor";
import {
  invalidDiscoveryInput,
  mapRegistryError,
  SkillDiscoveryError,
} from "@ludensagent/capabilities/discovery/errors";
import {
  compareSkillRefs,
  searchRank,
} from "@ludensagent/capabilities/discovery/matching";
import {
  validateBoolean,
  validateCursor,
  validateLimit,
  validateNamespaces,
  validateQueryString,
  validateSkillKindFilter,
} from "@ludensagent/capabilities/discovery/input";
import {
  boundIssues,
  buildCatalog,
  readCatalogEntry,
  toDiscoveryDocument,
  toDiscoveryItem,
} from "@ludensagent/capabilities/discovery/projection";
import type { HydratedCatalogEntry } from "@ludensagent/capabilities/discovery/projection";
import {
  SKILL_COMPATIBILITY_MODES,
  type SkillCompatibilityMode,
  type SkillDiscovery,
  type SkillDiscoveryContext,
  type SkillDiscoveryDocument,
  type SkillDiscoveryIssue,
  type SkillDiscoveryLimits,
  type SkillDiscoveryListInput,
  type SkillDiscoveryOptions,
  type SkillDiscoveryPage,
  type SkillDiscoveryQuery,
} from "@ludensagent/capabilities/discovery/types";
import type {
  RegistryContext,
  RegistryPermission,
  SkillRegistry,
} from "@ludensagent/capabilities/registry";
import {
  assertKnownKeys,
  deepFreeze,
  readArray,
  readNonEmptyString,
  readPlainObject,
} from "@ludensagent/capabilities/registry/identity";
import { REGISTRY_PERMISSIONS } from "@ludensagent/capabilities/registry/types";

const DEFAULT_MAX_CATALOG_ENTRIES = 1_000;
const DEFAULT_MAX_HYDRATION_CONCURRENCY = 8;
const DEFAULT_MAX_PAGE_SIZE = 50;
const DEFAULT_PAGE_SIZE = 20;
const DEFAULT_MAX_CURSOR_CHARS = 16_384;
const DEFAULT_MAX_DOCUMENT_CHARS = 4_000;
const DEFAULT_MAX_ARTIFACT_CHARS = 4_000;

interface ResolvedLimits {
  readonly maxCatalogEntries: number;
  readonly maxHydrationConcurrency: number;
  readonly maxPageSize: number;
  readonly maxCursorChars: number;
  readonly maxDocumentChars: number;
  readonly maxArtifactChars: number;
}

interface PageRequest {
  readonly kind: "search" | "list";
  readonly filters: NormalizedDiscoveryFilters;
  readonly limit: number;
  readonly cursor: DiscoveryCursorPayload | undefined;
  readonly namespaces: readonly string[] | undefined;
}

function readOptionalVersion(value: unknown): GameVersion | undefined {
  if (value === undefined) {
    return undefined;
  }
  const object = readPlainObject(value, "context.actualGameVersion");
  assertKnownKeys(
    object,
    ["scheme", "value"],
    "context.actualGameVersion",
  );
  return {
    scheme: readNonEmptyString(
      object.scheme,
      "context.actualGameVersion.scheme",
    ),
    value: readNonEmptyString(
      object.value,
      "context.actualGameVersion.value",
    ),
  };
}

function readStringArray(
  value: unknown,
  path: string,
): readonly string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  return readArray(value, path).map((entry, index) =>
    readNonEmptyString(entry, `${path}[${index}]`),
  );
}

function readRegistryContext(value: unknown): RegistryContext {
  // Mirror the Registry's owning-boundary validation so a misspelled trusted
  // field cannot be dropped here and silently widen visibility later.
  const object = readPlainObject(value, "context.registryContext");
  assertKnownKeys(
    object,
    ["actorId", "source", "permissions", "providerId", "readableNamespaces"],
    "context.registryContext",
  );
  const permissions = readArray(
    object.permissions,
    "context.registryContext.permissions",
  ).map((entry: unknown, index: number) => {
    if (
      typeof entry !== "string" ||
      !REGISTRY_PERMISSIONS.includes(entry as RegistryPermission)
    ) {
      throw invalidDiscoveryInput(
        `context.registryContext.permissions[${index}]`,
        "is not a supported permission",
      );
    }
    return entry as RegistryPermission;
  });
  const readableNamespaces = readStringArray(
    object.readableNamespaces,
    "context.registryContext.readableNamespaces",
  );
  return deepFreeze({
    actorId: readNonEmptyString(
      object.actorId,
      "context.registryContext.actorId",
    ),
    source: readNonEmptyString(
      object.source,
      "context.registryContext.source",
    ),
    permissions: [...new Set(permissions)],
    ...(object.providerId === undefined
      ? {}
      : {
          providerId: readNonEmptyString(
            object.providerId,
            "context.registryContext.providerId",
          ),
        }),
    ...(readableNamespaces === undefined ? {} : { readableNamespaces }),
  });
}

function readPositiveInteger(
  value: unknown,
  path: string,
  fallback: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw invalidDiscoveryInput(path, "must be a positive integer");
  }
  return value as number;
}

function resolveLimits(limits: SkillDiscoveryLimits | undefined): ResolvedLimits {
  const object = limits === undefined ? {} : readPlainObject(limits, "limits");
  assertKnownKeys(
    object,
    [
      "maxCatalogEntries",
      "maxHydrationConcurrency",
      "maxPageSize",
      "maxCursorChars",
      "maxDocumentChars",
      "maxArtifactChars",
    ],
    "limits",
  );
  const maxPageSize = readPositiveInteger(
    object.maxPageSize,
    "limits.maxPageSize",
    DEFAULT_MAX_PAGE_SIZE,
  );
  return {
    maxCatalogEntries: readPositiveInteger(
      object.maxCatalogEntries,
      "limits.maxCatalogEntries",
      DEFAULT_MAX_CATALOG_ENTRIES,
    ),
    maxHydrationConcurrency: readPositiveInteger(
      object.maxHydrationConcurrency,
      "limits.maxHydrationConcurrency",
      DEFAULT_MAX_HYDRATION_CONCURRENCY,
    ),
    maxPageSize,
    maxCursorChars: readPositiveInteger(
      object.maxCursorChars,
      "limits.maxCursorChars",
      DEFAULT_MAX_CURSOR_CHARS,
    ),
    maxDocumentChars: readPositiveInteger(
      object.maxDocumentChars,
      "limits.maxDocumentChars",
      DEFAULT_MAX_DOCUMENT_CHARS,
    ),
    maxArtifactChars: readPositiveInteger(
      object.maxArtifactChars,
      "limits.maxArtifactChars",
      DEFAULT_MAX_ARTIFACT_CHARS,
    ),
  };
}

function effectiveNamespaces(
  requested: readonly string[] | undefined,
  trustedScope: readonly string[] | undefined,
): readonly string[] | undefined {
  if (requested === undefined && trustedScope === undefined) {
    return undefined;
  }
  if (requested === undefined) {
    return [...new Set(trustedScope!)].sort();
  }
  if (trustedScope === undefined) {
    return [...new Set(requested)].sort();
  }
  const scope = new Set(trustedScope);
  return [...new Set(requested.filter((entry) => scope.has(entry)))].sort();
}

function validateCompatibilityMode(
  value: unknown,
  path: string,
): SkillCompatibilityMode | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    !SKILL_COMPATIBILITY_MODES.includes(value as SkillCompatibilityMode)
  ) {
    throw invalidDiscoveryInput(
      path,
      `must be one of: ${SKILL_COMPATIBILITY_MODES.join(", ")}`,
    );
  }
  return value as SkillCompatibilityMode;
}

function normalizeFilters(
  kind: "search" | "list",
  input: SkillDiscoveryQuery | SkillDiscoveryListInput,
  trustedScope: readonly string[] | undefined,
): {
  readonly filters: NormalizedDiscoveryFilters;
  readonly namespaces: readonly string[] | undefined;
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw invalidDiscoveryInput("input", "must be an object");
  }
  try {
    assertKnownKeys(
      input as Record<string, unknown>,
      [
        ...(kind === "search" ? ["query"] : []),
        "namespaces",
        "kind",
        "includeCandidates",
        "includeInactive",
        "compatibility",
        "limit",
        "cursor",
      ],
      "input",
    );
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  const query =
    kind === "search"
      ? (validateQueryString(
          (input as SkillDiscoveryQuery).query,
          "input.query",
        ) ?? "")
          .trim()
          .toLowerCase()
      : "";
  const requested = validateNamespaces(input.namespaces, "input.namespaces");
  const namespaces = effectiveNamespaces(requested, trustedScope);
  const skillKind = validateSkillKindFilter(input.kind, "input.kind");
  const includeCandidates =
    validateBoolean(input.includeCandidates, "input.includeCandidates") ??
    false;
  const includeInactive =
    validateBoolean(input.includeInactive, "input.includeInactive") ?? false;
  const compatibility =
    validateCompatibilityMode(
      input.compatibility,
      "input.compatibility",
    ) ?? "compatible_or_unknown";
  return {
    filters: {
      query,
      namespaces: namespaces ?? [],
      skillKind: skillKind ?? null,
      includeCandidates,
      includeInactive,
      compatibility,
    },
    namespaces,
  };
}

/**
 * Apply the trusted namespace scope before the Registry call. The scope is
 * part of the cursor filters, so a continuation cannot widen visibility.
 */
function requestOf(
  kind: "search" | "list",
  input: SkillDiscoveryQuery | SkillDiscoveryListInput,
  context: SkillDiscoveryContext,
  limits: ResolvedLimits,
): PageRequest {
  const { filters, namespaces } = normalizeFilters(
    kind,
    input,
    context.namespaceScope,
  );
  const limit =
    validateLimit(input.limit, "input.limit", limits.maxPageSize) ??
    Math.min(DEFAULT_PAGE_SIZE, limits.maxPageSize);
  const cursorText = validateCursor(
    input.cursor,
    "input.cursor",
    limits.maxCursorChars,
  );
  const cursor =
    cursorText === undefined
      ? undefined
      : decodeDiscoveryCursor(cursorText, limits.maxCursorChars);
  return { kind, filters, limit, cursor, namespaces };
}

function fingerprintEntries(
  entries: readonly HydratedCatalogEntry[],
): CatalogFingerprintEntry[] {
  return entries.map((entry) => ({
    ref: entry.ref,
    kind: entry.kind,
    baseStatus: entry.baseRegistration?.status ?? null,
    releaseId: entry.release?.releaseId ?? null,
    releaseStatus: entry.release?.status ?? null,
    isDefault:
      entry.release !== null &&
      entry.defaultReleaseId === entry.release.releaseId,
    candidateRevision: entry.candidate?.candidate.candidateRevision ?? null,
    candidateStatus: entry.candidate?.status ?? null,
  }));
}

function isUnpromotedCandidate(entry: HydratedCatalogEntry): boolean {
  return entry.kind === "derived" && entry.release === null;
}

function compareCandidatePriority(
  left: HydratedCatalogEntry,
  right: HydratedCatalogEntry,
): number {
  return (
    Number(isUnpromotedCandidate(left)) - Number(isUnpromotedCandidate(right))
  );
}

function orderedEntries(
  entries: readonly HydratedCatalogEntry[],
): HydratedCatalogEntry[] {
  return [...entries].sort(
    (left, right) =>
      compareCandidatePriority(left, right) ||
      compareSkillRefs(left.ref, right.ref),
  );
}

/**
 * `compatible_only` is the strict callable list; `compatible_or_unknown` keeps
 * possibly relevant candidates while marking uncertainty; `all` is for
 * diagnostics. `unknown` is never treated as compatible and `incompatible`
 * is never treated as unknown.
 */
function filterByCompatibility(
  entries: readonly HydratedCatalogEntry[],
  mode: SkillCompatibilityMode,
  actualGameVersion: GameVersion | undefined,
): HydratedCatalogEntry[] {
  if (mode === "all") {
    return [...entries];
  }
  return entries.filter((entry) => {
    const match = matchGameVersion(
      entry.definition.gameVersionRequirement,
      actualGameVersion,
    );
    return mode === "compatible_only"
      ? match.status === "compatible"
      : match.status !== "incompatible";
  });
}

function rankedEntries(
  entries: readonly HydratedCatalogEntry[],
  query: string,
): HydratedCatalogEntry[] {
  return entries
    .map((entry) => ({
      entry,
      rank: searchRank(
        { ref: entry.ref, description: entry.definition.description },
        query,
      ),
    }))
    .filter(
      (item): item is { entry: HydratedCatalogEntry; rank: number } =>
        item.rank !== null,
    )
    .sort((left, right) => {
      if (left.rank <= 2 || right.rank <= 2) {
        return (
          left.rank - right.rank ||
          compareCandidatePriority(left.entry, right.entry) ||
          compareSkillRefs(left.entry.ref, right.entry.ref)
        );
      }
      return (
        Math.floor(left.rank) - Math.floor(right.rank) ||
        compareCandidatePriority(left.entry, right.entry) ||
        left.rank - right.rank ||
        compareSkillRefs(left.entry.ref, right.entry.ref)
      );
    })
    .map((item) => item.entry);
}

function verifyCursor(
  cursor: DiscoveryCursorPayload,
  request: PageRequest,
  expected: {
    readonly access: string;
    readonly version: string;
    readonly fingerprint: string;
    readonly total: number;
  },
): number {
  if (cursor.kind !== request.kind) {
    throw invalidDiscoveryInput(
      "input.cursor",
      "does not belong to this search or list operation",
    );
  }
  if (!sameFilters(cursor.filters, request.filters)) {
    throw invalidDiscoveryInput(
      "input.cursor",
      "does not match this query and filter set",
    );
  }
  if (cursor.accessDigest !== expected.access) {
    throw invalidDiscoveryInput(
      "input.cursor",
      "does not match the current trusted access scope",
    );
  }
  if (cursor.versionDigest !== expected.version) {
    throw new SkillDiscoveryError(
      "stale_cursor",
      "the trusted game version changed; query again",
      { retryable: true },
    );
  }
  if (cursor.catalogFingerprint !== expected.fingerprint) {
    throw new SkillDiscoveryError(
      "stale_cursor",
      "the authorized catalog changed; query again",
      { retryable: true },
    );
  }
  if (cursor.offset > expected.total) {
    throw new SkillDiscoveryError(
      "stale_cursor",
      "the cursor offset no longer exists in the authorized catalog",
      { retryable: true },
    );
  }
  return cursor.offset;
}

interface PageSlice {
  readonly entries: readonly HydratedCatalogEntry[];
  readonly total: number;
  readonly offset: number;
  readonly partial: boolean;
  readonly issues: readonly SkillDiscoveryIssue[];
  readonly access: string;
  readonly version: string;
  readonly fingerprint: string;
  readonly maxCursorChars: number;
  readonly context: SkillDiscoveryContext;
}

function pageOf(request: PageRequest, slice: PageSlice): SkillDiscoveryPage {
  const pageEntries = slice.entries.slice(
    slice.offset,
    slice.offset + request.limit,
  );
  const more = slice.offset + pageEntries.length < slice.total;
  const encoded =
    slice.partial || !more
      ? undefined
      : encodeDiscoveryCursor({
          v: CURSOR_VERSION,
          kind: request.kind,
          filters: request.filters,
          accessDigest: slice.access,
          versionDigest: slice.version,
          catalogFingerprint: slice.fingerprint,
          sortVersion: SORT_VERSION,
          offset: slice.offset + pageEntries.length,
        });
  // The decoder enforces the same bound; never emit a cursor we would reject.
  const nextCursor =
    encoded !== undefined && encoded.length <= slice.maxCursorChars
      ? encoded
      : undefined;
  const cursorDropped = encoded !== undefined && nextCursor === undefined;
  const incomplete = slice.partial || more || cursorDropped;
  return {
    items: pageEntries.map((entry) =>
      toDiscoveryItem(entry, slice.context.actualGameVersion),
    ),
    ...(nextCursor === undefined ? {} : { nextCursor }),
    truncated: incomplete,
    completeness: slice.partial ? "partial" : "complete",
    issues: boundIssues(slice.issues),
  };
}

async function runPage(
  registry: SkillRegistry,
  context: SkillDiscoveryContext,
  limits: ResolvedLimits,
  request: PageRequest,
): Promise<SkillDiscoveryPage> {
  const catalog = await buildCatalog(registry, context.registryContext, {
    namespaces: request.namespaces,
    kind: request.filters.skillKind ?? undefined,
    includeCandidates: request.filters.includeCandidates,
    includeInactive: request.filters.includeInactive,
    maxCatalogEntries: limits.maxCatalogEntries,
    maxHydrationConcurrency: limits.maxHydrationConcurrency,
  });

  const ordered = orderedEntries(catalog.entries);
  const fingerprint = catalogFingerprint(fingerprintEntries(ordered));
  const access = accessDigest(
    context.registryContext,
    context.namespaceScope,
  );
  const version = versionDigest(context.actualGameVersion);
  const compatible = filterByCompatibility(
    ordered,
    request.filters.compatibility,
    context.actualGameVersion,
  );
  const filtered =
    request.kind === "search"
      ? rankedEntries(compatible, request.filters.query)
      : compatible;

  const offset =
    request.cursor === undefined
      ? 0
      : verifyCursor(request.cursor, request, {
          access,
          version,
          fingerprint,
          total: filtered.length,
        });

  return pageOf(request, {
    entries: filtered,
    total: filtered.length,
    offset,
    partial: catalog.issues.length > 0,
    issues: catalog.issues,
    access,
    version,
    fingerprint,
    maxCursorChars: limits.maxCursorChars,
    context,
  });
}

function assertRegistry(registry: unknown): asserts registry is SkillRegistry {
  if (typeof registry !== "object" || registry === null) {
    throw invalidDiscoveryInput("options.registry", "must be a registry");
  }
  const candidate = registry as Record<string, unknown>;
  for (const method of [
    "getExact",
    "getCandidate",
    "listAuthorized",
    "getCatalogRevision",
  ]) {
    if (typeof candidate[method] !== "function") {
      throw invalidDiscoveryInput(
        "options.registry",
        `must provide ${method}()`,
      );
    }
  }
}

/**
 * Create the single discovery facade. The Registry must be opened by the
 * caller; discovery never starts a Session, Run, execution, or game adapter.
 */
export function createSkillDiscovery(
  options: SkillDiscoveryOptions,
): SkillDiscovery {
  if (typeof options !== "object" || options === null) {
    throw invalidDiscoveryInput("options", "must be an object");
  }
  try {
    assertKnownKeys(
      options as unknown as Record<string, unknown>,
      ["registry", "context", "limits"],
      "options",
    );
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  assertRegistry(options.registry);
  const contextObject = options.context as unknown;
  if (
    typeof contextObject !== "object" ||
    contextObject === null ||
    Array.isArray(contextObject)
  ) {
    throw invalidDiscoveryInput("options.context", "must be an object");
  }
  const contextRecord = contextObject as Record<string, unknown>;
  // Reject unknown trusted-context keys. A typo such as `namespaceScopes`
  // must not be dropped and widen the effective scope to everything.
  try {
    assertKnownKeys(
      contextRecord,
      ["registryContext", "actualGameVersion", "namespaceScope"],
      "context",
    );
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  let registryContext: RegistryContext;
  try {
    registryContext = readRegistryContext(contextRecord.registryContext);
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  let actualGameVersion: GameVersion | undefined;
  let namespaceScope: readonly string[] | undefined;
  try {
    actualGameVersion = readOptionalVersion(
      contextRecord.actualGameVersion,
    );
    namespaceScope = readStringArray(
      contextRecord.namespaceScope,
      "context.namespaceScope",
    );
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  const context: SkillDiscoveryContext = deepFreeze({
    registryContext,
    ...(actualGameVersion === undefined ? {} : { actualGameVersion }),
    ...(namespaceScope === undefined
      ? {}
      : { namespaceScope: [...new Set(namespaceScope)].sort() }),
  });
  let limits: ResolvedLimits;
  try {
    limits = resolveLimits(options.limits);
  } catch (error) {
    throw mapRegistryError(error, "invalid_input");
  }
  const registry = options.registry;

  return {
    async search(input) {
      return runPage(
        registry,
        context,
        limits,
        requestOf("search", input, context, limits),
      );
    },

    async list(input) {
      return runPage(
        registry,
        context,
        limits,
        requestOf("list", input, context, limits),
      );
    },

    async read(ref: SkillRef): Promise<SkillDiscoveryDocument | null> {
      // The trusted namespace scope narrows reads as well as listings. An
      // out-of-scope namespace returns null before any Registry read, without
      // revealing whether the definition exists. A ref without a string
      // namespace still reaches the Registry validator and fails as invalid
      // input.
      const namespace = (ref as { readonly namespace?: unknown } | null)
        ?.namespace;
      if (
        context.namespaceScope !== undefined &&
        typeof namespace === "string" &&
        !context.namespaceScope.includes(namespace)
      ) {
        return null;
      }
      let entry: HydratedCatalogEntry | null;
      try {
        entry = await readCatalogEntry(registry, registryContext, ref);
      } catch (error) {
        if (error instanceof SkillDiscoveryError) {
          throw error;
        }
        throw mapRegistryError(error);
      }
      if (entry === null) {
        return null;
      }
      return toDiscoveryDocument(entry, context.actualGameVersion, {
        maxDocumentChars: limits.maxDocumentChars,
        maxArtifactChars: limits.maxArtifactChars,
      });
    },
  };
}
