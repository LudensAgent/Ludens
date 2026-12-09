import {
  isNonEmptyString,
  isPositiveInteger,
  isRecord,
  isStringArray,
} from "@ludensagent/core/protocol/guards.ts";
import { ToolPackageError } from "@ludensagent/core/tool-packages/errors.ts";
import { defineToolPackage } from "@ludensagent/core/tool-packages/manifest.ts";
import {
  TOOL_PACKAGE_LIMITS,
  type ToolPackage,
  type ToolPackageAvailability,
  type ToolPackageCatalog,
  type ToolPackageCatalogLimits,
  type ToolPackageCatalogOptions,
  type ToolPackageCatalogView,
  type ToolPackageDiscoveryItem,
  type ToolPackageDiscoveryResult,
  type ToolPackageMatch,
  type ToolPackageReadResult,
  type ToolPackageDocumentSection,
} from "@ludensagent/core/tool-packages/types.ts";

export const DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS = {
  pageSize: 5,
  maxPageSize: 20,
  maxReadChars: 4_000,
  maxQueryChars: 200,
  maxDiscoveryResponseChars: 8_000,
} as const satisfies ToolPackageCatalogLimits;

const EMPTY_RESULT_HINT =
  "No matching tool packages. Try a package id, title, description, tag, or tool name query.";

/**
 * Keeps the configured budget large enough for ordinary entries. An escaped
 * single entry may still exceed it; that case returns an explicit
 * `budget_exceeded` instead of silently overrunning.
 */
const MIN_DISCOVERY_RESPONSE_CHARS = 4_096;

function fail(code: ToolPackageError["code"], message: string): never {
  throw new ToolPackageError(code, message);
}

function invalidReference(message: string): never {
  fail("invalid_reference", message);
}

function compareIds(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeRegistry(
  value: unknown,
  label: string,
  code: "invalid_configuration" | "invalid_reference"
): ToolPackageCatalogView["registry"] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || typeof value.get !== "function") {
    fail(code, `${label} must provide get()`);
  }
  return value as unknown as ToolPackageCatalogView["registry"];
}

function normalizeView(
  value: unknown,
  defaultRegistry: ToolPackageCatalogView["registry"] | undefined
): ToolPackageCatalogView | undefined {
  if (value === undefined) {
    return defaultRegistry === undefined
      ? undefined
      : { registry: defaultRegistry };
  }
  if (!isRecord(value)) {
    invalidReference("catalog view must be an object");
  }
  if (
    value.activePackageIds !== undefined &&
    !isStringArray(value.activePackageIds)
  ) {
    invalidReference("catalog view.activePackageIds must be a string array");
  }
  const registry =
    value.registry === undefined
      ? defaultRegistry
      : normalizeRegistry(
          value.registry,
          "catalog view.registry",
          "invalid_reference"
        );
  return {
    ...(registry === undefined ? {} : { registry }),
    ...(value.activePackageIds === undefined
      ? {}
      : { activePackageIds: [...value.activePackageIds] }),
  };
}

function resolveOptions(value: unknown): {
  limits: ToolPackageCatalogLimits;
  registry?: ToolPackageCatalogView["registry"];
} {
  if (value === undefined) {
    return { limits: { ...DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS } };
  }
  if (!isRecord(value)) {
    fail("invalid_configuration", "catalog options must be an object");
  }
  const registry = normalizeRegistry(
    value.registry,
    "catalog options.registry",
    "invalid_configuration"
  );
  return {
    limits: resolveLimits(value.limits),
    ...(registry === undefined ? {} : { registry }),
  };
}

