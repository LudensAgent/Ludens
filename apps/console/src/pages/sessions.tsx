import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type {
  AgentProfileView,
  CatalogEntryView,
  RunDetailView,
  SessionDetailView,
  SessionStateView,
  SkillSummaryView,
  StandingOrderView,
  WorkingContextView,
  WorldStateView,
} from "@ludens/control-plane/api-types";
import { isApiError } from "@ludens/console/api/client";
import { describeApiError } from "@ludens/console/api/errors";
import { useResource } from "@ludens/console/api/use-resource";
import { useConsole } from "@ludens/console/console-context";
import {
  contextSnapshotSummary,
  executionEvidence,
  formatDuration,
  mergeExecutions,
  mergeRuns,
  sessionPhase,
  sessionTimeline,
  tokenSummary,
  transcriptInputSummary,
  transcriptOutput,
  transcriptToolCalls,
  worldRows,
  type EvidenceRow,
  type ExecutionSummary,
  type RunSummary,
} from "@ludens/console/pages/session-selectors";
import { splitNamespaces } from "@ludens/console/pages/session-draft";
import { useAction } from "@ludens/console/pages/use-action";
import {
  reduceSessionEvents,
  type SessionLiveModel,
} from "@ludens/console/stream/session-model";
import { useGapReload } from "@ludens/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludens/console/stream/use-stream";
import { Badge, PageHeader } from "@ludens/console/ui";
import styles from "./sessions.module.css";

export { NewSessionPage } from "@ludens/console/pages/new-session";

const tabs = [
  ["overview", "概览"],
  ["skills", "技能"],
  ["events", "事件"],
  ["llm", "LLM 追踪"],
  ["timeline", "时间线"],
] as const;

const modeLabels: Readonly<Record<string, string>> = {
  fast: "快速心智",
  deliberate: "深度心智",
};

const sourceLabels: Readonly<Record<string, string>> = {
  agent_request: "Agent 请求",
  event_suggestion: "事件建议",
  runtime: "运行时",
  manual: "操作员覆盖",
  policy: "策略",
};

function formatTime(value: number | undefined): string {
  return value === undefined ? "—" : new Date(value).toLocaleString("zh-CN");
}

function shortTime(value: number | undefined): string {
  return value === undefined
    ? "—"
    : new Date(value).toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
}

function triggerText(run: RunSummary): string {
  const trigger = run.trigger;
  if (trigger === null || trigger === undefined) return "trigger 未记录";
  const extra =
    trigger.reason ??
    trigger.annotation ??
    trigger.externalExecutionId ??
    (trigger.event === undefined ? undefined : "game_event");
  return extra === undefined ? trigger.type : `${trigger.type} · ${String(extra)}`;
}

function ConfirmDialog({
  title,
  children,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
  }, [title]);
  return (
    <dialog ref={dialog} className={styles.dialog} aria-label={title} onClose={onClose}>
      <h2>{title}</h2>
      <p>{children}</p>
      <div className="toolbar">
        <button className="button" type="button" onClick={onClose}>取消</button>
        <button className="button danger" type="button" onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </dialog>
  );
}

function ErrorNote({ error }: { error: unknown }) {
  return error === undefined ? null : (
    <p className="note" role="alert">{describeApiError(error)}</p>
  );
}

/**
 * Operator edit for a stopped/created/failed Session. Identity fields
 * (profile, package, world) stay fixed; the namespace grant, connection and
 * limits can be corrected without recreating the Session.
 */
function SessionSettings({
  sessionKey,
  detail,
  onSaved,
}: {
  sessionKey: string;
  detail: SessionDetailView;
  onSaved: () => void;
}) {
  const { api } = useConsole();
  const spec = detail.spec;
  const [namespaces, setNamespaces] = useState(
    (spec?.grants.allowedNamespaces ?? []).join(", ")
  );
  // Never prefill the redacted connection: resubmitting the mask would
  // overwrite the stored secret. An empty box means "keep the stored value".
  const [connection, setConnection] = useState("");
  const [connectionEdited, setConnectionEdited] = useState(false);
  const [maxRuns, setMaxRuns] = useState(
    String(spec?.limits.maxRunsPerHour ?? 120)
  );
  const [maxConsecutive, setMaxConsecutive] = useState(
    String(spec?.limits.maxConsecutiveFailedRuns ?? 5)
  );
  const [heartbeat, setHeartbeat] = useState(
    String(spec?.driver.idleHeartbeatSeconds ?? 120)
  );
  const [reflexEnabled, setReflexEnabled] = useState(
    spec?.driver.reflexEnabled ?? false
  );
  const [llmTrace, setLlmTrace] = useState(spec?.debug?.llmTrace ?? false);
  const [notice, setNotice] = useState("");
  const action = useAction();
  if (spec === null) return null;
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // An emptied box means "keep the stored connection" even after editing.
    const sendConnection =
      connectionEdited && connection.trim().length > 0;
    let parsedConnection: unknown;
    if (sendConnection) {
      try {
        parsedConnection = JSON.parse(connection);
      } catch {
        setNotice("连接参数必须是合法 JSON。");
        return;
      }
    }
    const result = await action.run(() =>
      api.updateSession(sessionKey, spec.revision, {
        // Secret fields are never echoed; an untouched connection keeps the
        // stored value instead of writing back the redacted mask.
        ...(sendConnection ? { connection: parsedConnection } : {}),
        limits: {
          ...spec.limits,
          maxRunsPerHour: Number(maxRuns),
          maxConsecutiveFailedRuns: Number(maxConsecutive),
        },
        grants: {
          ...spec.grants,
          allowedNamespaces: splitNamespaces(namespaces),
        },
        driver: {
          ...spec.driver,
          idleHeartbeatSeconds: Number(heartbeat),
          reflexEnabled,
        },
        debug: { ...spec.debug, llmTrace },
      })
    );
    if (result !== undefined) {
      setNotice("Session 设置已更新；下次启动使用新设置。");
      onSaved();
    }
  };
  return (
    <details>
      <summary>Session 设置（停止后可编辑）</summary>
      <form className="stack" onSubmit={(event) => void save(event)}>
        <label>
          Skill 命名空间（逗号分隔）
          <input
            value={namespaces}
            onChange={(event) => setNamespaces(event.currentTarget.value)}
          />
        </label>
        <label>
          连接参数（JSON；不修改则保持原值）
          <textarea
            rows={5}
            placeholder="留空表示保持当前连接；修改时必须填写完整 JSON。"
            value={connection}
            onChange={(event) => {
              setConnectionEdited(true);
              setConnection(event.currentTarget.value);
            }}
          />
        </label>
        <p className="muted">
          敏感字段不会回显。留空表示保留服务端已存值；填写时会整体替换连接。
        </p>
        <label>
          每小时 Run 上限
          <input
            type="number"
            min={1}
            value={maxRuns}
            onChange={(event) => setMaxRuns(event.currentTarget.value)}
          />
        </label>
        <label>
          连续失败上限
          <input
            type="number"
            min={1}
            value={maxConsecutive}
            onChange={(event) => setMaxConsecutive(event.currentTarget.value)}
          />
        </label>
        <label>
          空闲心跳（秒，0 表示关闭）
          <input
            type="number"
            min={0}
            value={heartbeat}
            onChange={(event) => setHeartbeat(event.currentTarget.value)}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={reflexEnabled}
            onChange={(event) => setReflexEnabled(event.currentTarget.checked)}
          />
          启用常备响应（reflex）
        </label>
        <label>
          <input
            type="checkbox"
            checked={llmTrace}
            onChange={(event) => setLlmTrace(event.currentTarget.checked)}
          />
          记录 LLM 输入/输出调试文件（下次启动生效）
        </label>
        <div className="toolbar">
          <button className="button primary" type="submit" disabled={action.busy}>
            保存设置
          </button>
        </div>
        {notice !== "" && <p className="note" role="status">{notice}</p>}
        <ErrorNote error={action.error} />
      </form>
    </details>
  );
}

