import { useState, type FormEvent } from "react";
import type { SessionDetailView } from "@ludensagent/control-plane/api-types";
import { useConsole } from "@ludensagent/web/console-context";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  DEFAULT_ACTION_THOUGHT_GUIDANCE,
  DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS,
  DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS,
  DEFAULT_SUPERVISION_MAX_ATTEMPTS,
  DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS,
  DEFAULT_SUPERVISION_STABLE_RESET_SECONDS,
  DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS,
  MAX_ACTION_THOUGHT_MAX_CHARS,
  MAX_ACTION_THOUGHT_PROMPT_CHARS,
  MIN_ACTION_THOUGHT_MAX_CHARS,
  parseIntegerInput,
  splitNamespaces,
  validateActionThoughtDraft,
  validateSupervisionDraft,
} from "@ludensagent/web/pages/session-draft";
import { useAction } from "@ludensagent/web/pages/use-action";
import { useToast } from "@ludensagent/web/toast";
import { Badge, ErrorNote, Modal } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

/**
 * Modal dialog for inspecting or editing Session configuration.
 *
 * Editing is allowed only while the Session is non-live (`created`, `failed`,
 * or `stopped`). Redacted connection secrets are never prefilled: leaving the
 * connection box blank preserves the stored value on the server, and after a
 * successful write the plaintext connection draft is cleared immediately.
 */
