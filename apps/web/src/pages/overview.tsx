import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  PackageLifecycleEventView,
  SessionStateView,
  StehEpochBalanceZone,
} from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/web/api/errors";
import { useResource } from "@ludensagent/web/api/use-resource";
import { InteractiveAreaChart, InteractiveBarChart } from "@ludensagent/web/charts";
import { useConsole } from "@ludensagent/web/console-context";
import { getLocale, tr, useLocale } from "@ludensagent/web/i18n";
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
} from "@ludensagent/web/icons";
import {
  buildTokenBucketChartSeries,
  calculateLlmCost,
  calculateTokenTotalsCost,
  extractSessionTokenTotals,
  formatCompactTokens,
  formatCurrency,
  formatGranularityLabel,
  loadSavedPricing,
  tokenUsageRangeFromMs,
  tokenUsageTotalsToSessionTotals,
  type TokenUsageRangeKey,
} from "@ludensagent/web/pages/llm-cost";
import {
  MODE_LABELS,
  STEH_BALANCE_ZONE_LABELS,
  liveActivity,
  mergeRuns,
  runDurations,
  sessionPhase,
  stehSummary,
  tokenSummary,
} from "@ludensagent/web/pages/session-selectors";
import {
  QuickBackupModal,
  SessionBackupDrawer,
} from "@ludensagent/web/pages/session-backup-drawer";
import { reduceSessionEvents } from "@ludensagent/web/stream/session-model";
import { useGapReload } from "@ludensagent/web/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludensagent/web/stream/use-stream";
import { useToast } from "@ludensagent/web/toast";
import { Badge, EmptyState, PageHeader } from "@ludensagent/web/ui";
import styles from "./overview.module.css";

type CardId = "session" | "adapters" | "usage" | "latency" | "activity";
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
function formatCount(value: number): string {
  return new Intl.NumberFormat(getLocale()).format(value);
}

const SOURCE_TONES: Readonly<Record<string, "info" | "positive" | "warning" | "neutral">> = {
  run: "info",
  execution: "positive",
  world: "positive",
  event: "warning",
  skill: "info",
  driver: "neutral",
};

