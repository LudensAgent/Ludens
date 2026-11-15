import { createEventManager } from "../../packages/core/src/events/event-manager.ts";
import type { ExecutionAccessContext } from "../../packages/core/src/execution/types.ts";
import { createInMemorySessionStorage } from "../../packages/core/src/session/in-memory-storage.ts";
import { createSessionManager } from "../../packages/core/src/session/session-manager.ts";
import type {
  DelegatedResearchResources,
  IsolatedResearchRunner,
  ResearchRunOutcome,
} from "../../packages/core/src/subagents/types.ts";
import { SUBAGENT_RESEARCH_CAPABILITY } from "../../packages/core/src/subagents/execution-port.ts";
import { ExecutionError } from "../../packages/core/src/execution/errors.ts";
import { SubagentError } from "../../packages/core/src/subagents/types.ts";
import { createToolRegistry } from "../../packages/core/src/tools/registry.ts";
import { createSharedAdmissionWindow } from "../../packages/core/src/subagents/admission.ts";
import { createSessionWakeupPort } from "../../packages/core/src/events/wakeup.ts";
import { createHookManager } from "../../packages/core/src/hooks/manager.ts";
import { createResearchRuntimeComposition } from "./composition.ts";

function rejectionCode(error: unknown): string | undefined {
  if (error instanceof SubagentError) {
    return error.code;
  }
  if (
    error instanceof ExecutionError &&
    typeof error.details?.code === "string"
  ) {
    return error.details.code;
  }
  return undefined;
}

function completed(taskId: string): ResearchRunOutcome {
  return {
    taskId,
    status: "completed",
    report: {
      summary: "Reference smoke result.",
      conclusions: [
        {
          statement: "The reference read path works.",
          kind: "inference",
          evidenceIds: [],
        },
      ],
      limitations: ["Smoke composition only."],
    },
    evidence: [
      {
        id: "ev_smoke",
        source: "tool_result",
        exposure: "tool_result",
        retrievedAt: 1_000,
        excerpt: "smoke evidence",
        contentHash: "smoke_hash",
      },
    ],
    references: [],
    completeness: "partial",
    truncated: false,
    modelCalls: 1,
    toolCalls: 0,
    durationMs: 1,
    usage: {
      usageReportedCalls: 1,
      usageMissingCalls: 0,
      unsettledCalls: 0,
    },
  };
}

export interface ResearchSmokeRunOptions {
  /** Pass false to verify the no-admission composition path. */
  admission?: boolean;
  /** Pre-hold the only lease to verify a blocked admission rejection. */
  blockedAdmission?: boolean;
  /** Make the delegated resource release fail to verify cleanup reporting. */
  failingRelease?: boolean;
}

export interface ResearchSmokeResult {
  executionId: string;
  status: string;
  delivered: number;
  observations: number;
  wakeups: number;
  subsequentRun: boolean;
  released: boolean;
  resourceReleased: boolean;
  redelivered?: number;
  reason?: string;
  reasonCode?: string;
  observationSummary?: string;
}

/**
 * Executable smoke for the reference composition. It uses the real P1/P5/P6
 * runtime wiring with a deterministic research worker, so it verifies the
 * handoff and delivery plumbing rather than model quality.
 *
 * Run with:
 *   node -e "import('./examples/research-runtime/run-smoke.ts').then(m => m.runResearchSmoke()).then(r => console.log(r))"
 */
