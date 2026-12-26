/**
 * Session-scoped short handles and LLM-facing payload projection for L5/L6
 * resource and capability tools.
 *
 * Providers and `ResourceService` retain exact cryptographic/versioned
 * identities and stateless cursors. This module sits at the tool seam to:
 * 1. Map verbose opaque Base64/hash handles (`documentRef`, `skillRef`,
 *    pagination cursors) to short deterministic Session handles (`doc_N`,
 *    `sk_N`, `cur_N`) and resolve them back losslessly on subsequent tool calls.
 * 2. Strip machine-only envelope plumbing (`res_...` entry/source ids,
 *    encoded `skill.<b64>` ids, duplicated `contentHash`, raw `skillRef` /
 *    `dependencyRefs`) before tool results enter the LLM context, while
 *    preserving human/agent-meaningful facts, `sourceVersion`, provenance,
 *    freshness, timestamps, L5 domain citation refs (`resourceRef`,
 *    `cognitiveRef`, `spatialRef`), and readable short handles.
 *
 * Unknown, evicted, cross-kind, or foreign-session handles always fail closed;
 * this module never guesses a target, widens scope, or alters provider order.
 */

import type { SkillRef } from "@ludensagent/capabilities/contracts";
import { decodeSkillDocumentId } from "@ludensagent/capabilities/discovery";
import type {
  ContextEntry,
  DocumentReference,
} from "@ludensagent/core/context/types.ts";
import type {
  CapabilityDescriptor,
  CapabilityPage,
  ResourceQueryResult,
  ResourceReadResult,
  ResourceRef,
} from "@ludensagent/core/extensions/types.ts";
import { decodeResourceIdentity, MAX_DESCRIPTOR_SIGNATURE_CHARS } from "@ludensagent/core/extensions/validation.ts";
import {
  metadataField,
  worldObservedAt,
  worldProperty,
  worldSubject,
  worldValue,
} from "@ludensagent/core/extensions/world-facts.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";

export const DEFAULT_MAX_HANDLES_PER_KIND = 512;
export const DEFAULT_RECENT_SKILL_MAPPINGS = 18;
/** Maximum length of a provider or resolver signature retained for later model calls. */
export const MAX_USAGE_SIGNATURE_CHARS = MAX_DESCRIPTOR_SIGNATURE_CHARS;

const SCOPE_TAG_PATTERN = /^[0-9a-z]{2,8}$/;
const DOC_HANDLE_PATTERN = /^doc_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;
const CURSOR_HANDLE_PATTERN = /^cur_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;
const SKILL_HANDLE_PATTERN = /^sk_(?:[0-9a-z]{2,8}_)?[1-9]\d*$/;

const OPAQUE_CURSOR_PREFIXES = ["qcur_", "ccur_", "rcur_"] as const;

/** Sources whose `entry.sourceId` encodes a readable document identity. */
const DOCUMENT_BACKED_ENTRY_SOURCES: ReadonlySet<string> = new Set([
  "knowledge",
  "skill",
]);

/**
 * Metadata keys carrying internal provider/storage plumbing that either
 * duplicate top-level fields or embed raw machine references already projected
 * as short handles. L5 domain citation refs (`resourceRef`, `cognitiveRef`,
 * `spatialRef`) are intentionally retained for `cognitive__analyze` and
 * `learning__propose`.
 */
const INTERNAL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "spatialReadRef",
  "cognitiveReadRef",
  "memoryReadRef",
  "skillRef",
  "dependencyRefs",
  "lineage",
  "provenance",
  "contentHash",
  "sourceId",
  "evidenceRefs",
  "evidenceReferences",
]);

export interface ToolHandleStoreOptions {
  /** Maximum distinct handles retained per kind (`doc`, `cur`, `sk`). */
  readonly maxEntriesPerKind?: number;
  /**
   * Optional short instance tag (2-8 lowercase alphanumeric chars) embedded in
   * emitted handles (`sk_<tag>_1`, `doc_<tag>_1`, `cur_<tag>_1`) so handles
   * from a prior process boot never silently collide on a restored Session.
   */
  readonly scopeTag?: string;
}

export interface ActiveSkillHandleMapping {
  readonly skillHandle: string;
  readonly documentHandle?: string;
  readonly signature?: string;
  readonly skillRef: SkillRef;
  /** Last observed execution blocker when including unavailable mappings. */
  readonly availability?: "unavailable" | "unsupported";
}

