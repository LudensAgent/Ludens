import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentProfileDraftView,
  AgentProfileView,
  AuditEntryBody,
  GateStateEventView,
  PackageDetailView,
  PackageLifecycleEventView,
  PlanOutcomeView,
  PluginUpdateInfoView,
  ProviderCheckResultWire,
  ProviderDraftWireView,
  ProviderWireView,
  ReasoningTemplateView,
} from "@ludensagent/control-plane/api-types";
import { isApiError } from "@ludensagent/web/api/client";
import {
  fetchPluginUpdates,
  fetchSetupOperation,
  ignorePluginUpdate,
  startSetupPluginInstall,
  type SetupOperationView,
} from "@ludensagent/web/api/setup";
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

type AdapterDialog = "plan" | "enable" | "disable" | "uninstall" | "upgrade" | "retry";

function LifecycleResult({
  event,
}: {
  readonly event: PackageLifecycleEventView | undefined;
}) {
  useLocale();
  if (event === undefined) return null;
  return (
    <p className="note" role="status">
      {tr("操作", "Operation")} {event.kind} · {event.status}
      {event.result?.code !== null && event.result?.code !== undefined
        ? ` · ${String(event.result.code)}`
        : ""}
      {event.result?.step !== null && event.result?.step !== undefined
        ? tr(` · 步骤 ${String(event.result.step)}`, ` · step ${String(event.result.step)}`)
        : ""}
      {event.error === null ? "" : ` · ${event.error}`}
    </p>
  );
}

