import { createHash } from "node:crypto";

import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type { ModelRequest } from "@ludensagent/core/protocol/model.ts";
import { messagesForContextSizing } from "@ludensagent/core/context/message-sizing.ts";
import type {
  ContextCacheComparison,
  ContextCacheSegments,
  ContextCacheTrace,
  ContextRequestLayout,
  TokenEstimator,
} from "@ludensagent/core/context/types.ts";

/**
 * Request fingerprinting for prompt-cache attribution.
 *
 * The fingerprint covers the union of provider-visible message fields: role,
 * content, tool calls/results, and active-turn reasoning content. The
 * attribution is conservative for dialects that omit active-turn reasoning.
 * Local ids, timestamps, and metadata are excluded from the serialization.
 *
 * `model` covers the model name and explicit thinking mode. It comes first
 * because a different model or thinking mode cannot reuse a provider cache,
 * even when the prompt bytes are identical. `maxOutputTokens` is part of the
 * request body but not of the prompt prefix, so it is not fingerprinted.
 *
 * Byte counts describe this canonical serialization, not the provider's wire
 * encoding, and are therefore approximate.
 */
interface SegmentFingerprint {
  fields: (string | boolean | null)[];
  hash: string;
  bytes: number;
}

export interface FingerprintMemo {
  model?: SegmentFingerprint;
  messages?: SegmentFingerprint[];
  tools?: SegmentFingerprint;
}

