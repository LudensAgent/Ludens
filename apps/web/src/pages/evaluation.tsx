import { useEffect, useMemo, useRef, useState } from "react";
import type {
  EvaluationDiagnosticView,
  EvaluationDimensionView,
  EvaluationHistoryPointView,
  EvaluationReportView,
  SessionEvaluationView,
} from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/web/api/errors";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { formatTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconArrowUpRight,
  IconGauge,
  IconPlus,
  IconRefresh,
} from "@ludensagent/web/icons";
import { useStreamSnapshot } from "@ludensagent/web/stream/use-stream";
import { Badge, EmptyState } from "@ludensagent/web/ui";
import styles from "./evaluation.module.css";

const SERIES_COLORS = [
  "#2563eb",
  "#10b981",
  "#f59e0b",
  "#8b5cf6",
  "#ec4899",
  "#0ea5e9",
] as const;

function evalHash(session?: string): string {
  if (!session) return "#/evaluation";
  return `#/evaluation?session=${encodeURIComponent(session)}`;
}

function gradeClass(grade: string | undefined): string {
  switch (grade) {
    case "S":
      return styles.gradeS ?? "";
    case "A":
      return styles.gradeA ?? "";
    case "B":
      return styles.gradeB ?? "";
    case "C":
      return styles.gradeC ?? "";
    case "D":
      return styles.gradeD ?? "";
    default:
      return "";
  }
}

function statusTone(
  status: string | undefined
): "positive" | "warning" | "critical" | "neutral" | "info" {
  switch (status) {
    case "ok":
      return "positive";
    case "warn":
      return "warning";
    case "bottleneck":
      return "critical";
    case "unavailable":
      return "neutral";
    default:
      return "info";
  }
}

function tierTone(
  tier: string | undefined
): "positive" | "warning" | "critical" | "info" {
  switch (tier) {
    case "strong":
    case "competent":
      return "positive";
    case "casual":
      return "warning";
    case "below_casual":
      return "critical";
    default:
      return "info";
  }
}

function statusColor(status: string | undefined, pct: number | null): string {
  if (status === "bottleneck") return "var(--critical-dot)";
  if (status === "warn") return "var(--warning-dot)";
  if (status === "ok") return "var(--positive-dot)";
  if (pct === null) return "var(--muted)";
  if (pct >= 70) return "var(--positive-dot)";
  if (pct >= 50) return "var(--accent)";
  if (pct >= 35) return "var(--warning-dot)";
  return "var(--critical-dot)";
}

function formatStatusLabel(raw: string): string {
  switch (raw) {
    case "critical":
      return tr("严重", "Critical");
    case "info":
      return tr("提示", "Info");
    case "ok":
      return tr("正常", "OK");
    case "warn":
      return tr("注意", "Warn");
    case "bottleneck":
      return tr("瓶颈", "Bottleneck");
    case "unavailable":
      return tr("暂缺", "N/A");
    case "below_casual":
      return tr("偏低", "Below Casual");
    case "casual":
      return tr("普通", "Casual");
    case "competent":
      return tr("合格", "Competent");
    case "strong":
      return tr("强势", "Strong");
    case "peer-normalized":
      return tr("同图分位校准", "Peer-Normalized");
    case "era-fallback":
      return tr("年代标杆模式", "Era-Scaled");
    default:
      return raw.replace(/_/g, " ");
  }
}

function formatMetaKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function sourceLabel(sourceKind: "save_file" | "live_memory" | "hybrid"): string {
  if (sourceKind === "save_file") return tr("存档解析", "Save File");
  if (sourceKind === "live_memory") return tr("实时内存", "Live Memory");
  return tr("混合快照", "Hybrid");
}

