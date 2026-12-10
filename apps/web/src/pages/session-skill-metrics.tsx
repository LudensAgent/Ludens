import { useEffect, useMemo, useState } from "react";
import type {
  SkillFailedInvocationView,
  SkillMetricRunView,
  SkillMetricSkillView,
  SkillMetricSourceView,
  SkillMetricsResponse,
} from "@ludensagent/control-plane/api-types";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { formatTime, shortTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  IconActivity,
  IconArrowUpRight,
  IconClock,
  IconLayers,
  IconRefresh,
  IconSliders,
  IconWrench,
  IconZap,
} from "@ludensagent/web/icons";
import {
  compactRunId,
  formatDuration,
} from "@ludensagent/web/pages/session-selectors";
import { Badge, ErrorNote } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

type BadgeTone = NonNullable<Parameters<typeof Badge>[0]["tone"]>;

export interface SessionSkillMetricsPanelProps {
  readonly sessionKey: string;
  readonly initialRunId?: string | undefined;
  readonly reloadToken?: number | undefined;
  readonly onOpenSettings?: (() => void) | undefined;
}

const INVOCATION_SOURCE_LABELS: Readonly<
  Record<SkillMetricSourceView, { readonly zh: string; readonly en: string }>
> = {
  execute: { zh: "直接调用", en: "Direct" },
  sequence: { zh: "序列调用", en: "Sequence" },
  queued: { zh: "队列续接", en: "Queued" },
  standing_order: { zh: "常备响应", en: "Standing Order" },
};

const INVOCATION_STATUS_LABELS: Readonly<
  Record<
    SkillFailedInvocationView["status"],
    { readonly zh: string; readonly en: string }
  >
> = {
  failed: { zh: "失败", en: "Failed" },
  rejected: { zh: "拒绝", en: "Rejected" },
  unknown: { zh: "结果未知", en: "Unknown" },
};

