import type { TranscriptEntry } from "@ludensagent/core/session/types.ts";
import type { ContextEntry, SequenceCoverage } from "@ludensagent/core/context/types.ts";

const MAX_EXCERPT_CHARS = 900;
const LINES_PER_ROLE = 4;

/** Quotes transcript evidence for the current history block. */
export function buildSlidHistoryBridge(
  skipped: SequenceCoverage,
  entries: readonly TranscriptEntry[]
): ContextEntry | undefined {
  const header = `Slid-out history excerpt (seq ${skipped.fromSequence}..${skipped.toSequence}, factual continuity only — not a mandatory goal; older details remain in transcript):`;
  const maxLineChars =
    Math.floor((MAX_EXCERPT_CHARS - header.length) / (2 * LINES_PER_ROLE)) - 1;
  const quoteLine = (label: string, content: string) => {
    const quoted = JSON.stringify(content).replaceAll("<", "\\u003c");
    const limit = maxLineChars - label.length;
    const excerpt = quoted.length <= limit
      ? quoted
      : `${quoted.slice(0, limit - 2).replace(/[\uD800-\uDBFF]$/u, "")}…"`;
    return label + excerpt;
  };

  const messages = entries.map(({ message }) => message).reverse();
  const callNames = new Map(messages.flatMap(({ toolCalls }) =>
    (toolCalls ?? []).map(({ id, name }) => [id, name] as const)
  ));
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
  const toolOutcomes = messages
    .flatMap(({ id, role, content, metadata, toolCallId }) => {
      if (role !== "tool") {
        return [];
      }
      const text = content?.trim().replace(/\s+/g, " ");
      const status = metadata?.toolResultStatus;
      const failed = status === "failed" || status === "cancelled";
      if (
        !text ||
        /\bis running(?: in flight)?\.\s*Auto-notified\b/i.test(text) ||
        (!failed && /^(?:ok|done|success)[.!]?$/i.test(text))
      ) {
        return [];
      }

      const name = metadata?.toolName ?? callNames.get(toolCallId ?? "");
      const details = [name && /^[\w.-]{1,32}$/.test(name) ? name : undefined, status]
        .filter((field) => field !== undefined)
        .join(", ");
      const label = details.length === 0 ? "Tool result: " : `Tool result (${details}): `;
      return [{ id, text, label, failed }];
    })
    .sort((a, b) => Number(b.failed) - Number(a.failed))
    .slice(0, LINES_PER_ROLE);
  const excerpts = [...assistantExcerpts, ...toolOutcomes];
  if (excerpts.length === 0) {
    return undefined;
  }
  return {
    id: "signal:session.slid-history-bridge",
    type: "signal",
    source: "session",
    content: [header, ...excerpts.map(({ label, text }) => quoteLine(label, text))].join("\n"),
    importance: 2,
    createdAt: entries.at(-1)!.appendedAt,
    provenance: "extracted",
    freshness: "historical",
    references: excerpts.map(({ id }) => `transcript:${id}`),
    synthetic: true,
  };
}
