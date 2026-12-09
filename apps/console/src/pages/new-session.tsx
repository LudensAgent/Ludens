import { useEffect, useRef, useState, type FormEvent } from "react";
import type {
  AgentProfileView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/console/api/errors";
import { useResource } from "@ludensagent/console/api/use-resource";
import { useConsole } from "@ludensagent/console/console-context";
import { tr, useLocale } from "@ludensagent/console/i18n";
import {
  initialConnectionValues,
  parseConnectionSchema,
  validateConnection,
  type ParsedConnectionSchema,
} from "@ludensagent/console/pages/connection-schema";
import {
  buildSessionSpec,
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
  sessionKeyError,
  splitNamespaces,
  validateActionThoughtDraft,
  validateSupervisionDraft,
  worldKeyError,
} from "@ludensagent/console/pages/session-draft";
import { newWriteKey, useAction } from "@ludensagent/console/pages/use-action";
import { IconArrowLeft, IconCheck, IconPlay, IconRefresh } from "@ludensagent/console/icons";
import { useToast } from "@ludensagent/console/toast";
import { Badge, PageHeader } from "@ludensagent/console/ui";
import styles from "./sessions.module.css";

const steps = ["档案与适配器", "连接与世界", "建议与上限", "确认"];

const RANDOM_ADJECTIVES = [
  "swift", "calm", "bright", "amber", "clear", "keen", "vivid", "wild", "crisp", "quiet",
  "bold", "steady", "silver", "sunny", "misty", "lunar", "cedar", "coral", "frost", "meadow",
] as const;

const RANDOM_NOUNS = [
  "fox", "pine", "brook", "ridge", "cove", "hawk", "moss", "spark", "vale", "otter",
  "peak", "fern", "crane", "flint", "grove", "lynx", "trail", "harbor", "comet", "stone",
] as const;

function randomSessionKey(): string {
  const adj = RANDOM_ADJECTIVES[Math.floor(Math.random() * RANDOM_ADJECTIVES.length)] ?? "swift";
  const noun = RANDOM_NOUNS[Math.floor(Math.random() * RANDOM_NOUNS.length)] ?? "fox";
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 3)
      : Math.random().toString(36).slice(2, 5);
  return `${adj}-${noun}-${suffix}`;
}

function randomWorldKey(): string {
  const noun = RANDOM_NOUNS[Math.floor(Math.random() * RANDOM_NOUNS.length)] ?? "vale";
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 4)
      : Math.random().toString(36).slice(2, 6);
  return `world-${noun}-${suffix}`;
}

function FieldError({
  id,
  message,
}: {
  readonly id?: string;
  readonly message: string | undefined;
}) {
  return message === undefined ? null : (
    <small className={styles.fieldError} id={id} role="alert">{message}</small>
  );
}

