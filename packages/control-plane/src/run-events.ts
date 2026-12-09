/**
 * Committed Run facts → SSE projection.
 *
 * Driver-initiated and operator-initiated Runs both land in Session storage.
 * This projector reads those committed facts on a bounded interval (it never
 * starts or changes a Run) and emits `run.started`, `run.finished`,
 * `model.output`, `driver.tick` and observed `session.state`/`adapter.health`
 * transitions that HTTP routes did not already report.
 */

import type { SessionStateRecord, SessionStateStore } from "@ludensagent/composition/session-state";
import type { DeploymentStores } from "@ludensagent/composition/stores";
import type { EventHub } from "@ludensagent/control-plane/event-hub";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import type { TranscriptAssistantOutput, TranscriptStore } from "@ludensagent/core/session";

const TERMINAL_RUNS: ReadonlySet<string> = new Set([
  "completed",
  "interrupted",
  "failed",
]);
const ACTIVE_PHASES: ReadonlySet<string> = new Set([
  "starting",
  "running",
  "paused",
  "degraded",
  "recovering",
  "stopping",
]);

export interface RunEventProjectorOptions {
  readonly hub: EventHub;
  readonly states: SessionStateStore;
  readonly stores: DeploymentStores;
  readonly clock: () => number;
  readonly pollMs?: number;
  readonly adapterHealth?: (
    sessionKey: string
  ) => { readonly state: string } | null;
}

export interface RunEventProjector {
  start(): void;
  /** Reports an HTTP-observed lifecycle transition; avoids a duplicate. */
  observeState(state: SessionStateRecord, change: string): void;
  close(): void;
}

interface RunFact {
  readonly id: string;
  readonly turnId: string;
  readonly createdAt: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly status: string;
  readonly reasoningMode: string;
  readonly modeDecisionSource?: string;
  readonly modelCallCount: number;
  readonly toolCallCount: number;
  readonly failure?: { readonly code?: string; readonly message?: string };
}

async function readFinishedOutputs(
  transcript: TranscriptStore,
  sessionId: string,
  runs: readonly RunFact[]
) {
  const outputs = new Map<string, TranscriptAssistantOutput>();
  if (transcript.lookup) {
    const lookup = await transcript.lookup(sessionId);
    for (const run of runs) {
      const output = lookup.assistantOutput(run.id);
      if (output) outputs.set(run.id, output);
    }
    return outputs;
  }

  // Stores without a run index can have earlier, interleaved tool calls anywhere in the log.
  for (const run of runs) outputs.set(run.id, { toolCalls: [] });
  const pageSize = 128;
  for (let end = await transcript.lastSequence(sessionId); end > 0; end -= pageSize) {
    const page = await transcript.read(sessionId, {
      fromSequence: Math.max(1, end - pageSize + 1),
      toSequence: end,
    });
    for (let index = page.length - 1; index >= 0; index--) {
      const { message } = page[index];
      if (message.role !== "assistant" || message.metadata?.runId === undefined) continue;
      const output = outputs.get(message.metadata.runId);
      if (!output) continue;
      if (output.content === undefined && typeof message.content === "string") {
        output.content = message.content;
      }
      const calls = message.toolCalls ?? [];
      for (let callIndex = calls.length - 1; callIndex >= 0; callIndex--) {
        const { id, name } = calls[callIndex];
        output.toolCalls.push({ id, name });
      }
    }
  }
  for (const output of outputs.values()) output.toolCalls.reverse();
  return outputs;
}

function summarizeTrigger(trigger: unknown): unknown {
  if (typeof trigger !== "object" || trigger === null) {
    return trigger;
  }
  const record = trigger as Record<string, unknown>;
  const type = record["type"];
  if (type === "user_input") {
    return { type, annotation: "operator_message" };
  }
  if (type === "scheduled") {
    return { type, reason: record["reason"] ?? null };
  }
  if (type === "game_event") {
    return { type, event: record["event"] ?? null };
  }
  if (type === "execution_completed" || type === "execution_failed") {
    return {
      type,
      externalExecutionId: record["externalExecutionId"] ?? null,
    };
  }
  return { type: type ?? "unknown" };
}

