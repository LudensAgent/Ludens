import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  PackageLifecycleEventView,
  SessionDetailView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/console/api/errors";
import { useResource } from "@ludensagent/console/api/use-resource";
import { InteractiveAreaChart, InteractiveBarChart } from "@ludensagent/console/charts";
import { useConsole } from "@ludensagent/console/console-context";
import { tr, useLocale } from "@ludensagent/console/i18n";
import {
  IconActivity,
  IconArrowUpRight,
  IconBrain,
  IconClock,
  IconGrip,
  IconLayoutGrid,
  IconPlus,
  IconPuzzle,
  IconRadio,
  IconSparkles,
} from "@ludensagent/console/icons";
import {
  calculateLlmCost,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  loadSavedPricing,
} from "@ludensagent/console/pages/llm-cost";
import {
  MODE_LABELS,
  liveActivity,
  mergeRuns,
  runDurations,
  sessionPhase,
  stehSummary,
  tokenSummary,
} from "@ludensagent/console/pages/session-selectors";
import { reduceSessionEvents } from "@ludensagent/console/stream/session-model";
import { useGapReload } from "@ludensagent/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludensagent/console/stream/use-stream";
import { useToast } from "@ludensagent/console/toast";
import { Badge, EmptyState, PageHeader } from "@ludensagent/console/ui";
import styles from "./overview.module.css";

const titles = {
  session: "当前 Session",
  adapters: "适配器",
  usage: "LLM 开销与 Token",
  latency: "Run 耗时",
  activity: "最近活动",
};

type CardId = keyof typeof titles;
type Layout = { id: CardId; span: number }[];

const defaultLayout: Layout = [
  { id: "session", span: 7 },
  { id: "adapters", span: 5 },
  { id: "usage", span: 7 },
  { id: "latency", span: 5 },
  { id: "activity", span: 12 },
];
const layoutKey = "ludens.console.overview";
const dragType = "application/x-ludens-overview-card";
const minSpan = 4;
const maxSpan = 12;
const count = new Intl.NumberFormat("zh-CN");

const SOURCE_TONES: Readonly<Record<string, "info" | "positive" | "warning" | "neutral">> = {
  run: "info",
  execution: "positive",
  world: "positive",
  event: "warning",
  skill: "info",
  driver: "neutral",
};

function sessionUrl(key: string): string {
  return `#/sessions/${encodeURIComponent(key)}`;
}

function readLayout() {
  try {
    const stored = localStorage.getItem(layoutKey);
    if (!stored) return defaultLayout;
    const preference: unknown = JSON.parse(stored);
    if (
      !preference ||
      typeof preference !== "object" ||
      !("version" in preference) ||
      preference.version !== 1 ||
      !("cards" in preference) ||
      !Array.isArray(preference.cards)
    ) return defaultLayout;

    const layout = new Map<CardId, Layout[number]>();
    const entries: unknown[] = preference.cards;
    entries.forEach((entry) => {
      if (!entry || typeof entry !== "object" || !("id" in entry) || !("span" in entry)) return;
      const card = defaultLayout.find((candidate) => candidate.id === entry.id);
      if (
        !card ||
        layout.has(card.id) ||
        typeof entry.span !== "number" ||
        !Number.isInteger(entry.span) ||
        entry.span < minSpan ||
        entry.span > maxSpan
      ) return;
      layout.set(card.id, { id: card.id, span: entry.span });
    });
    return [...layout.values(), ...defaultLayout.filter((card) => !layout.has(card.id))];
  } catch {
    return defaultLayout;
  }
}

