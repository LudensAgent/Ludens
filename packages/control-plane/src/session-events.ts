/**
 * SessionObserver → control-plane SSE projection.
 *
 * Only facts already emitted by core/composition are projected. The projector
 * never starts a Run, executes a Skill, or changes Session state.
 */

import type { EventHub } from "@ludens/control-plane/event-hub";
import { sanitizeOperatorError } from "@ludens/control-plane/operator-errors";
import type { SessionObserver } from "@ludens/composition/session-runtime";
import type { SessionObserverEvent } from "@ludens/composition/session-runtime";

export interface SessionStateFact {
  readonly sessionKey: string;
  readonly phase: string;
}

export interface SessionEventProjectorOptions {
  readonly hub: EventHub;
  readonly adapterHealth?: (
    sessionKey: string
  ) =>
    | { readonly state: string }
    | null
    | Promise<{ readonly state: string } | null>;
}

export interface SessionEventProjector {
  observe(sessionKey: string, observer: SessionObserver): void;
  publishState(
    state: SessionStateFact,
    change: string
  ): Promise<void>;
  close(): void;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

export function createSessionEventProjector(
  options: SessionEventProjectorOptions
): SessionEventProjector {
  const observed = new Map<string, () => void>();

  const project = (sessionKey: string, event: SessionObserverEvent): void => {
    const payload = recordOf(event.payload);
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
      const results = Array.isArray(payload["results"])
        ? (payload["results"] as Array<Record<string, unknown>>)
        : [];
      const count = (status: string): number =>
        results.filter((item) => item["status"] === status).length;
      const diagnostics = recordOf(payload["diagnostics"]);
      const issues = Array.isArray(diagnostics["issues"])
        ? (diagnostics["issues"] as Array<Record<string, unknown>>)
        : [];
      options.hub.publish(
        "world.ingest",
        {
          revision: payload["revision"] ?? null,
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
        { accepted: 0, rejected: 1, reason: payload["reason"] ?? null },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "observation_ingest_failed") {
      options.hub.publish(
        "world.ingest",
        {
          accepted: 0,
          failed: 1,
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
          ...payload,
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
        { ...payload, perSourceTrace: null },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "tool:batch_before" || event.kind === "tool:batch_after") {
      options.hub.publish(
        "tool.batch",
        {
          phase: event.kind === "tool:batch_before" ? "before" : "after",
          ...payload,
          // Tool arguments are not part of the bounded hook payload.
          argumentSummaries: null,
        },
        { sessionKey, at: event.at }
      );
      return;
    }
    if (event.kind === "event:decision") {
      options.hub.publish("event.decision", payload, {
        sessionKey,
        at: event.at,
      });
      return;
    }
    if (event.kind === "skill:lifecycle") {
      options.hub.publish("skill.lifecycle", payload, {
        sessionKey,
        at: event.at,
      });
    }
  };

  return {
    observe(sessionKey, observer) {
      if (observed.has(sessionKey)) {
        return;
      }
      observed.set(
        sessionKey,
        observer.subscribe((event) => {
          project(sessionKey, event);
        })
      );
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
      for (const unsubscribe of observed.values()) {
        unsubscribe();
      }
      observed.clear();
    },
  };
}
