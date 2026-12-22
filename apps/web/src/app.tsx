import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from "react";
import {
  createApiClient,
  isApiError,
  type ApiClient,
} from "@ludensagent/web/api/client";
import { describeApiError } from "@ludensagent/web/api/errors";
import {
  fetchPluginUpdates,
  fetchSetupStatus,
  resetSetupMock,
  type SetupStatusView,
} from "@ludensagent/web/api/setup";
import { authStore } from "@ludensagent/web/auth/session";
import type { AuthStore } from "@ludensagent/web/auth/store";
import { CommandPalette } from "@ludensagent/web/command-palette";
import {
  ConsoleProvider,
  useConsole,
  type ConsoleServices,
} from "@ludensagent/web/console-context";
import { t, toggleLocale, tr, useLocale, type MessageKey } from "@ludensagent/web/i18n";
import {
  IconActivity,
  IconBlueprint,
  IconChevronRight,
  IconCpu,
  IconCube,
  IconDashboard,
  IconGauge,
  IconGitHub,
  IconGlobe,
  IconLogOut,
  IconMonitor,
  IconMoon,
  IconPanelLeft,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconShield,
  IconSliders,
  IconSparkles,
  IconSun,
  IconUserCog,
  type IconProps,
} from "@ludensagent/web/icons";
import { AuditPage, AdaptersPage, ModelsPage, ProfilesPage } from "@ludensagent/web/pages/management";
import { LoginPage } from "@ludensagent/web/pages/login";
import { OverviewPage } from "@ludensagent/web/pages/overview";
import { NewSessionPage, SessionPage, SessionsPage } from "@ludensagent/web/pages/sessions";
import { SettingsPage } from "@ludensagent/web/pages/settings";
import { SetupPage } from "@ludensagent/web/pages/setup";
import { VoxelAtlasPage } from "@ludensagent/web/pages/voxel-atlas";
import { BlueprintsPage } from "@ludensagent/web/pages/blueprints";
import { EvaluationPage } from "@ludensagent/web/pages/evaluation";
import { resolveView, type View } from "@ludensagent/web/routing";
import { createStreamStore, type StreamStatus, type StreamStore } from "@ludensagent/web/stream/store";
import { useStreamSnapshot } from "@ludensagent/web/stream/use-stream";
import { ToastProvider } from "@ludensagent/web/toast";
import { PageHeader } from "@ludensagent/web/ui";
import pkg from "../package.json";
import logoUrl from "./assets/logo.svg";
import styles from "./app.module.css";

const APP_VERSION = typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.1.1";

interface NavItem {
  readonly page: View["page"];
  readonly labelKey: MessageKey;
  readonly group: "observe" | "tools" | "configure" | "system";
  readonly Icon: ComponentType<IconProps>;
}

const menu: readonly NavItem[] = [
  { page: "overview", labelKey: "nav.overview", group: "observe", Icon: IconDashboard },
  { page: "sessions", labelKey: "nav.sessions", group: "observe", Icon: IconActivity },
  { page: "voxel-atlas", labelKey: "nav.voxelAtlas", group: "tools", Icon: IconCube },
  { page: "blueprints", labelKey: "nav.blueprints", group: "tools", Icon: IconBlueprint },
  { page: "evaluation", labelKey: "nav.evaluation", group: "tools", Icon: IconGauge },
  { page: "setup", labelKey: "nav.setup", group: "configure", Icon: IconSparkles },
  { page: "adapters", labelKey: "nav.adapters", group: "configure", Icon: IconPuzzle },
  { page: "models", labelKey: "nav.models", group: "configure", Icon: IconCpu },
  { page: "profiles", labelKey: "nav.profiles", group: "configure", Icon: IconUserCog },
  { page: "audit", labelKey: "nav.audit", group: "system", Icon: IconShield },
  { page: "settings", labelKey: "nav.settings", group: "system", Icon: IconSliders },
];