export interface ToolHandleStore {
  projectDocumentRef(ref: ResourceRef): string;
  resolveDocumentRef(handle: string): ResourceRef | undefined;
  projectCursor(cursor: string): string;
  resolveCursor(handle: string): string | undefined;
  /** Retains a disclosed input signature for the lifetime of this exact handle. */
  projectSkillRef(
    ref: SkillRef,
    signature?: string,
    options?: {
      readonly markUsed?: boolean;
      readonly availability?: CapabilityDescriptor["availability"] | "unsupported";
    },
  ): string;
  /**
   * Registers `ref` and returns the shortest unambiguous model-facing
   * identifier currently valid in this Session: bare `skillId`, then
   * `namespace/skillId`, then `namespace/skillId@version`, falling back to the
   * exact `sk_...` handle when multiple content hashes share the same version.
   */
  preferredSkillIdentifier(ref: SkillRef): string;
  /**
   * Resolves a Session `sk_...` handle or an unambiguous discovered readable
   * Skill identifier (`namespace/skillId@version`, `namespace/skillId`, or bare
   * `skillId`) back to its exact `SkillRef`, failing closed on unknown,
   * cross-kind, evicted, or ambiguous inputs. Diagnostic lookups can skip
   * the recency update to leave the next model request and eviction order intact.
   */
  resolveSkillRef(handle: string, refreshRecency?: boolean): SkillRef | undefined;
  /** Associates an already-projected Skill with its base document ref for compact recall. */
  rememberSkillDocument(skillRef: SkillRef, documentRef?: ResourceRef): void;
  /** Recent skill mappings. Known execution blockers are excluded before the limit unless requested. */
  recentSkillMappings(limit?: number, options?: { readonly includeUnavailable?: boolean }): readonly ActiveSkillHandleMapping[];
}

export function isSkillUnavailable(availability: unknown): availability is "unavailable" | "unsupported" {
  return availability === "unavailable" || availability === "unsupported";
}

export function isSkillDescriptorUnrunnable(descriptor: {
  readonly availability?: unknown;
  readonly availabilityReason?: unknown;
}): boolean {
  return isSkillUnavailable(descriptor.availability) || (
    descriptor.availability === "unknown" &&
    typeof descriptor.availabilityReason === "string" &&
    /no trusted execution binding proof|latest validation failed/i.test(descriptor.availabilityReason)
  );
}

export function baseDocumentRef(
  ref: ResourceRef | undefined,
): ResourceRef | undefined {
  if (
    ref === undefined ||
    typeof ref.providerId !== "string" ||
    ref.providerId.length === 0 ||
    typeof ref.documentId !== "string" ||
    ref.documentId.length === 0
  ) {
    return undefined;
  }
  return {
    providerId: ref.providerId,
    documentId: ref.documentId,
    ...(typeof ref.version === "string" && ref.version.length > 0
      ? { version: ref.version }
      : {}),
    ...(typeof ref.contentHash === "string" && ref.contentHash.length > 0
      ? { contentHash: ref.contentHash }
      : {}),
  };
}

export function isDocumentHandle(value: string): boolean {
  return DOC_HANDLE_PATTERN.test(value);
}

export function isCursorHandle(value: string): boolean {
  return CURSOR_HANDLE_PATTERN.test(value);
}

export function isSkillHandle(value: string): boolean {
  return SKILL_HANDLE_PATTERN.test(value);
}

function isOpaqueMachineToken(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) {
    return false;
  }
  if (OPAQUE_CURSOR_PREFIXES.some((prefix) => value.startsWith(prefix))) {
    return true;
  }
  if (value.startsWith("res_") && decodeResourceIdentity(value) !== null) {
    return true;
  }
  if (value.startsWith("skill.") && decodeSkillDocumentId(value) !== null) {
    return true;
  }
  return false;
}

