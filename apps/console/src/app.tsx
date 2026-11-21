import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createApiClient,
  isApiError,
  type ApiClient,
} from "@ludens/console/api/client";
import { describeApiError } from "@ludens/console/api/errors";
import { authStore } from "@ludens/console/auth/session";
import type { AuthStore } from "@ludens/console/auth/store";
import {
  ConsoleProvider,
  useConsole,
  type ConsoleServices,
} from "@ludens/console/console-context";
import { t, type MessageKey } from "@ludens/console/i18n";
import { AuditPage, AdaptersPage, ModelsPage, ProfilesPage } from "@ludens/console/pages/management";
import { LoginPage } from "@ludens/console/pages/login";
import { OverviewPage } from "@ludens/console/pages/overview";
import { NewSessionPage, SessionPage, SessionsPage } from "@ludens/console/pages/sessions";
import { resolveView, type View } from "@ludens/console/routing";
import { createStreamStore, type StreamStatus, type StreamStore } from "@ludens/console/stream/store";
import { useStreamSnapshot } from "@ludens/console/stream/use-stream";
import { PageHeader } from "@ludens/console/ui";
import logoUrl from "./assets/logo.svg";
import styles from "./app.module.css";

const menu = [
  { page: "overview", labelKey: "nav.overview", icon: styles.dashboard },
  { page: "sessions", labelKey: "nav.sessions", icon: styles.sessions },
  { page: "adapters", labelKey: "nav.adapters", icon: styles.adapters },
  { page: "models", labelKey: "nav.models", icon: styles.models },
  { page: "profiles", labelKey: "nav.profiles", icon: styles.profiles },
  { page: "audit", labelKey: "nav.audit", icon: styles.audit },
] as const satisfies readonly {
  readonly page: View["page"];
  readonly labelKey: MessageKey;
  readonly icon: string;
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

type ThemePreference = "system" | "light" | "dark";
const THEME_STORAGE_KEY = "ludens.console.theme";
const THEME_ORDER: readonly ThemePreference[] = ["system", "light", "dark"];
const THEME_LABELS: Readonly<Record<ThemePreference, MessageKey>> = {
  system: "theme.system",
  light: "theme.light",
  dark: "theme.dark",
};
const THEME_GLYPHS: Readonly<Record<ThemePreference, string>> = {
  system: "◐",
  light: "☀",
  dark: "☾",
};

function readTheme(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") {
      return stored;
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return "system";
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
      <img className={styles.logo} src={logoUrl} width={32} height={32} alt="" />
      <span className={`${styles.wordmark} ${styles.railText}`}>Ludens</span>
    </a>
  );
}

function pageTitle(view: View): string | undefined {
  const item = menu.find(candidate => candidate.page === view.page);
  return item === undefined ? undefined : t(item.labelKey);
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
  const [theme, setTheme] = useState<ThemePreference>(readTheme);
  const view = resolveView(hash);
  const label = pageTitle(view);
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

  const cycleTheme = () => {
    setTheme((current) => {
      const nextIndex = (THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length;
      return THEME_ORDER[nextIndex] ?? "system";
    });
  };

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
            <h1>{t("gate.title")}</h1>
            {probeError === null ? (
              <p className="muted">{t("gate.checking")}</p>
            ) : (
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
              onClick={() => setRailCollapsed((collapsed) => !collapsed)}
            >
              <span className={styles.railToggleIcon} aria-hidden="true" />
            </button>
          </div>
          <nav className={styles.navigation} aria-label={t("nav.label")}>
            {menu.map(item => (
              <a
                key={item.page}
                href={`#/${item.page}`}
                aria-current={view.page === item.page ? "page" : undefined}
                className={styles.navLink}
                title={railCollapsed ? t(item.labelKey) : undefined}
              >
                <span className={`${styles.icon} ${item.icon}`} aria-hidden="true" />
                <span className={styles.navLabel}>{t(item.labelKey)}</span>
              </a>
            ))}
          </nav>
          <footer className={styles.sidebarFooter}>
            <ConnectionStatus />
            <p className={`muted ${styles.modeLine}`} title={modeLabel}>
              <span className={styles.railText}>{modeLabel}</span>
            </p>
            <div className={styles.footerActions}>
              <button
                className={`button text ${styles.themeButton}`}
                type="button"
                aria-label={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                title={`${t("theme.label")}：${t(THEME_LABELS[theme])}`}
                onClick={cycleTheme}
              >
                <span className={styles.themeGlyph} aria-hidden="true">
                  {THEME_GLYPHS[theme]}
                </span>
                <span className={styles.railText}>{t(THEME_LABELS[theme])}</span>
              </button>
              {authSnapshot.kind === "token" && (
                <button
                  className="button text"
                  type="button"
                  title={railCollapsed ? t("action.signOut") : undefined}
                  aria-label={t("action.signOut")}
                  onClick={signOut}
                >
                  <span className={styles.railGlyph} aria-hidden="true">⏻</span>
                  <span className={styles.railText}>{t("action.signOut")}</span>
                </button>
              )}
            </div>
          </footer>
        </aside>
        <main className={styles.view} aria-label={label ?? t("nav.content")}>
          <div className={styles.content}>{signedInContent(view)}</div>
        </main>
      </div>
    </ConsoleProvider>
  );
}

export function App() {
  return <ConsoleApp backend={defaultBackend} />;
}
