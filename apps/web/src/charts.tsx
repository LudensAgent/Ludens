/**
 * Interactive Micro-Grid SVG data visualizations (Airy Analytical SaaS style).
 *
 * Provides three cohesive chart primitives sharing a fine analytical micro-grid,
 * smooth monotonic Bezier curves, soft pastel-luminous gradients (sky blue,
 * soft lavender, emerald, warm coral), floating white tooltip cards, and
 * collapsible accessible fallback data tables. Full-size charts measure their
 * rendered container via ResizeObserver so the SVG viewBox matches CSS pixels
 * 1:1 without letterboxing across narrow, wide, or stretched cards.
 */

import { useEffect, useId, useState } from "react";
import { getLocale, tr, useLocale } from "@ludensagent/web/i18n";

function formatNumber(value: number): string {
  return new Intl.NumberFormat(getLocale()).format(value);
}
const DEFAULT_CHART_SIZE = { width: 520, height: 210 } as const;
const MIN_CHART_WIDTH = 160;
const MIN_CHART_HEIGHT = 160;
const MIN_AXIS_LABEL_GAP_PX = 58;
const GRID_COL_TARGET_PX = 68;
const QUARTER_TICK_MIN_HEIGHT = 168;

export interface ChartRow {
  readonly id: string;
  readonly label?: string;
  readonly value: number;
  readonly hit?: number;
  readonly miss?: number;
  /** Optional generic secondary comparison value (used when `secondaryLabel` is set). */
  readonly secondary?: number;
}

export type AreaAccent = "sky" | "emerald" | "coral";

const AREA_COLORS: Readonly<Record<AreaAccent, string>> = {
  sky: "var(--sky)",
  emerald: "var(--emerald-bright)",
  coral: "var(--coral)",
};

function formatCompact(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  if (Number.isInteger(value)) return formatNumber(value);
  return value.toFixed(1);
}

function formatFull(value: number): string {
  return Number.isInteger(value) ? formatNumber(value) : value.toFixed(2);
}

/**
 * Tracks a chart container's rendered pixel size so SVG coordinates match CSS
 * pixels 1:1 with no aspect-ratio letterboxing or stroke/font distortion.
 * Uses a stateful element ref so ResizeObserver attaches cleanly even when a
 * chart transitions from empty state to populated data.
 */
function useChartSize(): readonly [
  (node: HTMLDivElement | null) => void,
  { readonly width: number; readonly height: number },
] {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>(
    DEFAULT_CHART_SIZE
  );

  useEffect(() => {
    if (container === null) return;

    const update = (rawWidth: number, rawHeight: number) => {
      if (rawWidth <= 0 || rawHeight <= 0) return;
      const width = Math.max(MIN_CHART_WIDTH, Math.round(rawWidth));
      const height = Math.max(MIN_CHART_HEIGHT, Math.round(rawHeight));
      setSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      );
    };

    update(container.clientWidth, container.clientHeight);
    if (typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry === undefined) return;
      update(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [container]);

  return [setContainer, size] as const;
}

function shouldShowAxisLabel(index: number, total: number, plotW: number): boolean {
  const maxLabels = Math.max(2, Math.floor(plotW / MIN_AXIS_LABEL_GAP_PX));
  if (total <= maxLabels) return true;
  if (index === 0 || index === total - 1) return true;
  const stride = Math.max(2, Math.ceil((total - 1) / (maxLabels - 1)));
  if (index % stride !== 0) return false;
  const stepPx = plotW / Math.max(1, total - 1);
  return (total - 1 - index) * stepPx >= MIN_AXIS_LABEL_GAP_PX;
}

/**
 * Builds a smooth monotonic horizontal-tangent cubic Bezier SVG path through
 * ordered (x, y) points so curves never overshoot outside datum bounds.
 */
function buildSmoothPath(points: readonly (readonly [number, number])[]): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  if (points.length === 1) return `M ${first[0].toFixed(1)} ${first[1].toFixed(1)}`;
  const segments = [`M ${first[0].toFixed(1)} ${first[1].toFixed(1)}`];
  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const midX = ((prev[0] + curr[0]) / 2).toFixed(1);
    segments.push(
      `C ${midX} ${prev[1].toFixed(1)}, ${midX} ${curr[1].toFixed(1)}, ${curr[0].toFixed(1)} ${curr[1].toFixed(1)}`
    );
  }
  return segments.join(" ");
}

