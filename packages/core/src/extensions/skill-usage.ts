import type { SkillRef } from "@ludens/capabilities/contracts";
import { skillRefKey } from "@ludens/capabilities/registry/identity";
import type {
  ContextEntry,
  ContextSignal,
} from "@ludens/core/context/types.ts";
import {
  baseDocumentRef,
  DEFAULT_RECENT_SKILL_MAPPINGS,
  MAX_USAGE_SIGNATURE_CHARS,
  isSkillHandle,
  type ToolHandleStore,
} from "@ludens/core/extensions/tool-projection.ts";
import type { ResourceRef } from "@ludens/core/extensions/types.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludens/core/protocol/guards.ts";

/**
 * K4: at most five recently read Skill contracts travel in the runtime tail.
 * The ledger only records what the Agent already read; it never reads,
 * executes, or selects a Skill on its own.
 */
export const SKILL_USAGE_LIMIT = 5;

export interface SkillUsageEntry {
  readonly ref: SkillRef;
  readonly docRef?: ResourceRef;
  readonly signature?: string;
}

export interface SkillUsageLedger {
  /** Records one successfully read Skill document; other entries are ignored. */
  record(sessionId: string, entry: ContextEntry, docRef?: ResourceRef): void;
  /** Entries for one Session, most recently read first. */
  snapshot(sessionId: string): readonly SkillUsageEntry[];
  /**
   * Bounded runtime fact for the next Model Call, or undefined when empty.
   * When a Session `ToolHandleStore` is supplied, entries project onto `sk_...`
   * handles (and `ref: doc_...` when recorded) without raw SHA-256 hash noise.
   */
  signal(
    sessionId: string,
    createdAt: number,
    handles?: ToolHandleStore,
  ): ContextSignal | undefined;
}

function usageOf(
  entry: ContextEntry,
  docRef?: ResourceRef,
): SkillUsageEntry | undefined {
  if (entry.type !== "skill") {
    return undefined;
  }
  const metadata = entry.metadata;
  if (!isRecord(metadata) || !isRecord(metadata.skillRef)) {
    return undefined;
  }
  const { namespace, skillId, version, contentHash } = metadata.skillRef;
  if (
    !isNonEmptyString(namespace) ||
    !isNonEmptyString(skillId) ||
    !isNonEmptyString(version) ||
    !isNonEmptyString(contentHash)
  ) {
    return undefined;
  }
  const signature = metadata.signature;
  // Omit `section` so the stored ref maps to the same document handle as
  // `capability__list` and can be reused for any section read.
  const normalizedDocRef = baseDocumentRef(docRef);
  return {
    ref: { namespace, skillId, version, contentHash },
    ...(normalizedDocRef === undefined ? {} : { docRef: normalizedDocRef }),
    ...(isNonEmptyString(signature) &&
    signature.length <= MAX_USAGE_SIGNATURE_CHARS
      ? { signature }
      : {}),
  };
}

function renderLine(
  entry: SkillUsageEntry,
  handles: ToolHandleStore | undefined,
): string {
  if (handles === undefined) {
    const ref = `${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version} #${entry.ref.contentHash}`;
    return entry.signature === undefined
      ? `- ${ref}`
      : `- ${ref}\n  ${entry.signature}`;
  }
  const identifier = handles.preferredSkillIdentifier(entry.ref);
  const docPart =
    entry.docRef === undefined
      ? undefined
      : `ref: ${handles.projectDocumentRef(entry.docRef)}`;
  if (
    !isSkillHandle(identifier) &&
    entry.signature !== undefined &&
    entry.signature.startsWith(`${identifier}(`)
  ) {
    return docPart === undefined
      ? `- ${entry.signature}`
      : `- ${entry.signature} [${docPart}]`;
  }
  const ref = isSkillHandle(identifier)
    ? `${identifier} (${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version}${
        docPart === undefined ? "" : `, ${docPart}`
      })`
    : docPart === undefined
      ? identifier
      : `${identifier} (${docPart})`;
  return entry.signature === undefined
    ? `- ${ref}`
    : `- ${ref}\n  ${entry.signature}`;
}

