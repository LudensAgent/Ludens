import { createHash } from "node:crypto";

import type { SkillKind, SkillRef } from "@ludens/capabilities/contracts";
import {
  SKILL_COMPATIBILITY_MODES,
  SkillDiscoveryError,
  decodeSkillDocumentId,
  encodeSkillDocumentId,
  type SkillCompatibilityMode,
  type SkillDiscovery,
  type SkillDiscoveryDocument,
  type SkillDiscoveryIssue,
  type SkillDiscoveryItem,
} from "@ludens/capabilities/discovery";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludens/core/context/types.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludens/core/extensions/errors.ts";
import type {
  CapabilityDescriptor,
  CapabilityPage,
  CapabilityProvider,
  ResourceCallContext,
  ResourceIssue,
  ResourceQueryResult,
  ResourceReadRequest,
  ResourceReadResult,
  ResourceSearchRequest,
} from "@ludens/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  invalidExtensionInput,
  parseResourceProviderIdentity,
} from "@ludens/core/extensions/validation.ts";
import { errorMessage } from "@ludens/core/protocol/errors.ts";
import {
  isPositiveInteger,
  isRecord,
} from "@ludens/core/protocol/guards.ts";
import type { ToolAvailability } from "@ludens/core/tools/types.ts";

const MAX_PROVIDER_NAME_CHARS = 200;
const MAX_PROVIDER_VERSION_CHARS = 100;
const MAX_DESCRIPTOR_DESCRIPTION_CHARS = 2_000;
const MAX_ENTRY_CONTENT_CHARS = 100_000;
const MAX_TOOL_NAME_CHARS = 200;
const MAX_ISSUE_MESSAGE_CHARS = 300;
const MAX_PAGE_ISSUES = 16;
const TRUNCATION_MARKER = "\n[truncated]";

export type SkillExecutionToolResolver = (
  ref: SkillRef,
  kind: SkillKind,
) => string | undefined;

export interface SkillCapabilityProviderOptions {
  /** Stable P7 resource-provider identity. Never a Skill owner id. */
  readonly id: string;

  readonly discovery: SkillDiscovery;

  /**
   * Trusted execution entry. A string is a composition-owned tool name; a
   * function maps an exact Skill to the tool that L6.4 will register. L6.2
   * never invents a tool name from a Skill id or model text.
   */
  readonly executionToolName: string | SkillExecutionToolResolver;

  /**
   * Trusted composition choice. Defaults to `compatible_or_unknown`, the
   * agent-facing discovery policy. `all` is for diagnostic providers.
   */
  readonly compatibility?: SkillCompatibilityMode;

  readonly scope?: "general" | "adapter";
  readonly adapterId?: string;
  readonly version?: string;

  readonly clock?: () => number;

  /** Descriptor description bound. Defaults to 500 characters. */
  readonly maxDescriptionChars?: number;

  /**
   * Search/list summary and exact-read content bound. Defaults to 2_000
   * characters.
   */
  readonly maxSummaryChars?: number;
}

interface ProviderOptions {
  readonly id: string;
  readonly discovery: SkillDiscovery;
  readonly executionToolName: string | SkillExecutionToolResolver;
  readonly compatibility: SkillCompatibilityMode;
  readonly scope: "general" | "adapter";
  readonly adapterId: string | undefined;
  readonly version: string | undefined;
  readonly clock: () => number;
  readonly maxDescriptionChars: number;
  readonly maxSummaryChars: number;
}

function bounded(
  value: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (value.length <= maxChars) {
    return { text: value, truncated: false };
  }
  return {
    text:
      maxChars > TRUNCATION_MARKER.length
        ? `${value.slice(0, maxChars - TRUNCATION_MARKER.length)}${TRUNCATION_MARKER}`
        : value.slice(0, maxChars),
    truncated: true,
  };
}

function descriptorId(ref: SkillRef): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        ref.namespace,
        ref.skillId,
        ref.version,
        ref.contentHash,
      ]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
  return `skill:${digest}`;
}

function formatCompatibility(item: SkillDiscoveryItem): string {
  const match = item.compatibility;
  return match.status === "compatible"
    ? "compatible"
    : match.status === "incompatible"
      ? `incompatible (${match.reason})`
      : `unknown (${match.reason})`;
}