function createBoundedHandleMap<T>(
  prefix: string,
  maxEntries: number,
  clone: (value: T) => T,
  onEvict?: (handle: string) => void,
): {
  project(key: string, value: T): string;
  resolve(handle: string, refreshRecency?: boolean): T | undefined;
  resolveUniqueMatch(predicate: (value: T) => boolean): T | undefined;
  peekUniqueMatch(predicate: (value: T) => boolean): T | undefined;
  peekHandleByKey(key: string): string | undefined;
  recentEntries(limit: number): readonly {
    readonly handle: string;
    readonly key: string;
    readonly value: T;
  }[];
} {
  const byKey = new Map<string, string>();
  const byHandle = new Map<string, { readonly key: string; readonly value: T }>();
  let nextId = 1;

  return {
    project(key: string, value: T): string {
      const existing = byKey.get(key);
      if (existing !== undefined) {
        const record = byHandle.get(existing);
        if (record !== undefined) {
          // Refresh insertion order for LRU eviction.
          byHandle.delete(existing);
          byHandle.set(existing, record);
          return existing;
        }
        byKey.delete(key);
      }
      if (byHandle.size >= maxEntries) {
        const oldest = byHandle.keys().next().value;
        if (oldest !== undefined) {
          const evicted = byHandle.get(oldest);
          byHandle.delete(oldest);
          onEvict?.(oldest);
          if (evicted !== undefined) {
            byKey.delete(evicted.key);
          }
        }
      }
      const handle = `${prefix}${nextId}`;
      nextId += 1;
      const stored = clone(value);
      byKey.set(key, handle);
      byHandle.set(handle, { key, value: stored });
      return handle;
    },

    resolve(handle: string, refreshRecency = true): T | undefined {
      const record = byHandle.get(handle);
      if (record === undefined) {
        return undefined;
      }
      if (refreshRecency) {
        byHandle.delete(handle);
        byHandle.set(handle, record);
      }
      return clone(record.value);
    },

    resolveUniqueMatch(predicate: (value: T) => boolean): T | undefined {
      let matchedHandle: string | undefined;
      let matchedRecord: { readonly key: string; readonly value: T } | undefined;
      for (const [handle, record] of byHandle.entries()) {
        if (!predicate(record.value)) {
          continue;
        }
        if (matchedHandle !== undefined) {
          // Ambiguous match across live handles: fail closed.
          return undefined;
        }
        matchedHandle = handle;
        matchedRecord = record;
      }
      if (matchedHandle === undefined || matchedRecord === undefined) {
        return undefined;
      }
      byHandle.delete(matchedHandle);
      byHandle.set(matchedHandle, matchedRecord);
      return clone(matchedRecord.value);
    },

    peekUniqueMatch(predicate: (value: T) => boolean): T | undefined {
      let matchedRecord: { readonly key: string; readonly value: T } | undefined;
      for (const record of byHandle.values()) {
        if (!predicate(record.value)) {
          continue;
        }
        if (matchedRecord !== undefined) {
          return undefined;
        }
        matchedRecord = record;
      }
      return matchedRecord === undefined ? undefined : clone(matchedRecord.value);
    },

    peekHandleByKey(key: string): string | undefined {
      const handle = byKey.get(key);
      return handle !== undefined && byHandle.has(handle) ? handle : undefined;
    },

    recentEntries(limit: number) {
      if (limit <= 0 || byHandle.size === 0) {
        return [];
      }
      const all = [...byHandle.entries()];
      const result: {
        readonly handle: string;
        readonly key: string;
        readonly value: T;
      }[] = [];
      for (
        let index = all.length - 1;
        index >= 0 && result.length < limit;
        index -= 1
      ) {
        const [handle, record] = all[index]!;
        result.push({ handle, key: record.key, value: clone(record.value) });
      }
      return result;
    },
  };
}

function cloneResourceRef(ref: ResourceRef): ResourceRef {
  return {
    providerId: ref.providerId,
    documentId: ref.documentId,
    ...(ref.version === undefined ? {} : { version: ref.version }),
    ...(ref.section === undefined ? {} : { section: ref.section }),
    ...(ref.contentHash === undefined ? {} : { contentHash: ref.contentHash }),
  };
}

function cloneSkillRef(ref: SkillRef): SkillRef {
  return {
    namespace: ref.namespace,
    skillId: ref.skillId,
    version: ref.version,
    contentHash: ref.contentHash,
  };
}

function resourceRefKey(ref: ResourceRef): string {
  return JSON.stringify([
    ref.providerId,
    ref.documentId,
    ref.version ?? null,
    ref.section ?? null,
    ref.contentHash ?? null,
  ]);
}

function skillRefKey(ref: SkillRef): string {
  return JSON.stringify([
    ref.namespace,
    ref.skillId,
    ref.version,
    ref.contentHash,
  ]);
}

