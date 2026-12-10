import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { RunDetailView } from "@ludensagent/control-plane/api-types";
import { formatJsonSafe, shortTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconActivity,
  IconAlert,
  IconArrowUpRight,
  IconBrain,
  IconCheck,
  IconClock,
  IconSparkles,
  IconWrench,
} from "@ludensagent/web/icons";
import {
  MODE_LABELS,
  SOURCE_LABELS,
  compactRunId,
  contextSnapshotSummary,
  executionEvidence,
  extractExecutionSummary,
  formatDuration,
  isFailureStatus,
  isSuccessOrReturnedStatus,
  statusTone,
  summarizeToolBatches,
  summarizeToolRecord,
  transcriptInputSummary,
  transcriptOutput,
  transcriptToolExecutions,
  triggerText,
  type EvidenceRow,
  type ExecutionSummary,
  type RunSummary,
  type ToolCallExecutionRecord,
} from "@ludensagent/web/pages/session-selectors";
import type { SessionLiveModel } from "@ludensagent/web/stream/session-model";
import { Badge, CopyButton, EmptyState, ErrorNote, JsonBlock } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

function toolStatusLabel(status: ToolCallExecutionRecord["status"]): string {
  return status === "returned" ? tr("已返回", "returned") : status;
}

/**
 * Shared execution progress, issue, snapshot (`lastKnown`), `progressHistory`,
 * and result-ref renderer used by both Run tool workbench and Execution panel.
 */
export function ExecutionJournalView({
  execution,
  showEmptyNote = false,
}: {
  readonly execution: ExecutionSummary;
  readonly showEmptyNote?: boolean;
}) {
  useLocale();
  const summaryText = extractExecutionSummary(execution);
  const hasProgressHistory =
    execution.progressHistory !== undefined &&
    (!Array.isArray(execution.progressHistory) ||
      execution.progressHistory.length > 0);
  const hasRefs =
    execution.resultRefs !== undefined && execution.resultRefs.length > 0;
  const hasContent =
    summaryText !== undefined ||
    execution.fraction !== undefined ||
    execution.lastIssue !== undefined ||
    execution.lastKnown !== undefined ||
    hasProgressHistory ||
    hasRefs;

  return (
    <>
      {summaryText !== undefined && <p className={styles.execSummary}>{summaryText}</p>}
      {execution.fraction !== undefined && (
        <div className="stack-sm">
          <progress
            className={styles.progress}
            value={execution.fraction}
            max={1}
            aria-label={tr(
              `${execution.executionId} 执行进度`,
              `${execution.executionId} execution progress`
            )}
          />
          <small className="muted">
            {Math.round(execution.fraction * 100)}%
            {execution.stage === undefined ? "" : ` · ${execution.stage}`}
          </small>
        </div>
      )}
      {execution.lastIssue !== undefined && (
        <p className="note" role="alert">
          {tr("执行异常", "Execution issue")} · <code>{execution.lastIssue.code}</code>
          {tr("：", ": ")}
          {execution.lastIssue.message}
        </p>
      )}
      {execution.lastKnown !== undefined && (
        <JsonBlock
          value={execution.lastKnown}
          label={tr("执行日志快照 (lastKnown)", "Execution snapshot (lastKnown)")}
          maxHeight="14rem"
        />
      )}
      {hasProgressHistory && (
        <details className={styles.disclosure}>
          <summary>
            {tr("执行进度历史", "Progress history")}
            {Array.isArray(execution.progressHistory)
              ? ` (${execution.progressHistory.length})`
              : ""}
          </summary>
          <JsonBlock
            value={execution.progressHistory}
            label="progressHistory"
            maxHeight="12rem"
          />
        </details>
      )}
      {hasRefs && (
        <div className={styles.traceRow}>
          <span className="muted">{tr("结果引用：", "Result refs:")}</span>
          {execution.resultRefs!.map((ref) => (
            <code key={ref}>{ref}</code>
          ))}
        </div>
      )}
      {showEmptyNote && !hasContent && (
        <small className="muted">
          {tr("控制面未附带详细执行日志。", "No detailed execution journal provided by the control plane.")}
        </small>
      )}
    </>
  );
}

