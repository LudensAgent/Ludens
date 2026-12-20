import { useEffect, useMemo, useState } from "react";
import type {
  SessionStateView,
  SessionStehTelemetryView,
  TokenUsageBucketMinutesView,
} from "@ludensagent/control-plane/api-types";
import { useResource } from "@ludensagent/web/api/use-resource";
import { InteractiveAreaChart, InteractiveBarChart } from "@ludensagent/web/charts";
import { useConsole } from "@ludensagent/web/console-context";
import { shortTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconActivity,
  IconArrowUpRight,
  IconClock,
  IconRefresh,
  IconSparkles,
} from "@ludensagent/web/icons";
import {
  LLM_PRICING_PRESETS,
  TOKEN_USAGE_GRANULARITIES,
  buildTokenBucketChartSeries,
  calculateLlmCost,
  calculateSingleCallCost,
  clearSavedPricing,
  defaultPricingForModel,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  formatGranularityLabel,
  loadSavedPricing,
  savePricing,
  tokenUsageRangeFromMs,
  tokenUsageTotalsToSessionTotals,
  type CurrencyCode,
  type LlmPricingConfig,
  type TokenUsageRangeKey,
} from "@ludensagent/web/pages/llm-cost";
import {
  compactRunId,
  stehSummary,
  type StehDriverPacingInput,
} from "@ludensagent/web/pages/session-selectors";
import type { SessionLiveModel } from "@ludensagent/web/stream/session-model";
import { Badge, EmptyState } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

const INT_FMT = new Intl.NumberFormat("zh-CN");

