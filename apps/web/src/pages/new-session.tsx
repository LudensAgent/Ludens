import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  AgentProfileView,
  CatalogEntryView,
  SessionStateView,
} from "@ludensagent/control-plane/api-types";
import { describeApiError } from "@ludensagent/web/api/errors";
import { useResource } from "@ludensagent/web/api/use-resource";
import { useConsole } from "@ludensagent/web/console-context";
import { tr, useLocale } from "@ludensagent/web/i18n";
import {
  initialConnectionValues,
  parseConnectionSchema,
  validateConnection,
  type ParsedConnectionSchema,
} from "@ludensagent/web/pages/connection-schema";
import {
  buildSessionSpec,
  getDefaultActionThoughtGuidance,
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
} from "@ludensagent/web/pages/session-draft";
import { newWriteKey, useAction } from "@ludensagent/web/pages/use-action";
import { IconArrowLeft, IconCheck, IconPlay, IconRefresh } from "@ludensagent/web/icons";
import { useToast } from "@ludensagent/web/toast";
import { Badge, PageHeader } from "@ludensagent/web/ui";
import styles from "./sessions.module.css";

const STEP_KEYS = ["profile-adapter", "connection-world", "goals-limits", "review"] as const;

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

function compareSemverDesc(a: string, b: string): number {
  const re = /^(\d+)\.(\d+)\.(\d+)/;
  const pa = re.exec(a);
  const pb = re.exec(b);
  if (pa === null || pb === null) return b.localeCompare(a);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(pb[i]) - Number(pa[i]);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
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
  const [adapterVersion, setAdapterVersion] = useState("");
  const [sessionKey, setSessionKey] = useState("");
  const [connectionValues, setConnectionValues] = useState<Record<string, string | boolean>>({});
  const [worldKey, setWorldKey] = useState("");
  const [objective, setObjective] = useState("");
  const [notes, setNotes] = useState("");
  const [maxRuns, setMaxRuns] = useState("120");
  const [maxTokens, setMaxTokens] = useState("");
  const [maxFailures, setMaxFailures] = useState("5");
  const [heartbeat, setHeartbeat] = useState("120");
  const [reflex, setReflex] = useState(true);
  const [llmTrace, setLlmTrace] = useState(false);
  const [skillMetrics, setSkillMetrics] = useState(false);
  const [affectEnabled, setAffectEnabled] = useState(false);
  const [actionThoughtEnabled, setActionThoughtEnabled] = useState(false);
  const [actionThoughtMaxChars, setActionThoughtMaxChars] = useState(
    String(DEFAULT_UI_ACTION_THOUGHT_MAX_CHARS)
  );
  const [actionThoughtGuidance, setActionThoughtGuidance] = useState(
    () => getDefaultActionThoughtGuidance()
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
  const enabled = useMemo(
    () => allAdapters.filter((entry) => entry.state === "enabled"),
    [allAdapters]
  );

  // Group adapters by packageId so the primary dropdown lists one entry per game,
  // silently picking the default (or newest enabled) version slot.
  const adapterGroups = useMemo(() => {
    const map = new Map<string, CatalogEntryView[]>();
    for (const entry of allAdapters) {
      const list = map.get(entry.packageId) ?? [];
      list.push(entry);
      map.set(entry.packageId, list);
    }
    return [...map.entries()].map(([pkgId, versions]) => {
      const sorted = [...versions].sort((a, b) =>
        compareSemverDesc(a.packageVersion, b.packageVersion)
      );
      const enabledVersions = sorted.filter((v) => v.state === "enabled");
      const defaultEntry =
        enabledVersions.find((v) => v.isDefault === true) ??
        enabledVersions[0] ??
        sorted[0]!;
      return {
        packageId: pkgId,
        gameId: defaultEntry.gameId,
        versions: sorted,
        enabledVersions,
        defaultEntry,
        hasEnabled: enabledVersions.length > 0,
      };
    });
  }, [allAdapters]);

  const profile: AgentProfileView | undefined =
    profileList.find((entry) => entry.profileId === profileId) ?? profileList[0];
  const selectedGroup =
    adapterGroups.find((group) => group.packageId === packageId && group.hasEnabled) ??
    adapterGroups.find((group) => group.hasEnabled);
  const selectedPackageId = packageId || selectedGroup?.packageId || "";
  const enabledVersionsForSelected = selectedGroup?.enabledVersions ?? [];
  const adapter =
    enabledVersionsForSelected.find((entry) => entry.packageVersion === adapterVersion) ??
    selectedGroup?.defaultEntry;
  const selectedAdapterVersion = adapter?.packageVersion ?? "";
  const versionParam =
    enabledVersionsForSelected.length > 1 && selectedAdapterVersion !== ""
      ? selectedAdapterVersion
      : undefined;
  const selectedProfileId = profileId || profile?.profileId || "";

  const connectionSchema = useResource(
    (signal) =>
      selectedPackageId === ""
        ? Promise.resolve(null)
        : api.connectionSchema(selectedPackageId, {
            signal,
            ...(versionParam === undefined ? {} : { version: versionParam }),
          }),
    [selectedPackageId, versionParam]
  );
  const packageDetail = useResource(
    (signal) =>
      selectedPackageId === ""
        ? Promise.resolve(null)
        : api.getAdapter(selectedPackageId, {
            signal,
            ...(versionParam === undefined ? {} : { version: versionParam }),
          }),
    [selectedPackageId, versionParam]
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
    if (packageId === "" && selectedGroup !== undefined) {
      setPackageId(selectedGroup.packageId);
      setAdapterVersion(selectedGroup.defaultEntry.packageVersion);
    }
  }, [packageId, selectedGroup]);

  useEffect(() => {
    setSchema(undefined);
    setSchemaError(undefined);
    setConnectionValues({});
    setNamespaces("");
    setErrors({});
  }, [selectedPackageId, versionParam]);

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
      if (profile === undefined) next.profile = tr("请选择 Agent 档案。", "Please select an Agent Profile.");
      if (adapter === undefined) next.package = tr("请选择已启用的适配器。", "Please select an enabled adapter.");
      const keyError = sessionKeyError(sessionKey);
      if (keyError !== undefined) next.sessionKey = keyError;
    }
    if (target === 1) {
      const worldError = worldKeyError(worldKey);
      if (worldError !== undefined) next.worldKey = worldError;
      if (schema === undefined) {
        next.schema = tr("连接参数尚未加载或无法解析。", "Connection parameters have not loaded or could not be parsed.");
      } else {
        if (schema.unsupported.length > 0) {
          const unsupportedList = schema.unsupported.map((field) => field.key).join(", ");
          next.schema = tr(
            `连接参数包含暂不支持的字段：${unsupportedList}。`,
            `Connection parameters contain unsupported fields: ${unsupportedList}.`
          );
        }
        const result = validateConnection(schema, connectionValues);
        for (const [key, message] of Object.entries(result.errors)) {
          next[`connection.${key}`] = message;
        }
      }
    }
    if (target === 2) {
      const runs = parseIntegerInput(maxRuns, { label: tr("每小时 Run 上限", "Max Runs per Hour"), minimum: 1 });
      if (runs.error !== undefined) next.maxRuns = runs.error;
      if (maxTokens.trim().length > 0) {
        const tokens = parseIntegerInput(maxTokens, { label: tr("每小时 token 上限", "Max Tokens per Hour"), minimum: 1 });
        if (tokens.error !== undefined) next.maxTokens = tokens.error;
      }
      if (maxFailures.trim().length > 0) {
        const failures = parseIntegerInput(maxFailures, { label: tr("连续失败上限", "Max Consecutive Failures"), minimum: 1 });
        if (failures.error !== undefined) next.maxFailures = failures.error;
      }
      const beat = parseIntegerInput(heartbeat, { label: tr("空闲心跳间隔", "Idle Heartbeat Interval"), minimum: 0 });
      if (beat.error !== undefined) next.heartbeat = beat.error;
      if (splitNamespaces(namespaces).length === 0) {
        next.namespaces = tr("请至少填写一个 skill 命名空间。", "Please enter at least one skill namespace.");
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
      adapterVersion: selectedAdapter.packageVersion,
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
      toast.push(tr(`Session ${key} 已启动`, `Session ${key} started`), "positive");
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
    toast.push(tr(`Session ${state.sessionKey} 已创建`, `Session ${state.sessionKey} created`), "positive");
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
          <span>{tr("Session 列表", "Sessions")}</span>
        </a>
        <PageHeader title={tr("正在恢复 Session", "Restoring Session")} description={restoredKey} />
        <section className={`panel stack ${styles.wizard}`} aria-label={tr("恢复结果", "Restore Result")}>
          {restoreError === undefined ? (
            <p className="muted" role="status">{tr("正在读取已创建的 Session…", "Loading created Session…")}</p>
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
                {tr("返回新建向导", "Back to New Session Wizard")}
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
          <span>{tr("Session 列表", "Sessions")}</span>
        </a>
        <PageHeader title={tr("Session 已创建", "Session Created")} description={created.sessionKey} />
        <section className={`panel stack ${styles.wizard}`} aria-label={tr("创建结果", "Creation Result")}>
          <div className={styles.sectionHead}>
            <h2>{created.sessionKey}</h2>
            <Badge
              tone={started ? "positive" : startError === undefined ? "info" : "warning"}
              dot
            >
              {started ? tr("运行中", "Running") : startError === undefined ? created.phase : tr("启动失败", "Start Failed")}
            </Badge>
          </div>
          <p className="muted">
            {tr("适配器", "Adapter")} <code>{created.packageId}</code> · {tr("世界", "World")} <code>{created.worldKey}</code>
          </p>
          {!started && (
            <p className="note">
              {tr("创建成功不代表已经运行。", "Creation does not automatically start the Session.")}
              {startError === undefined
                ? ""
                : tr("启动失败不会重复创建 Session，可重试启动。", "A failed start will not duplicate the Session; you can retry starting it.")}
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
                {starting
                  ? tr("启动中…", "Starting…")
                  : startError === undefined
                    ? tr("启动 Session", "Start Session")
                    : tr("重试启动", "Retry Start")}
              </button>
            )}
            {!started &&
            created.phase !== "created" &&
            created.phase !== "failed" &&
            created.phase !== "stopped" && (
              <span className="muted">
                {tr(
                  `当前状态为 ${created.phase}，请在 Session 页面处理。`,
                  `Current phase is ${created.phase}; manage it on the Session page.`
                )}
              </span>
            )}
            <a className="button" href={`#/sessions/${encodeURIComponent(created.sessionKey)}`}>
              {tr("查看 Session", "View Session")}
            </a>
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
            key={STEP_KEYS[index]}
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
              <p className="muted" role="status">{tr("正在读取档案…", "Loading profiles…")}</p>
            ) : profileList.length === 0 ? (
              <div className="stack">
                <p className="note">
                  {tr("尚未创建档案。", "No profiles created yet.")}
                  <a href="#/profiles/new">{tr("新建档案", "New Profile")}</a>
                </p>
                <FieldError message={errors.profile} />
                <FieldError message={errors.package} />
              </div>
            ) : (
              <div className={styles.threeColGrid}>
                <label className="field">{tr("Agent 档案", "Agent Profile")}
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
                      {tr(
                        "每个 Session 独立隔离记忆、派生技能、世界模型与蓝图",
                        "Each Session isolates its memory, learned skills, world model, and blueprints"
                      )}
                    </small>
                  )}
                  <FieldError message={errors.profile} />
                </label>
                <label className="field">{tr("适配器", "Adapter")}
                  <select
                    name="package"
                    value={selectedPackageId}
                    onChange={(event) => {
                      const nextPkg = event.currentTarget.value;
                      setPackageId(nextPkg);
                      const group = adapterGroups.find((g) => g.packageId === nextPkg);
                      setAdapterVersion(group?.defaultEntry.packageVersion ?? "");
                    }}
                  >
                    {enabled.length === 0 && <option value="">{tr("没有已启用的适配器", "No enabled adapters")}</option>}
                    {adapterGroups.map((group) => (
                      <option
                        key={group.packageId}
                        value={group.packageId}
                        disabled={!group.hasEnabled}
                      >
                        {group.gameId} · {group.packageId} · {group.defaultEntry.packageVersion}
                        {group.hasEnabled ? "" : tr(`（${group.defaultEntry.state}）`, ` (${group.defaultEntry.state})`)}
                      </option>
                    ))}
                  </select>
                  {enabledVersionsForSelected.length > 1 && (
                    <details className={styles.historicalVersionDetails}>
                      <summary>
                        {tr(
                          `选择历史版本（当前使用 v${selectedAdapterVersion}）`,
                          `Select another version (using v${selectedAdapterVersion})`
                        )}
                      </summary>
                      <select
                        name="adapterVersion"
                        aria-label={tr("适配器版本", "Adapter version")}
                        value={selectedAdapterVersion}
                        onChange={(event) => setAdapterVersion(event.currentTarget.value)}
                      >
                        {enabledVersionsForSelected.map((entry) => (
                          <option key={entry.packageVersion} value={entry.packageVersion}>
                            v{entry.packageVersion}
                            {entry.isDefault === true ? tr("（默认）", " (default)") : ""}
                          </option>
                        ))}
                      </select>
                    </details>
                  )}
                  {enabled.length === 0 && (
                    <small className="muted">
                      {tr("请先", "Please ")}
                      <a href="#/adapters">{tr("在适配器页安装并启用一个游戏包", "install and enable a game package on the Adapters page")}</a>
                      {tr("。", " first.")}
                    </small>
                  )}
                  <FieldError message={errors.package} />
                </label>
                <label className="field">{tr("Session 标识", "Session ID")}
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
                      aria-label={tr("随机生成 Session 名称", "Randomize Session ID")}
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
                      <span>{tr("随机", "Randomize")}</span>
                    </button>
                  </div>
                  <small className="muted">
                    {tr(
                      "唯一标识；可手动输入或点击「随机」生成。",
                      "Unique identifier; enter manually or click Randomize."
                    )}
                  </small>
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
                    {!field.required && <option value="">{tr("未设置", "Not set")}</option>}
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
              <section className={styles.subCard} aria-label={tr("适配器连接参数", "Adapter Connection Parameters")}>
                <div className={styles.subCardTitle}>
                  <h3>{tr("适配器连接参数", "Adapter Connection Parameters")}</h3>
                  {requiredInputs.length > 0 && (
                    <Badge tone="info">
                      {tr(`必填 ${requiredInputs.length} 项`, `${requiredInputs.length} required`)}
                    </Badge>
                  )}
                </div>
                {connectionSchema.loading ? (
                  <p className="muted" role="status">{tr("正在读取连接参数…", "Loading connection parameters…")}</p>
                ) : connectionSchema.error !== undefined ? (
                  <>
                    <p className="note" role="alert">{describeApiError(connectionSchema.error)}</p>
                    <button className="button sm" type="button" onClick={connectionSchema.reload}>{tr("重试", "Retry")}</button>
                  </>
                ) : schemaError !== undefined ? (
                  <>
                    <p className="note" role="alert">{describeApiError(schemaError)}</p>
                    <button className="button sm" type="button" onClick={connectionSchema.reload}>{tr("重试", "Retry")}</button>
                  </>
                ) : schema === undefined || primaryInputs.length === 0 ? (
                  <p className="muted">{tr("该适配器没有声明必填连接参数。", "This adapter declares no required connection parameters.")}</p>
                ) : (
                  <div className="form-grid">
                    {primaryInputs.map(renderInputField)}
                  </div>
                )}
                {schema !== undefined && schema.unsupported.length > 0 && (
                  <p className="note" role="alert">
                    {tr("以下连接字段类型暂不支持：", "Unsupported connection field types: ")}
                    {schema.unsupported.map((field) => `${field.key} (${field.type})`).join(", ")}
                    {tr("。", ".")}
                  </p>
                )}
              </section>

              <section className={styles.subCard} aria-label={tr("世界标识与附加选项", "World ID & Additional Options")}>
                <div className={styles.subCardTitle}>
                  <h3>{tr("世界标识与附加选项", "World ID & Additional Options")}</h3>
                  <Badge>{tr("独立记忆分区", "Isolated Memory Partition")}</Badge>
                </div>
                <label className="field">
                  <span>{tr("世界标识", "World ID")}</span>
                  <small className="muted">
                    {tr(
                      "用于区分不同的游戏世界或存档（仅支持字母、数字、点、下划线和短横线），可直接点「随机」生成。当前暂不支持跨存档、跨游戏共用同一世界标识，请为每个存档使用独立标识，切勿混用。",
                      "Distinguishes different game worlds or saves (letters, digits, dots, underscores, and hyphens only). Click Randomize to generate one. Use a unique World ID per save; sharing one across saves or games is not supported."
                    )}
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
                      aria-label={tr("随机生成世界标识", "Randomize World ID")}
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
                      <span>{tr("随机", "Randomize")}</span>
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
              <label className="field">{tr("初始目标（可选）", "Initial Goal (Optional)")}
                <textarea
                  name="objective"
                  rows={2}
                  value={objective}
                  onChange={(event) => setObjective(event.currentTarget.value)}
                />
                <small className="muted">
                  {tr(
                    "这是给 Agent 的建议，它可以采纳、修改或放弃。",
                    "A suggestion for the Agent — it may adopt, modify, or abandon it."
                  )}
                </small>
              </label>
              <label className="field">{tr("备注（可选）", "Notes (Optional)")}
                <textarea
                  name="notes"
                  rows={2}
                  value={notes}
                  onChange={(event) => setNotes(event.currentTarget.value)}
                />
              </label>
            </div>
            <div className={styles.autoFormGrid}>
              <label className="field">{tr("每小时 Run 上限", "Max Runs per Hour")}
                <input name="maxRuns" type="number" min={1} step={1} required value={maxRuns} onChange={(event) => setMaxRuns(event.currentTarget.value)} />
                <FieldError message={errors.maxRuns} />
              </label>
              <label className="field">{tr("每小时 token 上限（可选）", "Max Tokens per Hour (Optional)")}
                <input name="maxTokens" type="number" min={1} step={1} value={maxTokens} onChange={(event) => setMaxTokens(event.currentTarget.value)} />
                <small className="muted">{tr("留空表示不设部署级上限。", "Leave empty for no deployment-level limit.")}</small>
                <FieldError message={errors.maxTokens} />
              </label>
              <label className="field">{tr("连续失败上限（可选）", "Max Consecutive Failures (Optional)")}
                <input name="maxFailures" type="number" min={1} step={1} value={maxFailures} onChange={(event) => setMaxFailures(event.currentTarget.value)} />
                <FieldError message={errors.maxFailures} />
              </label>
              <label className="field">{tr("空闲心跳间隔（秒）", "Idle Heartbeat Interval (s)")}
                <input name="heartbeat" type="number" min={0} step={1} required value={heartbeat} onChange={(event) => setHeartbeat(event.currentTarget.value)} />
                <small className="muted">{tr("0 表示关闭心跳。", "0 disables idle heartbeat.")}</small>
                <FieldError message={errors.heartbeat} />
              </label>
              <label className="field">{tr("skill 命名空间授权", "Skill Namespace Grants")}
                <input name="namespaces" required value={namespaces} onChange={(event) => setNamespaces(event.currentTarget.value)} placeholder="gridworld" />
                <small className="muted">{tr("逗号分隔；默认为所选包的 skill namespace。", "Comma-separated; defaults to the selected package's skill namespace.")}</small>
                {selectedDetail !== undefined && skillNamespace === undefined && (
                  <small className="muted">
                    {tr("无法从包 manifest 读取默认命名空间，请手动填写。", "Could not read default namespace from package manifest; enter manually.")}
                  </small>
                )}
                <FieldError message={errors.namespaces} />
              </label>
            </div>
            <label className={styles.check}>
              <input type="checkbox" checked={reflex} onChange={(event) => setReflex(event.currentTarget.checked)} />
              {tr("允许 Agent 登记常备响应（默认关闭）", "Allow Agent to register standing reflexes (off by default)")}
            </label>
            {developerMode ? (
              <>
                <label className={styles.check}>
                  <input type="checkbox" checked={llmTrace} onChange={(event) => setLlmTrace(event.currentTarget.checked)} />
                  {tr(
                    "记录 LLM 输入/输出调试文件（开发者模式，默认关闭；仅操作员本地可读）",
                    "Record LLM input/output debug files (Developer Mode, off by default; local operator only)"
                  )}
                </label>
                <p className={styles.diskWarnNote} role="note">
                  <strong>{tr("磁盘空间提示：", "Disk Space Notice: ")}</strong>
                  {tr(
                    "开启 LLM 调用记录会保存每次完整的请求提示词与模型回复，长期运行会占用较多的磁盘空间；如果仅需查看 Token 消耗与费用，无需开启此项。",
                    "Enabling LLM tracing saves full prompts and responses for every call, which can use significant disk space over long runs. You do not need this to track token usage or cost."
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
                    "采集 Skill 调用与失败率统计指标（开发者模式，默认关闭；仅操作员本地可读）",
                    "Collect Skill invocation & failure-rate metrics (Developer Mode, off by default; local operator only)"
                  )}
                </label>
              </>
            ) : (
              <small className="muted">
                {tr(
                  "LLM 调用调试记录与 Skill 异常统计属于开发者模式配置；普通运行默认自动统计 Token 与费用（不占磁盘空间），如需深入调试可在「设置 → 开发者模式」开启。",
                  "LLM debug tracing and Skill failure metrics are Developer Mode options. Normal runs track tokens and cost automatically without extra disk usage. Enable in Settings → Developer Mode if needed."
                )}
              </small>
            )}
            <label className={styles.check}>
              <input
                name="affectEnabled"
                type="checkbox"
                checked={affectEnabled}
                onChange={(event) => setAffectEnabled(event.currentTarget.checked)}
              />
              {tr(
                "启用情绪认知模块（Affect，默认关闭；关闭时不计算、不影响目标切换）",
                "Enable Affect cognition module (off by default; no computation or goal impact when off)"
              )}
            </label>
            <label className={styles.check}>
              <input
                name="actionThoughtEnabled"
                type="checkbox"
                checked={actionThoughtEnabled}
                onChange={(event) => setActionThoughtEnabled(event.currentTarget.checked)}
              />
              {tr("启用动作前内心想法（独立 ", "Enable pre-action inner thoughts (dedicated ")}
              <code>thought</code>
              {tr(" 字段，默认关闭）", " field, off by default)")}
            </label>
            {actionThoughtEnabled && (
              <div className="form-grid">
                <label className="field">{tr("内心想法最大字符数", "Max Action Thought Characters")}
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
                    {tr(
                      `范围 ${MIN_ACTION_THOUGHT_MAX_CHARS}–${MAX_ACTION_THOUGHT_MAX_CHARS}，推荐 100（中文一句完整独白）。`,
                      `Range ${MIN_ACTION_THOUGHT_MAX_CHARS}–${MAX_ACTION_THOUGHT_MAX_CHARS}; 100 recommended (one concise thought).`
                    )}
                  </small>
                  <FieldError message={errors.actionThoughtMaxChars} />
                </label>
                <label className="field">
                  {tr(
                    `中文 / 风格引导词（可选，最多 ${MAX_ACTION_THOUGHT_PROMPT_CHARS} 字）`,
                    `Style Guidance (Optional, max ${MAX_ACTION_THOUGHT_PROMPT_CHARS} chars)`
                  )}
                  <textarea
                    name="actionThoughtGuidance"
                    rows={2}
                    maxLength={MAX_ACTION_THOUGHT_PROMPT_CHARS}
                    value={actionThoughtGuidance}
                    onChange={(event) => setActionThoughtGuidance(event.currentTarget.value)}
                  />
                  <small className="muted">
                    {tr(
                      "追加到稳定系统提示中，不破坏前缀缓存；留空仅使用默认规则。",
                      "Appended to the stable system prompt without breaking prefix cache; leave empty for default rules."
                    )}
                  </small>
                  <FieldError message={errors.actionThoughtGuidance} />
                </label>
                <label className={styles.check}>
                  <input
                    name="actionThoughtEmitTextOnly"
                    type="checkbox"
                    checked={actionThoughtEmitTextOnly}
                    onChange={(event) => setActionThoughtEmitTextOnly(event.currentTarget.checked)}
                  />
                  {tr(
                    "纯文本回复步也推送内心想法（关闭则仅推送独立 thought 字段）",
                    "Also emit thoughts on text-only steps (when off, only emit dedicated thought field)"
                  )}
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
              {tr(
                "启用 Session 守护：因连接断开或运行错误退出时自动重连与重启（默认关闭）",
                "Enable Session supervision: auto-reconnect and restart on disconnect or runtime error (off by default)"
              )}
            </label>
            {supervisionEnabled && (
              <div className="form-grid">
                <label className="field">{tr("健康巡检间隔（秒）", "Health Check Interval (s)")}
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
                <label className="field">{tr("初始退避时长（秒）", "Initial Backoff (s)")}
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
                <label className="field">{tr("最大退避时长（秒）", "Max Backoff (s)")}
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
                <label className="field">{tr("最大连续重试次数（0 为不限）", "Max Consecutive Retries (0 = unlimited)")}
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
                <label className="field">{tr("稳定运行重置时长（秒）", "Stable Reset Duration (s)")}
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
                  {tr(
                    "Driver 连续失败达到上限时也触发自动重启（默认关闭）",
                    "Also auto-restart when Driver hits consecutive failure limit (off by default)"
                  )}
                </label>
              </div>
            )}
          </div>
        )}
        {step === 3 && profile !== undefined && adapter !== undefined && (
          <>
            <dl className={styles.facts}>
              <dt>{tr("档案", "Profile")}</dt><dd><code>{profile.profileId}</code> · revision {profile.revision}</dd>
              <dt>{tr("适配器", "Adapter")}</dt><dd><code>{adapter.packageId}</code> · {adapter.packageVersion}</dd>
              <dt>{tr("Session 标识", "Session ID")}</dt><dd><code>{sessionKey}</code></dd>
              <dt>{tr("世界标识", "World ID")}</dt><dd><code>{worldKey}</code></dd>
              <dt>{tr("记忆与状态隔离", "Memory & State Isolation")}</dt>
              <dd>{tr("独立会话（", "Isolated Session (")}<code>{sessionKey}</code>{tr("）", ")")}</dd>
              <dt>{tr("初始目标", "Initial Goal")}</dt><dd>{objective.trim() || tr("未填写", "Not set")}</dd>
              <dt>{tr("备注", "Notes")}</dt><dd>{notes.trim() || tr("未填写", "Not set")}</dd>
              <dt>{tr("Run / token / 失败上限", "Run / Token / Failure Limits")}</dt>
              <dd className="mono">{maxRuns} / {maxTokens.trim() || tr("不设", "None")} / {maxFailures.trim() || tr("不设", "None")}</dd>
              <dt>{tr("空闲心跳", "Idle Heartbeat")}</dt>
              <dd className="mono">
                {tr(`${heartbeat} 秒`, `${heartbeat}s`)}
                {heartbeat === "0" ? tr("（关闭）", " (off)") : ""}
              </dd>
              <dt>{tr("常备响应", "Standing Reflexes")}</dt><dd>{reflex ? tr("允许登记", "Allowed") : tr("关闭", "Off")}</dd>
              {(developerMode || llmTrace) && (
                <>
                  <dt>{tr("LLM 调试记录", "LLM Debug Trace")}</dt>
                  <dd>{llmTrace ? tr("开启（将占用较多磁盘空间）", "On (uses significant disk space)") : tr("关闭", "Off")}</dd>
                </>
              )}
              {(developerMode || skillMetrics) && (
                <>
                  <dt>{tr("Skill 失败率指标", "Skill Failure Metrics")}</dt>
                  <dd>{skillMetrics ? tr("开启", "On") : tr("关闭", "Off")}</dd>
                </>
              )}
              <dt>{tr("情绪认知模块（Affect）", "Affect Cognition Module")}</dt><dd>{affectEnabled ? tr("开启", "On") : tr("关闭", "Off")}</dd>
              <dt>{tr("动作前内心想法", "Pre-Action Inner Thoughts")}</dt>
              <dd>
                {actionThoughtEnabled
                  ? tr(
                      `开启（≤ ${actionThoughtMaxChars} 字${actionThoughtEmitTextOnly ? " · 含纯文本步" : " · 仅独立 thought 字段"}）`,
                      `On (≤ ${actionThoughtMaxChars} chars${actionThoughtEmitTextOnly ? " · incl. text-only steps" : " · thought field only"})`
                    )
                  : tr("关闭", "Off")}
              </dd>
              <dt>{tr("异常自动重连/重启", "Auto-Reconnect / Restart")}</dt>
              <dd>
                {supervisionEnabled
                  ? tr(
                      `开启（巡检 ${supervisionHealthInterval}s · 退避 ${supervisionInitialBackoff}–${supervisionMaxBackoff}s · 上限 ${supervisionMaxAttempts === "0" ? "不限" : `${supervisionMaxAttempts} 次`}）`,
                      `On (check ${supervisionHealthInterval}s · backoff ${supervisionInitialBackoff}–${supervisionMaxBackoff}s · limit ${supervisionMaxAttempts === "0" ? "unlimited" : `${supervisionMaxAttempts} retries`})`
                    )
                  : tr("关闭", "Off")}
              </dd>
              <dt>{tr("skill 授权", "Skill Grants")}</dt><dd>{splitNamespaces(namespaces).join(" · ") || "—"}</dd>
              <dt>{tr("连接参数", "Connection Parameters")}</dt>
              <dd>
                {schema?.fields.map((field) =>
                  `${field.label}${tr("：", ": ")}${
                    field.secret
                      ? String(connectionValues[field.key] ?? "").length > 0
                        ? tr("已填写", "Set")
                        : tr("未填写", "Not set")
                      : field.type === "boolean"
                        ? connectionValues[field.key] === true ? tr("是", "Yes") : tr("否", "No")
                        : String(connectionValues[field.key] ?? "") || tr("未设置", "Not set")
                  }`
                ).join(" · ") || tr("无", "None")}
              </dd>
            </dl>
            <p className="note">
              {tr(
                "创建 Session 与启动是两个独立请求；创建成功但启动失败时可以重试启动，不会重复创建。",
                "Creating and starting a Session are separate requests; if starting fails, you can retry without creating a duplicate."
              )}
            </p>
            <FieldError message={errors.sessionKey} />
            {create.error !== undefined && (
              <p className="note" role="alert">{describeApiError(create.error)}</p>
            )}
          </>
        )}
        <div className="toolbar">
          {step > 0 && (
            <button className="button" type="button" onClick={() => { setStep(step - 1); setErrors({}); }}>
              {tr("上一步", "Back")}
            </button>
          )}
          {step < STEP_KEYS.length - 1 ? (
            <button className="button primary" type="submit">{tr("下一步", "Next")}</button>
          ) : (
            <>
              <button className="button" type="button" disabled={create.busy} onClick={() => void submit(false)}>
                {create.busy ? tr("创建中…", "Creating…") : tr("仅创建", "Create Only")}
              </button>
              <button className="button primary" type="button" disabled={create.busy} onClick={() => void submit(true)}>
                <IconPlay size={13} />
                <span>{create.busy ? tr("创建中…", "Creating…") : tr("创建并启动", "Create & Start")}</span>
              </button>
            </>
          )}
        </div>
      </form>
    </div>
  );
}