/**
 * Shared floating elevated tooltip card anchored beside the active datum so
 * peaks and active markers stay visible without overflowing narrow cards.
 */
function ChartTooltip({
  row,
  unit,
  anchorX,
  width,
  secondaryLabel,
}: {
  readonly row: ChartRow;
  readonly unit: string;
  readonly anchorX: number;
  readonly width: number;
  readonly secondaryLabel?: string;
}) {
  useLocale();
  const ratio = anchorX / width;
  const side: "left" | "right" = ratio > 0.52 ? "left" : "right";
  const style =
    side === "left"
      ? { right: `${Math.min(82, Math.max(4, (1 - ratio) * 100 + 2.5)).toFixed(1)}%` }
      : { left: `${Math.min(82, Math.max(4, ratio * 100 + 2.5)).toFixed(1)}%` };

  return (
    <div
      className="chart-tooltip-card mono"
      role="status"
      data-side={side}
      style={style}
    >
      <span className="chart-tooltip-label">{row.label ?? row.id}</span>
      <strong className="chart-tooltip-value">
        {formatFull(row.value)} <small>{unit}</small>
      </strong>
      {secondaryLabel !== undefined ? (
        (row.secondary ?? row.hit) !== undefined && (
          <span className="chart-tooltip-accent">
            {secondaryLabel} {formatFull((row.secondary ?? row.hit)!)} {unit}
          </span>
        )
      ) : (
        row.hit !== undefined &&
        row.value > 0 && (
          <span className="chart-tooltip-accent">
            {tr("命中", "Hit")} {Math.round((row.hit / row.value) * 100)}%
          </span>
        )
      )}
    </div>
  );
}

/**
 * Shared analytical micro-grid (adaptive vertical + horizontal hairlines and
 * Y-axis ticks scaled cleanly to the plot area).
 */
function ChartMicroGrid({
  padLeft,
  padTop,
  plotW,
  plotH,
  max,
}: {
  readonly padLeft: number;
  readonly padTop: number;
  readonly plotW: number;
  readonly plotH: number;
  readonly max: number;
}) {
  const baselineY = padTop + plotH;
  const rightX = padLeft + plotW;
  const verticalCount = Math.max(
    5,
    Math.min(12, Math.round(plotW / GRID_COL_TARGET_PX) + 1)
  );
  const showQuarterTicks = plotH >= QUARTER_TICK_MIN_HEIGHT;

  return (
    <>
      {Array.from({ length: verticalCount }, (_, idx) => {
        const vx = padLeft + (idx / (verticalCount - 1)) * plotW;
        return (
          <line
            key={`v-${idx}`}
            x1={vx}
            y1={padTop}
            x2={vx}
            y2={baselineY}
            className="chart-grid-v"
          />
        );
      })}
      {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
        const y = padTop + plotH * (1 - ratio);
        const tickVal = max * ratio;
        const showTick =
          showQuarterTicks || ratio === 0 || ratio === 0.5 || ratio === 1;
        return (
          <g key={ratio}>
            <line
              x1={padLeft}
              y1={y}
              x2={rightX}
              y2={y}
              className="chart-grid-line"
            />
            {showTick && (
              <text
                x={padLeft - 8}
                y={y + 3.5}
                textAnchor="end"
                className="chart-axis-text"
              >
                {ratio === 0 ? "0" : formatCompact(tickVal)}
              </text>
            )}
          </g>
        );
      })}
    </>
  );
}