export function createRunEventProjector(
  options: RunEventProjectorOptions
): RunEventProjector {
  const histories = new Map<string, { revision?: string; statuses: Map<string, string> }>();
  const observedPhases = new Map<string, string>();
  const appStartedAt = options.clock();
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const publishFinished = (
    sessionKey: string,
    run: RunFact,
    output: TranscriptAssistantOutput | undefined
  ): void => {
    options.hub.publish(
      "run.finished",
      {
        runId: run.id,
        status: run.status,
        modelCallCount: run.modelCallCount,
        toolCallCount: run.toolCallCount,
        durationMs:
          run.startedAt === undefined || run.finishedAt === undefined
            ? null
            : Math.max(0, run.finishedAt - run.startedAt),
        failure:
          run.failure === undefined
            ? null
            : {
                ...(run.failure.code === undefined
                  ? {}
                  : { code: run.failure.code }),
                message:
                  sanitizeOperatorError(run.failure.message) ?? null,
              },
      },
      { sessionKey }
    );
    if (output && (output.content !== undefined || output.toolCalls.length > 0)) {
      options.hub.publish(
        "model.output",
        {
          runId: run.id,
          ...(output.content === undefined ? {} : { content: output.content }),
          toolCalls: output.toolCalls.map(({ id, name }) => ({ id, name })),
        },
        { sessionKey }
      );
    }
  };

  const publishState = (
    state: { readonly sessionKey: string; readonly phase: string },
    change: string
  ): void => {
    options.hub.publish(
      "session.state",
      { sessionKey: state.sessionKey, phase: state.phase, change },
      { sessionKey: state.sessionKey }
    );
    const health = options.adapterHealth?.(state.sessionKey);
    if (health !== null && health !== undefined) {
      options.hub.publish("adapter.health", health, {
        sessionKey: state.sessionKey,
      });
    }
  };

  const poll = async (): Promise<void> => {
    const records = await options.states.list().catch(() => []);
    const seenSessions = new Set<string>();
    for (const record of records) {
      const previousPhase = observedPhases.get(record.sessionKey);
      if (previousPhase !== record.phase) {
        observedPhases.set(record.sessionKey, record.phase);
        if (previousPhase !== undefined) {
          publishState(
            { sessionKey: record.sessionKey, phase: record.phase },
            "observed"
          );
        }
      }
      if (
        record.coreSessionId === undefined ||
        !ACTIVE_PHASES.has(record.phase)
      ) {
        continue;
      }
      const sessionId = record.coreSessionId;
      const previousHistory = histories.get(sessionId);
      const snapshot = await options.stores.sessionStorage
        .read(async ({ sessions }) => {
          // Sample before listing: a concurrent append will be visible on the next poll.
          const revision = await sessions.runHistoryRevision?.(sessionId).catch(() => undefined);
          if (revision !== undefined && revision === previousHistory?.revision) return undefined;
          return {
            revision,
            runs: await sessions.listRuns(sessionId),
            turns: await sessions.listTurns(sessionId),
          };
        })
        .catch(() => null);
      if (snapshot === null) {
        continue;
      }
      seenSessions.add(sessionId);
      if (snapshot === undefined) continue;
      const statuses = new Map<string, string>();
      histories.set(sessionId, { revision: snapshot.revision, statuses });
      const triggers = new Map(
        snapshot.turns.map((turn) => [turn.id, turn.trigger])
      );
      const finished: RunFact[] = [];
      for (const run of snapshot.runs) {
        const previous = previousHistory?.statuses.get(run.id);
        statuses.set(run.id, run.status);
        if (previous === undefined) {
          if (run.createdAt < appStartedAt) {
            continue;
          }
          {
            const trigger = triggers.get(run.turnId) ?? null;
            options.hub.publish(
              "run.started",
              {
                runId: run.id,
                turnId: run.turnId,
                trigger: summarizeTrigger(trigger),
                reasoningMode: run.reasoningMode,
                modeDecisionSource: run.modeDecisionSource ?? null,
                startedAt: run.startedAt ?? null,
              },
              { sessionKey: record.sessionKey }
            );
            if (
              trigger !== null &&
              typeof trigger === "object" &&
              (trigger as Record<string, unknown>)["type"] === "scheduled"
            ) {
              options.hub.publish(
                "driver.tick",
                summarizeTrigger(trigger),
                { sessionKey: record.sessionKey }
              );
            }
          }
          if (TERMINAL_RUNS.has(run.status)) {
            finished.push(run);
          }
          continue;
        }
        if (previous !== run.status && TERMINAL_RUNS.has(run.status)) {
          finished.push(run);
        }
      }
      if (finished.length === 0) {
        continue;
      }
      const outputs = await options.stores.sessionStorage
        .read(({ transcript }) => readFinishedOutputs(transcript, sessionId, finished))
        .catch(() => undefined);
      for (const run of finished) {
        publishFinished(record.sessionKey, run, outputs?.get(run.id));
      }
    }
    for (const sessionId of histories.keys()) {
      if (!seenSessions.has(sessionId)) {
        histories.delete(sessionId);
      }
    }
  };

  return {
    start() {
      if (timer !== undefined) {
        return;
      }
      timer = setInterval(() => {
        if (polling) {
          return;
        }
        polling = true;
        void poll().finally(() => {
          polling = false;
        });
      }, options.pollMs ?? 500);
      timer.unref?.();
    },
    observeState(state, change) {
      observedPhases.set(state.sessionKey, state.phase);
      publishState(state, change);
    },
    close() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    },
  };
}