const NAV_GROUPS = [
  { id: "observe", labelKey: "nav.group.observe" },
  { id: "tools", labelKey: "nav.group.tools" },
  { id: "configure", labelKey: "nav.group.configure" },
  { id: "system", labelKey: "nav.group.system" },
] as const satisfies readonly {
  readonly id: NavItem["group"];
  readonly labelKey: MessageKey;
}[];

const streamLabels: Readonly<Record<StreamStatus, MessageKey>> = {
  idle: "connection.idle",
  connecting: "connection.connecting",
  open: "connection.open",
  reconnecting: "connection.reconnecting",
  gap: "connection.gap",
  unauthorized: "connection.unauthorized",
  failed: "connection.failed",
};

type ThemePreference = "light" | "dark" | "system";
const THEME_STORAGE_KEY = "ludens.console.theme";
const DEVELOPER_MODE_STORAGE_KEY = "ludens.console.developerMode";
const THEME_ORDER: readonly ThemePreference[] = ["light", "dark", "system"];
const THEME_LABELS: Readonly<Record<ThemePreference, MessageKey>> = {
  light: "theme.light",
  dark: "theme.dark",
  system: "theme.system",
};

function ThemeIcon({ theme }: { readonly theme: ThemePreference }) {
  if (theme === "dark") return <IconMoon size={14} />;
  if (theme === "system") return <IconMonitor size={14} />;
  return <IconSun size={14} />;
}

function readTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") {
      return stored;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return "light";
}

