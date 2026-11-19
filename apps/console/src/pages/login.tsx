import { useState, type FormEvent } from "react";
import { useConsole } from "@ludens/console/console-context";
import { describeApiError } from "@ludens/console/api/errors";
import { t } from "@ludens/console/i18n";
import styles from "./login.module.css";

export function LoginPage({ returnTo }: { returnTo?: string }) {
  const { api, auth } = useConsole();
  const [token, setToken] = useState("");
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
      <form className={`panel ${styles.card}`} onSubmit={submit} autoComplete="off">
        <header className={styles.heading}>
          <p className={styles.eyebrow}>{t("login.eyebrow")}</p>
          <h1>{t("login.title")}</h1>
          <p className="muted">
            {t("login.hintPrefix")}
            <code> secrets/console-token</code>
            {t("login.hintSuffix")}
          </p>
        </header>
        <label className="field">
          {t("login.token")}
          <input
            type="password"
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
