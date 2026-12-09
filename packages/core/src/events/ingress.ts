import type { EventManager } from "@ludensagent/core/events/event-manager.ts";
import { invalidEventInput } from "@ludensagent/core/events/errors.ts";
import type {
  GameEventNormalizer,
  GameEventSource,
} from "@ludensagent/core/events/types.ts";
import { isRecord } from "@ludensagent/core/protocol/guards.ts";

export interface EventIngressOptions {
  source: GameEventSource;
  normalizer: GameEventNormalizer;
  publisher: Pick<EventManager, "publishSignal">;

  /**
   * Observes normalization, publish, and unsubscribe failures. Subscribe
   * failures reject `start`; unsubscribe failures are reported here and then
   * rethrown by `stop` after cleanup.
   */
  onError?: (error: unknown, raw: unknown) => void;
}

export interface EventIngress {
  start(): Promise<void>;

  /**
   * Stops future signals and releases the listener. An already in-flight
   * publish is not cancelled. An unsubscribe failure is reported and then
   * rethrown after the ingress has stopped.
   */
  stop(): Promise<void>;

  /** Stops and restarts the subscription without duplicating it. */
  reconnect(): Promise<void>;
  dispose(): Promise<void>;
  isRunning(): boolean;
}

/**
 * Optional composition helper that wires one Source and Normalizer to the
 * Event Manager. It never parses game semantics, chooses a Session, or wakes
 * the Agent. Stop invalidates stale listeners even if a Source fails to
 * remove them.
 */
export function createEventIngress(
  options: EventIngressOptions
): EventIngress {
  if (
    !isRecord(options) ||
    !isRecord(options.source) ||
    typeof options.source.subscribe !== "function" ||
    !isRecord(options.normalizer) ||
    typeof options.normalizer.normalize !== "function" ||
    !isRecord(options.publisher) ||
    typeof options.publisher.publishSignal !== "function" ||
    (options.onError !== undefined &&
      typeof options.onError !== "function")
  ) {
    throw invalidEventInput(
      "event ingress requires source.subscribe, normalizer.normalize, and publisher.publishSignal"
    );
  }

  const source = options.source;
  const normalizer = options.normalizer;
  const publisher = options.publisher;
  const onError = options.onError;

  let running = false;
  let disposed = false;
  let unsubscribe: (() => void) | undefined;
  let generation = 0;
  let lifecycle: Promise<void> = Promise.resolve();

  const report = (error: unknown, raw: unknown): void => {
    if (onError === undefined) {
      return;
    }
    try {
      onError(error, raw);
    } catch {
      // An error observer must not break event ingress.
    }
  };

  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = lifecycle.then(task, task);
    lifecycle = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  const handle = async (
    raw: unknown,
    generationId: number
  ): Promise<void> => {
    if (!running || generationId !== generation) {
      return;
    }
    let normalized;
    try {
      normalized = normalizer.normalize(raw);
    } catch (error) {
      report(error, raw);
      return;
    }
    if (normalized === null) {
      return;
    }
    const signals = Array.isArray(normalized)
      ? normalized
      : [normalized];
    for (const signal of signals) {
      if (!running || generationId !== generation) {
        return;
      }
      try {
        await publisher.publishSignal(signal);
      } catch (error) {
        report(error, raw);
      }
    }
  };

  const startNow = async (): Promise<void> => {
    if (disposed) {
      throw invalidEventInput("event ingress is disposed");
    }
    if (running) {
      return;
    }
    generation += 1;
    const generationId = generation;
    // Accept backlog events a Source may deliver before subscribe resolves.
    running = true;
    let remove: () => void;
    try {
      remove = await source.subscribe((raw) =>
        handle(raw, generationId)
      );
    } catch (error) {
      running = false;
      generation += 1;
      throw error;
    }
    if (typeof remove !== "function") {
      running = false;
      generation += 1;
      throw invalidEventInput(
        "event source subscribe must return an unsubscribe function"
      );
    }
    unsubscribe = remove;
  };

  const stopNow = async (): Promise<void> => {
    if (!running) {
      return;
    }
    running = false;
    generation += 1;
    const remove = unsubscribe;
    unsubscribe = undefined;
    if (remove !== undefined) {
      let failed = false;
      let failure: unknown;
      try {
        remove();
      } catch (error) {
        failed = true;
        failure = error;
        report(error, undefined);
      }
      if (failed) {
        throw failure;
      }
    }
  };

  const start = (): Promise<void> => serialize(startNow);
  const stop = (): Promise<void> => serialize(stopNow);
  const reconnect = (): Promise<void> =>
    serialize(async () => {
      await stopNow();
      await startNow();
    });
  const dispose = (): Promise<void> =>
    serialize(async () => {
      if (disposed) {
        return;
      }
      disposed = true;
      await stopNow();
    });

  return {
    start,
    stop,
    reconnect,
    dispose,
    isRunning: () => running,
  };
}
