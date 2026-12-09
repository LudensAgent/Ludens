import { randomUUID } from "node:crypto";

import {
  isNonEmptyString,
  isPositiveInteger,
} from "@ludensagent/core/protocol/guards.ts";
import type { ModelCallId } from "@ludensagent/core/protocol/ids.ts";
import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  ModelRequest,
  ReasoningRequest,
} from "@ludensagent/core/protocol/model.ts";
import { validateModelRequest } from "@ludensagent/core/protocol/validation.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import { AgentLoopError } from "@ludensagent/core/agent/errors.ts";
import type {
  AgentModelResolution,
  AgentRequestBuilder,
  AgentRunResolutionInput,
} from "@ludensagent/core/agent/types.ts";

const DEFAULT_MAX_HISTORY_MESSAGES = 100;

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface SimpleAgentRequestBuilderOptions {
  sessions: SessionManager;

  /**
   * Model name, or a resolver evaluated once per build. Resolve from
   * `input.reasoningMode` to give each Run its own model.
   */
  model: AgentModelResolution;

  /** Fallback output cap when the Run Budget does not set one. */
  maxOutputTokens: number;

  /** Stable system prompt. It is prepended to every request. */
  systemPrompt?: string;

  /**
   * Static reasoning transport settings. This builder does not resolve them per
   * Run; use the context request builder for mode-dependent reasoning.
   */
  reasoning?: ReasoningRequest;

  /**
   * Retains only the most recent messages. A retained assistant tool-call group
   * keeps its Tool Results; leading orphan Tool Results are dropped. Defaults
   * to 100 so the transitional builder never sends unbounded history.
   */
  maxHistoryMessages?: number;

  generateRequestId?: () => ModelCallId;
  clock?: () => number;
}

function dedupeById(messages: MindMessage[]): MindMessage[] {
  const seen = new Set<string>();
  const result: MindMessage[] = [];
  for (const message of messages) {
    if (seen.has(message.id)) {
      continue;
    }
    seen.add(message.id);
    result.push(message);
  }
  return result;
}

function trimHistory(
  messages: MindMessage[],
  maxHistoryMessages: number
): MindMessage[] {
  // A tail window never splits a well-formed tool-call group: if the
  // assistant call is retained, its results follow later in the tail; if the
  // call is cut, its retained results are leading tool messages and are
  // dropped here. P3 compaction must preserve the same group invariant.
  let trimmed = messages;
  if (trimmed.length > maxHistoryMessages) {
    trimmed = trimmed.slice(trimmed.length - maxHistoryMessages);
  }
  while (trimmed.length > 0 && trimmed[0].role === "tool") {
    trimmed = trimmed.slice(1);
  }
  return trimmed;
}

/**
 * Builds a ModelRequest from the Active Context plus the transcript tail.
 *
 * Transitional, model-only builder. It does not resolve the ReasoningProfile,
 * ReasoningRequest, or ContextRetrievalPlan per Run, so a Run's mode cannot
 * change all of its execution configuration here. Production reasoning-mode
 * wiring must use createContextAgentRequestBuilder.
 *
 * This is deliberately small and replaceable: P3 owns context selection,
 * compaction, memory/knowledge retrieval, and token budgeting. The builder
 * only reads already-persisted session messages and the supplied tool
 * definitions; it never selects tools or changes goals.
 */