export function SessionUsagePanel({
  sessionKey,
  live,
  state,
  persistedSteh,
  driverPacing,
  modelHint,
  developerMode = false,
  onRefresh,
}: {
  readonly sessionKey: string;
  readonly live: SessionLiveModel;
  readonly state?: SessionStateView;
  readonly persistedSteh?: SessionStehTelemetryView;
  readonly driverPacing?: StehDriverPacingInput | null;
  readonly modelHint?: string;
  readonly developerMode?: boolean;
  readonly onRefresh?: () => void;
}) {
  const locale = useLocale();
  const { api } = useConsole();
  const [usageRange, setUsageRange] = useState<TokenUsageRangeKey>("all");
  const [selectedGranularity, setSelectedGranularity] =
    useState<TokenUsageBucketMinutesView | null>(null);

  const tokenUsageRes = useResource(
    (signal) => {
      const fromMs = tokenUsageRangeFromMs(usageRange);
      return api.getTokenUsage(
        {
          scope: "session",
          sessionKey,
          ...(fromMs === undefined ? {} : { fromMs }),
          ...(selectedGranularity === null
            ? {}
            : { granularityMinutes: selectedGranularity }),
        },
        { signal }
      );
    },
    [sessionKey, usageRange, selectedGranularity]
  );

  const serverUsage = tokenUsageRes.data ?? null;
  const effectiveGranularity: TokenUsageBucketMinutesView =
    selectedGranularity ?? serverUsage?.granularityMinutes ?? 60;
  const serverEnabled = serverUsage?.enabled ?? true;

  const stehTotals = useMemo(
    () => extractSessionTokenTotals(persistedSteh, live.modelCalls, modelHint),
    [persistedSteh, live.modelCalls, modelHint]
  );

  const totals = useMemo(() => {
    if (
      serverUsage !== null &&
      (serverUsage.totals.callCount > 0 || serverUsage.buckets.length > 0)
    ) {
      return tokenUsageTotalsToSessionTotals(serverUsage.totals, {
        modelHint: serverUsage.byModel[0]?.model ?? stehTotals.modelHint,
        recentCalls: stehTotals.recentCalls,
        windowCount: stehTotals.windowCount,
        totalETok: stehTotals.totalETok,
      });
    }
    return stehTotals;
  }, [serverUsage, stehTotals]);

  const steh = useMemo(
    () =>
      stehSummary({
        modelCalls: live.modelCalls,
        toolBatches: live.toolBatches,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
        driverPacing,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
      driverPacing,
    ]
  );

  const [pricing, setPricing] = useState<LlmPricingConfig>(() =>
    loadSavedPricing(totals.modelHint)
  );
  const [chartTab, setChartTab] = useState<
    "bucketTokens" | "bucketCost" | "breakdown" | "hitRate"
  >("bucketTokens");
  const [recentPage, setRecentPage] = useState(1);
  const recentPageSize = 10;

  useEffect(() => {
    setRecentPage(1);
    setSelectedGranularity(null);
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

  const bucketSeries = useMemo(
    () =>
      serverUsage === null
        ? { tokenRows: [], costRows: [], hitRateRows: [] }
        : buildTokenBucketChartSeries(serverUsage.buckets, pricing, usageRange),
    [serverUsage, pricing, usageRange]
  );

  const costChartRows = useMemo(() => {
    if (bucketSeries.costRows.length > 0) {
      return [...bucketSeries.costRows];
    }
    return steh.rows.map((row) => ({
      ...row,
      value: Number((row.value * pricing.cacheMissPerMillion).toFixed(4)),
      ...(row.secondary === undefined
        ? {}
        : { secondary: Number((row.secondary * pricing.cacheMissPerMillion).toFixed(4)) }),
    }));
  }, [bucketSeries.costRows, steh.rows, pricing.cacheMissPerMillion]);

  const breakdownBarRows = useMemo(
    () =>
      totals.source === "empty"
        ? []
        : [
            {
              id: "hit",
              label: tr("输入 · 缓存命中", "Input · Cache Hit"),
              value: Number(cost.hitCost.toFixed(4)),
            },
            {
              id: "miss",
              label: tr("输入 · 缓存未命中", "Input · Cache Miss"),
              value: Number(cost.missCost.toFixed(4)),
            },
            {
              id: "out",
              label: tr("模型输出", "Output"),
              value: Number(cost.outputCost.toFixed(4)),
            },
          ],
    [locale, totals.source, cost.hitCost, cost.missCost, cost.outputCost]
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
    <div className="stack view-enter" aria-label={tr("LLM 费用与 Token 统计", "LLM Cost & Token Usage")}>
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
          <a className="button sm text" href="#/settings">
            <span>{tr("分桶设置", "Bucket Settings")}</span>
          </a>
          {developerMode && (
            <a
              className="button sm text"
              href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=llm`}
            >
              <span>{tr("开发者：LLM 追踪", "Dev: LLM Trace")}</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
          <button
            className="button sm"
            type="button"
            onClick={() => {
              tokenUsageRes.reload();
              onRefresh?.();
            }}
          >
            <IconRefresh size={13} />
            <span>{tr("刷新", "Refresh")}</span>
          </button>
        </div>
      </div>

      {!serverEnabled && (
        <div className="note" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <span>
            {tr(
              "Token 分桶统计当前已在设置中关闭（仍显示已保存的历史统计与本次实时采样）。",
              "Token bucket statistics are currently disabled in Settings (historical data and live session telemetry still shown)."
            )}
          </span>
          <a className="button sm text" href="#/settings">
            <span>{tr("前往设置开启", "Enable in Settings")}</span>
            <IconArrowUpRight size={13} />
          </a>
        </div>
      )}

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
        <section className="panel stack" aria-label={tr("Token 构成与费用明细", "Token Mix & Cost Breakdown")}>
          <div className={styles.sectionHead}>
            <h2>{tr("Token 构成与费用明细", "Token Mix & Cost Breakdown")}</h2>
            <Badge tone={totals.source === "empty" ? "neutral" : "info"}>
              {totals.source === "persisted_exact"
                ? tr("全量历史汇总", "Full History")
                : totals.source === "live_only"
                  ? tr("本次观测汇总", "Live Session")
                  : totals.source === "etok_only"
                    ? developerMode
                      ? tr("等效 Token 估算", "ETok Estimate")
                      : tr("轻量统计估算", "Lightweight Estimate")
                    : tr("暂无消耗", "No Usage")}
            </Badge>
          </div>

          {totals.source === "empty" ? (
            <EmptyState
              icon={<IconSparkles size={18} />}
              title={tr("暂无模型消耗记录", "No model usage recorded")}
              description={tr(
                "Session 启动并执行模型决策后，这里会自动统计 Token 用量与参考费用，无需开启 LLM 调试日志。",
                "Token usage and estimated cost will appear here automatically once the session starts making model calls, without needing LLM debug logs."
              )}
            />
          ) : (
            <>
              <div className={styles.usageMixBar} aria-label={tr("Token 构成比例", "Token Mix Ratio")}>
                {hitPct > 0 && (
                  <span
                    className={styles.usageSegHit}
                    style={{ width: `${hitPct}%` }}
                    title={tr(`缓存命中 ${hitPct.toFixed(1)}%`, `Cache Hit ${hitPct.toFixed(1)}%`)}
                  />
                )}
                {missPct > 0 && (
                  <span
                    className={styles.usageSegMiss}
                    style={{ width: `${missPct}%` }}
                    title={tr(`缓存未命中 ${missPct.toFixed(1)}%`, `Cache Miss ${missPct.toFixed(1)}%`)}
                  />
                )}
                {outPct > 0 && (
                  <span
                    className={styles.usageSegOut}
                    style={{ width: `${outPct}%` }}
                    title={tr(`模型输出 ${outPct.toFixed(1)}%`, `Output ${outPct.toFixed(1)}%`)}
                  />
                )}
              </div>

              <div className={styles.usageLegend}>
                <span>
                  <i className={styles.usageDotHit} /> {tr(`缓存命中 (${hitPct.toFixed(1)}%)`, `Cache Hit (${hitPct.toFixed(1)}%)`)}
                </span>
                <span>
                  <i className={styles.usageDotMiss} /> {tr(`缓存未命中 (${missPct.toFixed(1)}%)`, `Cache Miss (${missPct.toFixed(1)}%)`)}
                </span>
                <span>
                  <i className={styles.usageDotOut} /> {tr(`输出 (${outPct.toFixed(1)}%)`, `Output (${outPct.toFixed(1)}%)`)}
                </span>
              </div>

              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">{tr("计费项", "Line Item")}</th>
                      <th scope="col">{tr("Token 数量", "Tokens")}</th>
                      <th scope="col">{tr("参考单价 (/1M)", "Unit Price (/1M)")}</th>
                      <th scope="col">{tr("预估小计", "Est. Subtotal")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{tr("输入 · 缓存命中", "Input · Cache Hit")}</td>
                      <td className="mono">{INT_FMT.format(totals.cacheHitTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.cacheHitPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.hitCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td>{tr("输入 · 缓存未命中", "Input · Cache Miss")}</td>
                      <td className="mono">{INT_FMT.format(totals.cacheMissTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.cacheMissPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.missCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td>{tr("模型输出", "Output")}</td>
                      <td className="mono">{INT_FMT.format(totals.outputTokens)}</td>
                      <td className="mono">
                        {currencySymbol}
                        {pricing.outputPerMillion}
                      </td>
                      <td className="mono">{formatCurrency(cost.outputCost, cost.currency)}</td>
                    </tr>
                    <tr>
                      <td><strong>{tr("合计", "Total")}</strong></td>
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
                  {tr("若无前缀缓存，同等输入量预计需 ", "Without prefix caching, the same input would cost ~")}
                  <strong className="mono">
                    {formatCurrency(cost.uncachedCost, cost.currency)}
                  </strong>
                  {tr("；当前缓存命中为您节省约 ", "; cache hits saved ~")}
                  <strong className="mono">
                    {formatCurrency(cost.savedByCache, cost.currency)}
                  </strong>
                  {savedPct !== undefined && tr(`（省 ${savedPct.toFixed(1)}%）`, ` (${savedPct.toFixed(1)}% saved)`)}
                  {tr("。", ".")}
                </p>
              )}
            </>
          )}
        </section>

        <section className="panel stack" aria-label={tr("参考计费单价配置", "Reference Pricing Configuration")}>
          <div className={styles.sectionHead}>
            <h2>{tr("参考计费单价（每百万 Token）", "Reference Pricing (per 1M Tokens)")}</h2>
            <div className="segmented" role="group" aria-label={tr("货币单位", "Currency")}>
              <button
                type="button"
                aria-pressed={pricing.currency === "CNY"}
                onClick={() => updateCurrency("CNY")}
              >
                {tr("人民币 ¥", "CNY ¥")}
              </button>
              <button
                type="button"
                aria-pressed={pricing.currency === "USD"}
                onClick={() => updateCurrency("USD")}
              >
                {tr("美元 $", "USD $")}
              </button>
            </div>
          </div>

          <label className="field">
            <span>{tr("价格预设", "Pricing Preset")}</span>
            <select
              aria-label={tr("计费价格预设", "Pricing Preset")}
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
                <option value="custom">{tr("自定义单价", "Custom Pricing")}</option>
              )}
            </select>
            <small className="muted">
              {LLM_PRICING_PRESETS.find((p) => p.presetId === pricing.presetId)?.note ??
                tr(
                  "已使用自定义单价；该配置保存在浏览器本地，并同步用于总览页汇总。",
                  "Using custom pricing; saved locally in your browser and shared with the Overview summary."
                )}
            </small>
          </label>

          <div className={styles.pricingInputs}>
            <label className="field">
              <span>{tr(`缓存命中 (${currencySymbol}/M)`, `Cache Hit (${currencySymbol}/M)`)}</span>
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
              <span>{tr(`缓存未命中 (${currencySymbol}/M)`, `Cache Miss (${currencySymbol}/M)`)}</span>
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
              <span>{tr(`模型输出 (${currencySymbol}/M)`, `Output (${currencySymbol}/M)`)}</span>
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
              {tr("恢复模型默认单价", "Reset to Model Defaults")}
            </button>
          </div>
          <small className="muted">
            {tr(
              "费用按服务商公开单价与本地统计 Token 估算，实际扣费以 API 账单（含峰谷时段折扣）为准。",
              "Estimated from public provider rates and local token counts; actual charges follow your API bill (including off-peak discounts)."
            )}
          </small>
        </section>
      </div>

      {/* Multi-view Time-Bucketed Token, Cost & Cache Charts */}
      <section className="panel stack-sm" aria-label={tr("LLM 分桶趋势与缓存图表", "LLM Bucketed Usage & Cache Charts")}>
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>
              {chartTab === "bucketTokens"
                ? tr(
                    `Token 分桶消耗趋势（${formatGranularityLabel(effectiveGranularity)}）`,
                    `Bucketed Token Usage (${formatGranularityLabel(effectiveGranularity)})`
                  )
                : chartTab === "bucketCost"
                  ? tr(
                      `参考费用分桶趋势（${formatGranularityLabel(effectiveGranularity)}）`,
                      `Bucketed Cost Trend (${formatGranularityLabel(effectiveGranularity)})`
                    )
                  : chartTab === "breakdown"
                    ? tr("分项费用构成对比", "Cost Breakdown")
                    : tr("缓存命中率趋势", "Cache Hit Rate Trend")}
            </h2>
            {bucketSeries.tokenRows.length > 0 && (
              <Badge tone="info">
                {tr(
                  `${bucketSeries.tokenRows.length} 个时间桶`,
                  `${bucketSeries.tokenRows.length} buckets`
                )}
              </Badge>
            )}
          </div>
          <div className="segmented" role="group" aria-label={tr("费用图表切换", "Chart View")}>
            <button
              type="button"
              aria-pressed={chartTab === "bucketTokens"}
              onClick={() => setChartTab("bucketTokens")}
            >
              {tr("Token 趋势", "Tokens")}
            </button>
            <button
              type="button"
              aria-pressed={chartTab === "bucketCost"}
              onClick={() => setChartTab("bucketCost")}
            >
              {tr("费用趋势", "Cost")}
            </button>
            <button
              type="button"
              aria-pressed={chartTab === "breakdown"}
              onClick={() => setChartTab("breakdown")}
            >
              {tr("费用构成", "Breakdown")}
            </button>
            <button
              type="button"
              aria-pressed={chartTab === "hitRate"}
              onClick={() => setChartTab("hitRate")}
            >
              {tr("缓存命中率", "Hit Rate")}
            </button>
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px 12px" }}>
          <div className="segmented" role="group" aria-label={tr("时间范围", "Time Range")}>
            {(["1h", "24h", "7d", "30d", "all"] as const).map((rangeKey) => (
              <button
                key={rangeKey}
                type="button"
                aria-pressed={usageRange === rangeKey}
                onClick={() => setUsageRange(rangeKey)}
              >
                {rangeKey === "all" ? tr("全部", "All") : rangeKey}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label={tr("图表展示粒度", "Display Granularity")}>
            {TOKEN_USAGE_GRANULARITIES.map((minutes) => (
              <button
                key={minutes}
                type="button"
                aria-pressed={effectiveGranularity === minutes}
                onClick={() => setSelectedGranularity(minutes)}
              >
                {formatGranularityLabel(minutes)}
              </button>
            ))}
          </div>
        </div>
        {chartTab === "bucketTokens" ? (
          <InteractiveAreaChart
            unit="tokens"
            legend={[
              tr(
                `总 Token (${formatGranularityLabel(effectiveGranularity)}桶)`,
                `Total (${formatGranularityLabel(effectiveGranularity)})`
              ),
              tr("缓存命中", "Cache Hit"),
            ]}
            rows={[...bucketSeries.tokenRows]}
            dataLabel={tr("Token 分桶消耗", "Bucketed Token Usage")}
            empty={tr(
              "当前时间范围内暂无分桶 Token 数据，模型调用完成后将在后台线程异步写入。",
              "No bucketed token data in this range yet. Recorded asynchronously after model calls."
            )}
            accent="sky"
          />
        ) : chartTab === "bucketCost" ? (
          <InteractiveAreaChart
            unit={bucketSeries.costRows.length > 0 ? currencySymbol : `${currencySymbol}/h`}
            legend={
              bucketSeries.costRows.length > 0
                ? [
                    tr(
                      `参考费用 (${formatGranularityLabel(effectiveGranularity)}桶)`,
                      `Est. Cost (${formatGranularityLabel(effectiveGranularity)})`
                    ),
                  ]
                : [tr("瞬时每小时费用", "Instant /h"), tr("平均每小时费用", "Avg /h")]
            }
            secondaryLabel={bucketSeries.costRows.length > 0 ? undefined : tr("平均每小时费用", "Avg /h")}
            rows={costChartRows}
            dataLabel={tr("LLM 参考费用趋势", "LLM Estimated Cost Trend")}
            empty={tr("等待模型调用以生成费用趋势。", "Waiting for model calls to chart cost trend.")}
            accent="sky"
          />
        ) : chartTab === "breakdown" ? (
          <InteractiveBarChart
            unit={currencySymbol}
            legend={[]}
            rows={breakdownBarRows}
            dataLabel={tr("分项预估费用", "Cost Breakdown")}
            empty={tr("暂无分项费用数据。", "No breakdown data yet.")}
            accent="lavender"
          />
        ) : (
          <InteractiveAreaChart
            unit="%"
            legend={[
              bucketSeries.hitRateRows.length > 0
                ? tr("时间桶缓存命中率", "Bucket Cache Hit Rate")
                : tr("单次输入缓存命中率", "Per-Call Cache Hit Rate"),
            ]}
            rows={
              bucketSeries.hitRateRows.length > 0
                ? [...bucketSeries.hitRateRows]
                : recentHitRateRows
            }
            dataLabel={tr("缓存命中率", "Cache Hit Rate")}
            empty={tr(
              "等待新的模型调用以展示缓存命中率波动。",
              "Waiting for model calls to show cache hit rate."
            )}
            accent="sky"
          />
        )}
      </section>

      {/* Lightweight Recent Token Summary (No prompt / response content) */}
      <section className="panel stack-sm" aria-label={tr("近期调用 Token 摘要", "Recent Calls Token Summary")}>
        <div className={styles.sectionHead}>
          <h2>{tr("近期调用 Token 摘要", "Recent Calls Token Summary")}</h2>
          <Badge>{tr(`${totals.recentCalls.length} 条最新采样`, `${totals.recentCalls.length} recent calls`)}</Badge>
        </div>
        {totals.recentCalls.length === 0 ? (
          <EmptyState
            icon={<IconSparkles size={18} />}
            title={tr("暂无近期调用 Token 采样", "No recent call telemetry")}
            description={tr(
              "新的模型调用完成后，这里只展示时间、Token 数与单次预估费用，不保存对话原文。",
              "Shows timestamp, token counts, and per-call estimated cost after new model calls without storing conversation text."
            )}
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">{tr("时间", "Time")}</th>
                  <th scope="col">{tr("所属 Run", "Run")}</th>
                  <th scope="col">{tr("输入 Token", "Input Tokens")}</th>
                  <th scope="col">{tr("缓存命中", "Cache Hit")}</th>
                  <th scope="col">{tr("输出 Token", "Output Tokens")}</th>
                  <th scope="col">{tr("单次预估", "Est. Cost")}</th>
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
                <div className={styles.paginationBar} role="navigation" aria-label={tr("近期调用分页", "Recent calls pagination")}>
                  <span className={styles.paginationInfo}>
                    {tr("第 ", "Page ")}
                    <span className="mono">{safePage} / {totalPages}</span>
                    {tr(" 页 · 共 ", " · Total ")}
                    <strong className="mono">{totals.recentCalls.length}</strong>
                    {tr(" 条", " calls")}
                  </span>
                  <div className={styles.paginationButtons}>
                    <button
                      type="button"
                      className="button sm"
                      disabled={safePage <= 1}
                      onClick={() => setRecentPage(safePage - 1)}
                    >
                      {tr("上一页", "Previous")}
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={safePage >= totalPages}
                      onClick={() => setRecentPage(safePage + 1)}
                    >
                      {tr("下一页", "Next")}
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
