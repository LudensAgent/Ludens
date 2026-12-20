/**
 * SessionObserver → control-plane SSE projection.
 *
 * Only facts already emitted by core/composition are projected. The projector
 * never starts a Run, executes a Skill, or changes Session state.
 */

import type { EventHub } from "@ludensagent/control-plane/event-hub";
import { sanitizeOperatorError } from "@ludensagent/control-plane/operator-errors";
import type { SessionStehStore } from "@ludensagent/control-plane/steh-telemetry";
import type { TokenUsageStore } from "@ludensagent/control-plane/token-usage";
import type { SessionObserver } from "@ludensagent/composition/session-runtime";
import type { SessionObserverEvent } from "@ludensagent/composition/session-runtime";

export interface SessionStateFact {
  readonly sessionKey: string;
  readonly phase: string;
}

export interface SessionEventProjectorOptions {
  readonly hub: EventHub;
  readonly steh?: SessionStehStore;
  readonly tokenUsage?: TokenUsageStore;
  readonly adapterHealth?: (
    sessionKey: string
  ) =>
    | { readonly state: string }
    | null
    | Promise<{ readonly state: string } | null>;
}

export interface SessionEventProjector {
  observe(
    sessionKey: string,
    observer: SessionObserver,
    options?: { readonly coreSessionId?: string }
  ): void;
  /** Removes the subscription for a runtime that has stopped. */
  detach(sessionKey: string): void;
  publishState(
    state: SessionStateFact,
    change: string
  ): Promise<void>;
  close(): void;
}

/** One shape for every world-ingest variant; absent facts stay zero/null. */
const EMPTY_WORLD_INGEST = Object.freeze({
  revision: null,
  accepted: 0,
  duplicate: 0,
  late: 0,
  rejected: 0,
  failed: 0,
  conflicts: 0,
});

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Copies the correlation labels already carried by the core hook envelope.
 * Absent labels stay absent; the projection never fills them from a timer or
 * from the most recent Run.
 */
function correlationOf(
  event: SessionObserverEvent
): Record<string, string> {
  return {
    ...(event.eventId === undefined ? {} : { eventId: event.eventId }),
    ...(event.runId === undefined ? {} : { runId: event.runId }),
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
    ...(event.operationId === undefined
      ? {}
      : { operationId: event.operationId }),
    ...(event.scope === undefined ? {} : { scope: event.scope }),
  };
}

