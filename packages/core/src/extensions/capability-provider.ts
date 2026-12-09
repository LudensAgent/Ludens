import { createHash } from "node:crypto";

import type { SkillKind, SkillRef } from "@ludensagent/capabilities/contracts";
import type { ContractRef } from "@ludensagent/capabilities/registry";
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
} from "@ludensagent/capabilities/discovery";
import {
  readContractDefinition,
  type ContractDefinition,
  type ContractResolver,
  type SkillDataSchema,
} from "@ludensagent/capabilities/validation/contracts";
import {
  describeDataSchema,
  describeSignature,
} from "@ludensagent/capabilities/validation/schema-description";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import {
  ExtensionError,
  isExtensionError,
} from "@ludensagent/core/extensions/errors.ts";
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
} from "@ludensagent/core/extensions/types.ts";
import {
  decodeResourceIdentity,
  invalidExtensionInput,
  parseResourceProviderIdentity,
} from "@ludensagent/core/extensions/validation.ts";
import { errorMessage } from "@ludensagent/core/protocol/errors.ts";
import {
  isPositiveInteger,
  isRecord,
} from "@ludensagent/core/protocol/guards.ts";
import type { ToolAvailability } from "@ludensagent/core/tools/types.ts";

const MAX_PROVIDER_NAME_CHARS = 200;
const MAX_PROVIDER_VERSION_CHARS = 100;
const MAX_DESCRIPTOR_DESCRIPTION_CHARS = 2_000;
const MAX_ENTRY_CONTENT_CHARS = 100_000;
const MAX_TOOL_NAME_CHARS = 200;
const MAX_ISSUE_MESSAGE_CHARS = 300;
const MAX_AVAILABILITY_REASON_CHARS = 300;
const MAX_SIGNATURE_CHARS = 300;
const MAX_PAGE_ISSUES = 16;

const NO_BINDING_PROOF =
  "no trusted execution binding proof is available in this session";

type KnownCompatibility = Exclude<
  SkillDiscoveryItem["compatibility"],
  { status: "incompatible" }
>;
const TRUNCATION_MARKER = "\n[truncated]";
const INPUT_CONTRACT_SECTION = "inputContract";

/**
 * A contract page also honors the call's `maxReadChars`; this constant keeps
 * a page below the default read bound. If a page exceeded that bound, the
 * resource layer would truncate it and drop the continuation cursor.
 */
const MAX_INPUT_CONTRACT_PAGE_CHARS = 3_000;

export type SkillExecutionToolResolver = (
  ref: SkillRef,
  kind: SkillKind,
) => string | undefined;

/**
 * Trusted proof that this Session's adapter binds one base implementation.
 * The composition supplies it from the live execution binding it acquired;
 * the provider never derives it from a Skill id or model text.
 */
export interface TrustedExecutionBinding {
  readonly implementationId: string;
  readonly implementationVersion: string;
  readonly bindingKey: string;
  readonly registrationId?: string;
  readonly providerRegistrationRevision?: string;
}

export interface SkillCapabilityProviderOptions {
  /** Stable P7 resource-provider identity. Never a Skill owner id. */
  readonly id: string;

  readonly discovery: SkillDiscovery;
  /** Latest validation and trial evidence for an open candidate in this catalog. */
  readonly candidateTrialStatus?: (ref: SkillRef, revision: number) => Promise<"untried" | "tried" | undefined>;

  /**
   * Live base implementations this Session's adapter has bound. Compatible
   * base Skills require a matching registered implementation. Compatible
   * derived Skills require a matching binding for every implementation in
   * the dependency closure reported by discovery. An explicit empty binding
   * set can prove an empty dependency closure.
   */
  readonly executionBindings?: readonly TrustedExecutionBinding[];