function resolveLimits(value: unknown): ToolPackageCatalogLimits {
  if (value === undefined) {
    return { ...DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS };
  }
  if (!isRecord(value)) {
    fail("invalid_configuration", "catalog limits must be an object");
  }
  const pageSize =
    value.pageSize ?? DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS.pageSize;
  const maxPageSize =
    value.maxPageSize ?? DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS.maxPageSize;
  const maxReadChars =
    value.maxReadChars ?? DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS.maxReadChars;
  const maxQueryChars =
    value.maxQueryChars ?? DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS.maxQueryChars;
  const maxDiscoveryResponseChars =
    value.maxDiscoveryResponseChars ??
    DEFAULT_TOOL_PACKAGE_CATALOG_LIMITS.maxDiscoveryResponseChars;
  if (
    !isPositiveInteger(pageSize) ||
    !isPositiveInteger(maxPageSize) ||
    !isPositiveInteger(maxReadChars) ||
    !isPositiveInteger(maxQueryChars) ||
    !isPositiveInteger(maxDiscoveryResponseChars)
  ) {
    fail(
      "invalid_configuration",
      "catalog limits must be positive integers"
    );
  }
  if (pageSize > maxPageSize) {
    fail(
      "invalid_configuration",
      "catalog limits.pageSize must not exceed maxPageSize"
    );
  }
  if (maxDiscoveryResponseChars < MIN_DISCOVERY_RESPONSE_CHARS) {
    fail(
      "invalid_configuration",
      `catalog limits.maxDiscoveryResponseChars must be at least ${MIN_DISCOVERY_RESPONSE_CHARS}`
    );
  }
  // JSON escaping can expand one query character to six. The empty-result
  // envelope must fit even when every query character is escaped.
  if (maxQueryChars * 6 + 512 > maxDiscoveryResponseChars) {
    fail(
      "invalid_configuration",
      "catalog limits.maxQueryChars cannot fit maxDiscoveryResponseChars"
    );
  }
  return {
    pageSize,
    maxPageSize,
    maxReadChars,
    maxQueryChars,
    maxDiscoveryResponseChars,
  };
}

function packageAvailability(
  pkg: ToolPackage,
  view: ToolPackageCatalogView | undefined
): ToolPackageAvailability {
  if (pkg.manifest.toolNames.length === 0) {
    return "available";
  }
  const registry = view?.registry;
  if (registry === undefined) {
    return "unknown";
  }
  let limited = false;
  let unknown = false;
  for (const name of pkg.manifest.toolNames) {
    const tool = registry.get(name);
    if (tool === undefined) {
      return "unavailable";
    }
    // Treat runtime values defensively even though the view is typed.
    const availability: string = tool.availability;
    if (availability === "unavailable") {
      return "unavailable";
    }
    if (availability === "unknown") {
      unknown = true;
    } else if (availability === "limited") {
      limited = true;
    } else if (availability !== "available") {
      return "unavailable";
    }
  }
  return unknown ? "unknown" : limited ? "limited" : "available";
}

function matchRank(
  pkg: ToolPackage,
  query: string,
  tokens: readonly string[]
): { rank: number; matchedBy: ToolPackageMatch } | undefined {
  const { id, title, description, tags } = pkg.manifest;
  if (query.length === 0) {
    return { rank: 0, matchedBy: "all" };
  }
  if (id === query) {
    return { rank: 0, matchedBy: "id" };
  }
  if (id.startsWith(query)) {
    return { rank: 1, matchedBy: "id_prefix" };
  }
  const includesAll = (text: string): boolean =>
    tokens.every((token) => text.includes(token));
  if (includesAll(title.toLowerCase())) {
    return { rank: 2, matchedBy: "title" };
  }
  if (includesAll(description.toLowerCase())) {
    return { rank: 3, matchedBy: "description" };
  }
  const normalizedTags = tags.map((tag) => tag.toLowerCase()).join(" ");
  if (includesAll(normalizedTags)) {
    return { rank: 4, matchedBy: "tags" };
  }
  // Tool names are searchable metadata, not schema disclosure: an Agent that
  // learned an executionToolName from capability__list can find the package
  // that exposes it without a separate reverse index.
  const combined = [
    id,
    title,
    description,
    normalizedTags,
    ...pkg.manifest.toolNames,
  ]
    .join(" ")
    .toLowerCase();
  return includesAll(combined)
    ? { rank: 5, matchedBy: "fields" }
    : undefined;
}

function parseCursor(
  value: unknown,
  total: number,
  label: string
): number {
  if (value === undefined) {
    return 0;
  }
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    invalidReference(`${label}.cursor must be a non-negative integer`);
  }
  const offset = Number(value);
  if (!Number.isSafeInteger(offset) || (offset > 0 && offset >= total)) {
    invalidReference(`${label}.cursor is outside the available range`);
  }
  return offset;
}

function normalizeQuery(
  value: unknown,
  maxChars: number
): { query: string; tokens: readonly string[] } {
  if (value === undefined) {
    return { query: "", tokens: [] };
  }
  if (typeof value !== "string") {
    invalidReference("discover.query must be a string");
  }
  if (value.length > maxChars) {
    invalidReference(
      `discover.query must be at most ${maxChars} characters`
    );
  }
  const query = value.trim().toLowerCase();
  return {
    query,
    tokens: query.length === 0 ? [] : query.split(/\s+/).filter(Boolean),
  };
}