function EvidenceList({ rows }: { readonly rows: readonly EvidenceRow[] }) {
  useLocale();
  return (
    <ol className={styles.evidence} aria-label={tr("执行证据", "Execution evidence")}>
      {rows.map((row) => (
        <li
          key={row.key}
          data-status={row.status}
          data-pending={row.status === "pending" ? "true" : undefined}
        >
          <span className={styles.evidenceMark} aria-hidden="true">
            {row.status === "done" ? (
              <IconCheck size={11} />
            ) : row.status === "pending" ? (
              <IconClock size={11} />
            ) : (
              "?"
            )}
          </span>
          <div>
            <strong>{row.label}</strong>
            <small>{row.detail}</small>
            <small className="mono">
              {row.source === "execution"
                ? tr("执行运行时", "Execution runtime")
                : tr("世界模型", "World model")}
              {row.at === undefined ? "" : ` · ${shortTime(row.at)}`}
            </small>
          </div>
        </li>
      ))}
    </ol>
  );
}

type WorkbenchItem =
  | {
      readonly kind: "tool";
      readonly key: string;
      readonly index: number;
      readonly status: string;
      readonly statusLabel: string;
      readonly title: string;
      readonly hint?: string;
      readonly preview?: string;
      readonly at?: number;
      readonly record: ToolCallExecutionRecord;
    }
  | {
      readonly kind: "execution";
      readonly key: string;
      readonly index: number;
      readonly status: string;
      readonly statusLabel: string;
      readonly title: string;
      readonly hint?: string;
      readonly preview?: string;
      readonly at?: number;
      readonly execution: ExecutionSummary;
    };

/**
 * Full-width Master-Detail Tool & Execution Workbench.
 */