function readDeveloperMode(): boolean {
  try {
    return localStorage.getItem(DEVELOPER_MODE_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function applyTheme(preference: ThemePreference): void {
  if (typeof document === "undefined") return;
  if (preference === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", preference);
  }
}

export interface ConsoleBackend {
  readonly api: ApiClient;
  readonly auth: AuthStore;
  readonly stream: StreamStore;
}

const defaultAuth = authStore;
const defaultApi = createApiClient({
  getToken: () => defaultAuth.getToken(),
  onUnauthorized: () => defaultAuth.signOut(),
});
const defaultStream = createStreamStore({
  issueTicket: (sessions) => defaultApi.issueStreamTicket(sessions),
});
const defaultBackend: ConsoleBackend = {
  api: defaultApi,
  auth: defaultAuth,
  stream: defaultStream,
};

function subscribeToRoute(change: () => void) {
  window.addEventListener("hashchange", change);
  return () => window.removeEventListener("hashchange", change);
}

function currentHash() {
  return window.location.hash;
}

function ConnectionStatus() {
  const { stream } = useConsole();
  const snapshot = useStreamSnapshot(stream);
  return (
    <p
      className={styles.connection}
      data-status={snapshot.status}
      title={t(streamLabels[snapshot.status])}
    >
      <span className={styles.previewDot} aria-hidden="true" />
      <span className={styles.railText}>{t(streamLabels[snapshot.status])}</span>
    </p>
  );
}

function Brand() {
  useLocale();
  return (
    <a className={styles.brand} href="#/overview" aria-label={tr("Ludens Agent 总览", "Ludens Agent Overview")}>
      <img className={styles.logo} src={logoUrl} width={28} height={28} alt="" />
      <span className={`${styles.brandCopy} ${styles.railText}`}>
        <span className={styles.wordmark}>Ludens Agent</span>
        <span className={styles.versionTag}>v{APP_VERSION}</span>
      </span>
    </a>
  );
}

function WorkspaceFooter() {
  useLocale();
  return (
    <footer className={styles.workspaceFooter} aria-label={tr("版权声明与外部链接", "Copyright and external links")}>
      <span>© {new Date().getFullYear()} Ludens Agent</span>
      <a
        href="https://www.ludensagent.com"
        target="_blank"
        rel="noopener noreferrer"
        aria-label={tr("访问 Ludens Agent 官网", "Visit Ludens Agent website")}
      >
        <IconGlobe size={14} />
        <span>ludensagent.com</span>
      </a>
      <a
        href="https://github.com/LudensAgent"
        target="_blank"
        rel="noopener noreferrer"
        aria-label={tr("访问 Ludens Agent GitHub", "Visit Ludens Agent on GitHub")}
      >
        <IconGitHub size={14} />
        <span>GitHub</span>
      </a>
    </footer>
  );
}

function pageTitle(view: View): string | undefined {
  const item = menu.find((candidate) => candidate.page === view.page);
  return item === undefined ? undefined : t(item.labelKey);
}

function breadcrumbTrail(view: View): readonly { readonly label: string; readonly href?: string }[] {
  switch (view.page) {
    case "overview":
      return [{ label: t("nav.overview") }];
    case "setup":
      return [{ label: t("nav.setup") }];
    case "sessions":
      if (view.id === "new") {
        return [
          { label: t("nav.sessions"), href: "#/sessions" },
          { label: t("nav.newSession") },
        ];
      }
      if (view.id !== undefined) {
        return [
          { label: t("nav.sessions"), href: "#/sessions" },
          { label: view.id },
        ];
      }
      return [{ label: t("nav.sessions") }];
    case "adapters":
      return view.id === undefined
        ? [{ label: t("nav.adapters") }]
        : [
            { label: t("nav.adapters"), href: "#/adapters" },
            {
              label:
                view.version === undefined
                  ? view.id
                  : `${view.id} (${view.version})`,
            },
          ];
    case "models":
      return [{ label: t("nav.models") }];
    case "profiles":
      return view.id === undefined
        ? [{ label: t("nav.profiles") }]
        : [
            { label: t("nav.profiles"), href: "#/profiles" },
            { label: view.id === "new" ? t("nav.newProfile") : view.id },
          ];
    case "audit":
      return [{ label: t("nav.audit") }];
    case "settings":
      return [{ label: t("nav.settings") }];
    case "voxel-atlas":
    case "blueprints":
    case "evaluation": {
      const label = t(
        view.page === "blueprints"
          ? "nav.blueprints"
          : view.page === "evaluation"
            ? "nav.evaluation"
            : "nav.voxelAtlas"
      );
      return view.sessionKey === undefined
        ? [{ label: t("nav.group.tools") }, { label }]
        : [
            { label: t("nav.group.tools") },
            { label, href: `#/${view.page}` },
            { label: view.sessionKey },
            ...(view.page === "blueprints" && view.blueprintId ? [{ label: view.blueprintId }] : []),
          ];
    }
    default:
      return [{ label: t("notFound.title") }];
  }
}

function DeveloperToolGate({
  title,
  onEnable,
}: {
  readonly title: string;
  readonly onEnable: () => void;
}) {
  return (
    <div className="stack view-enter">
      <PageHeader
        title={title}
        description={tr(
          "该页面属于开发者调试工具，默认隐藏以保持界面简洁。",
          "This view is a developer diagnostic tool, hidden by default to keep the workspace focused."
        )}
      />
      <section className="panel stack" aria-label={tr("开发者模式提示", "Developer Mode Notice")}>
        <p className="muted">
          {tr(
            "请在「设置」中开启开发者模式后查看 Voxel Atlas、空间蓝图与得分分析。",
            "Enable Developer Mode in Settings to access Voxel Atlas, Spatial Blueprints, and Score Analyzer."
          )}
        </p>
        <div className="toolbar">
          <button type="button" className="button primary sm" onClick={onEnable}>
            <IconSliders size={14} />
            <span>{tr("立即开启开发者模式", "Enable Developer Mode")}</span>
          </button>
          <a className="button sm" href="#/settings">
            <span>{tr("前往设置", "Open Settings")}</span>
          </a>
        </div>
      </section>
    </div>
  );
}

function isSetupConfigured(status: SetupStatusView | null): boolean {
  if (status === null || !status.available) {
    return false;
  }
  if (typeof status.configured === "boolean") {
    return status.configured;
  }
  return (
    status.summary.enabledAdapterCount > 0 &&
    status.summary.providerCount > 0 &&
    status.summary.profileCount > 0
  );
}

function signedInContent(
  view: View,
  options: {
    readonly developerMode: boolean;
    readonly onSetDeveloperMode: (enabled: boolean) => void;
    readonly theme: ThemePreference;
    readonly onSetTheme: (preference: ThemePreference) => void;
    readonly setupConfigured: boolean;
    readonly setupMockMode: boolean;
    readonly onResetMockSetup?: () => Promise<void>;
  }
) {
  switch (view.page) {
    case "overview":
      return <OverviewPage />;
    case "setup":
      return <SetupPage />;
    case "sessions":
      return view.id === "new"
        ? <NewSessionPage />
        : view.id
          ? <SessionPage key={view.id} sessionKey={view.id} tab={view.tab} runId={view.runId} />
          : <SessionsPage />;
    case "voxel-atlas":
      return options.developerMode ? (
        <VoxelAtlasPage sessionKey={view.sessionKey} />
      ) : (
        <DeveloperToolGate
          title={t("nav.voxelAtlas")}
          onEnable={() => options.onSetDeveloperMode(true)}
        />
      );
    case "blueprints":
      return options.developerMode ? (
        <BlueprintsPage sessionKey={view.sessionKey} blueprintId={view.blueprintId} />
      ) : (
        <DeveloperToolGate
          title={t("nav.blueprints")}
          onEnable={() => options.onSetDeveloperMode(true)}
        />
      );
    case "evaluation":
      return options.developerMode ? (
        <EvaluationPage sessionKey={view.sessionKey} />
      ) : (
        <DeveloperToolGate
          title={t("nav.evaluation")}
          onEnable={() => options.onSetDeveloperMode(true)}
        />
      );
    case "adapters":
      return <AdaptersPage packageId={view.id} packageVersion={view.version} />;
    case "models":
      return <ModelsPage />;
    case "profiles":
      return <ProfilesPage key={view.id ?? ""} profileId={view.id} />;
    case "audit":
      return <AuditPage />;
    case "settings":
      return (
        <SettingsPage
          developerMode={options.developerMode}
          onSetDeveloperMode={options.onSetDeveloperMode}
          theme={options.theme}
          onSetTheme={options.onSetTheme}
          setupConfigured={options.setupConfigured}
          setupMockMode={options.setupMockMode}
          onResetMockSetup={options.onResetMockSetup}
        />
      );
    case "login":
      return (
        <PageHeader
          title={t("login.enteringTitle")}
          description={t("login.enteringDescription")}
        />
      );
    case "missing":
    default:
      return (
        <PageHeader
          title={t("notFound.title")}
          description={t("notFound.description")}
          actions={<a className="button primary" href="#/overview">{t("notFound.back")}</a>}
        />
      );
  }
}

export function ConsoleApp({ backend }: { backend: ConsoleBackend }) {
  const locale = useLocale();
  const { api, auth, stream } = backend;
  const hash = useSyncExternalStore(subscribeToRoute, currentHash);
  const authSnapshot = useSyncExternalStore(auth.subscribe, auth.getSnapshot);
  const [streamSession, setStreamSessionState] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(readTheme);
  const [developerMode, setDeveloperModeState] = useState<boolean>(readDeveloperMode);
  const [setupStatus, setSetupStatus] = useState<SetupStatusView | null>(null);
  const [setupProbed, setSetupProbed] = useState(false);
  const [setupSkipped, setSetupSkipped] = useState(false);
  const [hasAdapterUpdateDot, setHasAdapterUpdateDot] = useState(false);
  const [seenUpdateKeys, setSeenUpdateKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  );
  const [unmutedUpdateKeys, setUnmutedUpdateKeys] = useState<readonly string[]>(
    []
  );
  const [activeInWizard, setActiveInWizard] = useState(false);
  const view = resolveView(hash);
  const setupConfigured = isSetupConfigured(setupStatus);
  const label = pageTitle(view);
  const crumbs = breadcrumbTrail(view);
  const railToggleLabel = t(railCollapsed ? "nav.expandRail" : "nav.collapseRail");
  const modeLabel = t(authSnapshot.kind === "local" ? "mode.local" : "mode.token");
  const signedIn =
    authSnapshot.kind === "local" || authSnapshot.kind === "token";

  const refreshAdapterUpdateDot = useCallback(
    async (signal?: AbortSignal) => {
      if (!signedIn) {
        setUnmutedUpdateKeys([]);
        setHasAdapterUpdateDot(false);
        return;
      }
      const updates = await fetchPluginUpdates(auth.getToken(), { signal });
      if (signal?.aborted) return;
      const keys = updates
        .filter((item) => item.hasUpdate && !item.isIgnored && item.latestVersion !== undefined)
        .map((item) => `${item.pluginId}@${item.latestVersion}`);
      setUnmutedUpdateKeys(keys);
    },
    [auth, signedIn]
  );

  // Clear the subtle sidebar dot once the user visits #/adapters to inspect updates.
  useEffect(() => {
    if (view.page === "adapters" && unmutedUpdateKeys.length > 0) {
      setSeenUpdateKeys((prev) => {
        const next = new Set(prev);
        for (const key of unmutedUpdateKeys) {
          next.add(key);
        }
        return next;
      });
    }
  }, [view.page, unmutedUpdateKeys]);

  useEffect(() => {
    setHasAdapterUpdateDot(
      unmutedUpdateKeys.some((key) => !seenUpdateKeys.has(key))
    );
  }, [unmutedUpdateKeys, seenUpdateKeys]);

  useEffect(() => {
    if (!signedIn || !setupConfigured) {
      setUnmutedUpdateKeys([]);
      setHasAdapterUpdateDot(false);
      return;
    }
    const controller = new AbortController();
    void refreshAdapterUpdateDot(controller.signal);
    const onUpdatesChanged = () => {
      void refreshAdapterUpdateDot();
    };
    window.addEventListener("ludens:plugin-updates-changed", onUpdatesChanged);
    return () => {
      controller.abort();
      window.removeEventListener(
        "ludens:plugin-updates-changed",
        onUpdatesChanged
      );
    };
  }, [signedIn, setupConfigured, refreshAdapterUpdateDot]);

  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore restricted storage environments.
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem(DEVELOPER_MODE_STORAGE_KEY, developerMode ? "true" : "false");
    } catch {
      // Ignore restricted storage environments.
    }
  }, [developerMode]);

  const setDeveloperMode = useCallback((enabled: boolean) => {
    setDeveloperModeState(enabled);
  }, []);

  const refreshSetupStatus = useCallback(async () => {
    if (!signedIn) return;
    try {
      const next = await fetchSetupStatus(auth.getToken());
      setSetupStatus(next);
    } catch {
      setSetupStatus(null);
    } finally {
      setSetupProbed(true);
    }
  }, [signedIn, auth]);

  useEffect(() => {
    if (!signedIn) {
      setSetupStatus(null);
      setSetupProbed(false);
      setActiveInWizard(false);
      return;
    }
    void refreshSetupStatus();
  }, [signedIn, refreshSetupStatus]);

  // Track whether the user entered `#/setup` while still unconfigured so
  // completing Step 4 does not abruptly yank them off the final launch card.
  useEffect(() => {
    if (view.page === "setup") {
      if (setupProbed && !setupConfigured) {
        setActiveInWizard(true);
      }
      return;
    }
    if (activeInWizard) {
      setActiveInWizard(false);
      void refreshSetupStatus();
    }
  }, [view.page, setupProbed, setupConfigured, activeInWizard, refreshSetupStatus]);

  // Gate `#/setup` strictly to unconfigured instances; redirect unconfigured
  // root visits straight into `#/setup`.
  useEffect(() => {
    if (!signedIn || !setupProbed) return;
    if (view.page === "setup" && setupConfigured && !activeInWizard) {
      window.location.hash = "#/overview";
      return;
    }
    if (
      setupStatus?.available === true &&
      !setupConfigured &&
      !setupSkipped &&
      (hash === "" || hash === "#" || hash === "#/" || view.page === "overview")
    ) {
      window.location.hash = "#/setup";
    }
  }, [
    signedIn,
    setupProbed,
    setupStatus?.available,
    setupConfigured,
    setupSkipped,
    activeInWizard,
    hash,
    view.page,
  ]);

  const handleResetMockSetup = useCallback(async () => {
    const next = await resetSetupMock(auth.getToken());
    setSetupStatus(next);
    setSetupSkipped(false);
    setActiveInWizard(true);
    window.location.hash = "#/setup";
  }, [auth]);

  const cycleTheme = useCallback(() => {
    setTheme((current) => {
      const nextIndex = (THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length;
      return THEME_ORDER[nextIndex] ?? "light";
    });
  }, []);

  const toggleRail = useCallback(() => {
    setRailCollapsed((collapsed) => !collapsed);
  }, []);

  const closeCommand = useCallback(() => {
    setCommandOpen(false);
  }, []);

  // Global Cmd/Ctrl+K shortcut for Command Palette; reset if signed out.
  useEffect(() => {
    if (!signedIn) {
      setCommandOpen(false);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [signedIn]);

  useEffect(() => {
    document.title = label ? `${label} · Ludens Agent` : t("notFound.title");
  }, [label, locale]);

  useEffect(() => {
    if (authSnapshot.kind !== "probing") {
      return;
    }
    let cancelled = false;
    setProbeError(null);
    void api
      .health()
      .then(() => {
        if (!cancelled) {
          auth.useLocal();
        }
      })
      .catch((error: unknown) => {
        if (cancelled) {
          return;
        }
        if (isApiError(error) && error.status === 401) {
          auth.requireLogin();
          return;
        }
        setProbeError(describeApiError(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, auth, authSnapshot.kind, probeAttempt]);

  useEffect(
    () =>
      stream.subscribe(() => {
        if (
          stream.getSnapshot().status === "unauthorized" &&
          auth.getSnapshot().kind !== "required"
        ) {
          auth.signOut();
        }
      }),
    [auth, stream]
  );

  useEffect(() => {
    if (!signedIn) {
      stream.stop();
      return;
    }
    stream.start(streamSession === null ? [] : [streamSession]);
  }, [signedIn, stream, streamSession]);

  useEffect(() => {
    if (
      view.page === "setup" ||
      view.page === "adapters" ||
      view.page === "models" ||
      view.page === "profiles" ||
      view.page === "audit" ||
      view.page === "settings" ||
      view.page === "voxel-atlas" ||
      view.page === "blueprints" ||
      view.page === "missing"
    ) {
      setStreamSessionState(null);
    }
  }, [view.page]);

  useEffect(() => {
    if (signedIn && view.page === "login") {
      window.location.hash = view.returnTo ?? "#/overview";
    }
  }, [signedIn, view]);

  const setStreamSession = useCallback((sessionKey: string | null) => {
    setStreamSessionState(sessionKey);
  }, []);

  const services = useMemo<ConsoleServices>(
    () => ({ api, auth, stream, setStreamSession, developerMode, setDeveloperMode }),
    [api, auth, stream, setStreamSession, developerMode, setDeveloperMode]
  );

  const signOut = () => {
    stream.stop();
    auth.signOut();
    setStreamSessionState(null);
    window.location.hash = "#/login";
  };

  if (authSnapshot.kind === "probing") {
    return (
      <ConsoleProvider services={services}>
        <div className={styles.gate}>
          <section className={`panel ${styles.gateCard}`} aria-live="polite">
            <div className={styles.gateBrand}>
              <img className={styles.logo} src={logoUrl} width={34} height={34} alt="" />
              <div>
                <h1>{t("gate.title")}</h1>
                {probeError === null && <p className="muted">{t("gate.checking")}</p>}
              </div>
            </div>
            {probeError !== null && (
              <>
                <p className="note" role="alert">{probeError}</p>
                <button
                  className="button primary"
                  type="button"
                  onClick={() => {
                    setProbeError(null);
                    setProbeAttempt((attempt) => attempt + 1);
                  }}
                >
                  {t("gate.retry")}
                </button>
              </>
            )}
          </section>
        </div>
      </ConsoleProvider>
    );
  }

  if (!signedIn) {
    return (
      <ConsoleProvider services={services}>
        <LoginPage returnTo={view.page === "login" ? view.returnTo : undefined} />
      </ConsoleProvider>
    );
  }

  if (view.page === "setup") {
    if (setupProbed && setupConfigured && !activeInWizard) {
      return null;
    }
    return (
      <ConsoleProvider services={services}>
        <ToastProvider>
          <div className={styles.setupShell}>
            <header className={styles.setupTopbar}>
              <Brand />
              <div className={styles.topbarActions}>
                <button
                  type="button"
                  className={styles.langToggle}
                  onClick={toggleLocale}
                  aria-label={locale === "zh-CN" ? "Switch to English" : "切换为中文"}
                  title={locale === "zh-CN" ? "Switch to English" : "切换为中文"}
                >
                  <IconGlobe size={14} />
                  <span>{locale === "zh-CN" ? "中 / EN" : "EN / 中"}</span>
                </button>
                <button
                  className="button sm text"
                  type="button"
                  aria-label={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                  title={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                  onClick={cycleTheme}
                >
                  <ThemeIcon theme={theme} />
                  <span>{t(THEME_LABELS[theme])}</span>
                </button>
                <a
                  className="button sm"
                  href="#/overview"
                  onClick={() => setSetupSkipped(true)}
                >
                  <span>{tr("进入总览", "Open Overview")}</span>
                </a>
              </div>
            </header>
            <main className={styles.setupMain} aria-label={label ?? t("nav.setup")}>
              <SetupPage onExitSetup={() => setSetupSkipped(true)} />
            </main>
            <WorkspaceFooter />
          </div>
        </ToastProvider>
      </ConsoleProvider>
    );
  }

  return (
    <ConsoleProvider services={services}>
      <ToastProvider>
        <div
          className={styles.shell}
          data-collapsed={railCollapsed ? "true" : undefined}
        >
          <aside id="console-sidebar" className={styles.sidebar}>
            <div className={styles.sidebarHead}>
              <Brand />
              <button
                type="button"
                className={styles.railToggle}
                aria-controls="console-sidebar"
                aria-expanded={!railCollapsed}
                aria-label={railToggleLabel}
                title={railToggleLabel}
                onClick={toggleRail}
              >
                <IconPanelLeft size={15} />
              </button>
            </div>

            <nav className={styles.navigation} aria-label={t("nav.label")}>
              {NAV_GROUPS.filter((group) => developerMode || group.id !== "tools").map((group) => (
                <div key={group.id} className={styles.navGroup}>
                  <span className={`${styles.navGroupTitle} ${styles.railText}`}>
                    {t(group.labelKey)}
                  </span>
                  {menu
                    .filter((item) => item.group === group.id)
                    .filter((item) => !(item.page === "setup" && setupConfigured))
                    .map(({ page, labelKey, Icon }) => (
                      <a
                        key={page}
                        href={`#/${page}`}
                        aria-current={view.page === page ? "page" : undefined}
                        className={styles.navLink}
                        title={railCollapsed ? t(labelKey) : undefined}
                      >
                        <span className={styles.icon} aria-hidden="true">
                          <Icon size={15} />
                        </span>
                        <span className={styles.navLabel}>{t(labelKey)}</span>
                        {page === "adapters" && hasAdapterUpdateDot && (
                          <span
                            className={styles.navUpdateDot}
                            title={tr("有可用适配器新版本", "Adapter update available")}
                            aria-label={tr("有可用适配器新版本", "Adapter update available")}
                          />
                        )}
                      </a>
                    ))}
                </div>
              ))}
            </nav>

            <footer className={styles.sidebarFooter}>
              <div className={styles.statusCard}>
                <ConnectionStatus />
                <p className={`muted ${styles.modeLine}`} title={modeLabel}>
                  <span className={styles.railText}>{modeLabel}</span>
                </p>
              </div>
              <div className={styles.footerActions}>
                <button
                  className={`button text ${styles.themeButton}`}
                  type="button"
                  aria-label={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                  title={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                  onClick={cycleTheme}
                >
                  <ThemeIcon theme={theme} />
                  <span className={styles.railText}>{t(THEME_LABELS[theme])}</span>
                </button>
                {authSnapshot.kind === "token" && (
                  <button
                    className={`button text ${styles.signOutButton}`}
                    type="button"
                    title={railCollapsed ? t("action.signOut") : undefined}
                    aria-label={t("action.signOut")}
                    onClick={signOut}
                  >
                    <IconLogOut size={14} />
                    <span className={styles.railText}>{t("action.signOut")}</span>
                  </button>
                )}
              </div>
            </footer>
          </aside>

          <div className={styles.workspace}>
            <header className={styles.topbar}>
              <nav className={styles.breadcrumbs} aria-label={t("topbar.breadcrumb")}>
                <a className={styles.crumbRoot} href="#/overview">
                  Ludens Agent
                </a>
                {crumbs.map((crumb, index) => (
                  <span key={`${crumb.label}-${index}`} className={styles.crumbItem}>
                    <IconChevronRight size={13} className="muted" />
                    {crumb.href !== undefined ? (
                      <a href={crumb.href}>{crumb.label}</a>
                    ) : (
                      <span className={styles.crumbCurrent}>{crumb.label}</span>
                    )}
                  </span>
                ))}
              </nav>

              <div className={styles.topbarActions}>
                <button
                  type="button"
                  className={styles.langToggle}
                  onClick={toggleLocale}
                  aria-label={locale === "zh-CN" ? "Switch to English" : "切换为中文"}
                  title={locale === "zh-CN" ? "Switch to English" : "切换为中文"}
                >
                  <IconGlobe size={14} />
                  <span>{locale === "zh-CN" ? "中 / EN" : "EN / 中"}</span>
                </button>
                <button
                  type="button"
                  className={styles.commandTrigger}
                  onClick={() => setCommandOpen(true)}
                  aria-label={t("topbar.openCommand")}
                >
                  <IconSearch size={14} />
                  <span className={styles.commandLabel}>{t("topbar.commandPlaceholder")}</span>
                  <kbd>⌘K</kbd>
                </button>
                {!(view.page === "sessions" && view.id === "new") && (
                  <a className="button primary sm" href="#/sessions/new">
                    <IconPlus size={14} />
                    <span>{t("nav.newSession")}</span>
                  </a>
                )}
              </div>
            </header>

            <main className={styles.view} aria-label={label ?? t("nav.content")}>
              <div
                className={
                  developerMode && (view.page === "voxel-atlas" || view.page === "blueprints")
                    ? styles.contentFull
                    : styles.content
                }
              >
                {signedInContent(view, {
                  developerMode,
                  onSetDeveloperMode: setDeveloperMode,
                  theme,
                  onSetTheme: setTheme,
                  setupConfigured,
                  setupMockMode: setupStatus?.mockMode === true,
                  ...(setupStatus?.mockMode === true
                    ? { onResetMockSetup: handleResetMockSetup }
                    : {}),
                })}
              </div>
            </main>
            {!(developerMode && (view.page === "voxel-atlas" || view.page === "blueprints")) && (
              <WorkspaceFooter />
            )}
          </div>
        </div>

        <CommandPalette
          open={commandOpen}
          developerMode={developerMode}
          setupAvailable={!setupConfigured}
          onClose={closeCommand}
          onCycleTheme={cycleTheme}
          onToggleRail={toggleRail}
          onToggleDeveloperMode={() => setDeveloperMode(!developerMode)}
        />
      </ToastProvider>
    </ConsoleProvider>
  );
}

export function App() {
  return <ConsoleApp backend={defaultBackend} />;
}