  /**
   * Trusted contract lookup for on-demand `inputContract` section reads.
   * Omitting it keeps whole-document reads only; the section then fails
   * closed instead of fabricating a contract.
   */
  readonly contractResolver?: ContractResolver;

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
  readonly candidateTrialStatus: SkillCapabilityProviderOptions["candidateTrialStatus"];
  readonly contractResolver: ContractResolver | undefined;
  readonly executionToolName: string | SkillExecutionToolResolver;
  readonly executionBindings: readonly TrustedExecutionBinding[] | undefined;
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

interface InputContractCursor {
  readonly v: 1;
  readonly contractId: string;
  readonly contractVersion: string;
  readonly skillContentHash: string;
  readonly offset: number;
}

function invalidInputCursor(
  message = "input contract cursor is invalid",
): ExtensionError {
  return new ExtensionError("invalid_input", message);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Whether `index` falls between a high and low surrogate. */
function insideSurrogatePair(text: string, index: number): boolean {
  return (
    index > 0 &&
    index < text.length &&
    isLowSurrogate(text.charCodeAt(index)) &&
    isHighSurrogate(text.charCodeAt(index - 1))
  );
}

/** Whether `offset` is a valid UTF-16 boundary (not inside a surrogate pair). */
function isSurrogateBoundary(text: string, offset: number): boolean {
  return !insideSurrogatePair(text, offset);
}

/** Page end that never splits a surrogate pair in trusted contract text. */
function pageEnd(text: string, start: number, limit: number): number {
  let end = Math.min(text.length, start + limit);
  if (end < text.length && end > start) {
    if (insideSurrogatePair(text, end)) {
      end -= 1;
    }
    if (end === start) {
      end = Math.min(text.length, start + 2);
    }
  }
  return end;
}

function encodeInputContractCursor(
  offset: number,
  contractRef: ContractRef,
  skillContentHash: string,
): string {
  const cursor: InputContractCursor = {
    v: 1,
    contractId: contractRef.id,
    contractVersion: contractRef.version,
    skillContentHash,
    offset,
  };
  return JSON.stringify(cursor);
}

/**
 * Decode a continuation cursor and bind it to the exact contract and Skill
 * identity. Cursors are provider-local; the resource layer wraps them
 * opaquely.
 */
function readInputContractOffset(
  cursor: string | undefined,
  contractRef: ContractRef,
  skillContentHash: string,
  total: number,
): number {
  if (cursor === undefined) {
    return 0;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cursor);
  } catch {
    throw invalidInputCursor();
  }
  if (
    !isRecord(parsed) ||
    parsed.v !== 1 ||
    typeof parsed.contractId !== "string" ||
    typeof parsed.contractVersion !== "string" ||
    typeof parsed.skillContentHash !== "string" ||
    typeof parsed.offset !== "number" ||
    !Number.isSafeInteger(parsed.offset)
  ) {
    throw invalidInputCursor();
  }
  if (
    parsed.contractId !== contractRef.id ||
    parsed.contractVersion !== contractRef.version
  ) {
    throw invalidInputCursor(
      "input contract cursor belongs to another contract",
    );
  }
  if (parsed.skillContentHash !== skillContentHash) {
    throw invalidInputCursor("input contract cursor belongs to another Skill");
  }
  if (parsed.offset < 0 || parsed.offset > total) {
    throw invalidInputCursor("input contract cursor is out of range");
  }
  return parsed.offset;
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
    ...(item.dependencyRefs === undefined
      ? {}
      : { dependencyRefs: item.dependencyRefs }),
    ...(item.lineageSources === undefined
      ? {}
      : { lineageSources: item.lineageSources }),
    ...(item.candidateValidationStatus === undefined
      ? {}
      : { candidateValidationStatus: item.candidateValidationStatus }),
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

function availabilityReasonOf(
  match: KnownCompatibility,
  item: SkillDiscoveryItem,
): string {
  if (match.status === "compatible") {
    if (
      item.kind === "derived" &&
      item.release === null &&
      item.candidate !== null
    ) {
      if (item.candidateValidationStatus === "failed") {
        return "the game-version requirement matches, but the candidate's latest validation failed";
      }
      if (item.candidateValidationStatus === "none") {
        return "the game-version requirement matches, but the candidate has not been validated yet";
      }
    }
    return `the game-version requirement matches, but ${NO_BINDING_PROOF}`;
  }
  return match.reason === "version_scheme_mismatch"
    ? `the game-version schemes do not match, so compatibility is unknown, and ${NO_BINDING_PROOF}`
    : `the actual game version is unavailable, so compatibility is unknown, and ${NO_BINDING_PROOF}`;
}

function hasTrustedBinding(
  item: SkillDiscoveryItem,
  bindings: readonly TrustedExecutionBinding[] | undefined,
): boolean {
  if (bindings === undefined) {
    return false;
  }

  const isBound = (implementation: TrustedExecutionBinding) =>
    bindings.some(
      (binding) =>
        binding.bindingKey === implementation.bindingKey &&
        binding.implementationId === implementation.implementationId &&
        binding.implementationVersion === implementation.implementationVersion,
    );

  if (item.kind === "base") {
    const registration = item.owner.registration;
    return (
      registration?.status === "registered" &&
      bindings.some(
        (binding) =>
          binding.bindingKey === registration.implementation.bindingKey &&
          binding.implementationId ===
            registration.implementation.implementationId &&
          binding.implementationVersion ===
            registration.implementation.implementationVersion &&
          (binding.registrationId === undefined ||
            binding.registrationId === registration.registrationId) &&
          (binding.providerRegistrationRevision === undefined ||
            binding.providerRegistrationRevision ===
              registration.providerRegistrationRevision),
      )
    );
  }
  return (
    item.requiredImplementations !== undefined &&
    item.requiredImplementations.every(isBound)
  );
}

function availabilityOf(
  item: SkillDiscoveryItem,
  options: ProviderOptions,
): Pick<
  CapabilityDescriptor,
  "availability" | "unavailableReason" | "availabilityReason"
> {
  const compatibility = item.compatibility;
  if (compatibility.status === "incompatible") {
    return {
      availability: "unavailable",
      unavailableReason:
        "the Skill's game-version requirement does not match the trusted actual game version",
    };
  }
  // Available requires compatible game versions and live bindings for all
  // required implementations. Callers already skip items without a trusted
  // execution tool.
  if (
    compatibility.status === "compatible" &&
    hasTrustedBinding(item, options.executionBindings)
  ) {
    return { availability: "available" };
  }
  return {
    availability: "unknown",
    availabilityReason: bounded(
      availabilityReasonOf(compatibility, item),
      MAX_AVAILABILITY_REASON_CHARS,
    ).text,
  };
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

const SIGNATURE_TRUNCATION = " ...(truncated; read inputContract)";

function signatureText(skillId: string, params: string): string {
  const text = `${skillId}(${params})`;
  if (text.length <= MAX_SIGNATURE_CHARS) {
    return text;
  }
  const limit = MAX_SIGNATURE_CHARS - SIGNATURE_TRUNCATION.length;
  // Never split a surrogate pair in a Skill or field name.
  const end = isSurrogateBoundary(text, limit) ? limit : limit - 1;
  return `${text.slice(0, end)}${SIGNATURE_TRUNCATION}`;
}

function descriptorOf(
  item: SkillDiscoveryItem,
  toolName: string,
  options: ProviderOptions,
  signature?: string,
  trialStatus?: "untried" | "tried",
): CapabilityDescriptor {
  const availability = availabilityOf(item, options);
  let description = item.description;
  if (trialStatus === "untried" && availability.availability === "available") {
    description = `[candidate / untried — trial via ${toolName} then promote_after_trial] ${description}`;
  } else if (trialStatus === "tried") {
    description = `[candidate / trial recorded — inspect trial evidence] ${description}`;
  }
  return {
    id: descriptorId(item.ref),
    ownerId: options.id,
    providerId: options.id,
    name: bounded(item.ref.skillId, MAX_PROVIDER_NAME_CHARS).text,
    description: bounded(description, options.maxDescriptionChars).text,
    kind: "skill",
    ...(signature === undefined ? {} : { signature }),
    // Exact identity for `skill__execute`; the opaque document id alone is
    // not a usable ref because the namespace and hash are encoded inside it.
    skillRef: {
      namespace: item.ref.namespace,
      skillId: item.ref.skillId,
      version: item.ref.version,
      contentHash: item.ref.contentHash,
    },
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
    ...(availability.availabilityReason === undefined
      ? {}
      : { availabilityReason: availability.availabilityReason }),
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

function readExecutionBindings(
  value: unknown,
): readonly TrustedExecutionBinding[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw invalidExtensionInput(
      "capability provider executionBindings must be an array",
    );
  }
  const seen = new Set<string>();
  const bindings: TrustedExecutionBinding[] = [];
  for (const [index, entry] of value.entries()) {
    if (!isRecord(entry)) {
      throw invalidExtensionInput(
        `capability provider executionBindings[${index}] must be an object`,
      );
    }
    const fields = [
      "implementationId",
      "implementationVersion",
      "bindingKey",
    ] as const;
    for (const field of fields) {
      if (
        typeof entry[field] !== "string" ||
        (entry[field] as string).length === 0
      ) {
        throw invalidExtensionInput(
          `capability provider executionBindings[${index}].${field} must be a non-empty string`,
        );
      }
    }
    const optionalFields = [
      "registrationId",
      "providerRegistrationRevision",
    ] as const;
    for (const field of optionalFields) {
      if (
        entry[field] !== undefined &&
        (typeof entry[field] !== "string" ||
          (entry[field] as string).length === 0)
      ) {
        throw invalidExtensionInput(
          `capability provider executionBindings[${index}].${field} must be a non-empty string`,
        );
      }
    }
    const bindingKey = entry["bindingKey"] as string;
    if (seen.has(bindingKey)) {
      throw invalidExtensionInput(
        `capability provider executionBindings[${index}].bindingKey is duplicated`,
      );
    }
    seen.add(bindingKey);
    bindings.push({
      implementationId: entry["implementationId"] as string,
      implementationVersion: entry["implementationVersion"] as string,
      bindingKey,
      ...(entry["registrationId"] === undefined
        ? {}
        : { registrationId: entry["registrationId"] as string }),
      ...(entry["providerRegistrationRevision"] === undefined
        ? {}
        : {
            providerRegistrationRevision: entry[
              "providerRegistrationRevision"
            ] as string,
          }),
    });
  }
  return bindings;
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
        "candidateTrialStatus",
        "contractResolver",
        "executionToolName",
        "executionBindings",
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
  if (value.candidateTrialStatus !== undefined && typeof value.candidateTrialStatus !== "function") {
    throw invalidExtensionInput("capability provider candidateTrialStatus must be a function");
  }
  const contractResolver = value.contractResolver;
  if (
    contractResolver !== undefined &&
    (!isRecord(contractResolver) ||
      typeof contractResolver.resolve !== "function")
  ) {
    throw invalidExtensionInput(
      "capability provider contractResolver must provide resolve",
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
  const executionBindings = readExecutionBindings(value.executionBindings);
  return {
    id: identity.id,
    discovery: discovery as unknown as SkillDiscovery,
    candidateTrialStatus: value.candidateTrialStatus as ProviderOptions["candidateTrialStatus"],
    contractResolver: contractResolver as ContractResolver | undefined,
    executionToolName: tool as string | SkillExecutionToolResolver,
    executionBindings,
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
 * An exact read may request the `inputContract` section; its structural
 * projection comes from the injected trusted contract resolver.
 */
export function createSkillCapabilityProvider(
  options: SkillCapabilityProviderOptions,
): CapabilityProvider {
  const resolved = readOptions(options);
  const { id } = resolved;

  /**
   * Bounded structural signature per input contract. Contracts are immutable
   * trusted assets, so the parameter text is cached by exact contract ref; the
   * Skill id is prepended per item. A missing or malformed contract omits only
   * the signature: the exact `inputContract` read remains authoritative and
   * reports its own unavailability.
   */
  const signatureParams = new Map<string, string>();
  const signatureOf = async (
    ref: SkillRef,
    inputContract: ContractRef | undefined,
    inlineInputSchema?: SkillDataSchema,
  ): Promise<string | undefined> => {
    const resolver = resolved.contractResolver;
    if (resolver === undefined || inputContract === undefined) {
      return undefined;
    }
    if (inlineInputSchema !== undefined) {
      return signatureText(ref.skillId, describeSignature(inlineInputSchema));
    }
    const key = `${inputContract.id}@${inputContract.version}`;
    let params = signatureParams.get(key);
    if (params === undefined) {
      try {
        const value = await resolver.resolve(inputContract);
        if (value === null) {
          // Availability can change when the trusted catalog changes, so a
          // missing contract is not cached as a permanent fact.
          return undefined;
        }
        params = describeSignature(
          readContractDefinition(value, inputContract).input,
        );
        signatureParams.set(key, params);
      } catch {
        // A transient resolver failure is not cached; the next listing may
        // succeed, and the exact contract read reports its own error.
        return undefined;
      }
    }
    return params === undefined
      ? undefined
      : signatureText(ref.skillId, params);
  };

  /**
   * Project one Skill's trusted input contract. The section is anchored to
   * the exact visible Skill document; the contract itself has no content
   * hash, so the Skill's version and hash remain the read anchor.
   */
  const readInputContract = async (
    request: ResourceReadRequest,
    call: ResourceCallContext,
    local: string,
    document: SkillDiscoveryDocument,
  ): Promise<ResourceReadResult> => {
    const resolver = resolved.contractResolver;
    if (resolver === undefined) {
      throw new ExtensionError(
        "provider_unavailable",
        "this capability provider has no trusted contract source",
      );
    }
    if (call.limits.maxReadChars < 2) {
      throw new ExtensionError(
        "invalid_input",
        "maxReadChars must be at least 2 to page contract text",
      );
    }
    const contractRef = document.inputContract;
    let contract: ContractDefinition;
    try {
      const value = await resolver.resolve(contractRef);
      if (value === null) {
        throw new ExtensionError(
          "provider_unavailable",
          `input contract ${contractRef.id}@${contractRef.version} is unavailable`,
        );
      }
      const resolvedContract = readContractDefinition(value, contractRef);
      if (document.inlineInputSchema !== undefined) {
        const { inputConstraints: _droppedConstraints, ...rest } =
          resolvedContract;
        contract = { ...rest, input: document.inlineInputSchema };
      } else {
        contract = resolvedContract;
      }
    } catch (error) {
      if (call.signal.aborted) {
        throw new ExtensionError(
          "cancelled",
          "input contract read was cancelled",
        );
      }
      if (isExtensionError(error)) {
        throw error;
      }
      throw new ExtensionError(
        "provider_unavailable",
        bounded(errorMessage(error), MAX_ISSUE_MESSAGE_CHARS).text,
        { cause: error },
      );
    }
    ensureNotCancelled(call);

    const constraints = contract.inputConstraints;
    const text = [
      `Input contract ${contract.ref.id}@${contract.ref.version}`,
      "Constraint source: trusted skill input contract",
      ...describeDataSchema(contract.input),
      ...(constraints === undefined
        ? []
        : [
            "Constraint source: adapter semantic constraint",
            ...Object.keys(constraints)
              .sort()
              .map((field) => `- ${field}: ${constraints[field]}`),
          ]),
    ].join("\n");
    const offset = readInputContractOffset(
      request.cursor,
      contractRef,
      document.ref.contentHash,
      text.length,
    );
    if (!isSurrogateBoundary(text, offset)) {
      throw invalidInputCursor();
    }
    const pageSize = Math.min(
      resolved.maxSummaryChars,
      call.limits.maxReadChars,
      call.limits.maxResponseBytes,
      MAX_INPUT_CONTRACT_PAGE_CHARS,
    );
    const end = pageEnd(text, offset, pageSize);
    const content = text.slice(offset, end);
    const truncated = end < text.length;
    const createdAtProjected = document.createdAt === undefined;
    const entry: ContextEntry = {
      id: `${descriptorId(document.ref)}:${INPUT_CONTRACT_SECTION}`,
      type: "skill",
      source: "skill",
      title: bounded(
        `${document.ref.skillId} input contract`,
        MAX_PROVIDER_NAME_CHARS,
      ).text,
      content,
      createdAt: Math.max(
        0,
        Math.floor(document.createdAt ?? resolved.clock()),
      ),
      provenance: "source",
      freshness: "unknown",
      sourceId: local,
      sourceVersion: document.ref.version,
      contentHash: document.ref.contentHash,
      metadata: {
        section: INPUT_CONTRACT_SECTION,
        skillRef: document.ref,
        contractRef: contract.ref,
        signature: signatureText(
          document.ref.skillId,
          describeSignature(contract.input),
        ),
        createdAtProjected,
      },
    };
    return {
      ref: {
        providerId: id,
        documentId: request.ref.documentId,
        version: document.ref.version,
        contentHash: document.ref.contentHash,
        section: INPUT_CONTRACT_SECTION,
      },
      entry,
      references: [
        referenceOf(
          document.ref,
          `Skill ${document.ref.namespace}/${document.ref.skillId}@${document.ref.version}`,
        ),
      ],
      truncated,
      ...(truncated
        ? {
            nextCursor: encodeInputContractCursor(
              end,
              contractRef,
              document.ref.contentHash,
            ),
          }
        : {}),
    };
  };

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
      request: { limit: number; cursor?: string; query?: string },
      call: ResourceCallContext,
    ): Promise<CapabilityPage> {
      ensureNotCancelled(call);
      const query = request.query?.trim() ?? "";
      let page;
      try {
        // A listing query must filter before paging. Falling back to the
        // unfiltered catalog would return empty pages while the caller keeps
        // following cursors through irrelevant Skills.
        const filters = {
          limit: request.limit,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          compatibility: resolved.compatibility,
          includeCandidates: resolved.candidateTrialStatus !== undefined,
        };
        page = query.length === 0
          ? await resolved.discovery.list(filters)
          : await resolved.discovery.search({ ...filters, query });
      } catch (error) {
        throw toExtensionError(error);
      }
      ensureNotCancelled(call);

      // Resolve the page's contracts together; contract refs are unique per
      // Skill and the page is already bounded. A late abort is re-checked
      // before any descriptor is returned.
      const entries = await Promise.all(page.items.map(async (item) => {
        let trialStatus: "untried" | "tried" | undefined;
        if (resolved.candidateTrialStatus !== undefined && item.candidate !== null && item.release?.status !== "active") {
          if (item.release !== null || item.candidate.status !== "open") return;
          trialStatus = await resolved.candidateTrialStatus(item.ref, item.candidate.candidateRevision);
          if (trialStatus === undefined) return;
        }
        const signature = await signatureOf(item.ref, item.inputContract, item.inlineInputSchema);
        return { item, signature, trialStatus };
      }));
      ensureNotCancelled(call);

      const items: CapabilityDescriptor[] = [];
      let skipped = false;
      for (const entry of entries) {
        if (entry === undefined) continue;
        const { item, signature, trialStatus } = entry;
        const toolName = toolNameOf(item, resolved);
        if (toolName === undefined) {
          skipped = true;
          continue;
        }
        items.push(
          descriptorOf(item, toolName, resolved, signature, trialStatus),
        );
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
      const section = request.ref.section;
      if (section !== undefined && section !== INPUT_CONTRACT_SECTION) {
        throw new ExtensionError(
          "unsupported_operation",
          `skill document section ${
            bounded(section, MAX_ISSUE_MESSAGE_CHARS).text
          } is not supported; supported section: ${INPUT_CONTRACT_SECTION}`,
        );
      }
      if (section !== INPUT_CONTRACT_SECTION && request.cursor !== undefined) {
        throw invalidInputCursor(
          "an input contract cursor requires the inputContract section",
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
      // A capability document id encodes the exact namespace, skill id,
      // version and content hash. When the caller passes it back unchanged,
      // that encoded identity is the anchor, so a `latest` read resolves to
      // the same exact document. A caller that supplies a different flat
      // version/hash still fails the identity check below.
      if (
        (request.ref.version !== undefined &&
          request.ref.version !== ref.version) ||
        (request.ref.contentHash !== undefined &&
          request.ref.contentHash !== ref.contentHash)
      ) {
        // The document id names one exact revision. A different flat anchor
        // asks for a document that id cannot identify, so report the mismatch
        // and the usable shape instead of a bare "not found".
        throw new ExtensionError(
          "resource_version_changed",
          "the requested version/contentHash does not match the exact identity encoded in documentId; pass documentRef {providerId, documentId, version, contentHash} from capability__list unchanged",
        );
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

      if (section === INPUT_CONTRACT_SECTION) {
        return readInputContract(request, call, local, document);
      }

      const content = bounded(document.content, resolved.maxSummaryChars);
      const createdAtProjected = document.createdAt === undefined;
      // K4 carries the bounded signature next to the exact contract identity
      // so a Session can reuse it without repeating this read.
      const signature = await signatureOf(
        document.ref,
        document.inputContract,
        document.inlineInputSchema,
      );
      ensureNotCancelled(call);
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
        metadata: {
          ...documentMetadata(document, createdAtProjected),
          ...(signature === undefined ? {} : { signature }),
          ...(resolved.contractResolver === undefined
            ? {}
            : { inputContractSection: INPUT_CONTRACT_SECTION }),
        },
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