export function createSkillUsageLedger(): SkillUsageLedger {
  const sessions = new Map<string, SkillUsageEntry[]>();
  return {
    record(sessionId, entry, docRef) {
      const usage = usageOf(entry, docRef);
      if (usage === undefined) {
        return;
      }
      const key = skillRefKey(usage.ref);
      const current = sessions.get(sessionId) ?? [];
      const previous = current.find((item) => skillRefKey(item.ref) === key);
      const merged: SkillUsageEntry = {
        ...usage,
        ...(usage.docRef === undefined && previous?.docRef !== undefined
          ? { docRef: previous.docRef }
          : {}),
      };
      const next = [
        merged,
        ...current.filter((item) => skillRefKey(item.ref) !== key),
      ];
      sessions.set(sessionId, next.slice(0, SKILL_USAGE_LIMIT));
    },
    snapshot(sessionId) {
      return [...(sessions.get(sessionId) ?? [])];
    },
    signal(sessionId, createdAt, handles) {
      const entries = sessions.get(sessionId);
      if (entries === undefined || entries.length === 0) {
        return undefined;
      }
      if (handles !== undefined) {
        // Pre-register all entries so colliding versions/hashes disambiguate symmetrically.
        for (const entry of entries) {
          handles.projectSkillRef(entry.ref);
        }
      }
      const header =
        handles === undefined
          ? "Skill contracts read in this Session (exact ref; most recent first):"
          : "Skill contracts read in this Session (use skill name in skill__execute; most recent first):";
      return {
        id: "session.skill-contracts-read",
        kind: "observation",
        summary: [
          header,
          ...entries.map((entry) => renderLine(entry, handles)),
        ].join("\n"),
        source: "skill",
        createdAt,
      };
    },
  };
}

const MAX_RENDERED_SIGNATURES = 6;

function handleSequenceNumber(handle: string): number {
  const parsed = Number.parseInt(handle.slice(handle.lastIndexOf("_") + 1), 10);
  return Number.isSafeInteger(parsed) ? parsed : 0;
}

/**
 * Bounded runtime fact preserving recent discovered Skills and `ref: doc_...`
 * handles from this Session across context compaction. Compact parameter
 * signatures are rendered for at most `MAX_RENDERED_SIGNATURES` entries
 * (prioritizing used/published Skills first via `recentSkillMappings`), keeping
 * extra catalog-browsed handles lightweight so discovery pages do not bloat the
 * runtime tail. It excludes Skills already listed in
 * `session.skill-contracts-read` and never implies a contract was read.
 */
export function activeSkillHandlesSignal(
  handles: ToolHandleStore,
  createdAt: number,
  excludedRefs: readonly SkillRef[] = [],
  limit = DEFAULT_RECENT_SKILL_MAPPINGS,
): ContextSignal | undefined {
  if (!Number.isFinite(limit) || limit <= 0) {
    return undefined;
  }
  const excluded = new Set(excludedRefs.map(skillRefKey));
  const selectedMappings = handles
    .recentSkillMappings(limit + excluded.size, { includeUnavailable: false })
    .filter((mapping) => !excluded.has(skillRefKey(mapping.skillRef)))
    .slice(0, limit);
  if (selectedMappings.length === 0) {
    return undefined;
  }
  const signatureAllowedHandles = new Set(
    selectedMappings
      .filter((mapping) => mapping.signature !== undefined)
      .slice(0, MAX_RENDERED_SIGNATURES)
      .map((mapping) => mapping.skillHandle),
  );
  // Render by discovery order so resolving an active handle keeps the summary stable.
  const mappings = [...selectedMappings].sort(
    (left, right) =>
      handleSequenceNumber(right.skillHandle) -
      handleSequenceNumber(left.skillHandle),
  );
  const readableItems: string[] = [];
  const collidedLines: string[] = [];
  for (const mapping of mappings) {
    const identifier = handles.preferredSkillIdentifier(mapping.skillRef);
    const signature = signatureAllowedHandles.has(mapping.skillHandle)
      ? mapping.signature
      : undefined;
    const hint = signature === undefined
      ? ""
      : signature.startsWith(`${mapping.skillRef.skillId}(`)
        ? ` inputs${signature.slice(mapping.skillRef.skillId.length)}`
        : ` ${signature}`;
    const docPart =
      mapping.documentHandle === undefined
        ? undefined
        : `ref: ${mapping.documentHandle}`;
    if (isSkillHandle(identifier)) {
      collidedLines.push(
        `- ${mapping.skillRef.namespace}/${mapping.skillRef.skillId}@${mapping.skillRef.version} -> skill: ${identifier}${docPart === undefined ? "" : `, ${docPart}`}${hint}`,
      );
    } else {
      readableItems.push(
        `${identifier}${docPart === undefined ? "" : ` (${docPart})`}${hint}`,
      );
    }
  }
  return {
    id: "session.active-skill-handles",
    kind: "observation",
    summary: [
      "Discovered skills in this Session (skill__execute / resource__read):",
      ...(readableItems.length === 0 ? [] : [`- ${readableItems.join("; ")}`]),
      ...collidedLines,
    ].join("\n"),
    source: "skill",
    createdAt,
  };
}