export function AdaptersPage({
  packageId,
  packageVersion,
}: {
  packageId?: string;
  packageVersion?: string;
}) {
  useLocale();
  const { api, auth, stream } = useConsole();
  const toast = useToast();
  const snapshot = useStreamSnapshot(stream);
  const [dialog, setDialog] = useState<AdapterDialog | null>(null);
  const [plan, setPlan] = useState<PlanOutcomeView | undefined>(undefined);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<{
    readonly operationId: string;
    readonly kind: string;
    readonly packageId: string;
    readonly packageVersion?: string;
  } | null>(null);
  const [updates, setUpdates] = useState<readonly PluginUpdateInfoView[]>([]);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [customVersionByPlugin, setCustomVersionByPlugin] = useState<
    Readonly<Record<string, string>>
  >({});
  const [installingUpdate, setInstallingUpdate] = useState<{
    readonly pluginId: string;
    readonly packageId: string;
    readonly title: string;
    readonly targetVersion: string;
    readonly operation: SetupOperationView;
  } | null>(null);
  const [justInstalledGuide, setJustInstalledGuide] = useState<{
    readonly packageId: string;
    readonly title: string;
    readonly version: string;
  } | null>(null);
  const lifecycle = useAction();
  const planning = useAction();
  const defaultAction = useAction();
  const updateAction = useAction();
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

  const loadUpdates = async (force = false, signal?: AbortSignal) => {
    setCheckingUpdates(true);
    try {
      const next = await fetchPluginUpdates(auth.getToken(), { force, signal });
      if (!signal?.aborted) {
        setUpdates(next);
      }
    } finally {
      if (!signal?.aborted) {
        setCheckingUpdates(false);
      }
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    void loadUpdates(false, controller.signal);
    return () => controller.abort();
  }, [auth]);

  // Poll an in-flight plugin update installation from npm/registry until finished.
  useEffect(() => {
    if (installingUpdate === null || installingUpdate.operation.status !== "running") {
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opId = installingUpdate.operation.operationId;
    const poll = async () => {
      try {
        const nextOp = await fetchSetupOperation(
          auth.getToken(),
          opId,
          controller.signal
        );
        if (controller.signal.aborted) return;
        setInstallingUpdate((current) =>
          current === null ? null : { ...current, operation: nextOp }
        );
        if (nextOp.status === "running") {
          timer = setTimeout(() => void poll(), 1_000);
          return;
        }
        if (nextOp.status === "completed") {
          setJustInstalledGuide({
            packageId: installingUpdate.packageId,
            title: installingUpdate.title,
            version: installingUpdate.targetVersion,
          });
          toast.push(
            tr(
              `已安装 ${installingUpdate.title} v${installingUpdate.targetVersion}（旧版保留）`,
              `Installed ${installingUpdate.title} v${installingUpdate.targetVersion} (previous versions kept)`
            ),
            "positive"
          );
          catalog.reload();
          sessions.reload();
          void loadUpdates(false);
          window.dispatchEvent(new Event("ludens:plugin-updates-changed"));
        }
      } catch {
        if (!controller.signal.aborted) {
          timer = setTimeout(() => void poll(), 2_000);
        }
      }
    };
    timer = setTimeout(() => void poll(), 800);
    return () => {
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [installingUpdate?.operation.operationId, installingUpdate?.operation.status, auth]);

  const entries = catalog.data?.items ?? [];
  const versionCountsByPackage = useMemo(() => {
    const map = new Map<string, number>();
    for (const entry of entries) {
      map.set(entry.packageId, (map.get(entry.packageId) ?? 0) + 1);
    }
    return map;
  }, [entries]);
  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (q.length === 0) return entries;
    return entries.filter(
      (entry) =>
        entry.gameId.toLowerCase().includes(q) ||
        entry.packageId.toLowerCase().includes(q) ||
        entry.packageVersion.toLowerCase().includes(q) ||
        entry.adapterId.toLowerCase().includes(q) ||
        entry.state.toLowerCase().includes(q)
    );
  }, [entries, query]);
  const selectedEntry = useMemo(() => {
    if (packageId === undefined) {
      return entries[0];
    }
    if (packageVersion !== undefined) {
      const exact = entries.find(
        (entry) =>
          entry.packageId === packageId && entry.packageVersion === packageVersion
      );
      if (exact !== undefined) return exact;
    }
    const matching = entries.filter((entry) => entry.packageId === packageId);
    return (
      matching.find((entry) => entry.isDefault === true) ??
      matching[0]
    );
  }, [entries, packageId, packageVersion]);
  const selectedId = selectedEntry?.packageId ?? packageId;
  const selectedVersion = selectedEntry?.packageVersion;
  const hasMultipleVersions =
    selectedId !== undefined && (versionCountsByPackage.get(selectedId) ?? 0) > 1;
  const versionParam = hasMultipleVersions ? selectedVersion : undefined;
  const selectedSlotIdentity =
    selectedId === undefined
      ? undefined
      : selectedVersion === undefined
        ? selectedId
        : `${selectedId}@${selectedVersion}`;

  const detail = useResource(
    (signal) =>
      selectedId === undefined
        ? Promise.resolve(null)
        : api.getAdapter(selectedId, {
            signal,
            ...(versionParam === undefined ? {} : { version: versionParam }),
          }),
    [selectedId, versionParam]
  );
  useGapReload(stream, detail.reload);
  const selectedSlotRef = useRef(selectedSlotIdentity);
  useEffect(() => {
    selectedSlotRef.current = selectedSlotIdentity;
  }, [selectedSlotIdentity]);

  // `useResource` keeps the previous payload while a new dependency loads;
  // only accept a detail view that belongs to the currently selected package slot.
  const detailView: PackageDetailView | null =
    detail.data !== undefined &&
    detail.data !== null &&
    detail.data.packageId === selectedId &&
    (versionParam === undefined ||
      detail.data.catalog?.packageVersion === versionParam ||
      detail.data.record?.packageVersion === versionParam)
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
  }, [selectedSlotIdentity]);

  const startLifecycle = async (
    kind: "install" | "enable" | "disable" | "uninstall" | "upgrade" | "retry"
  ) => {
    if (selectedId === undefined) return;
    setDialog(null);
    const scopeKey = `${selectedSlotIdentity ?? selectedId}:${kind}`;
    if (writeKey.current?.scope !== scopeKey) {
      writeKey.current = { scope: scopeKey, key: newWriteKey() };
    }
    const options = {
      idempotencyKey: writeKey.current.key,
      ...(versionParam === undefined ? {} : { version: versionParam }),
    };
    const task =
      kind === "install"
        ? () => api.installAdapter(selectedId, options)
        : kind === "enable"
          ? () => api.enableAdapter(selectedId, options)
          : kind === "disable"
            ? () => api.disableAdapter(selectedId, options)
            : kind === "uninstall"
              ? () => api.uninstallAdapter(selectedId, options)
              : kind === "upgrade"
                ? () => api.upgradeAdapter(selectedId, options)
                : () => api.retryAdapter(selectedId, options);
    const result = await lifecycle.run(task);
    if (result !== undefined) {
      writeKey.current = undefined;
      if (selectedSlotRef.current === selectedSlotIdentity) {
        setPolledEvent(undefined);
        setActive({
          operationId: result.operationId,
          kind,
          packageId: selectedId,
          ...(selectedVersion === undefined ? {} : { packageVersion: selectedVersion }),
        });
      }
      toast.push(
        tr(
          `已提交 ${lifecycleOperationLabel(kind)} 请求`,
          `Submitted ${lifecycleOperationLabel(kind)} request`
        ),
        "info"
      );
    }
  };

  const runPlan = async () => {
    if (selectedId === undefined) return;
    const result = await planning.run(() =>
      api.planAdapter(selectedId, versionParam === undefined ? undefined : { version: versionParam })
    );
    if (result !== undefined) {
      setPlan(result.plan);
      setDialog("plan");
    }
  };

  const handleSetDefaultVersion = async () => {
    if (selectedEntry === undefined) return;
    const result = await defaultAction.run(() =>
      api.setDefaultAdapterVersion(
        selectedEntry.packageId,
        selectedEntry.packageVersion
      )
    );
    if (result !== undefined) {
      toast.push(
        tr(
          `已将 v${result.defaultVersion} 设为新建 Session 默认版本`,
          `Set v${result.defaultVersion} as default for new sessions`
        ),
        "positive"
      );
      catalog.reload();
      detail.reload();
    }
  };

  const handleInstallUpstreamUpdate = async (
    update: PluginUpdateInfoView,
    explicitVersion?: string
  ) => {
    const targetVersion = explicitVersion?.trim() || update.latestVersion;
    if (targetVersion === undefined || targetVersion.length === 0) return;
    const displayTitle =
      entries.find((e) => e.packageId === update.packageId)?.gameId ??
      update.pluginId;
    const op = await updateAction.run(() =>
      startSetupPluginInstall(auth.getToken(), {
        pluginId: update.pluginId,
        source: "npm",
        version: targetVersion,
        setAsDefault: explicitVersion === undefined,
      })
    );
    if (op !== undefined) {
      setInstallingUpdate({
        pluginId: update.pluginId,
        packageId: update.packageId,
        title: displayTitle,
        targetVersion,
        operation: op,
      });
    }
  };

  const handleIgnoreUpdate = async (
    update: PluginUpdateInfoView,
    version: string | null
  ) => {
    const res = await updateAction.run(() =>
      ignorePluginUpdate(auth.getToken(), update.pluginId, version)
    );
    if (res !== undefined) {
      toast.push(
        version === null
          ? tr("已恢复版本更新提示", "Update notice restored")
          : tr(`已忽略 v${version} 的更新提示`, `Muted update notice for v${version}`),
        "info"
      );
      await loadUpdates(false);
      window.dispatchEvent(new Event("ludens:plugin-updates-changed"));
    }
  };

  const state = selectedEntry === undefined ? undefined : adapterState(selectedEntry.state);
  const inUse = selectedId === undefined
    ? []
    : packageInUse(sessions.data?.items ?? [], selectedId, selectedVersion);
  const summary = uninstallSummary(detailView);
  const gateState = gate?.state ?? health.data?.gate;
  const gateActiveRuns = gate?.activeRuns ?? health.data?.activeRuns ?? 0;
  const gateBlocked = gateState !== undefined && gateState !== "open";
  const operationRunning = activeEvent?.status === "running";
  const availableUpdates = updates.filter((u) => u.hasUpdate && u.latestVersion !== undefined);

  return (
    <div className="stack view-enter">
      <PageHeader
        title={tr("适配器", "Game Adapters")}
        description={tr(
          "查看游戏包、多版本共存状态、知识资产与生命周期。安装新版不会覆盖或中断已有 Session。",
          "Manage game adapter packages, side-by-side versions, knowledge assets, and lifecycle. Installing a new version keeps existing sessions untouched."
        )}
        actions={
          <>
            <button
              className="button sm"
              type="button"
              onClick={() => void loadUpdates(true)}
              disabled={checkingUpdates}
            >
              <span>{checkingUpdates ? tr("检查更新中…", "Checking…") : tr("检查更新", "Check Updates")}</span>
            </button>
            <button className="button sm" type="button" onClick={() => { catalog.reload(); sessions.reload(); }} disabled={catalog.loading}>
              <IconRefresh size={14} />
              <span>{tr("刷新", "Refresh")}</span>
            </button>
          </>
        }
      />
      {(gateBlocked || operationRunning) && (
        <p className="note" role="status">
          {gateBlocked
            ? tr(
                `部署闸门：${gateState} · 活动 Run ${gateActiveRuns}`,
                `Deployment gate: ${gateState} · Active runs: ${gateActiveRuns}`
              )
            : tr(
                "正在变更游戏包，所有 Session 暂停推进。",
                "Updating adapter package; all sessions are paused."
              )}
        </p>
      )}
      {justInstalledGuide !== null && (
        <div className={styles.postInstallBanner} role="status">
          <div className={styles.updateInfo}>
            <span className={styles.updateTitle}>
              {tr(
                `${justInstalledGuide.title} v${justInstalledGuide.version} 已安装并设为新建默认`,
                `${justInstalledGuide.title} v${justInstalledGuide.version} installed as default for new sessions`
              )}
            </span>
            <span className={styles.updateSub}>
              {tr(
                "原有的旧版本 Session 保持不变，可继续按原版本运行。若想尝试新版，可在总览或 Session 页面点击版本号进入「备份与版本」克隆试跑或先备份再升级。",
                "Existing sessions stay pinned to their previous version. To try the new version, click a session's version pill to open Backups & Versions and clone or back up before upgrading."
              )}
            </span>
          </div>
          <div className="toolbar">
            <a className="button sm" href="#/sessions">
              {tr("查看 Session", "View Sessions")}
            </a>
            <button
              className="button sm text"
              type="button"
              onClick={() => setJustInstalledGuide(null)}
            >
              {tr("知道了", "Got it")}
            </button>
          </div>
        </div>
      )}
      {(updates.length > 0 || installingUpdate !== null) && (
        <section
          className={`panel ${styles.updateCard}`}
          aria-label={tr("上游版本与指定版本安装", "Upstream & Versioned Install")}
        >
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <h2>
                {availableUpdates.length > 0
                  ? tr("上游新版本", "Upstream Releases")
                  : tr("版本安装", "Versioned Install")}
              </h2>
            </div>
            <span className="muted" style={{ fontSize: "12px" }}>
              {tr("并存安装 · 保留现有版本", "Side-by-side install · keeps existing versions")}
            </span>
          </header>
          <ErrorNote error={updateAction.error} />
          {updates.map((update) => {
            const busyForThis =
              installingUpdate !== null &&
              installingUpdate.pluginId === update.pluginId &&
              installingUpdate.operation.status === "running";
            const displayTitle =
              entries.find((e) => e.packageId === update.packageId)?.gameId ??
              update.pluginId;
            const customVersion = customVersionByPlugin[update.pluginId] ?? "";
            return (
              <div key={update.pluginId} className={styles.updateRow}>
                <div className={styles.updateInfo}>
                  <div className={styles.updateTitle}>
                    <span>{displayTitle}</span>
                    {update.hasUpdate && update.latestVersion !== undefined && (
                      <Badge tone="neutral">v{update.latestVersion}</Badge>
                    )}
                    {update.isIgnored && (
                      <Badge tone="neutral">{tr("已忽略提示", "Muted")}</Badge>
                    )}
                  </div>
                  <div className={styles.updateSub}>
                    {tr(
                      `本地已装：${update.installedVersions.length > 0 ? update.installedVersions.map((v) => `v${v}`).join("、") : "未安装"} · ${update.npmPackage}`,
                      `Installed: ${update.installedVersions.length > 0 ? update.installedVersions.map((v) => `v${v}`).join(", ") : "none"} · ${update.npmPackage}`
                    )}
                  </div>
                </div>
                <div className="toolbar">
                  {update.hasUpdate && update.latestVersion !== undefined && (
                    <button
                      className="button primary sm"
                      type="button"
                      disabled={busyForThis || updateAction.busy}
                      onClick={() => void handleInstallUpstreamUpdate(update)}
                    >
                      {busyForThis
                        ? tr("正在安装…", "Installing…")
                        : tr(
                            `安装 v${update.latestVersion}（保留旧版）`,
                            `Install v${update.latestVersion} (keep old)`
                          )}
                    </button>
                  )}
                  <input
                    type="text"
                    className={styles.versionInput}
                    aria-label={tr("指定版本号", "Specific version")}
                    placeholder={tr("版本号，如 0.1.0", "Version, e.g. 0.1.0")}
                    value={customVersion}
                    onChange={(event) => {
                      const val = event.currentTarget.value;
                      setCustomVersionByPlugin((prev) => ({
                        ...prev,
                        [update.pluginId]: val,
                      }));
                    }}
                  />
                  <button
                    className="button sm"
                    type="button"
                    disabled={
                      busyForThis ||
                      updateAction.busy ||
                      customVersion.trim().length === 0
                    }
                    onClick={() =>
                      void handleInstallUpstreamUpdate(update, customVersion)
                    }
                  >
                    {tr("安装指定版本", "Install Version")}
                  </button>
                  {update.hasUpdate && update.latestVersion !== undefined && (
                    update.isIgnored ? (
                      <button
                        className="button sm text"
                        type="button"
                        disabled={updateAction.busy}
                        onClick={() => void handleIgnoreUpdate(update, null)}
                      >
                        {tr("取消忽略", "Unmute")}
                      </button>
                    ) : (
                      <button
                        className="button sm text"
                        type="button"
                        disabled={updateAction.busy}
                        onClick={() =>
                          void handleIgnoreUpdate(update, update.latestVersion ?? null)
                        }
                      >
                        {tr("忽略此版本", "Mute this version")}
                      </button>
                    )
                  )}
                </div>
              </div>
            );
          })}
          {installingUpdate !== null && (
            <div className="stack-sm">
              <progress
                className={styles.progress}
                value={installingUpdate.operation.progress}
                max={100}
                aria-label={tr("新版本安装进度", "New version install progress")}
              />
              <span className="muted" role="status">
                {installingUpdate.operation.status === "running"
                  ? tr(
                      `正在安装 ${installingUpdate.title} v${installingUpdate.targetVersion}（${installingUpdate.operation.progress}%）…`,
                      `Installing ${installingUpdate.title} v${installingUpdate.targetVersion} (${installingUpdate.operation.progress}%)…`
                    )
                  : installingUpdate.operation.status === "failed"
                    ? tr(
                        `安装失败：${installingUpdate.operation.error ?? "未知错误"}`,
                        `Install failed: ${installingUpdate.operation.error ?? "Unknown error"}`
                      )
                    : tr(
                        `${installingUpdate.title} v${installingUpdate.targetVersion} 安装完成。`,
                        `${installingUpdate.title} v${installingUpdate.targetVersion} installed.`
                      )}
              </span>
            </div>
          )}
        </section>
      )}
      {catalog.error !== undefined && <ErrorNote error={catalog.error} />}
      <div className={styles.split}>
        <section className={`panel ${styles.section}`} aria-label={tr("游戏包目录", "Adapter Package Catalog")}>
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconPuzzle size={15} className={styles.panelIcon} />
              <h2>{tr("游戏包目录", "Adapter Package Catalog")}</h2>
            </div>
            <Badge>{tr(`${entries.length} 个`, `${entries.length}`)}</Badge>
          </header>
          {entries.length > 3 && (
            <input
              type="search"
              aria-label={tr("筛选游戏包", "Filter adapter packages")}
              placeholder={tr("搜索游戏 / 包 ID / 版本 / 状态…", "Search game / package ID / version / state…")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          )}
          {catalog.loading && catalog.data === undefined ? (
            <Loading label={tr("正在读取目录…", "Loading catalog…")} />
          ) : entries.length === 0 ? (
            <EmptyState
              icon={<IconPuzzle size={18} />}
              title={tr("目录中暂无游戏包", "No adapter packages in catalog")}
              description={tr("当前部署未提供可用的游戏包目录。", "No adapter package catalog is available in this deployment.")}
            />
          ) : filteredEntries.length === 0 ? (
            <EmptyState
              icon={<IconPuzzle size={18} />}
              title={tr("没有匹配的游戏包", "No matching adapter packages")}
              description={tr("没有匹配当前搜索的游戏包。", "No adapter packages match the current search.")}
              action={
                <button className="button sm" type="button" onClick={() => setQuery("")}>
                  {tr("清除筛选", "Clear filter")}
                </button>
              }
            />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th scope="col">{tr("游戏包", "Adapter Package")}</th><th scope="col">{tr("版本", "Version")}</th><th scope="col">{tr("状态", "State")}</th></tr></thead>
                <tbody>
                  {filteredEntries.map((item) => {
                    const presentation = adapterState(item.state);
                    const rowKey = item.slotKey ?? `${item.packageId}@${item.packageVersion}`;
                    const multi = (versionCountsByPackage.get(item.packageId) ?? 0) > 1;
                    const rowHref = multi
                      ? `#/adapters/${encodeURIComponent(item.packageId)}?version=${encodeURIComponent(item.packageVersion)}`
                      : `#/adapters/${encodeURIComponent(item.packageId)}`;
                    const isSelected =
                      selectedEntry?.packageId === item.packageId &&
                      selectedEntry?.packageVersion === item.packageVersion;
                    return (
                      <tr key={rowKey} className={isSelected ? styles.selectedRow : undefined}>
                        <th scope="row">
                          <a className={styles.rowLink} href={rowHref} aria-current={isSelected ? "page" : undefined}>
                            {item.gameId}
                          </a>
                          <span className={`mono muted ${styles.secondary}`}>{item.packageId} · {item.adapterId}</span>
                        </th>
                        <td>
                          <div className={styles.versionCell}>
                            <span className="mono">{item.packageVersion}</span>
                            {multi && item.isDefault === true && (
                              <Badge tone="neutral">{tr("默认", "Default")}</Badge>
                            )}
                          </div>
                          {(item.boundSessionCount ?? 0) > 0 && (
                            <span className={`muted ${styles.secondary}`}>
                              {tr(`${item.boundSessionCount} 个 Session`, `${item.boundSessionCount} session(s)`)}
                            </span>
                          )}
                          {item.upgradeAvailable && (
                            <div className={styles.secondary}>
                              <Badge tone="warning">
                                {item.state === "enabled"
                                  ? tr("有更新（请先停用再升级）", "Update available (disable to upgrade)")
                                  : tr("有更新（可升级）", "Update available")}
                              </Badge>
                            </div>
                          )}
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
                title={tr("找不到该游戏包", "Adapter package not found")}
                description={tr("请从目录选择一个已链接的包。", "Select a linked package from the catalog.")}
                action={<a className="button sm" href="#/adapters">{tr("返回目录", "Back to catalog")}</a>}
              />
            ) : (
              <EmptyState
                icon={<IconPuzzle size={18} />}
                title={tr("选择或安装游戏适配器", "Select or install a game adapter")}
                description={tr(
                  "安装并启用游戏包后，可在此查看知识资产、契约、基础技能与预检结果。",
                  "Install and enable an adapter package to inspect knowledge assets, contracts, base skills, and pre-check results."
                )}
              />
            )}
          </section>
        ) : (
          <section className={`panel ${styles.section}`} aria-label={tr(`${selectedEntry.gameId} 包详情`, `${selectedEntry.gameId} package details`)}>
            <header className={styles.panelHeader}>
              <div>
                <h2>{selectedEntry.gameId}</h2>
                <span className="mono muted">{selectedEntry.packageId} / {selectedEntry.packageVersion}</span>
              </div>
              <div className="toolbar">
                {hasMultipleVersions && selectedEntry.isDefault === true && (
                  <Badge tone="neutral">{tr("新建默认版本", "Default for new sessions")}</Badge>
                )}
                {state !== undefined && <Badge dot tone={state.tone}>{state.label}</Badge>}
                {operationRunning && <Badge tone="info">{lifecycleOperationLabel(active?.kind)}</Badge>}
              </div>
            </header>
            {detail.error !== undefined && <ErrorNote error={detail.error} />}
            {detailView === null && detail.loading ? (
              <Loading label={tr("正在读取包详情…", "Loading package details…")} />
            ) : detailView === null ? null : (
              <>
                <dl className={styles.facts}>
                  <div><dt>{tr("适配器", "Adapter")}</dt><dd className="mono">{selectedEntry.adapterId}</dd></div>
                  <div><dt>{tr("运行时版本", "Runtime Version")}</dt><dd className="mono">{selectedEntry.runtimeVersion}</dd></div>
                  <div><dt>{tr("游戏 ID", "Game ID")}</dt><dd className="mono">{selectedEntry.gameId}</dd></div>
                  <div><dt>{tr("模块", "Module")}</dt><dd className="mono">{selectedEntry.moduleId}</dd></div>
                  {selectedEntry.boundSessionCount !== undefined && (
                    <div><dt>{tr("绑定 Session 数", "Bound Sessions")}</dt><dd>{selectedEntry.boundSessionCount}</dd></div>
                  )}
                  {selectedEntry.backupRefCount !== undefined && (
                    <div><dt>{tr("关联备份数", "Referenced Backups")}</dt><dd>{selectedEntry.backupRefCount}</dd></div>
                  )}
                  <div className={styles.full}><dt>{tr("模块摘要", "Module Digest")}</dt><dd className="mono">{selectedEntry.moduleDigest}</dd></div>
                  <div className={styles.full}><dt>{tr("Manifest 摘要", "Manifest Digest")}</dt><dd className="mono">{selectedEntry.manifestDigest}</dd></div>
                  <div><dt>{tr("知识域", "Knowledge Domains")}</dt><dd>{detailView.record?.knowledgeDomains.join(" · ") || "—"}</dd></div>
                  <div><dt>{tr("受影响的派生 skill", "Affected Derived Skills")}</dt><dd>{detailView.affectedDerivedSkills === null ? tr("未知（Registry 读取失败）", "Unknown (failed to read registry)") : detailView.affectedDerivedSkills}</dd></div>
                </dl>
                <PlanFacts detail={detailView} />
                {persistedSteps.length > 0 && (
                  <div className="stack">
                    <progress
                      className={styles.progress}
                      value={persistedSteps.filter((step) => step.status !== "failed").length}
                      max={persistedSteps.length}
                      aria-label={tr("生命周期步骤进度", "Lifecycle step progress")}
                    />
                    <span className="muted">
                      {tr(
                        `${persistedSteps.filter((step) => step.status !== "failed").length}/${persistedSteps.length} 步已记录`,
                        `${persistedSteps.filter((step) => step.status !== "failed").length}/${persistedSteps.length} steps recorded`
                      )}
                    </span>
                  </div>
                )}
                <details className={styles.details}>
                  <summary>{tr("生命周期步骤与历史", "Lifecycle Steps & History")}</summary>
                  <ol className={styles.recordList}>
                    {persistedSteps.map((step, index) => (
                      <li key={`${step.step}-${index}`}>
                        <span className="mono">{step.step}</span>
                        <Badge tone={step.status === "done" ? "positive" : step.status === "failed" ? "critical" : "neutral"}>{step.status}</Badge>
                        {step.error !== undefined && <span className="muted">{step.error}</span>}
                      </li>
                    ))}
                    {persistedSteps.length === 0 && <li className="muted">{tr("尚无步骤记录。", "No steps recorded yet.")}</li>}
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
                  <summary>{tr("基础 skill 注册", "Base Skill Registrations")}</summary>
                  {detailView.registrations.length === 0 ? (
                    <p className="muted">{tr("该包尚无注册记录。", "No registrations for this package yet.")}</p>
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
              {tr("部署闸门：", "Deployment gate: ")}{gateState ?? tr("未知", "Unknown")}
              {gateActiveRuns > 0 ? tr(` · 活动 Run ${gateActiveRuns}`, ` · Active runs: ${gateActiveRuns}`) : ""}
            </p>
            {selectedEntry.state === "enabled" && selectedEntry.upgradeAvailable && (
              <p className="note" role="status">
                {tr(
                  "目录中的适配器文件或清单摘要已更新。请先停用该包，再执行升级与重新启用（无需卸载或重置已停止的 Session）。",
                  "The catalog files or manifest digest changed. Disable this package first, then run Upgrade and re-Enable (no need to uninstall or reset stopped sessions)."
                )}
              </p>
            )}
            <div className="toolbar">
              <button className="button" type="button" onClick={() => void runPlan()} disabled={planning.busy}>
                {tr("预检", "Pre-check")}
              </button>
              {selectedEntry.state === "available" && (
                <button className="button primary" type="button" onClick={() => void runPlan()} disabled={planning.busy}>
                  {tr("安装…", "Install…")}
                </button>
              )}
              {selectedEntry.state === "installed" && (
                <>
                  {selectedEntry.upgradeAvailable ? (
                    <>
                      <button
                        className="button primary"
                        type="button"
                        disabled={lifecycle.busy}
                        onClick={() => setDialog("upgrade")}
                      >
                        {tr("升级…", "Upgrade…")}
                      </button>
                      <button
                        className="button"
                        type="button"
                        disabled
                        title={tr(
                          "目录内容已变更，请先执行升级再启用",
                          "Catalog content changed; upgrade before enabling"
                        )}
                      >
                        {tr("启用…", "Enable…")}
                      </button>
                    </>
                  ) : (
                    <button className="button primary" type="button" onClick={() => setDialog("enable")}>{tr("启用…", "Enable…")}</button>
                  )}
                  <button className="button danger" type="button" disabled={detailView === null} onClick={() => setDialog("uninstall")}>{tr("卸载…", "Uninstall…")}</button>
                </>
              )}
              {selectedEntry.state === "enabled" && (
                <>
                  {hasMultipleVersions && selectedEntry.isDefault !== true && (
                    <button
                      className="button primary"
                      type="button"
                      disabled={defaultAction.busy}
                      onClick={() => void handleSetDefaultVersion()}
                    >
                      {tr("设为新建默认", "Set as Default")}
                    </button>
                  )}
                  <button className="button" type="button" onClick={() => setDialog("disable")}>{tr("停用…", "Disable…")}</button>
                </>
              )}
              {(selectedEntry.state === "install_failed" || selectedEntry.state === "uninstall_failed") && (
                <button className="button primary" type="button" onClick={() => setDialog("retry")} disabled={lifecycle.busy}>
                  {selectedEntry.state === "install_failed" ? tr("重试安装…", "Retry Install…") : tr("重试卸载…", "Retry Uninstall…")}
                </button>
              )}
              {active !== null && <span className="muted mono">{active.kind} · {active.operationId}</span>}
            </div>
            {operationRunning && (
              <div className="stack">
                <progress className={styles.progress} aria-label={tr("生命周期操作进行中", "Lifecycle operation in progress")} />
                <span className="muted" role="status">
                  {tr(
                    `正在执行 ${lifecycleOperationLabel(active?.kind)}；步骤记录将在操作结束后更新。`,
                    `Executing ${lifecycleOperationLabel(active?.kind)}; step records will update after completion.`
                  )}
                </span>
              </div>
            )}
            {activeEvent !== undefined && <LifecycleResult event={activeEvent} />}
            <ErrorNote error={lifecycle.error} />
            <ErrorNote error={planning.error} />
            <ErrorNote error={defaultAction.error} />
          </section>
        )}
      </div>

      {dialog === "plan" && selectedEntry !== undefined && (
        <Modal
          title={tr(`${selectedEntry.gameId} 安装预检`, `${selectedEntry.gameId} Install Pre-check`)}
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={
            <button className="button primary" type="button" disabled={plan === undefined || !plan.ok || selectedEntry.state !== "available" || lifecycle.busy} onClick={() => void startLifecycle("install")}>
              {tr("开始安装", "Start Install")}
            </button>
          }
        >
          {plan === undefined ? <p className="muted">{tr("正在计算安装计划…", "Computing install plan…")}</p> : plan.ok ? (
            <>
              <p className="muted">
                {tr(
                  `预计导入 ${plan.plan.knowledge.length} 篇知识，注册 ${plan.plan.baseSkills.length} 个基础 skill；完整性校验 ${plan.plan.integrity.verified}/${plan.plan.integrity.files}。`,
                  `Will import ${plan.plan.knowledge.length} knowledge doc(s) and register ${plan.plan.baseSkills.length} base skill(s); integrity check ${plan.plan.integrity.verified}/${plan.plan.integrity.files}.`
                )}
              </p>
              <dl className={styles.facts}>
                <div><dt>{tr("运行时可信", "Runtime Trusted")}</dt><dd>{plan.plan.allowlist.runtimeTrusted ? tr("是（catalog）", "Yes (catalog)") : tr("否", "No")}</dd></div>
                <div><dt>{tr("允许列表已批准", "Allowlist Approved")}</dt><dd>{plan.plan.allowlist.approved ? tr("是", "Yes") : tr("否", "No")}</dd></div>
              </dl>
              <p className="note">{tr("预检不写入任何存储；安装期间部署闸门会排空活动 Run。", "Pre-check does not write to storage; the deployment gate will drain active runs during installation.")}</p>
            </>
          ) : (
            <p className="note" role="alert">
              {tr(
                `预检失败：${plan.code} · 步骤 ${plan.step} · ${plan.reason}`,
                `Pre-check failed: ${plan.code} · step ${plan.step} · ${plan.reason}`
              )}
            </p>
          )}
        </Modal>
      )}
      {dialog === "enable" && selectedEntry !== undefined && (
        <Modal
          title={tr(`启用 ${selectedEntry.gameId}？`, `Enable ${selectedEntry.gameId}?`)}
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={<button className="button primary" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("enable")}>{tr("确认启用", "Confirm Enable")}</button>}
        >
          <p className="muted">{tr("启用会写入允许列表。已启用包对新建 Session 可用；运行中的 Session 保留当前 discovery。", "Enabling adds this package to the allowlist. Enabled packages are available to new sessions; running sessions keep their current discovery.")}</p>
          <dl className={styles.facts}>
            {enableConfirmation(selectedEntry).map((row) => (
              <div key={row.label}><dt>{row.label}</dt><dd className="mono">{row.value}</dd></div>
            ))}
          </dl>
        </Modal>
      )}
      {dialog === "disable" && selectedEntry !== undefined && (
        <Modal
          title={tr(`停用 ${selectedEntry.gameId}？`, `Disable ${selectedEntry.gameId}?`)}
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={<button className="button danger" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("disable")}>{tr("确认停用", "Confirm Disable")}</button>}
        >
          {inUse.length > 0 ? (
            <p>{tr("以下 Session 正在使用该包：", "The following sessions are using this package: ")}{inUse.map((key) => (
              <a key={key} className={styles.rowLink} href={`#/sessions/${encodeURIComponent(key)}`}>{key}</a>
            ))}{tr("。服务端可能以 ", ". The server may reject disabling with ")}<code>sessions_active</code>{tr(" 拒绝停用。", ".")}</p>
          ) : (
            <p>{tr("当前没有引用该包的未关闭 Session。", "No active sessions currently reference this package.")}</p>
          )}
          <p className="muted">{tr("停用只影响新建 Session；知识、注册与运行中的 Session 不受影响。", "Disabling only affects new sessions; knowledge, registrations, and running sessions are unaffected.")}</p>
        </Modal>
      )}
      {dialog === "uninstall" && selectedEntry !== undefined && summary !== null && (
        <Modal
          title={tr(`卸载 ${selectedEntry.gameId} ${selectedEntry.packageVersion}？`, `Uninstall ${selectedEntry.gameId} ${selectedEntry.packageVersion}?`)}
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={<button className="button danger" type="button" disabled={lifecycle.busy} onClick={() => void startLifecycle("uninstall")}>{tr("确认卸载", "Confirm Uninstall")}</button>}
        >
          <p>{tr("数据保留，不物理删除。", "Data is retained and not physically deleted.")}</p>
          <ul className={styles.recordList}>
            {summary.retained.map((line) => <li key={line}>{line}</li>)}
            <li>{tr("受影响的派生 skill：", "Affected derived skills: ")}{summary.affectedDerivedSkills === null ? tr("未知", "Unknown") : summary.affectedDerivedSkills}{tr(" 个", "")}</li>
            <li>{tr("知识域：", "Knowledge domains: ")}{summary.knowledgeDomains.join(" · ") || "—"}</li>
          </ul>
          {inUse.length > 0 && (
            <p>{tr("以下 Session 仍引用该包：", "The following sessions still reference this package: ")}{inUse.map((key) => (
              <a key={key} className={styles.rowLink} href={`#/sessions/${encodeURIComponent(key)}`}>{key}</a>
            ))}{tr("。服务端会以 ", ". The server will reject uninstalling with ")}<code>sessions_active</code>{tr(" 拒绝卸载。", ".")}</p>
          )}
          {(selectedEntry.backupRefCount ?? 0) > 0 && (
            <p className="note" role="alert">
              {tr(
                `注意：仍有 ${selectedEntry.backupRefCount} 份历史 Session 备份引用 v${selectedEntry.packageVersion}。卸载后这些备份文件不会被删除，但如需回滚到那些备份，必须先重新安装此版本。`,
                `Note: ${selectedEntry.backupRefCount} historical Session backup(s) still reference v${selectedEntry.packageVersion}. Backup files are kept, but rolling back to them will require reinstalling this version.`
              )}
            </p>
          )}
          <p className="note">{tr("卸载要求包已停用，且没有未关闭的 Session 引用它。派生 skill 仍保留，但其依赖可能不可用。", "Uninstalling requires the package to be disabled with no active sessions referencing it. Derived skills are retained, but their dependencies may become unavailable.")}</p>
        </Modal>
      )}
      {dialog === "upgrade" && selectedEntry !== undefined && (
        <Modal
          title={tr(
            `升级 ${selectedEntry.gameId} ${selectedEntry.packageVersion}？`,
            `Upgrade ${selectedEntry.gameId} ${selectedEntry.packageVersion}?`
          )}
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={
            <button
              className="button primary"
              type="button"
              disabled={lifecycle.busy}
              onClick={() => void startLifecycle("upgrade")}
            >
              {tr("确认升级", "Confirm Upgrade")}
            </button>
          }
        >
          <p className="muted">
            {tr(
              "升级将重新导入知识文档、注册并验证更新后的基础 skill，并停用不再被引用的旧版 skill 发布。升级完成后包保持“已安装”状态，需重新确认启用才会写入允许列表。",
              "Upgrading re-imports knowledge docs, registers and validates updated base skills, and disables superseded releases not referenced by other versions. The package remains Installed afterwards and requires explicit Enable to approve the new digests."
            )}
          </p>
          {inUse.length > 0 ? (
            <p>
              {tr("以下运行中的 Session 正在使用该包：", "The following active sessions are using this package: ")}
              {inUse.map((key) => (
                <a key={key} className={styles.rowLink} href={`#/sessions/${encodeURIComponent(key)}`}>{key}</a>
              ))}
              {tr("。服务端会以 ", ". The server will reject upgrading with ")}
              <code>sessions_active</code>
              {tr(" 拒绝升级。", ".")}
            </p>
          ) : (
            <p>
              {tr(
                "当前没有运行中的 Session 引用该包（已停止的 Session 不会阻止就地升级）。",
                "No active sessions reference this package (stopped sessions do not block in-place upgrade)."
              )}
            </p>
          )}
          <dl className={styles.facts}>
            {enableConfirmation(selectedEntry).map((row) => (
              <div key={row.label}><dt>{row.label}</dt><dd className="mono">{row.value}</dd></div>
            ))}
          </dl>
        </Modal>
      )}
      {dialog === "retry" && selectedEntry !== undefined && (
        <Modal
          title={
            selectedEntry.state === "install_failed"
              ? tr(`确认重试安装 ${selectedEntry.gameId}？`, `Retry installing ${selectedEntry.gameId}?`)
              : tr(`确认重试卸载 ${selectedEntry.gameId}？`, `Retry uninstalling ${selectedEntry.gameId}?`)
          }
          closeLabel={tr("关闭", "Close")}
          onClose={() => setDialog(null)}
          footer={
            <button
              className="button primary"
              type="button"
              disabled={lifecycle.busy}
              onClick={() => void startLifecycle("retry")}
            >
              {selectedEntry.state === "install_failed"
                ? tr("确认重试安装", "Confirm Retry Install")
                : tr("确认重试卸载", "Confirm Retry Uninstall")}
            </button>
          }
        >
          <p>
            {tr("将重新执行 ", "This will re-run the ")}<code>{selectedEntry.packageId}</code>
            {selectedEntry.state === "install_failed"
              ? tr(" 的安装流水线。", " install pipeline.")
              : tr(" 的卸载流水线。", " uninstall pipeline.")}
          </p>
          <p className="note">{tr("操作期间部署闸门会排空活动 Run，请确认当前无需要保持连续执行的会话。", "The deployment gate will drain active runs during this operation. Make sure no sessions require uninterrupted execution.")}</p>
        </Modal>
      )}
    </div>
  );
}

function PlanFacts({ detail }: { detail: PackageDetailView }) {
  useLocale();
  if (detail.plan.ok) {
    const plan = detail.plan.plan;
    return (
      <dl className={styles.facts}>
        <div><dt>{tr("知识资产", "Knowledge Assets")}</dt><dd>{tr(`${plan.knowledge.length} 篇`, `${plan.knowledge.length}`)}</dd></div>
        <div><dt>{tr("契约", "Contracts")}</dt><dd>{tr(`${plan.contracts.length} 份`, `${plan.contracts.length}`)}</dd></div>
        <div><dt>{tr("基础 skill", "Base Skills")}</dt><dd>{tr(`${plan.baseSkills.length} 个`, `${plan.baseSkills.length}`)}</dd></div>
        <div><dt>{tr("完整性", "Integrity")}</dt><dd>{tr(`${plan.integrity.verified}/${plan.integrity.files} 通过`, `${plan.integrity.verified}/${plan.integrity.files} verified`)}</dd></div>
        <div><dt>{tr("观测 / 事件契约", "Observation / Event Contracts")}</dt><dd>{plan.observationContracts.length} / {plan.eventContracts.length}</dd></div>
        <div><dt>{tr("知识域", "Knowledge Domains")}</dt><dd>{plan.knowledgeDomains.map((domain) => domain.domainId).join(" · ") || "—"}</dd></div>
        <div className={styles.full}><dt>{tr("来源", "Provenance")}</dt><dd className="muted">{plan.manifest.provenance?.publisher ?? "—"} · {plan.manifest.provenance?.source ?? "—"} · {plan.manifest.provenance?.builtAt ?? "—"}</dd></div>
      </dl>
    );
  }
  return (
    <p className="note" role="status">
      {tr(
        `预检未通过：${detail.plan.code} · ${detail.plan.step} · ${detail.plan.reason}`,
        `Pre-check failed: ${detail.plan.code} · ${detail.plan.step} · ${detail.plan.reason}`
      )}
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
        <section className={`panel ${styles.section}`} aria-label={tr("Provider 列表", "Provider List")}>
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconCpu size={15} className={styles.panelIcon} />
              <h2>Provider</h2>
            </div>
            <Badge>{tr(`${list.length} 个`, `${list.length}`)}</Badge>
          </header>
          {providers.loading && providers.data === undefined ? (
            <Loading label={tr("正在读取 Provider…", "Loading providers…")} />
          ) : list.length === 0 ? (
            <EmptyState
              icon={<IconCpu size={18} />}
              title={tr("尚未配置 Provider", "No providers configured")}
              description={tr(
                "添加一个大模型接口后，Agent 档案即可绑定并进行连通性测试。",
                "Add a model provider so agent profiles can bind to it and run connectivity checks."
              )}
              action={
                <button
                  className="button primary sm"
                  type="button"
                  onClick={() => { setCreating(true); setSelectedId(undefined); }}
                >
                  <IconPlus size={14} />
                  <span>{tr("添加 Provider", "Add Provider")}</span>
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
                  <Badge>{provider.apiKeyMask ?? (provider.hasApiKey ? tr("已配置密钥", "Key configured") : tr("无密钥", "No key"))}</Badge>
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
              title={tr("选择或添加模型 Provider", "Select or add a Model Provider")}
              description={tr(
                "在左侧选择已有 Provider 查看接口配置并测试连通性，或点击右上角添加新的模型接口。",
                "Select an existing provider on the left to inspect its configuration and test connectivity, or add a new model provider."
              )}
              action={
                <button
                  className="button sm"
                  type="button"
                  onClick={() => { setCreating(true); setSelectedId(undefined); }}
                >
                  <IconPlus size={14} />
                  <span>{tr("添加 Provider", "Add Provider")}</span>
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
      throw new Error(
        tr(
          "额外请求头每行必须使用 Name: value 格式。",
          "Each extra header line must use the Name: value format."
        )
      );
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
  useLocale();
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
      setNotice(tr("已保存。", "Saved."));
      toast.push(tr(`Provider ${saved.providerId} 已保存`, `Provider ${saved.providerId} saved`), "positive");
      onSaved(saved);
    }
  };

  const runCheck = async () => {
    if (provider === undefined || model.trim().length === 0) {
      setNotice(tr("请填写用于检查的模型 ID。", "Enter a model ID to check."));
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
      toast.push(tr(`已删除 Provider ${provider.providerId}`, `Deleted provider ${provider.providerId}`), "info");
      onDeleted();
    }
  };

  return (
    <form className={`panel ${styles.section}`} autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <header className={styles.panelHeader}>
        <h2>{creating ? tr("添加 Provider", "Add Provider") : provider.providerId}</h2>
        {!creating && <Badge>revision {provider.revision}</Badge>}
      </header>
      <div className="form-grid">
        <label className="field">Provider ID
          <input required name="providerId" placeholder="provider-name" value={providerId} disabled={!creating} onChange={(event) => setProviderId(event.currentTarget.value)} />
        </label>
        <label className="field">{tr("接口类型", "API Type")}
          <select name="kind" value={kind} onChange={(event) => setKind(event.currentTarget.value === "deepseek" ? "deepseek" : "openai-compatible")}>
            <option value="openai-compatible">{tr("OpenAI 兼容", "OpenAI-Compatible")}</option>
            <option value="deepseek">DeepSeek</option>
          </select>
        </label>
        <label className="field">Base URL
          <input required name="baseUrl" type="url" placeholder="https://example.com/v1" value={baseUrl} onChange={(event) => setBaseUrl(event.currentTarget.value)} />
        </label>
        <label className="field">{tr("reasoning effort（可选）", "Reasoning Effort (optional)")}
          <select name="reasoningEffort" value={reasoningEffort} onChange={(event) => setReasoningEffort(event.currentTarget.value as typeof reasoningEffort)}>
            <option value="">{tr("未设置", "Unset")}</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="max">max</option>
          </select>
        </label>
        <label className="field">API Key
          <input name="apiKey" type="password" autoComplete="new-password" value={apiKey} onChange={(event) => setApiKey(event.currentTarget.value)} placeholder={provider?.apiKeyMask ?? tr("输入凭据", "Enter credential")} />
          <small className="muted">{tr("留空表示沿用现有密钥。密钥不会回读。", "Leave blank to keep the existing key. Keys are never read back.")}</small>
        </label>
        <label className={`field ${styles.full}`}>{tr("额外请求头（可选）", "Extra Headers (optional)")}
          <textarea name="headers" rows={2} value={headers} onChange={(event) => setHeaders(event.currentTarget.value)} placeholder="Header-Name: value" />
        </label>
      </div>
      <div className="toolbar">
        <button className="button primary" type="submit" disabled={save.busy}>{save.busy ? tr("保存中…", "Saving…") : tr("保存", "Save")}</button>
        {!creating && (
          <button className="button danger" type="button" onClick={() => setConfirmDelete(true)}>
            <IconTrash size={13} />
            <span>{tr("删除", "Delete")}</span>
          </button>
        )}
      </div>
      <ErrorNote error={save.error} />
      {isApiError(save.error) && save.error.code === "revision_conflict" && (
        <button className="button" type="button" onClick={onReload}>{tr("重新加载 Provider", "Reload Provider")}</button>
      )}
      <ErrorNote error={remove.error} />
      {notice !== null && <p className="note" role="status">{notice}</p>}
      {!creating && (
        <div className="panel stack" aria-label={tr("连接检查", "Connectivity Check")}>
          <div className="form-grid">
            <label className="field">{tr("检查模型 ID", "Model ID to Check")}
              <input name="checkModel" value={model} onChange={(event) => setModel(event.currentTarget.value)} placeholder="fast-model" />
            </label>
            <div className="toolbar" style={{ alignSelf: "end" }}>
              <button className="button" type="button" disabled={checking.busy} onClick={() => void runCheck()}>{tr("检查连接", "Check Connection")}</button>
            </div>
          </div>
          <ErrorNote error={checking.error} />
          {check !== undefined && (
            check.ok ? (
              <p className="note" role="status">
                {tr("通过", "Passed")} · {check.latencyMs} ms · {tr("结束原因", "Finish reason")} <code>{check.finishReason}</code> ·
                {" "}{JSON.stringify(check.usage ?? tr("未返回 usage", "no usage returned"))}
              </p>
            ) : (
              <p className="note" role="alert">
                {tr("检查失败", "Check failed")} · {check.code}{tr("：", ": ")}{check.message}{check.retryable === true ? tr("（可重试）", " (retryable)") : ""}
              </p>
            )
          )}
        </div>
      )}
      {!creating && confirmDelete && (
        <Modal
          title={tr(`删除 ${provider.providerId}？`, `Delete ${provider.providerId}?`)}
          size="sm"
          closeLabel={tr("关闭", "Close")}
          onClose={() => setConfirmDelete(false)}
          footer={<button className="button danger" type="button" disabled={remove.busy} onClick={() => void runDelete()}>{tr("确认删除", "Confirm Delete")}</button>}
        >
          <p>{tr("依赖该 Provider 的档案将无法再调用模型。服务端在 Provider 仍被引用时会拒绝删除。", "Profiles relying on this provider will no longer be able to call models. The server rejects deletion while the provider is still referenced.")}</p>
        </Modal>
      )}
    </form>
  );
}

export const MAX_THINKING_GUIDANCE_CHARS = 1_000;

export const DEFAULT_FAST_THINKING_GUIDANCE = [
  "Hidden reasoning ONLY (<=150 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, tool names, IDs, or coordinates into visible reply).",
  "Sentence 1: immediate threat, blocker, or active task (no inventory/state recap).",
  "Sentence 2: verify cost/scale fit (tool tier vs wear, or verified per-unit yield and capacity before sizing a facility) and key prerequisites.",
  "Sentence 3: pick the first viable action or batch (compare <=2; never simulate spatial geometry/pathing mentally; never self-debate with wait/actually/hmm/maybe).",
  "Sentence 4: exact tool call(s) to emit now (persist a lookup/failure fact to workspace/agenda only if a premise changed), or end turn while normal execution runs — EXCEPT if survival, critical vitals, or a worsening hazard is actively deteriorating, preempt immediately with replaceActive:true instead of waiting.",
  "STOP thinking after sentence 4 (<=150 words) and emit immediately.",
].join("\n");

export const DEFAULT_DELIBERATE_THINKING_GUIDANCE = [
  "Hidden reasoning ONLY (<=240 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, or pre-drafted reply/JSON into visible reply).",
  "Sentence 1: quantitative bottleneck — exact gap vs observed yield/rate, tool wear vs output, or cumulative wait/retry time (no recap).",
  "Sentence 2: mechanism check — whether verified knowledge or failures contradict tool tier, facility scale, wait loop, or premise (brief arithmetic allowed; never simulate spatial geometry/pathing or guess hidden rules).",
  "Sentence 3: one-way choice — compare <=2 distinct paths (fix tool/scale vs switch route) and commit immediately (NEVER self-debate with wait/actually/hmm/maybe).",
  "Sentence 4: exact tool call(s) — persist any new quantitative fact, constraint, or method shift via context__workspace or context__agenda alongside or before 1 bounded lookup/action.",
  "STOP thinking after sentence 4 (<=240 words) and call tools immediately.",
].join("\n");

export const DEFAULT_RETROSPECTIVE_THINKING_GUIDANCE = [
  "Hidden reasoning ONLY (<=320 words, max 4 short sentences, plain prose — NEVER echo headings, bullet templates, or pre-drafted replies into visible reply).",
  "Mutating actions are paused for macro review.",
  "Sentence 1: audit cross-stage rework, stalls, and quantitative expenditure against macro progress (no micro details).",
  "Sentence 2: choose at most 2 macro adjustments (continue, pivot, resize, or add a prerequisite; brief arithmetic allowed; never self-debate with wait/actually/hmm/maybe).",
  "Sentence 3: stale findings, constraints, or memories to retire.",
  "Sentence 4: exact workspace, agenda, or memory calls to emit now.",
  "STOP thinking after sentence 4 (<=320 words) and call tools immediately.",
].join("\n");

const MIND_DEFAULTS = {
  fast: { reasoning: false, modelCalls: 2, toolCalls: 8, durationMs: 30_000, outputTokens: 2_048 },
  deliberate: { reasoning: true, modelCalls: 6, toolCalls: 24, durationMs: 120_000, outputTokens: 4_000 },
} as const;

const MIND_LABELS = {
  fast: { zh: "快速心智", en: "Fast Mind" },
  deliberate: { zh: "深度心智", en: "Deliberate Mind" },
} as const;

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
        <section className={`panel ${styles.section}`} aria-label={tr("Agent 档案列表", "Agent Profiles List")}>
          <header className={styles.panelHeader}>
            <div className={styles.panelTitle}>
              <IconUserCog size={15} className={styles.panelIcon} />
              <h2>{tr("档案列表", "Profiles")}</h2>
            </div>
            <Badge>{tr(`${list.length} 个`, `${list.length}`)}</Badge>
          </header>
          {profiles.loading && profiles.data === undefined ? (
            <Loading label={tr("正在读取档案…", "Loading profiles…")} />
          ) : list.length === 0 ? (
            <EmptyState
              title={tr("尚未创建档案", "No profiles created")}
              description={tr(
                "创建一个 Agent 档案以配置人格、记忆作用域及快速/深度双心智模型。",
                "Create an agent profile to configure persona, memory isolation, and fast/deliberate mind models."
              )}
              action={<a className="button primary sm" href="#/profiles/new">{tr("新建档案", "New Profile")}</a>}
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
                        {tr("按会话隔离", "Per-session")}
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
              <h2>{tr("找不到该档案", "Profile not found")}</h2>
              <p className="muted">{tr("请从左侧列表选择已有档案，或新建一个档案。", "Select an existing profile from the list on the left, or create a new one.")}</p>
              <div>
                <a className="button" href="#/profiles">{tr("返回档案", "Back to Profiles")}</a>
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
                title={tr("选择或新建 Agent 档案", "Select or create an Agent Profile")}
                description={tr("点击左侧档案查看和编辑其人格与心智预算。", "Select a profile on the left to view and edit its persona and mind budgets.")}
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
  useLocale();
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
      setNotice(tr("请先在模型页配置一个 Provider。", "Configure a provider on the Models page first."));
      return;
    }
    if (
      fastThinkingGuidance.trim().length > MAX_THINKING_GUIDANCE_CHARS ||
      deepThinkingGuidance.trim().length > MAX_THINKING_GUIDANCE_CHARS
    ) {
      setNotice(
        tr(
          `思考引导词最多 ${MAX_THINKING_GUIDANCE_CHARS} 字符。`,
          `Thinking guidance must be at most ${MAX_THINKING_GUIDANCE_CHARS} characters.`
        )
      );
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
        ...(profile?.models.retrospectiveTemplate === undefined
          ? {}
          : { retrospectiveTemplate: profile.models.retrospectiveTemplate }),
      },
      memoryScope: scope,
    };
    const saved = await save.run(() =>
      profile === undefined
        ? api.createProfile(draft)
        : api.updateProfile(profile.profileId, profile.revision, draft)
    );
    if (saved !== undefined) {
      setNotice(tr("已保存。修改人格在新建或重启 Session 后生效。", "Saved. Persona changes take effect in new or restarted sessions."));
      toast.push(tr(`档案 ${saved.displayName} 已保存`, `Profile ${saved.displayName} saved`), "positive");
      onSaved();
      if (creating) window.location.hash = `#/profiles/${encodeURIComponent(saved.profileId)}`;
    }
  };

  const runDelete = async () => {
    if (profile === undefined) return;
    const result = await remove.run(() => api.deleteProfile(profile.profileId, profile.revision));
    if (result !== undefined) {
      setConfirmDelete(false);
      toast.push(tr(`已删除档案 ${profile.displayName}`, `Deleted profile ${profile.displayName}`), "info");
      onDeleted();
    }
  };

  return (
    <form className="stack" autoComplete="off" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <section className={`panel ${styles.section}`}>
        <header className={styles.panelHeader}>
          <h2>{profile === undefined ? tr("新建档案", "New Profile") : profile.displayName}</h2>
          <div className="toolbar">
            {profile !== undefined && <Badge>revision {profile.revision}</Badge>}
            {profile !== undefined && <button className="button danger" type="button" onClick={() => setConfirmDelete(true)}>{tr("删除", "Delete")}</button>}
            <button className="button primary" type="submit" disabled={save.busy}>{save.busy ? tr("保存中…", "Saving…") : tr("保存", "Save")}</button>
          </div>
        </header>
        <div className="form-grid">
          <label className="field">{tr("档案 ID", "Profile ID")}
            <input required name="profileId" value={profileId} disabled={!creating} onChange={(event) => setProfileId(event.currentTarget.value)} placeholder="profile-id" />
          </label>
          <label className="field">{tr("显示名称", "Display Name")}
            <input required name="displayName" value={displayName} onChange={(event) => setDisplayName(event.currentTarget.value)} />
          </label>
          <label className="field">{tr("模型 Provider", "Model Provider")}
            <select name="profileProvider" value={providerId} onChange={(event) => setProviderId(event.currentTarget.value)}>
              {providers.length === 0 && <option value="">{tr("尚未配置", "Not configured")}</option>}
              {providers.map((provider) => <option key={provider.providerId} value={provider.providerId}>{provider.providerId}</option>)}
            </select>
          </label>
          <label className={`field ${styles.full}`}>{tr("人格", "Persona")}
            <textarea name="persona" rows={4} value={persona} onChange={(event) => setPersona(event.currentTarget.value)} />
            <small className="muted">{tr("人格描述 Agent 的身份和性格，不要写游戏路线、步骤或清单。游戏路线、步骤和资源取舍由 Agent 自行决定。", "Persona describes the agent's identity and traits—do not include gameplay routes, walkthroughs, or checklists. The agent decides its own goals, steps, and resource trade-offs.")}</small>
          </label>
        </div>
        <p className="muted">{tr("每个 Session 独立隔离记忆、派生技能、世界模型与蓝图；档案仅定义人格与模型配置。", "Each session isolates memory, derived skills, world models, and blueprints; profiles only define persona and model settings.")}</p>
        {providersError !== undefined && <ErrorNote error={providersError} />}
        {providers.length === 0 && <p className="note">{tr("尚未配置 Provider。", "No provider configured yet.")}<a className={styles.rowLink} href="#/models">{tr("前往模型页", "Go to Models")}</a></p>}
        <ErrorNote error={save.error} />
        {isApiError(save.error) && save.error.code === "revision_conflict" && (
          <div className="stack">
            <button className="button" type="button" onClick={onReload}>{tr("重新加载档案", "Reload Profile")}</button>
            <p className="muted">{tr("草稿保留在下方表单中；重新加载后对照服务端当前值，再次保存会使用最新 revision。", "Your draft is preserved below; reload to compare with the current server values, then save again with the latest revision.")}</p>
          </div>
        )}
        {comparison !== undefined && (
          <details className={styles.details} open>
            <summary>{tr(`服务端当前值（revision ${comparison.revision}）`, `Current server values (revision ${comparison.revision})`)}</summary>
            <dl className={styles.facts}>
              <div><dt>{tr("显示名称", "Display Name")}</dt><dd>{comparison.displayName}</dd></div>
              <div><dt>{tr("状态隔离", "State Isolation")}</dt><dd>{tr("按会话隔离", "Per-session")}</dd></div>
              <div><dt>{tr("快速心智模型", "Fast Mind Model")}</dt><dd className="mono">{comparison.models.fast}</dd></div>
              <div><dt>{tr("深度心智模型", "Deliberate Mind Model")}</dt><dd className="mono">{comparison.models.deliberate}</dd></div>
              <div className={styles.full}><dt>{tr("人格", "Persona")}</dt><dd>{comparison.persona || "—"}</dd></div>
              <div className={styles.full}><dt>{tr("快速心智思考引导词", "Fast Mind Thinking Guidance")}</dt><dd>{comparison.models.fastTemplate?.thinkingGuidance || "—"}</dd></div>
              <div className={styles.full}><dt>{tr("深度心智思考引导词", "Deliberate Mind Thinking Guidance")}</dt><dd>{comparison.models.deliberateTemplate?.thinkingGuidance || "—"}</dd></div>
            </dl>
          </details>
        )}
        {notice !== null && <p className="note" role="status">{notice}</p>}
      </section>
      <section className={styles.minds} aria-label={tr("心智配置", "Mind Configuration")}>
        {(["fast", "deliberate"] as const).map((mind) => {
          const label = tr(MIND_LABELS[mind].zh, MIND_LABELS[mind].en);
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
              <label className="field">{tr("模型 ID", "Model ID")}
                <input required name={`model-${mind}`} value={model} onChange={(event) => setModel(event.currentTarget.value)} placeholder="model-id" />
              </label>
              <label className={styles.checkbox}>
                <input type="checkbox" name={`${mind}-reasoning`} checked={reasoning} onChange={(event) => setReasoning(event.currentTarget.checked)} />
                {tr("启用 reasoning", "Enable reasoning")}
              </label>
              <label className="field">{tr("思考引导词（thinkingGuidance，可选）", "Thinking Guidance (thinkingGuidance, optional)")}
                <textarea
                  name={`${mind}-thinkingGuidance`}
                  rows={3}
                  maxLength={MAX_THINKING_GUIDANCE_CHARS}
                  value={thinkingGuidance}
                  onChange={(event) => setThinkingGuidance(event.currentTarget.value)}
                  placeholder={tr("留空则不额外约束思考篇幅", "Leave blank to apply no extra length guidance")}
                />
                <small className="muted">
                  <strong>{tr("默认优化（限制 LLM 过度思考）：", "Default optimization (limit overthinking): ")}</strong>
                  {tr(
                    `仅在启用 reasoning 且内容非空时追加至末尾动态上下文，不影响历史 KV 缓存前缀（最多 ${MAX_THINKING_GUIDANCE_CHARS} 字符）。`,
                    `Appended to trailing dynamic context only when reasoning is enabled and non-empty, preserving historical KV cache prefixes (max ${MAX_THINKING_GUIDANCE_CHARS} chars).`
                  )}
                </small>
              </label>
              <div className="form-grid">
                <label className="field">{tr("模型调用次数", "Max Model Calls")}<input required name={`${mind}-modelCalls`} type="number" min={1} step={1} value={values.modelCalls} onChange={(event) => setValues({ ...values, modelCalls: Number(event.currentTarget.value) })} /></label>
                <label className="field">{tr("工具调用次数", "Max Tool Calls")}<input required name={`${mind}-toolCalls`} type="number" min={0} step={1} value={values.toolCalls} onChange={(event) => setValues({ ...values, toolCalls: Number(event.currentTarget.value) })} /></label>
                <label className="field">{tr("时长（秒）", "Duration (s)")}<input required name={`${mind}-duration`} type="number" min={1} step={1} value={values.duration} onChange={(event) => setValues({ ...values, duration: Number(event.currentTarget.value) })} /></label>
                <label className="field">{tr("输出 token", "Max Output Tokens")}<input required name={`${mind}-output`} type="number" min={1} step={1} value={values.output} onChange={(event) => setValues({ ...values, output: Number(event.currentTarget.value) })} /></label>
              </div>
            </fieldset>
          );
        })}
      </section>
      <p className="note">{tr("以上预算默认值与核心快速 / 深度模板一致（控制面当前未提供单独的默认值读取端点）。Agent 会根据需要自行请求切换；操作员只配置两套心智，不决定何时使用。", "Default budgets match the core fast/deliberate templates (the control plane does not expose a separate defaults endpoint). The agent requests mind switches as needed; operators configure both minds without dictating when each is used.")}</p>
      {!creating && confirmDelete && (
        <Modal
          title={tr(`删除 ${profile.displayName}？`, `Delete ${profile.displayName}?`)}
          size="sm"
          closeLabel={tr("关闭", "Close")}
          onClose={() => setConfirmDelete(false)}
          footer={<button className="button danger" type="button" disabled={remove.busy} onClick={() => void runDelete()}>{tr("确认删除", "Confirm Delete")}</button>}
        >
          <p>{tr("被 Session 或 Session 配置引用的档案无法删除。删除后记忆分区不会自动迁移。", "Profiles referenced by sessions or session configs cannot be deleted. Memory partitions are not automatically migrated after deletion.")}</p>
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
      <section className={`panel ${styles.section}`} aria-label={tr("审计记录", "Audit Records")}>
        <header className={styles.panelHeader}>
          <div className={styles.panelTitle}>
            <IconShield size={15} className={styles.panelIcon} />
            <h2>{tr("操作记录", "Action Log")}</h2>
          </div>
          <Badge>{tr(`${ordered.length} 条`, `${ordered.length}`)}</Badge>
        </header>
        {ordered.length > 0 && (
          <div className={styles.auditFilters}>
            <input
              type="search"
              aria-label={tr("筛选审计记录", "Filter audit records")}
              placeholder={tr("搜索操作 / 目标 / 操作员 / 错误码…", "Search action / target / actor / error code…")}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              className={styles.searchInput}
            />
            <div className="filter-pills" role="group" aria-label={tr("按结果筛选审计", "Filter audit by result")}>
              {(
                [
                  ["all", tr("全部", "All")],
                  ["ok", tr("成功", "Succeeded")],
                  ["fail", tr("失败", "Failed")],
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
            {tr(
              `审计文件中有 ${skipped} 行无法解析，已跳过。`,
              `${skipped} unparseable line(s) in the audit file were skipped.`
            )}
          </p>
        )}
        {first.loading && first.data === undefined ? (
          <Loading label={tr("正在读取审计记录…", "Loading audit records…")} />
        ) : ordered.length === 0 ? (
          <EmptyState title={tr("该范围暂无审计记录", "No audit records in this range")} />
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<IconShield size={18} />}
            title={tr("没有匹配的审计记录", "No matching audit records")}
            description={tr("没有匹配当前筛选条件的审计记录。", "No audit records match the current filter criteria.")}
            action={
              <button
                className="button sm"
                type="button"
                onClick={() => { setQuery(""); setResultFilter("all"); }}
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
                  <th scope="col">{tr("时间", "Time")}</th>
                  <th scope="col">{tr("操作员", "Actor")}</th>
                  <th scope="col">{tr("操作", "Action")}</th>
                  <th scope="col">{tr("目标", "Target")}</th>
                  <th scope="col">{tr("脱敏参数", "Redacted Args")}</th>
                  <th scope="col">{tr("结果", "Result")}</th>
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
                            <JsonBlock value={entry.params} label={tr("脱敏参数", "Redacted Args")} maxHeight="12rem" />
                          </details>
                        ) : (
                          summary
                        )}
                      </td>
                      <td>
                        <Badge tone={entry.result.ok ? "positive" : "critical"}>
                          {entry.result.ok ? tr("成功", "OK") : entry.result.code ?? tr("失败", "Failed")}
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
            {cursor === undefined
              ? tr("已显示全部记录", "All records shown")
              : tr(`已加载 ${ordered.length} 条`, `Loaded ${ordered.length}`)}
          </span>
          {cursor !== undefined && (
            <button className="button" type="button" disabled={more.busy} onClick={() => void loadMore()}>
              {more.busy ? tr("加载中…", "Loading…") : tr("加载更多", "Load More")}
            </button>
          )}
        </div>
        <ErrorNote error={more.error} />
      </section>
    </div>
  );
}
