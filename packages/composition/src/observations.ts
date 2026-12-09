/**
 * Adapter observation feed into the World Model.
 *
 * This is a data path only: it never starts a Run or changes Agent state. The
 * ingest result is reported to the caller for diagnostics.
 */

import type { GameAdapterHost } from "@ludensagent/composition/adapter-module";
import type {
  WorldIngestionResult,
  WorldModelProvider,
} from "@ludensagent/cognitive-resources/world";
import type { ResourceScope } from "@ludensagent/cognitive-resources/contracts";
import type { WorldObservationBatch } from "@ludensagent/cognitive-resources/world";

export interface ObservationFeedOptions {
  readonly host: GameAdapterHost;
  readonly provider: WorldModelProvider;
  /** Trusted fact scope; never derived from a model payload. */
  readonly scope: ResourceScope;
  /** Trusted environment the batch must belong to. */
  readonly expectedAdapterId: string;
  readonly world: { readonly worldId: string; readonly generation: string };
  readonly onIngested?: (
    result: WorldIngestionResult,
    batch: WorldObservationBatch
  ) => void;
  readonly onError?: (error: unknown, batch: WorldObservationBatch) => void;
  readonly onRejected?: (
    reason: string,
    batch: WorldObservationBatch
  ) => void;
}

/**
 * Subscribes until the returned stop function is called. If the host has no
 * observation stream, no feed is created and World stays unsupported.
 */
export function startObservationFeed(
  options: ObservationFeedOptions
): () => void {
  if (options.host.subscribeObservations === undefined) {
    return () => undefined;
  }
  let stopped = false;
  const unsubscribe = options.host.subscribeObservations((batch) => {
    if (stopped) {
      return;
    }
    if (
      batch.world.adapterId !== options.expectedAdapterId ||
      batch.world.worldId !== options.world.worldId ||
      (batch.world.generation ?? "default") !== options.world.generation
    ) {
      options.onRejected?.(
        "the observation batch does not belong to the trusted environment",
        batch
      );
      return;
    }
    void options.provider
      .ingest(batch, { scope: options.scope })
      .then(
        (result) => options.onIngested?.(result, batch),
        (error) => options.onError?.(error, batch)
      );
  });
  return () => {
    stopped = true;
    unsubscribe();
  };
}