function ChartDataTable({
  dataLabel,
  unit,
  legend,
  rows,
  secondaryLabel,
}: {
  readonly dataLabel: string;
  readonly unit: string;
  readonly legend: readonly string[];
  readonly rows: readonly ChartRow[];
  readonly secondaryLabel?: string;
}) {
  useLocale();
  return (
    <details className="chart-details">
      <summary>{tr(`查看${dataLabel}`, `View ${dataLabel}`)}</summary>
      <div className="table-scroll">
        <table className="data-table" aria-label={dataLabel}>
          <thead>
            <tr>
              <th scope="col">{tr("样本", "Sample")}</th>
              <th scope="col">{unit}</th>
              {legend.length > 0 && (
                secondaryLabel !== undefined ? (
                  <th scope="col">{secondaryLabel}</th>
                ) : (
                  <>
                    <th scope="col">{tr("命中", "Hit")}</th>
                    <th scope="col">{tr("未命中", "Miss")}</th>
                  </>
                )
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <th scope="row">
                  {row.label === undefined ? row.id : `${row.label} · ${row.id}`}
                </th>
                <td className="mono">{formatFull(row.value)}</td>
                {legend.length > 0 && (
                  secondaryLabel !== undefined ? (
                    <td className="mono">
                      {(row.secondary ?? row.hit) === undefined
                        ? tr("未知", "Unknown")
                        : formatFull((row.secondary ?? row.hit)!)}
                    </td>
                  ) : (
                    <>
                      <td className="mono">
                        {row.hit === undefined ? tr("未知", "Unknown") : formatNumber(row.hit)}
                      </td>
                      <td className="mono">
                        {row.miss === undefined ? tr("未知", "Unknown") : formatNumber(row.miss)}
                      </td>
                    </>
                  )
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/**
 * Interactive SVG smooth area chart over an analytical micro-grid, featuring
 * pastel-luminous vertical gradient fills, optional dashed comparison line for
 * reported cache hits, glowing active point marker, and floating tooltip card.
 */
export function InteractiveAreaChart({
  unit,
  legend,
  rows,
  dataLabel,
  empty,
  accent = "sky",
  secondaryLabel,
}: {
  readonly unit: string;
  readonly legend: readonly string[];
  readonly rows: readonly ChartRow[];
  readonly dataLabel: string;
  readonly empty: string;
  readonly accent?: AreaAccent;
  readonly secondaryLabel?: string;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [wrapRef, { width, height }] = useChartSize();
  const gradId = useId();
  const color = AREA_COLORS[accent];
  const secondaryFor = (row: ChartRow): number | undefined =>
    secondaryLabel !== undefined ? (row.secondary ?? row.hit) : row.hit;
  const max = Math.max(
    ...rows.map((row) => Math.max(row.value, secondaryFor(row) ?? 0)),
    1
  );
  const activeIndex =
    hovered !== null && hovered < rows.length ? hovered : null;
  const activeRow = activeIndex === null ? undefined : rows[activeIndex];

  const padLeft = 48;
  const padRight = 22;
  const padTop = 16;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const baselineY = padTop + plotH;

  const coords = rows.map((row, index) => {
    const x =
      rows.length === 1
        ? padLeft + plotW / 2
        : padLeft + (index / (rows.length - 1)) * plotW;
    const y = padTop + plotH - (row.value / max) * plotH;
    const secVal = secondaryFor(row);
    const hitY =
      secVal === undefined
        ? undefined
        : padTop + plotH - (Math.min(secVal, max) / max) * plotH;
    return { x, y, hitY, row };
  });

  const mainPoints = coords.map((pt) => [pt.x, pt.y] as const);
  const linePath = buildSmoothPath(mainPoints);
  const firstPt = coords[0];
  const lastPt = coords.at(-1);
  const areaPath =
    firstPt !== undefined && lastPt !== undefined && coords.length > 1
      ? `${linePath} L ${lastPt.x.toFixed(1)} ${baselineY.toFixed(1)} L ${firstPt.x.toFixed(1)} ${baselineY.toFixed(1)} Z`
      : "";

  const secondaryPoints = coords.flatMap((pt) =>
    pt.hitY === undefined ? [] : [[pt.x, pt.hitY] as const]
  );
  const hasSecondarySeries =
    secondaryLabel !== undefined
      ? secondaryPoints.length > 1
      : coords.length > 1 && coords.every((pt) => pt.hitY !== undefined);
  const secondaryPath = hasSecondarySeries
    ? buildSmoothPath(secondaryPoints)
    : "";

  const activePoint = activeIndex === null ? undefined : coords[activeIndex];

  return (
    <div className="chart-shell">
      <div className="chart-meta-bar">
        <div className="chart-legend">
          <span className="chart-unit">{unit}</span>
          {legend.map((item, index) => (
            <span key={item} className="chart-legend-item">
              <span
                className={
                  index === 0 ? "chart-swatch-line" : "chart-swatch-dashed"
                }
                style={index === 0 ? { background: color } : undefined}
                aria-hidden="true"
              />
              {item}
            </span>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="chart-empty muted">
          <svg
            className="chart-empty-skeleton"
            viewBox="0 0 360 140"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line x1="0" y1="30" x2="360" y2="30" className="chart-grid-line" />
            <line x1="0" y1="75" x2="360" y2="75" className="chart-grid-line" />
            <line x1="0" y1="120" x2="360" y2="120" className="chart-grid-line" />
            <path
              d="M0 112 C48 96, 86 62, 138 74 C188 86, 232 42, 286 52 C320 58, 342 36, 360 40 L360 128 L0 128 Z"
              className="chart-empty-area"
            />
            <path
              d="M0 112 C48 96, 86 62, 138 74 C188 86, 232 42, 286 52 C320 58, 342 36, 360 40"
              className="chart-empty-line"
            />
          </svg>
          <span className="chart-empty-label">{empty}</span>
        </div>
      ) : (
        <div
          ref={wrapRef}
          className="chart-svg-wrap"
          onMouseLeave={() => setHovered(null)}
        >
          {activeRow !== undefined && activePoint !== undefined && (
            <ChartTooltip
              row={activeRow}
              unit={unit}
              anchorX={activePoint.x}
              width={width}
              secondaryLabel={secondaryLabel}
            />
          )}

          <svg
            className="chart-svg"
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={dataLabel}
          >
            <defs>
              <linearGradient id={`${gradId}-area`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={color} stopOpacity="0.24" />
                <stop offset="100%" stopColor={color} stopOpacity="0.01" />
              </linearGradient>
            </defs>

            <ChartMicroGrid
              padLeft={padLeft}
              padTop={padTop}
              plotW={plotW}
              plotH={plotH}
              max={max}
            />

            {/* Soft pastel gradient fill under primary spline */}
            {areaPath !== "" && (
              <path d={areaPath} fill={`url(#${gradId}-area)`} />
            )}

            {/* Optional dashed secondary series (reported cache hits) */}
            {secondaryPath !== "" && (
              <path
                d={secondaryPath}
                fill="none"
                stroke="var(--emerald)"
                strokeWidth="1.6"
                strokeDasharray="4 3"
                opacity="0.72"
              />
            )}

            {/* Primary smooth spline */}
            {coords.length > 1 && (
              <path
                d={linePath}
                fill="none"
                stroke={color}
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {/* Active vertical guide rule */}
            {activePoint !== undefined && (
              <line
                x1={activePoint.x}
                y1={padTop}
                x2={activePoint.x}
                y2={baselineY}
                stroke={color}
                strokeWidth="1"
                strokeDasharray="3 3"
                opacity="0.55"
              />
            )}

            {/* Interactive datum targets & markers (contiguous midpoint bands) */}
            {coords.map(({ x, y, hitY, row }, index) => {
              const isActive = activeIndex === index;
              const isHighlighted =
                isActive || (activeIndex === null && index === coords.length - 1);
              const showLabel = shouldShowAxisLabel(index, rows.length, plotW);
              const bandLeft =
                coords.length === 1 || index === 0
                  ? padLeft
                  : (coords[index - 1]!.x + x) / 2;
              const bandRight =
                coords.length === 1 || index === coords.length - 1
                  ? padLeft + plotW
                  : (x + coords[index + 1]!.x) / 2;

              return (
                <g
                  key={row.id}
                  className="chart-point-group"
                  data-active={isActive ? "true" : undefined}
                  onMouseEnter={() => setHovered(index)}
                  onFocus={() => setHovered(index)}
                  onBlur={() => setHovered(null)}
                  tabIndex={0}
                >
                  <title>
                    {`${row.label ?? row.id}: ${formatFull(row.value)} ${unit}`}
                  </title>
                  <rect
                    x={bandLeft}
                    y={padTop}
                    width={Math.max(1, bandRight - bandLeft)}
                    height={plotH}
                    fill="transparent"
                  />
                  {isActive && hitY !== undefined && (
                    <circle
                      cx={x}
                      cy={hitY}
                      r="3.2"
                      fill="var(--panel)"
                      stroke="var(--emerald)"
                      strokeWidth="1.8"
                    />
                  )}
                  {isHighlighted && (
                    <circle
                      cx={x}
                      cy={y}
                      r={isActive ? "9" : "6.5"}
                      fill={color}
                      opacity={isActive ? "0.22" : "0.14"}
                    />
                  )}
                  <circle
                    cx={x}
                    cy={y}
                    r={isActive ? "4.5" : isHighlighted ? "3.6" : "2.4"}
                    fill={isHighlighted ? color : "var(--panel)"}
                    stroke={isHighlighted ? "var(--panel)" : color}
                    strokeWidth={isHighlighted ? "2" : "1.5"}
                    opacity={isHighlighted || rows.length <= 16 ? 1 : 0}
                  />
                  {showLabel && (
                    <text
                      x={x}
                      y={height - 7}
                      textAnchor={
                        rows.length > 1 && index === rows.length - 1 ? "end" : "middle"
                      }
                      className="chart-axis-text"
                    >
                      {row.label ?? row.id}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <ChartDataTable
        dataLabel={dataLabel}
        unit={unit}
        legend={legend}
        rows={rows}
        secondaryLabel={secondaryLabel}
      />
    </div>
  );
}

/**
 * Interactive SVG stacked / single slim pill-bar chart with analytical
 * micro-grid, floating crisp tooltip card, and accessible fallback table.
 */
export function InteractiveBarChart({
  unit,
  legend,
  rows,
  dataLabel,
  empty,
  accent = "sky",
}: {
  readonly unit: string;
  readonly legend: readonly string[];
  readonly rows: readonly ChartRow[];
  readonly dataLabel: string;
  readonly empty: string;
  readonly accent?: "sky" | "lavender" | "cyan";
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const [wrapRef, { width, height }] = useChartSize();
  const gradId = useId();
  const max = Math.max(...rows.map((row) => row.value), 1);
  const activeIndex =
    hovered !== null && hovered < rows.length ? hovered : null;
  const activeRow = activeIndex === null ? undefined : rows[activeIndex];

  const padLeft = 48;
  const padRight = 12;
  const padTop = 16;
  const padBottom = 28;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const step = rows.length > 0 ? plotW / rows.length : plotW;
  const barW = Math.min(28, Math.max(2, step * 0.54));
  const isLavender = accent === "lavender" || accent === "cyan";
  const activeCx =
    activeIndex === null ? width / 2 : padLeft + activeIndex * step + step / 2;

  return (
    <div className="chart-shell">
      <div className="chart-meta-bar">
        <div className="chart-legend">
          <span className="chart-unit">{unit}</span>
          {legend.map((item, index) => (
            <span key={item} className="chart-legend-item">
              <span
                className={index === 0 ? "chart-swatch-hit" : "chart-swatch-miss"}
                aria-hidden="true"
              />
              {item}
            </span>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="chart-empty muted">
          <svg
            className="chart-empty-skeleton"
            viewBox="0 0 360 140"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <line x1="0" y1="30" x2="360" y2="30" className="chart-grid-line" />
            <line x1="0" y1="75" x2="360" y2="75" className="chart-grid-line" />
            <line x1="0" y1="120" x2="360" y2="120" className="chart-grid-line" />
            <rect x="24" y="84" width="26" height="36" rx="5" className="chart-empty-bar" />
            <rect x="70" y="58" width="26" height="62" rx="5" className="chart-empty-bar" />
            <rect x="116" y="72" width="26" height="48" rx="5" className="chart-empty-bar" />
            <rect x="162" y="42" width="26" height="78" rx="5" className="chart-empty-bar" />
            <rect x="208" y="64" width="26" height="56" rx="5" className="chart-empty-bar" />
            <rect x="254" y="50" width="26" height="70" rx="5" className="chart-empty-bar" />
            <rect x="300" y="76" width="26" height="44" rx="5" className="chart-empty-bar" />
          </svg>
          <span className="chart-empty-label">{empty}</span>
        </div>
      ) : (
        <div
          ref={wrapRef}
          className="chart-svg-wrap"
          onMouseLeave={() => setHovered(null)}
        >
          {activeRow !== undefined && (
            <ChartTooltip
              row={activeRow}
              unit={unit}
              anchorX={activeCx}
              width={width}
            />
          )}

          <svg
            className="chart-svg"
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label={dataLabel}
          >
            <defs>
              <linearGradient id={`${gradId}-primary`} x1="0" y1="0" x2="0" y2="1">
                <stop
                  offset="0%"
                  stopColor={isLavender ? "var(--lavender)" : "var(--sky)"}
                />
                <stop
                  offset="100%"
                  stopColor={isLavender ? "var(--lavender-deep)" : "var(--accent)"}
                  stopOpacity="0.86"
                />
              </linearGradient>
              <linearGradient id={`${gradId}-miss`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--lavender)" stopOpacity="0.74" />
                <stop offset="100%" stopColor="var(--lavender)" stopOpacity="0.34" />
              </linearGradient>
            </defs>

            <ChartMicroGrid
              padLeft={padLeft}
              padTop={padTop}
              plotW={plotW}
              plotH={plotH}
              max={max}
            />

            {/* Soft rounded pill bars */}
            {rows.map((row, index) => {
              const cx = padLeft + index * step + step / 2;
              const x = cx - barW / 2;
              const isActive = activeIndex === index;
              const isStacked = row.hit !== undefined && row.miss !== undefined;
              const totalH = Math.max(4, (row.value / max) * plotH);
              const hitH = isStacked
                ? row.hit! > 0
                  ? Math.max(3, (row.hit! / max) * plotH)
                  : 0
                : totalH;
              const missH = isStacked
                ? row.miss! > 0
                  ? Math.max(3, (row.miss! / max) * plotH)
                  : 0
                : 0;
              const hitY = padTop + plotH - hitH;
              const missY = Math.max(padTop, hitY - missH);
              const showLabel = shouldShowAxisLabel(index, rows.length, plotW);

              return (
                <g
                  key={row.id}
                  className="chart-bar-group"
                  data-active={isActive ? "true" : undefined}
                  onMouseEnter={() => setHovered(index)}
                  onFocus={() => setHovered(index)}
                  onBlur={() => setHovered(null)}
                  tabIndex={0}
                >
                  <title>{`${row.label ?? row.id}: ${formatFull(row.value)} ${unit}`}</title>
                  <rect
                    x={cx - step / 2}
                    y={padTop}
                    width={step}
                    height={plotH}
                    fill={isActive ? "var(--accent-soft)" : "transparent"}
                    rx="6"
                  />
                  {missH > 0 && (
                    <rect
                      x={x}
                      y={missY}
                      width={barW}
                      height={missH}
                      rx="4.5"
                      fill={`url(#${gradId}-miss)`}
                      opacity={activeIndex !== null && !isActive ? 0.48 : 1}
                    />
                  )}
                  {hitH > 0 && (
                    <rect
                      x={x}
                      y={hitY}
                      width={barW}
                      height={hitH}
                      rx={missH > 0 ? "2.5" : "5"}
                      fill={`url(#${gradId}-primary)`}
                      opacity={activeIndex !== null && !isActive ? 0.48 : 1}
                    />
                  )}
                  {showLabel && (
                    <text
                      x={cx}
                      y={height - 7}
                      textAnchor="middle"
                      className="chart-axis-text"
                    >
                      {row.label ?? row.id}
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      )}

      <ChartDataTable
        dataLabel={dataLabel}
        unit={unit}
        legend={legend}
        rows={rows}
      />
    </div>
  );
}

/**
 * Interactive smooth SVG area sparkline (Emerald trend spline with soft mint
 * gradient, glowing point halo, and hover/focus tooltip).
 */
export function AreaSparkline({
  samples,
  unit = "token",
  label,
  width = 148,
  height = 34,
}: {
  readonly samples: readonly number[];
  readonly unit?: string;
  readonly label?: string;
  readonly width?: number;
  readonly height?: number;
}) {
  useLocale();
  const resolvedLabel = label ?? tr("输入 token 趋势", "Input token trend");
  const gradId = useId();
  const [active, setActive] = useState<number | null>(null);

  if (samples.length === 0) {
    return <span className="muted" style={{ fontSize: 12 }}>{tr("暂无样本", "No samples")}</span>;
  }
  const safeActive = active !== null && active < samples.length ? active : null;
  const max = Math.max(...samples, 1);
  const padX = 5;
  const padY = 5;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const coords = samples.map((value, index) => {
    const x =
      samples.length === 1
        ? width / 2
        : padX + (index / (samples.length - 1)) * innerW;
    const y = padY + innerH - (value / max) * innerH;
    return [x, y, value] as const;
  });
  const linePath = buildSmoothPath(coords.map(([x, y]) => [x, y] as const));
  const last = coords.at(-1)!;
  const first = coords[0]!;
  const areaPath =
    coords.length > 1
      ? `${linePath} L ${last[0].toFixed(1)} ${height} L ${first[0].toFixed(1)} ${height} Z`
      : "";
  const activePoint = safeActive === null ? undefined : coords[safeActive];

  return (
    <div className="sparkline-wrap" onMouseLeave={() => setActive(null)}>
      <svg
        className="sparkline-svg"
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        role="img"
        aria-label={tr(`${resolvedLabel}（${samples.length} 个样本）`, `${resolvedLabel} (${samples.length} samples)`)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--emerald-bright)" stopOpacity="0.3" />
            <stop offset="100%" stopColor="var(--emerald-bright)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {areaPath !== "" && <path d={areaPath} fill={`url(#${gradId})`} />}
        {coords.length > 1 && (
          <path
            d={linePath}
            fill="none"
            stroke="var(--emerald)"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {coords.map(([x, y, val], index) => {
          const isCurrent =
            safeActive === index || (safeActive === null && index === coords.length - 1);
          return (
            <g
              key={index}
              className="sparkline-point"
              tabIndex={0}
              onMouseEnter={() => setActive(index)}
              onFocus={() => setActive(index)}
              onBlur={() => setActive(null)}
            >
              <title>{`#${index + 1}: ${formatNumber(val)} ${unit}`}</title>
              <circle cx={x} cy={y} r="7" fill="transparent" />
              {isCurrent && (
                <circle cx={x} cy={y} r="5.5" fill="var(--emerald-bright)" opacity="0.22" />
              )}
              <circle
                cx={x}
                cy={y}
                r={isCurrent ? "3.2" : "1.8"}
                fill="var(--emerald)"
                stroke={isCurrent ? "var(--panel)" : "none"}
                strokeWidth={isCurrent ? "1.4" : "0"}
                opacity={isCurrent ? 1 : 0.45}
              />
            </g>
          );
        })}
      </svg>
      {activePoint !== undefined && (
        <span className="sparkline-tip mono" role="status">
          #{safeActive! + 1} · {formatNumber(activePoint[2])} {unit}
        </span>
      )}
    </div>
  );
}
