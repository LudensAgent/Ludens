/** Pure projections used by the Session observatory and overview. */

import type {
  DriverConfigView,
  ExecutionView,
  LlmTraceSummaryView,
  RunDetailView,
  RunTriggerView,
  RunView,
  SessionStateView,
  SessionStehTelemetryView,
  StehActionQualityView,
  StehETokBreakdownView,
  StehEpochBalanceView,
  StehEpochBalanceZone,
  StehPricingWeightsView,
  StehRawTokensView,
  StehSubagentUsageView,
  WorldStateView,
} from "@ludensagent/control-plane/api-types";
import type { ChartRow } from "@ludensagent/web/charts";
import type {
  LiveExecution,
  LiveModelCall,
  LiveRun,
  LiveToolBatch,
  SessionLiveModel,
} from "@ludensagent/web/stream/session-model";
import { shortTime } from "@ludensagent/web/format";
import { tr } from "@ludensagent/web/i18n";

export { formatJsonSafe, type FormattedJson } from "@ludensagent/web/format";

export const MODE_LABELS: Readonly<Record<string, string>> = {
  get fast() {
    return tr("快速心智", "Fast Mind");
  },
  get deliberate() {
    return tr("深度心智", "Deliberate Mind");
  },
};

export const SOURCE_LABELS: Readonly<Record<string, string>> = {
  get agent_request() {
    return tr("Agent 请求", "Agent Request");
  },
  get event_suggestion() {
    return tr("事件建议", "Event Suggestion");
  },
  get runtime() {
    return tr("运行时", "Runtime");
  },
  get manual() {
    return tr("操作员覆盖", "Operator Override");
  },
  get policy() {
    return tr("策略", "Policy");
  },
};

export function triggerText(run: { readonly trigger?: RunTriggerView | null }): string {
  const trigger = run.trigger;
  if (trigger === null || trigger === undefined) {
    return tr("trigger 未记录", "Trigger not recorded");
  }
  const extra =
    trigger.reason ??
    trigger.annotation ??
    trigger.externalExecutionId ??
    (trigger.event === undefined ? undefined : "game_event");
  return extra === undefined ? trigger.type : `${trigger.type} · ${String(extra)}`;
}

export function statusTone(
  status: string | undefined
): "positive" | "info" | "warning" | "critical" | "neutral" {
  if (status === "completed" || status === "success") return "positive";
  if (status === "running" || status === "returned") return "info";
  if (status === "failed" || status === "error" || status === "cancelled" || status === "interrupted") {
    return "critical";
  }
  if (status === "pending" || status === "queued") return "warning";
  return "neutral";
}

/** Shared status classifier for failure/abnormal outcomes across tools and executions. */
export function isFailureStatus(status: string | undefined): boolean {
  return statusTone(status) === "critical";
}

