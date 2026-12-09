import { useEffect, useMemo, useState } from "react";
import type {
  SkillFailedInvocationView,
  SkillMetricRunView,
  SkillMetricSkillView,
  SkillMetricSourceView,
  SkillMetricsResponse,
} from "@ludensagent/control-plane/api-types";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import { formatTime, shortTime } from "@ludensagent/console/format";
import {
  IconActivity,
  IconArrowUpRight,
  IconClock,
  IconLayers,
  IconRefresh,
  IconSliders,
  IconWrench,
  IconZap,
} from "@ludensagent/console/icons";
import {
  compactRunId,
  formatDuration,
} from "@ludensagent/console/pages/session-selectors";
import { Badge, ErrorNote } from "@ludensagent/console/ui";
import styles from "./sessions.module.css";

type BadgeTone = NonNullable<Parameters<typeof Badge>[0]["tone"]>;

export interface SessionSkillMetricsPanelProps {
  readonly sessionKey: string;
  readonly initialRunId?: string | undefined;
  readonly reloadToken?: number | undefined;
  readonly onOpenSettings?: (() => void) | undefined;
}

const INVOCATION_SOURCE_LABELS: Readonly<Record<SkillMetricSourceView, string>> = {
  execute: "直接调用",
  sequence: "序列调用",
  queued: "队列续接",
  standing_order: "常备响应",
};

const INVOCATION_STATUS_LABELS: Readonly<
  Record<SkillFailedInvocationView["status"], string>
