import { useSyncExternalStore } from "react";
import type { StreamSnapshot, StreamStore } from "@ludensagent/console/stream/store";

/** Subscribes a component to the immutable stream snapshot. */
export function useStreamSnapshot(store: StreamStore): StreamSnapshot {
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  );
}