function formatFailureRate(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

function rateTone(rate: number | null, unknownCount = 0): BadgeTone {
  if (rate === null) {
    return unknownCount > 0 ? "warning" : "neutral";
  }
  if (rate >= 0.5) return "critical";
  if (rate > 0) return "warning";
  return "positive";
}

function invocationStatusTone(
  status: SkillFailedInvocationView["status"]
): BadgeTone {
  return status === "failed" ? "critical" : "warning";
}

function skillKeyOf(
  skill: Pick<SkillMetricSkillView, "namespace" | "skillId" | "version">
): string {
  return `${skill.namespace}.${skill.skillId}@${skill.version}`;
}

const PAGE_SIZE_OPTIONS = [5, 10, 20, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 10;

interface TablePaginationProps {
  readonly label: string;
  readonly totalItems: number;
  readonly page: number;
  readonly totalPages: number;
  readonly pageSize: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly onPageSizeChange: (nextPageSize: number) => void;
}

function TablePagination({
  label,
  totalItems,
  page,
  totalPages,
  pageSize,
  onPageChange,
  onPageSizeChange,
}: TablePaginationProps) {
  const startItem = (page - 1) * pageSize + 1;
  const endItem = Math.min(totalItems, page * pageSize);
  const navButtons = [
    { action: "first", text: tr("首页", "First"), target: 1, disabled: page <= 1 },
    { action: "prev", text: tr("上一页", "Prev"), target: page - 1, disabled: page <= 1 },
    {
      action: "next",
      text: tr("下一页", "Next"),
      target: page + 1,
      disabled: page >= totalPages,
    },
    {
      action: "last",
      text: tr("末页", "Last"),
      target: totalPages,
      disabled: page >= totalPages,
    },
  ] as const;

  return (
    <nav className={styles.paginationBar} aria-label={label}>
      <span className={styles.paginationInfo}>
        {tr("共 ", "Total ")}
        <strong className="mono">{totalItems}</strong>
        {tr(" 项 · 显示 ", " items · Showing ")}
        <span className="mono">
          {startItem}–{endItem}
        </span>
        {tr(` · 第 ${page} / ${totalPages} 页`, ` · Page ${page} / ${totalPages}`)}
      </span>

      <div className={styles.paginationControls}>
        <label className={styles.pageSizeLabel}>
          <span>{tr("每页", "Per page")}</span>
          <select
            aria-label={tr(`${label}每页条数`, `${label} items per page`)}
            className={styles.pageSizeSelect}
            value={String(pageSize)}
            onChange={(event) => {
              const parsed = Number(event.currentTarget.value);
              if (Number.isFinite(parsed) && parsed > 0) {
                onPageSizeChange(parsed);
              }
            }}
          >
            {PAGE_SIZE_OPTIONS.map((option) => (
              <option key={option} value={String(option)}>
                {tr(`${option} 项 / 页`, `${option} / page`)}
              </option>
            ))}
          </select>
        </label>

        <div className={styles.paginationButtons}>
          {navButtons.map((btn) => (
            <button
              key={btn.action}
              type="button"
              className="button sm"
              data-page-action={btn.action}
              disabled={btn.disabled}
              onClick={() => onPageChange(btn.target)}
            >
              {btn.text}
            </button>
          ))}
        </div>
      </div>
    </nav>
  );
}

export function SessionSkillMetricsPanel({
  sessionKey,
  initialRunId,
  reloadToken = 0,
  onOpenSettings,
}: SessionSkillMetricsPanelProps) {
  useLocale();
  const { api } = useConsole();
  const [scope, setScope] = useState<"all" | "current">("all");
  const [selectedRunId, setSelectedRunId] = useState<string | null>(
    () => initialRunId ?? null
  );
  const [skillFilter, setSkillFilter] = useState<"all" | "problem">("all");
  const [skillSort, setSkillSort] = useState<
    "failures" | "rate" | "total" | "name"
  >("failures");
  const [skillSearch, setSkillSearch] = useState("");
  const [skillPage, setSkillPage] = useState(1);
  const [skillPageSize, setSkillPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [invStatusFilter, setInvStatusFilter] = useState<
    "all" | "failed" | "rejected" | "unknown"
  >("all");
  const [selectedSkillKey, setSelectedSkillKey] = useState<string | null>(null);
  const [failurePage, setFailurePage] = useState(1);
  const [failurePageSize, setFailurePageSize] =
    useState<number>(DEFAULT_PAGE_SIZE);

  const selectRun = (nextRunId: string | null) => {
    setSelectedRunId(nextRunId);
    setSkillPage(1);
    setFailurePage(1);
  };

  useEffect(() => {
    setSelectedRunId(initialRunId ?? null);
    setSelectedSkillKey(null);
    setSkillPage(1);
    setFailurePage(1);
  }, [sessionKey, initialRunId]);

  const metricsRes = useResource<SkillMetricsResponse>(
    (signal) =>
      api.getSkillMetrics(
        sessionKey,
        {
          scope,
          failureLimit: 500,
          ...(selectedRunId === null ? {} : { runId: selectedRunId }),
        },
        { signal }
      ),
    [sessionKey, scope, selectedRunId, reloadToken]
  );

  const metrics = metricsRes.data;
  const summary = metrics?.summary;

  const problemSkillCount = useMemo(
    () =>
      (metrics?.skills ?? []).filter(
        (s) => s.failureCount > 0 || s.unknown > 0
      ).length,
    [metrics?.skills]
  );

  const filteredSkills = useMemo(() => {
    const list = metrics?.skills ?? [];
    const q = skillSearch.trim().toLowerCase();
    const visible = list.filter((skill) => {
      if (
        skillFilter === "problem" &&
        skill.failureCount === 0 &&
        skill.unknown === 0
      ) {
        return false;
      }
      if (q.length === 0) return true;
      const fullKey = skillKeyOf(skill).toLowerCase();
      if (fullKey.includes(q)) return true;
      return skill.topErrors.some((err) => err.code.toLowerCase().includes(q));
    });
    return [...visible].sort((left, right) => {
      if (skillSort === "rate") {
        const lr = left.failureRate ?? -1;
        const rr = right.failureRate ?? -1;
        if (rr !== lr) return rr - lr;
      } else if (skillSort === "total") {
        if (right.total !== left.total) return right.total - left.total;
      } else if (skillSort === "name") {
        return skillKeyOf(left).localeCompare(skillKeyOf(right));
      }
      if (right.failureCount !== left.failureCount) {
        return right.failureCount - left.failureCount;
      }
      const lr = left.failureRate ?? -1;
      const rr = right.failureRate ?? -1;
      if (rr !== lr) return rr - lr;
      if (right.total !== left.total) return right.total - left.total;
      return skillKeyOf(left).localeCompare(skillKeyOf(right));
    });
  }, [metrics?.skills, skillFilter, skillSearch, skillSort]);

  const invocationCounts = useMemo(() => {
    let total = 0;
    let failed = 0;
    let rejected = 0;
    let unknown = 0;
    for (const item of metrics?.failures ?? []) {
      if (selectedSkillKey !== null && skillKeyOf(item) !== selectedSkillKey) {
        continue;
      }
      total += 1;
      if (item.status === "failed") failed += 1;
      else if (item.status === "rejected") rejected += 1;
      else if (item.status === "unknown") unknown += 1;
    }
    return {
      total,
      failed,
      rejected,
      unknown,
    };
  }, [metrics?.failures, selectedSkillKey]);

  const filteredFailures = useMemo(() => {
    const list = metrics?.failures ?? [];
    return list.filter((item) => {
      if (invStatusFilter !== "all" && item.status !== invStatusFilter) {
        return false;
      }
      if (selectedSkillKey !== null && skillKeyOf(item) !== selectedSkillKey) {
        return false;
      }
      return true;
    });
  }, [metrics?.failures, invStatusFilter, selectedSkillKey]);

  const skillTotalPages = Math.max(
    1,
    Math.ceil(filteredSkills.length / skillPageSize)
  );
  const safeSkillPage = Math.min(skillPage, skillTotalPages);
  const pagedSkills = useMemo(() => {
    const start = (safeSkillPage - 1) * skillPageSize;
    return filteredSkills.slice(start, start + skillPageSize);
  }, [filteredSkills, safeSkillPage, skillPageSize]);

  const failureTotalPages = Math.max(
    1,
    Math.ceil(filteredFailures.length / failurePageSize)
  );
  const safeFailurePage = Math.min(failurePage, failureTotalPages);
  const pagedFailures = useMemo(() => {
    const start = (safeFailurePage - 1) * failurePageSize;
    return filteredFailures.slice(start, start + failurePageSize);
  }, [filteredFailures, safeFailurePage, failurePageSize]);

  const showTables =
    metrics !== undefined && (metrics.enabled || metrics.totalRecorded > 0);

  return (
    <div className="stack">
      <section
        className="panel stack"
        aria-label={tr("Skill 执行失败率与异常统计", "Skill Failure Rate & Error Metrics")}
      >
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconWrench size={15} className={styles.accentIcon} />
            <h2>{tr("Skill 执行失败率与异常统计", "Skill Failure Rate & Error Metrics")}</h2>
            {metrics !== undefined && (
              <Badge
                tone={metrics.enabled ? "positive" : "neutral"}
                dot={metrics.enabled}
              >
                {metrics.enabled ? tr("采集中", "Collecting") : tr("未开启采集", "Collection Off")}
              </Badge>
            )}
            {selectedRunId !== null && (
              <>
                <Badge tone="info">
                  {tr(`筛选 Run #${compactRunId(selectedRunId)}`, `Run #${compactRunId(selectedRunId)}`)}
                </Badge>
                <button
                  className="button sm text"
                  type="button"
                  onClick={() => selectRun(null)}
                >
                  {tr("查看全部 Run", "View All Runs")}
                </button>
              </>
            )}
          </div>

          <div className="toolbar">
            <div className="segmented" role="group" aria-label={tr("统计范围", "Metrics Scope")}>
              <button
                type="button"
                aria-pressed={scope === "all"}
                onClick={() => {
                  setScope("all");
                  setSkillPage(1);
                  setFailurePage(1);
                }}
              >
                {tr("累计记录", "All Recorded")}
              </button>
              <button
                type="button"
                aria-pressed={scope === "current"}
                onClick={() => {
                  setScope("current");
                  setSkillPage(1);
                  setFailurePage(1);
                }}
              >
                {tr("当前运行实例", "Current Runtime")}
              </button>
            </div>
            <button
              className="button sm"
              type="button"
              onClick={metricsRes.reload}
              disabled={metricsRes.loading}
            >
              <IconRefresh size={13} />
              <span>{tr("刷新指标", "Refresh Metrics")}</span>
            </button>
          </div>
        </div>

        <ErrorNote error={metricsRes.error} />

        {metrics !== undefined && !metrics.enabled && (
          <div className={styles.noticeBanner} role="note">
            <span>
              {tr("当前 Session 未开启 ", "Debug collection (")}
              <code>debug.skillMetrics</code>
              {tr(
                " 调试采集，运行期不会写入任何 Skill 指标文件（对在线 Session 零额外开销）。",
                ") is disabled for this session. No skill metrics files are written at runtime (zero overhead)."
              )}
              {metrics.totalRecorded > 0
                ? tr(
                    `下方只读展示此前已保存的 ${metrics.totalRecorded} 条历史采样。`,
                    ` Showing ${metrics.totalRecorded} previously recorded samples read-only below.`
                  )
                : tr(
                    "可在 Session 停止状态下开启采集，以便按 Run 统计失败率并定位失败的 Skill 调用。",
                    " Enable collection while the session is stopped to track per-run failure rates and inspect failed skill calls."
                  )}
            </span>
            {onOpenSettings !== undefined && (
              <button
                className="button sm primary"
                type="button"
                onClick={onOpenSettings}
              >
                <IconSliders size={13} />
                <span>{tr("前往开启采集", "Enable Collection")}</span>
              </button>
            )}
          </div>
        )}

        {metrics === undefined && metricsRes.loading ? (
          <p className="muted" role="status">
            {tr("正在读取 Skill 失败率统计…", "Loading skill failure rate metrics…")}
          </p>
        ) : summary !== undefined && metrics !== undefined ? (
          <>
            <div className="kpi-strip" aria-label={tr("Skill 失败率关键指标", "Skill Failure Rate KPIs")}>
              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconZap size={14} />
                  <span>{tr("确认失败率", "Confirmed Failure Rate")}</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">
                    {formatFailureRate(summary.failureRate)}
                  </strong>
                  <span
                    className="delta-pill"
                    data-tone={rateTone(summary.failureRate, summary.unknown)}
                  >
                    {tr(
                      `${summary.failureCount} / ${summary.decided} 已判定`,
                      `${summary.failureCount} / ${summary.decided} decided`
                    )}
                  </span>
                </div>
                <small className="kpi-cell-sub">
                  {tr(
                    "仅统计失败与拒绝，不将结果未知折算为成功",
                    "Counts failed and rejected only; unknown outcomes are not treated as success"
                  )}
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconActivity size={14} />
                  <span>{tr("调用结果分布", "Outcome Breakdown")}</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">{summary.total}</strong>
                  <span className="delta-pill" data-tone="neutral">
                    {tr("总调用", "Total")}
                  </span>
                </div>
                <small className="kpi-cell-sub">
                  {tr(
                    `成功 ${summary.completed} · 失败 ${summary.failed} · 拒绝 ${summary.rejected}`,
                    `OK ${summary.completed} · Failed ${summary.failed} · Rejected ${summary.rejected}`
                  )}
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconClock size={14} />
                  <span>{tr("结果未知 / 已取消", "Unknown / Cancelled")}</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">{summary.unknown}</strong>
                  {summary.unknown > 0 && (
                    <span className="delta-pill" data-tone="warning">
                      {tr("证据未确认", "Unverified")}
                    </span>
                  )}
                </div>
                <small className="kpi-cell-sub">
                  {tr(
                    `已取消 ${summary.cancelled} · 与确认失败分开展示`,
                    `Cancelled ${summary.cancelled} · Shown separately from confirmed failures`
                  )}
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconLayers size={14} />
                  <span>{tr("Run 覆盖范围", "Run Coverage")}</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">
                    {selectedRunId === null
                      ? tr(`${metrics.runs.length} 个 Run`, `${metrics.runs.length} runs`)
                      : `#${compactRunId(selectedRunId)}`}
                  </strong>
                </div>
                <small className="kpi-cell-sub">
                  {tr(
                    `当前范围采样 ${metrics.totalRecorded} 条调用记录`,
                    `${metrics.totalRecorded} recorded invocations in scope`
                  )}
                </small>
              </div>
            </div>

            <div
              className="stack-sm"
              aria-label={tr("按 Run 拆分查看 Skill 指标", "Skill Metrics by Run")}
            >
              <div className={styles.sectionHead}>
                <div className={styles.traceRow}>
                  <h3>{tr("按 Run 拆分查看", "Breakdown by Run")}</h3>
                  <Badge>{tr(`${metrics.runs.length} 个 Run`, `${metrics.runs.length} runs`)}</Badge>
                </div>
                {selectedRunId !== null && (
                  <a
                    className="button sm text"
                    href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(selectedRunId)}`}
                  >
                    <span>{tr("在观察台查看该 Run", "View Run in Overview")}</span>
                    <IconArrowUpRight size={12} />
                  </a>
                )}
              </div>

              {metrics.runs.length === 0 ? (
                <p className="muted">
                  {tr(
                    "当前范围内尚无关联到具体 Run 的 Skill 调用记录。",
                    "No skill invocations linked to a specific run in this scope."
                  )}
                </p>
              ) : (
                <div className={styles.runStripTrack}>
                  <button
                    type="button"
                    className={`${styles.runPill} ${styles.runMetricButton}`}
                    aria-pressed={selectedRunId === null}
                    data-active={selectedRunId === null ? "true" : undefined}
                    onClick={() => selectRun(null)}
                  >
                    <span className={styles.runPillHead}>
                      <span
                        className={styles.runPillDot}
                        data-tone="info"
                        aria-hidden="true"
                      />
                      <strong className={styles.runPickId}>{tr("全部 Run", "All Runs")}</strong>
                    </span>
                    <span className={styles.runPillMeta}>
                      <span>{tr(`${metrics.runs.length} 个 Run`, `${metrics.runs.length} runs`)}</span>
                      <span>{tr(`· ${metrics.totalRecorded} 条采样`, `· ${metrics.totalRecorded} samples`)}</span>
                    </span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      {tr("汇总查看所有认知周期", "Aggregate across all runs")}
                    </span>
                  </button>

                  {metrics.runs.map((run: SkillMetricRunView) => {
                    const active = selectedRunId === run.runId;
                    const tone = rateTone(run.failureRate, run.unknown);
                    return (
                      <button
                        key={run.runId}
                        type="button"
                        className={`${styles.runPill} ${styles.runMetricButton}`}
                        aria-pressed={active}
                        data-active={active ? "true" : undefined}
                        title={run.runId}
                        onClick={() => selectRun(active ? null : run.runId)}
                      >
                        <span className={styles.runPillHead}>
                          <span
                            className={styles.runPillDot}
                            data-tone={tone}
                            aria-hidden="true"
                          />
                          <strong className={`mono ${styles.runPickId}`}>
                            #{compactRunId(run.runId)}
                          </strong>
                          <Badge tone={tone}>
                            {formatFailureRate(run.failureRate)}
                          </Badge>
                        </span>
                        <span className={styles.runPillMeta}>
                          <span>{tr(`成 ${run.completed}`, `OK ${run.completed}`)}</span>
                          <span>{tr(`· 败 ${run.failed}`, `· Fail ${run.failed}`)}</span>
                          <span>{tr(`· 拒 ${run.rejected}`, `· Rej ${run.rejected}`)}</span>
                          {run.unknown > 0 && <span>{tr(`· 未知 ${run.unknown}`, `· Unk ${run.unknown}`)}</span>}
                          {run.cancelled > 0 && <span>{tr(`· 消 ${run.cancelled}`, `· Can ${run.cancelled}`)}</span>}
                        </span>
                        <code className={styles.runTrigger}>
                          {run.failedSkills.length > 0
                            ? run.failedSkills.join(", ")
                            : shortTime(run.lastAtMs)}
                        </code>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </>
        ) : null}
      </section>

      {showTables && metrics !== undefined && (
        <>
          <section
            className="panel stack"
            aria-label={tr("按 Skill 统计失败率", "Failure Rate by Skill")}
          >
            <div className={styles.sectionHead}>
              <div className={styles.traceRow}>
                <h3>{tr("按 Skill 统计失败率", "Failure Rate by Skill")}</h3>
                <Badge>
                  {tr(
                    `${filteredSkills.length} / ${metrics.skills.length} 个技能`,
                    `${filteredSkills.length} / ${metrics.skills.length} skills`
                  )}
                </Badge>
              </div>
              <small className="muted">
                {tr(
                  "点击技能名称可在下方筛选该技能的具体失败调用",
                  "Click a skill name to filter its failed invocations below"
                )}
              </small>
            </div>

            <div className={styles.listToolbar}>
              <div className="toolbar">
                <div
                  className="filter-pills"
                  role="group"
                  aria-label={tr("筛选统计技能", "Filter skills")}
                >
                  <button
                    type="button"
                    className="filter-pill"
                    aria-pressed={skillFilter === "all"}
                    onClick={() => {
                      setSkillFilter("all");
                      setSkillPage(1);
                    }}
                  >
                    {tr(`全部 (${metrics.skills.length})`, `All (${metrics.skills.length})`)}
                  </button>
                  <button
                    type="button"
                    className="filter-pill"
                    aria-pressed={skillFilter === "problem"}
                    onClick={() => {
                      setSkillFilter("problem");
                      setSkillPage(1);
                    }}
                  >
                    {tr(`仅看有异常 (${problemSkillCount})`, `Issues Only (${problemSkillCount})`)}
                  </button>
                </div>

                <select
                  aria-label={tr("技能统计排序", "Sort skills")}
                  value={skillSort}
                  onChange={(e) => {
                    setSkillSort(
                      e.currentTarget.value as
                        | "failures"
                        | "rate"
                        | "total"
                        | "name"
                    );
                    setSkillPage(1);
                  }}
                >
                  <option value="failures">{tr("按失败数排序", "Sort by Failures")}</option>
                  <option value="rate">{tr("按失败率排序", "Sort by Failure Rate")}</option>
                  <option value="total">{tr("按总调用数排序", "Sort by Total Calls")}</option>
                  <option value="name">{tr("按技能名称排序", "Sort by Skill Name")}</option>
                </select>
              </div>

              {metrics.skills.length > 0 && (
                <input
                  type="search"
                  aria-label={tr("搜索统计技能", "Search skills")}
                  placeholder={tr("搜索技能名称或错误码…", "Search skill name or error code…")}
                  value={skillSearch}
                  onChange={(e) => {
                    setSkillSearch(e.currentTarget.value);
                    setSkillPage(1);
                  }}
                  className={styles.searchInput}
                />
              )}
            </div>

            {metrics.skills.length === 0 ? (
              <p className="muted">
                {tr("当前筛选范围内尚无 Skill 调用记录。", "No skill invocations recorded in this scope.")}
              </p>
            ) : filteredSkills.length === 0 ? (
              <p className="muted">
                {tr("没有匹配当前筛选条件的技能统计项。", "No skills match the current filter.")}
              </p>
            ) : (
              <>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">{tr("技能", "Skill")}</th>
                        <th scope="col">{tr("类型", "Kind")}</th>
                        <th scope="col">{tr("确认失败率", "Confirmed Failure Rate")}</th>
                        <th scope="col">{tr("成功 / 失败 / 拒绝 / 未知 / 取消", "OK / Fail / Rej / Unk / Can")}</th>
                        <th scope="col">{tr("总调用", "Total")}</th>
                        <th scope="col">{tr("主要错误码", "Top Errors")}</th>
                        <th scope="col">{tr("最近异常 / 调用", "Last Error / Call")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedSkills.map((skill) => {
                        const key = skillKeyOf(skill);
                        const isSelected = selectedSkillKey === key;
                        const tone = rateTone(skill.failureRate, skill.unknown);
                        const barPct =
                          skill.failureRate === null
                            ? 0
                            : Math.round(skill.failureRate * 100);
                        return (
                          <tr key={key}>
                            <th scope="row">
                              <button
                                type="button"
                                className={styles.skillSelectBtn}
                                data-selected={isSelected ? "true" : undefined}
                                aria-pressed={isSelected}
                                onClick={() => {
                                  setSelectedSkillKey(isSelected ? null : key);
                                  setFailurePage(1);
                                }}
                              >
                                <code>{key}</code>
                              </button>
                            </th>
                            <td>
                              <Badge
                                tone={
                                  skill.kind === "derived"
                                    ? "positive"
                                    : skill.kind === "base"
                                      ? "info"
                                      : "neutral"
                                }
                              >
                                {skill.kind}
                              </Badge>
                            </td>
                            <td>
                              <div className={styles.rateCell}>
                                <Badge tone={tone}>
                                  {formatFailureRate(skill.failureRate)}
                                </Badge>
                                <div
                                  className={styles.rateTrack}
                                  aria-hidden="true"
                                >
                                  <div
                                    className={styles.rateFill}
                                    data-tone={tone}
                                    style={{ width: `${barPct}%` }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td className="mono">
                              {skill.completed} / {skill.failed} /{" "}
                              {skill.rejected} / {skill.unknown} /{" "}
                              {skill.cancelled}
                            </td>
                            <td className="mono">{skill.total}</td>
                            <td>
                              {skill.topErrors.length === 0 ? (
                                <span className="muted">—</span>
                              ) : (
                                <div className={styles.traceRow}>
                                  {skill.topErrors.map((err) => (
                                    <Badge key={err.code} tone="neutral">
                                      <code>{err.code}</code> ×{err.count}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                            </td>
                            <td className="mono muted">
                              {shortTime(
                                skill.lastFailedAt ??
                                  skill.lastInvokedAt ??
                                  undefined
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <TablePagination
                  label={tr("按 Skill 统计分页", "Skill metrics pagination")}
                  totalItems={filteredSkills.length}
                  page={safeSkillPage}
                  totalPages={skillTotalPages}
                  pageSize={skillPageSize}
                  onPageChange={setSkillPage}
                  onPageSizeChange={(nextSize) => {
                    setSkillPageSize(nextSize);
                    setSkillPage(1);
                  }}
                />
              </>
            )}
          </section>

          <section
            className="panel stack"
            aria-label={tr("具体失败与异常调用明细", "Failed & Abnormal Invocations")}
          >
            <div className={styles.sectionHead}>
              <div className={styles.traceRow}>
                <h3>{tr("具体失败与异常调用明细", "Failed & Abnormal Invocations")}</h3>
                <Badge
                  tone={filteredFailures.length > 0 ? "warning" : "positive"}
                >
                  {tr(`${filteredFailures.length} 条记录`, `${filteredFailures.length} records`)}
                </Badge>
              </div>
              {selectedSkillKey !== null && (
                <div className={styles.traceRow}>
                  <Badge tone="info">
                    {tr(`筛选技能: ${selectedSkillKey}`, `Skill: ${selectedSkillKey}`)}
                  </Badge>
                  <button
                    className="button sm text"
                    type="button"
                    onClick={() => {
                      setSelectedSkillKey(null);
                      setFailurePage(1);
                    }}
                  >
                    {tr("清除技能筛选", "Clear Skill Filter")}
                  </button>
                </div>
              )}
            </div>

            <div className={styles.listToolbar}>
              <div
                className="filter-pills"
                role="group"
                aria-label={tr("按异常状态筛选调用明细", "Filter invocations by error status")}
              >
                {(
                  [
                    ["all", tr(`全部异常 (${invocationCounts.total})`, `All Issues (${invocationCounts.total})`)],
                    ["failed", tr(`失败 (${invocationCounts.failed})`, `Failed (${invocationCounts.failed})`)],
                    ["rejected", tr(`拒绝 (${invocationCounts.rejected})`, `Rejected (${invocationCounts.rejected})`)],
                    ["unknown", tr(`结果未知 (${invocationCounts.unknown})`, `Unknown (${invocationCounts.unknown})`)],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={invStatusFilter === key}
                    onClick={() => {
                      setInvStatusFilter(key);
                      setFailurePage(1);
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <small className="muted">
                {tr(
                  "按最新发生时间倒序展示具体哪一次 Skill 调用失败、拒绝或结果未确认",
                  "Most recent first: failed, rejected, or unverified skill invocations"
                )}
              </small>
            </div>

            {filteredFailures.length === 0 ? (
              <p className="muted">
                {tr(
                  "当前筛选条件下没有失败、拒绝或结果未知的 Skill 调用记录。",
                  "No failed, rejected, or unknown skill invocations match this filter."
                )}
              </p>
            ) : (
              <>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">{tr("时间", "Time")}</th>
                        <th scope="col">Run</th>
                        <th scope="col">{tr("失败技能与步骤", "Skill & Step")}</th>
                        <th scope="col">{tr("状态 / 错误码", "Status / Error Code")}</th>
                        <th scope="col">{tr("耗时", "Duration")}</th>
                        <th scope="col">{tr("失败原因与追踪标识", "Reason & Trace IDs")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedFailures.map((item) => {
                        const sourceLabel = INVOCATION_SOURCE_LABELS[item.source];
                        const statusLabel = INVOCATION_STATUS_LABELS[item.status];
                        return (
                          <tr key={item.id}>
                            <td className="mono" title={formatTime(item.atMs)}>
                              {shortTime(item.atMs)}
                            </td>
                            <td>
                              {item.runId === undefined ? (
                                <span className="muted">—</span>
                              ) : (
                                <div className={styles.traceRow}>
                                  <button
                                    type="button"
                                    className={styles.skillSelectBtn}
                                    title={tr(`仅筛选 Run ${item.runId}`, `Filter to Run ${item.runId}`)}
                                    onClick={() => selectRun(item.runId!)}
                                  >
                                    <code className="mono">
                                      #{compactRunId(item.runId)}
                                    </code>
                                  </button>
                                  <a
                                    className={styles.inline}
                                    href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(item.runId)}`}
                                    title={tr("在观察台打开该 Run", "Open this Run in Overview")}
                                  >
                                    <span>{tr("观察台", "Overview")}</span>
                                    <IconArrowUpRight size={11} />
                                  </a>
                                </div>
                              )}
                            </td>
                            <td>
                              <div className={styles.traceRow}>
                                <code>{skillKeyOf(item)}</code>
                                {item.stepCallId !== undefined && (
                                  <Badge tone="neutral">
                                    step <code>{item.stepCallId}</code>
                                  </Badge>
                                )}
                                <Badge>
                                  {tr(sourceLabel.zh, sourceLabel.en)}
                                </Badge>
                              </div>
                            </td>
                            <td>
                              <div className={styles.traceRow}>
                                <Badge tone={invocationStatusTone(item.status)} dot>
                                  {tr(statusLabel.zh, statusLabel.en)}
                                </Badge>
                                {item.errorCode !== undefined && (
                                  <code>{item.errorCode}</code>
                                )}
                              </div>
                            </td>
                            <td className="mono">
                              {formatDuration(item.durationMs)}
                            </td>
                            <td>
                              <div>
                                {item.errorMessage ??
                                  item.summary ??
                                  tr("未附带错误详情", "No error details")}
                              </div>
                              <div className={styles.invocationMeta}>
                                {item.executionId !== undefined && (
                                  <span className="mono">
                                    exec <code>{item.executionId}</code>
                                  </span>
                                )}
                                {item.toolCallId !== undefined && (
                                  <span className="mono">
                                    tool <code>{item.toolCallId}</code>
                                  </span>
                                )}
                                {item.turnId !== undefined && (
                                  <span className="mono">
                                    turn <code>{item.turnId}</code>
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <TablePagination
                  label={tr("异常调用明细分页", "Failed invocations pagination")}
                  totalItems={filteredFailures.length}
                  page={safeFailurePage}
                  totalPages={failureTotalPages}
                  pageSize={failurePageSize}
                  onPageChange={setFailurePage}
                  onPageSizeChange={(nextSize) => {
                    setFailurePageSize(nextSize);
                    setFailurePage(1);
                  }}
                />
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
