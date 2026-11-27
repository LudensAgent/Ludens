import { useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  AffectVectorView,
  AgendaItemView,
  SessionAffectStatusView,
} from "@ludens/control-plane/api-types";
import { useConsole } from "@ludens/console/console-context";
import { formatTime, shortTime } from "@ludens/console/format";
import { IconBrain, IconRefresh, IconSliders } from "@ludens/console/icons";
import { useAction } from "@ludens/console/pages/use-action";
import { useToast } from "@ludens/console/toast";
import { Badge, EmptyState, ErrorNote } from "@ludens/console/ui";
import styles from "./sessions.module.css";

type AffectDimensionKey = keyof AffectVectorView;

const AFFECT_DIMENSIONS: readonly {
  readonly key: AffectDimensionKey;
  readonly label: string;
  readonly description: string;
}[] = [
  { key: "energy", label: "精力 (energy)", description: "随持续在线工作消耗，休整时缓慢恢复" },
  { key: "boredom", label: "无聊 (boredom)", description: "重复动作、等待或缺少新奇变化时上升" },
  { key: "frustration", label: "烦躁 (frustration)", description: "失败、受挫或长期停滞无进展时累积" },
  { key: "satisfaction", label: "满足 (satisfaction)", description: "完成检查项、阶段或里程碑时提升" },
  { key: "curiosity", label: "好奇 (curiosity)", description: "遇到新发现或切换新方向时提升" },
];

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
}) {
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

  return (
    <div className={`${styles.bottomGrid} view-enter`}>
      <section className="panel stack" aria-label="情绪状态与调节">
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconBrain size={15} className={styles.accentIcon} />
            <h2>情绪状态（Affect）</h2>
            <Badge tone={affectEnabled ? "info" : "neutral"} dot>
              {affectEnabled ? "已启用" : "未启用"}
            </Badge>
          </div>
          <button
            className="button sm"
            type="button"
            onClick={onRefresh}
            disabled={affectLoading || agendaLoading}
          >
            <IconRefresh size={13} />
            <span>刷新</span>
          </button>
        </div>

        <ErrorNote error={affectError} />

        {!affectEnabled ? (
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
        ) : affect === null ? (
          <p className="muted" role="status">
            {affectLoading ? "正在读取情绪状态…" : "情绪状态尚未初始化。"}
          </p>
        ) : (
          <>
            <div className={styles.meta}>
              {affect.labels.map((label) => (
                <Badge key={label} tone={label === "steady" ? "positive" : "info"}>
                  {label}
                </Badge>
              ))}
              {affect.stalled && <Badge tone="warning">已停滞</Badge>}
              {affect.reviewDue && <Badge tone="info">待阶段复盘</Badge>}
            </div>

            <p className="note">{affect.summary}</p>

            <dl className={styles.facts}>
              <dt>当前阶段在线时长</dt>
              <dd className="mono">{affect.stageOnlineMinutes} 分钟</dd>
              <dt>无进展停滞在线时长</dt>
              <dd className="mono">{affect.stalledOnlineMinutes} 分钟</dd>
              <dt>距上次进展 Run 数</dt>
              <dd className="mono">{affect.runsSinceLastProgress}</dd>
              <dt>上次复盘时间</dt>
              <dd className="mono">
                {affect.lastReviewAt === undefined
                  ? "尚无"
                  : formatTime(affect.lastReviewAt)}
              </dd>
            </dl>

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
                  return (
                    <div key={dim.key} className={styles.affectRow}>
                      <div className={styles.affectRowHead}>
                        <label htmlFor={`affect-num-${dim.key}`}>
                          <strong>{dim.label}</strong>
                        </label>
                        <small className="muted">{dim.description}</small>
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

      <section className="panel stack" aria-label="跨阶段议程队列">
        <div className={styles.sectionHead}>
          <h2>跨阶段议程（Agenda）</h2>
          <div className="toolbar">
            <Badge tone={agendaCounts.active > 0 ? "info" : "neutral"}>
              进行中 {agendaCounts.active}
            </Badge>
            <Badge>待选 {agendaCounts.open}</Badge>
            <Badge>共 {agendaCounts.total}</Badge>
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
          <p className="muted">当前筛选条件下没有议程条目。</p>
        ) : (
          <ul className={styles.agendaList} aria-label="议程列表">
            {filteredAgenda.map((item) => {
              const statusMeta = AGENDA_STATUS_META[item.status];
              return (
                <li key={item.id} className={styles.agendaItem}>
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
                    <small className="muted">备注：{item.note}</small>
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
        )}
      </section>
    </div>
  );
}