export function OverviewPage() {
  useLocale();
  const { api, stream, setStreamSession, developerMode = false } = useConsole();
  const cardTitles: Record<CardId, string> = {
    session: tr("当前 Session", "Active Session"),
    adapters: tr("适配器", "Game Adapters"),
    usage: tr("LLM 开销与 Token", "LLM Cost & Tokens"),
    latency: tr("Run 耗时", "Run Latency"),
    activity: tr("最近活动", "Recent Activity"),
  };
  const toast = useToast();
  const snapshot = useStreamSnapshot(stream);
  const live = useMemo(() => reduceSessionEvents(snapshot.events), [snapshot.events]);
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(readLayout);
  const [draft, setDraft] = useState<Layout | null>(null);
  const [selectedCardId, setSelectedCardId] = useState<CardId>("session");
  const [feedback, setFeedback] = useState("");
  const editButton = useRef<HTMLButtonElement>(null);
  const cardSelect = useRef<HTMLSelectElement>(null);
  const restoreEditFocus = useRef(false);

  const sessions = useResource((signal) => api.listSessions({ limit: 200 }, { signal }), []);
  const adapters = useResource((signal) => api.listAdapters({ limit: 200 }, { signal }), []);
  useGapReload(stream, () => {
    sessions.reload();
    adapters.reload();
  });

  const items = sessions.data?.items ?? [];
  const runningCount = items.filter(
    (s) => s.phase === "running" || s.phase === "starting" || s.phase === "recovering"
  ).length;
  const selected: SessionStateView | undefined =
    items.find((session) => session.sessionKey === selectedKey) ??
    items.find((session) => session.phase === "running") ??
    items[0];
  const activeKey = selected?.sessionKey;

  useEffect(() => {
    setStreamSession(activeKey ?? null);
  }, [activeKey, setStreamSession]);

  const detail = useResource(
    (signal) => activeKey === undefined ? Promise.resolve(null) : api.getSession(activeKey, { signal }),
    [activeKey]
  );
  const runsRes = useResource(
    (signal) => activeKey === undefined ? Promise.resolve(null) : api.listRuns(activeKey, { limit: 50 }, { signal }),
    [activeKey]
  );
  const tracesRes = useResource(
    (signal) => activeKey === undefined ? Promise.resolve(null) : api.listLlmTraces(activeKey, 200, { signal }),
    [activeKey]
  );
  const execsRes = useResource(
    (signal) => activeKey === undefined ? Promise.resolve(null) : api.listExecutions(activeKey, { limit: 200 }, { signal }),
    [activeKey]
  );
  const otherSessionKeysKey = items
    .map((session) => session.sessionKey)
    .filter((key) => key !== activeKey)
    .slice(0, 24)
    .join("\n");
  const otherSessionDetails = useResource(
    async (signal) => {
      const keys = otherSessionKeysKey === "" ? [] : otherSessionKeysKey.split("\n");
      if (keys.length === 0) return [] as readonly SessionDetailView[];
      const settled = await Promise.allSettled(
        keys.map((key) => api.getSession(key, { signal }))
      );
      return settled.flatMap((entry) =>
        entry.status === "fulfilled" ? [entry.value] : []
      );
    },
    [otherSessionKeysKey]
  );
  useGapReload(stream, () => {
    detail.reload();
    runsRes.reload();
    tracesRes.reload();
    execsRes.reload();
    otherSessionDetails.reload();
  });

  const runs = mergeRuns(runsRes.data?.items ?? [], live.runs);
  const latestRun = runs[0];
  const finished = runDurations(runs);
  const chronologicalFinished = useMemo(() => [...finished].reverse(), [finished]);
  const latestFinished = finished[0];
  const [usageMode, setUsageMode] = useState<"cost" | "steh" | "tokens">("cost");
  const [costScope, setCostScope] = useState<"all" | "current">("all");
  const tokens = tokenSummary(live.modelCalls);
  const cacheSplitKnown =
    tokens.cacheKnown &&
    tokens.samples.every(
      (sample) => sample.input === undefined || sample.cacheMiss !== undefined
    );
  const activity = liveActivity(live);
  const lifecycle = useMemo(() => {
    const latest = new Map<string, PackageLifecycleEventView>();
    for (const event of snapshot.events) {
      if (event.type !== "package.lifecycle") continue;
      const data = event.data as PackageLifecycleEventView;
      if (typeof data.packageId === "string") latest.set(data.packageId, data);
    }
    return latest;
  }, [snapshot.events]);
  const state = detail.data === undefined || detail.data === null
    ? selected
    : live.phase === undefined
      ? detail.data.state
      : { ...detail.data.state, phase: live.phase };
  const traceItems = tracesRes.data?.items;
  const execItems = useMemo(
    () => execsRes.data?.items.map((item) => item.ref),
    [execsRes.data?.items]
  );
  const persistedSteh = detail.data?.steh;
  const lastSyncedPhaseRef = useRef<string | undefined>(undefined);
  const lastStehResyncAtRef = useRef(0);
  useEffect(() => {
    lastSyncedPhaseRef.current = undefined;
    lastStehResyncAtRef.current = 0;
  }, [activeKey]);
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
        traceSummaries: traceItems,
        executions: execItems,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      traceItems,
      execItems,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
    ]
  );
  const limits = detail.data?.limits ?? null;

  const costSummary = useMemo(() => {
    const allDetails = new Map<string, SessionDetailView>();
    if (detail.data !== undefined && detail.data !== null) {
      allDetails.set(detail.data.state.sessionKey, detail.data);
    }
    for (const item of otherSessionDetails.data ?? []) {
      if (!allDetails.has(item.state.sessionKey)) {
        allDetails.set(item.state.sessionKey, item);
      }
    }

    const activeTotals = extractSessionTokenTotals(
      persistedSteh,
      live.modelCalls
    );
    const pricing = loadSavedPricing(activeTotals.modelHint);
    const activeCost = calculateLlmCost(
      activeTotals,
      pricing,
      steh.averageMegaETokPerHour
    );

    const perSession: {
      readonly sessionKey: string;
      readonly phase: string;
      readonly inputTokens: number;
      readonly cacheHitTokens: number;
      readonly cacheMissTokens: number;
      readonly outputTokens: number;
      readonly callCount: number;
      readonly hitRate: number | undefined;
      readonly totalCost: number;
      readonly savedByCache: number;
    }[] = [];

    let totalInput = 0;
    let totalHit = 0;
    let totalMiss = 0;
    let totalOutput = 0;
    let totalCalls = 0;
    let totalCost = 0;
    let totalSaved = 0;

    let sampledSessions = 0;

    for (const session of items) {
      const entryDetail = allDetails.get(session.sessionKey);
      const isActive = session.sessionKey === activeKey;
      if (!isActive && entryDetail === undefined) {
        continue;
      }
      sampledSessions += 1;
      const totals = isActive
        ? activeTotals
        : extractSessionTokenTotals(entryDetail?.steh, []);
      const cost = isActive
        ? activeCost
        : calculateLlmCost(totals, pricing);
      totalInput += totals.inputTokens;
      totalHit += totals.cacheHitTokens;
      totalMiss += totals.cacheMissTokens;
      totalOutput += totals.outputTokens;
      totalCalls += totals.callCount;
      totalCost += cost.totalCost;
      totalSaved += cost.savedByCache;
      perSession.push({
        sessionKey: session.sessionKey,
        phase: session.phase,
        inputTokens: totals.inputTokens,
        cacheHitTokens: totals.cacheHitTokens,
        cacheMissTokens: totals.cacheMissTokens,
        outputTokens: totals.outputTokens,
        callCount: totals.callCount,
        hitRate: totals.hitRate,
        totalCost: cost.totalCost,
        savedByCache: cost.savedByCache,
      });
    }

    perSession.sort((a, b) => b.totalCost - a.totalCost || b.inputTokens - a.inputTokens);
    const overallHitRate = totalInput > 0 ? totalHit / totalInput : undefined;

    return {
      pricing,
      activeTotals,
      activeCost,
      totalInput,
      totalHit,
      totalMiss,
      totalOutput,
      totalCalls,
      totalCost,
      totalSaved,
      overallHitRate,
      perSession,
      sampledSessions,
    };
  }, [items, activeKey, detail.data, otherSessionDetails.data, persistedSteh, live.modelCalls, steh.averageMegaETokPerHour]);

  const phase = sessionPhase(state?.phase ?? "unknown");
  const adapterEntries = adapters.data?.items ?? [];
  const enabledAdapterCount = adapterEntries.filter((e) => e.state === "enabled").length;
  const edit = draft !== null;
  const layout = draft ?? saved;

  useEffect(() => {
    if (edit) {
      cardSelect.current?.focus();
    } else if (restoreEditFocus.current) {
      restoreEditFocus.current = false;
      editButton.current?.focus();
    }
  }, [edit]);

  function moveCard(from: number, to: number) {
    if (!draft || from < 0 || to < 0 || to >= draft.length || from === to) return;
    const next = [...draft];
    const [card] = next.splice(from, 1);
    if (!card) return;
    next.splice(to, 0, card);
    setDraft(next);
    setSelectedCardId(card.id);
    setFeedback(`${titles[card.id]}移到第 ${to + 1} 位。`);
  }

  function resizeCard(change: number) {
    if (!draft) return;
    const target = layout.find((card) => card.id === selectedCardId);
    if (!target) return;
    const span = target.span + change;
    if (span < minSpan || span > maxSpan) return;
    setDraft(draft.map((card) => card.id === selectedCardId ? { ...card, span } : card));
    setFeedback(`${titles[selectedCardId]}宽度为 ${span} 列。`);
  }

  const cardIcons: Record<CardId, JSX.Element> = {
    session: <IconActivity size={15} />,
    adapters: <IconPuzzle size={15} />,
    usage: <IconSparkles size={15} />,
    latency: <IconClock size={15} />,
    activity: <IconRadio size={15} />,
  };

  const cards = {
    session: selected === undefined ? (
      <EmptyState
        icon={<IconActivity size={18} />}
        title={tr("尚未创建 Session", "No Sessions Yet")}
        description={tr(
          "创建第一个自主 Agent Session，开始实时观测认知与世界状态。",
          "Create your first autonomous agent session to start observing cognition and world state."
        )}
        action={
          <a className="button primary sm" href="#/sessions/new">
            <IconPlus size={14} />
            {tr("新建 Session", "New Session")}
          </a>
        }
      />
    ) : (
      <>
        <div className={styles.session}>
          <strong className="mono">{selected.sessionKey}</strong>
          <Badge tone={phase.tone} dot live={state?.phase === "running"}>
            {phase.label}
          </Badge>
        </div>
        <div className={styles.sessionMeta}>
          <span className={styles.metaChip}>
            <IconPuzzle size={12} />
            <span className="mono">{selected.packageId}</span>
          </span>
          <span className={styles.metaChip}>
            <span className="mono">{selected.worldKey}</span>
          </span>
          <span className={styles.metaChip}>
            {tr("档案", "Profile")} <span className="mono">{selected.profileId}</span>
          </span>
        </div>
        <div className={styles.sessionDetails}>
          {detail.data?.spec?.brief?.goal !== undefined && (
            <p className={styles.goalLine}>
              <Badge tone="info">{tr("初始目标建议", "Suggested Goal")}</Badge>
              <span>{detail.data.spec.brief.goal.description}</span>
            </p>
          )}
          <p className="muted">
            {latestRun === undefined ? (
              tr("尚无 Run 记录", "No runs recorded yet")
            ) : (
              <>
                {tr("最近 Run", "Latest Run")} <code>{latestRun.id}</code> ·{" "}
                {MODE_LABELS[latestRun.reasoningMode ?? ""] ?? tr("心智未知", "Unknown mode")} ·{" "}
                {latestRun.modeDecisionSource ?? tr("来源未知", "Unknown source")}
              </>
            )}
          </p>
        </div>
        <div className={`toolbar ${styles.cardFoot}`}>
          <a className="button primary sm" href={sessionUrl(selected.sessionKey)}>
            <span>{tr("打开观察台", "Open Console")}</span>
            <IconArrowUpRight size={13} />
          </a>
          <a className="button sm text" href={`${sessionUrl(selected.sessionKey)}?tab=usage`}>
            <span>{tr("LLM 费用", "LLM Cost")}</span>
            <IconArrowUpRight size={13} />
          </a>
          {developerMode && (
            <a className="button sm text" href={`${sessionUrl(selected.sessionKey)}?tab=llm`}>
              <span>{tr("LLM 追踪", "LLM Trace")}</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
        </div>
      </>
    ),
    adapters: (
      <>
        {adapterEntries.length === 0 ? (
          <EmptyState
            icon={<IconPuzzle size={18} />}
            title={tr("目录中没有游戏包", "No Adapter Packages")}
            description={tr(
              "在控制面挂载游戏包目录后，适配器将在此列出。",
              "Mount or install a game adapter package to see it here."
            )}
          />
        ) : (
          <ul className={styles.rows}>
            {adapterEntries.slice(0, 5).map((entry) => {
              const active = lifecycle.get(entry.packageId);
              return (
                <li key={entry.packageId}>
                  <span className={styles.rowPrimary}>
                    <strong>{entry.gameId}</strong>
                    <code className={styles.verTag}>{entry.packageVersion}</code>
                  </span>
                  <Badge
                    dot
                    tone={
                      entry.state === "enabled"
                        ? "positive"
                        : entry.state.includes("failed")
                          ? "critical"
                          : "neutral"
                    }
                  >
                    {active === undefined || active.status === "completed"
                      ? entry.state
                      : `${active.kind} ${active.status}`}
                  </Badge>
                </li>
              );
            })}
          </ul>
        )}
        <div className={styles.cardFoot}>
          <span className="muted">
            {tr(
              `已启用 ${enabledAdapterCount} / ${adapterEntries.length} 个游戏包`,
              `${enabledAdapterCount} / ${adapterEntries.length} adapters enabled`
            )}
          </span>
          <a className="button sm text" href="#/adapters">
            <span>{tr("管理适配器", "Manage Adapters")}</span>
            <IconArrowUpRight size={13} />
          </a>
        </div>
      </>
    ),
    usage: (() => {
      const showingAll = costScope === "all";
      const displayCost = showingAll ? costSummary.totalCost : costSummary.activeCost.totalCost;
      const displaySaved = showingAll ? costSummary.totalSaved : costSummary.activeCost.savedByCache;
      const displayInput = showingAll ? costSummary.totalInput : costSummary.activeTotals.inputTokens;
      const displayOutput = showingAll ? costSummary.totalOutput : costSummary.activeTotals.outputTokens;
      const displayCalls = showingAll ? costSummary.totalCalls : costSummary.activeTotals.callCount;
      const displayHitRate = showingAll ? costSummary.overallHitRate : costSummary.activeTotals.hitRate;
      const activeUsageMode = !developerMode && usageMode === "steh" ? "cost" : usageMode;
      const currentBreakdownRows = [
        {
          key: "hit",
          label: tr("输入 · 缓存命中", "Input · Cache Hit"),
          tokens: costSummary.activeTotals.cacheHitTokens,
          cost: costSummary.activeCost.hitCost,
        },
        {
          key: "miss",
          label: tr("输入 · 缓存未命中", "Input · Cache Miss"),
          tokens: costSummary.activeTotals.cacheMissTokens,
          cost: costSummary.activeCost.missCost,
        },
        {
          key: "out",
          label: tr("模型输出", "Model Output"),
          tokens: costSummary.activeTotals.outputTokens,
          cost: costSummary.activeCost.outputCost,
        },
      ];

      return (
      <>
        <div className={styles.metrics}>
          <div className={styles.metricBlock}>
            <div className={styles.metricInline}>
              <strong className="mono">
                {formatCurrency(displayCost, costSummary.pricing.currency)}
              </strong>
              {displaySaved > 0.005 && (
                <span className="delta-pill" data-tone="positive">
                  {tr("省", "Saved")} {formatCurrency(displaySaved, costSummary.pricing.currency)}
                </span>
              )}
            </div>
            <span className="muted">
              {showingAll
                ? costSummary.sampledSessions < items.length
                  ? tr(
                      `已汇总 ${costSummary.sampledSessions} / ${items.length} 个 Session 开销（参考预估）`,
                      `Aggregated ${costSummary.sampledSessions} / ${items.length} sessions (est.)`
                    )
                  : tr(
                      `全部 ${items.length} 个 Session 总开销（参考预估）`,
                      `Total across ${items.length} sessions (est.)`
                    )
                : tr(
                    `当前 Session (${activeKey ?? "未选择"}) 开销`,
                    `Session (${activeKey ?? "none"}) cost`
                  )}
            </span>
          </div>
          <div className={styles.metricBlock}>
            <div className={styles.metricInline}>
              <strong className="mono">{formatCompactTokens(displayInput)}</strong>
              {displayHitRate !== undefined && (
                <span className="delta-pill" data-tone="positive">
                  {tr("命中", "Hit")} {(displayHitRate * 100).toFixed(1)}%
                </span>
              )}
            </div>
            <span className="muted">
              {tr("输入 · 输出", "In · Out")} {formatCompactTokens(displayOutput)} · {count.format(displayCalls)}{" "}
              {tr("次", "calls")}
            </span>
          </div>
        </div>
        {displayHitRate !== undefined && (
          <div className={styles.hitBar} aria-hidden="true">
            <span style={{ width: `${Math.min(100, Math.max(0, displayHitRate * 100))}%` }} />
          </div>
        )}
        <div className={styles.cardFoot} style={{ marginTop: 2, marginBottom: 4 }}>
          <span className="muted" style={{ fontSize: 12 }}>
            {showingAll ? (
              <>
                {tr("当前焦点", "Focused")}{" "}
                <strong className="mono">
                  {formatCurrency(costSummary.activeCost.totalCost, costSummary.pricing.currency)}
                </strong>
                {costSummary.activeCost.hourlyCost !== undefined
                  ? ` · ${tr("约", "~")} ${formatCurrency(costSummary.activeCost.hourlyCost, costSummary.pricing.currency)}/${tr("时", "h")}`
                  : ""}
              </>
            ) : (
              <>
                {costSummary.activeCost.hourlyCost !== undefined
                  ? `${tr("约", "~")} ${formatCurrency(costSummary.activeCost.hourlyCost, costSummary.pricing.currency)}/${tr("时", "h")}`
                  : tr("按当前 Session 统计", "Current session totals")}
                {limits?.maxTokensPerHour !== null && limits !== null
                  ? ` · ${tr("上限", "Limit")} ${limits.maxTokensPerHour}`
                  : ""}
              </>
            )}
          </span>
          <div className="segmented" role="group" aria-label={tr("LLM 开销维度", "LLM Cost View")}>
            <button
              type="button"
              aria-pressed={activeUsageMode === "cost"}
              onClick={() => setUsageMode("cost")}
            >
              {showingAll ? tr("各 Session 开销", "By Session") : tr("分项构成", "Breakdown")}
            </button>
            {developerMode && (
              <button
                type="button"
                aria-pressed={usageMode === "steh"}
                onClick={() => setUsageMode("steh")}
              >
                {tr("STEH 速率", "STEH Rate")}
              </button>
            )}
            <button
              type="button"
              aria-pressed={usageMode === "tokens"}
              onClick={() => setUsageMode("tokens")}
            >
              {tr("单次输入", "Per-Call Input")}
            </button>
          </div>
        </div>
        {activeUsageMode === "cost" ? (
          showingAll ? (
            costSummary.perSession.length === 0 ? (
              <EmptyState
                icon={<IconSparkles size={18} />}
                title="暂无 Session 开销数据"
                description="创建并启动 Session 后，这里会自动汇总所有 Session 的 Token 用量与参考费用。"
              />
            ) : (
              <ul className={styles.costSessionList} aria-label="各 Session LLM 开销汇总">
                {costSummary.perSession.slice(0, 6).map((row) => {
                  const share =
                    costSummary.totalCost > 0
                      ? Math.min(100, Math.max(4, (row.totalCost / costSummary.totalCost) * 100))
                      : 0;
                  return (
                    <li key={row.sessionKey} className={styles.costSessionRow}>
                      <div className={styles.costSessionHead}>
                        <a
                          className="mono"
                          href={`${sessionUrl(row.sessionKey)}?tab=usage`}
                        >
                          <strong>{row.sessionKey}</strong>
                        </a>
                        <strong className="mono">
                          {formatCurrency(row.totalCost, costSummary.pricing.currency)}
                        </strong>
                      </div>
                      <div className={styles.costSessionMeta}>
                        <span className="mono">
                          输入 {formatCompactTokens(row.inputTokens)}
                          {row.hitRate !== undefined ? `（命中 ${(row.hitRate * 100).toFixed(1)}%）` : ""}
                        </span>
                        <span className="mono">输出 {formatCompactTokens(row.outputTokens)}</span>
                        <span className="mono">{count.format(row.callCount)} 次调用</span>
                      </div>
                      {share > 0 && (
                        <div className={styles.costShareTrack} aria-hidden="true">
                          <div className={styles.costShareFill} style={{ width: `${share}%` }} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )
          ) : costSummary.activeTotals.source === "empty" ? (
            <EmptyState
              icon={<IconSparkles size={18} />}
              title="当前 Session 暂无消耗数据"
              description="启动该 Session 并完成模型决策后，这里会展示输入命中、未命中与输出的费用构成。"
            />
          ) : (
            <ul className={styles.costSessionList} aria-label="当前 Session 费用构成">
              {currentBreakdownRows.map((row) => {
                const share =
                  costSummary.activeCost.totalCost > 0
                    ? Math.min(100, Math.max(3, (row.cost / costSummary.activeCost.totalCost) * 100))
                    : 0;
                return (
                  <li key={row.key} className={styles.costSessionRow}>
                    <div className={styles.costSessionHead}>
                      <span>{row.label}</span>
                      <strong className="mono">
                        {formatCurrency(row.cost, costSummary.pricing.currency)}
                      </strong>
                    </div>
                    <div className={styles.costSessionMeta}>
                      <span className="mono">{formatCompactTokens(row.tokens)} tokens</span>
                      {costSummary.activeCost.totalCost > 0 && (
                        <span className="mono">
                          占比 {((row.cost / costSummary.activeCost.totalCost) * 100).toFixed(1)}%
                        </span>
                      )}
                    </div>
                    {share > 0 && (
                      <div className={styles.costShareTrack} aria-hidden="true">
                        <div className={styles.costShareFill} style={{ width: `${share}%` }} />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )
        ) : usageMode === "steh" ? (
          <InteractiveAreaChart
            unit="M ETok/h"
            legend={["瞬时预估", "平均 STEH"]}
            secondaryLabel="平均 STEH"
            rows={steh.rows}
            dataLabel="STEH 速率"
            empty="本次观察尚无模型调用。"
            accent="sky"
          />
        ) : (
          <InteractiveAreaChart
            unit="输入 token"
            legend={cacheSplitKnown ? ["输入 token", "缓存命中"] : []}
            rows={tokens.samples.flatMap((sample) =>
              sample.input === undefined
                ? []
                : [
                    {
                      id: String(sample.id),
                      label: shortId(sample.at),
                      value: sample.input,
                      ...(cacheSplitKnown &&
                      sample.cacheRead !== undefined &&
                      sample.cacheMiss !== undefined
                        ? { hit: sample.cacheRead, miss: sample.cacheMiss }
                        : {}),
                    },
                  ]
            )}
            dataLabel="用量数据"
            empty="本次观察尚无模型调用。"
            accent="sky"
          />
        )}
        <div className={styles.cardFoot}>
          <span className="muted">
            {developerMode && steh.averageMegaETokPerHour !== undefined
              ? tr(
                  `仅统计 Token 与费用 · STEH 平均 ${steh.averageMegaETokPerHour.toFixed(2)} M/h`,
                  `Token & cost totals only · STEH avg ${steh.averageMegaETokPerHour.toFixed(2)} M/h`
                )
              : tr(
                  "仅统计 Token 与费用，不记录完整 LLM 对话日志",
                  "Tracks token & cost totals only; full LLM prompts are not logged"
                )}
          </span>
          <div className="toolbar">
            {activeKey !== undefined && (
              <a className="button sm text" href={`${sessionUrl(activeKey)}?tab=usage`}>
                <span>{tr("LLM 费用明细", "Cost Details")}</span>
                <IconArrowUpRight size={13} />
              </a>
            )}
            {developerMode && activeKey !== undefined && (
              <a className="button sm text" href={`${sessionUrl(activeKey)}?tab=llm`}>
                <span>{tr("LLM 追踪", "LLM Trace")}</span>
                <IconArrowUpRight size={13} />
              </a>
            )}
          </div>
        </div>
      </>
      );
    })(),
    latency: (
      <>
        <div className={styles.metrics}>
          <div className={styles.metricBlock}>
            <div className={styles.metricInline}>
              <strong className="mono">
                {latestFinished === undefined ? "—" : `${latestFinished.seconds.toFixed(1)} s`}
              </strong>
              {chronologicalFinished.length > 0 && (
                <span className="delta-pill" data-tone="info">
                  {tr(`共 ${chronologicalFinished.length} 次完成`, `${chronologicalFinished.length} completed`)}
                </span>
              )}
            </div>
            <span className="muted">
              {tr("最近完成", "Latest")} · {latestFinished?.id ?? tr("暂无", "None")}
            </span>
          </div>
        </div>
        <InteractiveBarChart
          unit={tr("秒", "s")}
          legend={[]}
          rows={chronologicalFinished.map((run, index) => ({
            id: run.id,
            label: `#${index + 1}`,
            value: run.seconds,
          }))}
          dataLabel={tr("耗时数据", "Run Latency")}
          empty={tr("暂无已完成的 Run。", "No completed runs yet.")}
          accent="lavender"
        />
        <div className={styles.cardFoot}>
          <span className="muted mono">
            {latestRun === undefined ? tr("尚无 Run", "No runs yet") : `${latestRun.id} · ${latestRun.status}`}
          </span>
          {activeKey !== undefined && (
            <a className="button sm text" href={sessionUrl(activeKey)}>
              <span>{tr("Run 时间线", "Run Timeline")}</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
        </div>
      </>
    ),
    activity: (
      <>
        {activity.length === 0 ? (
          <EmptyState
            icon={<IconRadio size={18} />}
            title={tr("本次观察尚无活动事实", "No Live Activity Yet")}
            description={tr(
              "当所选 Session 触发 Run、执行工具或摄入世界观测时，实时事实会按时间倒序出现。",
              "Live runs, tool executions, and world observations for the selected session will stream here."
            )}
          />
        ) : (
          <ul className={styles.rows}>
            {activity.slice(0, 8).map((item) => (
              <li key={item.key}>
                <span className={styles.activityText}>
                  <Badge tone={SOURCE_TONES[item.source] ?? "neutral"}>{item.source}</Badge>
                  <span>{item.text}</span>
                </span>
                <time className="muted mono" style={{ fontSize: 12 }}>
                  {new Date(item.at).toLocaleTimeString("zh-CN")}
                </time>
              </li>
            ))}
          </ul>
        )}
        {activeKey !== undefined && (
          <div className={styles.cardFoot}>
            <span className="muted">
              {tr(`展示最近 ${Math.min(activity.length, 8)} 条事实`, `Showing latest ${Math.min(activity.length, 8)} events`)}
            </span>
            <a className="button sm text" href={`${sessionUrl(activeKey)}?tab=events`}>
              <span>{tr("查看事件", "View Events")}</span>
              <IconArrowUpRight size={13} />
            </a>
          </div>
        )}
      </>
    ),
  };

  return (
    <div className={`${styles.overview} stack view-enter`}>
      <PageHeader
        title={tr("总览", "Overview")}
        description={
          selected === undefined
            ? tr("尚未选择观察中的 Session", "No active session selected")
            : tr(
                `当前聚焦 ${selected.sessionKey} · 世界 ${selected.worldKey}`,
                `Focused on ${selected.sessionKey} · World ${selected.worldKey}`
              )
        }
        actions={
          edit ? (
            <>
              <button
                type="button"
                className="button sm"
                onClick={() => {
                  setDraft(defaultLayout);
                  setFeedback(tr("已恢复默认布局草稿。", "Reset layout draft to default."));
                }}
              >
                {tr("恢复默认", "Reset")}
              </button>
              <button
                type="button"
                className="button sm"
                onClick={() => {
                  restoreEditFocus.current = true;
                  setDraft(null);
                  setFeedback(tr("已取消布局更改。", "Layout edits discarded."));
                }}
              >
                {tr("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="button primary sm"
                onClick={() => {
                  try {
                    localStorage.setItem(layoutKey, JSON.stringify({ version: 1, cards: draft }));
                    setFeedback(tr("已保存布局。", "Layout saved."));
                    toast.push(tr("已保存布局偏好", "Layout preferences saved"), "positive");
                  } catch {
                    setFeedback(tr("布局已更新。浏览器存储不可用，刷新后将恢复已保存的布局。", "Layout updated (browser storage unavailable)."));
                  }
                  setSaved(draft);
                  restoreEditFocus.current = true;
                  setDraft(null);
                }}
              >
                {tr("保存布局", "Save Layout")}
              </button>
            </>
          ) : (
            <>
              {items.length > 0 && (
                <select
                  aria-label={tr("选择观察的 Session", "Select focused session")}
                  className={styles.sessionPicker}
                  value={activeKey ?? ""}
                  onChange={(event) => setSelectedKey(event.currentTarget.value)}
                >
                  {items.map((session) => (
                    <option key={session.sessionKey} value={session.sessionKey}>
                      {session.sessionKey}
                    </option>
                  ))}
                </select>
              )}
              <button
                ref={editButton}
                type="button"
                className="button sm"
                onClick={() => {
                  setDraft(saved);
                  setFeedback("");
                }}
              >
                <IconLayoutGrid size={14} />
                <span>{tr("编辑布局", "Edit Layout")}</span>
              </button>
              <a className="button primary sm" href="#/sessions/new">
                <IconPlus size={14} />
                <span>{tr("新建 Session", "New Session")}</span>
              </a>
            </>
          )
        }
      />

      {/* Unified Horizontal 3-Metric KPI Strip */}
      <section className="kpi-strip" data-cols="3" aria-label={tr("控制台核心摘要", "Console Summary")}>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconActivity size={14} />
            <span>{tr("活动 Session", "Active Sessions")}</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{runningCount}</strong>
            <span className="delta-pill" data-tone={runningCount > 0 ? "positive" : "neutral"}>
              / {items.length} {tr("总计", "total")}
            </span>
          </div>
          <span className="kpi-cell-sub">
            {tr(`${enabledAdapterCount} 个已启用游戏适配器`, `${enabledAdapterCount} enabled game adapters`)}
          </span>
        </div>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconBrain size={14} />
            <span>{tr("焦点 Session 状态", "Focused Session")}</span>
          </div>
          <div className={styles.statBadgeRow}>
            <Badge tone={phase.tone} dot live={state?.phase === "running"}>
              {selected === undefined ? tr("未选择", "None") : phase.label}
            </Badge>
            {latestRun?.reasoningMode !== undefined && (
              <Badge tone="info">
                {MODE_LABELS[latestRun.reasoningMode] ?? latestRun.reasoningMode}
              </Badge>
            )}
          </div>
          <span className="kpi-cell-sub mono">
            {selected?.sessionKey ?? tr("无焦点 Session", "No session selected")}
          </span>
        </div>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconClock size={14} />
            <span>{tr("最近 Run 耗时", "Latest Run Latency")}</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">
              {latestFinished === undefined ? "—" : `${latestFinished.seconds.toFixed(1)} s`}
            </strong>
            <span className="delta-pill" data-tone="info">
              {runs.length} {tr("次 Run", "runs")}
            </span>
          </div>
          <span className="kpi-cell-sub mono">
            {latestFinished?.id ?? tr("暂无已完成 Run", "No completed runs")}
          </span>
        </div>
      </section>

      {sessions.error !== undefined && (
        <p className="note" role="alert">{describeApiError(sessions.error)}</p>
      )}
      {adapters.error !== undefined && (
        <p className="note" role="alert">{describeApiError(adapters.error)}</p>
      )}
      {detail.error !== undefined && (
        <p className="note" role="alert">{describeApiError(detail.error)}</p>
      )}

      {edit && (
        <section className={`panel ${styles.editor}`} aria-label="布局编辑">
          <label className="field">
            <span>卡片</span>
            <select
              ref={cardSelect}
              value={selectedCardId}
              onChange={(event) => {
                const card = layout.find((candidate) => candidate.id === event.currentTarget.value);
                if (card) setSelectedCardId(card.id);
              }}
            >
              {layout.map((card) => (
                <option key={card.id} value={card.id}>{titles[card.id]}</option>
              ))}
            </select>
          </label>
          <div className="toolbar" role="group" aria-label="调整卡片顺序">
            <button
              type="button"
              className="button sm"
              aria-disabled={layout.findIndex((card) => card.id === selectedCardId) === 0}
              onClick={() =>
                moveCard(
                  layout.findIndex((card) => card.id === selectedCardId),
                  layout.findIndex((card) => card.id === selectedCardId) - 1
                )
              }
            >
              前移
            </button>
            <button
              type="button"
              className="button sm"
              aria-disabled={layout.findIndex((card) => card.id === selectedCardId) === layout.length - 1}
              onClick={() =>
                moveCard(
                  layout.findIndex((card) => card.id === selectedCardId),
                  layout.findIndex((card) => card.id === selectedCardId) + 1
                )
              }
            >
              后移
            </button>
          </div>
          <div className={`toolbar ${styles.resizeControls}`} role="group" aria-label="调整卡片宽度">
            <button
              type="button"
              className="button sm"
              aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? minSpan) === minSpan}
              onClick={() => resizeCard(-1)}
            >
              缩窄
            </button>
            <button
              type="button"
              className="button sm"
              aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? maxSpan) === maxSpan}
              onClick={() => resizeCard(1)}
            >
              加宽
            </button>
            <Badge>{layout.find((card) => card.id === selectedCardId)?.span ?? 0} / 12 列</Badge>
          </div>
        </section>
      )}
      {feedback !== "" && (
        <p role="status" className={styles.feedback}>{feedback}</p>
      )}

      <div className={styles.grid}>
        {layout.map(({ id, span }, index) => (
          <article
            key={id}
            className={`panel ${styles.card}`}
            style={{ "--card-span": span } as CSSProperties}
            data-selected={edit && id === selectedCardId}
            onDragOver={(event) => {
              if (!edit || !event.dataTransfer.types.includes(dragType)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
            }}
            onDrop={(event) => {
              if (!edit || !event.dataTransfer.types.includes(dragType)) return;
              event.preventDefault();
              const source = event.dataTransfer.getData(dragType);
              moveCard(layout.findIndex((card) => card.id === source), index);
            }}
          >
            <header className={styles.cardHeading}>
              <div className={styles.cardTitle}>
                <span className={styles.cardIcon} aria-hidden="true">
                  {cardIcons[id]}
                </span>
                <h2>{cardTitles[id]}</h2>
              </div>
              {!edit && id === "usage" && (
                <div className="segmented" role="group" aria-label={tr("LLM 开销统计范围", "LLM Cost Scope")}>
                  <button
                    type="button"
                    aria-pressed={costScope === "all"}
                    onClick={() => setCostScope("all")}
                  >
                    {tr("总量", "All")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={costScope === "current"}
                    onClick={() => setCostScope("current")}
                  >
                    {tr("当前 Session", "Current")}
                  </button>
                </div>
              )}
              {edit && (
                <span
                  className={styles.grip}
                  aria-hidden="true"
                  draggable
                  title="拖动调整顺序"
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(dragType, id);
                    setSelectedCardId(id);
                  }}
                >
                  <IconGrip size={14} />
                </span>
              )}
            </header>
            {cards[id]}
          </article>
        ))}
      </div>
    </div>
  );
}

function shortId(at: number): string {
  return new Date(at).toLocaleTimeString("zh-CN", { minute: "2-digit", second: "2-digit" });
}