export function createSessionEventProjector(
  options: SessionEventProjectorOptions
): SessionEventProjector {
  const observed = new Map<
    string,
    { readonly observer: SessionObserver; readonly unsubscribe: () => void }
  >();

  const project = (
    sessionKey: string,
    event: SessionObserverEvent,
    coreSessionId?: string
  ): void => {
    options.steh?.recordObserverEvent({
      sessionKey,
      ...(coreSessionId === undefined ? {} : { coreSessionId }),
      event,
    });
    options.tokenUsage?.recordObserverEvent({
      sessionKey,
      ...(coreSessionId === undefined ? {} : { coreSessionId }),
      event,
    });
    const payload = recordOf(event.payload);
    const correlation = correlationOf(event);
    if (event.kind.startsWith("execution:")) {
      const type = event.kind.slice("execution:".length);
      options.hub.publish(
        type === "progress" || type === "important_event"
          ? "execution.progress"
          : "execution.result",
        payload,
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "observation_ingested") {
      // The observer payload is `{result, batch}`; counts live in the result.
      const result = recordOf(payload["result"]);
      const results = Array.isArray(result["results"])
        ? (result["results"] as Array<Record<string, unknown>>)
        : [];
      const count = (status: string): number =>
        results.filter((item) => item["status"] === status).length;
      const diagnostics = recordOf(result["diagnostics"]);
      const issues = Array.isArray(diagnostics["issues"])
        ? (diagnostics["issues"] as Array<Record<string, unknown>>)
        : [];
      options.hub.publish(
        "world.ingest",
        {
          ...EMPTY_WORLD_INGEST,
          revision: result["revision"] ?? null,
          accepted: count("accepted"),
          duplicate: count("duplicate"),
          late: count("late"),
          rejected: count("rejected"),
          conflicts: issues.filter((issue) =>
            String(issue["code"] ?? "").includes("conflict")
          ).length,
          issueCodes: [...new Set(issues.map((issue) => String(issue["code"] ?? "")))],
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "observation_rejected") {
      options.hub.publish(
        "world.ingest",
        {
          ...EMPTY_WORLD_INGEST,
          rejected: 1,
          issueCodes: [],
          reason: payload["reason"] ?? null,
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "observation_ingest_failed") {
      options.hub.publish(
        "world.ingest",
        {
          ...EMPTY_WORLD_INGEST,
          failed: 1,
          issueCodes: [],
          error: sanitizeOperatorError(payload["error"]) ?? null,
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "model:before" || event.kind === "model:after") {
      options.hub.publish(
        "model.call",
        {
          phase: event.kind === "model:before" ? "before" : "after",
          occurredAt: event.at,
          ...payload,
          ...correlation,
          // Hook payloads do not measure time-to-first-token.
          ttftMs: null,
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "context:build_after") {
      options.hub.publish(
        "context.built",
        { ...payload, ...correlation, perSourceTrace: null },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "tool:batch_before" || event.kind === "tool:batch_after") {
      options.hub.publish(
        "tool.batch",
        {
          phase: event.kind === "tool:batch_before" ? "before" : "after",
          occurredAt: event.at,
          ...payload,
          ...correlation,
          // Tool arguments are not part of the bounded hook payload.
          argumentSummaries: null,
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "event:decision") {
      options.hub.publish("event.decision", { ...payload, ...correlation }, {
        sessionKey,
        at: event.at,
      });
      return;
    }
    if (event.kind === "skill:lifecycle") {
      options.hub.publish("skill.lifecycle", { ...payload, ...correlation }, {
        sessionKey,
        at: event.at,
      });
      return;
    }
    if (event.kind === "action:thought") {
      options.hub.publish("agent.thought", { ...payload, ...correlation }, {
        sessionKey,
        at: event.at,
      });
    }
  };

  return {
    observe(sessionKey, observer, observeOptions) {
      const current = observed.get(sessionKey);
      if (current?.observer === observer) {
        return;
      }
      // A stopped/restarted Session gets a fresh runtime and observer. Replace
      // the old subscription instead of keeping a dead one forever.
      current?.unsubscribe();
      const coreSessionId = observeOptions?.coreSessionId;
      // The runtime starts ingesting the first observation while it is being
      // assembled, before this control plane can attach. Replay its retained
      // history once; live events arriving during the replay are buffered and
      // deduplicated by the observer sequence.
      const history = observer.history();
      let replaying = true;
      let lastSequence = 0;
      const buffered: SessionObserverEvent[] = [];
      const accept = (event: SessionObserverEvent): void => {
        if (event.sequence !== undefined) {
          if (event.sequence <= lastSequence) {
            return;
          }
          lastSequence = event.sequence;
        }
        project(sessionKey, event, coreSessionId);
      };
      const unsubscribe = observer.subscribe((event) => {
        if (replaying) {
          buffered.push(event);
          return;
        }
        accept(event);
      });
      for (const event of history) {
        accept(event);
      }
      replaying = false;
      for (const event of buffered) {
        accept(event);
      }
      observed.set(sessionKey, { observer, unsubscribe });
    },
    detach(sessionKey) {
      const current = observed.get(sessionKey);
      if (current === undefined) {
        return;
      }
      current.unsubscribe();
      observed.delete(sessionKey);
    },
    async publishState(state, change) {
      options.hub.publish(
        "session.state",
        { sessionKey: state.sessionKey, phase: state.phase, change },
        { sessionKey: state.sessionKey }
      );
      const health = await options.adapterHealth?.(state.sessionKey);
      if (health !== null && health !== undefined) {
        options.hub.publish("adapter.health", health, {
          sessionKey: state.sessionKey,
        });
      }
    },
    close() {
      for (const entry of observed.values()) {
        entry.unsubscribe();
      }
      observed.clear();
    },
  };
}
