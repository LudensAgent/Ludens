import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfileDraftView,
  AgentProfileView,
  AuditEntryBody,
  GateStateEventView,
  PackageDetailView,
  PackageLifecycleEventView,
  PlanOutcomeView,
  ProviderCheckResultWire,
  ProviderDraftWireView,
  ProviderWireView,
  ReasoningTemplateView,
} from "@ludensagent/control-plane/api-types";
import { isApiError } from "@ludensagent/web/api/client";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { formatIsoTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  adapterState,
  enableConfirmation,
  lifecycleOperationLabel,
  packageInUse,
  stepRows,
  uninstallSummary,
} from "@ludensagent/web/pages/adapter-summary";
import { newWriteKey, useAction } from "@ludensagent/web/pages/use-action";
import { useStreamSnapshot } from "@ludensagent/web/stream/use-stream";
import { useGapReload } from "@ludensagent/web/stream/use-gap-reload";
import {
  IconBrain,
  IconCpu,
  IconPlus,
  IconPuzzle,
  IconRefresh,
  IconShield,
  IconTrash,
  IconUserCog,
  IconZap,
} from "@ludensagent/web/icons";
import { useToast } from "@ludensagent/web/toast";
import {
  Badge,
  EmptyState,
  ErrorNote,
  JsonBlock,
  Modal,
  PageHeader,
} from "@ludensagent/web/ui";
import styles from "./management.module.css";

function Loading({ label }: { label: string }) {
  return (
    <div className={styles.loadingSkeleton} role="status" aria-label={label}>
      <div className={styles.loadingRow} aria-hidden="true">
        <span className="empty-state-skel-dot" />
        <span className="empty-state-skel-bar" style={{ width: "52%" }} />
        <span className="empty-state-skel-bar" style={{ width: "18%", marginInlineStart: "auto" }} />
      </div>
      <div className={styles.loadingRow} aria-hidden="true">
        <span className="empty-state-skel-dot" />
        <span className="empty-state-skel-bar" style={{ width: "68%" }} />
        <span className="empty-state-skel-bar" style={{ width: "14%", marginInlineStart: "auto" }} />
      </div>
      <div className={styles.loadingRow} aria-hidden="true">
        <span className="empty-state-skel-dot" />
        <span className="empty-state-skel-bar" style={{ width: "44%" }} />
        <span className="empty-state-skel-bar" style={{ width: "22%", marginInlineStart: "auto" }} />
      </div>
      <p className="muted" style={{ fontSize: "0.84rem" }}>{label}</p>
    </div>
  );
}

type AdapterDialog = "plan" | "enable" | "disable" | "uninstall" | "retry";

function LifecycleResult({
  event,
}: {
  readonly event: PackageLifecycleEventView | undefined;
}) {
  if (event === undefined) return null;
  return (
    <p className="note" role="status">
      操作 {event.kind} · {event.status}
      {event.result?.code !== null && event.result?.code !== undefined
        ? ` · ${String(event.result.code)}`
        : ""}
      {event.result?.step !== null && event.result?.step !== undefined
        ? ` · 步骤 ${String(event.result.step)}`
        : ""}
      {event.error === null ? "" : ` · ${event.error}`}
    </p>
  );
}

