import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  AffectVectorView,
  AgendaItemView,
  SessionAffectStatusView,
  WorkingContextView,
} from "@ludensagent/control-plane/api-types";
import { useConsole } from "@ludensagent/console/console-context";
import { formatTime, shortTime } from "@ludensagent/console/format";
import { tr, useLocale } from "@ludensagent/console/i18n";
import { IconBrain, IconLayers, IconRefresh, IconSliders } from "@ludensagent/console/icons";
import { useAction } from "@ludensagent/console/pages/use-action";
import { useToast } from "@ludensagent/console/toast";
import { Badge, EmptyState, ErrorNote } from "@ludensagent/console/ui";
import styles from "./sessions.module.css";

type AffectDimensionKey = keyof AffectVectorView;

const AFFECT_DIMENSIONS: readonly {
  readonly key: AffectDimensionKey;
  readonly label: string;
  readonly description: string;
  readonly tone: "positive" | "warning" | "critical" | "info";
}[] = [
  { key: "energy", label: "精力 (energy)", description: "专注耐力：停滞、高频失败或重大受挫时消耗，平稳推进、休整或切出卡关阶段时恢复", tone: "positive" },
  { key: "boredom", label: "无聊 (boredom)", description: "重复动作、等待或长期无进展时上升，切换新方向或完成阶段时回落", tone: "warning" },
  { key: "frustration", label: "烦躁 (frustration)", description: "连续失败、受挫或停滞时累积，推进进展或切换阶段后逐步释放", tone: "critical" },
  { key: "satisfaction", label: "满足 (satisfaction)", description: "完成检查项、实质阶段或里程碑时提升，并维持一段正向余温", tone: "positive" },
  { key: "curiosity", label: "好奇 (curiosity)", description: "遇到新发现或新里程碑时提升（带冷却防刷屏），随后自然回归基线", tone: "info" },
];

const AFFECT_LABEL_META: Readonly<
  Record<string, { readonly label: string; readonly tone: "positive" | "info" | "warning" | "critical" }>
> = {
  steady: { label: "平稳", tone: "positive" },
  focused: { label: "专注", tone: "positive" },
  energetic: { label: "精力充沛", tone: "positive" },
  satisfied: { label: "满足", tone: "positive" },
  curious: { label: "好奇", tone: "info" },
  engaged: { label: "投入", tone: "info" },
  tired: { label: "疲惫", tone: "warning" },
  fatigued: { label: "倦怠", tone: "warning" },
  bored: { label: "无聊", tone: "warning" },
  restless: { label: "躁动", tone: "warning" },
  discouraged: { label: "受挫", tone: "critical" },
  frustrated: { label: "烦躁", tone: "critical" },
  stuck: { label: "卡壳", tone: "critical" },
};

