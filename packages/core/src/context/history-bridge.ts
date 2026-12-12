import { isRecord } from "@ludensagent/core/protocol/guards.ts";
import type { TranscriptEntry } from "@ludensagent/core/session/types.ts";
import type { ContextEntry, SequenceCoverage } from "@ludensagent/core/context/types.ts";

export const SLID_HISTORY_BRIDGE_ENTRY_ID = "signal:session.slid-history-bridge";

const MAX_EXCERPT_CHARS = 900;
const LINES_PER_ROLE = 4;
const MAX_EVENT_LINES = 2;
const MAX_PLAN_NOTE_LINES = 1;
const CHATTY_EVENT_TYPE_PATTERN = /(?:^|\.)(?:hurt|health_changed|approached|removed)$/i;
const EXECUTION_PREFIX_PATTERN =
  /^Execution\s+exec_[\w-]+\s+(?:completed|failed|cancelled)\.\s*/i;

/** Quotes transcript evidence for the current history block. */
export function buildSlidHistoryBridge(
  skipped: SequenceCoverage,
  entries: readonly TranscriptEntry[]
): ContextEntry | undefined {
  const header = `Slid-out history excerpt (seq ${skipped.fromSequence}..${skipped.toSequence}, factual continuity only — not a mandatory goal; older details remain in transcript):`;

  const messages = entries.map(({ message }) => message).reverse();
  const callNames = new Map(messages.flatMap(({ toolCalls }) =>
    (toolCalls ?? []).map(({ id, name }) => [id, name] as const)
  ));
  const seenEventTypes = new Set<string>();
  const eventExcerpts = messages
    .flatMap(({ id, role, content, metadata }) => {
      if (
        role !== "user" ||
        metadata?.synthetic !== true ||
        metadata?.source !== "event" ||
        typeof content !== "string"
      ) {
        return [];
      }
      const urgency = /\burgency:\s*(critical|high)\b/i.exec(content)?.[1]?.toLowerCase();
      const eventType = /\btype:\s*([^\s|]+)/.exec(content)?.[1];
      const rawSummary = /\nsummary:\s*([^\n]+?)(?:\s*\|\s*(?:payload|output)=|\s*$)/.exec(
        content
      )?.[1];
      const text = rawSummary?.trim().replace(/\s+/g, " ");
      if (
        !urgency ||
        !eventType ||
        !/^[\w.:-]{1,48}$/.test(eventType) ||
        CHATTY_EVENT_TYPE_PATTERN.test(eventType) ||
        !text ||
        seenEventTypes.has(eventType)
      ) {
        return [];
      }
      seenEventTypes.add(eventType);
      return [{
        id,
        text,
        label: `Event (${eventType}): `,
        critical: urgency === "critical",
      }];
    })
    .sort((a, b) => Number(b.critical) - Number(a.critical))
    .slice(0, MAX_EVENT_LINES);

  const assistantStatements = new Set<string>();
  const assistantExcerpts = messages
    .flatMap(({ id, role, content, metadata }) => {
      if (role !== "assistant" || metadata?.synthetic === true) {
        return [];
      }
      const text = content?.trim().replace(/\s+/g, " ");
      if (!text || assistantStatements.has(text)) {
        return [];
      }
      assistantStatements.add(text);
      return [{ id, text, label: "Assistant said: " }];
    })
    .slice(0, LINES_PER_ROLE);

  const plannedNotes = messages
    .flatMap(({ id, role, metadata, toolCalls }) => {
      if (role !== "assistant" || metadata?.synthetic === true || !toolCalls) {
        return [];
      }
      return toolCalls.flatMap(({ name, arguments: args }) => {
        if (!isRecord(args) || typeof args.note !== "string") {
          return [];
        }
        const text = args.note.trim().replace(/\s+/g, " ");
        if (!text || assistantStatements.has(text)) {
          return [];
        }
        const safeName = /^[\w.-]{1,32}$/.test(name) ? name : undefined;
        const label = safeName ? `Planned note (${safeName}): ` : "Planned note: ";
        return [{ id, text, label }];
      });
    })
    .slice(0, MAX_PLAN_NOTE_LINES);

  const toolOutcomes = messages
    .flatMap(({ id, role, content, metadata, toolCallId }) => {
      if (role !== "tool") {
        return [];
      }
      const rawText = content?.trim().replace(/\s+/g, " ");
      const status = metadata?.toolResultStatus;
      const failed = status === "failed" || status === "cancelled";
      if (
        !rawText ||
        /\bis running(?: in flight)?\.\s*Auto-notified\b/i.test(rawText) ||
        (!failed && /^(?:ok|done|success)[.!]?$/i.test(rawText))
      ) {
        return [];
      }

      const name = metadata?.toolName ?? callNames.get(toolCallId ?? "");
      const safeName = name && /^[\w.-]{1,32}$/.test(name) ? name : undefined;
      const stripped = safeName ? rawText.replace(EXECUTION_PREFIX_PATTERN, "") : rawText;
      const text = stripped.length > 0 ? stripped : rawText;
      const details = [safeName, status]
        .filter((field) => field !== undefined)
        .join(", ");
      const label = details.length === 0 ? "Tool result: " : `Tool result (${details}): `;
      return [{ id, text, label, failed }];
    })
    .sort((a, b) => Number(b.failed) - Number(a.failed))
    .slice(0, LINES_PER_ROLE);
  const excerpts = [...eventExcerpts, ...plannedNotes, ...assistantExcerpts, ...toolOutcomes];
  if (excerpts.length === 0) {
    return undefined;
  }
  const lineSlots = Math.max(2 * LINES_PER_ROLE, excerpts.length);
  const maxLineChars =
    Math.floor((MAX_EXCERPT_CHARS - header.length) / lineSlots) - 1;
  const quoteLine = (label: string, content: string) => {
    const quoted = JSON.stringify(content).replaceAll("<", "\\u003c");
    const limit = maxLineChars - label.length;
    const excerpt = quoted.length <= limit
      ? quoted
      : `${quoted.slice(0, limit - 2).replace(/[\uD800-\uDBFF]$/u, "")}…"`;
    return label + excerpt;
  };
  const references = [...new Set(excerpts.map(({ id }) => `transcript:${id}`))];
  return {
    id: SLID_HISTORY_BRIDGE_ENTRY_ID,
    type: "signal",
    source: "session",
    content: [header, ...excerpts.map(({ label, text }) => quoteLine(label, text))].join("\n"),
    importance: 2,
    createdAt: entries.at(-1)!.appendedAt,
    provenance: "extracted",
    freshness: "historical",
    references,
    synthetic: true,
  };
}