function summaryOf(item: SkillDiscoveryItem, maxChars: number): string {
  const status =
    item.release !== null
      ? `release ${item.release.status}`
      : item.candidate !== null
        ? `candidate revision ${item.candidate.candidateRevision} (${item.candidate.status})`
        : "no release or candidate";
  return bounded(
    [
      `Skill ${item.ref.namespace}/${item.ref.skillId}@${item.ref.version}`,
      `Kind: ${item.kind}`,
      `Compatibility: ${formatCompatibility(item)}`,
      `Status: ${status}`,
      `Description: ${item.description}`,
    ].join("\n"),
    maxChars,
  ).text;
}

function itemMetadata(
  item: SkillDiscoveryItem,
  createdAtProjected: boolean,
): Record<string, unknown> {
  return {
    // `base`/`derived` never enters the P7 descriptor kind; it stays here and
    // in the exact-read metadata.
    skillRef: item.ref,
    skillKind: item.kind,
    compatibility: item.compatibility,
    gameVersionRequirement: item.gameVersionRequirement,
    release: item.release,
    candidate: item.candidate,
    owner: item.owner,
    documentId: item.documentId,
    createdAtProjected,
  };
}

function documentMetadata(
  document: SkillDiscoveryDocument,
  createdAtProjected: boolean,
): Record<string, unknown> {
  const execution =
    document.execution.type === "base"
      ? {
          type: "base",
          contract: document.execution.contract,
        }
      : {
          type: "derived",
          artifact: {
            id: document.execution.artifact.id,
            version: document.execution.artifact.version,
            content: document.execution.artifact.content,
            contentTruncated: document.execution.artifact.contentTruncated,
          },
        };
  return {
    skillRef: document.ref,
    skillKind: document.kind,
    compatibility: document.compatibility,
    gameVersionRequirement: document.gameVersionRequirement,
    release: document.release,
    candidate: document.candidate,
    owner: document.owner,
    lineage: document.lineage,
    dependencyRefs: document.dependencyRefs,
    inputContract: document.inputContract,
    outputContract: document.outputContract,
    execution,
    evidence: document.evidence,
    documentId: document.documentId,
    documentTruncated: document.truncated,
    createdAtProjected,
  };
}

function referenceOf(
  ref: SkillRef,
  summary?: string,
): DocumentReference {
  return {
    id: descriptorId(ref),
    source: "skill",
    documentId: encodeSkillDocumentId(ref),
    contentHash: ref.contentHash,
    version: ref.version,
    ...(summary === undefined ? {} : { summary }),
  };
}

function entryOf(
  item: SkillDiscoveryItem,
  options: ProviderOptions,
): ContextEntry {
  const summary = summaryOf(item, options.maxSummaryChars);
  const createdAtProjected = item.createdAt === undefined;
  return {
    id: descriptorId(item.ref),
    type: "skill",
    source: "skill",
    title: bounded(item.ref.skillId, MAX_PROVIDER_NAME_CHARS).text,
    content: summary,
    createdAt: Math.max(
      0,
      Math.floor(item.createdAt ?? options.clock()),
    ),
    provenance: "source",
    freshness: "unknown",
    sourceId: item.documentId,
    sourceVersion: item.ref.version,
    contentHash: item.ref.contentHash,
    references: [item.documentId],
    metadata: itemMetadata(item, createdAtProjected),
  };
}

function availabilityOf(
  item: SkillDiscoveryItem,
): Pick<CapabilityDescriptor, "availability" | "unavailableReason"> {
  if (item.compatibility.status === "incompatible") {
    return {
      availability: "unavailable",
      unavailableReason:
        "the Skill's game-version requirement does not match the trusted actual game version",
    };
  }
  // Compatible is not executable. Without a trusted binding/installation
  // proof in L6.2, both compatible and unknown stay unknown; P7's resolver may
  // only downgrade a tool-backed descriptor, never upgrade it.
  return { availability: "unknown" };
}

function toolNameOf(
  item: SkillDiscoveryItem,
  options: ProviderOptions,
): string | undefined {
  const value =
    typeof options.executionToolName === "function"
      ? options.executionToolName(item.ref, item.kind)
      : options.executionToolName;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_TOOL_NAME_CHARS
  ) {
    return undefined;
  }
  return value;
}

