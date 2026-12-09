import type { MindMessage } from "@ludensagent/core/protocol/message.ts";
import type {
  FinishReason,
  ModelRequest,
  ModelResponse,
} from "@ludensagent/core/protocol/model.ts";
import type { ModelProvider } from "@ludensagent/core/providers/model-provider.ts";
import type {
  FailureInfo,
  MindRun,
  MindSession,
  MindTrigger,
  MindTurn,
  RunStatus,
} from "@ludensagent/core/session/types.ts";
import type { SessionManager } from "@ludensagent/core/session/session-manager.ts";
import type { SessionStorage } from "@ludensagent/core/session/storage.ts";
import { createInMemorySessionStorage } from "@ludensagent/core/session/in-memory-storage.ts";
import { createSessionManager } from "@ludensagent/core/session/session-manager.ts";
import type {
  AgentLoop,
  AgentLoopDependencies,
  AgentRequestBuilder,
  AgentRunBudget,
} from "@ludensagent/core/agent/types.ts";
import { createAgentLoop } from "@ludensagent/core/agent/agent-loop.ts";
import { createSimpleAgentRequestBuilder } from "@ludensagent/core/agent/request-builder.ts";
import type {
  ToolAccessPolicy,
  ToolDispatcher,
} from "@ludensagent/core/tools/dispatcher.ts";
import { createToolDispatcher } from "@ludensagent/core/tools/dispatcher.ts";
import type { ToolRegistry } from "@ludensagent/core/tools/registry.ts";
import { createToolRegistry } from "@ludensagent/core/tools/registry.ts";
import type { RegisteredTool } from "@ludensagent/core/tools/types.ts";
import { createClock, createIds, userMessage } from "../session/helpers.ts";
import { testTool } from "../tools/helpers.ts";

export type FakeResponse =
  | ModelResponse
  | ((
      request: ModelRequest,
      signal: AbortSignal
    ) => ModelResponse | Promise<ModelResponse>);

export interface FakeProvider extends ModelProvider {
  requests: ModelRequest[];
}

const RESPONSE_METADATA = {
  providerId: "fake",
  model: "fake-model",
};

export function textResponse(
  content: string,
  finishReason: FinishReason = "stop"
): ModelResponse {
  return {
    content,
    finishReason,
    metadata: RESPONSE_METADATA,
  };
}

export function toolResponse(
  calls: Array<{
    id: string;
    name: string;
    arguments?: Record<string, unknown>;
  }>,
  content?: string,
  finishReason: FinishReason = "tool_calls"
): ModelResponse {
  return {
    ...(content === undefined ? {} : { content }),
    toolCalls: calls.map((call) => ({
      id: call.id,
      name: call.name,
      arguments: call.arguments ?? {},
    })),
    finishReason,
    metadata: RESPONSE_METADATA,
  };
}

export function abortableResponse(): FakeResponse {
  return (_request, signal) =>
    new Promise<ModelResponse>((_resolve, reject) => {
      const onAbort = (): void => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
}

export function delayedResponse(
  ms: number,
  response: ModelResponse
): FakeResponse {
  return () =>
    new Promise<ModelResponse>((resolve) => {
      setTimeout(() => resolve(response), ms);
    });
}

export function createFakeProvider(
  responses: FakeResponse[]
): FakeProvider {
  const requests: ModelRequest[] = [];
  let index = 0;

  return {
    id: "fake",
    requests,
    async generate(request, signal) {
      requests.push(request);
      const response = responses[index];
      index += 1;
      if (response === undefined) {
        throw new Error("unexpected model call");
      }
      if (typeof response === "function") {
        return response(request, signal ?? new AbortController().signal);
      }
      return response;
    },
  };
}

export function createWaitTool(
  name = "test__wait"
): { tool: RegisteredTool; calls: () => number } {
  let calls = 0;
  const tool = testTool({
    name,
    timeoutMs: 10_000,
    handler: async (_args, context) => {
      calls += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 10_000);
        const onAbort = (): void => {
          clearTimeout(timer);
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (context.signal.aborted) {
          onAbort();
          return;
        }
        context.signal.addEventListener("abort", onAbort, { once: true });
      });
      return { status: "completed", content: "done" };
    },
  });
  return { tool, calls: () => calls };
}

export interface AgentHarnessOptions {
  responses: FakeResponse[];
  tools?: RegisteredTool[];
  budget?: Partial<AgentRunBudget>;
  systemPrompt?: string;
  maxOutputTokens?: number;
  maxHistoryMessages?: number;
  accessPolicy?: ToolAccessPolicy;
  afterToolBatchCommitted?: AgentLoopDependencies["afterToolBatchCommitted"];
  acceptToolResults?: AgentLoopDependencies["acceptToolResults"];
  onToolResultAcceptanceError?: AgentLoopDependencies["onToolResultAcceptanceError"];
  wrapSessions?: (sessions: SessionManager) => SessionManager;
  dispatcher?: ToolDispatcher;
  requestBuilder?: AgentRequestBuilder;
  requestBuilderFactory?: (context: {
    sessions: SessionManager;
    turn: MindTurn;
    model: string;
  }) => AgentRequestBuilder;
  trigger?: MindTrigger;
  userMessage?: MindMessage;
  defaultGenerators?: boolean;
  model?: string;
}

