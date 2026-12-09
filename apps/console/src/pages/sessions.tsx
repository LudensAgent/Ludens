import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type FormEvent } from "react";
import type {
  AgentProfileView,
  CatalogEntryView,
  RunDetailView,
  SessionAffectStatusView,
  SessionStateView,
  SkillActivityResponse,
  SkillAuthorJobView,
  SkillSummaryView,
  StandingOrderView,
  WorkingContextView,
  WorldStateView,
} from "@ludensagent/control-plane/api-types";
import { isApiError } from "@ludensagent/console/api/client";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import { tr, useLocale } from "@ludensagent/console/i18n";
import { formatTime, shortTime } from "@ludensagent/console/format";
import {
  IconActivity,
  IconAlert,
  IconArrowLeft,
  IconArrowUpRight,
  IconBrain,
  IconBlueprint,
  IconClock,
  IconCube,
  IconGlobe,
  IconLayers,
  IconPause,
  IconPlay,
  IconPlus,
  IconRadio,
  IconRefresh,
  IconSend,
  IconSliders,
  IconSparkles,
  IconSquare,
  IconTerminal,
  IconTrash,
  IconWrench,
  IconZap,
  type IconProps,
} from "@ludensagent/console/icons";
import {
  calculateLlmCost,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  loadSavedPricing,
} from "@ludensagent/console/pages/llm-cost";
import { SessionLlmPanel } from "@ludensagent/console/pages/session-llm-panel";
import { SessionMindPanel } from "@ludensagent/console/pages/session-mind-panel";
import { SessionUsagePanel } from "@ludensagent/console/pages/session-usage-panel";
import {
  ExecutionJournalView,
  SessionRunDetail,
} from "@ludensagent/console/pages/session-run-detail";
import { SessionSettingsModal } from "@ludensagent/console/pages/session-settings-modal";
import { SessionSkillMetricsPanel } from "@ludensagent/console/pages/session-skill-metrics";
import {
  MODE_LABELS,
  SOURCE_LABELS,
  stehSummary,
  compactRunId,
  extractExecutionSummary,
  formatDuration,
  formatIntervalDuration,
  mergeExecutions,
  mergeRuns,
  sessionPhase,
  sessionTimeline,
  statusTone,
  tokenSummary,
  triggerText,
  worldRows,
  type ExecutionSummary,
  type RunSummary,
} from "@ludensagent/console/pages/session-selectors";
import { useAction } from "@ludensagent/console/pages/use-action";
import {
  reduceSessionEvents,
  type SessionLiveModel,
} from "@ludensagent/console/stream/session-model";
import { useGapReload } from "@ludensagent/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludensagent/console/stream/use-stream";
import { useToast } from "@ludensagent/console/toast";
import {
  Badge,
  EmptyState,
  ErrorNote,
  Modal,
  PageHeader,
} from "@ludensagent/console/ui";
import styles from "./sessions.module.css";

export { NewSessionPage } from "@ludensagent/console/pages/new-session";

const tabs: readonly {
  readonly id:
    | "overview"
    | "workspace"
    | "mind"
    | "usage"
    | "llm"
    | "skills"
    | "skill-metrics"
    | "events"
    | "timeline";
  readonly label: string;
  readonly enLabel: string;
  readonly Icon: ComponentType<IconProps>;
  readonly devOnly?: boolean;
}[] = [
  { id: "overview", label: "观察台", enLabel: "Overview", Icon: IconActivity },
  { id: "workspace", label: "工作区与 Driver", enLabel: "Workspace & Driver", Icon: IconLayers },
  { id: "mind", label: "情绪与议程", enLabel: "Mind & Agenda", Icon: IconBrain },
  { id: "usage", label: "LLM 费用", enLabel: "LLM Cost", Icon: IconSparkles },
  { id: "llm", label: "LLM 追踪", enLabel: "LLM Trace", Icon: IconTerminal, devOnly: true },
  { id: "skills", label: "技能", enLabel: "Skills", Icon: IconWrench },
  { id: "skill-metrics", label: "Skill 异常统计", enLabel: "Skill Metrics", Icon: IconAlert, devOnly: true },
  { id: "events", label: "实时事件", enLabel: "Live Events", Icon: IconRadio },
  { id: "timeline", label: "时间线", enLabel: "Timeline", Icon: IconClock },
];

