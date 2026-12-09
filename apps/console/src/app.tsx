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
} from "@ludensagent/console/api/client";
import { describeApiError } from "@ludensagent/console/api/errors";
import { authStore } from "@ludensagent/console/auth/session";
import type { AuthStore } from "@ludensagent/console/auth/store";
import { CommandPalette } from "@ludensagent/console/command-palette";
import {
  ConsoleProvider,
  useConsole,
  type ConsoleServices,
} from "@ludensagent/console/console-context";
import { t, type MessageKey } from "@ludensagent/console/i18n";
import {
  IconActivity,
  IconBlueprint,
  IconChevronRight,
  IconCpu,
  IconCube,
  IconDashboard,
  IconLogOut,
  IconMonitor,
  IconMoon,
  IconPanelLeft,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconShield,
  IconSun,
  IconUserCog,
  type IconProps,
} from "@ludensagent/console/icons";
import { AuditPage, AdaptersPage, ModelsPage, ProfilesPage } from "@ludensagent/console/pages/management";
import { LoginPage } from "@ludensagent/console/pages/login";
import { OverviewPage } from "@ludensagent/console/pages/overview";
import { NewSessionPage, SessionPage, SessionsPage } from "@ludensagent/console/pages/sessions";
import { VoxelAtlasPage } from "@ludensagent/console/pages/voxel-atlas";
import { BlueprintsPage } from "@ludensagent/console/pages/blueprints";
import { resolveView, type View } from "@ludensagent/console/routing";
import { createStreamStore, type StreamStatus, type StreamStore } from "@ludensagent/console/stream/store";
import { useStreamSnapshot } from "@ludensagent/console/stream/use-stream";
import { ToastProvider } from "@ludensagent/console/toast";
import { PageHeader } from "@ludensagent/console/ui";
import logoUrl from "./assets/logo.svg";
import styles from "./app.module.css";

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
  { page: "adapters", labelKey: "nav.adapters", group: "configure", Icon: IconPuzzle },
  { page: "models", labelKey: "nav.models", group: "configure", Icon: IconCpu },
  { page: "profiles", labelKey: "nav.profiles", group: "configure", Icon: IconUserCog },
  { page: "audit", labelKey: "nav.audit", group: "system", Icon: IconShield },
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
  return (
    <a className={styles.brand} href="#/overview" aria-label="Ludens 总览">
      <img className={styles.logo} src={logoUrl} width={28} height={28} alt="" />
      <span className={`${styles.brandCopy} ${styles.railText}`}>
        <span className={styles.wordmark}>Ludens</span>
        <span className={styles.brandSub}>{t("topbar.brandSub")}</span>
      </span>
    </a>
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
        : [{ label: t("nav.adapters"), href: "#/adapters" }, { label: view.id }];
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
    case "voxel-atlas":
    case "blueprints": {
      const label = t(view.page === "blueprints" ? "nav.blueprints" : "nav.voxelAtlas");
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

function signedInContent(view: View) {
  switch (view.page) {
    case "overview":
      return <OverviewPage />;
    case "sessions":
      return view.id === "new"
        ? <NewSessionPage />
        : view.id
          ? <SessionPage key={view.id} sessionKey={view.id} tab={view.tab} runId={view.runId} />
          : <SessionsPage />;
    case "voxel-atlas":
      return <VoxelAtlasPage sessionKey={view.sessionKey} />;
    case "blueprints":
      return <BlueprintsPage sessionKey={view.sessionKey} blueprintId={view.blueprintId} />;
    case "adapters":
      return <AdaptersPage packageId={view.id} />;
    case "models":
      return <ModelsPage />;
    case "profiles":
      return <ProfilesPage key={view.id ?? ""} profileId={view.id} />;
    case "audit":
      return <AuditPage />;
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
  const { api, auth, stream } = backend;
  const hash = useSyncExternalStore(subscribeToRoute, currentHash);
  const authSnapshot = useSyncExternalStore(auth.subscribe, auth.getSnapshot);
  const [streamSession, setStreamSessionState] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeAttempt, setProbeAttempt] = useState(0);
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [theme, setTheme] = useState<ThemePreference>(readTheme);
  const view = resolveView(hash);
  const label = pageTitle(view);
  const crumbs = breadcrumbTrail(view);
  const railToggleLabel = t(railCollapsed ? "nav.expandRail" : "nav.collapseRail");
  const modeLabel = t(authSnapshot.kind === "local" ? "mode.local" : "mode.token");
  const signedIn =
    authSnapshot.kind === "local" || authSnapshot.kind === "token";

  useEffect(() => {
    applyTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore restricted storage environments.
    }
  }, [theme]);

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
    document.title = label ? `${label} · Ludens` : t("notFound.title");
  }, [label]);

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
      view.page === "adapters" ||
      view.page === "models" ||
      view.page === "profiles" ||
      view.page === "audit" ||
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
    () => ({ api, auth, stream, setStreamSession }),
    [api, auth, stream, setStreamSession]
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
              {NAV_GROUPS.map((group) => (
                <div key={group.id} className={styles.navGroup}>
                  <span className={`${styles.navGroupTitle} ${styles.railText}`}>
                    {t(group.labelKey)}
                  </span>
                  {menu
                    .filter((item) => item.group === group.id)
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
                  Ludens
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
                  view.page === "voxel-atlas" || view.page === "blueprints" ? styles.contentFull : styles.content
                }
              >
                {signedInContent(view)}
              </div>
            </main>
          </div>
        </div>

        <CommandPalette
          open={commandOpen}
          onClose={closeCommand}
          onCycleTheme={cycleTheme}
          onToggleRail={toggleRail}
        />
      </ToastProvider>
    </ConsoleProvider>
  );
}

export function App() {
  return <ConsoleApp backend={defaultBackend} />;
}
