import { performance } from "node:perf_hooks";

import { createSimpleAgentRequestBuilder } from "../../packages/core/src/agent/request-builder.ts";
import { createEventManager } from "../../packages/core/src/events/event-manager.ts";
import type { MindEvent } from "../../packages/core/src/events/types.ts";
import { createInMemorySessionStorage } from "../../packages/core/src/session/in-memory-storage.ts";
import { createSessionManager } from "../../packages/core/src/session/session-manager.ts";
import { createInMemoryExecutionJournal } from "../../packages/core/src/execution/journal.ts";
import { createExecutionRuntime } from "../../packages/core/src/execution/runtime.ts";
import { createHookManager } from "../../packages/core/src/hooks/manager.ts";
import type { HookEnvelope } from "../../packages/core/src/hooks/types.ts";
import {
  createMetricsCollector,
  diagnoseOptimization,
  type OptimizationDiagnosis,
  type RuntimeMetricFact,
} from "../../packages/core/src/metrics/index.ts";
import type { ModelProvider } from "../../packages/core/src/providers/model-provider.ts";
import { createInMemoryResearchArtifactStore } from "../../packages/core/src/subagents/artifact-store.ts";
import {
  createSubagentExecutionPort,
  SUBAGENT_RESEARCH_CAPABILITY,
} from "../../packages/core/src/subagents/execution-port.ts";
import { REPORT_TOOL_NAME } from "../../packages/core/src/subagents/report-tool.ts";
import { createIsolatedResearchRunner } from "../../packages/core/src/subagents/runner.ts";
import type {
  DelegatedResearchResources,
  ResearchRunConfig,
  ResearchRunOutcome,
} from "../../packages/core/src/subagents/types.ts";
import { createToolRegistry } from "../../packages/core/src/tools/registry.ts";

const SESSION_ID = "ses_bench";
const CHILD_SESSION_ID = "ses_bench_child";
const OWNER_SESSION_ID = "ses_bench";

export interface DiagnosticsOptions {
  /** Research iterations per path. Default 20. */
  iterations?: number;
  /** Minimum facts for advisor output. Defaults to the advisor default. */
  minSamples?: number;
  /** Hook events per path. Default 500. */
  hookEvents?: number;
}

export interface DiagnosticsReport {
  formatVersion: 1;
  generatedAt: number;
  hooks: {
    events: number;
    baselineMs: number;
    managerOnlyMs: number;
    withHandlerMs: number;
    handlerCompleted: number;
    handlerDropped: number;
    handlerTimedOut: number;
  };
  research: {
    iterations: number;
    directMs: number;
    delegatedMs: number;
    acceptanceMs: number;
    completedRuns: number;
    directUsageCoverage: number;
    delegatedUsageCoverage: number;
  };
  context: {
    mainSampleMessages: number;
    mainSerializedBytes: number;
    childRequestSamples: number;
    childMaxSerializedBytes: number;
  };
  mainEventWaitMs: number;
  diagnosis: OptimizationDiagnosis;
}

function researchResources(): DelegatedResearchResources {
  return {
    childSessionId: CHILD_SESSION_ID,
    delegationId: "delegation_bench",
    generation: 1,
    tools: createToolRegistry(),
    isActive: () => true,
    async release() {},
  };
}

function researchGrant() {
  return {
    delegationId: "delegation_bench",
    ownerSessionId: OWNER_SESSION_ID,
    principalKey: "principal_bench",
    providerIds: [],
    toolNames: ["resource__query"],
    expiresAt: 10_000_000,
    authorizationVersion: "bench_v1",
  };
}

function researchProfile() {
  return {
    mode: "fast" as const,
    provider: "scripted",
    model: "scripted-model",
    maxModelCalls: 2,
    maxToolCalls: 2,
    maxDurationMs: 5_000,
    maxOutputTokens: 100,
    context: {
      mode: "fast" as const,
      budget: { maxInputTokens: 2_000, maxOutputTokens: 100 },
      maxHistoryMessages: 10,
      maxDynamicEntries: 4,
      retrieval: "minimal" as const,
    },
  };
}

function researchBudget() {
  return {
    maxModelCalls: 2,
    maxToolCalls: 2,
    maxDurationMs: 5_000,
    maxInputTokensPerCall: 2_000,
    maxOutputTokensPerCall: 100,
    maxTotalInputTokens: 4_000,
    maxTotalOutputTokens: 200,
    maxResultBytes: 8_000,
    maxEvidenceItems: 4,
  };
}

