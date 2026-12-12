import { Fragment, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import type {
  AffectVectorView,
  AgendaItemView,
  SessionAffectStatusView,
  WorkingContextView,
} from "@ludensagent/control-plane/api-types";
import { useConsole } from "@ludensagent/web/console-context";
import { formatTime, shortTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import { IconBrain, IconLayers, IconRefresh, IconSliders } from "@ludensagent/web/icons";
import { useAction } from "@ludensagent/web/pages/use-action";
import { useToast } from "@ludensagent/web/toast";
import { Badge, EmptyState, ErrorNote } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

type AffectDimensionKey = keyof AffectVectorView;

const AFFECT_DIMENSIONS: readonly {
  readonly key: AffectDimensionKey;
  readonly label: { readonly zh: string; readonly en: string };
  readonly description: { readonly zh: string; readonly en: string };
  readonly tone: "positive" | "warning" | "critical" | "info";
}[] = [
  {
    key: "energy",
    label: { zh: "精力 (energy)", en: "Energy" },
    description: {
      zh: "专注耐力：停滞、高频失败或重大受挫时消耗，平稳推进、休整或切出卡关阶段时恢复",
      en: "Focus stamina: drains on stalls, repeated failures, or setbacks; recovers on steady progress, rest, or switching out of a blocked stage.",
    },
    tone: "positive",
  },
  {
    key: "boredom",
    label: { zh: "无聊 (boredom)", en: "Boredom" },
    description: {
      zh: "重复动作、等待或长期无进展时上升，切换新方向或完成阶段时回落",
      en: "Rises during repetitive actions, waiting, or prolonged lack of progress; drops when switching direction or completing a stage.",
    },
    tone: "warning",
  },
  {
    key: "frustration",
    label: { zh: "烦躁 (frustration)", en: "Frustration" },
    description: {
      zh: "连续失败、受挫或停滞时累积，推进进展或切换阶段后逐步释放",
      en: "Builds up from consecutive failures, setbacks, or stalls; gradually releases after making progress or switching stages.",
    },
    tone: "critical",
  },
  {
    key: "satisfaction",
    label: { zh: "满足 (satisfaction)", en: "Satisfaction" },
    description: {
      zh: "完成检查项、实质阶段或里程碑时提升，并维持一段正向余温",
      en: "Increases upon completing checklist items, substantive stages, or milestones, with a lingering positive afterglow.",
    },
    tone: "positive",
  },
  {
    key: "curiosity",
    label: { zh: "好奇 (curiosity)", en: "Curiosity" },
    description: {
      zh: "遇到新发现或新里程碑时提升（带冷却防刷屏），随后自然回归基线",
      en: "Spikes on new discoveries or milestones (with a cooldown to prevent spam), then naturally returns to baseline.",
    },
    tone: "info",
  },
];

const AFFECT_LABEL_META: Readonly<
  Record<
    string,
    {
      readonly label: { readonly zh: string; readonly en: string };
      readonly tone: "positive" | "info" | "warning" | "critical";
    }
  >
> = {
  steady: { label: { zh: "平稳", en: "Steady" }, tone: "positive" },
  focused: { label: { zh: "专注", en: "Focused" }, tone: "positive" },
  energetic: { label: { zh: "精力充沛", en: "Energetic" }, tone: "positive" },
  satisfied: { label: { zh: "满足", en: "Satisfied" }, tone: "positive" },
  curious: { label: { zh: "好奇", en: "Curious" }, tone: "info" },
  engaged: { label: { zh: "投入", en: "Engaged" }, tone: "info" },
  tired: { label: { zh: "疲惫", en: "Tired" }, tone: "warning" },
  fatigued: { label: { zh: "倦怠", en: "Fatigued" }, tone: "warning" },
  bored: { label: { zh: "无聊", en: "Bored" }, tone: "warning" },
  restless: { label: { zh: "躁动", en: "Restless" }, tone: "warning" },
  discouraged: { label: { zh: "受挫", en: "Discouraged" }, tone: "critical" },
  frustrated: { label: { zh: "烦躁", en: "Frustrated" }, tone: "critical" },
  stuck: { label: { zh: "卡壳", en: "Stuck" }, tone: "critical" },
};

function formatMinutes(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return tr("0 分钟", "0 min");
  if (value < 1) return tr(`${value.toFixed(1)} 分钟`, `${value.toFixed(1)} min`);
  const rounded = Math.round(value * 10) / 10;
  const formatted = Number.isInteger(rounded) ? rounded : rounded.toFixed(1);
  return tr(`${formatted} 分钟`, `${formatted} min`);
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
    {
      readonly label: { readonly zh: string; readonly en: string };
      readonly tone: "info" | "positive" | "neutral" | "warning";
    }
  >
> = {
  active: { label: { zh: "进行中", en: "Active" }, tone: "info" },
  open: { label: { zh: "待选", en: "Open" }, tone: "neutral" },
  done: { label: { zh: "已完成", en: "Done" }, tone: "positive" },
  dropped: { label: { zh: "已放弃", en: "Dropped" }, tone: "warning" },
};

const AGENDA_KIND_LABEL: Readonly<
  Record<AgendaItemView["kind"], { readonly zh: string; readonly en: string }>
> = {
  goal: { zh: "目标", en: "Goal" },
  idea: { zh: "点子", en: "Idea" },
  question: { zh: "疑问", en: "Question" },
};

const AGENDA_HORIZON_LABEL: Readonly<
  Record<AgendaItemView["horizon"], { readonly zh: string; readonly en: string }>
> = {
  soon: { zh: "近期", en: "Soon" },
  later: { zh: "以后", en: "Later" },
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
    const dimLabel = tr(dim.label.zh, dim.label.en);
    const raw = draft[dim.key].trim();
    if (raw.length === 0) {
      return {
        error: tr(
          `请填写「${dim.label.zh}」数值（0.00–1.00）。`,
          `Please enter a value for "${dimLabel}" (0.00–1.00).`
        ),
      };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      return {
        error: tr(
          `「${dim.label.zh}」必须是 0 到 1 之间的有限数字。`,
          `"${dimLabel}" must be a finite number between 0 and 1.`
        ),
      };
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
      setValidationError(parsed.error ?? tr("情绪数值无效。", "Invalid affect values."));
      return;
    }
    const response = await saveAction.run(() =>
      api.updateAffect(sessionKey, parsed.vector!)
    );
    if (response !== undefined) {
      setDraft(vectorToDraft(response.affect.vector));
      setDirty(false);
      onAffectUpdated(response.affect);
      toast.push(tr("情绪数值已更新。", "Affect values updated."), "positive");
    }
  };

  const affectAndAgenda = (
    <div className={styles.bottomGrid}>
      <section className="panel stack" aria-label={tr("情绪状态与调节", "Affect State & Controls")}>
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
              title={tr("当前 Session 未启用情绪认知模块", "Affect module is disabled for this session")}
              description={tr(
                "未启用时系统不计算情绪、不写入 affect-state.json，也不影响 Agent 的目标切换。可在停止 Session 后前往 Session 设置开启。",
                "When disabled, affect is not computed, affect-state.json is not written, and agent goal switching is unaffected. Stop the session to enable it in Session Settings."
              )}
              action={
                onOpenSettings === undefined ? undefined : (
                  <button
                    className="button sm"
                    type="button"
                    onClick={onOpenSettings}
                  >
                    <IconSliders size={13} />
                    <span>{tr("查看 / 修改设置", "View / Edit Settings")}</span>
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
            {affectLoading
              ? tr("正在读取情绪状态…", "Loading affect state…")
              : tr("情绪状态尚未初始化。", "Affect state not initialized yet.")}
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
                    {translated === undefined
                      ? label
                      : tr(`${translated.label.zh} (${label})`, translated.label.en)}
                  </Badge>
                );
              })}
              {affect.stalled && <Badge tone="warning">{tr("已停滞", "Stalled")}</Badge>}
              {affect.reviewDue && <Badge tone="info">{tr("待阶段复盘", "Review Due")}</Badge>}
            </div>

            <p className="note">{affect.summary}</p>

            <div className={styles.affectKpiGrid} aria-label={tr("情绪运行时指标", "Affect Runtime Metrics")}>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>{tr("当前阶段在线", "Stage Online")}</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {formatMinutes(affect.stageOnlineMinutes)}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>{tr("停滞在线时长", "Stalled Online")}</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {formatMinutes(affect.stalledOnlineMinutes)}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>{tr("无进展 Run 数", "Runs Without Progress")}</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {affect.runsSinceLastProgress}
                </strong>
              </div>
              <div className={styles.affectKpiTile}>
                <span className={styles.affectKpiLabel}>{tr("上次复盘", "Last Review")}</span>
                <strong className={`${styles.affectKpiVal} mono`}>
                  {affect.lastReviewAt === undefined
                    ? tr("尚无", "None")
                    : shortTime(affect.lastReviewAt)}
                </strong>
              </div>
            </div>

            <form
              className="stack-sm"
              aria-label={tr("控制台情绪数值调节", "Affect Adjustment Controls")}
              onSubmit={(event) => void submitAffect(event)}
              noValidate
            >
              <div className={styles.sectionHead}>
                <h3>{tr("手动调节情绪数值（0.00 – 1.00）", "Manual Affect Adjustment (0.00 – 1.00)")}</h3>
                {dirty && <Badge tone="warning">{tr("未保存", "Unsaved")}</Badge>}
              </div>

              <div className={styles.affectList}>
                {AFFECT_DIMENSIONS.map((dim) => {
                  const dimLabel = tr(dim.label.zh, dim.label.en);
                  const dimDesc = tr(dim.description.zh, dim.description.en);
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
                          <strong>{dimLabel}</strong>
                        </label>
                        <span className={styles.affectPct}>{pct}%</span>
                      </div>
                      <small className="muted">{dimDesc}</small>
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
                          aria-label={tr(`${dim.label.zh}滑块`, `${dimLabel} slider`)}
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
                          aria-label={dimLabel}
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
                  {saveAction.busy
                    ? tr("保存中…", "Saving…")
                    : tr("保存情绪数值", "Save Affect Values")}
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
                  {tr("撤销改动", "Discard Changes")}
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
                  {tr("填入默认值", "Reset to Defaults")}
                </button>
              </div>
              <small className="muted">
                {tr(
                  "保存后会立即写入该 Session 的情绪状态（运行中与已停止 Session 均生效），仅更新客观状态，不强制切换 Agent 目标。",
                  "Changes are written immediately to the session's affect state (works for both running and stopped sessions). Updates objective state only without forcing an agent goal switch."
                )}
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

        <div className="filter-pills" role="group" aria-label={tr("按状态筛选议程", "Filter agenda by status")}>
          {(
            [
              ["all", tr(`全部 (${agendaCounts.total})`, `All (${agendaCounts.total})`)],
              [
                "pending",
                tr(
                  `进行中与待选 (${agendaCounts.active + agendaCounts.open})`,
                  `Active & Open (${agendaCounts.active + agendaCounts.open})`
                ),
              ],
              ["closed", tr(`已完成/放弃 (${agendaCounts.closed})`, `Done / Dropped (${agendaCounts.closed})`)],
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
            {tr("正在读取议程队列…", "Loading agenda queue…")}
          </p>
        ) : agenda.length === 0 ? (
          <EmptyState
            title={tr("暂无议程条目", "No agenda items")}
            description={tr(
              "Agent 使用 context__agenda 记录后续目标、点子或待查疑问后，会按状态显示在此处。",
              "Goals, ideas, and open questions recorded by the agent via context__agenda will appear here by status."
            )}
          />
        ) : filteredAgenda.length === 0 ? (
          <EmptyState
            title={tr("当前筛选条件下没有议程条目", "No agenda items match this filter")}
            description={tr(
              "可切换到「全部」查看历史已完成或已放弃的议程记录。",
              "Switch to \"All\" to view completed or dropped agenda items."
            )}
          />
        ) : (
          <div className={styles.agendaScrollHost}>
            <ul className={styles.agendaList} aria-label={tr("议程列表", "Agenda list")}>
              {filteredAgenda.map((item) => {
                const statusMeta = AGENDA_STATUS_META[item.status];
                const kindLabel = AGENDA_KIND_LABEL[item.kind];
                const horizonLabel = AGENDA_HORIZON_LABEL[item.horizon];
                return (
                  <li
                    key={item.id}
                    className={styles.agendaItem}
                    data-status={item.status}
                  >
                    <div className={styles.agendaItemHead}>
                      <div className={styles.traceRow}>
                        <Badge tone={statusMeta.tone} dot={item.status === "active"}>
                          {tr(statusMeta.label.zh, statusMeta.label.en)}
                        </Badge>
                        <Badge>{tr(kindLabel.zh, kindLabel.en)}</Badge>
                        <Badge>{tr(horizonLabel.zh, horizonLabel.en)}</Badge>
                      </div>
                      <span className="mono muted">{shortTime(item.updatedAt)}</span>
                    </div>
                    <div className={styles.agendaText}>{item.text}</div>
                    {item.note !== undefined && item.note.length > 0 && (
                      <div className={styles.agendaNote}>
                        {tr(`备注：${item.note}`, `Note: ${item.note}`)}
                      </div>
                    )}
                    <div className={styles.agendaMeta}>
                      <span className="mono">{item.id}</span>
                      <span>
                        {tr(`尝试 ${item.attempts} 次`, `${item.attempts} attempts`)}
                      </span>
                      {item.workspaceId !== undefined && (
                        <span className="mono">
                          {tr(`工作区 ${item.workspaceId}`, `Workspace ${item.workspaceId}`)}
                        </span>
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
  current: { label: { zh: "当前活跃", en: "Active Now" }, tone: "info" },
  open: { label: { zh: "进行中", en: "Open" }, tone: "positive" },
  suspended: { label: { zh: "已挂起", en: "Suspended" }, tone: "warning" },
  closed: { label: { zh: "已关闭", en: "Closed" }, tone: "neutral" },
  unknown: { label: { zh: "状态未知", en: "Unknown" }, tone: "neutral" },
} as const;

const PROGRESS_STATUS = {
  pending: { zh: "待开始", en: "Pending" },
  active: { zh: "进行中", en: "Active" },
  done: { zh: "已完成", en: "Done" },
  deferred: { zh: "已延后", en: "Deferred" },
  blocked: { zh: "受阻", en: "Blocked" },
  dropped: { zh: "已放弃", en: "Dropped" },
} as const;

const HORIZON_LABEL = {
  project: { zh: "长期项目", en: "Project" },
  stage: { zh: "阶段目标", en: "Stage Goal" },
} as const;

const FINDING_KIND_LABEL = new Map<string, { readonly zh: string; readonly en: string }>([
  ["extracted", { zh: "摘录（extracted）", en: "Extracted" }],
  ["inferred", { zh: "推断（inferred）", en: "Inferred" }],
]);

const SWITCH_KIND_LABEL = new Map<string, { readonly zh: string; readonly en: string }>([
  ["blocked", { zh: "受阻（blocked）", en: "Blocked" }],
  ["prerequisite", { zh: "前置条件（prerequisite）", en: "Prerequisite" }],
  ["reprioritize", { zh: "调整优先级（reprioritize）", en: "Reprioritized" }],
  ["survival_urgent", { zh: "生存应急（survival_urgent）", en: "Survival Urgent" }],
]);

export function PaginationBar({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  unit,
}: {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly onPageSizeChange: (nextSize: number) => void;
  readonly unit?: string;
}) {
  const resolvedUnit = unit ?? tr("条", "items");
  if (total <= 10 && pageSize === 10) return null;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const end = Math.min(total, safePage * pageSize);

  return (
    <div className={styles.paginationBar} role="navigation" aria-label={tr("列表分页", "Pagination")}>
      <span className={styles.paginationInfo}>
        {tr("显示第 ", "Showing ")}
        <strong className="mono">{start}–{end}</strong> {resolvedUnit}
        {tr("，共 ", " of ")}
        <strong className="mono">{total}</strong> {resolvedUnit}
        {tr("（第 ", " (Page ")}
        <span className="mono">{safePage} / {totalPages}</span>
        {tr(" 页）", ")")}
      </span>
      <div className={styles.paginationControls}>
        <label className={styles.pageSizeLabel}>
          <span>{tr("每页", "Per page")}</span>
          <select
            className={styles.pageSizeSelect}
            value={pageSize}
            onChange={(event) => {
              onPageSizeChange(Number(event.currentTarget.value));
              onPageChange(1);
            }}
          >
            {[10, 20, 50].map((size) => (
              <option key={size} value={size}>
                {size} {resolvedUnit}
              </option>
            ))}
          </select>
        </label>
        <div className={styles.paginationButtons}>
          <button
            type="button"
            className="button sm"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
          >
            {tr("上一页", "Previous")}
          </button>
          <button
            type="button"
            className="button sm"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
          >
            {tr("下一页", "Next")}
          </button>
        </div>
      </div>
    </div>
  );
}

export type WorkspaceLifecycleStatus = keyof typeof WORKSPACE_STATUS;

export function classifyWorkspaceEntries(
  workspaces: readonly WorkingContextView[],
  activeWorkspaceId?: string
): readonly {
  readonly workspace: WorkingContextView;
  readonly status: WorkspaceLifecycleStatus;
}[] {
  return workspaces.map((workspace) => {
    const { lifecycle, workspaceId } = workspace;
    let status: WorkspaceLifecycleStatus = "unknown";
    if (lifecycle === "suspended" || lifecycle === "closed") status = lifecycle;
    else if (workspaceId === activeWorkspaceId) status = "current";
    else if (lifecycle === "open") status = "open";
    return { workspace, status };
  });
}

function WorkspacePanel({ activeWorkspaceId, workspaces, workspaceLoading, workspaceError }: WorkspacePanelProps) {
  const [filter, setFilter] = useState<"current" | "suspended" | "all">("current");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  useEffect(() => {
    setPage(1);
  }, [filter]);

  const entries = classifyWorkspaceEntries(workspaces, activeWorkspaceId);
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
    <section className="panel stack" aria-label={tr("Agent 目标与工作区记录", "Agent Goals & Workspaces")}>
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
      {workspaceLoading && workspaces.length === 0 && (
        <p className="muted" role="status">{tr("正在读取工作区记录…", "Loading workspace records…")}</p>
      )}
      {hasResult && <>
        <div className="filter-pills" role="group" aria-label={tr("按状态筛选工作区", "Filter workspaces by status")}>
          {(
            [
              ["current", tr("活跃与挂起", "Active & Suspended")],
              ["suspended", tr("已挂起", "Suspended")],
              ["all", tr("全部", "All")],
            ] as const
          ).map(([key, label]) => (
            <button key={key} type="button" className="filter-pill" aria-pressed={filter === key} onClick={() => setFilter(key)}>
              {label}
            </button>
          ))}
        </div>
        {workspaces.length === 0 ? (
          <EmptyState
            title={tr("暂无目标与工作区记录", "No goals or workspaces yet")}
            description={tr("Agent 记录项目或阶段目标后，会显示在这里。", "Projects and stage goals recorded by the agent will appear here.")}
          />
        ) : visible.length === 0 ? (
          <p className="muted">{tr("当前筛选条件下没有工作区。", "No workspaces match this filter.")}</p>
        ) : (
          <div className="stack">
            {pagedVisible.map(({ workspace, status }) => (
              <WorkspaceCard key={workspace.workspaceId} workspace={workspace} status={status} />
            ))}
            <PaginationBar
              total={visible.length}
              page={safePage}
              pageSize={pageSize}
              onPageChange={setPage}
              onPageSizeChange={setPageSize}
              unit={tr("个工作区", "workspaces")}
            />
          </div>
        )}
      </>}
    </section>
  );
}

export function WorkspaceCard({ workspace, status }: { workspace: WorkingContextView; status: WorkspaceLifecycleStatus }) {
  const project = workspace.horizon === "project";
  const meta = WORKSPACE_STATUS[status];
  const progress = project ? workspace.milestones : workspace.checklist;
  const switchKindEntry = workspace.switchKind ? SWITCH_KIND_LABEL.get(workspace.switchKind) : undefined;
  const switchKind = switchKindEntry
    ? tr(switchKindEntry.zh, switchKindEntry.en)
    : workspace.switchKind;
  const details = [
    [tr("完成条件", "Exit Criterion"), workspace.exitCriterion],
    [tr("当前方法", "Current Method"), workspace.currentMethod],
    [tr("切换类型", "Switch Kind"), switchKind],
    [tr("切换原因", "Switch Reason"), workspace.switchReason],
    [tr("临时绕行", "Detour"), workspace.detour?.reason],
    [tr("返回锚点", "Resume Anchor"), workspace.detour?.resumeAnchorId],
    [tr("绕行备注", "Detour Note"), workspace.detour?.note],
    [tr("所属工作区", "Parent Workspace"), workspace.parentWorkspaceId],
    [tr("所属里程碑", "Parent Milestone"), workspace.parentMilestoneId],
  ].filter(([, value]) => value);

  const horizonEntry = workspace.horizon ? HORIZON_LABEL[workspace.horizon] : undefined;
  const statusLabel = tr(meta.label.zh, meta.label.en);

  return (
    <article className={`${styles.agendaItem} ${styles.workspaceCard}`}>
      <header className={styles.agendaItemHead}>
        <div className={styles.traceRow}>
          <Badge>{horizonEntry ? tr(horizonEntry.zh, horizonEntry.en) : tr("工作区", "Workspace")}</Badge>
          <Badge tone={meta.tone} dot={status === "current"}>
            {status === "unknown" ? workspace.lifecycle ?? statusLabel : statusLabel}
          </Badge>
          <span className="mono muted">{workspace.workspaceId}</span>
        </div>
        <small className="muted">
          {tr(`更新于 ${formatTime(workspace.updatedAt)}`, `Updated ${formatTime(workspace.updatedAt)}`)}
        </small>
      </header>
      <h3>{workspace.goal || workspace.summary || tr("未记录目标", "No goal recorded")}</h3>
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
        <WorkspaceRecords title={project ? tr("里程碑", "Milestones") : tr("阶段清单", "Stage Checklist")}>
          {progress?.map(item => {
            const progressMeta = PROGRESS_STATUS[item.status];
            return (
              <li key={item.id}>
                <div className={styles.traceRow}>
                  <Badge>{tr(progressMeta.zh, progressMeta.en)}</Badge>
                  <strong>{"title" in item ? item.title : item.text}</strong>
                </div>
                {"successCriterion" in item && item.successCriterion && (
                  <small>{tr(`达成条件：${item.successCriterion}`, `Success criterion: ${item.successCriterion}`)}</small>
                )}
                {item.evidence && <small>{tr(`证据：${item.evidence}`, `Evidence: ${item.evidence}`)}</small>}
                {item.note && <small>{tr(`备注：${item.note}`, `Note: ${item.note}`)}</small>}
              </li>
            );
          })}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("约束（Constraints）", "Constraints")}>
          {workspace.constraints?.map((item, index) => <li key={item.id ?? index}>
            <div className={styles.traceRow}>
              <strong>{item.text}</strong>
              {item.id && <code>{item.id}</code>}
            </div>
            {item.appliesWhen && <small>{tr(`适用条件：${item.appliesWhen}`, `Applies when: ${item.appliesWhen}`)}</small>}
            {item.revisitWhen ? (
              <small>{tr(`重评条件：${item.revisitWhen}`, `Revisit when: ${item.revisitWhen}`)}</small>
            ) : (
              project && <Badge tone="warning">{tr("无重评条件", "No revisit condition")}</Badge>
            )}
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("锚点（Anchors）", "Anchors")}>
          {workspace.anchors?.map(item => <li key={item.id}>
            <div className={styles.traceRow}>
              <strong>{item.label}</strong>
              <code>{item.id}</code>
            </div>
            <span>{item.location}</span>
            {item.note && <small>{tr(`备注：${item.note}`, `Note: ${item.note}`)}</small>}
          </li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("发现（Findings）", "Findings")}>
          {workspace.findings?.map((item, index) => {
            const findingMeta = item.kind ? FINDING_KIND_LABEL.get(item.kind) : undefined;
            return (
              <li key={index}>
                <div className={styles.traceRow}>
                  {item.kind && <Badge>{findingMeta ? tr(findingMeta.zh, findingMeta.en) : item.kind}</Badge>}
                  <span>{item.statement}</span>
                </div>
              </li>
            );
          })}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("不确定性（Uncertainties）", "Uncertainties")}>
          {workspace.uncertainties?.map((item, index) => <li key={index}>{item}</li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("冲突（Conflicts）", "Conflicts")}>
          {workspace.conflicts?.map((item, index) => <li key={index}>{item}</li>)}
        </WorkspaceRecords>
        <WorkspaceRecords title={tr("资源需求", "Resource Needs")}>
          {workspace.needs?.map((item, index) => <li key={index}>
            <span>{item.resource} × {item.quantity}</span>
            {item.note && <small>{tr(`备注：${item.note}`, `Note: ${item.note}`)}</small>}
          </li>)}
        </WorkspaceRecords>
      </div>
    </article>
  );
}

function WorkspaceRecords({ title, children }: { title: string; children: readonly ReactNode[] | undefined }) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  if (!children?.length) return null;
  const totalPages = Math.max(1, Math.ceil(children.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const visible = children.slice((safePage - 1) * pageSize, safePage * pageSize);
  return (
    <section className={styles.workspaceRecordGroup}>
      <h4>
        <span>{title}</span>
        <Badge>{children.length}</Badge>
      </h4>
      <ul>{visible}</ul>
      <PaginationBar
        total={children.length}
        page={safePage}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />
    </section>
  );
}
