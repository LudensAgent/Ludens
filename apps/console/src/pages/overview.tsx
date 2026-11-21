import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  PackageLifecycleEventView,
  SessionStateView,
} from "@ludens/control-plane/api-types";
import { describeApiError } from "@ludens/console/api/errors";
import { useResource } from "@ludens/console/api/use-resource";
import { useConsole } from "@ludens/console/console-context";
import {
  liveActivity,
  mergeRuns,
  runDurations,
  sessionPhase,
  tokenSummary,
} from "@ludens/console/pages/session-selectors";
import { reduceSessionEvents } from "@ludens/console/stream/session-model";
import { useGapReload } from "@ludens/console/stream/use-gap-reload";
import { useStreamSnapshot } from "@ludens/console/stream/use-stream";
import { Badge, PageHeader } from "@ludens/console/ui";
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

const modeLabels: Readonly<Record<string, string>> = {
  fast: "快速心智",
  deliberate: "深度心智",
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

function ChartFrame({
  unit,
  legend,
  rows,
  dataLabel,
  empty,
}: {
  readonly unit: string;
  readonly legend: readonly string[];
  readonly rows: readonly {
    readonly id: string;
    readonly label?: string;
    readonly value: number;
    readonly hit?: number;
    readonly miss?: number;
  }[];
  readonly dataLabel: string;
  readonly empty: string;
}) {
  const max = Math.max(...rows.map((row) => row.value), 1);
  return (
    <>
      <div className={styles.legend}>
        <span>{unit}</span>
        {legend.map((item, index) => (
          <span key={item} className={styles.legendItem}>
            <span
              className={index === 0 ? styles.hitKey : styles.missKey}
              aria-hidden="true"
            />
            {item}
          </span>
        ))}
      </div>
      {rows.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <div className={styles.chart} aria-hidden="true">
          <div className={styles.ticks}>
            <span>{count.format(max)}</span>
            <span>{count.format(max / 2)}</span>
            <span>0</span>
          </div>
          <div className={styles.bars}>
            {rows.map((row) => (
              <div className={styles.column} key={row.id}>
                <div className={styles.barTrack} title={`${row.id} · ${row.value}`}>
                  <span className={styles.hit} style={{ height: `${(row.hit ?? row.value) / max * 100}%` }} />
                  {row.miss !== undefined && <span className={styles.miss} style={{ height: `${row.miss / max * 100}%` }} />}
                </div>
                <span className={styles.runTick}>{row.label ?? row.id}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      <details className={styles.chartDetails}>
        <summary>查看{dataLabel}</summary>
        <div className="table-scroll">
          <table className="data-table" aria-label={dataLabel}>
            <thead>
              <tr>
                <th scope="col">样本</th><th scope="col">{unit}</th>
                {legend.length > 0 && <><th scope="col">命中</th><th scope="col">未命中</th></>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row">
                    {row.label === undefined ? row.id : `${row.label} · ${row.id}`}
                  </th>
                  <td>{count.format(row.value)}</td>
                  {legend.length > 0 && <><td>{row.hit === undefined ? "未知" : count.format(row.hit)}</td><td>{row.miss === undefined ? "未知" : count.format(row.miss)}</td></>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

export function OverviewPage() {
  const { api, stream, setStreamSession } = useConsole();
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
  useGapReload(stream, () => {
    detail.reload();
    runsRes.reload();
  });

  const runs = mergeRuns(runsRes.data?.items ?? [], live.runs);
  const latestRun = runs[0];
  const finished = runDurations(runs);
  const latestFinished = finished[0];
  const tokens = tokenSummary(live.modelCalls);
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
  const limits = detail.data?.limits ?? null;
  const phase = sessionPhase(state?.phase ?? "unknown");
  const adapterEntries = adapters.data?.items ?? [];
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
    const selected = layout.find((card) => card.id === selectedCardId);
    if (!selected) return;
    const span = selected.span + change;
    if (span < minSpan || span > maxSpan) return;
    setDraft(draft.map((card) => card.id === selectedCardId ? { ...card, span } : card));
    setFeedback(`${titles[selectedCardId]}宽度为 ${span} 列。`);
  }

  const cards = {
    session: selected === undefined ? (
      <div className="stack">
        <p className="muted">尚未创建 Session。</p>
        <a className={`button primary ${styles.cardLink}`} href="#/sessions/new">新建 Session</a>
      </div>
    ) : (
      <>
        <div className={styles.session}>
          <strong>{selected.sessionKey}</strong>
          <Badge tone={phase.tone} dot live={state?.phase === "running"}>{phase.label}</Badge>
        </div>
        <div className={styles.sessionMeta}>
          <span className="mono">{selected.packageId}</span><span aria-hidden="true">·</span><span className="mono">{selected.worldKey}</span>
        </div>
        <p className="muted">档案 <span className="mono">{selected.profileId}</span>{detail.data?.spec?.brief?.goal === undefined ? "" : " · 有初始目标建议"}</p>
        <p className="muted">
          {latestRun === undefined
            ? "尚无 Run"
            : <><span className="mono">Run {latestRun.id}</span> · {modeLabels[latestRun.reasoningMode ?? ""] ?? "心智未知"} · {latestRun.modeDecisionSource ?? "来源未知"}</>}
        </p>
        <div className={`toolbar ${styles.cardFoot}`}>
          <a className="button primary sm" href={sessionUrl(selected.sessionKey)}>打开观察台 ↗</a>
          <a className="button sm text" href={`${sessionUrl(selected.sessionKey)}?tab=llm`}>LLM 追踪</a>
        </div>
      </>
    ),
    adapters: <>
      {adapterEntries.length === 0 ? (
        <p className="muted">目录中没有游戏包。</p>
      ) : (
        <ul className={styles.rows}>
          {adapterEntries.slice(0, 5).map((entry) => {
            const active = lifecycle.get(entry.packageId);
            return (
              <li key={entry.packageId}>
                <span><strong>{entry.gameId}</strong> <span className="muted mono">{entry.packageVersion}</span></span>
                <Badge tone={entry.state === "enabled" ? "positive" : entry.state.includes("failed") ? "critical" : "neutral"}>
                  {active === undefined || active.status === "completed" ? entry.state : `${active.kind} ${active.status}`}
                </Badge>
              </li>
            );
          })}
        </ul>
      )}
      <a className={`button text ${styles.cardLink}`} href="#/adapters">管理适配器 <span aria-hidden="true">↗</span></a>
    </>,
    usage: <>
      <div className={styles.metrics}>
        <p><strong>{count.format(tokens.observedInput)}</strong> <span className="muted">输入 token · 本次观察</span></p>
        <p>
          <strong>{tokens.hitRate === undefined ? "未知" : `${(tokens.hitRate * 100).toFixed(1)}%`}</strong>
          <span className="muted"> 本次观察缓存命中率</span>
        </p>
      </div>
      <p className="muted">
        部署每小时 token 上限 {limits?.maxTokensPerHour === null || limits === null ? "不设" : limits.maxTokensPerHour} · 与本次观察用量分开展示
        {tokens.inputUnknown > 0 ? ` · ${tokens.inputUnknown} 次调用未上报输入 token` : ""}
      </p>
      <ChartFrame
        unit="输入 token"
        legend={tokens.cacheKnown ? ["缓存命中", "缓存未命中"] : []}
        rows={tokens.samples.flatMap((sample) =>
          sample.input === undefined
            ? []
            : [{
                id: String(sample.id),
                label: shortId(sample.at),
                value: sample.input,
                hit: tokens.cacheKnown ? sample.cacheRead : undefined,
                miss: tokens.cacheKnown ? sample.cacheMiss : undefined,
              }]
        )}
        dataLabel="用量数据"
        empty="本次观察尚无模型调用。"
      />
      <div className={styles.cardFoot}>
        <span className="muted">{tokens.cacheKnown ? "缓存按本次观察调用统计" : "缓存字段未全部上报"} · 费用估算 · 暂无费用数据</span>
        {activeKey !== undefined && <a className="button text" href={`${sessionUrl(activeKey)}?tab=llm`}>LLM 追踪 <span aria-hidden="true">↗</span></a>}
      </div>
    </>,
    latency: <>
      <div className={styles.metrics}>
        <p><strong>{latestFinished === undefined ? "—" : `${latestFinished.seconds.toFixed(1)} s`}</strong> <span className="muted">最近完成 · {latestFinished?.id ?? "暂无"}</span></p>
      </div>
      <ChartFrame
        unit="秒"
        legend={[]}
        rows={finished.map((run, index) => ({
          id: run.id,
          label: `#${finished.length - index}`,
          value: run.seconds,
        }))}
        dataLabel="耗时数据"
        empty="暂无已完成的 Run。"
      />
      <div className={styles.cardFoot}>
        <span className="muted">{latestRun === undefined ? "尚无 Run" : `${latestRun.id} ${latestRun.status}`}</span>
        {activeKey !== undefined && <a className="button text" href={sessionUrl(activeKey)}>Run 时间线 <span aria-hidden="true">↗</span></a>}
      </div>
    </>,
    activity: <>
      {activity.length === 0 ? (
        <p className="muted">本次观察尚无活动事实。</p>
      ) : (
        <ul className={styles.rows}>
          {activity.slice(0, 6).map((item) => (
            <li key={item.key}>
              <span><span className="muted">{item.source}</span> · {item.text}</span>
              <time className="muted mono">{new Date(item.at).toLocaleTimeString("zh-CN")}</time>
            </li>
          ))}
        </ul>
      )}
      {activeKey !== undefined && <a className={`button text ${styles.cardLink}`} href={`${sessionUrl(activeKey)}?tab=events`}>查看事件 <span aria-hidden="true">↗</span></a>}
    </>,
  };

  return (
    <div className={`${styles.overview} view-enter`}>
      <PageHeader
        title="总览"
        description={selected === undefined ? "尚未选择 Session" : `${selected.sessionKey} · ${selected.worldKey}`}
        actions={edit ? (
          <>
            <button type="button" className="button" onClick={() => {
              setDraft(defaultLayout);
              setFeedback("已恢复默认布局草稿。");
            }}>恢复默认</button>
            <button type="button" className="button" onClick={() => {
              restoreEditFocus.current = true;
              setDraft(null);
              setFeedback("已取消布局更改。");
            }}>取消</button>
            <button type="button" className="button primary" onClick={() => {
              try {
                localStorage.setItem(layoutKey, JSON.stringify({ version: 1, cards: draft }));
                setFeedback("已保存布局。");
              } catch {
                setFeedback("布局已更新。浏览器存储不可用，刷新后将恢复已保存的布局。");
              }
              setSaved(draft);
              restoreEditFocus.current = true;
              setDraft(null);
            }}>保存布局</button>
          </>
        ) : (
          <>
            {items.length > 0 && (
              <select
                aria-label="选择观察的 Session"
                value={activeKey ?? ""}
                onChange={(event) => setSelectedKey(event.currentTarget.value)}
              >
                {items.map((session) => (
                  <option key={session.sessionKey} value={session.sessionKey}>{session.sessionKey}</option>
                ))}
              </select>
            )}
            <button ref={editButton} type="button" className="button" onClick={() => {
              setDraft(saved);
              setFeedback("");
            }}>编辑布局</button>
            <a className="button primary" href="#/sessions/new">新建 Session</a>
          </>
        )}
      />
      {sessions.error !== undefined && <p className="note" role="alert">{describeApiError(sessions.error)}</p>}
      {adapters.error !== undefined && <p className="note" role="alert">{describeApiError(adapters.error)}</p>}
      {detail.error !== undefined && <p className="note" role="alert">{describeApiError(detail.error)}</p>}
      {edit && (
        <section className={`panel ${styles.editor}`} aria-label="布局编辑">
          <label className="field">
            <span>卡片</span>
            <select ref={cardSelect} value={selectedCardId} onChange={(event) => {
              const card = layout.find((candidate) => candidate.id === event.currentTarget.value);
              if (card) setSelectedCardId(card.id);
            }}>
              {layout.map((card) => <option key={card.id} value={card.id}>{titles[card.id]}</option>)}
            </select>
          </label>
          <div className="toolbar" role="group" aria-label="调整卡片顺序">
            <button type="button" className="button" aria-disabled={layout.findIndex((card) => card.id === selectedCardId) === 0} onClick={() => moveCard(layout.findIndex((card) => card.id === selectedCardId), layout.findIndex((card) => card.id === selectedCardId) - 1)}>前移</button>
            <button type="button" className="button" aria-disabled={layout.findIndex((card) => card.id === selectedCardId) === layout.length - 1} onClick={() => moveCard(layout.findIndex((card) => card.id === selectedCardId), layout.findIndex((card) => card.id === selectedCardId) + 1)}>后移</button>
          </div>
          <div className={`toolbar ${styles.resizeControls}`} role="group" aria-label="调整卡片宽度">
            <button type="button" className="button" aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? minSpan) === minSpan} onClick={() => resizeCard(-1)}>缩窄</button>
            <button type="button" className="button" aria-disabled={(layout.find((card) => card.id === selectedCardId)?.span ?? maxSpan) === maxSpan} onClick={() => resizeCard(1)}>加宽</button>
            <span className="muted mono">{layout.find((card) => card.id === selectedCardId)?.span ?? 0} 列</span>
          </div>
        </section>
      )}
      <p role="status" className={styles.feedback}>{feedback}</p>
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
              <h2>{titles[id]}</h2>
              {edit && <span
                className={styles.grip}
                aria-hidden="true"
                draggable
                title="拖动调整顺序"
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData(dragType, id);
                  setSelectedCardId(id);
                }}
              >⠿</span>}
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
