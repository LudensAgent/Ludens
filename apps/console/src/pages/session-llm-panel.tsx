import { useEffect, useMemo, useRef, useState } from "react";
import type {
  LlmTraceSummaryView,
  SessionStateView,
  SessionStehTelemetryView,
} from "@ludens/control-plane/api-types";
import { useResource } from "@ludens/console/api/use-resource";
import { AreaSparkline, InteractiveAreaChart } from "@ludens/console/charts";
import { useConsole } from "@ludens/console/console-context";
import { formatJsonSafe, formatTime, shortTime } from "@ludens/console/format";
import { IconArrowUpRight, IconRefresh, IconSparkles } from "@ludens/console/icons";
import {
  STEH_BALANCE_ZONE_LABELS,
  formatDuration,
  statusTone,
  stehSummary,
  tokenSummary,
} from "@ludens/console/pages/session-selectors";
import type { SessionLiveModel } from "@ludens/console/stream/session-model";
import { Badge, CopyButton, EmptyState, ErrorNote, JsonBlock } from "@ludens/console/ui";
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
  const entry = recordOf(input);
  const messages = Array.isArray(entry?.["messages"]) ? entry["messages"] : [];
  const tools = Array.isArray(entry?.["tools"]) ? entry["tools"] : [];
  return (
    <div className={styles.tracePane}>
      <div className={styles.tracePaneHead}>
        <h3>输入消息</h3>
        <Badge>{messages.length} 条</Badge>
      </div>
      {messages.length === 0 && <p className="muted">请求中没有消息。</p>}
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
                <span className={styles.boxLabel}>推理</span>
                <pre className={styles.traceBody}>{reasoning}</pre>
              </div>
            )}
            {formattedContent !== undefined && (
              formattedContent.isJson ? (
                <JsonBlock value={formattedContent.text} label="消息内容" maxHeight="22rem" />
              ) : (
                <pre className={styles.traceBody}>{formattedContent.text}</pre>
              )
            )}
            {calls.map((call, callIndex) => (
              <details key={`${call.name}-${callIndex}`} className={styles.traceNested}>
                <summary>
                  工具调用 <code>{call.name}</code>
                  {call.id !== undefined && <span className="mono muted"> · {call.id}</span>}
                </summary>
                <JsonBlock value={call.args ?? "—"} label="参数" maxHeight="16rem" />
              </details>
            ))}
            {content === undefined && reasoning === undefined && calls.length === 0 && (
              <p className="muted">该消息没有文本或工具调用。</p>
            )}
          </>
        );

        return (
          <article
            key={`${index}-${role}`}
            className={styles.traceMessage}
            data-role={role}
            aria-label={`输入消息 ${index + 1} ${role}`}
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
                  展开系统提示（{content.length.toLocaleString("zh-CN")} 字符）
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
          <summary>工具 Schema（{tools.length} 个）</summary>
          <JsonBlock value={tools} label="tools" maxHeight="22rem" />
        </details>
      )}
    </div>
  );
}