> = {
  failed: "失败",
  rejected: "拒绝",
  unknown: "结果未知",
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
    { action: "first", text: "首页", target: 1, disabled: page <= 1 },
    { action: "prev", text: "上一页", target: page - 1, disabled: page <= 1 },
    {
      action: "next",
      text: "下一页",
      target: page + 1,
      disabled: page >= totalPages,
    },
    {
      action: "last",
      text: "末页",
      target: totalPages,
      disabled: page >= totalPages,
    },
  ] as const;

  return (
    <nav className={styles.paginationBar} aria-label={label}>
      <span className={styles.paginationInfo}>
        共 <strong className="mono">{totalItems}</strong> 项 · 显示{" "}
        <span className="mono">
          {startItem}–{endItem}
        </span>{" "}
        · 第 {page} / {totalPages} 页
      </span>

      <div className={styles.paginationControls}>
        <label className={styles.pageSizeLabel}>
          <span>每页</span>
          <select
            aria-label={`${label}每页条数`}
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
                {option} 项 / 页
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
        aria-label="Skill 执行失败率与异常统计"
      >
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconWrench size={15} className={styles.accentIcon} />
            <h2>Skill 执行失败率与异常统计</h2>
            {metrics !== undefined && (
              <Badge
                tone={metrics.enabled ? "positive" : "neutral"}
                dot={metrics.enabled}
              >
                {metrics.enabled ? "采集中" : "未开启采集"}
              </Badge>
            )}
            {selectedRunId !== null && (
              <>
                <Badge tone="info">
                  筛选 Run #{compactRunId(selectedRunId)}
                </Badge>
                <button
                  className="button sm text"
                  type="button"
                  onClick={() => selectRun(null)}
                >
                  查看全部 Run
                </button>
              </>
            )}
          </div>

          <div className="toolbar">
            <div className="segmented" role="group" aria-label="统计范围">
              <button
                type="button"
                aria-pressed={scope === "all"}
                onClick={() => {
                  setScope("all");
                  setSkillPage(1);
                  setFailurePage(1);
                }}
              >
                累计记录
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
                当前运行实例
              </button>
            </div>
            <button
              className="button sm"
              type="button"
              onClick={metricsRes.reload}
              disabled={metricsRes.loading}
            >
              <IconRefresh size={13} />
              <span>刷新指标</span>
            </button>
          </div>
        </div>

        <ErrorNote error={metricsRes.error} />

        {metrics !== undefined && !metrics.enabled && (
          <div className={styles.noticeBanner} role="note">
            <span>
              当前 Session 未开启 <code>debug.skillMetrics</code> 调试采集，运行期不会写入任何
              Skill 指标文件（对在线 Session 零额外开销）。
              {metrics.totalRecorded > 0
                ? `下方只读展示此前已保存的 ${metrics.totalRecorded} 条历史采样。`
                : "可在 Session 停止状态下开启采集，以便按 Run 统计失败率并定位失败的 Skill 调用。"}
            </span>
            {onOpenSettings !== undefined && (
              <button
                className="button sm primary"
                type="button"
                onClick={onOpenSettings}
              >
                <IconSliders size={13} />
                <span>前往开启采集</span>
              </button>
            )}
          </div>
        )}

        {metrics === undefined && metricsRes.loading ? (
          <p className="muted" role="status">
            正在读取 Skill 失败率统计…
          </p>
        ) : summary !== undefined && metrics !== undefined ? (
          <>
            <div className="kpi-strip" aria-label="Skill 失败率关键指标">
              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconZap size={14} />
                  <span>确认失败率</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">
                    {formatFailureRate(summary.failureRate)}
                  </strong>
                  <span
                    className="delta-pill"
                    data-tone={rateTone(summary.failureRate, summary.unknown)}
                  >
                    {summary.failureCount} / {summary.decided} 已判定
                  </span>
                </div>
                <small className="kpi-cell-sub">
                  仅统计失败与拒绝，不将结果未知折算为成功
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconActivity size={14} />
                  <span>调用结果分布</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">{summary.total}</strong>
                  <span className="delta-pill" data-tone="neutral">
                    总调用
                  </span>
                </div>
                <small className="kpi-cell-sub">
                  成功 {summary.completed} · 失败 {summary.failed} · 拒绝{" "}
                  {summary.rejected}
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconClock size={14} />
                  <span>结果未知 / 已取消</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">{summary.unknown}</strong>
                  {summary.unknown > 0 && (
                    <span className="delta-pill" data-tone="warning">
                      证据未确认
                    </span>
                  )}
                </div>
                <small className="kpi-cell-sub">
                  已取消 {summary.cancelled} · 与确认失败分开展示
                </small>
              </div>

              <div className="kpi-cell">
                <div className="kpi-cell-head">
                  <IconLayers size={14} />
                  <span>Run 覆盖范围</span>
                </div>
                <div className="kpi-cell-val">
                  <strong className="mono">
                    {selectedRunId === null
                      ? `${metrics.runs.length} 个 Run`
                      : `#${compactRunId(selectedRunId)}`}
                  </strong>
                </div>
                <small className="kpi-cell-sub">
                  当前范围采样 {metrics.totalRecorded} 条调用记录
                </small>
              </div>
            </div>

            <div
              className="stack-sm"
              aria-label="按 Run 拆分查看 Skill 指标"
            >
              <div className={styles.sectionHead}>
                <div className={styles.traceRow}>
                  <h3>按 Run 拆分查看</h3>
                  <Badge>{metrics.runs.length} 个 Run</Badge>
                </div>
                {selectedRunId !== null && (
                  <a
                    className="button sm text"
                    href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(selectedRunId)}`}
                  >
                    <span>在观察台查看该 Run</span>
                    <IconArrowUpRight size={12} />
                  </a>
                )}
              </div>

              {metrics.runs.length === 0 ? (
                <p className="muted">
                  当前范围内尚无关联到具体 Run 的 Skill 调用记录。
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
                      <strong className={styles.runPickId}>全部 Run</strong>
                    </span>
                    <span className={styles.runPillMeta}>
                      <span>{metrics.runs.length} 个 Run</span>
                      <span>· {metrics.totalRecorded} 条采样</span>
                    </span>
                    <span className="muted" style={{ fontSize: 11 }}>
                      汇总查看所有认知周期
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
                          <span>成 {run.completed}</span>
                          <span>· 败 {run.failed}</span>
                          <span>· 拒 {run.rejected}</span>
                          {run.unknown > 0 && <span>· 未知 {run.unknown}</span>}
                          {run.cancelled > 0 && <span>· 消 {run.cancelled}</span>}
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
            aria-label="按 Skill 统计失败率"
          >
            <div className={styles.sectionHead}>
              <div className={styles.traceRow}>
                <h3>按 Skill 统计失败率</h3>
                <Badge>
                  {filteredSkills.length} / {metrics.skills.length} 个技能
                </Badge>
              </div>
              <small className="muted">
                点击技能名称可在下方筛选该技能的具体失败调用
              </small>
            </div>

            <div className={styles.listToolbar}>
              <div className="toolbar">
                <div
                  className="filter-pills"
                  role="group"
                  aria-label="筛选统计技能"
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
                    全部 ({metrics.skills.length})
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
                    仅看有异常 ({problemSkillCount})
                  </button>
                </div>

                <select
                  aria-label="技能统计排序"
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
                  <option value="failures">按失败数排序</option>
                  <option value="rate">按失败率排序</option>
                  <option value="total">按总调用数排序</option>
                  <option value="name">按技能名称排序</option>
                </select>
              </div>

              {metrics.skills.length > 0 && (
                <input
                  type="search"
                  aria-label="搜索统计技能"
                  placeholder="搜索技能名称或错误码…"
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
              <p className="muted">当前筛选范围内尚无 Skill 调用记录。</p>
            ) : filteredSkills.length === 0 ? (
              <p className="muted">没有匹配当前筛选条件的技能统计项。</p>
            ) : (
              <>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">技能</th>
                        <th scope="col">类型</th>
                        <th scope="col">确认失败率</th>
                        <th scope="col">成功 / 失败 / 拒绝 / 未知 / 取消</th>
                        <th scope="col">总调用</th>
                        <th scope="col">主要错误码</th>
                        <th scope="col">最近异常 / 调用</th>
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
                  label="按 Skill 统计分页"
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
            aria-label="具体失败与异常调用明细"
          >
            <div className={styles.sectionHead}>
              <div className={styles.traceRow}>
                <h3>具体失败与异常调用明细</h3>
                <Badge
                  tone={filteredFailures.length > 0 ? "warning" : "positive"}
                >
                  {filteredFailures.length} 条记录
                </Badge>
              </div>
              {selectedSkillKey !== null && (
                <div className={styles.traceRow}>
                  <Badge tone="info">筛选技能: {selectedSkillKey}</Badge>
                  <button
                    className="button sm text"
                    type="button"
                    onClick={() => {
                      setSelectedSkillKey(null);
                      setFailurePage(1);
                    }}
                  >
                    清除技能筛选
                  </button>
                </div>
              )}
            </div>

            <div className={styles.listToolbar}>
              <div
                className="filter-pills"
                role="group"
                aria-label="按异常状态筛选调用明细"
              >
                {(
                  [
                    ["all", `全部异常 (${invocationCounts.total})`],
                    ["failed", `失败 (${invocationCounts.failed})`],
                    ["rejected", `拒绝 (${invocationCounts.rejected})`],
                    ["unknown", `结果未知 (${invocationCounts.unknown})`],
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
                按最新发生时间倒序展示具体哪一次 Skill 调用失败、拒绝或结果未确认
              </small>
            </div>

            {filteredFailures.length === 0 ? (
              <p className="muted">
                当前筛选条件下没有失败、拒绝或结果未知的 Skill 调用记录。
              </p>
            ) : (
              <>
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th scope="col">时间</th>
                        <th scope="col">Run</th>
                        <th scope="col">失败技能与步骤</th>
                        <th scope="col">状态 / 错误码</th>
                        <th scope="col">耗时</th>
                        <th scope="col">失败原因与追踪标识</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pagedFailures.map((item) => (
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
                                  title={`仅筛选 Run ${item.runId}`}
                                  onClick={() => selectRun(item.runId!)}
                                >
                                  <code className="mono">
                                    #{compactRunId(item.runId)}
                                  </code>
                                </button>
                                <a
                                  className={styles.inline}
                                  href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(item.runId)}`}
                                  title="在观察台打开该 Run"
                                >
                                  <span>观察台</span>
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
                                {INVOCATION_SOURCE_LABELS[item.source]}
                              </Badge>
                            </div>
                          </td>
                          <td>
                            <div className={styles.traceRow}>
                              <Badge tone={invocationStatusTone(item.status)} dot>
                                {INVOCATION_STATUS_LABELS[item.status]}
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
                                "未附带错误详情"}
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
                      ))}
                    </tbody>
                  </table>
                </div>

                <TablePagination
                  label="异常调用明细分页"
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