function runConfig(taskId: string): ResearchRunConfig {
  return {
    taskId,
    parent: {
      sessionId: OWNER_SESSION_ID,
      turnId: "turn_bench",
      runId: "run_bench",
      toolCallId: `call_${taskId}`,
    },
    profile: researchProfile(),
    budget: researchBudget(),
    grant: researchGrant(),
    generation: 1,
  };
}

function scriptedProvider(
  onCall: (durationMs: number) => void,
  capture: (bytes: number) => void
): ModelProvider {
  return {
    id: "scripted",
    async generate(request) {
      const started = performance.now();
      const bytes = Buffer.byteLength(
        JSON.stringify(request.messages),
        "utf8"
      );
      capture(bytes);
      const usage = {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cacheReadTokens: 40,
      };
      onCall(performance.now() - started);
      return {
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "report_1",
            name: REPORT_TOOL_NAME,
            arguments: {
              summary: "Scripted mechanism report.",
              conclusions: [
                {
                  statement: "Mechanism sample only.",
                  kind: "inference",
                  evidenceIds: [],
                },
              ],
              limitations: ["No model-quality claim."],
            },
          },
        ],
        usage,
        metadata: { providerId: "scripted", model: "scripted-model" },
      };
    },
  };
}

async function waitStatus(
  runtime: ReturnType<typeof createExecutionRuntime>,
  executionId: string
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (
      (await runtime.getStatus(executionId, {
        sessionId: OWNER_SESSION_ID,
        actor: "agent",
      })).status === "completed"
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("delegated research did not complete");
}

interface PathMeasurement {
  durations: number[];
  usageReported: number;
  usageMissing: number;
  usageUnsettled: number;
  completed: number;
  outcomes: RuntimeMetricFact["outcome"][];
}

interface ResearchMeasurement {
  direct: PathMeasurement;
  delegated: PathMeasurement;
  acceptance: number[];
  modelDurations: number[];
  contextBytes: number[];
}

function emptyPath(): PathMeasurement {
  return {
    durations: [],
    usageReported: 0,
    usageMissing: 0,
    usageUnsettled: 0,
    completed: 0,
    outcomes: [],
  };
}

function usageCoverage(path: PathMeasurement): number {
  const total =
    path.usageReported + path.usageMissing + path.usageUnsettled;
  return total === 0 ? 0 : path.usageReported / total;
}

function recordOutcome(
  path: PathMeasurement,
  outcome: ResearchRunOutcome
): void {
  path.usageReported += outcome.usage.usageReportedCalls;
  path.usageMissing += outcome.usage.usageMissingCalls;
  path.usageUnsettled += outcome.usage.unsettledCalls;
  if (outcome.status === "completed") {
    path.completed += 1;
    path.outcomes.push("success");
    return;
  }
  path.outcomes.push(
    outcome.status === "cancelled" ? "cancelled" : "error"
  );
}

async function measureResearch(
  iterations: number
): Promise<ResearchMeasurement> {
  const measurement: ResearchMeasurement = {
    direct: emptyPath(),
    delegated: emptyPath(),
    acceptance: [],
    modelDurations: [],
    contextBytes: [],
  };
  const journal = createInMemoryExecutionJournal();
  let sequence = 0;
  const makeRunner = () => {
    return createIsolatedResearchRunner({
      provider: scriptedProvider(
        (duration) => measurement.modelDurations.push(duration),
        (bytes) => measurement.contextBytes.push(bytes)
      ),
      clock: () => 1_000,
      monotonicNow: (() => {
        let tick = 0;
        return () => (tick += 1);
      })(),
      generateId: () => `bench_id_${++sequence}`,
    });
  };
  const directRunner = makeRunner();
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const outcome = await directRunner.run({
      task: { task: "scripted mechanism sample" },
      config: runConfig(`direct_${index}`),
      resources: researchResources(),
      signal: new AbortController().signal,
    });
    measurement.direct.durations.push(performance.now() - started);
    recordOutcome(measurement.direct, outcome);
  }

  const delegatedRunner = makeRunner();
  let executionSequence = 0;
  const runtime = createExecutionRuntime({
    port: createSubagentExecutionPort({
      runner: {
        async run(input) {
          const outcome = await delegatedRunner.run(input);
          recordOutcome(measurement.delegated, outcome);
          return outcome;
        },
      },
      artifacts: createInMemoryResearchArtifactStore(),
      resolveWork: () => ({
        profile: researchProfile(),
        budget: researchBudget(),
        grant: researchGrant(),
        resources: researchResources(),
      }),
      clock: () => 1_000,
      generateId: () => `bench_id_${++sequence}`,
      generateEpoch: () => "bench_epoch",
    }),
    journal,
    originValidator: {
      async validate() {
        return { valid: true };
      },
    },
    sessions: {
      async recordExecutionRef() {},
      async listOpenExecutionRefs() {
        return [];
      },
    },
    generateExecutionId: () => `exec_bench_${++executionSequence}`,
    clock: () => 1_000,
  });
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const accepted = await runtime.start(
      {
        sessionId: OWNER_SESSION_ID,
        turnId: "turn_bench",
        runId: "run_bench",
        toolCallId: `call_delegated_${index}`,
        capability: SUBAGENT_RESEARCH_CAPABILITY,
        arguments: { task: "scripted mechanism sample" },
      },
      { sessionId: OWNER_SESSION_ID, actor: "agent" }
    );
    measurement.acceptance.push(performance.now() - started);
    await waitStatus(runtime, accepted.executionId);
    measurement.delegated.durations.push(performance.now() - started);
  }
  await runtime.shutdown();
  return measurement;
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