function descriptorOf(
  item: SkillDiscoveryItem,
  toolName: string,
  options: ProviderOptions,
): CapabilityDescriptor {
  const availability = availabilityOf(item);
  return {
    id: descriptorId(item.ref),
    ownerId: options.id,
    providerId: options.id,
    name: bounded(item.ref.skillId, MAX_PROVIDER_NAME_CHARS).text,
    description: bounded(
      item.description,
      options.maxDescriptionChars,
    ).text,
    kind: "skill",
    availability: availability.availability,
    ...(item.ref.version.length <= MAX_PROVIDER_VERSION_CHARS
      ? { version: item.ref.version }
      : {}),
    documentRef: {
      providerId: options.id,
      documentId: item.documentId,
      version: item.ref.version,
      contentHash: item.ref.contentHash,
    },
    usage: { type: "tool", executionToolName: toolName },
    ...(availability.unavailableReason === undefined
      ? {}
      : { unavailableReason: availability.unavailableReason }),
  };
}

function issueOf(
  issue: SkillDiscoveryIssue,
  providerId: string,
): ResourceIssue {
  return {
    providerId,
    code: issue.code,
    retryable: issue.retryable,
    message: bounded(issue.message, MAX_ISSUE_MESSAGE_CHARS).text,
  };
}

function executionToolIssue(providerId: string): ResourceIssue {
  return {
    providerId,
    code: "execution_tool_unmapped",
    retryable: false,
    message:
      "no trusted execution tool is mapped to this Skill in the current composition",
  };
}

function toExtensionError(error: unknown): ExtensionError {
  if (isExtensionError(error)) {
    return error;
  }
  if (error instanceof SkillDiscoveryError) {
    const message = bounded(error.message, MAX_ISSUE_MESSAGE_CHARS).text;
    switch (error.code) {
      case "invalid_input":
        return new ExtensionError("invalid_input", message);
      case "permission_denied":
        return new ExtensionError("resource_access_denied", message);
      case "not_found":
        return new ExtensionError("resource_not_found", message);
      case "stale_cursor":
      case "catalog_changed":
        return new ExtensionError("stale_resource_view", message);
      case "catalog_limit_exceeded":
      case "record_changed_during_read":
      case "read_unavailable":
        return new ExtensionError("provider_unavailable", message);
    }
  }
  return new ExtensionError(
    "provider_unavailable",
    bounded(errorMessage(error), MAX_ISSUE_MESSAGE_CHARS).text,
  );
}

function ensureNotCancelled(call: ResourceCallContext): void {
  if (call.signal.aborted) {
    throw new ExtensionError(
      "cancelled",
      "capability provider call was cancelled",
    );
  }
}

/**
 * Decode the document identity P7 hands back. P7 namespaces entry/reference
 * ids at the receive boundary, so a namespaced document/reference identity is
 * unwrapped to the provider-local id. An entry identity is not a document and
 * is rejected instead of being mistaken for one.
 */
function localDocumentId(
  documentId: string,
  providerId: string,
): string | null {
  const decoded = decodeResourceIdentity(documentId);
  if (decoded === null) {
    return documentId;
  }
  if (decoded.providerId !== providerId) {
    return null;
  }
  return decoded.kind === "document" || decoded.kind === "reference"
    ? decoded.key
    : null;
}

