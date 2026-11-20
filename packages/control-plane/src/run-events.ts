/**
 * Committed Run facts → SSE projection.
 *
 * Driver-initiated and operator-initiated Runs both land in Session storage.
 * This projector reads those committed facts on a bounded interval (it never
 * starts or changes a Run) and emits `run.started`, `run.finished`,
 * `model.output`, `driver.tick` and observed `session.state`/`adapter.health`
 * transitions that HTTP routes did not already report.
 */

import type { SessionStateRecord, SessionStateStore } from "@ludens/composition/session-state";
import type { DeploymentStores } from "@ludens/composition/stores";
import type { EventHub } from "@ludens/control-plane/event-hub";
import { sanitizeOperatorError } from "@ludens/control-plane/operator-errors";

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

interface TranscriptFact {
  readonly message: {
    readonly role: string;
    readonly content?: string;
    readonly metadata?: { readonly runId?: string };
    readonly toolCalls?: readonly { readonly id: string; readonly name: string }[];
  };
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
  const runStates = new Map<string, string>();
  const observedPhases = new Map<string, string>();
  const appStartedAt = options.clock();
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;

  const publishFinished = (
    sessionKey: string,
    run: RunFact,
    transcript: readonly TranscriptFact[]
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
    const entries = transcript.filter(
      (entry) =>
        entry.message.role === "assistant" &&
        entry.message.metadata?.runId === run.id
    );
    const final = [...entries]
      .reverse()
      .find((entry) => typeof entry.message.content === "string");
    const toolCalls = entries.flatMap(
      (entry) =>
        entry.message.toolCalls?.map((call) => ({
          id: call.id,
          name: call.name,
        })) ?? []
    );
    if (final?.message.content !== undefined || toolCalls.length > 0) {
      options.hub.publish(
        "model.output",
        {
          runId: run.id,
          ...(final?.message.content === undefined
            ? {}
            : { content: final.message.content }),
          toolCalls,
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
    const seenRuns = new Set<string>();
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
      const snapshot = await options.stores.sessionStorage
        .read(async (session) => ({
          runs: await session.sessions.listRuns(record.coreSessionId!),
          turns: await session.sessions.listTurns(record.coreSessionId!),
        }))
        .catch(() => null);
      if (snapshot === null) {
        continue;
      }
      const triggers = new Map(
        snapshot.turns.map((turn) => [turn.id, turn.trigger])
      );
      const finished: RunFact[] = [];
      for (const run of snapshot.runs) {
        seenRuns.add(run.id);
        const previous = runStates.get(run.id);
        if (previous === undefined) {
          runStates.set(run.id, run.status);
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
            finished.push(run as RunFact);
          }
          continue;
        }
        if (previous !== run.status) {
          runStates.set(run.id, run.status);
          if (TERMINAL_RUNS.has(run.status)) {
            finished.push(run as RunFact);
          }
        }
      }
      if (finished.length === 0) {
        continue;
      }
      const transcript = await options.stores.sessionStorage
        .read((session) => session.transcript.read(record.coreSessionId!))
        .catch(() => []);
      for (const run of finished) {
        publishFinished(record.sessionKey, run, transcript);
      }
    }
    for (const runId of runStates.keys()) {
      if (!seenRuns.has(runId)) {
        runStates.delete(runId);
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