/** Creates a bounded, Session-scoped bidirectional handle store. */
export function createToolHandleStore(
  options: ToolHandleStoreOptions = {},
): ToolHandleStore {
  const maxEntries = options.maxEntriesPerKind ?? DEFAULT_MAX_HANDLES_PER_KIND;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError("maxEntriesPerKind must be a positive safe integer");
  }
  const scopeTag = options.scopeTag;
  if (scopeTag !== undefined && !SCOPE_TAG_PATTERN.test(scopeTag)) {
    throw new RangeError(
      "scopeTag must be 2-8 lowercase ASCII alphanumeric characters",
    );
  }
  const tagSegment = scopeTag === undefined ? "" : `${scopeTag}_`;

  const documents = createBoundedHandleMap<ResourceRef>(
    `doc_${tagSegment}`,
    maxEntries,
    cloneResourceRef,
  );
  const cursors = createBoundedHandleMap<string>(
    `cur_${tagSegment}`,
    maxEntries,
    (value) => value,
  );
  const signatures = new Map<string, string>();
  const maxUnavailableEntries = Math.max(maxEntries * 4, 256);
  const unavailableByKey = new Map<string, "unavailable" | "unsupported">();
  const usedEntries = new Map<
    string,
    { readonly key: string; readonly value: SkillRef }
  >();
  const skills = createBoundedHandleMap<SkillRef>(
    `sk_${tagSegment}`,
    maxEntries,
    cloneSkillRef,
    (handle) => {
      signatures.delete(handle);
      usedEntries.delete(handle);
    },
  );
  const skillDocKeys = new Map<string, string>();
  const recordUsedEntry = (
    handle: string,
    key: string,
    ref: SkillRef,
  ): void => {
    usedEntries.delete(handle);
    usedEntries.set(handle, { key, value: cloneSkillRef(ref) });
  };

  return {
    projectDocumentRef(ref: ResourceRef): string {
      return documents.project(resourceRefKey(ref), ref);
    },
    resolveDocumentRef(handle: string): ResourceRef | undefined {
      return isDocumentHandle(handle) ? documents.resolve(handle) : undefined;
    },
    projectCursor(cursor: string): string {
      return cursors.project(cursor, cursor);
    },
    resolveCursor(handle: string): string | undefined {
      return isCursorHandle(handle) ? cursors.resolve(handle) : undefined;
    },
    projectSkillRef(ref, signature, projectOptions) {
      const key = skillRefKey(ref);
      const handle = skills.project(key, ref);
      if (projectOptions?.availability !== undefined) {
        if (isSkillUnavailable(projectOptions.availability)) {
          unavailableByKey.delete(key);
          unavailableByKey.set(key, projectOptions.availability);
          if (unavailableByKey.size > maxUnavailableEntries) {
            const oldestKey = unavailableByKey.keys().next().value;
            if (oldestKey !== undefined) {
              unavailableByKey.delete(oldestKey);
            }
          }
        } else {
          unavailableByKey.delete(key);
        }
      }
      if (
        signature !== undefined &&
        signature.trim().length > 0 &&
        signature.length <= MAX_USAGE_SIGNATURE_CHARS
      ) {
        signatures.set(handle, signature);
      }
      if (projectOptions?.markUsed === true) {
        recordUsedEntry(handle, key, ref);
      }
      return handle;
    },
    preferredSkillIdentifier(ref: SkillRef): string {
      const targetKey = skillRefKey(ref);
      const handle =
        skills.peekHandleByKey(targetKey) ?? skills.project(targetKey, ref);
      const targetRunnable = !unavailableByKey.has(targetKey);
      const candidates = [
        ref.skillId,
        `${ref.namespace}/${ref.skillId}`,
        `${ref.namespace}/${ref.skillId}@${ref.version}`,
      ];
      for (const candidate of candidates) {
        if (
          candidate.length === 0 ||
          isSkillHandle(candidate) ||
          isDocumentHandle(candidate) ||
          isCursorHandle(candidate)
        ) {
          continue;
        }
        const matchesCandidate = (entry: SkillRef): boolean =>
          `${entry.namespace}/${entry.skillId}@${entry.version}` ===
            candidate ||
          `${entry.namespace}/${entry.skillId}` === candidate ||
          entry.skillId === candidate;
        const match =
          skills.peekUniqueMatch(matchesCandidate) ??
          (targetRunnable
            ? skills.peekUniqueMatch(
                (entry) =>
                  matchesCandidate(entry) &&
                  !unavailableByKey.has(skillRefKey(entry)),
              )
            : undefined);
        if (match !== undefined && skillRefKey(match) === targetKey) {
          return candidate;
        }
      }
      return handle;
    },
    resolveSkillRef(handle, refreshRecency = true) {
      if (isSkillHandle(handle)) {
        const resolved = skills.resolve(handle, refreshRecency);
        if (resolved !== undefined && refreshRecency) {
          recordUsedEntry(handle, skillRefKey(resolved), resolved);
        }
        return resolved;
      }
      if (
        handle.length === 0 ||
        isDocumentHandle(handle) ||
        isCursorHandle(handle)
      ) {
        return undefined;
      }
      // Allow unambiguous resolution by discovered readable Skill identifier
      // (`namespace/skillId@version`, `namespace/skillId`, or bare `skillId`)
      // restricted strictly to Skills already projected in this Session.
      // When a superseded/unavailable version shares the same identifier,
      // fall back to the sole runnable match while still failing closed on
      // multiple runnable matches.
      const lookup = refreshRecency ? skills.resolveUniqueMatch : skills.peekUniqueMatch;
      const matchesHandle = (ref: SkillRef): boolean =>
        `${ref.namespace}/${ref.skillId}@${ref.version}#${ref.contentHash}` ===
          handle ||
        `${ref.namespace}/${ref.skillId}@${ref.version}` === handle ||
        `${ref.skillId}@${ref.version}` === handle ||
        `${ref.namespace}/${ref.skillId}` === handle ||
        ref.skillId === handle;
      const resolved =
        lookup(matchesHandle) ??
        lookup(
          (ref) =>
            matchesHandle(ref) && !unavailableByKey.has(skillRefKey(ref)),
        );
      if (resolved !== undefined && refreshRecency) {
        const key = skillRefKey(resolved);
        recordUsedEntry(skills.project(key, resolved), key, resolved);
      }
      return resolved;
    },
    rememberSkillDocument(skillRef: SkillRef, documentRef?: ResourceRef): void {
      const normalized = baseDocumentRef(documentRef);
      if (normalized === undefined) {
        return;
      }
      const key = skillRefKey(skillRef);
      const docKey = resourceRefKey(normalized);
      skillDocKeys.delete(key);
      skillDocKeys.set(key, docKey);
      if (skillDocKeys.size > maxEntries) {
        const oldest = skillDocKeys.keys().next().value;
        if (oldest !== undefined) {
          skillDocKeys.delete(oldest);
        }
      }
    },
    recentSkillMappings(
      limit = DEFAULT_RECENT_SKILL_MAPPINGS,
      options,
    ): readonly ActiveSkillHandleMapping[] {
      if (limit <= 0) {
        return [];
      }
      const selected: {
        readonly handle: string;
        readonly key: string;
        readonly value: SkillRef;
      }[] = [];
      const includeUnavailable = options?.includeUnavailable === true;
      const seenHandles = new Set<string>();
      const usedList = [...usedEntries.entries()];
      for (
        let index = usedList.length - 1;
        index >= 0 && selected.length < limit;
        index -= 1
      ) {
        const [handle, record] = usedList[index]!;
        if (seenHandles.has(handle)) continue;
        if (!includeUnavailable && unavailableByKey.has(record.key)) continue;
        seenHandles.add(handle);
        selected.push({
          handle,
          key: record.key,
          value: cloneSkillRef(record.value),
        });
      }
      const candidates = skills.recentEntries(
        includeUnavailable ? limit + seenHandles.size : maxEntries,
      );
      for (
        let index = 0;
        index < candidates.length && selected.length < limit;
        index += 1
      ) {
        const entry = candidates[index]!;
        if (seenHandles.has(entry.handle)) {
          continue;
        }
        if (!includeUnavailable && unavailableByKey.has(entry.key)) {
          continue;
        }
        seenHandles.add(entry.handle);
        selected.push(entry);
      }
      return selected.map((entry) => {
        const docKey = skillDocKeys.get(entry.key);
        const documentHandle =
          docKey === undefined ? undefined : documents.peekHandleByKey(docKey);
        const signature = signatures.get(entry.handle);
        const availability = unavailableByKey.get(entry.key);
        return {
          skillHandle: entry.handle,
          ...(availability === undefined ? {} : { availability }),
          ...(signature === undefined ? {} : { signature }),
          ...(documentHandle === undefined ? {} : { documentHandle }),
          skillRef: entry.value,
        };
      });
    },
  };
}