function parseLimit(
  value: unknown,
  limits: ToolPackageCatalogLimits
): number {
  if (value === undefined) {
    return limits.pageSize;
  }
  if (!isPositiveInteger(value) || value > limits.maxPageSize) {
    invalidReference(
      `discover.limit must be a positive integer no greater than ${limits.maxPageSize}`
    );
  }
  return value;
}

function requireText(
  value: unknown,
  label: string,
  maxChars: number
): string {
  if (!isNonEmptyString(value)) {
    invalidReference(`${label} must be a non-empty string`);
  }
  if (value.length > maxChars) {
    invalidReference(`${label} must be at most ${maxChars} characters`);
  }
  return value;
}

function pageOfDocument(
  sections: readonly ToolPackageDocumentSection[]
): string {
  return sections
    .map((section) => `## ${section.title}\n\n${section.content}`)
    .join("\n\n");
}

/**
 * Creates an immutable, trusted package registry plus bounded discovery and
 * documentation reads. It never registers tools, changes permissions, or
 * executes package content.
 */
export function createToolPackageCatalog(
  input: unknown,
  options?: ToolPackageCatalogOptions
): ToolPackageCatalog {
  if (!Array.isArray(input)) {
    fail("invalid_configuration", "tool packages must be an array");
  }
  const { limits, registry: defaultRegistry } = resolveOptions(options);
  const packages = new Map<string, ToolPackage>();
  for (const raw of input) {
    const pkg = defineToolPackage(raw);
    if (packages.has(pkg.manifest.id)) {
      fail(
        "duplicate_package",
        `tool package id is already registered: ${pkg.manifest.id}`
      );
    }
    packages.set(pkg.manifest.id, pkg);
  }
  const ordered = [...packages.values()].sort((left, right) =>
    compareIds(left.manifest.id, right.manifest.id)
  );

  return {
    get(packageId) {
      return packages.get(packageId);
    },

    list() {
      return [...ordered];
    },

    discover(request, view) {
      if (!isRecord(request)) {
        invalidReference("discover request must be an object");
      }
      const effectiveView = normalizeView(view, defaultRegistry);
      const { query, tokens } = normalizeQuery(
        request.query,
        limits.maxQueryChars
      );
      const limit = parseLimit(request.limit, limits);
      const active = new Set(effectiveView?.activePackageIds ?? []);
      const matches: Array<{
        rank: number;
        item: ToolPackageDiscoveryItem;
      }> = [];
      for (const pkg of ordered) {
        const match = matchRank(pkg, query, tokens);
        if (match === undefined) {
          continue;
        }
        matches.push({
          rank: match.rank,
          item: {
            id: pkg.manifest.id,
            version: pkg.manifest.version,
            title: pkg.manifest.title,
            description: pkg.manifest.description,
            tags: [...pkg.manifest.tags],
            guideOnly: pkg.manifest.guideOnly === true,
            toolCount: pkg.manifest.toolNames.length,
            availability: packageAvailability(pkg, effectiveView),
            active: active.has(pkg.manifest.id),
            contentHash: pkg.contentHash,
            matchedBy: match.matchedBy,
          },
        });
      }
      matches.sort((left, right) =>
        left.rank !== right.rank
          ? left.rank - right.rank
          : compareIds(left.item.id, right.item.id)
      );
      const offset = parseCursor(request.cursor, matches.length, "discover");
      const pageEnd = Math.min(offset + limit, matches.length);
      const items: ToolPackageDiscoveryItem[] = [];
      let truncatedByBudget = false;
      for (let index = offset; index < pageEnd; index += 1) {
        const item = matches[index]!.item;
        items.push(item);
        const nextEnd = offset + items.length;
        // Check the actual serialized envelope, including an escaped query
        // and the truncation marker that may be added if a later item does
        // not fit. A single oversized item fails explicitly below.
        const candidate = {
          query,
          items,
          total: matches.length,
          ...(nextEnd < matches.length
            ? {
                nextCursor: String(nextEnd),
                truncatedByBudget: true as const,
              }
            : {}),
        };
        const candidateChars = JSON.stringify(candidate).length;
        if (candidateChars > limits.maxDiscoveryResponseChars) {
          items.pop();
          if (items.length === 0) {
            throw new ToolPackageError(
              "budget_exceeded",
              `package ${item.id} exceeds the discovery response budget`,
              {
                details: {
                  packageId: item.id,
                  requiredChars: candidateChars,
                  maxDiscoveryResponseChars:
                    limits.maxDiscoveryResponseChars,
                },
              }
            );
          }
          truncatedByBudget = true;
          break;
        }
      }
      const end = offset + items.length;
      return {
        query,
        items,
        total: matches.length,
        ...(end < matches.length ? { nextCursor: String(end) } : {}),
        ...(truncatedByBudget ? { truncatedByBudget: true as const } : {}),
        ...(matches.length === 0 ? { hint: EMPTY_RESULT_HINT } : {}),
      } satisfies ToolPackageDiscoveryResult;
    },

    read(request, view) {
      if (!isRecord(request)) {
        invalidReference("read request must be an object");
      }
      const effectiveView = normalizeView(view, defaultRegistry);
      const packageId = requireText(
        request.packageId,
        "read.packageId",
        TOOL_PACKAGE_LIMITS.maxIdChars
      );
      const pkg = packages.get(packageId);
      if (pkg === undefined) {
        fail("not_found", `tool package was not found: ${packageId}`);
      }
      if (request.version !== undefined) {
        const version = requireText(
          request.version,
          "read.version",
          TOOL_PACKAGE_LIMITS.maxVersionChars
        );
        if (version !== pkg.manifest.version) {
          fail(
            "version_mismatch",
            `tool package ${packageId} version ${version} is not available`
          );
        }
      }
      const active = (effectiveView?.activePackageIds ?? []).includes(
        packageId
      );
      if (request.documentId === undefined) {
        if (
          request.section !== undefined ||
          request.cursor !== undefined ||
          request.maxChars !== undefined
        ) {
          invalidReference(
            "read.section, read.cursor, and read.maxChars require read.documentId"
          );
        }
        const indexBase = {
          kind: "index" as const,
          packageId,
          version: pkg.manifest.version,
          contentHash: pkg.contentHash,
          active,
          quickGuide: pkg.manifest.quickGuide,
          documents: pkg.manifest.documents.map((document) => ({
            id: document.id,
            title: document.title,
          })),
        };
        const toolNames: string[] = [];
        for (const [index, name] of pkg.manifest.toolNames.entries()) {
          const candidate = {
            ...indexBase,
            toolNames: [...toolNames, name],
            ...(index < pkg.manifest.toolNames.length - 1
              ? { toolNamesTruncated: true as const }
              : {}),
          };
          if (JSON.stringify(candidate).length > limits.maxReadChars) {
            break;
          }
          toolNames.push(name);
        }
        return {
          ...indexBase,
          toolNames,
          ...(toolNames.length < pkg.manifest.toolNames.length
            ? { toolNamesTruncated: true as const }
            : {}),
        } satisfies ToolPackageReadResult;
      }

      const documentId = requireText(
        request.documentId,
        "read.documentId",
        TOOL_PACKAGE_LIMITS.maxIdChars
      );
      const document = pkg.documents.find((item) => item.id === documentId);
      if (document === undefined) {
        invalidReference(
          `document ${documentId} is not part of package ${packageId}`
        );
      }
      let text: string;
      let sectionId: string | undefined;
      if (request.section === undefined) {
        text = pageOfDocument(document.sections);
      } else {
        sectionId = requireText(
          request.section,
          "read.section",
          TOOL_PACKAGE_LIMITS.maxIdChars
        );
        const section = document.sections.find(
          (item) => item.id === sectionId
        );
        if (section === undefined) {
          invalidReference(
            `section ${sectionId} is not part of document ${documentId}`
          );
        }
        text = section.content;
      }

      const maxChars =
        request.maxChars === undefined
          ? limits.maxReadChars
          : request.maxChars;
      if (
        !isPositiveInteger(maxChars) ||
        maxChars > limits.maxReadChars
      ) {
        invalidReference(
          `read.maxChars must be a positive integer no greater than ${limits.maxReadChars}`
        );
      }
      const offset = parseCursor(request.cursor, text.length, "read");
      const end = Math.min(offset + maxChars, text.length);
      return {
        kind: "page",
        packageId,
        version: pkg.manifest.version,
        contentHash: document.contentHash,
        active,
        documentId,
        ...(sectionId === undefined ? {} : { section: sectionId }),
        offset,
        totalChars: text.length,
        content: text.slice(offset, end),
        truncated: end < text.length,
        ...(end < text.length ? { nextCursor: String(end) } : {}),
      } satisfies ToolPackageReadResult;
    },
  };
}