function hookEnvelopes(count: number): HookEnvelope<"session:ready">[] {
  return Array.from({ length: count }, (_, index) => ({
    eventId: `hook_${index}`,
    event: "session:ready" as const,
    operationId: `session_ready_${index}`,
    scope: "main" as const,
    ownerSessionId: OWNER_SESSION_ID,
    sessionId: OWNER_SESSION_ID,
    occurredAt: 1_000,
    payload: { worldSessionId: "bench_world", restored: false },
  }));
}

async function managerTiming(
  envelopes: readonly HookEnvelope<"session:ready">[],
  withHandler: boolean
): Promise<{ ms: number; completed: number; dropped: number; timedOut: number }> {
  const manager = createHookManager({
    maxQueuedEvents: envelopes.length,
    maxPendingPerHandler: envelopes.length,
  });
  if (withHandler) {
    manager.register({
      id: "bench_noop",
      events: ["session:ready"],
      timeoutMs: 1_000,
      async handle() {},
    });
  }
  const started = performance.now();
  for (const envelope of envelopes) {
    manager.emit(envelope);
  }
  const report = await manager.flush({
    deadlineAt: Date.now() + 5_000,
  });
  const ms = performance.now() - started;
  await manager.dispose();
  return {
    ms,
    completed: report.completed,
    dropped: report.dropped,
    timedOut: report.timedOut,
  };
}

async function measureHooks(count: number) {
  const envelopes = hookEnvelopes(count);
  const baselineStarted = performance.now();
  for (const envelope of envelopes) {
    void envelope;
  }
  const baselineMs = performance.now() - baselineStarted;
  const managerOnly = await managerTiming(envelopes, false);
  const withHandler = await managerTiming(envelopes, true);
  return {
    events: count,
    baselineMs,
    managerOnlyMs: managerOnly.ms,
    withHandlerMs: withHandler.ms,
    handlerCompleted: withHandler.completed,
    handlerDropped: withHandler.dropped,
    handlerTimedOut: withHandler.timedOut,
  };
}

