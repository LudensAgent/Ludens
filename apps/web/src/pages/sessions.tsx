import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type FormEvent,
} from "react";
import type {
  AgentProfileView,
  CatalogEntryView,
  ReflexDesignJobView,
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
import { isApiError } from "@ludensagent/web/api/client";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { getLocale, tr, useLocale } from "@ludensagent/web/i18n";
import { formatTime, shortTime } from "@ludensagent/web/format";
import {
  IconActivity,
  IconAlert,
  IconArrowLeft,
  IconArrowUpRight,
  IconBrain,
  IconBlueprint,
  IconClock,
  IconCube,
  IconGauge,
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
} from "@ludensagent/web/icons";
import {
  calculateLlmCost,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  loadSavedPricing,
} from "@ludensagent/web/pages/llm-cost";
import {
  describeReflexCondition,
  describeStandingOrderAction,
  summarizeReflexDesignJob,
} from "@ludensagent/web/pages/reflex-format";
import { SessionLlmPanel } from "@ludensagent/web/pages/session-llm-panel";
import {
  PaginationBar,
  SessionMindPanel,
  WorkspaceCard,
  classifyWorkspaceEntries,
} from "@ludensagent/web/pages/session-mind-panel";
import { SessionUsagePanel } from "@ludensagent/web/pages/session-usage-panel";
import { SessionScoreCapsule } from "@ludensagent/web/pages/evaluation";
import {
  ExecutionJournalView,
  SessionRunDetail,
} from "@ludensagent/web/pages/session-run-detail";
import { SessionSettingsModal } from "@ludensagent/web/pages/session-settings-modal";
import { SessionBackupDrawer } from "@ludensagent/web/pages/session-backup-drawer";
import { SessionSkillMetricsPanel } from "@ludensagent/web/pages/session-skill-metrics";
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
} from "@ludensagent/web/pages/session-selectors";
import { useAction } from "@ludensagent/web/pages/use-action";
import {
  reduceSessionEvents,
  type SessionLiveModel,
} from "@ludensagent/web/stream/session-model";
import { useGapReload } from "@ludensagent/web/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludensagent/web/stream/use-stream";
import { useToast } from "@ludensagent/web/toast";
import {
  Badge,
  EmptyState,
  ErrorNote,
  Modal,
  PageHeader,
} from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

