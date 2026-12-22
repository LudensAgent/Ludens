/** Transport constants shared by the REST client and the SSE store. */

import type { ControlEventTypeView } from "@ludensagent/control-plane/api-types";

/** Mirrors `API_PREFIX` in `@ludensagent/control-plane/api-types`. */
export const API_PREFIX = "/api/v1";

/**
 * Every SSE event type the console subscribes to. The exhaustiveness check
 * below fails the type check when the control-plane contract gains a type that
 * is not listed here.
 */
export const STREAM_EVENT_TYPES = [
  "session.state",
  "run.started",
  "run.finished",
  "model.call",
  "model.output",
  "context.built",
  "tool.batch",
  "execution.progress",
  "execution.result",
  "event.decision",
  "world.ingest",
  "driver.tick",
  "package.lifecycle",
  "gate.state",
  "adapter.health",
  "skill.lifecycle",
  "agent.thought",
  "session.supervision",
  "evaluation.updated",
  "gap",
] as const satisfies readonly ControlEventTypeView[];

type MissingStreamEvent = Exclude<
  ControlEventTypeView,
  (typeof STREAM_EVENT_TYPES)[number]
>;
const streamTypesAreExhaustive: MissingStreamEvent extends never
  ? true
  : never = true;
void streamTypesAreExhaustive;
