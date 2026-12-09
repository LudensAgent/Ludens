import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@ludensagent/console/api/client";
import {
  createStreamStore,
  type EventSourceLike,
  type StreamStore,
} from "@ludensagent/console/stream/store";

class FakeEventSource implements EventSourceLike {
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly listeners = new Map<string, Set<(event: Event) => void>>();
  closed = false;

  addEventListener(type: string, listener: (event: Event) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }

  fail(): void {
    this.onerror?.(new Event("error"));
  }

  emit(type: string, id: number, data: unknown): void {
    this.emitRaw(type, String(id), JSON.stringify(data));
  }

  emitRaw(type: string, lastEventId: string | undefined, data: unknown): void {
    const event = {
      type,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      data,
    } as unknown as Event;
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

interface Harness {
  readonly store: StreamStore;
  readonly sources: FakeEventSource[];
  readonly urls: string[];
  readonly ticketCalls: (readonly string[])[];
}

function createHarness(options: {
  readonly issueTicket?: (sessions: readonly string[]) => Promise<{
    ticket: string;
    expiresAt: number;
    sessions: readonly string[];
  }>;
  readonly maxEvents?: number;
} = {}): Harness {
  const sources: FakeEventSource[] = [];
  const urls: string[] = [];
  const ticketCalls: (readonly string[])[] = [];
  const issueTicket = vi.fn(
    async (sessions: readonly string[]) => {
      ticketCalls.push([...sessions]);
      if (options.issueTicket !== undefined) {
        return options.issueTicket(sessions);
      }
      return {
        ticket: `ticket-${ticketCalls.length}`,
        expiresAt: 1,
        sessions: [...sessions],
      };
    }
  );
  const store = createStreamStore({
    issueTicket,
    createEventSource: (url) => {
      urls.push(url);
      const source = new FakeEventSource();
      sources.push(source);
      return source;
    },
    clock: () => 1_000,
    maxEvents: options.maxEvents ?? 100,
    baseRetryMs: 500,
    maxRetryMs: 2_000,
  });
  return { store, sources, urls, ticketCalls };
}

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

let harness: Harness | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  harness = undefined;
});

afterEach(() => {
  harness?.store.stop();
  vi.useRealTimers();
});