function EvidenceList({ rows }: { rows: readonly EvidenceRow[] }) {
  return (
    <ol className={styles.evidence} aria-label="执行证据">
      {rows.map((row) => (
        <li key={row.key} data-pending={row.status === "pending" ? "true" : undefined}>
          <span aria-hidden="true">
            {row.status === "done" ? "✓" : row.status === "pending" ? "○" : "?"}
          </span>
          <div>
            <strong>{row.label}</strong>
            <small>{row.detail}</small>
            <small>
              {row.source === "execution" ? "执行运行时" : "世界模型"}
              {row.at === undefined ? "" : ` · ${shortTime(row.at)}`}
            </small>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function SessionsPage() {
  const { api, stream, setStreamSession } = useConsole();
  useEffect(() => {
    setStreamSession(null);
  }, [setStreamSession]);
  const sessions = useResource(
    (signal) => api.listSessions({ limit: 200 }, { signal }),
    []
  );
  const profiles = useResource((signal) => api.listProfiles({ limit: 200 }, { signal }), []);
  const adapters = useResource((signal) => api.listAdapters({ limit: 200 }, { signal }), []);
  useGapReload(stream, sessions.reload);

  const profileNames = new Map(
    (profiles.data?.items ?? []).map((profile: AgentProfileView) => [
      profile.profileId,
      profile.displayName,
    ])
  );
  const games = new Map(
    (adapters.data?.items ?? []).map((entry: CatalogEntryView) => [
      entry.packageId,
      entry.gameId,
    ])
  );
  const items = sessions.data?.items ?? [];

  return (
    <div className="stack">
      <PageHeader
        title="Session"
        description="查看 Session 状态、所属世界与最近运行。"
        actions={<>
          <button className="button" type="button" onClick={sessions.reload} disabled={sessions.loading}>刷新</button>
          <a className="button primary" href="#/sessions/new">新建 Session</a>
        </>}
      />
      {sessions.error !== undefined && (
        <p className="note" role="alert">{describeApiError(sessions.error)}</p>
      )}
      <section className="panel" aria-label="Session 列表">
        {sessions.loading && sessions.data === undefined ? (
          <p className="muted" role="status">正在读取 Session…</p>
        ) : items.length === 0 ? (
          <p className="muted">尚未创建 Session。<a href="#/sessions/new">新建 Session</a></p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Session</th><th scope="col">档案</th><th scope="col">适配器</th>
                  <th scope="col">世界标识</th><th scope="col">状态</th><th scope="col">更新时间</th>
                </tr>
              </thead>
              <tbody>
                {items.map((session: SessionStateView) => {
                  const phase = sessionPhase(session.phase);
                  return (
                    <tr key={session.sessionKey}>
                      <th scope="row">
                        <a className="mono" href={`#/sessions/${encodeURIComponent(session.sessionKey)}`}>
                          {session.sessionKey} ↗
                        </a>
                      </th>
                      <td>{profileNames.get(session.profileId) ?? session.profileId}</td>
                      <td><code>{games.get(session.packageId) ?? session.packageId}</code></td>
                      <td><code>{session.worldKey}</code></td>
                      <td><Badge tone={phase.tone} dot>{phase.label}</Badge></td>
                      <td className="mono">{formatTime(session.updatedAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export function SessionPage({
  sessionKey,
  tab,
  runId,
}: {
  sessionKey: string;
  tab?: string;
  runId?: string;
}) {
  const { api, stream, setStreamSession } = useConsole();
  const snapshot = useStreamSnapshot(stream);
  const live = useMemo(() => reduceSessionEvents(snapshot.events), [snapshot.events]);
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<
    "stop" | "interrupt" | "delete" | null
  >(null);
  const [message, setMessage] = useState("");
  const [nextMode, setNextMode] = useState<"fast" | "deliberate">("fast");
  const lifecycle = useAction();
  const messaging = useAction();
  const modeAction = useAction();

  useEffect(() => {
    setStreamSession(sessionKey);
    return () => setStreamSession(null);
  }, [sessionKey, setStreamSession]);

  const detail = useResource(
    (signal) => api.getSession(sessionKey, { signal }),
    [sessionKey]
  );
  const runsRes = useResource(
    (signal) => api.listRuns(sessionKey, { limit: 50 }, { signal }),
    [sessionKey]
  );
  const executionsRes = useResource(
    (signal) => api.listExecutions(sessionKey, { limit: 50 }, { signal }),
    [sessionKey]
  );
  const worldRes = useResource(
    (signal) => api.getWorld(sessionKey, { signal }),
    [sessionKey]
  );
  const skillsRes = useResource(
    (signal) => api.listSkills(sessionKey, { limit: 100 }, { signal }),
    [sessionKey]
  );
  const workspaceRes = useResource(
    (signal) => api.getWorkspace(sessionKey, { signal }),
    [sessionKey]
  );
  const reflexesRes = useResource(
    (signal) => api.listReflexes(sessionKey, { limit: 100 }, { signal }),
    [sessionKey]
  );

  const refresh = useCallback(() => {
    detail.reload();
    runsRes.reload();
    executionsRes.reload();
    worldRes.reload();
    skillsRes.reload();
    workspaceRes.reload();
    reflexesRes.reload();
  }, [detail.reload, runsRes.reload, executionsRes.reload, worldRes.reload, skillsRes.reload, workspaceRes.reload, reflexesRes.reload]);
  useGapReload(stream, refresh);

  const runs = mergeRuns(runsRes.data?.items ?? [], live.runs);
  const activeRunId =
    detail.data?.counters.activeRun?.runId ??
    live.runs.find((run) => run.status === "running")?.id;
  const selectedRunId = runId ?? activeRunId ?? runs[0]?.id;
  const selectedRun = runs.find((run) => run.id === selectedRunId);
  const liveRun = live.runs.find((run) => run.id === selectedRunId);

  const runDetail = useResource(
    async (signal): Promise<RunDetailView | null> => {
      if (selectedRunId === undefined) return null;
      try {
        return await api.getRun(sessionKey, selectedRunId, { signal });
      } catch (error) {
        if (isApiError(error) && error.status === 404) return null;
        throw error;
      }
    },
    [sessionKey, selectedRunId]
  );

  const executions = mergeExecutions(executionsRes.data?.items ?? [], live.executions);
  const resolvedRun: RunSummary | undefined =
    selectedRun ??
    (runDetail.data === undefined || runDetail.data === null
      ? undefined
      : mergeRuns([runDetail.data.run], [])[0]);
  const runExecutions = executions.filter(
    (execution) => execution.runId === selectedRunId
  );
  const evidenceExecution: ExecutionSummary | undefined = runExecutions[0];
  const lastWorldIngestAt = live.worldIngests.at(-1)?.at;
  const tokens = tokenSummary(live.modelCalls);
  const state: SessionStateView | undefined =
    detail.data === undefined
      ? undefined
      : live.phase === undefined
        ? detail.data.state
        : { ...detail.data.state, phase: live.phase };
  const phaseValue = state?.phase ?? "unknown";
  const phase = sessionPhase(phaseValue);
  // Settings and deletion are operator actions on a non-live Session.
  const settingsEditable =
    phaseValue === "created" ||
    phaseValue === "failed" ||
    phaseValue === "stopped";
  const currentRun = runs.find((run) => run.id === activeRunId) ?? runs[0];
  const mode = detail.data?.mode ?? currentRun?.reasoningMode;
  const modeSource =
    currentRun !== undefined &&
    (detail.data?.mode === undefined ||
      currentRun.reasoningMode === detail.data.mode)
      ? currentRun.modeDecisionSource ?? null
      : null;
  const workspace = workspaceRes.data?.workspace ?? null;
  const skills = skillsRes.data?.items ?? [];
  const reflexes = reflexesRes.data?.items ?? [];
  const world = worldRes.data;
  const activeTab = tabs.find(([id]) => id === tab)?.[0] ?? "overview";
  const partition = state === undefined
    ? "未知"
    : state.memoryPartition.kind === "shared"
      ? `${state.memoryPartition.profileId} / 跨世界共享`
      : `${state.memoryPartition.profileId} / ${state.memoryPartition.worldKey}`;

  const runAction = async (task: () => Promise<unknown>, message: string) => {
    const result = await lifecycle.run(task);
    if (result !== undefined) {
      setNotice(message);
    }
    // Refresh even after a failure: the request may have been accepted before
    // the response was lost.
    refresh();
  };

  const submitMessage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const content = message.trim();
    if (content.length === 0) return;
    const result = await messaging.run(() => api.sendSessionMessage(sessionKey, content));
    if (result !== undefined) {
      setMessage("");
      setNotice("操作员消息已受理；结果可通过 Run 时间线查看。");
    }
    refresh();
  };

  const submitMode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await modeAction.run(() =>
      api.setNextMode(sessionKey, nextMode, "operator_override")
    );
    if (result !== undefined) {
      setNotice(`下一次 Run 的心智覆盖已设置为 ${modeLabels[nextMode]}（一次性）。`);
    }
  };

  const tabHref = (id: string): string => {
    const params = new URLSearchParams({ tab: id });
    if (selectedRunId !== undefined) params.set("run", selectedRunId);
    return `#/sessions/${encodeURIComponent(sessionKey)}?${params.toString()}`;
  };

  return (
    <div className="stack">
      <a className={styles.back} href="#/sessions">← Session 列表</a>
      <PageHeader
        title={`${sessionKey} @ ${state?.packageId ?? "unknown"}`}
        description={state === undefined ? "正在读取 Session…" : `${state.worldKey} · ${formatTime(state.updatedAt)}`}
        actions={<>
          {(phaseValue === "created" || phaseValue === "failed" || phaseValue === "stopped") && (
            <button className="button primary" type="button" disabled={lifecycle.busy} onClick={() => void runAction(() => api.startSession(sessionKey), "启动请求已被接受。")}>启动</button>
          )}
          {(phaseValue === "running" || phaseValue === "degraded") && (
            <button className="button" type="button" disabled={lifecycle.busy} onClick={() => void runAction(() => api.pauseSession(sessionKey, false), "暂停请求已被接受。")}>暂停</button>
          )}
          {phaseValue === "paused" && (
            <button className="button primary" type="button" disabled={lifecycle.busy} onClick={() => void runAction(() => api.resumeSession(sessionKey), "恢复请求已被接受。")}>恢复</button>
          )}
          <button className="button danger" type="button" disabled={phaseValue === "stopped" || lifecycle.busy} onClick={() => setConfirmation("stop")}>停止</button>
          <button className="button" type="button" disabled={activeRunId === undefined || lifecycle.busy} onClick={() => setConfirmation("interrupt")}>中断 Run</button>
          {settingsEditable && (
            <button className="button danger" type="button" disabled={lifecycle.busy} onClick={() => setConfirmation("delete")}>删除</button>
          )}
        </>}
      />
      {detail.error !== undefined && <p className="note" role="alert">{describeApiError(detail.error)}</p>}
      <div className={styles.meta}>
        <Badge tone={phase.tone} dot>{phase.label}</Badge>
        {mode !== undefined && <Badge tone="info">{modeLabels[mode] ?? mode}</Badge>}
        {modeSource !== null && <span className="muted">来源 {sourceLabels[modeSource] ?? modeSource} <code>{modeSource}</code></span>}
        <span className="muted">记忆分区 <code>{partition}</code></span>
        {live.adapterHealth !== undefined && (
          <Badge tone={live.adapterHealth.state === "ready" ? "positive" : "warning"}>
            适配器 {live.adapterHealth.state}
          </Badge>
        )}
        {live.malformedEvents > 0 && <Badge tone="warning">忽略 {live.malformedEvents} 个格式不符事件</Badge>}
      </div>
      {detail.data !== undefined && settingsEditable && (
        <SessionSettings
          sessionKey={sessionKey}
          detail={detail.data}
          onSaved={refresh}
        />
      )}
      <p className={styles.notice} role="status">{notice}</p>
      <ErrorNote error={lifecycle.error} />
      <nav className={styles.tabs} aria-label="观察台视图">
        {tabs.map(([id, label]) => (
          <a key={id} href={tabHref(id)} aria-current={id === activeTab ? "page" : undefined}>{label}</a>
        ))}
      </nav>

      {activeTab === "overview" ? (
        <div className={styles.observer}>
          <nav className={`panel ${styles.rail}`} aria-label="Run 时间线">
            <div className={styles.sectionHead}><h2>Run 时间线</h2><span className="mono muted">最近 50</span></div>
            {runs.length === 0 && <p className="muted">尚无 Run 记录。</p>}
            {runs.map((run) => (
              <a
                key={run.id}
                className={styles.runPick}
                href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(run.id)}`}
                aria-current={run.id === selectedRunId ? "true" : undefined}
              >
                <span>
                  <strong className="mono">#{run.id}</strong>
                  <time className="mono muted">{shortTime(run.startedAt ?? run.createdAt)}</time>
                </span>
                <span>
                  <Badge tone={run.status === "running" ? "positive" : run.status === "failed" ? "critical" : "neutral"}>{run.status}</Badge>
                  <small className="muted">{run.reasoningMode === "deliberate" ? "深度" : "快速"} · {run.modeDecisionSource === null || run.modeDecisionSource === undefined ? "来源未知" : sourceLabels[run.modeDecisionSource] ?? run.modeDecisionSource}</small>
                </span>
                <code>{triggerText(run)}</code>
              </a>
            ))}
          </nav>

          <article className="panel stack" aria-label={resolvedRun === undefined ? "Run" : `Run ${resolvedRun.id}`}>
            {resolvedRun === undefined ? (
              <p className="muted">尚未选择 Run。</p>
            ) : (
              <>
                <div className={styles.sectionHead}>
                  <h2>{activeRunId === resolvedRun.id ? "当前 Run" : "历史 Run"} <code>#{resolvedRun.id}</code></h2>
                  <Badge tone={resolvedRun.status === "running" ? "positive" : resolvedRun.status === "failed" ? "critical" : "neutral"}>{resolvedRun.status}</Badge>
                </div>
                <p className="muted">触发 <code>{triggerText(resolvedRun)}</code></p>
                {selectedRunId !== (activeRunId ?? runs[0]?.id) && (
                  <a
                    className={styles.inline}
                    href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview`}
                  >
                    回到当前 Run ↗
                  </a>
                )}
                <ContextFacts detail={runDetail.data ?? undefined} />
                <details className={styles.disclosure} open>
                  <summary>模型输入摘要与输出</summary>
                  <p className="muted">
                    输入摘要 · {transcriptInputSummary(runDetail.data ?? undefined) ?? "控制面未提供模型输入摘要"}
                  </p>
                  <p>{transcriptOutput(runDetail.data ?? undefined) ?? liveRun?.output ?? "尚未提供输出"}</p>
                  <p className="muted">推理摘要 · 控制面未提供结构化 reasoning 摘要；见 LLM 追踪。</p>
                </details>
                <div className="stack">
                  <div className={styles.sectionHead}><h3>工具调用</h3><Badge>{runExecutions.length} 个执行</Badge></div>
                  {(transcriptToolCalls(runDetail.data ?? undefined).length === 0 && (liveRun?.toolCalls ?? []).length === 0) ? (
                    <p className="muted">本次 Run 没有工具调用记录。</p>
                  ) : (
                    <ul className={styles.recordList}>
                      {transcriptToolCalls(runDetail.data ?? undefined).map((call) => (
                        <li key={call.id}><code>{call.name}</code><span className="mono muted">{call.id}</span></li>
                      ))}
                      {transcriptToolCalls(runDetail.data ?? undefined).length === 0 && (liveRun?.toolCalls ?? []).map((call) => (
                        <li key={call.id}><code>{call.name}</code><span className="mono muted">{call.id} · 实时</span></li>
                      ))}
                    </ul>
                  )}
                  <p className="muted">工具参数未由控制面投影；控制台不显示未经脱敏的参数。</p>
                </div>
                <div className="stack">
                  <div className={styles.sectionHead}><h3>执行证据</h3><Badge>{evidenceExecution === undefined ? "无关联执行" : evidenceExecution.executionId}</Badge></div>
                  <EvidenceList
                    rows={executionEvidence(
                      evidenceExecution === undefined
                        ? undefined
                        : {
                            ref: {
                              ...(evidenceExecution.status === undefined ? {} : { status: evidenceExecution.status }),
                              ...(evidenceExecution.startedAt === undefined ? {} : { startedAt: evidenceExecution.startedAt }),
                              ...(evidenceExecution.updatedAt === undefined ? {} : { updatedAt: evidenceExecution.updatedAt }),
                            },
                          },
                      evidenceExecution === undefined ? undefined : live.executions[evidenceExecution.executionId],
                      lastWorldIngestAt
                    )}
                  />
                  {evidenceExecution === undefined && Object.keys(live.executions).length > 0 && (
                    <p className="note">已收到执行事件，但事件未携带 Run 关联；无法把实时执行附着到本次 Run。</p>
                  )}
                </div>
                {runDetail.error !== undefined && <p className="note" role="alert">{describeApiError(runDetail.error)}</p>}
              </>
            )}
          </article>

          <aside className="stack" aria-label="最新世界观测与执行">
            <WorldPanel world={world} lastIngestAt={lastWorldIngestAt} />
            <ExecutionPanel executions={executions} />
          </aside>
        </div>
      ) : activeTab === "skills" ? (
        <SkillsTab skills={skills} error={skillsRes.error} />
      ) : activeTab === "events" ? (
        <EventsTab live={live} />
      ) : activeTab === "llm" ? (
        <LlmTab live={live} sessionKey={sessionKey} />
      ) : (
        <TimelineTab state={state} />
      )}

      <section className={`panel ${styles.usage}`} aria-label="Token 与缓存">
        <div>
          <span className="muted">本次观察输入 token</span>
          <strong className="mono">
            {tokens.observedInput.toLocaleString("zh-CN")}{" "}
            <small className="muted">
              {detail.data?.limits === null || detail.data?.limits === undefined || detail.data.limits.maxTokensPerHour === null
                ? "不设上限"
                : `· 部署上限 ${detail.data.limits.maxTokensPerHour} / 小时`}
            </small>
          </strong>
        </div>
        <figure>
          <figcaption>{tokens.cacheKnown && tokens.hitRate !== undefined ? `缓存命中率 ${(tokens.hitRate * 100).toFixed(1)}% · 本次观察` : "缓存命中率 · 缓存未知"}</figcaption>
          <TokenSparkline samples={tokens.samples.flatMap((sample) => sample.input === undefined ? [] : [sample.input])} />
        </figure>
        {tokens.inputUnknown > 0 && (
          <span className="muted">{tokens.inputUnknown} 次调用未上报输入 token</span>
        )}
        <a className={styles.inline} href={tabHref("llm")}>查看 LLM 追踪 ↗</a>
        <details className={styles.usageDetails}>
          <summary>查看本次观察的调用数据</summary>
          <p className="muted">有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。</p>
          <TokenTable live={live} />
        </details>
      </section>

      <section className="panel stack" aria-label="Agent 工作区与 Driver">
        <div className={styles.sectionHead}>
          <h2>Agent 工作区与 Driver</h2><Badge>只读</Badge>
        </div>
        <WorkspacePanel workspace={workspace} error={workspaceRes.error} brief={detail.data?.spec?.brief} />
        <details className={styles.disclosure}>
          <summary>Driver 与常备响应</summary>
          <dl className={styles.facts}>
            <dt>本次观察心跳</dt>
            <dd>{live.heartbeats.length} 次</dd>
            <dt>最近心跳</dt>
            <dd className="mono">{shortTime(live.heartbeats.at(-1)?.at)}</dd>
            <dt>最近限额窗口 Run</dt>
            <dd className="mono">{detail.data?.counters.runsThisWindow ?? "—"}</dd>
            <dt>未处理执行</dt>
            <dd className="mono">{detail.data?.counters.openExecutions ?? "—"}</dd>
            <dt>待处理唤醒</dt>
            <dd className="mono">{detail.data?.driver?.pendingMissedWakeups ?? "—"}</dd>
            <dt>限速状态</dt>
            <dd>{detail.data?.driver?.limited === true ? "是" : "否"}</dd>
            <dt>Driver 最近错误</dt>
            <dd>{detail.data?.driver?.lastError ?? "无"}</dd>
            <dt>常备响应</dt>
            <dd>{reflexes.length === 0 ? "无" : reflexes.map((order: StandingOrderView) => <code key={order.id}>{order.id}</code>)}</dd>
          </dl>
          <p className="muted">心跳计数仅统计本次观察实际收到的事件；断流缺口不补造。常备响应由 Agent 登记、系统代为执行；默认关闭。</p>
        </details>
      </section>

      <section className="panel stack" aria-label="操作员输入">
        <form className={styles.compose} onSubmit={submitMessage}>
          <label className="field">操作员消息
            <input
              name="message"
              value={message}
              onChange={(event) => setMessage(event.currentTarget.value)}
              placeholder="输入给 Agent 的建议"
              required
              disabled={phaseValue !== "running" || activeRunId !== undefined || messaging.busy}
              autoComplete="off"
            />
          </label>
          <button className="button primary" type="submit" disabled={phaseValue !== "running" || activeRunId !== undefined || messaging.busy}>发送</button>
        </form>
        <p className="muted">操作员消息是建议，不是指令覆盖；Agent 可以采用、修改或忽略。</p>
        <ErrorNote error={messaging.error} />
        <details className={styles.disclosure}>
          <summary>高级 · 下一次 Run 的心智覆盖</summary>
          <form className={styles.compose} onSubmit={submitMode}>
            <label className="field">心智覆盖
              <select value={nextMode} onChange={(event) => setNextMode(event.currentTarget.value === "deliberate" ? "deliberate" : "fast")} disabled={phaseValue !== "running"}>
                <option value="fast">快速</option><option value="deliberate">深度</option>
              </select>
            </label>
            <button className="button" type="submit" disabled={phaseValue !== "running" || modeAction.busy}>设置一次</button>
          </form>
          <p className="muted">仅影响下一次 Run，来源标为 <code>manual</code>。</p>
          <ErrorNote error={modeAction.error} />
        </details>
      </section>

      {confirmation !== null && (
        <ConfirmDialog
          title={
            confirmation === "stop"
              ? `停止 ${sessionKey}？`
              : confirmation === "delete"
                ? `删除 ${sessionKey}？`
                : "中断当前 Run？"
          }
          confirmLabel={
            confirmation === "stop"
              ? "确认停止"
              : confirmation === "delete"
                ? "确认删除"
                : "确认中断"
          }
          onClose={() => setConfirmation(null)}
          onConfirm={() => {
            const action = confirmation;
            setConfirmation(null);
            if (action === "stop") {
              void runAction(() => api.stopSession(sessionKey), "停止请求已被接受。");
            } else if (action === "delete") {
              void runAction(async () => {
                const result = await api.deleteSession(sessionKey);
                if (result.removed) {
                  window.location.hash = "#/sessions";
                }
                return result;
              }, "Session 已删除。");
            } else {
              void runAction(() => api.interruptSession(sessionKey, "operator_interrupt"), "中断请求已被接受。");
            }
          }}
        >
          {confirmation === "stop"
            ? "停止会关闭 Session 的当前运行时；已创建的 Session 记录保留。"
            : confirmation === "delete"
              ? "删除会移除 Session 状态、配置、工作区与适配器私有数据；审计与长期记忆保留。此操作不可撤销。"
              : "中断只作用于当前 Run；已在执行的 skill 继续按自身状态报告。"}
        </ConfirmDialog>
      )}
    </div>
  );
}

function ContextFacts({ detail }: { detail: RunDetailView | undefined }) {
  const context = contextSnapshotSummary(detail?.contextSnapshot);
  return (
    <div className={styles.meta} aria-label="上下文追踪">
      {context === null || context === undefined ? (
        <Badge>上下文快照不可用</Badge>
      ) : (
        <>
          {context.itemCount !== undefined && <Badge tone="positive">条目 {context.itemCount}</Badge>}
          {context.documentCount !== undefined && <Badge>文档 {context.documentCount}</Badge>}
          {context.tokenCount !== undefined && <Badge>输入约 {context.tokenCount} t</Badge>}
          {context.budgetTokens !== undefined && <Badge>预算 {context.budgetTokens} t</Badge>}
        </>
      )}
      {detail?.contextTrace.available === false && (
        <span className="muted">来源 trace：{detail.contextTrace.reason}</span>
      )}
      {detail === undefined && <span className="muted">Run 详情尚未持久化。</span>}
    </div>
  );
}

function WorldPanel({
  world,
  lastIngestAt,
}: {
  readonly world: WorldStateView | undefined;
  readonly lastIngestAt: number | undefined;
}) {
  const rows = worldRows(world);
  return (
    <section className="panel stack">
      <div className={styles.sectionHead}>
        <h2>世界 / 自身</h2>
        <Badge>{lastIngestAt === undefined ? "本次观察未收到" : `观测 ${shortTime(lastIngestAt)}`}</Badge>
      </div>
      {world === undefined ? (
        <p className="muted">世界视图尚未加载或不可用。</p>
      ) : (
        <>
          <p>{world.summary || "世界摘要为空。"}</p>
          <dl className={styles.facts}>
            <dt>Revision</dt><dd className="mono">{world.revision}</dd>
            <dt>条目</dt><dd>{world.items.length}</dd>
            <dt>完整性</dt><dd>{world.diagnostics?.completeness ?? "未知"}</dd>
          </dl>
          {rows.length > 0 && (
            <ul className={styles.worldList} aria-label="世界对象">
              {rows.slice(0, 8).map((row) => (
                <li key={row.key} className={styles.worldItem}>
                  <div className={styles.worldItemHead}>
                    <code><span className={styles.srOnly}>对象 </span>{row.subject}</code>
                    <span className={styles.worldStatus}>
                      <span className={styles.srOnly}>状态 </span>
                      <Badge tone={row.status === "unknown" ? "neutral" : "info"}>{row.status}</Badge>
                    </span>
                  </div>
                  <span className={styles.worldProperty}><span className={styles.srOnly}>属性 </span>{row.property}</span>
                  <span className={styles.worldValue}><span className={styles.srOnly}>值 </span>{row.value === "" ? "—" : row.value}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="muted">新鲜度只按已收到的观察事件标注；断流或离线期间的变化未知。</p>
        </>
      )}
    </section>
  );
}

function ExecutionPanel({ executions }: { readonly executions: readonly ExecutionSummary[] }) {
  return (
    <section className="panel stack">
      <h2>执行</h2>
      {executions.length === 0 ? (
        <p className="muted">尚无执行记录。</p>
      ) : (
        <ul className={styles.recordList}>
          {executions.slice(0, 8).map((execution) => (
            <li key={execution.executionId}>
              <code>{execution.executionId}</code>
              <span>
                <Badge tone={execution.status === "completed" ? "positive" : execution.status === "failed" || execution.status === "cancelled" ? "critical" : "info"}>
                  {execution.status ?? "未知"}
                </Badge>
                {execution.runId !== undefined && <span className="muted mono">Run {execution.runId}</span>}
              </span>
              {execution.summary !== undefined && <small className="muted">{execution.summary}</small>}
              {execution.fraction !== undefined && (
                <span className="stack">
                  <progress className={styles.progress} value={execution.fraction} max={1} aria-label={`${execution.executionId} 执行进度`} />
                  <small className="muted">{Math.round(execution.fraction * 100)}%{execution.stage === undefined ? "" : ` · ${execution.stage}`}</small>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="muted">实时执行事件不带 Run 关联；只有持久化执行记录能附着到 Run。</p>
    </section>
  );
}

function TokenSparkline({ samples }: { readonly samples: readonly number[] }) {
  if (samples.length === 0) {
    return <p className="muted">本次观察尚未收到模型调用用量。</p>;
  }
  const max = Math.max(...samples, 1);
  const points = samples
    .map((value, index) => `${4 + index * (112 / Math.max(samples.length - 1, 1))},${26 - (value / max) * 22}`)
    .join(" ");
  return (
    <svg viewBox="0 0 120 30" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} />
    </svg>
  );
}

function TokenTable({ live }: { readonly live: SessionLiveModel }) {
  const tokens = tokenSummary(live.modelCalls);
  if (tokens.samples.length === 0) {
    return <p className="muted">本次观察尚无模型调用。</p>;
  }
  return (
    <div className="table-scroll">
      <table className="data-table">
        <thead><tr><th scope="col">调用</th><th scope="col">Run / 调用 ID</th><th scope="col">模型</th><th scope="col">输入</th><th scope="col">缓存命中</th><th scope="col">输出</th><th scope="col">耗时</th><th scope="col">TTFT</th><th scope="col">结束原因</th></tr></thead>
        <tbody>
          {tokens.samples.map((sample) => (
            <tr key={sample.id}>
              <td className="mono">{shortTime(sample.at)}</td>
              <td className="mono">
                {sample.runId === undefined && sample.operationId === undefined
                  ? "未知"
                  : (
                    <>
                      {sample.runId === undefined ? "未知 Run" : sample.runId}
                      {sample.operationId === undefined ? "" : ` · ${sample.operationId}`}
                    </>
                  )}
              </td>
              <td className="mono">{sample.model ?? "—"}</td>
              <td className="mono">{sample.input ?? "未知"}</td>
              <td className="mono">{sample.cacheRead ?? "未知"}</td>
              <td className="mono">{sample.output ?? "未知"}</td>
              <td className="mono">{formatDuration(live.modelCalls.find((call) => call.id === sample.id)?.durationMs)}</td>
              <td className="mono">未提供</td>
              <td className="mono">{sample.finishReason ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SkillsTab({ skills, error }: { skills: readonly SkillSummaryView[]; error: unknown }) {
  return (
    <section className="panel stack">
      <div className={styles.sectionHead}><h2>可见 Skill</h2><Badge>只读</Badge></div>
      <ErrorNote error={error} />
      {skills.length === 0 ? (
        <p className="muted">该 Session 没有可见的 skill；检查命名空间授权或包状态。</p>
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th scope="col">技能</th><th scope="col">来源</th><th scope="col">状态</th><th scope="col">发布历史</th></tr></thead>
            <tbody>
              {skills.map((skill) => (
                <tr key={`${skill.namespace}.${skill.skillId}@${skill.version}`}>
                  <th scope="row"><code>{skill.namespace}.{skill.skillId}@{skill.version}</code></th>
                  <td>{skill.kind ?? "unknown"}</td>
                  <td>{skill.candidateRevision === undefined ? "已发布" : `候选 revision ${skill.candidateRevision}`}</td>
                  <td>{skill.releases === null ? "未知" : skill.releases.length === 0 ? "无" : skill.releases.map((release) => <code key={release.releaseId}>{release.status}</code>)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="muted">验证、试验与发布历史按控制面已公开的只读字段展示。知识可见域未由控制面在此单独公开；以启用包的知识域为准。</p>
    </section>
  );
}

function EventsTab({ live }: { live: SessionLiveModel }) {
  return (
    <div className="stack">
      <p className="muted">控制面投影只包含事件处理决定与世界摄入事实；原始游戏事件不进入控制台投影。</p>
      <section className="panel stack">
        <h2>游戏事件处理决定</h2>
        {live.eventDecisions.length === 0 ? <p className="muted">本次观察未收到事件处理决定。</p> : (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th scope="col">时间</th><th scope="col">事件数</th><th scope="col">处理</th><th scope="col">唤醒</th><th scope="col">延迟</th></tr></thead>
              <tbody>
                {live.eventDecisions.map((decision, index) => (
                  <tr key={`${decision.at}-${index}`}>
                    <td className="mono">{shortTime(decision.at)}</td>
                    <td>{decision.eventCount}</td>
                    <td><code>{decision.handling}</code> · {decision.urgency ?? "未知"}</td>
                    <td>{decision.wakeup === undefined ? "未知" : decision.wakeup ? "是" : "否"}</td>
                    <td>{decision.deferred === undefined ? "未知" : decision.deferred ? "是" : "否"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel stack">
        <h2>世界观察摄入</h2>
        {live.worldIngests.length === 0 ? <p className="muted">本次观察未收到世界观察。</p> : (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th scope="col">时间</th><th scope="col">接受</th><th scope="col">拒绝</th><th scope="col">冲突</th><th scope="col">问题</th></tr></thead>
              <tbody>
                {live.worldIngests.map((ingest) => (
                  <tr key={ingest.id}>
                    <td className="mono">{shortTime(ingest.at)}</td>
                    <td>{ingest.accepted ?? "未知"}</td>
                    <td>{ingest.rejected ?? "未知"}</td>
                    <td>{ingest.conflicts ?? "未知"}</td>
                    <td className="mono">{ingest.issueCodes.join(", ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <section className="panel stack">
        <h2>技能生命周期</h2>
        {live.skillEvents.length === 0 ? <p className="muted">本次观察未收到技能生命周期事件。</p> : (
          <ul className={styles.recordList}>
            {live.skillEvents.map((skill, index) => (
              <li key={`${skill.observationId ?? skill.executionId ?? index}`}>
                <span>{skill.operation ?? "更新"} · {skill.source ?? "unknown"}</span>
                <Badge>{skill.status ?? "unknown"}</Badge>
                <span className="muted mono">{formatTime(skill.recordedAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toolCallRows(value: unknown): Array<{
  readonly name: string;
  readonly args: string;
}> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((call) => {
    const entry = recordOf(call);
    if (entry === undefined) return [];
    const name = textOf(entry["name"]);
    if (name === undefined) return [];
    const args = entry["arguments"];
    return [
      {
        name,
        args:
          typeof args === "string"
            ? args
            : args === undefined
              ? "—"
              : JSON.stringify(args),
      },
    ];
  });
}

function TraceMessages({ input }: { input: unknown }) {
  const entry = recordOf(input);
  const messages = Array.isArray(entry?.["messages"]) ? entry!["messages"] : [];
  return (
    <div className={styles.tracePane}>
      <strong>输入 · {messages.length} 条消息</strong>
      {messages.length === 0 && <p className="muted">请求中没有消息。</p>}
      {messages.map((message, index) => {
        const record = recordOf(message);
        const role = textOf(record?.["role"]) ?? "unknown";
        const content = textOf(record?.["content"]);
        const reasoning = textOf(record?.["reasoningContent"]);
        const calls = toolCallRows(record?.["toolCalls"]);
        return (
          <article
            key={`${index}-${role}`}
            className={styles.traceMessage}
            aria-label={`输入消息 ${index + 1} ${role}`}
          >
            <div className={styles.traceRow}>
              <Badge>{role}</Badge>
              {record?.["toolCallId"] !== undefined && (
                <span className="mono muted">
                  tool {String(record["toolCallId"])}
                </span>
              )}
            </div>
            {reasoning !== undefined && (
              <p className="muted">推理：{reasoning}</p>
            )}
            {content !== undefined && (
              <pre className={styles.traceBody}>{content}</pre>
            )}
            {calls.map((call, callIndex) => (
              <details key={`${call.name}-${callIndex}`}>
                <summary>
                  工具调用 <code>{call.name}</code>
                </summary>
                <pre className={styles.traceBody}>{call.args}</pre>
              </details>
            ))}
            {content === undefined &&
              reasoning === undefined &&
              calls.length === 0 && (
                <p className="muted">该消息没有文本或工具调用。</p>
              )}
          </article>
        );
      })}
      {Array.isArray(entry?.["tools"]) && entry!["tools"].length > 0 && (
        <details>
          <summary>工具 schema（{entry!["tools"].length}）</summary>
          <pre className={styles.traceBody}>
            {JSON.stringify(entry!["tools"], null, 2)}
          </pre>
        </details>
      )}
    </div>
  );
}

function TraceOutput({ output }: { output: unknown }) {
  const entry = recordOf(output);
  const content = textOf(entry?.["content"]);
  const reasoning = textOf(entry?.["reasoningContent"]);
  const calls = toolCallRows(entry?.["toolCalls"]);
  const finish = textOf(entry?.["finishReason"]);
  const usage = recordOf(entry?.["usage"]);
  const error = textOf(entry?.["error"]);
  return (
    <div className={styles.tracePane}>
      <strong>输出</strong>
      {error !== undefined && <pre className={styles.traceBody}>{error}</pre>}
      {reasoning !== undefined && (
        <article className={styles.traceMessage}>
          <Badge>想法 / reasoning</Badge>
          <pre className={styles.traceBody}>{reasoning}</pre>
        </article>
      )}
      {content !== undefined && (
        <article className={styles.traceMessage}>
          <Badge>content</Badge>
          <pre className={styles.traceBody}>{content}</pre>
        </article>
      )}
      {calls.map((call, index) => (
        <article key={`${call.name}-${index}`} className={styles.traceMessage}>
          <Badge>tool</Badge> <code>{call.name}</code>
          <pre className={styles.traceBody}>{call.args}</pre>
        </article>
      ))}
      {(finish !== undefined || usage !== undefined) && (
        <dl className={styles.facts}>
          {finish !== undefined && (
            <>
              <dt>finishReason</dt>
              <dd className="mono">{finish}</dd>
            </>
          )}
          {usage !== undefined && (
            <>
              <dt>usage</dt>
              <dd className="mono">{JSON.stringify(usage)}</dd>
            </>
          )}
        </dl>
      )}
      {error === undefined &&
        reasoning === undefined &&
        content === undefined &&
        calls.length === 0 && (
          <p className="muted">该响应没有文本、推理或工具调用。</p>
        )}
    </div>
  );
}

function LlmTracePanel({ sessionKey }: { sessionKey: string }) {
  const { api } = useConsole();
  const traces = useResource(
    (signal) => api.listLlmTraces(sessionKey, 50, { signal }),
    [sessionKey]
  );
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const detail = useResource(
    (signal) =>
      selected === undefined
        ? Promise.resolve(undefined)
        : api.getLlmTrace(sessionKey, selected, { signal }),
    [sessionKey, selected]
  );
  const items = traces.data?.items ?? [];
  return (
    <div className="stack">
      <div className={styles.sectionHead}>
        <h3>调试记录（LLM 输入/输出）</h3>
        <button className="button" type="button" onClick={traces.reload}>
          刷新
        </button>
      </div>
      <p className="muted">
        仅在 Session 打开 <code>debug.llmTrace</code> 时记录；文件按调用分目录存放，点击条目按需读取。
        未开启调试的 Session 没有记录。
      </p>
      <ErrorNote error={traces.error} />
      {traces.loading && items.length === 0 && <p className="muted">正在读取…</p>}
      {!traces.loading && items.length === 0 && (
        <p className="muted">没有调试记录。</p>
      )}
      <ol className={styles.traceList}>
        {items.map((item) => (
          <li key={item.callId}>
            <div className={styles.traceRow}>
              <button
                className={`button ${selected === item.callId ? styles.traceSelected : ""}`}
                type="button"
                aria-pressed={selected === item.callId}
                onClick={() => setSelected(item.callId)}
              >
                <span className="mono">{formatTime(item.atMs)}</span>{" "}
                · {item.model} · {item.messageCount} 条消息 / {item.toolCount} 个工具 ·{" "}
                {formatDuration(item.durationMs)}
              </button>
              <Badge
                tone={
                  item.status === "success"
                    ? "positive"
                    : item.status === "cancelled"
                      ? "warning"
                      : "critical"
                }
              >
                {item.status}
              </Badge>
            </div>
            <small className="muted mono">
              {item.callId}
              {item.runId === undefined ? "" : ` · ${item.runId}`}
              {item.errorMessage === undefined ? "" : ` · ${item.errorMessage}`}
            </small>
          </li>
        ))}
      </ol>
      {selected !== undefined && (
        <>
          <ErrorNote error={detail.error} />
          {detail.loading && detail.data?.summary.callId !== selected && (
            <p className="muted">正在读取调用详情…</p>
          )}
          {detail.data !== undefined &&
            detail.data.summary.callId === selected && (
            <div className={styles.traceSplit}>
              <TraceMessages input={detail.data.input} />
              <TraceOutput output={detail.data.output} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

function LlmTab({
  live,
  sessionKey,
}: {
  live: SessionLiveModel;
  sessionKey: string;
}) {
  return (
    <section className="panel stack">
      <div className={styles.sectionHead}><h2>模型调用</h2><Badge>本次观察</Badge></div>
      <p className="muted">有 Run / 调用 ID 的调用按投影展示；缺少关联时显示未知，不按时间推断。</p>
      <TokenTable live={live} />
      <LlmTracePanel sessionKey={sessionKey} />
    </section>
  );
}

function TimelineTab({ state }: { state: SessionStateView | undefined }) {
  const timeline = sessionTimeline(state);
  return (
    <section className="panel stack">
      <div className={styles.sectionHead}><h2>时间线</h2><Badge>服务端记录</Badge></div>
      <dl className={styles.facts}>
        <dt>创建</dt><dd className="mono">{formatTime(timeline.createdAt)}</dd>
        <dt>最近观察</dt><dd className="mono">{formatTime(timeline.lastObservedAt)}</dd>
      </dl>
      {timeline.intervals.length === 0 ? (
        <p className="muted">没有记录的暂停或离线区间。</p>
      ) : (
        <ul className={styles.recordList}>
          {timeline.intervals.map((interval, index) => (
            <li key={`${interval.kind}-${interval.from}-${index}`}>
              <span>{interval.label}</span>
              <span className="mono muted">{formatTime(interval.from)} → {formatTime(interval.to)}</span>
              <small className="muted">{interval.note}</small>
            </li>
          ))}
        </ul>
      )}
      <p className="muted">在线区间没有单独的服务端记录；这里只展示已记录的暂停与离线事实，不补造在线时间。</p>
    </section>
  );
}

function WorkspacePanel({
  workspace,
  error,
  brief,
}: {
  readonly workspace: WorkingContextView | null;
  readonly error: unknown;
  readonly brief: { readonly goal?: { readonly description: string }; readonly note?: string } | undefined;
}) {
  return (
    <div className="stack">
      <ErrorNote error={error} />
      {brief?.goal !== undefined && (
        <p className="muted">
          初始目标建议（来源 <code>operator_suggested</code>）：{brief.goal.description}
        </p>
      )}
      {brief?.note !== undefined && <p className="muted">操作员备注：{brief.note}</p>}
      {workspace === null ? (
        <p className="muted">没有活动的 Agent 工作区。</p>
      ) : (
        <>
          <p>{workspace.summary ?? "工作区暂无摘要。"}</p>
          <dl className={styles.facts}>
            <dt>Workspace</dt><dd className="mono">{workspace.workspaceId}</dd>
            <dt>Revision</dt><dd className="mono">{workspace.revision}</dd>
            <dt>生命周期</dt><dd>{workspace.lifecycle ?? "未知"}</dd>
            <dt>任务引用</dt><dd className="mono">{workspace.taskRef ?? "—"}</dd>
          </dl>
          {workspace.findings !== undefined && workspace.findings.length > 0 && (
            <details className={styles.disclosure}>
              <summary>发现</summary>
              <ul className={styles.recordList}>
                {workspace.findings.map((finding, index) => (
                  <li key={index}><span>{finding.statement}</span><Badge>{finding.kind ?? "unknown"}</Badge></li>
                ))}
              </ul>
            </details>
          )}
          {workspace.constraints !== undefined && workspace.constraints.length > 0 && (
            <details className={styles.disclosure}>
              <summary>约束</summary>
              <ul className={styles.recordList}>
                {workspace.constraints.map((constraint, index) => <li key={index}>{constraint.text}</li>)}
              </ul>
            </details>
          )}
          {workspace.uncertainties !== undefined && workspace.uncertainties.length > 0 && (
            <details className={styles.disclosure}><summary>不确定项</summary><ul>{workspace.uncertainties.map((item) => <li key={item}>{item}</li>)}</ul></details>
          )}
          {workspace.conflicts !== undefined && workspace.conflicts.length > 0 && (
            <details className={styles.disclosure}><summary>冲突</summary><ul>{workspace.conflicts.map((item) => <li key={item}>{item}</li>)}</ul></details>
          )}
        </>
      )}
    </div>
  );
}
