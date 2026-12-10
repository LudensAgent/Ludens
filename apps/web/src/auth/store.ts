/**
 * Console access state.
 *
 * The console first probes the control plane without a credential. A local
 * deployment started with `--no-auth` answers, and the console enters local
 * mode without a login step. A token-protected deployment answers `401`, and
 * the console asks for the console token. The token itself is deliberately
 * not persisted: a refresh probes again.
 */

export type AuthKind = "probing" | "local" | "token" | "required";

export interface AuthSnapshot {
  readonly kind: AuthKind;
  readonly token: string | null;
}

export interface AuthStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): AuthSnapshot;
  getToken(): string | null;
  /** The control plane answered without a credential. */
  useLocal(): void;
  /** The control plane requires a bearer token. */
  requireLogin(): void;
  /** Returns to the no-credential probe (for example after a retry). */
  probe(): void;
  signIn(token: string): void;
  signOut(): void;
}

const PROBING: AuthSnapshot = Object.freeze({ kind: "probing", token: null });
const REQUIRED: AuthSnapshot = Object.freeze({ kind: "required", token: null });
const LOCAL: AuthSnapshot = Object.freeze({ kind: "local", token: null });

export function createAuthStore(): AuthStore {
  let snapshot: AuthSnapshot = PROBING;
  const listeners = new Set<() => void>();

  const publish = (next: AuthSnapshot): void => {
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    getToken() {
      return snapshot.token;
    },
    useLocal() {
      if (snapshot.kind !== "local") {
        publish(LOCAL);
      }
    },
    requireLogin() {
      if (snapshot.kind !== "required") {
        publish(REQUIRED);
      }
    },
    probe() {
      if (snapshot.kind !== "probing") {
        publish(PROBING);
      }
    },
    signIn(token) {
      const normalized = token.trim();
      if (normalized.length === 0) {
        throw new Error("a console token is required");
      }
      publish({ kind: "token", token: normalized });
    },
    signOut() {
      if (snapshot.kind !== "required") {
        publish(REQUIRED);
      }
    },
  };
}