/**
 * Resolves a tool `cursor` argument at the tool boundary. Short cursor handles
 * (`cur_N`) resolve through the Session store, cross-kind handles (`doc_N`,
 * `sk_N`) fail closed, and raw legacy cursors pass through to `ResourceService`.
 */
export function resolveCursorInput(
  raw: unknown,
  handles: ToolHandleStore,
):
  | { readonly ok: true; readonly cursor?: string }
  | { readonly ok: false; readonly message: string } {
  if (typeof raw !== "string") {
    return { ok: true };
  }
  if (isDocumentHandle(raw) || isSkillHandle(raw)) {
    return {
      ok: false,
      message: `Handle ${raw} is not a pagination cursor; pass nextCursor (cur_N) from a previous page.`,
    };
  }
  if (!isCursorHandle(raw)) {
    return { ok: true, cursor: raw };
  }
  const resolved = handles.resolveCursor(raw);
  if (resolved === undefined) {
    return {
      ok: false,
      message: `Unknown or expired cursor handle ${raw}; rerun the query or list to obtain a current cursor.`,
    };
  }
  return { ok: true, cursor: resolved };
}

function documentRefFromIdentity(encodedId: string): ResourceRef | undefined {
  const decoded = decodeResourceIdentity(encodedId);
  if (decoded === null || decoded.kind !== "document") {
    return undefined;
  }
  return {
    providerId: decoded.providerId,
    documentId: decoded.key,
  };
}