/** Shared status classifier for completed or returned tool/execution outcomes. */
export function isSuccessOrReturnedStatus(status: string | undefined): boolean {
  return status === "completed" || status === "success" || status === "returned";
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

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
  execution: ExecutionEvidenceInput | ExecutionSummary | undefined,
  live: LiveExecution | undefined,
  lastWorldIngestAt?: number
): readonly EvidenceRow[] {
  const ref =
    execution === undefined
      ? undefined
      : "executionId" in execution
        ? {
            status: execution.status,
            startedAt: execution.startedAt,
            updatedAt: execution.updatedAt,
          }
        : execution.ref;
  const status = live?.status ?? ref?.status;
  const startedAt = ref?.startedAt;
  const updatedAt = ref?.updatedAt;
  const occurredAt = live?.occurredAt;
  const accepted = ref !== undefined || live !== undefined;
  const started =
    status !== undefined &&
    ["running", "completed", "failed", "cancelled"].includes(status);
  const terminal =
    status === "completed" || status === "failed" || status === "cancelled";
  const terminalAt = occurredAt ?? updatedAt;
  return [
    {
      key: "accepted",
      label: tr("请求已接受", "Request accepted"),
      status: accepted ? "done" : "unknown",
      detail: accepted
        ? tr("执行记录已创建", "Execution record created")
        : tr("没有执行记录", "No execution record"),
      source: "execution",
    },
    {
      key: "started",
      label: tr("执行开始", "Execution started"),
      status:
        status === "unknown"
          ? "unknown"
          : started
            ? "done"
            : accepted
              ? "pending"
              : "unknown",
      detail: started
        ? tr("执行运行时报告已开始", "Execution runtime reported start")
        : tr("尚未报告开始", "Start not yet reported"),
      source: "execution",
      ...(started && (occurredAt !== undefined || startedAt !== undefined)
        ? { at: occurredAt ?? startedAt }
        : {}),
    },
    {
      key: "completed",
      label: tr("执行完成", "Execution completed"),
      status: terminal ? "done" : started ? "pending" : "unknown",
      detail: terminal
        ? tr(`适配器报告 ${status}`, `Adapter reported ${status}`)
        : started
          ? tr("等待适配器报告完成", "Waiting for adapter completion report")
          : tr("没有完成报告", "No completion report"),
      source: "execution",
      ...(terminal && terminalAt !== undefined ? { at: terminalAt } : {}),
    },
    {
      key: "observed",
      label: tr("观察到变化", "Change observed"),
      status: "unknown",
      detail:
        lastWorldIngestAt === undefined
          ? tr(
              "没有可用于关联的世界观察证据",
              "No world observation evidence available to correlate"
            )
          : tr(
              "已收到世界观察事实，但控制面未提供与本次执行的关联",
              "World observation facts received, but the control plane does not correlate them with this execution"
            ),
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

const STEH_ACTION_TOOLS = new Set([
  "skill__execute",
  "skill__sequence",
  "skill__queue_next",
]);
/** Legacy baseline weights used when no model-aware profile resolves. */
const STEH_DEFAULT_PRICING_WEIGHTS: StehPricingWeightsView = {
  hit: 0.1,
  miss: 1.0,
  out: 1.5,
};
/** Built-in normalized model pricing ratio profiles (`miss === 1.0`). */
const STEH_MODEL_PRICING_PROFILES: readonly {
  readonly prefixes: readonly string[];
  readonly weights: StehPricingWeightsView;
}[] = [
  {
    prefixes: ["deepseek-flash", "deepseek-v4.1-flash", "deepseek-v4-flash"],
    weights: { hit: 0.02, miss: 1.0, out: 4.0 },
  },
  {
    prefixes: ["deepseek-v4-pro", "deepseek-pro"],
    weights: { hit: 0.16 / 4.8, miss: 1.0, out: 3.0 },
  },
  {
    prefixes: ["gpt-6.2-sol", "gpt-6"],
    weights: { hit: 0.1, miss: 1.0, out: 4.0 },
  },
  {
    prefixes: ["claude-sonnet", "claude-opus"],
    weights: { hit: 0.1, miss: 1.0, out: 5.0 },
  },
  {
    prefixes: ["gemini-4"],
    weights: { hit: 0.12, miss: 1.0, out: 4.0 },
  },
];
const STEH_FAST_WINDOW_MS = 120_000;
const STEH_FAST_TAIL_SLACK_MS = 15_000;
const STEH_PACED_WINDOW_MS = 300_000;
const STEH_PACED_TAIL_SLACK_MS = 30_000;
const STEH_INSTANT_MIN_SPAN_MS = 30_000;
const STEH_MIN_GAP_MS = 120_000;
const STEH_MAX_GAP_CEILING_MS = 1_800_000;
const STEH_STANDARD_MIN_ACTIVE_WINDOWS = 10;
const MAX_STEH_CHART_ROWS = 120;

export const STEH_BALANCE_ZONE_LABELS: Readonly<
  Record<StehEpochBalanceZone, string>
> = {
  get under_cached() {
    return tr("短链偏频", "Short-Epoch Frequent");
  },
  get balanced() {
    return tr("平衡", "Balanced");
  },
  get over_retained() {
    return tr("长链膨胀", "Over-Retained");
  },
};

export interface StehIntervalInput {
  readonly from: number;
  readonly to?: number | null;
}

export type StehDriverPacingInput = Pick<
  DriverConfigView,
  | "idleHeartbeatSeconds"
  | "maxIdleHeartbeatSeconds"
  | "activeWorkspaceFollowupSeconds"
  | "maxScheduleWakeupSeconds"
>;

export interface StehTelemetryInput {
  readonly modelCalls: readonly LiveModelCall[];
  readonly toolBatches?: readonly LiveToolBatch[];
  readonly traceSummaries?: readonly LlmTraceSummaryView[];
  readonly executions?: readonly { readonly startedAt?: number }[];
  readonly pausedIntervals?: readonly StehIntervalInput[];
  readonly offlineIntervals?: readonly StehIntervalInput[];
  readonly persistedSteh?: SessionStehTelemetryView;
  readonly driverPacing?: StehDriverPacingInput | null;
}

export interface StehSummary {
  readonly available: boolean;
  /** Trailing active-window equivalent token burn rate (M ETok/h). */
  readonly instantaneousMegaETokPerHour?: number;
  /** Online-weighted IQM equivalent token expenditure rate across all online windows (M ETok/h). */
  readonly averageMegaETokPerHour?: number;
  /** Non-action window (calls > 0, actions = 0) IQM burn rate (M ETok/h). */
  readonly nonActionMegaETokPerHour?: number;
  readonly confidence: "standard" | "provisional";
  readonly activeWindows: number;
  readonly nonActionWindows: number;
  readonly quietWindows: number;
  /** Total non-active windows (`nonActionWindows + quietWindows`). */
  readonly standbyWindows: number;
  /** Pace-adapted window span in milliseconds (e.g. 120000 or 300000). */
  readonly windowMs: number;
  /** Sum of contiguous online segment spans in milliseconds, when known. */
  readonly onlineMs?: number;
  readonly eTokPerCallIqm?: number;
  /** Active-window IQM expenditure per effective action unit (k ETok / action). */
  readonly steaKiloETokPerAction?: number;
  /** IQM of calls per hour across active windows. */
  readonly callsPerHourIqm?: number;
  /** IQM of runs per hour across active windows that report run correlation. */
  readonly runsPerHourIqm?: number;
  /** Mean calls per run (`callsPerHourIqm / runsPerHourIqm`, one decimal). */
  readonly avgRunLength?: number;
  /** Price-free physical cache hit rate across main-loop calls (`0..1`). */
  readonly cacheHitRate?: number;
  /** Pricing weights folded into the live ETok estimate (normalized to `miss === 1.0`). */
  readonly weights?: StehPricingWeightsView;
  /** Session-lifetime mean six-term ETok decomposition (main loop). */
  readonly breakdown?: StehETokBreakdownView;
  /** Session-lifetime price-free physical token totals (main loop). */
  readonly rawTokens?: StehRawTokensView;
  /** Main-loop action dispatch, sequence packing, and rejection summary. */
  readonly actionQuality?: StehActionQualityView;
  /** Subagent model usage isolated from the main-loop stream. */
  readonly subagent?: StehSubagentUsageView;
  /** Generalized EOQ context-cache equilibrium view. */
  readonly epochBalance?: StehEpochBalanceView;
  /** Time-series rows (`value` = window M ETok/h, `secondary` = running online-weighted IQM STEH M ETok/h). */
  readonly rows: readonly ChartRow[];
}

interface StehWindow {
  readonly endAt: number;
  readonly actionsPerHour: number;
  readonly eTokPerHour: number;
  readonly eTokPerCall: number;
  readonly callsPerHour?: number;
  readonly runsPerHour?: number;
  readonly eTokPerAction?: number;
  readonly quietBefore?: number;
}

interface ResolvedClientStehPacing {
  readonly windowMs: number;
  readonly tailSlackMs: number;
  readonly maxGapMs: number;
}

function finiteNonNeg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function resolveClientStehPacing(
  persisted?: SessionStehTelemetryView,
  driverPacing?: StehDriverPacingInput | null
): ResolvedClientStehPacing {
  if (
    persisted !== undefined &&
    typeof persisted.windowMs === "number" &&
    persisted.windowMs > 0
  ) {
    const windowMs = persisted.windowMs;
    const tailSlackMs =
      typeof persisted.tailSlackMs === "number" && persisted.tailSlackMs >= 0
        ? persisted.tailSlackMs
        : windowMs >= STEH_PACED_WINDOW_MS
          ? STEH_PACED_TAIL_SLACK_MS
          : STEH_FAST_TAIL_SLACK_MS;
    const maxGapMs =
      typeof persisted.maxGapMs === "number" && persisted.maxGapMs > 0
        ? persisted.maxGapMs
        : Math.max(STEH_MIN_GAP_MS, windowMs);
    return { windowMs, tailSlackMs, maxGapMs };
  }
  if (driverPacing === undefined || driverPacing === null) {
    return {
      windowMs: STEH_FAST_WINDOW_MS,
      tailSlackMs: STEH_FAST_TAIL_SLACK_MS,
      maxGapMs: STEH_MIN_GAP_MS,
    };
  }
  const idle = finiteNonNeg(driverPacing.idleHeartbeatSeconds)
    ? driverPacing.idleHeartbeatSeconds
    : undefined;
  const maxIdle = finiteNonNeg(driverPacing.maxIdleHeartbeatSeconds)
    ? driverPacing.maxIdleHeartbeatSeconds
    : undefined;
  const followup = finiteNonNeg(driverPacing.activeWorkspaceFollowupSeconds)
    ? driverPacing.activeWorkspaceFollowupSeconds
    : undefined;
  const maxWakeup = finiteNonNeg(driverPacing.maxScheduleWakeupSeconds)
    ? driverPacing.maxScheduleWakeupSeconds
    : undefined;

  const isPaced =
    (idle !== undefined && idle > 60) ||
    (idle === 0 && (maxIdle === undefined || maxIdle === 0)) ||
    (followup === 0 && (maxIdle ?? 0) >= 300);

  const windowMs = isPaced ? STEH_PACED_WINDOW_MS : STEH_FAST_WINDOW_MS;
  const tailSlackMs = isPaced
    ? STEH_PACED_TAIL_SLACK_MS
    : STEH_FAST_TAIL_SLACK_MS;
  const maxWaitSec = Math.max(idle ?? 0, maxIdle ?? 0, maxWakeup ?? 0);
  const rawGapMs =
    maxWaitSec > 0
      ? Math.max(windowMs * 2, Math.round(maxWaitSec * 1_500))
      : Math.max(windowMs * 2, 600_000);
  const maxGapMs = Math.min(
    STEH_MAX_GAP_CEILING_MS,
    Math.max(STEH_MIN_GAP_MS, rawGapMs)
  );
  return { windowMs, tailSlackMs, maxGapMs };
}

function resolveStehPricingWeights(input: StehTelemetryInput): StehPricingWeightsView {
  if (input.persistedSteh?.weights !== undefined) {
    return input.persistedSteh.weights;
  }
  const model =
    input.modelCalls.find(
      (call) => call.scope !== "subagent" && call.model !== undefined
    )?.model ??
    input.traceSummaries?.find((trace) => trace.model.length > 0)?.model;
  if (model !== undefined) {
    const normalized = model.trim().toLowerCase();
    const matched = STEH_MODEL_PRICING_PROFILES.find((entry) =>
      entry.prefixes.some((prefix) => normalized.startsWith(prefix))
    );
    if (matched !== undefined) {
      return matched.weights;
    }
  }
  return STEH_DEFAULT_PRICING_WEIGHTS;
}

function batchActionUnits(batch: LiveToolBatch): number {
  if (batch.actionSummary !== undefined) {
    return batch.actionSummary.units;
  }
  return batch.toolNames.filter((name) => STEH_ACTION_TOOLS.has(name)).length;
}

function computeEquivalentTokens(
  usage: {
    readonly inputTokens: number;
    readonly outputTokens?: number;
    readonly cacheReadTokens?: number;
    readonly cacheMissTokens?: number;
  },
  weights: StehPricingWeightsView
): number {
  const hit = usage.cacheReadTokens ?? 0;
  const miss = usage.cacheMissTokens ?? Math.max(0, usage.inputTokens - hit);
  const out = usage.outputTokens ?? 0;
  return weights.hit * hit + weights.miss * miss + weights.out * out;
}

function iqmValues(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  if (sorted.length < 4) {
    return sorted.reduce((sum, item) => sum + item, 0) / sorted.length;
  }
  const q1 = Math.floor(sorted.length * 0.25);
  const q3 = Math.ceil(sorted.length * 0.75);
  const middle = sorted.slice(q1, q3);
  return middle.reduce((sum, item) => sum + item, 0) / middle.length;
}

/**
 * Pace-agnostic online-weighted IQM aggregation (STEH v2.1).
 *
 * Active (`actionsPerHour > 0`) and non-action (`calls > 0, actions = 0`)
 * windows are each spike-trimmed via IQM, then weighted by their share of all
 * online windows (`active + nonAction + quiet`). Paused, offline, and beyond-gap
 * intervals are excluded upstream and never enter `quietWindows`.
 */
function onlineWeightedSteh<
  W extends {
    readonly actionsPerHour: number;
    readonly eTokPerHour: number;
    readonly quietBefore?: number;
  },
>(
  windows: readonly W[],
  hasActionTelemetry: boolean,
  extraQuietWindows = 0
): {
  readonly ratePerHour: number | undefined;
  readonly activeCount: number;
  readonly nonActionCount: number;
  readonly quietCount: number;
} {
  const inlineQuiet = windows.reduce((sum, w) => sum + (w.quietBefore ?? 0), 0);
  const quietCount = inlineQuiet + Math.max(0, extraQuietWindows);
  if (windows.length === 0) {
    return { ratePerHour: undefined, activeCount: 0, nonActionCount: 0, quietCount };
  }
  const totalOnline = windows.length + quietCount;
  if (!hasActionTelemetry) {
    const rate = iqmValues(windows.map((w) => w.eTokPerHour));
    return {
      ratePerHour: (windows.length * rate) / totalOnline,
      activeCount: windows.length,
      nonActionCount: 0,
      quietCount,
    };
  }
  const active = windows.filter((w) => w.actionsPerHour > 0);
  const nonAction = windows.filter((w) => w.actionsPerHour <= 0);
  const activeContribution =
    active.length > 0
      ? active.length * iqmValues(active.map((w) => w.eTokPerHour))
      : 0;
  const nonActionContribution =
    nonAction.length > 0
      ? nonAction.length * iqmValues(nonAction.map((w) => w.eTokPerHour))
      : 0;
  return {
    ratePerHour: (activeContribution + nonActionContribution) / totalOnline,
    activeCount: active.length,
    nonActionCount: nonAction.length,
    quietCount,
  };
}

/**
 * Derived v2.1 readouts shared by both the persisted-tail and pure-live paths:
 * active-IQM STEA, non-action overhead rate, call/run cadence IQMs, and mean run length.
 */
function stehDerivedMetrics(
  windows: readonly StehWindow[],
  hasActionTelemetry: boolean
): Pick<
  StehSummary,
  | "steaKiloETokPerAction"
  | "nonActionMegaETokPerHour"
  | "callsPerHourIqm"
  | "runsPerHourIqm"
  | "avgRunLength"
> {
  const activePool = hasActionTelemetry
    ? windows.filter((w) => w.actionsPerHour > 0)
    : windows;
  const nonActionPool = hasActionTelemetry
    ? windows.filter((w) => w.actionsPerHour <= 0)
    : [];
  const steaPool = activePool.filter(
    (w): w is StehWindow & { readonly eTokPerAction: number } =>
      w.eTokPerAction !== undefined
  );
  const steaRate =
    steaPool.length === 0
      ? undefined
      : iqmValues(steaPool.map((w) => w.eTokPerAction));
  const nonActionRate =
    nonActionPool.length === 0
      ? undefined
      : iqmValues(nonActionPool.map((w) => w.eTokPerHour));
  const callsPool = activePool.filter(
    (w): w is StehWindow & { readonly callsPerHour: number } =>
      w.callsPerHour !== undefined
  );
  const runsPool = activePool.filter(
    (w): w is StehWindow & { readonly runsPerHour: number } =>
      w.runsPerHour !== undefined
  );
  const callsPerHourIqm =
    callsPool.length === 0
      ? undefined
      : Math.round(iqmValues(callsPool.map((w) => w.callsPerHour)));
  const runsPerHourIqm =
    runsPool.length === 0
      ? undefined
      : Math.round(iqmValues(runsPool.map((w) => w.runsPerHour)));
  return {
    ...(steaRate === undefined
      ? {}
      : { steaKiloETokPerAction: Number((steaRate / 1_000).toFixed(2)) }),
    ...(nonActionRate === undefined
      ? {}
      : {
          nonActionMegaETokPerHour: Number(
            (nonActionRate / 1_000_000).toFixed(2)
          ),
        }),
    ...(callsPerHourIqm === undefined ? {} : { callsPerHourIqm }),
    ...(runsPerHourIqm === undefined ? {} : { runsPerHourIqm }),
    ...(callsPerHourIqm === undefined ||
    runsPerHourIqm === undefined ||
    runsPerHourIqm <= 0
      ? {}
      : { avgRunLength: Number((callsPerHourIqm / runsPerHourIqm).toFixed(1)) }),
  };
}

function cacheHitRateFromRaw(raw?: StehRawTokensView): number | undefined {
  if (raw === undefined) return undefined;
  const totalInput = raw.cacheHit + raw.cacheMiss;
  return totalInput > 0 ? raw.cacheHit / totalInput : undefined;
}

/**
 * Pure client-side real-time STEH v2.1 projection (instantaneous window estimate
 * + cumulative online-weighted IQM STEH curve). Runs strictly on already-delivered SSE
 * frames and persisted telemetry without touching the runtime or disk.
 */
export function stehSummary(input: StehTelemetryInput): StehSummary {
  const weights = resolveStehPricingWeights(input);
  const pacing = resolveClientStehPacing(input.persistedSteh, input.driverPacing);
  const excluded = [
    ...(input.pausedIntervals ?? []),
    ...(input.offlineIntervals ?? []),
  ];
  const isExcluded = (at: number): boolean =>
    excluded.some(
      (iv) =>
        at >= iv.from && (iv.to === undefined || iv.to === null || at <= iv.to)
    );

  interface NormalizedCall {
    readonly at: number;
    readonly eTok: number;
    readonly trusted: boolean;
    readonly operationId?: string;
    readonly runId?: string;
    readonly cacheReadTokens?: number;
    readonly cacheMissTokens?: number;
    readonly inputTokens?: number;
  }

  const REPLAY_BURST_SPAN_MS = 250;
  const REPLAY_BURST_MIN_COUNT = 3;

  const dropInitialUntrustedBurst = <T extends { readonly at: number }>(
    items: readonly T[],
    isTrusted: (item: T) => boolean,
    sharedBurstOrigin?: number
  ): {
    readonly retained: readonly T[];
    readonly burstDetected: boolean;
    readonly originAt: number;
  } => {
    const untrusted = items.filter((item) => !isTrusted(item));
    const originAt =
      untrusted.length > 0
        ? Math.min(...untrusted.map((item) => item.at))
        : Number.POSITIVE_INFINITY;
    const effectiveOrigin = Math.min(
      originAt,
      sharedBurstOrigin ?? Number.POSITIVE_INFINITY
    );
    const burstDetected =
      untrusted.filter((item) => item.at - originAt <= REPLAY_BURST_SPAN_MS)
        .length >= REPLAY_BURST_MIN_COUNT ||
      (sharedBurstOrigin !== undefined &&
        Number.isFinite(sharedBurstOrigin) &&
        untrusted.some(
          (item) =>
            Math.abs(item.at - sharedBurstOrigin) <= REPLAY_BURST_SPAN_MS
        ));
    return {
      retained: burstDetected
        ? items.filter(
            (item) =>
              isTrusted(item) ||
              item.at - effectiveOrigin > REPLAY_BURST_SPAN_MS
          )
        : items,
      burstDetected,
      originAt,
    };
  };

  const traceByCallId = new Map(
    (input.traceSummaries ?? []).map((trace) => [trace.callId, trace])
  );
  const matchedTraceIds = new Set<string>();
  let hydratedFromTrace = false;
  let hydratedBurstOrigin = Number.POSITIVE_INFINITY;

  const rawLive: NormalizedCall[] = input.modelCalls.flatMap((call) => {
    if (
      call.scope === "subagent" ||
      call.inputTokens === undefined ||
      call.inputTokens <= 0
    ) {
      return [];
    }
    const matched =
      call.operationId === undefined
        ? undefined
        : traceByCallId.get(call.operationId);
    if (matched !== undefined && call.operationId !== undefined) {
      matchedTraceIds.add(call.operationId);
      if (call.serverTimestamp !== true) {
        hydratedFromTrace = true;
        hydratedBurstOrigin = Math.min(hydratedBurstOrigin, call.at);
      }
    }
    const resolvedAt =
      call.serverTimestamp === true
        ? call.at
        : (matched?.atMs ?? call.at);
    const trusted = call.serverTimestamp === true || matched !== undefined;
    if (isExcluded(resolvedAt)) {
      return [];
    }
    return [
      {
        at: resolvedAt,
        eTok: computeEquivalentTokens(
          {
            inputTokens: call.inputTokens,
            ...(call.outputTokens === undefined
              ? {}
              : { outputTokens: call.outputTokens }),
            ...(call.cacheReadTokens === undefined
              ? {}
              : { cacheReadTokens: call.cacheReadTokens }),
            ...(call.cacheMissTokens === undefined
              ? {}
              : { cacheMissTokens: call.cacheMissTokens }),
          },
          weights
        ),
        trusted,
        inputTokens: call.inputTokens,
        ...(call.cacheReadTokens === undefined
          ? {}
          : { cacheReadTokens: call.cacheReadTokens }),
        ...(call.cacheMissTokens === undefined
          ? {}
          : { cacheMissTokens: call.cacheMissTokens }),
        ...(call.operationId === undefined
          ? {}
          : { operationId: call.operationId }),
        ...(call.runId === undefined ? {} : { runId: call.runId }),
      },
    ];
  });

  // Guard against un-timestamped SSE `since=0` replay bursts (where many historical
  // ring-buffer frames receive the browser's single connect millisecond): sequential
  // LLM calls cannot physically complete within 250ms of one another.
  const callBurst = dropInitialUntrustedBurst(rawLive, (c) => c.trusted);
  const liveValid = callBurst.retained;
  const sharedReplayOrigin = callBurst.burstDetected
    ? Math.min(callBurst.originAt, hydratedBurstOrigin)
    : hydratedBurstOrigin;

  const rawBatches = (input.toolBatches ?? []).filter(
    (batch) =>
      batch.phase === "after" &&
      batch.scope !== "subagent" &&
      !isExcluded(batch.at)
  );
  const batchBurst = dropInitialUntrustedBurst(
    rawBatches,
    (b) => b.serverTimestamp === true,
    sharedReplayOrigin
  );
  const liveBatches = batchBurst.retained;

  const buildStehRows = (
    allWindows: readonly StehWindow[],
    actionAware: boolean,
    unattributedQuiet = 0
  ): ChartRow[] => {
    const indices =
      allWindows.length <= MAX_STEH_CHART_ROWS
        ? allWindows.map((_, idx) => idx)
        : Array.from({ length: MAX_STEH_CHART_ROWS }, (_, slot) =>
            Math.round(
              (slot * (allWindows.length - 1)) / (MAX_STEH_CHART_ROWS - 1)
            )
          );
    return indices.map((sourceIdx) => {
      const win = allWindows[sourceIdx]!;
      const isLast = sourceIdx === allWindows.length - 1;
      const prefix = onlineWeightedSteh(
        allWindows.slice(0, sourceIdx + 1),
        actionAware,
        isLast ? unattributedQuiet : 0
      );
      return {
        id: `steh-${sourceIdx + 1}`,
        label: shortTime(win.endAt),
        value: Number((win.eTokPerHour / 1_000_000).toFixed(2)),
        ...(prefix.ratePerHour === undefined
          ? {}
          : { secondary: Number((prefix.ratePerHour / 1_000_000).toFixed(2)) }),
      };
    });
  };

  const persisted = input.persistedSteh;
  if (
    persisted !== undefined &&
    persisted.firstAtMs !== undefined &&
    persisted.latestSegmentStartAt !== undefined &&
    persisted.tailWindowStartAt !== undefined
  ) {
    const tailWindowStartAt = persisted.tailWindowStartAt;
    const persistedCallOps = new Set(
      persisted.tailCalls.flatMap((c) =>
        c.operationId === undefined ? [] : [c.operationId]
      )
    );
    const maxPersistedCallAt =
      persisted.tailCalls.length > 0
        ? Math.max(...persisted.tailCalls.map((c) => c.at))
        : tailWindowStartAt;
    const validPersistedTailCalls = persisted.tailCalls
      .filter((c) => !isExcluded(c.at))
      .map((c) => ({
        at: c.at,
        eTok: c.eTok,
        fromPersisted: true as const,
        ...(c.runId === undefined ? {} : { runId: c.runId }),
      }));
    const newLiveCalls = liveValid.flatMap((call) => {
      const opId = call.operationId;
      const isNew =
        opId !== undefined
          ? !persistedCallOps.has(opId) && call.at >= tailWindowStartAt
          : call.at > maxPersistedCallAt;
      return isNew
        ? [
            {
              at: call.at,
              eTok: call.eTok,
              fromPersisted: false as const,
              ...(call.runId === undefined ? {} : { runId: call.runId }),
            },
          ]
        : [];
    });

    const persistedActionOps = new Set(
      persisted.tailActions.flatMap((a) =>
        a.operationId === undefined ? [] : [a.operationId]
      )
    );
    const maxPersistedActionAt =
      persisted.tailActions.length > 0
        ? Math.max(...persisted.tailActions.map((a) => a.at))
        : tailWindowStartAt - 1;
    const tailActionTimestamps = [
      ...persisted.tailActions.flatMap((a) =>
        isExcluded(a.at) || a.count <= 0
          ? []
          : Array.from({ length: a.count }, () => a.at)
      ),
      ...liveBatches.flatMap((batch) => {
        const isNew =
          batch.operationId !== undefined
            ? !persistedActionOps.has(batch.operationId) &&
              batch.at >= tailWindowStartAt
            : batch.at > maxPersistedActionAt;
        if (!isNew) return [];
        const units = batchActionUnits(batch);
        return units > 0 ? Array.from({ length: units }, () => batch.at) : [];
      }),
    ].sort((a, b) => a - b);

    const mergedTail = [...validPersistedTailCalls, ...newLiveCalls].sort(
      (a, b) => a.at - b.at
    );
    const tailSegments: Array<typeof mergedTail> = [];
    for (const call of mergedTail) {
      const current = tailSegments.at(-1);
      const prev = current?.at(-1);
      const crossedExcluded =
        prev !== undefined &&
        excluded.some((iv) => iv.from > prev.at && iv.from < call.at);
      if (
        current === undefined ||
        prev === undefined ||
        call.at - prev.at > pacing.maxGapMs ||
        crossedExcluded
      ) {
        tailSegments.push([call]);
      } else {
        current.push(call);
      }
    }

    const tailWindows: StehWindow[] = [];

    tailSegments.forEach((segment, segIdx) => {
      const continuesPersisted =
        segIdx === 0 && segment[0]!.fromPersisted;
      const startAt = continuesPersisted ? tailWindowStartAt : segment[0]!.at;
      const endAt = segment.at(-1)!.at;
      const segmentRunStarts = segment.map((call, index) => {
        if (call.runId === undefined) return false;
        if (index === 0) {
          return !(
            continuesPersisted &&
            persisted.sealedWindows.length > 0 &&
            call.at >= tailWindowStartAt
          );
        }
        return call.runId !== segment[index - 1]?.runId;
      });
      let pendingQuiet = 0;
      for (
        let t = startAt;
        t + pacing.windowMs <= endAt + pacing.tailSlackMs;
        t += pacing.windowMs
      ) {
        const sliceStartIdx = segment.findIndex((c) => c.at >= t);
        const slice = segment.filter(
          (c) => c.at >= t && c.at < t + pacing.windowMs
        );
        if (slice.length === 0) {
          pendingQuiet += 1;
          continue;
        }
        const spanMs = Math.min(
          pacing.windowMs,
          Math.max(pacing.windowMs - pacing.tailSlackMs, endAt - t)
        );
        const hourScale = 3_600_000 / spanMs;
        const eTokSum = slice.reduce((sum, item) => sum + item.eTok, 0);
        const actionCount = tailActionTimestamps.filter(
          (at) => at >= t && at < t + pacing.windowMs
        ).length;
        const hasRunIds = slice.some((item) => item.runId !== undefined);
        const runStarts = segmentRunStarts
          .slice(sliceStartIdx, sliceStartIdx + slice.length)
          .filter(Boolean).length;
        tailWindows.push({
          endAt: Math.min(endAt, t + pacing.windowMs - 1),
          actionsPerHour: actionCount * hourScale,
          eTokPerHour: eTokSum * hourScale,
          eTokPerCall: eTokSum / slice.length,
          callsPerHour: slice.length * hourScale,
          ...(hasRunIds ? { runsPerHour: runStarts * hourScale } : {}),
          ...(actionCount > 0 ? { eTokPerAction: eTokSum / actionCount } : {}),
          ...(pendingQuiet > 0 ? { quietBefore: pendingQuiet } : {}),
        });
        pendingQuiet = 0;
      }
    });

    const allWindows = [...persisted.sealedWindows, ...tailWindows];
    if (allWindows.length === 0 && tailSegments.length === 0) {
      return {
        available: false,
        confidence: "provisional",
        activeWindows: 0,
        nonActionWindows: 0,
        quietWindows: persisted.quietWindows ?? 0,
        standbyWindows: persisted.quietWindows ?? 0,
        windowMs: pacing.windowMs,
        rows: [],
      };
    }

    const latestTailSeg = tailSegments.at(-1);
    const instantaneousRate =
      latestTailSeg === undefined
        ? undefined
        : (() => {
            const segOrigin =
              tailSegments.length === 1 && latestTailSeg[0]!.fromPersisted
                ? persisted.latestSegmentStartAt
                : latestTailSeg[0]!.at;
            const latestAt = latestTailSeg.at(-1)!.at;
            const trailingStart = Math.max(segOrigin, latestAt - pacing.windowMs);
            const trailingCalls = latestTailSeg.filter(
              (c) => c.at >= trailingStart
            );
            const trailingSpanMs = Math.max(
              STEH_INSTANT_MIN_SPAN_MS,
              Math.min(pacing.windowMs, latestAt - segOrigin)
            );
            return (
              trailingCalls.reduce((sum, c) => sum + c.eTok, 0) *
              (3_600_000 / trailingSpanMs)
            );
          })();

    const inlinePersistedQuiet = persisted.sealedWindows.reduce(
      (sum, w) => sum + (w.quietBefore ?? 0),
      0
    );
    const unattributedQuiet = Math.max(
      0,
      (persisted.quietWindows ?? 0) - inlinePersistedQuiet
    );
    const overall = onlineWeightedSteh(allWindows, true, unattributedQuiet);
    const activePool = allWindows.filter((w) => w.actionsPerHour > 0);
    const quietWindows = overall.quietCount;
    const cacheHitRate = cacheHitRateFromRaw(persisted.rawTokens);
    return {
      available: true,
      ...(instantaneousRate === undefined
        ? {}
        : {
            instantaneousMegaETokPerHour: Number(
              (instantaneousRate / 1_000_000).toFixed(2)
            ),
          }),
      ...(overall.ratePerHour === undefined
        ? {}
        : {
            averageMegaETokPerHour: Number(
              (overall.ratePerHour / 1_000_000).toFixed(2)
            ),
          }),
      confidence:
        overall.activeCount >= STEH_STANDARD_MIN_ACTIVE_WINDOWS
          ? "standard"
          : "provisional",
      activeWindows: overall.activeCount,
      nonActionWindows: overall.nonActionCount,
      quietWindows,
      standbyWindows: overall.nonActionCount + quietWindows,
      windowMs: pacing.windowMs,
      ...(persisted.onlineMs === undefined ? {} : { onlineMs: persisted.onlineMs }),
      ...(activePool.length === 0
        ? {}
        : {
            eTokPerCallIqm: Math.round(
              iqmValues(activePool.map((w) => w.eTokPerCall))
            ),
          }),
      ...stehDerivedMetrics(allWindows, true),
      ...(cacheHitRate === undefined ? {} : { cacheHitRate }),
      weights,
      ...(persisted.breakdown === undefined
        ? {}
        : { breakdown: persisted.breakdown }),
      ...(persisted.rawTokens === undefined
        ? {}
        : { rawTokens: persisted.rawTokens }),
      ...(persisted.actionQuality === undefined
        ? {}
        : { actionQuality: persisted.actionQuality }),
      ...(persisted.subagent === undefined
        ? {}
        : { subagent: persisted.subagent }),
      ...(persisted.epochBalance === undefined
        ? {}
        : { epochBalance: persisted.epochBalance }),
      rows: buildStehRows(allWindows, true, unattributedQuiet),
    };
  }

  const minLiveAt =
    liveValid.length > 0
      ? Math.min(...liveValid.map((c) => c.at))
      : Number.POSITIVE_INFINITY;

  const backfilled: NormalizedCall[] = (input.traceSummaries ?? []).flatMap(
    (trace) => {
      const usage = trace.usage;
      if (
        usage === undefined ||
        usage.inputTokens <= 0 ||
        matchedTraceIds.has(trace.callId) ||
        trace.atMs >= minLiveAt - 1_000 ||
        isExcluded(trace.atMs)
      ) {
        return [];
      }
      return [
        {
          at: trace.atMs,
          eTok: computeEquivalentTokens(usage, weights),
          trusted: true,
          inputTokens: usage.inputTokens,
          ...(usage.cacheReadTokens === undefined
            ? {}
            : { cacheReadTokens: usage.cacheReadTokens }),
          ...(usage.cacheMissTokens === undefined
            ? {}
            : { cacheMissTokens: usage.cacheMissTokens }),
          ...(trace.runId === undefined ? {} : { runId: trace.runId }),
        },
      ];
    }
  );

  const calls = [...backfilled, ...liveValid].sort((a, b) => a.at - b.at);
  if (calls.length === 0) {
    return {
      available: false,
      confidence: "provisional",
      activeWindows: 0,
      nonActionWindows: 0,
      quietWindows: 0,
      standbyWindows: 0,
      windowMs: pacing.windowMs,
      rows: [],
    };
  }

  const minBatchAt =
    liveBatches.length > 0
      ? Math.min(...liveBatches.map((b) => b.at))
      : Number.POSITIVE_INFINITY;
  const actionTimestamps: number[] = [
    ...liveBatches.flatMap((batch) => {
      const units = batchActionUnits(batch);
      return units > 0 ? Array.from({ length: units }, () => batch.at) : [];
    }),
    ...(input.executions ?? []).flatMap((exec) =>
      exec.startedAt !== undefined &&
      exec.startedAt < minBatchAt - 1_000 &&
      !isExcluded(exec.startedAt)
        ? [exec.startedAt]
        : []
    ),
  ].sort((a, b) => a - b);
  const needsHistoricalExecutions =
    backfilled.length > 0 || hydratedFromTrace || batchBurst.burstDetected;
  const hasActionTelemetry =
    (input.toolBatches !== undefined || input.executions !== undefined) &&
    (!needsHistoricalExecutions || input.executions !== undefined);

  const segments: NormalizedCall[][] = [];
  for (const call of calls) {
    const current = segments.at(-1);
    const prev = current?.at(-1);
    const crossedExcluded =
      prev !== undefined &&
      excluded.some((iv) => iv.from > prev.at && iv.from < call.at);
    if (
      current === undefined ||
      prev === undefined ||
      call.at - prev.at > pacing.maxGapMs ||
      crossedExcluded
    ) {
      segments.push([call]);
    } else {
      current.push(call);
    }
  }

  const windows: StehWindow[] = [];
  let onlineMs = 0;

  for (const segment of segments) {
    const startAt = segment[0]!.at;
    const endAt = segment.at(-1)!.at;
    onlineMs += Math.max(0, endAt - startAt);
    const segmentRunStarts = segment.map(
      (call, index) =>
        call.runId !== undefined && call.runId !== segment[index - 1]?.runId
    );
    let pendingQuiet = 0;
    for (
      let t = startAt;
      t + pacing.windowMs <= endAt + pacing.tailSlackMs;
      t += pacing.windowMs
    ) {
      const sliceStartIdx = segment.findIndex((c) => c.at >= t);
      const slice = segment.filter(
        (c) => c.at >= t && c.at < t + pacing.windowMs
      );
      if (slice.length === 0) {
        pendingQuiet += 1;
        continue;
      }
      const spanMs = Math.min(
        pacing.windowMs,
        Math.max(pacing.windowMs - pacing.tailSlackMs, endAt - t)
      );
      const hourScale = 3_600_000 / spanMs;
      const eTokSum = slice.reduce((sum, item) => sum + item.eTok, 0);
      const actionCount = actionTimestamps.filter(
        (at) => at >= t && at < t + pacing.windowMs
      ).length;
      const hasRunIds = slice.some((item) => item.runId !== undefined);
      const runStarts = segmentRunStarts
        .slice(sliceStartIdx, sliceStartIdx + slice.length)
        .filter(Boolean).length;
      windows.push({
        endAt: Math.min(endAt, t + pacing.windowMs - 1),
        actionsPerHour: actionCount * hourScale,
        eTokPerHour: eTokSum * hourScale,
        eTokPerCall: eTokSum / slice.length,
        callsPerHour: slice.length * hourScale,
        ...(hasRunIds ? { runsPerHour: runStarts * hourScale } : {}),
        ...(actionCount > 0 ? { eTokPerAction: eTokSum / actionCount } : {}),
        ...(pendingQuiet > 0 ? { quietBefore: pendingQuiet } : {}),
      });
      pendingQuiet = 0;
    }
  }

  const rows = buildStehRows(windows, hasActionTelemetry);

  const latestSeg = segments.at(-1)!;
  const latestAt = latestSeg.at(-1)!.at;
  const trailingStart = Math.max(latestSeg[0]!.at, latestAt - pacing.windowMs);
  const trailingCalls = latestSeg.filter((c) => c.at >= trailingStart);
  const trailingSpanMs = Math.max(
    STEH_INSTANT_MIN_SPAN_MS,
    Math.min(pacing.windowMs, latestAt - latestSeg[0]!.at)
  );
  const instantaneousRate =
    trailingCalls.reduce((sum, c) => sum + c.eTok, 0) *
    (3_600_000 / trailingSpanMs);

  const overall = onlineWeightedSteh(windows, hasActionTelemetry);
  const activePool = hasActionTelemetry
    ? windows.filter((w) => w.actionsPerHour > 0)
    : windows;

  const liveCacheKnown = calls.some(
    (c) => c.cacheReadTokens !== undefined || c.cacheMissTokens !== undefined
  );
  let liveHit = 0;
  let liveInput = 0;
  if (liveCacheKnown) {
    for (const c of calls) {
      if (c.inputTokens !== undefined && c.inputTokens > 0) {
        liveHit += c.cacheReadTokens ?? 0;
        liveInput += c.inputTokens;
      }
    }
  }

  return {
    available: true,
    instantaneousMegaETokPerHour: Number(
      (instantaneousRate / 1_000_000).toFixed(2)
    ),
    ...(overall.ratePerHour === undefined
      ? {}
      : {
          averageMegaETokPerHour: Number(
            (overall.ratePerHour / 1_000_000).toFixed(2)
          ),
        }),
    confidence:
      overall.activeCount >= STEH_STANDARD_MIN_ACTIVE_WINDOWS
        ? "standard"
        : "provisional",
    activeWindows: overall.activeCount,
    nonActionWindows: overall.nonActionCount,
    quietWindows: overall.quietCount,
    standbyWindows: overall.nonActionCount + overall.quietCount,
    windowMs: pacing.windowMs,
    onlineMs,
    ...(activePool.length === 0
      ? {}
      : {
          eTokPerCallIqm: Math.round(
            iqmValues(activePool.map((w) => w.eTokPerCall))
          ),
        }),
    ...stehDerivedMetrics(windows, hasActionTelemetry),
    ...(liveCacheKnown && liveInput > 0
      ? { cacheHitRate: liveHit / liveInput }
      : {}),
    weights,
    rows,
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
      text: tr(`Run ${run.id} 开始`, `Run ${run.id} started`),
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
      text: tr(
        `执行 ${execution.executionId} ${execution.status ?? "更新"}`,
        `Execution ${execution.executionId} ${execution.status ?? "updated"}`
      ),
      source: "execution",
    });
  }
  for (const ingest of model.worldIngests) {
    items.push({
      key: `world-${ingest.id}`,
      at: ingest.at,
      kind: "world",
      text:
        tr(
          `世界观察 accepted ${ingest.accepted ?? "?"}`,
          `World observation accepted ${ingest.accepted ?? "?"}`
        ) +
        (ingest.rejected === undefined ? "" : ` · rejected ${ingest.rejected}`),
      source: "world",
    });
  }
  model.eventDecisions.forEach((decision, index) => {
    items.push({
      key: `decision-${index}-${decision.at}`,
      at: decision.at,
      kind: "event",
      text: tr(
        `事件决定 ${decision.handling} · ${decision.eventCount} 个事件`,
        `Event decision ${decision.handling} · ${decision.eventCount} event(s)`
      ),
      source: "event",
    });
  });
  model.skillEvents.forEach((skill, index) => {
    items.push({
      key: `skill-${index}`,
      at: skill.recordedAt ?? 0,
      kind: "skill",
      text: tr(
        `技能 ${skill.operation ?? "更新"} · ${skill.status ?? ""}`,
        `Skill ${skill.operation ?? "updated"} · ${skill.status ?? ""}`
      ).trim(),
      source: "skill",
    });
  });
  for (const heartbeat of model.heartbeats) {
    items.push({
      key: `heartbeat-${heartbeat.id}`,
      at: heartbeat.at,
      kind: "driver",
      text: tr(
        `Driver 唤醒${heartbeat.reason === undefined ? "" : ` · ${heartbeat.reason}`}`,
        `Driver wake${heartbeat.reason === undefined ? "" : ` · ${heartbeat.reason}`}`
      ),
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
  readonly toolCallId?: string;
  readonly capability?: string;
  readonly status?: string;
  readonly summary?: string;
  readonly type?: string;
  readonly startedAt?: number;
  readonly updatedAt?: number;
  readonly occurredAt?: number;
  readonly stage?: string;
  readonly fraction?: number;
  readonly resultRefs?: readonly string[];
  readonly journalPhase?: string;
  readonly lastKnown?: unknown;
  readonly lastIssue?: { readonly code: string; readonly message: string };
  readonly progressHistory?: unknown;
  readonly source: "rest" | "live" | "both";
}

export function mergeExecutions(
  rest: readonly ExecutionView[],
  live: Readonly<Record<string, LiveExecution>>
): readonly ExecutionSummary[] {
  const merged = new Map<string, ExecutionSummary>();
  for (const execution of rest) {
    const journal = execution.journal;
    const capability = execution.ref.capability ?? journal?.capability;
    merged.set(execution.ref.externalExecutionId, {
      executionId: execution.ref.externalExecutionId,
      ...(execution.ref.runId === undefined ? {} : { runId: execution.ref.runId }),
      ...(execution.ref.toolCallId === undefined
        ? {}
        : { toolCallId: execution.ref.toolCallId }),
      ...(capability === undefined ? {} : { capability }),
      ...(execution.ref.status === undefined ? {} : { status: execution.ref.status }),
      ...(execution.ref.startedAt === undefined
        ? {}
        : { startedAt: execution.ref.startedAt }),
      ...(execution.ref.updatedAt === undefined
        ? {}
        : { updatedAt: execution.ref.updatedAt }),
      ...(journal?.phase === undefined ? {} : { journalPhase: journal.phase }),
      ...(journal?.lastKnown === undefined ? {} : { lastKnown: journal.lastKnown }),
      ...(journal?.lastIssue === undefined ? {} : { lastIssue: journal.lastIssue }),
      ...(journal?.progressHistory === undefined
        ? {}
        : { progressHistory: journal.progressHistory }),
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
      ...(execution.resultRefs === undefined
        ? {}
        : { resultRefs: execution.resultRefs }),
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
  created: { get label() { return tr("已创建", "Created"); }, tone: "neutral" },
  starting: { get label() { return tr("启动中", "Starting"); }, tone: "info" },
  running: { get label() { return tr("运行中", "Running"); }, tone: "positive" },
  paused: { get label() { return tr("已暂停", "Paused"); }, tone: "warning" },
  degraded: { get label() { return tr("连接异常", "Degraded"); }, tone: "warning" },
  stopping: { get label() { return tr("停止中", "Stopping"); }, tone: "info" },
  stopped: { get label() { return tr("已停止", "Stopped"); }, tone: "neutral" },
  failed: { get label() { return tr("失败", "Failed"); }, tone: "critical" },
  recovering: { get label() { return tr("恢复中", "Recovering"); }, tone: "info" },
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
        label: tr("暂停", "Paused"),
        note: tr(
          "暂停期间世界可能变化；恢复时以事实 signal 告知 Agent。",
          "The world may change while paused; factual signals inform the Agent upon resume."
        ),
      })),
      ...state.offlineIntervals.map((interval) => ({
        kind: "offline" as const,
        from: interval.from,
        ...(interval.to === undefined ? {} : { to: interval.to }),
        label: tr("离线 · 未知", "Offline · Unknown"),
        note: tr(
          "离线期间 Agent 未观察；变化未知。",
          "The Agent was not observing while offline; changes are unknown."
        ),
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

export interface ToolCallExecutionRecord {
  readonly id: string;
  readonly name: string;
  readonly arguments?: unknown;
  readonly resultContent?: string;
  readonly resultAt?: number;
  readonly execution?: ExecutionSummary;
  readonly status:
    | "completed"
    | "returned"
    | "failed"
    | "running"
    | "cancelled"
    | "pending"
    | "unknown";
  readonly source: "transcript" | "live";
}

function inferToolStatus(
  execution: ExecutionSummary | undefined,
  resultContent: string | undefined
): ToolCallExecutionRecord["status"] {
  const execStatus = execution?.status;
  if (
    execStatus === "completed" ||
    execStatus === "failed" ||
    execStatus === "running" ||
    execStatus === "cancelled"
  ) {
    return execStatus;
  }
  if (execStatus === "queued" || execStatus === "pending") {
    return "pending";
  }
  if (resultContent !== undefined) {
    const parsed = parseJsonObject(resultContent);
    if (parsed !== undefined) {
      if (
        parsed["ok"] === false ||
        parsed["status"] === "error" ||
        parsed["status"] === "failed" ||
        (typeof parsed["error"] === "string" && parsed["error"].length > 0)
      ) {
        return "failed";
      }
      if (
        parsed["ok"] === true ||
        parsed["status"] === "ok" ||
        parsed["status"] === "completed"
      ) {
        return "completed";
      }
    }
    return "returned";
  }
  return "unknown";
}

/**
 * Pairs assistant tool calls with matching `role: "tool"` transcript outputs
 * and persisted/live executions by `toolCallId`.
 */
export function transcriptToolExecutions(
  detail: RunDetailView | undefined,
  executions: readonly ExecutionSummary[],
  liveCalls: readonly { readonly id: string; readonly name: string }[] = []
): readonly ToolCallExecutionRecord[] {
  const execByToolCall = new Map<string, ExecutionSummary>();
  for (const execution of executions) {
    if (execution.toolCallId !== undefined && !execByToolCall.has(execution.toolCallId)) {
      execByToolCall.set(execution.toolCallId, execution);
    }
  }
  const resultsByToolCall = new Map<
    string,
    { readonly content?: string; readonly at: number }
  >();
  if (detail !== undefined) {
    for (const entry of detail.transcript) {
      if (entry.message.role === "tool" && entry.message.toolCallId !== undefined) {
        resultsByToolCall.set(entry.message.toolCallId, {
          ...(entry.message.content === undefined
            ? {}
            : { content: entry.message.content }),
          at: entry.appendedAt,
        });
      }
    }
  }

  const records: ToolCallExecutionRecord[] = [];
  const seenIds = new Set<string>();
  if (detail !== undefined) {
    for (const entry of detail.transcript) {
      if (entry.message.role !== "assistant") continue;
      for (const call of entry.message.toolCalls ?? []) {
        seenIds.add(call.id);
        const result = resultsByToolCall.get(call.id);
        const execution = execByToolCall.get(call.id);
        records.push({
          id: call.id,
          name: call.name,
          ...(call.arguments === undefined ? {} : { arguments: call.arguments }),
          ...(result?.content === undefined ? {} : { resultContent: result.content }),
          ...(result === undefined ? {} : { resultAt: result.at }),
          ...(execution === undefined ? {} : { execution }),
          status: inferToolStatus(execution, result?.content),
          source: "transcript",
        });
      }
    }
    // Preserve orphan tool results when the originating assistant entry was
    // outside the transcript window.
    for (const entry of detail.transcript) {
      if (
        entry.message.role === "tool" &&
        entry.message.toolCallId !== undefined &&
        !seenIds.has(entry.message.toolCallId)
      ) {
        const id = entry.message.toolCallId;
        seenIds.add(id);
        const execution = execByToolCall.get(id);
        records.push({
          id,
          name: execution?.capability ?? "tool",
          ...(entry.message.content === undefined
            ? {}
            : { resultContent: entry.message.content }),
          resultAt: entry.appendedAt,
          ...(execution === undefined ? {} : { execution }),
          status: inferToolStatus(execution, entry.message.content),
          source: "transcript",
        });
      }
    }
  }

  if (records.length === 0) {
    for (const call of liveCalls) {
      const execution = execByToolCall.get(call.id);
      records.push({
        id: call.id,
        name: call.name,
        ...(execution === undefined ? {} : { execution }),
        status: inferToolStatus(execution, undefined),
        source: "live",
      });
    }
  }
  return records;
}

/** Human-readable elapsed duration between two epoch timestamps. */
export function formatIntervalDuration(from: number, to: number | undefined): string {
  if (to === undefined) return tr("进行中 / 结束未知", "Ongoing / end unknown");
  const ms = Math.max(0, to - from);
  if (ms < 1_000) return `${ms} ms`;
  const seconds = Math.floor(ms / 1_000);
  if (seconds < 60) return tr(`${seconds} 秒`, `${seconds}s`);
  const minutes = Math.floor(seconds / 60);
  const remSeconds = seconds % 60;
  if (minutes < 60) {
    return remSeconds === 0
      ? tr(`${minutes} 分钟`, `${minutes}m`)
      : tr(`${minutes} 分 ${remSeconds} 秒`, `${minutes}m ${remSeconds}s`);
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes === 0
    ? tr(`${hours} 小时`, `${hours}h`)
    : tr(`${hours} 小时 ${remMinutes} 分`, `${hours}h ${remMinutes}m`);
}

export interface ToolBatchRollup {
  readonly batchCount: number;
  readonly totalCalls: number;
  readonly totalDurationMs: number;
  readonly hasDuration: boolean;
  readonly statusCounts: Readonly<Record<string, number>>;
  readonly tone: "positive" | "info" | "warning" | "critical" | "neutral";
}

function classifyBatchRollupTone(
  counts: Readonly<Record<string, number>>
): ToolBatchRollup["tone"] {
  const tones = Object.keys(counts).map((status) => statusTone(status));
  if (tones.includes("critical") || tones.includes("warning")) return "warning";
  if (tones.includes("info")) return "info";
  if (tones.includes("positive")) return "positive";
  return "neutral";
}

/**
 * Aggregates many per-call `tool.batch` events into one compact summary,
 * omitting zero-valued status counters to keep dense Runs scannable.
 */
export function summarizeToolBatches(
  batches: readonly LiveToolBatch[]
): ToolBatchRollup | null {
  if (batches.length === 0) return null;
  let totalCalls = 0;
  let totalDurationMs = 0;
  let hasDuration = false;
  const counts: Record<string, number> = {};
  for (const batch of batches) {
    totalCalls += batch.callCount ?? batch.toolNames.length;
    if (batch.durationMs !== undefined) {
      totalDurationMs += batch.durationMs;
      hasDuration = true;
    }
    if (batch.statusCounts !== undefined) {
      for (const [status, value] of Object.entries(batch.statusCounts)) {
        if (value > 0) {
          counts[status] = (counts[status] ?? 0) + value;
        }
      }
    }
  }
  return {
    batchCount: batches.length,
    totalCalls,
    totalDurationMs,
    hasDuration,
    statusCounts: counts,
    tone: classifyBatchRollupTone(counts),
  };
}

/** Extracts a concise summary string from live or persisted execution journal state. */
export function extractExecutionSummary(
  execution: ExecutionSummary | undefined
): string | undefined {
  if (execution === undefined) return undefined;
  if (execution.summary !== undefined && execution.summary.trim().length > 0) {
    return execution.summary.trim();
  }
  const known = execution.lastKnown;
  if (typeof known === "object" && known !== null && !Array.isArray(known)) {
    const summary = (known as Record<string, unknown>)["summary"];
    if (typeof summary === "string" && summary.trim().length > 0) {
      return summary.trim();
    }
  }
  return undefined;
}

function truncateLine(text: string, max = 96): string {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

export interface ToolRecordPreview {
  readonly argHint?: string;
  readonly outcomePreview?: string;
}

/**
 * Produces concise, game-agnostic one-line hints for a tool call list row so
 * dense Runs with 20+ tool calls remain scannable without expanding every card.
 */
export function summarizeToolRecord(
  record: ToolCallExecutionRecord
): ToolRecordPreview {
  let argHint: string | undefined;
  const args = record.arguments;
  if (typeof args === "object" && args !== null && !Array.isArray(args)) {
    const obj = args as Record<string, unknown>;
    const candidate =
      obj["skillId"] ??
      obj["capability"] ??
      obj["section"] ??
      obj["providerId"] ??
      obj["query"] ??
      obj["reason"] ??
      obj["name"];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      argHint = truncateLine(candidate, 40);
    } else if (typeof obj["skillRef"] === "object" && obj["skillRef"] !== null) {
      const ref = obj["skillRef"] as Record<string, unknown>;
      if (typeof ref["skillId"] === "string" && ref["skillId"].trim().length > 0) {
        argHint = truncateLine(ref["skillId"], 40);
      }
    }
  }

  let outcomePreview: string | undefined;
  if (record.execution?.lastIssue !== undefined) {
    outcomePreview = truncateLine(
      `${record.execution.lastIssue.code}: ${record.execution.lastIssue.message}`
    );
  } else {
    const execSummary = extractExecutionSummary(record.execution);
    if (execSummary !== undefined) {
      outcomePreview = truncateLine(execSummary);
    } else if (record.resultContent !== undefined && record.resultContent.trim().length > 0) {
      const parsed = parseJsonObject(record.resultContent);
      if (parsed !== undefined) {
        const field =
          parsed["error"] ??
          parsed["message"] ??
          parsed["summary"] ??
          parsed["status"];
        if (typeof field === "string" && field.trim().length > 0) {
          outcomePreview = truncateLine(field);
        }
      }
      if (outcomePreview === undefined) {
        outcomePreview = truncateLine(record.resultContent);
      }
    }
  }

  return {
    ...(argHint === undefined ? {} : { argHint }),
    ...(outcomePreview === undefined ? {} : { outcomePreview }),
  };
}

function formatWorldEnvelope(entry: Record<string, unknown>): string | undefined {
  const type = entry["type"];
  const value = entry["value"];
  const unit = typeof entry["unit"] === "string" ? ` ${entry["unit"]}` : "";
  if (type === "string" && typeof value === "string") {
    return value;
  }
  if (type === "number" && typeof value === "number" && Number.isFinite(value)) {
    const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2);
    return `${formatted}${unit}`;
  }
  if (type === "boolean" && typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (type === "json" && value !== undefined) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      const vec = value as Record<string, unknown>;
      const keys = Object.keys(vec);
      if (
        keys.length === 3 &&
        typeof vec["x"] === "number" &&
        Number.isFinite(vec["x"]) &&
        typeof vec["y"] === "number" &&
        Number.isFinite(vec["y"]) &&
        typeof vec["z"] === "number" &&
        Number.isFinite(vec["z"])
      ) {
        const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
        return `(${fmt(vec["x"])}, ${fmt(vec["y"])}, ${fmt(vec["z"])})`;
      }
    }
    return JSON.stringify(value);
  }
  return undefined;
}

/**
 * Unwraps generic typed observation value envelopes (`{ type, value, unit? }`)
 * into compact human-readable strings while falling back verbatim for raw values.
 */
export function formatWorldValue(raw: unknown): string {
  if (raw === undefined) return "";
  if (typeof raw === "string") {
    const parsed = parseJsonObject(raw);
    if (parsed !== undefined) {
      const unwrapped = formatWorldEnvelope(parsed);
      if (unwrapped !== undefined) return unwrapped;
    }
    return raw;
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const unwrapped = formatWorldEnvelope(raw as Record<string, unknown>);
    if (unwrapped !== undefined) return unwrapped;
  }
  return JSON.stringify(raw);
}

/** Shortens long UUID-suffixed run ids for compact rail display while full id stays in title. */
export function compactRunId(id: string): string {
  if (id.length <= 18) return id;
  return `${id.slice(0, 12)}…${id.slice(-4)}`;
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
    const formatted = formatWorldValue(state["value"]);
    const property =
      item.property === undefined
        ? "—"
        : `${item.property.namespace}.${item.property.name}`;
    return {
      key: `${subjectText}-${property}-${index}`,
      subject: subjectText,
      property,
      status,
      value: formatted.length > 120 ? `${formatted.slice(0, 120)}…` : formatted,
    };
  });
}