function provenanceLabel(provenance: "omniscient_save" | "viewer_scoped"): string {
  return provenance === "omniscient_save"
    ? tr("全图存档（仅开发者可见）", "Full Save Truth (Dev Only)")
    : tr("实时迷雾视角", "Live Viewer Scope");
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Compact live score badge rendered in the Session detail header.
 * Subscribes to `evaluation.updated` SSE frames via the shared session stream.
 */
export function SessionScoreCapsule({
  sessionKey,
  supportsEvaluation,
}: {
  readonly sessionKey: string;
  readonly supportsEvaluation?: boolean;
}) {
  useLocale();
  const { api, stream } = useConsole();
  const snapshot = useStreamSnapshot(stream);
  const lastEvalEventId = useMemo(() => {
    for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
      const ev = snapshot.events[index]!;
      if (ev.type === "evaluation.updated") return ev.id;
    }
    return 0;
  }, [snapshot.events]);

  const res = useResource(
    (signal) =>
      supportsEvaluation
        ? api.getSessionEvaluation(sessionKey, { signal })
        : Promise.resolve(null),
    [api, sessionKey, supportsEvaluation, lastEvalEventId]
  );

  if (!supportsEvaluation) return null;
  const latest = res.data?.latest ?? null;
  return (
    <a
      className={styles.scoreCapsule}
      href={evalHash(sessionKey)}
      title={
        latest === null
          ? tr("前往得分分析台运行实时/存档评分", "Open Score Analyzer to evaluate this session")
          : `${latest.evaluatorName} · ${sourceLabel(latest.sourceKind)} · ${latest.sourceRef}`
      }
    >
      <IconGauge size={13} />
      {latest === null ? (
        <span>{tr("得分分析 · 待评估", "Score · Pending")}</span>
      ) : (
        <>
          <span>
            {latest.overall.label} {latest.overall.score.toFixed(1)}
            {latest.overall.grade ? ` (${latest.overall.grade})` : ""}
          </span>
          <span style={{ opacity: 0.7 }}>· {latest.gameTimeLabel}</span>
          <Badge tone={latest.sourceKind === "save_file" ? "info" : "neutral"}>
            {latest.sourceKind === "save_file" ? tr("存档", "Save") : tr("实时", "Live")}
          </Badge>
        </>
      )}
      <IconArrowUpRight size={12} />
    </a>
  );
}

function ScoreGauge({
  score,
  maxScore,
  grade,
}: {
  readonly score: number;
  readonly maxScore: number;
  readonly grade?: string;
}) {
  const pct = maxScore > 0 ? Math.max(0, Math.min(100, (score / maxScore) * 100)) : 0;
  const r = 38;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - pct / 100);
  const stroke =
    grade === "S" || grade === "A"
      ? "var(--positive-dot)"
      : grade === "B"
        ? "var(--accent)"
        : grade === "C"
          ? "var(--warning-dot)"
          : grade === "D"
            ? "var(--critical-dot)"
            : statusColor(undefined, pct);

  return (
    <div className={styles.gaugeWrap}>
      <svg className={styles.gaugeSvg} viewBox="0 0 92 92" aria-hidden="true">
        <circle className={styles.gaugeTrack} cx="46" cy="46" r={r} />
        <circle
          className={styles.gaugeArc}
          cx="46"
          cy="46"
          r={r}
          stroke={stroke}
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <div className={styles.gaugeCenter}>
        <span className={styles.gaugeNumber}>{score.toFixed(1)}</span>
        <span className={styles.gaugeMax}>/ {maxScore}</span>
      </div>
    </div>
  );
}

