import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  PackageLifecycleEventView,
  SessionStateView,
  StehEpochBalanceZone,
} from "@ludens/control-plane/api-types";
import { describeApiError } from "@ludens/console/api/errors";
import { useResource } from "@ludens/console/api/use-resource";
import { InteractiveAreaChart, InteractiveBarChart } from "@ludens/console/charts";
import { useConsole } from "@ludens/console/console-context";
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
} from "@ludens/console/icons";
import {
  MODE_LABELS,
  STEH_BALANCE_ZONE_LABELS,
  liveActivity,
  mergeRuns,
  runDurations,
  sessionPhase,
  stehSummary,
  tokenSummary,
} from "@ludens/console/pages/session-selectors";
import { reduceSessionEvents } from "@ludens/console/stream/session-model";
import { useGapReload } from "@ludens/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludens/console/stream/use-stream";
import { useToast } from "@ludens/console/toast";
import { Badge, EmptyState, PageHeader } from "@ludens/console/ui";
import styles from "./overview.module.css";

const titles = {
  session: "当前 Session",
  adapters: "适配器",
  usage: "Token / 缓存",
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
  const { api, stream, setStreamSession } = useConsole();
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
  useGapReload(stream, () => {
    detail.reload();
    runsRes.reload();
    tracesRes.reload();
    execsRes.reload();
  });

  const runs = mergeRuns(runsRes.data?.items ?? [], live.runs);
  const latestRun = runs[0];
  const finished = runDurations(runs);
  const chronologicalFinished = useMemo(() => [...finished].reverse(), [finished]);
  const latestFinished = finished[0];
  const [usageMode, setUsageMode] = useState<"steh" | "tokens">("steh");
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
        title="尚未创建 Session"
        description="创建第一个自主 Agent Session，开始实时观测认知与世界状态。"
        action={
          <a className="button primary sm" href="#/sessions/new">
            <IconPlus size={14} />
            新建 Session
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
            档案 <span className="mono">{selected.profileId}</span>
          </span>
        </div>
        <div className={styles.sessionDetails}>
          {detail.data?.spec?.brief?.goal !== undefined && (
            <p className={styles.goalLine}>
              <Badge tone="info">初始目标建议</Badge>
              <span>{detail.data.spec.brief.goal.description}</span>
            </p>
          )}
          <p className="muted">
            {latestRun === undefined ? (
              "尚无 Run 记录"
            ) : (
              <>
                最近 Run <code>{latestRun.id}</code> ·{" "}
                {MODE_LABELS[latestRun.reasoningMode ?? ""] ?? "心智未知"} ·{" "}
                {latestRun.modeDecisionSource ?? "来源未知"}
              </>
            )}
          </p>
        </div>
        <div className={`toolbar ${styles.cardFoot}`}>
          <a className="button primary sm" href={sessionUrl(selected.sessionKey)}>
            <span>打开观察台</span>
            <IconArrowUpRight size={13} />
          </a>
          <a className="button sm text" href={`${sessionUrl(selected.sessionKey)}?tab=llm`}>
            <span>LLM 追踪</span>
            <IconArrowUpRight size={13} />
          </a>
        </div>
      </>
    ),
    adapters: (
      <>
        {adapterEntries.length === 0 ? (
          <EmptyState
            icon={<IconPuzzle size={18} />}
            title="目录中没有游戏包"
            description="在控制面挂载游戏包目录后，适配器将在此列出。"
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
            已启用 {enabledAdapterCount} / {adapterEntries.length} 个游戏包
          </span>
          <a className="button sm text" href="#/adapters">
            <span>管理适配器</span>
            <IconArrowUpRight size={13} />
          </a>
        </div>
      </>
    ),
    usage: (
      <>
        <div className={styles.metrics}>
          <div className={styles.metricBlock}>
            <div className={styles.metricInline}>
              <strong className="mono">
                {steh.instantaneousMegaETokPerHour === undefined
                  ? "—"
                  : `${steh.instantaneousMegaETokPerHour.toFixed(2)} M/h`}
              </strong>
              {steh.averageMegaETokPerHour !== undefined ? (
                <span className="delta-pill" data-tone="positive">
                  平均 {steh.averageMegaETokPerHour.toFixed(2)} M/h
                </span>
              ) : steh.available ? (
                <span className="delta-pill" data-tone="neutral">
                  平均待满窗
                </span>
              ) : null}
            </div>
            <span className="muted">STEH 瞬时 / 创建至今平均 (M ETok/h)</span>
          </div>
          <div className={styles.metricBlock}>
            <div className={styles.metricInline}>
              <strong className="mono">{count.format(tokens.observedInput)}</strong>
              {tokens.hitRate !== undefined && (
                <span className="delta-pill" data-tone="positive">
                  命中 {(tokens.hitRate * 100).toFixed(1)}%
                </span>
              )}
            </div>
            <span className="muted">输入 token · 缓存命中率</span>
          </div>
        </div>
        {usageMode === "steh" &&
          (steh.steaKiloETokPerAction !== undefined ||
            steh.callsPerHourIqm !== undefined ||
            steh.avgRunLength !== undefined ||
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
        {tokens.hitRate !== undefined && (
          <div className={styles.hitBar} aria-hidden="true">
            <span style={{ width: `${Math.min(100, Math.max(0, tokens.hitRate * 100))}%` }} />
          </div>
        )}
        <div className={styles.cardFoot} style={{ marginTop: 2, marginBottom: 4 }}>
          <span className="muted" style={{ fontSize: 12 }}>
            每小时上限{" "}
            <span className="mono">
              {limits?.maxTokensPerHour === null || limits === null ? "不设" : limits.maxTokensPerHour}
            </span>
            {tokens.inputUnknown > 0 ? ` · ${tokens.inputUnknown} 次未上报输入` : ""}
          </span>
          <div className="segmented" role="group" aria-label="Token 图表维度">
            <button
              type="button"
              aria-pressed={usageMode === "steh"}
              onClick={() => setUsageMode("steh")}
            >
              STEH 速率
            </button>
            <button
              type="button"
              aria-pressed={usageMode === "tokens"}
              onClick={() => setUsageMode("tokens")}
            >
              单次输入
            </button>
          </div>
        </div>
        {usageMode === "steh" ? (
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
            {steh.available
              ? `STEH 置信：${steh.confidence === "standard" ? "正式" : "收敛中"} (${steh.activeWindows} 活跃窗)`
              : tokens.cacheKnown
                ? "缓存按本次观察调用统计"
                : "缓存字段未全部上报"}
          </span>
          {activeKey !== undefined && (
            <a className="button sm text" href={`${sessionUrl(activeKey)}?tab=llm`}>
              <span>LLM 追踪</span>
              <IconArrowUpRight size={13} />
            </a>
          )}
        </div>
      </>
    ),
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
                  共 {chronologicalFinished.length} 次完成
                </span>
              )}
            </div>
            <span className="muted">最近完成 · {latestFinished?.id ?? "暂无"}</span>
          </div>
        </div>
        <InteractiveBarChart
          unit="秒"
          legend={[]}
          rows={chronologicalFinished.map((run, index) => ({
            id: run.id,
            label: `#${index + 1}`,
            value: run.seconds,
          }))}
          dataLabel="耗时数据"
          empty="暂无已完成的 Run。"
          accent="lavender"
        />
        <div className={styles.cardFoot}>
          <span className="muted mono">
            {latestRun === undefined ? "尚无 Run" : `${latestRun.id} · ${latestRun.status}`}
          </span>
          {activeKey !== undefined && (
            <a className="button sm text" href={sessionUrl(activeKey)}>
              <span>Run 时间线</span>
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
            title="本次观察尚无活动事实"
            description="当所选 Session 触发 Run、执行工具或摄入世界观测时，实时事实会按时间倒序出现。"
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
            <span className="muted">展示最近 {Math.min(activity.length, 8)} 条事实</span>
            <a className="button sm text" href={`${sessionUrl(activeKey)}?tab=events`}>
              <span>查看事件</span>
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
        title="总览"
        description={
          selected === undefined
            ? "尚未选择观察中的 Session"
            : `当前聚焦 ${selected.sessionKey} · 世界 ${selected.worldKey}`
        }
        actions={
          edit ? (
            <>
              <button
                type="button"
                className="button sm"
                onClick={() => {
                  setDraft(defaultLayout);
                  setFeedback("已恢复默认布局草稿。");
                }}
              >
                恢复默认
              </button>
              <button
                type="button"
                className="button sm"
                onClick={() => {
                  restoreEditFocus.current = true;
                  setDraft(null);
                  setFeedback("已取消布局更改。");
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="button primary sm"
                onClick={() => {
                  try {
                    localStorage.setItem(layoutKey, JSON.stringify({ version: 1, cards: draft }));
                    setFeedback("已保存布局。");
                    toast.push("已保存布局偏好", "positive");
                  } catch {
                    setFeedback("布局已更新。浏览器存储不可用，刷新后将恢复已保存的布局。");
                  }
                  setSaved(draft);
                  restoreEditFocus.current = true;
                  setDraft(null);
                }}
              >
                保存布局
              </button>
            </>
          ) : (
            <>
              {items.length > 0 && (
                <select
                  aria-label="选择观察的 Session"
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
                <span>编辑布局</span>
              </button>
              <a className="button primary sm" href="#/sessions/new">
                <IconPlus size={14} />
                <span>新建 Session</span>
              </a>
            </>
          )
        }
      />

      {/* Unified Horizontal 4-Metric KPI Strip */}
      <section className="kpi-strip" aria-label="控制台核心摘要">
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconActivity size={14} />
            <span>活动 Session</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{runningCount}</strong>
            <span className="delta-pill" data-tone={runningCount > 0 ? "positive" : "neutral"}>
              / {items.length} 总计
            </span>
          </div>
          <span className="kpi-cell-sub">{enabledAdapterCount} 个已启用游戏适配器</span>
        </div>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconBrain size={14} />
            <span>焦点 Session 状态</span>
          </div>
          <div className={styles.statBadgeRow}>
            <Badge tone={phase.tone} dot live={state?.phase === "running"}>
              {selected === undefined ? "未选择" : phase.label}
            </Badge>
            {latestRun?.reasoningMode !== undefined && (
              <Badge tone="info">
                {MODE_LABELS[latestRun.reasoningMode] ?? latestRun.reasoningMode}
              </Badge>
            )}
          </div>
          <span className="kpi-cell-sub mono">
            {selected?.sessionKey ?? "无焦点 Session"}
          </span>
        </div>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconSparkles size={14} />
            <span>观察输入 Token</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">{count.format(tokens.observedInput)}</strong>
            {tokens.hitRate !== undefined && (
              <span className="delta-pill" data-tone="positive">
                命中 {(tokens.hitRate * 100).toFixed(1)}%
              </span>
            )}
          </div>
          <span className="kpi-cell-sub">
            {steh.averageMegaETokPerHour !== undefined
              ? `创建至今平均 STEH ${steh.averageMegaETokPerHour.toFixed(2)} M/h`
              : tokens.hitRate === undefined
                ? "缓存命中率未知"
                : "本次观察缓存统计"}
          </span>
        </div>
        <div className="kpi-cell">
          <div className="kpi-cell-head">
            <IconClock size={14} />
            <span>最近 Run 耗时</span>
          </div>
          <div className="kpi-cell-val">
            <strong className="mono">
              {latestFinished === undefined ? "—" : `${latestFinished.seconds.toFixed(1)} s`}
            </strong>
            <span className="delta-pill" data-tone="info">
              {runs.length} 次 Run
            </span>
          </div>
          <span className="kpi-cell-sub mono">
            {latestFinished?.id ?? "暂无已完成 Run"}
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
                <h2>{titles[id]}</h2>
              </div>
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
