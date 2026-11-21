import { useState, type FormEvent } from "react";
import { useConsole } from "@ludens/console/console-context";
import { describeApiError } from "@ludens/console/api/errors";
import { t } from "@ludens/console/i18n";
import logoUrl from "../assets/logo.svg";
import styles from "./login.module.css";

export function LoginPage({ returnTo }: { returnTo?: string }) {
  const { api, auth } = useConsole();
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const candidate = token.trim();
    if (candidate.length === 0) {
      setError(t("login.empty"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.health({ token: candidate });
      auth.signIn(candidate);
      setToken("");
      if (returnTo !== undefined) {
        window.location.hash = returnTo;
      }
    } catch (failure) {
      setError(describeApiError(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className={styles.page}>
      <form className={`panel ${styles.card} view-enter`} onSubmit={submit} autoComplete="off">
        <header className={styles.heading}>
          <div className={styles.brandRow}>
            <img src={logoUrl} width={30} height={30} alt="" />
            <p className={styles.eyebrow}>{t("login.eyebrow")}</p>
          </div>
          <h1>{t("login.title")}</h1>
          <p className="muted">
            {t("login.hintPrefix")}
            <code> secrets/console-token</code>
            {t("login.hintSuffix")}
          </p>
        </header>
        <label className="field">
          <span>{t("login.token")}</span>
          <div className={styles.tokenRow}>
            <input
              type={showToken ? "text" : "password"}
              autoFocus
              autoComplete="current-password"
              value={token}
              disabled={busy}
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : "login-error"}
              onChange={(event) => {
                setToken(event.currentTarget.value);
                setError(null);
              }}
            />
            <button
              className="button sm"
              type="button"
              onClick={() => setShowToken((visible) => !visible)}
            >
              {showToken ? "隐藏" : "显示"}
            </button>
          </div>
        </label>
        {error !== null && (
          <p className={styles.error} id="login-error" role="alert">
            {error}
          </p>
        )}
        <button className="button primary" type="submit" disabled={busy}>
          {busy ? t("login.busy") : t("login.submit")}
        </button>
        <p className="muted">{t("login.note")}</p>
      </form>
    </main>
  );
}