function ToolWorkbench({
  toolRecords,
  unmatchedExecutions,
}: {
  readonly toolRecords: readonly ToolCallExecutionRecord[];
  readonly unmatchedExecutions: readonly ExecutionSummary[];
}) {
  const locale = useLocale();
  const [filter, setFilter] = useState<"all" | "failed" | "ok">("all");
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const detailRef = useRef<HTMLDivElement>(null);

  const items = useMemo<readonly WorkbenchItem[]>(
    () => [
      ...toolRecords.map<WorkbenchItem>((record, index) => {
        const preview = summarizeToolRecord(record);
        return {
          kind: "tool",
          key: `tool:${record.id}`,
          index: index + 1,
          status: record.status,
          statusLabel: toolStatusLabel(record.status),
          title: record.name,
          ...(preview.argHint === undefined ? {} : { hint: preview.argHint }),
          ...(preview.outcomePreview === undefined
            ? {}
            : { preview: preview.outcomePreview }),
          ...(record.resultAt === undefined ? {} : { at: record.resultAt }),
          record,
        };
      }),
      ...unmatchedExecutions.map<WorkbenchItem>((execution, index) => {
        const summary = extractExecutionSummary(execution);
        const at =
          execution.occurredAt ?? execution.updatedAt ?? execution.startedAt;
        return {
          kind: "execution",
          key: `exec:${execution.executionId}`,
          index: toolRecords.length + index + 1,
          status: execution.status ?? "unknown",
          statusLabel: execution.status ?? tr("未知", "Unknown"),
          title: execution.capability ?? execution.executionId,
          ...(summary === undefined ? {} : { preview: summary }),
          ...(at === undefined ? {} : { at }),
          execution,
        };
      }),
    ],
    [toolRecords, unmatchedExecutions, locale]
  );

  const failedCount = useMemo(
    () => items.filter((item) => isFailureStatus(item.status)).length,
    [items]
  );

  const okCount = useMemo(
    () => items.filter((item) => isSuccessOrReturnedStatus(item.status)).length,
    [items]
  );

  const filtered = useMemo(() => {
    if (filter === "failed") {
      return items.filter((item) => isFailureStatus(item.status));
    }
    if (filter === "ok") {
      return items.filter((item) => isSuccessOrReturnedStatus(item.status));
    }
    return items;
  }, [items, filter]);

  const activeItem =
    selectedKey !== undefined
      ? filtered.find((item) => item.key === selectedKey) ?? filtered[0]
      : filtered[0];

  useEffect(() => {
    if (detailRef.current !== null) {
      detailRef.current.scrollTop = 0;
    }
  }, [activeItem?.key]);

  if (items.length === 0) {
    return <p className="muted">{tr("本次 Run 没有工具调用记录。", "No tool calls recorded for this Run.")}</p>;
  }

  return (
    <div className="stack-sm">
      <div className={styles.sectionHead}>
        <div className={styles.traceRow}>
          <IconWrench size={14} className={styles.accentIcon} />
          <h3>{tr("工具调用与执行工作台", "Tool Calls & Execution Workbench")}</h3>
        </div>
        {(items.length > 3 || failedCount > 0) && (
          <div className="filter-pills" role="group" aria-label={tr("筛选工具调用", "Filter tool calls")}>
            <button
              type="button"
              className="filter-pill"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              {tr(`全部 (${items.length})`, `All (${items.length})`)}
            </button>
            {failedCount > 0 && (
              <button
                type="button"
                className="filter-pill"
                aria-pressed={filter === "failed"}
                onClick={() => setFilter("failed")}
              >
                {tr(`异常 (${failedCount})`, `Failed (${failedCount})`)}
              </button>
            )}
            <button
              type="button"
              className="filter-pill"
              aria-pressed={filter === "ok"}
              onClick={() => setFilter("ok")}
            >
              {tr(`完成 / 已返回 (${okCount})`, `Completed / Returned (${okCount})`)}
            </button>
          </div>
        )}
      </div>

      <div className={styles.toolWorkbench}>
        <ol className={styles.toolList} aria-label={tr("工具调用列表", "Tool call list")}>
          {filtered.length === 0 ? (
            <li className={styles.railEmpty}>
              <p className="muted">{tr("该筛选下没有工具调用。", "No tool calls match this filter.")}</p>
            </li>
          ) : (
            filtered.map((item) => {
              const selected = item.key === activeItem?.key;
              return (
                <li key={item.key}>
                  <button
                    type="button"
                    className={styles.toolListItem}
                    data-selected={selected ? "true" : undefined}
                    data-status={item.status}
                    aria-pressed={selected}
                    onClick={() => setSelectedKey(item.key)}
                  >
                    <div className={styles.toolListTop}>
                      <span className="mono muted">#{item.index}</span>
                      <Badge
                        tone={statusTone(item.status)}
                        dot
                        live={item.status === "running"}
                      >
                        {item.statusLabel}
                      </Badge>
                      <span className="mono muted">{shortTime(item.at)}</span>
                    </div>
                    <div className={styles.toolListName}>
                      <code className={styles.toolCode}>{item.title}</code>
                      {item.hint !== undefined && (
                        <span className={`muted ${styles.toolHint}`}>{item.hint}</span>
                      )}
                    </div>
                    {item.preview !== undefined && (
                      <div className={styles.toolListPreview}>{item.preview}</div>
                    )}
                  </button>
                </li>
              );
            })
          )}
        </ol>

        <div
          ref={detailRef}
          className={styles.toolInspector}
          aria-label={tr("工具调用详情", "Tool call details")}
        >
          {activeItem === undefined ? (
            <p className="muted">
              {tr(
                "选择左侧一条工具调用以查看参数、结果与执行日志。",
                "Select a tool call on the left to inspect its arguments, result, and execution journal."
              )}
            </p>
          ) : activeItem.kind === "execution" ? (
            <div className="stack-sm">
              <div className={styles.sectionHead}>
                <div className={styles.traceRow}>
                  <Badge
                    tone={statusTone(activeItem.execution.status)}
                    dot
                    live={activeItem.execution.status === "running"}
                  >
                    {activeItem.execution.status ?? tr("未知", "Unknown")}
                  </Badge>
                  <code>{activeItem.title}</code>
                </div>
                <div className={styles.traceRow}>
                  <span className="mono muted">{activeItem.execution.executionId}</span>
                  <CopyButton text={activeItem.execution.executionId} label={tr("复制 ID", "Copy ID")} />
                </div>
              </div>
              <ExecutionJournalView execution={activeItem.execution} showEmptyNote />
            </div>
          ) : (
            <div className="stack-sm">
              <div className={styles.sectionHead}>
                <div className={styles.traceRow}>
                  <Badge
                    tone={statusTone(activeItem.record.status)}
                    dot
                    live={activeItem.record.status === "running"}
                  >
                    {toolStatusLabel(activeItem.record.status)}
                  </Badge>
                  <code>{activeItem.record.name}</code>
                  {activeItem.record.source === "live" && (
                    <Badge tone="info">{tr("实时", "Live")}</Badge>
                  )}
                </div>
                <div className={styles.traceRow}>
                  <span className="mono muted">{activeItem.record.id}</span>
                  <CopyButton text={activeItem.record.id} label={tr("复制 ID", "Copy ID")} />
                </div>
              </div>

              {activeItem.record.resultContent !== undefined && (
                <JsonBlock
                  value={activeItem.record.resultContent}
                  label={tr("工具返回结果", "Tool Result")}
                  maxHeight="15rem"
                />
              )}

              {activeItem.record.execution !== undefined && (
                <div className={styles.execInline}>
                  <div className={styles.sectionHead}>
                    <span className="mono">
                      {tr("关联执行", "Linked execution")} <code>{activeItem.record.execution.executionId}</code>
                    </span>
                    <Badge tone={statusTone(activeItem.record.execution.status)}>
                      {activeItem.record.execution.status ?? tr("未知", "Unknown")}
                    </Badge>
                  </div>
                  <ExecutionJournalView execution={activeItem.record.execution} />
                </div>
              )}

              {activeItem.record.arguments !== undefined ? (
                <JsonBlock
                  value={activeItem.record.arguments}
                  label={tr("调用参数", "Arguments")}
                  maxHeight="13rem"
                />
              ) : (
                <p className="muted">
                  {tr(
                    "工具参数未由控制面投影；界面不显示未经脱敏的参数。",
                    "Tool arguments were not projected by the control plane; unredacted arguments are not shown in the Web UI."
                  )}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function TranscriptFlow({
  detail,
  loading,
}: {
  readonly detail: RunDetailView | undefined;
  readonly loading: boolean;
}) {
  useLocale();
  if (detail === undefined) {
    return (
      <p className="muted" role={loading ? "status" : undefined}>
        {loading
          ? tr("正在读取 Run 对话流…", "Loading Run transcript…")
          : tr("Run 对话流尚未持久化。", "Run transcript has not been persisted yet.")}
      </p>
    );
  }
  if (detail.transcript.length === 0) {
    return <p className="muted">{tr("本次 Run 没有记录对话条目。", "No transcript entries recorded for this Run.")}</p>;
  }
  return (
    <div className={`stack-sm ${styles.transcriptScroll}`}>
      {detail.transcriptScope === "session_recent" && (
        <p className="note">
          {tr(
            "控制面未按本次 Run 精确关联 transcript，以下为该 Session 最近的对话条目。",
            "The control plane did not link an exact transcript to this Run; showing recent Session entries instead."
          )}
        </p>
      )}
      <ol className={styles.transcriptList}>
        {detail.transcript.map((entry) => {
          const msg = entry.message;
          const formatted =
            msg.content === undefined || msg.content.length === 0
              ? undefined
              : formatJsonSafe(msg.content);
          return (
            <li
              key={`${entry.sequence}-${msg.role}`}
              className={styles.traceMessage}
              data-role={msg.role}
            >
              <div className={styles.traceMessageHead}>
                <div className={styles.traceRow}>
                  <Badge
                    tone={
                      msg.role === "assistant"
                        ? "info"
                        : msg.role === "tool"
                          ? "positive"
                          : "neutral"
                    }
                  >
                    {msg.role}
                  </Badge>
                  <span className="mono muted">#{entry.sequence}</span>
                  <span className="mono muted">{shortTime(entry.appendedAt)}</span>
                  {msg.toolCallId !== undefined && (
                    <span className="mono muted">tool {msg.toolCallId}</span>
                  )}
                </div>
                {msg.content !== undefined && msg.content.length > 0 && (
                  <CopyButton text={msg.content} />
                )}
              </div>
              {formatted !== undefined && (
                formatted.isJson ? (
                  <JsonBlock value={formatted.text} label={tr("内容", "Content")} maxHeight="16rem" />
                ) : (
                  <pre className={styles.traceBody}>{formatted.text}</pre>
                )
              )}
              {(msg.toolCalls ?? []).map((call) => (
                <div key={call.id} className={styles.traceNested}>
                  <div className={styles.traceRow}>
                    <Badge tone="positive">{tr("调用", "Call")}</Badge>
                    <code>{call.name}</code>
                    <span className="mono muted">{call.id}</span>
                  </div>
                  {call.arguments !== undefined && (
                    <JsonBlock value={call.arguments} label={tr("参数", "Arguments")} maxHeight="10rem" />
                  )}
                </div>
              ))}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/**
 * Full-width Run Inspector for the Widescreen Focused Flow layout.
 */
export const SessionRunDetail = memo(function SessionRunDetail({
  sessionKey,
  resolvedRun,
  activeRunId,
  latestRunId,
  runDetail,
  runDetailLoading = false,
  runDetailError,
  live,
  executions,
  developerMode = false,
}: {
  readonly sessionKey: string;
  readonly resolvedRun: RunSummary | undefined;
  readonly activeRunId: string | undefined;
  readonly latestRunId: string | undefined;
  readonly runDetail: RunDetailView | undefined;
  readonly runDetailLoading?: boolean;
  readonly runDetailError: unknown;
  readonly live: SessionLiveModel;
  readonly executions: readonly ExecutionSummary[];
  readonly developerMode?: boolean;
}) {
  useLocale();
  const [view, setView] = useState<"summary" | "transcript">("summary");
  const [selectedExecIndex, setSelectedExecIndex] = useState(0);
  const [showAllExecutions, setShowAllExecutions] = useState(false);

  useEffect(() => {
    setSelectedExecIndex(0);
    setShowAllExecutions(false);
  }, [resolvedRun?.id]);

  const runId = resolvedRun?.id;
  const liveRun = useMemo(
    () => (runId === undefined ? undefined : live.runs.find((run) => run.id === runId)),
    [live.runs, runId]
  );
  const runExecutions = useMemo(
    () =>
      runId === undefined
        ? []
        : executions.filter((execution) => execution.runId === runId),
    [executions, runId]
  );
  const runToolBatches = useMemo(
    () =>
      runId === undefined
        ? []
        : live.toolBatches.filter(
            (batch) => batch.runId !== undefined && batch.runId === runId
          ),
    [live.toolBatches, runId]
  );
  const batchRollup = useMemo(
    () => summarizeToolBatches(runToolBatches),
    [runToolBatches]
  );
  const runContextBuilds = useMemo(
    () =>
      runId === undefined
        ? []
        : live.contextBuilds.filter(
            (build) => build.runId !== undefined && build.runId === runId
          ),
    [live.contextBuilds, runId]
  );
  const lastWorldIngestAt = live.worldIngests.at(-1)?.at;

  const toolRecords = useMemo(
    () =>
      transcriptToolExecutions(
        runDetail,
        runExecutions,
        liveRun?.toolCalls ?? []
      ),
    [runDetail, runExecutions, liveRun?.toolCalls]
  );
  const unmatchedExecutions = useMemo(() => {
    const pairedExecutionIds = new Set(
      toolRecords.flatMap((record) =>
        record.execution === undefined ? [] : [record.execution.executionId]
      )
    );
    return runExecutions.filter(
      (execution) => !pairedExecutionIds.has(execution.executionId)
    );
  }, [toolRecords, runExecutions]);

  const assistantOutput = useMemo(
    () => transcriptOutput(runDetail) ?? liveRun?.output,
    [runDetail, liveRun?.output]
  );
  const inputSummary = useMemo(
    () => transcriptInputSummary(runDetail),
    [runDetail]
  );
  const context = useMemo(
    () => contextSnapshotSummary(runDetail?.contextSnapshot),
    [runDetail?.contextSnapshot]
  );

  if (resolvedRun === undefined || runId === undefined) {
    return (
      <article className="panel stack" aria-label="Run">
        <EmptyState
          icon={<IconActivity size={18} />}
          title={tr("尚未选择 Run", "No Run selected")}
          description={tr(
            "启动 Session 后，Agent 的每次认知周期都会在此展示输出、工具调用结果与执行证据。",
            "Once the Session starts, each cognitive cycle displays its output, tool call results, and execution evidence here."
          )}
        />
      </article>
    );
  }
  const latestContextBuild = runContextBuilds.at(-1);
  const safeExecIndex =
    selectedExecIndex < runExecutions.length ? selectedExecIndex : 0;
  const evidenceExecution = runExecutions[safeExecIndex];
  const isHistorical = runId !== (activeRunId ?? latestRunId);

  return (
    <article
      className={`panel stack ${styles.runDetailPanel}`}
      aria-label={`Run ${runId}`}
    >
      {/* Run Header */}
      <header className={styles.runDetailHead}>
        <div className="stack-sm">
          <div className={styles.traceRow}>
            <h2>
              {activeRunId === runId ? tr("当前 Run", "Current Run") : tr("历史 Run", "Historical Run")}{" "}
              <code title={runId}>#{compactRunId(runId)}</code>
            </h2>
            <CopyButton text={runId} label={tr("复制 ID", "Copy ID")} />
            <Badge
              tone={statusTone(resolvedRun.status)}
              dot
              live={resolvedRun.status === "running"}
            >
              {resolvedRun.status}
            </Badge>
            {resolvedRun.reasoningMode !== undefined && (
              <Badge tone="info">
                <IconBrain size={12} />
                <span>{MODE_LABELS[resolvedRun.reasoningMode] ?? resolvedRun.reasoningMode}</span>
              </Badge>
            )}
          </div>
          <div className={`${styles.meta} muted`}>
            <span>
              {tr("触发", "Trigger")} <code>{triggerText(resolvedRun)}</code>
            </span>
            {resolvedRun.modeDecisionSource !== null &&
              resolvedRun.modeDecisionSource !== undefined && (
                <span>
                  · {tr("来源", "Source")}{" "}
                  {SOURCE_LABELS[resolvedRun.modeDecisionSource] ??
                    resolvedRun.modeDecisionSource}
                </span>
              )}
            {resolvedRun.durationMs !== undefined && resolvedRun.durationMs !== null && (
              <span className="mono">
                · {tr("耗时", "Duration")} {formatDuration(resolvedRun.durationMs)}
              </span>
            )}
            {resolvedRun.modelCallCount !== undefined && (
              <span className="mono">
                {tr(
                  `· ${resolvedRun.modelCallCount} 次模型`,
                  `· ${resolvedRun.modelCallCount} model ${resolvedRun.modelCallCount === 1 ? "call" : "calls"}`
                )}
              </span>
            )}
            {resolvedRun.toolCallCount !== undefined && (
              <span className="mono">
                {tr(
                  `· ${resolvedRun.toolCallCount} 次工具`,
                  `· ${resolvedRun.toolCallCount} tool ${resolvedRun.toolCallCount === 1 ? "call" : "calls"}`
                )}
              </span>
            )}
          </div>
        </div>
        <div className="toolbar">
          {isHistorical && (
            <a
              className="button sm"
              href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview`}
            >
              <span>{tr("回到当前 Run", "Back to Current Run")}</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
          <a
            className="button sm text"
            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=usage`}
          >
            <IconSparkles size={13} />
            <span>{tr("LLM 费用", "LLM Usage")}</span>
            <IconArrowUpRight size={13} />
          </a>
          {developerMode && (
            <>
              <a
                className="button sm text"
                href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=llm&run=${encodeURIComponent(runId)}`}
              >
                <IconSparkles size={13} />
                <span>{tr("LLM 追踪", "LLM Trace")}</span>
                <IconArrowUpRight size={13} />
              </a>
              <a
                className="button sm text"
                href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=skill-metrics&run=${encodeURIComponent(runId)}`}
              >
                <IconAlert size={13} />
                <span>{tr("Skill 统计", "Skill Metrics")}</span>
                <IconArrowUpRight size={13} />
              </a>
            </>
          )}
        </div>
      </header>

      {/* Run Failure Alert */}
      {resolvedRun.failure !== null && resolvedRun.failure !== undefined && (
        <p className="note" role="alert">
          {tr("Run 失败", "Run failed")}
          {resolvedRun.failure.code === undefined ? "" : ` · ${resolvedRun.failure.code}`}
          {resolvedRun.failure.message === undefined
            ? ""
            : `${tr("：", ": ")}${resolvedRun.failure.message}`}
        </p>
      )}

      {/* Compact Context + Aggregated Batch Telemetry Strip */}
      <div className={styles.meta} aria-label={tr("上下文追踪", "Context trace")}>
        {context === null ? (
          <Badge>{tr("上下文快照不可用", "Context Snapshot unavailable")}</Badge>
        ) : (
          <>
            {context.itemCount !== undefined && (
              <Badge tone="positive">
                {tr(`条目 ${context.itemCount}`, `${context.itemCount} items`)}
              </Badge>
            )}
            {context.documentCount !== undefined && (
              <Badge>
                {tr(`文档 ${context.documentCount}`, `${context.documentCount} docs`)}
              </Badge>
            )}
            {context.tokenCount !== undefined && (
              <Badge>
                {tr(
                  `输入约 ${context.tokenCount.toLocaleString("zh-CN")} t`,
                  `Input ~${context.tokenCount.toLocaleString("en")} t`
                )}
              </Badge>
            )}
            {context.budgetTokens !== undefined && (
              <Badge>
                {tr(
                  `预算 ${context.budgetTokens.toLocaleString("zh-CN")} t`,
                  `Budget ${context.budgetTokens.toLocaleString("en")} t`
                )}
              </Badge>
            )}
          </>
        )}
        {latestContextBuild !== undefined && (
          <>
            {latestContextBuild.durationMs !== undefined && (
              <Badge tone="info">
                {tr(
                  `上下文构建 ${formatDuration(latestContextBuild.durationMs)}`,
                  `Context build ${formatDuration(latestContextBuild.durationMs)}`
                )}
              </Badge>
            )}
            {latestContextBuild.truncated === true && (
              <Badge tone="warning">{tr("上下文已截断", "Context truncated")}</Badge>
            )}
          </>
        )}
        {batchRollup !== null && (
          <Badge tone={batchRollup.tone}>
            {tr(
              `${batchRollup.batchCount} 批次 · ${batchRollup.totalCalls} 工具`,
              `${batchRollup.batchCount} ${batchRollup.batchCount === 1 ? "batch" : "batches"} · ${batchRollup.totalCalls} ${batchRollup.totalCalls === 1 ? "tool" : "tools"}`
            )}
            {batchRollup.hasDuration
              ? ` · ${formatDuration(batchRollup.totalDurationMs)}`
              : ""}
            {Object.keys(batchRollup.statusCounts).length > 0
              ? ` · ${Object.entries(batchRollup.statusCounts)
                  .map(([k, v]) => `${k}:${v}`)
                  .join(" ")}`
              : ""}
          </Badge>
        )}
        {runDetail?.contextTrace.available === false && (
          <span className="muted">
            {tr(
              `来源 trace：${runDetail.contextTrace.reason}`,
              `Source trace: ${runDetail.contextTrace.reason}`
            )}
          </span>
        )}
        {runDetail === undefined && (
          <span className="muted">
            {runDetailLoading
              ? tr("正在读取 Run 详情…", "Loading Run details…")
              : tr("Run 详情尚未持久化。", "Run details have not been persisted yet.")}
          </span>
        )}
      </div>

      {/* Inner View Switcher */}
      <div className={styles.sectionHead}>
        <div className="segmented" role="group" aria-label={tr("Run 视图", "Run view")}>
          <button
            type="button"
            aria-pressed={view === "summary"}
            onClick={() => setView("summary")}
          >
            {tr(
              `输出与工具 (${toolRecords.length + unmatchedExecutions.length})`,
              `Output & Tools (${toolRecords.length + unmatchedExecutions.length})`
            )}
          </button>
          <button
            type="button"
            aria-pressed={view === "transcript"}
            onClick={() => setView("transcript")}
          >
            {tr(
              `完整对话流 (${runDetail?.transcript.length ?? 0})`,
              `Full Transcript (${runDetail?.transcript.length ?? 0})`
            )}
          </button>
        </div>
        <Badge tone={toolRecords.length + unmatchedExecutions.length > 0 ? "info" : "neutral"}>
          {tr(
            `${toolRecords.length} 个调用 · ${runExecutions.length} 个执行`,
            `${toolRecords.length} ${toolRecords.length === 1 ? "call" : "calls"} · ${runExecutions.length} ${runExecutions.length === 1 ? "execution" : "executions"}`
          )}
        </Badge>
      </div>

      {view === "transcript" ? (
        <TranscriptFlow detail={runDetail} loading={runDetailLoading} />
      ) : (
        <div className="stack">
          {/* Agent Output Card */}
          <section className={styles.outputCard} aria-label={tr("模型输出", "Model output")}>
            <div className={styles.sectionHead}>
              <div className={styles.traceRow}>
                <IconSparkles size={14} className={styles.accentIcon} />
                <h3>{tr("Agent 输出", "Agent Output")}</h3>
              </div>
              <div className="toolbar">
                {assistantOutput !== undefined && <CopyButton text={assistantOutput} />}
              </div>
            </div>
            <p className={styles.outputText}>
              {assistantOutput ?? tr("尚未提供输出", "No output provided yet")}
            </p>
            <details className={styles.disclosure}>
              <summary>{tr("模型输入摘要与推理说明", "Model Input Summary & Reasoning Notes")}</summary>
              <p className="muted">
                {tr("输入摘要", "Input summary")} ·{" "}
                {inputSummary ?? tr("控制面未提供模型输入摘要", "No model input summary provided by the control plane")}
              </p>
              <p className="muted">
                {developerMode ? (
                  <>
                    {tr(
                      "推理摘要 · 控制面未提供结构化 reasoning 摘要；完整思考过程见 ",
                      "Reasoning summary · No structured reasoning summary provided; view full reasoning in "
                    )}
                    <a
                      href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=llm&run=${encodeURIComponent(runId)}`}
                    >
                      {tr("LLM 追踪", "LLM Trace")}
                    </a>
                    {tr("。", ".")}
                  </>
                ) : (
                  tr(
                    "推理摘要 · 控制面未提供结构化 reasoning 摘要（开启开发者模式后可在 LLM 追踪查看完整思考过程）。",
                    "Reasoning summary · No structured reasoning summary provided (enable Developer Mode to inspect full reasoning in LLM Trace)."
                  )
                )}
              </p>
            </details>
          </section>

          {/* Full-Width Master-Detail Tool & Execution Workbench */}
          <section className="stack-sm" aria-label={tr("工具调用与结果", "Tool calls and results")}>
            <ToolWorkbench
              key={runId}
              toolRecords={toolRecords}
              unmatchedExecutions={unmatchedExecutions}
            />
          </section>

          {/* Horizontal Execution Evidence Stepper */}
          <section className="stack-sm" aria-label={tr("执行证据", "Execution evidence")}>
            <div className={styles.sectionHead}>
              <h3>{tr("执行证据", "Execution Evidence")}</h3>
              {runExecutions.length > 1 ? (
                <div className="filter-pills">
                  {(showAllExecutions ? runExecutions : runExecutions.slice(0, 6)).map(
                    (exec, index) => (
                      <button
                        key={exec.executionId}
                        type="button"
                        className="filter-pill mono"
                        aria-pressed={index === safeExecIndex}
                        title={exec.executionId}
                        onClick={() => setSelectedExecIndex(index)}
                      >
                        #{index + 1} {exec.capability ?? compactRunId(exec.executionId)}
                      </button>
                    )
                  )}
                  {runExecutions.length > 6 && (
                    <button
                      type="button"
                      className="filter-pill"
                      onClick={() => setShowAllExecutions((current) => !current)}
                    >
                      {showAllExecutions
                        ? tr("收起", "Collapse")
                        : tr(`+${runExecutions.length - 6} 更多`, `+${runExecutions.length - 6} more`)}
                    </button>
                  )}
                </div>
              ) : (
                <Badge>
                  {evidenceExecution === undefined
                    ? tr("无关联执行", "No linked execution")
                    : evidenceExecution.executionId}
                </Badge>
              )}
            </div>
            <EvidenceList
              rows={executionEvidence(
                evidenceExecution,
                evidenceExecution === undefined
                  ? undefined
                  : live.executions[evidenceExecution.executionId],
                lastWorldIngestAt
              )}
            />
            {evidenceExecution === undefined &&
              Object.keys(live.executions).length > 0 && (
                <p className="note">
                  {tr(
                    "已收到执行事件，但事件未携带 Run 关联；无法把实时执行附着到本次 Run。",
                    "Execution events were received without a Run link and cannot be attached to this Run."
                  )}
                </p>
              )}
          </section>
        </div>
      )}

      <ErrorNote error={runDetailError} />
    </article>
  );
});
