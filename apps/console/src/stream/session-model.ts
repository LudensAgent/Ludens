/**
 * Bounded UI projection of one Session's SSE frames.
 *
 * The projection only records facts present in the frame. It never invents a
 * Run association for model calls (the control-plane payload has none) and
 * silently ignores malformed frames after counting them.
 */

import type {
  AdapterHealthEventView,
  RunFinishedEventView,
  RunStartedEventView,
  RunTriggerView,
  SessionStateEventView,
  SkillLifecycleEventView,
} from "@ludens/control-plane/api-types";
import type { StreamEvent } from "@ludens/console/stream/store";

const MAX_RUNS = 50;
const MAX_CALLS = 200;
const MAX_LISTS = 200;

export interface LiveRun {
  readonly id: string;
  readonly turnId?: string;
  readonly trigger?: RunTriggerView | null;
  readonly reasoningMode?: string;
  readonly modeDecisionSource?: string | null;
  readonly startedAt?: number | null;
  readonly status: string;
  readonly finishedAt?: number | null;
  readonly durationMs?: number | null;
  readonly modelCallCount?: number;
  readonly toolCallCount?: number;
  readonly failure?: { readonly code?: string; readonly message?: string } | null;
  readonly output?: string;
  readonly toolCalls?: readonly { readonly id: string; readonly name: string }[];
}

export interface LiveExecution {
  readonly executionId: string;
  readonly status?: string;
  readonly summary?: string;
  readonly type?: string;
  readonly revision?: number;
  readonly occurredAt?: number;
  readonly resultRefs?: readonly string[];
  readonly stage?: string;
  readonly fraction?: number;
}

export interface LiveModelCall {
  readonly id: number;
  readonly at: number;
  readonly model?: string;
  /** Correlation carried by the projection, when the core envelope had it. */
  readonly runId?: string;
  readonly turnId?: string;
  readonly operationId?: string;
  readonly messageCount?: number;
  readonly toolCount?: number;
  readonly durationMs?: number;
  readonly finishReason?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheMissTokens?: number;
  readonly outcome?: "success" | "error" | "cancelled";
  readonly errorCode?: string;
  readonly paired: boolean;
}

export interface LiveEventDecision {
  readonly at: number;
  readonly eventCount: number;
  readonly eventIds: readonly string[];
  readonly handling: string;
  readonly urgency?: string;
  readonly wakeup?: boolean;
  readonly deferred?: boolean;
}

export interface LiveWorldIngest {
  readonly id: number;
  readonly at: number;
  readonly revision?: unknown;
  readonly accepted?: number;
  readonly duplicate?: number;
  readonly late?: number;
  readonly rejected?: number;
  readonly failed?: number;
  readonly conflicts?: number;
  readonly issueCodes: readonly string[];
}

export interface SessionLiveModel {
  readonly phase?: string;
  readonly phaseChange?: string;
  readonly runs: readonly LiveRun[];
  readonly executions: Readonly<Record<string, LiveExecution>>;
  readonly modelCalls: readonly LiveModelCall[];
  readonly worldIngests: readonly LiveWorldIngest[];
  readonly eventDecisions: readonly LiveEventDecision[];
  readonly skillEvents: readonly SkillLifecycleEventView[];
  readonly heartbeats: readonly { readonly id: number; readonly at: number; readonly reason?: string }[];
  readonly adapterHealth?: AdapterHealthEventView;
  readonly malformedEvents: number;
}