export { NewSessionPage } from "@ludensagent/web/pages/new-session";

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
  { id: "mind", label: "情绪与议程", enLabel: "Affect & Agenda", Icon: IconBrain },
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

      <section className="panel stack" aria-label={tr("Session 列表", "Sessions List")}>
        <div className={styles.listToolbar}>
          <input
            type="search"
            aria-label={tr("搜索 Session", "Search sessions")}
            placeholder={tr("搜索 Session / 档案 / 适配器 / 世界…", "Search sessions / profiles / adapters / worlds…")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            className={styles.searchInput}
          />
          <div className="filter-pills" role="group" aria-label={tr("按状态筛选 Session", "Filter sessions by status")}>
            {(
              [
                ["all", tr(`全部 (${counts.total})`, `All (${counts.total})`)],
                ["active", tr(`活动 (${counts.active})`, `Active (${counts.active})`)],
                ["stopped", tr("未运行", "Stopped")],
                ["failed", tr(`异常 (${counts.failed})`, `Error (${counts.failed})`)],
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
          <p className="muted" role="status">{tr("正在读取 Session…", "Loading sessions…")}</p>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<IconActivity size={18} />}
            title={tr("尚未创建 Session", "No sessions yet")}
            description={tr(
              "选择一个 Agent 档案和已启用的游戏适配器即可创建新的自主 Session。",
              "Choose an Agent Profile and an enabled Game Adapter to create a new autonomous session."
            )}
            action={
              <a className="button primary sm" href="#/sessions/new">
                <IconPlus size={14} />
                <span>{tr("新建 Session", "New Session")}</span>
              </a>
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            title={tr("没有匹配的 Session", "No matching sessions")}
            action={
              <button
                className="button sm"
                type="button"
                onClick={() => {
                  setQuery("");
                  setPhaseFilter("all");
                }}
              >
                {tr("重置筛选", "Reset filters")}
              </button>
            }
          />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">{tr("档案", "Profile")}</th>
                  <th scope="col">{tr("适配器", "Adapter")}</th>
                  <th scope="col">{tr("世界标识", "World Key")}</th>
                  <th scope="col">{tr("状态", "Status")}</th>
                  <th scope="col">{tr("更新时间", "Updated")}</th>
                  <th scope="col">{tr("快捷入口", "Quick Actions")}</th>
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
                        {session.adapterVersion !== undefined && (
                          <span className="mono muted" style={{ marginLeft: 6, fontSize: "0.78rem" }}>
                            v{session.adapterVersion}
                          </span>
                        )}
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
                            {tr("观察台", "Overview")}
                          </a>
                          <a className="button sm text" href={`${url}?tab=usage`}>
                            {tr("LLM 费用", "LLM Cost")}
                          </a>
                          {developerMode && (
                            <>
                              <a className="button sm text" href={`${url}?tab=llm`}>
                                {tr("LLM 追踪", "LLM Trace")}
                              </a>
                              <a
                                className="button sm text"
                                href={`#/voxel-atlas?session=${encodeURIComponent(session.sessionKey)}`}
                              >
                                Voxel Atlas
                              </a>
                              {session.supportsBlueprints !== false && (
                                <a
                                  className="button sm text"
                                  href={`#/blueprints?session=${encodeURIComponent(session.sessionKey)}`}
                                >
                                  {tr("空间蓝图", "Spatial Blueprints")}
                                </a>
                              )}
                              {session.supportsEvaluation === true && (
                                <a
                                  className="button sm text"
                                  href={`#/evaluation?session=${encodeURIComponent(session.sessionKey)}`}
                                >
                                  {tr("得分分析", "Score Analyzer")}
                                </a>
                              )}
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
  useLocale();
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
  const [backupDrawerOpen, setBackupDrawerOpen] = useState(false);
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
  const adaptersRes = useResource(
    (signal) => api.listAdapters({ limit: 200 }, { signal }),
    []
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
  const reflexActivityRes = useResource(
    (signal) =>
      shouldLoadReflexes
        ? api.getReflexActivity(sessionKey, { signal }).catch((err: unknown) => {
            if (isApiError(err) && err.status === 404) {
              return { designJobs: [] };
            }
            throw err;
          })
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
    if (shouldLoadReflexes) {
      reflexesRes.reload();
      reflexActivityRes.reload();
    }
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
    reflexActivityRes.reload,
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
      oldestLiveAt >
        persistedSteh.tailWindowStartAt + (persistedSteh.windowMs ?? 120_000);
    if (!stale) return;
    const now = Date.now();
    if (now - lastStehResyncAtRef.current < 60_000) return;
    lastStehResyncAtRef.current = now;
    detail.reload();
  }, [
    snapshot.events.length,
    live.modelCalls,
    persistedSteh?.tailWindowStartAt,
    persistedSteh?.windowMs,
    detail.reload,
  ]);
  const stehDriverPacing = detail.data?.effectiveDriver ?? detail.data?.spec?.driver;
  const steh = useMemo(
    () =>
      stehSummary({
        modelCalls: live.modelCalls,
        toolBatches: live.toolBatches,
        executions,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
        driverPacing: stehDriverPacing,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      executions,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
      stehDriverPacing,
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
      ? tr("未知", "Unknown")
      : state.memoryPartition.kind === "session"
        ? tr(
            `按会话隔离 (${state.memoryPartition.sessionKey})`,
            `Session-isolated (${state.memoryPartition.sessionKey})`
          )
        : state.memoryPartition.kind === "shared"
          ? tr(
              `${state.memoryPartition.profileId} / 跨世界共享`,
              `${state.memoryPartition.profileId} / Shared across worlds`
            )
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
      const feedback = tr(
        `下一次 Run 的心智覆盖已设置为 ${MODE_LABELS[nextMode]}（一次性）。`,
        `Next Run mind override set to ${MODE_LABELS[nextMode]} (one-time).`
      );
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
            <span>{tr("Session 列表", "Sessions")}</span>
          </a>
        }
        title={`${sessionKey} @ ${state?.packageId ?? "unknown"}`}
        description={
          state === undefined
            ? tr("正在读取 Session…", "Loading session…")
            : tr(
                `世界 ${state.worldKey} · 更新于 ${formatTime(state.updatedAt)}`,
                `World ${state.worldKey} · Updated ${formatTime(state.updatedAt)}`
              )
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
                    tr("启动请求已被接受。", "Start request accepted.")
                  )
                }
              >
                <IconPlay size={13} />
                <span>{tr("启动", "Start")}</span>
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
                    tr("暂停请求已被接受。", "Pause request accepted.")
                  )
                }
              >
                <IconPause size={13} />
                <span>{tr("暂停", "Pause")}</span>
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
                    tr("恢复请求已被接受。", "Resume request accepted.")
                  )
                }
              >
                <IconPlay size={13} />
                <span>{tr("恢复", "Resume")}</span>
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
                <span>{tr("中断 Run", "Interrupt Run")}</span>
              </button>
            )}
            <button
              className="button danger sm"
              type="button"
              disabled={phaseValue === "stopped" || phaseValue === "created" || lifecycle.busy}
              onClick={() => setConfirmation("stop")}
            >
              <IconSquare size={12} />
              <span>{tr("停止", "Stop")}</span>
            </button>
            {detail.data !== undefined && (
              <>
                <button
                  className="button sm"
                  type="button"
                  onClick={() => setBackupDrawerOpen(true)}
                >
                  <IconClock size={13} />
                  <span>{tr("备份与版本", "Backups & Versions")}</span>
                </button>
                <button
                  className="button sm"
                  type="button"
                  onClick={() => setSettingsOpen(true)}
                >
                  <IconSliders size={13} />
                  <span>
                    {settingsEditable
                      ? tr("Session 设置", "Session Settings")
                      : tr("查看配置", "View Config")}
                  </span>
                </button>
              </>
            )}
            {developerMode && (
              <>
                <a
                  className="button sm"
                  href={`#/voxel-atlas?session=${encodeURIComponent(sessionKey)}`}
                >
                  <IconCube size={13} />
                  <span>Voxel Atlas</span>
                </a>
                {detail.data?.state.supportsBlueprints !== false && (
                  <a className="button sm" href={`#/blueprints?session=${encodeURIComponent(sessionKey)}`}>
                    <IconBlueprint size={13} />
                    <span>{tr("空间蓝图", "Spatial Blueprints")}</span>
                  </a>
                )}
                {detail.data?.state.supportsEvaluation === true && (
                  <a className="button sm" href={`#/evaluation?session=${encodeURIComponent(sessionKey)}`}>
                    <IconGauge size={13} />
                    <span>{tr("得分分析", "Score Analyzer")}</span>
                  </a>
                )}
              </>
            )}
            <button
              className="button sm"
              type="button"
              onClick={refresh}
              disabled={detail.loading}
            >
              <IconRefresh size={13} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
            {settingsEditable && (
              <button
                className="button danger sm"
                type="button"
                disabled={lifecycle.busy}
                onClick={() => setConfirmation("delete")}
              >
                <IconTrash size={13} />
                <span>{tr("删除", "Delete")}</span>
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
        {state !== undefined && (
          <button
            type="button"
            className={styles.versionCapsule}
            title={tr("查看备份与版本信息", "View backups and adapter version")}
            onClick={() => setBackupDrawerOpen(true)}
          >
            v{state.adapterVersion ?? adaptersRes.data?.items.find((a) => a.packageId === state.packageId)?.packageVersion ?? "0.1.0"}
          </button>
        )}
        {developerMode && (
          <SessionScoreCapsule
            sessionKey={sessionKey}
            supportsEvaluation={state?.supportsEvaluation === true}
          />
        )}
        {mode !== undefined && (
          <Badge tone="info">
            <IconBrain size={12} />
            <span>{MODE_LABELS[mode] ?? mode}</span>
          </Badge>
        )}
        {modeSource !== null && (
          <span className="muted">
            {tr("来源", "Source")} {SOURCE_LABELS[modeSource] ?? modeSource} <code>{modeSource}</code>
          </span>
        )}
        <span className="muted">
          {tr("记忆分区", "Memory Partition")} <code>{partition}</code>
        </span>
        {detail.data?.spec?.debug?.llmTrace === true && (
          <Badge tone="positive">{tr("LLM 调试已开", "LLM Trace On")}</Badge>
        )}
        {detail.data?.spec?.debug?.skillMetrics === true && (
          <Badge tone="positive">{tr("Skill 指标已开", "Skill Metrics On")}</Badge>
        )}
        {affectEnabled && (
          <Badge tone="info">{tr("情绪认知已开", "Affect Enabled")}</Badge>
        )}
        {(() => {
          const sup = live.supervision ?? detail.data?.supervision ?? null;
          if (sup === null || !sup.enabled) return null;
          if (sup.state === "monitoring") {
            return (
              <Badge tone="positive" dot>
                {tr("自动守护中", "Supervising")}
                {sup.totalRecoveries > 0
                  ? tr(`（已恢复 ${sup.totalRecoveries} 次）`, ` (${sup.totalRecoveries} recoveries)`)
                  : ""}
              </Badge>
            );
          }
          if (sup.state === "backoff") {
            const limitLabel = sup.maxAttempts === 0 ? "∞" : String(sup.maxAttempts);
            return (
              <Badge tone="warning" dot>
                {tr(
                  `自动重连退避中（${sup.attempt}/${limitLabel}）`,
                  `Reconnect backoff (${sup.attempt}/${limitLabel})`
                )}
              </Badge>
            );
          }
          if (sup.state === "recovering") {
            return (
              <Badge tone="info" dot live>
                {tr("自动重连/重启中…", "Auto-reconnecting/restarting…")}
              </Badge>
            );
          }
          if (sup.state === "exhausted") {
            return (
              <Badge tone="critical" dot>
                {tr("自动守护已停止", "Supervision stopped")}
                {sup.nonRetryable
                  ? tr("（不可重试错误）", " (non-retryable error)")
                  : tr("（达到重试上限）", " (retry limit reached)")}
              </Badge>
            );
          }
          return <Badge tone="neutral">{tr("已开启自动守护", "Supervision enabled")}</Badge>;
        })()}
        {live.adapterHealth !== undefined && (
          <Badge
            tone={live.adapterHealth.state === "ready" ? "positive" : "warning"}
            dot
          >
            {tr("适配器", "Adapter")} {live.adapterHealth.state}
          </Badge>
        )}
        {live.malformedEvents > 0 && (
          <Badge tone="warning">
            {tr(
              `忽略 ${live.malformedEvents} 个格式不符事件`,
              `Ignored ${live.malformedEvents} malformed event(s)`
            )}
          </Badge>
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
            {tr("关闭", "Dismiss")}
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
                  <span className={styles.srOnly}>{tr("（Driver 异常）", " (Driver error)")}</span>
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
          <section className="kpi-strip" aria-label={tr("Session 关键指标", "Session Key Metrics")}>
            <div className="kpi-cell">
              {developerMode ? (
                <>
                  <div className="kpi-cell-head">
                    <IconSparkles size={14} />
                    <span>{tr("平均 / 瞬时 STEH", "Avg / Instant STEH")}</span>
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
                        {tr(
                          `瞬时 ${steh.instantaneousMegaETokPerHour.toFixed(2)} M/h`,
                          `Instant ${steh.instantaneousMegaETokPerHour.toFixed(2)} M/h`
                        )}
                      </span>
                    )}
                  </div>
                  <small className="kpi-cell-sub">
                    {steh.available
                      ? tr(
                          `创建至今 ${steh.activeWindows} 活跃窗 (${steh.confidence === "standard" ? "正式" : "收敛中"})`,
                          `${steh.activeWindows} active windows since creation (${steh.confidence === "standard" ? "standard" : "provisional"})`
                        )
                      : tr(
                          `本次观察输入 ${tokens.observedInput.toLocaleString(getLocale())}`,
                          `Observed input ${tokens.observedInput.toLocaleString(getLocale())}`
                        )}
                    {tokens.cacheKnown && tokens.hitRate !== undefined
                      ? tr(
                          ` · 命中 ${(tokens.hitRate * 100).toFixed(1)}%`,
                          ` · Hit ${(tokens.hitRate * 100).toFixed(1)}%`
                        )
                      : ""}
                    {" · "}
                    <a className={styles.inline} href={tabHref("usage")}>
                      <span>{tr("LLM 费用", "LLM Cost")}</span>
                      <IconArrowUpRight size={11} />
                    </a>
                    {" · "}
                    <a className={styles.inline} href={tabHref("llm")}>
                      <span>{tr("LLM 追踪", "LLM Trace")}</span>
                      <IconArrowUpRight size={11} />
                    </a>
                  </small>
                </>
              ) : (
                <>
                  <div className="kpi-cell-head">
                    <IconSparkles size={14} />
                    <span>{tr("LLM 参考费用", "Est. LLM Cost")}</span>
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
                        {tr(
                          `命中 ${(sessionCostSummary.totals.hitRate * 100).toFixed(1)}%`,
                          `Hit ${(sessionCostSummary.totals.hitRate * 100).toFixed(1)}%`
                        )}
                      </span>
                    )}
                  </div>
                  <small className="kpi-cell-sub">
                    {tr("输入", "In")} {formatCompactTokens(sessionCostSummary.totals.inputTokens)} · {tr("输出", "Out")}{" "}
                    {formatCompactTokens(sessionCostSummary.totals.outputTokens)}
                    {" · "}
                    <a className={styles.inline} href={tabHref("usage")}>
                      <span>{tr("LLM 费用", "LLM Cost")}</span>
                      <IconArrowUpRight size={11} />
                    </a>
                  </small>
                </>
              )}
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconActivity size={14} />
                <span>{tr("窗口 Run / 未处理执行", "Window Runs / Open Executions")}</span>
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
                {tr(
                  `未处理执行 ${detail.data?.counters.openExecutions ?? "—"} · 心跳 ${live.heartbeats.length} 次`,
                  `Open executions ${detail.data?.counters.openExecutions ?? "—"} · ${live.heartbeats.length} heartbeats`
                )}
              </small>
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconGlobe size={14} />
                <span>{tr("世界模型状态", "World Model State")}</span>
              </div>
              <div className="kpi-cell-val">
                <strong className="mono">
                  {world === undefined ? "—" : `rev ${world.revision}`}
                </strong>
              </div>
              <small className="kpi-cell-sub">
                {world === undefined
                  ? tr("尚未加载", "Not loaded")
                  : tr(
                      `${world.items.length} 条目 · ${world.diagnostics?.completeness ?? "完整性未知"}`,
                      `${world.items.length} items · ${world.diagnostics?.completeness ?? "completeness unknown"}`
                    )}
              </small>
            </div>
            <div className="kpi-cell">
              <div className="kpi-cell-head">
                <IconLayers size={14} />
                <span>{tr("工作区与目标", "Workspace & Goal")}</span>
              </div>
              <div className="kpi-cell-val">
                <strong>
                  {workspace === null
                    ? tr("无活动工作区", "No active workspace")
                    : workspace.lifecycle ?? tr("活动中", "Active")}
                </strong>
              </div>
              <small className="kpi-cell-sub">
                {detail.data?.spec?.brief?.goal?.description !== undefined
                  ? detail.data.spec.brief.goal.description.slice(0, 32)
                  : workspace?.summary?.slice(0, 32) ?? tr("点击工作区查看详情", "Open Workspace for details")}
                {" · "}
                <a className={styles.inline} href={tabHref("workspace")}>
                  <span>{tr("工作区", "Workspace")}</span>
                  <IconArrowUpRight size={11} />
                </a>
              </small>
            </div>
          </section>

          {/* Widescreen Focused Flow: Top Horizontal Compact Run Switcher Strip */}
          <nav className={`panel ${styles.runStripBar}`} aria-label={tr("Run 时间线", "Run Timeline")}>
            <div className={styles.runStripTop}>
              <div className={styles.traceRow}>
                <IconActivity size={15} className={styles.accentIcon} />
                <h2>{tr("Run 时间线", "Run Timeline")}</h2>
                <Badge>{tr(`${runs.length} 条`, `${runs.length}`)}</Badge>
              </div>
              <div className="filter-pills" role="group" aria-label={tr("筛选 Run", "Filter Runs")}>
                {(
                  [
                    ["all", tr("全部", "All")],
                    ["running", tr("运行中", "Running")],
                    ["failed", tr("异常", "Error")],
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
                {runs.length === 0
                  ? tr("尚无 Run 记录。", "No Runs recorded yet.")
                  : tr("没有符合筛选条件的 Run。", "No Runs match the current filter.")}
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
                          ? tr("深度", "Deliberate")
                          : run.reasoningMode === "fast"
                            ? tr("快速", "Fast")
                            : tr("心智未知", "Unknown mind")}
                      </span>
                      {run.toolCallCount !== undefined && run.toolCallCount > 0 && (
                        <span>· {tr(`${run.toolCallCount} 工具`, `${run.toolCallCount} tools`)}</span>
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
                <summary>{tr("高级 · 下一次 Run 心智覆盖", "Advanced · Next Run Mind Override")}</summary>
                <form className={styles.compose} onSubmit={submitMode}>
                  <label className="field">
                    <span>{tr("心智覆盖", "Mind Override")}</span>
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
                      <option value="fast">{tr("快速", "Fast")}</option>
                      <option value="deliberate">{tr("深度", "Deliberate")}</option>
                    </select>
                  </label>
                  <button
                    className="button"
                    type="submit"
                    disabled={phaseValue !== "running" || modeAction.busy}
                  >
                    {tr("设置一次", "Set Once")}
                  </button>
                </form>
                <small className="muted">
                  {tr("仅影响下一次 Run，来源标为 ", "Applies to the next Run only; source marked as ")}
                  <code>manual</code>
                  {tr("。", ".")}
                </small>
                <ErrorNote error={modeAction.error} />
              </details>
            </div>
            <ErrorNote error={messaging.error} />
          </section>

          {/* Full-Width World & Execution Context Deck */}
          <section className={`panel ${styles.contextDeck}`} aria-label={tr("最新世界观测与执行", "Latest World Observations & Executions")}>
            <div className={styles.deckHead}>
              <div className={styles.traceRow}>
                {dockTab === "world" ? (
                  <IconGlobe size={15} className={styles.accentIcon} />
                ) : (
                  <IconTerminal size={15} className={styles.accentIcon} />
                )}
                <h2>
                  {dockTab === "world"
                    ? tr("最新世界观测", "Latest World Observations")
                    : tr("执行记录", "Executions")}
                </h2>
              </div>
              <div className="segmented" role="group" aria-label={tr("世界与执行面板切换", "Switch World & Execution Panel")}>
                <button
                  type="button"
                  aria-pressed={dockTab === "world"}
                  onClick={() => setDockTab("world")}
                >
                  {tr(`世界 / 自身 (${world?.items.length ?? 0})`, `World / Self (${world?.items.length ?? 0})`)}
                </button>
                <button
                  type="button"
                  aria-pressed={dockTab === "executions"}
                  onClick={() => setDockTab("executions")}
                >
                  {tr(`执行记录 (${executions.length})`, `Executions (${executions.length})`)}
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
          sessionKey={sessionKey}
          workspace={workspace}
          workspaces={workspaceRes.data?.workspaces ?? (workspace !== null ? [workspace] : [])}
          workspaceLoading={workspaceRes.loading}
          error={workspaceRes.error}
          brief={detail.data?.spec?.brief}
          driver={detail.data?.driver ?? null}
          reflexEnabled={
            (detail.data?.effectiveDriver?.reflexEnabled ??
              detail.data?.spec?.driver.reflexEnabled) !== false
          }
          counters={detail.data?.counters}
          heartbeats={live.heartbeats}
          reflexes={reflexes}
          reflexesError={reflexesRes.error}
          designJobs={reflexActivityRes.data?.designJobs ?? []}
          designJobsError={reflexActivityRes.error}
          onRefresh={() => {
            detail.reload();
            workspaceRes.reload();
            reflexesRes.reload();
            reflexActivityRes.reload();
          }}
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
          driverPacing={stehDriverPacing}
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
              title={tr("Skill 异常统计属于开发者模式", "Skill Metrics require Developer Mode")}
              description={tr(
                "开启开发者模式后，可查看 Skill 调用失败率统计并在 Session 设置中配置采集开关。",
                "Enable Developer Mode to inspect skill failure rate statistics and configure collection in Session Settings."
              )}
              action={
                <div className="toolbar">
                  {setDeveloperMode !== undefined && (
                    <button
                      type="button"
                      className="button primary sm"
                      onClick={() => setDeveloperMode(true)}
                    >
                      {tr("开启开发者模式", "Enable Developer Mode")}
                    </button>
                  )}
                  <a className="button sm" href="#/settings">
                    {tr("前往设置", "Go to Settings")}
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
            driverPacing={stehDriverPacing}
          />
        ) : (
          <section className="panel">
            <EmptyState
              icon={<IconTerminal size={18} />}
              title={tr("LLM 完整请求追踪属于开发者模式", "Full LLM Trace requires Developer Mode")}
              description={tr(
                "如果只需查看 Token 消耗与参考费用，可直接使用「LLM 费用」页；如需查看完整提示词与模型回复，请先开启开发者模式。",
                "Use the LLM Cost tab for token usage and estimated costs; enable Developer Mode to inspect full prompts and model responses."
              )}
              action={
                <div className="toolbar">
                  <a className="button primary sm" href={tabHref("usage")}>
                    {tr("查看 LLM 费用", "View LLM Cost")}
                  </a>
                  {setDeveloperMode !== undefined && (
                    <button
                      type="button"
                      className="button sm"
                      onClick={() => setDeveloperMode(true)}
                    >
                      {tr("开启开发者模式", "Enable Developer Mode")}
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

      {/* Session Backup & Version Drawer */}
      {backupDrawerOpen && state !== undefined && (
        <SessionBackupDrawer
          session={state}
          adapters={adaptersRes.data?.items ?? []}
          onClose={() => setBackupDrawerOpen(false)}
          onChanged={() => {
            refresh();
            adaptersRes.reload();
          }}
        />
      )}

      {/* Lifecycle Confirmation Modal */}
      {confirmation !== null && (
        <Modal
          title={
            confirmation === "stop"
              ? tr(`停止 ${sessionKey}？`, `Stop ${sessionKey}?`)
              : confirmation === "delete"
                ? tr(`删除 ${sessionKey}？`, `Delete ${sessionKey}?`)
                : tr("中断当前 Run？", "Interrupt current Run?")
          }
          size="sm"
          closeLabel={tr("取消", "Cancel")}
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
                    tr("停止请求已被接受。", "Stop request accepted.")
                  );
                } else if (action === "delete") {
                  void (async () => {
                    const result = await lifecycle.run(() =>
                      api.deleteSession(sessionKey)
                    );
                    if (result?.removed) {
                      toast.push(
                        tr(`已删除 Session ${sessionKey}`, `Deleted session ${sessionKey}`),
                        "info"
                      );
                      window.location.hash = "#/sessions";
                      return;
                    }
                    refresh();
                  })();
                } else {
                  void runAction(
                    () =>
                      api.interruptSession(sessionKey, "operator_interrupt"),
                    tr("中断请求已被接受。", "Interrupt request accepted.")
                  );
                }
              }}
            >
              {confirmation === "stop"
                ? tr("确认停止", "Confirm Stop")
                : confirmation === "delete"
                  ? tr("确认删除", "Confirm Delete")
                  : tr("确认中断", "Confirm Interrupt")}
            </button>
          }
        >
          <p>
            {confirmation === "stop"
              ? tr(
                  "停止会关闭 Session 的当前运行时；已创建的 Session 记录保留。",
                  "Stopping shuts down the session's active runtime while preserving the session record."
                )
              : confirmation === "delete"
                ? tr(
                    "删除会移除 Session 状态、配置、工作区与适配器私有数据；审计与长期记忆保留。此操作不可撤销。",
                    "Deleting removes session state, configuration, workspace, and adapter-private data; audit logs and long-term memory are preserved. This cannot be undone."
                  )
                : tr(
                    "中断只作用于当前 Run；已在执行的 skill 继续按自身状态报告。",
                    "Interrupting only affects the current Run; already-running skills continue reporting their own status."
                  )}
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
          <h3>{tr("世界 / 自身", "World / Self")}</h3>
          {world !== undefined && (
            <>
              <Badge>rev {world.revision}</Badge>
              <Badge>{tr(`${world.items.length} 条目`, `${world.items.length} items`)}</Badge>
              <Badge>
                {world.diagnostics?.completeness ?? tr("完整性未知", "Completeness unknown")}
              </Badge>
            </>
          )}
        </div>
        <div className="toolbar">
          <Badge tone={lastIngestAt === undefined ? "neutral" : "positive"} dot>
            {lastIngestAt === undefined
              ? tr("本次观察未收到", "Not received this session")
              : tr(`观测 ${shortTime(lastIngestAt)}`, `Observed ${shortTime(lastIngestAt)}`)}
          </Badge>
          {rows.length > 4 && (
            <input
              type="search"
              className={styles.worldSearch}
              aria-label={tr("筛选世界对象", "Filter world objects")}
              placeholder={tr("筛选对象 / 属性 / 值…", "Filter subject / property / value…")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          )}
        </div>
      </div>

      {world === undefined ? (
        <p className="muted">{tr("世界视图尚未加载或不可用。", "World view not loaded or unavailable.")}</p>
      ) : (
        <>
          <p className="muted">{world.summary || tr("世界摘要为空。", "World summary is empty.")}</p>
          {displayed.length > 0 && (
            <ul className={styles.worldGrid} aria-label={tr("世界对象", "World objects")}>
              {displayed.map((row) => (
                <li key={row.key} className={styles.worldItem}>
                  <div className={styles.worldItemHead}>
                    <code>
                      <span className={styles.srOnly}>{tr("对象 ", "Subject ")}</span>
                      {row.subject}
                    </code>
                    <span className={styles.worldStatus}>
                      <span className={styles.srOnly}>{tr("状态 ", "Status ")}</span>
                      <Badge tone={row.status === "unknown" ? "neutral" : "info"}>
                        {row.status}
                      </Badge>
                    </span>
                  </div>
                  <div className={styles.worldKV}>
                    <span className={styles.worldProperty}>
                      <span className={styles.srOnly}>{tr("属性 ", "Property ")}</span>
                      {row.property}
                    </span>
                    <span className={styles.worldValue}>
                      <span className={styles.srOnly}>{tr("值 ", "Value ")}</span>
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
                {showAll
                  ? tr("收起列表", "Collapse list")
                  : tr(`显示全部 ${filtered.length} 条`, `Show all ${filtered.length}`)}
              </button>
            </div>
          )}
          <small className="muted">
            {tr(
              "新鲜度只按已收到的观察事件标注；断流或离线期间的变化未知。",
              "Freshness reflects received observation events only; changes during disconnects or offline periods are unknown."
            )}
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
        <h3>{tr("执行记录", "Executions")}</h3>
        <Badge>{tr(`${executions.length} 条`, `${executions.length}`)}</Badge>
      </div>
      {executions.length === 0 ? (
        <p className="muted">{tr("尚无执行记录。", "No executions recorded yet.")}</p>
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
                        {execution.status ?? tr("未知", "Unknown")}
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
                        <span>
                          {tr(
                            `查看 Run ${compactRunId(execution.runId)}`,
                            `View Run ${compactRunId(execution.runId)}`
                          )}
                        </span>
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
            {showAll
              ? tr("收起执行列表", "Collapse executions")
              : tr(`显示全部 ${executions.length} 条`, `Show all ${executions.length}`)}
          </button>
        </div>
      )}
      <small className="muted">
        {tr(
          "实时执行事件不带 Run 关联；只有持久化执行记录能附着到 Run。",
          "Live execution events do not carry Run links; only persisted execution records attach to a Run."
        )}
      </small>
    </section>
  );
}

function WorkspaceTab({
  sessionKey,
  workspace,
  workspaces,
  workspaceLoading,
  error,
  brief,
  driver,
  reflexEnabled,
  counters,
  heartbeats,
  reflexes,
  reflexesError,
  designJobs,
  designJobsError,
  onRefresh,
}: {
  readonly sessionKey: string;
  readonly workspace: WorkingContextView | null;
  readonly workspaces: readonly WorkingContextView[];
  readonly workspaceLoading: boolean;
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
  readonly reflexEnabled: boolean;
  readonly counters:
    | { readonly runsThisWindow: number; readonly openExecutions: number }
    | undefined;
  readonly heartbeats: SessionLiveModel["heartbeats"];
  readonly reflexes: readonly StandingOrderView[];
  readonly reflexesError: unknown;
  readonly designJobs: readonly ReflexDesignJobView[];
  readonly designJobsError: unknown;
  readonly onRefresh: () => void;
}) {
  const [wsFilter, setWsFilter] = useState<"current" | "suspended" | "all">(
    "current"
  );
  const [wsPage, setWsPage] = useState(1);
  const [wsPageSize, setWsPageSize] = useState(10);

  const [reflexFilter, setReflexFilter] = useState<"all" | "active" | "inactive">(
    "all"
  );
  const [reflexPage, setReflexPage] = useState(1);
  const [reflexPageSize, setReflexPageSize] = useState(10);

  const [jobFilter, setJobFilter] = useState<
    "all" | "running" | "completed" | "unfulfilled"
  >("all");
  const [jobPage, setJobPage] = useState(1);
  const [jobPageSize, setJobPageSize] = useState(10);

  useEffect(() => {
    setWsPage(1);
  }, [wsFilter, sessionKey]);

  useEffect(() => {
    setReflexPage(1);
  }, [reflexFilter, sessionKey]);

  useEffect(() => {
    setJobPage(1);
  }, [jobFilter, sessionKey]);

  const activeWorkspaceId = workspace?.workspaceId;
  const wsEntries = useMemo(
    () => classifyWorkspaceEntries(workspaces, activeWorkspaceId),
    [workspaces, activeWorkspaceId]
  );

  const visibleWorkspaces = useMemo(
    () =>
      wsEntries.filter(({ status }) => {
        if (wsFilter === "all") return true;
        if (wsFilter === "suspended") return status === "suspended";
        return status !== "closed" && status !== "unknown";
      }),
    [wsEntries, wsFilter]
  );

  const safeWsPage = Math.min(
    wsPage,
    Math.max(1, Math.ceil(visibleWorkspaces.length / wsPageSize))
  );
  const pagedWorkspaces = visibleWorkspaces.slice(
    (safeWsPage - 1) * wsPageSize,
    safeWsPage * wsPageSize
  );

  const now = Date.now();
  const isOrderActive = (order: StandingOrderView): boolean =>
    order.triggerCount < order.maxTriggers && order.expiresAt > now;

  const activeReflexCount = reflexes.filter(isOrderActive).length;
  const filteredReflexes =
    reflexFilter === "active"
      ? reflexes.filter(isOrderActive)
      : reflexFilter === "inactive"
        ? reflexes.filter((order) => !isOrderActive(order))
        : reflexes;

  const safeReflexPage = Math.min(
    reflexPage,
    Math.max(1, Math.ceil(filteredReflexes.length / reflexPageSize))
  );
  const pagedReflexes = filteredReflexes.slice(
    (safeReflexPage - 1) * reflexPageSize,
    safeReflexPage * reflexPageSize
  );

  const filteredDesignJobs = useMemo(() => {
    if (jobFilter === "running") {
      return designJobs.filter((job) => job.status === "running");
    }
    if (jobFilter === "completed") {
      return designJobs.filter((job) => job.status === "completed");
    }
    if (jobFilter === "unfulfilled") {
      return designJobs.filter(
        (job) =>
          job.status === "cannot_fulfill" ||
          job.status === "failed" ||
          job.status === "cancelled"
      );
    }
    return designJobs;
  }, [designJobs, jobFilter]);

  const safeJobPage = Math.min(
    jobPage,
    Math.max(1, Math.ceil(filteredDesignJobs.length / jobPageSize))
  );
  const pagedDesignJobs = filteredDesignJobs.slice(
    (safeJobPage - 1) * jobPageSize,
    safeJobPage * jobPageSize
  );

  return (
    <div className="stack view-enter">
      {/* 1. Agent Workspace (Top) */}
      <section
        className="panel stack"
        aria-label={tr("Agent 工作区", "Agent Workspace")}
      >
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>{tr("Agent 工作区", "Agent Workspace")}</h2>
            <Badge>{tr("只读", "Read-only")}</Badge>
            {workspaces.length > 0 && (
              <>
                <Badge>
                  {tr("长期项目", "Projects")}{" "}
                  {workspaces.filter((w) => w.horizon === "project").length}
                </Badge>
                <Badge tone="positive">
                  {tr("进行中", "Active")}{" "}
                  {
                    wsEntries.filter(
                      ({ status }) => status === "current" || status === "open"
                    ).length
                  }
                </Badge>
                <Badge tone="warning">
                  {tr("已挂起", "Suspended")}{" "}
                  {
                    wsEntries.filter(({ status }) => status === "suspended")
                      .length
                  }
                </Badge>
              </>
            )}
          </div>
          <div className="toolbar">
            {workspaces.length > 0 && (
              <div
                className="filter-pills"
                role="group"
                aria-label={tr("按状态筛选工作区", "Filter workspaces by status")}
              >
                {(
                  [
                    ["current", tr("活跃与挂起", "Active & Suspended")],
                    ["suspended", tr("已挂起", "Suspended")],
                    ["all", tr("全部", "All")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={wsFilter === key}
                    onClick={() => setWsFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <button className="button sm" type="button" onClick={onRefresh}>
              <IconRefresh size={13} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>

        <ErrorNote error={error} />

        {brief?.goal !== undefined && (
          <p className="note">
            {tr("初始目标建议（来源 ", "Initial goal suggestion (source ")}
            <code>operator_suggested</code>
            {tr("）：", "): ")}
            {brief.goal.description}
          </p>
        )}
        {brief?.note !== undefined && (
          <p className="muted">
            {tr("操作员备注：", "Operator note: ")}
            {brief.note}
          </p>
        )}

        {workspaceLoading && workspaces.length === 0 ? (
          <p className="muted" role="status">
            {tr("正在读取工作区记录…", "Loading workspace records…")}
          </p>
        ) : workspaces.length === 0 ? (
          <EmptyState
            icon={<IconLayers size={18} />}
            title={tr("没有活动的 Agent 工作区", "No active Agent Workspace")}
            description={tr(
              "Agent 创建或更新工作区后，其目标、阶段清单、发现、约束与冲突将在此只读展示。",
              "Once the Agent creates or updates a workspace, its goals, checklists, findings, constraints, and conflicts appear here read-only."
            )}
          />
        ) : visibleWorkspaces.length === 0 ? (
          <p className="muted">
            {tr("当前筛选条件下没有工作区。", "No workspaces match this filter.")}
          </p>
        ) : (
          <>
            <div className="stack">
              {pagedWorkspaces.map(({ workspace: item, status }) => (
                <WorkspaceCard
                  key={item.workspaceId}
                  workspace={item}
                  status={status}
                />
              ))}
            </div>
            <PaginationBar
              total={visibleWorkspaces.length}
              page={safeWsPage}
              pageSize={wsPageSize}
              onPageChange={setWsPage}
              onPageSizeChange={setWsPageSize}
              unit={tr("个工作区", "workspaces")}
            />
          </>
        )}
      </section>

      {/* 2. Compact Driver Runtime Strip */}
      <section
        className="panel stack-sm"
        aria-label={tr("Driver 运行状态", "Driver Runtime")}
      >
        <div className={styles.sectionHead}>
          <h2>{tr("Driver 运行状态", "Driver Runtime")}</h2>
          <Badge
            dot
            tone={
              driver?.limited
                ? "warning"
                : driver?.active
                  ? "positive"
                  : "neutral"
            }
          >
            {driver?.limited
              ? tr("限速中", "Rate-limited")
              : driver?.active
                ? tr("运行中", "Running")
                : tr("空闲", "Idle")}
          </Badge>
        </div>
        {driver?.lastError !== null && driver?.lastError !== undefined && (
          <p className="note" role="alert">
            {tr("Driver 最近错误：", "Latest Driver error: ")}
            {driver.lastError}
          </p>
        )}
        <div className={styles.driverStripGrid}>
          <div className={styles.driverStripTile}>
            <span>{tr("本次观察心跳", "Observed Heartbeats")}</span>
            <strong>{tr(`${heartbeats.length} 次`, `${heartbeats.length}`)}</strong>
          </div>
          <div className={styles.driverStripTile}>
            <span>{tr("最近心跳", "Last Heartbeat")}</span>
            <strong className="mono">{shortTime(heartbeats.at(-1)?.at)}</strong>
          </div>
          <div className={styles.driverStripTile}>
            <span>{tr("窗口内 Run 数", "Window Runs")}</span>
            <strong className="mono">{counters?.runsThisWindow ?? "—"}</strong>
          </div>
          <div className={styles.driverStripTile}>
            <span>{tr("未处理执行", "Open Executions")}</span>
            <strong className="mono">{counters?.openExecutions ?? "—"}</strong>
          </div>
          <div className={styles.driverStripTile}>
            <span>{tr("待处理唤醒", "Pending Wakeups")}</span>
            <strong className="mono">{driver?.pendingMissedWakeups ?? "—"}</strong>
          </div>
          <div className={styles.driverStripTile}>
            <span>{tr("限速状态", "Rate Limited")}</span>
            <strong>{driver?.limited === true ? tr("是", "Yes") : tr("否", "No")}</strong>
          </div>
        </div>
        <small className="muted">
          {tr(
            "心跳计数仅统计本次观察实际收到的事件；断流缺口不补造。",
            "Heartbeat count reflects events actually received in this observation; stream gaps are not backfilled."
          )}
        </small>
      </section>

      {/* 3. Standing Orders (Reflex) — Moved Below Workspace */}
      <section
        className="panel stack"
        aria-label={tr("常备响应（Reflex）", "Standing Orders (Reflex)")}
      >
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <IconZap size={15} className={styles.accentIcon} />
            <h2>{tr("常备响应（Reflex）", "Standing Orders (Reflex)")}</h2>
            <Badge tone={reflexEnabled ? "info" : "neutral"} dot>
              {reflexEnabled
                ? tr("常备响应已启用", "Reflex Enabled")
                : tr("常备响应已关闭", "Reflex Disabled")}
            </Badge>
            <Badge tone={activeReflexCount > 0 ? "positive" : "neutral"}>
              {tr(
                `${activeReflexCount} 生效中 / 共 ${reflexes.length} 条`,
                `${activeReflexCount} active / ${reflexes.length} total`
              )}
            </Badge>
          </div>
          <div className="toolbar">
            {reflexes.length > 0 && (
              <div
                className="filter-pills"
                role="group"
                aria-label={tr("筛选常备响应", "Filter standing orders")}
              >
                {(
                  [
                    ["all", tr("全部", "All")],
                    ["active", tr("生效中", "Active")],
                    ["inactive", tr("已耗尽或过期", "Exhausted / Expired")],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="filter-pill"
                    aria-pressed={reflexFilter === key}
                    onClick={() => setReflexFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            <button className="button sm" type="button" onClick={onRefresh}>
              <IconRefresh size={13} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>

        <ErrorNote error={reflexesError} />

        {reflexes.length === 0 ? (
          <EmptyState
            icon={<IconZap size={18} />}
            title={tr("当前无已登记的常备响应", "No standing orders registered")}
            description={tr(
              "当 Agent 通过 reflex__design 编译登记反应策略后，会在匹配的游戏事件到达时由运行时按有界 IR 步骤自动执行，并在此展示完整触发条件与动作说明。",
              "Once the Agent compiles and mounts a standing reaction via reflex__design, the runtime executes its bounded IR steps on matching game events and displays the conditions and steps here."
            )}
          />
        ) : filteredReflexes.length === 0 ? (
          <p className="muted">
            {tr(
              "当前筛选条件下没有常备响应记录。",
              "No standing orders match the current filter."
            )}
          </p>
        ) : (
          <>
            <div className={styles.authorJobList}>
              {pagedReflexes.map((order) => {
                const active = isOrderActive(order);
                const exhausted = order.triggerCount >= order.maxTriggers;
                const irSteps = describeStandingOrderAction(order);
                const conditions = order.conditions ?? [];

                return (
                  <article
                    key={order.id}
                    className={styles.reflexCard}
                    data-state={active ? "active" : "inactive"}
                  >
                    <header className={styles.authorJobHead}>
                      <div className={styles.authorJobTitle}>
                        <Badge
                          tone={
                            active
                              ? "positive"
                              : exhausted
                                ? "neutral"
                                : "warning"
                          }
                          dot={active}
                        >
                          {active
                            ? tr("生效中", "Active")
                            : exhausted
                              ? tr("触发次数已用尽", "Budget Exhausted")
                              : tr("已过期", "Expired")}
                        </Badge>
                        {order.interruptActive === true && (
                          <Badge tone="warning">
                            {tr("可打断当前动作", "Interrupts Active Action")}
                          </Badge>
                        )}
                        {order.interruptActive === false && (
                          <Badge tone="neutral">
                            {tr("不打断当前动作", "Non-Interrupting")}
                          </Badge>
                        )}
                        <strong>
                          {order.note !== undefined && order.note.length > 0
                            ? order.note
                            : tr(
                                `响应事件 ${order.eventType}`,
                                `React to ${order.eventType}`
                              )}
                        </strong>
                      </div>
                      <div className={styles.authorJobMeta}>
                        <code>{order.id}</code>
                        <Badge tone="info">
                          {tr(
                            `触发 ${order.triggerCount}/${order.maxTriggers}`,
                            `Triggered ${order.triggerCount}/${order.maxTriggers}`
                          )}
                        </Badge>
                      </div>
                    </header>

                    {/* Trigger Conditions in Plain Language */}
                    <div className={styles.reflexBlock}>
                      <span className={styles.reflexBlockTitle}>
                        {tr("触发时机与过滤条件", "Trigger Event & Filter Conditions")}
                      </span>
                      <div className={styles.traceRow}>
                        <span>
                          {tr("当收到事件 ", "When event ")}
                          <code>{order.eventType}</code>
                          {conditions.length > 0
                            ? tr(" 且同时满足：", " arrives and all hold:")
                            : tr(
                                " 时立即触发（无额外过滤条件）",
                                " arrives (no extra filter conditions)"
                              )}
                        </span>
                      </div>
                      {conditions.length > 0 && (
                        <ul className={styles.reflexConditionList}>
                          {conditions.map((cond, idx) => (
                            <li
                              key={`${cond.field}-${cond.op}-${idx}`}
                              className={styles.reflexConditionPill}
                            >
                              {describeReflexCondition(cond)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    {/* Human-Readable IR Execution Steps */}
                    <div className={styles.reflexBlock}>
                      <span className={styles.reflexBlockTitle}>
                        {tr(
                          "触发后自动执行的动作流程（IR 人话解析）",
                          "Automatic Action Sequence (Human-Readable IR)"
                        )}
                      </span>
                      <ol className={styles.reflexIrSteps}>
                        {irSteps.map((step) => (
                          <li
                            key={step.key}
                            className={styles.reflexIrStep}
                            style={
                              step.depth > 0
                                ? { marginInlineStart: `${step.depth * 18}px` }
                                : undefined
                            }
                          >
                            <div className={styles.reflexIrStepHead}>
                              <Badge tone="info">{step.badge}</Badge>
                              <span>{step.text}</span>
                            </div>
                            {step.params !== undefined &&
                              step.params.length > 0 && (
                                <div className={styles.reflexParamList}>
                                  {step.params.map((param) => (
                                    <span
                                      key={param.name}
                                      className={styles.reflexParamChip}
                                    >
                                      <code>{param.name}</code>
                                      <span>=</span>
                                      <span>{param.value}</span>
                                    </span>
                                  ))}
                                </div>
                              )}
                          </li>
                        ))}
                      </ol>
                    </div>

                    {/* Runtime Counters & Timestamps */}
                    <div className={styles.authorJobSkills}>
                      <Badge tone="neutral">
                        {tr(
                          `冷却 ${order.cooldownSeconds} 秒`,
                          `Cooldown ${order.cooldownSeconds}s`
                        )}
                      </Badge>
                      {order.preemptedCount !== undefined && (
                        <Badge tone="neutral">
                          {tr(
                            `抢占打断 ${order.preemptedCount} 次`,
                            `Preempted ${order.preemptedCount}`
                          )}
                        </Badge>
                      )}
                      {order.rejectedCount !== undefined && (
                        <Badge tone="neutral">
                          {tr(
                            `条件/冷却跳过 ${order.rejectedCount} 次`,
                            `Skipped/Rejected ${order.rejectedCount}`
                          )}
                        </Badge>
                      )}
                      {order.summarySkills !== undefined &&
                        order.summarySkills.map((skill) => (
                          <Badge key={skill} tone="neutral">
                            <code>{skill}</code>
                          </Badge>
                        ))}
                      <span className="mono muted">
                        {order.lastTriggeredAt !== undefined
                          ? tr(
                              `最近触发 ${formatTime(order.lastTriggeredAt)}`,
                              `Last triggered ${formatTime(order.lastTriggeredAt)}`
                            )
                          : tr("尚未触发", "Not triggered yet")}
                      </span>
                      <span className="mono muted">
                        {tr(
                          `有效至 ${formatTime(order.expiresAt)}`,
                          `Expires ${formatTime(order.expiresAt)}`
                        )}
                      </span>
                    </div>

                    {(order.program !== undefined ||
                      order.inputs !== undefined) && (
                      <details className={styles.authorJobDetails}>
                        <summary>
                          {tr(
                            "查看原始 IR 指令结构（JSON）",
                            "View raw IR program (JSON)"
                          )}
                        </summary>
                        <div className={styles.authorJobRawGrid}>
                          <div className={styles.authorJobRawBlock}>
                            <pre className="mono">
                              {JSON.stringify(
                                order.program ?? {
                                  skill: order.skill,
                                  inputs: order.inputs,
                                },
                                null,
                                2
                              )}
                            </pre>
                          </div>
                        </div>
                      </details>
                    )}
                  </article>
                );
              })}
            </div>
            <PaginationBar
              total={filteredReflexes.length}
              page={safeReflexPage}
              pageSize={reflexPageSize}
              onPageChange={setReflexPage}
              onPageSizeChange={setReflexPageSize}
              unit={tr("条常备响应", "standing orders")}
            />
          </>
        )}
        <small className="muted">
          {tr(
            "常备响应由 Agent 自主委托 reflex__design 编译登记，事件到达时由运行时按已验证的有界 IR 代为执行；默认开启。",
            "Standing orders are registered by the Agent via reflex__design and executed by the runtime using validated bounded IR; enabled by default."
          )}
        </small>
      </section>

      {/* 4. Async Reflex Compiler Subagent Jobs (reflex__design) */}
      <section
        className="panel stack"
        aria-label={tr("后台反射编译任务", "Background Reflex Compiler Jobs")}
      >
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>
              {tr(
                "后台反射编译任务（reflex__design）",
                "Background Reflex Compiler Jobs (reflex__design)"
              )}
            </h2>
            <Badge
              tone={
                designJobs.some((job) => job.status === "running")
                  ? "info"
                  : "neutral"
              }
            >
              {tr(
                `${designJobs.filter((j) => j.status === "running").length} 编译中 / 共 ${designJobs.length} 条`,
                `${designJobs.filter((j) => j.status === "running").length} compiling / ${designJobs.length} total`
              )}
            </Badge>
          </div>
          <div className="toolbar">
            {designJobs.length > 0 && (
              <div
                className="filter-pills"
                role="group"
                aria-label={tr("筛选反射编译任务", "Filter reflex compiler jobs")}
              >
                {(
                  [
                    ["all", tr("全部", "All")],
                    ["running", tr("进行中", "In Progress")],
                    ["completed", tr("已编译挂载", "Mounted")],
                    ["unfulfilled", tr("未满足或失败", "Unfulfilled / Failed")],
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
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>

        <ErrorNote error={designJobsError} />

        {designJobs.length === 0 ? (
          <EmptyState
            icon={<IconWrench size={18} />}
            title={tr(
              "尚无后台反射编译记录",
              "No background reflex compiler jobs yet"
            )}
            description={tr(
              "当 Agent 调用 reflex__design 描述反应需求时，独立编译子 Agent 会在后台核对当前状态、能力与事件契约，编译生成有界 IR 常备响应并记录在此。",
              "When the Agent delegates a reaction requirement to reflex__design, the isolated compiler subagent checks state, capabilities, and event schemas, compiles bounded IR standing orders, and records the job here."
            )}
          />
        ) : filteredDesignJobs.length === 0 ? (
          <p className="muted">
            {tr(
              "当前筛选条件下没有反射编译任务。",
              "No reflex compiler jobs match the current filter."
            )}
          </p>
        ) : (
          <>
            <div className={styles.authorJobList}>
              {pagedDesignJobs.map((job) => {
                const summary = summarizeReflexDesignJob(job);
                const durationMs =
                  job.completedAt !== undefined &&
                  job.completedAt >= job.createdAt
                    ? job.completedAt - job.createdAt
                    : job.updatedAt >= job.createdAt
                      ? job.updatedAt - job.createdAt
                      : undefined;
                const dataStatus =
                  job.status === "completed"
                    ? "completed"
                    : job.status === "running"
                      ? "running"
                      : job.status === "cannot_fulfill"
                        ? "warning"
                        : "failed";

                return (
                  <article
                    key={job.jobId}
                    className={styles.authorJobCard}
                    data-status={dataStatus}
                  >
                    <header className={styles.authorJobHead}>
                      <div className={styles.authorJobTitle}>
                        <Badge
                          tone={summary.statusTone}
                          dot={job.status === "running"}
                          live={job.status === "running"}
                        >
                          {summary.statusLabel}
                        </Badge>
                        <strong>{summary.headline}</strong>
                      </div>
                      <div className={styles.authorJobMeta}>
                        <span className="mono">{shortTime(job.updatedAt)}</span>
                        {durationMs !== undefined && durationMs > 0 && (
                          <span className="mono">
                            {tr(
                              `耗时 ${formatDuration(durationMs)}`,
                              `Duration ${formatDuration(durationMs)}`
                            )}
                          </span>
                        )}
                        <span className="mono">
                          {tr(
                            `编译尝试 ${job.attempts} 次`,
                            `${job.attempts} attempt(s)`
                          )}
                        </span>
                        <code className="muted">{job.jobId}</code>
                      </div>
                    </header>

                    <div className={styles.reflexBlock}>
                      <span className={styles.reflexBlockTitle}>
                        {tr("Agent 原始反应诉求（Intent）", "Agent Reaction Intent")}
                      </span>
                      <p className={styles.authorJobSummary}>{job.intent}</p>
                    </div>

                    <p className={styles.authorJobSummary}>
                      {summary.plainSummary}
                    </p>

                    {job.missingFacts !== undefined &&
                      job.missingFacts.length > 0 && (
                        <ul className={styles.reflexConditionList}>
                          {job.missingFacts.map((fact, idx) => (
                            <li key={idx} className={styles.reflexConditionPill}>
                              {tr(`缺少条件：${fact}`, `Missing: ${fact}`)}
                            </li>
                          ))}
                        </ul>
                      )}

                    <div className={styles.authorJobSkills}>
                      {job.mountedOrderIds?.map((id) => (
                        <Badge key={`m-${id}`} tone="positive">
                          {tr("新挂载 ", "Mounted ")}
                          <code>{id}</code>
                        </Badge>
                      ))}
                      {job.reusedOrderIds?.map((id) => (
                        <Badge key={`r-${id}`} tone="info">
                          {tr("复用 ", "Reused ")}
                          <code>{id}</code>
                        </Badge>
                      ))}
                      {job.replacedOrderIds?.map((id) => (
                        <Badge key={`x-${id}`} tone="neutral">
                          {tr("已替换 ", "Replaced ")}
                          <code>{id}</code>
                        </Badge>
                      ))}
                    </div>
                  </article>
                );
              })}
            </div>
            <PaginationBar
              total={filteredDesignJobs.length}
              page={safeJobPage}
              pageSize={jobPageSize}
              onPageChange={setJobPage}
              onPageSizeChange={setJobPageSize}
              unit={tr("条编译任务", "compiler jobs")}
            />
          </>
        )}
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

function authorModeMeta(
  mode: string
): { readonly label: string; readonly verb: string } | undefined {
  switch (mode) {
    case "derive":
      return {
        label: tr("新学技能", "New Skill"),
        verb: tr("编写并封装一项新技能", "author and package a new skill"),
      };
    case "revise":
      return {
        label: tr("优化修复", "Revise & Fix"),
        verb: tr("针对已有技能进行问题修复与改进", "fix and improve an existing skill"),
      };
    case "merge":
      return {
        label: tr("合并整理", "Merge"),
        verb: tr("将多个相近技能合并精简", "merge similar skills"),
      };
    case "retire":
      return {
        label: tr("淘汰停用", "Retire"),
        verb: tr("评估并停用不再适用的技能", "evaluate and retire an obsolete skill"),
      };
    default:
      return undefined;
  }
}

function authorStatusLabel(status: string): string {
  switch (status) {
    case "completed":
      return tr("已完成", "Completed");
    case "running":
      return tr("后台编写中", "Authoring");
    case "queued":
      return tr("排队等待", "Queued");
    case "failed":
      return tr("执行失败", "Failed");
    case "cancelled":
      return tr("已取消", "Cancelled");
    case "timed_out":
      return tr("已超时", "Timed Out");
    default:
      return status;
  }
}

function authorStageLabel(stage: string): string {
  switch (stage) {
    case "queued":
      return tr("等待启动", "Queued");
    case "starting":
      return tr("正在启动", "Starting");
    case "researching":
      return tr("调研与分析", "Researching");
    case "authoring":
      return tr("编写技能代码", "Authoring code");
    case "validating":
      return tr("自动校验测试", "Validating");
    case "registering":
      return tr("写入技能库", "Registering");
    case "completed":
      return tr("流程结束", "Completed");
    case "failed":
      return tr("中途受阻", "Blocked");
    default:
      return stage;
  }
}

function validationLabel(
  status: string
): { readonly label: string; readonly tone: "positive" | "critical" | "warning" | "neutral" } | undefined {
  switch (status) {
    case "passed":
      return { label: tr("校验通过", "Validation passed"), tone: "positive" };
    case "failed":
      return { label: tr("校验未通过", "Validation failed"), tone: "critical" };
    case "pending":
      return { label: tr("待校验", "Pending validation"), tone: "warning" };
    case "skipped":
      return { label: tr("未执行校验", "Validation skipped"), tone: "neutral" };
    default:
      return undefined;
  }
}

function triggerEventLabel(event: string): string {
  switch (event) {
    case "ludens.learning.opportunity":
      return tr("检测到可学习机会", "Learning opportunity detected");
    case "ludens.skill.recurring_failure":
      return tr("技能反复失败触发改进", "Recurring skill failure triggered revision");
    case "ludens.skill.author.completed":
      return tr("后台技能编写完成", "Background skill authoring completed");
    case "ludens.skill.author.failed":
      return tr("后台技能编写失败", "Background skill authoring failed");
    default:
      return event;
  }
}

function manageOpLabel(op: string): string {
  switch (op) {
    case "register":
      return tr("注册技能", "Register skill");
    case "deprecate":
      return tr("标记弃用", "Deprecate");
    case "disable":
      return tr("禁用技能", "Disable skill");
    case "enable":
      return tr("重新启用", "Re-enable");
    case "promote":
      return tr("转正发布", "Promote");
    case "revoke":
      return tr("撤销候选", "Revoke candidate");
    case "inspect":
      return tr("查看详情", "Inspect");
    case "list":
      return tr("查询目录", "List catalog");
    case "author":
      return tr("委托后台编写", "Delegate authoring");
    default:
      return op;
  }
}

function friendlySkillName(raw: string): string {
  const cleaned = raw.replace(/^[^./]+\./u, "").replace(/@.+$/u, "");
  return cleaned.length > 0 ? cleaned : raw;
}

function summarizeAuthorJobInChinese(job: SkillAuthorJobView): {
  readonly headline: string;
  readonly plainSummary: string;
} {
  const modeMeta = authorModeMeta(job.mode) ?? {
    label: job.mode,
    verb: tr("处理技能任务", "process a skill job"),
  };
  const targetName =
    job.candidateRef !== undefined
      ? `${job.candidateRef.skillId} (v${job.candidateRef.version})`
      : job.desiredSkillId !== undefined && job.desiredSkillId.length > 0
        ? job.desiredSkillId
        : job.targetSkills.length > 0
          ? job.targetSkills.map(friendlySkillName).join(" / ")
          : tr("未命名技能", "Unnamed skill");

  const headline = `${modeMeta.label} · ${targetName}`;

  const parts: string[] = [];
  if (job.targetSkills.length > 0) {
    const names = job.targetSkills
      .slice(0, 3)
      .map((s) => tr(`「${friendlySkillName(s)}」`, `"${friendlySkillName(s)}"`))
      .join(tr("、", ", "));
    parts.push(
      tr(
        `Agent 在后台尝试针对 ${names} ${modeMeta.verb}`,
        `Agent attempted in the background to ${modeMeta.verb} for ${names}`
      )
    );
  } else if (job.desiredSkillId) {
    parts.push(
      tr(
        `Agent 在后台尝试${modeMeta.verb}「${job.desiredSkillId}」`,
        `Agent attempted in the background to ${modeMeta.verb} "${job.desiredSkillId}"`
      )
    );
  } else {
    parts.push(
      tr(
        `Agent 在后台尝试${modeMeta.verb}`,
        `Agent attempted in the background to ${modeMeta.verb}`
      )
    );
  }

  if (job.status === "completed") {
    if (job.candidateRef !== undefined) {
      parts.push(
        tr(
          `已产出候选版本 ${job.candidateRef.skillId}@${job.candidateRef.version}`,
          `produced candidate ${job.candidateRef.skillId}@${job.candidateRef.version}`
        )
      );
    } else {
      parts.push(tr("任务已完成", "job completed"));
    }
    if (job.validationStatus === "passed") {
      parts.push(tr("并通过自动校验，可进入试用或调用", "passed automated validation and is ready for trial or use"));
    } else if (job.validationStatus === "failed") {
      parts.push(tr("但自动校验未通过，尚未生效", "failed automated validation and is not active"));
    }
  } else if (job.status === "running" || job.status === "queued") {
    const stageText = authorStageLabel(job.stage);
    parts.push(
      tr(
        `目前处于「${stageText}」阶段，不阻塞主游戏进程`,
        `currently in "${stageText}" stage without blocking main gameplay`
      )
    );
  } else if (job.status === "failed" || job.status === "timed_out") {
    parts.push(
      job.errorCode !== undefined
        ? tr(
            `未能成功完成（原因代码：${job.errorCode}）`,
            `did not complete (code: ${job.errorCode})`
          )
        : tr("执行过程中遇到问题未能完成", "encountered an issue and did not complete")
    );
  } else if (job.status === "cancelled") {
    parts.push(tr("任务已被取消", "job was cancelled"));
  }

  // Extract a concise topic hint from intent if it contains Chinese characters or recognizable keywords.
  const hasChineseIntent = /[\u4e00-\u9fff]/u.test(job.intent);
  const intentHint = hasChineseIntent
    ? job.intent.replace(/\s+/gu, " ").trim().slice(0, 80)
    : undefined;

  const plainSummary =
    intentHint !== undefined
      ? tr(
          `${parts.join("，")}。任务诉求：${intentHint}${job.intent.length > 80 ? "…" : ""}`,
          `${parts.join("; ")}. Intent: ${intentHint}${job.intent.length > 80 ? "…" : ""}`
        )
      : tr(`${parts.join("，")}。`, `${parts.join("; ")}.`);

  return { headline, plainSummary };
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
      <section className="panel stack" aria-label={tr("后台技能学习与编写任务", "Background Skill Authoring Jobs")}>
        <div className={styles.sectionHead}>
          <div className={styles.traceRow}>
            <h2>{tr("后台技能学习与编写任务（skill__author）", "Background Skill Authoring Jobs (skill__author)")}</h2>
            <Badge tone={authorJobs.some((j) => j.status === "running") ? "info" : "neutral"}>
              {tr(
                `${authorJobs.filter((j) => j.status === "running").length} 运行中 / 共 ${authorJobs.length} 条`,
                `${authorJobs.filter((j) => j.status === "running").length} running / ${authorJobs.length} total`
              )}
            </Badge>
          </div>
          <div className="toolbar">
            {authorJobs.length > 0 && (
              <div className="filter-pills" role="group" aria-label={tr("筛选技能编写任务", "Filter skill authoring jobs")}>
                {(
                  [
                    ["all", tr("全部", "All")],
                    ["running", tr("进行中", "In Progress")],
                    ["completed", tr("已完成", "Completed")],
                    ["failed", tr("未成功", "Failed")],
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
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </div>
        </div>
        <ErrorNote error={activityError} />
        {authorJobs.length === 0 ? (
          <EmptyState
            icon={<IconWrench size={18} />}
            title={tr("尚无后台技能编写任务", "No background skill authoring jobs yet")}
            description={tr(
              "当 Agent 在游戏中发现可以沉淀为新技能的流程，或需要修复反复出错的旧技能时，会在后台异步编写并自动验证，不会打断当前游戏操作。",
              "When the Agent identifies a reusable workflow or needs to fix a repeatedly failing skill, it authors and validates the skill asynchronously without interrupting gameplay."
            )}
          />
        ) : filteredAuthorJobs.length === 0 ? (
          <EmptyState
            title={tr("当前筛选条件下没有技能任务", "No skill jobs match the current filter")}
            description={tr(
              "可切换到「全部」查看该 Session 的所有后台技能学习记录。",
              "Switch to All to view all background skill authoring records for this session."
            )}
          />
        ) : (
          <>
            <div className={styles.authorJobList}>
              {pagedAuthorJobs.map((job) => {
              const { headline, plainSummary } = summarizeAuthorJobInChinese(job);
              const modeMeta = authorModeMeta(job.mode);
              const validation =
                job.validationStatus === undefined
                  ? undefined
                  : validationLabel(job.validationStatus);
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
                        {authorStatusLabel(job.status)}
                      </Badge>
                      <Badge tone="info">{modeMeta?.label ?? job.mode}</Badge>
                      <strong>{headline}</strong>
                    </div>
                    <div className={styles.authorJobMeta}>
                      <span className="mono">{shortTime(job.updatedAt)}</span>
                      {durationMs !== undefined && durationMs > 0 && (
                        <span className="mono">
                          {tr(`耗时 ${formatDuration(durationMs)}`, `Duration ${formatDuration(durationMs)}`)}
                        </span>
                      )}
                      <span className="mono">
                        {tr(
                          `思考 ${job.modelCalls} 次 · 工具 ${job.toolCalls} 次`,
                          `${job.modelCalls} model calls · ${job.toolCalls} tool calls`
                        )}
                      </span>
                    </div>
                  </header>

                  <p className={styles.authorJobSummary}>{plainSummary}</p>

                  <div className={styles.authorJobSkills}>
                    <Badge tone="neutral">
                      {tr("阶段：", "Stage: ")}{authorStageLabel(job.stage)}
                    </Badge>
                    {validation !== undefined && (
                      <Badge tone={validation.tone}>{validation.label}</Badge>
                    )}
                    {job.candidateRef !== undefined && (
                      <Badge tone="positive">
                        {tr("产出：", "Output: ")}<code>{job.candidateRef.skillId}@{job.candidateRef.version}</code>
                      </Badge>
                    )}
                    {job.targetSkills.map((skill) => (
                      <Badge key={skill} tone="neutral">
                        {tr("涉及 ", "Target ")}<code>{friendlySkillName(skill)}</code>
                      </Badge>
                    ))}
                  </div>

                  {job.errorMessage !== undefined && (
                    <p className="note" role="status">
                      {tr(`失败说明（${job.errorCode ?? "error"}）：`, `Failure (${job.errorCode ?? "error"}): `)}
                      {job.errorMessage}
                    </p>
                  )}

                  <details className={styles.authorJobDetails}>
                    <summary>{tr("查看原始任务说明与技术详情", "View raw intent & technical details")}</summary>
                    <div className={styles.authorJobRawGrid}>
                      <div className={styles.authorJobRawBlock}>
                        <strong>{tr("原始意图（Intent）", "Original Intent")}</strong>
                        <p>{job.intent}</p>
                      </div>
                      {job.summary !== undefined && job.summary.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>{tr("编写结果摘要（Summary）", "Authoring Summary")}</strong>
                          <p>{job.summary}</p>
                        </div>
                      )}
                      {job.inputHint !== undefined && job.inputHint.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>{tr("调用参数提示", "Input Hint")}</strong>
                          <pre className="mono">{job.inputHint}</pre>
                        </div>
                      )}
                      {job.trialSuggestion !== undefined && job.trialSuggestion.length > 0 && (
                        <div className={styles.authorJobRawBlock}>
                          <strong>{tr("试用建议", "Trial Suggestion")}</strong>
                          <p>{job.trialSuggestion}</p>
                        </div>
                      )}
                      <div className={styles.authorJobMeta}>
                        <span className="mono">{tr("任务 ID：", "Job ID: ")}{job.jobId}</span>
                        {job.sourceRunId !== undefined && (
                          <a
                            href={`#/sessions/${encodeURIComponent(sessionKey)}?tab=overview&run=${encodeURIComponent(job.sourceRunId)}`}
                            className="mono"
                          >
                            {tr(
                              `来源 Run ${compactRunId(job.sourceRunId)}`,
                              `Source Run ${compactRunId(job.sourceRunId)}`
                            )}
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
              unit={tr("条任务", "jobs")}
            />
          </>
        )}
      </section>

      {/* Persisted Skill Management Calls & Learning Triggers */}
      <section className="panel stack">
        <div className={styles.sectionHead}>
          <h2>{tr("技能管理调用与学习触发记录", "Skill Management & Learning Triggers")}</h2>
          <div className="toolbar">
            <Badge>{tr(`${manageCalls.length} 次管理调用`, `${manageCalls.length} manage calls`)}</Badge>
            <Badge>{tr(`${learningTriggers.length} 次学习触发`, `${learningTriggers.length} triggers`)}</Badge>
            {liveManageEvents.length > 0 && (
              <Badge tone="info">{tr(`${liveManageEvents.length} 实时变更`, `${liveManageEvents.length} live changes`)}</Badge>
            )}
          </div>
        </div>
        {manageCalls.length === 0 && learningTriggers.length === 0 && liveManageEvents.length === 0 ? (
          <EmptyState
            title={tr("暂无技能管理或学习触发记录", "No skill management or learning trigger records")}
            description={tr(
              "当 Agent 主动管理技能目录，或系统在反复受阻后提醒 Agent 总结新技能时，会记录在此。",
              "Recorded when the Agent manages the skill catalog or the system notifies the Agent of a learning opportunity."
            )}
          />
        ) : (
          <div className="stack">
            {manageCalls.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">{tr("时间", "Time")}</th>
                      <th scope="col">{tr("操作", "Operation")}</th>
                      <th scope="col">{tr("目标技能", "Target Skill")}</th>
                      <th scope="col">{tr("结果", "Result")}</th>
                      <th scope="col">{tr("关联 Run / 说明", "Run / Summary")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedManageCalls.map((call) => (
                      <tr key={call.callId}>
                        <td className="mono">{shortTime(call.at)}</td>
                        <td>
                          <Badge tone="info">
                            {manageOpLabel(call.operation)}
                          </Badge>{" "}
                          <code className="muted">{call.toolName}</code>
                        </td>
                        <td className="mono">{call.targetSkill ?? "—"}</td>
                        <td>
                          <Badge tone={statusTone(call.status)}>
                            {authorStatusLabel(call.status)}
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
                  unit={tr("条调用", "calls")}
                />
              </div>
            )}

            {learningTriggers.length > 0 && (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th scope="col">{tr("触发时间", "Triggered At")}</th>
                      <th scope="col">{tr("触发原因", "Trigger Reason")}</th>
                      <th scope="col">{tr("心智模式", "Mind Mode")}</th>
                      <th scope="col">{tr("执行结果", "Result")}</th>
                      <th scope="col">{tr("关联 Run / 说明", "Run / Summary")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedLearningTriggers.map((item) => (
                      <tr key={item.runId}>
                        <td className="mono">{shortTime(item.at)}</td>
                        <td>
                          <Badge tone="info">
                            {triggerEventLabel(item.event)}
                          </Badge>
                        </td>
                        <td>
                          <Badge tone={item.reasoningMode === "deliberate" ? "info" : "neutral"}>
                            {MODE_LABELS[item.reasoningMode] ?? item.reasoningMode}
                          </Badge>
                        </td>
                        <td>
                          <Badge tone={statusTone(item.status)}>
                            {authorStatusLabel(item.status)}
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
                  unit={tr("条触发", "triggers")}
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
                          ? tr("技能状态更新", "Skill status updated")
                          : manageOpLabel(ev.operation)}
                      </strong>
                      {skillRefLabel(ev.ref) !== null && (
                        <> · <code>{skillRefLabel(ev.ref)}</code></>
                      )}
                    </span>
                    <div className={styles.traceRow}>
                      <Badge tone={statusTone(ev.status ?? "unknown")}>
                        {ev.status === undefined
                          ? tr("未知", "Unknown")
                          : authorStatusLabel(ev.status)}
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
          <h2>{tr("可见 Skill 目录", "Visible Skill Catalog")}</h2>
          <div className="toolbar">
            <Badge tone={counts.derived > 0 ? "positive" : "neutral"}>
              {tr(`自学习 ${counts.derived}`, `Derived ${counts.derived}`)}
            </Badge>
            <Badge>{tr(`${counts.total} 个`, `${counts.total}`)}</Badge>
          </div>
        </div>
        <ErrorNote error={error} />
        <div className={styles.listToolbar}>
          <div className="filter-pills" role="group" aria-label={tr("按技能类型筛选", "Filter skills by kind")}>
            {(
              [
                ["all", tr(`全部 (${counts.total})`, `All (${counts.total})`)],
                ["derived", tr(`自学习 Derived (${counts.derived})`, `Derived Skill (${counts.derived})`)],
                ["candidate", tr(`候选 (${counts.candidate})`, `Candidate (${counts.candidate})`)],
                ["base", tr(`基础 Base (${counts.base})`, `Base Skill (${counts.base})`)],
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
              aria-label={tr("筛选技能", "Filter skills")}
              placeholder={tr("搜索命名空间 / 技能名称 / 类型…", "Search namespace / skill name / kind…")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              className={styles.searchInput}
            />
          )}
        </div>
        {skills.length === 0 ? (
          <EmptyState
            icon={<IconWrench size={18} />}
            title={tr("没有可见的 Skill", "No visible skills")}
            description={tr(
              "请检查该 Session 的命名空间授权或对应适配器包状态。",
              "Check this session's namespace permissions or the corresponding Game Adapter package status."
            )}
          />
        ) : filtered.length === 0 ? (
          <p className="muted">{tr("没有匹配当前筛选条件的技能。", "No skills match the current filter.")}</p>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">{tr("技能", "Skill")}</th>
                  <th scope="col">{tr("来源", "Kind")}</th>
                  <th scope="col">{tr("状态", "Status")}</th>
                  <th scope="col">{tr("发布历史", "Releases")}</th>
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
                          ? tr("已发布", "Published")
                          : tr(`候选 rev ${skill.candidateRevision}`, `Candidate rev ${skill.candidateRevision}`)}
                      </Badge>
                    </td>
                    <td>
                      {skill.releases === null ? (
                        tr("未知", "Unknown")
                      ) : skill.releases.length === 0 ? (
                        tr("无", "None")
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
              unit={tr("个技能", "skills")}
            />
          </div>
        )}
        <small className="muted">
          {tr(
            "自学习（derived）技能优先置顶展示；验证、试验与发布历史按控制面只读字段展示。",
            "Derived skills are pinned to the top; validation, trial, and release history reflect read-only control plane fields."
          )}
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
        <div className="filter-pills" role="group" aria-label={tr("按事件类别筛选", "Filter by event category")}>
          {(
            [
              ["all", tr("全部类别", "All Categories")],
              ["decision", tr(`事件决定 (${decisions.length})`, `Event Decisions (${decisions.length})`)],
              ["world", tr(`世界摄入 (${ingests.length})`, `World Ingests (${ingests.length})`)],
              ["tool", tr(`工具批次 (${toolBatches.length})`, `Tool Batches (${toolBatches.length})`)],
              ["context", tr(`上下文构建 (${contextBuilds.length})`, `Context Builds (${contextBuilds.length})`)],
              ["skill", tr(`技能 (${skills.length})`, `Skills (${skills.length})`)],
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
        <small className="muted">
          {tr(
            "按最新时间倒序展示；原始游戏事件不进入界面投影。",
            "Ordered newest first; raw game events are not projected to the Web UI."
          )}
        </small>
      </div>

      {(category === "all" || category === "tool") && (
        <section className="panel stack">
          <div className={styles.sectionHead}>
            <h2>{tr("工具执行批次", "Tool Execution Batches")}</h2>
            <Badge>{toolBatches.length}</Badge>
          </div>
          {toolBatches.length === 0 ? (
            <p className="muted">{tr("本次观察未收到工具批次事件。", "No tool batch events received in this observation.")}</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">{tr("时间", "Time")}</th>
                    <th scope="col">Run</th>
                    <th scope="col">{tr("工具", "Tools")}</th>
                    <th scope="col">{tr("耗时", "Duration")}</th>
                    <th scope="col">{tr("状态统计", "Status Counts")}</th>
                  </tr>
                </thead>
                <tbody>
                  {toolBatches.map((batch) => (
                    <tr key={batch.id}>
                      <td className="mono">{shortTime(batch.at)}</td>
                      <td className="mono">{batch.runId ?? tr("未知", "Unknown")}</td>
                      <td>
                        {batch.toolNames.length === 0
                          ? tr(`${batch.callCount ?? "?"} 个调用`, `${batch.callCount ?? "?"} calls`)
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
                            {batch.paired ? tr("已完成", "Completed") : tr("执行中", "Running")}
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
            <h2>{tr("游戏事件处理决定", "Game Event Decisions")}</h2>
            <Badge>{decisions.length}</Badge>
          </div>
          {decisions.length === 0 ? (
            <p className="muted">{tr("本次观察未收到事件处理决定。", "No event decisions received in this observation.")}</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">{tr("时间", "Time")}</th>
                    <th scope="col">{tr("事件数", "Events")}</th>
                    <th scope="col">{tr("处理", "Handling")}</th>
                    <th scope="col">{tr("唤醒", "Wakeup")}</th>
                    <th scope="col">{tr("延迟", "Deferred")}</th>
                  </tr>
                </thead>
                <tbody>
                  {decisions.map((decision, index) => (
                    <tr key={`${decision.at}-${index}`}>
                      <td className="mono">{shortTime(decision.at)}</td>
                      <td>{decision.eventCount}</td>
                      <td>
                        <code>{decision.handling}</code> · {decision.urgency ?? tr("未知", "Unknown")}
                      </td>
                      <td>
                        {decision.wakeup === undefined
                          ? tr("未知", "Unknown")
                          : decision.wakeup
                            ? tr("是", "Yes")
                            : tr("否", "No")}
                      </td>
                      <td>
                        {decision.deferred === undefined
                          ? tr("未知", "Unknown")
                          : decision.deferred
                            ? tr("是", "Yes")
                            : tr("否", "No")}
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
            <h2>{tr("世界观察摄入", "World Observation Ingests")}</h2>
            <Badge>{ingests.length}</Badge>
          </div>
          {ingests.length === 0 ? (
            <p className="muted">{tr("本次观察未收到世界观察。", "No world observations received in this observation.")}</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">{tr("时间", "Time")}</th>
                    <th scope="col">{tr("接受", "Accepted")}</th>
                    <th scope="col">{tr("拒绝", "Rejected")}</th>
                    <th scope="col">{tr("冲突", "Conflicts")}</th>
                    <th scope="col">{tr("问题", "Issues")}</th>
                  </tr>
                </thead>
                <tbody>
                  {ingests.map((ingest) => (
                    <tr key={ingest.id}>
                      <td className="mono">{shortTime(ingest.at)}</td>
                      <td>{ingest.accepted ?? tr("未知", "Unknown")}</td>
                      <td>{ingest.rejected ?? tr("未知", "Unknown")}</td>
                      <td>{ingest.conflicts ?? tr("未知", "Unknown")}</td>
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
            <h2>{tr("上下文构建", "Context Builds")}</h2>
            <Badge>{contextBuilds.length}</Badge>
          </div>
          {contextBuilds.length === 0 ? (
            <p className="muted">{tr("本次观察未收到上下文构建事件。", "No context build events received in this observation.")}</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th scope="col">{tr("时间", "Time")}</th>
                    <th scope="col">Run</th>
                    <th scope="col">{tr("条目 / 文档", "Entries / Docs")}</th>
                    <th scope="col">{tr("估算 Token", "Est. Tokens")}</th>
                    <th scope="col">{tr("耗时", "Duration")}</th>
                    <th scope="col">{tr("截断", "Truncated")}</th>
                  </tr>
                </thead>
                <tbody>
                  {contextBuilds.map((item) => (
                    <tr key={item.id}>
                      <td className="mono">{shortTime(item.at)}</td>
                      <td className="mono">{item.runId ?? tr("未知", "Unknown")}</td>
                      <td className="mono">
                        {item.selectedEntryCount ?? "—"} / {item.documentRefCount ?? "—"}
                      </td>
                      <td className="mono">
                        {item.estimatedInputTokens === undefined
                          ? "—"
                          : item.estimatedInputTokens.toLocaleString(getLocale())}
                      </td>
                      <td className="mono">{formatDuration(item.durationMs)}</td>
                      <td>
                        {item.truncated === true ? (
                          <Badge tone="warning">{tr("已截断", "Truncated")}</Badge>
                        ) : item.truncated === false ? (
                          tr("否", "No")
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
            <h2>{tr("技能生命周期", "Skill Lifecycle")}</h2>
            <Badge>{skills.length}</Badge>
          </div>
          {skills.length === 0 ? (
            <p className="muted">{tr("本次观察未收到技能生命周期事件。", "No skill lifecycle events received in this observation.")}</p>
          ) : (
            <ul className={styles.recordList}>
              {skills.map((skill, index) => (
                <li
                  key={`${skill.observationId ?? skill.executionId ?? "skill"}-${skill.recordedAt ?? 0}-${index}`}
                >
                  <span>
                    {skill.operation ?? tr("更新", "Updated")}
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
        <h2>{tr("在线与中断时间线", "Online & Interruption Timeline")}</h2>
        <Badge>{tr("服务端记录", "Server-recorded")}</Badge>
      </div>
      <dl className={styles.facts}>
        <dt>{tr("创建时间", "Created At")}</dt>
        <dd className="mono">{formatTime(timeline.createdAt)}</dd>
        <dt>{tr("最近观察", "Last Observed")}</dt>
        <dd className="mono">{formatTime(timeline.lastObservedAt)}</dd>
      </dl>
      {timeline.intervals.length === 0 ? (
        <EmptyState
          icon={<IconClock size={18} />}
          title={tr("没有记录的暂停或离线区间", "No paused or offline intervals recorded")}
          description={tr(
            "在线区间没有单独的服务端记录；这里只展示已记录的暂停与离线事实，不补造在线时间。",
            "Online intervals are not separately recorded by the server; only recorded pause and offline facts are shown here."
          )}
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
        {tr(
          "在线区间没有单独的服务端记录；这里只展示已记录的暂停与离线事实，不补造在线时间。",
          "Online intervals are not separately recorded by the server; only recorded pause and offline facts are shown here."
        )}
      </small>
    </section>
  );
}
