import type { MindMessage } from "@ludensagent/core/protocol/message.ts";

/** Mirrors the provider's turn boundary for sizing without changing request messages. */
export function messagesForContextSizing(
  messages: readonly MindMessage[],
  historicalViews?: WeakMap<MindMessage, MindMessage>
): MindMessage[] {
  let lastUserIndex = messages.length - 1;
  for (; lastUserIndex >= 0; lastUserIndex -= 1) {
    const { role, metadata } = messages[lastUserIndex];
    if (
      role === "user" &&
      !(metadata?.synthetic === true && metadata.source === "context")
    ) {
      break;
    }
  }
  return messages.map((message, index) => {
    if (index >= lastUserIndex || message.role !== "assistant" || message.reasoningContent === undefined) {
      return message;
    }
    const cached = historicalViews?.get(message);
    if (cached !== undefined) return cached;
    const view = { ...message, reasoningContent: undefined };
    historicalViews?.set(message, view);
    return view;
  });
}