function readOptions(value: unknown): ProviderOptions {
  if (!isRecord(value)) {
    throw invalidExtensionInput(
      "capability provider options must be an object",
    );
  }
  // Reject unknown option keys instead of silently falling back to defaults
  // (for example, a misspelled `scope` would otherwise become `general`).
  const unknown = Object.keys(value).find(
    (key) =>
      ![
        "id",
        "discovery",
        "executionToolName",
        "compatibility",
        "scope",
        "adapterId",
        "version",
        "clock",
        "maxDescriptionChars",
        "maxSummaryChars",
      ].includes(key),
  );
  if (unknown !== undefined) {
    throw invalidExtensionInput(
      `capability provider options.${unknown} is not a supported field`,
    );
  }
  const discovery = value.discovery;
  if (
    !isRecord(discovery) ||
    typeof discovery.search !== "function" ||
    typeof discovery.list !== "function" ||
    typeof discovery.read !== "function"
  ) {
    throw invalidExtensionInput(
      "capability provider requires a SkillDiscovery facade",
    );
  }
  const tool = value.executionToolName;
  if (typeof tool !== "string" && typeof tool !== "function") {
    throw invalidExtensionInput(
      "capability provider executionToolName must be a trusted string or resolver",
    );
  }
  if (
    typeof tool === "string" &&
    (tool.length === 0 || tool.length > MAX_TOOL_NAME_CHARS)
  ) {
    throw invalidExtensionInput(
      "capability provider executionToolName must be bounded and non-empty",
    );
  }
  const compatibility = value.compatibility ?? "compatible_or_unknown";
  if (
    typeof compatibility !== "string" ||
    !SKILL_COMPATIBILITY_MODES.includes(
      compatibility as SkillCompatibilityMode,
    )
  ) {
    throw invalidExtensionInput(
      "capability provider compatibility is not supported",
    );
  }
  const identity = parseResourceProviderIdentity({
    id: value.id,
    kind: "capability",
    scope: value.scope ?? "general",
    ...(value.adapterId === undefined
      ? {}
      : { adapterId: value.adapterId }),
    ...(value.version === undefined ? {} : { version: value.version }),
  });
  if (value.clock !== undefined && typeof value.clock !== "function") {
    throw invalidExtensionInput(
      "capability provider clock must be a function",
    );
  }
  const maxDescriptionChars =
    value.maxDescriptionChars ?? 500;
  if (
    !isPositiveInteger(maxDescriptionChars) ||
    maxDescriptionChars > MAX_DESCRIPTOR_DESCRIPTION_CHARS
  ) {
    throw invalidExtensionInput(
      `capability provider maxDescriptionChars must be an integer between 1 and ${MAX_DESCRIPTOR_DESCRIPTION_CHARS}`,
    );
  }
  const maxSummaryChars = value.maxSummaryChars ?? 2_000;
  if (
    !isPositiveInteger(maxSummaryChars) ||
    maxSummaryChars > MAX_ENTRY_CONTENT_CHARS
  ) {
    throw invalidExtensionInput(
      `capability provider maxSummaryChars must be an integer between 1 and ${MAX_ENTRY_CONTENT_CHARS}`,
    );
  }
  return {
    id: identity.id,
    discovery: discovery as unknown as SkillDiscovery,
    executionToolName: tool as string | SkillExecutionToolResolver,
    compatibility: compatibility as SkillCompatibilityMode,
    scope: identity.scope,
    adapterId: identity.adapterId,
    version: identity.version,
    clock:
      typeof value.clock === "function"
        ? (value.clock as () => number)
        : (() => Date.now()),
    maxDescriptionChars,
    maxSummaryChars,
  };
}

/**
 * Adapt L6.2 Skill discovery to the existing P7 CapabilityProvider seam.
 *
 * The provider only projects facts. Listing or reading a Skill does not grant
 * execution, prove a binding is installed, or turn a compatible version into
 * an executable capability. `ownerId` is the P7 provider identity by ADR
 * decision; the actual Registry owner is delivered in exact-read metadata.
 */