function fingerprint(
  previous: SegmentFingerprint | undefined,
  fields: SegmentFingerprint["fields"],
  serialize: () => string
): SegmentFingerprint {
  if (
    previous?.fields.length === fields.length &&
    fields.every((value, index) => value === previous.fields[index])
  ) {
    return previous;
  }
  const bytes = Buffer.from(serialize(), "utf8");
  return {
    fields,
    hash: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

function sameNames(previous: string[], current: string[]): boolean {
  return (
    previous.length === current.length &&
    previous.every((name, index) => current[index] === name)
  );
}

function sameNameSet(previous: string[], current: string[]): boolean {
  if (previous.length !== current.length) {
    return false;
  }
  const left = [...previous].sort();
  const right = [...current].sort();
  return left.every((name, index) => right[index] === name);
}

/** Classifies a tool-list change for cache-break attribution. */
function classifyToolsChange(
  previous: string[],
  current: string[]
): "append" | "reorder" | "modify" | "change" {
  if (
    previous.length < current.length &&
    previous.every((name, index) => current[index] === name)
  ) {
    return "append";
  }
  if (sameNames(previous, current)) {
    return "modify";
  }
  if (sameNameSet(previous, current)) {
    return "reorder";
  }
  return "change";
}

function compareSegments(
  previous: ContextCacheSegments,
  current: ContextCacheSegments,
  layout: ContextRequestLayout,
  messages: { tokens: number; bytes: number }[],
  tools: { tokens: number; bytes: number }
): ContextCacheComparison {
  let commonPrefixTokens = 0;
  let commonPrefixBytes = 0;
  let commonPrefixMessages = 0;
  const addMessage = (index: number | undefined): void => {
    if (index === undefined) {
      return;
    }
    commonPrefixTokens += messages[index]!.tokens;
    commonPrefixBytes += messages[index]!.bytes;
    commonPrefixMessages += 1;
  };
  const diverged = (
    firstDivergent: ContextCacheComparison["firstDivergent"],
    firstDivergentHistoryIndex?: number
  ): ContextCacheComparison => ({
    commonPrefixTokens,
    commonPrefixBytes,
    commonPrefixMessages,
    firstDivergent,
    ...(firstDivergentHistoryIndex === undefined
      ? {}
      : { firstDivergentHistoryIndex }),
  });

  if (previous.model !== current.model) {
    return diverged("model");
  }

  if (previous.system1 !== current.system1) {
    return diverged("system1");
  }
  addMessage(layout.system1);

  if (previous.system2 !== current.system2) {
    return diverged("system2");
  }
  addMessage(layout.system2);

  if (previous.tools !== current.tools) {
    return {
      ...diverged("tools"),
      toolsChange: classifyToolsChange(
        previous.toolNames,
        current.toolNames
      ),
    };
  }
  commonPrefixTokens += tools.tokens;
  commonPrefixBytes += tools.bytes;

  const shared = Math.min(previous.history.length, current.history.length);
  for (let index = 0; index < shared; index += 1) {
    if (previous.history[index] !== current.history[index]) {
      return diverged("history", index);
    }
    addMessage(layout.historyStart + index);
  }
  if (previous.history.length !== current.history.length) {
    // When Call 1's trailing `<runtime_context>` becomes Call 2's pinned
    // `runAnchor` at the exact same wire message index, providers reuse the KV
    // cache across the entire Run-start snapshot before diverging at the first
    // intra-Run message (`shared + 1`).
    if (
      previous.history.length < current.history.length &&
      layout.runAnchor === layout.historyStart + shared &&
      previous.tail !== undefined &&
      current.history[shared] === previous.tail
    ) {
      addMessage(layout.runAnchor);
      return diverged("history", shared + 1);
    }
    return diverged("history", shared);
  }

  if (previous.tail !== current.tail) {
    return diverged("tail");
  }
  addMessage(layout.tail);

  return diverged("none");
}

/**
 * Builds the cache trace for one request.
 *
 * `previous` is the preceding request of the same session. Without it the
 * trace still records segment hashes, but no prefix can be attributed.
 */
export function createCacheTrace(input: {
  request: ModelRequest;
  sizedMessages?: MindMessage[];
  layout: ContextRequestLayout;
  estimator: TokenEstimator;
  previous?: ContextCacheSegments;
  memo?: FingerprintMemo;
  serializeJson?: (value: Record<string, unknown>) => string;
}): ContextCacheTrace {
  const { request, layout, estimator, memo = {}, serializeJson = JSON.stringify } = input;
  const modelFields = [
    request.model, request.reasoning?.enabled ?? false, request.reasoning?.effort ?? null,
  ];
  const model = fingerprint(memo.model, modelFields, () => JSON.stringify(modelFields));
  const sizing = input.sizedMessages ?? messagesForContextSizing(request.messages);
  const messages = sizing.map((message, index) => {
    const header = [
      message.role, message.content ?? null, message.reasoningContent ?? null, message.toolCallId ?? null,
    ];
    const calls = (message.toolCalls ?? []).map((call) => [
      call.id, call.name, call.argumentsError ?? null,
      call.argumentsError !== undefined && call.rawArguments !== undefined
        ? call.rawArguments : serializeJson(call.arguments),
    ]);
    // Header and call tuples have fixed arity. Their scalar values also match
    // when storage returns fresh objects for an unchanged transcript prefix.
    return fingerprint(
      memo.messages?.[index],
      calls.length === 0 ? header : header.concat(calls.flat()),
      () => JSON.stringify([...header, calls])
    );
  });
  const rows = request.tools.map(({ name, description, parameters }) => {
    // toJSON receives "2" inside the canonical tuple and "" when sizing a standalone schema.
    const customJson = typeof parameters.toJSON === "function";
    const json = customJson ? JSON.stringify([name, description, parameters]) : serializeJson(parameters);
    return [name, description, json, customJson] as const;
  });
  const tools = fingerprint(memo.tools, rows.flat(), () =>
    `[${rows.map(([name, description, json, customJson]) =>
      customJson ? json : `[${JSON.stringify(name)},${JSON.stringify(description)},${json}]`
    ).join(",")}]`
  );
  const segments: ContextCacheSegments = {
    model: model.hash,
    system1: messages[layout.system1]!.hash,
    ...(layout.system2 === undefined ? {} : { system2: messages[layout.system2]!.hash }),
    tools: tools.hash,
    toolNames: request.tools.map((tool) => tool.name),
    history: messages.slice(layout.historyStart, layout.historyEnd).map((item) => item.hash),
    ...(layout.tail === undefined ? {} : { tail: messages[layout.tail]!.hash }),
  };
  const measured = sizing.map((message, index) => ({
    tokens: estimator.estimateMessage(message), bytes: messages[index]!.bytes,
  }));
  const toolTokens = request.tools.reduce((total, tool) => total + estimator.estimateTool(tool), 0);
  const totalTokens = measured.reduce((total, item) => total + item.tokens, 0) + toolTokens;
  const previous =
    input.previous === undefined
      ? undefined
      : compareSegments(
          input.previous,
          segments,
          layout,
          measured,
          { tokens: toolTokens, bytes: tools.bytes }
        );
  const cacheablePrefixTokens = previous?.commonPrefixTokens ?? 0;
  memo.model = model;
  memo.messages = messages;
  memo.tools = tools;
  return {
    segments,
    ...(previous === undefined ? {} : { previous }),
    cacheablePrefixTokens,
    cacheablePrefixBytes: previous?.commonPrefixBytes ?? 0,
    totalTokens,
    cacheablePrefixRatio:
      totalTokens === 0 ? 0 : cacheablePrefixTokens / totalTokens,
  };
}