describe("stream store", () => {
  it("requests a ticket scoped to the unique Session list", async () => {
    harness = createHarness();
    harness.store.start(["beta", "alpha", "alpha", " "]);
    expect(harness.store.getSnapshot().status).toBe("connecting");
    await settle();

    expect(harness.ticketCalls).toEqual([["alpha", "beta"]]);
    expect(harness.urls[0]).toBe(
      "/api/v1/stream?ticket=ticket-1&sessions=alpha%2Cbeta&since=0"
    );
    expect(harness.store.getSnapshot().sessionKeys).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("applies each frame once and keeps the last event id", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;

    source.open();
    expect(harness.store.getSnapshot().status).toBe("open");
    expect(harness.store.getSnapshot().connectedAt).toBe(1_000);

    source.emit("run.started", 1, { runId: "run-1" });
    source.emit("run.started", 1, { runId: "run-1" });
    source.emit("run.finished", 2, { runId: "run-1", status: "completed" });

    const snapshot = harness.store.getSnapshot();
    expect(snapshot.events).toHaveLength(2);
    expect(snapshot.events.map((event) => event.type)).toEqual([
      "run.started",
      "run.finished",
    ]);
    expect(snapshot.lastEventId).toBe(2);
  });

  it("reconnects with a new ticket and resumes from the last event id", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const first = harness.sources[0]!;
    first.open();
    first.emit("run.started", 7, { runId: "run-7" });

    first.fail();
    expect(harness.store.getSnapshot().status).toBe("reconnecting");
    expect(first.closed).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(harness.ticketCalls).toHaveLength(2);
    expect(harness.urls[1]).toBe(
      "/api/v1/stream?ticket=ticket-2&sessions=alpha&since=7"
    );

    const second = harness.sources[1]!;
    second.open();
    second.emit("run.started", 7, { runId: "run-7" });
    expect(harness.store.getSnapshot().events).toHaveLength(1);

    second.emit("run.finished", 8, { runId: "run-7", status: "completed" });
    expect(harness.store.getSnapshot().events).toHaveLength(2);
    expect(harness.store.getSnapshot().lastEventId).toBe(8);
  });

  it("accepts a restarted hub's lower ids without duplicating old frames", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const first = harness.sources[0]!;
    first.open();
    first.emit("run.started", 5, { runId: "run-5" });
    first.fail();
    await vi.advanceTimersByTimeAsync(500);

    const second = harness.sources[1]!;
    second.open();
    second.emit("run.started", 1, { runId: "run-after-restart" });

    const snapshot = harness.store.getSnapshot();
    expect(snapshot.events.map((event) => event.data)).toEqual([
      { runId: "run-5" },
      { runId: "run-after-restart" },
    ]);
    expect(snapshot.lastEventId).toBe(1);
  });

  it("marks a gap, counts it, and returns to open on the next frame", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();

    source.emit("gap", 9, { since: 3, reason: "buffer_overflow" });
    expect(harness.store.getSnapshot().status).toBe("gap");
    expect(harness.store.getSnapshot().gapCount).toBe(1);
    expect(harness.store.getSnapshot().lastEventId).toBe(9);

    source.emit("session.state", 10, {
      sessionKey: "alpha",
      phase: "running",
      change: "start",
    });
    expect(harness.store.getSnapshot().status).toBe("open");
  });

  it("stops retrying when the ticket endpoint rejects the credential", async () => {
    harness = createHarness({
      issueTicket: async () => {
        throw new ApiError(401, "unauthorized", "a valid bearer token is required");
      },
    });
    harness.store.start(["alpha"]);
    await settle();

    expect(harness.store.getSnapshot().status).toBe("unauthorized");
    expect(harness.sources).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.ticketCalls).toHaveLength(1);
  });

  it("stops on a non-retryable ticket rejection and can be started again", async () => {
    let call = 0;
    harness = createHarness({
      issueTicket: async () => {
        call += 1;
        if (call === 1) {
          throw new ApiError(404, "session_not_found", "session alpha does not exist");
        }
        return { ticket: "retry", expiresAt: 1, sessions: ["alpha"] };
      },
    });
    harness.store.start(["alpha"]);
    await settle();
    expect(harness.store.getSnapshot().status).toBe("failed");
    expect(harness.store.getSnapshot().lastError).toContain("session_not_found");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.ticketCalls).toHaveLength(1);

    harness.store.start(["alpha"]);
    await settle();
    expect(harness.ticketCalls).toHaveLength(2);
  });

  it("retries a failed ticket request with backoff", async () => {
    let attempts = 0;
    harness = createHarness({
      issueTicket: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new ApiError(0, "network_error", "fetch failed");
        }
        return { ticket: "late", expiresAt: 1, sessions: ["alpha"] };
      },
    });
    harness.store.start(["alpha"]);
    await settle();
    expect(harness.store.getSnapshot().status).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(500);
    expect(harness.ticketCalls).toHaveLength(2);
    expect(harness.urls[0]).toBe(
      "/api/v1/stream?ticket=late&sessions=alpha&since=0"
    );
  });

  it("uses the browser EventSource factory by default", async () => {
    const urls: string[] = [];
    class StubEventSource {
      onopen: ((event: Event) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(url: string) {
        urls.push(url);
      }
      addEventListener(): void {
        // The stream store registers named-event listeners; this stub only
        // verifies that the default factory is used.
      }
      close(): void {
        // No socket is opened by the stub.
      }
    }
    vi.stubGlobal("EventSource", StubEventSource);
    try {
      const store = createStreamStore({
        issueTicket: async () => ({
          ticket: "browser-ticket",
          expiresAt: 1,
          sessions: ["alpha"],
        }),
      });
      store.start(["alpha"]);
      await settle();
      expect(urls).toEqual([
        "/api/v1/stream?ticket=browser-ticket&sessions=alpha&since=0",
      ]);
      store.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cancels a pending retry timer on stop", async () => {
    harness = createHarness({
      issueTicket: async () => {
        throw new ApiError(0, "network_error", "fetch failed");
      },
    });
    harness.store.start(["alpha"]);
    await settle();
    expect(harness.store.getSnapshot().status).toBe("reconnecting");
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    harness.store.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.ticketCalls).toHaveLength(1);
  });

  it("clears buffered frames and reconnects when the scope changes", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const first = harness.sources[0]!;
    first.open();
    first.emit("run.started", 1, { runId: "run-1" });

    harness.store.start(["beta"]);
    await settle();
    expect(first.closed).toBe(true);
    expect(harness.store.getSnapshot().events).toEqual([]);
    expect(harness.store.getSnapshot().lastEventId).toBe(0);
    expect(harness.urls[1]).toBe(
      "/api/v1/stream?ticket=ticket-2&sessions=beta&since=0"
    );

    first.emit("run.finished", 2, { runId: "run-1" });
    expect(harness.store.getSnapshot().events).toEqual([]);
  });

  it("stops the source, timers and buffered frames on stop", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();
    source.emit("run.started", 1, { runId: "run-1" });

    harness.store.stop();
    const snapshot = harness.store.getSnapshot();
    expect(source.closed).toBe(true);
    expect(snapshot.status).toBe("idle");
    expect(snapshot.events).toEqual([]);
    expect(snapshot.lastEventId).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds retained frames", async () => {
    harness = createHarness({ maxEvents: 3 });
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();
    for (let index = 1; index <= 5; index += 1) {
      source.emit("driver.tick", index, { type: "scheduled", reason: "idle" });
    }
    expect(harness.store.getSnapshot().events).toHaveLength(3);
    expect(harness.store.getSnapshot().lastEventId).toBe(5);
  });

  it("ignores a repeated start for the same scope", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    harness.sources[0]!.open();
    harness.store.start(["alpha"]);

    expect(harness.ticketCalls).toHaveLength(1);
    expect(harness.sources).toHaveLength(1);
    expect(harness.store.getSnapshot().status).toBe("open");
  });

  it("notifies subscribers and stops after unsubscribe", async () => {
    harness = createHarness();
    const listener = vi.fn();
    const unsubscribe = harness.store.subscribe(listener);
    harness.store.start(["alpha"]);
    expect(listener).toHaveBeenCalled();
    unsubscribe();
    const before = listener.mock.calls.length;
    harness.store.stop();
    expect(listener).toHaveBeenCalledTimes(before);
  });

  it("accepts frames without ids and gaps with non-object payloads", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();

    source.emitRaw("run.started", undefined, { runId: "run-no-id" });
    source.emitRaw("driver.tick", "not-a-number", "");
    source.emitRaw("gap", undefined, "plain text");

    const snapshot = harness.store.getSnapshot();
    expect(snapshot.events).toHaveLength(2);
    expect(snapshot.events[0]!.id).toBe(0);
    expect(snapshot.events[0]!.data).toEqual({ runId: "run-no-id" });
    expect(snapshot.events[1]!.data).toBeNull();
    expect(snapshot.status).toBe("gap");
    expect(snapshot.gapCount).toBe(1);
    expect(snapshot.lastError).toBe("gap");
    expect(snapshot.lastEventId).toBe(0);
  });

  it("re-enters the retry loop when the event source cannot be created", async () => {
    const sources: FakeEventSource[] = [];
    let attempts = 0;
    const store = createStreamStore({
      issueTicket: async () => ({
        ticket: "t",
        expiresAt: 1,
        sessions: ["alpha"],
      }),
      createEventSource: () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("EventSource unavailable");
        }
        const source = new FakeEventSource();
        sources.push(source);
        return source;
      },
      clock: () => 1_000,
      baseRetryMs: 500,
      maxRetryMs: 2_000,
    });
    store.start(["alpha"]);
    await settle();
    expect(store.getSnapshot().status).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(500);
    expect(sources).toHaveLength(1);
    expect(store.getSnapshot().status).toBe("reconnecting");
    sources[0]!.open();
    expect(store.getSnapshot().status).toBe("open");
    store.stop();
  });

  it("ignores a ticket that resolves after the scope changed", async () => {
    let release: (() => void) | undefined;
    const firstTicket = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sources: FakeEventSource[] = [];
    const urls: string[] = [];
    let call = 0;
    const store = createStreamStore({
      issueTicket: async (sessions) => {
        call += 1;
        if (call === 1) {
          await firstTicket;
        }
        return {
          ticket: `ticket-${call}`,
          expiresAt: 1,
          sessions: [...sessions],
        };
      },
      createEventSource: (url) => {
        urls.push(url);
        const source = new FakeEventSource();
        sources.push(source);
        return source;
      },
      clock: () => 1_000,
      baseRetryMs: 500,
    });
    store.start(["alpha"]);
    await settle();
    store.start(["beta"]);
    await settle();
    release?.();
    await settle();

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("sessions=beta");
    expect(sources).toHaveLength(1);
    store.stop();
  });

  it("ignores events from a source closed by stop", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();
    harness.store.stop();

    source.emit("run.started", 1, { runId: "late" });
    expect(harness.store.getSnapshot().events).toEqual([]);
  });

  it("ignores open and error callbacks from a replaced source", async () => {
    harness = createHarness();
    harness.store.start(["alpha"]);
    await settle();
    const first = harness.sources[0]!;
    const staleOpen = first.onopen;
    const staleError = first.onerror;

    harness.store.start(["beta"]);
    await settle();
    staleOpen?.(new Event("open"));
    staleError?.(new Event("error"));
    first.emit("gap", 4, { since: 1, reason: "buffer_overflow" });

    expect(harness.store.getSnapshot().status).toBe("connecting");
    expect(harness.store.getSnapshot().gapCount).toBe(0);
    expect(harness.sources).toHaveLength(2);
  });

  it("ignores a ticket rejection that arrives after a scope change", async () => {
    let rejectFirst: ((error: unknown) => void) | undefined;
    const sources: FakeEventSource[] = [];
    let call = 0;
    const store = createStreamStore({
      issueTicket: async (sessions) => {
        call += 1;
        if (call === 1) {
          return new Promise<never>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        return { ticket: `ticket-${call}`, expiresAt: 1, sessions: [...sessions] };
      },
      createEventSource: () => {
        const source = new FakeEventSource();
        sources.push(source);
        return source;
      },
      clock: () => 1_000,
      baseRetryMs: 500,
    });
    store.start(["alpha"]);
    await settle();
    store.start(["beta"]);
    await settle();
    rejectFirst?.(new ApiError(0, "network_error", "fetch failed"));
    await settle();

    expect(store.getSnapshot().status).toBe("connecting");
    expect(sources).toHaveLength(1);
    store.stop();
  });

  it("evicts frame identities beyond the retention bound", async () => {
    harness = createHarness({ maxEvents: 1 });
    harness.store.start(["alpha"]);
    await settle();
    const source = harness.sources[0]!;
    source.open();
    for (let index = 1; index <= 3; index += 1) {
      source.emit("driver.tick", index, { index });
    }
    source.emit("driver.tick", 1, { index: 1 });
    expect(harness.store.getSnapshot().events.at(-1)?.data).toEqual({
      index: 1,
    });
  });

  it("coalesces burst event notifications when batchWindowMs > 0", async () => {
    const sources: FakeEventSource[] = [];
    // Mimic browser `window.setTimeout` / `window.clearTimeout`, which throw
    // `TypeError: Illegal invocation` if called as methods on a config object.
    const browserLikeSetTimeout = function (
      this: unknown,
      ...args: Parameters<typeof setTimeout>
    ): ReturnType<typeof setTimeout> {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      return globalThis.setTimeout(...args);
    } as typeof setTimeout;
    const browserLikeClearTimeout = function (
      this: unknown,
      handle?: ReturnType<typeof setTimeout>
    ): void {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError("Illegal invocation");
      }
      globalThis.clearTimeout(handle);
    } as typeof clearTimeout;
    const store = createStreamStore({
      issueTicket: async (sessions) => ({
        ticket: "ticket-batch",
        expiresAt: 1,
        sessions: [...sessions],
      }),
      createEventSource: () => {
        const source = new FakeEventSource();
        sources.push(source);
        return source;
      },
      setTimeout: browserLikeSetTimeout,
      clearTimeout: browserLikeClearTimeout,
      clock: () => 1_000,
      maxEvents: 50,
      batchWindowMs: 50,
    });
    let notifications = 0;
    const unsubscribe = store.subscribe(() => {
      notifications += 1;
    });
    store.start(["alpha"]);
    await settle();
    const source = sources[0]!;
    source.open();
    notifications = 0;

    // Non-overflowing batch appends without trimming.
    source.emit("driver.tick", 1, { index: 1 });
    source.emit("driver.tick", 2, { index: 2 });
    expect(notifications).toBe(0);
    expect(store.getSnapshot().events).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50);
    expect(notifications).toBe(1);
    expect(store.getSnapshot().events.map((e) => e.id)).toEqual([1, 2]);

    // Overflowing burst coalesces into a single publish capped to maxEvents.
    for (let index = 3; index <= 120; index += 1) {
      source.emit("driver.tick", index, { index });
    }
    expect(notifications).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(notifications).toBe(2);
    const snap = store.getSnapshot();
    expect(snap.events).toHaveLength(50);
    expect(snap.events[0]?.id).toBe(71);
    expect(snap.events.at(-1)?.id).toBe(120);
    expect(snap.lastEventId).toBe(120);

    // Mid-batch gap and disconnect flush pending events before publishing state.
    source.emit("driver.tick", 121, { index: 121 });
    source.emit("gap", 122, { reason: "lagged" });
    expect(store.getSnapshot().status).toBe("gap");
    expect(store.getSnapshot().events.at(-1)?.id).toBe(121);

    source.emit("driver.tick", 123, { index: 123 });
    source.fail();
    expect(store.getSnapshot().status).toBe("reconnecting");
    expect(store.getSnapshot().events.at(-1)?.id).toBe(123);
    expect(store.getSnapshot().lastEventAt).toBe(1_000);

    // Reconnect, queue a live pending flush timer, and verify stop() cancels it.
    await vi.advanceTimersByTimeAsync(500);
    const second = sources[1]!;
    second.open();
    second.emit("driver.tick", 124, { index: 124 });
    expect(vi.getTimerCount()).toBe(1);
    store.stop();
    expect(vi.getTimerCount()).toBe(0);
    const afterStop = notifications;
    await vi.advanceTimersByTimeAsync(100);
    expect(notifications).toBe(afterStop);
    unsubscribe();
  });
});
