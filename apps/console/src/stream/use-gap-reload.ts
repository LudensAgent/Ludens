import { useEffect, useRef } from "react";
import type { StreamStore } from "@ludensagent/console/stream/store";

/**
 * Calls `reload` whenever the stream reports a new `gap`, so a page can
 * reconcile its REST views with the control plane. The hook subscribes
 * directly to the store and does not re-render on ordinary events.
 */
export function useGapReload(store: StreamStore, reload: () => void): void {
  const reloadRef = useRef(reload);

  useEffect(() => {
    reloadRef.current = reload;
  });

  useEffect(() => {
    let seen = store.getSnapshot().gapCount;
    return store.subscribe(() => {
      const next = store.getSnapshot().gapCount;
      if (next > seen) {
        seen = next;
        reloadRef.current();
      }
    });
  }, [store]);
}