export interface RunUpdate {
  status: RunStatus;
  failure?: FailureInfo;
}

export interface AgentHarness {
  storage: SessionStorage;
  manager: SessionManager;
  session: MindSession;
  turn: MindTurn;
  run: MindRun;
  registry: ToolRegistry;
  dispatcher: ToolDispatcher;
  provider: FakeProvider;
  loop: AgentLoop;
  budget: AgentRunBudget;
  runUpdates: RunUpdate[];
  cleanup(): Promise<void>;
}

export async function createAgentHarness(
  options: AgentHarnessOptions
): Promise<AgentHarness> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  const clock = createClock();
  const manager = createSessionManager({
    storage,
    clock,
    generateId: createIds(),
  });

  const session = await manager.create("world_agent");
  const turn = await manager.createTurn(
    session.id,
    options.trigger ?? {
      type: "user_input",
      content: "go",
    }
  );
  await manager.updateTurnStatus(session.id, turn.id, "running");
  await manager.appendMessages(session.id, [
    options.userMessage ?? userMessage("msg_user", session.id),
  ]);
  const run = await manager.createRun(session.id, turn.id, "fast");

  const runUpdates: RunUpdate[] = [];
  const instrumented: SessionManager = {
    ...manager,
    updateRunStatus: (sessionId, runId, status, failure) => {
      runUpdates.push({
        status,
        ...(failure === undefined ? {} : { failure }),
      });
      return manager.updateRunStatus(sessionId, runId, status, failure);
    },
  };
  const sessions = options.wrapSessions?.(instrumented) ?? instrumented;

  const registry = createToolRegistry();
  for (const tool of options.tools ?? []) {
    registry.register(tool);
  }
  const dispatcher =
    options.dispatcher ??
    createToolDispatcher({
      registry,
      ...(options.accessPolicy === undefined
        ? {}
        : { accessPolicy: options.accessPolicy }),
    });
  const provider = createFakeProvider(options.responses);

  let requestSequence = 0;
  const requestBuilder =
    options.requestBuilder ??
    options.requestBuilderFactory?.({
      sessions,
      turn,
      model: options.model ?? "fake-model",
    }) ??
    createSimpleAgentRequestBuilder({
      sessions,
      model: options.model ?? "fake-model",
      maxOutputTokens: options.maxOutputTokens ?? 256,
      ...(options.systemPrompt === undefined
        ? {}
        : { systemPrompt: options.systemPrompt }),
      ...(options.maxHistoryMessages === undefined
        ? {}
        : { maxHistoryMessages: options.maxHistoryMessages }),
      generateRequestId: () => `mcall_${++requestSequence}`,
      clock,
    });

  let messageSequence = 0;
  const loop = createAgentLoop({
    sessions,
    tools: registry,
    dispatcher,
    provider,
    requestBuilder,
    ...(options.afterToolBatchCommitted === undefined
      ? {}
      : { afterToolBatchCommitted: options.afterToolBatchCommitted }),
    ...(options.acceptToolResults === undefined
      ? {}
      : { acceptToolResults: options.acceptToolResults }),
    ...(options.onToolResultAcceptanceError === undefined
      ? {}
      : {
          onToolResultAcceptanceError:
            options.onToolResultAcceptanceError,
        }),
    ...(options.defaultGenerators
      ? {}
      : {
          clock,
          generateMessageId: () => `amsg_${++messageSequence}`,
        }),
  });

  const budget: AgentRunBudget = {
    maxModelCalls: options.budget?.maxModelCalls ?? 4,
    maxToolCalls: options.budget?.maxToolCalls ?? 4,
    maxDurationMs: options.budget?.maxDurationMs ?? 2_000,
    ...(options.budget?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: options.budget.maxOutputTokens }),
  };

  return {
    storage,
    manager,
    session,
    turn,
    run,
    registry,
    dispatcher,
    provider,
    loop,
    budget,
    runUpdates,
    cleanup: () => storage.close(),
  };
}

/** Reads opaque tool evidence stored in message metadata. */
export function metadataOf(
  message: MindMessage
): Record<string, unknown> {
  return (message.metadata ?? {}) as Record<string, unknown>;
}

export function runInputOf(harness: AgentHarness, budget = harness.budget) {
  return {
    sessionId: harness.session.id,
    turnId: harness.turn.id,
    runId: harness.run.id,
    reasoningMode: "fast" as const,
    budget,
  };
}
