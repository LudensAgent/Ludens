import { useEffect, useMemo, useState } from "react";
import type {
  SessionStateView,
  SessionStehTelemetryView,
} from "@ludensagent/control-plane/api-types";
import { InteractiveAreaChart, InteractiveBarChart } from "@ludensagent/console/charts";
import { shortTime } from "@ludensagent/console/format";
import { tr, useLocale } from "@ludensagent/console/i18n";
import {
  IconActivity,
  IconArrowUpRight,
  IconClock,
  IconRefresh,
  IconSparkles,
} from "@ludensagent/console/icons";
import {
  LLM_PRICING_PRESETS,
  calculateLlmCost,
  calculateSingleCallCost,
  clearSavedPricing,
  defaultPricingForModel,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  loadSavedPricing,
  savePricing,
  type CurrencyCode,
  type LlmPricingConfig,
} from "@ludensagent/console/pages/llm-cost";
import { compactRunId, stehSummary } from "@ludensagent/console/pages/session-selectors";
import type { SessionLiveModel } from "@ludensagent/console/stream/session-model";
import { Badge, EmptyState } from "@ludensagent/console/ui";
import styles from "./sessions.module.css";

const INT_FMT = new Intl.NumberFormat("zh-CN");

export function SessionUsagePanel({
  sessionKey,
  live,
  state,
  persistedSteh,
  modelHint,
  developerMode = false,
  onRefresh,
}: {
  readonly sessionKey: string;
  readonly live: SessionLiveModel;
  readonly state?: SessionStateView;
  readonly persistedSteh?: SessionStehTelemetryView;
  readonly modelHint?: string;
  readonly developerMode?: boolean;
  readonly onRefresh?: () => void;
}) {
  useLocale();
  const totals = useMemo(
    () => extractSessionTokenTotals(persistedSteh, live.modelCalls, modelHint),
    [persistedSteh, live.modelCalls, modelHint]
  );

  const steh = useMemo(
    () =>
      stehSummary({
        modelCalls: live.modelCalls,
        toolBatches: live.toolBatches,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
      }),
    [live.modelCalls, live.toolBatches, state?.pausedIntervals, state?.offlineIntervals, persistedSteh]
  );

  const [pricing, setPricing] = useState<LlmPricingConfig>(() =>
    loadSavedPricing(totals.modelHint)
  );
  const [chartTab, setChartTab] = useState<"hourly" | "breakdown" | "hitRate">("hourly");
  const [recentPage, setRecentPage] = useState(1);
  const recentPageSize = 10;

  useEffect(() => {
    setRecentPage(1);
  }, [sessionKey]);

  useEffect(() => {
    setPricing((current) =>
      current.presetId === "custom" ? current : loadSavedPricing(totals.modelHint)
    );
  }, [totals.modelHint]);

  const cost = useMemo(
    () => calculateLlmCost(totals, pricing, steh.averageMegaETokPerHour),
    [totals, pricing, steh.averageMegaETokPerHour]
  );

  const updatePricing = (next: LlmPricingConfig) => {
    setPricing(next);
    savePricing(next);
  };

  const applyPreset = (presetId: string) => {
    const preset = LLM_PRICING_PRESETS.find((item) => item.presetId === presetId);
    if (preset === undefined) return;
    updatePricing({
      presetId: preset.presetId,
      currency: preset.currency,
      cacheHitPerMillion: preset.cacheHitPerMillion,
      cacheMissPerMillion: preset.cacheMissPerMillion,
      outputPerMillion: preset.outputPerMillion,
    });
  };

  const updateRate = (
    field: "cacheHitPerMillion" | "cacheMissPerMillion" | "outputPerMillion",
    raw: string
  ) => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) return;
    updatePricing({ ...pricing, presetId: "custom", [field]: parsed });
  };

  const updateCurrency = (currency: CurrencyCode) => {
    updatePricing({ ...pricing, presetId: "custom", currency });
  };

  const totalTokens = totals.inputTokens + totals.outputTokens;
  const hitPct = totalTokens > 0 ? (totals.cacheHitTokens / totalTokens) * 100 : 0;
  const missPct = totalTokens > 0 ? (totals.cacheMissTokens / totalTokens) * 100 : 0;
  const outPct = totalTokens > 0 ? (totals.outputTokens / totalTokens) * 100 : 0;

  const costChartRows = useMemo(
    () =>
      steh.rows.map((row) => ({
        ...row,
        value: Number((row.value * pricing.cacheMissPerMillion).toFixed(4)),
        ...(row.secondary === undefined
          ? {}
          : { secondary: Number((row.secondary * pricing.cacheMissPerMillion).toFixed(4)) }),
      })),
    [steh.rows, pricing.cacheMissPerMillion]
  );

  const breakdownBarRows = useMemo(
    () =>
      totals.source === "empty"
        ? []
        : [
            {
              id: "hit",
              label: "输入 · 缓存命中",
              value: Number(cost.hitCost.toFixed(4)),
            },
            {
              id: "miss",
              label: "输入 · 缓存未命中",
              value: Number(cost.missCost.toFixed(4)),
            },
            {
              id: "out",
              label: "模型输出",
              value: Number(cost.outputCost.toFixed(4)),
            },
          ],
    [totals.source, cost.hitCost, cost.missCost, cost.outputCost]
  );

  const recentHitRateRows = useMemo(
    () =>
      [...totals.recentCalls]
        .reverse()
        .filter((call) => call.inputTokens > 0)
        .map((call) => ({
          id: call.id,
          label: shortTime(call.at),
          value: Number(((call.cacheHitTokens / call.inputTokens) * 100).toFixed(1)),
        })),
    [totals.recentCalls]
  );

  const avgCostPerCall =
    totals.callCount > 0 ? cost.totalCost / totals.callCount : undefined;
  const savedPct =
    cost.uncachedCost > 0 ? (cost.savedByCache / cost.uncachedCost) * 100 : undefined;

  const currencySymbol = pricing.currency === "USD" ? "$" : "¥";

  return (
    <div className="stack view-enter" aria-label="LLM 费用与 Token 统计">
      {/* Light-weight telemetry notice */}
      <div className="note" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <span>
          <strong>{tr("仅统计 Token 消耗与参考费用", "Token & Cost Totals Only")}</strong>
          {tr(
            "：本页基于轻量级用量统计计算，不记录完整提示词与模型回复，不会额外占用磁盘空间。",
            ": Computed from lightweight token counters without storing full prompts or model replies."
          )}
          {totals.modelHint !== undefined && (
            <>
              {" "}{tr("当前检测模型：", "Detected model: ")}<code>{totals.modelHint}</code>
            </>
          )}
        </span>
        <div className="toolbar">
          {developerMode && (
            <a
              className="button sm text"
              href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=llm`}
            >
              <span>{tr("开发者：LLM 追踪", "Dev: LLM Trace")}</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
          {onRefresh !== undefined && (
            <button className="button sm" type="button" onClick={onRefresh}>
              <IconRefresh size={13} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          )}
        </div>
      </div>

      {/* 4-Metric KPI Strip */}
      <section className="kpi-strip" aria-label={tr("LLM 费用摘要", "LLM Cost Summary")}>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconSparkles size={14} />
            <span>{tr("参考预估总费用", "Estimated Total Cost")}</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{formatCurrency(cost.totalCost, cost.currency)}</strong>
            {cost.savedByCache > 0.005 && (
              <span className="delta-pill" data-tone="positive">
                {tr("缓存省", "Saved")} {formatCurrency(cost.savedByCache, cost.currency)}
              </span>
            )}
          </div>
          <small className="kpi-cell-sub">
            {cost.hourlyCost !== undefined
              ? tr(
                  `约 ${formatCurrency(cost.hourlyCost, cost.currency)}/时 · 挂机 8h 约 ${formatCurrency(cost.hourlyCost * 8, cost.currency)}`,
                  `~${formatCurrency(cost.hourlyCost, cost.currency)}/h · 8h est. ${formatCurrency(cost.hourlyCost * 8, cost.currency)}`
                )
              : tr("等待足够采样以估算每小时费用", "Waiting for samples to estimate hourly rate")}
          </small>
        </div>

        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconActivity size={14} />
            <span>{tr("总输入 Token", "Total Input Tokens")}</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{formatCompactTokens(totals.inputTokens)}</strong>
            {totals.hitRate !== undefined && (
              <span className="delta-pill" data-tone="positive">
                {tr("命中", "Hit")} {(totals.hitRate * 100).toFixed(1)}%
              </span>
            )}
          </div>
          <small className="kpi-cell-sub mono">
            {tr("命中", "Hit")} {formatCompactTokens(totals.cacheHitTokens)} · {tr("未命中", "Miss")}{" "}
            {formatCompactTokens(totals.cacheMissTokens)}
          </small>
        </div>

        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconClock size={14} />
            <span>{tr("总输出 Token", "Total Output Tokens")}</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{formatCompactTokens(totals.outputTokens)}</strong>
            <span className="delta-pill" data-tone="info">
              {INT_FMT.format(totals.callCount)} {tr("次调用", "calls")}
            </span>
          </div>
          <small className="kpi-cell-sub">
            {avgCostPerCall !== undefined
              ? tr(
                  `单次调用均价 ${formatCurrency(avgCostPerCall, cost.currency)}${totals.windowCount > 0 ? ` · ${totals.windowCount} 个统计窗` : ""}`,
                  `Avg ${formatCurrency(avgCostPerCall, cost.currency)} / call${totals.windowCount > 0 ? ` · ${totals.windowCount} windows` : ""}`
                )
              : tr("按当前会话观测统计", "Based on current session telemetry")}
          </small>
        </div>

        <div className="kpi-cell">
          {developerMode ? (
            <>
              <div className="kpi-cell-head">
                <IconSparkles size={14} />
                <span>{tr("等效消耗速率（STEH）", "Equivalent Rate (STEH)")}</span>
              </div>
              <div className="kpi-cell-val">
                <strong className="mono">
                  {steh.averageMegaETokPerHour === undefined
                    ? "—"
                    : `${steh.averageMegaETokPerHour.toFixed(2)} M/h`}
                </strong>
                {steh.instantaneousMegaETokPerHour !== undefined && (
                  <span className="delta-pill" data-tone="neutral">
                    {tr("瞬时", "Inst")} {steh.instantaneousMegaETokPerHour.toFixed(2)} M/h
                  </span>
                )}
              </div>
              <small className="kpi-cell-sub mono">
                {tr("累计等效", "Total")} {formatCompactTokens(totals.totalETok)} ETok
              </small>
            </>
          ) : (
            <>
              <div className="kpi-cell-head">
                <IconSparkles size={14} />
                <span>{tr("预估每小时费用", "Estimated Hourly Cost")}</span>
              </div>
              <div className="kpi-cell-val">
                <strong className="mono">
                  {cost.hourlyCost === undefined
                    ? "—"
                    : `${formatCurrency(cost.hourlyCost, cost.currency)}/${tr("时", "h")}`}
                </strong>
                {savedPct !== undefined && savedPct > 0.5 && (
                  <span className="delta-pill" data-tone="positive">
                    {tr("缓存省", "Cache saved")} {savedPct.toFixed(1)}%
                  </span>
                )}
              </div>
              <small className="kpi-cell-sub">
                {cost.hourlyCost !== undefined
                  ? tr(
                      `按当前速率，挂机 8 小时约 ${formatCurrency(cost.hourlyCost * 8, cost.currency)}`,
                      `At current pace, 8h run ≈ ${formatCurrency(cost.hourlyCost * 8, cost.currency)}`
                    )
                  : tr("等待足够采样后自动估算小时费用", "Waiting for samples to estimate hourly cost")}
              </small>
            </>
          )}
        </div>
      </section>

      {/* Equal-Height Breakdown + Pricing Config */}
      <div className={styles.bottomGrid}>
        <section className="panel stack" aria-label="Token 构成与费用明细">
          <div className={styles.sectionHead}>
            <h2>Token 构成与费用明细</h2>
            <Badge tone={totals.source === "empty" ? "neutral" : "info"}>
              {totals.source === "persisted_exact"
                ? "全量历史汇总"
                : totals.source === "live_only"
                  ? "本次观测汇总"
                  : totals.source === "etok_only"
                    ? developerMode ? "等效 Token 估算" : "轻量统计估算"
                    : "暂无消耗"}
            </Badge>
          </div>

          {totals.source === "empty" ? (
            <EmptyState
              icon={<IconSparkles size={18} />}
              title="暂无模型消耗记录"
              description="Session 启动并执行模型决策后，这里会自动统计 Token 用量与参考费用，无需开启 LLM 调试日志。"
            />
          ) : (
            <>
              <div className={styles.usageMixBar} aria-label="Token 构成比例">
                {hitPct > 0 && (
                  <span
                    className={styles.usageSegHit}
                    style={{ width: `${hitPct}%` }}
                    title={`缓存命中 ${hitPct.toFixed(1)}%`}
                  />
                )}
                {missPct > 0 && (
                  <span
                    className={styles.usageSegMiss}
                    style={{ width: `${missPct}%` }}
                    title={`缓存未命中 ${missPct.toFixed(1)}%`}
                  />
                )}
                {outPct > 0 && (
                  <span
                    className={styles.usageSegOut}
                    style={{ width: `${outPct}%` }}
                    title={`模型输出 ${outPct.toFixed(1)}%`}
                  />
                )}
              </div>

              <div className={styles.usageLegend}>
                <span>
                  <i className={styles.usageDotHit} /> 缓存命中 ({hitPct.toFixed(1)}%)
                </span>
                <span>
                  <i className={styles.usageDotMiss} /> 缓存未命中 ({missPct.toFixed(1)}%)
                </span>
                <span>
                  <i className={styles.usageDotOut} /> 输出 ({outPct.toFixed(1)}%)
                </span>
              </div>

              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">计费项</th>
                      <th scope="col">Token 数量</th>
                      <th scope="col">参考单价 (/1M)</th>
                      <th scope="col">预估小计</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>输入 · 缓存命中</td>
                      <td className="mono">{INT_FMT.format(totals.cacheHitTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.cacheHitPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.hitCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td>输入 · 缓存未命中</td>
                      <td className="mono">{INT_FMT.format(totals.cacheMissTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.cacheMissPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.missCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td>模型输出</td>
                      <td className="mono">{INT_FMT.format(totals.outputTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.outputPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.outputCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td><strong>合计</strong></td>
                      <td className="mono"><strong>{INT_FMT.format(totalTokens)}</strong></td>
                      <td className="muted">—</td>
                      <td className="mono">
                        <strong>{formatCurrency(cost.totalCost, cost.currency)}</strong>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {cost.savedByCache > 0.005 && (
                <p className="note" style={{ marginTop: "auto" }}>
                  若无前缀缓存，同等输入量预计需{" "}
                  <strong className="mono">
                    {formatCurrency(cost.uncachedCost, cost.currency)}
                  </strong>
                  ；当前缓存命中为您节省约{" "}
                  <strong className="mono">
                    {formatCurrency(cost.savedByCache, cost.currency)}
                  </strong>
                  {savedPct !== undefined && `（省 ${savedPct.toFixed(1)}%）`}。
                </p>
              )}
            </>
          )}
        </section>

        <section className="panel stack" aria-label="参考计费单价配置">
          <div className={styles.sectionHead}>
            <h2>参考计费单价（每百万 Token）</h2>
            <div className="segmented" role="group" aria-label="货币单位">
              <button
                type="button"
                aria-pressed={pricing.currency === "CNY"}
                onClick={() => updateCurrency("CNY")}
              >
                人民币 ¥
              </button>
              <button
                type="button"
                aria-pressed={pricing.currency === "USD"}
                onClick={() => updateCurrency("USD")}
              >
                美元 $
              </button>
            </div>
          </div>

          <label className="field">
            <span>价格预设</span>
            <select
              aria-label="计费价格预设"
              value={
                LLM_PRICING_PRESETS.some((p) => p.presetId === pricing.presetId)
                  ? pricing.presetId
                  : "custom"
              }
              onChange={(event) => {
                if (event.currentTarget.value !== "custom") {
                  applyPreset(event.currentTarget.value);
                }
              }}
            >
              {LLM_PRICING_PRESETS.map((preset) => (
                <option key={preset.presetId} value={preset.presetId}>
                  {preset.label}
                </option>
              ))}
              {pricing.presetId === "custom" && (
                <option value="custom">自定义单价</option>
              )}
            </select>
            <small className="muted">
              {LLM_PRICING_PRESETS.find((p) => p.presetId === pricing.presetId)?.note ??
                "已使用自定义单价；该配置保存在浏览器本地，并同步用于总览页汇总。"}
            </small>
          </label>

          <div className={styles.pricingInputs}>
            <label className="field">
              <span>缓存命中 ({currencySymbol}/M)</span>
              <input
                type="number"
                min={0}
                step={0.01}
                value={pricing.cacheHitPerMillion}
                onChange={(event) =>
                  updateRate("cacheHitPerMillion", event.currentTarget.value)
                }
              />
            </label>
            <label className="field">
              <span>缓存未命中 ({currencySymbol}/M)</span>
              <input
                type="number"
                min={0}
                step={0.05}
                value={pricing.cacheMissPerMillion}
                onChange={(event) =>
                  updateRate("cacheMissPerMillion", event.currentTarget.value)
                }
              />
            </label>
            <label className="field">
              <span>模型输出 ({currencySymbol}/M)</span>
              <input
                type="number"
                min={0}
                step={0.1}
                value={pricing.outputPerMillion}
                onChange={(event) =>
                  updateRate("outputPerMillion", event.currentTarget.value)
                }
              />
            </label>
          </div>

          <div className="toolbar" style={{ marginTop: "auto" }}>
            <button
              type="button"
              className="button sm"
              onClick={() => {
                clearSavedPricing();
                setPricing(defaultPricingForModel(totals.modelHint));
              }}
            >
              恢复模型默认单价
            </button>
          </div>
          <small className="muted">
            费用按服务商公开单价与本地统计 Token 估算，实际扣费以 API 账单（含峰谷时段折扣）为准。
          </small>
        </section>
      </div>

      {/* Multi-view Cost & Cache Charts */}
      <section className="panel stack-sm" aria-label="LLM 费用与缓存图表">
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>
              {chartTab === "hourly"
                ? "每小时参考费用趋势"
                : chartTab === "breakdown"
                  ? "分项费用构成对比"
                  : "近期单次调用缓存命中率"}
            </h2>
            {chartTab === "hourly" && steh.available && (
              <Badge tone={steh.confidence === "standard" ? "positive" : "info"}>
                {steh.activeWindows} 个活跃窗
              </Badge>
            )}
          </div>
          <div className="segmented" role="group" aria-label="费用图表切换">
            <button
              type="button"
              aria-pressed={chartTab === "hourly"}
              onClick={() => setChartTab("hourly")}
            >
              每小时费用
            </button>
            <button
              type="button"
              aria-pressed={chartTab === "breakdown"}
              onClick={() => setChartTab("breakdown")}
            >
              费用构成
            </button>
            <button
              type="button"
              aria-pressed={chartTab === "hitRate"}
              onClick={() => setChartTab("hitRate")}
            >
              缓存命中率
            </button>
          </div>
        </div>
        {chartTab === "hourly" ? (
          <InteractiveAreaChart
            unit={`${currencySymbol}/h`}
            legend={["瞬时每小时费用", "平均每小时费用"]}
            secondaryLabel="平均每小时费用"
            rows={costChartRows}
            dataLabel="LLM 每小时参考费用"
            empty="等待模型调用以生成每小时费用趋势。"
            accent="sky"
          />
        ) : chartTab === "breakdown" ? (
          <InteractiveBarChart
            unit={currencySymbol}
            legend={[]}
            rows={breakdownBarRows}
            dataLabel="分项预估费用"
            empty="暂无分项费用数据。"
            accent="lavender"
          />
        ) : (
          <InteractiveAreaChart
            unit="%"
            legend={["单次输入缓存命中率"]}
            rows={recentHitRateRows}
            dataLabel="单次调用缓存命中率"
            empty="等待新的模型调用以展示近期缓存命中率波动。"
            accent="sky"
          />
        )}
      </section>

      {/* Lightweight Recent Token Summary (No prompt / response content) */}
      <section className="panel stack-sm" aria-label="近期调用 Token 摘要">
        <div className={styles.sectionHead}>
          <h2>近期调用 Token 摘要</h2>
          <Badge>{totals.recentCalls.length} 条最新采样</Badge>
        </div>
        {totals.recentCalls.length === 0 ? (
          <EmptyState
            icon={<IconSparkles size={18} />}
            title="暂无近期调用 Token 采样"
            description="新的模型调用完成后，这里只展示时间、Token 数与单次预估费用，不保存对话原文。"
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">所属 Run</th>
                  <th scope="col">输入 Token</th>
                  <th scope="col">缓存命中</th>
                  <th scope="col">输出 Token</th>
                  <th scope="col">单次预估</th>
                </tr>
              </thead>
              <tbody>
                {totals.recentCalls
                  .slice(
                    (Math.min(recentPage, Math.max(1, Math.ceil(totals.recentCalls.length / recentPageSize))) - 1) * recentPageSize,
                    Math.min(recentPage, Math.max(1, Math.ceil(totals.recentCalls.length / recentPageSize))) * recentPageSize
                  )
                  .map((call) => {
                  const callCost = calculateSingleCallCost(call, pricing);
                  const pct =
                    call.inputTokens > 0
                      ? `${Math.round((call.cacheHitTokens / call.inputTokens) * 100)}%`
                      : "—";
                  return (
                    <tr key={call.id}>
                      <td className="mono">{shortTime(call.at)}</td>
                      <td className="mono">
                        {call.runId === undefined ? (
                          <span className="muted">—</span>
                        ) : (
                          <a
                            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(call.runId)}`}
                          >
                            {compactRunId(call.runId)}
                          </a>
                        )}
                      </td>
                      <td className="mono">{INT_FMT.format(call.inputTokens)}</td>
                      <td className="mono">
                        {INT_FMT.format(call.cacheHitTokens)}{" "}
                        <span className="muted">({pct})</span>
                      </td>
                      <td className="mono">{INT_FMT.format(call.outputTokens)}</td>
                      <td className="mono">{formatCurrency(callCost, cost.currency)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {totals.recentCalls.length > recentPageSize && (() => {
              const totalPages = Math.max(1, Math.ceil(totals.recentCalls.length / recentPageSize));
              const safePage = Math.min(Math.max(1, recentPage), totalPages);
              return (
                <div className={styles.paginationBar} role="navigation" aria-label="近期调用分页">
                  <span className={styles.paginationInfo}>
                    第 <span className="mono">{safePage} / {totalPages}</span> 页 · 共{" "}
                    <strong className="mono">{totals.recentCalls.length}</strong> 条
                  </span>
                  <div className={styles.paginationButtons}>
                    <button
                      type="button"
                      className="button sm"
                      disabled={safePage <= 1}
                      onClick={() => setRecentPage(safePage - 1)}
                    >
                      上一页
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={safePage >= totalPages}
                      onClick={() => setRecentPage(safePage + 1)}
                    >
                      下一页
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        )}
      </section>
    </div>
  );
}