function readRefFromRecord(value: unknown): ResourceRef | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const providerId = value.providerId;
  const documentId = value.documentId;
  if (
    typeof providerId !== "string" ||
    providerId.length === 0 ||
    typeof documentId !== "string" ||
    documentId.length === 0
  ) {
    return undefined;
  }
  return {
    providerId,
    documentId,
    ...(typeof value.version === "string" && value.version.length > 0
      ? { version: value.version }
      : {}),
    ...(typeof value.section === "string" && value.section.length > 0
      ? { section: value.section }
      : {}),
    ...(typeof value.contentHash === "string" && value.contentHash.length > 0
      ? { contentHash: value.contentHash }
      : {}),
  };
}

function readSkillRefFromRecord(value: unknown): SkillRef | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { namespace, skillId, version, contentHash } = value;
  if (
    typeof namespace !== "string" ||
    namespace.length === 0 ||
    typeof skillId !== "string" ||
    skillId.length === 0 ||
    typeof version !== "string" ||
    version.length === 0 ||
    typeof contentHash !== "string" ||
    contentHash.length === 0
  ) {
    return undefined;
  }
  return { namespace, skillId, version, contentHash };
}

function readableRefForEntry(entry: ContextEntry): ResourceRef | undefined {
  // Explicit read refs from spatial/cognitive/memory adapters take precedence
  // over `entry.sourceId`, which `ResourceService` namespaces as a document
  // identity even when the provider sets `sourceId: providerId`.
  if (isRecord(entry.metadata)) {
    const explicit =
      readRefFromRecord(entry.metadata.spatialReadRef) ??
      readRefFromRecord(entry.metadata.cognitiveReadRef) ??
      readRefFromRecord(entry.metadata.memoryReadRef);
    if (explicit !== undefined) {
      return explicit;
    }
  }
  if (
    DOCUMENT_BACKED_ENTRY_SOURCES.has(entry.source) &&
    entry.sourceId !== undefined
  ) {
    const decoded = documentRefFromIdentity(entry.sourceId);
    if (decoded !== undefined) {
      return {
        ...decoded,
        ...(entry.sourceVersion === undefined
          ? {}
          : { version: entry.sourceVersion }),
        ...(entry.contentHash === undefined
          ? {}
          : { contentHash: entry.contentHash }),
      };
    }
  }
  return undefined;
}

function projectMetadata(
  metadata: ContextEntry["metadata"],
): Record<string, unknown> | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined || INTERNAL_METADATA_KEYS.has(key)) {
      continue;
    }
    if (isOpaqueMachineToken(value)) {
      continue;
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every(isOpaqueMachineToken)
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length === 0 ? undefined : filtered;
}