export async function runResearchSmoke(
  options: ResearchSmokeRunOptions = {}
): Promise<ResearchSmokeResult> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  let ids = 0;
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_${++ids}`,
  });
  const hooks = createHookManager();
  const session = await sessions.create("smoke_world");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "research smoke",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");

  let wakeups = 0;
  let subsequentRun = false;
  let resourceReleases = 0;
  const deliveries = new Map<
    string,
    { turnId: string; runId?: string }
  >();
  const wakeup = createSessionWakeupPort({
    sessions,
    delivery: {
      async find(deliveryKey) {
        return deliveries.get(deliveryKey) ?? null;
      },
      async save(deliveryKey, record) {
        deliveries.set(deliveryKey, record);
      },
    },
    async startTurn(input) {
      await sessions.updateTurnStatus(
        input.sessionId,
        input.turn.id,
        "running"
      );
      const run = await sessions.createRun(
        input.sessionId,
        input.turn.id,
        "fast"
      );
      wakeups += 1;
      subsequentRun = true;
      return { started: true, runId: run.id };
    },
  });
  const events = createEventManager({
    sessions,
    wakeup,
    clock: () => 1_000,
    generateMessageId: () => `msg_event_${++ids}`,
    generateObservationId: (event) => `msg_obs_${event.id}`,
  });

  const runner: IsolatedResearchRunner = {
    async run(input) {
      try {
        return completed(input.config.taskId);
      } finally {
        await input.resources.release();
      }
    },
  };
  const admission =
    options.admission === false
      ? undefined
      : createSharedAdmissionWindow(
          options.blockedAdmission === true
            ? { maxReadLeases: 1 }
            : {}
        );
  if (admission !== undefined && options.blockedAdmission === true) {
    admission.acquireReadLease({
      ownerSessionId: "other_owner",
      kind: "query",
    });
  }
  const composition = createResearchRuntimeComposition({
    sessions,
    events,
    runner,
    ...(admission === undefined ? {} : { admission }),
    hooks,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    resolveWork: (request) => {
      const resources: DelegatedResearchResources = {
        childSessionId: request.executionId,
        delegationId: "smoke_delegation",
        generation: 1,
        tools: createToolRegistry(),
        isActive: () => true,
        async release() {
          resourceReleases += 1;
          if (options.failingRelease === true) {
            throw new Error("smoke release failure");
          }
        },
      };
      return {
        profile: {
          mode: "fast",
          provider: "smoke",
          model: "smoke-model",
          maxModelCalls: 1,
          maxToolCalls: 1,
          maxDurationMs: 2_000,
          maxOutputTokens: 100,
          context: {
            mode: "fast",
            budget: { maxInputTokens: 2_000, maxOutputTokens: 100 },
            maxHistoryMessages: 10,
            maxDynamicEntries: 4,
            retrieval: "minimal",
          },
        },
        budget: {
          maxModelCalls: 1,
          maxToolCalls: 0,
          maxDurationMs: 2_000,
          maxInputTokensPerCall: 2_000,
          maxOutputTokensPerCall: 100,
          maxTotalInputTokens: 4_000,
          maxTotalOutputTokens: 200,
          maxResultBytes: 8_000,
          maxEvidenceItems: 4,
        },
        grant: {
          delegationId: "smoke_delegation",
          ownerSessionId: session.id,
          principalKey: "smoke",
          providerIds: [],
          toolNames: ["resource__query"],
          expiresAt: 10_000_000,
          authorizationVersion: "smoke_v1",
        },
        resources,
      };
    },
    generateId: (prefix) => `${prefix}_${++ids}`,
    generateEpoch: () => "smoke_epoch",
    generateExecutionId: () => `exec_${++ids}`,
  });

  const access: ExecutionAccessContext = {
    sessionId: session.id,
    actor: "agent",
  };
  let started;
  try {
    started = await composition.runtime.start(
      {
        sessionId: session.id,
        turnId: turn.id,
        runId: "run_smoke",
        toolCallId: "call_smoke",
        capability: SUBAGENT_RESEARCH_CAPABILITY,
        arguments: { task: "smoke research" },
      },
      access
    );
  } catch (error) {
    const expectedLeases = options.blockedAdmission === true ? 1 : 0;
    const code = rejectionCode(error);
    return {
      executionId: "rejected",
      status: "rejected",
      delivered: 0,
      observations: 0,
      wakeups: 0,
      subsequentRun: false,
      released:
        admission === undefined ||
        admission.snapshot().readLeases === expectedLeases,
      resourceReleased: resourceReleases === 1,
      reason: error instanceof Error ? error.message : "rejected",
      ...(code === undefined ? {} : { reasonCode: code }),
    };
  }
  const executionId = started.executionId;
  await sessions.appendMessages(session.id, [
    {
      id: "msg_assistant",
      role: "assistant",
      toolCalls: [
        {
          id: "call_smoke",
          name: SUBAGENT_RESEARCH_CAPABILITY,
          arguments: { task: "smoke research" },
        },
      ],
      createdAt: 1_000,
      metadata: {
        sessionId: session.id,
        turnId: turn.id,
        runId: "run_smoke",
      },
    },
    {
      id: "msg_tool",
      role: "tool",
      toolCallId: "call_smoke",
      content: `Execution ${executionId} is running.`,
      createdAt: 1_000,
      metadata: {
        sessionId: session.id,
        toolResultStatus: "running",
        externalExecutionId: executionId,
      },
    },
  ]);

  let status = "running";
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const snapshot = await composition.runtime.getStatus(
      executionId,
      access
    );
    status = snapshot.status;
    if (status === "completed") {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  composition.reportSessionReady(session, false);
  const delivered = await composition.deliverPending(session.id);
  const redelivered = await composition.deliverPending(session.id);
  const transcript = await sessions.getTranscript(session.id);
  const observationSummary = transcript.find(
    (message) => message.metadata?.contextRefs !== undefined
  )?.content;
  return {
    executionId,
    status,
    delivered,
    observations: delivered,
    wakeups,
    subsequentRun,
    redelivered,
    ...(observationSummary === undefined ? {} : { observationSummary }),
    released:
      admission === undefined ||
      admission.snapshot().readLeases === 0,
    resourceReleased: resourceReleases === 1,
  };
}
