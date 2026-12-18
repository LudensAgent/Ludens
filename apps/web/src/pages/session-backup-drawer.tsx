import { useEffect, useMemo, useState } from "react";
import type {
  CatalogEntryView,
  ExecuteSessionMigrationResultView,
  SessionBackupSummaryView,
  SessionMigrationPlanView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { formatIsoTime } from "@ludensagent/web/format";
import { tr, useLocale } from "@ludensagent/web/i18n";
import { useAction } from "@ludensagent/web/pages/use-action";
import { useToast } from "@ludensagent/web/toast";
import { Badge, CopyButton, ErrorNote, Modal } from "@ludensagent/web/ui";
import styles from "./session-backup-drawer.module.css";

const LIVE_PHASES = new Set([
  "starting",
  "running",
  "paused",
  "degraded",
  "recovering",
]);
const BACKUP_SIZE_ADVISORY_BYTES = 2 * 1024 * 1024 * 1024;

function compareVersions(left: string, right: string): number {
  const re = /^(\d+)\.(\d+)\.(\d+)/;
  const l = re.exec(left);
  const r = re.exec(right);
  if (l === null || r === null) return left.localeCompare(right);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(l[i]) - Number(r[i]);
    if (diff !== 0) return diff;
  }
  return left.localeCompare(right);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function QuickBackupModal({
  session,
  onClose,
  onCompleted,
}: {
  readonly session: SessionStateView;
  readonly onClose: () => void;
  readonly onCompleted?: () => void;
}) {
  useLocale();
  const { api } = useConsole();
  const toast = useToast();
  const action = useAction();
  const isLive = LIVE_PHASES.has(session.phase);
  const [label, setLabel] = useState("");
  const [resumeAfter, setResumeAfter] = useState(true);
  const [includeTraces, setIncludeTraces] = useState(false);
  const backupMetaRes = useResource(
    (signal) => api.listSessionBackups(session.sessionKey, { signal }),
    [session.sessionKey]
  );
  const tracesBytes = backupMetaRes.data?.tracesBytes;
  const availableDiskBytes = backupMetaRes.data?.availableDiskBytes;

  const runBackup = async () => {
    const result = await action.run(() =>
      api.createSessionBackup(session.sessionKey, {
        ...(label.trim().length > 0 ? { label: label.trim() } : {}),
        includeTraces,
        stopIfRunning: isLive,
        resumeAfter: isLive && resumeAfter,
      })
    );
    if (result === undefined) return;
    if (result.resumeError !== undefined) {
      toast.push(
        tr(
          `备份已保存，但自动恢复运行失败：${result.resumeError}`,
          `Backup saved, but auto-resume failed: ${result.resumeError}`
        ),
        "info"
      );
    } else {
      toast.push(
        tr(
          `已为 ${session.sessionKey} 创建备份（${formatBytes(result.backup.totalBytes)}）`,
          `Backup created for ${session.sessionKey} (${formatBytes(result.backup.totalBytes)})`
        ),
        "positive"
      );
    }
    onCompleted?.();
    onClose();
  };

  return (
    <Modal
      title={tr(`备份存档 · ${session.sessionKey}`, `Back Up Save · ${session.sessionKey}`)}
      closeLabel={tr("取消", "Cancel")}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="button primary"
          disabled={action.busy}
          onClick={() => void runBackup()}
        >
          {action.busy ? tr("正在备份…", "Backing up…") : tr("开始备份", "Start Backup")}
        </button>
      }
    >
      <div className="stack">
        {isLive && (
          <div className={styles.hintBox}>
            {tr(
              "为保证地图与记忆数据库一致，将短暂停止当前 Session 完成一致性快照。",
              "To keep spatial and memory SQLite databases consistent, this Session will briefly stop while creating the snapshot."
            )}
          </div>
        )}
        <div className={styles.field}>
          <label htmlFor="quick-backup-label">
            {tr("备注标签（可选）", "Label (optional)")}
          </label>
          <input
            id="quick-backup-label"
            type="text"
            value={label}
            onChange={(e) => setLabel(e.currentTarget.value)}
            placeholder={tr("例如：刚建完主基地", "e.g. After finishing main base")}
          />
        </div>
        {isLive && (
          <label className={styles.checkboxRow}>
            <input
              type="checkbox"
              checked={resumeAfter}
              onChange={(e) => setResumeAfter(e.currentTarget.checked)}
            />
            <span>{tr("备份完成后自动恢复运行", "Resume running automatically after backup")}</span>
          </label>
        )}
        <label className={styles.checkboxRow}>
          <input
            type="checkbox"
            checked={includeTraces}
            onChange={(e) => setIncludeTraces(e.currentTarget.checked)}
          />
          <span>
            {tracesBytes !== undefined && tracesBytes > 0
              ? tr(
                  `同时包含调试日志（llm-traces，预估 ${formatBytes(tracesBytes)}）`,
                  `Include debug logs (llm-traces, est. ${formatBytes(tracesBytes)})`
                )
              : tr(
                  "同时包含调试日志（llm-traces，体积可能较大）",
                  "Include debug logs (llm-traces, may be large)"
                )}
          </span>
        </label>
        {availableDiskBytes !== undefined && availableDiskBytes !== null && (
          <p className="muted" style={{ margin: 0, fontSize: "12px" }}>
            {tr(
              `当前数据盘可用空间：${formatBytes(availableDiskBytes)}`,
              `Available disk space: ${formatBytes(availableDiskBytes)}`
            )}
          </p>
        )}
        <ErrorNote error={action.error} />
      </div>
    </Modal>
  );
}

