import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LlmTraceSummaryView,
  SessionStateView,
  SessionStehTelemetryView,
} from "@ludensagent/control-plane/api-types";
import { useResource } from "@ludensagent/web/api/use-resource";
import { AreaSparkline, InteractiveAreaChart } from "@ludensagent/web/charts";
import { useConsole } from "@ludensagent/web/console-context";
import { formatJsonSafe, formatTime, shortTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import { IconArrowUpRight, IconRefresh, IconSparkles } from "@ludensagent/web/icons";
import {
  STEH_BALANCE_ZONE_LABELS,
  formatDuration,
  statusTone,
  stehSummary,
  tokenSummary,
  type StehDriverPacingInput,
} from "@ludensagent/web/pages/session-selectors";
import type { SessionLiveModel } from "@ludensagent/web/stream/session-model";
import { Badge, CopyButton, EmptyState, ErrorNote, JsonBlock } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function numOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toolCallRows(value: unknown): readonly {
  readonly id?: string;
  readonly name: string;
  readonly args: unknown;
}[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((call) => {
    const entry = recordOf(call);
    if (entry === undefined) return [];
    const name = textOf(entry["name"]);
    if (name === undefined) return [];
    const id = textOf(entry["id"]);
    return [{ ...(id === undefined ? {} : { id }), name, args: entry["arguments"] }];
  });
}

function roleTone(role: string): "info" | "positive" | "warning" | "neutral" {
  if (role === "assistant") return "info";
  if (role === "tool") return "positive";
  if (role === "system") return "warning";
  return "neutral";
}

function TraceMessages({ input }: { readonly input: unknown }) {
  useLocale();
  const entry = recordOf(input);
  const messages = Array.isArray(entry?.["messages"]) ? entry["messages"] : [];
  const tools = Array.isArray(entry?.["tools"]) ? entry["tools"] : [];
  return (
    <div className={styles.tracePane}>
      <div className={styles.tracePaneHead}>
        <h3>{tr("输入消息", "Input Messages")}</h3>
        <Badge>{tr(`${messages.length} 条`, `${messages.length} messages`)}</Badge>
      </div>
      {messages.length === 0 && <p className="muted">{tr("请求中没有消息。", "No messages in this request.")}</p>}
      {messages.map((message, index) => {
        const record = recordOf(message);
        const role = textOf(record?.["role"]) ?? "unknown";
        const content = textOf(record?.["content"]);
        const reasoning = textOf(record?.["reasoningContent"]);
        const calls = toolCallRows(record?.["toolCalls"]);
        const formattedContent = content === undefined ? undefined : formatJsonSafe(content);
        const isSystem = role === "system";

        const body = (
          <>
            {reasoning !== undefined && (
              <div className={styles.reasoningBox}>
                <span className={styles.boxLabel}>{tr("推理", "Reasoning")}</span>
                <pre className={styles.traceBody}>{reasoning}</pre>
              </div>
            )}
            {formattedContent !== undefined && (
              formattedContent.isJson ? (
                <JsonBlock value={formattedContent.text} label={tr("消息内容", "Message content")} maxHeight="22rem" />
              ) : (
                <pre className={styles.traceBody}>{formattedContent.text}</pre>
              )
            )}
            {calls.map((call, callIndex) => (
              <details key={`${call.name}-${callIndex}`} className={styles.traceNested}>
                <summary>
                  {tr("工具调用", "Tool Call")} <code>{call.name}</code>
                  {call.id !== undefined && <span className="mono muted"> · {call.id}</span>}
                </summary>
                <JsonBlock value={call.args ?? "—"} label={tr("参数", "Arguments")} maxHeight="16rem" />
              </details>
            ))}
            {content === undefined && reasoning === undefined && calls.length === 0 && (
              <p className="muted">{tr("该消息没有文本或工具调用。", "This message has no text or tool calls.")}</p>
            )}
          </>
        );

        return (
          <article
            key={`${index}-${role}`}
            className={styles.traceMessage}
            data-role={role}
            aria-label={tr(`输入消息 ${index + 1} ${role}`, `Input message ${index + 1} ${role}`)}
          >
            <div className={styles.traceMessageHead}>
              <div className={styles.traceRow}>
                <Badge tone={roleTone(role)}>{role}</Badge>
                <span className="mono muted">#{index + 1}</span>
                {record?.["toolCallId"] !== undefined && (
                  <span className="mono muted">tool {String(record["toolCallId"])}</span>
                )}
              </div>
              {content !== undefined && <CopyButton text={content} />}
            </div>
            {isSystem && content !== undefined && content.length > 260 ? (
              <details className={styles.systemCollapse}>
                <summary className="muted">
                  {tr(
                    `展开系统提示（${content.length.toLocaleString("zh-CN")} 字符）`,
                    `Expand system prompt (${content.length.toLocaleString("en")} chars)`
                  )}
                </summary>
                {body}
              </details>
            ) : (
              body
            )}
          </article>
        );
      })}
      {tools.length > 0 && (
        <details className={styles.disclosure}>
          <summary>{tr(`工具 Schema（${tools.length} 个）`, `Tool Schemas (${tools.length})`)}</summary>
          <JsonBlock value={tools} label="tools" maxHeight="22rem" />
        </details>
      )}
    </div>
  );
}

function TraceOutput({ output }: { readonly output: unknown }) {
  useLocale();
  const entry = recordOf(output);
  const content = textOf(entry?.["content"]);
  const reasoning = textOf(entry?.["reasoningContent"]);
  const calls = toolCallRows(entry?.["toolCalls"]);
  const finish = textOf(entry?.["finishReason"]);
  const usage = recordOf(entry?.["usage"]);
  const error = textOf(entry?.["error"]);

  const inputTokens = numOf(usage?.["inputTokens"]);
  const outputTokens = numOf(usage?.["outputTokens"]);
  const cacheRead = numOf(usage?.["cacheReadTokens"]);

  return (
    <div className={styles.tracePane}>
      <div className={styles.tracePaneHead}>
        <h3>{tr("模型输出", "Model Output")}</h3>
        <div className="toolbar">
          {finish !== undefined && <Badge tone="info">{finish}</Badge>}
          {calls.length > 0 && (
            <Badge tone="positive">
              {tr(
                `${calls.length} 个工具调用`,
                `${calls.length} tool ${calls.length === 1 ? "call" : "calls"}`
              )}
            </Badge>
          )}
        </div>
      </div>

      {usage !== undefined && (
        <div className={styles.usageChips}>
          {inputTokens !== undefined && (
            <Badge>
              {tr(
                `输入 ${inputTokens.toLocaleString("zh-CN")}`,
                `Input ${inputTokens.toLocaleString("en")}`
              )}
            </Badge>
          )}
          {outputTokens !== undefined && (
            <Badge>
              {tr(
                `输出 ${outputTokens.toLocaleString("zh-CN")}`,
                `Output ${outputTokens.toLocaleString("en")}`
              )}
            </Badge>
          )}
          {cacheRead !== undefined && (
            <Badge tone="positive">
              {tr(
                `缓存命中 ${cacheRead.toLocaleString("zh-CN")}`,
                `Cache hit ${cacheRead.toLocaleString("en")}`
              )}
              {inputTokens !== undefined && inputTokens > 0
                ? ` (${((cacheRead / inputTokens) * 100).toFixed(0)}%)`
                : ""}
            </Badge>
          )}
        </div>
      )}

      {error !== undefined && (
        <div className="note" role="alert">
          <pre className={styles.traceBody}>{error}</pre>
        </div>
      )}

      {reasoning !== undefined && (
        <article className={styles.traceMessage} data-role="reasoning">
          <div className={styles.traceMessageHead}>
            <Badge tone="warning">{tr("想法 / reasoning", "Reasoning")}</Badge>
            <CopyButton text={reasoning} />
          </div>
          <pre className={styles.traceBody}>{reasoning}</pre>
        </article>
      )}

      {content !== undefined && (
        <article className={styles.traceMessage} data-role="assistant">
          <div className={styles.traceMessageHead}>
            <Badge tone="info">content</Badge>
            <CopyButton text={content} />
          </div>
          <pre className={styles.traceBody}>{content}</pre>
        </article>
      )}

      {calls.map((call, index) => (
        <article key={`${call.name}-${index}`} className={styles.traceMessage} data-role="tool">
          <div className={styles.traceMessageHead}>
            <div className={styles.traceRow}>
              <Badge tone="positive">tool</Badge>
              <code>{call.name}</code>
              {call.id !== undefined && <span className="mono muted">{call.id}</span>}
            </div>
          </div>
          <JsonBlock value={call.args ?? "—"} label="arguments" maxHeight="18rem" />
        </article>
      ))}

      {error === undefined &&
        reasoning === undefined &&
        content === undefined &&
        calls.length === 0 && (
          <p className="muted">
            {tr("该响应没有文本、推理或工具调用。", "This response has no text, reasoning, or tool calls.")}
          </p>
        )}
    </div>
  );
}

function LiveCallsTable({
  live,
  sessionKey,
}: {
  readonly live: SessionLiveModel;
  readonly sessionKey: string;
}) {
  const locale = useLocale();
  const tokens = tokenSummary(live.modelCalls);
  if (tokens.samples.length === 0) {
    return (
      <EmptyState
        icon={<IconSparkles size={18} />}
        title={tr("本次观察尚无模型调用", "No model calls observed yet")}
        description={tr(
          "有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。",
          "Calls with a Run / call ID are shown as projected; unlinked calls appear as Unknown rather than inferred by timestamp."
        )}
      />
    );
  }
  const callById = new Map(live.modelCalls.map((call) => [call.id, call]));
  const rows = [...tokens.samples].reverse();
  return (
    <div className="stack-sm">
      <p className="muted">
        {tr(
          "有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。",
          "Calls with a Run / call ID are shown as projected; unlinked calls appear as Unknown rather than inferred by timestamp."
        )}
      </p>
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">{tr("时间", "Time")}</th>
              <th scope="col">{tr("Run / 调用 ID", "Run / Call ID")}</th>
              <th scope="col">{tr("模型", "Model")}</th>
              <th scope="col">{tr("输入", "Input")}</th>
              <th scope="col">{tr("缓存命中", "Cache Hit")}</th>
              <th scope="col">{tr("输出", "Output")}</th>
              <th scope="col">{tr("耗时", "Duration")}</th>
              <th scope="col">{tr("结果", "Outcome")}</th>
              <th scope="col">{tr("结束原因", "Finish Reason")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((sample) => {
              const raw = callById.get(sample.id);
              return (
                <tr key={sample.id}>
                  <td className="mono">{shortTime(sample.at)}</td>
                  <td className="mono">
                    {sample.runId === undefined && sample.operationId === undefined ? (
                      tr("未知", "Unknown")
                    ) : (
                      <>
                        {sample.runId === undefined ? (
                          tr("未知 Run", "Unknown Run")
                        ) : (
                          <a
                            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(sample.runId)}`}
                          >
                            {sample.runId}
                          </a>
                        )}
                        {sample.operationId === undefined ? "" : ` · ${sample.operationId}`}
                      </>
                    )}
                  </td>
                  <td className="mono">{sample.model ?? "—"}</td>
                  <td className="mono">
                    {sample.input === undefined
                      ? tr("未知", "Unknown")
                      : sample.input.toLocaleString(locale)}
                  </td>
                  <td className="mono">
                    {sample.cacheRead === undefined
                      ? tr("未知", "Unknown")
                      : `${sample.cacheRead.toLocaleString(locale)}${
                          sample.hitRate === undefined
                            ? ""
                            : ` (${(sample.hitRate * 100).toFixed(0)}%)`
                        }`}
                  </td>
                  <td className="mono">
                    {sample.output === undefined
                      ? tr("未知", "Unknown")
                      : sample.output.toLocaleString(locale)}
                  </td>
                  <td className="mono">{formatDuration(raw?.durationMs)}</td>
                  <td>
                    {raw?.outcome === undefined ? (
                      <Badge>{tr("进行中", "In progress")}</Badge>
                    ) : (
                      <Badge tone={statusTone(raw.outcome)}>
                        {raw.outcome}
                        {raw.errorCode === undefined ? "" : ` · ${raw.errorCode}`}
                      </Badge>
                    )}
                  </td>
                  <td className="mono">{sample.finishReason ?? "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Master-Detail LLM Trace & Live Model Call Inspector.
 */
export function SessionLlmPanel({
  live,
  sessionKey,
  runId,
  maxTokensPerHour,
  executions,
  state,
  persistedSteh,
  driverPacing,
}: {
  readonly live: SessionLiveModel;
  readonly sessionKey: string;
  readonly runId?: string;
  readonly maxTokensPerHour?: number | null;
  readonly executions?: readonly { readonly startedAt?: number }[];
  readonly state?: SessionStateView;
  readonly persistedSteh?: SessionStehTelemetryView;
  readonly driverPacing?: StehDriverPacingInput | null;
}) {
  const locale = useLocale();
  const { api } = useConsole();
  const [subView, setSubView] = useState<"traces" | "live">("traces");
  const [statusFilter, setStatusFilter] = useState<"all" | "success" | "error" | "cancelled">("all");
  const [query, setQuery] = useState(runId ?? "");
  const [paneMode, setPaneMode] = useState<"split" | "input" | "output">("split");
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const detailBodyRef = useRef<HTMLDivElement>(null);

  const traces = useResource(
    (signal) => api.listLlmTraces(sessionKey, 200, { signal }),
    [sessionKey]
  );
  const items = traces.data?.items ?? [];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item: LlmTraceSummaryView) => {
      if (statusFilter !== "all" && item.status !== statusFilter) return false;
      if (q.length === 0) return true;
      return (
        item.model.toLowerCase().includes(q) ||
        item.callId.toLowerCase().includes(q) ||
        (item.runId?.toLowerCase().includes(q) ?? false) ||
        (item.errorMessage?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [items, query, statusFilter]);

  useEffect(() => {
    setQuery(runId ?? "");
  }, [runId]);

  const activeCallId =
    selected !== undefined && filtered.some((item) => item.callId === selected)
      ? selected
      : filtered[0]?.callId;

  useEffect(() => {
    if (detailBodyRef.current !== null) {
      detailBodyRef.current.scrollTop = 0;
    }
  }, [activeCallId]);

  const detail = useResource(
    (signal) =>
      activeCallId === undefined
        ? Promise.resolve(undefined)
        : api.getLlmTrace(sessionKey, activeCallId, { signal }),
    [sessionKey, activeCallId]
  );

  const tokens = tokenSummary(live.modelCalls);
  const steh = useMemo(
    () =>
      stehSummary({
        modelCalls: live.modelCalls,
        toolBatches: live.toolBatches,
        traceSummaries: items,
        executions,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
        driverPacing,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      items,
      executions,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
      driverPacing,
    ]
  );
  const activeSummary = filtered.find((item) => item.callId === activeCallId);

  return (
    <div className="stack view-enter">
      {/* Compact Telemetry & Mode Header */}
      <section className={`panel ${styles.llmHeader}`} aria-label={tr("LLM 用量与视图切换", "LLM usage and view switcher")}>
        <div className={styles.llmStats}>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("本次观察输入 token", "Observed Input Tokens")}</span>
            <strong className="mono">
              {tokens.observedInput.toLocaleString(locale)}
              {maxTokensPerHour !== null && maxTokensPerHour !== undefined && (
                <small className="muted"> / {maxTokensPerHour.toLocaleString(locale)}</small>
              )}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("输出 token", "Output Tokens")}</span>
            <strong className="mono">{tokens.observedOutput.toLocaleString(locale)}</strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("缓存命中率", "Cache Hit Rate")}</span>
            <strong className="mono">
              {tokens.cacheKnown && tokens.hitRate !== undefined
                ? `${(tokens.hitRate * 100).toFixed(1)}%`
                : tr("未知", "Unknown")}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("瞬时 STEH 预估", "Instantaneous STEH")}</span>
            <strong className="mono">
              {steh.instantaneousMegaETokPerHour === undefined
                ? "—"
                : `${steh.instantaneousMegaETokPerHour.toFixed(2)} M/h`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("创建至今平均 STEH", "Session Average STEH")}</span>
            <strong className="mono">
              {steh.averageMegaETokPerHour === undefined
                ? "—"
                : `${steh.averageMegaETokPerHour.toFixed(2)} M/h`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("STEA (单动作)", "STEA (Per Action)")}</span>
            <strong className="mono">
              {steh.steaKiloETokPerAction === undefined
                ? "—"
                : `${steh.steaKiloETokPerAction.toFixed(2)} k/act`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">{tr("缓存平衡 CBI", "Cache Balance CBI")}</span>
            <strong className="mono">
              {steh.epochBalance === undefined
                ? "—"
                : `${steh.epochBalance.balanceIndex.toFixed(2)} (${STEH_BALANCE_ZONE_LABELS[steh.epochBalance.balanceZone]})`}
            </strong>
          </div>
          <div className={styles.kpiSpark}>
            <span className="muted">{tr("输入趋势", "Input Trend")}</span>
            <AreaSparkline
              samples={tokens.samples.flatMap((sample) =>
                sample.input === undefined ? [] : [sample.input]
              )}
            />
          </div>
        </div>
        <div className="toolbar">
          <div className="segmented" role="group" aria-label={tr("LLM 追踪视图", "LLM Trace view")}>
            <button
              type="button"
              aria-pressed={subView === "traces"}
              onClick={() => setSubView("traces")}
            >
              {tr(`调试记录 (${items.length})`, `Trace Logs (${items.length})`)}
            </button>
            <button
              type="button"
              aria-pressed={subView === "live"}
              onClick={() => setSubView("live")}
            >
              {tr(`实时调用流 (${tokens.samples.length})`, `Live Calls (${tokens.samples.length})`)}
            </button>
          </div>
          {subView === "traces" && (
            <button
              className="button sm"
              type="button"
              onClick={traces.reload}
              disabled={traces.loading}
            >
              <IconRefresh size={13} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          )}
        </div>
      </section>

      <section className="panel stack-sm" aria-label={tr("STEH 标准工况等效消耗实时曲线", "Real-time STEH equivalent consumption chart")}>
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>{tr("STEH 实时等效消耗曲线", "Real-Time STEH Equivalent Consumption")}</h2>
            {steh.available && (
              <Badge tone={steh.confidence === "standard" ? "positive" : "info"}>
                {steh.confidence === "standard"
                  ? tr("正式置信", "Standard confidence")
                  : tr("预估收敛中", "Converging estimate")}{" "}
                ·{" "}
                {tr(
                  `${steh.activeWindows} 活跃窗`,
                  `${steh.activeWindows} active ${steh.activeWindows === 1 ? "window" : "windows"}`
                )}{" "}
                ({Math.round(steh.windowMs / 60_000)}m)
              </Badge>
            )}
          </div>
          {(steh.eTokPerCallIqm !== undefined && steh.eTokPerCallIqm > 0 ||
            steh.nonActionMegaETokPerHour !== undefined ||
            steh.subagent !== undefined) && (
            <span className="mono muted" style={{ fontSize: 12 }}>
              {[
                ...(steh.eTokPerCallIqm !== undefined && steh.eTokPerCallIqm > 0
                  ? [
                      tr(
                        `单步 IQM ${steh.eTokPerCallIqm.toLocaleString("zh-CN")} ETok`,
                        `Per-call IQM ${steh.eTokPerCallIqm.toLocaleString("en")} ETok`
                      ),
                    ]
                  : []),
                ...(steh.nonActionMegaETokPerHour !== undefined
                  ? [
                      tr(
                        `无动作 ${steh.nonActionMegaETokPerHour.toFixed(2)} M/h (${steh.nonActionWindows}窗)`,
                        `Non-action ${steh.nonActionMegaETokPerHour.toFixed(2)} M/h (${steh.nonActionWindows}w)`
                      ),
                    ]
                  : []),
                ...(steh.actionQuality?.stepsPerDispatch !== undefined &&
                steh.actionQuality.stepsPerDispatch > 1
                  ? [
                      tr(
                        `批步 ${steh.actionQuality.stepsPerDispatch.toFixed(1)}`,
                        `Steps/disp ${steh.actionQuality.stepsPerDispatch.toFixed(1)}`
                      ),
                    ]
                  : []),
                ...(steh.subagent !== undefined && steh.subagent.eTokShare > 0
                  ? [
                      tr(
                        `子代理 ${(steh.subagent.eTokShare * 100).toFixed(1)}%`,
                        `Subagent ${(steh.subagent.eTokShare * 100).toFixed(1)}%`
                      ),
                    ]
                  : []),
              ].join(" · ")}
            </span>
          )}
        </div>
        <InteractiveAreaChart
          unit="M ETok/h"
          legend={[tr("瞬时预估", "Instantaneous"), tr("平均 STEH", "Average STEH")]}
          secondaryLabel={tr("平均 STEH", "Average STEH")}
          rows={steh.rows}
          dataLabel={tr("STEH 实时消耗", "Real-time STEH")}
          empty={tr(
            "等待模型调用以计算瞬时与平均 STEH 曲线。",
            "Waiting for model calls to compute instantaneous and average STEH curves."
          )}
          accent="sky"
        />
      </section>

      {subView === "live" ? (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>{tr("实时模型调用流", "Live Model Call Stream")}</h2>
            <Badge>
              {tr(
                `本次观察 · ${tokens.samples.length} 次`,
                `Observed · ${tokens.samples.length} ${tokens.samples.length === 1 ? "call" : "calls"}`
              )}
            </Badge>
          </div>
          {tokens.inputUnknown > 0 && (
            <p className="muted">
              {tr(
                `${tokens.inputUnknown} 次调用未上报输入 token。`,
                `${tokens.inputUnknown} ${tokens.inputUnknown === 1 ? "call" : "calls"} did not report input tokens.`
              )}
            </p>
          )}
          <LiveCallsTable live={live} sessionKey={sessionKey} />
        </section>
      ) : (
        <section className={`panel ${styles.llmWorkspace}`} aria-label={tr("调试记录（LLM 输入/输出）", "Trace logs (LLM input/output)")}>
          <aside className={styles.llmRail} aria-label={tr("LLM 调用列表", "LLM call list")}>
            <div className={styles.llmRailControls}>
              <input
                type="search"
                aria-label={tr("筛选 LLM 调用", "Filter LLM calls")}
                placeholder={tr("筛选模型 / Run ID / Call ID…", "Filter by model / Run ID / Call ID…")}
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
              <div className="filter-pills" role="group" aria-label={tr("按状态筛选", "Filter by status")}>
                {(
                  [
                    ["all", tr("全部", "All")],
                    ["success", tr("成功", "Success")],
                    ["error", tr("失败", "Error")],
                    ["cancelled", tr("取消", "Cancelled")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={statusFilter === key}
                    onClick={() => setStatusFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className={styles.llmRailBody}>
              <ErrorNote error={traces.error} />
              {traces.loading && items.length === 0 ? (
                <p className="muted" role="status">{tr("正在读取调试记录…", "Loading trace logs…")}</p>
              ) : filtered.length === 0 ? (
                <div className={styles.railEmpty}>
                  <p className="muted">
                    {items.length === 0
                      ? tr(
                          "没有调试记录。仅在 Session 开启 debug.llmTrace 时记录。",
                          "No trace logs. Recorded only when debug.llmTrace is enabled for the Session."
                        )
                      : tr("没有匹配当前筛选条件的调用。", "No calls match the current filter.")}
                  </p>
                  {(query !== "" || statusFilter !== "all") && (
                    <button
                      className="button sm"
                      type="button"
                      onClick={() => {
                        setQuery("");
                        setStatusFilter("all");
                      }}
                    >
                      {tr("清除筛选", "Clear Filters")}
                    </button>
                  )}
                </div>
              ) : (
                <ol className={styles.traceMasterList}>
                  {filtered.map((item) => {
                    const isSelected = item.callId === activeCallId;
                    return (
                      <li key={item.callId}>
                        <button
                          type="button"
                          className={styles.traceCard}
                          data-selected={isSelected ? "true" : undefined}
                          aria-pressed={isSelected}
                          onClick={() => setSelected(item.callId)}
                        >
                          <div className={styles.traceCardTop}>
                            <strong className="mono">{item.model}</strong>
                            <Badge tone={statusTone(item.status)}>{item.status}</Badge>
                          </div>
                          <div className={styles.traceCardMeta}>
                            <span className="mono">{shortTime(item.atMs)}</span>
                            <span>·</span>
                            <span className="mono">{formatDuration(item.durationMs)}</span>
                            <span>·</span>
                            <span>
                              {tr(
                                `${item.messageCount} 消息 / ${item.toolCount} 工具`,
                                `${item.messageCount} msgs / ${item.toolCount} tools`
                              )}
                            </span>
                          </div>
                          <div className={`mono muted ${styles.traceCardSub}`}>
                            {item.runId ?? item.callId}
                          </div>
                          {item.errorMessage !== undefined && (
                            <div className={styles.traceCardErr}>{item.errorMessage}</div>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </aside>

          <div className={styles.llmDetail} aria-label={tr("LLM 调用详情", "LLM call details")}>
            {activeCallId === undefined ? (
              <div style={{ padding: 24 }}>
                <EmptyState
                  icon={<IconSparkles size={18} />}
                  title={tr("选择一条 LLM 调用查看详情", "Select an LLM call to inspect")}
                  description={tr(
                    "开启 debug.llmTrace 后，所有模型输入消息、工具参数与推理输出将在此实时分栏展示。",
                    "With debug.llmTrace enabled, all model input messages, tool arguments, and reasoning outputs appear here in a split view."
                  )}
                />
              </div>
            ) : (
              <>
                <header className={styles.llmDetailHead}>
                  <div className="stack-sm">
                    <div className={styles.traceRow}>
                      <h3 className="mono">{activeSummary?.model ?? activeCallId}</h3>
                      {activeSummary !== undefined && (
                        <Badge tone={statusTone(activeSummary.status)}>
                          {activeSummary.status}
                        </Badge>
                      )}
                      {activeSummary !== undefined && (
                        <span className="mono muted">
                          {formatDuration(activeSummary.durationMs)} ·{" "}
                          {formatTime(activeSummary.atMs)}
                        </span>
                      )}
                    </div>
                    <div className={styles.traceRow}>
                      <code className="mono">{activeCallId}</code>
                      <CopyButton text={activeCallId} label={tr("复制 ID", "Copy ID")} />
                      {activeSummary?.runId !== undefined && (
                        <a
                          className="button sm text"
                          href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(activeSummary.runId)}`}
                        >
                          <span>{tr(`查看 Run #${activeSummary.runId}`, `View Run #${activeSummary.runId}`)}</span>
                          <IconArrowUpRight size={13} />
                        </a>
                      )}
                    </div>
                  </div>
                  <div className="segmented" role="group" aria-label={tr("详情展示方式", "Detail layout mode")}>
                    <button
                      type="button"
                      aria-pressed={paneMode === "split"}
                      onClick={() => setPaneMode("split")}
                    >
                      {tr("并排对比", "Split View")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={paneMode === "input"}
                      onClick={() => setPaneMode("input")}
                    >
                      {tr("仅输入", "Input Only")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={paneMode === "output"}
                      onClick={() => setPaneMode("output")}
                    >
                      {tr("仅输出", "Output Only")}
                    </button>
                  </div>
                </header>

                <div ref={detailBodyRef} className={styles.llmDetailBody}>
                  <ErrorNote error={detail.error} />
                  {detail.loading && detail.data?.summary.callId !== activeCallId ? (
                    <p className="muted" role="status">{tr("正在读取调用详情…", "Loading call details…")}</p>
                  ) : detail.data !== undefined &&
                    detail.data.summary.callId === activeCallId ? (
                    <div
                      className={styles.traceSplit}
                      data-mode={paneMode}
                    >
                      {paneMode !== "output" && (
                        <TraceMessages input={detail.data.input} />
                      )}
                      {paneMode !== "input" && (
                        <TraceOutput output={detail.data.output} />
                      )}
                    </div>
                  ) : null}
                </div>
              </>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