export function emptySessionModel(): SessionLiveModel {
  return {
    runs: [],
    executions: {},
    modelCalls: [],
    worldIngests: [],
    eventDecisions: [],
    skillEvents: [],
    heartbeats: [],
    malformedEvents: 0,
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function trigger(value: unknown): RunTriggerView | null | undefined {
  if (value === null) return null;
  const entry = record(value);
  if (entry === null) return undefined;
  const type = str(entry["type"]);
  if (type === undefined) return undefined;
  return {
    type,
    ...(str(entry["reason"]) === undefined ? {} : { reason: str(entry["reason"]) }),
    ...(str(entry["annotation"]) === undefined
      ? {}
      : { annotation: str(entry["annotation"]) }),
    ...(str(entry["externalExecutionId"]) === undefined
      ? {}
      : { externalExecutionId: str(entry["externalExecutionId"]) }),
    ...(entry["event"] === undefined ? {} : { event: entry["event"] }),
  };
}

function bounded<T>(items: readonly T[], item: T): readonly T[] {
  const next = [...items, item];
  return next.length > MAX_LISTS ? next.slice(next.length - MAX_LISTS) : next;
}

function updateRun(
  runs: readonly LiveRun[],
  id: string,
  patch: (run: LiveRun | undefined) => LiveRun
): readonly LiveRun[] {
  const index = runs.findIndex((run) => run.id === id);
  if (index === -1) {
    const next = [patch(undefined), ...runs];
    return next.length > MAX_RUNS ? next.slice(0, MAX_RUNS) : next;
  }
  const next = [...runs];
  next[index] = patch(runs[index]);
  return next;
}

function applyRunStarted(
  model: SessionLiveModel,
  data: unknown
): SessionLiveModel {
  const entry = record(data);
  const runId = entry === null ? undefined : str(entry["runId"]);
  if (entry === null || runId === undefined) {
    return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
  const event = {
    runId,
    turnId: str(entry["turnId"]),
    trigger: trigger(entry["trigger"]),
    reasoningMode: str(entry["reasoningMode"]),
    modeDecisionSource:
      entry["modeDecisionSource"] === null ? null : str(entry["modeDecisionSource"]),
    startedAt: num(entry["startedAt"]),
  } satisfies Partial<RunStartedEventView> & { runId: string };
  return {
    ...model,
    runs: updateRun(model.runs, runId, (existing) => ({
      ...existing,
      id: runId,
      ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
      ...(event.trigger === undefined ? {} : { trigger: event.trigger }),
      ...(event.reasoningMode === undefined
        ? {}
        : { reasoningMode: event.reasoningMode }),
      ...(event.modeDecisionSource === undefined
        ? {}
        : { modeDecisionSource: event.modeDecisionSource }),
      ...(event.startedAt === undefined ? {} : { startedAt: event.startedAt }),
      status: "running",
    })),
  };
}

function applyRunFinished(
  model: SessionLiveModel,
  frame: StreamEvent
): SessionLiveModel {
  const data = frame.data;
  const entry = record(data);
  const runId = entry === null ? undefined : str(entry["runId"]);
  const status = entry === null ? undefined : str(entry["status"]);
  if (entry === null || runId === undefined || status === undefined) {
    return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
  const event: Partial<RunFinishedEventView> = {
    status,
    modelCallCount: num(entry["modelCallCount"]),
    toolCallCount: num(entry["toolCallCount"]),
    durationMs: entry["durationMs"] === null ? null : num(entry["durationMs"]),
  };
  const failureRecord = record(entry["failure"]);
  const failure = failureRecord === null
    ? null
    : {
        ...(str(failureRecord["code"]) === undefined
          ? {}
          : { code: str(failureRecord["code"]) }),
        ...(str(failureRecord["message"]) === undefined
          ? {}
          : { message: str(failureRecord["message"]) }),
      };
  return {
    ...model,
    runs: updateRun(model.runs, runId, (existing) => ({
      ...existing,
      id: runId,
      status,
      ...(event.modelCallCount === undefined
        ? {}
        : { modelCallCount: event.modelCallCount }),
      ...(event.toolCallCount === undefined
        ? {}
        : { toolCallCount: event.toolCallCount }),
      ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
      finishedAt: frame.at,
      failure,
    })),
  };
}

function applyModelOutput(model: SessionLiveModel, data: unknown): SessionLiveModel {
  const entry = record(data);
  const runId = entry === null ? undefined : str(entry["runId"]);
  if (entry === null || runId === undefined) {
    return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
  const toolCalls = Array.isArray(entry["toolCalls"])
    ? entry["toolCalls"].flatMap((call) => {
        const item = record(call);
        const id = item === null ? undefined : str(item["id"]);
        const name = item === null ? undefined : str(item["name"]);
        return id === undefined || name === undefined ? [] : [{ id, name }];
      })
    : [];
  const content = str(entry["content"]);
  return {
    ...model,
    runs: updateRun(model.runs, runId, (existing) => ({
      ...existing,
      id: runId,
      status: existing?.status ?? "unknown",
      ...(content === undefined ? {} : { output: content }),
      ...(toolCalls.length === 0 ? {} : { toolCalls }),
    })),
  };
}

function applyModelCall(model: SessionLiveModel, event: StreamEvent, data: unknown): SessionLiveModel {
  const entry = record(data);
  const phase = entry === null ? undefined : str(entry["phase"]);
  if (entry === null || (phase !== "before" && phase !== "after")) {
    return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
  const outcomeRecord = record(entry["outcome"]);
  const outcome =
    outcomeRecord === null ? undefined : str(outcomeRecord["outcome"]);
  const value = outcomeRecord === null ? null : record(outcomeRecord["value"]);
  const usage = value === null ? null : record(value["usage"]);
  const runId = str(entry["runId"]);
  const turnId = str(entry["turnId"]);
  const operationId = str(entry["operationId"]);
  const call: LiveModelCall = {
    id: event.id,
    at: event.at,
    model: str(entry["model"]),
    ...(runId === undefined ? {} : { runId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(operationId === undefined ? {} : { operationId }),
    ...(num(entry["messageCount"]) === undefined
      ? {}
      : { messageCount: num(entry["messageCount"]) }),
    ...(num(entry["toolCount"]) === undefined
      ? {}
      : { toolCount: num(entry["toolCount"]) }),
    ...(num(entry["durationMs"]) === undefined
      ? {}
      : { durationMs: num(entry["durationMs"]) }),
    ...(value !== null && str(value["finishReason"]) !== undefined
      ? { finishReason: str(value["finishReason"]) }
      : {}),
    ...(usage !== null && num(usage["inputTokens"]) !== undefined
      ? { inputTokens: num(usage["inputTokens"]) }
      : {}),
    ...(usage !== null && num(usage["outputTokens"]) !== undefined
      ? { outputTokens: num(usage["outputTokens"]) }
      : {}),
    ...(usage !== null && num(usage["cacheReadTokens"]) !== undefined
      ? { cacheReadTokens: num(usage["cacheReadTokens"]) }
      : {}),
    ...(usage !== null && num(usage["cacheMissTokens"]) !== undefined
      ? { cacheMissTokens: num(usage["cacheMissTokens"]) }
      : {}),
    ...(outcome === "success" || outcome === "error" || outcome === "cancelled"
      ? { outcome }
      : {}),
    ...(outcome === "error" && str(outcomeRecord?.["errorCode"]) !== undefined
      ? { errorCode: str(outcomeRecord?.["errorCode"]) }
      : {}),
    paired: phase === "after",
  };
  if (phase === "before") {
    const next = [...model.modelCalls, call];
    return {
      ...model,
      modelCalls: next.length > MAX_CALLS ? next.slice(next.length - MAX_CALLS) : next,
    };
  }
  let pendingIndex = -1;
  if (call.operationId !== undefined) {
    // An explicit operation id is exact. If it matches nothing, keep this as
    // its own after-only call; never merge it into a positional neighbour.
    for (let index = model.modelCalls.length - 1; index >= 0; index -= 1) {
      const candidate = model.modelCalls[index]!;
      if (
        !candidate.paired &&
        candidate.operationId === call.operationId
      ) {
        pendingIndex = index;
        break;
      }
    }
    if (pendingIndex === -1) {
      const next = [...model.modelCalls, call];
      return {
        ...model,
        modelCalls:
          next.length > MAX_CALLS ? next.slice(next.length - MAX_CALLS) : next,
      };
    }
  } else {
    for (let index = model.modelCalls.length - 1; index >= 0; index -= 1) {
      const candidate = model.modelCalls[index]!;
      if (!candidate.paired && candidate.id < event.id) {
        pendingIndex = index;
        break;
      }
    }
  }
  if (pendingIndex === -1) {
    const next = [...model.modelCalls, call];
    return {
      ...model,
      modelCalls: next.length > MAX_CALLS ? next.slice(next.length - MAX_CALLS) : next,
    };
  }
  const next = [...model.modelCalls];
  const pending = next[pendingIndex]!;
  next[pendingIndex] = {
    ...pending,
    ...(call.model === undefined ? {} : { model: call.model }),
    ...(call.runId === undefined ? {} : { runId: call.runId }),
    ...(call.turnId === undefined ? {} : { turnId: call.turnId }),
    ...(call.operationId === undefined
      ? {}
      : { operationId: call.operationId }),
    ...(call.durationMs === undefined ? {} : { durationMs: call.durationMs }),
    ...(call.finishReason === undefined ? {} : { finishReason: call.finishReason }),
    ...(call.inputTokens === undefined ? {} : { inputTokens: call.inputTokens }),
    ...(call.outputTokens === undefined ? {} : { outputTokens: call.outputTokens }),
    ...(call.cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens: call.cacheReadTokens }),
    ...(call.cacheMissTokens === undefined
      ? {}
      : { cacheMissTokens: call.cacheMissTokens }),
    ...(call.outcome === undefined ? {} : { outcome: call.outcome }),
    ...(call.errorCode === undefined ? {} : { errorCode: call.errorCode }),
    paired: true,
  };
  return { ...model, modelCalls: next };
}

function applyExecution(model: SessionLiveModel, data: unknown): SessionLiveModel {
  const entry = record(data);
  const executionId = entry === null ? undefined : str(entry["executionId"]);
  if (entry === null || executionId === undefined) {
    return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
  const snapshot = record(entry["snapshot"]);
  const progress =
    record(entry["progress"]) ?? (snapshot === null ? null : record(snapshot["progress"]));
  const type = str(entry["type"]);
  const status =
    str(entry["status"]) ??
    (snapshot === null ? undefined : str(snapshot["status"])) ??
    (type === "completed" || type === "failed" || type === "cancelled"
      ? type
      : undefined);
  const stage = progress === null ? undefined : str(progress["stage"]);
  const fraction = progress === null ? undefined : num(progress["fraction"]);
  const summary =
    str(entry["summary"]) ?? (snapshot === null ? undefined : str(snapshot["summary"]));
  const revision =
    num(entry["revision"]) ?? (snapshot === null ? undefined : num(snapshot["revision"]));
  const occurredAt =
    num(entry["occurredAt"]) ??
    (snapshot === null ? undefined : num(snapshot["observedAt"]));
  const refs = Array.isArray(entry["resultRefs"])
    ? entry["resultRefs"]
    : snapshot !== null && Array.isArray(snapshot["resultRefs"])
      ? snapshot["resultRefs"]
      : undefined;
  const execution: LiveExecution = {
    executionId,
    ...(status === undefined ? {} : { status }),
    ...(stage === undefined ? {} : { stage }),
    ...(fraction === undefined ? {} : { fraction }),
    ...(summary === undefined ? {} : { summary }),
    ...(type === undefined ? {} : { type }),
    ...(revision === undefined ? {} : { revision }),
    ...(occurredAt === undefined ? {} : { occurredAt }),
    ...(refs === undefined
      ? {}
      : {
          resultRefs: refs.filter(
            (ref: unknown): ref is string => typeof ref === "string"
          ),
        }),
  };
  const next = { ...model.executions, [executionId]: execution };
  const keys = Object.keys(next);
  if (keys.length > 100) {
    for (const key of keys.slice(0, keys.length - 100)) {
      delete next[key];
    }
  }
  return { ...model, executions: next };
}

export function applySessionEvent(
  model: SessionLiveModel,
  event: StreamEvent
): SessionLiveModel {
  switch (event.type) {
    case "session.state": {
      const entry = record(event.data);
      const phase = entry === null ? undefined : str(entry["phase"]);
      if (entry === null || phase === undefined) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      const typed = entry as unknown as SessionStateEventView;
      return { ...model, phase, phaseChange: typed.change };
    }
    case "run.started":
      return applyRunStarted(model, event.data);
    case "run.finished":
      return applyRunFinished(model, event);
    case "model.output":
      return applyModelOutput(model, event.data);
    case "model.call":
      return applyModelCall(model, event, event.data);
    case "execution.progress":
      return applyExecution(model, event.data);
    case "execution.result":
      return applyExecution(model, event.data);
    case "event.decision": {
      const entry = record(event.data);
      const eventCount = entry === null ? undefined : num(entry["eventCount"]);
      const handling = entry === null ? undefined : str(entry["handling"]);
      if (entry === null || eventCount === undefined || handling === undefined) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      const decision: LiveEventDecision = {
        at: event.at,
        eventCount,
        eventIds: Array.isArray(entry["eventIds"])
          ? entry["eventIds"].filter((id): id is string => typeof id === "string")
          : [],
        handling,
        ...(str(entry["urgency"]) === undefined
          ? {}
          : { urgency: str(entry["urgency"]) }),
        ...(bool(entry["wakeup"]) === undefined
          ? {}
          : { wakeup: bool(entry["wakeup"]) }),
        ...(bool(entry["deferred"]) === undefined
          ? {}
          : { deferred: bool(entry["deferred"]) }),
      };
      return {
        ...model,
        eventDecisions: bounded(model.eventDecisions, decision),
      };
    }
    case "world.ingest": {
      const entry = record(event.data);
      if (entry === null) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      const ingest: LiveWorldIngest = {
        id: event.id,
        at: event.at,
        revision: entry["revision"],
        ...(num(entry["accepted"]) === undefined ? {} : { accepted: num(entry["accepted"]) }),
        ...(num(entry["duplicate"]) === undefined ? {} : { duplicate: num(entry["duplicate"]) }),
        ...(num(entry["late"]) === undefined ? {} : { late: num(entry["late"]) }),
        ...(num(entry["rejected"]) === undefined ? {} : { rejected: num(entry["rejected"]) }),
        ...(num(entry["failed"]) === undefined ? {} : { failed: num(entry["failed"]) }),
        ...(num(entry["conflicts"]) === undefined ? {} : { conflicts: num(entry["conflicts"]) }),
        issueCodes: Array.isArray(entry["issueCodes"])
          ? entry["issueCodes"].filter((code): code is string => typeof code === "string")
          : [],
      };
      return { ...model, worldIngests: bounded(model.worldIngests, ingest) };
    }
    case "driver.tick": {
      const entry = record(event.data);
      if (entry === null) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      return {
        ...model,
        heartbeats: bounded(model.heartbeats, {
          id: event.id,
          at: event.at,
          ...(str(entry["reason"]) === undefined
            ? {}
            : { reason: str(entry["reason"]) }),
        }),
      };
    }
    case "adapter.health": {
      const entry = record(event.data);
      const state = entry === null ? undefined : str(entry["state"]);
      if (entry === null || state === undefined) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      return {
        ...model,
        adapterHealth: {
          state,
          ...(num(entry["since"]) === undefined
            ? {}
            : { since: num(entry["since"]) }),
          ...(str(entry["detail"]) === undefined
            ? {}
            : { detail: str(entry["detail"]) }),
        },
      };
    }
    case "skill.lifecycle": {
      const entry = record(event.data);
      if (entry === null) {
        return { ...model, malformedEvents: model.malformedEvents + 1 };
      }
      const skill = entry as unknown as SkillLifecycleEventView;
      return { ...model, skillEvents: bounded(model.skillEvents, skill) };
    }
    case "gate.state":
    case "package.lifecycle":
    case "context.built":
    case "tool.batch":
    case "gap":
      return model;
    default:
      return { ...model, malformedEvents: model.malformedEvents + 1 };
  }
}

export function reduceSessionEvents(events: readonly StreamEvent[]): SessionLiveModel {
  return events.reduce(
    (model, event) => applySessionEvent(model, event),
    emptySessionModel()
  );
}

