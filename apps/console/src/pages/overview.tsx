import { useEffect, useRef, useState, type CSSProperties } from "react"
import {
  exampleCacheRate, exampleRuns as runs, exampleRunStatus, exampleSessionStates, exampleTokenUsage, type SessionPreview,
} from "@ludens/console/examples"
import { Badge, PageHeader } from "@ludens/console/ui"
import styles from "./overview.module.css"

const titles = {
  session: "当前 Session",
  adapters: "适配器",
  usage: "Token / 缓存",
  latency: "Run 耗时",
  activity: "最近活动",
}

type CardId = keyof typeof titles
type Layout = { id: CardId; span: number }[]

const defaultLayout: Layout = [
  { id: "session", span: 7 },
  { id: "adapters", span: 5 },
  { id: "usage", span: 7 },
  { id: "latency", span: 5 },
  { id: "activity", span: 12 },
]
const layoutKey = "ludens.console.overview"
const dragType = "application/x-ludens-overview-card"
const minSpan = 4
const maxSpan = 12
const sessionUrl = "#/sessions/brave-fox"

function readLayout() {
  try {
    const stored = localStorage.getItem(layoutKey)
    if (!stored) return defaultLayout
    const preference: unknown = JSON.parse(stored)
    if (
      !preference ||
      typeof preference !== "object" ||
      !("version" in preference) ||
      preference.version !== 1 ||
      !("cards" in preference) ||
      !Array.isArray(preference.cards)
    ) return defaultLayout

    const layout = new Map<CardId, Layout[number]>()
    const entries: unknown[] = preference.cards
    entries.forEach(entry => {
      if (!entry || typeof entry !== "object" || !("id" in entry) || !("span" in entry)) return
      const card = defaultLayout.find(candidate => candidate.id === entry.id)
      if (
        !card ||
        layout.has(card.id) ||
        typeof entry.span !== "number" ||
        !Number.isInteger(entry.span) ||
        entry.span < minSpan ||
        entry.span > maxSpan
      ) return
      layout.set(card.id, { id: card.id, span: entry.span })
    })
    return [...layout.values(), ...defaultLayout.filter(card => !layout.has(card.id))]
  } catch {
    return defaultLayout
  }
}

const finishedRuns = runs.flatMap(run => run.duration === null ? [] : [{ ...run, duration: run.duration }])
const latestRun = runs.at(-1)!
const latestFinished = finishedRuns.at(-1)!
const count = new Intl.NumberFormat("zh-CN")

function RunChart({ kind }: { kind: "usage" | "latency" }) {
  const usage = kind === "usage"
  const unit = usage ? "输入 token" : "秒"
  const rows = usage
    ? runs.map(run => ({
      id: run.id,
      value: run.input,
      hit: run.hits,
      miss: run.input - run.hits,
    }))
    : finishedRuns.map(run => ({ id: run.id, value: run.duration, hit: run.duration, miss: 0 }))
  const max = usage ? 2000 : 10

  return (
    <>
      <div className={styles.legend}>
        <span>{unit}</span>
        {usage && <>
          <span><i className={styles.hitKey} aria-hidden="true" />缓存命中</span>
          <span><i className={styles.missKey} aria-hidden="true" />缓存未命中</span>
        </>}
      </div>
      <div className={styles.chart} aria-hidden="true">
        <div className={styles.ticks}>
          <span>{count.format(max)}</span>
          <span>{count.format(max / 2)}</span>
          <span>0</span>
        </div>
        <div className={styles.bars}>
          {rows.map(row => (
            <div className={styles.column} key={row.id}>
              <div className={styles.barTrack} title={usage ? `${row.id} · ${row.value} token` : `${row.id} · ${row.value} 秒`}>
                <span className={styles.hit} style={{ height: `${row.hit / max * 100}%` }} />
                {usage && <span className={styles.miss} style={{ height: `${row.miss / max * 100}%` }} />}
              </div>
              <span className={styles.runTick}>{row.id}</span>
            </div>
          ))}
        </div>
      </div>
      <details className={styles.chartDetails}>
        <summary>查看{usage ? "用量" : "耗时"}数据</summary>
        <div className="table-scroll">
          <table className="data-table" aria-label={usage ? "按 Run 的 Token 与缓存" : "已完成 Run 的耗时"}>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">{unit}</th>
                {usage && <><th scope="col">缓存命中</th><th scope="col">缓存未命中</th></>}
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.id}>
                  <th scope="row">{row.id}</th>
                  <td>{count.format(row.value)}</td>
                  {usage && <><td>{count.format(row.hit)}</td><td>{count.format(row.miss)}</td></>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  )
}

