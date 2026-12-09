/**
 * Cross-process P6 progress restart fixture.
 *
 * The writer ingests one durable progress event and exits. The recovery
 * process opens the same file journal, queries a controlled replay port and
 * lets P6 append the remaining events. The Adapter is controlled; no real
 * game server is involved.
 */

import { createFileExecutionJournal } from "@ludensagent/core/execution/journal.ts";
import { createExecutionRuntime } from "@ludensagent/core/execution/runtime.ts";
import type {
  ExecutionAccessContext,
  ExecutionPort,
  ExecutionProgressReplayRequest,
  ExternalExecutionEvent,
  ExternalStartReply,
} from "@ludensagent/core/execution/types.ts";

const SESSION_ID = "ses_progress_restart";
const ACCESS: ExecutionAccessContext = { sessionId: SESSION_ID, actor: "agent" };
const ENVIRONMENT = "env-restart";

export interface ProgressRestartWriteResult {
  readonly executionId: string;
  readonly sessionId: string;
  readonly sequences: readonly number[];
}

export interface ProgressRestartRecoveryInput {
  readonly dataDir: string;
  readonly executionId: string;
  readonly sessionId: string;
}

export interface ProgressRestartRecoveryResult {
  readonly executionId: string;
  readonly progressEvents: number | null;
  readonly sequences: readonly number[];
  readonly watermark: number | null;
  readonly replayRequests: number;
  readonly afterSequence: number | null;
  readonly startCalls: number;
}

function basePort(): ExecutionPort {
  return {
    binding: { portId: "port", scopeId: "scope" },
    async start(input): Promise<ExternalStartReply> {
      return {
        kind: "accepted",
        snapshot: {
          executionId: input.executionId,
          status: "running",
          revision: 1,
          observedAt: 1_000,
          summary: "running",
        },
      };
    },
    async getStatus(executionId) {
      return {
        kind: "known",
        snapshot: {
          executionId,
          status: "running",
          revision: 2,
          observedAt: 2_000,
          summary: "running",
        },
      };
    },
    async cancel() {
      return { kind: "unsupported", reason: "not used" };
    },
    subscribe() {
      return () => undefined;
    },
  };
}

export async function runProgressRestartWrite(
  dataDir: string,
): Promise<ProgressRestartWriteResult> {
  const journal = createFileExecutionJournal({ dataDir });
  const listeners = new Set<(event: ExternalExecutionEvent) => void>();
  const port: ExecutionPort = {
    ...basePort(),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: { async recordExecutionRef() {} },
    clock: () => 3_000,
  });
  const started = await runtime.start(
    {
      sessionId: SESSION_ID,
      turnId: "turn_1",
      runId: "run_1",
      toolCallId: "call_1",
      capability: "test__long",
      arguments: {},
    },
    ACCESS,
  );
  if (started.kind !== "accepted") {
    throw new Error("progress restart writer was rejected");
  }
  const event: ExternalExecutionEvent = {
    eventId: `progress:${started.executionId}:op-1:1`,
    executionId: started.executionId,
    revision: 1,
    occurredAt: 1_001,
    type: "progress",
    summary: "step 1",
    progress: {
      eventId: `progress:${started.executionId}:op-1:1`,
      occurredAt: 1_001,
      operationId: "op-1",
      callId: "call-1",
      path: "root",
      operationSequence: 1,
      environmentRevision: ENVIRONMENT,
      summary: "step 1",
    },
  };
  for (const listener of [...listeners]) listener(event);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const record = await journal.get(started.executionId);
    if ((record?.progressHistory?.items.length ?? 0) > 0) break;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  const record = await journal.get(started.executionId);
  const sequences =
    record?.progressHistory?.items.map((item) => item.operationSequence) ?? [];
  if (sequences.length === 0) {
    throw new Error("the writer did not persist its progress event");
  }
  await runtime.shutdown();
  return { executionId: started.executionId, sessionId: SESSION_ID, sequences };
}

export interface ProgressRestartReadResult {
  readonly executionId: string;
  readonly sequences: readonly number[];
  readonly watermark: number | null;
}

export async function runProgressRestartRead(
  dataDir: string,
  executionId: string,
): Promise<ProgressRestartReadResult> {
  const journal = createFileExecutionJournal({ dataDir });
  const record = await journal.get(executionId);
  return {
    executionId,
    sequences:
      record?.progressHistory?.items.map((item) => item.operationSequence) ?? [],
    watermark:
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence ?? null,
  };
}

export async function runProgressRestartRecovery(
  input: ProgressRestartRecoveryInput,
): Promise<ProgressRestartRecoveryResult> {
  const journal = createFileExecutionJournal({ dataDir: input.dataDir });
  let replayRequests = 0;
  let afterSequence: number | null = null;
  let startCalls = 0;
  const port: ExecutionPort = {
    ...basePort(),
    async start() {
      startCalls += 1;
      throw new Error("recovery must not start an execution");
    },
    async getOperationStatus() {
      return { kind: "unknown", reason: "still running" };
    },
    async readOperationProgress(request: ExecutionProgressReplayRequest) {
      replayRequests += 1;
      afterSequence ??= request.afterSequence ?? null;
      const start = request.afterSequence ?? 0;
      return {
        kind: "page",
        page: {
          operationId: request.operationId,
          environmentRevision: ENVIRONMENT,
          latestSequence: 3,
          firstRetainedSequence: 1,
          events: [2, 3]
            .filter((sequence) => sequence > start)
            .map((sequence) => ({
              operationId: request.operationId,
              sequence,
              eventId: `${request.operationId}:${sequence}`,
              occurredAt: 1_000 + sequence,
              environmentRevision: ENVIRONMENT,
              summary: `step ${sequence}`,
            })),
          retentionGap: false,
          hasMore: false,
          nextCursor: null,
        },
      };
    },
  };
  const runtime = createExecutionRuntime({
    port,
    journal,
    originValidator: { async validate() { return { valid: true }; } },
    sessions: { async recordExecutionRef() {} },
    clock: () => 4_000,
  });
  const report = await runtime.recover({ sessionId: input.sessionId });
  const record = await journal.get(input.executionId);
  const result = {
    executionId: input.executionId,
    progressEvents: report.progressEvents ?? null,
    sequences:
      record?.progressHistory?.items.map((item) => item.operationSequence) ?? [],
    watermark:
      record?.progressHistory?.operationWatermarks?.[0]?.latestSequence ?? null,
    replayRequests,
    afterSequence,
    startCalls,
  };
  await runtime.shutdown();
  return result;
}