function formatRelativeAge(
  now: number | undefined,
  occurredAt: number,
): string | undefined {
  if (
    now === undefined ||
    !Number.isFinite(now) ||
    !Number.isFinite(occurredAt) ||
    occurredAt <= 0
  ) {
    return undefined;
  }
  const deltaMs = Math.max(0, now - occurredAt);
  if (deltaMs < 60_000) {
    return `${Math.floor(deltaMs / 1_000)}s ago`;
  }
  if (deltaMs < 3_600_000) {
    return `${Math.floor(deltaMs / 60_000)}m ago`;
  }
  if (deltaMs < 172_800_000) {
    return `${Math.floor(deltaMs / 3_600_000)}h ago`;
  }
  return `${Math.floor(deltaMs / 86_400_000)}d ago`;
}

function projectContextEntry(
  entry: ContextEntry,
  handles: ToolHandleStore,
  now?: number,
): Record<string, unknown> {
  const readableRef = readableRefForEntry(entry);
  const skillRef = isRecord(entry.metadata)
    ? readSkillRefFromRecord(entry.metadata.skillRef)
    : undefined;
  const metadata = projectMetadata(entry.metadata);
  const readableRefs = entry.references?.filter(
    (item) => !isOpaqueMachineToken(item),
  );
  const projectedRef =
    readableRef === undefined
      ? undefined
      : handles.projectDocumentRef(readableRef);
  if (
    skillRef !== undefined &&
    isRecord(entry.metadata) &&
    isSkillDescriptorUnrunnable(entry.metadata)
  ) {
    handles.projectSkillRef(skillRef, undefined, {
      availability:
        entry.metadata.availability === "unsupported"
          ? "unsupported"
          : "unavailable",
    });
  }
  const projectedSkill =
    skillRef === undefined
      ? undefined
      : handles.preferredSkillIdentifier(skillRef);
  if (skillRef !== undefined && readableRef !== undefined) {
    handles.rememberSkillDocument(skillRef, readableRef);
  }
  const age =
    entry.source === "memory"
      ? formatRelativeAge(now, entry.createdAt)
      : undefined;
  return {
    type: entry.type,
    source: entry.source,
    ...(entry.sourceVersion === undefined
      ? {}
      : { sourceVersion: entry.sourceVersion }),
    ...(entry.title === undefined ? {} : { title: entry.title }),
    content: entry.content,
    createdAt: entry.createdAt,
    ...(age === undefined ? {} : { age }),
    freshness: entry.freshness,
    provenance: entry.provenance,
    ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    ...(readableRefs === undefined || readableRefs.length === 0
      ? {}
      : { references: readableRefs }),
    ...(entry.synthetic === undefined ? {} : { synthetic: entry.synthetic }),
    ...(projectedRef === undefined ? {} : { ref: projectedRef }),
    ...(projectedSkill === undefined ? {} : { skill: projectedSkill }),
    ...(metadata === undefined ? {} : { metadata }),
  };
}

function projectDocumentReference(
  reference: DocumentReference,
  handles: ToolHandleStore,
): Record<string, unknown> {
  const decoded = documentRefFromIdentity(reference.documentId);
  if (decoded !== undefined) {
    const ref: ResourceRef = {
      ...decoded,
      ...(reference.version === undefined ? {} : { version: reference.version }),
      ...(reference.section === undefined ? {} : { section: reference.section }),
      ...(reference.contentHash.length === 0
        ? {}
        : { contentHash: reference.contentHash }),
    };
    return {
      ref: handles.projectDocumentRef(ref),
      ...(reference.summary === undefined ? {} : { summary: reference.summary }),
      ...(reference.version === undefined ? {} : { version: reference.version }),
      ...(reference.section === undefined ? {} : { section: reference.section }),
    };
  }
  return {
    source: reference.source,
    documentId: reference.documentId,
    ...(reference.summary === undefined ? {} : { summary: reference.summary }),
    ...(reference.version === undefined ? {} : { version: reference.version }),
    ...(reference.section === undefined ? {} : { section: reference.section }),
  };
}

/** Projects a `resource__query` response with short handles and filtered entries. */
export function projectQueryResult(
  result: ResourceQueryResult,
  handles: ToolHandleStore,
  now?: number,
): Record<string, unknown> {
  return {
    entries: result.entries.map((entry) =>
      projectContextEntry(entry, handles, now),
    ),
    references: result.references.map((reference) =>
      projectDocumentReference(reference, handles),
    ),
    completeness: result.completeness,
    issues: result.issues,
    truncated: result.truncated,
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: handles.projectCursor(result.nextCursor) }),
  };
}

