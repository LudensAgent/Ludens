import { createHash } from "node:crypto";

import type { MindMessage, ToolCall } from "@ludens/core/protocol/message.ts";
import type { ModelRequest, ToolDefinition } from "@ludens/core/protocol/model.ts";
import { messagesForContextSizing } from "@ludens/core/context/message-sizing.ts";
import type {
  ContextCacheComparison,
  ContextCacheSegments,
  ContextCacheTrace,
  ContextRequestLayout,
  TokenEstimator,
} from "@ludens/core/context/types.ts";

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
function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function callArguments(call: ToolCall): string {
  return call.argumentsError !== undefined && call.rawArguments !== undefined
    ? call.rawArguments
    : JSON.stringify(call.arguments);
}

function serializeMessage(message: MindMessage): string {
  return JSON.stringify([
    message.role,
    message.content ?? null,
    message.reasoningContent ?? null,
    message.toolCallId ?? null,
    (message.toolCalls ?? []).map((call) => [
      call.id,
      call.name,
      call.argumentsError ?? null,
      callArguments(call),
    ]),
  ]);
}

function serializeTools(tools: ToolDefinition[]): string {
  return JSON.stringify(
    tools.map((tool) => [tool.name, tool.description, tool.parameters])
  );
}

function fingerprintModel(request: ModelRequest): string {
  return hash(
    JSON.stringify([
      request.model,
      request.reasoning?.enabled ?? false,
      request.reasoning?.effort ?? null,
    ])
  );
}

/** Hashes every provider-visible segment of an assembled request. */
function fingerprintRequest(
  request: ModelRequest,
  layout: ContextRequestLayout
): ContextCacheSegments {
  const messageHash = (index: number): string =>
    hash(serializeMessage(request.messages[index]!));
  const history: string[] = [];
  for (let index = layout.historyStart; index < layout.historyEnd; index += 1) {
    history.push(messageHash(index));
  }
  return {
    model: fingerprintModel(request),
    system1: messageHash(layout.system1),
    ...(layout.system2 === undefined
      ? {}
      : { system2: messageHash(layout.system2) }),
    tools: hash(serializeTools(request.tools)),
    toolNames: request.tools.map((tool) => tool.name),
    history,
    ...(layout.tail === undefined ? {} : { tail: messageHash(layout.tail) }),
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
  request: ModelRequest,
  layout: ContextRequestLayout,
  estimator: TokenEstimator
): ContextCacheComparison {
  let commonPrefixTokens = 0;
  let commonPrefixBytes = 0;
  let commonPrefixMessages = 0;
  const addMessage = (index: number | undefined): void => {
    if (index === undefined) {
      return;
    }
    const message = request.messages[index]!;
    commonPrefixTokens += estimator.estimateMessage(message);
    commonPrefixBytes += byteLength(serializeMessage(message));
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
  commonPrefixTokens += request.tools.reduce(
    (total, tool) => total + estimator.estimateTool(tool),
    0
  );
  commonPrefixBytes += byteLength(serializeTools(request.tools));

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
  layout: ContextRequestLayout;
  estimator: TokenEstimator;
  previous?: ContextCacheSegments;
}): ContextCacheTrace {
  const request = {
    ...input.request,
    messages: messagesForContextSizing(input.request.messages),
  };
  const segments = fingerprintRequest(request, input.layout);
  const totalTokens =
    request.messages.reduce(
      (total, message) => total + input.estimator.estimateMessage(message),
      0
    ) +
    request.tools.reduce(
      (total, tool) => total + input.estimator.estimateTool(tool),
      0
    );
  const previous =
    input.previous === undefined
      ? undefined
      : compareSegments(
          input.previous,
          segments,
          request,
          input.layout,
          input.estimator
        );
  const cacheablePrefixTokens = previous?.commonPrefixTokens ?? 0;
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
