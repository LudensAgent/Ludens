import { useCallback, useEffect, useRef, useState } from "react";

export interface ResourceState<T> {
  readonly data: T | undefined;
  readonly error: unknown;
  readonly loading: boolean;
  reload(): void;
}

/**
 * Loads one read-only view and cancels it when the caller leaves or its
 * dependencies change. Previously loaded data stays visible while a refresh is
 * in flight; a failed refresh keeps the last successful data and reports the
 * error separately.
 */
export function useResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[]
): ResourceState<T> {
  const loadRef = useRef(load);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{
    data: T | undefined;
    error: unknown;
    loading: boolean;
  }>({ data: undefined, error: undefined, loading: true });

  // Declared before the loader effect so dependency changes read the newest
  // loader; refs are not written during render.
  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    const controller = new AbortController();
    setState((previous) => ({
      data: previous.data,
      error: undefined,
      loading: true,
    }));
    void loadRef
      .current(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setState({ data, error: undefined, loading: false });
        }
      })
      .catch((error: unknown) => {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === "AbortError")
        ) {
          return;
        }
        setState((previous) => ({
          data: previous.data,
          error,
          loading: false,
        }));
      });
    return () => {
      controller.abort();
    };
    // The dependency list is supplied by the caller; the loader itself is
    // intentionally excluded so an inline closure does not refetch every render.
  }, [...deps, version]);

  const reload = useCallback(() => {
    setVersion((current) => current + 1);
  }, []);

  return { ...state, reload };
}