/** Projects a `resource__read` response without echoing redundant ref copies. */
export function projectReadResult(
  result: ResourceReadResult,
  handles: ToolHandleStore,
  now?: number,
): Record<string, unknown> {
  return {
    ref: handles.projectDocumentRef(result.ref),
    ...(result.ref.version === undefined ? {} : { version: result.ref.version }),
    entry: projectContextEntry(result.entry, handles, now),
    references: result.references.map((reference) =>
      projectDocumentReference(reference, handles),
    ),
    truncated: result.truncated,
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: handles.projectCursor(result.nextCursor) }),
  };
}

/** Projects a `capability__list` page into concise model-facing items and short handles. */
export function projectCapabilityPage(
  page: CapabilityPage,
  handles: ToolHandleStore,
): Record<string, unknown> {
  // Register every Skill and its runnability on the page first so intra-page
  // name or version collisions disambiguate symmetrically regardless of order.
  for (const item of page.items) {
    if (item.skillRef !== undefined) {
      handles.projectSkillRef(item.skillRef, undefined, {
        availability: isSkillDescriptorUnrunnable(item)
          ? "unavailable"
          : item.availability,
      });
    }
  }
  const firstUsage = page.items[0]?.usage;
  const sharedUsage = firstUsage?.type === "tool" && page.items.length > 1 &&
    page.items.every(({ usage }) =>
      usage.type === "tool" && usage.executionToolName === firstUsage.executionToolName)
    ? firstUsage : undefined;
  return {
    ...(sharedUsage === undefined ? {} : { usage: sharedUsage }),
    items: page.items.map((item) => {
      const ref =
        item.documentRef === undefined
          ? undefined
          : handles.projectDocumentRef(item.documentRef);
      let skill: string | undefined;
      if (item.skillRef !== undefined) {
        // A page can exceed store capacity. Attach the observation to the handle live at rendering time.
        handles.projectSkillRef(item.skillRef, item.signature, {
          availability: isSkillDescriptorUnrunnable(item) ? "unavailable" : item.availability,
        });
        handles.rememberSkillDocument(item.skillRef, item.documentRef);
        skill = handles.preferredSkillIdentifier(item.skillRef);
      }
      let description = item.description;
      if (ref !== undefined) {
        const line = description.replace(/\s+/gu, " ").trim();
        // Candidate trial instructions precede the skill's own description.
        const prefix = line.match(/^\[candidate \/ [^\]]+\]\s*/u)?.[0] ?? "";
        const detail = line.slice(prefix.length);
        const preview = Array.from(detail).slice(0, 95).join("");
        description = line;
        if (preview !== detail) {
          const sentence = preview.match(/^.*?[.!?](?=\s)/u)?.[0];
          description = prefix + (sentence ?? `${preview.replace(/\s+\S*$/u, "")}…`);
        }
      }
      return {
        name: item.name,
        description,
        ...(item.signature === undefined ? {} : { signature: item.signature }),
        kind: item.kind,
        availability: item.availability,
        ...(item.version === undefined ? {} : { version: item.version }),
        ...(item.tags === undefined || item.tags.length === 0
          ? {}
          : { tags: [...item.tags] }),
        ...(ref === undefined ? {} : { ref }),
        ...(skill === undefined ? {} : { skill }),
        ...(sharedUsage === undefined ? { usage: item.usage } : {}),
        ...(item.unavailableReason === undefined
          ? {}
          : { unavailableReason: item.unavailableReason }),
        ...(item.availabilityReason === undefined
          ? {}
          : { availabilityReason: item.availabilityReason }),
      };
    }),
    completeness: page.completeness,
    issues: page.issues,
    truncated: page.truncated,
    ...(page.nextCursor === undefined
      ? {}
      : { nextCursor: handles.projectCursor(page.nextCursor) }),
  };
}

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

/** Projects a `world__status` response with compact facts and short cursor handles. */
export function projectWorldStatus(
  result: ResourceQueryResult,
  handles: ToolHandleStore,
): Record<string, unknown> {
  return {
    source: "worldState",
    facts: result.entries.map(compactWorldFact),
    completeness: result.completeness,
    issues: result.issues,
    truncated: result.truncated,
    ...(result.nextCursor === undefined
      ? {}
      : { nextCursor: handles.projectCursor(result.nextCursor) }),
  };
}