export function SessionBackupDrawer({
  session,
  adapters,
  initialOpenUpgrade = false,
  onClose,
  onChanged,
}: {
  readonly session: SessionStateView;
  readonly adapters: readonly CatalogEntryView[];
  readonly initialOpenUpgrade?: boolean;
  readonly onClose: () => void;
  readonly onChanged?: () => void;
}) {
  useLocale();
  const { api } = useConsole();
  const toast = useToast();
  const isLive = LIVE_PHASES.has(session.phase);
  const currentVersion =
    session.adapterVersion ??
    adapters.find((a) => a.packageId === session.packageId)?.packageVersion ??
    "0.1.0";

  const newerVersions = useMemo(
    () =>
      adapters
        .filter(
          (entry) =>
            entry.packageId === session.packageId &&
            entry.state === "enabled" &&
            compareVersions(entry.packageVersion, currentVersion) > 0
        )
        .sort((a, b) => compareVersions(b.packageVersion, a.packageVersion)),
    [adapters, session.packageId, currentVersion]
  );
  const newestTarget = newerVersions[0]?.packageVersion;

  const backupsRes = useResource(
    (signal) => api.listSessionBackups(session.sessionKey, { signal }),
    [session.sessionKey]
  );
  const detailRes = useResource(
    (signal) => api.getSession(session.sessionKey, { signal }),
    [session.sessionKey]
  );

  const [quickBackupOpen, setQuickBackupOpen] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<SessionBackupSummaryView | null>(null);
  const [restoreSharedMemory, setRestoreSharedMemory] = useState(false);
  const [restoreResumeAfter, setRestoreResumeAfter] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<SessionBackupSummaryView | null>(null);
  const cloneBackupAction = useAction();

  // 3-step upgrade / clone wizard state
  const [wizardOpen, setWizardOpen] = useState(
    initialOpenUpgrade && newestTarget !== undefined
  );
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  const [migrationMode, setMigrationMode] = useState<"clone" | "in_place">("clone");
  const [targetVersion, setTargetVersion] = useState(newestTarget ?? "");
  const [plan, setPlan] = useState<SessionMigrationPlanView | null>(null);
  const [cloneSessionKey, setCloneSessionKey] = useState("");
  const [cloneWorldKey, setCloneWorldKey] = useState("");
  const [cloneUsername, setCloneUsername] = useState("");
  const [upgradeResumeAfter, setUpgradeResumeAfter] = useState(true);
  const [migrationResult, setMigrationResult] =
    useState<ExecuteSessionMigrationResultView | null>(null);

  const restoreAction = useAction();
  const deleteAction = useAction();
  const planAction = useAction();
  const migrateAction = useAction();

  useEffect(() => {
    if (newestTarget !== undefined && targetVersion === "") {
      setTargetVersion(newestTarget);
    }
  }, [newestTarget, targetVersion]);

  const currentConnection = detailRes.data?.spec?.connection;
  const currentUsername =
    typeof currentConnection === "object" &&
    currentConnection !== null &&
    "username" in currentConnection &&
    typeof (currentConnection as Record<string, unknown>)["username"] === "string"
      ? String((currentConnection as Record<string, unknown>)["username"])
      : undefined;

  const openWizard = () => {
    const ver = newestTarget ?? currentVersion;
    setTargetVersion(ver);
    setMigrationMode("clone");
    setWizardStep(1);
    setPlan(null);
    setMigrationResult(null);
    const safeVer = ver.replace(/[^0-9A-Za-z._-]/g, "-");
    setCloneSessionKey(`${session.sessionKey}-${safeVer}`);
    setCloneWorldKey(`${session.worldKey}-try`);
    setCloneUsername(currentUsername !== undefined ? `${currentUsername}_test` : "");
    setWizardOpen(true);
  };

  const loadMigrationPlan = async (mode: "clone" | "in_place", version: string) => {
    const res = await planAction.run(() =>
      api.planSessionMigration(session.sessionKey, {
        targetVersion: version,
        mode,
      })
    );
    if (res !== undefined) {
      setPlan(res);
      setWizardStep(2);
    }
  };

  const runMigration = async () => {
    const res = await migrateAction.run(() =>
      api.executeSessionMigration(session.sessionKey, {
        targetVersion,
        mode: migrationMode,
        stopIfRunning: isLive,
        resumeAfter: isLive && upgradeResumeAfter,
        ...(migrationMode === "clone"
          ? {
              targetSessionKey: cloneSessionKey.trim() || undefined,
              targetWorldKey: cloneWorldKey.trim() || undefined,
              ...(currentUsername !== undefined && cloneUsername.trim().length > 0
                ? { connectionOverride: { username: cloneUsername.trim() } }
                : {}),
            }
          : {}),
      })
    );
    if (res === undefined) return;
    setMigrationResult(res);
    setWizardStep(3);
    backupsRes.reload();
    onChanged?.();
  };

  const runRestore = async () => {
    if (restoreTarget === null) return;
    const res = await restoreAction.run(() =>
      api.restoreSessionBackup(session.sessionKey, restoreTarget.backupId, {
        stopIfRunning: isLive,
        resumeAfter: isLive && restoreResumeAfter,
        restoreSharedMemory,
      })
    );
    if (res === undefined) return;
    if (res.resumeError !== undefined) {
      toast.push(
        tr(
          `已回滚至 ${res.restoredAdapterVersion}，但自动恢复运行失败：${res.resumeError}`,
          `Restored to ${res.restoredAdapterVersion}, but auto-resume failed: ${res.resumeError}`
        ),
        "info"
      );
    } else {
      toast.push(
        tr(
          `已原子恢复备份并切回版本 ${res.restoredAdapterVersion}`,
          `Backup restored and rebound to version ${res.restoredAdapterVersion}`
        ),
        "positive"
      );
    }
    setRestoreTarget(null);
    backupsRes.reload();
    onChanged?.();
  };

  const runDelete = async () => {
    if (deleteTarget === null) return;
    const res = await deleteAction.run(() =>
      api.deleteSessionBackup(session.sessionKey, deleteTarget.backupId)
    );
    if (res === undefined) return;
    toast.push(tr("已删除备份", "Backup deleted"), "info");
    setDeleteTarget(null);
    backupsRes.reload();
  };

  const runCloneFromBackup = async (item: SessionBackupSummaryView) => {
    const res = await cloneBackupAction.run(() =>
      api.cloneSessionFromBackup(session.sessionKey, item.backupId, {})
    );
    if (res === undefined) return;
    toast.push(
      tr(
        `已从备份克隆独立新档 ${res.clonedSessionKey}（v${res.adapterVersion}）`,
        `Cloned backup into isolated Session ${res.clonedSessionKey} (v${res.adapterVersion})`
      ),
      "positive"
    );
    onChanged?.();
  };

  const backups = backupsRes.data?.backups ?? [];
  const totalBytes = backupsRes.data?.totalBytes ?? 0;
  const lastBackup = backups[0];

  if (quickBackupOpen) {
    return (
      <QuickBackupModal
        session={session}
        onClose={() => setQuickBackupOpen(false)}
        onCompleted={() => {
          backupsRes.reload();
          onChanged?.();
        }}
      />
    );
  }

  if (wizardOpen) {
    return (
      <Modal
        title={tr(
          `升级迁移 · ${session.sessionKey} (${currentVersion} → ${targetVersion})`,
          `Migrate Session · ${session.sessionKey} (${currentVersion} → ${targetVersion})`
        )}
        closeLabel={tr("关闭", "Close")}
        onClose={() => setWizardOpen(false)}
        footer={
          wizardStep === 1 ? (
            <button
              type="button"
              className="button primary"
              disabled={planAction.busy || targetVersion.length === 0}
              onClick={() => void loadMigrationPlan(migrationMode, targetVersion)}
            >
              {planAction.busy ? tr("正在预检…", "Checking…") : tr("下一步：预检", "Next: Pre-check")}
            </button>
          ) : wizardStep === 2 ? (
            <>
              <button
                type="button"
                className="button"
                disabled={migrateAction.busy}
                onClick={() => setWizardStep(1)}
              >
                {tr("上一步", "Back")}
              </button>
              <button
                type="button"
                className="button primary"
                disabled={migrateAction.busy || plan === null || !plan.targetEnabled}
                onClick={() => void runMigration()}
              >
                {migrateAction.busy
                  ? tr("正在执行…", "Executing…")
                  : migrationMode === "clone"
                    ? tr(`克隆新档试跑 ${targetVersion}`, `Clone & Try ${targetVersion}`)
                    : tr(`自动备份并升级至 ${targetVersion}`, `Back Up & Upgrade to ${targetVersion}`)}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setWizardOpen(false);
                onClose();
              }}
            >
              {tr("完成", "Done")}
            </button>
          )
        }
      >
        <div className="stack">
          <div className={styles.metaRow}>
            <Badge tone={wizardStep === 1 ? "info" : "neutral"}>1. {tr("选择方式", "Choose Mode")}</Badge>
            <Badge tone={wizardStep === 2 ? "info" : "neutral"}>2. {tr("预检确认", "Pre-check")}</Badge>
            <Badge tone={wizardStep === 3 ? "positive" : "neutral"}>3. {tr("完成", "Result")}</Badge>
          </div>

          {wizardStep === 1 && (
            <>
              {newerVersions.length > 1 && (
                <div className={styles.field}>
                  <label htmlFor="migration-target-ver">{tr("目标版本", "Target Version")}</label>
                  <select
                    id="migration-target-ver"
                    value={targetVersion}
                    onChange={(e) => setTargetVersion(e.currentTarget.value)}
                  >
                    {newerVersions.map((entry) => (
                      <option key={entry.packageVersion} value={entry.packageVersion}>
                        {entry.packageVersion}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className={styles.modeGrid}>
                <button
                  type="button"
                  className={styles.modeCard}
                  data-selected={migrationMode === "clone"}
                  onClick={() => setMigrationMode("clone")}
                >
                  <strong>{tr(`克隆新档试跑 ${targetVersion}`, `Clone & Try ${targetVersion}`)}</strong>
                  <p>
                    {tr(
                      `原 ${currentVersion} 存档与数据库完全不动，独立复制一份新 Session（隔离 worldKey 与记忆库）去体验新版。`,
                      `Keep the original ${currentVersion} save untouched and copy an isolated Session with its own worldKey and memory database.`
                    )}
                  </p>
                </button>
                <button
                  type="button"
                  className={styles.modeCard}
                  data-selected={migrationMode === "in_place"}
                  onClick={() => setMigrationMode("in_place")}
                >
                  <strong>{tr(`自动备份后原地升级`, `Back Up & Upgrade In Place`)}</strong>
                  <p>
                    {tr(
                      `先自动创建一份 ${currentVersion} 升级前一致性备份，再切换至 ${targetVersion}；若不满意可一键原子回滚。`,
                      `Automatically creates a consistent ${currentVersion} pre-upgrade backup before switching to ${targetVersion}; roll back atomically anytime.`
                    )}
                  </p>
                </button>
              </div>
              <ErrorNote error={planAction.error} />
            </>
          )}

          {wizardStep === 2 && plan !== null && (
            <>
              <div className={styles.section}>
                <div className={styles.metaRow}>
                  <span>
                    {tr("预计存档体积：", "Estimated archive size: ")}
                    <strong className="mono">{formatBytes(plan.estimatedBackupBytes)}</strong>
                  </span>
                  {plan.availableDiskBytes !== null && (
                    <span>
                      {tr("可用磁盘：", "Free disk: ")}
                      <strong className="mono">{formatBytes(plan.availableDiskBytes)}</strong>
                    </span>
                  )}
                </div>
                {(plan.baseSkillDiff.added.length > 0 ||
                  plan.baseSkillDiff.changed.length > 0 ||
                  plan.baseSkillDiff.removed.length > 0) && (
                  <div>
                    <strong style={{ fontSize: "12.5px" }}>
                      {tr("基础技能变化（只读对比）", "Base Skill Changes (read-only)")}
                    </strong>
                    <ul className={styles.diffList}>
                      {plan.baseSkillDiff.added.length > 0 && (
                        <li>{tr("新增：", "Added: ")}{plan.baseSkillDiff.added.join(", ")}</li>
                      )}
                      {plan.baseSkillDiff.changed.length > 0 && (
                        <li>{tr("版本更新：", "Updated: ")}{plan.baseSkillDiff.changed.join(", ")}</li>
                      )}
                      {plan.baseSkillDiff.removed.length > 0 && (
                        <li>{tr("移除：", "Removed: ")}{plan.baseSkillDiff.removed.join(", ")}</li>
                      )}
                    </ul>
                  </div>
                )}
                {plan.affectedDerivedSkills.length > 0 && (
                  <div className={styles.hintBox}>
                    {tr(
                      `提示：该 Session 有 ${plan.affectedDerivedSkills.length} 个 Agent 自学派生技能引用了变更的基础技能（升级不会自动改写它们）：`,
                      `Note: ${plan.affectedDerivedSkills.length} Agent-authored derived skill(s) reference changed base skills (upgrade never rewrites them): `
                    )}
                    <span className="mono">
                      {plan.affectedDerivedSkills.map((s) => `${s.namespace}/${s.skillId}`).join(", ")}
                    </span>
                  </div>
                )}
              </div>

              {migrationMode === "clone" && (
                <div className={styles.fieldGrid}>
                  <div className={styles.field}>
                    <label htmlFor="clone-session-key">{tr("新 Session 名称", "Cloned Session Key")}</label>
                    <input
                      id="clone-session-key"
                      type="text"
                      value={cloneSessionKey}
                      onChange={(e) => setCloneSessionKey(e.currentTarget.value)}
                    />
                  </div>
                  <div className={styles.field}>
                    <label htmlFor="clone-world-key">{tr("独立 worldKey（防数据库连坐）", "Isolated worldKey")}</label>
                    <input
                      id="clone-world-key"
                      type="text"
                      value={cloneWorldKey}
                      onChange={(e) => setCloneWorldKey(e.currentTarget.value)}
                    />
                  </div>
                  {currentUsername !== undefined && (
                    <div className={styles.field}>
                      <label htmlFor="clone-conn-user">
                        {tr(
                          "连接账号名（username，建议微调以防与原 Session 同号冲突）",
                          "Connection username (adjust to avoid login collisions with source Session)"
                        )}
                      </label>
                      <input
                        id="clone-conn-user"
                        type="text"
                        value={cloneUsername}
                        onChange={(e) => setCloneUsername(e.currentTarget.value)}
                      />
                    </div>
                  )}
                  <div className={styles.hintBox}>
                    {tr(
                      "克隆档的 Ludens 存档、记忆与 3D 地图完全独立。若仍连入同一台在线 MC 服务器，原档与克隆档会作为两名玩家共享同一份服务器世界地形，建议在独立测试服或本地副本世界试跑。",
                      "Cloned Ludens storage, memory, and 3D map are fully isolated. If both connect to the same live MC server, they share the server world as two players; a separate test server or world copy is recommended."
                    )}
                  </div>
                </div>
              )}

              {isLive && (
                <label className={styles.checkboxRow}>
                  <input
                    type="checkbox"
                    checked={upgradeResumeAfter}
                    onChange={(e) => setUpgradeResumeAfter(e.currentTarget.checked)}
                  />
                  <span>
                    {migrationMode === "clone"
                      ? tr("克隆快照完成后自动恢复原 Session 运行", "Resume original Session after snapshot")
                      : tr("升级完成后自动启动 Session", "Start Session automatically after upgrade")}
                  </span>
                </label>
              )}
              <ErrorNote error={migrateAction.error} />
            </>
          )}

          {wizardStep === 3 && migrationResult !== null && (
            <div className={styles.section}>
              {migrationResult.mode === "in_place" ? (
                <>
                  <strong>
                    {tr(
                      `已升级至 ${migrationResult.toVersion}，升级前备份已保存`,
                      `Upgraded to ${migrationResult.toVersion} with pre-upgrade backup saved`
                    )}
                  </strong>
                  <p className="muted" style={{ margin: 0, fontSize: "12.5px" }}>
                    {tr(
                      `备份编号：${migrationResult.backup.backupId}（可随时一键原子回滚至 ${migrationResult.fromVersion}）`,
                      `Backup ID: ${migrationResult.backup.backupId} (roll back atomically to ${migrationResult.fromVersion} anytime)`
                    )}
                  </p>
                  {migrationResult.resumeError !== undefined && (
                    <div className={styles.hintBox}>
                      {tr(
                        `升级与备份已完成，但自动重启失败：${migrationResult.resumeError}`,
                        `Upgrade and backup succeeded, but auto-restart failed: ${migrationResult.resumeError}`
                      )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <strong>
                    {tr(
                      `已克隆新档 ${migrationResult.clonedSessionKey}（绑定 ${migrationResult.toVersion}）`,
                      `Cloned new Session ${migrationResult.clonedSessionKey} (bound to ${migrationResult.toVersion})`
                    )}
                  </strong>
                  <p className="muted" style={{ margin: 0, fontSize: "12.5px" }}>
                    {tr(
                      `原档 ${migrationResult.sourceSessionKey} 保持在 ${migrationResult.fromVersion} 未做任何修改。`,
                      `Original Session ${migrationResult.sourceSessionKey} remains untouched on ${migrationResult.fromVersion}.`
                    )}
                  </p>
                  <div className="toolbar">
                    <a
                      className="button primary sm"
                      href={`#/sessions/${encodeURIComponent(migrationResult.clonedSessionKey)}`}
                      onClick={() => {
                        setWizardOpen(false);
                        onClose();
                      }}
                    >
                      {tr("打开新克隆的 Session", "Open Cloned Session")}
                    </a>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={tr(`备份与版本 · ${session.sessionKey}`, `Backups & Version · ${session.sessionKey}`)}
      closeLabel={tr("关闭", "Close")}
      onClose={onClose}
    >
      <div className="stack">
        {/* Version section: completely quiet when already on latest */}
        <section className={styles.section} aria-label={tr("适配器版本", "Adapter Version")}>
          <div className={styles.sectionHead}>
            <h3>{tr("当前绑定版本", "Bound Adapter Version")}</h3>
            <div className="toolbar">
              <Badge tone="neutral">{`${session.packageId} · ${currentVersion}`}</Badge>
              {newestTarget !== undefined && (
                <button
                  type="button"
                  className="button sm"
                  onClick={openWizard}
                >
                  {tr(`升级至 ${newestTarget}…`, `Upgrade to ${newestTarget}…`)}
                </button>
              )}
            </div>
          </div>
          <p className="muted" style={{ margin: 0, fontSize: "12.5px" }}>
            {newestTarget !== undefined
              ? tr(
                  `当前可继续稳定运行在 ${currentVersion}；如需升级，可选择克隆新档试跑或自动备份后原地升级。`,
                  `This Session can continue running stably on ${currentVersion}; upgrade optionally via isolated clone or pre-backed in-place migration.`
                )
              : tr(
                  `已绑定当前最新可用适配器版本 ${currentVersion}。`,
                  `Bound to the latest available adapter version ${currentVersion}.`
                )}
          </p>
        </section>

        {/* Backup section */}
        <section className={styles.section} aria-label={tr("存档备份", "Save Backups")}>
          <div className={styles.sectionHead}>
            <div>
              <h3>{tr("存档备份", "Save Backups")}</h3>
              <div className={styles.metaRow}>
                <span>
                  {lastBackup !== undefined
                    ? tr(
                        `上次备份：${formatIsoTime(lastBackup.createdAt)}`,
                        `Last backup: ${formatIsoTime(lastBackup.createdAt)}`
                      )
                    : tr("尚无备份", "No backups yet")}
                </span>
                <span>·</span>
                <span>
                  {tr("总占用：", "Total: ")}
                  <strong className="mono">{formatBytes(totalBytes)}</strong>
                </span>
              </div>
            </div>
            <button
              type="button"
              className="button primary sm"
              onClick={() => setQuickBackupOpen(true)}
            >
              {tr("立即备份", "Back Up Now")}
            </button>
          </div>

          {totalBytes > BACKUP_SIZE_ADVISORY_BYTES && (
            <div className={styles.hintBox}>
              {tr(
                "历史备份占用已超过 2 GB（系统绝不会自动删除你的备份），可按需手动清理较早快照。",
                "Backup storage exceeds 2 GB (Ludens never auto-deletes your backups); remove older snapshots manually if needed."
              )}
            </div>
          )}

          {backupsRes.error !== undefined && <ErrorNote error={backupsRes.error} />}
          <ErrorNote error={cloneBackupAction.error} />

          {backupsRes.loading && backupsRes.data === undefined ? (
            <p className="muted">{tr("正在读取备份列表…", "Loading backups…")}</p>
          ) : backups.length === 0 ? (
            <p className="muted" style={{ margin: 0, fontSize: "12.5px" }}>
              {tr(
                "随时可为当前存档拍一份一致性快照（默认不含大体积调试日志与全局密钥）。",
                "Take a consistent snapshot anytime (excludes bulky debug traces and global secrets by default)."
              )}
            </p>
          ) : (
            <ul className={styles.backupList}>
              {backups.map((item) => (
                <li key={item.backupId} className={styles.backupRow}>
                  <div className={styles.backupHead}>
                    <span className={styles.backupTitle}>
                      <Badge tone={item.kind === "pre_upgrade" ? "info" : "neutral"}>
                        {item.kind === "pre_upgrade"
                          ? tr(`${item.adapterVersion} 升级前备份`, `${item.adapterVersion} Pre-Upgrade`)
                          : tr("手动备份", "Manual")}
                      </Badge>
                      <span>{item.label ?? item.backupId}</span>
                    </span>
                    <span className="mono muted" style={{ fontSize: "12px" }}>
                      {formatBytes(item.totalBytes)}
                    </span>
                  </div>
                  <div className={styles.metaRow}>
                    <span className="mono">{item.adapterVersion}</span>
                    <span>·</span>
                    <span>{formatIsoTime(item.createdAt)}</span>
                    {item.sharedPartition && (
                      <>
                        <span>·</span>
                        <Badge tone="neutral">{tr("含共享记忆分区", "Shared memory")}</Badge>
                      </>
                    )}
                    {item.missingAdapterVersion && (
                      <>
                        <span>·</span>
                        <Badge tone="warning">
                          {tr(`需先重装 ${item.adapterVersion}`, `Reinstall ${item.adapterVersion} first`)}
                        </Badge>
                      </>
                    )}
                  </div>
                  <div className={styles.backupActions}>
                    <button
                      type="button"
                      className="button sm"
                      disabled={!item.canRollback}
                      onClick={() => {
                        setRestoreTarget(item);
                        setRestoreSharedMemory(false);
                        setRestoreResumeAfter(isLive);
                      }}
                    >
                      {item.kind === "pre_upgrade"
                        ? tr(`回滚至 ${item.adapterVersion}`, `Roll Back to ${item.adapterVersion}`)
                        : tr("恢复此备份", "Restore")}
                    </button>
                    <button
                      type="button"
                      className="button sm"
                      disabled={!item.canRollback || cloneBackupAction.busy}
                      onClick={() => void runCloneFromBackup(item)}
                    >
                      {tr("克隆成新档", "Clone to New")}
                    </button>
                    <CopyButton
                      text={item.backupPath}
                      label={tr("复制路径", "Copy Path")}
                    />
                    <button
                      type="button"
                      className="button sm text"
                      onClick={() => setDeleteTarget(item)}
                    >
                      {tr("删除", "Delete")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Restore confirmation sub-panel */}
        {restoreTarget !== null && (
          <section className={styles.section} aria-label={tr("确认恢复备份", "Confirm Restore")}>
            <strong>
              {tr(
                `确认原子恢复至 ${restoreTarget.adapterVersion}（${restoreTarget.label ?? restoreTarget.backupId}）？`,
                `Confirm atomic restore to ${restoreTarget.adapterVersion} (${restoreTarget.label ?? restoreTarget.backupId})?`
              )}
            </strong>
            <p className="muted" style={{ margin: 0, fontSize: "12.5px" }}>
              {tr(
                "恢复前会校验全部文件 SHA-256，并将数据与适配器版本绑定一起切回该快照。",
                "Every payload file is verified with SHA-256 before restoring data and adapter version binding atomically."
              )}
            </p>
            {restoreTarget.sharedPartition && (
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={restoreSharedMemory}
                  onChange={(e) => setRestoreSharedMemory(e.currentTarget.checked)}
                />
                <span>
                  {tr(
                    "同时覆盖共享记忆分区（需确保同分区其他 Session 已停止）",
                    "Also overwrite shared memory partition (requires sibling sessions to be stopped)"
                  )}
                </span>
              </label>
            )}
            {isLive && (
              <label className={styles.checkboxRow}>
                <input
                  type="checkbox"
                  checked={restoreResumeAfter}
                  onChange={(e) => setRestoreResumeAfter(e.currentTarget.checked)}
                />
                <span>{tr("恢复完成后自动重启 Session", "Restart Session automatically after restore")}</span>
              </label>
            )}
            <ErrorNote error={restoreAction.error} />
            <div className="toolbar">
              <button
                type="button"
                className="button primary sm"
                disabled={restoreAction.busy}
                onClick={() => void runRestore()}
              >
                {restoreAction.busy ? tr("正在恢复…", "Restoring…") : tr("确认恢复", "Confirm Restore")}
              </button>
              <button
                type="button"
                className="button sm"
                disabled={restoreAction.busy}
                onClick={() => setRestoreTarget(null)}
              >
                {tr("取消", "Cancel")}
              </button>
            </div>
          </section>
        )}

        {/* Delete confirmation sub-panel */}
        {deleteTarget !== null && (
          <section className={styles.section} aria-label={tr("确认删除备份", "Confirm Delete Backup")}>
            <strong>
              {tr(
                `删除备份 ${deleteTarget.label ?? deleteTarget.backupId}？`,
                `Delete backup ${deleteTarget.label ?? deleteTarget.backupId}?`
              )}
            </strong>
            <ErrorNote error={deleteAction.error} />
            <div className="toolbar">
              <button
                type="button"
                className="button danger sm"
                disabled={deleteAction.busy}
                onClick={() => void runDelete()}
              >
                {deleteAction.busy ? tr("正在删除…", "Deleting…") : tr("确认删除", "Confirm Delete")}
              </button>
              <button
                type="button"
                className="button sm"
                disabled={deleteAction.busy}
                onClick={() => setDeleteTarget(null)}
              >
                {tr("取消", "Cancel")}
              </button>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