export function createSkillCapabilityProvider(
  options: SkillCapabilityProviderOptions,
): CapabilityProvider {
  const resolved = readOptions(options);
  const { id } = resolved;

  return {
    id,
    kind: "capability",
    scope: resolved.scope,
    ...(resolved.adapterId === undefined
      ? {}
      : { adapterId: resolved.adapterId }),
    ...(resolved.version === undefined
      ? {}
      : { version: resolved.version }),

    async search(
      request: ResourceSearchRequest,
      call: ResourceCallContext,
    ): Promise<ResourceQueryResult> {
      ensureNotCancelled(call);
      let page;
      try {
        page = await resolved.discovery.search({
          query: request.query,
          ...(request.limit === undefined ? {} : { limit: request.limit }),
          ...(request.cursor === undefined
            ? {}
            : { cursor: request.cursor }),
          compatibility: resolved.compatibility,
        });
      } catch (error) {
        throw toExtensionError(error);
      }
      ensureNotCancelled(call);
      return {
        entries: page.items.map((item) => entryOf(item, resolved)),
        references: page.items.map((item) => referenceOf(item.ref)),
        completeness: page.completeness,
        issues: page.issues.map((issue) => issueOf(issue, id)),
        truncated: page.truncated,
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
      };
    },

    async list(
      request: { limit: number; cursor?: string },
      call: ResourceCallContext,
    ): Promise<CapabilityPage> {
      ensureNotCancelled(call);
      let page;
      try {
        page = await resolved.discovery.list({
          limit: request.limit,
          ...(request.cursor === undefined
            ? {}
            : { cursor: request.cursor }),
          compatibility: resolved.compatibility,
        });
      } catch (error) {
        throw toExtensionError(error);
      }
      ensureNotCancelled(call);

      const items: CapabilityDescriptor[] = [];
      let skipped = false;
      for (const item of page.items) {
        const toolName = toolNameOf(item, resolved);
        if (toolName === undefined) {
          skipped = true;
          continue;
        }
        items.push(descriptorOf(item, toolName, resolved));
      }
      // Keep the skip explanation ahead of provider issues so the bounded
      // issue list cannot drop the reason an item is missing.
      const issues = [
        ...(skipped ? [executionToolIssue(id)] : []),
        ...page.issues.map((issue) => issueOf(issue, id)),
      ];
      const completeness =
        issues.length > 0 || page.completeness === "partial"
          ? "partial"
          : "complete";
      return {
        items,
        completeness,
        issues: issues.slice(0, MAX_PAGE_ISSUES),
        truncated: page.truncated || skipped,
        ...(page.nextCursor === undefined
          ? {}
          : { nextCursor: page.nextCursor }),
      };
    },

    async read(
      request: ResourceReadRequest,
      call: ResourceCallContext,
    ): Promise<ResourceReadResult | null> {
      ensureNotCancelled(call);
      if (request.mode !== "exact") {
        throw new ExtensionError(
          "unsupported_operation",
          "capability documents require an exact version/contentHash anchor",
        );
      }
      const local = localDocumentId(request.ref.documentId, id);
      if (local === null) {
        return null;
      }
      const ref = decodeSkillDocumentId(local);
      if (ref === null) {
        return null;
      }
      if (
        (request.ref.version !== undefined &&
          request.ref.version !== ref.version) ||
        (request.ref.contentHash !== undefined &&
          request.ref.contentHash !== ref.contentHash)
      ) {
        return null;
      }

      let document: SkillDiscoveryDocument | null;
      try {
        document = await resolved.discovery.read(ref);
      } catch (error) {
        throw toExtensionError(error);
      }
      ensureNotCancelled(call);
      if (document === null) {
        return null;
      }
      // Discovery exact-read already guarantees this identity; re-check so a
      // future provider change cannot echo a different Skill as the request.
      if (
        document.ref.namespace !== ref.namespace ||
        document.ref.skillId !== ref.skillId ||
        document.ref.version !== ref.version ||
        document.ref.contentHash !== ref.contentHash
      ) {
        throw new ExtensionError(
          "provider_unavailable",
          "discovery returned a different exact Skill identity",
        );
      }

      const content = bounded(document.content, resolved.maxSummaryChars);
      const createdAtProjected = document.createdAt === undefined;
      const entry: ContextEntry = {
        id: descriptorId(document.ref),
        type: "skill",
        source: "skill",
        title: bounded(document.ref.skillId, MAX_PROVIDER_NAME_CHARS).text,
        content: content.text,
        createdAt: Math.max(
          0,
          Math.floor(document.createdAt ?? resolved.clock()),
        ),
        provenance: "source",
        freshness: "unknown",
        sourceId: local,
        sourceVersion: document.ref.version,
        contentHash: document.ref.contentHash,
        metadata: documentMetadata(document, createdAtProjected),
      };
      return {
        ref: {
          providerId: id,
          documentId: request.ref.documentId,
          version: document.ref.version,
          contentHash: document.ref.contentHash,
        },
        entry,
        references: document.dependencyRefs.map((dependency) =>
          referenceOf(
            dependency,
            `Dependency ${dependency.namespace}/${dependency.skillId}@${dependency.version}`,
          ),
        ),
        truncated: document.truncated || content.truncated,
      };
    },
  };
}