export function SessionsPage() {
  useLocale();
  const { api, stream, setStreamSession, developerMode = false } = useConsole();
  const [query, setQuery] = useState("");
  const [phaseFilter, setPhaseFilter] = useState<"all" | "active" | "stopped" | "failed">("all");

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

  const profileNames = useMemo(
    () =>
      new Map(
        (profiles.data?.items ?? []).map((profile: AgentProfileView) => [
          profile.profileId,
          profile.displayName,
        ])
      ),
    [profiles.data]
  );
  const games = useMemo(
    () =>
      new Map(
        (adapters.data?.items ?? []).map((entry: CatalogEntryView) => [
          entry.packageId,
          entry.gameId,
        ])
      ),
    [adapters.data]
  );
  const items = sessions.data?.items ?? [];

  const counts = useMemo(() => {
    let active = 0;
    let failed = 0;
    for (const s of items) {
      if (s.phase === "running" || s.phase === "starting" || s.phase === "paused" || s.phase === "recovering") {
        active += 1;
      } else if (s.phase === "failed" || s.phase === "degraded") {
        failed += 1;
      }
    }
    return { total: items.length, active, failed };
  }, [items]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((session) => {
      if (phaseFilter === "active") {
        if (!["running", "starting", "paused", "recovering"].includes(session.phase)) return false;
      } else if (phaseFilter === "stopped") {
        if (session.phase !== "stopped" && session.phase !== "created") return false;
      } else if (phaseFilter === "failed") {
        if (session.phase !== "failed" && session.phase !== "degraded") return false;
      }
      if (q.length === 0) return true;
      const profileName = profileNames.get(session.profileId) ?? session.profileId;
      const game = games.get(session.packageId) ?? session.packageId;
      return (
        session.sessionKey.toLowerCase().includes(q) ||
        profileName.toLowerCase().includes(q) ||
        game.toLowerCase().includes(q) ||
        session.worldKey.toLowerCase().includes(q)
      );
    });
  }, [items, phaseFilter, query, profileNames, games]);

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("Session", "Sessions")}
        description={tr(
          "管理并实时观察各个自主 Agent Session 的状态、世界模型与运行记录。",
          "Manage and observe autonomous agent sessions, world models, and execution history."
        )}
        actions={
          <>
            <button
              className="button sm"
              type="button"
              onClick={sessions.reload}
              disabled={sessions.loading}
            >
              <IconRefresh size={14} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
            <a className="button primary sm" href="#/sessions/new">
              <IconPlus size={14} />
              <span>{tr("新建 Session", "New Session")}</span>
            </a>
          </>
        }
      />
      <ErrorNote error={sessions.error} />

      <section className="panel stack" aria-label="Session 列表">
        <div className={styles.listToolbar}>
          <input
            type="search"
            aria-label="搜索 Session"
            placeholder="搜索 Session / 档案 / 适配器 / 世界…"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            className={styles.searchInput}
          />
          <div className="filter-pills" role="group" aria-label="按状态筛选 Session">
            {(
              [
                ["all", `全部 (${counts.total})`],
                ["active", `活动 (${counts.active})`],
                ["stopped", "未运行"],
                ["failed", `异常 (${counts.failed})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="filter-pill"
                aria-pressed={phaseFilter === key}
                onClick={() => setPhaseFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {sessions.loading && sessions.data === undefined ? (
          <p className="muted" role="status">正在读取 Session…</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<IconActivity size={18} />}
            title="尚未创建 Session"
            description="选择一个 Agent 档案和已启用的游戏适配器即可创建新的自主 Session。"
            action={
              <a className="button primary sm" href="#/sessions/new">
                <IconPlus size={14} />
                <span>新建 Session</span>
              </a>
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            title="没有匹配的 Session"
            action={
              <button
                className="button sm"
                type="button"
                onClick={() => {
                  setQuery("");
                  setPhaseFilter("all");
                }}
              >
                重置筛选
              </button>
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">档案</th>
                  <th scope="col">适配器</th>
                  <th scope="col">世界标识</th>
                  <th scope="col">状态</th>
                  <th scope="col">更新时间</th>
                  <th scope="col">快捷入口</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((session: SessionStateView) => {
                  const phase = sessionPhase(session.phase);
                  const url = `#/sessions/${encodeURIComponent(session.sessionKey)}`;
                  return (
                    <tr key={session.sessionKey}>
                      <th scope="row">
                        <a className={`mono ${styles.sessionRowLink}`} href={url}>
                          <span>{session.sessionKey}</span>
                          <IconArrowUpRight size={13} />
                        </a>
                        {session.lastError !== undefined && (
                          <div className={styles.tableSubError}>{session.lastError}</div>
                        )}
                      </th>
                      <td>{profileNames.get(session.profileId) ?? session.profileId}</td>
                      <td>
                        <code>{games.get(session.packageId) ?? session.packageId}</code>
                      </td>
                      <td>
                        <code>{session.worldKey}</code>
                      </td>
                      <td>
                        <Badge
                          tone={phase.tone}
                          dot
                          live={session.phase === "running"}
                        >
                          {phase.label}
                        </Badge>
                      </td>
                      <td className="mono muted">{formatTime(session.updatedAt)}</td>
                      <td>
                        <div className="toolbar">
                          <a className="button sm" href={url}>
                            观察台
                          </a>
                          <a className="button sm text" href={`${url}?tab=usage`}>
                            LLM 费用
                          </a>
                          {developerMode && (
                            <>
                              <a className="button sm text" href={`${url}?tab=llm`}>
                                LLM 追踪
                              </a>
                              <a
                                className="button sm text"
                                href={`#/voxel-atlas?session=${encodeURIComponent(session.sessionKey)}`}
                              >
                                体素地图
                              </a>
                              <a
                                className="button sm text"
                                href={`#/blueprints?session=${encodeURIComponent(session.sessionKey)}`}
                              >
                                空间蓝图
                              </a>
                            </>
                          )}
                        </div>
                      </td>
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
  const {
    api,
    stream,
    setStreamSession,
    developerMode = false,
    setDeveloperMode,
  } = useConsole();
  const toast = useToast();
  const snapshot = useStreamSnapshot(stream);
  const live = useMemo(() => reduceSessionEvents(snapshot.events), [snapshot.events]);
  const [notice, setNotice] = useState("");
  const [confirmation, setConfirmation] = useState<
    "stop" | "interrupt" | "delete" | null
  >(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [skillMetricsReload, setSkillMetricsReload] = useState(0);
  const [runFilter, setRunFilter] = useState<"all" | "running" | "failed">("all");
  const [dockTab, setDockTab] = useState<"world" | "executions">("world");
  const [message, setMessage] = useState("");
  const [nextMode, setNextMode] = useState<"fast" | "deliberate">("fast");
  const lifecycle = useAction();
  const messaging = useAction();
  const modeAction = useAction();

  useEffect(() => {
    setStreamSession(sessionKey);
    return () => setStreamSession(null);
  }, [sessionKey, setStreamSession]);

  const activeTab = tabs.find((item) => item.id === tab)?.id ?? "overview";
  const [loadedTabsState, setLoadedTabsState] = useState<{
    readonly sessionKey: string;
    readonly tabs: ReadonlySet<string>;
  }>(() => ({ sessionKey, tabs: new Set([activeTab]) }));

  useEffect(() => {
    setLoadedTabsState((prev) => {
      if (prev.sessionKey !== sessionKey) {
        return { sessionKey, tabs: new Set([activeTab]) };
      }
      if (prev.tabs.has(activeTab)) return prev;
      const next = new Set(prev.tabs);
      next.add(activeTab);
      return { sessionKey, tabs: next };
    });
  }, [sessionKey, activeTab]);

  const loadedTabsForSession =
    loadedTabsState.sessionKey === sessionKey ? loadedTabsState.tabs : undefined;
  const shouldLoadSkills =
    activeTab === "skills" || (loadedTabsForSession?.has("skills") ?? false);
  const shouldLoadSkillMetrics =
    activeTab === "skill-metrics" ||
    (loadedTabsForSession?.has("skill-metrics") ?? false);
  const shouldLoadReflexes =
    activeTab === "workspace" || (loadedTabsForSession?.has("workspace") ?? false);
  const shouldLoadMind =
    activeTab === "mind" || (loadedTabsForSession?.has("mind") ?? false);
  const [affectOverride, setAffectOverride] = useState<{
    readonly sessionKey: string;
    readonly value: SessionAffectStatusView;
  } | null>(null);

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
    (signal) =>
      shouldLoadSkills
        ? api.listSkills(sessionKey, { limit: 100 }, { signal })
        : Promise.resolve(null),
    [sessionKey, shouldLoadSkills]
  );
  const skillActivityRes = useResource(
    (signal) =>
      shouldLoadSkills
        ? api.getSkillActivity(sessionKey, { signal })
        : Promise.resolve(null),
    [sessionKey, shouldLoadSkills]
  );
  const workspaceRes = useResource(
    (signal) => api.getWorkspace(sessionKey, { signal }),
    [sessionKey]
  );
  const reflexesRes = useResource(
    (signal) =>
      shouldLoadReflexes
        ? api.listReflexes(sessionKey, { limit: 100 }, { signal })
        : Promise.resolve(null),
    [sessionKey, shouldLoadReflexes]
  );
  const agendaRes = useResource(
    (signal) =>
      shouldLoadMind
        ? api.getAgenda(sessionKey, { status: "all", limit: 50 }, { signal })
        : Promise.resolve(null),
    [sessionKey, shouldLoadMind]
  );
  const affectRes = useResource(
    (signal) =>
      shouldLoadMind
        ? api.getAffect(sessionKey, { signal })
        : Promise.resolve(null),
    [sessionKey, shouldLoadMind]
  );

  const lastFreshFetchAtRef = useRef(Date.now());
  useEffect(() => {
    lastFreshFetchAtRef.current = Date.now();
    setAffectOverride(null);
  }, [sessionKey]);

  const refresh = useCallback(() => {
    lastFreshFetchAtRef.current = Date.now();
    setAffectOverride(null);
    detail.reload();
    runsRes.reload();
    executionsRes.reload();
    worldRes.reload();
    if (shouldLoadSkills) {
      skillsRes.reload();
      skillActivityRes.reload();
    }
    if (shouldLoadSkillMetrics) {
      setSkillMetricsReload((current) => current + 1);
    }
    workspaceRes.reload();
    if (shouldLoadReflexes) reflexesRes.reload();
    if (shouldLoadMind) {
      agendaRes.reload();
      affectRes.reload();
    }
  }, [
    detail.reload,
    runsRes.reload,
    executionsRes.reload,
    worldRes.reload,
    shouldLoadSkills,
    shouldLoadSkillMetrics,
    skillsRes.reload,
    skillActivityRes.reload,
    workspaceRes.reload,
    shouldLoadReflexes,
    reflexesRes.reload,
    shouldLoadMind,
    agendaRes.reload,
    affectRes.reload,
  ]);
  const handleGapReload = useCallback(() => {
    // Opening a Session with a rolled SSE ring buffer emits an immediate `gap`
    // for `since=0` right after the mount REST fetches were already fired; skip
    // that duplicate burst while still reconciling mid-session gaps.
    if (Date.now() - lastFreshFetchAtRef.current < 1_500) {
      return;
    }
    refresh();
  }, [refresh]);
  useGapReload(stream, handleGapReload);

  const runs = useMemo(
    () => mergeRuns(runsRes.data?.items ?? [], live.runs),
    [runsRes.data?.items, live.runs]
  );
  const activeRunId =
    detail.data?.counters.activeRun?.runId ??
    live.runs.find((run) => run.status === "running")?.id;
  const selectedRunId = runId ?? activeRunId ?? runs[0]?.id;
  const selectedRun = useMemo(
    () => runs.find((run) => run.id === selectedRunId),
    [runs, selectedRunId]
  );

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

  const matchedRunDetail: RunDetailView | undefined =
    runDetail.data !== undefined &&
    runDetail.data !== null &&
    runDetail.data.run.id === selectedRunId
      ? runDetail.data
      : undefined;

  const executions = useMemo(
    () => mergeExecutions(executionsRes.data?.items ?? [], live.executions),
    [executionsRes.data?.items, live.executions]
  );
  const resolvedRun: RunSummary | undefined = useMemo(
    () =>
      selectedRun ??
      (matchedRunDetail === undefined
        ? undefined
        : mergeRuns([matchedRunDetail.run], [])[0]),
    [selectedRun, matchedRunDetail]
  );

  const lastWorldIngestAt = live.worldIngests.at(-1)?.at;
  const tokens = useMemo(
    () => tokenSummary(live.modelCalls),
    [live.modelCalls]
  );
  const state: SessionStateView | undefined =
    detail.data === undefined
      ? undefined
      : live.phase === undefined
        ? detail.data.state
        : { ...detail.data.state, phase: live.phase };
  const persistedSteh = detail.data?.steh;
  const lastSyncedPhaseRef = useRef<string | undefined>(undefined);
  const lastStehResyncAtRef = useRef(0);
  useEffect(() => {
    lastSyncedPhaseRef.current = undefined;
    lastStehResyncAtRef.current = 0;
  }, [sessionKey]);
  useEffect(() => {
    if (live.phase === undefined) {
      lastSyncedPhaseRef.current = undefined;
      return;
    }
    if (
      lastSyncedPhaseRef.current !== undefined &&
      lastSyncedPhaseRef.current !== live.phase
    ) {
      detail.reload();
    }
    lastSyncedPhaseRef.current = live.phase;
  }, [live.phase, detail.reload]);
  useEffect(() => {
    if (snapshot.events.length < 800 || live.modelCalls.length === 0) return;
    const oldestLiveAt = live.modelCalls[0]!.at;
    const stale =
      persistedSteh?.tailWindowStartAt === undefined ||
      oldestLiveAt > persistedSteh.tailWindowStartAt + 120_000;
    if (!stale) return;
    const now = Date.now();
    if (now - lastStehResyncAtRef.current < 60_000) return;
    lastStehResyncAtRef.current = now;
    detail.reload();
  }, [
    snapshot.events.length,
    live.modelCalls,
    persistedSteh?.tailWindowStartAt,
    detail.reload,
  ]);
  const steh = useMemo(
    () =>
      stehSummary({
        modelCalls: live.modelCalls,
        toolBatches: live.toolBatches,
        executions,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      executions,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
    ]
  );
  const sessionCostSummary = useMemo(() => {
    const totals = extractSessionTokenTotals(persistedSteh, live.modelCalls);
    const pricing = loadSavedPricing(totals.modelHint);
    const cost = calculateLlmCost(totals, pricing, steh.averageMegaETokPerHour);
    return { totals, pricing, cost };
  }, [persistedSteh, live.modelCalls, steh.averageMegaETokPerHour]);
  const phaseValue = state?.phase ?? "unknown";
  const phase = sessionPhase(phaseValue);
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
  const agenda = agendaRes.data?.items ?? [];
  const affectEnabled = detail.data?.spec?.affect?.enabled === true;
  const affectStatus: SessionAffectStatusView | null =
    affectOverride?.sessionKey === sessionKey
      ? affectOverride.value
      : affectRes.data !== undefined && affectRes.data !== null
        ? affectRes.data.affect
        : detail.data?.affectStatus ?? null;
  const world = worldRes.data;
  const partition =
    state === undefined
      ? "未知"
      : state.memoryPartition.kind === "session"
        ? `按会话隔离 (${state.memoryPartition.sessionKey})`
        : state.memoryPartition.kind === "shared"
          ? `${state.memoryPartition.profileId} / 跨世界共享`
          : `${state.memoryPartition.profileId} / ${state.memoryPartition.worldKey}`;

  const visibleRuns = useMemo(() => {
    if (runFilter === "running") return runs.filter((r) => r.status === "running");
    if (runFilter === "failed") {
      return runs.filter((r) => r.status === "failed" || r.status === "interrupted");
    }
    return runs;
  }, [runs, runFilter]);

  const liveEventCount =
    live.eventDecisions.length +
    live.worldIngests.length +
    live.toolBatches.length +
    live.contextBuilds.length +
    live.skillEvents.length;

  const runAction = async (
    task: () => Promise<unknown>,
    feedback: string,
    shouldRefresh = true
  ) => {
    const result = await lifecycle.run(task);
    if (result !== undefined) {
      setNotice(feedback);
      toast.push(feedback, "positive");
    }
    if (shouldRefresh) {
      refresh();
    }
  };

  const submitMessage = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const content = message.trim();
    if (content.length === 0) return;
    const result = await messaging.run(() =>
      api.sendSessionMessage(sessionKey, content, { interrupt: true })
    );
    if (result !== undefined) {
      setMessage("");
      const feedback =
        result.interruptedRunId !== undefined
          ? tr(
              `已中断 Run #${compactRunId(result.interruptedRunId)} 并受理操作员消息；结果可通过 Run 时间线查看。`,
              `Interrupted Run #${compactRunId(result.interruptedRunId)} and accepted operator message; check the Run timeline.`
            )
          : tr(
              "操作员消息已受理；结果可通过 Run 时间线查看。",
              "Operator message accepted; check the Run timeline."
            );
      setNotice(feedback);
      toast.push(feedback, "info");
    }
    refresh();
  };

  const submitMode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const result = await modeAction.run(() =>
      api.setNextMode(sessionKey, nextMode, "operator_override")
    );
    if (result !== undefined) {
      const feedback = `下一次 Run 的心智覆盖已设置为 ${MODE_LABELS[nextMode]}（一次性）。`;
      setNotice(feedback);
      toast.push(feedback, "info");
    }
  };

  const tabHref = (id: string): string => {
    const params = new URLSearchParams({ tab: id });
    if (
      selectedRunId !== undefined &&
      id !== "mind" &&
      id !== "usage" &&
      id !== "llm" &&
      id !== "skills" &&
      id !== "skill-metrics"
    ) {
      params.set("run", selectedRunId);
    }
    return `#/sessions/${encodeURIComponent(sessionKey)}?${params.toString()}`;
  };

  return (
    <div className="stack view-enter">
      <PageHeader
        eyebrow={
          <a className={styles.back} href="#/sessions">
            <IconArrowLeft size={13} />
            <span>Session 列表</span>
          </a>
        }
        title={`${sessionKey} @ ${state?.packageId ?? "unknown"}`}
        description={
          state === undefined
            ? "正在读取 Session…"
            : `世界 ${state.worldKey} · 更新于 ${formatTime(state.updatedAt)}`
        }
        actions={
          <>
            {settingsEditable && (
              <button
                className="button primary sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() =>
                  void runAction(
                    () => api.startSession(sessionKey),
                    "启动请求已被接受。"
                  )
                }
              >
                <IconPlay size={13} />
                <span>启动</span>
              </button>
            )}
            {(phaseValue === "running" || phaseValue === "degraded") && (
              <button
                className="button sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() =>
                  void runAction(
                    () => api.pauseSession(sessionKey, false),
                    "暂停请求已被接受。"
                  )
                }
              >
                <IconPause size={13} />
                <span>暂停</span>
              </button>
            )}
            {phaseValue === "paused" && (
              <button
                className="button primary sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() =>
                  void runAction(
                    () => api.resumeSession(sessionKey),
                    "恢复请求已被接受。"
                  )
                }
              >
                <IconPlay size={13} />
                <span>恢复</span>
              </button>
            )}
            {activeRunId !== undefined && (
              <button
                className="button sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() => setConfirmation("interrupt")}
              >
                <IconZap size={13} />
                <span>中断 Run</span>
              </button>
            )}
            <button
              className="button danger sm"
              type="button"
              disabled={phaseValue === "stopped" || phaseValue === "created" || lifecycle.busy}
              onClick={() => setConfirmation("stop")}
            >
              <IconSquare size={12} />
              <span>停止</span>
            </button>
            {detail.data !== undefined && (
              <button
                className="button sm"
                type="button"
                onClick={() => setSettingsOpen(true)}
              >
                <IconSliders size={13} />
                <span>{settingsEditable ? "Session 设置" : "查看配置"}</span>
              </button>
            )}
            {developerMode && (
              <>
                <a
                  className="button sm"
                  href={`#/voxel-atlas?session=${encodeURIComponent(sessionKey)}`}
                >
                  <IconCube size={13} />
                  <span>体素地图</span>
                </a>
                <a className="button sm" href={`#/blueprints?session=${encodeURIComponent(sessionKey)}`}>
                  <IconBlueprint size={13} />
                  <span>空间蓝图</span>
                </a>
              </>
            )}
            <button
              className="button sm"
              type="button"
              onClick={refresh}
              disabled={detail.loading}
            >
              <IconRefresh size={13} />
              <span>刷新</span>
            </button>
            {settingsEditable && (
              <button
                className="button danger sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() => setConfirmation("delete")}
              >
                <IconTrash size={13} />
                <span>删除</span>
              </button>
            )}
          </>
        }
      />

      <ErrorNote error={detail.error} />

      {/* Session Meta Strip */}
      <div className={styles.meta}>
        <Badge tone={phase.tone} dot live={phaseValue === "running"}>
          {phase.label}
        </Badge>
        {mode !== undefined && (
          <Badge tone="info">
            <IconBrain size={12} />
            <span>{MODE_LABELS[mode] ?? mode}</span>
          </Badge>
        )}
        {modeSource !== null && (
          <span className="muted">
            来源 {SOURCE_LABELS[modeSource] ?? modeSource} <code>{modeSource}</code>
          </span>
        )}
        <span className="muted">
          记忆分区 <code>{partition}</code>
        </span>
        {detail.data?.spec?.debug?.llmTrace === true && (
          <Badge tone="positive">LLM 调试已开</Badge>
        )}
        {detail.data?.spec?.debug?.skillMetrics === true && (
          <Badge tone="positive">Skill 指标已开</Badge>
        )}
        {affectEnabled && (
          <Badge tone="info">情绪认知已开</Badge>
        )}
        {(() => {
          const sup = live.supervision ?? detail.data?.supervision ?? null;
          if (sup === null || !sup.enabled) return null;
          if (sup.state === "monitoring") {
            return (
              <Badge tone="positive" dot>
                自动守护中
                {sup.totalRecoveries > 0 ? `（已恢复 ${sup.totalRecoveries} 次）` : ""}
              </Badge>
            );
          }
          if (sup.state === "backoff") {
            const limitLabel = sup.maxAttempts === 0 ? "∞" : String(sup.maxAttempts);
            return (
              <Badge tone="warning" dot>
                自动重连退避中（{sup.attempt}/{limitLabel}）
              </Badge>
            );
          }
          if (sup.state === "recovering") {
            return (
              <Badge tone="info" dot live>
                自动重连/重启中…
              </Badge>
            );
          }
          if (sup.state === "exhausted") {
            return (
              <Badge tone="critical" dot>
                自动守护已停止{sup.nonRetryable ? "（不可重试错误）" : "（达到重试上限）"}
              </Badge>
            );
          }
          return <Badge tone="neutral">已开启自动守护</Badge>;
        })()}
        {live.adapterHealth !== undefined && (
          <Badge
            tone={live.adapterHealth.state === "ready" ? "positive" : "warning"}
            dot
          >
            适配器 {live.adapterHealth.state}
          </Badge>
        )}
        {live.malformedEvents > 0 && (
          <Badge tone="warning">忽略 {live.malformedEvents} 个格式不符事件</Badge>
        )}
      </div>

      {notice !== "" && (
        <div className={styles.noticeBanner} role="status">
          <span>{notice}</span>
          <button
            className="button sm text"
            type="button"
            onClick={() => setNotice("")}
          >
            关闭
          </button>
        </div>
      )}
      <ErrorNote error={lifecycle.error} />

      {/* Navigation Tabs */}
      <nav className={styles.tabs} aria-label={tr("观察台视图", "Session Views")}>
        {tabs
          .filter((item) => !item.devOnly || developerMode)
          .map(({ id, label, enLabel, Icon }) => {
          const count =
            id === "skills"
              ? skills.length
              : id === "mind"
                ? agenda.filter((item) => item.status === "open" || item.status === "active").length
                : id === "events"
                  ? liveEventCount
                  : id === "llm"
                    ? tokens.samples.length
                    : undefined;
          const hasDriverIssue =
            id === "workspace" &&
            (detail.data?.driver?.lastError !== null &&
              detail.data?.driver?.lastError !== undefined);
          return (
            <a
              key={id}
              href={tabHref(id)}
              aria-current={id === activeTab ? "page" : undefined}
            >
              <Icon size={14} />
              <span>{tr(label, enLabel)}</span>
              {count !== undefined && count > 0 && (
                <span className={styles.tabCount}>{count}</span>
              )}
              {hasDriverIssue && (
                <>
                  <span className={styles.tabAlertDot} aria-hidden="true" />
                  <span className={styles.srOnly}>（Driver 异常）</span>
                </>
              )}
            </a>
          );
        })}
      </nav>

      {/* Active Tab Content */}
      {activeTab === "overview" ? (
        <div className="stack view-enter">
          {/* Unified 4-Metric KPI Strip */}
          <section className="kpi-strip" aria-label="Session 关键指标">
            <div className="kpi-cell">
              {developerMode ? (
                <>
                  <div className="kpi-cell-head">
                    <IconSparkles size={14} />
                    <span>平均 / 瞬时 STEH</span>
                  </div>
                  <div className="kpi-cell-val">
                    <strong className="mono">
                      {steh.averageMegaETokPerHour === undefined
                        ? "—"
                        : `${steh.averageMegaETokPerHour.toFixed(2)} M/h`}
                    </strong>
                    {steh.instantaneousMegaETokPerHour !== undefined && (
                      <span
                        className="delta-pill"
                        data-tone={steh.confidence === "standard" ? "positive" : "info"}
                      >
                        瞬时 {steh.instantaneousMegaETokPerHour.toFixed(2)} M/h
                      </span>
                    )}
                  </div>
                  <small className="kpi-cell-sub">
                    {steh.available
                      ? `创建至今 ${steh.activeWindows} 活跃窗 (${steh.confidence === "standard" ? "正式" : "收敛中"})`
                      : `本次观察输入 ${tokens.observedInput.toLocaleString("zh-CN")}`}
                    {tokens.cacheKnown && tokens.hitRate !== undefined
                      ? ` · 命中 ${(tokens.hitRate * 100).toFixed(1)}%`
                      : ""}
                    {" · "}
                    <a className={styles.inline} href={tabHref("usage")}>
                      <span>LLM 费用</span>
                      <IconArrowUpRight size={11} />
                    </a>
                    {" · "}
                    <a className={styles.inline} href={tabHref("llm")}>
                      <span>LLM 追踪</span>
                      <IconArrowUpRight size={11} />
                    </a>
                  </small>
                </>
              ) : (
                <>
                  <div className="kpi-cell-head">
                    <IconSparkles size={14} />
                    <span>LLM 参考费用</span>
                  </div>
                  <div className="kpi-cell-val">
                    <strong className="mono">
                      {formatCurrency(
                        sessionCostSummary.cost.totalCost,
                        sessionCostSummary.pricing.currency
                      )}
                    </strong>
                    {sessionCostSummary.totals.hitRate !== undefined && (
                      <span className="delta-pill" data-tone="positive">
                        命中 {(sessionCostSummary.totals.hitRate * 100).toFixed(1)}%
                      </span>
                    )}
                  </div>
                  <small className="kpi-cell-sub">
                    输入 {formatCompactTokens(sessionCostSummary.totals.inputTokens)} · 输出{" "}
                    {formatCompactTokens(sessionCostSummary.totals.outputTokens)}
                    {" · "}
                    <a className={styles.inline} href={tabHref("usage")}>
                      <span>LLM 费用</span>
                      <IconArrowUpRight size={11} />
                    </a>
                  </small>
                </>
              )}
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconActivity size={14} />
                <span>窗口 Run / 未处理执行</span>
              </div>
              <div className="kpi-cell-val">
                <strong className="mono">
                  {detail.data?.counters.runsThisWindow ?? "—"}
                </strong>
                <span className="delta-pill" data-tone="neutral">
                  / {detail.data?.limits?.maxRunsPerHour ?? "—"}
                </span>
              </div>
              <small className="kpi-cell-sub">
                未处理执行 {detail.data?.counters.openExecutions ?? "—"} · 心跳{" "}
                {live.heartbeats.length} 次
              </small>
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconGlobe size={14} />
                <span>世界模型状态</span>
              </div>
              <div className="kpi-cell-val">
                <strong className="mono">
                  {world === undefined ? "—" : `rev ${world.revision}`}
                </strong>
              </div>
              <small className="kpi-cell-sub">
                {world === undefined
                  ? "尚未加载"
                  : `${world.items.length} 条目 · ${world.diagnostics?.completeness ?? "完整性未知"}`}
              </small>
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconLayers size={14} />
                <span>工作区与目标</span>
              </div>
              <div className="kpi-cell-val">
                <strong>
                  {workspace === null ? "无活动工作区" : workspace.lifecycle ?? "活动中"}
                </strong>
              </div>
              <small className="kpi-cell-sub">
                {detail.data?.spec?.brief?.goal?.description !== undefined
                  ? detail.data.spec.brief.goal.description.slice(0, 32)
                  : workspace?.summary?.slice(0, 32) ?? "点击工作区查看详情"}
                {" · "}
                <a className={styles.inline} href={tabHref("workspace")}>
                  <span>工作区</span>
                  <IconArrowUpRight size={11} />
                </a>
              </small>
            </div>
          </section>

          {/* Widescreen Focused Flow: Top Horizontal Compact Run Switcher Strip */}
          <nav className={`panel ${styles.runStripBar}`} aria-label="Run 时间线">
            <div className={styles.runStripTop}>
              <div className={styles.traceRow}>
                <IconActivity size={15} className={styles.accentIcon} />
                <h2>Run 时间线</h2>
                <Badge>{runs.length} 条</Badge>
              </div>
              <div className="filter-pills" role="group" aria-label="筛选 Run">
                {(
                  [
                    ["all", "全部"],
                    ["running", "运行中"],
                    ["failed", "异常"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={runFilter === key}
                    onClick={() => setRunFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {visibleRuns.length === 0 ? (
              <p className="muted" style={{ fontSize: 12.5 }}>
                {runs.length === 0 ? "尚无 Run 记录。" : "没有符合筛选条件的 Run。"}
              </p>
            ) : (
              <div className={styles.runStripTrack}>
                {visibleRuns.map((run) => (
                  <a
                    key={run.id}
                    className={styles.runPill}
                    href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(run.id)}`}
                    aria-current={run.id === selectedRunId ? "true" : undefined}
                    title={run.id}
                  >
                    <span className={styles.runPillHead}>
                      <span
                        className={styles.runPillDot}
                        data-tone={statusTone(run.status)}
                        data-live={run.status === "running" ? "true" : undefined}
                        aria-hidden="true"
                      />
                      <strong className={`mono ${styles.runPickId}`}>
                        #{compactRunId(run.id)}
                      </strong>
                      <time className="mono muted">
                        {shortTime(run.startedAt ?? run.createdAt)}
                      </time>
                    </span>
                    <span className={styles.runPillMeta}>
                      <span>
                        {run.reasoningMode === "deliberate"
                          ? "深度"
                          : run.reasoningMode === "fast"
                            ? "快速"
                            : "心智未知"}
                      </span>
                      {run.toolCallCount !== undefined && run.toolCallCount > 0 && (
                        <span>· {run.toolCallCount} 工具</span>
                      )}
                      {run.durationMs !== undefined && run.durationMs !== null && (
                        <span className="mono">· {formatDuration(run.durationMs)}</span>
                      )}
                    </span>
                    <code className={styles.runTrigger}>{triggerText(run)}</code>
                  </a>
                ))}
              </div>
            )}
          </nav>

          {/* 100% Full-Width Focused Run Stage */}
          <SessionRunDetail
            key={selectedRunId ?? "none"}
            sessionKey={sessionKey}
            resolvedRun={resolvedRun}
            activeRunId={activeRunId}
            latestRunId={runs[0]?.id}
            runDetail={matchedRunDetail}
            runDetailLoading={runDetail.loading}
            runDetailError={runDetail.error}
            live={live}
            executions={executions}
            developerMode={developerMode}
          />

          {/* Full-Width Operator Interaction Bar */}
          <section className={`panel stack-sm ${styles.operatorBar}`} aria-label={tr("操作员输入", "Operator Input")}>
            <form className={styles.compose} onSubmit={submitMessage}>
              <label className="field">
                <span>{tr("操作员消息", "Operator Message")}</span>
                <input
                  name="message"
                  value={message}
                  onChange={(event) => setMessage(event.currentTarget.value)}
                  placeholder={
                    phaseValue !== "running"
                      ? tr("Session 未在运行中，启动后可发送建议", "Session is not running; start it to send suggestions")
                      : activeRunId !== undefined
                        ? tr("当前有 Run 正在执行，发送将自动中断并立即送达（Agent 可采纳、修改或忽略）", "A Run is active — sending will interrupt it and deliver immediately (Agent may adopt, modify, or ignore)")
                        : tr("输入给 Agent 的建议（Agent 可采纳、修改或忽略）", "Enter a suggestion for the Agent (it may adopt, modify, or ignore)")
                  }
                  required
                  disabled={
                    phaseValue !== "running" ||
                    messaging.busy
                  }
                  autoComplete="off"
                />
              </label>
              <button
                className="button primary"
                type="submit"
                disabled={
                  phaseValue !== "running" ||
                  messaging.busy
                }
              >
                {activeRunId !== undefined ? <IconZap size={14} /> : <IconSend size={14} />}
                <span>
                  {messaging.busy
                    ? activeRunId !== undefined
                      ? tr("中断并发送中…", "Interrupting & sending…")
                      : tr("发送中…", "Sending…")
                    : activeRunId !== undefined
                      ? tr("中断并发送", "Interrupt & Send")
                      : tr("发送", "Send")}
                </span>
              </button>
            </form>
            <div className={styles.composeFoot}>
              <small className="muted">
                {activeRunId !== undefined
                  ? tr(
                      "当前有 Run 执行中；发送会自动中断该 Run 并立即送达建议，Agent 仍可自行决定采纳、修改或忽略。",
                      "A Run is active; sending will interrupt it and deliver immediately. The Agent still decides whether to adopt, modify, or ignore it."
                    )
                  : tr(
                      "操作员消息是建议，不是指令覆盖；Agent 可以采用、修改或忽略。",
                      "Operator messages are suggestions, not command overrides; the Agent may adopt, modify, or ignore them."
                    )}
              </small>
              <details className={styles.inlineDetails}>
                <summary>高级 · 下一次 Run 心智覆盖</summary>
                <form className={styles.compose} onSubmit={submitMode}>
                  <label className="field">
                    <span>心智覆盖</span>
                    <select
                      value={nextMode}
                      onChange={(event) =>
                        setNextMode(
                          event.currentTarget.value === "deliberate"
                            ? "deliberate"
                            : "fast"
                        )
                      }
                      disabled={phaseValue !== "running"}
                    >
                      <option value="fast">快速</option>
                      <option value="deliberate">深度</option>
                    </select>
                  </label>
                  <button
                    className="button"
                    type="submit"
                    disabled={phaseValue !== "running" || modeAction.busy}
                  >
                    设置一次
                  </button>
                </form>
                <small className="muted">
                  仅影响下一次 Run，来源标为 <code>manual</code>。
                </small>
                <ErrorNote error={modeAction.error} />
              </details>
            </div>
            <ErrorNote error={messaging.error} />
          </section>

          {/* Full-Width World & Execution Context Deck */}
          <section className={`panel ${styles.contextDeck}`} aria-label="最新世界观测与执行">
            <div className={styles.deckHead}>
              <div className={styles.traceRow}>
                {dockTab === "world" ? (
                  <IconGlobe size={15} className={styles.accentIcon} />
                ) : (
                  <IconTerminal size={15} className={styles.accentIcon} />
                )}
                <h2>{dockTab === "world" ? "最新世界观测" : "执行记录"}</h2>
              </div>
              <div className="segmented" role="group" aria-label="世界与执行面板切换">
                <button
                  type="button"
                  aria-pressed={dockTab === "world"}
                  onClick={() => setDockTab("world")}
                >
                  世界 / 自身 ({world?.items.length ?? 0})
                </button>
                <button
                  type="button"
                  aria-pressed={dockTab === "executions"}
                  onClick={() => setDockTab("executions")}
                >
                  执行记录 ({executions.length})
                </button>
              </div>
            </div>
            <div className={styles.deckBody}>
              {dockTab === "world" ? (
                <WorldPanel world={world} lastIngestAt={lastWorldIngestAt} />
              ) : (
                <ExecutionPanel executions={executions} sessionKey={sessionKey} />
              )}
            </div>
          </section>
        </div>
      ) : activeTab === "workspace" ? (
        <WorkspaceTab
          workspace={workspace}
          error={workspaceRes.error}
          brief={detail.data?.spec?.brief}
          driver={detail.data?.driver ?? null}
          counters={detail.data?.counters}
          heartbeats={live.heartbeats}
          reflexes={reflexes}
        />
      ) : activeTab === "mind" ? (
        <SessionMindPanel
          sessionKey={sessionKey}
          affectEnabled={affectEnabled}
          affect={affectStatus}
          affectLoading={affectRes.loading}
          affectError={affectRes.error}
          agenda={agenda}
          agendaLoading={agendaRes.loading}
          agendaError={agendaRes.error}
          activeWorkspaceId={workspace?.workspaceId}
          workspaces={workspaceRes.data?.workspaces ?? []}
          workspaceLoading={workspaceRes.loading}
          workspaceError={workspaceRes.error}
          onRefresh={() => {
            setAffectOverride(null);
            detail.reload();
            agendaRes.reload();
            affectRes.reload();
            workspaceRes.reload();
          }}
          onAffectUpdated={(next) => {
            setAffectOverride({ sessionKey, value: next });
            detail.reload();
          }}
          onOpenSettings={
            detail.data !== undefined ? () => setSettingsOpen(true) : undefined
          }
        />
      ) : activeTab === "usage" ? (
        <SessionUsagePanel
          sessionKey={sessionKey}
          live={live}
          state={state}
          persistedSteh={persistedSteh}
          developerMode={developerMode}
          onRefresh={() => detail.reload()}
        />
      ) : activeTab === "skills" ? (
        <SkillsTab
          sessionKey={sessionKey}
          skills={skills}
          error={skillsRes.error}
          activity={skillActivityRes.data ?? null}
          activityError={skillActivityRes.error}
          live={live}
          onRefresh={() => {
            skillsRes.reload();
            skillActivityRes.reload();
          }}
        />
      ) : activeTab === "skill-metrics" ? (
        developerMode ? (
          <div className="stack view-enter">
            <SessionSkillMetricsPanel
              sessionKey={sessionKey}
              initialRunId={runId}
              reloadToken={skillMetricsReload}
              onOpenSettings={
                detail.data !== undefined ? () => setSettingsOpen(true) : undefined
              }
            />
          </div>
        ) : (
          <section className="panel">
            <EmptyState
              icon={<IconAlert size={18} />}
              title="Skill 异常统计属于开发者模式"
              description="开启开发者模式后，可查看 Skill 调用失败率统计并在 Session 设置中配置采集开关。"
              action={
                <div className="toolbar">
                  {setDeveloperMode !== undefined && (
                    <button
                      type="button"
                      className="button primary sm"
                      onClick={() => setDeveloperMode(true)}
                    >
                      开启开发者模式
                    </button>
                  )}
                  <a className="button sm" href="#/settings">
                    前往设置
                  </a>
                </div>
              }
            />
          </section>
        )
      ) : activeTab === "events" ? (
        <EventsTab live={live} />
      ) : activeTab === "llm" ? (
        developerMode ? (
          <SessionLlmPanel
            live={live}
            sessionKey={sessionKey}
            runId={runId}
            maxTokensPerHour={detail.data?.limits?.maxTokensPerHour}
            executions={executions}
            state={state}
            persistedSteh={persistedSteh}
          />
        ) : (
          <section className="panel">
            <EmptyState
              icon={<IconTerminal size={18} />}
              title="LLM 完整请求追踪属于开发者模式"
              description="如果只需查看 Token 消耗与参考费用，可直接使用「LLM 费用」页；如需查看完整提示词与模型回复，请先开启开发者模式。"
              action={
                <div className="toolbar">
                  <a className="button primary sm" href={tabHref("usage")}>
                    查看 LLM 费用
                  </a>
                  {setDeveloperMode !== undefined && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => setDeveloperMode(true)}
                    >
                      开启开发者模式
                    </button>
                  )}
                </div>
              }
            />
          </section>
        )
      ) : (
        <TimelineTab state={state} />
      )}

      {/* Session Settings Modal */}
      {settingsOpen && detail.data !== undefined && (
        <SessionSettingsModal
          sessionKey={sessionKey}
          detail={detail.data}
          editable={settingsEditable}
          onSaved={refresh}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Lifecycle Confirmation Modal */}
      {confirmation !== null && (
        <Modal
          title={
            confirmation === "stop"
              ? `停止 ${sessionKey}？`
              : confirmation === "delete"
                ? `删除 ${sessionKey}？`
                : "中断当前 Run？"
          }
          size="sm"
          closeLabel="取消"
          onClose={() => setConfirmation(null)}
          footer={
            <button
              className="button danger"
              type="button"
              onClick={() => {
                const action = confirmation;
                setConfirmation(null);
                if (action === "stop") {
                  void runAction(
                    () => api.stopSession(sessionKey),
                    "停止请求已被接受。"
                  );
                } else if (action === "delete") {
                  void (async () => {
                    const result = await lifecycle.run(() =>
                      api.deleteSession(sessionKey)
                    );
                    if (result?.removed) {
                      toast.push(`已删除 Session ${sessionKey}`, "info");
                      window.location.hash = "#/sessions";
                      return;
                    }
                    refresh();
                  })();
                } else {
                  void runAction(
                    () =>
                      api.interruptSession(sessionKey, "operator_interrupt"),
                    "中断请求已被接受。"
                  );
                }
              }}
            >
              {confirmation === "stop"
                ? "确认停止"
                : confirmation === "delete"
                  ? "确认删除"
                  : "确认中断"}
            </button>
          }
        >
          <p>
            {confirmation === "stop"
              ? "停止会关闭 Session 的当前运行时；已创建的 Session 记录保留。"
              : confirmation === "delete"
                ? "删除会移除 Session 状态、配置、工作区与适配器私有数据；审计与长期记忆保留。此操作不可撤销。"
                : "中断只作用于当前 Run；已在执行的 skill 继续按自身状态报告。"}
          </p>
        </Modal>
      )}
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
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const rows = worldRows(world);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return rows;
    return rows.filter(
      (row) =>
        row.subject.toLowerCase().includes(q) ||
        row.property.toLowerCase().includes(q) ||
        row.value.toLowerCase().includes(q) ||
        row.status.toLowerCase().includes(q)
    );
  }, [rows, query]);
  const displayed = showAll ? filtered : filtered.slice(0, 8);

  return (
    <section className="stack-sm">
      <div className={styles.sectionHead}>
        <div className={styles.meta}>
          <h3>世界 / 自身</h3>
          {world !== undefined && (
            <>
              <Badge>rev {world.revision}</Badge>
              <Badge>{world.items.length} 条目</Badge>
              <Badge>{world.diagnostics?.completeness ?? "完整性未知"}</Badge>
            </>
          )}
        </div>
        <div className="toolbar">
          <Badge tone={lastIngestAt === undefined ? "neutral" : "positive"} dot>
            {lastIngestAt === undefined
              ? "本次观察未收到"
              : `观测 ${shortTime(lastIngestAt)}`}
          </Badge>
          {rows.length > 4 && (
            <input
              type="search"
              className={styles.worldSearch}
              aria-label="筛选世界对象"
              placeholder="筛选对象 / 属性 / 值…"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          )}
        </div>
      </div>

      {world === undefined ? (
        <p className="muted">世界视图尚未加载或不可用。</p>
      ) : (
        <>
          <p className="muted">{world.summary || "世界摘要为空。"}</p>
          {displayed.length > 0 && (
            <ul className={styles.worldGrid} aria-label="世界对象">
              {displayed.map((row) => (
                <li key={row.key} className={styles.worldItem}>
                  <div className={styles.worldItemHead}>
                    <code>
                      <span className={styles.srOnly}>对象 </span>
                      {row.subject}
                    </code>
                    <span className={styles.worldStatus}>
                      <span className={styles.srOnly}>状态 </span>
                      <Badge tone={row.status === "unknown" ? "neutral" : "info"}>
                        {row.status}
                      </Badge>
                    </span>
                  </div>
                  <div className={styles.worldKV}>
                    <span className={styles.worldProperty}>
                      <span className={styles.srOnly}>属性 </span>
                      {row.property}
                    </span>
                    <span className={styles.worldValue}>
                      <span className={styles.srOnly}>值 </span>
                      {row.value === "" ? "—" : row.value}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {filtered.length > 8 && (
            <div>
              <button
                className="button sm text"
                type="button"
                onClick={() => setShowAll((current) => !current)}
              >
                {showAll ? "收起列表" : `显示全部 ${filtered.length} 条`}
              </button>
            </div>
          )}
          <small className="muted">
            新鲜度只按已收到的观察事件标注；断流或离线期间的变化未知。
          </small>
        </>
      )}
    </section>
  );
}

function ExecutionPanel({
  executions,
  sessionKey,
}: {
  readonly executions: readonly ExecutionSummary[];
  readonly sessionKey: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const displayed = showAll ? executions : executions.slice(0, 12);

  return (
    <section className="stack-sm">
      <div className={styles.sectionHead}>
        <h3>执行记录</h3>
        <Badge>{executions.length} 条</Badge>
      </div>
      {executions.length === 0 ? (
        <p className="muted">尚无执行记录。</p>
      ) : (
        <div className={styles.execGrid}>
          {displayed.map((execution) => {
            const summaryPreview = extractExecutionSummary(execution);
            return (
              <details
                key={execution.executionId}
                className={styles.execCard}
                open={execution.lastIssue !== undefined || execution.status === "running"}
              >
                <summary className={styles.execCardHead}>
                  <div className={styles.execHeadMain}>
                    <div className={styles.traceRow}>
                      <Badge
                        tone={statusTone(execution.status)}
                        dot
                        live={execution.status === "running"}
                      >
                        {execution.status ?? "未知"}
                      </Badge>
                      <code>{execution.capability ?? execution.executionId}</code>
                    </div>
                    <span className="mono muted" style={{ fontSize: 11.5 }}>
                      {shortTime(
                        execution.occurredAt ?? execution.updatedAt ?? execution.startedAt
                      )}
                    </span>
                  </div>
                  {summaryPreview !== undefined && (
                    <div className={styles.execHeadPreview}>{summaryPreview}</div>
                  )}
                </summary>

                <div className={styles.execCardBody}>
                  <div className={`${styles.traceRow} muted`} style={{ fontSize: 12 }}>
                    <span className="mono">{execution.executionId}</span>
                    {execution.runId !== undefined && (
                      <a
                        className={`mono ${styles.inline}`}
                        title={execution.runId}
                        href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(execution.runId)}`}
                      >
                        <span>查看 Run {compactRunId(execution.runId)}</span>
                        <IconArrowUpRight size={11} />
                      </a>
                    )}
                    {execution.toolCallId !== undefined && (
                      <span className="mono">· tool {execution.toolCallId}</span>
                    )}
                    {execution.journalPhase !== undefined && (
                      <span>· phase {execution.journalPhase}</span>
                    )}
                  </div>
                  <ExecutionJournalView execution={execution} showEmptyNote />
                </div>
              </details>
            );
          })}
        </div>
      )}
      {executions.length > 12 && (
        <div>
          <button
            className="button sm text"
            type="button"
            onClick={() => setShowAll((current) => !current)}
          >
            {showAll ? "收起执行列表" : `显示全部 ${executions.length} 条`}
          </button>
        </div>
      )}
      <small className="muted">
        实时执行事件不带 Run 关联；只有持久化执行记录能附着到 Run。
      </small>
    </section>
  );
}

function WorkspaceTab({
  workspace,
  error,
  brief,
  driver,
  counters,
  heartbeats,
  reflexes,
}: {
  readonly workspace: WorkingContextView | null;
  readonly error: unknown;
  readonly brief:
    | { readonly goal?: { readonly description: string }; readonly note?: string }
    | undefined;
  readonly driver: {
    readonly active: boolean;
    readonly limited: boolean;
    readonly pendingMissedWakeups: number;
    readonly runsThisWindow: number;
    readonly lastError: string | null;
  } | null;
  readonly counters:
    | { readonly runsThisWindow: number; readonly openExecutions: number }
    | undefined;
  readonly heartbeats: SessionLiveModel["heartbeats"];
  readonly reflexes: readonly StandingOrderView[];
}) {
  return (
    <div className={`${styles.bottomGrid} view-enter`}>
      <section className="panel stack" aria-label="Agent 工作区">
        <div className={styles.sectionHead}>
          <h2>Agent 工作区</h2>
          <Badge>只读</Badge>
        </div>
        <ErrorNote error={error} />
        {brief?.goal !== undefined && (
          <p className="note">
            初始目标建议（来源 <code>operator_suggested</code>）：
            {brief.goal.description}
          </p>
        )}
        {brief?.note !== undefined && (
          <p className="muted">操作员备注：{brief.note}</p>
        )}
        {workspace === null ? (
          <EmptyState
            icon={<IconLayers size={18} />}
            title="没有活动的 Agent 工作区"
            description="Agent 创建或更新工作区后，其摘要、发现、约束与冲突将在此只读展示。"
          />
        ) : (
          <>
            <p>{workspace.summary ?? "工作区暂无摘要。"}</p>
            <dl className={styles.facts}>
              <dt>Workspace</dt>
              <dd className="mono">{workspace.workspaceId}</dd>
              <dt>Revision</dt>
              <dd className="mono">{workspace.revision}</dd>
              <dt>生命周期</dt>
              <dd>{workspace.lifecycle ?? "未知"}</dd>
              <dt>任务引用</dt>
              <dd className="mono">{workspace.taskRef ?? "—"}</dd>
            </dl>
            {workspace.findings !== undefined && workspace.findings.length > 0 && (
              <details className={styles.disclosure} open>
                <summary>发现 ({workspace.findings.length})</summary>
                <ul className={styles.recordList}>
                  {workspace.findings.map((finding, index) => (
                    <li key={index}>
                      <span>{finding.statement}</span>
                      <Badge>{finding.kind ?? "unknown"}</Badge>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {workspace.constraints !== undefined &&
              workspace.constraints.length > 0 && (
                <details className={styles.disclosure} open>
                  <summary>约束 ({workspace.constraints.length})</summary>
                  <ul className={styles.recordList}>
                    {workspace.constraints.map((constraint, index) => (
                      <li key={index}>{constraint.text}</li>
                    ))}
                  </ul>
                </details>
              )}
            {workspace.uncertainties !== undefined &&
              workspace.uncertainties.length > 0 && (
                <details className={styles.disclosure}>
                  <summary>不确定项 ({workspace.uncertainties.length})</summary>
                  <ul className={styles.recordList}>
                    {workspace.uncertainties.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </details>
              )}
            {workspace.conflicts !== undefined &&
              workspace.conflicts.length > 0 && (
                <details className={styles.disclosure}>
                  <summary>冲突 ({workspace.conflicts.length})</summary>
                  <ul className={styles.recordList}>
                    {workspace.conflicts.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </details>
              )}
          </>
        )}
      </section>

      <section className="panel stack" aria-label="Driver 与常备响应">
        <div className={styles.sectionHead}>
          <h2>Driver 与常备响应</h2>
          <Badge dot tone={driver?.limited ? "warning" : driver?.active ? "positive" : "neutral"}>
            {driver?.limited ? "限速中" : driver?.active ? "运行中" : "空闲"}
          </Badge>
        </div>
        {driver?.lastError !== null && driver?.lastError !== undefined && (
          <p className="note" role="alert">
            Driver 最近错误：{driver.lastError}
          </p>
        )}
        <dl className={styles.facts}>
          <dt>本次观察心跳</dt>
          <dd>{heartbeats.length} 次</dd>
          <dt>最近心跳</dt>
          <dd className="mono">{shortTime(heartbeats.at(-1)?.at)}</dd>
          <dt>最近限额窗口 Run</dt>
          <dd className="mono">{counters?.runsThisWindow ?? "—"}</dd>
          <dt>未处理执行</dt>
          <dd className="mono">{counters?.openExecutions ?? "—"}</dd>
          <dt>待处理唤醒</dt>
          <dd className="mono">{driver?.pendingMissedWakeups ?? "—"}</dd>
          <dt>限速状态</dt>
          <dd>{driver?.limited === true ? "是" : "否"}</dd>
        </dl>
        <div className="stack-sm">
          <h3>常备响应（Reflex）</h3>
          {reflexes.length === 0 ? (
            <p className="muted">当前无已登记的常备响应。</p>
          ) : (
            <ul className={styles.recordList}>
              {reflexes.map((order) => (
                <li key={order.id}>
                  <div>
                    <code>{order.id}</code>
                    <div className="muted">事件 {order.eventType}</div>
                  </div>
                  <Badge>
                    触发 {order.triggerCount}/{order.maxTriggers}
                  </Badge>
                </li>
              ))}
            </ul>
          )}
        </div>
        <small className="muted">
          心跳计数仅统计本次观察实际收到的事件；断流缺口不补造。常备响应由 Agent 登记、系统代为执行；默认关闭。
        </small>
      </section>
    </div>
  );
}

function skillRefLabel(ref: unknown): string | null {
  if (typeof ref !== "object" || ref === null) return null;
  const r = ref as Record<string, unknown>;
  const ns = typeof r["namespace"] === "string" ? r["namespace"] : "";
  const id = typeof r["skillId"] === "string" ? r["skillId"] : "";
  const ver = typeof r["version"] === "string" ? r["version"] : "";
  if (id.length === 0) return null;
  return `${ns.length > 0 ? `${ns}.` : ""}${id}${ver.length > 0 ? `@${ver}` : ""}`;
}

const AUTHOR_MODE_META: Readonly<
  Record<string, { readonly label: string; readonly verb: string }>
> = {
  derive: { label: "新学技能", verb: "编写并封装一项新技能" },
  revise: { label: "优化修复", verb: "针对已有技能进行问题修复与改进" },
  merge: { label: "合并整理", verb: "将多个相近技能合并精简" },
  retire: { label: "淘汰停用", verb: "评估并停用不再适用的技能" },
};

const AUTHOR_STATUS_LABEL: Readonly<Record<string, string>> = {
  completed: "已完成",
  running: "后台编写中",
  queued: "排队等待",
  failed: "执行失败",
  cancelled: "已取消",
  timed_out: "已超时",
};

const AUTHOR_STAGE_LABEL: Readonly<Record<string, string>> = {
  queued: "等待启动",
  starting: "正在启动",
  researching: "调研与分析",
  authoring: "编写技能代码",
  validating: "自动校验测试",
  registering: "写入技能库",
  completed: "流程结束",
  failed: "中途受阻",
};

const VALIDATION_LABEL: Readonly<Record<string, { readonly label: string; readonly tone: "positive" | "critical" | "warning" | "neutral" }>> = {
  passed: { label: "校验通过", tone: "positive" },
  failed: { label: "校验未通过", tone: "critical" },
  pending: { label: "待校验", tone: "warning" },
  skipped: { label: "未执行校验", tone: "neutral" },
};

const TRIGGER_EVENT_LABEL: Readonly<Record<string, string>> = {
  "ludens.learning.opportunity": "检测到可学习机会",
  "ludens.skill.recurring_failure": "技能反复失败触发改进",
  "ludens.skill.author.completed": "后台技能编写完成",
  "ludens.skill.author.failed": "后台技能编写失败",
};

const MANAGE_OP_LABEL: Readonly<Record<string, string>> = {
  register: "注册技能",
  deprecate: "标记弃用",
  disable: "禁用技能",
  enable: "重新启用",
  promote: "转正发布",
  revoke: "撤销候选",
  inspect: "查看详情",
  list: "查询目录",
  author: "委托后台编写",
};

function friendlySkillName(raw: string): string {
  const cleaned = raw.replace(/^[^./]+\./u, "").replace(/@.+$/u, "");
  return cleaned.length > 0 ? cleaned : raw;
}

function summarizeAuthorJobInChinese(job: SkillAuthorJobView): {
  readonly headline: string;
  readonly plainSummary: string;
} {
  const modeMeta = AUTHOR_MODE_META[job.mode] ?? {
    label: job.mode,
    verb: "处理技能任务",
  };
  const targetName =
    job.candidateRef !== undefined
      ? `${job.candidateRef.skillId} (v${job.candidateRef.version})`
      : job.desiredSkillId !== undefined && job.desiredSkillId.length > 0
        ? job.desiredSkillId
        : job.targetSkills.length > 0
          ? job.targetSkills.map(friendlySkillName).join(" / ")
          : "未命名技能";

  const headline = `${modeMeta.label} · ${targetName}`;

  const parts: string[] = [];
  if (job.targetSkills.length > 0) {
    const names = job.targetSkills.slice(0, 3).map((s) => `「${friendlySkillName(s)}」`).join("、");
    parts.push(`Agent 在后台尝试针对 ${names} ${modeMeta.verb}`);
  } else if (job.desiredSkillId) {
    parts.push(`Agent 在后台尝试${modeMeta.verb}「${job.desiredSkillId}」`);
  } else {
    parts.push(`Agent 在后台尝试${modeMeta.verb}`);
  }

  if (job.status === "completed") {
    if (job.candidateRef !== undefined) {
      parts.push(
        `已产出候选版本 ${job.candidateRef.skillId}@${job.candidateRef.version}`
      );
    } else {
      parts.push("任务已完成");
    }
    if (job.validationStatus === "passed") {
      parts.push("并通过自动校验，可进入试用或调用");
    } else if (job.validationStatus === "failed") {
      parts.push("但自动校验未通过，尚未生效");
    }
  } else if (job.status === "running" || job.status === "queued") {
    const stageText = AUTHOR_STAGE_LABEL[job.stage] ?? job.stage;
    parts.push(`目前处于「${stageText}」阶段，不阻塞主游戏进程`);
  } else if (job.status === "failed" || job.status === "timed_out") {
    parts.push(
      job.errorCode !== undefined
        ? `未能成功完成（原因代码：${job.errorCode}）`
        : "执行过程中遇到问题未能完成"
    );
  } else if (job.status === "cancelled") {
    parts.push("任务已被取消");
  }

  // Extract a concise topic hint from intent if it contains Chinese characters or recognizable keywords.
  const hasChineseIntent = /[\u4e00-\u9fff]/u.test(job.intent);
  const intentHint = hasChineseIntent
    ? job.intent.replace(/\s+/gu, " ").trim().slice(0, 80)
    : undefined;

  const plainSummary =
    intentHint !== undefined
      ? `${parts.join("，")}。任务诉求：${intentHint}${job.intent.length > 80 ? "…" : ""}`
      : `${parts.join("，")}。`;

  return { headline, plainSummary };
}

function PaginationBar({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  unit = "条",
}: {
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly onPageSizeChange: (nextSize: number) => void;
  readonly unit?: string;
}) {
  if (total <= 10 && pageSize === 10) return null;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const start = total === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const end = Math.min(total, safePage * pageSize);

  return (
    <div className={styles.paginationBar} role="navigation" aria-label="列表分页">
      <span className={styles.paginationInfo}>
        显示第 <strong className="mono">{start}–{end}</strong> {unit}，共{" "}
        <strong className="mono">{total}</strong> {unit}（第{" "}
        <span className="mono">{safePage} / {totalPages}</span> 页）
      </span>
      <div className={styles.paginationControls}>
        <label className={styles.pageSizeLabel}>
          <span>每页</span>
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
                {size} {unit}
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
            上一页
          </button>
          <button
            type="button"
            className="button sm"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
          >
            下一页
          </button>
        </div>
      </div>
    </div>
  );
}

function SkillsTab({
  sessionKey,
  skills,
  error,
  activity,
  activityError,
  live,
  onRefresh,
}: {
  readonly sessionKey: string;
  readonly skills: readonly SkillSummaryView[];
  readonly error: unknown;
  readonly activity: SkillActivityResponse | null;
  readonly activityError: unknown;
  readonly live: SessionLiveModel;
  readonly onRefresh: () => void;
}) {
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<"all" | "derived" | "candidate" | "base">("all");
  const [jobFilter, setJobFilter] = useState<"all" | "running" | "completed" | "failed">("all");
  const [jobPage, setJobPage] = useState(1);
  const [jobPageSize, setJobPageSize] = useState(10);
  const [managePage, setManagePage] = useState(1);
  const [managePageSize, setManagePageSize] = useState(10);
  const [triggerPage, setTriggerPage] = useState(1);
  const [triggerPageSize, setTriggerPageSize] = useState(10);
  const [skillPage, setSkillPage] = useState(1);
  const [skillPageSize, setSkillPageSize] = useState(10);

  useEffect(() => {
    setJobPage(1);
  }, [jobFilter, sessionKey]);

  useEffect(() => {
    setSkillPage(1);
  }, [query, kindFilter, sessionKey]);

  useEffect(() => {
    setManagePage(1);
    setTriggerPage(1);
  }, [sessionKey]);

  const counts = useMemo(() => {
    let derived = 0;
    let candidate = 0;
    let base = 0;
    for (const skill of skills) {
      if (skill.kind === "derived") derived += 1;
      else if (skill.kind === "base") base += 1;
      if (skill.candidateRevision !== undefined) candidate += 1;
    }
    return { total: skills.length, derived, candidate, base };
  }, [skills]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = skills.filter((skill) => {
      if (kindFilter === "derived" && skill.kind !== "derived") return false;
      if (kindFilter === "base" && skill.kind !== "base") return false;
      if (kindFilter === "candidate" && skill.candidateRevision === undefined) return false;
      if (q.length === 0) return true;
      return (
        `${skill.namespace}.${skill.skillId}@${skill.version}`
          .toLowerCase()
          .includes(q) || (skill.kind?.toLowerCase().includes(q) ?? false)
      );
    });
    return [...list].sort((a, b) => {
      const aDerived = a.kind === "derived" ? 0 : 1;
      const bDerived = b.kind === "derived" ? 0 : 1;
      if (aDerived !== bDerived) return aDerived - bDerived;
      return a.skillId.localeCompare(b.skillId);
    });
  }, [skills, query, kindFilter]);

  const authorJobs = activity?.authorJobs ?? [];
  const filteredAuthorJobs = useMemo(() => {
    if (jobFilter === "all") return authorJobs;
    if (jobFilter === "running") {
      return authorJobs.filter((j) => j.status === "running" || j.status === "queued");
    }
    if (jobFilter === "completed") {
      return authorJobs.filter((j) => j.status === "completed");
    }
    return authorJobs.filter(
      (j) => j.status === "failed" || j.status === "cancelled" || j.status === "timed_out"
    );
  }, [authorJobs, jobFilter]);
  const manageCalls = activity?.manageCalls ?? [];
  const learningTriggers = activity?.learningTriggers ?? [];

  const safeJobPage = Math.min(jobPage, Math.max(1, Math.ceil(filteredAuthorJobs.length / jobPageSize)));
  const pagedAuthorJobs = filteredAuthorJobs.slice(
    (safeJobPage - 1) * jobPageSize,
    safeJobPage * jobPageSize
  );
  const safeManagePage = Math.min(managePage, Math.max(1, Math.ceil(manageCalls.length / managePageSize)));
  const pagedManageCalls = manageCalls.slice(
    (safeManagePage - 1) * managePageSize,
    safeManagePage * managePageSize
  );
  const safeTriggerPage = Math.min(triggerPage, Math.max(1, Math.ceil(learningTriggers.length / triggerPageSize)));
  const pagedLearningTriggers = learningTriggers.slice(
    (safeTriggerPage - 1) * triggerPageSize,
    safeTriggerPage * triggerPageSize
  );
  const safeSkillPage = Math.min(skillPage, Math.max(1, Math.ceil(filtered.length / skillPageSize)));
  const pagedSkills = filtered.slice(
    (safeSkillPage - 1) * skillPageSize,
    safeSkillPage * skillPageSize
  );
  const liveManageEvents = useMemo(
    () =>
      [...live.skillEvents]
        .reverse()
        .filter(
          (ev) =>
            ev.source === "registry" ||
            ev.source === "subagent" ||
            (ev.operation !== undefined &&
              !ev.operation.startsWith("execution_"))
        ),
    [live.skillEvents]
  );

  return (
    <div className="stack view-enter">
      {/* Async Skill Authoring Subagent Jobs */}
      <section className="panel stack" aria-label="后台技能学习与编写任务">
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>后台技能学习与编写任务（skill__author）</h2>
            <Badge tone={authorJobs.some((j) => j.status === "running") ? "info" : "neutral"}>
              {authorJobs.filter((j) => j.status === "running").length} 运行中 / 共 {authorJobs.length} 条
            </Badge>
          </div>
          <div className="toolbar">
            {authorJobs.length > 0 && (
              <div className="filter-pills" role="group" aria-label="筛选技能编写任务">
                {(
                  [
                    ["all", "全部"],
                    ["running", "进行中"],
                    ["completed", "已完成"],
                    ["failed", "未成功"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={jobFilter === key}
                    onClick={() => setJobFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <button className="button sm" type="button" onClick={onRefresh}>
              <IconRefresh size={13} />
              <span>刷新</span>
            </button>
          </div>
        </div>
        <ErrorNote error={activityError} />
        {authorJobs.length === 0 ? (
          <EmptyState
            icon={<IconWrench size={18} />}
            title="尚无后台技能编写任务"
            description="当 Agent 在游戏中发现可以沉淀为新技能的流程，或需要修复反复出错的旧技能时，会在后台异步编写并自动验证，不会打断当前游戏操作。"
          />
        ) : filteredAuthorJobs.length === 0 ? (
          <EmptyState
            title="当前筛选条件下没有技能任务"
            description="可切换到「全部」查看该 Session 的所有后台技能学习记录。"
          />
        ) : (
          <>
            <div className={styles.authorJobList}>
              {pagedAuthorJobs.map((job) => {
              const { headline, plainSummary } = summarizeAuthorJobInChinese(job);
              const modeMeta = AUTHOR_MODE_META[job.mode];
              const validation =
                job.validationStatus === undefined
                  ? undefined
                  : VALIDATION_LABEL[job.validationStatus];
              const durationMs =
                job.completedAt !== undefined && job.completedAt >= job.createdAt
                  ? job.completedAt - job.createdAt
                  : job.updatedAt >= job.createdAt
                    ? job.updatedAt - job.createdAt
                    : undefined;
              const statusKey =
                job.status === "completed"
                  ? "completed"
                  : job.status === "running" || job.status === "queued"
                    ? "running"
                    : "failed";

              return (
                <article
                  key={job.jobId}
                  className={styles.authorJobCard}
                  data-status={statusKey}
                >
                  <header className={styles.authorJobHead}>
                    <div className={styles.authorJobTitle}>
                      <Badge
                        tone={statusTone(job.status)}
                        dot={job.status === "running"}
                        live={job.status === "running"}
                      >
                        {AUTHOR_STATUS_LABEL[job.status] ?? job.status}
                      </Badge>
                      <Badge tone="info">{modeMeta?.label ?? job.mode}</Badge>
                      <strong>{headline}</strong>
                    </div>
                    <div className={styles.authorJobMeta}>
                      <span className="mono">{shortTime(job.updatedAt)}</span>
                      {durationMs !== undefined && durationMs > 0 && (
                        <span className="mono">耗时 {formatDuration(durationMs)}</span>
                      )}
                      <span className="mono">
                        思考 {job.modelCalls} 次 · 工具 {job.toolCalls} 次
                      </span>
                    </div>
                  </header>

                  <p className={styles.authorJobSummary}>{plainSummary}</p>

                  <div className={styles.authorJobSkills}>
                    <Badge tone="neutral">
                      阶段：{AUTHOR_STAGE_LABEL[job.stage] ?? job.stage}
                    </Badge>
                    {validation !== undefined && (
                      <Badge tone={validation.tone}>{validation.label}</Badge>
                    )}
                    {job.candidateRef !== undefined && (
                      <Badge tone="positive">
                        产出：<code>{job.candidateRef.skillId}@{job.candidateRef.version}</code>
                      </Badge>
                    )}
                    {job.targetSkills.map((skill) => (
                      <Badge key={skill} tone="neutral">
                        涉及 <code>{friendlySkillName(skill)}</code>
                      </Badge>
                    ))}
                  </div>

                  {job.errorMessage !== undefined && (
                    <p className="note" role="status">
                      失败说明（{job.errorCode ?? "error"}）：{job.errorMessage}
                    </p>
                  )}

                  <details className={styles.authorJobDetails}>
                    <summary>查看原始任务说明与技术详情</summary>
                    <div className={styles.authorJobRawGrid}>
                      <div className={styles.authorJobRawBlock}>
                        <strong>原始意图（Intent）</strong>
                        <p>{job.intent}</p>
                      </div>
                      {job.summary !== undefined && job.summary.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>编写结果摘要（Summary）</strong>
                          <p>{job.summary}</p>
                        </div>
                      )}
                      {job.inputHint !== undefined && job.inputHint.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>调用参数提示</strong>
                          <pre className="mono">{job.inputHint}</pre>
                        </div>
                      )}
                      {job.trialSuggestion !== undefined && job.trialSuggestion.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>试用建议</strong>
                          <p>{job.trialSuggestion}</p>
                        </div>
                      )}
                      <div className={styles.authorJobMeta}>
                        <span className="mono">任务 ID：{job.jobId}</span>
                        {job.sourceRunId !== undefined && (
                          <a
                            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(job.sourceRunId)}`}
                            className="mono"
                          >
                            来源 Run {compactRunId(job.sourceRunId)}
                          </a>
                        )}
                      </div>
                    </div>
                  </details>
                </article>
              );
            })}
            </div>
            <PaginationBar
              total={filteredAuthorJobs.length}
              page={safeJobPage}
              pageSize={jobPageSize}
              onPageChange={setJobPage}
              onPageSizeChange={setJobPageSize}
              unit="条任务"
            />
          </>
        )}
      </section>

      {/* Persisted Skill Management Calls & Learning Triggers */}
      <section className="panel stack">
        <div className={styles.sectionHead}>
          <h2>技能管理调用与学习触发记录</h2>
          <div className="toolbar">
            <Badge>{manageCalls.length} 次管理调用</Badge>
            <Badge>{learningTriggers.length} 次学习触发</Badge>
            {liveManageEvents.length > 0 && (
              <Badge tone="info">{liveManageEvents.length} 实时变更</Badge>
            )}
          </div>
        </div>
        {manageCalls.length === 0 && learningTriggers.length === 0 && liveManageEvents.length === 0 ? (
          <EmptyState
            title="暂无技能管理或学习触发记录"
            description="当 Agent 主动管理技能目录，或系统在反复受阻后提醒 Agent 总结新技能时，会记录在此。"
          />
        ) : (
          <div className="stack">
            {manageCalls.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">时间</th>
                      <th scope="col">操作</th>
                      <th scope="col">目标技能</th>
                      <th scope="col">结果</th>
                      <th scope="col">关联 Run / 说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedManageCalls.map((call) => (
                      <tr key={call.callId}>
                        <td className="mono">{shortTime(call.at)}</td>
                        <td>
                          <Badge tone="info">
                            {MANAGE_OP_LABEL[call.operation] ?? call.operation}
                          </Badge>{" "}
                          <code className="muted">{call.toolName}</code>
                        </td>
                        <td className="mono">{call.targetSkill ?? "—"}</td>
                        <td>
                          <Badge tone={statusTone(call.status)}>
                            {AUTHOR_STATUS_LABEL[call.status] ?? call.status}
                          </Badge>
                        </td>
                        <td>
                          {call.runId !== undefined && (
                            <a
                              href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(call.runId)}`}
                              className="mono"
                            >
                              {compactRunId(call.runId)}
                            </a>
                          )}{" "}
                          <small className="muted">{call.summary ?? ""}</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <PaginationBar
                  total={manageCalls.length}
                  page={safeManagePage}
                  pageSize={managePageSize}
                  onPageChange={setManagePage}
                  onPageSizeChange={setManagePageSize}
                  unit="条调用"
                />
              </div>
            )}

            {learningTriggers.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">触发时间</th>
                      <th scope="col">触发原因</th>
                      <th scope="col">心智模式</th>
                      <th scope="col">执行结果</th>
                      <th scope="col">关联 Run / 说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedLearningTriggers.map((item) => (
                      <tr key={item.runId}>
                        <td className="mono">{shortTime(item.at)}</td>
                        <td>
                          <Badge tone="info">
                            {TRIGGER_EVENT_LABEL[item.event] ?? item.event}
                          </Badge>
                        </td>
                        <td>
                          <Badge tone={item.reasoningMode === "deliberate" ? "info" : "neutral"}>
                            {MODE_LABELS[item.reasoningMode] ?? item.reasoningMode}
                          </Badge>
                        </td>
                        <td>
                          <Badge tone={statusTone(item.status)}>
                            {AUTHOR_STATUS_LABEL[item.status] ?? item.status}
                          </Badge>
                        </td>
                        <td>
                          <a
                            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(item.runId)}`}
                            className="mono"
                          >
                            {compactRunId(item.runId)}
                          </a>{" "}
                          <small className="muted">{item.summary ?? ""}</small>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <PaginationBar
                  total={learningTriggers.length}
                  page={safeTriggerPage}
                  pageSize={triggerPageSize}
                  onPageChange={setTriggerPage}
                  onPageSizeChange={setTriggerPageSize}
                  unit="条触发"
                />
              </div>
            )}

            {liveManageEvents.length > 0 && (
              <ul className={styles.recordList}>
                {liveManageEvents.slice(0, 15).map((ev, index) => (
                  <li key={`${ev.observationId ?? "ev"}-${index}`}>
                    <span>
                      <strong>
                        {ev.operation === undefined
                          ? "技能状态更新"
                          : MANAGE_OP_LABEL[ev.operation] ?? ev.operation}
                      </strong>
                      {skillRefLabel(ev.ref) !== null && (
                        <> · <code>{skillRefLabel(ev.ref)}</code></>
                      )}
                    </span>
                    <div className={styles.traceRow}>
                      <Badge tone={statusTone(ev.status ?? "unknown")}>
                        {ev.status === undefined
                          ? "未知"
                          : AUTHOR_STATUS_LABEL[ev.status] ?? ev.status}
                      </Badge>
                      <span className="muted mono">{formatTime(ev.recordedAt)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </section>

      {/* Skill Registry Catalog */}
      <section className="panel stack">
        <div className={styles.sectionHead}>
          <h2>可见 Skill 目录</h2>
          <div className="toolbar">
            <Badge tone={counts.derived > 0 ? "positive" : "neutral"}>
              自学习 {counts.derived}
            </Badge>
            <Badge>{counts.total} 个</Badge>
          </div>
        </div>
        <ErrorNote error={error} />
        <div className={styles.listToolbar}>
          <div className="filter-pills" role="group" aria-label="按技能类型筛选">
            {(
              [
                ["all", `全部 (${counts.total})`],
                ["derived", `自学习 Derived (${counts.derived})`],
                ["candidate", `候选 (${counts.candidate})`],
                ["base", `基础 Base (${counts.base})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className="filter-pill"
                aria-pressed={kindFilter === key}
                onClick={() => setKindFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          {skills.length > 0 && (
            <input
              type="search"
              aria-label="筛选技能"
              placeholder="搜索命名空间 / 技能名称 / 类型…"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              className={styles.searchInput}
            />
          )}
        </div>
        {skills.length === 0 ? (
          <EmptyState
            icon={<IconWrench size={18} />}
            title="没有可见的 Skill"
            description="请检查该 Session 的命名空间授权或对应适配器包状态。"
          />
        ) : filtered.length === 0 ? (
          <p className="muted">没有匹配当前筛选条件的技能。</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">技能</th>
                  <th scope="col">来源</th>
                  <th scope="col">状态</th>
                  <th scope="col">发布历史</th>
                </tr>
              </thead>
              <tbody>
                {pagedSkills.map((skill) => (
                  <tr key={`${skill.namespace}.${skill.skillId}@${skill.version}.${skill.contentHash.slice(0, 12)}`}>
                    <th scope="row">
                      <code>
                        {skill.namespace}.{skill.skillId}@{skill.version}
                      </code>
                    </th>
                    <td>
                      <Badge tone={skill.kind === "derived" ? "positive" : skill.kind === "base" ? "info" : "neutral"}>
                        {skill.kind ?? "unknown"}
                      </Badge>
                    </td>
                    <td>
                      <Badge
                        tone={skill.candidateRevision === undefined ? "positive" : "warning"}
                      >
                        {skill.candidateRevision === undefined
                          ? "已发布"
                          : `候选 rev ${skill.candidateRevision}`}
                      </Badge>
                    </td>
                    <td>
                      {skill.releases === null ? (
                        "未知"
                      ) : skill.releases.length === 0 ? (
                        "无"
                      ) : (
                        <div className={styles.traceRow}>
                          {skill.releases.map((release) => (
                            <code key={release.releaseId}>{release.status}</code>
                          ))}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <PaginationBar
              total={filtered.length}
              page={safeSkillPage}
              pageSize={skillPageSize}
              onPageChange={setSkillPage}
              onPageSizeChange={setSkillPageSize}
              unit="个技能"
            />
          </div>
        )}
        <small className="muted">
          自学习（derived）技能优先置顶展示；验证、试验与发布历史按控制面只读字段展示。
        </small>
      </section>
    </div>
  );
}

function EventsTab({ live }: { readonly live: SessionLiveModel }) {
  const [category, setCategory] = useState<
    "all" | "decision" | "world" | "tool" | "context" | "skill"
  >("all");

  const decisions = [...live.eventDecisions].reverse();
  const ingests = [...live.worldIngests].reverse();
  const toolBatches = [...live.toolBatches].reverse();
  const contextBuilds = [...live.contextBuilds].reverse();
  const skills = [...live.skillEvents].reverse();

  return (
    <div className="stack view-enter">
      <div className={styles.listToolbar}>
        <div className="filter-pills" role="group" aria-label="按事件类别筛选">
          {(
            [
              ["all", "全部类别"],
              ["decision", `事件决定 (${decisions.length})`],
              ["world", `世界摄入 (${ingests.length})`],
              ["tool", `工具批次 (${toolBatches.length})`],
              ["context", `上下文构建 (${contextBuilds.length})`],
              ["skill", `技能 (${skills.length})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className="filter-pill"
              aria-pressed={category === key}
              onClick={() => setCategory(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <small className="muted">按最新时间倒序展示；原始游戏事件不进入控制台投影。</small>
      </div>

      {(category === "all" || category === "tool") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>工具执行批次</h2>
            <Badge>{toolBatches.length}</Badge>
          </div>
          {toolBatches.length === 0 ? (
            <p className="muted">本次观察未收到工具批次事件。</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">Run</th>
                    <th scope="col">工具</th>
                    <th scope="col">耗时</th>
                    <th scope="col">状态统计</th>
                  </tr>
                </thead>
                <tbody>
                  {toolBatches.map((batch) => (
                    <tr key={batch.id}>
                      <td className="mono">{shortTime(batch.at)}</td>
                      <td className="mono">{batch.runId ?? "未知"}</td>
                      <td>
                        {batch.toolNames.length === 0
                          ? `${batch.callCount ?? "?"} 个调用`
                          : batch.toolNames.map((name, i) => (
                              <code key={`${name}-${i}`} style={{ marginInlineEnd: 4 }}>
                                {name}
                              </code>
                            ))}
                      </td>
                      <td className="mono">{formatDuration(batch.durationMs)}</td>
                      <td>
                        {batch.statusCounts === undefined ? (
                          <Badge tone={batch.paired ? "neutral" : "info"}>
                            {batch.paired ? "已完成" : "执行中"}
                          </Badge>
                        ) : (
                          <div className={styles.traceRow}>
                            {Object.entries(batch.statusCounts).map(([k, v]) => (
                              <Badge
                                key={k}
                                tone={k === "error" || k === "failed" ? "critical" : "positive"}
                              >
                                {k}: {v}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {(category === "all" || category === "decision") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>游戏事件处理决定</h2>
            <Badge>{decisions.length}</Badge>
          </div>
          {decisions.length === 0 ? (
            <p className="muted">本次观察未收到事件处理决定。</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">事件数</th>
                    <th scope="col">处理</th>
                    <th scope="col">唤醒</th>
                    <th scope="col">延迟</th>
                  </tr>
                </thead>
                <tbody>
                  {decisions.map((decision, index) => (
                    <tr key={`${decision.at}-${index}`}>
                      <td className="mono">{shortTime(decision.at)}</td>
                      <td>{decision.eventCount}</td>
                      <td>
                        <code>{decision.handling}</code> · {decision.urgency ?? "未知"}
                      </td>
                      <td>
                        {decision.wakeup === undefined
                          ? "未知"
                          : decision.wakeup
                            ? "是"
                            : "否"}
                      </td>
                      <td>
                        {decision.deferred === undefined
                          ? "未知"
                          : decision.deferred
                            ? "是"
                            : "否"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {(category === "all" || category === "world") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>世界观察摄入</h2>
            <Badge>{ingests.length}</Badge>
          </div>
          {ingests.length === 0 ? (
            <p className="muted">本次观察未收到世界观察。</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">接受</th>
                    <th scope="col">拒绝</th>
                    <th scope="col">冲突</th>
                    <th scope="col">问题</th>
                  </tr>
                </thead>
                <tbody>
                  {ingests.map((ingest) => (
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
      )}

      {(category === "all" || category === "context") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>上下文构建</h2>
            <Badge>{contextBuilds.length}</Badge>
          </div>
          {contextBuilds.length === 0 ? (
            <p className="muted">本次观察未收到上下文构建事件。</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">时间</th>
                    <th scope="col">Run</th>
                    <th scope="col">条目 / 文档</th>
                    <th scope="col">估算 Token</th>
                    <th scope="col">耗时</th>
                    <th scope="col">截断</th>
                  </tr>
                </thead>
                <tbody>
                  {contextBuilds.map((item) => (
                    <tr key={item.id}>
                      <td className="mono">{shortTime(item.at)}</td>
                      <td className="mono">{item.runId ?? "未知"}</td>
                      <td className="mono">
                        {item.selectedEntryCount ?? "—"} / {item.documentRefCount ?? "—"}
                      </td>
                      <td className="mono">
                        {item.estimatedInputTokens === undefined
                          ? "—"
                          : item.estimatedInputTokens.toLocaleString("zh-CN")}
                      </td>
                      <td className="mono">{formatDuration(item.durationMs)}</td>
                      <td>
                        {item.truncated === true ? (
                          <Badge tone="warning">已截断</Badge>
                        ) : item.truncated === false ? (
                          "否"
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {(category === "all" || category === "skill") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>技能生命周期</h2>
            <Badge>{skills.length}</Badge>
          </div>
          {skills.length === 0 ? (
            <p className="muted">本次观察未收到技能生命周期事件。</p>
          ) : (
            <ul className={styles.recordList}>
              {skills.map((skill, index) => (
                <li
                  key={`${skill.observationId ?? skill.executionId ?? "skill"}-${skill.recordedAt ?? 0}-${index}`}
                >
                  <span>
                    {skill.operation ?? "更新"}
                    {skillRefLabel(skill.ref) !== null && (
                      <> · <code>{skillRefLabel(skill.ref)}</code></>
                    )}
                    {" "}· {skill.source ?? "unknown"}
                  </span>
                  <div className={styles.traceRow}>
                    <Badge>{skill.status ?? "unknown"}</Badge>
                    <span className="muted mono">{formatTime(skill.recordedAt)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}

function TimelineTab({ state }: { readonly state: SessionStateView | undefined }) {
  const timeline = sessionTimeline(state);
  return (
    <section className="panel stack view-enter">
      <div className={styles.sectionHead}>
        <h2>在线与中断时间线</h2>
        <Badge>服务端记录</Badge>
      </div>
      <dl className={styles.facts}>
        <dt>创建时间</dt>
        <dd className="mono">{formatTime(timeline.createdAt)}</dd>
        <dt>最近观察</dt>
        <dd className="mono">{formatTime(timeline.lastObservedAt)}</dd>
      </dl>
      {timeline.intervals.length === 0 ? (
        <EmptyState
          icon={<IconClock size={18} />}
          title="没有记录的暂停或离线区间"
          description="在线区间没有单独的服务端记录；这里只展示已记录的暂停与离线事实，不补造在线时间。"
        />
      ) : (
        <ol className={styles.timelineList}>
          {timeline.intervals.map((interval, index) => (
            <li
              key={`${interval.kind}-${interval.from}-${index}`}
              className={styles.timelineItem}
              data-kind={interval.kind}
            >
              <div className={styles.sectionHead}>
                <Badge tone={interval.kind === "paused" ? "warning" : "neutral"} dot>
                  {interval.label}
                </Badge>
                <span className="mono muted">
                  {formatIntervalDuration(interval.from, interval.to)}
                </span>
              </div>
              <div className="mono">
                {formatTime(interval.from)} → {formatTime(interval.to)}
              </div>
              <small className="muted">{interval.note}</small>
            </li>
          ))}
        </ol>
      )}
      <small className="muted">
        在线区间没有单独的服务端记录；这里只展示已记录的暂停与离线事实，不补造在线时间。
      </small>
    </section>
  );
}
