/** Pure projections used by the Session observatory and overview. */

import type {
  ExecutionView,
  RunDetailView,
  RunTriggerView,
  RunView,
  SessionStateView,
  WorldStateView,
} from "@ludens/control-plane/api-types";
import type {
  LiveExecution,
  LiveModelCall,
  LiveRun,
  SessionLiveModel,
} from "@ludens/console/stream/session-model";

export interface RunSummary {
  readonly id: string;
  readonly turnId?: string;
  readonly status: string;
  readonly reasoningMode?: string;
  readonly modeDecisionSource?: string | null;
  readonly createdAt?: number;
  readonly startedAt?: number;
  readonly finishedAt?: number;
  readonly durationMs?: number | null;
  readonly modelCallCount?: number;
  readonly toolCallCount?: number;
  readonly trigger?: RunTriggerView | null;
  readonly failure?: { readonly code?: string; readonly message?: string } | null;
  readonly source: "rest" | "live" | "both";
}

function sortingTime(run: RunSummary): number {
  return run.startedAt ?? run.createdAt ?? run.finishedAt ?? 0;
}

export function mergeRuns(
  rest: readonly RunView[],
  live: readonly LiveRun[]
): readonly RunSummary[] {
  const merged = new Map<string, RunSummary>();
  for (const run of rest) {
    merged.set(run.id, {
      id: run.id,
      turnId: run.turnId,
      status: run.status,
      reasoningMode: run.reasoningMode,
      modeDecisionSource: run.modeDecisionSource ?? null,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      durationMs:
        run.startedAt === undefined || run.finishedAt === undefined
          ? undefined
          : Math.max(0, run.finishedAt - run.startedAt),
      modelCallCount: run.modelCallCount,
      toolCallCount: run.toolCallCount,
      trigger: run.trigger,
      failure: run.failure ?? null,
      source: "rest",
    });
  }
  for (const run of live) {
    const existing = merged.get(run.id);
    merged.set(run.id, {
      ...existing,
      id: run.id,
      ...(run.turnId === undefined ? {} : { turnId: run.turnId }),
      status: run.status,
      ...(run.reasoningMode === undefined
        ? {}
        : { reasoningMode: run.reasoningMode }),
      ...(run.modeDecisionSource === undefined
        ? {}
        : { modeDecisionSource: run.modeDecisionSource }),
      ...(run.startedAt === undefined || run.startedAt === null
        ? {}
        : { startedAt: run.startedAt }),
      ...(run.finishedAt === undefined || run.finishedAt === null
        ? {}
        : { finishedAt: run.finishedAt }),
      ...(run.durationMs === undefined ? {} : { durationMs: run.durationMs }),
      ...(run.modelCallCount === undefined
        ? {}
        : { modelCallCount: run.modelCallCount }),
      ...(run.toolCallCount === undefined
        ? {}
        : { toolCallCount: run.toolCallCount }),
      ...(run.trigger === undefined ? {} : { trigger: run.trigger }),
      ...(run.failure === undefined ? {} : { failure: run.failure }),
      source: existing === undefined ? "live" : "both",
    });
  }
  return [...merged.values()].sort(
    (left, right) => sortingTime(right) - sortingTime(left)
  );
}

export interface EvidenceRow {
  readonly key: "accepted" | "started" | "completed" | "observed";
  readonly label: string;
  readonly status: "done" | "pending" | "unknown";
  readonly detail: string;
  readonly source: "execution" | "world";
  readonly at?: number;
}

export interface ExecutionEvidenceInput {
  readonly ref?: {
    readonly status?: string;
    readonly startedAt?: number;
    readonly updatedAt?: number;
  };
}

export function executionEvidence(
  execution: ExecutionEvidenceInput | undefined,
  live: LiveExecution | undefined,
  lastWorldIngestAt?: number
): readonly EvidenceRow[] {
  const status = live?.status ?? execution?.ref?.status;
  const startedAt = execution?.ref?.startedAt;
  const updatedAt = execution?.ref?.updatedAt;
  const occurredAt = live?.occurredAt;
  const accepted = execution?.ref !== undefined || live !== undefined;
  const started =
    status !== undefined &&
    ["running", "completed", "failed", "cancelled"].includes(status);
  const terminal =
    status === "completed" || status === "failed" || status === "cancelled";
  const terminalAt = occurredAt ?? updatedAt;
  return [
    {
      key: "accepted",
      label: "请求已接受",
      status: accepted ? "done" : "unknown",
      detail: accepted ? "执行记录已创建" : "没有执行记录",
      source: "execution",
    },
    {
      key: "started",
      label: "执行开始",
      status:
        status === "unknown"
          ? "unknown"
          : started
            ? "done"
            : accepted
              ? "pending"
              : "unknown",
      detail: started ? "执行运行时报告已开始" : "尚未报告开始",
      source: "execution",
      ...(started && (occurredAt !== undefined || startedAt !== undefined)
        ? { at: occurredAt ?? startedAt }
        : {}),
    },
    {
      key: "completed",
      label: "执行完成",
      status: terminal ? "done" : started ? "pending" : "unknown",
      detail: terminal
        ? `适配器报告 ${status}`
        : started
          ? "等待适配器报告完成"
          : "没有完成报告",
      source: "execution",
      ...(terminal && terminalAt !== undefined ? { at: terminalAt } : {}),
    },
    {
      key: "observed",
      label: "观察到变化",
      status: "unknown",
      detail:
        lastWorldIngestAt === undefined
          ? "没有可用于关联的世界观察证据"
          : "已收到世界观察事实，但控制面未提供与本次执行的关联",
      source: "world",
      ...(lastWorldIngestAt === undefined ? {} : { at: lastWorldIngestAt }),
    },
  ];
}