export function AdaptersPage({ packageId }: { packageId?: string }) {
  useLocale();
  const { api, stream } = useConsole();
  const toast = useToast();
  const snapshot = useStreamSnapshot(stream);
  const [dialog, setDialog] = useState<AdapterDialog | null>(null);
  const [plan, setPlan] = useState<PlanOutcomeView | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<{
    readonly operationId: string;
    readonly kind: string;
    readonly packageId: string;
  } | null>(null);
  const lifecycle = useAction();
  const planning = useAction();
  const writeKey = useRef<{ readonly scope: string; readonly key: string } | undefined>(undefined);

  const catalog = useResource(
    (signal) => api.listAdapters({ limit: 200 }, { signal }),
    []
  );
  const sessions = useResource(
    (signal) => api.listSessions({ limit: 200 }, { signal }),
    []
  );
  const health = useResource((signal) => api.health({ signal }), []);
  useGapReload(stream, () => {
    catalog.reload();
    sessions.reload();
    health.reload();
  });

  const entries = catalog.data?.items ?? [];
  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return entries;
    return entries.filter(
      (entry) =>
        entry.gameId.toLowerCase().includes(q) ||
        entry.packageId.toLowerCase().includes(q) ||
        entry.adapterId.toLowerCase().includes(q) ||
        entry.state.toLowerCase().includes(q)
    );
  }, [entries, query]);
  const selectedId = packageId ?? entries[0]?.packageId;
  const selectedEntry = entries.find((entry) => entry.packageId === selectedId);
  const detail = useResource(
    (signal) =>
      selectedId === undefined
        ? Promise.resolve(null)
        : api.getAdapter(selectedId, { signal }),
    [selectedId]
  );
  useGapReload(stream, detail.reload);
  const selectedIdRef = useRef(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  // `useResource` keeps the previous payload while a new dependency loads;
  // only accept a detail view that belongs to the currently selected package.
  const detailView: PackageDetailView | null =
    detail.data !== undefined &&
    detail.data !== null &&
    detail.data.packageId === selectedId
      ? detail.data
      : null;
  const persistedSteps = detailView === null ? [] : stepRows(detailView);
  const lifecycleEvents = useMemo(
    () =>
      snapshot.events
        .filter((event) => event.type === "package.lifecycle")
        .map((event) => event.data as PackageLifecycleEventView),
    [snapshot.events]
  );
  const gate = useMemo(() => {
    const events = snapshot.events.filter((event) => event.type === "gate.state");
    const last = events.at(-1);
    return last === undefined ? undefined : (last.data as GateStateEventView);
  }, [snapshot.events]);
  const [polledEvent, setPolledEvent] = useState<PackageLifecycleEventView | undefined>();
  const streamActiveEvent = useMemo(() => {
    if (active === null) return undefined;
    // Iterate from the newest event so "completed" / "failed" supersedes the
    // initial "running" event emitted when the operation was accepted.
    for (let i = lifecycleEvents.length - 1; i >= 0; i -= 1) {
      if (lifecycleEvents[i]!.operationId === active.operationId) {
        return lifecycleEvents[i];
      }
    }
    return undefined;
  }, [active, lifecycleEvents]);
  const activeEvent =
    streamActiveEvent !== undefined && streamActiveEvent.status !== "running"
      ? streamActiveEvent
      : polledEvent !== undefined && polledEvent.operationId === active?.operationId
        ? polledEvent
        : streamActiveEvent;

  // Fallback polling via GET /operations/:id so SSE lag/disconnect can never
  // leave an adapter install/enable operation stuck in "running".
  useEffect(() => {
    if (active === null || (activeEvent !== undefined && activeEvent.status !== "running")) {
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;
    const opId = active.operationId;
    const poll = async () => {
      try {
        const record = await api.getOperation(opId, { signal: controller.signal });
        if (controller.signal.aborted) return;
        consecutiveErrors = 0;
        setPolledEvent(record);
        if (record.status === "running") {
          timer = setTimeout(() => void poll(), 1_200);
        }
      } catch {
        if (controller.signal.aborted) return;
        consecutiveErrors += 1;
        if (consecutiveErrors < 5) {
          timer = setTimeout(() => void poll(), 2_000 * consecutiveErrors);
        }
      }
    };
    timer = setTimeout(() => void poll(), 1_000);
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active?.operationId, activeEvent?.status, api]);

  useEffect(() => {
    if (activeEvent === undefined || activeEvent.status === "running") {
      return;
    }
    catalog.reload();
    detail.reload();
    sessions.reload();
    health.reload();
  }, [activeEvent?.status, active?.operationId, catalog.reload, detail.reload, sessions.reload, health.reload]);

  useEffect(() => {
    setPlan(undefined);
    setDialog(null);
    setActive(null);
    setPolledEvent(undefined);
    writeKey.current = undefined;
  }, [selectedId]);

  const startLifecycle = async (
    kind: "install" | "enable" | "disable" | "uninstall" | "retry"
  ) => {
    if (selectedId === undefined) return;
    setDialog(null);
    const scopeKey = `${selectedId}:${kind}`;
    if (writeKey.current?.scope !== scopeKey) {
      writeKey.current = { scope: scopeKey, key: newWriteKey() };
    }
    const options = { idempotencyKey: writeKey.current.key };
    const task =
      kind === "install"
        ? () => api.installAdapter(selectedId, options)
        : kind === "enable"
          ? () => api.enableAdapter(selectedId, options)
          : kind === "disable"
            ? () => api.disableAdapter(selectedId, options)
            : kind === "uninstall"
              ? () => api.uninstallAdapter(selectedId, options)
              : () => api.retryAdapter(selectedId, options);
    const result = await lifecycle.run(task);
    if (result !== undefined) {
      writeKey.current = undefined;
      if (selectedIdRef.current === selectedId) {
        setPolledEvent(undefined);
        setActive({
          operationId: result.operationId,
          kind,
          packageId: selectedId,
        });
      }
      toast.push(`已提交 ${lifecycleOperationLabel(kind)} 请求`, "info");
    }
  };

  const runPlan = async () => {
    if (selectedId === undefined) return;
    const result = await planning.run(() => api.planAdapter(selectedId));
    if (result !== undefined) {
      setPlan(result.plan);
      setDialog("plan");
    }
  };

  const state = selectedEntry === undefined ? undefined : adapterState(selectedEntry.state);
  const inUse = selectedId === undefined
    ? []
    : packageInUse(sessions.data?.items ?? [], selectedId);
  const summary = uninstallSummary(detailView);
  const gateState = gate?.state ?? health.data?.gate;
  const gateActiveRuns = gate?.activeRuns ?? health.data?.activeRuns ?? 0;
  const gateBlocked = gateState !== undefined && gateState !== "open";
  const operationRunning = activeEvent?.status === "running";

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("适配器", "Game Adapters")}
        description={tr(
          "查看游戏包、知识资产和生命周期。安装不等于授权；授予仍按 Session 配置。",
          "Manage game adapter packages, knowledge assets, and lifecycle. Permissions are still granted per session."
        )}
        actions={
          <button className="button sm" type="button" onClick={() => { catalog.reload(); sessions.reload(); }} disabled={catalog.loading}>
            <IconRefresh size={14} />
            <span>{tr("刷新", "Refresh")}</span>
          </button>
        }
      />
      {(gateBlocked || operationRunning) && (
        <p className="note" role="status">
          {gateBlocked
            ? `部署闸门：${gateState} · 活动 Run ${gateActiveRuns}`
            : "正在变更游戏包，所有 Session 暂停推进。"}
        </p>
      )}
      {catalog.error !== undefined && <ErrorNote error={catalog.error} />}
      <div className={styles.split}>
        <section className={`panel ${styles.section}`} aria-label="游戏包目录">
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconPuzzle size={15} className={styles.panelIcon} />
              <h2>游戏包目录</h2>
            </div>
            <Badge>{entries.length} 个</Badge>
          </header>
          {entries.length > 3 && (
            <input
              type="search"
              aria-label="筛选游戏包"
              placeholder="搜索游戏 / 包 ID / 状态…"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          )}
          {catalog.loading && catalog.data === undefined ? (
            <Loading label="正在读取目录…" />
          ) : entries.length === 0 ? (
            <EmptyState
              icon={<IconPuzzle size={18} />}
              title="目录中暂无游戏包"
              description="当前部署未提供可用的游戏包目录。"
            />
          ) : filteredEntries.length === 0 ? (
            <EmptyState
              icon={<IconPuzzle size={18} />}
              title="没有匹配的游戏包"
              description="没有匹配当前搜索的游戏包。"
              action={
                <button className="button sm" type="button" onClick={() => setQuery("")}>
                  清除筛选
                </button>
              }
            />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th scope="col">游戏包</th><th scope="col">版本</th><th scope="col">状态</th></tr></thead>
                <tbody>
                  {filteredEntries.map((item) => {
                    const presentation = adapterState(item.state);
                    return (
                      <tr key={item.packageId} className={selectedEntry?.packageId === item.packageId ? styles.selectedRow : undefined}>
                        <th scope="row">
                          <a className={styles.rowLink} href={`#/adapters/${encodeURIComponent(item.packageId)}`} aria-current={selectedEntry?.packageId === item.packageId ? "page" : undefined}>
                            {item.gameId}
                          </a>
                          <span className={`mono muted ${styles.secondary}`}>{item.packageId} · {item.adapterId}</span>
                        </th>
                        <td>
                          <span className="mono">{item.packageVersion}</span>
                          {item.upgradeAvailable && <div className={styles.secondary}><Badge tone="warning">有新版本（只读提示）</Badge></div>}
                        </td>
                        <td><Badge dot tone={presentation.tone}>{presentation.label}</Badge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {selectedEntry === undefined ? (
          <section className={`panel ${styles.section}`}>
            {packageId !== undefined ? (
              <EmptyState
                icon={<IconPuzzle size={18} />}
                title="找不到该游戏包"
                description="请从目录选择一个已链接的包。"
                action={<a className="button sm" href="#/adapters">返回目录</a>}
              />
            ) : (
              <EmptyState
                icon={<IconPuzzle size={18} />}
                title="选择或安装游戏适配器"
                description="安装并启用游戏包后，可在此查看知识资产、契约、基础技能与预检结果。"
              />
            )}
          </section>
        ) : (
          <section className={`panel ${styles.section}`} aria-label={`${selectedEntry.gameId} 包详情`}>
            <header className={styles.panelHeader}>
              <div>
                <h2>{selectedEntry.gameId}</h2>
                <span className="mono muted">{selectedEntry.packageId} / {selectedEntry.packageVersion}</span>
              </div>
              <div className="toolbar">
                {state !== undefined && <Badge dot tone={state.tone}>{state.label}</Badge>}
                {operationRunning && <Badge tone="info">{lifecycleOperationLabel(active?.kind)}</Badge>}
              </div>
            </header>
            {detail.error !== undefined && <ErrorNote error={detail.error} />}
            {detailView === null && detail.loading ? (
              <Loading label="正在读取包详情…" />
            ) : detailView === null ? null : (
              <>
                <dl className={styles.facts}>
                  <div><dt>适配器</dt><dd className="mono">{selectedEntry.adapterId}</dd></div>
                  <div><dt>运行时版本</dt><dd className="mono">{selectedEntry.runtimeVersion}</dd></div>
                  <div><dt>游戏 ID</dt><dd className="mono">{selectedEntry.gameId}</dd></div>
                  <div><dt>模块</dt><dd className="mono">{selectedEntry.moduleId}</dd></div>
                  <div className={styles.full}><dt>模块摘要</dt><dd className="mono">{selectedEntry.moduleDigest}</dd></div>
                  <div className={styles.full}><dt>Manifest 摘要</dt><dd className="mono">{selectedEntry.manifestDigest}</dd></div>
                  <div><dt>知识域</dt><dd>{detailView.record?.knowledgeDomains.join(" · ") || "—"}</dd></div>
                  <div><dt>受影响的派生 skill</dt><dd>{detailView.affectedDerivedSkills === null ? "未知（Registry 读取失败）" : detailView.affectedDerivedSkills}</dd></div>
                </dl>
                <PlanFacts detail={detailView} />
                {persistedSteps.length > 0 && (
                  <div className="stack">
                    <progress
                      className={styles.progress}
                      value={persistedSteps.filter((step) => step.status !== "failed").length}
                      max={persistedSteps.length}
                      aria-label="生命周期步骤进度"
                    />
                    <span className="muted">
                      {persistedSteps.filter((step) => step.status !== "failed").length}/{persistedSteps.length} 步已记录
                    </span>
                  </div>
                )}
                <details className={styles.details}>
                  <summary>生命周期步骤与历史</summary>
                  <ol className={styles.recordList}>
                    {persistedSteps.map((step, index) => (
                      <li key={`${step.step}-${index}`}>
                        <span className="mono">{step.step}</span>
                        <Badge tone={step.status === "done" ? "positive" : step.status === "failed" ? "critical" : "neutral"}>{step.status}</Badge>
                        {step.error !== undefined && <span className="muted">{step.error}</span>}
                      </li>
                    ))}
                    {persistedSteps.length === 0 && <li className="muted">尚无步骤记录。</li>}
                  </ol>
                  <ul className={styles.recordList}>
                    {(detailView.record?.history ?? []).map((item, index) => (
                      <li key={`${item.action}-${index}`}>
                        <span>{item.action}</span>
                        <span className="muted mono">{item.at} · {item.by} · {item.result}</span>
                      </li>
                    ))}
                  </ul>
                </details>
                <details className={styles.details}>
                  <summary>基础 skill 注册</summary>
                  {detailView.registrations.length === 0 ? (
                    <p className="muted">该包尚无注册记录。</p>
                  ) : (
                    <ul className={styles.recordList}>
                      {detailView.registrations.map((registration) => (
                        <li key={registration.registrationId}>
                          <code>{registration.ref.namespace}.{registration.ref.skillId}@{registration.ref.version}</code>
                          <span className="muted">{registration.currentReleaseStatus}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </details>
              </>
            )}
            <p className="muted">
              部署闸门：{gateState ?? "未知"}
              {gateActiveRuns > 0 ? ` · 活动 Run ${gateActiveRuns}` : ""}
            </p>
            <div className="toolbar">
              <button className="button" type="button" onClick={() => void runPlan()} disabled={planning.busy}>
                预检
              </button>
              {selectedEntry.state === "available" && (
                <button className="button primary" type="button" onClick={() => void runPlan()} disabled={planning.busy}>
                  安装…
                </button>
              )}
              {selectedEntry.state === "installed" && (
                <>
                  <button className="button primary" type="button" onClick={() => setDialog("enable")}>启用…</button>
                  <button className="button danger" type="button" disabled={detailView === null} onClick={() => setDialog("uninstall")}>卸载…</button>
                </>
              )}
              {selectedEntry.state === "enabled" && (
                <button className="button" type="button" onClick={() => setDialog("disable")}>停用…</button>
              )}
              {(selectedEntry.state === "install_failed" || selectedEntry.state === "uninstall_failed") && (
                <button className="button primary" type="button" onClick={() => setDialog("retry")} disabled={lifecycle.busy}>
                  重试{selectedEntry.state === "install_failed" ? "安装" : "卸载"}…
                </button>
              )}
              {active !== null && <span className="muted mono">{active.kind} · {active.operationId}</span>}
            </div>
            {operationRunning && (
              <div className="stack">
                <progress className={styles.progress} aria-label="生命周期操作进行中" />
                <span className="muted" role="status">
                  正在执行 {lifecycleOperationLabel(active?.kind)}；步骤记录将在操作结束后更新。
                </span>
              </div>
            )}
            {activeEvent !== undefined && <LifecycleResult event={activeEvent} />}
            <ErrorNote error={lifecycle.error} />
            <ErrorNote error={planning.error} />
          </section>
        )}
      </div>

      {dialog === "plan" && selectedEntry !== undefined && (
        <Modal
          title={`${selectedEntry.gameId} 安装预检`}
          closeLabel="关闭"
          onClose={() => setDialog(null)}
          footer={
            <button className="button primary" type="button" disabled={plan === undefined || !plan.ok || selectedEntry.state !== "available" || lifecycle.busy} onClick={() => void startLifecycle("install")}>
              开始安装
            </button>
          }
        >
          {plan === undefined ? <p className="muted">正在计算安装计划…</p> : plan.ok ? (
            <>
              <p className="muted">
                预计导入 {plan.plan.knowledge.length} 篇知识，注册 {plan.plan.baseSkills.length} 个基础 skill；
                完整性校验 {plan.plan.integrity.verified}/{plan.plan.integrity.files}。
              </p>
              <dl className={styles.facts}>
                <div><dt>运行时可信</dt><dd>{plan.plan.allowlist.runtimeTrusted ? "是（catalog）" : "否"}</dd></div>
                <div><dt>允许列表已批准</dt><dd>{plan.plan.allowlist.approved ? "是" : "否"}</dd></div>
              </dl>
              <p className="note">预检不写入任何存储；安装期间部署闸门会排空活动 Run。</p>
            </>
          ) : (
            <p className="note" role="alert">
              预检失败：{plan.code} · 步骤 {plan.step} · {plan.reason}
            </p>
          )}
        </Modal>
      )}
      {dialog === "enable" && selectedEntry !== undefined && (
        <Modal
          title={`启用 ${selectedEntry.gameId}？`}
          closeLabel="关闭"
          onClose={() => setDialog(null)}
          footer={<button className="button primary" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("enable")}>确认启用</button>}
        >
          <p className="muted">启用会写入允许列表。已启用包对新建 Session 可用；运行中的 Session 保留当前 discovery。</p>
          <dl className={styles.facts}>
            {enableConfirmation(selectedEntry).map((row) => (
              <div key={row.label}><dt>{row.label}</dt><dd className="mono">{row.value}</dd></div>
            ))}
          </dl>
        </Modal>
      )}
      {dialog === "disable" && selectedEntry !== undefined && (
        <Modal
          title={`停用 ${selectedEntry.gameId}？`}
          closeLabel="关闭"
          onClose={() => setDialog(null)}
          footer={<button className="button danger" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("disable")}>确认停用</button>}
        >
          {inUse.length > 0 ? (
            <p>以下 Session 正在使用该包：{inUse.map((key) => (
              <a key={key} className={styles.rowLink} href={`#/sessions/${encodeURIComponent(key)}`}>{key}</a>
            ))}。服务端可能以 <code>sessions_active</code> 拒绝停用。</p>
          ) : (
            <p>当前没有引用该包的未关闭 Session。</p>
          )}
          <p className="muted">停用只影响新建 Session；知识、注册与运行中的 Session 不受影响。</p>
        </Modal>
      )}
      {dialog === "uninstall" && selectedEntry !== undefined && summary !== null && (
        <Modal
          title={`卸载 ${selectedEntry.gameId} ${selectedEntry.packageVersion}？`}
          closeLabel="关闭"
          onClose={() => setDialog(null)}
          footer={<button className="button danger" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("uninstall")}>确认卸载</button>}
        >
          <p>数据保留，不物理删除。</p>
          <ul className={styles.recordList}>
            {summary.retained.map((line) => <li key={line}>{line}</li>)}
            <li>受影响的派生 skill：{summary.affectedDerivedSkills === null ? "未知" : summary.affectedDerivedSkills} 个</li>
            <li>知识域：{summary.knowledgeDomains.join(" · ") || "—"}</li>
          </ul>
          {inUse.length > 0 && (
            <p>以下 Session 仍引用该包：{inUse.map((key) => (
              <a key={key} className={styles.rowLink} href={`#/sessions/${encodeURIComponent(key)}`}>{key}</a>
            ))}。服务端会以 <code>sessions_active</code> 拒绝卸载。</p>
          )}
          <p className="note">卸载要求包已停用，且没有未关闭的 Session 引用它。派生 skill 仍保留，但其依赖可能不可用。</p>
        </Modal>
      )}
      {dialog === "retry" && selectedEntry !== undefined && (
        <Modal
          title={`确认重试${selectedEntry.state === "install_failed" ? "安装" : "卸载"} ${selectedEntry.gameId}？`}
          closeLabel="关闭"
          onClose={() => setDialog(null)}
          footer={
            <button
              className="button primary"
              type="button"
              disabled={lifecycle.busy}
              onClick={() => void startLifecycle("retry")}
            >
              确认重试{selectedEntry.state === "install_failed" ? "安装" : "卸载"}
            </button>
          }
        >
          <p>
            将重新执行 <code>{selectedEntry.packageId}</code> 的
            {selectedEntry.state === "install_failed" ? "安装" : "卸载"}流水线。
          </p>
          <p className="note">操作期间部署闸门会排空活动 Run，请确认当前无需要保持连续执行的会话。</p>
        </Modal>
      )}
    </div>
  );
}

function PlanFacts({ detail }: { detail: PackageDetailView }) {
  if (detail.plan.ok) {
    const plan = detail.plan.plan;
    return (
      <dl className={styles.facts}>
        <div><dt>知识资产</dt><dd>{plan.knowledge.length} 篇</dd></div>
        <div><dt>契约</dt><dd>{plan.contracts.length} 份</dd></div>
        <div><dt>基础 skill</dt><dd>{plan.baseSkills.length} 个</dd></div>
        <div><dt>完整性</dt><dd>{plan.integrity.verified}/{plan.integrity.files} 通过</dd></div>
        <div><dt>观测 / 事件契约</dt><dd>{plan.observationContracts.length} / {plan.eventContracts.length}</dd></div>
        <div><dt>知识域</dt><dd>{plan.knowledgeDomains.map((domain) => domain.domainId).join(" · ") || "—"}</dd></div>
        <div className={styles.full}><dt>来源</dt><dd className="muted">{plan.manifest.provenance?.publisher ?? "—"} · {plan.manifest.provenance?.source ?? "—"} · {plan.manifest.provenance?.builtAt ?? "—"}</dd></div>
      </dl>
    );
  }
  return (
    <p className="note" role="status">
      预检未通过：{detail.plan.code} · {detail.plan.step} · {detail.plan.reason}
    </p>
  );
}

export function ModelsPage() {
  useLocale();
  const { api } = useConsole();
  const providers = useResource((signal) => api.listProviders({ limit: 200 }, { signal }), []);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [creating, setCreating] = useState(false);
  const list = providers.data?.items ?? [];
  const selected = list.find((provider) => provider.providerId === selectedId) ?? list[0];

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("模型", "Model Providers")}
        description={tr(
          "配置 Agent 心智使用的模型 Provider。密钥只显示掩码。",
          "Configure LLM providers used by agent minds. API keys are always masked."
        )}
        actions={
          <button className="button primary sm" type="button" onClick={() => { setCreating(true); setSelectedId(undefined); }}>
            <IconPlus size={14} />
            <span>{tr("添加 Provider", "Add Provider")}</span>
          </button>
        }
      />
      {providers.error !== undefined && <ErrorNote error={providers.error} />}
      <div className={styles.split}>
        <section className={`panel ${styles.section}`} aria-label="Provider 列表">
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconCpu size={15} className={styles.panelIcon} />
              <h2>Provider</h2>
            </div>
            <Badge>{list.length} 个</Badge>
          </header>
          {providers.loading && providers.data === undefined ? (
            <Loading label="正在读取 Provider…" />
          ) : list.length === 0 ? (
            <EmptyState
              icon={<IconCpu size={18} />}
              title="尚未配置 Provider"
              description="添加一个大模型接口后，Agent 档案即可绑定并进行连通性测试。"
              action={
                <button
                  className="button primary sm"
                  type="button"
                  onClick={() => { setCreating(true); setSelectedId(undefined); }}
                >
                  <IconPlus size={14} />
                  <span>添加 Provider</span>
                </button>
              }
            />
          ) : (
            <div className="stack">
              {list.map((provider) => (
                <button
                  key={provider.providerId}
                  className={styles.choice}
                  data-selected={!creating && selected?.providerId === provider.providerId}
                  type="button"
                  aria-pressed={!creating && selected?.providerId === provider.providerId}
                  onClick={() => { setCreating(false); setSelectedId(provider.providerId); }}
                >
                  <span>
                    <strong className="mono">{provider.providerId}</strong>
                    <span className={`muted ${styles.secondary}`}>{provider.kind} · {provider.baseUrl}</span>
                  </span>
                  <Badge>{provider.apiKeyMask ?? (provider.hasApiKey ? "已配置密钥" : "无密钥")}</Badge>
                </button>
              ))}
            </div>
          )}
        </section>
        {creating || selected !== undefined ? (
          <ProviderForm
            key={creating ? "new" : selected?.providerId}
            provider={creating ? undefined : selected}
            onReload={providers.reload}
            onSaved={(view) => { setCreating(false); setSelectedId(view.providerId); providers.reload(); }}
            onDeleted={() => { setSelectedId(undefined); setCreating(false); providers.reload(); }}
          />
        ) : (
          <section className={`panel ${styles.section}`}>
            <EmptyState
              icon={<IconCpu size={18} />}
              title="选择或添加模型 Provider"
              description="在左侧选择已有 Provider 查看接口配置并测试连通性，或点击右上角添加新的模型接口。"
              action={
                <button
                  className="button sm"
                  type="button"
                  onClick={() => { setCreating(true); setSelectedId(undefined); }}
                >
                  <IconPlus size={14} />
                  <span>添加 Provider</span>
                </button>
              }
            />
          </section>
        )}
      </div>
    </div>
  );
}

function parseHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const separator = trimmed.indexOf(":");
    if (separator <= 0) {
      throw new Error("额外请求头每行必须使用 Name: value 格式。");
    }
    headers[trimmed.slice(0, separator).trim()] = trimmed.slice(separator + 1).trim();
  }
  return headers;
}

function ProviderForm({
  provider,
  onSaved,
  onDeleted,
  onReload,
}: {
  readonly provider?: ProviderWireView | undefined;
  readonly onSaved: (view: ProviderWireView) => void;
  readonly onDeleted: () => void;
  readonly onReload: () => void;
}) {
  const { api } = useConsole();
  const toast = useToast();
  const creating = provider === undefined;
  const [providerId, setProviderId] = useState(provider?.providerId ?? "");
  const [kind, setKind] = useState<"openai-compatible" | "deepseek">(provider?.kind ?? "openai-compatible");
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? "");
  const [reasoningEffort, setReasoningEffort] = useState<"" | "low" | "medium" | "high" | "max">(provider?.reasoningEffort ?? "");
  const [headers, setHeaders] = useState(
    Object.entries(provider?.extraHeaders ?? {}).map(([key, value]) => `${key}: ${value}`).join("\n")
  );
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [check, setCheck] = useState<ProviderCheckResultWire | undefined>(undefined);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const save = useAction();
  const remove = useAction();
  const checking = useAction();

  useEffect(() => {
    setProviderId(provider?.providerId ?? "");
    setKind(provider?.kind ?? "openai-compatible");
    setBaseUrl(provider?.baseUrl ?? "");
    setReasoningEffort(provider?.reasoningEffort ?? "");
    setHeaders(Object.entries(provider?.extraHeaders ?? {}).map(([key, value]) => `${key}: ${value}`).join("\n"));
    setApiKey("");
    setCheck(undefined);
    setNotice(null);
  }, [provider]);

  const submit = async () => {
    let extraHeaders: Record<string, string>;
    try {
      extraHeaders = parseHeaders(headers);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      return;
    }
    const draft: ProviderDraftWireView = {
      providerId,
      kind,
      baseUrl,
      ...(Object.keys(extraHeaders).length === 0 ? {} : { extraHeaders }),
      ...(reasoningEffort === "" ? {} : { reasoningEffort }),
    };
    const secret = apiKey.trim().length === 0 ? undefined : { apiKey: apiKey.trim() };
    const saved = await save.run(() =>
      provider === undefined
        ? api.createProvider(draft, secret)
        : api.updateProvider(provider.providerId, provider.revision, draft, secret)
    );
    if (saved !== undefined) {
      setApiKey("");
      setNotice("已保存。");
      toast.push(`Provider ${saved.providerId} 已保存`, "positive");
      onSaved(saved);
    }
  };

  const runCheck = async () => {
    if (provider === undefined || model.trim().length === 0) {
      setNotice("请填写用于检查的模型 ID。");
      return;
    }
    setCheck(undefined);
    const result = await checking.run(() => api.checkProvider(provider.providerId, model.trim()));
    if (result !== undefined) setCheck(result);
  };

  const runDelete = async () => {
    if (provider === undefined) return;
    const result = await remove.run(() => api.deleteProvider(provider.providerId, provider.revision));
    if (result !== undefined) {
      setConfirmDelete(false);
      toast.push(`已删除 Provider ${provider.providerId}`, "info");
      onDeleted();
    }
  };

  return (
    <form className={`panel ${styles.section}`} autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <header className={styles.panelHeader}>
        <h2>{creating ? "添加 Provider" : provider.providerId}</h2>
        {!creating && <Badge>revision {provider.revision}</Badge>}
      </header>
      <div className="form-grid">
        <label className="field">Provider ID
          <input required name="providerId" placeholder="provider-name" value={providerId} disabled={!creating} onChange={(event) => setProviderId(event.currentTarget.value)} />
        </label>
        <label className="field">接口类型
          <select name="kind" value={kind} onChange={(event) => setKind(event.currentTarget.value === "deepseek" ? "deepseek" : "openai-compatible")}>
            <option value="openai-compatible">OpenAI 兼容</option>
            <option value="deepseek">DeepSeek</option>
          </select>
        </label>
        <label className="field">Base URL
          <input required name="baseUrl" type="url" placeholder="https://example.com/v1" value={baseUrl} onChange={(event) => setBaseUrl(event.currentTarget.value)} />
        </label>
        <label className="field">reasoning effort（可选）
          <select name="reasoningEffort" value={reasoningEffort} onChange={(event) => setReasoningEffort(event.currentTarget.value as typeof reasoningEffort)}>
            <option value="">未设置</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="max">max</option>
          </select>
        </label>
        <label className="field">API Key
          <input name="apiKey" type="password" autoComplete="new-password" value={apiKey} onChange={(event) => setApiKey(event.currentTarget.value)} placeholder={provider?.apiKeyMask ?? "输入凭据"} />
          <small className="muted">留空表示沿用现有密钥。密钥不会回读。</small>
        </label>
        <label className={`field ${styles.full}`}>额外请求头（可选）
          <textarea name="headers" rows={2} value={headers} onChange={(event) => setHeaders(event.currentTarget.value)} placeholder="Header-Name: value" />
        </label>
      </div>
      <div className="toolbar">
        <button className="button primary" type="submit" disabled={save.busy}>{save.busy ? "保存中…" : "保存"}</button>
        {!creating && (
          <button className="button danger" type="button" onClick={() => setConfirmDelete(true)}>
            <IconTrash size={13} />
            <span>删除</span>
          </button>
        )}
      </div>
      <ErrorNote error={save.error} />
      {isApiError(save.error) && save.error.code === "revision_conflict" && (
        <button className="button" type="button" onClick={onReload}>重新加载 Provider</button>
      )}
      <ErrorNote error={remove.error} />
      {notice !== null && <p className="note" role="status">{notice}</p>}
      {!creating && (
        <div className="panel stack" aria-label="连接检查">
          <div className="form-grid">
            <label className="field">检查模型 ID
              <input name="checkModel" value={model} onChange={(event) => setModel(event.currentTarget.value)} placeholder="fast-model" />
            </label>
            <div className="toolbar" style={{ alignSelf: "end" }}>
              <button className="button" type="button" disabled={checking.busy} onClick={() => void runCheck()}>检查连接</button>
            </div>
          </div>
          <ErrorNote error={checking.error} />
          {check !== undefined && (
            check.ok ? (
              <p className="note" role="status">
                通过 · {check.latencyMs} ms · 结束原因 <code>{check.finishReason}</code> ·
                {" "}{JSON.stringify(check.usage ?? "未返回 usage")}
              </p>
            ) : (
              <p className="note" role="alert">
                检查失败 · {check.code}：{check.message}{check.retryable === true ? "（可重试）" : ""}
              </p>
            )
          )}
        </div>
      )}
      {!creating && confirmDelete && (
        <Modal
          title={`删除 ${provider.providerId}？`}
          size="sm"
          closeLabel="关闭"
          onClose={() => setConfirmDelete(false)}
          footer={<button className="button danger" type="button" disabled={remove.busy} onClick={() => void runDelete()}>确认删除</button>}
        >
          <p>依赖该 Provider 的档案将无法再调用模型。服务端在 Provider 仍被引用时会拒绝删除。</p>
        </Modal>
      )}
    </form>
  );
}

export const MAX_THINKING_GUIDANCE_CHARS = 1_000;

export const DEFAULT_FAST_THINKING_GUIDANCE =
  'Keep internal thinking concise (~60-150 words): verify current facts, constraints, prior errors, and exact parameter semantics for this turn—whether acting, querying missing facts, recording key findings in workspace, or ending the turn with plain text. Avoid re-deriving unrelated future plans or repeating "Wait/Actually" loops in thinking.';

export const DEFAULT_DELIBERATE_THINKING_GUIDANCE =
  'Keep internal thinking focused (~100-220 words): ground decisions in current observations, active stage/checklist state, and prior failure facts; pick one concrete plan or adjustment and commit to the next tool call or plain-text conclusion. Avoid revisiting unrelated agenda items or repeating "Wait/Actually" loops.';

const MIND_DEFAULTS = {
  fast: { reasoning: false, modelCalls: 2, toolCalls: 8, durationMs: 30_000, outputTokens: 2_000 },
  deliberate: { reasoning: true, modelCalls: 6, toolCalls: 24, durationMs: 120_000, outputTokens: 8_000 },
} as const;

const MIND_LABELS = { fast: "快速心智", deliberate: "深度心智" } as const;

const DEFAULT_FIELDS = {
  maxModelCalls: "modelCalls",
  maxToolCalls: "toolCalls",
  maxDurationMs: "durationMs",
  maxOutputTokens: "outputTokens",
} as const;

function templateValue(
  profile: AgentProfileView | undefined,
  mind: "fast" | "deliberate",
  field: keyof typeof DEFAULT_FIELDS
): number {
  const template = mind === "fast" ? profile?.models.fastTemplate : profile?.models.deliberateTemplate;
  const value = template?.[field];
  return typeof value === "number"
    ? value
    : MIND_DEFAULTS[mind][DEFAULT_FIELDS[field]];
}

function buildMindTemplate(
  existing: ReasoningTemplateView | undefined,
  input: {
    readonly reasoning: boolean;
    readonly thinkingGuidance: string;
    readonly modelCalls: number;
    readonly toolCalls: number;
    readonly duration: number;
    readonly output: number;
  }
): ReasoningTemplateView {
  const {
    thinkingGuidance: _prevGuidance,
    reasoning: prevReasoning,
    context: prevContext,
    ...rest
  } = existing ?? {};
  const trimmedGuidance = input.thinkingGuidance.trim();
  const syncedContext =
    typeof prevContext === "object" &&
    prevContext !== null &&
    !Array.isArray(prevContext) &&
    typeof (prevContext as Record<string, unknown>)["budget"] === "object" &&
    (prevContext as Record<string, unknown>)["budget"] !== null &&
    !Array.isArray((prevContext as Record<string, unknown>)["budget"])
      ? {
          ...(prevContext as Record<string, unknown>),
          budget: {
            ...((prevContext as Record<string, unknown>)["budget"] as Record<
              string,
              unknown
            >),
            maxOutputTokens: input.output,
          },
        }
      : prevContext;
  return {
    ...rest,
    ...(syncedContext === undefined ? {} : { context: syncedContext }),
    reasoning: {
      enabled: input.reasoning,
      ...(input.reasoning && prevReasoning?.effort !== undefined
        ? { effort: prevReasoning.effort }
        : {}),
    },
    ...(trimmedGuidance.length === 0
      ? {}
      : { thinkingGuidance: trimmedGuidance }),
    maxModelCalls: input.modelCalls,
    maxToolCalls: input.toolCalls,
    maxDurationMs: input.duration * 1_000,
    maxOutputTokens: input.output,
  };
}

export function ProfilesPage({ profileId }: { profileId?: string }) {
  useLocale();
  const { api } = useConsole();
  const profiles = useResource((signal) => api.listProfiles({ limit: 200 }, { signal }), []);
  const providers = useResource((signal) => api.listProviders({ limit: 200 }, { signal }), []);
  const list = profiles.data?.items ?? [];
  const creating = profileId === "new";
  const selected = creating
    ? undefined
    : profileId === undefined
      ? list[0]
      : list.find((profile) => profile.profileId === profileId);

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("档案", "Agent Profiles")}
        description={tr(
          "管理人格、记忆作用域和两套心智。Agent 会根据需要自行请求切换。",
          "Manage agent personas, memory isolation, and fast/deliberate mind templates."
        )}
        actions={
          <a className="button primary sm" href="#/profiles/new">
            <IconPlus size={14} />
            <span>{tr("新建档案", "New Profile")}</span>
          </a>
        }
      />
      {profiles.error !== undefined && <ErrorNote error={profiles.error} />}
      <div className={styles.split}>
        <section className={`panel ${styles.section}`} aria-label="Agent 档案列表">
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconUserCog size={15} className={styles.panelIcon} />
              <h2>档案列表</h2>
            </div>
            <Badge>{list.length} 个</Badge>
          </header>
          {profiles.loading && profiles.data === undefined ? (
            <Loading label="正在读取档案…" />
          ) : list.length === 0 ? (
            <EmptyState
              title="尚未创建档案"
              description="创建一个 Agent 档案以配置人格、记忆作用域及快速/深度双心智模型。"
              action={<a className="button primary sm" href="#/profiles/new">新建档案</a>}
            />
          ) : (
            <ul className={styles.profileList}>
              {list.map((profile) => {
                const isSelected = !creating && selected?.profileId === profile.profileId;
                return (
                  <li key={profile.profileId} data-selected={isSelected ? "true" : undefined}>
                    <a
                      className={styles.profileChoice}
                      href={`#/profiles/${encodeURIComponent(profile.profileId)}`}
                      aria-current={isSelected ? "page" : undefined}
                    >
                      <span>
                        <strong>{profile.displayName}</strong>
                        <span className={`mono muted ${styles.secondary}`}>
                          {profile.profileId} · {profile.models.fast} / {profile.models.deliberate}
                        </span>
                      </span>
                      <Badge tone="neutral">
                        按会话隔离
                      </Badge>
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <div className="stack">
          {profileId !== undefined && !creating && selected === undefined && profiles.data !== undefined ? (
            <section className={`panel ${styles.section}`}>
              <h2>找不到该档案</h2>
              <p className="muted">请从左侧列表选择已有档案，或新建一个档案。</p>
              <div>
                <a className="button" href="#/profiles">返回档案</a>
              </div>
            </section>
          ) : creating || selected !== undefined ? (
            <ProfileForm
              key={creating ? "new" : selected?.profileId}
              profile={creating ? undefined : selected}
              providers={providers.data?.items ?? []}
              providersError={providers.error}
              onReload={profiles.reload}
              onSaved={() => profiles.reload()}
              onDeleted={() => {
                profiles.reload();
                window.location.hash = "#/profiles";
              }}
            />
          ) : (
            <section className={`panel ${styles.section}`}>
              <EmptyState
                title="选择或新建 Agent 档案"
                description="点击左侧档案查看和编辑其人格与心智预算。"
              />
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

function ProfileForm({
  profile,
  providers,
  providersError,
  onReload,
  onSaved,
  onDeleted,
}: {
  readonly profile: AgentProfileView | undefined;
  readonly providers: readonly ProviderWireView[];
  readonly providersError: unknown;
  readonly onReload: () => void;
  readonly onSaved: () => void;
  readonly onDeleted: () => void;
}) {
  const { api } = useConsole();
  const toast = useToast();
  const creating = profile === undefined;
  const [profileId, setProfileId] = useState(profile?.profileId ?? "");
  const [displayName, setDisplayName] = useState(profile?.displayName ?? "");
  const [persona, setPersona] = useState(profile?.persona ?? "");
  const [providerId, setProviderId] = useState(profile?.models.provider.providerId ?? providers[0]?.providerId ?? "");
  const [fastModel, setFastModel] = useState(profile?.models.fast ?? "");
  const [deepModel, setDeepModel] = useState(profile?.models.deliberate ?? "");
  const [fastReasoning, setFastReasoning] = useState(profile?.models.fastTemplate?.reasoning?.enabled ?? MIND_DEFAULTS.fast.reasoning);
  const [deepReasoning, setDeepReasoning] = useState(profile?.models.deliberateTemplate?.reasoning?.enabled ?? MIND_DEFAULTS.deliberate.reasoning);
  const [fastThinkingGuidance, setFastThinkingGuidance] = useState(
    creating
      ? DEFAULT_FAST_THINKING_GUIDANCE
      : (profile?.models.fastTemplate?.thinkingGuidance ?? "")
  );
  const [deepThinkingGuidance, setDeepThinkingGuidance] = useState(
    creating
      ? DEFAULT_DELIBERATE_THINKING_GUIDANCE
      : (profile?.models.deliberateTemplate?.thinkingGuidance ?? "")
  );
  const [fast, setFast] = useState({ modelCalls: templateValue(profile, "fast", "maxModelCalls"), toolCalls: templateValue(profile, "fast", "maxToolCalls"), duration: Math.round(templateValue(profile, "fast", "maxDurationMs") / 1_000), output: templateValue(profile, "fast", "maxOutputTokens") });
  const [deep, setDeep] = useState({ modelCalls: templateValue(profile, "deliberate", "maxModelCalls"), toolCalls: templateValue(profile, "deliberate", "maxToolCalls"), duration: Math.round(templateValue(profile, "deliberate", "maxDurationMs") / 1_000), output: templateValue(profile, "deliberate", "maxOutputTokens") });
  const scope = "per_session" as const;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [comparison, setComparison] = useState<AgentProfileView | undefined>(undefined);
  const save = useAction();
  const remove = useAction();

  useEffect(() => {
    if (providerId === "" && providers[0] !== undefined) {
      setProviderId(providers[0].providerId);
    }
  }, [providerId, providers]);

  useEffect(() => {
    if (profile !== undefined && isApiError(save.error) && save.error.code === "revision_conflict") {
      // Keep the operator's draft and show the freshly loaded server value
      // side by side so they can decide what to apply.
      setComparison(profile);
    } else if (!isApiError(save.error)) {
      setComparison(undefined);
    }
  }, [profile, save.error]);

  const submit = async () => {
    if (providerId === "") {
      setNotice("请先在模型页配置一个 Provider。");
      return;
    }
    if (
      fastThinkingGuidance.trim().length > MAX_THINKING_GUIDANCE_CHARS ||
      deepThinkingGuidance.trim().length > MAX_THINKING_GUIDANCE_CHARS
    ) {
      setNotice(`思考引导词最多 ${MAX_THINKING_GUIDANCE_CHARS} 字符。`);
      return;
    }
    const draft: AgentProfileDraftView = {
      profileId,
      displayName,
      persona,
      models: {
        provider: { providerId },
        fast: fastModel,
        deliberate: deepModel,
        fastTemplate: buildMindTemplate(profile?.models.fastTemplate, {
          reasoning: fastReasoning,
          thinkingGuidance: fastThinkingGuidance,
          modelCalls: fast.modelCalls,
          toolCalls: fast.toolCalls,
          duration: fast.duration,
          output: fast.output,
        }),
        deliberateTemplate: buildMindTemplate(
          profile?.models.deliberateTemplate,
          {
            reasoning: deepReasoning,
            thinkingGuidance: deepThinkingGuidance,
            modelCalls: deep.modelCalls,
            toolCalls: deep.toolCalls,
            duration: deep.duration,
            output: deep.output,
          }
        ),
      },
      memoryScope: scope,
    };
    const saved = await save.run(() =>
      profile === undefined
        ? api.createProfile(draft)
        : api.updateProfile(profile.profileId, profile.revision, draft)
    );
    if (saved !== undefined) {
      setNotice("已保存。修改人格在新建或重启 Session 后生效。");
      toast.push(`档案 ${saved.displayName} 已保存`, "positive");
      onSaved();
      if (creating) window.location.hash = `#/profiles/${encodeURIComponent(saved.profileId)}`;
    }
  };

  const runDelete = async () => {
    if (profile === undefined) return;
    const result = await remove.run(() => api.deleteProfile(profile.profileId, profile.revision));
    if (result !== undefined) {
      setConfirmDelete(false);
      toast.push(`已删除档案 ${profile.displayName}`, "info");
      onDeleted();
    }
  };

  return (
    <form className="stack" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <section className={`panel ${styles.section}`}>
        <header className={styles.panelHeader}>
          <h2>{profile === undefined ? "新建档案" : profile.displayName}</h2>
          <div className="toolbar">
            {profile !== undefined && <Badge>revision {profile.revision}</Badge>}
            {profile !== undefined && <button className="button danger" type="button" onClick={() => setConfirmDelete(true)}>删除</button>}
            <button className="button primary" type="submit" disabled={save.busy}>{save.busy ? "保存中…" : "保存"}</button>
          </div>
        </header>
        <div className="form-grid">
          <label className="field">档案 ID
            <input required name="profileId" value={profileId} disabled={!creating} onChange={(event) => setProfileId(event.currentTarget.value)} placeholder="profile-id" />
          </label>
          <label className="field">显示名称
            <input required name="displayName" value={displayName} onChange={(event) => setDisplayName(event.currentTarget.value)} />
          </label>
          <label className="field">模型 Provider
            <select name="profileProvider" value={providerId} onChange={(event) => setProviderId(event.currentTarget.value)}>
              {providers.length === 0 && <option value="">尚未配置</option>}
              {providers.map((provider) => <option key={provider.providerId} value={provider.providerId}>{provider.providerId}</option>)}
            </select>
          </label>
          <label className={`field ${styles.full}`}>人格
            <textarea name="persona" rows={4} value={persona} onChange={(event) => setPersona(event.currentTarget.value)} />
            <small className="muted">人格描述 Agent 的身份和性格，不要写游戏路线、步骤或清单。游戏路线、步骤和资源取舍由 Agent 自行决定。</small>
          </label>
        </div>
        <p className="muted">每个 Session 独立隔离记忆、派生技能、世界模型与蓝图；档案仅定义人格与模型配置。</p>
        {providersError !== undefined && <ErrorNote error={providersError} />}
        {providers.length === 0 && <p className="note">尚未配置 Provider。<a className={styles.rowLink} href="#/models">前往模型页</a></p>}
        <ErrorNote error={save.error} />
        {isApiError(save.error) && save.error.code === "revision_conflict" && (
          <div className="stack">
            <button className="button" type="button" onClick={onReload}>重新加载档案</button>
            <p className="muted">草稿保留在下方表单中；重新加载后对照服务端当前值，再次保存会使用最新 revision。</p>
          </div>
        )}
        {comparison !== undefined && (
          <details className={styles.details} open>
            <summary>服务端当前值（revision {comparison.revision}）</summary>
            <dl className={styles.facts}>
              <div><dt>显示名称</dt><dd>{comparison.displayName}</dd></div>
              <div><dt>状态隔离</dt><dd>按会话隔离</dd></div>
              <div><dt>快速心智模型</dt><dd className="mono">{comparison.models.fast}</dd></div>
              <div><dt>深度心智模型</dt><dd className="mono">{comparison.models.deliberate}</dd></div>
              <div className={styles.full}><dt>人格</dt><dd>{comparison.persona || "—"}</dd></div>
              <div className={styles.full}><dt>快速心智思考引导词</dt><dd>{comparison.models.fastTemplate?.thinkingGuidance || "—"}</dd></div>
              <div className={styles.full}><dt>深度心智思考引导词</dt><dd>{comparison.models.deliberateTemplate?.thinkingGuidance || "—"}</dd></div>
            </dl>
          </details>
        )}
        {notice !== null && <p className="note" role="status">{notice}</p>}
      </section>
      <section className={styles.minds} aria-label="心智配置">
        {(["fast", "deliberate"] as const).map((mind) => {
          const label = MIND_LABELS[mind];
          const reasoning = mind === "fast" ? fastReasoning : deepReasoning;
          const setReasoning = mind === "fast" ? setFastReasoning : setDeepReasoning;
          const thinkingGuidance =
            mind === "fast" ? fastThinkingGuidance : deepThinkingGuidance;
          const setThinkingGuidance =
            mind === "fast"
              ? setFastThinkingGuidance
              : setDeepThinkingGuidance;
          const values = mind === "fast" ? fast : deep;
          const setValues = mind === "fast" ? setFast : setDeep;
          const model = mind === "fast" ? fastModel : deepModel;
          const setModel = mind === "fast" ? setFastModel : setDeepModel;
          return (
            <fieldset key={mind} className={`panel ${styles.section} ${styles.mind}`} data-mind={mind}>
              <legend>
                {mind === "fast" ? <IconZap size={14} className={styles.panelIcon} /> : <IconBrain size={14} className={styles.panelIcon} />}
                <span>{label}</span>
                <span className="mono muted">{mind}</span>
              </legend>
              <label className="field">模型 ID
                <input required name={`model-${mind}`} value={model} onChange={(event) => setModel(event.currentTarget.value)} placeholder="model-id" />
              </label>
              <label className={styles.checkbox}>
                <input type="checkbox" name={`${mind}-reasoning`} checked={reasoning} onChange={(event) => setReasoning(event.currentTarget.checked)} />
                启用 reasoning
              </label>
              <label className="field">思考引导词（thinkingGuidance，可选）
                <textarea
                  name={`${mind}-thinkingGuidance`}
                  rows={3}
                  maxLength={MAX_THINKING_GUIDANCE_CHARS}
                  value={thinkingGuidance}
                  onChange={(event) => setThinkingGuidance(event.currentTarget.value)}
                  placeholder="留空则不额外约束思考篇幅"
                />
                <small className="muted">
                  <strong>默认优化（限制 LLM 过度思考）：</strong>仅在启用 reasoning 且内容非空时追加至末尾动态上下文，不影响历史 KV 缓存前缀（最多 {MAX_THINKING_GUIDANCE_CHARS} 字符）。
                </small>
              </label>
              <div className="form-grid">
                <label className="field">模型调用次数<input required name={`${mind}-modelCalls`} type="number" min={1} step={1} value={values.modelCalls} onChange={(event) => setValues({ ...values, modelCalls: Number(event.currentTarget.value) })} /></label>
                <label className="field">工具调用次数<input required name={`${mind}-toolCalls`} type="number" min={0} step={1} value={values.toolCalls} onChange={(event) => setValues({ ...values, toolCalls: Number(event.currentTarget.value) })} /></label>
                <label className="field">时长（秒）<input required name={`${mind}-duration`} type="number" min={1} step={1} value={values.duration} onChange={(event) => setValues({ ...values, duration: Number(event.currentTarget.value) })} /></label>
                <label className="field">输出 token<input required name={`${mind}-output`} type="number" min={1} step={1} value={values.output} onChange={(event) => setValues({ ...values, output: Number(event.currentTarget.value) })} /></label>
              </div>
            </fieldset>
          );
        })}
      </section>
      <p className="note">以上预算默认值与核心快速 / 深度模板一致（控制面当前未提供单独的默认值读取端点）。Agent 会根据需要自行请求切换；操作员只配置两套心智，不决定何时使用。</p>
      {!creating && confirmDelete && (
        <Modal
          title={`删除 ${profile.displayName}？`}
          size="sm"
          closeLabel="关闭"
          onClose={() => setConfirmDelete(false)}
          footer={<button className="button danger" type="button" disabled={remove.busy} onClick={() => void runDelete()}>确认删除</button>}
        >
          <p>被 Session 或 Session 配置引用的档案无法删除。删除后记忆分区不会自动迁移。</p>
          <ErrorNote error={remove.error} />
        </Modal>
      )}
    </form>
  );
}

function paramSummary(params: unknown): string {
  if (params === undefined) return "—";
  const text = JSON.stringify(params);
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
}

export function AuditPage() {
  useLocale();
  const { api } = useConsole();
  const first = useResource((signal) => api.listAudit({ limit: 100 }, { signal }), []);
  const [entries, setEntries] = useState<readonly AuditEntryBody[]>([]);
  const [cursor, setCursor] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [resultFilter, setResultFilter] = useState<"all" | "ok" | "fail">("all");
  const more = useAction();

  useEffect(() => {
    if (first.data !== undefined) {
      setEntries(first.data.items);
      setCursor(first.data.nextCursor);
    }
  }, [first.data]);

  const loadMore = async () => {
    if (cursor === undefined) return;
    const page = await more.run(() => api.listAudit({ limit: 100, cursor }));
    if (page !== undefined) {
      setEntries((current) => [...current, ...page.items]);
      setCursor(page.nextCursor);
    }
  };

  const ordered = useMemo(
    () => [...entries].sort((left, right) => right.at.localeCompare(left.at)),
    [entries]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ordered.filter((entry) => {
      if (resultFilter === "ok" && !entry.result.ok) return false;
      if (resultFilter === "fail" && entry.result.ok) return false;
      if (q.length === 0) return true;
      return (
        entry.actor.toLowerCase().includes(q) ||
        entry.action.toLowerCase().includes(q) ||
        (entry.target?.toLowerCase().includes(q) ?? false) ||
        (entry.result.code?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [ordered, query, resultFilter]);

  const skipped = first.data?.skipped ?? 0;

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("审计", "Audit Log")}
        description={tr(
          "按时间查看操作员动作、脱敏参数和结果。",
          "Chronological record of operator actions, redacted arguments, and outcomes."
        )}
        actions={
          <button className="button sm" type="button" onClick={first.reload} disabled={first.loading}>
            <IconRefresh size={14} />
            <span>{tr("刷新", "Refresh")}</span>
          </button>
        }
      />
      <section className={`panel ${styles.section}`} aria-label="审计记录">
        <header className={styles.panelHeader}>
          <div className={styles.panelTitle}>
            <IconShield size={15} className={styles.panelIcon} />
            <h2>操作记录</h2>
          </div>
          <Badge>{ordered.length} 条</Badge>
        </header>
        {ordered.length > 0 && (
          <div className={styles.auditFilters}>
            <input
              type="search"
              aria-label="筛选审计记录"
              placeholder="搜索操作 / 目标 / 操作员 / 错误码…"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              className={styles.searchInput}
            />
            <div className="filter-pills" role="group" aria-label="按结果筛选审计">
              {(
                [
                  ["all", "全部"],
                  ["ok", "成功"],
                  ["fail", "失败"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="filter-pill"
                  aria-pressed={resultFilter === key}
                  onClick={() => setResultFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
        {first.error !== undefined && <ErrorNote error={first.error} />}
        {skipped > 0 && (
          <p className="note" role="status">
            审计文件中有 {skipped} 行无法解析，已跳过。
          </p>
        )}
        {first.loading && first.data === undefined ? (
          <Loading label="正在读取审计记录…" />
        ) : ordered.length === 0 ? (
          <EmptyState title="该范围暂无审计记录" />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<IconShield size={18} />}
            title="没有匹配的审计记录"
            description="没有匹配当前筛选条件的审计记录。"
            action={
              <button
                className="button sm"
                type="button"
                onClick={() => { setQuery(""); setResultFilter("all"); }}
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
                  <th scope="col">时间</th>
                  <th scope="col">操作员</th>
                  <th scope="col">操作</th>
                  <th scope="col">目标</th>
                  <th scope="col">脱敏参数</th>
                  <th scope="col">结果</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((entry) => {
                  const summary = paramSummary(entry.params);
                  const expandable =
                    entry.params !== undefined && summary.length > 60;
                  return (
                    <tr key={`${entry.requestId ?? entry.at}-${entry.action}-${entry.target ?? ""}`}>
                      <td className="mono">{formatIsoTime(entry.at)}</td>
                      <td className="mono">{entry.actor}</td>
                      <td>{entry.action}</td>
                      <td className="mono">{entry.target ?? "—"}</td>
                      <td className="mono">
                        {expandable ? (
                          <details className={styles.paramDetails}>
                            <summary>{summary.slice(0, 60)}…</summary>
                            <JsonBlock value={entry.params} label="脱敏参数" maxHeight="12rem" />
                          </details>
                        ) : (
                          summary
                        )}
                      </td>
                      <td>
                        <Badge tone={entry.result.ok ? "positive" : "critical"}>
                          {entry.result.ok ? "成功" : entry.result.code ?? "失败"}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className={`toolbar ${styles.auditFooter}`}>
          <span className="muted" role="status">
            {cursor === undefined ? "已显示全部记录" : `已加载 ${ordered.length} 条`}
          </span>
          {cursor !== undefined && (
            <button className="button" type="button" disabled={more.busy} onClick={() => void loadMore()}>
              {more.busy ? "加载中…" : "加载更多"}
            </button>
          )}
        </div>
        <ErrorNote error={more.error} />
      </section>
    </div>
  );
}
