import { useConsole } from "@ludens/console/console-context";
import { Badge, PageHeader } from "@ludens/console/ui";
import {
  exampleCacheRate, exampleProfiles, exampleRuns, exampleRunStatus, exampleSessionStates, exampleTokenUsage,
  memoryLabels, type SessionPreview,
} from "@ludens/console/examples";
import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import styles from "./sessions.module.css";

const exampleSession = "#/sessions/brave-fox";
const steps = ["档案与适配器", "连接与世界", "建议与上限", "确认"];
const tabs = [
  ["overview", "概览"], ["skills", "技能"], ["events", "事件"], ["llm", "LLM 追踪"], ["timeline", "时间线"],
];
const runs = [
  { id: "42", time: "14:32:12", mode: "快速", source: "事件建议", sourceId: "event_suggestion", trigger: "execution_completed", output: "我会先查看当前位置附近的格子。", input: "读取周边的最新观测，执行结束事件已进入上下文。", memory: 312, world: 148 },
  { id: "41", time: "14:31:48", mode: "深度", source: "Agent 请求", sourceId: "agent_request", trigger: "heartbeat", output: "我先走一格确认边界。", input: "当前观测记录显示下一格可通行。", memory: 312, world: 144 },
  { id: "40", time: "14:30:00", mode: "快速", source: "默认", sourceId: "default", trigger: "heartbeat", output: "当前观测不足以确认边界，我会在下一次 Run 复核。", input: "接收到 Driver 心跳，当前世界摘要仍可用。", memory: 260, world: 138 },
];
const evidence = {
  latest: ["调度器 · 14:32:13.081", "适配器 · 14:32:13.120", "等待适配器报告", "等待世界观测"],
  previous: ["调度器 · 14:31:56.018", "适配器 · 14:31:56.052", "适配器 · 14:32:11.008", "世界模型 · 14:32:11.284"],
};