export interface TokenSample {
  readonly id: number;
  readonly at: number;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheMiss?: number;
  readonly hitRate?: number;
  readonly model?: string;
  readonly finishReason?: string;
  readonly runId?: string;
  readonly operationId?: string;
}

export interface TokenSummary {
  readonly samples: readonly TokenSample[];
  readonly observedInput: number;
  readonly observedOutput: number;
  readonly observedCacheRead: number;
  readonly observedCacheMiss: number;
  readonly hitRate?: number;
  readonly cacheKnown: boolean;
  /** Calls that reported no input-token count. */
  readonly inputUnknown: number;
}

/** Compact duration for tables; unknown stays unknown. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) {
    return "—";
  }
  if (ms < 1_000) {
    return `${Math.round(ms)} ms`;
  }
  return `${(ms / 1_000).toFixed(2)} s`;
}

export function tokenSummary(
  calls: readonly LiveModelCall[]
): TokenSummary {
  const samples = calls
    .filter((call) => call.inputTokens !== undefined || call.paired)
    .map((call) => ({
      id: call.id,
      at: call.at,
      input: call.inputTokens,
      output: call.outputTokens,
      cacheRead: call.cacheReadTokens,
      cacheMiss: call.cacheMissTokens,
      ...(call.inputTokens !== undefined &&
      call.inputTokens > 0 &&
      call.cacheReadTokens !== undefined
        ? { hitRate: call.cacheReadTokens / call.inputTokens }
        : {}),
      model: call.model,
      finishReason: call.finishReason,
      runId: call.runId,
      operationId: call.operationId,
    }));
  const observedInput = samples.reduce(
    (total, sample) => total + (sample.input ?? 0),
    0
  );
  const observedOutput = samples.reduce(
    (total, sample) => total + (sample.output ?? 0),
    0
  );
  const withInput = samples.filter((sample) => sample.input !== undefined);
  const observedCacheRead = withInput.reduce(
    (total, sample) => total + (sample.cacheRead ?? 0),
    0
  );
  const observedCacheMiss = withInput.reduce(
    (total, sample) => total + (sample.cacheMiss ?? 0),
    0
  );
  const cacheKnown =
    withInput.length > 0 &&
    withInput.every((sample) => sample.cacheRead !== undefined);
  return {
    samples,
    observedInput,
    observedOutput,
    observedCacheRead,
    observedCacheMiss,
    ...(cacheKnown && observedInput > 0
      ? { hitRate: observedCacheRead / observedInput }
      : {}),
    cacheKnown,
    inputUnknown: samples.length - withInput.length,
  };
}

export interface ContextSummary {
  readonly itemCount?: number;
  readonly documentCount?: number;
  readonly tokenCount?: number;
  readonly budgetTokens?: number;
}

export function contextSnapshotSummary(
  snapshot: unknown
): ContextSummary | null {
  if (typeof snapshot !== "object" || snapshot === null) return null;
  const entry = snapshot as Record<string, unknown>;
  const items = Array.isArray(entry["items"]) ? entry["items"].length : undefined;
  const documents = Array.isArray(entry["documentRefs"])
    ? entry["documentRefs"].length
    : undefined;
  const tokenCount =
    typeof entry["tokenCount"] === "number" ? entry["tokenCount"] : undefined;
  const budgetTokens =
    typeof entry["budgetTokens"] === "number"
      ? entry["budgetTokens"]
      : undefined;
  if (
    items === undefined &&
    documents === undefined &&
    tokenCount === undefined &&
    budgetTokens === undefined
  ) {
    return null;
  }
  return {
    ...(items === undefined ? {} : { itemCount: items }),
    ...(documents === undefined ? {} : { documentCount: documents }),
    ...(tokenCount === undefined ? {} : { tokenCount }),
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
  };
}

export interface ActivityItem {
  readonly key: string;
  readonly at: number;
  readonly kind: string;
  readonly text: string;
  readonly source: "run" | "execution" | "world" | "event" | "skill" | "driver";
}

export function liveActivity(model: SessionLiveModel): readonly ActivityItem[] {
  const items: ActivityItem[] = [];
  for (const run of model.runs) {
    items.push({
      key: `run-start-${run.id}`,
      at: run.startedAt ?? 0,
      kind: "run",
      text: `Run ${run.id} 开始`,
      source: "run",
    });
    if (run.finishedAt !== undefined && run.finishedAt !== null) {
      items.push({
        key: `run-finish-${run.id}`,
        at: run.finishedAt,
        kind: "run",
        text: `Run ${run.id} ${run.status}`,
        source: "run",
      });
    }
  }
  for (const execution of Object.values(model.executions)) {
    if (execution.occurredAt === undefined) continue;
    items.push({
      key: `execution-${execution.executionId}`,
      at: execution.occurredAt,
      kind: "execution",
      text: `执行 ${execution.executionId} ${execution.status ?? "更新"}`,
      source: "execution",
    });
  }
  for (const ingest of model.worldIngests) {
    items.push({
      key: `world-${ingest.id}`,
      at: ingest.at,
      kind: "world",
      text:
        `世界观察 accepted ${ingest.accepted ?? "?"}` +
        (ingest.rejected === undefined ? "" : ` · rejected ${ingest.rejected}`),
      source: "world",
    });
  }
  model.eventDecisions.forEach((decision, index) => {
    items.push({
      key: `decision-${index}-${decision.at}`,
      at: decision.at,
      kind: "event",
      text: `事件决定 ${decision.handling} · ${decision.eventCount} 个事件`,
      source: "event",
    });
  });
  model.skillEvents.forEach((skill, index) => {
    items.push({
      key: `skill-${index}`,
      at: skill.recordedAt ?? 0,
      kind: "skill",
      text: `技能 ${skill.operation ?? "更新"} · ${skill.status ?? ""}`.trim(),
      source: "skill",
    });
  });
  for (const heartbeat of model.heartbeats) {
    items.push({
      key: `heartbeat-${heartbeat.id}`,
      at: heartbeat.at,
      kind: "driver",
      text: `Driver 唤醒${heartbeat.reason === undefined ? "" : ` · ${heartbeat.reason}`}`,
      source: "driver",
    });
  }
  return items
    .filter((item) => item.at > 0)
    .sort((left, right) => right.at - left.at)
    .slice(0, 50);
}

export interface ExecutionSummary {
  readonly executionId: string;
  readonly runId?: string;
  readonly capability?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly type?: string;
  readonly startedAt?: number;
  readonly updatedAt?: number;
  readonly occurredAt?: number;
  readonly stage?: string;
  readonly fraction?: number;
  readonly source: "rest" | "live" | "both";
}

export function mergeExecutions(
  rest: readonly ExecutionView[],
  live: Readonly<Record<string, LiveExecution>>
): readonly ExecutionSummary[] {
  const merged = new Map<string, ExecutionSummary>();
  for (const execution of rest) {
    merged.set(execution.ref.externalExecutionId, {
      executionId: execution.ref.externalExecutionId,
      ...(execution.ref.runId === undefined ? {} : { runId: execution.ref.runId }),
      ...(execution.ref.capability === undefined
        ? {}
        : { capability: execution.ref.capability }),
      ...(execution.ref.status === undefined ? {} : { status: execution.ref.status }),
      ...(execution.ref.startedAt === undefined
        ? {}
        : { startedAt: execution.ref.startedAt }),
      ...(execution.ref.updatedAt === undefined
        ? {}
        : { updatedAt: execution.ref.updatedAt }),
      source: "rest",
    });
  }
  for (const execution of Object.values(live)) {
    const existing = merged.get(execution.executionId);
    merged.set(execution.executionId, {
      ...existing,
      executionId: execution.executionId,
      ...(execution.status === undefined ? {} : { status: execution.status }),
      ...(execution.summary === undefined ? {} : { summary: execution.summary }),
      ...(execution.type === undefined ? {} : { type: execution.type }),
      ...(execution.occurredAt === undefined
        ? {}
        : { occurredAt: execution.occurredAt }),
      ...(execution.stage === undefined ? {} : { stage: execution.stage }),
      ...(execution.fraction === undefined ? {} : { fraction: execution.fraction }),
      source: existing === undefined ? "live" : "both",
    });
  }
  return [...merged.values()].sort((left, right) => {
    const leftAt = left.occurredAt ?? left.updatedAt ?? left.startedAt ?? 0;
    const rightAt = right.occurredAt ?? right.updatedAt ?? right.startedAt ?? 0;
    return rightAt - leftAt;
  });
}

export const SESSION_PHASE_PRESENTATION = {
  created: { label: "已创建", tone: "neutral" },
  starting: { label: "启动中", tone: "info" },
  running: { label: "运行中", tone: "positive" },
  paused: { label: "已暂停", tone: "warning" },
  degraded: { label: "连接异常", tone: "warning" },
  stopping: { label: "停止中", tone: "info" },
  stopped: { label: "已停止", tone: "neutral" },
  failed: { label: "失败", tone: "critical" },
  recovering: { label: "恢复中", tone: "info" },
} as const;

export function sessionPhase(phase: string): {
  readonly label: string;
  readonly tone: "neutral" | "info" | "positive" | "warning" | "critical";
} {
  return (
    SESSION_PHASE_PRESENTATION[
      phase as keyof typeof SESSION_PHASE_PRESENTATION
    ] ?? { label: phase, tone: "neutral" }
  );
}

export interface TimelineInterval {
  readonly kind: "paused" | "offline";
  readonly from: number;
  readonly to?: number;
  readonly label: string;
  readonly note: string;
}

export function sessionTimeline(state: SessionStateView | undefined): {
  readonly createdAt?: number;
  readonly lastObservedAt?: number;
  readonly intervals: readonly TimelineInterval[];
} {
  if (state === undefined) {
    return { intervals: [] };
  }
  return {
    createdAt: state.createdAt,
    ...(state.lastObservedAt === undefined
      ? {}
      : { lastObservedAt: state.lastObservedAt }),
    intervals: [
      ...state.pausedIntervals.map((interval) => ({
        kind: "paused" as const,
        from: interval.from,
        ...(interval.to === undefined ? {} : { to: interval.to }),
        label: "暂停",
        note: "暂停期间世界可能变化；恢复时以事实 signal 告知 Agent。",
      })),
      ...state.offlineIntervals.map((interval) => ({
        kind: "offline" as const,
        from: interval.from,
        ...(interval.to === undefined ? {} : { to: interval.to }),
        label: "离线 · 未知",
        note: "离线期间 Agent 未观察；变化未知。",
      })),
    ].sort((left, right) => left.from - right.from),
  };
}

export function runDurations(
  runs: readonly RunSummary[]
): readonly { readonly id: string; readonly seconds: number }[] {
  return runs.flatMap((run) =>
    run.durationMs === undefined || run.durationMs === null
      ? []
      : [{ id: run.id, seconds: run.durationMs / 1_000 }]
  );
}

export function transcriptToolCalls(
  detail: RunDetailView | undefined
): readonly { readonly id: string; readonly name: string }[] {
  if (detail === undefined) return [];
  return detail.transcript.flatMap((entry) =>
    entry.message.role === "assistant"
      ? (entry.message.toolCalls ?? []).map((call) => ({
          id: call.id,
          name: call.name,
        }))
      : []
  );
}

export function transcriptOutput(
  detail: RunDetailView | undefined
): string | undefined {
  if (detail === undefined) return undefined;
  const assistant = [...detail.transcript]
    .reverse()
    .find(
      (entry) =>
        entry.message.role === "assistant" &&
        typeof entry.message.content === "string" &&
        entry.message.content.length > 0
    );
  return assistant?.message.content;
}

export function transcriptInputSummary(
  detail: RunDetailView | undefined
): string | undefined {
  if (detail === undefined) return undefined;
  const user = [...detail.transcript]
    .reverse()
    .find(
      (entry) =>
        entry.message.role === "user" &&
        typeof entry.message.content === "string" &&
        entry.message.content.length > 0
    );
  const content = user?.message.content;
  if (content === undefined) return undefined;
  return content.length > 400 ? `${content.slice(0, 400)}…` : content;
}

export interface WorldItemRow {
  readonly key: string;
  readonly subject: string;
  readonly property: string;
  readonly status: string;
  readonly value: string;
}

export function worldRows(world: WorldStateView | undefined): readonly WorldItemRow[] {
  if (world === undefined) return [];
  return world.items.map((item, index) => {
    const subject = item.subject;
    const subjectText =
      subject === undefined
        ? "—"
        : String(
            subject["id"] ??
              subject["entityId"] ??
              subject["objectId"] ??
              subject["type"] ??
              subject["kind"] ??
              "—"
          );
    const state = item.state ?? {};
    const status =
      typeof state["status"] === "string" ? state["status"] : "unknown";
    const value =
      state["value"] === undefined
        ? ""
        : typeof state["value"] === "string"
          ? state["value"]
          : JSON.stringify(state["value"]);
    const property =
      item.property === undefined
        ? "—"
        : `${item.property.namespace}.${item.property.name}`;
    return {
      key: `${subjectText}-${property}-${index}`,
      subject: subjectText,
      property,
      status,
      value: value.length > 120 ? `${value.slice(0, 120)}…` : value,
    };
  });
}