export function createSimpleAgentRequestBuilder(
  options: SimpleAgentRequestBuilderOptions
): AgentRequestBuilder {
  if (
    typeof options.model !== "string" &&
    typeof options.model !== "function"
  ) {
    throw new AgentLoopError(
      "invalid_input",
      "model must be a non-empty string or a resolver function"
    );
  }
  if (
    typeof options.model === "string" &&
    !isNonEmptyString(options.model)
  ) {
    throw new AgentLoopError("invalid_input", "model must be a non-empty string");
  }
  if (!isPositiveInteger(options.maxOutputTokens)) {
    throw new AgentLoopError(
      "invalid_input",
      "maxOutputTokens must be a positive integer"
    );
  }
  if (
    options.systemPrompt !== undefined &&
    !isNonEmptyString(options.systemPrompt)
  ) {
    throw new AgentLoopError(
      "invalid_input",
      "systemPrompt must be a non-empty string when provided"
    );
  }
  if (
    options.maxHistoryMessages !== undefined &&
    !isPositiveInteger(options.maxHistoryMessages)
  ) {
    throw new AgentLoopError(
      "invalid_input",
      "maxHistoryMessages must be a positive integer"
    );
  }
  if (
    options.generateRequestId !== undefined &&
    typeof options.generateRequestId !== "function"
  ) {
    throw new AgentLoopError(
      "invalid_input",
      "generateRequestId must be a function"
    );
  }
  if (options.clock !== undefined && typeof options.clock !== "function") {
    throw new AgentLoopError("invalid_input", "clock must be a function");
  }

  const clock = options.clock ?? (() => Date.now());
  const generateRequestId =
    options.generateRequestId ?? (() => `mcall_${randomUUID()}`);

  const resolveModel = (input: AgentRunResolutionInput): string => {
    const model =
      typeof options.model === "function"
        ? options.model(input)
        : options.model;
    if (!isNonEmptyString(model)) {
      throw new AgentLoopError(
        "invalid_input",
        "resolved model must be a non-empty string"
      );
    }
    return model;
  };

  return {
    async build(input, signal?: AbortSignal) {
      if (isAborted(signal)) {
        throw new AgentLoopError(
          "cancelled",
          "model request build was cancelled"
        );
      }
      const model = resolveModel({
        sessionId: input.sessionId,
        turnId: input.turnId,
        runId: input.runId,
        reasoningMode: input.reasoningMode,
        budget: input.budget,
      });
      const snapshot = await options.sessions.getActiveContext(
        input.sessionId
      );
      const tail = await options.sessions.getTranscript(input.sessionId, {
        fromSequence: snapshot.transcriptAnchor + 1,
      });
      if (isAborted(signal)) {
        throw new AgentLoopError(
          "cancelled",
          "model request build was cancelled"
        );
      }

      const activeMessages = snapshot.items.map((item) => item.message);
      let messages = trimHistory(
        dedupeById([...activeMessages, ...tail]),
        options.maxHistoryMessages ?? DEFAULT_MAX_HISTORY_MESSAGES
      );

      if (messages.length === 0) {
        throw new AgentLoopError(
          "invalid_input",
          "no session messages are available for a model request"
        );
      }

      // Transitional builder: guidance is a bounded runtime-context message
      // after the stable prompt. It is not P3-budgeted; production reasoning
      // wiring should use createContextAgentRequestBuilder.
      const systemMessages: MindMessage[] = [
        ...(options.systemPrompt === undefined
          ? []
          : [
              {
                id: `msg_system_${input.sessionId}`,
                role: "system" as const,
                content: options.systemPrompt,
                createdAt: clock(),
              },
            ]),
        ...(input.toolGuidance === undefined ||
        input.toolGuidance.length === 0
          ? []
          : [
              {
                id: `msg_guidance_${input.sessionId}`,
                role: "system" as const,
                content: input.toolGuidance,
                createdAt: clock(),
              },
            ]),
      ];
      if (systemMessages.length > 0) {
        messages = [...systemMessages, ...messages];
      }

      const maxOutputTokens =
        input.budget.maxOutputTokens ?? options.maxOutputTokens;
      if (!isPositiveInteger(maxOutputTokens)) {
        throw new AgentLoopError(
          "invalid_input",
          "budget.maxOutputTokens must be a positive integer"
        );
      }

      const request: ModelRequest = {
        requestId: generateRequestId(),
        model,
        messages,
        tools: input.tools,
        maxOutputTokens,
        ...(options.reasoning === undefined
          ? {}
          : { reasoning: options.reasoning }),
        metadata: {
          sessionId: input.sessionId,
          turnId: input.turnId,
          runId: input.runId,
          reasoningMode: input.reasoningMode,
        },
      };

      validateModelRequest(request);
      return request;
    },
  };
}