function DataTable({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return <div className="table-scroll">
    <table className="data-table">
      <thead><tr>{headers.map(header => <th key={header} scope="col">{header}</th>)}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index}>{row.map((value, column) => <td key={column}>{value}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}

export function SessionsPage({ session }: { session: SessionPreview }) {
  const state = exampleSessionStates[session.state];
  return <div className="stack">
    <PageHeader title="Session" description="查看当前状态、所属世界和最近运行。" actions={<a className="button primary" href="#/sessions/new">新建 Session</a>} />
    <section className="panel" aria-label="Session 列表">
      <DataTable headers={["档案 / Session", "适配器", "世界标识", "状态", "最近 Run"]} rows={[
        [<a className="mono" href={exampleSession}>brave-fox ↗</a>, <code>gridworld</code>, <code>grid-lab-01</code>, <Badge tone={state.tone} dot>{state.label}</Badge>, <code>#42 · 14:32:12</code>],
      ]} />
    </section>
  </div>;
}

export function NewSessionPage() {
  const [step, setStep] = useState(0);
  const [result, setResult] = useState<"created" | "started">();
  const [draft, setDraft] = useState({ profile: "brave-fox", world: "grid-lab-01", mode: "sandbox", objective: "", notes: "", runs: "120", tokens: "30000", failures: "5", heartbeat: "120", reflexes: false });
  const [worldError, setWorldError] = useState("");
  const profile = exampleProfiles.find(item => item.id === draft.profile) ?? exampleProfiles[0];
  const shared = profile.memoryScope === "shared_across_worlds";
  const limits = [["runs", "每小时 Run 上限", 1], ["tokens", "每小时 token 上限", 1], ["failures", "连续失败上限", 1], ["heartbeat", "空闲心跳间隔（秒）", 0]] as const;
  const forward = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (step === 1) {
      const key = draft.world;
      const invalidKey = key.length > 128 || /[/\\:\u0000-\u001f]|[. ]$/u.test(key)
        || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/iu.test(key);
      if (!key || invalidKey) {
        setWorldError(!key ? "请填写世界标识。" : "世界标识最多 128 字符，请避开路径分隔符、保留名称和末尾的句点或空格。");
        event.currentTarget.querySelector<HTMLInputElement>("#world-key")?.focus();
        return;
      }
    }
    if (step < steps.length - 1) setStep(step + 1);
  };

  return <div className="stack">
    <a className={styles.back} href="#/sessions">← Session 列表</a>
    <PageHeader title="新建 Session" description="选择档案、连接世界并设置运行约束。" />
    <ol className={styles.steps} aria-label="新建进度">{steps.map((label, index) => <li key={label} aria-current={index === step ? "step" : undefined}><span>{index + 1}</span>{label}</li>)}</ol>
    {result ? <section className={`panel stack ${styles.wizard}`} aria-label="示例结果">
      <h2>{result === "started" ? "已演示创建并启动" : "已演示创建"}</h2>
      <p role="status">这是本地演示，控制面没有接收请求。所选档案 <code>{draft.profile}</code>，世界 <code>{draft.world}</code>。</p>
      <div className="toolbar"><a className="button primary" href={exampleSession}>打开示例观察台</a><button className="button" type="button" onClick={() => setResult(undefined)}>返回配置</button></div>
    </section> : <form className={`panel stack ${styles.wizard}`} onSubmit={forward}>
      <h2>{steps[step]}</h2>
      {step === 0 && <div className="form-grid">
        <label className="field">Agent 档案<select value={draft.profile} onChange={event => setDraft({ ...draft, profile: event.currentTarget.value })}>{exampleProfiles.map(item => <option key={item.id}>{item.id}</option>)}</select><small className="muted">{memoryLabels[profile.memoryScope]}</small></label>
        <label className="field">适配器<select defaultValue="gridworld"><option value="gridworld">Gridworld · 已启用</option><option value="minecraft" disabled>Minecraft · 未启用</option></select></label>
      </div>}
      {step === 1 && <div className="form-grid">
        <label className="field">连接模式<select value={draft.mode} onChange={event => setDraft({ ...draft, mode: event.currentTarget.value })}><option value="sandbox">本地沙盒</option><option value="fixture">固定测试场景</option></select><small className="muted">Gridworld 连接参数示例</small></label>
        <label className="field">世界标识 <code>worldKey</code><input id="world-key" required value={draft.world} aria-invalid={Boolean(worldError)} aria-describedby={worldError ? "world-help world-error" : "world-help"} onInvalid={() => setWorldError("请填写世界标识。")} onChange={event => {
          setDraft({ ...draft, world: event.currentTarget.value });
          setWorldError("");
        }} /><small id="world-help" className="muted">{shared ? "世界标识仍用于识别世界。同一档案的世界共用记忆分区。" : "同一档案和世界请沿用相同的标识，以延续记忆。"}</small>{worldError && <small className={styles.fieldError} id="world-error" role="alert">{worldError}</small>}</label>
      </div>}
      {step === 2 && <div className="stack">
        <div className="form-grid">
          <label className="field">初始目标（可选）<textarea rows={2} value={draft.objective} onChange={event => setDraft({ ...draft, objective: event.currentTarget.value })} /><small className="muted">Agent 可采纳、修改或放弃这项建议。</small></label>
          <label className="field">备注（可选）<textarea rows={2} value={draft.notes} onChange={event => setDraft({ ...draft, notes: event.currentTarget.value })} /></label>
          {limits.map(([key, label, minimum]) => <label className="field" key={key}>{label}<input type="number" min={minimum} step={1} required value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.currentTarget.value })} />{key === "heartbeat" && <small className="muted">0 表示关闭。</small>}</label>)}
          <label className="field">技能命名空间授权<input readOnly value="gridworld" /><small className="muted">示例默认授权所选适配器的命名空间。</small></label>
        </div>
        <label className={styles.check}><input type="checkbox" checked={draft.reflexes} onChange={event => setDraft({ ...draft, reflexes: event.currentTarget.checked })} /> 允许 Agent 登记常备响应</label>
      </div>}
      {step === 3 && <>
        <dl className={styles.facts}>
          <dt>档案</dt><dd><code>{draft.profile}</code></dd><dt>适配器</dt><dd><code>gridworld</code> · {draft.mode === "sandbox" ? "本地沙盒" : "固定测试场景"}</dd>
          <dt>世界标识</dt><dd><code>{draft.world}</code></dd><dt>记忆分区预览</dt><dd>{draft.profile} / {shared ? "跨世界共享" : draft.world}</dd>
          <dt>初始目标</dt><dd>{draft.objective || "未填写"}</dd><dt>备注</dt><dd>{draft.notes || "未填写"}</dd>
          {limits.map(([key, label]) => <Fragment key={key}><dt>{label}</dt><dd className="mono">{draft[key]}</dd></Fragment>)}
          <dt>常备响应</dt><dd>{draft.reflexes ? "允许登记" : "关闭"}</dd><dt>技能授权</dt><dd><code>gridworld</code></dd>
        </dl>
        <p className="note">示例配置仅保留在本页，以下操作演示结果反馈。</p>
      </>}
      <div className="toolbar">
        {step > 0 && <button className="button" type="button" onClick={() => setStep(step - 1)}>上一步</button>}
        {step < steps.length - 1 ? <button className="button primary" type="submit">下一步</button> : <>
          <button className="button" type="button" onClick={() => setResult("created")}>仅创建</button>
          <button className="button primary" type="button" onClick={() => setResult("started")}>创建并启动</button>
        </>}
      </div>
    </form>}
  </div>;
}