function EvaluationTrendCard({
  latest,
  history,
}: {
  readonly latest: EvaluationReportView;
  readonly history: readonly EvaluationHistoryPointView[];
}) {
  const locale = useLocale();
  const hasTrend = history.length >= 2;
  const [viewMode, setViewMode] = useState<"trend" | "bars">(() =>
    hasTrend ? "trend" : "bars"
  );
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  useEffect(() => {
    setViewMode(hasTrend ? "trend" : "bars");
  }, [hasTrend]);

  useEffect(() => {
    setHoveredIdx((prev) => (prev !== null && prev < history.length ? prev : null));
  }, [history.length]);

  const toggleSeries = (id: string) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const series = useMemo(() => {
    const list: Array<{
      readonly id: string;
      readonly label: string;
      readonly color: string;
      readonly values: readonly (number | null)[];
    }> = [
      {
        id: "__overall__",
        label: tr("总分", "Overall"),
        color: SERIES_COLORS[0],
        values: history.map((pt) =>
          pt.maxScore > 0 ? (pt.score / pt.maxScore) * 100 : pt.score
        ),
      },
    ];
    latest.dimensions.slice(0, SERIES_COLORS.length - 1).forEach((dim, idx) => {
      list.push({
        id: dim.id,
        label: dim.label,
        color: SERIES_COLORS[idx + 1]!,
        values: history.map((pt) => {
          const val = pt.dimensionScores[dim.id];
          if (val === undefined || val === null) return null;
          return dim.maxScore > 0 ? (val / dim.maxScore) * 100 : val;
        }),
      });
    });
    return list;
  }, [history, latest.dimensions, locale]);

  const showTrend = viewMode === "trend" && hasTrend;
  const safeHoveredIdx =
    hoveredIdx !== null && hoveredIdx < history.length ? hoveredIdx : null;
  const activePoint =
    safeHoveredIdx !== null ? history[safeHoveredIdx] : history[history.length - 1];

  const W = 720;
  const H = 220;
  const padL = 36;
  const padR = 18;
  const padT = 16;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const xs = history.map((pt) => pt.gameTimeNumeric);
  const minX = xs.length > 0 ? Math.min(...xs) : 0;
  const maxX = xs.length > 0 ? Math.max(...xs) : 1;
  const spanX = maxX > minX ? maxX - minX : 1;

  const mapX = (index: number): number => {
    if (history.length <= 1) return padL + plotW / 2;
    if (maxX > minX) {
      return padL + ((xs[index]! - minX) / spanX) * plotW;
    }
    return padL + (index / (history.length - 1)) * plotW;
  };
  const mapY = (pct: number): number =>
    padT + (1 - Math.max(0, Math.min(100, pct)) / 100) * plotH;

  const overallSeries = series[0]!;
  const overallAreaPath = useMemo(() => {
    if (!showTrend || hidden.has("__overall__")) return "";
    const coords: Array<{ readonly x: string; readonly y: string }> = [];
    overallSeries.values.forEach((val, idx) => {
      if (val !== null) {
        coords.push({ x: mapX(idx).toFixed(1), y: mapY(val).toFixed(1) });
      }
    });
    if (coords.length < 2) return "";
    const firstX = coords[0]!.x;
    const lastX = coords[coords.length - 1]!.x;
    const baseY = mapY(0).toFixed(1);
    return `M${firstX},${baseY} L${coords.map((c) => `${c.x},${c.y}`).join(" L")} L${lastX},${baseY} Z`;
  }, [showTrend, hidden, overallSeries, history]);

  return (
    <section className={styles.chartCard} aria-label={tr("得分分布与演进趋势", "Score Overview and Trend")}>
      <div className={styles.chartHeader}>
        <div className={styles.chartTitleGroup}>
          <h2>
            {showTrend
              ? tr("实时演进趋势（0–100 归一化）", "Score Trend (0–100 Normalized)")
              : tr("当前维度得分总览（0–100）", "Dimension Score Overview (0–100)")}
          </h2>
          <span className={styles.pointCountPill}>
            {tr(`${history.length} 个采样点`, `${history.length} samples`)}
          </span>
        </div>

        {history.length >= 2 && (
          <div className={styles.segmented} role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "trend"}
              className={styles.segBtn}
              data-active={viewMode === "trend" || undefined}
              onClick={() => setViewMode("trend")}
            >
              {tr("演进曲线", "Trend")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "bars"}
              className={styles.segBtn}
              data-active={viewMode === "bars" || undefined}
              onClick={() => setViewMode("bars")}
            >
              {tr("维度对比", "Breakdown")}
            </button>
          </div>
        )}
      </div>

      {showTrend ? (
        <>
          <div className={styles.legend}>
            {series.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={!hidden.has(s.id)}
                className={styles.legendButton}
                data-muted={hidden.has(s.id) || undefined}
                onClick={() => toggleSeries(s.id)}
              >
                <span className={styles.legendDot} style={{ background: s.color }} />
                <span>{s.label}</span>
              </button>
            ))}
          </div>

          <div className={styles.chartWrap}>
            <svg
              className={styles.chartSvg}
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={tr("得分历史趋势折线图", "Evaluation score trend line chart")}
            >
              <defs>
                <linearGradient id="ludensEvalArea" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={SERIES_COLORS[0]} stopOpacity="0.18" />
                  <stop offset="100%" stopColor={SERIES_COLORS[0]} stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {[0, 25, 50, 75, 100].map((tick) => {
                const y = mapY(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={W - padR}
                      y2={y}
                      stroke="var(--chart-grid)"
                      strokeDasharray={tick === 0 ? undefined : "3 3"}
                    />
                    <text
                      x={padL - 8}
                      y={y + 3.5}
                      textAnchor="end"
                      fontSize="10.5"
                      fill="var(--muted)"
                    >
                      {tick}
                    </text>
                  </g>
                );
              })}

              {safeHoveredIdx !== null && (
                <line
                  x1={mapX(safeHoveredIdx)}
                  y1={padT}
                  x2={mapX(safeHoveredIdx)}
                  y2={mapY(0)}
                  stroke="var(--line-strong)"
                  strokeDasharray="3 3"
                />
              )}

              {overallAreaPath.length > 0 && (
                <path d={overallAreaPath} fill="url(#ludensEvalArea)" />
              )}

              {series.map((s) => {
                if (hidden.has(s.id)) return null;
                const segments: string[] = [];
                let open = false;
                s.values.forEach((val, idx) => {
                  if (val === null) {
                    open = false;
                    return;
                  }
                  const cmd = open ? "L" : "M";
                  segments.push(`${cmd}${mapX(idx).toFixed(1)},${mapY(val).toFixed(1)}`);
                  open = true;
                });
                const isOverall = s.id === "__overall__";
                return (
                  <g key={s.id}>
                    {segments.length > 0 && (
                      <path
                        d={segments.join(" ")}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={isOverall ? 2.5 : 1.65}
                        strokeOpacity={isOverall ? 0.96 : 0.78}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                      />
                    )}
                    {s.values.map((val, idx) => {
                      if (val === null) return null;
                      const pt = history[idx]!;
                      const isSave = pt.sourceKind === "save_file";
                      const isHot = safeHoveredIdx === idx;
                      return (
                        <circle
                          key={`${s.id}-${idx}`}
                          cx={mapX(idx)}
                          cy={mapY(val)}
                          r={isHot ? (isOverall ? 5.2 : 4) : isOverall ? 3.8 : 2.7}
                          fill={isSave ? s.color : "var(--panel)"}
                          stroke={s.color}
                          strokeWidth={isSave ? 1.5 : 2}
                          style={{ cursor: "pointer" }}
                          onMouseEnter={() => setHoveredIdx(idx)}
                          onMouseLeave={() => setHoveredIdx(null)}
                        />
                      );
                    })}
                  </g>
                );
              })}

              {[0, Math.floor((history.length - 1) / 2), history.length - 1]
                .filter((idx, i, arr) => arr.indexOf(idx) === i)
                .map((idx) => (
                  <text
                    key={`x-${idx}`}
                    x={mapX(idx)}
                    y={H - 6}
                    textAnchor={idx === 0 ? "start" : idx === history.length - 1 ? "end" : "middle"}
                    fontSize="10.5"
                    fill="var(--muted)"
                  >
                    {history[idx]!.gameTimeLabel}
                  </text>
                ))}
            </svg>
          </div>
        </>
      ) : (
        <div className={styles.snapshotBars}>
          {[
            {
              id: "__overall__",
              label: `${latest.overall.label} ${tr("综合总分", "Overall")}`,
              color: SERIES_COLORS[0],
              score: latest.overall.score,
              maxScore: latest.overall.maxScore,
              grade: latest.overall.grade,
            },
            ...latest.dimensions.map((dim, idx) => ({
              id: dim.id,
              label: dim.label,
              color: SERIES_COLORS[(idx + 1) % SERIES_COLORS.length]!,
              score: dim.score,
              maxScore: dim.maxScore,
              grade: dim.grade,
            })),
          ].map((row) => {
            const pct =
              row.score === null || row.maxScore <= 0
                ? null
                : Math.max(0, Math.min(100, (row.score / row.maxScore) * 100));
            return (
              <div key={row.id} className={styles.snapRow}>
                <div className={styles.snapLabel} title={row.label}>
                  <span className={styles.legendDot} style={{ background: row.color }} />
                  <span className={styles.snapLabelText}>{row.label}</span>
                </div>
                {pct === null ? (
                  <div className={styles.snapTrackDashed} />
                ) : (
                  <div className={styles.snapTrack}>
                    <div
                      className={styles.snapFill}
                      style={{ width: `${pct.toFixed(1)}%`, background: row.color }}
                    />
                  </div>
                )}
                <div className={styles.snapScore}>
                  {row.score === null
                    ? tr("暂缺", "N/A")
                    : `${row.score.toFixed(1)}${row.grade ? ` ${row.grade}` : ""}`}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className={styles.chartFooter}>
        {activePoint !== undefined ? (
          <div className={styles.chartReadout}>
            <span>
              <strong>{activePoint.gameTimeLabel}</strong>
            </span>
            <span>
              {tr("总分", "Score")}: <strong>{activePoint.score.toFixed(1)}</strong>/{activePoint.maxScore}
              {activePoint.grade ? ` (${activePoint.grade})` : ""}
            </span>
            <span>
              {sourceLabel(activePoint.sourceKind)} · {activePoint.sourceRef}
            </span>
          </div>
        ) : (
          <span />
        )}
        <span>
          {history.length < 2
            ? tr("记录第 2 个采样点后自动切换为时间演进折线图", "Line chart unlocks automatically on the 2nd sample")
            : tr("实心点=存档，空心点=实时内存", "Solid = Save file · Hollow = Live memory")}
        </span>
      </div>
    </section>
  );
}

function DimensionCard({
  dimension,
  accentColor,
}: {
  readonly dimension: EvaluationDimensionView;
  readonly accentColor: string;
}) {
  const pct =
    dimension.score === null || dimension.maxScore <= 0
      ? null
      : Math.max(0, Math.min(100, (dimension.score / dimension.maxScore) * 100));
  const barColor = statusColor(dimension.status, pct);

  return (
    <article className={styles.dimensionCard}>
      <div className={styles.dimensionHead}>
        <div className={styles.dimensionTitle}>
          <span className={styles.dimDot} style={{ background: accentColor }} />
          <h3>{dimension.label}</h3>
          {dimension.grade !== undefined && (
            <Badge tone={statusTone(dimension.status)}>{dimension.grade}</Badge>
          )}
          {dimension.tier !== undefined && (
            <Badge tone={statusTone(dimension.status)}>
              {formatStatusLabel(dimension.tier)}
            </Badge>
          )}
          {dimension.weight !== undefined && (
            <span className={styles.weightTag}>
              {tr("权重", "Weight")} {Math.round(dimension.weight * 100)}%
            </span>
          )}
        </div>

        <div className={styles.dimensionScoreWrap}>
          {dimension.score === null ? (
            <Badge tone="neutral">{tr("暂不可用", "Unavailable")}</Badge>
          ) : (
            <>
              <span className={styles.dimensionScore}>{dimension.score.toFixed(1)}</span>
              <span className={styles.dimensionScoreMax}>/ {dimension.maxScore}</span>
            </>
          )}
        </div>
      </div>

      {pct !== null && (
        <div className={styles.scoreBarTrack}>
          <div
            className={styles.scoreBarFill}
            style={{ width: `${pct.toFixed(1)}%`, background: barColor }}
          />
        </div>
      )}

      {dimension.score === null && dimension.metrics.length === 0 ? (
        <div className={styles.unavailableBox}>
          {dimension.note ??
            tr("当前评估模式下该维度暂不可用。", "This dimension is unavailable in the current evaluation mode.")}
        </div>
      ) : (
        <>
          {dimension.note !== undefined && (
            <p className={styles.dimensionNote}>{dimension.note}</p>
          )}

          {dimension.metrics.length > 0 && (
            <div className={styles.metricList} role="table" aria-label={dimension.label}>
              <div className={styles.metricHeader} role="row">
                <span role="columnheader">{tr("指标", "Metric")}</span>
                <span role="columnheader" className={styles.headerRight}>
                  {tr("当前值", "Value")}
                </span>
                <span role="columnheader" className={styles.headerRight}>
                  {tr("基准 / 分位", "Target / Pct")}
                </span>
                <span role="columnheader" className={styles.headerRight}>
                  {tr("状态", "Status")}
                </span>
              </div>

              {dimension.metrics.map((m) => {
                const metricPct =
                  m.percentile !== undefined && m.percentile !== null
                    ? Math.max(0, Math.min(100, m.percentile))
                    : null;
                const badgeText = m.tier ?? m.status;
                return (
                  <div key={m.id} className={styles.metricRow} role="row">
                    <span className={styles.metricName} role="cell">
                      {m.label}
                    </span>
                    <span className={styles.metricValue} role="cell">
                      {m.formattedValue}
                    </span>
                    <div className={styles.metricTarget} role="cell">
                      {metricPct !== null ? (
                        <>
                          <span className={styles.pctBarWrap}>
                            <span className={styles.pctBar}>
                              <span
                                className={styles.pctFill}
                                style={{
                                  width: `${metricPct}%`,
                                  background: statusColor(m.status, metricPct),
                                }}
                              />
                            </span>
                            <span>P{Math.round(metricPct)}</span>
                          </span>
                          {m.targetLabel !== undefined && (
                            <span className={styles.metricTargetText}>{m.targetLabel}</span>
                          )}
                        </>
                      ) : (
                        <span className={styles.metricTargetText}>
                          {m.targetLabel ?? "—"}
                        </span>
                      )}
                    </div>
                    <div className={styles.metricStatus} role="cell">
                      {badgeText !== undefined ? (
                        <Badge tone={statusTone(m.status)}>
                          {formatStatusLabel(badgeText)}
                        </Badge>
                      ) : (
                        <span className={styles.metricTargetText}>—</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </article>
  );
}

function downloadJsonReport(sessionKey: string, report: EvaluationReportView) {
  const blob = new Blob([JSON.stringify(report, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `evaluation-${sessionKey}-${report.gameTimeLabel.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

export function EvaluationPage({ sessionKey }: { readonly sessionKey?: string }) {
  const locale = useLocale();
  const { api, stream, setStreamSession } = useConsole();
  const snapshot = useStreamSnapshot(stream);
  const [refreshTick, setRefreshTick] = useState(0);
  const [mode, setMode] = useState<"auto" | "save_file" | "live_memory">("auto");
  const [running, setRunning] = useState(false);
  const [actionError, setActionError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [overrideData, setOverrideData] = useState<SessionEvaluationView | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const sessions = useResource(
    (signal) => api.listSessions({ limit: 200 }, { signal }),
    [api, refreshTick]
  );
  const allSessions = sessions.data?.items ?? [];
  const evalSessions = allSessions.filter((s) => s.supportsEvaluation === true);
  const activeKey = sessionKey ?? evalSessions[0]?.sessionKey;

  useEffect(() => {
    if (sessionKey === undefined && activeKey !== undefined) {
      window.history.replaceState(window.history.state, "", evalHash(activeKey));
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }
  }, [sessionKey, activeKey]);

  useEffect(() => {
    setOverrideData(null);
    setActionError("");
    setStreamSession(activeKey ?? null);
    return () => setStreamSession(null);
  }, [activeKey, setStreamSession]);

  const lastEvalEventId = useMemo(() => {
    for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
      const ev = snapshot.events[index]!;
      if (ev.type === "evaluation.updated") return ev.id;
    }
    return 0;
  }, [snapshot.events]);

  const evalRes = useResource(
    (signal) =>
      activeKey
        ? api.getSessionEvaluation(activeKey, { signal })
        : Promise.resolve(undefined),
    [api, activeKey, refreshTick, lastEvalEventId]
  );

  useEffect(() => {
    if (evalRes.data !== undefined) {
      setOverrideData(null);
    }
  }, [evalRes.data]);

  const data = overrideData ?? evalRes.data;
  const latest = data?.latest ?? null;
  const history = data?.history ?? [];
  const acceptedExts = data?.evaluator?.saveFileExtensions?.join(",") ?? ".sav,.json";

  async function triggerEvaluate(nextMode: "auto" | "save_file" | "live_memory") {
    if (!activeKey || running) return;
    setRunning(true);
    setActionError("");
    try {
      const updated = await api.runSessionEvaluation(activeKey, { mode: nextMode });
      setOverrideData(updated);
    } catch (error) {
      setActionError(describeApiError(error));
    } finally {
      setRunning(false);
    }
  }

  async function handleSaveUpload(file?: File) {
    if (!file || !activeKey || running) return;
    setRunning(true);
    setActionError("");
    try {
      const buf = await file.arrayBuffer();
      const contentBase64 = bytesToBase64(new Uint8Array(buf));
      const updated = await api.runSessionEvaluation(activeKey, {
        mode: "save_file",
        upload: { filename: file.name, contentBase64 },
      });
      setOverrideData(updated);
    } catch (error) {
      setActionError(describeApiError(error));
    } finally {
      setRunning(false);
    }
  }

  const readError = sessions.error ?? evalRes.error;
  const errorText = actionError || (readError ? describeApiError(readError) : "");

  const metadataEntries = useMemo(() => {
    if (latest === null) return [];
    const items: Array<{ readonly key: string; readonly label: string; readonly value: string }> = [
      { key: "__gameTime", label: tr("游戏时间", "Game Time"), value: latest.gameTimeLabel },
      { key: "__evaluatedAt", label: tr("评估时间", "Evaluated"), value: formatTime(latest.evaluatedAt) },
    ];
    if (latest.metadata !== undefined) {
      for (const [k, v] of Object.entries(latest.metadata)) {
        if (v === null) continue;
        items.push({
          key: k,
          label: formatMetaKey(k),
          value: typeof v === "boolean" ? (v ? tr("是", "Yes") : tr("否", "No")) : String(v),
        });
      }
    }
    return items;
  }, [latest, locale]);

  return (
    <section
      aria-label={tr("得分分析开发者工具", "Score Analyzer Developer Tool")}
      className={styles.studio}
      data-dragging={dragging || undefined}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragging(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void handleSaveUpload(event.dataTransfer.files[0]);
      }}
    >
      <header className={styles.masthead}>
        <div className={styles.brand}>
          <span className={styles.brandMark}>
            <IconGauge size={20} />
          </span>
          <div>
            <span className={styles.wordmark}>LUDENS / SCORE ANALYZER</span>
            <h1>{tr("实时得分分析台", "Live Score Analyzer")}</h1>
          </div>
        </div>

        <div className={styles.controls}>
          <label className={styles.controlField}>
            <span>Session</span>
            <select
              className={styles.controlSelect}
              aria-label={tr("选择 Session", "Select Session")}
              value={activeKey ?? ""}
              onChange={(e) => {
                window.location.hash = evalHash(e.target.value || undefined);
              }}
            >
              {evalSessions.length === 0 && (
                <option value="">{tr("暂无支持评分的 Session", "No evaluation-enabled sessions")}</option>
              )}
              {activeKey && !evalSessions.some((s) => s.sessionKey === activeKey) && (
                <option value={activeKey}>{activeKey}</option>
              )}
              {evalSessions.map((s) => (
                <option key={s.sessionKey} value={s.sessionKey}>
                  {s.sessionKey}
                </option>
              ))}
            </select>
          </label>

          <label className={styles.controlField}>
            <span>{tr("数据源", "Source")}</span>
            <select
              className={styles.controlSelect}
              aria-label={tr("选择评分数据源", "Select evaluation source mode")}
              value={mode}
              onChange={(e) => setMode(e.target.value as "auto" | "save_file" | "live_memory")}
            >
              <option value="auto">{tr("自动（存档优先 + 实时补点）", "Auto (Save + Live)")}</option>
              <option value="save_file">{tr("仅解析最新存档", "Latest Save File")}</option>
              <option value="live_memory">{tr("仅实时内存快照", "Live Memory Only")}</option>
            </select>
          </label>

          <span className={styles.divider} aria-hidden="true" />

          <button
            type="button"
            className="button sm primary"
            disabled={!activeKey || running || data?.supported === false}
            onClick={() => void triggerEvaluate(mode)}
          >
            <IconRefresh size={14} />
            <span>{running ? tr("评估中…", "Evaluating…") : tr("立即评估", "Evaluate Now")}</span>
          </button>

          <button
            type="button"
            className="button sm"
            disabled={!activeKey || running || data?.supported === false}
            onClick={() => fileInputRef.current?.click()}
          >
            <IconPlus size={14} />
            <span>{tr("导入存档", "Import Save")}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept={acceptedExts}
            aria-label={tr("导入本地存档文件", "Import local save file")}
            onChange={(e) => {
              void handleSaveUpload(e.target.files?.[0]);
              e.target.value = "";
            }}
          />

          {latest !== null && activeKey !== undefined && (
            <button
              type="button"
              className="button sm"
              onClick={() => downloadJsonReport(activeKey, latest)}
            >
              {tr("导出 JSON", "Export JSON")}
            </button>
          )}

          <button
            type="button"
            className={`button sm ${styles.iconBtn}`}
            aria-label={tr("刷新数据", "Refresh")}
            title={tr("刷新数据", "Refresh")}
            onClick={() => setRefreshTick((n) => n + 1)}
          >
            <IconRefresh size={14} />
          </button>
        </div>
      </header>

      {errorText.length > 0 && (
        <p className="note" role="alert">
          {errorText}
        </p>
      )}

      {!activeKey ? (
        <EmptyState
          icon={<IconGauge size={20} />}
          title={tr("尚无已接入评分的 Session", "No Evaluation-Enabled Sessions")}
          description={tr(
            "当游戏适配器声明 evaluation 能力并创建 Session 后，即可在此查看该游戏的实时综合评分、历史演进曲线与瓶颈诊断。",
            "Create a session backed by an adapter that provides a GameAdapterModule.evaluation spec to inspect live scores, trends, and diagnostics."
          )}
        />
      ) : data?.supported === false ? (
        <EmptyState
          icon={<IconGauge size={20} />}
          title={tr("当前适配器暂未接入评分器", "Evaluator Not Supported By Adapter")}
          description={tr(
            `Session "${activeKey}" 使用的适配器尚未实现 evaluation 契约。各游戏可通过 GameAdapterModule.evaluation 独立接入专属评分模型。`,
            `The adapter backing session "${activeKey}" does not implement GameAdapterModule.evaluation yet.`
          )}
        />
      ) : latest === null ? (
        <EmptyState
          icon={<IconGauge size={20} />}
          title={tr("等待首次评分快照", "Awaiting First Evaluation")}
          description={tr(
            "运行中的 Session 会自动监听新存档并定时补充实时内存评分；你也可以直接点击右上角「立即评估」或拖入本地存档文件立刻分析。",
            "Running sessions automatically track new saves and periodic live-memory snapshots. You can also click Evaluate Now or drop a local save file here."
          )}
          action={
            <button
              type="button"
              className="button primary sm"
              disabled={running}
              onClick={() => void triggerEvaluate(mode)}
            >
              <IconRefresh size={14} />
              <span>{tr("立即评估", "Evaluate Now")}</span>
            </button>
          }
        />
      ) : (
        <>
          <div className={styles.heroGrid}>
            <section className={styles.scoreCard} aria-label={tr("综合得分", "Overall Score")}>
              <div className={styles.scoreTop}>
                <ScoreGauge
                  score={latest.overall.score}
                  maxScore={latest.overall.maxScore}
                  grade={latest.overall.grade}
                />
                <div className={styles.scoreHeadline}>
                  <div className={styles.scoreLabelRow}>
                    <span className={styles.scoreLabel}>{latest.overall.label}</span>
                    {latest.overall.grade !== undefined && (
                      <span className={`${styles.gradeBadge} ${gradeClass(latest.overall.grade)}`}>
                        {latest.overall.grade}
                      </span>
                    )}
                    {latest.overall.tier !== undefined && (
                      <Badge tone={tierTone(latest.overall.tier)}>
                        {formatStatusLabel(latest.overall.tier)}
                      </Badge>
                    )}
                  </div>

                  <div className={styles.metaPills}>
                    <Badge tone={latest.sourceKind === "save_file" ? "info" : "neutral"}>
                      {sourceLabel(latest.sourceKind)}
                    </Badge>
                    <Badge tone={latest.provenance === "omniscient_save" ? "warning" : "positive"}>
                      {provenanceLabel(latest.provenance)}
                    </Badge>
                  </div>
                </div>
              </div>

              <div className={styles.summaryBox}>
                {latest.overall.summary !== undefined && (
                  <p className={styles.summaryText}>{latest.overall.summary}</p>
                )}
                <div className={styles.sourceLine}>
                  <span>{latest.evaluatorName}</span>
                  <code className={styles.sourceCode} title={latest.sourceRef}>
                    {latest.sourceRef}
                  </code>
                </div>
              </div>

              <div className={styles.kvGrid}>
                {metadataEntries.map((entry) => (
                  <div key={entry.key} className={styles.kvCell} title={`${entry.label}: ${entry.value}`}>
                    <span className={styles.kvKey}>{entry.label}</span>
                    <span className={styles.kvVal}>{entry.value}</span>
                  </div>
                ))}
              </div>
            </section>

            <EvaluationTrendCard latest={latest} history={history} />
          </div>

          {latest.diagnostics.length > 0 && (
            <section
              className={styles.diagnosticsPanel}
              aria-label={tr("瓶颈与诊断告警", "Diagnostics & Findings")}
            >
              <div className={styles.diagnosticsHead}>
                <h2>
                  {tr(
                    `诊断与瓶颈告警 (${latest.diagnostics.length})`,
                    `Diagnostics & Bottlenecks (${latest.diagnostics.length})`
                  )}
                </h2>
              </div>
              <div className={styles.diagnosticsList}>
                {latest.diagnostics.map((item: EvaluationDiagnosticView, idx) => (
                  <div
                    key={`${item.code}-${idx}`}
                    className={styles.diagnosticItem}
                    data-severity={item.severity}
                  >
                    <Badge
                      tone={
                        item.severity === "critical"
                          ? "critical"
                          : item.severity === "warn"
                            ? "warning"
                            : "info"
                      }
                    >
                      {formatStatusLabel(item.severity)}
                    </Badge>
                    <div className={styles.diagnosticBody}>
                      <div className={styles.diagnosticTitle}>{item.title}</div>
                      <div className={styles.diagnosticDetail}>{item.detail}</div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section
            className={styles.dimensionsGrid}
            aria-label={tr("分维度指标", "Score Dimensions")}
          >
            {latest.dimensions.map((dimension, idx) => (
              <DimensionCard
                key={dimension.id}
                dimension={dimension}
                accentColor={SERIES_COLORS[(idx + 1) % SERIES_COLORS.length]!}
              />
            ))}
          </section>
        </>
      )}
    </section>
  );
}