export function NewSessionPage() {
  useLocale();
  const { api, developerMode = false } = useConsole();
  const stepLabels = [
    tr("档案与适配器", "Profile & Adapter"),
    tr("连接与世界", "Connection & World"),
    tr("建议与上限", "Goals & Limits"),
    tr("确认", "Review"),
  ];
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [profileId, setProfileId] = useState("");
  const [packageId, setPackageId] = useState("");
  const [sessionKey, setSessionKey] = useState("");
  const [connectionValues, setConnectionValues] = useState<Record<string, string | boolean>>({});
  const [worldKey, setWorldKey] = useState("");
  const [objective, setObjective] = useState("");
  const [notes, setNotes] = useState("");
  const [maxRuns, setMaxRuns] = useState("120");
  const [maxTokens, setMaxTokens] = useState("");
  const [maxFailures, setMaxFailures] = useState("5");
  const [heartbeat, setHeartbeat] = useState("120");
  const [reflex, setReflex] = useState(false);
  const [llmTrace, setLlmTrace] = useState(false);
  const [skillMetrics, setSkillMetrics] = useState(false);
  const [affectEnabled, setAffectEnabled] = useState(false);
  const [actionThoughtEnabled, setActionThoughtEnabled] = useState(false);
  const [actionThoughtMaxChars, setActionThoughtMaxChars] = useState(
    String(DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS)
  );
  const [actionThoughtGuidance, setActionThoughtGuidance] = useState(
    DEFAULT_ACTION_THOUGHT_GUIDANCE
  );
  const [actionThoughtEmitTextOnly, setActionThoughtEmitTextOnly] = useState(false);
  const [supervisionEnabled, setSupervisionEnabled] = useState(false);
  const [supervisionHealthInterval, setSupervisionHealthInterval] = useState(
    String(DEFAULT_SUPERVISION_HEALTH_CHECK_SECONDS)
  );
  const [supervisionInitialBackoff, setSupervisionInitialBackoff] = useState(
    String(DEFAULT_SUPERVISION_INITIAL_BACKOFF_SECONDS)
  );
  const [supervisionMaxBackoff, setSupervisionMaxBackoff] = useState(
    String(DEFAULT_SUPERVISION_MAX_BACKOFF_SECONDS)
  );
  const [supervisionMaxAttempts, setSupervisionMaxAttempts] = useState(
    String(DEFAULT_SUPERVISION_MAX_ATTEMPTS)
  );
  const [supervisionStableReset, setSupervisionStableReset] = useState(
    String(DEFAULT_SUPERVISION_STABLE_RESET_SECONDS)
  );
  const [supervisionRestartOnDriverLimit, setSupervisionRestartOnDriverLimit] =
    useState(false);
  const [namespaces, setNamespaces] = useState("");
  const [schema, setSchema] = useState<ParsedConnectionSchema | undefined>(undefined);
  const [schemaError, setSchemaError] = useState<unknown>(undefined);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<SessionStateView | undefined>(undefined);
  const [started, setStarted] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<unknown>(undefined);
  const create = useAction();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const createKey = useRef<{ readonly fingerprint: string; readonly key: string } | undefined>(undefined);
  const [restoreError, setRestoreError] = useState<string | undefined>(undefined);
  const restoredKey = (() => {
    const query = window.location.hash.split("?", 2)[1] ?? "";
    const key = new URLSearchParams(query).get("created");
    return key !== null && key.length > 0 ? key : undefined;
  })();
  const [restoring, setRestoring] = useState(restoredKey !== undefined);
  const restoreAttempted = useRef(false);

  const profiles = useResource((signal) => api.listProfiles({ limit: 200 }, { signal }), []);
  const adapters = useResource((signal) => api.listAdapters({ limit: 200 }, { signal }), []);
  const profileList = profiles.data?.items ?? [];
  const allAdapters = adapters.data?.items ?? [];
  const enabled = allAdapters.filter((entry) => entry.state === "enabled");
  const profile: AgentProfileView | undefined =
    profileList.find((entry) => entry.profileId === profileId) ?? profileList[0];
  const adapter = enabled.find((entry) => entry.packageId === packageId) ?? enabled[0];
  const selectedProfileId = profileId || profile?.profileId || "";
  const selectedPackageId = packageId || adapter?.packageId || "";

  const connectionSchema = useResource(
    (signal) =>
      selectedPackageId === ""
        ? Promise.resolve(null)
        : api.connectionSchema(selectedPackageId, { signal }),
    [selectedPackageId]
  );
  const packageDetail = useResource(
    (signal) =>
      selectedPackageId === ""
        ? Promise.resolve(null)
        : api.getAdapter(selectedPackageId, { signal }),
    [selectedPackageId]
  );

  useEffect(() => {
    headingRef.current?.focus();
  }, [step]);

  useEffect(() => {
    if (
      restoredKey === undefined ||
      restoreAttempted.current ||
      created !== undefined
    ) {
      return;
    }
    restoreAttempted.current = true;
    let cancelled = false;
    api
      .getSession(restoredKey)
      .then((detail) => {
        if (cancelled) return;
        setCreated(detail.state);
        setSessionKey(detail.state.sessionKey);
        setPackageId(detail.state.packageId);
        setWorldKey(detail.state.worldKey);
        setStarted(detail.state.phase === "running");
        setRestoring(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRestoreError(describeApiError(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, created, restoredKey]);

  useEffect(() => {
    if (profileId === "" && profileList[0] !== undefined) {
      setProfileId(profileList[0].profileId);
      if (sessionKey === "") setSessionKey(randomSessionKey());
    }
  }, [profileId, profileList, sessionKey]);

  useEffect(() => {
    if (packageId === "" && enabled[0] !== undefined) {
      setPackageId(enabled[0].packageId);
    }
  }, [packageId, enabled]);

  useEffect(() => {
    setSchema(undefined);
    setSchemaError(undefined);
    setConnectionValues({});
    setNamespaces("");
    setErrors({});
  }, [selectedPackageId]);

  useEffect(() => {
    const data = connectionSchema.data;
    if (data === undefined || data === null || data.packageId !== selectedPackageId) return;
    try {
      const parsed = parseConnectionSchema(data.schema, data.secretFields);
      setSchema(parsed);
      setSchemaError(undefined);
      setConnectionValues(initialConnectionValues(parsed.fields));
    } catch (error) {
      setSchema(undefined);
      setSchemaError(error);
    }
  }, [connectionSchema.data, selectedPackageId]);

  const selectedDetail =
    packageDetail.data !== undefined &&
    packageDetail.data !== null &&
    packageDetail.data.packageId === selectedPackageId
      ? packageDetail.data
      : undefined;
  const skillNamespace = selectedDetail?.plan.ok
    ? selectedDetail.plan.plan.manifest.skillNamespace
    : undefined;
  useEffect(() => {
    if (skillNamespace !== undefined) setNamespaces(skillNamespace);
  }, [selectedPackageId, skillNamespace]);

  const validationFor = (target: number): Record<string, string> => {
    const next: Record<string, string> = {};
    if (target === 0) {
      if (profile === undefined) next.profile = "请选择 Agent 档案。";
      if (adapter === undefined) next.package = "请选择已启用的适配器。";
      const keyError = sessionKeyError(sessionKey);
      if (keyError !== undefined) next.sessionKey = keyError;
    }
    if (target === 1) {
      const worldError = worldKeyError(worldKey);
      if (worldError !== undefined) next.worldKey = worldError;
      if (schema === undefined) {
        next.schema = "连接参数尚未加载或无法解析。";
      } else {
        if (schema.unsupported.length > 0) {
          next.schema = `连接参数包含暂不支持的字段：${schema.unsupported.map((field) => field.key).join(", ")}。`;
        }
        const result = validateConnection(schema, connectionValues);
        for (const [key, message] of Object.entries(result.errors)) {
          next[`connection.${key}`] = message;
        }
      }
    }
    if (target === 2) {
      const runs = parseIntegerInput(maxRuns, { label: "每小时 Run 上限", minimum: 1 });
      if (runs.error !== undefined) next.maxRuns = runs.error;
      if (maxTokens.trim().length > 0) {
        const tokens = parseIntegerInput(maxTokens, { label: "每小时 token 上限", minimum: 1 });
        if (tokens.error !== undefined) next.maxTokens = tokens.error;
      }
      if (maxFailures.trim().length > 0) {
        const failures = parseIntegerInput(maxFailures, { label: "连续失败上限", minimum: 1 });
        if (failures.error !== undefined) next.maxFailures = failures.error;
      }
      const beat = parseIntegerInput(heartbeat, { label: "空闲心跳间隔", minimum: 0 });
      if (beat.error !== undefined) next.heartbeat = beat.error;
      if (splitNamespaces(namespaces).length === 0) {
        next.namespaces = "请至少填写一个 skill 命名空间。";
      }
      const thoughtCheck = validateActionThoughtDraft({
        enabled: actionThoughtEnabled,
        maxChars: actionThoughtMaxChars,
        promptGuidance: actionThoughtGuidance,
        emitOnTextOnlyStep: actionThoughtEmitTextOnly,
      });
      if (thoughtCheck.errors.maxChars !== undefined) {
        next.actionThoughtMaxChars = thoughtCheck.errors.maxChars;
      }
      if (thoughtCheck.errors.promptGuidance !== undefined) {
        next.actionThoughtGuidance = thoughtCheck.errors.promptGuidance;
      }
      const supervisionCheck = validateSupervisionDraft({
        enabled: supervisionEnabled,
        healthCheckIntervalSeconds: supervisionHealthInterval,
        initialBackoffSeconds: supervisionInitialBackoff,
        maxBackoffSeconds: supervisionMaxBackoff,
        maxAttempts: supervisionMaxAttempts,
        stableResetSeconds: supervisionStableReset,
        restartOnDriverLimit: supervisionRestartOnDriverLimit,
      });
      for (const [key, message] of Object.entries(supervisionCheck.errors)) {
        if (message !== undefined) {
          next[`supervision.${key}`] = message;
        }
      }
    }
    return next;
  };

  const validate = (target: number | "all"): Record<string, string> => {
    const targets = target === "all" ? [0, 1, 2] : [target];
    return targets.reduce<Record<string, string>>(
      (all, current) => ({ ...all, ...validationFor(current) }),
      {}
    );
  };

  const forward = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = validate(step);
    setErrors(next);
    if (Object.keys(next).length === 0) setStep(step + 1);
  };

  const spec = (
    selectedProfile: AgentProfileView,
    selectedAdapter: (typeof enabled)[number]
  ) => {
    const connection =
      schema === undefined ? {} : validateConnection(schema, connectionValues).value;
    const tokens = maxTokens.trim().length === 0 ? undefined : Number(maxTokens);
    const failures = maxFailures.trim().length === 0 ? undefined : Number(maxFailures);
    const thoughtDraft = validateActionThoughtDraft({
      enabled: actionThoughtEnabled,
      maxChars: actionThoughtMaxChars,
      promptGuidance: actionThoughtGuidance,
      emitOnTextOnlyStep: actionThoughtEmitTextOnly,
    });
    const supervisionDraft = validateSupervisionDraft({
      enabled: supervisionEnabled,
      healthCheckIntervalSeconds: supervisionHealthInterval,
      initialBackoffSeconds: supervisionInitialBackoff,
      maxBackoffSeconds: supervisionMaxBackoff,
      maxAttempts: supervisionMaxAttempts,
      stableResetSeconds: supervisionStableReset,
      restartOnDriverLimit: supervisionRestartOnDriverLimit,
    });
    return buildSessionSpec({
      sessionKey,
      profile: selectedProfile,
      packageId: selectedAdapter.packageId,
      connection,
      worldKey,
      objective,
      notes,
      maxRunsPerHour: Number(maxRuns),
      ...(tokens === undefined ? {} : { maxTokensPerHour: tokens }),
      ...(failures === undefined ? {} : { maxConsecutiveFailedRuns: failures }),
      idleHeartbeatSeconds: Number(heartbeat),
      reflexEnabled: reflex,
      ...(llmTrace ? { llmTrace: true } : {}),
      ...(skillMetrics ? { skillMetrics: true } : {}),
      ...(affectEnabled ? { affect: { enabled: true } } : {}),
      ...(actionThoughtEnabled && thoughtDraft.value !== undefined
        ? { actionThought: thoughtDraft.value }
        : {}),
      ...(supervisionEnabled && supervisionDraft.value !== undefined
        ? { supervision: supervisionDraft.value }
        : {}),
      allowedNamespaces: splitNamespaces(namespaces),
    });
  };

  const start = async (key: string) => {
    setStarting(true);
    setStartError(undefined);
    try {
      await api.startSession(key);
      setStarted(true);
      toast.push(`Session ${key} 已启动`, "positive");
    } catch (error) {
      // The start request may have been accepted before the response was
      // lost. Re-read the committed state before reporting a failure.
      try {
        const detail = await api.getSession(key);
        if (detail.state.phase === "running") {
          setStarted(true);
        } else {
          setStartError(error);
        }
      } catch {
        setStartError(error);
      }
    } finally {
      setStarting(false);
    }
  };

  const submit = async (shouldStart: boolean) => {
    if (profile === undefined || adapter === undefined) return;
    const next = validate("all");
    setErrors(next);
    if (Object.keys(next).length > 0) {
      const firstInvalid = [0, 1, 2].find(
        (target) => Object.keys(validationFor(target)).length > 0
      );
      setStep(firstInvalid ?? 0);
      return;
    }
    const payload = spec(profile, adapter);
    const fingerprint = JSON.stringify(payload);
    if (createKey.current?.fingerprint !== fingerprint) {
      createKey.current = { fingerprint, key: newWriteKey() };
    }
    const idempotencyKey = createKey.current.key;
    const state = await create.run(() =>
      api.createSession(payload, { idempotencyKey })
    );
    if (state === undefined) return;
    createKey.current = undefined;
    setCreated(state);
    setStarted(false);
    setStartError(undefined);
    toast.push(`Session ${state.sessionKey} 已创建`, "positive");
    window.history.replaceState(
      null,
      "",
      `#/sessions/new?created=${encodeURIComponent(state.sessionKey)}`
    );
    if (shouldStart) await start(state.sessionKey);
  };

  if (restoring) {
    return (
      <div className="stack">
        <a className={styles.back} href="#/sessions">
          <IconArrowLeft size={13} />
          <span>Session 列表</span>
        </a>
        <PageHeader title="正在恢复 Session" description={restoredKey} />
        <section className={`panel stack ${styles.wizard}`} aria-label="恢复结果">
          {restoreError === undefined ? (
            <p className="muted" role="status">正在读取已创建的 Session…</p>
          ) : (
            <>
              <p className="note" role="alert">{restoreError}</p>
              <button
                className="button"
                type="button"
                onClick={() => {
                  window.history.replaceState(null, "", "#/sessions/new");
                  setRestoring(false);
                  setRestoreError(undefined);
                }}
              >
                返回新建向导
              </button>
            </>
          )}
        </section>
      </div>
    );
  }

  if (created !== undefined) {
    return (
      <div className="stack">
        <a className={styles.back} href="#/sessions">
          <IconArrowLeft size={13} />
          <span>Session 列表</span>
        </a>
        <PageHeader title="Session 已创建" description={created.sessionKey} />
        <section className={`panel stack ${styles.wizard}`} aria-label="创建结果">
          <div className={styles.sectionHead}>
            <h2>{created.sessionKey}</h2>
            <Badge
              tone={started ? "positive" : startError === undefined ? "info" : "warning"}
              dot
            >
              {started ? "运行中" : startError === undefined ? created.phase : "启动失败"}
            </Badge>
          </div>
          <p className="muted">适配器 <code>{created.packageId}</code> · 世界 <code>{created.worldKey}</code></p>
          {!started && (
            <p className="note">
              创建成功不代表已经运行。
              {startError === undefined ? "" : "启动失败不会重复创建 Session，可重试启动。"}
            </p>
          )}
          {startError !== undefined && (
            <p className="note" role="alert">{describeApiError(startError)}</p>
          )}
          <div className="toolbar">
            {!started &&
            (created.phase === "created" ||
              created.phase === "failed" ||
              created.phase === "stopped") && (
              <button
                className="button primary"
                type="button"
                disabled={starting}
                onClick={() => void start(created.sessionKey)}
              >
                {starting ? "启动中…" : startError === undefined ? "启动 Session" : "重试启动"}
              </button>
            )}
            {!started &&
            created.phase !== "created" &&
            created.phase !== "failed" &&
            created.phase !== "stopped" && (
              <span className="muted">当前状态为 {created.phase}，请在 Session 页面处理。</span>
            )}
            <a className="button" href={`#/sessions/${encodeURIComponent(created.sessionKey)}`}>查看 Session</a>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="stack view-enter">
      <PageHeader
        eyebrow={
          <a className={styles.back} href="#/sessions">
            <IconArrowLeft size={13} />
            <span>{tr("Session 列表", "Sessions")}</span>
          </a>
        }
        title={tr("新建 Session", "New Session")}
        description={tr("选择档案、连接世界并设置运行约束。", "Choose a profile, configure connection & world, and set runtime limits.")}
      />
      <ol className={styles.steps} aria-label={tr("新建进度", "Creation Progress")}>
        {stepLabels.map((label, index) => (
          <li
            key={steps[index]}
            aria-current={index === step ? "step" : undefined}
            data-done={index < step ? "true" : undefined}
          >
            {index < step ? (
              <button
                type="button"
                onClick={() => {
                  setStep(index);
                  setErrors({});
                }}
              >
                <span><IconCheck size={12} /></span>
                {label}
              </button>
            ) : (
              <>
                <span>{index + 1}</span>
                {label}
              </>
            )}
          </li>
        ))}
      </ol>
      <form className={`panel stack ${styles.wizard}`} onSubmit={forward} autoComplete="off" noValidate>
        <h2 ref={headingRef} tabIndex={-1}>{stepLabels[step]}</h2>
        {step === 0 && (
          <div className="stack">
            {profiles.error !== undefined && <p className="note" role="alert">{describeApiError(profiles.error)}</p>}
            {adapters.error !== undefined && <p className="note" role="alert">{describeApiError(adapters.error)}</p>}
            {profiles.loading && profiles.data === undefined ? (
              <p className="muted" role="status">正在读取档案…</p>
            ) : profileList.length === 0 ? (
              <div className="stack">
                <p className="note">尚未创建档案。<a href="#/profiles/new">新建档案</a></p>
                <FieldError message={errors.profile} />
                <FieldError message={errors.package} />
              </div>
            ) : (
              <div className={styles.threeColGrid}>
                <label className="field">Agent 档案
                  <select
                    name="profile"
                    value={selectedProfileId}
                    onChange={(event) => {
                      const next = event.currentTarget.value;
                      setProfileId(next);
                      if (sessionKey === "") setSessionKey(randomSessionKey());
                    }}
                  >
                    {profileList.map((entry) => (
                      <option key={entry.profileId} value={entry.profileId}>
                        {entry.displayName} ({entry.profileId})
                      </option>
                    ))}
                  </select>
                  {profile !== undefined && (
                    <small className="muted">
                      每个 Session 独立隔离记忆、派生技能、世界模型与蓝图
                    </small>
                  )}
                  <FieldError message={errors.profile} />
                </label>
                <label className="field">适配器
                  <select
                    name="package"
                    value={selectedPackageId}
                    onChange={(event) => setPackageId(event.currentTarget.value)}
                  >
                    {enabled.length === 0 && <option value="">没有已启用的适配器</option>}
                    {allAdapters.map((entry) => (
                      <option
                        key={entry.packageId}
                        value={entry.packageId}
                        disabled={entry.state !== "enabled"}
                      >
                        {entry.gameId} · {entry.packageId} · {entry.packageVersion}
                        {entry.state === "enabled" ? "" : `（${entry.state}）`}
                      </option>
                    ))}
                  </select>
                  {enabled.length === 0 && (
                    <small className="muted">
                      请先<a href="#/adapters">在适配器页安装并启用一个游戏包</a>。
                    </small>
                  )}
                  <FieldError message={errors.package} />
                </label>
                <label className="field">Session 标识
                  <div className={styles.inputWithAction}>
                    <input
                      name="sessionKey"
                      required
                      value={sessionKey}
                      aria-invalid={errors.sessionKey !== undefined}
                      aria-describedby={errors.sessionKey === undefined ? undefined : "session-key-error"}
                      onChange={(event) => setSessionKey(event.currentTarget.value)}
                      placeholder="swift-fox-a1b"
                    />
                    <button
                      type="button"
                      className="button sm"
                      aria-label="随机生成 Session 名称"
                      onClick={() => {
                        setSessionKey(randomSessionKey());
                        setErrors((prev) => {
                          if (prev.sessionKey === undefined) return prev;
                          const { sessionKey: _removed, ...rest } = prev;
                          return rest;
                        });
                      }}
                    >
                      <IconRefresh size={13} />
                      <span>随机</span>
                    </button>
                  </div>
                  <small className="muted">唯一标识；可手动输入或点击「随机」生成。</small>
                  <FieldError id="session-key-error" message={errors.sessionKey} />
                </label>
              </div>
            )}
          </div>
        )}
        {step === 1 && (() => {
          const allFields = schema?.fields ?? [];
          const requiredInputs = allFields.filter((f) => f.required && f.type !== "boolean");
          const optionalInputs = allFields.filter((f) => !f.required && f.type !== "boolean");
          const booleanFields = allFields.filter((f) => f.type === "boolean");
          const primaryInputs = requiredInputs.length > 0 ? requiredInputs : optionalInputs;
          const secondaryInputs = requiredInputs.length > 0 ? optionalInputs : [];

          const renderInputField = (field: (typeof allFields)[number]) => {
            const error = errors[`connection.${field.key}`];
            return (
              <label className="field" key={field.key}>
                <span className={styles.fieldLabelRow}>
                  {field.label}{field.required ? " *" : ""}
                </span>
                {field.type === "enum" ? (
                  <select
                    name={field.key}
                    aria-invalid={error !== undefined}
                    aria-describedby={error === undefined ? undefined : `${field.key}-error`}
                    value={String(connectionValues[field.key] ?? "")}
                    onChange={(event) => setConnectionValues({
                      ...connectionValues,
                      [field.key]: event.currentTarget.value,
                    })}
                  >
                    {!field.required && <option value="">未设置</option>}
                    {(field.enumValues ?? []).map((value) => (
                      <option key={String(value)} value={String(value)}>{String(value)}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    name={field.key}
                    type={field.type === "string" ? (field.secret ? "password" : "text") : "number"}
                    aria-invalid={error !== undefined}
                    aria-describedby={error === undefined ? undefined : `${field.key}-error`}
                    step={field.type === "integer" ? 1 : field.type === "number" ? "any" : undefined}
                    min={field.minimum}
                    max={field.maximum}
                    value={String(connectionValues[field.key] ?? "")}
                    autoComplete={field.secret ? "new-password" : "off"}
                    onChange={(event) => setConnectionValues({
                      ...connectionValues,
                      [field.key]: event.currentTarget.value,
                    })}
                  />
                )}
                {field.description !== undefined && <small className="muted">{field.description}</small>}
                <FieldError id={`${field.key}-error`} message={error} />
              </label>
            );
          };

          return (
          <div className="stack">
            <div className={styles.connectionColumns}>
              <section className={styles.subCard} aria-label="适配器连接参数">
                <div className={styles.subCardTitle}>
                  <h3>适配器连接参数</h3>
                  {requiredInputs.length > 0 && (
                    <Badge tone="info">必填 {requiredInputs.length} 项</Badge>
                  )}
                </div>
                {connectionSchema.loading ? (
                  <p className="muted" role="status">正在读取连接参数…</p>
                ) : connectionSchema.error !== undefined ? (
                  <>
                    <p className="note" role="alert">{describeApiError(connectionSchema.error)}</p>
                    <button className="button sm" type="button" onClick={connectionSchema.reload}>重试</button>
                  </>
                ) : schemaError !== undefined ? (
                  <>
                    <p className="note" role="alert">{describeApiError(schemaError)}</p>
                    <button className="button sm" type="button" onClick={connectionSchema.reload}>重试</button>
                  </>
                ) : schema === undefined || primaryInputs.length === 0 ? (
                  <p className="muted">该适配器没有声明必填连接参数。</p>
                ) : (
                  <div className="form-grid">
                    {primaryInputs.map(renderInputField)}
                  </div>
                )}
                {schema !== undefined && schema.unsupported.length > 0 && (
                  <p className="note" role="alert">
                    以下连接字段类型暂不支持：
                    {schema.unsupported.map((field) => `${field.key} (${field.type})`).join(", ")}。
                  </p>
                )}
              </section>

              <section className={styles.subCard} aria-label="世界标识与附加选项">
                <div className={styles.subCardTitle}>
                  <h3>世界标识与附加选项</h3>
                  <Badge>独立记忆分区</Badge>
                </div>
                <label className="field">
                  <span>世界标识</span>
                  <small className="muted">
                    用于区分不同的游戏世界或存档（仅支持字母、数字、点、下划线和短横线），可直接点「随机」生成。当前暂不支持跨存档、跨游戏共用同一世界标识，请为每个存档使用独立标识，切勿混用。
                  </small>
                  <div className={styles.inputWithAction}>
                    <input
                      name="worldKey"
                      required
                      value={worldKey}
                      aria-invalid={errors.worldKey !== undefined}
                      aria-describedby={errors.worldKey === undefined ? undefined : "world-key-error"}
                      onChange={(event) => setWorldKey(event.currentTarget.value)}
                      placeholder="world-vale-01"
                    />
                    <button
                      type="button"
                      className="button sm"
                      aria-label="随机生成世界标识"
                      onClick={() => {
                        setWorldKey(randomWorldKey());
                        setErrors((prev) => {
                          if (prev.worldKey === undefined) return prev;
                          const { worldKey: _removed, ...rest } = prev;
                          return rest;
                        });
                      }}
                    >
                      <IconRefresh size={13} />
                      <span>随机</span>
                    </button>
                  </div>
                  <FieldError id="world-key-error" message={errors.worldKey} />
                </label>

                {booleanFields.length > 0 && (
                  <div className={styles.toggleRow}>
                    {booleanFields.map((field) => {
                      const error = errors[`connection.${field.key}`];
                      return (
                        <label className={styles.check} key={field.key}>
                          <input
                            name={field.key}
                            type="checkbox"
                            checked={connectionValues[field.key] === true}
                            onChange={(event) => setConnectionValues({
                              ...connectionValues,
                              [field.key]: event.currentTarget.checked,
                            })}
                          />
                          <span>{field.label}{field.required ? " *" : ""}</span>
                          <FieldError message={error} />
                        </label>
                      );
                    })}
                  </div>
                )}

                {secondaryInputs.length > 0 && (
                  <div className="form-grid">
                    {secondaryInputs.map(renderInputField)}
                  </div>
                )}
              </section>
            </div>
            <FieldError message={errors.schema} />
          </div>
          );
        })()}
        {step === 2 && (
          <div className="stack">
            <div className="form-grid">
              <label className="field">初始目标（可选）
                <textarea
                  name="objective"
                  rows={2}
                  value={objective}
                  onChange={(event) => setObjective(event.currentTarget.value)}
                />
                <small className="muted">这是给 Agent 的建议，它可以采纳、修改或放弃。</small>
              </label>
              <label className="field">备注（可选）
                <textarea
                  name="notes"
                  rows={2}
                  value={notes}
                  onChange={(event) => setNotes(event.currentTarget.value)}
                />
              </label>
            </div>
            <div className={styles.autoFormGrid}>
              <label className="field">每小时 Run 上限
                <input name="maxRuns" type="number" min={1} step={1} required value={maxRuns} onChange={(event) => setMaxRuns(event.currentTarget.value)} />
                <FieldError message={errors.maxRuns} />
              </label>
              <label className="field">每小时 token 上限（可选）
                <input name="maxTokens" type="number" min={1} step={1} value={maxTokens} onChange={(event) => setMaxTokens(event.currentTarget.value)} />
                <small className="muted">留空表示不设部署级上限。</small>
                <FieldError message={errors.maxTokens} />
              </label>
              <label className="field">连续失败上限（可选）
                <input name="maxFailures" type="number" min={1} step={1} value={maxFailures} onChange={(event) => setMaxFailures(event.currentTarget.value)} />
                <FieldError message={errors.maxFailures} />
              </label>
              <label className="field">空闲心跳间隔（秒）
                <input name="heartbeat" type="number" min={0} step={1} required value={heartbeat} onChange={(event) => setHeartbeat(event.currentTarget.value)} />
                <small className="muted">0 表示关闭心跳。</small>
                <FieldError message={errors.heartbeat} />
              </label>
              <label className="field">skill 命名空间授权
                <input name="namespaces" required value={namespaces} onChange={(event) => setNamespaces(event.currentTarget.value)} placeholder="gridworld" />
                <small className="muted">逗号分隔；默认为所选包的 skill namespace。</small>
                {selectedDetail !== undefined && skillNamespace === undefined && (
                  <small className="muted">无法从包 manifest 读取默认命名空间，请手动填写。</small>
                )}
                <FieldError message={errors.namespaces} />
              </label>
            </div>
            <label className={styles.check}>
              <input type="checkbox" checked={reflex} onChange={(event) => setReflex(event.currentTarget.checked)} />
              允许 Agent 登记常备响应（默认关闭）
            </label>
            {developerMode ? (
              <>
                <label className={styles.check}>
                  <input type="checkbox" checked={llmTrace} onChange={(event) => setLlmTrace(event.currentTarget.checked)} />
                  记录 LLM 输入/输出调试文件（开发者模式，默认关闭；仅操作员本地可读）
                </label>
                <p className={styles.diskWarnNote} role="note">
                  <strong>磁盘空间提示：</strong>开启 LLM 调用记录会保存每次完整的请求提示词与模型回复，长期运行会占用较多的磁盘空间；如果仅需查看 Token 消耗与费用，无需开启此项。
                </p>
                <label className={styles.check}>
                  <input
                    name="skillMetrics"
                    type="checkbox"
                    checked={skillMetrics}
                    onChange={(event) => setSkillMetrics(event.currentTarget.checked)}
                  />
                  采集 Skill 调用与失败率统计指标（开发者模式，默认关闭；仅操作员本地可读）
                </label>
              </>
            ) : (
              <small className="muted">
                LLM 调用调试记录与 Skill 异常统计属于开发者模式配置；普通运行默认自动统计 Token 与费用（不占磁盘空间），如需深入调试可在「设置 → 开发者模式」开启。
              </small>
            )}
            <label className={styles.check}>
              <input
                name="affectEnabled"
                type="checkbox"
                checked={affectEnabled}
                onChange={(event) => setAffectEnabled(event.currentTarget.checked)}
              />
              启用情绪认知模块（Affect，默认关闭；关闭时不计算、不影响目标切换）
            </label>
            <label className={styles.check}>
              <input
                name="actionThoughtEnabled"
                type="checkbox"
                checked={actionThoughtEnabled}
                onChange={(event) => setActionThoughtEnabled(event.currentTarget.checked)}
              />
              启用动作前内心想法（独立 <code>thought</code> 字段，默认关闭）
            </label>
            {actionThoughtEnabled && (
              <div className="form-grid">
                <label className="field">内心想法最大字符数
                  <input
                    name="actionThoughtMaxChars"
                    type="number"
                    min={MIN_ACTION_THOUGHT_MAX_CHARS}
                    max={MAX_ACTION_THOUGHT_MAX_CHARS}
                    step={1}
                    required
                    value={actionThoughtMaxChars}
                    onChange={(event) => setActionThoughtMaxChars(event.currentTarget.value)}
                  />
                  <small className="muted">
                    范围 {MIN_ACTION_THOUGHT_MAX_CHARS}–{MAX_ACTION_THOUGHT_MAX_CHARS}，推荐 100（中文一句完整独白）。
                  </small>
                  <FieldError message={errors.actionThoughtMaxChars} />
                </label>
                <label className="field">中文 / 风格引导词（可选，最多 {MAX_ACTION_THOUGHT_PROMPT_CHARS} 字）
                  <textarea
                    name="actionThoughtGuidance"
                    rows={2}
                    maxLength={MAX_ACTION_THOUGHT_PROMPT_CHARS}
                    value={actionThoughtGuidance}
                    onChange={(event) => setActionThoughtGuidance(event.currentTarget.value)}
                  />
                  <small className="muted">追加到稳定系统提示中，不破坏前缀缓存；留空仅使用默认规则。</small>
                  <FieldError message={errors.actionThoughtGuidance} />
                </label>
                <label className={styles.check}>
                  <input
                    name="actionThoughtEmitTextOnly"
                    type="checkbox"
                    checked={actionThoughtEmitTextOnly}
                    onChange={(event) => setActionThoughtEmitTextOnly(event.currentTarget.checked)}
                  />
                  纯文本回复步也推送内心想法（关闭则仅推送独立 thought 字段）
                </label>
              </div>
            )}
            <label className={styles.check}>
              <input
                name="supervisionEnabled"
                type="checkbox"
                checked={supervisionEnabled}
                onChange={(event) =>
                  setSupervisionEnabled(event.currentTarget.checked)
                }
              />
              启用 Session 守护：因连接断开或运行错误退出时自动重连与重启（默认关闭）
            </label>
            {supervisionEnabled && (
              <div className="form-grid">
                <label className="field">健康巡检间隔（秒）
                  <input
                    name="supervisionHealthInterval"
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
                  <FieldError message={errors["supervision.healthCheckIntervalSeconds"]} />
                </label>
                <label className="field">初始退避时长（秒）
                  <input
                    name="supervisionInitialBackoff"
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
                  <FieldError message={errors["supervision.initialBackoffSeconds"]} />
                </label>
                <label className="field">最大退避时长（秒）
                  <input
                    name="supervisionMaxBackoff"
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
                  <FieldError message={errors["supervision.maxBackoffSeconds"]} />
                </label>
                <label className="field">最大连续重试次数（0 为不限）
                  <input
                    name="supervisionMaxAttempts"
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
                  <FieldError message={errors["supervision.maxAttempts"]} />
                </label>
                <label className="field">稳定运行重置时长（秒）
                  <input
                    name="supervisionStableReset"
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
                  <FieldError message={errors["supervision.stableResetSeconds"]} />
                </label>
                <label className={styles.check}>
                  <input
                    name="supervisionRestartOnDriverLimit"
                    type="checkbox"
                    checked={supervisionRestartOnDriverLimit}
                    onChange={(event) =>
                      setSupervisionRestartOnDriverLimit(
                        event.currentTarget.checked
                      )
                    }
                  />
                  Driver 连续失败达到上限时也触发自动重启（默认关闭）
                </label>
              </div>
            )}
          </div>
        )}
        {step === 3 && profile !== undefined && adapter !== undefined && (
          <>
            <dl className={styles.facts}>
              <dt>档案</dt><dd><code>{profile.profileId}</code> · revision {profile.revision}</dd>
              <dt>适配器</dt><dd><code>{adapter.packageId}</code> · {adapter.packageVersion}</dd>
              <dt>Session 标识</dt><dd><code>{sessionKey}</code></dd>
              <dt>世界标识</dt><dd><code>{worldKey}</code></dd>
              <dt>记忆与状态隔离</dt><dd>独立会话（<code>{sessionKey}</code>）</dd>
              <dt>初始目标</dt><dd>{objective.trim() || "未填写"}</dd>
              <dt>备注</dt><dd>{notes.trim() || "未填写"}</dd>
              <dt>Run / token / 失败上限</dt>
              <dd className="mono">{maxRuns} / {maxTokens.trim() || "不设"} / {maxFailures.trim() || "不设"}</dd>
              <dt>空闲心跳</dt><dd className="mono">{heartbeat} 秒{heartbeat === "0" ? "（关闭）" : ""}</dd>
              <dt>常备响应</dt><dd>{reflex ? "允许登记" : "关闭"}</dd>
              {(developerMode || llmTrace) && (
                <>
                  <dt>LLM 调试记录</dt>
                  <dd>{llmTrace ? "开启（将占用较多磁盘空间）" : "关闭"}</dd>
                </>
              )}
              {(developerMode || skillMetrics) && (
                <>
                  <dt>Skill 失败率指标</dt>
                  <dd>{skillMetrics ? "开启" : "关闭"}</dd>
                </>
              )}
              <dt>情绪认知模块（Affect）</dt><dd>{affectEnabled ? "开启" : "关闭"}</dd>
              <dt>动作前内心想法</dt>
              <dd>
                {actionThoughtEnabled
                  ? `开启（≤ ${actionThoughtMaxChars} 字${actionThoughtEmitTextOnly ? " · 含纯文本步" : " · 仅独立 thought 字段"}）`
                  : "关闭"}
              </dd>
              <dt>异常自动重连/重启</dt>
              <dd>
                {supervisionEnabled
                  ? `开启（巡检 ${supervisionHealthInterval}s · 退避 ${supervisionInitialBackoff}–${supervisionMaxBackoff}s · 上限 ${supervisionMaxAttempts === "0" ? "不限" : `${supervisionMaxAttempts} 次`}）`
                  : "关闭"}
              </dd>
              <dt>skill 授权</dt><dd>{splitNamespaces(namespaces).join(" · ") || "—"}</dd>
              <dt>连接参数</dt>
              <dd>
                {schema?.fields.map((field) =>
                  `${field.label}：${
                    field.secret
                      ? String(connectionValues[field.key] ?? "").length > 0
                        ? "已填写"
                        : "未填写"
                      : field.type === "boolean"
                        ? connectionValues[field.key] === true ? "是" : "否"
                        : String(connectionValues[field.key] ?? "") || "未设置"
                  }`
                ).join(" · ") || "无"}
              </dd>
            </dl>
            <p className="note">创建 Session 与启动是两个独立请求；创建成功但启动失败时可以重试启动，不会重复创建。</p>
            <FieldError message={errors.sessionKey} />
            {create.error !== undefined && (
              <p className="note" role="alert">{describeApiError(create.error)}</p>
            )}
          </>
        )}
        <div className="toolbar">
          {step > 0 && (
            <button className="button" type="button" onClick={() => { setStep(step - 1); setErrors({}); }}>
              上一步
            </button>
          )}
          {step < steps.length - 1 ? (
            <button className="button primary" type="submit">下一步</button>
          ) : (
            <>
              <button className="button" type="button" disabled={create.busy} onClick={() => void submit(false)}>
                {create.busy ? "创建中…" : "仅创建"}
              </button>
              <button className="button primary" type="button" disabled={create.busy} onClick={() => void submit(true)}>
                <IconPlay size={13} />
                <span>{create.busy ? "创建中…" : "创建并启动"}</span>
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