function TraceOutput({ output }: { readonly output: unknown }) {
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
        <h3>模型输出</h3>
        <div className="toolbar">
          {finish !== undefined && <Badge tone="info">{finish}</Badge>}
          {calls.length > 0 && <Badge tone="positive">{calls.length} 个工具调用</Badge>}
        </div>
      </div>

      {usage !== undefined && (
        <div className={styles.usageChips}>
          {inputTokens !== undefined && (
            <Badge>输入 {inputTokens.toLocaleString("zh-CN")}</Badge>
          )}
          {outputTokens !== undefined && (
            <Badge>输出 {outputTokens.toLocaleString("zh-CN")}</Badge>
          )}
          {cacheRead !== undefined && (
            <Badge tone="positive">
              缓存命中 {cacheRead.toLocaleString("zh-CN")}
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
            <Badge tone="warning">想法 / reasoning</Badge>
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
          <p className="muted">该响应没有文本、推理或工具调用。</p>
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
  const tokens = tokenSummary(live.modelCalls);
  if (tokens.samples.length === 0) {
    return (
      <EmptyState
        icon={<IconSparkles size={18} />}
        title="本次观察尚无模型调用"
        description="有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。"
      />
    );
  }
  const callById = new Map(live.modelCalls.map((call) => [call.id, call]));
  const rows = [...tokens.samples].reverse();
  return (
    <div className="stack-sm">
      <p className="muted">
        有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。
      </p>
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">Run / 调用 ID</th>
              <th scope="col">模型</th>
              <th scope="col">输入</th>
              <th scope="col">缓存命中</th>
              <th scope="col">输出</th>
              <th scope="col">耗时</th>
              <th scope="col">结果</th>
              <th scope="col">结束原因</th>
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
                      "未知"
                    ) : (
                      <>
                        {sample.runId === undefined ? (
                          "未知 Run"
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
                    {sample.input === undefined ? "未知" : sample.input.toLocaleString("zh-CN")}
                  </td>
                  <td className="mono">
                    {sample.cacheRead === undefined
                      ? "未知"
                      : `${sample.cacheRead.toLocaleString("zh-CN")}${
                          sample.hitRate === undefined
                            ? ""
                            : ` (${(sample.hitRate * 100).toFixed(0)}%)`
                        }`}
                  </td>
                  <td className="mono">
                    {sample.output === undefined ? "未知" : sample.output.toLocaleString("zh-CN")}
                  </td>
                  <td className="mono">{formatDuration(raw?.durationMs)}</td>
                  <td>
                    {raw?.outcome === undefined ? (
                      <Badge>进行中</Badge>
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
}: {
  readonly live: SessionLiveModel;
  readonly sessionKey: string;
  readonly runId?: string;
  readonly maxTokensPerHour?: number | null;
  readonly executions?: readonly { readonly startedAt?: number }[];
  readonly state?: SessionStateView;
  readonly persistedSteh?: SessionStehTelemetryView;
}) {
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
      }),
    [
      live.modelCalls,
      live.toolBatches,
      items,
      executions,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
    ]
  );
  const activeSummary = filtered.find((item) => item.callId === activeCallId);

  return (
    <div className="stack view-enter">
      {/* Compact Telemetry & Mode Header */}
      <section className={`panel ${styles.llmHeader}`} aria-label="LLM 用量与视图切换">
        <div className={styles.llmStats}>
          <div className={styles.kpiItem}>
            <span className="muted">本次观察输入 token</span>
            <strong className="mono">
              {tokens.observedInput.toLocaleString("zh-CN")}
              {maxTokensPerHour !== null && maxTokensPerHour !== undefined && (
                <small className="muted"> / {maxTokensPerHour.toLocaleString("zh-CN")}</small>
              )}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">输出 token</span>
            <strong className="mono">{tokens.observedOutput.toLocaleString("zh-CN")}</strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">缓存命中率</span>
            <strong className="mono">
              {tokens.cacheKnown && tokens.hitRate !== undefined
                ? `${(tokens.hitRate * 100).toFixed(1)}%`
                : "未知"}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">瞬时 STEH 预估</span>
            <strong className="mono">
              {steh.instantaneousMegaETokPerHour === undefined
                ? "—"
                : `${steh.instantaneousMegaETokPerHour.toFixed(2)} M/h`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">创建至今平均 STEH</span>
            <strong className="mono">
              {steh.averageMegaETokPerHour === undefined
                ? "—"
                : `${steh.averageMegaETokPerHour.toFixed(2)} M/h`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">STEA (单动作)</span>
            <strong className="mono">
              {steh.steaKiloETokPerAction === undefined
                ? "—"
                : `${steh.steaKiloETokPerAction.toFixed(2)} k/act`}
            </strong>
          </div>
          <div className={styles.kpiItem}>
            <span className="muted">缓存平衡 CBI</span>
            <strong className="mono">
              {steh.epochBalance === undefined
                ? "—"
                : `${steh.epochBalance.balanceIndex.toFixed(2)} (${STEH_BALANCE_ZONE_LABELS[steh.epochBalance.balanceZone]})`}
            </strong>
          </div>
          <div className={styles.kpiSpark}>
            <span className="muted">输入趋势</span>
            <AreaSparkline
              samples={tokens.samples.flatMap((sample) =>
                sample.input === undefined ? [] : [sample.input]
              )}
            />
          </div>
        </div>
        <div className="toolbar">
          <div className="segmented" role="group" aria-label="LLM 追踪视图">
            <button
              type="button"
              aria-pressed={subView === "traces"}
              onClick={() => setSubView("traces")}
            >
              调试记录 ({items.length})
            </button>
            <button
              type="button"
              aria-pressed={subView === "live"}
              onClick={() => setSubView("live")}
            >
              实时调用流 ({tokens.samples.length})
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
              <span>刷新</span>
            </button>
          )}
        </div>
      </section>

      <section className="panel stack-sm" aria-label="STEH 标准工况等效消耗实时曲线">
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>STEH 实时等效消耗曲线</h2>
            {steh.available && (
              <Badge tone={steh.confidence === "standard" ? "positive" : "info"}>
                {steh.confidence === "standard" ? "正式置信" : "预估收敛中"} · {steh.activeWindows} 活跃窗
              </Badge>
            )}
          </div>
          {steh.eTokPerCallIqm !== undefined && steh.eTokPerCallIqm > 0 && (
            <span className="mono muted" style={{ fontSize: 12 }}>
              单步 IQM {steh.eTokPerCallIqm.toLocaleString("zh-CN")} ETok
            </span>
          )}
        </div>
        <InteractiveAreaChart
          unit="M ETok/h"
          legend={["瞬时预估", "平均 STEH"]}
          secondaryLabel="平均 STEH"
          rows={steh.rows}
          dataLabel="STEH 实时消耗"
          empty="等待模型调用以计算瞬时与平均 STEH 曲线。"
          accent="sky"
        />
      </section>

      {subView === "live" ? (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>实时模型调用流</h2>
            <Badge>本次观察 · {tokens.samples.length} 次</Badge>
          </div>
          {tokens.inputUnknown > 0 && (
            <p className="muted">{tokens.inputUnknown} 次调用未上报输入 token。</p>
          )}
          <LiveCallsTable live={live} sessionKey={sessionKey} />
        </section>
      ) : (
        <section className={`panel ${styles.llmWorkspace}`} aria-label="调试记录（LLM 输入/输出）">
          <aside className={styles.llmRail} aria-label="LLM 调用列表">
            <div className={styles.llmRailControls}>
              <input
                type="search"
                aria-label="筛选 LLM 调用"
                placeholder="筛选模型 / Run ID / Call ID…"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
              <div className="filter-pills" role="group" aria-label="按状态筛选">
                {(
                  [
                    ["all", "全部"],
                    ["success", "成功"],
                    ["error", "失败"],
                    ["cancelled", "取消"],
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
                <p className="muted" role="status">正在读取调试记录…</p>
              ) : filtered.length === 0 ? (
                <div className={styles.railEmpty}>
                  <p className="muted">
                    {items.length === 0
                      ? "没有调试记录。仅在 Session 开启 debug.llmTrace 时记录。"
                      : "没有匹配当前筛选条件的调用。"}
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
                      清除筛选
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
                              {item.messageCount} 消息 / {item.toolCount} 工具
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

          <div className={styles.llmDetail} aria-label="LLM 调用详情">
            {activeCallId === undefined ? (
              <div style={{ padding: 24 }}>
                <EmptyState
                  icon={<IconSparkles size={18} />}
                  title="选择一条 LLM 调用查看详情"
                  description="开启 debug.llmTrace 后，所有模型输入消息、工具参数与推理输出将在此实时分栏展示。"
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
                      <CopyButton text={activeCallId} label="复制 ID" />
                      {activeSummary?.runId !== undefined && (
                        <a
                          className="button sm text"
                          href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(activeSummary.runId)}`}
                        >
                          <span>查看 Run #{activeSummary.runId}</span>
                          <IconArrowUpRight size={13} />
                        </a>
                      )}
                    </div>
                  </div>
                  <div className="segmented" role="group" aria-label="详情展示方式">
                    <button
                      type="button"
                      aria-pressed={paneMode === "split"}
                      onClick={() => setPaneMode("split")}
                    >
                      并排对比
                    </button>
                    <button
                      type="button"
                      aria-pressed={paneMode === "input"}
                      onClick={() => setPaneMode("input")}
                    >
                      仅输入
                    </button>
                    <button
                      type="button"
                      aria-pressed={paneMode === "output"}
                      onClick={() => setPaneMode("output")}
                    >
                      仅输出
                    </button>
                  </div>
                </header>

                <div ref={detailBodyRef} className={styles.llmDetailBody}>
                  <ErrorNote error={detail.error} />
                  {detail.loading && detail.data?.summary.callId !== activeCallId ? (
                    <p className="muted" role="status">正在读取调用详情…</p>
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
