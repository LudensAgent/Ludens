import type { SkillRef } from "@ludens/capabilities/contracts";
import { skillRefKey } from "@ludens/capabilities/registry/identity";
import type {
  ContextEntry,
  ContextSignal,
} from "@ludens/core/context/types.ts";
import type { ToolHandleStore } from "@ludens/core/extensions/tool-projection.ts";
import {
  isNonEmptyString,
  isRecord,
} from "@ludens/core/protocol/guards.ts";

/**
 * K4: at most eight Skill contracts the Agent read travel in the runtime
 * tail. The ledger only records what the Agent already read; it never reads,
 * executes, or selects a Skill on its own.
 */
export const SKILL_USAGE_LIMIT = 8;

/**
 * The provider's bounded signature is at most this long. A larger signature
 * from another provider is omitted rather than truncated or trusted.
 */
const MAX_USAGE_SIGNATURE_CHARS = 300;

export interface SkillUsageEntry {
  readonly ref: SkillRef;
  readonly signature?: string;
}

export interface SkillUsageLedger {
  /** Records one successfully read Skill document; other entries are ignored. */
  record(sessionId: string, entry: ContextEntry): void;
  /** Entries for one Session, most recently read first. */
  snapshot(sessionId: string): readonly SkillUsageEntry[];
  /**
   * Bounded runtime fact for the next Model Call, or undefined when empty.
   * When a Session `ToolHandleStore` is supplied, entries project onto `sk_N`
   * handles without raw SHA-256 hash noise.
   */
  signal(
    sessionId: string,
    createdAt: number,
    handles?: ToolHandleStore,
  ): ContextSignal | undefined;
}

function usageOf(entry: ContextEntry): SkillUsageEntry | undefined {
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
  return {
    ref: { namespace, skillId, version, contentHash },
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
  const ref =
    handles === undefined
      ? `${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version} #${entry.ref.contentHash}`
      : `${handles.projectSkillRef(entry.ref)} (${entry.ref.namespace}/${entry.ref.skillId}@${entry.ref.version})`;
  return entry.signature === undefined
    ? `- ${ref}`
    : `- ${ref}\n  ${entry.signature}`;
}

export function createSkillUsageLedger(): SkillUsageLedger {
  const sessions = new Map<string, SkillUsageEntry[]>();
  return {
    record(sessionId, entry) {
      const usage = usageOf(entry);
      if (usage === undefined) {
        return;
      }
      const key = skillRefKey(usage.ref);
      const current = sessions.get(sessionId) ?? [];
      const next = [
        usage,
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
      const header =
        handles === undefined
          ? "Skill contracts read in this Session (exact ref; most recent first):"
          : "Skill contracts read in this Session (use sk_N in skill__execute; most recent first):";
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