async function measureMainEventWait(): Promise<number> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_bench`,
  });
  const session = await sessions.create("bench_world");
  const events = createEventManager({
    sessions,
    wakeup: {
      async wake() {
        return {
          sessionId: session.id,
          started: false,
          reason: "benchmark",
        };
      },
    },
    clock: () => 1_000,
    generateMessageId: () => "msg_bench",
  });
  const event: MindEvent = {
    id: "evt_bench",
    sessionId: session.id,
    source: "diagnostic",
    category: "diagnostic",
    type: "diagnostic_ready",
    urgency: "normal",
    summary: "Benchmark event.",
    payload: {},
    createdAt: 1_000,
    handlingHint: "passive",
    evidence: { source: "direct_observation" },
  };
  const started = performance.now();
  await events.publish(event);
  await events.process(session.id, {
    sessionId: session.id,
    now: 1_000,
    sessionStatus: "active",
  });
  return performance.now() - started;
}

async function measureMainContextBytes(): Promise<{
  messages: number;
  bytes: number;
}> {
  const storage = createInMemorySessionStorage();
  await storage.init();
  const sessions = createSessionManager({
    storage,
    clock: () => 1_000,
    generateId: (prefix) => `${prefix}_ctx`,
  });
  const session = await sessions.create("bench_world");
  const turn = await sessions.createTurn(session.id, {
    type: "user_input",
    content: "Benchmark main context.",
  });
  await sessions.updateTurnStatus(session.id, turn.id, "running");
  await sessions.appendMessages(session.id, [
    {
      id: "msg_ctx_user",
      role: "user",
      content: "Benchmark main context.",
      createdAt: 1_000,
      metadata: { sessionId: session.id },
    },
  ]);
  const run = await sessions.createRun(session.id, turn.id, "fast");
  const builder = createSimpleAgentRequestBuilder({
    sessions,
    model: "scripted-model",
    maxOutputTokens: 100,
    generateRequestId: () => "mc_bench",
    clock: () => 1_000,
  });
  const request = await builder.build({
    sessionId: session.id,
    turnId: turn.id,
    runId: run.id,
    reasoningMode: "fast",
    budget: {
      maxModelCalls: 1,
      maxToolCalls: 1,
      maxDurationMs: 5_000,
    },
    tools: [],
  });
  return {
    messages: request.messages.length,
    bytes: Buffer.byteLength(JSON.stringify(request.messages), "utf8"),
  };
}

function pathCount(outcome: RuntimeMetricFact["outcome"]): Record<string, number> {
  return outcome === "success"
    ? { completed: 1 }
    : outcome === "cancelled"
      ? { cancelled: 1 }
      : { failed: 1 };
}

function metricFacts(
  measurement: ResearchMeasurement,
  iterations: number
): RuntimeMetricFact[] {
  const facts: RuntimeMetricFact[] = [];
  for (let index = 0; index < iterations; index += 1) {
    const directOutcome = measurement.direct.outcomes[index] ?? "error";
    facts.push({
      operationId: `research_direct_${index}`,
      attemptId: "1",
      kind: "research",
      scope: "subagent",
      ownerSessionId: OWNER_SESSION_ID,
      sessionId: CHILD_SESSION_ID,
      durationMs: measurement.direct.durations[index],
      outcome: directOutcome,
      counts: pathCount(directOutcome),
    });
    const delegatedOutcome =
      measurement.delegated.outcomes[index] ?? "error";
    facts.push({
      operationId: `research_delegated_${index}`,
      attemptId: "1",
      kind: "research",
      scope: "subagent",
      ownerSessionId: OWNER_SESSION_ID,
      sessionId: CHILD_SESSION_ID,
      durationMs: measurement.delegated.durations[index],
      outcome: delegatedOutcome,
      counts: pathCount(delegatedOutcome),
    });
  }
  for (const [index, duration] of measurement.modelDurations.entries()) {
    facts.push({
      operationId: `model_${index}`,
      attemptId: "1",
      kind: "model",
      scope: "subagent",
      ownerSessionId: OWNER_SESSION_ID,
      sessionId: CHILD_SESSION_ID,
      durationMs: duration,
      outcome: "success",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cacheReadTokens: 40,
      },
    });
  }
  return facts;
}

/**
 * Reproducible mechanism benchmark. It reports runtime overheads and data
 * coverage only; it makes no claim about model quality or optimization gains.
 */
export async function runDiagnostics(
  options: DiagnosticsOptions = {}
): Promise<DiagnosticsReport> {
  const iterations = options.iterations ?? 20;
  const hookEvents = options.hookEvents ?? 500;
  if (!Number.isInteger(iterations) || iterations <= 0) {
    throw new TypeError("iterations must be a positive integer");
  }
  if (!Number.isInteger(hookEvents) || hookEvents <= 0) {
    throw new TypeError("hookEvents must be a positive integer");
  }
  const measurement = await measureResearch(iterations);
  const hooks = await measureHooks(hookEvents);
  const mainEventWaitMs = await measureMainEventWait();
  const mainContext = await measureMainContextBytes();
  const collector = createMetricsCollector({ clock: () => 1_000 });
  for (const fact of metricFacts(measurement, iterations)) {
    collector.record(fact);
  }
  const snapshot = collector.snapshot();
  const diagnosis = diagnoseOptimization(
    snapshot,
    options.minSamples === undefined
      ? {}
      : { minSamples: options.minSamples }
  );
  const childContextBytes =
    measurement.contextBytes.length === 0
      ? 0
      : Math.max(...measurement.contextBytes);
  return {
    formatVersion: 1,
    generatedAt: Date.now(),
    hooks,
    research: {
      iterations,
      directMs: median(measurement.direct.durations),
      delegatedMs: median(measurement.delegated.durations),
      acceptanceMs: median(measurement.acceptance),
      completedRuns:
        measurement.direct.completed + measurement.delegated.completed,
      directUsageCoverage: usageCoverage(measurement.direct),
      delegatedUsageCoverage: usageCoverage(measurement.delegated),
    },
    context: {
      mainSampleMessages: mainContext.messages,
      mainSerializedBytes: mainContext.bytes,
      childRequestSamples: measurement.contextBytes.length,
      childMaxSerializedBytes: childContextBytes,
    },
    mainEventWaitMs,
    diagnosis,
  };
}

if (process.argv[1]?.endsWith("run-diagnostics.ts") === true) {
  const report = await runDiagnostics();
  console.log(JSON.stringify(report, null, 2));
}