function stehBalanceTone(zone: StehEpochBalanceZone): "positive" | "warning" {
  return zone === "balanced" ? "positive" : "warning";
}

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
  const [backupDrawerOpen, setBackupDrawerOpen] = useState(false);
  const [quickBackupOpen, setQuickBackupOpen] = useState(false);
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
  const [usageMode, setUsageMode] = useState<"trend" | "cost" | "costTrend" | "steh" | "tokens">("trend");
  const [costScope, setCostScope] = useState<"all" | "current">("all");
  const [usageRange, setUsageRange] = useState<TokenUsageRangeKey>("all");

  const tokenUsageRes = useResource(
    (signal) => {
      if (costScope === "current" && activeKey === undefined) {
        return Promise.resolve(null);
      }
      const fromMs = tokenUsageRangeFromMs(usageRange);
      return api.getTokenUsage(
        {
          scope: costScope === "all" ? "all" : "session",
          ...(costScope === "current" && activeKey !== undefined
            ? { sessionKey: activeKey }
            : {}),
          ...(fromMs === undefined ? {} : { fromMs }),
        },
        { signal }
      );
    },
    [costScope, activeKey, usageRange]
  );
  useGapReload(stream, () => {
    detail.reload();
    runsRes.reload();
    tracesRes.reload();
    execsRes.reload();
    tokenUsageRes.reload();
  });

  const runs = mergeRuns(runsRes.data?.items ?? [], live.runs);
  const latestRun = runs[0];
  const finished = runDurations(runs);
  const chronologicalFinished = useMemo(() => [...finished].reverse(), [finished]);
  const latestFinished = finished[0];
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
        traceSummaries: traceItems,
        executions: execItems,
        pausedIntervals: state?.pausedIntervals,
        offlineIntervals: state?.offlineIntervals,
        persistedSteh,
        driverPacing: stehDriverPacing,
      }),
    [
      live.modelCalls,
      live.toolBatches,
      traceItems,
      execItems,
      state?.pausedIntervals,
      state?.offlineIntervals,
      persistedSteh,
      stehDriverPacing,
    ]
  );
  const limits = detail.data?.limits ?? null;

  const costSummary = useMemo(() => {
    const serverUsage = tokenUsageRes.data ?? null;
    const serverModelHint = serverUsage?.byModel[0]?.model;
    const fallbackTotals = extractSessionTokenTotals(
      persistedSteh,
      live.modelCalls,
      serverModelHint
    );
    const pricing = loadSavedPricing(serverModelHint ?? fallbackTotals.modelHint);

    const useServerTotals =
      serverUsage !== null &&
      (serverUsage.totals.callCount > 0 ||
        serverUsage.buckets.length > 0 ||
        fallbackTotals.source === "empty");

    const effectiveTotals = useServerTotals
      ? tokenUsageTotalsToSessionTotals(serverUsage.totals, {
          modelHint: serverModelHint ?? fallbackTotals.modelHint,
          windowCount: fallbackTotals.windowCount,
          totalETok: fallbackTotals.totalETok,
        })
      : fallbackTotals;

    const effectiveCost = calculateLlmCost(
      effectiveTotals,
      pricing,
      costScope === "current" ? steh.averageMegaETokPerHour : undefined
    );

    const activeSessionKeys = new Set(items.map((session) => session.sessionKey));

    const perSession: {
      readonly sessionKey: string;
      readonly active: boolean;
      readonly inputTokens: number;
      readonly cacheHitTokens: number;
      readonly cacheMissTokens: number;
      readonly outputTokens: number;
      readonly callCount: number;
      readonly hitRate: number | undefined;
      readonly totalCost: number;
      readonly savedByCache: number;
    }[] = [];

    if (serverUsage !== null && serverUsage.bySession.length > 0) {
      for (const row of serverUsage.bySession) {
        const rowCost = calculateTokenTotalsCost(row, pricing);
        perSession.push({
          sessionKey: row.sessionKey,
          active: activeSessionKeys.has(row.sessionKey),
          inputTokens: row.inputTokens,
          cacheHitTokens: row.cacheHitTokens,
          cacheMissTokens: row.cacheMissTokens,
          outputTokens: row.outputTokens,
          callCount: row.callCount,
          hitRate: row.inputTokens > 0 ? row.cacheHitTokens / row.inputTokens : undefined,
          totalCost: rowCost.totalCost,
          savedByCache: rowCost.savedByCache,
        });
      }
    } else if (activeKey !== undefined && fallbackTotals.source !== "empty") {
      const activeCost = calculateLlmCost(fallbackTotals, pricing);
      perSession.push({
        sessionKey: activeKey,
        active: true,
        inputTokens: fallbackTotals.inputTokens,
        cacheHitTokens: fallbackTotals.cacheHitTokens,
        cacheMissTokens: fallbackTotals.cacheMissTokens,
        outputTokens: fallbackTotals.outputTokens,
        callCount: fallbackTotals.callCount,
        hitRate: fallbackTotals.hitRate,
        totalCost: activeCost.totalCost,
        savedByCache: activeCost.savedByCache,
      });
    }

    perSession.sort(
      (a, b) => b.totalCost - a.totalCost || b.inputTokens - a.inputTokens
    );

    const bucketSeries =
      serverUsage === null
        ? { tokenRows: [], costRows: [], hitRateRows: [] }
        : buildTokenBucketChartSeries(serverUsage.buckets, pricing, usageRange);

    return {
      pricing,
      serverUsage,
      effectiveTotals,
      effectiveCost,
      perSession,
      bucketSeries,
    };
  }, [
    tokenUsageRes.data,
    items,
    activeKey,
    persistedSteh,
    live.modelCalls,
    steh.averageMegaETokPerHour,
    costScope,
    usageRange,
  ]);

  const phase = sessionPhase(state?.phase ?? "unknown");
  const adapterEntries = adapters.data?.items ?? [];
  const groupedAdapters = useMemo(() => {
    const groups = new Map<string, typeof adapterEntries[number][]>();
    for (const entry of adapterEntries) {
      const list = groups.get(entry.packageId) ?? [];
      list.push(entry);
      groups.set(entry.packageId, list);
    }
    return [...groups.values()].map((versions) => {
      const primary =
        versions.find((v) => v.isDefault === true) ??
        versions.find((v) => v.state === "enabled") ??
        versions[versions.length - 1]!;
      return { primary, versionCount: versions.length };
    });
  }, [adapterEntries]);
  const enabledAdapterCount = groupedAdapters.filter(
    (g) => g.primary.state === "enabled"
  ).length;
  const selectedBoundVersion =
    selected?.adapterVersion ??
    adapterEntries.find((a) => a.packageId === selected?.packageId)?.packageVersion;
  const selectedVersionMissing =
    selected !== undefined &&
    selected.adapterVersion !== undefined &&
    adapterEntries.length > 0 &&
    !adapterEntries.some(
      (entry) =>
        entry.packageId === selected.packageId &&
        entry.packageVersion === selected.adapterVersion &&
        entry.state === "enabled"
    );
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
    setFeedback(tr(`${cardTitles[card.id]}移到第 ${to + 1} 位。`, `Moved ${cardTitles[card.id]} to position ${to + 1}.`));
  }

  function resizeCard(change: number) {
    if (!draft) return;
    const target = layout.find((card) => card.id === selectedCardId);
    if (!target) return;
    const span = target.span + change;
    if (span < minSpan || span > maxSpan) return;
    setDraft(draft.map((card) => card.id === selectedCardId ? { ...card, span } : card));
    setFeedback(tr(`${cardTitles[selectedCardId]}宽度为 ${span} 列。`, `Resized ${cardTitles[selectedCardId]} to ${span} columns.`));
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
          <button
            type="button"
            className={styles.versionCapsule}
            title={tr("查看备份与适配器版本", "View backups and adapter version")}
            onClick={() => setBackupDrawerOpen(true)}
          >
            <IconPuzzle size={12} />
            <span className="mono">
              {selectedBoundVersion !== undefined
                ? `${selected.packageId} · ${selectedBoundVersion}`
                : selected.packageId}
            </span>
          </button>
          <span className={styles.metaChip}>
            <span className="mono">{selected.worldKey}</span>
          </span>
          <span className={styles.metaChip}>
            {tr("档案", "Profile")} <span className="mono">{selected.profileId}</span>
          </span>
        </div>
        {selectedVersionMissing && (
          <div className={styles.missingVersionNote} role="status">
            <span>
              {tr(
                `该 Session 绑定的适配器版本 ${selected.adapterVersion} 当前未安装或未启用，无法启动。`,
                `Bound adapter version ${selected.adapterVersion} is missing or disabled; this Session cannot start.`
              )}
            </span>
            <div className="toolbar">
              <a className="button sm" href={`#/adapters/${encodeURIComponent(selected.packageId)}`}>
                {tr("前往安装对应版本", "Install Version")}
              </a>
              <button
                type="button"
                className="button sm text"
                onClick={() => setBackupDrawerOpen(true)}
              >
                {tr("查看备份 / 恢复", "Backups / Restore")}
              </button>
            </div>
          </div>
        )}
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
            <span>{tr("打开观察台", "Open Session")}</span>
            <IconArrowUpRight size={13} />
          </a>
          <button
            type="button"
            className="button sm text"
            onClick={() => setQuickBackupOpen(true)}
          >
            <span>{tr("备份", "Backup")}</span>
          </button>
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
        {groupedAdapters.length === 0 ? (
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
            {groupedAdapters.slice(0, 5).map(({ primary: entry, versionCount }) => {
              const active = lifecycle.get(entry.packageId);
              return (
                <li key={entry.packageId}>
                  <span className={styles.rowPrimary}>
                    <strong>{entry.gameId}</strong>
                    <code className={styles.verTag}>{entry.packageVersion}</code>
                    {versionCount > 1 && (
                      <span className="muted" style={{ fontSize: "11.5px" }}>
                        {tr(`共 ${versionCount} 个版本`, `${versionCount} versions`)}
                      </span>
                    )}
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
              `已启用 ${enabledAdapterCount} / ${groupedAdapters.length} 个游戏包`,
              `${enabledAdapterCount} / ${groupedAdapters.length} adapters enabled`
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
      const displayCost = costSummary.effectiveCost.totalCost;
      const displaySaved = costSummary.effectiveCost.savedByCache;
      const displayInput = costSummary.effectiveTotals.inputTokens;
      const displayOutput = costSummary.effectiveTotals.outputTokens;
      const displayCalls = costSummary.effectiveTotals.callCount;
      const displayHitRate = costSummary.effectiveTotals.hitRate;
      const currencySymbol = costSummary.pricing.currency === "USD" ? "$" : "¥";
      const serverEnabled = costSummary.serverUsage?.enabled ?? true;
      const bucketMinutes = costSummary.serverUsage?.granularityMinutes ?? 60;
      const activeUsageMode = !developerMode && usageMode === "steh" ? "trend" : usageMode;
      const sessionCountForSummary =
        costSummary.perSession.length > 0 ? costSummary.perSession.length : items.length;
      const currentBreakdownRows = [
        {
          key: "hit",
          label: tr("输入 · 缓存命中", "Input · Cache Hit"),
          tokens: costSummary.effectiveTotals.cacheHitTokens,
          cost: costSummary.effectiveCost.hitCost,
        },
        {
          key: "miss",
          label: tr("输入 · 缓存未命中", "Input · Cache Miss"),
          tokens: costSummary.effectiveTotals.cacheMissTokens,
          cost: costSummary.effectiveCost.missCost,
        },
        {
          key: "out",
          label: tr("模型输出", "Model Output"),
          tokens: costSummary.effectiveTotals.outputTokens,
          cost: costSummary.effectiveCost.outputCost,
        },
      ];

      return (
      <>
        {!serverEnabled && (
          <div className={styles.usageDisabledBanner}>
            <span>
              {tr(
                "Token 分桶统计当前已在设置中关闭（仍显示已保存的历史数据）。",
                "Token bucket statistics are currently disabled in Settings (historical data shown)."
              )}
            </span>
            <a className="button sm text" href="#/settings">
              <span>{tr("前往设置开启", "Enable in Settings")}</span>
              <IconArrowUpRight size={13} />
            </a>
          </div>
        )}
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
                ? tr(
                    `全部 ${sessionCountForSummary} 个 Session 累计开销（参考预估）`,
                    `All ${sessionCountForSummary} sessions total (est.)`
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
              {tr("输入 · 输出", "In · Out")} {formatCompactTokens(displayOutput)} · {formatCount(displayCalls)}{" "}
              {tr("次", "calls")}
            </span>
          </div>
        </div>
        {displayHitRate !== undefined && (
          <div className={styles.hitBar} aria-hidden="true">
            <span style={{ width: `${Math.min(100, Math.max(0, displayHitRate * 100))}%` }} />
          </div>
        )}
        <div className={styles.usageControls}>
          <div className="segmented" role="group" aria-label={tr("时间范围", "Time Range")}>
            {(["1h", "24h", "7d", "30d", "all"] as const).map((rangeKey) => (
              <button
                key={rangeKey}
                type="button"
                aria-pressed={usageRange === rangeKey}
                onClick={() => setUsageRange(rangeKey)}
              >
                {rangeKey === "all" ? tr("全部", "All") : rangeKey}
              </button>
            ))}
          </div>
          <div className="segmented" role="group" aria-label={tr("LLM 开销维度", "LLM Cost View")}>
            <button
              type="button"
              aria-pressed={activeUsageMode === "trend"}
              onClick={() => setUsageMode("trend")}
            >
              {tr("Token 趋势", "Tokens")}
            </button>
            <button
              type="button"
              aria-pressed={activeUsageMode === "costTrend"}
              onClick={() => setUsageMode("costTrend")}
            >
              {tr("费用趋势", "Cost")}
            </button>
            <button
              type="button"
              aria-pressed={activeUsageMode === "cost"}
              onClick={() => setUsageMode("cost")}
            >
              {showingAll ? tr("各 Session", "By Session") : tr("分项构成", "Breakdown")}
            </button>
            {developerMode && (
              <button
                type="button"
                aria-pressed={usageMode === "steh"}
                onClick={() => setUsageMode("steh")}
              >
                {tr("STEH", "STEH")}
              </button>
            )}
            <button
              type="button"
              aria-pressed={usageMode === "tokens"}
              onClick={() => setUsageMode("tokens")}
            >
              {tr("实时单次", "Live Calls")}
            </button>
          </div>
        </div>
        {activeUsageMode === "trend" ? (
          <InteractiveAreaChart
            unit="tokens"
            legend={[
              tr(`总 Token (${formatGranularityLabel(bucketMinutes)}桶)`, `Total (${formatGranularityLabel(bucketMinutes)})`),
              tr("缓存命中", "Cache Hit"),
            ]}
            rows={[...costSummary.bucketSeries.tokenRows]}
            dataLabel={tr("Token 分桶消耗", "Bucketed Token Usage")}
            empty={tr(
              "当前时间范围内暂无分桶 Token 数据，启动 Session 执行决策后将异步记录。",
              "No bucketed token data in this time range yet. Data is recorded asynchronously off the main thread."
            )}
            accent="sky"
          />
        ) : activeUsageMode === "costTrend" ? (
          <InteractiveAreaChart
            unit={currencySymbol}
            legend={[
              tr(
                `参考费用 (${formatGranularityLabel(bucketMinutes)}桶)`,
                `Est. Cost (${formatGranularityLabel(bucketMinutes)})`
              ),
            ]}
            rows={[...costSummary.bucketSeries.costRows]}
            dataLabel={tr("分桶预估费用", "Bucketed Est. Cost")}
            empty={tr(
              "当前时间范围内暂无分桶费用数据。",
              "No bucketed cost data in this time range yet."
            )}
            accent="sky"
          />
        ) : activeUsageMode === "cost" ? (
          showingAll ? (
            costSummary.perSession.length === 0 ? (
              <EmptyState
                icon={<IconSparkles size={18} />}
                title={tr("暂无 Session 开销数据", "No Session Usage Yet")}
                description={tr(
                  "创建并启动 Session 后，这里会自动汇总所有 Session 的 Token 用量与参考费用。",
                  "Create and run sessions to see aggregated token usage and estimated costs here."
                )}
              />
            ) : (
              <ul className={styles.costSessionList} aria-label={tr("各 Session LLM 开销汇总", "Per-Session LLM Cost Breakdown")}>
                {costSummary.perSession.slice(0, 8).map((row) => {
                  const share =
                    displayCost > 0
                      ? Math.min(100, Math.max(4, (row.totalCost / displayCost) * 100))
                      : 0;
                  return (
                    <li key={row.sessionKey} className={styles.costSessionRow}>
                      <div className={styles.costSessionHead}>
                        <span className={styles.rowPrimary}>
                          {row.active ? (
                            <a
                              className="mono"
                              href={`${sessionUrl(row.sessionKey)}?tab=usage`}
                            >
                              <strong>{row.sessionKey}</strong>
                            </a>
                          ) : (
                            <strong className="mono">{row.sessionKey}</strong>
                          )}
                          {!row.active && (
                            <Badge tone="neutral">{tr("已删除", "Archived")}</Badge>
                          )}
                        </span>
                        <strong className="mono">
                          {formatCurrency(row.totalCost, costSummary.pricing.currency)}
                        </strong>
                      </div>
                      <div className={styles.costSessionMeta}>
                        <span className="mono">
                          {tr("输入", "In")} {formatCompactTokens(row.inputTokens)}
                          {row.hitRate !== undefined
                            ? tr(`（命中 ${(row.hitRate * 100).toFixed(1)}%）`, ` (hit ${(row.hitRate * 100).toFixed(1)}%)`)
                            : ""}
                        </span>
                        <span className="mono">
                          {tr("输出", "Out")} {formatCompactTokens(row.outputTokens)}
                        </span>
                        <span className="mono">
                          {formatCount(row.callCount)} {tr("次调用", "calls")}
                        </span>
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
          ) : costSummary.effectiveTotals.source === "empty" ? (
            <EmptyState
              icon={<IconSparkles size={18} />}
              title={tr("当前 Session 暂无消耗数据", "No Usage for This Session")}
              description={tr(
                "启动该 Session 并完成模型决策后，这里会展示输入命中、未命中与输出的费用构成。",
                "Start this session to see input hit/miss and output cost breakdown."
              )}
            />
          ) : (
            <ul className={styles.costSessionList} aria-label={tr("当前 Session 费用构成", "Current Session Cost Breakdown")}>
              {currentBreakdownRows.map((row) => {
                const share =
                  displayCost > 0
                    ? Math.min(100, Math.max(3, (row.cost / displayCost) * 100))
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
                      {displayCost > 0 && (
                        <span className="mono">
                          {tr("占比", "Share")} {((row.cost / displayCost) * 100).toFixed(1)}%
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
        ) : activeUsageMode === "steh" ? (
          <>
            {(steh.steaKiloETokPerAction !== undefined ||
              steh.callsPerHourIqm !== undefined ||
              steh.avgRunLength !== undefined ||
              steh.nonActionMegaETokPerHour !== undefined ||
              steh.actionQuality?.stepsPerDispatch !== undefined ||
              steh.subagent !== undefined ||
              steh.epochBalance !== undefined) && (
              <div
                className={styles.metricInline}
                style={{ flexWrap: "wrap", gap: 10, marginBottom: 4 }}
              >
                {steh.steaKiloETokPerAction !== undefined && (
                  <span className="mono muted" style={{ fontSize: 12 }}>
                    STEA {steh.steaKiloETokPerAction.toFixed(2)} k/act
                  </span>
                )}
                {steh.callsPerHourIqm !== undefined && (
                  <span className="mono muted" style={{ fontSize: 12 }}>
                    Calls/h {steh.callsPerHourIqm}
                  </span>
                )}
                {steh.avgRunLength !== undefined && (
                  <span className="mono muted" style={{ fontSize: 12 }}>
                    AvgRL {steh.avgRunLength.toFixed(1)}
                  </span>
                )}
                {steh.nonActionMegaETokPerHour !== undefined && (
                  <span className="mono muted" style={{ fontSize: 12 }}>
                    {tr("无动作", "Idle/Think")} {steh.nonActionMegaETokPerHour.toFixed(2)} M/h
                  </span>
                )}
                {steh.actionQuality?.stepsPerDispatch !== undefined &&
                  steh.actionQuality.stepsPerDispatch > 1 && (
                    <span className="mono muted" style={{ fontSize: 12 }}>
                      {tr("批步", "Steps/disp")} {steh.actionQuality.stepsPerDispatch.toFixed(1)}
                    </span>
                  )}
                {steh.actionQuality?.rejectRate !== undefined &&
                  steh.actionQuality.rejectRate > 0 && (
                    <span className="mono muted" style={{ fontSize: 12 }}>
                      {tr("拒/败", "Reject")} {(steh.actionQuality.rejectRate * 100).toFixed(1)}%
                    </span>
                  )}
                {steh.subagent !== undefined && steh.subagent.eTokShare > 0 && (
                  <span className="mono muted" style={{ fontSize: 12 }}>
                    {tr("子代理", "Subagent")} {(steh.subagent.eTokShare * 100).toFixed(1)}%
                  </span>
                )}
                {steh.epochBalance !== undefined && (
                  <Badge tone={stehBalanceTone(steh.epochBalance.balanceZone)}>
                    CBI {steh.epochBalance.balanceIndex.toFixed(2)} ·{" "}
                    {STEH_BALANCE_ZONE_LABELS[steh.epochBalance.balanceZone]} ·
                    K/K*{" "}
                    {steh.epochBalance.optimalLength > 0
                      ? (
                          steh.epochBalance.observedLength /
                          steh.epochBalance.optimalLength
                        ).toFixed(2)
                      : "—"}
                  </Badge>
                )}
              </div>
            )}
            <InteractiveAreaChart
              unit="M ETok/h"
              legend={[tr("瞬时预估", "Instant"), tr("平均 STEH", "Average STEH")]}
              secondaryLabel={tr("平均 STEH", "Average STEH")}
              rows={steh.rows}
              dataLabel={tr("STEH 速率", "STEH Rate")}
              empty={tr("本次观察尚无模型调用。", "No model calls observed yet.")}
              accent="sky"
            />
          </>
        ) : (
          <InteractiveAreaChart
            unit={tr("输入 token", "input tokens")}
            legend={cacheSplitKnown ? [tr("输入 token", "Input"), tr("缓存命中", "Cache Hit")] : []}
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
            dataLabel={tr("用量数据", "Usage Data")}
            empty={tr("本次观察尚无模型调用。", "No model calls observed yet.")}
            accent="sky"
          />
        )}
        <div className={styles.cardFoot}>
          <span className="muted">
            {tr(
              `异步分桶统计（${formatGranularityLabel(bucketMinutes)}） · 不记录对话原文`,
              `Async buckets (${formatGranularityLabel(bucketMinutes)}) · No prompt logging`
            )}
            {limits?.maxTokensPerHour !== null && limits !== null && !showingAll
              ? ` · ${tr("上限", "Limit")} ${limits.maxTokensPerHour}`
              : ""}
            {developerMode && steh.averageMegaETokPerHour !== undefined
              ? ` · STEH ${tr("平均", "avg")} ${steh.averageMegaETokPerHour.toFixed(2)} M/h`
              : ""}
          </span>
          <div className="toolbar">
            <a className="button sm text" href="#/settings">
              <span>{tr("粒度设置", "Granularity")}</span>
            </a>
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
                  {new Date(item.at).toLocaleTimeString(getLocale())}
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
      <section className="kpi-strip" data-cols="3" aria-label={tr("核心摘要", "Workspace Summary")}>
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
        <section className={`panel ${styles.editor}`} aria-label={tr("布局编辑", "Layout editor")}>
          <label className="field">
            <span>{tr("卡片", "Card")}</span>
            <select
              ref={cardSelect}
              value={selectedCardId}
              onChange={(event) => {
                const card = layout.find((candidate) => candidate.id === event.currentTarget.value);
                if (card) setSelectedCardId(card.id);
              }}
            >
              {layout.map((card) => (
                <option key={card.id} value={card.id}>{cardTitles[card.id]}</option>
              ))}
            </select>
          </label>
          <div className="toolbar" role="group" aria-label={tr("调整卡片顺序", "Reorder card")}>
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
              {tr("前移", "Move Earlier")}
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
              {tr("后移", "Move Later")}
            </button>
          </div>
          <div className={`toolbar ${styles.resizeControls}`} role="group" aria-label={tr("调整卡片宽度", "Resize card")}>
            <button
              type="button"
              className="button sm"
              aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? minSpan) === minSpan}
              onClick={() => resizeCard(-1)}
            >
              {tr("缩窄", "Narrower")}
            </button>
            <button
              type="button"
              className="button sm"
              aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? maxSpan) === maxSpan}
              onClick={() => resizeCard(1)}
            >
              {tr("加宽", "Wider")}
            </button>
            <Badge>
              {tr(
                `${layout.find((card) => card.id === selectedCardId)?.span ?? 0} / 12 列`,
                `${layout.find((card) => card.id === selectedCardId)?.span ?? 0} / 12 cols`
              )}
            </Badge>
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
                  title={tr("拖动调整顺序", "Drag to reorder")}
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
      {quickBackupOpen && selected !== undefined && (
        <QuickBackupModal
          session={state ?? selected}
          onClose={() => setQuickBackupOpen(false)}
          onCompleted={() => {
            sessions.reload();
            detail.reload();
          }}
        />
      )}
      {backupDrawerOpen && selected !== undefined && (
        <SessionBackupDrawer
          session={state ?? selected}
          adapters={adapterEntries}
          onClose={() => setBackupDrawerOpen(false)}
          onChanged={() => {
            sessions.reload();
            detail.reload();
          }}
        />
      )}
    </div>
  );
}

function shortId(at: number): string {
  return new Date(at).toLocaleTimeString(getLocale(), { minute: "2-digit", second: "2-digit" });
}