function formatMinutes(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0 分钟";
  if (value < 1) return `${value.toFixed(1)} 分钟`;
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)} 分钟`;
}

const DEFAULT_AFFECT_VALUES: AffectVectorView = {
  energy: 0.9,
  boredom: 0.2,
  frustration: 0,
  satisfaction: 0.4,
  curiosity: 0.6,
};

const AGENDA_STATUS_META: Readonly<
  Record<
    AgendaItemView["status"],
    { readonly label: string; readonly tone: "info" | "positive" | "neutral" | "warning" }
  >
> = {
  active: { label: "进行中", tone: "info" },
  open: { label: "待选", tone: "neutral" },
  done: { label: "已完成", tone: "positive" },
  dropped: { label: "已放弃", tone: "warning" },
};

const AGENDA_KIND_LABEL: Readonly<Record<AgendaItemView["kind"], string>> = {
  goal: "目标",
  idea: "点子",
  question: "疑问",
};

const AGENDA_HORIZON_LABEL: Readonly<Record<AgendaItemView["horizon"], string>> = {
  soon: "近期",
  later: "以后",
};

function vectorToDraft(vector: AffectVectorView): Record<AffectDimensionKey, string> {
  return {
    energy: vector.energy.toFixed(2),
    boredom: vector.boredom.toFixed(2),
    frustration: vector.frustration.toFixed(2),
    satisfaction: vector.satisfaction.toFixed(2),
    curiosity: vector.curiosity.toFixed(2),
  };
}

function parseDraftVector(
  draft: Readonly<Record<AffectDimensionKey, string>>
): { readonly vector?: AffectVectorView; readonly error?: string } {
  const result: Record<string, number> = {};
  for (const dim of AFFECT_DIMENSIONS) {
    const raw = draft[dim.key].trim();
    if (raw.length === 0) {
      return { error: `请填写「${dim.label}」数值（0.00–1.00）。` };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      return { error: `「${dim.label}」必须是 0 到 1 之间的有限数字。` };
    }
    result[dim.key] = Math.round(parsed * 1000) / 1000;
  }
  return { vector: result as unknown as AffectVectorView };
}

export function SessionMindPanel({
  sessionKey,
  affectEnabled,
  affect,
  affectLoading,
  affectError,
  agenda,
  agendaLoading,
  agendaError,
  activeWorkspaceId,
  workspaces,
  workspaceLoading,
  workspaceError,
  onRefresh,
  onAffectUpdated,
  onOpenSettings,
}: {
  readonly sessionKey: string;
  readonly affectEnabled: boolean;
  readonly affect: SessionAffectStatusView | null;
  readonly affectLoading: boolean;
  readonly affectError: unknown;
  readonly agenda: readonly AgendaItemView[];
  readonly agendaLoading: boolean;
  readonly agendaError: unknown;
  readonly onRefresh: () => void;
  readonly onAffectUpdated: (next: SessionAffectStatusView) => void;
  readonly onOpenSettings?: () => void;
} & WorkspacePanelProps) {
  useLocale();
  const { api } = useConsole();
  const toast = useToast();
  const saveAction = useAction();
  const [draft, setDraft] = useState<Record<AffectDimensionKey, string>>(() =>
    vectorToDraft(affect?.vector ?? DEFAULT_AFFECT_VALUES)
  );
  const [dirty, setDirty] = useState(false);
  const [validationError, setValidationError] = useState("");
  const [agendaFilter, setAgendaFilter] = useState<"all" | "pending" | "closed">("all");

  useEffect(() => {
    if (!dirty && affect !== null) {
      setDraft(vectorToDraft(affect.vector));
    }
  }, [affect, dirty]);

  useEffect(() => {
    setDirty(false);
    setValidationError("");
  }, [sessionKey]);

  const agendaCounts = useMemo(() => {
    let active = 0;
    let open = 0;
    let closed = 0;
    for (const item of agenda) {
      if (item.status === "active") active += 1;
      else if (item.status === "open") open += 1;
      else closed += 1;
    }
    return { total: agenda.length, active, open, closed };
  }, [agenda]);

  const filteredAgenda = useMemo(() => {
    if (agendaFilter === "pending") {
      return agenda.filter((item) => item.status === "active" || item.status === "open");
    }
    if (agendaFilter === "closed") {
      return agenda.filter((item) => item.status === "done" || item.status === "dropped");
    }
    return agenda;
  }, [agenda, agendaFilter]);

  const updateDimension = (key: AffectDimensionKey, value: string) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
    if (validationError !== "") setValidationError("");
  };

  const submitAffect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError("");
    const parsed = parseDraftVector(draft);
    if (parsed.error !== undefined || parsed.vector === undefined) {
      setValidationError(parsed.error ?? "情绪数值无效。");
      return;
    }
    const response = await saveAction.run(() =>
      api.updateAffect(sessionKey, parsed.vector!)
    );
    if (response !== undefined) {
      setDraft(vectorToDraft(response.affect.vector));
      setDirty(false);
      onAffectUpdated(response.affect);
      toast.push("情绪数值已更新。", "positive");
    }
  };

  const affectAndAgenda = (
    <div className={styles.bottomGrid}>
      <section className="panel stack" aria-label="情绪状态与调节">
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconBrain size={15} className={styles.accentIcon} />
            <h2>{tr("情绪状态（Affect）", "Affect State")}</h2>
            <Badge tone={affectEnabled ? "info" : "neutral"} dot>
              {affectEnabled ? tr("已启用", "Enabled") : tr("未启用", "Disabled")}
            </Badge>
          </div>
          <button
            className="button sm"
            type="button"
            onClick={onRefresh}
            disabled={affectLoading || agendaLoading || workspaceLoading}
          >
            <IconRefresh size={13} />
            <span>{tr("刷新", "Refresh")}</span>
          </button>
        </div>

        <ErrorNote error={affectError} />

        {!affectEnabled ? (
          <div className={styles.affectSkeletonWrap}>
            <EmptyState
              icon={<IconBrain size={18} />}
              title="当前 Session 未启用情绪认知模块"
              description="未启用时系统不计算情绪、不写入 affect-state.json，也不影响 Agent 的目标切换。可在停止 Session 后前往 Session 设置开启。"
              action={
                onOpenSettings === undefined ? undefined : (
                  <button
                    className="button sm"
                    type="button"
                    onClick={onOpenSettings}
                  >
                    <IconSliders size={13} />
                    <span>查看 / 修改设置</span>
                  </button>
                )
              }
            />
            <div className={styles.affectSkeletonRows} aria-hidden="true">
              <div className={styles.affectKpiGrid}>
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className={styles.affectKpiTile}>
                    <span className={styles.affectSkeletonBar} style={{ width: "55%", height: 6 }} />
                    <span className={styles.affectSkeletonBar} style={{ width: "75%", height: 10, marginTop: 4 }} />
                  </div>
                ))}
              </div>
              {["72%", "48%", "62%", "36%"].map((w, idx) => (
                <div key={idx} className={styles.affectSkeletonCard}>
                  <span className={styles.affectSkeletonBar} style={{ width: "32%", height: 9 }} />
                  <span className={styles.affectSkeletonBar} style={{ width: w, height: 6 }} />
                </div>
              ))}
            </div>
          </div>
        ) : affect === null ? (
          <p className="muted" role="status">
            {affectLoading ? "正在读取情绪状态…" : "情绪状态尚未初始化。"}
          </p>
        ) : (
          <>
            <div className={styles.meta}>
              {affect.labels.map((label) => {
                const translated = AFFECT_LABEL_META[label.toLowerCase()];
                return (
                  <Badge
                    key={label}
                    tone={translated?.tone ?? (label === "steady" ? "positive" : "info")}
                  >
                    {translated === undefined ? label : `${translated.label} (${label})`}
                  </Badge>
                );
              })}
              {affect.stalled && <Badge tone="warning">已停滞</Badge>}
              {affect.reviewDue && <Badge tone="info">待阶段复盘</Badge>}
            </div>

            <p className="note">{affect.summary}</p>

            <div className={styles.affectKpiGrid} aria-label="情绪运行时指标">
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>当前阶段在线</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {formatMinutes(affect.stageOnlineMinutes)}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>停滞在线时长</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {formatMinutes(affect.stalledOnlineMinutes)}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>无进展 Run 数</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {affect.runsSinceLastProgress}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>上次复盘</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {affect.lastReviewAt === undefined
                    ? "尚无"
                    : shortTime(affect.lastReviewAt)}
                </strong>
              </div>
            </div>

            <form
              className="stack-sm"
              aria-label="控制台情绪数值调节"
              onSubmit={(event) => void submitAffect(event)}
              noValidate
            >
              <div className={styles.sectionHead}>
                <h3>手动调节情绪数值（0.00 – 1.00）</h3>
                {dirty && <Badge tone="warning">未保存</Badge>}
              </div>

              <div className={styles.affectList}>
                {AFFECT_DIMENSIONS.map((dim) => {
                  const raw = draft[dim.key];
                  const numeric = Number(raw);
                  const sliderValue = Number.isFinite(numeric)
                    ? Math.max(0, Math.min(1, numeric))
                    : 0;
                  const pct = Math.round(sliderValue * 100);
                  return (
                    <div key={dim.key} className={styles.affectRow}>
                      <div className={styles.affectRowHead}>
                        <label htmlFor={`affect-num-${dim.key}`}>
                          <strong>{dim.label}</strong>
                        </label>
                        <span className={styles.affectPct}>{pct}%</span>
                      </div>
                      <small className="muted">{dim.description}</small>
                      <div className={styles.affectMeterTrack} aria-hidden="true">
                        <div
                          className={styles.affectMeterFill}
                          data-tone={dim.tone}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                      <div className={styles.affectControls}>
                        <input
                          className={styles.affectSlider}
                          type="range"
                          min={0}
                          max={1}
                          step={0.01}
                          aria-label={`${dim.label}滑块`}
                          value={sliderValue}
                          onChange={(event) =>
                            updateDimension(
                              dim.key,
                              Number(event.currentTarget.value).toFixed(2)
                            )
                          }
                        />
                        <input
                          id={`affect-num-${dim.key}`}
                          name={`affect-${dim.key}`}
                          className={styles.affectNumber}
                          type="number"
                          min={0}
                          max={1}
                          step={0.01}
                          aria-label={dim.label}
                          value={raw}
                          onChange={(event) =>
                            updateDimension(dim.key, event.currentTarget.value)
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              {validationError !== "" && (
                <p className="note" role="alert">
                  {validationError}
                </p>
              )}
              <ErrorNote error={saveAction.error} />

              <div className="toolbar">
                <button
                  className="button primary sm"
                  type="submit"
                  disabled={saveAction.busy}
                >
                  {saveAction.busy ? "保存中…" : "保存情绪数值"}
                </button>
                <button
                  className="button sm"
                  type="button"
                  disabled={saveAction.busy || !dirty}
                  onClick={() => {
                    setDraft(vectorToDraft(affect.vector));
                    setDirty(false);
                    setValidationError("");
                  }}
                >
                  撤销改动
                </button>
                <button
                  className="button sm text"
                  type="button"
                  disabled={saveAction.busy}
                  onClick={() => {
                    setDraft(vectorToDraft(DEFAULT_AFFECT_VALUES));
                    setDirty(true);
                    setValidationError("");
                  }}
                >
                  填入默认值
                </button>
              </div>
              <small className="muted">
                保存后会立即写入该 Session 的情绪状态（运行中与已停止 Session 均生效），仅更新客观状态，不强制切换 Agent 目标。
              </small>
            </form>
          </>
        )}
      </section>

      <section className="panel stack" aria-label={tr("跨阶段议程队列", "Agenda Queue")}>
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconLayers size={15} className={styles.accentIcon} />
            <h2>{tr("跨阶段议程（Agenda）", "Cross-Stage Agenda")}</h2>
          </div>
          <div className="toolbar">
            <Badge tone={agendaCounts.active > 0 ? "info" : "neutral"}>
              {tr("进行中", "Active")} {agendaCounts.active}
            </Badge>
            <Badge>{tr("待选", "Open")} {agendaCounts.open}</Badge>
            <Badge>{tr("共", "Total")} {agendaCounts.total}</Badge>
          </div>
        </div>

        <ErrorNote error={agendaError} />

        <div className="filter-pills" role="group" aria-label="按状态筛选议程">
          {(
            [
              ["all", `全部 (${agendaCounts.total})`],
              ["pending", `进行中与待选 (${agendaCounts.active + agendaCounts.open})`],
              ["closed", `已完成/放弃 (${agendaCounts.closed})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="filter-pill"
              aria-pressed={agendaFilter === key}
              onClick={() => setAgendaFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {agendaLoading && agenda.length === 0 ? (
          <p className="muted" role="status">
            正在读取议程队列…
          </p>
        ) : agenda.length === 0 ? (
          <EmptyState
            title="暂无议程条目"
            description="Agent 使用 context__agenda 记录后续目标、点子或待查疑问后，会按状态显示在此处。"
          />
        ) : filteredAgenda.length === 0 ? (
          <EmptyState
            title="当前筛选条件下没有议程条目"
            description="可切换到「全部」查看历史已完成或已放弃的议程记录。"
          />
        ) : (
          <div className={styles.agendaScrollHost}>
            <ul className={styles.agendaList} aria-label="议程列表">
              {filteredAgenda.map((item) => {
                const statusMeta = AGENDA_STATUS_META[item.status];
                return (
                  <li
                    key={item.id}
                    className={styles.agendaItem}
                    data-status={item.status}
                  >
                    <div className={styles.agendaItemHead}>
                      <div className={styles.traceRow}>
                        <Badge tone={statusMeta.tone} dot={item.status === "active"}>
                          {statusMeta.label}
                        </Badge>
                        <Badge>{AGENDA_KIND_LABEL[item.kind]}</Badge>
                        <Badge>{AGENDA_HORIZON_LABEL[item.horizon]}</Badge>
                      </div>
                      <span className="mono muted">{shortTime(item.updatedAt)}</span>
                    </div>
                    <div className={styles.agendaText}>{item.text}</div>
                    {item.note !== undefined && item.note.length > 0 && (
                      <div className={styles.agendaNote}>备注：{item.note}</div>
                    )}
                    <div className={styles.agendaMeta}>
                      <span className="mono">{item.id}</span>
                      <span>尝试 {item.attempts} 次</span>
                      {item.workspaceId !== undefined && (
                        <span className="mono">工作区 {item.workspaceId}</span>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </section>
    </div>
  );

  return (
    <div className="stack view-enter">
      {affectAndAgenda}
      <WorkspacePanel
        activeWorkspaceId={activeWorkspaceId}
        workspaces={workspaces}
        workspaceLoading={workspaceLoading}
        workspaceError={workspaceError}
      />
    </div>
  );
}

interface WorkspacePanelProps {
  readonly activeWorkspaceId?: string;
  readonly workspaces: readonly WorkingContextView[];
  readonly workspaceLoading: boolean;
  readonly workspaceError: unknown;
}

const WORKSPACE_STATUS = {
  current: { label: "当前活跃", tone: "info" },
  open: { label: "进行中", tone: "positive" },
  suspended: { label: "已挂起", tone: "warning" },
  closed: { label: "已关闭", tone: "neutral" },
  unknown: { label: "状态未知", tone: "neutral" },
} as const;

const PROGRESS_STATUS = {
  pending: "待开始", active: "进行中", done: "已完成",
  deferred: "已延后", blocked: "受阻", dropped: "已放弃",
};

const HORIZON_LABEL = { project: "长期项目", stage: "阶段目标" };
const FINDING_KIND_LABEL = new Map([["extracted", "摘录（extracted）"], ["inferred", "推断（inferred）"]]);
const SWITCH_KIND_LABEL = new Map([
  ["blocked", "受阻（blocked）"], ["prerequisite", "前置条件（prerequisite）"],
  ["reprioritize", "调整优先级（reprioritize）"], ["survival_urgent", "生存应急（survival_urgent）"],
]);

function WorkspacePanel({ activeWorkspaceId, workspaces, workspaceLoading, workspaceError }: WorkspacePanelProps) {
  const [filter, setFilter] = useState<"current" | "suspended" | "all">("current");
  const [page, setPage] = useState(1);
  const pageSize = 10;

  useEffect(() => {
    setPage(1);
  }, [filter]);

  const entries = workspaces.map(workspace => {
    const { lifecycle, workspaceId } = workspace;
    let status: keyof typeof WORKSPACE_STATUS = "unknown";
    if (lifecycle === "suspended" || lifecycle === "closed") status = lifecycle;
    else if (workspaceId === activeWorkspaceId) status = "current";
    else if (lifecycle === "open") status = "open";
    return { workspace, status };
  });
  const visible = entries.filter(({ status }) => {
    if (filter === "all") return true;
    if (filter === "suspended") return status === "suspended";
    return status !== "closed" && status !== "unknown";
  });
  const totalPages = Math.max(1, Math.ceil(visible.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const pagedVisible = visible.slice((safePage - 1) * pageSize, safePage * pageSize);
  const hasResult = workspaces.length > 0 || (!workspaceLoading && workspaceError === undefined);

  return (
    <section className="panel stack" aria-label="Agent 目标与工作区记录">
      <div className={styles.sectionHead}>
        <h2>{tr("目标与工作区记录（Goals & Workspaces）", "Goals & Workspaces")}</h2>
        {hasResult && <div className="toolbar" role="group" aria-label={tr("工作区统计", "Workspace Stats")}>
          <Badge>{tr("长期项目", "Projects")} {workspaces.filter(workspace => workspace.horizon === "project").length}</Badge>
          <Badge tone="positive">{tr("进行中", "Active")} {entries.filter(({ status }) => status === "current" || status === "open").length}</Badge>
          <Badge tone="warning">{tr("已挂起", "Suspended")} {entries.filter(({ status }) => status === "suspended").length}</Badge>
          <Badge>{tr("已关闭", "Closed")} {entries.filter(({ status }) => status === "closed").length}</Badge>
        </div>}
      </div>
      <ErrorNote error={workspaceError} />
      {workspaceLoading && workspaces.length === 0 && <p className="muted" role="status">正在读取工作区记录…</p>}
      {hasResult && <>
        <div className="filter-pills" role="group" aria-label="按状态筛选工作区">
          {([["current", "活跃与挂起"], ["suspended", "已挂起"], ["all", "全部"]] as const).map(([key, label]) => (
            <button key={key} type="button" className="filter-pill" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        {workspaces.length === 0 ? (
          <EmptyState title="暂无目标与工作区记录" description="Agent 记录项目或阶段目标后，会显示在这里。" />
        ) : visible.length === 0 ? (
          <p className="muted">当前筛选条件下没有工作区。</p>
        ) : (
          <div className="stack">
            {pagedVisible.map(({ workspace, status }) => (
              <WorkspaceCard key={workspace.workspaceId} workspace={workspace} status={status} />
            ))}
            {visible.length > pageSize && (
              <div className={styles.paginationBar} role="navigation" aria-label="工作区分页">
                <span className={styles.paginationInfo}>
                  显示第 <strong className="mono">{(safePage - 1) * pageSize + 1}–{Math.min(visible.length, safePage * pageSize)}</strong> 条，共{" "}
                  <strong className="mono">{visible.length}</strong> 条（第{" "}
                  <span className="mono">{safePage} / {totalPages}</span> 页）
                </span>
                <div className={styles.paginationButtons}>
                  <button
                    type="button"
                    className="button sm"
                    disabled={safePage <= 1}
                    onClick={() => setPage(safePage - 1)}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    className="button sm"
                    disabled={safePage >= totalPages}
                    onClick={() => setPage(safePage + 1)}
                  >
                    下一页
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </>}
    </section>
  );
}

function WorkspaceCard({ workspace, status }: { workspace: WorkingContextView; status: keyof typeof WORKSPACE_STATUS }) {
  const project = workspace.horizon === "project";
  const meta = WORKSPACE_STATUS[status];
  const progress = project ? workspace.milestones : workspace.checklist;
  const switchKind = workspace.switchKind && (SWITCH_KIND_LABEL.get(workspace.switchKind) ?? workspace.switchKind);
  const details = [
    ["完成条件", workspace.exitCriterion],
    ["当前方法", workspace.currentMethod],
    ["切换类型", switchKind],
    ["切换原因", workspace.switchReason],
    ["临时绕行", workspace.detour?.reason],
    ["返回锚点", workspace.detour?.resumeAnchorId],
    ["绕行备注", workspace.detour?.note],
    ["所属工作区", workspace.parentWorkspaceId],
    ["所属里程碑", workspace.parentMilestoneId],
  ].filter(([, value]) => value);

  return (
    <article className={`${styles.agendaItem} ${styles.workspaceCard}`}>
      <header className={styles.agendaItemHead}>
        <div className={styles.traceRow}>
          <Badge>{workspace.horizon ? HORIZON_LABEL[workspace.horizon] : "工作区"}</Badge>
          <Badge tone={meta.tone} dot={status === "current"}>
            {status === "unknown" ? workspace.lifecycle ?? meta.label : meta.label}
          </Badge>
          <span className="mono muted">{workspace.workspaceId}</span>
        </div>
        <small className="muted">更新于 {formatTime(workspace.updatedAt)}</small>
      </header>
      <h3>{workspace.goal || workspace.summary || "未记录目标"}</h3>
      {workspace.goal && workspace.summary && workspace.goal !== workspace.summary && <p>{workspace.summary}</p>}
      {details.length > 0 && <dl className={styles.facts}>
        {details.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </Fragment>
        ))}
      </dl>}
      <div className={styles.workspaceRecords}>
        <WorkspaceRecords title={project ? "里程碑" : "阶段清单"}>
          {progress?.map(item => <li key={item.id}>
            <div className={styles.traceRow}>
              <Badge>{PROGRESS_STATUS[item.status]}</Badge>
              <strong>{"title" in item ? item.title : item.text}</strong>
            </div>
            {"successCriterion" in item && item.successCriterion && <small>达成条件：{item.successCriterion}</small>}
            {item.evidence && <small>证据：{item.evidence}</small>}
            {item.note && <small>备注：{item.note}</small>}
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="约束（Constraints）">
          {workspace.constraints?.map((item, index) => <li key={item.id ?? index}>
            <div className={styles.traceRow}>
              <strong>{item.text}</strong>
              {item.id && <code>{item.id}</code>}
            </div>
            {item.appliesWhen && <small>适用条件：{item.appliesWhen}</small>}
            {item.revisitWhen ? <small>重评条件：{item.revisitWhen}</small> : project && <Badge tone="warning">无重评条件</Badge>}
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="锚点（Anchors）">
          {workspace.anchors?.map(item => <li key={item.id}>
            <div className={styles.traceRow}>
              <strong>{item.label}</strong>
              <code>{item.id}</code>
            </div>
            <span>{item.location}</span>
            {item.note && <small>备注：{item.note}</small>}
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="发现（Findings）">
          {workspace.findings?.map((item, index) => <li key={index}>
            <div className={styles.traceRow}>
              {item.kind && <Badge>{FINDING_KIND_LABEL.get(item.kind) ?? item.kind}</Badge>}
              <span>{item.statement}</span>
            </div>
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="不确定性（Uncertainties）">
          {workspace.uncertainties?.map((item, index) => <li key={index}>{item}</li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="冲突（Conflicts）">
          {workspace.conflicts?.map((item, index) => <li key={index}>{item}</li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title="资源需求">
          {workspace.needs?.map((item, index) => <li key={index}>
            <span>{item.resource} × {item.quantity}</span>
            {item.note && <small>备注：{item.note}</small>}
          </li>)}
        </WorkspaceRecords>
      </div>
    </article>
  );
}

function WorkspaceRecords({ title, children }: { title: string; children: readonly ReactNode[] | undefined }) {
  if (!children?.length) return null;
  return (
    <section className={styles.workspaceRecordGroup}>
      <h4>
        <span>{title}</span>
        <Badge>{children.length}</Badge>
      </h4>
      <ul>{children}</ul>
    </section>
  );
}