export function SessionSettingsModal({
  sessionKey,
  detail,
  editable,
  onSaved,
  onClose,
}: {
  readonly sessionKey: string;
  readonly detail: SessionDetailView;
  readonly editable: boolean;
  readonly onSaved: () => void;
  readonly onClose: () => void;
}) {
  useLocale();
  const { api, developerMode = false } = useConsole();
  const toast = useToast();
  const spec = detail.spec;
  const resolvedDriver = detail.effectiveDriver ?? spec?.driver;
  const [namespaces, setNamespaces] = useState(
    (spec?.grants.allowedNamespaces ?? []).join(", ")
  );
  // Never prefill the redacted connection: resubmitting a mask would overwrite
  // the stored secret. An empty box means "keep the stored value".
  const [connection, setConnection] = useState("");
  const [connectionEdited, setConnectionEdited] = useState(false);
  const [maxRuns, setMaxRuns] = useState(
    String(spec?.limits.maxRunsPerHour ?? 120)
  );
  const [maxConsecutive, setMaxConsecutive] = useState(
    String(spec?.limits.maxConsecutiveFailedRuns ?? 5)
  );
  const [heartbeat, setHeartbeat] = useState(
    String(
      spec?.driver.idleHeartbeatSeconds ??
        resolvedDriver?.idleHeartbeatSeconds ??
        120
    )
  );
  const [heartbeatEdited, setHeartbeatEdited] = useState(false);
  const [reflexEnabled, setReflexEnabled] = useState(
    spec?.driver.reflexEnabled ?? resolvedDriver?.reflexEnabled ?? true
  );
  const [reflexEdited, setReflexEdited] = useState(false);
  const [llmTrace, setLlmTrace] = useState(spec?.debug?.llmTrace ?? false);
  const [skillMetrics, setSkillMetrics] = useState(
    spec?.debug?.skillMetrics ?? false
  );
  const existingAffect = spec?.affect;
  const [affectEnabled, setAffectEnabled] = useState(
    existingAffect?.enabled === true
  );
  const existingThought = spec?.actionThought;
  const thoughtWasEnabled = existingThought?.enabled === true;
  const [actionThoughtEnabled, setActionThoughtEnabled] = useState(
    thoughtWasEnabled
  );
  const [actionThoughtMaxChars, setActionThoughtMaxChars] = useState(
    String(
      existingThought?.maxChars ??
        (thoughtWasEnabled ? 50 : DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS)
    )
  );
  const [actionThoughtGuidance, setActionThoughtGuidance] = useState(
    existingThought?.promptGuidance ??
      (thoughtWasEnabled ? "" : DEFAULT_ACTION_THOUGHT_GUIDANCE)
  );
  const [actionThoughtEmitTextOnly, setActionThoughtEmitTextOnly] = useState(
    existingThought?.emitOnTextOnlyStep ?? thoughtWasEnabled
  );
  const existingSupervision = spec?.supervision;
  const [supervisionEnabled, setSupervisionEnabled] = useState(
    existingSupervision?.enabled === true
  );
  const [supervisionHealthInterval, setSupervisionHealthInterval] = useState(
    String(
      existingSupervision?.healthCheckIntervalSeconds ??
        DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS
    )
  );
  const [supervisionInitialBackoff, setSupervisionInitialBackoff] = useState(
    String(
      existingSupervision?.initialBackoffSeconds ??
        DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS
    )
  );
  const [supervisionMaxBackoff, setSupervisionMaxBackoff] = useState(
    String(
      existingSupervision?.maxBackoffSeconds ??
        DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS
    )
  );
  const [supervisionMaxAttempts, setSupervisionMaxAttempts] = useState(
    String(
      existingSupervision?.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS
    )
  );
  const [supervisionStableReset, setSupervisionStableReset] = useState(
    String(
      existingSupervision?.stableResetSeconds ??
        DEFAULT_SUPERVISION_STABLE_RESET_SECONDS
    )
  );
  const [supervisionRestartOnDriverLimit, setSupervisionRestartOnDriverLimit] =
    useState(existingSupervision?.restartOnDriverLimit === true);
  const [notice, setNotice] = useState("");
  const [validationError, setValidationError] = useState("");
  const action = useAction();

  if (spec === null) {
    return (
      <Modal
        title={tr("Session 设置", "Session Settings")}
        subtitle={sessionKey}
        size="sm"
        closeLabel={tr("关闭", "Close")}
        onClose={onClose}
      >
        <p className="muted">
          {tr(
            "控制面未返回该 Session 的配置规格。",
            "The control plane did not return a configuration spec for this Session."
          )}
        </p>
      </Modal>
    );
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editable) return;
    setValidationError("");
    setNotice("");

    const runsParsed = parseIntegerInput(maxRuns, {
      label: tr("每小时 Run 上限", "Max Runs per Hour"),
      minimum: 1,
    });
    if (runsParsed.error !== undefined || runsParsed.value === undefined) {
      setValidationError(
        runsParsed.error ?? tr("每小时 Run 上限不合法。", "Invalid max runs per hour.")
      );
      return;
    }
    const consecutiveParsed = parseIntegerInput(maxConsecutive, {
      label: tr("连续失败上限", "Max Consecutive Failures"),
      minimum: 1,
    });
    if (consecutiveParsed.error !== undefined || consecutiveParsed.value === undefined) {
      setValidationError(
        consecutiveParsed.error ??
          tr("连续失败上限不合法。", "Invalid max consecutive failures.")
      );
      return;
    }
    const heartbeatParsed = parseIntegerInput(heartbeat, {
      label: tr("空闲心跳", "Idle Heartbeat"),
      minimum: 0,
    });
    if (heartbeatParsed.error !== undefined || heartbeatParsed.value === undefined) {
      setValidationError(
        heartbeatParsed.error ?? tr("空闲心跳不合法。", "Invalid idle heartbeat.")
      );
      return;
    }

    const thoughtParsed = validateActionThoughtDraft({
      enabled: actionThoughtEnabled,
      maxChars: actionThoughtMaxChars,
      promptGuidance: actionThoughtGuidance,
      emitOnTextOnlyStep: actionThoughtEmitTextOnly,
    });
    if (thoughtParsed.errors.maxChars !== undefined) {
      setValidationError(thoughtParsed.errors.maxChars);
      return;
    }
    if (thoughtParsed.errors.promptGuidance !== undefined) {
      setValidationError(thoughtParsed.errors.promptGuidance);
      return;
    }

    const supervisionParsed = validateSupervisionDraft({
      enabled: supervisionEnabled,
      healthCheckIntervalSeconds: supervisionHealthInterval,
      initialBackoffSeconds: supervisionInitialBackoff,
      maxBackoffSeconds: supervisionMaxBackoff,
      maxAttempts: supervisionMaxAttempts,
      stableResetSeconds: supervisionStableReset,
      restartOnDriverLimit: supervisionRestartOnDriverLimit,
    });
    const firstSupervisionError = Object.values(supervisionParsed.errors).find(
      (message) => message !== undefined
    );
    if (firstSupervisionError !== undefined) {
      setValidationError(firstSupervisionError);
      return;
    }

    const sendConnection = connectionEdited && connection.trim().length > 0;
    let parsedConnection: Record<string, unknown> | undefined;
    if (sendConnection) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(connection);
      } catch {
        setValidationError(
          tr("连接参数必须是合法 JSON。", "Connection parameters must be valid JSON.")
        );
        return;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setValidationError(
          tr("连接参数必须是 JSON 对象。", "Connection parameters must be a JSON object.")
        );
        return;
      }
      parsedConnection = parsed as Record<string, unknown>;
    }

    const result = await action.run(() =>
      api.updateSession(sessionKey, spec.revision, {
        ...(parsedConnection === undefined ? {} : { connection: parsedConnection }),
        limits: {
          ...spec.limits,
          maxRunsPerHour: runsParsed.value,
          maxConsecutiveFailedRuns: consecutiveParsed.value,
        },
        grants: {
          ...spec.grants,
          allowedNamespaces: splitNamespaces(namespaces),
        },
        driver: {
          ...spec.driver,
          ...(spec.driver.idleHeartbeatSeconds !== undefined || heartbeatEdited
            ? { idleHeartbeatSeconds: heartbeatParsed.value }
            : {}),
          ...(spec.driver.reflexEnabled !== undefined || reflexEdited
            ? { reflexEnabled }
            : {}),
        },
        debug: { ...spec.debug, llmTrace, skillMetrics },
        ...(affectEnabled || existingAffect !== undefined
          ? {
              affect: {
                ...(existingAffect ?? {}),
                enabled: affectEnabled,
              },
            }
          : {}),
        ...(thoughtParsed.value === undefined ||
        (!thoughtParsed.value.enabled && existingThought === undefined)
          ? {}
          : { actionThought: thoughtParsed.value }),
        ...(supervisionParsed.value === undefined ||
        (!supervisionParsed.value.enabled && existingSupervision === undefined)
          ? {}
          : { supervision: supervisionParsed.value }),
      })
    );
    if (result !== undefined) {
      setConnection("");
      setConnectionEdited(false);
      setHeartbeatEdited(false);
      setReflexEdited(false);
      const feedback = tr(
        "Session 设置已更新；下次启动使用新设置。",
        "Session settings updated; changes take effect on next start."
      );
      setNotice(feedback);
      toast.push(feedback, "positive");
      onSaved();
    }
  };

  if (!editable) {
    return (
      <Modal
        title={tr("Session 配置（只读）", "Session Configuration (Read-Only)")}
        subtitle={`${sessionKey} · revision ${spec.revision ?? "—"}`}
        size="md"
        closeLabel={tr("关闭", "Close")}
        onClose={onClose}
      >
        <p className="note" data-tone="warning">
          {tr(
            "Session 当前处于活动状态；请先停止 Session 后再编辑设置。",
            "Session is currently active; stop the Session before editing settings."
          )}
        </p>
        <dl className={styles.facts}>
          <dt>{tr("档案", "Profile")}</dt>
          <dd className="mono">
            {spec.profileId} (rev {spec.profileRevision})
          </dd>
          <dt>{tr("适配器 / 世界", "Adapter / World")}</dt>
          <dd className="mono">
            {spec.packageId} · {spec.worldKey}
          </dd>
          <dt>{tr("Skill 命名空间", "Skill Namespaces")}</dt>
          <dd>
            {spec.grants.allowedNamespaces.length === 0
              ? "—"
              : spec.grants.allowedNamespaces.map((ns) => (
                  <code key={ns} style={{ marginInlineEnd: 6 }}>
                    {ns}
                  </code>
                ))}
          </dd>
          <dt>{tr("每小时 Run 上限", "Max Runs per Hour")}</dt>
          <dd className="mono">{spec.limits.maxRunsPerHour ?? "—"}</dd>
          <dt>{tr("每小时 Token 上限", "Max Tokens per Hour")}</dt>
          <dd className="mono">
            {spec.limits.maxTokensPerHour ?? tr("不设上限", "Unlimited")}
          </dd>
          <dt>{tr("连续失败上限", "Max Consecutive Failures")}</dt>
          <dd className="mono">{spec.limits.maxConsecutiveFailedRuns ?? "—"}</dd>
          <dt>{tr("空闲心跳", "Idle Heartbeat")}</dt>
          <dd className="mono">
            {tr(
              `${resolvedDriver?.idleHeartbeatSeconds ?? 0} 秒`,
              `${resolvedDriver?.idleHeartbeatSeconds ?? 0} s`
            )}
          </dd>
          <dt>{tr("常备响应（reflex）", "Reflex Mode")}</dt>
          <dd>
            <Badge tone={resolvedDriver?.reflexEnabled !== false ? "info" : "neutral"}>
              {resolvedDriver?.reflexEnabled !== false ? tr("已启用", "Enabled") : tr("关闭", "Off")}
            </Badge>
          </dd>
          <dt>{tr("LLM 调试追踪", "LLM Trace")}</dt>
          <dd>
            <Badge tone={spec.debug?.llmTrace ? "positive" : "neutral"}>
              {spec.debug?.llmTrace ? tr("已开启", "On") : tr("关闭", "Off")}
            </Badge>
          </dd>
          <dt>{tr("Skill 失败率指标", "Skill Failure Metrics")}</dt>
          <dd>
            <Badge tone={spec.debug?.skillMetrics ? "positive" : "neutral"}>
              {spec.debug?.skillMetrics ? tr("已开启", "On") : tr("关闭", "Off")}
            </Badge>
          </dd>
          <dt>{tr("情绪认知模块（Affect）", "Affect Module")}</dt>
          <dd>
            <Badge tone={spec.affect?.enabled ? "info" : "neutral"}>
              {spec.affect?.enabled ? tr("已开启", "On") : tr("关闭", "Off")}
            </Badge>
          </dd>
          <dt>{tr("动作前内心想法", "Action Thought")}</dt>
          <dd>
            <Badge tone={spec.actionThought?.enabled ? "info" : "neutral"}>
              {spec.actionThought?.enabled
                ? tr(
                    `已开启（≤ ${spec.actionThought.maxChars ?? 50} 字）`,
                    `On (≤ ${spec.actionThought.maxChars ?? 50} chars)`
                  )
                : tr("关闭", "Off")}
            </Badge>
          </dd>
          <dt>{tr("异常自动重连/重启", "Supervision (Auto-Recovery)")}</dt>
          <dd>
            <Badge tone={spec.supervision?.enabled ? "positive" : "neutral"}>
              {spec.supervision?.enabled
                ? tr(
                    `已开启（巡检 ${spec.supervision.healthCheckIntervalSeconds ?? DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS}s · 上限 ${(spec.supervision.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS) === 0 ? "不限" : `${spec.supervision.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS} 次`}）`,
                    `On (check ${spec.supervision.healthCheckIntervalSeconds ?? DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS}s · max ${(spec.supervision.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS) === 0 ? "unlimited" : `${spec.supervision.maxAttempts ?? DEFAULT_SUPERVISION_MAX_ATTEMPTS} attempts`})`
                  )
                : tr("关闭", "Off")}
            </Badge>
          </dd>
        </dl>
      </Modal>
    );
  }

  return (
    <Modal
      title={tr("Session 设置", "Session Settings")}
      subtitle={tr(
        `${sessionKey} · 身份字段固定，其余参数下次启动生效`,
        `${sessionKey} · Identity fields are fixed; other changes take effect on next start`
      )}
      size="lg"
      closeLabel={tr("取消", "Cancel")}
      onClose={onClose}
      footer={
        <button
          className="button primary"
          type="submit"
          form="session-settings-form"
          disabled={action.busy}
        >
          {action.busy ? tr("保存中…", "Saving…") : tr("保存设置", "Save Settings")}
        </button>
      }
    >
      <form
        id="session-settings-form"
        className="stack"
        onSubmit={(event) => void save(event)}
        noValidate
      >
        <div className={styles.settingsGroup}>
          <h3>{tr("运行约束与心跳", "Runtime Limits & Heartbeat")}</h3>
          <div className="form-grid">
            <label className="field">
              <span>{tr("每小时 Run 上限", "Max Runs per Hour")}</span>
              <input
                type="number"
                required
                min={1}
                step={1}
                value={maxRuns}
                onChange={(event) => setMaxRuns(event.currentTarget.value)}
              />
            </label>
            <label className="field">
              <span>{tr("连续失败上限", "Max Consecutive Failures")}</span>
              <input
                type="number"
                required
                min={1}
                step={1}
                value={maxConsecutive}
                onChange={(event) => setMaxConsecutive(event.currentTarget.value)}
              />
            </label>
            <label className="field">
              <span>
                {tr(
                  "空闲心跳（秒，0 表示关闭）",
                  "Idle Heartbeat (seconds, 0 to disable)"
                )}
              </span>
              <input
                type="number"
                required
                min={0}
                step={1}
                value={heartbeat}
                onChange={(event) => {
                  setHeartbeat(event.currentTarget.value);
                  setHeartbeatEdited(true);
                }}
              />
            </label>
            <label className="field">
              <span>
                {tr("Skill 命名空间（逗号分隔）", "Skill Namespaces (comma-separated)")}
              </span>
              <input
                value={namespaces}
                onChange={(event) => setNamespaces(event.currentTarget.value)}
              />
            </label>
          </div>
        </div>

        <div className={styles.settingsGroup}>
          <h3>{tr("连接参数", "Connection Parameters")}</h3>
          <label className="field">
            <span>
              {tr(
                "连接参数 JSON（留空保持当前值）",
                "Connection JSON (leave blank to keep current)"
              )}
            </span>
            <textarea
              rows={4}
              placeholder={tr(
                "留空表示保持当前连接；修改时必须填写完整 JSON 对象。",
                "Leave blank to keep the current connection; enter a full JSON object to replace it."
              )}
              value={connection}
              onChange={(event) => {
                setConnectionEdited(true);
                setConnection(event.currentTarget.value);
                if (validationError !== "") setValidationError("");
              }}
            />
            <small className="muted">
              {tr(
                "敏感字段不会回显。留空表示保留服务端已存值；填写时会整体替换连接并在保存后清空输入框。",
                "Sensitive fields are not echoed back. Leave blank to keep the stored value; entering JSON replaces the entire connection and clears the input after saving."
              )}
            </small>
          </label>
        </div>

        <div className={styles.settingsGroup}>
          <h3>
            {developerMode
              ? tr("Driver 与调试开关", "Driver & Debug Diagnostics")
              : tr("Driver 开关", "Driver Settings")}
          </h3>
          <div className="stack-sm">
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={reflexEnabled}
                onChange={(event) => {
                  setReflexEnabled(event.currentTarget.checked);
                  setReflexEdited(true);
                }}
              />
              {tr("启用常备响应（reflex）", "Enable reflex mode")}
            </label>
            {developerMode ? (
              <>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={llmTrace}
                    onChange={(event) => setLlmTrace(event.currentTarget.checked)}
                  />
                  {tr(
                    "记录 LLM 输入/输出调试文件（下次启动生效）",
                    "Record LLM input/output trace files (takes effect on next start)"
                  )}
                </label>
                <p className={styles.diskWarnNote} role="note">
                  <strong>{tr("磁盘空间提示：", "Disk space note: ")}</strong>
                  {tr(
                    "开启 LLM 调用记录会保存每次完整的输入与输出日志，长期运行会占用较多的磁盘空间；仅查看 Token 消耗与费用无需开启此项。",
                    "Enabling LLM trace saves full input and output logs for every call and can consume significant disk space over long runs. Not required for viewing token usage and cost."
                  )}
                </p>
                <label className={styles.check}>
                  <input
                    name="skillMetrics"
                    type="checkbox"
                    checked={skillMetrics}
                    onChange={(event) => setSkillMetrics(event.currentTarget.checked)}
                  />
                  {tr(
                    "采集 Skill 调用与失败率统计指标（下次启动生效）",
                    "Collect Skill invocation and failure rate metrics (takes effect on next start)"
                  )}
                </label>
              </>
            ) : (
              <small className="muted">
                {tr(
                  "LLM 调试追踪与 Skill 异常指标可在「设置 → 开发者模式」开启后配置（当前已保存的状态保持不变）。",
                  "LLM Trace and Skill failure metrics can be configured after enabling Settings → Developer Mode (saved values remain unchanged)."
                )}
              </small>
            )}
          </div>
        </div>

        <div className={styles.settingsGroup}>
          <h3>{tr("情绪认知模块（Affect）", "Affect Module")}</h3>
          <div className="stack-sm">
            <label className={styles.check}>
              <input
                name="affectEnabled"
                type="checkbox"
                checked={affectEnabled}
                onChange={(event) => setAffectEnabled(event.currentTarget.checked)}
              />
              {tr(
                "启用情绪认知模块（默认关闭；关闭时不计算、不影响目标切换，下次启动生效）",
                "Enable Affect module (off by default; when off, no affect state is computed or used in goal switching; takes effect on next start)"
              )}
            </label>
          </div>
        </div>

        <div className={styles.settingsGroup}>
          <h3>{tr("动作前内心想法（Action Thought）", "Action Thought")}</h3>
          <div className="stack-sm">
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={actionThoughtEnabled}
                onChange={(event) => setActionThoughtEnabled(event.currentTarget.checked)}
              />
              {tr("启用独立 ", "Enable dedicated ")}
              <code>thought</code>
              {tr(" 字段（下次启动生效）", " field (takes effect on next start)")}
            </label>
            {actionThoughtEnabled && (
              <div className="form-grid">
                <label className="field">
                  <span>
                    {tr(
                      `最大字符数（${MIN_ACTION_THOUGHT_MAX_CHARS}–${MAX_ACTION_THOUGHT_MAX_CHARS}）`,
                      `Max Characters (${MIN_ACTION_THOUGHT_MAX_CHARS}–${MAX_ACTION_THOUGHT_MAX_CHARS})`
                    )}
                  </span>
                  <input
                    type="number"
                    min={MIN_ACTION_THOUGHT_MAX_CHARS}
                    max={MAX_ACTION_THOUGHT_MAX_CHARS}
                    step={1}
                    required
                    value={actionThoughtMaxChars}
                    onChange={(event) => setActionThoughtMaxChars(event.currentTarget.value)}
                  />
                </label>
                <label className="field">
                  <span>
                    {tr(
                      `中文 / 风格引导词（可选，最多 ${MAX_ACTION_THOUGHT_PROMPT_CHARS} 字）`,
                      `Style / Language Guidance (optional, max ${MAX_ACTION_THOUGHT_PROMPT_CHARS} chars)`
                    )}
                  </span>
                  <textarea
                    rows={2}
                    maxLength={MAX_ACTION_THOUGHT_PROMPT_CHARS}
                    value={actionThoughtGuidance}
                    onChange={(event) => setActionThoughtGuidance(event.currentTarget.value)}
                  />
                </label>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={actionThoughtEmitTextOnly}
                    onChange={(event) => setActionThoughtEmitTextOnly(event.currentTarget.checked)}
                  />
                  {tr(
                    "纯文本回复步也推送内心想法（关闭则仅推送独立 thought 字段）",
                    "Also emit thought on text-only steps (when off, only emits dedicated thought field)"
                  )}
                </label>
              </div>
            )}
          </div>
        </div>

        <div className={styles.settingsGroup}>
          <h3>
            {tr(
              "Session 守护（异常自动重连与重启）",
              "Session Supervision (Auto-Recovery)"
            )}
          </h3>
          <div className="stack-sm">
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={supervisionEnabled}
                onChange={(event) =>
                  setSupervisionEnabled(event.currentTarget.checked)
                }
              />
              {tr(
                "Session 因连接断开或运行错误退出时自动重连、重启（默认关闭）",
                "Automatically reconnect and restart when the Session exits due to disconnect or runtime error (off by default)"
              )}
            </label>
            {supervisionEnabled && (
              <div className="form-grid">
                <label className="field">
                  <span>
                    {tr("健康巡检间隔（秒，2–300）", "Health Check Interval (seconds, 2–300)")}
                  </span>
                  <input
                    type="number"
                    min={2}
                    max={300}
                    step={1}
                    required
                    value={supervisionHealthInterval}
                    onChange={(event) =>
                      setSupervisionHealthInterval(event.currentTarget.value)
                    }
                  />
                </label>
                <label className="field">
                  <span>
                    {tr("初始退避时长（秒，1–300）", "Initial Backoff (seconds, 1–300)")}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={300}
                    step={1}
                    required
                    value={supervisionInitialBackoff}
                    onChange={(event) =>
                      setSupervisionInitialBackoff(event.currentTarget.value)
                    }
                  />
                </label>
                <label className="field">
                  <span>
                    {tr("最大退避时长（秒，5–3600）", "Max Backoff (seconds, 5–3600)")}
                  </span>
                  <input
                    type="number"
                    min={5}
                    max={3600}
                    step={1}
                    required
                    value={supervisionMaxBackoff}
                    onChange={(event) =>
                      setSupervisionMaxBackoff(event.currentTarget.value)
                    }
                  />
                </label>
                <label className="field">
                  <span>
                    {tr(
                      "最大连续重试次数（0 表示不限，0–100）",
                      "Max Consecutive Attempts (0 for unlimited, 0–100)"
                    )}
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    required
                    value={supervisionMaxAttempts}
                    onChange={(event) =>
                      setSupervisionMaxAttempts(event.currentTarget.value)
                    }
                  />
                </label>
                <label className="field">
                  <span>
                    {tr("稳定运行重置时长（秒，10–3600）", "Stable Reset Duration (seconds, 10–3600)")}
                  </span>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    step={1}
                    required
                    value={supervisionStableReset}
                    onChange={(event) =>
                      setSupervisionStableReset(event.currentTarget.value)
                    }
                  />
                </label>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={supervisionRestartOnDriverLimit}
                    onChange={(event) =>
                      setSupervisionRestartOnDriverLimit(
                        event.currentTarget.checked
                      )
                    }
                  />
                  {tr(
                    "Driver 连续运行失败达到上限时也触发重启（默认关闭）",
                    "Also restart when consecutive Driver run failures hit the limit (off by default)"
                  )}
                </label>
              </div>
            )}
          </div>
        </div>

        {validationError !== "" && (
          <p className="note" role="alert">
            {validationError}
          </p>
        )}
        {notice !== "" && (
          <p className="note" data-tone="positive" role="status">
            {notice}
          </p>
        )}
        <ErrorNote error={action.error} />
      </form>
    </Modal>
  );
}
