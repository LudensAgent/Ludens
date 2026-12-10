import { useCallback, useRef, useState } from "react";

export interface ActionController {
  readonly busy: boolean;
  readonly error: unknown;
  run<T>(task: () => Promise<T>): Promise<T | undefined>;
  clearError(): void;
}

export function newWriteKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `console-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * Tracks one operator write: in-flight state, the last failure, and a
 * duplicate-submit guard. The caller supplies the actual request so the
 * idempotency key can be chosen at the call site.
 */
export function useAction(): ActionController {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const busyRef = useRef(false);

  const run = useCallback(async <T,>(task: () => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) {
      return undefined;
    }
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    try {
      return await task();
    } catch (failure) {
      setError(failure);
      return undefined;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  const clearError = useCallback(() => setError(undefined), []);

  return { busy, error, run, clearError };
}
