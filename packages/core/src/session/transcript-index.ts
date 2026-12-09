import type { TranscriptLookup, TranscriptStore } from "@ludensagent/core/session/storage.ts";
import { clone } from "@ludensagent/core/session/store-utils.ts";
import type { MessageId, RunId, SessionId, ToolCall, ToolCallId, TranscriptEntry } from "@ludensagent/core/session/types.ts";

export function createTranscriptRecords(entries: TranscriptEntry[] = []) {
  const messages = new Map<MessageId, TranscriptEntry>();
  const owners = new Map<ToolCallId, TranscriptEntry>();
  const outputs = new Map<RunId, { content?: string; calls: ToolCall[][] }>();
  let indexedMessages = 0;
  let indexedOwners = 0;

  // Both indexes advance over the same append-only entries and expire with their collection.
  const indexMessages = () => {
    for (; indexedMessages < entries.length; indexedMessages++) {
      const entry = entries[indexedMessages];
      const { message } = entry;
      messages.set(message.id, entry);
      const runId = message.metadata?.runId;
      if (message.role !== "assistant" || runId === undefined) continue;
      const output = outputs.get(runId) ?? { calls: [] };
      if (typeof message.content === "string") output.content = message.content;
      if (message.toolCalls) output.calls.push(message.toolCalls);
      outputs.set(runId, output);
    }
  };

  const lookup: TranscriptLookup = {
    has(id) {
      indexMessages();
      return messages.has(id);
    },
    get(id) {
      indexMessages();
      const entry = messages.get(id);
      return entry && clone(entry);
    },
    toolCallOwner(id) {
      while (!owners.has(id) && indexedOwners < entries.length) {
        const entry = entries[indexedOwners];
        if (entry.message.role === "assistant") {
          for (const call of entry.message.toolCalls ?? []) {
            if (!owners.has(call.id)) owners.set(call.id, entry);
          }
        }
        indexedOwners++;
      }
      const metadata = owners.get(id)?.message.metadata;
      return metadata && { runId: metadata.runId, turnId: metadata.turnId };
    },
    assistantOutput(runId) {
      indexMessages();
      const output = outputs.get(runId);
      return output && {
        ...(output.content === undefined ? {} : { content: output.content }),
        toolCalls: output.calls.flatMap((calls) => calls.map(({ id, name }) => ({ id, name }))),
      };
    },
  };
  return { entries, lookup };
}

export async function readTranscriptLookup(store: TranscriptStore, sessionId: SessionId) {
  if (store.lookup) return store.lookup(sessionId);
  return createTranscriptRecords(await store.read(sessionId)).lookup;
}