export function OverviewPage({ session }: { session: SessionPreview }) {
  const [saved, setSaved] = useState(readLayout)
  const [draft, setDraft] = useState<Layout | null>(null)
  const [selectedId, setSelectedId] = useState<CardId>("session")
  const [feedback, setFeedback] = useState("")
  const editButton = useRef<HTMLButtonElement>(null)
  const cardSelect = useRef<HTMLSelectElement>(null)
  const restoreEditFocus = useRef(false)
  const editing = draft !== null
  const layout = draft ?? saved
  const selectedIndex = layout.findIndex(card => card.id === selectedId)
  const selected = layout[selectedIndex]!
  const state = exampleSessionStates[session.state]

  useEffect(() => {
    if (editing) {
      cardSelect.current?.focus()
    } else if (restoreEditFocus.current) {
      restoreEditFocus.current = false
      editButton.current?.focus()
    }
  }, [editing])

  function moveCard(from: number, to: number) {
    if (!draft || from < 0 || to < 0 || to >= draft.length || from === to) return
    const next = [...draft]
    const [card] = next.splice(from, 1)
    if (!card) return
    next.splice(to, 0, card)
    setDraft(next)
    setSelectedId(card.id)
    setFeedback(`${titles[card.id]}移到第 ${to + 1} 位。`)
  }

  function resizeCard(change: number) {
    if (!draft) return
    const span = selected.span + change
    if (span < minSpan || span > maxSpan) return
    setDraft(draft.map(card => card.id === selectedId ? { ...card, span } : card))
    setFeedback(`${titles[selectedId]}宽度为 ${span} 列。`)
  }

  const cards = {
    session: <>
      <div className={styles.session}>
        <strong>brave-fox</strong>
        <Badge tone={state.tone} dot>{state.label}</Badge>
      </div>
      <div className={styles.sessionMeta}>
        <span className="mono">gridworld</span><span aria-hidden="true">·</span><span className="mono">grid-lab-01</span>
      </div>
      <p className="muted"><span className="mono">Run {latestRun.id}</span> · 快速心智 · 事件建议</p>
      <a className={`button text ${styles.cardLink}`} href={sessionUrl}>打开观察台 <span aria-hidden="true">↗</span></a>
    </>,
    adapters: <>
      <ul className={styles.rows}>
        <li><span><strong>Gridworld</strong> <span className="muted mono">1.2.0</span></span><Badge tone="positive">已启用</Badge></li>
        <li><span><strong>Minecraft</strong> <span className="muted mono">0.4.0</span></span><Badge>可安装</Badge></li>
      </ul>
      <a className={`button text ${styles.cardLink}`} href="#/adapters">管理适配器 <span aria-hidden="true">↗</span></a>
    </>,
    usage: <>
      <div className={styles.metrics}>
        <p><strong>{count.format(exampleTokenUsage)}</strong> <span className="muted">/ 30,000 token · 本小时</span></p>
        <p><strong>{exampleCacheRate}%</strong> <span className="muted">最近调用缓存命中</span></p>
      </div>
      <RunChart kind="usage" />
      <div className={styles.cardFoot}>
        <span className="muted">本小时费用估算 <span className="mono">$0.12</span></span>
        <a className="button text" href={`${sessionUrl}?tab=llm`}>LLM 追踪 <span aria-hidden="true">↗</span></a>
      </div>
    </>,
    latency: <>
      <div className={styles.metrics}>
        <p><strong>{latestFinished.duration} s</strong> <span className="muted">最近完成 · {latestFinished.id}</span></p>
      </div>
      <RunChart kind="latency" />
      <div className={styles.cardFoot}>
        <span className="muted"><span className="mono">{latestRun.id}</span> {exampleRunStatus(session)}</span>
        <a className="button text" href={sessionUrl}>Run 时间线 <span aria-hidden="true">↗</span></a>
      </div>
    </>,
    activity: <>
      <ul className={styles.rows}>
        <li><span><span className="mono">#42</span> Run 已开始</span><time className="muted mono">14:32:12</time></li>
        <li><span><span className="mono">exec-17</span> 位置变化已观测</span><time className="muted mono">14:32:11</time></li>
      </ul>
      <a className={`button text ${styles.cardLink}`} href={`${sessionUrl}?tab=events`}>查看事件 <span aria-hidden="true">↗</span></a>
    </>,
  }

  return (
    <div className={styles.overview}>
      <PageHeader
        title="总览"
        description="brave-fox · 本地示例数据"
        actions={editing
          ? <>
            <button type="button" className="button" onClick={() => {
              setDraft(defaultLayout)
              setFeedback("已恢复默认布局草稿。")
            }}>恢复默认</button>
            <button type="button" className="button" onClick={() => {
              restoreEditFocus.current = true
              setDraft(null)
              setFeedback("已取消布局更改。")
            }}>取消</button>
            <button type="button" className="button primary" onClick={() => {
              try {
                localStorage.setItem(layoutKey, JSON.stringify({ version: 1, cards: draft }))
                setFeedback("已保存布局。")
              } catch {
                setFeedback("布局已更新。浏览器存储不可用，刷新后将恢复已保存的布局。")
              }
              setSaved(draft)
              restoreEditFocus.current = true
              setDraft(null)
            }}>保存布局</button>
          </>
          : <>
            <button ref={editButton} type="button" className="button" onClick={() => {
              setDraft(saved)
              setFeedback("")
            }}>编辑布局</button>
            <a className="button primary" href="#/sessions/new">新建 Session</a>
          </>}
      />
      {editing && (
        <section className={`panel ${styles.editor}`} aria-label="布局编辑">
          <label className="field">
            <span>卡片</span>
            <select ref={cardSelect} value={selectedId} onChange={event => {
              const card = layout.find(candidate => candidate.id === event.currentTarget.value)
              if (card) setSelectedId(card.id)
            }}>
              {layout.map(card => <option key={card.id} value={card.id}>{titles[card.id]}</option>)}
            </select>
          </label>
          <div className="toolbar" role="group" aria-label="调整卡片顺序">
            <button type="button" className="button" aria-disabled={selectedIndex === 0} onClick={() => moveCard(selectedIndex, selectedIndex - 1)}>前移</button>
            <button type="button" className="button" aria-disabled={selectedIndex === layout.length - 1} onClick={() => moveCard(selectedIndex, selectedIndex + 1)}>后移</button>
          </div>
          <div className={`toolbar ${styles.resizeControls}`} role="group" aria-label="调整卡片宽度">
            <button type="button" className="button" aria-disabled={selected.span === minSpan} onClick={() => resizeCard(-1)}>缩窄</button>
            <button type="button" className="button" aria-disabled={selected.span === maxSpan} onClick={() => resizeCard(1)}>加宽</button>
            <span className="muted mono">{selected.span} 列</span>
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
            data-selected={editing && id === selectedId}
            onDragOver={event => {
              if (!editing || !event.dataTransfer.types.includes(dragType)) return
              event.preventDefault()
              event.dataTransfer.dropEffect = "move"
            }}
            onDrop={event => {
              if (!editing || !event.dataTransfer.types.includes(dragType)) return
              event.preventDefault()
              const source = event.dataTransfer.getData(dragType)
              moveCard(layout.findIndex(card => card.id === source), index)
            }}
          >
            <header className={styles.cardHeading}>
              <h2>{titles[id]}</h2>
              {editing && <span
                className={styles.grip}
                aria-hidden="true"
                draggable
                title="拖动调整顺序"
                onDragStart={event => {
                  event.dataTransfer.effectAllowed = "move"
                  event.dataTransfer.setData(dragType, id)
                  setSelectedId(id)
                }}
              >⠿</span>}
            </header>
            {cards[id]}
          </article>
        ))}
      </div>
    </div>
  )
}