function SessionOverview({ runId, session }: { runId?: string; session: SessionPreview }) {
  const run = runs.find(item => item.id === runId) ?? runs[0];
  const current = run.id === "42";
  const runStatus = exampleRunStatus(session);
  const active = current && runStatus === "进行中";
  const stopped = session.state === "stopped";
  const execution = current ? "exec-18" : "exec-17";
  const labels = ["请求已接受", "执行开始", "执行完成", "观察到变化"];
  const trends = [
    { label: "输入 token · 最近 8 次", values: exampleRuns.map(sample => sample.input), max: 2000 },
    { label: `最近一次缓存命中率 · ${exampleCacheRate}%`, values: exampleRuns.map(sample => 100 * sample.hits / sample.input), max: 100 },
  ];

  return <div className="stack">
    <div className={styles.observer}>
      <nav className={`panel ${styles.rail}`} aria-label="Run 时间线">
        <div className={styles.sectionHead}><h2>Run 时间线</h2><span className="mono muted">UTC+8</span></div>
        {runs.map(item => <a key={item.id} className={styles.runPick} href={`${exampleSession}?tab=overview&run=${item.id}`} aria-current={run.id === item.id ? "true" : undefined}>
          <span><strong className="mono">#{item.id}</strong><time className="mono muted">{item.time}</time></span>
          <span><Badge tone={item.mode === "快速" ? "info" : "neutral"}>{item.mode}</Badge><small className="muted">{item.source}</small></span>
          <code>{item.trigger}</code>
        </a>)}
      </nav>
      <article className="panel stack" aria-label={`Run ${run.id}`}>
        <div className={styles.sectionHead}><h2>{active ? "当前 Run" : "历史 Run"} <code>#{run.id}</code></h2><Badge tone={active ? "positive" : "neutral"}>{current ? runStatus : "已结束"}</Badge></div>
        <p className="muted">触发 <code>{run.trigger}</code> {current && <a className={styles.inline} href={`${exampleSession}?tab=overview&run=41`}>exec-17 ↗</a>}</p>
        <div className={styles.meta} aria-label="上下文追踪"><Badge tone="positive">记忆 {run.memory} t · 已纳入</Badge><Badge>知识 0 t · 未纳入</Badge><Badge tone="positive">世界 {run.world} t · 已纳入</Badge></div>
        <details className={styles.disclosure}><summary>模型输入摘要与输出</summary><p className="muted">输入摘要 · {run.input}</p><p>{run.output}</p><p className="muted">推理摘要 · {run.id === "41" ? "下一格可通行，先核实边界。" : "本次调用未提供。"}</p></details>
        {run.id === "40" ? <p className="note">本次 Run 无执行记录。</p> : <>
          <div className={styles.sectionHead}><h3>工具调用 <code>skill__execute</code></h3><Badge>{execution}</Badge></div>
          <p className="muted"><code>{current ? "grid.observe_nearby" : "grid.move_step"}</code> · {current ? "半径 2" : "向南一格"}</p>
          <ol className={styles.evidence} aria-label={`${execution} 执行证据`}>{(current ? evidence.latest : evidence.previous).map((detail, index) => {
            const pending = current && index >= 2;
            return <li key={detail} data-pending={pending ? "true" : undefined}>
              <span aria-hidden="true">{pending ? "○" : "✓"}</span>
              <div><strong>{labels[index]}</strong><small>{pending && stopped ? "停止前无记录" : detail}</small>{!current && index === 3 && <code>(3,4) → (3,5)</code>}</div>
            </li>;
          })}</ol>
        </>}
        {!current && <a className={styles.inline} href={`${exampleSession}?tab=overview&run=42`}>返回 Run #42 ↗</a>}
      </article>
      <aside className="stack" aria-label="最新世界观测与执行">
        <section className="panel stack"><div className={styles.sectionHead}><h2>世界 / 自身</h2><Badge>{stopped ? "最后一次观测" : "示例观测"}</Badge></div>
          <div className={styles.map} role="img" aria-label="Gridworld 观测坐标，横坐标 3，纵坐标 5"><span><code>(3, 5)</code></span></div>
          <dl className={styles.facts}><dt>库存</dt><dd><code>stone ×2</code></dd><dt>附近实体</dt><dd><code>marker-01</code> · 2 格</dd><dt>观测时间</dt><dd><time className="mono">14:32:14</time></dd></dl>
        </section>
        <section className="panel stack"><h2>执行</h2>
          <div className={styles.sectionHead}><code>exec-18</code><Badge tone={stopped ? "neutral" : "info"}>{stopped ? "停止前进度 · 40%" : "执行中 · 40%"}</Badge></div>
          <progress className={styles.progress} value={40} max={100} aria-label={stopped ? "exec-18 最后一次进度" : "exec-18 执行进度"}>40%</progress>
          <div className={styles.sectionHead}><code>exec-17</code><a className={styles.inline} href={`${exampleSession}?tab=overview&run=41`}>查看证据 ↗</a></div><p className="muted">适配器报告完成 · 位置变化已观测</p>
        </section>
      </aside>
    </div>
    <section className={`panel ${styles.usage}`} aria-label="Token 与缓存">
      <div><span className="muted">本小时 token</span><strong className="mono">{exampleTokenUsage.toLocaleString("zh-CN")} <small className="muted">/ 30,000</small></strong></div>
      {trends.map(trend => {
        const points = trend.values.map((value, index) => `${4 + index * 16},${26 - value / trend.max * 22}`).join(" ");
        return <figure key={trend.label}>
          <figcaption>{trend.label}</figcaption>
          <svg viewBox="0 0 120 30" preserveAspectRatio="none" aria-hidden="true"><polyline points={points} /></svg>
        </figure>;
      })}
      <a className={styles.inline} href={`${exampleSession}?tab=llm`}>查看 LLM 追踪 ↗</a>
      <details className={styles.usageDetails}>
        <summary>查看趋势数据</summary>
        <DataTable headers={["Run", "输入 token", "缓存命中 token", "命中率"]} rows={exampleRuns.map(sample => [
          <code>{sample.id}</code>, sample.input, sample.hits, `${(100 * sample.hits / sample.input).toFixed(1)}%`,
        ])} />
      </details>
    </section>
    <section className="panel stack" aria-label="Agent 工作区"><div className={styles.sectionHead}><h2>Agent 工作区</h2><Badge>只读</Badge></div>
      <p>确认西侧边界 <small className="muted">· 来源 <code>agent</code></small></p>
      <details className={styles.disclosure}><summary>笔记、自约唤醒与常备响应</summary><dl className={styles.facts}><dt>笔记</dt><dd>西侧边界仍有两格待确认。</dd><dt>自约唤醒</dt><dd><time className="mono">14:38:00</time></dd><dt>常备响应</dt><dd>已开启 · 0 条</dd></dl></details>
    </section>
  </div>;
}

function SessionTab({ tab }: { tab: string }) {
  if (tab === "skills") return <section className="panel stack">
    <div className={styles.sectionHead}><h2>可见技能</h2><Badge>只读</Badge></div>
    <DataTable headers={["技能", "来源", "状态"]} rows={[
      [<code>grid.move_step</code>, "基础 · Gridworld", "已发布"], [<code>grid.observe_nearby</code>, "基础 · Gridworld", "已发布"], [<code>grid.check_boundary</code>, "Agent 派生", "候选 · 待验证"],
    ]} />
    <details className={styles.disclosure}><summary>验证、试验与发布历史</summary><p className="muted">候选暂无试验记录。基础技能由 Gridworld v1.2.0 提供。</p></details>
  </section>;

  if (tab === "events") return <section className="panel stack">
    <h2>游戏事件与处理决定</h2><DataTable headers={["时间", "事件", "决定", "关联"]} rows={[
      [<code>14:32:11</code>, <code>execution_completed</code>, <Badge tone="positive">唤醒</Badge>, <code>#42 · exec-17</code>],
      [<code>14:32:11</code>, <code>position_changed</code>, <Badge>被动记录</Badge>, <code>(3,4) → (3,5)</code>],
    ]} />
  </section>;

  if (tab === "llm") return <section className="panel stack">
    <div className={styles.sectionHead}><h2>模型调用</h2><code className="muted">local-scripted</code></div>
    <DataTable headers={["Run / 模型", "输入 / 输出", "缓存命中", "TTFT", "结束原因"]} rows={[
      [<code>#42 · gridworld/scripted</code>, <code>1,200 / 43 t</code>, <code>1,044 t · 87%</code>, <code>210 ms</code>, <code>tool_calls</code>],
      [<code>#41 · gridworld/scripted</code>, <code>1,672 / 139 t</code>, <code>1,380 t · 83%</code>, <code>340 ms</code>, <code>tool_calls</code>],
    ]} />
    <details className={styles.disclosure}><summary>完整 Prompt</summary><p className="muted">本地示例未提供完整 Prompt。</p></details>
  </section>;

  return <section className="panel stack">
    <div className={styles.sectionHead}><h2>在线记录</h2><span className="mono muted">14:16–14:32 · UTC+8</span></div>
    <div className={styles.timeBand} aria-label="在线 6 分钟，暂停 2 分钟，离线 3 分钟，在线 5 分钟"><span>在线</span><span>暂停</span><span>离线 · 未知</span><span>在线</span></div>
    <p className="muted">暂停期间世界可能变化。离线期间的世界变化未知。</p>
    <DataTable headers={["Run", "心智", "来源"]} rows={runs.map(item => [<code>#{item.id}</code>, item.mode, <>{item.source} <code>{item.sourceId}</code></>])} />
  </section>;
}

export function SessionPage({ sessionKey, tab, runId, session, onChange }: {
  sessionKey: string;
  tab?: string;
  runId?: string;
  session: SessionPreview;
  onChange: (session: SessionPreview) => void;
}) {
  const { setStreamSession } = useConsole();
  const activeTab = tab === "time" ? "timeline" : tabs.find(([id]) => id === tab)?.[0] ?? "overview";
  const { state, interrupted, nextMode } = session;
  const status = exampleSessionStates[state];

  useEffect(() => {
    setStreamSession(sessionKey);
    return () => setStreamSession(null);
  }, [sessionKey, setStreamSession]);
  const [confirmation, setConfirmation] = useState<"stop" | "interrupt">();
  const [notice, setNotice] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (confirmation && dialog.current && !dialog.current.open) dialog.current.showModal();
  }, [confirmation]);

  if (sessionKey !== "brave-fox") return <div className="stack"><PageHeader title="Session 未找到" description="本地示例仅提供 brave-fox。" /><a href="#/sessions">返回 Session 列表</a></div>;

  return <div className="stack">
    <a className={styles.back} href="#/sessions">← Session 列表</a>
    <PageHeader title="brave-fox @ gridworld" description="grid-lab-01 · 本地示例" actions={<>
      <button className="button" type="button" disabled={state === "stopped"} onClick={() => {
        const pausing = state === "running";
        onChange({ ...session, state: pausing ? "paused" : "running" });
        setNotice(pausing ? "本地演示已暂停，当前 Run 可继续。" : "本地演示已恢复。");
      }}>{state === "paused" ? "恢复" : "暂停"}</button>
      <button className="button" type="button" disabled={state === "stopped" || interrupted} onClick={() => setConfirmation("interrupt")}>中断 Run</button>
      <button className="button danger" type="button" disabled={state === "stopped"} onClick={() => setConfirmation("stop")}>停止</button>
    </>} />
    <div className={styles.meta}><Badge tone={status.tone} dot>{status.label}</Badge><Badge tone="info">快速心智</Badge><span className="muted">来源　事件建议 <code>event_suggestion</code></span></div>
    <nav className={styles.tabs} aria-label="观察台视图">{tabs.map(([id, label]) => <a key={id} href={`${exampleSession}?tab=${id}`} aria-current={id === activeTab ? "page" : undefined}>{label}</a>)}</nav>
    {activeTab === "overview" ? <SessionOverview runId={runId} session={session} /> : <SessionTab tab={activeTab} />}
    <section className="panel stack" aria-label="操作员输入">
      <form className={styles.compose} onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const value = new FormData(form).get("message");
        if (typeof value !== "string" || !value.trim()) return;
        form.reset();
        setNotice("已演示提交操作员消息。");
      }}><label className="field">操作员消息<input name="message" placeholder="输入给 Agent 的消息" required disabled={state === "stopped"} autoComplete="off" /></label><button className="button primary" type="submit" disabled={state === "stopped"}>发送</button></form>
      <details className={styles.disclosure}>
        <summary>高级 · 下一次 Run 的心智</summary>
        <form className={styles.compose} onSubmit={event => {
          event.preventDefault();
          const mode = new FormData(event.currentTarget).get("nextMode") === "deliberate" ? "deliberate" : "fast";
          onChange({ ...session, nextMode: mode });
          setNotice("已设置本地示例的下一次 Run 心智覆盖。");
        }}>
          <label className="field">心智覆盖<select name="nextMode" defaultValue={nextMode ?? "fast"} disabled={state === "stopped"}>
            <option value="fast">快速</option><option value="deliberate">深度</option>
          </select></label>
          <button className="button" type="submit" disabled={state === "stopped"}>设置一次</button>
        </form>
        <small className="muted">{nextMode ? `待生效 · ${nextMode === "deliberate" ? "深度" : "快速"} · 来源 ` : "一次性覆盖，来源标为 "}<code>manual</code>。</small>
      </details>
      <p className={styles.notice} role="status">{notice}</p>
    </section>
    {confirmation && <dialog ref={dialog} className={styles.dialog} aria-labelledby="session-confirm-title" onClose={() => setConfirmation(undefined)}>
      <h2 id="session-confirm-title">{confirmation === "stop" ? "停止 brave-fox？" : "中断当前 Run？"}</h2>
      <p>{confirmation === "stop" ? "停止会关闭 Session。该操作在示例中仅更新本地显示。" : "正在执行的 skill 将继续按自身状态报告。该操作仅更新示例中的 Run。"}</p>
      <div className="toolbar">
        <button className="button" type="button" onClick={() => dialog.current?.close()}>取消</button>
        <button className="button danger" type="button" onClick={() => {
          if (confirmation === "stop") {
            onChange({ ...session, state: "stopped", nextMode: undefined });
            setNotice("本地演示已停止。");
          } else {
            onChange({ ...session, interrupted: true });
            setNotice("本地演示已中断当前 Run。技能执行进度仍独立显示。");
          }
          dialog.current?.close();
        }}>{confirmation === "stop" ? "确认停止" : "确认中断"}</button>
      </div>
    </dialog>}
  </div>;
}
